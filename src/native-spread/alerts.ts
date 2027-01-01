import type { DatabaseSync } from 'node:sqlite';
import { UUID, VENUE_NAMES, type Venue } from '../contracts.ts';
import { decimal } from '../decimal.ts';
import { isNativeSymbol } from '../live/native-symbol-rules.ts';
import type { NativePair } from '../native-contracts.ts';
import type { NativeAdlIncident } from './adl-guard.ts';
import type { Rule } from './records.ts';

const blockedMs = 60_000;
const causes = {
  book: '双腿行情暂不可用',
  funding: '资金费或结算时间暂不可用',
  preview: '账户或预览核验未通过',
  limits: '数量、步长或额度受限',
  conflict: '账户占用或风险限制',
  journal: '在途任务的执行记录暂时无法核对',
};
type Cause = keyof typeof causes;
export type RuleAlertState = { reviewed: true } | {
  since: number; cause: Cause; reported: boolean; requiresPreview: boolean; requiresFunding?: boolean;
};
export interface RuleChecks { funding: boolean; preview: boolean }

export function ruleBlockCause(code: string): Cause | undefined {
  switch (code) {
    case 'quote_window': case 'quote_stale': case 'quote_incomplete': case 'quote_future':
      return 'book';
    case 'funding_missing':
      return 'funding';
    case 'venue_read_failed': case 'preview_invalid': case 'preview_generation': case 'native_preview_timeout':
      return 'preview';
    case 'quantity_range': case 'price_step': case 'min_notional': case 'native_budget':
    case 'notional_total_cap': case 'notional_job_cap':
      return 'limits';
    case 'l205_quota_exceeded': case 'l205_store_unavailable': case 'l205_conflict': case 'apyx_busy':
    case 'exdiv_arb_busy': case 'symbol_locked': case 'native_order_pending': case 'loss_breaker_open': case 'loss_breaker_unknown':
      return 'conflict';
  }
}

type NativeMessage = {
  text: string; category: 'native-rule-fault' | 'native-adl-fault' | 'native-progress'; onceKey: string;
};

// Only the fields below can enter a notification. Never forward rule notes, connector errors,
// account identifiers (including masked ones), raw exchange symbols or original order numbers.
export function nativeAlertMessage(detail: Record<string, unknown>): NativeMessage | null {
  if (!detail) return null;
  const { id, symbol, longVenue, shortVenue, kind, since, cause, triggerSide } = detail;
  if (typeof id !== 'string' || !UUID.test(id) || typeof symbol !== 'string' || !isNativeSymbol(symbol) ||
    typeof longVenue !== 'string' || !Object.hasOwn(VENUE_NAMES, longVenue) ||
    typeof shortVenue !== 'string' || !Object.hasOwn(VENUE_NAMES, shortVenue) || typeof kind !== 'string') return null;
  const pair = `${symbol} · ${VENUE_NAMES[longVenue as Venue]} 多 / ${VENUE_NAMES[shortVenue as Venue]} 空`;
  const rule = `${pair} · 规则 ${id.slice(0, 8)}`;
  const onceKey = `native:${id}:${kind}`;
  if (kind === 'review') return {
    onceKey, category: 'native-rule-fault',
    text: `【原生跨所规则待人工核对】${rule} 已暂停自动触发，请在原生跨所页核对原任务、两腿成交和实际持仓。`,
  };
  if (kind === 'blocked' || kind === 'recovered') {
    if (typeof since !== 'number' || !Number.isSafeInteger(since) || typeof cause !== 'string' || !Object.hasOwn(causes, cause)) return null;
    return {
      onceKey: `${onceKey}:${since}`,
      category: kind === 'blocked' ? 'native-rule-fault' : 'native-progress',
      text: kind === 'blocked'
        ? `【原生跨所规则受阻】${rule} 已连续受阻至少 ${blockedMs / 1000} 秒。${causes[cause as Cause]}，请检查规则和执行记录。`
        : `【原生跨所规则恢复】${rule} 已恢复评估，成交与持仓请以执行记录为准。`,
    };
  }
  if (triggerSide !== 'long' && triggerSide !== 'short') return null;
  const adl = `${pair} · 事件 ${id.slice(0, 8)} · ${triggerSide === 'long' ? '多腿被减，买回空仓' : '空腿被减，卖出多仓'}`;
  if (kind === 'reconcile') return {
    onceKey, category: 'native-adl-fault',
    text: `【原生跨所 ADL 原单待核】${adl}。只减仓委托结果未明，正在按原号复查，请勿重复下单。`,
  };
  let quantity: string;
  try { quantity = decimal(detail.quantity, 'nonnegative'); } catch { return null; }
  const amount = `${quantity} ${symbol.slice(0, -4)}`;
  switch (kind) {
    case 'start': return {
      onceKey, category: 'native-adl-fault',
      text: `【原生跨所疑似 ADL】${adl}。已启动只减仓保护，初始目标 ${amount}。${detail.paused === true ? '关联规则已暂停新触发。' : ''}`,
    };
    case 'completed': return {
      onceKey, category: 'native-progress',
      text: `【原生跨所 ADL 处理完成】${adl}。本次已核实减仓 ${amount}，无需继续减仓。`,
    };
    case 'manual_review': return {
      onceKey, category: 'native-adl-fault',
      text: `【原生跨所 ADL 转人工】${adl}。已停止自动减仓，请在原生跨所页逐笔核对原单、成交和两腿实仓。`,
    };
    default: return null;
  }
}

// The executor's notifier polls committed events. Its cursor and onceKey advance atomically
// with the Feishu outbox. A diagnostic write always has its own writer transaction.
function append(db: DatabaseSync, at: number, id: string, pair: NativePair, fields: Record<string, unknown>) {
  const { symbol, longVenue, shortVenue } = pair;
  const detail = { id, symbol, longVenue, shortVenue, ...fields };
  if (!nativeAlertMessage(detail)) return;
  db.prepare("INSERT INTO events(job_id,type,at,json) VALUES(NULL,'native-alert',?,?)").run(at, JSON.stringify(detail));
}

type Fence = <T>(work: () => T) => T;
export function observeRule(db: DatabaseSync, fence: Fence, rule: Rule, now: () => number, cause?: Cause, checks?: RuleChecks) {
  const prior = rule.alert;
  if (rule.phase === 'ended' || (prior && (typeof prior !== 'object' || 'reviewed' in prior))) return;
  const review = rule.phase === 'review';
  if (!review && !prior && !cause) return;
  try {
    const at = now();
    const priorFunding = prior?.requiresFunding ?? (prior?.cause === 'funding');
    let next: RuleAlertState | undefined;
    let event: Record<string, unknown> | undefined;
    if (review) {
      next = { reviewed: true };
      event = { kind: 'review' };
    } else if (cause) {
      const since = prior?.since ?? at;
      // Deduplicate the notification, not the evidence required to clear it.
      // A later failed quote read must not erase an earlier account conflict.
      const reported = prior?.reported || at - since >= blockedMs;
      const requiresPreview = prior?.requiresPreview || cause === 'conflict' || !!checks?.preview;
      const requiresFunding = priorFunding || cause === 'funding';
      if (prior && prior.reported === reported && prior.requiresPreview === requiresPreview && priorFunding === requiresFunding) return;
      next = { since, cause, reported, requiresPreview, requiresFunding };
      if (reported && !prior?.reported) event = { kind: 'blocked', since, cause };
    } else if (prior?.reported) {
      // Waiting for a spread does not recheck a previous account conflict or limit.
      if ((prior.requiresPreview && rule.phase !== 'working') || (priorFunding && !checks?.funding)) return;
      event = { kind: 'recovered', since: prior.since, cause: prior.cause };
    }
    fence(() => {
      if (!db.prepare("SELECT 1 FROM native_spread_rules WHERE id=? AND ended=0 AND coalesce(json_extract(json,'$.revision'),0)=?")
        .get(rule.id, rule.revision ?? 0)) return;
      if (event) append(db, at, rule.id, rule.ticket, event);
      // Preserve the exact execution envelope, including legacy downgrade guards.
      if (next) db.prepare("UPDATE native_spread_rules SET json=json_set(json,'$.alert',json(?)) WHERE id=? AND ended=0").run(JSON.stringify(next), rule.id);
      else db.prepare("UPDATE native_spread_rules SET json=json_remove(json,'$.alert') WHERE id=? AND ended=0").run(rule.id);
    });
  } catch { /* An alert failure cannot stop the next evaluation or change order handling. */ }
}

export interface AdlNotices {
  start?: string;
  reconcile?: true;
  outcome?: 'completed' | 'manual_review';
}

export function publishAdlNotices(db: DatabaseSync, fence: Fence, item: NativeAdlIncident) {
  const pending = item.notices;
  if (!pending) return;
  fence(() => {
    const triggerSide = item.triggerSide ?? 'short';
    if (pending.start) append(db, item.createdAt, item.id, item, { kind: 'start', triggerSide, quantity: pending.start, paused: !!item.pausedRuleId });
    if (pending.reconcile) append(db, item.updatedAt, item.id, item, { kind: 'reconcile', triggerSide });
    if (pending.outcome) append(db, item.updatedAt, item.id, item, { kind: pending.outcome, triggerSide, quantity: item.reducedQuantity });
    db.prepare("UPDATE native_adl_incidents SET json=json_remove(json,'$.notices') WHERE id=?").run(item.id);
  });
}
