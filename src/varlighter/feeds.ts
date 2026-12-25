// 各场所的公开行情（docs/varlighter.md 第 3 节、docs/dexspread.md 第 3、10.6、10.10 节）：Var metadata/stats 轮询；每个 Lighter 场所（RH 链、主网）各自的合约目录、
// WebSocket（market_stats/all 的全市场一档、标记价与资金费，启用配对的 order_book 完整盘口与 ticker 一档）；Entropy（Hyperliquid HIP-3 `io`）的
// 目录（metaAndAssetCtxs，只取规格与费率）、WebSocket（bbo 一档、activeAssetCtx 标记价与资金费、启用配对的 l2Book 盘口）。只读公开接口，不带任何凭据。
// 行情流的一档按本机收到时刻记成历史，Var 报价最多晚一分多钟才拿到，对齐时回看那一刻的行情流状态。
// 完整盘口只订阅已启用或有持仓的配对的腿，名额有余时再加上逐笔录制名单里的币种（每个场所最多 MAX_DEPTH_MARKETS 个市场），其余只用一档。
import { ExchangeResponseError, readJsonResponse } from '../vendor/response.mjs';
import { VARIATIONAL_STATS, VARIATIONAL_USER_AGENT } from '../vendor/variational-market.mjs';
import { MAX_L2_SRC_LAG_MS } from './l2-arb.ts';
import {
  EXTENDED_VENUE_NAMES,
  VENUE_NAMES,
  parseEntropyMarkets,
  parseHlMainMarkets,
  parseHyperliquidMarkets,
  parseParaMarkets,
  parseRhMarkets,
  parseVarListings,
  type ExtendedHyperliquidVenue,
  type HyperliquidDex,
  type MarketSpec,
  type RhMarket,
  type VarListing,
  type Venue,
} from './model.ts';

export const LIGHTER_ENDPOINTS: Record<Venue, { rest: string; stream: string }> = {
  rh: { rest: 'https://api.rh.lighter.xyz/api/v1', stream: 'wss://api.rh.lighter.xyz/stream?readonly=true' },
  lighter: { rest: 'https://mainnet.zklighter.elliot.ai/api/v1', stream: 'wss://mainnet.zklighter.elliot.ai/stream?readonly=true' },
};
export const ENTROPY_ENDPOINTS = { info: 'https://api.hyperliquid.xyz/info', stream: 'wss://api.hyperliquid.xyz/ws', dex: 'io' } as const;
export const XYZ_ENDPOINTS = { info: 'https://api.hyperliquid.xyz/info', stream: 'wss://api.hyperliquid.xyz/ws', dex: 'xyz' } as const;
export const PARA_ENDPOINTS = { info: 'https://api.hyperliquid.xyz/info', stream: 'wss://api.hyperliquid.xyz/ws', dex: 'para' } as const;
export const HL_MAIN_ENDPOINTS = { info: 'https://api.hyperliquid.xyz/info', stream: 'wss://api.hyperliquid.xyz/ws', dex: '' } as const;
export const HYPERLIQUID_ENDPOINTS: Record<ExtendedHyperliquidVenue, { info: string; stream: string; dex: HyperliquidDex }> = {
  entropy: ENTROPY_ENDPOINTS,
  xyz: XYZ_ENDPOINTS,
  para: PARA_ENDPOINTS,
  hl: HL_MAIN_ENDPOINTS,
};
export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export async function readJson(fetchImpl: FetchLike, url: string, signal: AbortSignal, limit: number, headers: Record<string, string>, body?: unknown): Promise<unknown> {
  const response = await fetchImpl(url, body === undefined ? { headers: { accept: 'application/json', ...headers }, signal }
    : { method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/json', ...headers }, body: JSON.stringify(body), signal });
  if (!response.ok) { void response.body?.cancel().catch(() => {}); throw new Error(`HTTP ${response.status}`); }
  try { return await readJsonResponse(response, { maxBytes: limit, signal }) as unknown; } catch (error) {
    if (!(error instanceof ExchangeResponseError)) throw error;
    const code = error.code;
    throw code === 'response_limit' ? new Error('响应过大') : code === 'invalid_data' ? new Error('响应不是有效的 JSON') : code === 'aborted' ? new Error('请求已中止') : error;
  }
}
export async function fetchVarListings(fetchImpl: FetchLike, signal: AbortSignal, now: () => number): Promise<VarListing[]> {
  const body = await readJson(fetchImpl, VARIATIONAL_STATS, signal, 4_000_000, { 'user-agent': VARIATIONAL_USER_AGENT });
  return parseVarListings(body, now());
}
export async function fetchRhMarkets(fetchImpl: FetchLike, signal: AbortSignal, venue: Venue = 'rh'): Promise<RhMarket[]> {
  return parseRhMarkets(await readJson(fetchImpl, `${LIGHTER_ENDPOINTS[venue].rest}/orderBookDetails`, signal, 4_000_000, {}), venue);
}
/** Entropy 目录与每个市场的标记价、预言机价、每小时资金费（一次请求）。 */
export async function fetchEntropyMarkets(fetchImpl: FetchLike, signal: AbortSignal): Promise<MarketSpec[]> {
  return parseEntropyMarkets(await readJson(fetchImpl, ENTROPY_ENDPOINTS.info, signal, 4_000_000, {}, { type: 'metaAndAssetCtxs', dex: ENTROPY_ENDPOINTS.dex }));
}
/** XYZ（Hyperliquid HIP-3 `xyz`）目录与每个市场的标记价、预言机价、每小时资金费（一次请求）。 */
export async function fetchXyzMarkets(fetchImpl: FetchLike, signal: AbortSignal): Promise<MarketSpec[]> {
  return parseHyperliquidMarkets(await readJson(fetchImpl, XYZ_ENDPOINTS.info, signal, 4_000_000, {}, { type: 'metaAndAssetCtxs', dex: XYZ_ENDPOINTS.dex }), 'xyz');
}
/** Paragon（Hyperliquid HIP-3 `para`）目录与每个市场的标记价、预言机价、每小时资金费（一次请求）。 */
export async function fetchParaMarkets(fetchImpl: FetchLike, signal: AbortSignal): Promise<MarketSpec<'para'>[]> {
  return parseParaMarkets(await readJson(fetchImpl, PARA_ENDPOINTS.info, signal, 4_000_000, {}, { type: 'metaAndAssetCtxs', dex: PARA_ENDPOINTS.dex }));
}
/** Hyperliquid 主盘永续（`hl`）目录与每个市场的标记价、预言机价、每小时资金费（一次请求）。 */
export async function fetchHlMainMarkets(fetchImpl: FetchLike, signal: AbortSignal): Promise<MarketSpec<'hl'>[]> {
  return parseHlMainMarkets(await readJson(fetchImpl, HL_MAIN_ENDPOINTS.info, signal, 4_000_000, {}, { type: 'metaAndAssetCtxs' }));
}
/** 统一拉取任意 Hyperliquid 场所（`hl` 主盘、`entropy`=`io`、`xyz`、`para`）目录与市场状态。 */
export async function fetchHyperliquidMarkets<V extends ExtendedHyperliquidVenue>(
  fetchImpl: FetchLike,
  signal: AbortSignal,
  venue: V,
): Promise<MarketSpec<V>[]> {
  const endpoint = HYPERLIQUID_ENDPOINTS[venue];
  const body = endpoint.dex ? { type: 'metaAndAssetCtxs', dex: endpoint.dex } : { type: 'metaAndAssetCtxs' };
  return parseHyperliquidMarkets(await readJson(fetchImpl, endpoint.info, signal, 4_000_000, {}, body), venue);
}

// ---- 盘口快照 ----
/** 一次盘口快照：at 是本机收到该市场有效深度的时刻；深度不足以成交的美元档位为 null。 */
export interface DepthSnapshot {
  at: number; bid: number; ask: number; bid1k: number | null; ask1k: number | null; bid100k: number | null; ask100k: number | null;
  bids?: readonly (readonly [number, number])[];
  asks?: readonly (readonly [number, number])[];
  /** 交易所推送携带的区块/撮合毫秒时间戳（可选，Hyperliquid l2Book 有）。 */
  src?: number | null;
  /** 扣除连接段已校准本机时钟偏置后的单帧推送到达延迟（毫秒，可选）。 */
  deliveryLagMs?: number | null;
}
/** 当前盘口最多可沉默这么久；用于样本时，其确认时刻与样本时刻也须在这个窗口内。 */
export const DEPTH_MAX_GAP_MS = 120_000;
const DEPTH_EXPIRED = '盘口超过 120 秒未确认，重新订阅';
/** 每个场所同时订阅完整盘口的市场上限（启用的与有持仓的配对的腿）。 */
export const MAX_DEPTH_MARKETS = 10;
/** 盘口快照附带的每侧最多档位数（供实时可用深度裁剪计算）。 */
export const DEPTH_BOOK_LEVELS = 20;

export function depthSnapshot(
  book: { bids: [number, number][]; asks: [number, number][] },
  at: number,
  src?: number | null,
  deliveryLagMs?: number | null,
): DepthSnapshot {
  if (!book.bids.length || !book.asks.length) throw new Error('盘口为空');
  if (book.bids[0][0] >= book.asks[0][0]) throw new Error('盘口倒挂');
  return {
    at, bid: book.bids[0][0], ask: book.asks[0][0],
    bid1k: vwap(book.bids, 1_000), ask1k: vwap(book.asks, 1_000),
    bid100k: vwap(book.bids, 100_000), ask100k: vwap(book.asks, 100_000),
    bids: book.bids.slice(0, DEPTH_BOOK_LEVELS).map(([price, size]) => [price, size] as const),
    asks: book.asks.slice(0, DEPTH_BOOK_LEVELS).map(([price, size]) => [price, size] as const),
    ...(src !== undefined ? { src } : {}),
    ...(deliveryLagMs !== undefined ? { deliveryLagMs } : {}),
  };
}
/** Hyperliquid l2Book 的 levels（[买, 卖]，每档 {px, sz, n}，已从最优排好，各 20 档）。 */
export function parseL2Levels(input: unknown): { bids: [number, number][]; asks: [number, number][] } {
  const levels = object(input)?.levels;
  if (!Array.isArray(levels) || levels.length !== 2 || !Array.isArray(levels[0]) || !Array.isArray(levels[1])) throw new Error('Entropy 盘口格式无效');
  const side = (rows: unknown[]) => rows.slice(0, 100).map((raw): [number, number] => {
    const row = object(raw), price = decimal(row?.px), size = decimal(row?.sz);
    if (price === null || size === null || price <= 0 || size <= 0) throw new Error('Entropy 盘口档位无效');
    return [price, size];
  });
  return { bids: side(levels[0]), asks: side(levels[1]) };
}
/**
 * 把快照里的价格冲击（成交均价相对最优价的距离）套到对齐时刻的一档价上。冲击比一档价变化慢得多，
 * 这样 Var 报价时刻的一档与一分钟内的深度结合，不必为每个市场长期订阅增量盘口。
 */
export function depthAt(snapshot: DepthSnapshot | null | undefined, top: { bid: number; ask: number }, t: number): { bid1k: number | null; ask1k: number | null; bid100k: number | null; ask100k: number | null } | null {
  if (!snapshot || Math.abs(snapshot.at - t) > DEPTH_MAX_GAP_MS) return null;
  const bid = (value: number | null) => value === null ? null : top.bid - Math.max(0, snapshot.bid - value);
  const ask = (value: number | null) => value === null ? null : top.ask + Math.max(0, value - snapshot.ask);
  return { bid1k: bid(snapshot.bid1k), ask1k: ask(snapshot.ask1k), bid100k: bid(snapshot.bid100k), ask100k: ask(snapshot.ask100k) };
}

// ---- Lighter WebSocket ----
export interface SocketLike {
  readyState: number;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: unknown) => void) | null;
  onerror: ((event: unknown) => void) | null;
  send(data: string): void;
  close(): void;
}
export type Connect = (url: string) => SocketLike;

export interface TopPoint {
  at: number; bid: number; ask: number; mark: number | null; index: number | null; funding: number | null;
  bidSz?: number | null; askSz?: number | null;
}
/** at 是状态生效时间；quote.at 是所用报价的来源时间。连续同价盘口只追加毫秒时刻，空窗记为 null。 */
interface LighterTopEvent {
  at: number; quote: TopPoint | null; confirmations?: number[];
  /** Book known at this event, effective again after the ahead ticker's inclusive deadline. */
  afterTicker?: { until: number; at: number; bid: number; ask: number };
}
interface Segment { start: number; end: number | null }

/** 历史保留时长：覆盖 Var 报价的最大可用年龄（maxQuoteAgeSec 上限 600 秒）再留余量。 */
const HISTORY_MS = 12 * 60_000;
/** market_stats/all 只推变化的字段；定期重订阅拿一次全量快照，确认未变化的市场。 */
export const STATS_REFRESH_MS = 60_000;
/** 一档状态最近一次确认（变化或快照）距对齐时刻不超过这个值才可用。 */
export const TOP_MAX_AGE_MS = STATS_REFRESH_MS + 15_000;
/** ticker 的一档最多压过盘口这么久（按本机收到时刻）：正常时盘口约 50 毫秒追上；ticker 漏推、卡住或撮合时间异常时到期回到盘口的一档。 */
export const TICKER_AHEAD_MS = 1_000;
/** 这么久没有任何消息就认为连接已断，主动重连。 */
const SILENCE_MS = 20_000;
/** 发起连接后这么久还没连上就放弃重连。 */
export const CONNECT_TIMEOUT_MS = 20_000;
/** 断线不超过这么久再续上，「一档连续可用」的起点不重新计（与 Var 拉取失败的口径一致）。 */
export const STREAM_GAP_MS = 3 * 60_000;

/** Paired-symbol loss can only be attributed while the venue delivers subscribed market data. */
class MarketDataHealth {
  private last: number | null = null;
  private since: number | null = null;
  private seenOnConnection = false;

  received(now: number, segment: Segment | undefined): void {
    if (segment?.end !== null) return;
    if (this.last === null || now - this.last > STREAM_GAP_MS) this.since = now;
    else if (now < this.last) this.since = this.since !== null ? Math.min(this.since, now) : now;
    this.last = now;
    this.seenOnConnection = true;
  }

  disconnect(): void { this.seenOnConnection = false; }

  continuousSince(segment: Segment | undefined, now: number): number | null {
    return this.seenOnConnection && segment?.end === null && this.last !== null && this.last >= segment.start
      && now >= this.last - STREAM_GAP_MS && now - this.last <= STREAM_GAP_MS ? this.since : null;
  }
}
/** 必须严格小于 SILENCE_MS (20s)，确保主动保活早于静默断连。 */
const PING_MS = 12_000;
/** 建连后等待首包 subscribed/market_stats 的最长时间，超时主动断连重连。 */
const STATS_FIRST_SNAPSHOT_TIMEOUT_MS = 15_000;
const LIVE_SLACK_MS = 5_000;
const decimal = (value: unknown): number | null => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string' || value.length > 40 || value.trim() === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};
const positiveDecimal = (value: unknown): number | null => {
  const parsed = decimal(value);
  return parsed !== null && parsed > 0 ? parsed : null;
};
const object = (value: unknown): Record<string, unknown> | null => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;

export interface BookDepthBudget { notionalUsd: number; baseQty: number; vwap: number; topPrice: number }
export type EffectiveBookDepth =
  | ({ status: 'ok'; source: 'l2' | 'bbo' } & BookDepthBudget)
  | { status: 'stale' }
  | { status: 'unavailable' };

/** 按最优价起算 bandBps 带宽内累计可成交美元名义额与基础数量（levels 已按最优到最差排好）。 */
export function bookDepthNotional(
  levels: readonly (readonly [number, number])[] | undefined,
  side: 'buy' | 'sell',
  bandBps: number,
  referenceTop?: number,
): BookDepthBudget | null {
  if (!levels?.length || !Number.isFinite(bandBps) || bandBps < 0) return null;
  const anchor = referenceTop !== undefined && Number.isFinite(referenceTop) && referenceTop > 0 ? referenceTop : levels[0]![0];
  if (!(Number.isFinite(anchor) && anchor > 0)) return null;
  const tol = anchor * 1e-9;
  const limit = side === 'buy' ? anchor * (1 + bandBps / 1e4) : anchor * (1 - bandBps / 1e4);
  let baseQty = 0, notionalUsd = 0;
  for (const [price, size] of levels) {
    if (!(Number.isFinite(price) && price > 0 && Number.isFinite(size) && size > 0)) continue;
    if (side === 'buy') {
      if (price < anchor - tol) continue;
      if (price > limit + tol) break;
    } else {
      if (price > anchor + tol) continue;
      if (price < limit - tol) break;
    }
    baseQty += size;
    notionalUsd += price * size;
  }
  return { notionalUsd, baseQty, vwap: baseQty > 0 ? notionalUsd / baseQty : 0, topPrice: anchor };
}

/** 将更鲜 BBO 一档价格/挂单量并入一侧 L2 档位，剔除已被最新 BBO 吃穿的陈旧档位。 */
export function mergeBookSideLevels(
  levels: readonly (readonly [number, number])[],
  side: 'buy' | 'sell',
  topPx: number,
  topSz: number | null | undefined,
): [number, number][] {
  const tol = topPx * 1e-9;
  const filtered: [number, number][] = [];
  for (const [price, size] of levels) {
    if (!(Number.isFinite(price) && price > 0 && Number.isFinite(size) && size > 0)) continue;
    if (side === 'buy' ? price < topPx - tol : price > topPx + tol) continue;
    filtered.push([price, size]);
  }
  if (topSz !== undefined && topSz !== null && Number.isFinite(topSz) && topSz > 0) {
    if (filtered.length > 0 && Math.abs(filtered[0]![0] - topPx) <= tol) {
      filtered[0] = [filtered[0]![0], topSz];
    } else {
      filtered.unshift([topPx, topSz]);
    }
  }
  return filtered;
}

/** 综合 L2 盘口快照与实时 BBO 一档数量，计算 bandBps 带宽内的可用美元与数量深度。 */
export function effectiveBookDepth(
  side: 'buy' | 'sell',
  quote: { bid: number; ask: number; at: number; bidSz?: number | null; askSz?: number | null },
  snapshot: DepthSnapshot | null | undefined,
  now: number,
  maxDepthAgeMs: number,
  bandBps: number,
): EffectiveBookDepth {
  const topPx = side === 'buy' ? quote.ask : quote.bid;
  const topSz = side === 'buy' ? quote.askSz : quote.bidSz;
  if (!(Number.isFinite(topPx) && topPx > 0)) return { status: 'unavailable' };
  const snapFresh = Boolean(snapshot && now - snapshot.at <= maxDepthAgeMs);
  const rawLevels = snapFresh ? (side === 'buy' ? snapshot!.asks : snapshot!.bids) : undefined;
  if (rawLevels?.length) {
    const quoteNewer = quote.at >= snapshot!.at;
    const levels = quoteNewer ? mergeBookSideLevels(rawLevels, side, topPx, topSz) : rawLevels;
    const budget = levels.length ? bookDepthNotional(levels, side, bandBps, quoteNewer ? topPx : undefined) : null;
    return budget ? { status: 'ok', source: 'l2', ...budget } : { status: 'stale' };
  }
  const quoteFresh = now - quote.at <= maxDepthAgeMs;
  const hasTopSz = topSz !== undefined && topSz !== null && Number.isFinite(topSz) && topSz > 0;
  if (quoteFresh && hasTopSz) {
    const budget = bookDepthNotional([[topPx, topSz]], side, bandBps, topPx);
    return budget ? { status: 'ok', source: 'bbo', ...budget } : { status: 'unavailable' };
  }
  if ((snapshot && now - snapshot.at > maxDepthAgeMs) || (!quoteFresh && hasTopSz)) return { status: 'stale' };
  return { status: 'unavailable' };
}

/** 按美元金额吃单的成交均价；深度不足返回 null。levels 已按最优到最差排好。 */
export function vwap(levels: readonly (readonly [number, number])[], notional: number): number | null {
  let quote = 0, base = 0;
  for (const [price, size] of levels) {
    const value = price * size;
    if (quote + value >= notional) { base += (notional - quote) / price; return notional / base; }
    quote += value; base += size;
  }
  return null;
}

const timeOf = (point: { at: number } | number): number => typeof point === 'number' ? point : point.at;
function lastAtOrBefore<T extends { at: number } | number>(points: readonly T[], t: number): T | null {
  const last = points.at(-1);
  if (last !== undefined && timeOf(last) <= t) return last;
  let low = 0, high = points.length;
  while (low < high) { const middle = (low + high) >>> 1; if (timeOf(points[middle]) <= t) low = middle + 1; else high = middle; }
  return low ? points[low - 1] : null;
}
function trimFuture<T extends { at: number } | number>(points: T[], now: number): void {
  while (points.length > 0 && timeOf(points[points.length - 1]!) > now) points.pop();
}
function prune<T extends { at: number } | number>(points: T[], cutoff: number): void {
  let index = 0;
  while (index < points.length - 1 && timeOf(points[index + 1]) < cutoff) index++;
  if (index) points.splice(0, index);
}

/** 某个市场的一档买卖价变了（已记入历史之后调用）。监听方自己处理异常。 */
export type TopListener = (marketId: number) => void;

/** 某个市场的 L2 盘口更新回调（已生成快照之后调用）。 */
export type DepthListener = (marketId: number, snapshot: DepthSnapshot) => void;

/** 交易所公开逐笔成交事件（Hyperliquid trades 频道）。 */
export interface MarketTrade {
  coin: string;
  /** 主动吃单方向：buy = 主动买入（吃卖盘，Hyperliquid side 'B'）；sell = 主动卖出（砸买盘，Hyperliquid side 'A'）。 */
  takerSide: 'buy' | 'sell';
  price: number;
  size: number;
  /** 交易所撮合毫秒时间戳。 */
  time: number;
  /** 交易所成交序号（可选，用于跨重连去重与同毫秒排序）。 */
  tid: number | null;
  /** 本机收到该条成交的毫秒时间戳。 */
  receivedAt: number;
}

/** 某个市场的公开逐笔成交回调（按交易所时间升序排列）。 */
export type TradeListener = (marketId: number, trades: readonly MarketTrade[]) => void;

/** 行情流的共同接口（Lighter 两个场所与 Entropy）：按市场编号回看某一时刻的一档，以及订阅了完整盘口的市场的当前冲击。 */
export interface LiveStream {
  readonly venueName: string;
  readonly running: boolean;
  start(): void;
  close(): void;
  status(markets: number): StreamStatus;
  healthySince(): number | null;
  topAt(marketId: number, t: number): TopPoint | null;
  /** t 时刻所用一档的买卖价最近变化时刻；同价确认不算变化。没有实现时调用方退回 topAt 的确认时刻。 */
  topChangedAt?(marketId: number, t: number): number | null;
  /** 接收时刻为 at 的那个一档点所依据的推送自带的交易所毫秒时间（docs/dexspread.md 第 63 节）；不是最近一个点、或推送没带时间为 null。只供逐笔录制。 */
  topSource?(marketId: number, at: number): number | null;
  /** 接收时刻为 at 的那个一档点扣除本机时钟偏置后的推送到达延迟（毫秒）；缺失时为 null。 */
  topDeliveryLagMs?(marketId: number, at: number): number | null;
  /** 交易所推送相对本机接收时间的滚动中位滞后（毫秒），缺少字段或超出 600 秒异常时为 null。 */
  medianLagMs?(): number | null;
  /** 近 5 秒短窗内最新校准后的实时推送滞后（毫秒）；静默且健康或无源时间戳时返回 null。 */
  recentSourceLagMs?(now?: number): number | null;
  /** t 时刻所在连续连接区间的存活证明时刻（同连接段内最新收包或段结束时刻，不晚于 t）；用于区分静默但健康的 bbo 与真断线。 */
  segmentAliveAt?(t: number): number | null;
  /** 要订阅完整盘口的市场：编号 → 订阅用的代码（Lighter 不用，Entropy 是 io: 代码）；新加的立即订阅，去掉的退订。 */
  setDepthMarkets(markets: ReadonlyMap<number, string>): void;
  /** 要订阅公开逐笔成交的市场：编号 → 订阅用的代码；仅需要的交易所实现。 */
  setTradeMarkets?(markets: ReadonlyMap<number, string>): void;
  /** 同一订阅内已确认的盘口；推送判断可短暂复用该盘口的冲击。失效、断线或过期为 null。 */
  depth(marketId: number, reuseMs?: number): DepthSnapshot | null;
  /** 盘口最新确认时间戳（ms）；缺失或过期为 null。 */
  depthUpdatedAt?(marketId: number): number | null;
  /** depth 为 null 的原因。 */
  depthError(marketId: number): string | null;
  /** 切换 Hyperliquid l2Book 的 fast: true 订阅开关。 */
  setFastDepth?(enabled: boolean): void;
  /** 调整内存中一档历史窗口保留时长（无 Var 腿时可缩短以降低堆占用）。 */
  setHistoryMs?(ms: number): void;
}

/** 盘口快照迟迟不到（订阅没有回应）就重新订阅。 */
export const BOOK_SYNC_TIMEOUT_MS = 15_000;
/** 同一个市场两次订阅盘口之间至少隔这么久；连续重订（中间没有算出过盘口）每次翻倍，最长 BOOK_RESYNC_MAX_MS。 */
const BOOK_RESYNC_MIN_MS = 5_000;
const BOOK_RESYNC_MAX_MS = 60_000;
/**
 * 一侧盘口只保留离最优价最近的这么多档。深的市场（如 Lighter RH 的 BTC）一侧本来就超过 5000 档，超出时裁掉远端，
 * 记下裁剪边界：边界以外的增量不再收，边界以内仍是准确的。价格冲击只用到最优附近，几千档足够算出 10 万美元的冲击。
 */
export const BOOK_KEEP_LEVELS = 1_000;
/** 超出保留档数这么多才裁一次，免得每条增量都排序。 */
const BOOK_TRIM_SLACK = 200;
/** 一条消息里一侧超过这么多档就作废重订（防异常大的消息）。 */
const BOOK_MESSAGE_LEVELS = 100_000;
/** 盘口这么久没有任何消息、market_stats 却报了不同的买卖价，就认为盘口订阅没跟上，作废重订（实测 market_stats 比盘口最多晚约 10 秒）。 */
export const BOOK_TOP_SILENT_MS = 15_000;
/** 只留离最优价最近的 BOOK_KEEP_LEVELS 档，返回留下的最远一档价格（新的裁剪边界）。 */
function trimBook(levels: Map<number, number>, descending: boolean): number {
  const kept = sortedLevels(levels, descending).slice(0, BOOK_KEEP_LEVELS);
  levels.clear();
  for (const [price, size] of kept) levels.set(price, size);
  return kept.at(-1)![0];
}
const sortedLevels = (levels: ReadonlyMap<number, number>, descending: boolean): [number, number][] => [...levels].sort((a, b) => descending ? b[0] - a[0] : a[0] - b[0]);
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

export interface StreamStatus {
  connected: boolean; connectedAt: number | null; lastMessageAt: number | null; reconnects: number; lastError: string | null;
  /** 目录里的市场数。 */ markets: number;
  /** 本次启动以来收到的消息文本字节数（解压后；实测线上流量约为它的 1/4.5）与开始计数的时刻。 */ bytes: number; bytesSince: number | null;
}

/** Lighter 一个市场的完整盘口：订阅回的快照加之后的增量（数量为 0 的档删除）。 */
interface LighterBook {
  bids: Map<number, number>; asks: Map<number, number>; synced: boolean; nonce: number | null; askedAt: number; error: string | null;
  /** 裁剪边界：买盘低于 bidFloor、卖盘高于 askCeil 的档已裁掉、不再跟踪；null 为没裁过。 */ bidFloor: number | null; askCeil: number | null;
  /** 连续重订次数（算出一次盘口清零），决定下次重订前要等多久。 */ retries: number;
  /** 被限速推迟的重订在这个时刻执行（期间盘口作废）。 */ due: number | null;
  /** 排序和各档成交均价只算一次。有效增量令 current 失效；换快照或盘口异常时整个缓存清空。 */
  cachedDepth: { snapshot: DepthSnapshot; current: boolean } | null;
  /** 随增量维护的最优买卖价，以及本市场最近一次有效快照或增量的本机接收时刻。 */
  bestBid: number | null; bestAsk: number | null; lastAt: number;
  /** 最近一条有效快照或增量带的撮合时间 last_updated_at（微秒）；消息不带时为 null，这时不拿 ticker 抢先。 */
  updatedAt: number | null;
}
/** ticker/{编号} 最近报的一档：updatedAt 是撮合时间 last_updated_at（微秒，与盘口消息同一时钟），at 是本机收到时刻。 */
interface LighterTicker { bid: number; ask: number; bidSz?: number | null; askSz?: number | null; updatedAt: number; at: number }
interface LiveTopSize { bid: number; ask: number; bidSz: number | null; askSz: number | null; at: number }

/**
 * 一个 Lighter 场所的只读行情流：订阅 market_stats/all 拿全市场一档、标记价、指数价与资金费；
 * 已启用或有持仓的配对的腿（名额有余时加上逐笔录制名单里的币种）另订阅 order_book/{编号}（快照后推增量，begin_nonce 对不上前一条的 nonce 就重新订阅）。
 * 首个快照开一个连续区间，断线或长时间沉默结束区间；区间外的时刻不对齐，避免拿断线前的旧价当当时的行情。
 * 订阅了盘口的市场，一档买卖价取已同步盘口的最优价（market_stats 约每秒一批，实测比盘口晚 0.3 到 9 秒），标记价、指数价与资金费仍取 market_stats；
 * 盘口未同步、倒挂、一侧为空、重订或退订时退回 market_stats 的买卖价。
 * 这些市场同时订阅 ticker/{编号}：盘口增量约 50 毫秒攒一批才推，ticker 在一档变化时立即推（2026-11-29 实测中位早 29–45 毫秒）。
 * 两个频道的消息都带撮合时间 last_updated_at：ticker 的比盘口的晚，说明盘口这一批还没到，一档先用 ticker 的；
 * 盘口追上（撮合时间不早于 ticker）后仍以盘口为准，所以 ticker 卡住或漏推时自动回到原来的行为。盘口不可用时 ticker 也不用。
 */
export class LighterStream implements LiveStream {
  private socket: SocketLike | null = null;
  private timers: ReturnType<typeof setInterval>[] = [];
  private retry: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  private attempt = 0;
  private readonly top = new Map<number, LighterTopEvent[]>();
  private readonly topChanges = new Map<number, number[]>();
  private readonly current = new Map<number, Omit<TopPoint, 'at'>>();
  /** 一档数据的有效区间：快照（subscribed）开始，断线或沉默结束。 */
  private readonly topSegments: Segment[] = [];
  private readonly marketHealth = new MarketDataHealth();
  private state: Omit<StreamStatus, 'markets'> = { connected: false, connectedAt: null, lastMessageAt: null, reconnects: 0, lastError: null, bytes: 0, bytesSince: null };
  private lastPingMono: number | null = null;
  private lastRefreshMono: number | null = null;
  private lastMessageMono: number | null = null;
  private connectedMono: number | null = null;
  /** 本次连接发起的单调时刻；握手迟迟不完成也不报错时按它超时重连。 */
  private connectingMono: number | null = null;
  private lastWallAt: number | null = null;
  /** 订阅完整盘口的市场编号与各自的盘口（断线清空，连上后重新订阅）。 */
  private depthIds = new Set<number>();
  private readonly books = new Map<number, LighterBook & { askedMono: number; lastMono: number; dueMono: number | null }>();
  /** 一档买卖价当前取自盘口的市场；其余取自 market_stats。 */
  private readonly bookTops = new Set<number>();
  /** market_stats 最近报的买卖价：盘口作废时退回用（断线清空）。 */
  private readonly statsTop = new Map<number, { bid: number; ask: number; bidAt: number; askAt: number; at: number }>();
  /** 当前盘口已经和 market_stats 的这组买卖价核对过；两边恢复一致或新盘口快照到达时清掉，避免持续错位被永久豁免。 */
  private readonly statsChecked = new Map<number, { bid: number; ask: number }>();
  /** 订阅了盘口的市场的 ticker 一档（断线、退订清空）。 */
  private readonly tickers = new Map<number, LighterTicker>();
  /** 当前最新一档挂单量：仅用于实时查数，不影响历史事件数组长度。 */
  private readonly liveTopSizes = new Map<number, LiveTopSize>();
  private historyMs = HISTORY_MS;

  private readonly options: { url?: string; venue?: Venue; connect: Connect; now?: () => number; monoNow?: () => number; log?: (line: string) => void; onTop?: TopListener; onDepth?: DepthListener; wantsDepthPush?: (marketId: number) => boolean };
  constructor(options: { url?: string; venue?: Venue; connect: Connect; now?: () => number; monoNow?: () => number; log?: (line: string) => void; onTop?: TopListener; onDepth?: DepthListener; wantsDepthPush?: (marketId: number) => boolean }) { this.options = options; }
  setHistoryMs(ms: number): void {
    if (Number.isFinite(ms)) this.historyMs = Math.max(60_000, Math.min(HISTORY_MS, Math.trunc(ms)));
  }
  private now(): number { return (this.options.now ?? Date.now)(); }
  private mono(): number {
    if (this.options.monoNow) return this.options.monoNow();
    if (this.options.now && this.options.now !== Date.now) return this.options.now();
    return performance.now();
  }
  get venueName(): string { return VENUE_NAMES[this.options.venue ?? 'rh']; }
  get running(): boolean { return !this.closed && (this.socket !== null || this.retry !== null); }

  start(): void {
    if (this.socket || this.closed) return;
    let socket: SocketLike;
    try { socket = this.options.connect(this.options.url ?? LIGHTER_ENDPOINTS[this.options.venue ?? 'rh'].stream); } catch (error) { this.fail(error); return; }
    this.socket = socket;
    const wall = this.now();
    this.connectingMono = this.mono();
    this.state.bytesSince ??= wall;
    socket.onopen = () => {
      if (this.socket !== socket) return;
      const openWall = this.now(), openMono = this.mono();
      this.state.connected = true; this.state.connectedAt = openWall; this.state.lastMessageAt = openWall;
      this.connectedMono = openMono;
      this.lastMessageMono = openMono;
      this.lastPingMono = openMono;
      this.lastRefreshMono = openMono;
      this.lastWallAt = openWall;
      this.send({ type: 'subscribe', channel: 'market_stats/all' });
      for (const id of this.depthIds) { this.subscribeBook(id); this.send({ type: 'subscribe', channel: `ticker/${id}` }); }
    };
    socket.onmessage = event => {
      if (this.socket !== socket) return;
      try { this.receive(event.data); } catch (error) { this.state.lastError = error instanceof Error ? error.message : String(error); }
    };
    socket.onerror = event => { if (this.socket === socket) this.state.lastError = (object(event)?.message as string | undefined) ?? 'WebSocket 错误'; };
    socket.onclose = () => { if (this.socket === socket) this.drop('连接关闭'); };
    const timer = setInterval(() => this.tick(), 1_000);
    timer.unref?.();
    this.timers.push(timer);
  }

  close(): void {
    this.closed = true;
    if (this.retry) { clearTimeout(this.retry); this.retry = null; }
    this.drop(null);
  }

  status(markets: number): StreamStatus { return { ...this.state, markets }; }

  /** 一档连续可用的起点：断线或还没收到快照时为 null；断线不超过 STREAM_GAP_MS 再续上的沿用之前的起点。 */
  healthySince(): number | null {
    return this.marketHealth.continuousSince(this.topSegments.at(-1), this.now());
  }

  /** t 时刻有效的一档状态：t 落在某个连续区间内，且该区间内最近一次确认不早于 TOP_MAX_AGE_MS。 */
  topAt(marketId: number, t: number): TopPoint | null {
    const segment = this.segmentAt(this.topSegments, t);
    if (!segment) return null;
    const event = lastAtOrBefore(this.top.get(marketId) ?? [], t);
    if (!event?.quote || event.at < segment.start) return null;
    const book = event.afterTicker;
    if (book && t > book.until) {
      return t - book.at <= TOP_MAX_AGE_MS ? { ...event.quote, bid: book.bid, ask: book.ask, at: book.at } : null;
    }
    const at = (event.confirmations && lastAtOrBefore(event.confirmations, t)) ?? event.quote.at;
    if (t - at > TOP_MAX_AGE_MS) return null;
    const list = this.top.get(marketId)!;
    const sizes = this.liveTopSizes.get(marketId);
    const baseQuote = at === event.quote.at ? event.quote : { ...event.quote, at };
    if (event === list.at(-1) && sizes && sizes.bid === baseQuote.bid && sizes.ask === baseQuote.ask && t >= sizes.at && sizes.at >= baseQuote.at) {
      return { ...baseQuote, bidSz: sizes.bidSz, askSz: sizes.askSz };
    }
    return baseQuote;
  }

  topChangedAt(marketId: number, t: number): number | null {
    const segment = this.segmentAt(this.topSegments, t);
    if (!segment) return null;
    // 重连后的第一档即使同价也按一次新变化处理，避免拿断线前的静默期放行。
    const event = lastAtOrBefore(this.top.get(marketId) ?? [], t), book = event?.afterTicker;
    const fallbackAt = book && t > book.until && (book.bid !== event?.quote?.bid || book.ask !== event?.quote?.ask) ? book.until + 1 : segment.start;
    return Math.max(segment.start, fallbackAt, lastAtOrBefore(this.topChanges.get(marketId) ?? [], t) ?? segment.start);
  }

  /** t 时刻所在连续连接区间的存活证明时刻（未断线且已收包时的 lastMessageAt，历史分段为 segment.end，不晚于 t）；不在连续区间返回 null。 */
  segmentAliveAt(t: number): number | null {
    const segment = this.segmentAt(this.topSegments, t);
    if (!segment) return null;
    const alive = segment.end ?? (this.state.lastMessageAt ?? segment.start);
    return Math.min(t, Math.max(segment.start, alive));
  }

  setDepthMarkets(markets: ReadonlyMap<number, string>): void {
    const next = new Set(markets.keys());
    for (const id of this.depthIds) if (!next.has(id)) {
      this.books.delete(id); this.statsChecked.delete(id); this.tickers.delete(id); this.releaseBookTop(id);
      this.send({ type: 'unsubscribe', channel: `order_book/${id}` });
      this.send({ type: 'unsubscribe', channel: `ticker/${id}` });
    }
    const added = [...next].filter(id => !this.depthIds.has(id));
    this.depthIds = next;
    // ticker 只在连上和新加市场时订阅一次；盘口重订不动它。
    if (this.state.connected) for (const id of added) { this.subscribeBook(id); this.send({ type: 'subscribe', channel: `ticker/${id}` }); }
  }
  depth(marketId: number, reuseMs = 0): DepthSnapshot | null {
    const book = this.books.get(marketId);
    const now = this.now(), mono = this.mono();
    if (!book?.synced || !this.state.connected || this.topSegments.at(-1)?.end !== null || mono - book.lastMono > DEPTH_MAX_GAP_MS) return null;
    const cached = book.cachedDepth;
    if (cached && (cached.current || (now >= cached.snapshot.at && now - cached.snapshot.at < Math.min(reuseMs, DEPTH_MAX_GAP_MS)))) return { ...cached.snapshot };
    try {
      const snapshot = depthSnapshot({ bids: sortedLevels(book.bids, true), asks: sortedLevels(book.asks, false) }, book.lastAt);
      book.cachedDepth = { snapshot, current: true };
      book.error = null;
      book.retries = 0;
      return { ...snapshot };
    } catch (error) {
      // 倒挂说明增量漏了，重新订阅拿快照；一侧为空只记原因。
      const text = errorText(error);
      if (text.includes('倒挂')) this.resyncBook(marketId, '盘口倒挂，重新订阅'); else book.error = text;
      return null;
    }
  }
  depthUpdatedAt(marketId: number): number | null {
    const book = this.books.get(marketId);
    if (!book?.synced || !this.state.connected || this.topSegments.at(-1)?.end !== null || this.mono() - book.lastMono > DEPTH_MAX_GAP_MS) return null;
    return book.lastAt;
  }
  depthError(marketId: number): string | null {
    if (!this.depthIds.has(marketId)) return '未订阅盘口';
    if (!this.state.connected) return '行情流未连接';
    const book = this.books.get(marketId);
    if (book?.synced && this.mono() - book.lastMono > DEPTH_MAX_GAP_MS) return DEPTH_EXPIRED;
    if (book?.synced && this.topSegments.at(-1)?.end !== null) return '等待行情流快照';
    return book?.synced ? book.error : book?.error ?? '等待盘口快照';
  }
  private subscribeBook(id: number, error: string | null = null, retries = 0): void {
    const wall = this.now(), mono = this.mono();
    this.books.set(id, { bids: new Map(), asks: new Map(), synced: false, nonce: null, askedAt: wall, askedMono: mono, error, retries, due: null, dueMono: null, bidFloor: null, askCeil: null, cachedDepth: null, bestBid: null, bestAsk: null, lastAt: wall, lastMono: mono, updatedAt: null });
    this.releaseBookTop(id);
    this.send({ type: 'subscribe', channel: `order_book/${id}` });
  }
  /**
   * 退订再订阅，丢掉旧盘口；之后在途的旧增量因未同步被忽略，直到新快照到。
   * 离上次订阅不够久就先作废盘口、推迟到期再订（tick 里执行），不论盘口是否已同步，避免快照本身有问题时每次快照都重订。
   */
  private resyncBook(id: number, reason: string): void {
    const book = this.books.get(id);
    if (!book || !this.depthIds.has(id)) return;
    const wait = Math.min(BOOK_RESYNC_MIN_MS * 2 ** book.retries, BOOK_RESYNC_MAX_MS);
    const mono = this.mono();
    if (mono >= book.askedMono && mono - book.askedMono < wait) {
      book.synced = false; book.bids.clear(); book.asks.clear(); book.nonce = null; book.error = reason; book.bidFloor = book.askCeil = null; book.cachedDepth = null;
      book.bestBid = book.bestAsk = null; book.updatedAt = null;
      book.due ??= book.askedAt + wait;
      book.dueMono ??= book.askedMono + wait;
      this.releaseBookTop(id);
      return;
    }
    this.send({ type: 'unsubscribe', channel: `order_book/${id}` });
    this.subscribeBook(id, reason, book.retries + 1);
  }

  /** 仍在进行的区间以最近一条消息再加 LIVE_SLACK_MS 为止（Var 报价时刻可能略晚于 Lighter 最近一条消息）。 */
  private segmentAt(segments: readonly Segment[], t: number): Segment | null {
    const live = this.state.lastMessageAt;
    for (let index = segments.length - 1; index >= 0; index--) {
      const segment = segments[index];
      const end = segment.end ?? (live === null ? segment.start : Math.max(live, segment.start) + LIVE_SLACK_MS);
      if (segment.start <= t && t <= end) return segment;
    }
    return null;
  }

  private handleWallRollback(now: number): void {
    if (this.lastWallAt !== null && now < this.lastWallAt) {
      const prevWall = this.lastWallAt;
      const lastSeg = this.topSegments.at(-1);
      if (lastSeg && lastSeg.end === null) {
        lastSeg.end = prevWall;
        this.topSegments.push({ start: now, end: null });
      }
      this.statsChecked.clear();
      this.liveTopSizes.clear();
      for (const book of this.books.values()) {
        book.cachedDepth = null;
        if (book.lastAt > now) book.lastAt = now;
      }
      for (const quoted of this.statsTop.values()) {
        if (quoted.bidAt > now) quoted.bidAt = now;
        if (quoted.askAt > now) quoted.askAt = now;
        quoted.at = Math.min(quoted.bidAt, quoted.askAt);
      }
      for (const ticker of this.tickers.values()) {
        if (ticker.at > now) ticker.at = now;
      }
      for (const points of this.top.values()) {
        trimFuture(points, now);
        const confirmations = points.at(-1)?.confirmations;
        if (confirmations) trimFuture(confirmations, now);
      }
      for (const points of this.topChanges.values()) trimFuture(points, now);
    }
    this.lastWallAt = now;
  }

  private send(message: unknown): void {
    if (this.socket?.readyState !== 1) return;
    try {
      this.socket.send(JSON.stringify(message));
    } catch (error) {
      this.drop(`发送异常：${errorText(error)}`);
    }
  }

  private tick(): void {
    const now = this.now(), mono = this.mono();
    if (this.state.connected && this.lastMessageMono !== null) {
      if (mono < this.lastMessageMono) this.lastMessageMono = mono;
      else if (mono - this.lastMessageMono > SILENCE_MS) { this.drop('长时间没有消息'); return; }
    }
    if (!this.state.connected && this.socket && this.connectingMono !== null) {
      if (mono < this.connectingMono) this.connectingMono = mono;
      else if (mono - this.connectingMono > CONNECT_TIMEOUT_MS) { this.drop('连接超时'); return; }
    }
    // 建连后若一直未收到首包 subscribed/market_stats，15s 超时主动断连防永久僵死（L100/L228）。
    if (this.state.connected && this.topSegments.at(-1)?.end !== null && this.connectedMono !== null) {
      if (mono < this.connectedMono) this.connectedMono = mono;
      else if (mono - this.connectedMono > STATS_FIRST_SNAPSHOT_TIMEOUT_MS) { this.drop('等待 market_stats 初始快照超时'); return; }
    }
    if (this.state.connected) {
      if (this.lastPingMono !== null && mono < this.lastPingMono) this.lastPingMono = mono;
      if (this.lastPingMono === null || mono - this.lastPingMono >= PING_MS) {
        this.lastPingMono = mono;
        this.send({ type: 'ping' });
      }
    }
    if (this.state.connected && this.lastRefreshMono !== null) {
      if (mono < this.lastRefreshMono) this.lastRefreshMono = mono;
      else if (mono - this.lastRefreshMono >= STATS_REFRESH_MS) {
        this.lastRefreshMono = mono;
        this.send({ type: 'unsubscribe', channel: 'market_stats/all' });
        this.send({ type: 'subscribe', channel: 'market_stats/all' });
      }
    }
    if (this.state.connected) {
      for (const [id, book] of this.books) {
        if (mono < book.askedMono) book.askedMono = mono;
        if (mono < book.lastMono) book.lastMono = mono;
        if (book.dueMono !== null && mono >= book.dueMono) this.resyncBook(id, book.error ?? '重新订阅盘口');
        else if (book.dueMono === null && !book.synced && mono - book.askedMono > BOOK_SYNC_TIMEOUT_MS) this.resyncBook(id, '盘口快照超时，重新订阅');
        else if (book.synced && mono - book.lastMono > DEPTH_MAX_GAP_MS) this.resyncBook(id, DEPTH_EXPIRED);
      }
      for (const id of [...this.tickers.keys()]) this.expireTicker(id, now);
    }
    const cutoff = now - this.historyMs;
    for (const points of this.top.values()) {
      prune(points, cutoff);
      const confirmations = points[0]?.confirmations;
      if (confirmations) prune(confirmations, cutoff);
    }
    for (const points of this.topChanges.values()) prune(points, cutoff);
    while (this.topSegments.length > 1 && (this.topSegments[0].end ?? now) < cutoff) this.topSegments.shift();
  }

  private receive(data: unknown): void {
    if (typeof data !== 'string') return;
    let parsed: unknown;
    try { parsed = JSON.parse(data); } catch (error) { this.state.lastError = errorText(error); return; }
    const message = object(parsed);
    if (!message) return;
    const type = message.type, channel = typeof message.channel === 'string' ? message.channel : '';
    if (type === 'error' || object(message.error)) { this.state.lastError = JSON.stringify(message).slice(0, 200); return; }
    const now = this.now(), mono = this.mono();
    this.handleWallRollback(now);
    this.state.lastMessageAt = now;
    this.lastMessageMono = mono;
    this.state.bytes += data.length;
    if (type === 'ping') { this.send({ type: 'pong' }); return; }
    if ((type === 'subscribed/order_book' || type === 'update/order_book') && channel.startsWith('order_book:')) {
      const id = Number(channel.slice('order_book:'.length));
      if (Number.isSafeInteger(id)) this.mergeBook(id, object(message.order_book), type === 'subscribed/order_book', now, mono);
      return;
    }
    if ((type === 'subscribed/ticker' || type === 'update/ticker') && channel.startsWith('ticker:')) {
      const id = Number(channel.slice('ticker:'.length));
      if (Number.isSafeInteger(id)) this.mergeTicker(id, object(message.ticker), message.last_updated_at, now);
      return;
    }
    if ((type === 'subscribed/market_stats' || type === 'update/market_stats') && channel === 'market_stats:all') {
      const stats = object(message.market_stats);
      if (!stats) return;
      const snapshot = type === 'subscribed/market_stats';
      const firstSnapshot = snapshot && this.topSegments.at(-1)?.end !== null;
      if (snapshot) {
        // 快照之后的状态才可用；首个快照开新区间，定期重订阅的快照延续当前区间。
        if (firstSnapshot) this.topSegments.push({ start: now, end: null });
        this.lastRefreshMono = mono;
        this.attempt = 0;
      }
      if (!this.topSegments.length || this.topSegments.at(-1)!.end !== null) return;
      for (const raw of Object.values(stats)) this.mergeTop(object(raw), now, snapshot);
      // 区间刚开：盘口快照可能先于 market_stats 快照到，这时才能把盘口的最优价记进历史。
      if (snapshot) {
        for (const [id, book] of this.books) this.syncBookTop(id, book, now);
        if (firstSnapshot && this.bookTops.size > 0) this.marketHealth.received(now, this.topSegments.at(-1));
      }
    }
  }

  private mergeBook(id: number, value: Record<string, unknown> | null, snapshot: boolean, now: number, mono = this.mono()): void {
    const book = this.books.get(id);
    if (!book || !value || (!snapshot && !book.synced)) return;
    if (value.code !== undefined && value.code !== 0) { this.resyncBook(id, `盘口消息无效（code ${String(value.code).slice(0, 20)}）`); return; }
    const nonce = Number.isSafeInteger(value.nonce) ? value.nonce as number : null;
    if (snapshot) {
      book.bids.clear(); book.asks.clear(); book.synced = true; book.error = null; book.due = null; book.dueMono = null; book.bidFloor = book.askCeil = null;
      book.bestBid = book.bestAsk = null; book.cachedDepth = null; book.updatedAt = null;
    } else {
      if (mono - book.lastMono > DEPTH_MAX_GAP_MS) { this.resyncBook(id, DEPTH_EXPIRED); return; }
      // begin_nonce 应等于上一条的 nonce；对不上说明漏了增量。
      if (book.nonce !== null && (value.begin_nonce !== book.nonce || nonce === null || nonce < book.nonce)) { this.resyncBook(id, '盘口增量不连续，重新订阅'); return; }
    }
    const sides = [value.bids, value.asks];
    if (!sides.some(Array.isArray) || sides.some(rows => rows !== undefined && !Array.isArray(rows))
      || (!snapshot && book.nonce === null && sides.every(rows => !Array.isArray(rows) || rows.length === 0))) {
      this.resyncBook(id, '盘口格式无效，重新订阅'); return;
    }
    // 超大的消息不截断着用（行不一定按最优排好，截掉的部分会让盘口悄悄出错）：作废并重订。
    if (sides.some(rows => Array.isArray(rows) && rows.length > BOOK_MESSAGE_LEVELS)) { this.resyncBook(id, '盘口消息过大，重新订阅'); return; }
    // 最优价随增量维护：新档更优就换上；删掉的正是最优档时这一侧重扫一遍（返回 true）。
    let invalidLevel = false;
    const apply = (levels: Map<number, number>, rows: unknown, outside: (price: number) => boolean, best: number | null, better: (price: number, best: number) => boolean): { best: number | null; rescan: boolean } => {
      let rescan = false;
      if (!Array.isArray(rows)) return { best, rescan };
      for (const raw of rows) {
        const row = object(raw), price = decimal(row?.price), size = decimal(row?.size);
        if (price === null || size === null || price <= 0 || size < 0) { invalidLevel = true; break; }
        if (outside(price)) continue;
        if (size <= 0) { if (levels.delete(price) && price === best) rescan = true; }
        else { levels.set(price, size); if (best === null || better(price, best)) best = price; }
      }
      return { best, rescan };
    };
    const extreme = (levels: ReadonlyMap<number, number>, better: (price: number, best: number) => boolean): number | null => {
      let best: number | null = null;
      for (const price of levels.keys()) if (best === null || better(price, best)) best = price;
      return best;
    };
    const higher = (price: number, best: number) => price > best, lower = (price: number, best: number) => price < best;
    const bids = apply(book.bids, value.bids, price => book.bidFloor !== null && price < book.bidFloor, book.bestBid, higher);
    const asks = apply(book.asks, value.asks, price => book.askCeil !== null && price > book.askCeil, book.bestAsk, lower);
    if (invalidLevel) { this.resyncBook(id, '盘口档位无效，重新订阅'); return; }
    book.bestBid = bids.rescan ? extreme(book.bids, higher) : bids.best;
    book.bestAsk = asks.rescan ? extreme(book.asks, lower) : asks.best;
    book.nonce = nonce;
    book.updatedAt = Number.isSafeInteger(value.last_updated_at) ? value.last_updated_at as number : null;
    if (book.bids.size > BOOK_KEEP_LEVELS + BOOK_TRIM_SLACK) book.bidFloor = trimBook(book.bids, true);
    if (book.asks.size > BOOK_KEEP_LEVELS + BOOK_TRIM_SLACK) book.askCeil = trimBook(book.asks, false);
    // 裁过的一侧被吃掉一半以上：价格走得远，边界外的档已经不知道，重新订阅拿完整快照。
    if (book.bidFloor !== null && book.bids.size < BOOK_KEEP_LEVELS / 2 || book.askCeil !== null && book.asks.size < BOOK_KEEP_LEVELS / 2) { this.resyncBook(id, '裁剪后的盘口变浅，重新订阅'); return; }
    if (book.bestBid !== null && book.bestAsk !== null && book.bestBid < book.bestAsk) {
      book.lastAt = now;
      book.lastMono = mono;
      this.marketHealth.received(now, this.topSegments.at(-1));
      book.error = null;
      if (book.cachedDepth) book.cachedDepth.current = false;
    } else {
      book.cachedDepth = null;
      book.error = book.bestBid === null || book.bestAsk === null ? '盘口为空' : '盘口倒挂，重新订阅';
    }
    this.syncBookTop(id, book, now);
    if (this.options.onDepth && (!this.options.wantsDepthPush || this.options.wantsDepthPush(id)) && book.synced && book.bestBid !== null && book.bestAsk !== null && book.bestBid < book.bestAsk) {
      const snap = this.depth(id);
      if (snap) {
        try { this.options.onDepth(id, snap); } catch { /* 订阅方自行防御 */ }
      }
    }
  }

  /** ticker 的一条：无效（缺价、倒挂、缺撮合时间）就丢掉已有的、回到只用盘口；撮合时间倒退的旧消息不收。 */
  private mergeTicker(id: number, value: Record<string, unknown> | null, updated: unknown, now: number): void {
    if (!this.depthIds.has(id) || !value) return;
    const bid = decimal(object(value.b)?.price), ask = decimal(object(value.a)?.price);
    const bidSz = positiveDecimal(object(value.b)?.size), askSz = positiveDecimal(object(value.a)?.size);
    const updatedAt = Number.isSafeInteger(value.last_updated_at) ? value.last_updated_at as number : Number.isSafeInteger(updated) ? updated as number : null;
    const seen = this.tickers.get(id);
    if (bid === null || ask === null || !(bid > 0 && bid < ask) || updatedAt === null) this.tickers.delete(id);
    // 已有那条还在有效期内才挡撮合时间倒退的：一条撮合时间异常偏大的 ticker 不会一直挡住后面正常的。
    else if (seen && updatedAt < seen.updatedAt && now - seen.at <= TICKER_AHEAD_MS) return;
    else {
      this.tickers.set(id, { bid, ask, bidSz, askSz, updatedAt, at: now });
      this.marketHealth.received(now, this.topSegments.at(-1));
    }
    const book = this.books.get(id);
    if (book) this.syncBookTop(id, book, now, true);
  }

  /**
   * ticker 过了有效期而盘口没有新消息来触发（如那一批净变化为空）：删掉它，一档改回盘口的。每条 market_stats 与每次定时检查都调。
   * 盘口重新取当前的（刚重订过的是新对象），且只在一档此刻仍取自盘口时才改：已退回 market_stats 的不拿盘口的旧价盖回去。
   */
  private expireTicker(id: number, now: number): void {
    const ticker = this.tickers.get(id);
    if (!ticker || now - ticker.at <= TICKER_AHEAD_MS) return;
    this.tickers.delete(id);
    const book = this.books.get(id);
    if (book?.synced && this.bookTops.has(id)) this.syncBookTop(id, book, now, true);
  }

  /** 此刻压过盘口的 ticker：撮合时间比盘口最近一条的晚，且本机收到不超过 TICKER_AHEAD_MS；没有就是 null。 */
  private aheadTicker(id: number, book: LighterBook, now: number): LighterTicker | null {
    const ticker = this.tickers.get(id);
    return ticker && book.updatedAt !== null && ticker.updatedAt > book.updatedAt && now - ticker.at <= TICKER_AHEAD_MS ? ticker : null;
  }

  /**
   * 把已同步盘口的最优买卖价记成这个市场的一档；倒挂、一侧为空或还没有进行中的区间时不用盘口的（退回 market_stats 的）。
   * ticker 的撮合时间比盘口最近一条的晚时，盘口这一批还没到，买卖价先取 ticker 的；盘口追上后取盘口的。
   */
  private syncBookTop(id: number, book: LighterBook, now: number, fromTicker = false): void {
    if (this.topSegments.at(-1)?.end !== null) return;
    if (!book.synced || book.bestBid === null || book.bestAsk === null || book.bestBid >= book.bestAsk || now - book.lastAt > TOP_MAX_AGE_MS) { this.releaseBookTop(id); return; }
    const ahead = this.aheadTicker(id, book, now);
    const bid = ahead ? ahead.bid : book.bestBid, ask = ahead ? ahead.ask : book.bestAsk, confirmedAt = ahead ? ahead.at : book.lastAt;
    const bidSz = ahead ? (ahead.bidSz ?? null) : (book.bids.get(bid) ?? null);
    const askSz = ahead ? (ahead.askSz ?? null) : (book.asks.get(ask) ?? null);
    this.liveTopSizes.set(id, { bid, ask, bidSz, askSz, at: confirmedAt });
    // 只有盘口自己的消息才算「盘口动了」：ticker 触发的不清核对记录。
    if (!fromTicker) this.statsChecked.delete(id);
    const fromBook = this.bookTops.has(id);
    this.bookTops.add(id);
    const previous = this.current.get(id);
    const segStart = this.topSegments.at(-1)?.start ?? -Infinity;
    const lastEvent = this.top.get(id)?.at(-1);
    if (fromBook && !ahead && !lastEvent?.afterTicker && lastEvent?.quote && lastEvent.at >= segStart && previous?.bid === bid && previous.ask === ask) {
      if (confirmedAt > (lastEvent.confirmations?.at(-1) ?? lastEvent.quote.at)) (lastEvent.confirmations ??= []).push(confirmedAt);
      return;
    }
    this.recordTop(id, { bid, ask, mark: previous?.mark ?? null, index: previous?.index ?? null, funding: previous?.funding ?? null }, now, confirmedAt);
  }
  /** 这个市场的一档不再取自盘口：买卖价退回 market_stats 最近报的；market_stats 没报过这个市场时就没有一档可用。 */
  private releaseBookTop(id: number): void {
    this.liveTopSizes.delete(id);
    if (!this.bookTops.delete(id)) return;
    const now = this.now(), previous = this.current.get(id), quoted = this.statsTop.get(id);
    if (!quoted || !(quoted.bid > 0 && quoted.ask >= quoted.bid) || now - quoted.at > TOP_MAX_AGE_MS) { this.recordTop(id, null, now); return; }
    if (!previous || this.topSegments.at(-1)?.end !== null) return;
    this.recordTop(id, { ...previous, bid: quoted.bid, ask: quoted.ask }, now, quoted.at);
  }
  /** 记录报价或来源切换；只有买卖价变化才通知推送判断。 */
  private recordTop(id: number, next: Omit<TopPoint, 'at'> | null, now: number, confirmedAt = now): void {
    const previous = this.current.get(id);
    if (next) this.current.set(id, next); else this.current.delete(id);
    const points = this.top.get(id) ?? [];
    if (!next || !(next.bid > 0 && next.ask >= next.bid)) {
      if (points.at(-1)?.quote) points.push({ at: now, quote: null });
      return;
    }
    const segStart = this.topSegments.at(-1)?.end === null ? this.topSegments.at(-1)!.start : Infinity;
    const prevEvent = points.at(-1);
    const expired = prevEvent?.afterTicker;
    const returnedToBook = previous && expired && expired.until < now && (expired.bid !== previous.bid || expired.ask !== previous.ask);
    const priorPrice = returnedToBook ? expired : previous;
    const book = this.bookTops.has(id) ? this.books.get(id) : undefined;
    const ticker = book && this.aheadTicker(id, book, now);
    const afterTicker = ticker && book?.bestBid != null && book.bestAsk != null
      ? { until: ticker.at + TICKER_AHEAD_MS, at: book.lastAt, bid: book.bestBid, ask: book.bestAsk } : undefined;
    points.push({ at: now, quote: { at: confirmedAt, ...next }, afterTicker });
    this.top.set(id, points);
    const freshInSegment = !prevEvent?.quote || prevEvent.at < segStart;
    const changed = !priorPrice || priorPrice.bid !== next.bid || priorPrice.ask !== next.ask;
    if (returnedToBook || changed || freshInSegment) {
      const changes = this.topChanges.get(id) ?? [];
      if (returnedToBook) changes.push(expired.until + 1);
      if ((changed || freshInSegment) && changes.at(-1) !== now) changes.push(now);
      this.topChanges.set(id, changes);
      this.options.onTop?.(id);
    }
  }

  private mergeTop(item: Record<string, unknown> | null, now: number, snapshot: boolean): void {
    if (!item || !Number.isSafeInteger(item.market_id)) return;
    const id = item.market_id as number;
    const field = (key: string) => key in item ? decimal(item[key]) : undefined;
    const seen = this.statsTop.get(id);
    const bid = field('best_bid_price'), ask = field('best_ask_price');
    const mark = positiveDecimal(item.mark_price), index = positiveDecimal(item.index_price), rate = field('current_funding_rate');
    // 显式携带 null/""/<=0 表示该侧价格已清空，绝不沿用旧买/卖一；仅缺省字段（undefined）沿用上次值。
    const bidVal = bid === undefined ? (seen?.bid ?? 0) : (bid !== null && bid > 0 ? bid : 0);
    const askVal = ask === undefined ? (seen?.ask ?? 0) : (ask !== null && ask > 0 ? ask : 0);
    const bidAt = bid === undefined ? (seen?.bidAt ?? -Infinity) : (bidVal > 0 ? now : -Infinity);
    const askAt = ask === undefined ? (seen?.askAt ?? -Infinity) : (askVal > 0 ? now : -Infinity);
    const quoted = { bid: bidVal, ask: askVal, bidAt, askAt, at: Math.min(bidAt, askAt) };
    this.statsTop.set(id, quoted);
    const validQuote = bid != null && ask != null ? bid > 0 && ask >= bid : (bid ?? ask ?? 0) > 0;
    if (validQuote || mark !== null || index !== null || rate != null) this.marketHealth.received(now, this.topSegments.at(-1));
    // market_stats 的买卖价与盘口不同、盘口却已这么久没有任何消息：盘口订阅没跟上（market_stats 最多晚约 10 秒），作废重订，先退回 market_stats。
    // 这个市场的每条 market_stats 都核对（只带标记价的也算：它不带买卖价时沿用上次报的），否则买卖价只变一次、之后只有标记价在动时，卡住的盘口会一直被当成新的。
    const book = this.books.get(id), checked = this.statsChecked.get(id);
    if (book?.synced && book.bestBid !== null && book.bestAsk !== null && book.bestBid < book.bestAsk) {
      const age = now - book.lastAt, matches = quoted.bid === book.bestBid && quoted.ask === book.bestAsk;
      if (matches) this.statsChecked.delete(id);
      if (age > DEPTH_MAX_GAP_MS) this.resyncBook(id, DEPTH_EXPIRED);
      else if (!matches && quoted.bid > 0 && quoted.ask > 0 && age > BOOK_TOP_SILENT_MS && !(checked?.bid === quoted.bid && checked.ask === quoted.ask)) {
        this.statsChecked.set(id, quoted);
        this.resyncBook(id, '盘口没有跟上一档的变化，重新订阅');
      } else if (age > TOP_MAX_AGE_MS) this.releaseBookTop(id);
    }
    this.expireTicker(id, now);
    const previous = this.current.get(id), fromBook = this.bookTops.has(id) && previous !== undefined;
    const next = {
      bid: fromBook ? previous.bid : quoted.bid, ask: fromBook ? previous.ask : quoted.ask,
      mark: mark ?? previous?.mark ?? null, index: index ?? previous?.index ?? null,
      funding: rate === undefined ? previous?.funding ?? null : rate === null ? null : rate / 100,
    };
    const changed = !previous || previous.bid !== next.bid || previous.ask !== next.ask || previous.mark !== next.mark || previous.index !== next.index || previous.funding !== next.funding;
    // A second side can confirm a top with an older timestamp. It only became usable when that side arrived.
    const caughtUp = seen && quoted.at > seen.at && quoted.at < now;
    const segStart = this.topSegments.at(-1)?.start ?? -Infinity;
    const lastEvent = this.top.get(id)?.at(-1);
    const needSegmentPoint = !lastEvent?.quote || lastEvent.at < segStart;
    if (changed || (!fromBook && (snapshot || caughtUp || (needSegmentPoint && quoted.at === now)))) {
      this.recordTop(id, next, now, fromBook ? this.aheadTicker(id, book!, now)?.at ?? book!.lastAt : quoted.at);
    } else if (!fromBook && quoted.at === now) {
      if (lastEvent?.quote && lastEvent.at >= segStart && now > (lastEvent.confirmations?.at(-1) ?? lastEvent.quote.at)) (lastEvent.confirmations ??= []).push(now);
    }
  }

  private drop(reason: string | null): void {
    const now = this.now();
    const socket = this.socket;
    this.socket = null;
    for (const timer of this.timers) clearInterval(timer);
    this.timers = [];
    if (this.state.connected || socket) {
      const last = this.topSegments.at(-1);
      if (last && last.end === null) last.end = this.state.lastMessageAt ?? now;
      this.current.clear();
      this.books.clear();
      this.bookTops.clear();
      this.statsTop.clear();
      this.statsChecked.clear();
      this.tickers.clear();
      this.liveTopSizes.clear();
    }
    this.state.connected = false;
    this.marketHealth.disconnect();
    this.lastPingMono = null;
    this.lastRefreshMono = null;
    this.lastMessageMono = null;
    this.connectedMono = null;
    this.connectingMono = null;
    this.lastWallAt = null;
    if (socket) { socket.onopen = socket.onmessage = socket.onclose = socket.onerror = null; try { socket.close(); } catch { /* 已关闭 */ } }
    if (reason) { this.state.lastError = reason; this.state.reconnects++; }
    if (!this.closed && reason !== null) this.schedule();
  }
  private fail(error: unknown): void {
    this.state.lastError = error instanceof Error ? error.message : String(error);
    this.schedule();
  }
  private schedule(): void {
    if (this.retry || this.closed) return;
    const delay = Math.min(60_000, 1_000 * 2 ** Math.min(this.attempt++, 6));
    this.retry = setTimeout(() => { this.retry = null; this.start(); }, delay);
    this.retry.unref?.();
  }
}

// ---- Entropy（Hyperliquid）WebSocket ----
/** Hyperliquid 的 bbo 只在最优价变化时推送；这么久没有变化的市场用一次 l2Book 查询（WebSocket post）确认当前一档。 */
export const ENTROPY_CONFIRM_MS = 50_000;
/** 每分钟最多发这么多次确认查询（l2Book 权重 2，IP 每分钟 1200 权重，留足余量给目录）。 */
const ENTROPY_CONFIRM_PER_MIN = 60;
const ENTROPY_PING_MS = 15_000;
/** 全连接静默达到该时长时提前发一次 ping：1 秒定时器最坏晚 1 秒触发，加往返仍低于 LIVE_SLACK_MS（5 秒），活连接由 pong 续期，假死连接按 5 秒 fail-closed。 */
export const ENTROPY_IDLE_PING_MS = 3_000;
/** Hyperliquid 空闲连接 60 秒断开；每 15 秒 ping 一次，45 秒没有任何消息就重连。 */
const ENTROPY_SILENCE_MS = 45_000;
/** l2Book 推送的一档与上一条相同时，至少隔这么久才再记一条（作为确认），免得每个区块都记。 */
const ENTROPY_BOOK_TOP_MS = 10_000;
/** 每个市场保留最近已见成交序号上限，用于断线重连后过滤首包重推的历史成交。 */
const MAX_SEEN_TIDS_PER_COIN = 1_024;
/** 建连宽限期、持续慢流重连阈值、恢复阈值与重连冷却（毫秒）。 */
export const HL_LAG_GRACE_MS = 5_000;
export const HL_LAG_HIGH_MS = 2_500;
export const HL_LAG_RECOVER_MS = 1_000;
export const HL_LAG_MIN_SAMPLES = 3;
export const HL_LAG_SUSTAIN_MS = 3_000;
export const HL_LAG_RECONNECT_COOLDOWN_MS = 30_000;
/** 本机相对 Hyperliquid 服务端时钟允许抵扣的正向快钟偏置物理上限（毫秒）；超出按时钟失步/真实积压 fail-closed。 */
export const HL_MAX_POSITIVE_CLOCK_BIAS_MS = 4_500;
const HL_RECENT_LAG_WINDOW_MS = 5_000;
const HL_CLOCK_VERIFY_MAX_RTT_MS = 500;
const HL_CLOCK_PAIR_WINDOW_MS = 15_000;
const HL_MIN_RAW_LAG_TTL_MS = 30 * 60_000;
const HL_LAG_SPIKE_GAP_MS = 25_000;
/** 市场状态（标记价、预言机价、资金费）的一条。 */
interface CtxPoint { at: number; mark: number | null; index: number | null; funding: number | null }
type Subscription = 'bbo' | 'activeAssetCtx' | 'l2Book' | 'trades';

/** 解析 Hyperliquid trades 频道消息体（数组），忽略缺失或非法字段的条目。 */
export function parseHyperliquidTrades(raw: unknown, receivedAt: number): MarketTrade[] {
  if (!Array.isArray(raw)) return [];
  const out: MarketTrade[] = [];
  for (const item of raw) {
    const row = object(item);
    if (!row || typeof row.coin !== 'string' || !row.coin) continue;
    const takerSide = row.side === 'B' ? 'buy' : row.side === 'A' ? 'sell' : null;
    if (!takerSide) continue;
    const price = positiveDecimal(row.px);
    const size = positiveDecimal(row.sz);
    const time = typeof row.time === 'number' && Number.isSafeInteger(row.time) && row.time > 0 ? row.time : null;
    if (price === null || size === null || time === null) continue;
    const tid = typeof row.tid === 'number' && Number.isSafeInteger(row.tid) ? row.tid : null;
    out.push({ coin: row.coin, takerSide, price, size, time, tid, receivedAt });
  }
  return out;
}
type PushedLevel = [price: number, size: number | null];
export interface BookConfirmation { id: number; coin: string; at: number; bid?: PushedLevel; ask?: PushedLevel }
interface CalibratedSourceTime { src: number; rawLag: number; deliveryLagMs: number }

export function readHyperliquidBbo(raw: unknown) {
  if (!Array.isArray(raw)) return null;
  const bid = object(raw[0]), ask = object(raw[1]);
  const bidPx = positiveDecimal(bid?.px), askPx = positiveDecimal(ask?.px);
  if ((raw[0] != null && bidPx === null) || (raw[1] != null && askPx === null) || (bidPx !== null && askPx !== null && bidPx > askPx)) return null;
  return { bid: bidPx, ask: askPx, bidSz: positiveDecimal(bid?.sz), askSz: positiveDecimal(ask?.sz) };
}

/** 请求期间先后推来的单边可以合成新一档；此时两侧没有共同的交易所时刻。 */
export function updateConfirmationSides(request: BookConfirmation, bid: number | null, ask: number | null, bidSz: number | null, askSz: number | null) {
  if (bid !== null) request.bid = [bid, bidSz];
  if (ask !== null) request.ask = [ask, askSz];
  return request.bid && request.ask && request.bid[0] < request.ask[0] ? { bid: request.bid, ask: request.ask } : null;
}

/** 应答按请求归属核对盘口，只采用请求期间尚未由推送更新的侧。 */
export function confirmedBookTop(request: BookConfirmation, book: Record<string, unknown> | null) {
  if (!book || (Object.hasOwn(book, 'coin') && book.coin !== request.coin)) return null;
  try {
    const { bids, asks } = parseL2Levels(book);
    if (!bids[0] || !asks[0] || bids[0][0] >= asks[0][0]) return null;
    const bid = request.bid ?? bids[0], ask = request.ask ?? asks[0];
    return bid[0] < ask[0] ? { bid, ask, time: request.bid || request.ask ? undefined : book.time } : null;
  } catch { return null; }
}

function controlSubscriptionKey(method: string, sub: unknown): string {
  const obj = object(sub);
  if (!obj) return `${method}:`;
  return `${method}:${typeof obj.type === 'string' ? obj.type : ''}:${typeof obj.coin === 'string' ? obj.coin : ''}:${typeof obj.user === 'string' ? obj.user : ''}`;
}

/**
 * Hyperliquid 公共行情共享物理连接（docs/dexspread.md 第 76 节）：
 * 将同一网关下的 `entropy`（`io:*`）与 `xyz`（`xyz:*`）多路复用到单条 WebSocket，保证同一区块更新按序同帧到达、消除跨连接 TCP/WS 排队偏斜；
 * 统一维护 `post` 请求 ID 映射、60 次/分限频、心跳 RTT 时钟偏置校准与持续高延迟慢流主动重连。
 */
export class HyperliquidHub {
  readonly url: string;
  private socket: SocketLike | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private attempt = 0;
  private connected = false;
  private connectingAt: number | null = null;
  private connectingMono: number | null = null;
  private connectedMono: number | null = null;
  private lastMessageAt: number | null = null;
  private lastMessageMono: number | null = null;
  private lastPingMono: number | null = null;
  private pendingPingMono: number | null = null;
  private pendingSubscribes: { key: string; monoAt: number }[] = [];
  private lastPong: { monoAt: number; rtt: number } | null = null;
  private verifiedLowRtt: { monoAt: number; rtt: number } | null = null;
  private verifiedPositiveBiasMs: number | null = null;
  private minSegmentRawLagMs: number | null = null;
  private historicalMinRawLag: { value: number; monoAt: number } | null = null;
  private latestRawLag: { monoAt: number; rawLag: number } | null = null;
  private recentDeliveryLags: { monoAt: number; lag: number; rawLag: number }[] = [];
  private highLagSinceMono: number | null = null;
  private lastHighLagMono: number | null = null;
  private highLagSamples = 0;
  private pendingHighLagMs: number | null = null;
  private lastLagReconnectMono = -Infinity;
  private readonly seenBboCoins = new Set<string>();
  private readonly bboSubMono = new Map<string, number>();
  private wirePostId = 0;
  private readonly wirePosts = new Map<number, { stream: HyperliquidStream; localId: number }>();
  private confirmsMono: number[] = [];
  private readonly streams = new Set<HyperliquidStream>();
  private readonly options: { url?: string; connect: Connect; now?: () => number; monoNow?: () => number; log?: (line: string) => void };

  constructor(options: { url?: string; connect: Connect; now?: () => number; monoNow?: () => number; log?: (line: string) => void }) {
    this.options = options;
    this.url = options.url ?? ENTROPY_ENDPOINTS.stream;
  }

  private now(): number { return (this.options.now ?? Date.now)(); }
  private mono(): number {
    if (this.options.monoNow) return this.options.monoNow();
    if (this.options.now && this.options.now !== Date.now) return this.options.now();
    return performance.now();
  }
  hasActiveTransport(): boolean { return this.socket !== null || this.retry !== null; }
  isConnected(): boolean { return this.connected; }
  resetCoinBboWarm(coin: string): void { this.seenBboCoins.delete(coin); }

  private resetLagState(): void {
    this.pendingPingMono = null;
    this.pendingSubscribes = [];
    this.lastPong = null;
    this.verifiedLowRtt = null;
    this.verifiedPositiveBiasMs = null;
    this.minSegmentRawLagMs = null;
    this.latestRawLag = null;
    this.recentDeliveryLags = [];
    this.highLagSinceMono = null;
    this.lastHighLagMono = null;
    this.highLagSamples = 0;
    this.pendingHighLagMs = null;
    this.seenBboCoins.clear();
    this.bboSubMono.clear();
  }

  attach(stream: HyperliquidStream): void {
    if (!this.streams.has(stream)) {
      this.streams.add(stream);
      const now = this.now();
      if (this.connected && this.socket) {
        stream._onHubAlreadyConnected(now);
        return;
      }
      if (this.socket) {
        stream._onHubConnecting(this.connectingAt ?? now);
        return;
      }
    }
    this.ensureSocket();
  }

  ensureSocket(): void {
    if (this.socket || !this.streams.size) return;
    if (this.retry) {
      clearTimeout(this.retry);
      this.retry = null;
    }
    this.openSocket();
  }

  detach(stream: HyperliquidStream): void {
    if (!this.streams.has(stream)) return;
    for (const [wireId, entry] of this.wirePosts) {
      if (entry.stream === stream) this.wirePosts.delete(wireId);
    }
    if (this.streams.size > 1) {
      if (this.connected && this.socket?.readyState === 1) {
        for (const sub of stream._activeSubscriptions()) {
          this.sendRaw({ method: 'unsubscribe', subscription: sub });
        }
      }
      this.streams.delete(stream);
      stream._onHubDrop(null, this.now());
      return;
    }
    this.streams.delete(stream);
    const now = this.now();
    stream._onHubDrop(null, now);
    this.teardownTransport();
  }

  close(): void {
    const now = this.now();
    for (const stream of [...this.streams]) {
      this.streams.delete(stream);
      stream._onHubDrop(null, now);
    }
    this.teardownTransport();
  }

  sendRaw(message: unknown): void {
    if (this.socket?.readyState === 1) {
      const m = object(message);
      if (m?.method === 'subscribe' || m?.method === 'unsubscribe') {
        const mono = this.mono();
        while (this.pendingSubscribes.length > 0 && mono - this.pendingSubscribes[0]!.monoAt > TOP_MAX_AGE_MS) {
          this.pendingSubscribes.shift();
        }
        if (this.pendingSubscribes.length >= 256) this.pendingSubscribes.shift();
        this.pendingSubscribes.push({ key: controlSubscriptionKey(m.method, m.subscription), monoAt: mono });
        const sub = object(m.subscription);
        if (sub?.type === 'bbo' && typeof sub.coin === 'string') {
          this.seenBboCoins.delete(sub.coin);
          if (m.method === 'subscribe') this.bboSubMono.set(sub.coin, mono);
          else this.bboSubMono.delete(sub.coin);
        }
      }
      try {
        this.socket.send(JSON.stringify(message));
      } catch (error) {
        this.dropAll(`发送异常：${errorText(error)}`);
      }
    }
  }

  canSendConfirm(_now?: number): boolean {
    const mono = this.mono();
    this.confirmsMono = this.confirmsMono.filter(at => mono >= at && mono - at < 60_000);
    return this.confirmsMono.length < ENTROPY_CONFIRM_PER_MIN;
  }

  sendPost(stream: HyperliquidStream, localId: number, coin: string, _now?: number): void {
    const wireId = ++this.wirePostId;
    this.wirePosts.set(wireId, { stream, localId });
    this.confirmsMono.push(this.mono());
    this.sendRaw({ method: 'post', id: wireId, request: { type: 'info', payload: { type: 'l2Book', coin } } });
  }

  cancelPost(stream: HyperliquidStream, localId: number): void {
    for (const [wireId, entry] of this.wirePosts) {
      if (entry.stream === stream && entry.localId === localId) {
        this.wirePosts.delete(wireId);
        break;
      }
    }
  }

  private clockBiasMs(mono = this.mono()): number {
    if (this.minSegmentRawLagMs !== null && this.minSegmentRawLagMs < 0) {
      return Math.max(-HL_MAX_POSITIVE_CLOCK_BIAS_MS, this.minSegmentRawLagMs);
    }
    if (this.verifiedPositiveBiasMs !== null && this.minSegmentRawLagMs !== null) {
      let cap = Math.min(HL_MAX_POSITIVE_CLOCK_BIAS_MS, Math.max(0, this.minSegmentRawLagMs), this.verifiedPositiveBiasMs);
      if (this.historicalMinRawLag !== null && mono >= this.historicalMinRawLag.monoAt && mono - this.historicalMinRawLag.monoAt <= HL_MIN_RAW_LAG_TTL_MS) {
        const driftAllowance = Math.round(Math.max(0, mono - this.historicalMinRawLag.monoAt) * 0.0001);
        cap = Math.min(cap, Math.max(0, this.historicalMinRawLag.value + driftAllowance));
      }
      return cap;
    }
    return 0;
  }

  noteControlRtt(_now: number, rtt: number, isPong = false, mono = this.mono()): void {
    if (!Number.isFinite(rtt) || rtt < 0 || rtt > ENTROPY_SILENCE_MS) return;
    if (isPong) {
      this.lastPong = { monoAt: mono, rtt };
      this.observeLagSample(mono, rtt);
    }
    if (rtt <= HL_CLOCK_VERIFY_MAX_RTT_MS) {
      this.verifiedLowRtt = { monoAt: mono, rtt };
      if (this.latestRawLag && Math.abs(mono - this.latestRawLag.monoAt) <= HL_CLOCK_PAIR_WINDOW_MS && this.latestRawLag.rawLag > rtt) {
        const prevBias = this.clockBiasMs(mono);
        const candidate = Math.min(HL_MAX_POSITIVE_CLOCK_BIAS_MS, Math.max(0, this.latestRawLag.rawLag - rtt));
        this.verifiedPositiveBiasMs = this.verifiedPositiveBiasMs === null ? candidate : Math.min(this.verifiedPositiveBiasMs, candidate);
        const nextBias = this.clockBiasMs(mono);
        if (nextBias > prevBias) {
          for (const sample of this.recentDeliveryLags) {
            sample.lag = Math.max(0, sample.rawLag - nextBias);
          }
          if (Math.max(0, this.latestRawLag.rawLag - nextBias) < HL_LAG_RECOVER_MS && (!isPong || rtt < HL_LAG_RECOVER_MS)) {
            this.highLagSinceMono = null;
            this.lastHighLagMono = null;
            this.highLagSamples = 0;
            this.pendingHighLagMs = null;
          }
        }
      }
    }
  }

  private observeLagSample(mono: number, lagMs: number): void {
    if (!Number.isFinite(lagMs)) return;
    if (lagMs >= HL_LAG_HIGH_MS) {
      if (this.lastHighLagMono !== null && (mono < this.lastHighLagMono || mono - this.lastHighLagMono > HL_LAG_SPIKE_GAP_MS)) {
        this.highLagSinceMono = mono;
        this.highLagSamples = 1;
      } else {
        this.highLagSinceMono ??= mono;
        this.highLagSamples++;
      }
      this.lastHighLagMono = mono;
      this.pendingHighLagMs = lagMs;
    } else if (lagMs < HL_LAG_RECOVER_MS || (this.lastHighLagMono !== null && mono - this.lastHighLagMono > HL_RECENT_LAG_WINDOW_MS)) {
      this.highLagSinceMono = null;
      this.lastHighLagMono = null;
      this.highLagSamples = 0;
      this.pendingHighLagMs = null;
    }
  }

  private maybeReconnectOnHighLag(mono: number): boolean {
    if (!this.connected || this.connectedMono === null || this.highLagSinceMono === null) return false;
    if (mono - this.connectedMono < HL_LAG_GRACE_MS) return false;
    if (mono - this.lastLagReconnectMono < HL_LAG_RECONNECT_COOLDOWN_MS) return false;
    if (this.highLagSamples < HL_LAG_MIN_SAMPLES || mono - this.highLagSinceMono < HL_LAG_SUSTAIN_MS) return false;
    const lagMs = Math.round(this.pendingHighLagMs ?? HL_LAG_HIGH_MS);
    this.lastLagReconnectMono = mono;
    this.options.log?.(`varlighter: Hyperliquid 共享行情流延迟持续过高（${lagMs} ms），主动重连`);
    this.dropAll('行情推送延迟过高，主动重连');
    return true;
  }

  noteSourceTime(now: number, time: unknown, allowPositiveCalibration = false, recordForLagGate = true, mono = this.mono()): CalibratedSourceTime | null {
    if (typeof time !== 'number' || !Number.isSafeInteger(time) || time <= 0) return null;
    const rawLag = now - time;
    if (Math.abs(rawLag) > 600_000) return null;
    if (!recordForLagGate) {
      // 建连后每币种首条缓存 bbo 仅计算交付延迟，不写入共享门禁样本、不触发慢流重连（§77.1）。
      const deliveryLagMs = Math.max(0, rawLag - this.clockBiasMs(mono));
      return { src: time, rawLag, deliveryLagMs };
    }
    this.minSegmentRawLagMs = this.minSegmentRawLagMs === null ? rawLag : Math.min(this.minSegmentRawLagMs, rawLag);
    if (
      this.historicalMinRawLag === null
      || mono < this.historicalMinRawLag.monoAt
      || mono - this.historicalMinRawLag.monoAt > HL_MIN_RAW_LAG_TTL_MS
      || rawLag <= this.historicalMinRawLag.value
    ) {
      this.historicalMinRawLag = { value: rawLag, monoAt: mono };
    }
    if (allowPositiveCalibration) {
      this.latestRawLag = { monoAt: mono, rawLag };
      if (rawLag > 0 && this.verifiedLowRtt && Math.abs(mono - this.verifiedLowRtt.monoAt) <= HL_CLOCK_PAIR_WINDOW_MS && rawLag > this.verifiedLowRtt.rtt) {
        const candidate = Math.min(HL_MAX_POSITIVE_CLOCK_BIAS_MS, Math.max(0, rawLag - this.verifiedLowRtt.rtt));
        this.verifiedPositiveBiasMs = this.verifiedPositiveBiasMs === null ? candidate : Math.min(this.verifiedPositiveBiasMs, candidate);
      }
    }
    const deliveryLagMs = Math.max(0, rawLag - this.clockBiasMs(mono));
    this.recentDeliveryLags.push({ monoAt: mono, lag: deliveryLagMs, rawLag });
    const cutoff = mono - HL_RECENT_LAG_WINDOW_MS;
    while (this.recentDeliveryLags.length > 8 || (this.recentDeliveryLags.length > 0 && this.recentDeliveryLags[0]!.monoAt < cutoff)) {
      this.recentDeliveryLags.shift();
    }
    this.observeLagSample(mono, deliveryLagMs);
    return { src: time, rawLag, deliveryLagMs };
  }

  recentSourceLagMs(_now?: number): number | null {
    if (!this.connected) return null;
    const mono = this.mono();
    const cutoff = mono - HL_RECENT_LAG_WINDOW_MS;
    while (this.recentDeliveryLags.length > 0 && (this.recentDeliveryLags[0]!.monoAt < cutoff || this.recentDeliveryLags[0]!.monoAt > mono)) {
      this.recentDeliveryLags.shift();
    }
    const latestMarketLag = this.recentDeliveryLags.at(-1)?.lag ?? null;
    const pongLag = this.lastPong && this.lastPong.monoAt >= cutoff && this.lastPong.monoAt <= mono ? this.lastPong.rtt : null;
    if (latestMarketLag !== null && pongLag !== null) return Math.max(latestMarketLag, pongLag);
    return latestMarketLag ?? pongLag;
  }

  tickTransport(_now?: number): boolean {
    const mono = this.mono();
    if (this.connected && this.lastMessageMono !== null) {
      if (mono < this.lastMessageMono) this.lastMessageMono = mono;
      else if (mono - this.lastMessageMono > ENTROPY_SILENCE_MS) {
        this.dropAll('长时间没有消息');
        return false;
      }
    }
    if (!this.connected && this.socket && this.connectingMono !== null) {
      if (mono < this.connectingMono) this.connectingMono = mono;
      else if (mono - this.connectingMono > CONNECT_TIMEOUT_MS) {
        this.dropAll('连接超时');
        return false;
      }
    }
    if (!this.connected) return false;
    if (this.maybeReconnectOnHighLag(mono)) return false;
    if (this.lastPingMono !== null && mono < this.lastPingMono) this.lastPingMono = mono;
    const idlePing = this.lastMessageMono !== null
      && mono - this.lastMessageMono >= ENTROPY_IDLE_PING_MS
      && (this.lastPingMono === null || mono - this.lastPingMono >= ENTROPY_IDLE_PING_MS);
    const clockVerifyPing = this.pendingPingMono === null
      && this.verifiedPositiveBiasMs === null
      && this.minSegmentRawLagMs !== null
      && this.minSegmentRawLagMs > MAX_L2_SRC_LAG_MS
      && (this.lastPingMono === null || mono - this.lastPingMono >= ENTROPY_IDLE_PING_MS);
    if (this.lastPingMono === null || mono - this.lastPingMono >= ENTROPY_PING_MS || idlePing || clockVerifyPing) {
      this.lastPingMono = mono;
      this.pendingPingMono = mono;
      this.sendRaw({ method: 'ping' });
    }
    return true;
  }

  private tickAll(): void {
    const now = this.now();
    if (!this.tickTransport(now)) return;
    for (const stream of this.streams) stream._tickStream(now);
  }

  private openSocket(): void {
    if (this.socket || !this.streams.size) return;
    let socket: SocketLike;
    try {
      socket = this.options.connect(this.url);
    } catch (error) {
      for (const stream of this.streams) stream._onHubFail(error);
      this.schedule();
      return;
    }
    const now = this.now(), mono = this.mono();
    this.socket = socket;
    this.connectingAt = now;
    this.connectingMono = mono;
    this.connected = false;
    this.connectedMono = null;
    this.lastPingMono = null;
    this.resetLagState();
    for (const stream of this.streams) stream._onHubConnecting(now);
    socket.onopen = () => {
      if (this.socket !== socket) return;
      const t = this.now(), m = this.mono();
      this.connected = true;
      this.connectedMono = m;
      this.lastMessageAt = t;
      this.lastMessageMono = m;
      this.resetLagState();
      for (const stream of this.streams) stream._onHubOpen(t);
    };
    socket.onmessage = event => {
      if (this.socket !== socket) return;
      this.receive(event.data);
    };
    socket.onerror = event => {
      if (this.socket !== socket) return;
      const msg = (object(event)?.message as string | undefined) ?? 'WebSocket 错误';
      for (const stream of this.streams) stream._onHubError(msg);
    };
    socket.onclose = () => {
      if (this.socket === socket) this.dropAll('连接关闭');
    };
    if (!this.timer) {
      this.timer = setInterval(() => this.tickAll(), 1_000);
      this.timer.unref?.();
    }
  }

  private markHubAlive(now: number, mono: number, byteLen: number, byteReceivers?: readonly HyperliquidStream[]): void {
    this.lastMessageAt = now;
    this.lastMessageMono = mono;
    this.attempt = 0;
    if (byteReceivers && byteReceivers.length > 0) {
      // 共享 Hub 下按归属流记入站字节，避免 io/xyz 双计同一物理帧字节数；未归属流仅更新存活与连接段。
      const primary = byteReceivers[0]!;
      for (const stream of this.streams) {
        stream._onHubFrameMeta(now, stream === primary ? byteLen : 0);
      }
      return;
    }
    let first = true;
    for (const stream of this.streams) {
      stream._onHubFrameMeta(now, first ? byteLen : 0);
      first = false;
    }
  }

  private receive(data: unknown): void {
    if (typeof data !== 'string') return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch (error) {
      const errText = errorText(error);
      for (const stream of this.streams) stream._onHubError(errText);
      return;
    }
    const message = object(parsed);
    if (!message) return;
    const channel = message.channel, payload = object(message.data);
    // 畸形帧与 error 帧绝不刷新 lastMessageAt、不开 Segment、不清零重连退避 attempt（L228）。
    if (channel === 'error') {
      const errText = String(message.data).slice(0, 200);
      for (const stream of this.streams) stream._onHubError(errText);
      return;
    }
    const now = this.now(), mono = this.mono();
    if (channel === 'pong') {
      this.markHubAlive(now, mono, data.length);
      if (this.pendingPingMono !== null) {
        const rtt = mono - this.pendingPingMono;
        this.pendingPingMono = null;
        this.noteControlRtt(now, rtt, true, mono);
      }
      this.maybeReconnectOnHighLag(mono);
      return;
    }
    if (channel === 'subscriptionResponse') {
      this.markHubAlive(now, mono, data.length);
      while (this.pendingSubscribes.length > 0 && mono - this.pendingSubscribes[0]!.monoAt > TOP_MAX_AGE_MS) {
        this.pendingSubscribes.shift();
      }
      let matched: { key: string; monoAt: number } | undefined;
      if (payload?.subscription !== undefined) {
        const key = controlSubscriptionKey(typeof payload.method === 'string' ? payload.method : 'subscribe', payload.subscription);
        const idx = this.pendingSubscribes.findIndex(item => item.key === key);
        if (idx >= 0) [matched] = this.pendingSubscribes.splice(idx, 1);
      } else {
        matched = this.pendingSubscribes.shift();
      }
      if (matched) this.noteControlRtt(now, mono - matched.monoAt, false, mono);
      return;
    }
    if (channel === 'post' && payload) {
      const wireId = typeof payload.id === 'number' ? payload.id : undefined;
      const entry = wireId !== undefined ? this.wirePosts.get(wireId) : undefined;
      this.markHubAlive(now, mono, data.length, entry ? [entry.stream] : undefined);
      if (!entry) return;
      this.wirePosts.delete(wireId!);
      try {
        entry.stream._onHubPost(now, entry.localId, payload, mono);
      } catch (error) {
        entry.stream._onHubError(errorText(error));
      }
      this.maybeReconnectOnHighLag(mono);
      return;
    }
    if (channel === 'trades' && Array.isArray(message.data)) {
      this.markHubAlive(now, mono, data.length);
      const parsedTrades = parseHyperliquidTrades(message.data, now);
      if (!parsedTrades.length) return;
      for (const stream of this.streams) {
        try {
          stream._onHubTrades(parsedTrades);
        } catch (error) {
          stream._onHubError(errorText(error));
        }
      }
      return;
    }
    if ((channel === 'bbo' || channel === 'activeAssetCtx' || channel === 'l2Book') && payload) {
      const coin = typeof payload.coin === 'string' ? payload.coin : '';
      if (!coin) return;
      // 先过滤币种归属再采样延迟；未归属币种残帧与每连接段每币种首条缓存 bbo 绝不污染共享门禁（§77.1）。
      const owners: HyperliquidStream[] = [];
      for (const stream of this.streams) {
        if (stream._ownsCoin(coin)) owners.push(stream);
      }
      if (!owners.length) return;
      this.markHubAlive(now, mono, data.length, owners);
      let isInitialCachedBbo = false;
      if (channel === 'bbo') {
        if (!this.seenBboCoins.has(coin)) {
          this.seenBboCoins.add(coin);
          const subMono = this.bboSubMono.get(coin) ?? this.connectedMono;
          // 仅跳过订阅后首 5s 内到达的交易所缓存初帧 bbo；长连超过 5s 后到来的慢帧属真实高延迟，须纳入慢流门禁。
          isInitialCachedBbo = subMono !== null && mono >= subMono && mono - subMono <= 5_000;
        }
      }
      const calibrated = (channel === 'bbo' || channel === 'l2Book')
        ? this.noteSourceTime(now, payload.time, channel === 'l2Book', !isInitialCachedBbo, mono)
        : null;
      for (const stream of owners) {
        try {
          stream._onHubMarket(channel, coin, payload, now, calibrated, mono);
        } catch (error) {
          stream._onHubError(errorText(error));
        }
      }
      if (!isInitialCachedBbo) this.maybeReconnectOnHighLag(mono);
    }
  }

  private teardownTransport(): void {
    const socket = this.socket;
    this.socket = null;
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    if (this.retry) { clearTimeout(this.retry); this.retry = null; }
    this.connected = false;
    this.connectingAt = null;
    this.connectingMono = null;
    this.connectedMono = null;
    this.lastMessageMono = null;
    this.lastPingMono = null;
    this.wirePosts.clear();
    this.resetLagState();
    if (socket) {
      socket.onopen = socket.onmessage = socket.onclose = socket.onerror = null;
      try { socket.close(); } catch { /* 已关闭 */ }
    }
  }

  private dropAll(reason: string | null): void {
    const now = this.now();
    const hadSocketOrConn = this.connected || this.socket !== null;
    this.teardownTransport();
    for (const stream of this.streams) {
      stream._onHubDrop(reason, now, hadSocketOrConn);
    }
    if (reason !== null && this.streams.size > 0) this.schedule();
  }

  private schedule(): void {
    if (this.retry || !this.streams.size) return;
    const delay = Math.min(60_000, 1_000 * 2 ** Math.min(this.attempt++, 6));
    this.retry = setTimeout(() => { this.retry = null; this.openSocket(); }, delay);
    this.retry.unref?.();
  }
}

/**
 * Entropy / XYZ 的只读行情流：配对用到的每个市场订阅 bbo（最优买卖价）与 activeAssetCtx（标记价、预言机价、每小时资金费），
 * 已启用或有持仓的配对的腿另订阅 l2Book（每次推送都是完整的 20 档）。支持多场所复用同一个 `HyperliquidHub` 单物理连接。
 */
export class HyperliquidStream implements LiveStream {
  private readonly hub: HyperliquidHub;
  private attached = false;
  private closed = false;
  /** 支持显式撤销事件（quote: null）：全量 l2Book 空侧/倒挂或非确认空侧 bbo 立即撤销旧一档（L100）。 */
  private readonly top = new Map<number, { at: number; quote: TopPoint | null }[]>();
  private readonly topChanges = new Map<number, number[]>();
  private readonly ctx = new Map<number, CtxPoint[]>();
  private readonly liveTopSizes = new Map<number, LiveTopSize>();
  /** 每个市场最近一个一档点的接收时刻、推送自带区块时间与扣除时钟偏置后的到达延迟（第 63、76 节）。 */
  private readonly topSources = new Map<number, { at: number; src: number; deliveryLagMs: number }>();
  private readonly lagSamples: number[] = [];
  private cachedMedianLag: number | null = null;
  private medianLagDirty = false;
  private readonly segments: Segment[] = [];
  private lastWallAt: number | null = null;
  private confirmCursor = 0;
  private readonly marketHealth = new MarketDataHealth();
  private state: Omit<StreamStatus, 'markets'> = { connected: false, connectedAt: null, lastMessageAt: null, reconnects: 0, lastError: null, bytes: 0, bytesSince: null };
  /** 订阅的市场：编号 → 完整代码（io:AAPL / xyz:AAPL）。 */
  private coins = new Map<number, string>();
  private readonly byCoin = new Map<string, number>();
  /** 深度订阅按币种跟踪；目录编号重排时不把一个市场的深度读到另一个市场。 */
  private depthCoins = new Map<number, string>();
  private readonly depthCoinSet = new Set<string>();
  /** 公开逐笔成交订阅（仅按需为预测挂单等启用市场开启）。 */
  private tradeCoins = new Map<number, string>();
  private readonly tradeIdByCoin = new Map<string, number>();
  /** 每个币种最近已见成交 tid（断线重连保留以过滤重推快照，仅退订时清理）。 */
  private readonly seenTids = new Map<string, Set<number>>();
  private readonly books = new Map<string, { snapshot: DepthSnapshot | null; snapshotMono: number | null; error: string | null; askedAt: number; askedMono: number }>();
  /** 已发出的订阅：`类型|代码` -> 当时下发的订阅对象（退订时原样带回 fast 等可选字段）。 */
  private readonly subscribed = new Map<string, { type: Subscription; coin: string; fast?: boolean }>();
  private fastDepth = false;
  /** 每个市场最近的确认请求，同时用于限频和识别请求期间独立到达的买卖档。 */
  private readonly confirmations = new Map<string, BookConfirmation & { monoAt: number }>();
  private postId = 0;
  private readonly posts = new Map<number, BookConfirmation & { monoAt: number }>();
  private historyMs = HISTORY_MS;
  private readonly options: { url?: string; venue?: ExtendedHyperliquidVenue; hub?: HyperliquidHub; connect: Connect; now?: () => number; monoNow?: () => number; log?: (line: string) => void; onTop?: TopListener; onDepth?: DepthListener; onTrades?: TradeListener; fastDepth?: boolean };
  constructor(options: { url?: string; venue?: ExtendedHyperliquidVenue; hub?: HyperliquidHub; connect: Connect; now?: () => number; monoNow?: () => number; log?: (line: string) => void; onTop?: TopListener; onDepth?: DepthListener; onTrades?: TradeListener; fastDepth?: boolean }) {
    this.options = options;
    this.fastDepth = Boolean(options.fastDepth);
    const wantedUrl = options.url ?? HYPERLIQUID_ENDPOINTS[options.venue ?? 'entropy'].stream;
    this.hub = options.hub && options.hub.url === wantedUrl
      ? options.hub
      : new HyperliquidHub({ url: options.url, connect: options.connect, now: options.now, monoNow: options.monoNow, log: options.log });
  }
  setHistoryMs(ms: number): void {
    if (Number.isFinite(ms)) this.historyMs = Math.max(60_000, Math.min(HISTORY_MS, Math.trunc(ms)));
  }
  private now(): number { return (this.options.now ?? Date.now)(); }
  private mono(): number {
    if (this.options.monoNow) return this.options.monoNow();
    if (this.options.now && this.options.now !== Date.now) return this.options.now();
    return performance.now();
  }
  get venueName(): string { return EXTENDED_VENUE_NAMES[this.options.venue ?? 'entropy']; }
  get running(): boolean { return !this.closed && this.attached && this.hub.hasActiveTransport(); }
  get marketCount(): number { return this.coins.size; }

  /** 更新要订阅一档与市场状态的市场；新加的立即订阅，去掉的退订。去掉或换了币种的编号立即清空一档与市场状态的历史。 */
  setMarkets(markets: ReadonlyMap<number, string>): void {
    // Entropy 的市场编号是目录里的序号：目录变动后同一编号可能换了币种，旧币种的价格不能算到新币种上。
    for (const [id, coin] of this.coins) if (markets.get(id) !== coin) { this.top.delete(id); this.topChanges.delete(id); this.ctx.delete(id); this.liveTopSizes.delete(id); this.topSources.delete(id); }
    this.coins = new Map(markets);
    this.byCoin.clear();
    for (const [id, coin] of markets) this.byCoin.set(coin, id);
    for (const [coin, request] of this.confirmations) if (!this.byCoin.has(coin)) {
      this.posts.delete(request.id);
      this.hub.cancelPost(this, request.id);
      this.confirmations.delete(coin);
    }
    this.syncSubscriptions();
  }
  setDepthMarkets(markets: ReadonlyMap<number, string>): void {
    this.depthCoins = new Map(markets);
    this.depthCoinSet.clear();
    for (const coin of markets.values()) this.depthCoinSet.add(coin);
    this.syncSubscriptions();
  }
  setTradeMarkets(markets: ReadonlyMap<number, string>): void {
    this.tradeCoins = new Map(markets);
    this.tradeIdByCoin.clear();
    for (const [id, coin] of markets) this.tradeIdByCoin.set(coin, id);
    for (const coin of [...this.seenTids.keys()]) {
      if (!this.tradeIdByCoin.has(coin)) this.seenTids.delete(coin);
    }
    this.syncSubscriptions();
  }
  /** 切换 l2Book 订阅是否开启 fast: true（切换时平滑退订旧订阅并重订）。 */
  setFastDepth(enabled: boolean): void {
    if (this.fastDepth === enabled) return;
    this.fastDepth = enabled;
    this.syncSubscriptions();
  }
  /** 构造 Hyperliquid WS 订阅载荷；l2Book 在启用 fastDepth 时附带 fast: true。 */
  private subscriptionOf(type: Subscription, coin: string): { type: Subscription; coin: string; fast?: boolean } {
    return type === 'l2Book' && this.fastDepth ? { type, coin, fast: true } : { type, coin };
  }
  /** 按当前市场补发订阅、退掉不再需要的或 fast 开关变化的（只在已连上时；连上时整体重发）。 */
  private syncSubscriptions(): void {
    if (!this.state.connected) return;
    const wanted: [Subscription, string][] = [];
    for (const coin of this.byCoin.keys()) wanted.push(['bbo', coin], ['activeAssetCtx', coin]);
    for (const coin of this.depthCoins.values()) wanted.push(['l2Book', coin]);
    for (const coin of this.tradeCoins.values()) wanted.push(['trades', coin]);
    const keys = new Set(wanted.map(([type, coin]) => `${type}|${coin}`));
    for (const [key, sub] of [...this.subscribed]) {
      const wantFast = sub.type === 'l2Book' && this.fastDepth;
      if (!keys.has(key) || Boolean(sub.fast) !== wantFast) {
        this.send({ method: 'unsubscribe', subscription: sub });
        this.subscribed.delete(key);
        if (sub.type === 'l2Book') this.books.delete(sub.coin);
        if (sub.type === 'trades') this.seenTids.delete(sub.coin);
      }
    }
    for (const [type, coin] of wanted) {
      const key = `${type}|${coin}`;
      if (this.subscribed.has(key)) continue;
      if (type === 'bbo') this.hub.resetCoinBboWarm(coin);
      const sub = this.subscriptionOf(type, coin);
      this.send({ method: 'subscribe', subscription: sub });
      this.subscribed.set(key, sub);
      if (type === 'l2Book') this.books.set(coin, { snapshot: null, snapshotMono: null, error: null, askedAt: this.now(), askedMono: this.mono() });
    }
  }

  start(): void {
    if (this.closed) return;
    if (this.attached) {
      this.hub.ensureSocket();
      return;
    }
    this.attached = true;
    this.state.bytesSince ??= this.now();
    this.hub.attach(this);
  }
  close(): void {
    this.closed = true;
    if (!this.attached) return;
    this.attached = false;
    this.hub.detach(this);
  }
  status(markets: number): StreamStatus { return { ...this.state, markets }; }
  healthySince(): number | null { return this.marketHealth.continuousSince(this.segments.at(-1), this.now()); }
  /** t 时刻有效的一档，带上 t 时刻（同一连续区间内）最近的标记价、预言机价与资金费。 */
  topAt(marketId: number, t: number): TopPoint | null {
    const segment = this.segmentAt(t);
    if (!segment) return null;
    const list = this.top.get(marketId) ?? [];
    const entry = lastAtOrBefore(list, t);
    if (!entry?.quote || entry.at < segment.start || t - entry.quote.at > TOP_MAX_AGE_MS) return null;
    const point = entry.quote;
    const ctx = lastAtOrBefore(this.ctx.get(marketId) ?? [], t);
    const withCtx = ctx && ctx.at >= segment.start ? { ...point, mark: ctx.mark, index: ctx.index, funding: ctx.funding } : point;
    const sizes = this.liveTopSizes.get(marketId);
    if (entry === list.at(-1) && sizes && sizes.bid === withCtx.bid && sizes.ask === withCtx.ask && t >= sizes.at && sizes.at >= withCtx.at) {
      return { ...withCtx, bidSz: sizes.bidSz, askSz: sizes.askSz };
    }
    return withCtx;
  }
  topChangedAt(marketId: number, t: number): number | null {
    const segment = this.segmentAt(t);
    return segment ? Math.max(segment.start, lastAtOrBefore(this.topChanges.get(marketId) ?? [], t) ?? segment.start) : null;
  }
  topSource(marketId: number, at: number): number | null {
    const source = this.topSources.get(marketId);
    return source && source.at === at ? source.src : null;
  }
  topDeliveryLagMs(marketId: number, at: number): number | null {
    const source = this.topSources.get(marketId);
    return source && source.at === at ? source.deliveryLagMs : null;
  }
  medianLagMs(): number | null {
    if (!this.lagSamples.length) return null;
    if (this.medianLagDirty || this.cachedMedianLag === null) {
      const sorted = [...this.lagSamples].sort((a, b) => a - b);
      this.cachedMedianLag = sorted[Math.floor(sorted.length / 2)]!;
      this.medianLagDirty = false;
    }
    return this.cachedMedianLag;
  }
  recentSourceLagMs(now = this.now()): number | null {
    return this.state.connected ? this.hub.recentSourceLagMs(now) : null;
  }
  private noteLocalLag(calibrated: CalibratedSourceTime | null): CalibratedSourceTime | null {
    if (!calibrated) return null;
    this.lagSamples.push(calibrated.rawLag);
    if (this.lagSamples.length > 128) this.lagSamples.shift();
    this.medianLagDirty = true;
    return calibrated;
  }
  /** t 时刻所在连续连接区间的存活证明时刻（未断线且已收包时的 lastMessageAt，历史分段为 segment.end，不晚于 t）；不在连续区间返回 null。 */
  segmentAliveAt(t: number): number | null {
    const segment = this.segmentAt(t);
    if (!segment) return null;
    const alive = segment.end ?? (this.state.lastMessageAt ?? segment.start);
    return Math.min(t, Math.max(segment.start, alive));
  }
  depth(marketId: number): DepthSnapshot | null {
    const coin = this.depthCoins.get(marketId), book = coin ? this.books.get(coin) : undefined, snapshot = book?.snapshot;
    if (!snapshot || !this.state.connected || book!.snapshotMono === null || this.mono() - book!.snapshotMono > DEPTH_MAX_GAP_MS) return null;
    return { ...snapshot };
  }
  depthUpdatedAt(marketId: number): number | null {
    const coin = this.depthCoins.get(marketId), book = coin ? this.books.get(coin) : undefined, snapshot = book?.snapshot;
    if (!snapshot || !this.state.connected || book!.snapshotMono === null || this.mono() - book!.snapshotMono > DEPTH_MAX_GAP_MS) return null;
    return snapshot.at;
  }
  depthError(marketId: number): string | null {
    const coin = this.depthCoins.get(marketId);
    if (!coin) return '未订阅盘口';
    if (!this.state.connected) return '行情流未连接';
    const book = this.books.get(coin);
    if (book?.snapshot && book.snapshotMono !== null && this.mono() - book.snapshotMono > DEPTH_MAX_GAP_MS) return DEPTH_EXPIRED;
    return book?.error ?? (book?.snapshot ? null : '等待盘口推送');
  }
  private segmentAt(t: number): Segment | null {
    const live = this.state.lastMessageAt;
    for (let index = this.segments.length - 1; index >= 0; index--) {
      const item = this.segments[index], end = item.end ?? (live === null ? item.start : Math.max(live, item.start) + LIVE_SLACK_MS);
      if (item.start <= t && t <= end) return item;
    }
    return null;
  }

  private send(message: unknown): void {
    this.hub.sendRaw(message);
  }
  /** 测试用：按当前时刻跑一次定时检查。 */
  tick(): void {
    if (!this.attached) return;
    const now = this.now();
    if (!this.hub.tickTransport(now)) return;
    this._tickStream(now);
  }
  /** @internal */
  _tickStream(now: number): void {
    if (!this.state.connected) return;
    const mono = this.mono();
    for (const [coin, book] of this.books) {
      if (mono < book.askedMono) book.askedMono = mono;
      if (book.snapshotMono !== null && mono < book.snapshotMono) book.snapshotMono = mono;
      const expired = book.snapshot
        ? (book.snapshotMono !== null && mono - book.snapshotMono > DEPTH_MAX_GAP_MS)
        : (mono - book.askedMono > BOOK_RESYNC_MAX_MS);
      if (!expired) continue;
      book.error = book.snapshot ? DEPTH_EXPIRED : book.error ?? '等待盘口推送超时，重新订阅';
      book.snapshot = null;
      book.snapshotMono = null;
      book.askedAt = now;
      book.askedMono = mono;
      const key = `l2Book|${coin}`;
      const oldSub = this.subscribed.get(key) ?? this.subscriptionOf('l2Book', coin);
      const nextSub = this.subscriptionOf('l2Book', coin);
      this.subscribed.set(key, nextSub);
      this.send({ method: 'unsubscribe', subscription: oldSub });
      this.send({ method: 'subscribe', subscription: nextSub });
    }
    // 长时间没变化（或刚连上还没有一档）的市场发一次 l2Book 确认，轮询游标防止 >60 市场尾部分配饥饿。
    const segmentStart = this.segments.at(-1)?.end === null ? this.segments.at(-1)!.start : Infinity;
    const entries = [...this.coins.entries()];
    const total = entries.length;
    if (total > 0) {
      const start = this.confirmCursor % total;
      let advanced = 0;
      for (let i = 0; i < total; i++) {
        if (!this.hub.canSendConfirm(now)) break;
        const [id, coin] = entries[(start + i) % total]!;
        advanced = i + 1;
        const lastEntry = this.top.get(id)?.at(-1);
        const last = lastEntry?.quote ? lastEntry.quote.at : -Infinity;
        const previous = this.confirmations.get(coin);
        if ((last >= segmentStart && now - last >= 0 && now - last < ENTROPY_CONFIRM_MS) || (previous && mono >= previous.monoAt && mono - previous.monoAt < 60_000)) continue;
        if (previous) {
          this.posts.delete(previous.id);
          this.hub.cancelPost(this, previous.id);
        }
        const request = { id: ++this.postId, coin, at: now, monoAt: mono };
        this.confirmations.set(coin, request);
        this.posts.set(request.id, request);
        this.hub.sendPost(this, request.id, coin, now);
      }
      this.confirmCursor = (start + advanced) % total;
    }
    const cutoff = now - this.historyMs;
    for (const points of this.top.values()) prune(points, cutoff);
    for (const points of this.topChanges.values()) prune(points, cutoff);
    for (const points of this.ctx.values()) prune(points, cutoff);
    while (this.segments.length > 1 && (this.segments[0].end ?? now) < cutoff) this.segments.shift();
  }
  /** @internal */
  _activeSubscriptions(): Iterable<{ type: Subscription; coin: string; fast?: boolean }> {
    return this.subscribed.values();
  }
  /** @internal */
  _ownsCoin(coin: string): boolean {
    return this.byCoin.has(coin) || this.books.has(coin) || this.depthCoinSet.has(coin);
  }
  /** @internal */
  _onHubConnecting(now: number): void {
    this.state.bytesSince ??= now;
  }
  /** @internal */
  _onHubAlreadyConnected(now: number): void {
    this.state.bytesSince ??= now;
    this._onHubOpen(now);
  }
  /** @internal */
  _onHubOpen(now: number): void {
    this.state.connected = true;
    this.state.connectedAt = now;
    this.state.lastMessageAt = now;
    this.subscribed.clear();
    this.syncSubscriptions();
  }
  /** @internal */
  _onHubError(msg: string): void {
    this.state.lastError = msg;
  }
  /** @internal */
  _onHubFail(error: unknown): void {
    this.state.lastError = errorText(error);
  }
  /** @internal */
  _onHubFrameMeta(now: number, byteLen: number): void {
    // 墙钟回拨时切分连接段并裁剪未来时间点，避免 segmentAt 恒 null 与二分失序（L100）。
    if (this.lastWallAt !== null && now < this.lastWallAt) {
      const prevWall = this.lastWallAt;
      const last = this.segments.at(-1);
      if (last && last.end === null) {
        last.end = prevWall;
        this.segments.push({ start: now, end: null });
      }
      for (const points of this.top.values()) trimFuture(points, now);
      for (const points of this.topChanges.values()) trimFuture(points, now);
      for (const points of this.ctx.values()) trimFuture(points, now);
      for (const [id, sz] of this.liveTopSizes) {
        if (sz.at > now) this.liveTopSizes.delete(id);
      }
      for (const [id, src] of this.topSources) {
        if (src.at > now) this.topSources.delete(id);
      }
      for (const book of this.books.values()) {
        if (book.snapshot && book.snapshot.at > now) {
          book.snapshot = null;
          book.snapshotMono = null;
        }
        if (book.askedAt > now) book.askedAt = now;
      }
    }
    this.lastWallAt = now;
    this.state.lastMessageAt = now;
    this.state.bytes += byteLen;
    // 第一条有效消息打开连接区间。失联归因另按有效市场消息计时。
    const last = this.segments.at(-1);
    if (!last || last.end !== null) {
      this.segments.push({ start: now, end: null });
    }
  }
  /** @internal */
  _onHubTrades(parsed: readonly MarketTrade[]): void {
    const byMarket = new Map<number, MarketTrade[]>();
    for (const tr of parsed) {
      const id = this.tradeIdByCoin.get(tr.coin);
      if (id === undefined) continue;
      if (tr.tid !== null) {
        let seen = this.seenTids.get(tr.coin);
        if (!seen) { seen = new Set(); this.seenTids.set(tr.coin, seen); }
        if (seen.has(tr.tid)) continue;
        seen.add(tr.tid);
        while (seen.size > MAX_SEEN_TIDS_PER_COIN) seen.delete(seen.values().next().value!);
      }
      let list = byMarket.get(id);
      if (!list) { list = []; byMarket.set(id, list); }
      list.push(tr);
    }
    if (!this.options.onTrades) return;
    for (const [id, list] of byMarket) {
      if (list.length > 1) {
        list.sort((a, b) => (a.time - b.time) || ((a.tid ?? 0) - (b.tid ?? 0)));
      }
      try { this.options.onTrades(id, list); } catch { /* 订阅方自行防御 */ }
    }
  }
  /** @internal */
  _onHubMarket(
    channel: 'bbo' | 'activeAssetCtx' | 'l2Book',
    coin: string,
    payload: Record<string, unknown>,
    now: number,
    calibrated: CalibratedSourceTime | null,
    mono = this.mono(),
  ): void {
    if (channel === 'bbo') {
      const id = this.byCoin.get(coin);
      if (id === undefined) return;
      const top = readHyperliquidBbo(payload.bbo);
      if (top) {
        this.pushedTop(id, now, top.bid, top.ask, top.bidSz, top.askSz, calibrated, false, mono);
      } else if (Array.isArray(payload.bbo)) {
        // 显式倒挂或畸形 bbo 数组：立即撤销旧一档，防止沿用历史报价（L100）。
        const rawBid = positiveDecimal(object(payload.bbo[0])?.px);
        const rawAsk = positiveDecimal(object(payload.bbo[1])?.px);
        if (rawBid !== null && rawAsk !== null && rawBid > rawAsk) {
          this.revokeTop(id, now);
        }
      }
      return;
    }
    if (channel === 'activeAssetCtx') {
      const id = this.byCoin.get(coin), ctx = object(payload.ctx);
      if (id === undefined || !ctx) return;
      const positive = (value: unknown) => { const parsed = decimal(value); return parsed !== null && parsed > 0 ? parsed : null; };
      const funding = decimal(ctx.funding);
      const next: CtxPoint = { at: now, mark: positive(ctx.markPx), index: positive(ctx.oraclePx), funding: funding !== null && Math.abs(funding) < 1 ? funding : null };
      if (next.mark !== null || next.index !== null || next.funding !== null) this.marketHealth.received(now, this.segments.at(-1));
      const points = this.ctx.get(id) ?? [], previous = points.at(-1);
      // 同一区间内没变化的不重复记；断线后的第一条总要记（topAt 只认本区间的市场状态）。
      if (previous && previous.at >= this.segments.at(-1)!.start && previous.mark === next.mark && previous.index === next.index && previous.funding === next.funding) return;
      points.push(next);
      this.ctx.set(id, points);
      return;
    }
    if (channel === 'l2Book') {
      const book = this.books.get(coin), topId = this.byCoin.get(coin);
      const noted = this.noteLocalLag(calibrated);
      let levels: ReturnType<typeof parseL2Levels> | undefined;
      try {
        levels = parseL2Levels(payload);
        if (book) {
          book.snapshot = depthSnapshot(levels, now, noted?.src, noted?.deliveryLagMs);
          book.snapshotMono = mono;
          book.error = null;
        }
      } catch (error) {
        if (book) { book.snapshot = null; book.snapshotMono = null; book.error = errorText(error); }
        // 全量 l2Book 倒挂或空侧时必须同步撤销旧 top、liveTopSizes 与 topSources，严禁回落 BBO 或继续放行实盘（L100）。
        if (topId !== undefined) {
          this.revokeTop(topId, now);
          if (levels) {
            const bid = levels.bids[0], ask = levels.asks[0];
            if ((bid !== undefined) !== (ask !== undefined)) {
              const request = this.confirmations.get(coin);
              if (request && this.posts.has(request.id) && mono >= request.monoAt && mono - request.monoAt <= TOP_MAX_AGE_MS) {
                const top = updateConfirmationSides(request, bid?.[0] ?? null, ask?.[0] ?? null, bid?.[1] ?? null, ask?.[1] ?? null);
                if (top) {
                  this.posts.delete(request.id);
                  this.hub.cancelPost(this, request.id);
                  this.record(topId, now, top.bid[0], top.ask[0], top.bid[1], top.ask[1], null);
                }
              }
            }
          }
        }
        return;
      }
      if (topId !== undefined) {
        const bid = levels.bids[0], ask = levels.asks[0];
        this.pushedTop(topId, now, bid?.[0] ?? null, ask?.[0] ?? null, bid?.[1] ?? null, ask?.[1] ?? null, calibrated, true, mono);
        if (this.options.onDepth && book?.snapshot) {
          try { this.options.onDepth(topId, { ...book.snapshot }); } catch { /* 订阅方自行防御 */ }
        }
      }
    }
  }
  /** @internal */
  _onHubPost(now: number, localId: number, payload: Record<string, unknown>, mono = this.mono()): void {
    const request = this.posts.get(localId);
    if (!request) return;
    this.posts.delete(request.id);
    if (mono < request.monoAt || mono - request.monoAt > TOP_MAX_AGE_MS) return;
    const { coin } = request;
    const id = this.byCoin.get(coin);
    if (id === undefined) return;
    const response = object(payload.response);
    if (response?.type === 'error') { this.state.lastError = String(response.payload).slice(0, 200); return; }
    const top = confirmedBookTop(request, object(object(response?.payload)?.data));
    if (top) {
      this.hub.noteControlRtt(now, mono - request.monoAt, false, mono);
      const calibrated = this.hub.noteSourceTime(now, top.time, true, true, mono);
      this.record(id, now, top.bid[0], top.ask[0], top.bid[1], top.ask[1], calibrated);
    }
  }
  private revokeTop(id: number, now: number): void {
    this.liveTopSizes.delete(id);
    this.topSources.delete(id);
    const points = this.top.get(id) ?? [];
    if (points.at(-1)?.quote) {
      points.push({ at: now, quote: null });
      this.top.set(id, points);
    }
  }
  private pushedTop(id: number, now: number, bid: number | null, ask: number | null, bidSz: number | null, askSz: number | null, calibrated: CalibratedSourceTime | null, depth = false, mono = this.mono()): void {
    if (bid !== null && ask !== null && bid > ask) {
      this.revokeTop(id, now);
      return;
    }
    const request = this.confirmations.get(this.coins.get(id)!);
    if (bid === null || ask === null) {
      // 全量 l2Book 空侧，或无在途确认时的空侧 bbo：立即撤销旧一档（L100）。
      if (depth || !request || !this.posts.has(request.id) || mono < request.monoAt || mono - request.monoAt > TOP_MAX_AGE_MS) {
        this.revokeTop(id, now);
        return;
      }
      const top = updateConfirmationSides(request, bid, ask, bidSz, askSz);
      if (!top) return;
      this.posts.delete(request.id);
      this.hub.cancelPost(this, request.id);
      this.record(id, now, top.bid[0], top.ask[0], top.bid[1], top.ask[1], null);
      return;
    }
    if (request) {
      this.posts.delete(request.id);
      this.hub.cancelPost(this, request.id);
    }
    if (depth) {
      const previous = this.top.get(id)?.at(-1);
      if (previous?.quote && previous.quote.bid === bid && previous.quote.ask === ask && previous.at >= this.segments.at(-1)!.start && now >= previous.at && now - previous.at < ENTROPY_BOOK_TOP_MS) {
        this.liveTopSizes.set(id, { bid, ask, bidSz, askSz, at: now });
        // 保持 topSources.at 与 top.at 对齐，确保同价 l2Book 刷新时 topDeliveryLagMs/topSource 不恒返 null（§77）。
        if (calibrated) this.topSources.set(id, { at: previous.quote.at, src: calibrated.src, deliveryLagMs: calibrated.deliveryLagMs });
        return;
      }
    }
    this.record(id, now, bid, ask, bidSz, askSz, calibrated, !depth);
  }
  /** calibrated 是推送自带的区块毫秒时间与已校准到达延迟；l2Book 已在入口记过一次 lagSamples，避免双记。 */
  private record(id: number, now: number, bid: number | null, ask: number | null, bidSz: number | null = null, askSz: number | null = null, calibrated: CalibratedSourceTime | null = null, recordLag = true): void {
    if (bid === null || ask === null || !(bid > 0 && ask >= bid)) return;
    this.marketHealth.received(now, this.segments.at(-1));
    this.liveTopSizes.set(id, { bid, ask, bidSz, askSz, at: now });
    const noted = recordLag ? this.noteLocalLag(calibrated) : calibrated;
    if (noted !== null) this.topSources.set(id, { at: now, src: noted.src, deliveryLagMs: noted.deliveryLagMs }); else this.topSources.delete(id);
    const points = this.top.get(id) ?? [], previous = points.at(-1);
    const prevQuote = previous?.quote ?? null;
    points.push({ at: now, quote: { at: now, bid, ask, mark: null, index: null, funding: null } });
    this.top.set(id, points);
    const segmentStart = this.segments.at(-1)?.end === null ? this.segments.at(-1)!.start : Infinity;
    // 每个连接区间的首个有效一档、或上一条已撤销/超 TOP_MAX_AGE_MS 失活后恢复的一档，即使同价也按新点通知。
    if (!prevQuote || previous!.at < segmentStart || now - prevQuote.at > TOP_MAX_AGE_MS || prevQuote.bid !== bid || prevQuote.ask !== ask) {
      const changes = this.topChanges.get(id) ?? [];
      changes.push(now);
      this.topChanges.set(id, changes);
      this.options.onTop?.(id);
    }
  }
  /** @internal */
  _onHubDrop(reason: string | null, now: number, hadTransport = true): void {
    if (this.state.connected || hadTransport) {
      const last = this.segments.at(-1);
      if (last && last.end === null) last.end = this.state.lastMessageAt ?? now;
    }
    this.state.connected = false;
    this.lastWallAt = null;
    this.marketHealth.disconnect();
    this.subscribed.clear(); this.posts.clear(); this.confirmations.clear(); this.books.clear(); this.liveTopSizes.clear(); this.topSources.clear(); this.lagSamples.length = 0; this.cachedMedianLag = null; this.medianLagDirty = false;
    if (reason) { this.state.lastError = reason; this.state.reconnects++; }
  }
}

export interface CreateHyperliquidStreamOptions {
  url?: string;
  venue: ExtendedHyperliquidVenue;
  hub?: HyperliquidHub;
  connect: Connect;
  now?: () => number;
  monoNow?: () => number;
  log?: (line: string) => void;
  onTop?: TopListener;
  onDepth?: DepthListener;
  onTrades?: TradeListener;
  fastDepth?: boolean;
}

/** 构造支持 `hl`（主盘）、`entropy`（`io`）、`xyz` 或 `para`（`Paragon`）并共享同一 `HyperliquidHub` 物理连接的行情流。 */
export function createHyperliquidStream(options: CreateHyperliquidStreamOptions): HyperliquidStream {
  return new HyperliquidStream(options);
}
