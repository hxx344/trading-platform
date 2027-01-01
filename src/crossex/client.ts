// Gate CrossEx REST v1.0.10. Fixed host, paths and instruments; no redirects or order retries.
import { createHash } from 'node:crypto';
import type { AdlOrder, AdlSnapshot } from './types.ts';
import { VenueError } from '../connector.ts';
import { exchange, isRecord, type HttpReply } from '../live/http.ts';
import Decimal from '../vendor/decimal.mjs';
import { gateAuthHeaders } from '../vendor/gate.mjs';
import { validateCredentials } from './credentials.ts';
import { parseAccountFees } from './fees.ts';
import { historyRowKey } from './history.ts';
import { diagnosticLabel, rejectionReason } from './rejection-reason.ts';
import { HL_MAX_NOTIONAL } from './limit-orders.ts';
import { parseTiers } from './market.ts';
import { openPrivate, subscribePrivate, type PrivateSocket } from './private-stream.ts';
import { executionPrices } from './maker-market.ts';
import { canRestoreClose, intentSymbol, limitOnlyVenue, isTradingSymbol, isLegacyKoruPair, isLegacyVenue, legacyKoruSymbol, ownedSymbolMap, parseSymbolInfo, resolvePair, splitKoruOpen } from './pair.ts';
import { isGenericBalanceHedgeText, isGenericBatchOrder, isGenericHedgeText, isGenericReduceText,
  koruBalanceKind, mentionsOrderText } from './order-identity.ts';
import { confirmedOtherContract, otherOrderContract, sameOrderContract } from './order-contract.ts';
import { ALL_VENUES, isAdlRebalanceOrderText, isMarketOrderVenue, isTradingVenue, batchPrefix, incremental, iocBatch, isGenericChildOrder, isGenericFirstText, isGenericLimitIoc, isIncrementalOrder, isMakerTif, isMarketOrder, isRebalanceOrderText, LEGACY_VENUES, makerBatch, usesKoruOpenRecovery } from './types.ts';
import type { Account, Credentials, CrossExClient, EvidenceWatch, HistoryKind, HistoryPageHeaders, HistoryPageReply, Intent, LegacyVenue, Observation, Order, Plan, PositionDetail, ReadBatch, ReadWatch, Trade, Venue } from './types.ts';

const HOST = 'https://api.gateio.ws';
const PREFIX = '/api/v4/crossex/';
const VENUES: readonly Venue[] = ALL_VENUES;
const symbol = (venue: LegacyVenue) => legacyKoruSymbol(venue);
const legacySymbols = LEGACY_VENUES.map(legacyKoruSymbol);
const isLegacySym = (sym: string) => {
  const info = parseSymbolInfo(sym);
  return Boolean(info && isLegacyVenue(info.venue) && info.symbol === legacyKoruSymbol(info.venue));
};
const FINISHED = new Set(['FILLED', 'FAIL', 'REJECT', 'CANCELLED']);
const PENDING = new Set(['NEW', 'OPEN', 'PARTIALLY_FILLED']);
const HISTORY_LIMIT = 100;
const MANUAL_TRADE_LIMIT = 1000;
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
  readonly marketMiss: boolean;
  readonly code?: string;
  constructor(message: string, fatal = true, marketMiss = false, code?: string) {
    super(message);
    this.fatal = fatal;
    this.marketMiss = marketMiss;
    this.code = code;
  }
}
// 组合调度在调用交易通道之前明确拦截。交易所返回的拒单码不能产生此类型。
export class AdlPeerBusy extends OrderRejected {}
const transientReadStatus = (status: number) => [408, 429, 500, 502, 503, 504].includes(status);
// Keep order IDs, client text, symbols and query strings out of diagnostics.
function readSource(path: string) {
  switch (path) {
    case 'accounts': case 'positions': case 'open_orders': case 'history_orders': case 'history_trades': return path;
    case 'positions/leverage': return 'leverage';
    default: return path.startsWith('orders/') ? 'orders' : undefined;
  }
}
type ReadSource = ReturnType<typeof readSource>;
export class ReadFailure extends Error {
  readonly auth: boolean;
  readonly transient: boolean;
  readonly source?: ReadSource;
  readonly reason?: 'auth' | 'network' | 'invalid' | 'http' | 'asset' | 'pagination';
  constructor(message: string, auth = false, transient = false, source?: ReadSource, reason?: ReadFailure['reason']) {
    super(message);
    this.auth = auth;
    this.transient = transient && !auth;
    this.source = source;
    this.reason = auth ? 'auth' : reason;
  }
}
// Never expose a partial read as an Account. These observations can only veto a retry.
type AssetIssue = { reason: string; retryable: boolean; overlap?: boolean };
type PositionIds = Partial<Record<LegacyVenue, [string, string]>>;
type ReadVeto = {
  failedRead?: Pick<ReadFailure, 'source' | 'reason' | 'transient'>;
  available?: string; risks: Account['risks']; risksBySymbol?: Account['risksBySymbol'];
  positions?: PositionIds; positionVersion?: string; assetIssue?: AssetIssue; onlyBalanceMissing: boolean;
  peerPositionsBySymbol?: Account['peerPositionsBySymbol'];
};
const readVetoes = new WeakMap<ReadFailure, ReadVeto>();
export const readVeto = (error: ReadFailure) => readVetoes.get(error);
// 严格读账拒绝截断列表时，只提供逐行核实的非零持仓反证。不能将缺行解释为空仓或构造 Account。
export type PositionVeto = { at: number; uid: string; symbol: string; identity: [string, string] };
const rejectedPositions = new WeakMap<Error, readonly PositionVeto[]>();
export const positionVetoes = (error: unknown) => error instanceof Error ? rejectedPositions.get(error) : undefined;
/** Even an inconsistent order response bars an operator from later declaring it absent. */
export class OrderEvidence extends Error {
  readonly unrelated: boolean;
  constructor(unrelated = false) {
    super(unrelated ? 'CrossEx 返回了其他账户或委托的记录，请重新核对' : 'CrossEx 已有委托或成交证据，不能按查无处理，请核对原委托');
    this.unrelated = unrelated;
  }
}
// A failed cancel remains evidence, never proof of either a fill or a cancellation.
export class CancelReplyError extends OrderEvidence {
  readonly reason: 'not-found' | 'timeout' | 'network' | 'auth' | 'rejected';
  constructor(reason: CancelReplyError['reason']) {
    super();
    this.reason = reason;
  }
}
export class TerminalOpenOrdersError extends Error {
  readonly uid: string;
  readonly openOrders: readonly Order[];
  // A contradictory list never supplies a usable account. Keep the rest of
  // this read private so an interrupted cancellation can still enforce vetoes.
  readonly #snapshot?: Account;
  constructor(uid: string, openOrders: readonly Order[], snapshot?: Account) {
    super('CrossEx 挂单与终态矛盾');
    this.uid = uid;
    this.openOrders = openOrders;
    this.#snapshot = snapshot;
  }
  get riskSnapshot() { return this.#snapshot; }
}

const PROOF_GUARD_MS = 120_000;
const PROOF_AGE_MS = 86_400_000;

export function beforeRebalanceWindow(at: number | undefined, sentAt: number | undefined): boolean {
  return sentAt !== undefined && Number.isSafeInteger(sentAt) && sentAt >= 1e12 && sentAt < 1e13 &&
    at !== undefined && Number.isSafeInteger(at) && at >= 1e12 && at < sentAt - PROOF_GUARD_MS;
}

function proofClock(sentAt: number, handoff = false) {
  const start = Date.now(), monotonic = performance.now();
  let previous = start;
  return () => {
    const now = Date.now();
    check(Number.isSafeInteger(sentAt) && sentAt >= 1e12 && sentAt < 1e13 &&
      Number.isSafeInteger(start) && Number.isSafeInteger(now) && now >= previous &&
      start - sentAt >= PROOF_GUARD_MS && (handoff || now - sentAt <= PROOF_AGE_MS) &&
      now - start < 6000 && Math.abs(now - start - (performance.now() - monotonic)) < 1000,
    handoff ? 'CrossEx 对冲交接须等待 120 秒，请检查时钟与响应时效' :
      'CrossEx 查无核对须在委托发出 120 秒至 24 小时内完成，请检查时钟与响应时效');
    previous = now;
    return now;
  };
}

type Row = Record<string, unknown>;
const absent = (v: unknown) => v == null || v === '';
const isMarketTif = (v: unknown) => absent(v) || v === 'IOC' || v === 'GTC';
// Existing command clients use the short refusal text. Task diagnostics
// may additionally identify the failing field, using only local names.
export class AccountDataError extends Error {
  readonly detail: string;
  constructor(message: string, detail = message) {
    super(message);
    this.detail = detail;
  }
}
function checkAccount(valid: unknown, detail: string, message = 'CrossEx 返回数据缺失或异常，无法确认结果'): asserts valid {
  if (!valid) throw new AccountDataError(message, detail);
}
function check(valid: unknown, message = 'CrossEx 返回数据缺失或异常，无法确认结果'): asserts valid {
  if (!valid) throw new AccountDataError(message);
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
export function optionalDecimal(value: unknown): string | undefined {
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
function contractInfo(row: Row, uid: string | undefined, allowed?: ReadonlySet<string>): { venue: Venue; symbol: string } | undefined {
  check(typeof row.symbol === 'string' && /^[A-Z]+_[A-Z]+_\S+_[A-Z0-9]+$/.test(row.symbol));
  if (row.user_id != null) check(!uid || id(row.user_id) === uid, 'CrossEx 账户与请求不一致');
  const parsed = parseSymbolInfo(row.symbol);
  if (!parsed) return undefined;
  const accepted = allowed ? (allowed.has('*') || allowed.has(parsed.symbol)) : isLegacySym(parsed.symbol);
  if (!accepted) return undefined;
  check(row.exchange_type == null || row.exchange_type === parsed.venue);
  check(row.business_type == null || row.business_type === 'FUTURE');
  return { venue: parsed.venue, symbol: parsed.symbol };
}
function koru(row: Row, uid: string | undefined): LegacyVenue | undefined {
  const found = contractInfo(row, uid);
  return found && isLegacyVenue(found.venue) ? found.venue : undefined;
}

export function parseAdlOrder(row: Row, uid: string): AdlOrder {
  const info = contractInfo(row, id(uid), new Set(['*']));
  check(info && row.user_id === uid && row.attribute === 'ADL' && row.position_side === 'NONE' &&
    (row.side === 'SELL' || row.side === 'BUY') && absent(row.error) && absent(row.label));
  const qty = amount(row.qty, 'positive'), filled = amount(row.executed_qty, 'positive');
  check((row.state === 'FILLED' && filled === qty) || (row.state === 'CANCELLED' && cmp(filled, qty) < 0));
  amount(row.executed_avg_price, 'positive');
  const created = timestamp(row.create_time), at = timestamp(row.update_time);
  check(created <= at);
  return { id: id(row.order_id), symbol: info.symbol, side: row.side, filled, created, at };
}

const EXECUTION_FIELDS = ['executed_amount', 'executed_avg_price', 'last_executed_qty',
  'last_executed_amount', 'last_executed_price', 'fee'];

export const NON_FATAL_REJECTION = '目标价位流动性不足，FOK/IOC 未成交';
export const LIGHTER_ORDER_LIMIT = 'TRADE_LIGHTER_ORDER_LIMIT_ERROR';
export const LIGHTER_ORDER_LIMIT_MESSAGE = 'Lighter 下单请求额度不足，请等待额度恢复后重新核对';
export const POST_ONLY_REJECTION = '触及盘口对侧，Post-Only 挂单未挂出';
const POST_ONLY_LABELS = new Set([
  'ORDER_POC_IMMEDIATE', 'POC_FILL', 'POST_ONLY_REJECT', 'ORDER_WOULD_TAKE',
  'TRADE_ORDER_POC_FAILED', 'TRADE_ORDER_POC_IMMEDIATE', 'TRADE_ORDER_POC_REJECT',
  'TRADE_ORDER_POC_CANCELLED', 'TRADE_POST_ONLY_REJECT',
]);
// Gate may wrap its POC label in plain text. Only the leading label is
// authoritative. Never search the diagnostic text for a retryable substring.
function gatePocReason(reason: unknown): unknown {
  if (typeof reason !== 'string' || reason.length > 4096) return reason;
  const wrapped = /^label:[ \t]*(ORDER_POC_IMMEDIATE),[ \t]*message:[ \t]*(\S.*)$/.exec(reason.trim());
  return wrapped && !/\blabel\s*:/i.test(wrapped[2]) ? wrapped[1] : reason;
}
const LIQUIDITY_LABELS = new Set([
  'TRADE_ORDER_FOK_FAILED', 'TRADE_ORDER_FOK_NOT_FILLED', 'FOK_NOT_FILLED', 'FOK_FAILED',
  'IOC_CANCELLED', 'TRADE_ORDER_IOC_CANCELLED', 'ORDER_FOK_NOT_FILLED', 'INSUFFICIENT_LIQUIDITY',
]);
const MARGIN_LABELS = new Set(['TRADE_INSUFFICIENT_AVAILABLE_ERROR', 'TRADE_INSUFFICIENT_AVAILABLE_MARGIN_ERROR']);
const NOTIONAL_LABELS = new Set(['TRADE_EXCEED_MAX_NOTIONAL', 'TRADE_POSITION_EXCEED_MAX_NOTIONAL_LIMIT']);
const RULE_LABELS = new Map([
  ['TRADE_ORDER_AMOUNT_MIN_ERROR', '委托金额低于合约下限'],
  ['TRADE_ORDER_QUANTITY_MIN_ERROR', '委托数量低于合约下限'],
  ['TRADE_ORDER_QUANTITY_MAX_ERROR', '委托数量超过合约上限'],
  ['TRADE_ORDER_LOT_SIZE_ERROR', '委托数量不符合合约数量步长'],
  ['TRADE_ORDER_TICK_SIZE_ERROR', '委托价格不符合最小变动单位'],
  ['TRADE_INVALID_ORDER_QTY', '委托数量无效'],
  ['TRADE_INVALID_LIMIT_PRICE', '委托限价无效'],
]);
// 诊断码允许前缀匹配。快速复查只认本次请求的精确回报，不从展示字段或持久记录推断。
const confirmedRuleIssues = new WeakMap<Order | OrderRejected, string>();
// 仅用于核对私有推送和原号查询的同一条核零回声，不能据此决定是否允许换腿。
const fokZeroKeys = new WeakMap<Order, string>();
export const fokZeroKey = (order: Order) => fokZeroKeys.get(order);
export function confirmedRuleIssue(reply: Order | OrderRejected) {
  return confirmedRuleIssues.get(reply);
}
function rememberRuleIssue(reply: Order | OrderRejected, reason: unknown) {
  if (typeof reason === 'string' && reason.length <= 4096 && reason.trimStart().startsWith('{')) {
    try { reason = JSON.parse(reason); } catch { return; }
  }
  if (isRecord(reason)) {
    if ((reason.message !== undefined && typeof reason.message !== 'string') ||
        Object.keys(reason).some(k => k !== 'label' && k !== 'message')) return;
    reason = reason.label;
  }
  const issue = typeof reason === 'string' && RULE_LABELS.get(reason);
  if (issue) confirmedRuleIssues.set(reply, issue);
}
const REDUCE_ONLY_LABELS = new Set([
  'TRADE_REDUCE_ONLY_POSITION_QTY_ERROR', 'TRADE_REDUCE_ONLY_SIDE_ERROR',
  'TRADE_REDUCE_ONLY_CANNOT_PLACE_IN_THIS_PRICE',
]);
const RISK_FORBIDDEN_LABELS = new Set([
  'TRADE_DELIST_OPEN_PROHIBITED_ERROR', 'TRADE_LEVERAGE_MARGIN_OPEN_ERROR',
  'TRADE_NOT_SUPPORT_SYMBOLS_ERROR',
]);
const PRICE_BAND_LABELS = new Set([
  'PERCENT_PRICE', 'PRICE_HIGHER_THAN_MULTIPLIER_UP', 'PRICE_LOWER_THAN_MULTIPLIER_DOWN',
  'MARKET_ORDER_REJECT', 'TRADE_PRICE_DEVIATION', 'TRADE_PRICE_LIMIT_ERROR',
  'TRADE_ORDER_PRICE_LIMIT_ERROR', 'TRADE_ORDER_PRICE_EXCEED_LIMIT',
]);

function extractPriceBandCode(reason: unknown): '-4016' | '-4024' | '-4131' | undefined {
  let raw = reason;
  if (typeof raw === 'string' && raw.length <= 4096 && raw.trimStart().startsWith('{')) {
    try { raw = JSON.parse(raw); } catch { /* keep original string */ }
  }
  const checkCode = (v: unknown): '-4016' | '-4024' | '-4131' | undefined => {
    const s = typeof v === 'number' || typeof v === 'string' ? String(v).trim() : '';
    return s === '-4016' || s === '-4024' || s === '-4131' ? s : undefined;
  };
  if (isRecord(raw)) {
    const direct = checkCode(raw.code);
    if (direct) return direct;
    const msg = typeof raw.msg === 'string' ? raw.msg : typeof raw.message === 'string' ? raw.message : undefined;
    if (msg) raw = msg;
    else return;
  }
  if (typeof raw !== 'string' || raw.length > 4096) return;
  const trimmed = raw.trim();
  const match = /^(?:code\s*:\s*)?(-4016|-4024|-4131)(?:[:,\s]|$)/i.exec(trimmed);
  return checkCode(match?.[1]);
}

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

function classifyLabel(label: string, tif: unknown): { message: string; fatal: boolean; code: string } | undefined {
  if (tif === 'RPI') {
    switch (label) {
      case 'TRADE_RPI_USER_NOT_SUPPORT': return { message: 'CrossEx 专户未获 RPI 做市权限，委托已拒绝，未切换模式', fatal: true, code: label };
      case 'TRADE_RPI_EXCHANGE_NOT_SUPPORT':
      case 'TRADE_RPI_SYMBOL_NOT_SUPPORT': return { message: 'CrossEx 当前场所或合约不支持 RPI，未切换模式', fatal: true, code: label };
      case 'TRADE_RPI_LIMIT_ORDER_REQUIRED': return { message: 'CrossEx 仅接受 RPI 限价委托，未切换模式', fatal: true, code: label };
    }
  }
  if (label === LIGHTER_ORDER_LIMIT) {
    return { message: LIGHTER_ORDER_LIMIT_MESSAGE, fatal: true, code: label };
  }
  if (isMakerTif(tif) && POST_ONLY_LABELS.has(label)) return { message: POST_ONLY_REJECTION, fatal: true, code: label };
  if (LIQUIDITY_LABELS.has(label)) return { message: NON_FATAL_REJECTION, fatal: false, code: label };
  if (DENIED.has(label)) return { message: 'CrossEx 鉴权或账户权限受限，委托已拒绝', fatal: true, code: label };
  if (MARGIN_LABELS.has(label)) return { message: '可用保证金不足，委托已拒绝', fatal: true, code: label };
  if (NOTIONAL_LABELS.has(label)) return { message: '超出合约名义额或风险档位上限，委托已拒绝', fatal: true, code: label };
  if (RULE_LABELS.has(label)) return { message: '委托价格或数量不符合合约规则，委托已拒绝', fatal: true, code: label };
  if (PRICE_BAND_LABELS.has(label)) return { message: '委托价超出交易所价格保护带（PERCENT_PRICE），委托已拒绝', fatal: true, code: label };
  if (REDUCE_ONLY_LABELS.has(label)) return { message: '只减平仓数量、方向或价格不符，委托已拒绝', fatal: true, code: label };
  if (label === 'RISK_CHECK_MARKET_FORBIDDEN') return { message: '当前合约或账户禁止市价委托，委托已拒绝', fatal: true, code: label };
  if (RISK_FORBIDDEN_LABELS.has(label)) return { message: '合约或账户风控禁止开仓，委托已拒绝', fatal: true, code: label };
  if (REFUSED.has(label)) return { message: 'CrossEx 拒绝委托，请核对合约限制、持仓和可用保证金', fatal: true, code: label };
}

function orderRefusal(reason: unknown, tif: unknown, allowPrefix = false): { message: string; fatal: boolean; code: string } | undefined {
  const label = extractReasonLabel(reason);
  if (label) {
    const direct = classifyLabel(label, tif);
    if (direct) return direct;
    if (allowPrefix) {
      const prefix = label.match(/^([A-Z][A-Z0-9_]{1,63})(?:[:\s])/)?.[1];
      const byPrefix = prefix ? classifyLabel(prefix, tif) : undefined;
      if (byPrefix) return byPrefix;
    }
  }
  if (!allowPrefix) return;
  const bandCode = extractPriceBandCode(reason);
  if (!bandCode) return;
  return {
    message: bandCode === '-4131'
      ? '盘口对手价超出交易所价格保护带（-4131），市价委托已拒绝'
      : `委托限价超出交易所价格保护带（${bandCode}），委托已拒绝`,
    fatal: true,
    code: bandCode,
  };
}

export function isFatalOrderRejection(rejection?: string): boolean {
  return Boolean(rejection && rejection !== NON_FATAL_REJECTION);
}

// A localized refusal or a permissive prefix match cannot grant another attempt.
function marketMiss(label: unknown, tif: unknown) {
  return typeof label === 'string' && (isMakerTif(tif) ? POST_ONLY_LABELS.has(label)
    : tif === 'FOK' && LIQUIDITY_LABELS.has(label) && !label.includes('IOC'));
}

function plainMiss(error: Row, tif: unknown, ws = false) {
  return marketMiss(error.label, tif) && (error.message === undefined || typeof error.message === 'string') &&
    Object.keys(error).every(k => k === 'label' || k === 'message' || (ws && k === 'code'));
}

function exactMissReason(reason: unknown, tif: unknown) {
  if (typeof reason === 'string' && reason.length <= 4096 && reason.trimStart().startsWith('{')) {
    try { reason = JSON.parse(reason); } catch { return false; }
  }
  return isRecord(reason) ? plainMiss(reason, tif) : marketMiss(reason, tif);
}

// Gate documents a JSON reason for CrossEx FAIL. REJECT and diagnostic strings
// come from the venue and cannot grant another order, even on a literal match.
function routerFailure(row: Row) {
  if (row.state !== 'FAIL' || !absent(row.label) || !absent(row.error) || !absent(row.transaction_id)) return false;
  let reason = row.reason;
  if (typeof reason === 'string') {
    if (reason.length > 4096 || !reason.trimStart().startsWith('{')) return false;
    // JSON.parse keeps the last duplicate key. Count the members outside
    // quoted strings as well, so an earlier conflicting label cannot be lost.
    const members = reason.replace(/"(?:[^"\\]|\\.)*"/g, '').split(':').length - 1;
    try { reason = JSON.parse(reason); } catch { return false; }
    if (!isRecord(reason) || Object.keys(reason).length !== members) return false;
  }
  return isRecord(reason) && reason.label === 'NOT_BEST_ACCOUNT_ROUTER' &&
    (reason.message === undefined || typeof reason.message === 'string') &&
    Object.keys(reason).every(k => k === 'label' || k === 'message');
}

// Only the original lookup below can add a report. A WS hint, a projected
// history item or the display-only rejectionCode cannot mint this proof.
const routerFailures = new WeakSet<Order>();
export const confirmedRouterFailure = (order: Order) => routerFailures.has(order);
// 仅本账户经原号校验的查单结果可与逐笔对时，撤单回执和私有推送不能提供此证明。
const partialCancels = new WeakMap<Order, string>();
export const confirmedPartialCancel = (order: Order, uid: string) => partialCancels.get(order) === uid;

// Preserve protocol vetoes from the actual response, including open_orders
// and delayed duplicates. Never persist exchange payloads or error text.
const cleanReports = new WeakSet<Order>();
// parseOrder deliberately omits FOK and unverified fields from the public view.
// Keep the original protocol verdict for cross-portfolio ownership checks.
const accountOrderChecks = new WeakMap<Order, boolean>();
export const accountOrderVerified = (order: Order) => accountOrderChecks.get(order) !== false;
export const cleanMakerReport = (order: Order) => cleanReports.has(order);
export const cleanReviewReport = (order: Order) => cleanMakerReport(order) ||
  ((order.tif ?? 'FOK') === 'FOK' && accountOrderChecks.get(order) === true);
export function cleanMakerFields(row: Row) {
  return absent(row.error) && absent(row.label) && absent(row.reason);
}

function checkExecutionFields(row: Row, filled: string | undefined) {
  const positive = filled !== undefined && filled !== '0';
  for (const key of EXECUTION_FIELDS) {
    if (absent(row[key])) continue;
    // 正成交的手续费沿用 parseOrder 的可选展示语义；其他回报的手续费也可能否决核零。
    if (positive && key === 'fee') continue;
    const value = amount(row[key], key === 'fee' ? 'any' : 'nonnegative');
    if (filled === '0') check(value === '0');
    if (positive && key === 'last_executed_qty') check(cmp(value, filled) <= 0);
  }
}

export function isKoruRepairIntent(intent?: Intent | null) {
  return intent?.tif === 'FOK' && (intent.text.startsWith('koru-h-') || !!koruBalanceKind(intent.text));
}

// 原号查单、早到候选和已核零的回声共用判据。仅回号和正成交沿用各自的核对，
// 不从缺少累计量的回执推断零成交，也不对有成交的可选展示字段套用核零规则。
export function koruZeroExecution(row: Row): 'zero' | 'conflict' | 'unknown' {
  return usable<'zero' | 'unknown'>(() => {
    const filled = absent(row.executed_qty) ? undefined : amount(row.executed_qty, 'nonnegative');
    // 先核验所有显式执行字段，再判断本行是否足以确认零成交。缺状态或累计量的回报也可能含反证。
    checkExecutionFields(row, filled ?? (row.state === 'OPEN' || row.state === 'NEW' ? '0' : undefined));
    if (row.state === 'REJECT' || row.state === 'FAIL') check(filled === '0');
    if (row.state === 'CANCELLED') check(filled !== undefined);
    if (row.state === 'FILLED' || row.state === 'PARTIALLY_FILLED') check(filled !== '0');
    return filled === '0' ? 'zero' : 'unknown';
  }) ?? 'conflict';
}

function parseOrder(row: Row, venue: Venue, sym?: string): Order {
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
    checkExecutionFields(row, filled);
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
  const reason = state === 'REJECT' && venue === 'GATE' && verifiedLimit && tif === 'POC'
    ? gatePocReason(row.reason) : row.reason;
  const refusal = failedOrder ? orderRefusal(reason, market ? undefined : tif, true) : undefined;
  const rejection = refusal?.message;
  const rejectionCode = failedOrder ? (refusal?.code ?? diagnosticLabel(extractReasonLabel(row.reason))) : undefined;
  const detail = failedOrder ? rejectionReason(row.reason, rejectionCode) : undefined;
  const resolvedSym = sym ?? (typeof row.symbol === 'string' ? row.symbol : undefined);
  const includeSym = resolvedSym && !isLegacySym(resolvedSym);
  const order: Order = {
    venue, side, text, id: id(row.order_id), qty, filled, average,
    price, reduceOnly: reduce_only === 'true',
    status: state, terminal: FINISHED.has(state), at: timestamp(row.update_time),
    ...(includeSym ? { symbol: resolvedSym } : {}),
    ...(market ? { orderType: 'MARKET' as const } : {}),
    ...(verifiedLimit ? { tif } : verifiedMarket ? { tif: 'IOC' as const } : {}),
    ...(rejection ? { rejection } : {}),
    ...(rejectionCode ? { rejectionCode } : {}),
    ...(detail ? { rejectionReason: detail } : {}),
    ...(executedAmount !== undefined ? { executedAmount } : {}),
    ...(fee !== undefined ? { fee } : {}),
    ...(feeCoin !== undefined ? { feeCoin } : {}),
  };
  if ((verifiedLimit || verifiedMarket) && !paramConflict(row, order, false) &&
      cleanMakerFields(row) && order.at <= Date.now() + 1000) cleanReports.add(order);
  accountOrderChecks.set(order, cleanReports.has(order) || (row.type === 'LIMIT' && common && tif === 'FOK' &&
    (absent(row.position_mode) || row.position_mode === 'SINGLE') && !paramConflict(row, order, false) &&
    cleanMakerFields(row) && order.at <= Date.now() + 1000));
  return order;
}

function parseTrade(row: Row, venue: Venue, sym?: string): Trade {
  const { side } = row;
  check(side === 'BUY' || side === 'SELL');
  const text = row.text === '' ? row.client_order_id ?? '' : row.text ?? row.client_order_id;
  if (text != null) check(typeof text === 'string' && /^[A-Za-z0-9_-]{0,128}$/.test(text) &&
    (row.client_order_id == null || row.client_order_id === '' || row.client_order_id === text));
  const fee = optionalDecimal(row.fee);
  const feeCoin = fee !== undefined ? optionalCoin(row.fee_coin) : undefined;
  const feeRate = optionalDecimal(row.fee_rate);
  const role = optionalRole(row.match_role);
  const resolvedSym = sym ?? (typeof row.symbol === 'string' ? row.symbol : undefined);
  const includeSym = resolvedSym && !isLegacySym(resolvedSym);
  return {
    id: id(row.transaction_id), venue, side, qty: amount(row.qty, 'positive'),
    ...(includeSym ? { symbol: resolvedSym } : {}),
    ...(text ? { text } : {}), ...(row.order_id == null ? {} : { orderId: id(row.order_id) }),
    price: amount(row.price, 'positive'), at: timestamp(row.create_time),
    ...(fee !== undefined ? { fee } : {}),
    ...(feeCoin !== undefined ? { feeCoin } : {}),
    ...(feeRate !== undefined ? { feeRate } : {}),
    ...(role !== undefined ? { role } : {}),
  };
}

function readRows<T extends Order | Trade>(rawRows: readonly Row[], uid: string | undefined,
  parse: (row: Row, venue: Venue, sym?: string) => T, allowed?: ReadonlySet<string>,
  keyOf: (row: T) => string = row => row.id): T[] {
  const records: T[] = [];
  const seen = new Set<string>();
  for (const row of rawRows) {
    const info = contractInfo(row, uid, allowed);
    if (!info) continue;
    const record = parse(row, info.venue, info.symbol);
    const key = keyOf(record);
    check(!seen.has(key));
    seen.add(key);
    records.push(record);
  }
  return records.sort((a, b) => b.at - a.at);
}

function readVenueRows<T extends Order | Trade>(rawRows: readonly Row[], uid: string | undefined,
  targetVenue: Venue, parse: (row: Row, venue: Venue, sym?: string) => T, targetSymbol?: string): { rows: T[]; foreignVenueCount: number; nonKoruCount: number } {
  const resolvedTarget = targetSymbol ?? (isLegacyVenue(targetVenue) ? legacyKoruSymbol(targetVenue) : undefined);
  const records: T[] = [];
  const seen = new Set<string>();
  let foreignVenueCount = 0;
  let nonKoruCount = 0;
  for (const row of rawRows) {
    const info = contractInfo(row, uid, resolvedTarget ? new Set([resolvedTarget]) : undefined);
    if (!info) {
      const anyInfo = parseSymbolInfo(row.symbol);
      const targetParsed = resolvedTarget ? parseSymbolInfo(resolvedTarget) : null;
      if (anyInfo && targetParsed && anyInfo.base === targetParsed.base && anyInfo.venue !== targetVenue) {
        foreignVenueCount++;
      } else {
        nonKoruCount++;
      }
      continue;
    }
    if (info.venue !== targetVenue || (resolvedTarget && info.symbol !== resolvedTarget)) {
      foreignVenueCount++;
      continue;
    }
    const record = parse(row, info.venue, info.symbol);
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
  parse: (row: Row, venue: Venue, sym?: string) => T, allowed?: ReadonlySet<string>): T[] {
  return readRows(rows(raw, max), uid, parse, allowed);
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
const completeOpenOrderLists = new WeakSet<readonly Order[]>();
const truncatedOpenOrders = new WeakSet<readonly unknown[]>();
const truncatedPositions = new WeakSet<readonly unknown[]>();
// 多个组合可各自创建客户端。跨客户端按开始读取的先后区分同毫秒快照，不进入公开视图。
let nextAccountRequest = 0;
export const completeOpenOrderList = (orders: readonly Order[]) => completeOpenOrderLists.has(orders);
const makerBases = new WeakMap<Account, {
  requestOrder?: number;
  auditMaker: boolean; singleUsdt: boolean; genericSingleUsdt: boolean; assetIssue?: AssetIssue; positions: PositionIds;
  /** 仅用于核对普通 Maker 已挂零成单的重复资产通知，不授予发单额度。 */
  queueAvailable?: string;
  assets: Map<string, AssetEvidence>;
  rawAvailable: string;
  equityLimit: string; maintenanceFloor: string;
  positionUpdates: Partial<Record<LegacyVenue, number>>;
  positionsBySymbol: Record<string, [string, string]>;
}>();
// Private source rows are keyed by the exact account object and never enter the public view.
const positionRows = new WeakMap<Account, unknown[]>();
export function truncatedPositionList(account: Account) {
  const raw = positionRows.get(account);
  return !!raw && truncatedPositions.has(raw);
}
export function completeAccountLists(account: Account) {
  return positionRows.has(account) && !truncatedPositionList(account) && completeOpenOrderList(account.openOrders);
}
const adlTerminalSnapshots = new WeakMap<TerminalOpenOrdersError, AdlSnapshot>();
export const adlTerminalSnapshot = (error: TerminalOpenOrdersError) => adlTerminalSnapshots.get(error);
export function projectedTerminalError(error: TerminalOpenOrdersError, account: Account) {
  const projected = new TerminalOpenOrdersError(error.uid, account.openOrders, account);
  const adl = adlTerminalSnapshots.get(error);
  if (adl) adlTerminalSnapshots.set(projected, { account, positions: adl.positions });
  return projected;
}
export function adlPositions(account: Account, uid: string | undefined, tracked: readonly string[], allowStaleOpen = false) {
  const raw = positionRows.get(account);
  check(raw && !truncatedPositions.has(raw) && completeOpenOrderList(account.openOrders) && (allowStaleOpen || !account.openOrders.length));
  const positions: AdlSnapshot['positions'] = {};
  for (const row of rows(raw, 9999)) {
    const info = contractInfo(row, id(uid), new Set(['*']));
    if (amount(row.position_qty) === '0' && (!info || !tracked.includes(info.symbol))) continue;
    check(info && row.user_id === uid && row.position_side === 'NONE' && cleanMakerFields(row) &&
      (absent(row.margin_mode) || row.margin_mode === 'CROSS') &&
      (absent(row.isolated_margin) || amount(row.isolated_margin) === '0') &&
      account.positionsBySymbol?.[info.symbol] === new AssetDecimal(amount(row.position_qty))
        .minus(account.peerPositionsBySymbol?.[info.symbol] ?? 0).toFixed() && !positions[info.symbol]);
    const updated = timestamp(row.update_time), created = timestamp(row.create_time);
    check(updated >= created);
    const identity = createHash('sha256').update(JSON.stringify([info.symbol, id(row.position_id), created])).digest('hex');
    positions[info.symbol] = { identity, updated };
  }
  return positions;
}

export const makerBase = (account: Account) => makerBases.get(account);
export const verifiedAssets = (account: Account) => {
  const meta = makerBase(account);
  return !!meta && !meta.assetIssue;
};

export function tightenAccountAvailable(account: Account, available: string): Account {
  if (cmp(available, account.available) >= 0) return account;
  const next = { ...account, available };
  const meta = makerBases.get(account);
  if (meta) makerBases.set(next, meta);
  const rows = positionRows.get(account);
  if (rows) positionRows.set(next, rows);
  if (completeOpenOrderLists.has(account.openOrders)) completeOpenOrderLists.add(next.openOrders);
  return next;
}

// Restoring a projected view never upgrades incomplete source evidence.
// The raw position rows remain private, including their original identity and timestamps.
export function projectAccountEvidence(source: Account, target: Account) {
  const rows = positionRows.get(source);
  if (rows) {
    checkAccount(!truncatedPositions.has(rows) && completeOpenOrderList(source.openOrders),
      'CrossEx 挂单或持仓列表不完整，无法核实组合归属');
    positionRows.set(target, rows);
  }
  if (completeOpenOrderList(source.openOrders)) completeOpenOrderLists.add(target.openOrders);
  const watch = capturedLists.get(source.openOrders);
  if (watch) capturedLists.set(target.openOrders, watch);
  const meta = makerBase(source);
  if (!meta) return;
  const positions = { ...meta.positions }, positionUpdates = { ...meta.positionUpdates };
  const positionsBySymbol = { ...meta.positionsBySymbol };
  for (const key of Object.keys(target.peerPositionsBySymbol ?? {})) {
    if (target.positionsBySymbol?.[key] !== '0') continue;
    delete positionsBySymbol[key];
    const venue = LEGACY_VENUES.find(v => symbol(v) === key);
    if (venue) {
      delete positions[venue];
      delete positionUpdates[venue];
    }
  }
  makerBases.set(target, { ...meta, positions, positionUpdates, positionsBySymbol });
  setPositionVersion(target, positions, positionsBySymbol);
}

// Only the internal client consumes these per-read callbacks. In particular a
// partial GET is checked in its original error path, never promoted to Account.
type AccountOptions = NonNullable<Parameters<CrossExClient['account']>[2]>;
interface PortfolioRead {
  orders(orders: Order[], uid: string): Order[];
  positions(observed: PositionFields, uid: string): Pick<Account, 'positions' | 'positionsBySymbol' | 'peerPositionsBySymbol'>;
}
const portfolioReads = new WeakMap<AccountOptions, PortfolioRead>();
export function portfolioReadOptions(options: AccountOptions | undefined, projection: PortfolioRead) {
  const opts = { ...options };
  portfolioReads.set(opts, projection);
  return opts;
}

function parseBalance(account: Row, uid?: string) {
  const user = usable(() => id(account.user_id));
  checkAccount(user, 'CrossEx accounts.user_id 缺失或格式无效');
  check(!uid || user === uid, 'CrossEx 账户发生变化，请人工核对');
  // The API marks both mode fields optional. Either confirms cross-exchange, neither may contradict it.
  check(account.position_mode === 'SINGLE' &&
    (account.account_mode === 'CROSS_EXCHANGE' || account.exchange_type === 'CROSSEX') &&
    (absent(account.account_mode) || account.account_mode === 'CROSS_EXCHANGE') &&
    (absent(account.exchange_type) || account.exchange_type === 'CROSSEX'),
    '请先在 CrossEx 确认跨所全仓和单向持仓模式');
  function read(key: 'initial_margin' | 'maintenance_margin' | 'initial_margin_rate' | 'maintenance_margin_rate' |
    'margin_balance' | 'available_margin', sign: 'any' | 'nonnegative' = 'any') {
    const value = usable(() => amount(account[key], sign));
    checkAccount(value !== undefined, 'CrossEx accounts.' + key + (account[key] == null ? ' 缺失' : ' 金额无效'),
      'CrossEx 返回的金额、价格或数量无效');
    return value;
  }
  const initial = read('initial_margin', 'nonnegative');
  const maintenance = read('maintenance_margin', 'nonnegative');
  const imRate = read('initial_margin_rate');
  const mmRate = read('maintenance_margin_rate');
  const openBlocked = maintenance !== '0' && cmp(mmRate, '1') <= 0 ? '维持保证金率不高于 100%，禁止开仓'
    : initial !== '0' && cmp(imRate, '1') < 0 ? '初始保证金率低于 100%，禁止开仓' : null;
  return { user, initial, maintenance, imRate, mmRate, openBlocked, equity: read('margin_balance'), available: read('available_margin') };
}

function parseAccount(at: number, uid: string | undefined, account: unknown, positions: unknown,
  open: unknown, leverage: unknown, trackedSet?: ReadonlySet<string>, requiredLevs?: ReadonlySet<string>,
  auditMaker = false, skipLeverage = false, allowTerminalRisk = false, portfolio = false, collectLimits = false): Account {
  checkAccount(isRecord(account), 'CrossEx accounts 响应格式无效');
  checkAccount(isRecord(leverage), 'CrossEx positions/leverage 响应格式无效');
  const { user, initial, maintenance, imRate, mmRate, openBlocked, equity, available } = parseBalance(account, uid);
  const leverageBySymbol: Record<string, string> = {};
  for (const [sym, val] of Object.entries(leverage)) {
    if (!parseSymbolInfo(sym)) continue;
    try { leverageBySymbol[sym] = amount(val, 'positive'); } catch { /* ignore unreadable unrelated symbol */ }
  }
  const readLegacyLev = (v: LegacyVenue) => {
    const sym = symbol(v);
    if (Object.hasOwn(leverage, sym) && !absent(leverage[sym])) return amount(leverage[sym], 'positive');
    if (skipLeverage) return '';
    if (!requiredLevs || requiredLevs.has(sym)) return amount(leverage[sym], 'positive');
    return '';
  };
  const effectiveAllowed = trackedSet ?? new Set(legacySymbols);
  const result: Account = {
    at, uid: user, equity, initialMargin: initial,
    maintenanceMargin: maintenance, initialMarginRate: imRate, maintenanceMarginRate: mmRate,
    available, openBlocked,
    leverage: {
      GATE: readLegacyLev('GATE'),
      BINANCE: readLegacyLev('BINANCE'),
      OKX: readLegacyLev('OKX'),
    },
    leverageBySymbol,
    positions: { GATE: '0', BINANCE: '0', OKX: '0' },
    positionsBySymbol: {
      [symbol('GATE')]: '0',
      [symbol('BINANCE')]: '0',
      [symbol('OKX')]: '0',
    },
    risks: {},
    risksBySymbol: {},
    // No page/limit parameters. Refuse a saturated list before filtering.
    openOrders: readList(open, user, 999, parseOrder, effectiveAllowed),
  };
  if (Array.isArray(open) && !truncatedOpenOrders.has(open) && open.length === result.openOrders.length) {
    completeOpenOrderLists.add(result.openOrders);
  }
  if (portfolio) checkAccount(completeOpenOrderList(result.openOrders) && Array.isArray(positions) && !truncatedPositions.has(positions),
    'CrossEx 挂单或持仓列表不完整，无法核实组合归属');
  const terminal = result.openOrders.find(order => order.terminal);
  // A split maker must retain vetoes even alongside a stale terminal.
  // Other paths only keep a snapshot for a lone zero-fill cancellation,
  // with uniqueness checked before readList filters unrelated contracts.
  if (terminal && !auditMaker && !allowTerminalRisk && (!Array.isArray(open) || open.length !== 1 || terminal.venue !== 'GATE' || terminal.tif !== 'POC' ||
      terminal.side !== 'BUY' || terminal.reduceOnly || terminal.status !== 'CANCELLED' || terminal.filled !== '0')) {
    throw new TerminalOpenOrdersError(user, result.openOrders);
  }
  const { identities, positionUpdates, identitiesBySymbol } =
    parsePositions(result, positions, user, effectiveAllowed, leverageBySymbol, auditMaker, portfolio);
  return completeAccount(result, account, user, initial, maintenance, terminal, identities, positionUpdates, identitiesBySymbol, auditMaker, collectLimits);
}

type PositionFields = Pick<Account, 'positions' | 'positionsBySymbol' | 'leverage' | 'risks' | 'risksBySymbol' |
  'positionMaxLeverage' | 'positionMaxLeverageBySymbol' | 'positionDetails' | 'positionDetailsBySymbol'>;

function keepPositionVetoes(error: unknown, at: number, uid: string | undefined, balance: unknown, positions: unknown) {
  if (!(error instanceof Error) || !uid || !isRecord(balance) || balance.user_id !== uid || !Array.isArray(positions)) return;
  const facts: PositionVeto[] = [], allowed = new Set(legacySymbols);
  for (const row of positions) {
    if (!isRecord(row) || row.user_id !== uid || !cleanMakerFields(row)) continue;
    const venue = usable(() => koru(row, uid));
    if (!venue) continue;
    const observed: PositionFields = {
      positions: { GATE: '0', BINANCE: '0', OKX: '0' }, positionsBySymbol: {},
      leverage: { GATE: '', BINANCE: '', OKX: '' }, risks: {}, risksBySymbol: {},
    };
    const parsed = usable(() => parsePositions(observed, [row], uid, allowed, {}));
    if (!parsed || observed.positions[venue] === '0') continue;
    const [ref, created] = parsed.identities[venue] ?? ['', ''];
    facts.push({ at, uid, symbol: symbol(venue), identity: [
      usable(() => id(ref)) ?? '',
      /^[1-9]\d{12}$/.test(created) && Number(created) <= at + 1000 ? created : '',
    ] });
  }
  if (facts.length) rejectedPositions.set(error, facts);
}

const positionAmounts = {
  notional: ['position_value', 'notional'],
  pnl: ['upnl', 'unrealized_pnl', 'unrealised_pnl', 'pnl'],
  initial: ['initial_margin', 'position_initial_margin', 'im'],
  maintenance: ['maintenance_margin', 'position_maintenance_margin', 'mm'],
};
const flatAmounts = ['isolated_margin', ...Object.values(positionAmounts).flat()];
function parsePositions(result: PositionFields, positions: unknown, user: string, effectiveAllowed: ReadonlySet<string>,
  leverageBySymbol: Record<string, string>, auditMaker = false, portfolio = false) {
  const seenSyms = new Set<string>();
  const identities: Partial<Record<LegacyVenue, [string, string]>> = {};
  const positionUpdates: Partial<Record<LegacyVenue, number>> = {};
  const identitiesBySymbol: Record<string, [string, string]> = {};
  for (const row of rows(positions, 9999)) {
    const info = contractInfo(row, user, effectiveAllowed);
    if (portfolio && !info) checkAccount(amount(row.position_qty) === '0', '发现未识别的外部仓位，无法核实组合归属');
    if (auditMaker) {
      const outside = !info || (info.symbol !== symbol('GATE') && info.symbol !== symbol('BINANCE'));
      const flat = usable(() => amount(row.position_qty)) === '0';
      checkAccount(!outside || flat || (portfolio && info), '发现非本任务合约或无法核实的外部仓位，positions.position_qty 非零或无效');
      if (flat) {
        const field = flatAmounts.find(key => !absent(row[key]) && usable(() => amount(row[key])) !== '0');
        if (field) throw new AccountDataError('CrossEx 返回数据缺失或异常，无法确认结果',
          (outside ? '无法核实的外部仓位' : '任务合约零仓') + '，positions.' + field + ' 非零或无效');
      }
    }
    if (!info) continue;
    const { venue, symbol: sym } = info;
    const isLegacy = isLegacySym(sym) && isLegacyVenue(venue);
    check(!seenSyms.has(sym), '同一 CrossEx 合约返回多条持仓');
    seenSyms.add(sym);
    if (isLegacy) {
      check((absent(row.margin_mode) || row.margin_mode === 'CROSS') &&
        (absent(row.isolated_margin) || amount(row.isolated_margin) === '0'), 'CrossEx 持仓并非全仓');
    } else {
      check(absent(row.margin_mode) || row.margin_mode === 'CROSS' || row.margin_mode === 'ISOLATED', 'CrossEx 持仓保证金模式无效');
    }
    const symLev = leverageBySymbol[sym];
    if (symLev !== undefined) {
      check(absent(row.leverage) || amount(row.leverage) === symLev, '持仓与实时杠杆不一致，请重新核对');
    } else if (!absent(row.leverage)) {
      const parsedRowLev = amount(row.leverage, 'positive');
      leverageBySymbol[sym] = parsedRowLev;
      if (isLegacy && result.leverage[venue] === '') result.leverage[venue] = parsedRowLev;
    }
    const qty = amount(row.position_qty);
    if (qty === '0' && !absent(row.position_value)) check(amount(row.position_value) === '0');
    const side = row.position_side;
    check(side === 'NONE' || side === 'SHORT' || (side === 'LONG' && !qty.startsWith('-')));
    const signedQty = side === 'SHORT' && !qty.startsWith('-') && qty !== '0' ? `-${qty}` : qty;
    result.positionsBySymbol![sym] = signedQty;
    if (isLegacy) result.positions[venue] = signedQty;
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
      const notional = first(optionalAbsDecimal, ...positionAmounts.notional);
      const unrealizedPnl = first(optionalDecimal, ...positionAmounts.pnl);
      const unrealizedPnlRate = first(optionalDecimal, 'upnl_rate', 'roe', 'unrealized_pnl_rate');
      const initialMargin = first(optionalNonNegDecimal, ...positionAmounts.initial);
      const maintenanceMargin = first(optionalNonNegDecimal, ...positionAmounts.maintenance);
      const liqPrice = first(optionalPositiveDecimal, 'liq_price', 'force_close_price', 'liquidation_price');
      const detail: PositionDetail = {
        qty: signedQty,
        ...(first(optionalDecimal, 'funding_fee') !== undefined ? { fundingFee: first(optionalDecimal, 'funding_fee') } : {}),
        ...(first(optionalDecimal, 'fee') !== undefined ? { tradingFee: first(optionalDecimal, 'fee') } : {}),
        ...(entryPrice !== undefined ? { entryPrice } : {}),
        ...(markPrice !== undefined ? { markPrice } : {}),
        ...(notional !== undefined ? { notional } : {}),
        ...(unrealizedPnl !== undefined ? { unrealizedPnl } : {}),
        ...(unrealizedPnlRate !== undefined ? { unrealizedPnlRate } : {}),
        ...(initialMargin !== undefined ? { initialMargin } : {}),
        ...(maintenanceMargin !== undefined ? { maintenanceMargin } : {}),
        ...(liqPrice !== undefined ? { liqPrice } : {}),
      };
      result.positionDetailsBySymbol ??= {};
      result.positionDetailsBySymbol[sym] = detail;
      if (isLegacy) {
        result.positionDetails ??= {};
        result.positionDetails[venue] = detail;
      }
      const ref = typeof row.position_id === 'string' ? row.position_id : '';
      const created = typeof row.create_time === 'string' ? row.create_time : '';
      if (ref || created) {
        identitiesBySymbol[sym] = [ref, created];
        if (isLegacy) {
          identities[venue] = [ref, created];
          const update = usable(() => timestamp(row.update_time));
          if (update) positionUpdates[venue] = update;
        }
      }
      if (!absent(row.max_leverage)) {
        result.positionMaxLeverageBySymbol ??= {};
        let maxLev: string | null;
        try { maxLev = amount(row.max_leverage, 'positive'); }
        catch { maxLev = null; }
        result.positionMaxLeverageBySymbol[sym] = maxLev;
        if (isLegacy) {
          result.positionMaxLeverage ??= {};
          result.positionMaxLeverage[venue] = maxLev;
        }
      }
    }
    if (row.risk_limits !== undefined) {
      const [limit] = rows(row.risk_limits, 1);
      if (limit) {
        check(limit.symbol === row.symbol);
        let parsedTiers;
        try { parsedTiers = parseTiers(limit.tiers); }
        catch { throw new AccountDataError('CrossEx 持仓专属风险档位无效'); }
        result.risksBySymbol![sym] = parsedTiers;
        if (isLegacy) result.risks[venue] = parsedTiers;
      }
    }
  }
  return { identities, positionUpdates, identitiesBySymbol };
}

// The private asset channel is subscribed to !all. Keep the list of labels
// safe to persist independent from which rows can prove zero exposure.
const assetLabels = new Set([
  'USDT', 'USD', 'USDC', 'USDG', 'USDE', 'USD1', 'USDD', 'USDS', 'FDUSD', 'TUSD', 'BUSD', 'DAI', 'PYUSD', 'EUR', 'EURC', 'HKD', 'JPY', 'KRW',
  'BTC', 'ETH', 'GT', 'BNB', 'SOL', 'XRP', 'DOGE', 'ADA', 'TRX', 'DOT', 'AVAX', 'LTC', 'BCH', 'LINK', 'TON', 'SUI',
  'XLM', 'ETC', 'SHIB', 'PEPE', 'HYPE', 'POL', 'NEAR', 'APT', 'ARB', 'OP', 'UNI', 'AAVE', 'WBTC', 'WETH', 'PAXG', 'XAUT',
]);
export function assetLabel(coin: unknown) {
  return typeof coin === 'string' && assetLabels.has(coin) ? coin : '未识别币种';
}
const emptyFields = ['balance', 'upnl', 'equity', 'available_balance', 'borrowing_initial_margin', 'borrowing_maintenance_margin'];
const settlementFields = ['futures_initial_margin', 'futures_maintenance_margin', 'liability'];
const extraAmounts = ['interest', 'frozen', 'locked', 'debt', 'borrowed', 'initial_margin', 'maintenance_margin'];
const auxiliaryKeys = new Set(['user_id', 'coin', 'exchange_type', 'price', 'error', 'label', 'reason', 'create_time', 'update_time',
  ...emptyFields, ...settlementFields, ...extraAmounts]);

const assetVenues = new Set<string>(['CROSSEX', ...ALL_VENUES]);
const knownVenue = (v: unknown): v is string => typeof v === 'string' && assetVenues.has(v);

// The zero-only test is for fast single-currency dispatch. It does not decide
// whether a cross-margin account may trade after a complete REST check.
export function inspectAuxiliary(row: Row, user: string): AssetIssue | undefined {
  const missing: string[] = [], conflicts: string[] = [];
  const coin = row.coin;
  if (typeof coin !== 'string' || !/^[A-Z][A-Z0-9]{0,19}$/.test(coin) || coin === 'USDT') conflicts.push('coin 格式无效');
  if (!cleanMakerFields(row)) conflicts.push('资产行带错误或拒绝标记');
  if (Object.keys(row).some(k => !auxiliaryKeys.has(k))) conflicts.push('含未识别字段');
  for (const [field, expected] of [['user_id', user], ['exchange_type', 'CROSSEX']]) {
    if (row[field] == null) missing.push(field);
    else if (field === 'exchange_type' ? !knownVenue(row[field]) : row[field] !== expected) conflicts.push(field + ' 与专户不符');
  }
  if (row.price != null && usable(() => amount(row.price, 'nonnegative')) === undefined) conflicts.push('price 格式无效');
  // Gate only populates futures margins and liability for USD, USDC and
  // USDT. Even for another coin, reject contrary evidence if supplied.
  const settlement = coin === 'USD' || coin === 'USDC';
  for (const field of [...emptyFields, ...settlementFields, ...extraAmounts]) {
    if (!Object.hasOwn(row, field) && (extraAmounts.includes(field) || (!settlement && settlementFields.includes(field)))) continue;
    if (row[field] == null) { missing.push(field); continue; }
    const value = usable(() => amount(row[field]));
    if (value === undefined) conflicts.push(field + ' 格式无效');
    else if (value !== '0') conflicts.push(field + ' 非零');
  }
  return rowIssue(conflicts, missing);
}

function rowIssue(conflicts: string[], missing: string[]): AssetIssue | undefined {
  if (!conflicts.length && !missing.length) return;
  const details = missing.length ? [...conflicts, missing.join('、') + ' 缺失'] : conflicts;
  return { reason: details.join('，'), retryable: !conflicts.length };
}

export type AssetEvidence = {
  key: string; label: string; balance?: string; available?: string; debt?: string; equity?: string;
  price?: string; lowPrice?: string; initial: string; maintenance: string;
};

// No other leg can generate futures PnL. In that case a missing upnl
// cannot reconcile two different cash, equity and debt amounts. This
// bound never supplies a missing exchange field to the admission check.
function canHaveTaskPnl(row: Row) {
  return (row.coin == null || row.coin === 'USDT') &&
    (row.exchange_type == null || ['CROSSEX', 'GATE', 'BINANCE'].some(v => row.exchange_type === v));
}
function poolNet(row: Row, cash: Decimal | undefined, upnl: Decimal | undefined) {
  if (!cash || !canHaveTaskPnl(row)) return cash;
  return upnl && cash.plus(upnl);
}

// The account is CROSSEX. Its assets are grouped by (exchange_type, coin).
// The same coin on different exchanges does not imply a duplicate or a transfer.
export function assetEvidence(row: Row): AssetEvidence {
  const venue = knownVenue(row.exchange_type) ? row.exchange_type : '';
  const coin = typeof row.coin === 'string' && /^[A-Z][A-Z0-9]{0,19}$/.test(row.coin) ? row.coin : '';
  const cost = (kind: 'initial' | 'maintenance') => {
    const value = (source: string) => usable(() => amount(row[source + '_' + kind + '_margin'], 'nonnegative'));
    return new AssetDecimal(value('futures') ?? 0).plus(value('borrowing') ?? 0).toFixed();
  };
  const price = usable(() => amount(row.price, 'positive'));
  const balance = usable(() => amount(row.balance)), equity = usable(() => amount(row.equity));
  const upnl = usable(() => amount(row.upnl)), available = usable(() => amount(row.available_balance));
  const cash = balance ?? available;
  const debt = usable(() => amount(row.liability, 'nonnegative'));
  const derived = poolNet(row, cash === undefined ? undefined : new AssetDecimal(cash), upnl === undefined ? undefined : new AssetDecimal(upnl));
  // Derived bounds only tighten push and REST evidence. inspectPoolRow still requires
  // independent exchange fields before the REST row can authorize spending.
  return {
    key: venue + '/' + coin, label: venue + ' ' + assetLabel(coin),
    balance: balance ?? (equity && upnl ? new AssetDecimal(equity).minus(upnl).toFixed() : undefined),
    available, debt, price, lowPrice: price,
    equity: equity ?? derived?.toFixed() ?? (debt && debt !== '0' ? new AssetDecimal(debt).neg().toFixed() : undefined),
    initial: cost('initial'), maintenance: cost('maintenance'),
  };
}

const nonzero = (value: unknown) => value != null && usable(() => amount(value)) !== '0';
export function pooledRow(row: Row) {
  if (row.coin === 'USDT') return (knownVenue(row.exchange_type) && row.exchange_type !== 'CROSSEX') ||
    ['liability', 'borrowing_initial_margin', 'borrowing_maintenance_margin'].some(k => nonzero(row[k]));
  return [...emptyFields, ...settlementFields].some(k => nonzero(row[k]));
}

export function inspectPoolRow(row: Row, user: string): AssetIssue | undefined {
  const missing: string[] = [], conflicts: string[] = [];
  const coin = row.coin;
  const settlement = coin === 'USD' || coin === 'USDC' || coin === 'USDT';
  if (typeof coin !== 'string' || !/^[A-Z][A-Z0-9]{0,19}$/.test(coin)) conflicts.push('coin 格式无效');
  if (!cleanMakerFields(row)) conflicts.push('资产行带错误或拒绝标记');
  if (Object.keys(row).some(k => !auxiliaryKeys.has(k))) conflicts.push('含未识别字段');
  if (row.user_id == null) missing.push('user_id');
  else if (row.user_id !== user) conflicts.push('user_id 与专户不符');
  if (row.exchange_type == null) missing.push('exchange_type');
  else if (!knownVenue(row.exchange_type)) conflicts.push('exchange_type 无法识别');
  function read(field: string, sign: 'any' | 'positive' | 'nonnegative' = 'any', optional = false) {
    if (row[field] == null) {
      if (!optional || Object.hasOwn(row, field)) missing.push(field);
      return;
    }
    const value = usable(() => amount(row[field], sign));
    if (value === undefined) { conflicts.push(field + ' 格式无效'); return; }
    return new AssetDecimal(value);
  }
  const px = read('price', 'positive');
  if (coin === 'USDT' && px && !px.eq(1)) conflicts.push('price 不等于 1');
  const principal = coin === 'USDT' && row.exchange_type === 'CROSSEX' && !pooledRow(row);
  const balance = read('balance', 'any', principal), upnl = read('upnl', 'any', principal);
  const equity = read('equity'), available = read('available_balance');
  if (typeof coin === 'string' && !assetLabels.has(coin) && equity && !equity.isZero()) conflicts.push('coin 无法核实非零权益币种');
  const borrow = read('borrowing_initial_margin', 'nonnegative'), upkeep = read('borrowing_maintenance_margin', 'nonnegative');
  const debt = read('liability', 'nonnegative', !settlement);
  const initial = read('futures_initial_margin', 'nonnegative', !settlement);
  const maintenance = read('futures_maintenance_margin', 'nonnegative', !settlement);
  for (const field of extraAmounts) {
    const value = read(field, 'any', true);
    if (value && !value.isZero()) conflicts.push(field + ' 非零');
  }
  // For cross-margin settlement coins the equity identity is local to
  // this row. Never compare it to discounted account-wide margin_balance.
  const cash = balance ?? available;
  const derived = poolNet(row, cash, upnl);
  // An unvalued non-settlement holding can have zero equity. A debt
  // cannot disappear that way, even when the borrowing margins are paid.
  if (equity && derived && (settlement || !equity.isZero() || derived.lt(0)) && !derived.eq(equity)) {
    conflicts.push((balance ? 'balance' : 'available_balance') + (canHaveTaskPnl(row) ? ' 与 upnl 合计' : '') + '和 equity 不符');
  }
  if (balance && available && !balance.eq(available)) conflicts.push('available_balance 与无现货冻结的全仓余额不符');
  // The only allowed open positions and outstanding order settle in USDT.
  if (!canHaveTaskPnl(row) && (initial?.gt(0) || maintenance?.gt(0) || (upnl && !upnl.isZero()))) conflicts.push('存在非本任务的合约保证金或未实现盈亏');
  if (initial && maintenance && maintenance.gt(initial)) conflicts.push('futures_maintenance_margin 超过 futures_initial_margin');
  const net = derived ?? equity;
  if ((balance?.lt(0) || available?.lt(0) || net?.lt(0)) && !debt?.gt(0) && !settlement) {
    conflicts.push('liability 无法覆盖负余额或负权益');
  }
  if (debt && net && !debt.eq(AssetDecimal.max(0, net.neg()))) {
    conflicts.push('liability 与 available_balance、upnl 不符');
  }
  if ((debt?.gt(0) || net?.lt(0)) && (borrow?.isZero() || upkeep?.isZero())) conflicts.push('liability 非零但缺少借款保证金');
  if (debt?.isZero() && (borrow?.gt(0) || upkeep?.gt(0))) conflicts.push('borrowing_initial_margin 或 borrowing_maintenance_margin 与 liability 不符');
  if (conflicts.length && coin !== 'USDT') {
    const detail = [...emptyFields, ...settlementFields].filter(k => nonzero(row[k]) && usable(() => amount(row[k])) !== undefined);
    if (detail.length) conflicts.unshift(...detail.map(k => k + ' 非零'));
  }
  return rowIssue(conflicts, missing);
}

function inspectAccountAssets(account: Row, user: string, equity: string, initial: string, maintenance: string,
  budget?: { available?: string }) {
  const rows = new Map<string, AssetEvidence>();
  const assets = account.assets;
  const anyPooled = Array.isArray(assets) && assets.length <= 128 && assets.some(a => isRecord(a) && pooledRow(a));
  const pooled = !!budget && anyPooled;
  let equityLimit = equity, maintenanceFloor = maintenance;
  const seen = new Set<string>(), conflicts: string[] = [], missing: string[] = [];
  let genericSingleUsdt = false;
  let primaryRow: Row | undefined;
  function result() {
    // Cap diagnostics only after inspecting every row, prioritising vetoes.
    const errors = [...conflicts, ...missing];
    const rest = errors.length > 6 ? '，另有 ' + (errors.length - 6) + ' 项异常' : '';
    const reason = (pooled ? '跨所保证金' : '单一 USDT') + ' 核验失败，accounts.assets ' + errors.slice(0, 6).join('，') + rest;
    const assetIssue = errors.length ? { reason, retryable: !conflicts.length } : undefined;
    return { singleUsdt: !pooled && !assetIssue, genericSingleUsdt, assetIssue, assets: rows, equityLimit, maintenanceFloor };
  }

  // A complete read, an order-list risk snapshot and the surviving leg of
  // a failed parallel GET must all honour the same account-wide ceiling.
  const tighten = budget && ((value: string) => {
    if (budget.available !== undefined && cmp(value, budget.available) < 0) budget.available = value;
  });
  if (tighten) {
    const free = new AssetDecimal(equity).minus(initial);
    if (free.lte(0)) conflicts.push('accounts.margin_balance 不高于 initial_margin');
    if (cmp(equity, maintenance) <= 0) conflicts.push('accounts.margin_balance 不高于 maintenance_margin');
    tighten(conflicts.length ? '0' : free.toFixed());
  }
  if (!cleanMakerFields(account)) conflicts.push('所属账户带错误或拒绝标记');
  if (!Array.isArray(assets)) {
    if (assets == null) missing.push('列表缺失');
    else conflicts.push('列表格式无效');
    return result();
  }
  if (!assets.length || assets.length > 128) {
    if (!assets.length) missing.push('列表为空，缺少资产行');
    else conflicts.push('资产列表超过核验上限');
    return result();
  }
  let gross = new AssetDecimal(0), required = new AssetDecimal(0), upkeep = new AssetDecimal(0);
  let valued = true;
  for (const [index, asset] of assets.entries()) {
    const row = '第' + (index + 1) + '行 ';
    if (!isRecord(asset)) { conflicts.push(row + '资产行格式无效'); continue; }
    const coin = asset.coin;
    const evidence = assetEvidence(asset);
    const label = row + assetLabel(coin) + ' ';
    if (typeof coin === 'string') {
      if (rows.has(evidence.key)) conflicts.push(label + '存在多条同场所同币种记录');
      rows.set(evidence.key, evidence);
      seen.add(coin);
    }
    const primary = coin === 'USDT' || (coin == null && assets.length === 1);
    if (primary) primaryRow = asset;
    const inactive = !primary && !pooledRow(asset);
    const issue = pooled && !inactive ? inspectPoolRow(asset, user) :
      primary ? inspectPrimary(asset, user, equity, initial, maintenance, tighten) : inspectAuxiliary(asset, user);
    if (issue) (issue.retryable ? missing : conflicts).push(label + issue.reason);
    if (pooled && !inactive) {
      // The server includes haircuts in margin_balance. Undiscounted
      // values can only lower that ceiling, never create credit.
      const { price, equity: net } = evidence;
      if (!price || net === undefined) valued = false;
      if (!price) continue;
      if (net !== undefined) gross = gross.plus(new AssetDecimal(net).times(price));
      required = required.plus(new AssetDecimal(evidence.initial).times(price));
      upkeep = upkeep.plus(new AssetDecimal(evidence.maintenance).times(price));
    }
  }
  if (pooled && tighten) {
    const ceiling = valued ? AssetDecimal.min(gross, equity) : new AssetDecimal(equity);
    equityLimit = ceiling.toFixed();
    maintenanceFloor = AssetDecimal.max(upkeep, maintenance).toFixed();
    const free = ceiling.minus(AssetDecimal.max(required, initial));
    if (free.lte(0)) conflicts.push('逐币折算后初始保证金不足');
    if (ceiling.lte(maintenanceFloor)) conflicts.push('逐币折算后维持保证金不足');
    tighten(conflicts.length ? '0' : free.toFixed());
  }
  if (!pooled && !seen.has('USDT')) missing.push('USDT 主行缺失');
  genericSingleUsdt = (() => {
    if (anyPooled || conflicts.length || missing.length || !primaryRow || !seen.has('USDT')) return false;
    if (new AssetDecimal(equity).minus(initial).lte(0) || cmp(equity, maintenance) <= 0) return false;
    if (primaryAssetLimits(primaryRow, equity).conflicts.length) return false;
    if (primaryRow.available_balance != null) {
      const av = usable(() => amount(primaryRow.available_balance));
      if (av === undefined || cmp(av, '0') <= 0) return false;
    }
    return true;
  })();
  if (!budget && assets.length > 1) conflicts.push('当前模式不使用多条资产记录');
  return result();
}

// Cross-margin only: this plan admits no spot orders or isolated margin.
// Cover 128 sums of products of two amounts with up to 30+36 digits each.
export const AssetDecimal = Decimal.clone({ precision: 144 });
export function primaryAssetLimits(row: Row, expectedEquity?: string) {
  const conflicts: string[] = [];
  const read = (key: string) => {
    if (row[key] == null) return;
    const value = usable(() => amount(row[key]));
    if (value === undefined) conflicts.push(key + ' 格式无效');
    return value;
  };
  const balance = read('balance'), upnl = read('upnl');
  const equity = expectedEquity ?? usable(() => amount(row.equity));
  // Bounds only. Do not fill in an absent exchange field or grant credit.
  const equityLimit = balance !== undefined && upnl !== undefined ? new AssetDecimal(balance).plus(upnl).toFixed() : undefined;
  const balanceLimit = balance ?? (equity !== undefined && upnl !== undefined ? new AssetDecimal(equity).minus(upnl).toFixed() : undefined);
  if (equityLimit !== undefined && equity !== undefined && !new AssetDecimal(equityLimit).eq(equity)) {
    conflicts.push('balance 与 upnl 合计和 equity 不符');
  }
  if (balanceLimit !== undefined) {
    const available = usable(() => amount(row.available_balance));
    if (cmp(balanceLimit, '0') <= 0) conflicts.push('balance 可用余额不足');
    if (available !== undefined && cmp(available, balanceLimit) > 0) conflicts.push('available_balance 超过 balance');
  }
  for (const key of extraAmounts) {
    const value = read(key);
    if (value !== undefined && value !== '0') conflicts.push(key + ' 非零');
  }
  return { conflicts, balanceLimit, equityLimit };
}

function inspectPrimary(asset: Row, user: string, equity: string, initial: string, maintenance: string,
  tighten?: (value: string) => void): AssetIssue | undefined {
  const missing: string[] = [], conflicts: string[] = [];
  if (!cleanMakerFields(asset)) conflicts.push('资产行带错误或拒绝标记');
  if (tighten) {
    const limits = primaryAssetLimits(asset, equity);
    conflicts.push(...limits.conflicts);
    if (limits.balanceLimit !== undefined) tighten(limits.balanceLimit);
  }
  if (asset.user_id != null && asset.user_id !== user) conflicts.push('user_id 与专户不符');
  for (const [key, expected] of Object.entries({ coin: 'USDT', exchange_type: 'CROSSEX' })) {
    if (asset[key] == null) missing.push(key);
    else if (asset[key] !== expected) conflicts.push(key + ' 与专户不符');
  }
  // A currency limit can only tighten the account limit. Preserve it even
  // if a sibling GET failed and this read is only being used as a veto.
  if (tighten && asset.available_balance != null) {
    const value = usable(() => amount(asset.available_balance));
    if (value === undefined) conflicts.push('available_balance 格式无效');
    else {
      if (cmp(value, '0') <= 0) conflicts.push('available_balance 可用余额不足');
      tighten(value);
    }
  }
  const amounts = {
    price: '1', equity, futures_initial_margin: initial, futures_maintenance_margin: maintenance,
    borrowing_initial_margin: '0', borrowing_maintenance_margin: '0', liability: '0',
  };
  for (const [key, expected] of Object.entries(amounts)) {
    if (asset[key] == null) { missing.push(key); continue; }
    const value = usable(() => amount(asset[key]));
    if (value === undefined) conflicts.push(key + ' 格式无效');
    else if (value !== expected) {
      const reason = key === 'price' ? ' 不等于 1' : key === 'liability' || key.startsWith('borrowing_') ? ' 非零' : ' 与账户总额不符';
      conflicts.push(key + reason);
    }
  }
  return rowIssue(conflicts, missing);
}

function setPositionVersion(result: Account, identities: PositionIds, identitiesBySymbol: Record<string, [string, string]>) {
  // Stable across row reordering, price updates and partial closes. Do not expose exchange position IDs.
  if (Object.keys(identitiesBySymbol).length) {
    const keys = Object.keys(identitiesBySymbol).sort();
    result.positionVersion = createHash('sha256').update(JSON.stringify(
      keys.every(isLegacySym)
        ? LEGACY_VENUES.map(v => identities[v])
        : keys.map(k => [k, identitiesBySymbol[k]]),
    )).digest('hex');
  } else delete result.positionVersion;
}

function completeAccount(result: Account, account: Row, user: string, initial: string, maintenance: string, terminal: Order | undefined,
  identities: Partial<Record<LegacyVenue, [string, string]>>, positionUpdates: Partial<Record<LegacyVenue, number>>,
  identitiesBySymbol: Record<string, [string, string]>, auditMaker: boolean, collectLimits: boolean) {
  setPositionVersion(result, identities, identitiesBySymbol);
  // 提取账户全部币种及折 USD 估值价（USDC 等跨币种计价严格依赖此价格，不盲按 1:1 折算）
  if (Array.isArray(account.assets) && account.assets.length <= 128) {
    const prices: Record<string, string> = {};
    const coins = new Set<string>();
    const usdcVenues = new Set<string>();
    const coinVenues = new Set<string>();
    const invalidCoins = new Set<string>();
    let invalidUsdc = false;
    for (const item of account.assets) {
      if (!isRecord(item)) continue;
      const coin = optionalCoin(item.coin);
      if (!coin) continue;
      const validOwner = (item.user_id == null || item.user_id === user) &&
        (item.exchange_type == null || knownVenue(item.exchange_type)) && cleanMakerFields(item);
      if (validOwner) coins.add(coin);
      const px = optionalPositiveDecimal(item.price);
      if (coin === 'USDC') {
        // Reports can contain one row per venue. Row order must never select the FX rate.
        const venue = item.exchange_type;
        if (item.user_id !== user || !knownVenue(venue) || usdcVenues.has(venue) ||
            !cleanMakerFields(item) || !px || (prices.USDC !== undefined && prices.USDC !== px)) {
          invalidUsdc = true;
          continue;
        }
        usdcVenues.add(venue);
        prices.USDC = px;
        continue;
      }
      const venueKey = `${typeof item.exchange_type === 'string' ? item.exchange_type : ''}/${coin}`;
      if (!validOwner || coinVenues.has(venueKey) || !px || (prices[coin] !== undefined && prices[coin] !== px)) {
        invalidCoins.add(coin);
        continue;
      }
      coinVenues.add(venueKey);
      prices[coin] = px;
    }
    if (invalidUsdc) delete prices.USDC;
    for (const coin of invalidCoins) {
      if (coin === 'USDT') prices.USDT = '0';
      else delete prices[coin];
    }
    if (coins.size) result.assetCoins = [...coins].sort();
    if (coins.size || Object.keys(prices).length) result.assetPrices = prices;
  } else if (Array.isArray(account.assets) && account.assets.length > 128) {
    result.assetPrices = { USDT: '0' };
  }
  const assets = inspectAccountAssets(account, user, result.equity, initial, maintenance, auditMaker || collectLimits ? result : undefined);
  const budget = { available: result.available };
  const queueCollateral = !auditMaker && !collectLimits && !assets.genericSingleUsdt && cmp(maintenance, initial) <= 0 &&
    Array.isArray(account.assets) && account.assets.length > 1 && account.assets.length <= 128 &&
    account.assets.every(row => isRecord(row) && row.user_id === user && row.exchange_type === 'CROSSEX') &&
    account.assets.some(row => row.coin !== 'USDT' && pooledRow(row)) &&
    !inspectAccountAssets(account, user, result.equity, initial, maintenance, budget).assetIssue &&
    assets.assets.has('CROSSEX/USDT') && [...assets.assets.values()].every(row =>
      (!row.debt || row.debt === '0') && (row.key === 'CROSSEX/USDT' ||
        (row.initial === '0' && row.maintenance === '0' && cmp(row.equity ?? '0', '0') >= 0)));
  makerBases.set(result, { ...assets, queueAvailable: queueCollateral ? budget.available : undefined,
    rawAvailable: result.available, auditMaker, positions: identities, positionUpdates, positionsBySymbol: identitiesBySymbol });
  if (terminal) throw new TerminalOpenOrdersError(user, result.openOrders, result);
  return result;
}

function validIntent(intent: Intent): void {
  const sym = intentSymbol(intent);
  const parsed = parseSymbolInfo(sym);
  check(parsed && parsed.venue === intent.venue && VENUES.includes(intent.venue) && typeof intent.reduceOnly === 'boolean');
  check(intent.orderType === undefined || intent.orderType === 'LIMIT' || intent.orderType === 'MARKET');
  check(intent.side === 'BUY' || intent.side === 'SELL');
  check(typeof intent.text === 'string' && /^[a-z0-9_-]{1,63}$/.test(intent.text));
  if (intent.venue === 'LIGHTER' || intent.venue === 'ASTER') {
    check(isTradingSymbol(intent.venue, sym) && intent.text.startsWith('cx-') && !isMarketOrder(intent) && (intent.tif === 'IOC' || intent.tif === 'POC'));
  }
  if (intent.text.startsWith('cx-reb-adl-')) {
    check(isAdlRebalanceOrderText(intent.text) && isTradingVenue(intent.venue)
      && intent.reduceOnly === true && intent.tif === 'IOC');
    if (isMarketOrder(intent)) {
      check(intent.price === '');
      amount(intent.qty, 'positive');
    } else {
      check(intent.orderType === undefined || intent.orderType === 'LIMIT');
      amount(intent.qty, 'positive');
      amount(intent.price, 'positive');
    }
    return;
  }
  if (isRebalanceOrderText(intent.text)) {
    check(!isMarketOrder(intent) && (intent.tif === 'IOC' || intent.tif === 'FOK'));
    amount(intent.qty, 'positive');
    amount(intent.price, 'positive');
    return;
  }
  if (isLegacySym(sym) && !intent.text.startsWith('cx-')) {
    const buy = (intent.venue === 'GATE') !== intent.reduceOnly;
    check(intent.side === (buy ? 'BUY' : 'SELL'));
    if (isMakerTif(intent.tif)) check(intent.venue === 'GATE');
    else if (intent.tif === 'IOC') check(intent.venue !== 'GATE');
  }
  if (isMarketOrder(intent)) {
    const okVenue = intent.text.startsWith('cx-i-')
      ? isMarketOrderVenue(intent.venue)
      : intent.venue === 'BINANCE';
    check(okVenue && intent.tif === 'IOC' && iocBatch(intent.text) && intent.price === '');
    amount(intent.qty, 'positive');
    return;
  }
  if (intent.tif === undefined || intent.tif === 'FOK') check(!batchPrefix.test(intent.text));
  else if (isMakerTif(intent.tif)) check(makerBatch(intent.text, intent.tif));
  else check(intent.tif === 'IOC' && (iocBatch(intent.text) ||
    (intent.reduceOnly && isGenericReduceText(intent.text)) ||
    (limitOnlyVenue(intent.venue) && !intent.reduceOnly && isGenericBalanceHedgeText(intent.text))));
  amount(intent.qty, 'positive');
  amount(intent.price, 'positive');
}

function matchOrder(raw: unknown, intent: Intent, uid?: string, orderId?: string | null): Order {
  const targetSym = intentSymbol(intent);
  check(isRecord(raw));
  const info = contractInfo(raw, uid, new Set([targetSym]));
  check(info && info.venue === intent.venue && info.symbol === targetSym);
  check(!uid || raw.user_id === uid, 'CrossEx 委托账户不一致');
  const market = isMarketOrder(intent);
  if (market) {
    check(raw.type === 'MARKET' && isMarketTif(raw.time_in_force) && raw.position_side === 'NONE'
      && (raw.attribute == null || raw.attribute === 'COMMON'));
  } else {
    check(raw.type === 'LIMIT' && raw.time_in_force === (intent.tif ?? 'FOK') && raw.position_side === 'NONE');
  }
  const order = parseOrder(raw, intent.venue, targetSym);
  if (market) {
    check(order.orderType === 'MARKET' && order.tif === 'IOC');
    check((orderId == null || order.id === orderId) && order.text === intent.text && order.side === intent.side && order.reduceOnly === intent.reduceOnly &&
      order.qty === amount(intent.qty) && order.price === '', 'CrossEx 委托回报与原请求不一致');
    return order;
  }
  check(order.orderType === undefined && (order.tif ?? 'FOK') === (intent.tif ?? 'FOK'));
  check((orderId == null || order.id === orderId) && order.text === intent.text && order.side === intent.side && order.reduceOnly === intent.reduceOnly &&
    order.qty === amount(intent.qty) && order.price === amount(intent.price), 'CrossEx 委托回报与原请求不一致');
  if (raw.time_in_force === 'FOK' && order.terminal && order.filled === '0' && koruBalanceKind(intent.text) &&
      (raw.attribute == null || raw.attribute === 'COMMON') && absent(raw.label) && absent(raw.error) &&
      !paramConflict(raw, intent, false)) {
    const exact = JSON.stringify([order.text, order.id, order.at, order.status, raw.reason ?? null]);
    if (exact.length <= 4608) fokZeroKeys.set(order, createHash('sha256').update(exact).digest('hex'));
  }
  if (raw.time_in_force === 'FOK' && order.venue === 'GATE' && order.filled === '0' && order.terminal &&
      (raw.attribute == null || raw.attribute === 'COMMON') && absent(raw.label) && absent(raw.error) &&
      ((order.status === 'CANCELLED' && absent(raw.reason)) ||
        (['CANCELLED', 'REJECT', 'FAIL'].includes(order.status) && exactMissReason(raw.reason, 'FOK')))) {
    order.confirmedFokMiss = true;
  }
  if (raw.time_in_force === 'FOK' && order.reduceOnly && order.filled === '0' && order.terminal &&
      (order.status === 'REJECT' || order.status === 'FAIL') && (raw.attribute == null || raw.attribute === 'COMMON') &&
      absent(raw.label) && absent(raw.error)) {
    rememberRuleIssue(order, raw.reason);
  }
  if (isMakerTif(order.tif) && order.filled === '0' && order.terminal && absent(raw.label) && absent(raw.error)) {
    if (order.status === 'REJECT' && exactMissReason(raw.reason, order.tif)) order.makerZero = 'touch';
    if (order.status === 'CANCELLED' && absent(raw.reason)) order.makerZero = 'cancel';
  }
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

function auditCancel(watch: EvidenceWatch | undefined, data: unknown, ...envelope: Row[]) {
  if (!watch?.observeCancel) return;
  if (envelope.some(row => !cleanMakerFields(row))) throw new OrderEvidence();
  if (!isRecord(data)) return;
  if (!cleanMakerFields(data)) throw new OrderEvidence();
  if (['state', 'executed_qty', ...EXECUTION_FIELDS].some(field => !absent(data[field]))) {
    const report = matchOrder(data, watch.intent, watch.uid, watch.orderId);
    if (!cleanMakerReport(report)) throw new OrderEvidence();
    watch.observeCancel(report);
  }
}

function cancelFailure(reply: Row, result: Row, orderId: string | null, requested: Row | string) {
  const code = result.code;
  if (code === '100004') return new CancelReplyError('timeout');
  if (code === '100007') return new CancelReplyError('network');
  if (code === '100002' || code === '100006') return new CancelReplyError('auth');
  // Only plain errors on the correlated cancel channel qualify. A label in a
  // timeout, an echoed order, or an envelope carrying extra fields does not.
  if (orderId === requested && (code === '100001' || code === '100005') &&
      result.label === 'TRADE_ORDER_NOT_FOUND_ERROR' && absent(reply.payload) &&
      (result.message === undefined || typeof result.message === 'string') &&
      Object.keys(result).every(k => ['code', 'label', 'message'].includes(k)) &&
      Object.keys(reply).every(k => ['time', 'time_ms', 'channel', 'event', 'request_id', 'result', 'payload'].includes(k))) {
    return new CancelReplyError('not-found');
  }
  return new CancelReplyError('rejected');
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

// 身份矛盾时仍从完整原文提取成交线索。受理号只供比对，不能采信数量和价格。
export function conflictObservation(row: Row, trade: boolean) {
  const { orderId, at, positive } = observation(row, trade);
  return { orderId, at, positive, identityConflict: true };
}

// 仅供排除另一张无受理号拒单的候选。调用方仍须核对本单冲突，不能凭此绑定或入账。
export function boundKoruEcho(watch: EvidenceWatch, row: Row, trade: boolean, now: number) {
  const { uid, intent, orderId, rebalanceSentAt } = watch;
  if (!orderId || !rebalanceSentAt || row.order_id !== orderId || row.user_id !== uid ||
      row.symbol !== intentSymbol(intent) || !absent(row.text) || !absent(row.client_order_id) ||
      !absent(row.error) || !absent(row.label) || (!absent(row.position_mode) && row.position_mode !== 'SINGLE') ||
      (!absent(row.attribute) && row.attribute !== 'COMMON')) return false;
  const echo = usable(() => trade ? parseTrade(row, intent.venue) : parseOrder({ ...row, text: '' }, intent.venue));
  if (!echo || echo.at < rebalanceSentAt || echo.at > now + 1000) return false;
  if (trade) return absent(row.reason);
  return row.type === 'LIMIT' && row.time_in_force === 'FOK' && row.position_side === 'NONE' &&
    (absent(row.reason) || row.state === 'REJECT' || row.state === 'FAIL');
}

export function paramConflict(row: Row, intent: Intent, trade: boolean) {
  const inc = isIncrementalOrder(intent);
  const generic = isGenericBatchOrder(intent.text);
  // 详情、逐笔和迟到回声都须把异常属性留作身份反证，后续省略这些字段不能自动解封。
  const repair = isKoruRepairIntent(intent);
  const market = isMarketOrder(intent);
  if ((!absent(row.text) && row.text !== intent.text) ||
      (!absent(row.client_order_id) && row.client_order_id !== intent.text) ||
      otherOrderContract(row, intent) || (row.side != null && row.side !== intent.side) ||
      (row.business_type != null && row.business_type !== 'FUTURE') ||
      ((inc || generic || repair) && !absent(row.position_mode) && row.position_mode !== 'SINGLE') ||
      ((generic || repair) && !absent(row.attribute) && row.attribute !== 'COMMON') ||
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
// 缺字段也须按原有规则拒绝执行。仅供人工核验在清洗后区分缺证与反证，不序列化、不授予成交资格。
const reviewGaps = new WeakSet<Observation>();
const reviewParts = new WeakSet<Observation>();
export const settlementGap = (fact: Observation) => reviewGaps.has(fact);
export const settlementPart = (fact: Observation) => reviewParts.has(fact);

export function evidenceRows(data: unknown, trade: boolean): EvidenceRow[] {
  return (Array.isArray(data) ? data : [data]).filter(isRecord).map(row => ({ row, trade }));
}

type EvidenceSource = 'detail' | 'history' | 'exact';

// 按原号查单的两种来源必须核户。裸回号与已核户的列表投影允许省略 UID，
// 但通用批次的显式坏身份只能否决，不能当成另一有效账户直接排除。
export function orderUid(row: Row, expected: string, intent: Intent, source?: EvidenceSource) {
  if (row.user_id == null) {
    if (source === 'exact' && isKoruRepairIntent(intent) &&
        ['state', 'executed_qty', 'transaction_id', ...EXECUTION_FIELDS].some(key => !absent(row[key]))) return 'invalid';
    return source === 'detail' || (source === 'history' && isGenericBatchOrder(intent.text)) ? 'invalid' : 'ok';
  }
  if (isGenericBatchOrder(intent.text) && !usable(() => id(row.user_id))) return 'invalid';
  return row.user_id === expected ? 'ok' : 'other';
}

// The identity of an order and the plausibility of its executions are different checks.
// Both parsed reads and partially malformed exchange pages go through these two passes.
export function classify(watch: EvidenceWatch, lines: readonly EvidenceRow[], kind?: EvidenceSource, fallbackId: string | null = null) {
  // 定向回执和按原号查询只能返回本单。身份不符时仍须从原文保留反证，
  // 不能把异常行当成公共列表里的别单，也不能据此绑定编号或认领量价。
  if (kind && isKoruRepairIntent(watch.intent) && lines.some(({ row }) => orderSignal(row))) {
    const { row } = lines[0];
    const exact = lines.length === 1 && (kind === 'exact'
      ? row.text === watch.intent.text && absent(row.label) && absent(row.error) && usable(() => id(row.order_id))
      : usable(() => matchOrder(row, watch.intent, watch.uid, watch.orderId)));
    if (exact) {
      const result = classifyRows(watch, lines, kind, fallbackId);
      if (!result.conflict && !result.other && result.seen.length === 1) return result;
    }
    const seen: Observation[] = lines.map(({ row, trade }) => {
      const { at, positive } = conflictObservation(row, trade);
      return { at, positive, conflict: true, identityConflict: true };
    });
    return { seen, conflict: true, other: false };
  }
  return classifyRows(watch, lines, kind, fallbackId);
}

function classifyRows(watch: EvidenceWatch, lines: readonly EvidenceRow[], kind?: EvidenceSource, fallbackId: string | null = null) {
  const { uid, orderId, intent } = watch;
  const seen: Observation[] = [];
  let other = false, conflict = false;
  const byText = (row: Row) => mentionsOrderText(row, intent.text);
  const candidates = new Set<string>();
  if (!orderId) for (const { row, trade } of lines) {
    if (!byText(row) || orderUid(row, uid, intent, kind) !== 'ok' || paramConflict(row, intent, trade)) continue;
    const candidate = usable(() => id(row.order_id));
    if (candidate) candidates.add(candidate);
  }
  const known = orderId ?? (candidates.size === 1 ? [...candidates][0] : candidates.size ? null : fallbackId);
  const child = isGenericChildOrder(intent.text);
  const first = isGenericFirstText(intent.text);
  const strict = isIncrementalOrder(intent) || child || first;
  for (const { row, trade } of lines) {
    const owner = orderUid(row, uid, intent, kind);
    if (owner === 'other') { other = true; continue; }
    if (!byText(row) && (!known || row.order_id !== known)) {
      if (kind && (row.text || row.client_order_id || row.order_id)) other = true;
      continue;
    }
    // Exchange IDs are scoped to a contract. An exact text, unlike a bare
    // matching ID from another contract, must retain parameter conflicts.
    if (!kind && !byText(row)) {
      if (child && otherOrderContract(row, intent)) continue;
      if (first && confirmedOtherContract(row, intent)) continue;
    }
    if (owner === 'invalid' || paramConflict(row, intent, trade)) {
      const invalid: Observation = strict ? { conflict: true, identityConflict: true } : {};
      if (!trade && (kind === 'detail' || kind === 'history') && row.user_id == null &&
          (!known || absent(row.order_id) || row.order_id === known) && !paramConflict(row, intent, false)) {
        reviewGaps.add(invalid);
      }
      seen.push(invalid);
      conflict = true;
      continue;
    }
    const fact = observation(row, trade);
    if (!trade && isKoruRepairIntent(intent) && koruZeroExecution(row) === 'conflict') {
      fact.conflict = conflict = true;
    }
    // 末笔量也能抬高成交下限，但不能把这一行的均价挂到恰好相等的旧累计量上。
    const cumulative = !trade && !absent(row.executed_qty) ? usable(() => amount(row.executed_qty, 'nonnegative')) : undefined;
    if (cumulative && cumulative !== '0' && (child || first || intent.text.startsWith('koru-') || intent.fillTick) &&
        cmp(cumulative, intent.qty) < 0 && !absent(row.executed_amount)) {
      fact.progressAmount = { filled: cumulative, amount: usable(() => amount(row.executed_amount, 'positive')) ?? null,
        ...(row.state === 'PARTIALLY_FILLED' && row.user_id === uid && row.symbol === intentSymbol(intent) &&
          row.side === intent.side && cleanMakerFields(row) && { partial: true as const }) };
    }
    // 缺失或无效的时间不能授予结算，但同一行的明确累计量与均价仍可否决。
    const average = !trade && !absent(row.executed_avg_price) ? usable(() => amount(row.executed_avg_price, 'positive')) : undefined;
    if (cumulative && cumulative === fact.filled && average) fact.orderAvg = average;
    // KORU 不由投影推断终态。原始终态已报的累计金额不能被后续省略该项的查单擦除。
    if (!trade && intent.text.startsWith('koru-') && (row.state === 'FILLED' || row.state === 'CANCELLED')) {
      const executedAmount = !absent(row.executed_amount) ? usable(() => amount(row.executed_amount, 'positive')) : undefined;
      // 原始满成即使只报末笔量，也能核对满量的均价。不能借此补写有时标的委托进度。
      const full = row.state === 'FILLED' && absent(row.executed_qty);
      const filled = full ? intent.qty : cumulative;
      if (filled && filled !== '0' && (executedAmount || (full && average))) {
        fact.hedgeTerminal = { status: row.state, filled, ...(executedAmount && { executedAmount }), ...(average && { average }) };
      }
    }
    if (trade && (child || first) && fact.orderId && fact.tradeId && fact.at && fact.tradePrice &&
        fact.filled && fact.filled !== '0' && row.user_id === uid && row.symbol === intentSymbol(intent) &&
        row.side === intent.side && cleanMakerFields(row)) fact.verifiedTrade = true;
    if ((child || first) && (trade ? !fact.verifiedTrade :
        !absent(row.error) || !absent(row.label) || (!absent(row.update_time) && !fact.at))) fact.partialUnsafe = true;
    if (trade && child && (!fact.tradeId || !fact.filled || fact.filled === '0')) {
      if ((absent(row.transaction_id) || fact.tradeId) && (absent(row.qty) || (fact.filled && fact.filled !== '0'))) {
        reviewGaps.add(fact);
      }
      fact.conflict = conflict = true;
    }
    // ADL 独立流缺少累计额时仅提供下限。冲突回声交原有 REST 原号复核，不能升级为可信终态。
    const scaledReport = intent.fillTick && intent.text.startsWith('cx-') &&
      (!isAdlRebalanceOrderText(intent.text) || !absent(row.executed_amount));
    if (!trade && (child || first || scaledReport)) {
      const last = usable(() => amount(row.last_executed_qty, 'nonnegative'));
      // 金额和均价只能与本行累计量对应。显式坏值不能被后续正常查单洗掉。
      if ((!absent(row.executed_qty) && cumulative === undefined) || (!absent(row.last_executed_qty) && last === undefined)) {
        fact.partialUnsafe = true;
      }
      for (const key of ['executed_avg_price', 'executed_amount'] as const) {
        if (absent(row[key])) continue;
        const value = usable(() => amount(row[key], 'nonnegative'));
        if (value === undefined || ((value !== '0') !== !!(cumulative && cumulative !== '0')) ||
            (value !== '0' && !fact.at)) fact.partialUnsafe = true;
        else if (key === 'executed_amount' && value !== '0') fact.orderAmount = value;
      }
      if (cumulative && last && cmp(last, cumulative) > 0) fact.conflict = conflict = true;
      if (typeof row.state === 'string' && FINISHED.has(row.state)) {
        // 全成即使仅有末笔量，也不能让后到的较少成交通过原号核对。
        if (row.state === 'FILLED') {
          if ((cumulative && cmp(cumulative, intent.qty) !== 0) || (last && cmp(last, intent.qty) > 0)) {
            fact.conflict = conflict = true;
          }
          fact.filled = intent.qty;
        }
        const filled = row.state === 'FILLED' ? intent.qty : cumulative;
        fact.hedgeTerminal = { status: row.state, ...(filled && { filled }), ...(filled && average && { average }) };
        if (filled && filled !== '0' && !absent(row.executed_amount)) {
          fact.hedgeTerminal.executedAmount = usable(() => amount(row.executed_amount, 'positive')) ?? null;
        }
        if (isGenericHedgeText(intent.text)) fact.routerOutcome = routerFailure(row) ? 'busy' : 'other';
      }
    }
    if (!trade && child) {
      // A malformed quantity in an OPEN, partial or stateless frame can
      // contradict a later router zero just as much as one in a FAIL frame.
      const rejected = row.state === 'FAIL' || row.state === 'REJECT';
      let hasFill = false;
      for (const key of ['executed_qty', ...EXECUTION_FIELDS]) {
        if (absent(row[key])) continue;
        // 与 parseOrder 一致。正成交的 fee 仅供展示，不能因可选费用挡住结清。
        if (key === 'fee' && hasFill) continue;
        const n = usable(() => amount(row[key], key === 'fee' ? 'any' : 'nonnegative'));
        if (n === undefined || (rejected && n !== '0')) {
          fact.conflict = conflict = true;
          break;
        }
        if (key === 'executed_qty' && n !== '0') hasFill = true;
      }
    }
    // A malformed explicit ID on the matching text is not a missing ID. Reject
    // it before binding too, when there may be no later copy of this row.
    const idConflict = !absent(row.order_id) && (known ? row.order_id !== known : strict && !fact.orderId);
    if (idConflict) {
      seen.push({ conflict: true, ...(strict ? { identityConflict: true } : {}), ...(fact.positive ? { positive: true } : {}) });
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
      reviewGaps.delete(fact);
      fact.conflict = fact.positive = true;
      conflict = true;
    }
    if (trade && (child || first) && !fact.verifiedTrade && fact.tradeId && known && fact.orderId === known &&
        row.user_id === uid && row.symbol === intentSymbol(intent) && row.side === intent.side) reviewParts.add(fact);
    seen.push(fact);
  }
  return { seen, conflict, other };
}

// Private reads and pushes can finish before the POST identifies the exchange ID.
// Retain only normalized facts. Incremental orders also keep mismatched texts to
// veto auto-cancel on ID collisions; FOK keeps only textless rows whose identity
// parameters match the intent. Neither claims a fill until the ID binds.
export function candidateAliases(watch: EvidenceWatch, lines: readonly EvidenceRow[], kind?: EvidenceSource) {
  const aliases: Observation[] = [];
  if (kind && isKoruRepairIntent(watch.intent)) return aliases;
  const inc = isIncrementalOrder(watch.intent) || isGenericBatchOrder(watch.intent.text);
  for (const line of lines) {
    const { row, trade } = line;
    const owner = orderUid(row, watch.uid, watch.intent, kind);
    if (owner === 'other' || mentionsOrderText(row, watch.intent.text)) continue;
    const orderId = usable(() => id(row.order_id));
    if (!orderId) continue;
    if (!inc && (!absent(row.text) || !absent(row.client_order_id) ||
        owner === 'invalid' || paramConflict(row, watch.intent, trade))) continue;
    for (const fact of classify({ ...watch, orderId }, [line], kind).seen) {
      // Broad history pages contain unrelated older fills. Never age out an exact ID or text match.
      if (!kind && absent(row.text) && absent(row.client_order_id) && beforeRebalanceWindow(fact.at, watch.rebalanceSentAt)) continue;
      if (!inc && fact.at === undefined && fact.filled === undefined && !fact.positive &&
          !fact.conflict && !fact.identityConflict && fact.tradeId === undefined) continue;
      aliases.push({ ...fact, orderId });
    }
  }
  return aliases;
}

export function collectEvidence(watch: EvidenceWatch, lines: readonly EvidenceRow[], kind?: EvidenceSource) {
  // Rebalance history is account-wide. An exchange order ID can be reused on
  // another contract. Exact POST/lookup replies still require a full match.
  if (!kind && isRebalanceOrderText(watch.intent.text)) {
    const symbol = intentSymbol(watch.intent);
    lines = lines.filter(({ row }) => (row.symbol == null || row.symbol === symbol)
      && (row.exchange_type == null || row.exchange_type === watch.intent.venue));
  }
  const result = classify(watch, lines, kind);
  const aliases = !watch.orderId && !result.seen.some(fact => fact.orderId)
    ? candidateAliases(watch, lines, kind)
    : [];
  if (result.seen.length || aliases.length) watch.record(result.seen, aliases);
  return result;
}

function observe(watch: ReadWatch | undefined, data: unknown, kind: EvidenceSource | 'orders' | 'trades') {
  if (!watch) return;
  if ('capture' in watch) return watch.capture(data, kind === 'trades');
  const { seen, conflict, other } = collectEvidence(watch, evidenceRows(data, kind === 'trades'),
    kind === 'orders' || kind === 'trades' ? undefined : kind);
  if (conflict || other) {
    if (other && watch.stopTrace) watch.stopTrace.check = kind === 'trades' ? 'trade-identity' : 'order-mismatch';
    throw new OrderEvidence(!seen.length);
  }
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
  for (const result of settled) {
    if (result.status === 'rejected' && !(result.reason instanceof ReadFailure && result.reason.transient)) throw result.reason;
  }
  return settled.map(result => {
    if (result.status === 'rejected') throw result.reason;
    return result.value;
  });
}

// history_trades supports symbol/time filters, but not text. Every row must independently
// and unambiguously identify a different order. A full page cannot prove completeness.
function excludeTrades(data: unknown, intent: Intent, uid: string, from: number, to: number) {
  const targetSym = intentSymbol(intent);
  check(Array.isArray(data), 'CrossEx 成交历史不完整');
  const seen = new Set<string>();
  try {
    for (const row of data) {
      const info = isRecord(row) ? contractInfo(row, uid, new Set([targetSym])) : undefined;
      check(info && info.venue === intent.venue && info.symbol === targetSym && (row as Row).user_id === uid);
      const r = row as Row;
      check(typeof r.text === 'string' && /^[a-z0-9_-]{1,63}$/.test(r.text) && r.text !== intent.text);
      check(r.client_order_id == null || r.client_order_id === r.text);
      id(r.order_id);
      const trade = parseTrade(r, intent.venue, targetSym);
      check(trade.at >= from && trade.at <= to && !seen.has(trade.id));
      seen.add(trade.id);
    }
  } catch { throw new OrderEvidence(); }
  check(data.length < HISTORY_LIMIT, 'CrossEx 成交历史已满一页，无法排除截断');
}

// 客户端按次创建，限频须跨实例保留。
const limitedUntil = new Map<string, number>();
function retryAfterMs(value: string | null, at: number) {
  const seconds = Number(value ?? NaN), date = Date.parse(value ?? '');
  const ms = Number.isFinite(seconds) ? seconds * 1000 : Number.isFinite(date) ? date - at : 1000;
  return Math.min(Math.max(ms, 1000), 30_000);
}
export function createClient(credentials: Credentials, fetchImpl: typeof fetch = fetch, beforeSubmit?: () => void,
  expectedUid?: string, socket?: (url: string) => WebSocket, trackedSymbols?: () => readonly string[]): CrossExClient {
  const { key, secret } = validateCredentials(credentials);
  let uid = expectedUid;
  const isWildcardTracked = () => (trackedSymbols?.() ?? []).includes('*');
  const resolveRequired = (): Set<string> | undefined => {
    if (!trackedSymbols) return undefined;
    return new Set(trackedSymbols().filter(s => s !== '*'));
  };
  const resolveTracked = () => [...new Set([...legacySymbols, ...(trackedSymbols?.() ?? []).filter(s => s !== '*')])];
  function bound(watch?: ReadWatch, intent?: Intent, orderId?: string | null) {
    if (!watch) return;
    const samePrice = (a: Intent, b: Intent) =>
      isMarketOrder(a) ? a.price === '' && b.price === '' : cmp(a.price, b.price) === 0;
    if ((uid && uid !== watch.uid) || (intent && (!('intent' in watch) || watch.intent.text !== intent.text ||
        !sameOrderContract(watch.intent, intent) ||
        watch.intent.side !== intent.side ||
        (watch.intent.orderType ?? 'LIMIT') !== (intent.orderType ?? 'LIMIT') ||
        (watch.intent.tif ?? 'FOK') !== (intent.tif ?? 'FOK') ||
        watch.intent.reduceOnly !== intent.reduceOnly || !samePrice(watch.intent, intent) ||
        cmp(watch.intent.qty, intent.qty) !== 0)) ||
        (orderId && 'orderId' in watch && watch.orderId && orderId !== watch.orderId)) throw new OrderEvidence(true);
  }
  async function request(method: 'GET' | 'POST' | 'DELETE', path: string, query = '', payload?: Row,
    timeoutMs = 6000, allowUnparsed = false, fundingMode?: 'display'): Promise<HttpReply & { headers: Headers; source?: ReadSource }> {
    const write = method !== 'GET';
    const source = write ? undefined : readSource(path);
    const body = payload ? JSON.stringify(payload) : undefined;
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signed = gateAuthHeaders({ apiKey: key, apiSecret: secret }, { method, path: PREFIX + path, query, body, timestamp });
    let received: number | undefined;
    let headers!: Headers;
    try {
      const reply = await exchange(async (url, init) => {
        const response = await fetchImpl(url, init);
        received = response.status;
        headers = response.headers;
        // 费用展示单独冷却，不能因为该接口被限频而拖延核单、对冲或账户恢复。
        if (received === 429 && path !== 'fee') {
          const at = Date.now();
          limitedUntil.set(key, Math.max(limitedUntil.get(key) ?? 0, at + retryAfterMs(headers.get('retry-after'), at)));
        }
        return response;
      }, timeoutMs, {
        url: HOST + PREFIX + path + (query ? '?' + query : ''), method, body,
        headers: { ...signed, Accept: 'application/json', 'Content-Type': 'application/json' },
        // 流水与平仓历史可能用 JSON 整数传长编号，解析时即保留原文，仅用于这两个只读接口。
        ...(fundingMode === 'display' && !write && (path === 'account_book' || path === 'history_positions') && {
          idKeys: ['id', 'user_id', 'business_id', 'position_id', 'create_time', 'update_time'],
        }),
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
      return { ...reply, headers, source };
    } catch (error) {
      if (write && error instanceof VenueError && error.kind === 'not-sent') {
        throw new OrderRejected('CrossEx 发送前检查未通过，请求未发出');
      }
      if (write) throw new Error('CrossEx 写入结果未知，请按原请求核对');
      if (received === 401 || received === 403) throw new ReadFailure('CrossEx 鉴权失败，请检查密钥、权限与 IP 白名单', true, false, source);
      // A failed body read cannot erase evidence of omitted rows in
      // headers already received. Only an evidence-free GET can be retried.
      if (headers && (source === 'positions' || source === 'open_orders') &&
          isTruncated(0, headers, source === 'positions' ? 10_000 : 1000)) {
        throw new ReadFailure('CrossEx 列表不完整或格式异常', false, false, source, 'pagination');
      }
      throw new ReadFailure('CrossEx 读取超时或连接异常', false, received === undefined || transientReadStatus(received),
        source, received === undefined ? 'network' : received === 200 ? 'invalid' : 'http');
    }
  }

  function dataOf({ data, status, source }: HttpReply & { source?: ReadSource }, write = false): unknown {
    if (!write && (status === 401 || status === 403)) throw new ReadFailure('CrossEx 鉴权失败，请检查密钥、权限与 IP 白名单', true, false, source);
    if (!write && status === 200 && data === undefined) throw new ReadFailure('CrossEx 读取超时或连接异常', false, false, source, 'invalid');
    if (status === 200 || (write && status === 202)) return data;
    if (write) throw new Error('CrossEx 写入结果未知，请按原请求核对');
    throw new ReadFailure('CrossEx 查询失败，请检查账户与权限', false, transientReadStatus(status), source, 'http');
  }
  function accountData(reply: Awaited<ReturnType<typeof request>>, auditMaker: boolean) {
    const { data, status, source } = reply;
    if (auditMaker) {
      const label = isRecord(data) ? data.label : data;
      if (typeof label === 'string' && DENIED.has(label)) {
        throw new ReadFailure('CrossEx 鉴权失败，请检查密钥、权限与 IP 白名单', true, false, source);
      }
      if (status === 200 && source === 'leverage' && isRecord(data)) {
        checkAccount(cleanMakerFields(data), 'positions/leverage 响应带错误或拒绝标记');
      }
      // An error status does not erase an order, balance or protocol veto
      // in the body. Permit only evidence-free transport failures to retry.
      if (transientReadStatus(status)) {
        if ((source === 'positions' || source === 'open_orders') &&
            isTruncated(Array.isArray(data) ? data.length : 0, reply.headers, source === 'positions' ? 10_000 : 1000)) {
          throw new ReadFailure('CrossEx 列表不完整或格式异常', false, false, source, 'pagination');
        }
        checkAccount(!(Array.isArray(data) ? data.length : isRecord(data) && Object.keys(data).length),
          source + ' HTTP ' + status + ' 同时返回非空数据，无法排除冲突');
      }
    }
    return dataOf(reply);
  }
  const readBalance = async (auditMaker: boolean) => accountData(await request('GET', 'accounts'), auditMaker);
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
        if (refusal) {
          const validation = reply.status === 400 || reply.status === 422;
          const rejected = new OrderRejected(refusal.message, refusal.fatal,
            validation && plainMiss(error, payload.time_in_force), refusal.code);
          if (validation && payload.time_in_force === 'FOK' && payload.reduce_only === 'true') rememberRuleIssue(rejected, error);
          throw rejected;
        }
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
    if (status === 401 || status === 403) throw new ReadFailure('CrossEx 鉴权失败，请检查密钥、权限与 IP 白名单', true, false, reply.source);
    if ([400, 404, 422].includes(status) && isRecord(data) && data.label === 'TRADE_ORDER_NOT_FOUND_ERROR' &&
        Object.keys(data).every(key => key === 'label' || key === 'message' || key === 'detail')) return null;
    if (transientReadStatus(status) && (absent(data) || (isRecord(data) && !Object.keys(data).length))) dataOf(reply);
    throw new Error('CrossEx 未能明确核实委托状态');
  }

  async function historyReply(path: 'history_orders' | 'history_trades', query: string, watch?: ReadWatch, timeoutMs?: number,
    trace?: EvidenceWatch['stopTrace'], offset = 0) {
    const reply = await request('GET', path, query, undefined, timeoutMs);
    if (trace && Array.isArray(reply.data)) {
      trace.rows = offset + reply.data.length;
      try {
        const total = reply.headers.get('x-pagination-total');
        if (total && /^\d{1,15}$/.test(total)) trace.reportedTotal = Number(total);
      } catch { /* 可选诊断不能遮住后续原始反证 */ }
    }
    observe(watch, reply.data, path === 'history_orders' ? 'history' : 'trades');
    if (orderSignal(reply.data) || (reply.status !== 200 && Array.isArray(reply.data) && reply.data.length)) {
      throw new OrderEvidence();
    }
    return { data: dataOf(reply), headers: reply.headers };
  }
  async function historyRows(path: 'history_orders' | 'history_trades', query: string, watch?: ReadWatch, timeoutMs?: number,
    trace?: EvidenceWatch['stopTrace']) {
    const reply = await historyReply(path, query, watch, timeoutMs, trace);
    const { data } = reply;
    // Some API v4 responses add pagination headers. A short body must not overrule contrary metadata.
    if (Array.isArray(data)) {
      const total = reply.headers.get('x-pagination-total');
      const limit = reply.headers.get('x-pagination-limit');
      const offset = reply.headers.get('x-pagination-offset');
      if ((total !== null && total !== String(data.length)) || (offset !== null && offset !== '0') ||
          (limit !== null && (!/^[1-9]\d*$/.test(limit) || Number(limit) <= data.length)) ||
          reply.headers.has('content-range')) {
        if (trace) trace.check = path === 'history_orders' ? 'order-page' : 'trade-page';
        if (data.length || (path === 'history_orders' && Number(total) > 0)) throw new OrderEvidence();
        throw new Error('CrossEx 历史分页信息与返回结果不符');
      }
    }
    return data;
  }
  // 仅限人工核实正成交。原号查无和委托历史仍走严格单页；每一页都先交同户及本单核反证。
  async function* manualTradeRows(symbol: string, from: number, to: number, watch: EvidenceWatch, peers: ReadBatch['capture']) {
    const trace = watch.stopTrace, deadline = Date.now() + 8000, monotonicDeadline = performance.now() + 8000;
    const timeLeft = () => Math.min(deadline - Date.now(), monotonicDeadline - performance.now());
    const filter = '&limit=' + HISTORY_LIMIT + '&from=' + from + '&to=' + to + '&symbol=' + encodeURIComponent(symbol);
    const reader: ReadBatch = {
      uid: watch.uid, record: watch.record, openOrdersDone() {},
      capture(data, trade) {
        try { peers(data, trade); } finally { observe(watch, data, 'trades'); }
      },
    };
    let total: number | null = null;
    for (let offset = 0; ; offset += HISTORY_LIMIT) {
      if (trace) trace.check = 'trade-read';
      const remaining = Math.floor(timeLeft());
      check(remaining > 0);
      const query = 'page=' + (1 + offset / HISTORY_LIMIT) + filter;
      const reply = await historyReply('history_trades', query, reader, Math.min(remaining, 4000), trace, offset);
      if (trace) trace.check = 'trade-fields';
      const page = rows(reply.data, HISTORY_LIMIT);
      if (trace) trace.check = 'trade-page';
      const h = parsePageHeaders(reply.headers), count = offset + page.length;
      total ??= h.total;
      // 即使 total 正好整页，也须读到短页；跨页的成交号由调用方在同一个集合中核重。
      check(timeLeft() > 0 && !h.headerInvalid && !h.hasContentRange && count <= MANUAL_TRADE_LIMIT &&
        (h.offset === null || h.offset === offset) && (h.limit === null || h.limit === HISTORY_LIMIT) &&
        (h.total === null || h.total === total) && (total === null || (total <= MANUAL_TRADE_LIMIT &&
          (page.length === HISTORY_LIMIT ? total >= count : total === count))), 'CrossEx 原号逐笔分页不完整');
      yield* page;
      if (trace) trace.check = 'trade-page';
      check(timeLeft() > 0, 'CrossEx 原号逐笔分页不完整');
      if (page.length < HISTORY_LIMIT) return;
    }
  }
  async function listReply(path: 'open_orders' | 'history_orders' | 'history_trades', query: string, watch?: ReadWatch,
    timeoutMs = 6000, allowUnparsed = false, auditMaker = false) {
    try {
      const reply = await request('GET', path, query, undefined, timeoutMs, allowUnparsed);
      observe(watch, reply.data, path === 'history_trades' ? 'trades' : 'orders');
      return { data: accountData(reply, auditMaker), headers: reply.headers };
    } finally {
      if (path === 'open_orders' && watch && 'capture' in watch) watch.openOrdersDone();
    }
  }
  const openList = async (watch: ReadWatch | undefined, auditMaker: boolean) => {
    const { data, headers } = await listReply('open_orders', '', watch, undefined, false, auditMaker);
    if (Array.isArray(data) && isTruncated(data.length, headers, 1000)) truncatedOpenOrders.add(data);
    return data;
  };
  // 余额读取失败时，列表里唯一的挂单若逐项符合正在跟踪的原单，就不是外部委托。仍不据此记账或授权下单。
  function ownLiveMaker(open: readonly Order[], watch: ReadWatch | undefined) {
    if (!watch || !('intent' in watch) || !watch.orderId || open.length !== 1) return false;
    try {
      const [order] = open;
      if (!order || order.terminal || order.id !== watch.orderId) return false;
      bound(watch, order, order.id);
      return true;
    } catch { return false; }
  }
  // A replacement key has not yet proved its UID. Do not accept anonymous rows
  // under that key until the sibling account response independently binds it.
  async function candidateAccount(watch: ReadWatch, auditMaker: boolean) {
    try {
      const [balance, open] = await Promise.allSettled([readBalance(auditMaker), request('GET', 'open_orders')]);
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
      if (Array.isArray(open.value.data) && isTruncated(open.value.data.length, open.value.headers, 1000)) {
        truncatedOpenOrders.add(open.value.data);
      }
      return [accountData(open.value, auditMaker), balance.value];
    } finally {
      if ('capture' in watch) watch.openOrdersDone();
    }
  }
  async function readPositions(auditMaker: boolean, onTruncated?: (rows: unknown[]) => void) {
    const reply = await request('GET', 'positions');
    const data = accountData(reply, auditMaker);
    if (Array.isArray(data) && isTruncated(data.length, reply.headers, 10_000)) {
      truncatedPositions.add(data);
      if (auditMaker) {
        onTruncated?.(data);
        throw new ReadFailure('CrossEx 列表不完整或格式异常', false, false, 'positions', 'pagination');
      }
    }
    return data;
  }
  async function readLeverage(symbols: readonly string[], required?: ReadonlySet<string>, auditPlan?: Plan) {
    const uniqueSyms = [...new Set(symbols)];
    async function query(symbols: string) {
      const reply = await request('GET', 'positions/leverage', 'symbols=' + symbols.split(',').map(encodeURIComponent).join(','));
      // Even a single-symbol lookup may repeat the other leg. Check both
      // before merging, falling back or losing a sibling to a timeout.
      const data = reply.data;
      if (auditPlan && isRecord(data) && reply.status !== 401 && reply.status !== 403) {
        for (const venue of ['GATE', auditPlan.short] as const) {
          const key = symbol(venue);
          if (!Object.hasOwn(data, key)) continue;
          const value = usable(() => amount(data[key], 'positive'));
          const target = venue === 'GATE' ? auditPlan.gateLeverage : auditPlan.shortLeverage;
          checkAccount(value && cmp(value, target) === 0,
            'positions/leverage ' + venue + (value ? ' 实际杠杆已变化' : ' 实时杠杆格式无效'), '实际杠杆已变化，请重新预览');
        }
      }
      return accountData(reply, !!auditPlan);
    }
    let result: Record<string, unknown>;
    try {
      const raw = await query(uniqueSyms.join(','));
      check(isRecord(raw));
      result = raw;
    } catch (error) {
      if (!required || (error instanceof ReadFailure && error.auth) || (auditPlan && error instanceof AccountDataError)) throw error;
      const reqList = uniqueSyms.filter(s => required.has(s));
      if (!reqList.length) return {};
      if (reqList.length === uniqueSyms.length) throw error;
      const raw = await query(reqList.join(','));
      check(isRecord(raw));
      result = raw;
    }
    // A missing map entry is not proof that the account uses the contract default.
    await collect(uniqueSyms.filter(k => !Object.hasOwn(result, k)).map(async k => {
      const mandatory = !required || required.has(k);
      try {
        const single = await query(k);
        if (isRecord(single) && Object.hasOwn(single, k)) {
          result[k] = single[k];
          return;
        }
        if (mandatory) checkAccount(false, '未取得 CrossEx positions/leverage 实时杠杆，请核对账户设置',
          '未能读取组合两腿实时杠杆，请刷新核对');
      } catch (error) {
        if (mandatory || (auditPlan && (error instanceof AccountDataError || (error instanceof ReadFailure && error.auth)))) throw error;
      }
    }));
    return result;
  }

  function command(ws: PrivateSocket | undefined, channel: 'place_order' | 'cancel_order',
    payload: Row | string, watch?: EvidenceWatch) {
    if (!ws) return;
    check(ws.uid === uid && watch && watch.uid === uid && beforeSubmit);
    const guard = () => {
      try { check(beforeSubmit() === undefined); }
      catch { throw new OrderRejected('CrossEx 临发校验失效，委托未发送'); }
    };
    // Gate 本地路由维持 750ms；跨所代理（Binance/OKX/Bybit/HL/Lighter）容忍至 1500ms（仍小于 2000ms 单腿上限）。
    const writing = watch.intent.venue === 'GATE'
      ? ws.request(channel, payload, guard)
      : ws.request(channel, payload, guard, 1500);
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
        if (!placing) throw cancelFailure(reply, result, watch.orderId, payload);
        if (orderSignal(data)) {
          watch.record([{ conflict: true }]);
          throw new OrderEvidence();
        }
        // 100004 (timeout) and 100007 (network error) are ambiguous even
        // when accompanied by a recognizable exchange error label.
        const refusal = orderRefusal(result, watch.intent.orderType === 'MARKET' ? undefined : watch.intent.tif);
        if (refusal && typeof result.code === 'string' &&
            ['100001', '100002', '100005', '100006'].includes(result.code) &&
            (absent(data) || (isRecord(data) && !Object.keys(data).length))) {
          throw new OrderRejected(refusal.message, refusal.fatal,
            (result.code === '100001' || result.code === '100005') && plainMiss(result, watch.intent.tif, true) &&
            Object.keys(reply).every(k => ['time', 'time_ms', 'channel', 'event', 'request_id', 'result', 'payload'].includes(k)), refusal.code);
        }
        throw new OrderEvidence();
      }
      if (!placing) auditCancel(watch, data, reply, result);
      return data;
    });
  }

  const adlOrder = (row: Row) => parseAdlOrder(row, id(uid));
  return {
    async marginSnapshot() {
      if ((this.readBackoff?.() ?? 0) > 0) throw new ReadFailure('全户巡检等待限频结束', false, true);
      check(!!uid, '缺少绑定账户');
      const at = Date.now();
      const [funds, holdings] = await Promise.allSettled([readBalance(false), readPositions(true)]);
      if (funds.status !== 'fulfilled') throw funds.reason;
      checkAccount(isRecord(funds.value), 'CrossEx 账户读取失败');
      const { user, initial, maintenance, imRate, mmRate, equity } = parseBalance(funds.value, uid);
      const snapshot = { at, equity, initialMargin: initial, maintenanceMargin: maintenance,
        initialMarginRate: imRate, maintenanceMarginRate: mmRate };
      if (holdings.status !== 'fulfilled') return { ...snapshot, positions: null };
      const fields: PositionFields = {
        positions: { GATE: '0', BINANCE: '0', OKX: '0' }, positionsBySymbol: {}, risksBySymbol: {}, risks: {},
        leverage: { GATE: '', BINANCE: '', OKX: '' },
      };
      try {
        parsePositions(fields, holdings.value, user, new Set(['*']), {}, false, true);
        return { ...snapshot, positions: fields.positionDetailsBySymbol ?? {} };
      } catch { return { ...snapshot, positions: null }; }
    },
    async adlRank(sym) {
      const info = parseSymbolInfo(sym);
      check(info && resolveTracked().includes(sym));
      const reply = await request('GET', 'adl_rank', 'symbol=' + encodeURIComponent(sym), undefined, 3000);
      if (reply.status !== 200 && reply.status !== 401 && reply.status !== 403) {
        throw new ReadFailure(`排名接口返回 HTTP ${reply.status}`, false, transientReadStatus(reply.status), reply.source, 'http');
      }
      const data = dataOf(reply);
      // Gate's schema and SDKs declare one object, while its sample response is an array.
      const [row] = isRecord(data) ? [data] : rows(data, 1);
      if (!row) return null;
      check(cleanMakerFields(row), '排名响应带错误标记');
      check(row.user_id === id(uid), '排名响应的账户与专户不符');
      check(row.symbol === sym, '排名响应的合约与请求不符');
      const { crossex_adl_rank: internal, exchange_adl_rank: exchange } = row;
      const ranks: Partial<Record<Venue, string[]>> = {
        GATE: ['1', '2', '3', '4', '5'], BINANCE: ['4', '3', '2', '1', '0'],
        OKX: ['5', '4', '3', '2', '1', '0'], BYBIT: ['5', '4', '3', '2', '1', '0'],
      };
      const scale = ranks[info.venue];
      check(typeof internal === 'string' && /^[1-5]$/.test(internal), '内部排名档位无效');
      check(typeof exchange === 'string' && (scale ? scale.includes(exchange) : /^\d{1,3}$/.test(exchange)), '上游排名档位无效');
      return { symbol: sym, internal, exchange, highest: exchange === scale?.[0] };
    },
    async adlOrders(from, to, symbols) {
      check(Number.isSafeInteger(from) && Number.isSafeInteger(to) && from > 0 && to >= from && to - from <= 86_400_000);
      const owner = id(uid);
      const mergeOrders = (lists: AdlOrder[][]) => {
        const byId = new Map<string, AdlOrder>();
        for (const chunk of lists) {
          for (const o of chunk) {
            const prev = byId.get(o.id);
            if (prev) {
              check(prev.symbol === o.symbol && prev.side === o.side && prev.at === o.at &&
                prev.created === o.created && cmp(prev.filled, o.filled) === 0);
            } else {
              byId.set(o.id, o);
            }
          }
        }
        return [...byId.values()];
      };
      const fetchRange = async (wFrom: number, wTo: number, targetSym: string | undefined, budget: { left: number }): Promise<AdlOrder[]> => {
        const symParam = targetSym ? `&symbol=${encodeURIComponent(targetSym)}` : '';
        const reply = await request('GET', 'history_orders',
          `attributes=ADL&from=${wFrom}&to=${wTo}&page=1&limit=${HISTORY_LIMIT}${symParam}`, undefined, 3000);
        const list = rows(dataOf(reply), HISTORY_LIMIT);
        if (isTruncated(list.length, reply.headers, HISTORY_LIMIT)) {
          if (wTo - wFrom >= 2 && budget.left >= 2) {
            budget.left -= 2;
            const innerTs: number[] = [];
            for (const row of list) {
              if (!isRecord(row)) continue;
              const ts = usable(() => timestamp(row.create_time));
              if (ts !== undefined && ts > wFrom && ts < wTo) innerTs.push(ts);
            }
            let pivot = Math.floor((wFrom + wTo) / 2);
            if (innerTs.length > 0) {
              innerTs.sort((a, b) => a - b);
              const candidate = innerTs[Math.floor(innerTs.length / 2)]!;
              if (candidate > wFrom && candidate < wTo) pivot = candidate;
            }
            // Overlap at pivot so half-open [from, to) or second-rounded APIs never drop boundary orders (L093).
            const [left, right] = await Promise.all([
              fetchRange(wFrom, pivot, targetSym, budget),
              fetchRange(pivot, wTo, targetSym, budget),
            ]);
            return mergeOrders([left, right]);
          }
          check(false);
        }
        const parsed: AdlOrder[] = [];
        for (const row of list) {
          if (targetSym) {
            check(isRecord(row) && typeof row.symbol === 'string' && /^[A-Z]+_[A-Z]+_\S+_[A-Z0-9]+$/.test(row.symbol) && row.user_id === owner);
            if (row.symbol !== targetSym) continue;
          }
          parsed.push(adlOrder(row));
        }
        check(new Set(parsed.map(o => o.id)).size === parsed.length);
        return parsed;
      };
      let orders: AdlOrder[];
      if (symbols?.length) {
        const uniqueSyms = [...new Set(symbols)];
        check(uniqueSyms.every(s => typeof s === 'string' && Boolean(parseSymbolInfo(s))));
        const perSym = await Promise.all(uniqueSyms.map(sym => fetchRange(from, to, sym, { left: 6 })));
        orders = mergeOrders(perSym);
      } else {
        orders = await fetchRange(from, to, undefined, { left: 6 });
      }
      check(orders.every(o => o.created >= from && o.created <= to) && new Set(orders.map(o => o.id)).size === orders.length);
      return orders;
    },
    async adlDetail(orderId) {
      const reply = await detail(id(orderId), undefined, 3000);
      check(reply && isRecord(reply.data));
      const order = adlOrder(reply.data);
      check(order.id === orderId);
      return order;
    },
    async adlAccount(opts) {
      const allowStale = Boolean(opts?.allowStaleOpen);
      try {
        const account = await this.account(undefined, undefined, {
          ...(opts?.skipLeverage ? { skipLeverage: true } : {}),
          ...(allowStale ? { allowTerminalRisk: true } : {}),
        });
        const positions = adlPositions(account, uid, resolveTracked(), allowStale);
        return { account, positions };
      } catch (error) {
        if (allowStale && error instanceof TerminalOpenOrdersError) {
          if (!completeOpenOrderList(error.openOrders) || !error.riskSnapshot) {
            throw new AccountDataError('CrossEx 挂单列表不完整或含非追踪合约，无法核实滞留终态单');
          }
          // L234: Validate sibling positions from the exact same read before allowing stale-open retry.
          const positions = adlPositions(error.riskSnapshot, uid ?? error.uid, resolveTracked(), true);
          adlTerminalSnapshots.set(error, { account: error.riskSnapshot, positions });
        }
        throw error;
      }
    },
    readBackoff: () => Math.max(0, (limitedUntil.get(key) ?? 0) - Date.now()),
    async account(watch, expected, opts) {
      bound(watch);
      const at = Date.now();
      const requestOrder = ++nextAccountRequest;
      const portfolio = opts && portfolioReads.get(opts);
      const closeAudit = expected?.closeAudit && canRestoreClose(expected.plan) ? expected.closeAudit : undefined;
      const auditMaker = !!expected && ((splitKoruOpen(expected.plan) && usesKoruOpenRecovery(expected.plan)) ||
        closeAudit === 'restore');
      const skipLev = Boolean(opts?.skipLeverage && !expected);
      const allowTerminalRisk = Boolean(opts?.allowTerminalRisk && !expected);
      const leverageSyms = resolveTracked();
      const requiredLevs = resolveRequired();
      // 单组配对核实也须读取完整原始列表，不能在核对归属前过滤掉其他合约。
      // 仅有明确组合上下文时才投影其他组的份额，完整读取本身不授权扣减。
      const fullAccount = !!portfolio || opts?.requireComplete === true;
      const trackedSet = new Set(fullAccount || isWildcardTracked() ? ['*'] : leverageSyms);
      const candidate = watch && !uid;
      const orders = candidate ? undefined : openList(watch, auditMaker);
      const funds = candidate ? undefined : readBalance(auditMaker);
      const accountReads = candidate ? candidateAccount(watch, auditMaker) : collect([orders!, funds!]);
      const owner = uid ?? watch?.uid;
      let truncated: unknown[] | undefined;
      const holdings = readPositions(auditMaker, rows => { truncated = rows; });
      const levels = skipLev
        ? Promise.resolve<Record<string, unknown>>({})
        : readLeverage(leverageSyms, requiredLevs, auditMaker ? expected.plan : undefined);
      const [pair, positions, leverage] = await collect([accountReads, holdings, levels]).catch(async error => {
        if (!(error instanceof ReadFailure && error.transient) || candidate) throw error;
        // The full parser cannot run on a partial read. Preserve independent vetoes from
        // successful siblings, even when the failed GET finishes first.
        const [open, balance, positions, limits] = await Promise.allSettled([orders!, funds!, holdings, levels]);
        const veto: ReadVeto = {
          risks: {},
          onlyBalanceMissing: balance.status === 'rejected' && open.status === 'fulfilled' &&
            positions.status === 'fulfilled' && limits.status === 'fulfilled',
        };
        if (open.status === 'fulfilled') {
          check(Array.isArray(open.value), 'CrossEx 仍有挂单，请先核对');
          if ((expected || portfolio) && truncatedOpenOrders.has(open.value)) {
            throw new ReadFailure('CrossEx 列表不完整或格式异常', false, false, 'open_orders', 'pagination');
          }
          if (open.value.length) {
            check(auditMaker || portfolio, 'CrossEx 仍有挂单，请先核对');
            const orders = readList(open.value, id(uid), 999, parseOrder, trackedSet);
            check(orders.length === open.value.length, 'CrossEx 仍有挂单，请先核对');
            const retained = portfolio ? portfolio.orders(orders, id(uid)) : orders;
            check(!retained.length || (auditMaker && ownLiveMaker(retained, watch)), 'CrossEx 仍有挂单，请先核对');
          }
        }
        if (balance.status === 'fulfilled') {
          const b = balance.value;
          checkAccount(isRecord(b), 'CrossEx accounts 响应格式无效');
          const { user, equity, initial, maintenance, available, openBlocked } = parseBalance(b, uid);
          veto.available = available;
          if (auditMaker || closeAudit === 'reduce') {
            veto.assetIssue = inspectAccountAssets(b, user, equity, initial, maintenance, veto).assetIssue;
            const block = openBlocked ?? (cmp(available, '0') <= 0 ? 'CrossEx accounts.available_margin 不足' : '');
            if (block) veto.assetIssue = { retryable: false, reason: block + (veto.assetIssue ? '，' + veto.assetIssue.reason : '') };
          } else {
            if (openBlocked) throw new AccountDataError(openBlocked);
            checkAccount(cmp(available, '0') > 0, 'CrossEx accounts.available_margin 不足');
          }
        }
        if (portfolio && positions.status === 'fulfilled' && Array.isArray(positions.value) && truncatedPositions.has(positions.value)) {
          throw new ReadFailure('CrossEx 列表不完整或格式异常', false, false, 'positions', 'pagination');
        }
        if (positions.status === 'fulfilled' && expected) {
          const p = expected.plan;
          const pairCfg = resolvePair(p);
          const project = (observed: PositionFields) => {
            if (!portfolio) return;
            const result = portfolio.positions(observed, id(uid));
            observed.positions = result.positions;
            observed.positionsBySymbol = result.positionsBySymbol;
            veto.peerPositionsBySymbol = result.peerPositionsBySymbol;
          };
          if (isLegacyKoruPair(pairCfg)) {
            const leverage = { GATE: p.gateLeverage, BINANCE: p.shortLeverage, OKX: p.shortLeverage };
            const observed: PositionFields = {
              positions: { GATE: '0', BINANCE: '0', OKX: '0' }, positionsBySymbol: {}, leverage,
              risks: veto.risks, risksBySymbol: {},
            };
            veto.positions = parsePositions(observed, positions.value, id(uid), trackedSet,
              { [symbol('GATE')]: p.gateLeverage, [symbol(p.short)]: p.shortLeverage }, auditMaker, !!portfolio).identities;
            project(observed);
            for (const v of LEGACY_VENUES) {
              if (veto.peerPositionsBySymbol?.[symbol(v)] && observed.positions[v] === '0') delete veto.positions[v];
            }
            if (auditMaker) {
              veto.positionVersion = Object.keys(veto.positions).length
                ? createHash('sha256').update(JSON.stringify(LEGACY_VENUES.map(v => veto.positions![v]))).digest('hex')
                : 'flat';
            }
            for (const v of LEGACY_VENUES) {
              check(cmp(observed.positions[v], expected.owned[v]) === 0, '实际持仓与本模块成交不符，禁止操作外部仓位');
              if (portfolio && v !== 'GATE' && v !== p.short && veto.peerPositionsBySymbol?.[symbol(v)]) continue;
              const max = observed.positionMaxLeverage?.[v];
              check(max === undefined || (max !== null && cmp(max, leverage[v]) >= 0));
              const tiers = observed.risks[v];
              check(!tiers || tiers.some(tier => cmp(tier.leverage, leverage[v]) >= 0));
            }
            check(Object.entries(observed.positionsBySymbol!).every(([sym, qty]) => isLegacySym(sym) || qty === '0'));
          } else {
            const levA = p.legALeverage ?? p.gateLeverage, levB = p.legBLeverage ?? p.shortLeverage;
            const symLevs: Record<string, string> = { [pairCfg.legA.symbol]: levA, [pairCfg.legB.symbol]: levB };
            veto.risksBySymbol = {};
            const observed: PositionFields = {
              positions: { GATE: '0', BINANCE: '0', OKX: '0' }, positionsBySymbol: {},
              leverage: { GATE: p.gateLeverage, BINANCE: p.shortLeverage, OKX: p.shortLeverage },
              risks: veto.risks, risksBySymbol: veto.risksBySymbol,
            };
            parsePositions(observed, positions.value, id(uid), trackedSet, symLevs, false, !!portfolio);
            project(observed);
            const expectedMap = ownedSymbolMap(expected.owned, expected.ownedBySymbol);
            const checkSyms = new Set([...Object.keys(expectedMap), ...Object.keys(observed.positionsBySymbol!), pairCfg.legA.symbol, pairCfg.legB.symbol]);
            for (const sym of checkSyms) {
              check(cmp(observed.positionsBySymbol![sym] ?? '0', expectedMap[sym] ?? '0') === 0, '实际持仓与本模块成交不符，禁止操作外部仓位');
            }
            for (const [sym, lev] of [[pairCfg.legA.symbol, levA], [pairCfg.legB.symbol, levB]] as const) {
              const max = observed.positionMaxLeverageBySymbol?.[sym];
              check(max === undefined || (max !== null && cmp(max, lev) >= 0));
              const tiers = observed.risksBySymbol?.[sym];
              check(!tiers || tiers.some(tier => cmp(tier.leverage, lev) >= 0));
            }
          }
        }
        if (expected && limits.status === 'fulfilled') {
          const p = expected.plan;
          const pairCfg = resolvePair(p);
          if (isLegacyKoruPair(pairCfg)) {
            check(cmp(amount(limits.value[symbol('GATE')]), p.gateLeverage) === 0 &&
              cmp(amount(limits.value[symbol(p.short)]), p.shortLeverage) === 0, '实际杠杆已变化，请重新预览');
          } else {
            const levA = p.legALeverage ?? p.gateLeverage, levB = p.legBLeverage ?? p.shortLeverage;
            check(cmp(amount(limits.value[pairCfg.legA.symbol]), levA) === 0 &&
              cmp(amount(limits.value[pairCfg.legB.symbol]), levB) === 0, '实际杠杆已变化，请重新预览');
          }
        }
        const failure = veto.assetIssue && !veto.assetIssue.retryable
          ? new ReadFailure('CrossEx 返回数据缺失或异常，无法确认结果', false, false, 'accounts', 'asset') : error;
        if (failure !== error) veto.failedRead = { source: error.source, reason: error.reason, transient: error.transient };
        readVetoes.set(failure, veto);
        throw failure;
      }).catch(async error => {
        // 审计可能在 parseAccount 前拒绝。等并发读取全部结束，仍须以同次账户回包核实归属。
        const [funding, rows] = await Promise.allSettled([funds, holdings]);
        if (funding.status === 'fulfilled') {
          keepPositionVetoes(error, at, owner, funding.value, rows.status === 'fulfilled' ? rows.value : truncated);
        }
        throw error;
      });
      const [open, balance] = pair as unknown[];
      let account: Account;
      try {
        account = parseAccount(at, uid ?? watch?.uid, balance, positions, open, leverage, trackedSet, requiredLevs, auditMaker, skipLev,
          allowTerminalRisk, fullAccount, closeAudit === 'reduce');
      } catch (error) {
        keepPositionVetoes(error, at, owner, balance, positions);
        if (error instanceof TerminalOpenOrdersError) {
          if (error.riskSnapshot) makerBases.get(error.riskSnapshot)!.requestOrder = requestOrder;
          if (watch) capturedLists.set(error.openOrders, watch);
          if (error.riskSnapshot && Array.isArray(positions)) positionRows.set(error.riskSnapshot, positions);
        }
        throw error;
      }
      makerBases.get(account)!.requestOrder = requestOrder;
      if (watch) capturedLists.set(account.openOrders, watch);
      if (Array.isArray(positions)) positionRows.set(account, positions);
      uid = account.uid;
      return account;
    },
    async history(watch) {
      bound(watch);
      const trackedSet = new Set(resolveTracked());
      // A bounded display window only. An absent row here cannot settle an outstanding order.
      const query = 'page=1&limit=' + HISTORY_LIMIT;
      const [orderReply, tradeReply] = await collect([
        listReply('history_orders', query, watch, 4000),
        listReply('history_trades', query, watch, 4000),
      ]) as [{ data: unknown; headers: Headers }, { data: unknown; headers: Headers }];
      const rawOrders = rows(orderReply.data, HISTORY_LIMIT);
      const rawTrades = rows(tradeReply.data, HISTORY_LIMIT);
      // Only a display read may accept independently numbered contracts.
      // Preserve the stricter checks for pending-order evidence and open lists.
      const displayKey = watch ? undefined : historyRowKey;
      const result = {
        orders: readRows(rawOrders, uid, parseOrder, trackedSet, displayKey),
        trades: readRows(rawTrades, uid, parseTrade, trackedSet, displayKey),
        ordersTruncated: isTruncated(rawOrders.length, orderReply.headers, HISTORY_LIMIT),
        tradesTruncated: isTruncated(rawTrades.length, tradeReply.headers, HISTORY_LIMIT),
      };
      if (watch) {
        capturedLists.set(result.orders, watch);
        capturedLists.set(result.trades, watch);
      }
      return result;
    },
    async accountFees() {
      return parseAccountFees(dataOf(await request('GET', 'fee', '', undefined, 4000)));
    },
    async fundingPage(from, to, page, closedSymbol, mode) {
      const info = closedSymbol && parseSymbolInfo(closedSymbol);
      check(Number.isSafeInteger(from) && Number.isSafeInteger(to) && from > 0 && from < to &&
        Number.isInteger(page) && page > 0 && page <= 8 && (closedSymbol === undefined || (info && isTradingSymbol(info.venue, closedSymbol))));
      const query = (closedSymbol ? 'symbol=' + encodeURIComponent(closedSymbol) : 'statement_type=FUNDING_FEE') +
        `&from=${from}&to=${to}&page=${page}&limit=1000`;
      const reply = await request('GET', closedSymbol ? 'history_positions' : 'account_book', query, undefined, 4000, false, mode);
      const list = rows(dataOf(reply), 1000);
      for (const row of list) {
        // 历史持仓的 user_id 为可选字段，缺失的行由归属校验明确排除。资金流水必须有同户凭证。
        if (mode === 'display' && closedSymbol && row.user_id == null) continue;
        check(id(row.user_id) === uid);
      }
      return { rows: list, headers: parsePageHeaders(reply.headers) };
    },
    async historyPage<K extends HistoryKind>(kind: K, venue: Venue, page: number, symbolOverride?: string,
      onRows?: (rows: unknown) => void) {
      check(kind === 'orders' || kind === 'trades', 'CrossEx 历史类型无效');
      check(VENUES.includes(venue), 'CrossEx 场所参数无效');
      check(Number.isInteger(page) && page >= 1 && page <= 10_000, 'CrossEx 分页参数无效');
      const targetSym = symbolOverride ?? (isLegacyVenue(venue) ? symbol(venue) : undefined);
      check(targetSym && parseSymbolInfo(targetSym)?.venue === venue, 'CrossEx 合约参数无效');
      // Never attach watch here so paginated browsing cannot block settlement or overflow MAX_ALIASES.
      const path = kind === 'orders' ? 'history_orders' : 'history_trades';
      const query = `symbol=${encodeURIComponent(targetSym)}&page=${page}&limit=${HISTORY_LIMIT}`;
      const reply = await listReply(path, query, undefined, 4000, true);
      onRows?.(reply.data);
      const rawRows = rows(reply.data, HISTORY_LIMIT);
      const headers = parsePageHeaders(reply.headers);
      if (kind === 'orders') {
        const parsed = readVenueRows(rawRows, uid, venue, parseOrder, targetSym);
        return { ...parsed, rawCount: rawRows.length, headers } as HistoryPageReply<K extends 'orders' ? Order : Trade>;
      }
      const parsed = readVenueRows(rawRows, uid, venue, parseTrade, targetSym);
      return { ...parsed, rawCount: rawRows.length, headers } as HistoryPageReply<K extends 'orders' ? Order : Trade>;
    },
    async openAdl(symbols, onOrder, lost, signal, onCommon) {
      const owner = id(uid), tracked = resolveTracked();
      check(symbols.length === 2 && symbols[0] !== symbols[1] && symbols.every(s => tracked.includes(s)));
      const ws = await openPrivate({ key, secret }, owner, [...symbols], (_, row) => {
        if (row.attribute === 'ADL') onOrder(row);
        else if (row.attribute === 'COMMON') onCommon?.(row);
      }, lost, socket, 'orders-only', signal);
      return { uid: ws.uid, close: ws.close, get alive() { return ws.alive; } };
    },
    async openMaker(notify, lost) {
      const owner = id(uid);
      const tracked = resolveTracked();
      const ws = await openPrivate({ key, secret }, owner, tracked, notify, lost, socket);
      return { ws, prices: executionPrices(socket, tracked) };
    },
    async place(intent, watch, ws, dividendNative) {
      try {
        check(isTradingVenue(intent.venue));
        validIntent(intent);
        // 仅限制新单。旧版委托仍能按原号查询和撤单，除息专用原生标识来自服务端授权。
        if (intent.venue === 'HYPERLIQUID') {
          const info = parseSymbolInfo(intentSymbol(intent));
          check(info?.quote === 'USDC' && !isMarketOrder(intent) && intent.text.startsWith('cx-'));
          if (dividendNative !== 'xyz:' + info.base) {
            const px = new Decimal(intent.price);
            check((intent.tif === 'IOC' || intent.tif === 'POC') && (px.isInteger() || px.sd() <= 5)
              && px.dp() <= 6 && px.mul(intent.qty).lte(HL_MAX_NOTIONAL));
          }
        }
        if (isIncrementalOrder(intent)) check(id(uid) && beforeSubmit);
      } catch { throw new OrderRejected('CrossEx 委托参数不合法，委托未发出'); }
      bound(watch, intent);
      const { side, qty, price, text, reduceOnly } = intent;
      const targetSym = intentSymbol(intent);
      const payload: Row = isMarketOrder(intent)
        ? { symbol: targetSym, text, side, qty, type: 'MARKET', time_in_force: 'IOC', position_side: 'NONE', reduce_only: reduceOnly }
        : { symbol: targetSym, text, side, qty, price, type: 'LIMIT', time_in_force: intent.tif ?? 'FOK', position_side: 'NONE', reduce_only: reduceOnly };
      const sent = isIncrementalOrder(intent) ? command(ws, 'place_order', payload, watch) : undefined;
      const result = await (sent ?? post('orders', { ...payload, reduce_only: String(reduceOnly) }, watch));
      try {
        check(isRecord(result) && result.text === text && absent(result.label) && absent(result.error));
        const orderId = id(result.order_id);
        if (sent && watch?.observeFilledAck && result.state === 'FILLED' && watch.orderId === orderId) {
          const report = usable(() => pushedOrder(result, watch));
          if (report && cleanMakerReport(report)) watch.observeFilledAck(report);
        }
        return orderId;
      } catch { throw new OrderEvidence(); }
    },
    async cancel(intent, orderId, watch, ws) {
      validIntent(intent);
      check(!isMarketOrder(intent) && isMakerTif(intent.tif) && id(uid) && beforeSubmit, 'CrossEx 仅可撤销本任务的挂单');
      bound(watch, intent, orderId);
      const sent = command(ws, 'cancel_order', id(orderId), watch);
      if (sent) { await sent; return; }
      const { status, data } = await request('DELETE', 'orders/' + id(orderId), '', undefined, LIVE_LEG_TIMEOUT);
      observe(watch, data, 'exact');
      if (status === 429 || status >= 500) {
        if (orderSignal(data)) throw new OrderEvidence();
        throw new Error('CrossEx 写入结果未知，请按原请求核对');
      }
      if (watch?.orderId === orderId && [400, 404, 422].includes(status) && isRecord(data) &&
          data.label === 'TRADE_ORDER_NOT_FOUND_ERROR' &&
          Object.keys(data).every(k => k === 'label' || (k === 'message' && typeof data.message === 'string'))) {
        throw new CancelReplyError('not-found');
      }
      if (status === 401 || status === 403) throw new CancelReplyError('auth');
      if (status !== 200) throw new OrderEvidence();
      if (!isRecord(data) || data.order_id !== orderId || data.text !== intent.text || !absent(data.label) || !absent(data.error)
        || (data.user_id != null && data.user_id !== uid) || paramConflict(data, intent, false)) {
        watch?.record([{ conflict: true, identityConflict: true }]);
        throw new OrderEvidence();
      }
      auditCancel(watch, data);
    },
    async settledTrades(order, watch, peers) {
      const trace = watch.stopTrace;
      validIntent(order);
      bound(watch, order, order.id);
      const owner = id(uid), symbol = intentSymbol(order);
      check(cleanReviewReport(order) && order.terminal && order.status === 'FILLED' && order.filled === order.qty && id(order.id) &&
        Number.isSafeInteger(order.at) && order.at > PROOF_GUARD_MS && order.at <= Date.now() + 1000);
      const from = order.at - PROOF_GUARD_MS, to = Math.min(Date.now(), order.at + PROOF_GUARD_MS);
      const seen = new Set<string>(), result: Trade[] = [];
      if (trace) trace.matched = 0;
      for await (const row of manualTradeRows(symbol, from, to, watch, peers)) {
        if (trace) trace.check = 'trade-identity';
        check(row.user_id === owner && row.symbol === symbol && cleanMakerFields(row) &&
          contractInfo(row, owner, new Set([symbol]))?.venue === order.venue);
        if (trace) trace.check = 'trade-fields';
        const trade = parseTrade(row, order.venue, symbol);
        if (trace && trade.orderId) trace.check = seen.has(trade.id) ? 'trade-duplicate' : 'trade-window';
        check(trade.orderId && trade.at >= from && trade.at <= to && !seen.has(trade.id));
        seen.add(trade.id);
        if (trade.orderId !== order.id && !mentionsOrderText(row, order.text)) continue;
        if (trace) trace.check = 'trade-identity';
        const { seen: facts, conflict } = classify(watch, [{ row, trade: true }]);
        check(!conflict && facts.length === 1 && facts[0].verifiedTrade && trade.orderId === order.id);
        result.push(trade);
        if (trace) trace.matched = result.length;
      }
      return result;
    },
    async subscribe(owner, notify, lost) {
      check(id(uid) === owner, 'CrossEx 私有推送账户不符');
      return subscribePrivate({ key, secret }, owner, resolveTracked(), notify, lost, socket);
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
        if (watch?.stopTrace) watch.stopTrace.check = 'order-history';
        const query = 'text=' + intent.text + (orderId == null ? '' : '&order_id=' + orderId);
        const history = await historyRows('history_orders', query, watch, timeout, watch?.stopTrace);
        check(Array.isArray(history));
        if (history.length === 0) return null;
        if (history.length !== 1) throw new OrderEvidence();
        data = history[0];
      }
      if (watch?.stopTrace) watch.stopTrace.check = 'order-fields';
      try {
        if (isGenericBatchOrder(intent.text)) {
          check(isRecord(data) && orderUid(data, id(uid ?? watch?.uid), intent, reply ? 'detail' : 'history') === 'ok');
        }
        const order = matchOrder(data, intent, uid, orderId);
        if (uid && order.status === 'CANCELLED' && order.filled !== '0' && order.filled !== order.qty &&
            isGenericBatchOrder(intent.text) && !isMarketOrder(intent) && cleanMakerReport(order)) partialCancels.set(order, uid);
        if (uid && isRecord(data) && isGenericHedgeText(intent.text) && order.terminal && order.filled === '0' &&
            data.type === 'LIMIT' && (data.time_in_force === 'IOC' || data.time_in_force === 'FOK') &&
            (data.attribute == null || data.attribute === 'COMMON') && (absent(data.position_mode) || data.position_mode === 'SINGLE') &&
            !paramConflict(data, intent, false) && routerFailure(data)) routerFailures.add(order);
        return order;
      }
      catch { throw new OrderEvidence(); }
    },
    async koruConflictTrades(order, sentAt, watch, batch) {
      const { intent } = watch;
      const user = id(uid), sym = intentSymbol(intent);
      bound(watch, intent, order.id);
      check(batch.uid === user && accountOrderChecks.get(order) === true && isKoruRepairIntent(intent) &&
        order.text === intent.text && order.terminal && order.filled !== '0' &&
        Number.isSafeInteger(sentAt) && sentAt > 0 && sentAt <= order.at && order.at <= Date.now());
      const from = sentAt - PROOF_GUARD_MS, to = Date.now();
      const fills: Trade[] = [], seen = new Set<string>();
      for await (const row of manualTradeRows(sym, from, to, watch, (data, trade) => batch.capture(data, trade))) {
        check(row.user_id === user && row.symbol === sym && contractInfo(row, user)?.venue === intent.venue);
        const fill = parseTrade(row, intent.venue, sym);
        check(fill.orderId && fill.text && fill.at >= from && fill.at <= to && !seen.has(fill.id));
        seen.add(fill.id);
        if (fill.text !== intent.text && fill.orderId !== order.id) continue;
        check(fill.text === intent.text && fill.orderId === order.id && fill.side === intent.side &&
          fill.at >= sentAt && fill.at <= order.at && !paramConflict(row, intent, true) && cleanMakerFields(row) &&
          (absent(row.attribute) || row.attribute === 'COMMON') && (absent(row.position_mode) || row.position_mode === 'SINGLE') &&
          (intent.side === 'BUY' ? cmp(fill.price, intent.price) <= 0 : cmp(fill.price, intent.price) >= 0));
        fills.push(fill);
      }
      return fills;
    },
    async proveMissing(intent, sentAt, watch, purpose) {
      validIntent(intent);
      const handoff = purpose === 'unknown-ioc-handoff';
      const allowMissing = (intent.tif ?? 'FOK') === 'FOK'
        || (intent.tif === 'IOC' && isRebalanceOrderText(intent.text) && !isAdlRebalanceOrderText(intent.text));
      if (handoff) check(isGenericLimitIoc(intent) && watch && !watch.orderId, '仅可人工核对未受理的通用限价 IOC 对冲');
      else check(!isMarketOrder(intent) && !isAdlRebalanceOrderText(intent.text) && allowMissing, 'CrossEx 仅限双 FOK 执行查无归档');
      bound(watch, intent);
      const user = id(uid);
      const clock = proofClock(sentAt, handoff);
      clock();
      if (await detail(intent.text, watch)) throw new OrderEvidence();
      // 人工交接另有三次不限日期的原号查询。这里固定查发送窗口，不以空读认定 IOC 未创建。
      const from = sentAt - PROOF_GUARD_MS, to = sentAt + PROOF_GUARD_MS;
      const page = 'page=1&limit=' + HISTORY_LIMIT + '&from=' + from;
      const orders = await historyRows('history_orders', page + '&to=' + (handoff ? to : clock()) + '&text=' + intent.text, watch);
      check(Array.isArray(orders), 'CrossEx 委托历史不完整');
      if (orders.length) throw new OrderEvidence();
      clock();
      const trades = await historyRows('history_trades', page + '&to=' + to + '&symbol=' + encodeURIComponent(intentSymbol(intent)), watch);
      excludeTrades(trades, intent, user, from, to);
      clock();
    },
    async setLeverage(venue, leverage, symbolOverride?: string) {
      if (!isTradingVenue(venue) || typeof leverage !== 'string' || !/^[1-9]\d{0,2}$/.test(leverage)) {
        throw new OrderRejected('CrossEx 杠杆参数无效');
      }
      const targetSym = symbolOverride ?? (isLegacyVenue(venue) ? symbol(venue) : undefined);
      if (!targetSym || !isTradingSymbol(venue, targetSym)) {
        throw new OrderRejected('CrossEx 合约参数无效');
      }
      const result = await post('positions/leverage', { symbol: targetSym, leverage });
      check(isRecord(result) && result.symbol === targetSym && amount(result.leverage) === leverage,
        'CrossEx 杠杆变更回执与请求不符，请核对实时杠杆');
    },
  };
}
