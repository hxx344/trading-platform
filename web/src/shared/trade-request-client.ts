import {
  isVersionedExecutionRequestId, TRADE_REQUEST_DOMAINS, TRADE_REQUEST_STATUS_PATH, TRADE_REQUEST_VERSION,
  tradeRequestIdForDomain, tradeRequestResolution, usesExecutionRequestIds, UUID,
  type TradeRequestDomain, type TradeRequestRejectionCode, type TradeRequestResolution,
} from '../../../src/trade-request.ts';
import { api, ApiError } from '../api.ts';
import { isPreDispatchAuthRejection } from './pre-dispatch-rejection.ts';
import { loginStorage } from './trade-session.ts';
import { newRequestId } from './request-ids.ts';

type StorageAccess = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
type AcceptedRequest = Extract<TradeRequestResolution, { state: 'accepted' }>;
type KnownAcceptance = AcceptedRequest | { state: 'acknowledged'; requestId: string };
type FinalOutcome = KnownAcceptance | Extract<TradeRequestResolution, { state: 'rejected' }>;
export interface PendingTradeRequest {
  slot: string; domain: TradeRequestDomain; operation: string; requestId: string; label: string;
  target?: string; retained?: true;
}
export type TradeRequestForReplacement = PendingTradeRequest & { settled?: 'accepted' | 'rejected' };
type RequestScope = Omit<PendingTradeRequest, 'requestId' | 'retained'>;
type TrackedAnswer<T> = { state: 'submitted'; value: T } | { state: 'recovered'; request: PendingTradeRequest; acceptance: KnownAcceptance };

const STORAGE_KEY = 'trading-platform:trade-requests:v1';

type ReadTradeRequestOptions = AbortSignal | { signal?: AbortSignal; timeoutMs?: number };

/** Read only, including during recovery. A bad reply or a different version leaves the request unresolved. */
export async function readTradeRequest(
  domain: TradeRequestDomain, operation: string, requestId: string, options?: ReadTradeRequestOptions,
): Promise<TradeRequestResolution> {
  const resolved = options === undefined
    ? {}
    : (typeof AbortSignal !== 'undefined' && options instanceof AbortSignal) || 'aborted' in options
      ? { signal: options as AbortSignal }
      : options;
  const query = new URLSearchParams({ domain, operation, requestId });
  const data = await api<Record<string, unknown>>(TRADE_REQUEST_STATUS_PATH + '?' + query, resolved);
  if (data?.version !== TRADE_REQUEST_VERSION || data.domain !== domain || data.operation !== operation || data.requestId !== requestId) {
    return { state: 'unavailable' };
  }
  return tradeRequestResolution(data);
}

const knownDomain = (domain: unknown): domain is TradeRequestDomain => (TRADE_REQUEST_DOMAINS as readonly unknown[]).includes(domain);
/**
 * Domains this page no longer has: the retired ASTER pairs' `aster` and `aster-gtx` (docs/pair-removal.md), and the
 * retired `cex-wick` module (docs/archive/cex-wick.md). Only these are dropped; any other unknown domain (say, one a
 * newer version added before a rollback) still makes the store unreadable, so its original is checked rather than
 * silently forgotten.
 */
const RETIRED_DOMAINS: ReadonlySet<string> = new Set(['aster', 'aster-gtx', 'cex-wick']);
const retiredDomain = (record: unknown): boolean => typeof record === 'object' && record !== null &&
  RETIRED_DOMAINS.has((record as { domain?: unknown }).domain as string);

/**
 * The stored originals, and how many records of a retired domain were dropped. Nothing can check those any more (the
 * server no longer has their domain), so they are dropped without an error; kept, they would make the store unreadable
 * and hold every new request. Any other malformed record still makes the whole store unreadable.
 */
export function storedTradeRequests(raw: string | null): { records: PendingTradeRequest[]; dropped: number } {
  if (raw === null) return { records: [], dropped: 0 };
  const parsed = JSON.parse(raw) as unknown;
  const records = (Array.isArray(parsed) ? parsed.filter(record => !retiredDomain(record)) : parsed) as PendingTradeRequest[];
  if (!Array.isArray(records) || records.some(record => !record || typeof record.slot !== 'string' ||
    !knownDomain(record.domain) || typeof record.operation !== 'string' ||
    typeof record.label !== 'string' || typeof record.requestId !== 'string' ||
    (!UUID.test(record.requestId) && !(usesExecutionRequestIds(record.domain) && isVersionedExecutionRequestId(record.requestId))) ||
    (record.target !== undefined && typeof record.target !== 'string') || (record.retained !== undefined && record.retained !== true))) {
    throw new Error('无法读取本地交易请求，请先核对原操作。');
  }
  return { records, dropped: (parsed as unknown[]).length - records.length };
}

export const pendingTradeRequests = (raw: string | null): PendingTradeRequest[] => storedTradeRequests(raw).records;

export function tradeAcceptanceText(acceptance: KnownAcceptance): string {
  if (acceptance.state === 'acknowledged') return '已收到原请求 ' + acceptance.requestId + ' 的受理应答。';
  const reference = acceptance.receipt.reference.id;
  return acceptance.result.state === 'unavailable' ? `已核实受理 ${reference}，当前业务结果暂不可读。`
    : `已核实受理 ${reference}。`;
}

const REJECTION_MESSAGES: Record<TradeRequestRejectionCode, string> = {
  invalid_request: '提交参数无效',
  precondition_failed: '提交条件未满足',
  not_permitted: '该操作未获许可',
};

export function tradeRejectionText(code: TradeRequestRejectionCode, detail?: string): string {
  const base = `已核实原请求被拒绝，未派发。${REJECTION_MESSAGES[code]}。`;
  return detail ? `${base}${detail}` : base;
}

export class TradeRequestRejected extends Error {
  readonly request?: PendingTradeRequest;
  readonly detail?: string;
  readonly status?: number;
  readonly code?: string;
  constructor(
    code: TradeRequestRejectionCode,
    request?: PendingTradeRequest,
    detail?: string,
    status?: number,
    apiCode?: string,
  ) {
    super(tradeRejectionText(code, detail));
    this.request = request;
    this.detail = detail;
    this.status = status;
    this.code = apiCode;
  }
}

export class TradeRequestPending extends Error {
  readonly requestId: string;
  readonly state: 'unknown' | 'unavailable';
  constructor(requestId: string, state: 'unknown' | 'unavailable', cause?: unknown) {
    super(`${state === 'unknown' ? '当前会话无法确认受理结果' : '交易请求状态暂不可读'}。已保留原请求编号 ${requestId}，请查询核对。`, { cause });
    this.requestId = requestId;
    this.state = state;
  }
}

/** Store the original number before POST and use its authoritative GET to recover an ambiguous reply. */
export function createTradeRequestTracker({
  storage, read = readTradeRequest, makeId = newRequestId,
}: { storage: () => StorageAccess; read?: typeof readTradeRequest; makeId?: () => string }) {
  const changes = new EventTarget();
  const pending = new Map<string, PendingTradeRequest>();
  const settledIds = new Set<string>();
  type FinishedRequest = {
    record: PendingTradeRequest;
    outcome: FinalOutcome;
    cleanupPending: boolean;
    detail?: string;
    status?: number;
    apiCode?: string;
  };
  const finished = new Map<string, FinishedRequest>();

  const active = (list: PendingTradeRequest[], slot: string) => list.find(item => item.slot === slot && !item.retained);
  const isOrderPreview = (record: PendingTradeRequest) => !!record.target && record.domain === 'execution' &&
    (record.operation === 'confirm' || record.operation === 'confirm-four-leg');
  function previousResult(scope: RequestScope, includeOther = true, verifyCurrentStop = false) {
    const matching = [...finished.values()].filter(({ record }) =>
      record.slot === scope.slot && record.domain === scope.domain && record.operation === scope.operation);
    const preview = matching.findLast(({ record }) => isOrderPreview(record) && record.target === scope.target);
    if (preview || !includeOther) return preview;
    return matching.findLast(({ record }) => !isOrderPreview(record) && !record.retained &&
      (verifyCurrentStop || !record.target || record.target === scope.target));
  }
  const unreadable = () => new Error('无法读取请求编号，操作尚未发送。');
  const notify = () => changes.dispatchEvent(new Event('change'));

  function save(list: PendingTradeRequest[]) {
    if (list.length === 0) storage().removeItem(STORAGE_KEY);
    else storage().setItem(STORAGE_KEY, JSON.stringify(list));
  }

  function records() {
    let raw: string | null = null;
    let durable: PendingTradeRequest[];
    let dropped: number;
    try {
      raw = storage().getItem(STORAGE_KEY);
      ({ records: durable, dropped } = storedTradeRequests(raw));
    } catch {
      return { list: [...pending.values()], readable: false, invalidRaw: raw, stored: [] };
    }

    // A missing durable entry can be a browser clear. Keep every observed original until it settles.
    const stored = durable.filter(item => !settledIds.has(item.requestId));
    for (const item of stored) {
      const known = pending.get(item.requestId);
      if (!known) pending.set(item.requestId, item);
      else if (item.retained && !known.retained) pending.set(item.requestId, { ...known, retained: true });
    }
    let cleaned = true;
    if (stored.length !== durable.length || dropped > 0) {
      try { save(stored); }
      catch { cleaned = false; }
    }
    for (const [id, state] of finished) {
      state.cleanupPending = !cleaned && durable.some(item => item.requestId === id);
    }
    return { list: [...pending.values()], readable: true, invalidRaw: null, stored };
  }

  function extractBusinessRefusal(writeError?: unknown): { detail?: string; status?: number; apiCode?: string } {
    if (writeError instanceof ApiError && writeError.status >= 400 && writeError.status < 500) {
      const detail = writeError.message.trim() || undefined;
      if (detail) return { detail, status: writeError.status, apiCode: writeError.code };
    }
    return {};
  }

  function finish(request: PendingTradeRequest, outcome: FinalOutcome, refusal?: { detail?: string; status?: number; apiCode?: string }) {
    if (settledIds.has(request.requestId)) return;
    const record = pending.get(request.requestId) ?? request;
    const state: FinishedRequest = {
      record,
      outcome,
      cleanupPending: true,
      ...(refusal?.detail ? { detail: refusal.detail, status: refusal.status, apiCode: refusal.apiCode } : {}),
    };
    settledIds.add(record.requestId);
    pending.delete(record.requestId);
    finished.set(record.requestId, state);
    records();
    // Exact previews keep their outcome for the page, including when the panel settled them first.
    if (!state.cleanupPending && !isOrderPreview(record)) finished.delete(record.requestId);
    notify();
  }

  function finalAcceptance(entry: FinishedRequest, writeError?: unknown): KnownAcceptance {
    const { record, outcome } = entry;
    if (outcome.state === 'rejected') {
      const fallback = extractBusinessRefusal(writeError);
      const detail = entry.detail ?? fallback.detail;
      const status = entry.detail ? entry.status : fallback.status;
      const apiCode = entry.detail ? entry.apiCode : fallback.apiCode;
      throw new TradeRequestRejected(outcome.code, record, detail, status, apiCode);
    }
    return outcome;
  }

  async function recover(record: PendingTradeRequest, writeError?: unknown): Promise<KnownAcceptance> {
    const saved = finished.get(record.requestId);
    if (saved) {
      records();
      return finalAcceptance(saved, writeError);
    }
    let answer: TradeRequestResolution;
    try { answer = await read(record.domain, record.operation, record.requestId); }
    catch (error) { throw new TradeRequestPending(record.requestId, 'unavailable', writeError ?? error); }
    const concurrent = finished.get(record.requestId);
    if (concurrent) return finalAcceptance(concurrent, writeError);
    if (answer.state === 'rejected') {
      const refusal = extractBusinessRefusal(writeError);
      finish(record, answer, refusal);
      throw new TradeRequestRejected(answer.code, record, refusal.detail, refusal.status, refusal.apiCode);
    }
    if (answer.state !== 'accepted') throw new TradeRequestPending(record.requestId, answer.state, writeError);
    finish(record, answer);
    return answer;
  }

  function discardPreDispatch(record: PendingTradeRequest, prior?: PendingTradeRequest) {
    pending.delete(record.requestId);
    if (prior && !prior.retained) {
      const currentPrior = pending.get(prior.requestId);
      if (currentPrior?.retained) {
        const { retained: _drop, ...rest } = currentPrior;
        pending.set(prior.requestId, rest);
      }
    }
    try {
      const raw = storage().getItem(STORAGE_KEY);
      const { records: durable } = storedTradeRequests(raw);
      const next = durable
        .filter(item => item.requestId !== record.requestId && !settledIds.has(item.requestId))
        .map(item => {
          if (prior && !prior.retained && item.requestId === prior.requestId) {
            const { retained: _drop, ...rest } = item;
            return rest;
          }
          return item;
        });
      save(next);
    } catch { /* keep memory-cleared slot even when sessionStorage is unavailable */ }
    notify();
  }

  async function dispatch<T>(record: PendingTradeRequest, send: (requestId: string) => Promise<T>, prior?: PendingTradeRequest): Promise<TrackedAnswer<T>> {
    let value: T;
    try { value = await send(record.requestId); }
    catch (error) {
      if (isPreDispatchAuthRejection(error)) {
        discardPreDispatch(record, prior);
        throw error;
      }
      return { state: 'recovered', request: record, acceptance: await recover(record, error) };
    }
    finish(record, { state: 'acknowledged', requestId: record.requestId });
    return { state: 'submitted', value };
  }

  async function submit<T>(
    scope: RequestScope, send: (requestId: string) => Promise<T>, opts: {
      /** A user can explicitly authorize a different operation while this original number remains under review. */
      replacePending?: (original: TradeRequestForReplacement) => Promise<boolean>;
      allowUnstoredStop?: boolean;
      /** Only for an explicit recheck of a lost, read-only chase verification. Never replace its number. */
      recheckChase?: (originalId: string) => Promise<boolean>;
      /** Recovery opened without a new-request confirmation. A replacement still needs explicit approval. */
      recoverOnly?: boolean;
      /** Recheck the preview after any asynchronous recovery and before recording a fresh request number. */
      beforeNewRequest?: () => void;
    } = {},
  ): Promise<TrackedAnswer<T>> {
    let current = records();
    const prior = active(current.list, scope.slot);
    const verifyCurrentStop = opts.allowUnstoredStop ? opts.replacePending : undefined;
    const settled = previousResult(scope, !prior, !!verifyCurrentStop);
    if (settled) {
      const { record, outcome } = settled;
      const verifyStop = !isOrderPreview(record) && verifyCurrentStop;
      if (!verifyStop || !await verifyStop({ ...record, settled: outcome.state === 'rejected' ? 'rejected' : 'accepted' })) {
        if (!verifyStop && !record.target && current.readable && !settled.cleanupPending) finished.delete(record.requestId);
        return { state: 'recovered', request: record, acceptance: finalAcceptance(settled) };
      }
      current = records();
      if (active(current.list, scope.slot) || previousResult(scope, true, true) !== settled) {
        throw new Error('原请求状态已变化，请核对当前操作。');
      }
    } else if (prior) {
      let acceptance: KnownAcceptance | undefined;
      try { acceptance = await recover(prior); }
      catch (error) {
        if (error instanceof TradeRequestPending && error.state === 'unknown' && scope.domain === 'execution'
          && scope.operation === 'confirm-not-created' && prior.domain === scope.domain && prior.operation === scope.operation
          && opts.recheckChase && await opts.recheckChase(prior.requestId)) {
          if (active(records().list, scope.slot)?.requestId !== prior.requestId) throw new Error('原号已变化，请刷新核对');
          opts.beforeNewRequest?.();
          // An authentication challenge on this read cannot discard the earlier unknown request.
          let value: T;
          try { value = await send(prior.requestId); }
          catch (cause) { return { state: 'recovered', request: prior, acceptance: await recover(prior, cause) }; }
          finish(prior, { state: 'acknowledged', requestId: prior.requestId });
          return { state: 'submitted', value };
        }
        if (!(error instanceof TradeRequestPending) || !opts.replacePending || !await opts.replacePending(prior)) throw error;
        current = records();
        if (active(current.list, scope.slot)?.requestId !== prior.requestId) {
          throw new Error('原请求状态已变化，请核对当前操作。');
        }
      }
      if (acceptance) return { state: 'recovered', request: prior, acceptance };
    } else {
      if (opts.recoverOnly) throw new Error('原请求状态已变化，请核对当前操作。');
      if (!current.readable && !opts.allowUnstoredStop) throw unreadable();
    }

    opts.beforeNewRequest?.();
    const record = { ...scope, requestId: tradeRequestIdForDomain(scope.domain, makeId()) };
    const retain = (item: PendingTradeRequest): PendingTradeRequest =>
      prior?.requestId === item.requestId ? { ...item, retained: true } : item;
    try {
      if (!current.readable) throw unreadable();
      save([...current.list.map(retain), record]);
      if (!pendingTradeRequests(storage().getItem(STORAGE_KEY)).some(item => item.requestId === record.requestId)) throw new Error();
    } catch {
      if (!opts.allowUnstoredStop) throw new Error('无法保存请求编号，操作尚未发送。');
    }
    if (prior) pending.set(prior.requestId, retain(prior));
    if (settled) finished.delete(settled.record.requestId);
    pending.set(record.requestId, record);
    notify();
    return dispatch(record, send, prior);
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
      const { list, readable, stored } = records();
      if (!readable) throw unreadable();
      if (stored.some(item => item.requestId === record.requestId) || settledIds.has(record.requestId)) return;
      const retained = { ...record, retained: true as const };
      save([...list.filter(item => item.requestId !== record.requestId), retained]);
      pending.set(record.requestId, retained);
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


export const tradeRequests = createTradeRequestTracker({ storage: () => loginStorage(sessionStorage) });
