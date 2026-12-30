import { pepeOpeningIssue } from '../../../src/crossex/pepe.ts';
import type { BalanceStrategy, Job, LegacyVenue, PairConfig, Plan, ShortVenue, State,
} from '../../../src/crossex/types.ts';
import { isFokMode, isGenericLimitIoc, isJobFok, isMakerMode, LEGACY_VENUES } from '../../../src/crossex/types.ts';
import { accountPosFor, isLegacyExecution, isLegacyKoruPair, isTradingPair, ownedSymbolMap, residualInfoForPair,
  resolvePair, samePair } from '../../../src/crossex/pair.ts';
import Decimal from '../../../src/vendor/decimal.mjs';
import { ownershipError } from './crossex-ownership.ts';

export function canArchiveMissing(state: State, now: number) {
  const { job, account, absentAfter } = state;
  const pending = job?.pending;
  const fokPending = !!pending && isJobFok(job?.plan?.mode, pending);
  return job?.status === 'review' && !job.ioc && fokPending &&
    Number.isFinite(absentAfter) && absentAfter !== null &&
    !state.pendingId && !state.pendingPositive && !state.pendingConflict && state.pendingFill === '0' &&
    now >= absentAfter && now < absentAfter - 120000 + 86400000 &&
    !!account && !state.accountError && Number.isSafeInteger(account.at) &&
    account.at >= absentAfter && now >= account.at && now < account.at + 6000 && account.openOrders.length === 0 &&
    LEGACY_VENUES.every(v => new Decimal(account.positions[v]).isZero());
}

export type ConflictSlot = 'pending' | 'ioc';
export interface ResolveConflictTarget {
  slot: ConflictSlot;
  intent: NonNullable<Job['pending']>;
  orderId: string | null;
  uid: string;
  revision: number;
  expectedGate: string;
  expectedBinance: string;
  expectedOkx: string;
  positionVersion?: string;
}

export function allUnsettledConflicted(state: State): boolean {
  const job = state.job;
  if (!job || job.status !== 'review') return false;
  const hasPending = Boolean(job.pending), hasIoc = Boolean(job.ioc);
  if (!hasPending && !hasIoc) return false;
  return (!hasPending || state.pendingConflict) && (!hasIoc || Boolean(state.iocConflict));
}

export function conflictResolveBarrier(state: State, now: number, slot: ConflictSlot): string | null {
  const { job, account } = state;
  if (!job || job.status !== 'review') return '当前状态不能核实冲突委托';
  if (job.plan && !isLegacyExecution(job.plan)) return '当前执行模式冲突请使用通用对账或外部全平交接';
  const intent = job[slot];
  const hasConflict = slot === 'ioc' ? Boolean(state.iocConflict) : state.pendingConflict;
  if (!intent || !hasConflict) return '该委托无冲突标记';
  if (slot === 'ioc' && job.pending) return '请先核清 Gate 挂单，再结清对冲冲突';
  if (!Number.isSafeInteger(state.revision) || state.revision < 0) return '尚未核实账户和任务，请刷新';
  if (!account?.uid || state.accountError) return '等待有效的账户快照';
  if (!Number.isSafeInteger(account.at) || now < account.at || now >= account.at + 6000) return '账户现场已过期，请刷新';
  if (account.openOrders.length > 0) return 'KORU 仍有挂单，请先到 CrossEx 撤单后刷新';
  return null;
}

export function resolveConflictTarget(state: State, now: number, slot: ConflictSlot): ResolveConflictTarget | null {
  if (conflictResolveBarrier(state, now, slot)) return null;
  const job = state.job!, account = state.account!;
  const intent = job[slot]!;
  return {
    slot,
    intent,
    orderId: slot === 'ioc' ? (state.iocId ?? null) : state.pendingId,
    uid: account.uid,
    revision: state.revision,
    expectedGate: account.positions.GATE,
    expectedBinance: account.positions.BINANCE,
    expectedOkx: account.positions.OKX,
    ...(account.positionVersion !== undefined ? { positionVersion: account.positionVersion } : {}),
  };
}

export function resolveConflictTargets(state: State, now: number): ResolveConflictTarget[] {
  const out: ResolveConflictTarget[] = [];
  for (const slot of ['pending', 'ioc'] as const) {
    const target = resolveConflictTarget(state, now, slot);
    if (target) out.push(target);
  }
  return out;
}

export function canHandoffConflict(state: State, now: number, rebalance = false): boolean {
  const { account, job, unknownIocHandoffAfter } = state;
  const after = unknownIocHandoffAfter ?? state.conflictHandoffAfter;
  if (state.autoRecovering) return false;
  if (unknownIocHandoffAfter != null) {
    if (rebalance || !state.bindingVersion || state.conflictHandoffAfter != null || state.rebalance?.pending ||
        job?.status !== 'review' || !job.pending || job.ioc || !isGenericLimitIoc(job.pending) || isLegacyExecution(job.plan) ||
        state.pendingConflict || state.pendingId || state.pendingPositive || state.pendingFill !== '0' ||
        state.pendingLeverage || (account && !account.positionsBySymbol)) return false;
  } else if (rebalance) {
    const pending = state.rebalance?.pending;
    if (!pending?.conflict || !pending.clientOrderId || state.job?.status === 'running' || state.job?.pending || state.job?.ioc) return false;
  } else if (!allUnsettledConflicted(state) || state.rebalance?.pending ||
      (state.job?.pending && !state.job.pending.text) || (state.job?.ioc && !state.job.ioc.text)) return false;
  if (!Number.isSafeInteger(state.revision) || state.revision < 0) return false;
  if (after == null || !Number.isSafeInteger(after) || now < after) return false;
  // 共享仓位已外部平掉时分组读数可能不可得。绑定 UID 只用于显式申请交接，空仓由服务端重新双读。
  if (!account) return Boolean(state.configured && state.portfolio && state.conflictUid);
  if (!account?.uid || state.accountError) return false;
  if (!Number.isSafeInteger(account.at) || now < account.at || now >= account.at + 6000) return false;
  if (account.at < after) return false;
  if (account.openOrders.length > 0) return false;
  if (!LEGACY_VENUES.every(v => new Decimal(account.positions[v]).isZero())) return false;
  return Object.values(account.positionsBySymbol ?? {}).every(q => new Decimal(q).isZero());
}

export type ResidualSummary =
  | { kind: 'matched'; pairedQty: string; shortVenue: ShortVenue | null }
  | { kind: 'abnormal'; reason: string }
  | {
    kind: 'residual';
    pairedQty: string;
    residualQty: string;
    residualSide: 'long' | 'short';
    excessVenue: LegacyVenue;
    missingVenue: LegacyVenue;
    shortVenue: ShortVenue;
  };

export function residualSummary(positions: Record<LegacyVenue, string>, fallbackShort?: ShortVenue): ResidualSummary {
  const gate = new Decimal(positions.GATE);
  const bn = new Decimal(positions.BINANCE);
  const okx = new Decimal(positions.OKX);
  if (gate.lt(0) || bn.gt(0) || okx.gt(0)) {
    return { kind: 'abnormal', reason: '持仓方向异常，请到 CrossEx 人工核查' };
  }
  if (!bn.isZero() && !okx.isZero()) {
    return { kind: 'abnormal', reason: 'Binance 与 OKX 同时持有空仓，请到 CrossEx 人工核查' };
  }
  const shortVenue: ShortVenue | null = !bn.isZero() ? 'BINANCE' : !okx.isZero() ? 'OKX' : (fallbackShort ?? null);
  if (!shortVenue) {
    if (gate.isZero()) return { kind: 'matched', pairedQty: '0', shortVenue: null };
    return { kind: 'abnormal', reason: '缺少目标空腿场所，请先核对计划' };
  }
  const shortAbs = new Decimal(positions[shortVenue]).negated();
  const diff = gate.minus(shortAbs);
  if (diff.isZero()) {
    return { kind: 'matched', pairedQty: gate.toFixed(), shortVenue: gate.gt(0) ? shortVenue : null };
  }
  if (diff.gt(0)) {
    return {
      kind: 'residual',
      pairedQty: shortAbs.toFixed(),
      residualQty: diff.toFixed(),
      residualSide: 'long',
      excessVenue: 'GATE',
      missingVenue: shortVenue,
      shortVenue,
    };
  }
  return {
    kind: 'residual',
    pairedQty: gate.toFixed(),
    residualQty: diff.negated().toFixed(),
    residualSide: 'short',
    excessVenue: shortVenue,
    missingVenue: 'GATE',
    shortVenue,
  };
}

export function inferGateAvgPrice(job: Job): string | null {
  if (job.pendingHedge && new Decimal(job.pendingHedge.gateAvgPrice).gt(0)) {
    return job.pendingHedge.gateAvgPrice;
  }
  const wantSide = job.plan.action === 'open' ? 'BUY' : 'SELL';
  const wantReduce = job.plan.action === 'close';
  const gateOrder = (job.lastOrders ?? []).find(o =>
    o.venue === 'GATE' && o.side === wantSide && o.reduceOnly === wantReduce &&
    new Decimal(o.filled).gt(0) && o.average !== null && new Decimal(o.average).gt(0),
  );
  return gateOrder?.average ?? null;
}

export function resumeHedgeScope(state: State, now: number) {
  const { job, account } = state;
  if (!job || !isLegacyExecution(job.plan) || !['paused', 'review'].includes(job.status) || job.pending || job.ioc || job.stopRequested ||
      !account?.uid || state.accountError || !Number.isSafeInteger(state.revision) || state.revision < 0 ||
      !Number.isSafeInteger(account.at) || now < account.at || now >= account.at + 6000 ||
      account.openOrders.length) return null;
  for (const v of LEGACY_VENUES) {
    if (!new Decimal(account.positions[v]).eq(state.owned[v])) return null;
  }
  const res = residualSummary(state.owned, job.plan.short);
  const expectedSide = job.plan.action === 'open' ? 'long' : 'short';
  if (res.kind !== 'residual' || res.shortVenue !== job.plan.short || res.residualSide !== expectedSide) return null;
  const gateAvgPrice = inferGateAvgPrice(job);
  if (!gateAvgPrice) return null;
  if (job.plan.action === 'open') {
    if (state.pendingLeverage || account.openBlocked) return null;
    if (!new Decimal(account.leverage[job.plan.short]).eq(job.plan.shortLeverage)) return null;
    if (isFokMode(job.plan.mode) && new Decimal(job.done).plus(res.residualQty).lt(job.plan.qty) &&
        !new Decimal(account.leverage.GATE).eq(job.plan.gateLeverage)) return null;
  }
  return { uid: account.uid, residualQty: res.residualQty, revision: state.revision, gateAvgPrice, mode: job.plan.mode ?? 'fok' };
}

export function balanceBarrier(state: State, now: number, strategy: BalanceStrategy, fallbackShort?: ShortVenue, pair?: PairConfig): string | null {
  if (!state.configured) return '请先连接专用 CrossEx 账户';
  const { account, job } = state;
  if (!account || state.accountError) return '等待有效的账户快照';
  if (!Number.isSafeInteger(account.at) || now < account.at || now >= account.at + 6000) return '账户现场已过期，请刷新';
  if (!job) return '未找到对应任务记录，请刷新核对';
  if (state.balanceCloseReview) return '平仓原号冲突，请先核对原单及持仓并停止或交接';
  if (strategy === 'hedge' && (job.plan.exit || job.conditionalExit)) return '条件退出残腿仅允许只减，请核对原仓';
  const targetPair = pair ?? resolvePair(job.plan);
  const isLegacy = isLegacyKoruPair(targetPair);
  if (account.openOrders.length > 0) return isLegacy ? 'KORU 仍有挂单，请先核对' : '当前仍有挂单，请先核对';
  if (job.status === 'running') return '请先暂停或停止当前任务后再一键平衡';
  if (job.pending || job.ioc) return '存在未决委托，请先核对订单与持仓';
  if (state.rebalance?.pending) return '存在待核调仓委托，请先核对调仓';
  if (!isLegacy) {
    if (!isTradingPair(targetPair)) return '当前组合仅限查看，不支持一键平衡';
    if (targetPair.ratioMode !== 'qty') return '名义配比组合请使用调仓卡片对齐';
    const hasDividend = Boolean(job.plan.dividendMandate || state.portfolio?.pairs.some(row => samePair(row.pair, targetPair) && row.dividendOwned));
    if (hasDividend) return '除息持仓请走除息流程处理';
    if (strategy === 'hedge' && pepeOpeningIssue(targetPair)) return 'PEPE 组合当前仅支持只减平仓，暂不能补齐缺失腿';
    const ownedMap = ownedSymbolMap(state.owned, state.ownedBySymbol);
    for (const leg of [targetPair.legA, targetPair.legB]) {
      if (!new Decimal(accountPosFor(account, leg.symbol)).eq(ownedMap[leg.symbol] ?? '0')) {
        return '实仓与本模块持仓不符，请先核对';
      }
    }
    if (strategy === 'hedge' && state.pendingLeverage) return '杠杆变更结果待核对，暂不能补齐缺失腿';
    if (strategy === 'hedge' && account.openBlocked) return account.openBlocked;
    const res = residualInfoForPair(ownedMap, targetPair);
    if (res.kind === 'abnormal') return res.reason;
    if (res.kind === 'matched') return '两腿持仓已平衡，无需操作';
    return null;
  }
  for (const v of LEGACY_VENUES) {
    if (!new Decimal(account.positions[v]).eq(state.owned[v])) return '实仓与本模块持仓不符，请先核对';
  }
  if (strategy === 'hedge' && state.pendingLeverage) return '杠杆变更结果待核对，暂不能补齐缺失腿';
  if (strategy === 'hedge' && account.openBlocked) return account.openBlocked;
  const res = residualSummary(state.owned, job.plan.short ?? fallbackShort);
  if (res.kind === 'abnormal') return res.reason;
  if (res.kind === 'matched') return '两腿持仓已平衡，无需操作';
  return null;
}

export function resumeScope(state: State, now: number) {
  const { job, account } = state;
  if (!job || job.plan.exit || job.conditionalExit || job.status !== 'paused' || job.pending || job.ioc || !account?.uid || state.accountError ||
      !Number.isSafeInteger(state.revision) || state.revision < 0 ||
      !Number.isSafeInteger(account.at) || now < account.at || now >= account.at + 6000 ||
      account.openOrders.length) return null;
  if (job.plan.action === 'open') {
    if (state.pendingLeverage || account.openBlocked) return null;
    const base = new Decimal(job.startOwned ?? '0');
    const pair = resolvePair(job.plan);
    const legAQty = isLegacyExecution(job.plan)
      ? new Decimal(state.owned.GATE)
      : new Decimal(ownedSymbolMap(state.owned, state.ownedBySymbol)[pair.legA.symbol] ?? '0').abs();
    if (base.lt(0) || !legAQty.eq(base.plus(job.done))) return null;
  }
  const remaining = new Decimal(job.plan.qty).minus(job.done);
  if (!remaining.gt(0) || ownershipError(state, { ...job.plan, qty: remaining.toFixed() })) return null;
  return { uid: account.uid, remaining: remaining.toFixed(), revision: state.revision, ...confirmMode(job.plan) };
}

// Preserve the original request and receipt shape for FOK, including plans from earlier versions.
export function confirmMode(plan: Pick<Plan, 'mode' | 'makerLeg' | 'hedgeOrderType'>): {
  mode?: 'maker' | 'rpi';
  makerLeg?: 'B';
  hedgeOrderType?: 'market';
} {
  if (isFokMode(plan.mode)) return {};
  if (!isMakerMode(plan.mode)) throw new Error('委托模式无效，请重新核对');
  return {
    mode: plan.mode,
    ...(plan.makerLeg === 'B' ? { makerLeg: 'B' as const } : {}),
    ...(plan.hedgeOrderType === 'market' ? { hedgeOrderType: 'market' as const } : {}),
  };
}
