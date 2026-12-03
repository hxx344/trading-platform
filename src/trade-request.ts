/** Authority-facing contract. A request ID is opaque and is kept verbatim for legacy clients. */
export const TRADE_REQUEST_VERSION = 1;
export const TRADE_REQUEST_STATUS_PATH = '/api/trade-requests/v1/status';
export const TRADE_REQUEST_CONFLICT_CODE = 'request_reused';

export const TRADE_REQUEST_DOMAINS = ['execution', 'aster', 'aster-gtx', 'dex', 'options', 'crossex', 'ondo', 'mev'] as const;
export type TradeRequestDomain = typeof TRADE_REQUEST_DOMAINS[number];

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
  | { state: 'unknown' }
  | { state: 'unavailable' };

export type TradeRequestStatus = TradeRequestKey & { version: typeof TRADE_REQUEST_VERSION } & TradeRequestResolution;

export interface TradeRequestStatusReader {
  /** Exact operation names supported by this authority; format is lower-case kebab case. */
  operations: readonly string[];
  /** Look up only; must not acquire the writer, dispatch, or return another subject's reference. */
  read(key: TradeRequestKey, context: TradeRequestReaderContext): TradeRequestResolution | Promise<TradeRequestResolution>;
}

export type TradeRequestStatusReaders = Readonly<Partial<Record<TradeRequestDomain, TradeRequestStatusReader>>>;
