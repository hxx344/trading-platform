import type { EngineHooks } from './portfolio.ts';
import { createAdlMonitor } from './adl.ts';
import { autoResumeAt, HEDGE_WAIT_MS } from './auto-resume.ts';
import { executeBatch, executeHedgeTick, transition, type Runtime } from './execution.ts';
import { active } from './guards.ts';
import { koreaPair, resolvePair } from './pair.ts';
import type { Job } from './types.ts';
import { createRecovery } from './service-recovery.ts';
import type { ServiceOptions } from './service.ts';

interface ScheduleOptions {
  runtime: Runtime;
  adl: Pick<ReturnType<typeof createAdlMonitor>, 'delay'>;
  hooks: Pick<EngineHooks, 'waiting'>;
  blocked(): boolean;
  readonly busy: boolean;
  readonly held?: { uid: string };
  notifyOnce: ServiceOptions['notifyOnce'];
  warn(key: string, detail: string): void;
}

export function createBatchSchedule(options: ScheduleOptions) {
  const { runtime, adl, hooks, blocked, notifyOnce, warn } = options;
  const { book, now } = runtime;
  const recovery = createRecovery(runtime, () => Boolean(options.held));
  let nextHedgeAt = 0, consecutiveQuoteErrors = 0;

  function resetHedge() {
    nextHedgeAt = 0;
    consecutiveQuoteErrors = 0;
  }

  function hedgeDue(job: Job) {
    const due = Math.max(job.nextAt ?? 0, nextHedgeAt);
    if (due <= now() && job.autoResume && !job.pendingHedge!.manual && now() - job.pendingHedge!.startedAt >= HEDGE_WAIT_MS) {
      nextHedgeAt = 0;
      consecutiveQuoteErrors = 0;
      book.update(s => transition(s, 'review', '等价差补对冲已满 60 秒，改按任务滑点上限自动补齐', now()));
      return false;
    }
    return due <= now();
  }

  function afterHedge(outcome: Awaited<ReturnType<typeof executeHedgeTick>>) {
    if (outcome.transientQuoteError) {
      consecutiveQuoteErrors++;
      if (consecutiveQuoteErrors >= 10) {
        consecutiveQuoteErrors = 0;
        nextHedgeAt = 0;
        book.update(s => {
          if (s.job?.pendingHedge) {
            s.job.pendingHedge.lastKind = 'local-veto';
            s.job.pendingHedge.lastReason = outcome.transientQuoteError;
          }
          transition(s, 'review', '等待补对冲期间连续多次盘口不可用（' + outcome.transientQuoteError + '），已转入待核对，请恢复后继续或一键平衡', now());
        });
      } else {
        nextHedgeAt = now() + (outcome.retryAfterMs ?? 2000);
      }
    } else {
      consecutiveQuoteErrors = 0;
      nextHedgeAt = outcome.retryAfterMs ? now() + outcome.retryAfterMs : 0;
    }
  }

  function afterBatch(outcome: Awaited<ReturnType<typeof executeBatch>>) {
    const current = book.state.job;
    if (current?.plan.dividendMandate && ['review', 'paused', 'stopped'].includes(current.status)) {
      try { notifyOnce?.('cx-exdiv-' + current.id, '【CrossEx 除息任务暂停】请按原号核对两腿并接管剩余持仓，未核清前自动退出暂停。'); }
      catch { /* 通知故障不得影响账本 */ }
    }
    if (current && koreaPair(resolvePair(current.plan)) && ['review', 'paused'].includes(current.status)) {
      warn('execution', '交易已暂停，请核对两腿持仓、盘口和委托原号');
    }
    consecutiveQuoteErrors = 0;
    nextHedgeAt = outcome.retryAfterMs ? now() + outcome.retryAfterMs : 0;
  }

  // 调度与执行共用准入，旧账本可能保留未绑定的启用项，此时也不能把两个缺失的 UID 当作持锁。
  function canAutoRebalance() {
    const s = book.state;
    return !!s.rebalance?.config.enabled && !!s.binding?.uid && !!s.bindingVersion &&
      options.held?.uid === s.binding.uid && !s.leverage && !active(s);
  }

  function nextDelay(automaticCheck: boolean, nextCheck: number) {
    if (hooks.waiting()) return 150;
    if (blocked()) return 3000;
    if (options.busy) return 500;
    const { job, leverage } = book.state;
    if (automaticCheck && job?.status === 'review') return 0;
    let delay = Math.min(60_000, adl.delay());
    if (job?.status === 'running') {
      if (job.plan.exit) delay = Math.min(delay, Math.max(0, job.validUntil - now()));
      if (job.pendingHedge && !job.pending && !job.ioc) {
        const due = Math.max(job.nextAt ?? 0, nextHedgeAt);
        delay = Math.min(delay, Math.max(0, due - now()));
      } else if (job.nextAt !== null) {
        delay = Math.min(delay, Math.max(0, job.nextAt - now()));
      }
    }
    const resumeAt = autoResumeAt(book.state);
    if (resumeAt !== null) delay = Math.min(delay, Math.max(0, resumeAt - now()));
    if (recovery.needsRebalanceRecovery()) delay = Math.min(delay, Math.max(0, recovery.recoveryDueAt(nextCheck) - now()));
    if ((leverage && !active(book.state) && book.state.adl?.incident?.status !== 'checking') || recovery.needsLegacyRecovery() || recovery.needsGenericPendingRecovery() ||
        canAutoRebalance()) {
      delay = Math.min(delay, Math.max(0, nextCheck - now()));
    }
    return delay;
  }

  return { recovery, resetHedge, hedgeDue, afterHedge, afterBatch, canAutoRebalance, nextDelay };
}
