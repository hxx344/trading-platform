import { ReadFailure, readVeto } from './client.ts';
import type { Runtime } from './execution.ts';
import { D, matched, requireJobWindow } from './guards.ts';
import type { Market } from './market.ts';
import { splitKoruOpen } from './pair.ts';
import { koruWaitRisk } from './pricing.ts';
import type { Account, Job } from './types.ts';

const DELAYS = [1, 2, 4, 8, 15, 30, 30, 30] as const;

export function openReadCheck(rt: Runtime) {
  const { job, owned } = rt.book.state;
  if (job?.status === 'running' && splitKoruOpen(job.plan)) return { owned, plan: job.plan };
}

function partialReadRisk(error: ReadFailure, job: Job, quotes?: Market) {
  const partial = readVeto(error);
  if (quotes) return koruWaitRisk(quotes, job.plan, null, job.done, job.startOwned, partial);
  // An idle settlement read has no paired pricing snapshot. Never replace a
  // budget or tier that could veto the remaining plan with a later response.
  if (partial && (partial.available !== undefined || Object.keys(partial.risks).length)) {
    return '核仓时账户数据不完整，须核对余额和持仓档位';
  }
}

export function canRepeatIdleRead(rt: Runtime, error: unknown) {
  const { job, owned } = rt.book.state;
  return error instanceof ReadFailure && error.transient && job?.status === 'running' &&
    !job.stopRequested && !job.pending && !job.ioc && !job.pendingHedge && !job.hedgeCheck &&
    splitKoruOpen(job.plan) && matched(owned, job.plan.short) && !rt.stopping() &&
    !partialReadRisk(error, job);
}

// Wait for both reads. A faster network failure must not hide a sibling's hard failure.
export async function readBatchInputs(job: Job, market: Promise<Market>, account: Promise<Account>): Promise<[Market, Account]> {
  const { plan } = job;
  if (!splitKoruOpen(plan)) return Promise.all([market, account]);
  const [quotes, owner] = await Promise.allSettled([market, account]);
  if (quotes.status === 'rejected') throw new ReadFailure('CrossEx 查询失败，请检查账户与权限');
  if (owner.status === 'rejected' && owner.reason instanceof ReadFailure && owner.reason.transient) {
    const risk = partialReadRisk(owner.reason, job, quotes.value);
    if (risk) throw new ReadFailure(risk);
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
