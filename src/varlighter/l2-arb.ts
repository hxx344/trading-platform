// 双边 L2 穿档动态算量与线性库存加价（docs/dexspread.md 第 68 节，对标 entropy-arb plan_arb / crossable_base）。
// 纯函数模块：按双边完整盘口逐档推进，剔除双边 taker 手续费、中线偏置与线性库存惩罚后算出可穿档最大数量、VWAP 与滑点参考限价。
import { floorTo, roundTo } from './plan.ts';
import type { Direction } from './strategy.ts';

export type L2BookSide = readonly (readonly [number, number])[];

export interface L2BookLevels {
  readonly bids: L2BookSide;
  readonly asks: L2BookSide;
  readonly at?: number;
  /** 交易所原始区块/撮合毫秒时间戳（可选，Hyperliquid l2Book 携带）。 */
  readonly src?: number | null;
  /** 扣除连接段已验证本机时钟偏置后的单帧到达延迟（毫秒，可选；未提供时由 at - src 计算）。 */
  readonly deliveryLagMs?: number | null;
  /** 该行情连接近 5 秒短窗实时源推送滞后（毫秒，可选）。 */
  readonly streamLagMs?: number | null;
}

export interface L2LegSpec {
  readonly symbol?: string;
  readonly market: {
    readonly sizeDecimals: number | null;
    readonly minBase: number;
    readonly minQuote: number;
  };
}

export interface L2PairSpec {
  readonly ratio: number;
  readonly a: L2LegSpec;
  readonly b: L2LegSpec;
}

export interface DepthWalkResult {
  readonly qty: number;
  readonly notional: number;
  readonly avgPx: number;
  readonly worstPx: number;
  readonly levelsUsed: number;
}

export interface L2PostSettlementUnwindContext {
  /** 当前持有的顺/逆资费仓位方向：a_rich = 空 A 多 B；a_cheap = 多 A 空 B。 */
  readonly heldDirection: Direction;
  readonly aFundingHourly?: number | null;
  readonly bFundingHourly?: number | null;
  /** 触发平仓原因：stop / stop_loss / margin_guardian / adl / manual / single_leg 按 L084 100% 豁免。 */
  readonly closeReason?: string | null;
  readonly stopLossHit?: boolean;
  readonly guardianTriggered?: boolean;
  readonly adlTriggered?: boolean;
  /** 整点后防踩踏冻结时长（毫秒，默认 240_000 = [00m00s, 04m00s] UTC）。 */
  readonly freezeWindowMs?: number;
}

export interface L2PostSettlementUnwindGuard {
  readonly blocked: boolean;
  readonly exemptedL084: boolean;
  readonly inWindow: boolean;
  readonly carryBpsPerHour: number;
  readonly recommendPassiveAlo: boolean;
  readonly reason: string | null;
}

export const L2_POST_SETTLEMENT_FREEZE_MS = 4 * 60_000;

const L2_L084_EXEMPT_REASONS = new Set([
  'stop',
  'stop_loss',
  'margin_guardian',
  'adl',
  'adl_sync',
  'manual',
  'single_leg',
]);

/**
 * 整点结算后 `[00m00s, 04m00s]` UTC 顺资费持仓主动 Taker 平仓（revert / rolling_unwind / cross_zero_flip）防踩踏守卫：
 * - 顺资费持仓（`carryBpsPerHour > 0`）刚在 `:00:00 UTC` 收取正资金费后，在 `[00m..04m]` 窗口内冻结主动 Taker 追平，建议改挂被动 `Alo` 减仓；
 * - L084 铁律：`stop`、`stop_loss`（`stopLossBps`）、`MarginGuardian`、`ADL` 同步只减与人工平仓 100% 无条件豁免！
 */
export function evaluatePostSettlementUnwindGuard(input: {
  readonly now: number | undefined;
  readonly heldDirection: Direction;
  readonly aFundingHourly?: number | null;
  readonly bFundingHourly?: number | null;
  readonly closeReason?: string | null;
  readonly stopLossHit?: boolean;
  readonly guardianTriggered?: boolean;
  readonly adlTriggered?: boolean;
  readonly freezeWindowMs?: number;
}): L2PostSettlementUnwindGuard {
  const freezeMs = typeof input.freezeWindowMs === 'number' && Number.isFinite(input.freezeWindowMs) && input.freezeWindowMs >= 0
    ? input.freezeWindowMs
    : L2_POST_SETTLEMENT_FREEZE_MS;
  const hasNow = typeof input.now === 'number' && Number.isFinite(input.now);
  const msInHour = hasNow ? ((input.now! % 3_600_000) + 3_600_000) % 3_600_000 : 1_800_000;
  const inWindow = hasNow && freezeMs > 0 && msInHour <= freezeMs;

  const aBps = typeof input.aFundingHourly === 'number' && Number.isFinite(input.aFundingHourly) ? input.aFundingHourly * 10_000 : 0;
  const bBps = typeof input.bFundingHourly === 'number' && Number.isFinite(input.bFundingHourly) ? input.bFundingHourly * 10_000 : 0;
  // a_rich = 卖 A 买 B -> 空 A 收 +aBps，多 B 付 +bBps；a_cheap = 买 A 卖 B -> 空 B 收 +bBps，多 A 付 +aBps。
  const carryBpsPerHour = input.heldDirection === 'a_rich' ? aBps - bBps : bBps - aBps;

  const exempted = Boolean(
    input.stopLossHit
    || input.guardianTriggered
    || input.adlTriggered
    || (input.closeReason && L2_L084_EXEMPT_REASONS.has(input.closeReason)),
  );
  if (exempted) {
    return {
      blocked: false,
      exemptedL084: true,
      inWindow,
      carryBpsPerHour,
      recommendPassiveAlo: false,
      reason: null,
    };
  }
  if (inWindow && carryBpsPerHour > 1e-9) {
    return {
      blocked: true,
      exemptedL084: false,
      inWindow: true,
      carryBpsPerHour,
      recommendPassiveAlo: true,
      reason: `整点结算后 [00m..04m] UTC 顺资费持仓（+${carryBpsPerHour.toFixed(2)} bps/h）冻结主动 Taker 平仓（建议改被动 Alo 减仓）`,
    };
  }
  return {
    blocked: false,
    exemptedL084: false,
    inWindow,
    carryBpsPerHour,
    recommendPassiveAlo: false,
    reason: null,
  };
}

export interface L2BandPlanInput {
  readonly pair: L2PairSpec;
  readonly direction: Direction;
  readonly aBook: L2BookLevels | null | undefined;
  readonly bBook: L2BookLevels | null | undefined;
  readonly aFeeBps: number;
  readonly bFeeBps: number;
  readonly midlineBps: number;
  readonly bandBps: number;
  readonly invAddBps: number;
  readonly takeFraction: number;
  readonly minOrderUsd: number;
  readonly maxOrderUsd: number;
  readonly headroomUsd?: number;
  readonly now?: number;
  readonly maxBookAgeMs?: number;
  /** 仅用于纯 reduceOnly 平清存量粉尘残仓：跳过 minOrderUsd/minBase/minQuote 拦截，仍强制校验盘口新鲜与穿档门槛。 */
  readonly allowDustBelowMin?: boolean;
  /** 可选平仓上下文：传入时自动执行整点后 [00m..04m] UTC 顺资费防踩踏冻结与 L084 紧急减险豁免校验。 */
  readonly unwindContext?: L2PostSettlementUnwindContext;
}

export interface L2BandPlan {
  readonly direction: Direction;
  readonly sideA: 'buy' | 'sell';
  readonly sideB: 'buy' | 'sell';
  readonly aQty: number;
  readonly bQty: number;
  readonly aAvgPx: number;
  readonly bAvgPx: number;
  readonly aWorstPx: number;
  readonly bWorstPx: number;
  readonly aNotionalUsd: number;
  readonly bNotionalUsd: number;
  readonly notionalUsd: number;
  readonly qMaxA: number;
  readonly reqBps: number;
  readonly invAddBps: number;
  readonly vwapNetEdgeBps: number;
  readonly marginalNetEdgeBps: number;
  readonly levelsUsedA: number;
  readonly levelsUsedB: number;
}

export type L2BandPlanResult =
  | { readonly ok: true; readonly plan: L2BandPlan }
  | { readonly ok: false; readonly reason: string; readonly postSettlementFrozen?: boolean; readonly recommendPassiveAlo?: boolean };

const QTY_EPS = 1e-12;
const CLOCK_SKEW_MS = 5_000;
/** 单腿推送到达延迟与实时流滞后硬上限（毫秒）：按帧到达时刻减源区块时刻判定，不误杀安静未变价盘口。 */
export const MAX_L2_SRC_LAG_MS = 1_500;
/** 双腿推送到达延迟最大允许偏斜（毫秒）：抵消本机恒定 NTP 时钟偏差后拦截单边连接积压拼出的假价差。 */
export const MAX_L2_LAG_SKEW_MS = 800;

function resolveBookDeliveryLagMs(book: Pick<L2BookLevels, 'at' | 'src' | 'deliveryLagMs'>): number | null {
  if (typeof book.deliveryLagMs === 'number' && Number.isFinite(book.deliveryLagMs)) return book.deliveryLagMs;
  if (typeof book.at === 'number' && Number.isFinite(book.at) && typeof book.src === 'number' && Number.isFinite(book.src) && book.src > 0) {
    return book.at - book.src;
  }
  return null;
}

/** 校验双边盘口帧到达延迟、实时流滞后与双腿到达偏斜；无 src 场所自动跳过。 */
export function inspectL2SourceLag(
  aBook: Pick<L2BookLevels, 'at' | 'src' | 'deliveryLagMs' | 'streamLagMs'>,
  bBook: Pick<L2BookLevels, 'at' | 'src' | 'deliveryLagMs' | 'streamLagMs'>,
  maxLagMs = MAX_L2_SRC_LAG_MS,
  maxSkewMs = MAX_L2_LAG_SKEW_MS,
): string | null {
  const lagA = resolveBookDeliveryLagMs(aBook);
  const lagB = resolveBookDeliveryLagMs(bBook);
  if (lagA !== null && lagA > maxLagMs) return `A 腿行情到达延迟过高（${Math.round(lagA)} ms > ${maxLagMs} ms）`;
  if (lagB !== null && lagB > maxLagMs) return `B 腿行情到达延迟过高（${Math.round(lagB)} ms > ${maxLagMs} ms）`;
  if (typeof aBook.streamLagMs === 'number' && Number.isFinite(aBook.streamLagMs) && aBook.streamLagMs > maxLagMs) {
    return `A 腿行情流实时积压（${Math.round(aBook.streamLagMs)} ms > ${maxLagMs} ms）`;
  }
  if (typeof bBook.streamLagMs === 'number' && Number.isFinite(bBook.streamLagMs) && bBook.streamLagMs > maxLagMs) {
    return `B 腿行情流实时积压（${Math.round(bBook.streamLagMs)} ms > ${maxLagMs} ms）`;
  }
  if (lagA !== null && lagB !== null && Math.abs(lagA - lagB) > maxSkewMs) {
    return `双腿行情到达偏斜过大（${Math.round(Math.abs(lagA - lagB))} ms > ${maxSkewMs} ms）`;
  }
  return null;
}

/** 与 direction 对齐的符号：买 A 卖 B（a_cheap）为 +1，卖 A 买 B（a_rich）为 -1。 */
export const directionInventorySign = (direction: Direction): 1 | -1 => direction === 'a_cheap' ? 1 : -1;

/** 判断该方向开/加仓是否增加同向净名义敞口（减仓或跨零返回 false）。 */
export const isAddingInventoryDirection = (netNotionalUsd: number, direction: Direction): boolean => {
  if (!Number.isFinite(netNotionalUsd) || Math.abs(netNotionalUsd) <= 1e-6) return true;
  return netNotionalUsd * directionInventorySign(direction) > 0;
};

/**
 * 连续净库存线性加价（bps）：
 * 仅当净仓位继续向同方向累加（isAdding=true）且利用率 u = |net| / max 超过 floorFrac 后，
 * 在 [floorFrac, 1] 上线性从 0 拉升至 scaleBps；减仓或跨零始终返回 0。
 */
export function computeInvAddBps(
  netNotionalUsd: number,
  maxPairNotionalUsd: number,
  isAdding: boolean,
  floorFrac = 0.25,
  scaleBps = 10,
): number {
  if (!isAdding) return 0;
  if (!Number.isFinite(scaleBps) || scaleBps <= 0) return 0;
  if (!Number.isFinite(maxPairNotionalUsd) || maxPairNotionalUsd <= 0) return scaleBps;
  const floor = Number.isFinite(floorFrac) ? Math.min(0.99, Math.max(0, floorFrac)) : 0.25;
  const absNet = Number.isFinite(netNotionalUsd) ? Math.abs(netNotionalUsd) : maxPairNotionalUsd;
  const u = Math.min(1, Math.max(0, absNet / maxPairNotionalUsd));
  if (u <= floor) return 0;
  return scaleBps * (u - floor) / (1 - floor);
}

/** 校验单侧盘口档位有效性与价格单调性（bids 降序、asks 升序）；无效时 fail-closed。 */
function validateSideLevels(levels: L2BookSide, descending: boolean): boolean {
  if (!levels.length) return false;
  let prev = descending ? Infinity : -Infinity;
  for (let i = 0; i < levels.length; i++) {
    const level = levels[i];
    if (!level) return false;
    const [px, sz] = level;
    if (!Number.isFinite(px) || !Number.isFinite(sz) || px <= 0 || sz <= 0) return false;
    if (descending ? px > prev : px < prev) return false;
    prev = px;
  }
  return true;
}

/** 沿单侧盘口推进累加直到吃满 targetQty；深度不足或档位无效返回 null。 */
export function walkDepthLevels(levels: L2BookSide, targetQty: number): DepthWalkResult | null {
  if (!Number.isFinite(targetQty) || targetQty <= 0 || !levels.length) return null;
  let rem = targetQty;
  let filled = 0;
  let notional = 0;
  let worstPx = 0;
  let levelsUsed = 0;
  for (let i = 0; i < levels.length; i++) {
    const [px, sz] = levels[i]!;
    if (!Number.isFinite(px) || !Number.isFinite(sz) || px <= 0 || sz <= 0) return null;
    const take = Math.min(rem, sz);
    notional += take * px;
    filled += take;
    rem -= take;
    worstPx = px;
    levelsUsed++;
    if (rem <= QTY_EPS) break;
  }
  if (rem > 1e-9 || filled <= 0) return null;
  return { qty: filled, notional, avgPx: notional / filled, worstPx, levelsUsed };
}

/** 按两条腿步长精度对齐数量；同乘数 1 时取较粗精度保证 1:1 相等，异乘数沿用 plan.ts 向下取整逻辑。 */
export function quantizePairQty(rawA: number, ratio: number, aDecimals: number | null, bDecimals: number | null): { aQty: number; bQty: number } {
  if (!(rawA > 0) || !Number.isFinite(rawA)) return { aQty: 0, bQty: 0 };
  if (ratio === 1 && aDecimals !== null && bDecimals !== null) {
    const stepDec = Math.min(aDecimals, bDecimals);
    const qty = floorTo(rawA, stepDec);
    return { aQty: qty, bQty: qty };
  }
  const aDec = aDecimals ?? 6;
  let aQty = floorTo(rawA, aDec);
  if (aQty <= 0) return { aQty: 0, bQty: 0 };
  if (bDecimals === null) return { aQty, bQty: aQty * ratio };
  const bQty = floorTo(aQty * ratio, bDecimals);
  if (bQty <= 0) return { aQty: 0, bQty: 0 };
  // 按 bQty / ratio 向上取整收窄 A 侧（与 plan.ts 对齐），防止非 1 比率配对残留 ~5% 裸 delta（L208）。
  const exactA = roundTo(bQty / ratio, aDec, true);
  if (exactA > 0 && exactA < aQty && floorTo(exactA * ratio, bDecimals) >= bQty) aQty = exactA;
  return { aQty, bQty };
}

/** 按双腿步长及持仓上界定量成对数量，确保 A/B 均不突破 maxA / maxB（cross_unwind 防 reduceOnly 拒单用）。 */
export function quantizeBoundedPairQty(
  rawA: number,
  ratio: number,
  aDecimals: number | null,
  bDecimals: number | null,
  maxA = Infinity,
  maxB = Infinity,
): { aQty: number; bQty: number } {
  let capA = Math.min(rawA, maxA);
  if (Number.isFinite(maxB) && ratio > 0) capA = Math.min(capA, maxB / ratio);
  const res = quantizePairQty(capA, ratio, aDecimals, bDecimals);
  if (res.aQty <= 0 || res.bQty <= 0) return res;
  if (res.aQty > maxA + QTY_EPS || res.bQty > maxB + QTY_EPS) {
    const stepA = aDecimals !== null ? 10 ** -aDecimals : capA * 1e-6;
    return quantizePairQty(Math.max(0, capA - stepA), ratio, aDecimals, bDecimals);
  }
  return res;
}

/**
 * 双边 L2 逐档联合穿档规划（fail-closed）：
 * - a_rich（卖 A 买 B）：要求 aBid * (1 - aFee) >= ratio * bAsk * (1 + bFee) * (1 + (midline + band + invAdd)/1e4)
 * - a_cheap（买 A 卖 B）：要求 ratio * bBid * (1 - bFee) >= aAsk * (1 + aFee) * (1 + (band + invAdd - midline)/1e4)
 * 返回经 takeFraction 缩放、名义 headroom 截断、双腿步长取整及 minBase/minQuote 校验后的完整下单方案。
 */
export function planL2BandArb(input: L2BandPlanInput): L2BandPlanResult {
  const { pair, direction, aBook, bBook, aFeeBps, bFeeBps, midlineBps, bandBps, invAddBps, takeFraction, minOrderUsd, maxOrderUsd, headroomUsd, now, maxBookAgeMs, allowDustBelowMin = false, unwindContext } = input;
  if (unwindContext) {
    const unwindGuard = evaluatePostSettlementUnwindGuard({
      now,
      heldDirection: unwindContext.heldDirection,
      aFundingHourly: unwindContext.aFundingHourly,
      bFundingHourly: unwindContext.bFundingHourly,
      closeReason: unwindContext.closeReason,
      stopLossHit: unwindContext.stopLossHit,
      guardianTriggered: unwindContext.guardianTriggered,
      adlTriggered: unwindContext.adlTriggered,
      freezeWindowMs: unwindContext.freezeWindowMs,
    });
    if (unwindGuard.blocked) {
      return {
        ok: false,
        reason: unwindGuard.reason ?? '整点结算后 [00m..04m] UTC 顺资费持仓冻结主动 Taker 平仓',
        postSettlementFrozen: true,
        recommendPassiveAlo: unwindGuard.recommendPassiveAlo,
      };
    }
  }
  const k = pair.ratio;
  if (!(k > 0) || !Number.isFinite(k)) return { ok: false, reason: '配对乘数无效' };
  if (!aBook || !bBook || !aBook.bids.length || !aBook.asks.length || !bBook.bids.length || !bBook.asks.length) {
    return { ok: false, reason: '缺少双边完整 L2 盘口' };
  }
  if (!validateSideLevels(aBook.bids, true) || !validateSideLevels(aBook.asks, false)
    || !validateSideLevels(bBook.bids, true) || !validateSideLevels(bBook.asks, false)) {
    return { ok: false, reason: 'L2 盘口档位无效或顺序异常' };
  }
  if (aBook.bids[0]![0] >= aBook.asks[0]![0] || bBook.bids[0]![0] >= bBook.asks[0]![0]) {
    return { ok: false, reason: 'L2 盘口一档倒挂' };
  }
  if (maxBookAgeMs !== undefined && now !== undefined) {
    if (!Number.isFinite(aBook.at) || !Number.isFinite(bBook.at)) return { ok: false, reason: 'L2 盘口缺少时间戳' };
    const ageA = now - aBook.at!, ageB = now - bBook.at!;
    if (ageA < -CLOCK_SKEW_MS || ageB < -CLOCK_SKEW_MS || ageA > maxBookAgeMs || ageB > maxBookAgeMs) {
      return { ok: false, reason: 'L2 盘口已过期' };
    }
  }
  const sourceLagReason = inspectL2SourceLag(aBook, bBook);
  if (sourceLagReason) return { ok: false, reason: sourceLagReason };
  if (!Number.isFinite(aFeeBps) || aFeeBps < 0 || aFeeBps >= 5000 || !Number.isFinite(bFeeBps) || bFeeBps < 0 || bFeeBps >= 5000) {
    return { ok: false, reason: '双边手续费参数无效' };
  }
  if (!Number.isFinite(midlineBps) || !Number.isFinite(bandBps) || bandBps <= 0 || !Number.isFinite(invAddBps) || invAddBps < 0) {
    return { ok: false, reason: '轨道阈值参数无效' };
  }
  if (!Number.isFinite(takeFraction) || takeFraction <= 0 || takeFraction > 1) {
    return { ok: false, reason: '穿档比例参数无效' };
  }
  if (!Number.isFinite(minOrderUsd) || minOrderUsd < 0 || !Number.isFinite(maxOrderUsd) || maxOrderUsd <= 0) {
    return { ok: false, reason: '下单名义限额无效' };
  }
  const effectiveMaxUsd = headroomUsd === undefined ? maxOrderUsd : Math.min(maxOrderUsd, headroomUsd);
  if (!Number.isFinite(effectiveMaxUsd) || effectiveMaxUsd <= 0 || (!allowDustBelowMin && effectiveMaxUsd < minOrderUsd)) {
    return { ok: false, reason: '剩余额度不足最小下单金额' };
  }

  const rich = direction === 'a_rich';
  const aSideBook = rich ? aBook.bids : aBook.asks;
  const bSideBook = rich ? bBook.asks : bBook.bids;
  const aFee = aFeeBps / 10_000;
  const bFee = bFeeBps / 10_000;
  // 相对平衡点 (1 + m) 归一化（model.ts 定义 a = (1 + m) * k * b），消除大基线下的 m²/(1+m) 凸性偏置。
  const eqMult = 1 + midlineBps / 10_000;
  if (!(eqMult > 0)) return { ok: false, reason: '中枢基准乘数非正' };
  const bandMult = 1 + (bandBps + invAddBps) / 10_000;
  if (!(bandMult > 0)) return { ok: false, reason: '等效门槛乘数非正' };
  const reqBps = rich ? (eqMult * bandMult - 1) * 10_000 : (bandMult / eqMult - 1) * 10_000;

  const isSliceCrossable = (aPx: number, bPx: number): boolean => rich
    ? aPx * (1 - aFee) >= (k * bPx) * (1 + bFee) * eqMult * bandMult
    : (k * bPx) * (1 - bFee) * eqMult >= aPx * (1 + aFee) * bandMult;

  const sliceNetEdgeBps = (aPx: number, bPx: number): number => rich
    ? ((aPx * (1 - aFee)) / ((k * bPx) * (1 + bFee) * eqMult) - 1) * 10_000
    : (((k * bPx) * (1 - bFee) * eqMult) / (aPx * (1 + aFee)) - 1) * 10_000;

  // Dual-pointer cursor across both L2 books to compute max crossable base qty (in A units).
  let i = 0;
  let j = 0;
  let aRem = aSideBook[0]![1];
  let bRemInA = bSideBook[0]![1] / k;
  let qMaxA = 0;
  let lastCrossedAPx = aSideBook[0]![0];
  let lastCrossedBPx = bSideBook[0]![0];
  while (i < aSideBook.length && j < bSideBook.length) {
    const aPx = aSideBook[i]![0];
    const bPx = bSideBook[j]![0];
    if (!isSliceCrossable(aPx, bPx)) break;
    const slice = Math.min(aRem, bRemInA);
    if (slice > QTY_EPS) {
      qMaxA += slice;
      lastCrossedAPx = aPx;
      lastCrossedBPx = bPx;
    }
    aRem -= slice;
    bRemInA -= slice;
    if (aRem <= QTY_EPS) {
      i++;
      if (i < aSideBook.length) aRem = aSideBook[i]![1];
    }
    if (bRemInA <= QTY_EPS) {
      j++;
      if (j < bSideBook.length) bRemInA = bSideBook[j]![1] / k;
    }
  }

  if (qMaxA <= QTY_EPS) return { ok: false, reason: '最优档价差未覆盖双边手续费与带惩罚轨道' };

  const aTopPx = aSideBook[0]![0];
  const bTopPxScaled = k * bSideBook[0]![0];
  const refUnitUsd = Math.max(aTopPx, bTopPxScaled);
  let rawTargetA = Math.min(qMaxA * takeFraction, effectiveMaxUsd / refUnitUsd);
  let { aQty, bQty } = quantizePairQty(rawTargetA, k, pair.a.market.sizeDecimals, pair.b.market.sizeDecimals);
  if (aQty <= 0 || bQty <= 0) return { ok: false, reason: '可穿档数量向下取整后为 0' };

  // Ensure rounding never exceeds max crossable depth on either leg.
  if (aQty > qMaxA + QTY_EPS || bQty / k > qMaxA + QTY_EPS) {
    rawTargetA = Math.min(rawTargetA, qMaxA * (1 - 1e-9));
    ({ aQty, bQty } = quantizePairQty(rawTargetA, k, pair.a.market.sizeDecimals, pair.b.market.sizeDecimals));
    if (aQty <= 0 || bQty <= 0) return { ok: false, reason: '对齐后数量超出可穿档深度' };
  }

  let aWalk = walkDepthLevels(aSideBook, aQty);
  let bWalk = walkDepthLevels(bSideBook, bQty);
  if (!aWalk || !bWalk) return { ok: false, reason: '目标数量超出当前可见盘口深度' };

  // If deep sweep causes notional to exceed effectiveMaxUsd, scale down once and re-quantize.
  const peakNotional = Math.max(aWalk.notional, bWalk.notional);
  if (peakNotional > effectiveMaxUsd * (1 + 1e-6)) {
    const shrunk = rawTargetA * (effectiveMaxUsd / peakNotional) * (1 - 1e-9);
    ({ aQty, bQty } = quantizePairQty(shrunk, k, pair.a.market.sizeDecimals, pair.b.market.sizeDecimals));
    if (aQty <= 0 || bQty <= 0) return { ok: false, reason: '限额裁剪后数量为 0' };
    aWalk = walkDepthLevels(aSideBook, aQty);
    bWalk = walkDepthLevels(bSideBook, bQty);
    if (!aWalk || !bWalk) return { ok: false, reason: '限额裁剪后盘口深度不足' };
  }

  if (!allowDustBelowMin) {
    if (pair.a.market.minBase > 0 && aQty < pair.a.market.minBase) return { ok: false, reason: '低于 A 腿最小下单数量' };
    if (pair.b.market.minBase > 0 && bQty < pair.b.market.minBase) return { ok: false, reason: '低于 B 腿最小下单数量' };
    const minNotionalA = Math.max(minOrderUsd, pair.a.market.minQuote);
    const minNotionalB = Math.max(minOrderUsd, pair.b.market.minQuote);
    if (aWalk.notional + 1e-9 < minNotionalA || bWalk.notional + 1e-9 < minNotionalB) {
      return { ok: false, reason: '低于最小下单金额' };
    }
  }

  return {
    ok: true,
    plan: {
      direction,
      sideA: rich ? 'sell' : 'buy',
      sideB: rich ? 'buy' : 'sell',
      aQty,
      bQty,
      aAvgPx: aWalk.avgPx,
      bAvgPx: bWalk.avgPx,
      aWorstPx: aWalk.worstPx,
      bWorstPx: bWalk.worstPx,
      aNotionalUsd: aWalk.notional,
      bNotionalUsd: bWalk.notional,
      notionalUsd: Math.max(aWalk.notional, bWalk.notional),
      qMaxA,
      reqBps,
      invAddBps,
      vwapNetEdgeBps: sliceNetEdgeBps(aWalk.avgPx, bWalk.avgPx),
      marginalNetEdgeBps: sliceNetEdgeBps(lastCrossedAPx, lastCrossedBPx),
      levelsUsedA: aWalk.levelsUsed,
      levelsUsedB: bWalk.levelsUsed,
    },
  };
}
