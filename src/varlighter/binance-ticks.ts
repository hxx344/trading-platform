// 逐笔录制里的 Binance 合约参考腿（docs/dexspread.md 第 36 节）：按在录配对的标的代码找到 Binance U 本位永续，订阅 bookTicker，
// 一档变化交给与两腿相同的录制缓冲（断点、关键帧、游标），写进 ticks.sqlite。正式运行时跑在录制工作线程里，不占实盘主线程。
import { anySignal } from '../any-signal.mjs';
import { CONNECT_TIMEOUT_MS, readJson, type Connect, type FetchLike, type SocketLike } from './feeds.ts';
import { BINANCE_FAPI_EXCHANGE_INFO, BINANCE_FSTREAM_WS, indexRefCatalog, lookupWithVariants, parseBinanceExchangeInfo } from './lead.ts';
import type { TickRecorder, TopQuote } from './recorder.ts';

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
const CATALOG_ERROR = '合约目录：', CATALOG_TIMEOUT_MS = 10_000, CATALOG_MAX_BYTES = 8_000_000;
const KEEPALIVE_MS = 45_000, SILENCE_MS = 90_000, SUBSCRIBE_CHUNK = 50, LOG_MS = 600_000;

/** 一个在录的配对：两条腿的代码与目录里的标记价。 */
export interface BinanceRefPair { pair: string; bases: { symbol: string; mark: number | null }[]; binanceSymbol?: string }
/** 状态视图里的 Binance 参考腿状态（写入端启动以来，只在内存）。 */
export interface BinanceTickStats {
  /** 在录的配对数、其中已经对上并核过价的配对数、在录的合约数。 */
  pairs: number; matched: number; symbols: number; connected: boolean; written: number; dropped: number;
  lastTickAt: number | null; catalogAt: number | null; error: string | null;
  /** 工作线程发送状态的时刻。行情不变也每分钟回报，旧服务没有此项。 */ reportedAt?: number;
}
export interface BinanceTickFeedOptions {
  connect: Connect; fetchImpl: FetchLike; now: () => number; monoNow: () => number; log: (line: string) => void;
  /** 这条腿自己的录制缓冲，写入端直接落库。 */ recorder: TickRecorder;
  saveRefs: (rows: readonly { pair: string; leg: string }[], t: number) => void;
}

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const price = (value: unknown): number | null => {
  if (typeof value !== 'string' || value.length > 40 || value.trim() === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
};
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
const shouldRecordSamePriceQty = (last: TopQuote & { monoAt: number }, bidQty: number | null, askQty: number | null, monoAt: number): boolean => {
  if (monoAt - last.monoAt < BINANCE_QTY_MIN_INTERVAL_MS) return false;
  if (relChanged(last.bidQty, bidQty) || relChanged(last.askQty, askQty)) return true;
  const imbPrev = imbOf(last.bidQty, last.askQty), imbNext = imbOf(bidQty, askQty);
  return imbPrev !== null && imbNext !== null && Math.abs(imbNext - imbPrev) >= BINANCE_IMB_DELTA;
};
/** 代码按 1000 倍计价时的单位倍数（1000PEPE 是 1000 个 PEPE）。 */
const unitOf = (base: string): number => base.startsWith('1000') && base.length > 4 ? 1000 : 1;
interface Candidate { symbol: string; /** 换到合约计价单位后的各腿标记价。 */ marks: number[] }
const text = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 200);

export function createBinanceTickFeed({ connect, fetchImpl, now, monoNow, log, recorder, saveRefs }: BinanceTickFeedOptions) {
  let pairs: readonly BinanceRefPair[] = [];
  let index: Map<string, string> | null = null, baseOf = new Map<string, string>(), catalogAt: number | null = null, nextCatalogAt = -Infinity, loading = false;
  /** 配对 → 候选合约与标记价；候选合约 → 对应到它的配对。 */
  let candidates = new Map<string, Candidate>(), symbolPairs = new Map<string, string[]>();
  /** 按配对记的核价结论：合约有一档时各配对用自己的标记价核一次，ok 的才算对上；bad 的等下一次目录刷新再试。合约至少有一个 ok 的配对才录。 */
  const verdicts = new Map<string, 'ok' | 'bad'>(), tops = new Map<string, TopQuote & { monoAt: number }>(), rejected = new Set<string>();
  let socket: SocketLike | null = null, connected = false, subscribed = new Set<string>();
  let attempt = 0, retryAt = -Infinity, connectingAt = 0, lastMessageAt = 0, lastKeepalive = 0, reqId = 0;
  let error: string | null = null, lastTickAt: number | null = null, refsSavedAt = -Infinity, logAt = -Infinity, closed = false;
  const stop = new AbortController();

  const note = (line: string, reason: string): void => {
    error = reason;
    const m = monoNow();
    if (m - logAt < LOG_MS) return;
    logAt = m; log(line);
  };
  const okRefs = (): (readonly [string, string])[] => [...candidates].filter(([pair]) => verdicts.get(pair) === 'ok').map(([pair, { symbol }]) => [pair, symbol]);
  const okSymbols = () => [...new Set(okRefs().map(([, symbol]) => symbol))];
  const syncLegs = (): void => {
    recorder.setLegs(new Map(okSymbols().map(symbol => [BINANCE_LEG_PREFIX + symbol, () => connected ? tops.get(symbol) ?? null : null])));
  };
  function persist(rows: readonly (readonly [pair: string, symbol: string])[]): void {
    if (!rows.length) return;
    try { saveRefs(rows.map(([pair, symbol]) => ({ pair, leg: BINANCE_LEG_PREFIX + symbol })), now()); }
    catch (failure) { note(`varlighter: Binance 参考腿的配对对应关系没有写进录制库：${text(failure)}`, text(failure)); }
  }

  function send(payload: unknown): void {
    try { if (socket?.readyState === 1) socket.send(JSON.stringify(payload)); } catch { /* 连接正在关闭，由 onclose 重连 */ }
  }
  function drop(reason: string | null): void {
    const current = socket;
    // 配对更新可在两次 flush 之间重连，新连接的同价首包也必须属于新段。
    if (reason !== null) for (const symbol of tops.keys()) recorder.markGap(BINANCE_LEG_PREFIX + symbol);
    socket = null; connected = false; subscribed = new Set(); tops.clear();
    if (current) {
      current.onopen = current.onmessage = current.onclose = current.onerror = null;
      try { current.close(); } catch { /* 已关闭 */ }
    }
    if (reason !== null) {
      retryAt = monoNow() + Math.min(30_000, 1_000 * 2 ** Math.min(attempt++, 5));
      note(`varlighter: Binance 参考腿行情流断开：${reason}`, reason);
    }
  }
  /** 让连接与订阅跟上要订的合约：没有合约时断开；已连接时只发增减的订阅。 */
  function syncSocket(): void {
    if (closed) return;
    const wanted = [...symbolPairs].filter(([, list]) => list.some(pair => verdicts.get(pair) !== 'bad')).map(([symbol]) => symbol);
    if (!wanted.length) { if (socket) drop(null); return; }
    if (!socket) { if (monoNow() >= retryAt) open(); return; }
    if (!connected) return;
    const add = wanted.filter(symbol => !subscribed.has(symbol)), remove = [...subscribed].filter(symbol => !wanted.includes(symbol));
    for (let at = 0; at < add.length; at += SUBSCRIBE_CHUNK) send({ method: 'SUBSCRIBE', params: add.slice(at, at + SUBSCRIBE_CHUNK).map(symbol => `${symbol.toLowerCase()}@bookTicker`), id: ++reqId });
    for (let at = 0; at < remove.length; at += SUBSCRIBE_CHUNK) send({ method: 'UNSUBSCRIBE', params: remove.slice(at, at + SUBSCRIBE_CHUNK).map(symbol => `${symbol.toLowerCase()}@bookTicker`), id: ++reqId });
    subscribed = new Set(wanted);
  }
  function open(): void {
    let created: SocketLike;
    try { created = connect(BINANCE_FSTREAM_WS); }
    catch (failure) { drop(text(failure)); return; }
    socket = created; connectingAt = monoNow();
    created.onopen = () => {
      if (socket !== created || closed) return;
      connected = true; attempt = 0; error = null;
      lastMessageAt = lastKeepalive = monoNow();
      try { syncSocket(); } catch (failure) { note(`varlighter: Binance 参考腿订阅失败：${text(failure)}`, text(failure)); }
    };
    created.onmessage = event => {
      if (socket !== created || closed || typeof event.data !== 'string') return;
      lastMessageAt = monoNow();
      try { onMessage(JSON.parse(event.data) as unknown); }
      catch (failure) { note(`varlighter: Binance 参考腿消息处理出错：${text(failure)}`, text(failure)); }
    };
    created.onerror = () => { if (socket === created && !closed) error = 'WebSocket 错误'; };
    created.onclose = () => { if (socket === created) drop('连接关闭'); };
  }
  function onMessage(raw: unknown): void {
    if (!isObject(raw)) return;
    if (raw.error !== undefined || (typeof raw.code === 'number' && typeof raw.msg === 'string')) {
      const reason = (isObject(raw.error) && typeof raw.error.msg === 'string' ? raw.error.msg : typeof raw.msg === 'string' ? raw.msg : JSON.stringify(raw.error)).slice(0, 160);
      note(`varlighter: Binance 参考腿行情流报错：${reason}`, reason);
      return;
    }
    const data = typeof raw.stream === 'string' && isObject(raw.data) ? raw.data : raw;
    if (data.e !== 'bookTicker' || typeof data.s !== 'string') return;
    const symbol = data.s.toUpperCase(), bid = price(data.b), ask = price(data.a);
    const list = symbolPairs.get(symbol);
    if (!list || bid === null || ask === null || ask < bid) return;
    const bidQty = qty(data.B), askQty = qty(data.A);
    judge(symbol, (bid + ask) / 2);
    if (!list.some(pair => verdicts.get(pair) === 'ok')) return;
    const last = tops.get(symbol);
    const monoAt = monoNow();
    if (last && last.bid === bid && last.ask === ask && !shouldRecordSamePriceQty(last, bidQty, askQty, monoAt)) return;
    const t = now();
    tops.set(symbol, { bid, ask, ...(bidQty !== null ? { bidQty } : {}), ...(askQty !== null ? { askQty } : {}), monoAt }); lastTickAt = t;
    // 撮合时间 T（没有用事件时间 E）随行录下（第 63 节）；是否可信由录制器按与本机时刻的差判断。
    const src = typeof data.T === 'number' ? data.T : typeof data.E === 'number' ? data.E : null;
    recorder.tick(BINANCE_LEG_PREFIX + symbol, bid, ask, t, bidQty, askQty, src);
  }
  /** 同代码不一定是同一个标的（美股代码与代币重名）：逐个配对核对，合约的中间价对不上这个配对任何一条腿的标记价就不给它录。标记价还没有时先不判。 */
  function judge(symbol: string, mid: number): void {
    const passed: (readonly [string, string])[] = [];
    let changed = false;
    for (const pair of symbolPairs.get(symbol) ?? []) {
      const candidate = candidates.get(pair)!;
      if (verdicts.has(pair) || !candidate.marks.length) continue;
      const ok = candidate.marks.some(mark => Math.abs(mid / mark - 1) <= BINANCE_REF_MAX_GAP);
      verdicts.set(pair, ok ? 'ok' : 'bad'); changed = true;
      if (ok) passed.push([pair, symbol]);
      else if (!rejected.has(`${pair}>${symbol}`)) {
        rejected.add(`${pair}>${symbol}`);
        log(`varlighter: Binance 合约 ${symbol} 的价格 ${mid} 与配对 ${pair} 的标记价相差超过 ${BINANCE_REF_MAX_GAP * 100}%，不录`);
      }
    }
    if (!changed) return;
    persist(passed);
    syncLegs();
    syncSocket();
  }
  /** 按当前目录给每个配对找候选合约：若显式指定 binanceSymbol 则直连；否则先按 A 腿代码，再按 B 腿代码（含别名与 1000 倍写法）。目录还没取到时没有候选。 */
  function resolve(): void {
    const next = new Map<string, Candidate>(), nextSymbolPairs = new Map<string, string[]>();
    if (index) for (const { pair, bases, binanceSymbol } of pairs) {
      const explicit = binanceSymbol?.trim().toUpperCase();
      if (explicit) {
        if (baseOf.has(explicit)) {
          const marks: number[] = [];
          for (const item of bases) if (item.mark !== null && Number.isFinite(item.mark) && item.mark > 0) marks.push(item.mark);
          next.set(pair, { symbol: explicit, marks });
          nextSymbolPairs.set(explicit, [...nextSymbolPairs.get(explicit) ?? [], pair]);
        }
        continue;
      }
      for (const base of bases) {
        const symbol = lookupWithVariants(base.symbol.toUpperCase(), index);
        if (!symbol) continue;
        const listed = baseOf.get(symbol) ?? '';
        const marks: number[] = [];
        // 合约按 1000 倍计价（如 1000PEPEUSDT）而腿不是时，标记价先乘到合约的单位再比；录下的是合约自己的价。
        for (const item of bases) if (item.mark !== null && Number.isFinite(item.mark) && item.mark > 0) marks.push(item.mark * unitOf(listed) / unitOf(item.symbol.toUpperCase()));
        next.set(pair, { symbol, marks });
        nextSymbolPairs.set(symbol, [...nextSymbolPairs.get(symbol) ?? [], pair]);
        break;
      }
    }
    for (const pair of [...verdicts.keys()]) if (next.get(pair)?.symbol !== candidates.get(pair)?.symbol) verdicts.delete(pair);
    candidates = next; symbolPairs = nextSymbolPairs;
    // 新加入的配对对应到已经在录的合约：用它当前的一档单独核一次，不沿用别的配对的结论。
    for (const [symbol, top] of [...tops]) if (symbolPairs.has(symbol)) judge(symbol, (top.bid + top.ask) / 2);
    const recording = new Set(okSymbols());
    for (const symbol of [...tops.keys()]) if (!recording.has(symbol)) tops.delete(symbol);
    syncLegs();
    syncSocket();
  }  async function loadCatalog(): Promise<void> {
    loading = true; nextCatalogAt = monoNow() + BINANCE_CATALOG_RETRY_MS;
    try {
      const raw = await readJson(fetchImpl, BINANCE_FAPI_EXCHANGE_INFO, anySignal([stop.signal], CATALOG_TIMEOUT_MS), CATALOG_MAX_BYTES, {});
      if (closed) return;
      const entries = parseBinanceExchangeInfo(raw);
      index = indexRefCatalog(entries);
      baseOf = new Map(entries.map(item => [item.symbol, item.baseAsset.toUpperCase()]));
      catalogAt = now(); nextCatalogAt = monoNow() + BINANCE_CATALOG_TTL_MS;
      if (error?.startsWith(CATALOG_ERROR)) error = null;
      for (const [pair, verdict] of [...verdicts]) if (verdict === 'bad') verdicts.delete(pair);
      resolve();
    } catch (failure) {
      if (!closed) note(`varlighter: Binance 合约目录没有取到：${text(failure)}`, CATALOG_ERROR + text(failure));
    } finally { loading = false; }
  }
  const wantCatalog = (): void => { if (!closed && pairs.length && !loading && monoNow() >= nextCatalogAt) void loadCatalog(); };

  return {
    /** 在录的配对变了：重新对应合约，增减订阅。 */
    setPairs(next: readonly BinanceRefPair[]): void {
      if (closed) return;
      try { pairs = next; resolve(); wantCatalog(); }
      catch (failure) { note(`varlighter: Binance 参考腿的配对没有更新：${text(failure)}`, text(failure)); }
    },
    /** 写入端每秒调用：目录刷新、连接超时与保活、重连，再把缓冲落库。 */
    tick(): void {
      if (closed) return;
      try {
        const m = monoNow();
        wantCatalog();
        if (socket && connected && m - lastMessageAt > SILENCE_MS) drop('长时间没有消息');
        else if (socket && !connected && m - connectingAt > CONNECT_TIMEOUT_MS) drop('连接超时');
        else if (socket && connected && m - lastKeepalive >= KEEPALIVE_MS) { lastKeepalive = m; send({ method: 'LIST_SUBSCRIPTIONS', id: ++reqId }); }
        if (!socket) syncSocket();
        if (m - refsSavedAt >= BINANCE_REFS_REFRESH_MS) { refsSavedAt = m; persist(okRefs()); }
      } catch (failure) { note(`varlighter: Binance 参考腿维护出错：${text(failure)}`, text(failure)); }
      recorder.flush(now());
    },
    status(): BinanceTickStats {
      const record = recorder.status();
      return { pairs: pairs.length, matched: okRefs().length, symbols: okSymbols().length, connected, written: record.written, dropped: record.dropped,
        lastTickAt, catalogAt, error: error ?? record.error };
    },
    close(): void {
      if (closed) return;
      closed = true;
      stop.abort();
      void recorder.close(now());
      drop(null);
    },
  };
}
export type BinanceTickFeed = ReturnType<typeof createBinanceTickFeed>;
