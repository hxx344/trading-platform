import type { Job, Order } from './types.ts';

const LIMIT = 3;

export function rejectPause(job: Job) {
  const streak = job.unknownRejects;
  if (streak && streak.done === job.done && streak.count >= LIMIT && !job.stopRequested) {
    return `首腿连续 ${LIMIT} 笔 REJECT，拒单原因未自动归类。已暂停自动重试，请核对委托详情后再继续`;
  }
}

// Only the original order's terminal settlement calls this, in the same transaction
// that clears the intent. A displayable message or an unfamiliar code is not a classification.
export function recordFirstLegResult(job: Job, order: Order) {
  if (!order.terminal) return;
  if (order.status !== 'REJECT' || order.filled !== '0' || order.rejection ||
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
}
