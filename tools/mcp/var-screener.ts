import { historyPage } from './history.ts';
// MCP `var_screener` tool: full access to Var 标的筛选 (overview / screen / detail / funding_stats / history),
// reusing the platform's exact analytics formulas, parallel reads, 90 KiB JSON-safe budget trimming, and
// graceful fallback when connected to an older platform version without `/api/var-screener/screen`.
import {
  API_DEFAULT_VAR_SCREENER_FILTERS,
  EXTERNAL_VENUE_IDS,
  VAR_SCREENER_BASES,
  VAR_SCREENER_CATEGORIES,
  VAR_SCREENER_CONTRACT_TYPES,
  VAR_SCREENER_EXEC_MODES,
  VAR_SCREENER_PAYBACK_BASES,
  VAR_SCREENER_SORT_MODES,
  VAR_SCREENER_SPREAD_TIERS,
  VAR_SCREENER_STABILITY_FILTERS,
  computeBestFundingGap,
  computePairPayback,
  pickSpread,
  type ExternalExecMode,
  type MetricBasis,
  type PaybackBasis,
  type SortMode,
  type SpreadTier,
  type StabilityFilter,
  type VarScreenerFilters,
} from '../../src/var-screener/analytics.ts';
import {
  FUNDING_HISTORY_HOURS,
  FUNDING_HISTORY_WINDOWS,
  normalizeSymbol,
  type AssetCategory,
  type ContractType,
  type FundingHistoryHours,
  type FundingHistoryWindow,
  type PairFundingStability,
  type VarScreenerFundingStatsView,
  type VarScreenerHistoryView,
  type VarScreenerItem,
  type VarScreenerView,
} from '../../src/var-screener/model.ts';
import {
  buildVarScreenerScreenView,
  filterFundingStatsView,
  serializePayback,
  type FundingStatsGradeFilter,
  type VarScreenerScreenView,
} from '../../src/var-screener/view.ts';

export const VAR_SCREENER_VIEWS = ['screen', 'overview', 'detail', 'funding_stats', 'history'] as const;
export type VarScreenerViewMode = typeof VAR_SCREENER_VIEWS[number];
export const VAR_SCREENER_GRADES = ['high', 'medium', 'medium_plus', 'low', 'insufficient'] as const;
const VALID_SYMBOL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,23}$/;
const VENUES_WITH_MODES = ['all', 'any', ...EXTERNAL_VENUE_IDS] as const;

export const BUDGET_BYTES = 90 * 1024;

/** Evenly downsamples an ordered time series while always preserving first and last points. */
export function downsampleEvenly<T>(items: readonly T[], maxPoints: number): T[] {
  if (maxPoints <= 0) return [];
  if (items.length <= maxPoints) return [...items];
  if (maxPoints === 1) return [items[items.length - 1]!];
  const out: T[] = [];
  const step = (items.length - 1) / (maxPoints - 1);
  for (let i = 0; i < maxPoints; i++) {
    out.push(items[Math.round(i * step)]!);
  }
  return out;
}

/**
 * Fits an array property inside `maxBytes` of serialized JSON by binary-searching the largest prefix that fits,
 * so the tool always returns valid, complete JSON instead of being cut mid-token by `toolText`.
 */
export function fitArrayBudget<T>(
  base: object,
  field: string,
  items: readonly T[],
  maxBytes = BUDGET_BYTES,
  { fromEnd = false, trimmedKey = `${field}TrimmedForSize`, shownKey = `${field}Shown` }: { fromEnd?: boolean; trimmedKey?: string; shownKey?: string } = {},
): Record<string, unknown> {
  const total = items.length;
  const baseEmptyBytes = Buffer.byteLength(JSON.stringify({ ...base, [field]: [] }));
  if (total === 0) {
    return baseEmptyBytes <= maxBytes
      ? { ...base, [field]: items }
      : { ...base, [shownKey]: 0, [trimmedKey]: 0, [field]: [] };
  }
  const trimZeroBytes = Buffer.byteLength(JSON.stringify({ ...base, [shownKey]: 0, [trimmedKey]: total, [field]: [] }));
  const minEnvelope = Math.min(baseEmptyBytes, trimZeroBytes);
  const prefixContentBytes: number[] = [];
  let contentBytes = 0;
  let scannedAll = true;
  for (let count = 0; count < total; count++) {
    const item = fromEnd ? items[total - 1 - count] : items[count];
    const itemBytes = Buffer.byteLength(JSON.stringify(item) ?? 'null') + (count > 0 ? 1 : 0);
    if (minEnvelope + contentBytes + itemBytes > maxBytes) {
      scannedAll = false;
      break;
    }
    contentBytes += itemBytes;
    prefixContentBytes.push(contentBytes);
  }
  if (scannedAll && baseEmptyBytes + contentBytes <= maxBytes) {
    return { ...base, [field]: items };
  }
  let count = prefixContentBytes.length;
  while (count > 0) {
    const est = trimZeroBytes - 1 + String(count).length + prefixContentBytes[count - 1]!;
    if (est <= maxBytes) break;
    count--;
  }
  const build = (n: number): Record<string, unknown> => {
    const kept = fromEnd ? items.slice(total - n) : items.slice(0, n);
    return { ...base, [shownKey]: kept.length, [trimmedKey]: total, [field]: kept };
  };
  const exactEnvelope = !Object.hasOwn(base, shownKey)
    && !Object.hasOwn(base, trimmedKey)
    && shownKey !== field
    && trimmedKey !== field
    && shownKey !== trimmedKey;
  if (exactEnvelope) {
    return build(count);
  }
  let candidate = build(count);
  while (count > 0 && Buffer.byteLength(JSON.stringify(candidate)) > maxBytes) {
    count--;
    candidate = build(count);
  }
  return candidate;
}

export interface VarScreenerToolDeps {
  get: (path: string) => Promise<unknown>;
  optional: (path: string) => Promise<unknown>;
  isPlatformError: (error: unknown) => error is { status: number; code: string | null; message: string };
  inputError: (message: string) => Error;
}

type Args = Record<string, unknown>;

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const isUnavailable = (v: unknown): boolean => isObj(v) && Object.keys(v).length === 1 && 'unavailable' in v;
const isFundingStatsView = (v: unknown): v is VarScreenerFundingStatsView => isObj(v) && Array.isArray(v.pairs);
const isScreenerView = (v: unknown): v is VarScreenerView & { legacyFallback?: boolean } => isObj(v) && Array.isArray(v.items);

function optBool(args: Args, name: string, fallback: boolean, err: (m: string) => Error): boolean {
  const v = args[name];
  if (v === undefined) return fallback;
  if (typeof v !== 'boolean') throw err(`${name} 须为 true 或 false`);
  return v;
}

function optInt(args: Args, name: string, min: number, max: number, fallback: number, err: (m: string) => Error): number {
  const v = args[name];
  if (v === undefined) return fallback;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) throw err(`${name} 须为 ${min}–${max} 的整数`);
  return v;
}

function optNum(args: Args, name: string, min: number, max: number, err: (m: string) => Error): number | null {
  const v = args[name];
  if (v === undefined) return null;
  if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) throw err(`${name} 须为 ${min}–${max} 的数值`);
  return v;
}

function optEnum<T extends string>(args: Args, name: string, allowed: readonly T[], fallback: T, err: (m: string) => Error): T {
  const v = args[name];
  if (v === undefined) return fallback;
  if (typeof v !== 'string' || !(allowed as readonly string[]).includes(v)) throw err(`${name} 须为 ${allowed.join('、')} 之一`);
  return v as T;
}

function parseSymbolArg(raw: unknown, err: (m: string) => Error): string {
  if (typeof raw !== 'string' || !VALID_SYMBOL.test(raw.trim())) throw err('symbol 须为有效的标的代码（如 BTC、NVDA、XAU）');
  return normalizeSymbol(raw.trim().toUpperCase());
}

export const VAR_SCREENER_PROPERTIES: Record<string, unknown> = {
  view: { type: 'string', enum: [...VAR_SCREENER_VIEWS] },
  symbol: { type: 'string', pattern: VALID_SYMBOL.source },
  q: { type: 'string', maxLength: 64 },
  category: { type: 'string', enum: ['all', ...VAR_SCREENER_CATEGORIES] },
  contractType: { type: 'string', enum: ['all', ...VAR_SCREENER_CONTRACT_TYPES] },
  venue: { type: 'string', enum: [...VENUES_WITH_MODES] },
  onlyOpen: { type: 'boolean' },
  hideStale: { type: 'boolean' },
  onlyLive: { type: 'boolean' },
  spreadTier: { type: 'string', enum: [...VAR_SCREENER_SPREAD_TIERS] },
  basis: { type: 'string', enum: [...VAR_SCREENER_BASES] },
  minOi: { type: 'number', minimum: 0, maximum: 1e11 },
  maxOi: { type: 'number', minimum: 0, maximum: 1e11 },
  maxSpreadBps: { type: 'number', minimum: 0, maximum: 10_000 },
  minVolume24h: { type: 'number', minimum: 0, maximum: 1e12 },
  sort: { type: 'string', enum: [...VAR_SCREENER_SORT_MODES] },
  window: { type: 'string', enum: [...FUNDING_HISTORY_WINDOWS] },
  paybackBasis: { type: 'string', enum: [...VAR_SCREENER_PAYBACK_BASES] },
  extExecMode: { type: 'string', enum: [...VAR_SCREENER_EXEC_MODES] },
  stability: { type: 'string', enum: [...VAR_SCREENER_STABILITY_FILTERS] },
  grade: { type: 'string', enum: [...VAR_SCREENER_GRADES] },
  sufficient: { type: 'boolean' },
  maxPaybackDays: { type: 'number', minimum: 0.01, maximum: 365 },
  hours: { type: 'integer', enum: [...FUNDING_HISTORY_HOURS] },
  points: { type: 'integer', minimum: 0, maximum: 700 },
  after: { type: 'integer', minimum: 0 },
  limit: { type: 'integer', minimum: 1, maximum: 500 },
  offset: { type: 'integer', minimum: 0, maximum: 100_000 },
  includeVenues: { type: 'boolean' },
};

const SCREEN_ONLY_ARGS = [
  'q', 'category', 'contractType', 'onlyOpen', 'hideStale', 'onlyLive',
  'minOi', 'maxOi', 'maxSpreadBps', 'minVolume24h', 'sort', 'paybackBasis',
  'extExecMode', 'stability', 'maxPaybackDays', 'includeVenues',
] as const;

function buildScreenQuery(filters: VarScreenerFilters, { limit, offset, includeVenues }: { limit: number; offset: number; includeVenues: boolean }): string {
  const qs = new URLSearchParams();
  if (filters.query) qs.set('q', filters.query);
  if (filters.category !== 'all') qs.set('category', filters.category);
  if (filters.contractType !== 'all') qs.set('contractType', filters.contractType);
  if (filters.externalVenue !== 'all') qs.set('venue', filters.externalVenue);
  qs.set('onlyOpen', filters.onlyOpen ? '1' : '0');
  qs.set('hideStale', filters.hideStale ? '1' : '0');
  if (filters.onlyLive) qs.set('onlyLive', '1');
  if (filters.spreadTier !== API_DEFAULT_VAR_SCREENER_FILTERS.spreadTier) qs.set('spreadTier', filters.spreadTier);
  if (filters.basis !== API_DEFAULT_VAR_SCREENER_FILTERS.basis) qs.set('basis', filters.basis);
  if (filters.minOiUsd !== null) qs.set('minOi', String(filters.minOiUsd));
  if (filters.maxOiUsd !== null) qs.set('maxOi', String(filters.maxOiUsd));
  if (filters.maxSpreadBps !== null) qs.set('maxSpreadBps', String(filters.maxSpreadBps));
  if (filters.minVolume24hUsd !== null) qs.set('minVolume24h', String(filters.minVolume24hUsd));
  if (filters.sort !== API_DEFAULT_VAR_SCREENER_FILTERS.sort) qs.set('sort', filters.sort);
  if (filters.historyWindow !== API_DEFAULT_VAR_SCREENER_FILTERS.historyWindow) qs.set('window', filters.historyWindow);
  if (filters.paybackBasis !== API_DEFAULT_VAR_SCREENER_FILTERS.paybackBasis) qs.set('paybackBasis', filters.paybackBasis);
  if (filters.extExecMode !== API_DEFAULT_VAR_SCREENER_FILTERS.extExecMode) qs.set('extExecMode', filters.extExecMode);
  if (filters.stabilityFilter !== API_DEFAULT_VAR_SCREENER_FILTERS.stabilityFilter) qs.set('stability', filters.stabilityFilter);
  if (filters.maxPaybackDays !== null) qs.set('maxPaybackDays', String(filters.maxPaybackDays));
  qs.set('limit', String(limit));
  if (offset > 0) qs.set('offset', String(offset));
  if (includeVenues) qs.set('includeVenues', '1');
  return `/api/var-screener/screen?${qs.toString()}`;
}

async function fetchScreenWithFallback(
  deps: VarScreenerToolDeps,
  filters: VarScreenerFilters,
  { limit, offset, includeVenues }: { limit: number; offset: number; includeVenues: boolean },
): Promise<unknown> {
  const path = buildScreenQuery(filters, { limit, offset, includeVenues });
  try {
    const raw = await deps.get(path);
    if (isObj(raw) && Array.isArray(raw.rows)) {
      const { rows, ...rest } = raw;
      return fitArrayBudget(rest, 'rows', rows, BUDGET_BYTES);
    }
    return raw;
  } catch (error) {
    if (!deps.isPlatformError(error)) throw error;
    if (error.status === 423 || error.status === 503) return { unavailable: error.message };
    // Older platform versions before `/api/var-screener/screen` answer 403 read_only or 404; fall back seamlessly.
    if (error.status !== 404 && !(error.status === 403 && error.code === 'read_only')) throw error;
    const statsQs = new URLSearchParams({ window: filters.historyWindow });
    if (filters.externalVenue !== 'all' && filters.externalVenue !== 'any') statsQs.set('venue', filters.externalVenue);
    const [rawView, rawStats] = await Promise.all([
      deps.optional('/api/var-screener?compact=1'),
      deps.optional(`/api/var-screener/funding-stats?${statsQs.toString()}`).catch(err =>
        deps.isPlatformError(err) && (err.status === 501 || err.status === 413 || (err.status === 403 && err.code === 'read_only'))
          ? { unavailable: err.message }
          : Promise.reject(err),
      ),
    ]);
    if (isUnavailable(rawView) || !isScreenerView(rawView)) return rawView;
    const stats = !isUnavailable(rawStats) && isFundingStatsView(rawStats) ? rawStats : null;
    const screen = buildVarScreenerScreenView(rawView, stats, filters, { limit, offset, includeVenues });
    const { rows, ...rest } = screen;
    return fitArrayBudget({ ...rest, legacyFallback: true }, 'rows', rows, BUDGET_BYTES);
  }
}

export async function runVarScreenerTool(args: Args, deps: VarScreenerToolDeps): Promise<unknown> {
  const err = deps.inputError;
  const view = optEnum<VarScreenerViewMode>(args, 'view', VAR_SCREENER_VIEWS, 'screen', err);

  if (view !== 'screen') {
    for (const key of SCREEN_ONLY_ARGS) {
      if (args[key] !== undefined) throw err(`${key} 只适用于 view=screen`);
    }
  }
  if ((args.spreadTier !== undefined || args.basis !== undefined) && view !== 'screen' && view !== 'detail') {
    throw err('spreadTier 与 basis 只适用于 view=screen 或 view=detail');
  }
  if ((args.grade !== undefined || args.sufficient !== undefined) && view !== 'funding_stats') {
    throw err('grade 与 sufficient 只适用于 view=funding_stats');
  }
  if (view !== 'history' && args.after !== undefined) throw err('after 只适用于 history');
  if ((args.hours !== undefined || args.points !== undefined) && view !== 'history') {
    throw err('hours 与 points 只适用于 view=history');
  }
  if (args.symbol !== undefined && view !== 'detail' && view !== 'funding_stats' && view !== 'history') {
    throw err('symbol 只适用于 view=detail、funding_stats 或 history（筛选搜索请用 q）');
  }
  if (args.venue !== undefined && view !== 'screen' && view !== 'funding_stats' && view !== 'history') {
    throw err('venue 只适用于 view=screen、funding_stats 或 history');
  }
  if ((args.limit !== undefined || args.offset !== undefined) && view !== 'screen' && view !== 'funding_stats') {
    throw err('limit 与 offset 只适用于 view=screen 或 funding_stats');
  }
  if (args.window !== undefined && view === 'history') {
    throw err('view=history 请使用 hours（24、72 或 168）而非 window');
  }

  if (view === 'overview') {
    const window = optEnum<FundingHistoryWindow>(args, 'window', FUNDING_HISTORY_WINDOWS, '24h', err);
    const filters: VarScreenerFilters = {
      ...API_DEFAULT_VAR_SCREENER_FILTERS,
      onlyOpen: true,
      hideStale: false,
      historyWindow: window,
    };
    return fetchScreenWithFallback(deps, filters, { limit: 0, offset: 0, includeVenues: false });
  }

  if (view === 'screen') {
    const q = args.q === undefined ? '' : typeof args.q === 'string' && args.q.length <= 64 ? args.q : (() => { throw err('q 须为不超过 64 字符的字符串'); })();
    const filters: VarScreenerFilters = {
      query: q,
      spreadTier: optEnum<SpreadTier>(args, 'spreadTier', VAR_SCREENER_SPREAD_TIERS, API_DEFAULT_VAR_SCREENER_FILTERS.spreadTier, err),
      basis: optEnum<MetricBasis>(args, 'basis', VAR_SCREENER_BASES, API_DEFAULT_VAR_SCREENER_FILTERS.basis, err),
      minOiUsd: optNum(args, 'minOi', 0, 1e11, err),
      maxOiUsd: optNum(args, 'maxOi', 0, 1e11, err),
      maxSpreadBps: optNum(args, 'maxSpreadBps', 0, 10_000, err),
      minVolume24hUsd: optNum(args, 'minVolume24h', 0, 1e12, err),
      category: optEnum<'all' | AssetCategory>(args, 'category', ['all', ...VAR_SCREENER_CATEGORIES], 'all', err),
      contractType: optEnum<'all' | ContractType>(args, 'contractType', ['all', ...VAR_SCREENER_CONTRACT_TYPES], 'all', err),
      externalVenue: optEnum(args, 'venue', VENUES_WITH_MODES, 'all', err),
      onlyOpen: optBool(args, 'onlyOpen', true, err),
      hideStale: optBool(args, 'hideStale', true, err),
      onlyLive: optBool(args, 'onlyLive', false, err),
      sort: optEnum<SortMode>(args, 'sort', VAR_SCREENER_SORT_MODES, 'score', err),
      historyWindow: optEnum<FundingHistoryWindow>(args, 'window', FUNDING_HISTORY_WINDOWS, '24h', err),
      paybackBasis: optEnum<PaybackBasis>(args, 'paybackBasis', VAR_SCREENER_PAYBACK_BASES, 'current', err),
      extExecMode: optEnum<ExternalExecMode>(args, 'extExecMode', VAR_SCREENER_EXEC_MODES, 'taker', err),
      stabilityFilter: optEnum<StabilityFilter>(args, 'stability', VAR_SCREENER_STABILITY_FILTERS, 'all', err),
      maxPaybackDays: optNum(args, 'maxPaybackDays', 0.01, 365, err),
    };
    const limit = optInt(args, 'limit', 1, 200, 25, err);
    const offset = optInt(args, 'offset', 0, 5_000, 0, err);
    const includeVenues = optBool(args, 'includeVenues', false, err);
    return fetchScreenWithFallback(deps, filters, { limit, offset, includeVenues });
  }

  if (view === 'detail') {
    const symbol = parseSymbolArg(args.symbol, err);
    const window = optEnum<FundingHistoryWindow>(args, 'window', FUNDING_HISTORY_WINDOWS, '24h', err);
    const spreadTier = optEnum<SpreadTier>(args, 'spreadTier', VAR_SCREENER_SPREAD_TIERS, '1k', err);
    const basis = optEnum<MetricBasis>(args, 'basis', VAR_SCREENER_BASES, 'current', err);

    const fetchItem = async (): Promise<unknown> => {
      try { return await deps.get(`/api/var-screener?symbol=${encodeURIComponent(symbol)}`); }
      catch (error) {
        if (!deps.isPlatformError(error)) throw error;
        if (error.status === 404 || error.status === 423 || error.status === 503) return { unavailable: error.message };
        if (error.status === 403 && error.code === 'read_only') {
          const compact = await deps.optional('/api/var-screener?compact=1');
          if (isUnavailable(compact) || !isObj(compact) || !Array.isArray(compact.items)) return compact;
          return {
            ...compact,
            items: (compact.items as VarScreenerItem[]).filter(it => it.symbol === symbol || normalizeSymbol(it.ticker) === symbol),
            legacyFallback: true,
          };
        }
        throw error;
      }
    };
    const fetchStats = async (): Promise<VarScreenerFundingStatsView | null> => {
      try {
        const res = await deps.get(`/api/var-screener/funding-stats?window=${window}&symbol=${encodeURIComponent(symbol)}`);
        return isFundingStatsView(res) ? res : null;
      } catch (error) {
        if (deps.isPlatformError(error) && (error.status === 404 || error.status === 423 || error.status === 501 || error.status === 503 || (error.status === 403 && error.code === 'read_only'))) {
          return null;
        }
        throw error;
      }
    };

    const [rawView, stats] = await Promise.all([fetchItem(), fetchStats()]);
    if (isUnavailable(rawView) || !isScreenerView(rawView)) return rawView;
    const viewObj = rawView;
    const item = viewObj.items[0] ?? null;
    if (!item) {
      return {
        symbol,
        found: false,
        rest: viewObj.rest,
        platform: viewObj.platform,
        message: `Var 标的筛选当前列表中未找到 ${symbol}`,
      };
    }
    const spread = pickSpread(item, spreadTier, basis);
    const stabilityByVenue = new Map<string, PairFundingStability>();
    if (stats) {
      for (const pair of stats.pairs) {
        if (pair.symbol === item.symbol) stabilityByVenue.set(pair.venue, pair);
      }
    }
    const bestFundingGap = computeBestFundingGap(item.fundingAnnualized, item.externalFunding);
    const venues = item.externalFunding.map(ext => {
      const stability = stabilityByVenue.get(ext.venue) ?? null;
      const gap = computeBestFundingGap(item.fundingAnnualized, [ext]);
      const directionFlipped = Boolean(
        stability && stability.sufficient && stability.dominantDir !== 'flat'
        && gap && gap.direction !== 'flat' && gap.direction !== stability.dominantDir,
      );
      return {
        ...ext,
        gapAnnualized: item.fundingAnnualized !== null ? ext.annualized - item.fundingAnnualized : null,
        direction: gap?.direction ?? 'flat',
        directionFlipped,
        stability,
        payback: {
          takerCurrent: serializePayback(computePairPayback(spread, item.fundingAnnualized, ext, stability, 'current', 'taker')),
          takerHistory: serializePayback(computePairPayback(spread, item.fundingAnnualized, ext, stability, 'history', 'taker')),
          makerCurrent: serializePayback(computePairPayback(spread, item.fundingAnnualized, ext, stability, 'current', 'maker')),
          makerHistory: serializePayback(computePairPayback(spread, item.fundingAnnualized, ext, stability, 'history', 'maker')),
        },
      };
    }).sort((a, b) => Math.abs(b.gapAnnualized ?? 0) - Math.abs(a.gapAnnualized ?? 0));

    return {
      symbol: item.symbol,
      found: true,
      window,
      spreadTier,
      basis,
      selectedSpreadBps: spread,
      ...(viewObj.legacyFallback ? { legacyFallback: true } : {}),
      status: {
        rest: viewObj.rest,
        marketStatusWs: viewObj.marketStatusWs?.state ?? null,
        pricesWsActive: viewObj.pricesWs?.active ?? false,
        externalFundingSource: viewObj.externalFunding?.source ?? 'idle',
        fundingHistory: viewObj.fundingHistory ?? null,
        fundingStatsAvailable: stats !== null,
      },
      item,
      bestFundingGap,
      venues,
    };
  }

  if (view === 'funding_stats') {
    const window = optEnum<FundingHistoryWindow>(args, 'window', FUNDING_HISTORY_WINDOWS, '24h', err);
    const venue = args.venue === undefined ? undefined : optEnum(args, 'venue', EXTERNAL_VENUE_IDS, 'binance', err);
    const symbol = args.symbol === undefined ? undefined : parseSymbolArg(args.symbol, err);
    const grade = args.grade === undefined ? undefined : optEnum<FundingStatsGradeFilter>(args, 'grade', VAR_SCREENER_GRADES, 'high', err);
    const sufficient = args.sufficient === undefined ? undefined : optBool(args, 'sufficient', false, err);
    const limit = optInt(args, 'limit', 1, 500, 50, err);
    const offset = optInt(args, 'offset', 0, 100_000, 0, err);
    const qs = new URLSearchParams({ window, limit: String(limit) });
    if (venue !== undefined) qs.set('venue', venue);
    if (symbol !== undefined) qs.set('symbol', symbol);
    if (grade !== undefined) qs.set('grade', grade);
    if (sufficient !== undefined) qs.set('sufficient', sufficient ? '1' : '0');
    if (offset > 0) qs.set('offset', String(offset));
    try {
      const raw = await deps.get(`/api/var-screener/funding-stats?${qs.toString()}`);
      if (isObj(raw) && Array.isArray(raw.pairs)) {
        const { pairs, ...rest } = raw;
        return fitArrayBudget(rest, 'pairs', pairs, BUDGET_BYTES);
      }
      return raw;
    } catch (error) {
      if (!deps.isPlatformError(error)) throw error;
      if (error.status === 404 || error.status === 423 || error.status === 501 || error.status === 503) return { unavailable: error.message };
      // Fallback for older servers that reject symbol/grade/limit/offset query params on /funding-stats.
      if (error.status === 403 && error.code === 'read_only') {
        const legacyQs = new URLSearchParams({ window });
        if (venue !== undefined) legacyQs.set('venue', venue);
        if (sufficient !== undefined) legacyQs.set('sufficient', sufficient ? '1' : '0');
        const legacy = await deps.optional(`/api/var-screener/funding-stats?${legacyQs.toString()}`);
        if (isUnavailable(legacy) || !isFundingStatsView(legacy)) return legacy;
        const filtered = filterFundingStatsView(legacy, { symbol, grade, limit, offset });
        const { pairs, ...rest } = filtered;
        return fitArrayBudget({ ...rest, legacyFallback: true }, 'pairs', pairs, BUDGET_BYTES);
      }
      throw error;
    }
  }

  // view === 'history'
  const symbol = parseSymbolArg(args.symbol, err);
  if (args.venue === undefined) throw err(`view=history 需要 venue（${EXTERNAL_VENUE_IDS.join('、')} 之一）`);
  const venue = optEnum(args, 'venue', EXTERNAL_VENUE_IDS, 'binance', err);
  const rawHours = args.hours === undefined ? 24 : args.hours;
  if (typeof rawHours !== 'number' || !(FUNDING_HISTORY_HOURS as readonly number[]).includes(rawHours)) {
    throw err('hours 须为 24、72 或 168');
  }
  const hours = rawHours as FundingHistoryHours;
  const maxPoints = optInt(args, 'points', 0, 700, 96, err);
  const after = optInt(args, 'after', 0, Number.MAX_SAFE_INTEGER, 0, err);
  if (args.after !== undefined && !maxPoints) throw err('增量读取要求 points 大于 0');
  let raw: unknown;
  try {
    raw = await deps.get(`/api/var-screener/history?symbol=${encodeURIComponent(symbol)}&venue=${encodeURIComponent(venue)}&hours=${hours}`);
  } catch (error) {
    if (deps.isPlatformError(error) && (error.status === 404 || error.status === 423 || error.status === 501 || error.status === 503)) {
      return { unavailable: error.message };
    }
    throw error;
  }
  if (!isObj(raw) || !Array.isArray(raw.points)) return raw;
  if (args.after !== undefined) return historyPage(raw, ['points'], 'at', after, maxPoints, BUDGET_BYTES, err);
  const rawPoints = raw.points;
  const sampled = downsampleEvenly(rawPoints, maxPoints);
  const { points: _orig, ...rest } = raw;
  const fitted = fitArrayBudget(
    { ...rest, pointsTotal: rawPoints.length },
    'points',
    sampled,
    BUDGET_BYTES,
    { fromEnd: true },
  );
  const kept = Array.isArray(fitted.points) ? fitted.points.length : 0;
  return {
    ...fitted,
    pointsReturned: kept,
    ...(kept < rawPoints.length ? { downsampled: true } : {}),
  };
}
