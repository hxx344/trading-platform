import { ContractError, TRANSFER_CONFIG_KEYS, exactKeys, parsePage } from '../contracts.ts';
import type { ModuleHttp, ModuleJsonReply, ModuleRequest, ModuleRoute } from '../module-routes.ts';
import type { TradeRequestStatusReader } from '../trade-request.ts';
import type { UnwindViews } from './unwind.ts';

type Page = ReturnType<typeof parsePage>;
type BalanceHistory = (pairId: string, range: string) => unknown;

export interface AsterLedgerHttpExecution {
  transferHistory(pairId: string, page: Page): unknown;
  setTransferEnabled(input: unknown, session: string): Promise<unknown>;
  setTransferConfig(input: unknown, session: string): unknown;
  adlHistory(pairId: string, page: Page): unknown;
  setAdlConfig(input: unknown, session: string): unknown;
  restartAdl(input: unknown, session: string): unknown;
}

const TRANSFER_PAGE_MAX = 50, ADL_PAGE_MAX = 20;
const unwindPath = '/api/aster/unwind';
// The legacy path prefix is case-sensitive. Task IDs and action names may be uppercase.
const actionPath = /^\/api\/aster\/unwind\/([0-9A-Fa-f-]{36})\/([pP][aA][uU][sS][eE]|[rR][eE][sS][uU][mM][eE]|[cC][aA][nN][cC][eE][lL])$/;
const ordersPath = /^\/api\/aster\/unwind\/([0-9A-Fa-f-]{36})\/orders$/;
const noUnwind = { status: 404, body: { code: 'not_found', message: '本服务未启用双边拆单平仓' } };
const ok = (body: unknown) => ({ status: 200, body });
const notFound = { status: 404, body: { code: 'not_found', message: '不存在' } };

function session(request: ModuleRequest): string {
  if (request.access !== 'session') throw new ContractError(401, 'session', '需要登录');
  return request.sessionId;
}

export function asterLedgerHttp(execution: AsterLedgerHttpExecution, balanceHistory: BalanceHistory | undefined): ModuleHttp {
  return {
    key: 'asterLedger',
    enabled: () => true,
    routes: [
      { method: 'GET', path: /^\/api\/transfer-pairs\/([0-9A-Za-z_-]{1,64})\/history$/, handle: ({ params, url: { searchParams } }) =>
        ok(execution.transferHistory(params[0]!, parsePage(searchParams.get('before'), searchParams.get('limit'), TRANSFER_PAGE_MAX, 20))) },
      { method: 'GET', path: /^\/api\/transfer-pairs\/([0-9A-Za-z_-]{1,64})\/balances$/, handle: ({ params, url }) => {
        if (!balanceHistory) return { status: 404, body: { code: 'not_found', message: '本服务没有余额走势' } };
        const history = balanceHistory(params[0]!, url.searchParams.get('range') ?? '24h');
        return history === null ? { status: 400, body: { code: 'invalid_range', message: '时间范围无效' } } : ok(history);
      } },
      { method: 'POST', path: /^\/api\/transfer-pairs\/([0-9A-Za-z_-]{1,64})\/(enable|disable)$/, handle: async request => {
        const [pairId, action] = request.params;
        const expected = request.numberedTradeWrite ? ['expectedPair'] : [];
        const body = exactKeys(await request.readJson(), ['requestId', ...expected]);
        return ok(await execution.setTransferEnabled({ pairId, enabled: action === 'enable', ...body }, session(request)));
      } },
      { method: 'POST', path: /^\/api\/transfer-pairs\/([0-9A-Za-z_-]{1,64})\/config$/, handle: async request => {
        // `expected` is the stored settings the page's draft started from.
        const target = request.numberedTradeWrite ? ['expectedPair'] : [];
        const { requestId, expected, expectedPair, ...config } = exactKeys(await request.readJson(), ['requestId', 'expected', ...target, ...TRANSFER_CONFIG_KEYS]);
        return ok(execution.setTransferConfig({ pairId: request.params[0], requestId, expected, expectedPair, config }, session(request)));
      } },
      { method: 'GET', path: /^\/api\/adl\/pairs\/([0-9A-Za-z_-]{1,64})\/incidents$/, handle: ({ params, url: { searchParams } }) =>
        ok(execution.adlHistory(params[0]!, parsePage(searchParams.get('before'), searchParams.get('limit'), ADL_PAGE_MAX, 10))) },
      { method: 'POST', path: /^\/api\/adl\/pairs\/([0-9A-Za-z_-]{1,64})\/config$/, handle: async request => {
        const target = request.numberedTradeWrite ? ['expectedPair'] : [];
        const numberedOptions = request.numberedTradeWrite ? ['stopOnly'] : [];
        const body = exactKeys(await request.readJson(), ['requestId', 'autoReduce', 'batchNotional', ...target], numberedOptions);
        return ok(execution.setAdlConfig({ pairId: request.params[0], ...body }, session(request)));
      } },
      { method: 'POST', path: /^\/api\/adl\/incidents\/([0-9a-f-]{36})\/restart$/, handle: async request => {
        const body = exactKeys(await request.readJson(), ['requestId']);
        return ok(execution.restartAdl({ incidentId: request.params[0], requestId: body.requestId }, session(request)));
      } },
    ],
  };
}

export function asterUnwindTradeRequests(view: UnwindViews | undefined): TradeRequestStatusReader {
  return {
    operations: ['start', 'pause', 'resume', 'cancel'],
    writePaths: [`${unwindPath}/start`, actionPath],
    read({ operation, requestId }, { subject }) {
      if (!view) return { state: 'unavailable' };
      const command = view.command(requestId, subject);
      if (!command || command.kind !== operation) return { state: 'unknown' };
      return {
        state: 'accepted',
        receipt: { acceptedAt: command.acceptedAt, reference: { kind: 'aster-unwind-task', id: command.taskId } },
        result: command.task ? { state: 'available', value: command.task } : { state: 'unavailable' },
      };
    },
  };
}

export function asterUnwindHttp(unwind: Omit<UnwindViews, 'command'> | undefined): ModuleHttp {
  const route = (method: ModuleRoute['method'], path: ModuleRoute['path'], handle: (view: Omit<UnwindViews, 'command'>, request: ModuleRequest) => ModuleJsonReply | Promise<ModuleJsonReply>): ModuleRoute => ({
    method, path,
    async handle(request) {
      if (!unwind) return noUnwind;
      try { return await handle(unwind, request); }
      catch (error) {
        if (error instanceof ContractError) throw error;
        const failure = unwind.failure(error);
        if (failure.internal) process.stderr.write(`ASTER 双边拆单接口出错：${error instanceof Error ? error.message.slice(0, 200) : '未知错误'}\n`);
        return { status: failure.status, body: failure.body };
      }
    },
  });
  return {
    key: 'asterUnwind',
    enabled: () => unwind !== undefined,
    routes: [
      route('GET', `${unwindPath}/state`, (view, { url }) => ok(view.state(url.searchParams.get('pairId') ?? ''))),
      route('GET', ordersPath, (view, request) => {
        session(request);
        const { searchParams } = request.url;
        return ok(view.taskOrders(request.params[0]!, { cursor: searchParams.get('cursor'), limit: searchParams.get('limit') }));
      }),
      route('POST', `${unwindPath}/preview`, async (view, request) => ok(await view.preview(await request.readJson(), session(request)))),
      route('POST', `${unwindPath}/start`, async (view, request) => ok(view.start(await request.readJson(), session(request)))),
      route('POST', actionPath, async (view, request) => {
        const [id, action] = request.params;
        const op = action!.toLowerCase() as 'pause' | 'resume' | 'cancel';
        return ok(view[op](id!, await request.readJson(), session(request)));
      }),
    ],
    fallbacks: [{ prefix: '/api/aster/', handle: ({ url }) =>
      !unwind && (url.pathname === unwindPath || url.pathname.startsWith(unwindPath + '/')) ? noUnwind : notFound }],
  };
}
