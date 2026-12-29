import type { PerpetualDepthVerifyEntry, PerpetualDepthVerifyReport } from '../../../src/monitor/perpetual-depth-verify.ts';
import {
  CURATED_DEFAULTS, CURATED_PERPETUAL_EXCHANGES, DOLLAR_METRIC_CURRENCIES,
  evaluateLegLiquidity, matchesHighFdv,
  type PerpetualScreenMeta,
} from '../../../src/vendor/perpetual-curated.ts';
import type { PerpetualFxSnapshot } from '../../../src/vendor/perpetual-fx.ts';
import { PERPETUAL_MARKET_METRICS_STALE_MS, type PerpetualMarketMetricsLeg } from '../../../src/vendor/perpetual-market-metrics.ts';
import { isShortTermFresh, pairQualityShortTerm, type PerpetualQualityReport } from '../../../src/vendor/perpetual-quality.ts';
import { scannerDataStabilityForRow, type PerpetualScannerDataReport } from '../../../src/vendor/perpetual-scanner-data.ts';
import { normalizedFunding8h, perpetualSpreadKey, type PerpetualFilters, type PerpetualSpread } from '../../../src/vendor/perpetual-spreads.ts';
import { parseScannerRangeInputs, scannerAmountValue, type ScannerRangeInputs } from './perpetual-scanner-filters.ts';
import { matchesSettledDays } from './perpetual-stability-match.ts';
import type { VarPairMeta } from './perpetual-variational.ts';

export const PERPETUAL_TRUTH_PREFS_KEY = 'market-monitor:perpetual-truth:v1';
export const DEFAULT_TARGET_NOTIONAL = 20_000;
export const CROSSEX_CORE_VENUES = ['binance', 'bybit', 'okx', 'gate'] as const;
export const CROSSEX_ALL_VENUES = ['binance', 'bybit', 'okx', 'gate', 'hyperliquid'] as const;
/** Venues supported by the isolated background REST depth lane (mirrors REST_DEPTH_EXCHANGES without pulling Node-only WS modules into the browser bundle). */
export const AUTO_DEPTH_VERIFY_EXCHANGES = new Set(['binance', 'bybit', 'okx', 'gate', 'bitget', 'aster', 'hyperliquid', 'entropy', 'lighter', 'rh-lighter']);

export type TruthPresetId = 'curated-high-fdv-low-vol' | 'crossex-funding-20k' | 'crossex-spread-20k' | 'funding-20k';

export interface FundingStabilityFilter {
  enabled: boolean;
  /** Minimum 30d positive net-funding day percentage (0..100). */
  minPositiveRatio30d: number | null;
  /** Minimum 7d positive net-funding day percentage (0..100). */
  minPositiveRatio7d: number | null;
  /** Maximum consecutive negative net-funding days within 30d (0..30). */
  maxLongestNegativeDays30d: number | null;
  /** Maximum cumulative funding drawdown within 30d in percentage points (0..100). */
  maxDrawdown30dPercent: number | null;
  /** Maximum annualized funding-spread std dev in percentage points (e.g. 10 = 10%/yr). */
  maxStdAnnPercent: number | null;
  requirePositiveNet30d: boolean;
  requirePositiveNet7d: boolean;
  requirePositiveCurrent8h: boolean;
  /** Allow Variational pairs to use transparent 7d 15m sampled stability when 30d settled history is unsupported. */
  allowVarSampled: boolean;
}

export const defaultStrictFundingStabilityFilter: FundingStabilityFilter = {
  enabled: true,
  minPositiveRatio30d: 80,
  minPositiveRatio7d: 70,
  maxLongestNegativeDays30d: 2,
  maxDrawdown30dPercent: 0.15,
  maxStdAnnPercent: null,
  requirePositiveNet30d: true,
  requirePositiveNet7d: true,
  requirePositiveCurrent8h: true,
  allowVarSampled: false,
};

export const defaultCuratedFundingStabilityFilter: FundingStabilityFilter = {
  ...defaultStrictFundingStabilityFilter,
  maxStdAnnPercent: CURATED_DEFAULTS.maxStdAnnPct,
  allowVarSampled: true,
};

export const defaultDisabledFundingStabilityFilter: FundingStabilityFilter = {
  ...defaultStrictFundingStabilityFilter,
  enabled: false,
};

export interface PerpetualTruthPreferences {
  version: 3;
  /** Target single-leg notional in USDT for auto-depth & manual execution checks. */
  targetNotional: number;
  activePreset: TruthPresetId | null;
  /** Include Hyperliquid USDC perpetuals when applying CrossEx presets. */
  includeHyperliquidInCrossEx: boolean;
  excludeDelisting: boolean;
  maxLegSpreadPercent: number | null;
  maxMarkDeviationPercent: number | null;
  minTopBookUsd: number | null;
  minPersistenceSec: number | null;
  onlyDepthVerified: boolean;
  /** Minimum effective FDV/market cap in USD for crypto pairs (OR with maxMarketCapRank when both set). */
  minFdvUsd: number | null;
  /** Maximum CoinGecko market-cap rank for crypto pairs (OR with minFdvUsd when both set). */
  maxMarketCapRank: number | null;
  /** Minimum weak-leg 24h volume in USD (strict, no exemption). */
  minWeakVolume24hUsd: number | null;
  /** Minimum weak-leg open interest in USD (OI-unsupported venues may verify via volume when enabled). */
  minWeakOiUsd: number | null;
  /** Allow venues without perp OI (e.g. synthetic spot legs) to pass weak-leg OI via 24h volume >= max(minVol, minOi). */
  allowUnsupportedOiByVolume: boolean;
  fundingStability: FundingStabilityFilter;
}

export const defaultPerpetualTruthPreferences: PerpetualTruthPreferences = {
  version: 3,
  targetNotional: DEFAULT_TARGET_NOTIONAL,
  activePreset: null,
  includeHyperliquidInCrossEx: false,
  excludeDelisting: false,
  maxLegSpreadPercent: null,
  maxMarkDeviationPercent: null,
  minTopBookUsd: null,
  minPersistenceSec: null,
  onlyDepthVerified: false,
  minFdvUsd: null,
  maxMarketCapRank: null,
  minWeakVolume24hUsd: null,
  minWeakOiUsd: null,
  allowUnsupportedOiByVolume: CURATED_DEFAULTS.allowUnsupportedOiByVolume,
  fundingStability: { ...defaultDisabledFundingStabilityFilter },
};

export const defaultNewUserPerpetualTruthPreferences: PerpetualTruthPreferences = {
  ...defaultPerpetualTruthPreferences,
  activePreset: 'curated-high-fdv-low-vol',
  excludeDelisting: true,
  minFdvUsd: CURATED_DEFAULTS.minFdvUsd,
  maxMarketCapRank: CURATED_DEFAULTS.maxMarketCapRank,
  minWeakVolume24hUsd: CURATED_DEFAULTS.minVolume24hUsd,
  minWeakOiUsd: CURATED_DEFAULTS.minOiUsd,
  allowUnsupportedOiByVolume: CURATED_DEFAULTS.allowUnsupportedOiByVolume,
  fundingStability: { ...defaultCuratedFundingStabilityFilter },
};

const PRESET_IDS = new Set<string>(['curated-high-fdv-low-vol', 'crossex-funding-20k', 'crossex-spread-20k', 'funding-20k']);

export function normalizeTargetNotional(value: unknown): number {
  const numeric = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;
  if (!Number.isFinite(numeric)) return DEFAULT_TARGET_NOTIONAL;
  return Math.round(Math.min(10_000_000, Math.max(100, numeric)));
}

function parseOptionalNumber(value: unknown, min: number, max: number): number | null {
  if (value === null || value === undefined || value === '') return null;
  const numeric = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  if (!Number.isFinite(numeric) || numeric < min || numeric > max) return null;
  return numeric;
}

function parseOptionalInt(value: unknown, min: number, max: number): number | null {
  const numeric = parseOptionalNumber(value, min, max);
  return numeric === null ? null : Math.floor(numeric);
}

export function parseFundingStabilityFilter(raw: unknown, fallbackEnabled = false): FundingStabilityFilter {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...defaultStrictFundingStabilityFilter, enabled: fallbackEnabled };
  }
  const saved = raw as Record<string, unknown>;
  return {
    enabled: typeof saved.enabled === 'boolean' ? saved.enabled : fallbackEnabled,
    minPositiveRatio30d: Object.hasOwn(saved, 'minPositiveRatio30d')
      ? parseOptionalNumber(saved.minPositiveRatio30d, 0, 100)
      : defaultStrictFundingStabilityFilter.minPositiveRatio30d,
    minPositiveRatio7d: Object.hasOwn(saved, 'minPositiveRatio7d')
      ? parseOptionalNumber(saved.minPositiveRatio7d, 0, 100)
      : defaultStrictFundingStabilityFilter.minPositiveRatio7d,
    maxLongestNegativeDays30d: Object.hasOwn(saved, 'maxLongestNegativeDays30d')
      ? parseOptionalInt(saved.maxLongestNegativeDays30d, 0, 30)
      : defaultStrictFundingStabilityFilter.maxLongestNegativeDays30d,
    maxDrawdown30dPercent: Object.hasOwn(saved, 'maxDrawdown30dPercent')
      ? parseOptionalNumber(saved.maxDrawdown30dPercent, 0, 100)
      : defaultStrictFundingStabilityFilter.maxDrawdown30dPercent,
    maxStdAnnPercent: Object.hasOwn(saved, 'maxStdAnnPercent')
      ? parseOptionalNumber(saved.maxStdAnnPercent, 0, 500)
      : null,
    requirePositiveNet30d: typeof saved.requirePositiveNet30d === 'boolean' ? saved.requirePositiveNet30d : true,
    requirePositiveNet7d: typeof saved.requirePositiveNet7d === 'boolean' ? saved.requirePositiveNet7d : true,
    requirePositiveCurrent8h: typeof saved.requirePositiveCurrent8h === 'boolean' ? saved.requirePositiveCurrent8h : true,
    allowVarSampled: saved.allowVarSampled === true,
  };
}

export function parsePerpetualTruthPreferences(
  raw: string | null,
  options?: { freshUser?: boolean },
): PerpetualTruthPreferences {
  const defaults = (): PerpetualTruthPreferences => options?.freshUser
    ? { ...defaultNewUserPerpetualTruthPreferences, fundingStability: { ...defaultCuratedFundingStabilityFilter } }
    : { ...defaultPerpetualTruthPreferences, fundingStability: { ...defaultDisabledFundingStabilityFilter } };
  if (raw === null) return defaults();
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return defaults();
    const saved = parsed as Record<string, unknown>;
    const fundingStability = Object.hasOwn(saved, 'fundingStability')
      ? parseFundingStabilityFilter(saved.fundingStability, false)
      : { ...defaultDisabledFundingStabilityFilter };
    return {
      version: 3,
      targetNotional: normalizeTargetNotional(saved.targetNotional),
      activePreset: typeof saved.activePreset === 'string' && PRESET_IDS.has(saved.activePreset) ? saved.activePreset as TruthPresetId : null,
      includeHyperliquidInCrossEx: saved.includeHyperliquidInCrossEx === true,
      excludeDelisting: saved.excludeDelisting === true,
      maxLegSpreadPercent: parseOptionalNumber(saved.maxLegSpreadPercent, 0, 50),
      maxMarkDeviationPercent: parseOptionalNumber(saved.maxMarkDeviationPercent, 0, 50),
      minTopBookUsd: parseOptionalNumber(saved.minTopBookUsd, 0, 100_000_000),
      minPersistenceSec: parseOptionalNumber(saved.minPersistenceSec, 0, 180),
      onlyDepthVerified: saved.onlyDepthVerified === true,
      minFdvUsd: parseOptionalNumber(saved.minFdvUsd, 0, 10_000_000_000_000),
      maxMarketCapRank: parseOptionalInt(saved.maxMarketCapRank, 1, 10_000),
      minWeakVolume24hUsd: parseOptionalNumber(saved.minWeakVolume24hUsd, 0, 1_000_000_000_000),
      minWeakOiUsd: parseOptionalNumber(saved.minWeakOiUsd, 0, 1_000_000_000_000),
      allowUnsupportedOiByVolume: typeof saved.allowUnsupportedOiByVolume === 'boolean'
        ? saved.allowUnsupportedOiByVolume
        : CURATED_DEFAULTS.allowUnsupportedOiByVolume,
      fundingStability,
    };
  } catch {
    return defaults();
  }
}

export function hasCuratedFdvGuard(prefs: Pick<PerpetualTruthPreferences, 'minFdvUsd' | 'maxMarketCapRank'>): boolean {
  return prefs.minFdvUsd !== null || prefs.maxMarketCapRank !== null;
}

export function hasCuratedLiquidityGuard(prefs: Pick<PerpetualTruthPreferences, 'minWeakVolume24hUsd' | 'minWeakOiUsd'>): boolean {
  return prefs.minWeakVolume24hUsd !== null || prefs.minWeakOiUsd !== null;
}

export function isCuratedPresetActive(prefs: PerpetualTruthPreferences, fundingMode = true): boolean {
  if (prefs.activePreset === 'curated-high-fdv-low-vol') return true;
  if (!hasCuratedFdvGuard(prefs) || !hasCuratedLiquidityGuard(prefs)) return false;
  return !fundingMode || prefs.fundingStability.enabled;
}

export function countActiveStabilityRules(filter: FundingStabilityFilter): number {
  if (!filter.enabled) return 0;
  let count = 0;
  if (filter.minPositiveRatio30d !== null) count++;
  if (filter.minPositiveRatio7d !== null) count++;
  if (filter.maxLongestNegativeDays30d !== null) count++;
  if (filter.maxDrawdown30dPercent !== null) count++;
  if (filter.maxStdAnnPercent !== null) count++;
  if (filter.requirePositiveNet30d) count++;
  if (filter.requirePositiveNet7d) count++;
  if (filter.requirePositiveCurrent8h) count++;
  return count;
}

export function countActiveTruthGuards(prefs: PerpetualTruthPreferences, fundingMode = true): number {
  let count = 0;
  if (prefs.excludeDelisting) count++;
  if (prefs.maxLegSpreadPercent !== null) count++;
  if (prefs.maxMarkDeviationPercent !== null) count++;
  if (prefs.minTopBookUsd !== null) count++;
  if (prefs.minPersistenceSec !== null && prefs.minPersistenceSec > 0) count++;
  if (prefs.onlyDepthVerified) count++;
  if (hasCuratedFdvGuard(prefs)) count++;
  if (prefs.minWeakVolume24hUsd !== null) count++;
  if (prefs.minWeakOiUsd !== null) count++;
  if (fundingMode && prefs.fundingStability.enabled) count++;
  return count;
}

const NON_CRYPTO_ASSET_CLASSES = new Set(['equity', 'stock', 'stocks', 'rwa', 'commodity', 'commodities', 'metals', 'forex', 'index', 'indices']);
const SCREEN_META_TOKEN_REGIME_STALE_MS = 5 * 60_000;

function isFreshTimestamp(at: number | null | undefined, now: number, maxAgeMs: number): boolean {
  return typeof at === 'number' && Number.isFinite(at) && at <= now + 5_000 && now - at <= maxAgeMs;
}

function readFreshScreenMetaMetric(
  screenMeta: PerpetualScreenMeta | null,
  key: string,
  now: number,
): { vol: number | null; oi: number | null } | null {
  const sm = screenMeta?.metrics[key];
  if (!sm || !screenMeta) return null;
  const generatedFresh = isFreshTimestamp(screenMeta.generatedAt, now, SCREEN_META_TOKEN_REGIME_STALE_MS);
  if (sm.source === 'token-regime') {
    return generatedFresh ? { vol: sm.volume24hUsd, oi: sm.openInterestUsd } : null;
  }
  const volFresh = sm.volume24hUsd !== null && (
    sm.volume24hAt !== null
      ? isFreshTimestamp(sm.volume24hAt, now, PERPETUAL_MARKET_METRICS_STALE_MS)
      : generatedFresh
  );
  const oiFresh = sm.openInterestUsd !== null && (
    sm.openInterestAt !== null
      ? isFreshTimestamp(sm.openInterestAt, now, PERPETUAL_MARKET_METRICS_STALE_MS)
      : generatedFresh
  );
  const vol = volFresh ? sm.volume24hUsd : null;
  const oi = oiFresh ? sm.openInterestUsd : null;
  if (vol === null && oi === null) return null;
  return { vol, oi };
}

function isCryptoAssetPair(row: Pick<PerpetualSpread, 'long' | 'short'>): boolean {
  const lc = typeof row.long.assetClass === 'string' ? row.long.assetClass.trim().toLowerCase() : '';
  const sc = typeof row.short.assetClass === 'string' ? row.short.assetClass.trim().toLowerCase() : '';
  return !NON_CRYPTO_ASSET_CLASSES.has(lc) && !NON_CRYPTO_ASSET_CLASSES.has(sc);
}

function readVarMetricUsd(leg: PerpetualMarketMetricsLeg | undefined, now: number): { vol: number | null; oi: number | null } | null {
  if (!leg || leg.status !== 'ready') return null;
  const vol = leg.volume24h.value !== null && Number.isFinite(leg.volume24h.value)
    && leg.volume24h.currency && DOLLAR_METRIC_CURRENCIES.has(leg.volume24h.currency.toUpperCase())
    && isFreshTimestamp(leg.volume24h.observedAt, now, PERPETUAL_MARKET_METRICS_STALE_MS)
    ? leg.volume24h.value : null;
  const oi = leg.openInterest.value !== null && Number.isFinite(leg.openInterest.value)
    && leg.openInterest.currency && DOLLAR_METRIC_CURRENCIES.has(leg.openInterest.currency.toUpperCase())
    && isFreshTimestamp(leg.openInterest.observedAt, now, PERPETUAL_MARKET_METRICS_STALE_MS)
    ? leg.openInterest.value : null;
  if (vol === null && oi === null) return null;
  return { vol, oi };
}

export type CuratedScreenState = 'match' | 'pending' | 'missing' | 'reject';

/**
 * Stage 1 pre-filter before scanner-data batching:
 * - Applies High-FDV / Top-N gate strictly via screenMeta.fundamentals (cutting tail tokens early).
 * - Fast-rejects pairs whose legs already have fresh screenMeta/Variational liquidity failing the threshold.
 * - Flags `needsMetricsFetch` when a leg is missing or stale in screenMeta.metrics so scanner-data can fetch it.
 */
export function evaluateCuratedPreFilter(
  row: PerpetualSpread,
  truth: PerpetualTruthPreferences,
  screenMeta: PerpetualScreenMeta | null,
  varMetrics: Record<string, PerpetualMarketMetricsLeg> | undefined,
  now = Date.now(),
): { state: CuratedScreenState; needsMetricsFetch: boolean } {
  const fdvActive = hasCuratedFdvGuard(truth);
  const liqActive = hasCuratedLiquidityGuard(truth);
  if (!fdvActive && !liqActive) return { state: 'match', needsMetricsFetch: false };

  if (fdvActive && isCryptoAssetPair(row)) {
    if (!screenMeta) return { state: 'pending', needsMetricsFetch: false };
    const fund = screenMeta.fundamentals[row.base];
    if (!fund) {
      if (!screenMeta.fundamentalsStatus.ready) return { state: 'pending', needsMetricsFetch: false };
      return { state: 'reject', needsMetricsFetch: false };
    }
    if (!matchesHighFdv(fund, { maxMarketCapRank: truth.maxMarketCapRank, minFdvUsd: truth.minFdvUsd })) {
      return { state: 'reject', needsMetricsFetch: false };
    }
  }

  if (!liqActive) return { state: 'match', needsMetricsFetch: false };

  let needsMetricsFetch = false;
  const checkPreLeg = (quote: PerpetualSpread['long']): 'ok' | 'reject' | 'unknown' => {
    const key = `${quote.exchange}:${quote.symbol}`;
    if (quote.exchange === 'variational') {
      const vm = readVarMetricUsd(varMetrics?.[key], now);
      if (!vm) return 'unknown';
      const evalRes = evaluateLegLiquidity(
        { venue: quote.exchange, volume24hUsd: vm.vol, openInterestUsd: vm.oi },
        { minVolume24hUsd: truth.minWeakVolume24hUsd, minOiUsd: truth.minWeakOiUsd, allowUnsupportedOiByVolume: truth.allowUnsupportedOiByVolume },
      );
      if (evalRes.pass) return 'ok';
      if (evalRes.reason === 'missing_volume' || evalRes.reason === 'missing_oi') return 'unknown';
      return 'reject';
    }
    const sm = readFreshScreenMetaMetric(screenMeta, key, now);
    if (!sm) {
      needsMetricsFetch = true;
      return 'unknown';
    }
    const evalRes = evaluateLegLiquidity(
      { venue: quote.exchange, volume24hUsd: sm.vol, openInterestUsd: sm.oi },
      { minVolume24hUsd: truth.minWeakVolume24hUsd, minOiUsd: truth.minWeakOiUsd, allowUnsupportedOiByVolume: truth.allowUnsupportedOiByVolume },
    );
    if (evalRes.pass) return 'ok';
    // Missing field in partial/stale screenMeta can still be populated by live marketMetrics; fresh low numeric values reject immediately.
    if (evalRes.reason === 'missing_volume' || evalRes.reason === 'missing_oi') {
      needsMetricsFetch = true;
      return 'unknown';
    }
    return 'reject';
  };

  if (checkPreLeg(row.long) === 'reject' || checkPreLeg(row.short) === 'reject') {
    return { state: 'reject', needsMetricsFetch: false };
  }
  return { state: 'match', needsMetricsFetch };
}

/**
 * Stage 2 dual-leg liquidity gate combining fresh live scannerData/Variational metrics (preferred)
 * with freshness-checked screenMeta.metrics fallback.
 * Returns `oiFallback: true` when an OI-unsupported venue passed via 24h volume fallback.
 */
export function evaluateCuratedLiquidity(
  row: PerpetualSpread,
  truth: PerpetualTruthPreferences,
  context: {
    screenMeta: PerpetualScreenMeta | null;
    metrics: Record<string, PerpetualMarketMetricsLeg> | undefined;
    fx: PerpetualFxSnapshot | null;
    now: number;
  },
): { state: CuratedScreenState; oiFallback: boolean } {
  if (!hasCuratedLiquidityGuard(truth)) return { state: 'match', oiFallback: false };
  const { screenMeta, metrics, fx, now } = context;

  const evalLeg = (quote: PerpetualSpread['long']): { state: CuratedScreenState; oiFallback: boolean } => {
    const key = `${quote.exchange}:${quote.symbol}`;
    const freshSm = quote.exchange === 'variational' ? null : readFreshScreenMetaMetric(screenMeta, key, now);
    const liveVol = scannerAmountValue(quote, 'volume24h', { metrics, fx, now }, 'USDT');
    const liveOi = scannerAmountValue(quote, 'openInterest', { metrics, fx, now }, 'USDT');

    let vol: number | null = typeof liveVol === 'number' ? liveVol : (freshSm?.vol ?? null);
    let oi: number | null = typeof liveOi === 'number' ? liveOi : (freshSm?.oi ?? null);
    const volPending = vol === null && liveVol === 'pending';
    const oiPending = oi === null && liveOi === 'pending';

    const res = evaluateLegLiquidity(
      { venue: quote.exchange, volume24hUsd: vol, openInterestUsd: oi },
      {
        minVolume24hUsd: truth.minWeakVolume24hUsd,
        minOiUsd: truth.minWeakOiUsd,
        allowUnsupportedOiByVolume: truth.allowUnsupportedOiByVolume,
      },
    );
    if (res.pass) return { state: 'match', oiFallback: res.passedByVolumeFallback };
    if (res.reason === 'missing_volume' && volPending) return { state: 'pending', oiFallback: false };
    if (res.reason === 'missing_oi' && oiPending) return { state: 'pending', oiFallback: false };
    if (res.reason === 'missing_volume' || res.reason === 'missing_oi') return { state: 'missing', oiFallback: false };
    return { state: 'reject', oiFallback: false };
  };

  const l = evalLeg(row.long);
  const s = evalLeg(row.short);
  if (l.state === 'reject' || s.state === 'reject') return { state: 'reject', oiFallback: false };
  if (l.state === 'pending' || s.state === 'pending') return { state: 'pending', oiFallback: false };
  if (l.state === 'missing' || s.state === 'missing') return { state: 'missing', oiFallback: false };
  return { state: 'match', oiFallback: l.oiFallback || s.oiFallback };
}

export type FundingStabilityFilterState = 'match' | 'pending' | 'missing' | 'reject';

/** Strict 30d/7d settled-funding stability filter (with transparent 7d sampled fallback for Variational when allowVarSampled is enabled). */
export function evaluateFundingStabilityFilter(
  row: PerpetualSpread,
  filter: FundingStabilityFilter,
  scannerData: Pick<PerpetualScannerDataReport, 'history'> | null | undefined,
  now: number,
  varContext?: { varMeta?: VarPairMeta; varStatsLoaded?: boolean; varStatsWindow?: string | null },
): FundingStabilityFilterState {
  if (!filter.enabled) return 'match';
  if (row.long.exchange === 'variational' || row.short.exchange === 'variational') {
    if (!filter.allowVarSampled) return 'reject';
    if (filter.requirePositiveCurrent8h) {
      const long8h = normalizedFunding8h(row.long, now);
      const short8h = normalizedFunding8h(row.short, now);
      if (long8h === null || short8h === null || short8h - long8h <= 0) return 'reject';
    }
    if (varContext?.varStatsWindow !== '7d') {
      return varContext?.varStatsLoaded ? 'missing' : 'pending';
    }
    const meta = varContext?.varMeta;
    if (!meta || !meta.stability) {
      return varContext?.varStatsLoaded ? 'missing' : 'pending';
    }
    const st = meta.stability;
    if (!st.sufficient) return 'missing';
    if (meta.reversedAgainstRow || meta.flipped) return 'reject';
    if (st.grade !== 'high' && st.grade !== 'medium') return 'reject';
    if ((filter.requirePositiveNet30d || filter.requirePositiveNet7d) && (meta.orientedMeanDiffAnn === null || meta.orientedMeanDiffAnn <= 0)) {
      return 'reject';
    }
    if (filter.maxStdAnnPercent !== null) {
      if (st.stdDiff === null || !Number.isFinite(st.stdDiff)) return 'missing';
      if (st.stdDiff * 100 > filter.maxStdAnnPercent + 1e-9) return 'reject';
    }
    return 'match';
  }
  if (filter.requirePositiveCurrent8h) {
    const long8h = normalizedFunding8h(row.long, now);
    const short8h = normalizedFunding8h(row.short, now);
    if (long8h === null || short8h === null || short8h - long8h <= 0) return 'reject';
  }
  const s30 = scannerDataStabilityForRow(scannerData, row, 720, now);
  if (!s30 || s30.status === 'pending') return 'pending';
  if (s30.status !== 'ready' || !s30.metrics || s30.validDays !== 30) return 'missing';

  if (filter.requirePositiveNet30d && (s30.netPercent === null || s30.netPercent <= 0)) return 'reject';
  if (!matchesSettledDays(s30.metrics, 30, filter)) return 'reject';

  const need7d = filter.minPositiveRatio7d !== null || filter.requirePositiveNet7d;
  if (need7d) {
    const s7 = scannerDataStabilityForRow(scannerData, row, 168, now);
    if (!s7 || s7.status === 'pending') return 'pending';
    if (s7.status !== 'ready' || !s7.metrics || s7.validDays !== 7) return 'missing';
    if (filter.requirePositiveNet7d && (s7.netPercent === null || s7.netPercent <= 0)) return 'reject';
    if (!matchesSettledDays(s7.metrics, 7, filter)) return 'reject';
  }
  return 'match';
}

export function mergeTruthIntoFilters(filters: PerpetualFilters, truth: PerpetualTruthPreferences): PerpetualFilters {
  return {
    ...filters,
    excludeDelisting: truth.excludeDelisting,
    maxLegSpreadPercent: truth.maxLegSpreadPercent,
    maxMarkDeviationPercent: truth.maxMarkDeviationPercent,
    minTopBookUsd: truth.minTopBookUsd,
  };
}

export function isCrossExPreset(preset: TruthPresetId | null) {
  return preset === 'crossex-funding-20k' || preset === 'crossex-spread-20k';
}

// 场所与跨币开关可独立恢复。手选范围优先，旧标签不能授权再次覆盖筛选。
export function matchingTruthPreset(prefs: PerpetualTruthPreferences, filters: Pick<PerpetualFilters, 'exchanges' | 'crossCurrency'>) {
  if (!isCrossExPreset(prefs.activePreset)) return prefs;
  const expected = crossExPresetVenues(prefs.includeHyperliquidInCrossEx);
  const actual = filters.exchanges;
  return actual?.length === expected.length && expected.every(venue => actual.includes(venue))
    && filters.crossCurrency === prefs.includeHyperliquidInCrossEx ? prefs : { ...prefs, activePreset: null };
}

export function crossExPresetVenues(includeHyperliquid: boolean): string[] {
  return includeHyperliquid ? [...CROSSEX_ALL_VENUES] : [...CROSSEX_CORE_VENUES];
}

export function buildTruthPreset(
  preset: TruthPresetId,
  options: { targetNotional?: number; includeHyperliquid?: boolean; fundingMode?: boolean } = {},
): {
  filtersPatch: Partial<PerpetualFilters>;
  rangeInputs: ScannerRangeInputs;
  truthPatch: Partial<PerpetualTruthPreferences>;
} {
  const targetNotional = normalizeTargetNotional(options.targetNotional);
  const includeHyperliquid = options.includeHyperliquid === true;
  if (preset === 'curated-high-fdv-low-vol') {
    const fundingMode = options.fundingMode ?? true;
    return {
      filtersPatch: {
        exchanges: [...CURATED_PERPETUAL_EXCHANGES],
        pairMode: 'all',
        priceMode: 'book',
        crossCurrency: true,
        sortBy: fundingMode ? 'funding' : 'net',
        favoritesOnly: false,
      },
      rangeInputs: parseScannerRangeInputs(null),
      truthPatch: {
        activePreset: preset,
        targetNotional,
        excludeDelisting: true,
        maxLegSpreadPercent: null,
        maxMarkDeviationPercent: null,
        minTopBookUsd: null,
        minPersistenceSec: null,
        onlyDepthVerified: false,
        minFdvUsd: CURATED_DEFAULTS.minFdvUsd,
        maxMarketCapRank: CURATED_DEFAULTS.maxMarketCapRank,
        minWeakVolume24hUsd: CURATED_DEFAULTS.minVolume24hUsd,
        minWeakOiUsd: CURATED_DEFAULTS.minOiUsd,
        allowUnsupportedOiByVolume: CURATED_DEFAULTS.allowUnsupportedOiByVolume,
        fundingStability: { ...defaultCuratedFundingStabilityFilter },
      },
    };
  }
  if (preset === 'crossex-funding-20k') {
    return {
      filtersPatch: {
        exchanges: crossExPresetVenues(includeHyperliquid),
        pairMode: 'all',
        priceMode: 'book',
        crossCurrency: includeHyperliquid,
        sortBy: 'funding',
        favoritesOnly: false,
      },
      rangeInputs: parseScannerRangeInputs(null),
      truthPatch: {
        activePreset: preset,
        targetNotional,
        includeHyperliquidInCrossEx: includeHyperliquid,
        excludeDelisting: true,
        maxLegSpreadPercent: 0.25,
        maxMarkDeviationPercent: 0.6,
        minTopBookUsd: 3000,
        minPersistenceSec: 30,
        onlyDepthVerified: false,
        minFdvUsd: null,
        maxMarketCapRank: null,
        minWeakVolume24hUsd: null,
        minWeakOiUsd: null,
        fundingStability: { ...defaultStrictFundingStabilityFilter },
      },
    };
  }
  if (preset === 'crossex-spread-20k') {
    return {
      filtersPatch: {
        exchanges: crossExPresetVenues(includeHyperliquid),
        pairMode: 'all',
        priceMode: 'book',
        crossCurrency: includeHyperliquid,
        sortBy: 'net',
        favoritesOnly: false,
      },
      rangeInputs: parseScannerRangeInputs({ spread: { min: '0.05' } }),
      truthPatch: {
        activePreset: preset,
        targetNotional,
        includeHyperliquidInCrossEx: includeHyperliquid,
        excludeDelisting: true,
        maxLegSpreadPercent: 0.2,
        maxMarkDeviationPercent: 0.5,
        minTopBookUsd: 5000,
        minPersistenceSec: 15,
        onlyDepthVerified: false,
        minFdvUsd: null,
        maxMarketCapRank: null,
        minWeakVolume24hUsd: null,
        minWeakOiUsd: null,
        fundingStability: { ...defaultDisabledFundingStabilityFilter },
      },
    };
  }
  return {
    filtersPatch: {
      exchanges: null,
      pairMode: 'all',
      priceMode: 'book',
      crossCurrency: false,
      sortBy: 'funding',
      favoritesOnly: false,
    },
    rangeInputs: parseScannerRangeInputs(null),
    truthPatch: {
      activePreset: 'funding-20k',
      targetNotional,
      excludeDelisting: true,
      maxLegSpreadPercent: 0.3,
      maxMarkDeviationPercent: 0.8,
      minTopBookUsd: 2000,
      minPersistenceSec: 30,
      onlyDepthVerified: false,
      minFdvUsd: null,
      maxMarketCapRank: null,
      minWeakVolume24hUsd: null,
      minWeakOiUsd: null,
      fundingStability: { ...defaultStrictFundingStabilityFilter },
    },
  };
}

export type RowTruthState = 'match' | 'pending' | 'reject';

export function evaluateRowTruthState(
  row: PerpetualSpread,
  context: {
    truth: PerpetualTruthPreferences;
    fundingMode: boolean;
    qualityReport: PerpetualQualityReport | null;
    depthReport: PerpetualDepthVerifyReport | null;
    now: number;
    maxQualityAgeMs?: number;
  },
): RowTruthState {
  const { truth, fundingMode, qualityReport, depthReport, now, maxQualityAgeMs = 25_000 } = context;
  const key = perpetualSpreadKey(row);
  let pending = false;

  if (truth.minPersistenceSec !== null && truth.minPersistenceSec > 0) {
    if (row.long.exchange === 'variational' || row.short.exchange === 'variational') {
      return 'reject';
    }
    const shortTerm = pairQualityShortTerm(row, qualityReport);
    if (!shortTerm || shortTerm.samples === 0) {
      pending = true;
    } else if (!isShortTermFresh(shortTerm, now, maxQualityAgeMs, qualityReport?.generatedAt ?? null)) {
      return 'reject';
    } else {
      const ratio = fundingMode ? shortTerm.positiveFundingRatio : shortTerm.positiveSpreadRatio;
      if (ratio === null) {
        // E.g. cross-currency pair in spread mode without fresh server FX: do not hang in permanent pending.
        return 'reject';
      }
      const continuous = fundingMode ? shortTerm.continuousPositiveFundingSec : shortTerm.continuousPositiveSpreadSec;
      if (continuous < truth.minPersistenceSec) {
        // Still warming up during first observations: mark pending only if observed span < required threshold and all samples positive.
        if (shortTerm.samples < truth.minPersistenceSec && ratio === 1) pending = true;
        else return 'reject';
      }
    }
  }

  if (truth.onlyDepthVerified) {
    if (
      row.long.exchange === 'variational'
      || row.short.exchange === 'variational'
      || !AUTO_DEPTH_VERIFY_EXCHANGES.has(row.long.exchange)
      || !AUTO_DEPTH_VERIFY_EXCHANGES.has(row.short.exchange)
    ) {
      return 'reject';
    }
    const entry = depthReport?.items[key];
    if (!entry || entry.status === 'pending' || entry.status === 'deferred') {
      pending = true;
    } else if (entry.status !== 'verified' || (entry.expiresAt !== null && entry.expiresAt <= now)) {
      return 'reject';
    }
  }

  return pending ? 'pending' : 'match';
}

export function selectDepthVerifyPairs(args: {
  leadRows: readonly PerpetualSpread[];
  pageRows: readonly PerpetualSpread[];
  allRows: readonly PerpetualSpread[];
  onlyDepthVerified: boolean;
  depthReport: PerpetualDepthVerifyReport | null;
  now: number;
  limit?: number;
}): { base: string; longKey: string; shortKey: string }[] {
  const { leadRows, pageRows, allRows, onlyDepthVerified, depthReport, now, limit = 12 } = args;
  const out: { base: string; longKey: string; shortKey: string }[] = [];
  const seen = new Set<string>();
  const push = (row: PerpetualSpread) => {
    if (out.length >= limit) return;
    if (row.long.exchange === 'variational' || row.short.exchange === 'variational') return;
    if (!AUTO_DEPTH_VERIFY_EXCHANGES.has(row.long.exchange) || !AUTO_DEPTH_VERIFY_EXCHANGES.has(row.short.exchange)) return;
    const key = perpetualSpreadKey(row);
    if (seen.has(key)) return;
    const entry = depthReport?.items[key];
    if (entry) {
      if (entry.status === 'unsupported') return;
      if ((entry.status === 'insufficient' || entry.status === 'cooldown') && entry.cooldownUntil !== null && entry.cooldownUntil > now) {
        return;
      }
    }
    seen.add(key);
    out.push({ base: row.base, longKey: `${row.long.exchange}:${row.long.symbol}`, shortKey: `${row.short.exchange}:${row.short.symbol}` });
  };
  for (const row of leadRows) push(row);
  for (const row of pageRows) push(row);
  if (onlyDepthVerified || out.length < limit) {
    for (const row of allRows) {
      if (out.length >= limit) break;
      push(row);
    }
  }
  return out;
}

export function selectQualityPairs(args: {
  leadRows: readonly PerpetualSpread[];
  pageRows: readonly PerpetualSpread[];
  allRows: readonly PerpetualSpread[];
  truth: PerpetualTruthPreferences;
  fundingMode: boolean;
  qualityReport: PerpetualQualityReport | null;
  depthReport: PerpetualDepthVerifyReport | null;
  now: number;
  expanded: string | null;
  limit?: number;
}): { base: string; longKey: string; shortKey: string; longListedAt?: number | null; shortListedAt?: number | null; includeSeries?: boolean }[] {
  const { leadRows, pageRows, allRows, truth, fundingMode, qualityReport, depthReport, now, expanded, limit = 30 } = args;
  const merged: PerpetualSpread[] = [];
  const seen = new Set<string>();
  const filtering = truth.minPersistenceSec !== null && truth.minPersistenceSec > 0;
  const push = (row: PerpetualSpread, skipRejected: boolean) => {
    if (merged.length >= limit) return;
    if (row.long.exchange === 'variational' || row.short.exchange === 'variational') return;
    const key = perpetualSpreadKey(row);
    if (seen.has(key)) return;
    if (skipRejected && key !== expanded) {
      const state = evaluateRowTruthState(row, { truth, fundingMode, qualityReport, depthReport, now });
      if (state === 'reject') return;
    }
    seen.add(key);
    merged.push(row);
  };
  if (expanded) {
    const expandedRow = leadRows.find(r => perpetualSpreadKey(r) === expanded)
      ?? pageRows.find(r => perpetualSpreadKey(r) === expanded)
      ?? allRows.find(r => perpetualSpreadKey(r) === expanded);
    if (expandedRow) push(expandedRow, false);
  }
  for (const row of leadRows) push(row, filtering);
  for (const row of pageRows) push(row, filtering);
  if (filtering) {
    for (const row of allRows) {
      if (merged.length >= limit) break;
      push(row, true);
    }
    // Backfill remaining slots when total eligible candidates < limit so rejected rows can still recover.
    if (merged.length < limit) {
      for (const row of leadRows) push(row, false);
      for (const row of pageRows) push(row, false);
      for (const row of allRows) {
        if (merged.length >= limit) break;
        push(row, false);
      }
    }
  }
  return merged.map(row => ({
    base: row.base,
    longKey: `${row.long.exchange}:${row.long.symbol}`,
    shortKey: `${row.short.exchange}:${row.short.symbol}`,
    longListedAt: row.long.listedAt,
    shortListedAt: row.short.listedAt,
    ...(perpetualSpreadKey(row) === expanded ? { includeSeries: true } : {}),
  }));
}

export function formatNotionalTag(notional: number): string {
  if (!Number.isFinite(notional) || notional <= 0) return '2万U';
  if (notional >= 10_000 && notional % 1000 === 0) {
    const wan = notional / 10_000;
    return `${Number.isInteger(wan) ? wan : wan.toFixed(1)}万U`;
  }
  return `${Math.round(notional).toLocaleString('en-US')}U`;
}

export function formatCompactUsd(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return '—';
  if (value >= 1_000_000_000_000) return `$${(value / 1_000_000_000_000).toFixed(2)}T`;
  if (value >= 1_000_000_000) return `$${(value / 1_000_000_000).toFixed(2)}B`;
  if (value >= 1_000_000) return `$${(value / 1_000_000).toFixed(2)}M`;
  if (value >= 10_000) return `$${(value / 1_000).toFixed(1)}k`;
  if (value >= 1_000) return `$${(value / 1_000).toFixed(2)}k`;
  return `$${Math.round(value)}`;
}

export interface DepthSummaryView {
  status: PerpetualDepthVerifyEntry['status'] | 'idle';
  label: string;
  sublabel: string;
  tone: 'positive' | 'negative' | 'warning' | 'muted';
  title: string;
  breakEvenHours: number | null;
  net24hPct: number | null;
  totalCostPct: number | null;
}

export function summarizeDepthEntry(
  entry: PerpetualDepthVerifyEntry | undefined,
  row: Pick<PerpetualSpread, 'longTopNotionalUsd' | 'shortTopNotionalUsd'>,
  targetNotional: number,
  fundingMode: boolean,
  now: number,
): DepthSummaryView {
  const tag = formatNotionalTag(targetNotional);
  const minTop = typeof row.longTopNotionalUsd === 'number' && typeof row.shortTopNotionalUsd === 'number'
    ? Math.min(row.longTopNotionalUsd, row.shortTopNotionalUsd)
    : null;
  const topText = minTop !== null ? `一档 ${formatCompactUsd(minTop)}` : '点查深度';

  if (!entry) {
    return {
      status: 'idle',
      label: topText,
      sublabel: `${tag} 点查`,
      tone: 'muted',
      title: `点击按 ${targetNotional.toLocaleString('zh-CN')} USDT 查双腿 50 档开平深度`,
      breakEvenHours: null,
      net24hPct: null,
      totalCostPct: null,
    };
  }

  const stale = entry.status === 'verified' && entry.expiresAt !== null && entry.expiresAt <= now;
  const rt = entry.estimate?.roundTrip ?? null;

  if (entry.status === 'verified' && entry.estimate) {
    const breakEven = rt?.fundingBreakEvenHours ?? null;
    const net24h = rt?.net24hAfterRoundTripPct ?? null;
    const totalCost = rt?.totalCostPct ?? null;
    const entrySpread = entry.estimate.estimatedSpreadPct;
    const label = fundingMode
      ? breakEven !== null && Number.isFinite(breakEven)
        ? `回本 ${breakEven < 1 ? '<1h' : breakEven < 48 ? `${breakEven < 10 ? breakEven.toFixed(1) : Math.round(breakEven)}h` : `${(breakEven / 24).toFixed(1)}天`}`
        : totalCost !== null ? `成本 ${totalCost.toFixed(2)}%` : `${tag} 可吃`
      : entrySpread !== null ? `开仓 ${entrySpread >= 0 ? '+' : ''}${entrySpread.toFixed(3)}%` : `${tag} 可吃`;
    const sublabel = fundingMode
      ? net24h !== null
        ? `24h净 ${net24h >= 0 ? '+' : ''}${net24h.toFixed(2)}%${stale ? ' · 刷新中' : ''}`
        : totalCost !== null ? `往返 ${totalCost.toFixed(2)}%` : `${tag} 通过`
      : totalCost !== null ? `往返成本 ${totalCost.toFixed(2)}%` : `${tag} 通过`;
    const tone: DepthSummaryView['tone'] = stale
      ? 'muted'
      : fundingMode
        ? net24h !== null && net24h > 0 && (breakEven === null || breakEven <= 24) ? 'positive' : net24h !== null && net24h <= 0 ? 'warning' : 'muted'
        : totalCost !== null && entrySpread !== null && entrySpread > (rt?.roundTripFeePct ?? 0) ? 'positive' : 'warning';
    const parts = [
      `目标规模 ${entry.notional.toLocaleString('zh-CN')} USDT（公开 50 档开平同快照估算）`,
      entrySpread !== null ? `开仓价差 ${entrySpread.toFixed(3)}%` : '',
      rt?.exitSpreadPct !== null && rt?.exitSpreadPct !== undefined ? `立即平仓价差 ${rt.exitSpreadPct.toFixed(3)}%` : '',
      rt?.bookCostPct !== null && rt?.bookCostPct !== undefined ? `盘口往返损耗 ${rt.bookCostPct.toFixed(3)}%` : '',
      rt?.roundTripFeePct !== null && rt?.roundTripFeePct !== undefined ? `双腿往返手续费 ${rt.roundTripFeePct.toFixed(3)}%` : '',
      totalCost !== null ? `往返总成本 ${totalCost.toFixed(3)}%` : '',
      net24h !== null ? `24h 费差扣往返净估算 ${net24h >= 0 ? '+' : ''}${net24h.toFixed(3)}%` : '',
      ...(rt?.reasons ?? []),
    ].filter(Boolean);
    return { status: 'verified', label, sublabel, tone, title: parts.join('；'), breakEvenHours: breakEven, net24hPct: net24h, totalCostPct: totalCost };
  }

  if (entry.status === 'insufficient') {
    return {
      status: 'insufficient',
      label: '深度不足',
      sublabel: `不足 ${tag}`,
      tone: 'negative',
      title: entry.reason || `${targetNotional.toLocaleString('zh-CN')} USDT 公开 50 档开平深度不足`,
      breakEvenHours: null,
      net24hPct: null,
      totalCostPct: null,
    };
  }

  if (entry.status === 'unsupported') {
    return {
      status: 'unsupported',
      label: topText,
      sublabel: '手动点查',
      tone: 'muted',
      title: entry.reason || '该场所暂不支持后台自动深度，请点击进入详情手动查询',
      breakEvenHours: null,
      net24hPct: null,
      totalCostPct: null,
    };
  }

  if (entry.status === 'error' || entry.status === 'cooldown') {
    return {
      status: entry.status,
      label: topText,
      sublabel: '深度待重试',
      tone: 'warning',
      title: entry.reason || '后台深度读取限流或异常，冷却后自动重试',
      breakEvenHours: null,
      net24hPct: null,
      totalCostPct: null,
    };
  }

  return {
    status: entry.status,
    label: topText,
    sublabel: entry.status === 'deferred' ? '高负载延后' : `${tag} 核验中`,
    tone: 'muted',
    title: entry.reason || `正在后台按 ${targetNotional.toLocaleString('zh-CN')} USDT 核验双腿开平深度`,
    breakEvenHours: null,
    net24hPct: null,
    totalCostPct: null,
  };
}
