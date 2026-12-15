// Unified CatchVenueAdapter contract and shared venue types/helpers for cex-wick (Gate & Bitget).
import { randomBytes } from 'node:crypto';
import { VenueError, type VenueErrorKind } from '../../connector.ts';
import { add, cmp, decimal, fromUnits, units, type Sign } from '../../decimal.ts';
import { cashAmount } from '../../live/values.ts';

export type CatchVenueId = 'gate' | 'bitget';
export type VenueSymbolKey = `${CatchVenueId}:${string}`;

export const GATE_ORDER_PREFIX = 't-cw';
export const BITGET_ORDER_PREFIX = 'cw';
export const CEX_WICK_HEDGE_PREFIX = 'cw';

export function venueSymbolKey(venue: CatchVenueId, symbol: string): VenueSymbolKey {
  return `${venue}:${symbol}`;
}

export function catchOrderPrefix(venue: CatchVenueId): string {
  return venue === 'gate' ? GATE_ORDER_PREFIX : BITGET_ORDER_PREFIX;
}

/**
 * Generate a venue-safe clientOrderId strictly isolated per module and venue:
 * - Gate (`<= 28` bytes, must start with `t-`): `t-cw{c|u}{tier}{ts36}{rand8}` (22 chars)
 * - Bitget (`<= 32` alphanumeric chars, disjoint from `pa1*`): `cw{c|u}{tier}{ts36}{rand8}` (20 chars)
 */
export function makeCatchClientOrderId(
  venue: CatchVenueId,
  role: 'catch' | 'unwind',
  tier: number,
  nowMs = Date.now(),
): string {
  const roleTag = role === 'catch' ? 'c' : 'u';
  const tierDigit = String(Math.max(0, Math.min(9, Math.trunc(tier))));
  const ts36 = Math.max(0, Math.trunc(nowMs)).toString(36);
  const rand = randomBytes(4).toString('hex');
  return `${catchOrderPrefix(venue)}${roleTag}${tierDigit}${ts36}${rand}`;
}

export function makeHedgeClientOrderId(role: 'hedge' | 'unwind', attempt: number, nowMs = Date.now()): string {
  const roleTag = role === 'hedge' ? 'h' : 'x';
  const ts36 = Math.max(0, Math.trunc(nowMs)).toString(36);
  const rand = randomBytes(4).toString('hex');
  return `${CEX_WICK_HEDGE_PREFIX}${roleTag}${Math.max(1, Math.trunc(attempt))}${ts36}${rand}`;
}

export function isCatchClientOrderId(venue: CatchVenueId, clientOrderId: string): boolean {
  return clientOrderId.startsWith(catchOrderPrefix(venue));
}

export function roleOfCatchClientOrderId(venue: CatchVenueId, clientOrderId: string): 'catch' | 'unwind' | null {
  const prefix = catchOrderPrefix(venue);
  if (!clientOrderId.startsWith(prefix) || clientOrderId.length <= prefix.length) return null;
  const tag = clientOrderId[prefix.length];
  if (tag === 'c') return 'catch';
  if (tag === 'u') return 'unwind';
  return null;
}

export interface CatchVenueOrderErrorOptions {
  venueCode?: string | number | null;
  isPostOnlyReject?: boolean;
  isInsufficientMargin?: boolean;
  isLeverageLimitReject?: boolean;
  isNotFound?: boolean;
}

export class CatchVenueOrderError extends VenueError {
  readonly venue: CatchVenueId;
  readonly venueCode: string | number | null;
  readonly isPostOnlyReject: boolean;
  readonly isInsufficientMargin: boolean;
  readonly isLeverageLimitReject: boolean;
  readonly isNotFound: boolean;

  constructor(
    venue: CatchVenueId,
    kind: VenueErrorKind,
    message: string,
    options: CatchVenueOrderErrorOptions = {},
  ) {
    super(kind, message);
    this.venue = venue;
    this.venueCode = options.venueCode ?? null;
    this.isPostOnlyReject = options.isPostOnlyReject === true;
    this.isInsufficientMargin = options.isInsufficientMargin === true;
    this.isLeverageLimitReject = options.isLeverageLimitReject === true;
    this.isNotFound = options.isNotFound === true;
  }
}

export type VenueOrderStatus = 'new' | 'partially-filled' | 'filled' | 'canceled' | 'expired' | 'rejected';

export interface VenueContractSummary {
  venue: CatchVenueId;
  symbol: string;
  venueSymbol: string;
  baseAsset: string;
  quoteAsset: 'USDT';
  contractType: string;
  underlyingType: string;
  status: string;
  tickSize: string;
  minPrice: string;
  maxPrice: string;
  quantityStep: string;
  minQuantity: string;
  maxQuantity: string;
  minNotional: string;
  tradable: boolean;
  supportsGtx: boolean;
  supportsHidden: boolean;
  percentPriceUp: string | null;
  percentPriceDown: string | null;
  quantoMultiplier?: string;
  makerFeeRate?: string | null;
  takerFeeRate?: string | null;
}

export interface VenueTicker24h {
  symbol: string;
  lastPrice: string;
  quoteVolume: string;
  count: number | null;
}

export interface VenuePremiumIndex {
  symbol: string;
  markPrice: string;
  indexPrice: string | null;
  lastFundingRate: string;
  nextFundingTime: number;
}

export interface VenueDepth {
  symbol: string;
  bids: [string, string][];
  asks: [string, string][];
  lastUpdateId: number | null;
  venueTime: number;
  receivedAt: number;
}

export interface VenueAccountBalance {
  venue: CatchVenueId;
  accountId: string;
  canTrade: boolean;
  availableBalance: string;
  totalWalletBalance: string;
  totalMarginBalance: string;
  totalInitialMargin?: string | null;
  totalPositionInitialMargin?: string | null;
  totalOpenOrderInitialMargin?: string | null;
  receivedAt: number;
}

export interface VenueOrderReport {
  venue: CatchVenueId;
  clientOrderId: string;
  orderId: string;
  symbol: string;
  side: 'buy' | 'sell';
  positionSide: 'BOTH';
  price: string | null;
  quantity: string;
  filledQuantity: string;
  averagePrice: string | null;
  status: VenueOrderStatus;
  updateTime: number;
  fillPriceAt?: number | null;
  lastFilledQuantity?: string;
  lastFilledPrice?: string | null;
  tradeTime?: number;
  feeUsd?: string | null;
}

export interface VenueOpenOrderSummary {
  venue: CatchVenueId;
  symbol: string;
  clientOrderId: string;
  orderId: string;
  side: 'buy' | 'sell';
  positionSide: 'BOTH';
  price: string | null;
  quantity: string;
  filledQuantity: string;
  status: VenueOrderStatus;
  updateTime?: number;
}

export interface VenuePositionRow {
  symbol: string;
  positionSide: 'BOTH' | 'LONG' | 'SHORT';
  amount: string;
  entryPrice: string;
  markPrice: string;
  unrealizedProfit: string;
  updateTime: number;
  marginMode?: 'crossed' | 'isolated';
}

export interface VenueLimitOrderRequest {
  clientOrderId: string;
  symbol: string;
  side: 'buy' | 'sell';
  timeInForce?: 'GTX' | 'IOC' | 'GTC';
  reduceOnly?: boolean;
  price: string;
  quantity: string;
}

export interface VenueModifyOrderRequest {
  clientOrderId: string;
  orderId?: string | null;
  symbol: string;
  side: 'buy' | 'sell';
  price: string;
  quantity: string;
}

export interface VenueMarketOrderRequest {
  clientOrderId: string;
  symbol: string;
  side: 'buy' | 'sell';
  reduceOnly?: boolean;
  quantity: string;
}

export type VenueBatchOrderResult =
  | { ok: true; report: VenueOrderReport }
  | { ok: false; missing?: boolean; error: CatchVenueOrderError };

export interface VenueBookTick {
  venue: CatchVenueId;
  symbol: string;
  bid: string;
  ask: string;
  bidQty: string | null;
  askQty: string | null;
  mid: string;
  eventTime: number;
  updateId: number | null;
  receivedAt: number;
  monoAt: number;
}

export interface VenueTrade {
  venue: CatchVenueId;
  symbol: string;
  tradeId: string | null;
  tradeSeq: number | null;
  price: string;
  qty: string;
  /** True when the buyer was the resting maker (taker sold into bids). Null if unknown. */
  isBuyerMaker: boolean | null;
  tradeTime: number;
  receivedAt: number;
  monoAt: number;
}

export interface VenueFeedHealth {
  venue: CatchVenueId;
  connected: boolean;
  subscribedCount: number;
  activeConnections: number;
  startedAt: number | null;
  lastMessageAt: number | null;
  lastMessageAgeMs: number | null;
  outageCount: number;
  lastError: string | null;
}

export interface WsLike {
  readonly readyState: number;
  addEventListener(type: 'open' | 'close' | 'error' | 'message', listener: (event: unknown) => void): void;
  removeEventListener?(type: 'open' | 'close' | 'error' | 'message', listener: (event: unknown) => void): void;
  send?(data: string): void;
  close(): void;
}

export type WebSocketFactory = (url: string) => WsLike;

export interface CatchVenueFeed {
  readonly venue: CatchVenueId;
  setSymbols(symbols: readonly string[]): void;
  start(): void;
  stop(): void;
  getBook(symbol: string, maxAgeMs?: number): VenueBookTick | null;
  health(): VenueFeedHealth;
  ingestPayload(raw: unknown): boolean;
}

export interface CatchVenuePrivateStream {
  readonly venue: CatchVenueId;
  start(): void;
  stop(): void;
  isConnected(): boolean;
  health(): {
    connected: boolean;
    lastMessageAt: number | null;
    lastError: string | null;
    reconnectCount: number;
  };
  ingestPayload(raw: unknown): boolean;
}

export interface CatchVenueAdapter {
  readonly venue: CatchVenueId;
  readonly accountId: string;
  readonly orderPrefix: string;
  readonly maxBatchOrders: number;
  readonly supportsInPlaceModify: boolean;
  allLimitRules(options: { signal: AbortSignal }): Promise<VenueContractSummary[]>;
  limitRule(symbol: string, options: { signal: AbortSignal }): Promise<VenueContractSummary>;
  tickers24h(options: { signal: AbortSignal }): Promise<VenueTicker24h[]>;
  premiumIndex(options: { signal: AbortSignal }): Promise<VenuePremiumIndex[]>;
  depth(symbol: string, limit: number, options: { signal: AbortSignal }): Promise<VenueDepth>;
  getPositionMode(options: { signal: AbortSignal }): Promise<'one-way' | 'hedge'>;
  accountBalance(options: { signal: AbortSignal }): Promise<VenueAccountBalance>;
  positions(options: { signal: AbortSignal }): Promise<VenuePositionRow[]>;
  setLeverage(symbol: string, leverage: number, options: { signal: AbortSignal; beforeSend?: () => void }): Promise<{ symbol: string; leverage: number }>;
  placeLimit(
    request: VenueLimitOrderRequest,
    options: { signal: AbortSignal; beforeSend: () => void },
  ): Promise<VenueOrderReport>;
  placeMarket(
    request: VenueMarketOrderRequest,
    options: { signal: AbortSignal; beforeSend: () => void },
  ): Promise<VenueOrderReport>;
  cancelOrder(
    symbol: string,
    clientOrderId: string,
    options: { signal: AbortSignal; beforeSend: () => void; orderId?: string | null; urgent?: boolean },
  ): Promise<{ missing: true } | VenueOrderReport>;
  modifyLimit?(
    request: VenueModifyOrderRequest,
    options: { signal: AbortSignal; beforeSend: () => void; urgent?: boolean },
  ): Promise<{ missing: true } | VenueOrderReport>;
  placeBatchLimit?(
    requests: readonly VenueLimitOrderRequest[],
    options: { signal: AbortSignal; beforeSend: () => void },
  ): Promise<VenueBatchOrderResult[]>;
  modifyBatchLimit?(
    requests: readonly VenueModifyOrderRequest[],
    options: { signal: AbortSignal; beforeSend: () => void; urgent?: boolean },
  ): Promise<VenueBatchOrderResult[]>;
  cancelAllOpenOrders?(
    symbol: string,
    options: { signal: AbortSignal; beforeSend: () => void },
  ): Promise<void>;
  queryOrder(
    symbol: string,
    clientOrderId: string,
    options: { signal: AbortSignal; orderId?: string | null },
  ): Promise<VenueOrderReport | null>;
  allOpenOrdersDetailed(options: { signal: AbortSignal }): Promise<VenueOpenOrderSummary[]>;
  subscribePrefixedOrders(prefix: string, listener: (report: VenueOrderReport) => void): () => void;
  createPublicFeed(options: {
    onBookTick?: (tick: VenueBookTick) => void;
    onTrade?: (trade: VenueTrade) => void;
    log?: (line: string) => void;
  }): CatchVenueFeed;
  createPrivateStream?(options: {
    onState?: (connected: boolean, reason?: string | null) => void;
    log?: (line: string) => void;
  }): CatchVenuePrivateStream;
}

export function midDecimal(bid: string, ask: string): string {
  const sum = units(add(bid, ask));
  return fromUnits(sum / 2n);
}

export function pow10(exponent: number): string {
  if (!Number.isSafeInteger(exponent) || exponent < -18 || exponent > 18) {
    throw new Error(`Invalid pow10 exponent: ${exponent}`);
  }
  return exponent >= 0 ? `1${'0'.repeat(exponent)}` : `0.${'0'.repeat(-exponent - 1)}1`;
}

export function parseDecimalFlexible(value: unknown, name: string, sign: Sign = 'positive'): string {
  const raw = typeof value === 'number' && Number.isFinite(value)
    ? (Object.is(value, -0) ? '0' : String(value))
    : typeof value === 'string'
      ? value.trim()
      : null;
  if (raw === null || raw === '') throw new Error(`${name}缺失`);
  const parsed = cashAmount(raw, name);
  if (sign === 'positive' && cmp(parsed, '0') <= 0) throw new Error(`${name}须为正`);
  if (sign === 'nonnegative' && cmp(parsed, '0') < 0) throw new Error(`${name}不能为负`);
  return parsed;
}

export function decodeWsText(rawData: unknown): string | null {
  if (typeof rawData === 'string') return rawData;
  if (Buffer.isBuffer(rawData)) return rawData.toString('utf8');
  if (rawData instanceof Uint8Array) {
    return Buffer.from(rawData.buffer, rawData.byteOffset, rawData.byteLength).toString('utf8');
  }
  return null;
}

export function scrubVenueText(text: unknown, maxLen = 120): string {
  if (typeof text !== 'string') return '';
  return text.replace(/[\x00-\x1f\x7f]/g, '').replace(/[A-Za-z0-9_+/=-]{24,}/g, '…').slice(0, maxLen);
}

/** Parse numeric/string fee into signed cost (`> 0` paid, `< 0` rebate). */
export function parseFeeCost(raw: unknown, negate = false): string | null {
  if (raw === undefined || raw === null || raw === '') return null;
  try {
    const val = parseDecimalFlexible(raw, '手续费', 'any');
    if (!negate) return val;
    if (val === '0') return '0';
    return val.startsWith('-') ? val.slice(1) : `-${val}`;
  } catch {
    return null;
  }
}

export function canonicalDecimal(value: string, sign: Sign = 'any'): string {
  return decimal(value, sign);
}
