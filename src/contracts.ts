// Contracts the executor accepts at its boundaries. Every value that crosses a
// process, venue or storage boundary goes through one of these checks; the
// TypeScript types alone are not trusted (plan 5.2).
import { decimal, cmp } from './decimal.ts';
import { isNativeSymbol, NATIVE_SYMBOLS } from './live/native-symbols.ts';
import type { NativeTicket } from './native-contracts.ts';
import { EXECUTION_REQUEST_ID_PREFIX } from './trade-request.ts';

export class ContractError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) { super(message); this.status = status; this.code = code; }
}
export const reject = (code: string, message: string, status = 400): never => { throw new ContractError(status, code, message); };

export const CEX_VENUES = ['binance', 'bybit', 'okx'] as const;
export type CexVenue = typeof CEX_VENUES[number];
export const VENUES = ['binance', 'bybit', 'okx', 'variational', 'hyperliquid', 'aster', 'bitget'] as const;
export type Venue = typeof VENUES[number];
export const VENUE_NAMES: Record<Venue, string> = { binance: 'Binance', bybit: 'Bybit', okx: 'OKX', variational: 'Variational', hyperliquid: 'Hyperliquid', aster: 'Aster', bitget: 'Bitget' };
/** The asset each venue's linear perpetuals settle in. Aster and Bitget settle in USDT but only serve native spreads, like the USDC venues. */
export const VENUE_SETTLE_ASSET: Record<Venue, 'USDT' | 'USDC'> = { binance: 'USDT', bybit: 'USDT', okx: 'USDT', variational: 'USDC', hyperliquid: 'USDC', aster: 'USDT', bitget: 'USDT' };
/** Venues outside this list have no dedicated oil / hynix / gold contract tables: they only serve native spreads. */
export const isCexVenue = (venue: Venue): venue is CexVenue => (CEX_VENUES as readonly string[]).includes(venue);
/** Oil contracts each first-batch venue lists in the baseline catalog; ANT is read-only on Binance and absent on Bybit. */
export const OIL_SYMBOLS = ['CLUSDT', 'BZUSDT'] as const;
/** SK hynix: the ADR (SKHYUSDT) and the ordinary share (SKHYNIXUSDT); one ordinary share is ten ADRs (docs/hynix.md). */
export const HYNIX_SYMBOLS = ['SKHYUSDT', 'SKHYNIXUSDT'] as const;
export const HYNIX_ADR = 'SKHYUSDT', HYNIX_ORDINARY = 'SKHYNIXUSDT';
/** Gold against oil (docs/goldoil.md): XAUUSDT with one of the oil contracts, which it shares with the oil market. */
export const GOLD_SYMBOL = 'XAUUSDT';
export const GOLDOIL_SYMBOLS = [GOLD_SYMBOL, ...OIL_SYMBOLS] as const;
export type Market = 'oil' | 'hynix' | 'goldoil' | 'native';
export const MARKETS = ['oil', 'hynix', 'goldoil'] as const satisfies readonly Market[];
export const MARKET_SYMBOLS: Record<Market, readonly string[]> = { oil: OIL_SYMBOLS, hynix: HYNIX_SYMBOLS, goldoil: GOLDOIL_SYMBOLS, native: NATIVE_SYMBOLS };
export const MARKET_NAMES: Record<Market, string> = { oil: '原油', hynix: '海力士', goldoil: '金油', native: '原生跨所' };
/**
 * The market of a job from all its legs' contracts, never from the first alone: a gold-oil job may lead with its oil leg
 * (CLUSDT), so gold anywhere makes it gold-oil, hynix anywhere hynix, and the rest is oil (docs/goldoil.md 2).
 */
export const marketOfSymbols = (symbols: readonly string[]): Market => symbols.includes(GOLD_SYMBOL) ? 'goldoil'
  : symbols.some(symbol => (HYNIX_SYMBOLS as readonly string[]).includes(symbol)) ? 'hynix' : 'oil';
const EXECUTION_SYMBOLS = [...OIL_SYMBOLS, ...HYNIX_SYMBOLS, GOLD_SYMBOL];
/** Order/market connectors also serve the native spread desk. Legacy intent and strategy scopes stay separate. */
export const ORDER_SYMBOLS = [...EXECUTION_SYMBOLS, ...NATIVE_SYMBOLS];
export const BOOK_SYMBOLS: Record<CexVenue, readonly string[]> = { binance: [...ORDER_SYMBOLS, 'ANTUSDT'], bybit: ORDER_SYMBOLS, okx: ORDER_SYMBOLS };
export const VENUE_EXECUTION_SYMBOLS: Record<CexVenue, readonly string[]> = { binance: EXECUTION_SYMBOLS, bybit: EXECUTION_SYMBOLS, okx: EXECUTION_SYMBOLS };
export const VENUE_READ_SYMBOLS: Record<CexVenue, readonly string[]> = { binance: [...EXECUTION_SYMBOLS, 'ANTUSDT'], bybit: EXECUTION_SYMBOLS, okx: EXECUTION_SYMBOLS };
export function isOrderSymbol(venue: Venue, symbol: string, nativeSpreads: boolean): boolean {
  return (isCexVenue(venue) && VENUE_EXECUTION_SYMBOLS[venue].includes(symbol)) || (nativeSpreads && isNativeSymbol(symbol));
}
export function isBookSymbol(venue: Venue, symbol: string, nativeSpreads = true): boolean {
  return (isCexVenue(venue) && VENUE_READ_SYMBOLS[venue].includes(symbol)) || (nativeSpreads && isNativeSymbol(symbol));
}
export const ACCOUNT_MODES: Record<Venue, readonly string[]> = { binance: ['standard', 'portfolio-margin'], bybit: ['unified'], okx: ['cross', 'isolated'], variational: ['one-way'], hyperliquid: ['one-way'], aster: ['one-way'], bitget: ['one-way'] };
/** Venues whose connector places post-only limit orders, so a local chase lead may run there (docs/oil.md sections 8 and 10). */
export const LOCAL_CHASE_VENUES: readonly CexVenue[] = ['binance', 'okx'];
export type Environment = 'simulated' | 'mainnet';

type Json = Record<string, unknown>;
export const isObject = (value: unknown): value is Json => value !== null && typeof value === 'object' && !Array.isArray(value);
export function exactSecretKeys(value: unknown, required: readonly string[], optional: readonly string[] = []): Json {
  return validateKeys(value, required, optional, false);
}
export function exactKeys(value: unknown, required: readonly string[], optional: readonly string[] = []): Json {
  return validateKeys(value, required, optional, true);
}
function validateKeys(value: unknown, required: readonly string[], optional: readonly string[], echoField: boolean): Json {
  if (!isObject(value)) return reject('invalid_shape', '参数必须是对象');
  const allowed = new Set([...required, ...optional]);
  const extra = Object.keys(value).find(key => !allowed.has(key));
  if (extra !== undefined) reject('unknown_field', echoField ? `不支持的字段：${extra.slice(0, 40)}` : '包含不支持的字段');
  const missing = required.find(key => !Object.hasOwn(value, key));
  if (missing) reject('missing_field', `缺少字段：${missing}`);
  return value;
}
export function oneOf<T extends string>(value: unknown, options: readonly T[], name: string): T {
  if (typeof value !== 'string' || !options.includes(value as T)) return reject('invalid_value', `${name}无效`);
  return value as T;
}
export function text(value: unknown, name: string, pattern = /^[\x21-\x7e]{1,64}$/): string {
  if (typeof value !== 'string' || !pattern.test(value)) return reject('invalid_value', `${name}无效`);
  return value;
}
export function integer(value: unknown, minimum: number, maximum: number, name: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < minimum || (value as number) > maximum) return reject('invalid_value', `${name}须为 ${minimum} 至 ${maximum} 的整数`);
  return value as number;
}
export function decimalField(value: unknown, name: string, sign: 'positive' | 'nonnegative' | 'any' = 'positive'): string {
  try { return decimal(value, sign); } catch { return reject('invalid_decimal', `${name}必须是${sign === 'positive' ? '正的' : sign === 'nonnegative' ? '非负的' : ''}十进制字符串`); }
}
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isVersionedExecutionRequestId = (value: unknown): value is string =>
  typeof value === 'string' && value.startsWith(EXECUTION_REQUEST_ID_PREFIX) && UUID.test(value.slice(EXECUTION_REQUEST_ID_PREFIX.length));
export const isExecutionRequestId = (value: unknown): value is string =>
  (typeof value === 'string' && UUID.test(value)) || isVersionedExecutionRequestId(value);

/**
 * An account is the venue's real principal; a credential version is only a
 * binding to it. Rotating a key keeps the account key and raises the version.
 */
export interface AccountBinding {
  venue: Venue;
  environment: Environment;
  accountId: string;
  accountMode: string;
  credentialVersion: number;
}
export const accountKey = (binding: Pick<AccountBinding, 'venue' | 'environment' | 'accountId'>): string => `${binding.venue}:${binding.environment}:${binding.accountId}`;
export function parseBinding(value: unknown): AccountBinding {
  const raw = exactKeys(value, ['venue', 'environment', 'accountId', 'accountMode', 'credentialVersion']);
  const venue = oneOf(raw.venue, VENUES, '交易所');
  return {
    venue,
    environment: oneOf(raw.environment, ['simulated', 'mainnet'] as const, '环境'),
    accountId: text(raw.accountId, '账户真实身份', /^[0-9A-Za-z_-]{1,64}$/),
    accountMode: oneOf(raw.accountMode, ACCOUNT_MODES[venue], '账户模式'),
    credentialVersion: integer(raw.credentialVersion, 1, Number.MAX_SAFE_INTEGER, '凭据版本'),
  };
}

/** Executable contract. Display names never authorize execution. */
export interface Instrument {
  venue: Venue;
  symbol: string;
  kind: 'linear-perpetual';
  settleAsset: 'USDT' | 'USDC';
  contractSize: string;
  tickSize: string;
  quantityStep: string;
  minQuantity: string;
  maxQuantity: string;
  maxMarketQuantity: string;
  minNotional: string;
  catalogVersion: string;
  assetClass?: 'crypto' | 'equity';
}
export function parseInstrument(value: unknown, venue: Venue, symbol: string): Instrument {
  const raw = exactKeys(value, ['venue', 'symbol', 'kind', 'settleAsset', 'contractSize', 'tickSize', 'quantityStep', 'minQuantity', 'maxQuantity', 'maxMarketQuantity', 'minNotional', 'catalogVersion'], ['assetClass']);
  if (raw.venue !== venue || raw.symbol !== symbol) reject('instrument_identity', '合约目录身份与请求不一致', 502);
  const settleAssets = [VENUE_SETTLE_ASSET[venue]] as const;
  const assetClass = raw.assetClass === undefined ? undefined : oneOf(raw.assetClass, ['crypto', 'equity'] as const, '合约资产类别');
  const instrument: Instrument = {
    venue, symbol,
    kind: oneOf(raw.kind, ['linear-perpetual'] as const, '合约类型'),
    settleAsset: oneOf(raw.settleAsset, settleAssets, '结算币'),
    contractSize: decimalField(raw.contractSize, '合约乘数'),
    tickSize: decimalField(raw.tickSize, '价格步长'),
    quantityStep: decimalField(raw.quantityStep, '数量步长'),
    minQuantity: decimalField(raw.minQuantity, '最小数量'),
    maxQuantity: decimalField(raw.maxQuantity, '最大数量'),
    maxMarketQuantity: decimalField(raw.maxMarketQuantity, '市价单最大数量'),
    minNotional: decimalField(raw.minNotional, '最小名义金额', 'nonnegative'),
    catalogVersion: text(raw.catalogVersion, '目录版本'),
    ...(assetClass !== undefined ? { assetClass } : {}),
  };
  if (cmp(instrument.minQuantity, instrument.maxQuantity) > 0) reject('instrument_rule', '合约数量规则不一致', 502);
  return instrument;
}

/**
 * Top of book with its own provenance. receivedAt is the local wall clock when
 * this process received it; forwarding must keep the original value (plan 4.1).
 */
export interface Quote {
  venue: Venue;
  symbol: string;
  bid: string;
  ask: string;
  sourceTime: number | null;
  receivedAt: number;
  connectionGeneration: number;
  sequence: number | null;
  complete: boolean;
}
export function parseQuote(value: unknown, venue: Venue, symbol: string): Quote {
  const raw = exactKeys(value, ['venue', 'symbol', 'bid', 'ask', 'sourceTime', 'receivedAt', 'connectionGeneration', 'sequence', 'complete']);
  if (raw.venue !== venue || raw.symbol !== symbol) reject('quote_identity', '盘口来源与请求合约不一致', 502);
  if (typeof raw.complete !== 'boolean') reject('quote_shape', '盘口完整性标记无效', 502);
  const quote: Quote = {
    venue, symbol,
    bid: decimalField(raw.bid, '买一价'), ask: decimalField(raw.ask, '卖一价'),
    sourceTime: raw.sourceTime === null ? null : integer(raw.sourceTime, 0, Number.MAX_SAFE_INTEGER, '来源时间'),
    receivedAt: integer(raw.receivedAt, 0, Number.MAX_SAFE_INTEGER, '接收时间'),
    connectionGeneration: integer(raw.connectionGeneration, 0, Number.MAX_SAFE_INTEGER, '连接代次'),
    sequence: raw.sequence === null ? null : integer(raw.sequence, 0, Number.MAX_SAFE_INTEGER, '序列'),
    complete: raw.complete as boolean,
  };
  if (cmp(quote.bid, quote.ask) >= 0) reject('quote_crossed', '盘口交叉，暂不使用', 502);
  return quote;
}

/** Freshness is judged from the original receive time; staleness, gaps and future stamps are refusals, not warnings. */
export function checkQuoteFresh(quote: Quote, now: number, maxAgeMs: number, futureToleranceMs: number): void {
  const name = `${VENUE_NAMES[quote.venue]} ${quote.symbol}`;
  if (!quote.complete) reject('quote_incomplete', `${name} 盘口不完整（序列缺口或重建中），暂不下单`, 409);
  const source = quote.sourceTime ?? quote.receivedAt;
  if (Math.max(source, quote.receivedAt) - now > futureToleranceMs) reject('quote_future', `${name} 盘口时间超前，请检查时钟`, 409);
  const age = now - Math.min(source, quote.receivedAt);
  if (age > maxAgeMs) reject('quote_stale', `${name} 盘口已过期（${age} 毫秒，上限 ${maxAgeMs} 毫秒）`, 409);
}

export type PositionSide = 'long' | 'short';
export interface Position { symbol: string; side: PositionSide; quantity: string }
export const VAR_ORDER_ID_FIELDS = ['rfq_id', 'order_id', 'id'] as const;
export type VarOrderIdField = typeof VAR_ORDER_ID_FIELDS[number];
export type VarOrderIdentity = { source: VarOrderIdField } & Partial<Record<VarOrderIdField, string>>;

export function parseVarOrderIdentity(value: unknown, remoteId: string): VarOrderIdentity {
  const raw = exactKeys(value, ['source'], VAR_ORDER_ID_FIELDS);
  const source = oneOf(raw.source, VAR_ORDER_ID_FIELDS, 'Variational 原号字段');
  const result: VarOrderIdentity = { source };
  for (const key of VAR_ORDER_ID_FIELDS) if (raw[key] !== undefined) result[key] = text(raw[key], 'Variational 委托编号');
  if (result[source] !== remoteId) reject('report_identity', 'Variational 原号与其字段不符', 409);
  return result;
}

export function sameVarOrder(a: VarOrderIdentity, b: VarOrderIdentity): boolean {
  const shared = VAR_ORDER_ID_FIELDS.filter(key => a[key] !== undefined && b[key] !== undefined);
  return shared.length > 0 && shared.every(key => a[key] === b[key]);
}

export interface OpenOrder { symbol: string; clientOrderId: string | null; remoteId: string; varOrderIdentity?: VarOrderIdentity }
export interface AccountSnapshot {
  venue: Venue;
  accountId: string;
  positionModes: Record<string, 'one-way' | 'hedge'>;
  positions: Position[];
  openOrders: OpenOrder[];
  receivedAt: number;
}
export function parseAccountSnapshot(value: unknown, venue: Venue): AccountSnapshot {
  const raw = exactKeys(value, ['venue', 'accountId', 'positionModes', 'positions', 'openOrders', 'receivedAt']);
  if (raw.venue !== venue) reject('account_identity', '账户快照来源与请求交易所不一致', 502);
  if (!isObject(raw.positionModes) || !Array.isArray(raw.positions) || !Array.isArray(raw.openOrders)) return reject('account_shape', '账户快照结构无效', 502);
  const positionModes: Record<string, 'one-way' | 'hedge'> = {};
  for (const [symbol, mode] of Object.entries(raw.positionModes)) positionModes[text(symbol, '合约')] = oneOf(mode, ['one-way', 'hedge'] as const, '持仓模式');
  const seen = new Set<string>();
  const positions = raw.positions.map(item => {
    const position = exactKeys(item, ['symbol', 'side', 'quantity']);
    const parsed: Position = { symbol: text(position.symbol, '合约'), side: oneOf(position.side, ['long', 'short'] as const, '仓位方向'), quantity: decimalField(position.quantity, '仓位数量', 'nonnegative') };
    const key = `${parsed.symbol}:${parsed.side}`;
    if (seen.has(key)) reject('account_duplicate_position', '交易所返回重复仓位，暂不使用', 502);
    seen.add(key);
    return parsed;
  });
  const openOrders = raw.openOrders.map(item => {
    const order = exactKeys(item, ['symbol', 'clientOrderId', 'remoteId'], ['varOrderIdentity']);
    const remoteId = text(order.remoteId, '交易所订单号');
    return { symbol: text(order.symbol, '合约'), clientOrderId: order.clientOrderId === null ? null : text(order.clientOrderId, '客户订单号'), remoteId,
      ...(order.varOrderIdentity === undefined ? {} : { varOrderIdentity: parseVarOrderIdentity(order.varOrderIdentity, remoteId) }) };
  });
  return { venue, accountId: text(raw.accountId, '账户真实身份', /^[0-9A-Za-z_-]{1,64}$/), positionModes, positions, openOrders, receivedAt: integer(raw.receivedAt, 0, Number.MAX_SAFE_INTEGER, '接收时间') };
}
export function positionOf(snapshot: AccountSnapshot, symbol: string, side: PositionSide): string {
  return snapshot.positions.find(item => item.symbol === symbol && item.side === side)?.quantity ?? '0';
}

export type OrderSide = 'buy' | 'sell';
export type OrderType = 'market' | 'limit';
/**
 * chase: a venue-native chase strategy, lead leg on Bybit only; it is a strategy, not an order.
 * local-chase: post-only limit orders the executor itself moves to the same-side best price, on Binance or OKX; the lead,
 * and the hedge of a two-leg intent (docs/oil.md 13), which goes to market once its chaseTimeoutMs has passed.
 */
export type LegOrderType = OrderType | 'chase' | 'local-chase';
export type Action = 'open' | 'close';
export const orderSideOf = (action: Action, side: PositionSide): OrderSide => (action === 'open') === (side === 'long') ? 'buy' : 'sell';

/**
 * One leg as asked. Exactly one of quantity (native contract quantity) and barrels is set; barrels are converted to the
 * leg's native quantity at preview from the venue's contract size and step, so the page never has to know either.
 */
/** Each leg names quantity, barrels (oil) or notional (hynix, USDT); the preview turns barrels and notional into quantity. */
/**
 * priceBound: a market leg's own price bound, only ever tighter than the preview's basis-point band (the spread rules pass
 * the bounds that keep the spread on their threshold, docs/hynix.md 8.2); absent on every manual order.
 */
/** chaseTimeoutMs: a chasing hedge only; how long one unhedged gap may chase before the rest goes to market (docs/oil.md 13). */
export interface LegIntent { venue: Venue; symbol: string; side: PositionSide; quantity: string | null; barrels: string | null; notional?: string | null; orderType: LegOrderType; limitPrice: string | null; priceBound?: string; chaseTimeoutMs?: number }
/**
 * cross-exchange: one contract (the top-level symbol), two venues, opposite sides. same-exchange: one venue, one BZUSDT and
 * one CLUSDT leg, opposite sides; each leg names its contract and there is no top-level symbol (null here).
 * maxSlippageBps: how far either book may move against the preview before the lead is sent; null uses the executor default.
 */
export const PRESETS = ['cross-exchange', 'same-exchange'] as const;
export type Preset = typeof PRESETS[number];
/**
 * The lead split into count parts sent intervalMs apart, each hedged before the next; absent is one batch. fit (a close
 * only): when the quantities cannot be split into count batches, the most batches they can be split into, down to one.
 */
export interface BatchIntent { count: number; intervalMs: number; fit?: true }
export interface PairIntent { market: Market; preset: Preset; symbol: string | null; action: Action; timeoutMs: number; maxSlippageBps: number | null; legs: [LegIntent, LegIntent]; batches?: BatchIntent; native?: NativeTicket }
/** reduce closes part of the larger hynix leg, add opens more of the smaller one (docs/hynix.md 7.3). */
export const REBALANCE_METHODS = ['reduce', 'add'] as const;
/**
 * One order that levels the notional of the two hynix legs one venue's account holds. The contract, side and quantity are
 * not part of the request: the executor works them out from the positions and books it reads at preview.
 */
export interface RebalanceIntent { market: 'hynix'; preset: 'rebalance'; venue: Venue; method: typeof REBALANCE_METHODS[number]; timeoutMs: number; maxSlippageBps: number | null }
export type Intent = PairIntent | RebalanceIntent;
export const MAX_SLIPPAGE_BPS = 1_000;
export const MAX_BATCHES = 20;
export const MAX_BATCH_INTERVAL_MS = 600_000;
/** A chasing hedge's default and allowed time to chase one unhedged gap before the rest goes to market. */
export const HEDGE_CHASE_TIMEOUT_MS = 10_000;
export const MIN_HEDGE_CHASE_TIMEOUT_MS = 1_000;
export const MAX_HEDGE_CHASE_TIMEOUT_MS = 600_000;
/** A hynix rebalance (preset 'rebalance') or a two-leg intent. */
export function parseIntent(value: unknown): Intent {
  return isObject(value) && value.preset === 'rebalance' ? parseRebalanceIntent(value) : parsePairIntent(value);
}
/**
 * Two legs of one market with opposite sides: one contract on two venues, or the market's two contracts on one venue (oil:
 * BZ against CL; hynix: the ADR against the ordinary share, docs/hynix.md). A rebalance body is refused as an unknown preset.
 */
export function parsePairIntent(value: unknown): PairIntent {
  const raw = exactKeys(value, ['market', 'preset', 'action', 'timeoutMs', 'legs'], ['symbol', 'maxSlippageBps', 'batches']);
  const market = oneOf(raw.market, MARKETS, '品种'), hynix = market === 'hynix', goldoil = market === 'goldoil';
  // Hynix and gold-oil size by equal USDT notional (their legs' units differ); oil by barrels.
  const byNotional = market !== 'oil';
  const symbols = MARKET_SYMBOLS[market], symbolName = `${MARKET_NAMES[market]}合约`;
  const preset = oneOf(raw.preset, PRESETS, '交易预设'), same = preset === 'same-exchange';
  // The cross-exchange body keeps its required top-level symbol; a same-exchange one names its contracts on the legs.
  if (!same && !Object.hasOwn(raw, 'symbol')) reject('missing_field', '缺少字段：symbol');
  if (same && raw.symbol !== undefined) reject('unknown_field', '同所预设的合约写在每条腿上，不设顶层 symbol');
  // Gold-oil across venues is gold only: an oil contract across venues belongs to the oil market.
  const symbol = same ? null : goldoil ? oneOf(raw.symbol, [GOLD_SYMBOL] as const, '金油跨所合约') : oneOf(raw.symbol, symbols, symbolName);
  const action = oneOf(raw.action, ['open', 'close'] as const, '开平仓操作');
  if (!Array.isArray(raw.legs) || raw.legs.length !== 2) reject('leg_count', same ? '同所双腿需要正好两条腿' : '跨所双腿需要正好两条腿');
  const legs = (raw.legs as unknown[]).map(item => {
    // Oil sizes by barrels, hynix by USDT notional; each market refuses the other's field as unknown.
    const leg = exactKeys(item, same ? ['venue', 'symbol', 'side', 'orderType'] : ['venue', 'side', 'orderType'], ['quantity', byNotional ? 'notional' : 'barrels', 'limitPrice', 'priceBound', 'chaseTimeoutMs']);
    const venue = oneOf(leg.venue, CEX_VENUES, '交易所');
    const legSymbol = symbol ?? oneOf(leg.symbol, symbols, symbolName);
    if (!VENUE_EXECUTION_SYMBOLS[venue].includes(legSymbol)) reject('venue_symbol', `${VENUE_NAMES[venue]} 不支持 ${legSymbol} 执行`);
    const sized = byNotional ? leg.notional : leg.barrels;
    if (leg.quantity == null && sized == null) reject('missing_field', byNotional ? '缺少字段：quantity（或按名义金额下单的 notional）' : '缺少字段：quantity（或按桶数下单的 barrels）');
    if (leg.quantity != null && sized != null) reject('quantity_or_barrels', byNotional ? '每腿数量与名义金额只能填一个' : '每腿数量与桶数只能填一个');
    const orderType = oneOf(leg.orderType, ['market', 'limit', 'chase', 'local-chase'] as const, '下单方式');
    // A local chase may name its own chase bound (highest buy, lowest sell); without one the preview bound is used.
    const limitPrice = leg.limitPrice === undefined || leg.limitPrice === null ? null : decimalField(leg.limitPrice, orderType === 'local-chase' ? '追价界限' : '限价');
    if (orderType !== 'local-chase' && (orderType === 'limit') !== (limitPrice !== null)) reject('limit_price', orderType === 'limit' ? '限价单需要限价' : orderType === 'chase' ? '追价策略不设限价（最高追价取预览的价格保护界限）' : '市价单不设限价');
    const priceBound = leg.priceBound === undefined ? undefined : decimalField(leg.priceBound, '价格界限');
    if (priceBound !== undefined && orderType !== 'market') reject('limit_price', '只有市价腿可以自带价格界限');
    const chaseTimeoutMs = leg.chaseTimeoutMs === undefined || leg.chaseTimeoutMs === null ? undefined : integer(leg.chaseTimeoutMs, MIN_HEDGE_CHASE_TIMEOUT_MS, MAX_HEDGE_CHASE_TIMEOUT_MS, '对冲追价时限毫秒数');
    return {
      venue, symbol: legSymbol, side: oneOf(leg.side, ['long', 'short'] as const, '仓位方向'),
      quantity: leg.quantity == null ? null : decimalField(leg.quantity, '每腿数量'), barrels: leg.barrels == null ? null : decimalField(leg.barrels, '每腿桶数'),
      ...(byNotional ? { notional: leg.notional == null ? null : decimalField(leg.notional, '每腿名义金额') } : {}),
      orderType, limitPrice, ...(priceBound !== undefined ? { priceBound } : {}), ...(chaseTimeoutMs !== undefined ? { chaseTimeoutMs } : {}),
    };
  }) as [LegIntent, LegIntent];
  if (same) {
    if (legs[0].venue !== legs[1].venue) reject('cross_venue', '同所双腿须选择同一个交易所');
    if (goldoil ? legs.filter(leg => leg.symbol === GOLD_SYMBOL).length !== 1 : legs[0].symbol === legs[1].symbol) {
      reject('same_symbol', hynix ? '同所双腿须一腿 SKHYUSDT、一腿 SKHYNIXUSDT' : goldoil ? '金油同所双腿须一腿 XAUUSDT、一腿 CLUSDT 或 BZUSDT' : '同所双腿须一腿 BZUSDT、一腿 CLUSDT');
    }
  } else if (legs[0].venue === legs[1].venue) reject('same_venue', '跨所双腿须选择两个不同交易所');
  if (legs[0].side === legs[1].side) reject('same_side', '双腿方向必须相反');
  if ((legs[0].barrels === null) !== (legs[1].barrels === null)) reject('quantity_mode', '两腿须同时按数量或同时按桶数下单');
  if (legs[0].barrels !== null && cmp(legs[0].barrels, legs[1].barrels as string) !== 0) reject('unbalanced', `两腿桶数不相等：${legs[0].barrels} 与 ${legs[1].barrels}`);
  if (byNotional) {
    const [a, b] = legs.map(leg => leg.notional ?? null);
    if ((a === null) !== (b === null)) reject('quantity_mode', '两腿须同时按数量或同时按名义金额下单');
    if (a !== null && cmp(a, b as string) !== 0) reject('unbalanced', `两腿名义金额不相等：${a} 与 ${b}`);
    // Quantities may differ only to close what is held; an open sized per leg could put almost all of it on one side.
    if (action === 'open' && a === null) reject('open_requires_notional', `${MARKET_NAMES[market]}开仓须按每腿相同的名义金额下单；按各腿数量只用于平仓`);
  }
  // The hedge must go out for whatever the lead filled; a strategy that may rest or pause cannot do that. A local chase can,
  // since it goes to market once its time is up (docs/oil.md 13); it chases to the preview bound only.
  if (legs[1].orderType === 'chase') reject('chase_unsupported', '原生追价只能用于首腿；对冲腿可用市价或本地追价（Binance、OKX）');
  if (legs[1].orderType === 'local-chase') {
    if (!(LOCAL_CHASE_VENUES as readonly Venue[]).includes(legs[1].venue)) reject('chase_unsupported', '对冲腿本地追价只用于 Binance 或 OKX');
    if (legs[1].limitPrice !== null) reject('limit_price', '对冲腿追价不设界限：追到价格保护界限，超过追价时限后剩余按市价补齐');
    legs[1].chaseTimeoutMs ??= HEDGE_CHASE_TIMEOUT_MS;
  } else if (legs[1].chaseTimeoutMs !== undefined) reject('invalid_value', '只有本地追价的对冲腿可以设追价时限');
  if (legs[0].chaseTimeoutMs !== undefined) reject('invalid_value', '追价时限只用于对冲腿');
  if (legs[0].orderType === 'chase' && legs[0].venue !== 'bybit') reject('chase_unsupported', '只有 Bybit 支持原生追价策略');
  if (legs[0].orderType === 'local-chase' && !(LOCAL_CHASE_VENUES as readonly Venue[]).includes(legs[0].venue)) reject('chase_unsupported', '本地追价只用于 Binance 或 OKX 首腿；Bybit 请用原生追价');
  const maxSlippageBps = raw.maxSlippageBps === undefined || raw.maxSlippageBps === null ? null : integer(raw.maxSlippageBps, 1, MAX_SLIPPAGE_BPS, '价格保护基点');
  const timeoutMs = integer(raw.timeoutMs, 30_000, 3_600_000, '最长执行毫秒数');
  let batches: BatchIntent | undefined;
  if (raw.batches !== undefined && raw.batches !== null) {
    const batch = exactKeys(raw.batches, ['count', 'intervalMs'], ['fit']);
    if (batch.fit !== undefined && batch.fit !== true) reject('invalid_value', 'fit 只能为 true');
    if (batch.fit === true && action !== 'close') reject('batch_unsupported', '按持有量降低批数只用于平仓');
    batches = { count: integer(batch.count, 1, MAX_BATCHES, '批次数'), intervalMs: integer(batch.intervalMs, 0, MAX_BATCH_INTERVAL_MS, '批次间隔毫秒数'), ...(batch.fit === true ? { fit: true as const } : {}) };
    if (batches.count > 1 && legs[0].orderType !== 'market' && legs[0].orderType !== 'local-chase') reject('batch_unsupported', '分批只用于首腿市价或本地追价');
    if ((batches.count - 1) * batches.intervalMs >= timeoutMs) reject('batch_timeout', `${batches.count} 批、每批间隔 ${batches.intervalMs} 毫秒超过最长执行时间`);
    if (batches.count === 1) batches = undefined;
  }
  return { market, preset, symbol, action, timeoutMs, maxSlippageBps, legs, ...(batches ? { batches } : {}) };
}
/**
 * Four legs (docs/oil.md 11): two venues, each trading the market's two contracts on opposite sides, every contract on
 * opposite sides across the two venues, all four legs sized alike (oil barrels, hynix notional). legs are venue A's lead
 * and hedge, then venue B's; each venue's pair is parsed as a same-exchange intent, which the executor runs as its own job.
 */
export interface FourLegIntent {
  market: Market; preset: 'four-leg'; action: Action; timeoutMs: number; maxSlippageBps: number | null; batches?: BatchIntent;
  legs: [LegIntent, LegIntent, LegIntent, LegIntent]; parts: [PairIntent, PairIntent];
}
export function parseFourLegIntent(value: unknown): FourLegIntent {
  const raw = exactKeys(value, ['market', 'preset', 'action', 'timeoutMs', 'legs'], ['maxSlippageBps', 'batches']);
  if (raw.preset !== 'four-leg') reject('invalid_value', '交易预设须为 four-leg');
  if (!Array.isArray(raw.legs) || raw.legs.length !== 4) reject('leg_count', '四腿需要正好四条腿：甲所首腿、甲所对冲腿、乙所首腿、乙所对冲腿');
  const common = { market: raw.market, preset: 'same-exchange', action: raw.action, timeoutMs: raw.timeoutMs, ...(raw.maxSlippageBps !== undefined ? { maxSlippageBps: raw.maxSlippageBps } : {}), ...(raw.batches !== undefined ? { batches: raw.batches } : {}) };
  const legs = raw.legs as unknown[];
  const parts = [parsePairIntent({ ...common, legs: legs.slice(0, 2) }), parsePairIntent({ ...common, legs: legs.slice(2, 4) })] as [PairIntent, PairIntent];
  const [a, b] = parts, hynix = a.market === 'hynix';
  if (a.market === 'goldoil') reject('four_leg_market', '金油暂不支持四腿');
  if (parts.some(part => part.legs[1].orderType === 'local-chase')) reject('chase_unsupported', '四腿的对冲腿不支持本地追价');
  if (a.legs[0].venue === b.legs[0].venue) reject('same_venue', '四腿须选择两个不同交易所');
  for (const leg of a.legs) if (b.legs.find(other => other.symbol === leg.symbol)?.side === leg.side) reject('same_side', `四腿中 ${leg.symbol} 在两个交易所的方向必须相反`);
  const all = [...a.legs, ...b.legs] as FourLegIntent['legs'];
  const sizes = all.map(leg => hynix ? leg.notional ?? null : leg.barrels);
  if (sizes.some(size => size === null)) reject('quantity_mode', hynix ? '四腿须按每腿相同的名义金额下单' : '四腿须按每腿相同的桶数下单');
  if (sizes.some(size => cmp(size as string, sizes[0] as string) !== 0)) reject('unbalanced', hynix ? `四腿名义金额须相等：${sizes.join('、')}` : `四腿桶数须相等：${sizes.join('、')}`);
  return { market: a.market, preset: 'four-leg', action: a.action, timeoutMs: a.timeoutMs, maxSlippageBps: a.maxSlippageBps, ...(a.batches ? { batches: a.batches } : {}), legs: all, parts };
}
function parseRebalanceIntent(value: unknown): RebalanceIntent {
  const raw = exactKeys(value, ['market', 'preset', 'venue', 'method', 'timeoutMs'], ['maxSlippageBps']);
  if (oneOf(raw.market, MARKETS, '品种') !== 'hynix') reject('rebalance_market', '单腿调平只用于海力士');
  const venue = oneOf(raw.venue, CEX_VENUES, '交易所');
  for (const symbol of HYNIX_SYMBOLS) if (!VENUE_EXECUTION_SYMBOLS[venue].includes(symbol)) reject('venue_symbol', `${VENUE_NAMES[venue]} 不支持 ${symbol} 执行`);
  const method = oneOf(raw.method, REBALANCE_METHODS, '调平方式');
  const maxSlippageBps = raw.maxSlippageBps === undefined || raw.maxSlippageBps === null ? null : integer(raw.maxSlippageBps, 1, MAX_SLIPPAGE_BPS, '价格保护基点');
  return { market: 'hynix', preset: 'rebalance', venue, method, timeoutMs: integer(raw.timeoutMs, 30_000, 3_600_000, '最长执行毫秒数'), maxSlippageBps };
}

/** Confirmation body; confirmLive in the prototype authorizes only the simulated transport. */
export interface Confirm { previewId: string; requestId: string; confirmLive: true }
export function parseConfirm(value: unknown): Confirm {
  const raw = exactKeys(value, ['previewId', 'requestId', 'confirmLive']);
  if (raw.confirmLive !== true) reject('confirm_required', '请从有效预览明确确认执行');
  const previewId = text(raw.previewId, '预览编号', UUID);
  if (!isExecutionRequestId(raw.requestId)) return reject('invalid_value', '请求编号无效');
  return { previewId, requestId: raw.requestId, confirmLive: true };
}

/**
 * Hard notional caps in USDT for the live canary's jobs (plan 7, 3.0). perJob bounds one job; totalOpen bounds the sum over
 * every opening job this data directory has accepted. Both are fixed at startup; nothing on the page or the API changes them.
 * The service runs without caps.
 */
export interface NotionalLimits { perJob: string; totalOpen: string }
const NOTIONAL_LIMIT_CEILING = '1000000000';
export function parseNotionalLimits(value: unknown): NotionalLimits {
  const raw = exactKeys(value, ['perJob', 'totalOpen']);
  const limits: NotionalLimits = { perJob: decimalField(raw.perJob, '单笔名义金额上限'), totalOpen: decimalField(raw.totalOpen, '累计开仓名义金额上限') };
  if (cmp(limits.totalOpen, NOTIONAL_LIMIT_CEILING) > 0) reject('invalid_value', '累计开仓名义金额上限超出范围');
  if (cmp(limits.perJob, limits.totalOpen) > 0) reject('invalid_value', '单笔名义金额上限不得大于累计开仓名义金额上限');
  return limits;
}

// ---- ASTER margin-balance transfers ---------------------------------------------
// ASTER is not a Venue: it lists no executable contract and takes no account binding, so the order side never sees it.
export const TRANSFER_ASSET = 'USD1';
/** Transfers are sized in whole multiples of this. */
export const TRANSFER_UNIT = '0.00000001';
const TRANSFER_AMOUNT_LIMIT = '1000000000';
/** ASTER principals are wallet addresses; they are compared in lowercase only. */
export const ASTER_ADDRESS = /^0x[0-9a-f]{40}$/;
export const PAIR_ID = /^[0-9A-Za-z_-]{1,64}$/;
export const TRAN_ID = /^[0-9A-Za-z_-]{1,64}$/;
export type PairSide = 'long' | 'short';

export interface TransferConfig {
  /** No transfer unless the two sides' available balances differ by strictly more than this. */
  threshold: string;
  minTransfer: string;
  maxTransfer: string;
  /** Share of the source's equity that stays there as cash. */
  bufferRatio: string;
  /** Fixed USD1 that stays on the long side whatever its equity; the larger of this and the ratio share applies. */
  longReserve: string;
  shortReserve: string;
  cooldownMs: number;
  checkIntervalMs: number;
}
/** Legacy defaults (modules/aster/trading/margin_balance.py DEFAULT_MARGIN). */
export const DEFAULT_TRANSFER_CONFIG: Readonly<TransferConfig> = Object.freeze({ threshold: '10', minTransfer: '1', maxTransfer: '1000', bufferRatio: '0.05', longReserve: '0', shortReserve: '0', cooldownMs: 30_000, checkIntervalMs: 5_000 });
export const TRANSFER_CONFIG_KEYS = ['threshold', 'minTransfer', 'maxTransfer', 'bufferRatio', 'longReserve', 'shortReserve', 'cooldownMs', 'checkIntervalMs'] as const satisfies readonly (keyof TransferConfig)[];
/**
 * The config file's form fills a missing or null field with its default. `strict` (the page's settings) needs every
 * field and takes no null, object, list or boolean as a value, so nothing is ever silently replaced by a default.
 */
export function parseTransferConfig(value: unknown, { strict = false }: { strict?: boolean } = {}): TransferConfig {
  const raw = strict ? exactKeys(value, TRANSFER_CONFIG_KEYS) : exactKeys(value ?? {}, [], TRANSFER_CONFIG_KEYS);
  const field = <K extends keyof TransferConfig>(key: K, name: string): unknown => {
    const given = raw[key];
    if (!strict) return given ?? DEFAULT_TRANSFER_CONFIG[key];
    return typeof given === 'string' || typeof given === 'number' ? given : reject('invalid_value', `${name}须填写数值，不能为空值、对象、列表或布尔值`);
  };
  const amount = (key: 'threshold' | 'minTransfer' | 'maxTransfer' | 'bufferRatio' | 'longReserve' | 'shortReserve', name: string, sign: 'positive' | 'nonnegative'): string => {
    const parsed = decimalField(field(key, name), name, sign);
    return cmp(parsed, TRANSFER_AMOUNT_LIMIT) > 0 ? reject('invalid_value', `${name}超出范围`) : parsed;
  };
  const config: TransferConfig = {
    threshold: amount('threshold', '划转门槛', 'nonnegative'),
    minTransfer: amount('minTransfer', '最小划转额', 'positive'),
    maxTransfer: amount('maxTransfer', '单次划转上限', 'positive'),
    bufferRatio: amount('bufferRatio', '现金保留比例', 'nonnegative'),
    longReserve: amount('longReserve', '多侧固定保留额', 'nonnegative'),
    shortReserve: amount('shortReserve', '空侧固定保留额', 'nonnegative'),
    cooldownMs: integer(field('cooldownMs', '划转冷却毫秒数'), 1_000, 86_400_000, '划转冷却毫秒数'),
    checkIntervalMs: integer(field('checkIntervalMs', '检查间隔毫秒数'), 1_000, 3_600_000, '检查间隔毫秒数'),
  };
  if (cmp(config.bufferRatio, '1') >= 0) reject('invalid_value', '现金保留比例须小于 1');
  if (cmp(config.minTransfer, TRANSFER_UNIT) < 0 || cmp(config.maxTransfer, config.minTransfer) < 0) reject('invalid_value', `最小划转额至少为 ${TRANSFER_UNIT} USD1，且不得大于单次划转上限`);
  return config;
}

/** A long-side and a short-side sub-account under one main account; funds only ever move between these two. */
export interface TransferPairInput { id: string; mainAccountId: string; long: string; short: string; config: TransferConfig }
export function parseTransferPair(value: unknown): TransferPairInput {
  const raw = exactKeys(value, ['id', 'mainAccountId', 'long', 'short'], ['config']);
  const pair: TransferPairInput = {
    id: text(raw.id, '配对编号', PAIR_ID),
    mainAccountId: text(raw.mainAccountId, '主账户地址', ASTER_ADDRESS),
    long: text(raw.long, '多侧子账户地址', ASTER_ADDRESS),
    short: text(raw.short, '空侧子账户地址', ASTER_ADDRESS),
    config: parseTransferConfig(raw.config),
  };
  if (new Set([pair.mainAccountId, pair.long, pair.short]).size !== 3) reject('pair_accounts', '主账户、多侧与空侧须是三个不同的账户');
  return pair;
}

export interface TransferBalance {
  accountId: string;
  asset: typeof TRANSFER_ASSET;
  /** May be negative on a venue; a negative side has nothing to give. */
  available: string;
  /** May be negative on a venue; planning treats a negative equity as zero. */
  equity: string;
  /** The venue's own withdrawal limit, which already accounts for positions and reserved funds. */
  maxWithdraw: string;
  receivedAt: number;
}
export function parseTransferBalance(value: unknown, accountId: string): TransferBalance {
  const raw = exactKeys(value, ['accountId', 'asset', 'available', 'equity', 'maxWithdraw', 'receivedAt']);
  if (raw.accountId !== accountId) reject('balance_identity', '余额快照的账户与请求不一致', 502);
  return {
    accountId,
    asset: oneOf(raw.asset, [TRANSFER_ASSET] as const, '余额资产'),
    available: decimalField(raw.available, '可用余额', 'any'),
    equity: decimalField(raw.equity, '账户权益', 'any'),
    maxWithdraw: decimalField(raw.maxWithdraw, '可划上限', 'nonnegative'),
    receivedAt: integer(raw.receivedAt, 0, Number.MAX_SAFE_INTEGER, '接收时间'),
  };
}

export interface SubAccountList { mainAccountId: string; subAccounts: { accountId: string; frozen: boolean }[]; receivedAt: number }
/** The listing must name the expected main account and list no sub-account twice; anything else proves no ownership. */
export function parseSubAccountList(value: unknown, mainAccountId: string): SubAccountList {
  const raw = exactKeys(value, ['mainAccountId', 'subAccounts', 'receivedAt']);
  if (raw.mainAccountId !== mainAccountId) reject('sub_account_main', '子账户列表不属于所配置的主账户', 409);
  if (!Array.isArray(raw.subAccounts)) return reject('sub_account_shape', '子账户列表结构无效', 502);
  const seen = new Set<string>();
  const subAccounts = raw.subAccounts.map(item => {
    const row = exactKeys(item, ['accountId', 'frozen']);
    const accountId = text(row.accountId, '子账户地址', ASTER_ADDRESS);
    if (seen.has(accountId)) reject('sub_account_duplicate', '子账户列表包含重复账户', 502);
    seen.add(accountId);
    return { accountId, frozen: typeof row.frozen === 'boolean' ? row.frozen : reject('sub_account_shape', '子账户冻结标记无效', 502) };
  });
  return { mainAccountId, subAccounts, receivedAt: integer(raw.receivedAt, 0, Number.MAX_SAFE_INTEGER, '接收时间') };
}

/** One account's side of a movement. The venue gives a transfer no client id, so this is all that identifies it. */
export interface TransferReceipt { tranId: string; asset: string; type: string; direction: 'in' | 'out'; amount: string; time: number }
/** complete false: the window was not read in full, so the rows prove existence but never absence. */
export interface TransferHistory { accountId: string; rows: TransferReceipt[]; complete: boolean }
export function parseTransferHistory(value: unknown, accountId: string): TransferHistory {
  const raw = exactKeys(value, ['accountId', 'rows', 'complete']);
  if (raw.accountId !== accountId) reject('history_identity', '划转流水的账户与请求不一致', 502);
  if (!Array.isArray(raw.rows) || typeof raw.complete !== 'boolean') return reject('history_shape', '划转流水结构无效', 502);
  const rows = raw.rows.map(item => {
    const row = exactKeys(item, ['tranId', 'asset', 'type', 'direction', 'amount', 'time']);
    return {
      tranId: text(row.tranId, '交易编号', TRAN_ID), asset: text(row.asset, '流水资产'), type: text(row.type, '流水类型'),
      direction: oneOf(row.direction, ['in', 'out'] as const, '流水方向'), amount: decimalField(row.amount, '流水金额'),
      time: integer(row.time, 0, Number.MAX_SAFE_INTEGER, '流水时间'),
    };
  });
  return { accountId, rows, complete: raw.complete };
}

// ---- history pages ---------------------------------------------------------------
/** Where the next page starts: the creation time and id of the last row shown, newest first. */
export interface PageCursor { at: number; id: string }
const CURSOR = /^(\d{1,15})\.([0-9a-f-]{36})$/;
export const pageCursor = (at: number, id: string): string => `${at}.${id}`;
/** The `before` and `limit` query parameters of a history page; absent ones start at the newest with the default size. */
export function parsePage(before: string | null, limit: string | null, max: number, fallback: number): { before: PageCursor | null; limit: number } {
  let cursor: PageCursor | null = null;
  if (before !== null) {
    const match = CURSOR.exec(before);
    if (!match || !UUID.test(match[2]!)) return reject('invalid_cursor', '翻页位置无效');
    cursor = { at: Number(match[1]), id: match[2]! };
  }
  if (limit === null) return { before: cursor, limit: fallback };
  if (!/^\d{1,3}$/.test(limit) || Number(limit) < 1 || Number(limit) > max) return reject('invalid_limit', `每页条数须为 1–${max}`);
  return { before: cursor, limit: Number(limit) };
}
