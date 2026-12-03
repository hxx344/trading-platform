import { ContractError } from '../contracts.ts';
import type { TradeRequestStatusReader } from '../trade-request.ts';
import type { ModuleHttp, ModuleMethod, ModuleRoute } from '../module-routes.ts';
import type { MevViews } from '../service/mev.ts';

export function mevTradeRequests(view: MevViews | undefined): TradeRequestStatusReader {
  return {
    operations: ['live-start', 'live-stop', 'deploy'],
    writePaths: ['/api/mev/live/start', '/api/mev/live/stop', '/api/mev/setup/deploy'],
    read({ operation, requestId }, context) {
      return view?.tradeRequestStatus?.(operation, requestId, context.subject) ?? { state: 'unavailable' };
    },
  };
}

export function mevHttp(mev: MevViews | undefined): ModuleHttp {
  const missing = () => ({ status: 404, body: { code: 'not_found', message: mev ? '不存在' : '本服务没有配置 MEV 套利模块' } });
  function route(method: ModuleMethod, path: string, action: (views: MevViews, body: unknown, subject?: string) => unknown): ModuleRoute {
    return {
      method, path: `/api/mev/${path}`,
      async handle(request) {
        if (!mev) return missing();
        try { return { status: 200, body: await action(mev, method === 'POST' ? await request.readJson() : undefined, request.access === 'session' ? request.sessionId : undefined) }; }
        catch (error) {
          if (error instanceof ContractError) throw error;
          const failure = mev.failure(error);
          if (failure.internal) process.stderr.write(`MEV 接口 ${path} 出错：${error instanceof Error ? error.message.slice(0, 200) : '未知错误'}\n`);
          return { status: failure.status, body: failure.body };
        }
      },
    };
  }
  return {
    key: 'mev', enabled: () => mev !== undefined,
    routes: [
      route('GET', 'state', views => views.state()),
      route('POST', 'settings', (views, body) => views.settings(body)),
      route('POST', 'live/start', (views, body, subject) => views.start(body, subject)),
      route('POST', 'live/stop', (views, body, subject) => views.stop(body, subject)),
      route('POST', 'tokens', (views, body) => views.tokens(body)),
      route('POST', 'setup', (views, body) => views.setup(body)),
      route('POST', 'setup/deploy', (views, body, subject) => views.deploy(body, subject)),
      route('POST', 'setup/reset', (views, body) => views.reset(body)),
      route('POST', 'setup/rpc', (views, body) => views.rpc(body)),
    ],
    fallbacks: [{ prefix: '/api/mev/', handle: missing }],
  };
}
