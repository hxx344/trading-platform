// 跨所资金费套利监控（fundingArb）HTTP 路由（docs/funding-arb.md 第 7 节、docs/mcp.md）。
// - GET /api/funding-arb/{state,multi-leg,detail,backfill} 允许 public 只读令牌访问（touch: false / noFetch: true，0 外网请求；非 portfolio 隐藏私有自选与自选追踪；backfill 剥离重试写令牌）；
// - /api/funding-arb/alerts*、自选变更与全部写操作仅限已登录网页会话（只读令牌返回 403 read_only）。
import { ContractError, exactKeys } from '../contracts.ts';
import type { ModuleHttp, ModuleJsonReply, ModuleRequest } from '../module-routes.ts';
import {
  readTokenFundingArbBackfillView,
  readTokenFundingArbDetailView,
  readTokenFundingArbMultiLegView,
  readTokenFundingArbStateView,
} from '../read-token.ts';
import type { FundingArbAlertsView } from './alerts.ts';
import type { FundingArbDetailOptions, FundingArbFeed } from './feed.ts';
import {
  parseMultiLegSearchParams,
  type FundingArbMultiLegView,
  type MultiLegQuery,
} from './multi-leg-types.ts';
import type { SaveWatchlistPairInput } from './store.ts';
import {
  DEFAULT_FUNDING_ARB_QUERY,
  FUNDING_ARB_CURATED_QUERY,
  FUNDING_ARB_STRATEGY_DEFAULTS,
  SHORT_REASONS, type BackfillFilter, type BackfillQuery, type BackfillRetry,
  isFundingArbCategory,
  isFundingArbExecMode,
  isFundingArbHours,
  isFundingArbPaybackBasis,
  isFundingArbSortKey,
  isFundingArbStabilityFilter,
  isFundingArbStrategyFilter,
  isFundingArbVarTier,
  isFundingArbVenueId,
  isFundingArbViewMode,
  isFundingArbWindow,
  isSyntheticSpotVenue,
  parseAssetKey,
  round2,
  validateStrategyNumberParam,
  type FundingArbDetailView,
  type FundingArbHours,
  type FundingArbRefreshResult,
  type FundingArbStateQuery,
  type FundingArbStateView,
  type FundingArbStrategyParams,
  type FundingArbVenueId,
} from './types.ts';

export interface FundingArbViews extends Pick<FundingArbFeed, 'fundingIssues' | 'retryFunding'> {
  state(query?: Partial<FundingArbStateQuery>, options?: { touch?: boolean }): FundingArbStateView;
  multiLeg?(query?: Partial<MultiLegQuery>, options?: { touch?: boolean }): FundingArbMultiLegView;
  overviewStatus?(): { storageAvailable: boolean; kpi: { watchlistCount: number } };
  detail(assetKey: string, options?: FundingArbDetailOptions): Promise<FundingArbDetailView>;
  refresh(signal?: AbortSignal): Promise<FundingArbRefreshResult>;
  saveWatchlist(input: SaveWatchlistPairInput): FundingArbStateView;
  deleteWatchlist(id: string): FundingArbStateView;
  alertsView(): FundingArbAlertsView;
  saveAlerts(body: unknown): FundingArbAlertsView;
  testAlert(): Promise<{ ok: true; robot: string; sentAt: number }>;
}

export function fundingArbViews(feed: FundingArbFeed): FundingArbViews {
  return {
    fundingIssues: feed.fundingIssues,
    retryFunding: feed.retryFunding,
    state: (query, opts) => feed.stateView(query, opts),
    multiLeg: (query, opts) => feed.multiLegView(query, opts),
    overviewStatus: () => feed.overviewStatus(),
    detail: (assetKey, opts) => feed.detailView(assetKey, opts),
    refresh: signal => feed.refreshNow(signal),
    saveWatchlist: input => feed.saveWatchlist(input),
    deleteWatchlist: id => feed.deleteWatchlist(id),
    alertsView: () => feed.alertsView(),
    saveAlerts: body => feed.saveAlerts(body),
    testAlert: () => feed.testAlert(),
  };
}

const ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const contractSymbol = (v: unknown): v is string => typeof v === 'string' && v.length > 0
  && v.length <= 160 && !/[\s/?#&]/.test(v);

function parseBackfillQuery(params: URLSearchParams): BackfillQuery {
  const venue = params.get('venue') ?? 'all', filter = params.get('filter') ?? '';
  const symbol = params.get('symbol'), gapPage = params.get('gapPage'), page = params.get('page') ?? '1';
  const filters: BackfillFilter[] = ['failed', 'gaps', 'short', 'limited', 'recheck', ...SHORT_REASONS];
  const validPage = (s: string) => /^[1-9]\d{0,4}$/.test(s) && Number(s) <= 10_000;
  if ([...params.keys()].some(key => !['venue', 'filter', 'symbol', 'gapPage', 'page'].includes(key) || params.getAll(key).length > 1)
    || (venue !== 'all' && !isFundingArbVenueId(venue)) || !filters.includes(filter as BackfillFilter)
    || !validPage(page) || ((symbol !== null || gapPage !== null)
      && (!contractSymbol(symbol) || !gapPage || !validPage(gapPage) || venue === 'all' || filter !== 'gaps' || page !== '1'))) {
    throw new ContractError(400, 'invalid_input', '回补明细范围或页码无效');
  }
  return { venue, filter: filter as BackfillFilter, page: Number(page),
    ...(symbol && gapPage ? { symbol, gapPage: Number(gapPage) } : {}) };
}

function parseRetry(raw: unknown): BackfillRetry {
  const { venue, symbol, token, requestId } = exactKeys(raw, ['venue', 'symbol', 'token', 'requestId']);
  if (!isFundingArbVenueId(venue) || !contractSymbol(symbol)
    || typeof token !== 'string' || !ID_RE.test(token) || typeof requestId !== 'string' || !ID_RE.test(requestId)) {
    throw new ContractError(400, 'invalid_input', '重试合约或请求编号无效');
  }
  return { venue, symbol, token, requestId };
}

function archiveReply(read: () => unknown): ModuleJsonReply {
  try { return { status: 200, body: read() }; }
  catch (error) {
    if (error instanceof ContractError) throw error;
    return { status: 503, body: { code: 'unavailable', message: '归档服务暂不可用，请稍后再试' } };
  }
}

function requireSession(request: ModuleRequest): void {
  if (request.access !== 'session') {
    throw new ContractError(403, 'read_only', '跨所资金费套利接口暂不对只读令牌开放，请通过已登录网页会话访问');
  }
}

function sanitizeError(error: unknown, fallback: string): string {
  const msg = error instanceof Error ? error.message : String(error ?? '');
  const clean = msg.replace(/[\r\n]+/g, ' ').trim();
  return clean ? clean.slice(0, 160) : fallback;
}

function parseOptionalNumberParam(raw: string | null, min: number, max: number, label: string): number | null {
  if (raw === null || raw.trim() === '') return null;
  const n = Number(raw.trim());
  if (!Number.isFinite(n) || n < min || n > max) {
    throw new ContractError(400, 'invalid_input', `${label} 须在 ${min}–${max} 之间`);
  }
  return round2(n);
}

function parseStrategyParams(params: URLSearchParams): FundingArbStrategyParams {
  const readKey = (key: keyof FundingArbStrategyParams): number => {
    const raw = params.get(key);
    if (raw === null || raw.trim() === '') return FUNDING_ARB_STRATEGY_DEFAULTS[key];
    const res = validateStrategyNumberParam(raw, key);
    if (!res.ok) throw new ContractError(400, 'invalid_input', res.error);
    return res.value;
  };
  return {
    perpLeverage: readKey('perpLeverage'),
    spotUsdcBufferPct: readKey('spotUsdcBufferPct'),
    stakedHypeAprPct: readKey('stakedHypeAprPct'),
    adlSplitMinUsd: readKey('adlSplitMinUsd'),
  };
}

function parseEconomics(params: URLSearchParams) {
  const field = (key: 'notional' | 'holdingHours' | 'leverage' | 'bufferPct' | 'slippageBps', lo: number, hi: number) =>
    parseOptionalNumberParam(params.get(key), lo, hi, key) ?? DEFAULT_FUNDING_ARB_QUERY[key];
  const holdingHours = field('holdingHours', 1, 168);
  if (!Number.isInteger(Number(params.get('holdingHours') || holdingHours))) throw new ContractError(400, 'invalid_input', '持有时间须为整数小时');
  return { notional: field('notional', 1, 10_000_000), holdingHours,
    leverage: field('leverage', 1, 20), bufferPct: field('bufferPct', 0, 100), slippageBps: field('slippageBps', 0, 1000) };
}

function parseVenueCsvParam(params: URLSearchParams, key: string): { present: boolean; value: FundingArbVenueId[] | undefined } {
  const all = params.getAll(key);
  if (all.length === 0) return { present: false, value: undefined };
  if (all.length > 1) throw new ContractError(400, 'invalid_input', `${key} 参数不能重复`);
  const trimmed = all[0]!.trim();
  if (trimmed === '') return { present: true, value: [] };
  const parts = trimmed.split(',').map(s => s.trim()).filter(Boolean);
  if (parts.length > 16) throw new ContractError(400, 'invalid_input', `${key} 场所数量超出上限`);
  const seen = new Set<FundingArbVenueId>();
  const out: FundingArbVenueId[] = [];
  for (const part of parts) {
    if (!isFundingArbVenueId(part)) throw new ContractError(400, 'invalid_input', `${key} 含无效场所：${part}`);
    if (!seen.has(part)) {
      seen.add(part);
      out.push(part);
    }
  }
  return { present: true, value: out };
}

function parseOptionalBoolParam(params: URLSearchParams, key: string): { present: boolean; value: boolean | undefined } {
  const all = params.getAll(key);
  if (all.length === 0) return { present: false, value: undefined };
  if (all.length > 1) throw new ContractError(400, 'invalid_input', `${key} 参数不能重复`);
  const raw = all[0]!.trim().toLowerCase();
  if (raw === '') return { present: false, value: undefined };
  if (raw === '1' || raw === 'true') return { present: true, value: true };
  if (raw === '0' || raw === 'false') return { present: true, value: false };
  throw new ContractError(400, 'invalid_input', `${key} 须为 1/0 或 true/false`);
}

function parseOptionalThreshold(params: URLSearchParams, key: string, max: number, integer = false): { present: boolean; value: number | null } {
  const all = params.getAll(key);
  if (all.length === 0) return { present: false, value: null };
  if (all.length > 1) throw new ContractError(400, 'invalid_input', `${key} 参数不能重复`);
  const raw = all[0]!.trim();
  if (raw === '') return { present: true, value: null };
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > max || (integer && !Number.isInteger(n))) {
    throw new ContractError(400, 'invalid_input', `${key} 须为 0–${max} 的${integer ? '整数' : '有限数'}`);
  }
  return { present: true, value: n === 0 ? null : (integer ? n : round2(n)) };
}

const STATE_QUERY_ALLOWED_KEYS = new Set([
  'preset', 'viewMode', 'window', 'execMode', 'varTier', 'paybackBasis', 'category', 'venue',
  'venues', 'excludeVenues', 'minFdvUsd', 'maxRank', 'minVolume24h', 'minOi',
  'allowUnsupportedOiByVolume', 'maxStdAnn', 'excludeFlipped',
  'stability', 'minGap', 'maxPaybackDays', 'search', 'sort', 'page', 'pageSize',
  'notional', 'holdingHours', 'leverage', 'bufferPct', 'slippageBps',
  'strategy', 'perpLeverage', 'spotUsdcBufferPct', 'stakedHypeAprPct', 'adlSplitMinUsd',
]);

function parseStateQuery(params: URLSearchParams): FundingArbStateQuery {
  const seenKeys = new Set<string>();
  for (const key of params.keys()) {
    if (!STATE_QUERY_ALLOWED_KEYS.has(key)) {
      throw new ContractError(400, 'invalid_input', `不支持的查询参数：${key}`);
    }
    if (seenKeys.has(key)) {
      throw new ContractError(400, 'invalid_input', `${key} 参数不能重复`);
    }
    seenKeys.add(key);
  }
  const presetRaw = (params.get('preset') ?? '').trim();
  if (presetRaw !== '' && presetRaw !== 'curated') {
    throw new ContractError(400, 'invalid_input', 'preset 仅支持 curated');
  }
  const base: FundingArbStateQuery = presetRaw === 'curated'
    ? { ...DEFAULT_FUNDING_ARB_QUERY, ...FUNDING_ARB_CURATED_QUERY }
    : DEFAULT_FUNDING_ARB_QUERY;

  const viewMode = params.get('viewMode') ?? base.viewMode;
  if (!isFundingArbViewMode(viewMode)) {
    throw new ContractError(400, 'invalid_input', 'viewMode 仅支持 bestPerAsset 或 allPairs');
  }
  const window = params.get('window') ?? base.window;
  if (!isFundingArbWindow(window)) {
    throw new ContractError(400, 'invalid_input', 'window 仅支持 24h、3d、7d 或 30d');
  }
  const execMode = params.get('execMode') ?? base.execMode;
  if (!isFundingArbExecMode(execMode)) {
    throw new ContractError(400, 'invalid_input', 'execMode 仅支持 taker 或 maker');
  }
  const varTier = params.get('varTier') ?? base.varTier;
  if (!isFundingArbVarTier(varTier)) {
    throw new ContractError(400, 'invalid_input', 'varTier 仅支持 base、1k 或 100k');
  }
  const paybackBasis = params.get('paybackBasis') ?? base.paybackBasis;
  if (!isFundingArbPaybackBasis(paybackBasis)) {
    throw new ContractError(400, 'invalid_input', 'paybackBasis 仅支持 hist 或 current');
  }
  const categoryRaw = params.get('category') ?? base.category;
  if (categoryRaw !== 'all' && !isFundingArbCategory(categoryRaw)) {
    throw new ContractError(400, 'invalid_input', 'category 仅支持 all、crypto 或 equity');
  }
  const venueRaw = params.get('venue') ?? base.venue;
  if (venueRaw !== 'all' && !isFundingArbVenueId(venueRaw)) {
    throw new ContractError(400, 'invalid_input', 'venue 参数无效');
  }
  const strategy = params.get('strategy') ?? FUNDING_ARB_STRATEGY_DEFAULTS.strategy;
  if (!isFundingArbStrategyFilter(strategy)) {
    throw new ContractError(400, 'invalid_input', 'strategy 仅支持 all、dualPositive、varZeroRwa 或 spotPerp');
  }
  const strategyParams = parseStrategyParams(params);
  const stability = params.get('stability') ?? base.stability;
  if (!isFundingArbStabilityFilter(stability)) {
    throw new ContractError(400, 'invalid_input', 'stability 仅支持 all、high、medium_plus 或 sufficient');
  }
  const sort = params.get('sort') ?? base.sort;
  if (!isFundingArbSortKey(sort)) {
    throw new ContractError(400, 'invalid_input', 'sort 参数无效');
  }
  const minGapAnnPct = parseOptionalNumberParam(params.get('minGap'), -500, 1000, 'minGap');
  const maxPaybackDays = parseOptionalNumberParam(params.get('maxPaybackDays'), 0, 365, 'maxPaybackDays');
  const search = (params.get('search') ?? '').trim().slice(0, 40);

  const venuesP = parseVenueCsvParam(params, 'venues');
  const excludeVenuesP = parseVenueCsvParam(params, 'excludeVenues');
  const minFdvP = parseOptionalThreshold(params, 'minFdvUsd', 1e13);
  const maxRankP = parseOptionalThreshold(params, 'maxRank', 10_000, true);
  const minVolP = parseOptionalThreshold(params, 'minVolume24h', 1e12);
  const minOiP = parseOptionalThreshold(params, 'minOi', 1e12);
  const allowOiFbP = parseOptionalBoolParam(params, 'allowUnsupportedOiByVolume');
  const maxStdP = parseOptionalThreshold(params, 'maxStdAnn', 500);
  const excludeFlippedP = parseOptionalBoolParam(params, 'excludeFlipped');

  const venues = venuesP.present ? venuesP.value : base.venues;
  const excludeVenues = excludeVenuesP.present ? excludeVenuesP.value : base.excludeVenues;
  const minFdvUsd = minFdvP.present ? minFdvP.value : base.minFdvUsd;
  const maxRank = maxRankP.present ? maxRankP.value : base.maxRank;
  const minVolume24hUsd = minVolP.present ? minVolP.value : base.minVolume24hUsd;
  const minOiUsd = minOiP.present ? minOiP.value : base.minOiUsd;
  const allowUnsupportedOiByVolume = allowOiFbP.present ? allowOiFbP.value : base.allowUnsupportedOiByVolume;
  const maxStdAnnPct = maxStdP.present ? maxStdP.value : base.maxStdAnnPct;
  const excludeFlipped = excludeFlippedP.present ? excludeFlippedP.value : base.excludeFlipped;

  let page = base.page;
  const pageRaw = params.get('page');
  if (pageRaw !== null && pageRaw.trim() !== '') {
    const n = Number(pageRaw.trim());
    if (!Number.isInteger(n) || n < 1 || n > 10_000) {
      throw new ContractError(400, 'invalid_input', 'page 须为 1–10000 的整数');
    }
    page = n;
  }

  let pageSize = base.pageSize;
  const pageSizeRaw = params.get('pageSize');
  if (pageSizeRaw !== null && pageSizeRaw.trim() !== '') {
    const n = Number(pageSizeRaw.trim());
    if (!Number.isInteger(n) || n < 10 || n > 200) {
      throw new ContractError(400, 'invalid_input', 'pageSize 须为 10–200 的整数');
    }
    pageSize = n;
  }

  return {
    ...parseEconomics(params),
    ...strategyParams,
    strategy,
    viewMode,
    window,
    execMode,
    varTier,
    paybackBasis,
    category: categoryRaw,
    venue: venueRaw,
    ...(venues !== undefined ? { venues } : {}),
    ...(excludeVenues !== undefined ? { excludeVenues } : {}),
    ...(minFdvUsd !== undefined ? { minFdvUsd } : {}),
    ...(maxRank !== undefined ? { maxRank } : {}),
    ...(minVolume24hUsd !== undefined ? { minVolume24hUsd } : {}),
    ...(minOiUsd !== undefined ? { minOiUsd } : {}),
    ...(allowUnsupportedOiByVolume !== undefined ? { allowUnsupportedOiByVolume } : {}),
    ...(maxStdAnnPct !== undefined ? { maxStdAnnPct } : {}),
    ...(excludeFlipped !== undefined ? { excludeFlipped } : {}),
    stability,
    minGapAnnPct,
    maxPaybackDays,
    search,
    sort,
    page,
    pageSize,
  };
}

function parseSaveWatchlistBody(raw: unknown): SaveWatchlistPairInput {
  const body = exactKeys(
    raw,
    ['assetKey', 'longVenue', 'shortVenue'],
    ['id', 'note', 'alertEnabled', 'minGapAnnPct', 'openSpreadTargetBps', 'closeSpreadTargetBps'],
  );
  let id: string | undefined;
  if (body.id !== undefined) {
    if (typeof body.id !== 'string' || !ID_RE.test(body.id.trim())) {
      throw new ContractError(400, 'invalid_input', '自选记录 id 无效');
    }
    id = body.id.trim();
  }
  if (typeof body.assetKey !== 'string' || !parseAssetKey(body.assetKey)) {
    throw new ContractError(400, 'invalid_input', 'assetKey 须为 crypto:<SYMBOL> 或 equity:<SYMBOL>');
  }
  if (!isFundingArbVenueId(body.longVenue) || !isFundingArbVenueId(body.shortVenue)) {
    throw new ContractError(400, 'invalid_input', 'longVenue 或 shortVenue 不是支持的场所');
  }
  if (body.longVenue === body.shortVenue) {
    throw new ContractError(400, 'invalid_input', '做多场所与做空场所不能相同');
  }
  if (isSyntheticSpotVenue(body.shortVenue)) {
    throw new ContractError(400, 'invalid_input', '现货或节点质押合成腿（hl-spot / hl-staked）仅支持作为做多腿');
  }
  let note: string | undefined;
  if (body.note !== undefined) {
    if (typeof body.note !== 'string' || body.note.trim().length > 160) {
      throw new ContractError(400, 'invalid_input', '备注最长 160 字符');
    }
    note = body.note.trim();
  }
  let alertEnabled: boolean | undefined;
  if (body.alertEnabled !== undefined) {
    if (typeof body.alertEnabled !== 'boolean') {
      throw new ContractError(400, 'invalid_input', 'alertEnabled 须为布尔值');
    }
    alertEnabled = body.alertEnabled;
  }
  let minGapAnnPct: number | null | undefined;
  if (body.minGapAnnPct !== undefined) {
    if (body.minGapAnnPct === null) {
      minGapAnnPct = null;
    } else if (typeof body.minGapAnnPct === 'number' && Number.isFinite(body.minGapAnnPct) && body.minGapAnnPct >= 0 && body.minGapAnnPct <= 200) {
      minGapAnnPct = round2(body.minGapAnnPct);
    } else {
      throw new ContractError(400, 'invalid_input', 'minGapAnnPct 须为 0–200 的有限数或 null');
    }
  }
  let openSpreadTargetBps: number | null | undefined;
  if (body.openSpreadTargetBps !== undefined) {
    if (body.openSpreadTargetBps === null) {
      openSpreadTargetBps = null;
    } else if (
      typeof body.openSpreadTargetBps === 'number'
      && Number.isFinite(body.openSpreadTargetBps)
      && body.openSpreadTargetBps >= -500
      && body.openSpreadTargetBps <= 2000
    ) {
      openSpreadTargetBps = round2(body.openSpreadTargetBps);
    } else {
      throw new ContractError(400, 'invalid_input', 'openSpreadTargetBps 须在 -500 至 2000 bp 之间或 null');
    }
  }
  let closeSpreadTargetBps: number | null | undefined;
  if (body.closeSpreadTargetBps !== undefined) {
    if (body.closeSpreadTargetBps === null) {
      closeSpreadTargetBps = null;
    } else if (
      typeof body.closeSpreadTargetBps === 'number'
      && Number.isFinite(body.closeSpreadTargetBps)
      && body.closeSpreadTargetBps >= -500
      && body.closeSpreadTargetBps <= 2000
    ) {
      closeSpreadTargetBps = round2(body.closeSpreadTargetBps);
    } else {
      throw new ContractError(400, 'invalid_input', 'closeSpreadTargetBps 须在 -500 至 2000 bp 之间或 null');
    }
  }

  return {
    ...(id ? { id } : {}),
    assetKey: parseAssetKey(body.assetKey)!.assetKey,
    longVenue: body.longVenue,
    shortVenue: body.shortVenue,
    ...(note !== undefined ? { note } : {}),
    ...(alertEnabled !== undefined ? { alertEnabled } : {}),
    ...(minGapAnnPct !== undefined ? { minGapAnnPct } : {}),
    ...(openSpreadTargetBps !== undefined ? { openSpreadTargetBps } : {}),
    ...(closeSpreadTargetBps !== undefined ? { closeSpreadTargetBps } : {}),
  };
}

function parseDeleteBody(raw: unknown): { id: string } {
  const body = exactKeys(raw, ['id']);
  if (typeof body.id !== 'string' || !ID_RE.test(body.id.trim())) {
    throw new ContractError(400, 'invalid_input', '自选记录 id 无效');
  }
  return { id: body.id.trim() };
}

export function fundingArbHttp(views: FundingArbViews | undefined): ModuleHttp {
  const missing = (): ModuleJsonReply => ({
    status: 404,
    body: { code: 'not_found', message: views ? '不存在' : '本服务未启用跨所资金费套利监控模块' },
  });

  const handleWrite = <T,>(fn: () => T): ModuleJsonReply => {
    try {
      return { status: 200, body: fn() };
    } catch (error) {
      if (error instanceof ContractError) throw error;
      return { status: 503, body: { code: 'storage_unavailable', message: sanitizeError(error, '保存失败') } };
    }
  };

  return {
    key: 'fundingArb',
    enabled: () => views !== undefined,
    routes: [
      {
        method: 'GET',
        path: '/api/funding-arb/backfill',
        handle(request) {
          if (!views) return missing();
          const query = parseBackfillQuery(request.url.searchParams);
          return archiveReply(() => {
            const raw = views.fundingIssues(query);
            return request.access === 'read-token' ? readTokenFundingArbBackfillView(raw) : raw;
          });
        },
      },
      {
        method: 'POST',
        path: '/api/funding-arb/backfill/retry',
        async handle(request) {
          requireSession(request);
          if (!views) return missing();
          const input = parseRetry(await request.readJson());
          if (request.signal.aborted) throw new ContractError(504, 'timeout', '重试请求已取消');
          return archiveReply(() => views.retryFunding(input));
        },
      },
      {
        method: 'GET',
        path: '/api/funding-arb/state',
        handle(request) {
          if (!views) return missing();
          const query = parseStateQuery(request.url.searchParams);
          if (request.access === 'read-token') {
            const view = views.state(query, { touch: false });
            const includePortfolio = Boolean(request.scopes?.includes('portfolio'));
            return { status: 200, body: readTokenFundingArbStateView(view, includePortfolio) };
          }
          return { status: 200, body: views.state(query, { touch: true }) };
        },
      },
      {
        method: 'GET',
        path: '/api/funding-arb/multi-leg',
        handle(request) {
          if (!views?.multiLeg) return missing();
          const parsed = parseMultiLegSearchParams(request.url.searchParams, { rejectUnknownKeys: true });
          if (!parsed.ok) {
            throw new ContractError(400, 'invalid_input', parsed.error);
          }
          if (request.access === 'read-token') {
            const view = views.multiLeg(parsed.value, { touch: false });
            return { status: 200, body: readTokenFundingArbMultiLegView(view) };
          }
          return { status: 200, body: views.multiLeg(parsed.value, { touch: true }) };
        },
      },
      {
        method: 'GET',
        path: '/api/funding-arb/detail',
        timeoutMs: 15_000,
        async handle(request) {
          if (!views) return missing();
          const params = request.url.searchParams;
          const rawKey = (params.get('assetKey') ?? '').trim();
          const parsedKey = parseAssetKey(rawKey);
          if (!parsedKey) {
            return { status: 400, body: { code: 'invalid_input', message: '缺少或无效的 assetKey（格式 crypto:CAP 或 equity:AAPL）' } };
          }
          const rawLong = params.get('longVenue')?.trim() ?? '';
          const rawShort = params.get('shortVenue')?.trim() ?? '';
          let longVenue: FundingArbVenueId | null = null;
          let shortVenue: FundingArbVenueId | null = null;
          if (rawLong) {
            if (!isFundingArbVenueId(rawLong)) return { status: 400, body: { code: 'invalid_input', message: 'longVenue 无效' } };
            longVenue = rawLong;
          }
          if (rawShort) {
            if (!isFundingArbVenueId(rawShort)) return { status: 400, body: { code: 'invalid_input', message: 'shortVenue 无效' } };
            if (isSyntheticSpotVenue(rawShort)) {
              return { status: 400, body: { code: 'invalid_input', message: '现货或节点质押合成腿仅支持作为做多腿' } };
            }
            shortVenue = rawShort;
          }
          if (longVenue && shortVenue && longVenue === shortVenue) {
            return { status: 400, body: { code: 'invalid_input', message: '做多场所与做空场所不能相同' } };
          }
          let hours: FundingArbHours = 72;
          const rawHours = params.get('hours');
          if (rawHours !== null && rawHours.trim() !== '') {
            const parsedH = Number(rawHours.trim());
            if (!isFundingArbHours(parsedH)) {
              return { status: 400, body: { code: 'invalid_input', message: 'hours 仅支持 24、72、168 或 720' } };
            }
            hours = parsedH;
          }
          const execMode = params.get('execMode') ?? 'taker';
          if (!isFundingArbExecMode(execMode)) return { status: 400, body: { code: 'invalid_input', message: 'execMode 无效' } };
          const varTier = params.get('varTier') ?? '1k';
          if (!isFundingArbVarTier(varTier)) return { status: 400, body: { code: 'invalid_input', message: 'varTier 无效' } };
          const paybackBasis = params.get('paybackBasis') ?? 'hist';
          if (!isFundingArbPaybackBasis(paybackBasis)) return { status: 400, body: { code: 'invalid_input', message: 'paybackBasis 无效' } };

          const isToken = request.access === 'read-token';
          const view = await views.detail(parsedKey.assetKey, {
            ...parseEconomics(params),
            ...parseStrategyParams(params),
            longVenue,
            shortVenue,
            hours,
            execMode,
            varTier,
            paybackBasis,
            signal: request.signal,
            touch: !isToken,
            ...(isToken ? { noFetch: true } : {}),
          });
          if (isToken) {
            const includePortfolio = Boolean(request.scopes?.includes('portfolio'));
            return { status: 200, body: readTokenFundingArbDetailView(view, includePortfolio) };
          }
          return { status: 200, body: view };
        },
      },
      {
        method: 'POST',
        path: '/api/funding-arb/refresh',
        timeoutMs: 15_000,
        async handle(request) {
          requireSession(request);
          if (!views) return missing();
          exactKeys(await request.readJson(), []);
          try {
            return { status: 200, body: await views.refresh(request.signal) };
          } catch (error) {
            if (error instanceof ContractError) throw error;
            if (request.signal.aborted) {
              return { status: 504, body: { code: 'timeout', message: '手动刷新超时或已取消' } };
            }
            return { status: 500, body: { code: 'internal', message: sanitizeError(error, '手动刷新失败') } };
          }
        },
      },
      {
        method: 'POST',
        path: '/api/funding-arb/watchlist/save',
        async handle(request) {
          requireSession(request);
          if (!views) return missing();
          const parsed = parseSaveWatchlistBody(await request.readJson());
          return handleWrite(() => views.saveWatchlist(parsed));
        },
      },
      {
        method: 'POST',
        path: '/api/funding-arb/watchlist/delete',
        async handle(request) {
          requireSession(request);
          if (!views) return missing();
          const parsed = parseDeleteBody(await request.readJson());
          return handleWrite(() => views.deleteWatchlist(parsed.id));
        },
      },
      {
        method: 'GET',
        path: '/api/funding-arb/alerts',
        handle(request) {
          requireSession(request);
          if (!views) return missing();
          return { status: 200, body: views.alertsView() };
        },
      },
      {
        method: 'POST',
        path: '/api/funding-arb/alerts/config',
        async handle(request) {
          requireSession(request);
          if (!views) return missing();
          const raw = await request.readJson();
          return handleWrite(() => views.saveAlerts(raw));
        },
      },
      {
        method: 'POST',
        path: '/api/funding-arb/alerts/test',
        timeoutMs: 15_000,
        async handle(request) {
          requireSession(request);
          if (!views) return missing();
          exactKeys(await request.readJson(), []);
          return { status: 200, body: await views.testAlert() };
        },
      },
    ],
    fallbacks: [
      { prefix: '/api/funding-arb/', handle: missing },
    ],
  };
}
