// 仅从当前账本和已核实原单推导批次事实。调度、续跑和发送仍分别检查写权与时效。
import type Decimal from '../vendor/decimal.mjs';
import { D, matchedPairPositions } from './guards.ts';
import type { Ledger } from './ledger.ts';
import {
  closeOrderSide, intentSymbol, koreaPair, openOrderSide, ownedQtyFor, ownedSymbolMap, pairKey,
  resolveMakerLeg, resolvePair, resolveRoleSpecs, signedFactor,
} from './pair.ts';
import { iocBatch, isGenericFirstText, isGenericHedgeText, isMakerMode, MAKER_MODES } from './order-identity.ts';
import type { Job, LegSpec, Order, PairConfig, Plan } from './types.ts';

// Written with the first intent. The starting positions and confirmed fills
// are independent of the display tail and survive lost replies and restarts.
export interface GenericRepair {
  batch: string;
  binding: string;
  until: number;
  pair: string;
  beforeA: string;
  beforeB: string;
  beforeDone: string;
  /** null 是已核实的全户空仓，空字符串是非零仓缺证。旧账缺字段，不从重启后的实仓补造。 */
  positions?: { scope: string; a: string | null; b: string | null };
  /** 本批从全户空仓开出的仓位，创建时间不得晚于最早已核实的成交。 */
  openingAt?: { a?: number; b?: number };
  maxA: string;
  maxB: string;
  first?: Order;
  target?: string;
  hedged: string;
  reduced: string;
  reductions: number;
  priorReductions: number;
  /** 首轮对冲与平仓修复同用 cx-i-。只有随意图落盘的本单预扣可以退回。 */
  pendingReduction?: string;
  reductionRefusals?: number;
  /** 平仓只减核零或明确未受理后，下一张修复单最早可发时间。 */
  closeRetryAt?: number;
  /** 仅用于本张未决单的查单间隔，不能给任务的恢复/只减额度退款。 */
  pendingChecks?: number;
  residualChecks?: number;
  slices?: number;
  /** 核零拒单按本批累计，进度变化和重启均不退款。每笔只允许下一张对冲消耗一次。 */
  routerRejects?: { text: string; id: string; qty: string; hedged: string }[];
  shrinkNext?: true;
}

export const MAX_GENERIC_REPRICES = 8;

/**
 * 系统停下且仍持有自动续跑授权的任务。冲突仅允许全量入账且配平的分批开仓挂单复核。
 * 旧版会原样保留授权字段。有效期对不上，说明用户在旧版里重新继续过，其后的暂停不得被唤醒。
 */
export function eligibleResumeJob(s: Ledger, checkConflict?: (s: Ledger) => boolean): Job | undefined {
  const job = s.job, io = s.iocEvidence, adl = s.adl?.incident?.status;
  if (!job?.autoResume || job.plan.exit || job.conditionalExit || job.autoResume.until !== job.validUntil ||
      ((job.chaseCount ?? 0) > MAX_GENERIC_REPRICES && !job.pending && !job.ioc) ||
      !['paused', 'review'].includes(job.status) || job.stopRequested ||
      (s.pendingConflict && !checkConflict?.(s)) || s.pendingIdentityConflict || io?.pendingConflict || io?.pendingIdentityConflict ||
      s.rebalance?.pending || adl === 'checking' || adl === 'pending') return;
  return job;
}

export function isPairCleanlyMatched(s: Ledger, pair: PairConfig, settledOrder?: Order): boolean {
  const ownedMap = ownedSymbolMap(s.owned, s.ownedBySymbol);
  if (pair.ratioMode === 'qty') {
    return matchedPairPositions(ownedMap, pair, { allowRatioDrift: false });
  }
  if (!matchedPairPositions(ownedMap, pair, { allowRatioDrift: true })) return false;
  if (new D(ownedMap[pair.legA.symbol] ?? '0').isZero() && new D(ownedMap[pair.legB.symbol] ?? '0').isZero()) {
    return true;
  }
  if (s.job?.hedgeCheck && koreaPair(pair)) return false;
  const batch = s.job?.genericRepair;
  if (batch?.first) {
    const first = new D(batch.first.filled), remaining = first.minus(batch.reduced);
    if (!remaining.isZero() && (!batch.target || !remaining.times(batch.target).eq(first.times(batch.hedged)))) return false;
  }
  const ref = settledOrder ?? s.job?.lastOrders[0];
  if (ref) {
    if (isGenericHedgeText(ref.text)) return new D(ref.filled).eq(ref.qty);
    if (isGenericFirstText(ref.text) && new D(ref.filled).gt(0)) return false;
  }
  return true;
}

export function sameBatchScope(s: Ledger, job: Job, batch: GenericRepair) {
  return batch.binding === s.bindingVersion && batch.until === job.validUntil &&
    !!s.activePair && batch.pair === pairKey(s.activePair);
}

// 只认已停发的同批只减对冲。此处只证明风险范围，不认领任何成交。
export function disputedClose(s: Ledger) {
  const job = s.job, intent = job?.pending, batch = job?.genericRepair, first = batch?.first;
  if (!s.inBatch || !job || job.status !== 'review' || !batch || !first || !intent ||
      !s.pendingConflict || s.pendingIdentityConflict || s.pendingOrderRegressed || s.pendingAliases?.length ||
      !s.pendingId || !/^[1-9]\d{0,39}$/.test(s.pendingId) || (s.pendingVetoId && s.pendingVetoId !== s.pendingId) ||
      !s.pendingAt || !Number.isSafeInteger(s.pendingAt) || s.pendingAt < job.createdAt || s.pendingAt < first.at - 1000 ||
      job.ioc || job.pendingHedge || s.rebalance?.pending || s.leverage || !sameBatchScope(s, job, batch) ||
      job.plan.action !== 'close' || !isMakerMode(job.plan.mode) || !intent.reduceOnly || intent.tif !== 'IOC' ||
      !intent.text.startsWith('cx-i-') || iocBatch(intent.text) !== batch.batch ||
      (intent.orderType === 'MARKET') !== (job.plan.hedgeOrderType === 'market') ||
      (intent.orderType === 'MARKET' ? intent.price !== '' : !new D(intent.price).gt(0))) return;
  const pair = resolvePair(job.plan);
  const scope = repairExposure(s, job, batch, first, pair);
  if (!scope?.target || !scope.target.eq(batch.target ?? '0') || scope.target.gt(scope.maxOther) ||
      !new D(intent.qty).gt(0) || scope.hedged.plus(intent.qty).gt(scope.target) ||
      intent.symbol !== scope.other.symbol || intent.venue !== scope.other.venue ||
      intent.side !== closeOrderSide(scope.other.side) || new D(intent.qty).gt(new D(ownedQtyFor(s, intent.symbol)).abs())) return;
  return { job, pair, intent, batch, first, id: s.pendingId, sentAt: s.pendingAt };
}

export function batchBelongsTo(s: Ledger, job: Job, batch: GenericRepair) {
  return sameBatchScope(s, job, batch) && job.autoResume?.until === batch.until;
}

export function matchesBatchLead(plan: Plan, batch: GenericRepair, first: Order, lead: LegSpec) {
  const prefix = isMakerMode(plan.mode) ? MAKER_MODES[plan.mode].cxPrefix : 'cx-f-';
  const opening = plan.action === 'open';
  return first.terminal && !!first.id && first.text === prefix + batch.batch && first.venue === lead.venue &&
    intentSymbol(first) === lead.symbol && first.reduceOnly !== opening &&
    first.side === (opening ? openOrderSide(lead.side) : closeOrderSide(lead.side));
}

// 进度按 A 腿计。手动平衡与本批只减的原号形状不同，不能把回退计成新开仓。
export function netProgress(job: Job, order: Order, filled: Decimal, rollback: boolean) {
  const manualBalanceReduce = /^cx-br-/.test(order.text) && !rollback;
  const manualBalanceHedge = /^cx-bh-/.test(order.text);
  const subFromDone = rollback
    || (manualBalanceReduce && job.plan.action === 'open')
    || (manualBalanceHedge && job.plan.action === 'close');
  return D.max(0, new D(job.done).plus(subFromDone ? filled.neg() : filled)).toFixed();
}

// 只用本批起点、原号累计成交和已记回减重建两腿。不能从实仓变化猜测成交。
export function repairExposure(s: Ledger, job: Job, batch: GenericRepair, first: Order, pair: PairConfig) {
  const { plan } = job;
  const opening = plan.action === 'open', maker = resolveMakerLeg(plan), aFirst = maker === 'A';
  const { makerSpec: lead, hedgeSpec: other } = resolveRoleSpecs(pair, maker);
  const { legA, legB } = pair;
  const base = ownedSymbolMap(s.owned, s.ownedBySymbol);
  base[legA.symbol] = batch.beforeA;
  base[legB.symbol] = batch.beforeB;
  const filled = new D(first.filled), remaining = filled.minus(batch.reduced), hedged = new D(batch.hedged);
  const firstMax = new D(aFirst ? batch.maxA : batch.maxB);
  const maxOther = new D(aFirst ? batch.maxB : batch.maxA);
  if (!matchedPairPositions(base, pair) || pairKey(pair) !== batch.pair || !matchesBatchLead(plan, batch, first, lead) ||
      !filled.gt(0) || filled.gt(firstMax) || !firstMax.eq(first.qty) || hedged.lt(0) || !remaining.gt(0) ||
      remaining.gt(filled) || (!opening && !remaining.eq(filled)) || new D(batch.beforeDone).plus(batch.maxA).gt(plan.qty) ||
      new D(batch.maxA).gt(plan.slice) || (opening && !new D(batch.beforeA).abs().eq(new D(job.startOwned ?? '0').plus(batch.beforeDone)))) return;
  const deltaA = aFirst ? remaining : hedged, deltaB = aFirst ? hedged : remaining;
  const expectedA = new D(batch.beforeA).abs().plus(opening ? deltaA : deltaA.neg());
  const expectedB = new D(batch.beforeB).abs().plus(opening ? deltaB : deltaB.neg());
  if (expectedA.lt(0) || expectedB.lt(0) || !expectedA.times(signedFactor(legA.side)).eq(ownedQtyFor(s, legA.symbol)) ||
      !expectedB.times(signedFactor(legB.side)).eq(ownedQtyFor(s, legB.symbol)) ||
      !new D(batch.beforeDone).plus(deltaA).eq(job.done)) return;

  // For notional pairs never invent a missing partial-fill ratio after restart.
  const target = pair.ratioMode === 'qty'
    ? (aFirst ? filled.times(pair.ratio) : filled.div(pair.ratio))
    : batch.target ? new D(batch.target) : filled.eq(firstMax) ? maxOther : null;
  return { opening, aFirst, lead, other, filled, remaining, hedged, maxOther, target };
}
