// Field readers for venue answers. A malformed field throws a ShapeError; each call site decides what it means
// (read-failed for a read, uncertain for the answer to a write).
import { VenueError } from '../connector.ts';
import { cmp, decimal, type Sign } from '../decimal.ts';
import { isRecord } from './http.ts';

export class ShapeError extends Error {}
const shape = (message: string): never => { throw new ShapeError(message); };

export function record(value: unknown, name: string): Record<string, unknown> {
  return isRecord(value) ? value : shape(`${name}不是对象`);
}
export function list(value: unknown, name: string, limit = 5_000): unknown[] {
  return Array.isArray(value) && value.length <= limit ? value : shape(`${name}不是有效列表`);
}
export function amount(value: unknown, name: string, sign: Sign = 'positive'): string {
  if (typeof value !== 'string') return shape(`${name}缺失`);
  try { return decimal(value, sign); } catch { return shape(`${name}无效`); }
}
/** Absent, empty or zero means no price (nothing filled yet). */
export function optionalPrice(value: unknown, name: string): string | null {
  if (value === undefined || value === null || value === '') return null;
  const parsed = amount(value, name, 'nonnegative');
  return parsed === '0' ? null : parsed;
}
/**
 * A signed amount that may be written in exponent form ("-1.2e-05", as Bybit writes small cash flows), moved to plain
 * decimal as text, never through a double. Copied from the workbench bybitFundingAmount.
 */
export function cashAmount(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.length > 100) return shape(`${name}缺失或无效`);
  const match = /^([+-]?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d{1,3}))?$/.exec(value);
  if (!match) return shape(`${name}无效`);
  const exponent = Number(match[4] ?? 0), digits = match[2]! + (match[3] ?? ''), point = match[2]!.length + exponent;
  const integer = (point <= 0 ? '0' : digits.slice(0, point).padEnd(point, '0')).replace(/^0+(?=\d)/, '');
  const fraction = (point <= 0 ? '0'.repeat(-point) + digits : digits.slice(point)).replace(/0+$/, '');
  try { return decimal(`${match[1] === '-' ? '-' : ''}${integer}${fraction ? `.${fraction}` : ''}`, 'any'); } catch { return shape(`${name}无效`); }
}
/** Optional cash amount: empty is null, finite numbers are accepted, and fractional digits beyond 18 are truncated toward zero for display reads. */
export function optionalCash(value: unknown, name: string): string | null {
  if (value === undefined || value === null) return null;
  let text: string;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return shape(`${name}无效`);
    text = Object.is(value, -0) ? '0' : String(value);
  } else if (typeof value === 'string') {
    text = value.trim();
    if (text === '') return null;
  } else {
    return shape(`${name}无效`);
  }
  if (text.length > 100) return shape(`${name}无效`);
  const match = /^([+-]?)(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d{1,3}))?$/.exec(text);
  if (!match) return shape(`${name}无效`);
  const intPart = match[2] ?? '', fracPart = match[3] ?? match[4] ?? '';
  const exponent = Number(match[5] ?? 0), digits = intPart + fracPart;
  const firstNonZero = digits.search(/[1-9]/);
  if (firstNonZero < 0) return '0';
  const point = intPart.length + exponent;
  if (point - firstNonZero > 60) return shape(`${name}无效`);
  const integer = (point <= 0 ? '0' : digits.slice(0, point).padEnd(point, '0')).replace(/^0+(?=\d)/, '');
  const rawFraction = point <= 0
    ? (point <= -18 ? '' : ('0'.repeat(-point) + digits).slice(0, 18))
    : digits.slice(point, point + 18);
  const fraction = rawFraction.replace(/0+$/, '');
  try { return decimal(`${match[1] === '-' ? '-' : ''}${integer}${fraction ? `.${fraction}` : ''}`, 'any'); } catch { return shape(`${name}无效`); }
}
/** Optional positive cash amount: empty or non-positive values normalize to null for display prices. */
export function optionalPositiveCash(value: unknown, name: string): string | null {
  const parsed = optionalCash(value, name);
  return parsed !== null && cmp(parsed, '0') > 0 ? parsed : null;
}
export function millis(value: unknown, name: string): number {
  const parsed = typeof value === 'string' && /^\d{1,16}$/.test(value) ? Number(value) : value;
  return typeof parsed === 'number' && Number.isSafeInteger(parsed) && parsed > 0 && parsed < 8_640_000_000_000_000 ? parsed : shape(`${name}无效`);
}
/** Optional millisecond timestamp: accepts epoch ms (int/string) or ISO-8601 with offset; 0/empty returns null. */
export function optionalMillis(value: unknown, name: string): number | null {
  if (value === undefined || value === null || value === '' || value === 0 || value === '0') return null;
  if (typeof value === 'number' || (typeof value === 'string' && /^\d{1,16}$/.test(value.trim()))) {
    const parsed = typeof value === 'string' ? Number(value.trim()) : value;
    if (Number.isSafeInteger(parsed) && parsed > 0 && parsed < 8_640_000_000_000_000) return parsed;
    return shape(`${name}无效`);
  }
  if (typeof value === 'string' && /(?:Z|[+-]\d{2}:?\d{2})$/i.test(value.trim())) {
    const parsed = Date.parse(value.trim());
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return shape(`${name}无效`);
}
export function identifier(value: unknown, name: string): string {
  const parsed = typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? String(value) : value;
  return typeof parsed === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/.test(parsed) ? parsed : shape(`${name}无效`);
}
export function checkedOrderId(value: unknown, expected?: string | null): string {
  const id = identifier(value, '交易所订单号');
  if (expected != null && id !== expected) throw new ShapeError('回报与原交易所委托编号不一致');
  return id;
}
export const describe = (error: unknown): string => error instanceof Error ? error.message.slice(0, 160) : '未知错误';

/** Masks a live account UID or identifier for error/log output (`***1234`, or `***` when short/empty). */
export function maskAccountId(id: string | null | undefined): string {
  if (!id) return '***';
  const trimmed = id.trim();
  return trimmed.length > 4 ? `***${trimmed.slice(-4)}` : '***';
}

/** Waits on a shared single-flight promise while respecting this caller's AbortSignal (never leaks DOMException or unhandledRejection, L206). */
export function untilAborted<T>(flight: Promise<T>, signal: AbortSignal, message = '读取已取消'): Promise<T> {
  if (signal.aborted) {
    flight.catch(() => undefined);
    return Promise.reject(new VenueError('read-failed', message));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(new VenueError('read-failed', message));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    flight.then(
      value => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      error => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

/** passphrase: OKX only (docs/oil.md section 10); the other venues' keys never carry one. */
export interface LiveCredentials { apiKey: string; apiSecret: string; passphrase?: string }
/**
 * An OKX passphrase: 8–128 printable ASCII characters without spaces at either end (the workbench takes 8–128 of any
 * non-control text; a header value outside ASCII or with outer spaces could not be sent as typed).
 */
export const validPassphrase = (value: unknown): value is string => typeof value === 'string' && /^[\x21-\x7e](?:[\x20-\x7e]{6,126})[\x21-\x7e]$/.test(value);
/** Same rule as the production client: a key that cannot be a header value is refused before anything is sent. */
export const validCredentials = (value: LiveCredentials | null | undefined): boolean => typeof value?.apiKey === 'string' && /^[\x21-\x7e]{1,512}$/.test(value.apiKey)
  && typeof value.apiSecret === 'string' && value.apiSecret.trim() !== '' && value.apiSecret.length <= 1024 && !/[\r\n\0]/.test(value.apiSecret);
/** Stores an expiring cache entry with a hard cap so dynamic symbol reads stay bounded in memory. */
export function cacheBounded<V extends { expiresAt: number }>(
  map: Map<string, V>,
  key: string,
  value: V,
  currentTime: number,
  pinned?: ReadonlySet<string>,
  max = 256,
): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  if (map.size <= max) return;
  for (const [candidate, entry] of map) {
    if (!pinned?.has(candidate) && currentTime >= entry.expiresAt) map.delete(candidate);
  }
  for (const candidate of map.keys()) {
    if (map.size <= max) break;
    if (!pinned?.has(candidate)) map.delete(candidate);
  }
}

/** In hedge mode the position side alone says whether an order opens or closes: selling a long or buying a short closes. */
export const hedgeClose = (side: 'buy' | 'sell', positionSide: 'long' | 'short'): boolean => (positionSide === 'long') === (side === 'sell');

/** Compares full credential material (including optional passphrase) to detect rotation across async clock syncs. */
export function sameLiveCredentials(a: LiveCredentials, b: LiveCredentials): boolean {
  return a.apiKey === b.apiKey && a.apiSecret === b.apiSecret && (a.passphrase ?? '') === (b.passphrase ?? '');
}

/** Returns the first present non-zero timestamp value (treating '', 0, '0', null, undefined as absent, P2-20). */
export const firstTimestamp = (primary: unknown, fallback: unknown): unknown => (
  primary !== undefined && primary !== null && primary !== '' && primary !== 0 && primary !== '0' ? primary : fallback
);

/** Tracks seen pagination cursors across a multi-page listing so oscillating or stalled cursors fail fast (L093). */
export function createPageCursorGuard(
  duplicateMessage = '分页游标重复，无法确认读全',
  emptyPageMessage = '分页游标重复或空页仍有下一页',
): (next: string, pageItems?: number) => void {
  const seen = new Set<string>();
  return (next: string, pageItems?: number): void => {
    if (pageItems !== undefined && pageItems === 0) throw new ShapeError(emptyPageMessage);
    if (seen.has(next)) throw new ShapeError(duplicateMessage);
    seen.add(next);
  };
}

/**
 * Verifies a plain `{ code, msg }` refusal body carries no unexpected orderId, fill quantity, or mismatched client echo
 * before retrying a timestamp failure or treating a write failure as deterministically rejected (L039).
 */
export function isPlainCodeMsgRefusal(
  data: unknown,
  allowedEcho?: Readonly<Record<string, string | undefined>>,
): boolean {
  if (!isRecord(data) || !Object.hasOwn(data, 'code') || !Number.isSafeInteger(data.code)) return false;
  return Object.entries(data).every(([key, value]) => {
    if (key === 'code') return Number.isSafeInteger(value);
    if (key === 'msg') return typeof value === 'string';
    if (allowedEcho && Object.hasOwn(allowedEcho, key)) {
      const expected = allowedEcho[key];
      return expected !== undefined ? value === expected : value === '';
    }
    return false;
  });
}

/** Verifies a Bybit V5 refusal envelope contains no accepted orderId or execution evidence (L039). */
export function isBybitWriteRefusal(data: unknown, orderLinkId?: unknown): boolean {
  if (!isRecord(data) || !Object.hasOwn(data, 'retCode') || !Number.isSafeInteger(data.retCode)) return false;
  if (!Object.keys(data).every(key => ['retCode', 'retMsg', 'time', 'retExtInfo', 'result'].includes(key))) return false;
  if ((data.retMsg !== undefined && typeof data.retMsg !== 'string') || (data.time !== undefined && !Number.isSafeInteger(data.time))) return false;
  if (data.retExtInfo != null && (!isRecord(data.retExtInfo) || Object.keys(data.retExtInfo).length > 0)) return false;
  return data.result == null || (isRecord(data.result) && Object.entries(data.result).every(([key, value]) =>
    (key === 'orderId' && value === '') || (key === 'orderLinkId' && (value === '' || (orderLinkId !== undefined && value === orderLinkId)))));
}

/** Verifies a Bitget V2 refusal envelope carries no non-empty orderId, fill, or foreign clientOid (L039/L212). */
export function isBitgetWriteRefusal(
  raw: unknown,
  allowedEcho?: Readonly<{ clientOid?: string; symbol?: string }>,
): boolean {
  if (!isRecord(raw) || typeof raw.code !== 'string' || !/^\d{1,8}$/.test(raw.code)) return false;
  if (!Object.keys(raw).every(key => ['code', 'msg', 'requestTime', 'data'].includes(key))) return false;
  if (raw.msg !== undefined && typeof raw.msg !== 'string') return false;
  if (raw.requestTime !== undefined && !(typeof raw.requestTime === 'number' && Number.isSafeInteger(raw.requestTime)) && !(typeof raw.requestTime === 'string' && /^\d{1,16}$/.test(raw.requestTime))) return false;
  const payload = raw.data;
  if (payload === undefined || payload === null || payload === '') return true;
  if (Array.isArray(payload)) return payload.length === 0;
  if (!isRecord(payload)) return false;
  return Object.entries(payload).every(([key, value]) => {
    if (key === 'orderId') return value === '' || value === null || value === undefined;
    if (key === 'clientOid') return value === '' || value === null || value === undefined || (allowedEcho?.clientOid !== undefined && value === allowedEcho.clientOid);
    if (key === 'symbol') return value === '' || value === null || value === undefined || (allowedEcho?.symbol !== undefined && value === allowedEcho.symbol);
    return false;
  });
}
