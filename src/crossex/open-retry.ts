import { ReadFailure } from './client.ts';
import type { Runtime } from './execution.ts';
import { D, matched, requireJobWindow } from './guards.ts';
import type { Market } from './market.ts';
import { isLegacyKoruPair, resolvePair } from './pair.ts';
import type { Account, Job, Plan } from './types.ts';

const DELAYS = [1, 2, 4, 8, 15, 30, 30, 30] as const;

export function splitKoruOpen(plan: Plan) {
  return plan.action === 'open' && !plan.dividendMandate && !plan.korea &&
    isLegacyKoruPair(resolvePair(plan)) && new D(plan.qty).gt(plan.slice);
}

export function openReadCheck(rt: Runtime) {
  const { job, owned } = rt.book.state;
  if (job?.status === 'running' && splitKoruOpen(job.plan)) return { owned, plan: job.plan };
}

// Wait for both reads. A faster network failure must not hide a sibling's hard failure.
export async function readBatchInputs(plan: Plan, market: Promise<Market>, account: Promise<Account>): Promise<[Market, Account]> {
  if (!splitKoruOpen(plan)) return Promise.all([market, account]);
  const [quotes, owner] = await Promise.allSettled([market, account]);
  if (quotes.status === 'rejected') throw new ReadFailure('CrossEx 查询失败，请检查账户与权限');
  if (owner.status === 'rejected' && owner.reason instanceof ReadFailure && owner.reason.transient) {
    const { gate, short } = quotes.value;
    if (gate.venue !== 'GATE' || short.venue !== plan.short ||
        [gate, short].some(q => q.halted || !q.rule || !q.mark || (q.error && !q.bookUnavailable) ||
          (q.capacityError && !q.capacityUnavailable)) ||
        (plan.mode === 'rpi' && (plan.makerLeg === 'B' ? short : gate).rule?.supportRpi !== true)) {
      throw new ReadFailure('账户或盘口读取失败，已暂停');
    }
  }
  if (owner.status === 'rejected') throw owner.reason;
  return [quotes.value, owner.value];
}

// Call only before dispatch, after a proven unsent refusal, or after exact zero-fill settlement.
// The existing scheduler starts a new preflight. No order, quote, quota or authorization is reused.
export function waitForOpen(rt: Runtime, original: Job, fence: number | undefined, reason: string, settled = false) {
  const { book } = rt;
  const s = book.state, job = s.job, at = rt.now();
  if (!job || job.id !== original.id || job.status !== 'running' || job.stopRequested ||
      !splitKoruOpen(job.plan) || rt.stopping() || (rt.killFence?.() ?? 0) !== (fence ?? 0) || book.blocked ||
      (s.inBatch && !settled) || job.pending || job.ioc || job.hedgeCheck || job.pendingHedge ||
      s.rebalance?.pending || s.leverage || s.pendingAt != null || s.iocEvidence || s.orderEvidence ||
      s.pendingId || s.pendingReads || s.pendingConflict || s.pendingIdentityConflict || s.pendingPositive ||
      s.pendingAliases?.length || Object.keys(s.pendingTrades).length || !new D(s.pendingFill).isZero() ||
      !matched(s.owned, job.plan.short) || !new D(s.owned.GATE).eq(new D(job.startOwned ?? '0').plus(job.done)) ||
      !new D(job.done).lt(job.plan.qty)) return false;
  try { requireJobWindow(job, at); } catch { return false; }
  const used = job.openRetry?.done === job.done ? job.openRetry.attempts : 0;
  const delay = DELAYS[used];
  book.update(draft => {
    const current = draft.job!;
    draft.inBatch = false;
    current.updatedAt = at;
    if (delay === undefined) {
      current.status = 'paused';
      current.nextAt = null;
      current.message = reason + '，自动复查已达上限，请核对后继续';
      return;
    }
    const seconds = Math.max(current.plan.intervalSec, delay);
    current.openRetry = { done: current.done, attempts: used + 1, version: rt.link?.version };
    current.message = reason + '，' + seconds + ' 秒后自动复查（' + (used + 1) + '/' + DELAYS.length + '）';
    current.nextAt = at + seconds * 1000;
  });
  return true;
}
