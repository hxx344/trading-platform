// Var 标的筛选前端纯逻辑层（docs/var-screener.md）：
// 应答解析、全市场双低百分位评分、筛选与排序、关注列表提取、表单持久化与文案格式化。不依赖 DOM。
import {
  FUNDING_HISTORY_HOURS,
  FUNDING_HISTORY_WINDOWS,
  buildLowPercentiles,
  type AssetCategory,
  type ConnectionState,
  type ContractType,
  type ExternalFundingSourceKind,
  type ExternalFundingSummary,
  type ExternalFundingVenueStatus,
  type ExternalVenueFunding,
  type FundingDominantDirection,
  type FundingHistoryHours,
  type FundingHistoryMeta,
  type FundingHistoryPoint,
  type FundingHistoryWindow,
  type FundingStabilityGrade,
  type MarketStatus,
  type PairFundingDetailStats,
  type PairFundingStability,
  type PriceFeedState,
  type VarScreenerFundingStatsView,
  type VarScreenerHistoryView,
  type VarScreenerItem,
  type VarScreenerView,
} from '../../src/var-screener/model.ts';
export type {
  ExternalVenueFunding,
  FundingDominantDirection,
  FundingHistoryHours,
  FundingHistoryMeta,
  FundingHistoryPoint,
  FundingHistoryWindow,
  FundingStabilityGrade,
  PairFundingDetailStats,
  PairFundingStability,
  VarScreenerFundingStatsView,
  VarScreenerHistoryView,
  VarScreenerView,
};
export { FUNDING_HISTORY_HOURS, FUNDING_HISTORY_WINDOWS };

export const EXTERNAL_VENUE_IDS = [
  'binance',
  'bybit',
  'okx',
  'bitget',
  'gate',
  'hyperliquid',
  'lighter',
  'aster',
  'kraken',
  'rh-lighter',
  'entropy',
] as const;

export const VENUE_LABELS: Record<string, string> = {
  binance: 'Binance',
  bybit: 'Bybit',
  okx: 'OKX',
  bitget: 'Bitget',
  gate: 'Gate',
  hyperliquid: 'Hyperliquid',
  lighter: 'Lighter',
  aster: 'Aster',
  kraken: 'Kraken',
  'rh-lighter': 'rh-Lighter',
  entropy: 'Entropy',
};

export const VENUE_SHORT_LABELS: Record<string, string> = {
  binance: 'BN',
  bybit: 'BB',
  okx: 'OKX',
  bitget: 'BG',
  gate: 'Gate',
  hyperliquid: 'HL',
  lighter: 'LT',
  aster: 'AST',
  kraken: 'KRK',
  'rh-lighter': 'RH',
  entropy: 'ENT',
};

export const venueLabel = (venue: string): string => VENUE_LABELS[venue] ?? venue;
export const venueShortLabel = (venue: string): string => VENUE_SHORT_LABELS[venue] ?? venue.toUpperCase();

export const VAR_SCREENER_PATH = '/api/var-screener';
export const VAR_SCREENER_WATCH_PATH = '/api/var-screener/watch';
export const VAR_SCREENER_FUNDING_STATS_PATH = '/api/var-screener/funding-stats';
export const VAR_SCREENER_HISTORY_PATH = '/api/var-screener/history';
export const VAR_SCREENER_REFRESH_MS = 3_000;
export const VAR_SCREENER_FUNDING_STATS_REFRESH_MS = 60_000;
export const VAR_SCREENER_READ_TIMEOUT_MS = 10_000;
export const VAR_SCREENER_STALE_QUOTE_MS = 10 * 60_000;
export const VAR_SCREENER_FILTERS_KEY = 'tp:var-screener-filters:v1';
export const PAYBACK_FLAT_THRESHOLD = 1e-4;

export type SpreadTier = 'base' | '1k' | '100k';
export type MetricBasis = 'current' | 'median24h';
export type PaybackBasis = 'current' | 'history';
export type ExternalExecMode = 'taker' | 'maker';
export type StabilityFilter = 'all' | 'sufficient' | 'high' | 'medium_plus';
export type SortMode =
  | 'score'
  | 'spreadAsc'
  | 'oiAsc'
  | 'volumeDesc'
  | 'fundingAbsDesc'
  | 'fundingGapDesc'
  | 'paybackAsc'
  | 'stabilityDesc'
  | 'histGapDesc';
export type FundingGapDirection = 'long_var_short_ext' | 'short_var_long_ext' | 'flat';

export interface BestFundingGap {
  venue: string;
  symbol: string;
  varAnnualized: number;
  extAnnualized: number;
  absGapAnnualized: number;
  direction: FundingGapDirection;
}

export interface PairPayback {
  venue: string;
  symbol: string;
  varSpreadBps: number;
  extSpreadBps: number | null;
  extTakerFeeBps: number | null;
  totalCostBps: number;
  complete: boolean;
  missingNote: string | null;
  absGapAnnualized: number | null;
  basis: PaybackBasis;
  execMode: ExternalExecMode;
  hours: number | null;
  days: number | null;
  direction: FundingGapDirection;
}

export interface VarScreenerFilters {
  query: string;
  spreadTier: SpreadTier;
  basis: MetricBasis;
  minOiUsd: number | null;
  maxOiUsd: number | null;
  maxSpreadBps: number | null;
  minVolume24hUsd: number | null;
  category: 'all' | AssetCategory;
  contractType: 'all' | ContractType;
  externalVenue: string;
  onlyOpen: boolean;
  hideStale: boolean;
  onlyLive: boolean;
  sort: SortMode;
  historyWindow: FundingHistoryWindow;
  paybackBasis: PaybackBasis;
  extExecMode: ExternalExecMode;
  stabilityFilter: StabilityFilter;
  maxPaybackDays: number | null;
}

export const DEFAULT_VAR_SCREENER_FILTERS: VarScreenerFilters = {
  query: '',
  spreadTier: '1k',
  basis: 'current',
  minOiUsd: null,
  maxOiUsd: 100_000,
  maxSpreadBps: 10,
  minVolume24hUsd: null,
  category: 'all',
  contractType: 'all',
  externalVenue: 'all',
  onlyOpen: true,
  hideStale: true,
  onlyLive: false,
  sort: 'score',
  historyWindow: '24h',
  paybackBasis: 'current',
  extExecMode: 'taker',
  stabilityFilter: 'all',
  maxPaybackDays: null,
};

export interface VarScreenerRow {
  item: VarScreenerItem;
  oi: number | null;
  spread: number | null;
  spreadMedian24h: number | null;
  oiPercentile: number | null;
  spreadPercentile: number | null;
  /** 0-100，越高表示 OI 与点差同时越低 */
  score: number | null;
  staleQuote: boolean;
  bestFundingGap: BestFundingGap | null;
  visibleExternalFunding: ExternalVenueFunding[];
  stabilityByVenue: Record<string, PairFundingStability>;
  paybackByVenue: Record<string, PairPayback>;
  focusVenue: string | null;
  focusStability: PairFundingStability | null;
  focusPayback: PairPayback | null;
  directionFlipped: boolean;
}

export interface VarScreenerResult {
  rows: VarScreenerRow[];
  eligibleCount: number;
  openCount: number;
  matchedExternalCount: number;
  topFundingGap: { symbol: string; gap: BestFundingGap } | null;
  fastestPayback: { symbol: string; payback: PairPayback } | null;
  stableCount: number;
  minSpreadBps: number | null;
  medianSpreadBps: number | null;
  medianOiUsd: number | null;
}

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const optNum = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const reqNum = (v: unknown): number => {
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error('Var 标的筛选应答格式不正确');
  return v;
};
const optStr = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
const STATES: readonly ConnectionState[] = ['connecting', 'open', 'retrying', 'closed'];
const CATEGORIES: readonly AssetCategory[] = ['crypto', 'equity', 'etf', 'commodity', 'index', 'other'];
const CONTRACT_TYPES: readonly ContractType[] = ['perpetual', 'swap', 'other'];
const MARKET_STATUSES: readonly MarketStatus[] = ['open', 'closed', 'unknown'];
const PRICE_STATES: readonly PriceFeedState[] = ['idle', 'pending', 'live', 'unsupported'];
const EXT_SOURCES: readonly ExternalFundingSourceKind[] = ['monitor', 'public_rest', 'idle'];
const VALID_EXT_VENUE_FILTER = new Set<string>(['all', 'any', ...EXTERNAL_VENUE_IDS]);
const VALID_GRADES: readonly FundingStabilityGrade[] = ['high', 'medium', 'low', 'insufficient'];
const VALID_DOMINANT_DIRS: readonly FundingDominantDirection[] = ['long_var_short_ext', 'short_var_long_ext', 'flat'];
const VALID_SORTS = new Set<SortMode>([
  'score',
  'spreadAsc',
  'oiAsc',
  'volumeDesc',
  'fundingAbsDesc',
  'fundingGapDesc',
  'paybackAsc',
  'stabilityDesc',
  'histGapDesc',
]);

function parseExternalFundingEntry(raw: unknown): ExternalVenueFunding | null {
  if (!isObj(raw) || typeof raw.venue !== 'string' || !raw.venue || typeof raw.symbol !== 'string' || !raw.symbol) {
    return null;
  }
  const annualized = optNum(raw.annualized);
  const rate = optNum(raw.rate);
  const intervalHours = optNum(raw.intervalHours);
  if (annualized === null || rate === null || intervalHours === null || intervalHours <= 0) return null;
  const spreadBps = optNum(raw.spreadBps);
  const takerFeeBps = optNum(raw.takerFeeBps);
  return {
    venue: raw.venue,
    symbol: raw.symbol,
    annualized,
    rate,
    intervalHours,
    nextAt: optNum(raw.nextAt),
    spreadBps: spreadBps !== null && spreadBps >= 0 ? spreadBps : null,
    takerFeeBps: takerFeeBps !== null && takerFeeBps >= 0 ? takerFeeBps : null,
  };
}

function parseFundingHistoryMeta(raw: unknown): FundingHistoryMeta | undefined {
  if (!isObj(raw)) return undefined;
  return {
    enabled: raw.enabled === true,
    persisted: raw.persisted === true,
    stepMinutes: optNum(raw.stepMinutes) ?? 15,
    retentionDays: optNum(raw.retentionDays) ?? 8,
    pairCount: optNum(raw.pairCount) ?? 0,
    bucketCount: optNum(raw.bucketCount) ?? 0,
    oldestAt: optNum(raw.oldestAt),
    latestAt: optNum(raw.latestAt),
    error: optStr(raw.error),
  };
}

function parsePairStability(raw: unknown): PairFundingStability | null {
  if (!isObj(raw) || typeof raw.symbol !== 'string' || !raw.symbol || typeof raw.venue !== 'string' || !raw.venue) {
    return null;
  }
  const samples = optNum(raw.samples);
  const spanHours = optNum(raw.spanHours);
  const meanVar = optNum(raw.meanVar);
  const meanExt = optNum(raw.meanExt);
  const meanDiff = optNum(raw.meanDiff);
  const medianDiff = optNum(raw.medianDiff);
  const flips = optNum(raw.flips);
  const latestAt = optNum(raw.latestAt);
  const dominantDir = VALID_DOMINANT_DIRS.find(d => d === raw.dominantDir);
  const grade = VALID_GRADES.find(g => g === raw.grade);
  if (
    samples === null || spanHours === null || meanVar === null || meanExt === null
    || meanDiff === null || medianDiff === null || flips === null || latestAt === null
    || !dominantDir || !grade
  ) {
    return null;
  }
  return {
    symbol: raw.symbol,
    venue: raw.venue,
    samples,
    spanHours,
    meanVar,
    meanExt,
    meanDiff,
    medianDiff,
    stdDiff: optNum(raw.stdDiff),
    dominantDir,
    sameDirPct: optNum(raw.sameDirPct),
    flips,
    sufficient: raw.sufficient === true,
    grade,
    latestAt,
  };
}

function parsePairDetailStats(raw: unknown): PairFundingDetailStats | null {
  const base = parsePairStability(raw);
  if (!base || !isObj(raw)) return null;
  const minDiff = optNum(raw.minDiff);
  const maxDiff = optNum(raw.maxDiff);
  if (minDiff === null || maxDiff === null) return null;
  return {
    ...base,
    iqrDiff: optNum(raw.iqrDiff),
    minDiff,
    maxDiff,
  };
}

function parseHistoryPoint(raw: unknown): FundingHistoryPoint | null {
  if (!isObj(raw)) return null;
  const at = optNum(raw.at);
  const varAnn = optNum(raw.varAnn);
  const extAnn = optNum(raw.extAnn);
  const diffAnn = optNum(raw.diffAnn);
  if (at === null || varAnn === null || extAnn === null || diffAnn === null) return null;
  return {
    at,
    varAnn,
    extAnn,
    diffAnn,
    varSpreadBaseBps: optNum(raw.varSpreadBaseBps),
    varSpread1kBps: optNum(raw.varSpread1kBps),
    varSpread100kBps: optNum(raw.varSpread100kBps),
    extSpreadBps: optNum(raw.extSpreadBps),
    extTakerFeeBps: optNum(raw.extTakerFeeBps),
  };
}

export function parseVarFundingStats(raw: unknown): VarScreenerFundingStatsView {
  if (!isObj(raw) || !Array.isArray(raw.pairs)) {
    throw new Error('Var 历史资金费统计应答格式不正确');
  }
  const window = FUNDING_HISTORY_WINDOWS.find(w => w === raw.window);
  if (!window) throw new Error('Var 历史资金费统计窗口无效');
  return {
    window,
    windowHours: optNum(raw.windowHours) ?? (window === '24h' ? 24 : window === '3d' ? 72 : 168),
    generatedAt: optNum(raw.generatedAt),
    persisted: raw.persisted === true,
    stepMinutes: optNum(raw.stepMinutes) ?? 15,
    minSamples: optNum(raw.minSamples) ?? 16,
    minSpanHours: optNum(raw.minSpanHours) ?? 4,
    error: optStr(raw.error),
    pairs: raw.pairs.map(parsePairStability).filter((p): p is PairFundingStability => p !== null),
  };
}

export function parseVarFundingHistory(raw: unknown): VarScreenerHistoryView {
  if (!isObj(raw) || typeof raw.symbol !== 'string' || typeof raw.venue !== 'string' || !Array.isArray(raw.points)) {
    throw new Error('Var 历史资金费明细应答格式不正确');
  }
  const hours = FUNDING_HISTORY_HOURS.find(h => h === raw.hours);
  if (!hours) throw new Error('Var 历史资金费明细窗口无效');
  return {
    symbol: raw.symbol,
    venue: raw.venue,
    hours,
    generatedAt: optNum(raw.generatedAt),
    persisted: raw.persisted === true,
    stepMinutes: optNum(raw.stepMinutes) ?? 15,
    minSamples: optNum(raw.minSamples) ?? 16,
    minSpanHours: optNum(raw.minSpanHours) ?? 4,
    error: optStr(raw.error),
    stats: raw.stats === null ? null : parsePairDetailStats(raw.stats),
    points: raw.points.map(parseHistoryPoint).filter((p): p is FundingHistoryPoint => p !== null),
  };
}

function parseExternalVenueStatus(raw: unknown): ExternalFundingVenueStatus | null {
  if (!isObj(raw) || typeof raw.id !== 'string' || !raw.id || typeof raw.name !== 'string') return null;
  return {
    id: raw.id,
    name: raw.name,
    ok: raw.ok === true,
    count: optNum(raw.count) ?? 0,
    updatedAt: optNum(raw.updatedAt),
    error: optStr(raw.error),
  };
}

function parseExternalSummary(raw: unknown): ExternalFundingSummary {
  if (!isObj(raw)) {
    return { source: 'idle', updatedAt: null, matchedSymbols: 0, venues: [] };
  }
  const source = EXT_SOURCES.find(s => s === raw.source) ?? 'idle';
  const venues = Array.isArray(raw.venues)
    ? raw.venues.map(parseExternalVenueStatus).filter((v): v is ExternalFundingVenueStatus => v !== null)
    : [];
  return {
    source,
    updatedAt: optNum(raw.updatedAt),
    matchedSymbols: optNum(raw.matchedSymbols) ?? 0,
    venues,
  };
}

function parseItem(raw: unknown): VarScreenerItem | null {
  if (!isObj(raw) || typeof raw.ticker !== 'string' || typeof raw.symbol !== 'string') return null;
  const markPrice = optNum(raw.markPrice);
  if (markPrice === null || markPrice <= 0) return null;
  const liveRaw = isObj(raw.livePrice) ? raw.livePrice : {};
  const liveState = PRICE_STATES.find(s => s === liveRaw.state) ?? 'idle';
  const category = CATEGORIES.find(c => c === raw.category) ?? 'other';
  const contractType = CONTRACT_TYPES.find(c => c === raw.contractType) ?? 'other';
  const marketStatus = MARKET_STATUSES.find(s => s === raw.marketStatus) ?? 'unknown';
  const externalFunding = Array.isArray(raw.externalFunding)
    ? raw.externalFunding.map(parseExternalFundingEntry).filter((x): x is ExternalVenueFunding => x !== null)
    : [];
  return {
    ticker: raw.ticker,
    symbol: raw.symbol,
    name: typeof raw.name === 'string' ? raw.name : '',
    contractType,
    category,
    markPrice,
    volume24hUsd: optNum(raw.volume24hUsd),
    longOiUsd: optNum(raw.longOiUsd),
    shortOiUsd: optNum(raw.shortOiUsd),
    totalOiUsd: optNum(raw.totalOiUsd),
    fundingAnnualized: optNum(raw.fundingAnnualized),
    fundingIntervalS: optNum(raw.fundingIntervalS),
    spreadBaseBps: optNum(raw.spreadBaseBps),
    spread1kBps: optNum(raw.spread1kBps),
    spread100kBps: optNum(raw.spread100kBps),
    quoteUpdatedAt: optNum(raw.quoteUpdatedAt),
    marketStatus,
    quoteStale: typeof raw.quoteStale === 'boolean' ? raw.quoteStale : optNum(raw.quoteUpdatedAt) === null,
    oiMedian24h: optNum(raw.oiMedian24h),
    spreadBaseMedian24h: optNum(raw.spreadBaseMedian24h),
    spread1kMedian24h: optNum(raw.spread1kMedian24h),
    spread100kMedian24h: optNum(raw.spread100kMedian24h),
    historySamples: optNum(raw.historySamples) ?? 0,
    watched: raw.watched === true,
    livePrice: {
      state: liveState,
      markPrice: optNum(liveRaw.markPrice),
      indexPrice: optNum(liveRaw.indexPrice),
      at: optNum(liveRaw.at),
      receivedAt: optNum(liveRaw.receivedAt),
      driftBps: optNum(liveRaw.driftBps),
    },
    externalFunding,
  };
}

export function parseVarScreener(raw: unknown): VarScreenerView {
  if (!isObj(raw) || !isObj(raw.rest) || !isObj(raw.marketStatusWs) || !isObj(raw.pricesWs) || !isObj(raw.history) || !isObj(raw.platform) || !Array.isArray(raw.items)) {
    throw new Error('Var 标的筛选应答格式不正确');
  }
  const { rest, marketStatusWs, pricesWs, history, platform } = raw;
  const statusWsState = STATES.find(s => s === marketStatusWs.state);
  const pricesWsState = STATES.find(s => s === pricesWs.state);
  if (!statusWsState || !pricesWsState) throw new Error('Var 标的筛选应答格式不正确');
  const fundingHistory = parseFundingHistoryMeta(raw.fundingHistory);
  return {
    rest: {
      at: optNum(rest.at),
      error: optStr(rest.error),
      staleAfterMs: optNum(rest.staleAfterMs) ?? 90_000,
      stale: rest.stale === true,
    },
    marketStatusWs: {
      state: statusWsState,
      since: reqNum(marketStatusWs.since),
      lastMessageAt: optNum(marketStatusWs.lastMessageAt),
      reconnects: optNum(marketStatusWs.reconnects) ?? 0,
      knownCount: optNum(marketStatusWs.knownCount) ?? 0,
      openCount: optNum(marketStatusWs.openCount) ?? 0,
      closedCount: optNum(marketStatusWs.closedCount) ?? 0,
    },
    pricesWs: {
      active: pricesWs.active === true,
      state: pricesWsState,
      since: reqNum(pricesWs.since),
      lastTickAt: optNum(pricesWs.lastTickAt),
      reconnects: optNum(pricesWs.reconnects) ?? 0,
      watching: Array.isArray(pricesWs.watching)
        ? pricesWs.watching.filter((s): s is string => typeof s === 'string')
        : [],
      confirmedCount: optNum(pricesWs.confirmedCount) ?? 0,
      unsupportedCount: optNum(pricesWs.unsupportedCount) ?? 0,
      limit: optNum(pricesWs.limit) ?? 20,
    },
    history: {
      windowHours: optNum(history.windowHours) ?? 0,
      totalSnapshots: optNum(history.totalSnapshots) ?? 0,
      oldestAt: optNum(history.oldestAt),
    },
    ...(fundingHistory ? { fundingHistory } : {}),
    externalFunding: parseExternalSummary(raw.externalFunding),
    platform: {
      totalVolume24hUsd: optNum(platform.totalVolume24hUsd),
      cumulativeVolumeUsd: optNum(platform.cumulativeVolumeUsd),
      tvlUsd: optNum(platform.tvlUsd),
      totalOpenInterestUsd: optNum(platform.totalOpenInterestUsd),
      numMarkets: optNum(platform.numMarkets),
    },
    items: raw.items.map(parseItem).filter((item): item is VarScreenerItem => item !== null),
  };
}

export function computeBestFundingGap(
  varAnnualized: number | null,
  venues: readonly ExternalVenueFunding[],
  selectedVenue = 'all',
): BestFundingGap | null {
  if (varAnnualized === null || !Number.isFinite(varAnnualized) || venues.length === 0) return null;
  const scoped = selectedVenue !== 'all' && selectedVenue !== 'any'
    ? venues.filter(v => v.venue === selectedVenue)
    : venues;
  let best: BestFundingGap | null = null;
  for (const ext of scoped) {
    const diff = ext.annualized - varAnnualized;
    const absGap = Math.abs(diff);
    const direction: FundingGapDirection = absGap < 1e-6
      ? 'flat'
      : diff > 0
        ? 'long_var_short_ext'
        : 'short_var_long_ext';
    if (!best || absGap > best.absGapAnnualized) {
      best = {
        venue: ext.venue,
        symbol: ext.symbol,
        varAnnualized,
        extAnnualized: ext.annualized,
        absGapAnnualized: absGap,
        direction,
      };
    }
  }
  return best;
}

export function computePairPayback(
  varSpreadBps: number | null,
  varAnnualized: number | null,
  ext: ExternalVenueFunding,
  stability: PairFundingStability | null,
  basis: PaybackBasis,
  execMode: ExternalExecMode,
): PairPayback | null {
  if (varSpreadBps === null || !Number.isFinite(varSpreadBps) || varSpreadBps < 0) return null;
  const extSpreadBps = ext.spreadBps !== undefined && ext.spreadBps !== null && Number.isFinite(ext.spreadBps) && ext.spreadBps >= 0
    ? ext.spreadBps
    : null;
  const extTakerFeeBps = ext.takerFeeBps !== undefined && ext.takerFeeBps !== null && Number.isFinite(ext.takerFeeBps) && ext.takerFeeBps >= 0
    ? ext.takerFeeBps
    : null;

  let totalCostBps = varSpreadBps;
  let complete = true;
  let missingNote: string | null = null;
  if (execMode === 'taker') {
    const hasSpread = extSpreadBps !== null;
    const hasFee = extTakerFeeBps !== null;
    if (hasSpread) totalCostBps += extSpreadBps;
    if (hasFee) totalCostBps += 2 * extTakerFeeBps;
    complete = hasSpread && hasFee;
    if (!hasSpread && !hasFee) missingNote = '仅含Var点差';
    else if (!hasSpread) missingNote = '未含外所点差';
    else if (!hasFee) missingNote = '未含外所费率';
  }
  totalCostBps = Math.round(totalCostBps * 100) / 100;

  let signedDiff: number | null = null;
  if (basis === 'current') {
    if (varAnnualized !== null && Number.isFinite(varAnnualized)) {
      signedDiff = ext.annualized - varAnnualized;
    }
  } else if (stability && stability.sufficient) {
    signedDiff = stability.meanDiff;
  }

  if (signedDiff === null) {
    return {
      venue: ext.venue,
      symbol: ext.symbol,
      varSpreadBps,
      extSpreadBps,
      extTakerFeeBps,
      totalCostBps,
      complete,
      missingNote,
      absGapAnnualized: null,
      basis,
      execMode,
      hours: null,
      days: null,
      direction: 'flat',
    };
  }

  const absGap = Math.abs(signedDiff);
  const direction: FundingGapDirection = absGap <= PAYBACK_FLAT_THRESHOLD
    ? 'flat'
    : signedDiff > 0
      ? 'long_var_short_ext'
      : 'short_var_long_ext';
  if (absGap <= PAYBACK_FLAT_THRESHOLD) {
    return {
      venue: ext.venue,
      symbol: ext.symbol,
      varSpreadBps,
      extSpreadBps,
      extTakerFeeBps,
      totalCostBps,
      complete,
      missingNote,
      absGapAnnualized: absGap,
      basis,
      execMode,
      hours: Infinity,
      days: Infinity,
      direction,
    };
  }

  // 回本小时数 = (总摩擦成本 bp / 10000) / (年化费差 / 8760) = totalCostBps * 0.876 / absGap。
  const hours = (totalCostBps * 0.876) / absGap;
  return {
    venue: ext.venue,
    symbol: ext.symbol,
    varSpreadBps,
    extSpreadBps,
    extTakerFeeBps,
    totalCostBps,
    complete,
    missingNote,
    absGapAnnualized: absGap,
    basis,
    execMode,
    hours,
    days: hours / 24,
    direction,
  };
}

const GRADE_ORDER: Record<FundingStabilityGrade, number> = {
  high: 3,
  medium: 2,
  low: 1,
  insufficient: 0,
};

export function compareStabilityDesc(a: PairFundingStability | null, b: PairFundingStability | null): number {
  if (!a && !b) return 0;
  if (!a) return 1;
  if (!b) return -1;
  if (a.sufficient !== b.sufficient) return a.sufficient ? -1 : 1;
  if (GRADE_ORDER[a.grade] !== GRADE_ORDER[b.grade]) return GRADE_ORDER[b.grade] - GRADE_ORDER[a.grade];
  const sameA = a.sameDirPct ?? -1;
  const sameB = b.sameDirPct ?? -1;
  if (sameA !== sameB) return sameB - sameA;
  if (a.flips !== b.flips) return a.flips - b.flips;
  return Math.abs(b.meanDiff) - Math.abs(a.meanDiff);
}

export function comparePaybackAsc(a: PairPayback | null, b: PairPayback | null): number {
  const validA = a !== null && a.hours !== null && Number.isFinite(a.hours);
  const validB = b !== null && b.hours !== null && Number.isFinite(b.hours);
  if (!validA && !validB) return 0;
  if (!validA) return 1;
  if (!validB) return -1;
  // 完整成本项优先于缺外所点差/费率的「≥」下界项，避免信息不全对压过完整成本对。
  if (a!.complete !== b!.complete) return a!.complete ? -1 : 1;
  return a!.hours! - b!.hours!;
}

export function resolveActiveFundingStats(
  data: VarScreenerFundingStatsView | null,
  window: FundingHistoryWindow,
  unsupported: boolean,
): VarScreenerFundingStatsView | null {
  if (unsupported || !data || data.window !== window) return null;
  return data;
}

export function resolveHistoryPanelState({
  history,
  symbol,
  selectedVenue,
  hours,
  chartWindow,
  pageWindow,
  loading,
  fallbackStability,
}: {
  history: VarScreenerHistoryView | null;
  symbol: string;
  selectedVenue: string | null;
  hours: FundingHistoryHours;
  chartWindow: FundingHistoryWindow;
  pageWindow: FundingHistoryWindow;
  loading: boolean;
  fallbackStability: PairFundingStability | null;
}): {
  matchedHistory: VarScreenerHistoryView | null;
  detailStats: PairFundingDetailStats | null;
  selectedStats: PairFundingStability | PairFundingDetailStats | null;
} {
  const matchedHistory = history
    && selectedVenue !== null
    && history.symbol === symbol
    && history.venue === selectedVenue
    && history.hours === hours
    ? history
    : null;
  const detailStats = matchedHistory?.stats ?? null;
  // 仅在同一窗口首次加载在途时使用外层缓存占位；切窗/切所或接口返回空数据时绝不回退展示其他窗口统计。
  const selectedStats = detailStats
    ?? (!matchedHistory && loading && chartWindow === pageWindow ? fallbackStability : null);
  return { matchedHistory, detailStats, selectedStats };
}

export function windowToHours(window: FundingHistoryWindow): FundingHistoryHours {
  if (window === '24h') return 24;
  if (window === '3d') return 72;
  return 168;
}

export function pickSpread(item: VarScreenerItem, tier: SpreadTier, basis: MetricBasis): number | null {
  if (basis === 'median24h') {
    if (tier === 'base') return item.spreadBaseMedian24h;
    if (tier === '1k') return item.spread1kMedian24h;
    return item.spread100kMedian24h;
  }
  if (tier === 'base') return item.spreadBaseBps;
  if (tier === '1k') return item.spread1kBps;
  return item.spread100kBps;
}

export function pickOi(item: VarScreenerItem, basis: MetricBasis): number | null {
  return basis === 'median24h' ? item.oiMedian24h : item.totalOiUsd;
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function matchesQuery(item: VarScreenerItem, query: string): boolean {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const text = `${item.symbol} ${item.ticker} ${item.name}`.toLowerCase();
  return words.every(word => text.includes(word));
}

export function filterAndRankVarScreener(
  view: VarScreenerView,
  filters: VarScreenerFilters,
  now = Date.now(),
  fundingStats?: VarScreenerFundingStatsView | null,
): VarScreenerResult {
  const poolOi: { id: string; value: number }[] = [];
  const poolSpread: { id: string; value: number }[] = [];

  for (const item of view.items) {
    if (item.marketStatus === 'closed') continue;
    const oi = pickOi(item, filters.basis);
    const spread = pickSpread(item, filters.spreadTier, filters.basis);
    if (oi === null || spread === null) continue;
    poolOi.push({ id: item.ticker, value: oi });
    poolSpread.push({ id: item.ticker, value: spread });
  }

  const oiPctMap = buildLowPercentiles(poolOi);
  const spreadPctMap = buildLowPercentiles(poolSpread);
  const stabilityIndex = new Map<string, Map<string, PairFundingStability>>();
  if (fundingStats) {
    for (const pair of fundingStats.pairs) {
      let byVenue = stabilityIndex.get(pair.symbol);
      if (!byVenue) {
        byVenue = new Map();
        stabilityIndex.set(pair.symbol, byVenue);
      }
      byVenue.set(pair.venue, pair);
    }
  }
  const statusKnown = view.marketStatusWs.state === 'open' || view.marketStatusWs.knownCount > 0;
  const serverRefAt = view.rest.at ?? now;
  let openCount = 0;

  const rows: VarScreenerRow[] = [];
  for (const item of view.items) {
    if (item.marketStatus !== 'closed') openCount++;
    const oi = pickOi(item, filters.basis);
    const spread = pickSpread(item, filters.spreadTier, filters.basis);
    const spreadMedian24h = pickSpread(item, filters.spreadTier, 'median24h');
    const staleQuote = item.quoteStale
      || item.quoteUpdatedAt === null
      || serverRefAt - item.quoteUpdatedAt > VAR_SCREENER_STALE_QUOTE_MS;
    const oiPct = oiPctMap.get(item.ticker) ?? null;
    const spreadPct = spreadPctMap.get(item.ticker) ?? null;
    const score = oiPct !== null && spreadPct !== null
      ? Math.round(100 - (oiPct + spreadPct) / 2)
      : null;

    if (!matchesQuery(item, filters.query)) continue;
    if (filters.category !== 'all' && item.category !== filters.category) continue;
    if (filters.contractType !== 'all' && item.contractType !== filters.contractType) continue;
    if (filters.onlyOpen) {
      if (item.marketStatus === 'closed') continue;
      if (statusKnown && item.marketStatus === 'unknown' && view.marketStatusWs.openCount > 0) continue;
    }
    if (filters.hideStale) {
      if (spread === null) continue;
      if (filters.basis === 'current' && staleQuote) continue;
    }
    if (filters.onlyLive && item.livePrice.state !== 'live') continue;

    if (filters.minOiUsd !== null && (oi === null || oi < filters.minOiUsd)) continue;
    if (filters.maxOiUsd !== null && (oi === null || oi > filters.maxOiUsd)) continue;
    if (filters.maxSpreadBps !== null && (spread === null || spread > filters.maxSpreadBps)) continue;
    if (filters.minVolume24hUsd !== null && (item.volume24hUsd === null || item.volume24hUsd < filters.minVolume24hUsd)) continue;
    if (filters.externalVenue === 'any' && item.externalFunding.length === 0) continue;
    if (
      filters.externalVenue !== 'all'
      && filters.externalVenue !== 'any'
      && !item.externalFunding.some(v => v.venue === filters.externalVenue)
    ) continue;

    const bestFundingGap = computeBestFundingGap(item.fundingAnnualized, item.externalFunding, filters.externalVenue);
    const visibleExternalFunding = filters.externalVenue !== 'all' && filters.externalVenue !== 'any'
      ? [...item.externalFunding].sort((a, b) => (a.venue === filters.externalVenue ? -1 : b.venue === filters.externalVenue ? 1 : 0))
      : item.externalFunding;

    const scopedExternal = filters.externalVenue !== 'all' && filters.externalVenue !== 'any'
      ? visibleExternalFunding.filter(v => v.venue === filters.externalVenue)
      : visibleExternalFunding;
    const symStats = stabilityIndex.get(item.symbol);
    const stabilityByVenue: Record<string, PairFundingStability> = {};
    const paybackByVenue: Record<string, PairPayback> = {};

    for (const ext of visibleExternalFunding) {
      const st = symStats?.get(ext.venue) ?? null;
      if (st) stabilityByVenue[ext.venue] = st;
      const pb = computePairPayback(spread, item.fundingAnnualized, ext, st, filters.paybackBasis, filters.extExecMode);
      if (pb) paybackByVenue[ext.venue] = pb;
    }

    const matchesStability = (st: PairFundingStability | null): boolean => {
      if (filters.stabilityFilter === 'all') return true;
      if (!st) return false;
      if (filters.stabilityFilter === 'sufficient') return st.sufficient;
      if (filters.stabilityFilter === 'high') return st.grade === 'high';
      return st.grade === 'high' || st.grade === 'medium';
    };
    const matchesPayback = (pb: PairPayback | null): boolean => {
      if (filters.maxPaybackDays === null) return true;
      return pb !== null && pb.days !== null && Number.isFinite(pb.days) && pb.days <= filters.maxPaybackDays;
    };

    // 先基于 scopedExternal 筛出满足稳定度与回本上限的合格外所集合，确保筛选结果与排序方式完全正交。
    const hasPairFilters = filters.stabilityFilter !== 'all' || filters.maxPaybackDays !== null;
    const eligibleVenues = hasPairFilters
      ? scopedExternal.filter(ext =>
          matchesStability(stabilityByVenue[ext.venue] ?? null) && matchesPayback(paybackByVenue[ext.venue] ?? null),
        )
      : scopedExternal;
    if (hasPairFilters && eligibleVenues.length === 0) continue;

    // 确定该行主表格展示与排序的焦点外所（始终从合格外所集合 eligibleVenues 中选取）。
    let focusVenue: string | null = null;
    if (filters.externalVenue !== 'all' && filters.externalVenue !== 'any') {
      focusVenue = eligibleVenues[0]?.venue ?? null;
    } else if (filters.sort === 'paybackAsc') {
      let bestPb: PairPayback | null = null;
      for (const ext of eligibleVenues) {
        const pb = paybackByVenue[ext.venue] ?? null;
        if (!pb || pb.hours === null || !Number.isFinite(pb.hours)) continue;
        if (comparePaybackAsc(pb, bestPb) < 0) bestPb = pb;
      }
      focusVenue = bestPb?.venue ?? computeBestFundingGap(item.fundingAnnualized, eligibleVenues)?.venue ?? eligibleVenues[0]?.venue ?? null;
    } else if (filters.sort === 'stabilityDesc') {
      let bestSt: PairFundingStability | null = null;
      for (const ext of eligibleVenues) {
        const st = stabilityByVenue[ext.venue] ?? null;
        if (st && compareStabilityDesc(st, bestSt) < 0) bestSt = st;
      }
      focusVenue = bestSt?.venue ?? computeBestFundingGap(item.fundingAnnualized, eligibleVenues)?.venue ?? eligibleVenues[0]?.venue ?? null;
    } else if (filters.sort === 'histGapDesc') {
      let bestHist: PairFundingStability | null = null;
      for (const ext of eligibleVenues) {
        const st = stabilityByVenue[ext.venue];
        if (!st || !st.sufficient) continue;
        if (!bestHist || Math.abs(st.meanDiff) > Math.abs(bestHist.meanDiff)) bestHist = st;
      }
      focusVenue = bestHist?.venue ?? computeBestFundingGap(item.fundingAnnualized, eligibleVenues)?.venue ?? eligibleVenues[0]?.venue ?? null;
    } else {
      const eligibleGap = computeBestFundingGap(item.fundingAnnualized, eligibleVenues);
      focusVenue = eligibleGap?.venue ?? eligibleVenues.find(ext => stabilityByVenue[ext.venue])?.venue ?? eligibleVenues[0]?.venue ?? null;
    }

    const focusStability = focusVenue ? (stabilityByVenue[focusVenue] ?? null) : null;
    const focusPayback = focusVenue ? (paybackByVenue[focusVenue] ?? null) : null;
    const focusExt = focusVenue ? eligibleVenues.find(ext => ext.venue === focusVenue) ?? null : null;
    const focusCurrentGap = focusExt ? computeBestFundingGap(item.fundingAnnualized, [focusExt]) : null;
    const directionFlipped = Boolean(
      focusStability
      && focusStability.sufficient
      && focusStability.dominantDir !== 'flat'
      && focusCurrentGap
      && focusCurrentGap.direction !== 'flat'
      && focusCurrentGap.direction !== focusStability.dominantDir,
    );

    rows.push({
      item,
      oi,
      spread,
      spreadMedian24h,
      oiPercentile: oiPct,
      spreadPercentile: spreadPct,
      score,
      staleQuote,
      bestFundingGap,
      visibleExternalFunding,
      stabilityByVenue,
      paybackByVenue,
      focusVenue,
      focusStability,
      focusPayback,
      directionFlipped,
    });
  }

  const cmpNumAsc = (a: number | null, b: number | null) => {
    const validA = a !== null && Number.isFinite(a);
    const validB = b !== null && Number.isFinite(b);
    if (!validA && !validB) return 0;
    if (!validA) return 1;
    if (!validB) return -1;
    return a! - b!;
  };
  const cmpNumDesc = (a: number | null, b: number | null) => {
    const validA = a !== null && Number.isFinite(a);
    const validB = b !== null && Number.isFinite(b);
    if (!validA && !validB) return 0;
    if (!validA) return 1;
    if (!validB) return -1;
    return b! - a!;
  };

  rows.sort((a, b) => {
    let primary = 0;
    switch (filters.sort) {
      case 'score':
        primary = cmpNumDesc(a.score, b.score);
        break;
      case 'spreadAsc':
        primary = cmpNumAsc(a.spread, b.spread);
        break;
      case 'oiAsc':
        primary = cmpNumAsc(a.oi, b.oi);
        break;
      case 'volumeDesc':
        primary = cmpNumDesc(a.item.volume24hUsd, b.item.volume24hUsd);
        break;
      case 'fundingAbsDesc':
        primary = cmpNumDesc(
          a.item.fundingAnnualized === null ? null : Math.abs(a.item.fundingAnnualized),
          b.item.fundingAnnualized === null ? null : Math.abs(b.item.fundingAnnualized),
        );
        break;
      case 'fundingGapDesc':
        primary = cmpNumDesc(
          a.bestFundingGap?.absGapAnnualized ?? null,
          b.bestFundingGap?.absGapAnnualized ?? null,
        );
        break;
      case 'paybackAsc':
        primary = comparePaybackAsc(a.focusPayback, b.focusPayback);
        break;
      case 'stabilityDesc':
        primary = compareStabilityDesc(a.focusStability, b.focusStability);
        break;
      case 'histGapDesc':
        primary = cmpNumDesc(
          a.focusStability?.sufficient ? Math.abs(a.focusStability.meanDiff) : null,
          b.focusStability?.sufficient ? Math.abs(b.focusStability.meanDiff) : null,
        );
        break;
    }
    return primary
      || cmpNumAsc(a.spread, b.spread)
      || cmpNumAsc(a.oi, b.oi)
      || (a.item.ticker < b.item.ticker ? -1 : a.item.ticker > b.item.ticker ? 1 : 0);
  });

  const spreads = rows.map(r => r.spread).filter((v): v is number => v !== null);
  const ois = rows.map(r => r.oi).filter((v): v is number => v !== null);
  let matchedExternalCount = 0;
  let stableCount = 0;
  let topFundingGap: { symbol: string; gap: BestFundingGap } | null = null;
  let fastestPayback: { symbol: string; payback: PairPayback } | null = null;
  for (const r of rows) {
    if (r.item.externalFunding.length > 0) matchedExternalCount++;
    if (r.focusStability && (r.focusStability.grade === 'high' || r.focusStability.grade === 'medium')) {
      stableCount++;
    }
    if (r.bestFundingGap && (!topFundingGap || r.bestFundingGap.absGapAnnualized > topFundingGap.gap.absGapAnnualized)) {
      topFundingGap = { symbol: r.item.symbol, gap: r.bestFundingGap };
    }
    if (
      r.focusPayback
      && r.focusPayback.hours !== null
      && Number.isFinite(r.focusPayback.hours)
      && (!fastestPayback || comparePaybackAsc(r.focusPayback, fastestPayback.payback) < 0)
    ) {
      fastestPayback = { symbol: r.item.symbol, payback: r.focusPayback };
    }
  }

  return {
    rows,
    eligibleCount: poolSpread.length,
    openCount,
    matchedExternalCount,
    topFundingGap,
    fastestPayback,
    stableCount,
    minSpreadBps: spreads.length > 0 ? Math.min(...spreads) : null,
    medianSpreadBps: median(spreads),
    medianOiUsd: median(ois),
  };
}

export function selectWatchSymbols(rows: readonly VarScreenerRow[], limit = 20): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (row.item.marketStatus === 'closed') continue;
    if (seen.has(row.item.symbol)) continue;
    seen.add(row.item.symbol);
    out.push(row.item.symbol);
    if (out.length >= limit) break;
  }
  return out;
}

export function sanitizeFilters(raw: unknown): VarScreenerFilters {
  if (!isObj(raw)) return { ...DEFAULT_VAR_SCREENER_FILTERS };
  const numOrNull = (val: unknown, min: number, max: number, fallback: number | null) => {
    if (val === null) return null;
    if (typeof val === 'number' && Number.isFinite(val) && val >= min && val <= max) return val;
    return fallback;
  };
  return {
    query: typeof raw.query === 'string' ? raw.query.slice(0, 64) : DEFAULT_VAR_SCREENER_FILTERS.query,
    spreadTier: raw.spreadTier === 'base' || raw.spreadTier === '1k' || raw.spreadTier === '100k'
      ? raw.spreadTier : DEFAULT_VAR_SCREENER_FILTERS.spreadTier,
    basis: raw.basis === 'current' || raw.basis === 'median24h'
      ? raw.basis : DEFAULT_VAR_SCREENER_FILTERS.basis,
    minOiUsd: numOrNull(raw.minOiUsd, 0, 1e11, DEFAULT_VAR_SCREENER_FILTERS.minOiUsd),
    maxOiUsd: numOrNull(raw.maxOiUsd, 0, 1e11, DEFAULT_VAR_SCREENER_FILTERS.maxOiUsd),
    maxSpreadBps: numOrNull(raw.maxSpreadBps, 0, 10_000, DEFAULT_VAR_SCREENER_FILTERS.maxSpreadBps),
    minVolume24hUsd: numOrNull(raw.minVolume24hUsd, 0, 1e12, DEFAULT_VAR_SCREENER_FILTERS.minVolume24hUsd),
    category: raw.category === 'all' || CATEGORIES.includes(raw.category as AssetCategory)
      ? (raw.category as 'all' | AssetCategory) : DEFAULT_VAR_SCREENER_FILTERS.category,
    contractType: raw.contractType === 'all' || CONTRACT_TYPES.includes(raw.contractType as ContractType)
      ? (raw.contractType as 'all' | ContractType) : DEFAULT_VAR_SCREENER_FILTERS.contractType,
    externalVenue: typeof raw.externalVenue === 'string' && VALID_EXT_VENUE_FILTER.has(raw.externalVenue)
      ? raw.externalVenue : DEFAULT_VAR_SCREENER_FILTERS.externalVenue,
    onlyOpen: typeof raw.onlyOpen === 'boolean' ? raw.onlyOpen : DEFAULT_VAR_SCREENER_FILTERS.onlyOpen,
    hideStale: typeof raw.hideStale === 'boolean' ? raw.hideStale : DEFAULT_VAR_SCREENER_FILTERS.hideStale,
    onlyLive: typeof raw.onlyLive === 'boolean' ? raw.onlyLive : DEFAULT_VAR_SCREENER_FILTERS.onlyLive,
    sort: typeof raw.sort === 'string' && VALID_SORTS.has(raw.sort as SortMode)
      ? (raw.sort as SortMode) : DEFAULT_VAR_SCREENER_FILTERS.sort,
    historyWindow: raw.historyWindow === '24h' || raw.historyWindow === '3d' || raw.historyWindow === '7d'
      ? raw.historyWindow : DEFAULT_VAR_SCREENER_FILTERS.historyWindow,
    paybackBasis: raw.paybackBasis === 'current' || raw.paybackBasis === 'history'
      ? raw.paybackBasis : DEFAULT_VAR_SCREENER_FILTERS.paybackBasis,
    extExecMode: raw.extExecMode === 'taker' || raw.extExecMode === 'maker'
      ? raw.extExecMode : DEFAULT_VAR_SCREENER_FILTERS.extExecMode,
    stabilityFilter: raw.stabilityFilter === 'all' || raw.stabilityFilter === 'sufficient' || raw.stabilityFilter === 'high' || raw.stabilityFilter === 'medium_plus'
      ? raw.stabilityFilter : DEFAULT_VAR_SCREENER_FILTERS.stabilityFilter,
    maxPaybackDays: numOrNull(raw.maxPaybackDays, 0.01, 365, DEFAULT_VAR_SCREENER_FILTERS.maxPaybackDays),
  };
}

export function loadVarScreenerFilters(): VarScreenerFilters {
  try {
    const raw = localStorage.getItem(VAR_SCREENER_FILTERS_KEY);
    return raw ? sanitizeFilters(JSON.parse(raw)) : { ...DEFAULT_VAR_SCREENER_FILTERS };
  } catch {
    return { ...DEFAULT_VAR_SCREENER_FILTERS };
  }
}

export function saveVarScreenerFilters(filters: VarScreenerFilters): void {
  try {
    localStorage.setItem(VAR_SCREENER_FILTERS_KEY, JSON.stringify(filters));
  } catch { /* ignore storage restrictions */ }
}

const usdCompact = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 });
const usdWhole = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 0 });
const priceFmt = new Intl.NumberFormat('en-US', { maximumSignificantDigits: 6 });

export function formatUsd(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—';
  if (value >= 1e9) return `$${usdCompact.format(value / 1e9)}B`;
  if (value >= 1e6) return `$${usdCompact.format(value / 1e6)}M`;
  if (value >= 1e4) return `$${usdCompact.format(value / 1e3)}k`;
  return `$${usdWhole.format(value)}`;
}

export function formatBps(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—';
  return `${value < 10 ? value.toFixed(2) : value < 100 ? value.toFixed(1) : Math.round(value)} bp`;
}

export function formatPrice(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—';
  if (value >= 1000) return `$${value.toLocaleString('en-US', { maximumFractionDigits: 2 })}`;
  return `$${priceFmt.format(value)}`;
}

export function formatFunding(annualized: number | null): string {
  if (annualized === null || !Number.isFinite(annualized)) return '—';
  const pct = annualized * 100;
  const sign = pct > 0 ? '+' : '';
  return `${sign}${pct.toFixed(1)}%`;
}

export function formatFundingGap(absGap: number | null): string {
  if (absGap === null || !Number.isFinite(absGap)) return '—';
  return `${(absGap * 100).toFixed(1)}%`;
}

export function formatIntervalRate(rate: number | null, intervalHours: number | null): string {
  if (rate === null || intervalHours === null || !Number.isFinite(rate) || !Number.isFinite(intervalHours)) return '—';
  const pct = rate * 100;
  const sign = pct > 0 ? '+' : '';
  return `${sign}${pct.toFixed(4)}% / ${intervalHours}h`;
}

export function fundingGapDirectionText(direction: FundingGapDirection, venue: string, short = true): string {
  if (direction === 'flat') return '基本持平';
  const name = short ? venueShortLabel(venue) : venueLabel(venue);
  return direction === 'long_var_short_ext' ? `多Var/空${name}` : `空Var/多${name}`;
}

export function stabilityGradeLabel(grade: FundingStabilityGrade): string {
  if (grade === 'high') return '高稳';
  if (grade === 'medium') return '较稳';
  if (grade === 'low') return '易翻';
  return '样本不足';
}

export function formatPayback(payback: PairPayback | null, basis: PaybackBasis): string {
  if (!payback) return '—';
  if (payback.hours === null) return basis === 'history' ? '样本不足' : '—';
  if (!Number.isFinite(payback.hours)) return '∞';
  const prefix = payback.complete ? '' : '≥';
  if (payback.hours < 1) return `${prefix}<1h`;
  if (payback.hours < 48) return `${prefix}${payback.hours.toFixed(1)}h`;
  const days = payback.days ?? payback.hours / 24;
  if (days <= 365) return `${prefix}${days.toFixed(1)} 天`;
  return `${prefix}>365天`;
}

export function fundingHistoryStatusText(
  meta: FundingHistoryMeta | undefined,
  statsError: string | null,
  statsUnsupported: boolean,
): { text: string; tone: 'ok' | 'warn' | 'muted' } {
  if (statsUnsupported) return { text: '历史资金费 行情版本不支持', tone: 'warn' };
  if (!meta) return { text: '历史资金费 待同步', tone: 'muted' };
  if (meta.error) return { text: `历史资金费 内存降级（${meta.bucketCount} 桶）`, tone: 'warn' };
  if (statsError) return { text: '历史资金费 拉取异常', tone: 'warn' };
  if (meta.bucketCount === 0) {
    return { text: `历史资金费 积累中（${meta.stepMinutes}m/桶）`, tone: 'muted' };
  }
  const spanH = meta.oldestAt !== null && meta.latestAt !== null
    ? Math.max(0, (meta.latestAt - meta.oldestAt) / 3_600_000)
    : 0;
  const spanLabel = spanH >= 48 ? `${(spanH / 24).toFixed(1)}天` : `${spanH.toFixed(1)}h`;
  return {
    text: `历史资金费 ${meta.persisted ? '落盘' : '内存'} ${spanLabel} · ${meta.bucketCount}桶`,
    tone: 'ok',
  };
}

const FALLBACK_IDS = new Set(['binance', 'bybit', 'gate', 'hyperliquid']);

export function externalFundingStatusText(view: VarScreenerView): { text: string; tone: 'ok' | 'warn' | 'muted' } {
  const ext = view.externalFunding;
  if (ext.source === 'idle') {
    return { text: '他所费率 待机', tone: 'muted' };
  }
  if (ext.source === 'monitor') {
    const okCount = ext.venues.filter(v => v.ok).length;
    const total = ext.venues.length || EXTERNAL_VENUE_IDS.length;
    if (okCount === 0) return { text: '他所费率 等待行情监控流', tone: 'warn' };
    return { text: `他所费率 监控 ${okCount}/${total} · ${ext.matchedSymbols} 标的`, tone: 'ok' };
  }
  const fallbackVenues = ext.venues.filter(v => FALLBACK_IDS.has(v.id));
  const okCount = fallbackVenues.filter(v => v.ok).length;
  const errCount = fallbackVenues.filter(v => v.error !== null).length;
  const total = fallbackVenues.length || 4;
  if (okCount > 0 && errCount === 0) {
    return { text: `他所费率 公开REST ${okCount}/${total} · ${ext.matchedSymbols} 标的`, tone: 'ok' };
  }
  if (okCount > 0) {
    return { text: `他所费率 公开REST ${okCount}/${total} · 异常 ${errCount}`, tone: 'warn' };
  }
  if (errCount > 0) {
    return { text: `他所费率 公开REST 异常（${errCount}/${total}）`, tone: 'warn' };
  }
  return { text: '他所费率 公开REST 拉取中', tone: 'muted' };
}

export const CATEGORY_LABELS: Record<AssetCategory, string> = {
  crypto: '加密',
  equity: '美股',
  etf: 'ETF',
  commodity: '商品',
  index: '指数',
  other: '其他',
};

export const CONTRACT_LABELS: Record<ContractType, string> = {
  perpetual: '永续',
  swap: 'SWAP',
  other: '其他',
};

export function marketStatusWsText(view: VarScreenerView): { text: string; tone: 'ok' | 'warn' | 'muted' } {
  const ws = view.marketStatusWs;
  if (ws.state === 'open') {
    return { text: `开休市 WS 已连（${ws.openCount} 开 / ${ws.closedCount} 休）`, tone: 'ok' };
  }
  if (ws.state === 'connecting') return { text: '开休市 WS 连接中', tone: 'muted' };
  return { text: `开休市 WS 重连中（已重连 ${ws.reconnects} 次）`, tone: 'warn' };
}

export function pricesWsText(view: VarScreenerView): { text: string; tone: 'ok' | 'warn' | 'muted' } {
  const ws = view.pricesWs;
  if (!ws.active || ws.state === 'closed') return { text: 'WS 实时价待机', tone: 'muted' };
  if (ws.state === 'open') {
    return { text: `WS 实时价 ${ws.confirmedCount}/${ws.watching.length}`, tone: 'ok' };
  }
  if (ws.state === 'connecting') return { text: 'WS 实时价连接中', tone: 'muted' };
  return { text: 'WS 实时价重连中', tone: 'warn' };
}
