// Venue connector contract. Each connector declares its real idempotency
// identity and whether an uncertain result can be queried (plan 5.3).
import {
  exactKeys, oneOf, text, integer, decimalField, reject, parseVarOrderIdentity, type VarOrderIdentity,
  type AccountBinding, type AccountSnapshot, type Instrument, type OrderSide, type OrderType, type PositionSide, type Quote, type Venue,
} from './contracts.ts';
import { cmp } from './decimal.ts';

/**
 * not-sent: provably never left this process (local guard, pre-send refusal).
 * rejected: the venue answered with a definitive refusal; nothing rests or fills.
 * uncertain: the request may have reached the venue (timeout, reset, 5xx).
 * read-failed: a read gave no usable answer; it says nothing about any order.
 */
export type VenueErrorKind = 'not-sent' | 'rejected' | 'uncertain' | 'read-failed';
export class VenueError extends Error {
  readonly kind: VenueErrorKind;
  readonly reasonCode?: 'price_moved' | 'quote_unavailable' | 'pre_send_transient' | 'binance_position_limit';
  constructor(kind: VenueErrorKind, message: string, options?: { reasonCode?: VenueError['reasonCode'] }) {
    super(message);
    this.kind = kind;
    if (options?.reasonCode) this.reasonCode = options.reasonCode;
  }
}
/** An order located by its known venue ID is explicitly attributed to a different client order. */
export class OrderOwnerConflict extends VenueError {}
/** A verified original ID has a positive claim but no consistent final receipt. Never a booked fill. */
export class OrderFillFloor extends VenueError {
  readonly floor: CancelEvidence;
  readonly remoteId: string;
  constructor(kind: 'read-failed' | 'uncertain', message: string, remoteId: string, floor: CancelEvidence) {
    super(kind, message);
    this.floor = floor;
    this.remoteId = remoteId;
  }
}
/** Two attributable terminal reports disagree. The ledger keeps their maximum claim pending corroboration. */
export class VarTerminalConflict extends VenueError {
  readonly identity: VarOrderIdentity;
  readonly highestFill: string;
  constructor(identity: VarOrderIdentity, highestFill: string, detail: string) {
    super('read-failed', `Variational 原单终态冲突，保留已确认成交：${detail}`);
    this.identity = identity;
    this.highestFill = highestFill;
  }
}
export function checkOrderOwner(
  id: string, clientId: unknown, expectedId: string | null | undefined, expectedClientId: string | null,
  kind: 'read-failed' | 'uncertain', clientIdPattern = /^[\x21-\x7e]{1,64}$/,
): void {
  if (id === expectedId && expectedClientId !== null && typeof clientId === 'string' && clientIdPattern.test(clientId) && clientId !== expectedClientId) {
    throw new OrderOwnerConflict(kind, '原交易所编号返回了另一客户订单号，需人工核对');
  }
}

export interface ConnectorCapabilities {
  /** live: a real venue (3.0b). The executor still refuses every transport but simulated until live wiring (3.0c). */
  transport: 'simulated' | 'live';
  /** Orders carry a client order id the venue indexes and returns. */
  clientOrderId: boolean;
  queryByClientOrderId: boolean;
  cancelByClientOrderId: boolean;
  maxClientOrderIdLength: number;
  /** After this long past the send attempt the venue no longer accepts the signed request (Binance recvWindow, Bybit recv_window). */
  requestValidityMs: number;
  /**
   * Venue-native chase strategy (Bybit /v5/strategy/*). It takes no client id and no idempotency token,
   * so a create without a usable answer can never be retried or matched automatically.
   */
  chase?: true;
  /** Limit orders may be post-only (timeInForce gtx): the venue refuses or expires one that would take liquidity. Needed for a local chase lead. */
  postOnly?: true;
  /** False when placed working orders cannot be canceled via REST/WS (e.g. Variational RFQ/market). Defaults to true. */
  cancelable?: boolean;
}

export interface OrderRequest {
  clientOrderId: string;
  symbol: string;
  side: OrderSide;
  positionSide: PositionSide;
  quantity: string;
  type: OrderType;
  limitPrice: string | null;
  /**
   * ioc: whatever does not fill at once is canceled by the venue. Market orders are always ioc. gtx: post-only, a limit
   * that would fill at once is refused or expired unfilled. Absent in rows written before it existed means gtc.
   */
  timeInForce?: 'gtc' | 'ioc' | 'gtx' | 'fok';
  reduceOnly: boolean;
}

/** acknowledged proves acceptance. fill-observed proves cumulative fills while the order state still needs reconciliation. */
export type OrderStatus = 'acknowledged' | 'fill-observed' | 'new' | 'partially-filled' | 'filled' | 'canceled' | 'rejected' | 'expired';
export interface OrderReport {
  clientOrderId: string;
  remoteId: string;
  varOrderIdentity?: VarOrderIdentity;
  symbol: string;
  side: OrderSide;
  quantity: string;
  filledQuantity: string;
  averagePrice: string | null;
  status: OrderStatus;
  /** Definitive zero-fill rejections or explicit non-IOC cancellation reasons only. */
  reasonCode?: 'price_moved' | 'non_ioc';
  terminal: boolean;
  updatedAt: number;
}

export function parseOrderReport(value: unknown, request: Pick<OrderRequest, 'clientOrderId' | 'symbol' | 'side' | 'quantity'>, expectedRemoteId: string | null = null, { matchClientOrderId = true }: { matchClientOrderId?: boolean } = {}): OrderReport {
  const raw = exactKeys(value, ['clientOrderId', 'remoteId', 'symbol', 'side', 'quantity', 'filledQuantity', 'averagePrice', 'status', 'terminal', 'updatedAt'], ['varOrderIdentity', 'reasonCode']);
  const report: OrderReport = {
    clientOrderId: text(raw.clientOrderId, '客户订单号'),
    remoteId: text(raw.remoteId, '交易所订单号'),
    symbol: text(raw.symbol, '合约'),
    side: oneOf(raw.side, ['buy', 'sell'] as const, '委托方向'),
    quantity: decimalField(raw.quantity, '委托数量'),
    filledQuantity: decimalField(raw.filledQuantity, '成交数量', 'nonnegative'),
    averagePrice: raw.averagePrice === null ? null : decimalField(raw.averagePrice, '成交均价'),
    status: oneOf(raw.status, ['acknowledged', 'fill-observed', 'new', 'partially-filled', 'filled', 'canceled', 'rejected', 'expired'] as const, '委托状态'),
    terminal: typeof raw.terminal === 'boolean' ? raw.terminal : reject('report_shape', '委托终态标记无效', 502),
    updatedAt: integer(raw.updatedAt, 0, Number.MAX_SAFE_INTEGER, '委托更新时间'),
  };
  // A report for another order, or one that overstates fills, never settles this operation.
  if (report.symbol !== request.symbol) reject('report_identity', '委托回报的合约与原委托不一致', 409);
  if (raw.varOrderIdentity !== undefined) report.varOrderIdentity = parseVarOrderIdentity(raw.varOrderIdentity, report.remoteId);
  if (matchClientOrderId) checkOrderOwner(report.remoteId, report.clientOrderId, expectedRemoteId, request.clientOrderId, 'read-failed');
  if (expectedRemoteId !== null && report.remoteId !== expectedRemoteId) reject('report_identity', '回报与原交易所委托编号不一致，保留原单待核对', 409);
  if ((matchClientOrderId && report.clientOrderId !== request.clientOrderId) || report.side !== request.side || cmp(report.quantity, request.quantity) !== 0) reject('report_identity', '委托回报的身份或数量与本操作不一致', 409);
  if (cmp(report.filledQuantity, report.quantity) > 0) reject('report_overfill', '委托回报成交数量超过委托数量', 409);
  if (report.status === 'acknowledged' && cmp(report.filledQuantity, '0') !== 0) reject('report_fill', '仅有订单受理编号的回报不能确认成交', 502);
  if (report.status === 'fill-observed' && (expectedRemoteId === null || !report.varOrderIdentity || report.filledQuantity === '0')) reject('report_fill', '待核对的成交下限需要已归属的原号和正成交量', 502);
  if (report.terminal !== ['filled', 'canceled', 'rejected', 'expired'].includes(report.status)) reject('report_terminal', '委托终态与状态不一致', 502);
  if (raw.reasonCode !== undefined) {
    if (raw.reasonCode === 'price_moved' && report.status === 'rejected' && report.filledQuantity === '0') report.reasonCode = raw.reasonCode;
    else if (raw.reasonCode === 'non_ioc' && (report.status === 'canceled' || report.status === 'expired') && report.filledQuantity === '0') report.reasonCode = raw.reasonCode;
    else reject('report_shape', '拒绝或撤单原因标记与委托状态或成交量不符', 502);
  }
  if ((report.averagePrice === null) !== (cmp(report.filledQuantity, '0') === 0)) reject('report_price', '成交均价与成交数量不一致', 502);
  return report;
}

/** A stale positive is a floor for future reconciliation, never a booked fill. */
export interface CancelEvidence { updatedAt: number; filledQuantity: string; nonIoc?: true }
export function mergeCancelEvidence(previous: CancelEvidence | undefined, report: OrderReport): CancelEvidence {
  return {
    updatedAt: Math.max(previous?.updatedAt ?? 0, report.updatedAt),
    filledQuantity: previous && cmp(previous.filledQuantity, report.filledQuantity) > 0 ? previous.filledQuantity : report.filledQuantity,
    ...(previous?.nonIoc || report.reasonCode === 'non_ioc' ? { nonIoc: true } : {}),
  };
}
export function meetsCancelEvidence(evidence: CancelEvidence | undefined, report: OrderReport): boolean {
  return !evidence || (report.status !== 'acknowledged' && report.updatedAt >= evidence.updatedAt
    && cmp(report.filledQuantity, evidence.filledQuantity) >= 0);
}

/** A cancel response can race a fill. Never settle zero from that response alone. */
export async function verifyZeroFillCancellation(
  receipt: OrderReport, readOriginal: (remoteId: string) => Promise<OrderReport | null>,
  onCancelEvidence?: (report: OrderReport) => void,
): Promise<OrderReport> {
  if (!receipt.terminal || cmp(receipt.filledQuantity, '0') !== 0) return receipt;
  // Save before the next await. An enclosing deadline can expire during the GET.
  onCancelEvidence?.(receipt);
  let current: OrderReport | null = null;
  try {
    // The connector's query checks the original request, account and order ID.
    current = await readOriginal(receipt.remoteId);
  } catch (error) {
    if (error instanceof OrderOwnerConflict) throw error;
  }
  if (current && current.updatedAt >= receipt.updatedAt) {
    if (receipt.reasonCode === 'non_ioc' && current.filledQuantity === '0'
      && (current.status === 'canceled' || current.status === 'expired')) return { ...current, reasonCode: 'non_ioc' };
    return current;
  }
  if (current && (cmp(current.filledQuantity, '0') > 0 || current.reasonCode === 'non_ioc')) onCancelEvidence?.(current);
  // This may be the first response with the venue ID. Keep it for independent reconciliation.
  const { reasonCode: _reason, ...accepted } = receipt;
  return { ...accepted, status: 'acknowledged', terminal: false };
}

/** What the venue receives for a chase strategy; maxChasePrice is the worst price it may chase to. */
export interface StrategyRequest {
  symbol: string;
  side: OrderSide;
  positionSide: PositionSide;
  quantity: string;
  maxChasePrice: string;
  reduceOnly: boolean;
}
/** Local record of a chase create. clientOrderId only names the operation here and in the shared registry; the venue never sees it. */
export interface ChaseRequest extends StrategyRequest { clientOrderId: string; type: 'chase' }
export const strategyRequestOf = ({ symbol, side, positionSide, quantity, maxChasePrice, reduceOnly }: ChaseRequest): StrategyRequest => ({ symbol, side, positionSide, quantity, maxChasePrice, reduceOnly });

export const STRATEGY_ID = /^[A-Za-z0-9_-]{1,100}$/;
export interface StrategyAck { strategyId: string }
export function parseStrategyAck(value: unknown): StrategyAck {
  const raw = exactKeys(value, ['strategyId']);
  return { strategyId: text(raw.strategyId, '策略编号', STRATEGY_ID) };
}

/** working: may still place children. paused: stopped by the venue, not over. terminal: no new children. */
export type StrategyStatus = 'working' | 'paused' | 'terminal';
export interface StrategyReport {
  strategyId: string;
  symbol: string;
  side: OrderSide;
  positionSide: PositionSide;
  reduceOnly: boolean;
  quantity: string;
  filledQuantity: string;
  averagePrice: string | null;
  status: StrategyStatus;
  maxChasePrice: string;
  /** No child order still open and the children's fills add up to the strategy's executed size; a terminal status alone is not settled. */
  childrenSettled: boolean;
  /** Venue clock. */
  createdAt: number;
  updatedAt: number;
}
export type StrategyIdentity = Pick<StrategyReport, 'symbol' | 'side' | 'positionSide' | 'reduceOnly' | 'quantity' | 'maxChasePrice'> & { strategyId?: string };
/** Without expected the report is only checked for shape, as for a listing; with it, identity must match exactly. */
export function parseStrategyReport(value: unknown, expected?: StrategyIdentity): StrategyReport {
  const raw = exactKeys(value, ['strategyId', 'symbol', 'side', 'positionSide', 'reduceOnly', 'quantity', 'filledQuantity', 'averagePrice', 'status', 'maxChasePrice', 'childrenSettled', 'createdAt', 'updatedAt']);
  const flag = (item: unknown, name: string): boolean => typeof item === 'boolean' ? item : reject('report_shape', `${name}无效`, 502);
  const report: StrategyReport = {
    strategyId: text(raw.strategyId, '策略编号', STRATEGY_ID),
    symbol: text(raw.symbol, '合约'),
    side: oneOf(raw.side, ['buy', 'sell'] as const, '策略方向'),
    positionSide: oneOf(raw.positionSide, ['long', 'short'] as const, '仓位方向'),
    reduceOnly: flag(raw.reduceOnly, '只减仓标记'),
    quantity: decimalField(raw.quantity, '策略数量'),
    filledQuantity: decimalField(raw.filledQuantity, '成交数量', 'nonnegative'),
    averagePrice: raw.averagePrice === null ? null : decimalField(raw.averagePrice, '成交均价'),
    status: oneOf(raw.status, ['working', 'paused', 'terminal'] as const, '策略状态'),
    maxChasePrice: decimalField(raw.maxChasePrice, '最高追价'),
    childrenSettled: flag(raw.childrenSettled, '子单结清标记'),
    createdAt: integer(raw.createdAt, 0, Number.MAX_SAFE_INTEGER, '策略创建时间'),
    updatedAt: integer(raw.updatedAt, 0, Number.MAX_SAFE_INTEGER, '策略更新时间'),
  };
  if (expected && ((expected.strategyId !== undefined && report.strategyId !== expected.strategyId) || report.symbol !== expected.symbol || report.side !== expected.side
    || report.positionSide !== expected.positionSide || report.reduceOnly !== expected.reduceOnly || cmp(report.quantity, expected.quantity) !== 0 || cmp(report.maxChasePrice, expected.maxChasePrice) !== 0)) reject('strategy_identity', '策略的合约、方向、仓位方向、数量、最高追价或只减仓与本委托不一致', 409);
  if (cmp(report.filledQuantity, report.quantity) > 0) reject('report_overfill', '策略回报成交数量超过策略数量', 409);
  if ((report.averagePrice === null) !== (cmp(report.filledQuantity, '0') === 0)) reject('report_price', '成交均价与成交数量不一致', 502);
  return report;
}

export interface CallOptions { signal: AbortSignal }
export interface SendOptions extends CallOptions {
  /** Called synchronously right before transmission; a throw means the request was not sent. */
  beforeSend: () => void;
}
export interface PlaceOptions extends SendOptions {
  /** One Gate contract is one base-quantity step, including in historical orders. */
  expectedGateSpec?: Pick<Instrument, 'quantityStep' | 'tickSize'>;
  positionMode?: 'one-way' | 'hedge';
  /** Return an asynchronous create's receipt before its first status query, so the executor can save the venue ID. */
  ackOnly?: boolean;
  /** Planned leg's resolved asset class, keeping L084 fallback within the planned contract family. */
  expectedAssetClass?: 'crypto' | 'equity' | 'commodity';
}
export interface OrderLookupOptions extends CallOptions {
  /** Synchronous durable handoff of zero-cancel evidence and disputed lower bounds before returning to the caller. */
  onCancelEvidence?: (report: OrderReport) => void;
  /** Use the original Gate conversion even if the catalog has changed or delisted the symbol. */
  expectedGateSpec?: Pick<Instrument, 'quantityStep' | 'tickSize'>;
  /** Use the mode that the original order was prepared for, including after a takeover. */
  positionMode?: 'one-way' | 'hedge';
  /** A known venue ID is the lookup/cancel target. The returned order must still match the original client ID. */
  remoteId?: string | null;
  varOrderIdentity?: VarOrderIdentity;
  /** Original local send-to-receipt interval with clock tolerance, for older Variational rows without a typed ID. */
  varCreateWindow?: { from: number; to: number };
  /** A newly observed fill on an incomplete page must reach the ledger before another network read. */
  varPersistedFill?: Pick<OrderReport, 'filledQuantity' | 'averagePrice'>;
  varDisputedFill?: string;
  expectedAssetClass?: 'crypto' | 'equity' | 'commodity';
}

export interface QuoteOptions extends CallOptions {
  /** Optional target base-coin quantity for RFQ venues (Variational) whose quote depends on size. */
  quantity?: string;
}
export interface NativePositionsOptions extends CallOptions {
  /** Optional target symbols; when omitted, connectors return all open 1:1 native perpetual positions. */
  symbols?: readonly string[];
}

export interface BinanceCapacity {
  leverage: number;
  maxNotional: string;
  isolated: boolean;
  markPrice: string;
}
export interface BinanceTier { leverage: number; cap: string }
export interface BinanceLeverage {
  read(binding: AccountBinding, symbol: string, options: CallOptions): Promise<BinanceCapacity>;
  tiers(binding: AccountBinding, symbol: string, options: CallOptions): Promise<BinanceTier[]>;
  /** Only the native opening executor may lower a checked symbol's leverage. Always read back before trading. */
  lower(binding: AccountBinding, symbol: string, expected: BinanceCapacity, target: number, options: SendOptions): Promise<void>;
}

export interface VenueConnector {
  readonly venue: Venue;
  readonly capabilities: ConnectorCapabilities;
  readonly binanceLeverage?: BinanceLeverage;
  /** False when dynamic credentials/session for this venue are currently unavailable. */
  available?(): boolean;
  /** Called inside a fenced job acceptance. Must not write to the executor. */
  matchesBinding?(binding: AccountBinding): boolean;
  instrument(symbol: string, options: CallOptions & { refresh?: boolean }): Promise<Instrument>;
  quote(symbol: string, options: QuoteOptions): Promise<Quote>;
  /** Rechecked before a price-dependent send, including after signing or a venue clock retry. */
  quoteCurrent?(quote: Quote): boolean;
  account(binding: AccountBinding, symbols: readonly string[], options: CallOptions & { refreshMode?: boolean }): Promise<AccountSnapshot>;
  place(binding: AccountBinding, order: OrderRequest, options: PlaceOptions): Promise<OrderReport>;
  /** null means the venue answered that no order with the requested ID exists. */
  query(binding: AccountBinding, order: OrderRequest, options: OrderLookupOptions): Promise<OrderReport | null>;
  cancel(binding: AccountBinding, order: OrderRequest, options: SendOptions & OrderLookupOptions): Promise<OrderReport>;
  /** Present only with capabilities.chase. An answer only proves acceptance; fills are read with queryStrategy. */
  placeChase?(binding: AccountBinding, request: StrategyRequest, options: SendOptions): Promise<StrategyAck>;
  /** null means the venue answered that no strategy with this id exists on the account. */
  /** symbol: the contract the strategy was created on, when the caller knows it; the search is then limited to it. */
  queryStrategy?(binding: AccountBinding, strategyId: string, options: CallOptions & { symbol?: string }): Promise<StrategyReport | null>;
  /** An answer does not prove that nothing filled; the strategy must be read again. */
  stopStrategy?(binding: AccountBinding, strategyId: string, options: SendOptions): Promise<StrategyAck>;
  /**
   * Every working or paused strategy on the symbol, whenever created, plus the ended ones created within [from, to] (venue clock).
   * The answer must be complete (every page read); a listing that cannot be read in full must throw a read failure, never return part of it.
   */
  listStrategies?(binding: AccountBinding, symbol: string, window: { from: number; to: number }, options: CallOptions): Promise<StrategyReport[]>;
  /**
   * Startup check of a live account, run before it is registered: the key may read and trade futures and nothing else,
   * the account can trade, and it belongs to binding.accountId. Any throw refuses the start.
   */
  preflight?(binding: AccountBinding, options: CallOptions): Promise<void>;
  /** Read only (docs/oil.md section 9): the open positions of the symbols with entry, mark and unrealized PnL, for the PnL page. */
  pnlPositions?(binding: AccountBinding, symbols: readonly string[], options: CallOptions): Promise<PnlSnapshot>;
  /** Read only (docs/native-spread.md): single-shot native perpetual positions normalized to base-coin quantity. */
  nativePositions?(binding: AccountBinding, options: NativePositionsOptions): Promise<NativePositionsSnapshot>;
  /** Read only (docs/native-spread.md): account equity, available margin and asset balance. */
  accountBalance?(binding: AccountBinding, options: CallOptions): Promise<AccountBalanceSnapshot>;
  /** Read only (L205): every symbol currently carrying an open ordinary or algo order. */
  allOpenOrderSymbols?(binding: AccountBinding, options: CallOptions): Promise<string[]>;
  /**
   * Read only: every funding, realized-PnL and fee entry of one symbol with venue time in [from, to); rows at exactly `to` may
   * be included too (the next window reads them again under the same id). The answer is complete (every page read, every
   * row understood); anything less throws a read failure, never part of the window.
   */
  ledger?(binding: AccountBinding, symbol: string, window: { from: number; to: number }, options: CallOptions): Promise<LedgerEntry[]>;
}

/** One open position as the venue values it; unrealizedPnl in USDT, signed (a gain is positive). */
export interface PnlPosition { symbol: string; side: PositionSide; quantity: string; entryPrice: string | null; markPrice: string | null; unrealizedPnl: string }
export interface PnlSnapshot { venue: Venue; accountId: string; positions: PnlPosition[]; receivedAt: number }
/** Broad asset classification for portfolio position display; native execution allows verified 1:1 crypto and equity/ETF pairs within the same assetClass. */
export type NativePositionAssetClass = 'crypto' | 'equity' | 'other';
/** Maps an instrument asset class into NativePositionRow's crypto/equity/other classification. */
export const nativePositionAssetClass = (assetClass?: Instrument['assetClass']): NativePositionAssetClass =>
  assetClass === 'equity' ? 'equity' : assetClass === 'commodity' ? 'other' : 'crypto';
/** One open perpetual position normalized to base-coin quantity for the native cross-exchange desk. */
export interface NativePositionRow {
  symbol: string;
  /** Raw contract identifier returned by the venue (e.g. AMDSTOCKUSDT, NVDA-USDT-SWAP, NVDA). */
  venueSymbol?: string;
  /** Shared canonical ticker used for cross-venue pairing within the same assetClass. */
  canonicalBase?: string;
  assetClass?: NativePositionAssetClass;
  /** True only when the contract passed the venue's 1:1 crypto or equity/ETF native execution eligibility checks. */
  tradableNative?: boolean;
  side: PositionSide;
  quantity: string;
  contracts: string;
  contractSize: string;
  entryPrice: string | null;
  markPrice: string | null;
  notional: string | null;
  unrealizedPnl: string | null;
  leverage?: string | null;
  liquidationPrice?: string | null;
  updatedAt?: number | null;
  quoteCurrency: 'USDT' | 'USDC' | 'USDG';
  marginMode: 'cross' | 'isolated' | null;
}
export interface NativePositionsSnapshot { venue: Venue; accountId: string; positions: NativePositionRow[]; receivedAt: number }
/** Account equity and margin overview for the native execution desk. */
export interface AccountBalanceSnapshot {
  venue: Venue;
  accountId: string;
  currency: 'USDT' | 'USD' | 'USDC' | 'USDG';
  equity: string;
  available: string | null;
  walletBalance: string | null;
  unrealizedPnl: string | null;
  initialMargin: string | null;
  maintMargin: string | null;
  usdt: { equity: string | null; walletBalance: string | null; available: string | null; unrealizedPnl: string | null } | null;
  receivedAt: number;
}
/**
 * funding: a settled funding payment; realized: closing PnL; fee: trading fee (charged negative, rebate positive).
 * amount is the signed USDT cash flow into the account. id is unique per account on the venue and stable across reads.
 */
export type LedgerKind = 'funding' | 'realized' | 'fee';
export interface LedgerEntry { id: string; time: number; symbol: string; kind: LedgerKind; amount: string }
export type ChaseConnector = VenueConnector & Required<Pick<VenueConnector, 'placeChase' | 'queryStrategy' | 'stopStrategy' | 'listStrategies'>>;
export const supportsChase = (connector: VenueConnector): connector is ChaseConnector => connector.capabilities.chase === true
  && typeof connector.placeChase === 'function' && typeof connector.queryStrategy === 'function' && typeof connector.stopStrategy === 'function' && typeof connector.listStrategies === 'function';
