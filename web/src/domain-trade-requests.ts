import {
  TRADE_REQUEST_STATUS_PATH, TRADE_REQUEST_VERSION, tradeRequestResolution,
  type TradeRequestDomain, type TradeRequestResolution,
} from '../../src/trade-request.ts';
import { api } from './api.ts';
import { newRequestId } from './request-ids.ts';

type Domain = Extract<TradeRequestDomain, 'aster-gtx' | 'aster-wick' | 'apyx' | 'options' | 'ondo' | 'mev'>;
export type PendingDomainRequest = {
  operation: string; requestId: string; stopTarget?: string; previewId?: string; retained?: boolean; volatile?: boolean;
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
  stop?: ScopedTradeStop;
  preview?: { id: string; current: () => Promise<boolean>; confirm: (originalId: string | undefined) => Promise<boolean> };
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

export function parsePendingTradeRequests(raw: string): PendingDomainRequest[] {
  try {
    const value: unknown = JSON.parse(raw);
    if (!Array.isArray(value)) return [];
    return value.flatMap(item => typeof item?.operation === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(item.operation)
      && typeof item.requestId === 'string' && /^[0-9a-f-]{36}$/i.test(item.requestId)
      ? [{ operation: item.operation, requestId: item.requestId,
        ...(typeof item.stopTarget === 'string' ? { stopTarget: item.stopTarget } : {}),
        ...(typeof item.previewId === 'string' ? { previewId: item.previewId } : {}),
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

export function acknowledgeTradeRequest(domain: Domain, requestId: string): boolean {
  try {
    storePending(domain, parsePendingTradeRequests(pendingTradeRequests(domain)).filter(item => item.requestId !== requestId), volatileScopes.has(key(domain)));
    return true;
  } catch { return false; }
}

export async function readTradeRequest(domain: TradeRequestDomain, operation: string, requestId: string, signal?: AbortSignal): Promise<TradeRequestResolution> {
  const query = new URLSearchParams({ domain, operation, requestId });
  const answer = await api<Record<string, unknown>>(`${TRADE_REQUEST_STATUS_PATH}?${query}`, { signal, timeoutMs: 12_000 });
  if (answer?.version !== TRADE_REQUEST_VERSION || answer.domain !== domain || answer.operation !== operation || answer.requestId !== requestId) {
    return { state: 'unavailable' };
  }
  return tradeRequestResolution(answer);
}

export function hasPendingDomainTrade(domain: Domain, operation: string): boolean {
  return parsePendingTradeRequests(pendingTradeRequests(domain)).some(item => item.operation === operation);
}

export const confirmedDomainTrade = (id: string): string => `已按原号 ${id} 核实受理，请查看当前业务状态。`;

export function scopedStopQuestion(originalId: string | undefined, question: string): string {
  return originalId === undefined ? question
    : `原请求 ${originalId} 的受理结果未知。已重新核对当前目标。确认后将发送一次新的停发请求，原编号继续保留。\n\n${question}`;
}

async function resolveOriginal(domain: Domain, request: PendingDomainRequest) {
  const answer = await readTradeRequest(domain, request.operation, request.requestId)
    .catch(() => ({ state: 'unavailable' as const }));
  if (answer.state === 'accepted' || answer.state === 'rejected') {
    acknowledgeTradeRequest(domain, request.requestId);
  }
  if (answer.state === 'rejected') throw new Error(`原请求 ${request.requestId} 已被拒绝，未派发。`);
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
  const { stop, preview } = options;
  const read = () => {
    try { return parsePendingTradeRequests(readPending(domain, stop !== undefined)); }
    catch { throw new Error('浏览器无法读取原请求编号，本次未提交'); }
  };
  const outstanding = (records: PendingDomainRequest[]) => records.find(item => item.operation === operation
    && (!item.retained || (!stop && !preview)) && (!stop || item.stopTarget === stop.target));
  const records = read();
  const samePreview = preview ? records.find(item => item.operation === operation && item.previewId === preview.id) : undefined;
  const original = samePreview ?? outstanding(records);
  if (original) {
    const state = await resolveOriginal(domain, original);
    if (state === 'accepted') return { state: 'recovered', requestId: original.requestId };
    const canRequestStop = stop && (state === 'unknown' || state === 'unavailable');
    const canConfirmPreview = preview && state === 'unknown' && preview.id !== original.previewId;
    if (!canRequestStop && !canConfirmPreview) throw pendingError(original.requestId);
  }
  if (stop) {
    const current = () => (original || stop.checkFirst) ? stop.current() : stop.visible();
    if (!await current()) throw new Error('停发目标已变化，请核对当前状态');
    if (original || stop.confirmFirst) {
      if (!await stop.confirm(original?.requestId)) return { state: 'cancelled' };
      if (!await current()) throw new Error('停发目标已变化，请核对当前状态');
    }
  }
  if (preview) {
    if (!await preview.current()) throw new Error('预览已过期或配对状态已变化，请重新预览');
    if (!await preview.confirm(original?.requestId)) return { state: 'cancelled' };
    if (!await preview.current()) throw new Error('预览已过期或配对状态已变化，请重新预览');
  }

  const pending = read();
  if (outstanding(pending)?.requestId !== original?.requestId) throw new Error('原请求状态已变化，请核对交易回执');
  const requestId = newRequestId();
  const request: PendingDomainRequest = {
    operation, requestId, ...(stop ? { stopTarget: stop.target } : {}), ...(preview ? { previewId: preview.id } : {}),
  };
  const retained = pending.map(item => item.requestId === original?.requestId ? { ...item, retained: true } : item);
  try { storePending(domain, [...retained, request], stop !== undefined); }
  catch { throw new Error('浏览器无法保存请求编号，本次未提交'); }
  try {
    const reply = await send(requestId);
    if (!options.accepts(reply)) throw new Error('应答缺少可核对的操作结果');
    acknowledgeTradeRequest(domain, requestId);
    return { state: 'submitted', value: reply };
  } catch (error) {
    // An intermediary can return a 4xx after the write reached the authoritative executor.
    const state = await resolveOriginal(domain, request);
    if (state === 'accepted') return { state: 'recovered', requestId };
    events.dispatchEvent(new Event(domain));
    throw pendingError(requestId, error);
  }
}
