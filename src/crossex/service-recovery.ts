import { ADL_MAX_PENDING_RECOVERIES, ADL_PENDING_BACKOFF_MS, adlFirstDeadline, adlHardDeadline, disarmAdl, ensureAdlRecovery } from './adl.ts';
import { autoResumeJob, runAutoResume } from './auto-resume.ts';
import { fullMakerConflict } from './auto-conflict.ts';
import type { Runtime } from './execution.ts';
import { executionReason, logCheck } from './open-retry.ts';
import { conflict } from './ledger.ts';
import { isLegacyExecution } from './pair.ts';
import { isMakerMode, isMakerTif } from './types.ts';

// 恢复次数只随原号变化重置。锁等待不消耗核单次数，停机排空与 tick 共用同一预算。
export function createRecovery({ book, now, client }: Pick<Runtime, 'book' | 'now' | 'client'>, hasLock: () => boolean) {
  let genericRecoveryText = '';
  let genericRecoveryAttempts = 0;
  const MAX_GENERIC_RECOVERY_ATTEMPTS = 10;
  let rebalanceRecoveryText = '';
  let rebalanceRecoveryAttempts = 0;
  const MAX_REBALANCE_RECOVERY_ATTEMPTS = 10;
  function recordRecoveryFailure(stage: string, error: unknown) {
    const job = book.state.job;
    if (!job || job.status !== 'review' || book.blocked) return;
    const detail = executionReason(error, '未能核实账户锁、原单或成交');
    const prior = job.pushChecks?.[0];
    const result = '保留待核状态，未恢复计划';
    const cause = stage + '时，' + detail;
    if (prior?.reason === cause && prior.result === result) return;
    book.update(s => logCheck(s.job!, now(), cause, result));
  }
  function needsLegacyRecovery() {
    const job = book.state.job;
    return job?.status === 'review' && isLegacyExecution(job.plan) && isMakerMode(job.plan.mode) &&
      (isMakerTif(job.pending?.tif) || Boolean(job.ioc)) && !fullMakerConflict(book.state);
  }
  function hasGenericRecoveryBudget() {
    const pendingText = book.state.job?.pending?.text ?? '';
    return genericRecoveryText !== pendingText || genericRecoveryAttempts < MAX_GENERIC_RECOVERY_ATTEMPTS;
  }
  function hasGenericPendingForDrain() {
    const job = book.state.job;
    const e = book.evidence;
    return Boolean(
      job?.status === 'review' && !isLegacyExecution(job.plan) &&
      job.pending &&
      !e.pendingConflict && !e.pendingIdentityConflict &&
      hasGenericRecoveryBudget(),
    );
  }
  function needsGenericPendingRecovery() {
    // 持有有效自动续跑授权的通用任务统一交由 runAutoResume 在同轮核清并续跑，
    // 避免此处提前核零后置 paused 丢弃已核实账户并切入慢退避。
    return hasGenericPendingForDrain() && !autoResumeJob(book.state);
  }
  function hasRebalanceRecoveryBudget() {
    const p = book.state.rebalance?.pending;
    const pendingText = p?.intent.text ?? '';
    const maxAttempts = p?.adlOrderId && book.state.adl?.arm ? ADL_MAX_PENDING_RECOVERIES : MAX_REBALANCE_RECOVERY_ATTEMPTS;
    return rebalanceRecoveryText !== pendingText || rebalanceRecoveryAttempts < maxAttempts;
  }
  function waitingForOrdinaryRebalance() {
    const { adl, rebalance } = book.state;
    return !!(adl?.arm && adl.incident?.status === 'checking' && rebalance?.pending && !rebalance.pending.adlOrderId);
  }
  function recoveryDueAt(nextCheck: number) {
    const { adl, rebalance } = book.state;
    if (adl && waitingForOrdinaryRebalance()) return Math.min(adl.recovery?.nextRetryAt ?? 0, adlFirstDeadline(adl));
    if (!adl?.arm || !rebalance?.pending?.adlOrderId) return nextCheck;
    // A new intent has no retry time. Its first lookup is due immediately.
    return Math.min(adl.recovery?.nextRetryAt ?? 0, adlHardDeadline(adl));
  }
  function needsRebalanceRecovery() {
    const p = book.state.rebalance?.pending;
    return Boolean(p && !p.conflict && hasRebalanceRecoveryBudget());
  }
  function needsRecovery() {
    return needsLegacyRecovery() || hasGenericPendingForDrain() || needsRebalanceRecovery();
  }

  function beginRebalanceRecovery() {
    const curPending = book.state.rebalance?.pending;
    const pendingText = curPending?.intent.text ?? '';
    const isAdlArmed = Boolean(curPending?.adlOrderId && book.state.adl?.arm && !curPending.conflict);
    const waitingForOrdinary = waitingForOrdinaryRebalance();
    const maxAttempts = isAdlArmed ? ADL_MAX_PENDING_RECOVERIES : MAX_REBALANCE_RECOVERY_ATTEMPTS;
    if (rebalanceRecoveryText !== pendingText) {
      rebalanceRecoveryText = pendingText;
      rebalanceRecoveryAttempts = 0;
    }
    return { isAdlArmed, waitingForOrdinary, pendingText, maxAttempts };
  }

  function takeRebalanceAttempt(maxAttempts: number) {
    if (rebalanceRecoveryAttempts >= maxAttempts) return false;
    rebalanceRecoveryAttempts++;
    return true;
  }

  function settledRebalance() {
    rebalanceRecoveryText = '';
    rebalanceRecoveryAttempts = 0;
  }

  function afterRebalanceRecovery(
    { isAdlArmed, waitingForOrdinary, pendingText, maxAttempts }: ReturnType<typeof beginRebalanceRecovery>,
    nextCheck: number,
  ) {
    if ((isAdlArmed || waitingForOrdinary) && book.state.rebalance?.pending && book.state.adl?.arm) {
      const p = book.state.rebalance.pending;
      const adlState = book.state.adl;
      const label = isAdlArmed ? '保护单' : '调仓单';
      const deadline = isAdlArmed ? adlHardDeadline(adlState) : adlFirstDeadline(adlState);
      if (p.conflict || p.intent.text !== pendingText) {
        book.update(s => disarmAdl(s, label + '核对出现冲突证据，已停批撤权，请按原号核对或满 120 秒全平交接', 'conflict'));
        nextCheck = now() + (hasLock() ? 30_000 : 3000);
      } else if (now() >= deadline) {
        book.update(s => disarmAdl(s, label + '待核超出安全硬超时窗口，已撤权请按原号人工核对', 'timeout'));
        nextCheck = now() + (hasLock() ? 30_000 : 3000);
      } else if (rebalanceRecoveryAttempts >= maxAttempts) {
        book.update(s => disarmAdl(s, label + '原号快查已达上限（' + maxAttempts + ' 次），已撤权请按原号人工核对', 'transient-exhausted'));
        nextCheck = now() + (hasLock() ? 30_000 : 3000);
      } else {
        let clientBackoff = 0;
        try { clientBackoff = client().readBackoff?.() ?? 0; } catch { /* ignore */ }
        const baseDelay = ADL_PENDING_BACKOFF_MS[Math.min(ADL_PENDING_BACKOFF_MS.length - 1, Math.max(0, rebalanceRecoveryAttempts - 1))]!;
        const delayMs = Math.max(baseDelay, clientBackoff);
        const nextAdlCheck = Math.min(now() + delayMs, deadline);
        if (adlState?.arm) {
          book.update(s => {
            if (!s.adl?.arm) return;
            const r = ensureAdlRecovery(s.adl, now());
            r.phase = 'reconciling-pending';
            r.lastHeartbeatAt = now();
            r.nextRetryAt = nextAdlCheck;
            r.lastReason = label + '回执待核清，已发起第 ' + rebalanceRecoveryAttempts + '/' + maxAttempts + ' 次快查';
            if (s.adl.incident) {
              s.adl.incident.phase = r.phase;
              s.adl.incident.retryCount = rebalanceRecoveryAttempts;
              s.adl.incident.maxRetries = maxAttempts;
              s.adl.incident.nextRetryAt = nextAdlCheck;
              s.adl.incident.lastRetryReason = r.lastReason;
              s.adl.incident.message = r.lastReason;
            }
          });
        }
      }
    } else {
      const backoff = Math.min(30_000, 3000 * (2 ** Math.min(4, Math.max(0, rebalanceRecoveryAttempts - 1))));
      nextCheck = now() + (hasLock() ? Math.max(backoff, 30_000) : 3000);
    }
    return nextCheck;
  }

  function beginGenericRecovery() {
    const pendingText = book.state.job?.pending?.text ?? '';
    if (genericRecoveryText !== pendingText) {
      genericRecoveryText = pendingText;
      genericRecoveryAttempts = 0;
    }
  }

  function takeGenericAttempt() {
    if (genericRecoveryAttempts >= MAX_GENERIC_RECOVERY_ATTEMPTS) return false;
    genericRecoveryAttempts++;
    return true;
  }

  function settledGeneric() {
    genericRecoveryText = '';
    genericRecoveryAttempts = 0;
  }

  function nextGenericCheck() {
    let clientBackoff = 0;
    try { clientBackoff = client().readBackoff?.() ?? 0; } catch { /* ignore */ }
    const backoff = Math.min(30_000, 1000 * (2 ** Math.min(5, Math.max(0, genericRecoveryAttempts - 1))));
    return now() + Math.max(backoff, clientBackoff);
  }

  return {
    needsRecovery, needsLegacyRecovery, hasGenericPendingForDrain, needsGenericPendingRecovery,
    needsRebalanceRecovery, recoveryDueAt, recordRecoveryFailure,
    beginRebalanceRecovery, takeRebalanceAttempt, settledRebalance, afterRebalanceRecovery,
    beginGenericRecovery, takeGenericAttempt, settledGeneric, nextGenericCheck,
  };
}
