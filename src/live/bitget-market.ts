// Bitget 经典合约（USDT-FUTURES）公开行情与合约核验（docs/native-spread.md《Aster 与 Bitget 场所》）：连接器、双边详情与资金费共用。
// 只读公开接口；数量与价格全程是十进制文本，不经浮点（L208）。
import { createHash } from 'node:crypto';
import { VenueError } from '../connector.ts';
import type { Instrument } from '../contracts.ts';
import { cmp, mul, units } from '../decimal.ts';
import { exchange, isRecord, type FetchLike } from './http.ts';
import { BITGET_HOST, BITGET_PRODUCT_TYPE, bitgetQuery } from './bitget-signing.ts';
import { isNativeSymbol, knownEquityTickerOf, nativeVenueSymbol, verifiedEquityBase, verifiedEquityUnderlyingOf } from './native-symbols.ts';
import { ShapeError, cacheBounded, cashAmount, list, millis, optionalMillis, record } from './values.ts';

export interface BitgetSymbol { base: string; venueSymbol: string; assetClass: 'crypto' | 'equity' }

/**
 * 平台合约名（标的 + USDT）对应的 Bitget 合约名。标的是已知股票代码时只认已核对的 Bitget 股票合约（不退到同名加密合约）；
 * 加密合约只认 `<标的>USDT`，倍数合约（1000BONK 之类）在 isNativeSymbol 就被排除。
 */
export function bitgetSymbolOf(symbol: string): BitgetSymbol | null {
  if (!isNativeSymbol(symbol)) return null;
  const base = symbol.slice(0, -4), venueSymbol = nativeVenueSymbol('bitget', base);
  if (knownEquityTickerOf(base) !== null) return verifiedEquityBase('bitget', venueSymbol) === base ? { base, venueSymbol, assetClass: 'equity' } : null;
  return venueSymbol === `${base}USDT` && verifiedEquityBase('bitget', venueSymbol) === null ? { base, venueSymbol, assetClass: 'crypto' } : null;
}

/** Bitget 的数值字段多为字符串，个别接口给数字：数字取它的最短十进制文本，再按十进制读，不经运算。 */
export function bitgetDecimal(value: unknown, name: string, sign: 'positive' | 'nonnegative' | 'any' = 'positive'): string {
  const text = typeof value === 'number' && Number.isFinite(value) ? String(value) : typeof value === 'string' ? value.trim() : null;
  if (text === null || text === '') throw new ShapeError(`${name}缺失`);
  const parsed = cashAmount(text, name);
  if (sign === 'positive' && cmp(parsed, '0') <= 0) throw new ShapeError(`${name}须为正`);
  if (sign === 'nonnegative' && cmp(parsed, '0') < 0) throw new ShapeError(`${name}不能为负`);
  return parsed;
}
const optionalDecimal = (value: unknown, name: string, sign: 'positive' | 'nonnegative' | 'any' = 'positive'): string | null =>
  value === undefined || value === null || value === '' ? null : bitgetDecimal(value, name, sign);
function smallInteger(value: unknown, name: string, low: number, high: number): number {
  const text = typeof value === 'number' ? String(value) : value;
  if (typeof text !== 'string' || !/^\d{1,3}$/.test(text) || Number(text) < low || Number(text) > high) throw new ShapeError(`${name}无效`);
  return Number(text);
}
/** 10 的整数次幂的十进制文本，指数在 −18 到 18 之间。 */
const pow10 = (exponent: number): string => exponent >= 0 ? `1${'0'.repeat(exponent)}` : `0.${'0'.repeat(-exponent - 1)}1`;
/** 未下架、未限制开仓的标记：字符串 "-1"（也接受数字 −1）。 */
const unset = (value: unknown): boolean => value === '-1' || value === -1;
const noDelivery = (value: unknown): boolean => value === undefined || value === null || value === '' || value === '0' || value === 0;

/** 合约目录里的规则（下单与换算用），不含行情。 */
export interface BitgetSpec {
  /** 平台合约名（标的 + USDT）。 */ symbol: string;
  base: string;
  /** Bitget 合约名：加密是 `<标的>USDT`，股票按已核对目录（如 NVDAUSDT、ACNSTOCKUSDT）。 */ venueSymbol: string;
  assetClass: 'crypto' | 'equity';
  /** priceEndStep × 10^−pricePlace。 */ tickSize: string;
  /** sizeMultiplier。 */ quantityStep: string;
  /** minTradeNum。 */ minQuantity: string;
  /** maxOrderQty（限价单单笔上限）。 */ maxQuantity: string;
  /** maxMarketOrderQty。 */ maxMarketQuantity: string;
  /** minTradeUSDT。 */ minNotional: string;
  pricePlace: number;
  volumePlace: number;
  maxLeverage: string | null;
  /** 目录给出的资金费周期（小时）；当前周期以 current-fund-rate 为准。 */ catalogFundingHours: number | null;
  catalogReceivedAt: number;
}
/** 合约规则加当前行情与资金费。 */
export interface BitgetContract extends BitgetSpec {
  markPrice: string;
  indexPrice: string | null;
  lastPrice: string | null;
  /** 当前周期的资金费率（小数，正数多头付空头）。 */ fundingRate: string | null;
  /** 资金费周期（小时）：current-fund-rate 的 fundingRateInterval，读不到时用目录的 fundInterval。 */ fundingIntervalHours: number;
  /** 下次结算的毫秒时刻：current-fund-rate 的 nextUpdate。 */ nextFundingTime: number | null;
  /** 行情接口的来源时间（ticker 的 ts）。 */ sourceTime: number | null;
  receivedAt: number;
}

/**
 * 核验目录里的一行并换算规则。任何一条不成立都抛 ShapeError：永续、normal、USDT 计价且支持 USDT 保证金、没有下架 / 限制开仓 /
 * 交割时间；加密合约不是 RWA 且 baseCoin 就是标的；股票 / ETF 合约是 RWA 且在已核对目录里对应同一代码。
 */
export function bitgetSpecOf(symbol: string, row: Record<string, unknown>, receivedAt: number): BitgetSpec {
  const resolved = bitgetSymbolOf(symbol);
  if (!resolved) throw new ShapeError(`${symbol} 在 Bitget 没有已核对的 1:1 永续合约`);
  const { base, venueSymbol, assetClass } = resolved;
  if (row.symbol !== venueSymbol) throw new ShapeError(`合约目录行与 ${venueSymbol} 不一致`);
  if (row.symbolType !== 'perpetual') throw new ShapeError(`${venueSymbol} 不是永续合约`);
  if (row.symbolStatus !== 'normal') throw new ShapeError(`${venueSymbol} 当前状态为 ${typeof row.symbolStatus === 'string' ? row.symbolStatus.slice(0, 20) : '未知'}，不可交易`);
  if (row.quoteCoin !== 'USDT' || !list(row.supportMarginCoins, '保证金币种', 50).includes('USDT')) throw new ShapeError(`${venueSymbol} 不是 USDT 保证金合约`);
  if (!unset(row.offTime) || !unset(row.limitOpenTime) || !noDelivery(row.deliveryTime)) throw new ShapeError(`${venueSymbol} 有下架、限制开仓或交割时间`);
  if (assetClass === 'crypto') {
    if (row.isRwa === 'YES') throw new ShapeError(`${venueSymbol} 是 RWA 合约，不按加密合约交易`);
    if (row.baseCoin !== base) throw new ShapeError(`${venueSymbol} 的标的不是 ${base}`);
  } else {
    if (row.isRwa !== 'YES') throw new ShapeError(`${venueSymbol} 未标为股票 / RWA 合约`);
    const underlying = verifiedEquityUnderlyingOf('bitget', venueSymbol);
    if (underlying === null || row.baseCoin !== underlying) throw new ShapeError(`${venueSymbol} 的标的不是 ${underlying ?? base}`);
  }
  const pricePlace = smallInteger(row.pricePlace, '价格小数位', 0, 18), volumePlace = smallInteger(row.volumePlace, '数量小数位', 0, 18);
  const endStep = bitgetDecimal(row.priceEndStep, '价格末位步长');
  if (!/^\d+$/.test(endStep)) throw new ShapeError('价格末位步长不是整数');
  const fields = {
    tickSize: mul(endStep, pow10(-pricePlace)), quantityStep: bitgetDecimal(row.sizeMultiplier, '数量步长'), minQuantity: bitgetDecimal(row.minTradeNum, '最小数量'),
    maxQuantity: bitgetDecimal(row.maxOrderQty, '限价单最大数量'), maxMarketQuantity: bitgetDecimal(row.maxMarketOrderQty, '市价单最大数量'),
    minNotional: bitgetDecimal(row.minTradeUSDT, '最小下单金额', 'nonnegative'),
  };
  if (cmp(fields.tickSize, '0') <= 0) throw new ShapeError('价格步长无效');
  if (cmp(fields.minQuantity, fields.quantityStep) < 0 || cmp(fields.minQuantity, fields.maxQuantity) > 0 || cmp(fields.minQuantity, fields.maxMarketQuantity) > 0) throw new ShapeError('合约数量规则不一致');
  const fundInterval = row.fundInterval === undefined || row.fundInterval === null || row.fundInterval === '' ? null : smallInteger(row.fundInterval, '资金费周期', 1, 24);
  return {
    symbol, base, venueSymbol, assetClass, ...fields, pricePlace, volumePlace,
    maxLeverage: optionalDecimal(row.maxLever, '最大杠杆'), catalogFundingHours: fundInterval, catalogReceivedAt: receivedAt,
  };
}

export function bitgetInstrument(spec: BitgetSpec): Instrument {
  const fields = {
    contractSize: '1', tickSize: spec.tickSize, quantityStep: spec.quantityStep, minQuantity: spec.minQuantity,
    maxQuantity: spec.maxQuantity, maxMarketQuantity: spec.maxMarketQuantity, minNotional: spec.minNotional,
  };
  return {
    venue: 'bitget', symbol: spec.symbol, kind: 'linear-perpetual', settleAsset: 'USDT', ...fields,
    catalogVersion: `bg-${createHash('sha256').update(JSON.stringify([spec.venueSymbol, spec.assetClass, fields])).digest('hex').slice(0, 16)}`,
    assetClass: spec.assetClass,
  };
}

export interface BitgetBookLevel { price: string; quantity: string }
export interface BitgetBook { symbol: string; venueSymbol: string; bids: BitgetBookLevel[]; asks: BitgetBookLevel[]; sourceTime: number; receivedAt: number }
/** merge-depth 的 limit 只接受这几档。 */
export const BITGET_BOOK_LIMITS = ['1', '5', '15', '50', 'max'] as const;
export type BitgetBookLimit = typeof BITGET_BOOK_LIMITS[number];

interface Catalog { rows: Map<string, Record<string, unknown>>; receivedAt: number; expiresAt: number }

export interface BitgetMarketOptions { fetchImpl?: FetchLike; now?: () => number; timeoutMs?: number; catalogTtlMs?: number }
export type BitgetMarket = ReturnType<typeof createBitgetMarket>;

function untilAborted<T>(flight: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const stop = (): void => reject(new VenueError('read-failed', 'Bitget 合约目录读取已取消'));
    if (signal.aborted) return stop();
    signal.addEventListener('abort', stop, { once: true });
    flight.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });
}

export function createBitgetMarket(options: BitgetMarketOptions = {}) {
  const fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init));
  const now = options.now ?? Date.now, timeoutMs = options.timeoutMs ?? 8_000, catalogTtlMs = options.catalogTtlMs ?? 60_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 15_000) throw new Error('Bitget 行情单次请求超时须在 100–15000 毫秒之间');
  let catalog: Catalog | null = null, flight: { read: Promise<Catalog>; owner: AbortSignal } | null = null;
  const live = new Map<string, { contract: BitgetContract; expiresAt: number }>();

  /** 一次公开读取：HTTP 200 且 code 为 00000 才算成功，其余都按读取失败。 */
  async function publicGet(path: string, params: Record<string, string | undefined>, signal: AbortSignal, maxBytes = 512 * 1024): Promise<{ data: unknown; requestTime: number | null }> {
    const query = bitgetQuery(params);
    const reply = await exchange(fetchImpl, timeoutMs, { url: `${BITGET_HOST}${path}${query ? `?${query}` : ''}`, method: 'GET', headers: { accept: 'application/json' }, maxBytes }, { signal });
    const body = isRecord(reply.data) ? reply.data : null;
    if (reply.status !== 200 || body?.code !== '00000') {
      const code = typeof body?.code === 'string' && /^\d{1,8}$/.test(body.code) ? ` 错误码 ${body.code}` : '';
      throw new VenueError('read-failed', `Bitget 读取失败（HTTP ${reply.status}${code}）`);
    }
    let requestTime: number | null = null;
    try { requestTime = optionalMillis(body.requestTime, '服务器时间'); } catch { requestTime = null; }
    return { data: body.data, requestTime };
  }

  async function loadCatalog(signal: AbortSignal): Promise<Catalog> {
    const { data } = await publicGet('/api/v2/mix/market/contracts', { productType: BITGET_PRODUCT_TYPE }, signal, 8 * 1024 * 1024);
    const receivedAt = now(), rows = new Map<string, Record<string, unknown>>();
    const items = list(data, '合约目录', 5_000);
    for (const item of items) {
      const row = record(item, '合约');
      if (typeof row.symbol !== 'string' || row.symbol.trim().length === 0 || row.symbol.trim() !== row.symbol) throw new ShapeError('合约名无效');
      // Bitget 合约目录包含中文等非 ASCII 永续合约（如 龙虾USDT），跳过非标准合约名避免拖垮整份目录。
      if (!/^[A-Z0-9]{1,40}$/.test(row.symbol)) continue;
      if (rows.has(row.symbol)) throw new ShapeError('合约名重复');
      rows.set(row.symbol, row);
    }
    if (items.length > 0 && rows.size === 0) throw new ShapeError('合约目录缺少可用标准合约');
    return { rows, receivedAt, expiresAt: receivedAt + catalogTtlMs };
  }

  /** 全部 USDT-FUTURES 合约目录，按合约名索引；缓存 catalogTtlMs，并发读取合并成一次并竞速调用方 signal。 */
  async function readCatalog(signal: AbortSignal, maxAgeMs = catalogTtlMs): Promise<Catalog> {
    if (signal.aborted) throw new VenueError('read-failed', 'Bitget 合约目录读取已取消');
    const forced = maxAgeMs <= 0;
    for (;;) {
      const joined = flight;
      if (joined) {
        try {
          return await untilAborted(joined.read, signal);
        } catch (error) {
          // 别人发起的读取被它自己的调用方取消时，这里不跟着失败，自己再读一次；上游限流/故障直接传播避免惊群。
          if (joined.owner.aborted && !signal.aborted) continue;
          throw error;
        }
      }
      const time = now();
      if (!forced && catalog && time >= catalog.receivedAt && time - catalog.receivedAt < Math.min(maxAgeMs, catalogTtlMs)) return catalog;
      if (forced) catalog = null;
      let current!: { read: Promise<Catalog>; owner: AbortSignal };
      const read = (async () => {
        try {
          const loaded = await loadCatalog(signal);
          catalog = loaded;
          return loaded;
        } finally {
          if (flight === current) flight = null;
        }
      })();
      current = { read, owner: signal };
      flight = current;
      return await read;
    }
  }

  async function spec(symbol: string, signal: AbortSignal, maxAgeMs = catalogTtlMs): Promise<BitgetSpec> {
    const resolved = bitgetSymbolOf(symbol);
    if (!resolved) throw new VenueError('read-failed', `${symbol} 在 Bitget 没有已核对的 1:1 永续合约`);
    const current = await readCatalog(signal, maxAgeMs);
    const row = current.rows.get(resolved.venueSymbol);
    if (!row) throw new ShapeError(`Bitget 合约目录里没有 ${resolved.venueSymbol}`);
    return bitgetSpecOf(symbol, row, current.receivedAt);
  }

  const single = (data: unknown, name: string): Record<string, unknown> => {
    if (isRecord(data)) return data;
    const rows = list(data, name, 1);
    if (rows.length !== 1) throw new ShapeError(`${name}不是一条记录`);
    return record(rows[0], name);
  };

  return {
    publicGet,
    /** 合约目录（原始行，按 Bitget 合约名索引），持仓归类用。 */
    async catalog(signal: AbortSignal, maxAgeMs = catalogTtlMs): Promise<ReadonlyMap<string, Record<string, unknown>>> { return (await readCatalog(signal, maxAgeMs)).rows; },
    /** 平台合约名对应的已核验规则（只读目录）。 */
    spec,
    /** 规则加当前标记价、资金费率、资金费周期与下次结算时间；`maxAgeMs` 内读过就复用。 */
    async contract(symbol: string, signal: AbortSignal, maxAgeMs = catalogTtlMs): Promise<BitgetContract> {
      const rules = await spec(symbol, signal, maxAgeMs);
      const cached = live.get(symbol), time = now();
      if (cached && time >= cached.contract.receivedAt && time - cached.contract.receivedAt < Math.min(maxAgeMs, catalogTtlMs) && cached.contract.catalogReceivedAt === rules.catalogReceivedAt) return cached.contract;
      const params = { symbol: rules.venueSymbol, productType: BITGET_PRODUCT_TYPE };
      const [tickerReply, fundingReply] = await Promise.all([
        publicGet('/api/v2/mix/market/ticker', params, signal, 64 * 1024), publicGet('/api/v2/mix/market/current-fund-rate', params, signal, 64 * 1024),
      ]);
      const receivedAt = now();
      const ticker = single(tickerReply.data, '行情'), funding = single(fundingReply.data, '资金费率');
      if (ticker.symbol !== rules.venueSymbol || (funding.symbol !== undefined && funding.symbol !== rules.venueSymbol)) throw new ShapeError('行情或资金费的合约与请求不一致');
      const interval = funding.fundingRateInterval === undefined || funding.fundingRateInterval === null || funding.fundingRateInterval === ''
        ? rules.catalogFundingHours : smallInteger(funding.fundingRateInterval, '资金费周期', 1, 24);
      if (interval === null) throw new ShapeError('资金费周期缺失');
      const contract: BitgetContract = {
        ...rules, markPrice: bitgetDecimal(ticker.markPrice, '标记价'), indexPrice: optionalDecimal(ticker.indexPrice, '指数价'), lastPrice: optionalDecimal(ticker.lastPr, '最新价'),
        fundingRate: optionalDecimal(funding.fundingRate ?? ticker.fundingRate, '资金费率', 'any'), fundingIntervalHours: interval,
        nextFundingTime: optionalMillis(funding.nextUpdate, '下次结算时间'), sourceTime: optionalMillis(ticker.ts, '行情时间'), receivedAt,
      };
      cacheBounded(live, symbol, { contract, expiresAt: receivedAt + catalogTtlMs }, receivedAt);
      return contract;
    },
    /** 盘口：买盘从高到低、卖盘从低到高。任一侧为空、顺序不对或交叉都按读取失败。 */
    async book(symbol: string, signal: AbortSignal, limit: BitgetBookLimit = '15'): Promise<BitgetBook> {
      const resolved = bitgetSymbolOf(symbol);
      if (!resolved) throw new VenueError('read-failed', `${symbol} 在 Bitget 没有已核对的 1:1 永续合约`);
      if (!BITGET_BOOK_LIMITS.includes(limit)) throw new VenueError('read-failed', 'Bitget 盘口档数无效');
      const { data } = await publicGet('/api/v2/mix/market/merge-depth', { symbol: resolved.venueSymbol, productType: BITGET_PRODUCT_TYPE, limit }, signal, 1024 * 1024);
      const receivedAt = now(), body = record(data, '盘口');
      const side = (value: unknown, name: string, descending: boolean): BitgetBookLevel[] => {
        const levels = list(value, name, 2_000).map(item => {
          const pair = list(item, name, 3);
          if (pair.length < 2) throw new ShapeError(`${name}档位无效`);
          return { price: bitgetDecimal(pair[0], `${name}价格`), quantity: bitgetDecimal(pair[1], `${name}数量`) };
        });
        if (levels.length === 0) throw new ShapeError(`${name}为空`);
        for (let i = 1; i < levels.length; i++) {
          const order = units(levels[i]!.price) - units(levels[i - 1]!.price);
          if (descending ? order >= 0n : order <= 0n) throw new ShapeError(`${name}价格顺序无效`);
        }
        return levels;
      };
      const bids = side(body.bids, '买盘', true), asks = side(body.asks, '卖盘', false);
      if (cmp(bids[0]!.price, asks[0]!.price) >= 0) throw new ShapeError('盘口交叉');
      return { symbol, venueSymbol: resolved.venueSymbol, bids, asks, sourceTime: millis(body.ts, '盘口时间'), receivedAt };
    },
    /** 服务器时间（毫秒）：/api/v2/public/time 的 data.serverTime，没有时用应答信封的 requestTime。 */
    async serverTime(signal: AbortSignal): Promise<number> {
      const { data, requestTime } = await publicGet('/api/v2/public/time', {}, signal, 4_096);
      const time = isRecord(data) ? optionalMillis(data.serverTime, '服务器时间') : null;
      const result = time ?? requestTime;
      if (result === null) throw new ShapeError('服务器时间缺失');
      return result;
    },
  };
}
