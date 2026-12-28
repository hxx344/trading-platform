// Hyperliquid 公开行情与合约解析（docs/native-spread.md《Hyperliquid 场所》）：连接器、双边详情与资金费共用。
// 只读 info 接口；数量与价格全程是十进制文本，不经浮点（L208）。
import { createHash } from 'node:crypto';
import { VenueError } from '../connector.ts';
import type { Instrument } from '../contracts.ts';
import { bandEdge, cmp, mul, units } from '../decimal.ts';
import { verifiedEquityTicker } from '../vendor/perpetual-equities.mjs';
import { exchange, type FetchLike } from './http.ts';
import { hip3Asset } from './hyperliquid-signing.ts';
import { isNativeBase, isNativeSymbol, knownEquityTickerOf, verifiedEquityBase } from './native-symbols.ts';
import { ShapeError, amount, cacheBounded, list, millis, record, untilAborted } from './values.ts';

export const HYPERLIQUID_INFO_URL = 'https://api.hyperliquid.xyz/info';
export const HYPERLIQUID_EXCHANGE_URL = 'https://api.hyperliquid.xyz/exchange';
/** 已核对 1:1 股票 / ETF 永续所在的 HIP-3 盘（src/vendor/perpetual-equities.mjs 的 entropy 目录）。 */
export const HYPERLIQUID_EQUITY_DEX = 'io';
/** Hyperliquid XYZ（trade.xyz）HIP-3 股票 / ETF 盘。 */
export const HYPERLIQUID_XYZ_DEX = 'xyz' as const;
/** 读取持仓与委托的盘：主盘与已核对的 HIP-3 盘。 */
export const HYPERLIQUID_DEXES = ['', HYPERLIQUID_EQUITY_DEX] as const;
export type HyperliquidDex = typeof HYPERLIQUID_DEXES[number];
/** Hyperliquid 公开行情支持的全部盘（含独立的 xyz 盘）。 */
export type HyperliquidAnyDex = HyperliquidDex | typeof HYPERLIQUID_XYZ_DEX;
/** 永续价格最多 6 − szDecimals 位小数、5 位有效数字（整数恒可）。 */
const MAX_PRICE_DECIMALS = 6;
const SIGNIFICANT = 5;
/** 对冲腿的 IOC 限价离对手价的保护幅度（基点）。 */
export const HYPERLIQUID_MARKET_BAND_BPS = 500;
/** Hyperliquid 的最小下单金额（美元）。 */
const MIN_NOTIONAL = '10';
const MAX_QUANTITY = '1000000000';

export interface HyperliquidContract {
  /** 平台内的合约名（标的 + USDT）。 */ symbol: string;
  base: string;
  /** 交易所的合约名：主盘是标的本身，HIP-3 盘是 `io:<标的>` 或 `xyz:<标的>`。 */ coin: string;
  dex: HyperliquidAnyDex;
  /** 下单用的资产编号。 */ asset: number;
  szDecimals: number;
  assetClass: 'crypto' | 'equity';
  markPrice: string;
  oraclePrice: string | null;
  midPrice: string | null;
  /** 每小时资金费率（小数）。 */ fundingRate: string | null;
  openInterest: string | null;
  maxLeverage: number | null;
  onlyIsolated: boolean;
  receivedAt: number;
}

export interface HyperliquidBookLevel { price: string; quantity: string }
export interface HyperliquidBook { coin: string; bids: HyperliquidBookLevel[]; asks: HyperliquidBookLevel[]; sourceTime: number; receivedAt: number }

/** 平台合约名对应的 Hyperliquid 合约名与所在盘；标的是已知股票代码而没有已核对的 HIP-3 合约时为 null（不退到主盘同名合约）。 */
export function hyperliquidCoinOf(symbol: string): { base: string; coin: string; dex: HyperliquidDex; assetClass: 'crypto' | 'equity' } | null {
  if (!symbol.endsWith('USDT')) return null;
  const base = symbol.slice(0, -4);
  if (!isNativeBase(base)) return null;
  const equity = knownEquityTickerOf(base);
  if (equity !== null) {
    const coin = `${HYPERLIQUID_EQUITY_DEX}:${base}`;
    return equity === base && verifiedEquityTicker('entropy', coin) === base ? { base, coin, dex: HYPERLIQUID_EQUITY_DEX, assetClass: 'equity' } : null;
  }
  return { base, coin: base, dex: '', assetClass: 'crypto' };
}

/** Hyperliquid XYZ（`hl-xyz`）合约解析：只认已核对的 1:1 `xyz:<标的>` 股票 / ETF 永续，绝不退回主盘加密。 */
export function hlXyzCoinOf(symbol: string): { base: string; coin: string; dex: typeof HYPERLIQUID_XYZ_DEX; assetClass: 'equity' } | null {
  if (!isNativeSymbol(symbol)) return null;
  const base = symbol.slice(0, -4);
  const coin = `${HYPERLIQUID_XYZ_DEX}:${base}`;
  return verifiedEquityBase('hl-xyz', coin) === base ? { base, coin, dex: HYPERLIQUID_XYZ_DEX, assetClass: 'equity' } : null;
}

/** 10 的整数次幂的十进制文本，指数在 −18 到 18 之间。 */
const pow10 = (exponent: number): string => exponent >= 0 ? `1${'0'.repeat(exponent)}` : `0.${'0'.repeat(-exponent - 1)}1`;
/** 正数的十进制量级：floor(log10(value))。 */
function magnitude(value: string): number {
  const [integer = '0', fraction = ''] = value.split('.');
  if (integer !== '0') return integer.length - 1;
  const lead = fraction.search(/[1-9]/);
  if (lead < 0) throw new ShapeError('价格须为正');
  return -(lead + 1);
}
/** 价格落在 `reference` 所在量级时合规的最小步长：同时满足有效数字与小数位两条规则，不大于 1。 */
export function hyperliquidTick(reference: string, szDecimals: number): string {
  const decimals = Math.max(0, MAX_PRICE_DECIMALS - szDecimals);
  return pow10(Math.min(0, Math.max(magnitude(reference) - (SIGNIFICANT - 1), -decimals)));
}
/** 价格是否符合 Hyperliquid 规则：规范十进制正数，小数不超过 6 − szDecimals 位；非整数时不超过 5 位有效数字。 */
export function hyperliquidPriceValid(price: string, szDecimals: number): boolean {
  if (!/^(?:0|[1-9]\d*)(?:\.\d*[1-9])?$/.test(price) || /^0$/.test(price)) return false;
  const [integer = '0', fraction = ''] = price.split('.');
  if (fraction.length > Math.max(0, MAX_PRICE_DECIMALS - szDecimals) || fraction.length > 8) return false;
  return fraction === '' || (integer + fraction).replace(/^0+/, '').length <= SIGNIFICANT;
}
/** 对冲腿的保护限价：买在卖一之上、卖在买一之下 5%，按结果所在量级的步长向保护带内侧取整。 */
export function hyperliquidMarketPrice(side: 'buy' | 'sell', touch: string, szDecimals: number): string {
  const edge = mul(touch, side === 'buy' ? '1.05' : '0.95');
  if (cmp(edge, '0') <= 0) throw new ShapeError('对手价无效');
  // 卖出向上取整可能恰好进位到上一个量级，那里更粗的步长仍整除它，结果依然合规。
  return bandEdge(touch, HYPERLIQUID_MARKET_BAND_BPS, side === 'buy' ? 'up' : 'down', hyperliquidTick(edge, szDecimals));
}

export function hyperliquidInstrument(contract: HyperliquidContract, venue: 'hyperliquid' | 'hl-xyz' = 'hyperliquid'): Instrument {
  const quantityStep = pow10(-contract.szDecimals);
  // 步长按「标记价 × 1.25」的量级算：价格上穿一个量级之前，执行器按它取整的界限都合规。
  const fields = {
    contractSize: '1', tickSize: hyperliquidTick(mul(contract.markPrice, '1.25'), contract.szDecimals), quantityStep,
    minQuantity: quantityStep, maxQuantity: MAX_QUANTITY, maxMarketQuantity: MAX_QUANTITY, minNotional: MIN_NOTIONAL,
  };
  const prefix = venue === 'hl-xyz' ? 'hl-xyz' : 'hl';
  return {
    venue, symbol: contract.symbol, kind: 'linear-perpetual', settleAsset: 'USDC', ...fields,
    catalogVersion: `${prefix}-${createHash('sha256').update(JSON.stringify([contract.coin, contract.asset, contract.assetClass, fields])).digest('hex').slice(0, 16)}`,
    assetClass: contract.assetClass,
  };
}

interface DexRow { name: string; index: number; szDecimals: number; delisted: boolean; onlyIsolated: boolean; maxLeverage: number | null; ctx: Record<string, unknown> }
interface DexSnapshot { rows: Map<string, DexRow>; dexIndex: number; receivedAt: number; expiresAt: number }

const optionalAmount = (value: unknown, name: string, sign: 'positive' | 'nonnegative' | 'any' = 'positive'): string | null => {
  if (value === undefined || value === null || value === '') return null;
  try { return amount(value, name, sign); } catch { return null; }
};

export interface HyperliquidMarketOptions { fetchImpl?: FetchLike; now?: () => number; timeoutMs?: number; metaTtlMs?: number }
export type HyperliquidMarket = ReturnType<typeof createHyperliquidMarket>;

export function createHyperliquidMarket(options: HyperliquidMarketOptions = {}) {
  const fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init));
  const now = options.now ?? Date.now, timeoutMs = options.timeoutMs ?? 8_000, metaTtlMs = options.metaTtlMs ?? 60_000;
  const snapshots = new Map<string, DexSnapshot>();
  const inFlight = new Map<string, { read: Promise<DexSnapshot>; owner: AbortSignal }>();
  let dexIndices: { byName: Map<string, number>; expiresAt: number } | null = null;

  /** 一次 info 读取；HTTP 非 200 或读不懂都按读取失败。 */
  async function info(body: Record<string, unknown>, signal: AbortSignal, maxBytes = 2 * 1024 * 1024): Promise<unknown> {
    const reply = await exchange(fetchImpl, timeoutMs, {
      url: HYPERLIQUID_INFO_URL, method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/json' }, body: JSON.stringify(body), maxBytes, idKeys: ['oid', 'tid'],
    }, { signal });
    if (reply.status !== 200) throw new VenueError('read-failed', `Hyperliquid 读取失败（HTTP ${reply.status}）`);
    return reply.data;
  }

  /** HIP-3 盘在 perpDexs 里的序号（第 0 项是主盘，为 null），不写死。 */
  async function dexIndexOf(dex: HyperliquidAnyDex, signal: AbortSignal): Promise<number> {
    if (dex === '') return 0;
    const time = now();
    if (!dexIndices || time < dexIndices.expiresAt - metaTtlMs || time >= dexIndices.expiresAt) {
      const data = list(await info({ type: 'perpDexs' }, signal), '盘列表', 1_000);
      const byName = new Map<string, number>();
      data.forEach((item, index) => {
        if (index === 0 || item === null) return;
        const name = record(item, '盘').name;
        if (typeof name !== 'string' || byName.has(name)) throw new ShapeError('盘名称无效或重复');
        byName.set(name, index);
      });
      dexIndices = { byName, expiresAt: now() + metaTtlMs };
    }
    const index = dexIndices.byName.get(dex);
    if (index === undefined) throw new ShapeError(`盘列表里没有 ${dex}`);
    return index;
  }

  async function loadDex(dex: HyperliquidAnyDex, signal: AbortSignal): Promise<DexSnapshot> {
    const [dexIndex, data] = await Promise.all([dexIndexOf(dex, signal), info({ type: 'metaAndAssetCtxs', ...(dex ? { dex } : {}) }, signal, 6 * 1024 * 1024)]);
    const receivedAt = now();
    const pair = list(data, '合约目录', 2);
    if (pair.length !== 2) throw new ShapeError('合约目录结构无效');
    const meta = record(pair[0], '合约目录'), universe = list(meta.universe, '合约列表'), ctxs = list(pair[1], '合约行情');
    if (universe.length !== ctxs.length) throw new ShapeError('合约列表与行情条数不一致');
    // 保证金币种 0 是 USDC；主盘早期应答不带这个字段。
    if (meta.collateralToken !== 0 && !(dex === '' && meta.collateralToken === undefined)) throw new ShapeError('该盘的保证金不是 USDC');
    const rows = new Map<string, DexRow>();
    universe.forEach((item, index) => {
      const row = record(item, '合约');
      if (typeof row.name !== 'string' || !/^[\x21-\x7e]{1,40}$/.test(row.name) || rows.has(row.name)) throw new ShapeError('合约名无效或重复');
      if (!Number.isSafeInteger(row.szDecimals) || (row.szDecimals as number) < 0 || (row.szDecimals as number) > 8) throw new ShapeError('合约数量精度无效');
      rows.set(row.name, {
        name: row.name, index, szDecimals: row.szDecimals as number, delisted: row.isDelisted === true,
        onlyIsolated: row.onlyIsolated === true || row.marginMode === 'strictIsolated' || row.marginMode === 'noCross',
        maxLeverage: Number.isSafeInteger(row.maxLeverage) && (row.maxLeverage as number) > 0 ? row.maxLeverage as number : null,
        ctx: record(ctxs[index], '合约行情'),
      });
    });
    return { rows, dexIndex, receivedAt, expiresAt: receivedAt + metaTtlMs };
  }

  /** 一个盘的目录与行情；`maxAgeMs` 内读过就复用（合约规则 60 秒，详情与资金费几秒）。并发读取合并成一次，按各自 signal 竞速且禁 429 惊群（P1-5）。 */
  async function dexSnapshot(dex: HyperliquidAnyDex, signal: AbortSignal, maxAgeMs: number): Promise<DexSnapshot> {
    for (;;) {
      if (signal.aborted) throw new VenueError('read-failed', 'Hyperliquid 合约目录读取已取消');
      const cached = snapshots.get(dex), time = now();
      if (cached && time >= cached.receivedAt && time - cached.receivedAt < Math.min(maxAgeMs, metaTtlMs)) return cached;
      const joined = inFlight.get(dex);
      if (joined) {
        try { return await untilAborted(joined.read, signal, 'Hyperliquid 合约目录读取已取消'); }
        catch (error) {
          if (joined.owner.aborted && !signal.aborted) continue;
          throw error;
        }
      }
      const flight = { read: loadDex(dex, signal), owner: signal };
      flight.read.catch(() => undefined);
      inFlight.set(dex, flight);
      try {
        const snapshot = await flight.read;
        cacheBounded(snapshots, dex, snapshot, now());
        return snapshot;
      } finally { if (inFlight.get(dex) === flight) inFlight.delete(dex); }
    }
  }

  function contractOf(symbol: string, resolved: { base: string; coin: string; dex: HyperliquidAnyDex; assetClass: 'crypto' | 'equity' }, snapshot: DexSnapshot): HyperliquidContract {
    const row = snapshot.rows.get(resolved.coin);
    if (!row) throw new ShapeError(`Hyperliquid 没有 ${resolved.coin} 合约`);
    if (row.delisted) throw new ShapeError(`Hyperliquid ${resolved.coin} 已下架`);
    const markPrice = amount(row.ctx.markPx, '标记价');
    return {
      symbol, base: resolved.base, coin: resolved.coin, dex: resolved.dex,
      asset: resolved.dex === '' ? row.index : hip3Asset(snapshot.dexIndex, row.index),
      szDecimals: row.szDecimals, assetClass: resolved.assetClass, markPrice,
      oraclePrice: optionalAmount(row.ctx.oraclePx, '预言机价'), midPrice: optionalAmount(row.ctx.midPx, '中间价'),
      fundingRate: optionalAmount(row.ctx.funding, '资金费率', 'any'), openInterest: optionalAmount(row.ctx.openInterest, '持仓量', 'nonnegative'),
      maxLeverage: row.maxLeverage, onlyIsolated: row.onlyIsolated, receivedAt: snapshot.receivedAt,
    };
  }

  return {
    info,
    /** 平台合约名对应的 Hyperliquid 合约与当前行情。读不到、下架或不在已核对范围内都抛错。 */
    async contract(symbol: string, signal: AbortSignal, maxAgeMs = metaTtlMs): Promise<HyperliquidContract> {
      const resolved = hyperliquidCoinOf(symbol);
      if (!resolved) throw new VenueError('read-failed', `${symbol} 在 Hyperliquid 没有已核对的 1:1 永续合约`);
      return contractOf(symbol, resolved, await dexSnapshot(resolved.dex, signal, maxAgeMs));
    },
    /** Hyperliquid XYZ（`hl-xyz`）合约与当前行情；只认已核对的 `xyz:` 股票 / ETF 永续，校验 USDC 保证金与未下架。 */
    async xyzContract(symbol: string, signal: AbortSignal, maxAgeMs = metaTtlMs): Promise<HyperliquidContract> {
      const resolved = hlXyzCoinOf(symbol);
      if (!resolved) throw new VenueError('read-failed', `${symbol} 在 Hyperliquid XYZ 没有已核对的 1:1 永续合约`);
      return contractOf(symbol, resolved, await dexSnapshot(HYPERLIQUID_XYZ_DEX, signal, maxAgeMs));
    },
    /** 任一盘指定合约的资产编号（撤单用，不要求未下架或有标记价，L084）。 */
    async assetIndex(dex: HyperliquidAnyDex, coin: string, signal: AbortSignal, maxAgeMs = metaTtlMs): Promise<number> {
      const snapshot = await dexSnapshot(dex, signal, maxAgeMs);
      const row = snapshot.rows.get(coin);
      if (!row) throw new ShapeError(`Hyperliquid 没有 ${coin} 合约`);
      return dex === '' ? row.index : hip3Asset(snapshot.dexIndex, row.index);
    },
    /** `xyz` 盘指定合约的 HIP-3 资产编号（100000 + dexIndex * 10000 + localIndex）。 */
    async xyzAssetIndex(coin: string, signal: AbortSignal, maxAgeMs = metaTtlMs): Promise<number> {
      const snapshot = await dexSnapshot(HYPERLIQUID_XYZ_DEX, signal, maxAgeMs);
      const row = snapshot.rows.get(coin);
      if (!row) throw new ShapeError(`Hyperliquid XYZ 没有 ${coin} 合约`);
      if (row.delisted) throw new ShapeError(`Hyperliquid XYZ ${coin} 已下架`);
      return hip3Asset(snapshot.dexIndex, row.index);
    },
    /** `xyz` 盘全部合约的名称、精度与下架标记（持仓归类用）。 */
    async xyzUniverse(signal: AbortSignal, maxAgeMs = metaTtlMs): Promise<Map<string, { szDecimals: number; delisted: boolean; markPrice: string | null }>> {
      const snapshot = await dexSnapshot(HYPERLIQUID_XYZ_DEX, signal, maxAgeMs);
      return new Map([...snapshot.rows].map(([name, row]) => [name, { szDecimals: row.szDecimals, delisted: row.delisted, markPrice: optionalAmount(row.ctx.markPx, '标记价') }]));
    },
    /** 一个盘里全部合约的名称、精度与下架标记（持仓归类用）。 */
    async universe(dex: HyperliquidDex, signal: AbortSignal, maxAgeMs = metaTtlMs): Promise<Map<string, { szDecimals: number; delisted: boolean; markPrice: string | null }>> {
      const snapshot = await dexSnapshot(dex, signal, maxAgeMs);
      return new Map([...snapshot.rows].map(([name, row]) => [name, { szDecimals: row.szDecimals, delisted: row.delisted, markPrice: optionalAmount(row.ctx.markPx, '标记价') }]));
    },
    /** 盘口：买盘从高到低、卖盘从低到高，各至多 20 档。任一侧为空或交叉都按读取失败。 */
    async book(coin: string, signal: AbortSignal): Promise<HyperliquidBook> {
      const data = record(await info({ type: 'l2Book', coin }, signal, 256 * 1024), '盘口');
      const receivedAt = now();
      if (data.coin !== coin) throw new ShapeError('盘口合约与请求不一致');
      const sides = list(data.levels, '盘口档位', 2);
      if (sides.length !== 2) throw new ShapeError('盘口结构无效');
      const side = (value: unknown, name: string, descending: boolean): HyperliquidBookLevel[] => {
        const levels = list(value, name, 200).map(item => { const row = record(item, name); return { price: amount(row.px, `${name}价格`), quantity: amount(row.sz, `${name}数量`) }; });
        if (levels.length === 0) throw new ShapeError(`${name}为空`);
        for (let i = 1; i < levels.length; i++) {
          const order = units(levels[i]!.price) - units(levels[i - 1]!.price);
          if (descending ? order >= 0n : order <= 0n) throw new ShapeError(`${name}价格顺序无效`);
        }
        return levels;
      };
      const bids = side(sides[0], '买盘', true), asks = side(sides[1], '卖盘', false);
      if (cmp(bids[0]!.price, asks[0]!.price) >= 0) throw new ShapeError('盘口交叉');
      return { coin, bids, asks, sourceTime: millis(data.time, '盘口时间'), receivedAt };
    },
  };
}

/** 将 HyperliquidMarket 适配为 `hl-xyz` 的双边详情市场接口（NativeVenueMarket 结构契约）。 */
export function createHyperliquidXyzVenueMarket(
  market: Pick<HyperliquidMarket, 'xyzContract' | 'book'>,
  now: () => number = Date.now,
) {
  return {
    async contract(symbol: string, signal: AbortSignal, maxAgeMs?: number): Promise<{
      markPrice: string | null;
      indexPrice: string | null;
      fundingRate: string | null;
      fundingIntervalHours: number | null;
      nextFundingAt: number | null;
      fundingAt: number;
    }> {
      const item = await market.xyzContract(symbol, signal, maxAgeMs);
      const nextFundingAt = (Math.floor(item.receivedAt / 3_600_000) + 1) * 3_600_000;
      return {
        markPrice: item.markPrice,
        indexPrice: item.oraclePrice,
        fundingRate: now() < nextFundingAt ? item.fundingRate : null,
        fundingIntervalHours: 1,
        fundingAt: item.receivedAt,
        nextFundingAt,
      };
    },
    async book(symbol: string, signal: AbortSignal): Promise<{
      bids: readonly HyperliquidBookLevel[];
      asks: readonly HyperliquidBookLevel[];
      sourceTime: number;
    }> {
      const resolved = hlXyzCoinOf(symbol);
      if (!resolved) throw new VenueError('read-failed', `${symbol} 在 Hyperliquid XYZ 没有已核对的 1:1 永续合约`);
      const book = await market.book(resolved.coin, signal);
      return { bids: book.bids, asks: book.asks, sourceTime: book.sourceTime };
    },
  };
}
