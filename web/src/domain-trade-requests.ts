import type { TradeRequestDomain, TradeRequestRejectionCode, TradeRequestResolution } from '../../src/trade-request.ts';
import { legacyReviewed, validSessionScope, tradeSession } from './shared/trade-session.ts';
export { validSessionScope } from './shared/trade-session.ts';
import { ApiError } from './api.ts';
import { isPreDispatchAuthRejection } from './shared/pre-dispatch-rejection.ts';
import { newRequestId } from './shared/request-ids.ts';
import { readTradeRequest as readSharedTradeRequest } from './shared/trade-request-client.ts';

export class DomainTradeRejectedError extends Error {
  readonly requestId: string;
  readonly rejectionCode: TradeRequestRejectionCode;
  readonly detail: string | undefined;
  readonly status: number | undefined;
  readonly code: string | undefined;
  constructor(
    requestId: string,
    rejectionCode: TradeRequestRejectionCode,
    detail?: string,
    status?: number,
    code?: string,
  ) {
    const base = `原请求 ${requestId} 已被拒绝，未派发。`;
    super(detail ? `${base}${detail}` : base);
    this.name = 'DomainTradeRejectedError';
    this.requestId = requestId;
    this.rejectionCode = rejectionCode;
    this.detail = detail;
    this.status = status;
    this.code = code;
  }
}

// The retired ASTER pairs' `aster-gtx` and retired `cex-wick` domains are gone: their session keys are never read again,
// so any leftover original there is dropped with the tab and blocks nothing.
type Domain = Extract<TradeRequestDomain, 'apyx' | 'options' | 'mev' | 'exdiv-arb' | 'crossex'>;
export type PendingDomainRequest = {
  operation: string; requestId: string; stopTarget?: string; retained?: boolean; volatile?: boolean;
  sessionScope?: string; targetKey?: string; reviewEvidence?: string;
};
export interface ScopedTradeStop {
  target: string;
  current: () => Promise<boolean>;
  visible: () => boolean;
  confirm: (originalId: string | undefined) => Promise<boolean>;
  confirmFirst?: boolean;
  checkFirst?: boolean;
}
type DomainWrite<T> = {
  accepts: (reply: T) => boolean;
  /** 新号已保存，尚未调用 send。同步复查失败时抛错，不能把已发请求当成未发。 */
  beforeSend?: () => undefined;
  stop?: ScopedTradeStop;
  targetKey?: string;
  /** Only the two explicitly confirmed STRC ledger reads can repeat, under their original id. */
  reviewEvidence?: string;
  sessionScope?: string;
};
type DomainWriteResult<T> = { state: 'submitted'; value: T } | { state: 'recovered'; requestId: string } | { state: 'cancelled' };
const events = new EventTarget();
const pendingInPage = new Map<string, string>();
const volatileScopes = new Set<string>();
const key = (domain: Domain): string => `tp:pending-trade:v1:${location.pathname}:${domain}`;

function readPending(domain: Domain, allowMemory: boolean): string {
  const address = key(domain), remembered = pendingInPage.get(address);
  try {
    const stored = sessionStorage.getItem(address) ?? '[]';
    if (volatileScopes.has(address) && remembered !== undefined) return remembered;
    if (remembered !== undefined && remembered !== stored) {
      const entries = parsePendingTradeRequests(stored);
      const storedIds = new Set(entries.map(entry => entry.requestId));
      const missing = parsePendingTradeRequests(remembered).filter(item => !storedIds.has(item.requestId));
      if (missing.length) {
        const combined = JSON.stringify([...entries, ...missing.map(item => ({ ...item, volatile: true }))]);
        pendingInPage.set(address, combined);
        volatileScopes.add(address);
        return combined;
      }
    }
    pendingInPage.set(address, stored);
    return stored;
  } catch (error) {
    if (!allowMemory) throw error;
    return remembered ?? '[]';
  }
}

export const pendingTradeRequests = (domain: Domain): string => readPending(domain, true);

// Unscoped originals predate login isolation. They may be checked only against
// the server's authenticated reader and never acquire another login's authority.
const matchesSession = (domain: Domain, item: PendingDomainRequest, scope?: string) =>
  domain === 'crossex' ? validSessionScope(scope) && (!item.sessionScope || item.sessionScope === scope)
    : item.sessionScope === scope || (!item.sessionScope && !!scope && !reviewedLegacy(scope, item.requestId));
function reviewedLegacy(scope: string, id: string) {
  try { return legacyReviewed(sessionStorage, scope, id); } catch { return false; }
}
const currentScope = (domain: Domain, scope?: string) => domain === 'crossex' ? scope : scope ?? tradeSession();

export const sessionPending = (domain: Domain, scope = currentScope(domain)) =>
  parsePendingTradeRequests(pendingTradeRequests(domain)).filter(item => matchesSession(domain, item, scope));

// Legacy originals have no ownership evidence. Conservatively block the first login
// that encounters them. If storage fails they stay unscoped and continue to block.
export function scopeLegacyCrossEx(scope: string) {
  if (!validSessionScope(scope)) return;
  try {
    const pending = parsePendingTradeRequests(readPending('crossex', false));
    if (pending.some(item => !item.sessionScope)) {
      storePending('crossex', pending.map(item => item.sessionScope ? item : { ...item, sessionScope: scope }));
    }
  } catch { /* preserve the original IDs, including any memory-only stop requests */ }
}

export function parsePendingTradeRequests(raw: string): PendingDomainRequest[] {
  try {
    const value: unknown = JSON.parse(raw);
    if (!Array.isArray(value)) return [];
    return value.flatMap(item => typeof item?.operation === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(item.operation)
      && typeof item.requestId === 'string' && /^[0-9a-f-]{36}$/i.test(item.requestId)
      ? [{ operation: item.operation, requestId: item.requestId,
        ...(validSessionScope(item.sessionScope) ? { sessionScope: item.sessionScope } : {}),
        ...(validSessionScope(item.reviewEvidence) ? { reviewEvidence: item.reviewEvidence } : {}),
        ...(typeof item.targetKey === 'string' ? { targetKey: item.targetKey } : {}),
        ...(typeof item.stopTarget === 'string' ? { stopTarget: item.stopTarget } : {}),
        ...(item.retained === true ? { retained: true } : {}),
        ...(item.volatile === true ? { volatile: true } : {}) }] : []);
  } catch { return []; }
}

export function watchPendingTradeRequests(domain: Domain, listener: () => void): () => void {
  events.addEventListener(domain, listener);
  return () => events.removeEventListener(domain, listener);
}

function storePending(domain: Domain, pending: PendingDomainRequest[], allowVolatile = false): void {
  const address = key(domain);
  const serialized = JSON.stringify(pending.map(({ volatile: _local, ...item }) => item));
  try {
    if (pending.length) sessionStorage.setItem(address, serialized);
    else sessionStorage.removeItem(address);
    if ((sessionStorage.getItem(address) ?? '[]') !== serialized) throw new Error('请求编号未保存');
    pendingInPage.set(address, serialized);
    volatileScopes.delete(address);
  } catch (error) {
    if (!allowVolatile) throw error;
    pendingInPage.set(address, JSON.stringify(pending.map(item => ({ ...item, volatile: true }))));
    volatileScopes.add(address);
  }
  events.dispatchEvent(new Event(domain));
}

export function acknowledgeTradeRequest(domain: Domain, requestId: string, sessionScope = currentScope(domain)): boolean {
  try {
    storePending(domain, parsePendingTradeRequests(pendingTradeRequests(domain)).filter(item =>
      item.requestId !== requestId || !matchesSession(domain, item, sessionScope)), volatileScopes.has(key(domain)));
    return true;
  } catch { return false; }
}

export function readTradeRequest(domain: TradeRequestDomain, operation: string, requestId: string, signal?: AbortSignal): Promise<TradeRequestResolution> {
  return readSharedTradeRequest(domain, operation, requestId, { signal, timeoutMs: 12_000 });
}

export function hasPendingDomainTrade(domain: Domain, operation: string, targetKey?: string): boolean {
  return sessionPending(domain).some(item => !item.retained && item.operation === operation
    && (!targetKey || !(item.targetKey ?? item.stopTarget) || (item.targetKey ?? item.stopTarget) === targetKey));
}

export const confirmedDomainTrade = (id: string): string => `已按原号 ${id} 核实受理，请查看当前业务状态。`;

export function scopedStopQuestion(originalId: string | undefined, question: string): string {
  return originalId === undefined ? question
    : `原请求 ${originalId} 的受理结果未知。已重新核对当前目标。确认后将发送一次新的停发请求，原编号继续保留。\n\n${question}`;
}

function discardPreDispatch(
  domain: Domain,
  requestId: string,
  original: PendingDomainRequest | undefined,
  sessionScope?: string,
): void {
  try {
    const next = parsePendingTradeRequests(pendingTradeRequests(domain))
      .filter(item => item.requestId !== requestId || !matchesSession(domain, item, sessionScope))
      .map(item => {
        if (original && !original.retained && item.requestId === original.requestId && matchesSession(domain, item, sessionScope)) {
          const { retained: _drop, ...rest } = item;
          return rest;
        }
        return item;
      });
    storePending(domain, next, volatileScopes.has(key(domain)));
  } catch {
    acknowledgeTradeRequest(domain, requestId, sessionScope);
  }
}

async function resolveOriginal(domain: Domain, request: PendingDomainRequest, sessionScope?: string, cause?: unknown) {
  const answer = await readTradeRequest(domain, request.operation, request.requestId)
    .catch(() => ({ state: 'unavailable' as const }));
  if (answer.state === 'accepted' || answer.state === 'rejected') {
    acknowledgeTradeRequest(domain, request.requestId, sessionScope);
  }
  if (answer.state === 'rejected') {
    const businessRefusal = cause instanceof ApiError && cause.status >= 400 && cause.status < 500
      ? cause.message.trim() || undefined
      : undefined;
    throw new DomainTradeRejectedError(
      request.requestId,
      answer.code,
      businessRefusal,
      businessRefusal ? (cause as ApiError).status : undefined,
      businessRefusal ? (cause as ApiError).code : undefined,
    );
  }
  return answer.state;
}

function pendingError(id: string, cause?: unknown): Error {
  const detail = cause instanceof Error ? `（${cause.message}）` : '';
  return new Error(`仍在核对原请求 ${id}，请查看交易回执${detail}`);
}

/** A follow-up write always has a new ID and requires an explicit, freshly checked scope. */
export async function submitDomainTrade<T>(
  domain: Domain, operation: string, send: (requestId: string) => Promise<T>, options: DomainWrite<T>,
): Promise<DomainWriteResult<T>> {
  const { stop, targetKey } = options;
  const sessionScope = currentScope(domain, options.sessionScope);
  if (domain !== 'crossex' && sessionScope !== undefined && !validSessionScope(sessionScope)) throw new Error('尚未核实登录，请刷新页面');
  if (domain === 'crossex' && !validSessionScope(sessionScope)) throw new Error('尚未核实 CrossEx 会话，请刷新页面');
  const read = () => {
    try {
      const raw = readPending(domain, stop !== undefined);
      const parsed = parsePendingTradeRequests(raw);
      const stored: unknown = JSON.parse(raw);
      if (!Array.isArray(stored) || stored.length !== parsed.length) throw new Error('请求记录损坏');
      return parsed;
    }
    catch { throw new Error('浏览器无法读取原请求编号，本次未提交'); }
  };
  const outstanding = (records: PendingDomainRequest[]) => records.find(item => item.operation === operation
    && matchesSession(domain, item, sessionScope)
    && (!item.retained || !stop) && (!stop || item.stopTarget === stop.target)
    && (!targetKey || !item.targetKey || item.targetKey === targetKey));
  const records = read();
  const original = outstanding(records);
  const reviewEvidence = domain === 'apyx' && (operation === 'review-strc' || operation === 'fl-review-strc')
    && !stop && targetKey && validSessionScope(options.reviewEvidence) ? options.reviewEvidence : undefined;
  let retryReview = false;
  if (original) {
    const state = await resolveOriginal(domain, original, sessionScope);
    if (state === 'accepted') return { state: 'recovered', requestId: original.requestId };
    const canRequestStop = stop && (state === 'unknown' || state === 'unavailable');
    retryReview = state === 'unknown' && !!reviewEvidence && !!sessionScope && original.sessionScope === sessionScope
      && original.targetKey === targetKey && original.reviewEvidence === reviewEvidence;
    if (!canRequestStop && !retryReview) throw pendingError(original.requestId);
  }
  if (stop) {
    const current = () => (original || stop.checkFirst) ? stop.current() : stop.visible();
    if (!await current()) throw new Error('停发目标已变化，请核对当前状态');
    if (original || stop.confirmFirst) {
      if (!await stop.confirm(original?.requestId)) return { state: 'cancelled' };
      if (!await current()) throw new Error('停发目标已变化，请核对当前状态');
    }
  }

  const pending = read();
  if (outstanding(pending)?.requestId !== original?.requestId) throw new Error('原请求状态已变化，请核对交易回执');
  const requestId = retryReview ? original!.requestId : newRequestId();
  const request: PendingDomainRequest = {
    operation, requestId, ...(reviewEvidence ? { reviewEvidence } : {}), ...(stop ? { stopTarget: stop.target } : {}),
    ...(sessionScope ? { sessionScope } : {}), ...(targetKey ? { targetKey } : {}),
  };
  const retained = pending.map(item => item.requestId === original?.requestId && matchesSession(domain, item, sessionScope) ? { ...item, retained: true } : item);
  try { if (!retryReview) storePending(domain, [...retained, request], stop !== undefined); }
  catch { throw new Error('浏览器无法保存请求编号，本次未提交'); }
  try { options.beforeSend?.(); }
  catch (error) {
    if (!retryReview) discardPreDispatch(domain, requestId, original, sessionScope);
    throw error;
  }
  try {
    const reply = await send(requestId);
    if (!options.accepts(reply)) throw new Error('应答缺少可核对的操作结果');
    acknowledgeTradeRequest(domain, requestId, sessionScope);
    return { state: 'submitted', value: reply };
  } catch (error) {
    if (isPreDispatchAuthRejection(error)) {
      if (!retryReview) discardPreDispatch(domain, requestId, original, sessionScope);
      throw error;
    }
    // An intermediary can return a 4xx after the write reached the authoritative executor.
    const state = await resolveOriginal(domain, request, sessionScope, error);
    if (state === 'accepted') return { state: 'recovered', requestId };
    events.dispatchEvent(new Event(domain));
    throw pendingError(requestId, error);
  }
}
