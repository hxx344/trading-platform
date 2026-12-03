import { ContractError } from './contracts.ts';
import type { ModuleHttp } from './module-routes.ts';
import {
  TRADE_REQUEST_DOMAINS, TRADE_REQUEST_STATUS_PATH, TRADE_REQUEST_VERSION, tradeRequestOriginalWritePath, tradeRequestResolution, validTradeRequestId,
  type TradeRequestDomain, type TradeRequestKey, type TradeRequestResolution, type TradeRequestStatus, type TradeRequestStatusReaders,
} from './trade-request.ts';
import { untilAborted } from './until-aborted.ts';

const OPERATION = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

function parseKey(query: URLSearchParams): TradeRequestKey {
  if (query.size !== 3 || !query.has('domain') || !query.has('operation') || !query.has('requestId')) {
    throw new ContractError(400, 'trade_request_query', '须提供交易请求所属域、操作和原编号');
  }
  const domain = TRADE_REQUEST_DOMAINS.find(value => value === query.get('domain'));
  if (!domain) throw new ContractError(400, 'trade_request_domain', '交易请求所属域无效');
  const operation = query.get('operation')!;
  if (operation.length > 64 || !OPERATION.test(operation) || operation.trim() !== operation) {
    throw new ContractError(400, 'trade_request_operation', '交易请求操作无效');
  }
  const requestId = query.get('requestId')!;
  if (!validTradeRequestId(requestId)) {
    throw new ContractError(400, 'request_id', '请求编号无效');
  }
  return { domain, operation, requestId };
}

export function tradeRequestWriteDomain(pathname: string, readers: TradeRequestStatusReaders): TradeRequestDomain | undefined {
  return TRADE_REQUEST_DOMAINS.find(domain => readers[domain]?.writePaths?.some(path =>
    typeof path === 'string' ? path === pathname : pathname.match(path)?.[0] === pathname));
}

/** Only authority-registered POST routes can be reached through the versioned prefix. */
export function tradeRequestWriteTarget(pathname: string, readers: TradeRequestStatusReaders): { original: string; domain: TradeRequestDomain } | undefined {
  const original = tradeRequestOriginalWritePath(pathname);
  if (original === undefined) return;
  const domain = tradeRequestWriteDomain(original, readers);
  if (domain) return { original, domain };
}

/** A single read-only mount. Each authority still owns its receipt and rules for reading the result. */
export function tradeRequestStatusHttp(readers: TradeRequestStatusReaders): ModuleHttp {
  return {
    key: 'tradeRequestStatus',
    enabled: () => true,
    routes: [{
      method: 'GET', path: TRADE_REQUEST_STATUS_PATH, timeoutMs: 10_000,
      async handle(request) {
        if (request.access !== 'session') throw new ContractError(403, 'read_only', '交易请求须通过原页面会话读取');
        const key = parseKey(request.url.searchParams);
        const reader = readers[key.domain];
        if (reader && !reader.operations.includes(key.operation)) {
          throw new ContractError(400, 'trade_request_operation', '所属域不支持该交易请求操作');
        }
        let result: TradeRequestResolution = { state: 'unavailable' };
        if (reader && !request.signal.aborted) {
          try {
            const resolution = await untilAborted(Promise.resolve(reader.read(key, { subject: request.sessionId, signal: request.signal })), request.signal);
            result = tradeRequestResolution(resolution);
          } catch {
            // A failing authority must never look like a proven absence of acceptance.
          }
        }
        const body: TradeRequestStatus = { ...result, ...key, version: TRADE_REQUEST_VERSION };
        return { status: result.state === 'unavailable' ? 503 : 200, body };
      },
    }],
  };
}
