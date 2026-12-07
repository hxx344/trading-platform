// 逐笔录制里的 Arcus 参考腿（docs/dexspread.md 第 48 节）：按在录配对的标的代码找到 Arcus 在线永续合约，
// 订阅公开 WebSocket bbo，一档价格变化交给与两腿相同的录制缓冲（断点、关键帧、游标），写进 ticks.sqlite。
// 正式运行时跑在录制工作线程里，不占实盘主线程；只用公开只读行情接口。
import type { BinanceRefPair, BinanceTickStats } from './binance-ticks.ts';
import { lookupWithVariants } from './lead.ts';
import { createRefTickFeed, isRecord, parsePositivePrice, type ParsedRefMessage, type RefTickFeedOptions } from './ref-tick-feed.ts';
import type { LeadRefCatalogEntry } from './views.ts';

export const ARCUS_MARKETS_URL = 'https://api.arcus.xyz/v1/markets';
export const ARCUS_WS_URL = 'wss://api.arcus.xyz/v1/ws';
export const ARCUS_LEG_PREFIX = 'arcus:';
/** Arcus 一档中间价与配对任一条腿的标记价相差超过这个比例，视为同代码的另一个标的，不录。 */
export const ARCUS_REF_MAX_GAP = 0.05;
export const ARCUS_CATALOG_TTL_MS = 10 * 60_000;
export const ARCUS_CATALOG_RETRY_MS = 60_000;
/** 配对到合约的对应关系隔这么久重写一次时刻，在录的配对不会被保留期清掉。 */
export const ARCUS_REFS_REFRESH_MS = 3_600_000;

const SYMBOL_RE = /^[A-Z0-9._-]{1,36}$/;
const BASE_RE = /^[A-Z0-9._-]{1,24}$/;
const QUOTES = new Set(['USD', 'USDT', 'USDC']);

export type ArcusRefPair = BinanceRefPair;
export type ArcusTickStats = BinanceTickStats;
export interface ArcusTickFeedOptions extends RefTickFeedOptions {}

const sidePrice = (side: unknown): number | null => isRecord(side) ? parsePositivePrice(side.price) : null;

/** 解析 Arcus 公开 `GET /v1/markets`：仅收录 ONLINE 状态的 USD/USDT/USDC 永续合约。 */
export function parseArcusMarkets(raw: unknown): LeadRefCatalogEntry[] {
  if (!isRecord(raw) || !Array.isArray(raw.markets)) throw new Error('Arcus 市场目录格式无效');
  const seen = new Map<string, LeadRefCatalogEntry>();
  for (const item of raw.markets) {
    if (!isRecord(item)) continue;
    if (item.status !== 'ONLINE' || item.type !== 'PERPETUAL') continue;
    const quoteAsset = typeof item.quoteAsset === 'string' ? item.quoteAsset.trim().toUpperCase() : '';
    if (!QUOTES.has(quoteAsset)) continue;
    const symbol = typeof item.marketDisplayName === 'string' ? item.marketDisplayName.trim().toUpperCase() : '';
    const baseAsset = typeof item.baseAsset === 'string' ? item.baseAsset.trim().toUpperCase() : '';
    if (!SYMBOL_RE.test(symbol) || !BASE_RE.test(baseAsset)) continue;
    if (!seen.has(symbol)) seen.set(symbol, { symbol, baseAsset, quoteAsset });
  }
  return [...seen.values()].sort((a, b) => a.symbol.localeCompare(b.symbol));
}

/** 按原名、别名组、1000X 及 Arcus 的 K 前缀（如 KPEPE、KBONK）查找合约。 */
export function lookupArcusMarket(base: string, index: ReadonlyMap<string, string>): string | undefined {
  const hit = lookupWithVariants(base, index);
  if (hit) return hit;
  const plain = base.startsWith('1000') && base.length > 4 ? base.slice(4) : base;
  const kHit = index.get(`K${plain}`);
  if (kHit) return kHit;
  if (base.startsWith('K') && base.length > 2) {
    const unscaled = base.slice(1);
    return index.get(unscaled) ?? index.get(`1000${unscaled}`);
  }
  return undefined;
}

/** 将各腿标记价换算到 Arcus 合约的计价单位（避免把普通 K 开头代码如 KO 误缩放）。 */
function scaledMarks(listed: string, bases: ArcusRefPair['bases']): number[] {
  let listedUnit = 1;
  let root = listed;
  if (listed.startsWith('1000') && listed.length > 4) {
    listedUnit = 1000;
    root = listed.slice(4);
  } else if (listed.startsWith('K') && listed.length > 2) {
    const unscaled = listed.slice(1);
    if (bases.some(item => {
      const upper = item.symbol.toUpperCase();
      return upper === unscaled || upper === `1000${unscaled}`;
    })) {
      listedUnit = 1000;
      root = unscaled;
    }
  }
  const marks: number[] = [];
  for (const item of bases) {
    if (item.mark === null || !Number.isFinite(item.mark) || item.mark <= 0) continue;
    const upper = item.symbol.toUpperCase();
    const itemUnit = (upper.startsWith('1000') && upper.length > 4) || (upper === `K${root}` && root.length > 0 && upper.length > 2) ? 1000 : 1;
    marks.push(item.mark * listedUnit / itemUnit);
  }
  return marks;
}

function parseArcusMessage(raw: unknown): ParsedRefMessage | null {
  if (!isRecord(raw)) return null;
  if (raw.type === 'error') {
    const reason = (typeof raw.message === 'string'
      ? raw.message
      : isRecord(raw.error) && typeof raw.error.message === 'string' ? raw.error.message : JSON.stringify(raw.message ?? raw.error ?? '未知错误')).slice(0, 160);
    return { kind: 'error', reason };
  }
  if ((raw.type !== 'subscribed' && raw.type !== 'channel_data') || raw.channel !== 'bbo' || typeof raw.id !== 'string' || !isRecord(raw.contents)) return null;
  const symbol = raw.id.toUpperCase();
  const bid = sidePrice(raw.contents.bestBid), ask = sidePrice(raw.contents.bestAsk);
  if (bid === null || ask === null || ask < bid) return { kind: 'gap', symbol };
  return { kind: 'quote', symbol, bid, ask };
}

export function createArcusTickFeed(options: ArcusTickFeedOptions) {
  return createRefTickFeed(options, {
    sourceName: 'Arcus',
    catalogLabel: '市场目录',
    legPrefix: ARCUS_LEG_PREFIX,
    wsUrl: ARCUS_WS_URL,
    catalogUrl: ARCUS_MARKETS_URL,
    catalogTtlMs: ARCUS_CATALOG_TTL_MS,
    catalogRetryMs: ARCUS_CATALOG_RETRY_MS,
    refsRefreshMs: ARCUS_REFS_REFRESH_MS,
    maxGap: ARCUS_REF_MAX_GAP,
    parseCatalog: parseArcusMarkets,
    resolvePair({ bases }, index, baseOf) {
      for (const base of bases) {
        const symbol = lookupArcusMarket(base.symbol.toUpperCase(), index);
        if (!symbol) continue;
        return { symbol, marks: scaledMarks((baseOf.get(symbol) ?? '').toUpperCase(), bases) };
      }
      return null;
    },
    syncSubscriptions(add, remove, send) {
      for (const symbol of add) send({ type: 'subscribe', channel: 'bbo', id: symbol });
      for (const symbol of remove) send({ type: 'unsubscribe', channel: 'bbo', id: symbol });
    },
    sendKeepalive(send) { send({ type: 'ping' }); },
    parseMessage: parseArcusMessage,
  });
}
export type ArcusTickFeed = ReturnType<typeof createArcusTickFeed>;
