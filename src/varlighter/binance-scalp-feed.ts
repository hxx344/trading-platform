// 剥头皮专用 Binance 美股 U 本位永续行情源（docs/dexspread.md 第 49 节）：
// - 严格只收 Binance `fapi/v1/exchangeInfo` 中状态 TRADING、contractType === 'TRADIFI_PERPETUAL'、
//   underlyingType === 'EQUITY' 且计价与保证金同为 USDT/USDC（优先 USDT）的美股永续合约；
// - 单连接复用 `wss://fstream.binance.com/public/ws` 的 `<symbol>@bookTicker`（45s LIST_SUBSCRIPTIONS 保活、90s 静默重连）；
// - 维护有界 120s 历史与断档区间分段，供剥头皮实时评估、候选视图及逐笔录制共享；始终使用 anySignal（L206）。
import { anySignal } from '../any-signal.mjs';
import { CONNECT_TIMEOUT_MS, TOP_MAX_AGE_MS, readJson, type Connect, type FetchLike, type SocketLike } from './feeds.ts';
import { createLatencyWindow, type LatencyDist } from './latency-window.ts';
import { BINANCE_FAPI_EXCHANGE_INFO, BINANCE_FSTREAM_WS, parseBinanceExchangeInfo } from './lead.ts';
import { KNOWN_KINDS, type MarketSpec } from './model.ts';
import type { TopQuote } from './recorder.ts';
import type { LeadRefCatalogEntry } from './views.ts';

export const SCALP_LEAD_CATALOG_TTL_MS = 10 * 60_000;
export const SCALP_LEAD_CATALOG_RETRY_MS = 30_000;
export const SCALP_LEAD_TOP_MAX_AGE_MS = TOP_MAX_AGE_MS;
const CATALOG_TIMEOUT_MS = 10_000;
const CATALOG_MAX_BYTES = 8 * 1024 * 1024;
const KEEPALIVE_MS = 45_000;
const SILENCE_MS = 90_000;
const SUBSCRIBE_CHUNK = 50;
const HISTORY_MS = 120_000;
const STREAM_GAP_MS = 5_000;
const LIVE_SLACK_MS = 1_000;
const BASE_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 30_000;
export const BINANCE_FAPI_TIME = 'https://fapi.binance.com/fapi/v1/time';
export const SCALP_LEAD_LAG_WINDOW_MS = 5 * 60_000;
const LAG_SAMPLES = 4096;
/** 交易所时刻与本机相差超过这么多按脏数据丢弃，不进统计。 */
const LAG_MAX_ABS_MS = 10 * 60_000;
export const SCALP_LEAD_CLOCK_PROBE_MS = 60_000;
const CLOCK_TIMEOUT_MS = 5_000;
const CLOCK_KEEP = 10;
const EXCLUDED_SUBTYPE_RE = /pre.?launch|pre.?market|pre.?ipo|commodit|forex|index|indices/i;
const QUOTE_PRIORITY = (quote: string) => quote === 'USDT' ? 0 : quote === 'USDC' ? 1 : 9;

export interface ScalpTarget {
  pairKey: string;
  binanceSymbol: string;
  entropySymbol: string;
  entropyCoin: string;
  baseAsset: string;
  quoteAsset: string;
}

export interface TimedTopQuote extends TopQuote {
  at: number;
}

/**
 * Binance 行情到达延迟（docs/dexspread.md 第 55 节）：rawMs 是本机接收时刻减消息里的交易所时刻（撮合时刻 T，没有就用事件时刻 E），
 * 含两边时钟的偏差；clock.offsetMs 是 Binance 时钟减本机时钟（取最近几次探测里往返最短的一次，误差不超过 rttMs 的一半），
 * adjustedMs = rawMs + offsetMs 是扣掉时钟偏差后的到达延迟。探测不到时钟时 clock、adjustedMs 为 null。
 */
export interface BinanceScalpFeedLag {
  windowMs: number;
  rawMs: LatencyDist;
  clock: { offsetMs: number; rttMs: number; at: number } | null;
  clockError: string | null;
  adjustedMs: { p50: number; p90: number } | null;
}

export interface BinanceScalpFeedStatus {
  catalogAt: number | null;
  catalogOkAt: number | null;
  catalogError: string | null;
  connected: boolean;
  lastMessageAt: number | null;
  reconnects: number;
  lastError: string | null;
  targetCount: number;
  subscribedCount: number;
  lag: BinanceScalpFeedLag;
}

export interface BinanceScalpFeedOptions {
  fetchImpl: FetchLike;
  connect: Connect;
  now: () => number;
  monoNow?: () => number;
  stopSignal: AbortSignal;
  onTick?: (pairKey: string, binanceSymbol: string, top: TimedTopQuote, nowMs: number) => void;
  onTargetsChanged?: (targets: readonly ScalpTarget[]) => void;
  log?: (line: string) => void;
  exchangeInfoUrl?: string;
  wsUrl?: string;
  timeUrl?: string;
}

interface StreamSegment {
  start: number;
  end: number | null;
  noMerge?: boolean;
}

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const positive = (value: unknown): number | null => {
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? value : null;
  if (typeof value !== 'string' || value.length > 40 || value.trim() === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
};
const cleanTickerKey = (symbol: string): string => symbol.toUpperCase().replace(/[._-]/g, '');
const cleanText = (error: unknown): string => (error instanceof Error ? error.message : String(error)).slice(0, 200);
const isExcludedKind = (symbol: string): boolean => {
  const kind = KNOWN_KINDS[symbol] ?? KNOWN_KINDS[symbol.toUpperCase()];
  return kind === 'crypto' || kind === 'commodity' || kind === 'metal';
};

/** 仅放行 Binance TRADIFI_PERPETUAL + underlyingType === 'EQUITY' 的美股 U 本位永续，拒绝加密/港韩A/商品/外汇/盘前合约。 */
export function isBinanceUsEquityPerp(entry: LeadRefCatalogEntry): boolean {
  if (entry.contractType !== 'TRADIFI_PERPETUAL') return false;
  if (entry.underlyingType?.trim().toUpperCase() !== 'EQUITY') return false;
  if (entry.quoteAsset !== 'USDT' && entry.quoteAsset !== 'USDC') return false;
  if (entry.underlyingSubType?.some(sub => EXCLUDED_SUBTYPE_RE.test(sub))) return false;
  return true;
}

/** 把合规 Binance 美股永续目录与当前 Entropy（io:*）市场按标的代码对齐；USDT 优先，仅允许精确匹配或唯一去分隔符匹配。 */
export function matchBinanceUsEquityCatalog(
  catalog: readonly LeadRefCatalogEntry[],
  entropyMarkets: readonly MarketSpec[],
): ScalpTarget[] {
  const eligible = catalog
    .filter(isBinanceUsEquityPerp)
    .filter(entry => !isExcludedKind(entry.baseAsset))
    .sort((a, b) => QUOTE_PRIORITY(a.quoteAsset) - QUOTE_PRIORITY(b.quoteAsset) || a.symbol.localeCompare(b.symbol));
  if (!eligible.length || !entropyMarkets.length) return [];

  const exactByBase = new Map<string, LeadRefCatalogEntry>();
  const normalizedGroups = new Map<string, LeadRefCatalogEntry[]>();
  for (const entry of eligible) {
    const baseUpper = entry.baseAsset.toUpperCase();
    if (!exactByBase.has(baseUpper)) exactByBase.set(baseUpper, entry);
    const cleaned = cleanTickerKey(baseUpper);
    const list = normalizedGroups.get(cleaned) ?? [];
    list.push(entry);
    normalizedGroups.set(cleaned, list);
  }

  const entropyCleanCounts = new Map<string, number>();
  for (const market of entropyMarkets) {
    const k = cleanTickerKey(market.symbol);
    entropyCleanCounts.set(k, (entropyCleanCounts.get(k) ?? 0) + 1);
  }

  const matched: ScalpTarget[] = [];
  const usedPairs = new Set<string>();
  for (const market of entropyMarkets) {
    if (market.venue !== 'entropy') continue;
    const upperSym = market.symbol.toUpperCase();
    if (isExcludedKind(upperSym) || isExcludedKind(market.symbol)) continue;
    let chosen = exactByBase.get(upperSym);
    if (!chosen) {
      const cleaned = cleanTickerKey(upperSym);
      if ((entropyCleanCounts.get(cleaned) ?? 0) === 1) {
        const candidates = normalizedGroups.get(cleaned) ?? [];
        const uniqueBases = new Set(candidates.map(c => c.baseAsset.toUpperCase()));
        if (uniqueBases.size === 1) chosen = candidates[0];
      }
    }
    if (!chosen) continue;
    const pairKey = `binance:${chosen.symbol}|entropy:${market.symbol}`;
    if (usedPairs.has(pairKey)) continue;
    usedPairs.add(pairKey);
    matched.push({
      pairKey,
      binanceSymbol: chosen.symbol,
      entropySymbol: market.symbol,
      entropyCoin: market.coin ?? `io:${market.symbol}`,
      baseAsset: chosen.baseAsset,
      quoteAsset: chosen.quoteAsset,
    });
  }
  return matched.sort((a, b) => a.pairKey < b.pairKey ? -1 : a.pairKey > b.pairKey ? 1 : 0);
}

export function createBinanceScalpFeed(options: BinanceScalpFeedOptions) {
  const { fetchImpl, connect, now, stopSignal, onTick, onTargetsChanged, log = () => {} } = options;
  const monoNow = options.monoNow ?? now;
  const exchangeInfoUrl = options.exchangeInfoUrl ?? BINANCE_FAPI_EXCHANGE_INFO;
  const wsUrl = options.wsUrl ?? BINANCE_FSTREAM_WS;
  const timeUrl = options.timeUrl ?? BINANCE_FAPI_TIME;

  let started = false;
  let closed = false;
  let catalog: LeadRefCatalogEntry[] = [];
  let catalogAt: number | null = null;
  let catalogOkAt: number | null = null;
  let catalogAttemptAt = -Infinity;
  let catalogError: string | null = null;
  let inFlightCatalog: Promise<void> | null = null;

  let entropyMarkets: readonly MarketSpec[] = [];
  let currentTargets: ScalpTarget[] = [];
  let byPair = new Map<string, ScalpTarget>();
  let pairsByBinance = new Map<string, ScalpTarget[]>();

  let socket: SocketLike | null = null;
  let connected = false;
  let connectingMono: number | null = null;
  let lastMessageAt: number | null = null;
  let lastMessageMono: number | null = null;
  let lastKeepaliveMono = 0;
  let reconnects = 0;
  let attempt = 0;
  let retryAtMono = -Infinity;
  let lastError: string | null = null;
  let reqId = 0;
  let subscribed = new Set<string>();
  let timer: ReturnType<typeof setInterval> | null = null;

  const latestTops = new Map<string, TimedTopQuote>();
  const history = new Map<string, TimedTopQuote[]>();
  const symbolSegments = new Map<string, StreamSegment[]>();

  const lagWindow = createLatencyWindow(SCALP_LEAD_LAG_WINDOW_MS, LAG_SAMPLES);
  const clockProbes: { offsetMs: number; rttMs: number; at: number }[] = [];
  let clockError: string | null = null;
  let clockInFlight = false;
  let lastClockProbeMono = -Infinity;

  const streamParam = (symbol: string) => `${symbol.toLowerCase()}@bookTicker`;
  const wantedSymbols = (): string[] => [...new Set(currentTargets.map(t => t.binanceSymbol))].sort();

  function safeSend(payload: unknown): boolean {
    if (!socket || socket.readyState !== 1) return false;
    try {
      socket.send(JSON.stringify(payload));
      return true;
    } catch (error) {
      reconnects++;
      dropSocket(`发送失败：${cleanText(error)}`, true);
      return false;
    }
  }

  function sendChunks(method: 'SUBSCRIBE' | 'UNSUBSCRIBE', symbols: readonly string[]): boolean {
    if (!socket || socket.readyState !== 1 || !symbols.length) return false;
    for (let i = 0; i < symbols.length; i += SUBSCRIBE_CHUNK) {
      const chunk = symbols.slice(i, i + SUBSCRIBE_CHUNK).map(streamParam);
      if (!safeSend({ method, params: chunk, id: ++reqId })) return false;
    }
    return true;
  }

  function closeOpenSegments(at: number, symbols?: readonly string[], noMerge = false): void {
    const keys = symbols ?? [...symbolSegments.keys()];
    for (const sym of keys) {
      const segs = symbolSegments.get(sym);
      const last = segs?.at(-1);
      if (last && last.end === null) {
        last.end = at;
        if (noMerge) last.noMerge = true;
      }
    }
  }

  function ensureSegmentOpen(sym: string, at: number): void {
    let segs = symbolSegments.get(sym);
    if (!segs) { segs = []; symbolSegments.set(sym, segs); }
    const last = segs.at(-1);
    if (!last || last.end !== null) {
      if (last && last.end !== null && !last.noMerge && at - last.end <= STREAM_GAP_MS) last.end = null;
      else segs.push({ start: at, end: null });
    }
  }

  function dropSocket(reason: string | null, scheduleRetry: boolean): void {
    const prev = socket;
    socket = null;
    connected = false;
    connectingMono = null;
    subscribed = new Set<string>();
    closeOpenSegments(now());
    latestTops.clear();
    if (reason !== null) lastError = reason;
    if (prev) {
      prev.onopen = null;
      prev.onmessage = null;
      prev.onerror = null;
      prev.onclose = null;
      try { prev.close(); } catch { /* 已关闭 */ }
    }
    if (scheduleRetry && !closed && !stopSignal.aborted && wantedSymbols().length > 0) {
      const delay = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** Math.min(attempt, 5));
      attempt++;
      retryAtMono = monoNow() + delay;
    }
  }

  function syncSocket(): void {
    if (closed || stopSignal.aborted || !started) return;
    const wanted = wantedSymbols();
    if (!wanted.length) {
      if (socket) dropSocket(null, false);
      return;
    }
    if (!socket) {
      if (monoNow() < retryAtMono) return;
      openSocket();
      return;
    }
    if (!connected) return;
    const wantedSet = new Set(wanted);
    const removed = [...subscribed].filter(s => !wantedSet.has(s));
    const added = wanted.filter(s => !subscribed.has(s));
    if (removed.length) {
      const at = now();
      closeOpenSegments(at, removed, true);
      sendChunks('UNSUBSCRIBE', removed);
      for (const s of removed) {
        subscribed.delete(s);
        latestTops.delete(s);
      }
    }
    if (socket && connected && added.length && sendChunks('SUBSCRIBE', added)) {
      for (const s of added) subscribed.add(s);
    }
  }

  function openSocket(): void {
    let ws: SocketLike;
    try {
      ws = connect(wsUrl);
    } catch (error) {
      lastError = cleanText(error);
      dropSocket(lastError, true);
      return;
    }
    socket = ws;
    connectingMono = monoNow();
    connected = false;
    ws.onopen = () => {
      if (socket !== ws || closed || stopSignal.aborted) return;
      connected = true;
      connectingMono = null;
      attempt = 0;
      const mono = monoNow();
      lastMessageMono = mono;
      lastKeepaliveMono = mono;
      lastMessageAt = now();
      lastError = null;
      const wanted = wantedSymbols();
      subscribed = new Set(wanted);
      if (wanted.length) sendChunks('SUBSCRIBE', wanted);
    };
    ws.onmessage = event => {
      if (socket !== ws || closed || stopSignal.aborted) return;
      if (typeof event.data !== 'string') return;
      const mono = monoNow();
      const at = now();
      lastMessageMono = mono;
      lastMessageAt = at;
      let raw: unknown;
      try { raw = JSON.parse(event.data); } catch { return; }
      if (!isRecord(raw)) return;
      if (raw.error !== undefined) {
        const msg = isRecord(raw.error) && typeof raw.error.msg === 'string' ? raw.error.msg : JSON.stringify(raw.error);
        lastError = msg.slice(0, 160);
        return;
      }
      const data = typeof raw.stream === 'string' && isRecord(raw.data) ? raw.data : raw;
      const isSpotBook = data.e === undefined && data.u !== undefined && data.b !== undefined && data.a !== undefined;
      if (data.e !== 'bookTicker' && !isSpotBook) return;
      const sym = typeof data.s === 'string' ? data.s.trim().toUpperCase() : '';
      if (!sym || !subscribed.has(sym)) return;
      const bid = positive(data.b), ask = positive(data.a);
      if (bid === null || ask === null || ask < bid) return;
      const top: TimedTopQuote = { bid, ask, at };
      const exchangeAt = positive(data.T) ?? positive(data.E);
      if (exchangeAt !== null && Math.abs(at - exchangeAt) <= LAG_MAX_ABS_MS) lagWindow.add(mono, at - exchangeAt);
      ensureSegmentOpen(sym, at);
      latestTops.set(sym, top);
      let points = history.get(sym);
      if (!points) { points = []; history.set(sym, points); }
      const last = points.at(-1);
      if (!last || last.bid !== bid || last.ask !== ask || at - last.at >= 1_000) {
        points.push(top);
        const cutoff = at - HISTORY_MS;
        while (points.length > 0 && points[0]!.at < cutoff) points.shift();
      }
      const list = pairsByBinance.get(sym);
      if (list && onTick) {
        for (const target of list) {
          try {
            onTick(target.pairKey, sym, top, at);
          } catch (error) {
            const msg = cleanText(error);
            lastError = `回调失败：${msg}`;
            log(`varlighter: 剥头皮 Binance ${sym} 回调异常：${msg}`);
          }
        }
      }
    };
    ws.onerror = event => {
      if (socket !== ws || closed) return;
      const msg = isRecord(event) && typeof event.message === 'string' ? event.message : 'WebSocket 错误';
      lastError = msg.slice(0, 160);
    };
    ws.onclose = () => {
      if (socket !== ws) return;
      reconnects++;
      dropSocket('连接关闭', true);
    };
  }

  function rebuildTargets(): void {
    const prevKeys = currentTargets.map(t => t.pairKey).join(',');
    currentTargets = matchBinanceUsEquityCatalog(catalog, entropyMarkets);
    byPair = new Map(currentTargets.map(t => [t.pairKey, t]));
    const nextByBin = new Map<string, ScalpTarget[]>();
    for (const target of currentTargets) {
      const list = nextByBin.get(target.binanceSymbol) ?? [];
      list.push(target);
      nextByBin.set(target.binanceSymbol, list);
    }
    pairsByBinance = nextByBin;
    syncSocket();
    if (onTargetsChanged && currentTargets.map(t => t.pairKey).join(',') !== prevKeys) {
      onTargetsChanged(currentTargets);
    }
  }

  async function refreshCatalog(force = false): Promise<void> {
    if (closed || stopSignal.aborted) return;
    if (inFlightCatalog) return inFlightCatalog;
    const tNow = now();
    if (!force) {
      if (catalogOkAt !== null && tNow - catalogOkAt < SCALP_LEAD_CATALOG_TTL_MS) return;
      if (catalogError !== null && tNow - catalogAttemptAt < SCALP_LEAD_CATALOG_RETRY_MS) return;
    }
    catalogAttemptAt = tNow;
    inFlightCatalog = (async () => {
      try {
        const signal = anySignal([stopSignal], CATALOG_TIMEOUT_MS);
        const raw = await readJson(fetchImpl, exchangeInfoUrl, signal, CATALOG_MAX_BYTES, {});
        if (closed || stopSignal.aborted) return;
        catalog = parseBinanceExchangeInfo(raw);
        const okAt = now();
        catalogAt = okAt;
        catalogOkAt = okAt;
        catalogError = null;
        rebuildTargets();
      } catch (error) {
        if (closed || stopSignal.aborted) return;
        catalogAt = now();
        catalogError = `Binance 目录失败：${cleanText(error)}`;
        log(`varlighter: 剥头皮 Binance 美股目录加载失败：${catalogError}`);
      } finally {
        inFlightCatalog = null;
      }
    })();
    return inFlightCatalog;
  }

  /** 读一次 Binance 服务器时间，估计两边时钟的偏差；只用于观测，失败不影响行情与发单。 */
  async function probeClock(): Promise<void> {
    if (clockInFlight || closed || stopSignal.aborted) return;
    clockInFlight = true;
    lastClockProbeMono = monoNow();
    try {
      const signal = anySignal([stopSignal], CLOCK_TIMEOUT_MS);
      // 两次探测相隔一分钟，连接早已被回收；先读一次把连接建好，只给第二次计时，否则建连时间会让偏差单向偏大。
      await readJson(fetchImpl, timeUrl, signal, 4096, {});
      if (closed || stopSignal.aborted) return;
      const sentMono = monoNow(), sentAt = now();
      const raw = await readJson(fetchImpl, timeUrl, signal, 4096, {});
      const rttMs = monoNow() - sentMono;
      if (closed || stopSignal.aborted) return;
      const serverTime = isRecord(raw) ? positive(raw.serverTime) : null;
      if (serverTime === null || !(rttMs >= 0)) throw new Error('应答没有 serverTime');
      clockProbes.push({ offsetMs: serverTime - (sentAt + rttMs / 2), rttMs, at: now() });
      while (clockProbes.length > CLOCK_KEEP) clockProbes.shift();
      clockError = null;
    } catch (error) {
      if (!closed && !stopSignal.aborted) clockError = `Binance 时间探测失败：${cleanText(error)}`;
    } finally {
      clockInFlight = false;
    }
  }

  function lagStatus(): BinanceScalpFeedLag {
    const rawMs = lagWindow.view(monoNow());
    const best = clockProbes.reduce<{ offsetMs: number; rttMs: number; at: number } | null>((min, probe) => min === null || probe.rttMs < min.rttMs ? probe : min, null);
    const round1 = (value: number) => Math.round(value * 10) / 10;
    return {
      windowMs: SCALP_LEAD_LAG_WINDOW_MS,
      rawMs,
      clock: best ? { offsetMs: round1(best.offsetMs), rttMs: round1(best.rttMs), at: best.at } : null,
      clockError,
      adjustedMs: best && rawMs.p50 !== null && rawMs.p90 !== null ? { p50: round1(rawMs.p50 + best.offsetMs), p90: round1(rawMs.p90 + best.offsetMs) } : null,
    };
  }

  function pruneHistory(at: number): void {
    const cutoff = at - HISTORY_MS;
    for (const [sym, points] of history) {
      while (points.length > 0 && points[0]!.at < cutoff) points.shift();
      if (!points.length && !subscribed.has(sym)) history.delete(sym);
    }
    for (const [sym, segs] of symbolSegments) {
      while (segs.length > 1 && segs[0]!.end !== null && segs[0]!.end! < cutoff) segs.shift();
      if (segs.length === 1 && segs[0]!.end !== null && segs[0]!.end! < cutoff) symbolSegments.delete(sym);
    }
  }

  function tick(): void {
    if (closed || stopSignal.aborted) return;
    const tNow = now();
    const mono = monoNow();
    pruneHistory(tNow);
    if (started && !inFlightCatalog) {
      const dueSuccess = catalogOkAt === null || tNow - catalogOkAt >= SCALP_LEAD_CATALOG_TTL_MS;
      const dueError = catalogError === null || tNow - catalogAttemptAt >= SCALP_LEAD_CATALOG_RETRY_MS;
      if (dueSuccess && dueError) void refreshCatalog(false);
    }
    if (socket && !connected && connectingMono !== null && mono - connectingMono > CONNECT_TIMEOUT_MS) {
      reconnects++;
      dropSocket('连接超时', true);
    } else if (socket && connected) {
      if (lastMessageMono !== null && mono - lastMessageMono > SILENCE_MS) {
        reconnects++;
        dropSocket('长时间没有消息', true);
      } else if (mono - lastKeepaliveMono >= KEEPALIVE_MS) {
        lastKeepaliveMono = mono;
        safeSend({ method: 'LIST_SUBSCRIPTIONS', id: ++reqId });
      }
      if (socket && connected && mono - lastClockProbeMono >= SCALP_LEAD_CLOCK_PROBE_MS) void probeClock();
    }
    syncSocket();
  }

  function start(): void {
    if (closed || started) return;
    started = true;
    if (!timer) {
      timer = setInterval(() => tick(), 1_000);
      timer.unref?.();
    }
    void refreshCatalog(false);
    syncSocket();
  }

  function close(): void {
    if (closed) return;
    closed = true;
    if (timer) { clearInterval(timer); timer = null; }
    dropSocket(null, false);
  }

  function topAt(binanceSymbol: string, t: number): TimedTopQuote | null {
    const sym = binanceSymbol.toUpperCase();
    const segs = symbolSegments.get(sym);
    if (!segs?.length) return null;
    const liveEnd = (lastMessageAt === null ? t : Math.max(lastMessageAt, t)) + LIVE_SLACK_MS;
    let activeSeg: StreamSegment | null = null;
    for (let i = segs.length - 1; i >= 0; i--) {
      const seg = segs[i]!;
      const end = seg.end ?? liveEnd;
      if (seg.start <= t && t <= end) { activeSeg = seg; break; }
    }
    if (!activeSeg) return null;
    const points = history.get(sym);
    if (!points?.length) return null;
    for (let i = points.length - 1; i >= 0; i--) {
      const point = points[i]!;
      if (point.at > t) continue;
      if (point.at < activeSeg.start || t - point.at > SCALP_LEAD_TOP_MAX_AGE_MS) return null;
      return { bid: point.bid, ask: point.ask, at: point.at };
    }
    return null;
  }

  function currentTop(binanceSymbol: string, at = now()): TimedTopQuote | null {
    if (!connected) return null;
    const sym = binanceSymbol.toUpperCase();
    if (!subscribed.has(sym)) return null;
    const top = latestTops.get(sym);
    if (!top || at - top.at > SCALP_LEAD_TOP_MAX_AGE_MS) return null;
    return top;
  }

  return {
    start,
    close,
    tick,
    refreshCatalog,
    setEntropyMarkets(markets: readonly MarketSpec[]): void {
      entropyMarkets = markets;
      rebuildTargets();
    },
    targets: (): readonly ScalpTarget[] => currentTargets,
    targetByPair: (pairKey: string): ScalpTarget | undefined => byPair.get(pairKey),
    top: currentTop,
    topAt,
    status: (): BinanceScalpFeedStatus => ({
      catalogAt,
      catalogOkAt,
      catalogError,
      connected,
      lastMessageAt,
      reconnects,
      lastError,
      targetCount: currentTargets.length,
      subscribedCount: subscribed.size,
      lag: lagStatus(),
    }),
  };
}

export type BinanceScalpFeed = ReturnType<typeof createBinanceScalpFeed>;
