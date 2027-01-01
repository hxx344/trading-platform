// 三所薄私有交易适配器（Bitget / Binance / OKX）。
// 复用 src/live/{bitget-signing,bitget-account,permissions,http,values}.ts 与 src/vendor/{binance,okx}.mjs，
// 不修改任何共享连接器。严控白名单合约映射（避免 bitgetSymbolOf 排除 SKHY/SKHYNIX）。
// 统一错误分类：not-sent / rejected / uncertain / read-failed；严格脱敏 API Key / Secret / Passphrase。
import { setTimeout as delay } from 'node:timers/promises';
import { OrderOwnerConflict } from '../../connector.ts';
import { add, cmp, isMultiple, isZero, mul, sub } from '../../decimal.ts';
import { BITGET_DENIED_CODES, BitgetAccountDenied, verifyBitgetAccount } from '../../live/bitget-account.ts';
import { UTA, UTA_CLIENT_ID, UTA_REJECTED, checkUtaSettings, utaActiveOrders, utaOrder, utaOrderId, utaPage, utaPageParams, utaPlace, utaPositions } from '../../live/bitget-uta.ts';
import { BITGET_HOST, BITGET_PRODUCT_TYPE, bitgetHeaders, bitgetQuery, type BitgetCredentials } from '../../live/bitget-signing.ts';
import { exchange, isRecord, type FetchLike, type HttpReply } from '../../live/http.ts';
import { OKX_DENIED_CODES, OKX_USER_ID } from '../../live/okx-account.ts';
import {
  binanceIpProblem,
  binancePermissionProblem,
  okxAccountProblem,
  okxIpProblem,
  okxPermissionProblem,
} from '../../live/permissions.ts';
import {
  ShapeError,
  amount,
  cashAmount,
  checkedOrderId,
  createPageCursorGuard,
  describe,
  identifier,
  isBitgetWriteRefusal,
  isPlainCodeMsgRefusal,
  list,
  millis,
  optionalCash,
  optionalMillis,
  optionalPrice,
  record,
  validCredentials,
  validPassphrase,
  type LiveCredentials as BaseCredentials,
} from '../../live/values.ts';
import { binanceSignedQuery } from '../../vendor/binance.mjs';
import { okxAuthHeaders } from '../../vendor/okx.mjs';
import { sanitizeErrorText } from '../types.ts';
import type { ResolvedAccountCredentials } from './accounts.ts';
import { normalizeBitgetTiers, normalizeOkxTiers, normalizeUtaTiers } from './market.ts';
import { assertAllowedDirection, divFloorToStep } from './pricing.ts';
import {
  ALL_SYMBOLS,
  BitgetKoruError,
  OKX_INST_ID_BY_SYMBOL,
  OKX_ULY_BY_SYMBOL,
  SYMBOL_BY_OKX_INST_ID,
  VERIFIED_FALLBACK_TIERS,
  type BinanceAccountMode,
  type BitgetKoruOrderFill,
  type BitgetKoruSymbol,
  type BitgetKoruVenue,
  type ClassicLimits,
  type ClientErrorKind,
  type ContractRule,
  type LeverageTier,
  type OkxPosMode,
  type TierSource,
} from './types.ts';

type LiveCredentials = BaseCredentials & { bitgetUtaUid?: string };
const TARGET_SYMBOLS = new Set<string>(ALL_SYMBOLS);
const TARGET_OKX_INST_IDS = new Set<string>(Object.values(OKX_INST_ID_BY_SYMBOL));
const OKX_ALGO_TYPES = ['conditional', 'oco', 'trigger', 'move_order_stop', 'iceberg', 'twap', 'chase'] as const;
const BITGET_PLAN_TYPES = ['normal_plan', 'profit_loss', 'track_plan'] as const;

const BITGET_NOT_FOUND = new Set(['40109', '43001']);
const BITGET_NOTHING_TO_CANCEL = new Set(['22001', '43004']);
const BITGET_REJECTED = new Set(['40017', '40020', '40304', '40305', '40402', '40762', '40924', '43011', '43012', '45110']);
const BITGET_TIMESTAMP = new Set(['40005', '40008', '40078']);
// V3 明确的参数、可开/可平数量及订单额度拒绝。25212 重号、25209 流动性不足都须按原号核实。
const UTA_ORDER_REJECTED = new Set([
  ...UTA_REJECTED, '25200', '25211', '25229', '25230', '25231', '25232', '25233', '25234',
  '25235', '25236', '25237', '25238', '25242', '25244',
]);

const BINANCE_REJECTED = new Set([
  -1002, -1003, -1008, -1013, -1015, -1020, -1022,
  -1100, -1101, -1102, -1103, -1104, -1105, -1106, -1111, -1114, -1115, -1116, -1117, -1118, -1119, -1121, -1128, -1130,
  -2014, -2015, -2017, -2018, -2019, -2022, -2025, -2026, -2027,
  -4001, -4002, -4003, -4004, -4005, -4013, -4014, -4016, -4023, -4024, -4061, -4164, -5022,
]);

const OKX_REJECTED = new Set([
  '50011',
  '50101', '50103', '50104', '50105', '50106', '50107', '50108', '50109',
  '50110', '50111', '50113', '50114', '50119', '50120', '50124', '50125', '50138',
  '51000', '51001', '51004', '51005', '51006', '51007', '51008', '51010',
  '51015', '51020', '51023', '51119', '51120', '51121', '51122', '51131',
  '51169', '51201', '51202',
]);

const PAGE_SIZE = 100;
const MAX_PAGES = 20;
const DEFAULT_TIMEOUT_MS = 10_000;
const RECV_WINDOW = '5000';

export class VenueClientError extends Error {
  readonly kind: ClientErrorKind;
  readonly venue: BitgetKoruVenue;
  readonly code?: string;
  constructor(venue: BitgetKoruVenue, kind: ClientErrorKind, message: string, code?: string) {
    super(sanitizeErrorText(message, 280));
    this.name = 'VenueClientError';
    this.venue = venue;
    this.kind = kind;
    if (code !== undefined) this.code = code;
  }
}

export function redactSecrets(
  text: string,
  creds?: { apiKey?: string; apiSecret?: string; passphrase?: string },
): string {
  let out = sanitizeErrorText(text, 320);
  if (creds) {
    for (const val of [creds.apiSecret, creds.passphrase, creds.apiKey]) {
      if (typeof val === 'string' && val.trim().length >= 4) {
        out = out.split(val).join('[redacted]');
      }
    }
  }
  return out;
}

export interface VerifiedAccountInfo {
  uta?: true;
  venue: BitgetKoruVenue;
  uid: string;
  mainUid: string | null;
  posMode: 'one-way' | 'hedge';
  accountMode: BinanceAccountMode | 'cross';
  warnings: string[];
}

export interface RemoteBalanceInfo {
  equityUsd: number;
  availableUsd: number;
  imUsd: number | null;
  mmUsd: number | null;
  fetchedAt: number;
}

export interface RemotePositionInfo {
  venue: BitgetKoruVenue;
  symbol: BitgetKoruSymbol;
  side: 'long' | 'short';
  marginMode: 'cross' | 'isolated';
  qty: string;
  signedQty: string;
  avgPx: string | null;
  markPx: string | null;
  unrealizedPnlUsd: number | null;
}

export interface RemotePendingOrderInfo {
  positionSide?: 'long' | 'short' | 'net';
  venue: BitgetKoruVenue;
  symbol: BitgetKoruSymbol;
  ordId: string;
  clOrdId: string;
  side: 'buy' | 'sell';
  reduceOnly: boolean;
  orderType: string;
  tif: string;
  qty: string;
  filledQty: string;
  price: string;
  isAlgo: boolean;
}

export interface UtaOrderIdentity {
  category: string;
  symbol: string;
  ordId: string;
  clOrdId: string;
}

export interface RemoteOrderDetailInfo {
  positionSide?: 'long' | 'short' | 'net';
  /** 市价单的交易所参考价统一为 0，成交价仅取已核实的逐笔。 */
  price?: string;
  venue: BitgetKoruVenue;
  symbol: BitgetKoruSymbol;
  ordId: string;
  clOrdId: string;
  side: 'buy' | 'sell';
  reduceOnly: boolean;
  orderType: string;
  tif: string;
  qty: string;
  filledQty: string;
  avgPx: string | null;
  fee: string;
  /** 仅用于交易所明确提供、可与逐笔 USDT 合计比对的费用。 */
  reportedFeeUsd?: string;
  feeCcy: string | null;
  status: 'working' | 'partially_filled' | 'filled' | 'canceled' | 'expired';
  terminal: boolean;
  updatedAt: number;
}

export interface PlaceOrderInput {
  symbol: BitgetKoruSymbol;
  clOrdId: string;
  side: 'buy' | 'sell';
  orderType: 'post_only' | 'ioc' | 'market';
  price: string;
  qty: string;
  reduceOnly: boolean;
  posMode: 'one-way' | 'hedge';
}

export type PlaceOrderOutcome =
  | { kind: 'accepted'; ordId: string; clOrdId: string; ts: number; filledQty?: string }
  | { kind: 'rejected'; code: string; message: string; postOnlyRejected: boolean }
  | { kind: 'not-sent'; message: string }
  | { kind: 'uncertain'; code?: string; message: string };

export type CancelOrderOutcome =
  | { kind: 'accepted'; ordId: string; clOrdId: string; filledQty?: string }
  | { kind: 'already_closed'; code: string; message: string }
  | { kind: 'rejected'; code: string; message: string }
  | { kind: 'not-sent'; message: string }
  | { kind: 'uncertain'; code?: string; message: string };

export interface VenueTierResult {
  tiers: LeverageTier[];
  source: TierSource;
}

export interface VenueClientOptions {
  fetchImpl?: FetchLike;
  now?: () => number;
  timeoutMs?: number;
  baseUrl?: string;
  spotBaseUrl?: string;
  /** 引擎已获取的最新合约规格，发送边界复查时不新增网络等待。 */
  currentMarketRule?: (symbol: BitgetKoruSymbol) => ContractRule | null;
}

export type CashBill = import('./desk-model.ts').Statement['bills'][number];
export interface VenuePrivateClient {
  readClassicLimits?(creds: LiveCredentials, signal: AbortSignal): Promise<ClassicLimits>;
  readCash?(creds: LiveCredentials, from: number, to: number, signal: AbortSignal, mode?: BinanceAccountMode): Promise<CashBill[]>;
  readonly venue: BitgetKoruVenue;
  verifyCredentials(creds: LiveCredentials, signal: AbortSignal, mode?: BinanceAccountMode): Promise<VerifiedAccountInfo>;
  readBalance(creds: LiveCredentials, signal: AbortSignal, mode?: BinanceAccountMode): Promise<RemoteBalanceInfo>;
  readPositions(creds: LiveCredentials, posMode: 'one-way' | 'hedge', signal: AbortSignal, mode?: BinanceAccountMode): Promise<RemotePositionInfo[]>;
  readUtaPositions?(account: ResolvedAccountCredentials, signal: AbortSignal): Promise<{ rows: ReturnType<typeof utaPositions>; confirm(): void }>;
  readPendingOrders(creds: LiveCredentials, signal: AbortSignal, mode?: BinanceAccountMode,
    onUtaIdentity?: (row: UtaOrderIdentity) => void,
    onEvidence?: PendingObserver): Promise<{ orders: RemotePendingOrderInfo[]; algos: RemotePendingOrderInfo[]; utaLeverage?: Record<string, number> }>;
  readTiers(creds: LiveCredentials | null, symbol: BitgetKoruSymbol, signal: AbortSignal, mode?: BinanceAccountMode): Promise<VenueTierResult>;
  placeOrder(
    creds: LiveCredentials,
    input: PlaceOrderInput,
    options: { signal: AbortSignal; beforeSend?: () => void; mode?: BinanceAccountMode },
  ): Promise<PlaceOrderOutcome>;
  queryOrder(
    creds: LiveCredentials,
    params: { symbol: BitgetKoruSymbol; ordId?: string | null; clOrdId?: string | null },
    signal: AbortSignal,
    mode?: BinanceAccountMode,
  ): Promise<RemoteOrderDetailInfo | null>;
  cancelOrder(
    creds: LiveCredentials,
    params: { symbol: BitgetKoruSymbol; ordId?: string | null; clOrdId?: string | null },
    options: { signal: AbortSignal; beforeSend?: () => void; mode?: BinanceAccountMode },
  ): Promise<CancelOrderOutcome>;
  readOrderFills(
    creds: LiveCredentials,
    params: { symbol: BitgetKoruSymbol; ordId: string; clOrdId?: string },
    signal: AbortSignal,
    mode?: BinanceAccountMode,
  ): Promise<BitgetKoruOrderFill[]>;
}

function optionalFiniteNumber(raw: unknown): number | null {
  if (raw === undefined || raw === null || (typeof raw === 'string' && !raw.trim())) return null;
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw.trim()) : NaN;
  return Number.isFinite(n) ? n : null;
}

function configuredLeverage(value: unknown): number | null {
  const n = optionalFiniteNumber(value);
  return n !== null && Number.isSafeInteger(n) && n >= 1 ? n : null;
}

function absDec(raw: string): string {
  return cmp(raw, '0') < 0 ? sub('0', raw) : raw;
}

function tradeSide(raw: unknown): 'buy' | 'sell' {
  if (raw === 'BUY' || raw === 'buy') return 'buy';
  if (raw === 'SELL' || raw === 'sell') return 'sell';
  throw new ShapeError('缺少有效买卖方向');
}

function positionSide(raw: unknown): 'long' | 'short' | 'net' {
  if (raw === 'LONG' || raw === 'long') return 'long';
  if (raw === 'SHORT' || raw === 'short') return 'short';
  if (raw === 'BOTH' || raw === 'net') return 'net';
  throw new ShapeError('缺少有效持仓方向');
}

function reduceFlag(raw: unknown): boolean {
  if (raw === true || raw === 'true' || raw === 'YES' || raw === 'yes') return true;
  if (raw === false || raw === 'false' || raw === 'NO' || raw === 'no') return false;
  throw new ShapeError('缺少有效 reduceOnly');
}

function validateOrderInput(venue: 'bitget' | 'binance', input: PlaceOrderInput, currentRule: VenueClientOptions['currentMarketRule']): void {
  if (!TARGET_SYMBOLS.has(input.symbol) || (input.side !== 'buy' && input.side !== 'sell')
    || typeof input.reduceOnly !== 'boolean'
    || (input.posMode !== 'one-way' && !(venue === 'binance' && input.posMode === 'hedge'))) {
    throw new ShapeError('合约、买卖方向、减仓或持仓模式无效');
  }
  assertAllowedDirection(venue, input.symbol, input.side, input.reduceOnly);
  amount(input.qty, '下单量');
  if (input.orderType === 'market') {
    const rule = currentRule?.(input.symbol);
    if (!rule || rule.venue !== venue || rule.symbol !== input.symbol || rule.venueSymbol !== input.symbol) {
      throw new ShapeError('缺少对应市场的市价规格');
    }
    const step = amount(rule.marketQuantityStep, '市价步长');
    const min = amount(rule.marketMinQuantity, '市价最小量');
    const max = amount(rule.marketMaxQuantity, '市价最大量');
    if (cmp(input.qty, min) < 0 || cmp(input.qty, max) > 0 || !isMultiple(input.qty, step)) {
      throw new ShapeError('下单量不符合市价规格');
    }
  } else {
    if (input.orderType !== 'post_only' && input.orderType !== 'ioc') throw new ShapeError('未知下单类型');
    amount(input.price, '委托限价');
  }
}

// L233：只有交易所原始类型明确为市价时才能忽略参考价，无成交限价不得推算为实际成交价。
function orderTerms(venue: 'bitget' | 'binance', row: Record<string, unknown>) {
  const type = venue === 'bitget' ? row.orderType : row.type;
  const force = venue === 'bitget' ? row.force : row.timeInForce;
  if (typeof type !== 'string' || (force != null && typeof force !== 'string')) throw new ShapeError('委托类型或有效期格式无效');
  if (venue === 'binance' && row.origType !== undefined && row.origType !== type) throw new ShapeError('原始委托类型不一致');
  const orderType = type.toLowerCase();
  const tif = (force ?? '').toLowerCase();
  if (orderType === 'market') {
    if (tif && tif !== 'gtc' && tif !== 'ioc') throw new ShapeError('市价单有效期冲突');
    if (row.price != null && row.price !== '' && row.price !== 0) amount(row.price, '市价参考价', 'nonnegative');
    return { orderType, tif: 'market', price: '0' };
  }
  if (orderType !== 'limit' || !tif || (venue === 'binance' && (tif === 'post_only' || tif === 'post only'))
    || (venue === 'bitget' && tif === 'gtx')) throw new ShapeError('委托类型或限价单有效期无效');
  return { orderType, tif: venue === 'bitget' && tif === 'post only' ? 'post_only' : tif, price: amount(row.price, '委托限价') };
}

function orderDirection(venue: 'bitget' | 'binance', row: Record<string, unknown>) {
  const side = tradeSide(row.side);
  const pos = positionSide(venue === 'bitget' ? row.posSide : row.positionSide);
  const flag = reduceFlag(row.reduceOnly);
  if (venue === 'bitget' && (pos !== 'net' || (row.posMode != null && row.posMode !== 'one_way_mode')
    || (row.marginMode != null && row.marginMode !== 'crossed')
    || (row.marginCoin != null && (typeof row.marginCoin !== 'string' || row.marginCoin.toLowerCase() !== 'usdt')))) {
    throw new ShapeError('Bitget 委托与 USDT 全仓单向模式冲突');
  }
  // Binance 双向持仓下请求不能发 reduceOnly，交易所即使回显 false 也要按实际持仓方向判断开平。
  const reduceOnly = pos === 'net' ? flag : (side === 'buy') === (pos === 'short');
  if (!reduceOnly && flag) throw new ShapeError('委托持仓方向与只减标记冲突');
  return { side, positionSide: pos, reduceOnly };
}

function pendingOrder(venue: 'bitget' | 'binance', row: Record<string, unknown>, symbol: BitgetKoruSymbol): RemotePendingOrderInfo {
  const clientId = venue === 'bitget' ? row.clientOid : row.clientOrderId;
  const qty = amount(venue === 'bitget' ? row.size : row.origQty, '挂单量');
  const filledQty = amount(venue === 'bitget' ? row.baseVolume : row.executedQty, '已成交量', 'nonnegative');
  if (cmp(filledQty, qty) > 0) throw new ShapeError('挂单累计成交量超过委托量');
  return {
    venue, symbol, ordId: checkedOrderId(row.orderId), clOrdId: typeof clientId === 'string' ? clientId : '',
    ...orderDirection(venue, row), ...orderTerms(venue, row), qty, filledQty, isAlgo: false,
  };
}

// 人工复核只用这些字段保存下界和反证。单个字段缺失不能遮住同行的方向、累计量或后续行。
// 不捕获回调异常，写账失败必须中断复核。完整性与结清条件仍由原有严格解析器判定。
export type PendingOrderEvidence = Partial<RemotePendingOrderInfo> & {
  /** 已明确是其他合约或产品，与接口漏回合约区分。 */
  otherMarket?: boolean;
  /** OKX 先交付身份，核实合约乘数后另交付股数。 */
  identityOnly?: boolean;
  positiveWithoutUnits?: boolean;
};
type PendingObserver = (row: PendingOrderEvidence) => void;
function evidenceField<T>(read: () => T): T | undefined {
  try { return read(); } catch (err) {
    if (!(err instanceof ShapeError)) throw err;
    return undefined;
  }
}

function observePendingPage(source: 'bitget' | 'uta' | 'binance', rows: unknown, observe: PendingObserver): void {
  if (!Array.isArray(rows)) return;
  const binance = source === 'binance', uta = source === 'uta';
  for (const row of rows) {
    if (!isRecord(row)) continue;
    const rawSymbol = typeof row.symbol === 'string' ? (binance ? row.symbol : row.symbol.toUpperCase()) : '';
    const symbol = TARGET_SYMBOLS.has(rawSymbol) ? rawSymbol as BitgetKoruSymbol : undefined;
    const otherMarket = (!!rawSymbol.trim() && !symbol)
      || (uta && typeof row.category === 'string' && !!row.category && row.category !== BITGET_PRODUCT_TYPE);
    const clientId = binance ? row.clientOrderId : row.clientOid;
    const side = evidenceField(() => tradeSide(row.side));
    const flag = evidenceField(() => reduceFlag(row.reduceOnly));
    const rawPos = evidenceField(() => positionSide(binance ? row.positionSide : row.posSide));
    let pos = rawPos, reduceOnly = flag;
    if (uta && rawPos !== 'net') {
      // 统一账户单向委托可以回显所持方向。方向一致时才按 net 比较，缺依据时留空。
      const expected = side && flag != null ? (side === 'buy') !== flag ? 'long' : 'short' : undefined;
      pos = !expected || !rawPos ? undefined : rawPos === expected ? 'net' : rawPos;
    }
    if (binance && rawPos !== 'net') {
      // 双向平仓不发送 reduceOnly，不能把缺 positionSide 时的 false 当成开仓证明。
      reduceOnly = flag === true ? true : side && rawPos ? (side === 'buy') === (rawPos === 'short') : undefined;
    }
    const type = binance ? row.type : row.orderType;
    const force = source === 'bitget' ? row.force : row.timeInForce;
    const orderType = typeof type === 'string' ? type.toLowerCase() : undefined;
    const tif = typeof force === 'string' ? force.toLowerCase() : undefined;
    const size = binance ? row.origQty : uta ? row.qty : row.size;
    const total = evidenceField(() => amount(binance ? row.executedQty : uta ? row.cumExecQty : row.baseVolume, '已成交量', 'nonnegative'));
    observe({
      venue: binance ? 'binance' : 'bitget', symbol, otherMarket, isAlgo: false,
      ordId: evidenceField(() => checkedOrderId(row.orderId)),
      clOrdId: typeof clientId === 'string' ? clientId : undefined,
      side, positionSide: pos, reduceOnly, orderType,
      tif: orderType === 'market' ? 'market' : !binance && tif === 'post only' ? 'post_only' : tif,
      qty: symbol && !otherMarket ? evidenceField(() => amount(size, '挂单量')) : undefined,
      filledQty: symbol && !otherMarket ? total : undefined,
      positiveWithoutUnits: !symbol && !!total && !isZero(total),
      price: orderType === 'market' ? '0' : evidenceField(() => amount(row.price, '委托限价')),
    });
  }
}

function cumulativeFill(raw: unknown, qty: string, status: RemoteOrderDetailInfo['status']): string {
  const filled = amount(raw, '累计成交量', 'nonnegative');
  const compared = cmp(filled, qty);
  if (compared > 0 || (status === 'filled' && compared !== 0)
    || (status === 'partially_filled' && (isZero(filled) || compared === 0))
    || (status === 'working' && !isZero(filled))) {
    throw new ShapeError(`订单状态 ${status} 与累计成交量 ${filled}/${qty} 冲突`);
  }
  return filled;
}

function bitgetSymbol(raw: unknown): string {
  return identifier(raw, 'Bitget 合约').toUpperCase();
}

function utaIdentity(row: Record<string, unknown>): UtaOrderIdentity {
  return {
    category: typeof row.category === 'string' ? row.category : '',
    symbol: typeof row.symbol === 'string' ? row.symbol : '',
    ordId: typeof row.orderId === 'string' || Number.isSafeInteger(row.orderId) ? String(row.orderId) : '',
    clOrdId: typeof row.clientOid === 'string' ? row.clientOid : '',
  };
}

// 只把有明确反证的原号归属标成冲突。缺字段和普通解析错误仍走读失败，不可当成零成交。
type UtaOrderRef = { symbol?: string; ordId?: string | null; clOrdId?: string | null };
function assertUtaOwner(raw: unknown, ref: UtaOrderRef, kind: 'read-failed' | 'uncertain') {
  if (!isRecord(raw)) return;
  const { category, symbol, ordId, clOrdId } = utaIdentity(raw);
  if ((clOrdId && ref.clOrdId && clOrdId !== ref.clOrdId) || (ordId && ref.ordId && ordId !== ref.ordId)
    || (symbol && ref.symbol && symbol !== ref.symbol) || (category && category !== BITGET_PRODUCT_TYPE)) {
    throw new OrderOwnerConflict(kind, 'Bitget 统一账户委托号、客户号或合约归属冲突，禁止自动撤余');
  }
}

function collectFill(byTradeId: Map<string, BitgetKoruOrderFill>, fill: BitgetKoruOrderFill, venue: BitgetKoruVenue): void {
  const prev = byTradeId.get(fill.tradeId);
  if (prev && (prev.ordId !== fill.ordId || prev.symbol !== fill.symbol || prev.side !== fill.side
    || cmp(prev.qty, fill.qty) !== 0 || cmp(prev.price, fill.price) !== 0
    || prev.feeCcy !== fill.feeCcy || cmp(prev.fee, fill.fee) !== 0)) {
    throw new VenueClientError(venue, 'read-failed', `重复 tradeId=${fill.tradeId} 内容冲突`);
  }
  if (!prev) byTradeId.set(fill.tradeId, fill);
}

function parseBitgetEnvelope(reply: HttpReply): { code: string | null; msg: string; data: unknown; raw: unknown } {
  const body = isRecord(reply.data) ? reply.data : null;
  const code = typeof body?.code === 'string' && /^\d{1,8}$/.test(body.code) ? body.code : null;
  const msg = typeof body?.msg === 'string' ? body.msg : '';
  return { code, msg, data: body?.data, raw: reply.data };
}

function bitgetPositions(rows: unknown[], uta: boolean): RemotePositionInfo[] {
  const out: RemotePositionInfo[] = [];
  for (const item of rows) {
    const row = record(item, 'Bitget 持仓行');
    if (uta && !TARGET_SYMBOLS.has(String(row.symbol))) continue;
    const symbol = bitgetSymbol(row.symbol);
    if (!TARGET_SYMBOLS.has(symbol)) continue;
    const total = amount(row.total, '持仓量', 'nonnegative');
    if (isZero(total)) continue;
    if (uta && row.marginMode !== 'crossed') throw new ShapeError('Bitget 统一账户目标合约有逐仓持仓，无法按全仓核对');
    const holdSide = positionSide(row.holdSide);
    if (row.posMode !== undefined && row.posMode !== 'one_way_mode') throw new ShapeError('Bitget 持仓模式发生变化');
    if (holdSide === 'net') throw new ShapeError('Bitget 持仓方向未知');
    const marginMode = row.marginMode === 'isolated' ? 'isolated' : 'cross';
    out.push({
      venue: 'bitget',
      symbol: symbol as BitgetKoruSymbol,
      side: holdSide,
      marginMode,
      qty: total,
      signedQty: holdSide === 'long' ? total : sub('0', total),
      avgPx: optionalPrice(row.openPriceAvg ?? row.averageOpenPrice, '开仓均价'),
      markPx: optionalPrice(row.markPrice, '标记价'),
      unrealizedPnlUsd: optionalFiniteNumber(row.unrealizedPL),
    });
  }
  return out;
}

/** 交易核仓保留原绑定与反证复核，等待并发挂单或对手账户结束后由使用者再确认。 */
export async function readPositionSnapshot(
  client: VenuePrivateClient, account: ResolvedAccountCredentials, signal: AbortSignal, mode?: BinanceAccountMode,
): Promise<{ positions: RemotePositionInfo[]; confirm?: () => void }> {
  if (client.venue === 'bitget' && account.credentials.bitgetUtaUid && client.readUtaPositions) {
    if (account.posMode !== 'one-way') throw new ShapeError('Bitget 只支持单向持仓');
    const { rows, confirm } = await client.readUtaPositions(account, signal);
    return { positions: bitgetPositions(rows, true), confirm };
  }
  return { positions: await client.readPositions(account.credentials, account.posMode, signal, mode) };
}

/** Bitget 私有客户端（受控白名单 KORUUSDT / SKHYNIXUSDT / SKHYUSDT，单向全仓）。 */
export function createBitgetClient(options: VenueClientOptions & Pick<VenuePrivateClient, 'readUtaPositions'> = {}): VenuePrivateClient {
  const currentRule = options.currentMarketRule;
  const fetchImpl: FetchLike = options.fetchImpl ?? ((url, init) => fetch(url, init));
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const baseUrl = (options.baseUrl ?? BITGET_HOST).replace(/\/+$/, '');

  const toCreds = (creds: LiveCredentials): BitgetCredentials => {
    if (!creds.passphrase) {
      throw new VenueClientError('bitget', 'not-sent', 'Bitget 缺少 passphrase');
    }
    return { apiKey: creds.apiKey, apiSecret: creds.apiSecret, passphrase: creds.passphrase };
  };

  async function signedReply(creds: LiveCredentials, path: string, params: Record<string, string>, signal: AbortSignal): Promise<HttpReply> {
    const key = toCreds(creds);
    const query = bitgetQuery(params, path);
    const ts = String(now());
    let headers: Record<string, string>;
    try {
      headers = bitgetHeaders(key, { timestamp: ts, method: 'GET', requestPath: path, query });
    } catch (err) {
      throw new VenueClientError('bitget', 'read-failed', redactSecrets(describe(err), creds));
    }
    const url = `${baseUrl}${path}${query ? `?${query}` : ''}`;
    let reply: HttpReply;
    try {
      reply = await exchange(fetchImpl, timeoutMs, { url, method: 'GET', headers, allowUnparsed: true }, { signal });
    } catch (err) {
      throw new VenueClientError('bitget', 'read-failed', redactSecrets(describe(err), creds));
    }
    return reply;
  }

  async function signedGet(creds: LiveCredentials, path: string, params: Record<string, string>, signal: AbortSignal,
    allowNotFound = false, utaRef?: UtaOrderRef): Promise<unknown> {
    const reply = await signedReply(creds, path, params, signal);
    const env = parseBitgetEnvelope(reply);
    if (utaRef) {
      assertUtaOwner(env.data, utaRef, 'read-failed');
      // 同一页前一笔格式坏或费用缺失，也不能吞掉后一笔的明确异主证据。
      if (path === UTA.fills && isRecord(env.data) && Array.isArray(env.data.list)) {
        for (const row of env.data.list) assertUtaOwner(row, utaRef, 'read-failed');
      }
    }
    if (reply.status === 200 && env.code === '00000') {
      if (allowNotFound && env.data == null) throw new VenueClientError('bitget', 'read-failed', 'Bitget 查单成功但返回空数据（L093）');
      return env.data;
    }
    if (allowNotFound && (reply.status === 400 || reply.status === 200 || reply.status === 404)
      && env.code && (creds.bitgetUtaUid ? env.code === '25204' && isBitgetWriteRefusal(env.raw) : BITGET_NOT_FOUND.has(env.code))
      && (env.data === null || env.data === undefined || (isRecord(env.data) && !Object.keys(env.data).length))) return null;
    throw new VenueClientError('bitget', 'read-failed', redactSecrets(`Bitget GET ${path} 失败（HTTP ${reply.status}, code=${env.code ?? 'null'} ${env.msg}）`, creds), env.code ?? undefined);
  }

  async function signedPost(
    creds: LiveCredentials,
    path: string,
    bodyObj: Record<string, string>,
    callOpts: { signal: AbortSignal; beforeSend?: () => void; clientOid?: string; symbol?: string },
  ): Promise<{ kind: 'ok'; data: unknown } | { kind: 'rejected'; code: string; message: string } | { kind: 'nothing_to_cancel'; code: string; message: string } | { kind: 'not-sent'; message: string } | { kind: 'uncertain'; code?: string; message: string }> {
    let key: BitgetCredentials;
    try { key = toCreds(creds); } catch (err) { return { kind: 'not-sent', message: redactSecrets(describe(err), creds) }; }
    const body = JSON.stringify(bodyObj);
    const ts = String(now());
    let headers: Record<string, string>;
    try {
      headers = bitgetHeaders(key, { timestamp: ts, method: 'POST', requestPath: path, body });
    } catch (err) {
      return { kind: 'not-sent', message: redactSecrets(describe(err), creds) };
    }
    let reply: HttpReply;
    try {
      reply = await exchange(
        fetchImpl,
        timeoutMs,
        { url: `${baseUrl}${path}`, method: 'POST', headers, body, allowUnparsed: true },
        { signal: callOpts.signal, beforeSend: callOpts.beforeSend ?? (() => {}) },
      );
    } catch (err) {
      const msg = redactSecrets(describe(err), creds);
      const isNotSent = (err as { kind?: string })?.kind === 'not-sent';
      return isNotSent ? { kind: 'not-sent', message: msg } : { kind: 'uncertain', message: msg };
    }
    const env = parseBitgetEnvelope(reply);
    if (path === UTA.place || path === UTA.cancel) {
      assertUtaOwner(env.data, { symbol: callOpts.symbol, clOrdId: callOpts.clientOid, ordId: bodyObj.orderId }, 'uncertain');
    }
    if (reply.status === 200 && env.code === '00000') return { kind: 'ok', data: env.data };
    if (reply.status >= 500 || reply.status === 429 || !env.code) {
      return { kind: 'uncertain', code: env.code ?? undefined, message: redactSecrets(`Bitget POST ${path} 未确认（HTTP ${reply.status}, code=${env.code ?? 'null'} ${env.msg}）`, creds) };
    }
    if ((BITGET_NOTHING_TO_CANCEL.has(env.code) || (path === UTA.cancel && env.code === '25204')) && isBitgetWriteRefusal(env.raw, { clientOid: callOpts.clientOid, symbol: callOpts.symbol })) {
      return { kind: 'nothing_to_cancel', code: env.code, message: redactSecrets(env.msg || `code=${env.code}`, creds) };
    }
    if ((Object.hasOwn(BITGET_DENIED_CODES, env.code) || BITGET_TIMESTAMP.has(env.code) || BITGET_REJECTED.has(env.code)
      || (path === UTA.place && [200, 400].includes(reply.status) && UTA_ORDER_REJECTED.has(env.code)))
      && isBitgetWriteRefusal(env.raw, { clientOid: callOpts.clientOid, symbol: callOpts.symbol })) {
      return { kind: 'rejected', code: env.code, message: redactSecrets(`Bitget 拒绝（${env.code}）：${env.msg}`, creds) };
    }
    return { kind: 'uncertain', code: env.code, message: redactSecrets(`Bitget 未知应答（${env.code}）：${env.msg}`, creds) };
  }

  return {
    venue: 'bitget',
    readUtaPositions: options.readUtaPositions,
    async verifyCredentials(creds, signal): Promise<VerifiedAccountInfo> {
      try {
        const verified = await verifyBitgetAccount(async (_, path, params, sig) => {
          const reply = await signedReply(creds, path, params, sig);
          return { ...parseBitgetEnvelope(reply), status: reply.status, requestTime: null };
        }, toCreds(creds), signal, creds.bitgetUtaUid ? 'uta' : 'detect', ALL_SYMBOLS);
        return { venue: 'bitget', uid: verified.userId, mainUid: null, posMode: 'one-way', accountMode: 'cross',
          ...(verified.uta ? { uta: true } : {}), warnings: verified.warnings };
      } catch (err) {
        if (err instanceof BitgetAccountDenied) throw new BitgetKoruError(400, err.code, err.message);
        throw new BitgetKoruError(502, 'bitget_verify_failed', '暂时无法核实 Bitget 账户信息、权限或持仓模式');
      }
    },

    async readCash(creds, from, to, signal) {
      return readCashPages('bitget', from, to, async cursor => {
        if (creds.bitgetUtaUid) {
          const result = utaPage(await signedGet(creds, UTA.bills, {
            ...utaPageParams(cursor), coin: 'USDT', startTime: String(from), endTime: String(to),
          }, signal), 'bills');
          return { ...result, more: !!result.next };
        }
        const result = record(await signedGet(creds, '/api/v2/mix/account/bill', {
          productType: BITGET_PRODUCT_TYPE, startTime: String(from), endTime: String(to),
          limit: String(PAGE_SIZE), ...(cursor ? { idLessThan: cursor } : {}),
        }, signal), 'Bitget 流水');
        return { rows: list(result.bills, '流水', PAGE_SIZE), next: result.endId };
      });
    },

    async readClassicLimits(creds, signal) {
      const limits: ClassicLimits = {};
      // 单个合约未上市或设置不可读，只阻断该合约增仓。
      await Promise.allSettled(ALL_SYMBOLS.map(async symbol => {
        const path = '/api/v2/mix/account/account';
        const params = { symbol, productType: BITGET_PRODUCT_TYPE, marginCoin: 'USDT' };
        let reply = await signedReply(creds, path, params, signal);
        // 同 UID 每秒 10 次。多合约并行时只对明确限流的只读请求退避一次，沿用本轮总期限。
        if (reply.status === 429 || (isRecord(reply.data) && String(reply.data.code) === '429')) {
          await delay(1050, undefined, { signal });
          reply = await signedReply(creds, path, params, signal);
        }
        const env = parseBitgetEnvelope(reply);
        if (reply.status !== 200 || env.code !== '00000') return;
        const row = env.data;
        if (!isRecord(row) || row.marginCoin !== 'USDT' || row.posMode !== 'one_way_mode'
          || row.marginMode !== 'crossed' || (row.symbol != null && row.symbol !== symbol)) return;
        const leverage = configuredLeverage(row.crossedMarginLeverage);
        if (leverage !== null) limits[symbol] = { leverage };
      }));
      return limits;
    },

    async readBalance(creds, signal): Promise<RemoteBalanceInfo> {
      if (creds.bitgetUtaUid) {
        const assets = record(await signedGet(creds, UTA.assets, {}, signal), 'Bitget 统一账户资产');
        // V3 三项均为 USD 金额。只按可作全仓抵押的有效权益计算可用量，不把单币现货余额当可用保证金。
        const equityUsd = Number(amount(assets.effEquity, '有效权益', 'any'));
        const imUsd = Number(amount(assets.imr, '初始保证金', 'nonnegative'));
        const mmUsd = Number(amount(assets.mmr, '维持保证金', 'nonnegative'));
        return { equityUsd, availableUsd: Math.max(0, equityUsd - imUsd), imUsd, mmUsd, fetchedAt: now() };
      }
      const data = await signedGet(creds, '/api/v2/mix/account/accounts', { productType: BITGET_PRODUCT_TYPE }, signal);
      const rows = list(data, 'Bitget 账户余额', 50);
      const usdt = rows.find(item => isRecord(item) && item.marginCoin === 'USDT');
      if (!isRecord(usdt)) throw new VenueClientError('bitget', 'read-failed', 'Bitget 未返回 USDT 合约账户');
      const union = usdt.assetMode === 'union';
      const equityUsd = optionalFiniteNumber(union ? usdt.unionTotalMargin : usdt.accountEquity ?? usdt.usdtEquity);
      if (equityUsd === null) throw new VenueClientError('bitget', 'read-failed', 'Bitget 余额缺少权益字段');
      const availableUsd = optionalFiniteNumber(union ? usdt.unionAvailable : usdt.crossedMaxAvailable);
      if (availableUsd === null) throw new VenueClientError('bitget', 'read-failed', 'Bitget 余额缺少可用保证金字段');
      const imUsd = optionalFiniteNumber(usdt.crossedMargin);
      if (union) {
        const mm = optionalFiniteNumber(usdt.unionMm);
        return { equityUsd, availableUsd, imUsd, mmUsd: mm !== null && mm >= 0 ? mm : null, fetchedAt: now() };
      }
      // 经典单资产全仓的权益排除逐仓保证金与逐仓浮盈亏。风险率按小数返回，分子可含平仓手续费。
      const isolated = optionalFiniteNumber(usdt.isolatedMargin);
      const isolatedPnl = optionalFiniteNumber(usdt.isolatedUnrealizedPL);
      const crossKnown = usdt.assetMode === 'single' && isolated !== null && isolated >= 0
        && (isolatedPnl !== null || (isolated === 0 && usdt.isolatedUnrealizedPL === ''));
      const crossEquity = crossKnown ? equityUsd - isolated - (isolatedPnl ?? 0) : equityUsd;
      const directMm = optionalFiniteNumber(usdt.maintenanceMargin ?? usdt.crossedMaintenanceMargin ?? usdt.mm);
      const riskRate = optionalFiniteNumber(usdt.crossedRiskRate);
      const mmUsd = !crossKnown ? null
        : directMm !== null && directMm >= 0 ? directMm
        : riskRate !== null && riskRate >= 0 && crossEquity > 0 ? riskRate * crossEquity : null;
      return { equityUsd: crossEquity, availableUsd, imUsd, mmUsd, fetchedAt: now() };
    },

    async readPositions(creds, posMode, signal): Promise<RemotePositionInfo[]> {
      if (posMode !== 'one-way') throw new ShapeError('Bitget 只支持单向持仓');
      // 无绑定上下文的独立调用仍要求明确的持仓列表。
      const rows = creds.bitgetUtaUid
        ? utaPositions(await signedGet(creds, UTA.positions, { category: BITGET_PRODUCT_TYPE }, signal))
        : list(await signedGet(creds, '/api/v2/mix/position/all-position', { productType: BITGET_PRODUCT_TYPE, marginCoin: 'USDT' }, signal), 'Bitget 持仓', 200);
      return bitgetPositions(rows, !!creds.bitgetUtaUid);
    },

    async readPendingOrders(creds, signal, _mode, onUtaIdentity, onEvidence): Promise<{ orders: RemotePendingOrderInfo[]; algos: RemotePendingOrderInfo[]; utaLeverage?: Record<string, number> }> {
      if (creds.bitgetUtaUid) {
        const get = async (path: string, params: Record<string, string>) => {
          const data = await signedGet(creds, path, params, signal);
          if (path === UTA.orders && isRecord(data) && Array.isArray(data.list)) {
            if (onEvidence) observePendingPage('uta', data.list, onEvidence);
            // 逐页先交给本账户的执行器比对原号。后续字段、游标和策略单读取失败不能掩盖已知异主。
            if (onUtaIdentity) {
              for (const row of data.list) if (isRecord(row)) onUtaIdentity(utaIdentity(row));
            }
            // 共享挂单读取器会把 posSide 归一为 net，归一前只校验模块合约的单向全仓回显。
            for (const row of data.list) {
              if (!isRecord(row) || !TARGET_SYMBOLS.has(String(row.symbol))) continue;
              const expected = (tradeSide(row.side) === 'buy') !== reduceFlag(row.reduceOnly) ? 'long' : 'short';
              if (row.holdMode !== 'one_way_mode' || row.marginMode !== 'crossed'
                || (row.posSide && row.posSide !== 'net' && row.posSide !== expected)) {
                throw new ShapeError('Bitget 统一账户挂单与单向全仓持仓方向不符');
              }
            }
          }
          return data;
        };
        const utaLeverage = checkUtaSettings(await get(UTA.settings, {}), creds.bitgetUtaUid, ALL_SYMBOLS);
        const { orders, plans } = await utaActiveOrders(get);
        const parse = (rows: Record<string, unknown>[], isAlgo: boolean): RemotePendingOrderInfo[] => {
          const seen = new Set<string>();
          return rows.filter(row => TARGET_SYMBOLS.has(String(row.symbol))).map(row => {
            const ordId = identifier(row.orderId, '委托编号');
            if (seen.has(ordId)) throw new ShapeError('Bitget 统一账户挂单重复');
            seen.add(ordId);
            const symbol = bitgetSymbol(row.symbol) as BitgetKoruSymbol;
            if (!isAlgo) return pendingOrder('bitget', row, symbol);
            return {
              venue: 'bitget', symbol, ordId, isAlgo,
              clOrdId: typeof row.clientOid === 'string' ? row.clientOid : '', side: tradeSide(row.side),
              reduceOnly: false, orderType: 'strategy', tif: 'plan', qty: amount(row.size ?? '0', '委托量', 'nonnegative'),
              filledQty: '0', price: String(row.price || row.triggerPrice || '0'),
            };
          });
        };
        return { orders: parse(orders, false), algos: parse(plans, true), utaLeverage };
      }
      // Bitget 未指定 status 时只保证返回 live。顺序读两类，覆盖查询间由 live 变成部成的委托。
      const byId = new Map<string, RemotePendingOrderInfo>();
      for (const status of ['live', 'partially_filled']) {
        const seen = new Set<string>();
        const checkCursor = createPageCursorGuard('Bitget 挂单分页游标重复');
        let cursor: string | undefined;
        for (let page = 0; ; page++) {
          if (page >= MAX_PAGES) throw new VenueClientError('bitget', 'read-failed', 'Bitget 挂单分页超过上限（L093）');
          const data = record(await signedGet(creds, '/api/v2/mix/order/orders-pending', {
            productType: BITGET_PRODUCT_TYPE, status, limit: String(PAGE_SIZE), ...(cursor ? { idLessThan: cursor } : {}),
          }, signal), 'Bitget 挂单');
          if (onEvidence) observePendingPage('bitget', data.entrustedList, onEvidence);
          const rows = data.entrustedList === null ? [] : list(data.entrustedList, 'Bitget 挂单列表', PAGE_SIZE);
          try {
            for (const item of rows) {
              const row = record(item, 'Bitget 挂单行');
              const symbol = bitgetSymbol(row.symbol);
              if (!TARGET_SYMBOLS.has(symbol)) continue;
              const order = pendingOrder('bitget', row, symbol as BitgetKoruSymbol);
              if (seen.has(order.ordId)) throw new ShapeError('Bitget 挂单重复');
              seen.add(order.ordId);
              const prev = byId.get(order.ordId);
              if (prev && (prev.symbol !== symbol || prev.clOrdId !== order.clOrdId || prev.side !== order.side
                || prev.reduceOnly !== order.reduceOnly || prev.orderType !== order.orderType || prev.tif !== order.tif
                || cmp(prev.qty, order.qty) !== 0 || cmp(prev.price, order.price) !== 0 || cmp(prev.filledQty, order.filledQty) > 0)) {
                throw new ShapeError('Bitget 同号挂单身份或成交量冲突');
              }
              byId.set(order.ordId, order);
            }
            if (rows.length < PAGE_SIZE) break;
            cursor = identifier(data.endId, 'endId');
            checkCursor(cursor, rows.length);
          } catch (err) {
            throw new VenueClientError('bitget', 'read-failed', redactSecrets(describe(err), creds));
          }
        }
      }
      const orders = [...byId.values()];

      const algos: RemotePendingOrderInfo[] = [];
      const seenPlans = new Set<string>();
      for (const planType of BITGET_PLAN_TYPES) {
        const planCursor = createPageCursorGuard(`Bitget 计划委托(${planType})分页游标重复`);
        let planEndId: string | undefined;
        for (let page = 0; ; page++) {
          if (page >= MAX_PAGES) {
            throw new VenueClientError('bitget', 'read-failed', `Bitget 计划委托(${planType})分页超过上限（L093）`);
          }
          const data = record(
            await signedGet(
              creds,
              '/api/v2/mix/order/orders-plan-pending',
              { productType: BITGET_PRODUCT_TYPE, planType, limit: String(PAGE_SIZE), ...(planEndId ? { idLessThan: planEndId } : {}) },
              signal,
            ),
            'Bitget 计划委托',
          );
          const rows = data.entrustedList === null ? [] : list(data.entrustedList, 'Bitget 计划委托列表', PAGE_SIZE);
          for (const item of rows) {
            const row = record(item, 'Bitget 计划委托行');
            const symbol = bitgetSymbol(row.symbol);
            if (!TARGET_SYMBOLS.has(symbol)) continue;
            const ordId = identifier(row.orderId, 'planOrderId');
            if (seenPlans.has(ordId)) continue;
            seenPlans.add(ordId);
            algos.push({
              venue: 'bitget',
              symbol: symbol as BitgetKoruSymbol,
              ordId,
              clOrdId: typeof row.clientOid === 'string' ? row.clientOid : '',
              side: tradeSide(row.side),
              reduceOnly: row.reduceOnly === undefined ? false : reduceFlag(row.reduceOnly),
              orderType: planType,
              tif: 'plan',
              qty: amount(String(row.size ?? '0'), '计划委托量', 'nonnegative'),
              filledQty: '0',
              price: row.executePrice !== undefined ? String(row.executePrice) : String(row.triggerPrice ?? '0'),
              isAlgo: true,
            });
          }
          if (rows.length < PAGE_SIZE) break;
          let next: string;
          try {
            next = identifier(data.endId, 'endId');
            planCursor(next, rows.length);
          } catch (err) {
            throw new VenueClientError('bitget', 'read-failed', redactSecrets(describe(err), creds));
          }
          planEndId = next;
        }
      }
      return { orders, algos };
    },

    async readTiers(creds, symbol, signal): Promise<VenueTierResult> {
      try {
        if (!creds) throw new Error('no creds');
        const data = creds.bitgetUtaUid
          ? await signedGet(creds, UTA.tiers, { category: BITGET_PRODUCT_TYPE, symbol }, signal)
          : await signedGet(creds, '/api/v2/mix/market/query-position-lever', { symbol, productType: BITGET_PRODUCT_TYPE }, signal);
        if (Array.isArray(data) && data.length > 0) {
          if (creds.bitgetUtaUid) {
            const tiers = normalizeUtaTiers(data);
            if (!tiers.length) throw new ShapeError('统一账户分档不完整');
            return { tiers, source: 'venue' };
          }
          const tiers = normalizeBitgetTiers(data, symbol);
          if (tiers.length) return { tiers, source: 'venue' };
        }
      } catch {
        // fallback below
      }
      return { tiers: [...VERIFIED_FALLBACK_TIERS.bitget[symbol]], source: 'fallback' };
    },

    async placeOrder(creds, input, options): Promise<PlaceOrderOutcome> {
      try {
        if (creds.bitgetUtaUid && (typeof input.clOrdId !== 'string' || !UTA_CLIENT_ID.test(input.clOrdId))) {
          throw new ShapeError('Bitget 统一账户客户订单号无效');
        }
        validateOrderInput('bitget', input, currentRule);
      } catch (err) {
        return { kind: 'not-sent', message: describe(err) };
      }
      const body: Record<string, string> = {
        symbol: input.symbol,
        productType: BITGET_PRODUCT_TYPE,
        marginMode: 'crossed',
        marginCoin: 'USDT',
        size: input.qty,
        side: input.side,
        ...(input.orderType === 'market'
          ? { orderType: 'market' }
          : { orderType: 'limit', price: input.price, force: input.orderType }),
        clientOid: input.clOrdId,
        reduceOnly: input.reduceOnly ? 'YES' : 'NO',
      };
      const res = await signedPost(creds, creds.bitgetUtaUid ? UTA.place : '/api/v2/mix/order/place-order', creds.bitgetUtaUid ? utaPlace(body) : body, {
        signal: options.signal,
        beforeSend: options.beforeSend,
        clientOid: input.clOrdId,
        symbol: input.symbol,
      });
      if (res.kind === 'not-sent') return res;
      if (res.kind === 'uncertain' || res.kind === 'nothing_to_cancel') {
        return { kind: 'uncertain', code: res.code, message: res.message };
      }
      if (res.kind === 'rejected') {
        return {
          kind: 'rejected',
          code: res.code,
          message: res.message,
          // V3 的 25234 也会提到 post-only，但表示订单额度不足，不可据此追价。
          postOnlyRejected: !creds.bitgetUtaUid && input.orderType === 'post_only' && /post[ _-]?only/i.test(res.message),
        };
      }
      try {
        const data = record(res.data, 'Bitget 下单回执');
        if (creds.bitgetUtaUid && data.clientOid !== input.clOrdId) throw new ShapeError('统一账户下单回执缺少原客户号');
        if (data.clientOid !== undefined && data.clientOid !== null && data.clientOid !== input.clOrdId) {
          throw new ShapeError('回执 clientOid 不一致');
        }
        const ordId = data.orderId === undefined || data.orderId === null || data.orderId === ''
          ? ''
          : checkedOrderId(data.orderId);
        return { kind: 'accepted', ordId, clOrdId: input.clOrdId, ts: now() };
      } catch (err) {
        return { kind: 'uncertain', message: `Bitget 下单回执无法解析：${describe(err)}` };
      }
    },

    async queryOrder(creds, params, signal): Promise<RemoteOrderDetailInfo | null> {
      if (!params.ordId && !params.clOrdId) {
        throw new VenueClientError('bitget', 'read-failed', '查单缺少 ordId 与 clOrdId');
      }
      const query: Record<string, string> = {
        productType: BITGET_PRODUCT_TYPE,
        symbol: params.symbol,
        ...(params.ordId ? { orderId: params.ordId } : { clientOid: params.clOrdId! }),
      };
      const raw = creds.bitgetUtaUid ? await signedGet(creds, UTA.detail, utaOrderId(query), signal, true, params)
        : await signedGet(creds, '/api/v2/mix/order/detail', query, signal, true);
      if (raw === null) return null;
      if (!isRecord(raw) || Object.keys(raw).length === 0) {
        throw new VenueClientError('bitget', 'read-failed', 'Bitget 查单成功但返回空数据（L093）');
      }
      try {
        const data = creds.bitgetUtaUid ? utaOrder(raw) : raw;
        if (bitgetSymbol(data.symbol) !== params.symbol) {
          throw new ShapeError(`Bitget 查单合约不一致：期望 ${params.symbol}，返回 ${String(data.symbol ?? '')}`);
        }
        const ordId = checkedOrderId(data.orderId, params.ordId ?? undefined);
        const clOrdId = typeof data.clientOid === 'string' ? data.clientOid : '';
        if (params.clOrdId && clOrdId !== params.clOrdId) {
          throw new ShapeError('Bitget 查单 clientOid 不一致');
        }
        const rawState = String(data.state ?? data.status ?? '');
        let status: RemoteOrderDetailInfo['status'];
        if (rawState === 'live' || rawState === 'init' || rawState === 'new') status = 'working';
        else if (rawState === 'partially_filled') status = 'partially_filled';
        else if (rawState === 'filled') status = 'filled';
        else if (rawState === 'canceled' || rawState === 'cancelled') status = 'canceled';
        else throw new ShapeError(`无法识别的 Bitget 订单状态：${rawState}`);
        const qty = amount(data.size, 'size', 'positive');
        const filledQty = cumulativeFill(data.baseVolume, qty, status);
        const fee = optionalCash(data.fee, 'fee');
        const totalFee = optionalCash(data.totalFee, 'totalFee');
        if (fee != null && totalFee != null && cmp(fee, totalFee) !== 0) throw new ShapeError('Bitget 手续费汇总字段不一致');
        let reportedFee = fee ?? totalFee;
        if (creds.bitgetUtaUid && data.feeDetail != null) {
          const entries = list(data.feeDetail, 'Bitget 统一账户委托手续费', 100);
          // 仅在 V3 零成交时跳过双空的手续费占位。实成不得拿占位值当作零费用。
          if (entries.length && !(isZero(filledQty) && entries.every(e => isRecord(e) && e.fee === null && e.feeCoin === null))) {
            let total = '0';
            for (const item of entries) {
              const entry = record(item, 'Bitget 统一账户手续费');
              const value = cashAmount(entry.fee, 'fee');
              if (!isZero(value) && entry.feeCoin !== 'USDT') throw new ShapeError('Bitget 统一账户详情手续费币种不可比');
              total = sub(total, value);
            }
            reportedFee = total;
          }
        }
        if (data.feeCoin && data.feeCoin !== 'USDT') throw new ShapeError('Bitget 详情手续费币种不可比');
        return {
          venue: 'bitget',
          symbol: params.symbol,
          ordId,
          clOrdId,
          ...orderDirection('bitget', data),
          ...orderTerms('bitget', data),
          qty,
          filledQty,
          avgPx: isZero(filledQty) ? null : optionalPrice(data.priceAvg, 'priceAvg'),
          fee: reportedFee ?? '0',
          reportedFeeUsd: reportedFee ?? undefined,
          feeCcy: 'USDT',
          status,
          terminal: status === 'filled' || status === 'canceled',
          updatedAt: optionalMillis(data.uTime ?? data.cTime, 'uTime') ?? now(),
        };
      } catch (err) {
        if (err instanceof OrderOwnerConflict) throw err;
        throw new VenueClientError('bitget', 'read-failed', redactSecrets(`Bitget 查单解析失败：${describe(err)}`, creds));
      }
    },

    async cancelOrder(creds, params, options): Promise<CancelOrderOutcome> {
      if (!params.ordId && !params.clOrdId) return { kind: 'not-sent', message: '撤单缺少 ordId 与 clOrdId' };
      const body: Record<string, string> = {
        productType: BITGET_PRODUCT_TYPE,
        symbol: params.symbol,
        marginCoin: 'USDT',
        ...(params.ordId ? { orderId: params.ordId } : { clientOid: params.clOrdId! }),
      };
      const res = await signedPost(creds, creds.bitgetUtaUid ? UTA.cancel : '/api/v2/mix/order/cancel-order',
        creds.bitgetUtaUid ? { category: BITGET_PRODUCT_TYPE, ...utaOrderId(body) } : body, {
        signal: options.signal,
        beforeSend: options.beforeSend,
        clientOid: params.clOrdId ?? undefined,
        symbol: params.symbol,
      });
      if (res.kind === 'ok') {
        const data = isRecord(res.data) ? res.data : {};
        if (creds.bitgetUtaUid && (typeof data.orderId !== 'string' || !data.orderId || (params.ordId && data.orderId !== params.ordId)
          || (params.clOrdId && data.clientOid !== params.clOrdId))) return { kind: 'uncertain', message: 'Bitget 统一账户撤单回执与原号不符' };
        if ((params.ordId && data.orderId !== params.ordId) || (params.clOrdId && data.clientOid !== params.clOrdId)
          || (data.symbol !== undefined && data.symbol !== params.symbol)) {
          return { kind: 'uncertain', message: 'Bitget 撤单回执合约或原号不一致' };
        }
        return {
          kind: 'accepted',
          ordId: typeof data.orderId === 'string' ? data.orderId : (params.ordId ?? ''),
          clOrdId: typeof data.clientOid === 'string' ? data.clientOid : (params.clOrdId ?? ''),
        };
      }
      if (res.kind === 'nothing_to_cancel') return { kind: 'already_closed', code: res.code, message: res.message };
      if (res.kind === 'rejected') return { kind: 'rejected', code: res.code, message: res.message };
      if (res.kind === 'not-sent') return res;
      return { kind: 'uncertain', code: res.code, message: res.message };
    },

    async readOrderFills(creds, params, signal): Promise<BitgetKoruOrderFill[]> {
      const byTradeId = new Map<string, BitgetKoruOrderFill>();
      const cursorGuard = createPageCursorGuard('Bitget 成交明细分页游标重复');
      let cursor: string | undefined;
      for (let page = 0; ; page++) {
        if (page >= MAX_PAGES) throw new VenueClientError('bitget', 'read-failed', 'Bitget 成交明细超过分页上限（L093）');
        const uta = creds.bitgetUtaUid ? utaPage(await signedGet(creds, UTA.fills,
          { ...utaPageParams(cursor), orderId: params.ordId }, signal, false, params), 'fills') : null;
        const data = uta ? { fillList: uta.rows, endId: uta.next } : record(
          await signedGet(creds, '/api/v2/mix/order/fills', { productType: BITGET_PRODUCT_TYPE, symbol: params.symbol, orderId: params.ordId, limit: String(PAGE_SIZE), ...(cursor ? { idLessThan: cursor } : {}) }, signal),
          'Bitget 成交明细',
        );
        const rows = data.fillList === null ? [] : list(data.fillList, 'fillList', PAGE_SIZE);
        for (const item of rows) {
          const row = record(item, '成交行');
          if (identifier(row.orderId, 'orderId') !== params.ordId || bitgetSymbol(row.symbol) !== params.symbol) {
            throw new VenueClientError('bitget', 'read-failed', 'Bitget 成交明细归属不一致');
          }
          if (uta && params.clOrdId && row.clientOid !== params.clOrdId) throw new ShapeError('Bitget 统一账户逐笔缺少原客户号');
          const tradeId = identifier(row.tradeId, 'tradeId');
          const qty = amount(String(row.baseVolume), 'baseVolume', 'positive');
          const price = amount(String(row.price), 'price', 'positive');
          let fee = '0';
          if (Array.isArray(row.feeDetail) && row.feeDetail.length > 0) {
            for (const entry of row.feeDetail) {
              if (!isRecord(entry)) throw new VenueClientError('bitget', 'read-failed', 'Bitget 成交 feeDetail 格式无效');
              const partFee = uta ? sub('0', cashAmount(entry.fee, 'fee')) : cashAmount(entry.totalFee, 'totalFee');
              const ccy = typeof entry.feeCoin === 'string' && entry.feeCoin.trim() ? entry.feeCoin.trim().toUpperCase() : '';
              if (!ccy) throw new ShapeError('Bitget 逐笔手续费缺少币种');
              if (ccy !== 'USDT' && !isZero(partFee)) {
                throw new VenueClientError('bitget', 'read-failed', `Bitget 成交含非 USDT 手续费（${ccy}），须人工折算`);
              }
              fee = add(fee, partFee);
            }
          } else if (!uta && row.feeDetail === undefined && row.feeCoin === 'USDT') {
            fee = cashAmount(row.fee, 'fee');
          } else {
            throw new ShapeError('Bitget 逐笔手续费明细缺失或无效');
          }
          collectFill(byTradeId, {
            tradeId,
            ordId: params.ordId,
            symbol: params.symbol,
            side: tradeSide(row.side),
            qty,
            price,
            fee,
            feeCcy: 'USDT',
            ts: optionalMillis(row.cTime ?? row.ts, 'ts') ?? now(),
          }, 'bitget');
        }
        if (uta ? !uta.next : rows.length < PAGE_SIZE) break;
        const next = identifier(data.endId, 'endId');
        try {
          cursorGuard(next, rows.length);
        } catch (err) {
          throw new VenueClientError('bitget', 'read-failed', redactSecrets(describe(err), creds));
        }
        cursor = next;
      }
      return [...byTradeId.values()].sort((a, b) => a.ts - b.ts || a.tradeId.localeCompare(b.tradeId));
    },
  };
}

// 给定窗口内按原流水编号去重。查不到明确的现金股息类型时，不从普通资金费猜测股息。
export async function readCashPages(venue: BitgetKoruVenue, from: number, to: number,
  read: (cursor: string, page: number) => Promise<{ rows: unknown[]; next?: unknown; more?: boolean }>): Promise<CashBill[]> {
  const bills = new Map<string, CashBill>();
  const seen = new Set<string>();
  const guard = createPageCursorGuard();
  let cursor = '';
  for (let page = 1; page <= MAX_PAGES; page++) {
    const { rows, next, more } = await read(cursor, page);
    if (rows.length > PAGE_SIZE) throw new ShapeError('流水分页超限');
    let last = '';
    let added = 0;
    for (const raw of rows) {
      const row = record(raw, '账户流水');
      const rawId = venue === 'binance' ? row.tranId : row.billId;
      last = identifier(typeof rawId === 'number' && Number.isSafeInteger(rawId) ? String(rawId) : rawId, '流水号');
      const symbol = venue === 'okx' ? SYMBOL_BY_OKX_INST_ID[identifier(row.instId, '合约')] : row.symbol;
      if (venue === 'okx' && !symbol) continue;
      if (typeof symbol !== 'string') throw new ShapeError('流水合约缺失');
      const key = venue === 'binance' ? symbol + ':' + last : last;
      if (!seen.has(key)) added++;
      seen.add(key);
      if (!TARGET_SYMBOLS.has(symbol)) continue;
      const business = venue === 'bitget' ? row.businessType : venue === 'okx' ? row.type : row.incomeType;
      if (typeof business !== 'string' || !business) throw new ShapeError('流水类型缺失');
      const kind = venue === 'bitget' ? (business === 'contract_settle_fee' || /^CONTRACT_MAIN_SETTLE_FEE_USER_(IN|OUT)$/.test(business) ? 'funding'
        : ['cash_dividend', 'contract_cash_dividend'].includes(business) || /^RWA_(CONTRACT_MAIN|CROSS)_SETTLE_FEE_USER_(IN|OUT)$/.test(business) ? 'dividend' : /dividend/i.test(business) ? 'review' : null)
        : (business === (venue === 'okx' ? '8' : 'FUNDING_FEE') ? 'funding' : null);
      if (!kind) continue;
      const time = millis(venue === 'bitget' ? row.cTime : venue === 'okx' ? row.ts : row.time, '流水时间');
      if (time < from || time > to || (venue === 'bitget' ? row.coin : venue === 'okx' ? row.ccy : row.asset) !== 'USDT') {
        throw new ShapeError('流水时间或币种不符');
      }
      const rawValue = cashAmount(venue === 'bitget' ? row.amount : venue === 'okx' ? row.balChg : row.income, '流水金额');
      const value = venue === 'bitget' && business.endsWith('_USER_OUT') ? sub('0', absDec(rawValue)) : rawValue;
      const bill = { id: last, venue, symbol, time, amount: Number(value), kind };
      const prior = bills.get(key);
      if (prior && JSON.stringify(prior) !== JSON.stringify(bill)) throw new ShapeError('同号流水冲突');
      bills.set(key, bill);
    }
    if (!more && rows.length < PAGE_SIZE) return [...bills.values()];
    if (venue === 'binance' && page > 1 && !added) throw new ShapeError('流水未推进');
    cursor = venue === 'bitget' ? identifier(next, '流水游标') : venue === 'okx' ? last : String(page);
    guard(cursor, rows.length);
  }
  throw new ShapeError('账户流水未读全');
}

/** Binance 私有客户端（支持 standard 与 portfolio-margin，KORUUSDT / SKHYNIXUSDT / SKHYUSDT）。 */
export function createBinanceClient(options: VenueClientOptions = {}): VenuePrivateClient {
  const currentRule = options.currentMarketRule;
  const fetchImpl: FetchLike = options.fetchImpl ?? ((url, init) => fetch(url, init));
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const stdBase = (options.baseUrl ?? 'https://fapi.binance.com').replace(/\/+$/, '');
  const papiBase = (options.baseUrl ?? 'https://papi.binance.com').replace(/\/+$/, '');
  const spotBase = (options.spotBaseUrl ?? 'https://api.binance.com').replace(/\/+$/, '');

  const ep = (mode: BinanceAccountMode) => {
    const pm = mode === 'portfolio-margin';
    const host = pm ? papiBase : stdBase;
    const prefix = pm ? '/papi/v1/um' : '/fapi/v1';
    return {
      host,
      prefix,
      account: pm ? `${host}/papi/v1/account` : `${host}/fapi/v3/account`,
      positions: pm ? `${host}${prefix}/positionRisk` : `${host}/fapi/v3/positionRisk`,
      openOrders: `${host}${prefix}/openOrders`,
      openAlgoOrders: pm ? `${host}${prefix}/algo/openAlgoOrders` : `${host}/fapi/v1/openAlgoOrders`,
      order: `${host}${prefix}/order`,
      config: `${host}${prefix}/accountConfig`,
      userTrades: `${host}${prefix}/userTrades`,
      leverageBracket: `${host}${prefix}/leverageBracket`,
      identity: `${spotBase}/api/v3/account`,
      permissions: `${spotBase}/sapi/v1/account/apiRestrictions`,
    };
  };

  async function signedReq(
    creds: LiveCredentials,
    method: 'GET' | 'POST' | 'DELETE',
    urlBase: string,
    params: Record<string, string>,
    callOpts: { signal: AbortSignal; beforeSend?: () => void; allowNotFound?: boolean },
  ): Promise<HttpReply> {
    if (!validCredentials(creds)) {
      throw new VenueClientError('binance', method === 'GET' ? 'read-failed' : 'not-sent', 'Binance 凭据格式无效');
    }
    const signed = binanceSignedQuery(creds, params, { timestamp: String(now()), recvWindow: RECV_WINDOW });
    const url = method === 'GET' || method === 'DELETE'
      ? `${urlBase}?${signed.query}`
      : urlBase;
    const body = method === 'POST' ? signed.query : undefined;
    const headers: Record<string, string> = {
      ...signed.headers,
      ...(method === 'POST' ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
    };
    return exchange(
      fetchImpl,
      timeoutMs,
      { url, method, headers, ...(body !== undefined ? { body } : {}), idKeys: ['id'], allowUnparsed: true },
      { signal: callOpts.signal, ...(method !== 'GET' ? { beforeSend: callOpts.beforeSend ?? (() => {}) } : {}) },
    );
  }

  function classifyBinanceCode(reply: HttpReply): { ok: boolean; code?: number; msg: string } {
    const data = reply.data;
    const coded = isRecord(data) && Object.hasOwn(data, 'code');
    if (reply.status >= 200 && reply.status < 300 && !coded) return { ok: true, msg: '' };
    const code = coded && typeof (data as { code: unknown }).code === 'number' && Number.isSafeInteger((data as { code: number }).code)
      ? (data as { code: number }).code
      : undefined;
    const msg = coded && typeof (data as { msg?: unknown }).msg === 'string' ? (data as { msg: string }).msg : '';
    return { ok: false, code, msg };
  }

  return {
    venue: 'binance',
    async verifyCredentials(creds, signal, mode = 'standard'): Promise<VerifiedAccountInfo> {
      const urls = ep(mode);
      const [idRes, permRes, cfgRes] = await Promise.all([
        signedReq(creds, 'GET', urls.identity, {}, { signal }),
        signedReq(creds, 'GET', urls.permissions, {}, { signal }),
        signedReq(creds, 'GET', urls.config, {}, { signal }),
      ]);
      const idStatus = classifyBinanceCode(idRes);
      if (!idStatus.ok || !isRecord(idRes.data)) {
        throw new BitgetKoruError(502, 'binance_verify_failed', redactSecrets(`无法核实 Binance 账户身份（HTTP ${idRes.status}）`, creds));
      }
      const permStatus = classifyBinanceCode(permRes);
      if (!permStatus.ok || !isRecord(permRes.data)) {
        throw new BitgetKoruError(502, 'binance_verify_failed', redactSecrets(`无法核实 Binance API Key 权限（HTTP ${permRes.status}）`, creds));
      }
      const perm = permRes.data;
      const tradingEnabled = mode === 'portfolio-margin'
        ? perm.enablePortfolioMarginTrading === true
        : perm.enableFutures === true;
      if (!tradingEnabled && perm.enableReading === true && perm.enablePortfolioMarginTrading !== true && perm.enableFutures !== true) {
        throw new BitgetKoruError(400, 'read_only_key_rejected', '该 Binance API Key 为只读密钥（未开启合约/统一账户交易），禁止交易');
      }
      const permProblem = binancePermissionProblem(perm, mode);
      if (permProblem) {
        throw new BitgetKoruError(400, 'binance_permission_denied', permProblem);
      }
      const ipProblem = binanceIpProblem(perm);
      if (ipProblem) {
        throw new BitgetKoruError(400, 'binance_ip_unrestricted', ipProblem);
      }
      const rawUid = idRes.data.uid ?? idRes.data.accountId;
      const uid = typeof rawUid === 'string' && rawUid.trim()
        ? rawUid.trim()
        : typeof rawUid === 'number' && Number.isSafeInteger(rawUid)
          ? String(rawUid)
          : '';
      if (!uid) throw new BitgetKoruError(502, 'binance_verify_failed', 'Binance 未返回账户 UID');

      const cfgStatus = classifyBinanceCode(cfgRes);
      if (!cfgStatus.ok || !isRecord(cfgRes.data)) {
        throw new BitgetKoruError(502, 'binance_verify_failed', redactSecrets(`无法核实 Binance 持仓模式配置（HTTP ${cfgRes.status} ${cfgStatus.msg}）`, creds));
      }
      if (typeof cfgRes.data.dualSidePosition !== 'boolean') {
        throw new BitgetKoruError(502, 'binance_verify_failed', 'Binance accountConfig 缺少 dualSidePosition 字段');
      }
      const posMode: 'one-way' | 'hedge' = cfgRes.data.dualSidePosition ? 'hedge' : 'one-way';
      return { venue: 'binance', uid, mainUid: null, posMode, accountMode: mode, warnings: [] };
    },

    async readCash(creds, from, to, signal, mode = 'standard') {
      const urls = ep(mode);
      return readCashPages('binance', from, to, async (_, page) => {
        const res = await signedReq(creds, 'GET', urls.host + urls.prefix + '/income', {
          incomeType: 'FUNDING_FEE', startTime: String(from), endTime: String(to), limit: String(PAGE_SIZE), page: String(page),
        }, { signal });
        if (res.status !== 200) throw new ShapeError('Binance 流水不可用');
        return { rows: list(res.data, '流水', PAGE_SIZE) };
      });
    },

    async readClassicLimits(creds, signal) {
      // V3 positionRisk 不覆盖零仓。用同一账户的合约设置取得杠杆与名义上限。
      const reply = await signedReq(creds, 'GET', stdBase + '/fapi/v1/symbolConfig', {}, { signal });
      const rows = reply.data;
      if (!classifyBinanceCode(reply).ok || !Array.isArray(rows)) throw new ShapeError('Binance 合约设置不可用');
      const limits: ClassicLimits = {};
      for (const symbol of ALL_SYMBOLS) {
        const matches = rows.filter(r => isRecord(r) && r.symbol === symbol);
        if (matches.length !== 1 || matches[0].marginType !== 'CROSSED') continue;
        const leverage = configuredLeverage(matches[0].leverage);
        const maxUsd = optionalFiniteNumber(matches[0].maxNotionalValue);
        if (leverage !== null && maxUsd !== null && maxUsd > 0) limits[symbol] = { leverage, maxUsd };
      }
      return limits;
    },

    async readBalance(creds, signal, mode = 'standard'): Promise<RemoteBalanceInfo> {
      const urls = ep(mode);
      const reply = await signedReq(creds, 'GET', urls.account, {}, { signal });
      const status = classifyBinanceCode(reply);
      if (!status.ok || !isRecord(reply.data)) {
        throw new VenueClientError('binance', 'read-failed', redactSecrets(`Binance 余额读取失败（HTTP ${reply.status} ${status.msg}）`, creds));
      }
      const d = reply.data;
      const equityUsd = optionalFiniteNumber(mode === 'portfolio-margin' ? d.accountEquity : d.totalMarginBalance);
      if (equityUsd === null) throw new VenueClientError('binance', 'read-failed', 'Binance 余额缺少权益字段');
      const availableUsd = optionalFiniteNumber(d.totalAvailableBalance ?? d.availableBalance);
      if (availableUsd === null) throw new VenueClientError('binance', 'read-failed', 'Binance 余额缺少可用保证金字段');
      const imUsd = optionalFiniteNumber(d.totalInitialMargin ?? d.accountInitialMargin);
      const mmUsd = optionalFiniteNumber(d.totalMaintMargin ?? d.accountMaintMargin);
      return { equityUsd, availableUsd, imUsd, mmUsd, fetchedAt: now() };
    },

    async readPositions(creds, posMode, signal, mode = 'standard'): Promise<RemotePositionInfo[]> {
      const urls = ep(mode);
      const reply = await signedReq(creds, 'GET', urls.positions, {}, { signal });
      const status = classifyBinanceCode(reply);
      if (!status.ok || !Array.isArray(reply.data)) {
        throw new VenueClientError('binance', 'read-failed', redactSecrets(`Binance 持仓读取失败（HTTP ${reply.status} ${status.msg}）`, creds));
      }
      const out: RemotePositionInfo[] = [];
      for (const item of reply.data) {
        if (!isRecord(item) || typeof item.symbol !== 'string' || !item.symbol) throw new ShapeError('Binance 持仓缺少合约');
        if (!TARGET_SYMBOLS.has(item.symbol)) continue;
        const signedQty = cashAmount(item.positionAmt, 'positionAmt');
        if (isZero(signedQty)) continue;
        const side: 'long' | 'short' = cmp(signedQty, '0') > 0 ? 'long' : 'short';
        if (positionSide(item.positionSide) !== (posMode === 'hedge' ? side : 'net')) {
          throw new ShapeError('Binance 持仓模式或持仓方向冲突');
        }
        const marginType = String(item.marginType ?? 'cross').toLowerCase();
        out.push({
          venue: 'binance',
          symbol: item.symbol as BitgetKoruSymbol,
          side,
          marginMode: marginType === 'isolated' ? 'isolated' : 'cross',
          qty: absDec(signedQty),
          signedQty,
          avgPx: optionalPrice(item.entryPrice, 'entryPrice'),
          markPx: optionalPrice(item.markPrice, 'markPrice'),
          unrealizedPnlUsd: optionalFiniteNumber(item.unRealizedProfit),
        });
      }
      return out;
    },

    async readPendingOrders(creds, signal, mode = 'standard', _onUtaIdentity, onEvidence): Promise<{ orders: RemotePendingOrderInfo[]; algos: RemotePendingOrderInfo[] }> {
      const urls = ep(mode);
      const ordinary = signedReq(creds, 'GET', urls.openOrders, {}, { signal });
      const plans = () => signedReq(creds, 'GET', urls.openAlgoOrders, {}, { signal });
      // 仅换版人工复核先落普通挂单反证，策略单请求失败不能使普通单结果丢失。
      const [ordRes, parallelPlans] = onEvidence ? [await ordinary, null] : await Promise.all([ordinary, plans()]);
      const ordStatus = classifyBinanceCode(ordRes);
      if (!ordStatus.ok || !Array.isArray(ordRes.data)) {
        throw new VenueClientError('binance', 'read-failed', redactSecrets(`Binance 挂单读取失败（HTTP ${ordRes.status}）`, creds));
      }
      if (onEvidence) observePendingPage('binance', ordRes.data, onEvidence);
      const orders: RemotePendingOrderInfo[] = [];
      const seen = new Set<string>();
      for (const item of ordRes.data) {
        if (!isRecord(item) || typeof item.symbol !== 'string' || !item.symbol) throw new ShapeError('Binance 挂单缺少合约');
        if (!TARGET_SYMBOLS.has(item.symbol)) continue;
        const order = pendingOrder('binance', item, item.symbol as BitgetKoruSymbol);
        const key = order.symbol + ':' + order.ordId;
        if (seen.has(key)) throw new VenueClientError('binance', 'read-failed', 'Binance 同合约挂单重复');
        seen.add(key);
        orders.push(order);
      }
      const algoRes = parallelPlans ?? await plans();
      const algoStatus = classifyBinanceCode(algoRes);
      if (!algoStatus.ok || !Array.isArray(algoRes.data)) {
        throw new VenueClientError('binance', 'read-failed', redactSecrets(`Binance 条件单读取失败（HTTP ${algoRes.status} ${algoStatus.msg}）`, creds));
      }
      const algos: RemotePendingOrderInfo[] = [];
      for (const item of algoRes.data) {
        if (!isRecord(item) || typeof item.symbol !== 'string' || !item.symbol) throw new ShapeError('Binance 条件单缺少合约');
        if (!TARGET_SYMBOLS.has(item.symbol)) continue;
        algos.push({
          venue: 'binance',
          symbol: item.symbol as BitgetKoruSymbol,
          ordId: identifier(item.algoId ?? item.orderId, 'algoId'),
          clOrdId: typeof item.clientAlgoId === 'string' ? item.clientAlgoId : '',
          side: item.side === 'SELL' ? 'sell' : 'buy',
          reduceOnly: item.reduceOnly === true || item.reduceOnly === 'true',
          orderType: String(item.orderType ?? 'ALGO').toLowerCase(),
          tif: 'algo',
          qty: amount(String(item.quantity ?? '0'), 'quantity', 'nonnegative'),
          filledQty: '0',
          price: String(item.price ?? item.triggerPrice ?? '0'),
          isAlgo: true,
        });
      }
      return { orders, algos };
    },

    async readTiers(creds, symbol, signal, mode = 'standard'): Promise<VenueTierResult> {
      try {
        if (!creds) throw new Error('no creds');
        const reply = await signedReq(creds, 'GET', ep(mode).leverageBracket, { symbol }, { signal });
        if (classifyBinanceCode(reply).ok) {
          const rows = Array.isArray(reply.data) ? reply.data : [reply.data];
          const matching = rows.filter(r => isRecord(r) && r.symbol === symbol);
          const entry = matching.length === 1 ? matching[0] : null;
          if (isRecord(entry) && Array.isArray(entry.brackets)) {
            const tiers: LeverageTier[] = [];
            for (const b of entry.brackets) {
              if (!isRecord(b)) throw new ShapeError('Binance 分档无效');
              const cap = optionalFiniteNumber(b.notionalCap);
              const lev = optionalFiniteNumber(b.initialLeverage);
              const mmr = optionalFiniteNumber(b.maintMarginRatio);
              const previous = tiers.at(-1)?.maxNotionalUsd ?? 0;
              if (!lev || lev <= 0 || !mmr || mmr <= 0 || !cap || cap <= previous
                || (b.bracket !== undefined && optionalFiniteNumber(b.bracket) !== tiers.length + 1)
                || (b.notionalFloor !== undefined && optionalFiniteNumber(b.notionalFloor) !== previous)) {
                throw new ShapeError('Binance 分档不完整');
              }
              tiers.push({ maxNotionalUsd: cap, maxShares: null, maxLeverage: lev, imr: 1 / lev, mmr });
            }
            if (tiers.length > 0) {
              return { tiers, source: 'venue' };
            }
          }
        }
      } catch {
        // fallback below
      }
      return { tiers: [...VERIFIED_FALLBACK_TIERS.binance[symbol]], source: 'fallback' };
    },

    async placeOrder(creds, input, options): Promise<PlaceOrderOutcome> {
      const mode = options.mode ?? 'standard';
      try {
        validateOrderInput('binance', input, currentRule);
      } catch (err) {
        return { kind: 'not-sent', message: describe(err) };
      }
      const params: Record<string, string> = {
        symbol: input.symbol,
        side: input.side === 'buy' ? 'BUY' : 'SELL',
        ...(input.orderType === 'market'
          ? { type: 'MARKET' }
          : { type: 'LIMIT', timeInForce: input.orderType === 'post_only' ? 'GTX' : 'IOC', price: input.price }),
        quantity: input.qty,
        newClientOrderId: input.clOrdId,
        newOrderRespType: 'RESULT',
      };
      if (input.posMode === 'hedge') {
        const isLong = (input.side === 'buy') !== input.reduceOnly;
        params.positionSide = isLong ? 'LONG' : 'SHORT';
      } else {
        params.reduceOnly = input.reduceOnly ? 'true' : 'false';
      }
      let reply: HttpReply;
      try {
        reply = await signedReq(creds, 'POST', ep(mode).order, params, { signal: options.signal, beforeSend: options.beforeSend });
      } catch (err) {
        const isNotSent = (err as { kind?: string })?.kind === 'not-sent';
        const msg = redactSecrets(describe(err), creds);
        return isNotSent ? { kind: 'not-sent', message: msg } : { kind: 'uncertain', message: msg };
      }
      const st = classifyBinanceCode(reply);
      if (!st.ok) {
        if (reply.status >= 500 || reply.status === 429 || st.code === undefined) {
          return { kind: 'uncertain', code: st.code !== undefined ? String(st.code) : undefined, message: redactSecrets(`Binance 下单未确认（HTTP ${reply.status} ${st.msg}）`, creds) };
        }
        if (BINANCE_REJECTED.has(st.code) && isPlainCodeMsgRefusal(reply.data, { newClientOrderId: input.clOrdId })) {
          return {
            kind: 'rejected',
            code: String(st.code),
            message: redactSecrets(`Binance 拒绝（${st.code}）：${st.msg}`, creds),
            postOnlyRejected: input.orderType === 'post_only' && st.code === -5022,
          };
        }
        return { kind: 'uncertain', code: String(st.code), message: redactSecrets(`Binance 未知应答（${st.code}）：${st.msg}`, creds) };
      }
      try {
        const data = record(reply.data, 'Binance 下单回执');
        const ordId = checkedOrderId(data.orderId);
        if (data.clientOrderId !== input.clOrdId || data.symbol !== input.symbol) {
          throw new ShapeError('Binance 下单回执合约或原号不一致');
        }
        const direction = orderDirection('binance', data);
        const terms = orderTerms('binance', data);
        const tif = input.orderType === 'post_only' ? 'gtx' : input.orderType;
        if (direction.side !== input.side || direction.reduceOnly !== input.reduceOnly
          || (direction.positionSide === 'net') !== (input.posMode === 'one-way')
          || terms.orderType !== (input.orderType === 'market' ? 'market' : 'limit') || terms.tif !== tif
          || (input.orderType !== 'market' && cmp(terms.price, input.price) !== 0)
          || cmp(amount(data.origQty, 'origQty'), input.qty) !== 0) {
          throw new ShapeError('Binance 下单回执与委托意图冲突');
        }
        const filledQty = data.executedQty === undefined ? undefined : amount(data.executedQty, '下单回执累计成交量', 'nonnegative');
        if (filledQty && cmp(filledQty, input.qty) > 0) throw new ShapeError('Binance 回执累计成交量超过下单量');
        return { kind: 'accepted', ordId, clOrdId: input.clOrdId, ts: optionalMillis(data.updateTime, 'updateTime') ?? now(), filledQty };
      } catch (err) {
        return { kind: 'uncertain', message: redactSecrets(`Binance 下单回执解析失败：${describe(err)}`, creds) };
      }
    },

    async queryOrder(creds, params, signal, mode = 'standard'): Promise<RemoteOrderDetailInfo | null> {
      if (!params.ordId && !params.clOrdId) {
        throw new VenueClientError('binance', 'read-failed', '查单缺少 ordId 与 clOrdId');
      }
      const query: Record<string, string> = {
        symbol: params.symbol,
        ...(params.ordId ? { orderId: params.ordId } : { origClientOrderId: params.clOrdId! }),
      };
      const reply = await signedReq(creds, 'GET', ep(mode).order, query, { signal, allowNotFound: true });
      const st = classifyBinanceCode(reply);
      if (!st.ok) {
        if (reply.status === 400 && st.code === -2013 && isPlainCodeMsgRefusal(reply.data)) return null;
        throw new VenueClientError('binance', 'read-failed', redactSecrets(`Binance 查单失败（HTTP ${reply.status}, code=${st.code} ${st.msg}）`, creds), st.code !== undefined ? String(st.code) : undefined);
      }
      try {
        const data = record(reply.data, 'Binance 委托详情');
        if (data.symbol !== params.symbol) {
          throw new ShapeError(`Binance 查单合约不一致：期望 ${params.symbol}，返回 ${String(data.symbol ?? '')}`);
        }
        const ordId = checkedOrderId(data.orderId, params.ordId ?? undefined);
        const clOrdId = typeof data.clientOrderId === 'string' ? data.clientOrderId : '';
        if (params.clOrdId && clOrdId !== params.clOrdId) {
          throw new ShapeError('Binance 查单 clientOrderId 不一致');
        }
        const rawStatus = String(data.status ?? '');
        let status: RemoteOrderDetailInfo['status'];
        if (rawStatus === 'NEW') status = 'working';
        else if (rawStatus === 'PARTIALLY_FILLED') status = 'partially_filled';
        else if (rawStatus === 'FILLED') status = 'filled';
        else if (rawStatus === 'CANCELED') status = 'canceled';
        else if (rawStatus === 'EXPIRED' || rawStatus === 'EXPIRED_IN_MATCH' || rawStatus === 'REJECTED') status = 'expired';
        else throw new ShapeError(`无法识别的 Binance 状态：${rawStatus}`);
        const qty = amount(data.origQty, 'origQty', 'positive');
        const filledQty = cumulativeFill(data.executedQty, qty, status);
        return {
          venue: 'binance',
          symbol: params.symbol,
          ordId,
          clOrdId,
          ...orderDirection('binance', data),
          ...orderTerms('binance', data),
          qty,
          filledQty,
          avgPx: isZero(filledQty) ? null : optionalPrice(data.avgPrice, 'avgPrice'),
          fee: '0',
          feeCcy: 'USDT',
          status,
          terminal: status === 'filled' || status === 'canceled' || status === 'expired',
          updatedAt: optionalMillis(data.updateTime, 'updateTime') ?? now(),
        };
      } catch (err) {
        throw new VenueClientError('binance', 'read-failed', redactSecrets(`Binance 查单解析失败：${describe(err)}`, creds));
      }
    },

    async cancelOrder(creds, params, options): Promise<CancelOrderOutcome> {
      if (!params.ordId && !params.clOrdId) return { kind: 'not-sent', message: '撤单缺少 ordId 与 clOrdId' };
      const mode = options.mode ?? 'standard';
      const query: Record<string, string> = {
        symbol: params.symbol,
        ...(params.ordId ? { orderId: params.ordId } : { origClientOrderId: params.clOrdId! }),
      };
      let reply: HttpReply;
      try {
        reply = await signedReq(creds, 'DELETE', ep(mode).order, query, { signal: options.signal, beforeSend: options.beforeSend });
      } catch (err) {
        const isNotSent = (err as { kind?: string })?.kind === 'not-sent';
        const msg = redactSecrets(describe(err), creds);
        return isNotSent ? { kind: 'not-sent', message: msg } : { kind: 'uncertain', message: msg };
      }
      const st = classifyBinanceCode(reply);
      if (st.ok && isRecord(reply.data)) {
        const data = reply.data;
        try {
          if (data.symbol !== params.symbol || (params.clOrdId && data.clientOrderId !== params.clOrdId)) {
            throw new ShapeError('Binance 撤单回执合约或原号不一致');
          }
          return {
            kind: 'accepted',
            ordId: checkedOrderId(data.orderId, params.ordId),
            clOrdId: identifier(data.clientOrderId, 'clientOrderId'),
            filledQty: amount(data.executedQty, '撤单回执累计成交量', 'nonnegative'),
          };
        } catch (err) {
          return { kind: 'uncertain', message: redactSecrets(describe(err), creds) };
        }
      }
      if (st.code === -2011 && isPlainCodeMsgRefusal(reply.data)) {
        return { kind: 'already_closed', code: '-2011', message: redactSecrets(st.msg || 'Unknown order sent', creds) };
      }
      if (st.code !== undefined && BINANCE_REJECTED.has(st.code) && isPlainCodeMsgRefusal(reply.data)) {
        return { kind: 'rejected', code: String(st.code), message: redactSecrets(st.msg, creds) };
      }
      return { kind: 'uncertain', code: st.code !== undefined ? String(st.code) : undefined, message: redactSecrets(`Binance 撤单未确认（HTTP ${reply.status} ${st.msg}）`, creds) };
    },

    async readOrderFills(creds, params, signal, mode = 'standard'): Promise<BitgetKoruOrderFill[]> {
      const byTradeId = new Map<string, BitgetKoruOrderFill>();
      const cursorGuard = createPageCursorGuard('Binance 成交分页游标重复（L093）');
      let fromId: string | undefined;
      for (let page = 0; ; page++) {
        if (page >= MAX_PAGES) throw new VenueClientError('binance', 'read-failed', 'Binance userTrades 超过分页上限（L093）');
        const reply = await signedReq(creds, 'GET', ep(mode).userTrades, {
          symbol: params.symbol,
          // PM 只提供合约成交列表，必须在本地按原单筛选。
          ...(mode === 'portfolio-margin' ? {} : { orderId: params.ordId }),
          limit: String(PAGE_SIZE),
          ...(fromId ? { fromId } : {}),
        }, { signal });
        const st = classifyBinanceCode(reply);
        if (!st.ok || !Array.isArray(reply.data)) {
          throw new VenueClientError('binance', 'read-failed', redactSecrets(`Binance userTrades 读取失败（HTTP ${reply.status} ${st.msg}）`, creds));
        }
        const rows = reply.data;
        let maxId: bigint | null = null;
        for (const item of rows) {
          const row = record(item, 'Binance 成交行');
          const ordId = identifier(row.orderId, 'orderId');
          if (row.symbol !== params.symbol || (mode !== 'portfolio-margin' && ordId !== params.ordId)) {
            throw new VenueClientError('binance', 'read-failed', 'Binance 成交归属不一致');
          }
          const tradeId = identifier(row.id, 'tradeId');
          if (!/^\d+$/.test(tradeId)) {
            throw new VenueClientError('binance', 'read-failed', `Binance tradeId 非数字游标：${tradeId}`);
          }
          const tidNum = BigInt(tradeId);
          if (maxId === null || tidNum > maxId) maxId = tidNum;
          if (ordId !== params.ordId) continue;
          const qty = amount(String(row.qty), 'qty', 'positive');
          const price = amount(String(row.price), 'price', 'positive');
          // Binance commission 正数为扣费、负数为返佣；统一转为负数扣费/正数返佣口径（净费用支出 = -fee）
          const rawComm = cashAmount(row.commission, 'commission');
          if (typeof row.commissionAsset !== 'string' || !row.commissionAsset) throw new ShapeError('Binance 逐笔手续费缺少币种');
          const fee = sub('0', rawComm);
          collectFill(byTradeId, {
            tradeId,
            ordId: params.ordId,
            symbol: params.symbol,
            side: tradeSide(row.side),
            qty,
            price,
            fee,
            feeCcy: row.commissionAsset,
            ts: optionalMillis(row.time, 'time') ?? now(),
          }, 'binance');
        }
        if (rows.length < PAGE_SIZE) break;
        if (maxId === null) {
          throw new VenueClientError('binance', 'read-failed', 'Binance userTrades 缺少有效分页游标');
        }
        const cursorId = String(maxId);
        try {
          cursorGuard(cursorId, rows.length);
        } catch (err) {
          throw new VenueClientError('binance', 'read-failed', redactSecrets(describe(err), creds));
        }
        fromId = String(maxId + 1n);
      }
      return [...byTradeId.values()].sort((a, b) => a.ts - b.ts || a.tradeId.localeCompare(b.tradeId));
    },
  };
}

/** OKX 私有客户端（KORU-USDT-SWAP / SKHYNIX-USDT-SWAP / SKHY-USDT-SWAP，含 7 类 algo 与 billId 分页校验）。 */
export function createOkxClient(options: VenueClientOptions & {
  currentSpec?: (symbol: BitgetKoruSymbol) => { contractMultiplier: string; quantityStep: string } | null;
} = {}): VenuePrivateClient {
  const fetchImpl: FetchLike = options.fetchImpl ?? ((url, init) => fetch(url, init));
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const baseUrl = (options.baseUrl ?? 'https://www.okx.com').replace(/\/+$/, '');

  const okxSpecCache = new Map<BitgetKoruSymbol, { mult: string; lotSz: string; minSz: string; fetchedAt: number }>();
  const OKX_SPEC_TTL_MS = 5 * 60_000;

  async function getOkxContractSpec(
    symbol: BitgetKoruSymbol,
    signal: AbortSignal,
    force = false,
  ): Promise<{ mult: string; lotSz: string; minSz: string }> {
    const matchesMarket = (mult: string, lot: string) => {
      const expected = options.currentSpec?.(symbol);
      return !expected || (cmp(mult, expected.contractMultiplier) === 0 && cmp(mul(mult, lot), expected.quantityStep) === 0);
    };
    const cached = okxSpecCache.get(symbol);
    if (!force && cached && now() - cached.fetchedAt <= OKX_SPEC_TTL_MS && matchesMarket(cached.mult, cached.lotSz)) {
      return { mult: cached.mult, lotSz: cached.lotSz, minSz: cached.minSz };
    }
    const instId = OKX_INST_ID_BY_SYMBOL[symbol];
    const url = `${baseUrl}/api/v5/public/instruments?instType=SWAP&instId=${encodeURIComponent(instId)}`;
    let reply: HttpReply;
    try {
      reply = await exchange(fetchImpl, timeoutMs, { url, method: 'GET', headers: { accept: 'application/json' }, allowUnparsed: true }, { signal });
    } catch (err) {
      throw new VenueClientError('okx', 'read-failed', `OKX 合约规格读取失败（${instId}）：${describe(err)}`);
    }
    const env = parseOkxReply(reply);
    if (reply.status !== 200 || env.code !== '0' || env.data.length === 0 || !isRecord(env.data[0])) {
      throw new VenueClientError('okx', 'read-failed', `OKX 合约规格缺失或无效（${instId}）`);
    }
    const row = env.data[0];
    if (row.instId !== instId) throw new VenueClientError('okx', 'read-failed', 'OKX 合约规格与请求标的不符');
    try {
      const reqPos = (v: unknown, label: string): string => {
        if (v === undefined || v === null || String(v).trim() === '') throw new ShapeError(`缺少${label}`);
        return amount(String(v).trim(), label, 'positive');
      };
      const ctVal = reqPos(row.ctVal, 'ctVal');
      const ctMult = reqPos(row.ctMult, 'ctMult');
      const mult = amount(mul(ctVal, ctMult), 'ctVal*ctMult', 'positive');
      const lotSz = reqPos(row.lotSz, 'lotSz');
      const minSz = reqPos(row.minSz, 'minSz');
      if (!matchesMarket(mult, lotSz)) throw new ShapeError('OKX 私有折算与预览乘数或股数步长不一致');
      okxSpecCache.set(symbol, { mult, lotSz, minSz, fetchedAt: now() });
      return { mult, lotSz, minSz };
    } catch (err) {
      throw new VenueClientError('okx', 'read-failed', `OKX 合约乘数解析失败（${instId}）：${describe(err)}`);
    }
  }

  function contractsToShares(contracts: string, mult: string): string {
    return mul(contracts, mult);
  }

  async function observeOkxPage(rows: unknown[], observe: PendingObserver, signal: AbortSignal) {
    // 第一遍无网络依赖。合约缺项或不在交易范围内时也要识别原号、方向和未能折股的正成交。
    const groups = new Map<BitgetKoruSymbol, { identity: PendingOrderEvidence; size?: string; total?: string }[]>();
    for (const row of rows) {
      if (!isRecord(row)) continue;
      const instId = typeof row.instId === 'string' ? row.instId : '';
      const symbol = TARGET_OKX_INST_IDS.has(instId) ? SYMBOL_BY_OKX_INST_ID[instId] : undefined;
      const type = typeof row.ordType === 'string' ? row.ordType : undefined;
      const total = evidenceField(() => amount(row.accFillSz, 'accFillSz', 'nonnegative'));
      const identity: PendingOrderEvidence = {
        venue: 'okx', symbol, otherMarket: !!instId.trim() && !symbol, isAlgo: false, orderType: type, tif: type,
        ordId: evidenceField(() => identifier(row.ordId, 'ordId')),
        clOrdId: typeof row.clOrdId === 'string' ? row.clOrdId : undefined,
        side: evidenceField(() => tradeSide(row.side)),
        positionSide: evidenceField(() => positionSide(row.posSide)),
        reduceOnly: evidenceField(() => reduceFlag(row.reduceOnly)),
        price: type === 'market' ? '0' : evidenceField(() => amount(row.px, 'px')),
      };
      observe({ ...identity, identityOnly: !!symbol, positiveWithoutUnits: !symbol && !!total && !isZero(total) });
      if (!symbol) continue;
      const group = groups.get(symbol) ?? [];
      if (!groups.has(symbol)) groups.set(symbol, group);
      group.push({ identity, total, size: evidenceField(() => amount(row.sz, 'sz')) });
    }
    // 第二遍分合约折股，禁止默认乘数。规格失败或正张数折股后低于精度，均保留不可量化反证。
    const results = await Promise.allSettled([...groups].map(async ([symbol, group]) => {
      let mult: string;
      try { mult = (await getOkxContractSpec(symbol, signal)).mult; } catch (err) {
        for (const { identity, total } of group) {
          if (total && !isZero(total)) observe({ ...identity, positiveWithoutUnits: true });
        }
        throw err;
      }
      for (const { identity, size, total } of group) {
        const filledQty = total && contractsToShares(total, mult);
        observe({ ...identity, qty: size && contractsToShares(size, mult), filledQty,
          positiveWithoutUnits: !!total && !isZero(total) && (!filledQty || isZero(filledQty)) });
      }
    }));
    for (const result of results) if (result.status === 'rejected') throw result.reason;
  }

  function parseOkxReply(reply: HttpReply): { code: string | null; msg: string; data: unknown[] } {
    const root = isRecord(reply.data) ? reply.data : null;
    const code = typeof root?.code === 'string' ? root.code : null;
    const msg = typeof root?.msg === 'string' ? root.msg : '';
    const data = Array.isArray(root?.data) ? root.data : [];
    return { code, msg, data };
  }

  async function signedGet(creds: LiveCredentials, path: string, query: Record<string, string>, signal: AbortSignal, allowNotFound = false): Promise<unknown[] | null> {
    if (!validCredentials(creds) || !validPassphrase(creds.passphrase)) {
      throw new VenueClientError('okx', 'read-failed', 'OKX 凭据格式无效');
    }
    const qs = new URLSearchParams(query).toString();
    const requestPath = `${path}${qs ? `?${qs}` : ''}`;
    const headers = okxAuthHeaders(
      { apiKey: creds.apiKey, apiSecret: creds.apiSecret, passphrase: creds.passphrase },
      { timestamp: new Date(now()).toISOString(), method: 'GET', requestPath },
    );
    let reply: HttpReply;
    try {
      reply = await exchange(fetchImpl, timeoutMs, { url: `${baseUrl}${requestPath}`, method: 'GET', headers, allowUnparsed: true }, { signal });
    } catch (err) {
      throw new VenueClientError('okx', 'read-failed', redactSecrets(describe(err), creds));
    }
    const env = parseOkxReply(reply);
    const hasList = isRecord(reply.data) && Array.isArray(reply.data.data);
    if (reply.status === 200 && env.code === '0' && hasList) return env.data;
    if (allowNotFound && reply.status === 200 && env.code === '51603' && hasList && env.data.length === 0) return null;
    throw new VenueClientError('okx', 'read-failed', redactSecrets(`OKX GET ${path} 失败（HTTP ${reply.status}, code=${env.code ?? 'null'} ${env.msg}）`, creds), env.code ?? undefined);
  }

  async function signedPost(
    creds: LiveCredentials,
    path: string,
    bodyObj: Record<string, unknown>,
    callOpts: { signal: AbortSignal; beforeSend?: () => void },
  ): Promise<{ kind: 'ok'; data: unknown[] } | { kind: 'rejected'; code: string; message: string } | { kind: 'not-sent'; message: string } | { kind: 'uncertain'; code?: string; message: string }> {
    if (!validCredentials(creds) || !validPassphrase(creds.passphrase)) {
      return { kind: 'not-sent', message: 'OKX 凭据格式无效' };
    }
    const body = JSON.stringify(bodyObj);
    const headers = {
      ...okxAuthHeaders(
        { apiKey: creds.apiKey, apiSecret: creds.apiSecret, passphrase: creds.passphrase },
        { timestamp: new Date(now()).toISOString(), method: 'POST', requestPath: path, body },
      ),
      'Content-Type': 'application/json',
    };
    let reply: HttpReply;
    try {
      reply = await exchange(
        fetchImpl,
        timeoutMs,
        { url: `${baseUrl}${path}`, method: 'POST', headers, body, allowUnparsed: true },
        { signal: callOpts.signal, beforeSend: callOpts.beforeSend ?? (() => {}) },
      );
    } catch (err) {
      const isNotSent = (err as { kind?: string })?.kind === 'not-sent';
      const msg = redactSecrets(describe(err), creds);
      return isNotSent ? { kind: 'not-sent', message: msg } : { kind: 'uncertain', message: msg };
    }
    const env = parseOkxReply(reply);
    if (reply.status === 200 && env.code === '0') return { kind: 'ok', data: env.data };
    if (reply.status >= 500 || reply.status === 429 || !env.code) {
      return { kind: 'uncertain', code: env.code ?? undefined, message: redactSecrets(`OKX POST ${path} 未确认（HTTP ${reply.status}, code=${env.code ?? 'null'} ${env.msg}）`, creds) };
    }
    if ((Object.hasOwn(OKX_DENIED_CODES, env.code) || OKX_REJECTED.has(env.code)) && env.data.length === 0) {
      return { kind: 'rejected', code: env.code, message: redactSecrets(`OKX 拒绝（${env.code}）：${env.msg}`, creds) };
    }
    return { kind: 'uncertain', code: env.code, message: redactSecrets(`OKX 未知应答（${env.code}）：${env.msg}`, creds) };
  }

  return {
    venue: 'okx',
    async verifyCredentials(creds, signal): Promise<VerifiedAccountInfo> {
      const data = await signedGet(creds, '/api/v5/account/config', {}, signal);
      if (!data || data.length !== 1) throw new BitgetKoruError(502, 'okx_verify_failed', 'OKX 账户配置应答无效');
      const cfg = record(data[0], 'OKX 账户配置');
      const uid = typeof cfg.uid === 'string' && OKX_USER_ID.test(cfg.uid) ? cfg.uid : '';
      if (!uid) throw new BitgetKoruError(502, 'okx_verify_failed', 'OKX 未返回有效 UID');
      const permStr = typeof cfg.perm === 'string' ? cfg.perm : '';
      const perms = permStr.split(',').map(p => p.trim()).filter(Boolean);
      if (perms.includes('read_only') && !perms.includes('trade')) {
        throw new BitgetKoruError(400, 'read_only_key_rejected', '该 OKX API Key 为只读密钥（缺少 trade 权限），禁止加入交易池');
      }
      const permProb = okxPermissionProblem(cfg.perm);
      if (permProb) throw new BitgetKoruError(400, 'okx_permission_denied', permProb);
      const ipProb = okxIpProblem(cfg.ip);
      if (ipProb) throw new BitgetKoruError(400, 'okx_ip_unrestricted', ipProb);
      const acctProb = okxAccountProblem(cfg.acctLv, cfg.posMode);
      if (acctProb) throw new BitgetKoruError(400, 'okx_account_mode_unsupported', acctProb);
      const mainUid = typeof cfg.mainUid === 'string' && OKX_USER_ID.test(cfg.mainUid) ? cfg.mainUid : null;
      const posMode: OkxPosMode = cfg.posMode === 'long_short_mode' ? 'hedge' : 'one-way';
      return { venue: 'okx', uid, mainUid, posMode, accountMode: 'cross', warnings: [] };
    },

    async readCash(creds, from, to, signal) {
      return readCashPages('okx', from, to, async cursor => {
        const data = await signedGet(creds, '/api/v5/account/bills-archive', {
          instType: 'SWAP', type: '8', begin: String(from), end: String(to), limit: String(PAGE_SIZE),
          ...(cursor ? { after: cursor } : {}),
        }, signal);
        return { rows: list(data, '流水', PAGE_SIZE) };
      });
    },

    async readBalance(creds, signal): Promise<RemoteBalanceInfo> {
      const data = await signedGet(creds, '/api/v5/account/balance', { ccy: 'USDT' }, signal);
      if (!data || data.length !== 1) throw new VenueClientError('okx', 'read-failed', 'OKX 余额应答无效');
      const acct = record(data[0], 'OKX 余额');
      const details = Array.isArray(acct.details) ? acct.details.map(item => record(item, 'detail')) : [];
      const usdt = details.find(d => d.ccy === 'USDT');
      const equityUsd = optionalFiniteNumber(acct.totalEq ?? usdt?.eq);
      if (equityUsd === null) throw new VenueClientError('okx', 'read-failed', 'OKX 余额缺少权益字段');
      const availableUsd = optionalFiniteNumber(usdt?.availEq ?? usdt?.availBal);
      if (availableUsd === null) throw new VenueClientError('okx', 'read-failed', 'OKX 余额缺少可用保证金字段');
      return {
        equityUsd,
        availableUsd,
        imUsd: optionalFiniteNumber(acct.imr),
        mmUsd: optionalFiniteNumber(acct.mmr),
        fetchedAt: now(),
      };
    },

    async readPositions(creds, posMode, signal): Promise<RemotePositionInfo[]> {
      const data = await signedGet(creds, '/api/v5/account/positions', { instType: 'SWAP' }, signal);
      const out: RemotePositionInfo[] = [];
      for (const item of data ?? []) {
        const row = record(item, 'OKX 持仓行');
        if (typeof row.instId !== 'string' || !row.instId) throw new ShapeError('OKX 持仓缺少合约');
        if (!TARGET_OKX_INST_IDS.has(row.instId)) continue;
        const symbol = SYMBOL_BY_OKX_INST_ID[row.instId]!;
        const rawPosContracts = cashAmount(row.pos, 'pos');
        if (isZero(rawPosContracts)) continue;
        const spec = await getOkxContractSpec(symbol, signal);
        const rawPos = contractsToShares(rawPosContracts, spec.mult);
        const posSide = positionSide(row.posSide);
        if ((posSide === 'net') !== (posMode === 'one-way')) throw new ShapeError('OKX 持仓模式发生变化');
        const side: 'long' | 'short' = posSide === 'net' ? (cmp(rawPos, '0') > 0 ? 'long' : 'short') : posSide;
        const qty = absDec(rawPos);
        const signedQty = side === 'long' ? qty : sub('0', qty);
        out.push({
          venue: 'okx',
          symbol,
          side,
          marginMode: row.mgnMode === 'isolated' ? 'isolated' : 'cross',
          qty,
          signedQty,
          avgPx: optionalPrice(row.avgPx, 'avgPx'),
          markPx: optionalPrice(row.markPx, 'markPx'),
          unrealizedPnlUsd: optionalFiniteNumber(row.upl),
        });
      }
      return out;
    },

    async readPendingOrders(creds, signal, _mode, _onUtaIdentity, onEvidence): Promise<{ orders: RemotePendingOrderInfo[]; algos: RemotePendingOrderInfo[] }> {
      const orders: RemotePendingOrderInfo[] = [];
      const seenOrders = new Set<string>();
      const orderGuard = createPageCursorGuard('OKX 挂单游标重复');
      let after = '';
      for (let page = 0; ; page++) {
        if (page >= MAX_PAGES) {
          throw new VenueClientError('okx', 'read-failed', 'OKX 挂单分页超过上限（L093）');
        }
        const data = await signedGet(creds, '/api/v5/trade/orders-pending', { instType: 'SWAP', limit: String(PAGE_SIZE), ...(after ? { after } : {}) }, signal);
        const rows = data ?? [];
        if (onEvidence) await observeOkxPage(rows, onEvidence, signal);
        let lastId = '';
        for (const item of rows) {
          const row = record(item, 'OKX 挂单');
          const ordId = identifier(row.ordId, 'ordId');
          lastId = ordId;
          if (seenOrders.has(ordId)) throw new VenueClientError('okx', 'read-failed', 'OKX 挂单重复');
          seenOrders.add(ordId);
          if (typeof row.instId !== 'string' || !row.instId) throw new ShapeError('OKX 挂单缺少合约');
          if (!TARGET_OKX_INST_IDS.has(row.instId)) continue;
          const symbol = SYMBOL_BY_OKX_INST_ID[row.instId]!;
          const spec = await getOkxContractSpec(symbol, signal);
          if (typeof row.ordType !== 'string' || !row.ordType) throw new ShapeError('OKX 挂单缺少委托类型');
          orders.push({
            venue: 'okx',
            symbol,
            ordId,
            clOrdId: typeof row.clOrdId === 'string' ? row.clOrdId : '',
            side: tradeSide(row.side),
            ...(row.posSide == null || row.posSide === '' ? {} : { positionSide: positionSide(row.posSide) }),
            reduceOnly: reduceFlag(row.reduceOnly),
            orderType: row.ordType,
            tif: row.ordType,
            qty: contractsToShares(amount(row.sz, 'sz', 'positive'), spec.mult),
            filledQty: contractsToShares(amount(row.accFillSz, 'accFillSz', 'nonnegative'), spec.mult),
            price: row.ordType === 'market' ? '0' : amount(row.px, 'px', 'positive'),
            isAlgo: false,
          });
        }
        if (rows.length < PAGE_SIZE) break;
        if (!lastId) {
          throw new VenueClientError('okx', 'read-failed', 'OKX 挂单分页缺少游标（L093）');
        }
        try {
          orderGuard(lastId, rows.length);
        } catch (err) {
          throw new VenueClientError('okx', 'read-failed', redactSecrets(describe(err), creds));
        }
        after = lastId;
      }

      const algos: RemotePendingOrderInfo[] = [];
      const seenAlgos = new Set<string>();
      for (const ordType of OKX_ALGO_TYPES) {
        const algoGuard = createPageCursorGuard(`OKX 策略单(${ordType})游标重复`);
        let algoAfter = '';
        for (let page = 0; ; page++) {
          if (page >= MAX_PAGES) {
            throw new VenueClientError('okx', 'read-failed', `OKX 策略单(${ordType})分页超过上限（L093）`);
          }
          const data = await signedGet(
            creds,
            '/api/v5/trade/orders-algo-pending',
            { instType: 'SWAP', ordType, limit: String(PAGE_SIZE), ...(algoAfter ? { after: algoAfter } : {}) },
            signal,
          );
          const rows = data ?? [];
          let lastAlgoId = '';
          for (const item of rows) {
            const row = record(item, 'OKX 策略单');
            const algoId = identifier(row.algoId, 'algoId');
            lastAlgoId = algoId;
            if (typeof row.instId !== 'string' || !row.instId) throw new ShapeError('OKX 策略单缺少合约');
            if (!TARGET_OKX_INST_IDS.has(row.instId)) continue;
            if (seenAlgos.has(algoId)) continue;
            seenAlgos.add(algoId);
            const symbol = SYMBOL_BY_OKX_INST_ID[row.instId]!;
            const spec = await getOkxContractSpec(symbol, signal);
            algos.push({
              venue: 'okx',
              symbol,
              ordId: algoId,
              clOrdId: typeof row.algoClOrdId === 'string' ? row.algoClOrdId : '',
              side: row.side === 'sell' ? 'sell' : 'buy',
              reduceOnly: row.reduceOnly === true || row.reduceOnly === 'true',
              orderType: ordType,
              tif: 'algo',
              qty: contractsToShares(amount(String(row.sz ?? '0'), 'sz', 'nonnegative'), spec.mult),
              filledQty: '0',
              price: String(row.px ?? row.triggerPx ?? '0'),
              isAlgo: true,
            });
          }
          if (rows.length < PAGE_SIZE) break;
          if (!lastAlgoId) {
            throw new VenueClientError('okx', 'read-failed', `OKX 策略单(${ordType})分页缺少游标（L093）`);
          }
          try {
            algoGuard(lastAlgoId, rows.length);
          } catch (err) {
            throw new VenueClientError('okx', 'read-failed', redactSecrets(describe(err), creds));
          }
          algoAfter = lastAlgoId;
        }
      }
      return { orders, algos };
    },

    async readTiers(_creds, symbol, signal): Promise<VenueTierResult> {
      try {
        const spec = await getOkxContractSpec(symbol, signal);
        const url = `${baseUrl}/api/v5/public/position-tiers?instType=SWAP&tdMode=cross&instFamily=${OKX_ULY_BY_SYMBOL[symbol]}`;
        const reply = await exchange(fetchImpl, timeoutMs, { url, method: 'GET' }, { signal });
        const env = parseOkxReply(reply);
        if (reply.status === 200 && env.code === '0' && env.data.length > 0) {
          const tiers = normalizeOkxTiers(env.data, symbol, spec.mult);
          if (tiers.length > 0) {
            return { tiers, source: 'venue' };
          }
        }
      } catch {
        // fallback below
      }
      return { tiers: [...VERIFIED_FALLBACK_TIERS.okx[symbol]], source: 'fallback' };
    },

    async placeOrder(creds, input, options): Promise<PlaceOrderOutcome> {
      if (input.orderType === 'market') return { kind: 'not-sent', message: 'OKX 原有路径仅允许限价单' };
      try {
        assertAllowedDirection('okx', input.symbol, input.side, input.reduceOnly);
      } catch (err) {
        return { kind: 'not-sent', message: describe(err) };
      }
      let spec: { mult: string; lotSz: string; minSz: string };
      try {
        spec = await getOkxContractSpec(input.symbol, options.signal, true);
      } catch (err) {
        return { kind: 'not-sent', message: describe(err) };
      }
      const szContracts = divFloorToStep(input.qty, spec.mult, spec.lotSz);
      if (cmp(contractsToShares(szContracts, spec.mult), input.qty) !== 0) {
        return { kind: 'not-sent', message: 'OKX 股数无法按当前合约乘数和步长精确折算' };
      }
      if (isZero(szContracts) || cmp(szContracts, spec.minSz) < 0) {
        return {
          kind: 'not-sent',
          message: `OKX ${input.symbol} 股数 ${input.qty} 按合约乘数 ${spec.mult} 折算张数 ${szContracts} 低于最小下单张数 ${spec.minSz}`,
        };
      }
      const instId = OKX_INST_ID_BY_SYMBOL[input.symbol];
      const posSide = input.posMode === 'one-way'
        ? 'net'
        : ((input.side === 'buy') !== input.reduceOnly ? 'long' : 'short');
      const body: Record<string, unknown> = {
        instId,
        tdMode: 'cross',
        clOrdId: input.clOrdId,
        side: input.side,
        posSide,
        ordType: input.orderType,
        px: input.price,
        sz: szContracts,
        ...(input.posMode === 'one-way' ? { reduceOnly: input.reduceOnly } : {}),
      };
      const res = await signedPost(creds, '/api/v5/trade/order', body, { signal: options.signal, beforeSend: options.beforeSend });
      if (res.kind === 'not-sent') return res;
      if (res.kind === 'uncertain') return res;
      if (res.kind === 'rejected') {
        return {
          kind: 'rejected',
          code: res.code,
          message: res.message,
          postOnlyRejected: input.orderType === 'post_only' && res.code === '51006',
        };
      }
      try {
        if (res.data.length !== 1) throw new ShapeError('OKX 下单回执不是单条记录');
        const row = record(res.data[0], 'OKX 下单回执');
        if (row.sCode !== '0') {
          const sCode = typeof row.sCode === 'string' ? row.sCode : '';
          const sMsg = typeof row.sMsg === 'string' ? row.sMsg : '';
          if (sCode && OKX_REJECTED.has(sCode) && (row.ordId === '' || row.ordId === undefined || row.ordId === null)) {
            return {
              kind: 'rejected',
              code: sCode,
              message: redactSecrets(`OKX 拒绝（${sCode}）：${sMsg}`, creds),
              postOnlyRejected: input.orderType === 'post_only' && (sCode === '51006' || sMsg.toLowerCase().includes('post')),
            };
          }
          return { kind: 'uncertain', code: sCode || undefined, message: redactSecrets(`OKX 下单回执异常（sCode=${sCode}）`, creds) };
        }
        const ordId = checkedOrderId(row.ordId);
        if (row.clOrdId !== input.clOrdId) throw new ShapeError('OKX clOrdId 不一致');
        return { kind: 'accepted', ordId, clOrdId: input.clOrdId, ts: optionalMillis(row.ts, 'ts') ?? now() };
      } catch (err) {
        return { kind: 'uncertain', message: redactSecrets(`OKX 下单回执无法解析：${describe(err)}`, creds) };
      }
    },

    async queryOrder(creds, params, signal): Promise<RemoteOrderDetailInfo | null> {
      if (!params.ordId && !params.clOrdId) throw new VenueClientError('okx', 'read-failed', '查单缺少 ordId 与 clOrdId');
      const instId = OKX_INST_ID_BY_SYMBOL[params.symbol];
      const data = await signedGet(creds, '/api/v5/trade/order', { instId, ...(params.ordId ? { ordId: params.ordId } : { clOrdId: params.clOrdId! }) }, signal, true);
      if (data === null) return null;
      if (data.length === 0) throw new VenueClientError('okx', 'read-failed', 'OKX 查单成功但返回空数据（L093）');
      const spec = await getOkxContractSpec(params.symbol, signal);
      try {
        const row = record(data[0], 'OKX 委托详情');
        if (row.instId !== instId) {
          throw new ShapeError(`OKX 查单合约不一致：期望 ${instId}，返回 ${String(row.instId ?? '')}`);
        }
        const ordId = checkedOrderId(row.ordId, params.ordId ?? undefined);
        const clOrdId = typeof row.clOrdId === 'string' ? row.clOrdId : '';
        if (params.clOrdId && clOrdId !== params.clOrdId) {
          throw new ShapeError('OKX 查单 clOrdId 不一致');
        }
        const rawState = String(row.state ?? '');
        let status: RemoteOrderDetailInfo['status'];
        if (rawState === 'live') status = 'working';
        else if (rawState === 'partially_filled') status = 'partially_filled';
        else if (rawState === 'filled') status = 'filled';
        else if (rawState === 'canceled' && row.ordType === 'post_only' && row.cancelSource === '31') status = 'expired';
        else if (rawState === 'canceled' || rawState === 'mmp_canceled') status = 'canceled';
        else throw new ShapeError(`无法识别的 OKX 状态：${rawState}`);
        const sz = amount(row.sz, 'sz', 'positive');
        const filledQty = contractsToShares(cumulativeFill(row.accFillSz, sz, status), spec.mult);
        const qty = contractsToShares(sz, spec.mult);
        return {
          venue: 'okx',
          symbol: params.symbol,
          ordId,
          clOrdId,
          side: tradeSide(row.side),
          positionSide: positionSide(row.posSide),
          reduceOnly: reduceFlag(row.reduceOnly),
          orderType: String(row.ordType ?? ''),
          tif: String(row.ordType ?? ''),
          qty,
          filledQty,
          avgPx: isZero(filledQty) ? null : optionalPrice(row.avgPx, 'avgPx'),
          fee: row.fee !== undefined && row.fee !== '' ? cashAmount(String(row.fee), 'fee') : '0',
          feeCcy: typeof row.feeCcy === 'string' ? row.feeCcy : 'USDT',
          status,
          terminal: status === 'filled' || status === 'canceled' || status === 'expired',
          updatedAt: millis(row.uTime || row.cTime, 'uTime'),
        };
      } catch (err) {
        throw new VenueClientError('okx', 'read-failed', redactSecrets(`OKX 查单解析失败：${describe(err)}`, creds));
      }
    },

    async cancelOrder(creds, params, options): Promise<CancelOrderOutcome> {
      if (!params.ordId && !params.clOrdId) return { kind: 'not-sent', message: '撤单缺少 ordId 与 clOrdId' };
      const instId = OKX_INST_ID_BY_SYMBOL[params.symbol];
      const res = await signedPost(creds, '/api/v5/trade/cancel-order', { instId, ...(params.ordId ? { ordId: params.ordId } : { clOrdId: params.clOrdId }) }, { signal: options.signal, beforeSend: options.beforeSend });
      if (res.kind !== 'ok') return res;
      try {
        const row = record(res.data[0], 'OKX 撤单回执');
        if (row.sCode === '51400') return { kind: 'already_closed', code: '51400', message: String(row.sMsg ?? '订单已终态') };
        if (row.sCode !== '0') return { kind: 'uncertain', code: String(row.sCode ?? ''), message: `OKX 撤单异常（sCode=${String(row.sCode ?? '')}）` };
        return { kind: 'accepted', ordId: checkedOrderId(row.ordId, params.ordId ?? undefined), clOrdId: typeof row.clOrdId === 'string' ? row.clOrdId : (params.clOrdId ?? '') };
      } catch (err) {
        return { kind: 'uncertain', message: redactSecrets(`OKX 撤单回执解析失败：${describe(err)}`, creds) };
      }
    },

    async readOrderFills(creds, params, signal): Promise<BitgetKoruOrderFill[]> {
      const instId = OKX_INST_ID_BY_SYMBOL[params.symbol];
      const spec = await getOkxContractSpec(params.symbol, signal);
      const byTradeId = new Map<string, BitgetKoruOrderFill>();
      const seenBillIds = new Set<string>();
      const cursorGuard = createPageCursorGuard('OKX 成交 billId 分页游标重复');
      let after = '';
      let prevBillNum: bigint | null = null;

      for (let page = 0; ; page++) {
        if (page >= MAX_PAGES) throw new VenueClientError('okx', 'read-failed', 'OKX 成交明细超过分页上限（L093）');
        const data = await signedGet(creds, '/api/v5/trade/fills', { instType: 'SWAP', instId, ordId: params.ordId, limit: String(PAGE_SIZE), ...(after ? { after } : {}) }, signal);
        const rows = data ?? [];
        let lastBillId = '';
        for (const item of rows) {
          const row = record(item, 'OKX 成交行');
          if (row.instId !== instId) throw new VenueClientError('okx', 'read-failed', 'OKX 成交合约不一致');
          const ordId = checkedOrderId(row.ordId, params.ordId);
          const tradeId = identifier(row.tradeId, 'tradeId');
          const billId = identifier(row.billId, 'billId');
          if (!/^\d{1,30}$/.test(billId)) throw new VenueClientError('okx', 'read-failed', `OKX billId 格式无效：${billId}`);
          if (seenBillIds.has(billId)) throw new VenueClientError('okx', 'read-failed', `OKX billId(${billId}) 重复（L093）`);
          const curNum = BigInt(billId);
          if (prevBillNum !== null && curNum >= prevBillNum) {
            throw new VenueClientError('okx', 'read-failed', `OKX billId 未严格递减（${billId} >= ${prevBillNum}）`);
          }
          seenBillIds.add(billId);
          prevBillNum = curNum;
          lastBillId = billId;

          const qty = contractsToShares(amount(String(row.fillSz), 'fillSz', 'positive'), spec.mult);
          const price = amount(String(row.fillPx), 'fillPx', 'positive');
          const fee = row.fee !== undefined && row.fee !== '' ? cashAmount(String(row.fee), 'fee') : '0';
          collectFill(byTradeId, {
            tradeId,
            ordId,
            symbol: params.symbol,
            side: tradeSide(row.side),
            qty,
            price,
            fee,
            feeCcy: typeof row.feeCcy === 'string' ? row.feeCcy : 'USDT',
            ts: millis(row.ts ?? row.fillTime, 'ts'),
          }, 'okx');
        }
        if (rows.length < PAGE_SIZE) break;
        if (!lastBillId) throw new VenueClientError('okx', 'read-failed', 'OKX 成交分页缺少 billId');
        try {
          cursorGuard(lastBillId, rows.length);
        } catch (err) {
          throw new VenueClientError('okx', 'read-failed', redactSecrets(describe(err), creds));
        }
        after = lastBillId;
      }
      return [...byTradeId.values()].sort((a, b) => a.ts - b.ts || a.tradeId.localeCompare(b.tradeId));
    },
  };
}
