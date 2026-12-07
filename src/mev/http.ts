import { ContractError, UUID } from '../contracts.ts';
import { TRADE_REQUEST_VERSION, type TradeRequestStatus, type TradeRequestStatusReader } from '../trade-request.ts';
import type { ModuleHttp, ModuleMethod, ModuleReply, ModuleRoute } from '../module-routes.ts';
import { MevWorkerOutcomeUnknown } from '../mev-worker/protocol.ts';
import type { MevViews } from '../service/mev.ts';

const TRADE_OP_BY_PATH: Readonly<Record<string, string>> = {
  'live/start': 'live-start',
  'live/stop': 'live-stop',
  'setup/deploy': 'deploy',
};

export function mevTradeRequests(view: MevViews | undefined): TradeRequestStatusReader {
  return {
    operations: ['live-start', 'live-stop', 'deploy'],
    writePaths: ['/api/mev/live/start', '/api/mev/live/stop', '/api/mev/setup/deploy'],
    async read({ operation, requestId }, context) {
      return (await view?.tradeRequestStatus?.(operation, requestId, context.subject)) ?? { state: 'unavailable' };
    },
  };
}

export function mevHttp(mev: MevViews | undefined): ModuleHttp {
  const missing = () => ({ status: 404, body: { code: 'not_found', message: mev ? '不存在' : '本服务没有配置 MEV 套利模块' } });
  function route(method: ModuleMethod, path: string, action: (views: MevViews, body: unknown, subject?: string) => unknown): ModuleRoute {
    return {
      method, path: `/api/mev/${path}`,
      async handle(request): Promise<ModuleReply> {
        if (!mev) return missing();
        const body = method === 'POST' ? await request.readJson() : undefined;
        try {
          return { status: 200, body: await action(mev, body, request.access === 'session' ? request.sessionId : undefined) };
        } catch (error) {
          if (error instanceof ContractError) throw error;
          if (error instanceof MevWorkerOutcomeUnknown) {
            process.stderr.write(`MEV 远端节点接口 ${path} 应答丢失：${error.message}\n`);
            const op = TRADE_OP_BY_PATH[path];
            const reqId = (body && typeof body === 'object' && !Array.isArray(body)) ? (body as { requestId?: unknown }).requestId : undefined;
            if (op && typeof reqId === 'string' && UUID.test(reqId)) {
              const outcome: TradeRequestStatus = { version: TRADE_REQUEST_VERSION, domain: 'mev', operation: op, requestId: reqId, state: 'unknown' };
              return { status: 502, body: outcome };
            }
            return { kind: 'disconnect' };
          }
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
