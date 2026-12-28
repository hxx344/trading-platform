// 原生跨所 4/6/8 腿资金费率套利求解器共享类型契约、参数边界与校验模块（docs/funding-arb.md）。
// 零 node:* 依赖：供服务端求解器、HTTP 路由与前端懒加载工作区共享同一套类型与参数规则。
import {
  CURATED_DEFAULTS,
} from '../vendor/perpetual-curated.ts';
import {
  FUNDING_ARB_CURATED_EXCLUDE_VENUES,
  FUNDING_ARB_STEP_MINUTES,
  FUNDING_ARB_RETENTION_DAYS,
  isFundingArbCategory,
  isFundingArbExecMode,
  isFundingArbPaybackBasis,
  isFundingArbVarTier,
  isFundingArbVenueId,
  isFundingArbWindow,
  isSyntheticSpotVenue,
  parseAssetKey,
  round2,
  type FundingArbCategory,
  type FundingArbExecMode,
  type FundingArbFundamentalsStatus,
  type FundingArbHistoryMeta,
  type FundingArbMarketSnapshot,
  type FundingArbMetricBasis,
  type FundingArbPaybackBasis,
  type FundingArbStabilityGrade,
  type FundingArbStabilitySource,
  type FundingArbVarTier,
  type FundingArbVenueHealth,
  type FundingArbVenueId,
  type FundingArbVenueLeg,
  type FundingArbWindow,
  type PairSettledLookup,
  type PairStabilityLookup,
} from './types.ts';

/** 与 store.ts CompactLegSeries 保持一致：bookOffset > 0 时 bookAt = observedAt + bookOffset - 60_001。 */
export const MULTI_LEG_BOOK_TIME_BIAS = 60_001;

export const MULTI_LEG_COUNTS = [4, 6, 8] as const;
export type MultiLegCount = typeof MULTI_LEG_COUNTS[number];
export type MultiLegPairCount = 2 | 3 | 4;

export const MULTI_LEG_COUNT_FILTERS = ['all', 4, 6, 8] as const;
export type MultiLegCountFilter = typeof MULTI_LEG_COUNT_FILTERS[number];

export const MULTI_LEG_TOPOLOGIES = ['dual_venue', 'multi_venue'] as const;
export type MultiLegTopology = typeof MULTI_LEG_TOPOLOGIES[number];

export const MULTI_LEG_TOPOLOGY_FILTERS = ['all', 'dual_venue', 'multi_venue'] as const;
export type MultiLegTopologyFilter = typeof MULTI_LEG_TOPOLOGY_FILTERS[number];

export const MULTI_LEG_SORT_KEYS = [
  'scoreDesc',
  'capacityDesc',
  'utilizationDesc',
  'netRoeDesc',
  'netUsdDesc',
  'paybackAsc',
  'stabilityDesc',
] as const;
export type MultiLegSortKey = typeof MULTI_LEG_SORT_KEYS[number];
export type MultiLegScreen = 'all' | 'positive' | 'qualified';

export function isMultiLegScreen(value: unknown): value is MultiLegScreen {
  return value === 'all' || value === 'positive' || value === 'qualified';
}

export const MULTI_LEG_PAIR_ROLES = ['dual_positive', 'primary_carry', 'margin_shield'] as const;
export type MultiLegPairRole = typeof MULTI_LEG_PAIR_ROLES[number];

export const MULTI_LEG_PAIR_ROLE_LABELS: Readonly<Record<MultiLegPairRole, string>> = Object.freeze({
  dual_positive: '双向收息',
  primary_carry: '主力收息',
  margin_shield: '保证金护盾',
});

export const MULTI_LEG_TOPOLOGY_LABELS: Readonly<Record<MultiLegTopology, string>> = Object.freeze({
  dual_venue: '双所对冲',
  multi_venue: '多所环路',
});

export const MULTI_LEG_SORT_LABELS: Readonly<Record<MultiLegSortKey, string>> = Object.freeze({
  scoreDesc: '综合评分',
  capacityDesc: '大容量 / 低 ADL / 高 FDV',
  utilizationDesc: '资金利用率（对比 CrossEx）',
  netRoeDesc: '保证金净年化（ROE）',
  netUsdDesc: '持有期净收益',
  paybackAsc: '开平磨损 / 回本天数',
  stabilityDesc: '稳定性 / 低费率波动',
});

/** 五维综合评分透明权重（合计 1.0）。 */
export const MULTI_LEG_SCORE_WEIGHTS = Object.freeze({
  capacity: 0.25,
  utilization: 0.25,
  stability: 0.22,
  yield: 0.16,
  wear: 0.12,
});

export interface MultiLegQuery {
  legCount: MultiLegCountFilter;
  topology: MultiLegTopologyFilter;
  category: 'all' | FundingArbCategory;
  venue: 'all' | FundingArbVenueId;
  /** 可选锚定标的（如 BTC、SOL、KORU 或 crypto:BTC / equity:KORU）；空串表示全市场自动扫描。 */
  anchorSymbol: string;
  window: FundingArbWindow;
  /** 目标总投入保证金本金（USD，各参与交易所所需保证金之和 <= capitalUsd）。 */
  capitalUsd: number;
  /** 用户设定的单腿最大杠杆上限（与各交易所/标的原生物理杠杆上限取 min）。 */
  maxLeverage: number;
  /** 单所强平安全距离倍数（维持保证金之上至少覆盖 safetySigma 倍单所 1d 对冲后波动）。 */
  safetySigma: number;
  /** 初始保证金额外缓冲百分比（0–100，如 15 表示 IM * 1.15）。 */
  bufferPct: number;
  /** 最差参与交易所的最低波动减震率百分比（0–80，如 20 表示至少减震 20%）。 */
  minVolReductionPct: number;
  /** 预期持有时长（整数小时，用于摊销开平磨损与计算持有期预期净收益）。 */
  holdingHours: number;
  execMode: FundingArbExecMode;
  varTier: FundingArbVarTier;
  paybackBasis: FundingArbPaybackBasis;
  /** Taker 模式每对额外滑点估算（bp）。 */
  slippageBps: number;
  /** 单腿最低名义金额门槛（USD）。 */
  minLegUsd: number;
  /** 可选黑名单场所（任一腿命中则剪枝）。 */
  excludeVenues?: FundingArbVenueId[];
  /** 可选估值门槛（USD，与 maxRank 同开时对加密货币取 OR）。 */
  minFdvUsd?: number | null;
  /** 可选市值排名门槛（Top N，与 minFdvUsd 同开时对加密货币取 OR）。 */
  maxRank?: number | null;
  /** 可选每腿最低 24h 成交额（USD）。 */
  minLegVolume24hUsd?: number | null;
  /** 可选每腿最低持仓量 OI（USD）。 */
  minLegOiUsd?: number | null;
  /** OI 未披露场所是否允许按 24h 成交额 >= max(minVol, minOi) 兜底核验。 */
  allowUnsupportedOiByVolume?: boolean;
  /** 可选单对最大费差年化标准差（%，缺失或超限剪枝）。 */
  maxPairStdAnnPct?: number | null;
  screen: MultiLegScreen;
  sort: MultiLegSortKey;
  page: number;
  pageSize: number;
}

export const MULTI_LEG_CURATED_QUERY: Readonly<Partial<MultiLegQuery>> = Object.freeze({
  category: 'crypto',
  window: '30d',
  excludeVenues: [...FUNDING_ARB_CURATED_EXCLUDE_VENUES],
  minFdvUsd: CURATED_DEFAULTS.minFdvUsd,
  maxRank: CURATED_DEFAULTS.maxMarketCapRank,
  minLegVolume24hUsd: CURATED_DEFAULTS.minVolume24hUsd,
  minLegOiUsd: CURATED_DEFAULTS.minOiUsd,
  allowUnsupportedOiByVolume: CURATED_DEFAULTS.allowUnsupportedOiByVolume,
  maxPairStdAnnPct: CURATED_DEFAULTS.maxStdAnnPct,
});

export const DEFAULT_MULTI_LEG_QUERY: Readonly<MultiLegQuery> = Object.freeze({
  legCount: 'all',
  topology: 'all',
  category: 'all',
  venue: 'all',
  anchorSymbol: '',
  window: '3d',
  capitalUsd: 10_000,
  maxLeverage: 10,
  safetySigma: 3,
  bufferPct: 15,
  minVolReductionPct: 20,
  holdingHours: 72,
  execMode: 'taker',
  varTier: '1k',
  paybackBasis: 'hist',
  slippageBps: 2,
  minLegUsd: 100,
  screen: 'all',
  sort: 'scoreDesc',
  page: 1,
  pageSize: 25,
});

export const MULTI_LEG_QUERY_BOUNDS = Object.freeze({
  capitalUsd: { min: 100, max: 10_000_000, integer: false, label: '目标本金 (capitalUsd)' },
  maxLeverage: { min: 1, max: 50, integer: false, label: '最大杠杆上限 (maxLeverage)' },
  safetySigma: { min: 1, max: 10, integer: false, label: '安全距离倍数 (safetySigma)' },
  bufferPct: { min: 0, max: 100, integer: false, label: '保证金缓冲比例 (bufferPct)' },
  minVolReductionPct: { min: 0, max: 80, integer: false, label: '最低单所波动减震率 (minVolReductionPct)' },
  holdingHours: { min: 1, max: 720, integer: true, label: '持有时长 (holdingHours)' },
  slippageBps: { min: 0, max: 100, integer: false, label: '额外滑点 (slippageBps)' },
  minLegUsd: { min: 10, max: 1_000_000, integer: false, label: '最小单腿名义额 (minLegUsd)' },
  page: { min: 1, max: 1_000, integer: true, label: '页码 (page)' },
  pageSize: { min: 5, max: 100, integer: true, label: '每页条数 (pageSize)' },
});

export type MultiLegNumericParamKey = keyof typeof MULTI_LEG_QUERY_BOUNDS;

const ANCHOR_SYMBOL_RE = /^(?:(crypto|equity):)?([A-Z0-9._-]{1,32})$/i;

export function isMultiLegCount(value: unknown): value is MultiLegCount {
  return value === 4 || value === 6 || value === 8;
}

export function isMultiLegCountFilter(value: unknown): value is MultiLegCountFilter {
  return value === 'all' || isMultiLegCount(value);
}

export function parseMultiLegCountFilter(raw: unknown): MultiLegCountFilter | null {
  if (raw === 'all' || raw === undefined || raw === null || raw === '') return 'all';
  if (raw === 4 || raw === '4') return 4;
  if (raw === 6 || raw === '6') return 6;
  if (raw === 8 || raw === '8') return 8;
  return null;
}

export function isMultiLegTopology(value: unknown): value is MultiLegTopology {
  return value === 'dual_venue' || value === 'multi_venue';
}

export function isMultiLegTopologyFilter(value: unknown): value is MultiLegTopologyFilter {
  return value === 'all' || isMultiLegTopology(value);
}

export function isMultiLegSortKey(value: unknown): value is MultiLegSortKey {
  return typeof value === 'string' && (MULTI_LEG_SORT_KEYS as readonly string[]).includes(value);
}

/**
 * 规范化可选锚定标的：
 * - 空串返回 `{ raw: '', category: null, symbol: null, assetKey: null }`；
 * - 支持纯代码（如 `btc` -> `BTC`）或带分类前缀（如 `equity:koru` -> `equity:KORU`）；
 * - 非法格式返回 `null`。
 */
export function parseAnchorSymbolInput(raw: string | null | undefined): {
  normalized: string;
  category: FundingArbCategory | null;
  symbol: string | null;
  assetKey: string | null;
} | null {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) {
    return { normalized: '', category: null, symbol: null, assetKey: null };
  }
  if (trimmed.includes(':')) {
    const parsed = parseAssetKey(trimmed);
    if (!parsed) return null;
    return {
      normalized: parsed.assetKey,
      category: parsed.category,
      symbol: parsed.symbol,
      assetKey: parsed.assetKey,
    };
  }
  const m = ANCHOR_SYMBOL_RE.exec(trimmed);
  if (!m || !m[2]) return null;
  const symbol = m[2].toUpperCase();
  return {
    normalized: symbol,
    category: null,
    symbol,
    assetKey: null,
  };
}

export function validateMultiLegNumberParam(
  raw: unknown,
  key: MultiLegNumericParamKey,
): { ok: true; value: number } | { ok: false; error: string } {
  const bound = MULTI_LEG_QUERY_BOUNDS[key];
  const n = typeof raw === 'number'
    ? raw
    : typeof raw === 'string' && raw.trim() !== ''
      ? Number(raw.trim())
      : Number.NaN;
  if (!Number.isFinite(n) || n < bound.min || n > bound.max) {
    return { ok: false, error: `${bound.label} 须在 ${bound.min}–${bound.max} 之间` };
  }
  if (bound.integer && !Number.isInteger(n)) {
    return { ok: false, error: `${bound.label} 须为 ${bound.min}–${bound.max} 的整数` };
  }
  return { ok: true, value: bound.integer ? n : round2(n) };
}

const SUPPORTED_QUERY_KEYS = new Set<string>([
  'preset',
  'legCount',
  'topology',
  'category',
  'venue',
  'excludeVenues',
  'anchorSymbol',
  'window',
  'capitalUsd',
  'maxLeverage',
  'safetySigma',
  'bufferPct',
  'minVolReductionPct',
  'holdingHours',
  'execMode',
  'varTier',
  'paybackBasis',
  'slippageBps',
  'minLegUsd',
  'minFdvUsd',
  'maxRank',
  'minLegVolume24hUsd',
  'minLegOiUsd',
  'allowUnsupportedOiByVolume',
  'maxPairStdAnnPct',
  'screen',
  'sort',
  'page',
  'pageSize',
]);

function parseOptNonNegBound(raw: string | null, max: number, label: string): { ok: true; value: number | null; present: boolean } | { ok: false; error: string } {
  if (raw === null || raw.trim() === '') return { ok: true, value: null, present: raw !== null };
  const n = Number(raw.trim());
  if (!Number.isFinite(n) || n < 0 || n > max) {
    return { ok: false, error: `${label} 须在 0–${max} 之间` };
  }
  return { ok: true, value: n === 0 ? null : round2(n), present: true };
}

function parseOptPosIntBound(raw: string | null, max: number, label: string): { ok: true; value: number | null; present: boolean } | { ok: false; error: string } {
  if (raw === null || raw.trim() === '') return { ok: true, value: null, present: raw !== null };
  const n = Number(raw.trim());
  if (!Number.isInteger(n) || n < 0 || n > max) {
    return { ok: false, error: `${label} 须为 0–${max} 的整数` };
  }
  return { ok: true, value: n === 0 ? null : n, present: true };
}

function parseOptBool(raw: string | null, label: string): { ok: true; value: boolean | undefined } | { ok: false; error: string } {
  if (raw === null || raw.trim() === '') return { ok: true, value: undefined };
  const v = raw.trim().toLowerCase();
  if (v === '1' || v === 'true') return { ok: true, value: true };
  if (v === '0' || v === 'false') return { ok: true, value: false };
  return { ok: false, error: `${label} 须为 1/0 或 true/false` };
}

function parseVenueCsv(raw: string | null, label: string): { ok: true; value: FundingArbVenueId[] | undefined; present: boolean } | { ok: false; error: string } {
  if (raw === null) return { ok: true, value: undefined, present: false };
  const trimmed = raw.trim();
  if (trimmed === '') return { ok: true, value: [], present: true };
  const parts = trimmed.split(',').map(s => s.trim()).filter(Boolean);
  if (parts.length > 16) return { ok: false, error: `${label} 数量超出上限` };
  const seen = new Set<FundingArbVenueId>();
  const list: FundingArbVenueId[] = [];
  for (const part of parts) {
    if (!isFundingArbVenueId(part)) return { ok: false, error: `${label} 含不支持的场所：${part}` };
    if (!seen.has(part)) {
      seen.add(part);
      list.push(part);
    }
  }
  return { ok: true, value: list, present: true };
}

/**
 * 解析并严格校验 `GET /api/funding-arb/multi-leg` 查询参数（前后端通用，零 node:* 依赖）。
 */
export function parseMultiLegSearchParams(
  params: URLSearchParams,
  options?: { rejectUnknownKeys?: boolean },
): { ok: true; value: MultiLegQuery } | { ok: false; error: string } {
  if (options?.rejectUnknownKeys) {
    for (const key of params.keys()) {
      if (!SUPPORTED_QUERY_KEYS.has(key)) {
        return { ok: false, error: `不支持的查询参数：${key}` };
      }
      if (params.getAll(key).length > 1) {
        return { ok: false, error: `查询参数不能重复：${key}` };
      }
    }
  }

  const presetRaw = (params.get('preset') ?? '').trim();
  if (presetRaw !== '' && presetRaw !== 'curated') {
    return { ok: false, error: 'preset 仅支持 curated' };
  }
  const baseQuery: MultiLegQuery = presetRaw === 'curated'
    ? { ...DEFAULT_MULTI_LEG_QUERY, ...MULTI_LEG_CURATED_QUERY }
    : { ...DEFAULT_MULTI_LEG_QUERY };

  const legCountRaw = params.get('legCount');
  const legCount = legCountRaw === null || legCountRaw.trim() === ''
    ? baseQuery.legCount
    : parseMultiLegCountFilter(legCountRaw.trim());
  if (legCount === null) {
    return { ok: false, error: 'legCount 仅支持 all、4、6 或 8' };
  }

  const topologyRaw = (params.get('topology') ?? '').trim();
  const topology = topologyRaw === '' ? baseQuery.topology : topologyRaw;
  if (!isMultiLegTopologyFilter(topology)) {
    return { ok: false, error: 'topology 仅支持 all、dual_venue 或 multi_venue' };
  }

  const categoryRaw = (params.get('category') ?? '').trim();
  const category = categoryRaw === '' ? baseQuery.category : categoryRaw;
  if (category !== 'all' && !isFundingArbCategory(category)) {
    return { ok: false, error: 'category 仅支持 all、crypto 或 equity' };
  }

  const venueRaw = (params.get('venue') ?? '').trim();
  const venue = venueRaw === '' ? baseQuery.venue : venueRaw;
  if (venue !== 'all' && (!isFundingArbVenueId(venue) || isSyntheticSpotVenue(venue))) {
    return { ok: false, error: 'venue 须为 all 或受支持的原生永续场所' };
  }

  const anchorParsed = parseAnchorSymbolInput(params.get('anchorSymbol'));
  if (!anchorParsed) {
    return { ok: false, error: 'anchorSymbol 格式无效，请输入如 BTC、SOL 或 crypto:BTC / equity:KORU' };
  }
  if (anchorParsed.category !== null && category !== 'all' && anchorParsed.category !== category) {
    return { ok: false, error: `anchorSymbol 类别 (${anchorParsed.category}) 与筛选类别 (${category}) 冲突` };
  }

  const windowRaw = (params.get('window') ?? '').trim();
  const window = windowRaw === '' ? baseQuery.window : windowRaw;
  if (!isFundingArbWindow(window)) {
    return { ok: false, error: 'window 仅支持 24h、3d、7d 或 30d' };
  }

  const execModeRaw = (params.get('execMode') ?? '').trim();
  const execMode = execModeRaw === '' ? baseQuery.execMode : execModeRaw;
  if (!isFundingArbExecMode(execMode)) {
    return { ok: false, error: 'execMode 仅支持 taker 或 maker' };
  }

  const varTierRaw = (params.get('varTier') ?? '').trim();
  const varTier = varTierRaw === '' ? baseQuery.varTier : varTierRaw;
  if (!isFundingArbVarTier(varTier)) {
    return { ok: false, error: 'varTier 仅支持 base、1k 或 100k' };
  }

  const paybackBasisRaw = (params.get('paybackBasis') ?? '').trim();
  const paybackBasis = paybackBasisRaw === '' ? baseQuery.paybackBasis : paybackBasisRaw;
  if (!isFundingArbPaybackBasis(paybackBasis)) {
    return { ok: false, error: 'paybackBasis 仅支持 hist 或 current' };
  }

  const screen = params.get('screen')?.trim() || baseQuery.screen;
  if (!isMultiLegScreen(screen)) {
    return { ok: false, error: 'screen 仅支持 all、positive 或 qualified' };
  }
  const sortRaw = (params.get('sort') ?? '').trim();
  const sort = sortRaw === '' ? baseQuery.sort : sortRaw;
  if (!isMultiLegSortKey(sort)) {
    return { ok: false, error: 'sort 参数无效' };
  }

  const readNum = (key: MultiLegNumericParamKey): { ok: true; value: number } | { ok: false; error: string } => {
    const raw = params.get(key);
    if (raw === null || raw.trim() === '') {
      return { ok: true, value: baseQuery[key] };
    }
    return validateMultiLegNumberParam(raw, key);
  };

  const capitalRes = readNum('capitalUsd');
  if (!capitalRes.ok) return capitalRes;
  const maxLevRes = readNum('maxLeverage');
  if (!maxLevRes.ok) return maxLevRes;
  const sigmaRes = readNum('safetySigma');
  if (!sigmaRes.ok) return sigmaRes;
  const bufferRes = readNum('bufferPct');
  if (!bufferRes.ok) return bufferRes;
  const minVolRes = readNum('minVolReductionPct');
  if (!minVolRes.ok) return minVolRes;
  const holdRes = readNum('holdingHours');
  if (!holdRes.ok) return holdRes;
  const slipRes = readNum('slippageBps');
  if (!slipRes.ok) return slipRes;
  const minLegRes = readNum('minLegUsd');
  if (!minLegRes.ok) return minLegRes;
  const pageRes = readNum('page');
  if (!pageRes.ok) return pageRes;
  const pageSizeRes = readNum('pageSize');
  if (!pageSizeRes.ok) return pageSizeRes;

  const excludeVenuesRes = parseVenueCsv(params.get('excludeVenues'), 'excludeVenues');
  if (!excludeVenuesRes.ok) return excludeVenuesRes;
  const minFdvRes = parseOptNonNegBound(params.get('minFdvUsd'), 1e13, 'minFdvUsd');
  if (!minFdvRes.ok) return minFdvRes;
  const maxRankRes = parseOptPosIntBound(params.get('maxRank'), 10_000, 'maxRank');
  if (!maxRankRes.ok) return maxRankRes;
  const minLegVolRes = parseOptNonNegBound(params.get('minLegVolume24hUsd'), 1e12, 'minLegVolume24hUsd');
  if (!minLegVolRes.ok) return minLegVolRes;
  const minLegOiRes = parseOptNonNegBound(params.get('minLegOiUsd'), 1e12, 'minLegOiUsd');
  if (!minLegOiRes.ok) return minLegOiRes;
  const allowOiFbRes = parseOptBool(params.get('allowUnsupportedOiByVolume'), 'allowUnsupportedOiByVolume');
  if (!allowOiFbRes.ok) return allowOiFbRes;
  const maxPairStdRes = parseOptNonNegBound(params.get('maxPairStdAnnPct'), 500, 'maxPairStdAnnPct');
  if (!maxPairStdRes.ok) return maxPairStdRes;

  const excludeVenues = excludeVenuesRes.present ? excludeVenuesRes.value : baseQuery.excludeVenues;
  const minFdvUsd = minFdvRes.present ? minFdvRes.value : baseQuery.minFdvUsd;
  const maxRank = maxRankRes.present ? maxRankRes.value : baseQuery.maxRank;
  const minLegVolume24hUsd = minLegVolRes.present ? minLegVolRes.value : baseQuery.minLegVolume24hUsd;
  const minLegOiUsd = minLegOiRes.present ? minLegOiRes.value : baseQuery.minLegOiUsd;
  const allowUnsupportedOiByVolume = allowOiFbRes.value !== undefined ? allowOiFbRes.value : baseQuery.allowUnsupportedOiByVolume;
  const maxPairStdAnnPct = maxPairStdRes.present ? maxPairStdRes.value : baseQuery.maxPairStdAnnPct;

  return {
    ok: true,
    value: {
      legCount,
      topology,
      category,
      venue,
      anchorSymbol: anchorParsed.normalized,
      window,
      capitalUsd: capitalRes.value,
      maxLeverage: maxLevRes.value,
      safetySigma: sigmaRes.value,
      bufferPct: bufferRes.value,
      minVolReductionPct: minVolRes.value,
      holdingHours: holdRes.value,
      execMode,
      varTier,
      paybackBasis,
      slippageBps: slipRes.value,
      minLegUsd: minLegRes.value,
      ...(excludeVenues !== undefined ? { excludeVenues } : {}),
      ...(minFdvUsd !== undefined ? { minFdvUsd } : {}),
      ...(maxRank !== undefined ? { maxRank } : {}),
      ...(minLegVolume24hUsd !== undefined ? { minLegVolume24hUsd } : {}),
      ...(minLegOiUsd !== undefined ? { minLegOiUsd } : {}),
      ...(allowUnsupportedOiByVolume !== undefined ? { allowUnsupportedOiByVolume } : {}),
      ...(maxPairStdAnnPct !== undefined ? { maxPairStdAnnPct } : {}),
      screen,
      sort,
      page: pageRes.value,
      pageSize: pageSizeRes.value,
    },
  };
}

/** 宽松归一化 Partial<MultiLegQuery>（非法值回退默认，供求解器内部直接消费）。 */
export function normalizeMultiLegQuery(input?: Partial<MultiLegQuery> | null): MultiLegQuery {
  if (!input) return { ...DEFAULT_MULTI_LEG_QUERY };
  const pickNum = (key: MultiLegNumericParamKey): number => {
    const raw = input[key];
    if (raw === undefined || raw === null) return DEFAULT_MULTI_LEG_QUERY[key];
    const res = validateMultiLegNumberParam(raw, key);
    return res.ok ? res.value : DEFAULT_MULTI_LEG_QUERY[key];
  };
  const legCount = parseMultiLegCountFilter(input.legCount) ?? DEFAULT_MULTI_LEG_QUERY.legCount;
  const topology = isMultiLegTopologyFilter(input.topology) ? input.topology : DEFAULT_MULTI_LEG_QUERY.topology;
  const category = input.category === 'all' || isFundingArbCategory(input.category)
    ? input.category
    : DEFAULT_MULTI_LEG_QUERY.category;
  const venue = input.venue === 'all' || (isFundingArbVenueId(input.venue) && !isSyntheticSpotVenue(input.venue))
    ? input.venue
    : DEFAULT_MULTI_LEG_QUERY.venue;
  const anchorParsed = parseAnchorSymbolInput(input.anchorSymbol);
  const anchorSymbol = anchorParsed && (anchorParsed.category === null || category === 'all' || anchorParsed.category === category)
    ? anchorParsed.normalized
    : '';
  const window = isFundingArbWindow(input.window) ? input.window : DEFAULT_MULTI_LEG_QUERY.window;
  const execMode = isFundingArbExecMode(input.execMode) ? input.execMode : DEFAULT_MULTI_LEG_QUERY.execMode;
  const varTier = isFundingArbVarTier(input.varTier) ? input.varTier : DEFAULT_MULTI_LEG_QUERY.varTier;
  const paybackBasis = isFundingArbPaybackBasis(input.paybackBasis) ? input.paybackBasis : DEFAULT_MULTI_LEG_QUERY.paybackBasis;
  const sort = isMultiLegSortKey(input.sort) ? input.sort : DEFAULT_MULTI_LEG_QUERY.sort;

  const normOptNum = (v: unknown, max: number): number | null | undefined => {
    if (v === undefined) return undefined;
    if (v === null) return null;
    if (typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= max) return round2(v);
    return null;
  };
  const normOptRank = (v: unknown): number | null | undefined => {
    if (v === undefined) return undefined;
    if (v === null) return null;
    if (typeof v === 'number' && Number.isInteger(v) && v > 0 && v <= 10_000) return v;
    return null;
  };
  const excludeVenues = Array.isArray(input.excludeVenues)
    ? [...new Set(input.excludeVenues.filter(isFundingArbVenueId))]
    : undefined;
  const minFdvUsd = normOptNum(input.minFdvUsd, 1e13);
  const maxRank = normOptRank(input.maxRank);
  const minLegVolume24hUsd = normOptNum(input.minLegVolume24hUsd, 1e12);
  const minLegOiUsd = normOptNum(input.minLegOiUsd, 1e12);
  const allowUnsupportedOiByVolume = typeof input.allowUnsupportedOiByVolume === 'boolean'
    ? input.allowUnsupportedOiByVolume : undefined;
  const maxPairStdAnnPct = normOptNum(input.maxPairStdAnnPct, 500);

  return {
    legCount,
    topology,
    category,
    venue,
    anchorSymbol,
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
    ...(excludeVenues !== undefined ? { excludeVenues } : {}),
    ...(minFdvUsd !== undefined ? { minFdvUsd } : {}),
    ...(maxRank !== undefined ? { maxRank } : {}),
    ...(minLegVolume24hUsd !== undefined ? { minLegVolume24hUsd } : {}),
    ...(minLegOiUsd !== undefined ? { minLegOiUsd } : {}),
    ...(allowUnsupportedOiByVolume !== undefined ? { allowUnsupportedOiByVolume } : {}),
    ...(maxPairStdAnnPct !== undefined ? { maxPairStdAnnPct } : {}),
    screen: isMultiLegScreen(input.screen) ? input.screen : DEFAULT_MULTI_LEG_QUERY.screen,
    sort,
    page: pickNum('page'),
    pageSize: pickNum('pageSize'),
  };
}

// ============ 零拷贝历史序列与场所杠杆/维持保证金契约 ============

/**
 * 单腿 15m 紧凑历史序列只读接口（与 store.ts 中 CompactLegSeries 结构完全同构，零深拷贝）：
 * - `books !== null && books.bookOffset[i] !== 0` 时具有有效开市盘口：
 *   `mid = books.mid[i]`，`observedAt = at(i) + books.observedOffset[i]`，
 *   `bookAt = observedAt + books.bookOffset[i] - MULTI_LEG_BOOK_TIME_BIAS`；
 * - 休市或盘口无效桶 `books.bookOffset[i] === 0`。
 */
export interface MultiLegSampleSeries {
  readonly length: number;
  readonly identity: string | null;
  at(index: number): number;
  rate(index: number): number;
  lastAt(): number;
  lowerBound(targetAt: number): number;
  upperBound(targetAt: number): number;
  readonly books: {
    readonly mid: Float64Array;
    readonly observedOffset: Uint32Array;
    readonly bookOffset: Uint16Array;
  } | null;
}

export interface MultiLegVenueMarginSpec {
  venue: FundingArbVenueId;
  /** 主流一级加密货币（BTC/ETH/SOL/BNB/XRP）物理最大杠杆。 */
  majorCryptoMaxLeverage: number;
  /** 常规山寨加密货币物理最大杠杆。 */
  altCryptoMaxLeverage: number;
  /** 股票 / ETF 永续物理最大杠杆（不支持股票时为 0）。 */
  equityMaxLeverage: number;
  /** 主流一级加密货币维持保证金率（小数，如 0.01 = 1%）。 */
  majorCryptoMmr: number;
  /** 常规山寨加密货币维持保证金率（小数，如 0.02 = 2%）。 */
  altCryptoMmr: number;
  /** 股票 / ETF 永续维持保证金率（小数，如 0.05 = 5%）。 */
  equityMmr: number;
}

export type MultiLegCrossExMode = 'full' | 'partial' | 'none';
export type MultiLegCrossExSource = 'live_catalog' | 'static_fallback';
export type MultiLegAssetTier = 'bluechip' | 'large' | 'mid' | 'small';
export type MultiLegAdlRiskLevel = 'low' | 'medium' | 'high';

export interface MultiLegAssetMetricsHint {
  marketCapRank?: number | null;
  fdvUsd: number | null;
  marketCapUsd: number | null;
  totalOiUsd: number | null;
  totalVolume24hUsd: number | null;
  venueOiUsd?: Readonly<Record<string, number>> | null;
  venueVolume24hUsd?: Readonly<Record<string, number>> | null;
}

export interface MultiLegLegLiquidityHint {
  openInterestUsd: number | null;
  volume24hUsd: number | null;
}

export interface MultiLegCrossExCatalogItem {
  venue: string;
  base: string;
  quote?: string;
  tag?: string;
  maxLimit: string | null;
  maxMarket: string | null;
  defaultLeverage: string;
  /** 可选显式最大杠杆上限（未提供时按同场所同标的档位杠杆与用户上限取 min）。 */
  maxLeverage?: string | number | null;
  supportCross: boolean;
}

export interface MultiLegSolverOptions {
  now?: number;
  alreadyAged?: boolean;
  /** 零拷贝读取 store.ts 内存单腿 15m 序列（含盘口 mid 与费率）。 */
  getLegSeries?: (assetKey: string, venue: FundingArbVenueId) => MultiLegSampleSeries | null | undefined;
  /** 可选：复用已结算资金费历史（严格按 L230 同源共同窗口核对）。 */
  lookupSettled?: PairSettledLookup;
  /** 可选：复用双腿本地采样稳定度缓存。 */
  lookupStability?: PairStabilityLookup;
  /** 可选：零网络读取内存中的标的估值与全网 OI / 成交额指标（CoinGecko 基本面 + TokenRegime 批量行情）。 */
  lookupAssetMetrics?: (
    assetKey: string,
    symbol: string,
    category: FundingArbCategory,
  ) => MultiLegAssetMetricsHint | null | undefined;
  /** 可选：零网络读取内存中的单腿 OI / 24h 成交额指标。 */
  lookupLegLiquidity?: (leg: FundingArbVenueLeg) => MultiLegLegLiquidityHint | null | undefined;
  /** 可选：零网络传入 CrossEx 内存合约目录快照（未就绪或过期时自动回退静态保守场所规则）。 */
  crossExCatalog?: {
    readonly at: number;
    readonly items: readonly MultiLegCrossExCatalogItem[];
  } | null;
  /** 历史索引元信息（透传至视图返回）。 */
  historyMeta?: FundingArbHistoryMeta;
  storageAvailable?: boolean;
  storageError?: string | null;
  /** 可选场所杠杆与维持保证金率档位覆盖（默认采用内置原生永续档位表）。 */
  venueSpecOverrides?: Readonly<Partial<Record<FundingArbVenueId, Partial<MultiLegVenueMarginSpec>>>>;
}

// ============ 五维评分与组合容量/风险/收益/磨损/稳定度输出结构 ============

export interface MultiLegCompositeScore {
  /** 综合评分（0–100，belowCrossEx 时封顶 54.9，costComplete=false 时封顶 49.9）。 */
  total: number;
  /** 大容量、高 FDV 与低 ADL 风险子分（0–100）。 */
  capacity: number;
  /** 资金利用率与相对 CrossEx 优势子分（0–100）。 */
  utilization: number;
  /** 保证金净收益子分（0–100）。 */
  yield: number;
  /** 低开平磨损与快回本子分（0–100）。 */
  wear: number;
  /** 费差低波动与相关性稳定度子分（0–100）。 */
  stability: number;
  weights: {
    capacity: number;
    utilization: number;
    yield: number;
    wear: number;
    stability: number;
  };
}

export interface MultiLegUtilizationMetrics {
  /** 目标本金预算（USD）。 */
  capitalBudgetUsd: number;
  /** 全部参与交易所对冲后总所需保证金 ∑_e Req_e（USD）。 */
  requiredMarginUsd: number;
  /** 同等名义下未对冲独立双腿基线总所需保证金（USD）。 */
  baselineMarginUsd: number;
  /** 较未对冲双腿基线节约的保证金金额（USD）。 */
  marginSavedUsd: number;
  /** 较未对冲双腿基线保证金节约比例（%，0–100）。 */
  marginSavedPct: number;
  /** 组合总单边对冲名义金额 ∑_k N_k（USD）。 */
  singleSideNotionalUsd: number;
  /** 组合总双边持仓名义金额 2 * ∑_k N_k（USD）。 */
  grossNotionalUsd: number;
  /** 单边有效杠杆 = singleSideNotionalUsd / requiredMarginUsd。 */
  effectiveSingleSideLeverage: number;
  /** 双边总名义有效杠杆 = grossNotionalUsd / requiredMarginUsd（= 2 * effectiveSingleSideLeverage）。 */
  effectiveGrossLeverage: number;
  /** 最差参与交易所的单所 1d 波动减震率（%，0–100）。 */
  worstVenueVolReductionPct: number;
  /** 各参与交易所平均 1d 波动减震率（%，0–100）。 */
  avgVenueVolReductionPct: number;
  /** 各参与交易所最低强平安全距离（σ 倍数）。 */
  minVenueSafetySigma: number;
  /** 最重压力交易所的 3σ 极端日波动占该所分配保证金比例（%）。 */
  maxVenueStress3SigmaPct: number;
  /** CrossEx 覆盖模式：full=全部标的可在 CrossEx 对冲，partial=部分可建，none=均不可在 CrossEx 对冲。 */
  crossExMode: MultiLegCrossExMode;
  /** 组合单边名义中可在 CrossEx 建立同标的跨所对冲的百分比（%，0–100）。 */
  crossExCoveragePct: number;
  /** 同杠杆上限/缓冲/安全距离参数下的 CrossEx 单边有效杠杆基准（crossExMode='none' 时为 null）。 */
  crossExEffectiveLeverage: number | null;
  /** 原生单边有效杠杆 ÷ CrossEx 有效杠杆比值（>= 1 表示利用率不逊于或优于 CrossEx；不可对冲时为 null）。 */
  vsCrossExRatio: number | null;
  /** 含 L210 防抖滞回后判定资金利用率显著低于 CrossEx 同口径基准（命中时总分封顶 54.9 并后置）。 */
  belowCrossEx: boolean;
  /** CrossEx 基准目录来源：live_catalog=实时内存目录，static_fallback=静态保守场所规则。 */
  crossExSource: MultiLegCrossExSource;
}

export interface MultiLegYieldMetrics {
  /** 实际生效的费差测算口径（settled / hist / current，全组合同源）。 */
  basisUsed: FundingArbMetricBasis;
  /** 按单边名义加权的实时毛费差年化（小数，0.25 = 25%）。 */
  grossCurrentAnn: number;
  /** 按单边名义加权的历史均值毛费差年化（小数；历史不足时为 null）。 */
  grossHistoryAnn: number | null;
  /** 保守毛费差年化 = min(grossCurrentAnn, grossHistoryAnn)（无历史时取 grossCurrentAnn）。 */
  grossConservativeAnn: number;
  /** 当前 basisUsed 口径下的生效单边毛费差年化（小数）。 */
  effectiveGrossAnn: number;
  /** 保证金毛年化收益率 = singleSideNotionalUsd * effectiveGrossAnn / requiredMarginUsd（小数）。 */
  grossRoeAnn: number;
  /** 保证金净年化收益率（扣除 holdingHours 摊销全部往返磨损后 ÷ requiredMarginUsd，小数；缺成本时为 null）。 */
  netRoeAnn: number | null;
  holdingHours: number;
  /** 持有期内预期毛资金费收入（USD）。 */
  grossFundingUsd: number;
  /** 持有期内扣除全部腿开平磨损后的预期净收益（USD；缺成本时为 null）。 */
  expectedNetUsd: number | null;
  /** 实时、同窗历史两种组合费差取低值，扣一次往返成本。缺历史或成本时未知。 */
  conservativeNetUsd: number | null;
  /** 持有期净本金回报率 = expectedNetUsd / requiredMarginUsd * 100（%；缺成本时为 null）。 */
  holdingReturnPct: number | null;
}

export interface MultiLegWearMetrics {
  execMode: FundingArbExecMode;
  varTier: FundingArbVarTier;
  slippageBps: number;
  /** 全部 4/6/8 腿是否均具备有效新鲜点差与手续费率（任一腿缺失严格置 false）。 */
  costComplete: boolean;
  /** 缺项具体说明（如某场所缺实时盘口点差或费率）；costComplete=true 时为 null。 */
  missingCostNote: string | null;
  /** 单边名义加权往返盘口点差成本（bp；缺成本时为 null）。 */
  totalSpreadBps: number | null;
  /** 单边名义加权往返手续费成本（bp；缺成本时为 null）。 */
  totalFeeBps: number | null;
  /** 单边名义加权额外滑点成本（bp；缺成本时为 null）。 */
  totalSlippageBps: number | null;
  /** 全部腿合计往返总磨损（bp，基于 singleSideNotionalUsd；缺成本时严格为 null，绝不当 0）。 */
  totalWearBps: number | null;
  /** 全部腿合计往返总磨损金额（USD；缺成本时严格为 null）。 */
  totalWearUsd: number | null;
  /** 按生效毛费差覆盖总往返磨损的回本天数（天；缺成本或生效毛费差 <= 0 时为 null）。 */
  paybackDays: number | null;
  /** 回本小时数（= 24 * paybackDays；缺成本或生效毛费差 <= 0 时为 null）。 */
  paybackHours: number | null;
}

export interface MultiLegStabilityMetrics {
  window: FundingArbWindow;
  /** 组合历史资金费来源（遵循 L230 全腿同源原则；历史不足时为 null）。 */
  source: FundingArbStabilitySource | null;
  grade: FundingArbStabilityGrade;
  sufficient: boolean;
  /** 全组合共同覆盖的资金费时间桶样本数。 */
  samples: number;
  spanHours: number;
  /** 共同时间桶上加权组合净费差均值（小数）。 */
  meanNetAnn: number | null;
  /** 共同时间桶上加权组合净费差标准差（小数）。 */
  stdNetAnn: number | null;
  /** 共同时间桶上加权组合净费差四分位距 P75 - P25（小数；样本不足时为 null）。 */
  iqrNetAnn: number | null;
  /** 共同时间桶上加权组合净费差第 10 百分位下分位保护值（小数；样本不足时为 null）。 */
  p10NetAnn: number | null;
  /** 各组成跨所对在共同时间桶上的最大单对净费差标准差（小数；样本不足时为 null）。 */
  maxPairStdAnn: number | null;
  /** 组合费差均值/标准差比（meanNetAnn / stdNetAnn）。 */
  sharpeRatio: number | null;
  /** 组合净费差与主导方向同向占比（%，0–100）。 */
  sameDirPct: number | null;
  /** 死区外净费差翻号次数。 */
  flips: number;
  /** 当前实时组合净费差是否相对历史主导方向发生反转。 */
  directionFlipped: boolean;
  /** 各参与交易所内部多空对冲标的之间的最低皮尔逊相关系数（[-1, 1]）。 */
  minIntraVenueCorr: number;
  /** 各参与交易所内部多空对冲标的之间的平均皮尔逊相关系数（[-1, 1]）。 */
  avgIntraVenueCorr: number;
  /** 计算本组合半正定日收益协方差矩阵所使用的全标的共同有效 15m 收益样本数。 */
  returnSamples: number;
}

export interface MultiLegVenuePositionItem {
  assetKey: string;
  symbol: string;
  contractSymbol: string;
  quoteCurrency: string;
  side: 'long' | 'short';
  notionalUsd: number;
  /** 占组合总单边名义比例（%，0–100）。 */
  pairWeightPct: number;
  /** 该腿原始资金费年化（小数，正值=多付空）。 */
  annualized: number;
  /** 该腿对组合收息贡献年化（多腿为 -annualized，空腿为 +annualized）。 */
  carryContributionAnn: number;
  /** 该标的年化/日化参数中的 1 日对数收益波动率（小数，如 0.045 = 4.5%/日）。 */
  dailyVol: number;
  /** 生效最大杠杆 min(userMaxLeverage, venueAssetMaxLeverage)。 */
  effectiveMaxLeverage: number;
  /** 生效维持保证金率（小数）。 */
  mmr: number;
}

export interface MultiLegVenueRiskBreakdown {
  venue: FundingArbVenueId;
  venueName: string;
  longLegs: MultiLegVenuePositionItem[];
  shortLegs: MultiLegVenuePositionItem[];
  longGrossUsd: number;
  shortGrossUsd: number;
  /** 该所内部多空净美元敞口（longGrossUsd - shortGrossUsd）。 */
  netExposureUsd: number;
  /** 该所内部总持仓名义额（longGrossUsd + shortGrossUsd）。 */
  grossNotionalUsd: number;
  /** 未对冲单腿 1 日波动金额线性之和 σ_{e,raw} = ∑ |x_{e,l}| σ_l（USD）。 */
  rawDailyVolUsd: number;
  /** 所内多空相关性对冲后 1 日组合波动金额 σ_e = √(x_e^T Σ x_e)（USD）。 */
  hedgedDailyVolUsd: number;
  /** 该所波动减震率 = (1 - σ_e / σ_{e,raw}) * 100（%）。 */
  volReductionPct: number;
  maintenanceMarginUsd: number;
  initialMarginUsd: number;
  /** 该所对冲后所需保证金 Req_e（USD）。 */
  requiredMarginUsd: number;
  /** 该所同等持仓未对冲基线所需保证金（USD）。 */
  baselineMarginUsd: number;
  /** 建议向该交易所分配的保证金金额（USD）。 */
  recommendedMarginUsd: number;
  /** 占总建议保证金的百分比（%，0–100）。 */
  marginSharePct: number;
  /** 该所双边持仓名义 / 所需保证金有效杠杆。 */
  venueEffectiveLeverage: number;
  /** 强平安全距离倍数 = (requiredMarginUsd - maintenanceMarginUsd) / hedgedDailyVolUsd。 */
  safetySigmaMultiple: number;
  /** 3σ 极端单日波动金额 = 3 * hedgedDailyVolUsd（USD）。 */
  stress3SigmaUsd: number;
  /** 3σ 极端单日波动占该所所需保证金比例（%）。 */
  stress3SigmaPctOfMargin: number;
  /** 该所内部多腿与空腿标的之间的最低相关系数。 */
  minIntraVenueCorr: number;
}

/**
 * 逐标的跨所对拆解（字段兼容 web/src/funding-arb/funding-arb-form.ts 的 NativeJumpInput，可直接生成 #/native-spread 链接）。
 */
export interface MultiLegPairBreakdown {
  assetKey: string;
  symbol: string;
  category: FundingArbCategory;
  isAnchor: boolean;
  role: MultiLegPairRole;
  roleLabel: string;
  longVenue: FundingArbVenueId;
  longVenueName: string;
  shortVenue: FundingArbVenueId;
  shortVenueName: string;
  longSymbol: string;
  shortSymbol: string;
  longQuoteCurrency: string;
  shortQuoteCurrency: string;
  longScaled: boolean;
  shortScaled: boolean;
  /** 该标的跨所对冲单边名义金额 N_k（USD，多腿 +N_k / 空腿 -N_k，全局净敞口严格为 0）。 */
  notionalUsd: number;
  /** 占组合总单边名义百分比 w_k * 100（%，∑ weightSharePct = 100）。 */
  weightSharePct: number;
  longAnn: number;
  shortAnn: number;
  /** 当前实时单对净费差年化 = shortAnn - longAnn（小数）。 */
  netAnn: number;
  /** 同源历史单对净费差均值年化（小数；无历史时为 null）。 */
  historyMeanAnn: number | null;
  historySource: FundingArbStabilitySource | null;
  /** 当前生效口径下的单对费差年化（小数）。 */
  effectiveAnn: number;
  openSpreadBps: number | null;
  closeSpreadBps: number | null;
  longSpreadBps: number | null;
  shortSpreadBps: number | null;
  longFeeBps: number | null;
  shortFeeBps: number | null;
  /** 该对往返总磨损（bp，含点差 + 双边手续费 + Taker 滑点；缺成本时为 null）。 */
  wearBps: number | null;
  /** 该对往返总磨损金额（USD；缺成本时为 null）。 */
  wearUsd: number | null;
  costComplete: boolean;
  missingCostNote: string | null;
  /** 该标的 1 日对数收益波动率（小数）。 */
  dailyVol: number;
  /** 市值排名（CoinGecko Top N；缺失时为 null）。 */
  marketCapRank?: number | null;
  /** 完全稀释估值 FDV（USD；缺失真实外部估值时为 null）。 */
  fdvUsd: number | null;
  /** 流通市值（USD；缺失真实外部估值时为 null）。 */
  marketCapUsd: number | null;
  /** 全网聚合永续未平仓量 OI（USD；缺失时为 null）。 */
  totalOiUsd: number | null;
  /** 该对多空两腿最低单腿 OI（USD；任一腿未知且无可用读数时为 null）。 */
  minLegOiUsd: number | null;
  /** 该对多空两腿最低单腿 24h 成交额（USD；缺失时为 null）。 */
  minLegVolume24hUsd: number | null;
  /** 该对在组合共同时间桶上的净费差标准差（小数；无足够共同样本时为 null）。 */
  pairStdAnn: number | null;
  /** 该标的是否可在 CrossEx（>=2 家可交易场所）建立同标的跨所对冲。 */
  crossExAvailable: boolean;
  /** 该标的对在同参数下的 CrossEx 单边有效杠杆基准（不可建时为 null）。 */
  crossExEffectiveLeverage: number | null;
  /** CrossEx 对标的两腿是否均支持全仓互抵（supportCross）。 */
  crossExSupportCross: boolean;
}

export interface MultiLegQualityMetrics {
  /** 组合木桶短板资产层级（bluechip > large > mid > small）。 */
  assetTier: MultiLegAssetTier;
  /** 是否全部组成标的均为头部蓝筹大容量标的（如 BTC + ETH）。 */
  isBlueChip: boolean;
  /** 各组成标的最靠后的市值排名（越大越靠后；任一缺失时为 null）。 */
  maxMarketCapRank?: number | null;
  /** 组合是否包含 OI 未披露场所按 24h 成交额兜底核验的腿。 */
  oiFallbackUsed?: boolean;
  /** 各组成标的最低真实估值 FDV（USD；任一标的缺失外部估值时诚实置 null）。 */
  minFdvUsd: number | null;
  /** 按单边名义权重加权的几何均值真实估值 FDV（USD；全部缺失外部估值时为 null）。 */
  weightedFdvUsd: number | null;
  /** 全部组成标的是否均具备真实外部估值读数。 */
  fdvComplete: boolean;
  /** 已采集单腿中的最低单腿 OI（USD；无单腿 OI 读数时为 null）。 */
  bottleneckOiUsd: number | null;
  /** 各组成标的最低全网聚合 OI（USD；缺失时为 null）。 */
  minAssetTotalOiUsd: number | null;
  /** 已采集单腿中的最低 24h 成交额（USD；无单腿成交额读数时为 null）。 */
  bottleneckVolume24hUsd: number | null;
  /** 全部 4/6/8 腿是否均已具备单腿 OI 或成交额读数。 */
  liquidityComplete: boolean;
  /** 单腿建议名义额占对应 OI 的最大比例（%；无 OI 读数时为 null）。 */
  maxNotionalToOiPct: number | null;
  /** 全部腿中的最大单腿实时买卖点差（bp；缺盘口时为 null）。 */
  maxLegSpreadBps: number | null;
  /** 全部腿中的最大单腿资金费年化绝对值 max |ann|（小数，衡量单边拥挤与 ADL 暴露）。 */
  maxAbsLegAnn: number;
  /** 抗 ADL 综合安全分（0–100，越高越不易触发自动减仓）。 */
  antiAdlScore: number;
  /** ADL 风险等级：low（>=72）、medium（45–71.9）、high（<45）。 */
  adlRiskLevel: MultiLegAdlRiskLevel;
}

export interface MultiLegCandidateRow {
  id: string;
  legCount: MultiLegCount;
  pairCount: MultiLegPairCount;
  venueCount: number;
  topology: MultiLegTopology;
  /** 拓扑可读徽章文案，如 "4腿·双所对冲"、"6腿·3所环路"、"8腿·双所对冲"、"8腿·4所环路"。 */
  topologyLabel: string;
  category: FundingArbCategory;
  venues: FundingArbVenueId[];
  symbols: string[];
  hasAnchor: boolean;
  costComplete: boolean;
  score: MultiLegCompositeScore;
  quality: MultiLegQualityMetrics;
  utilization: MultiLegUtilizationMetrics;
  yield: MultiLegYieldMetrics;
  wear: MultiLegWearMetrics;
  stability: MultiLegStabilityMetrics;
  venueBreakdown: MultiLegVenueRiskBreakdown[];
  pairs: MultiLegPairBreakdown[];
  notes: string[];
}

/** 排序、筛选和页面共用同一判定。只针对测算结果，未覆盖的 CrossEx 基准不作比较。 */
export function multiLegWatchReason(row: MultiLegCandidateRow): string | null {
  if (!row.costComplete) return '成本缺失';
  if (!multiLegPositive(row)) return '持有期净额非正';
  if (row.stability.directionFlipped) return '费差已反转';
  if (row.yield.conservativeNetUsd == null) return '缺同窗历史';
  if (row.yield.conservativeNetUsd <= 0) return '保守净额非正';
  if (row.quality.adlRiskLevel === 'high') return 'ADL 风险高';
  if (!row.stability.sufficient) return '稳定度样本不足';
  if (row.stability.grade !== 'high' && row.stability.grade !== 'medium') return '稳定度低';
  if (row.utilization.belowCrossEx) return '资金利用率低于 CrossEx';
  return null;
}

export function multiLegPositive(row: MultiLegCandidateRow): boolean {
  return row.costComplete && (row.yield.expectedNetUsd ?? 0) > 0;
}

export interface MultiLegKpiSummary {
  /** 计数覆盖筛选及分页前的全部候选，极值只统计达标组合。 */
  totalCandidates: number;
  positiveCount: number;
  qualifiedCount: number;
  bestConservativeNetUsd: number | null;
  bestConservativeLabel: string | null;
  count4Leg: number;
  count6Leg: number;
  count8Leg: number;
  bestNetRoeAnn: number | null;
  bestNetRoeLabel: string | null;
  bestVolReductionPct: number | null;
  bestEffectiveLeverage: number | null;
  bestUtilizationLabel: string | null;
  fastestPaybackDays: number | null;
  fastestPaybackLabel: string | null;
}

export interface MultiLegSolverDiagnostics {
  eligibleAssets: number;
  returnReadyAssets: number;
  commonReturnSamplesCrypto: number;
  commonReturnSamplesEquity: number;
  evaluatedTopologies: number;
  budgetLimited: boolean;
  prunedByCorrelation: number;
  prunedByVolReduction: number;
  degradedReason: string | null;
}

export interface FundingArbMultiLegView {
  generatedAt: number;
  capturedAt: number | null;
  solveElapsedMs: number;
  monitorSource: 'monitor' | 'public_rest' | 'idle';
  varSource: 'var_directory' | 'var_screener' | 'none';
  venues: FundingArbVenueHealth[];
  historyMeta: FundingArbHistoryMeta;
  fundamentalsStatus?: FundingArbFundamentalsStatus;
  query: MultiLegQuery;
  kpi: MultiLegKpiSummary;
  totalFiltered: number;
  totalPages: number;
  rows: MultiLegCandidateRow[];
  diagnostics: MultiLegSolverDiagnostics;
  storageAvailable: boolean;
  storageError: string | null;
}

export const EMPTY_MULTI_LEG_HISTORY_META: Readonly<FundingArbHistoryMeta> = Object.freeze({
  persisted: false,
  hydrating: false,
  stepMinutes: FUNDING_ARB_STEP_MINUTES,
  retentionDays: FUNDING_ARB_RETENTION_DAYS,
  oldestBucketAt: null,
  latestBucketAt: null,
  legSeriesCount: 0,
  error: null,
});

/** 同一组求解参数共享一轮候选。筛选、排序和分页只在生成视图时生效。 */
export type MultiLegSolveQuery = Omit<MultiLegQuery, 'screen' | 'sort' | 'page' | 'pageSize'>;
export type MultiLegCandidateSet = Omit<FundingArbMultiLegView, 'query' | 'totalFiltered' | 'totalPages'>;

export type MultiLegSolverFn = (
  snapshot: FundingArbMarketSnapshot,
  query: MultiLegSolveQuery,
  options?: MultiLegSolverOptions,
) => MultiLegCandidateSet;
