import { ContractError } from '../contracts.ts';
import type { ModuleHttp, ModuleMethod, ModuleRoute } from '../module-routes.ts';
import type { MevViews } from '../service/mev.ts';

export function mevHttp(mev: MevViews | undefined): ModuleHttp {
  const missing = () => ({ status: 404, body: { code: 'not_found', message: mev ? '不存在' : '本服务没有配置 MEV 套利模块' } });
  function route(method: ModuleMethod, path: string, action: (views: MevViews, body: unknown) => unknown): ModuleRoute {
    return {
      method, path: `/api/mev/${path}`,
      async handle(request) {
        if (!mev) return missing();
        try { return { status: 200, body: await action(mev, method === 'POST' ? await request.readJson() : undefined) }; }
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
      route('POST', 'live/start', (views, body) => views.start(body)),
      route('POST', 'live/stop', views => views.stop()),
      route('POST', 'tokens', (views, body) => views.tokens(body)),
      route('POST', 'setup', (views, body) => views.setup(body)),
      route('POST', 'setup/deploy', (views, body) => views.deploy(body)),
      route('POST', 'setup/reset', (views, body) => views.reset(body)),
      route('POST', 'setup/rpc', (views, body) => views.rpc(body)),
    ],
    fallbacks: [{ prefix: '/api/mev/', handle: missing }],
  };
}
