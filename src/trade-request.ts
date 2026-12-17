/** Authority-facing contract. Request identifiers are kept verbatim. */
export const TRADE_REQUEST_VERSION = 1;
export const TRADE_REQUEST_STATUS_PATH = '/api/trade-requests/v1/status';
export const TRADE_REQUEST_WRITE_PREFIX = '/api/trade-requests/v1/write';

/** Numbered writes go only to a versioned route which older servers cannot match. */
export function tradeRequestWritePath(path: `/api/${string}`): string {
  return TRADE_REQUEST_WRITE_PREFIX + path.slice('/api'.length);
}

export function tradeRequestOriginalWritePath(path: string): string | undefined {
  if (!path.startsWith(TRADE_REQUEST_WRITE_PREFIX + '/')) return;
  return '/api' + path.slice(TRADE_REQUEST_WRITE_PREFIX.length);
}

export function validTradeRequestId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 && !/[^\x21-\x7e]/.test(value);
}
export const TRADE_REQUEST_CONFLICT_CODE = 'request_reused';
export const TRADE_REQUEST_REJECTION_CODES = ['invalid_request', 'precondition_failed', 'not_permitted'] as const;
export type TradeRequestRejectionCode = typeof TRADE_REQUEST_REJECTION_CODES[number];

// The retired ASTER pairs' `aster` and `aster-gtx` domains are gone (docs/pair-removal.md); a page that still holds one drops it.
export const TRADE_REQUEST_DOMAINS = ['execution', 'oil-rules', 'cex-wick', 'apyx', 'dex', 'options', 'mev', 'exdiv-arb', 'crossex'] as const;
export type TradeRequestDomain = typeof TRADE_REQUEST_DOMAINS[number];

export const EXECUTION_REQUEST_ID_PREFIX = 'exec-v1-';
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isVersionedExecutionRequestId = (value: unknown): value is string =>
  typeof value === 'string' && value.startsWith(EXECUTION_REQUEST_ID_PREFIX) && UUID.test(value.slice(EXECUTION_REQUEST_ID_PREFIX.length));
export const isExecutionRequestId = (value: unknown): value is string =>
  (typeof value === 'string' && UUID.test(value)) || isVersionedExecutionRequestId(value);
export const usesExecutionRequestIds = (domain: TradeRequestDomain | undefined): boolean =>
  domain === 'execution' || domain === 'oil-rules';

export function tradeRequestIdForDomain(domain: TradeRequestDomain, uuid: string): string {
  return usesExecutionRequestIds(domain) ? EXECUTION_REQUEST_ID_PREFIX + uuid : uuid;
}

export interface TradeRequestKey {
  domain: TradeRequestDomain;
  operation: string;
  requestId: string;
}

/** A trusted caller identifier supplied by the HTTP host or the authenticated internal transport. */
export interface TradeRequestReaderContext {
  subject: string;
  signal: AbortSignal;
}

export interface TradeRequestReceipt {
  /** Milliseconds since the Unix epoch, or null if an existing receipt did not record a time. */
  acceptedAt: number | null;
  /** An authority-owned reference to the (possibly still in progress) original operation. */
  reference: { kind: string; id: string };
}

export type TradeRequestResolution =
  | { state: 'accepted'; receipt: TradeRequestReceipt; result: { state: 'available'; value: unknown } | { state: 'unavailable' } }
  | { state: 'rejected'; code: TradeRequestRejectionCode }
  | { state: 'unknown' }
  | { state: 'unavailable' };

export type TradeRequestStatus = TradeRequestKey & { version: typeof TRADE_REQUEST_VERSION } & TradeRequestResolution;

export interface TradeRequestStatusReader {
  /** Exact operation names supported by this authority; format is lower-case kebab case. */
  operations: readonly string[];
  /** Exact original POST paths (or full-path patterns) supporting durable numbered writes. */
  writePaths?: readonly (`/api/${string}` | RegExp)[];
  /**
   * Look up only; must not acquire the writer, dispatch, or return another subject's reference.
   * A rejection requires a durable authority decision made before dispatch for this exact request.
   */
  read(key: TradeRequestKey, context: TradeRequestReaderContext): TradeRequestResolution | Promise<TradeRequestResolution>;
}

export type TradeRequestStatusReaders = Readonly<Partial<Record<TradeRequestDomain, TradeRequestStatusReader>>>;

const object = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

const referenceText = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[^\x21-\x7e]/.test(value);

/** Project a domain or IPC response onto the public envelope. Unverifiable evidence stays unavailable. */
export function tradeRequestResolution(value: unknown): TradeRequestResolution {
  const resolution = object(value);
  if (resolution?.state === 'unknown') return { state: 'unknown' };
  const unavailable = { state: 'unavailable' } as const;
  if (resolution?.state === 'rejected') {
    const code = TRADE_REQUEST_REJECTION_CODES.find(item => item === resolution.code);
    return code === undefined ? unavailable : { state: 'rejected', code };
  }
  if (resolution?.state !== 'accepted') return unavailable;
  const receipt = object(resolution.receipt), reference = object(receipt?.reference), result = object(resolution.result);
  if (!referenceText(reference?.kind) || !referenceText(reference?.id)) return unavailable;
  const acceptedAt = receipt?.acceptedAt;
  if (acceptedAt !== null && (typeof acceptedAt !== 'number' || !Number.isSafeInteger(acceptedAt) || acceptedAt < 0)) return unavailable;
  const publicReceipt = { acceptedAt, reference: { kind: reference.kind, id: reference.id } };
  if (result?.state === 'unavailable') return { state: 'accepted', receipt: publicReceipt, result: unavailable };
  if (result?.state !== 'available' || !Object.hasOwn(result, 'value') || result.value === undefined) return unavailable;
  try {
    const json = JSON.stringify(result.value);
    if (json !== undefined) return { state: 'accepted', receipt: publicReceipt, result: { state: 'available', value: JSON.parse(json) } };
  } catch { /* The receipt remains valid even when its business projection cannot be serialized. */ }
  return { state: 'accepted', receipt: publicReceipt, result: unavailable };
}
