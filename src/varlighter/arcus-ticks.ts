// 逐笔录制里的 Arcus 参考腿（docs/dexspread.md 第 48 节）：按在录配对的标的代码找到 Arcus 在线永续合约，
// 订阅公开 WebSocket bbo，一档价格变化交给与两腿相同的录制缓冲（断点、关键帧、游标），写进 ticks.sqlite。
// 正式运行时跑在录制工作线程里，不占实盘主线程；只用公开只读行情接口。
import { anySignal } from '../any-signal.mjs';
import type { BinanceRefPair, BinanceTickStats } from './binance-ticks.ts';
import { CONNECT_TIMEOUT_MS, readJson, type Connect, type FetchLike, type SocketLike } from './feeds.ts';
import { indexRefCatalog, lookupWithVariants } from './lead.ts';
import type { TickRecorder, TopQuote } from './recorder.ts';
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

const CATALOG_ERROR = '市场目录：', CATALOG_TIMEOUT_MS = 10_000, CATALOG_MAX_BYTES = 8_000_000;
const KEEPALIVE_MS = 45_000, SILENCE_MS = 90_000, LOG_MS = 600_000;
const SYMBOL_RE = /^[A-Z0-9._-]{1,36}$/;
const BASE_RE = /^[A-Z0-9._-]{1,24}$/;
const QUOTES = new Set(['USD', 'USDT', 'USDC']);

export type ArcusRefPair = BinanceRefPair;
export type ArcusTickStats = BinanceTickStats;
export interface ArcusTickFeedOptions {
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
const sidePrice = (side: unknown): number | null => isObject(side) ? price(side.price) : null;
const text = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 200);

interface Candidate { symbol: string; /** 换到 Arcus 合约计价单位后的各腿标记价。 */ marks: number[] }

/** 解析 Arcus 公开 `GET /v1/markets`：仅收录 ONLINE 状态的 USD/USDT/USDC 永续合约。 */
export function parseArcusMarkets(raw: unknown): LeadRefCatalogEntry[] {
  if (!isObject(raw) || !Array.isArray(raw.markets)) throw new Error('Arcus 市场目录格式无效');
  const seen = new Map<string, LeadRefCatalogEntry>();
  for (const item of raw.markets) {
    if (!isObject(item)) continue;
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

export function createArcusTickFeed({ connect, fetchImpl, now, monoNow, log, recorder, saveRefs }: ArcusTickFeedOptions) {
  let pairs: readonly ArcusRefPair[] = [];
  let index: Map<string, string> | null = null, baseOf = new Map<string, string>(), catalogAt: number | null = null, nextCatalogAt = -Infinity, loading = false;
  /** 配对 → 候选合约与标记价；候选合约 → 对应到它的配对。 */
  let candidates = new Map<string, Candidate>(), symbolPairs = new Map<string, string[]>();
  /** 按配对记的核价结论：合约有一档时各配对用自己的标记价核一次，ok 的才算对上；bad 的等下一次目录刷新再试。合约至少有一个 ok 的配对才录。 */
  const verdicts = new Map<string, 'ok' | 'bad'>(), tops = new Map<string, TopQuote>(), rejected = new Set<string>();
  let socket: SocketLike | null = null, connected = false, subscribed = new Set<string>();
  let attempt = 0, retryAt = -Infinity, connectingAt = 0, lastMessageAt = 0, lastKeepalive = 0;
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
    recorder.setLegs(new Map(okSymbols().map(symbol => [ARCUS_LEG_PREFIX + symbol, () => connected ? tops.get(symbol) ?? null : null])));
  };
  function persist(rows: readonly (readonly [pair: string, symbol: string])[]): void {
    if (!rows.length) return;
    try { saveRefs(rows.map(([pair, symbol]) => ({ pair, leg: ARCUS_LEG_PREFIX + symbol })), now()); }
    catch (failure) { note(`varlighter: Arcus 参考腿的配对对应关系没有写进录制库：${text(failure)}`, text(failure)); }
  }

  function send(payload: unknown): void {
    try { if (socket?.readyState === 1) socket.send(JSON.stringify(payload)); } catch { /* 连接正在关闭，由 onclose 重连 */ }
  }
  function drop(reason: string | null): void {
    const current = socket;
    if (reason !== null) for (const symbol of tops.keys()) recorder.markGap(ARCUS_LEG_PREFIX + symbol);
    socket = null; connected = false; subscribed = new Set(); tops.clear();
    if (current) {
      current.onopen = current.onmessage = current.onclose = current.onerror = null;
      try { current.close(); } catch { /* 已关闭 */ }
    }
    if (reason !== null) {
      retryAt = monoNow() + Math.min(30_000, 1_000 * 2 ** Math.min(attempt++, 5));
      note(`varlighter: Arcus 参考腿行情流断开：${reason}`, reason);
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
    for (const symbol of add) send({ type: 'subscribe', channel: 'bbo', id: symbol });
    for (const symbol of remove) send({ type: 'unsubscribe', channel: 'bbo', id: symbol });
    subscribed = new Set(wanted);
  }
  function open(): void {
    let created: SocketLike;
    try { created = connect(ARCUS_WS_URL); }
    catch (failure) { drop(text(failure)); return; }
    socket = created; connectingAt = monoNow();
    created.onopen = () => {
      if (socket !== created || closed) return;
      connected = true; attempt = 0; error = null;
      lastMessageAt = lastKeepalive = monoNow();
      try { syncSocket(); } catch (failure) { note(`varlighter: Arcus 参考腿订阅失败：${text(failure)}`, text(failure)); }
    };
    created.onmessage = event => {
      if (socket !== created || closed || typeof event.data !== 'string') return;
      lastMessageAt = monoNow();
      try { onMessage(JSON.parse(event.data) as unknown); }
      catch (failure) { note(`varlighter: Arcus 参考腿消息处理出错：${text(failure)}`, text(failure)); }
    };
    created.onerror = () => { if (socket === created && !closed) error = 'WebSocket 错误'; };
    created.onclose = () => { if (socket === created) drop('连接关闭'); };
  }
  function onMessage(raw: unknown): void {
    if (!isObject(raw)) return;
    if (raw.type === 'error') {
      const reason = (typeof raw.message === 'string'
        ? raw.message
        : isObject(raw.error) && typeof raw.error.message === 'string' ? raw.error.message : JSON.stringify(raw.message ?? raw.error ?? '未知错误')).slice(0, 160);
      note(`varlighter: Arcus 参考腿行情流报错：${reason}`, reason);
      return;
    }
    if ((raw.type !== 'subscribed' && raw.type !== 'channel_data') || raw.channel !== 'bbo' || typeof raw.id !== 'string' || !isObject(raw.contents)) return;
    const symbol = raw.id.toUpperCase();
    const list = symbolPairs.get(symbol);
    if (!list) return;
    const bid = sidePrice(raw.contents.bestBid), ask = sidePrice(raw.contents.bestAsk);
    if (bid === null || ask === null || ask < bid) {
      if (tops.delete(symbol)) recorder.gap(ARCUS_LEG_PREFIX + symbol, now());
      return;
    }
    judge(symbol, (bid + ask) / 2);
    if (!list.some(pair => verdicts.get(pair) === 'ok')) return;
    const last = tops.get(symbol);
    if (last && last.bid === bid && last.ask === ask) return;
    const t = now();
    tops.set(symbol, { bid, ask }); lastTickAt = t;
    recorder.tick(ARCUS_LEG_PREFIX + symbol, bid, ask, t);
  }
  /** 同代码不一定是同一个标的：逐个配对核对，合约的中间价对不上这个配对任何一条腿的标记价就不给它录。标记价还没有时先不判。 */
  function judge(symbol: string, mid: number): void {
    const passed: (readonly [string, string])[] = [];
    let changed = false;
    for (const pair of symbolPairs.get(symbol) ?? []) {
      const candidate = candidates.get(pair)!;
      if (verdicts.has(pair) || !candidate.marks.length) continue;
      const ok = candidate.marks.some(mark => Math.abs(mid / mark - 1) <= ARCUS_REF_MAX_GAP);
      verdicts.set(pair, ok ? 'ok' : 'bad'); changed = true;
      if (ok) passed.push([pair, symbol]);
      else if (!rejected.has(`${pair}>${symbol}`)) {
        rejected.add(`${pair}>${symbol}`);
        log(`varlighter: Arcus 合约 ${symbol} 的价格 ${mid} 与配对 ${pair} 的标记价相差超过 ${ARCUS_REF_MAX_GAP * 100}%，不录`);
      }
    }
    if (!changed) return;
    persist(passed);
    syncLegs();
    syncSocket();
  }
  /** 按当前目录给每个配对找候选合约：先按 A 腿代码，再按 B 腿代码（含别名与 1000/K 前缀写法）。目录还没取到时没有候选。 */
  function resolve(): void {
    const next = new Map<string, Candidate>(), nextSymbolPairs = new Map<string, string[]>();
    if (index) for (const { pair, bases } of pairs) {
      for (const base of bases) {
        const symbol = lookupArcusMarket(base.symbol.toUpperCase(), index);
        if (!symbol) continue;
        const listed = (baseOf.get(symbol) ?? '').toUpperCase();
        next.set(pair, { symbol, marks: scaledMarks(listed, bases) });
        nextSymbolPairs.set(symbol, [...nextSymbolPairs.get(symbol) ?? [], pair]);
        break;
      }
    }
    for (const pair of [...verdicts.keys()]) if (next.get(pair)?.symbol !== candidates.get(pair)?.symbol) verdicts.delete(pair);
    candidates = next; symbolPairs = nextSymbolPairs;
    for (const [symbol, top] of [...tops]) if (symbolPairs.has(symbol)) judge(symbol, (top.bid + top.ask) / 2);
    const recording = new Set(okSymbols());
    for (const symbol of [...tops.keys()]) if (!recording.has(symbol)) tops.delete(symbol);
    syncLegs();
    syncSocket();
  }
  async function loadCatalog(): Promise<void> {
    loading = true; nextCatalogAt = monoNow() + ARCUS_CATALOG_RETRY_MS;
    try {
      const raw = await readJson(fetchImpl, ARCUS_MARKETS_URL, anySignal([stop.signal], CATALOG_TIMEOUT_MS), CATALOG_MAX_BYTES, {});
      if (closed) return;
      const entries = parseArcusMarkets(raw);
      index = indexRefCatalog(entries);
      baseOf = new Map(entries.map(item => [item.symbol, item.baseAsset.toUpperCase()]));
      catalogAt = now(); nextCatalogAt = monoNow() + ARCUS_CATALOG_TTL_MS;
      if (error?.startsWith(CATALOG_ERROR)) error = null;
      for (const [pair, verdict] of [...verdicts]) if (verdict === 'bad') verdicts.delete(pair);
      resolve();
    } catch (failure) {
      if (!closed) note(`varlighter: Arcus 市场目录没有取到：${text(failure)}`, CATALOG_ERROR + text(failure));
    } finally { loading = false; }
  }
  const wantCatalog = (): void => { if (!closed && pairs.length && !loading && monoNow() >= nextCatalogAt) void loadCatalog(); };

  return {
    /** 在录的配对变了：重新对应合约，增减订阅。 */
    setPairs(next: readonly ArcusRefPair[]): void {
      if (closed) return;
      try { pairs = next; resolve(); wantCatalog(); }
      catch (failure) { note(`varlighter: Arcus 参考腿的配对没有更新：${text(failure)}`, text(failure)); }
    },
    /** 写入端每秒调用：目录刷新、连接超时与保活、重连，再把缓冲落库。 */
    tick(): void {
      if (closed) return;
      try {
        const m = monoNow();
        wantCatalog();
        if (socket && connected && m - lastMessageAt > SILENCE_MS) drop('长时间没有消息');
        else if (socket && !connected && m - connectingAt > CONNECT_TIMEOUT_MS) drop('连接超时');
        else if (socket && connected && m - lastKeepalive >= KEEPALIVE_MS) { lastKeepalive = m; send({ type: 'ping' }); }
        if (!socket) syncSocket();
        if (m - refsSavedAt >= ARCUS_REFS_REFRESH_MS) { refsSavedAt = m; persist(okRefs()); }
      } catch (failure) { note(`varlighter: Arcus 参考腿维护出错：${text(failure)}`, text(failure)); }
      recorder.flush(now());
    },
    status(): ArcusTickStats {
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
export type ArcusTickFeed = ReturnType<typeof createArcusTickFeed>;
