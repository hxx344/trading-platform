// Feishu alerts for the service. The notifier reads the executor's event log by sequence number and turns the
// events that need a person into messages; the messages wait in an outbox of their own database (notify.sqlite), so a
// slow or failing robot never touches the executor's database or holds up a job. Delivery is at
// least once: the cursor and the queued messages move in one transaction, and a send whose answer is lost is retried.
import { nativeAlertMessage } from '../native-spread/alerts.ts';
import { redactDiagnostic } from '../redact-diagnostic.ts';
import { createHmac } from 'node:crypto';
import { anySignal } from '../any-signal.mjs';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import {
  DEFAULT_SQLITE_JOURNAL_SIZE_LIMIT,
  expectSqliteNullableNumber,
  expectSqliteNullableString,
  expectSqliteNumber,
  expectSqliteString,
  queryRows,
  runPassiveCheckpoint,
  type SqliteRow,
  type WalCheckpointResult,
} from '../core/sqlite-base.ts';
import type { FeishuSecret } from './config.ts';
import { alertCategoryName, type AlertCategory } from './feishu-alerts.ts';
import { resolveAlertSeverity, type AlertPolicy } from './alert-policy.ts';
import type { AlertFallback } from './alert-fallback.ts';
import {
  MAX_ALERT_CARD_BYTES,
  buildTextAlertsCard,
  isValidFeishuCard,
  parseAlertText,
  redactCardValue,
  utf8ByteLength,
  type FeishuCard,
} from './feishu-card.ts';
import { sub } from '../decimal.ts';

const SEND_TIMEOUT_MS = 10_000;
const MAX_RESPONSE_BYTES = 64 * 1024;
const RETRY_BASE_MS = 5_000;
const RETRY_MAX_MS = 5 * 60_000;
const RATE_LIMIT_DEFAULT_MS = 30_000;
const MAX_RETRY_AFTER_MS = 30 * 60_000;
const MAX_FALLBACK_DEDUP = 500;
const RETENTION_MS = 7 * 24 * 3_600_000, PRUNE_EVERY_MS = 3_600_000, CHECKPOINT_EVERY_MS = 10 * 60_000;
const EVENTS_PER_POLL = 500;
/** Messages joined into one robot post; the robot allows a few posts per second at most. */
const LINES_PER_POST = 10;
const MAX_POST_BYTES = MAX_ALERT_CARD_BYTES;
const MAX_TEXT = 1_500;

class ResponseLimitError extends Error {}

async function readBoundedJson<T>(response: Response, maxBytes: number): Promise<T> {
  const contentLength = Number(response.headers?.get?.('content-length'));
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    await response.body?.cancel?.().catch(() => {});
    throw new ResponseLimitError(`飞书响应超过 ${maxBytes} 字节上限`);
  }
  if (response.body?.getReader) {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value?.byteLength) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new ResponseLimitError(`飞书响应超过 ${maxBytes} 字节上限`);
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) { merged.set(chunk, offset); offset += chunk.byteLength; }
    return JSON.parse(new TextDecoder().decode(merged)) as T;
  }
  if (typeof response.text === 'function') {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) throw new ResponseLimitError(`飞书响应超过 ${maxBytes} 字节上限`);
    return JSON.parse(text) as T;
  }
  return await response.json() as T;
}
// v0.101.1 sends solely by next_at. Keep protected rows beyond any live quote even if the service is rolled back.
const GUARDED_LEGACY_DUE = 8_640_000_000_000_000;
/** The market alerts' own outbox (M-3b), used while secrets.json has `feishuMonitor`. */
export const MONITOR_OUTBOX_FILE = 'notify-monitor.sqlite';
/** Newest outbox messages shown on the status page. */
const STATUS_RECENT = 20;
/** Repeats of one ongoing problem are posted at most this often. */
const REPEAT_MS = 30 * 60_000;
/** jobId: the event's job (two-leg job events only); older callers leave it out. */
export interface EventRow { seq: number; type: string; at: number; json: string; jobId?: string | null }
/** What an oil job message needs, in the shape of the executor's job view. */
export interface JobSummary {
  id: string;
  /** rebalance: one hynix order levelling the two legs' notional; its one leg is the order. */
  preset: 'same-exchange' | 'cross-exchange' | 'rebalance';
  /** Absent in summaries made before rebalance jobs existed. */
  rebalance?: { method: 'reduce' | 'add' } | null;
  action: 'open' | 'close';
  status: string;
  reason: string | null;
  /** The executor's zero-fill end code (docs/native-spread.md); absent or null otherwise and in older summaries. */
  endCode?: string | null;
  nativeLead?: { automatic: boolean };
  /** Absent in summaries made before hynix existed: oil. */
  market?: 'oil' | 'hynix' | 'goldoil' | 'native';
  /** One of the two jobs of a four-leg confirm (docs/oil.md 11); absent or null on every other job. */
  group?: { id: string; index: 0 | 1; peer: string } | null;
  legs: { venue: string; symbol: string; side: 'long' | 'short'; orderSide: 'buy' | 'sell'; plannedBarrels: string; filledBarrels: string; plannedQuantity?: string; filledQuantity?: string; averagePrice: string | null; previewQuote: { bid: string; ask: string } }[];
}
export const lasted = (ms: number): string => ms < 120_000 ? `${Math.round(ms / 1000)} 秒` : `${Math.round(ms / 60_000)} 分钟`;
/** 在通知库事务内同步重建混合汇总卡，正文和卡片只能包含本次新事件。 */
export type RenderPendingAlerts = (keys: ReadonlySet<string>) => { text: string; card: FeishuCard };

export interface NotifierOptions {
  file: string;
  /** Reads events after a sequence number, oldest first. */
  events(after: number, limit: number): EventRow[];
  latestSeq(): number;
  /** An oil job's view for its messages, or null when it cannot be read; absent where the service runs no jobs. */
  job?(id: string): JobSummary | null;
  feishu: FeishuSecret | null;
  /** The page's switch of a category (feishu-alerts.ts); a message of one switched off is logged and not queued. Absent: all on. */
  alertEnabled?(category: AlertCategory): boolean;
  /** Optional alert governance policy (quiet window, storm folding, restart coalescing, rate-limit state, Ack history). */
  policy?: AlertPolicy;
  /** Optional fallback delivery channels (Telegram / HTTPS Webhook) for P0 or degraded primary channel. */
  fallback?: AlertFallback;
  /** Minimum pacing gap (ms) between consecutive Feishu webhook posts within one flush batch; 0 disables sleep. */
  minSendGapMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  fetchImpl?: (url: string, init: RequestInit) => Promise<Response>;
  log?: (line: string) => void;
  /** Recheck the exact queued opportunity against current account evidence. Return its quote deadline in ms. */
  chainArbNotificationExpiry?: (key: string, text: string) => number | null;
}

const short = (value: unknown): string => typeof value === 'string' ? value.slice(0, 8) : '?';
const clip = (value: unknown, length = 300): string => redactDiagnostic(typeof value === 'string' ? value : JSON.stringify(value ?? '')).slice(0, length);
const VENUE_TEXT: Record<string, string> = { binance: 'Binance', bybit: 'Bybit', okx: 'OKX', variational: 'Variational' };
const JOB_TITLES: Record<string, string> = { accepted: '原油任务已确认', completed: '原油任务完成', attention: '原油任务转人工', failed: '原油任务失败', stopped: '原油任务已停止' };
/** Prices to at most 4 decimals, truncated: messages are read, not reconciled. */
const price = (value: string): string => {
  const [whole, fraction = ''] = value.split('.');
  const shown = fraction ? `${whole}.${fraction.slice(0, 4).replace(/0+$/, '')}`.replace(/\.$/, '') : whole!;
  return shown === '-0' ? '0' : shown;
};
const minus = (left: string, right: string): string | null => { try { return price(sub(left, right)); } catch { return null; } };
/**
 * One line per oil job state: venue, contracts and sides, barrels, then the fills' average prices and their spread (USDT per
 * barrel) once filled, or the preview's executable spread when the job was confirmed. Same venue: BZ − CL; across venues:
 * first leg's venue − second leg's venue.
 */
export function describeJob(summary: JobSummary | null, jobId: string, status: string, reason: string | null): string {
  const text = describePairJob(summary, jobId, status, reason);
  return summary?.group ? `${text}（四腿，另一交易所任务 ${short(summary.group.peer)}）` : text;
}
function describePairJob(summary: JobSummary | null, jobId: string, status: string, reason: string | null): string {
  if (summary?.market === 'hynix') return describeHynixJob(summary, jobId, status, reason);
  if (summary?.market === 'goldoil') return describeGoldOilJob(summary, jobId, status, reason);
  const tail = reason ? `：${clip(reason, 240)}` : '';
  if (summary?.market === 'native' && summary.preset === 'rebalance' && summary.legs.length === 1) {
    const leg = summary.legs[0]!, title = (JOB_TITLES[status] ?? status).replace('原油', '原生跨所');
    return `【${title}】${leg.symbol} ${summary.action === 'open' ? '单腿补齐' : '单腿只减'} · ${VENUE_TEXT[leg.venue] ?? leg.venue} ${leg.side === 'long' ? '多' : '空'} ${clip(leg.filledBarrels, 24)} / ${clip(leg.plannedBarrels, 24)} ${leg.symbol.slice(0, -4)} · 任务 ${short(jobId)}${tail}`;
  }
  // Without the job's details its market is unknown: the title names no product rather than a wrong one.
  if (!summary || summary.legs.length !== 2) return `【${(JOB_TITLES[status] ?? `原油任务${status}`).replace(/^原油/, '')}】任务 ${short(jobId)}（详情读取失败）${tail}`;
  const title = JOB_TITLES[status] ?? `原油任务${status}`;
  const [a, b] = summary.legs as [JobSummary['legs'][0], JobSummary['legs'][0]];
  const sideText = (side: string) => side === 'long' ? '多' : '空';
  const action = summary.action === 'open' ? '开仓' : '平仓';
  if (summary.market === 'native') {
    const unit = a.symbol.slice(0, -4);
    const legs = [a, b].map(leg => `${VENUE_TEXT[leg.venue] ?? leg.venue} ${sideText(leg.side)} ${clip(leg.filledBarrels, 24)} / ${clip(leg.plannedBarrels, 24)} ${unit}`);
    const transient = nativeTransientEnd(summary, status);
    // Wording kept free of fault words so a transient zero-fill end reads as progress (P2), not a fault to acknowledge.
    if (transient) return `【原生跨所任务零成交结束】${a.symbol} ${action} · ${legs.join('、')} · 任务 ${short(jobId)}：${transient}，两腿均无成交${summary.nativeLead?.automatic === false ? '，本次手动委托已结束，不会自动重试' : summary.nativeLead?.automatic ? '，后续请查看规则状态' : ''}`;
    const title = (JOB_TITLES[status] ?? status).replace('原油', '原生跨所');
    return `【${title}】${a.symbol} ${action} · ${legs.join('、')} · 任务 ${short(jobId)}${tail}`;
  }
  const same = summary.preset === 'same-exchange';
  const bz = same ? (a.symbol === 'BZUSDT' ? a : b) : null, cl = same ? (a.symbol === 'BZUSDT' ? b : a) : null;
  const where = same
    ? `${VENUE_TEXT[a.venue] ?? a.venue} 同所 ${action} ${bz!.side === 'long' ? '做多价差' : '做空价差'}（${sideText(bz!.side)} BZUSDT、${sideText(cl!.side)} CLUSDT）`
    : `${a.symbol} 跨所 ${action}（${VENUE_TEXT[a.venue] ?? a.venue} ${sideText(a.side)}、${VENUE_TEXT[b.venue] ?? b.venue} ${sideText(b.side)}）`;
  const spreadName = same ? 'BZ−CL' : `${VENUE_TEXT[a.venue] ?? a.venue}−${VENUE_TEXT[b.venue] ?? b.venue}`;
  const [high, low] = same ? [bz!, cl!] : [a, b];
  let numbers: string;
  if (status === 'accepted') {
    // The book side each leg trades against at the preview: a buy lifts the ask, a sell hits the bid.
    const at = (leg: typeof a) => leg.orderSide === 'buy' ? leg.previewQuote.ask : leg.previewQuote.bid;
    const spread = minus(at(high), at(low));
    numbers = `每腿 ${clip(a.plannedBarrels, 24)} 桶；预览可成交价 ${high.symbol === low.symbol ? (VENUE_TEXT[high.venue] ?? high.venue) : high.symbol} ${price(at(high))} / ${high.symbol === low.symbol ? (VENUE_TEXT[low.venue] ?? low.venue) : low.symbol} ${price(at(low))}${spread === null ? '' : `，价差 ${spreadName} ${spread} USDT/桶`}`;
  } else {
    const label = (leg: typeof a) => same ? leg.symbol : VENUE_TEXT[leg.venue] ?? leg.venue;
    const fills = [high, low].map(leg => `${label(leg)} ${clip(leg.filledBarrels, 24)} 桶${leg.averagePrice ? ` 均价 ${price(leg.averagePrice)}` : ''}`).join('、');
    const spread = high.averagePrice && low.averagePrice ? minus(high.averagePrice, low.averagePrice) : null;
    numbers = `计划每腿 ${clip(a.plannedBarrels, 24)} 桶；成交 ${fills}${spread === null ? '' : `；成交价差 ${spreadName} ${spread} USDT/桶`}`;
  }
  return `【${title}】${where}，${numbers}（任务 ${short(jobId)}）${tail}`;
}

/** gold ÷ oil, three decimals; null when either price is missing or not positive (docs/goldoil.md 2). */
const goldOilRatio = (gold: string | null | undefined, oil: string | null | undefined): string | null => {
  const g = Number(gold), o = Number(oil);
  return gold && oil && g > 0 && o > 0 ? (g / o).toFixed(3) : null;
};
/**
 * One line per gold-oil job state (docs/goldoil.md): venue, contracts and sides with the ratio direction (long the ratio is
 * long gold, short oil), each leg's quantity, then the fills' average prices and the ratio gold ÷ oil they make; across
 * venues the price difference of gold.
 */
function describeGoldOilJob(summary: JobSummary, jobId: string, status: string, reason: string | null): string {
  const title = `金油${(JOB_TITLES[status] ?? `原油任务${status}`).replace(/^原油/, '')}`;
  const tail = reason ? `：${clip(reason, 240)}` : '';
  if (summary.legs.length !== 2) return `【${title}】任务 ${short(jobId)}（详情读取失败）${tail}`;
  const [a, b] = summary.legs as [JobSummary['legs'][0], JobSummary['legs'][0]];
  const sideText = (side: string) => side === 'long' ? '多' : '空';
  const action = summary.action === 'open' ? '开仓' : '平仓';
  const same = summary.preset === 'same-exchange';
  const gold = same ? (a.symbol === 'XAUUSDT' ? a : b) : null, oil = same ? (a.symbol === 'XAUUSDT' ? b : a) : null;
  const where = same
    ? `${VENUE_TEXT[a.venue] ?? a.venue} 同所 ${action} ${gold!.side === 'long' ? '做多金油比' : '做空金油比'}（${sideText(gold!.side)} XAUUSDT、${sideText(oil!.side)} ${oil!.symbol}）`
    : `${a.symbol} 跨所 ${action}（${VENUE_TEXT[a.venue] ?? a.venue} ${sideText(a.side)}、${VENUE_TEXT[b.venue] ?? b.venue} ${sideText(b.side)}）`;
  const label = (leg: typeof a) => same ? leg.symbol : VENUE_TEXT[leg.venue] ?? leg.venue;
  let numbers: string;
  if (status === 'accepted') {
    const at = (leg: typeof a) => leg.orderSide === 'buy' ? leg.previewQuote.ask : leg.previewQuote.bid;
    const legsText = [a, b].map(leg => `${label(leg)} ${clip(leg.plannedQuantity ?? leg.plannedBarrels, 24)} 可成交价 ${price(at(leg))}`).join('、');
    const value = same ? goldOilRatio(at(gold!), at(oil!)) : minus(at(a), at(b));
    numbers = `计划 ${legsText}${value === null ? '' : same ? `，金油比 ${value}` : `，价差 ${label(a)}−${label(b)} ${value} USDT`}`;
  } else {
    const fills = [a, b].map(leg => `${label(leg)} ${clip(leg.filledQuantity ?? leg.filledBarrels, 24)}${leg.averagePrice ? ` 均价 ${price(leg.averagePrice)}` : ''}`).join('、');
    const value = same ? goldOilRatio(gold!.averagePrice, oil!.averagePrice) : a.averagePrice && b.averagePrice ? minus(a.averagePrice, b.averagePrice) : null;
    numbers = `成交 ${fills}${value === null ? '' : same ? `；成交金油比 ${value}` : `；成交价差 ${label(a)}−${label(b)} ${value} USDT`}`;
  }
  return `【${title}】${where}，${numbers}（任务 ${short(jobId)}）${tail}`;
}

const HYNIX_NAMES: Record<string, string> = { SKHYUSDT: 'ADR', SKHYNIXUSDT: '正股' };
/** (adr × 10 ÷ ordinary − 1) × 100, two decimals; null when either price is missing or not positive. */
const premium = (adr: string | null | undefined, ordinary: string | null | undefined): string | null => {
  const a = Number(adr), o = Number(ordinary);
  return adr && ordinary && a > 0 && o > 0 ? ((a * 10 / o - 1) * 100).toFixed(2) : null;
};
/**
 * One line per hynix job state (docs/hynix.md): venue, contracts and sides, each leg's quantity, then the fills' average
 * prices and the ADR premium over a tenth of the ordinary share; across venues the price difference of the one contract.
 */
function describeHynixJob(summary: JobSummary, jobId: string, status: string, reason: string | null): string {
  if (summary.preset === 'rebalance') return describeRebalanceJob(summary, jobId, status, reason);
  const title = `海力士${(JOB_TITLES[status] ?? `原油任务${status}`).replace(/^原油/, '')}`;
  const tail = reason ? `：${clip(reason, 240)}` : '';
  if (summary.legs.length !== 2) return `【${title}】任务 ${short(jobId)}（详情读取失败）${tail}`;
  const [a, b] = summary.legs as [JobSummary['legs'][0], JobSummary['legs'][0]];
  const sideText = (side: string) => side === 'long' ? '多' : '空';
  const action = summary.action === 'open' ? '开仓' : '平仓';
  const same = summary.preset === 'same-exchange';
  const adr = same ? (a.symbol === 'SKHYUSDT' ? a : b) : null, ordinary = same ? (a.symbol === 'SKHYUSDT' ? b : a) : null;
  const where = same
    ? `${VENUE_TEXT[a.venue] ?? a.venue} 同所 ${action} ${adr!.side === 'long' ? '做多溢价' : '做空溢价'}（${sideText(adr!.side)} SKHYUSDT、${sideText(ordinary!.side)} SKHYNIXUSDT）`
    : `${a.symbol} 跨所 ${action}（${VENUE_TEXT[a.venue] ?? a.venue} ${sideText(a.side)}、${VENUE_TEXT[b.venue] ?? b.venue} ${sideText(b.side)}）`;
  const label = (leg: typeof a) => same ? HYNIX_NAMES[leg.symbol] ?? leg.symbol : VENUE_TEXT[leg.venue] ?? leg.venue;
  let numbers: string;
  if (status === 'accepted') {
    const at = (leg: typeof a) => leg.orderSide === 'buy' ? leg.previewQuote.ask : leg.previewQuote.bid;
    const legsText = [a, b].map(leg => `${label(leg)} ${clip(leg.plannedQuantity ?? leg.plannedBarrels, 24)} 可成交价 ${price(at(leg))}`).join('、');
    const value = same ? premium(at(adr!), at(ordinary!)) : minus(at(a), at(b));
    numbers = `计划 ${legsText}${value === null ? '' : same ? `，溢价 ${value}%` : `，价差 ${label(a)}−${label(b)} ${value} USDT`}`;
  } else {
    const fills = [a, b].map(leg => `${label(leg)} ${clip(leg.filledQuantity ?? leg.filledBarrels, 24)}${leg.averagePrice ? ` 均价 ${price(leg.averagePrice)}` : ''}`).join('、');
    const value = same ? premium(adr!.averagePrice, ordinary!.averagePrice) : a.averagePrice && b.averagePrice ? minus(a.averagePrice, b.averagePrice) : null;
    numbers = `成交 ${fills}${value === null ? '' : same ? `；成交溢价 ${value}%` : `；成交价差 ${label(a)}−${label(b)} ${value} USDT`}`;
  }
  return `【${title}】${where}，${numbers}（任务 ${short(jobId)}）${tail}`;
}

/** A hynix rebalance (docs/hynix.md 7.3): one order on one contract, so venue, contract, which way, quantity and its fill. */
function describeRebalanceJob(summary: JobSummary, jobId: string, status: string, reason: string | null): string {
  const title = `海力士调平${(JOB_TITLES[status] ?? `原油任务${status}`).replace(/^原油/, '')}`;
  const tail = reason ? `：${clip(reason, 240)}` : '';
  const leg = summary.legs[0];
  if (!leg || summary.legs.length !== 1) return `【${title}】任务 ${short(jobId)}（详情读取失败）${tail}`;
  const reduce = (summary.rebalance?.method ?? (summary.action === 'close' ? 'reduce' : 'add')) === 'reduce';
  const where = `${VENUE_TEXT[leg.venue] ?? leg.venue} ${reduce ? '减仓调平' : '加仓调平'} ${HYNIX_NAMES[leg.symbol] ?? leg.symbol}（${leg.symbol}）${leg.side === 'long' ? '多头' : '空头'}`;
  const planned = clip(leg.plannedQuantity ?? leg.plannedBarrels, 24);
  const numbers = status === 'accepted'
    ? `计划 ${planned}，可成交价 ${price(leg.orderSide === 'buy' ? leg.previewQuote.ask : leg.previewQuote.bid)}`
    : `计划 ${planned}，成交 ${clip(leg.filledQuantity ?? leg.filledBarrels, 24)}${leg.averagePrice ? ` 均价 ${price(leg.averagePrice)}` : ''}`;
  return `【${title}】${where}，${numbers}（任务 ${short(jobId)}）${tail}`;
}

/**
 * The alert category of each event type that makes a message; job events choose theirs below. The ASTER pair events
 * (transfer-*, adl-*) left with the pairs (docs/pair-removal.md): an old log row of theirs makes no message.
 */
export const EVENT_CATEGORIES: Readonly<Record<string, AlertCategory>> = {
  'native-alert': 'native-rule-fault',
  'job-accepted': 'job-fault', 'job-finished': 'job-fault',
  'four-leg-unbalanced': 'job-fault', 'operation-mismatch': 'job-fault', 'strategy-identity-mismatch': 'job-fault', 'four-leg-deviation': 'job-fault', 'four-leg-halted': 'job-fault',
};
/**
 * Native zero-fill ends that leave no exposure and are retried by the rule later (docs/native-spread.md): the label shown
 * instead of the raw reason. native_non_ioc, native_not_created and code-less rejections stay faults.
 */
const NATIVE_TRANSIENT_ENDS: Readonly<Record<string, string>> = {
  price_moved: '发送前盘口越过价格保护界限',
  lead_unfilled: '首腿保护限价单零成交',
  native_price_rejected: '首腿因价格保护被交易所退回',
  native_quote: '盘口暂时缺失或不够新',
  native_pre_send: '发送前临时条件不满足',
  native_budget: '发送前名义额超出额度',
};
const zeroFill = (value: string | undefined): boolean => value === undefined || /^0+(?:\.0+)?$/.test(value);
function nativeTransientEnd(summary: JobSummary | null, status: string): string | null {
  if (!summary || summary.market !== 'native' || status !== 'failed' || !summary.endCode) return null;
  if (summary.legs.length !== 2) return null;
  const label = NATIVE_TRANSIENT_ENDS[summary.endCode];
  if (!label || !summary.legs.every(leg => typeof leg.filledBarrels === 'string' && zeroFill(leg.filledBarrels) && zeroFill(leg.filledQuantity))) return null;
  return label;
}
/** A job's confirmation and its ordinary ends go by product; anything else, or a job whose details cannot be read, is a fault. */
function jobCategory(summary: JobSummary | null, status: string): AlertCategory {
  if (nativeTransientEnd(summary, status)) return 'job-native';
  if (!summary || !['accepted', 'completed', 'stopped'].includes(status)) return 'job-fault';
  if (summary.market === 'hynix') return summary.preset === 'rebalance' ? 'job-hynix-rebalance' : 'job-hynix';
  return summary.market === 'goldoil' ? 'job-goldoil' : summary.market === 'native' ? 'job-native' : 'job-oil';
}

/**
 * A message for the event, with a key that suppresses repeats of an ongoing problem (repeatKey), or one that lets a message
 * out only once ever (onceKey: one per job and state), or null for routine events. Each carries its alert category.
 */
export function describeEvent(row: EventRow, job?: (id: string) => JobSummary | null): { text: string; category: AlertCategory; repeatKey?: string; onceKey?: string } | null {
  const message = eventMessage(row, job);
  // An event type added without a category is treated as a service fault rather than left to a progress switch.
  return message && { ...message, category: message.category ?? EVENT_CATEGORIES[row.type] ?? 'service-fault' };
}
function eventMessage(row: EventRow, job?: (id: string) => JobSummary | null): { text: string; category?: AlertCategory; repeatKey?: string; onceKey?: string } | null {
  let detail: Record<string, unknown>;
  try { detail = JSON.parse(row.json) as Record<string, unknown>; } catch { detail = {}; }
  switch (row.type) {
    case 'native-alert': return nativeAlertMessage(detail);
    case 'job-accepted':
    case 'job-finished': {
      if (!job || typeof row.jobId !== 'string') return null;
      const status = row.type === 'job-accepted' ? 'accepted' : typeof detail.status === 'string' ? detail.status : '?';
      let summary: JobSummary | null;
      try { summary = job(row.jobId); } catch { summary = null; }
      return { text: describeJob(summary, row.jobId, status, row.type === 'job-finished' && typeof detail.reason === 'string' ? detail.reason : null), category: jobCategory(summary, status), onceKey: `job:${row.jobId}:${status}` };
    }
    case 'four-leg-unbalanced':
      // Written once both jobs of a four-leg group are over (docs/oil.md 11.3); one message per group.
      return { text: `【四腿成交不等】四腿组 ${short(detail.group)}（任务 ${short(row.jobId)} 与 ${short(detail.peer)}）：${Array.isArray(detail.details) ? detail.details.map(item => clip(item)).join('；') : '?'}${detail.attention ? '；有任务需人工处理，委托仍在核对，成交以结束时为准' : '（以两个任务结束时为准）'}；请到交易所核对两所敞口`, onceKey: `four-leg:${clip(detail.group, 64)}` };
    // Two-leg jobs that stopped short of a decision: nothing finishes them, so without these a person hears nothing.
    case 'operation-mismatch':
      return { text: `【委托待人工核对】任务 ${short(row.jobId)}：查无原委托，但当前持仓或挂单与已知成交不一致，委托保留为待核对；请在交易页核对持仓后处理`, onceKey: `operation-mismatch:${clip(detail.op, 64)}` };
    case 'strategy-identity-mismatch':
      return { text: `【追价策略身份不一致】任务 ${short(row.jobId)}：策略编号 ${clip(detail.strategyId, 40)} 的查询回报与本委托身份不一致，${detail.verified ? '不再对其发送停止，任务转人工处理' : '该委托按结果未知处理，需人工核对'}`, onceKey: `strategy-mismatch:${clip(detail.op, 64)}` };
    case 'four-leg-deviation':
      return { text: `【四腿首腿偏离计划】任务 ${short(row.jobId)}：${clip(detail.reason)}；另一交易所的任务随之暂停新首腿`, onceKey: `four-leg-deviation:${clip(row.jobId, 64)}` };
    case 'four-leg-halted':
      return { text: `【四腿另一任务已暂停】任务 ${short(row.jobId)}（因任务 ${short(detail.by)}：${clip(detail.reason)}）：不再发送新的首腿，撤销首腿挂单，已成交部分照常对冲`, onceKey: `four-leg-halted:${clip(row.jobId, 64)}` };
    default:
      return null;
  }
}

/** Feishu custom robot signature: base64 HMAC-SHA256 keyed by "timestamp\nsecret" over an empty message. */
export const feishuSign = (timestampSeconds: number, secret: string): string => createHmac('sha256', `${timestampSeconds}\n${secret}`).update('').digest('base64');

/** 飞书发送错误：保留原有可读文案，并附带 HTTP/业务码与限流（code 11233 / 11232 / HTTP 429）标记。 */
export class FeishuSendError extends Error {
  readonly status?: number;
  readonly code?: number;
  readonly rateLimited: boolean;
  readonly retryAfterMs?: number;
  constructor(message: string, detail: { status?: number; code?: number; rateLimited: boolean; retryAfterMs?: number }) {
    super(message);
    this.status = detail.status;
    this.code = detail.code;
    this.rateLimited = detail.rateLimited;
    this.retryAfterMs = detail.retryAfterMs;
  }
}

export function isFeishuRateLimit(status: number, code: unknown, msg: unknown): boolean {
  if (status === 429) return true;
  if (code === 11233 || code === 11232) return true;
  return typeof msg === 'string' && /rate\s*limit|too\s*many\s*requests|frequency\s*limit|频率超限|限流/i.test(msg);
}

function parseRetryAfterMs(response: Response): number | undefined {
  const raw = response.headers?.get?.('retry-after');
  if (!raw) return undefined;
  const seconds = Number(raw.trim());
  if (!Number.isFinite(seconds) || seconds <= 0) return undefined;
  return Math.min(MAX_RETRY_AFTER_MS, Math.max(RETRY_BASE_MS, Math.ceil(seconds * 1000)));
}

/**
 * One signed post to a custom robot (10-second timeout, no retry here: the caller decides). Throws on an HTTP error or a
 * non-zero robot code, with both in the message.
 */
export async function sendFeishu(feishu: FeishuSecret, message: Record<string, unknown>, { fetchImpl = (url, init) => fetch(url, init), now = Date.now, opportunityReceipt = false, signal }: { fetchImpl?: (url: string, init: RequestInit) => Promise<Response>; now?: () => number; opportunityReceipt?: boolean; signal?: AbortSignal } = {}): Promise<void> {
  const timestamp = Math.floor(now() / 1000);
  const body = { ...(feishu.secret ? { timestamp: String(timestamp), sign: feishuSign(timestamp, feishu.secret) } : {}), ...message };
  let response: Response;
  try {
    const reqSignal = signal ? anySignal([signal], SEND_TIMEOUT_MS) : AbortSignal.timeout(SEND_TIMEOUT_MS);
    response = await fetchImpl(feishu.webhook, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      ...(opportunityReceipt ? { redirect: 'error' } : {}), signal: reqSignal });
  } catch (error) {
    if (opportunityReceipt) throw Object.assign(new Error('飞书连接失败或超时'), { uncertain: true });
    throw new Error(redactDiagnostic(error instanceof Error ? error.message : String(error)));
  }
  let answer: { code?: unknown; StatusCode?: unknown; msg?: unknown } = {};
  try {
    answer = await readBoundedJson<typeof answer>(response, MAX_RESPONSE_BYTES);
  } catch (error) {
    if (error instanceof ResponseLimitError) throw error;
    /* judged by status below */
  }
  const code = answer?.code ?? answer?.StatusCode;
  const rateLimited = isFeishuRateLimit(response.status, code, answer?.msg);
  const retryAfterMs = rateLimited ? parseRetryAfterMs(response) : undefined;
  if (opportunityReceipt) {
    if (!response.ok) throw Object.assign(new FeishuSendError(`飞书返回 HTTP ${response.status}`, { status: response.status, rateLimited, retryAfterMs }), { uncertain: response.status >= 500 });
    if (!Number.isInteger(code)) throw Object.assign(new Error('飞书未返回可确认的业务状态码'), { uncertain: true });
    if (code !== 0) throw new FeishuSendError(`飞书拒绝本次提醒（业务码 ${String(code)}）`, { status: response.status, code: Number(code), rateLimited, retryAfterMs });
    return;
  }
  if (response.ok && !Number.isInteger(code)) throw new Error('飞书未返回可确认的业务状态码');
  if (!response.ok || code !== 0) {
    throw new FeishuSendError(
      `飞书返回 HTTP ${response.status}${Number.isInteger(code) ? ` code ${code}` : ''}${typeof answer?.msg === 'string' ? ` ${redactDiagnostic(answer.msg).slice(0, 80)}` : ''}`,
      { status: response.status, ...(Number.isInteger(code) ? { code: Number(code) } : {}), rateLimited, retryAfterMs },
    );
  }
}

export function createNotifier({ file, events, latestSeq, job, feishu, alertEnabled, policy, fallback, minSendGapMs = 0, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), now = Date.now, fetchImpl = (url, init) => fetch(url, init), log = line => process.stderr.write(`${line}\n`), chainArbNotificationExpiry }: NotifierOptions) {
  const db = new DatabaseSync(file);
  const tx = <T>(operation: () => T): T => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = operation();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      if (db.isTransaction) {
        try { db.exec('ROLLBACK'); } catch { /* preserve primary transaction failure */ }
      }
      throw error;
    }
  };
  try {
    db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=2000; PRAGMA cache_size=-256; PRAGMA temp_store=FILE; PRAGMA journal_size_limit=${DEFAULT_SQLITE_JOURNAL_SIZE_LIMIT};
      CREATE TABLE IF NOT EXISTS cursor (id INTEGER PRIMARY KEY CHECK (id = 1), seq INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS outbox (id INTEGER PRIMARY KEY AUTOINCREMENT, created_at INTEGER NOT NULL, text TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL, sent_at INTEGER, last_error TEXT, repeat_key TEXT, guarded_due_at INTEGER, card_json TEXT);
      CREATE INDEX IF NOT EXISTS outbox_due ON outbox(sent_at, next_at);
      CREATE TABLE IF NOT EXISTS repeats (key TEXT PRIMARY KEY, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS once (key TEXT PRIMARY KEY, at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS outbox_created ON outbox(created_at);
      CREATE INDEX IF NOT EXISTS repeats_at ON repeats(at);
      CREATE INDEX IF NOT EXISTS once_at ON once(at);`);
    // A fresh outbox starts at the current end of the log: history from before the notifier existed is not replayed.
    if (!db.prepare('SELECT 1 FROM cursor').get()) db.prepare('INSERT INTO cursor(id, seq) VALUES (1, ?)').run(latestSeq());
    // Older outboxes retained only the rendered message. Those opportunities have no matching account proof.
    tx(() => {
      const existing = db.prepare("SELECT name FROM pragma_table_info('outbox')").all().map(row => row.name);
      if (!existing.includes('repeat_key')) db.exec('ALTER TABLE outbox ADD COLUMN repeat_key TEXT');
      if (!existing.includes('guarded_due_at')) db.exec('ALTER TABLE outbox ADD COLUMN guarded_due_at INTEGER');
      if (!existing.includes('card_json')) db.exec('ALTER TABLE outbox ADD COLUMN card_json TEXT');
      // Check on every open: a prior version may have run in between two starts of this one.
      db.exec(`DELETE FROM outbox WHERE sent_at IS NULL AND (repeat_key GLOB 'chain-arb:*' OR
        (repeat_key IS NULL AND text GLOB '【链上折价套利】*'))`);
      db.prepare("UPDATE outbox SET guarded_due_at = next_at, next_at = ? WHERE sent_at IS NULL AND repeat_key GLOB 'chain-arb-deposit:*' AND guarded_due_at IS NULL").run(GUARDED_LEGACY_DUE);
      db.exec('CREATE INDEX IF NOT EXISTS outbox_current_due ON outbox(COALESCE(guarded_due_at, next_at)) WHERE sent_at IS NULL');
    });
  } catch (error) {
    try { db.close(); } catch { /* preserve open/init error */ }
    throw error;
  }
  const stmtCache = new Map<string, StatementSync>();
  const stmt = (sql: string): StatementSync => {
    let prepared = stmtCache.get(sql);
    if (!prepared) {
      prepared = db.prepare(sql);
      if (stmtCache.size < 64) stmtCache.set(sql, prepared);
    }
    return prepared;
  };
  const fallbackSentOutboxIds = new Set<number>();
  const pendingFallbacks = new Set<Promise<void>>();
  let localConsecutiveFailures = 0;
  let localRateLimitedUntil: number | null = null;

  const rememberFallbackOutboxId = (outboxId: number): void => {
    if (fallbackSentOutboxIds.size >= MAX_FALLBACK_DEDUP) {
      const oldest = fallbackSentOutboxIds.values().next().value;
      if (oldest !== undefined) fallbackSentOutboxIds.delete(oldest);
    }
    fallbackSentOutboxIds.add(outboxId);
  };

  const launchFallback = (entry: { severity: 'P0' | 'P1' | 'P2'; title: string; text: string; reason: string; at: number; historyId?: number | null; outboxId?: number | null }): void => {
    if (!fallback) return;
    if (typeof entry.outboxId === 'number') {
      if (fallbackSentOutboxIds.has(entry.outboxId)) return;
      rememberFallbackOutboxId(entry.outboxId);
    }
    const task = fallback.dispatch({
      severity: entry.severity,
      title: entry.title,
      text: entry.text,
      reason: entry.reason,
      at: entry.at,
    }).then(result => {
      if (result.delivered) {
        policy?.markFallbackDelivered({ historyId: entry.historyId ?? null, outboxId: entry.outboxId ?? null });
      }
    }).catch(() => { /* fallback 内部已记脱敏日志 */ }).finally(() => {
      pendingFallbacks.delete(task);
    });
    pendingFallbacks.add(task);
  };

  const primaryHealthSnapshot = (at: number) => {
    if (policy) return policy.primaryHealth(at);
    return {
      consecutiveFailures: localConsecutiveFailures,
      rateLimited: localRateLimitedUntil !== null && at < localRateLimitedUntil,
      rateLimitedUntil: localRateLimitedUntil !== null && at < localRateLimitedUntil ? localRateLimitedUntil : null,
    };
  };

  const isGuardedChainArb = (key: string | null, text: string): boolean =>
    key !== null || text.startsWith('【链上折价套利】');
  const rowDeadline = (key: string | null, text: string): number => {
    if (!isGuardedChainArb(key, text)) return Infinity;
    try {
      const expires = key?.startsWith('chain-arb-deposit:') && chainArbNotificationExpiry?.(key, text);
      return typeof expires === 'number' && Number.isSafeInteger(expires) ? expires : 0;
    } catch {
      return 0;
    }
  };

  interface PostCommitAction {
    record?: Parameters<AlertPolicy['recordAlert']>[0];
    fallback?: { severity: 'P0' | 'P1' | 'P2'; title: string; text: string; reason: string; at: number; outboxId: number | null; repeatKey?: string | null };
  }
  let activePostCommit: PostCommitAction[] | null = null;
  const runPostCommit = (actions: readonly PostCommitAction[]): void => {
    for (const action of actions) {
      let historyId: number | null = null;
      if (action.record && policy) {
        historyId = policy.recordAlert(action.record);
      }
      if (action.fallback) {
        const guarded = isGuardedChainArb(action.fallback.repeatKey ?? null, action.fallback.text);
        if (!guarded || rowDeadline(action.fallback.repeatKey ?? null, action.fallback.text) > now()) {
          launchFallback({ ...action.fallback, historyId });
        }
      }
    }
  };
  const txWithSideEffects = <T>(operation: () => T): T => {
    const actions: PostCommitAction[] = [];
    activePostCommit = actions;
    let result: T;
    try {
      result = tx(operation);
    } finally {
      activePostCommit = null;
    }
    runPostCommit(actions);
    return result;
  };
  const enqueuePostCommit = (action: PostCommitAction): void => {
    if (activePostCommit) activePostCommit.push(action);
    else runPostCommit([action]);
  };

  interface InsertOutcome {
    /** True when queued to the robot outbox, deduplicated by onceKey(s), OR intentionally suppressed by switch/quiet/storm/restart policy while a robot exists. */
    accepted: boolean;
    outboxId: number | null;
    suppressed: boolean;
    deduplicated?: boolean;
  }

  /** The queued message's outcome (outbox id is null without a robot or when intentionally suppressed by switch/policy). */
  const insertDetailed = (
    text: string,
    at: number,
    repeatKey: string | null = null,
    category?: AlertCategory,
    card: FeishuCard | null = null,
    options: { bypassPolicy?: boolean; internalNotice?: boolean } = {},
  ): InsertOutcome => {
    const bypassPolicy = Boolean(options.bypassPolicy);
    const internalNotice = Boolean(options.internalNotice);
    text = redactDiagnostic(text);
    const guarded = isGuardedChainArb(repeatKey, text);
    const severity = resolveAlertSeverity(text, category);
    const title = parseAlertText(text).title;
    // Switched off on the page: the line still reaches the log tab, nothing is queued.
    if (category && alertEnabled && !alertEnabled(category)) {
      log(`告警：${text}（「${alertCategoryName(category)}」的飞书通知已关闭，未发送）`);
      if (policy) enqueuePostCommit({ record: { at, severity, category, title, text, status: 'muted_switch', ackRequired: false } });
      return { accepted: feishu !== null, outboxId: null, suppressed: true };
    }
    if (policy && !bypassPolicy && !guarded) {
      const decision = policy.evaluate({ text, category, at });
      if (decision.action === 'coalesce_restart') {
        log(`告警：${text}（重启合并窗口内，将合并发送）`);
        enqueuePostCommit({ record: { at, severity: decision.severity, category, title: decision.title, text, status: 'coalesced_restart', ackRequired: false } });
        return { accepted: feishu !== null, outboxId: null, suppressed: true };
      }
      if (decision.action === 'mute_quiet') {
        log(`告警：${text}（维护静默窗生效，仅记日志未发送）`);
        enqueuePostCommit({ record: { at, severity: decision.severity, category, title: decision.title, text, status: 'muted_quiet', ackRequired: decision.severity === 'P0' || decision.severity === 'P1' } });
        return { accepted: feishu !== null, outboxId: null, suppressed: true };
      }
      if (decision.action === 'fold_storm') {
        log(`告警：${text}（触发告警风暴折叠，已累计折叠 ${decision.foldedCount ?? 1} 条）`);
        enqueuePostCommit({ record: { at, severity: decision.severity, category, title: decision.title, text, status: 'folded_storm', foldedCount: decision.foldedCount ?? 1, ackRequired: false } });
        return { accepted: feishu !== null, outboxId: null, suppressed: true };
      }
    }
    let cardJson: string | null = null;
    if (card) {
      const safeCard = redactCardValue(card, redactDiagnostic);
      if (isValidFeishuCard(safeCard, MAX_POST_BYTES)) {
        cardJson = JSON.stringify(safeCard);
      } else {
        log(`告警卡片结构无效或超过 ${MAX_POST_BYTES} 字节上限，已回落通用卡片格式`);
      }
    }
    // Logged once the row is in (a rolled-back insert would otherwise read as an alert that went out).
    const id = feishu ? Number(stmt('INSERT INTO outbox(created_at, text, next_at, repeat_key, guarded_due_at, card_json) VALUES (?, ?, ?, ?, ?, ?)')
      .run(at, text.slice(0, MAX_TEXT), guarded ? GUARDED_LEGACY_DUE : at, repeatKey, guarded ? at : null, cardJson).lastInsertRowid) : null;
    log(`告警：${text}`);
    const action: PostCommitAction = {};
    if (policy) {
      action.record = {
        at,
        severity,
        category,
        title,
        text,
        status: feishu ? 'queued' : 'logged_only',
        outboxId: id,
        ackRequired: !internalNotice && (severity === 'P0' || severity === 'P1'),
      };
    }
    if (fallback && !internalNotice) {
      const health = primaryHealthSnapshot(at);
      const check = fallback.shouldDispatch({
        severity,
        primaryConfigured: feishu !== null,
        primaryConsecutiveFailures: health.consecutiveFailures,
        primaryRateLimited: health.rateLimited,
      });
      if (check.send && (!guarded || rowDeadline(repeatKey, text) > at)) {
        action.fallback = { severity, title, text, reason: check.reason, at, outboxId: id, repeatKey };
      }
    }
    if (action.record || action.fallback) enqueuePostCommit(action);
    return { accepted: id !== null, outboxId: id, suppressed: false };
  };
  const insert = (
    text: string,
    at: number,
    repeatKey: string | null = null,
    category?: AlertCategory,
    card: FeishuCard | null = null,
    options: { bypassPolicy?: boolean; internalNotice?: boolean } = {},
  ): number | null => insertDetailed(text, at, repeatKey, category, card, options).outboxId;
  /** False when the same ongoing problem was already posted within REPEAT_MS. */
  const isRepeatFresh = (key: string, at: number): boolean => {
    const last = stmt('SELECT at FROM repeats WHERE key = ?').get(key) as { at: number } | undefined;
    return !last || at - last.at >= REPEAT_MS;
  };
  const markRepeat = (key: string, at: number): void => {
    stmt('INSERT INTO repeats(key, at) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET at = excluded.at').run(key, at);
  };
  const fresh = (key: string, at: number): boolean => {
    if (!isRepeatFresh(key, at)) return false;
    markRepeat(key, at);
    return true;
  };
  /** False when a message with this key was already queued (kept for the outbox retention period). */
  const first = (key: string, at: number): boolean => Number(stmt('INSERT OR IGNORE INTO once(key, at) VALUES (?, ?)').run(key, at).changes) > 0;
  function pollEvents(at: number): void {
    for (;;) {
      const after = (stmt('SELECT seq FROM cursor WHERE id = 1').get() as { seq: number }).seq;
      const rows = events(after, EVENTS_PER_POLL);
      if (!rows.length) break;
      txWithSideEffects(() => {
        for (const row of rows) {
          const message = describeEvent(row, job);
          if (message && (!message.repeatKey || fresh(message.repeatKey, at)) && (!message.onceKey || first(message.onceKey, at))) insert(message.text, at, null, message.category);
        }
        stmt('UPDATE cursor SET seq = ? WHERE id = 1').run(rows.at(-1)!.seq);
      });
      if (rows.length < EVENTS_PER_POLL) break;
    }
  }

  function poll(): void { pollEvents(now()); }

  /**
   * Queues a message that does not come from the event log (start, stop, lost lease, market alerts); its outbox id, null
   * without a robot or when its category is switched off. Messages with a setting of their own name no category.
   */
  function notify(text: string, category?: AlertCategory, options?: { bypassPolicy?: boolean; internalNotice?: boolean }): number | null {
    return txWithSideEffects(() => insert(text, now(), null, category, null, options));
  }
  /** Queues a pre-built Feishu Card 2.0 alert while keeping a concise human-readable `text` for logs, status page and rollback. */
  function notifyCard(text: string, card: FeishuCard, category?: AlertCategory, options?: { bypassPolicy?: boolean; internalNotice?: boolean }): number | null {
    return txWithSideEffects(() => insert(text, now(), null, category, card, options));
  }
  /** 供带独立冷却/游标的监控模块使用：区分「策略/开关有意抑制或幂等键去重（accepted=true）」与「无机器人（accepted=false）」。 */
  function enqueue(
    text: string,
    options: {
      card?: FeishuCard;
      category?: AlertCategory;
      bypassPolicy?: boolean;
      internalNotice?: boolean;
      onceKey?: string;
      onceKeys?: readonly string[];
      renderPending?: RenderPendingAlerts;
    } = {},
  ): InsertOutcome {
    return txWithSideEffects(() => {
      const at = now();
      const rawKeys = [
        ...(options.onceKey ? [options.onceKey] : []),
        ...(options.onceKeys ?? []),
      ];
      const keys = [...new Set(rawKeys.map(k => k.trim()).filter(Boolean))];
      if (keys.length === 0) {
        return insertDetailed(text, at, null, options.category, options.card ?? null, options);
      }
      const seenStmt = stmt('SELECT 1 FROM once WHERE key = ?');
      const pending = keys.filter(key => !seenStmt.get(key));
      if (pending.length === 0) {
        return { accepted: true, outboxId: null, suppressed: false, deduplicated: true };
      }
      const message = pending.length !== keys.length && options.renderPending
        ? options.renderPending(new Set(pending))
        : { text, card: options.card ?? null };
      const outcome = insertDetailed(message.text, at, null, options.category, message.card, options);
      if (outcome.accepted) {
        const markOnce = stmt('INSERT OR IGNORE INTO once(key, at) VALUES (?, ?)');
        for (const key of pending) markOnce.run(key, at);
      }
      return outcome;
    });
  }
  function notifyRepeating(key: string, text: string): void {
    const guarded = key.startsWith('chain-arb-deposit:') || key.startsWith('chain-arb:');
    txWithSideEffects(() => {
      const at = now();
      if (guarded) {
        if (!isRepeatFresh(key, at)) return;
        const outcome = insertDetailed(text, at, key, undefined, null, { bypassPolicy: true });
        if (outcome.outboxId !== null) markRepeat(key, at);
        return;
      }
      if (fresh(key, at)) insert(text, at, null);
    });
  }
  /** Like notify, once per key while the key is kept (the outbox retention period); false when already sent, true when queued (or only logged without a robot). */
  function notifyOnce(key: string, text: string, category?: AlertCategory): boolean {
    return txWithSideEffects(() => { const at = now(); if (!first(key, at)) return false; insert(text, at, null, category); return true; });
  }

  async function postCard(card: FeishuCard): Promise<void> {
    if (!feishu) return;
    await sendFeishu(feishu, { msg_type: 'interactive', card }, { fetchImpl, now });
  }

  let sending = false, pruneAt = 0, checkpointAt = now() + CHECKPOINT_EVERY_MS;
  const expireOutbox = db.prepare('DELETE FROM outbox WHERE created_at < ?');
  const expireRepeats = db.prepare('DELETE FROM repeats WHERE at < ?');
  const expireOnce = db.prepare('DELETE FROM once WHERE at < ?');

  /**
   * 飞书限流退避期内游标扫描全部到期未发记录：
   * - 按 `id > lastId` 分页遍历，消除 `LIMIT 10` 队头死锁导致第 11 条之后的 P0/P1 告警向备用通道兜底饥饿；
   * - 每条仅触发一次备用通道（`fallbackSentOutboxIds` 去重），受保护链上机会先复核时效并清理过期行；
   * - 将未过期记录的下次投递时刻推进至 `rateLimitedUntil`（受保护行只推 `guarded_due_at`，保持 `next_at` 回退兼容），避免退避期内每轮重复扫描与 `lstatSync`。
   */
  const drainRateLimitedDueRows = (scanAt: number): void => {
    const health = primaryHealthSnapshot(scanAt);
    if (!health.rateLimited) return;
    const deferUntil = health.rateLimitedUntil;
    let lastId = 0;
    for (;;) {
      const batch = stmt(
        'SELECT id, text, attempts, repeat_key AS key, created_at AS created, card_json AS cardJson FROM outbox WHERE sent_at IS NULL AND COALESCE(guarded_due_at, next_at) <= ? AND id > ? ORDER BY id LIMIT ?',
      ).all(scanAt, lastId, LINES_PER_POST) as { id: number; text: string; attempts: number; key: string | null; created: number; cardJson: string | null }[];
      if (!batch.length) break;
      lastId = batch.at(-1)!.id;
      const items = batch.map(row => ({ row, deadline: rowDeadline(row.key, row.text) }));
      const checkNow = now();
      if (fallback) {
        for (const item of items) {
          if (item.deadline <= checkNow) continue;
          const { row } = item;
          const severity = resolveAlertSeverity(row.text);
          const decision = fallback.shouldDispatch({
            severity,
            primaryConfigured: true,
            primaryConsecutiveFailures: health.consecutiveFailures,
            primaryRateLimited: true,
          });
          if (decision.send) {
            launchFallback({ severity, title: parseAlertText(row.text).title, text: row.text, reason: decision.reason, at: checkNow, outboxId: row.id });
          }
        }
      }
      const settleNow = now();
      tx(() => {
        for (const { row, deadline } of items) {
          if (deadline <= settleNow) {
            const removed = stmt('DELETE FROM outbox WHERE id = ? AND sent_at IS NULL').run(row.id);
            if (removed.changes > 0 && row.key) stmt('DELETE FROM repeats WHERE key = ? AND at = ?').run(row.key, row.created);
            continue;
          }
          if (deferUntil !== null && deferUntil > settleNow) {
            if (row.key === null) {
              stmt('UPDATE outbox SET next_at = MAX(next_at, ?) WHERE id = ? AND sent_at IS NULL').run(deferUntil, row.id);
            } else {
              stmt('UPDATE outbox SET guarded_due_at = MAX(COALESCE(guarded_due_at, 0), ?) WHERE id = ? AND sent_at IS NULL').run(deferUntil, row.id);
            }
          }
        }
      });
    }
  };

  /** Sends what is due, oldest first, as Feishu Card 2.0 messages (custom cards sent solo, plain rows grouped per post). */
  async function flush(options: { forceDigests?: boolean } = {}): Promise<void> {
    if (sending) return;
    sending = true;
    try {
      const at = now();
      if (policy) {
        const digests = policy.drainPendingDigests(at, Boolean(options.forceDigests));
        if (digests.length > 0) {
          txWithSideEffects(() => {
            for (const digest of digests) {
              insert(digest.text, at, null, digest.category, null, { bypassPolicy: true });
            }
          });
        }
      }
      // Kept to the retention also without a robot (an outbox left after its robot was removed). Once an hour, and on the
      // first flush after a start: the retention is seven days, and each DELETE scans its table. A clock set back by
      // more than the interval prunes at once instead of waiting for the old time to come round again.
      if (at >= pruneAt || at < pruneAt - PRUNE_EVERY_MS) {
        const cutoff = at - RETENTION_MS;
        const hadPriorPrune = pruneAt !== 0;
        const prunedRows = Number(expireOutbox.run(cutoff).changes)
          + Number(expireRepeats.run(cutoff).changes)
          + Number(expireOnce.run(cutoff).changes);
        policy?.pruneHistory(at);
        pruneAt = at + PRUNE_EVERY_MS;
        if (hadPriorPrune || prunedRows > 0) {
          runPassiveCheckpoint(db);
          checkpointAt = at + CHECKPOINT_EVERY_MS;
        }
      }
      if (at >= checkpointAt || at < checkpointAt - CHECKPOINT_EVERY_MS) {
        runPassiveCheckpoint(db);
        checkpointAt = at + CHECKPOINT_EVERY_MS;
      }
      if (!feishu) {
        if (pendingFallbacks.size > 0) await Promise.allSettled([...pendingFallbacks]);
        return;
      }
      // 若主通道处于飞书限流冷却期，不继续撞击飞书接口，改为游标扫描全部到期记录触发备用通道兜底并推进至退避截止时刻。
      const healthBefore = primaryHealthSnapshot(at);
      if (healthBefore.rateLimited) {
        drainRateLimitedDueRows(at);
        if (pendingFallbacks.size > 0) await Promise.allSettled([...pendingFallbacks]);
        return;
      }
      const due = stmt('SELECT id, text, attempts, repeat_key AS key, created_at AS created, card_json AS cardJson FROM outbox WHERE sent_at IS NULL AND COALESCE(guarded_due_at, next_at) <= ? ORDER BY id LIMIT ?').all(at, LINES_PER_POST) as { id: number; text: string; attempts: number; key: string | null; created: number; cardJson: string | null }[];
      if (!due.length) {
        if (pendingFallbacks.size > 0) await Promise.allSettled([...pendingFallbacks]);
        return;
      }
      // Old versions can still have produced rows after a downgrade. Keyless chain-arb alerts and legacy keys never post.
      const candidates = due.map(row => ({ row, deadline: rowDeadline(row.key, row.text) }));
      const pruneExpiredCandidates = (checkNow: number): void => {
        if (!candidates.some(item => item.deadline <= checkNow)) return;
        tx(() => {
          for (const { row, deadline } of candidates) {
            if (deadline > checkNow) continue;
            const removed = stmt('DELETE FROM outbox WHERE id = ? AND sent_at IS NULL').run(row.id);
            if (removed.changes > 0 && row.key) stmt('DELETE FROM repeats WHERE key = ? AND at = ?').run(row.key, row.created);
          }
        });
      };
      // A later account check or earlier batch post may have used the last milliseconds of an earlier quote.
      let postedBatches = 0;
      for (let offset = 0; offset < candidates.length;) {
        if (postedBatches > 0 && minSendGapMs > 0) {
          await sleep(minSendGapMs);
        }
        const batchNow = now();
        while (offset < candidates.length && candidates[offset]!.deadline <= batchNow) offset++;
        if (offset >= candidates.length) break;
        const batchItems: typeof candidates = [];
        let card: FeishuCard;
        const first = candidates[offset]!;
        if (first.row.cardJson !== null) {
          batchItems.push(first);
          offset++;
          let parsedCard: FeishuCard | null = null;
          try {
            const raw = JSON.parse(first.row.cardJson) as unknown;
            const safe = redactCardValue(raw, redactDiagnostic);
            if (isValidFeishuCard(safe, MAX_POST_BYTES)) parsedCard = safe;
          } catch { /* fall back to generic card from row.text */ }
          if (parsedCard) {
            card = parsedCard;
          } else {
            log(`告警卡片 #${first.row.id} 载荷损坏或超限，已回落通用卡片格式发送`);
            card = buildTextAlertsCard(
              [{ text: first.row.text, createdAt: first.row.created }],
              batchNow,
              { redact: redactDiagnostic, maxBytes: MAX_POST_BYTES, clampSingle: true },
            );
          }
        } else {
          const textItems: { text: string; createdAt: number }[] = [];
          let builtCard: FeishuCard | null = null;
          while (offset < candidates.length) {
            const item = candidates[offset]!;
            if (item.deadline <= batchNow) { offset++; continue; }
            if (item.row.cardJson !== null) break;
            const nextItems = [...textItems, { text: item.row.text, createdAt: item.row.created }];
            const candidateCard = buildTextAlertsCard(nextItems, batchNow, {
              redact: redactDiagnostic,
              maxBytes: MAX_POST_BYTES,
              clampSingle: nextItems.length === 1,
            });
            if (batchItems.length > 0 && utf8ByteLength(JSON.stringify(candidateCard)) > MAX_POST_BYTES) break;
            batchItems.push(item);
            textItems.push({ text: item.row.text, createdAt: item.row.created });
            builtCard = candidateCard;
            offset++;
          }
          card = builtCard!;
        }
        try {
          await postCard(card);
          postedBatches += 1;
          localConsecutiveFailures = 0;
          localRateLimitedUntil = null;
          policy?.recordPrimarySuccess();
          tx(() => {
            for (const { row } of batchItems) {
              stmt('UPDATE outbox SET sent_at = ?, last_error = NULL WHERE id = ?').run(now(), row.id);
              fallbackSentOutboxIds.delete(row.id);
            }
          });
        } catch (error) {
          const reason = error instanceof Error ? redactDiagnostic(error.message).slice(0, 200) : '未知错误';
          const rateLimited = error instanceof FeishuSendError && error.rateLimited;
          const retryAfterMs = error instanceof FeishuSendError ? error.retryAfterMs : undefined;
          for (const item of batchItems) {
            if (isGuardedChainArb(item.row.key, item.row.text)) {
              item.deadline = Math.min(item.deadline, rowDeadline(item.row.key, item.row.text));
            }
          }
          const verifyNow = now();
          localConsecutiveFailures += 1;
          let cooldownMs = 0;
          if (policy) {
            cooldownMs = policy.recordPrimaryFailure({ at: verifyNow, rateLimited, retryAfterMs, error: reason }).cooldownMs;
          } else if (rateLimited) {
            cooldownMs = Math.min(RETRY_MAX_MS, Math.max(RATE_LIMIT_DEFAULT_MS, retryAfterMs ?? 0));
            localRateLimitedUntil = verifyNow + cooldownMs;
          }
          log(`飞书发送失败${rateLimited ? '（触发限流退避）' : ''}：${reason}`);
          tx(() => {
            for (const item of batchItems) {
              if (item.deadline <= verifyNow) continue;
              const { row } = item;
              const dueColumn = row.key === null ? 'next_at' : 'guarded_due_at';
              const delayMs = Math.max(Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** row.attempts), cooldownMs);
              stmt(`UPDATE outbox SET attempts = attempts + 1, ${dueColumn} = ?, last_error = ? WHERE id = ?`)
                .run(verifyNow + delayMs, reason, row.id);
            }
          });
          if (fallback) {
            const healthAfter = primaryHealthSnapshot(verifyNow);
            for (const item of batchItems) {
              if (item.deadline <= verifyNow) continue;
              const { row } = item;
              const severity = resolveAlertSeverity(row.text);
              const decision = fallback.shouldDispatch({
                severity,
                primaryConfigured: true,
                primaryConsecutiveFailures: healthAfter.consecutiveFailures,
                primaryRateLimited: healthAfter.rateLimited,
              });
              if (decision.send) {
                launchFallback({ severity, title: parseAlertText(row.text).title, text: row.text, reason: decision.reason, at: verifyNow, outboxId: row.id });
              }
            }
          }
          if (primaryHealthSnapshot(verifyNow).rateLimited) {
            drainRateLimitedDueRows(verifyNow);
          }
          break;
        }
      }
      pruneExpiredCandidates(now());
      if (pendingFallbacks.size > 0) await Promise.allSettled([...pendingFallbacks]);
    } finally { sending = false; }
  }

  return {
    poll, notify, notifyCard, enqueue, notifyOnce, notifyRepeating, flush,
    pending: (): number => (stmt('SELECT COUNT(*) AS n FROM outbox WHERE sent_at IS NULL').get() as { n: number }).n,
    /** For the status page: the outbox's counts, its last delivery and failure, and its newest messages. */
    status() {
      const counts = stmt('SELECT COUNT(*) AS pending, COALESCE(SUM(attempts > 0), 0) AS retrying FROM outbox WHERE sent_at IS NULL').get() as { pending: number; retrying: number };
      const sent = stmt('SELECT MAX(sent_at) AS at FROM outbox').get() as { at: number | null };
      const failed = stmt('SELECT last_error AS error, COALESCE(guarded_due_at, next_at) AS nextAt FROM outbox WHERE sent_at IS NULL AND last_error IS NOT NULL ORDER BY id DESC LIMIT 1').get() as { error: string; nextAt: number } | undefined;
      const recent = queryRows(
        stmt(`SELECT id, created_at AS createdAt, text, attempts, COALESCE(guarded_due_at, next_at) AS nextAt, sent_at AS sentAt, last_error AS lastError FROM outbox ORDER BY id DESC LIMIT ${STATUS_RECENT}`),
        (row: SqliteRow) => ({
          id: expectSqliteNumber(row, 'id'),
          createdAt: expectSqliteNumber(row, 'createdAt'),
          text: expectSqliteString(row, 'text'),
          attempts: expectSqliteNumber(row, 'attempts'),
          nextAt: expectSqliteNumber(row, 'nextAt'),
          sentAt: expectSqliteNullableNumber(row, 'sentAt'),
          lastError: expectSqliteNullableString(row, 'lastError'),
        }),
      );
      return { configured: feishu !== null, pending: counts.pending, retrying: counts.retrying, lastSentAt: sent.at, lastError: failed ? redactDiagnostic(failed.error) : null, nextRetryAt: failed?.nextAt ?? null, retentionMs: RETENTION_MS, recent: recent.map(row => ({ ...row, text: redactDiagnostic(row.text), lastError: row.lastError && redactDiagnostic(row.lastError) })) };
    },
    /** Delivery of queued messages by id (market alert history); an id missing from the result has left the outbox (retention). */
    delivery(ids: readonly number[]): Map<number, { sentAt: number | null; attempts: number; lastError: string | null; nextAt: number }> {
      const result = new Map<number, { sentAt: number | null; attempts: number; lastError: string | null; nextAt: number }>();
      const read = stmt('SELECT sent_at AS sentAt, attempts, last_error AS lastError, COALESCE(guarded_due_at, next_at) AS nextAt FROM outbox WHERE id = ?');
      for (const id of ids) {
        const row = read.get(id) as { sentAt: number | null; attempts: number; lastError: string | null; nextAt: number } | undefined;
        if (row) result.set(id, { sentAt: row.sentAt, attempts: row.attempts, lastError: row.lastError && redactDiagnostic(row.lastError), nextAt: row.nextAt });
      }
      return result;
    },
    journalSizeLimitBytes: (): number => Number((stmt('PRAGMA journal_size_limit').get() as { journal_size_limit?: number } | undefined)?.journal_size_limit ?? -1),
    checkpointPassive: (): WalCheckpointResult => runPassiveCheckpoint(db),
    close: (): void => { stmtCache.clear(); db.close(); },
  };
}
export type Notifier = ReturnType<typeof createNotifier>;
