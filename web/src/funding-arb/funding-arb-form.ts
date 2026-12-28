// 跨所资金费套利监控（fundingArb）无 DOM 纯函数、表单校验、原生跳转资格与历史曲线投影（docs/funding-arb.md）。
// 严禁被首屏入口（App.tsx / route-parse.ts / workspace-nav.ts / TerminalShell.tsx）静态导入。
import { CEX_VENUES, VENUES, VENUE_SETTLE_ASSET, type Venue } from '../../../src/contracts.ts';
import {
  FUNDING_ARB_ALERT_BOUNDS,
  DEFAULT_FUNDING_ARB_ALERT_CONFIG,
  type FundingArbAlertConfig,
  type FundingArbAlertDelivered,
  type FundingArbAlertKind,
  type FundingArbAlertSeverity,
  type FundingArbOppMinGrade,
} from '../../../src/funding-arb/alerts.ts';
import type { SaveWatchlistPairInput } from '../../../src/funding-arb/store.ts';
import {
  DEFAULT_FUNDING_ARB_QUERY,
  FUNDING_ARB_CURATED_EXCLUDE_VENUES,
  FUNDING_ARB_CURATED_QUERY,
  FUNDING_ARB_CURATED_VENUES,
  FUNDING_ARB_STEP_MS,
  FUNDING_ARB_STRATEGY_BOUNDS,
  FUNDING_ARB_STRATEGY_DEFAULTS,
  FUNDING_ARB_VENUES,
  isCoreFundingArbVenueId,
  isFundingArbCategory,
  isFundingArbExecMode,
  isFundingArbPaybackBasis,
  isFundingArbSortKey,
  isFundingArbStabilityFilter,
  isFundingArbStrategyFilter,
  isFundingArbVarTier,
  isFundingArbVenueId,
  isFundingArbViewMode,
  isFundingArbWindow,
  isSyntheticSpotVenue,
  normalizeStrategyParams,
  parseAssetKey,
  round2,
  validateStrategyNumberParam,
  venueDisplayName,
  type FundingArbAdlSplitPlan,
  type FundingArbBackfill,
  type FundingArbCategory,
  type FundingArbDetailView,
  type FundingArbEconomicsParams,
  type FundingArbExecMode,
  type FundingArbHistoryPoint,
  type FundingArbHours,
  type FundingArbOpportunityRow,
  type FundingArbPaybackBasis,
  type FundingArbRowFundamentals,
  type FundingArbStabilityGrade,
  type FundingArbStateQuery,
  type FundingArbStrategyFilter,
  type FundingArbStrategyParams,
  type FundingArbVarTier,
  type FundingArbVenueId,
  type FundingArbVenueMatrixRow,
  type FundingArbWindow,
  type WatchlistPairEvalView,
  type WatchlistPairRecord,
} from '../../../src/funding-arb/types.ts';
import { CURATED_DEFAULTS, effectiveValuationUsd } from '../../../src/vendor/perpetual-curated.ts';
import { isNativeBase, knownEquityTickerOf, nativeVenueSymbol, verifiedEquityBase } from '../../../src/live/native-symbols.ts';
import { canonicalBase } from '../../../src/vendor/asset-identity.mjs';
import { nativePair, nativeSpreadHref } from '../native-spread/native-spread-form.ts';
import { niceAxis } from '../svg-plot-geometry.ts';

export const FUNDING_ARB_STATE_PATH = '/api/funding-arb/state';
export const FUNDING_ARB_DETAIL_PATH = '/api/funding-arb/detail';
export const FUNDING_ARB_REFRESH_PATH = '/api/funding-arb/refresh';
export const FUNDING_ARB_WATCHLIST_SAVE_PATH = '/api/funding-arb/watchlist/save';
export const FUNDING_ARB_WATCHLIST_DELETE_PATH = '/api/funding-arb/watchlist/delete';
export const FUNDING_ARB_ALERTS_PATH = '/api/funding-arb/alerts';
export const FUNDING_ARB_ALERTS_CONFIG_PATH = '/api/funding-arb/alerts/config';
export const FUNDING_ARB_ALERTS_TEST_PATH = '/api/funding-arb/alerts/test';

export const FUNDING_ARB_POLL_MS = 6_000;
export const FUNDING_ARB_DETAIL_POLL_MS = 8_000;
export const FUNDING_ARB_ALERTS_POLL_MS = 30_000;
export const FUNDING_ARB_READ_TIMEOUT_MS = 15_000;

export const FUNDING_ARB_GAP_BREAK_MS = FUNDING_ARB_STEP_MS; // 缺一个桶即断线

export function fundingArbDetailHash(assetKey: string): string {
  const parsed = parseAssetKey(assetKey);
  if (!parsed) return '#/funding-arb';
  return `#/funding-arb/${parsed.category}/${parsed.symbol}`;
}

export const scenarioFields = [
  ['notional', '单腿金额 (U)', 1, 10_000_000],
  ['holdingHours', '持有 (小时)', 1, 168],
  ['leverage', '杠杆 (倍)', 1, 20],
  ['bufferPct', '保证金缓冲 (%)', 0, 100],
  ['slippageBps', '额外滑点 (bp)', 0, 1000],
] as const;

export const strategyScenarioFields = [
  ['perpLeverage', '期现空腿杠杆 (倍)', FUNDING_ARB_STRATEGY_BOUNDS.perpLeverage.min, FUNDING_ARB_STRATEGY_BOUNDS.perpLeverage.max],
  ['spotUsdcBufferPct', 'Spot USDC 热备 (%)', FUNDING_ARB_STRATEGY_BOUNDS.spotUsdcBufferPct.min, FUNDING_ARB_STRATEGY_BOUNDS.spotUsdcBufferPct.max],
  ['stakedHypeAprPct', 'HYPE 质押年化 (%)', FUNDING_ARB_STRATEGY_BOUNDS.stakedHypeAprPct.min, FUNDING_ARB_STRATEGY_BOUNDS.stakedHypeAprPct.max],
  ['adlSplitMinUsd', '抗 ADL 分仓门槛 (U)', FUNDING_ARB_STRATEGY_BOUNDS.adlSplitMinUsd.min, FUNDING_ARB_STRATEGY_BOUNDS.adlSplitMinUsd.max],
] as const;

export const STRATEGY_FILTER_OPTIONS: readonly { id: FundingArbStrategyFilter; label: string }[] = [
  { id: 'all', label: '全部策略' },
  { id: 'dualPositive', label: '双边同收' },
  { id: 'varZeroRwa', label: 'Var 0% RWA' },
  { id: 'spotPerp', label: 'HL 期现/质押' },
];

export function scenarioValues(source: Partial<FundingArbEconomicsParams>): FundingArbEconomicsParams {
  const out = {} as FundingArbEconomicsParams;
  for (const [key, , min, max] of scenarioFields) {
    const value = source[key];
    out[key] = typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max
      && (key !== 'holdingHours' || Number.isInteger(value)) ? round2(value) : DEFAULT_FUNDING_ARB_QUERY[key];
  }
  return out;
}

export function strategyScenarioValues(source: Partial<FundingArbStrategyParams>): FundingArbStrategyParams {
  return normalizeStrategyParams(source);
}

/**
 * 与后端 `src/funding-arb/http.ts` 完全同源的策略筛选与期现/分仓参数强校验函数。
 */
export function validateFundingArbStrategyForm(input: {
  strategy?: unknown;
  perpLeverage?: unknown;
  spotUsdcBufferPct?: unknown;
  stakedHypeAprPct?: unknown;
  adlSplitMinUsd?: unknown;
}): { ok: true; value: FundingArbStrategyParams & { strategy: FundingArbStrategyFilter } } | { ok: false; error: string } {
  const strategy = input.strategy === undefined || input.strategy === null || input.strategy === ''
    ? FUNDING_ARB_STRATEGY_DEFAULTS.strategy
    : input.strategy;
  if (!isFundingArbStrategyFilter(strategy)) {
    return { ok: false, error: 'strategy 仅支持 all、dualPositive、varZeroRwa 或 spotPerp' };
  }
  const out: FundingArbStrategyParams = {
    perpLeverage: FUNDING_ARB_STRATEGY_DEFAULTS.perpLeverage,
    spotUsdcBufferPct: FUNDING_ARB_STRATEGY_DEFAULTS.spotUsdcBufferPct,
    stakedHypeAprPct: FUNDING_ARB_STRATEGY_DEFAULTS.stakedHypeAprPct,
    adlSplitMinUsd: FUNDING_ARB_STRATEGY_DEFAULTS.adlSplitMinUsd,
  };
  for (const key of ['perpLeverage', 'spotUsdcBufferPct', 'stakedHypeAprPct', 'adlSplitMinUsd'] as const) {
    const raw = input[key];
    if (raw === undefined || raw === null || (typeof raw === 'string' && raw.trim() === '')) continue;
    const res = validateStrategyNumberParam(raw, key);
    if (!res.ok) return res;
    out[key] = res.value;
  }
  return { ok: true, value: { ...out, strategy } };
}

export function appendNonDefaultStrategyParams(params: URLSearchParams, source: Partial<FundingArbStrategyParams>) {
  const strat = normalizeStrategyParams(source);
  if (strat.perpLeverage !== FUNDING_ARB_STRATEGY_DEFAULTS.perpLeverage) {
    params.set('perpLeverage', String(strat.perpLeverage));
  }
  if (strat.spotUsdcBufferPct !== FUNDING_ARB_STRATEGY_DEFAULTS.spotUsdcBufferPct) {
    params.set('spotUsdcBufferPct', String(strat.spotUsdcBufferPct));
  }
  if (strat.stakedHypeAprPct !== FUNDING_ARB_STRATEGY_DEFAULTS.stakedHypeAprPct) {
    params.set('stakedHypeAprPct', String(strat.stakedHypeAprPct));
  }
  if (strat.adlSplitMinUsd !== FUNDING_ARB_STRATEGY_DEFAULTS.adlSplitMinUsd) {
    params.set('adlSplitMinUsd', String(strat.adlSplitMinUsd));
  }
}

export interface DetailLegPickInput {
  side: 'long' | 'short';
  venue: FundingArbVenueId;
  activeLong: FundingArbVenueId | null;
  activeShort: FundingArbVenueId | null;
  /** 当前标的在线腿场所列表（与 detail.legs 年化费率升序一致）。 */
  availableVenues: readonly FundingArbVenueId[];
}

export interface DetailLegPickResult {
  longVenue: FundingArbVenueId | null;
  shortVenue: FundingArbVenueId | null;
}

type MatrixItem = Pick<FundingArbVenueMatrixRow, 'venue' | 'contractSymbol' | 'quoteCurrency'> & {
  reason: string | undefined;
  leg: FundingArbVenueMatrixRow | null;
};

/** 仅有效行带可操作的报价。失效行按上次位置穿插，不参与排序或选腿。 */
export function detailMatrixRows(detail: FundingArbDetailView, now: number, readFailure?: string): MatrixItem[] {
  const paused = readFailure ?? (!detail.capturedAt || detail.capturedAt > now + 5_000 || now - detail.capturedAt > 90_000
    ? '行情快照已过期' : undefined);
  const rows: MatrixItem[] = detail.legs.map(leg => {
    const { venue, contractSymbol, quoteCurrency } = leg;
    const reason = paused ?? leg.pauseReason ?? (leg.validUntil != null && now > leg.validUntil ? '行情已过期' : undefined);
    return { venue, contractSymbol, quoteCurrency, reason, leg: reason ? null : leg };
  });
  for (const slot of detail.pausedVenues ?? []) {
    if (rows.some(item => item.venue === slot.venue)) continue;
    rows.splice(slot.position, 0, { ...slot, reason: paused ?? slot.reason, leg: null });
  }
  return rows;
}

/**
 * 单币详情页切换做多/做空腿纯状态机：
 * - 严禁将合成期现腿（hl-spot / hl-staked）设为做空腿；
 * - 当当前做多腿为合成期现腿且用户将当前做空腿切换为做多腿时，自动选取另一非现货在线场所作为新做空腿（无可用对手空腿时置 null），防止产生 longVenue === shortVenue 触发 HTTP 400。
 */
export function resolveDetailLegPick(input: DetailLegPickInput): DetailLegPickResult | null {
  const { side, venue, availableVenues } = input;
  if (!availableVenues.includes(venue)) return null;
  const activeLong = input.activeLong && availableVenues.includes(input.activeLong) ? input.activeLong : null;
  const activeShort = input.activeShort && availableVenues.includes(input.activeShort) ? input.activeShort : null;
  const pickReplacementShort = (excludeLong: FundingArbVenueId): FundingArbVenueId | null => {
    for (let i = availableVenues.length - 1; i >= 0; i--) {
      const cand = availableVenues[i]!;
      if (cand !== excludeLong && !isSyntheticSpotVenue(cand)) return cand;
    }
    return null;
  };

  if (side === 'short') {
    if (isSyntheticSpotVenue(venue)) return null;
    if (venue === activeLong) {
      if (activeShort && activeShort !== venue) {
        return { longVenue: activeShort, shortVenue: venue };
      }
      const fallbackLong = availableVenues.find(v => v !== venue) ?? null;
      return { longVenue: fallbackLong, shortVenue: venue };
    }
    const nextLong = activeLong && activeLong !== venue
      ? activeLong
      : (availableVenues.find(v => v !== venue) ?? null);
    return { longVenue: nextLong, shortVenue: venue };
  }

  if (venue === activeShort) {
    if (activeLong && activeLong !== venue && !isSyntheticSpotVenue(activeLong)) {
      return { longVenue: venue, shortVenue: activeLong };
    }
    return { longVenue: venue, shortVenue: pickReplacementShort(venue) };
  }

  const nextShort = activeShort && activeShort !== venue && !isSyntheticSpotVenue(activeShort)
    ? activeShort
    : pickReplacementShort(venue);
  return { longVenue: venue, shortVenue: nextShort };
}

function scenarioSearch(source: Partial<FundingArbEconomicsParams>) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(scenarioValues(source))) params.set(key, String(value));
  return params;
}

export const CURATED_FUNDING_ARB_QUERY: FundingArbStateQuery = {
  ...DEFAULT_FUNDING_ARB_QUERY,
  ...FUNDING_ARB_CURATED_QUERY,
  excludeVenues: [...FUNDING_ARB_CURATED_EXCLUDE_VENUES],
};

export function isCuratedFundingArbPreset(q: FundingArbStateQuery): boolean {
  const hasFdv = (q.minFdvUsd != null && q.minFdvUsd > 0) || (q.maxRank != null && q.maxRank > 0);
  const hasLiq = (q.minVolume24hUsd != null && q.minVolume24hUsd > 0) || (q.minOiUsd != null && q.minOiUsd > 0);
  const hasVol = q.maxStdAnnPct != null && q.maxStdAnnPct > 0;
  return hasFdv && hasLiq && hasVol;
}

export function applyFundingArbPreset(
  prev: FundingArbStateQuery,
  mode: 'curated' | 'all',
): FundingArbStateQuery {
  const kept: Partial<FundingArbStateQuery> = {
    ...scenarioValues(prev),
    ...normalizeStrategyParams(prev),
    viewMode: prev.viewMode,
    execMode: prev.execMode,
    varTier: prev.varTier,
    paybackBasis: prev.paybackBasis,
    pageSize: prev.pageSize,
    search: prev.search,
  };
  if (mode === 'curated') {
    return {
      ...CURATED_FUNDING_ARB_QUERY,
      ...kept,
      excludeVenues: [...FUNDING_ARB_CURATED_EXCLUDE_VENUES],
      venues: undefined,
      strategy: 'all',
      venue: 'all',
      page: 1,
    };
  }
  return {
    ...DEFAULT_FUNDING_ARB_QUERY,
    ...kept,
    strategy: prev.strategy ?? 'all',
    venues: undefined,
    excludeVenues: undefined,
    minFdvUsd: undefined,
    maxRank: undefined,
    minVolume24hUsd: undefined,
    minOiUsd: undefined,
    allowUnsupportedOiByVolume: undefined,
    maxStdAnnPct: undefined,
    excludeFlipped: undefined,
    page: 1,
  };
}

export function buildFundingArbStatePath(query: Partial<FundingArbStateQuery>): string {
  const q: FundingArbStateQuery = { ...DEFAULT_FUNDING_ARB_QUERY, ...query };
  const params = scenarioSearch(q);
  appendNonDefaultStrategyParams(params, q);
  params.set('viewMode', q.viewMode);
  params.set('window', q.window);
  params.set('execMode', q.execMode);
  params.set('varTier', q.varTier);
  params.set('paybackBasis', q.paybackBasis);
  if (q.category !== 'all') params.set('category', q.category);
  if (q.venue !== 'all') params.set('venue', q.venue);
  if (q.venues && q.venues.length > 0) params.set('venues', q.venues.join(','));
  if (q.excludeVenues && q.excludeVenues.length > 0) params.set('excludeVenues', q.excludeVenues.join(','));
  if (q.minFdvUsd != null && Number.isFinite(q.minFdvUsd) && q.minFdvUsd > 0) params.set('minFdvUsd', String(q.minFdvUsd));
  if (q.maxRank != null && Number.isInteger(q.maxRank) && q.maxRank > 0) params.set('maxRank', String(q.maxRank));
  if (q.minVolume24hUsd != null && Number.isFinite(q.minVolume24hUsd) && q.minVolume24hUsd > 0) params.set('minVolume24h', String(q.minVolume24hUsd));
  if (q.minOiUsd != null && Number.isFinite(q.minOiUsd) && q.minOiUsd > 0) params.set('minOi', String(q.minOiUsd));
  if (q.allowUnsupportedOiByVolume !== undefined && q.minOiUsd != null && q.minOiUsd > 0) {
    params.set('allowUnsupportedOiByVolume', q.allowUnsupportedOiByVolume ? '1' : '0');
  }
  if (q.maxStdAnnPct != null && Number.isFinite(q.maxStdAnnPct) && q.maxStdAnnPct > 0) params.set('maxStdAnn', String(q.maxStdAnnPct));
  if (q.excludeFlipped) params.set('excludeFlipped', '1');
  if (q.strategy && q.strategy !== 'all') params.set('strategy', q.strategy);
  if (q.stability !== 'all') params.set('stability', q.stability);
  if (q.minGapAnnPct !== null && Number.isFinite(q.minGapAnnPct)) params.set('minGap', String(q.minGapAnnPct));
  if (q.maxPaybackDays !== null && Number.isFinite(q.maxPaybackDays)) params.set('maxPaybackDays', String(q.maxPaybackDays));
  const search = fundingArbSearch(q.search);
  if (search) params.set('search', search);
  params.set('sort', q.sort);
  params.set('page', String(Math.max(1, Math.trunc(q.page))));
  params.set('pageSize', String(Math.max(10, Math.min(200, Math.trunc(q.pageSize)))));
  return `${FUNDING_ARB_STATE_PATH}?${params.toString()}`;
}

export function buildFundingArbDetailPath(options: Partial<FundingArbEconomicsParams> & Partial<FundingArbStrategyParams> & {
  assetKey: string;
  longVenue?: FundingArbVenueId | null;
  shortVenue?: FundingArbVenueId | null;
  hours?: FundingArbHours;
  execMode?: FundingArbExecMode;
  varTier?: FundingArbVarTier;
  paybackBasis?: FundingArbPaybackBasis;
}): string {
  const params = scenarioSearch(options);
  appendNonDefaultStrategyParams(params, options);
  params.set('assetKey', options.assetKey);
  if (options.longVenue) params.set('longVenue', options.longVenue);
  if (options.shortVenue) params.set('shortVenue', options.shortVenue);
  params.set('hours', String(options.hours ?? 72));
  params.set('execMode', options.execMode ?? 'taker');
  params.set('varTier', options.varTier ?? '1k');
  params.set('paybackBasis', options.paybackBasis ?? 'hist');
  return `${FUNDING_ARB_DETAIL_PATH}?${params.toString()}`;
}

export function fundingArbSearch(value: unknown): string {
  return typeof value === 'string' ? value.trim().slice(0, 40) : '';
}

/** 本机记住的机会榜参数（v2 默认开启精选：高FDV低波强流动），每次从第一页读取。 */
export const FUNDING_ARB_PREFS_KEY = 'tp.fundingArb.query.v2';
export const FUNDING_ARB_LEGACY_PREFS_KEY = 'tp.fundingArb.query.v1';

function prefsStorage(): Storage | null {
  try { return typeof localStorage === 'undefined' ? null : localStorage; }
  catch { return null; }
}

function parseVenueListPref(raw: unknown): FundingArbVenueId[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const seen = new Set<FundingArbVenueId>();
  const out: FundingArbVenueId[] = [];
  for (const item of raw) {
    if (isFundingArbVenueId(item) && !seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

export function parseFundingArbPrefs(raw: unknown): FundingArbStateQuery {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...CURATED_FUNDING_ARB_QUERY, excludeVenues: [...FUNDING_ARB_CURATED_EXCLUDE_VENUES] };
  }
  const base: FundingArbStateQuery = { ...DEFAULT_FUNDING_ARB_QUERY };
  const v = raw as Record<string, unknown>;
  const numberIn = (x: unknown, lo: number, hi: number) => typeof x === 'number' && Number.isFinite(x) && x >= lo && x <= hi;
  const venues = parseVenueListPref(v.venues);
  const excludeVenues = parseVenueListPref(v.excludeVenues);
  const minFdvUsd = numberIn(v.minFdvUsd, 1, 1e13) ? round2(v.minFdvUsd as number) : undefined;
  const maxRank = Number.isInteger(v.maxRank) && numberIn(v.maxRank, 1, 10_000) ? (v.maxRank as number) : undefined;
  const minVolume24hUsd = numberIn(v.minVolume24hUsd, 1, 1e12) ? round2(v.minVolume24hUsd as number) : undefined;
  const minOiUsd = numberIn(v.minOiUsd, 1, 1e12) ? round2(v.minOiUsd as number) : undefined;
  const allowUnsupportedOiByVolume = typeof v.allowUnsupportedOiByVolume === 'boolean' ? v.allowUnsupportedOiByVolume : undefined;
  const maxStdAnnPct = numberIn(v.maxStdAnnPct, 0.1, 500) ? round2(v.maxStdAnnPct as number) : undefined;
  const excludeFlipped = typeof v.excludeFlipped === 'boolean' ? v.excludeFlipped : undefined;
  return {
    ...base,
    ...scenarioValues(v as Partial<FundingArbEconomicsParams>),
    ...normalizeStrategyParams(v as Partial<FundingArbStrategyParams>),
    strategy: isFundingArbStrategyFilter(v.strategy) ? v.strategy : base.strategy,
    viewMode: isFundingArbViewMode(v.viewMode) ? v.viewMode : base.viewMode,
    window: isFundingArbWindow(v.window) ? v.window : base.window,
    execMode: isFundingArbExecMode(v.execMode) ? v.execMode : base.execMode,
    varTier: isFundingArbVarTier(v.varTier) ? v.varTier : base.varTier,
    paybackBasis: isFundingArbPaybackBasis(v.paybackBasis) ? v.paybackBasis : base.paybackBasis,
    category: v.category === 'all' || isFundingArbCategory(v.category) ? v.category : base.category,
    venue: v.venue === 'all' || isFundingArbVenueId(v.venue) ? v.venue : base.venue,
    ...(venues && venues.length > 0 ? { venues } : {}),
    ...(excludeVenues && excludeVenues.length > 0 ? { excludeVenues } : {}),
    ...(minFdvUsd !== undefined ? { minFdvUsd } : {}),
    ...(maxRank !== undefined ? { maxRank } : {}),
    ...(minVolume24hUsd !== undefined ? { minVolume24hUsd } : {}),
    ...(minOiUsd !== undefined ? { minOiUsd } : {}),
    ...(allowUnsupportedOiByVolume !== undefined ? { allowUnsupportedOiByVolume } : {}),
    ...(maxStdAnnPct !== undefined ? { maxStdAnnPct } : {}),
    ...(excludeFlipped ? { excludeFlipped: true } : {}),
    stability: isFundingArbStabilityFilter(v.stability) ? v.stability : base.stability,
    minGapAnnPct: numberIn(v.minGapAnnPct, -500, 1000) ? v.minGapAnnPct as number : null,
    maxPaybackDays: numberIn(v.maxPaybackDays, 0, 365) ? v.maxPaybackDays as number : null,
    sort: isFundingArbSortKey(v.sort) ? v.sort : base.sort,
    pageSize: Number.isInteger(v.pageSize) && numberIn(v.pageSize, 10, 200) ? v.pageSize as number : base.pageSize,
    page: 1,
    search: fundingArbSearch(v.search),
  };
}

export function loadFundingArbPrefs(storage: Storage | null = prefsStorage()): FundingArbStateQuery {
  try {
    const text = storage?.getItem(FUNDING_ARB_PREFS_KEY);
    if (text) return parseFundingArbPrefs(JSON.parse(text));
    const legacyText = storage?.getItem(FUNDING_ARB_LEGACY_PREFS_KEY);
    if (legacyText) {
      const legacy = parseFundingArbPrefs(JSON.parse(legacyText));
      return applyFundingArbPreset(legacy, 'curated');
    }
    return { ...CURATED_FUNDING_ARB_QUERY, excludeVenues: [...FUNDING_ARB_CURATED_EXCLUDE_VENUES] };
  } catch {
    return { ...CURATED_FUNDING_ARB_QUERY, excludeVenues: [...FUNDING_ARB_CURATED_EXCLUDE_VENUES] };
  }
}

export function saveFundingArbPrefs(query: FundingArbStateQuery, storage: Storage | null = prefsStorage()): void {
  const { page: _page, ...kept } = query;
  kept.search = fundingArbSearch(kept.search);
  try { storage?.setItem(FUNDING_ARB_PREFS_KEY, JSON.stringify(kept)); }
  catch { /* 隐私模式或配额已满时只在本次会话内生效 */ }
}

export type FundingArbSection = 'market' | 'multileg' | 'watch' | 'portfolio' | 'report';
export const FUNDING_ARB_SECTION_KEY = 'tp.fundingArb.section';
const FUNDING_ARB_SECTION_SET = new Set<string>(['market', 'multileg', 'watch', 'portfolio', 'report']);

function sessionPrefsStorage(): Storage | null {
  try { return typeof globalThis.sessionStorage === 'object' ? globalThis.sessionStorage : null; }
  catch { return null; }
}

export function loadFundingArbSection(storage: Storage | null = sessionPrefsStorage()): FundingArbSection {
  try {
    const raw = storage?.getItem(FUNDING_ARB_SECTION_KEY);
    return raw && FUNDING_ARB_SECTION_SET.has(raw) ? (raw as FundingArbSection) : 'market';
  } catch {
    return 'market';
  }
}

export function saveFundingArbSection(section: FundingArbSection, storage: Storage | null = sessionPrefsStorage()): void {
  if (!FUNDING_ARB_SECTION_SET.has(section)) return;
  try { storage?.setItem(FUNDING_ARB_SECTION_KEY, section); }
  catch { /* 隐私模式或配额已满时只在本次内存态生效 */ }
}

export interface AccountSlotCapitalParams {
  notional: number;
  leverage: number;
  bufferPct: number;
  perpLeverage?: number;
  spotUsdcBufferPct?: number;
  strategy?: FundingArbStrategyFilter;
}

/**
 * 单账户单份槽位（单腿）本金占用（USD）：
 * - 合成现货账户（`hl-spot` | `hl-staked`）：`notional * (1 + spotUsdcBufferPct / 100)`
 * - 永续合约账户：期现配对空腿（`spotPerpShort` 或 `strategy === 'spotPerp'`）按 `notional / perpLeverage`
 *   （热备缓冲已在现货户 `spotUsdcBufferPct` 计提，双户相加等于 `computeSpotPerpCapitalRequired`）；
 *   普通双永续按 `notional / leverage * (1 + bufferPct / 100)`。
 */
export function accountSlotCapitalUsd(
  venue: FundingArbVenueId,
  params: AccountSlotCapitalParams,
  options?: { spotPerpShort?: boolean },
): number {
  const notional = Number(params.notional);
  if (!Number.isFinite(notional) || notional <= 0) return 0;
  if (isSyntheticSpotVenue(venue)) {
    const spotBuf = params.spotUsdcBufferPct ?? FUNDING_ARB_STRATEGY_DEFAULTS.spotUsdcBufferPct;
    if (!Number.isFinite(spotBuf) || spotBuf < 0) return 0;
    return (notional * (100 + spotBuf)) / 100;
  }
  const usePerpLev = options?.spotPerpShort ?? (params.strategy === 'spotPerp');
  const lev = usePerpLev
    ? (params.perpLeverage ?? FUNDING_ARB_STRATEGY_DEFAULTS.perpLeverage)
    : params.leverage;
  if (!Number.isFinite(lev) || lev <= 0) return 0;
  if (usePerpLev) return notional / lev;
  const buf = params.bufferPct;
  if (!Number.isFinite(buf) || buf < 0) return 0;
  return (notional * (100 + buf)) / (lev * 100);
}

export function accountUsedCapitalUsd(
  account: { id: string; venue: FundingArbVenueId },
  usedCount: number,
  allocations: readonly { long: { id: string; venue: FundingArbVenueId }; short: { id: string; venue: FundingArbVenueId } }[],
  params: AccountSlotCapitalParams,
): number {
  if (!Number.isFinite(usedCount) || usedCount <= 0) return 0;
  if (isSyntheticSpotVenue(account.venue)) {
    return usedCount * accountSlotCapitalUsd(account.venue, params);
  }
  let matched = 0;
  let total = 0;
  for (const alloc of allocations) {
    if (alloc.long.id === account.id) {
      total += accountSlotCapitalUsd(account.venue, params, { spotPerpShort: false });
      matched++;
    } else if (alloc.short.id === account.id) {
      total += accountSlotCapitalUsd(account.venue, params, {
        spotPerpShort: isSyntheticSpotVenue(alloc.long.venue),
      });
      matched++;
    }
  }
  if (matched < usedCount) {
    total += (usedCount - matched) * accountSlotCapitalUsd(account.venue, params);
  }
  return total;
}

export function backfillHasErrors(report: FundingArbBackfill): boolean {
  if (!report.available || Boolean(report.storageError) || Boolean(report.catalogs?.missing.length)) {
    return true;
  }
  if ((report.total?.failed ?? 0) > 0 || (report.total?.unavailable ?? 0) > 0) {
    return true;
  }
  return report.venues.some(row => {
    const target = row.market - row.unsupported;
    if (target <= 0) return false;
    return row.failed > 0
      || (row.unavailable ?? 0) > 0
      || row.status === 'unavailable'
      || row.status === 'stalled'
      || row.status === 'retry';
  });
}

// ============ 原生跨所套利跳转判定（与 web/src/native-spread-form.ts 保持一致） ============

const NATIVE_VENUE_SET = new Set<string>(VENUES);
const CEX_VENUE_SET = new Set<string>(CEX_VENUES);

function mapNativeTargetVenue(rawVenue: FundingArbVenueId, category: FundingArbCategory): Venue | null {
  if (rawVenue === 'entropy') return category === 'equity' ? 'hyperliquid' : null;
  return NATIVE_VENUE_SET.has(rawVenue) ? rawVenue as Venue : null;
}

function isNativeExcludedTicker(targetVenue: Venue, ticker: string): boolean {
  if (targetVenue === 'aster' && (ticker === 'MEME' || ticker === 'AI')) return true;
  if (targetVenue === 'gate' && ticker === 'EDGE') return true;
  if (targetVenue === 'lighter' && ticker === 'AI') return true;
  if (targetVenue === 'rh-lighter' && (ticker === 'OPENAI' || ticker === 'ANTHROPIC' || ticker === 'SHEIN')) return true;
  return false;
}

function isNativeEquityCollidingCrypto(targetVenue: Venue, ticker: string): boolean {
  return !CEX_VENUE_SET.has(targetVenue)
    && targetVenue !== 'variational'
    && knownEquityTickerOf(ticker) !== null;
}

function matchesNativeQuoteCurrency(targetVenue: Venue, quoteCurrency: string): boolean {
  const settle = VENUE_SETTLE_ASSET[targetVenue];
  if (quoteCurrency === settle) return true;
  if (targetVenue === 'hyperliquid' && quoteCurrency === 'USDT') return true;
  return false;
}

export type NativeJumpInput = Pick<
  FundingArbOpportunityRow,
  | 'symbol'
  | 'category'
  | 'longVenue'
  | 'shortVenue'
  | 'longSymbol'
  | 'shortSymbol'
  | 'longQuoteCurrency'
  | 'shortQuoteCurrency'
  | 'longScaled'
  | 'shortScaled'
>;

export function fundingArbNativeHref(row: NativeJumpInput | null | undefined): string | null {
  if (!row) return null;
  if (row.longScaled || row.shortScaled) return null;
  const ticker = row.symbol.trim().toUpperCase();
  if (!isNativeBase(ticker)) return null;
  const longTarget = mapNativeTargetVenue(row.longVenue, row.category);
  const shortTarget = mapNativeTargetVenue(row.shortVenue, row.category);
  if (!longTarget || !shortTarget || longTarget === shortTarget) return null;
  const pair = nativePair(`${ticker}USDT`, longTarget, shortTarget);
  if (!pair) return null;

  const legs: readonly [FundingArbVenueId, Venue, string, string][] = [
    [row.longVenue, longTarget, row.longSymbol, row.longQuoteCurrency],
    [row.shortVenue, shortTarget, row.shortSymbol, row.shortQuoteCurrency],
  ];

  for (const [rawVenue, targetVenue, contractSymbol, quoteCurrency] of legs) {
    if (isNativeExcludedTicker(targetVenue, ticker)) return null;
    if (row.category === 'crypto' && isNativeEquityCollidingCrypto(targetVenue, ticker)) return null;
    if (!matchesNativeQuoteCurrency(targetVenue, quoteCurrency)) return null;
    if (canonicalBase(rawVenue, ticker) !== ticker) return null;
    const expectedSym = nativeVenueSymbol(targetVenue, ticker);
    // Variational 合约代码可能是纯 ticker（如 CAP）或 CAP-USD-PERP，按 nativeVenueSymbol 匹配
    if (rawVenue === 'variational') {
      if (contractSymbol !== expectedSym && contractSymbol !== ticker) return null;
    } else if (contractSymbol !== expectedSym) {
      return null;
    }
    if (row.category === 'equity') {
      if (rawVenue === 'variational') {
        if (knownEquityTickerOf(ticker) !== ticker) return null;
      } else if (verifiedEquityBase(rawVenue, contractSymbol) !== ticker) {
        return null;
      }
    }
  }

  return nativeSpreadHref(pair);
}

// ============ 自选表单草稿与校验 ============

export interface WatchlistFormDraft {
  id: string | null;
  assetKey: string;
  symbol: string;
  longVenue: FundingArbVenueId;
  shortVenue: FundingArbVenueId;
  note: string;
  alertEnabled: boolean;
  minGapAnnPct: string;
  openSpreadTargetBps: string;
  closeSpreadTargetBps: string;
}

export function draftFromWatchlistRecord(record: WatchlistPairRecord): WatchlistFormDraft {
  return {
    id: record.id,
    assetKey: record.assetKey,
    symbol: record.symbol,
    longVenue: record.longVenue,
    shortVenue: record.shortVenue,
    note: record.note,
    alertEnabled: record.alertEnabled,
    minGapAnnPct: record.minGapAnnPct === null ? '' : String(record.minGapAnnPct),
    openSpreadTargetBps: record.openSpreadTargetBps === null ? '' : String(record.openSpreadTargetBps),
    closeSpreadTargetBps: record.closeSpreadTargetBps === null ? '' : String(record.closeSpreadTargetBps),
  };
}

export function draftFromOpportunity(row: Pick<FundingArbOpportunityRow, 'assetKey' | 'symbol' | 'longVenue' | 'shortVenue'>): WatchlistFormDraft {
  return {
    id: null,
    assetKey: row.assetKey,
    symbol: row.symbol,
    longVenue: row.longVenue,
    shortVenue: row.shortVenue,
    note: '',
    alertEnabled: true,
    minGapAnnPct: '',
    openSpreadTargetBps: '',
    closeSpreadTargetBps: '',
  };
}

function parseOptionalBoundedInput(raw: string, min: number, max: number, label: string): { ok: true; value: number | null } | { ok: false; error: string } {
  const clean = raw.trim();
  if (!clean) return { ok: true, value: null };
  const n = Number(clean);
  if (!Number.isFinite(n) || n < min || n > max) {
    return { ok: false, error: `${label}须为 ${min} 至 ${max} 之间的数字或留空` };
  }
  return { ok: true, value: round2(n) };
}

export function parseWatchlistDraft(draft: WatchlistFormDraft): { ok: true; body: SaveWatchlistPairInput } | { ok: false; error: string } {
  const parsed = parseAssetKey(draft.assetKey);
  if (!parsed) return { ok: false, error: '标的键格式无效（须为 crypto:SYMBOL 或 equity:SYMBOL）' };
  if (draft.longVenue === draft.shortVenue) return { ok: false, error: '做多场所与做空场所不能相同' };
  if (isSyntheticSpotVenue(draft.shortVenue)) {
    return { ok: false, error: '现货或节点质押合成腿（hl-spot / hl-staked）仅支持作为做多腿' };
  }
  const note = draft.note.trim();
  if (note.length > 160) return { ok: false, error: '备注最长 160 字符' };
  const minGap = parseOptionalBoundedInput(draft.minGapAnnPct, 0, 200, '最低净年化阈值(%)');
  if (!minGap.ok) return minGap;
  const openTarget = parseOptionalBoundedInput(draft.openSpreadTargetBps, -500, 2000, '目标开仓价差(bp)');
  if (!openTarget.ok) return openTarget;
  const closeTarget = parseOptionalBoundedInput(draft.closeSpreadTargetBps, -500, 2000, '目标平仓价差(bp)');
  if (!closeTarget.ok) return closeTarget;

  return {
    ok: true,
    body: {
      ...(draft.id ? { id: draft.id } : {}),
      assetKey: parsed.assetKey,
      longVenue: draft.longVenue,
      shortVenue: draft.shortVenue,
      note,
      alertEnabled: draft.alertEnabled,
      minGapAnnPct: minGap.value,
      openSpreadTargetBps: openTarget.value,
      closeSpreadTargetBps: closeTarget.value,
    },
  };
}

// ============ 告警配置表单草稿与校验 ============

export interface AlertConfigDraft {
  enabled: boolean;
  oppEnabled: boolean;
  oppWindow: FundingArbWindow;
  oppMinGrade: FundingArbOppMinGrade;
  oppMinGapAnnPct: string;
  oppMaxPaybackDays: string;
  oppCategories: FundingArbCategory[];
  oppVenues: FundingArbVenueId[];
  oppCooldownMinutes: string;
  watchGapNarrowEnabled: boolean;
  watchGapNarrowPct: string;
  watchFlipEnabled: boolean;
  watchBetterLegEnabled: boolean;
  watchBetterLegDeltaPct: string;
  watchBetterLegMaxPaybackDays: string;
  watchBetterLegCooldownMinutes: string;
  watchSpreadEnabled: boolean;
  watchCooldownMinutes: string;
}

export function draftFromAlertConfig(config: FundingArbAlertConfig = DEFAULT_FUNDING_ARB_ALERT_CONFIG): AlertConfigDraft {
  return {
    enabled: config.enabled,
    oppEnabled: config.oppEnabled,
    oppWindow: config.oppWindow,
    oppMinGrade: config.oppMinGrade,
    oppMinGapAnnPct: String(config.oppMinGapAnnPct),
    oppMaxPaybackDays: config.oppMaxPaybackDays === null ? '' : String(config.oppMaxPaybackDays),
    oppCategories: [...config.oppCategories],
    oppVenues: [...config.oppVenues],
    oppCooldownMinutes: String(config.oppCooldownMinutes),
    watchGapNarrowEnabled: config.watchGapNarrowEnabled,
    watchGapNarrowPct: String(config.watchGapNarrowPct),
    watchFlipEnabled: config.watchFlipEnabled,
    watchBetterLegEnabled: config.watchBetterLegEnabled,
    watchBetterLegDeltaPct: String(config.watchBetterLegDeltaPct),
    watchBetterLegMaxPaybackDays: String(config.watchBetterLegMaxPaybackDays),
    watchBetterLegCooldownMinutes: String(config.watchBetterLegCooldownMinutes),
    watchSpreadEnabled: config.watchSpreadEnabled,
    watchCooldownMinutes: String(config.watchCooldownMinutes),
  };
}

function parseRequiredBoundedInput(
  raw: string,
  bounds: { min: number; max: number; label: string },
  integer = false,
): { ok: true; value: number } | { ok: false; error: string } {
  const clean = raw.trim();
  if (!clean) return { ok: false, error: `${bounds.label}不能为空` };
  const n = Number(clean);
  if (!Number.isFinite(n) || n < bounds.min || n > bounds.max) {
    return { ok: false, error: `${bounds.label}须在 ${bounds.min}–${bounds.max} 之间` };
  }
  if (integer && !Number.isInteger(n)) {
    return { ok: false, error: `${bounds.label}须为整数` };
  }
  return { ok: true, value: integer ? n : round2(n) };
}

export function parseAlertConfigDraft(draft: AlertConfigDraft): { ok: true; config: FundingArbAlertConfig } | { ok: false; error: string } {
  const oppMinGap = parseRequiredBoundedInput(draft.oppMinGapAnnPct, FUNDING_ARB_ALERT_BOUNDS.oppMinGapAnnPct);
  if (!oppMinGap.ok) return oppMinGap;
  const oppMaxPayback = parseOptionalBoundedInput(
    draft.oppMaxPaybackDays,
    FUNDING_ARB_ALERT_BOUNDS.oppMaxPaybackDays.min,
    FUNDING_ARB_ALERT_BOUNDS.oppMaxPaybackDays.max,
    FUNDING_ARB_ALERT_BOUNDS.oppMaxPaybackDays.label,
  );
  if (!oppMaxPayback.ok) return oppMaxPayback;
  const oppCooldown = parseRequiredBoundedInput(draft.oppCooldownMinutes, FUNDING_ARB_ALERT_BOUNDS.oppCooldownMinutes, true);
  if (!oppCooldown.ok) return oppCooldown;
  const watchNarrow = parseRequiredBoundedInput(draft.watchGapNarrowPct, FUNDING_ARB_ALERT_BOUNDS.watchGapNarrowPct);
  if (!watchNarrow.ok) return watchNarrow;
  const watchBetterDelta = parseRequiredBoundedInput(draft.watchBetterLegDeltaPct, FUNDING_ARB_ALERT_BOUNDS.watchBetterLegDeltaPct);
  if (!watchBetterDelta.ok) return watchBetterDelta;
  const watchBetterPayback = parseRequiredBoundedInput(draft.watchBetterLegMaxPaybackDays, FUNDING_ARB_ALERT_BOUNDS.watchBetterLegMaxPaybackDays);
  if (!watchBetterPayback.ok) return watchBetterPayback;
  const watchBetterCooldown = parseRequiredBoundedInput(draft.watchBetterLegCooldownMinutes, FUNDING_ARB_ALERT_BOUNDS.watchBetterLegCooldownMinutes, true);
  if (!watchBetterCooldown.ok) return watchBetterCooldown;
  const watchCooldown = parseRequiredBoundedInput(draft.watchCooldownMinutes, FUNDING_ARB_ALERT_BOUNDS.watchCooldownMinutes, true);
  if (!watchCooldown.ok) return watchCooldown;

  if (draft.oppCategories.length === 0) {
    return { ok: false, error: '全市场监控至少勾选一个资产分类（加密或股票）' };
  }

  return {
    ok: true,
    config: {
      enabled: draft.enabled,
      oppEnabled: draft.oppEnabled,
      oppWindow: draft.oppWindow,
      oppMinGrade: draft.oppMinGrade,
      oppMinGapAnnPct: oppMinGap.value,
      oppMaxPaybackDays: oppMaxPayback.value,
      oppCategories: [...new Set(draft.oppCategories)],
      oppVenues: [...new Set(draft.oppVenues)],
      oppCooldownMinutes: oppCooldown.value,
      watchGapNarrowEnabled: draft.watchGapNarrowEnabled,
      watchGapNarrowPct: watchNarrow.value,
      watchFlipEnabled: draft.watchFlipEnabled,
      watchBetterLegEnabled: draft.watchBetterLegEnabled,
      watchBetterLegDeltaPct: watchBetterDelta.value,
      watchBetterLegMaxPaybackDays: watchBetterPayback.value,
      watchBetterLegCooldownMinutes: watchBetterCooldown.value,
      watchSpreadEnabled: draft.watchSpreadEnabled,
      watchCooldownMinutes: watchCooldown.value,
    },
  };
}

export function alertConfigDraftDirty(draft: AlertConfigDraft, saved: FundingArbAlertConfig): boolean {
  const baseline = draftFromAlertConfig(saved);
  return JSON.stringify(draft) !== JSON.stringify(baseline);
}

// ============ 历史三线 SVG 曲线投影（>15m 缺口自动断线） ============

export interface FundingArbPlotRow {
  time: number;
  longPct: number | null;
  shortPct: number | null;
  diffPct: number | null;
}

export interface FundingArbPlotData {
  rows: FundingArbPlotRow[];
  hoverRows: FundingArbPlotRow[];
  xDomain: [number, number];
  yDomain: [number, number];
  yTicks: number[];
}

export function buildFundingArbPlotData(points: readonly FundingArbHistoryPoint[], hours: FundingArbHours): FundingArbPlotData | null {
  if (!points.length) return null;
  const sorted = [...points].sort((a, b) => a.at - b.at);
  const rows: FundingArbPlotRow[] = [];
  const hoverRows: FundingArbPlotRow[] = [];
  let minY = 0;
  let maxY = 0;

  for (let i = 0; i < sorted.length; i++) {
    const pt = sorted[i]!;
    if (i > 0 && pt.at - sorted[i - 1]!.at > FUNDING_ARB_GAP_BREAK_MS) {
      rows.push({ time: sorted[i - 1]!.at + 1, longPct: null, shortPct: null, diffPct: null });
    }
    const longPct = round2(pt.longAnn * 100);
    const shortPct = round2(pt.shortAnn * 100);
    const diffPct = round2(pt.diffAnn * 100);
    const row: FundingArbPlotRow = { time: pt.at, longPct, shortPct, diffPct };
    rows.push(row);
    hoverRows.push(row);
    minY = Math.min(minY, longPct, shortPct, diffPct);
    maxY = Math.max(maxY, longPct, shortPct, diffPct);
  }

  const firstTime = sorted[0]!.at;
  const lastTime = sorted[sorted.length - 1]!.at;
  const padSpan = Math.max(60 * 60_000, Math.round((hours * 3_600_000) * 0.02));
  const xDomain: [number, number] = firstTime === lastTime
    ? [firstTime - padSpan, lastTime + padSpan]
    : [firstTime, lastTime];
  const padY = Math.max(5, (maxY - minY) * 0.08);
  const axis = niceAxis(minY - padY, maxY + padY, 5);
  return { rows, hoverRows, xDomain, yDomain: axis.domain, yTicks: axis.ticks };
}

export function fundingArbXTick(hours: FundingArbHours): (time: number) => string {
  return (time: number) => {
    const d = new Date(time);
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    const hh = String(d.getHours()).padStart(2, '0');
    const mi = String(d.getMinutes()).padStart(2, '0');
    return hours <= 24 ? `${hh}:${mi}` : `${mm}/${dd} ${hh}h`;
  };
}

// ============ 展示格式化 ============

export function fmtAnnPct(ann: number | null | undefined, signed = true): string {
  if (ann === null || ann === undefined || !Number.isFinite(ann)) return '—';
  const pct = ann * 100;
  const sign = signed && pct > 0 ? '+' : '';
  const digits = Math.abs(pct) >= 100 ? 0 : 1;
  return `${sign}${pct.toFixed(digits)}%`;
}

export function fmtPctDirect(pct: number | null | undefined, signed = true, digits = 3): string {
  if (pct === null || pct === undefined || !Number.isFinite(pct)) return '—';
  const sign = signed && pct > 0 ? '+' : '';
  return `${sign}${pct.toFixed(digits)}%`;
}

export function fmtBps(bps: number | null | undefined, signed = false): string {
  if (bps === null || bps === undefined || !Number.isFinite(bps)) return '—';
  const sign = signed && bps > 0 ? '+' : '';
  const digits = Math.abs(bps) >= 100 ? 0 : 1;
  return `${sign}${bps.toFixed(digits)} bp`;
}

export function fmtDays(days: number | null | undefined): string {
  if (days === null || days === undefined || !Number.isFinite(days)) return '—';
  if (days >= 999) return '>999 天';
  if (days < 1) return `${(days * 24).toFixed(1)} 小时`;
  return `${days.toFixed(1)} 天`;
}

export function fmtInterval(hours: number | null | undefined): string {
  if (hours === null || hours === undefined || !Number.isFinite(hours) || hours <= 0) return '—';
  return Number.isInteger(hours) ? `${hours}h` : `${hours.toFixed(1)}h`;
}

const LARGE_PRICE_FMT = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 });

export function parseFundingArbNumberFilter(
  raw: string,
  min: number,
  max: number,
  label: string,
): { value: number | null; error: string | null } {
  const trimmed = raw.trim();
  if (!trimmed) return { value: null, error: null };
  const n = Number(trimmed);
  if (!Number.isFinite(n) || n < min || n > max) {
    return { value: null, error: `${label}须在 ${min} ~ ${max} 之间（越界输入已按不限处理）` };
  }
  return { value: n, error: null };
}

export function fmtPrice(price: number | null | undefined): string {
  if (price === null || price === undefined || !Number.isFinite(price) || price <= 0) return '—';
  if (price >= 1000) return LARGE_PRICE_FMT.format(price);
  if (price >= 1) return price.toFixed(4);
  if (price >= 0.01) return price.toFixed(5);
  return price.toFixed(6);
}

export function fmtCompactUsd(usd: number | null | undefined): string {
  if (usd === null || usd === undefined || !Number.isFinite(usd) || usd <= 0) return '—';
  if (usd >= 1e9) return `$${(usd / 1e9).toFixed(2)}B`;
  if (usd >= 1e6) return `$${(usd / 1e6).toFixed(2)}M`;
  if (usd >= 1e3) return `$${(usd / 1e3).toFixed(1)}K`;
  return `$${usd.toFixed(0)}`;
}

export function fmtFundamentalsLabel(fund: FundingArbRowFundamentals | null | undefined): string | null {
  if (!fund) return null;
  const parts: string[] = [];
  if (fund.marketCapRank != null && fund.marketCapRank > 0) {
    parts.push(`#${fund.marketCapRank}`);
  }
  const val = effectiveValuationUsd(fund);
  if (val != null) {
    parts.push(`${fund.fdvUsd != null && fund.fdvUsd > 0 ? 'FDV' : '市值'} ${fmtCompactUsd(val)}`);
  }
  return parts.length > 0 ? parts.join(' · ') : null;
}

export function fmtStdAnnPct(stdDiff: number | null | undefined): string | null {
  if (stdDiff === null || stdDiff === undefined || !Number.isFinite(stdDiff) || stdDiff < 0) return null;
  return `σ ${(stdDiff * 100).toFixed(1)}%`;
}

export function fmtAge(ts: number | null | undefined, now: number): string {
  if (ts === null || ts === undefined || !Number.isFinite(ts)) return '—';
  const sec = Math.max(0, Math.round((now - ts) / 1000));
  if (sec < 60) return `${sec} 秒前`;
  if (sec < 3600) return `${Math.floor(sec / 60)} 分钟前`;
  if (sec < 86_400) return `${(sec / 3600).toFixed(1)} 小时前`;
  return `${Math.floor(sec / 86_400)} 天前`;
}

export function fmtCountdown(targetAt: number | null | undefined, now: number): string {
  if (targetAt === null || targetAt === undefined || !Number.isFinite(targetAt)) return '—';
  const diffSec = Math.floor((targetAt - now) / 1000);
  if (diffSec <= 0) return '即将结算';
  const h = Math.floor(diffSec / 3600);
  const m = Math.floor((diffSec % 3600) / 60);
  const s = diffSec % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export function fmtDateTime(ts: number | null | undefined): string {
  if (ts === null || ts === undefined || !Number.isFinite(ts)) return '—';
  const d = new Date(ts);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  return `${mm}/${dd} ${hh}:${mi}`;
}

export function stabilityGradeLabel(grade: FundingArbStabilityGrade | null | undefined): string {
  switch (grade) {
    case 'high': return '高稳定';
    case 'medium': return '中稳定';
    case 'low': return '波动大';
    case 'insufficient': return '样本不足';
    default: return '暂无历史';
  }
}

export function stabilityGradeTone(grade: FundingArbStabilityGrade | null | undefined): 'ok' | 'warn' | 'err' | 'muted' {
  switch (grade) {
    case 'high': return 'ok';
    case 'medium': return 'warn';
    case 'low': return 'err';
    default: return 'muted';
  }
}

export function watchlistStatusLabel(status: WatchlistPairEvalView['status']): string {
  switch (status) {
    case 'ok': return '正常跟踪';
    case 'closed': return '标的美股休市';
    case 'missing_leg': return '单腿缺报价';
    case 'stale': return '数据陈旧';
  }
}

export function alertKindLabel(kind: string): string {
  const map: Record<FundingArbAlertKind, string> = {
    new_stable_opportunity: '全市场新稳定机会',
    watch_gap_narrow: '自选费差收窄',
    watch_direction_flip: '自选方向反转',
    watch_better_leg: '自选更优腿可切换',
    watch_open_spread: '自选开仓盘口达标',
    watch_close_spread: '自选平仓盘口达标',
  };
  return (map as Record<string, string>)[kind] ?? kind;
}

export function alertSeverityTone(severity: FundingArbAlertSeverity): 'err' | 'warn' | 'ok' | 'info' {
  switch (severity) {
    case 'critical': return 'err';
    case 'warning': return 'warn';
    case 'opportunity': return 'ok';
    default: return 'info';
  }
}

export function alertDeliveredLabel(delivered: FundingArbAlertDelivered): string {
  switch (delivered) {
    case 'sent': return '已推送';
    case 'no_robot': return '未配机器人';
    case 'failed': return '推送失败';
  }
}

export function venueLabel(id: string): string {
  return venueDisplayName(id);
}

export {
  CURATED_DEFAULTS,
  FUNDING_ARB_CURATED_EXCLUDE_VENUES,
  FUNDING_ARB_CURATED_VENUES,
  FUNDING_ARB_VENUES,
  FUNDING_ARB_STRATEGY_DEFAULTS,
  isCoreFundingArbVenueId,
  isSyntheticSpotVenue,
};
export type { FundingArbAdlSplitPlan, FundingArbStrategyFilter, FundingArbStrategyParams };
