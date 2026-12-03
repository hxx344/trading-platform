import { ContractError, exactKeys } from '../contracts.ts';
import { validWatchSymbols, type VarViewQuery } from '../market/observer-protocol.ts';
import type { FlashView, MovesView } from '../news/feed.ts';
import { readTokenNewsView } from '../read-token.ts';
import type { VarScreenerView } from '../var-screener/model.ts';
import type { ModuleHttp, ModuleRequest } from './module-routes.ts';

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
    ],
  };
}
