import {
  TRADE_REQUEST_DOMAINS, TRADE_REQUEST_STATUS_PATH, TRADE_REQUEST_VERSION, tradeRequestResolution,
  type TradeRequestDomain, type TradeRequestRejectionCode, type TradeRequestResolution,
} from '../../src/trade-request.ts';
import { api } from './api.ts';
import { newRequestId } from './request-ids.ts';

type StorageAccess = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
type AcceptedRequest = Extract<TradeRequestResolution, { state: 'accepted' }>;
type KnownAcceptance = AcceptedRequest | { state: 'acknowledged'; requestId: string };
type FinalOutcome = KnownAcceptance | Extract<TradeRequestResolution, { state: 'rejected' }>;
export interface PendingTradeRequest {
  slot: string; domain: TradeRequestDomain; operation: string; requestId: string; label: string;
  target?: string; retained?: true;
}
type RequestScope = Omit<PendingTradeRequest, 'requestId' | 'retained'>;
type TrackedAnswer<T> = { state: 'submitted'; value: T } | { state: 'recovered'; request: PendingTradeRequest; acceptance: KnownAcceptance };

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
    typeof record.label !== 'string' || typeof record.requestId !== 'string' || record.requestId.length !== 36 || !UUID.test(record.requestId) ||
    (record.target !== undefined && typeof record.target !== 'string') || (record.retained !== undefined && record.retained !== true))) {
    throw new Error('无法读取本地交易请求，请先核对原操作。');
  }
  return records;
}

export function transferStillChecking(result: AcceptedRequest): boolean {
  return result.result.state === 'available' && (result.result.value as { phase?: unknown } | null)?.phase === 'checking';
}

export function tradeAcceptanceText(acceptance: KnownAcceptance): string {
  if (acceptance.state === 'acknowledged') return '已收到原请求 ' + acceptance.requestId + ' 的受理应答。';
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
  readonly request?: PendingTradeRequest;
  constructor(code: TradeRequestRejectionCode, request?: PendingTradeRequest) {
    super(tradeRejectionText(code));
    this.request = request;
  }
}

export class TradeRequestPending extends Error {
  readonly requestId: string;
  constructor(requestId: string, state: 'unknown' | 'unavailable', cause?: unknown) {
    super(`${state === 'unknown' ? '当前会话无法确认受理结果' : '交易请求状态暂不可读'}。已保留原请求编号 ${requestId}，请查询核对。`, { cause });
    this.requestId = requestId;
  }
}

/** Store the original number before POST and use its authoritative GET to recover an ambiguous reply. */
export function createTradeRequestTracker({
  storage, read = readTradeRequest, makeId = newRequestId,
}: { storage: () => StorageAccess; read?: typeof readTradeRequest; makeId?: () => string }) {
  const changes = new EventTarget();
  const unsavedStops = new Map<string, PendingTradeRequest>();
  type FinishedRequest = { record: PendingTradeRequest; outcome: FinalOutcome; cleanupPending: boolean };
  const finished = new Map<string, FinishedRequest>();
  let lastStored: PendingTradeRequest[] = [];

  const active = (list: PendingTradeRequest[], slot: string) => list.find(item => item.slot === slot && !item.retained);
  const previousResult = (scope: RequestScope) => [...finished.values()].find(({ record }) =>
    !record.retained && record.slot === scope.slot && record.domain === scope.domain && record.operation === scope.operation &&
    (!record.target || record.target === scope.target));
  const unreadable = () => new Error('无法读取请求编号，操作尚未发送。');
  const notify = () => changes.dispatchEvent(new Event('change'));

  function save(list: PendingTradeRequest[]) {
    if (list.length === 0) storage().removeItem(STORAGE_KEY);
    else storage().setItem(STORAGE_KEY, JSON.stringify(list));
  }

  function pendingRecords() {
    const list = [...lastStored.filter(item => !unsavedStops.has(item.requestId)), ...unsavedStops.values()];
    return list.filter(item => !finished.has(item.requestId));
  }

  function records() {
    let raw: string | null = null;
    let durable: PendingTradeRequest[];
    try {
      raw = storage().getItem(STORAGE_KEY);
      durable = pendingTradeRequests(raw);
    } catch {
      return { list: pendingRecords(), readable: false, invalidRaw: raw };
    }

    lastStored = durable.filter(item => !finished.has(item.requestId));
    let cleaned = true;
    if (lastStored.length !== durable.length) {
      try { save(lastStored); }
      catch { cleaned = false; }
    }
    for (const [id, state] of finished) {
      state.cleanupPending = !cleaned && durable.some(item => item.requestId === id);
    }
    return { list: pendingRecords(), readable: true, invalidRaw: null };
  }

  function finish(request: PendingTradeRequest, outcome: FinalOutcome) {
    const record = pendingRecords().find(item => item.requestId === request.requestId) ?? request;
    const state = { record, outcome, cleanupPending: true };
    finished.set(record.requestId, state);
    unsavedStops.delete(record.requestId);
    records();
    // Keep a page-local guard when cleanup failed, even if a later read removes the durable entry.
    if (!state.cleanupPending) finished.delete(record.requestId);
    lastStored = lastStored.filter(item => item.requestId !== record.requestId);
    notify();
  }

  function finalAcceptance({ record, outcome }: FinishedRequest): KnownAcceptance {
    if (outcome.state === 'rejected') throw new TradeRequestRejected(outcome.code, record);
    return outcome;
  }

  function keepChecking(record: PendingTradeRequest, answer: KnownAcceptance) {
    return answer.state === 'accepted' && record.domain === 'aster' && record.operation === 'transfer-switch' && transferStillChecking(answer);
  }

  async function recover(record: PendingTradeRequest, writeError?: unknown): Promise<KnownAcceptance> {
    const saved = finished.get(record.requestId);
    if (saved) {
      records();
      return finalAcceptance(saved);
    }
    let answer: TradeRequestResolution;
    try { answer = await read(record.domain, record.operation, record.requestId); }
    catch (error) { throw new TradeRequestPending(record.requestId, 'unavailable', writeError ?? error); }
    const concurrent = finished.get(record.requestId);
    if (concurrent) return finalAcceptance(concurrent);
    if (answer.state === 'rejected') {
      finish(record, answer);
      throw new TradeRequestRejected(answer.code, record);
    }
    if (answer.state !== 'accepted') throw new TradeRequestPending(record.requestId, answer.state, writeError);
    if (!keepChecking(record, answer)) finish(record, answer);
    return answer;
  }

  async function dispatch<T>(record: PendingTradeRequest, send: (requestId: string) => Promise<T>): Promise<TrackedAnswer<T>> {
    let value: T;
    try { value = await send(record.requestId); }
    catch (error) { return { state: 'recovered', request: record, acceptance: await recover(record, error) }; }
    finish(record, { state: 'acknowledged', requestId: record.requestId });
    return { state: 'submitted', value };
  }

  async function submit<T>(
    scope: RequestScope, send: (requestId: string) => Promise<T>, opts: {
      /** A user can explicitly authorize a different operation while this original number remains under review. */
      replacePending?: (original: PendingTradeRequest) => Promise<boolean>;
      /** A clicked ASTER enable may continue the same already accepted ownership check. */
      continueTransferCheck?: boolean;
      allowUnstoredStop?: boolean;
      /** Recovery opened without a new-request confirmation. A replacement still needs explicit approval. */
      recoverOnly?: boolean;
    } = {},
  ): Promise<TrackedAnswer<T>> {
    let current = records();
    const prior = active(current.list, scope.slot);
    if (!prior) {
      const settled = previousResult(scope);
      if (settled) {
        // A different preview has its own confirmation. Without a target, let the next
        // explicit click see the terminal result before accepting another action in this slot.
        if (!settled.record.target && current.readable && !settled.cleanupPending) finished.delete(settled.record.requestId);
        return { state: 'recovered', request: settled.record, acceptance: finalAcceptance(settled) };
      }
      if (opts.recoverOnly) throw new Error('原请求状态已变化，请核对当前操作。');
      if (!current.readable && !opts.allowUnstoredStop) throw unreadable();
    } else {
      let acceptance: KnownAcceptance | undefined;
      try { acceptance = await recover(prior); }
      catch (error) {
        if (!(error instanceof TradeRequestPending) || !opts.replacePending || !await opts.replacePending(prior)) throw error;
        current = records();
        if (active(current.list, scope.slot)?.requestId !== prior.requestId) {
          throw new Error('原请求状态已变化，请核对当前操作。');
        }
      }
      if (acceptance) {
        if (opts.continueTransferCheck && keepChecking(prior, acceptance)) return dispatch(prior, send);
        return { state: 'recovered', request: prior, acceptance };
      }
    }
    const record = { ...scope, requestId: makeId() };
    const retain = (item: PendingTradeRequest): PendingTradeRequest =>
      prior?.requestId === item.requestId ? { ...item, retained: true } : item;
    try {
      if (!current.readable) throw unreadable();
      save([...current.list.map(retain), record]);
      if (!records().readable || !lastStored.some(item => item.requestId === record.requestId)) throw new Error();
      unsavedStops.clear();
    } catch {
      if (!opts.allowUnstoredStop) throw new Error('无法保存请求编号，操作尚未发送。');
      if (prior) unsavedStops.set(prior.requestId, retain(prior));
      unsavedStops.set(record.requestId, record);
    }
    notify();
    return dispatch(record, send);
  }
  return {
    submit, recover,
    has(slot: string, scope?: RequestScope) {
      const { list, readable } = records();
      if (active(list, slot) || (scope && previousResult(scope))) return true;
      if (!readable) throw unreadable();
      return false;
    },
    retain(record: PendingTradeRequest) {
      const { list, readable } = records();
      if (!readable) throw unreadable();
      if (lastStored.some(item => item.requestId === record.requestId) || finished.has(record.requestId)) return;
      const next: PendingTradeRequest[] = [...list.filter(item => item.requestId !== record.requestId), { ...record, retained: true }];
      save(next);
      lastStored = next;
      unsavedStops.clear();
      notify();
    },
    snapshot() {
      const { list, invalidRaw } = records();
      return list.length ? JSON.stringify(list) : invalidRaw;
    },
    subscribe(callback: () => void) {
      changes.addEventListener('change', callback);
      return () => changes.removeEventListener('change', callback);
    },
  };
}


export const tradeRequests = createTradeRequestTracker({ storage: () => sessionStorage });
