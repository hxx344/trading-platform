import { randomUUID } from 'node:crypto';
import { executeAcceptedBalance, transition, verifyReconcile, type Runtime } from './execution.ts';
import { isPairCleanlyMatched, reconcileGenericPending } from './generic-exec.ts';
import { D, requireBalanceReady, requireJobWindow, requireOwned, requirePlan, residualInfo } from './guards.ts';
import { conflict, emptyEvidence, type Ledger } from './ledger.ts';
import { executionReason, logCheck } from './open-retry.ts';
import { canAutoResume, isLegacyExecution, resolvePair } from './pair.ts';
import { priceBalance } from './pricing.ts';
import type { BalancePreview, BalanceStrategy, Intent, Job, PairConfig, ShortVenue } from './types.ts';

const DELAYS = [2, 5, 10, 20, 30, 60, 60, 120, 120, 300] as const;
const RESIDUAL_DELAYS = [2, 4, 8, 15, 30, 30, 30, 60] as const;
const MAX_ATTEMPTS = 40;
const TRIES_PER_STRATEGY = 3;
const MAX_REDUCES = 3;
const NOTICE_AT = 6;
const STABLE_MS = 600_000;
export const HEDGE_WAIT_MS = 60_000;

export function grantAutoResume(job: Job) {
  if (canAutoResume(job.plan)) job.autoResume = { attempts: 0, until: job.validUntil };
  else delete job.autoResume;
}

/**
 * 系统停下且仍持有自动续跑授权的任务。冲突证据、ADL 和待核调仓只能人工处理。
 * 旧版会原样保留授权字段。有效期对不上，说明用户在旧版里重新继续过，其后的暂停不得被唤醒。
 */
export function autoResumeJob(s: Ledger): Job | undefined {
  const job = s.job, io = s.iocEvidence, adl = s.adl?.incident?.status;
  if (!job?.autoResume || job.autoResume.until !== job.validUntil ||
      !['paused', 'review'].includes(job.status) || job.stopRequested ||
      s.pendingConflict || s.pendingIdentityConflict || io?.pendingConflict || io?.pendingIdentityConflict ||
      s.rebalance?.pending || adl === 'checking' || adl === 'pending') return;
  return job;
}

const hasResidual = (s: Ledger) => Boolean(s.job && isLegacyExecution(s.job.plan) && !s.job.pending && !s.job.ioc &&
  residualInfo(s.owned, s.job.plan.short).kind === 'residual');

const delayMs = (s: Ledger, attempts: number) => {
  const delays = hasResidual(s) ? RESIDUAL_DELAYS : DELAYS;
  return delays[Math.min(attempts, delays.length - 1)]! * 1000;
};

export function autoResumeAt(s: Ledger) {
  const job = autoResumeJob(s);
  if (!job) return null;
  const auto = job.autoResume!;
  return auto.nextAt ?? job.updatedAt + delayMs(s, auto.done === job.done ? auto.attempts : 0);
}

interface Deps {
  runtime: Runtime;
  lock: () => Promise<void>;
  guardL205: (short: ShortVenue, notionalUsd: number | null, reserve: boolean, pair?: PairConfig) => (() => void) | void;
  notify?: (key: string, text: string) => void;
}

export async function runAutoResume({ runtime, lock, guardL205, notify }: Deps) {
  const { book, now, market, client } = runtime;
  const job = book.state.job!, { plan } = job;
  const fence = runtime.killFence?.(), binding = book.state.bindingVersion;
  const authorized = () => {
    const s = book.state;
    return s.job?.id === job.id && Boolean(s.job.autoResume) && !s.job.stopRequested && s.bindingVersion === binding &&
      runtime.killFence?.() === fence && !runtime.stopping() && !book.blocked;
  };
  const alive = () => authorized() && Boolean(autoResumeJob(book.state));

  function giveUp(reason: string) {
    const message = reason + '，已停止自动恢复，请人工核对后继续';
    book.update(s => {
      delete s.job!.autoResume;
      s.job!.message = message;
      s.job!.updatedAt = now();
      logCheck(s.job!, now(), reason, '已停止自动恢复，转人工核对');
    });
    try { notify?.('cx-auto-' + job.id + '-' + book.revision, '【CrossEx 分批任务】' + message); }
    catch { /* 通知故障不得影响账本 */ }
  }

  function countTry() {
    if (authorized()) book.update(s => { const a = s.job!.autoResume!; a.tries = (a.tries ?? 0) + 1; });
  }

  // 用户选定「继续等价差」后，恢复只能回到等价差，不得改按滑点补齐或减仓。
  async function resumeSpreadWait() {
    const account = await client().account();
    if (!alive()) return;
    requireOwned(book.state, account, now());
    if (plan.action === 'open') {
      if (book.state.leverage) throw conflict('杠杆变更结果待核对');
      if (account.openBlocked) throw conflict(account.openBlocked);
      if (!new D(account.leverage[plan.short]).eq(plan.shortLeverage)) throw conflict('补齐腿实际杠杆已变化');
      guardL205(plan.short, null, false);
    }
    book.update(s => {
      s.inBatch = true;
      s.job!.pendingHedge!.consecutiveRejects = 0;
      transition(s, 'running', '已自动核清委托，继续等价差补对冲', now());
      s.job!.nextAt = now();
    });
  }

  async function settleResidual() {
    const auto = book.state.job!.autoResume!;
    const opening = plan.action === 'open';
    // 平仓时补齐缺失腿等于重新开仓，只允许减掉多出的一腿。
    const strategy: BalanceStrategy = opening && Math.floor((auto.tries ?? 0) / TRIES_PER_STRATEGY) % 2 === 0 ? 'hedge' : 'reduce';
    const local = residualInfo(book.state.owned, plan.short);
    if (local.kind !== 'residual') throw conflict(local.kind === 'abnormal' ? local.reason : '两腿持仓已平衡，等待复查');
    if (opening && local.residualSide === 'short') return giveUp('开仓任务的空腿多于多腿，不属于正常分批单腿');
    const target = strategy === 'reduce' ? local.reduceOrder : local.hedgeOrder;
    const readTarget = async () => {
      if (market.readQuote) return market.readQuote(target.venue, { fresh: true, capacity: !target.reduceOnly, funding: false });
      const snap = await market.read(local.shortVenue, true);
      return target.venue === 'GATE' ? snap.gate : snap.short;
    };
    const [quote, account] = await Promise.all([readTarget(), client().account()]);
    if (!alive()) return;
    requireOwned(book.state, account, now());
    let release: (() => void) | void = undefined;
    const before = { ...book.state.owned };
    const price = () => priceBalance(quote, {
      strategy, side: target.side, reduceOnly: target.reduceOnly, qty: local.residualQty,
      slippageBps: plan.slippageBps, feeBps: plan.feeBps,
    }, now(), account);
    let view: BalancePreview, intent: Intent;
    try {
      const info = requireBalanceReady(book.state, account, now(), strategy, plan.short);
      if (info.residualQty !== local.residualQty || info.excessVenue !== local.excessVenue || info.shortVenue !== plan.short) {
        throw conflict('残腿方向或场所与任务不符');
      }
      const planned = target.venue === 'GATE' ? plan.gateLeverage : plan.shortLeverage;
      if (strategy === 'hedge' && !new D(account.leverage[target.venue]).eq(planned)) throw conflict('补齐腿实际杠杆已变化');
      const quoted = price();
      if (quoted.errors.length || !quoted.qty || !quoted.limitPrice || !quoted.worstPrice || !quoted.estimatedNotional) {
        throw conflict(quoted.errors[0] ?? '无法生成单腿处理报价');
      }
      if (strategy === 'hedge') {
        const amount = Number(new D(quoted.estimatedNotional).toFixed(2));
        release = guardL205(plan.short, Number.isFinite(amount) && amount > 0 ? amount : null, true);
      }
      view = {
        previewId: randomUUID(), expiresAt: now(), revision: book.revision, strategy, venue: target.venue, side: target.side,
        qty: quoted.qty, reduceOnly: target.reduceOnly, tif: 'FOK', limitPrice: quoted.limitPrice, worstPrice: quoted.worstPrice,
        slippageBps: plan.slippageBps, estimatedNotional: quoted.estimatedNotional, requiredMargin: quoted.requiredMargin,
        residualSide: info.residualSide, residualVenue: info.excessVenue, shortVenue: info.shortVenue,
        residualQty: info.residualQty, account,
      };
      intent = {
        tif: 'FOK', venue: target.venue, side: target.side, qty: quoted.qty, price: quoted.limitPrice,
        reduceOnly: target.reduceOnly, text: (strategy === 'reduce' ? 'koru-br-' : 'koru-bh-') + randomUUID(),
      };
    } catch (error) {
      countTry();
      throw error;
    }
    let sent = false;
    try {
      book.update(s => {
        s.inBatch = true;
        s.job!.pending = intent;
        s.pendingAt = now();
        Object.assign(s, emptyEvidence());
        s.job!.message = strategy === 'hedge' ? '自动补齐缺失腿，核对委托' : '自动减掉多出的一腿，核对委托';
        s.job!.updatedAt = now();
        // 先计次再发送。回执丢失后由原号核对补记成交时，也不能漏掉减仓次数。
        if (opening && strategy === 'reduce') s.job!.autoResume!.reduces = (s.job!.autoResume!.reduces ?? 0) + 1;
      });
      sent = true;
      const revision = book.revision;
      const outcome = await executeAcceptedBalance(runtime, view, intent, before, () => {
        if (!alive() || book.revision !== revision || book.state.job?.pending?.text !== intent.text) {
          throw conflict('任务或委托状态已变化，不再处理单腿');
        }
        requireJobWindow(book.state.job, now());
        requireOwned(book.state, account, now());
        const current = price();
        if (market.isBookCurrent?.(quote) === false || current.errors.length || current.qty !== intent.qty ||
            current.limitPrice !== intent.price) throw conflict('单腿处理条件已变化');
      }, message => {
        book.update(s => {
          s.job!.pending = null;
          s.pendingAt = null;
          Object.assign(s, emptyEvidence());
          s.job!.message = message;
          s.job!.updatedAt = now();
        });
      });
      const filled = !new D(before[target.venue]).eq(book.state.owned[target.venue]);
      if (outcome.status === 'pending') throw conflict(outcome.message);
      if (!filled) {
        if (opening && strategy === 'reduce' && authorized()) book.update(s => { s.job!.autoResume!.reduces!--; });
        countTry();
        throw conflict(outcome.message);
      }
      if (!authorized()) return;
      book.update(s => {
        const a = s.job!.autoResume!;
        a.tries = 0;
        a.nextAt = now();
      });
    } finally {
      if (release && (!sent || (!book.state.job?.pending && !book.state.job?.ioc))) {
        try { release(); } catch { /* best effort */ }
      }
    }
  }

  book.update(s => {
    const j = s.job!, a = j.autoResume!, at = now();
    if (a.done !== j.done) Object.assign(a, { done: j.done, attempts: 0, tries: 0, reduces: 0 });
    else if (a.at !== undefined && at - a.at > STABLE_MS + plan.intervalSec * 1000) a.attempts = 0;
    a.attempts++;
    a.at = at;
    delete a.nextAt;
  });
  const { attempts } = book.state.job!.autoResume!;
  try { requireJobWindow(job, now()); }
  catch { return giveUp('本次确认已满 24 小时或时钟异常'); }
  if (attempts > MAX_ATTEMPTS) return giveUp('同一进度自动恢复 ' + MAX_ATTEMPTS + ' 次仍未通过');
  try {
    await lock();
    if (!alive()) return;
    if (isLegacyExecution(plan)) {
      let change: ((s: Ledger) => void) | undefined;
      try { change = await verifyReconcile(runtime); }
      catch (error) {
        if (!alive() || !hasResidual(book.state)) throw error;
      }
      if (!alive()) return;
      if (!change) return await (book.state.job!.pendingHedge?.manual ? resumeSpreadWait() : settleResidual());
      book.update(change);
    } else {
      await reconcileGenericPending(runtime);
      if (!alive()) return;
      if (!isPairCleanlyMatched(book.state, resolvePair(plan))) return giveUp('当前组合存在单腿，暂不支持自动处理');
    }
    const settled = book.state.job!;
    if (settled.status === 'completed' || settled.status === 'stopped') return;
    if (settled.status !== 'paused' || book.state.inBatch) throw conflict('委托或两腿仍待核对');
    if (plan.action === 'open' && (settled.autoResume?.reduces ?? 0) >= MAX_REDUCES) {
      return giveUp('同一进度已连续 ' + MAX_REDUCES + ' 次补齐失败并减仓');
    }
    const account = await client().account();
    if (!alive()) return;
    requireJobWindow(settled, now());
    requirePlan(book.state, account, plan, now(), settled.done, settled.startOwned ?? '0');
    if (plan.action === 'open') guardL205(plan.short, null, false, resolvePair(plan));
    book.update(s => {
      delete s.job!.openRetry;
      transition(s, 'running', '已自动核清委托和两腿持仓，继续执行', now());
    });
  } catch (error) {
    if (!authorized()) return;
    const reason = executionReason(error, '账户、盘口或委托暂时无法核实');
    if (!autoResumeJob(book.state)) {
      if (['paused', 'review'].includes(book.state.job!.status)) giveUp(reason);
      return;
    }
    const wait = delayMs(book.state, attempts);
    book.update(s => {
      const j = s.job!;
      j.autoResume!.nextAt = now() + wait;
      j.updatedAt = now();
      j.message = reason + '。' + wait / 1000 + ' 秒后自动恢复（' + attempts + '/' + MAX_ATTEMPTS + '）';
      if (j.pushChecks?.[0]?.reason !== '自动恢复时，' + reason) logCheck(j, now(), '自动恢复时，' + reason, '继续自动复查');
    });
    if (attempts === NOTICE_AT) {
      try {
        notify?.('cx-auto-wait-' + job.id + '-' + book.state.job!.done,
          '【CrossEx 分批任务】' + reason + '。已自动恢复 ' + attempts + ' 次仍未通过，系统会继续重试，需要人工处理时请先点暂停');
      } catch { /* 通知故障不得影响账本 */ }
    }
  }
}
