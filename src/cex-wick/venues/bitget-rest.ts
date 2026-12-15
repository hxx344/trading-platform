// Bitget USDT-FUTURES REST client for cex-wick: reuses src/live/bitget-{signing,account,market}.ts
// and extends contract resolution to support 1000* / 1M* multiplier crypto perpetuals, post_only GTX,
// in-place modify-order, batch-place-order (per symbol), and paginated orders-pending.
import { VenueError } from '../../connector.ts';
import { cmp, decimal, isMultiple, isZero, mul } from '../../decimal.ts';
import {
  BITGET_DENIED_CODES,
  type BitgetKey,
  type BitgetReply,
} from '../../live/bitget-account.ts';
import {
  bitgetDecimal,
  createBitgetMarket,
  type BitgetBookLimit,
  type BitgetMarket,
} from '../../live/bitget-market.ts';
import {
  BITGET_HOST,
  BITGET_PRODUCT_TYPE,
  bitgetCredentialsValid,
  bitgetHeaders,
  bitgetQuery,
  type BitgetCredentials,
} from '../../live/bitget-signing.ts';
import { exchange, isRecord, type FetchLike, type HttpReply } from '../../live/http.ts';
import { EXCLUDED_NATIVE_BASES, isKnownEquityTicker } from '../../live/native-symbols.ts';
import {
  checkedOrderId,
  describe,
  identifier,
  list,
  millis,
  optionalMillis,
  record,
  ShapeError,
} from '../../live/values.ts';
import {
  CatchVenueOrderError,
  parseDecimalFlexible,
  parseFeeCost,
  pow10,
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

const TIMESTAMP_CODES = new Set(['40005', '40008', '40078']);
const NOT_FOUND_CODES = new Set(['40109', '43001']);
const DUPLICATE_CODES = new Set(['45034', '50060', '43118']);
const NOTHING_TO_CANCEL_CODES = new Set(['22001', '43004']);
const POST_ONLY_REJECT_CODES = new Set(['40808', '40886', '43009', '45110']);
const INSUFFICIENT_MARGIN_CODES = new Set(['40762', '43011', '43012']);
const LEVERAGE_REJECT_CODES = new Set(['40812', '40768', '43025']);
const REJECTED_CODES = new Set([
  '40017', '40020', '40304', '40305', '40402', '40762', '40768', '40808', '40812', '40886',
  '40924', '43009', '43011', '43012', '43025', '45110',
]);
const ORDER_STATES: Record<string, VenueOrderStatus> = {
  live: 'new',
  partially_filled: 'partially-filled',
  filled: 'filled',
  canceled: 'canceled',
  cancelled: 'canceled',
};
const CANONICAL_SYMBOL_RE = /^([A-Z0-9]{1,24})USDT$/;
const MULTIPLIER_PREFIX_RE = /^(10{3,7}|1M)([A-Z0-9]+)$/;
const SIGN_FRESH_MS = 5_000;
const MAX_CLOCK_OFFSET_MS = 300_000;
const CLOCK_SYNC_TTL_MS = 600_000;
const CLOCK_JUMP_MS = 1_000;
const CLOCK_ROUND_TRIP_MS = 5_000;
const PAGE_SIZE = 100;
const MAX_ORDER_PAGES = 20;

export interface CexWickBitgetSymbol {
  symbol: string;
  base: string;
  strippedBase: string;
  isMultiplier: boolean;
  venueSymbol: string;
}

/**
 * Resolve canonical `BASEUSDT` for Bitget cex-wick.
 * Supports `1000*` / `1M*` multiplier crypto contracts while blocking equities, RWA, and dedicated commodities.
 */
export function cexWickBitgetSymbolOf(symbol: string): CexWickBitgetSymbol | null {
  const m = CANONICAL_SYMBOL_RE.exec(symbol);
  if (!m) return null;
  const base = m[1]!;
  if (EXCLUDED_NATIVE_BASES.has(base) || isKnownEquityTicker(base)) return null;
  const mulMatch = MULTIPLIER_PREFIX_RE.exec(base);
  const strippedBase = mulMatch ? mulMatch[2]! : base;
  if (EXCLUDED_NATIVE_BASES.has(strippedBase) || isKnownEquityTicker(strippedBase)) return null;
  return {
    symbol,
    base,
    strippedBase,
    isMultiplier: mulMatch !== null,
    venueSymbol: symbol,
  };
}

function smallInt(value: unknown, name: string, low: number, high: number): number {
  const text = typeof value === 'number' ? String(value) : value;
  if (typeof text !== 'string' || !/^\d{1,3}$/.test(text) || Number(text) < low || Number(text) > high) {
    throw new ShapeError(`${name}无效`);
  }
  return Number(text);
}

const isUnsetBitgetTime = (v: unknown): boolean => v === '-1' || v === -1;
const hasNoDelivery = (v: unknown): boolean => v === undefined || v === null || v === '' || v === '0' || v === 0;

export function parseCexWickBitgetContract(symbol: string, row: Record<string, unknown>): VenueContractSummary {
  const resolved = cexWickBitgetSymbolOf(symbol);
  if (!resolved) throw new ShapeError(`${symbol} 不是有效的 Bitget 加密永续合约`);
  if (row.symbol !== resolved.venueSymbol) throw new ShapeError(`合约目录与 ${resolved.venueSymbol} 不一致`);
  if (row.symbolType !== 'perpetual') throw new ShapeError(`${resolved.venueSymbol} 不是永续合约`);
  if (row.isRwa === 'YES') throw new ShapeError(`${resolved.venueSymbol} 是 RWA 股票合约`);
  if (row.quoteCoin !== 'USDT' || !list(row.supportMarginCoins, '保证金币种', 50).includes('USDT')) {
    throw new ShapeError(`${resolved.venueSymbol} 不是 USDT 保证金合约`);
  }
  if (!isUnsetBitgetTime(row.offTime) || !isUnsetBitgetTime(row.limitOpenTime) || !hasNoDelivery(row.deliveryTime)) {
    throw new ShapeError(`${resolved.venueSymbol} 已下架或限制开仓`);
  }
  if (row.baseCoin !== resolved.base && !(resolved.isMultiplier && row.baseCoin === resolved.strippedBase)) {
    throw new ShapeError(`${resolved.venueSymbol} 的 baseCoin (${String(row.baseCoin)}) 与标的 ${resolved.base} 不符`);
  }
  const pricePlace = smallInt(row.pricePlace, '价格小数位', 0, 18);
  const endStep = bitgetDecimal(row.priceEndStep, '价格末位步长');
  if (!/^\d+$/.test(endStep)) throw new ShapeError('价格末位步长不是整数');
  const tickSize = mul(endStep, pow10(-pricePlace));
  const quantityStep = bitgetDecimal(row.sizeMultiplier, '数量步长');
  const minQuantity = bitgetDecimal(row.minTradeNum, '最小数量');
  const maxQuantity = bitgetDecimal(row.maxOrderQty, '限价最大数量');
  const minNotional = bitgetDecimal(row.minTradeUSDT, '最小下单金额', 'nonnegative');
  if (cmp(tickSize, '0') <= 0 || cmp(minQuantity, quantityStep) < 0 || cmp(minQuantity, maxQuantity) > 0) {
    throw new ShapeError(`${resolved.venueSymbol} 数量或价格规则无效`);
  }
  const tradable = row.symbolStatus === 'normal';
  return {
    venue: 'bitget',
    symbol,
    venueSymbol: resolved.venueSymbol,
    baseAsset: resolved.base,
    quoteAsset: 'USDT',
    contractType: 'PERPETUAL',
    underlyingType: 'COIN',
    status: tradable ? 'TRADING' : String(row.symbolStatus ?? 'UNKNOWN'),
    tickSize,
    minPrice: tickSize,
    maxPrice: '1000000000',
    quantityStep,
    minQuantity,
    maxQuantity,
    minNotional,
    tradable,
    supportsGtx: tradable,
    supportsHidden: false,
    percentPriceUp: null,
    percentPriceDown: null,
    quantoMultiplier: '1',
    makerFeeRate: row.makerFeeRate != null && row.makerFeeRate !== '' ? String(row.makerFeeRate) : null,
    takerFeeRate: row.takerFeeRate != null && row.takerFeeRate !== '' ? String(row.takerFeeRate) : null,
  };
}

type BitgetOutcome =
  | 'ok'
  | 'rate'
  | 'denied'
  | 'timestamp'
  | 'not-found'
  | 'duplicate'
  | 'nothing-to-cancel'
  | 'rejected'
  | 'unknown';

function toBitgetReply(reply: HttpReply): BitgetReply {
  const body = isRecord(reply.data) ? reply.data : null;
  const code = typeof body?.code === 'string' && /^\d{1,8}$/.test(body.code) ? body.code : null;
  let requestTime: number | null = null;
  try { requestTime = body ? optionalMillis(body.requestTime, '服务器时间') : null; } catch { requestTime = null; }
  return { status: reply.status, code, msg: scrubVenueText(body?.msg), data: body?.data, requestTime };
}

function classifyBitgetOutcome(reply: BitgetReply): BitgetOutcome {
  if (reply.status >= 500) return 'unknown';
  if (reply.status === 429 || reply.code === '429') return 'rate';
  if (reply.code === null) return 'unknown';
  if (reply.code === '00000') return reply.status === 200 ? 'ok' : 'unknown';
  if (Object.hasOwn(BITGET_DENIED_CODES, reply.code)) return 'denied';
  if (TIMESTAMP_CODES.has(reply.code)) return 'timestamp';
  if (NOT_FOUND_CODES.has(reply.code)) return 'not-found';
  if (DUPLICATE_CODES.has(reply.code)) return 'duplicate';
  if (NOTHING_TO_CANCEL_CODES.has(reply.code)) return 'nothing-to-cancel';
  return REJECTED_CODES.has(reply.code) ? 'rejected' : 'unknown';
}

function buildBitgetFailure(
  reply: BitgetReply,
  outcome: BitgetOutcome,
  what: string,
  { duplicateIsRejected = false }: { duplicateIsRejected?: boolean } = {},
): CatchVenueOrderError {
  const code = reply.code;
  const msg = reply.msg;
  const definite = outcome === 'denied'
    || outcome === 'timestamp'
    || outcome === 'rejected'
    || (duplicateIsRejected && outcome === 'duplicate');
  const opts: CatchVenueOrderErrorOptions = {
    venueCode: code,
    isNotFound: outcome === 'not-found',
    isPostOnlyReject: (code !== null && POST_ONLY_REJECT_CODES.has(code)) || (definite && /post.?only|maker/i.test(msg)),
    isInsufficientMargin: (code !== null && INSUFFICIENT_MARGIN_CODES.has(code)) || (definite && /insufficient|exceeds.*balance|margin/i.test(msg)),
    isLeverageLimitReject: (code !== null && LEVERAGE_REJECT_CODES.has(code)) || (definite && /leverage|杠杆|max.*lev/i.test(msg)),
  };
  const detail = `HTTP ${reply.status}${code ? ` 错误码 ${code}` : ''}${msg ? `：${msg}` : ''}`;
  return new CatchVenueOrderError('bitget', definite ? 'rejected' : 'uncertain', `Bitget ${definite ? '拒绝' : '未确认'}${what}（${detail}）`, opts);
}

function extractBitgetOrderFeeUsd(row: Record<string, unknown>): string | null {
  if (Array.isArray(row.feeDetail) && row.feeDetail.length > 0) {
    let total = 0;
    let seen = false;
    for (const item of row.feeDetail) {
      if (!isRecord(item)) continue;
      if (item.feeCoin !== undefined && String(item.feeCoin).toUpperCase() !== 'USDT') continue;
      const cost = parseFeeCost(item.fee ?? item.totalFee, true);
      if (cost !== null) {
        const n = Number(cost);
        if (Number.isFinite(n)) {
          total += n;
          seen = true;
        }
      }
    }
    if (seen) return total.toFixed(8).replace(/\.?0+$/, '') || '0';
  }
  return parseFeeCost(row.fee ?? row.totalFee, true);
}

export function parseBitgetOrderDetailReport(
  row: Record<string, unknown>,
  fallbackNowMs: number,
  expectedClientOrderId?: string,
): VenueOrderReport {
  const venueSymbol = typeof row.symbol === 'string' ? row.symbol : '';
  const resolved = cexWickBitgetSymbolOf(venueSymbol);
  if (!resolved) throw new ShapeError(`Bitget 委托合约无效: ${venueSymbol}`);
  const orderId = identifier(row.orderId, 'Bitget 订单号');
  const clientOrderId = typeof row.clientOid === 'string' ? row.clientOid : '';
  if (expectedClientOrderId && clientOrderId !== expectedClientOrderId) {
    throw new ShapeError(`Bitget 客户单号不符 (${clientOrderId} !== ${expectedClientOrderId})`);
  }
  const side = row.side === 'buy' || row.side === 'sell' ? row.side : (() => { throw new ShapeError('委托方向无效'); })();
  const quantity = bitgetDecimal(row.size, '委托数量');
  const filledRaw = row.baseVolume ?? '0';
  const filledQuantity = filledRaw === undefined || filledRaw === null || filledRaw === '' ? '0' : bitgetDecimal(filledRaw, '成交数量', 'nonnegative');
  if (cmp(filledQuantity, quantity) > 0) throw new ShapeError('Bitget 成交数量超过委托数量');
  const state = typeof row.state === 'string' ? row.state : typeof row.status === 'string' ? row.status : '';
  const status = ORDER_STATES[state];
  if (!status) throw new ShapeError(`Bitget 委托状态无效: ${state || '缺失'}`);
  const finalStatus: VenueOrderStatus = status !== 'filled' && status !== 'canceled'
    ? (isZero(filledQuantity) ? 'new' : 'partially-filled')
    : status;
  if (finalStatus === 'filled' && cmp(filledQuantity, quantity) !== 0) {
    throw new ShapeError('Bitget 已成交委托成交量不足');
  }
  const price = row.price !== undefined && row.price !== null && row.price !== '' && row.price !== '0'
    ? bitgetDecimal(row.price, '委托限价', 'nonnegative')
    : null;
  const cleanPrice = price && !isZero(price) ? price : null;
  const averagePrice = !isZero(filledQuantity) && row.priceAvg !== undefined && row.priceAvg !== null && row.priceAvg !== ''
    ? (() => {
        const avg = bitgetDecimal(row.priceAvg, '成交均价', 'nonnegative');
        return isZero(avg) ? null : avg;
      })()
    : null;
  const updatedAt = optionalMillis(row.uTime ?? row.cTime, '委托时间') ?? fallbackNowMs;
  const feeUsd = extractBitgetOrderFeeUsd(row);
  return {
    venue: 'bitget',
    clientOrderId,
    orderId,
    symbol: resolved.symbol,
    side,
    positionSide: 'BOTH',
    price: cleanPrice,
    quantity,
    filledQuantity,
    averagePrice,
    status: finalStatus,
    updateTime: updatedAt,
    fillPriceAt: updatedAt,
    ...(feeUsd !== null ? { feeUsd } : {}),
  };
}

export interface BitgetWickRestOptions {
  credentials?: () => BitgetKey | BitgetCredentials | null;
  accountId?: string;
  market?: BitgetMarket;
  fetchImpl?: FetchLike;
  host?: string;
  now?: () => number;
  monotonic?: () => number;
  timeoutMs?: number;
}

export function createBitgetWickRest(options: BitgetWickRestOptions = {}) {
  const fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init));
  const host = options.host ?? BITGET_HOST;
  const now = options.now ?? Date.now;
  const monotonic = options.monotonic ?? (options.now ? options.now : () => performance.now());
  const timeoutMs = options.timeoutMs ?? 8_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 20_000) {
    throw new Error('Bitget REST 请求超时须在 100–20000 毫秒之间');
  }
  const market = options.market ?? createBitgetMarket({ fetchImpl, now, timeoutMs });

  let offset = 0;
  let synced: { at: number; mono: number } | null = null;
  let denial: { apiKey: string; at: number } | null = null;
  let catalogSummaryCache: { at: number; summaries: VenueContractSummary[]; bySymbol: Map<string, VenueContractSummary> } | null = null;

  async function syncClock(signal: AbortSignal): Promise<void> {
    const before = now();
    const server = await market.serverTime(signal);
    const after = now();
    const afterMono = monotonic();
    if (after < before || after - before > CLOCK_ROUND_TRIP_MS) {
      throw new ShapeError('时钟校对读取耗时过长');
    }
    const next = Math.round(server - (before + after) / 2);
    if (!Number.isSafeInteger(next) || Math.abs(next) > MAX_CLOCK_OFFSET_MS) {
      throw new ShapeError(`本机时钟与 Bitget 相差约 ${Math.round(next / 1000)} 秒，超过上限`);
    }
    offset = next;
    synced = { at: after, mono: afterMono };
  }

  const clockStale = (): boolean => {
    if (!synced) return true;
    const elapsed = now() - synced.at;
    const elapsedMono = monotonic() - synced.mono;
    return elapsedMono < 0 || elapsedMono > CLOCK_SYNC_TTL_MS || Math.abs(elapsed - elapsedMono) > CLOCK_JUMP_MS;
  };

  function requireCreds(mutation: boolean): BitgetCredentials {
    let creds: BitgetCredentials | null = null;
    try { creds = options.credentials?.() ?? null; } catch { creds = null; }
    if (!creds || !bitgetCredentialsValid(creds)) {
      throw new CatchVenueOrderError('bitget', mutation ? 'not-sent' : 'read-failed', 'Bitget 凭据未配置或无效');
    }
    if (mutation && denial && denial.apiKey === creds.apiKey) {
      throw new CatchVenueOrderError('bitget', 'not-sent', 'Bitget 曾明确拒绝该凭据，须重新通过启动核对');
    }
    return creds;
  }

  async function signedCall(
    method: 'GET' | 'POST',
    path: string,
    params: Record<string, unknown>,
    signal: AbortSignal,
    beforeSend?: () => void,
  ): Promise<{ reply: BitgetReply; outcome: BitgetOutcome }> {
    const mutation = beforeSend !== undefined;
    const creds = requireCreds(mutation);
    if (signal.aborted) {
      throw new CatchVenueOrderError('bitget', mutation ? 'not-sent' : 'read-failed', '请求已取消，未发送');
    }
    if (clockStale()) {
      const { apiKey, apiSecret, passphrase } = creds;
      try {
        await syncClock(signal);
      } catch (err) {
        throw new CatchVenueOrderError('bitget', mutation ? 'not-sent' : 'read-failed', `Bitget 时钟校对失败：${describe(err)}`);
      }
      const current = requireCreds(mutation);
      if (current.apiKey !== apiKey || current.apiSecret !== apiSecret || current.passphrase !== passphrase) {
        throw new CatchVenueOrderError('bitget', mutation ? 'not-sent' : 'read-failed', 'Bitget 校时期间凭据已变更');
      }
    }
    const query = mutation ? '' : bitgetQuery(params as Record<string, string | undefined>);
    const body = mutation ? JSON.stringify(params) : '';
    let headers: Record<string, string>;
    let signedAt: number;
    try {
      signedAt = now() + offset;
      headers = bitgetHeaders(creds, { timestamp: String(signedAt), method, requestPath: path, query, body });
    } catch (err) {
      throw new CatchVenueOrderError('bitget', mutation ? 'not-sent' : 'read-failed', `Bitget 签名失败：${describe(err)}`);
    }
    const rawReply = await exchange(fetchImpl, timeoutMs, {
      url: `${host}${path}${query ? `?${query}` : ''}`,
      method,
      headers,
      allowUnparsed: true,
      ...(mutation ? { body } : {}),
    }, {
      signal,
      ...(mutation ? {
        beforeSend: () => {
          if (now() + offset - signedAt > SIGN_FRESH_MS) throw new Error('Bitget 签名已过期');
          beforeSend();
        },
      } : {}),
    });
    const reply = toBitgetReply(rawReply);
    const outcome = classifyBitgetOutcome(reply);
    if (outcome === 'timestamp') synced = null;
    if (outcome === 'denied') denial = { apiKey: creds.apiKey, at: now() };
    return { reply, outcome };
  }

  async function readSigned(path: string, params: Record<string, string | undefined>, signal: AbortSignal, allowNotFound = false): Promise<unknown | null> {
    const { reply, outcome } = await signedCall('GET', path, params, signal);
    if (outcome === 'ok') return reply.data;
    if (outcome === 'not-found' && allowNotFound) return null;
    throw new VenueError('read-failed', `Bitget 读取失败（HTTP ${reply.status}${reply.code ? ` 错误码 ${reply.code}` : ''}${reply.msg ? `：${reply.msg}` : ''}）`);
  }

  async function loadAllSummaries(signal: AbortSignal): Promise<{ summaries: VenueContractSummary[]; bySymbol: Map<string, VenueContractSummary> }> {
    const t = now();
    if (catalogSummaryCache && t >= catalogSummaryCache.at && t - catalogSummaryCache.at < 30_000) {
      return catalogSummaryCache;
    }
    const rawMap = await market.catalog(signal);
    const summaries: VenueContractSummary[] = [];
    const bySymbol = new Map<string, VenueContractSummary>();
    for (const [venueSymbol, row] of rawMap) {
      if (!cexWickBitgetSymbolOf(venueSymbol)) continue;
      try {
        const parsed = parseCexWickBitgetContract(venueSymbol, row);
        summaries.push(parsed);
        bySymbol.set(parsed.symbol, parsed);
      } catch { /* skip equity / invalid / non-USDT */ }
    }
    catalogSummaryCache = { at: now(), summaries, bySymbol };
    return catalogSummaryCache;
  }

  async function findOrderInternal(
    symbol: string,
    clientOrderId: string,
    signal: AbortSignal,
    orderId?: string | null,
  ): Promise<VenueOrderReport | null> {
    const resolved = cexWickBitgetSymbolOf(symbol);
    if (!resolved) throw new VenueError('read-failed', `Bitget 不支持合约 ${symbol}`);
    const byId = orderId != null && /^\d{1,30}$/.test(orderId);
    const data = await readSigned('/api/v2/mix/order/detail', {
      symbol: resolved.venueSymbol,
      productType: BITGET_PRODUCT_TYPE,
      ...(byId ? { orderId: orderId! } : { clientOid: clientOrderId }),
    }, signal, true);
    if (data === null) return null;
    try {
      const row = record(data, 'Bitget 委托详情');
      return parseBitgetOrderDetailReport(row, now(), clientOrderId);
    } catch (err) {
      if (err instanceof ShapeError) throw new VenueError('read-failed', `Bitget 查单回报无法解析：${err.message}`);
      throw err;
    }
  }

  return {
    clearDenial(): void {
      denial = null;
    },

    async allLimitRules({ signal }: { signal: AbortSignal }): Promise<VenueContractSummary[]> {
      return (await loadAllSummaries(signal)).summaries;
    },

    async limitRule(symbol: string, { signal }: { signal: AbortSignal }): Promise<VenueContractSummary> {
      const found = (await loadAllSummaries(signal)).bySymbol.get(symbol);
      if (!found) throw new VenueError('read-failed', `Bitget 没有合约 ${symbol}`);
      return found;
    },

    async tickers24h({ signal }: { signal: AbortSignal }): Promise<VenueTicker24h[]> {
      const { data } = await market.publicGet('/api/v2/mix/market/tickers', { productType: BITGET_PRODUCT_TYPE }, signal, 4 * 1024 * 1024);
      const rows = list(data, 'Bitget 24h 行情', 5_000);
      const out: VenueTicker24h[] = [];
      for (const item of rows) {
        if (!isRecord(item) || typeof item.symbol !== 'string') continue;
        const resolved = cexWickBitgetSymbolOf(item.symbol);
        if (!resolved) continue;
        try {
          const lastPrice = parseDecimalFlexible(item.lastPr, '最新价', 'positive');
          const quoteVolume = parseDecimalFlexible(item.usdtVolume ?? item.quoteVolume ?? '0', '24h 成交额', 'nonnegative');
          out.push({ symbol: resolved.symbol, lastPrice, quoteVolume, count: null });
        } catch { /* skip single malformed row */ }
      }
      return out;
    },

    async premiumIndex({ signal }: { signal: AbortSignal }): Promise<VenuePremiumIndex[]> {
      const { data } = await market.publicGet('/api/v2/mix/market/tickers', { productType: BITGET_PRODUCT_TYPE }, signal, 4 * 1024 * 1024);
      const rows = list(data, 'Bitget 资金费快照', 5_000);
      const out: VenuePremiumIndex[] = [];
      for (const item of rows) {
        if (!isRecord(item) || typeof item.symbol !== 'string') continue;
        const resolved = cexWickBitgetSymbolOf(item.symbol);
        if (!resolved) continue;
        try {
          const markPrice = parseDecimalFlexible(item.markPrice, '标记价', 'positive');
          const indexPrice = item.indexPrice !== undefined && item.indexPrice !== null && item.indexPrice !== ''
            ? parseDecimalFlexible(item.indexPrice, '指数价', 'positive')
            : null;
          const lastFundingRate = parseDecimalFlexible(item.fundingRate ?? '0', '资金费率', 'any');
          const nextFundingTime = optionalMillis(item.nextUpdate ?? item.fundingTime, '下次结算时间') ?? 0;
          out.push({ symbol: resolved.symbol, markPrice, indexPrice, lastFundingRate, nextFundingTime });
        } catch { /* skip single malformed row */ }
      }
      return out;
    },

    async depth(symbol: string, limit: number, { signal }: { signal: AbortSignal }): Promise<VenueDepth> {
      const resolved = cexWickBitgetSymbolOf(symbol);
      if (!resolved) throw new VenueError('read-failed', `Bitget 不支持合约 ${symbol}`);
      const bitgetLimit: BitgetBookLimit = limit <= 1 ? '1' : limit <= 5 ? '5' : limit <= 15 ? '15' : limit <= 50 ? '50' : 'max';
      const startedAt = now();
      const { data } = await market.publicGet('/api/v2/mix/market/merge-depth', {
        symbol: resolved.venueSymbol,
        productType: BITGET_PRODUCT_TYPE,
        limit: bitgetLimit,
      }, signal, 1024 * 1024);
      const body = record(data, 'Bitget 盘口');
      const parseLevels = (rawLevels: unknown, label: string, descending: boolean): [string, string][] => {
        const items = list(rawLevels, label, 500);
        const out: [string, string][] = [];
        let prevPrice: string | null = null;
        for (const item of items) {
          const pair = list(item, label, 3);
          if (pair.length < 2) throw new ShapeError(`${label}档位无效`);
          const p = bitgetDecimal(pair[0], `${label}价格`);
          const q = bitgetDecimal(pair[1], `${label}数量`);
          if (prevPrice !== null && (descending ? cmp(p, prevPrice) >= 0 : cmp(p, prevPrice) <= 0)) {
            throw new ShapeError(`${label}价格顺序无效`);
          }
          prevPrice = p;
          out.push([p, q]);
        }
        return out;
      };
      const bids = parseLevels(body.bids, '买盘', true);
      const asks = parseLevels(body.asks, '卖盘', false);
      if (bids.length && asks.length && cmp(bids[0]![0], asks[0]![0]) >= 0) {
        throw new VenueError('read-failed', 'Bitget 盘口交叉');
      }
      return {
        symbol,
        bids,
        asks,
        lastUpdateId: null,
        venueTime: millis(body.ts, '盘口时间'),
        receivedAt: startedAt,
      };
    },

    async getPositionMode({ signal }: { signal: AbortSignal }): Promise<'one-way' | 'hedge'> {
      const data = await readSigned('/api/v2/mix/account/account', {
        symbol: 'BTCUSDT',
        productType: BITGET_PRODUCT_TYPE,
        marginCoin: 'USDT',
      }, signal);
      const account = record(data, 'Bitget 账户');
      if (account.posMode === 'one_way_mode') {
        denial = null;
        return 'one-way';
      }
      if (account.posMode === 'hedge_mode') return 'hedge';
      throw new VenueError('read-failed', 'Bitget 持仓模式无法识别');
    },

    async accountBalance({ signal }: { signal: AbortSignal }): Promise<VenueAccountBalance> {
      const startedAt = now();
      const data = await readSigned('/api/v2/mix/account/accounts', { productType: BITGET_PRODUCT_TYPE }, signal);
      const rows = list(data, 'Bitget 合约账户', 50).map(item => record(item, '合约账户'));
      const usdt = rows.find(row => typeof row.marginCoin === 'string' && row.marginCoin.toUpperCase() === 'USDT');
      if (!usdt) throw new VenueError('read-failed', 'Bitget 缺少 USDT 保证金账户');
      const accountEquity = bitgetDecimal(usdt.accountEquity, '账户权益', 'any');
      const totalMarginBalance = usdt.usdtEquity !== undefined && usdt.usdtEquity !== null && usdt.usdtEquity !== ''
        ? bitgetDecimal(usdt.usdtEquity, 'USDT 折算权益', 'any')
        : accountEquity;
      const availableRaw = usdt.crossedMaxAvailable ?? usdt.available ?? '0';
      const availableBalance = bitgetDecimal(availableRaw, '可用余额', 'any');
      const totalInitialMargin = usdt.crossedMargin !== undefined && usdt.crossedMargin !== null && usdt.crossedMargin !== ''
        ? bitgetDecimal(usdt.crossedMargin, '占用保证金', 'nonnegative')
        : null;
      const creds = requireCreds(false) as BitgetKey;
      const accountId = options.accountId ?? (typeof creds.userId === 'string' && creds.userId ? creds.userId : 'bitget');
      return {
        venue: 'bitget',
        accountId,
        canTrade: true,
        availableBalance,
        totalWalletBalance: accountEquity,
        totalMarginBalance,
        totalInitialMargin,
        totalPositionInitialMargin: null,
        totalOpenOrderInitialMargin: null,
        receivedAt: startedAt,
      };
    },

    async positions({ signal }: { signal: AbortSignal }): Promise<VenuePositionRow[]> {
      const data = await readSigned('/api/v2/mix/position/all-position', {
        productType: BITGET_PRODUCT_TYPE,
        marginCoin: 'USDT',
      }, signal);
      const rows = list(data, 'Bitget 持仓', 2_000);
      const out: VenuePositionRow[] = [];
      for (const item of rows) {
        const row = record(item, '持仓行');
        const venueSymbol = typeof row.symbol === 'string' ? row.symbol : '';
        const resolved = cexWickBitgetSymbolOf(venueSymbol);
        if (!resolved) continue;
        const holdSide = row.holdSide === 'long' || row.holdSide === 'short' ? row.holdSide : null;
        if (!holdSide) continue;
        const qty = bitgetDecimal(row.total ?? '0', '持仓数量', 'nonnegative');
        const amount = isZero(qty) ? '0' : holdSide === 'short' ? `-${qty}` : qty;
        const entryPrice = bitgetDecimal(row.openPriceAvg ?? '0', '开仓均价', 'nonnegative');
        const markPrice = bitgetDecimal(row.markPrice ?? '0', '标记价', 'nonnegative');
        const unrealizedProfit = bitgetDecimal(row.unrealizedPL ?? '0', '未实现盈亏', 'any');
        const updateTime = optionalMillis(row.uTime, '持仓更新时间') ?? now();
        const marginMode = row.marginMode === 'isolated' ? 'isolated' as const : 'crossed' as const;
        out.push({ symbol: resolved.symbol, positionSide: 'BOTH', amount, entryPrice, markPrice, unrealizedProfit, updateTime, marginMode });
      }
      return out;
    },

    async setLeverage(symbol: string, leverage: number, { signal, beforeSend }: { signal: AbortSignal; beforeSend?: () => void }): Promise<{ symbol: string; leverage: number }> {
      const val = Math.trunc(leverage);
      if (!Number.isSafeInteger(val) || val < 1 || val > 50) {
        throw new CatchVenueOrderError('bitget', 'not-sent', 'Bitget 杠杆倍数无效');
      }
      const resolved = cexWickBitgetSymbolOf(symbol);
      if (!resolved) throw new CatchVenueOrderError('bitget', 'not-sent', `Bitget 不支持合约 ${symbol}`);
      const { reply, outcome } = await signedCall('POST', '/api/v2/mix/account/set-leverage', {
        symbol: resolved.venueSymbol,
        productType: BITGET_PRODUCT_TYPE,
        marginCoin: 'USDT',
        leverage: String(val),
      }, signal, beforeSend ?? (() => undefined));
      if (outcome !== 'ok') throw buildBitgetFailure(reply, outcome, '设置杠杆');
      const data = isRecord(reply.data) ? reply.data : null;
      const echoed = Number(data?.crossMarginLeverage ?? data?.leverage ?? val);
      const confirmed = Number.isSafeInteger(echoed) && echoed >= 1 && echoed <= 50 ? echoed : val;
      return { symbol, leverage: confirmed };
    },

    async placeLimit(request: VenueLimitOrderRequest, { signal, beforeSend }: { signal: AbortSignal; beforeSend: () => void }): Promise<VenueOrderReport> {
      const resolved = cexWickBitgetSymbolOf(request.symbol);
      if (!resolved) throw new CatchVenueOrderError('bitget', 'not-sent', `Bitget 不支持合约 ${request.symbol}`);
      if (!/^[A-Za-z0-9]{1,32}$/.test(request.clientOrderId)) {
        throw new CatchVenueOrderError('bitget', 'not-sent', `Bitget clientOid 必须为 1–32 位字母数字: ${request.clientOrderId}`);
      }
      let spec: VenueContractSummary;
      try {
        spec = await this.limitRule(request.symbol, { signal });
        if (!isMultiple(request.quantity, spec.quantityStep) || cmp(request.quantity, spec.minQuantity) < 0 || cmp(request.quantity, spec.maxQuantity) > 0) {
          throw new Error('数量不满足合约规则');
        }
        if (!isMultiple(request.price, spec.tickSize)) {
          throw new Error('价格不满足价格步长');
        }
      } catch (err) {
        throw new CatchVenueOrderError('bitget', 'not-sent', `Bitget 限价下单参数拒绝：${describe(err)}`);
      }
      const tif = request.timeInForce ?? 'GTX';
      const force = tif === 'GTX' ? 'post_only' : tif === 'IOC' ? 'ioc' : 'gtc';
      const body = {
        symbol: resolved.venueSymbol,
        productType: BITGET_PRODUCT_TYPE,
        marginMode: 'crossed',
        marginCoin: 'USDT',
        size: request.quantity,
        price: request.price,
        side: request.side,
        orderType: 'limit',
        force,
        clientOid: request.clientOrderId,
        reduceOnly: request.reduceOnly ? 'YES' : 'NO',
      };
      const { reply, outcome } = await signedCall('POST', '/api/v2/mix/order/place-order', body, signal, beforeSend);
      if (outcome !== 'ok') throw buildBitgetFailure(reply, outcome, '限价下单');
      let orderId: string;
      try {
        const data = record(reply.data, 'Bitget 下单回执');
        if (data.clientOid !== undefined && data.clientOid !== null && data.clientOid !== request.clientOrderId) {
          throw new ShapeError('回执 clientOid 不一致');
        }
        orderId = checkedOrderId(data.orderId, null);
      } catch (err) {
        throw new CatchVenueOrderError('bitget', 'uncertain', `Bitget 下单回执无法解析：${describe(err)}`);
      }
      if (tif === 'IOC') {
        try {
          const queried = await findOrderInternal(request.symbol, request.clientOrderId, signal, orderId);
          if (queried) return queried;
        } catch { /* fall back to new ack; recovery/WS reconciles fills */ }
      }
      return {
        venue: 'bitget',
        clientOrderId: request.clientOrderId,
        orderId,
        symbol: request.symbol,
        side: request.side,
        positionSide: 'BOTH',
        price: request.price,
        quantity: request.quantity,
        filledQuantity: '0',
        averagePrice: null,
        status: 'new',
        updateTime: now(),
        fillPriceAt: now(),
      };
    },

    async placeMarket(request: VenueMarketOrderRequest, { signal, beforeSend }: { signal: AbortSignal; beforeSend: () => void }): Promise<VenueOrderReport> {
      const resolved = cexWickBitgetSymbolOf(request.symbol);
      if (!resolved) throw new CatchVenueOrderError('bitget', 'not-sent', `Bitget 不支持合约 ${request.symbol}`);
      if (!/^[A-Za-z0-9]{1,32}$/.test(request.clientOrderId)) {
        throw new CatchVenueOrderError('bitget', 'not-sent', `Bitget clientOid 无效: ${request.clientOrderId}`);
      }
      let spec: VenueContractSummary;
      try {
        spec = await this.limitRule(request.symbol, { signal });
        if (!isMultiple(request.quantity, spec.quantityStep) || cmp(request.quantity, spec.minQuantity) < 0 || cmp(request.quantity, spec.maxQuantity) > 0) {
          throw new Error('数量不满足合约规则');
        }
      } catch (err) {
        throw new CatchVenueOrderError('bitget', 'not-sent', `Bitget 市价下单参数拒绝：${describe(err)}`);
      }
      const body = {
        symbol: resolved.venueSymbol,
        productType: BITGET_PRODUCT_TYPE,
        marginMode: 'crossed',
        marginCoin: 'USDT',
        size: request.quantity,
        side: request.side,
        orderType: 'market',
        clientOid: request.clientOrderId,
        reduceOnly: request.reduceOnly ? 'YES' : 'NO',
      };
      const { reply, outcome } = await signedCall('POST', '/api/v2/mix/order/place-order', body, signal, beforeSend);
      if (outcome !== 'ok') throw buildBitgetFailure(reply, outcome, '市价下单');
      let orderId: string | null = null;
      try {
        const data = record(reply.data, 'Bitget 市价下单回执');
        orderId = data.orderId != null && data.orderId !== '' ? identifier(data.orderId, '订单号') : null;
      } catch (err) {
        throw new CatchVenueOrderError('bitget', 'uncertain', `Bitget 市价回执无法解析：${describe(err)}`);
      }
      try {
        const queried = await findOrderInternal(request.symbol, request.clientOrderId, signal, orderId);
        if (queried) return queried;
      } catch { /* fall through */ }
      if (!orderId) {
        throw new CatchVenueOrderError('bitget', 'uncertain', 'Bitget 市价单已受理但未返回 orderId 且暂未查到');
      }
      return {
        venue: 'bitget',
        clientOrderId: request.clientOrderId,
        orderId,
        symbol: request.symbol,
        side: request.side,
        positionSide: 'BOTH',
        price: null,
        quantity: request.quantity,
        filledQuantity: '0',
        averagePrice: null,
        status: 'new',
        updateTime: now(),
        fillPriceAt: now(),
      };
    },

    async placeBatchLimit(requests: readonly VenueLimitOrderRequest[], { signal, beforeSend }: { signal: AbortSignal; beforeSend: () => void }): Promise<VenueBatchOrderResult[]> {
      if (requests.length < 1 || requests.length > 20) {
        throw new CatchVenueOrderError('bitget', 'not-sent', 'Bitget 批量下单数量须为 1–20 笔');
      }
      const { bySymbol } = await loadAllSummaries(signal);
      const results = new Array<VenueBatchOrderResult>(requests.length);
      const groups = new Map<string, { idx: number; req: VenueLimitOrderRequest }[]>();
      for (let i = 0; i < requests.length; i++) {
        const req = requests[i]!;
        const spec = bySymbol.get(req.symbol);
        if (!spec || !/^[A-Za-z0-9]{1,32}$/.test(req.clientOrderId)
          || !isMultiple(req.quantity, spec.quantityStep)
          || cmp(req.quantity, spec.minQuantity) < 0
          || cmp(req.quantity, spec.maxQuantity) > 0
          || !isMultiple(req.price, spec.tickSize)) {
          throw new CatchVenueOrderError('bitget', 'not-sent', `Bitget 批量下单 ${req.symbol} 参数无效`);
        }
        let grp = groups.get(req.symbol);
        if (!grp) { grp = []; groups.set(req.symbol, grp); }
        grp.push({ idx: i, req });
      }

      let guardExecuted = false;
      const runBeforeSendOnce = () => {
        if (guardExecuted) return;
        beforeSend();
        guardExecuted = true;
      };

      for (const [symbol, grp] of groups) {
        if (grp.length === 1) {
          const { idx, req } = grp[0]!;
          try {
            const report = await this.placeLimit(req, { signal, beforeSend: runBeforeSendOnce });
            results[idx] = { ok: true, report };
          } catch (err) {
            results[idx] = {
              ok: false,
              error: err instanceof CatchVenueOrderError
                ? err
                : new CatchVenueOrderError('bitget', 'uncertain', describe(err)),
            };
          }
          continue;
        }
        const resolved = cexWickBitgetSymbolOf(symbol)!;
        const orderDataList = grp.map(({ req }) => {
          const tif = req.timeInForce ?? 'GTX';
          return {
            size: req.quantity,
            price: req.price,
            side: req.side,
            orderType: 'limit',
            force: tif === 'GTX' ? 'post_only' : tif === 'IOC' ? 'ioc' : 'gtc',
            clientOid: req.clientOrderId,
            reduceOnly: req.reduceOnly ? 'YES' : 'NO',
          };
        });
        try {
          const { reply, outcome } = await signedCall('POST', '/api/v2/mix/order/batch-place-order', {
            symbol: resolved.venueSymbol,
            productType: BITGET_PRODUCT_TYPE,
            marginMode: 'crossed',
            marginCoin: 'USDT',
            orderDataList,
          }, signal, runBeforeSendOnce);
          if (outcome !== 'ok') {
            const err = buildBitgetFailure(reply, outcome, '批量下单');
            for (const { idx } of grp) results[idx] = { ok: false, error: err };
            continue;
          }
          const data = isRecord(reply.data) ? reply.data : {};
          const successMap = new Map<string, string>();
          const failureMap = new Map<string, { code: string | null; msg: string }>();
          for (const item of Array.isArray(data.successList) ? data.successList : []) {
            if (isRecord(item) && typeof item.clientOid === 'string' && item.orderId != null) {
              successMap.set(item.clientOid, String(item.orderId));
            }
          }
          for (const item of Array.isArray(data.failureList) ? data.failureList : []) {
            if (isRecord(item) && typeof item.clientOid === 'string') {
              const code = item.errorCode != null ? String(item.errorCode) : null;
              const msg = scrubVenueText(item.errorMsg);
              failureMap.set(item.clientOid, { code, msg });
            }
          }
          const ts = now();
          for (const { idx, req } of grp) {
            const okOrderId = successMap.get(req.clientOrderId);
            if (okOrderId) {
              results[idx] = {
                ok: true,
                report: {
                  venue: 'bitget',
                  clientOrderId: req.clientOrderId,
                  orderId: okOrderId,
                  symbol: req.symbol,
                  side: req.side,
                  positionSide: 'BOTH',
                  price: req.price,
                  quantity: req.quantity,
                  filledQuantity: '0',
                  averagePrice: null,
                  status: 'new',
                  updateTime: ts,
                  fillPriceAt: ts,
                },
              };
              continue;
            }
            const failInfo = failureMap.get(req.clientOrderId);
            if (failInfo) {
              const synthReply: HttpReply = { status: 400, data: { code: failInfo.code, msg: failInfo.msg } };
              const bReply = toBitgetReply(synthReply);
              results[idx] = { ok: false, error: buildBitgetFailure(bReply, classifyBitgetOutcome(bReply), '批量单条下单') };
              continue;
            }
            results[idx] = {
              ok: false,
              error: new CatchVenueOrderError('bitget', 'uncertain', 'Bitget 批量下单未回传该笔结果'),
            };
          }
        } catch (err) {
          const orderErr = err instanceof CatchVenueOrderError
            ? err
            : new CatchVenueOrderError('bitget', 'uncertain', describe(err));
          for (const { idx } of grp) results[idx] = { ok: false, error: orderErr };
        }
      }
      return results;
    },

    async modifyLimit(request: VenueModifyOrderRequest, { signal, beforeSend }: { signal: AbortSignal; beforeSend: () => void }): Promise<{ missing: true } | VenueOrderReport> {
      const resolved = cexWickBitgetSymbolOf(request.symbol);
      if (!resolved) throw new CatchVenueOrderError('bitget', 'not-sent', `Bitget 不支持合约 ${request.symbol}`);
      const byId = request.orderId != null && /^\d{1,30}$/.test(request.orderId);
      const body = {
        symbol: resolved.venueSymbol,
        productType: BITGET_PRODUCT_TYPE,
        ...(byId ? { orderId: request.orderId! } : { clientOid: request.clientOrderId }),
        newClientOid: request.clientOrderId,
        newSize: request.quantity,
        newPrice: request.price,
      };
      const { reply, outcome } = await signedCall('POST', '/api/v2/mix/order/modify-order', body, signal, beforeSend);
      if (outcome === 'not-found' || outcome === 'nothing-to-cancel') return { missing: true };
      if (outcome !== 'ok') throw buildBitgetFailure(reply, outcome, '改单', { duplicateIsRejected: true });
      const data = isRecord(reply.data) ? reply.data : {};
      const nextOrderId = data.orderId != null && data.orderId !== '' ? String(data.orderId) : (request.orderId ?? '');
      const nextClientOid = typeof data.clientOid === 'string' && data.clientOid ? data.clientOid : request.clientOrderId;
      return {
        venue: 'bitget',
        clientOrderId: nextClientOid,
        orderId: nextOrderId,
        symbol: request.symbol,
        side: request.side,
        positionSide: 'BOTH',
        price: request.price,
        quantity: request.quantity,
        filledQuantity: '0',
        averagePrice: null,
        status: 'new',
        updateTime: now(),
        fillPriceAt: now(),
      };
    },

    async cancelOrder(
      symbol: string,
      clientOrderId: string,
      { signal, beforeSend, orderId }: { signal: AbortSignal; beforeSend: () => void; orderId?: string | null },
    ): Promise<{ missing: true } | VenueOrderReport> {
      const resolved = cexWickBitgetSymbolOf(symbol);
      if (!resolved) throw new CatchVenueOrderError('bitget', 'not-sent', `Bitget 不支持合约 ${symbol}`);
      const byId = orderId != null && /^\d{1,30}$/.test(orderId);
      const body = {
        symbol: resolved.venueSymbol,
        productType: BITGET_PRODUCT_TYPE,
        marginCoin: 'USDT',
        ...(byId ? { orderId: orderId! } : { clientOid: clientOrderId }),
      };
      const { reply, outcome } = await signedCall('POST', '/api/v2/mix/order/cancel-order', body, signal, beforeSend);
      if (outcome === 'not-found' || outcome === 'nothing-to-cancel') return { missing: true };
      if (outcome !== 'ok') throw buildBitgetFailure(reply, outcome, '撤单');
      const ackData = isRecord(reply.data) ? reply.data : null;
      if (!ackData
        || (ackData.clientOid !== undefined && ackData.clientOid !== null && ackData.clientOid !== '' && ackData.clientOid !== clientOrderId)
        || (byId && ackData.orderId !== undefined && ackData.orderId !== null && String(ackData.orderId) !== orderId)) {
        throw new CatchVenueOrderError('bitget', 'uncertain', 'Bitget 撤单应答与原单身份不符');
      }
      let queried: VenueOrderReport | null;
      try {
        queried = await findOrderInternal(symbol, clientOrderId, signal, orderId);
        if (!queried && !signal.aborted) {
          await new Promise<void>(resolve => {
            const t = setTimeout(resolve, 50);
            t.unref?.();
          });
          if (!signal.aborted) {
            queried = await findOrderInternal(symbol, clientOrderId, signal, orderId);
          }
        }
      } catch (err) {
        throw new CatchVenueOrderError('bitget', 'uncertain', `Bitget 撤单已受理，但查单确认失败：${describe(err)}`);
      }
      if (!queried) {
        throw new CatchVenueOrderError('bitget', 'uncertain', 'Bitget 撤单已受理，但暂时查不到该委托');
      }
      return queried;
    },

    async cancelAllOpenOrders(symbol: string, { signal, beforeSend }: { signal: AbortSignal; beforeSend: () => void }): Promise<void> {
      const resolved = cexWickBitgetSymbolOf(symbol);
      if (!resolved) throw new CatchVenueOrderError('bitget', 'not-sent', `Bitget 不支持合约 ${symbol}`);
      const open = await this.allOpenOrdersDetailed({ signal });
      const matching = open.filter(o => o.symbol === symbol && o.clientOrderId.startsWith('cw'));
      if (matching.length === 0) {
        beforeSend();
        return;
      }
      const MAX_BATCH_CANCEL = 50;
      for (let i = 0; i < matching.length; i += MAX_BATCH_CANCEL) {
        const orderIdList = matching.slice(i, i + MAX_BATCH_CANCEL).map(o => ({ orderId: o.orderId }));
        try {
          const { reply, outcome } = await signedCall('POST', '/api/v2/mix/order/batch-cancel-orders', {
            symbol: resolved.venueSymbol,
            productType: BITGET_PRODUCT_TYPE,
            marginCoin: 'USDT',
            orderIdList,
          }, signal, beforeSend);
          if (outcome !== 'ok' && outcome !== 'nothing-to-cancel' && outcome !== 'not-found') {
            throw buildBitgetFailure(reply, outcome, '整币撤单');
          }
        } catch (error) {
          if (i === 0) throw error;
          throw new CatchVenueOrderError('bitget', 'uncertain', `Bitget 部分批次已发送，须核对原单：${describe(error)}`);
        }
      }
    },

    async queryOrder(symbol: string, clientOrderId: string, { signal, orderId }: { signal: AbortSignal; orderId?: string | null }): Promise<VenueOrderReport | null> {
      return findOrderInternal(symbol, clientOrderId, signal, orderId);
    },

    async allOpenOrdersDetailed({ signal }: { signal: AbortSignal }): Promise<VenueOpenOrderSummary[]> {
      const out: VenueOpenOrderSummary[] = [];
      const seenOrders = new Set<string>();
      let cursor: string | undefined;
      for (let page = 0; page < MAX_ORDER_PAGES; page++) {
        const data = record(await readSigned('/api/v2/mix/order/orders-pending', {
          productType: BITGET_PRODUCT_TYPE,
          limit: String(PAGE_SIZE),
          ...(cursor ? { idLessThan: cursor } : {}),
        }, signal), 'Bitget 活动委托');
        const rows = data.entrustedList === null || data.entrustedList === undefined
          ? []
          : list(data.entrustedList, 'Bitget 活动委托', PAGE_SIZE);
        for (const item of rows) {
          const row = record(item, 'Bitget 活动委托行');
          const venueSymbol = typeof row.symbol === 'string' ? row.symbol : '';
          if (!cexWickBitgetSymbolOf(venueSymbol)) continue;
          const report = parseBitgetOrderDetailReport(row, now());
          if (seenOrders.has(report.orderId)) throw new VenueError('read-failed', 'Bitget 活动委托翻页重复');
          seenOrders.add(report.orderId);
          out.push({
            venue: 'bitget',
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
        const next = identifier(data.endId, '分页游标');
        if (next === cursor) throw new VenueError('read-failed', 'Bitget 活动委托翻页游标未前进');
        cursor = next;
      }
      throw new VenueError('read-failed', `Bitget 活动委托超过 ${MAX_ORDER_PAGES} 页`);
    },
  };
}
