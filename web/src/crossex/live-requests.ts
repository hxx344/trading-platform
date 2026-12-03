// 改编自工作台 modules/crossex/src/live-requests.ts（提交 7745181）：查询地址改为 /api/crossex/requests/<编号>，错误文字取本服务的 message 字段；
// 失败应答抛出带状态码的 ApiError，401 时页面直接提示重新登录。
import { ApiError } from '../api.ts';
import { readTradeRequest } from '../domain-trade-requests.ts';
import { orderIsTerminal } from './live-display.ts';
import { CROSSEX_API } from './crossex-api.ts';
import { verifiedAccountSnapshot } from './freshness.ts';
import type { LiveView } from './live-types.ts';

export type CancelTarget = { accountId: string; exchange: string; orderId: string };
export type PendingRequest = { version: 1; id: string; kind: 'confirm' | 'cancel'; orderId?: string; contract?: 1; target?: CancelTarget };
type StoredNumberedRequest = PendingRequest & { settled?: true };
type RequestStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
const validId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_.:-]{8,128}$/.test(value);
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const identityPart = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 256 && value === value.trim();
const CONFIRM_STATES = ['completed', 'pending', 'partial', 'failed'];
const LEG_STATES = new Set(['NEW', 'OPEN', 'PARTIALLY_FILLED', 'FILLED', 'CANCELLED', 'CANCELED', 'FAIL', 'REJECT', 'REJECTED', 'EXPIRED', 'UNSENT']);

const knownConfirmation = (result: Record<string, unknown>) => CONFIRM_STATES.includes(String(result.state)) &&
  Array.isArray(result.legs) && result.legs.length > 0 && result.legs.every(leg => record(leg) && typeof leg.status === 'string' && LEG_STATES.has(leg.status.toUpperCase()));

export function requestStorageKey(pathname: string) { return 'gate-crossex:pending:v1:' + pathname; }

function parsePendingRequest(value: unknown): PendingRequest {
  if (!record(value) || value.version !== 1 || !validId(value.id) || value.kind !== 'confirm' && value.kind !== 'cancel' ||
      value.orderId !== undefined && !identityPart(value.orderId) || value.contract !== undefined && value.contract !== 1) {
    throw new Error('无法读取 CrossEx 原请求编号');
  }
  let target: CancelTarget | undefined;
  if (value.target !== undefined) {
    const { target: entry } = value;
    if (value.contract !== 1 || value.kind !== 'cancel' || !record(entry) || !identityPart(entry.accountId) || !identityPart(entry.exchange) || !identityPart(entry.orderId)) {
      throw new Error('无法读取 CrossEx 撤单身份');
    }
    target = { accountId: entry.accountId, exchange: entry.exchange, orderId: entry.orderId };
  }
  return { version: 1, id: value.id, kind: value.kind, ...(value.orderId !== undefined ? { orderId: value.orderId } : {}),
    ...(value.contract === 1 ? { contract: 1 } : {}), ...(target ? { target } : {}) };
}

export function readPendingRequest(storage: RequestStorage | null, key: string): PendingRequest | null {
  try {
    const raw = storage?.getItem(key);
    return raw == null ? null : parsePendingRequest(JSON.parse(raw));
  } catch { return null; }
}

/** Store only operation identity, never credentials, account data or order inputs. */
export function writePendingRequest(storage: RequestStorage | null, key: string, value: PendingRequest | null, projection = false): boolean {
  try {
    if (!storage) return false;
    if (value) storage.setItem(key, JSON.stringify({ version: 1, id: value.id, kind: value.kind, ...(value.orderId ? { orderId: value.orderId } : {}),
      ...(value.contract === 1 ? { contract: 1 } : {}), ...(projection ? { projection: 1 } : {}) }));
    else storage.removeItem(key);
    return true;
  } catch { return false; }
}

export function samePendingRequest(left: PendingRequest, right: PendingRequest): boolean {
  return left.id === right.id && left.kind === right.kind && left.contract === right.contract;
}

/** Keep the legacy slot for v0.166.2. With no legacy request, project one numbered request there for rollback. */
export function createPendingRequestStore(storage: RequestStorage | null, key: string) {
  const numberedKey = `${key}:numbered`;
  const readHead = () => {
    const raw = storage!.getItem(key);
    if (raw === null) return null;
    const value: unknown = JSON.parse(raw);
    return { request: parsePendingRequest(value), projected: record(value) && value.contract === 1 && value.projection === 1 };
  };
  const readNumbered = (): StoredNumberedRequest[] => {
    const raw = storage!.getItem(numberedKey);
    if (raw === null) return [];
    const values: unknown = JSON.parse(raw);
    if (!Array.isArray(values)) throw new Error('无法读取 CrossEx 原请求列表');
    return values.map((value: unknown) => {
      const request = parsePendingRequest(value);
      if (request.contract !== 1 || !record(value) || value.settled !== undefined && value.settled !== true) {
        throw new Error('CrossEx 原请求列表版本不符');
      }
      return value.settled === true ? { ...request, settled: true } : request;
    });
  };
  const saveNumbered = (requests: StoredNumberedRequest[]) => {
    if (requests.length) storage!.setItem(numberedKey, JSON.stringify(requests));
    else storage!.removeItem(numberedKey);
  };
  const load = () => {
    let head: ReturnType<typeof readHead> | undefined, numbered: StoredNumberedRequest[] | undefined;
    if (storage) {
      try { head = readHead(); } catch { /* The numbered list may still be readable. */ }
      try { numbered = readNumbered(); } catch { /* Keep any readable legacy record. */ }
    }
    return { head, numbered };
  };
  // The old UI could clear a cancel by looking at its order row. The projection supplies only its request identity.
  const project = (request: PendingRequest | undefined) => writePendingRequest(storage, key, request
    ? { version: 1, id: request.id, kind: request.kind, contract: 1 } : null, true);
  const olderNumberedHead = (head: ReturnType<typeof readHead>, numbered: StoredNumberedRequest[]) =>
    head?.request.contract === 1 && !head.projected && !numbered.some(item => item.settled && samePendingRequest(item, head.request))
      ? head.request : null;
  const preserveNumberedHead = (request: PendingRequest, numbered: StoredNumberedRequest[]): StoredNumberedRequest[] => {
    const saved = numbered.some(item => samePendingRequest(item, request)) ? numbered : [request, ...numbered];
    if (saved !== numbered) saveNumbered(saved);
    project(request);
    return saved;
  };
  const syncProjection = (head: ReturnType<typeof readHead> | undefined, numbered: StoredNumberedRequest[]) => {
    if (head === undefined) return;
    const pending = numbered.filter(item => !item.settled);
    const settledHead = head && numbered.some(item => item.settled && samePendingRequest(item, head.request));
    // Only replace a known settled identity. An unmarked slot may belong to the rolled-back UI.
    if ((settledHead || !head && pending.length > 0) && !project(pending[0])) return;
    if (pending.length !== numbered.length) {
      try { saveNumbered(pending); } catch { /* The next sync can clean up the settlement markers. */ }
    }
  };
  return {
    read() {
      const { head, numbered } = load();
      const requests: PendingRequest[] = numbered?.filter(item => !item.settled) ?? [];
      // An interrupted projection before the numbered record is written never reaches POST.
      if (head && (!head.projected || !numbered) && !numbered?.some(item => samePendingRequest(item, head.request))) requests.unshift(head.request);
      return { requests, readable: head !== undefined && numbered !== undefined,
        projectionPending: numbered?.filter(item => item.settled).map(item => item.id) ?? [] };
    },
    syncRollbackSlot() {
      const { head, numbered } = load();
      if (head === undefined || !numbered) return;
      try {
        const previous = olderNumberedHead(head, numbered);
        syncProjection(head, previous ? preserveNumberedHead(previous, numbered) : numbered);
      } catch { /* Preserve the old singleton if the numbered list could not be written. */ }
    },
    add(request: PendingRequest) {
      const { head, numbered } = load();
      if (head === undefined || !numbered || request.contract !== 1) return false;
      try {
        const next = parsePendingRequest(request);
        const previous = olderNumberedHead(head, numbered);
        const requests = previous ? preserveNumberedHead(previous, numbered) : numbered;
        const needsProjection = !head || head.projected && !requests.some(item => samePendingRequest(item, head.request));
        const firstPending = requests.find(item => !item.settled);
        if (needsProjection && !project(firstPending ?? next)) return false;
        try { saveNumbered([...requests, next]); }
        catch { if (needsProjection && !firstPending) project(undefined); return false; }
        return true;
      } catch { return false; }
    },
    remove(request: PendingRequest) {
      const { head, numbered } = load();
      const matchingHead = head && samePendingRequest(head.request, request) ? head.request : null;
      if (request.contract !== 1 || !numbered) {
        if (matchingHead) return project(numbered?.find(item => !item.settled));
        return head !== undefined && numbered !== undefined;
      }
      const index = numbered.findIndex(item => samePendingRequest(item, request));
      const original = numbered[index] ?? matchingHead;
      if (!original) return true;
      // Record the authority's verdict before attempting the separate old-slot write.
      if (!numbered[index]?.settled) {
        const settled = { ...original, settled: true as const };
        if (index < 0) numbered.push(settled);
        else numbered[index] = settled;
        try { saveNumbered(numbered); } catch { return false; }
      }
      syncProjection(head, numbered);
      return true;
    },
  };
}

export async function readRequestStatus(pending: PendingRequest, fetcher: typeof fetch = fetch): Promise<unknown> {
  const response = await fetcher(`${CROSSEX_API}/requests/` + encodeURIComponent(pending.id), { method: 'GET', cache: 'no-store', credentials: 'same-origin', signal: AbortSignal.timeout(30_000) });
  const data: unknown = await response.json();
  if (!response.ok) throw new ApiError(record(data) && typeof data.message === 'string' ? data.message : record(data) && typeof data.error === 'string' ? data.error : '原请求状态查询未完成，请继续查询。',
    response.status, record(data) && typeof data.code === 'string' ? data.code : undefined, data);
  return data;
}

export async function readScopedRequestStatus(pending: PendingRequest, signal?: AbortSignal): Promise<ReturnType<typeof resolveRequestStatus>> {
  const response = await readTradeRequest('crossex', pending.kind, pending.id, signal);
  if (response.state === 'rejected') return { resolved: true, notSubmitted: true };
  if (response.state !== 'accepted' || response.result.state !== 'available') return { resolved: false, notSubmitted: false };
  const result = response.result.value;
  if (!record(result) || typeof result.status !== 'string') return { resolved: false, notSubmitted: false };
  const reference = response.receipt.reference;
  if (pending.kind === 'confirm' && reference.kind === 'crossex-execution') {
    return { resolved: CONFIRM_STATES.includes(result.status), notSubmitted: false };
  }
  if (pending.kind === 'cancel' && reference.kind === 'crossex-order') {
    return { resolved: orderIsTerminal(result.status), notSubmitted: result.status === 'UNSENT', orderId: reference.id };
  }
  return { resolved: false, notSubmitted: false };
}

export function resolveRequestStatus(pending: PendingRequest, data: unknown): { resolved: boolean; notSubmitted: boolean; orderId?: string } {
  if (!record(data)) return { resolved: false, notSubmitted: false };
  if (data.requestStatus === 'not_submitted' && data.requestId === pending.id) return { resolved: true, notSubmitted: true };
  if (data.requestStatus !== 'submitted' || data.kind !== pending.kind || !record(data.result)) return { resolved: false, notSubmitted: false };
  const result = data.result;
  if (typeof result.requestId !== 'string' || result.requestId !== pending.id) return { resolved: false, notSubmitted: false };
  if (pending.kind === 'confirm') return { resolved: knownConfirmation(result), notSubmitted: false };
  const order = record(result.order) ? result.order : null;
  const orderId = typeof order?.id === 'string' ? order.id : typeof result.orderId === 'string' ? result.orderId : undefined;
  return { resolved: !!order && orderIsTerminal(String(order.status)), notSubmitted: false, ...(orderId ? { orderId } : {}) };
}

/** Legacy execution rows carry the original number, including when a new login cannot query the old session's receipt. */
export function hasKnownLegacyConfirmation(pending: PendingRequest, live: LiveView, now: number): boolean {
  return !pending.contract && pending.kind === 'confirm' && verifiedAccountSnapshot(live, now) &&
    live.executions.some(execution => execution.requestId === pending.id && execution.accountUid === live.connection.accountId &&
      execution.connectionVersion === live.connection.version && knownConfirmation(execution));
}
