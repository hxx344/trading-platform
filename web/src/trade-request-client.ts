import {
  TRADE_REQUEST_DOMAINS, TRADE_REQUEST_STATUS_PATH, TRADE_REQUEST_VERSION, tradeRequestResolution,
  type TradeRequestDomain, type TradeRequestRejectionCode, type TradeRequestResolution,
} from '../../src/trade-request.ts';
import { ApiError, api } from './api.ts';
import { newRequestId } from './request-ids.ts';

type StorageAccess = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
type AcceptedRequest = Extract<TradeRequestResolution, { state: 'accepted' }>;
export interface PendingTradeRequest { slot: string; domain: TradeRequestDomain; operation: string; requestId: string; label: string }
type RequestScope = Omit<PendingTradeRequest, 'requestId'>;
type TrackedAnswer<T> = { state: 'submitted'; value: T } | { state: 'recovered'; acceptance: AcceptedRequest };

const STORAGE_KEY = 'trading-platform:trade-requests:v1';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Read only, including during recovery. A bad reply or a different version leaves the request unresolved. */
export async function readTradeRequest(domain: TradeRequestDomain, operation: string, requestId: string, signal?: AbortSignal): Promise<TradeRequestResolution> {
  const query = new URLSearchParams({ domain, operation, requestId });
  const data = await api<Record<string, unknown>>(TRADE_REQUEST_STATUS_PATH + '?' + query, { signal });
  if (data?.version !== TRADE_REQUEST_VERSION || data.domain !== domain || data.operation !== operation || data.requestId !== requestId) {
    return { state: 'unavailable' };
  }
  return tradeRequestResolution(data);
}

export function pendingTradeRequests(raw: string | null): PendingTradeRequest[] {
  if (raw === null) return [];
  const records = JSON.parse(raw) as PendingTradeRequest[];
  if (!Array.isArray(records) || records.some(record => !record || typeof record.slot !== 'string' ||
    !TRADE_REQUEST_DOMAINS.includes(record.domain) || typeof record.operation !== 'string' ||
    typeof record.label !== 'string' || typeof record.requestId !== 'string' || record.requestId.length !== 36 || !UUID.test(record.requestId))) {
    throw new Error('无法读取本地交易请求，请先核对原操作。');
  }
  return records;
}

export function transferStillChecking(result: AcceptedRequest): boolean {
  return result.result.state === 'available' && (result.result.value as { phase?: unknown } | null)?.phase === 'checking';
}

export function tradeAcceptanceText(acceptance: AcceptedRequest): string {
  if (transferStillChecking(acceptance)) return '已受理，正在等待配对归属核对。';
  if (acceptance.result.state === 'available' && (acceptance.result.value as { phase?: unknown } | null)?.phase === 'superseded') {
    return '已核实原请求受理，配对开关已有更新操作。';
  }
  const reference = acceptance.receipt.reference.id;
  return acceptance.result.state === 'unavailable' ? `已核实受理 ${reference}，当前业务结果暂不可读。`
    : `已核实受理 ${reference}。`;
}

const REJECTION_MESSAGES: Record<TradeRequestRejectionCode, string> = {
  invalid_request: '提交参数无效',
  precondition_failed: '提交条件未满足',
  not_permitted: '该操作未获许可',
};

export function tradeRejectionText(code: TradeRequestRejectionCode): string {
  return `已核实原请求被拒绝，未派发。${REJECTION_MESSAGES[code]}。`;
}

export class TradeRequestRejected extends Error {
  constructor(code: TradeRequestRejectionCode) { super(tradeRejectionText(code)); }
}

export class TradeRequestPending extends Error {
  readonly requestId: string;
  constructor(requestId: string, state: 'unknown' | 'unavailable') {
    super(`${state === 'unknown' ? '当前会话无法确认受理结果' : '交易请求状态暂不可读'}。已保留原请求编号 ${requestId}，请查询核对。`);
    this.requestId = requestId;
  }
}

/** Browser tabs store the alias before POST. A recovered slot is resolved with GET, regardless of a changed form. */
export function createTradeRequestTracker({
  storage, read = readTradeRequest, makeId = newRequestId,
}: { storage: () => StorageAccess; read?: typeof readTradeRequest; makeId?: () => string }) {
  const changes = new EventTarget();
  const unsavedStops = new Map<string, PendingTradeRequest>();
  const stored = () => pendingTradeRequests(storage().getItem(STORAGE_KEY));
  const records = () => [...unsavedStops.values(), ...stored().filter(item => !unsavedStops.has(item.slot))];
  function save(list: PendingTradeRequest[]) {
    if (list.length === 0) storage().removeItem(STORAGE_KEY);
    else storage().setItem(STORAGE_KEY, JSON.stringify(list));
    changes.dispatchEvent(new Event('change'));
  }
  function forget(record: PendingTradeRequest) {
    const unsaved = unsavedStops.get(record.slot)?.requestId === record.requestId;
    try {
      const list = stored();
      const remaining = list.filter(item => item.slot !== record.slot || item.requestId !== record.requestId);
      if (remaining.length !== list.length) save(remaining);
    } catch (error) {
      if (!unsaved) throw error;
    }
    if (unsaved) {
      unsavedStops.delete(record.slot);
      changes.dispatchEvent(new Event('change'));
    }
  }
  async function status(record: PendingTradeRequest): Promise<AcceptedRequest> {
    let answer: TradeRequestResolution;
    try { answer = await read(record.domain, record.operation, record.requestId); }
    catch { throw new TradeRequestPending(record.requestId, 'unavailable'); }
    if (answer.state === 'rejected') {
      forget(record);
      throw new TradeRequestRejected(answer.code);
    }
    if (answer.state !== 'accepted') throw new TradeRequestPending(record.requestId, answer.state);
    return answer;
  }
  function keepChecking(record: PendingTradeRequest, answer: AcceptedRequest) {
    return record.domain === 'aster' && record.operation === 'transfer-switch' && transferStillChecking(answer);
  }
  async function recover(record: PendingTradeRequest): Promise<AcceptedRequest> {
    const answer = await status(record);
    if (!keepChecking(record, answer)) forget(record);
    return answer;
  }
  async function submit<T>(
    scope: RequestScope, send: (requestId: string) => Promise<T>, opts: {
      refused?: (error: unknown) => boolean;
      /** A clicked ASTER enable may continue the same already accepted ownership check, which cannot replay the switch. */
      continueTransferCheck?: boolean;
      /** An explicitly authorized stop can still reach its original endpoint when sessionStorage fails. */
      allowUnstoredStop?: boolean;
    } = {},
  ): Promise<TrackedAnswer<T>> {
    let list = [...unsavedStops.values()];
    try { list = records(); }
    catch {
      if (!opts.allowUnstoredStop) throw new Error('无法读取请求编号，操作尚未发送。');
    }
    const prior = list.find(item => item.slot === scope.slot);
    if (prior) {
      const acceptance = await recover(prior);
      if (opts.continueTransferCheck && keepChecking(prior, acceptance)) {
        const value = await send(prior.requestId);
        forget(prior);
        return { state: 'submitted', value };
      }
      return { state: 'recovered', acceptance };
    }
    const record = { ...scope, requestId: makeId() };
    try {
      save([...stored(), record]);
      if (!stored().some(item => item.slot === record.slot && item.requestId === record.requestId)) throw new Error();
    } catch {
      if (!opts.allowUnstoredStop) throw new Error('无法保存请求编号，操作尚未发送。');
      unsavedStops.set(record.slot, record);
      changes.dispatchEvent(new Event('change'));
    }
    let value: T;
    try { value = await send(record.requestId); }
    catch (error) {
      if (opts.refused?.(error)) { forget(record); throw error; }
      return { state: 'recovered', acceptance: await recover(record) };
    }
    forget(record);
    return { state: 'submitted', value };
  }
  return {
    submit, recover,
    has(slot: string) { return records().some(item => item.slot === slot); },
    snapshot() {
      try { return unsavedStops.size ? JSON.stringify(records()) : storage().getItem(STORAGE_KEY); }
      catch { return unsavedStops.size ? JSON.stringify([...unsavedStops.values()]) : null; }
    },
    subscribe(callback: () => void) {
      changes.addEventListener('change', callback);
      return () => changes.removeEventListener('change', callback);
    },
  };
}

/** First authenticated business refusal for commands which only record committed effects. */
export const tradeWriteRefused = (error: unknown) => error instanceof ApiError && !!error.code
  && [400, 404, 409].includes(error.status) && !['request_reused', 'not_found'].includes(error.code);

export const tradeRequests = createTradeRequestTracker({ storage: () => sessionStorage });
