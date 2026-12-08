import type { ModuleHttp, ModuleRequest, ModuleReply } from '../module-routes.ts';
import type { DexForward } from '../service/dex.ts';
import { TRADE_REQUEST_VERSION, tradeRequestResolution, type TradeRequestStatus, type TradeRequestStatusReader } from '../trade-request.ts';
import { DexOutcomeUnknown } from './ipc.ts';
import { DEX_COMMAND_PATH, DEX_COMMANDS, DEX_COMMAND_STATUS, DEX_OPERATIONS, dexCommandOperation, isDexCommandId, isDexOperation, isDexTradeStatus } from './trade-commands.ts';

const PREFIX = '/api/varlighter/';

export function dexHttp(forward: DexForward | undefined): ModuleHttp {
  async function handle(request: ModuleRequest): Promise<ModuleReply> {
    if (!forward) return { status: 404, body: { code: 'not_found', message: '本服务没有开启 Var/Lighter 价差模块' } };
    const { method, url, access } = request;
    if (method !== 'GET' && method !== 'POST') return { status: 404, body: { code: 'not_found', message: '不存在' } };
    const path = url.pathname.slice(PREFIX.length);
    const operation = method === 'POST' ? dexCommandOperation(path) : undefined;
    if (operation && access !== 'session') return { status: 403, body: { code: 'read_only', message: '交易请求须通过原页面会话提交' } };
    const inputPath = operation ? DEX_COMMANDS[operation].path : path;
    const body = method === 'POST' ? await request.readJson(inputPath === 'settings' || inputPath === 'scalp/config' || inputPath === 'maker/config' ? { maxBytes: 64 * 1024 } : undefined) : undefined;
    try {
      return await forward.page({ method, path, query: [...url.searchParams],
        ...(method === 'POST' ? { body } : {}), ...(access === 'read-token' ? { noFetch: true } : {}),
        ...(operation && request.access === 'session' ? { tradeSubject: request.sessionId } : {}) });
    } catch (error) {
      if (!(error instanceof DexOutcomeUnknown)) throw error;
      process.stderr.write(`DEX 价差接口 ${path} 的应答丢失：${error.message}\n`);
      const requestId = (body as { requestId?: unknown } | null | undefined)?.requestId;
      if (operation && isDexCommandId(requestId, operation)) {
        // A bare disconnect can make the browser's HTTP stack repeat the POST.
        const outcome: TradeRequestStatus = { version: TRADE_REQUEST_VERSION, domain: 'dex', operation, requestId, state: 'unknown' };
        return { status: 502, body: outcome };
      }
      return { kind: 'disconnect' };
    }
  }
  return {
    key: 'varlighter', enabled: () => forward !== undefined,
    routes: [
      { method: 'GET', path: '/api/varlighter/order-bench/request-status', handle },
      ...DEX_OPERATIONS.map(operation => ({ method: 'POST' as const, path: `${PREFIX}${DEX_COMMAND_PATH}${operation}` as const, handle })),
    ],
    fallbacks: [{ prefix: PREFIX, handle }],
  };
}

export function dexTradeRequestReader(forward: DexForward | undefined): TradeRequestStatusReader {
  return {
    operations: DEX_OPERATIONS,
    async read({ operation, requestId }, { subject, signal }) {
      if (!forward || !isDexOperation(operation)) return { state: 'unavailable' };
      if (!isDexCommandId(requestId, operation)) return { state: 'unknown' };
      const reply = await forward.page({ method: 'GET', path: DEX_COMMAND_STATUS, tradeSubject: subject,
        query: [['operation', operation], ['requestId', requestId]] }, signal);
      return isDexTradeStatus(reply.body, operation, requestId) ? tradeRequestResolution(reply.body) : { state: 'unavailable' };
    },
  };
}
