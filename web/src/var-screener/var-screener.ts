// Var 标的筛选前端纯逻辑层（docs/var-screener.md）：
// 应答解析、全市场双低百分位评分、筛选与排序、关注列表提取、表单持久化与文案格式化。不依赖 DOM。
import type { DisplayRetention } from '../live-resource.ts';
import {
  FUNDING_HISTORY_HOURS,
  FUNDING_HISTORY_WINDOWS,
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
} from '../../../src/var-screener/model.ts';
import {
  DEFAULT_VAR_SCREENER_FILTERS,
  EXTERNAL_VENUE_IDS,
  PAYBACK_FLAT_THRESHOLD,
  VAR_SCREENER_CATEGORIES,
  VAR_SCREENER_CONTRACT_TYPES,
  VAR_SCREENER_STALE_QUOTE_MS,
  VENUE_LABELS,
  VENUE_SHORT_LABELS,
  comparePaybackAsc,
  compareStabilityDesc,
  computeBestFundingGap,
  computePairPayback,
  filterAndRankVarScreener,
  pickOi,
  pickSpread,
  sanitizeFilters,
  selectWatchSymbols,
  venueLabel,
  venueShortLabel,
  windowToHours,
  type BestFundingGap,
  type ExternalExecMode,
  type FundingGapDirection,
  type MetricBasis,
  type PairPayback,
  type PaybackBasis,
  type SortMode,
  type SpreadTier,
  type StabilityFilter,
  type VarScreenerFilters,
  type VarScreenerResult,
  type VarScreenerRow,
} from '../../../src/var-screener/analytics.ts';
export type {
  BestFundingGap,
  ExternalExecMode,
  ExternalVenueFunding,
  FundingDominantDirection,
  FundingGapDirection,
  FundingHistoryHours,
  FundingHistoryMeta,
  FundingHistoryPoint,
  FundingHistoryWindow,
  FundingStabilityGrade,
  MetricBasis,
  PairFundingDetailStats,
  PairFundingStability,
  PairPayback,
  PaybackBasis,
  SortMode,
  SpreadTier,
  StabilityFilter,
  VarScreenerFilters,
  VarScreenerFundingStatsView,
  VarScreenerHistoryView,
  VarScreenerItem,
  VarScreenerResult,
  VarScreenerRow,
  VarScreenerView,
};
export {
  DEFAULT_VAR_SCREENER_FILTERS,
  EXTERNAL_VENUE_IDS,
  FUNDING_HISTORY_HOURS,
  FUNDING_HISTORY_WINDOWS,
  PAYBACK_FLAT_THRESHOLD,
  VAR_SCREENER_STALE_QUOTE_MS,
  VENUE_LABELS,
  VENUE_SHORT_LABELS,
  comparePaybackAsc,
  compareStabilityDesc,
  computeBestFundingGap,
  computePairPayback,
  filterAndRankVarScreener,
  pickOi,
  pickSpread,
  sanitizeFilters,
  selectWatchSymbols,
  venueLabel,
  venueShortLabel,
  windowToHours,
};

export const VAR_SCREENER_PATH = '/api/var-screener';
export const VAR_SCREENER_WATCH_PATH = '/api/var-screener/watch';
export const VAR_SCREENER_FUNDING_STATS_PATH = '/api/var-screener/funding-stats';
export const VAR_SCREENER_HISTORY_PATH = '/api/var-screener/history';
export const VAR_SCREENER_REFRESH_MS = 3_000;
export const VAR_SCREENER_FUNDING_STATS_REFRESH_MS = 60_000;
export const VAR_SCREENER_READ_TIMEOUT_MS = 10_000;
export const VAR_SCREENER_FILTERS_KEY = 'tp:var-screener-filters:v1';

export const varScreenerRetention: DisplayRetention<VarScreenerView> = {
  history: true,
  fresh(view, now) {
    return view.rest.at !== null
      && !view.rest.stale
      && !view.rest.error
      && view.rest.at <= now
      && now < view.rest.at + view.rest.staleAfterMs;
  },
};

export const varFundingStatsRetention: DisplayRetention<VarScreenerFundingStatsView> = {
  history: true,
  fresh(stats, now) {
    return !stats.error && (stats.generatedAt === null || stats.generatedAt <= now);
  },
};

/** 当前筛选或排序是否依赖历史资金费统计才能产出首屏主表；否则冷启动优先让主表独占带宽。 */
export function needsFundingStatsImmediately(
  filters: Pick<VarScreenerFilters, 'sort' | 'paybackBasis' | 'stabilityFilter'>,
): boolean {
  return filters.sort === 'stabilityDesc'
    || filters.sort === 'histGapDesc'
    || filters.paybackBasis === 'history'
    || filters.stabilityFilter !== 'all';
}

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const optNum = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const reqNum = (v: unknown): number => {
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error('Var 标的筛选应答格式不正确');
  return v;
};
const optStr = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
const STATES: readonly ConnectionState[] = ['connecting', 'open', 'retrying', 'closed'];
const CATEGORIES = VAR_SCREENER_CATEGORIES;
const CONTRACT_TYPES = VAR_SCREENER_CONTRACT_TYPES;
const MARKET_STATUSES: readonly MarketStatus[] = ['open', 'closed', 'unknown'];
const PRICE_STATES: readonly PriceFeedState[] = ['idle', 'pending', 'live', 'unsupported'];
const EXT_SOURCES: readonly ExternalFundingSourceKind[] = ['monitor', 'public_rest', 'idle'];
const VALID_GRADES: readonly FundingStabilityGrade[] = ['high', 'medium', 'low', 'insufficient'];
const VALID_DOMINANT_DIRS: readonly FundingDominantDirection[] = ['long_var_short_ext', 'short_var_long_ext', 'flat'];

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
const largePriceFmt = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 });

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
  if (value >= 1000) return `$${largePriceFmt.format(value)}`;
  return `$${priceFmt.format(value)}`;
}

/**
 * Advances the estimated server clock using elapsed local time since HTTP receipt and never freezes behind local wall
 * clock when upstream Variational REST stalls, preventing frozen `rest.at` from reporting stale quotes as "0s 前".
 */
export function estimateVarScreenerServerNow(
  restAt: number | null | undefined,
  receivedAt: number | null | undefined,
  localNow: number,
): number {
  const safeLocal = Number.isFinite(localNow) ? localNow : Date.now();
  if (restAt !== null && restAt !== undefined && Number.isFinite(restAt)) {
    const elapsed = receivedAt !== null && receivedAt !== undefined && Number.isFinite(receivedAt)
      ? Math.max(0, safeLocal - receivedAt)
      : 0;
    return Math.max(safeLocal, restAt + elapsed);
  }
  return safeLocal;
}

export function isVarScreenerRestStale(
  data: Pick<VarScreenerView, 'rest'> | null,
  receivedAt: number | null,
  localNow: number,
): boolean {
  if (!data) return false;
  if (data.rest.stale) return true;
  if (!Number.isFinite(localNow)) return true;
  if (receivedAt !== null && localNow - receivedAt > data.rest.staleAfterMs) return true;
  if (data.rest.at !== null && localNow - data.rest.at > data.rest.staleAfterMs) return true;
  return false;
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

export type StatusTone = 'ok' | 'warn' | 'muted';

/** 页头只显示一枚汇总胶囊：warn 点名；按需数据源待机不算异常，但必备数据源（core）未就绪时不报「正常」。 */
export function summarizeScreenerHealth(
  parts: readonly { label: string; tone: StatusTone; core?: boolean }[],
): { text: string; tone: StatusTone } {
  const warned = parts.filter(part => part.tone === 'warn').map(part => part.label);
  if (warned.length > 0) return { text: `异常：${warned.join('、')}`, tone: 'warn' };
  return parts.some(part => part.core && part.tone !== 'ok')
    ? { text: '等待数据', tone: 'muted' }
    : { text: '数据正常', tone: 'ok' };
}

const ADVANCED_FILTER_KEYS = [
  'spreadTier', 'basis', 'historyWindow', 'paybackBasis', 'extExecMode', 'contractType',
  'stabilityFilter', 'maxPaybackDays', 'minOiUsd', 'minVolume24hUsd', 'hideStale', 'onlyLive',
] as const satisfies readonly (keyof VarScreenerFilters)[];

/** 折叠在「更多筛选」里且偏离默认值的条件数，折叠时也要让用户看到有隐藏条件在生效。 */
export function advancedFilterCount(filters: VarScreenerFilters): number {
  return ADVANCED_FILTER_KEYS.filter(key => filters[key] !== DEFAULT_VAR_SCREENER_FILTERS[key]).length;
}

const HISTORY_GAP_BREAK_MS = 30 * 60_000;

export interface VarHistoryPlotRow {
  time: number;
  varPct: number | null;
  extPct: number | null;
  diffPct: number | null;
  point?: FundingHistoryPoint;
}

/** 构造 Var/外所历史资金费折线序列；diffSign=-1 用于空 Var/多外所行翻转净费差曲线符号，而不改动两腿原费率。 */
export function buildVarFundingPlotSeries(points: readonly FundingHistoryPoint[], sign: 1 | -1 = 1): {
  rows: VarHistoryPlotRow[];
  hoverRows: VarHistoryPlotRow[];
  xDomain: [number, number];
  yDomain: [number, number];
  yTicks: number[];
} | null {
  if (points.length === 0) return null;
  let monotonic = true;
  let allFiniteAt = true;
  for (let i = 0; i < points.length; i++) {
    const at = points[i]!.at;
    if (!Number.isFinite(at)) {
      allFiniteAt = false;
      break;
    }
    if (i > 0 && at < points[i - 1]!.at) monotonic = false;
  }
  const ordered = monotonic && allFiniteAt
    ? points
    : points.filter(p => Number.isFinite(p.at)).sort((a, b) => a.at - b.at);
  if (ordered.length === 0) return null;
  const rows: VarHistoryPlotRow[] = [];
  const hoverRows: VarHistoryPlotRow[] = [];
  let minVal = 0;
  let maxVal = 0;
  for (let i = 0; i < ordered.length; i++) {
    const p = ordered[i]!;
    if (i > 0 && p.at - ordered[i - 1]!.at > HISTORY_GAP_BREAK_MS) {
      rows.push({ time: ordered[i - 1]!.at + 1, varPct: null, extPct: null, diffPct: null });
    }
    const varPct = Number.isFinite(p.varAnn) ? p.varAnn * 100 : null;
    const extPct = Number.isFinite(p.extAnn) ? p.extAnn * 100 : null;
    const diffPct = Number.isFinite(p.diffAnn) ? p.diffAnn * sign * 100 : null;
    if (varPct !== null) {
      if (varPct < minVal) minVal = varPct;
      if (varPct > maxVal) maxVal = varPct;
    }
    if (extPct !== null) {
      if (extPct < minVal) minVal = extPct;
      if (extPct > maxVal) maxVal = extPct;
    }
    if (diffPct !== null) {
      if (diffPct < minVal) minVal = diffPct;
      if (diffPct > maxVal) maxVal = diffPct;
    }
    const row: VarHistoryPlotRow = { time: p.at, varPct, extPct, diffPct, point: p };
    rows.push(row);
    hoverRows.push(row);
  }
  const span = Math.max(10, maxVal - minVal);
  const pad = span * 0.14;
  const yMin = minVal - pad;
  const yMax = maxVal + pad;
  const yTicks = [yMin, yMin + (yMax - yMin) * 0.25, yMin + (yMax - yMin) * 0.5, yMin + (yMax - yMin) * 0.75, yMax];
  const firstAt = ordered[0]!.at;
  const lastAt = ordered[ordered.length - 1]!.at;
  const xDomain: [number, number] = firstAt === lastAt ? [firstAt - 900_000, lastAt + 900_000] : [firstAt, lastAt];
  return { rows, hoverRows, xDomain, yDomain: [yMin, yMax], yTicks };
}
