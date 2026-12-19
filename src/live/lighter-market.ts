// Lighter 主网（USDC）与 Lighter RH（USDG）公开行情、合约核验与盘口读取（docs/native-spread.md）。
// 只读公开接口；数量、价格与定点换算全程使用 decimal.ts 字符串与 BigInt，不经浮点（L208）。
import { createHash } from 'node:crypto';
import { VenueError } from '../connector.ts';
import type { Instrument } from '../contracts.ts';
import { bandEdge, cmp, fromUnits, mul, units } from '../decimal.ts';
import { exchange, isRecord, type FetchLike } from './http.ts';
import { adaptNativeWebSocket } from './low-latency-ws.ts';
import { isNativeSymbol, knownEquityTickerOf, verifiedEquityBase } from './native-symbols.ts';
import { ShapeError, cacheBounded, cashAmount, list, record, untilAborted } from './values.ts';

export type LighterVenue = 'lighter' | 'rh-lighter';

export interface LighterVenueConfig {
  readonly host: string;
  readonly stream: string;
  readonly chainId: number;
  readonly settleAsset: 'USDC' | 'USDG';
  readonly name: string;
}

export const LIGHTER_VENUES: Readonly<Record<LighterVenue, LighterVenueConfig>> = {
  lighter: {
    host: 'https://mainnet.zklighter.elliot.ai',
    stream: 'wss://mainnet.zklighter.elliot.ai/stream?readonly=true',
    chainId: 304,
    settleAsset: 'USDC',
    name: 'Lighter',
  },
  'rh-lighter': {
    host: 'https://api.rh.lighter.xyz',
    stream: 'wss://api.rh.lighter.xyz/stream?readonly=true',
    chainId: 466324,
    settleAsset: 'USDG',
    name: 'Lighter RH',
  },
};

/** 市价单保护限价离对手价的保护幅度（基点，5%）。 */
export const LIGHTER_MARKET_BAND_BPS = 500;
/** Lighter 签名器允许的最大基础数量整数（48-bit 无符号上限）。 */
export const LIGHTER_MAX_BASE_AMOUNT = (1n << 48n) - 1n;
/** Lighter 签名器允许的最大价格整数（32-bit 无符号上限）。 */
export const LIGHTER_MAX_PRICE = (1n << 32n) - 1n;

const SCALE_DIGITS = 18;
const HOUR_MS = 3_600_000;
const MAX_BOOK_LEVELS = 50;
const MAX_DECIMALS = 18;
const NIL_MARKET_INDEX = 255;

/** 主网 AI 为 Artificial Inu，与主流所 Sleepless AI 同名异标。 */
const LIGHTER_MAINNET_EXCLUDED = new Set(['AI']);
/** Lighter RH 的 Pre-IPO 估值口径合约，不参与原生 1:1 跨所套利。 */
const RH_PREIPO_EXCLUDED = new Set(['OPENAI', 'ANTHROPIC', 'SHEIN']);

export interface LighterSymbol {
  base: string;
  venueSymbol: string;
  assetClass: 'crypto' | 'equity';
}

/**
 * 平台合约名（标的 + USDT）对应的 Lighter / Lighter RH 合约名。
 * 主网排除同名异标 `AI`，RH 排除 Pre-IPO（`OPENAI`, `ANTHROPIC`, `SHEIN`）；
 * 已知股票代码只认 `verifiedEquityBase(venue, base) === base`，其余按加密处理。
 */
export function lighterSymbolOf(venue: LighterVenue, symbol: string): LighterSymbol | null {
  if (!isNativeSymbol(symbol)) return null;
  const base = symbol.slice(0, -4);
  if (venue === 'lighter' && LIGHTER_MAINNET_EXCLUDED.has(base)) return null;
  if (venue === 'rh-lighter' && RH_PREIPO_EXCLUDED.has(base)) return null;
  if (knownEquityTickerOf(base) !== null) {
    return verifiedEquityBase(venue, base) === base ? { base, venueSymbol: base, assetClass: 'equity' } : null;
  }
  return { base, venueSymbol: base, assetClass: 'crypto' };
}

/** 10 的整数次幂十进制文本（指数 -18..18）。 */
const pow10 = (exponent: number): string => exponent >= 0 ? `1${'0'.repeat(exponent)}` : `0.${'0'.repeat(-exponent - 1)}1`;

/** 把 Lighter 字符串或有限数字转为规范十进制文本，不经浮点运算。 */
export function lighterDecimal(value: unknown, name: string, sign: 'positive' | 'nonnegative' | 'any' = 'positive'): string {
  const text = typeof value === 'number' && Number.isFinite(value)
    ? (Object.is(value, -0) ? '0' : String(value))
    : typeof value === 'string'
      ? value.trim()
      : null;
  if (text === null || text === '') throw new ShapeError(`${name}缺失`);
  const parsed = cashAmount(text, name);
  if (sign === 'positive' && cmp(parsed, '0') <= 0) throw new ShapeError(`${name}须为正`);
  if (sign === 'nonnegative' && cmp(parsed, '0') < 0) throw new ShapeError(`${name}不能为负`);
  return parsed;
}

export function optionalLighterDecimal(value: unknown, name: string, sign: 'positive' | 'nonnegative' | 'any' = 'positive'): string | null {
  if (value === undefined || value === null || value === '') return null;
  try { return lighterDecimal(value, name, sign); } catch { return null; }
}

function parseDecimals(value: unknown, name: string): number {
  const parsed = typeof value === 'string' && /^\d{1,2}$/.test(value.trim()) ? Number(value.trim()) : value;
  if (typeof parsed !== 'number' || !Number.isSafeInteger(parsed) || parsed < 0 || parsed > MAX_DECIMALS) {
    throw new ShapeError(`${name}无效`);
  }
  return parsed;
}

function exactIntegerField(value: unknown): number | null {
  if (typeof value === 'number') return Number.isSafeInteger(value) ? value : null;
  if (typeof value === 'string' && /^-?\d{1,16}$/.test(value.trim())) {
    const parsed = Number(value.trim());
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  return null;
}

/** 把可能是秒、毫秒或微秒的时间戳规范为毫秒；无效时返回 null。 */
export function normalizeLighterMillis(value: unknown): number | null {
  const parsed = typeof value === 'string' && /^\d{1,18}$/.test(value.trim()) ? Number(value.trim()) : value;
  if (typeof parsed !== 'number' || !Number.isFinite(parsed) || parsed <= 0) return null;
  if (parsed < 1e11) return Math.round(parsed * 1_000);
  if (parsed >= 1e14) return Math.round(parsed / 1_000);
  return Math.round(parsed);
}

/** 将十进制数量精确转换为 Lighter 定点整数（校验精确对齐 `sizeDecimals` 且在 1..2^48-1）。 */
export function toLighterBaseAmount(quantity: string, sizeDecimals: number): number {
  if (!Number.isSafeInteger(sizeDecimals) || sizeDecimals < 0 || sizeDecimals > MAX_DECIMALS) {
    throw new ShapeError('数量精度无效');
  }
  const scaled = units(lighterDecimal(quantity, '委托数量', 'positive'));
  const factor = 10n ** BigInt(SCALE_DIGITS - sizeDecimals);
  if (scaled % factor !== 0n) throw new ShapeError('委托数量不是数量步长的整数倍');
  const raw = scaled / factor;
  if (raw < 1n || raw > LIGHTER_MAX_BASE_AMOUNT) throw new ShapeError('委托数量超出 Lighter 48 位定点上限');
  return Number(raw);
}

/**
 * 将十进制价格转换为 Lighter 定点整数（1..2^32-1）。
 * 买单向下取整、卖单向上取整，保证限价单不越过调用方给出的限价边界。
 */
export function toLighterPrice(price: string, priceDecimals: number, side: 'buy' | 'sell'): number {
  if (!Number.isSafeInteger(priceDecimals) || priceDecimals < 0 || priceDecimals > MAX_DECIMALS) {
    throw new ShapeError('价格精度无效');
  }
  const scaled = units(lighterDecimal(price, '委托价格', 'positive'));
  const factor = 10n ** BigInt(SCALE_DIGITS - priceDecimals);
  const raw = side === 'buy' ? scaled / factor : (scaled + factor - 1n) / factor;
  if (raw < 1n || raw > LIGHTER_MAX_PRICE) throw new ShapeError('委托价格超出 Lighter 32 位定点范围');
  return Number(raw);
}

/** 市价保护限价：买单取卖一 × 1.05 向下对齐步长，卖单取买一 × 0.95 向上对齐步长。 */
export function lighterMarketPrice(side: 'buy' | 'sell', touch: string, tickSize: string): string {
  const result = bandEdge(touch, LIGHTER_MARKET_BAND_BPS, side === 'buy' ? 'up' : 'down', tickSize);
  if (cmp(result, '0') <= 0) throw new ShapeError('市价保护价格无效');
  return result;
}

export interface LighterSpec {
  venue: LighterVenue;
  symbol: string;
  base: string;
  venueSymbol: string;
  marketId: number;
  assetClass: 'crypto' | 'equity';
  sizeDecimals: number;
  priceDecimals: number;
  quantityStep: string;
  tickSize: string;
  minQuantity: string;
  maxQuantity: string;
  maxMarketQuantity: string;
  minNotional: string;
  catalogReceivedAt: number;
}

export interface LighterContract extends LighterSpec {
  markPrice: string | null;
  indexPrice: string | null;
  /** 每小时资金费率（小数，已将 Lighter 百分数除以 100）。 */
  fundingRate: string | null;
  fundingIntervalHours: number;
  nextFundingAt: number;
  receivedAt: number;
}

export interface LighterBookLevel {
  price: string;
  quantity: string;
}

export interface LighterBook {
  venue: LighterVenue;
  symbol: string;
  marketId: number;
  bids: LighterBookLevel[];
  asks: LighterBookLevel[];
  /** 盘口原始来源时间戳（交易所未提供时为 null，绝不伪造 receivedAt）。 */
  rawSourceTime: number | null;
  /** 兼容 NativeVenueMarket 数值契约的展示时间（存在真实来源时间时等同 rawSourceTime，否则回落到 receivedAt）。 */
  sourceTime: number;
  receivedAt: number;
}

/** 按 48-bit 上限与 `sizeDecimals` 换算最大基础数量十进制文本，全程 BigInt 无浮点。 */
export function lighterMaxQuantity(sizeDecimals: number): string {
  if (!Number.isSafeInteger(sizeDecimals) || sizeDecimals < 0 || sizeDecimals > MAX_DECIMALS) {
    throw new ShapeError('数量精度无效');
  }
  return fromUnits(LIGHTER_MAX_BASE_AMOUNT * (10n ** BigInt(SCALE_DIGITS - sizeDecimals)));
}

/** 核验 `orderBookDetails` 单行并换算合约规格与行情字段。 */
export function lighterContractOf(venue: LighterVenue, symbol: string, row: Record<string, unknown>, receivedAt: number): LighterContract {
  const config = LIGHTER_VENUES[venue];
  const resolved = lighterSymbolOf(venue, symbol);
  if (!resolved) throw new ShapeError(`${symbol} 在 ${config.name} 没有已核对的 1:1 永续合约`);
  if (row.symbol !== resolved.venueSymbol) throw new ShapeError(`合约目录行与 ${resolved.venueSymbol} 不一致`);
  if (row.market_type !== 'perp') throw new ShapeError(`${resolved.venueSymbol} 不是永续合约`);
  if (row.status !== 'active') throw new ShapeError(`${resolved.venueSymbol} 当前不可交易`);
  const marketId = exactIntegerField(row.market_id);
  if (marketId === null || marketId < 0 || marketId === NIL_MARKET_INDEX || BigInt(marketId) > LIGHTER_MAX_BASE_AMOUNT) {
    throw new ShapeError(`${resolved.venueSymbol} 市场编号无效`);
  }
  const fpm = exactIntegerField(row.funding_premium_multiplier);
  const multiplier = row.multiplier === undefined ? undefined : exactIntegerField(row.multiplier);
  const quoteMultiplier = row.quote_multiplier === undefined ? undefined : exactIntegerField(row.quote_multiplier);
  if (resolved.assetClass === 'crypto') {
    if (fpm !== 100) throw new ShapeError(`${resolved.venueSymbol} 资金费档位不是标准加密永续`);
    if (multiplier !== undefined && multiplier !== 1) throw new ShapeError(`${resolved.venueSymbol} 合约乘数不是 1`);
    if (quoteMultiplier !== undefined && quoteMultiplier !== 1) throw new ShapeError(`${resolved.venueSymbol} 报价乘数不是 1`);
  } else {
    if (verifiedEquityBase(venue, resolved.venueSymbol) !== resolved.venueSymbol) {
      throw new ShapeError(`${resolved.venueSymbol} 未通过 ${config.name} 股票/ETF 核验`);
    }
    if (fpm !== 50 || multiplier !== 1 || quoteMultiplier !== 1) {
      throw new ShapeError(`${resolved.venueSymbol} 股票/ETF 合约单位或资金费档位不符合 1:1 规则`);
    }
  }
  const sizeDecimals = parseDecimals(row.supported_size_decimals ?? row.size_decimals, '数量小数位');
  const priceDecimals = parseDecimals(row.supported_price_decimals ?? row.price_decimals, '价格小数位');
  const quantityStep = pow10(-sizeDecimals);
  const tickSize = pow10(-priceDecimals);
  const rawMinQty = row.min_base_amount === undefined || row.min_base_amount === null || row.min_base_amount === ''
    ? quantityStep
    : lighterDecimal(row.min_base_amount, '最小数量', 'nonnegative');
  const minQuantity = cmp(rawMinQty, quantityStep) < 0 ? quantityStep : rawMinQty;
  const maxQuantity = lighterMaxQuantity(sizeDecimals);
  if (cmp(minQuantity, maxQuantity) > 0) throw new ShapeError('合约最小数量超过最大数量上限');
  const minNotional = row.min_quote_amount === undefined || row.min_quote_amount === null || row.min_quote_amount === ''
    ? '0'
    : lighterDecimal(row.min_quote_amount, '最小下单金额', 'nonnegative');

  // Lighter `current_funding_rate` 为每小时百分数（如 "0.01" 表示 0.01% = 0.0001），精确乘 0.01 转为小数。
  const pctRate = optionalLighterDecimal(row.current_funding_rate, '资金费率', 'any');
  const fundingRate = pctRate === null ? null : mul(pctRate, '0.01');
  const nextFundingAt = (Math.floor(receivedAt / HOUR_MS) + 1) * HOUR_MS;

  return {
    venue,
    symbol,
    base: resolved.base,
    venueSymbol: resolved.venueSymbol,
    marketId,
    assetClass: resolved.assetClass,
    sizeDecimals,
    priceDecimals,
    quantityStep,
    tickSize,
    minQuantity,
    maxQuantity,
    maxMarketQuantity: maxQuantity,
    minNotional,
    catalogReceivedAt: receivedAt,
    markPrice: optionalLighterDecimal(row.mark_price, '标记价', 'positive'),
    indexPrice: optionalLighterDecimal(row.index_price, '指数价', 'positive'),
    fundingRate,
    fundingIntervalHours: 1,
    nextFundingAt,
    receivedAt,
  };
}

export function lighterInstrument(spec: LighterSpec): Instrument {
  const config = LIGHTER_VENUES[spec.venue];
  const fields = {
    contractSize: '1',
    tickSize: spec.tickSize,
    quantityStep: spec.quantityStep,
    minQuantity: spec.minQuantity,
    maxQuantity: spec.maxQuantity,
    maxMarketQuantity: spec.maxMarketQuantity,
    minNotional: spec.minNotional,
  };
  const prefix = spec.venue === 'rh-lighter' ? 'rh' : 'lt';
  return {
    venue: spec.venue,
    symbol: spec.symbol,
    kind: 'linear-perpetual',
    settleAsset: config.settleAsset,
    ...fields,
    catalogVersion: `${prefix}-${createHash('sha256').update(JSON.stringify([spec.venue, spec.venueSymbol, spec.marketId, spec.assetClass, fields])).digest('hex').slice(0, 16)}`,
    assetClass: spec.assetClass,
  };
}

/** 聚合 REST `orderBookOrders` 或 WS `order_book` 原始档位（买盘降序、卖盘升序），全程精确十进制。 */
export function aggregateLighterBookSide(rows: unknown, name: string, descending: boolean): LighterBookLevel[] {
  const items = list(rows, name, 2_000);
  const aggregated = new Map<bigint, bigint>();
  for (const item of items) {
    const row = record(item, name);
    const priceStr = lighterDecimal(row.price, `${name}价格`, 'positive');
    const rawQty = row.remaining_base_amount ?? row.size;
    const qtyStr = lighterDecimal(rawQty, `${name}数量`, 'nonnegative');
    const qtyUnits = units(qtyStr);
    if (qtyUnits === 0n) continue;
    const priceUnits = units(priceStr);
    aggregated.set(priceUnits, (aggregated.get(priceUnits) ?? 0n) + qtyUnits);
  }
  const sorted = [...aggregated.entries()]
    .sort((a, b) => (descending ? (b[0] > a[0] ? 1 : b[0] < a[0] ? -1 : 0) : (a[0] > b[0] ? 1 : a[0] < b[0] ? -1 : 0)))
    .slice(0, MAX_BOOK_LEVELS)
    .map(([priceUnits, qtyUnits]): LighterBookLevel => ({ price: fromUnits(priceUnits), quantity: fromUnits(qtyUnits) }));
  if (sorted.length === 0) throw new ShapeError(`${name}为空`);
  return sorted;
}

export interface LighterSocketLike {
  readyState?: number;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: unknown) => void) | null;
  onerror: ((event: unknown) => void) | null;
  send(data: string): void;
  close(): void;
}

export interface LighterMarketOptions {
  venue: LighterVenue;
  fetchImpl?: FetchLike;
  now?: () => number;
  timeoutMs?: number;
  catalogTtlMs?: number;
  /** 测试注入：覆盖盘口读取逻辑。 */
  readBook?: (spec: LighterSpec, signal: AbortSignal) => Promise<LighterBook>;
  /** 测试或自定义传输注入：短连只读 WS 工厂（默认使用 Node 全局 WebSocket）。 */
  connectSocket?: (url: string) => LighterSocketLike;
}

export type LighterMarket = ReturnType<typeof createLighterMarket>;

interface CatalogSnapshot {
  rows: Map<string, Record<string, unknown>>;
  receivedAt: number;
  expiresAt: number;
}

export function createLighterMarket(options: LighterMarketOptions) {
  const venue = options.venue;
  const config = LIGHTER_VENUES[venue];
  const fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init));
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? 8_000;
  const catalogTtlMs = options.catalogTtlMs ?? 60_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 15_000) {
    throw new Error(`${config.name} 行情单次请求超时须在 100–15000 毫秒之间`);
  }
  const allowWsFallback = options.connectSocket !== undefined || options.fetchImpl === undefined;
  const connectSocket: (url: string) => LighterSocketLike = options.connectSocket
    ?? (url => adaptNativeWebSocket(new globalThis.WebSocket(url)));

  let catalogCache: CatalogSnapshot | null = null;
  let catalogFlight: { read: Promise<CatalogSnapshot>; owner: AbortSignal } | null = null;
  const contractCache = new Map<string, { contract: LighterContract; expiresAt: number }>();

  async function loadCatalog(signal: AbortSignal): Promise<CatalogSnapshot> {
    const reply = await exchange(fetchImpl, timeoutMs, {
      url: `${config.host}/api/v1/orderBookDetails`,
      method: 'GET',
      headers: { accept: 'application/json' },
      maxBytes: 6 * 1024 * 1024,
    }, { signal });
    const body = isRecord(reply.data) ? reply.data : null;
    if (reply.status !== 200 || body?.code !== 200 || !Array.isArray(body.order_book_details)) {
      throw new VenueError('read-failed', `${config.name} 合约目录读取失败（HTTP ${reply.status}）`);
    }
    const receivedAt = now();
    const rows = new Map<string, Record<string, unknown>>();
    const items = list(body.order_book_details, '合约目录', 5_000);
    for (const item of items) {
      const row = record(item, '合约');
      if (row.market_type !== 'perp') continue;
      if (typeof row.symbol !== 'string' || row.symbol.trim().length === 0) continue;
      const sym = row.symbol.trim();
      const existing = rows.get(sym);
      if (existing) {
        if (existing.status === 'active' && row.status === 'active') throw new ShapeError(`合约目录重复：${sym}`);
        if (row.status === 'active') rows.set(sym, row);
        continue;
      }
      rows.set(sym, row);
    }
    return { rows, receivedAt, expiresAt: receivedAt + catalogTtlMs };
  }

  async function readCatalog(signal: AbortSignal, maxAgeMs = catalogTtlMs): Promise<CatalogSnapshot> {
    const cancelMessage = `${config.name} 合约目录读取已取消`;
    for (;;) {
      if (signal.aborted) throw new VenueError('read-failed', cancelMessage);
      const time = now();
      if (catalogCache && time >= catalogCache.receivedAt && time - catalogCache.receivedAt < Math.min(maxAgeMs, catalogTtlMs)) {
        return catalogCache;
      }
      const joined = catalogFlight;
      if (joined) {
        try { return await untilAborted(joined.read, signal, cancelMessage); }
        catch (error) {
          if (joined.owner.aborted && !signal.aborted) continue;
          throw error;
        }
      }
      const flight = { read: loadCatalog(signal), owner: signal };
      flight.read.catch(() => undefined);
      catalogFlight = flight;
      try {
        catalogCache = await flight.read;
        return catalogCache;
      } finally {
        if (catalogFlight === flight) catalogFlight = null;
      }
    }
  }

  async function contract(symbol: string, signal: AbortSignal, maxAgeMs = catalogTtlMs): Promise<LighterContract> {
    const resolved = lighterSymbolOf(venue, symbol);
    if (!resolved) throw new VenueError('read-failed', `${symbol} 在 ${config.name} 没有已核对的 1:1 永续合约`);
    const snapshot = await readCatalog(signal, maxAgeMs);
    const cached = contractCache.get(symbol);
    if (cached && cached.contract.catalogReceivedAt === snapshot.receivedAt) return cached.contract;
    const row = snapshot.rows.get(resolved.venueSymbol);
    if (!row) throw new ShapeError(`${config.name} 合约目录里没有 ${resolved.venueSymbol}`);
    const parsed = lighterContractOf(venue, symbol, row, snapshot.receivedAt);
    cacheBounded(contractCache, symbol, { contract: parsed, expiresAt: snapshot.expiresAt }, now());
    return parsed;
  }

  async function readBookViaWs(spec: LighterSpec, signal: AbortSignal): Promise<LighterBook> {
    if (signal.aborted) throw new VenueError('read-failed', '盘口查询已取消');
    return new Promise<LighterBook>((resolve, reject) => {
      let settled = false;
      let socket: LighterSocketLike;
      try {
        socket = connectSocket(config.stream);
      } catch {
        reject(new VenueError('read-failed', `${config.name} 盘口连接失败`));
        return;
      }
      const cleanup = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        socket.onopen = null;
        socket.onmessage = null;
        socket.onerror = null;
        socket.onclose = null;
        try { socket.close(); } catch { /* ignore */ }
      };
      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      };
      const succeed = (book: LighterBook) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(book);
      };
      const onAbort = () => fail(new VenueError('read-failed', `${config.name} 盘口查询已取消`));
      const timer = setTimeout(() => fail(new VenueError('read-failed', `${config.name} 盘口快照超时`)), timeoutMs);
      (timer as { unref?: () => void }).unref?.();
      signal.addEventListener('abort', onAbort, { once: true });

      socket.onopen = () => {
        if (settled) return;
        try {
          socket.send(JSON.stringify({ type: 'subscribe', channel: `order_book/${spec.marketId}` }));
        } catch {
          fail(new VenueError('read-failed', `${config.name} 盘口订阅发送失败`));
        }
      };
      socket.onerror = () => fail(new VenueError('read-failed', `${config.name} 盘口快照连接失败`));
      socket.onclose = () => fail(new VenueError('read-failed', `${config.name} 盘口快照连接关闭`));
      socket.onmessage = event => {
        if (settled) return;
        let payload: unknown;
        try {
          const text = typeof event.data === 'string'
            ? event.data
            : event.data instanceof ArrayBuffer
              ? Buffer.from(event.data).toString('utf8')
              : ArrayBuffer.isView(event.data)
                ? Buffer.from(event.data.buffer, event.data.byteOffset, event.data.byteLength).toString('utf8')
                : String(event.data);
          payload = JSON.parse(text);
        } catch { return; }
        if (!isRecord(payload)) return;
        if (payload.type === 'ping') {
          try { socket.send(JSON.stringify({ type: 'pong' })); } catch { /* ignore */ }
          return;
        }
        if (payload.channel === `order_book:${spec.marketId}` && payload.type === 'subscribed/order_book') {
          try {
            const bookObj = record(payload.order_book, '盘口');
            const bids = aggregateLighterBookSide(bookObj.bids, '买盘', true);
            const asks = aggregateLighterBookSide(bookObj.asks, '卖盘', false);
            if (cmp(bids[0]!.price, asks[0]!.price) >= 0) throw new ShapeError('盘口交叉');
            const receivedAt = now();
            const rawSourceTime = normalizeLighterMillis(payload.timestamp);
            const sourceTime = rawSourceTime ?? receivedAt;
            succeed({ venue, symbol: spec.symbol, marketId: spec.marketId, bids, asks, rawSourceTime, sourceTime, receivedAt });
          } catch (error) {
            fail(error instanceof Error ? error : new ShapeError('盘口解析失败'));
          }
        }
      };
    });
  }

  async function readBookDefault(spec: LighterSpec, signal: AbortSignal): Promise<LighterBook> {
    let restError: unknown = null;
    try {
      const reply = await exchange(fetchImpl, timeoutMs, {
        url: `${config.host}/api/v1/orderBookOrders?market_id=${spec.marketId}&limit=${MAX_BOOK_LEVELS}`,
        method: 'GET',
        headers: { accept: 'application/json' },
        maxBytes: 1024 * 1024,
        allowUnparsed: true,
      }, { signal });
      const body = isRecord(reply.data) ? reply.data : null;
      if (reply.status === 200 && body?.code === 200 && Array.isArray(body.bids) && Array.isArray(body.asks)) {
        if (body.bids.length > 0 || body.asks.length > 0 || !allowWsFallback) {
          const bids = aggregateLighterBookSide(body.bids, '买盘', true);
          const asks = aggregateLighterBookSide(body.asks, '卖盘', false);
          if (cmp(bids[0]!.price, asks[0]!.price) >= 0) throw new ShapeError('盘口交叉');
          const receivedAt = now();
          const rawSourceTime = normalizeLighterMillis(body.timestamp ?? body.last_updated_at);
          const sourceTime = rawSourceTime ?? receivedAt;
          return { venue, symbol: spec.symbol, marketId: spec.marketId, bids, asks, rawSourceTime, sourceTime, receivedAt };
        }
      } else {
        restError = new VenueError('read-failed', `${config.name} 盘口读取失败（HTTP ${reply.status}）`);
      }
    } catch (error) {
      if (error instanceof ShapeError) throw error;
      if (signal.aborted) throw error;
      restError = error;
    }
    if (allowWsFallback) {
      return readBookViaWs(spec, signal);
    }
    throw restError instanceof Error ? restError : new VenueError('read-failed', `${config.name} 盘口读取失败`);
  }

  return {
    venue,
    config,
    /** 全部永续合约原始行（按 Lighter 合约名索引），持仓归类用。 */
    async catalog(signal: AbortSignal, maxAgeMs = catalogTtlMs): Promise<ReadonlyMap<string, Record<string, unknown>>> {
      return (await readCatalog(signal, maxAgeMs)).rows;
    },
    /** 已核验的合约规格、标记价、指数价与每小时资金费率（兼容 NativeVenueMarket）。 */
    contract,
    /** 读取聚合盘口：优先 REST `orderBookOrders`，缺失时自动回退短连只读 WS `order_book/<marketId>`。 */
    async book(symbol: string, signal: AbortSignal): Promise<LighterBook> {
      const spec = await contract(symbol, signal);
      return options.readBook ? options.readBook(spec, signal) : readBookDefault(spec, signal);
    },
  };
}
