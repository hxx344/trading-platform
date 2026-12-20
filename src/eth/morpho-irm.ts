// 零外部依赖的 Morpho Blue AdaptiveCurveIrm 离线利率计算与 BigInt 安全缩放辅助。
// 供 src/eth/morpho-rest.ts、src/apyx/ 与 src/cap-yt/ 共用，保持 src/eth/ 为单向下游基础层（无环）。

export const SECONDS_PER_YEAR = 31_536_000;

export interface MorphoOnchainMarket {
  totalSupplyAssets: bigint;
  totalSupplyShares: bigint;
  totalBorrowAssets: bigint;
  totalBorrowShares: bigint;
  lastUpdate: bigint;
  fee: bigint;
}

/**
 * 将整数 BigInt 按小数位数安全折算为展示数值，避免直接 Number(uint256) 在 >2^53 时失真。
 */
export function scaleBigInt(raw: bigint, decimals: number, fracDigits = 8): number {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 48) {
    throw new RangeError(`无效的小数位数：${decimals}`);
  }
  if (decimals === 0) return Number(raw);
  const sign = raw < 0n ? -1 : 1;
  const abs = raw < 0n ? -raw : raw;
  const base = 10n ** BigInt(decimals);
  const whole = abs / base;
  const rem = abs % base;
  const keep = Math.min(decimals, Math.max(0, fracDigits));
  const scaledFrac = keep === 0 ? 0n : rem / (10n ** BigInt(decimals - keep));
  const num = Number(whole) + Number(scaledFrac) / (10 ** keep);
  return sign * num;
}

/** 从 JSON 数值或整数字符串安全解析 BigInt（兼容 Morpho API / 链上 6 位数值与 18 位字符串）。 */
export function parseRawBigInt(value: unknown): bigint | null {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || !Number.isInteger(value) || !Number.isSafeInteger(value)) return null;
    return BigInt(value);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^-?\d+$/.test(trimmed)) return null;
    try { return BigInt(trimmed); } catch { return null; }
  }
  return null;
}

/**
 * 离线复算 Morpho AdaptiveCurveIrm.borrowRateView 的每秒借款利率（1e18 WAD）。
 * 用于单批 Multicall3 已同步读得 (Market, rateAtTarget, blockTimestamp) 时的零额外 RTT 计算或 borrowRateView 调用降级兜底。
 */
export function computeAdaptiveCurveBorrowRatePerSecond(
  market: MorphoOnchainMarket,
  rateAtTargetRaw: bigint,
  blockTimestampSec: bigint,
): bigint | null {
  if (
    rateAtTargetRaw < 0n
    || blockTimestampSec < 0n
    || market.totalSupplyAssets < 0n
    || market.totalBorrowAssets < 0n
    || market.lastUpdate < 0n
  ) return null;
  const WAD = 1e18;
  const TARGET_UTILIZATION = 0.9;
  const CURVE_STEEPNESS = 4;
  const ADJUSTMENT_SPEED = 50 / SECONDS_PER_YEAR;
  const INITIAL_RATE_AT_TARGET = 0.04 / SECONDS_PER_YEAR;
  const MIN_RATE_AT_TARGET = 0.001 / SECONDS_PER_YEAR;
  const MAX_RATE_AT_TARGET = 2.0 / SECONDS_PER_YEAR;

  let utilization = 0;
  if (market.totalSupplyAssets > 0n) {
    // L208：先在 BigInt 下缩放至 1e12 精度，避免 18 位小数直接转 Number 失真；并按 Morpho 链上语义限幅于 [0, 1]
    const scaled = (market.totalBorrowAssets * 1_000_000_000_000n) / market.totalSupplyAssets;
    utilization = Math.min(1, Number(scaled) / 1e12);
  }
  if (!Number.isFinite(utilization) || utilization < 0) return null;

  const errNormFactor = utilization > TARGET_UTILIZATION ? (1 - TARGET_UTILIZATION) : TARGET_UTILIZATION;
  const err = (utilization - TARGET_UTILIZATION) / errNormFactor;

  const clampTarget = (v: number): number => Math.max(MIN_RATE_AT_TARGET, Math.min(MAX_RATE_AT_TARGET, v));

  let avgRateAtTarget: number;
  if (rateAtTargetRaw === 0n) {
    avgRateAtTarget = INITIAL_RATE_AT_TARGET;
  } else {
    const startRateAtTarget = scaleBigInt(rateAtTargetRaw, 18, 18);
    if (!Number.isFinite(startRateAtTarget) || startRateAtTarget <= 0) return null;
    const clampedStart = clampTarget(startRateAtTarget);
    const elapsed = blockTimestampSec > market.lastUpdate ? Number(blockTimestampSec - market.lastUpdate) : 0;
    const linearAdaptation = ADJUSTMENT_SPEED * err * Math.max(0, elapsed);
    const boundedLin = Math.max(-50, Math.min(50, linearAdaptation));
    const endRateAtTarget = clampTarget(clampedStart * Math.exp(boundedLin));
    const midRateAtTarget = clampTarget(clampedStart * Math.exp(boundedLin / 2));
    avgRateAtTarget = (clampedStart + endRateAtTarget + 2 * midRateAtTarget) / 4;
  }

  const coeff = err < 0
    ? (1 - 1 / CURVE_STEEPNESS) * err + 1
    : (CURVE_STEEPNESS - 1) * err + 1;
  const avgRate = Math.max(0, coeff * avgRateAtTarget);
  if (!Number.isFinite(avgRate)) return null;
  return BigInt(Math.round(avgRate * WAD));
}

/**
 * 将 Morpho IRM 返回的每秒借款利率（1e18 WAD）精确换算为连续复利年化 APY（小数，如 0.3157 = 31.57%）。
 * 公式：APY = exp(ratePerSecond * 31_536_000) - 1。
 */
export function borrowRatePerSecondToApy(ratePerSecondRaw: bigint): number | null {
  if (ratePerSecondRaw < 0n) return null;
  if (ratePerSecondRaw === 0n) return 0;
  // 先在 BigInt 下乘以年秒数再按 1e18 缩放，保留 10 位小数精度
  const annualRate = scaleBigInt(ratePerSecondRaw * BigInt(SECONDS_PER_YEAR), 18, 10);
  if (!Number.isFinite(annualRate) || annualRate < 0 || annualRate > 50) return null;
  const apy = Math.expm1(annualRate);
  if (!Number.isFinite(apy) || apy < 0) return null;
  return Math.round(apy * 1_000_000) / 1_000_000;
}

/** 由借款年化、利用率与 Morpho 协议费率（1e18）推算存款年化 APY。 */
export function computeMorphoSupplyApy(
  borrowApy: number | null,
  utilization: number | null,
  feeRaw: bigint = 0n,
): number | null {
  if (borrowApy === null || utilization === null || !Number.isFinite(borrowApy) || !Number.isFinite(utilization)) {
    return null;
  }
  if (borrowApy < 0 || utilization < 0) return null;
  const feeRatio = feeRaw > 0n ? Math.min(1, Math.max(0, scaleBigInt(feeRaw, 18, 6))) : 0;
  const supply = borrowApy * Math.min(1, utilization) * (1 - feeRatio);
  if (!Number.isFinite(supply) || supply < 0) return null;
  return Math.round(supply * 1_000_000) / 1_000_000;
}
