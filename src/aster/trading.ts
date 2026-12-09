// Real ASTER trading connector for the ADL emergency handling and the read-only position display. Every call is made
// with the named sub-account's own API wallet. Endpoints, weights, the reduce-only rule and the ADL evidence fields
// mirror the workbench's Python implementation (modules/aster/trading/adl.py, adl_exchange.py, adl_events.py).
import { VenueError, type CallOptions, type SendOptions, type VenueErrorKind } from '../connector.ts';
import { ADL_CLIENT_ID, type AdlCapabilities, type AdlConnector, type AdlOrderRequest } from '../adl-contracts.ts';
import type { AsterPositionsConnector } from '../positions.ts';
import { cmp, decimal, isZero } from '../decimal.ts';
import { isRecord } from '../live/http.ts';
import { ShapeError, describe, identifier, list, record } from '../live/values.ts';
import {
  CANCEL_UNKNOWN_ORDER_CODE, NOT_FOUND_CODE, classify, ORDER_REJECTIONS, TRANSFER_REJECTIONS, UNWIND_ORDER_REJECTIONS,
  type AsterClient, type AsterCredentials, type Failure, type Priority,
} from './client.ts';

/** forceOrders answers at most this many rows per page (weight 50). */
export const FORCE_ORDER_PAGE = 100;
/** Standard Aster v3 batchOrders limit (1..5 orders per batch). */
export const MAX_BATCH_ORDERS = 5;
const RULE_TTL_MS = 30_000;
/** More symbols than this read every open order at once (weight 40) instead of one request per symbol (weight 1 each). */
const PER_SYMBOL_ORDER_READS = 10;
const ORDER_STATUS: Record<string, 'new' | 'partially-filled' | 'filled' | 'canceled' | 'expired' | 'rejected'> = {
  NEW: 'new', PENDING_NEW: 'new', PARTIALLY_FILLED: 'partially-filled', FILLED: 'filled', CANCELED: 'canceled', EXPIRED: 'expired', EXPIRED_IN_MATCH: 'expired', REJECTED: 'rejected',
};

export interface AsterTradingOptions {
  client: AsterClient;
  /** Credentials by account address (lower case); a throw refuses the call before anything is sent. */
  credentials: (accountId: string) => AsterCredentials;
  now?: () => number;
}

export class AsterOrderError extends VenueError {
  readonly venueCode: number | null;
  constructor(kind: VenueErrorKind, message: string, venueCode: number | null = null) {
    super(kind, message);
    this.venueCode = venueCode;
  }
}

const fail = (failure: Failure, write: boolean): VenueError => new VenueError(write ? (failure.kind === 'rejected' ? 'rejected' : 'uncertain') : 'read-failed', failure.message);
const failOrder = (failure: Failure): AsterOrderError => new AsterOrderError(failure.kind === 'rejected' ? 'rejected' : 'uncertain', failure.message, failure.code);
function num(value: unknown, name: string, sign: 'any' | 'nonnegative' | 'positive' = 'nonnegative'): string {
  const textual = typeof value === 'number' && Number.isFinite(value) && !/e/i.test(String(value)) ? String(value) : value;
  try { if (typeof textual !== 'string') throw new Error(); return decimal(textual, sign); } catch { throw new ShapeError(`${name}无效`); }
}
function time(value: unknown, name: string): number {
  const parsed = typeof value === 'string' && /^\d{1,16}$/.test(value) ? Number(value) : value;
  if (typeof parsed !== 'number' || !Number.isSafeInteger(parsed) || parsed < 0) throw new ShapeError(`${name}无效`);
  return parsed;
}
const price = (value: unknown, name: string): string | null => { if (value === undefined || value === null || value === '') return null; const parsed = num(value, name); return isZero(parsed) ? null : parsed; };
const sideOf = (value: unknown): 'buy' | 'sell' => value === 'BUY' ? 'buy' : value === 'SELL' ? 'sell' : (() => { throw new ShapeError('买卖方向无效'); })();
const positionSideOf = (value: unknown): 'LONG' | 'SHORT' | 'BOTH' => value === 'LONG' || value === 'SHORT' || value === 'BOTH' ? value : (() => { throw new ShapeError('持仓方向无效'); })();

export type LimitOrderStatus = 'new' | 'partially-filled' | 'filled' | 'canceled' | 'expired' | 'rejected';

export interface LimitOrderRequest {
  clientOrderId: string;
  symbol: string;
  side: 'buy' | 'sell';
  positionSide: 'LONG' | 'SHORT' | 'BOTH';
  timeInForce?: 'GTX' | 'HIDDEN' | 'IOC' | 'GTC';
  /** One-way mode defaults to true for aster-unwind compatibility; pass false for opening orders. */
  reduceOnly?: boolean;
  price: string;
  quantity: string;
}

export interface ModifyLimitOrderRequest {
  clientOrderId: string;
  symbol: string;
  side: 'buy' | 'sell';
  price: string;
  quantity: string;
}

export type BatchOrderItemResult<T = LimitOrderReport> =
  | { ok: true; report: T }
  | { ok: false; missing?: boolean; error: AsterOrderError };

export interface AsterOrderSendOptions extends SendOptions {
  /** Routes this signed write through the local `urgent` signer lane (never spends `adlReserve`). */
  urgent?: boolean;
}

export interface MarketOrderRequest {
  clientOrderId: string;
  symbol: string;
  side: 'buy' | 'sell';
  positionSide: 'LONG' | 'SHORT' | 'BOTH';
  reduceOnly?: boolean;
  quantity: string;
}

export interface LimitOrderReport {
  clientOrderId: string;
  orderId: string;
  symbol: string;
  side: 'buy' | 'sell';
  positionSide: 'LONG' | 'SHORT' | 'BOTH';
  price: string | null;
  quantity: string;
  filledQuantity: string;
  averagePrice: string | null;
  status: LimitOrderStatus;
  updateTime: number;
  /** Venue order/transaction time suitable for ordering same-quantity price corrections. */
  fillPriceAt?: number | null;
  lastFilledQuantity?: string;
  lastFilledPrice?: string | null;
  tradeTime?: number;
}

export interface AsterTicker24h {
  symbol: string;
  lastPrice: string;
  quoteVolume: string;
  count: number;
}

export interface AsterPremiumIndex {
  symbol: string;
  markPrice: string;
  indexPrice: string | null;
  lastFundingRate: string;
  nextFundingTime: number;
}

export interface AsterAccountBalance {
  accountId: string;
  canTrade: boolean;
  availableBalance: string;
  totalWalletBalance: string;
  totalMarginBalance: string;
  receivedAt: number;
}

export interface AsterContractSummary extends LimitMarketRule {
  baseAsset: string;
  contractType: string;
  underlyingType: string;
  status: string;
  percentPriceUp: string | null;
  percentPriceDown: string | null;
}

export interface LimitMarketRule {
  symbol: string;
  tickSize: string;
  minPrice: string;
  maxPrice: string;
  quantityStep: string;
  minQuantity: string;
  maxQuantity: string;
  minNotional: string;
  quoteAsset: string;
  tradable: boolean;
  supportsGtx: boolean;
  supportsHidden: boolean;
}

export interface AsterDepth {
  symbol: string;
  bids: [string, string][];
  asks: [string, string][];
  lastUpdateId: number | null;
  venueTime: number;
  receivedAt: number;
}

export interface OpenOrderSummary {
  symbol: string;
  clientOrderId: string;
  orderId: string;
  side: 'buy' | 'sell';
  positionSide: 'LONG' | 'SHORT' | 'BOTH';
  price: string | null;
  quantity: string;
  filledQuantity: string;
  status: LimitOrderStatus;
  updateTime?: number;
}

/** One limit order answer in the bilateral unwind's report shape (kept separate from ADL orderReport). */
export function limitOrderReport(data: unknown): LimitOrderReport {
  const row = record(data, '限价委托回报');
  const status = ORDER_STATUS[String(row.status)];
  if (!status) throw new ShapeError('委托状态无效');
  const quantity = num(row.origQty, '委托数量', 'positive');
  const filledQuantity = num(row.executedQty, '成交数量');
  if (cmp(filledQuantity, quantity) > 0) throw new ShapeError('成交数量超过委托数量');
  if (status === 'filled' && cmp(filledQuantity, quantity) !== 0) throw new ShapeError('完全成交状态与成交数量不符');
  if ((status === 'new' || status === 'rejected') && !isZero(filledQuantity)) throw new ShapeError('未成交状态不应包含成交数量');
  const updated = time(row.updateTime ?? row.time, '委托更新时间');
  return {
    clientOrderId: typeof row.clientOrderId === 'string' ? row.clientOrderId : '',
    orderId: identifier(row.orderId, '交易所订单号'),
    symbol: typeof row.symbol === 'string' ? row.symbol : '',
    side: sideOf(row.side),
    positionSide: positionSideOf(row.positionSide),
    price: price(row.price, '委托限价'),
    quantity,
    filledQuantity,
    averagePrice: isZero(filledQuantity) ? null : price(row.avgPrice, '成交均价'),
    status,
    updateTime: updated,
    fillPriceAt: row.updateTime == null ? null : updated,
  };
}

/** An ORDER_TRADE_UPDATE push for a prefixed order (`unw-*` by default, or e.g. `wk-*`), or null for any other event. */
export function orderStreamUpdate(event: unknown, prefix = 'unw-'): LimitOrderReport | null {
  if (!isRecord(event) || event.e !== 'ORDER_TRADE_UPDATE' || !isRecord(event.o)) return null;
  const order = event.o;
  const clientId = order.c;
  if (typeof clientId !== 'string' || !clientId.startsWith(prefix)) return null;
  const status = ORDER_STATUS[String(order.X)];
  if (!status) return null;
  try {
    const quantity = num(order.q, '委托数量', 'positive');
    const filledQuantity = num(order.z, '累计成交');
    if (cmp(filledQuantity, quantity) > 0) return null;
    if (status === 'filled' && cmp(filledQuantity, quantity) !== 0) return null;
    if ((status === 'new' || status === 'rejected') && !isZero(filledQuantity)) return null;
    const created = time(order.T ?? event.T ?? event.E ?? 0, '委托时间');
    const updated = Math.max(created, time(event.T ?? event.E ?? order.T ?? 0, '事件时间'));
    const lastFilledQuantity = order.l === undefined || order.l === null || order.l === '' ? undefined : num(order.l, '单次成交');
    const lastFilledPrice = order.L === undefined || order.L === null || order.L === '' ? undefined : price(order.L, '单次成交价');
    return {
      clientOrderId: clientId,
      orderId: identifier(order.i, '委托订单号'),
      symbol: typeof order.s === 'string' ? order.s : '',
      side: sideOf(order.S),
      positionSide: positionSideOf(order.ps),
      price: price(order.p, '委托限价'),
      quantity,
      filledQuantity,
      averagePrice: isZero(filledQuantity) ? null : price(order.ap, '成交均价'),
      status,
      updateTime: updated,
      fillPriceAt: order.T != null || event.T != null ? created : null,
      ...(lastFilledQuantity !== undefined ? { lastFilledQuantity } : {}),
      ...(lastFilledPrice !== undefined ? { lastFilledPrice } : {}),
      ...(created > 0 ? { tradeTime: created } : {}),
    };
  } catch { return null; }
}

/** Price, lot and min-notional filters for LIMIT (GTX / HIDDEN) orders. */
export function limitMarketRule(row: Record<string, unknown>): Omit<LimitMarketRule, 'symbol' | 'quoteAsset' | 'tradable' | 'supportsGtx' | 'supportsHidden'> {
  const filters = new Map<string, Record<string, unknown>>();
  for (const item of list(row.filters, '交易过滤器', 100)) {
    const filter = record(item, '交易过滤器');
    if (typeof filter.filterType !== 'string' || filters.has(filter.filterType)) throw new ShapeError('交易过滤器无效或重复');
    filters.set(filter.filterType, filter);
  }
  const priceFilter = filters.get('PRICE_FILTER');
  if (!priceFilter) throw new ShapeError('缺少价格过滤器');
  const tickSize = num(priceFilter.tickSize, '价格步长', 'positive');
  const minPrice = price(priceFilter.minPrice, '最小价格') ?? tickSize;
  const maxPrice = price(priceFilter.maxPrice, '最大价格') ?? '1000000000';
  if (cmp(minPrice, maxPrice) > 0) throw new ShapeError('价格上下限无效');
  const lot = filters.get('LOT_SIZE');
  if (!lot) throw new ShapeError('缺少数量过滤器');
  const quantityStep = num(lot.stepSize, '数量步长', 'positive');
  const rawMin = num(lot.minQty, '最小数量', 'nonnegative');
  if (!isZero(rawMin) && !isMultipleOf(rawMin, quantityStep)) throw new ShapeError('数量下限与步长不对齐');
  const minQuantity = cmp(rawMin, quantityStep) >= 0 ? rawMin : quantityStep;
  const maxQuantity = num(lot.maxQty, '最大数量', 'positive');
  if (cmp(minQuantity, maxQuantity) > 0) throw new ShapeError('最小数量大于最大数量');
  const minNotionalFilter = filters.get('MIN_NOTIONAL');
  const rawNotional = minNotionalFilter?.notional ?? minNotionalFilter?.minNotional;
  const minNotional = rawNotional === undefined || rawNotional === null || rawNotional === '' ? '0' : num(rawNotional, '最小名义金额', 'nonnegative');
  return { tickSize, minPrice, maxPrice, quantityStep, minQuantity, maxQuantity, minNotional };
}

/** One order answer in the executor's report shape. */
export function orderReport(data: unknown): Record<string, unknown> {
  const row = record(data, '委托回报');
  const status = ORDER_STATUS[String(row.status)];
  if (!status) throw new ShapeError('委托状态无效');
  const filledQuantity = num(row.executedQty, '成交数量');
  return {
    clientOrderId: typeof row.clientOrderId === 'string' ? row.clientOrderId : '', orderId: identifier(row.orderId, '交易所订单号'),
    symbol: typeof row.symbol === 'string' ? row.symbol : '', side: sideOf(row.side), positionSide: positionSideOf(row.positionSide),
    quantity: num(row.origQty, '委托数量', 'positive'), filledQuantity,
    averagePrice: isZero(filledQuantity) ? null : price(row.avgPrice, '成交均价'), status,
    updateTime: time(row.updateTime ?? row.time, '委托更新时间'),
  };
}

const EVIDENCE_STATUS: Record<string, string> = { NEW: 'new', NEW_ADL: 'new-adl', PARTIALLY_FILLED: 'partially-filled', FILLED: 'filled', CANCELED: 'canceled', EXPIRED: 'expired', EXPIRED_IN_MATCH: 'expired' };
/** A rejected ADL order filled nothing and never will, which is what a canceled one with no fill says. */
function evidenceStatus(status: unknown, filled: string): string {
  if (status === 'REJECTED' && isZero(filled)) return 'canceled';
  const mapped = EVIDENCE_STATUS[String(status)];
  if (!mapped) throw new ShapeError('ADL 订单状态无效');
  return mapped;
}

/** One forceOrders row (autoCloseType=ADL) in the executor's evidence shape. */
export function restEvidence(row: unknown): Record<string, unknown> {
  const item = record(row, 'ADL 历史行');
  const filledQuantity = num(item.executedQty, 'ADL 累计成交');
  return {
    clientOrderId: item.clientOrderId, symbol: item.symbol, orderId: identifier(item.orderId, 'ADL 订单号'), positionSide: positionSideOf(item.positionSide), side: sideOf(item.side),
    quantity: num(item.origQty, 'ADL 原始数量', 'positive'), filledQuantity, status: evidenceStatus(item.status, filledQuantity),
    averagePrice: isZero(filledQuantity) ? null : price(item.avgPrice, 'ADL 成交均价'), time: time(item.time, 'ADL 创建时间'), updateTime: time(item.updateTime, 'ADL 更新时间'),
  };
}

/** An ORDER_TRADE_UPDATE push for an ADL close in the evidence shape, or null for any other event. */
export function streamEvidence(event: unknown): Record<string, unknown> | null {
  if (!isRecord(event) || event.e !== 'ORDER_TRADE_UPDATE' || !isRecord(event.o) || event.o.c !== ADL_CLIENT_ID) return null;
  const order = event.o;
  try {
    const filledQuantity = num(order.z, 'ADL 累计成交');
    const created = time(order.T, 'ADL 订单时间');
    const updated = Math.max(created, time(event.T ?? event.E, 'ADL 事件时间'));
    return {
      clientOrderId: ADL_CLIENT_ID, symbol: order.s, orderId: identifier(order.i, 'ADL 订单号'), positionSide: positionSideOf(order.ps), side: sideOf(order.S),
      quantity: num(order.q, 'ADL 原始数量', 'positive'), filledQuantity, status: evidenceStatus(order.X, filledQuantity),
      averagePrice: isZero(filledQuantity) ? null : price(order.ap, 'ADL 成交均价'), time: created, updateTime: updated,
    };
  } catch { return { clientOrderId: ADL_CLIENT_ID, malformed: true }; }
}

/** LOT_SIZE and MARKET_LOT_SIZE combined, as the Python client does: common step, largest minimum, smallest maximum. */
export function marketRule(row: Record<string, unknown>): { quantityStep: string; minQuantity: string; maxMarketQuantity: string } {
  const filters = new Map<string, Record<string, unknown>>();
  for (const item of list(row.filters, '交易过滤器', 100)) {
    const filter = record(item, '交易过滤器');
    if (typeof filter.filterType !== 'string' || filters.has(filter.filterType)) throw new ShapeError('交易过滤器无效或重复');
    filters.set(filter.filterType, filter);
  }
  const lots = [filters.get('LOT_SIZE'), filters.get('MARKET_LOT_SIZE')].filter((item): item is Record<string, unknown> => item !== undefined);
  if (!filters.has('LOT_SIZE')) throw new ShapeError('缺少数量过滤器');
  const steps: string[] = [], minimums: string[] = [], maximums: string[] = [];
  for (const lot of lots) {
    const step = num(lot.stepSize, '数量步长'), minimum = num(lot.minQty, '最小数量'), maximum = num(lot.maxQty, '最大数量');
    if (!isZero(step)) {
      if (!isZero(minimum) && !isMultipleOf(minimum, step)) throw new ShapeError('数量下限与步长不对齐');
      steps.push(step);
    }
    minimums.push(minimum);
    if (!isZero(maximum)) maximums.push(maximum);
  }
  if (!steps.length || !maximums.length) throw new ShapeError('缺少有效的数量步长或上限');
  const quantityStep = commonStep(steps);
  const minQuantity = [...minimums, quantityStep].reduce((a, b) => cmp(a, b) >= 0 ? a : b);
  const maxMarketQuantity = maximums.reduce((a, b) => cmp(a, b) <= 0 ? a : b);
  // Python exchange.py: the first whole step at or above the minimum must still be within the maximum.
  const unit = toUnits(quantityStep), firstLot = (toUnits(minQuantity) + unit - 1n) / unit * unit;
  if (firstLot > toUnits(maxMarketQuantity)) throw new ShapeError('市价数量上下限之间没有有效步进');
  return { quantityStep, minQuantity, maxMarketQuantity };
}
const SCALE = 18;
const toUnits = (value: string): bigint => { const [whole, fraction = ''] = value.split('.'); return BigInt(whole! + fraction.padEnd(SCALE, '0').slice(0, SCALE)); };
const fromBig = (value: bigint): string => { const digits = value.toString().padStart(SCALE + 1, '0'); const whole = digits.slice(0, -SCALE), fraction = digits.slice(-SCALE).replace(/0+$/, ''); return fraction ? `${whole}.${fraction}` : whole; };
const gcd = (a: bigint, b: bigint): bigint => { while (b) [a, b] = [b, a % b]; return a; };
const isMultipleOf = (value: string, step: string): boolean => toUnits(value) % toUnits(step) === 0n;
/** Least common multiple of decimal steps, exact on the 18-place grid. */
function commonStep(steps: string[]): string {
  return fromBig(steps.map(toUnits).reduce((a, b) => a / gcd(a, b) * b));
}

export class AsterTradingConnector implements AdlConnector, AsterPositionsConnector {
  readonly venue = 'aster' as const;
  readonly capabilities: AdlCapabilities & { transport: 'live' } = { transport: 'live', historyPageLimit: FORCE_ORDER_PAGE };
  private readonly client: AsterClient;
  private readonly credentials: (accountId: string) => AsterCredentials;
  private readonly now: () => number;
  private readonly listeners = new Set<(accountId: string, row: unknown) => void>();
  private readonly orderListeners = new Set<(accountId: string, row: LimitOrderReport) => void>();
  private readonly prefixedOrderListeners = new Map<string, Set<(accountId: string, row: LimitOrderReport) => void>>();
  private exchangeInfo: { at: number; symbols: Map<string, Record<string, unknown>> } | null = null;
  constructor({ client, credentials, now = Date.now }: AsterTradingOptions) {
    this.client = client; this.credentials = credentials; this.now = now;
  }

  private creds(accountId: string, write: boolean): AsterCredentials {
    try {
      const found = this.credentials(accountId);
      if (found.user !== accountId) throw new Error('凭据的账户地址与请求不一致');
      return found;
    } catch (error) { throw new VenueError(write ? 'not-sent' : 'read-failed', `账户 ***${accountId.slice(-4)} 没有可用凭据：${describe(error)}`); }
  }
  private async read(accountId: string, path: string, params: Record<string, string>, weight: number, signal: AbortSignal, priority: Priority): Promise<unknown> {
    const reply = await this.client.signed(this.creds(accountId, false), { method: 'GET', path, params, weight, priority, withUser: true }, { signal });
    const failure = classify(reply, TRANSFER_REJECTIONS, this.client.requestBudget, path);
    if (failure?.kind === 'not-found') return null;
    if (failure) throw fail(failure, false);
    return reply.data;
  }
  private shaped<T>(build: () => T, write: boolean): T {
    try { return build(); }
    catch (error) {
      if (error instanceof ShapeError) throw new VenueError(write ? 'uncertain' : 'read-failed', `ASTER 应答无法解析：${error.message}`);
      throw error;
    }
  }

  private async openOrders(accountId: string, symbols: readonly string[] | 'all', signal: AbortSignal, priority: Priority = 'adl'): Promise<unknown[]> {
    if (symbols === 'all' || symbols.length > PER_SYMBOL_ORDER_READS) {
      const all = await this.read(accountId, '/fapi/v3/openOrders', {}, 40, signal, priority);
      return this.shaped(() => list(all, '挂单列表', 10_000), false);
    }
    const rows: unknown[] = [];
    for (const symbol of symbols) {
      const answer = await this.read(accountId, '/fapi/v3/openOrders', { symbol }, 1, signal, 'adl');
      rows.push(...this.shaped(() => list(answer, '挂单列表', 10_000), false));
    }
    return rows;
  }

  /** Every open order of the account (one all-symbols read, weight 40), for the takeover check. */
  async allOpenOrders(accountId: string, { signal }: CallOptions): Promise<{ symbol: string; clientOrderId: string }[]> {
    const rows = await this.openOrders(accountId, 'all', signal, 'normal');
    return this.shaped(() => rows.map(row => {
      const item = record(row, '挂单');
      if (typeof item.symbol !== 'string' || typeof item.clientOrderId !== 'string') throw new ShapeError('挂单缺少合约或客户订单号');
      return { symbol: item.symbol, clientOrderId: item.clientOrderId };
    }), false);
  }

  /** Every open order of the account with full price/qty fields (weight 40, normal priority). */
  async allOpenOrdersDetailed(accountId: string, { signal }: CallOptions): Promise<OpenOrderSummary[]> {
    const rows = await this.openOrders(accountId, 'all', signal, 'normal');
    return this.shaped(() => rows.map(row => {
      const item = record(row, '挂单');
      if (typeof item.symbol !== 'string' || typeof item.clientOrderId !== 'string') throw new ShapeError('挂单缺少合约或客户订单号');
      const status = ORDER_STATUS[String(item.status ?? 'NEW')];
      if (!status) throw new ShapeError('挂单状态无效');
      return {
        symbol: item.symbol,
        clientOrderId: item.clientOrderId,
        orderId: identifier(item.orderId, '交易所订单号'),
        side: sideOf(item.side),
        positionSide: positionSideOf(item.positionSide),
        price: price(item.price, '委托限价'),
        quantity: num(item.origQty, '委托数量', 'positive'),
        filledQuantity: num(item.executedQty ?? '0', '成交数量'),
        status,
        ...(item.updateTime != null ? { updateTime: time(item.updateTime, '委托更新时间') } : {}),
      };
    }), false);
  }

  /** Account margin balance summary (weight 5, normal priority). */
  async accountBalance(accountId: string, { signal }: CallOptions): Promise<AsterAccountBalance> {
    const startedAt = this.now();
    const raw = await this.read(accountId, '/fapi/v3/accountWithJoinMargin', {}, 5, signal, 'normal');
    return this.shaped(() => {
      const info = record(raw, '账户余额');
      if (typeof info.canTrade !== 'boolean') throw new ShapeError('账户交易权限字段缺失或无效');
      const canTrade = info.canTrade;
      const assets = Array.isArray(info.assets) ? info.assets : [];
      const usdt = assets.find(item => isRecord(item) && item.asset === 'USDT');
      const availableBalance = info.availableBalance !== undefined
        ? num(info.availableBalance, '可用余额', 'any')
        : usdt && isRecord(usdt) && usdt.availableBalance !== undefined
          ? num(usdt.availableBalance, 'USDT可用余额', 'any')
          : '0';
      const totalWalletBalance = info.totalWalletBalance !== undefined
        ? num(info.totalWalletBalance, '钱包总额', 'any')
        : usdt && isRecord(usdt) && usdt.walletBalance !== undefined
          ? num(usdt.walletBalance, 'USDT钱包余额', 'any')
          : availableBalance;
      const totalMarginBalance = info.totalMarginBalance !== undefined
        ? num(info.totalMarginBalance, '保证金总额', 'any')
        : usdt && isRecord(usdt) && usdt.marginBalance !== undefined
          ? num(usdt.marginBalance, 'USDT保证金余额', 'any')
          : totalWalletBalance;
      return { accountId, canTrade, availableBalance, totalWalletBalance, totalMarginBalance, receivedAt: startedAt };
    }, false);
  }

  /** Position mode of the account ('one-way' or 'hedge', weight 30, normal priority). */
  async getPositionMode(accountId: string, { signal }: CallOptions): Promise<'one-way' | 'hedge'> {
    const raw = await this.read(accountId, '/fapi/v3/positionSide/dual', {}, 30, signal, 'normal');
    return this.shaped(() => {
      const info = record(raw, '持仓模式');
      if (typeof info.dualSidePosition !== 'boolean') throw new ShapeError('持仓模式字段无效');
      return info.dualSidePosition ? 'hedge' : 'one-way';
    }, false);
  }

  /** Set leverage for one symbol (weight 1, normal priority). */
  async setLeverage(accountId: string, symbol: string, leverage: number, { signal, beforeSend }: Partial<SendOptions> & CallOptions): Promise<{ symbol: string; leverage: number }> {
    const value = Math.trunc(leverage);
    if (!Number.isSafeInteger(value) || value < 1 || value > 50) throw new VenueError('not-sent', 'ASTER 杠杆倍数无效');
    const reply = await this.client.signed(
      this.creds(accountId, true),
      { method: 'POST', path: '/fapi/v3/leverage', params: { symbol, leverage: String(value) }, weight: 1, priority: 'normal', withUser: true },
      { signal, beforeSend: beforeSend ?? (() => undefined) },
    );
    const failure = classify(reply, UNWIND_ORDER_REJECTIONS, this.client.requestBudget, '设置杠杆');
    if (failure) throw failOrder(failure.kind === 'not-found' ? { ...failure, kind: 'unknown' } : failure);
    return { symbol, leverage: value };
  }

  /** Public catalog summary for all USDT perpetual contracts (normal priority, uses shared exchangeInfo cache). */
  async allLimitRules({ signal }: CallOptions): Promise<AsterContractSummary[]> {
    const symbols = await this.loadExchangeInfo('normal', signal);
    const out: AsterContractSummary[] = [];
    for (const [symbol, row] of symbols) {
      try {
        if (typeof row.quoteAsset !== 'string' || row.quoteAsset !== 'USDT') continue;
        const types = row.orderTypes ?? row.OrderType;
        if (!Array.isArray(types) || types.some(kind => typeof kind !== 'string')) continue;
        const tif = row.timeInForce;
        if (tif !== undefined && (!Array.isArray(tif) || tif.some(kind => typeof kind !== 'string'))) continue;
        const rule = limitMarketRule(row);
        const filters = Array.isArray(row.filters) ? row.filters : [];
        const pct = filters.find(item => isRecord(item) && item.filterType === 'PERCENT_PRICE');
        const percentPriceUp = pct && isRecord(pct) && pct.multiplierUp !== undefined ? price(pct.multiplierUp, '涨停倍率') : null;
        const percentPriceDown = pct && isRecord(pct) && pct.multiplierDown !== undefined ? price(pct.multiplierDown, '跌停倍率') : null;
        const tradingLimit = row.status === 'TRADING' && types.includes('LIMIT');
        const supportsGtx = tradingLimit && (!Array.isArray(tif) || tif.length === 0 || tif.includes('GTX'));
        const supportsHidden = tradingLimit && Array.isArray(tif) && tif.includes('HIDDEN');
        out.push({
          symbol,
          baseAsset: typeof row.baseAsset === 'string' ? row.baseAsset : symbol.slice(0, -4),
          contractType: typeof row.contractType === 'string' ? row.contractType : '',
          underlyingType: typeof row.underlyingType === 'string' ? row.underlyingType : '',
          status: typeof row.status === 'string' ? row.status : '',
          ...rule,
          tradable: supportsGtx || supportsHidden,
          supportsGtx,
          supportsHidden,
          quoteAsset: row.quoteAsset,
          percentPriceUp,
          percentPriceDown,
        });
      } catch {
        // Ignore single malformed contract rows so one unusual symbol cannot break universe refresh.
      }
    }
    return out;
  }

  /** Public 24h ticker snapshot for all symbols (weight 40, normal priority). */
  async tickers24h({ signal }: CallOptions): Promise<AsterTicker24h[]> {
    const reply = await this.client.public('/fapi/v3/ticker/24hr', {}, 40, 'normal', signal);
    const failure = classify(reply, TRANSFER_REJECTIONS, this.client.requestBudget, 'ticker24h');
    if (failure) throw fail(failure, false);
    return this.shaped(() => {
      const rows = list(reply.data, '24h行情', 5_000);
      const out: AsterTicker24h[] = [];
      for (const item of rows) {
        if (!isRecord(item) || typeof item.symbol !== 'string') continue;
        try {
          const lastPrice = num(item.lastPrice, '最新价');
          const quoteVolume = num(item.quoteVolume ?? '0', '24h成交额');
          const count = typeof item.count === 'number' && Number.isFinite(item.count) ? Math.trunc(item.count) : 0;
          out.push({ symbol: item.symbol, lastPrice, quoteVolume, count });
        } catch { /* skip single malformed row */ }
      }
      return out;
    }, false);
  }

  /** Public premium index & funding rate snapshot for all symbols (weight 10, normal priority). */
  async premiumIndex({ signal }: CallOptions): Promise<AsterPremiumIndex[]> {
    const reply = await this.client.public('/fapi/v3/premiumIndex', {}, 10, 'normal', signal);
    const failure = classify(reply, TRANSFER_REJECTIONS, this.client.requestBudget, 'premiumIndex');
    if (failure) throw fail(failure, false);
    return this.shaped(() => {
      const rows = list(reply.data, '资金费率', 5_000);
      const out: AsterPremiumIndex[] = [];
      for (const item of rows) {
        if (!isRecord(item) || typeof item.symbol !== 'string') continue;
        try {
          const markPrice = num(item.markPrice, '标记价格');
          const indexPrice = price(item.indexPrice, '指数价格');
          const lastFundingRate = num(item.lastFundingRate ?? '0', '资金费率', 'any');
          const nextFundingTime = time(item.nextFundingTime ?? 0, '下次结算时间');
          out.push({ symbol: item.symbol, markPrice, indexPrice, lastFundingRate, nextFundingTime });
        } catch { /* skip single malformed row */ }
      }
      return out;
    }, false);
  }

  /** Positions from positionRisk cross-checked against the account's own position list, plus canTrade and open orders. */
  async account(accountId: string, symbols: readonly string[], { signal }: CallOptions): Promise<unknown> {
    const wanted = new Set(symbols);
    // The oldest read owns the scene's freshness (Python: started), not the last one.
    const startedAt = this.now();
    const account = await this.read(accountId, '/fapi/v3/accountWithJoinMargin', {}, 5, signal, 'adl');
    const risk = await this.read(accountId, '/fapi/v3/positionRisk', {}, 5, signal, 'adl');
    const orders = await this.openOrders(accountId, [...wanted], signal);
    return this.shaped(() => {
      const info = record(account, '账户信息');
      if (typeof info.canTrade !== 'boolean') throw new ShapeError('账户交易权限无效');
      const own = new Map<string, string>();
      for (const item of list(info.positions ?? [], '账户持仓', 10_000)) {
        const row = record(item, '账户持仓行');
        if (!wanted.has(String(row.symbol))) continue;
        const amount = num(row.positionAmt, '账户持仓数量', 'any');
        if (!isZero(amount)) own.set(`${String(row.symbol)}|${positionSideOf(row.positionSide)}`, amount);
      }
      const positions: Record<string, unknown>[] = [];
      const seen = new Map<string, string>();
      for (const item of list(risk, '持仓风险', 10_000)) {
        const row = record(item, '持仓行');
        if (!wanted.has(String(row.symbol))) continue;
        const positionSide = positionSideOf(row.positionSide), amount = num(row.positionAmt, '持仓数量', 'any');
        positions.push({ symbol: row.symbol, positionSide, amount, markPrice: num(row.markPrice, '标记价格', 'positive'), updateTime: time(row.updateTime ?? 0, '持仓更新时间') });
        if (!isZero(amount)) seen.set(`${String(row.symbol)}|${positionSide}`, amount);
      }
      // The two projections must agree on every non-zero position, or the scene has not settled yet (Python check).
      if (own.size !== seen.size || [...seen].some(([key, amount]) => own.get(key) === undefined || cmp(own.get(key)!, amount) !== 0)) throw new ShapeError('账户与持仓接口的非零仓位尚未同步');
      const openOrders = orders.map(item => { const row = record(item, '挂单行'); return { symbol: row.symbol, clientOrderId: row.clientOrderId }; })
        .filter(row => wanted.has(String(row.symbol)));
      return { accountId, canTrade: info.canTrade, positions, openOrders, receivedAt: startedAt };
    }, false);
  }

  /** Every position row of the account (display only, normal priority). */
  async positions(accountId: string, { signal }: CallOptions): Promise<unknown> {
    const risk = await this.read(accountId, '/fapi/v3/positionRisk', {}, 5, signal, 'normal');
    return this.shaped(() => ({
      accountId, receivedAt: this.now(),
      positions: list(risk, '持仓风险', 10_000).map(item => {
        const row = record(item, '持仓行');
        return {
          symbol: row.symbol, positionSide: positionSideOf(row.positionSide), amount: num(row.positionAmt, '持仓数量', 'any'), entryPrice: num(row.entryPrice, '开仓均价'),
          markPrice: num(row.markPrice, '标记价格'), unrealizedProfit: num(row.unRealizedProfit ?? row.unrealizedProfit, '未实现盈亏', 'any'), updateTime: time(row.updateTime ?? 0, '持仓更新时间'),
        };
      }),
    }), false);
  }

  private async loadExchangeInfo(priority: Priority, signal: AbortSignal): Promise<Map<string, Record<string, unknown>>> {
    const at = this.now();
    if (!this.exchangeInfo || at - this.exchangeInfo.at >= RULE_TTL_MS || at < this.exchangeInfo.at) {
      const reply = await this.client.public('/fapi/v3/exchangeInfo', {}, 1, priority, signal);
      const failure = classify(reply, TRANSFER_REJECTIONS, this.client.requestBudget, 'exchangeInfo');
      if (failure) throw fail(failure, false);
      const symbols = this.shaped(() => {
        const map = new Map<string, Record<string, unknown>>();
        for (const item of list(record(reply.data, '交易规则').symbols, '合约列表', 5_000)) {
          const row = record(item, '合约规则');
          if (typeof row.symbol !== 'string' || map.has(row.symbol)) throw new ShapeError('合约规则缺少代码或重复');
          map.set(row.symbol, row);
        }
        return map;
      }, false);
      // Cached for RULE_TTL_MS from the read's start; a failed or malformed read is never cached.
      this.exchangeInfo = { at, symbols };
    }
    return this.exchangeInfo.symbols;
  }

  async rule(symbol: string, { signal }: CallOptions): Promise<unknown> {
    const symbols = await this.loadExchangeInfo('adl', signal);
    const row = symbols.get(symbol);
    if (!row) throw new VenueError('read-failed', `ASTER 没有 ${symbol} 合约`);
    return this.shaped(() => {
      const types = row.orderTypes ?? row.OrderType;
      if (!Array.isArray(types) || types.some(kind => typeof kind !== 'string')) throw new ShapeError(`${symbol} 委托类型无效`);
      if (typeof row.quoteAsset !== 'string') throw new ShapeError(`${symbol} 计价资产无效`);
      return { symbol, ...marketRule(row), tradable: row.status === 'TRADING' && types.includes('MARKET'), quoteAsset: row.quoteAsset };
    }, false);
  }

  /** Contract rules for LIMIT (GTX / HIDDEN) orders (normal priority, never spends the ADL reserve). */
  async limitRule(symbol: string, { signal }: CallOptions): Promise<LimitMarketRule> {
    const symbols = await this.loadExchangeInfo('normal', signal);
    const row = symbols.get(symbol);
    if (!row) throw new VenueError('read-failed', `ASTER 没有 ${symbol} 合约`);
    return this.shaped(() => {
      const types = row.orderTypes ?? row.OrderType;
      if (!Array.isArray(types) || types.some(kind => typeof kind !== 'string')) throw new ShapeError(`${symbol} 委托类型无效`);
      const tif = row.timeInForce;
      if (tif !== undefined && (!Array.isArray(tif) || tif.some(kind => typeof kind !== 'string'))) throw new ShapeError(`${symbol} 有效方式无效`);
      if (typeof row.quoteAsset !== 'string') throw new ShapeError(`${symbol} 计价资产无效`);
      const tradingLimit = row.status === 'TRADING' && types.includes('LIMIT');
      const supportsGtx = tradingLimit && (!Array.isArray(tif) || tif.length === 0 || tif.includes('GTX'));
      const supportsHidden = tradingLimit && Array.isArray(tif) && tif.includes('HIDDEN');
      return {
        symbol,
        ...limitMarketRule(row),
        tradable: supportsGtx || supportsHidden,
        supportsGtx,
        supportsHidden,
        quoteAsset: row.quoteAsset,
      };
    }, false);
  }

  /** Public order book depth for one symbol (normal priority). */
  async depth(symbol: string, limit: number, { signal }: CallOptions): Promise<AsterDepth> {
    const size = Math.min(Math.max(1, Math.trunc(limit)), 100);
    const startedAt = this.now();
    const reply = await this.client.public('/fapi/v3/depth', { symbol, limit: String(size) }, 2, 'normal', signal);
    const failure = classify(reply, TRANSFER_REJECTIONS, this.client.requestBudget, 'depth');
    if (failure) throw fail(failure, false);
    return this.shaped(() => {
      const row = record(reply.data, '深度盘口');
      const side = (entries: unknown, label: string): [string, string][] => list(entries, label, 1_000).map(pair => {
        if (!Array.isArray(pair) || pair.length < 2) throw new ShapeError(`${label}档位无效`);
        return [num(pair[0], `${label}价格`, 'positive'), num(pair[1], `${label}数量`, 'positive')];
      });
      const lastIdRaw = row.lastUpdateId;
      const lastUpdateId = lastIdRaw === undefined || lastIdRaw === null ? null : time(lastIdRaw, '深度序号');
      return {
        symbol,
        bids: side(row.bids, '买盘'),
        asks: side(row.asks, '卖盘'),
        lastUpdateId,
        venueTime: time(row.T ?? row.E ?? 0, '盘口时间'),
        receivedAt: startedAt,
      };
    }, false);
  }

  /** Open orders of one symbol (normal priority, weight 1). */
  async openOrdersFor(accountId: string, symbol: string, { signal }: CallOptions): Promise<OpenOrderSummary[]> {
    const rows = await this.read(accountId, '/fapi/v3/openOrders', { symbol }, 1, signal, 'normal');
    return this.shaped(() => list(rows, '挂单列表', 10_000).map(row => {
      const item = record(row, '挂单');
      if (typeof item.symbol !== 'string' || typeof item.clientOrderId !== 'string') throw new ShapeError('挂单缺少合约或客户订单号');
      const status = ORDER_STATUS[String(item.status ?? 'NEW')];
      if (!status) throw new ShapeError('挂单状态无效');
      return {
        symbol: item.symbol,
        clientOrderId: item.clientOrderId,
        orderId: identifier(item.orderId, '交易所订单号'),
        side: sideOf(item.side),
        positionSide: positionSideOf(item.positionSide),
        price: price(item.price, '委托限价'),
        quantity: num(item.origQty, '委托数量', 'positive'),
        filledQuantity: num(item.executedQty ?? '0', '成交数量'),
        status,
        ...(item.updateTime != null ? { updateTime: time(item.updateTime, '委托更新时间') } : {}),
      };
    }), false);
  }

  /** Limit order (GTX post-only by default, or HIDDEN / IOC / GTC; normal priority). One-way mode defaults to reduceOnly=true for aster-unwind compatibility. */
  async placeLimit(accountId: string, request: LimitOrderRequest, { signal, beforeSend }: SendOptions): Promise<LimitOrderReport> {
    const timeInForce = request.timeInForce ?? 'GTX';
    const reduceOnly = request.positionSide === 'BOTH' ? (request.reduceOnly ?? true) : false;
    const params: Record<string, string> = {
      symbol: request.symbol,
      side: request.side === 'buy' ? 'BUY' : 'SELL',
      positionSide: request.positionSide,
      type: 'LIMIT',
      timeInForce,
      price: request.price,
      quantity: request.quantity,
      newClientOrderId: request.clientOrderId,
      newOrderRespType: 'RESULT',
      ...(reduceOnly ? { reduceOnly: 'true' } : {}),
    };
    const reply = await this.client.signed(this.creds(accountId, true), { method: 'POST', path: '/fapi/v3/order', params, weight: 1, priority: 'normal', withUser: true }, { signal, beforeSend });
    const failure = classify(reply, UNWIND_ORDER_REJECTIONS, this.client.requestBudget, '限价下单');
    if (failure) throw failOrder(failure.kind === 'not-found' ? { ...failure, kind: 'unknown' } : failure);
    return this.shaped(() => limitOrderReport(reply.data), true);
  }

  /** Normal-priority market order (never spends the ADL reserve). */
  async placeMarket(accountId: string, request: MarketOrderRequest, { signal, beforeSend }: SendOptions): Promise<LimitOrderReport> {
    const reduceOnly = request.positionSide === 'BOTH' ? (request.reduceOnly ?? true) : false;
    const params: Record<string, string> = {
      symbol: request.symbol,
      side: request.side === 'buy' ? 'BUY' : 'SELL',
      positionSide: request.positionSide,
      type: 'MARKET',
      quantity: request.quantity,
      newClientOrderId: request.clientOrderId,
      newOrderRespType: 'RESULT',
      ...(reduceOnly ? { reduceOnly: 'true' } : {}),
    };
    const reply = await this.client.signed(this.creds(accountId, true), { method: 'POST', path: '/fapi/v3/order', params, weight: 1, priority: 'normal', withUser: true }, { signal, beforeSend });
    const failure = classify(reply, UNWIND_ORDER_REJECTIONS, this.client.requestBudget, '市价下单');
    if (failure) throw failOrder(failure.kind === 'not-found' ? { ...failure, kind: 'unknown' } : failure);
    return this.shaped(() => limitOrderReport(reply.data), true);
  }

  /** Query one limit order by clientOrderId (normal priority); null if venue answers -2013. */
  async queryOrder(accountId: string, symbol: string, clientOrderId: string, { signal }: CallOptions): Promise<LimitOrderReport | null> {
    const data = await this.read(accountId, '/fapi/v3/order', { symbol, origClientOrderId: clientOrderId }, 1, signal, 'normal');
    return data === null ? null : this.shaped(() => limitOrderReport(data), false);
  }

  /** Cancel one limit order by clientOrderId (normal priority); -2011 means already finished on venue. */
  async cancelOrder(accountId: string, symbol: string, clientOrderId: string, { signal, beforeSend, urgent }: AsterOrderSendOptions): Promise<{ missing: true } | LimitOrderReport> {
    const reply = await this.client.signed(
      this.creds(accountId, true),
      { method: 'DELETE', path: '/fapi/v3/order', params: { symbol, origClientOrderId: clientOrderId }, weight: 1, priority: 'normal', lane: urgent ? 'urgent' : 'normal', withUser: true },
      { signal, beforeSend },
    );
    const failure = classify(reply, UNWIND_ORDER_REJECTIONS, this.client.requestBudget, '限价撤单');
    if (failure?.code === CANCEL_UNKNOWN_ORDER_CODE) return { missing: true };
    if (failure) throw failOrder(failure.kind === 'not-found' ? { ...failure, kind: 'unknown' } : failure);
    return this.shaped(() => limitOrderReport(reply.data), true);
  }

  /** Modify an active limit order in-place via PUT /fapi/v3/order (weight 1); -2011/-2013 returns { missing: true }. */
  async modifyLimit(accountId: string, request: ModifyLimitOrderRequest, { signal, beforeSend, urgent }: AsterOrderSendOptions): Promise<{ missing: true } | LimitOrderReport> {
    const params: Record<string, string> = {
      symbol: request.symbol,
      origClientOrderId: request.clientOrderId,
      side: request.side === 'buy' ? 'BUY' : 'SELL',
      price: request.price,
      quantity: request.quantity,
    };
    const reply = await this.client.signed(
      this.creds(accountId, true),
      { method: 'PUT', path: '/fapi/v3/order', params, weight: 1, priority: 'normal', lane: urgent ? 'urgent' : 'normal', withUser: true },
      { signal, beforeSend },
    );
    const failure = classify(reply, UNWIND_ORDER_REJECTIONS, this.client.requestBudget, '限价改单');
    if (failure?.code === CANCEL_UNKNOWN_ORDER_CODE || failure?.code === NOT_FOUND_CODE) return { missing: true };
    if (failure) throw failOrder(failure.kind === 'not-found' ? { ...failure, kind: 'unknown' } : failure);
    return this.shaped(() => limitOrderReport(reply.data), true);
  }

  /** Place 1..5 limit orders via POST /fapi/v3/batchOrders (weight 5), classifying each item independently. */
  async placeBatchLimit(accountId: string, requests: readonly LimitOrderRequest[], { signal, beforeSend }: SendOptions): Promise<BatchOrderItemResult[]> {
    if (requests.length < 1 || requests.length > MAX_BATCH_ORDERS) {
      throw new AsterOrderError('not-sent', `批量下单数量须为 1–${MAX_BATCH_ORDERS} 笔`, null);
    }
    const batch = requests.map(request => {
      const timeInForce = request.timeInForce ?? 'GTX';
      const reduceOnly = request.positionSide === 'BOTH' ? (request.reduceOnly ?? true) : false;
      return {
        symbol: request.symbol,
        side: request.side === 'buy' ? 'BUY' : 'SELL',
        positionSide: request.positionSide,
        type: 'LIMIT',
        timeInForce,
        price: request.price,
        quantity: request.quantity,
        newClientOrderId: request.clientOrderId,
        newOrderRespType: 'RESULT',
        ...(reduceOnly ? { reduceOnly: 'true' } : {}),
      };
    });
    const reply = await this.client.signed(
      this.creds(accountId, true),
      { method: 'POST', path: '/fapi/v3/batchOrders', params: { batchOrders: JSON.stringify(batch) }, weight: 5, priority: 'normal', lane: 'normal', withUser: true },
      { signal, beforeSend },
    );
    return this.parseBatchOrderReply(reply, requests, '批量限价下单', false);
  }

  /** Modify 1..5 limit orders via PUT /fapi/v3/batchOrders (weight 5), classifying each item independently. */
  async modifyBatchLimit(accountId: string, requests: readonly ModifyLimitOrderRequest[], { signal, beforeSend, urgent }: AsterOrderSendOptions): Promise<BatchOrderItemResult[]> {
    if (requests.length < 1 || requests.length > MAX_BATCH_ORDERS) {
      throw new AsterOrderError('not-sent', `批量改单数量须为 1–${MAX_BATCH_ORDERS} 笔`, null);
    }
    const batch = requests.map(request => ({
      symbol: request.symbol,
      origClientOrderId: request.clientOrderId,
      side: request.side === 'buy' ? 'BUY' : 'SELL',
      price: request.price,
      quantity: request.quantity,
    }));
    const reply = await this.client.signed(
      this.creds(accountId, true),
      { method: 'PUT', path: '/fapi/v3/batchOrders', params: { batchOrders: JSON.stringify(batch) }, weight: 5, priority: 'normal', lane: urgent ? 'urgent' : 'normal', withUser: true },
      { signal, beforeSend },
    );
    return this.parseBatchOrderReply(reply, requests, '批量限价改单', true);
  }

  /** Cancel all open orders of one symbol via DELETE /fapi/v3/allOpenOrders (weight 1, urgent lane). */
  async cancelAllOpenOrders(accountId: string, symbol: string, { signal, beforeSend }: SendOptions): Promise<void> {
    const reply = await this.client.signed(
      this.creds(accountId, true),
      { method: 'DELETE', path: '/fapi/v3/allOpenOrders', params: { symbol }, weight: 1, priority: 'normal', lane: 'urgent', withUser: true },
      { signal, beforeSend },
    );
    const failure = classify(reply, UNWIND_ORDER_REJECTIONS, this.client.requestBudget, '整币全撤');
    if (failure) throw failOrder(failure.kind === 'not-found' ? { ...failure, kind: 'unknown' } : failure);
  }

  private parseBatchOrderReply(
    reply: { status: number; data: unknown; retryAfter: string | null },
    requests: readonly { clientOrderId: string; symbol: string }[],
    label: string,
    allowMissing: boolean,
  ): BatchOrderItemResult[] {
    const topFailure = classify(reply, UNWIND_ORDER_REJECTIONS, this.client.requestBudget, label);
    if (topFailure) throw failOrder(topFailure.kind === 'not-found' ? { ...topFailure, kind: 'unknown' } : topFailure);
    if (!Array.isArray(reply.data) || reply.data.length !== requests.length) {
      throw new AsterOrderError('uncertain', `${label}返回条数与请求不符`, null);
    }
    return reply.data.map((item, idx) => {
      const expected = requests[idx]!;
      if (isRecord(item) && typeof item.code === 'number' && Number.isSafeInteger(item.code) && item.code < 0) {
        const itemFailure = classify({ status: 400, data: item, retryAfter: reply.retryAfter }, UNWIND_ORDER_REJECTIONS, this.client.requestBudget, label);
        const err = itemFailure
          ? failOrder(itemFailure.kind === 'not-found' ? { ...itemFailure, kind: 'unknown' } : itemFailure)
          : new AsterOrderError('uncertain', `${label}单条应答异常`, item.code);
        const missing = allowMissing && (item.code === CANCEL_UNKNOWN_ORDER_CODE || item.code === NOT_FOUND_CODE);
        return { ok: false, ...(missing ? { missing: true } : {}), error: err };
      }
      try {
        const report = limitOrderReport(item);
        if (report.clientOrderId !== expected.clientOrderId || report.symbol !== expected.symbol) {
          return { ok: false, error: new AsterOrderError('uncertain', `${label}单条回报身份与原委托不符`, null) };
        }
        return { ok: true, report };
      } catch (error) {
        const message = error instanceof ShapeError ? `${label}单条应答异常：${error.message}` : `${label}单条回报解析失败`;
        return { ok: false, error: new AsterOrderError('uncertain', message, null) };
      }
    });
  }

  /** Hedge mode reduces through positionSide alone (ASTER refuses reduceOnly there); one-way mode sends reduceOnly. */
  async place(accountId: string, request: AdlOrderRequest, { signal, beforeSend }: SendOptions): Promise<unknown> {
    const params: Record<string, string> = {
      symbol: request.symbol, side: request.side === 'buy' ? 'BUY' : 'SELL', positionSide: request.positionSide, type: 'MARKET',
      quantity: request.quantity, newClientOrderId: request.clientOrderId, newOrderRespType: 'RESULT',
      ...(request.positionSide === 'BOTH' ? { reduceOnly: 'true' } : {}),
    };
    return this.write(accountId, 'POST', params, signal, beforeSend);
  }
  async query(accountId: string, symbol: string, clientOrderId: string, { signal }: CallOptions): Promise<unknown> {
    const data = await this.read(accountId, '/fapi/v3/order', { symbol, origClientOrderId: clientOrderId }, 1, signal, 'adl');
    return data === null ? null : this.shaped(() => orderReport(data), false);
  }
  async cancel(accountId: string, symbol: string, clientOrderId: string, { signal, beforeSend }: SendOptions): Promise<unknown> {
    return this.write(accountId, 'DELETE', { symbol, origClientOrderId: clientOrderId }, signal, beforeSend);
  }
  private async write(accountId: string, method: 'POST' | 'DELETE', params: Record<string, string>, signal: AbortSignal, beforeSend: () => void): Promise<unknown> {
    const reply = await this.client.signed(this.creds(accountId, true), { method, path: '/fapi/v3/order', params, weight: 1, priority: 'adl', withUser: true }, { signal, beforeSend });
    const failure = classify(reply, ORDER_REJECTIONS, this.client.requestBudget, method === 'POST' ? '下单' : '撤单');
    if (failure) throw fail(failure.kind === 'not-found' ? { ...failure, kind: 'unknown' } : failure, true);
    return this.shaped(() => orderReport(reply.data), true);
  }

  /** One forceOrders page (autoCloseType=ADL), oldest update first. A routine scan, so it never spends the ADL reserve. */
  async adlHistory(accountId: string, { from, to }: { from: number; to: number }, limit: number, { signal }: CallOptions): Promise<unknown[]> {
    const size = Math.min(Math.max(1, Math.floor(limit)), FORCE_ORDER_PAGE);
    const data = await this.read(accountId, '/fapi/v3/forceOrders', { autoCloseType: 'ADL', startTime: String(from), endTime: String(to), limit: String(size) }, 50, signal, 'normal');
    return this.shaped(() => list(data, 'ADL 历史', size).map(restEvidence).sort((a, b) => (a.updateTime as number) - (b.updateTime as number)), false);
  }

  subscribe(listener: (accountId: string, row: unknown) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
  subscribeOrders(listener: (accountId: string, row: LimitOrderReport) => void): () => void {
    this.orderListeners.add(listener);
    return () => { this.orderListeners.delete(listener); };
  }
  subscribePrefixedOrders(prefix: string, listener: (accountId: string, row: LimitOrderReport) => void): () => void {
    let set = this.prefixedOrderListeners.get(prefix);
    if (!set) {
      set = new Set();
      this.prefixedOrderListeners.set(prefix, set);
    }
    set.add(listener);
    return () => {
      set.delete(listener);
      if (set.size === 0) this.prefixedOrderListeners.delete(prefix);
    };
  }
  /** Feeds one raw user-stream message of an account; ADL closes go to ADL listeners, prefixed updates to order listeners. */
  push(accountId: string, event: unknown): void {
    const row = streamEvidence(event);
    if (row) for (const listener of this.listeners) listener(accountId, row);
    if (this.orderListeners.size) {
      const order = orderStreamUpdate(event, 'unw-');
      if (order) {
        for (const listener of this.orderListeners) {
          try { listener(accountId, order); } catch { /* keep stream isolation */ }
        }
      }
    }
    if (this.prefixedOrderListeners.size) {
      for (const [prefix, listeners] of this.prefixedOrderListeners) {
        const order = orderStreamUpdate(event, prefix);
        if (!order) continue;
        for (const listener of listeners) {
          try { listener(accountId, order); } catch { /* keep stream isolation */ }
        }
      }
    }
  }
}
