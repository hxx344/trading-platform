// Var 标的筛选共享纯分析层（前后端与 MCP 共用单一口径，不依赖 DOM）：
// 全市场双低百分位评分、最佳跨所费差、点差回本拆解、稳定度排序与综合筛选。
import {
  FUNDING_HISTORY_HOURS,
  FUNDING_HISTORY_WINDOWS,
  buildLowPercentiles,
  type AssetCategory,
  type ContractType,
  type ExternalVenueFunding,
  type FundingHistoryHours,
  type FundingHistoryWindow,
  type FundingStabilityGrade,
  type PairFundingStability,
  type VarScreenerFundingStatsView,
  type VarScreenerItem,
  type VarScreenerView,
} from './model.ts';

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

export const VAR_SCREENER_STALE_QUOTE_MS = 10 * 60_000;
export const PAYBACK_FLAT_THRESHOLD = 1e-4;

export const VAR_SCREENER_CATEGORIES: readonly AssetCategory[] = ['crypto', 'equity', 'etf', 'commodity', 'index', 'other'];
export const VAR_SCREENER_CONTRACT_TYPES: readonly ContractType[] = ['perpetual', 'swap', 'other'];
export const VAR_SCREENER_SPREAD_TIERS = ['base', '1k', '100k'] as const;
export const VAR_SCREENER_BASES = ['current', 'median24h'] as const;
export const VAR_SCREENER_PAYBACK_BASES = ['current', 'history'] as const;
export const VAR_SCREENER_EXEC_MODES = ['taker', 'maker'] as const;
export const VAR_SCREENER_STABILITY_FILTERS = ['all', 'sufficient', 'high', 'medium_plus'] as const;
export const VAR_SCREENER_SORT_MODES = [
  'score',
  'spreadAsc',
  'oiAsc',
  'volumeDesc',
  'fundingAbsDesc',
  'fundingGapDesc',
  'paybackAsc',
  'stabilityDesc',
  'histGapDesc',
] as const;

export type SpreadTier = typeof VAR_SCREENER_SPREAD_TIERS[number];
export type MetricBasis = typeof VAR_SCREENER_BASES[number];
export type PaybackBasis = typeof VAR_SCREENER_PAYBACK_BASES[number];
export type ExternalExecMode = typeof VAR_SCREENER_EXEC_MODES[number];
export type StabilityFilter = typeof VAR_SCREENER_STABILITY_FILTERS[number];
export type SortMode = typeof VAR_SCREENER_SORT_MODES[number];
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

/** 服务端 / MCP 筛选默认不预设 OI/点差上限，除非调用方显式指定，确保高 OI 标的同样可见。 */
export const API_DEFAULT_VAR_SCREENER_FILTERS: VarScreenerFilters = {
  ...DEFAULT_VAR_SCREENER_FILTERS,
  maxOiUsd: null,
  maxSpreadBps: null,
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
const VALID_EXT_VENUE_FILTER = new Set<string>(['all', 'any', ...EXTERNAL_VENUE_IDS]);
const VALID_SORTS = new Set<SortMode>(VAR_SCREENER_SORT_MODES);

export function computeBestFundingGap(
  varAnnualized: number | null,
  venues: readonly ExternalVenueFunding[],
  selectedVenue = 'all',
): BestFundingGap | null {
  if (varAnnualized === null || !Number.isFinite(varAnnualized) || venues.length === 0) return null;
  const filterByVenue = selectedVenue !== 'all' && selectedVenue !== 'any';
  let best: BestFundingGap | null = null;
  for (let i = 0; i < venues.length; i++) {
    const ext = venues[i]!;
    if (filterByVenue && ext.venue !== selectedVenue) continue;
    if (!Number.isFinite(ext.annualized)) continue;
    const diff = ext.annualized - varAnnualized;
    if (!Number.isFinite(diff)) continue;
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
    if (varAnnualized !== null && Number.isFinite(varAnnualized) && Number.isFinite(ext.annualized)) {
      const diff = ext.annualized - varAnnualized;
      if (Number.isFinite(diff)) signedDiff = diff;
    }
  } else if (stability && stability.sufficient && Number.isFinite(stability.meanDiff)) {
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

function sortFloatIndexPairs(vals: Float64Array, idxs: Int32Array, count: number): void {
  if (count <= 1) return;
  const stackLo = new Int32Array(64);
  const stackHi = new Int32Array(64);
  let sp = 0;
  stackLo[sp] = 0;
  stackHi[sp] = count - 1;
  sp++;
  while (sp > 0) {
    sp--;
    let lo = stackLo[sp]!;
    let hi = stackHi[sp]!;
    while (hi - lo > 16) {
      const pivot = vals[(lo + hi) >> 1]!;
      let i = lo;
      let j = hi;
      while (i <= j) {
        while (vals[i]! < pivot) i++;
        while (vals[j]! > pivot) j--;
        if (i <= j) {
          const tv = vals[i]!;
          vals[i] = vals[j]!;
          vals[j] = tv;
          const ti = idxs[i]!;
          idxs[i] = idxs[j]!;
          idxs[j] = ti;
          i++;
          j--;
        }
      }
      if (j - lo < hi - i) {
        if (i < hi) { stackLo[sp] = i; stackHi[sp] = hi; sp++; }
        hi = j;
      } else {
        if (lo < j) { stackLo[sp] = lo; stackHi[sp] = j; sp++; }
        lo = i;
      }
    }
    for (let i = lo + 1; i <= hi; i++) {
      const v = vals[i]!;
      const idx = idxs[i]!;
      let j = i - 1;
      while (j >= lo && vals[j]! > v) {
        vals[j + 1] = vals[j]!;
        idxs[j + 1] = idxs[j]!;
        j--;
      }
      vals[j + 1] = v;
      idxs[j + 1] = idx;
    }
  }
}

function medianFromTyped(buf: Float64Array, len: number): number | null {
  if (len === 0) return null;
  if (len === 1) return buf[0]!;
  const sub = buf.subarray(0, len);
  sub.sort();
  const mid = len >> 1;
  return (len & 1) === 1 ? sub[mid]! : (sub[mid - 1]! + sub[mid]!) * 0.5;
}

function parseQueryWords(query: string): string[] {
  const trimmed = query.trim();
  if (!trimmed) return [];
  return trimmed.toLowerCase().split(/\s+/).filter(Boolean);
}

function matchesQueryWords(item: VarScreenerItem, words: readonly string[]): boolean {
  if (words.length === 0) return true;
  const sym = item.symbol.toLowerCase();
  const ticker = item.ticker.toLowerCase();
  const name = item.name.toLowerCase();
  for (let i = 0; i < words.length; i++) {
    const w = words[i]!;
    if (!sym.includes(w) && !ticker.includes(w) && !name.includes(w)) {
      if (!`${sym} ${ticker} ${name}`.includes(w)) return false;
    }
  }
  return true;
}

export function filterAndRankVarScreener(
  view: VarScreenerView,
  filters: VarScreenerFilters,
  now = Date.now(),
  fundingStats?: VarScreenerFundingStatsView | null,
): VarScreenerResult {
  const items = view.items;
  const totalItems = items.length;
  const itemOi = new Float64Array(totalItems);
  const itemSpread = new Float64Array(totalItems);
  const hasOi = new Uint8Array(totalItems);
  const hasSpread = new Uint8Array(totalItems);
  const poolOiVals = new Float64Array(totalItems);
  const poolOiIdxs = new Int32Array(totalItems);
  const poolSpreadVals = new Float64Array(totalItems);
  const poolSpreadIdxs = new Int32Array(totalItems);
  let eligibleCount = 0;
  let openCount = 0;

  for (let i = 0; i < totalItems; i++) {
    const item = items[i]!;
    const isOpen = item.marketStatus !== 'closed';
    if (isOpen) openCount++;
    const oi = pickOi(item, filters.basis);
    const spread = pickSpread(item, filters.spreadTier, filters.basis);
    const oiValid = oi !== null && Number.isFinite(oi) && oi >= 0;
    const spreadValid = spread !== null && Number.isFinite(spread) && spread >= 0;
    if (oiValid) {
      itemOi[i] = oi;
      hasOi[i] = 1;
    }
    if (spreadValid) {
      itemSpread[i] = spread;
      hasSpread[i] = 1;
    }
    if (isOpen && oiValid && spreadValid) {
      poolOiVals[eligibleCount] = oi;
      poolOiIdxs[eligibleCount] = i;
      poolSpreadVals[eligibleCount] = spread;
      poolSpreadIdxs[eligibleCount] = i;
      eligibleCount++;
    }
  }

  const oiPctByItem = new Float64Array(totalItems).fill(-1);
  const spreadPctByItem = new Float64Array(totalItems).fill(-1);
  if (eligibleCount === 1) {
    oiPctByItem[poolOiIdxs[0]!] = 0;
    spreadPctByItem[poolSpreadIdxs[0]!] = 0;
  } else if (eligibleCount > 1) {
    const invDenom = 100 / (eligibleCount - 1);
    sortFloatIndexPairs(poolOiVals, poolOiIdxs, eligibleCount);
    let p = 0;
    while (p < eligibleCount) {
      const v = poolOiVals[p]!;
      let q = p + 1;
      while (q < eligibleCount && poolOiVals[q]! === v) q++;
      const pct = ((p + q - 1) * 0.5) * invDenom;
      for (let k = p; k < q; k++) oiPctByItem[poolOiIdxs[k]!] = pct;
      p = q;
    }
    sortFloatIndexPairs(poolSpreadVals, poolSpreadIdxs, eligibleCount);
    p = 0;
    while (p < eligibleCount) {
      const v = poolSpreadVals[p]!;
      let q = p + 1;
      while (q < eligibleCount && poolSpreadVals[q]! === v) q++;
      const pct = ((p + q - 1) * 0.5) * invDenom;
      for (let k = p; k < q; k++) spreadPctByItem[poolSpreadIdxs[k]!] = pct;
      p = q;
    }
  }

  let stabilityIndex: Map<string, Map<string, PairFundingStability>> | null = null;
  if (fundingStats && fundingStats.pairs.length > 0) {
    stabilityIndex = new Map();
    const pairs = fundingStats.pairs;
    for (let i = 0; i < pairs.length; i++) {
      const pair = pairs[i]!;
      let byVenue = stabilityIndex.get(pair.symbol);
      if (!byVenue) {
        byVenue = new Map();
        stabilityIndex.set(pair.symbol, byVenue);
      }
      byVenue.set(pair.venue, pair);
    }
  }

  const statusKnown = view.marketStatusWs.state === 'open' || view.marketStatusWs.knownCount > 0;
  const wsHasOpen = view.marketStatusWs.openCount > 0;
  const serverRefAt = view.rest.at ?? now;
  const queryWords = parseQueryWords(filters.query);
  const specificExtVenue = filters.externalVenue !== 'all' && filters.externalVenue !== 'any' ? filters.externalVenue : null;
  const hasPairFilters = filters.stabilityFilter !== 'all' || filters.maxPaybackDays !== null;

  const matchesStability = (st: PairFundingStability | null): boolean => {
    if (filters.stabilityFilter === 'all') return true;
    if (!st) return false;
    if (filters.stabilityFilter === 'sufficient') return st.sufficient;
    if (filters.stabilityFilter === 'high') return st.grade === 'high';
    return st.grade === 'high' || st.grade === 'medium';
  };
  const matchesPayback = (pb: PairPayback | null): boolean => {
    if (filters.maxPaybackDays === null) return true;
    if (filters.extExecMode === 'taker' && (!pb || pb.complete !== true)) return false;
    return pb !== null && pb.days !== null && Number.isFinite(pb.days) && pb.days <= filters.maxPaybackDays;
  };

  const rows: VarScreenerRow[] = [];
  for (let i = 0; i < totalItems; i++) {
    const item = items[i]!;
    if (queryWords.length > 0 && !matchesQueryWords(item, queryWords)) continue;
    if (filters.category !== 'all' && item.category !== filters.category) continue;
    if (filters.contractType !== 'all' && item.contractType !== filters.contractType) continue;
    if (filters.onlyOpen) {
      if (item.marketStatus === 'closed') continue;
      if (statusKnown && wsHasOpen && item.marketStatus === 'unknown') continue;
    }
    if (filters.onlyLive && item.livePrice.state !== 'live') continue;

    const oi = hasOi[i] === 1 ? itemOi[i]! : pickOi(item, filters.basis);
    const spread = hasSpread[i] === 1 ? itemSpread[i]! : pickSpread(item, filters.spreadTier, filters.basis);
    const staleQuote = item.quoteStale
      || item.quoteUpdatedAt === null
      || serverRefAt - item.quoteUpdatedAt > VAR_SCREENER_STALE_QUOTE_MS;

    if (filters.hideStale) {
      if (spread === null || !Number.isFinite(spread)) continue;
      if (filters.basis === 'current' && staleQuote) continue;
    }
    if (filters.minOiUsd !== null && (oi === null || !Number.isFinite(oi) || oi < filters.minOiUsd)) continue;
    if (filters.maxOiUsd !== null && (oi === null || !Number.isFinite(oi) || oi > filters.maxOiUsd)) continue;
    if (filters.maxSpreadBps !== null && (spread === null || !Number.isFinite(spread) || spread > filters.maxSpreadBps)) continue;
    if (filters.minVolume24hUsd !== null && (item.volume24hUsd === null || !Number.isFinite(item.volume24hUsd) || item.volume24hUsd < filters.minVolume24hUsd)) continue;

    const extList = item.externalFunding;
    if (filters.externalVenue === 'any' && extList.length === 0) continue;

    let matchingSingleExt: ExternalVenueFunding | null = null;
    if (specificExtVenue !== null) {
      for (let e = 0; e < extList.length; e++) {
        if (extList[e]!.venue === specificExtVenue) {
          matchingSingleExt = extList[e]!;
          break;
        }
      }
      if (!matchingSingleExt) continue;
    }

    const spreadMedian24h = pickSpread(item, filters.spreadTier, 'median24h');
    const oiPctRaw = oiPctByItem[i]!;
    const spreadPctRaw = spreadPctByItem[i]!;
    const oiPct = oiPctRaw >= 0 ? oiPctRaw : null;
    const spreadPct = spreadPctRaw >= 0 ? spreadPctRaw : null;
    const score = oiPct !== null && spreadPct !== null
      ? Math.round(100 - (oiPct + spreadPct) * 0.5)
      : null;

    let visibleExternalFunding: ExternalVenueFunding[];
    if (specificExtVenue !== null && extList.length > 1 && extList[0]!.venue !== specificExtVenue) {
      visibleExternalFunding = [matchingSingleExt!];
      for (let e = 0; e < extList.length; e++) {
        const v = extList[e]!;
        if (v.venue !== specificExtVenue) visibleExternalFunding.push(v);
      }
    } else {
      visibleExternalFunding = extList;
    }

    const symStats = stabilityIndex ? stabilityIndex.get(item.symbol) : undefined;
    const stabilityByVenue: Record<string, PairFundingStability> = {};
    const paybackByVenue: Record<string, PairPayback> = {};

    for (let e = 0; e < visibleExternalFunding.length; e++) {
      const ext = visibleExternalFunding[e]!;
      const st = symStats?.get(ext.venue) ?? null;
      if (st) stabilityByVenue[ext.venue] = st;
      const pb = computePairPayback(spread, item.fundingAnnualized, ext, st, filters.paybackBasis, filters.extExecMode);
      if (pb) paybackByVenue[ext.venue] = pb;
    }

    // 先基于限定外所筛出满足稳定度与回本上限的合格外所集合，确保筛选、焦点外所与 bestFundingGap 口径一致且正交。
    let eligibleVenues: ExternalVenueFunding[];
    if (specificExtVenue !== null) {
      const ext = matchingSingleExt!;
      if (hasPairFilters && (!matchesStability(stabilityByVenue[ext.venue] ?? null) || !matchesPayback(paybackByVenue[ext.venue] ?? null))) {
        continue;
      }
      eligibleVenues = [ext];
    } else if (hasPairFilters) {
      eligibleVenues = [];
      for (let e = 0; e < visibleExternalFunding.length; e++) {
        const ext = visibleExternalFunding[e]!;
        if (matchesStability(stabilityByVenue[ext.venue] ?? null) && matchesPayback(paybackByVenue[ext.venue] ?? null)) {
          eligibleVenues.push(ext);
        }
      }
      if (eligibleVenues.length === 0) continue;
    } else {
      eligibleVenues = visibleExternalFunding;
    }

    const bestFundingGap = computeBestFundingGap(item.fundingAnnualized, eligibleVenues);

    // 确定该行主表格展示与排序的焦点外所（始终从合格外所集合 eligibleVenues 中选取）。
    let focusVenue: string | null = null;
    if (specificExtVenue !== null) {
      focusVenue = eligibleVenues[0]?.venue ?? null;
    } else if (filters.sort === 'paybackAsc') {
      let bestPb: PairPayback | null = null;
      for (let e = 0; e < eligibleVenues.length; e++) {
        const pb = paybackByVenue[eligibleVenues[e]!.venue] ?? null;
        if (!pb || pb.hours === null || !Number.isFinite(pb.hours)) continue;
        if (comparePaybackAsc(pb, bestPb) < 0) bestPb = pb;
      }
      focusVenue = bestPb?.venue ?? bestFundingGap?.venue ?? eligibleVenues[0]?.venue ?? null;
    } else if (filters.sort === 'stabilityDesc') {
      let bestSt: PairFundingStability | null = null;
      for (let e = 0; e < eligibleVenues.length; e++) {
        const st = stabilityByVenue[eligibleVenues[e]!.venue] ?? null;
        if (st && compareStabilityDesc(st, bestSt) < 0) bestSt = st;
      }
      focusVenue = bestSt?.venue ?? bestFundingGap?.venue ?? eligibleVenues[0]?.venue ?? null;
    } else if (filters.sort === 'histGapDesc') {
      let bestHist: PairFundingStability | null = null;
      for (let e = 0; e < eligibleVenues.length; e++) {
        const st = stabilityByVenue[eligibleVenues[e]!.venue];
        if (!st || !st.sufficient || !Number.isFinite(st.meanDiff)) continue;
        if (!bestHist || Math.abs(st.meanDiff) > Math.abs(bestHist.meanDiff)) bestHist = st;
      }
      focusVenue = bestHist?.venue ?? bestFundingGap?.venue ?? eligibleVenues[0]?.venue ?? null;
    } else {
      if (bestFundingGap) {
        focusVenue = bestFundingGap.venue;
      } else {
        for (let e = 0; e < eligibleVenues.length; e++) {
          const v = eligibleVenues[e]!.venue;
          if (stabilityByVenue[v]) { focusVenue = v; break; }
        }
        if (!focusVenue) focusVenue = eligibleVenues[0]?.venue ?? null;
      }
    }

    const focusStability = focusVenue ? (stabilityByVenue[focusVenue] ?? null) : null;
    const focusPayback = focusVenue ? (paybackByVenue[focusVenue] ?? null) : null;
    let directionFlipped = false;
    if (focusStability && focusStability.sufficient && focusStability.dominantDir !== 'flat' && focusVenue) {
      let focusExt: ExternalVenueFunding | null = null;
      for (let e = 0; e < eligibleVenues.length; e++) {
        if (eligibleVenues[e]!.venue === focusVenue) { focusExt = eligibleVenues[e]!; break; }
      }
      const focusCurrentGap = focusExt
        ? (bestFundingGap?.venue === focusVenue ? bestFundingGap : computeBestFundingGap(item.fundingAnnualized, [focusExt]))
        : null;
      directionFlipped = Boolean(
        focusCurrentGap
        && focusCurrentGap.direction !== 'flat'
        && focusCurrentGap.direction !== focusStability.dominantDir,
      );
    }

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

  const rowCount = rows.length;
  if (rowCount > 1) {
    const sortMode = filters.sort;
    if (sortMode === 'paybackAsc' || sortMode === 'stabilityDesc') {
      rows.sort((a, b) => {
        const primary = sortMode === 'paybackAsc'
          ? comparePaybackAsc(a.focusPayback, b.focusPayback)
          : compareStabilityDesc(a.focusStability, b.focusStability);
        return primary
          || cmpNumAsc(a.spread, b.spread)
          || cmpNumAsc(a.oi, b.oi)
          || (a.item.ticker < b.item.ticker ? -1 : a.item.ticker > b.item.ticker ? 1 : 0);
      });
    } else {
      const keys = new Float64Array(rowCount);
      const perm = new Int32Array(rowCount);
      for (let i = 0; i < rowCount; i++) {
        perm[i] = i;
        const r = rows[i]!;
        let k = Number.POSITIVE_INFINITY;
        switch (sortMode) {
          case 'score':
            if (r.score !== null && Number.isFinite(r.score)) k = -r.score;
            break;
          case 'spreadAsc':
            if (r.spread !== null && Number.isFinite(r.spread)) k = r.spread;
            break;
          case 'oiAsc':
            if (r.oi !== null && Number.isFinite(r.oi)) k = r.oi;
            break;
          case 'volumeDesc':
            if (r.item.volume24hUsd !== null && Number.isFinite(r.item.volume24hUsd)) k = -r.item.volume24hUsd;
            break;
          case 'fundingAbsDesc':
            if (r.item.fundingAnnualized !== null && Number.isFinite(r.item.fundingAnnualized)) k = -Math.abs(r.item.fundingAnnualized);
            break;
          case 'fundingGapDesc':
            if (r.bestFundingGap && Number.isFinite(r.bestFundingGap.absGapAnnualized)) k = -r.bestFundingGap.absGapAnnualized;
            break;
          case 'histGapDesc':
            if (r.focusStability?.sufficient && Number.isFinite(r.focusStability.meanDiff)) k = -Math.abs(r.focusStability.meanDiff);
            break;
        }
        keys[i] = k;
      }
      sortFloatIndexPairs(keys, perm, rowCount);
      // 对相同主排序键的子区间应用原多级稳定决胜规则（spreadAsc -> oiAsc -> tickerAsc）
      const sortedRows = new Array<VarScreenerRow>(rowCount);
      let s = 0;
      while (s < rowCount) {
        const kv = keys[s]!;
        let e = s + 1;
        while (e < rowCount && keys[e]! === kv) e++;
        if (e - s === 1) {
          sortedRows[s] = rows[perm[s]!]!;
        } else {
          const tieGroup = new Array<VarScreenerRow>(e - s);
          for (let g = s; g < e; g++) tieGroup[g - s] = rows[perm[g]!]!;
          tieGroup.sort((a, b) =>
            cmpNumAsc(a.spread, b.spread)
            || cmpNumAsc(a.oi, b.oi)
            || (a.item.ticker < b.item.ticker ? -1 : a.item.ticker > b.item.ticker ? 1 : 0),
          );
          for (let g = s; g < e; g++) sortedRows[g] = tieGroup[g - s]!;
        }
        s = e;
      }
      for (let i = 0; i < rowCount; i++) rows[i] = sortedRows[i]!;
    }
  }

  const spreadBuf = new Float64Array(rowCount);
  const oiBuf = new Float64Array(rowCount);
  let spreadCount = 0;
  let oiCount = 0;
  let minSpreadVal = Number.POSITIVE_INFINITY;
  let matchedExternalCount = 0;
  let stableCount = 0;
  let topFundingGap: { symbol: string; gap: BestFundingGap } | null = null;
  let fastestPayback: { symbol: string; payback: PairPayback } | null = null;

  for (let i = 0; i < rowCount; i++) {
    const r = rows[i]!;
    if (r.spread !== null && Number.isFinite(r.spread)) {
      spreadBuf[spreadCount++] = r.spread;
      if (r.spread < minSpreadVal) minSpreadVal = r.spread;
    }
    if (r.oi !== null && Number.isFinite(r.oi)) {
      oiBuf[oiCount++] = r.oi;
    }
    if (r.item.externalFunding.length > 0) matchedExternalCount++;
    if (r.focusStability && (r.focusStability.grade === 'high' || r.focusStability.grade === 'medium')) {
      stableCount++;
    }
    if (
      r.bestFundingGap
      && Number.isFinite(r.bestFundingGap.absGapAnnualized)
      && (!topFundingGap || r.bestFundingGap.absGapAnnualized > topFundingGap.gap.absGapAnnualized)
    ) {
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
    eligibleCount,
    openCount,
    matchedExternalCount,
    topFundingGap,
    fastestPayback,
    stableCount,
    minSpreadBps: spreadCount > 0 ? minSpreadVal : null,
    medianSpreadBps: medianFromTyped(spreadBuf, spreadCount),
    medianOiUsd: medianFromTyped(oiBuf, oiCount),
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
    category: raw.category === 'all' || VAR_SCREENER_CATEGORIES.includes(raw.category as AssetCategory)
      ? (raw.category as 'all' | AssetCategory) : DEFAULT_VAR_SCREENER_FILTERS.category,
    contractType: raw.contractType === 'all' || VAR_SCREENER_CONTRACT_TYPES.includes(raw.contractType as ContractType)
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
