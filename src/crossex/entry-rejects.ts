import type { Job, Order } from './types.ts';
import type { Ledger } from './ledger.ts';

const LIMIT = 3;
export const REJECT_REVIEW = `首腿连续 ${LIMIT} 笔 REJECT，已停止自动重试，两腿持仓仍待核对`;

export function rejectPause(job: Job) {
  const streak = job.unknownRejects;
  if (streak && streak.done === job.done && streak.count >= LIMIT && !job.stopRequested) {
    return `首腿连续 ${LIMIT} 笔 REJECT，拒单原因未自动归类。已暂停自动重试，请核对委托详情后再继续`;
  }
}

// Only the original pending order may finish its post-settlement account check.
// This grants neither permission to send nor permission to clear any other work.
export function needsRejectCheck(s: Ledger, previous: Job | null) {
  const job = s.job;
  return Boolean(previous?.pending && job && job.id === previous.id && job.status === 'review' &&
    !job.autoResume && !job.pending && !job.ioc && !job.pendingHedge && !s.closeReview && !s.rebalance?.pending &&
    job.lastOrders[0]?.text === previous.pending.text && rejectPause(job));
}

// Only the original order's terminal settlement calls this, in the same transaction
// that clears the intent. A displayable message or an unfamiliar code is not a classification.
export function recordFirstLegResult(job: Job, order: Order) {
  if (!order.terminal) return;
  if ((order.status !== 'REJECT' && order.status !== 'FAIL') || order.filled !== '0' || order.rejection ||
      order.makerZero === 'touch' || order.confirmedFokMiss) {
    delete job.unknownRejects;
    return;
  }
  const previous = job.unknownRejects?.done === job.done ? job.unknownRejects.count : 0;
  job.unknownRejects = { done: job.done, count: previous + 1 };
  const message = rejectPause(job);
  if (!message) return;
  delete job.autoResume;
  delete job.openRetry;
  job.nextAt = null;
  // Restart may grant a running job a fresh authorization. Keep review/stop fences intact.
  if (job.status === 'running') job.status = 'paused';
  if (job.status === 'paused') job.message = message;
  if (job.status === 'review') job.message = REJECT_REVIEW;
}
