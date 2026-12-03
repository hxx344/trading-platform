import { ContractError } from '../contracts.ts';
import type { TradeRequestStatusReader } from '../trade-request.ts';
import type { CrossexCommandEvidence, CrossexRequestSession } from '../vendor/crossex/live-runtime.mjs';
import type { ModuleHttp, ModuleJsonReply, ModuleRequest, ModuleRoute } from '../module-routes.ts';

export interface CrossexHttpViews {
  state(opportunities: boolean, funding: boolean, history: boolean): unknown;
  bootstrap(): unknown;
  settings(body: unknown): unknown;
  refresh(): Promise<unknown>;
  instruments(): Promise<unknown>;
  market(symbol: string | null, interval: string, options: { candles: string | null; identity: string | null; known: string | null }): Promise<unknown>;
  preview(body: unknown): Promise<unknown>;
  openCapacity(body: unknown): Promise<unknown>;
  confirm(body: unknown, scope?: CrossexRequestSession): Promise<unknown>;
  cancel(body: unknown, scope?: CrossexRequestSession): Promise<unknown>;
  request(id: string, session?: string): Promise<unknown>;
  commandEvidence?(id: string, session: string): CrossexCommandEvidence | null;
  failure(error: unknown): { status: number; body: unknown; internal: boolean };
}

const prefix = '/api/crossex/';
const confirmPath = `${prefix}confirm`;
const cancelPath = `${prefix}cancel`;
const requestPath = /^\/api\/crossex\/requests\/(.*)$/;
const unavailable = { status: 404, body: { code: 'not_found', message: '本服务没有配置 CrossEx 模块' } };
const ok = (body: unknown) => ({ status: 200, body });

export function crossexTradeRequests(view: CrossexHttpViews | undefined): TradeRequestStatusReader {
  return {
    operations: ['confirm', 'cancel'],
    writePaths: [confirmPath, cancelPath],
    read({ operation, requestId }, { subject }) {
      if (!view?.commandEvidence) return { state: 'unavailable' };
      const row = view.commandEvidence(requestId, subject);
      if (!row || row.kind !== operation) return { state: 'unknown' };
      if ('rejection' in row) return { state: 'rejected', code: row.rejection };
      return {
        state: 'accepted',
        receipt: { acceptedAt: row.acceptedAt, reference: { kind: row.kind === 'confirm' ? 'crossex-execution' : 'crossex-order', id: row.id } },
        result: { state: 'available', value: { status: row.status } },
      };
    },
  };
}

function scope(request: ModuleRequest): CrossexRequestSession | undefined {
  if (request.access !== 'session') return undefined;
  return { session: request.sessionId, bind: true, numbered: request.numberedTradeWrite };
}

export function crossexHttp(crossex: CrossexHttpViews | undefined): ModuleHttp {
  const route = (method: ModuleRoute['method'], path: ModuleRoute['path'], handle: (view: CrossexHttpViews, request: ModuleRequest) => ModuleJsonReply | Promise<ModuleJsonReply>): ModuleRoute => ({
    method, path,
    async handle(request) {
      if (!crossex) return unavailable;
      try { return await handle(crossex, request); }
      catch (error) {
        if (error instanceof ContractError) throw error;
        const failure = crossex.failure(error);
        if (failure.internal) process.stderr.write(`CrossEx 接口 ${request.url.pathname.slice(prefix.length)} 出错：${error instanceof Error ? error.message.slice(0, 200) : '未知错误'}\n`);
        return { status: failure.status, body: failure.body };
      }
    },
  });
  const settings = async (view: CrossexHttpViews, request: ModuleRequest) => ok(view.settings(await request.readJson()));
  return {
    key: 'crossex',
    enabled: () => crossex !== undefined,
    routes: [
      route('GET', `${prefix}state`, (view, { url: { searchParams: query } }) => ok(view.state(query.get('opportunities') !== '0', query.get('funding') === '1', query.get('history') !== '0'))),
      route('GET', `${prefix}bootstrap`, view => ok(view.bootstrap())),
      route('PUT', `${prefix}settings`, settings),
      route('POST', `${prefix}settings`, settings),
      route('POST', `${prefix}refresh`, async (view, request) => { await request.readJson(); return ok(await view.refresh()); }),
      route('GET', `${prefix}instruments`, async view => ok(await view.instruments())),
      route('GET', `${prefix}market`, async (view, { url: { searchParams: query } }) => ok(await view.market(query.get('symbol'), query.get('interval') || '5m', {
          candles: query.get('candles'), identity: query.get('identity'), known: query.get('known'),
      }))),
      route('POST', `${prefix}preview`, async (view, request) => ok(await view.preview(await request.readJson()))),
      route('POST', `${prefix}open-capacity`, async (view, request) => ok(await view.openCapacity(await request.readJson()))),
      route('POST', confirmPath, async (view, request) => {
        const body = await request.readJson();
        return ok(await view.confirm(body, scope(request)));
      }),
      route('POST', cancelPath, async (view, request) => {
        const body = await request.readJson();
        return ok(await view.cancel(body, scope(request)));
      }),
      route('GET', requestPath, async (view, request) => {
        let id: string;
        try { id = decodeURIComponent(request.params[0]!); }
        catch { return { status: 400, body: { code: 'crossex', message: '请求编号无效' } }; }
        return ok(await view.request(id, request.access === 'session' ? request.sessionId : undefined));
      }),
    ],
    fallbacks: [{ prefix, handle: () => crossex ? { status: 404, body: { code: 'not_found', message: '不存在' } } : unavailable }],
  };
}
