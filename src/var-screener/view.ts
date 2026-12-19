import { markImmutableView } from '../read-view-server.ts';
import {
  filterAndRankVarScreener,
  type PairPayback,
  type VarScreenerFilters,
  type VarScreenerRow,
} from './analytics.ts';
import type { VarListingDetail } from './feed.ts';
import {
  normalizeSymbol,
  type AssetCategory,
  type FundingStabilityGrade,
  type PairFundingStability,
  type VarScreenerFundingStatsView,
  type VarScreenerItem,
  type VarScreenerView,
} from './model.ts';

export type FundingStatsGradeFilter = FundingStabilityGrade | 'medium_plus';

export interface VarScreenerViewFilter {
  onlyOpen?: boolean;
  compact?: boolean;
  symbol?: string;
  venue?: string;
  category?: AssetCategory;
  detail?: VarListingDetail | null;
}

export function filterVarScreenerView(
  raw: VarScreenerView,
  { onlyOpen, compact, symbol, venue, category, detail }: VarScreenerViewFilter = {},
): VarScreenerView {
  let items: VarScreenerItem[] = raw.items;
  if (symbol) {
    const target = normalizeSymbol(symbol);
    items = items.filter(item => item.symbol === target || normalizeSymbol(item.ticker) === target);
    if (onlyOpen) items = items.filter(item => item.marketStatus !== 'closed');
    if (category) items = items.filter(item => item.category === category);
    if (venue) {
      items = items
        .filter(item => item.externalFunding.some(ext => ext.venue === venue))
        .map(item => ({ ...item, externalFunding: item.externalFunding.filter(ext => ext.venue === venue) }));
    }
    if (detail) {
      items = items.map(item => ({ ...item, quotes: detail.quotes, confirmedRwaKind: detail.confirmedRwaKind ?? null }));
    }
    return { ...raw, items };
  }
  if (onlyOpen) items = items.filter(item => item.marketStatus !== 'closed');
  if (category) items = items.filter(item => item.category === category);
  if (venue && !compact) {
    items = items
      .filter(item => item.externalFunding.some(ext => ext.venue === venue))
      .map(item => ({ ...item, externalFunding: item.externalFunding.filter(ext => ext.venue === venue) }));
  } else if (compact) {
    items = items.map(item => {
      let externalFunding = item.externalFunding;
      if (venue) {
        externalFunding = externalFunding.filter(ext => ext.venue === venue);
      } else if (externalFunding.length > 1) {
        const ref = item.fundingAnnualized ?? 0;
        let best = externalFunding[0]!;
        for (const candidate of externalFunding.slice(1)) {
          if (Math.abs(candidate.annualized - ref) > Math.abs(best.annualized - ref)) best = candidate;
        }
        externalFunding = [best];
      }
      return { ...item, name: '', externalFunding };
    });
  }
  return items === raw.items ? raw : { ...raw, items };
}

export interface FundingStatsViewFilter {
  symbol?: string;
  grade?: FundingStatsGradeFilter;
  limit?: number;
  offset?: number;
}

export interface FilteredFundingStatsView extends VarScreenerFundingStatsView {
  totalPairs?: number;
  offset?: number;
  hasMore?: boolean;
}

const matchesGrade = (pair: PairFundingStability, grade: FundingStatsGradeFilter): boolean =>
  grade === 'medium_plus' ? pair.grade === 'high' || pair.grade === 'medium' : pair.grade === grade;

export function filterFundingStatsView(
  raw: VarScreenerFundingStatsView,
  { symbol, grade, limit, offset = 0 }: FundingStatsViewFilter = {},
): FilteredFundingStatsView {
  let pairs = raw.pairs;
  if (symbol) {
    const target = normalizeSymbol(symbol);
    pairs = pairs.filter(pair => pair.symbol === target);
  }
  if (grade) {
    pairs = pairs.filter(pair => matchesGrade(pair, grade));
  }
  const totalPairs = pairs.length;
  const paged = limit !== undefined || offset > 0;
  if (paged) {
    const start = Math.max(0, offset);
    const end = limit !== undefined ? start + Math.max(0, limit) : undefined;
    pairs = pairs.slice(start, end);
    return {
      ...raw,
      pairs,
      totalPairs,
      offset: start,
      hasMore: start + pairs.length < totalPairs,
    };
  }
  if (pairs === raw.pairs) return raw;
  return { ...raw, pairs, totalPairs };
}

export interface SerializedPairPayback extends Omit<PairPayback, 'hours' | 'days'> {
  hours: number | null;
  days: number | null;
  infinite?: boolean;
}

export function serializePayback(pb: PairPayback | null): SerializedPairPayback | null {
  if (!pb) return null;
  if (pb.hours === Infinity || pb.days === Infinity) {
    return { ...pb, hours: null, days: null, infinite: true };
  }
  return {
    ...pb,
    hours: pb.hours === null ? null : Math.round(pb.hours * 100) / 100,
    days: pb.days === null ? null : Math.round(pb.days * 1000) / 1000,
  };
}

export interface VarScreenerScreenRow {
  symbol: string;
  ticker: string;
  name: string;
  category: VarScreenerItem['category'];
  contractType: VarScreenerItem['contractType'];
  marketStatus: VarScreenerItem['marketStatus'];
  markPrice: number;
  livePrice: VarScreenerItem['livePrice'] | null;
  volume24hUsd: number | null;
  totalOiUsd: number | null;
  oi: number | null;
  spread: number | null;
  spreadBaseBps: number | null;
  spread1kBps: number | null;
  spread100kBps: number | null;
  spreadMedian24h: number | null;
  oiMedian24h: number | null;
  fundingAnnualized: number | null;
  fundingIntervalS: number | null;
  staleQuote: boolean;
  oiPercentile: number | null;
  spreadPercentile: number | null;
  score: number | null;
  externalVenueCount: number;
  venues: string[];
  bestFundingGap: VarScreenerRow['bestFundingGap'];
  focusVenue: string | null;
  focusStability: PairFundingStability | null;
  focusPayback: SerializedPairPayback | null;
  directionFlipped: boolean;
  externalFunding?: VarScreenerItem['externalFunding'];
  stabilityByVenue?: Record<string, PairFundingStability>;
  paybackByVenue?: Record<string, SerializedPairPayback>;
}

export interface VarScreenerScreenView {
  rest: VarScreenerView['rest'];
  marketStatusWs: VarScreenerView['marketStatusWs'];
  pricesWs: VarScreenerView['pricesWs'];
  history: VarScreenerView['history'];
  fundingHistory?: VarScreenerView['fundingHistory'];
  externalFunding: VarScreenerView['externalFunding'];
  platform: VarScreenerView['platform'];
  fundingStatsAvailable: boolean;
  filters: VarScreenerFilters;
  summary: {
    totalItems: number;
    openCount: number;
    eligibleCount: number;
    matchedCount: number;
    matchedExternalCount: number;
    stableCount: number;
    topFundingGap: { symbol: string; gap: NonNullable<VarScreenerRow['bestFundingGap']> } | null;
    fastestPayback: { symbol: string; payback: SerializedPairPayback } | null;
    minSpreadBps: number | null;
    medianSpreadBps: number | null;
    medianOiUsd: number | null;
  };
  pagination: {
    limit: number;
    offset: number;
    returned: number;
    total: number;
    hasMore: boolean;
  };
  rows: VarScreenerScreenRow[];
}

function serializeScreenRow(row: VarScreenerRow, includeVenues: boolean): VarScreenerScreenRow {
  const { item } = row;
  const out: VarScreenerScreenRow = {
    symbol: item.symbol,
    ticker: item.ticker,
    name: item.name,
    category: item.category,
    contractType: item.contractType,
    marketStatus: item.marketStatus,
    markPrice: item.markPrice,
    livePrice: item.livePrice.state === 'idle' && item.livePrice.markPrice === null ? null : item.livePrice,
    volume24hUsd: item.volume24hUsd,
    totalOiUsd: item.totalOiUsd,
    oi: row.oi,
    spread: row.spread,
    spreadBaseBps: item.spreadBaseBps,
    spread1kBps: item.spread1kBps,
    spread100kBps: item.spread100kBps,
    spreadMedian24h: row.spreadMedian24h,
    oiMedian24h: item.oiMedian24h,
    fundingAnnualized: item.fundingAnnualized,
    fundingIntervalS: item.fundingIntervalS,
    staleQuote: row.staleQuote,
    oiPercentile: row.oiPercentile === null ? null : Math.round(row.oiPercentile * 10) / 10,
    spreadPercentile: row.spreadPercentile === null ? null : Math.round(row.spreadPercentile * 10) / 10,
    score: row.score,
    externalVenueCount: item.externalFunding.length,
    venues: row.visibleExternalFunding.map(ext => ext.venue),
    bestFundingGap: row.bestFundingGap,
    focusVenue: row.focusVenue,
    focusStability: row.focusStability,
    focusPayback: serializePayback(row.focusPayback),
    directionFlipped: row.directionFlipped,
  };
  if (includeVenues) {
    out.externalFunding = row.visibleExternalFunding;
    out.stabilityByVenue = row.stabilityByVenue;
    const paybacks: Record<string, SerializedPairPayback> = {};
    for (const [venue, pb] of Object.entries(row.paybackByVenue)) {
      const serialized = serializePayback(pb);
      if (serialized) paybacks[venue] = serialized;
    }
    out.paybackByVenue = paybacks;
  }
  return out;
}

const screenViewCache = new WeakMap<VarScreenerView, Map<string, { stats: VarScreenerFundingStatsView | null; value: VarScreenerScreenView }>>();

export function buildVarScreenerScreenView(
  view: VarScreenerView,
  fundingStats: VarScreenerFundingStatsView | null,
  filters: VarScreenerFilters,
  { limit = 30, offset = 0, includeVenues = false, now = Date.now() }: { limit?: number; offset?: number; includeVenues?: boolean; now?: number } = {},
): VarScreenerScreenView {
  const canCache = view.rest.at !== null;
  let cacheBucket: Map<string, { stats: VarScreenerFundingStatsView | null; value: VarScreenerScreenView }> | undefined;
  let cacheKey = '';
  if (canCache) {
    cacheBucket = screenViewCache.get(view);
    cacheKey = `${limit}|${offset}|${includeVenues ? 1 : 0}|${JSON.stringify(filters)}`;
    const hit = cacheBucket?.get(cacheKey);
    if (hit && hit.stats === fundingStats) return hit.value;
  }
  const result = filterAndRankVarScreener(view, filters, now, fundingStats);
  const start = Math.max(0, offset);
  const count = Math.max(0, limit);
  const slice = count === 0 ? [] : result.rows.slice(start, start + count);
  const fastest = result.fastestPayback ? serializePayback(result.fastestPayback.payback) : null;
  const built = markImmutableView<VarScreenerScreenView>({
    rest: view.rest,
    marketStatusWs: view.marketStatusWs,
    pricesWs: view.pricesWs,
    history: view.history,
    ...(view.fundingHistory ? { fundingHistory: view.fundingHistory } : {}),
    externalFunding: view.externalFunding,
    platform: view.platform,
    fundingStatsAvailable: fundingStats !== null,
    filters,
    summary: {
      totalItems: view.items.length,
      openCount: result.openCount,
      eligibleCount: result.eligibleCount,
      matchedCount: result.rows.length,
      matchedExternalCount: result.matchedExternalCount,
      stableCount: result.stableCount,
      topFundingGap: result.topFundingGap,
      fastestPayback: result.fastestPayback && fastest ? { symbol: result.fastestPayback.symbol, payback: fastest } : null,
      minSpreadBps: result.minSpreadBps,
      medianSpreadBps: result.medianSpreadBps,
      medianOiUsd: result.medianOiUsd,
    },
    pagination: {
      limit: count,
      offset: start,
      returned: slice.length,
      total: result.rows.length,
      hasMore: start + slice.length < result.rows.length,
    },
    rows: slice.map(row => serializeScreenRow(row, includeVenues)),
  });
  if (canCache) {
    if (!cacheBucket) {
      cacheBucket = new Map();
      screenViewCache.set(view, cacheBucket);
    }
    if (cacheBucket.size >= 32) cacheBucket.clear();
    cacheBucket.set(cacheKey, { stats: fundingStats, value: built });
  }
  return built;
}
