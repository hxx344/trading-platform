// Gate CrossEx REST v1.0.10. Fixed host, paths and instruments; no redirects or order retries.
import { createHash } from 'node:crypto';
import { VenueError } from '../connector.ts';
import { exchange, isRecord, type HttpReply } from '../live/http.ts';
import Decimal from '../vendor/decimal.mjs';
import { gateAuthHeaders } from '../vendor/gate.mjs';
import { validateCredentials } from './credentials.ts';
import { parseTiers } from './market.ts';
import { openPrivate, subscribePrivate, type PrivateSocket } from './private-stream.ts';
import { executionPrices } from './maker-market.ts';
import { batchPrefix, incremental, iocBatch, isIncrementalOrder, isMakerTif, isMarketOrder, makerBatch } from './types.ts';
import type { Account, Credentials, CrossExClient, EvidenceWatch, HistoryKind, HistoryPageHeaders, HistoryPageReply, Intent, Observation, Order, PositionDetail, ReadWatch, Trade, Venue } from './types.ts';

const HOST = 'https://api.gateio.ws';
const PREFIX = '/api/v4/crossex/';
const VENUES: Venue[] = ['GATE', 'BINANCE', 'OKX'];
const symbol = (venue: Venue) => `${venue}_FUTURE_KORU_USDT`;
const FINISHED = new Set(['FILLED', 'FAIL', 'REJECT', 'CANCELLED']);
const PENDING = new Set(['NEW', 'OPEN', 'PARTIALLY_FILLED']);
const HISTORY_LIMIT = 100;
const LIVE_LEG_TIMEOUT = 2000;
const DENIED = new Set(['INVALID_KEY', 'INVALID_CREDENTIALS', 'INVALID_SIGNATURE', 'IP_FORBIDDEN',
  'READ_ONLY', 'FORBIDDEN', 'REQUEST_EXPIRED', 'ACCOUNT_LOCKED']);
// Explicit validation/risk refusals only. In particular, duplicate text does not rule out a fill.
const REFUSED = new Set([
  'COMMON_PARAM_BIND_ERROR', 'COMMON_MISSING_PARAM_ERROR', 'TRADE_REBASE_TASK_STARTED',
  'TRADE_INVALID_TIME_IN_FORCE', 'TRADE_INVALID_ORDER_QTY', 'TRADE_INVALID_LIMIT_PRICE',
  'TRADE_INVALID_POSITION_SIDE', 'TRADE_ORDER_LOT_SIZE_ERROR', 'TRADE_ORDER_TICK_SIZE_ERROR',
  'TRADE_ORDER_QUANTITY_MIN_ERROR', 'TRADE_ORDER_QUANTITY_MAX_ERROR', 'TRADE_ORDER_AMOUNT_MIN_ERROR',
  'TRADE_MAX_ORDERS_ERROR', 'TRADE_EXCEED_MAX_NOTIONAL', 'TRADE_POSITION_EXCEED_MAX_NOTIONAL_LIMIT',
  'TRADE_INSUFFICIENT_AVAILABLE_ERROR', 'TRADE_INSUFFICIENT_AVAILABLE_MARGIN_ERROR',
  'TRADE_REDUCE_ONLY_POSITION_QTY_ERROR', 'TRADE_REDUCE_ONLY_SIDE_ERROR',
  'TRADE_REDUCE_ONLY_CANNOT_PLACE_IN_THIS_PRICE', 'TRADE_DELIST_OPEN_PROHIBITED_ERROR',
  'TRADE_LEVERAGE_MARGIN_OPEN_ERROR', 'RISK_CHECK_MARKET_FORBIDDEN',
  'TRADE_SET_LEVERAGE_ERROR', 'TRADE_SET_LEVERAGE_EXCEED_LIMIT_ERROR', 'TRADE_APPEND_BALANCE_ERROR',
  'TRADE_NOT_SUPPORT_SYMBOLS_ERROR',
]);

export class OrderRejected extends Error {
  readonly fatal: boolean;
  constructor(message: string, fatal = true) {
    super(message);
    this.fatal = fatal;
  }
}
export class ReadFailure extends Error {
  readonly auth: boolean;
  constructor(message: string, auth = false) {
    super(message);
    this.auth = auth;
  }
}
/** Even an inconsistent order response bars an operator from later declaring it absent. */
export class OrderEvidence extends Error {
  readonly unrelated: boolean;
  constructor(unrelated = false) {
    super(unrelated ? 'CrossEx 返回了其他账户或委托的记录，请重新核对' : 'CrossEx 已有委托或成交证据，不能按查无处理，请核对原委托');
    this.unrelated = unrelated;
  }
}
export class TerminalOpenOrdersError extends Error {
  readonly uid: string;
  readonly openOrders: readonly Order[];
  constructor(uid: string, openOrders: readonly Order[]) {
    super('CrossEx 挂单与终态矛盾');
    this.uid = uid;
    this.openOrders = openOrders;
  }
}

const PROOF_GUARD_MS = 120_000;
const PROOF_AGE_MS = 86_400_000;

function proofClock(sentAt: number) {
  const start = Date.now(), monotonic = performance.now();
  let previous = start;
  return () => {
    const now = Date.now();
    check(Number.isSafeInteger(sentAt) && sentAt >= 1e12 && sentAt < 1e13 &&
      Number.isSafeInteger(start) && Number.isSafeInteger(now) && now >= previous &&
      start - sentAt >= PROOF_GUARD_MS && now - sentAt <= PROOF_AGE_MS &&
      now - start < 6000 && Math.abs(now - start - (performance.now() - monotonic)) < 1000,
    'CrossEx 查无核对须在委托发出 120 秒至 24 小时内完成，请检查时钟与响应时效');
    previous = now;
    return now;
  };
}

type Row = Record<string, unknown>;
const absent = (v: unknown) => v == null || v === '';
const isMarketTif = (v: unknown) => absent(v) || v === 'IOC' || v === 'GTC';
function check(valid: unknown, message = 'CrossEx 返回数据缺失或异常，无法确认结果'): asserts valid {
  if (!valid) throw new Error(message);
}

function amount(value: unknown, sign: 'any' | 'positive' | 'nonnegative' = 'any'): string {
  check(typeof value === 'string' && /^-?\d{1,30}(?:\.\d{1,36})?$/.test(value), 'CrossEx 返回的金额、价格或数量无效');
  const n = new Decimal(value);
  check(sign === 'any' || (sign === 'positive' ? n.gt(0) : n.gte(0)));
  return n.toFixed();
}
const cmp = (x: string, y: string) => new Decimal(x).cmp(y);

// Fail-soft display-only parsers. Malformed optional fee/role fields must never break
// live order settlement (lookup/matchOrder) or missing-order trade exclusion (proveMissing).
function optionalDecimal(value: unknown): string | undefined {
  if (absent(value) || typeof value !== 'string') return undefined;
  if (!/^-?\d{1,30}(?:\.\d{1,36})?(?:[eE][+-]?\d{1,2})?$/.test(value)) return undefined;
  try {
    const n = new Decimal(value);
    if (!n.isFinite() || n.abs().gt('1e30')) return undefined;
    const out = n.isZero() ? '0' : n.toFixed();
    return out.length <= 80 ? out : undefined;
  } catch {
    return undefined;
  }
}

function optionalPositiveDecimal(value: unknown): string | undefined {
  const parsed = optionalDecimal(value);
  if (parsed === undefined) return undefined;
  return new Decimal(parsed).gt(0) ? parsed : undefined;
}

function optionalNonNegDecimal(value: unknown): string | undefined {
  const parsed = optionalDecimal(value);
  if (parsed === undefined) return undefined;
  return new Decimal(parsed).gte(0) ? parsed : undefined;
}

function optionalAbsDecimal(value: unknown): string | undefined {
  const parsed = optionalDecimal(value);
  if (parsed === undefined) return undefined;
  return new Decimal(parsed).abs().toFixed();
}

function optionalCoin(value: unknown): string | undefined {
  if (absent(value) || typeof value !== 'string') return undefined;
  const coin = value.trim().toUpperCase();
  return /^[A-Z0-9_-]{1,20}$/.test(coin) ? coin : undefined;
}

function optionalRole(value: unknown): 'MAKER' | 'TAKER' | undefined {
  if (absent(value) || typeof value !== 'string') return undefined;
  const role = value.trim().toUpperCase();
  return role === 'MAKER' || role === 'TAKER' ? role : undefined;
}

function id(value: unknown): string {
  check(typeof value === 'string' && /^[1-9]\d{0,39}$/.test(value));
  return value;
}

function timestamp(value: unknown): number {
  check(typeof value === 'string' && /^\d{13}$/.test(value));
  return Number(value);
}

function rows(raw: unknown, max: number): Row[] {
  check(Array.isArray(raw) && raw.length <= max && raw.every(isRecord), 'CrossEx 列表不完整或格式异常');
  return raw;
}

/** Check identity before filtering out other contracts on a mixed account. */
function koru(row: Row, uid: string | undefined): Venue | undefined {
  check(typeof row.symbol === 'string' && /^[A-Z]+_[A-Z]+_\S+_[A-Z0-9]+$/.test(row.symbol));
  if (row.user_id != null) check(!uid || id(row.user_id) === uid, 'CrossEx 账户与请求不一致');
  const venue = VENUES.find(v => symbol(v) === row.symbol);
  if (venue) {
    check(row.exchange_type == null || row.exchange_type === venue);
    check(row.business_type == null || row.business_type === 'FUTURE');
  }
  return venue;
}

const EXECUTION_FIELDS = ['executed_amount', 'executed_avg_price', 'last_executed_qty',
  'last_executed_amount', 'last_executed_price', 'fee'];

const NON_FATAL_REJECTION = '目标价位流动性不足，FOK/IOC 未成交';
export const POST_ONLY_REJECTION = '触及盘口对侧，Post-Only 挂单未挂出';
const POST_ONLY_LABELS = new Set([
  'ORDER_POC_IMMEDIATE', 'POC_FILL', 'POST_ONLY_REJECT', 'ORDER_WOULD_TAKE',
  'TRADE_ORDER_POC_FAILED', 'TRADE_ORDER_POC_IMMEDIATE', 'TRADE_ORDER_POC_REJECT',
  'TRADE_ORDER_POC_CANCELLED', 'TRADE_POST_ONLY_REJECT',
]);
const SAFE_REJECTION_CODE = /^[A-Z]+(?:_[A-Z]+){1,7}$/;
const LIQUIDITY_LABELS = new Set([
  'TRADE_ORDER_FOK_FAILED', 'TRADE_ORDER_FOK_NOT_FILLED', 'FOK_NOT_FILLED', 'FOK_FAILED',
  'IOC_CANCELLED', 'TRADE_ORDER_IOC_CANCELLED', 'ORDER_FOK_NOT_FILLED', 'INSUFFICIENT_LIQUIDITY',
]);
const MARGIN_LABELS = new Set(['TRADE_INSUFFICIENT_AVAILABLE_ERROR', 'TRADE_INSUFFICIENT_AVAILABLE_MARGIN_ERROR']);
const NOTIONAL_LABELS = new Set(['TRADE_EXCEED_MAX_NOTIONAL', 'TRADE_POSITION_EXCEED_MAX_NOTIONAL_LIMIT']);
const RULE_LABELS = new Set([
  'TRADE_ORDER_AMOUNT_MIN_ERROR', 'TRADE_ORDER_QUANTITY_MIN_ERROR', 'TRADE_ORDER_QUANTITY_MAX_ERROR',
  'TRADE_ORDER_LOT_SIZE_ERROR', 'TRADE_ORDER_TICK_SIZE_ERROR', 'TRADE_INVALID_ORDER_QTY',
  'TRADE_INVALID_LIMIT_PRICE',
]);
const REDUCE_ONLY_LABELS = new Set([
  'TRADE_REDUCE_ONLY_POSITION_QTY_ERROR', 'TRADE_REDUCE_ONLY_SIDE_ERROR',
  'TRADE_REDUCE_ONLY_CANNOT_PLACE_IN_THIS_PRICE',
]);
const RISK_FORBIDDEN_LABELS = new Set([
  'TRADE_DELIST_OPEN_PROHIBITED_ERROR', 'TRADE_LEVERAGE_MARGIN_OPEN_ERROR',
  'RISK_CHECK_MARKET_FORBIDDEN', 'TRADE_NOT_SUPPORT_SYMBOLS_ERROR',
]);

// Both a synchronous refusal and an accepted request that fails at the venue can
// carry a structured error label. Never expose the exchange's raw reason or message.
function extractReasonLabel(reason: unknown): string | undefined {
  if (typeof reason === 'string' && reason.length <= 4096 && reason.trimStart().startsWith('{')) {
    try { reason = JSON.parse(reason); } catch { return; }
  }
  const label = isRecord(reason) ? reason.label : reason;
  if (typeof label !== 'string') return;
  const trimmed = label.trim();
  return trimmed || undefined;
}

function safeRejectionCode(reason: unknown): string | undefined {
  const label = extractReasonLabel(reason);
  return label && label.length <= 64 && SAFE_REJECTION_CODE.test(label) ? label : undefined;
}

function classifyLabel(label: string, tif: unknown): { message: string; fatal: boolean; code: string } | undefined {
  if (tif === 'RPI') {
    switch (label) {
      case 'TRADE_RPI_USER_NOT_SUPPORT': return { message: 'CrossEx 专户未获 RPI 做市权限，委托已拒绝，未切换模式', fatal: true, code: label };
      case 'TRADE_RPI_EXCHANGE_NOT_SUPPORT':
      case 'TRADE_RPI_SYMBOL_NOT_SUPPORT': return { message: 'CrossEx 当前场所或合约不支持 RPI，未切换模式', fatal: true, code: label };
      case 'TRADE_RPI_LIMIT_ORDER_REQUIRED': return { message: 'CrossEx 仅接受 RPI 限价委托，未切换模式', fatal: true, code: label };
    }
  }
  if (isMakerTif(tif) && POST_ONLY_LABELS.has(label)) return { message: POST_ONLY_REJECTION, fatal: true, code: label };
  if (LIQUIDITY_LABELS.has(label)) return { message: NON_FATAL_REJECTION, fatal: false, code: label };
  if (DENIED.has(label)) return { message: 'CrossEx 鉴权或账户权限受限，委托已拒绝', fatal: true, code: label };
  if (MARGIN_LABELS.has(label)) return { message: '可用保证金不足，委托已拒绝', fatal: true, code: label };
  if (NOTIONAL_LABELS.has(label)) return { message: '超出合约名义额或风险档位上限，委托已拒绝', fatal: true, code: label };
  if (RULE_LABELS.has(label)) return { message: '委托价格或数量不符合合约规则，委托已拒绝', fatal: true, code: label };
  if (REDUCE_ONLY_LABELS.has(label)) return { message: '只减平仓数量、方向或价格不符，委托已拒绝', fatal: true, code: label };
  if (RISK_FORBIDDEN_LABELS.has(label)) return { message: '合约或账户风控禁止开仓，委托已拒绝', fatal: true, code: label };
  if (REFUSED.has(label)) return { message: 'CrossEx 拒绝委托，请核对合约限制、持仓和可用保证金', fatal: true, code: label };
}

function orderRefusal(reason: unknown, tif: unknown, allowPrefix = false): { message: string; fatal: boolean; code: string } | undefined {
  const label = extractReasonLabel(reason);
  if (!label) return;
  const direct = classifyLabel(label, tif);
  if (direct) return direct;
  if (!allowPrefix) return;
  const prefix = label.match(/^([A-Z][A-Z0-9_]{1,63})(?:[:\s])/)?.[1];
  return prefix ? classifyLabel(prefix, tif) : undefined;
}

export function isFatalOrderRejection(rejection?: string): boolean {
  return Boolean(rejection && rejection !== NON_FATAL_REJECTION);
}

function parseOrder(row: Row, venue: Venue): Order {
  const { state, side, reduce_only } = row;
  const text = row.text === '' ? row.client_order_id ?? '' : row.text ?? row.client_order_id;
  check(typeof text === 'string' && /^[A-Za-z0-9_-]{0,128}$/.test(text));
  check(row.client_order_id == null || row.client_order_id === '' || text === row.client_order_id);
  check(typeof state === 'string' && (FINISHED.has(state) || PENDING.has(state)));
  check(side === 'BUY' || side === 'SELL');
  check(reduce_only === 'true' || reduce_only === 'false');
  const qty = amount(row.qty, 'positive');
  const filled = (state === 'NEW' || state === 'OPEN') && absent(row.executed_qty)
    ? '0'
    : amount(row.executed_qty, 'nonnegative');
  const average = filled === '0' ? null : amount(row.executed_avg_price, 'positive');
  check(cmp(filled, qty) <= 0 && (state !== 'FILLED' || qty === filled));
  check((state !== 'FAIL' && state !== 'REJECT') || filled === '0');
  check(state !== 'PARTIALLY_FILLED' || (filled !== '0' && filled !== qty));
  let executedAmount: string | undefined;
  let fee: string | undefined;
  let feeCoin: string | undefined;
  // A zero fill cannot override conflicting or unreadable execution evidence in the same report.
  if (filled === '0') {
    for (const key of EXECUTION_FIELDS) {
      if (!absent(row[key])) check(amount(row[key]) === '0');
    }
  } else {
    if (!absent(row.executed_amount)) executedAmount = amount(row.executed_amount, 'positive');
    if (!absent(row.last_executed_qty)) check(cmp(amount(row.last_executed_qty, 'nonnegative'), filled) <= 0);
    fee = optionalDecimal(row.fee);
    if (fee !== undefined) feeCoin = optionalCoin(row.fee_coin);
  }
  const market = row.type === 'MARKET';
  let price: string;
  if (market) {
    // Gate CrossEx echoes a reference/protection price (e.g. "6.241" while avg is "6.24") on MARKET orders.
    // Validate format and non-negativity, then normalize to '' so Order stays consistent with Intent.price === ''.
    if (!absent(row.price)) amount(row.price, 'nonnegative');
    price = '';
  } else {
    price = amount(row.price, 'nonnegative');
  }
  const tif = row.time_in_force;
  const common = row.position_side === 'NONE' && (row.attribute == null || row.attribute === 'COMMON') && row.user_id != null;
  const verifiedLimit = incremental(tif) && row.type === 'LIMIT' && common;
  const verifiedMarket = market && isMarketTif(tif) && common;
  const failedOrder = state === 'FAIL' || state === 'REJECT';
  const refusal = failedOrder ? orderRefusal(row.reason, market ? undefined : tif, true) : undefined;
  const rejection = refusal?.message;
  const rejectionCode = failedOrder ? (refusal?.code ?? safeRejectionCode(row.reason)) : undefined;
  return {
    venue, side, text, id: id(row.order_id), qty, filled, average,
    price, reduceOnly: reduce_only === 'true',
    status: state, terminal: FINISHED.has(state), at: timestamp(row.update_time),
    ...(market ? { orderType: 'MARKET' as const } : {}),
    ...(verifiedLimit ? { tif } : verifiedMarket ? { tif: 'IOC' as const } : {}),
    ...(rejection ? { rejection } : {}),
    ...(rejectionCode ? { rejectionCode } : {}),
    ...(executedAmount !== undefined ? { executedAmount } : {}),
    ...(fee !== undefined ? { fee } : {}),
    ...(feeCoin !== undefined ? { feeCoin } : {}),
  };
}

function parseTrade(row: Row, venue: Venue): Trade {
  const { side } = row;
  check(side === 'BUY' || side === 'SELL');
  const text = row.text === '' ? row.client_order_id ?? '' : row.text ?? row.client_order_id;
  if (text != null) check(typeof text === 'string' && /^[A-Za-z0-9_-]{0,128}$/.test(text) &&
    (row.client_order_id == null || row.client_order_id === '' || row.client_order_id === text));
  const fee = optionalDecimal(row.fee);
  const feeCoin = fee !== undefined ? optionalCoin(row.fee_coin) : undefined;
  const feeRate = optionalDecimal(row.fee_rate);
  const role = optionalRole(row.match_role);
  return {
    id: id(row.transaction_id), venue, side, qty: amount(row.qty, 'positive'),
    ...(text ? { text } : {}), ...(row.order_id == null ? {} : { orderId: id(row.order_id) }),
    price: amount(row.price, 'positive'), at: timestamp(row.create_time),
    ...(fee !== undefined ? { fee } : {}),
    ...(feeCoin !== undefined ? { feeCoin } : {}),
    ...(feeRate !== undefined ? { feeRate } : {}),
    ...(role !== undefined ? { role } : {}),
  };
}

function readRows<T extends Order | Trade>(rawRows: readonly Row[], uid: string | undefined,
  parse: (row: Row, venue: Venue) => T): T[] {
  const records: T[] = [];
  const seen = new Set<string>();
  for (const row of rawRows) {
    const venue = koru(row, uid);
    if (!venue) continue;
    const record = parse(row, venue);
    check(!seen.has(record.id));
    seen.add(record.id);
    records.push(record);
  }
  return records.sort((a, b) => b.at - a.at);
}

function readVenueRows<T extends Order | Trade>(rawRows: readonly Row[], uid: string | undefined,
  targetVenue: Venue, parse: (row: Row, venue: Venue) => T): { rows: T[]; foreignVenueCount: number; nonKoruCount: number } {
  const records: T[] = [];
  const seen = new Set<string>();
  let foreignVenueCount = 0;
  let nonKoruCount = 0;
  for (const row of rawRows) {
    const venue = koru(row, uid);
    if (!venue) {
      nonKoruCount++;
      continue;
    }
    if (venue !== targetVenue) {
      foreignVenueCount++;
      continue;
    }
    const record = parse(row, venue);
    check(!seen.has(record.id));
    seen.add(record.id);
    records.push(record);
  }
  return { rows: records, foreignVenueCount, nonKoruCount };
}

function parseIntHeader(value: string | null, positive: boolean): number | null | 'invalid' {
  if (value === null) return null;
  const re = positive ? /^[1-9]\d*$/ : /^\d+$/;
  if (!re.test(value)) return 'invalid';
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : 'invalid';
}

function parsePageHeaders(headers: Headers): HistoryPageHeaders {
  const total = parseIntHeader(headers.get('x-pagination-total'), false);
  const offset = parseIntHeader(headers.get('x-pagination-offset'), false);
  const limit = parseIntHeader(headers.get('x-pagination-limit'), true);
  return {
    total: total === 'invalid' ? null : total,
    offset: offset === 'invalid' ? null : offset,
    limit: limit === 'invalid' ? null : limit,
    headerInvalid: total === 'invalid' || offset === 'invalid' || limit === 'invalid',
    hasContentRange: headers.has('content-range'),
  };
}

function readList<T extends Order | Trade>(raw: unknown, uid: string | undefined, max: number,
  parse: (row: Row, venue: Venue) => T): T[] {
  return readRows(rows(raw, max), uid, parse);
}

function isTruncated(rawCount: number, headers: Headers, limit: number): boolean {
  if (rawCount >= limit) return true;
  const total = headers.get('x-pagination-total');
  if (total !== null && (!/^\d+$/.test(total) || Number(total) !== rawCount)) return true;
  const offset = headers.get('x-pagination-offset');
  if (offset !== null && offset !== '0') return true;
  const pageLimit = headers.get('x-pagination-limit');
  if (pageLimit !== null && (!/^[1-9]\d*$/.test(pageLimit) || Number(pageLimit) <= rawCount)) return true;
  if (headers.has('content-range')) return true;
  return false;
}

// Private metadata must not become part of the account view or the ledger.
const makerBases = new WeakMap<Account, {
  singleUsdt: boolean; positions: Partial<Record<Venue, [string, string]>>;
}>();
export const makerBase = (account: Account) => makerBases.get(account);

function parseAccount(at: number, uid: string | undefined, account: unknown, positions: unknown,
  open: unknown, leverage: unknown): Account {
  check(isRecord(account) && isRecord(leverage));
  const user = id(account.user_id);
  check(!uid || user === uid, 'CrossEx 账户发生变化，请人工核对');
  // The API marks both mode fields optional. Either confirms cross-exchange, neither may contradict it.
  check(account.position_mode === 'SINGLE' &&
    (account.account_mode === 'CROSS_EXCHANGE' || account.exchange_type === 'CROSSEX') &&
    (absent(account.account_mode) || account.account_mode === 'CROSS_EXCHANGE') &&
    (absent(account.exchange_type) || account.exchange_type === 'CROSSEX'),
    '请先在 CrossEx 确认跨所全仓和单向持仓模式');
  const initial = amount(account.initial_margin, 'nonnegative');
  const maintenance = amount(account.maintenance_margin, 'nonnegative');
  const imRate = amount(account.initial_margin_rate);
  const mmRate = amount(account.maintenance_margin_rate);
  const result: Account = {
    at, uid: user, equity: amount(account.margin_balance), initialMargin: initial,
    maintenanceMargin: maintenance, initialMarginRate: imRate, maintenanceMarginRate: mmRate,
    available: amount(account.available_margin),
    leverage: {
      GATE: amount(leverage[symbol('GATE')], 'positive'),
      BINANCE: amount(leverage[symbol('BINANCE')], 'positive'),
      OKX: amount(leverage[symbol('OKX')], 'positive'),
    },
    openBlocked: maintenance !== '0' && cmp(mmRate, '1') <= 0 ? '维持保证金率不高于 100%，禁止开仓'
      : initial !== '0' && cmp(imRate, '1') < 0 ? '初始保证金率低于 100%，禁止开仓' : null,
    positions: { GATE: '0', BINANCE: '0', OKX: '0' }, risks: {},
    // No page/limit parameters. Refuse a saturated list before filtering for KORU.
    openOrders: readList(open, user, 999, parseOrder),
  };
  if (result.openOrders.some(order => order.terminal)) {
    throw new TerminalOpenOrdersError(user, result.openOrders);
  }
  const seen = new Set<Venue>();
  const identities: Partial<Record<Venue, [string, string]>> = {};
  for (const row of rows(positions, 9999)) {
    const venue = koru(row, user);
    if (!venue) continue;
    check(!seen.has(venue), '同一 CrossEx 合约返回多条持仓');
    seen.add(venue);
    check((absent(row.margin_mode) || row.margin_mode === 'CROSS') &&
      (absent(row.isolated_margin) || amount(row.isolated_margin) === '0'), 'CrossEx 持仓并非全仓');
    check(absent(row.leverage) || amount(row.leverage) === result.leverage[venue], '持仓与实时杠杆不一致，请重新核对');
    const qty = amount(row.position_qty);
    if (qty === '0' && !absent(row.position_value)) check(amount(row.position_value) === '0');
    const side = row.position_side;
    check(side === 'NONE' || side === 'SHORT' || (side === 'LONG' && !qty.startsWith('-')));
    const signedQty = side === 'SHORT' && !qty.startsWith('-') && qty !== '0' ? `-${qty}` : qty;
    result.positions[venue] = signedQty;
    if (qty !== '0') {
      const first = (parse: (value: unknown) => string | undefined, ...keys: string[]) => {
        for (const key of keys) {
          const parsed = parse(row[key]);
          if (parsed !== undefined) return parsed;
        }
        return undefined;
      };
      const entryPrice = first(optionalPositiveDecimal, 'entry_price', 'avg_open_price', 'avg_price', 'open_price');
      const markPrice = first(optionalPositiveDecimal, 'mark_price');
      const notional = first(optionalAbsDecimal, 'position_value', 'notional');
      const unrealizedPnl = first(optionalDecimal, 'upnl', 'unrealized_pnl', 'unrealised_pnl', 'pnl');
      const unrealizedPnlRate = first(optionalDecimal, 'upnl_rate', 'roe', 'unrealized_pnl_rate');
      const initialMargin = first(optionalNonNegDecimal, 'initial_margin', 'position_initial_margin', 'im');
      const maintenanceMargin = first(optionalNonNegDecimal, 'maintenance_margin', 'position_maintenance_margin', 'mm');
      const liqPrice = first(optionalPositiveDecimal, 'liq_price', 'force_close_price', 'liquidation_price');
      const detail: PositionDetail = {
        qty: signedQty,
        ...(entryPrice !== undefined ? { entryPrice } : {}),
        ...(markPrice !== undefined ? { markPrice } : {}),
        ...(notional !== undefined ? { notional } : {}),
        ...(unrealizedPnl !== undefined ? { unrealizedPnl } : {}),
        ...(unrealizedPnlRate !== undefined ? { unrealizedPnlRate } : {}),
        ...(initialMargin !== undefined ? { initialMargin } : {}),
        ...(maintenanceMargin !== undefined ? { maintenanceMargin } : {}),
        ...(liqPrice !== undefined ? { liqPrice } : {}),
      };
      result.positionDetails ??= {};
      result.positionDetails[venue] = detail;
      const ref = typeof row.position_id === 'string' ? row.position_id : '';
      const created = typeof row.create_time === 'string' ? row.create_time : '';
      if (ref || created) identities[venue] = [ref, created];
      if (!absent(row.max_leverage)) {
        // A bad limit blocks changes to this leg, never the account read needed for a reduce-only exit.
        result.positionMaxLeverage ??= {};
        try { result.positionMaxLeverage[venue] = amount(row.max_leverage, 'positive'); }
        catch { result.positionMaxLeverage[venue] = null; }
      }
    }
    if (row.risk_limits !== undefined) {
      const [limit] = rows(row.risk_limits, 1);
      if (limit) {
        check(limit.symbol === row.symbol);
        try { result.risks[venue] = parseTiers(limit.tiers); }
        catch { throw new Error('CrossEx 持仓专属风险档位无效'); }
      }
    }
  }
  // Stable across row reordering, price updates and partial closes. Do not expose exchange position IDs.
  if (Object.keys(identities).length) {
    result.positionVersion = createHash('sha256').update(JSON.stringify(VENUES.map(v => identities[v]))).digest('hex');
  }
  const asset = Array.isArray(account.assets) && account.assets.length === 1 ? account.assets[0] : undefined;
  const singleUsdt = isRecord(asset) && asset.coin === 'USDT' && asset.exchange_type === 'CROSSEX' &&
    (asset.user_id == null || asset.user_id === user) && usable(() =>
      amount(asset.price) === '1' && amount(asset.equity) === result.equity &&
      amount(asset.futures_initial_margin) === initial && amount(asset.futures_maintenance_margin) === maintenance &&
      [asset.borrowing_initial_margin, asset.borrowing_maintenance_margin, asset.liability].every(x => amount(x) === '0')) === true;
  makerBases.set(result, { singleUsdt, positions: identities });
  return result;
}

function validIntent(intent: Intent): void {
  check(VENUES.includes(intent.venue) && typeof intent.reduceOnly === 'boolean');
  check(intent.orderType === undefined || intent.orderType === 'LIMIT' || intent.orderType === 'MARKET');
  const buy = (intent.venue === 'GATE') !== intent.reduceOnly;
  check(intent.side === (buy ? 'BUY' : 'SELL'));
  check(typeof intent.text === 'string' && /^[a-z0-9_-]{1,63}$/.test(intent.text));
  if (isMarketOrder(intent)) {
    check(intent.venue === 'BINANCE' && intent.tif === 'IOC' && iocBatch(intent.text) && intent.price === '');
    amount(intent.qty, 'positive');
    return;
  }
  if (intent.tif === undefined || intent.tif === 'FOK') check(!batchPrefix.test(intent.text));
  else if (intent.venue === 'GATE') check(makerBatch(intent.text, intent.tif));
  else check(intent.tif === 'IOC' && iocBatch(intent.text));
  amount(intent.qty, 'positive');
  amount(intent.price, 'positive');
}

function matchOrder(raw: unknown, intent: Intent, uid?: string, orderId?: string | null): Order {
  check(isRecord(raw) && koru(raw, uid) === intent.venue);
  check(!uid || raw.user_id === uid, 'CrossEx 委托账户不一致');
  const market = isMarketOrder(intent);
  if (market) {
    check(raw.type === 'MARKET' && isMarketTif(raw.time_in_force) && raw.position_side === 'NONE'
      && (raw.attribute == null || raw.attribute === 'COMMON'));
  } else {
    check(raw.type === 'LIMIT' && raw.time_in_force === (intent.tif ?? 'FOK') && raw.position_side === 'NONE');
  }
  const order = parseOrder(raw, intent.venue);
  if (market) {
    check(order.orderType === 'MARKET' && order.tif === 'IOC');
    check((orderId == null || order.id === orderId) && order.text === intent.text && order.side === intent.side && order.reduceOnly === intent.reduceOnly &&
      order.qty === amount(intent.qty) && order.price === '', 'CrossEx 委托回报与原请求不一致');
    return order;
  }
  check(order.orderType === undefined && (order.tif ?? 'FOK') === (intent.tif ?? 'FOK'));
  check((orderId == null || order.id === orderId) && order.text === intent.text && order.side === intent.side && order.reduceOnly === intent.reduceOnly &&
    order.qty === amount(intent.qty) && order.price === amount(intent.price), 'CrossEx 委托回报与原请求不一致');
  if (order.average) {
    const diff = cmp(order.average, order.price);
    check(order.side === 'BUY' ? diff <= 0 : diff >= 0, 'CrossEx 回报均价越过委托限价');
  }
  return order;
}

export function pushedOrder(raw: Row, watch: EvidenceWatch) {
  const textMatch = raw.text === watch.intent.text || (absent(raw.text) && raw.client_order_id === watch.intent.text);
  check(textMatch && raw.exchange_type === watch.intent.venue &&
    raw.business_type === 'FUTURE' && raw.attribute === 'COMMON' && watch.orderId);
  const order = matchOrder(raw, watch.intent, watch.uid, watch.orderId);
  check(!['NEW', 'OPEN'].includes(order.status) || order.filled === '0');
  return order;
}

function orderSignal(data: unknown): boolean {
  return isRecord(data) && (data.label === 'TRADE_ORDER_DUPLICATE_ERROR' ||
    ['order_id', 'text', 'client_order_id', 'state', 'executed_qty', 'transaction_id', ...EXECUTION_FIELDS]
      .some(k => Object.hasOwn(data, k)));
}

// Recover independent lower bounds before validating the entire response. A broken price,
// timestamp or sibling row must not erase a previously visible quantity (or vice versa).
function usable<T>(parse: () => T): T | undefined {
  try { return parse(); } catch { return undefined; }
}

function observation(row: Row, trade: boolean): Observation {
  const out: Observation = {};
  const orderId = usable(() => id(row.order_id));
  const at = usable(() => timestamp(trade ? row.create_time : row.update_time));
  if (orderId) out.orderId = orderId;
  if (at) out.at = at;
  if (trade) {
    const tradeId = usable(() => id(row.transaction_id));
    const price = usable(() => amount(row.price, 'positive'));
    if (tradeId) out.tradeId = tradeId;
    if (price) out.tradePrice = price;
  }
  for (const key of trade ? ['qty'] : ['executed_qty', 'last_executed_qty']) {
    if (absent(row[key])) continue;
    const qty = usable(() => amount(row[key], 'nonnegative'));
    if (qty && (!out.filled || cmp(qty, out.filled) > 0)) out.filled = qty;
  }
  if (trade || row.state === 'FILLED' || row.state === 'PARTIALLY_FILLED' || (out.filled && out.filled !== '0') ||
      EXECUTION_FIELDS.some(key => {
        if (absent(row[key])) return false;
        const value = usable(() => amount(row[key], key === 'fee' ? 'any' : 'nonnegative'));
        return value !== undefined && value !== '0';
      })) out.positive = true;
  return out;
}

function paramConflict(row: Row, intent: Intent, trade: boolean) {
  const inc = isIncrementalOrder(intent);
  const market = isMarketOrder(intent);
  if ((!absent(row.text) && row.text !== intent.text) ||
      (!absent(row.client_order_id) && row.client_order_id !== intent.text) ||
      (row.symbol != null && row.symbol !== symbol(intent.venue)) || (row.side != null && row.side !== intent.side) ||
      (row.exchange_type != null && row.exchange_type !== intent.venue) || (row.business_type != null && row.business_type !== 'FUTURE') ||
      (inc && !absent(row.position_mode) && row.position_mode !== 'SINGLE') ||
      (row.position_side != null && row.position_side !== 'NONE' && !(inc && trade && row.position_side === '')) ||
      (row.reduce_only != null && row.reduce_only !== String(intent.reduceOnly))) return true;
  if (trade) return false;
  if (row.qty != null && !usable(() => cmp(amount(row.qty, 'positive'), intent.qty) === 0)) return true;
  if (inc && row.attribute != null && row.attribute !== 'COMMON') return true;
  if (market) {
    if (row.type != null && row.type !== 'MARKET') return true;
    if (!isMarketTif(row.time_in_force)) return true;
    if (!absent(row.price) && usable(() => amount(row.price, 'nonnegative')) === undefined) return true;
    return false;
  }
  return (row.price != null && !usable(() => cmp(amount(row.price, 'positive'), intent.price) === 0)) ||
    (row.type != null && row.type !== 'LIMIT') || (row.time_in_force != null && row.time_in_force !== (intent.tif ?? 'FOK'));
}

// The parsed lists omit some identity fields such as time_in_force. They must
// never override a decision made from their original rows in the same read.
const capturedLists = new WeakMap<readonly unknown[], ReadWatch>();
export const alreadyCaptured = (watch: ReadWatch, rows: readonly unknown[]) => capturedLists.get(rows) === watch;
export type EvidenceRow = { row: Row; trade: boolean };
export function evidenceRows(data: unknown, trade: boolean): EvidenceRow[] {
  return (Array.isArray(data) ? data : [data]).filter(isRecord).map(row => ({ row, trade }));
}

// The identity of an order and the plausibility of its executions are different checks.
// Both parsed reads and partially malformed exchange pages go through these two passes.
export function classify(watch: EvidenceWatch, lines: readonly EvidenceRow[], kind?: 'detail' | 'exact', fallbackId: string | null = null) {
  const { uid, orderId, intent } = watch;
  const seen: Observation[] = [];
  let other = false, conflict = false;
  const byText = (row: Row) => row.text === intent.text || row.client_order_id === intent.text;
  const sameUid = (row: Row) => row.user_id == null || row.user_id === uid;
  const candidates = new Set<string>();
  if (!orderId) for (const { row, trade } of lines) {
    if (!sameUid(row) || !byText(row) || paramConflict(row, intent, trade)) continue;
    const candidate = usable(() => id(row.order_id));
    if (candidate) candidates.add(candidate);
  }
  const known = orderId ?? (candidates.size === 1 ? [...candidates][0] : candidates.size ? null : fallbackId);
  for (const { row, trade } of lines) {
    if (!sameUid(row)) { other = true; continue; }
    if (!byText(row) && (!known || row.order_id !== known)) {
      if (kind && (row.text || row.client_order_id || row.order_id)) other = true;
      continue;
    }
    const inc = isIncrementalOrder(intent);
    if ((kind === 'detail' && row.user_id == null) || paramConflict(row, intent, trade)) {
      seen.push(inc ? { conflict: true, identityConflict: true } : {});
      conflict = true;
      continue;
    }
    const fact = observation(row, trade);
    // A malformed explicit ID on the matching text is not a missing ID. Reject
    // it before binding too, when there may be no later copy of this row.
    const idConflict = !absent(row.order_id) && (known ? row.order_id !== known : inc && !fact.orderId);
    if (idConflict) {
      seen.push({ conflict: true, ...(inc ? { identityConflict: true } : {}), ...(fact.positive ? { positive: true } : {}) });
      conflict = true;
      continue;
    }
    const prices = trade ? [row.price] : [row.executed_avg_price, row.last_executed_price];
    if ((fact.filled && cmp(fact.filled, intent.qty) > 0) || (!isMarketOrder(intent) && prices.some(value => {
      if (absent(value)) return false;
      const price = usable(() => amount(value, 'positive'));
      return price && (intent.side === 'BUY' ? cmp(price, intent.price) > 0 : cmp(price, intent.price) < 0);
    }))) {
      delete fact.filled;
      fact.conflict = fact.positive = true;
      conflict = true;
    }
    seen.push(fact);
  }
  return { seen, conflict, other };
}

// Private reads and pushes can finish before the POST identifies the exchange ID.
// Retain only normalized facts. Incremental orders also keep mismatched texts to
// veto auto-cancel on ID collisions; FOK keeps only textless rows whose identity
// parameters match the intent. Neither claims a fill until the ID binds.
export function candidateAliases(watch: EvidenceWatch, lines: readonly EvidenceRow[], kind?: 'exact' | 'detail') {
  const aliases: Observation[] = [];
  const inc = isIncrementalOrder(watch.intent);
  for (const line of lines) {
    const { row, trade } = line;
    if ((row.user_id != null && row.user_id !== watch.uid) ||
        row.text === watch.intent.text || row.client_order_id === watch.intent.text) continue;
    const orderId = usable(() => id(row.order_id));
    if (!orderId) continue;
    if (!inc && (!absent(row.text) || !absent(row.client_order_id) ||
        (kind === 'detail' && row.user_id == null) || paramConflict(row, watch.intent, trade))) continue;
    for (const fact of classify({ ...watch, orderId }, [line], kind).seen) {
      if (!inc && fact.at === undefined && fact.filled === undefined && !fact.positive &&
          !fact.conflict && !fact.identityConflict && fact.tradeId === undefined) continue;
      aliases.push({ ...fact, orderId });
    }
  }
  return aliases;
}

export function collectEvidence(watch: EvidenceWatch, lines: readonly EvidenceRow[], kind?: 'exact' | 'detail') {
  const result = classify(watch, lines, kind);
  const aliases = !watch.orderId && !result.seen.some(fact => fact.orderId)
    ? candidateAliases(watch, lines, kind)
    : [];
  if (result.seen.length || aliases.length) watch.record(result.seen, aliases);
  return result;
}

function observe(watch: ReadWatch | undefined, data: unknown, kind: 'exact' | 'detail' | 'orders' | 'trades') {
  if (!watch) return;
  if ('capture' in watch) return watch.capture(data, kind === 'trades');
  const { seen, conflict, other } = collectEvidence(watch, evidenceRows(data, kind === 'trades'),
    kind === 'exact' || kind === 'detail' ? kind : undefined);
  if (conflict || other) throw new OrderEvidence(!seen.length);
}

async function collect(reads: Promise<unknown>[]) {
  // Do not let a failed sibling end the read while its callbacks can still write to the ledger.
  const settled = await Promise.allSettled(reads);
  // A storage failure must not be masked by a simultaneous network or identity failure.
  for (const result of settled) {
    if (result.status === 'rejected' && !(result.reason instanceof ReadFailure || result.reason instanceof OrderEvidence)) {
      throw result.reason;
    }
  }
  return settled.map(result => {
    if (result.status === 'rejected') throw result.reason;
    return result.value;
  });
}

// history_trades supports symbol/time filters, but not text. Every row must independently
// and unambiguously identify a different order. A full page cannot prove completeness.
function excludeTrades(data: unknown, intent: Intent, uid: string, from: number, to: number) {
  check(Array.isArray(data), 'CrossEx 成交历史不完整');
  const seen = new Set<string>();
  try {
    for (const row of data) {
      check(isRecord(row) && koru(row, uid) === intent.venue && row.user_id === uid);
      check(typeof row.text === 'string' && /^[a-z0-9_-]{1,63}$/.test(row.text) && row.text !== intent.text);
      check(row.client_order_id == null || row.client_order_id === row.text);
      id(row.order_id);
      const trade = parseTrade(row, intent.venue);
      check(trade.at >= from && trade.at <= to && !seen.has(trade.id));
      seen.add(trade.id);
    }
  } catch { throw new OrderEvidence(); }
  check(data.length < HISTORY_LIMIT, 'CrossEx 成交历史已满一页，无法排除截断');
}

export function createClient(credentials: Credentials, fetchImpl: typeof fetch = fetch, beforeSubmit?: () => void,
  expectedUid?: string, socket?: (url: string) => WebSocket): CrossExClient {
  const { key, secret } = validateCredentials(credentials);
  let uid = expectedUid;
  function bound(watch?: ReadWatch, intent?: Intent, orderId?: string | null) {
    if (!watch) return;
    const samePrice = (a: Intent, b: Intent) =>
      isMarketOrder(a) ? a.price === '' && b.price === '' : cmp(a.price, b.price) === 0;
    if ((uid && uid !== watch.uid) || (intent && (!('intent' in watch) || watch.intent.text !== intent.text ||
        watch.intent.venue !== intent.venue || watch.intent.side !== intent.side ||
        (watch.intent.orderType ?? 'LIMIT') !== (intent.orderType ?? 'LIMIT') ||
        (watch.intent.tif ?? 'FOK') !== (intent.tif ?? 'FOK') ||
        watch.intent.reduceOnly !== intent.reduceOnly || !samePrice(watch.intent, intent) ||
        cmp(watch.intent.qty, intent.qty) !== 0)) ||
        (orderId && 'orderId' in watch && watch.orderId && orderId !== watch.orderId)) throw new OrderEvidence(true);
  }
  async function request(method: 'GET' | 'POST' | 'DELETE', path: string, query = '', payload?: Row,
    timeoutMs = 6000, allowUnparsed = false): Promise<HttpReply & { headers: Headers }> {
    const write = method !== 'GET';
    const body = payload ? JSON.stringify(payload) : undefined;
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signed = gateAuthHeaders({ apiKey: key, apiSecret: secret }, { method, path: PREFIX + path, query, body, timestamp });
    try {
      let headers!: Headers;
      const reply = await exchange(async (url, init) => {
        const response = await fetchImpl(url, init);
        headers = response.headers;
        return response;
      }, timeoutMs, {
        url: HOST + PREFIX + path + (query ? '?' + query : ''), method, body,
        headers: { ...signed, Accept: 'application/json', 'Content-Type': 'application/json' },
        ...(!write && allowUnparsed ? { allowUnparsed: true } : {}),
      }, {
        signal: new AbortController().signal,
        beforeSend: write ? () => {
          const result: unknown = beforeSubmit?.();
          if (result !== undefined) {
            void Promise.resolve(result).catch(() => {});
            throw new Error();
          }
        } : undefined,
      });
      return { ...reply, headers };
    } catch (error) {
      if (write && error instanceof VenueError && error.kind === 'not-sent') {
        throw new OrderRejected('CrossEx 发送前检查未通过，请求未发出');
      }
      if (write) throw new Error('CrossEx 写入结果未知，请按原请求核对');
      throw new ReadFailure('CrossEx 读取超时或连接异常');
    }
  }

  function dataOf({ data, status }: HttpReply, write = false): unknown {
    if (!write && (status === 401 || status === 403)) throw new ReadFailure('CrossEx 鉴权失败，请检查密钥、权限与 IP 白名单', true);
    if (!write && status === 200 && data === undefined) throw new ReadFailure('CrossEx 读取超时或连接异常');
    if (status === 200 || (write && status === 202)) return data;
    if (write) throw new Error('CrossEx 写入结果未知，请按原请求核对');
    throw new ReadFailure('CrossEx 查询失败，请检查账户与权限');
  }
  const get = async (path: string, query?: string) => dataOf(await request('GET', path, query));
  async function post(path: 'orders' | 'positions/leverage', payload: Row, watch?: EvidenceWatch) {
    const reply = await request('POST', path, '', payload,
      (incremental(payload.time_in_force) || payload.type === 'MARKET') ? LIVE_LEG_TIMEOUT : undefined);
    const error = reply.data;
    observe(watch, error, 'exact');
    if (path === 'orders' && reply.status !== 200 && reply.status !== 202 && orderSignal(error)) throw new OrderEvidence();
    if ([400, 401, 403, 422].includes(reply.status) && isRecord(error) && !('order_id' in error) &&
        typeof error.label === 'string') {
      if (DENIED.has(error.label)) throw new OrderRejected('CrossEx 拒绝授权，请检查密钥、交易权限与时间');
      if (path === 'orders') {
        const refusal = orderRefusal(error, payload.type === 'MARKET' ? undefined : payload.time_in_force);
        if (refusal) throw new OrderRejected(refusal.message, refusal.fatal);
      }
      if (REFUSED.has(error.label)) throw new OrderRejected(path === 'orders'
        ? 'CrossEx 拒绝委托，请核对合约限制、持仓和可用保证金'
        : 'CrossEx 拒绝调整杠杆，请核对风险档位和可用保证金');
    }
    return dataOf(reply, true);
  }

  async function detail(key: string, watch?: EvidenceWatch, timeoutMs?: number) {
    const reply = await request('GET', 'orders/' + key, '', undefined, timeoutMs);
    const { status, data } = reply;
    observe(watch, data, 'detail');
    if (status === 200) return reply;
    if (orderSignal(data)) throw new OrderEvidence();
    if ([400, 404, 422].includes(status) && isRecord(data) && data.label === 'TRADE_ORDER_NOT_FOUND_ERROR' &&
        Object.keys(data).every(key => key === 'label' || key === 'message' || key === 'detail')) return null;
    throw new Error('CrossEx 未能明确核实委托状态');
  }

  async function historyRows(path: 'history_orders' | 'history_trades', query: string, watch?: EvidenceWatch, timeoutMs?: number) {
    const reply = await request('GET', path, query, undefined, timeoutMs);
    observe(watch, reply.data, path === 'history_orders' ? 'exact' : 'trades');
    if (orderSignal(reply.data) || (reply.status !== 200 && Array.isArray(reply.data) && reply.data.length)) {
      throw new OrderEvidence();
    }
    const data = dataOf(reply);
    // Some API v4 responses add pagination headers. A short body must not overrule contrary metadata.
    if (Array.isArray(data)) {
      const total = reply.headers.get('x-pagination-total');
      const limit = reply.headers.get('x-pagination-limit');
      const offset = reply.headers.get('x-pagination-offset');
      if ((total !== null && total !== String(data.length)) || (offset !== null && offset !== '0') ||
          (limit !== null && (!/^[1-9]\d*$/.test(limit) || Number(limit) <= data.length)) ||
          reply.headers.has('content-range')) {
        if (data.length || (path === 'history_orders' && Number(total) > 0)) throw new OrderEvidence();
        throw new Error('CrossEx 历史分页信息与返回结果不符');
      }
    }
    return data;
  }
  async function listReply(path: 'open_orders' | 'history_orders' | 'history_trades', query: string, watch?: ReadWatch, timeoutMs = 6000, allowUnparsed = false) {
    try {
      const reply = await request('GET', path, query, undefined, timeoutMs, allowUnparsed);
      observe(watch, reply.data, path === 'history_trades' ? 'trades' : 'orders');
      return { data: dataOf(reply), headers: reply.headers };
    } finally {
      if (path === 'open_orders' && watch && 'capture' in watch) watch.openOrdersDone();
    }
  }
  const list = async (path: 'open_orders' | 'history_orders' | 'history_trades', query: string, watch?: ReadWatch, timeoutMs = 6000) =>
    (await listReply(path, query, watch, timeoutMs)).data;
  // A replacement key has not yet proved its UID. Do not accept anonymous rows
  // under that key until the sibling account response independently binds it.
  async function candidateAccount(watch: ReadWatch) {
    try {
      const [balance, open] = await Promise.allSettled([get('accounts'), request('GET', 'open_orders')]);
      if (open.status === 'fulfilled') {
        const data = open.value.data;
        const owner = balance.status === 'fulfilled' && isRecord(balance.value) ? balance.value.user_id : undefined;
        if (owner === watch.uid) {
          observe(watch, data, 'orders');
        } else if (absent(owner)) {
          observe(watch, evidenceRows(data, false).map(item => item.row).filter(row => row.user_id === watch.uid), 'orders');
        }
      }
      if (balance.status === 'rejected') throw balance.reason;
      if (open.status === 'rejected') throw open.reason;
      return [dataOf(open.value), balance.value];
    } finally {
      if ('capture' in watch) watch.openOrdersDone();
    }
  }
  async function readLeverage() {
    const symbols = VENUES.map(symbol);
    const result = await get('positions/leverage', 'symbols=' + symbols.join(','));
    check(isRecord(result));
    // A missing map entry is not proof that the account uses the contract default.
    await Promise.all(symbols.filter(k => !Object.hasOwn(result, k)).map(async k => {
      const single = await get('positions/leverage', 'symbols=' + k);
      check(isRecord(single) && Object.hasOwn(single, k), '未取得 CrossEx 合约实时杠杆，请核对账户设置');
      result[k] = single[k];
    }));
    return result;
  }

  function command(ws: PrivateSocket | undefined, channel: 'place_order' | 'cancel_order',
    payload: Row | string, watch?: EvidenceWatch) {
    if (!ws) return;
    check(ws.uid === uid && watch && watch.uid === uid && beforeSubmit);
    const writing = ws.request(channel, payload, () => {
      try { check(beforeSubmit() === undefined); }
      catch { throw new OrderRejected('CrossEx 临发校验失效，委托未发送'); }
    });
    if (!writing) return;
    return writing.then(reply => {
      const result = reply.result, data = reply.payload;
      check(isRecord(result));
      const placing = channel === 'place_order';
      if (orderSignal(result) || orderSignal(reply) || (result.code === '100000' && !absent(result.label))) {
        watch.record([{ conflict: true, identityConflict: true }]);
        throw new OrderEvidence();
      }
      if (isRecord(data) && typeof data.reduce_only === 'boolean') data.reduce_only = String(data.reduce_only);
      if (!absent(data)) {
        // A correlated response has one owner. Do not ignore a contradictory
        // identity even if neither its text nor its ID matches the request.
        if ((!isRecord(data) && !(!placing && typeof data === 'string' && data === watch.orderId)) ||
            (isRecord(data) && ((data.user_id != null && data.user_id !== uid) ||
              paramConflict(data, watch.intent, false) || (!absent(data.order_id) &&
              (!usable(() => id(data.order_id)) || (watch.orderId && watch.orderId !== data.order_id)))))) {
          watch.record([{ conflict: true, identityConflict: true }]);
          throw new OrderEvidence();
        }
        if (isRecord(data)) observe(watch, data, 'exact');
      }
      if (result.code !== '100000') {
        if (placing && orderSignal(data)) {
          watch.record([{ conflict: true }]);
          throw new OrderEvidence();
        }
        // 100004 (timeout) and 100007 (network error) are ambiguous even
        // when accompanied by a recognizable exchange error label.
        const refusal = orderRefusal(result, watch.intent.orderType === 'MARKET' ? undefined : watch.intent.tif);
        if (placing && refusal && typeof result.code === 'string' &&
            ['100001', '100002', '100005', '100006'].includes(result.code) &&
            (absent(data) || (isRecord(data) && !Object.keys(data).length))) {
          throw new OrderRejected(refusal.message, refusal.fatal);
        }
        throw new OrderEvidence();
      }
      return data;
    });
  }

  return {
    async account(watch) {
      bound(watch);
      const at = Date.now();
      const accountReads = watch && !uid ? candidateAccount(watch) :
        collect([list('open_orders', '', watch), get('accounts')]);
      const [pair, positions, leverage] = await collect([accountReads, get('positions'), readLeverage()]);
      const [open, balance] = pair as unknown[];
      let account: Account;
      try {
        account = parseAccount(at, uid ?? watch?.uid, balance, positions, open, leverage);
      } catch (error) {
        if (error instanceof TerminalOpenOrdersError && watch) capturedLists.set(error.openOrders, watch);
        throw error;
      }
      if (watch) capturedLists.set(account.openOrders, watch);
      uid = account.uid;
      return account;
    },
    async history(watch) {
      bound(watch);
      // A bounded display window only. An absent row here cannot settle an outstanding order.
      const query = 'page=1&limit=' + HISTORY_LIMIT;
      const [orderReply, tradeReply] = await collect([
        listReply('history_orders', query, watch, 4000),
        listReply('history_trades', query, watch, 4000),
      ]) as [{ data: unknown; headers: Headers }, { data: unknown; headers: Headers }];
      const rawOrders = rows(orderReply.data, HISTORY_LIMIT);
      const rawTrades = rows(tradeReply.data, HISTORY_LIMIT);
      const result = {
        orders: readRows(rawOrders, uid, parseOrder),
        trades: readRows(rawTrades, uid, parseTrade),
        ordersTruncated: isTruncated(rawOrders.length, orderReply.headers, HISTORY_LIMIT),
        tradesTruncated: isTruncated(rawTrades.length, tradeReply.headers, HISTORY_LIMIT),
      };
      if (watch) {
        capturedLists.set(result.orders, watch);
        capturedLists.set(result.trades, watch);
      }
      return result;
    },
    async historyPage<K extends HistoryKind>(kind: K, venue: Venue, page: number) {
      check(kind === 'orders' || kind === 'trades', 'CrossEx 历史类型无效');
      check(VENUES.includes(venue), 'CrossEx 场所参数无效');
      check(Number.isInteger(page) && page >= 1 && page <= 10_000, 'CrossEx 分页参数无效');
      // Never attach watch here so paginated browsing cannot block settlement or overflow MAX_ALIASES.
      const path = kind === 'orders' ? 'history_orders' : 'history_trades';
      const query = `symbol=${symbol(venue)}&page=${page}&limit=${HISTORY_LIMIT}`;
      const reply = await listReply(path, query, undefined, 4000, true);
      const rawRows = rows(reply.data, HISTORY_LIMIT);
      const headers = parsePageHeaders(reply.headers);
      if (kind === 'orders') {
        const parsed = readVenueRows(rawRows, uid, venue, parseOrder);
        return { ...parsed, rawCount: rawRows.length, headers } as HistoryPageReply<K extends 'orders' ? Order : Trade>;
      }
      const parsed = readVenueRows(rawRows, uid, venue, parseTrade);
      return { ...parsed, rawCount: rawRows.length, headers } as HistoryPageReply<K extends 'orders' ? Order : Trade>;
    },
    async openMaker(notify, lost) {
      const owner = id(uid);
      const ws = await openPrivate({ key, secret }, owner, VENUES.map(symbol), notify, lost, socket);
      return { ws, prices: executionPrices(socket) };
    },
    async place(intent, watch, ws) {
      try {
        validIntent(intent);
        if (isIncrementalOrder(intent)) check(id(uid) && beforeSubmit);
      } catch { throw new OrderRejected('CrossEx 委托参数不合法，委托未发出'); }
      bound(watch, intent);
      const { side, qty, price, venue, text, reduceOnly } = intent;
      const payload: Row = isMarketOrder(intent)
        ? { symbol: symbol(venue), text, side, qty, type: 'MARKET', time_in_force: 'IOC', position_side: 'NONE', reduce_only: reduceOnly }
        : { symbol: symbol(venue), text, side, qty, price, type: 'LIMIT', time_in_force: intent.tif ?? 'FOK', position_side: 'NONE', reduce_only: reduceOnly };
      const sent = isIncrementalOrder(intent) ? command(ws, 'place_order', payload, watch) : undefined;
      const result = await (sent ?? post('orders', { ...payload, reduce_only: String(reduceOnly) }, watch));
      try {
        check(isRecord(result) && result.text === text);
        return id(result.order_id);
      } catch { throw new OrderEvidence(); }
    },
    async cancel(intent, orderId, watch, ws) {
      validIntent(intent);
      check(!isMarketOrder(intent) && isMakerTif(intent.tif) && id(uid) && beforeSubmit, 'CrossEx 仅可撤销本任务的 Gate 挂单');
      bound(watch, intent, orderId);
      const sent = command(ws, 'cancel_order', id(orderId), watch);
      if (sent) { await sent; return; }
      // The caller binds this exchange ID to the exact intent before authorizing
      // DELETE. The acknowledgement alone never proves cancellation or zero fill.
      const { status, data } = await request('DELETE', 'orders/' + id(orderId), '', undefined, LIVE_LEG_TIMEOUT);
      observe(watch, data, 'exact');
      if (status !== 200 || !isRecord(data) || data.order_id !== orderId || data.text !== intent.text
        || (data.user_id != null && data.user_id !== uid) || paramConflict(data, intent, false)) throw new OrderEvidence();
    },
    async subscribe(owner, notify, lost) {
      check(id(uid) === owner, 'CrossEx 私有推送账户不符');
      return subscribePrivate({ key, secret }, owner, VENUES.map(symbol), notify, lost, socket);
    },
    async lookup(intent, orderId, watch) {
      validIntent(intent);
      bound(watch, intent, orderId);
      const inc = isIncrementalOrder(intent);
      const timeout = inc ? LIVE_LEG_TIMEOUT : undefined;
      if (inc) id(uid);
      if (watch && orderId && !watch.orderId) watch = { ...watch, orderId };
      const reply = await detail(orderId == null ? intent.text : id(orderId), watch, timeout);
      let data = reply?.data;
      if (!reply) {
        // Gate can stop resolving a completed order by text. Only positive, unique evidence counts.
        const query = 'text=' + intent.text + (orderId == null ? '' : '&order_id=' + orderId);
        const history = await historyRows('history_orders', query, watch, timeout);
        check(Array.isArray(history));
        if (history.length === 0) return null;
        if (history.length !== 1) throw new OrderEvidence();
        data = history[0];
      }
      try { return matchOrder(data, intent, uid, orderId); }
      catch { throw new OrderEvidence(); }
    },
    async proveMissing(intent, sentAt, watch) {
      validIntent(intent);
      check(!isMarketOrder(intent) && (intent.tif ?? 'FOK') === 'FOK', 'CrossEx 仅限双 FOK 执行查无归档');
      bound(watch, intent);
      const user = id(uid);
      const clock = proofClock(sentAt);
      clock();
      if (await detail(intent.text, watch)) throw new OrderEvidence();
      // Gate signatures tolerate 60s of skew. Pad both sides of the FOK send by 120s.
      const from = sentAt - PROOF_GUARD_MS, to = sentAt + PROOF_GUARD_MS;
      const page = 'page=1&limit=' + HISTORY_LIMIT + '&from=' + from;
      const orders = await historyRows('history_orders', page + '&to=' + clock() + '&text=' + intent.text, watch);
      check(Array.isArray(orders), 'CrossEx 委托历史不完整');
      if (orders.length) throw new OrderEvidence();
      clock();
      const trades = await historyRows('history_trades', page + '&to=' + to + '&symbol=' + symbol(intent.venue), watch);
      excludeTrades(trades, intent, user, from, to);
      clock();
    },
    async setLeverage(venue, leverage) {
      if (!VENUES.includes(venue) || typeof leverage !== 'string' || !/^[1-9]\d{0,2}$/.test(leverage)) {
        throw new OrderRejected('CrossEx 杠杆参数无效');
      }
      const result = await post('positions/leverage', { symbol: symbol(venue), leverage });
      check(isRecord(result) && result.symbol === symbol(venue) && amount(result.leverage) === leverage,
        'CrossEx 杠杆变更回执与请求不符，请核对实时杠杆');
    },
  };
}
