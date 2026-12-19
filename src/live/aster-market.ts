// Aster 公开行情与合约核验（docs/native-spread.md《Aster 与 Bitget 场所》）：原生跨所的连接器、双边详情与资金费共用。
// 只读 v3 公开接口，经 AsterClient 走与 ASTER 模块共享的出口 IP 请求额度；数量与价格全程是十进制文本，不经浮点（L208）。
import { createHash } from 'node:crypto';
import { VenueError } from '../connector.ts';
import type { Instrument } from '../contracts.ts';
import { cmp, isMultiple, isZero } from '../decimal.ts';
import { AsterClient, RequestBudget, TRANSFER_REJECTIONS, classify, type Priority } from './aster-client.ts';
import type { FetchLike } from './http.ts';
import { isNativeBase, knownEquityTickerOf, nativeBaseOf, nativeVenueSymbol, verifiedEquityBase } from './native-symbols.ts';
import { ShapeError, amount, cacheBounded, describe, list, millis, record, untilAborted } from './values.ts';

/** exchangeInfo 里永续合约的 deliveryDate 占位值（2100-12-25）；其余值是真实交割或下架时间。 */
export const ASTER_PERPETUAL_DELIVERY = 4_133_404_800_000;
/** 自建客户端时本进程的请求权重上限：与 ASTER 模块同进程时应传入共享的 AsterClient。 */
export const ASTER_NATIVE_DEFAULT_LIMIT = 600;
const META_TTL_MS = 60_000;
const PRIORITY: Priority = 'normal';
/** 深度档数与权重（官方 v3 文档）。 */
const DEPTH_WEIGHTS: ReadonlyMap<number, number> = new Map([[5, 2], [10, 2], [20, 2], [50, 2], [100, 5], [500, 10], [1000, 20]]);
const PRE_LISTING = /pre.?launch|pre.?market|pre.?ipo/;
const NON_CRYPTO_SUBTYPES = new Set(['stock', 'etf', 'commodities', 'commodity', 'forex', 'index', 'indices', 'tradfi']);
/**
 * Aster 上与别所同名但不是同一标的的加密合约，照 src/vendor/perpetual-exchanges.mjs 的 classifyMarketIdentity（该函数没有导出类型）：
 * MEME 是 A Meme Coin，AI 是 Aster 指定地址的 AI。
 */
const ISOLATED_CRYPTO_BASES = new Set(['MEME', 'AI']);
const SYMBOL = /^[A-Z0-9]{2,30}$/;

export interface AsterContract {
  /** 平台内的合约名，也是 Aster 的合约名（标的 + USDT）。 */ symbol: string;
  base: string;
  assetClass: 'crypto' | 'equity';
  tickSize: string;
  minPrice: string;
  /** 0 表示没有上限。 */ maxPrice: string;
  quantityStep: string;
  minQuantity: string;
  maxQuantity: string;
  maxMarketQuantity: string;
  minNotional: string;
  markPrice: string;
  indexPrice: string | null;
  /** 当前周期的资金费率（小数，lastFundingRate）。 */ fundingRate: string | null;
  /** 资金费周期（小时），取自 fundingInfo；该合约不在 fundingInfo 里或读不到时为 null，不按默认值猜。 */ fundingIntervalHours: number | null;
  /** 下次结算的毫秒时刻；交易所没给时为 null。 */ nextFundingTime: number | null;
  /** 开始取样的时刻：合约目录与标记价都不早于它。 */ receivedAt: number;
}

export interface AsterBookLevel { price: string; quantity: string }
export interface AsterBook { symbol: string; bids: AsterBookLevel[]; asks: AsterBookLevel[]; sourceTime: number; receivedAt: number }

/** 合约目录一行里与下单有关的规则；不可交易或不在已核对范围内时抛 ShapeError。 */
export type AsterContractRule = Omit<AsterContract, 'markPrice' | 'indexPrice' | 'fundingRate' | 'fundingIntervalHours' | 'nextFundingTime' | 'receivedAt'>;

const subtypesOf = (row: Record<string, unknown>): string[] => Array.isArray(row.underlyingSubType) ? row.underlyingSubType.map(value => String(value).toLowerCase()) : [];

/** 目录把这一行标成股票 / ETF：symbolType 为 1 且子类含 stock 或 etf，且不是上市前合约。 */
export function asterListsEquity(row: Record<string, unknown>): boolean {
  const subtypes = subtypesOf(row);
  return Number(row.symbolType) === 1 && subtypes.some(value => value === 'stock' || value === 'etf') && !subtypes.some(value => PRE_LISTING.test(value));
}

/** 目录把这一行标成可跨所比较的加密合约：不是上市前、不是 RWA（股票、商品、外汇、指数）。 */
function listsComparableCrypto(row: Record<string, unknown>, base: string): boolean {
  const subtypes = subtypesOf(row);
  if (subtypes.some(value => PRE_LISTING.test(value) || NON_CRYPTO_SUBTYPES.has(value))) return false;
  return Number(row.symbolType) !== 1 && row.contractType === 'PERPETUAL' && !ISOLATED_CRYPTO_BASES.has(base);
}

function filtersOf(row: Record<string, unknown>): Map<string, Record<string, unknown>> {
  const filters = new Map<string, Record<string, unknown>>();
  for (const item of list(row.filters, '交易过滤器', 100)) {
    const filter = record(item, '交易过滤器');
    if (typeof filter.filterType !== 'string' || filters.has(filter.filterType)) throw new ShapeError('交易过滤器无效或重复');
    filters.set(filter.filterType, filter);
  }
  return filters;
}
const optionalNonnegative = (value: unknown, name: string): string => value === undefined || value === null || value === '' ? '0' : amount(value, name, 'nonnegative');

/**
 * 按平台合约名核验目录行：USDT 本位、USDT 保证金、正在交易的永续，基础币就是原生标的；加密合约须是可比的 1:1 合约，
 * 已知股票代码只认 perpetual-equities.mjs 已核对、目录仍标为股票 / ETF 的合约（不退到同名加密合约）。
 */
export function asterContractRule(symbol: string, row: Record<string, unknown> | undefined): AsterContractRule {
  const base = nativeBaseOf(symbol);
  if (base === null || !isNativeBase(base) || nativeVenueSymbol('aster', base) !== symbol) throw new ShapeError(`${symbol} 不是 1:1 原生合约名`);
  if (!row) throw new ShapeError(`Aster 没有 ${symbol} 合约`);
  if (row.symbol !== symbol || row.baseAsset !== base) throw new ShapeError(`${symbol} 的合约名或基础币与目录不一致`);
  if (row.status !== 'TRADING' || row.contractType !== 'PERPETUAL') throw new ShapeError(`${symbol} 当前不可交易或不是永续合约`);
  if (row.quoteAsset !== 'USDT' || row.marginAsset !== 'USDT') throw new ShapeError(`${symbol} 不是 USDT 计价、USDT 保证金的合约`);
  if (row.deliveryDate !== undefined && row.deliveryDate !== null && Number(row.deliveryDate) !== ASTER_PERPETUAL_DELIVERY) throw new ShapeError(`${symbol} 已安排交割或下架`);
  let assetClass: 'crypto' | 'equity';
  if (knownEquityTickerOf(base) !== null) {
    if (verifiedEquityBase('aster', symbol) !== base || !asterListsEquity(row)) throw new ShapeError(`${symbol} 不是已核对的 1:1 股票 / ETF 合约`);
    assetClass = 'equity';
  } else {
    if (!listsComparableCrypto(row, base)) throw new ShapeError(`${symbol} 不是可跨所比较的 1:1 加密合约`);
    assetClass = 'crypto';
  }
  const orderTypes = list(row.orderTypes, '委托类型', 50), timeInForce = list(row.timeInForce, '有效方式', 50);
  if (!orderTypes.includes('LIMIT') || !orderTypes.includes('MARKET') || !timeInForce.includes('IOC')) throw new ShapeError(`${symbol} 不支持限价、市价或 IOC`);
  const filters = filtersOf(row);
  const priceFilter = filters.get('PRICE_FILTER'), lot = filters.get('LOT_SIZE'), market = filters.get('MARKET_LOT_SIZE');
  if (!priceFilter || !lot || !market) throw new ShapeError(`${symbol} 缺少价格或数量过滤器`);
  const tickSize = amount(priceFilter.tickSize, '价格步长'), minPrice = optionalNonnegative(priceFilter.minPrice, '最小价格'), maxPrice = optionalNonnegative(priceFilter.maxPrice, '最大价格');
  if (!isZero(maxPrice) && cmp(minPrice, maxPrice) > 0) throw new ShapeError('价格上下限无效');
  const quantityStep = amount(lot.stepSize, '数量步长');
  // 限价与市价共用一个步长，执行器按它拆出的数量两种单都合规。
  if (cmp(amount(market.stepSize, '市价数量步长'), quantityStep) !== 0) throw new ShapeError(`${symbol} 市价单与限价单数量步长不同`);
  const lotMin = optionalNonnegative(lot.minQty, '最小数量'), marketMin = optionalNonnegative(market.minQty, '市价最小数量');
  const larger = cmp(marketMin, lotMin) > 0 ? marketMin : lotMin;
  const minQuantity = cmp(larger, quantityStep) >= 0 ? larger : quantityStep;
  if (!isMultiple(minQuantity, quantityStep)) throw new ShapeError('数量下限与步长不对齐');
  const maxQuantity = amount(lot.maxQty, '最大数量'), maxMarketQuantity = amount(market.maxQty, '市价最大数量');
  if (cmp(minQuantity, maxQuantity) > 0 || cmp(minQuantity, maxMarketQuantity) > 0) throw new ShapeError('最小数量大于最大数量');
  const notional = filters.get('MIN_NOTIONAL');
  const minNotional = optionalNonnegative(notional?.notional ?? notional?.minNotional, '最小名义金额');
  return { symbol, base, assetClass, tickSize, minPrice, maxPrice, quantityStep, minQuantity, maxQuantity, maxMarketQuantity, minNotional };
}

export function asterInstrument(contract: AsterContract | AsterContractRule): Instrument {
  const fields = {
    contractSize: '1', tickSize: contract.tickSize, quantityStep: contract.quantityStep, minQuantity: contract.minQuantity,
    maxQuantity: contract.maxQuantity, maxMarketQuantity: contract.maxMarketQuantity, minNotional: contract.minNotional,
  };
  return {
    venue: 'aster', symbol: contract.symbol, kind: 'linear-perpetual', settleAsset: 'USDT', ...fields,
    catalogVersion: `as-${createHash('sha256').update(JSON.stringify([contract.symbol, contract.assetClass, contract.minPrice, contract.maxPrice, fields])).digest('hex').slice(0, 16)}`,
    assetClass: contract.assetClass,
  };
}

interface Catalog { rows: Map<string, Record<string, unknown>>; receivedAt: number }
interface FundingCatalog { hours: Map<string, number>; receivedAt: number }
interface Premium { markPrice: string; indexPrice: string | null; fundingRate: string | null; nextFundingTime: number | null; receivedAt: number; expiresAt: number }

export interface AsterMarketOptions {
  fetchImpl?: FetchLike;
  now?: () => number;
  timeoutMs?: number;
  /** 与 ASTER 模块共用的客户端（共享出口 IP 的请求额度）；不传时自建一个，上限 ASTER_NATIVE_DEFAULT_LIMIT。 */
  client?: AsterClient;
  metaTtlMs?: number;
}
export type AsterMarket = ReturnType<typeof createAsterMarket>;

export function createAsterMarket(options: AsterMarketOptions = {}) {
  const now = options.now ?? Date.now, metaTtlMs = options.metaTtlMs ?? META_TTL_MS;
  const client = options.client ?? new AsterClient({
    budget: new RequestBudget({ limitPerMinute: ASTER_NATIVE_DEFAULT_LIMIT, now }), ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}), timeoutMs: options.timeoutMs ?? 8_000,
  });
  let catalog: Catalog | null = null, funding: FundingCatalog | null = null;
  let catalogFlight: { read: Promise<Catalog>; owner: AbortSignal } | null = null;
  let fundingFlight: { read: Promise<FundingCatalog>; owner: AbortSignal } | null = null;
  const premiums = new Map<string, Premium>();

  /** 一次公开读取；HTTP 或交易所错误码、读不懂的应答都按读取失败。 */
  async function read(path: string, params: Record<string, string>, weight: number, label: string, signal: AbortSignal): Promise<unknown> {
    const reply = await client.public(path, params, weight, PRIORITY, signal);
    const failure = classify(reply, TRANSFER_REJECTIONS, client.requestBudget, label);
    if (failure) throw new VenueError('read-failed', failure.message);
    return reply.data;
  }
  const shaped = <T>(build: () => T): T => {
    try { return build(); }
    catch (error) {
      if (error instanceof ShapeError) throw new VenueError('read-failed', `Aster 应答无法使用：${error.message}`);
      throw error;
    }
  };
  /** 合并并发读取：按调用方自身 signal 竞速退出；仅当领队因自身取消中止时才由未取消等待方接力，避免 429 惊群（P1-5）。 */
  async function shared<T>(
    get: () => { read: Promise<T>; owner: AbortSignal } | null,
    set: (flight: { read: Promise<T>; owner: AbortSignal } | null) => void,
    start: (signal: AbortSignal) => Promise<T>,
    signal: AbortSignal,
    cancelMessage: string,
  ): Promise<T> {
    for (;;) {
      if (signal.aborted) throw new VenueError('read-failed', cancelMessage);
      const joined = get();
      if (joined) {
        try { return await untilAborted(joined.read, signal, cancelMessage); }
        catch (error) {
          if (joined.owner.aborted && !signal.aborted) continue;
          throw error;
        }
      }
      const flight = { read: start(signal), owner: signal };
      flight.read.catch(() => undefined);
      set(flight);
      try { return await flight.read; }
      finally { if (get() === flight) set(null); }
    }
  }
  const fresh = (receivedAt: number, maxAgeMs: number): boolean => { const time = now(); return time >= receivedAt && time - receivedAt < Math.min(maxAgeMs, metaTtlMs); };

  async function loadCatalog(signal: AbortSignal, maxAgeMs: number): Promise<Catalog> {
    if (catalog && fresh(catalog.receivedAt, maxAgeMs)) return catalog;
    return shared(() => catalogFlight, next => { catalogFlight = next; }, async flightSignal => {
      const receivedAt = now();
      const data = await read('/fapi/v3/exchangeInfo', {}, 1, 'exchangeInfo', flightSignal);
      return catalog = shaped(() => {
        const rows = new Map<string, Record<string, unknown>>();
        for (const item of list(record(data, '交易规则').symbols, '合约列表', 5_000)) {
          const row = record(item, '合约规则');
          if (typeof row.symbol !== 'string' || rows.has(row.symbol)) throw new ShapeError('合约规则缺少代码或重复');
          rows.set(row.symbol, row);
        }
        return { rows, receivedAt };
      });
    }, signal, 'Aster 合约目录读取已取消');
  }

  /** 各合约的资金费周期；读不到时整体为空（不缓存失败），合约的周期报 null。 */
  async function loadFunding(signal: AbortSignal, maxAgeMs: number): Promise<FundingCatalog | null> {
    if (funding && fresh(funding.receivedAt, maxAgeMs)) return funding;
    try {
      return await shared(() => fundingFlight, next => { fundingFlight = next; }, async flightSignal => {
        const receivedAt = now();
        const data = await read('/fapi/v3/fundingInfo', {}, 1, 'fundingInfo', flightSignal);
        return funding = shaped(() => {
          const hours = new Map<string, number>();
          for (const item of list(data, '资金费周期', 5_000)) {
            const row = record(item, '资金费周期');
            const value = typeof row.fundingIntervalHours === 'string' && /^\d{1,2}$/.test(row.fundingIntervalHours) ? Number(row.fundingIntervalHours) : row.fundingIntervalHours;
            if (typeof row.symbol === 'string' && typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= 24) hours.set(row.symbol, value);
          }
          return { hours, receivedAt };
        });
      }, signal, 'Aster 资金费周期读取已取消');
    } catch {
      if (signal.aborted) throw new VenueError('read-failed', 'Aster 资金费周期读取已取消');
      return null;
    }
  }

  async function loadPremium(symbol: string, signal: AbortSignal, maxAgeMs: number): Promise<Premium> {
    const cached = premiums.get(symbol);
    if (cached && fresh(cached.receivedAt, maxAgeMs)) return cached;
    const receivedAt = now();
    const data = await read('/fapi/v3/premiumIndex', { symbol }, 1, 'premiumIndex', signal);
    const premium = shaped((): Premium => {
      const row = record(data, '标记价');
      if (row.symbol !== symbol) throw new ShapeError('标记价的合约与请求不一致');
      const optional = (value: unknown, name: string, sign: 'positive' | 'any'): string | null => value === undefined || value === null || value === '' ? null : amount(value, name, sign);
      const next = row.nextFundingTime === undefined || row.nextFundingTime === null || row.nextFundingTime === 0 ? null : millis(row.nextFundingTime, '下次结算时间');
      return {
        markPrice: amount(row.markPrice, '标记价'), indexPrice: optional(row.indexPrice, '指数价', 'positive'), fundingRate: optional(row.lastFundingRate, '资金费率', 'any'),
        nextFundingTime: next, receivedAt, expiresAt: receivedAt + metaTtlMs,
      };
    });
    cacheBounded(premiums, symbol, premium, now());
    return premium;
  }

  return {
    client,
    /** 全量合约目录（持仓归类用）；`maxAgeMs` 内读过就复用，至多 60 秒。 */
    async catalog(signal: AbortSignal, maxAgeMs = metaTtlMs): Promise<ReadonlyMap<string, Record<string, unknown>>> {
      return (await loadCatalog(signal, maxAgeMs)).rows;
    },
    /** 平台合约名对应的 Aster 合约、规则与当前行情。读不到、不可交易或不在已核对范围内都抛读取失败。 */
    async contract(symbol: string, signal: AbortSignal, maxAgeMs = metaTtlMs): Promise<AsterContract> {
      if (nativeBaseOf(symbol) === null) throw new VenueError('read-failed', `${symbol} 在 Aster 没有已核对的 1:1 永续合约`);
      const rows = await loadCatalog(signal, maxAgeMs);
      let rule: AsterContractRule;
      try { rule = asterContractRule(symbol, rows.rows.get(symbol)); }
      catch (error) { throw new VenueError('read-failed', `${symbol} 在 Aster 不可交易：${describe(error)}`); }
      const [premium, intervals] = await Promise.all([loadPremium(symbol, signal, maxAgeMs), loadFunding(signal, maxAgeMs)]);
      return {
        ...rule, markPrice: premium.markPrice, indexPrice: premium.indexPrice, fundingRate: premium.fundingRate,
        fundingIntervalHours: intervals?.hours.get(symbol) ?? null, nextFundingTime: premium.nextFundingTime,
        receivedAt: Math.min(rows.receivedAt, premium.receivedAt),
      };
    },
    /** 盘口：买盘从高到低、卖盘从低到高。任一侧为空、价格顺序不对或交叉都按读取失败。receivedAt 是发出读取的时刻。 */
    async book(symbol: string, signal: AbortSignal, limit = 20): Promise<AsterBook> {
      const weight = DEPTH_WEIGHTS.get(limit);
      if (!SYMBOL.test(symbol) || weight === undefined) throw new VenueError('read-failed', 'Aster 盘口的合约或档数无效');
      const receivedAt = now();
      const data = await read('/fapi/v3/depth', { symbol, limit: String(limit) }, weight, 'depth', signal);
      return shaped(() => {
        const row = record(data, '盘口');
        const side = (value: unknown, name: string, descending: boolean): AsterBookLevel[] => {
          const levels = list(value, name, 1_000).map(pair => {
            if (!Array.isArray(pair) || pair.length < 2) throw new ShapeError(`${name}档位无效`);
            return { price: amount(pair[0], `${name}价格`), quantity: amount(pair[1], `${name}数量`) };
          });
          if (levels.length === 0) throw new ShapeError(`${name}为空`);
          for (let i = 1; i < levels.length; i++) {
            const order = cmp(levels[i]!.price, levels[i - 1]!.price);
            if (descending ? order >= 0 : order <= 0) throw new ShapeError(`${name}价格顺序无效`);
          }
          return levels;
        };
        const bids = side(row.bids, '买盘', true), asks = side(row.asks, '卖盘', false);
        if (cmp(bids[0]!.price, asks[0]!.price) >= 0) throw new ShapeError('盘口交叉');
        return { symbol, bids, asks, sourceTime: millis(row.E ?? row.T, '盘口时间'), receivedAt };
      });
    },
  };
}
