import { ContractError } from '../contracts.ts';
import type { TradeRequestResolution, TradeRequestStatusReader } from '../trade-request.ts';
import type { ModuleHttp, ModuleJsonReply, ModuleRequest, ModuleRoute } from '../module-routes.ts';

export interface OndoHttpViews {
  state(): unknown;
  save(body: unknown): unknown;
  start(body: unknown, subject?: string): Promise<unknown>;
  stop(body: unknown, subject?: string): Promise<unknown>;
  cleanup(body: unknown, subject?: string): Promise<unknown>;
  discardRecovery(body: unknown, subject?: string): unknown;
  tradeRequestStatus?(operation: string, requestId: string, subject: string): TradeRequestResolution;
  rewards(windowMin: number | undefined): unknown;
  saveRewards(body: unknown): unknown;
  book(market: string): Promise<unknown>;
  failure(error: unknown): { status: number; body: unknown; internal: boolean };
}

const prefix = '/api/ondo/';
const unavailable = { status: 404, body: { code: 'not_found', message: '本服务没有配置 Ondo 模块' } };
const ok = (body: unknown) => ({ status: 200, body });

const subject = (request: ModuleRequest): string | undefined => request.access === 'session' ? request.sessionId : undefined;

export function ondoTradeRequests(view: OndoHttpViews | undefined): TradeRequestStatusReader {
  return {
    operations: ['start', 'stop', 'cleanup', 'recovery-discard'],
    writePaths: [`${prefix}start`, `${prefix}stop`, `${prefix}cleanup`, `${prefix}recovery/discard`],
    read({ operation, requestId }, context) {
      return view?.tradeRequestStatus?.(operation, requestId, context.subject) ?? { state: 'unavailable' };
    },
  };
}

export function ondoHttp(ondo: OndoHttpViews | undefined): ModuleHttp {
  const route = (method: ModuleRoute['method'], path: ModuleRoute['path'], handle: (view: OndoHttpViews, request: ModuleRequest) => ModuleJsonReply | Promise<ModuleJsonReply>): ModuleRoute => ({
    method, path,
    async handle(request) {
      if (!ondo) return unavailable;
      try { return await handle(ondo, request); }
      catch (error) {
        if (error instanceof ContractError) throw error;
        const failure = ondo.failure(error);
        if (failure.internal) process.stderr.write(`Ondo 接口 ${request.url.pathname.slice(prefix.length)} 出错：${error instanceof Error ? error.message.slice(0, 200) : '未知错误'}\n`);
        return { status: failure.status, body: failure.body };
      }
    },
  });
  return {
    key: 'ondo',
    enabled: () => ondo !== undefined,
    routes: [
      route('GET', `${prefix}state`, view => ok(view.state())),
      route('PUT', `${prefix}config`, async (view, request) => ok(view.save(await request.readJson()))),
      route('POST', `${prefix}start`, async (view, request) => ok(await view.start(await request.readJson(), subject(request)))),
      route('POST', `${prefix}stop`, async (view, request) => ok(await view.stop(await request.readJson(), subject(request)))),
      route('POST', `${prefix}cleanup`, async (view, request) => ok(await view.cleanup(await request.readJson(), subject(request)))),
      route('POST', `${prefix}recovery/discard`, async (view, request) => ok(await view.discardRecovery(await request.readJson(), subject(request)))),
      route('GET', `${prefix}rewards`, (view, { url }) => {
        const window = url.searchParams.get('window');
        return ok(view.rewards(window !== null && /^\d{1,4}$/.test(window) ? Number(window) : undefined));
      }),
      route('PUT', `${prefix}rewards/config`, async (view, request) => ok(view.saveRewards(await request.readJson()))),
      route('GET', `${prefix}rewards/book`, async (view, { url }) => ok(await view.book(url.searchParams.get('market') ?? ''))),
    ],
    fallbacks: [{ prefix, handle: () => ondo ? { status: 404, body: { code: 'not_found', message: '不存在' } } : unavailable }],
  };
}
