import {
  TRADE_REQUEST_STATUS_PATH, TRADE_REQUEST_VERSION, tradeRequestResolution,
  type TradeRequestDomain, type TradeRequestResolution,
} from '../../src/trade-request.ts';
import { api } from './api.ts';
import { newRequestId } from './request-ids.ts';

type Domain = Extract<TradeRequestDomain, 'aster-gtx' | 'options' | 'ondo' | 'mev'>;
export type PendingDomainRequest = { operation: string; requestId: string; stopTarget?: string; volatile?: boolean };
const events = new EventTarget();
const volatilePending = new Map<string, string>();
const key = (domain: Domain): string => `tp:pending-trade:v1:${location.pathname}:${domain}`;

export function pendingTradeRequests(domain: Domain): string {
  const address = key(domain), memory = volatilePending.get(address);
  if (memory !== undefined) return memory;
  try { return sessionStorage.getItem(address) ?? '[]'; }
  catch { return '[]'; }
}

export function parsePendingTradeRequests(raw: string): PendingDomainRequest[] {
  try {
    const value: unknown = JSON.parse(raw);
    if (!Array.isArray(value)) return [];
    return value.flatMap(item => typeof item?.operation === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(item.operation)
      && typeof item.requestId === 'string' && /^[0-9a-f-]{36}$/i.test(item.requestId)
      ? [{ operation: item.operation, requestId: item.requestId,
        ...(typeof item.stopTarget === 'string' ? { stopTarget: item.stopTarget } : {}),
        ...(item.volatile === true ? { volatile: true } : {}) }] : []);
  } catch { return []; }
}

export function watchPendingTradeRequests(domain: Domain, listener: () => void): () => void {
  events.addEventListener(domain, listener);
  return () => events.removeEventListener(domain, listener);
}

function storePending(domain: Domain, pending: PendingDomainRequest[], allowVolatile = false): void {
  const address = key(domain);
  try {
    if (pending.length) sessionStorage.setItem(address, JSON.stringify(pending.map(({ volatile: _local, ...item }) => item)));
    else sessionStorage.removeItem(address);
    volatilePending.delete(address);
  } catch (error) {
    if (!allowVolatile) throw error;
    volatilePending.set(address, JSON.stringify(pending.map(item => ({ ...item, volatile: true }))));
  }
  events.dispatchEvent(new Event(domain));
}

export function acknowledgeTradeRequest(domain: Domain, requestId: string): boolean {
  try {
    storePending(domain, parsePendingTradeRequests(pendingTradeRequests(domain)).filter(item => item.requestId !== requestId), volatilePending.has(key(domain)));
    return true;
  } catch { return false; }
}

export async function readTradeRequest(domain: TradeRequestDomain, operation: string, requestId: string, signal?: AbortSignal): Promise<TradeRequestResolution> {
  const query = new URLSearchParams({ domain, operation, requestId });
  const answer = await api<Record<string, unknown>>(`${TRADE_REQUEST_STATUS_PATH}?${query}`, { signal, timeoutMs: 12_000 });
  if (answer.version !== TRADE_REQUEST_VERSION || answer.domain !== domain || answer.operation !== operation || answer.requestId !== requestId) {
    return { state: 'unavailable' };
  }
  return tradeRequestResolution(answer);
}

export function hasPendingDomainTrade(domain: Domain, operation: string): boolean {
  return parsePendingTradeRequests(pendingTradeRequests(domain)).some(item => item.operation === operation);
}

/** Keep the ID before sending. Later clicks with the same pending operation only request a status check. */
export async function submitDomainTrade<T>(domain: Domain, operation: string, send: (requestId: string) => Promise<T>, stopTarget?: string): Promise<T> {
  const pending = parsePendingTradeRequests(pendingTradeRequests(domain));
  const original = pending.find(item => item.operation === operation && (stopTarget === undefined || item.stopTarget === stopTarget));
  if (original) {
    events.dispatchEvent(new Event(domain));
    throw new Error(`仍在核对原请求 ${original.requestId}，请查看交易回执`);
  }
  const requestId = newRequestId();
  const stop = stopTarget === undefined ? {} : { stopTarget };
  try { storePending(domain, [...pending, { operation, requestId, ...stop }], stopTarget !== undefined); }
  catch { throw new Error('浏览器无法保存请求编号，本次未提交'); }
  try {
    const reply = await send(requestId);
    acknowledgeTradeRequest(domain, requestId);
    return reply;
  } catch (error) {
    // An intermediary can return a 4xx after the write reached the authoritative executor.
    events.dispatchEvent(new Event(domain));
    throw error;
  }
}
