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
import type {
  FundingHistoryHours,
  VarScreenerFundingStatsView,
  VarScreenerHistoryView,
  VarScreenerView,
} from '../var-screener/model.ts';
import type { ModuleHttp, ModuleRequest } from './module-routes.ts';
import { ObserverUnsupportedError } from './observer-bridge.ts';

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
          const onlyOpen = request.url.searchParams.get('onlyOpen');
          const compact = request.url.searchParams.get('compact');
          if (onlyOpen !== null && onlyOpen !== '0' && onlyOpen !== '1') throw new ContractError(400, 'invalid_query', 'onlyOpen 须为 0 或 1');
          if (compact !== null && compact !== '0' && compact !== '1') throw new ContractError(400, 'invalid_query', 'compact 须为 0 或 1');
          const options = { touch: request.access === 'session', onlyOpen: onlyOpen === '1', compact: compact === '1' };
          return { status: 200, body: ready(await view.view(options, request)) };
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
          const rawWindow = request.url.searchParams.get('window') ?? '24h';
          const rawVenue = request.url.searchParams.get('venue');
          const rawSufficient = request.url.searchParams.get('sufficient');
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
          if (!view.fundingStats) {
            throw new ContractError(501, 'unsupported', '当前行情服务版本暂不支持历史资金费');
          }
          try {
            return {
              status: 200,
              body: ready(await view.fundingStats({
                window: rawWindow,
                ...(venue !== undefined ? { venue } : {}),
                ...(rawSufficient === '1' ? { sufficientOnly: true } : {}),
              }, request)),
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
