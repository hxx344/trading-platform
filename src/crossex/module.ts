import { ContractError, exactSecretKeys } from '../contracts.ts';
import type { ExecutorModule } from '../executor-module.ts';
import type { ModuleHttp, ModuleRequest } from '../module-routes.ts';
import { readTokenCrossExStateView } from '../read-token.ts';
import type { TradeRequestStatusReader } from '../trade-request.ts';
import { parseShort } from './guards.ts';
import { createBookStream } from './books.ts';
import type { CrossExService, Operation } from './service.ts';

const operations: Operation[] = ['setup', 'leverage', 'settle-leverage', 'start', 'control', 'balance'];
const path = (operation: Operation) => `/api/crossex/${operation}` as const;

export function crossExTradeRequests(service?: CrossExService): TradeRequestStatusReader {
  return {
    operations,
    writePaths: operations.map(path),
    read({ operation, requestId }, { subject }) {
      return service?.status(operation, requestId, subject) ?? { state: 'unavailable' };
    },
  };
}

export function crossExModule(service?: CrossExService, books = createBookStream()): ExecutorModule {
  function session(request: ModuleRequest) {
    if (request.access !== 'session') throw new ContractError(403, 'read_only', '仅限已登录的页面会话');
    if (!service) throw new ContractError(404, 'not_configured', 'CrossEx 已关闭');
    return { service, subject: request.sessionId };
  }
  const http: ModuleHttp = {
    key: 'crossExKoru', enabled: () => Boolean(service),
    routes: [
      {
        method: 'GET', path: '/api/crossex/books',
        handle(request) {
          session(request);
          const short = parseShort(request.url.searchParams.get('short'));
          return { kind: 'sse', start: stream => books.start(short, stream) };
        },
      },
      {
        method: 'GET', path: '/api/crossex/state', timeoutMs: 20_000,
        async handle(request) {
          if (request.access === 'read-token') {
            if (!service) throw new ContractError(404, 'not_configured', 'CrossEx 已关闭');
            return { status: 200, body: readTokenCrossExStateView(service.readonlyState()) };
          }
          const { service: active, subject } = session(request);
          const short = parseShort(request.url.searchParams.get('short') ?? 'BINANCE');
          const rawHistory = request.url.searchParams.get('history');
          if (rawHistory !== null && rawHistory !== '0' && rawHistory !== '1') {
            throw new ContractError(400, 'invalid_param', 'history 仅支持 0 或 1');
          }
          return { status: 200, body: await active.state(short, subject, { history: rawHistory !== '0' }) };
        },
      },
      {
        method: 'POST', path: '/api/crossex/preview', timeoutMs: 20_000,
        async handle(request) {
          const { service, subject } = session(request);
          const { plan } = exactSecretKeys(await request.readJson(), ['plan']);
          try { return { status: 200, body: await service.preview(plan, subject) }; }
          catch (error) {
            if (error instanceof ContractError) throw error;
            throw new ContractError(409, 'preview_failed', '无法核实 CrossEx 账户或市场数据，请检查页面状态');
          }
        },
      },
      {
        method: 'POST', path: '/api/crossex/balance-preview', timeoutMs: 20_000,
        async handle(request) {
          const { service, subject } = session(request);
          try { return { status: 200, body: await service.balancePreview(await request.readJson(), subject) }; }
          catch (error) {
            if (error instanceof ContractError) throw error;
            throw new ContractError(409, 'balance_preview_failed', '无法核实 CrossEx 账户或盘口数据，请检查页面状态');
          }
        },
      },
      {
        method: 'POST', path: '/api/crossex/seal',
        async handle(request) {
          const { service, subject } = session(request);
          return { status: 200, body: service.seal(await request.readJson(), subject) };
        },
      },
      ...operations.map(operation => ({
        method: 'POST' as const, path: path(operation), timeoutMs: 35_000,
        async handle(request: ModuleRequest) {
          const { service, subject } = session(request);
          if (!request.numberedTradeWrite) throw new ContractError(400, 'request_id', '请使用带原编号的交易入口');
          return { status: 200, body: await service.command(operation, await request.readJson(), subject) };
        },
      })),
    ],
  };
  return {
    http, shell: { key: 'crossExKoru', enabled: () => Boolean(service) || undefined },
    configKey: 'crossExKoru', switchKey: 'crossExKoru',
    ...(service && { run: service.run, beginStop() { service.beginStop(); books.stop(); }, busy: service.busy }),
  };
}
