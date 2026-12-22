// OKX 原生 3× EWY Maker + 1× KORU Taker 精确十进制计算与指标引擎（L100、L208）。
// 严禁使用 IEEE 754 浮点计算委托价格与张数，全部步长/取整/滑点限价均基于 src/decimal.ts 的 bigint 定点运算。
import {
  DecimalError,
  cmp,
  decimal,
  floorToStep as decimalFloorToStep,
  fromUnits,
  isZero,
  units,
} from '../../decimal.ts';
import { computeNyCutoffUtcMs, nyseMarketCloseInfo } from '../calendar.ts';
import {
  OKX_EWY_INST_ID,
  OKX_EWY_TIER2_CROSSOVER_SHARES,
  OKX_KORU_EX_DATE,
  OKX_KORU_INST_ID,
  OKX_KORU_VERIFIED_SPECS,
  type OkxKoruAccountPositionRecord,
  type OkxKoruAccountSource,
  type OkxKoruConfig,
  type OkxKoruLegQuote,
  type OkxKoruMetrics,
  type OkxKoruNyCloseInfo,
  type OkxKoruPosition,
  type OkxKoruPositionStatus,
  type OkxKoruRebalanceAdvice,
  type OkxKoruTierStatus,
  type OkxPosMode,
} from './types.ts';

const SCALE = 10n ** 18n;
const TEN_THOUSAND_SCALED = 10_000n * SCALE;
const TIER2_CROSSOVER_UNITS = BigInt(OKX_EWY_TIER2_CROSSOVER_SHARES) * SCALE;
const MAX_FUTURE_SKEW_MS = 5_000;

const round2 = (v: number): number => Math.round(v * 100) / 100;
const round4 = (v: number): number => Math.round(v * 10_000) / 10_000;
const round6 = (v: number): number => Math.round(v * 1_000_000) / 1_000_000;
const normalizeZero = (v: number): number => (v === 0 ? 0 : v);

/** 不高于非负十进制 value 的最大 step 整数倍（精确 bigint 定点）。 */
export function floorToStep(value: string, step: string): string {
  return decimalFloorToStep(value, step);
}

/** 价格向下取整到 tick 整数倍。 */
export function floorToTick(value: string, tick: string): string {
  return decimalFloorToStep(value, tick);
}

/** 价格向上取整到 tick 整数倍（精确 bigint 定点）。 */
export function ceilToTick(value: string, tick: string): string {
  const scaled = units(value);
  const unit = units(tick);
  if (unit <= 0n || scaled < 0n) {
    throw new DecimalError('价格向上取整只接受正步长和非负数值');
  }
  if (scaled === 0n) return '0';
  const steps = (scaled + unit - 1n) / unit;
  return fromUnits(steps * unit);
}

/** 将正十进制数值按精确分子/分母向下取整到 step 整数倍：floor_step(numerator / denominator)。 */
export function divFloorToStep(numerator: string, denominator: string, step: string): string {
  const num = units(numerator);
  const den = units(denominator);
  const unit = units(step);
  if (num < 0n || den <= 0n || unit <= 0n) {
    throw new DecimalError('精确商步长取整参数无效');
  }
  if (num === 0n) return '0';
  // (num / SCALE) / (den / SCALE) / (unit / SCALE) = (num * SCALE) / (den * unit)
  const steps = (num * SCALE) / (den * unit);
  return fromUnits(steps * unit);
}

/**
 * 按双腿新鲜指数价精确换算 KORU 1× 对冲张数：
 * floor_lotSz(ΔQ_EWY × P_idx_EWY / (3 × P_idx_KORU))
 * 全程 bigint 精确消元，无中间截断与 IEEE 754 误差。
 */
export function computeKoruHedgeQty(
  ewyDeltaQty: string,
  ewyIndexPx: string,
  koruIndexPx: string,
  lotSz: string = OKX_KORU_VERIFIED_SPECS[OKX_KORU_INST_ID].lotSz,
): string {
  const q = units(ewyDeltaQty);
  const pe = units(ewyIndexPx);
  const pk = units(koruIndexPx);
  const step = units(lotSz);
  if (q < 0n) throw new DecimalError('EWY 成交数量不能为负');
  if (pe <= 0n || pk <= 0n) throw new DecimalError('双腿指数价必须为正');
  if (step <= 0n) throw new DecimalError('数量步长必须为正');
  if (q === 0n) return '0';
  // (q * pe) / (3 * pk * step) 的 SCALE^2 精确抵消
  const steps = (q * pe) / (3n * pk * step);
  return fromUnits(steps * step);
}

/**
 * 计算带滑点保护的限价 IOC 价格：
 * - sell：向下取整 floorToTick(refPx × (1 - slippageBp / 10000))
 * - buy ：向上取整 ceilToTick(refPx × (1 + slippageBp / 10000))
 */
export function computeIocLimitPx(
  side: 'buy' | 'sell',
  refPx: string,
  slippageBp: number,
  tickSz: string,
): string {
  if (!Number.isFinite(slippageBp) || slippageBp < 0 || slippageBp >= 10_000) {
    throw new DecimalError('滑点基点须在 [0, 10000) 之间');
  }
  const ref = units(refPx);
  const tick = units(tickSz);
  if (ref <= 0n || tick <= 0n) {
    throw new DecimalError('参考价格与价格步长必须为正');
  }
  const bpStr = Number.isInteger(slippageBp) ? String(slippageBp) : slippageBp.toFixed(6);
  const bpUnits = units(bpStr);
  const factor = side === 'sell'
    ? TEN_THOUSAND_SCALED - bpUnits
    : TEN_THOUSAND_SCALED + bpUnits;
  const num = ref * factor;
  const den = tick * TEN_THOUSAND_SCALED;
  let steps = side === 'sell'
    ? num / den
    : (num + den - 1n) / den;
  if (steps <= 0n) steps = 1n;
  return fromUnits(steps * tick);
}

/** 计算给定数字的规范十进制字符串（供配置名义额等数值边界转换为精确字符串）。 */
export function numberToDecimal(value: number, maxDecimals = 8): string {
  if (!Number.isFinite(value)) throw new DecimalError('数值无效');
  if (value === 0) return '0';
  return decimal(value.toFixed(maxDecimals), 'any');
}

export interface MarketFreshnessResult {
  fresh: boolean;
  bookFresh: boolean;
  indexFresh: boolean;
  staleReason: string | null;
}

function isPositivePrice(value: string | null | undefined): value is string {
  if (typeof value !== 'string' || !value) return false;
  try {
    return cmp(value, '0') > 0;
  } catch {
    return false;
  }
}

function isFreshTimestamp(ts: number | null, maxAgeMs: number, now: number): boolean {
  if (ts === null || !Number.isFinite(ts) || ts <= 0) return false;
  const age = now - ts;
  return Number.isFinite(age) && age >= -MAX_FUTURE_SKEW_MS && age <= maxAgeMs;
}

/**
 * L100 双腿盘口与指数价新鲜度及双腿时间差（maxPairSkewMs）校验：
 * - 任一腿盘口缺失、报错、过期或双腿盘口时间差超限 -> bookFresh = false；
 * - 任一腿缺少新鲜指数价或双腿指数价时间差超限 -> indexFresh = false；
 * - fresh = bookFresh && indexFresh。
 */
export function evaluateMarketFreshness(
  ewy: OkxKoruLegQuote,
  koru: OkxKoruLegQuote,
  config: Pick<OkxKoruConfig, 'maxQuoteAgeMs' | 'maxPairSkewMs'>,
  now: number,
): MarketFreshnessResult {
  const reasons: string[] = [];

  let bookFresh = true;
  if (ewy.error) {
    bookFresh = false;
    reasons.push(`EWY 行情异常：${ewy.error}`);
  }
  if (koru.error) {
    bookFresh = false;
    reasons.push(`KORU 行情异常：${koru.error}`);
  }
  if (!isPositivePrice(ewy.bestBid) || !isPositivePrice(ewy.bestAsk) || !isFreshTimestamp(ewy.effectiveBookAt, config.maxQuoteAgeMs, now)) {
    bookFresh = false;
    if (!ewy.error) reasons.push('EWY 盘口缺失或已过期');
  }
  if (!isPositivePrice(koru.bestBid) || !isPositivePrice(koru.bestAsk) || !isFreshTimestamp(koru.effectiveBookAt, config.maxQuoteAgeMs, now)) {
    bookFresh = false;
    if (!koru.error) reasons.push('KORU 盘口缺失或已过期');
  }
  if (
    bookFresh
    && ewy.effectiveBookAt !== null
    && koru.effectiveBookAt !== null
    && Math.abs(ewy.effectiveBookAt - koru.effectiveBookAt) > config.maxPairSkewMs
  ) {
    bookFresh = false;
    reasons.push(`双腿盘口时间差 ${Math.abs(ewy.effectiveBookAt - koru.effectiveBookAt)} ms 超过上限 ${config.maxPairSkewMs} ms`);
  }

  let indexFresh = true;
  if (!isPositivePrice(ewy.indexPrice) || !isFreshTimestamp(ewy.effectiveIndexAt, config.maxQuoteAgeMs, now)) {
    indexFresh = false;
    reasons.push('EWY 指数价缺失或已过期');
  }
  if (!isPositivePrice(koru.indexPrice) || !isFreshTimestamp(koru.effectiveIndexAt, config.maxQuoteAgeMs, now)) {
    indexFresh = false;
    reasons.push('KORU 指数价缺失或已过期');
  }
  if (
    indexFresh
    && ewy.effectiveIndexAt !== null
    && koru.effectiveIndexAt !== null
    && Math.abs(ewy.effectiveIndexAt - koru.effectiveIndexAt) > config.maxPairSkewMs
  ) {
    indexFresh = false;
    reasons.push(`双腿指数价时间差 ${Math.abs(ewy.effectiveIndexAt - koru.effectiveIndexAt)} ms 超过上限 ${config.maxPairSkewMs} ms`);
  }

  const fresh = bookFresh && indexFresh;
  return {
    fresh,
    bookFresh,
    indexFresh,
    staleReason: fresh ? null : reasons.join('；'),
  };
}

export interface ComputeOkxKoruMetricsParams {
  config: OkxKoruConfig;
  ewy: OkxKoruLegQuote;
  koru: OkxKoruLegQuote;
  position: OkxKoruPosition | null;
  now: number;
}

/** 计算费率往返成本、进场贴水、日化净资金费、切价门控、美股收盘窗口与 EWY 单腿调仓建议。 */
export function computeOkxKoruMetrics(params: ComputeOkxKoruMetricsParams): OkxKoruMetrics {
  const { config, ewy, koru, position, now } = params;

  const roundTripFeeKoruBp = round4(2 * (3 * config.makerFeeBp + config.takerFeeBp));
  const roundTripFeeTotalBp = round4(2 * (0.75 * config.makerFeeBp + 0.25 * config.takerFeeBp));

  const koruIdxNum = isPositivePrice(koru.indexPrice) ? Number(koru.indexPrice) : null;
  const koruBidNum = isPositivePrice(koru.bestBid) ? Number(koru.bestBid) : null;
  const ewyIdxNum = isPositivePrice(ewy.indexPrice) ? Number(ewy.indexPrice) : null;
  const ewyBidNum = isPositivePrice(ewy.bestBid) ? Number(ewy.bestBid) : null;

  // KORU 进场贴水：永续卖价（买一）低于指数为正值
  const koruEntryBasisBp = koruIdxNum !== null && koruBidNum !== null
    ? round2(((koruIdxNum - koruBidNum) / koruIdxNum) * 10_000)
    : null;
  // EWY 买一相对指数偏移：买一高于指数为正值
  const ewyEntryBasisBp = ewyIdxNum !== null && ewyBidNum !== null
    ? round2(((ewyBidNum - ewyIdxNum) / ewyIdxNum) * 10_000)
    : null;
  const netEntryBasisKoruBp = koruEntryBasisBp !== null && ewyEntryBasisBp !== null
    ? round2(koruEntryBasisBp + 3 * ewyEntryBasisBp)
    : null;

  // 资金费：空头 KORU 正=付、负=收；多头 EWY 正=付、负=收
  const koruPeriodFundingBp = koru.fundingRate !== null && Number.isFinite(koru.fundingRate)
    ? round2(-koru.fundingRate * 10_000)
    : null;
  const ewyPeriodFundingBp = ewy.fundingRate !== null && Number.isFinite(ewy.fundingRate)
    ? round2(ewy.fundingRate * 10_000)
    : null;
  const koruInterval = koru.fundingIntervalHours !== null && koru.fundingIntervalHours > 0
    ? koru.fundingIntervalHours
    : (OKX_KORU_VERIFIED_SPECS[OKX_KORU_INST_ID].fundingIntervalHours ?? 8);
  const ewyInterval = ewy.fundingIntervalHours !== null && ewy.fundingIntervalHours > 0
    ? ewy.fundingIntervalHours
    : 8;
  const dailyNetFundingKoruBp = koruPeriodFundingBp !== null && ewyPeriodFundingBp !== null
    ? round2(koruPeriodFundingBp * (24 / koruInterval) + 3 * ewyPeriodFundingBp * (24 / ewyInterval))
    : null;

  const cutoffUtcMs = computeNyCutoffUtcMs(OKX_KORU_EX_DATE);
  const msToCutoff = cutoffUtcMs - now;
  const pastCutoff = now >= cutoffUtcMs;

  const closeInfo = nyseMarketCloseInfo(now);
  const inRebalanceWindow = closeInfo.isTradingDay
    && closeInfo.closeUtcMs !== null
    && now >= closeInfo.closeUtcMs - config.rebalanceWindowStartBeforeCloseMin * 60_000
    && now <= closeInfo.closeUtcMs - config.rebalanceWindowEndBeforeCloseMin * 60_000;
  const minutesToClose = closeInfo.isTradingDay && closeInfo.closeUtcMs !== null
    ? round2((closeInfo.closeUtcMs - now) / 60_000)
    : null;
  const nyClose: OkxKoruNyCloseInfo = {
    nyDate: closeInfo.nyDate,
    isTradingDay: closeInfo.isTradingDay,
    isEarlyClose: closeInfo.isEarlyClose,
    closeUtcMs: closeInfo.closeUtcMs,
    nextCloseUtcMs: closeInfo.nextCloseUtcMs,
    inRebalanceWindow,
    minutesToClose,
  };

  const freshness = evaluateMarketFreshness(ewy, koru, config, now);
  const rebalanceAdvice = computeRebalanceAdvice({
    config,
    ewy,
    koru,
    position,
    indexFresh: freshness.indexFresh,
    pastCutoff,
  });

  return {
    roundTripFeeKoruBp,
    roundTripFeeTotalBp,
    koruEntryBasisBp,
    ewyEntryBasisBp,
    netEntryBasisKoruBp,
    koruPeriodFundingBp,
    ewyPeriodFundingBp,
    dailyNetFundingKoruBp,
    cutoffUtcMs,
    msToCutoff,
    pastCutoff,
    nyClose,
    rebalanceAdvice,
  };
}

export interface ComputeRebalanceAdviceParams {
  config: OkxKoruConfig;
  ewy: OkxKoruLegQuote;
  koru: OkxKoruLegQuote;
  position: OkxKoruPosition | null;
  indexFresh: boolean;
  pastCutoff: boolean;
}

export function computeRebalanceAdvice(input: ComputeRebalanceAdviceParams): OkxKoruRebalanceAdvice {
  const { config, ewy, koru, position, indexFresh, pastCutoff } = input;
  if (!position || position.status === 'flat' || isZero(position.koruQty)) {
    return {
      action: 'no_position',
      targetEwyIndexNotionalUsd: null,
      currentEwyIndexNotionalUsd: null,
      deltaEwyUsd: null,
      deltaEwyShares: null,
      driftPct: null,
      reason: '当前无活跃 KORU 空头持仓',
    };
  }
  if (!indexFresh || !isPositivePrice(ewy.indexPrice) || !isPositivePrice(koru.indexPrice)) {
    return {
      action: pastCutoff ? 'past_cutoff' : 'index_unavailable',
      targetEwyIndexNotionalUsd: null,
      currentEwyIndexNotionalUsd: null,
      deltaEwyUsd: null,
      deltaEwyShares: null,
      driftPct: null,
      reason: pastCutoff
        ? '已过 2026-12-29 09:00 UTC+8 切价时刻，且双腿新鲜指数价不可用'
        : '双腿新鲜指数价不可用，拒绝回退 mid/markPrice 计算调仓',
    };
  }

  const koruQtyU = units(position.koruQty);
  const ewyQtyU = units(position.ewyQty);
  const koruIdxU = units(koru.indexPrice);
  const ewyIdxU = units(ewy.indexPrice);
  const ewyLotSz = ewy.spec?.lotSz ?? OKX_KORU_VERIFIED_SPECS[OKX_EWY_INST_ID].lotSz;
  const lotU = units(ewyLotSz);

  // target = 3 × Q_KORU × P_idx,KORU; current = Q_EWY × P_idx,EWY
  const targetScaled = (3n * koruQtyU * koruIdxU) / SCALE;
  const currentScaled = (ewyQtyU * ewyIdxU) / SCALE;
  const deltaScaled = targetScaled - currentScaled;

  const targetNum = Number(fromUnits(targetScaled));
  const currentNum = Number(fromUnits(currentScaled));
  const deltaUsdNum = Number(fromUnits(deltaScaled));
  const driftPctNum = targetNum > 0 ? (deltaUsdNum / targetNum) * 100 : 0;

  // 精确步长折算待调股数：floor_lotSz(|deltaScaled| / ewyIdxU)
  const absDeltaScaled = deltaScaled < 0n ? -deltaScaled : deltaScaled;
  const absShareSteps = (absDeltaScaled * SCALE) / (ewyIdxU * lotU);
  const absSharesStr = fromUnits(absShareSteps * lotU);
  const deltaEwyShares = absShareSteps === 0n
    ? '0'
    : deltaScaled < 0n
      ? `-${absSharesStr}`
      : absSharesStr;

  const needRebalance =
    (Math.abs(deltaUsdNum) >= config.rebalanceMinDeltaUsd && Math.abs(driftPctNum) >= config.rebalanceMinDriftPct)
    || Math.abs(deltaUsdNum) >= config.rebalanceForceDeltaUsd;

  if (pastCutoff) {
    if (needRebalance && deltaScaled < 0n && absShareSteps > 0n) {
      return {
        action: 'reduce_long_ewy',
        targetEwyIndexNotionalUsd: round2(targetNum),
        currentEwyIndexNotionalUsd: round2(currentNum),
        deltaEwyUsd: round2(deltaUsdNum),
        deltaEwyShares,
        driftPct: round2(driftPctNum),
        reason: '已过 2026-12-29 09:00 UTC+8 切价时刻，L084 仅放行只减多头调仓（建议直接全平退出）',
      };
    }
    return {
      action: 'past_cutoff',
      targetEwyIndexNotionalUsd: round2(targetNum),
      currentEwyIndexNotionalUsd: round2(currentNum),
      deltaEwyUsd: round2(deltaUsdNum),
      deltaEwyShares,
      driftPct: round2(driftPctNum),
      reason: '已过 2026-12-29 09:00 UTC+8 除息切价时刻，停止加多调仓，请直接执行只减平仓',
    };
  }

  if (!needRebalance || absShareSteps === 0n) {
    return {
      action: 'hold',
      targetEwyIndexNotionalUsd: round2(targetNum),
      currentEwyIndexNotionalUsd: round2(currentNum),
      deltaEwyUsd: round2(deltaUsdNum),
      deltaEwyShares,
      driftPct: round2(driftPctNum),
      reason: `当前 3:1 指数敞口偏离 ${round2(driftPctNum)}%（${round2(deltaUsdNum)} USD），在死区阈值内暂不调仓`,
    };
  }

  if (deltaScaled > 0n) {
    return {
      action: 'add_long_ewy',
      targetEwyIndexNotionalUsd: round2(targetNum),
      currentEwyIndexNotionalUsd: round2(currentNum),
      deltaEwyUsd: round2(deltaUsdNum),
      deltaEwyShares,
      driftPct: round2(driftPctNum),
      reason: `3×KORU 指数敞口高于 EWY 多头 ${round2(deltaUsdNum)} USD（+${round2(driftPctNum)}%），建议补多 ${absSharesStr} 股 EWY`,
    };
  }

  return {
    action: 'reduce_long_ewy',
    targetEwyIndexNotionalUsd: round2(targetNum),
    currentEwyIndexNotionalUsd: round2(currentNum),
    deltaEwyUsd: round2(deltaUsdNum),
    deltaEwyShares,
    driftPct: round2(driftPctNum),
    reason: `EWY 多头敞口高于 3×KORU 指数目标 ${round2(Math.abs(deltaUsdNum))} USD（${round2(driftPctNum)}%），建议只减卖出 ${absSharesStr} 股 EWY`,
  };
}

/**
 * 判定单账户 EWY 持仓所处 OKX 杠杆档位状态（精确 bigint 定点比较）：
 * - > 950 股 -> 'crossed_20x'（掉入 20× 档）
 * - <= 950 股且 > effectiveMaxEwyShares -> 'buffer_zone'（40× 缓冲带）
 * - 其余 -> 'sweet_40x'（40× 甜点档内）
 */
export function classifyEwyTierStatus(
  ewyShares: string,
  effectiveMaxEwyShares: number,
): OkxKoruTierStatus {
  if (!Number.isFinite(effectiveMaxEwyShares) || effectiveMaxEwyShares < 0) {
    throw new DecimalError('有效 EWY 股数硬帽必须为非负有限数值');
  }
  const qtyU = units(ewyShares);
  if (qtyU > TIER2_CROSSOVER_UNITS) return 'crossed_20x';
  const capU = units(numberToDecimal(effectiveMaxEwyShares));
  if (qtyU > capU) return 'buffer_zone';
  return 'sweet_40x';
}

/**
 * 计算单账户剩余可用股数硬帽：max(0, floorToStep(maxShares - currentQty - inflightQty, lotSz))。
 * 全程 bigint 定点运算，无 IEEE 754 精度漂移。
 */
export function computeRemainingShareCap(
  currentQty: string,
  inflightQty: string,
  maxShares: number,
  lotSz: string = OKX_KORU_VERIFIED_SPECS[OKX_EWY_INST_ID].lotSz,
): string {
  if (!Number.isFinite(maxShares) || maxShares < 0) {
    throw new DecimalError('股数硬帽必须为非负有限数值');
  }
  const currentU = units(currentQty);
  const inflightU = units(inflightQty);
  const stepU = units(lotSz);
  if (currentU < 0n || inflightU < 0n) {
    throw new DecimalError('当前持仓与在途数量不能为负');
  }
  if (stepU <= 0n) {
    throw new DecimalError('数量步长必须为正');
  }
  const maxU = units(numberToDecimal(maxShares));
  const remU = maxU - currentU - inflightU;
  if (remU <= 0n) return '0';
  return fromUnits(remU - (remU % stepU));
}

/**
 * 反算不超 KORU 剩余硬帽的最大 EWY 股数：
 * floor_ewyLotSz(3 × remainingKoruCap × koruIndexPx / ewyIndexPx)
 * 纯 bigint 精确消元，无中间截断与浮点误差。
 */
export function computeMaxEwySharesForKoruCap(
  remainingKoruCap: string,
  ewyIndexPx: string,
  koruIndexPx: string,
  ewyLotSz: string = OKX_KORU_VERIFIED_SPECS[OKX_EWY_INST_ID].lotSz,
): string {
  const rk = units(remainingKoruCap);
  const pe = units(ewyIndexPx);
  const pk = units(koruIndexPx);
  const step = units(ewyLotSz);
  if (rk < 0n) throw new DecimalError('KORU 剩余硬帽不能为负');
  if (pe <= 0n || pk <= 0n) throw new DecimalError('双腿指数价必须为正');
  if (step <= 0n) throw new DecimalError('数量步长必须为正');
  if (rk === 0n) return '0';
  // (3 * rk * pk) / (pe * step) 的 SCALE^2 精确抵消
  const steps = (3n * rk * pk) / (pe * step);
  return fromUnits(steps * step);
}

/**
 * 计算单账户维持保证金缓冲率（%）：equity > 0 && mm >= 0 -> round2(((equity - mm) / equity) * 100)，
 * 缺失、非法或非正权益返回 null。
 */
export function computeMarginBufferPct(
  equityUsd: string | null | undefined,
  mmUsd: string | null | undefined,
): number | null {
  if (typeof equityUsd !== 'string' || typeof mmUsd !== 'string') return null;
  const eqTrim = equityUsd.trim();
  const mmTrim = mmUsd.trim();
  if (!eqTrim || !mmTrim) return null;
  const eq = Number(eqTrim);
  const mm = Number(mmTrim);
  if (!Number.isFinite(eq) || !Number.isFinite(mm) || eq <= 0 || mm < 0) return null;
  return normalizeZero(round2(((eq - mm) / eq) * 100));
}

/**
 * 将多账户分账本精确汇总为池级镜像 OkxKoruPosition：
 * - 精确 bigint 累加 ewyQty/koruQty 及加权均价 ewyAvgPx/koruAvgPx；
 * - 累计 initialEwyNotionalUsd/realizedPnlUsd/feesUsd；
 * - 状态优先级：attention > open > flat；
 * - 单活跃号保留原 bindingUid/accountSource/posMode，多活跃号 bindingUid=null 并合并 attentionReason。
 */
export function aggregatePositions(
  records: readonly OkxKoruAccountPositionRecord[],
  nowMs?: number,
): OkxKoruPosition {
  if (records.length === 0) {
    return {
      status: 'flat',
      revision: 0,
      bindingUid: null,
      accountSource: null,
      posMode: null,
      ewyQty: '0',
      ewyAvgPx: null,
      koruQty: '0',
      koruAvgPx: null,
      initialEwyNotionalUsd: 0,
      realizedPnlUsd: 0,
      feesUsd: 0,
      attentionReason: null,
      openedAt: null,
      closedAt: null,
      updatedAt: nowMs ?? Date.now(),
    };
  }

  let totalEwyQtyU = 0n;
  let ewyWeightedNotional = 0n;
  let ewyWeightedQty = 0n;

  let totalKoruQtyU = 0n;
  let koruWeightedNotional = 0n;
  let koruWeightedQty = 0n;

  let totalInitialEwyNotionalUsd = 0;
  let totalRealizedPnlUsd = 0;
  let totalFeesUsd = 0;
  let totalRevision = 0;

  let maxUpdatedAt: number | null = null;
  let allMinOpenedAt: number | null = null;
  let allMaxClosedAt: number | null = null;

  const activeRecords: OkxKoruAccountPositionRecord[] = [];
  const attentionRecords: OkxKoruAccountPositionRecord[] = [];

  for (const rec of records) {
    const pos = rec.position;
    const eq = units(pos.ewyQty);
    const kq = units(pos.koruQty);

    if (eq > 0n) {
      totalEwyQtyU += eq;
      if (isPositivePrice(pos.ewyAvgPx)) {
        ewyWeightedNotional += eq * units(pos.ewyAvgPx);
        ewyWeightedQty += eq;
      }
    }

    if (kq > 0n) {
      totalKoruQtyU += kq;
      if (isPositivePrice(pos.koruAvgPx)) {
        koruWeightedNotional += kq * units(pos.koruAvgPx);
        koruWeightedQty += kq;
      }
    }

    if (Number.isFinite(pos.initialEwyNotionalUsd)) {
      totalInitialEwyNotionalUsd += pos.initialEwyNotionalUsd;
    }
    if (Number.isFinite(pos.realizedPnlUsd)) {
      totalRealizedPnlUsd += pos.realizedPnlUsd;
    }
    if (Number.isFinite(pos.feesUsd)) {
      totalFeesUsd += pos.feesUsd;
    }
    if (Number.isSafeInteger(pos.revision) && pos.revision > 0) {
      totalRevision += pos.revision;
    }

    const recUpdatedAt = Math.max(
      Number.isFinite(pos.updatedAt) ? pos.updatedAt : 0,
      Number.isFinite(rec.updatedAt) ? rec.updatedAt : 0,
    );
    if (recUpdatedAt > 0 && (maxUpdatedAt === null || recUpdatedAt > maxUpdatedAt)) {
      maxUpdatedAt = recUpdatedAt;
    }

    if (pos.openedAt !== null && Number.isFinite(pos.openedAt)) {
      if (allMinOpenedAt === null || pos.openedAt < allMinOpenedAt) {
        allMinOpenedAt = pos.openedAt;
      }
    }
    if (pos.closedAt !== null && Number.isFinite(pos.closedAt)) {
      if (allMaxClosedAt === null || pos.closedAt > allMaxClosedAt) {
        allMaxClosedAt = pos.closedAt;
      }
    }

    if (pos.status === 'attention') {
      attentionRecords.push(rec);
    }
    if (pos.status !== 'flat' || eq > 0n || kq > 0n) {
      activeRecords.push(rec);
    }
  }

  let status: OkxKoruPositionStatus = 'flat';
  if (attentionRecords.length > 0) {
    status = 'attention';
  } else if (activeRecords.length > 0) {
    status = 'open';
  }

  let bindingUid: string | null = null;
  let accountSource: OkxKoruAccountSource | null = null;
  let posMode: OkxPosMode | null = null;

  if (activeRecords.length === 1) {
    const sole = activeRecords[0]!;
    bindingUid = sole.position.bindingUid ?? sole.uid;
    accountSource = sole.position.accountSource ?? sole.accountSource;
    posMode = sole.position.posMode;
  } else if (activeRecords.length > 1) {
    bindingUid = null;
    const sources = new Set<OkxKoruAccountSource>(
      activeRecords.map(r => r.position.accountSource ?? r.accountSource),
    );
    accountSource = sources.size === 1 ? ([...sources][0] ?? null) : null;
    const modes = new Set<OkxPosMode>();
    let allHaveMode = true;
    for (const r of activeRecords) {
      if (r.position.posMode === null) {
        allHaveMode = false;
        break;
      }
      modes.add(r.position.posMode);
    }
    posMode = allHaveMode && modes.size === 1 ? ([...modes][0] ?? null) : null;
  }

  let attentionReason: string | null = null;
  if (attentionRecords.length === 1) {
    attentionReason = attentionRecords[0]!.position.attentionReason ?? null;
  } else if (attentionRecords.length > 1) {
    attentionReason = attentionRecords
      .map(r => (
        r.position.attentionReason
          ? `[${r.accountId}] ${r.position.attentionReason}`
          : `[${r.accountId}] 持仓处于待核状态`
      ))
      .join('；');
  }

  let openedAt: number | null = allMinOpenedAt;
  let closedAt: number | null = null;
  if (status !== 'flat') {
    let activeMinOpenedAt: number | null = null;
    for (const r of activeRecords) {
      if (r.position.openedAt !== null && Number.isFinite(r.position.openedAt)) {
        if (activeMinOpenedAt === null || r.position.openedAt < activeMinOpenedAt) {
          activeMinOpenedAt = r.position.openedAt;
        }
      }
    }
    openedAt = activeMinOpenedAt;
    closedAt = null;
  } else {
    closedAt = allMaxClosedAt;
  }

  const ewyAvgPx = totalEwyQtyU > 0n && ewyWeightedQty > 0n
    ? fromUnits(ewyWeightedNotional / ewyWeightedQty)
    : null;
  const koruAvgPx = totalKoruQtyU > 0n && koruWeightedQty > 0n
    ? fromUnits(koruWeightedNotional / koruWeightedQty)
    : null;

  return {
    status,
    revision: totalRevision,
    bindingUid,
    accountSource,
    posMode,
    ewyQty: fromUnits(totalEwyQtyU),
    ewyAvgPx,
    koruQty: fromUnits(totalKoruQtyU),
    koruAvgPx,
    initialEwyNotionalUsd: normalizeZero(round2(totalInitialEwyNotionalUsd)),
    realizedPnlUsd: normalizeZero(round6(totalRealizedPnlUsd)),
    feesUsd: normalizeZero(round6(totalFeesUsd)),
    attentionReason,
    openedAt,
    closedAt,
    updatedAt: nowMs !== undefined ? nowMs : (maxUpdatedAt ?? Date.now()),
  };
}
