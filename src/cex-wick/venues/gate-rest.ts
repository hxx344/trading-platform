// Gate APIv4 USDT Futures REST client (public market metadata/depth + signed trading/account/leverage).
// Reuses src/vendor/gate.mjs HMAC-SHA512 signing, src/live/http.ts bounded exchange(), and decimal bigints (L208).
import { VenueError, type VenueErrorKind } from '../../connector.ts';
import { add, cmp, decimal, fromUnits, isMultiple, isZero, mul, sub, units } from '../../decimal.ts';
import { exchange, isRecord, type FetchLike, type HttpReply } from '../../live/http.ts';
import { EXCLUDED_NATIVE_BASES, isKnownEquityTicker } from '../../live/native-symbols.ts';
import { describe, identifier, list, record, ShapeError } from '../../live/values.ts';
import { gateAuthHeaders } from '../../vendor/gate.mjs';
import {
  CatchVenueOrderError,
  parseDecimalFlexible,
  scrubVenueText,
  type CatchVenueOrderErrorOptions,
  type VenueAccountBalance,
  type VenueBatchOrderResult,
  type VenueContractSummary,
  type VenueDepth,
  type VenueLimitOrderRequest,
  type VenueMarketOrderRequest,
  type VenueModifyOrderRequest,
  type VenueOpenOrderSummary,
  type VenueOrderReport,
  type VenueOrderStatus,
  type VenuePositionRow,
  type VenuePremiumIndex,
  type VenueTicker24h,
} from './types.ts';

export const GATE_HOST = 'https://api.gateio.ws';
const GATE_PREFIX = '/api/v4/futures/usdt';
const RULE_TTL_MS = 30_000;
const DEFAULT_TIMEOUT_MS = 8_000;
const MAX_OPEN_ORDER_PAGES = 20;
const PAGE_SIZE = 100;
const GATE_SYMBOL_RE = /^([A-Z0-9]{1,24})_USDT$/;
const CANONICAL_SYMBOL_RE = /^([A-Z0-9]{1,24})USDT$/;
const MULTIPLIER_PREFIX_RE = /^(?:10{3,7}|1M)([A-Z0-9]+)$/;
const PRODUCT_SCALE = 10n ** 36n;
const PRODUCT_DIGITS = 36;
const ONE = 10n ** 18n;

export interface GateCredentials {
  apiKey: string;
  apiSecret: string;
}

export interface GateAccountVerified {
  userId: string;
  inDualMode: boolean;
  isUnified: boolean;
  availableBalance: string;
  totalWalletBalance: string;
  totalMarginBalance: string;
  totalInitialMargin: string | null;
  totalPositionInitialMargin: string | null;
  totalOpenOrderInitialMargin: string | null;
  receivedAt: number;
}

export class GateAccountDenied extends Error {}

const GATE_DENIED_LABELS = new Set([
  'INVALID_CREDENTIALS', 'INVALID_KEY', 'INVALID_SIGNATURE', 'IP_FORBIDDEN',
  'FORBIDDEN', 'ACCOUNT_LOCKED', 'READ_ONLY',
]);

const GATE_NOT_FOUND_LABELS = new Set(['ORDER_NOT_FOUND']);
const GATE_MISSING_FINISH_LABELS = new Set(['ORDER_NOT_FOUND', 'ORDER_FINISHED', 'ORDER_CLOSED']);
const GATE_POC_LABELS = new Set(['POC_FILL', 'ORDER_POC_IMMEDIATE', 'POST_ONLY_REJECT', 'ORDER_WOULD_TAKE']);
const GATE_MARGIN_LABELS = new Set([
  'INSUFFICIENT_AVAILABLE', 'USER_BALANCE_NOT_ENOUGH', 'MARGIN_NOT_ENOUGH', 'BALANCE_NOT_ENOUGH',
]);
const GATE_LEVERAGE_LABELS = new Set(['LEVERAGE_TOO_HIGH', 'RISK_LIMIT_EXCEEDED']);
const GATE_TRANSIENT_LABELS = new Set([
  'TOO_MANY_REQUESTS', 'TOO_BUSY', 'INTERNAL', 'SERVER_ERROR', 'INTERNAL_SERVER_ERROR', 'SERVER_TIMEOUT',
]);

export function gateCredentialsValid(creds: GateCredentials | null | undefined): creds is GateCredentials {
  return Boolean(
    creds && typeof creds.apiKey === 'string' && /^[\x21-\x7e]{1,256}$/.test(creds.apiKey)
      && typeof creds.apiSecret === 'string' && /^[\x21-\x7e]{1,256}$/.test(creds.apiSecret),
  );
}

export function gateSymbolOf(symbol: string): { base: string; venueSymbol: string } | null {
  const m = CANONICAL_SYMBOL_RE.exec(symbol);
  if (!m) return null;
  const base = m[1]!;
  if (EXCLUDED_NATIVE_BASES.has(base) || isKnownEquityTicker(base)) return null;
  const mulMatch = MULTIPLIER_PREFIX_RE.exec(base);
  if (mulMatch && (EXCLUDED_NATIVE_BASES.has(mulMatch[1]!) || isKnownEquityTicker(mulMatch[1]!))) return null;
  return { base, venueSymbol: `${base}_USDT` };
}

export function canonicalGateSymbol(venueSymbol: string): string | null {
  const m = GATE_SYMBOL_RE.exec(venueSymbol);
  if (!m) return null;
  const canonical = `${m[1]!}USDT`;
  return gateSymbolOf(canonical) ? canonical : null;
}

/** Convert base quantity string to signed integer Gate contract count (`+` buy, `-` sell). */
export function baseToSignedContracts(baseQty: string, side: 'buy' | 'sell', quantoMultiplier: string): string {
  const qty = decimal(baseQty, 'positive');
  const mult = decimal(quantoMultiplier, 'positive');
  const qtyU = units(qty);
  const multU = units(mult);
  if (qtyU % multU !== 0n) {
    throw new CatchVenueOrderError('gate', 'not-sent', `数量 ${qty} 不是合约乘数 ${mult} 的整数倍`);
  }
  const contracts = qtyU / multU;
  if (contracts <= 0n) {
    throw new CatchVenueOrderError('gate', 'not-sent', '换算后的 Gate 张数必须大于 0');
  }
  return side === 'buy' ? String(contracts) : `-${contracts}`;
}

/** Convert Gate signed/unsigned contract count (`number | string`) into exact base qty (`>= 0`). */
export function signedContractsToBase(
  rawSize: unknown,
  quantoMultiplier: string,
  label: string,
): { side: 'buy' | 'sell' | null; qty: string } {
  const sizeText = parseDecimalFlexible(rawSize, label, 'any');
  const mult = decimal(quantoMultiplier, 'positive');
  const sizeU = units(sizeText);
  if (sizeU === 0n) return { side: null, qty: '0' };
  const side: 'buy' | 'sell' = sizeU > 0n ? 'buy' : 'sell';
  const absU = sizeU > 0n ? sizeU : -sizeU;
  const prod = absU * units(mult);
  const integer = String(prod / PRODUCT_SCALE);
  const fraction = String(prod % PRODUCT_SCALE).padStart(PRODUCT_DIGITS, '0').replace(/0+$/, '');
  const rawBase = fraction ? `${integer}.${fraction}` : integer;
  // Truncate to 18 decimal digits (decimal.ts canonical scale)
  const dotIdx = rawBase.indexOf('.');
  const clamped = dotIdx >= 0 && rawBase.length - dotIdx - 1 > 18 ? rawBase.slice(0, dotIdx + 19).replace(/\.?0+$/, '') : rawBase;
  return { side, qty: decimal(clamped, 'nonnegative') };
}

function gateTimeMs(msVal: unknown, secVal: unknown, fallbackMs: number): number {
  if (msVal !== undefined && msVal !== null && msVal !== '') {
    const n = typeof msVal === 'string' ? Number(msVal) : typeof msVal === 'number' ? msVal : NaN;
    if (Number.isFinite(n) && n > 0) return Math.trunc(n);
  }
  if (secVal !== undefined && secVal !== null && secVal !== '') {
    const n = typeof secVal === 'string' ? Number(secVal) : typeof secVal === 'number' ? secVal : NaN;
    if (Number.isFinite(n) && n > 0) return Math.round(n * 1000);
  }
  return fallbackMs;
}

function extractGateError(reply: HttpReply): { label: string | null; message: string } {
  const data = isRecord(reply.data) ? reply.data : null;
  const label = data && typeof data.label === 'string' && /^[A-Z0-9_]{1,64}$/.test(data.label) ? data.label : null;
  const msg = scrubVenueText(data?.message ?? data?.detail ?? '');
  return { label, message: msg };
}

function classifyGateFailure(
  reply: HttpReply,
  mutation: boolean,
  what: string,
  { allowMissing = false }: { allowMissing?: boolean } = {},
): CatchVenueOrderError {
  const { label, message } = extractGateError(reply);
  const detail = `HTTP ${reply.status}${label ? ` ${label}` : ''}${message ? `：${message}` : ''}`;
  const isDenied = reply.status === 401 || reply.status === 403 || (label !== null && GATE_DENIED_LABELS.has(label));
  const isNotFound = reply.status === 404 || (label !== null && GATE_NOT_FOUND_LABELS.has(label));
  const isPostOnlyReject = (label !== null && GATE_POC_LABELS.has(label)) || (/post.?only|poc/i.test(message) && reply.status >= 400 && reply.status < 500);
  const isInsufficientMargin = (label !== null && GATE_MARGIN_LABELS.has(label))
    || (/insufficient|available.*not enough|balance.*not enough|margin/i.test(message) && reply.status >= 400 && reply.status < 500);
  const isLeverageLimitReject = (label !== null && GATE_LEVERAGE_LABELS.has(label))
    || ((label === 'INVALID_PARAM_VALUE' || label === 'INVALID_ARGUMENT') && /leverage|cross_leverage_limit|risk.?limit/i.test(message));

  const opts: CatchVenueOrderErrorOptions = {
    venueCode: label,
    isPostOnlyReject,
    isInsufficientMargin,
    isLeverageLimitReject,
    isNotFound,
  };

  if (isDenied) {
    return new CatchVenueOrderError('gate', mutation ? 'rejected' : 'read-failed', `Gate 鉴权或权限拒绝${what}（${detail}）`, opts);
  }
  if (reply.status === 429 || reply.status >= 500 || (label !== null && GATE_TRANSIENT_LABELS.has(label))) {
    return new CatchVenueOrderError('gate', mutation ? 'uncertain' : 'read-failed', `Gate 暂时异常${what}（${detail}）`, opts);
  }
  if (reply.status >= 400 && reply.status < 500 && label !== null) {
    if (isNotFound && !allowMissing) {
      return new CatchVenueOrderError('gate', mutation ? 'rejected' : 'read-failed', `Gate 未找到目标${what}（${detail}）`, opts);
    }
    return new CatchVenueOrderError('gate', mutation ? 'rejected' : 'read-failed', `Gate 拒绝${what}（${detail}）`, opts);
  }
  return new CatchVenueOrderError('gate', mutation ? 'uncertain' : 'read-failed', `Gate 应答异常${what}（${detail}）`, opts);
}

function gateOrderStatus(row: Record<string, unknown>, filledQty: string, origQty: string): VenueOrderStatus {
  const status = typeof row.status === 'string' ? row.status : '';
  const finishAs = typeof row.finish_as === 'string' ? row.finish_as : '';
  if (status === 'open') {
    return isZero(filledQty) ? 'new' : 'partially-filled';
  }
  if (status === 'finished') {
    if (finishAs === 'filled' || (!isZero(filledQty) && cmp(filledQty, origQty) === 0)) return 'filled';
    if (finishAs === 'poc' && isZero(filledQty)) return 'rejected';
    if (finishAs === 'ioc' && isZero(filledQty)) return 'expired';
    if (finishAs === 'cancelled' || finishAs === 'canceled' || finishAs === 'reduce_only' || finishAs === 'position_closed' || finishAs === 'ioc' || finishAs === 'poc') {
      return 'canceled';
    }
    if (finishAs === 'liquidated' || finishAs === 'auto_deleveraged' || finishAs === 'stp') return 'canceled';
    return !isZero(filledQty) && cmp(filledQty, origQty) === 0 ? 'filled' : 'canceled';
  }
  throw new ShapeError(`Gate 委托状态无效: ${status || '缺失'}`);
}

export function parseGateOrderReport(
  raw: unknown,
  resolveMultiplier: (venueSymbol: string) => string | null,
  fallbackNowMs: number,
  expectedClientOrderId?: string,
  expectedSymbol?: string,
): VenueOrderReport {
  const row = record(raw, 'Gate 委托');
  const venueSymbol = typeof row.contract === 'string' ? row.contract : '';
  const symbol = canonicalGateSymbol(venueSymbol);
  if (!symbol || (expectedSymbol && symbol !== expectedSymbol)) {
    throw new ShapeError(`Gate 委托合约无效或与预期不符: ${venueSymbol}`);
  }
  const mult = resolveMultiplier(venueSymbol);
  if (!mult) throw new ShapeError(`Gate 缺少 ${venueSymbol} 合约乘数`);

  const orderId = identifier(row.id, 'Gate 订单号');
  const clientOrderId = typeof row.text === 'string' ? row.text : '';
  if (expectedClientOrderId && clientOrderId !== expectedClientOrderId) {
    throw new ShapeError(`Gate 客户单号不一致 (${clientOrderId} !== ${expectedClientOrderId})`);
  }

  const origParsed = signedContractsToBase(row.size, mult, '委托数量');
  if (!origParsed.side || isZero(origParsed.qty)) throw new ShapeError('Gate 委托数量须非零');

  const leftVal = row.left ?? 0;
  const leftParsed = signedContractsToBase(leftVal, mult, '剩余数量');
  if (cmp(leftParsed.qty, origParsed.qty) > 0) throw new ShapeError('Gate 剩余数量大于委托数量');
  const filledQuantity = sub(origParsed.qty, leftParsed.qty);

  const status = gateOrderStatus(row, filledQuantity, origParsed.qty);
  const priceStr = row.price !== undefined && row.price !== null && row.price !== '' && row.price !== '0' && row.price !== 0
    ? parseDecimalFlexible(row.price, '委托限价', 'nonnegative')
    : null;
  const price = priceStr && !isZero(priceStr) ? priceStr : null;

  let averagePrice: string | null = null;
  if (!isZero(filledQuantity) && row.fill_price !== undefined && row.fill_price !== null && row.fill_price !== '' && row.fill_price !== '0') {
    const fp = parseDecimalFlexible(row.fill_price, '成交均价', 'nonnegative');
    if (!isZero(fp)) averagePrice = fp;
  }

  const createdMs = gateTimeMs(row.create_time_ms, row.create_time, fallbackNowMs);
  const updatedMs = gateTimeMs(row.finish_time_ms ?? row.update_time_ms, row.finish_time ?? row.update_time, createdMs);
  return {
    venue: 'gate',
    clientOrderId,
    orderId,
    symbol,
    side: origParsed.side,
    positionSide: 'BOTH',
    price,
    quantity: origParsed.qty,
    filledQuantity,
    averagePrice,
    status,
    updateTime: updatedMs,
    fillPriceAt: updatedMs,
  };
}

export interface GateRestOptions {
  credentials?: () => GateCredentials | null;
  fetchImpl?: FetchLike;
  host?: string;
  now?: () => number;
  timeoutMs?: number;
}

export async function verifyGateAccount(
  fetchImpl: FetchLike,
  credentials: GateCredentials,
  signal: AbortSignal,
  options: { host?: string; now?: () => number; timeoutMs?: number } = {},
): Promise<GateAccountVerified> {
  const host = options.host ?? GATE_HOST;
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!gateCredentialsValid(credentials)) {
    throw new GateAccountDenied('Gate API Key 或 Secret 格式无效');
  }
  const path = `${GATE_PREFIX}/accounts`;
  const ts = String(Math.floor(now() / 1000));
  const headers = {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    ...gateAuthHeaders(credentials, { method: 'GET', path, query: '', body: '', timestamp: ts }),
  };
  let reply: HttpReply;
  try {
    reply = await exchange(fetchImpl, timeoutMs, { url: `${host}${path}`, method: 'GET', headers, allowUnparsed: true }, { signal });
  } catch (err) {
    throw new VenueError('read-failed', `暂时无法连接 Gate 核实账户：${describe(err)}`);
  }
  if (reply.status !== 200) {
    const err = classifyGateFailure(reply, false, '账户核验');
    const { label } = extractGateError(reply);
    if (reply.status === 401 || reply.status === 403 || (label && GATE_DENIED_LABELS.has(label))) {
      throw new GateAccountDenied(err.message);
    }
    throw err;
  }
  try {
    const row = record(reply.data, 'Gate 合约账户');
    const userRaw = row.user;
    const userId = typeof userRaw === 'number' && Number.isSafeInteger(userRaw) && userRaw > 0
      ? String(userRaw)
      : typeof userRaw === 'string' && /^[0-9A-Za-z_-]{1,64}$/.test(userRaw.trim())
        ? userRaw.trim()
        : null;
    if (!userId) throw new GateAccountDenied('Gate 账户未返回有效的用户 UID');
    if (typeof row.in_dual_mode !== 'boolean') {
      throw new VenueError('read-failed', 'Gate 账户缺少持仓模式字段 (in_dual_mode)');
    }
    const inDualMode = row.in_dual_mode;
    if (inDualMode) {
      throw new GateAccountDenied('Gate 合约账户当前为双向持仓模式，请先在 Gate 切换为单向持仓后重新保存');
    }
    const isUnified = row.enable_credit === true || row.enable_tiered_mm === true;
    if (isUnified) {
      throw new GateAccountDenied('Gate 账户已开启统一账户信用/阶梯保证金，暂不支持；请关闭统一账户模式或使用经典 USDT 永续账户后重试');
    }
    const availableBalance = parseDecimalFlexible(row.available ?? '0', '可用余额', 'any');
    const totalWalletBalance = parseDecimalFlexible(row.total ?? availableBalance, '钱包总额', 'any');
    const unrealised = parseDecimalFlexible(row.unrealised_pnl ?? '0', '未实现盈亏', 'any');
    const totalMarginBalance = row.cross_margin_balance !== undefined && row.cross_margin_balance !== null && row.cross_margin_balance !== ''
      ? parseDecimalFlexible(row.cross_margin_balance, '全仓保证金余额', 'any')
      : add(totalWalletBalance, unrealised);
    const optNonNeg = (val: unknown, label: string): string | null => {
      if (val === undefined || val === null || val === '') return null;
      try { return parseDecimalFlexible(val, label, 'nonnegative'); } catch { return null; }
    };
    const totalPositionInitialMargin = optNonNeg(row.position_margin, '持仓保证金');
    const totalOpenOrderInitialMargin = optNonNeg(row.order_margin, '挂单保证金');
    const totalInitialMargin = totalPositionInitialMargin !== null && totalOpenOrderInitialMargin !== null
      ? add(totalPositionInitialMargin, totalOpenOrderInitialMargin)
      : optNonNeg(row.maintenance_margin, '初始保证金');
    return {
      userId,
      inDualMode,
      isUnified,
      availableBalance,
      totalWalletBalance,
      totalMarginBalance,
      totalInitialMargin,
      totalPositionInitialMargin,
      totalOpenOrderInitialMargin,
      receivedAt: now(),
    };
  } catch (err) {
    if (err instanceof GateAccountDenied || err instanceof VenueError) throw err;
    throw new VenueError('read-failed', `Gate 账户应答解析失败：${describe(err)}`);
  }
}

export function createGateRest(options: GateRestOptions = {}) {
  const fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init));
  const host = options.host ?? GATE_HOST;
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 20_000) {
    throw new Error('Gate REST 请求超时须在 100–20000 毫秒之间');
  }

  interface GateCatalog {
    at: number;
    summaries: VenueContractSummary[];
    bySymbol: Map<string, VenueContractSummary>;
    multipliersByVenue: Map<string, string>;
    multipliersByCanonical: Map<string, string>;
  }
  let catalogCache: GateCatalog | null = null;
  let catalogFlight: Promise<GateCatalog> | null = null;

  function requireCreds(mutation: boolean): GateCredentials {
    let creds: GateCredentials | null = null;
    try { creds = options.credentials?.() ?? null; } catch { creds = null; }
    if (!gateCredentialsValid(creds)) {
      throw new CatchVenueOrderError('gate', mutation ? 'not-sent' : 'read-failed', 'Gate 凭据未配置或无效');
    }
    return creds;
  }

  async function publicGet(subPath: string, query: string, signal: AbortSignal, maxBytes = 4 * 1024 * 1024): Promise<unknown> {
    const url = `${host}${GATE_PREFIX}${subPath}${query ? `?${query}` : ''}`;
    const reply = await exchange(fetchImpl, timeoutMs, {
      url, method: 'GET', headers: { Accept: 'application/json' }, allowUnparsed: true, maxBytes,
    }, { signal });
    if (reply.status !== 200) throw classifyGateFailure(reply, false, subPath);
    if (reply.data === undefined) throw new VenueError('read-failed', `Gate 公开应答无法解析 (${subPath})`);
    return reply.data;
  }

  async function signedCall(
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    subPath: string,
    query: string,
    bodyObj: unknown,
    signal: AbortSignal,
    beforeSend?: () => void,
  ): Promise<HttpReply> {
    const mutation = beforeSend !== undefined;
    const creds = requireCreds(mutation);
    const fullPath = `${GATE_PREFIX}${subPath}`;
    const bodyStr = bodyObj === undefined ? '' : JSON.stringify(bodyObj);
    let headers: Record<string, string>;
    try {
      const ts = String(Math.floor(now() / 1000));
      headers = {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        ...gateAuthHeaders(creds, { method, path: fullPath, query, body: bodyStr, timestamp: ts }),
      };
    } catch (err) {
      throw new CatchVenueOrderError('gate', mutation ? 'not-sent' : 'read-failed', `Gate 请求签名失败：${describe(err)}`);
    }
    const url = `${host}${fullPath}${query ? `?${query}` : ''}`;
    return exchange(fetchImpl, timeoutMs, {
      url, method, headers, ...(bodyStr ? { body: bodyStr } : {}), allowUnparsed: true,
    }, { signal, ...(beforeSend ? { beforeSend } : {}) });
  }

  async function loadCatalog(signal: AbortSignal): Promise<GateCatalog> {
    const at = now();
    if (catalogCache && at >= catalogCache.at && at - catalogCache.at < RULE_TTL_MS) {
      return catalogCache;
    }
    if (catalogFlight) {
      try { return await catalogFlight; } catch { signal.throwIfAborted(); }
    }
    const pending: Promise<GateCatalog> = (async () => {
      const raw = await publicGet('/contracts', '', signal, 8 * 1024 * 1024);
      const rows = list(raw, 'Gate 合约列表', 5_000);
      const summaries: VenueContractSummary[] = [];
      const bySymbol = new Map<string, VenueContractSummary>();
      const multipliersByVenue = new Map<string, string>();
      const multipliersByCanonical = new Map<string, string>();

      for (const item of rows) {
        if (!isRecord(item)) continue;
        const venueSymbol = typeof item.name === 'string' ? item.name : '';
        const symbol = canonicalGateSymbol(venueSymbol);
        if (!symbol || bySymbol.has(symbol)) continue;
        if (item.type !== 'direct' || item.in_delisting === true || item.is_pre_market === true) continue;
        const tradable = item.status === 'trading';
        try {
          const tickSize = parseDecimalFlexible(item.order_price_round, '价格步长', 'positive');
          const quanto = parseDecimalFlexible(item.quanto_multiplier, '合约乘数', 'positive');
          const sizeMin = parseDecimalFlexible(item.order_size_min ?? 1, '最小张数', 'positive');
          const sizeMax = parseDecimalFlexible(item.order_size_max ?? 1_000_000, '最大张数', 'positive');
          const minQty = signedContractsToBase(sizeMin, quanto, '最小下单量').qty;
          const maxQty = signedContractsToBase(sizeMax, quanto, '最大下单量').qty;
          if (cmp(minQty, maxQty) > 0) continue;

          let percentPriceUp: string | null = null;
          let percentPriceDown: string | null = null;
          if (item.order_price_deviate !== undefined && item.order_price_deviate !== null && item.order_price_deviate !== '') {
            try {
              const dev = parseDecimalFlexible(item.order_price_deviate, '偏离比例', 'positive');
              if (cmp(dev, '1') < 0) {
                percentPriceUp = add('1', dev);
                percentPriceDown = sub('1', dev);
              }
            } catch { /* optional */ }
          }

          const summary: VenueContractSummary = {
            venue: 'gate',
            symbol,
            venueSymbol,
            baseAsset: symbol.slice(0, -4),
            quoteAsset: 'USDT',
            contractType: 'PERPETUAL',
            underlyingType: 'COIN',
            status: tradable ? 'TRADING' : String(item.status ?? 'UNKNOWN'),
            tickSize,
            minPrice: tickSize,
            maxPrice: '1000000000',
            quantityStep: quanto,
            minQuantity: minQty,
            maxQuantity: maxQty,
            minNotional: '0',
            tradable,
            supportsGtx: tradable,
            supportsHidden: false,
            percentPriceUp,
            percentPriceDown,
            quantoMultiplier: quanto,
            makerFeeRate: item.maker_fee_rate != null ? String(item.maker_fee_rate) : null,
            takerFeeRate: item.taker_fee_rate != null ? String(item.taker_fee_rate) : null,
          };
          summaries.push(summary);
          bySymbol.set(symbol, summary);
          multipliersByVenue.set(venueSymbol, quanto);
          multipliersByCanonical.set(symbol, quanto);
        } catch { /* skip single malformed contract */ }
      }
      const nextCatalog: GateCatalog = { at: now(), summaries, bySymbol, multipliersByVenue, multipliersByCanonical };
      catalogCache = nextCatalog;
      return nextCatalog;
    })();
    catalogFlight = pending;
    try { return await pending; }
    finally { if (catalogFlight === pending) catalogFlight = null; }
  }

  function resolveMultiplierFromCache(venueSymbol: string): string | null {
    return catalogCache?.multipliersByVenue.get(venueSymbol) ?? null;
  }

  async function ensureVenueMultiplier(venueSymbol: string, signal: AbortSignal): Promise<string> {
    const cached = resolveMultiplierFromCache(venueSymbol);
    if (cached) return cached;
    const cat = await loadCatalog(signal);
    const loaded = cat.multipliersByVenue.get(venueSymbol);
    if (!loaded) throw new CatchVenueOrderError('gate', 'not-sent', `Gate 未找到合约 ${venueSymbol}`);
    return loaded;
  }

  function buildOrderBody(req: VenueLimitOrderRequest | VenueMarketOrderRequest, quanto: string): Record<string, unknown> {
    if (!req.clientOrderId.startsWith('t-') || Buffer.byteLength(req.clientOrderId, 'utf8') > 28) {
      throw new CatchVenueOrderError('gate', 'not-sent', `Gate clientOrderId 必须以 t- 开头且不超过 28 字节: ${req.clientOrderId}`);
    }
    const pair = gateSymbolOf(req.symbol);
    if (!pair) throw new CatchVenueOrderError('gate', 'not-sent', `Gate 不支持合约 ${req.symbol}`);
    const signedSizeStr = baseToSignedContracts(req.quantity, req.side, quanto);
    const sizeNum = Number(signedSizeStr);
    const size = Number.isSafeInteger(sizeNum) ? sizeNum : signedSizeStr;
    const isMarket = !('price' in req);
    const tif = isMarket ? 'ioc' : (req.timeInForce ?? 'GTX') === 'GTX' ? 'poc' : (req.timeInForce === 'IOC' ? 'ioc' : 'gtc');
    return {
      contract: pair.venueSymbol,
      size,
      price: isMarket ? '0' : decimal(req.price, 'positive'),
      tif,
      reduce_only: req.reduceOnly ?? false,
      text: req.clientOrderId,
    };
  }

  return {
    getMultiplier(symbolOrVenue: string): string | null {
      return catalogCache?.multipliersByCanonical.get(symbolOrVenue)
        ?? catalogCache?.multipliersByVenue.get(symbolOrVenue)
        ?? null;
    },

    getMultipliers(): ReadonlyMap<string, string> {
      return catalogCache?.multipliersByCanonical ?? new Map();
    },

    async allLimitRules({ signal }: { signal: AbortSignal }): Promise<VenueContractSummary[]> {
      return (await loadCatalog(signal)).summaries;
    },

    async limitRule(symbol: string, { signal }: { signal: AbortSignal }): Promise<VenueContractSummary> {
      const cat = await loadCatalog(signal);
      const found = cat.bySymbol.get(symbol);
      if (!found) throw new VenueError('read-failed', `Gate 没有合约 ${symbol}`);
      return found;
    },

    async tickers24h({ signal }: { signal: AbortSignal }): Promise<VenueTicker24h[]> {
      const raw = await publicGet('/tickers', '', signal, 4 * 1024 * 1024);
      const rows = list(raw, 'Gate 24h 行情', 5_000);
      const out: VenueTicker24h[] = [];
      for (const item of rows) {
        if (!isRecord(item) || typeof item.contract !== 'string') continue;
        const symbol = canonicalGateSymbol(item.contract);
        if (!symbol) continue;
        try {
          const lastPrice = parseDecimalFlexible(item.last, '最新价', 'positive');
          const volRaw = item.volume_24h_quote ?? item.volume_24h_settle ?? '0';
          const quoteVolume = parseDecimalFlexible(volRaw, '24h 成交额', 'nonnegative');
          out.push({ symbol, lastPrice, quoteVolume, count: null });
        } catch { /* skip single malformed row */ }
      }
      return out;
    },

    async premiumIndex({ signal }: { signal: AbortSignal }): Promise<VenuePremiumIndex[]> {
      const raw = await publicGet('/contracts', '', signal, 8 * 1024 * 1024);
      const rows = list(raw, 'Gate 合约资金费', 5_000);
      const out: VenuePremiumIndex[] = [];
      for (const item of rows) {
        if (!isRecord(item) || typeof item.name !== 'string') continue;
        const symbol = canonicalGateSymbol(item.name);
        if (!symbol) continue;
        try {
          const markPrice = parseDecimalFlexible(item.mark_price, '标记价', 'positive');
          const indexPrice = item.index_price != null && item.index_price !== ''
            ? parseDecimalFlexible(item.index_price, '指数价', 'positive')
            : null;
          const lastFundingRate = parseDecimalFlexible(item.funding_rate ?? '0', '资金费率', 'any');
          const nextApply = typeof item.funding_next_apply === 'number' && Number.isFinite(item.funding_next_apply) && item.funding_next_apply > 0
            ? Math.trunc(item.funding_next_apply * 1000)
            : 0;
          out.push({ symbol, markPrice, indexPrice, lastFundingRate, nextFundingTime: nextApply });
        } catch { /* skip single malformed row */ }
      }
      return out;
    },

    async depth(symbol: string, limit: number, { signal }: { signal: AbortSignal }): Promise<VenueDepth> {
      const pair = gateSymbolOf(symbol);
      if (!pair) throw new VenueError('read-failed', `Gate 不支持合约 ${symbol}`);
      const mult = await ensureVenueMultiplier(pair.venueSymbol, signal);
      const size = Math.min(Math.max(1, Math.trunc(limit)), 100);
      const startedAt = now();
      const raw = await publicGet('/order_book', `contract=${encodeURIComponent(pair.venueSymbol)}&limit=${size}`, signal, 1024 * 1024);
      const body = record(raw, 'Gate 盘口');
      const parseLevels = (entries: unknown, label: string, descending: boolean): [string, string][] => {
        const items = list(entries, label, 500);
        const out: [string, string][] = [];
        let prevU: bigint | null = null;
        for (const item of items) {
          const row = record(item, label);
          const p = parseDecimalFlexible(row.p, `${label}价格`, 'positive');
          const qParsed = signedContractsToBase(row.s, mult, `${label}数量`);
          if (isZero(qParsed.qty)) throw new ShapeError(`${label}数量为零`);
          const pU = units(p);
          if (prevU !== null && (descending ? pU >= prevU : pU <= prevU)) {
            throw new ShapeError(`${label}价格排序异常`);
          }
          prevU = pU;
          out.push([p, qParsed.qty]);
        }
        return out;
      };
      const bids = parseLevels(body.bids, '买盘', true);
      const asks = parseLevels(body.asks, '卖盘', false);
      if (bids.length && asks.length && cmp(bids[0]![0], asks[0]![0]) >= 0) {
        throw new VenueError('read-failed', 'Gate 盘口买一卖一交叉');
      }
      const venueTime = gateTimeMs(undefined, body.update ?? body.current, startedAt);
      const lastUpdateId = typeof body.id === 'number' && Number.isSafeInteger(body.id) ? body.id : null;
      return { symbol, bids, asks, lastUpdateId, venueTime, receivedAt: startedAt };
    },

    async verifyAccount({ signal }: { signal: AbortSignal }): Promise<GateAccountVerified> {
      const creds = requireCreds(false);
      return verifyGateAccount(fetchImpl, creds, signal, { host, now, timeoutMs });
    },

    async getPositionMode({ signal }: { signal: AbortSignal }): Promise<'one-way' | 'hedge'> {
      const creds = requireCreds(false);
      try {
        const res = await verifyGateAccount(fetchImpl, creds, signal, { host, now, timeoutMs });
        return res.inDualMode ? 'hedge' : 'one-way';
      } catch (err) {
        if (err instanceof GateAccountDenied && /双向持仓/.test(err.message)) return 'hedge';
        throw err;
      }
    },

    async accountBalance({ signal }: { signal: AbortSignal }): Promise<VenueAccountBalance> {
      const creds = requireCreds(false);
      const res = await verifyGateAccount(fetchImpl, creds, signal, { host, now, timeoutMs });
      return {
        venue: 'gate',
        accountId: res.userId,
        canTrade: !res.inDualMode,
        availableBalance: res.availableBalance,
        totalWalletBalance: res.totalWalletBalance,
        totalMarginBalance: res.totalMarginBalance,
        totalInitialMargin: res.totalInitialMargin,
        totalPositionInitialMargin: res.totalPositionInitialMargin,
        totalOpenOrderInitialMargin: res.totalOpenOrderInitialMargin,
        receivedAt: res.receivedAt,
      };
    },

    async positions({ signal }: { signal: AbortSignal }): Promise<VenuePositionRow[]> {
      await loadCatalog(signal);
      const reply = await signedCall('GET', '/positions', '', undefined, signal);
      if (reply.status !== 200) throw classifyGateFailure(reply, false, '持仓查询');
      const rows = list(reply.data, 'Gate 持仓', 2_000);
      const out: VenuePositionRow[] = [];
      for (const item of rows) {
        const row = record(item, '持仓行');
        const venueSymbol = typeof row.contract === 'string' ? row.contract : '';
        const symbol = canonicalGateSymbol(venueSymbol);
        if (!symbol) continue;
        const mult = resolveMultiplierFromCache(venueSymbol);
        if (!mult) continue;
        const sizeParsed = signedContractsToBase(row.size ?? 0, mult, '持仓数量');
        const amount = sizeParsed.side === 'sell' ? `-${sizeParsed.qty}` : sizeParsed.qty;
        const entryPrice = parseDecimalFlexible(row.entry_price ?? '0', '开仓均价', 'nonnegative');
        const markPrice = parseDecimalFlexible(row.mark_price ?? '0', '标记价', 'nonnegative');
        const unrealizedProfit = parseDecimalFlexible(row.unrealised_pnl ?? '0', '未实现盈亏', 'any');
        const updateTime = gateTimeMs(row.update_time_ms, row.update_time, now());
        const modeRaw = typeof row.mode === 'string' ? row.mode : 'single';
        const positionSide = modeRaw === 'dual_long' ? 'LONG' : modeRaw === 'dual_short' ? 'SHORT' : 'BOTH';
        out.push({ symbol, positionSide, amount, entryPrice, markPrice, unrealizedProfit, updateTime });
      }
      return out;
    },

    async setLeverage(symbol: string, leverage: number, { signal, beforeSend }: { signal: AbortSignal; beforeSend?: () => void }): Promise<{ symbol: string; leverage: number }> {
      const val = Math.trunc(leverage);
      if (!Number.isSafeInteger(val) || val < 1 || val > 50) {
        throw new CatchVenueOrderError('gate', 'not-sent', 'Gate 杠杆倍数无效');
      }
      const pair = gateSymbolOf(symbol);
      if (!pair) throw new CatchVenueOrderError('gate', 'not-sent', `Gate 不支持合约 ${symbol}`);
      const query = `leverage=0&cross_leverage_limit=${val}`;
      const reply = await signedCall('POST', `/positions/${encodeURIComponent(pair.venueSymbol)}/leverage`, query, undefined, signal, beforeSend ?? (() => undefined));
      if (reply.status !== 200) throw classifyGateFailure(reply, true, '设置杠杆');
      const row = Array.isArray(reply.data) ? (reply.data[0] as Record<string, unknown> | undefined) : (isRecord(reply.data) ? reply.data : null);
      const echoed = Number(row?.cross_leverage_limit ?? row?.leverage ?? val);
      const confirmed = Number.isSafeInteger(echoed) && echoed >= 1 && echoed <= 50 ? echoed : val;
      return { symbol, leverage: confirmed };
    },

    async placeLimit(request: VenueLimitOrderRequest, { signal, beforeSend }: { signal: AbortSignal; beforeSend: () => void }): Promise<VenueOrderReport> {
      const pair = gateSymbolOf(request.symbol);
      if (!pair) throw new CatchVenueOrderError('gate', 'not-sent', `Gate 不支持合约 ${request.symbol}`);
      const mult = await ensureVenueMultiplier(pair.venueSymbol, signal);
      const body = buildOrderBody(request, mult);
      const reply = await signedCall('POST', '/orders', '', body, signal, beforeSend);
      if (reply.status !== 200 && reply.status !== 201) throw classifyGateFailure(reply, true, '限价下单');
      try {
        return parseGateOrderReport(reply.data, resolveMultiplierFromCache, now(), request.clientOrderId, request.symbol);
      } catch (err) {
        throw new CatchVenueOrderError('gate', 'uncertain', `Gate 下单回执无法解析：${describe(err)}`);
      }
    },

    async placeMarket(request: VenueMarketOrderRequest, { signal, beforeSend }: { signal: AbortSignal; beforeSend: () => void }): Promise<VenueOrderReport> {
      const pair = gateSymbolOf(request.symbol);
      if (!pair) throw new CatchVenueOrderError('gate', 'not-sent', `Gate 不支持合约 ${request.symbol}`);
      const mult = await ensureVenueMultiplier(pair.venueSymbol, signal);
      const body = buildOrderBody(request, mult);
      const reply = await signedCall('POST', '/orders', '', body, signal, beforeSend);
      if (reply.status !== 200 && reply.status !== 201) throw classifyGateFailure(reply, true, '市价下单');
      try {
        return parseGateOrderReport(reply.data, resolveMultiplierFromCache, now(), request.clientOrderId, request.symbol);
      } catch (err) {
        throw new CatchVenueOrderError('gate', 'uncertain', `Gate 市价下单回执无法解析：${describe(err)}`);
      }
    },

    async placeBatchLimit(requests: readonly VenueLimitOrderRequest[], { signal, beforeSend }: { signal: AbortSignal; beforeSend: () => void }): Promise<VenueBatchOrderResult[]> {
      if (requests.length < 1 || requests.length > 10) {
        throw new CatchVenueOrderError('gate', 'not-sent', 'Gate 批量下单数量须为 1–10 笔');
      }
      await loadCatalog(signal);
      const body = requests.map(req => {
        const pair = gateSymbolOf(req.symbol);
        if (!pair) throw new CatchVenueOrderError('gate', 'not-sent', `Gate 不支持合约 ${req.symbol}`);
        const mult = resolveMultiplierFromCache(pair.venueSymbol);
        if (!mult) throw new CatchVenueOrderError('gate', 'not-sent', `Gate 缺少 ${pair.venueSymbol} 合约乘数`);
        return buildOrderBody(req, mult);
      });
      const reply = await signedCall('POST', '/batch_orders', '', body, signal, beforeSend);
      if (reply.status !== 200 && reply.status !== 201) throw classifyGateFailure(reply, true, '批量下单');
      if (!Array.isArray(reply.data) || reply.data.length !== requests.length) {
        throw new CatchVenueOrderError('gate', 'uncertain', 'Gate 批量下单返回条数与请求不符');
      }
      const ts = now();
      return reply.data.map((item, idx): VenueBatchOrderResult => {
        const req = requests[idx]!;
        if (!isRecord(item)) {
          return { ok: false, error: new CatchVenueOrderError('gate', 'uncertain', 'Gate 批量单条应答格式无效') };
        }
        if (item.succeeded === false) {
          const itemReply: HttpReply = { status: 400, data: item };
          return { ok: false, error: classifyGateFailure(itemReply, true, '批量单条下单') };
        }
        try {
          const report = parseGateOrderReport(item, resolveMultiplierFromCache, ts, req.clientOrderId, req.symbol);
          return { ok: true, report };
        } catch (err) {
          return { ok: false, error: new CatchVenueOrderError('gate', 'uncertain', `Gate 批量回报解析失败：${describe(err)}`) };
        }
      });
    },

    async modifyLimit(request: VenueModifyOrderRequest, { signal, beforeSend }: { signal: AbortSignal; beforeSend: () => void }): Promise<{ missing: true } | VenueOrderReport> {
      const pair = gateSymbolOf(request.symbol);
      if (!pair) throw new CatchVenueOrderError('gate', 'not-sent', `Gate 不支持合约 ${request.symbol}`);
      await ensureVenueMultiplier(pair.venueSymbol, signal);
      const targetId = request.orderId && /^\d{1,30}$/.test(request.orderId) ? request.orderId : request.clientOrderId;
      const body = { price: decimal(request.price, 'positive') };
      const reply = await signedCall('PUT', `/orders/${encodeURIComponent(targetId)}`, '', body, signal, beforeSend);
      if (reply.status !== 200) {
        const { label } = extractGateError(reply);
        if (reply.status === 404 || (label && GATE_MISSING_FINISH_LABELS.has(label))) return { missing: true };
        throw classifyGateFailure(reply, true, '改单', { allowMissing: true });
      }
      try {
        return parseGateOrderReport(reply.data, resolveMultiplierFromCache, now(), request.clientOrderId, request.symbol);
      } catch (err) {
        throw new CatchVenueOrderError('gate', 'uncertain', `Gate 改单回执无法解析：${describe(err)}`);
      }
    },

    async cancelOrder(
      symbol: string,
      clientOrderId: string,
      { signal, beforeSend, orderId }: { signal: AbortSignal; beforeSend: () => void; orderId?: string | null },
    ): Promise<{ missing: true } | VenueOrderReport> {
      const pair = gateSymbolOf(symbol);
      if (!pair) throw new CatchVenueOrderError('gate', 'not-sent', `Gate 不支持合约 ${symbol}`);
      await ensureVenueMultiplier(pair.venueSymbol, signal);
      const targetId = orderId && /^\d{1,30}$/.test(orderId) ? orderId : clientOrderId;
      const reply = await signedCall('DELETE', `/orders/${encodeURIComponent(targetId)}`, '', undefined, signal, beforeSend);
      if (reply.status !== 200) {
        const { label } = extractGateError(reply);
        if (reply.status === 404 || (label && GATE_MISSING_FINISH_LABELS.has(label))) return { missing: true };
        throw classifyGateFailure(reply, true, '撤单', { allowMissing: true });
      }
      try {
        return parseGateOrderReport(reply.data, resolveMultiplierFromCache, now(), clientOrderId, symbol);
      } catch (err) {
        throw new CatchVenueOrderError('gate', 'uncertain', `Gate 撤单回执无法解析：${describe(err)}`);
      }
    },

    async cancelAllOpenOrders(symbol: string, { signal, beforeSend }: { signal: AbortSignal; beforeSend: () => void }): Promise<void> {
      const pair = gateSymbolOf(symbol);
      if (!pair) throw new CatchVenueOrderError('gate', 'not-sent', `Gate 不支持合约 ${symbol}`);
      const query = `contract=${encodeURIComponent(pair.venueSymbol)}`;
      const reply = await signedCall('DELETE', '/orders', query, undefined, signal, beforeSend);
      if (reply.status !== 200) throw classifyGateFailure(reply, true, '整币撤单');
    },

    async queryOrder(symbol: string, clientOrderId: string, { signal, orderId }: { signal: AbortSignal; orderId?: string | null }): Promise<VenueOrderReport | null> {
      const pair = gateSymbolOf(symbol);
      if (!pair) throw new VenueError('read-failed', `Gate 不支持合约 ${symbol}`);
      await ensureVenueMultiplier(pair.venueSymbol, signal);
      const targetId = orderId && /^\d{1,30}$/.test(orderId) ? orderId : clientOrderId;
      const reply = await signedCall('GET', `/orders/${encodeURIComponent(targetId)}`, '', undefined, signal);
      if (reply.status !== 200) {
        const { label } = extractGateError(reply);
        if (reply.status === 404 || (label && GATE_NOT_FOUND_LABELS.has(label))) return null;
        throw classifyGateFailure(reply, false, '查单', { allowMissing: true });
      }
      try {
        return parseGateOrderReport(reply.data, resolveMultiplierFromCache, now(), clientOrderId, symbol);
      } catch (err) {
        if (err instanceof ShapeError) throw new VenueError('read-failed', `Gate 查单回报无法解析：${err.message}`);
        throw err;
      }
    },

    async allOpenOrdersDetailed({ signal }: { signal: AbortSignal }): Promise<VenueOpenOrderSummary[]> {
      await loadCatalog(signal);
      const out: VenueOpenOrderSummary[] = [];
      const seenIds = new Set<string>();
      for (let page = 0; page < MAX_OPEN_ORDER_PAGES; page++) {
        const offset = page * PAGE_SIZE;
        const reply = await signedCall('GET', '/orders', `status=open&limit=${PAGE_SIZE}&offset=${offset}`, undefined, signal);
        if (reply.status !== 200) throw classifyGateFailure(reply, false, '挂单列表');
        const rows = list(reply.data, 'Gate 挂单列表', PAGE_SIZE);
        for (const item of rows) {
          if (!isRecord(item) || typeof item.contract !== 'string') continue;
          const symbol = canonicalGateSymbol(item.contract);
          if (!symbol) continue;
          const report = parseGateOrderReport(item, resolveMultiplierFromCache, now());
          if (seenIds.has(report.orderId)) throw new VenueError('read-failed', 'Gate 挂单列表翻页重复');
          seenIds.add(report.orderId);
          out.push({
            venue: 'gate',
            symbol: report.symbol,
            clientOrderId: report.clientOrderId,
            orderId: report.orderId,
            side: report.side,
            positionSide: 'BOTH',
            price: report.price,
            quantity: report.quantity,
            filledQuantity: report.filledQuantity,
            status: report.status,
            updateTime: report.updateTime,
          });
        }
        if (rows.length < PAGE_SIZE) return out;
      }
      throw new VenueError('read-failed', `Gate 活动挂单超过 ${MAX_OPEN_ORDER_PAGES} 页`);
    },

    isMultipleOfMultiplier(qty: string, mult: string): boolean {
      return isMultiple(qty, mult);
    },
  };
}

export const GATE_CONSTANTS = { ONE };
