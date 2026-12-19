// 逐笔录制里的 Binance 合约参考腿（docs/dexspread.md 第 36 节）：按在录配对的标的代码找到 Binance U 本位永续，订阅 bookTicker，
// 一档变化交给与两腿相同的录制缓冲（断点、关键帧、游标），写进 ticks.sqlite。正式运行时跑在录制工作线程里，不占实盘主线程。
import { BINANCE_FAPI_EXCHANGE_INFO, BINANCE_FSTREAM_WS, lookupWithVariants, parseBinanceExchangeInfo } from './lead.ts';
import {
  createRefTickFeed, isRecord, parsePositivePrice,
  type ParsedRefMessage, type RefPair, type RefTickFeedOptions, type RefTickStats, type RefTopQuote,
} from './ref-tick-feed.ts';

export const BINANCE_LEG_PREFIX = 'binance:';
/** Binance 一档中间价与配对任一条腿的标记价相差超过这个比例，视为同代码的另一个标的，不录。 */
export const BINANCE_REF_MAX_GAP = 0.05;
export const BINANCE_CATALOG_TTL_MS = 10 * 60_000;
export const BINANCE_CATALOG_RETRY_MS = 60_000;
/** 配对到合约的对应关系隔这么久重写一次时刻，在录的配对不会被保留期清掉。 */
export const BINANCE_REFS_REFRESH_MS = 3_600_000;
/** 同价档仅挂单量变化时的最小落库间隔与显著变化阈值（控制磁盘体积同时保留 OFI 信号）。 */
export const BINANCE_QTY_MIN_INTERVAL_MS = 100;
export const BINANCE_QTY_REL_CHANGE = 0.20;
export const BINANCE_IMB_DELTA = 0.15;
const SUBSCRIBE_CHUNK = 50;

/** 一个在录的配对：两条腿的代码与目录里的标记价。 */
export interface BinanceRefPair extends RefPair {}
/** 状态视图里的 Binance 参考腿状态（写入端启动以来，只在内存）。 */
export interface BinanceTickStats extends RefTickStats {}
export interface BinanceTickFeedOptions extends RefTickFeedOptions {}

const qty = (value: unknown): number | null => {
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? value : null;
  if (typeof value !== 'string' || value.length > 40 || value.trim() === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
};
const relChanged = (prev: number | null | undefined, next: number | null): boolean => {
  const a = prev ?? null;
  if (a === next) return false;
  if (a === null || next === null) return true;
  if (a === 0) return next > 0;
  return Math.abs(next - a) / a >= BINANCE_QTY_REL_CHANGE;
};
const imbOf = (bidQty: number | null | undefined, askQty: number | null | undefined): number | null => {
  if (bidQty === null || bidQty === undefined || askQty === null || askQty === undefined) return null;
  const total = bidQty + askQty;
  return total > 0 ? (bidQty - askQty) / total : null;
};
const shouldRecordSamePriceQty = (last: RefTopQuote, bidQty: number | null, askQty: number | null, monoAt: number): boolean => {
  if (monoAt - last.monoAt < BINANCE_QTY_MIN_INTERVAL_MS) return false;
  if (relChanged(last.bidQty, bidQty) || relChanged(last.askQty, askQty)) return true;
  const imbPrev = imbOf(last.bidQty, last.askQty), imbNext = imbOf(bidQty, askQty);
  return imbPrev !== null && imbNext !== null && Math.abs(imbNext - imbPrev) >= BINANCE_IMB_DELTA;
};
/** 代码按 1000 倍计价时的单位倍数（1000PEPE 是 1000 个 PEPE）。 */
const unitOf = (base: string): number => base.startsWith('1000') && base.length > 4 ? 1000 : 1;

function parseBinanceMessage(raw: unknown): ParsedRefMessage | null {
  if (!isRecord(raw)) return null;
  if (raw.error !== undefined || (typeof raw.code === 'number' && typeof raw.msg === 'string')) {
    const reason = (isRecord(raw.error) && typeof raw.error.msg === 'string' ? raw.error.msg : typeof raw.msg === 'string' ? raw.msg : JSON.stringify(raw.error)).slice(0, 160);
    return { kind: 'error', reason };
  }
  const data = typeof raw.stream === 'string' && isRecord(raw.data) ? raw.data : raw;
  if (data.e !== 'bookTicker' || typeof data.s !== 'string') return null;
  const symbol = data.s.toUpperCase(), bid = parsePositivePrice(data.b), ask = parsePositivePrice(data.a);
  if (bid === null || ask === null || ask < bid) return { kind: 'gap', symbol };
  const bidQty = qty(data.B), askQty = qty(data.A);
  // 撮合时间 T（没有用事件时间 E）随行录下（第 63 节）；是否可信由录制器按与本机时刻的差判断。
  const src = typeof data.T === 'number' ? data.T : typeof data.E === 'number' ? data.E : null;
  return { kind: 'quote', symbol, bid, ask, bidQty, askQty, src };
}

export function createBinanceTickFeed(options: BinanceTickFeedOptions) {
  let reqId = 0;
  return createRefTickFeed(options, {
    sourceName: 'Binance',
    catalogLabel: '合约目录',
    legPrefix: BINANCE_LEG_PREFIX,
    wsUrl: BINANCE_FSTREAM_WS,
    catalogUrl: BINANCE_FAPI_EXCHANGE_INFO,
    catalogTtlMs: BINANCE_CATALOG_TTL_MS,
    catalogRetryMs: BINANCE_CATALOG_RETRY_MS,
    refsRefreshMs: BINANCE_REFS_REFRESH_MS,
    maxGap: BINANCE_REF_MAX_GAP,
    parseCatalog: parseBinanceExchangeInfo,
    resolvePair({ bases, binanceSymbol }, index, baseOf) {
      const explicit = binanceSymbol?.trim().toUpperCase();
      if (explicit) {
        if (!baseOf.has(explicit)) return null;
        const listed = baseOf.get(explicit) ?? '';
        const marks: number[] = [];
        for (const item of bases) if (item.mark !== null && Number.isFinite(item.mark) && item.mark > 0) marks.push(item.mark * unitOf(listed) / unitOf(item.symbol.toUpperCase()));
        return { symbol: explicit, marks };
      }
      for (const base of bases) {
        const symbol = lookupWithVariants(base.symbol.toUpperCase(), index);
        if (!symbol) continue;
        const listed = baseOf.get(symbol) ?? '';
        const marks: number[] = [];
        // 合约按 1000 倍计价（如 1000PEPEUSDT）而腿不是时，标记价先乘到合约的单位再比；录下的是合约自己的价。
        for (const item of bases) if (item.mark !== null && Number.isFinite(item.mark) && item.mark > 0) marks.push(item.mark * unitOf(listed) / unitOf(item.symbol.toUpperCase()));
        return { symbol, marks };
      }
      return null;
    },
    syncSubscriptions(add, remove, send) {
      for (let at = 0; at < add.length; at += SUBSCRIBE_CHUNK) send({ method: 'SUBSCRIBE', params: add.slice(at, at + SUBSCRIBE_CHUNK).map(symbol => `${symbol.toLowerCase()}@bookTicker`), id: ++reqId });
      for (let at = 0; at < remove.length; at += SUBSCRIBE_CHUNK) send({ method: 'UNSUBSCRIBE', params: remove.slice(at, at + SUBSCRIBE_CHUNK).map(symbol => `${symbol.toLowerCase()}@bookTicker`), id: ++reqId });
    },
    sendKeepalive(send) { send({ method: 'LIST_SUBSCRIPTIONS', id: ++reqId }); },
    parseMessage: parseBinanceMessage,
    shouldRecordSamePrice: shouldRecordSamePriceQty,
  });
}
export type BinanceTickFeed = ReturnType<typeof createBinanceTickFeed>;
