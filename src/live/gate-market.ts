// Gate 经典 USDT 线性永续合约（APIv4）公开行情与合约核验（docs/native-spread.md）：连接器、双边详情与资金费共用。
// 只读公开接口；数量、合约乘数与价格全程以十进制文本与定点整数计算，不经浮点（L208）。
import { createHash } from 'node:crypto';
import { VenueError } from '../connector.ts';
import type { Instrument } from '../contracts.ts';
import { cmp, mul, units } from '../decimal.ts';
import { exchange, isRecord, type FetchLike } from './http.ts';
import { isNativeSymbol, knownEquityTickerOf, nativeVenueSymbol, verifiedEquityBase } from './native-symbols.ts';
import { ShapeError, cacheBounded, cashAmount, list, record } from './values.ts';

export const GATE_HOST = 'https://api.gateio.ws';
export const GATE_FUTURES_PREFIX = '/api/v4/futures/usdt';
/** Gate 的 EDGE_USDT 对应 Definitive（Base），与别所 edgeX 不是同一标的，排除原生跨所。 */
const ISOLATED_CRYPTO_BASES = new Set(['EDGE']);
const GATE_CONTRACT_NAME = /^[A-Z0-9]{1,32}_USDT$/;
const MAX_BOOK_LIMIT = 100;

export interface GateSymbol {
  base: string;
  venueSymbol: string;
  assetClass: 'crypto' | 'equity';
}

/**
 * 平台合约名（标的 + USDT）对应的 Gate 合约名（`<标的>_USDT`）。
 * 排除同名异标（EDGE）；标的是已知股票代码时只认 `perpetual-equities.mjs` 已核对的 Gate 股票合约，不退到同名加密合约。
 */
export function gateSymbolOf(symbol: string): GateSymbol | null {
  if (!isNativeSymbol(symbol)) return null;
  const base = symbol.slice(0, -4);
  if (ISOLATED_CRYPTO_BASES.has(base)) return null;
  const venueSymbol = nativeVenueSymbol('gate', base);
  if (knownEquityTickerOf(base) !== null) {
    return verifiedEquityBase('gate', venueSymbol) === base ? { base, venueSymbol, assetClass: 'equity' } : null;
  }
  return venueSymbol === `${base}_USDT` && verifiedEquityBase('gate', venueSymbol) === null
    ? { base, venueSymbol, assetClass: 'crypto' }
    : null;
}

/** Gate 数值字段多为字符串，部分接口给数字：取有限数值的最短十进制文本再按定点十进制解析，不经浮点运算。 */
export function gateDecimal(value: unknown, name: string, sign: 'positive' | 'nonnegative' | 'any' = 'positive'): string {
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

const optionalGateDecimal = (value: unknown, name: string, sign: 'positive' | 'nonnegative' | 'any' = 'positive'): string | null =>
  value === undefined || value === null || value === '' ? null : gateDecimal(value, name, sign);

function positiveIntegerString(value: unknown, name: string): string {
  const text = gateDecimal(value, name, 'positive');
  if (!/^\d+$/.test(text)) throw new ShapeError(`${name}须为正整数`);
  return text;
}

/** Gate `funding_interval` 为秒；能整除 3600 且在 1–24 小时之间时返回正整数小时，否则返回 null（不猜默认值）。 */
export function parseGateFundingIntervalHours(value: unknown): number | null {
  if (value === undefined || value === null || value === '') return null;
  const numeric = typeof value === 'string' && /^\d{1,6}$/.test(value.trim()) ? Number(value.trim()) : value;
  if (typeof numeric !== 'number' || !Number.isSafeInteger(numeric) || numeric <= 0 || numeric % 3600 !== 0) return null;
  const hours = numeric / 3600;
  return Number.isSafeInteger(hours) && hours >= 1 && hours <= 24 ? hours : null;
}

/** Gate 秒级时间戳（整数或带小数秒，如 `funding_next_apply`、`order_book.update`）转为毫秒。 */
export function parseGateSecondsMs(value: unknown, name: string): number {
  const num = typeof value === 'number'
    ? value
    : typeof value === 'string' && /^\d+(?:\.\d{1,6})?$/.test(value.trim())
      ? Number(value.trim())
      : NaN;
  if (!Number.isFinite(num) || num <= 0) throw new ShapeError(`${name}无效`);
  const ms = Math.round(num * 1000);
  if (!Number.isSafeInteger(ms) || ms <= 0 || ms >= 8_640_000_000_000) throw new ShapeError(`${name}无效`);
  return ms;
}

export function optionalGateSecondsMs(value: unknown): number | null {
  if (value === undefined || value === null || value === '' || value === 0 || value === '0') return null;
  try { return parseGateSecondsMs(value, '时间'); } catch { return null; }
}

/** 合约目录里的规格规则（下单与张数换算用），不含实时标记价。 */
export interface GateSpec {
  /** 平台合约名（标的 + USDT）。 */ symbol: string;
  base: string;
  /** Gate 合约名（`<标的>_USDT`）。 */ venueSymbol: string;
  assetClass: 'crypto' | 'equity';
  /** `quanto_multiplier`（每张合约折合基础币数量）。 */ contractSize: string;
  /** `order_price_round`。 */ tickSize: string;
  /** `quanto_multiplier`（Gate 只能按整张下单）。 */ quantityStep: string;
  /** `order_size_min * quanto_multiplier`。 */ minQuantity: string;
  /** `order_size_max * quanto_multiplier`。 */ maxQuantity: string;
  /** `order_size_max * quanto_multiplier`。 */ maxMarketQuantity: string;
  /** 固定 `'0'`。 */ minNotional: string;
  minContracts: string;
  maxContracts: string;
  maxLeverage: string | null;
  /** 目录给出的资金费周期（小时），读不到时为 null。 */ catalogFundingHours: number | null;
  catalogReceivedAt: number;
}

/** 合约规格加当前行情与资金费（同时满足 `NativeVenueMarket` 的 `nextFundingAt` 与 `nextFundingTime`）。 */
export interface GateContract extends GateSpec {
  markPrice: string;
  indexPrice: string | null;
  lastPrice: string | null;
  fundingRate: string | null;
  fundingIntervalHours: number | null;
  nextFundingAt: number | null;
  nextFundingTime: number | null;
  receivedAt: number;
}

/**
 * 核验 Gate `/futures/usdt/contracts` 单条合约并换算规格：
 * `type === 'direct'`、未下架（`in_delisting !== true`、`!status || status === 'trading'`）、非盘前（`is_pre_market !== true`）；
 * 加密合约要求 `contract_type !== 'stocks'` 且不在股票核对表；股票合约要求 `contract_type === 'stocks'` 且通过 `verifiedEquityBase`。
 */
export function gateSpecOf(symbol: string, row: Record<string, unknown>, receivedAt: number): GateSpec {
  const resolved = gateSymbolOf(symbol);
  if (!resolved) throw new ShapeError(`${symbol} 在 Gate 没有已核对的 1:1 永续合约`);
  const { base, venueSymbol, assetClass } = resolved;
  if (row.name !== venueSymbol) throw new ShapeError(`合约目录行与 ${venueSymbol} 不一致`);
  if (row.type !== 'direct') throw new ShapeError(`${venueSymbol} 不是正向 USDT 永续合约`);
  if (row.in_delisting === true) throw new ShapeError(`${venueSymbol} 正在下架，不可交易`);
  if (row.status !== undefined && row.status !== null && row.status !== '' && row.status !== 'trading') {
    throw new ShapeError(`${venueSymbol} 当前状态为 ${typeof row.status === 'string' ? row.status.slice(0, 20) : '未知'}，不可交易`);
  }
  if (row.is_pre_market === true) throw new ShapeError(`${venueSymbol} 为盘前合约，不可交易`);
  const contractType = typeof row.contract_type === 'string' ? row.contract_type.trim().toLowerCase() : '';
  if (assetClass === 'crypto') {
    if (contractType === 'stocks' || verifiedEquityBase('gate', venueSymbol) !== null) {
      throw new ShapeError(`${venueSymbol} 是股票合约，不按加密合约交易`);
    }
  } else {
    if (contractType !== 'stocks' || verifiedEquityBase('gate', venueSymbol) !== base) {
      throw new ShapeError(`${venueSymbol} 未标为已核对的股票合约`);
    }
  }
  const quantoMultiplier = gateDecimal(row.quanto_multiplier, '合约乘数', 'positive');
  const tickSize = gateDecimal(row.order_price_round, '价格步长', 'positive');
  const minContracts = positiveIntegerString(row.order_size_min, '最小下单张数');
  const maxContracts = positiveIntegerString(row.order_size_max, '最大下单张数');
  if (BigInt(minContracts) > BigInt(maxContracts)) throw new ShapeError('合约张数上下限不一致');
  const minQuantity = mul(minContracts, quantoMultiplier);
  const maxQuantity = mul(maxContracts, quantoMultiplier);
  if (cmp(minQuantity, '0') <= 0 || cmp(minQuantity, maxQuantity) > 0) throw new ShapeError('合约数量规则不一致');
  return {
    symbol,
    base,
    venueSymbol,
    assetClass,
    contractSize: quantoMultiplier,
    tickSize,
    quantityStep: quantoMultiplier,
    minQuantity,
    maxQuantity,
    maxMarketQuantity: maxQuantity,
    minNotional: '0',
    minContracts,
    maxContracts,
    maxLeverage: optionalGateDecimal(row.leverage_max, '最大杠杆', 'positive'),
    catalogFundingHours: parseGateFundingIntervalHours(row.funding_interval),
    catalogReceivedAt: receivedAt,
  };
}

export function gateInstrument(spec: GateSpec): Instrument {
  // Gate's adapter exposes base units for requests, fills, positions and depth.
  // Only the wire format uses integer contracts. One contract is one quantityStep.
  const fields = {
    contractSize: '1',
    tickSize: spec.tickSize,
    quantityStep: spec.quantityStep,
    minQuantity: spec.minQuantity,
    maxQuantity: spec.maxQuantity,
    maxMarketQuantity: spec.maxMarketQuantity,
    minNotional: spec.minNotional,
  };
  return {
    venue: 'gate',
    symbol: spec.symbol,
    kind: 'linear-perpetual',
    settleAsset: 'USDT',
    ...fields,
    catalogVersion: `gt-base-${createHash('sha256').update(JSON.stringify([spec.venueSymbol, spec.assetClass, fields])).digest('hex').slice(0, 16)}`,
    assetClass: spec.assetClass,
  };
}

export interface GateBookLevel {
  price: string;
  quantity: string;
}

export interface GateBook {
  symbol: string;
  venueSymbol: string;
  bids: GateBookLevel[];
  asks: GateBookLevel[];
  sourceTime: number;
  receivedAt: number;
  id: number | null;
}

interface Catalog {
  rows: Map<string, Record<string, unknown>>;
  receivedAt: number;
  expiresAt: number;
}

export interface GateMarketOptions {
  fetchImpl?: FetchLike;
  host?: string;
  now?: () => number;
  timeoutMs?: number;
  catalogTtlMs?: number;
}

export type GateMarket = ReturnType<typeof createGateMarket>;

function untilAborted<T>(flight: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const stop = (): void => reject(new VenueError('read-failed', 'Gate 合约目录读取已取消'));
    if (signal.aborted) return stop();
    signal.addEventListener('abort', stop, { once: true });
    flight.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });
}

export function createGateMarket(options: GateMarketOptions = {}) {
  const fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init));
  const host = options.host ?? GATE_HOST;
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? 8_000;
  const catalogTtlMs = options.catalogTtlMs ?? 60_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 15_000) {
    throw new Error('Gate 行情单次请求超时须在 100–15000 毫秒之间');
  }
  let catalog: Catalog | null = null;
  let flight: { read: Promise<Catalog>; owner: AbortSignal } | null = null;
  const live = new Map<string, { contract: GateContract; expiresAt: number }>();

  async function publicGet(path: string, query: string, signal: AbortSignal, maxBytes = 1024 * 1024, idKeys?: readonly string[]): Promise<unknown> {
    const url = `${host}${path}${query ? `?${query}` : ''}`;
    const reply = await exchange(
      fetchImpl,
      timeoutMs,
      { url, method: 'GET', headers: { Accept: 'application/json' }, allowUnparsed: true, maxBytes, ...(idKeys ? { idKeys } : {}) },
      { signal },
    );
    if (reply.status !== 200) {
      const body = isRecord(reply.data) ? reply.data : null;
      const label = typeof body?.label === 'string' && /^[A-Z0-9_]{1,64}$/.test(body.label) ? ` ${body.label}` : '';
      throw new VenueError('read-failed', `Gate 读取失败（HTTP ${reply.status}${label}）`);
    }
    if (reply.data === undefined) throw new VenueError('read-failed', `Gate 公开应答无法解析（HTTP ${reply.status}）`);
    return reply.data;
  }

  async function loadCatalog(signal: AbortSignal): Promise<Catalog> {
    const data = await publicGet(`${GATE_FUTURES_PREFIX}/contracts`, '', signal, 8 * 1024 * 1024);
    const receivedAt = now();
    const rows = new Map<string, Record<string, unknown>>();
    const items = list(data, '合约目录', 5_000);
    for (const item of items) {
      const row = record(item, '合约');
      if (typeof row.name !== 'string' || row.name.trim().length === 0 || row.name.trim() !== row.name) {
        throw new ShapeError('合约名无效');
      }
      if (!GATE_CONTRACT_NAME.test(row.name)) continue;
      if (rows.has(row.name)) throw new ShapeError('合约名重复');
      rows.set(row.name, row);
    }
    if (items.length > 0 && rows.size === 0) throw new ShapeError('合约目录缺少可用标准合约');
    return { rows, receivedAt, expiresAt: receivedAt + catalogTtlMs };
  }

  async function readCatalog(signal: AbortSignal, maxAgeMs = catalogTtlMs): Promise<Catalog> {
    if (signal.aborted) throw new VenueError('read-failed', 'Gate 合约目录读取已取消');
    const forced = maxAgeMs <= 0;
    for (;;) {
      // A concurrent account snapshot must not reuse the old multiplier during
      // an execution-time refresh. A failed refresh cannot renew or fall back to stale cache.
      const joined = flight;
      if (joined) {
        try {
          return await untilAborted(joined.read, signal);
        } catch (error) {
          if (joined.owner.aborted && !signal.aborted) continue;
          throw error;
        }
      }
      const time = now();
      if (!forced && catalog && time >= catalog.receivedAt && time - catalog.receivedAt < Math.min(maxAgeMs, catalogTtlMs)) {
        return catalog;
      }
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

  async function spec(symbol: string, signal: AbortSignal, maxAgeMs = catalogTtlMs): Promise<GateSpec> {
    const resolved = gateSymbolOf(symbol);
    if (!resolved) throw new VenueError('read-failed', `${symbol} 在 Gate 没有已核对的 1:1 永续合约`);
    const current = await readCatalog(signal, maxAgeMs);
    const row = current.rows.get(resolved.venueSymbol);
    if (!row) throw new ShapeError(`Gate 合约目录里没有 ${resolved.venueSymbol}`);
    return gateSpecOf(symbol, row, current.receivedAt);
  }

  async function allSpecs(signal: AbortSignal, maxAgeMs = catalogTtlMs): Promise<GateSpec[]> {
    const current = await readCatalog(signal, maxAgeMs);
    const specs: GateSpec[] = [];
    for (const [venueSymbol, row] of current.rows) {
      const base = venueSymbol.slice(0, -5);
      const symbol = `${base}USDT`;
      if (!gateSymbolOf(symbol)) continue;
      try {
        specs.push(gateSpecOf(symbol, row, current.receivedAt));
      } catch {
        // 跳过目录中下架、盘前、未核对或字段异常的单条合约，不拖垮全量目录。
      }
    }
    return specs;
  }

  async function contract(symbol: string, signal: AbortSignal, maxAgeMs = catalogTtlMs): Promise<GateContract> {
    const resolved = gateSymbolOf(symbol);
    if (!resolved) throw new VenueError('read-failed', `${symbol} 在 Gate 没有已核对的 1:1 永续合约`);
    const cached = live.get(symbol);
    const time = now();
    if (cached && time >= cached.contract.receivedAt && time - cached.contract.receivedAt < Math.min(maxAgeMs, catalogTtlMs)) {
      return cached.contract;
    }
    const data = await publicGet(`${GATE_FUTURES_PREFIX}/contracts/${encodeURIComponent(resolved.venueSymbol)}`, '', signal, 128 * 1024);
    const receivedAt = now();
    const row = record(data, '合约详情');
    const rules = gateSpecOf(symbol, row, receivedAt);
    const nextFundingAt = optionalGateSecondsMs(row.funding_next_apply);
    const next: GateContract = {
      ...rules,
      markPrice: gateDecimal(row.mark_price, '标记价', 'positive'),
      indexPrice: optionalGateDecimal(row.index_price, '指数价', 'positive'),
      lastPrice: optionalGateDecimal(row.last_price, '最新价', 'positive'),
      fundingRate: optionalGateDecimal(row.funding_rate, '资金费率', 'any'),
      fundingIntervalHours: rules.catalogFundingHours,
      nextFundingAt,
      nextFundingTime: nextFundingAt,
      receivedAt,
    };
    cacheBounded(live, symbol, { contract: next, expiresAt: receivedAt + catalogTtlMs }, receivedAt);
    return next;
  }

  async function book(symbol: string, signal: AbortSignal, limit = 20): Promise<GateBook> {
    const resolved = gateSymbolOf(symbol);
    if (!resolved) throw new VenueError('read-failed', `${symbol} 在 Gate 没有已核对的 1:1 永续合约`);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_BOOK_LIMIT) {
      throw new VenueError('read-failed', 'Gate 盘口档数无效');
    }
    const rules = await spec(symbol, signal);
    const query = `contract=${encodeURIComponent(resolved.venueSymbol)}&limit=${limit}&with_id=true`;
    const data = await publicGet(`${GATE_FUTURES_PREFIX}/order_book`, query, signal, 1024 * 1024, ['id']);
    const receivedAt = now();
    const body = record(data, '盘口');
    const parseSide = (value: unknown, name: string, descending: boolean): GateBookLevel[] => {
      const levels = list(value, name, 2_000).map(item => {
        const entry = record(item, `${name}档位`);
        const price = gateDecimal(entry.p, `${name}价格`, 'positive');
        const contracts = gateDecimal(entry.s, `${name}张数`, 'positive');
        const quantity = mul(contracts, rules.contractSize);
        if (cmp(quantity, '0') <= 0) throw new ShapeError(`${name}数量无效`);
        return { price, quantity };
      });
      if (levels.length === 0) throw new ShapeError(`${name}为空`);
      for (let i = 1; i < levels.length; i++) {
        const order = units(levels[i]!.price) - units(levels[i - 1]!.price);
        if (descending ? order >= 0n : order <= 0n) throw new ShapeError(`${name}价格顺序无效`);
      }
      return levels;
    };
    const bids = parseSide(body.bids, '买盘', true);
    const asks = parseSide(body.asks, '卖盘', false);
    if (cmp(bids[0]!.price, asks[0]!.price) >= 0) throw new ShapeError('盘口交叉');
    const sourceTime = parseGateSecondsMs(body.current ?? body.update, '盘口时间');
    const parsedId = typeof body.id === 'number'
      ? body.id
      : typeof body.id === 'string' && /^\d{1,16}$/.test(body.id.trim())
        ? Number(body.id.trim())
        : NaN;
    const id = Number.isSafeInteger(parsedId) && parsedId >= 0 ? parsedId : null;
    return { symbol, venueSymbol: resolved.venueSymbol, bids, asks, sourceTime, receivedAt, id };
  }

  return {
    publicGet,
    /** 合约目录（原始行，按 Gate 合约名索引），持仓归类用。 */
    async catalog(signal: AbortSignal, maxAgeMs = catalogTtlMs): Promise<ReadonlyMap<string, Record<string, unknown>>> {
      return (await readCatalog(signal, maxAgeMs)).rows;
    },
    spec,
    allSpecs,
    contract,
    book,
    toInstrument: gateInstrument,
  };
}
