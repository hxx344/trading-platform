// 原生跨所 4/6/8 腿资金费率套利求解器无 DOM 表单转换、参数校验、偏好记忆、四维评分拆解与原生跨所跳转链接（docs/funding-arb.md）。
// 严禁被首屏入口（App.tsx / route-parse.ts / workspace-nav.ts / TerminalShell.tsx）静态导入。
import {
  DEFAULT_MULTI_LEG_QUERY,
  MULTI_LEG_CURATED_QUERY,
  MULTI_LEG_PAIR_ROLE_LABELS,
  MULTI_LEG_QUERY_BOUNDS,
  MULTI_LEG_SCORE_WEIGHTS,
  MULTI_LEG_SORT_KEYS,
  MULTI_LEG_SORT_LABELS,
  MULTI_LEG_TOPOLOGY_LABELS,
  isMultiLegScreen,
  isMultiLegSortKey,
  isMultiLegTopologyFilter,
  normalizeMultiLegQuery,
  parseAnchorSymbolInput,
  parseMultiLegCountFilter,
  parseMultiLegSearchParams,
  validateMultiLegNumberParam,
  type FundingArbMultiLegView,
  type MultiLegAdlRiskLevel,
  type MultiLegAssetTier,
  type MultiLegCandidateRow,
  type MultiLegCompositeScore,
  type MultiLegCountFilter,
  type MultiLegNumericParamKey,
  type MultiLegPairBreakdown,
  type MultiLegPairRole,
  type MultiLegQualityMetrics,
  type MultiLegQuery,
  type MultiLegSortKey,
  type MultiLegStabilityMetrics,
  type MultiLegTopologyFilter,
  type MultiLegUtilizationMetrics,
  type MultiLegVenueRiskBreakdown,
  type MultiLegWearMetrics,
} from '../../../src/funding-arb/multi-leg-types.ts';
import {
  FUNDING_ARB_BASIS_LABEL,
  FUNDING_ARB_CURATED_EXCLUDE_VENUES,
  FUNDING_ARB_VENUES,
  isFundingArbCategory,
  isFundingArbExecMode,
  isFundingArbPaybackBasis,
  isFundingArbVarTier,
  isFundingArbVenueId,
  isFundingArbWindow,
  isSyntheticSpotVenue,
  round2,
  type FundingArbCategory,
  type FundingArbVenueId,
} from '../../../src/funding-arb/types.ts';
import {
  fmtAnnPct,
  fmtBps,
  fmtDays,
  fmtPctDirect,
  fundingArbNativeHref,
} from './funding-arb-form.ts';

export const FUNDING_ARB_MULTI_LEG_PATH = '/api/funding-arb/multi-leg';
export const FUNDING_ARB_MULTI_LEG_POLL_MS = 8_000;
export const FUNDING_ARB_MULTI_LEG_TIMEOUT_MS = 15_000;
export const FUNDING_ARB_MULTI_LEG_PREFS_KEY = 'tp.fundingArb.multiLeg.v2';
export const FUNDING_ARB_MULTI_LEG_LEGACY_PREFS_KEY = 'tp.fundingArb.multiLeg.v1';
export const FUNDING_ARB_MULTI_LEG_STALE_MS = 90_000;
export const FUNDING_ARB_MULTI_LEG_FUTURE_SKEW_MS = 5_000;

export const CURATED_MULTI_LEG_QUERY: MultiLegQuery = {
  ...DEFAULT_MULTI_LEG_QUERY,
  ...MULTI_LEG_CURATED_QUERY,
  excludeVenues: [...FUNDING_ARB_CURATED_EXCLUDE_VENUES],
};

export function isCuratedMultiLegPreset(q: MultiLegQuery): boolean {
  const hasFdv = (q.minFdvUsd != null && q.minFdvUsd > 0) || (q.maxRank != null && q.maxRank > 0);
  const hasLiq = (q.minLegVolume24hUsd != null && q.minLegVolume24hUsd > 0) || (q.minLegOiUsd != null && q.minLegOiUsd > 0);
  const hasVol = q.maxPairStdAnnPct != null && q.maxPairStdAnnPct > 0;
  return hasFdv && hasLiq && hasVol;
}

export function applyMultiLegPreset(prev: MultiLegQuery, mode: 'curated' | 'all'): MultiLegQuery {
  const kept: Partial<MultiLegQuery> = {
    legCount: prev.legCount,
    topology: prev.topology,
    capitalUsd: prev.capitalUsd,
    maxLeverage: prev.maxLeverage,
    safetySigma: prev.safetySigma,
    bufferPct: prev.bufferPct,
    minVolReductionPct: prev.minVolReductionPct,
    holdingHours: prev.holdingHours,
    execMode: prev.execMode,
    varTier: prev.varTier,
    paybackBasis: prev.paybackBasis,
    slippageBps: prev.slippageBps,
    minLegUsd: prev.minLegUsd,
    screen: prev.screen,
    sort: prev.sort,
    pageSize: prev.pageSize,
  };
  if (mode === 'curated') {
    return {
      ...CURATED_MULTI_LEG_QUERY,
      ...kept,
      excludeVenues: [...FUNDING_ARB_CURATED_EXCLUDE_VENUES],
      venue: prev.venue === 'kraken' ? 'all' : prev.venue,
      anchorSymbol: '',
      page: 1,
    };
  }
  return {
    ...DEFAULT_MULTI_LEG_QUERY,
    ...kept,
    venue: prev.venue,
    anchorSymbol: prev.anchorSymbol,
    excludeVenues: undefined,
    minFdvUsd: undefined,
    maxRank: undefined,
    minLegVolume24hUsd: undefined,
    minLegOiUsd: undefined,
    allowUnsupportedOiByVolume: undefined,
    maxPairStdAnnPct: undefined,
    page: 1,
  };
}

export const MULTI_LEG_COUNT_OPTIONS: readonly { id: MultiLegCountFilter; label: string }[] = [
  { id: 'all', label: '全部' },
  { id: 4, label: '4腿' },
  { id: 6, label: '6腿' },
  { id: 8, label: '8腿' },
];

export const MULTI_LEG_TOPOLOGY_OPTIONS: readonly { id: MultiLegTopologyFilter; label: string }[] = [
  { id: 'all', label: '全部' },
  { id: 'dual_venue', label: MULTI_LEG_TOPOLOGY_LABELS.dual_venue },
  { id: 'multi_venue', label: MULTI_LEG_TOPOLOGY_LABELS.multi_venue },
];

export const MULTI_LEG_CATEGORY_OPTIONS: readonly { id: 'all' | FundingArbCategory; label: string }[] = [
  { id: 'all', label: '全部' },
  { id: 'crypto', label: '加密' },
  { id: 'equity', label: '股票ETF' },
];

export const MULTI_LEG_SORT_OPTIONS: readonly { id: MultiLegSortKey; label: string }[] =
  MULTI_LEG_SORT_KEYS.map(id => ({ id, label: MULTI_LEG_SORT_LABELS[id] }));

/** 多腿原生永续求解支持筛选的场所列表（排除 hl-spot / hl-staked 合成现货腿）。 */
export const MULTI_LEG_NATIVE_VENUES = FUNDING_ARB_VENUES.filter(v => !isSyntheticSpotVenue(v.id));

export const MULTI_LEG_PRIMARY_PARAM_FIELDS = [
  ['capitalUsd', '目标本金 ($)', MULTI_LEG_QUERY_BOUNDS.capitalUsd.min, MULTI_LEG_QUERY_BOUNDS.capitalUsd.max, 100],
  ['maxLeverage', '最大杠杆 (×)', MULTI_LEG_QUERY_BOUNDS.maxLeverage.min, MULTI_LEG_QUERY_BOUNDS.maxLeverage.max, 1],
  ['safetySigma', '安全距离 (σ)', MULTI_LEG_QUERY_BOUNDS.safetySigma.min, MULTI_LEG_QUERY_BOUNDS.safetySigma.max, 0.5],
  ['minVolReductionPct', '最低减震 (%)', MULTI_LEG_QUERY_BOUNDS.minVolReductionPct.min, MULTI_LEG_QUERY_BOUNDS.minVolReductionPct.max, 1],
  ['holdingHours', '持有期 (h)', MULTI_LEG_QUERY_BOUNDS.holdingHours.min, MULTI_LEG_QUERY_BOUNDS.holdingHours.max, 1],
] as const;

export const MULTI_LEG_ADVANCED_PARAM_FIELDS = [
  ['bufferPct', 'IM 缓冲 (%)', MULTI_LEG_QUERY_BOUNDS.bufferPct.min, MULTI_LEG_QUERY_BOUNDS.bufferPct.max, 1],
  ['slippageBps', '额外滑点 (bp)', MULTI_LEG_QUERY_BOUNDS.slippageBps.min, MULTI_LEG_QUERY_BOUNDS.slippageBps.max, 0.5],
  ['minLegUsd', '最小单腿 ($)', MULTI_LEG_QUERY_BOUNDS.minLegUsd.min, MULTI_LEG_QUERY_BOUNDS.minLegUsd.max, 10],
] as const;

/**
 * 构造 `GET /api/funding-arb/multi-leg?...` 请求路径，参数集合与后端 `parseMultiLegSearchParams` 严格同源。
 */
export function buildFundingArbMultiLegPath(input?: Partial<MultiLegQuery> | null): string {
  const q = normalizeMultiLegQuery(input);
  const params = new URLSearchParams();
  params.set('legCount', String(q.legCount));
  params.set('topology', q.topology);
  params.set('category', q.category);
  if (q.venue !== 'all') params.set('venue', q.venue);
  if (q.anchorSymbol) params.set('anchorSymbol', q.anchorSymbol);
  params.set('window', q.window);
  params.set('capitalUsd', String(q.capitalUsd));
  params.set('maxLeverage', String(q.maxLeverage));
  params.set('safetySigma', String(q.safetySigma));
  params.set('bufferPct', String(q.bufferPct));
  params.set('minVolReductionPct', String(q.minVolReductionPct));
  params.set('holdingHours', String(q.holdingHours));
  params.set('execMode', q.execMode);
  params.set('varTier', q.varTier);
  params.set('paybackBasis', q.paybackBasis);
  params.set('slippageBps', String(q.slippageBps));
  params.set('minLegUsd', String(q.minLegUsd));
  if (q.excludeVenues && q.excludeVenues.length > 0) params.set('excludeVenues', q.excludeVenues.join(','));
  if (q.minFdvUsd != null && Number.isFinite(q.minFdvUsd) && q.minFdvUsd > 0) params.set('minFdvUsd', String(q.minFdvUsd));
  if (q.maxRank != null && Number.isInteger(q.maxRank) && q.maxRank > 0) params.set('maxRank', String(q.maxRank));
  if (q.minLegVolume24hUsd != null && Number.isFinite(q.minLegVolume24hUsd) && q.minLegVolume24hUsd > 0) {
    params.set('minLegVolume24hUsd', String(q.minLegVolume24hUsd));
  }
  if (q.minLegOiUsd != null && Number.isFinite(q.minLegOiUsd) && q.minLegOiUsd > 0) {
    params.set('minLegOiUsd', String(q.minLegOiUsd));
  }
  if (q.allowUnsupportedOiByVolume !== undefined && q.minLegOiUsd != null && q.minLegOiUsd > 0) {
    params.set('allowUnsupportedOiByVolume', q.allowUnsupportedOiByVolume ? '1' : '0');
  }
  if (q.maxPairStdAnnPct != null && Number.isFinite(q.maxPairStdAnnPct) && q.maxPairStdAnnPct > 0) {
    params.set('maxPairStdAnnPct', String(q.maxPairStdAnnPct));
  }
  if (q.screen !== 'all') params.set('screen', q.screen);
  params.set('sort', q.sort);
  params.set('page', String(q.page));
  params.set('pageSize', String(q.pageSize));
  return `${FUNDING_ARB_MULTI_LEG_PATH}?${params.toString()}`;
}

export interface MultiLegParamsDraft {
  capitalUsd: string;
  maxLeverage: string;
  safetySigma: string;
  minVolReductionPct: string;
  holdingHours: string;
  bufferPct: string;
  slippageBps: string;
  minLegUsd: string;
}

export function draftFromMultiLegQuery(query: Pick<
  MultiLegQuery,
  'capitalUsd' | 'maxLeverage' | 'safetySigma' | 'minVolReductionPct' | 'holdingHours' | 'bufferPct' | 'slippageBps' | 'minLegUsd'
>): MultiLegParamsDraft {
  return {
    capitalUsd: String(query.capitalUsd),
    maxLeverage: String(query.maxLeverage),
    safetySigma: String(query.safetySigma),
    minVolReductionPct: String(query.minVolReductionPct),
    holdingHours: String(query.holdingHours),
    bufferPct: String(query.bufferPct),
    slippageBps: String(query.slippageBps),
    minLegUsd: String(query.minLegUsd),
  };
}

export type MultiLegParamsPatch = Pick<
  MultiLegQuery,
  'capitalUsd' | 'maxLeverage' | 'safetySigma' | 'minVolReductionPct' | 'holdingHours' | 'bufferPct' | 'slippageBps' | 'minLegUsd'
>;

export function validateMultiLegParamsDraft(
  draft: MultiLegParamsDraft,
): { ok: true; value: MultiLegParamsPatch } | { ok: false; error: string; advancedError: boolean } {
  const keys: readonly { key: keyof MultiLegParamsDraft & MultiLegNumericParamKey; advanced: boolean }[] = [
    { key: 'capitalUsd', advanced: false },
    { key: 'maxLeverage', advanced: false },
    { key: 'safetySigma', advanced: false },
    { key: 'minVolReductionPct', advanced: false },
    { key: 'holdingHours', advanced: false },
    { key: 'bufferPct', advanced: true },
    { key: 'slippageBps', advanced: true },
    { key: 'minLegUsd', advanced: true },
  ];
  const out = {} as MultiLegParamsPatch;
  for (const { key, advanced } of keys) {
    const res = validateMultiLegNumberParam(draft[key], key);
    if (!res.ok) {
      return { ok: false, error: res.error, advancedError: advanced };
    }
    out[key] = res.value;
  }
  return { ok: true, value: out };
}

/**
 * 校验锚定标的输入（支持留空扫全市场、纯代码如 `BTC`/`KORU` 或带前缀 `crypto:BTC`/`equity:KORU`），并检查与当前类别筛选是否冲突。
 */
export function validateMultiLegAnchorInput(
  raw: string,
  category: 'all' | FundingArbCategory,
): { ok: true; anchorSymbol: string } | { ok: false; error: string } {
  const parsed = parseAnchorSymbolInput(raw);
  if (!parsed) {
    return { ok: false, error: '锚定标的格式无效，请输入如 BTC、SOL、KORU 或 crypto:BTC / equity:KORU' };
  }
  if (parsed.category !== null && category !== 'all' && parsed.category !== category) {
    return {
      ok: false,
      error: `锚定标的类别 (${parsed.category === 'equity' ? '股票ETF' : '加密'}) 与当前类别筛选 (${category === 'equity' ? '股票ETF' : '加密'}) 冲突`,
    };
  }
  return { ok: true, anchorSymbol: parsed.normalized };
}

/**
 * 切换类别筛选（全部 / 加密 / 股票ETF）时同步重验当前锚定标的输入：
 * - 若新类别不再冲突（如从 crypto 切到 equity/all 时输入框内为 equity:KORU），立即清除错误并激活该锚定标的；
 * - 若新类别产生冲突（如输入框为 crypto:BTC 时切到 equity），将查询 anchorSymbol 置空防 400 并提示冲突原因。
 */
export function resolveMultiLegCategoryChange(
  anchorInput: string,
  nextCategory: 'all' | FundingArbCategory,
): { anchorSymbol: string; anchorError: string | null } {
  const check = validateMultiLegAnchorInput(anchorInput, nextCategory);
  if (check.ok) {
    return { anchorSymbol: check.anchorSymbol, anchorError: null };
  }
  return { anchorSymbol: '', anchorError: check.error };
}

// ============ 本地浏览器偏好存储（不记页码） ============

function prefsStorage(): Storage | null {
  try { return typeof localStorage === 'undefined' ? null : localStorage; }
  catch { return null; }
}

export function parseMultiLegPrefs(raw: unknown): MultiLegQuery {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...CURATED_MULTI_LEG_QUERY, excludeVenues: [...FUNDING_ARB_CURATED_EXCLUDE_VENUES] };
  }
  const v = raw as Record<string, unknown>;
  const pickNum = (key: MultiLegNumericParamKey): number => {
    const res = validateMultiLegNumberParam(v[key], key);
    return res.ok ? res.value : DEFAULT_MULTI_LEG_QUERY[key];
  };
  const numberIn = (x: unknown, lo: number, hi: number) => typeof x === 'number' && Number.isFinite(x) && x >= lo && x <= hi;
  const legCount = parseMultiLegCountFilter(v.legCount) ?? DEFAULT_MULTI_LEG_QUERY.legCount;
  const topology = isMultiLegTopologyFilter(v.topology) ? v.topology : DEFAULT_MULTI_LEG_QUERY.topology;
  const category = v.category === 'all' || isFundingArbCategory(v.category)
    ? v.category
    : DEFAULT_MULTI_LEG_QUERY.category;
  const anchor = validateMultiLegAnchorInput(typeof v.anchorSymbol === 'string' ? v.anchorSymbol : '', category);
  const venue = v.venue === 'all' || (isFundingArbVenueId(v.venue) && !isSyntheticSpotVenue(v.venue))
    ? v.venue
    : DEFAULT_MULTI_LEG_QUERY.venue;
  const window = isFundingArbWindow(v.window) ? v.window : DEFAULT_MULTI_LEG_QUERY.window;
  const execMode = isFundingArbExecMode(v.execMode) ? v.execMode : DEFAULT_MULTI_LEG_QUERY.execMode;
  const varTier = isFundingArbVarTier(v.varTier) ? v.varTier : DEFAULT_MULTI_LEG_QUERY.varTier;
  const paybackBasis = isFundingArbPaybackBasis(v.paybackBasis) ? v.paybackBasis : DEFAULT_MULTI_LEG_QUERY.paybackBasis;
  const sort = isMultiLegSortKey(v.sort) ? v.sort : DEFAULT_MULTI_LEG_QUERY.sort;

  const excludeVenues = Array.isArray(v.excludeVenues)
    ? [...new Set(v.excludeVenues.filter((item): item is FundingArbVenueId => isFundingArbVenueId(item)))]
    : undefined;
  const minFdvUsd = numberIn(v.minFdvUsd, 1, 1e13) ? round2(v.minFdvUsd as number) : undefined;
  const maxRank = Number.isInteger(v.maxRank) && numberIn(v.maxRank, 1, 10_000) ? (v.maxRank as number) : undefined;
  const minLegVolume24hUsd = numberIn(v.minLegVolume24hUsd, 1, 1e12) ? round2(v.minLegVolume24hUsd as number) : undefined;
  const minLegOiUsd = numberIn(v.minLegOiUsd, 1, 1e12) ? round2(v.minLegOiUsd as number) : undefined;
  const allowUnsupportedOiByVolume = typeof v.allowUnsupportedOiByVolume === 'boolean' ? v.allowUnsupportedOiByVolume : undefined;
  const maxPairStdAnnPct = numberIn(v.maxPairStdAnnPct, 0.1, 500) ? round2(v.maxPairStdAnnPct as number) : undefined;

  return {
    legCount,
    topology,
    category,
    venue,
    anchorSymbol: anchor.ok ? anchor.anchorSymbol : '',
    window,
    capitalUsd: pickNum('capitalUsd'),
    maxLeverage: pickNum('maxLeverage'),
    safetySigma: pickNum('safetySigma'),
    bufferPct: pickNum('bufferPct'),
    minVolReductionPct: pickNum('minVolReductionPct'),
    holdingHours: pickNum('holdingHours'),
    execMode,
    varTier,
    paybackBasis,
    slippageBps: pickNum('slippageBps'),
    minLegUsd: pickNum('minLegUsd'),
    ...(excludeVenues && excludeVenues.length > 0 ? { excludeVenues } : {}),
    ...(minFdvUsd !== undefined ? { minFdvUsd } : {}),
    ...(maxRank !== undefined ? { maxRank } : {}),
    ...(minLegVolume24hUsd !== undefined ? { minLegVolume24hUsd } : {}),
    ...(minLegOiUsd !== undefined ? { minLegOiUsd } : {}),
    ...(allowUnsupportedOiByVolume !== undefined ? { allowUnsupportedOiByVolume } : {}),
    ...(maxPairStdAnnPct !== undefined ? { maxPairStdAnnPct } : {}),
    screen: isMultiLegScreen(v.screen) ? v.screen : DEFAULT_MULTI_LEG_QUERY.screen,
    sort,
    page: 1,
    pageSize: pickNum('pageSize'),
  };
}

export function loadMultiLegPrefs(storage: Storage | null = prefsStorage()): MultiLegQuery {
  try {
    const text = storage?.getItem(FUNDING_ARB_MULTI_LEG_PREFS_KEY);
    if (text) return parseMultiLegPrefs(JSON.parse(text));
    const legacyText = storage?.getItem(FUNDING_ARB_MULTI_LEG_LEGACY_PREFS_KEY);
    if (legacyText) {
      const legacy = parseMultiLegPrefs(JSON.parse(legacyText));
      return applyMultiLegPreset(legacy, 'curated');
    }
    return { ...CURATED_MULTI_LEG_QUERY, excludeVenues: [...FUNDING_ARB_CURATED_EXCLUDE_VENUES] };
  } catch {
    return { ...CURATED_MULTI_LEG_QUERY, excludeVenues: [...FUNDING_ARB_CURATED_EXCLUDE_VENUES] };
  }
}

export function saveMultiLegPrefs(query: MultiLegQuery, storage: Storage | null = prefsStorage()): void {
  const { page: _page, ...kept } = query;
  const anchor = validateMultiLegAnchorInput(kept.anchorSymbol, kept.category);
  kept.anchorSymbol = anchor.ok ? anchor.anchorSymbol : '';
  try {
    storage?.setItem(FUNDING_ARB_MULTI_LEG_PREFS_KEY, JSON.stringify(kept));
  } catch {
    /* 隐私模式或配额已满时仅在当次会话内生效 */
  }
}

// ============ 4/6/8 腿展示格式化与四维评分拆解 ============

const USD_INT_FMT = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });
const USD_CENTS_FMT = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export function fmtUsd(usd: number | null | undefined, signed = false, cents = false): string {
  if (usd === null || usd === undefined || !Number.isFinite(usd)) return '—';
  const abs = Math.abs(usd);
  const formatted = cents || (abs > 0 && abs < 100) ? USD_CENTS_FMT.format(abs) : USD_INT_FMT.format(Math.round(abs));
  if (usd < 0) return `-$${formatted}`;
  if (signed && usd > 0) return `+$${formatted}`;
  return `$${formatted}`;
}

/** 格式化大容量 FDV / OI / 成交额紧凑美元文案（如 `$1.85T`、`$350B`、`$82.5M`）。 */
export function fmtCompactUsd(usd: number | null | undefined): string {
  if (usd === null || usd === undefined || !Number.isFinite(usd) || usd <= 0) return '—';
  if (usd >= 1e12) return `$${(usd / 1e12).toFixed(2)}T`;
  if (usd >= 1e9) return `$${(usd / 1e9).toFixed(usd >= 100e9 ? 0 : 1)}B`;
  if (usd >= 1e6) return `$${(usd / 1e6).toFixed(usd >= 100e6 ? 0 : 1)}M`;
  if (usd >= 1e3) return `$${(usd / 1e3).toFixed(0)}K`;
  return `$${Math.round(usd)}`;
}

export function adlRiskLabel(level: MultiLegAdlRiskLevel | null | undefined): string {
  switch (level) {
    case 'low': return '低ADL';
    case 'medium': return '中ADL';
    case 'high': return '高ADL';
    default: return '—';
  }
}

export function adlRiskTone(level: MultiLegAdlRiskLevel | null | undefined): 'ok' | 'warn' | 'err' {
  switch (level) {
    case 'low': return 'ok';
    case 'medium': return 'warn';
    case 'high': return 'err';
    default: return 'warn';
  }
}

export function assetTierLabel(tier: MultiLegAssetTier | null | undefined): string {
  switch (tier) {
    case 'bluechip': return '蓝筹高容';
    case 'large': return '主流大市值';
    case 'mid': return '中市值';
    case 'small': return '小市值长尾';
    default: return '—';
  }
}

export function formatCrossExComparison(
  util: Pick<
    MultiLegUtilizationMetrics,
    'effectiveSingleSideLeverage' | 'crossExMode' | 'crossExEffectiveLeverage' | 'vsCrossExRatio' | 'belowCrossEx'
  >,
): { text: string; tone: 'ok' | 'warn' | 'muted' } {
  if (!util.crossExMode || util.crossExMode === 'none' || util.crossExEffectiveLeverage === null) {
    return { text: 'CrossEx 未覆盖双腿', tone: 'muted' };
  }
  const isPartial = util.crossExMode === 'partial';
  if (util.belowCrossEx) {
    return {
      text: `低于 CrossEx ${fmtLeverage(util.crossExEffectiveLeverage)}${isPartial ? '（部分覆盖）' : ''}`,
      tone: 'warn',
    };
  }
  const ratio = util.vsCrossExRatio;
  const suffix = isPartial ? '·部分覆盖' : '';
  const ratioText = ratio !== null
    ? ` (${ratio.toFixed(2)}×${suffix})`
    : (isPartial ? '（部分覆盖）' : '');
  const tone: 'ok' | 'muted' = !isPartial && ratio !== null && ratio >= 1 ? 'ok' : 'muted';
  return {
    text: `vs CrossEx ${fmtLeverage(util.crossExEffectiveLeverage)}${ratioText}`,
    tone,
  };
}

export function formatQualitySummary(quality: MultiLegQualityMetrics | null | undefined): string {
  if (!quality) return '';
  const parts: string[] = [];
  if (quality.maxMarketCapRank != null && quality.maxMarketCapRank > 0) {
    parts.push(`Top#${quality.maxMarketCapRank}`);
  }
  if (quality.minFdvUsd !== null) {
    parts.push(`短板FDV ${fmtCompactUsd(quality.minFdvUsd)}`);
  } else {
    parts.push(assetTierLabel(quality.assetTier));
  }
  if (quality.bottleneckOiUsd != null) {
    parts.push(`短板OI ${fmtCompactUsd(quality.bottleneckOiUsd)}`);
  } else if (quality.minAssetTotalOiUsd != null) {
    parts.push(`全网OI最低 ${fmtCompactUsd(quality.minAssetTotalOiUsd)}`);
  } else {
    parts.push('腿OI未知');
  }
  parts.push(`抗ADL ${Math.round(quality.antiAdlScore)}`);
  return parts.join(' · ');
}

export function fmtLeverage(lev: number | null | undefined): string {
  if (lev === null || lev === undefined || !Number.isFinite(lev) || lev <= 0) return '—';
  const digits = lev >= 10 ? 1 : 2;
  return `${lev.toFixed(digits)}×`;
}

export function fmtSigma(sigma: number | null | undefined): string {
  if (sigma === null || sigma === undefined || !Number.isFinite(sigma) || sigma < 0) return '—';
  if (sigma >= 99) return '>99σ';
  return `${sigma.toFixed(1)}σ`;
}

export function fmtCorr(corr: number | null | undefined): string {
  if (corr === null || corr === undefined || !Number.isFinite(corr)) return '—';
  const sign = corr > 0 ? '+' : '';
  return `${sign}${corr.toFixed(2)}`;
}

export function fmtScore(score: number | null | undefined): string {
  if (score === null || score === undefined || !Number.isFinite(score)) return '—';
  return score.toFixed(1);
}

/** 供 `<progress value={...} max={100}>` 使用的 0..100 整数裁剪（零内联 style=）。 */
export function clampMeterValue(value: number | null | undefined): number {
  if (value === null || value === undefined || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value)));
}

export function scoreTone(score: number | null | undefined): 'ok' | 'accent' | 'warn' | 'err' {
  if (score === null || score === undefined || !Number.isFinite(score)) return 'warn';
  if (score >= 75) return 'ok';
  if (score >= 55) return 'accent';
  if (score >= 35) return 'warn';
  return 'err';
}

export function pairRoleTone(role: MultiLegPairRole): 'ok' | 'accent' | 'info' {
  switch (role) {
    case 'dual_positive': return 'ok';
    case 'primary_carry': return 'accent';
    case 'margin_shield': return 'info';
  }
}

export function pairRoleLabel(pair: Pick<MultiLegPairBreakdown, 'role' | 'roleLabel'>): string {
  const custom = pair.roleLabel.trim();
  return custom || MULTI_LEG_PAIR_ROLE_LABELS[pair.role] || pair.role;
}

export function multiLegTopologyBadge(
  row: Pick<MultiLegCandidateRow, 'legCount' | 'venueCount' | 'topology' | 'topologyLabel'>,
): string {
  const clean = row.topologyLabel.trim();
  if (clean) return clean;
  return row.topology === 'dual_venue'
    ? `${row.legCount}腿·双所对冲`
    : `${row.legCount}腿·${row.venueCount}所环路`;
}

export function multiLegBasisLabel(basis: MultiLegCandidateRow['yield']['basisUsed']): string {
  return FUNDING_ARB_BASIS_LABEL[basis] ?? basis;
}

export function multiLegStabilitySourceLabel(st: Pick<MultiLegStabilityMetrics, 'sufficient' | 'source'>): string {
  if (!st.sufficient || !st.source) return '样本不足';
  return st.source === 'settled' ? '已结算' : '本地采样';
}

/**
 * 格式化单个参与交易所内部的多空对冲结构文案（直观体现每个参与所均同时持有多腿与空腿）。
 */
export function formatVenueHedgeSummary(vb: Pick<MultiLegVenueRiskBreakdown, 'venueName' | 'longLegs' | 'shortLegs' | 'volReductionPct'>): string {
  const longs = vb.longLegs.map(l => `${l.symbol} ${l.pairWeightPct.toFixed(0)}%`).join(' + ') || '—';
  const shorts = vb.shortLegs.map(l => `${l.symbol} ${l.pairWeightPct.toFixed(0)}%`).join(' + ') || '—';
  return `${vb.venueName}：多 ${longs} / 空 ${shorts}（减震 ${vb.volReductionPct.toFixed(1)}%）`;
}

/**
 * 当 `costComplete === false` 时返回显式缺项提示（严禁静默当 0）；Maker 模式返回零摩擦参考提示。
 */
export function formatWearStatusNote(wear: Pick<MultiLegWearMetrics, 'costComplete' | 'missingCostNote' | 'execMode'>): string | null {
  if (!wear.costComplete) {
    return wear.missingCostNote?.trim() || '部分腿缺少新鲜盘口点差或手续费率，未按 0 磨损计入';
  }
  if (wear.execMode === 'maker') {
    return 'Maker 挂单零摩擦参考（不保证多腿同步成交）';
  }
  return null;
}

export interface MultiLegScorePillarItem {
  key: 'capacity' | 'utilization' | 'stability' | 'yield' | 'wear';
  label: string;
  weightPct: number;
  subScore: number;
  weightedPoints: number;
  meterValue: number;
  tone: 'ok' | 'accent' | 'warn' | 'err';
}

export function buildMultiLegScorePillars(score: MultiLegCompositeScore): MultiLegScorePillarItem[] {
  const weights = score.weights ?? MULTI_LEG_SCORE_WEIGHTS;
  const capWeight = typeof weights.capacity === 'number' ? weights.capacity : MULTI_LEG_SCORE_WEIGHTS.capacity;
  const capScore = typeof score.capacity === 'number' ? score.capacity : 0;
  const defs = [
    ['capacity', '大容量与抗ADL', capWeight, capScore],
    ['utilization', '资金利用率', weights.utilization, score.utilization],
    ['stability', '低波与相关性', weights.stability, score.stability],
    ['yield', '保证金净收益', weights.yield, score.yield],
    ['wear', '低开平磨损', weights.wear, score.wear],
  ] as const;

  return defs.map(([key, label, weight, subScore]) => ({
    key,
    label,
    weightPct: Math.round(weight * 100),
    subScore,
    weightedPoints: Math.round(subScore * weight * 10) / 10,
    meterValue: clampMeterValue(subScore),
    tone: scoreTone(subScore),
  }));
}

/**
 * 生成五维综合评分可读拆解文案（含各维子分、权重、CrossEx 劣势封顶与成本残缺限幅提示）。
 */
export function formatMultiLegScoreBreakdown(
  score: MultiLegCompositeScore,
  costComplete: boolean,
  belowCrossEx = false,
): string {
  const pillars = buildMultiLegScorePillars(score);
  const parts = pillars.map(p => `${p.label}(${p.weightPct}%) ${fmtScore(p.subScore)}`);
  const base = `综合 ${fmtScore(score.total)} = ${parts.join(' + ')}`;
  if (!costComplete) return `${base}（磨损缺项已折价限幅）`;
  if (belowCrossEx) return `${base}（低于 CrossEx 利用率已封顶后置）`;
  return base;
}

/**
 * 生成列表行单行紧凑子分摘要，如 `容 94 · 用 86 · 稳 84 · 益 68 · 磨 72`。
 */
export function formatCompactSubScores(score: MultiLegCompositeScore): string {
  const cap = typeof score.capacity === 'number' ? Math.round(score.capacity) : 0;
  return `容 ${cap} · 用 ${Math.round(score.utilization)} · 稳 ${Math.round(score.stability)} · 益 ${Math.round(score.yield)} · 磨 ${Math.round(score.wear)}`;
}

/**
 * 生成多腿组合的完整可读摘要文案（用于详情标题或复制核对）。
 */
export function formatMultiLegCandidateSummary(row: MultiLegCandidateRow): string {
  const badge = multiLegTopologyBadge(row);
  const roe = row.yield.netRoeAnn !== null ? `净ROE ${fmtAnnPct(row.yield.netRoeAnn)}` : `毛ROE ${fmtAnnPct(row.yield.grossRoeAnn)}`;
  const wear = row.wear.costComplete
    ? `磨损 ${fmtBps(row.wear.totalWearBps, false)} / 回本 ${fmtDays(row.wear.paybackDays)}`
    : `磨损未齐（${formatWearStatusNote(row.wear)}）`;
  const cx = row.utilization.crossExEffectiveLeverage !== null
    ? `（CrossEx ${fmtLeverage(row.utilization.crossExEffectiveLeverage)}）`
    : '';
  return `${badge} [${row.symbols.join(' + ')}] · 单边有效杠杆 ${fmtLeverage(row.utilization.effectiveSingleSideLeverage)}${cx} · 最差减震 ${fmtPctDirect(row.utilization.worstVenueVolReductionPct, false, 1)} · ${roe} · ${wear}`;
}

// ============ 各对腿一键跳转 #/native-spread/... 链接生成（严格复用 fundingArbNativeHref） ============

export function multiLegPairNativeHref(
  pair: Pick<
    MultiLegPairBreakdown,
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
  > | null | undefined,
  hasNativeSpread = true,
): string | null {
  if (!hasNativeSpread || !pair) return null;
  return fundingArbNativeHref(pair);
}

export interface MultiLegPairJumpEntry {
  assetKey: string;
  symbol: string;
  longVenue: FundingArbVenueId;
  shortVenue: FundingArbVenueId;
  href: string | null;
}

export function buildMultiLegNativeLinks(
  pairs: readonly MultiLegPairBreakdown[],
  hasNativeSpread = true,
): { entries: MultiLegPairJumpEntry[]; supportedCount: number; allSupported: boolean } {
  const entries: MultiLegPairJumpEntry[] = pairs.map(p => ({
    assetKey: p.assetKey,
    symbol: p.symbol,
    longVenue: p.longVenue,
    shortVenue: p.shortVenue,
    href: multiLegPairNativeHref(p, hasNativeSpread),
  }));
  const supportedCount = entries.filter(e => e.href !== null).length;
  return {
    entries,
    supportedCount,
    allSupported: pairs.length > 0 && supportedCount === pairs.length,
  };
}

export function isMultiLegViewStale(
  view: Pick<FundingArbMultiLegView, 'capturedAt'> | null | undefined,
  now: number,
  options?: { status?: string; hasError?: boolean; resuming?: boolean },
): boolean {
  if (!view || !view.capturedAt) return true;
  if (options?.status === 'offline' || options?.hasError || options?.resuming) return true;
  return now - view.capturedAt > FUNDING_ARB_MULTI_LEG_STALE_MS
    || view.capturedAt > now + FUNDING_ARB_MULTI_LEG_FUTURE_SKEW_MS;
}

// ============ 展开详情态快照冻结与手动刷新协调（纯函数，防止 8s 自动轮询刷掉/重排正在查看的详情行） ============

export interface MultiLegPinnedState {
  readonly path: string;
  readonly view: FundingArbMultiLegView;
  readonly awaitingManualRefresh: boolean;
  readonly baselineData: FundingArbMultiLegView | null;
  readonly baselineReceivedAt: number | null;
  readonly baselineError: Error | null;
}

export function isMultiLegAutoRefreshPaused(
  pinned: MultiLegPinnedState | null,
  currentPath: string,
): boolean {
  return pinned !== null && pinned.path === currentPath && !pinned.awaitingManualRefresh;
}

export function resolveMultiLegDisplayView(params: {
  pinned: MultiLegPinnedState | null;
  currentPath: string;
  liveData: FundingArbMultiLegView | null;
  liveReceivedAt: number | null;
  lastView: FundingArbMultiLegView | null;
  clearableError: boolean;
}): FundingArbMultiLegView | null {
  const { pinned, currentPath, liveData, liveReceivedAt, lastView, clearableError } = params;
  if (clearableError) return null;
  if (pinned && pinned.path === currentPath) {
    if (
      pinned.awaitingManualRefresh
      && liveData !== null
      && (liveData !== pinned.baselineData || liveReceivedAt !== pinned.baselineReceivedAt)
    ) {
      return liveData;
    }
    return pinned.view;
  }
  return liveData ?? pinned?.view ?? lastView;
}

export function toggleMultiLegExpandedRow(params: {
  id: string;
  expandedIds: ReadonlySet<string>;
  pinned: MultiLegPinnedState | null;
  currentPath: string;
  displayView: FundingArbMultiLegView | null;
  liveData: FundingArbMultiLegView | null;
  liveReceivedAt: number | null;
  liveError: Error | null;
}): { expandedIds: ReadonlySet<string>; pinned: MultiLegPinnedState | null } {
  const {
    id,
    expandedIds,
    pinned,
    currentPath,
    displayView,
    liveData,
    liveReceivedAt,
    liveError,
  } = params;
  if (!displayView) {
    return {
      expandedIds: expandedIds.size === 0 ? expandedIds : new Set(),
      pinned: null,
    };
  }
  const presentIds = new Set(displayView.rows.map(r => r.id));
  const next = new Set<string>();
  for (const existing of expandedIds) {
    if (presentIds.has(existing)) next.add(existing);
  }
  if (next.has(id)) {
    next.delete(id);
  } else if (presentIds.has(id)) {
    next.add(id);
  }
  if (next.size === 0) {
    return { expandedIds: next, pinned: null };
  }
  const belongsToCurrentPath = (pinned !== null && pinned.path === currentPath) || liveData !== null;
  if (!belongsToCurrentPath) {
    return {
      expandedIds: next,
      pinned: pinned && pinned.path !== currentPath ? pinned : null,
    };
  }
  const nextPinned: MultiLegPinnedState = pinned && pinned.path === currentPath
    ? pinned
    : {
        path: currentPath,
        view: displayView,
        awaitingManualRefresh: false,
        baselineData: liveData,
        baselineReceivedAt: liveReceivedAt,
        baselineError: liveError,
      };
  return { expandedIds: next, pinned: nextPinned };
}

export function requestMultiLegManualRefresh(
  pinned: MultiLegPinnedState | null,
  currentPath: string,
  liveData: FundingArbMultiLegView | null,
  liveReceivedAt: number | null,
  liveError: Error | null,
): MultiLegPinnedState | null {
  if (!pinned || pinned.path !== currentPath) return pinned;
  if (pinned.awaitingManualRefresh) return pinned;
  return {
    ...pinned,
    awaitingManualRefresh: true,
    baselineData: liveData,
    baselineReceivedAt: liveReceivedAt,
    baselineError: liveError,
  };
}

export function reconcileMultiLegIncomingSnapshot(params: {
  expandedIds: ReadonlySet<string>;
  pinned: MultiLegPinnedState | null;
  currentPath: string;
  liveData: FundingArbMultiLegView | null;
  liveReceivedAt: number | null;
  liveStatus: string;
  liveError: Error | null;
  clearableError: boolean;
}): { expandedIds: ReadonlySet<string>; pinned: MultiLegPinnedState | null } {
  const {
    expandedIds,
    pinned,
    currentPath,
    liveData,
    liveReceivedAt,
    liveStatus,
    liveError,
    clearableError,
  } = params;

  if (clearableError) {
    return {
      expandedIds: expandedIds.size === 0 ? expandedIds : new Set(),
      pinned: null,
    };
  }

  if (!pinned && expandedIds.size === 0) {
    return { expandedIds, pinned };
  }

  // 展开态且查询路径未变、未发起手动刷新：冻结当前快照，屏蔽在途轮询晚到响应与标签页切回重刷
  if (pinned && pinned.path === currentPath && !pinned.awaitingManualRefresh) {
    return { expandedIds, pinned };
  }

  const adoptLiveSnapshot = (snapshot: FundingArbMultiLegView) => {
    const present = new Set<string>();
    for (const row of snapshot.rows) {
      if (expandedIds.has(row.id)) present.add(row.id);
    }
    if (present.size === 0) {
      return {
        expandedIds: expandedIds.size === 0 ? expandedIds : new Set<string>(),
        pinned: null,
      };
    }
    const sameSet = present.size === expandedIds.size && [...present].every(k => expandedIds.has(k));
    const nextExpanded = sameSet ? expandedIds : present;
    if (
      pinned
      && pinned.path === currentPath
      && pinned.view === snapshot
      && !pinned.awaitingManualRefresh
      && pinned.baselineData === snapshot
      && pinned.baselineReceivedAt === liveReceivedAt
    ) {
      return { expandedIds: nextExpanded, pinned };
    }
    return {
      expandedIds: nextExpanded,
      pinned: {
        path: currentPath,
        view: snapshot,
        awaitingManualRefresh: false,
        baselineData: snapshot,
        baselineReceivedAt: liveReceivedAt,
        baselineError: liveError,
      },
    };
  };

  if (pinned && pinned.path === currentPath && pinned.awaitingManualRefresh) {
    const freshArrived = liveData !== null
      && (liveData !== pinned.baselineData || liveReceivedAt !== pinned.baselineReceivedAt);
    if (freshArrived) {
      return adoptLiveSnapshot(liveData);
    }
    if (liveStatus === 'offline' || (liveStatus === 'error' && liveError !== pinned.baselineError)) {
      return {
        expandedIds,
        pinned: {
          ...pinned,
          awaitingManualRefresh: false,
          baselineError: liveError,
        },
      };
    }
    return { expandedIds, pinned };
  }

  // 查询参数已切换（pinned.path !== currentPath）或存在待对齐展开项：新路径快照到达后原地保留仍存在的展开行，否则解除冻结
  if (liveData !== null) {
    return adoptLiveSnapshot(liveData);
  }

  return { expandedIds, pinned };
}

export {
  DEFAULT_MULTI_LEG_QUERY,
  MULTI_LEG_QUERY_BOUNDS,
  parseMultiLegSearchParams,
};
