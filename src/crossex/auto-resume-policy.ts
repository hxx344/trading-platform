// 只依据当前账本与本轮证据裁决。事务、通知、发单和临发重验由调用方负责。
import { ContractError } from '../contracts.ts';
import { canCheckMakerConflict } from './auto-conflict.ts';
import {
  genericReopenWait, HEDGE_MIN_MS, MAX_REDUCES, repairStrategy, retryDelayMs, TRIES_PER_STRATEGY,
} from './batch-budget.ts';
import { eligibleResumeJob, isPairCleanlyMatched } from './batch-rules.ts';
import { residualInfo } from './guards.ts';
import { conflict, type Ledger } from './ledger.ts';
import { executionReason } from './open-retry.ts';
import { closeRestoreGrant, isLegacyExecution, ownedQtyFor, resolvePair } from './pair.ts';
import type { Job, Plan } from './types.ts';

const CLOSE_RULE_RETRY_MAX_MS = 600;
export const MAX_CLOSE_RESTORES = 3;
const NOTICE_AT = 6;
const URGENT_NOTICE_AT = 10;

export function autoResumeJob(s: Ledger): Job | undefined {
  return eligibleResumeJob(s, canCheckMakerConflict);
}

export const hasResidual = (s: Ledger) => Boolean(s.job && !s.job.pending && !s.job.ioc && (isLegacyExecution(s.job.plan)
  ? residualInfo(s.owned, s.job.plan.short).kind === 'residual'
  : s.job.genericRepair?.first && !isPairCleanlyMatched(s, resolvePair(s.job.plan))));

export function residualKey(s: Ledger) {
  if (!hasResidual(s)) return;
  const pair = resolvePair(s.job!.plan);
  return ownedQtyFor(s, pair.legA.symbol) + '/' + ownedQtyFor(s, pair.legB.symbol);
}
// 新出现或数量变化的单腿重新计次，不继承同一进度上一次的退避档位。减仓次数仍按任务进度累计。
const used = (s: Ledger) => {
  const auto = s.job!.autoResume!, key = residualKey(s);
  return auto.done !== s.job!.done || (key !== undefined && auto.residual !== key) ? 0 : auto.attempts;
};

const delayMs = (s: Ledger, attempts: number) => retryDelayMs(s.job, hasResidual(s), attempts);

export function autoResumeAt(s: Ledger) {
  const job = autoResumeJob(s);
  if (!job) return null;
  const auto = job.autoResume!;
  return auto.nextAt ?? job.updatedAt + delayMs(s, used(s));
}

// 到第三次补齐失败时仍未满三秒，保留原计数，不得提前改为只减。
export function nextRepairTry(auto: NonNullable<Job['autoResume']>, action: Plan['action'], now: () => number) {
  const next = (auto.tries ?? 0) + 1;
  if (action === 'open' && next === TRIES_PER_STRATEGY && now() - (auto.residualAt ?? 0) < HEDGE_MIN_MS) return;
  return next;
}

// 路由明确拒单可能先于补齐失败计次到顶。只等当前缺口满三秒，不再追加补齐单。
export function genericResidualAction(s: Ledger, action: Plan['action'], now: () => number) {
  const { reduce, waitForRollback } = repairStrategy(s.job!, action);
  if (waitForRollback) {
    const auto = s.job!.autoResume!, key = residualKey(s), at = now();
    const since = auto.residual === key && auto.residualAt !== undefined ? auto.residualAt : at;
    if (at - since < HEDGE_MIN_MS) return { kind: 'wait', key, since, deadline: since + HEDGE_MIN_MS } as const;
  }
  return { kind: 'repair', reduce } as const;
}

export function genericRepairStop(job: Ledger['job'], alive: boolean, error: unknown) {
  if (alive && !job?.pending && (job?.genericRepair?.reductionRefusals ?? 0) >= MAX_REDUCES) {
    return '只减修复连续 ' + MAX_REDUCES + ' 次未获受理';
  }
  if (error instanceof ContractError && (error.code === 'repair_slices_exhausted' || error.code === 'repair_dust')) {
    return error.message;
  }
}

export const repairMessages = {
  partial_reduced: '已部分只减本批多出的一腿，继续减仓对齐',
  partial_hedged: '已部分补齐本批差额，继续补齐剩余量',
  reduced: '已只减本批多出的一腿，等待自动复核',
  hedged: '已补齐本批差额，等待自动复核',
} as const;

export function afterReconcile(s: Ledger, action: Plan['action'], binding: string, now: () => number) {
  const settled = s.job!;
  if (settled.status === 'completed' || settled.status === 'stopped') return { kind: 'done' } as const;
  if (settled.status !== 'paused' || s.inBatch) throw conflict('委托或两腿仍待核对');
  // 原号迟到结算或记账后重启，可能没有经历同步修复的等待分支。
  // 仅在核实两腿配平后拦截重开，不能拖慢在途查单和剩余单腿只减。
  const grant = settled.autoResume!;
  if (action === 'open' && grant.lastReductionAt !== undefined) {
    const deadline = grant.lastReductionAt + genericReopenWait(grant.reduces);
    if (now() < deadline) return { kind: 'wait', nextAt: Math.min(grant.until, deadline) } as const;
  }
  if (action === 'open' && (settled.autoResume?.reduces ?? 0) >= MAX_REDUCES) {
    return { kind: 'stop', reason: '同一进度已连续 ' + MAX_REDUCES + ' 次补齐失败并减仓' } as const;
  }
  const restored = closeRestoreGrant(settled, binding);
  if (restored && restored.done === settled.done && restored.sent >= MAX_CLOSE_RESTORES) {
    return { kind: 'stop', reason: '已配平，同一平仓进度已达回补上限' } as const;
  }
  return { kind: 'check', settled } as const;
}

// 只看本轮已结清的减仓单。下一轮若读账户失败或原单未决，不能沿用上次的短间隔。
export interface CloseAttempt {
  ruleIssue?: string;
  restoring: boolean;
  backoff: number;
}

export function recoveryFailure(s: Ledger, error: unknown, checkingConflict: boolean, close: CloseAttempt) {
  // 走到新批次复核时两腿已配平。熔断只能人工解除，继续重试会在解除后自行开仓。
  if (error instanceof ContractError && (error.code === 'loss_breaker_open' || error.code === 'loss_breaker_unknown')) {
    return { kind: 'stop', reason: error.message } as const;
  }
  const residual = hasResidual(s);
  const detail = executionReason(error, '账户、盘口或委托暂时无法核实');
  const limited = close.backoff > 0 && residual;
  const reason = limited ? '接口限频'
    : close.ruleIssue ? close.ruleIssue + '，只减仓委托已拒绝' + (close.restoring ? '。Gate 回补未完成，' + detail : '') : detail;
  if (checkingConflict || !autoResumeJob(s)) {
    if (['paused', 'review'].includes(s.job!.status)) return { kind: 'stop', reason } as const;
    return { kind: 'done' } as const;
  }
  // 核清首腿后进度可能已推进，提示和通知均使用当前进度的实际次数。
  const { attempts } = s.job!.autoResume!;
  const hurried = residual || Boolean(s.job!.pending || s.job!.ioc);
  const delay = retryDelayMs(s.job, residual, attempts);
  const retry = limited ? close.backoff : close.ruleIssue && residual ? Math.min(delay, CLOSE_RULE_RETRY_MAX_MS) : delay;
  const warn = attempts >= (hurried ? URGENT_NOTICE_AT : NOTICE_AT);
  return { kind: 'retry', reason, attempts, retry, warn } as const;
}
