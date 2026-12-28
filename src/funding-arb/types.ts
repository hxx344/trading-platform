// 跨所资金费套利监控（fundingArb）共享类型、口径与纯计算模块（docs/funding-arb.md）。
// 零 node:* 依赖：供服务端采集/告警与前端懒加载页面共享类型与纯数学逻辑。
import type { FundingArbBasisProjection } from './basis.ts';
import { fundingRateExpiresAt } from '../vendor/perpetual-funding-period.ts';
import {
  CURATED_DEFAULTS,
  CURATED_EXCLUDED_VENUES,
  evaluateLegLiquidity,
  isOiSupportedVenue,
  matchesHighFdv,
} from '../vendor/perpetual-curated.ts';
import {
  DEFAULT_FUNDING_ARB_ECONOMICS,
  computeFundingArbEconomics,
  inspectDepth,
  type FundingArbEconomics,
  type FundingArbEconomicsOptions,
  type FundingArbEconomicsParams,
} from './economics.ts';
import {
  FUNDING_ARB_STRATEGY_BOUNDS,
  FUNDING_ARB_STRATEGY_DEFAULTS,
  FUNDING_ARB_STRATEGY_FILTERS,
  VAR_ZERO_RWA_MAX_LONG_ABS_ANN,
  VAR_ZERO_RWA_MIN_SHORT_ANN,
  VAR_ZERO_RWA_SHORT_VENUES,
  buildDualDexAdlSplitPlan,
  computeDualPositiveBreakdown,
  computeSpotPerpCapitalMetrics,
  computeSpotPerpCapitalRequired,
  computeVarZeroRwaBreakdown,
  isDualPositivePair,
  isExternalQuoteClosedOrFrozen,
  isFundingArbStrategyFilter,
  isSyntheticSpotVenue,
  isVarZeroRwaPair,
  normalizeStrategyParams,
  validateStrategyNumberParam,
  type DualPositiveBreakdown,
  type FundingArbAdlSplitLegInput,
  type FundingArbAdlSplitPlan,
  type FundingArbAdlSplitShortLeg,
  type FundingArbStrategyFilter,
  type FundingArbStrategyParams,
  type SpotPerpCapitalMetrics,
  type VarZeroRwaBreakdown,
} from './strategies.ts';

export {
  DEFAULT_FUNDING_ARB_ECONOMICS,
  FUNDING_ARB_STRATEGY_BOUNDS,
  FUNDING_ARB_STRATEGY_DEFAULTS,
  FUNDING_ARB_STRATEGY_FILTERS,
  VAR_ZERO_RWA_MAX_LONG_ABS_ANN,
  VAR_ZERO_RWA_MIN_SHORT_ANN,
  VAR_ZERO_RWA_SHORT_VENUES,
  buildDualDexAdlSplitPlan,
  computeDualPositiveBreakdown,
  computeSpotPerpCapitalMetrics,
  computeSpotPerpCapitalRequired,
  computeVarZeroRwaBreakdown,
  isDualPositivePair,
  isExternalQuoteClosedOrFrozen,
  isFundingArbStrategyFilter,
  isSyntheticSpotVenue,
  isVarZeroRwaPair,
  normalizeStrategyParams,
  validateStrategyNumberParam,
};
export type {
  DualPositiveBreakdown,
  FundingArbAdlSplitLegInput,
  FundingArbAdlSplitPlan,
  FundingArbAdlSplitShortLeg,
  FundingArbEconomics,
  FundingArbEconomicsOptions,
  FundingArbEconomicsParams,
  FundingArbStrategyFilter,
  FundingArbStrategyParams,
  SpotPerpCapitalMetrics,
  VarZeroRwaBreakdown,
};

export const FUNDING_ARB_VENUES = [
  { id: 'binance', name: 'Binance', kind: 'cex', settledSupported: true, corePerp: true },
  { id: 'bybit', name: 'Bybit', kind: 'cex', settledSupported: true, corePerp: true },
  { id: 'okx', name: 'OKX', kind: 'cex', settledSupported: true, corePerp: true },
  { id: 'bitget', name: 'Bitget', kind: 'cex', settledSupported: true, corePerp: true },
  { id: 'gate', name: 'Gate', kind: 'cex', settledSupported: true, corePerp: true },
  { id: 'hyperliquid', name: 'Hyperliquid', kind: 'dex', settledSupported: true, corePerp: true },
  { id: 'lighter', name: 'Lighter', kind: 'dex', settledSupported: true, corePerp: true },
  { id: 'aster', name: 'Aster', kind: 'dex', settledSupported: true, corePerp: true },
  { id: 'kraken', name: 'Kraken', kind: 'cex', settledSupported: true, corePerp: true },
  { id: 'rh-lighter', name: 'rh-Lighter', kind: 'dex', settledSupported: true, corePerp: true },
  { id: 'entropy', name: 'Entropy', kind: 'dex', settledSupported: true, corePerp: true },
  { id: 'variational', name: 'Variational', kind: 'dex', settledSupported: false, corePerp: true },
  { id: 'hl-xyz', name: 'HL XYZ', kind: 'dex', settledSupported: false, corePerp: false },
  { id: 'ostium', name: 'Ostium', kind: 'dex', settledSupported: false, corePerp: false },
  { id: 'hl-spot', name: 'HL Spot', kind: 'spot', settledSupported: false, corePerp: false },
  { id: 'hl-staked', name: 'HL Staked', kind: 'spot', settledSupported: false, corePerp: false },
] as const;

export const FUNDING_ARB_CORE_VENUES = FUNDING_ARB_VENUES.filter(v => v.corePerp);

/** 精选模式默认排除的场所（当前代码库中无 qfex / backpack）。 */
export const FUNDING_ARB_CURATED_EXCLUDE_VENUES: readonly FundingArbVenueId[] = Object.freeze(
  (CURATED_EXCLUDED_VENUES as readonly string[]).filter((id): id is FundingArbVenueId =>
    FUNDING_ARB_VENUES.some(v => v.id === id),
  ),
);

/** 精选模式默认保留的 11 家核心永续场所（排除 Kraken）。 */
export const FUNDING_ARB_CURATED_VENUES: readonly FundingArbCoreVenueId[] = Object.freeze(
  FUNDING_ARB_CORE_VENUES
    .map(v => v.id)
    .filter(id => !(FUNDING_ARB_CURATED_EXCLUDE_VENUES as readonly string[]).includes(id)),
);

export type FundingArbVenueId = typeof FUNDING_ARB_VENUES[number]['id'];
export type FundingArbCoreVenueId = Extract<typeof FUNDING_ARB_VENUES[number], { corePerp: true }>['id'];
export type FundingArbVenueKind = 'cex' | 'dex' | 'spot';
export type FundingArbCategory = 'crypto' | 'equity';
export type FundingArbWindow = '24h' | '3d' | '7d' | '30d';
export type FundingArbHours = 24 | 72 | 168 | 720;
export type FundingArbExecMode = 'taker' | 'maker';
export type FundingArbVarTier = 'base' | '1k' | '100k';
export type FundingArbPaybackBasis = 'hist' | 'current';
export type FundingArbMetricBasis = 'settled' | 'hist' | 'current';
export type FundingArbSettledStatus = 'ready' | 'pending' | 'partial' | 'stale' | 'error' | 'unsupported' | 'unavailable';
export type FundingArbStabilitySource = 'settled' | 'sampled';
export type FundingArbViewMode = 'bestPerAsset' | 'allPairs';
export type FundingArbSortKey = 'netDesc' | 'gapDesc' | 'histGapDesc' | 'paybackAsc' | 'stabilityDesc' | 'openSpreadDesc' | 'qualityDesc';
export type FundingArbStabilityFilter = 'all' | 'high' | 'medium_plus' | 'sufficient';
export type FundingArbStabilityGrade = 'high' | 'medium' | 'low' | 'insufficient';
export type FundingArbDominantDir = 'positive' | 'negative' | 'flat';
export type FundingArbMarketStatus = 'open' | 'closed' | 'unknown';

export const FUNDING_ARB_BASIS_LABEL: Readonly<Record<FundingArbMetricBasis, string>> = {
  settled: '已结算均值',
  hist: '本地采样均值',
  current: '实时费差',
};

export const FUNDING_ARB_VENUE_IDS: readonly FundingArbVenueId[] = FUNDING_ARB_VENUES.map(v => v.id);
const VENUE_SET = new Set<string>(FUNDING_ARB_VENUE_IDS);
export const VENUE_META_MAP: ReadonlyMap<FundingArbVenueId, typeof FUNDING_ARB_VENUES[number]> = new Map(
  FUNDING_ARB_VENUES.map(v => [v.id, v]),
);
export const VENUE_ORDER_MAP: ReadonlyMap<string, number> = new Map(
  FUNDING_ARB_VENUES.map((v, i) => [v.id, i]),
);
export const FUNDING_ARB_VENUE_COUNT = FUNDING_ARB_VENUES.length;
const VENUE_INDEX_LOOKUP: Readonly<Record<FundingArbVenueId, number>> = Object.freeze(
  Object.assign(
    Object.create(null) as Record<FundingArbVenueId, number>,
    Object.fromEntries(FUNDING_ARB_VENUES.map((v, i) => [v.id, i])),
  ),
);
export function venueIndexOf(venue: FundingArbVenueId): number {
  return VENUE_INDEX_LOOKUP[venue] ?? -1;
}

export function isFundingArbVenueId(value: unknown): value is FundingArbVenueId {
  return typeof value === 'string' && VENUE_SET.has(value);
}

const CORE_VENUE_SET = new Set<string>(FUNDING_ARB_CORE_VENUES.map(v => v.id));
export function isCoreFundingArbVenueId(value: unknown): value is FundingArbCoreVenueId {
  return typeof value === 'string' && CORE_VENUE_SET.has(value);
}

export function venueDisplayName(venue: string): string {
  return VENUE_META_MAP.get(venue as FundingArbVenueId)?.name ?? venue;
}

export const FUNDING_ARB_MAX_WATCHLIST = 50;
export const FUNDING_ARB_STEP_MINUTES = 15;
export const FUNDING_ARB_STEP_MS = FUNDING_ARB_STEP_MINUTES * 60_000;
export const FUNDING_ARB_RETENTION_DAYS = 8;
export const FUNDING_ARB_RETENTION_MS = FUNDING_ARB_RETENTION_DAYS * 24 * 3_600_000;
export const FUNDING_ARB_DOMINANT_DIR_MIN_ABS = 0.01;
export const FUNDING_ARB_FLIP_DEADBAND_ABS = 0.005;
export const FUNDING_ARB_MID_RATIO_MIN = 0.5;
export const FUNDING_ARB_MID_RATIO_MAX = 2.0;
export const FUNDING_ARB_EXTERNAL_FUNDING_STALE_MS = 300_000;
export const FUNDING_ARB_EXTERNAL_BOOK_STALE_MS = 60_000;
export const FUNDING_ARB_VAR_SNAPSHOT_STALE_MS = 90_000;
export const FUNDING_ARB_VAR_QUOTE_STALE_MS = 10 * 60_000;
export const FUNDING_ARB_MAX_FUTURE_SKEW_MS = 5_000;

export interface FundingArbWindowRule {
  window: FundingArbWindow;
  hours: FundingArbHours;
  ms: number;
  minSamples: number;
  minSpanHours: number;
  maxHighFlips: number;
  maxMediumFlips: number;
}

export const FUNDING_ARB_WINDOW_RULES: Readonly<Record<FundingArbWindow, FundingArbWindowRule>> = {
  '24h': { window: '24h', hours: 24, ms: 24 * 3_600_000, minSamples: 16, minSpanHours: 4, maxHighFlips: 1, maxMediumFlips: 4 },
  '3d': { window: '3d', hours: 72, ms: 72 * 3_600_000, minSamples: 48, minSpanHours: 12, maxHighFlips: 1, maxMediumFlips: 4 },
  '7d': { window: '7d', hours: 168, ms: 168 * 3_600_000, minSamples: 96, minSpanHours: 24, maxHighFlips: 2, maxMediumFlips: 6 },
  '30d': { window: '30d', hours: 720, ms: 30 * 24 * 3_600_000, minSamples: 30, minSpanHours: 648, maxHighFlips: 4, maxMediumFlips: 10 },
};

/** 本地 15m 采样最多保留 8 天：30d 视图下用于协方差/基差或不支持已结算历史场所的透明回退窗口为 7d。 */
export function sampledWindowFor(window: FundingArbWindow): '24h' | '3d' | '7d' {
  return window === '30d' ? '7d' : window;
}

export function isFundingArbWindow(value: unknown): value is FundingArbWindow {
  return value === '24h' || value === '3d' || value === '7d' || value === '30d';
}

export function windowForHours(hours: FundingArbHours): FundingArbWindow {
  if (hours === 24) return '24h';
  if (hours === 72) return '3d';
  if (hours === 168) return '7d';
  return '30d';
}

export function isFundingArbHours(value: unknown): value is FundingArbHours {
  return value === 24 || value === 72 || value === 168 || value === 720;
}

export function isFundingArbExecMode(value: unknown): value is FundingArbExecMode {
  return value === 'taker' || value === 'maker';
}

export function isFundingArbVarTier(value: unknown): value is FundingArbVarTier {
  return value === 'base' || value === '1k' || value === '100k';
}

export function isFundingArbPaybackBasis(value: unknown): value is FundingArbPaybackBasis {
  return value === 'hist' || value === 'current';
}

export function isFundingArbViewMode(value: unknown): value is FundingArbViewMode {
  return value === 'bestPerAsset' || value === 'allPairs';
}

export function isFundingArbSortKey(value: unknown): value is FundingArbSortKey {
  return value === 'netDesc'
    || value === 'gapDesc'
    || value === 'histGapDesc'
    || value === 'paybackAsc'
    || value === 'stabilityDesc'
    || value === 'openSpreadDesc'
    || value === 'qualityDesc';
}

export function isFundingArbStabilityFilter(value: unknown): value is FundingArbStabilityFilter {
  return value === 'all' || value === 'high' || value === 'medium_plus' || value === 'sufficient';
}

export function isFundingArbCategory(value: unknown): value is FundingArbCategory {
  return value === 'crypto' || value === 'equity';
}

const ASSET_KEY_RE = /^(crypto|equity):([A-Z0-9._-]{1,32})$/;

export function parseAssetKey(raw: string): { assetKey: string; category: FundingArbCategory; symbol: string } | null {
  const clean = raw.trim();
  const idx = clean.indexOf(':');
  if (idx <= 0) return null;
  const cat = clean.slice(0, idx).toLowerCase();
  const sym = clean.slice(idx + 1).trim().toUpperCase();
  const normalized = `${cat}:${sym}`;
  const match = ASSET_KEY_RE.exec(normalized);
  if (!match) return null;
  return {
    assetKey: normalized,
    category: match[1] as FundingArbCategory,
    symbol: match[2]!,
  };
}

export interface VarTierQuoteNumbers {
  bid: number;
  ask: number;
  spreadBps: number;
}

export interface FundingArbVenueLeg {
  assetKey: string;
  symbol: string;
  category: FundingArbCategory;
  venue: FundingArbVenueId;
  contractSymbol: string;
  quoteCurrency: string;
  monitorBase?: string | null;
  historyIdentity?: string | null;
  listedAt?: number | null;
  annualized: number;
  rate: number | null;
  intervalHours: number | null;
  nextFundingAt: number | null;
  nextFundingAtUpdatedAt?: number;
  fundingVenueAt?: number;
  fundingAt: number;
  bid: number | null;
  ask: number | null;
  mark: number | null;
  bidAskAt: number | null;
  /** 仅有点差而无 bid/ask（如 public_rest / var_screener）时的盘口来源时间，供读取时重新判龄。 */
  spreadAt?: number | null;
  /** 标记价格来源时间，供读取时重新判龄。 */
  markAt?: number | null;
  spreadBps: number | null;
  spread1kBps: number | null;
  spread100kBps: number | null;
  varQuotes: {
    base: VarTierQuoteNumbers | null;
    size1k: VarTierQuoteNumbers | null;
    size100k: VarTierQuoteNumbers | null;
  } | null;
  takerFeeBps: number | null;
  marketStatus: FundingArbMarketStatus;
  volume24hUsd: number | null;
  openInterestUsd: number | null;
  scaled: boolean;
}

export interface FundingArbVenueHealth {
  id: FundingArbVenueId;
  name: string;
  kind: FundingArbVenueKind;
  ok: boolean;
  source: 'monitor' | 'public_rest' | 'var_directory' | 'var_screener' | 'hl_spot' | 'none';
  count: number;
  updatedAt: number | null;
  error: string | null;
}

export interface FundingArbMarketSnapshot {
  capturedAt: number;
  monitorSource: 'monitor' | 'public_rest' | 'idle';
  varSource: 'var_directory' | 'var_screener' | 'none';
  venues: FundingArbVenueHealth[];
  byAsset: Map<string, FundingArbVenueLeg[]>;
}

export interface FundingArbPairStability {
  window: FundingArbWindow;
  source?: FundingArbStabilitySource;
  stepHours?: number;
  samples: number;
  spanHours: number;
  coveragePct?: number;
  missingSamples?: number;
  maxGapHours?: number;
  shortSample?: boolean;
  meanLongAnn: number;
  meanShortAnn: number;
  meanDiff: number;
  medianDiff: number;
  stdDiff: number | null;
  iqrDiff: number | null;
  minDiff: number;
  maxDiff: number;
  dominantDir: FundingArbDominantDir;
  sameDirPct: number | null;
  flips: number;
  sufficient: boolean;
  grade: FundingArbStabilityGrade;
  directionFlipped: boolean;
  latestAt: number;
}

export interface FundingArbCostEstimate {
  execMode: FundingArbExecMode;
  varTier: FundingArbVarTier;
  longSpreadBps: number | null;
  shortSpreadBps: number | null;
  longFeeBps: number | null;
  shortFeeBps: number | null;
  roundTripBps: number | null;
  complete: boolean;
  missingNote: string | null;
  paybackBasis: FundingArbPaybackBasis;
  paybackBasisUsed: FundingArbMetricBasis | null;
  paybackDays: number | null;
}

export interface FundingArbBookSpread {
  openSpreadBps: number | null;
  closeSpreadBps: number | null;
  longMid: number | null;
  shortMid: number | null;
  crossCurrency: boolean;
  ratioGuarded: boolean;
  note: string | null;
}

/** 两腿 24h 成交量与持仓量（稳定币计价按美元量级）。只对当页前列、自选与详情读取，其余行不附带。 */
export interface FundingArbPairLiquidity {
  longVolume24hUsd: number | null;
  shortVolume24hUsd: number | null;
  longOpenInterestUsd: number | null;
  shortOpenInterestUsd: number | null;
  /** 单腿目标金额占较小一腿 24h 成交量的百分比，任一腿缺数时为 null。 */
  notionalPctOfVolume: number | null;
}

export interface FundingArbRowFundamentals {
  marketCapRank: number | null;
  fdvUsd: number | null;
  marketCapUsd: number | null;
  updatedAt: number | null;
}

export interface FundingArbRowLiquidityMeta {
  longOiSupported: boolean;
  shortOiSupported: boolean;
  passedByVolumeFallback: boolean;
}

export interface FundingArbFundamentalsStatus {
  ready: boolean;
  count: number;
  error: string | null;
}

export type PairFundamentalsLookup = (
  symbol: string,
  category: FundingArbCategory,
) => FundingArbRowFundamentals | null;

export type PairLegLiquidityLookup = (
  leg: FundingArbVenueLeg,
) => { openInterestUsd: number | null; volume24hUsd: number | null } | null;

export interface FundingArbOpportunityRow {
  /** 仅在分页后和详情补齐。 */
  basis?: FundingArbBasisProjection;
  trend?: Record<6 | 24 | 72 | 168 | 720, number | null>;
  liquidity?: FundingArbPairLiquidity;
  fundamentals?: FundingArbRowFundamentals | null;
  liquidityMeta?: FundingArbRowLiquidityMeta;
  assetKey: string;
  symbol: string;
  category: FundingArbCategory;
  longVenue: FundingArbVenueId;
  shortVenue: FundingArbVenueId;
  longSymbol: string;
  shortSymbol: string;
  longQuoteCurrency: string;
  shortQuoteCurrency: string;
  longBid: number | null;
  longAsk: number | null;
  shortBid: number | null;
  shortAsk: number | null;
  longBidAskAt: number | null;
  shortBidAskAt: number | null;
  longFundingAt: number;
  shortFundingAt: number;
  longAnn: number;
  shortAnn: number;
  netAnn: number;
  rate8hPct: number;
  dailyBps: number;
  longIntervalHours: number | null;
  shortIntervalHours: number | null;
  longNextFundingAt: number | null;
  shortNextFundingAt: number | null;
  longMarketStatus: FundingArbMarketStatus;
  shortMarketStatus: FundingArbMarketStatus;
  anyClosed: boolean;
  historyMeanAnn: number | null;
  historySource: 'settled' | 'sampled' | null;
  historyAsOf: number | null;
  settledStatus: FundingArbSettledStatus;
  stability: FundingArbPairStability | null;
  cost: FundingArbCostEstimate;
  book: FundingArbBookSpread;
  economics: FundingArbEconomics;
  venueCount: number;
  watchedId: string | null;
  longScaled: boolean;
  shortScaled: boolean;
  /** 策略 2A：多空双腿同时收息（shortAnn > 0 && longAnn < 0，不含期现合成腿）。 */
  dualPositive?: boolean;
  dualPositiveMetrics?: DualPositiveBreakdown | null;
  /** 策略 2A：Variational 0.0% RWA（|longAnn| <= 0.01%）配对 hl-xyz / entropy / lighter 高正费率空腿（零 loss_refund）。 */
  varZeroRwa?: boolean;
  varZeroRwaMetrics?: VarZeroRwaBreakdown | null;
  /** 策略 5A：HyperCore 现货 / 节点质押（hl-spot / hl-staked）合成期现套利组合。 */
  spotPerp?: boolean;
  spotPerpMetrics?: SpotPerpCapitalMetrics | null;
}

export interface FundingArbBetterLegRecommendation {
  replaceSide: 'long' | 'short' | 'both';
  targetLongVenue: FundingArbVenueId;
  targetShortVenue: FundingArbVenueId;
  targetNetAnn: number;
  targetMeanDiff: number | null;
  targetGrade: FundingArbStabilityGrade | null;
  targetStabilitySource?: FundingArbStabilitySource | null;
  liftAnn: number;
  liftBasis: FundingArbMetricBasis;
  switchCostBps: number | null;
  switchPaybackDays: number | null;
  costComplete: boolean;
  note: string | null;
}

export interface WatchlistPairRecord {
  longIdentity?: string | null;
  shortIdentity?: string | null;
  /** 组合身份修订代次：更换标的、多空场所或合约身份时单调递增，隔离旧组合告警状态与事件键。 */
  alertEpoch?: number;
  id: string;
  assetKey: string;
  symbol: string;
  category: FundingArbCategory;
  longVenue: FundingArbVenueId;
  shortVenue: FundingArbVenueId;
  note: string;
  alertEnabled: boolean;
  minGapAnnPct: number | null;
  openSpreadTargetBps: number | null;
  closeSpreadTargetBps: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface WatchlistPairEvalView {
  record: WatchlistPairRecord;
  status: 'ok' | 'missing_leg' | 'closed' | 'stale';
  statusNote: string | null;
  opportunity: FundingArbOpportunityRow | null;
  betterLeg: FundingArbBetterLegRecommendation | null;
}

export interface FundingArbHistoryMeta {
  persisted: boolean;
  hydrating: boolean;
  stepMinutes: number;
  retentionDays: number;
  oldestBucketAt: number | null;
  latestBucketAt: number | null;
  legSeriesCount: number;
  error: string | null;
}

export interface FundingArbStateQuery extends FundingArbEconomicsParams {
  viewMode: FundingArbViewMode;
  window: FundingArbWindow;
  execMode: FundingArbExecMode;
  varTier: FundingArbVarTier;
  paybackBasis: FundingArbPaybackBasis;
  category: 'all' | FundingArbCategory;
  venue: 'all' | FundingArbVenueId;
  /** 可选白名单：非空时要求多空双腿均在该场所集合内。 */
  venues?: FundingArbVenueId[];
  /** 可选黑名单：多空任一腿命中则排除。 */
  excludeVenues?: FundingArbVenueId[];
  /** 可选估值门槛（USD）：加密货币要求 FDV/市值 >= minFdvUsd（与 maxRank 同开时取 OR）。 */
  minFdvUsd?: number | null;
  /** 可选市值排名门槛：加密货币要求 marketCapRank <= maxRank（与 minFdvUsd 同开时取 OR）。 */
  maxRank?: number | null;
  /** 可选弱腿最低 24h 成交额（USD，双腿均须满足）。 */
  minVolume24hUsd?: number | null;
  /** 可选弱腿最低持仓量 OI（USD）。 */
  minOiUsd?: number | null;
  /** 无合约 OI 的现货合成腿（`hl-spot` / `hl-staked`）是否允许按 24h 成交额 >= max(minVol, minOi) 兜底核验并显式标注。 */
  allowUnsupportedOiByVolume?: boolean;
  /** 可选最大费差年化标准差（%，如 10 表示 <= 10%，缺失或不足严格不通过）。 */
  maxStdAnnPct?: number | null;
  /** 是否剔除当前方向相对历史主导方向已反转的组合。 */
  excludeFlipped?: boolean;
  strategy?: FundingArbStrategyFilter;
  perpLeverage?: number;
  spotUsdcBufferPct?: number;
  stakedHypeAprPct?: number;
  adlSplitMinUsd?: number;
  stability: FundingArbStabilityFilter;
  minGapAnnPct: number | null;
  maxPaybackDays: number | null;
  search: string;
  sort: FundingArbSortKey;
  page: number;
  pageSize: number;
}

export const FUNDING_ARB_CURATED_QUERY: Readonly<Partial<FundingArbStateQuery>> = Object.freeze({
  category: 'crypto',
  window: '30d',
  sort: 'qualityDesc',
  stability: 'medium_plus',
  excludeVenues: [...FUNDING_ARB_CURATED_EXCLUDE_VENUES],
  minFdvUsd: CURATED_DEFAULTS.minFdvUsd,
  maxRank: CURATED_DEFAULTS.maxMarketCapRank,
  minVolume24hUsd: CURATED_DEFAULTS.minVolume24hUsd,
  minOiUsd: CURATED_DEFAULTS.minOiUsd,
  allowUnsupportedOiByVolume: CURATED_DEFAULTS.allowUnsupportedOiByVolume,
  maxStdAnnPct: CURATED_DEFAULTS.maxStdAnnPct,
  excludeFlipped: true,
});

export const DEFAULT_FUNDING_ARB_QUERY: FundingArbStateQuery = {
  ...DEFAULT_FUNDING_ARB_ECONOMICS,
  ...FUNDING_ARB_STRATEGY_DEFAULTS,
  viewMode: 'bestPerAsset',
  window: '24h',
  execMode: 'taker',
  varTier: '1k',
  paybackBasis: 'hist',
  category: 'all',
  venue: 'all',
  stability: 'all',
  minGapAnnPct: null,
  maxPaybackDays: null,
  search: '',
  sort: 'netDesc',
  page: 1,
  pageSize: 50,
};

export interface FundingArbKpiSummary {
  multiVenueAssets: number;
  totalCandidatePairs: number;
  highStabilityPairs: number;
  strongGapPairs: number;
  bestNetAnn: number | null;
  bestPairLabel: string | null;
  watchlistCount: number;
  watchlistAlertCount: number;
}

export const SHORT_REASONS = ['new', 'limit', 'missing', 'stale', 'unknown'] as const;
export type ShortReason = typeof SHORT_REASONS[number];
export type BackfillFilter = 'failed' | 'gaps' | 'short' | 'limited' | 'recheck' | ShortReason;
export interface BackfillQuery {
  venue: FundingArbVenueId | 'all';
  filter: BackfillFilter;
  page: number;
  /** 单份合约有多段缺口时单独翻页。 */
  symbol?: string;
  gapPage?: number;
}
export interface BackfillGap {
  from: number;
  to: number;
  interval: number | null;
  count: number | null;
  reason: string;
  checks: number | null;
  nextAt: number | null;
}
export interface BackfillIssue {
  venue: FundingArbVenueId;
  symbol: string;
  base: string;
  listedAt: number | null;
  from: number | null;
  to: number | null;
  short?: ShortReason;
  limited: boolean;
  probeAt?: number;
  recheck?: string;
  failures: { stage: string; reason: string; count: number; nextAt: number; token: string | null; queued: boolean }[];
  gaps: BackfillGap[];
  gapTotal: number;
  gapPage: number;
  gapPages: number;
  active: boolean;
}
export interface BackfillDetails {
  breakdown?: Pick<FundingArbBackfillVenue, 'scanned' | 'scannedWithout30d' | 'shortReasons'>;
  at: number;
  total: number;
  page: number;
  pages: number;
  items: BackfillIssue[];
}
export interface BackfillRetry { venue: FundingArbVenueId; symbol: string; token: string; requestId: string }
export interface BackfillRetryResult { queued: true; nextAt: number }

export interface FundingArbBackfillVenue {
  id: FundingArbVenueId;
  market: number;
  queued: number;
  scanned: number;
  covered30d: number;
  scannedWithout30d: number;
  failed: number;
  unsupported: number;
  /** 已查近 32 天或上市以来的合约数 / 全部支持合约数。 */
  progress: number | null;
  status: 'unsupported' | 'unavailable' | 'offline' | 'unqueued' | 'measuring' | 'running'
    | 'cooldown' | 'stalled' | 'retry' | 'scanned' | 'stale' | 'archiving' | 'incremental';
  etaMs: number | null;
  active?: number;
  waiting?: number;
  unavailable?: number;
  archived?: number;
  limited?: number;
  gaps?: number;
  archiveEtaMs?: number | null;
  etaCount?: number;
  archiveEtaCount?: number;
  recentBlocked?: number;
  archiveBlocked?: number;
  shortReasons?: Record<ShortReason, number>;
  recheck?: number;
  records?: number;
}

export interface FundingArbBackfill {
  diagnostics?: boolean;
  catalogs?: { received: number; expected: number; missing: FundingArbVenueId[] };
  available: boolean;
  venues: FundingArbBackfillVenue[];
  total?: FundingArbBackfillVenue;
  storageError?: string;
}

export interface FundingArbStateView {
  backfill: FundingArbBackfill;
  tracking: import('./tracking.ts').FundingArbTrackingReport;
  fundamentalsStatus?: FundingArbFundamentalsStatus;
  generatedAt: number;
  capturedAt: number | null;
  writeEpoch: number;
  monitorSource: 'monitor' | 'public_rest' | 'idle';
  varSource: 'var_directory' | 'var_screener' | 'none';
  venues: FundingArbVenueHealth[];
  historyMeta: FundingArbHistoryMeta;
  kpi: FundingArbKpiSummary;
  query: FundingArbStateQuery;
  totalFiltered: number;
  totalPages: number;
  rows: FundingArbOpportunityRow[];
  watchlist: WatchlistPairEvalView[];
  storageAvailable: boolean;
  storageError: string | null;
}

export interface FundingArbHistoryPoint {
  at: number;
  longAnn: number;
  shortAnn: number;
  diffAnn: number;
}

export interface FundingArbSettledLegView {
  venue: FundingArbVenueId;
  symbol: string;
  asOf: number | null;
  status: 'ready' | 'pending' | 'partial' | 'stale' | 'error' | 'unsupported';
  reason: string;
  count24h: number;
  count3d: number;
  count7d: number;
  sum24hPct: number | null;
  sum3dPct: number | null;
  sum7dPct: number | null;
  ann24h: number | null;
  ann3d: number | null;
  ann7d: number | null;
  fetchedAt: number | null;
}

export interface FundingArbSettledSummaryView {
  status: 'ready' | 'partial' | 'pending' | 'unsupported' | 'unavailable';
  note: string;
  long: FundingArbSettledLegView;
  short: FundingArbSettledLegView;
  net24hPct: number | null;
  net3dPct: number | null;
  net7dPct: number | null;
  netAnn24h: number | null;
  netAnn3d: number | null;
  netAnn7d: number | null;
}

export interface FundingArbVenueMatrixRow {
  venue: FundingArbVenueId;
  venueName: string;
  kind: FundingArbVenueKind;
  contractSymbol: string;
  quoteCurrency: string;
  annualized: number;
  rate: number | null;
  intervalHours: number | null;
  nextFundingAt: number | null;
  bid: number | null;
  ask: number | null;
  mark: number | null;
  spreadBps: number | null;
  spread1kBps: number | null;
  spread100kBps: number | null;
  takerFeeBps: number | null;
  marketStatus: FundingArbMarketStatus;
  volume24hUsd: number | null;
  openInterestUsd: number | null;
  fundingAt: number;
  bidAskAt: number | null;
  scaled: boolean;
  /** 费率仍可核对，但盘口或市场状态不支持实时选腿。 */
  pauseReason?: string;
  validUntil?: number;
}

/** 仅供详情矩阵定位，不含可复用的行情数据。 */
export interface FundingArbPausedVenue {
  venue: FundingArbVenueId;
  contractSymbol: string;
  quoteCurrency: string;
  position: number;
  reason: string;
}

export interface FundingArbDetailView {
  tracking: import('./tracking.ts').FundingArbTrackingDetail | null;
  depth: import('../vendor/perpetual-execution.ts').PerpetualDepthEstimate | null;
  generatedAt: number;
  capturedAt: number | null;
  assetKey: string;
  symbol: string;
  category: FundingArbCategory;
  hours: FundingArbHours;
  window: FundingArbWindow;
  execMode: FundingArbExecMode;
  varTier: FundingArbVarTier;
  paybackBasis: FundingArbPaybackBasis;
  legs: FundingArbVenueMatrixRow[];
  pausedVenues?: FundingArbPausedVenue[];
  selectedPair: FundingArbOpportunityRow | null;
  betterLeg: FundingArbBetterLegRecommendation | null;
  history: {
    stepMinutes: number;
    persisted: boolean;
    points: FundingArbHistoryPoint[];
    stability: FundingArbPairStability | null;
  };
  settled: FundingArbSettledSummaryView | null;
  watchlistMatches: WatchlistPairRecord[];
  /** 策略 5A 当前生效的期现与抗 ADL 分仓参数。 */
  strategyParams?: FundingArbStrategyParams;
  /** 策略 5A：单标的名义 >= adlSplitMinUsd 且 HL 与 Lighter 均有可用流动性时的 50/50 双所空单抗 ADL 分仓方案。 */
  adlSplitPlan?: FundingArbAdlSplitPlan | null;
}

export interface FundingArbRefreshResult {
  ok: true;
  refreshed: boolean;
  cooldownRemainingMs: number;
  capturedAt: number | null;
  venuesOnline: number;
  multiVenueAssets: number;
}

export const WATCH_ALERT_RULE_KINDS = ['narrow', 'flip', 'better', 'open', 'close'] as const;

export function watchRuleKeys(id: string): string[] {
  return WATCH_ALERT_RULE_KINDS.map(kind => `watch:${kind}:${id}`);
}

export function legIdentity(leg: Pick<FundingArbVenueLeg,
  'assetKey' | 'venue' | 'contractSymbol' | 'quoteCurrency' | 'scaled' | 'historyIdentity' | 'listedAt'>): string {
  return JSON.stringify([leg.assetKey, leg.venue, leg.contractSymbol, leg.quoteCurrency, leg.scaled,
    leg.historyIdentity === undefined ? '' : leg.historyIdentity, leg.listedAt ?? null]);
}

/** 自选记录的不可变组合作用域：绑定标的、双腿场所、合约身份及修订代次。 */
export function watchRuleScope(
  rec: Pick<WatchlistPairRecord, 'assetKey' | 'longVenue' | 'shortVenue' | 'longIdentity' | 'shortIdentity' | 'alertEpoch'>,
  row?: Pick<FundingArbOpportunityRow, 'assetKey' | 'longVenue' | 'shortVenue' | 'longSymbol' | 'shortSymbol' | 'longQuoteCurrency' | 'shortQuoteCurrency' | 'longScaled' | 'shortScaled'>,
): string {
  const longId = rec.longIdentity ?? (row
    ? JSON.stringify([row.assetKey, row.longVenue, row.longSymbol, row.longQuoteCurrency, row.longScaled])
    : null);
  const shortId = rec.shortIdentity ?? (row
    ? JSON.stringify([row.assetKey, row.shortVenue, row.shortSymbol, row.shortQuoteCurrency, row.shortScaled])
    : null);
  return JSON.stringify([
    rec.assetKey,
    rec.longVenue,
    rec.shortVenue,
    longId,
    shortId,
    rec.alertEpoch ?? 1,
  ]);
}

export const round6 = (v: number): number => Math.round(v * 1_000_000) / 1_000_000;
export const round4 = (v: number): number => Math.round(v * 10_000) / 10_000;
export const round2 = (v: number): number => Math.round(v * 100) / 100;
export const round1 = (v: number): number => Math.round(v * 10) / 10;

export function fundingArbBucketFloor(at: number): number {
  return Math.floor(at / FUNDING_ARB_STEP_MS) * FUNDING_ARB_STEP_MS;
}

function quantile(sorted: ArrayLike<number>, q: number): number {
  const n = sorted.length;
  if (n === 1) return sorted[0]!;
  const pos = (n - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo]!;
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo);
}

let stabilityDiffScratch = new Float64Array(1024);

function acquireDiffScratch(n: number): Float64Array {
  if (n > stabilityDiffScratch.length) {
    let cap = stabilityDiffScratch.length;
    while (cap < n) cap <<= 1;
    stabilityDiffScratch = new Float64Array(cap);
  }
  return stabilityDiffScratch;
}

function quickselect(arr: Float64Array, left: number, right: number, k: number): number {
  let l = left;
  let r = right;
  while (r > l) {
    if (r - l <= 1) {
      if (arr[l]! > arr[r]!) {
        const tmp = arr[l]!;
        arr[l] = arr[r]!;
        arr[r] = tmp;
      }
      return arr[k]!;
    }
    const mid = (l + r) >>> 1;
    let a = arr[l]!;
    let b = arr[mid]!;
    let c = arr[r]!;
    if (a > b) { arr[l] = b; arr[mid] = a; const t = a; a = b; b = t; }
    if (a > c) { arr[l] = c; arr[r] = a; c = a; }
    if (b > c) { arr[mid] = c; arr[r] = b; b = c; }
    arr[mid] = arr[l + 1]!;
    arr[l + 1] = b;
    const pivot = b;
    let i = l + 1;
    let j = r;
    for (;;) {
      do { i++; } while (arr[i]! < pivot);
      do { j--; } while (arr[j]! > pivot);
      if (i > j) break;
      const tmp = arr[i]!;
      arr[i] = arr[j]!;
      arr[j] = tmp;
    }
    arr[l + 1] = arr[j]!;
    arr[j] = pivot;
    if (j >= k) r = j - 1;
    if (j <= k) l = i;
  }
  return arr[k]!;
}

function minInRange(arr: Float64Array, from: number, to: number): number {
  let m = arr[from]!;
  for (let i = from + 1; i <= to; i++) {
    const v = arr[i]!;
    if (v < m) m = v;
  }
  return m;
}

function interpolateAt(vLo: number, vHi: number, pos: number, lo: number): number {
  return vLo + (vHi - vLo) * (pos - lo);
}

function computeMedianAndIqrInPlace(buf: Float64Array, n: number, allFinite: boolean): { medianDiff: number; iqrDiff: number | null } {
  if (n === 1) {
    return { medianDiff: round6(buf[0]!), iqrDiff: null };
  }
  if (!allFinite || n < 8) {
    const view = buf.subarray(0, n);
    view.sort();
    const medianDiff = round6(quantile(view, 0.5));
    const iqrDiff = n >= 4 ? round6(quantile(view, 0.75) - quantile(view, 0.25)) : null;
    return { medianDiff, iqrDiff };
  }
  const pos50 = (n - 1) * 0.5;
  const lo50 = Math.floor(pos50);
  const hi50 = Math.ceil(pos50);
  const vLo50 = quickselect(buf, 0, n - 1, lo50);
  const vHi50 = hi50 === lo50 ? vLo50 : minInRange(buf, lo50 + 1, n - 1);
  const medianDiff = round6(lo50 === hi50 ? vLo50 : interpolateAt(vLo50, vHi50, pos50, lo50));

  const pos25 = (n - 1) * 0.25;
  const lo25 = Math.floor(pos25);
  const hi25 = Math.ceil(pos25);
  const vLo25 = quickselect(buf, 0, lo50 - 1, lo25);
  const vHi25 = hi25 === lo25 ? vLo25 : minInRange(buf, lo25 + 1, lo50);
  const q25 = lo25 === hi25 ? vLo25 : interpolateAt(vLo25, vHi25, pos25, lo25);

  const pos75 = (n - 1) * 0.75;
  const lo75 = Math.floor(pos75);
  const hi75 = Math.ceil(pos75);
  const vLo75 = quickselect(buf, lo50 + 1, n - 1, lo75);
  const vHi75 = hi75 === lo75 ? vLo75 : minInRange(buf, lo75 + 1, n - 1);
  const q75 = lo75 === hi75 ? vLo75 : interpolateAt(vLo75, vHi75, pos75, lo75);

  return { medianDiff, iqrDiff: round6(q75 - q25) };
}

function finalizePairStability(
  n: number,
  sumLong: number,
  sumShort: number,
  sumDiff: number,
  minDiff: number,
  maxDiff: number,
  flips: number,
  posCount: number,
  negCount: number,
  maxGapMs: number,
  firstAt: number,
  lastAt: number,
  diffs: Float64Array,
  window: FundingArbWindow,
  currentNetAnn: number | null,
  opts?: PairStabilityComputeOptions,
): FundingArbPairStability {
  const rule = FUNDING_ARB_WINDOW_RULES[window];
  const source: FundingArbStabilitySource = opts?.source ?? 'sampled';
  const stepHours = opts?.stepHours ?? FUNDING_ARB_STEP_MINUTES / 60;
  const minSamples = opts?.minSamples ?? rule.minSamples;

  const meanLongAnn = round6(sumLong / n);
  const meanShortAnn = round6(sumShort / n);
  const meanDiffRaw = sumDiff / n;
  const meanDiff = round6(meanDiffRaw);

  let stdDiff: number | null = null;
  if (n >= 2) {
    let sq = 0;
    for (let i = 0; i < n; i++) {
      const delta = diffs[i]! - meanDiffRaw;
      sq += delta * delta;
    }
    stdDiff = round6(Math.sqrt(sq / (n - 1)));
  }

  const { medianDiff, iqrDiff } = computeMedianAndIqrInPlace(diffs, n, Number.isFinite(sumDiff));

  const spanHours = opts?.spanHoursOverride !== undefined
    ? round1(Math.max(0, opts.spanHoursOverride))
    : round1(Math.max(0, lastAt - firstAt) / 3_600_000);

  let dominantDir: FundingArbDominantDir = 'flat';
  if (meanDiff >= FUNDING_ARB_DOMINANT_DIR_MIN_ABS) dominantDir = 'positive';
  else if (meanDiff <= -FUNDING_ARB_DOMINANT_DIR_MIN_ABS) dominantDir = 'negative';

  let sameDirPct: number | null = null;
  if (dominantDir !== 'flat') {
    const same = dominantDir === 'positive' ? posCount : negCount;
    sameDirPct = round1((same / n) * 100);
  }

  const expected = Math.ceil(rule.hours / stepHours) + (source === 'sampled' ? 1 : 0);
  const coveragePct = round1(Math.min(n / expected, 1) * 100);
  const end = opts?.refBucketAt ?? lastAt;
  const leadingGapMs = source === 'sampled' ? Math.max(0, firstAt - (end - rule.ms)) : 0;
  const trailingGapMs = source === 'sampled' ? Math.max(0, end - lastAt) : 0;
  const maxGapHours = round2(Math.max(leadingGapMs, maxGapMs, trailingGapMs) / 3_600_000);
  const shortSample = n < expected * 0.8 || maxGapHours > 2;
  const sufficient = n >= minSamples && spanHours >= rule.minSpanHours
    && (window === '24h' ? Math.max(maxGapMs, trailingGapMs) <= 2 * 3_600_000 : !shortSample);
  let grade: FundingArbStabilityGrade = 'insufficient';
  if (sufficient) {
    const absMean = Math.abs(meanDiff);
    if (
      dominantDir !== 'flat'
      && sameDirPct !== null
      && sameDirPct >= 90
      && flips <= rule.maxHighFlips
      && absMean >= 0.05
      && stdDiff !== null
      && stdDiff <= absMean * 0.6
    ) {
      grade = 'high';
    } else if (
      dominantDir !== 'flat'
      && sameDirPct !== null
      && sameDirPct >= 75
      && flips <= rule.maxMediumFlips
      && absMean >= 0.03
    ) {
      grade = 'medium';
    } else {
      grade = 'low';
    }
  }

  const directionFlipped = isDirectionFlipped(dominantDir, currentNetAnn);

  return {
    window,
    source,
    stepHours,
    samples: n,
    spanHours,
    coveragePct,
    missingSamples: Math.max(0, expected - n),
    maxGapHours,
    shortSample,
    meanLongAnn,
    meanShortAnn,
    meanDiff,
    medianDiff,
    stdDiff,
    iqrDiff,
    minDiff: round6(minDiff),
    maxDiff: round6(maxDiff),
    dominantDir,
    sameDirPct,
    flips,
    sufficient,
    grade,
    directionFlipped,
    latestAt: lastAt,
  };
}

export interface StabilitySampleInput {
  at: number;
  longAnn: number;
  shortAnn: number;
}

export interface PairStabilityComputeOptions {
  source?: FundingArbStabilitySource;
  refBucketAt?: number;
  stepHours?: number;
  minSamples?: number;
  spanHoursOverride?: number;
}

/**
 * 计算任意有序对 (longVenue, shortVenue) 的带符号历史资金费差稳定性统计。
 * 所有均值/中位数/标准差/翻号基于 d_i = shortAnn - longAnn。
 */
export function computePairStabilityFromArrays(
  ats: ArrayLike<number>,
  longAnns: ArrayLike<number>,
  shortAnns: ArrayLike<number>,
  n: number,
  window: FundingArbWindow,
  currentNetAnn: number | null = null,
  opts?: PairStabilityComputeOptions,
): FundingArbPairStability | null {
  if (n <= 0) return null;
  const stepHours = opts?.stepHours ?? FUNDING_ARB_STEP_MINUTES / 60;
  const stepMs = stepHours * 3_600_000;

  let sumLong = 0;
  let sumShort = 0;
  let sumDiff = 0;
  let minDiff = Infinity;
  let maxDiff = -Infinity;
  const diffs = acquireDiffScratch(n);
  let lastSign: 1 | -1 | 0 = 0;
  let flips = 0;
  let posCount = 0;
  let negCount = 0;
  let maxGapMs = 0;

  for (let i = 0; i < n; i++) {
    if (i > 0) {
      const gap = ats[i]! - ats[i - 1]! - stepMs;
      if (gap > maxGapMs) maxGapMs = gap;
    }
    const la = longAnns[i]!;
    const sa = shortAnns[i]!;
    const rawD = sa - la;
    const d = Math.abs(rawD) <= 1e-12 ? 0 : rawD;
    sumLong += la;
    sumShort += sa;
    sumDiff += d;
    diffs[i] = d;
    if (d < minDiff) minDiff = d;
    if (d > maxDiff) maxDiff = d;
    if (d > 0) posCount++;
    else if (d < 0) negCount++;
    if (d >= FUNDING_ARB_FLIP_DEADBAND_ABS) {
      if (lastSign === -1) flips++;
      lastSign = 1;
    } else if (d <= -FUNDING_ARB_FLIP_DEADBAND_ABS) {
      if (lastSign === 1) flips++;
      lastSign = -1;
    }
  }

  return finalizePairStability(
    n,
    sumLong,
    sumShort,
    sumDiff,
    minDiff,
    maxDiff,
    flips,
    posCount,
    negCount,
    maxGapMs,
    ats[0]!,
    ats[n - 1]!,
    diffs,
    window,
    currentNetAnn,
    opts,
  );
}

/**
 * Vectorized 15m grid pair stability calculator: intersects two pre-bucketed venue rows via
 * either a dense contiguous loop (when both legs cover all grid slots) or bitwise 32-bit word AND,
 * with zero per-pair array allocations.
 */
export function computePairStabilityFromGrid(
  rates: Float64Array,
  offLong: number,
  offShort: number,
  masks: Uint32Array,
  maskOffLong: number,
  maskOffShort: number,
  wordCount: number,
  isDenseBoth: boolean,
  gridLen: number,
  cutoff: number,
  refBucketAt: number,
  window: FundingArbWindow,
): FundingArbPairStability | null {
  const diffs = acquireDiffScratch(gridLen);
  let n = 0;
  let sumLong = 0;
  let sumShort = 0;
  let sumDiff = 0;
  let minDiff = Infinity;
  let maxDiff = -Infinity;
  let lastSign: 1 | -1 | 0 = 0;
  let flips = 0;
  let posCount = 0;
  let negCount = 0;
  let firstSlot = -1;
  let prevSlot = -1;
  let maxGapSlots = 0;

  if (isDenseBoth) {
    n = gridLen;
    firstSlot = 0;
    prevSlot = gridLen - 1;
    for (let s = 0; s < gridLen; s++) {
      const la = rates[offLong + s]!;
      const sa = rates[offShort + s]!;
      const rawD = sa - la;
      const d = Math.abs(rawD) <= 1e-12 ? 0 : rawD;
      sumLong += la;
      sumShort += sa;
      sumDiff += d;
      diffs[s] = d;
      if (d < minDiff) minDiff = d;
      if (d > maxDiff) maxDiff = d;
      if (d > 0) posCount++;
      else if (d < 0) negCount++;
      if (d >= FUNDING_ARB_FLIP_DEADBAND_ABS) {
        if (lastSign === -1) flips++;
        lastSign = 1;
      } else if (d <= -FUNDING_ARB_FLIP_DEADBAND_ABS) {
        if (lastSign === 1) flips++;
        lastSign = -1;
      }
    }
  } else {
    for (let w = 0; w < wordCount; w++) {
      let word = masks[maskOffLong + w]! & masks[maskOffShort + w]!;
      if (word === 0) continue;
      const baseSlot = w << 5;
      if (word === -1) {
        if (firstSlot === -1) {
          firstSlot = baseSlot;
        } else {
          const gapSlots = baseSlot - prevSlot - 1;
          if (gapSlots > maxGapSlots) maxGapSlots = gapSlots;
        }
        const endSlot = baseSlot + 32;
        prevSlot = endSlot - 1;
        for (let slot = baseSlot; slot < endSlot; slot++) {
          const la = rates[offLong + slot]!;
          const sa = rates[offShort + slot]!;
          const rawD = sa - la;
          const d = Math.abs(rawD) <= 1e-12 ? 0 : rawD;
          sumLong += la;
          sumShort += sa;
          sumDiff += d;
          diffs[n++] = d;
          if (d < minDiff) minDiff = d;
          if (d > maxDiff) maxDiff = d;
          if (d > 0) posCount++;
          else if (d < 0) negCount++;
          if (d >= FUNDING_ARB_FLIP_DEADBAND_ABS) {
            if (lastSign === -1) flips++;
            lastSign = 1;
          } else if (d <= -FUNDING_ARB_FLIP_DEADBAND_ABS) {
            if (lastSign === 1) flips++;
            lastSign = -1;
          }
        }
        continue;
      }
      while (word !== 0) {
        const lsb = word & -word;
        const slot = baseSlot + (31 - Math.clz32(lsb));
        word ^= lsb;
        if (firstSlot === -1) {
          firstSlot = slot;
        } else {
          const gapSlots = slot - prevSlot - 1;
          if (gapSlots > maxGapSlots) maxGapSlots = gapSlots;
        }
        prevSlot = slot;
        const la = rates[offLong + slot]!;
        const sa = rates[offShort + slot]!;
        const rawD = sa - la;
        const d = Math.abs(rawD) <= 1e-12 ? 0 : rawD;
        sumLong += la;
        sumShort += sa;
        sumDiff += d;
        diffs[n++] = d;
        if (d < minDiff) minDiff = d;
        if (d > maxDiff) maxDiff = d;
        if (d > 0) posCount++;
        else if (d < 0) negCount++;
        if (d >= FUNDING_ARB_FLIP_DEADBAND_ABS) {
          if (lastSign === -1) flips++;
          lastSign = 1;
        } else if (d <= -FUNDING_ARB_FLIP_DEADBAND_ABS) {
          if (lastSign === 1) flips++;
          lastSign = -1;
        }
      }
    }
    if (n === 0) return null;
  }

  return finalizePairStability(
    n,
    sumLong,
    sumShort,
    sumDiff,
    minDiff,
    maxDiff,
    flips,
    posCount,
    negCount,
    maxGapSlots * FUNDING_ARB_STEP_MS,
    cutoff + firstSlot * FUNDING_ARB_STEP_MS,
    cutoff + prevSlot * FUNDING_ARB_STEP_MS,
    diffs,
    window,
    null,
    { refBucketAt },
  );
}

export function isDirectionFlipped(dominantDir: FundingArbDominantDir, currentNetAnn: number | null): boolean {
  if (currentNetAnn === null || !Number.isFinite(currentNetAnn)) return false;
  if (dominantDir === 'positive' && currentNetAnn <= -FUNDING_ARB_FLIP_DEADBAND_ABS) return true;
  if (dominantDir === 'negative' && currentNetAnn >= FUNDING_ARB_FLIP_DEADBAND_ABS) return true;
  return false;
}

export function invertPairStability(
  stats: FundingArbPairStability,
  currentNetAnn: number | null = null,
): FundingArbPairStability {
  const dominantDir: FundingArbDominantDir = stats.dominantDir === 'positive'
    ? 'negative'
    : stats.dominantDir === 'negative'
      ? 'positive'
      : 'flat';
  return {
    ...stats,
    meanLongAnn: stats.meanShortAnn,
    meanShortAnn: stats.meanLongAnn,
    meanDiff: stats.meanDiff === 0 ? 0 : -stats.meanDiff,
    medianDiff: stats.medianDiff === 0 ? 0 : -stats.medianDiff,
    minDiff: stats.maxDiff === 0 ? 0 : -stats.maxDiff,
    maxDiff: stats.minDiff === 0 ? 0 : -stats.minDiff,
    dominantDir,
    directionFlipped: isDirectionFlipped(dominantDir, currentNetAnn),
  };
}

export function attachCurrentDirectionFlip(
  stats: FundingArbPairStability | null,
  currentNetAnn: number | null,
): FundingArbPairStability | null {
  if (!stats) return null;
  const flipped = isDirectionFlipped(stats.dominantDir, currentNetAnn);
  return flipped === stats.directionFlipped ? stats : { ...stats, directionFlipped: flipped };
}

export function selectLegSpreadBps(leg: FundingArbVenueLeg, varTier: FundingArbVarTier): number | null {
  if (leg.venue !== 'variational') return leg.spreadBps;
  if (leg.varQuotes) return varQuote(leg, varTier)?.spreadBps ?? null;
  return varTier === 'base' ? leg.spreadBps : varTier === '1k' ? leg.spread1kBps : leg.spread100kBps;
}

function varQuote(leg: FundingArbVenueLeg, tier: FundingArbVarTier) {
  return tier === 'base' ? leg.varQuotes?.base : tier === '1k' ? leg.varQuotes?.size1k : leg.varQuotes?.size100k;
}

export function selectLegBidAsk(
  leg: FundingArbVenueLeg,
  varTier: FundingArbVarTier,
): { bid: number | null; ask: number | null } {
  if (leg.venue !== 'variational') return { bid: leg.bid, ask: leg.ask };
  const tier = varQuote(leg, varTier);
  return { bid: tier?.bid ?? null, ask: tier?.ask ?? null };
}

/** 计算单腿往返（开+平）成本 bp（不含外部滑点）。 */
export function computeLegRoundTripCostBps(
  leg: FundingArbVenueLeg,
  execMode: FundingArbExecMode,
  varTier: FundingArbVarTier,
): { spreadBps: number | null; feeBps: number | null; totalBps: number | null; missingReason: string | null } {
  if (execMode === 'maker') {
    return { spreadBps: 0, feeBps: 0, totalBps: 0, missingReason: null };
  }
  const spreadBps = selectLegSpreadBps(leg, varTier);
  if (leg.venue === 'variational') {
    if (spreadBps === null) {
      return { spreadBps: null, feeBps: 0, totalBps: null, missingReason: `Variational 缺 ${varTier} 档点差` };
    }
    return { spreadBps: round2(spreadBps), feeBps: 0, totalBps: round2(spreadBps), missingReason: null };
  }
  const feeBps = leg.takerFeeBps;
  const missing: string[] = [];
  if (spreadBps === null) missing.push(`${venueDisplayName(leg.venue)} 缺实时盘口点差`);
  if (feeBps === null) missing.push(`${venueDisplayName(leg.venue)} 缺公开 Taker 费率`);
  if (missing.length > 0) {
    return { spreadBps, feeBps, totalBps: null, missingReason: missing.join('；') };
  }
  return {
    spreadBps: round2(spreadBps!),
    feeBps: round2(feeBps!),
    totalBps: round2(spreadBps! + 2 * feeBps!),
    missingReason: null,
  };
}

export function isFundingArbTimestampFresh(
  ts: number | null | undefined,
  now: number,
  maxAgeMs: number,
): ts is number {
  return typeof ts === 'number'
    && Number.isFinite(ts)
    && ts > 0
    && ts <= now + FUNDING_ARB_MAX_FUTURE_SKEW_MS
    && now - ts <= maxAgeMs;
}

export function legFundingStaleMs(venue: FundingArbVenueId): number {
  return venue === 'variational' ? FUNDING_ARB_VAR_SNAPSHOT_STALE_MS : FUNDING_ARB_EXTERNAL_FUNDING_STALE_MS;
}

export function legBookStaleMs(venue: FundingArbVenueId): number {
  return venue === 'variational' ? FUNDING_ARB_VAR_QUOTE_STALE_MS : FUNDING_ARB_EXTERNAL_BOOK_STALE_MS;
}

export function isLegFundingFresh(leg: FundingArbVenueLeg, now: number): boolean {
  return isFundingArbTimestampFresh(leg.fundingAt, now, legFundingStaleMs(leg.venue))
    && (isSyntheticSpotVenue(leg.venue) || now < fundingRateExpiresAt(leg.fundingAt, leg.intervalHours, leg.nextFundingAt, leg.nextFundingAtUpdatedAt, leg.fundingVenueAt));
}

export function legBookTimestamp(leg: FundingArbVenueLeg): number | null {
  if (leg.bidAskAt !== null) return leg.bidAskAt;
  if (leg.spreadAt !== undefined) return leg.spreadAt;
  if (leg.spreadBps !== null || leg.spread1kBps !== null || leg.spread100kBps !== null || leg.varQuotes !== null) {
    return leg.fundingAt;
  }
  return null;
}

export function isLegBookFresh(leg: FundingArbVenueLeg, now: number): boolean {
  const ts = legBookTimestamp(leg);
  return ts !== null && isFundingArbTimestampFresh(ts, now, legBookStaleMs(leg.venue));
}

/** 仅按真实源时间剥离已过期或未来超前的盘口/点差/标记价，绝不改动原对象或 fundingAt。 */
export function stripExpiredLegFields(leg: FundingArbVenueLeg, now: number): FundingArbVenueLeg {
  const hasBookData = leg.bid !== null || leg.ask !== null || leg.bidAskAt !== null
    || leg.spreadBps !== null || leg.spread1kBps !== null || leg.spread100kBps !== null
    || leg.varQuotes !== null || leg.spreadAt != null;
  const dropBook = hasBookData && !isLegBookFresh(leg, now);
  const markTs = leg.markAt !== undefined ? leg.markAt : leg.fundingAt;
  const dropMark = leg.mark !== null && !isFundingArbTimestampFresh(markTs, now, legFundingStaleMs(leg.venue));
  if (!dropBook && !dropMark) return leg;
  return {
    ...leg,
    ...(dropBook ? {
      bid: null,
      ask: null,
      bidAskAt: null,
      spreadAt: null,
      spreadBps: null,
      spread1kBps: null,
      spread100kBps: null,
      varQuotes: null,
    } : null),
    ...(dropMark ? { mark: null, markAt: null } : null),
  };
}

/** 读取时按真实来源期限重新判龄单腿：资金费过期/超前返回 null，盘口过期只清空盘口字段。 */
export function reageLegAt(leg: FundingArbVenueLeg, now: number): FundingArbVenueLeg | null {
  if (!isLegFundingFresh(leg, now)) return null;
  return stripExpiredLegFields(leg, now);
}

/** 读取时按真实来源期限重新判龄整份快照：保留原 capturedAt，绝不用读取时刻续鲜。 */
export function reageSnapshot(snapshot: FundingArbMarketSnapshot, now: number): FundingArbMarketSnapshot {
  let changed = false;
  outer: for (const legs of snapshot.byAsset.values()) {
    for (const leg of legs) {
      if (reageLegAt(leg, now) !== leg) {
        changed = true;
        break outer;
      }
    }
  }
  if (!changed) return snapshot;
  const byAsset = new Map<string, FundingArbVenueLeg[]>();
  const counts = new Map<FundingArbVenueId, number>();
  for (const [assetKey, legs] of snapshot.byAsset) {
    const aged: FundingArbVenueLeg[] = [];
    for (const leg of legs) {
      const next = reageLegAt(leg, now);
      if (!next) continue;
      aged.push(next);
      counts.set(next.venue, (counts.get(next.venue) ?? 0) + 1);
    }
    if (aged.length > 0) byAsset.set(assetKey, aged);
  }
  const venues = snapshot.venues.map(v => {
    const count = counts.get(v.id) ?? 0;
    if (count > 0) return count === v.count ? v : { ...v, count, ok: true };
    if (!v.ok && v.count === 0) return v;
    return {
      ...v,
      ok: false,
      source: 'none' as const,
      count: 0,
      error: v.error ?? (v.id === 'variational' ? 'Variational 快照已过期' : '资金费数据已过期'),
    };
  });
  return {
    ...snapshot,
    venues,
    byAsset,
  };
}

export function computePairCostEstimate(
  longLeg: FundingArbVenueLeg,
  shortLeg: FundingArbVenueLeg,
  netAnn: number,
  stability: FundingArbPairStability | null,
  execMode: FundingArbExecMode,
  varTier: FundingArbVarTier,
  paybackBasis: FundingArbPaybackBasis,
  settledAnn: number | null = null,
  fundingFresh = true,
): FundingArbCostEstimate {
  const longCost = computeLegRoundTripCostBps(longLeg, execMode, varTier);
  const shortCost = computeLegRoundTripCostBps(shortLeg, execMode, varTier);
  const missingReasons: string[] = [];
  if (longCost.missingReason) missingReasons.push(longCost.missingReason);
  if (shortCost.missingReason) missingReasons.push(shortCost.missingReason);

  const complete = longCost.totalBps !== null && shortCost.totalBps !== null;
  const roundTripBps = complete ? round2(longCost.totalBps! + shortCost.totalBps!) : null;

  let basisAnn: number | null = fundingFresh ? netAnn : null;
  let paybackBasisUsed: FundingArbMetricBasis | null = fundingFresh ? 'current' : null;
  if (paybackBasis === 'hist' && settledAnn !== null) {
    basisAnn = settledAnn;
    paybackBasisUsed = 'settled';
  } else if (paybackBasis === 'hist' && stability?.sufficient) {
    basisAnn = stability.meanDiff;
    paybackBasisUsed = 'hist';
  }

  let paybackDays: number | null = null;
  if (complete && roundTripBps !== null && basisAnn !== null && basisAnn > 0) {
    if (roundTripBps === 0) {
      paybackDays = 0;
    } else {
      const days = (roundTripBps / 10_000) / (basisAnn / 365);
      paybackDays = Number.isFinite(days) && days >= 0 ? round2(days) : null;
    }
  }

  return {
    execMode,
    varTier,
    longSpreadBps: longCost.spreadBps,
    shortSpreadBps: shortCost.spreadBps,
    longFeeBps: longCost.feeBps,
    shortFeeBps: shortCost.feeBps,
    roundTripBps,
    complete,
    missingNote: missingReasons.length > 0 ? missingReasons.join('；') : null,
    paybackBasis,
    paybackBasisUsed,
    paybackDays,
  };
}

export function computeOpenCloseSpread(
  longLeg: FundingArbVenueLeg,
  shortLeg: FundingArbVenueLeg,
  varTier: FundingArbVarTier,
): FundingArbBookSpread {
  const crossCurrency = longLeg.quoteCurrency !== shortLeg.quoteCurrency;
  const longBa = selectLegBidAsk(longLeg, varTier);
  const shortBa = selectLegBidAsk(shortLeg, varTier);
  const skewed = longLeg.bidAskAt !== null && shortLeg.bidAskAt !== null
    && Math.abs(longLeg.bidAskAt - shortLeg.bidAskAt) > 5_000;

  if (
    longBa.bid === null || longBa.ask === null || shortBa.bid === null || shortBa.ask === null
    || longBa.bid <= 0 || longBa.ask < longBa.bid || shortBa.bid <= 0 || shortBa.ask < shortBa.bid
    || skewed || longLeg.bidAskAt === null || shortLeg.bidAskAt === null
  ) {
    return {
      openSpreadBps: null,
      closeSpreadBps: null,
      longMid: null,
      shortMid: null,
      crossCurrency,
      ratioGuarded: false,
      note: skewed ? '双腿盘口时间相差超过 5 秒' : '缺少双腿新鲜盘口买卖价',
    };
  }

  const longMid = (longBa.bid + longBa.ask) / 2;
  const shortMid = (shortBa.bid + shortBa.ask) / 2;
  const ratio = shortMid / longMid;
  if (!Number.isFinite(ratio) || ratio < FUNDING_ARB_MID_RATIO_MIN || ratio > FUNDING_ARB_MID_RATIO_MAX) {
    return {
      openSpreadBps: null,
      closeSpreadBps: null,
      longMid: round6(longMid),
      shortMid: round6(shortMid),
      crossCurrency,
      ratioGuarded: true,
      note: '双腿标的价格量级异常（超出 0.5x–2.0x 防护），已隐藏基差',
    };
  }

  const midRef = (longMid + shortMid) / 2;
  const openSpreadBps = round2(((shortBa.bid - longBa.ask) / midRef) * 10_000);
  const closeSpreadBps = round2(((longBa.bid - shortBa.ask) / midRef) * 10_000);

  return {
    openSpreadBps: Number.isFinite(openSpreadBps) ? openSpreadBps : null,
    closeSpreadBps: Number.isFinite(closeSpreadBps) ? closeSpreadBps : null,
    longMid: round6(longMid),
    shortMid: round6(shortMid),
    crossCurrency,
    ratioGuarded: false,
    note: crossCurrency ? `跨计价币（${longLeg.quoteCurrency}/${shortLeg.quoteCurrency}）未扣汇率偏离` : null,
  };
}

export type PairStabilityLookup = (
  assetKey: string,
  longVenue: FundingArbVenueId,
  shortVenue: FundingArbVenueId,
  window: FundingArbWindow,
) => FundingArbPairStability | null;

export interface PairSettledLookupResult {
  ann: number;
  longAnn?: number;
  shortAnn?: number;
  asOf: number;
  stability?: FundingArbPairStability | null;
}

/** 仅返回双腿均覆盖指定窗口的已结算净年化（及可选已结算稳定度）。 */
export type PairSettledLookup = (
  long: FundingArbVenueLeg,
  short: FundingArbVenueLeg,
  window: FundingArbWindow,
  through?: number,
) => PairSettledLookupResult | null;

/** 返回指定组合在指定窗口的已结算历史状态（列表透出“回补中 / 历史不足 / 暂不支持”等区分）。 */
export type PairSettledStatusLookup = (
  long: FundingArbVenueLeg,
  short: FundingArbVenueLeg,
  window: FundingArbWindow,
) => FundingArbSettledStatus;

/** 换腿比较必须在原组合和替代组合的共同窗口内进行，否则共用腿的新增结算也会被计为提升。 */
export function comparableSettlements(
  lookup: PairSettledLookup | undefined, window: FundingArbWindow,
  currentLong: FundingArbVenueLeg, currentShort: FundingArbVenueLeg,
  targetLong: FundingArbVenueLeg, targetShort: FundingArbVenueLeg,
) {
  if (!lookup) return null;
  let current = lookup(currentLong, currentShort, window);
  if (!current) return null;
  const target = lookup(targetLong, targetShort, window, current.asOf);
  if (!target) return null;
  if (target.asOf < current.asOf) current = lookup(currentLong, currentShort, window, target.asOf);
  return current?.asOf === target.asOf ? { current: current.ann, target: target.ann } : null;
}

/**
 * 解析双腿在指定窗口的已结算与本地采样稳定度：
 * - 非 30d 窗口：同时查 settled 与本地同窗采样；
 * - 30d 窗口：若任一腿为官方无公开已结算历史的场所（如 Variational / HL XYZ / 现货合成腿），
 *   透明回退 7d 本地 15m 采样（stability.window 诚实标为 '7d'，source = 'sampled'）；
 *   若双腿均支持已结算历史，不静默回退 7d 采样，严格要求 30d 已结算历史就绪。
 */
function lookupPairLocalStability(
  lookupStability: PairStabilityLookup | undefined,
  assetKey: string,
  longVenue: FundingArbVenueId,
  shortVenue: FundingArbVenueId,
  window: FundingArbWindow,
): FundingArbPairStability | null {
  if (!lookupStability) return null;
  if (window !== '30d') {
    return lookupStability(assetKey, longVenue, shortVenue, window);
  }
  const longSettled = VENUE_META_MAP.get(longVenue)?.settledSupported ?? false;
  const shortSettled = VENUE_META_MAP.get(shortVenue)?.settledSupported ?? false;
  if (longSettled && shortSettled) return null;
  return lookupStability(assetKey, longVenue, shortVenue, '7d');
}

function qualityRankFromParts(
  anyClosed: boolean,
  costComplete: boolean,
  openSpreadBps: number | null,
  dirFlipped: boolean,
  historyMeanAnn: number | null,
  depthStatus: FundingArbEconomics['depthStatus'],
  stability: FundingArbPairStability | null,
  netUsd: number | null,
): number {
  if (
    anyClosed
    || !costComplete
    || openSpreadBps === null
    || dirFlipped
    || (historyMeanAnn !== null && historyMeanAnn <= 0)
    || depthStatus === 'stale'
    || depthStatus === 'insufficient'
  ) {
    return 0;
  }
  if (
    stability?.sufficient
    && (stability.grade === 'high' || stability.grade === 'medium')
    && historyMeanAnn !== null
    && historyMeanAnn > 0
    && (netUsd === null || netUsd > 0)
  ) {
    return 2;
  }
  return 1;
}

function qualityScoreFromParts(
  historyMeanAnn: number | null,
  netAnn: number,
  stability: FundingArbPairStability | null,
): number {
  if (historyMeanAnn === null || historyMeanAnn <= 0 || !stability?.sufficient) return -Infinity;
  const baseAnn = netAnn > 0 ? Math.min(historyMeanAnn, netAnn) : historyMeanAnn * 0.5;
  const sameDir = (stability.sameDirPct ?? 50) / 100;
  const std = stability.stdDiff ?? 0.25;
  return round6((baseAnn * sameDir) / (1 + std / 0.10));
}

export function buildOpportunityRow(
  longLeg: FundingArbVenueLeg,
  shortLeg: FundingArbVenueLeg,
  venueCount: number,
  options: FundingArbEconomicsOptions & {
    window: FundingArbWindow;
    execMode: FundingArbExecMode;
    varTier: FundingArbVarTier;
    paybackBasis: FundingArbPaybackBasis;
    lookupStability?: PairStabilityLookup;
    lookupSettled?: PairSettledLookup;
    lookupSettledStatus?: PairSettledStatusLookup;
    lookupFundamentals?: PairFundamentalsLookup;
    lookupLegLiquidity?: PairLegLiquidityLookup;
    minVolume24hUsd?: number | null;
    minOiUsd?: number | null;
    allowUnsupportedOiByVolume?: boolean;
    watchedId?: string | null;
  },
): FundingArbOpportunityRow {
  const evalNow = options.now ?? Math.max(longLeg.fundingAt, shortLeg.fundingAt);
  const agedLong = stripExpiredLegFields(longLeg, evalNow);
  const agedShort = stripExpiredLegFields(shortLeg, evalNow);
  const fundingOk = isLegFundingFresh(agedLong, evalNow) && isLegFundingFresh(agedShort, evalNow);
  const netAnn = round6(agedShort.annualized - agedLong.annualized);
  const rate8hPct = round4((netAnn / 1095) * 100);
  const dailyBps = round2((netAnn * 10_000) / 365);
  const localStability = lookupPairLocalStability(
    options.lookupStability,
    agedLong.assetKey,
    agedLong.venue,
    agedShort.venue,
    options.window,
  );
  const settled = options.lookupSettled?.(agedLong, agedShort, options.window) ?? null;
  const rawStability = settled?.stability?.sufficient
    ? settled.stability
    : localStability?.sufficient
      ? localStability
      : (settled?.stability ?? localStability);
  const stability = attachCurrentDirectionFlip(rawStability, fundingOk ? netAnn : null);
  const sampled = localStability?.sufficient ? localStability : null;
  const settledStatus: FundingArbSettledStatus = settled
    ? 'ready'
    : (options.lookupSettledStatus?.(agedLong, agedShort, options.window) ?? 'unavailable');
  const cost = computePairCostEstimate(
    agedLong,
    agedShort,
    netAnn,
    stability,
    options.execMode,
    options.varTier,
    options.paybackBasis,
    settled?.ann,
    fundingOk,
  );
  const book = computeOpenCloseSpread(agedLong, agedShort, options.varTier);
  const anyClosed = agedLong.marketStatus === 'closed' || agedShort.marketStatus === 'closed';
  const longBook = selectLegBidAsk(agedLong, options.varTier);
  const shortBook = selectLegBidAsk(agedShort, options.varTier);
  const economics = computeFundingArbEconomics(agedLong, agedShort, { ...options, now: evalNow }, {
    cost, book, netAnn, stability, settled, sampled,
  });
  const holdHours = options.holdingHours ?? DEFAULT_FUNDING_ARB_ECONOMICS.holdingHours;
  const notionalUsd = options.notional ?? DEFAULT_FUNDING_ARB_ECONOMICS.notional;
  const perpLev = options.perpLeverage ?? FUNDING_ARB_STRATEGY_DEFAULTS.perpLeverage;
  const spotBufPct = options.spotUsdcBufferPct ?? FUNDING_ARB_STRATEGY_DEFAULTS.spotUsdcBufferPct;
  const dualPositive = isDualPositivePair(agedLong.venue, agedShort.venue, agedLong.annualized, agedShort.annualized);
  const varZeroRwa = isVarZeroRwaPair({
    category: agedLong.category,
    symbol: agedLong.symbol,
    longVenue: agedLong.venue,
    shortVenue: agedShort.venue,
    longAnn: agedLong.annualized,
    shortAnn: agedShort.annualized,
    anyClosed,
  });
  const spotPerp = isSyntheticSpotVenue(agedLong.venue) && !isSyntheticSpotVenue(agedShort.venue);
  const dualPositiveMetrics = dualPositive
    ? computeDualPositiveBreakdown(agedLong.annualized, agedShort.annualized, economics.costBps, holdHours, economics.netUsd)
    : null;
  const varZeroRwaMetrics = varZeroRwa
    ? computeVarZeroRwaBreakdown({
        longAnn: agedLong.annualized,
        shortAnn: agedShort.annualized,
        longSpreadBps: cost.longSpreadBps,
        shortSpreadBps: cost.shortSpreadBps,
        shortFeeBps: cost.shortFeeBps,
        costBps: economics.costBps,
        holdingHours: holdHours,
        notional: notionalUsd,
        netUsd: economics.netUsd,
      })
    : null;
  const spotPerpMetrics = spotPerp
    ? computeSpotPerpCapitalMetrics({
        notional: notionalUsd,
        holdingHours: holdHours,
        perpLeverage: perpLev,
        spotUsdcBufferPct: spotBufPct,
        longVenue: agedLong.venue,
        longAnn: agedLong.annualized,
        shortAnn: agedShort.annualized,
        costBps: economics.costBps,
        netUsd: economics.netUsd,
      })
    : null;

  const fundamentals = options.lookupFundamentals
    ? options.lookupFundamentals(agedLong.symbol, agedLong.category)
    : undefined;
  let liquidityMeta: FundingArbRowLiquidityMeta | undefined;
  if (options.lookupLegLiquidity) {
    const lLiq = options.lookupLegLiquidity(agedLong);
    const sLiq = options.lookupLegLiquidity(agedShort);
    const liqOpts = {
      minVolume24hUsd: options.minVolume24hUsd,
      minOiUsd: options.minOiUsd,
      allowUnsupportedOiByVolume: options.allowUnsupportedOiByVolume,
    };
    const lEval = evaluateLegLiquidity(
      { venue: agedLong.venue, volume24hUsd: lLiq?.volume24hUsd ?? null, openInterestUsd: lLiq?.openInterestUsd ?? null },
      liqOpts,
    );
    const sEval = evaluateLegLiquidity(
      { venue: agedShort.venue, volume24hUsd: sLiq?.volume24hUsd ?? null, openInterestUsd: sLiq?.openInterestUsd ?? null },
      liqOpts,
    );
    liquidityMeta = {
      longOiSupported: lEval.oiSupported,
      shortOiSupported: sEval.oiSupported,
      passedByVolumeFallback: lEval.passedByVolumeFallback || sEval.passedByVolumeFallback,
    };
  }

  return {
    ...(fundamentals !== undefined ? { fundamentals } : {}),
    ...(liquidityMeta !== undefined ? { liquidityMeta } : {}),
    assetKey: agedLong.assetKey,
    symbol: agedLong.symbol,
    category: agedLong.category,
    longVenue: agedLong.venue,
    shortVenue: agedShort.venue,
    longSymbol: agedLong.contractSymbol,
    shortSymbol: agedShort.contractSymbol,
    longQuoteCurrency: agedLong.quoteCurrency,
    shortQuoteCurrency: agedShort.quoteCurrency,
    longBid: longBook.bid,
    longAsk: longBook.ask,
    shortBid: shortBook.bid,
    shortAsk: shortBook.ask,
    longBidAskAt: agedLong.bidAskAt,
    shortBidAskAt: agedShort.bidAskAt,
    longFundingAt: agedLong.fundingAt,
    shortFundingAt: agedShort.fundingAt,
    longAnn: agedLong.annualized,
    shortAnn: agedShort.annualized,
    netAnn,
    rate8hPct,
    dailyBps,
    longIntervalHours: agedLong.intervalHours,
    shortIntervalHours: agedShort.intervalHours,
    longNextFundingAt: agedLong.nextFundingAt,
    shortNextFundingAt: agedShort.nextFundingAt,
    longMarketStatus: agedLong.marketStatus,
    shortMarketStatus: agedShort.marketStatus,
    anyClosed,
    historyMeanAnn: settled?.ann ?? sampled?.meanDiff ?? null,
    historySource: settled ? 'settled' : sampled ? 'sampled' : null,
    historyAsOf: settled?.asOf ?? sampled?.latestAt ?? null,
    settledStatus,
    stability,
    cost,
    book,
    economics,
    venueCount,
    watchedId: options.watchedId ?? null,
    longScaled: agedLong.scaled,
    shortScaled: agedShort.scaled,
    dualPositive,
    dualPositiveMetrics,
    varZeroRwa,
    varZeroRwaMetrics,
    spotPerp,
    spotPerpMetrics,
  };
}

/** 针对某自选对 / 详情对，在同币可用在线未休市腿中推荐更优单腿或双腿替换方案。 */
export function evaluateBetterLegRecommendation(
  currentLong: FundingArbVenueLeg,
  currentShort: FundingArbVenueLeg,
  allAssetLegs: readonly FundingArbVenueLeg[],
  options: {
    now?: number;
    window: FundingArbWindow;
    execMode: FundingArbExecMode;
    varTier: FundingArbVarTier;
    paybackBasis?: FundingArbPaybackBasis;
    lookupStability?: PairStabilityLookup;
    lookupSettled?: PairSettledLookup;
    minLiftAnn?: number;
    accept?: (candidate: FundingArbBetterLegRecommendation, long: FundingArbVenueLeg, short: FundingArbVenueLeg) => boolean;
  },
): FundingArbBetterLegRecommendation | null {
  let agedCurrentLong = currentLong;
  let agedCurrentShort = currentShort;
  let candidateLegs: readonly FundingArbVenueLeg[] = allAssetLegs;
  if (options.now !== undefined) {
    const l = reageLegAt(currentLong, options.now);
    const s = reageLegAt(currentShort, options.now);
    if (!l || !s) return null;
    agedCurrentLong = l;
    agedCurrentShort = s;
    candidateLegs = allAssetLegs
      .map(leg => reageLegAt(leg, options.now!))
      .filter((leg): leg is FundingArbVenueLeg => leg !== null);
  }
  const openLegs = candidateLegs.filter(leg => leg.marketStatus !== 'closed');
  if (openLegs.length < 2) return null;

  const curNetAnn = round6(agedCurrentShort.annualized - agedCurrentLong.annualized);
  const useHistory = options.paybackBasis !== 'current';
  const curStab = useHistory
    ? options.lookupStability?.(agedCurrentLong.assetKey, agedCurrentLong.venue, agedCurrentShort.venue, options.window)
    : null;
  const minLift = options.minLiftAnn ?? 0.05; // 默认展示至少 +5%/年 提升

  let best: FundingArbBetterLegRecommendation | null = null;

  for (const candLong of openLegs) {
    for (const candShort of openLegs) {
      if (candLong.venue === candShort.venue) continue;
      if (isSyntheticSpotVenue(candShort.venue)) continue;
      if (candLong.venue === agedCurrentLong.venue && candShort.venue === agedCurrentShort.venue) continue;

      const targetNetAnn = round6(candShort.annualized - candLong.annualized);
      if (targetNetAnn <= 0) continue;

      const localTargetStab = options.lookupStability
        ? options.lookupStability(candLong.assetKey, candLong.venue, candShort.venue, options.window)
        : null;
      const settledTarget = options.lookupSettled?.(candLong, candShort, options.window) ?? null;
      const rawTargetStab = settledTarget?.stability?.sufficient
        ? settledTarget.stability
        : localTargetStab?.sufficient
          ? localTargetStab
          : (settledTarget?.stability ?? localTargetStab);
      const targetStab = attachCurrentDirectionFlip(rawTargetStab, targetNetAnn);
      if (targetStab?.directionFlipped) continue;

      // 换腿前后必须用同一口径（L230），不能把一组已结算年化与另一组的采样或实时年化相减。
      const settled = useHistory ? comparableSettlements(
        options.lookupSettled, options.window, agedCurrentLong, agedCurrentShort, candLong, candShort,
      ) : null;
      let liftBasis: FundingArbMetricBasis = 'current';
      let curMetric = curNetAnn;
      let targetMetric = targetNetAnn;
      if (settled) {
        liftBasis = 'settled';
        curMetric = settled.current;
        targetMetric = settled.target;
      } else if (curStab?.sufficient && localTargetStab?.sufficient) {
        liftBasis = 'hist';
        curMetric = curStab.meanDiff;
        targetMetric = localTargetStab.meanDiff;
      }
      const liftAnn = round6(targetMetric - curMetric);
      if (liftAnn < minLift) continue;

      const replaceLong = candLong.venue !== agedCurrentLong.venue;
      const replaceShort = candShort.venue !== agedCurrentShort.venue;
      const replaceSide: 'long' | 'short' | 'both' = replaceLong && replaceShort ? 'both' : replaceLong ? 'long' : 'short';

      // 计算切换摩擦：平旧腿 + 开新腿（按单腿往返半程近似，等价平旧腿半程+开新腿半程 = 0.5*(oldCost + newCost)）
      let switchCostBps: number | null = 0;
      let costComplete = true;
      const missingNotes: string[] = [];

      const addSwitchLeg = (oldLeg: FundingArbVenueLeg, newLeg: FundingArbVenueLeg) => {
        const oldC = computeLegRoundTripCostBps(oldLeg, options.execMode, options.varTier);
        const newC = computeLegRoundTripCostBps(newLeg, options.execMode, options.varTier);
        if (oldC.totalBps === null || newC.totalBps === null) {
          costComplete = false;
          if (oldC.missingReason) missingNotes.push(oldC.missingReason);
          if (newC.missingReason) missingNotes.push(newC.missingReason);
          return;
        }
        switchCostBps = round2((switchCostBps ?? 0) + (oldC.totalBps + newC.totalBps) / 2);
      };

      if (replaceLong) addSwitchLeg(agedCurrentLong, candLong);
      if (replaceShort) addSwitchLeg(agedCurrentShort, candShort);
      if (!costComplete) switchCostBps = null;

      let switchPaybackDays: number | null = null;
      if (costComplete && switchCostBps !== null && liftAnn > 0) {
        switchPaybackDays = switchCostBps === 0 ? 0 : round2((switchCostBps / 10_000) / (liftAnn / 365));
      }

      const candidate: FundingArbBetterLegRecommendation = {
        replaceSide,
        targetLongVenue: candLong.venue,
        targetShortVenue: candShort.venue,
        targetNetAnn,
        targetMeanDiff: liftBasis === 'current' ? null : targetMetric,
        targetGrade: targetStab?.grade ?? null,
        targetStabilitySource: targetStab ? (targetStab.source ?? 'sampled') : null,
        liftAnn,
        liftBasis,
        switchCostBps,
        switchPaybackDays,
        costComplete,
        note: useHistory && liftBasis === 'current'
          ? (missingNotes.length ? `仅实时口径；${missingNotes.join('；')}` : '历史样本不足，仅按实时年化比较')
          : (missingNotes.length ? missingNotes.join('；') : null),
      };

      if (options.accept && !options.accept(candidate, candLong, candShort)) continue;
      if (
        !best
        || candidate.liftAnn > best.liftAnn + 1e-6
        || (
          Math.abs(candidate.liftAnn - best.liftAnn) <= 1e-6
          && (candidate.switchPaybackDays ?? Infinity) < (best.switchPaybackDays ?? Infinity)
        )
      ) {
        best = candidate;
      }
    }
  }

  return best;
}

const STABILITY_GRADE_RANK: Readonly<Record<FundingArbStabilityGrade, number>> = {
  high: 3,
  medium: 2,
  low: 1,
  insufficient: 0,
};

export function stabilityGradeRank(grade: FundingArbStabilityGrade | null | undefined): number {
  return grade ? STABILITY_GRADE_RANK[grade] : 0;
}

function opportunityRank({ economics, anyClosed, cost, book, stability, historyMeanAnn }: FundingArbOpportunityRow): number {
  if (economics.feasible) return 5;
  if (economics.status === 'estimated' && (economics.netUsd ?? 0) > 0) return 4;
  if (economics.status !== 'observe') return 3;
  if (economics.screenable) return 2;
  if (anyClosed || !cost.complete || book.openSpreadBps === null || stability?.directionFlipped
    || (historyMeanAnn !== null && historyMeanAnn <= 0)
    || economics.depthStatus === 'stale' || economics.depthStatus === 'insufficient') return 0;
  return 1;
}

function strategyValidRank(
  anyClosed: boolean,
  costComplete: boolean,
  dirFlipped: boolean,
  depthStatus: FundingArbEconomics['depthStatus'],
): number {
  if (anyClosed || !costComplete || dirFlipped || depthStatus === 'stale' || depthStatus === 'insufficient') {
    return 0;
  }
  return 1;
}

function rowStrategyNetScore(row: FundingArbOpportunityRow, strategy: FundingArbStrategyFilter): number {
  if (strategy === 'spotPerp') {
    return row.spotPerpMetrics?.netCapitalApr ?? -Infinity;
  }
  if (strategy === 'varZeroRwa') {
    return row.varZeroRwaMetrics?.netUsdAfterFriction ?? row.economics.netUsd ?? -Infinity;
  }
  if (strategy === 'dualPositive') {
    if (row.economics.netUsd !== null) return row.economics.netUsd;
    const apr = row.dualPositiveMetrics?.netAprAfterFriction;
    return apr !== null && apr !== undefined
      ? round6(row.economics.notional * apr * (row.economics.holdingHours / 8760))
      : -Infinity;
  }
  return row.economics.netUsd ?? -Infinity;
}

export function matchesOpportunityStrategyFilter(
  row: Pick<FundingArbOpportunityRow, 'dualPositive' | 'varZeroRwa' | 'spotPerp' | 'category' | 'symbol' | 'longVenue' | 'shortVenue' | 'longAnn' | 'shortAnn' | 'anyClosed'>,
  strategy: FundingArbStrategyFilter | undefined,
): boolean {
  if (!strategy || strategy === 'all') return true;
  if (strategy === 'dualPositive') {
    return row.dualPositive ?? isDualPositivePair(row.longVenue, row.shortVenue, row.longAnn, row.shortAnn);
  }
  if (strategy === 'varZeroRwa') {
    return row.varZeroRwa ?? isVarZeroRwaPair({
      category: row.category,
      symbol: row.symbol,
      longVenue: row.longVenue,
      shortVenue: row.shortVenue,
      longAnn: row.longAnn,
      shortAnn: row.shortAnn,
      anyClosed: row.anyClosed,
    });
  }
  if (strategy === 'spotPerp') {
    return row.spotPerp ?? (isSyntheticSpotVenue(row.longVenue) && !isSyntheticSpotVenue(row.shortVenue));
  }
  return true;
}

export function compareOpportunityRows(
  a: FundingArbOpportunityRow,
  b: FundingArbOpportunityRow,
  sort: FundingArbSortKey,
  strategy: FundingArbStrategyFilter = 'all',
): number {
  const tieBreak = (): number => (
    b.netAnn - a.netAnn
    || a.symbol.localeCompare(b.symbol)
    || a.longVenue.localeCompare(b.longVenue)
    || a.shortVenue.localeCompare(b.shortVenue)
  );

  if (sort === 'netDesc') {
    if (strategy !== 'all') {
      const aRank = strategyValidRank(a.anyClosed, a.cost.complete, Boolean(a.stability?.directionFlipped), a.economics.depthStatus);
      const bRank = strategyValidRank(b.anyClosed, b.cost.complete, Boolean(b.stability?.directionFlipped), b.economics.depthStatus);
      return (bRank - aRank)
        || (rowStrategyNetScore(b, strategy) - rowStrategyNetScore(a, strategy))
        || tieBreak();
    }
    return opportunityRank(b) - opportunityRank(a)
      || (b.economics.netUsd ?? -Infinity) - (a.economics.netUsd ?? -Infinity)
      || tieBreak();
  }
  if (sort === 'gapDesc') {
    return b.netAnn - a.netAnn || tieBreak();
  }
  if (sort === 'histGapDesc') {
    return (b.historyMeanAnn ?? -Infinity) - (a.historyMeanAnn ?? -Infinity) || tieBreak();
  }
  if (sort === 'paybackAsc') {
    const aValid = a.cost.complete && a.cost.paybackDays !== null ? 1 : 0;
    const bValid = b.cost.complete && b.cost.paybackDays !== null ? 1 : 0;
    if (aValid !== bValid) return bValid - aValid;
    const aDays = a.cost.paybackDays ?? Infinity;
    const bDays = b.cost.paybackDays ?? Infinity;
    return aDays - bDays || tieBreak();
  }
  if (sort === 'stabilityDesc') {
    const gDiff = stabilityGradeRank(b.stability?.grade) - stabilityGradeRank(a.stability?.grade);
    if (gDiff !== 0) return gDiff;
    const aFlip = a.stability?.directionFlipped ? 1 : 0;
    const bFlip = b.stability?.directionFlipped ? 1 : 0;
    if (aFlip !== bFlip) return aFlip - bFlip;
    const aPct = a.stability?.sameDirPct ?? -1;
    const bPct = b.stability?.sameDirPct ?? -1;
    if (aPct !== bPct) return bPct - aPct;
    const aMean = a.stability?.meanDiff ?? -Infinity;
    const bMean = b.stability?.meanDiff ?? -Infinity;
    return bMean - aMean || tieBreak();
  }
  if (sort === 'qualityDesc') {
    const aQRank = qualityRankFromParts(a.anyClosed, a.cost.complete, a.book.openSpreadBps, Boolean(a.stability?.directionFlipped), a.historyMeanAnn, a.economics.depthStatus, a.stability, a.economics.netUsd);
    const bQRank = qualityRankFromParts(b.anyClosed, b.cost.complete, b.book.openSpreadBps, Boolean(b.stability?.directionFlipped), b.historyMeanAnn, b.economics.depthStatus, b.stability, b.economics.netUsd);
    if (aQRank !== bQRank) return bQRank - aQRank;
    const aScore = qualityScoreFromParts(a.historyMeanAnn, a.netAnn, a.stability);
    const bScore = qualityScoreFromParts(b.historyMeanAnn, b.netAnn, b.stability);
    if (aScore !== bScore) return bScore - aScore;
    return opportunityRank(b) - opportunityRank(a)
      || (b.economics.netUsd ?? -Infinity) - (a.economics.netUsd ?? -Infinity)
      || tieBreak();
  }
  // openSpreadDesc
  const aValid = a.book.openSpreadBps !== null ? 1 : 0;
  const bValid = b.book.openSpreadBps !== null ? 1 : 0;
  if (aValid !== bValid) return bValid - aValid;
  return (b.book.openSpreadBps ?? -Infinity) - (a.book.openSpreadBps ?? -Infinity) || tieBreak();
}

export function buildAllCandidatePairs(
  snapshot: FundingArbMarketSnapshot,
  options: FundingArbEconomicsOptions & {
    window: FundingArbWindow;
    execMode: FundingArbExecMode;
    varTier: FundingArbVarTier;
    paybackBasis: FundingArbPaybackBasis;
    lookupStability?: PairStabilityLookup;
    lookupSettled?: PairSettledLookup;
    lookupSettledStatus?: PairSettledStatusLookup;
    watchlistMap?: ReadonlyMap<string, string>;
    alreadyAged?: boolean;
    hasLocalAsset?: (assetKey: string) => boolean;
    onlyAssetsWithHistory?: boolean;
  },
): { allPairs: FundingArbOpportunityRow[]; multiVenueAssets: number } {
  const allPairs: FundingArbOpportunityRow[] = [];
  let multiVenueAssets = 0;
  const evalNow = options.now ?? snapshot.capturedAt;
  const agedSnapshot = options.alreadyAged ? snapshot : reageSnapshot(snapshot, evalNow);
  const pairOptions = { ...options, now: evalNow, watchedId: null as string | null };
  const watches = options.watchlistMap;

  for (const [assetKey, legs] of agedSnapshot.byAsset) {
    if (legs.length < 2) continue;
    multiVenueAssets++;
    const hasLocal = options.hasLocalAsset ? options.hasLocalAsset(assetKey) : true;
    if (options.onlyAssetsWithHistory && !hasLocal && !options.lookupSettled) continue;
    pairOptions.lookupStability = hasLocal ? options.lookupStability : undefined;
    const n = legs.length;
    let validLegsCount = 0;
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        const legA = legs[i]!;
        const legB = legs[j]!;
        const spotA = isSyntheticSpotVenue(legA.venue);
        const spotB = isSyntheticSpotVenue(legB.venue);
        if (spotA && spotB) continue;
        validLegsCount++;
        // 合成期现腿（hl-spot / hl-staked）仅可作为多头腿；纯永续对以“净费差 >= 0”的方向作为主候选方向
        const longLeg = spotA ? legA : spotB ? legB : (legA.annualized <= legB.annualized ? legA : legB);
        const shortLeg = longLeg === legA ? legB : legA;
        if (watches?.size) {
          pairOptions.watchedId = watches.get(`${longLeg.assetKey}\0${longLeg.venue}\0${shortLeg.venue}`) ?? null;
        }
        allPairs.push(buildOpportunityRow(longLeg, shortLeg, n, pairOptions));
      }
    }
    if (validLegsCount === 0) multiVenueAssets--;
  }

  return { allPairs, multiVenueAssets };
}

interface LightweightCandidate {
  longLeg: FundingArbVenueLeg;
  shortLeg: FundingArbVenueLeg;
  venueCount: number;
  oppRank: number;
  qualityRank: number;
  qualityScore: number;
  stratRank: number;
  stratNetScore: number;
  netUsd: number;
  netAnn: number;
  historyMeanAnn: number;
  paybackValid: number;
  paybackDays: number;
  gradeRank: number;
  dirFlipped: number;
  sameDirPct: number;
  meanDiff: number;
  openValid: number;
  openSpreadBps: number;
}

function compareLightweight(
  a: LightweightCandidate,
  b: LightweightCandidate,
  sort: FundingArbSortKey,
  strategy: FundingArbStrategyFilter = 'all',
): number {
  const tieBreak = (): number => (
    b.netAnn - a.netAnn
    || (a.longLeg.symbol === b.longLeg.symbol ? 0 : a.longLeg.symbol.localeCompare(b.longLeg.symbol))
    || (a.longLeg.venue === b.longLeg.venue ? 0 : a.longLeg.venue.localeCompare(b.longLeg.venue))
    || (a.shortLeg.venue === b.shortLeg.venue ? 0 : a.shortLeg.venue.localeCompare(b.shortLeg.venue))
  );
  if (sort === 'netDesc') {
    if (strategy !== 'all') {
      return (b.stratRank - a.stratRank) || (b.stratNetScore - a.stratNetScore) || tieBreak();
    }
    return (b.oppRank - a.oppRank) || (b.netUsd - a.netUsd) || tieBreak();
  }
  if (sort === 'qualityDesc') {
    return (b.qualityRank - a.qualityRank)
      || (b.qualityScore - a.qualityScore)
      || (b.oppRank - a.oppRank)
      || (b.netUsd - a.netUsd)
      || tieBreak();
  }
  if (sort === 'gapDesc') {
    return (b.netAnn - a.netAnn) || tieBreak();
  }
  if (sort === 'histGapDesc') {
    return (b.historyMeanAnn - a.historyMeanAnn) || tieBreak();
  }
  if (sort === 'paybackAsc') {
    if (a.paybackValid !== b.paybackValid) return b.paybackValid - a.paybackValid;
    return (a.paybackDays - b.paybackDays) || tieBreak();
  }
  if (sort === 'stabilityDesc') {
    return (b.gradeRank - a.gradeRank)
      || (a.dirFlipped - b.dirFlipped)
      || (b.sameDirPct - a.sameDirPct)
      || (b.meanDiff - a.meanDiff)
      || tieBreak();
  }
  if (a.openValid !== b.openValid) return b.openValid - a.openValid;
  return (b.openSpreadBps - a.openSpreadBps) || tieBreak();
}

export interface StateOpportunitiesResult {
  multiVenueAssets: number;
  totalCandidatePairs: number;
  highStabilityPairs: number;
  strongGapPairs: number;
  bestPair: { symbol: string; longVenue: FundingArbVenueId; shortVenue: FundingArbVenueId; netAnn: number } | null;
  totalFiltered: number;
  totalPages: number;
  rows: FundingArbOpportunityRow[];
}

/**
 * 状态视图两阶段候选扫描：对全市场 O(N^2) 配对以零对象分配标量运算完成 KPI、筛选、分资产择优与排序，
 * 仅对当前分页的 <= pageSize 行构造完整 FundingArbOpportunityRow，保证数值、排序与边界与全量构造 100% 等价。
 */
export function queryStateOpportunities(
  snapshot: FundingArbMarketSnapshot,
  query: FundingArbStateQuery,
  options: FundingArbEconomicsOptions & {
    now?: number;
    lookupStability?: PairStabilityLookup;
    lookupSettled?: PairSettledLookup;
    lookupSettledStatus?: PairSettledStatusLookup;
    lookupFundamentals?: PairFundamentalsLookup;
    lookupLegLiquidity?: PairLegLiquidityLookup;
    watchlistMap?: ReadonlyMap<string, string>;
    alreadyAged?: boolean;
    hasLocalAsset?: (assetKey: string) => boolean;
    hasSettledEntries?: boolean;
    hasDepthEntries?: boolean;
  },
): StateOpportunitiesResult {
  const evalNow = options.now ?? snapshot.capturedAt;
  const agedSnapshot = options.alreadyAged ? snapshot : reageSnapshot(snapshot, evalNow);
  const HOUR = 3_600_000;
  const {
    window, execMode, varTier, paybackBasis,
    notional, holdingHours, slippageBps,
    category, venue, stability: stabilityFilter, minGapAnnPct, maxPaybackDays, viewMode, sort,
  } = query;
  const strategy = query.strategy ?? 'all';
  const venueIncludeSet = query.venues && query.venues.length > 0 ? new Set<FundingArbVenueId>(query.venues) : null;
  const venueExcludeSet = query.excludeVenues && query.excludeVenues.length > 0 ? new Set<FundingArbVenueId>(query.excludeVenues) : null;
  const minFdvUsd = query.minFdvUsd ?? null;
  const maxRank = query.maxRank ?? null;
  const hasFdvFilter = (minFdvUsd !== null && minFdvUsd > 0) || (maxRank !== null && maxRank > 0);
  const minVolume24hUsd = query.minVolume24hUsd ?? null;
  const minOiUsd = query.minOiUsd ?? null;
  const allowUnsupportedOiByVolume = query.allowUnsupportedOiByVolume ?? false;
  const hasLiqFilter = (minVolume24hUsd !== null && minVolume24hUsd > 0) || (minOiUsd !== null && minOiUsd > 0);
  const maxStdAnnPct = query.maxStdAnnPct ?? null;
  const excludeFlipped = Boolean(query.excludeFlipped);
  const perpLeverage = query.perpLeverage ?? FUNDING_ARB_STRATEGY_DEFAULTS.perpLeverage;
  const spotUsdcBufferPct = query.spotUsdcBufferPct ?? FUNDING_ARB_STRATEGY_DEFAULTS.spotUsdcBufferPct;
  const spotCapMultiplier = 1 + 1 / (perpLeverage > 0 ? perpLeverage : 10) + (spotUsdcBufferPct >= 0 ? spotUsdcBufferPct : 12) / 100;
  const spotCapRequiredUsd = notional * spotCapMultiplier;
  const holdMs = holdingHours * HOUR;
  const searchUpper = query.search.trim().toUpperCase();
  const minGapDec = minGapAnnPct !== null ? minGapAnnPct / 100 : null;
  const hasSettled = Boolean(options.lookupSettled && options.hasSettledEntries !== false);
  const hasDepth = Boolean(options.lookupDepth && options.hasDepthEntries !== false);
  const watches = options.watchlistMap;

  let multiVenueAssets = 0;
  let totalCandidatePairs = 0;
  let highStabilityPairs = 0;
  let strongGapPairs = 0;
  let bestPair: StateOpportunitiesResult['bestPair'] = null;
  const selected: LightweightCandidate[] = [];

  for (const [assetKey, legs] of agedSnapshot.byAsset) {
    const n = legs.length;
    if (n < 2) continue;
    let synthCount = 0;
    for (let k = 0; k < n; k++) if (isSyntheticSpotVenue(legs[k]!.venue)) synthCount++;
    const pairableCount = (n * (n - 1)) / 2 - (synthCount * (synthCount - 1)) / 2;
    if (pairableCount <= 0) continue;
    multiVenueAssets++;
    totalCandidatePairs += pairableCount;

    const hasLocal = Boolean(options.lookupStability && (options.hasLocalAsset ? options.hasLocalAsset(assetKey) : true));
    const assetCategoryMatch = category === 'all' || legs[0]!.category === category;
    const symBaseMatch = !searchUpper || legs[0]!.symbol.toUpperCase().includes(searchUpper);
    const assetFdvPass = !hasFdvFilter || legs[0]!.category !== 'crypto'
      || matchesHighFdv(options.lookupFundamentals?.(legs[0]!.symbol, legs[0]!.category), {
        maxMarketCapRank: maxRank,
        minFdvUsd,
      });

    // Per-leg O(n) precomputation (eliminates O(n^2) redundant cost/book/schedule work)
    const legTotalBps = new Float64Array(n);
    const legCostOk = new Uint8Array(n);
    const legBid = new Float64Array(n);
    const legAsk = new Float64Array(n);
    const legMid = new Float64Array(n);
    const legBookOk = new Uint8Array(n);
    const legBookFresh60 = new Uint8Array(n);
    const legOpen = new Uint8Array(n);
    const legClosed = new Uint8Array(n);
    const legFundFresh = new Uint8Array(n);
    const legHasId = new Uint8Array(n);
    const legIsVar = new Uint8Array(n);
    const legIsSpot = new Uint8Array(n);
    const legSchedOk = new Uint8Array(n);
    const legSchedRate = new Float64Array(n);
    const legHoldPay = new Float64Array(n);
    const legVenuePass = new Uint8Array(n);
    const legLiqPass = new Uint8Array(n);
    const legSearchHit = searchUpper ? new Uint8Array(n) : null;

    for (let k = 0; k < n; k++) {
      const leg = legs[k]!;
      const venueAllowed = (!venueIncludeSet || venueIncludeSet.has(leg.venue))
        && (!venueExcludeSet || !venueExcludeSet.has(leg.venue));
      legVenuePass[k] = venueAllowed ? 1 : 0;
      if (hasLiqFilter) {
        const liq = options.lookupLegLiquidity?.(leg) ?? null;
        const evalRes = evaluateLegLiquidity(
          { venue: leg.venue, volume24hUsd: liq?.volume24hUsd ?? null, openInterestUsd: liq?.openInterestUsd ?? null },
          { minVolume24hUsd, minOiUsd, allowUnsupportedOiByVolume },
        );
        legLiqPass[k] = evalRes.pass ? 1 : 0;
      } else {
        legLiqPass[k] = 1;
      }
      const fundFresh = isLegFundingFresh(leg, evalNow);
      legFundFresh[k] = fundFresh ? 1 : 0;
      const c = computeLegRoundTripCostBps(leg, execMode, varTier);
      if (c.totalBps !== null) {
        legCostOk[k] = 1;
        legTotalBps[k] = c.totalBps;
      }
      const ba = selectLegBidAsk(leg, varTier);
      const b = ba.bid, a = ba.ask;
      if (b !== null && a !== null && b > 0 && a >= b && leg.bidAskAt !== null) {
        legBookOk[k] = 1;
        legBid[k] = b;
        legAsk[k] = a;
        legMid[k] = (b + a) / 2;
      }
      if (leg.bidAskAt !== null && Number.isFinite(leg.bidAskAt) && leg.bidAskAt > 0
        && leg.bidAskAt <= evalNow + 5_000 && evalNow - leg.bidAskAt <= 60_000) {
        legBookFresh60[k] = 1;
      }
      legOpen[k] = leg.marketStatus === 'open' ? 1 : 0;
      legClosed[k] = leg.marketStatus === 'closed' ? 1 : 0;
      legHasId[k] = leg.historyIdentity !== null ? 1 : 0;
      legIsVar[k] = leg.venue === 'variational' ? 1 : 0;
      legIsSpot[k] = isSyntheticSpotVenue(leg.venue) ? 1 : 0;
      if (legSearchHit) {
        legSearchHit[k] = symBaseMatch || leg.contractSymbol.toUpperCase().includes(searchUpper) ? 1 : 0;
      }

      const iv = leg.intervalHours;
      const nxt = leg.nextFundingAt;
      if (fundFresh && iv !== null && Number.isFinite(iv) && iv > 0 && iv <= 168
        && nxt !== null && Number.isFinite(nxt) && nxt > evalNow && nxt <= evalNow + iv * HOUR + 5_000
        && Number.isFinite(leg.annualized) && (leg.rate === null || Number.isFinite(leg.rate))) {
        const step = Math.round(iv * HOUR);
        if (step > 0 && Number.isFinite(leg.fundingAt) && leg.fundingAt >= nxt - step) {
          const first = nxt - evalNow;
          legSchedOk[k] = 1;
          legSchedRate[k] = leg.rate ?? (leg.annualized * iv) / 8760;
          legHoldPay[k] = holdMs < first ? 0 : 1 + Math.floor((holdMs - first) / step);
        }
      }
    }

    let assetBest: LightweightCandidate | null = null;

    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        if (legIsSpot[i] === 1 && legIsSpot[j] === 1) continue;
        const legA = legs[i]!;
        const legB = legs[j]!;
        const li = legIsSpot[i] === 1 ? i : legIsSpot[j] === 1 ? j : (legA.annualized <= legB.annualized ? i : j);
        const si = li === i ? j : i;
        const longLeg = legs[li]!;
        const shortLeg = legs[si]!;

        const netAnn = round6(shortLeg.annualized - longLeg.annualized);
        const fundingOk = legFundFresh[li] === 1 && legFundFresh[si] === 1;
        const anyClosed = legClosed[li] === 1 || legClosed[si] === 1;
        if (!anyClosed && netAnn >= 0.30) strongGapPairs++;

        // Fast skip when asset has no local or settled history AND fails category/venue/search/minGap/stability/strategy filters
        const localStability = hasLocal
          ? lookupPairLocalStability(options.lookupStability, assetKey, longLeg.venue, shortLeg.venue, window)
          : null;
        const settled = hasSettled ? (options.lookupSettled!(longLeg, shortLeg, window) ?? null) : null;

        let stability: FundingArbPairStability | null = null;
        if (localStability || settled) {
          const rawStab = settled?.stability?.sufficient
            ? settled.stability
            : localStability?.sufficient
              ? localStability
              : (settled?.stability ?? localStability);
          stability = attachCurrentDirectionFlip(rawStab, fundingOk ? netAnn : null);
        }
        const sampled = localStability?.sufficient ? localStability : null;
        const historyMeanAnn = settled?.ann ?? sampled?.meanDiff ?? null;
        const dirFlipped = stability?.directionFlipped ? 1 : 0;

        if (stability?.grade === 'high' && !dirFlipped) highStabilityPairs++;

        const strategyMatch = strategy === 'all'
          || (strategy === 'dualPositive' && isDualPositivePair(longLeg.venue, shortLeg.venue, longLeg.annualized, shortLeg.annualized))
          || (strategy === 'varZeroRwa' && isVarZeroRwaPair({
            category: longLeg.category,
            symbol: longLeg.symbol,
            longVenue: longLeg.venue,
            shortVenue: shortLeg.venue,
            longAnn: longLeg.annualized,
            shortAnn: shortLeg.annualized,
            anyClosed,
          }))
          || (strategy === 'spotPerp' && legIsSpot[li] === 1 && legIsSpot[si] === 0);

        const stdPass = maxStdAnnPct === null
          || (stability !== null && stability.sufficient && stability.stdDiff !== null && Number.isFinite(stability.stdDiff) && stability.stdDiff >= 0 && stability.stdDiff * 100 <= maxStdAnnPct + 1e-9);
        const dirAligned = !excludeFlipped
          || (dirFlipped === 0 && (!stability?.sufficient || (stability.dominantDir === 'positive' && (historyMeanAnn ?? stability.meanDiff) > 0)));

        // Check query-independent KPI bestRow and query filters
        const mayMatchFilter = assetCategoryMatch
          && assetFdvPass
          && legVenuePass[li] === 1 && legVenuePass[si] === 1
          && legLiqPass[li] === 1 && legLiqPass[si] === 1
          && strategyMatch
          && (venue === 'all' || longLeg.venue === venue || shortLeg.venue === venue)
          && (!legSearchHit || legSearchHit[li] === 1 || legSearchHit[si] === 1)
          && (minGapDec === null || netAnn >= minGapDec)
          && dirAligned
          && stdPass
          && (stabilityFilter === 'all'
            || (stabilityFilter === 'high' && stability?.grade === 'high')
            || (stabilityFilter === 'medium_plus' && (stability?.grade === 'high' || stability?.grade === 'medium'))
            || (stabilityFilter === 'sufficient' && Boolean(stability?.sufficient)));

        // If this pair cannot pass filter AND cannot be KPI bestRow (no history -> status is always 'observe'), skip economics completely!
        const histAnn = settled?.ann ?? sampled?.meanDiff;
        const cannotBeBestKpi = anyClosed || histAnn === undefined;
        if (!mayMatchFilter && cannotBeBestKpi) continue;

        // Cost
        const costComplete = legCostOk[li] === 1 && legCostOk[si] === 1;
        const roundTripBps = costComplete ? round2(legTotalBps[li]! + legTotalBps[si]!) : null;
        let basisAnn: number | null = fundingOk ? netAnn : null;
        if (paybackBasis === 'hist' && settled !== null) basisAnn = settled.ann;
        else if (paybackBasis === 'hist' && stability?.sufficient) basisAnn = stability.meanDiff;
        let paybackDays: number | null = null;
        if (costComplete && roundTripBps !== null && basisAnn !== null && basisAnn > 0) {
          if (roundTripBps === 0) paybackDays = 0;
          else {
            const days = (roundTripBps / 10_000) / (basisAnn / 365);
            paybackDays = Number.isFinite(days) && days >= 0 ? round2(days) : null;
          }
        }

        // Open/close spread
        const crossCurrency = longLeg.quoteCurrency !== shortLeg.quoteCurrency;
        let openSpreadBps: number | null = null;
        let closeSpreadBps: number | null = null;
        if (legBookOk[li] === 1 && legBookOk[si] === 1
          && Math.abs(longLeg.bidAskAt! - shortLeg.bidAskAt!) <= 5_000) {
          const lMid = legMid[li]!;
          const sMid = legMid[si]!;
          const ratio = sMid / lMid;
          if (Number.isFinite(ratio) && ratio >= FUNDING_ARB_MID_RATIO_MIN && ratio <= FUNDING_ARB_MID_RATIO_MAX) {
            const midRef = (lMid + sMid) / 2;
            const o = round2(((legBid[si]! - legAsk[li]!) / midRef) * 10_000);
            const c = round2(((legBid[li]! - legAsk[si]!) / midRef) * 10_000);
            if (Number.isFinite(o)) openSpreadBps = o;
            if (Number.isFinite(c)) closeSpreadBps = c;
          }
        }

        // Depth
        let depthStatus: FundingArbEconomics['depthStatus'];
        let depthSlipBps: number | null = null;
        if (legIsVar[li] === 1 || legIsVar[si] === 1 || legIsSpot[li] === 1 || legIsSpot[si] === 1) {
          depthStatus = 'unsupported';
        } else if (!hasDepth) {
          depthStatus = 'pending';
        } else {
          const d = inspectDepth(longLeg, shortLeg, notional, evalNow, options.lookupDepth);
          depthStatus = d.depthStatus;
          depthSlipBps = d.depthSlipBps;
        }

        // Economics core (exact match with computeFundingArbEconomics)
        const costBps = roundTripBps === null ? null
          : execMode === 'maker' ? 0 : roundTripBps + slippageBps + (depthSlipBps ?? 0);
        const costUsd = costBps === null ? null : (costBps * notional) / 10_000;
        const schedBothOk = legSchedOk[li] === 1 && legSchedOk[si] === 1;
        let currentFundingUsd: number | null = null;
        let historyFundingUsd: number | null = null;
        if (schedBothOk) {
          const lp = legHoldPay[li]!;
          const sp = legHoldPay[si]!;
          currentFundingUsd = (sp * legSchedRate[si]! - lp * legSchedRate[li]!) * notional;
          const histObj = settled ? settled.stability : sampled;
          const lHistAnn = settled?.longAnn ?? histObj?.meanLongAnn;
          const sHistAnn = settled?.shortAnn ?? histObj?.meanShortAnn;
          if (typeof lHistAnn === 'number' && Number.isFinite(lHistAnn)
            && typeof sHistAnn === 'number' && Number.isFinite(sHistAnn)) {
            const lHistRate = (lHistAnn * longLeg.intervalHours!) / 8760;
            const sHistRate = (sHistAnn * shortLeg.intervalHours!) / 8760;
            historyFundingUsd = (sp * sHistRate - lp * lHistRate) * notional;
          }
        }
        const fundingUsd = currentFundingUsd === null || historyFundingUsd === null
          ? currentFundingUsd : Math.min(currentFundingUsd, historyFundingUsd);
        const netUsd = costUsd !== null && fundingUsd !== null ? fundingUsd - costUsd : null;

        const identityVerified = legHasId[li] === 1 && legHasId[si] === 1 && longLeg.venue !== shortLeg.venue;
        const screenable = fundingOk
          && legOpen[li] === 1 && legOpen[si] === 1
          && identityVerified
          && netAnn > 0 && !dirFlipped && !(histAnn !== undefined && histAnn <= 0)
          && execMode !== 'maker'
          && costComplete
          && openSpreadBps !== null && closeSpreadBps !== null
          && !crossCurrency
          && (longLeg.quoteCurrency === 'USDT' || depthStatus === 'verified')
          && legBookFresh60[li] === 1 && legBookFresh60[si] === 1
          && schedBothOk
          && depthStatus !== 'stale' && depthStatus !== 'insufficient' && depthStatus !== 'unsupported';

        let statusObserve = !screenable || histAnn === undefined || (schedBothOk && historyFundingUsd === null);
        if (!statusObserve && !settled && sampled?.shortSample) statusObserve = true;
        if (!statusObserve && !settled && sampled) {
          const lat = sampled.latestAt;
          if (!(typeof lat === 'number' && Number.isFinite(lat) && lat > 0 && lat <= evalNow + 5_000 && evalNow - lat <= 30 * 60_000)) {
            statusObserve = true;
          }
        }
        const econStatus: FundingArbEconomics['status'] = statusObserve
          ? 'observe' : depthStatus === 'verified' ? 'verified' : 'estimated';
        const feasible = econStatus === 'verified' && netUsd !== null && netUsd > 0;

        if (!anyClosed && econStatus !== 'observe' && (!bestPair || netAnn > bestPair.netAnn)) {
          bestPair = { symbol: longLeg.symbol, longVenue: longLeg.venue, shortVenue: shortLeg.venue, netAnn };
        }

        if (!mayMatchFilter) continue;
        if (maxPaybackDays !== null && (!costComplete || paybackDays === null || paybackDays > maxPaybackDays)) {
          continue;
        }

        let oppRank: number;
        if (feasible) oppRank = 5;
        else if (econStatus === 'estimated' && (netUsd ?? 0) > 0) oppRank = 4;
        else if (econStatus !== 'observe') oppRank = 3;
        else if (screenable) oppRank = 2;
        else if (anyClosed || !costComplete || openSpreadBps === null || dirFlipped
          || (historyMeanAnn !== null && historyMeanAnn <= 0)
          || depthStatus === 'stale' || depthStatus === 'insufficient') oppRank = 0;
        else oppRank = 1;

        const stratRank = strategyValidRank(anyClosed, costComplete, dirFlipped === 1, depthStatus);
        let stratNetScore = netUsd ?? -Infinity;
        if (strategy === 'spotPerp') {
          if (netUsd !== null && spotCapRequiredUsd > 0) {
            stratNetScore = round6((netUsd / spotCapRequiredUsd) * (8760 / holdingHours));
          } else if (costBps !== null) {
            stratNetScore = round6((netAnn - (costBps / 10_000) * (8760 / holdingHours)) / spotCapMultiplier);
          } else {
            stratNetScore = -Infinity;
          }
        } else if (strategy === 'varZeroRwa' || strategy === 'dualPositive') {
          if (netUsd !== null) {
            stratNetScore = netUsd;
          } else if (costBps !== null) {
            const netApr = round6(netAnn - (costBps / 10_000) * (8760 / holdingHours));
            stratNetScore = strategy === 'varZeroRwa'
              ? round6(notional * (netAnn * (holdingHours / 8760) - costBps / 10_000))
              : round6(notional * netApr * (holdingHours / 8760));
          } else {
            stratNetScore = -Infinity;
          }
        }

        const qualityRank = qualityRankFromParts(
          anyClosed, costComplete, openSpreadBps, dirFlipped === 1, historyMeanAnn, depthStatus, stability, netUsd,
        );
        const qualityScore = qualityScoreFromParts(historyMeanAnn, netAnn, stability);

        const cand: LightweightCandidate = {
          longLeg,
          shortLeg,
          venueCount: n,
          oppRank,
          qualityRank,
          qualityScore,
          stratRank,
          stratNetScore,
          netUsd: netUsd ?? -Infinity,
          netAnn,
          historyMeanAnn: historyMeanAnn ?? -Infinity,
          paybackValid: costComplete && paybackDays !== null ? 1 : 0,
          paybackDays: paybackDays ?? Infinity,
          gradeRank: stabilityGradeRank(stability?.grade),
          dirFlipped,
          sameDirPct: stability?.sameDirPct ?? -1,
          meanDiff: stability?.meanDiff ?? -Infinity,
          openValid: openSpreadBps !== null ? 1 : 0,
          openSpreadBps: openSpreadBps ?? -Infinity,
        };

        if (viewMode === 'bestPerAsset') {
          const rankDiff = sort === 'qualityDesc'
            ? (assetBest ? assetBest.qualityRank - cand.qualityRank : 0)
            : strategy !== 'all' && sort === 'netDesc'
              ? (assetBest ? assetBest.stratRank - cand.stratRank : 0)
              : (assetBest ? assetBest.oppRank - cand.oppRank : 0);
          if (!assetBest || (rankDiff || compareLightweight(cand, assetBest, sort, strategy)) < 0) {
            assetBest = cand;
          }
        } else {
          selected.push(cand);
        }
      }
    }
    if (viewMode === 'bestPerAsset' && assetBest) {
      selected.push(assetBest);
    }
  }

  selected.sort((a, b) => compareLightweight(a, b, sort, strategy));

  const pageSize = Math.max(10, Math.min(200, Math.floor(query.pageSize)));
  const totalFiltered = selected.length;
  const totalPages = Math.max(1, Math.ceil(totalFiltered / pageSize));
  const page = Math.max(1, Math.min(totalPages, Math.floor(query.page)));
  const start = (page - 1) * pageSize;
  const pageSlice = selected.slice(start, start + pageSize);

  const rowOpts = {
    ...query,
    now: evalNow,
    lookupDepth: options.lookupDepth,
    lookupStability: options.lookupStability,
    lookupSettled: options.lookupSettled,
    lookupSettledStatus: options.lookupSettledStatus,
    lookupFundamentals: options.lookupFundamentals,
    lookupLegLiquidity: options.lookupLegLiquidity,
    watchedId: null as string | null,
  };
  const rows = pageSlice.map(c => {
    rowOpts.watchedId = watches?.size
      ? (watches.get(`${c.longLeg.assetKey}\0${c.longLeg.venue}\0${c.shortLeg.venue}`) ?? null)
      : null;
    return buildOpportunityRow(c.longLeg, c.shortLeg, c.venueCount, rowOpts);
  });

  return {
    multiVenueAssets,
    totalCandidatePairs,
    highStabilityPairs,
    strongGapPairs,
    bestPair,
    totalFiltered,
    totalPages,
    rows,
  };
}

export function filterAndPaginateOpportunities(
  allPairs: readonly FundingArbOpportunityRow[],
  query: FundingArbStateQuery,
): {
  totalFiltered: number;
  totalPages: number;
  rows: FundingArbOpportunityRow[];
} {
  const searchUpper = query.search.trim().toUpperCase();
  const minGapDec = query.minGapAnnPct !== null ? query.minGapAnnPct / 100 : null;
  const strategy = query.strategy ?? 'all';
  const venueIncludeSet = query.venues && query.venues.length > 0 ? new Set<FundingArbVenueId>(query.venues) : null;
  const venueExcludeSet = query.excludeVenues && query.excludeVenues.length > 0 ? new Set<FundingArbVenueId>(query.excludeVenues) : null;
  const hasFdvFilter = (query.minFdvUsd != null && query.minFdvUsd > 0) || (query.maxRank != null && query.maxRank > 0);
  const hasLiqFilter = (query.minVolume24hUsd != null && query.minVolume24hUsd > 0) || (query.minOiUsd != null && query.minOiUsd > 0);

  const filtered = allPairs.filter(row => {
    if (!matchesOpportunityStrategyFilter(row, strategy)) return false;
    if (query.category !== 'all' && row.category !== query.category) return false;
    if (query.venue !== 'all' && row.longVenue !== query.venue && row.shortVenue !== query.venue) return false;
    if (venueIncludeSet && (!venueIncludeSet.has(row.longVenue) || !venueIncludeSet.has(row.shortVenue))) return false;
    if (venueExcludeSet && (venueExcludeSet.has(row.longVenue) || venueExcludeSet.has(row.shortVenue))) return false;
    if (hasFdvFilter && row.category === 'crypto') {
      if (!matchesHighFdv(row.fundamentals ?? null, { maxMarketCapRank: query.maxRank, minFdvUsd: query.minFdvUsd })) return false;
    }
    if (hasLiqFilter) {
      const liqOpts = {
        minVolume24hUsd: query.minVolume24hUsd,
        minOiUsd: query.minOiUsd,
        allowUnsupportedOiByVolume: query.allowUnsupportedOiByVolume,
      };
      const lEval = evaluateLegLiquidity(
        { venue: row.longVenue, volume24hUsd: row.liquidity?.longVolume24hUsd ?? null, openInterestUsd: row.liquidity?.longOpenInterestUsd ?? null },
        liqOpts,
      );
      const sEval = evaluateLegLiquidity(
        { venue: row.shortVenue, volume24hUsd: row.liquidity?.shortVolume24hUsd ?? null, openInterestUsd: row.liquidity?.shortOpenInterestUsd ?? null },
        liqOpts,
      );
      if (!lEval.pass || !sEval.pass) return false;
    }
    if (searchUpper) {
      const symHit = row.symbol.toUpperCase().includes(searchUpper)
        || row.longSymbol.toUpperCase().includes(searchUpper)
        || row.shortSymbol.toUpperCase().includes(searchUpper);
      if (!symHit) return false;
    }
    if (query.excludeFlipped) {
      if (row.stability?.directionFlipped) return false;
      if (row.stability?.sufficient && (row.stability.dominantDir !== 'positive' || (row.historyMeanAnn ?? row.stability.meanDiff) <= 0)) {
        return false;
      }
    }
    if (query.maxStdAnnPct != null) {
      if (!row.stability?.sufficient || row.stability.stdDiff === null || !Number.isFinite(row.stability.stdDiff) || row.stability.stdDiff < 0 || row.stability.stdDiff * 100 > query.maxStdAnnPct + 1e-9) {
        return false;
      }
    }
    if (query.stability === 'high' && row.stability?.grade !== 'high') return false;
    if (query.stability === 'medium_plus' && row.stability?.grade !== 'high' && row.stability?.grade !== 'medium') return false;
    if (query.stability === 'sufficient' && !row.stability?.sufficient) return false;
    if (minGapDec !== null && row.netAnn < minGapDec) return false;
    if (query.maxPaybackDays !== null) {
      if (!row.cost.complete || row.cost.paybackDays === null || row.cost.paybackDays > query.maxPaybackDays) {
        return false;
      }
    }
    return true;
  });

  let selected = filtered;
  if (query.viewMode === 'bestPerAsset') {
    const bestByAsset = new Map<string, FundingArbOpportunityRow>();
    for (const row of filtered) {
      const prev = bestByAsset.get(row.assetKey);
      const rankDiff = !prev
        ? 0
        : query.sort === 'qualityDesc'
          ? qualityRankFromParts(prev.anyClosed, prev.cost.complete, prev.book.openSpreadBps, Boolean(prev.stability?.directionFlipped), prev.historyMeanAnn, prev.economics.depthStatus, prev.stability, prev.economics.netUsd)
            - qualityRankFromParts(row.anyClosed, row.cost.complete, row.book.openSpreadBps, Boolean(row.stability?.directionFlipped), row.historyMeanAnn, row.economics.depthStatus, row.stability, row.economics.netUsd)
          : strategy !== 'all' && query.sort === 'netDesc'
            ? strategyValidRank(prev.anyClosed, prev.cost.complete, Boolean(prev.stability?.directionFlipped), prev.economics.depthStatus)
              - strategyValidRank(row.anyClosed, row.cost.complete, Boolean(row.stability?.directionFlipped), row.economics.depthStatus)
            : opportunityRank(prev) - opportunityRank(row);
      if (!prev || (rankDiff || compareOpportunityRows(row, prev, query.sort, strategy)) < 0) {
        bestByAsset.set(row.assetKey, row);
      }
    }
    selected = [...bestByAsset.values()];
  }

  selected.sort((a, b) => compareOpportunityRows(a, b, query.sort, strategy));

  const pageSize = Math.max(10, Math.min(200, Math.floor(query.pageSize)));
  const totalFiltered = selected.length;
  const totalPages = Math.max(1, Math.ceil(totalFiltered / pageSize));
  const page = Math.max(1, Math.min(totalPages, Math.floor(query.page)));
  const start = (page - 1) * pageSize;

  return {
    totalFiltered,
    totalPages,
    rows: selected.slice(start, start + pageSize),
  };
}
