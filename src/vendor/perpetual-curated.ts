// 跨模块共享的「精选：高FDV低波强流动」筛选口径、场所OI支持矩阵与纯内存元数据契约。
// 供合约价差（#/monitor?monitor=perpetual）、跨所资金费套利（#/funding-arb）与资金费率排行共同复用。
import { EXCHANGES } from './perpetual-venues.mjs';

/**
 * 官方公开接口未提供核实口径持仓量（OI）的永续场所（对应 perpetual-metrics-reader.mjs），
 * 以及天然无合约持仓量的 HyperCore 现货合成腿（`hl-spot`、`hl-staked`）。
 * 这些场所支持 24h 成交额；在精选预设下可通过 `allowUnsupportedOiByVolume` 按 24h 成交额兜底核验，并显式标注。
 */
export const OI_UNSUPPORTED_VENUES: ReadonlySet<string> = new Set(['lighter', 'rh-lighter', 'aster', 'hl-spot', 'hl-staked']);

export function isOiSupportedVenue(venue: string): boolean {
  return !OI_UNSUPPORTED_VENUES.has(venue);
}

/** 美元稳定币计价口径（含 rh-Lighter 使用的 USDG 与新兴稳定币 USD1）。 */
export const DOLLAR_METRIC_CURRENCIES: ReadonlySet<string> = new Set(['USDT', 'USDC', 'USD', 'USDG', 'USD1']);

/** 精选预设默认排除的场所（当前代码库中无 qfex / backpack）。 */
export const CURATED_EXCLUDED_VENUES = ['kraken'] as const;

/** 合约价差与资金费率排行的精选场所清单（10 家：EXCHANGES 排除 Kraken）。 */
export const CURATED_PERPETUAL_EXCHANGES: readonly string[] = Object.freeze(
  EXCHANGES.map(venue => venue.id).filter(id => !(CURATED_EXCLUDED_VENUES as readonly string[]).includes(id)),
);

/** 默认精选门槛：Top 100 或 FDV >= $1B；弱腿 24h 成交额 >= $5M、持仓量 >= $5M；年化波动 <= 10%。 */
export const CURATED_DEFAULTS = Object.freeze({
  maxMarketCapRank: 100,
  minFdvUsd: 1_000_000_000,
  minVolume24hUsd: 5_000_000,
  minOiUsd: 5_000_000,
  maxStdAnnPct: 10,
  allowUnsupportedOiByVolume: true,
});

export interface FundamentalValuationInput {
  marketCapRank?: number | null;
  fdvUsd?: number | null;
  marketCapUsd?: number | null;
}

/** 有效估值口径：优先 FDV，无固定上限币种（如 ETH/DOGE）回退市值；两者均缺严格返回 null。 */
export function effectiveValuationUsd(input: FundamentalValuationInput | null | undefined): number | null {
  if (!input) return null;
  if (typeof input.fdvUsd === 'number' && Number.isFinite(input.fdvUsd) && input.fdvUsd > 0) return input.fdvUsd;
  if (typeof input.marketCapUsd === 'number' && Number.isFinite(input.marketCapUsd) && input.marketCapUsd > 0) return input.marketCapUsd;
  return null;
}

/**
 * 判断标的是否满足 High-FDV / Top-N 门槛。
 * - 两个门槛均未启用时返回 true；
 * - 两个门槛均启用时采用 OR 语义（Top-N 或 有效估值 >= minFdvUsd）；
 * - 基本面缺失时严格 fail-closed 返回 false。
 */
export function matchesHighFdv(
  input: FundamentalValuationInput | null | undefined,
  opts: { maxMarketCapRank?: number | null; minFdvUsd?: number | null },
): boolean {
  const maxRank = typeof opts.maxMarketCapRank === 'number' && Number.isFinite(opts.maxMarketCapRank) && opts.maxMarketCapRank > 0
    ? Math.floor(opts.maxMarketCapRank) : null;
  const minFdv = typeof opts.minFdvUsd === 'number' && Number.isFinite(opts.minFdvUsd) && opts.minFdvUsd > 0
    ? opts.minFdvUsd : null;
  if (maxRank === null && minFdv === null) return true;
  if (!input) return false;
  const rank = typeof input.marketCapRank === 'number' && Number.isSafeInteger(input.marketCapRank) && input.marketCapRank > 0
    ? input.marketCapRank : null;
  const val = effectiveValuationUsd(input);
  const rankOk = maxRank !== null && rank !== null && rank <= maxRank;
  const fdvOk = minFdv !== null && val !== null && val >= minFdv;
  if (maxRank !== null && minFdv !== null) return rankOk || fdvOk;
  return maxRank !== null ? rankOk : fdvOk;
}

export type LegLiquidityRejectionReason =
  | 'ok'
  | 'missing_volume'
  | 'low_volume'
  | 'missing_oi'
  | 'low_oi'
  | 'oi_unsupported_strict'
  | 'oi_fallback_low_volume';

export interface LegLiquidityEvaluation {
  pass: boolean;
  oiSupported: boolean;
  passedByVolumeFallback: boolean;
  reason: LegLiquidityRejectionReason;
}

/**
 * 评估单腿流动性门槛（24h 成交额无豁免；OI 未披露场所显式标记并仅在允许按量核验时要求 24h Vol >= max(minVol, minOi)）。
 */
export function evaluateLegLiquidity(
  input: { venue: string; volume24hUsd: number | null; openInterestUsd: number | null },
  opts: { minVolume24hUsd?: number | null; minOiUsd?: number | null; allowUnsupportedOiByVolume?: boolean },
): LegLiquidityEvaluation {
  const oiSupported = isOiSupportedVenue(input.venue);
  const minVol = typeof opts.minVolume24hUsd === 'number' && Number.isFinite(opts.minVolume24hUsd) && opts.minVolume24hUsd > 0
    ? opts.minVolume24hUsd : null;
  const minOi = typeof opts.minOiUsd === 'number' && Number.isFinite(opts.minOiUsd) && opts.minOiUsd > 0
    ? opts.minOiUsd : null;
  const vol = typeof input.volume24hUsd === 'number' && Number.isFinite(input.volume24hUsd) && input.volume24hUsd >= 0
    ? input.volume24hUsd : null;
  const oi = typeof input.openInterestUsd === 'number' && Number.isFinite(input.openInterestUsd) && input.openInterestUsd >= 0
    ? input.openInterestUsd : null;

  if (minVol !== null) {
    if (vol === null) return { pass: false, oiSupported, passedByVolumeFallback: false, reason: 'missing_volume' };
    if (vol < minVol) return { pass: false, oiSupported, passedByVolumeFallback: false, reason: 'low_volume' };
  }

  if (minOi !== null) {
    if (oi !== null) {
      if (oi < minOi) return { pass: false, oiSupported, passedByVolumeFallback: false, reason: 'low_oi' };
      return { pass: true, oiSupported, passedByVolumeFallback: false, reason: 'ok' };
    }
    if (oiSupported) {
      return { pass: false, oiSupported, passedByVolumeFallback: false, reason: 'missing_oi' };
    }
    if (opts.allowUnsupportedOiByVolume) {
      const floor = Math.max(minVol ?? 0, minOi);
      if (vol === null) return { pass: false, oiSupported: false, passedByVolumeFallback: false, reason: 'missing_volume' };
      if (vol < floor) return { pass: false, oiSupported: false, passedByVolumeFallback: false, reason: 'oi_fallback_low_volume' };
      return { pass: true, oiSupported: false, passedByVolumeFallback: true, reason: 'ok' };
    }
    return { pass: false, oiSupported: false, passedByVolumeFallback: false, reason: 'oi_unsupported_strict' };
  }

  return { pass: true, oiSupported, passedByVolumeFallback: false, reason: 'ok' };
}

export interface PerpetualScreenMetaFundamental {
  coinId: string;
  name: string;
  marketCapRank: number | null;
  marketCapUsd: number | null;
  fdvUsd: number | null;
  updatedAt: number | null;
}

export interface PerpetualScreenMetaLegMetric {
  volume24hUsd: number | null;
  volume24hAt: number | null;
  openInterestUsd: number | null;
  openInterestAt: number | null;
  oiSupported: boolean;
  source: 'metrics' | 'token-regime';
}

export interface PerpetualScreenMeta {
  schemaVersion: 1;
  generatedAt: number;
  fundamentalsStatus: {
    ready: boolean;
    count: number;
    error: string | null;
  };
  fundamentals: Record<string, PerpetualScreenMetaFundamental>;
  metrics: Record<string, PerpetualScreenMetaLegMetric>;
}

const isRec = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const optNonNeg = (value: unknown): value is number | null => value === null || (typeof value === 'number' && Number.isFinite(value) && value >= 0);
const optPosInt = (value: unknown): value is number | null => value === null || (typeof value === 'number' && Number.isSafeInteger(value) && value > 0);
const optTs = (value: unknown): value is number | null => value === null || (typeof value === 'number' && Number.isSafeInteger(value) && value > 0);

export function parsePerpetualScreenMeta(raw: unknown): PerpetualScreenMeta {
  if (!isRec(raw) || raw.schemaVersion !== 1 || typeof raw.generatedAt !== 'number' || !Number.isSafeInteger(raw.generatedAt) || raw.generatedAt <= 0
    || !isRec(raw.fundamentalsStatus) || typeof raw.fundamentalsStatus.ready !== 'boolean'
    || typeof raw.fundamentalsStatus.count !== 'number' || !Number.isSafeInteger(raw.fundamentalsStatus.count) || raw.fundamentalsStatus.count < 0
    || (raw.fundamentalsStatus.error !== null && typeof raw.fundamentalsStatus.error !== 'string')
    || !isRec(raw.fundamentals) || !isRec(raw.metrics)) {
    throw new Error('精选元数据格式无效');
  }
  const fundamentals: Record<string, PerpetualScreenMetaFundamental> = Object.create(null);
  for (const [base, entry] of Object.entries(raw.fundamentals)) {
    if (!isRec(entry) || typeof entry.coinId !== 'string' || typeof entry.name !== 'string'
      || !optPosInt(entry.marketCapRank) || !optNonNeg(entry.marketCapUsd) || !optNonNeg(entry.fdvUsd) || !optTs(entry.updatedAt)) {
      throw new Error('基本面元数据项无效');
    }
    fundamentals[base] = {
      coinId: entry.coinId,
      name: entry.name,
      marketCapRank: entry.marketCapRank,
      marketCapUsd: entry.marketCapUsd,
      fdvUsd: entry.fdvUsd,
      updatedAt: entry.updatedAt,
    };
  }
  const metrics: Record<string, PerpetualScreenMetaLegMetric> = Object.create(null);
  for (const [key, entry] of Object.entries(raw.metrics)) {
    if (!isRec(entry) || !optNonNeg(entry.volume24hUsd) || !optTs(entry.volume24hAt)
      || !optNonNeg(entry.openInterestUsd) || !optTs(entry.openInterestAt)
      || typeof entry.oiSupported !== 'boolean'
      || (entry.source !== 'metrics' && entry.source !== 'token-regime')) {
      throw new Error('流动性元数据项无效');
    }
    metrics[key] = {
      volume24hUsd: entry.volume24hUsd,
      volume24hAt: entry.volume24hAt,
      openInterestUsd: entry.openInterestUsd,
      openInterestAt: entry.openInterestAt,
      oiSupported: entry.oiSupported,
      source: entry.source,
    };
  }
  return {
    schemaVersion: 1,
    generatedAt: raw.generatedAt,
    fundamentalsStatus: {
      ready: raw.fundamentalsStatus.ready,
      count: raw.fundamentalsStatus.count,
      error: raw.fundamentalsStatus.error,
    },
    fundamentals,
    metrics,
  };
}
