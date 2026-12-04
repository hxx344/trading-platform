import { ContractError, exactKeys } from '../contracts.ts';
import {
  validFundingHours,
  validFundingSymbol,
  validFundingVenue,
  validFundingWindow,
  validWatchSymbols,
  type VarFundingStatsQuery,
  type VarViewQuery,
} from '../market/observer-protocol.ts';
import type { FlashView, MovesView } from '../news/feed.ts';
import { readTokenNewsView } from '../read-token.ts';
import {
  API_DEFAULT_VAR_SCREENER_FILTERS,
  VAR_SCREENER_BASES,
  VAR_SCREENER_CATEGORIES,
  VAR_SCREENER_CONTRACT_TYPES,
  VAR_SCREENER_EXEC_MODES,
  VAR_SCREENER_PAYBACK_BASES,
  VAR_SCREENER_SORT_MODES,
  VAR_SCREENER_SPREAD_TIERS,
  VAR_SCREENER_STABILITY_FILTERS,
  type ExternalExecMode,
  type MetricBasis,
  type PaybackBasis,
  type SortMode,
  type SpreadTier,
  type StabilityFilter,
  type VarScreenerFilters,
} from '../var-screener/analytics.ts';
import type { VarListingDetail } from '../var-screener/feed.ts';
import {
  normalizeSymbol,
  type AssetCategory,
  type ContractType,
  type FundingHistoryHours,
  type VarScreenerFundingStatsView,
  type VarScreenerHistoryView,
  type VarScreenerView,
} from '../var-screener/model.ts';
import {
  buildVarScreenerScreenView,
  filterFundingStatsView,
  filterVarScreenerView,
  type FundingStatsGradeFilter,
} from '../var-screener/view.ts';
import type { ModuleHttp, ModuleRequest } from './module-routes.ts';
import { ObserverUnsupportedError } from './observer-bridge.ts';

const VALID_GRADES = new Set<string>(['high', 'medium', 'medium_plus', 'low', 'insufficient']);

function parseBoolParam(params: URLSearchParams, name: string, fallback: boolean): boolean {
  const raw = params.get(name);
  if (raw === null) return fallback;
  if (raw === '0') return false;
  if (raw === '1') return true;
  throw new ContractError(400, 'invalid_query', `${name} 须为 0 或 1`);
}

function parseIntParam(params: URLSearchParams, name: string, min: number, max: number): number | undefined {
  const raw = params.get(name);
  if (raw === null) return undefined;
  if (!/^\d{1,7}$/.test(raw)) throw new ContractError(400, 'invalid_query', `${name} 须为 ${min}–${max} 的整数`);
  const n = Number(raw);
  if (n < min || n > max) throw new ContractError(400, 'invalid_query', `${name} 须为 ${min}–${max} 的整数`);
  return n;
}

function parseFloatParam(params: URLSearchParams, name: string, min: number, max: number): number | null {
  const raw = params.get(name);
  if (raw === null) return null;
  if (!/^\d+(?:\.\d+)?$/.test(raw)) throw new ContractError(400, 'invalid_query', `${name} 须为 ${min}–${max} 的数值`);
  const n = Number(raw);
  if (!Number.isFinite(n) || n < min || n > max) throw new ContractError(400, 'invalid_query', `${name} 须为 ${min}–${max} 的数值`);
  return n;
}

function parseEnumParam<T extends string>(params: URLSearchParams, name: string, allowed: readonly T[], fallback: T): T {
  const raw = params.get(name);
  if (raw === null) return fallback;
  if (!(allowed as readonly string[]).includes(raw)) {
    throw new ContractError(400, 'invalid_query', `${name} 须为 ${allowed.join('、')} 之一`);
  }
  return raw as T;
}

export type ObserverRequest = Pick<ModuleRequest, 'signal' | 'guardReply'>;
type ViewResult<T> = T | null | Promise<T | null>;
export interface NewsViews {
  flash(request?: ObserverRequest): ViewResult<FlashView>;
  moves(request?: ObserverRequest): ViewResult<MovesView>;
}
export interface VarWatchView { watching: string[]; limit: number }
export interface VarScreenerViews {
  view(options?: Partial<VarViewQuery>, request?: ObserverRequest): ViewResult<VarScreenerView>;
  setWatch(symbols: readonly string[], request?: ObserverRequest): ViewResult<VarWatchView>;
  fundingStats?(query: VarFundingStatsQuery, request?: ObserverRequest): ViewResult<VarScreenerFundingStatsView>;
  fundingHistory?(symbol: string, venue: string, hours: FundingHistoryHours, request?: ObserverRequest): ViewResult<VarScreenerHistoryView>;
  listingDetail?(base: string): VarListingDetail | null;
}

export function newsHttp(views: () => NewsViews | undefined): ModuleHttp {
  return {
    key: 'news',
    enabled: () => views() !== undefined,
    routes: (['/api/news', '/api/news/moves'] as const).map(path => ({
      method: 'GET',
      path,
      async handle(request) {
        const current = views();
        if (!current) throw new ContractError(404, 'not_found', '本服务没有开启 EQN 快讯');
        const view = await (path === '/api/news' ? current.flash(request) : current.moves(request));
        if (!view) throw new ContractError(503, 'not_ready', 'EQN 快讯正在启动');
        return { status: 200, body: request.access === 'read-token' ? readTokenNewsView(view) : view };
      },
    })),
  };
}

export function varScreenerHttp(views: () => VarScreenerViews | undefined): ModuleHttp {
  const available = (): VarScreenerViews => {
    const view = views();
    if (!view) throw new ContractError(404, 'not_found', '本服务没有开启 Var 标的筛选');
    return view;
  };
  const ready = <T>(view: T | null): T => {
    if (view === null) throw new ContractError(503, 'not_ready', 'Var 标的筛选正在启动');
    return view;
  };
  return {
    key: 'varScreener',
    enabled: () => views() !== undefined,
    routes: [
      {
        method: 'GET',
        path: '/api/var-screener',
        async handle(request) {
          const view = available();
          const params = request.url.searchParams;
          const onlyOpen = parseBoolParam(params, 'onlyOpen', false);
          const compact = parseBoolParam(params, 'compact', false);
          const rawSymbol = params.get('symbol');
          const symbol = rawSymbol !== null ? rawSymbol.trim().toUpperCase() : undefined;
          if (symbol !== undefined && !validFundingSymbol(symbol)) {
            throw new ContractError(400, 'invalid_query', 'symbol 须为有效的标的代码');
          }
          const rawVenue = params.get('venue');
          const venue = rawVenue !== null ? rawVenue.trim().toLowerCase() : undefined;
          if (venue !== undefined && !validFundingVenue(venue)) {
            throw new ContractError(400, 'invalid_query', 'venue 须为已接入的外部交易所标识');
          }
          const rawCategory = params.get('category');
          const category = rawCategory !== null ? rawCategory.trim().toLowerCase() : undefined;
          if (category !== undefined && !(VAR_SCREENER_CATEGORIES as readonly string[]).includes(category)) {
            throw new ContractError(400, 'invalid_query', `category 须为 ${VAR_SCREENER_CATEGORIES.join('、')} 之一`);
          }
          const touch = request.access === 'session';
          // 单标/按外所/按类别筛选需要在执行面基于全量视图过滤，保持 market IPC OBSERVER_PROTOCOL=1 兼容。
          if (symbol === undefined && venue === undefined && category === undefined) {
            return { status: 200, body: ready(await view.view({ touch, onlyOpen, compact }, request)) };
          }
          const full = ready(await view.view({ touch, onlyOpen: symbol ? false : onlyOpen, compact: false }, request));
          const detail = symbol ? view.listingDetail?.(normalizeSymbol(symbol)) ?? null : null;
          return {
            status: 200,
            body: filterVarScreenerView(full, {
              onlyOpen,
              compact,
              symbol,
              venue,
              category: category as AssetCategory | undefined,
              detail,
            }),
          };
        },
      },
      {
        method: 'GET',
        path: '/api/var-screener/screen',
        async handle(request) {
          const view = available();
          const params = request.url.searchParams;
          const rawQ = params.get('q') ?? '';
          if (rawQ.length > 64) throw new ContractError(400, 'invalid_query', 'q 最多 64 个字符');
          const rawCategory = params.get('category');
          const category = rawCategory === null || rawCategory === 'all'
            ? 'all'
            : parseEnumParam(params, 'category', VAR_SCREENER_CATEGORIES, 'crypto');
          const rawContractType = params.get('contractType');
          const contractType = rawContractType === null || rawContractType === 'all'
            ? 'all'
            : parseEnumParam(params, 'contractType', VAR_SCREENER_CONTRACT_TYPES, 'perpetual');
          const rawVenue = params.get('venue');
          let externalVenue = 'all';
          if (rawVenue !== null) {
            const v = rawVenue.trim().toLowerCase();
            if (v !== 'all' && v !== 'any' && !validFundingVenue(v)) {
              throw new ContractError(400, 'invalid_query', 'venue 须为 all、any 或已接入的外部交易所标识');
            }
            externalVenue = v;
          }
          const rawWindow = params.get('window') ?? API_DEFAULT_VAR_SCREENER_FILTERS.historyWindow;
          if (!validFundingWindow(rawWindow)) {
            throw new ContractError(400, 'invalid_query', 'window 须为 24h、3d 或 7d');
          }
          const filters: VarScreenerFilters = {
            query: rawQ,
            spreadTier: parseEnumParam<SpreadTier>(params, 'spreadTier', VAR_SCREENER_SPREAD_TIERS, API_DEFAULT_VAR_SCREENER_FILTERS.spreadTier),
            basis: parseEnumParam<MetricBasis>(params, 'basis', VAR_SCREENER_BASES, API_DEFAULT_VAR_SCREENER_FILTERS.basis),
            minOiUsd: parseFloatParam(params, 'minOi', 0, 1e11),
            maxOiUsd: parseFloatParam(params, 'maxOi', 0, 1e11),
            maxSpreadBps: parseFloatParam(params, 'maxSpreadBps', 0, 10_000),
            minVolume24hUsd: parseFloatParam(params, 'minVolume24h', 0, 1e12),
            category: category as 'all' | AssetCategory,
            contractType: contractType as 'all' | ContractType,
            externalVenue,
            onlyOpen: parseBoolParam(params, 'onlyOpen', API_DEFAULT_VAR_SCREENER_FILTERS.onlyOpen),
            hideStale: parseBoolParam(params, 'hideStale', API_DEFAULT_VAR_SCREENER_FILTERS.hideStale),
            onlyLive: parseBoolParam(params, 'onlyLive', API_DEFAULT_VAR_SCREENER_FILTERS.onlyLive),
            sort: parseEnumParam<SortMode>(params, 'sort', VAR_SCREENER_SORT_MODES, API_DEFAULT_VAR_SCREENER_FILTERS.sort),
            historyWindow: rawWindow,
            paybackBasis: parseEnumParam<PaybackBasis>(params, 'paybackBasis', VAR_SCREENER_PAYBACK_BASES, API_DEFAULT_VAR_SCREENER_FILTERS.paybackBasis),
            extExecMode: parseEnumParam<ExternalExecMode>(params, 'extExecMode', VAR_SCREENER_EXEC_MODES, API_DEFAULT_VAR_SCREENER_FILTERS.extExecMode),
            stabilityFilter: parseEnumParam<StabilityFilter>(params, 'stability', VAR_SCREENER_STABILITY_FILTERS, API_DEFAULT_VAR_SCREENER_FILTERS.stabilityFilter),
            maxPaybackDays: parseFloatParam(params, 'maxPaybackDays', 0.01, 365),
          };
          const limit = parseIntParam(params, 'limit', 0, 200) ?? 30;
          const offset = parseIntParam(params, 'offset', 0, 5_000) ?? 0;
          const includeVenues = parseBoolParam(params, 'includeVenues', false);
          const touch = request.access === 'session';
          const statsPromise = view.fundingStats
            ? Promise.resolve().then(() => view.fundingStats!({
                window: rawWindow,
                ...(externalVenue !== 'all' && externalVenue !== 'any' ? { venue: externalVenue } : {}),
              }, request)).catch(error => {
                if (error instanceof ObserverUnsupportedError) return null;
                throw error;
              })
            : Promise.resolve(null);
          const [rawView, stats] = await Promise.all([
            Promise.resolve(view.view({ touch, onlyOpen: false, compact: false }, request)),
            statsPromise,
          ]);
          const full = ready(rawView);
          return {
            status: 200,
            body: buildVarScreenerScreenView(full, stats, filters, { limit, offset, includeVenues }),
          };
        },
      },
      {
        method: 'POST',
        path: '/api/var-screener/watch',
        async handle(request) {
          const view = available();
          const { symbols } = exactKeys(await request.readJson(), ['symbols']);
          if (!validWatchSymbols(symbols)) {
            throw new ContractError(400, 'invalid_symbols', 'symbols 须为最多 20 个标的代码字符串的数组');
          }
          return { status: 200, body: ready(await view.setWatch(symbols, request)) };
        },
      },
      {
        method: 'GET',
        path: '/api/var-screener/funding-stats',
        async handle(request) {
          const view = available();
          const params = request.url.searchParams;
          const rawWindow = params.get('window') ?? '24h';
          const rawVenue = params.get('venue');
          const rawSufficient = params.get('sufficient');
          const rawSymbol = params.get('symbol');
          const rawGrade = params.get('grade');
          if (!validFundingWindow(rawWindow)) {
            throw new ContractError(400, 'invalid_query', 'window 须为 24h、3d 或 7d');
          }
          const venue = rawVenue !== null ? rawVenue.trim().toLowerCase() : undefined;
          if (venue !== undefined && !validFundingVenue(venue)) {
            throw new ContractError(400, 'invalid_query', 'venue 须为已接入的外部交易所标识');
          }
          if (rawSufficient !== null && rawSufficient !== '0' && rawSufficient !== '1') {
            throw new ContractError(400, 'invalid_query', 'sufficient 须为 0 或 1');
          }
          const symbol = rawSymbol !== null ? rawSymbol.trim().toUpperCase() : undefined;
          if (symbol !== undefined && !validFundingSymbol(symbol)) {
            throw new ContractError(400, 'invalid_query', 'symbol 须为有效的标的代码');
          }
          const grade = rawGrade !== null ? rawGrade.trim().toLowerCase() : undefined;
          if (grade !== undefined && !VALID_GRADES.has(grade)) {
            throw new ContractError(400, 'invalid_query', 'grade 须为 high、medium、medium_plus、low 或 insufficient');
          }
          const limit = parseIntParam(params, 'limit', 0, 2_000);
          const offset = parseIntParam(params, 'offset', 0, 100_000);
          if (!view.fundingStats) {
            throw new ContractError(501, 'unsupported', '当前行情服务版本暂不支持历史资金费');
          }
          try {
            const stats = ready(await view.fundingStats({
              window: rawWindow,
              ...(venue !== undefined ? { venue } : {}),
              ...(rawSufficient === '1' ? { sufficientOnly: true } : {}),
            }, request));
            return {
              status: 200,
              body: filterFundingStatsView(stats, {
                symbol,
                grade: grade as FundingStatsGradeFilter | undefined,
                limit,
                offset,
              }),
            };
          } catch (error) {
            if (error instanceof ObserverUnsupportedError) {
              throw new ContractError(501, 'unsupported', error.message);
            }
            throw error;
          }
        },
      },
      {
        method: 'GET',
        path: '/api/var-screener/history',
        async handle(request) {
          const view = available();
          const symbol = (request.url.searchParams.get('symbol') ?? '').trim().toUpperCase();
          const venue = (request.url.searchParams.get('venue') ?? '').trim().toLowerCase();
          const rawHours = request.url.searchParams.get('hours') ?? '24';
          const hours = /^\d+$/.test(rawHours) ? Number(rawHours) : NaN;
          if (!validFundingSymbol(symbol)) {
            throw new ContractError(400, 'invalid_query', 'symbol 须为有效的标的代码');
          }
          if (!validFundingVenue(venue)) {
            throw new ContractError(400, 'invalid_query', 'venue 须为已接入的外部交易所标识');
          }
          if (!validFundingHours(hours)) {
            throw new ContractError(400, 'invalid_query', 'hours 须为 24、72 或 168');
          }
          if (!view.fundingHistory) {
            throw new ContractError(501, 'unsupported', '当前行情服务版本暂不支持历史资金费');
          }
          try {
            return { status: 200, body: ready(await view.fundingHistory(symbol, venue, hours, request)) };
          } catch (error) {
            if (error instanceof ObserverUnsupportedError) {
              throw new ContractError(501, 'unsupported', error.message);
            }
            throw error;
          }
        },
      },
    ],
  };
}
