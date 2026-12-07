// 逐笔录制里的参考腿公共调度骨架（Arcus / Binance 共享）：
// 目录周期刷新与失败退避、配对候选解析与标记价核对、WS 建连/保活/静默超时/指数退避重连、
// 增减订阅同步、一档去重与断点录制、配对对应关系定期落库与停机清理。
import { anySignal } from '../any-signal.mjs';
import { CONNECT_TIMEOUT_MS, readJson, type Connect, type FetchLike, type SocketLike } from './feeds.ts';
import { indexRefCatalog } from './lead.ts';
import type { TickRecorder, TopQuote } from './recorder.ts';
import type { LeadRefCatalogEntry } from './views.ts';

const CATALOG_TIMEOUT_MS = 10_000, CATALOG_MAX_BYTES = 8_000_000;
const KEEPALIVE_MS = 45_000, SILENCE_MS = 90_000, LOG_MS = 600_000;

/** 一个在录的配对：两条腿的代码与目录里的标记价。 */
export interface RefPair { pair: string; bases: { symbol: string; mark: number | null }[]; binanceSymbol?: string }
/** 状态视图里的参考腿状态（写入端启动以来，只在内存）。 */
export interface RefTickStats {
  /** 在录的配对数、其中已经对上并核过价的配对数、在录的合约数。 */
  pairs: number; matched: number; symbols: number; connected: boolean; written: number; dropped: number;
  lastTickAt: number | null; catalogAt: number | null; error: string | null;
  /** 工作线程发送状态的时刻。行情不变也每分钟回报，旧服务没有此项。 */ reportedAt?: number;
}
export interface RefTickFeedOptions {
  connect: Connect; fetchImpl: FetchLike; now: () => number; monoNow: () => number; log: (line: string) => void;
  /** 这条腿自己的录制缓冲，写入端直接落库。 */ recorder: TickRecorder;
  saveRefs: (rows: readonly { pair: string; leg: string }[], t: number) => void;
}
export interface RefCandidate { symbol: string; /** 换到合约计价单位后的各腿标记价。 */ marks: number[] }
export type RefTopQuote = TopQuote & { monoAt: number };
export type ParsedRefMessage =
  | { kind: 'error'; reason: string }
  | { kind: 'gap'; symbol: string }
  | { kind: 'quote'; symbol: string; bid: number; ask: number; bidQty?: number | null; askQty?: number | null; src?: number | null };

export interface RefTickFeedAdapter {
  sourceName: string; catalogLabel: string; legPrefix: string; wsUrl: string; catalogUrl: string;
  catalogTtlMs: number; catalogRetryMs: number; refsRefreshMs: number; maxGap: number;
  parseCatalog: (raw: unknown) => LeadRefCatalogEntry[];
  resolvePair: (pair: RefPair, index: ReadonlyMap<string, string>, baseOf: ReadonlyMap<string, string>) => RefCandidate | null;
  syncSubscriptions: (add: readonly string[], remove: readonly string[], send: (payload: unknown) => void) => void;
  sendKeepalive: (send: (payload: unknown) => void) => void;
  parseMessage: (raw: unknown) => ParsedRefMessage | null;
  shouldRecordSamePrice?: (last: RefTopQuote, bidQty: number | null, askQty: number | null, monoAt: number) => boolean;
}

export const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
export const parsePositivePrice = (value: unknown): number | null => {
  if (typeof value !== 'string' || value.length > 40 || value.trim() === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
};
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 200);

export function createRefTickFeed({ connect, fetchImpl, now, monoNow, log, recorder, saveRefs }: RefTickFeedOptions, adapter: RefTickFeedAdapter) {
  const catalogErrorPrefix = `${adapter.catalogLabel}：`;
  let pairs: readonly RefPair[] = [];
  let index: Map<string, string> | null = null, baseOf = new Map<string, string>(), catalogAt: number | null = null, nextCatalogAt = -Infinity, loading = false;
  let candidates = new Map<string, RefCandidate>(), symbolPairs = new Map<string, string[]>();
  const verdicts = new Map<string, 'ok' | 'bad'>(), tops = new Map<string, RefTopQuote>(), rejected = new Set<string>();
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
  const syncLegs = (): void => { recorder.setLegs(new Map(okSymbols().map(symbol => [adapter.legPrefix + symbol, () => connected ? tops.get(symbol) ?? null : null]))); };
  function persist(rows: readonly (readonly [pair: string, symbol: string])[]): void {
    if (!rows.length) return;
    try { saveRefs(rows.map(([pair, symbol]) => ({ pair, leg: adapter.legPrefix + symbol })), now()); }
    catch (failure) { note(`varlighter: ${adapter.sourceName} 参考腿的配对对应关系没有写进录制库：${errorText(failure)}`, errorText(failure)); }
  }
  function send(payload: unknown): void {
    try { if (socket?.readyState === 1) socket.send(JSON.stringify(payload)); } catch { /* 连接正在关闭，由 onclose 重连 */ }
  }
  function drop(reason: string | null): void {
    const current = socket;
    if (reason !== null) for (const symbol of tops.keys()) recorder.markGap(adapter.legPrefix + symbol);
    socket = null; connected = false; subscribed = new Set(); tops.clear();
    if (current) {
      current.onopen = current.onmessage = current.onclose = current.onerror = null;
      try { current.close(); } catch { /* 已关闭 */ }
    }
    if (reason !== null) {
      retryAt = monoNow() + Math.min(30_000, 1_000 * 2 ** Math.min(attempt++, 5));
      note(`varlighter: ${adapter.sourceName} 参考腿行情流断开：${reason}`, reason);
    }
  }
  function syncSocket(): void {
    if (closed) return;
    const wanted = [...symbolPairs].filter(([, list]) => list.some(pair => verdicts.get(pair) !== 'bad')).map(([symbol]) => symbol);
    if (!wanted.length) { if (socket) drop(null); return; }
    if (!socket) { if (monoNow() >= retryAt) open(); return; }
    if (!connected) return;
    adapter.syncSubscriptions(wanted.filter(symbol => !subscribed.has(symbol)), [...subscribed].filter(symbol => !wanted.includes(symbol)), send);
    subscribed = new Set(wanted);
  }
  function open(): void {
    let created: SocketLike;
    try { created = connect(adapter.wsUrl); }
    catch (failure) { drop(errorText(failure)); return; }
    socket = created; connectingAt = monoNow();
    created.onopen = () => {
      if (socket !== created || closed) return;
      connected = true; attempt = 0; error = null;
      lastMessageAt = lastKeepalive = monoNow();
      try { syncSocket(); } catch (failure) { note(`varlighter: ${adapter.sourceName} 参考腿订阅失败：${errorText(failure)}`, errorText(failure)); }
    };
    created.onmessage = event => {
      if (socket !== created || closed || typeof event.data !== 'string') return;
      lastMessageAt = monoNow();
      try { onMessage(JSON.parse(event.data) as unknown); }
      catch (failure) { note(`varlighter: ${adapter.sourceName} 参考腿消息处理出错：${errorText(failure)}`, errorText(failure)); }
    };
    created.onerror = () => { if (socket === created && !closed) error = 'WebSocket 错误'; };
    created.onclose = () => { if (socket === created) drop('连接关闭'); };
  }
  function onMessage(raw: unknown): void {
    const parsed = adapter.parseMessage(raw);
    if (!parsed) return;
    if (parsed.kind === 'error') { note(`varlighter: ${adapter.sourceName} 参考腿行情流报错：${parsed.reason}`, parsed.reason); return; }
    const list = symbolPairs.get(parsed.symbol);
    if (!list) return;
    if (parsed.kind === 'gap') { if (tops.delete(parsed.symbol)) recorder.gap(adapter.legPrefix + parsed.symbol, now()); return; }
    const { symbol, bid, ask, bidQty, askQty, src } = parsed;
    judge(symbol, (bid + ask) / 2);
    if (!list.some(pair => verdicts.get(pair) === 'ok')) return;
    const last = tops.get(symbol), monoAt = monoNow();
    if (last && last.bid === bid && last.ask === ask && !(adapter.shouldRecordSamePrice?.(last, bidQty ?? null, askQty ?? null, monoAt) ?? false)) return;
    const t = now();
    tops.set(symbol, { bid, ask, ...(bidQty !== null && bidQty !== undefined ? { bidQty } : {}), ...(askQty !== null && askQty !== undefined ? { askQty } : {}), monoAt });
    lastTickAt = t;
    if (bidQty !== undefined || askQty !== undefined || src !== undefined) recorder.tick(adapter.legPrefix + symbol, bid, ask, t, bidQty ?? null, askQty ?? null, src ?? null);
    else recorder.tick(adapter.legPrefix + symbol, bid, ask, t);
  }
  function judge(symbol: string, mid: number): void {
    const passed: (readonly [string, string])[] = [];
    let changed = false;
    for (const pair of symbolPairs.get(symbol) ?? []) {
      const candidate = candidates.get(pair)!;
      if (verdicts.has(pair) || !candidate.marks.length) continue;
      const ok = candidate.marks.some(mark => Math.abs(mid / mark - 1) <= adapter.maxGap);
      verdicts.set(pair, ok ? 'ok' : 'bad'); changed = true;
      if (ok) passed.push([pair, symbol]);
      else if (!rejected.has(`${pair}>${symbol}`)) {
        rejected.add(`${pair}>${symbol}`);
        log(`varlighter: ${adapter.sourceName} 合约 ${symbol} 的价格 ${mid} 与配对 ${pair} 的标记价相差超过 ${adapter.maxGap * 100}%，不录`);
      }
    }
    if (!changed) return;
    persist(passed); syncLegs(); syncSocket();
  }
  function resolve(): void {
    const next = new Map<string, RefCandidate>(), nextSymbolPairs = new Map<string, string[]>();
    if (index) for (const item of pairs) {
      const found = adapter.resolvePair(item, index, baseOf);
      if (!found) continue;
      next.set(item.pair, found);
      nextSymbolPairs.set(found.symbol, [...nextSymbolPairs.get(found.symbol) ?? [], item.pair]);
    }
    for (const pair of [...verdicts.keys()]) if (next.get(pair)?.symbol !== candidates.get(pair)?.symbol) verdicts.delete(pair);
    candidates = next; symbolPairs = nextSymbolPairs;
    for (const [symbol, top] of [...tops]) if (symbolPairs.has(symbol)) judge(symbol, (top.bid + top.ask) / 2);
    const recording = new Set(okSymbols());
    for (const symbol of [...tops.keys()]) if (!recording.has(symbol)) tops.delete(symbol);
    syncLegs(); syncSocket();
  }
  async function loadCatalog(): Promise<void> {
    loading = true; nextCatalogAt = monoNow() + adapter.catalogRetryMs;
    try {
      const raw = await readJson(fetchImpl, adapter.catalogUrl, anySignal([stop.signal], CATALOG_TIMEOUT_MS), CATALOG_MAX_BYTES, {});
      if (closed) return;
      const entries = adapter.parseCatalog(raw);
      index = indexRefCatalog(entries);
      baseOf = new Map(entries.map(item => [item.symbol, item.baseAsset.toUpperCase()]));
      catalogAt = now(); nextCatalogAt = monoNow() + adapter.catalogTtlMs;
      if (error?.startsWith(catalogErrorPrefix)) error = null;
      for (const [pair, verdict] of [...verdicts]) if (verdict === 'bad') verdicts.delete(pair);
      resolve();
    } catch (failure) {
      if (!closed) note(`varlighter: ${adapter.sourceName} ${adapter.catalogLabel}没有取到：${errorText(failure)}`, catalogErrorPrefix + errorText(failure));
    } finally { loading = false; }
  }
  const wantCatalog = (): void => { if (!closed && pairs.length && !loading && monoNow() >= nextCatalogAt) void loadCatalog(); };

  return {
    setPairs(next: readonly RefPair[]): void {
      if (closed) return;
      try { pairs = next; resolve(); wantCatalog(); }
      catch (failure) { note(`varlighter: ${adapter.sourceName} 参考腿的配对没有更新：${errorText(failure)}`, errorText(failure)); }
    },
    tick(): void {
      if (closed) return;
      try {
        const m = monoNow();
        wantCatalog();
        if (socket && connected && m - lastMessageAt > SILENCE_MS) drop('长时间没有消息');
        else if (socket && !connected && m - connectingAt > CONNECT_TIMEOUT_MS) drop('连接超时');
        else if (socket && connected && m - lastKeepalive >= KEEPALIVE_MS) { lastKeepalive = m; adapter.sendKeepalive(send); }
        if (!socket) syncSocket();
        if (m - refsSavedAt >= adapter.refsRefreshMs) { refsSavedAt = m; persist(okRefs()); }
      } catch (failure) { note(`varlighter: ${adapter.sourceName} 参考腿维护出错：${errorText(failure)}`, errorText(failure)); }
      recorder.flush(now());
    },
    status(): RefTickStats {
      const record = recorder.status();
      return { pairs: pairs.length, matched: okRefs().length, symbols: okSymbols().length, connected, written: record.written, dropped: record.dropped,
        lastTickAt, catalogAt, error: error ?? record.error };
    },
    close(): void {
      if (closed) return;
      closed = true; stop.abort(); void recorder.close(now()); drop(null);
    },
  };
}
