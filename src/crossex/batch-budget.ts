// 所有写操作只修改调用方传入的账本草稿。意图、终态及明确拒绝各自沿用原事务。
import { ContractError } from '../contracts.ts';
import type Decimal from '../vendor/decimal.mjs';
import { isPairCleanlyMatched, type GenericRepair } from './batch-rules.ts';
import { averageEvidence, comparisonReport, reportAverages } from './evidence-facts.ts';
import { D } from './guards.ts';
import type { Ledger } from './ledger.ts';
import { canAutoResume, isLegacyExecution } from './pair.ts';
import {
  isGenericChildOrder, isGenericFirstOfBatch, isGenericFirstText, isGenericRollbackText, isMakerTif,
} from './order-identity.ts';
import type { Intent, Job, Order, PairConfig } from './types.ts';

export const MAX_GENERIC_REPAIR_SLICES = 6;
export const MAX_ROUTER_FAILURES = 3;
const DELAYS = [2, 5, 10, 20, 30, 60, 60, 120, 120, 300] as const;
// 单腿和未核清的原单每多等一刻都是敞口。首次立即处理，随后快速重试，再逐步退避。
const URGENT_DELAYS = [0, 0.1, 0.25, 0.5, 1, 2, 4, 8, 15, 30, 30, 30, 60] as const;
// 原单未核清时前几次同样快查，随后退到长间隔，保持数小时的核对时长。
const PENDING_DELAYS = [0, 0.1, 0.25, 0.5, 1, 2, 5, 10, 20, 30, 60, 60, 120, 120, 300] as const;
export const MAX_ATTEMPTS = 40;
export const TRIES_PER_STRATEGY = 3;
export const MAX_REDUCES = 3;
// 短时拒单或读取故障往往几秒内恢复。单腿持续不足这段时间时继续补齐，不改为减仓。
export const HEDGE_MIN_MS = 3000;
// 补齐连续失败后已减到配平，没有敞口。隔开再开仓，避免短时故障几秒内用完减仓次数。
export const REOPEN_WAIT_MS = 15_000;
export const reopenWait = (reduces?: number) => REOPEN_WAIT_MS * Math.max(1, reduces ?? 0);
const STABLE_MS = 600_000;

export interface BatchCharge {
  start?: GenericRepair;
  secondTarget?: string;
  reduction?: boolean;
}

export function reserveBatchIntent(job: Job, intent: Intent, opts?: BatchCharge) {
  if (opts?.start) {
    job.genericRepair = opts.start;
    // 新挂单与前一批可能同量、主腿进度也可能不变。只清本批补差计数。
    const auto = job.autoResume;
    if (auto?.generic && isMakerTif(intent.tif)) {
      auto.tries = 0;
      delete auto.residual;
      delete auto.residualAt;
    }
  } else if (isGenericFirstText(intent.text)) delete job.genericRepair;
  if (job.genericRepair) {
    job.genericRepair.pendingChecks = 0;
    delete job.genericRepair.shrinkNext;
    if (opts?.secondTarget) job.genericRepair.target = opts.secondTarget;
    if (opts?.reduction) {
      delete job.genericRepair.closeRetryAt;
      job.genericRepair.reductions++;
      job.genericRepair.pendingReduction = intent.text;
    }
  }
}

// 只推迟已核清后的下一张平仓修复单。随本单结算落盘，重启和迟到回执不能跳过间隔。
function delayCloseRetry(job: Job, repair: GenericRepair, attempts: number, now: number) {
  if (job.plan.action === 'close' && attempts < MAX_REDUCES) repair.closeRetryAt = now + attempts * 1000;
}

// 调用方已等待反证并确认本单未获受理。超时、查无或零成交终态均不走此路径。
export function rejectBatchIntent(s: Ledger, intent: Intent, now: number, started?: GenericRepair) {
  if (started) delete s.job!.genericRepair;
  const repair = s.job!.genericRepair;
  if (repair?.first && isGenericChildOrder(intent.text, repair.batch)) {
    const veto = s.hedgeVeto ??= { batch: repair.batch };
    (veto.refused ??= []).push(intent.text);
    if (repair.pendingReduction === intent.text) {
      delete repair.pendingReduction;
      repair.reductions = Math.max(0, repair.reductions - 1);
      repair.reductionRefusals = (repair.reductionRefusals ?? 0) + 1;
      delayCloseRetry(s.job!, repair, repair.reductionRefusals, now);
    }
  }
}

function countSlice(repair: GenericRepair, refund: boolean) {
  repair.slices = (repair.slices ?? 0) + 1;
  if (refund) repair.reductions = Math.max(0, repair.reductions - 1);
}

// 在清空未决证据前交接原号的量价片段。只有已核实的委托可记账。
export function retainFillEvidence(s: Ledger, order: Order, batch: string) {
  const trades = Object.entries(s.pendingTrades).flatMap(([id, { tradeId, filled, tradePrice, at, orderId, verifiedTrade }]) =>
    tradeId && (filled || tradePrice) ? [[id, { filled, tradePrice, at,
      ...(verifiedTrade && orderId === order.id && { verifiedTrade, orderId, tradeId }) }]] : []);
  const amount = order.executedAmount === undefined ? s.pendingHedgeTerminal?.executedAmount : undefined;
  const { prices } = averageEvidence(s, order.qty);
  const comparison = comparisonReport(order, s);
  const { preciseAverage, averageChecks } = reportAverages(comparison, prices);
  const progress = Object.entries(prices.pendingAverages ?? {}).filter(([qty]) => qty !== order.filled);
  if (trades.length || amount !== undefined || preciseAverage || progress.length || averageChecks || comparison.strictAmount || s.pendingPepeAmounts) {
    const veto = s.hedgeVeto ??= { batch };
    if (comparison.strictAmount) (veto.strictAmounts ??= {})[order.text] = true;
    if (amount !== undefined) (veto.amounts ??= {})[order.text] = amount;
    if (preciseAverage) (veto.preciseAverages ??= {})[order.text] = preciseAverage;
    if (progress.length) (veto.progressAverages ??= {})[order.text] = Object.fromEntries(progress);
    if (s.pendingProgressProofs) (veto.progressProofs ??= {})[order.text] = { ...s.pendingProgressProofs };
    if (s.pendingPepeAmounts) (veto.progressAmounts ??= {})[order.text] = { ...s.pendingPepeAmounts };
    if (prices.pendingAverageChecks || averageChecks) {
      const checks = { ...prices.pendingAverageChecks };
      if (averageChecks) checks[order.filled] = averageChecks;
      (veto.averageChecks ??= {})[order.text] = checks;
    }
    if (trades.length) (veto.trades ??= {})[order.text] = Object.fromEntries(trades);
  }
}

export function settleBatchOrder(s: Ledger, order: Order, now: number, filled: Decimal, routerFailure: boolean) {
  const job = s.job!;
  const repair = job.genericRepair;
  const first = repair ? isGenericFirstOfBatch(order.text, repair.batch) : isGenericFirstText(order.text);
  const child = !!repair && isGenericChildOrder(order.text, repair.batch);
  const rollback = child && isGenericRollbackText(order.text);
  const charged = child && repair?.pendingReduction === order.text;
  const partialRepair = child && filled.gt(0) && filled.lt(order.qty);
  if ((child || first) && filled.gt(0)) {
    // 单批也用本次已结首腿的批号核对迟到逐笔，不建立任何恢复授权。
    const batch = first ? order.text.slice(5) : repair!.batch;
    if (first) s.hedgeVeto = { batch };
    retainFillEvidence(s, order, batch);
  }
  if (repair) {
    if (charged) {
      delete repair.pendingReduction;
      delete repair.reductionRefusals;
      if (filled.isZero()) delayCloseRetry(job, repair, repair.reductions, now);
    }
    if (first) {
      if (filled.gt(0)) repair.first = order;
      else delete job.genericRepair;
    } else if (rollback) {
      repair.reduced = new D(repair.reduced).plus(filled).toFixed();
      // 旧账本的自动回减原号本身就对应一笔预扣，可能没有 pendingReduction。
      if (partialRepair) countSlice(repair, true);
    } else if (child) {
      repair.hedged = new D(repair.hedged).plus(filled).toFixed();
      if (routerFailure && s.pendingRouterOutcome === 'busy' &&
          job.autoResume?.generic && job.autoResume.until === repair.until && job.validUntil === repair.until &&
          now < repair.until && !job.stopRequested && !job.conditionalExit && canAutoResume(job.plan) &&
          !isLegacyExecution(job.plan) && repair.binding === s.bindingVersion && new D(repair.reduced).isZero()) {
        (repair.routerRejects ??= []).push({ text: order.text, id: order.id, qty: order.qty, hedged: repair.hedged });
        repair.shrinkNext = true;
      }
      // A fully filled child can still leave this batch short. Charge it
      // exactly once, including on a restart that only resolves the old ID.
      if (partialRepair || (filled.gt(0) && repair.target && new D(repair.hedged).lt(repair.target))) {
        countSlice(repair, charged && order.reduceOnly && job.plan.action === 'close' && order.text.startsWith('cx-i-'));
      }
    } else if (/^cx-b[rh]-/.test(order.text) && filled.isZero()) {
      // Zero-fill manual balance keeps existing genericRepair batch context intact.
    } else {
      // Another workflow settled this position. It cannot grant a new repair.
      delete job.genericRepair;
    }
  }
  return { repair, rollback };
}

// 必须在持仓与净进度入账之后调用。部分回减时同一进度的熔断次数继续保留。
export function recordRollback(s: Ledger, pair: PairConfig, order: Order, repair: GenericRepair, now: number) {
  const job = s.job!, auto = job.autoResume!;
  auto.done = job.done;
  const matched = isPairCleanlyMatched(s, pair, order);
  // 子单整步满成仍可能留下不足一步的首腿。与部分成交一样，只计一次分片。
  if (pair.ratioMode === 'qty' && !matched && new D(order.filled).eq(order.qty)) countSlice(repair, true);
  // 只按回减后已配平的净进度重置。分片暂时多出的首腿不能解除原地回退熔断。
  const advanced = new D(job.done).gt(repair.beforeDone) && matched;
  auto.reduces = advanced ? 0 : repair.priorReductions + 1;
  auto.lastReductionAt = now;
}

export function hasRepairBudget(batch: GenericRepair, opening: boolean, add: boolean, maxReductions: number) {
  if ((!add && (batch.reductions >= maxReductions || (batch.reductionRefusals ?? 0) >= maxReductions)) ||
      (opening && batch.priorReductions >= maxReductions)) return false;
  if ((batch.slices ?? 0) >= MAX_GENERIC_REPAIR_SLICES) {
    throw new ContractError(409, 'repair_slices_exhausted', '自动修复分片次数已达上限，请复核持仓');
  }
  return true;
}

// 未决按原号、残腿按缺口退避，均不返还同进度累计的恢复次数。
export function retryDelayMs(job: Job | null | undefined, residual: boolean, attempts: number) {
  const delays = residual ? URGENT_DELAYS
    : (job?.pending || job?.ioc || job?.autoResume?.generic) ? PENDING_DELAYS : DELAYS;
  // 换原号立即查，未知结果按该原号退避。任务累计次数仍按 attempts 熔断。
  const repair = job?.autoResume?.generic ? job.genericRepair : undefined;
  const checks = repair && job?.pending ? repair.pendingChecks ?? 0
    : repair && residual ? repair.residualChecks ?? 0 : attempts;
  return delays[Math.min(checks, delays.length - 1)]! * 1000;
}

export function beginRecoveryCheck(j: Job, at: number, key: string | undefined, intervalSec: number) {
  const a = j.autoResume!;
  const progressed = a.done !== j.done;
  if (progressed) Object.assign(a, { done: j.done, attempts: 0, tries: 0, reduces: 0 });
  else if (key !== undefined && a.residual !== key) Object.assign(a, { attempts: 0, tries: 0 });
  else if (a.at !== undefined && at - a.at > STABLE_MS + intervalSec * 1000) a.attempts = 0;
  // 原单未核清时保留标记，核清后仍是同一处单腿就继续累计，避免反复清零绕过次数上限。
  if (key !== undefined) {
    if (a.residual !== key || (progressed && !a.generic)) {
      a.residualAt = at;
      if (j.genericRepair) j.genericRepair.residualChecks = 0;
    }
    if (j.genericRepair) j.genericRepair.residualChecks = (j.genericRepair.residualChecks ?? 0) + 1;
    a.residual = key;
  } else if (!j.pending && !j.ioc && a.generic) {
    // KORU 只减成交后还需核对实仓。即使重启时账面已平，也要到核仓通过才清本批标记。
    delete a.residual;
    delete a.residualAt;
  }
  if (j.pending && a.generic && j.genericRepair) {
    j.genericRepair.pendingChecks = (j.genericRepair.pendingChecks ?? 0) + 1;
  }
  a.attempts++;
  a.at = at;
  delete a.nextAt;
}

export function beginRecoveredFill(s: Ledger, residualKey: (s: Ledger) => string | undefined, now: () => number) {
  const j = s.job!, a = j.autoResume!;
  // A 腿入账已推进进度。同步计次基准，避免下一次复查抹掉本轮失败。
  if (a.done !== j.done) Object.assign(a, { done: j.done, attempts: 1, reduces: 0 });
  a.tries = 0;
  a.residual = residualKey(s);
  a.residualAt = now();
  j.genericRepair!.residualChecks = 1;
}

export function repairStrategy(job: Job, action: Job['plan']['action']) {
  const repair = job.genericRepair;
  const inRollback = Boolean(repair?.first && new D(repair.reduced).gt(0));
  const exhausted = (repair?.routerRejects?.length ?? 0) >= MAX_ROUTER_FAILURES;
  const reduce = action === 'close' || inRollback || (job.autoResume!.tries ?? 0) >= TRIES_PER_STRATEGY || exhausted;
  return { reduce, waitForRollback: exhausted && action === 'open' && !inRollback };
}

export function afterRepairDelay(result: 'partial_hedged' | 'partial_reduced' | 'reduced' | 'hedged', reduces?: number) {
  if (result === 'partial_hedged' || result === 'partial_reduced') return 250;
  return result === 'reduced' ? reopenWait(reduces) : 0;
}

// 到第三次补齐失败时仍未满三秒，保留原计数，不得提前改为只减。
export function nextRepairTry(auto: NonNullable<Job['autoResume']>, action: Job['plan']['action'], now: () => number) {
  const next = (auto.tries ?? 0) + 1;
  if (action === 'open' && next === TRIES_PER_STRATEGY && now() - (auto.residualAt ?? 0) < HEDGE_MIN_MS) return;
  return next;
}
