// Direct Aster USD-M Futures public WebSocket feed (`@aggTrade` + `@bookTicker`) for aster-wick.
// Self-contained (never imports src/varlighter/* or src/mev-worker/* to preserve deploy/component-digests.mjs boundary).
// Provides millisecond shadow fill detection and throttled real-time EMA basis updates with L100 monotonic guards,
// L206 anySignal reconnect backoff, and 30s LIST_SUBSCRIPTIONS keepalive matching src/aster/depth-stream.ts.
import { performance } from 'node:perf_hooks';
import { anySignal } from '../any-signal.mjs';
import { cmp, decimal, isZero } from '../decimal.ts';
import { createLowLatencyWs } from '../live/low-latency-ws.ts';
import type { WebSocketFactory, WsLike } from './binance-feed.ts';
import { midDecimal } from './types.ts';

const ASTER_WS_BASE = 'wss://fstream.asterdex.com/stream?streams=';
const MAX_SYMBOLS_PER_CONN = 80; // 160 streams/conn (aggTrade + bookTicker) <= 180
const KEEPALIVE_MS = 30_000;
const SILENT_RECONNECT_MS = 95_000;
const PERIODIC_RECONNECT_MS = (23 * 60 + 50) * 60_000;
const STABLE_RESET_MS = 10_000;
const MAX_BACKOFF_MS = 15_000;

export interface AsterBookTick {
  symbol: string;
  bid: string;
  ask: string;
  bidQty?: string | null;
  askQty?: string | null;
  mid: string;
  eventTime: number;
  updateId: number | null;
  receivedAt: number;
  monoAt: number;
}

export interface AsterAggTrade {
  symbol: string;
  aggTradeId: number | null;
  price: string;
  qty: string;
  /** True when the buyer was the market maker (sell market order hit resting bids). Null if omitted by venue. */
  isBuyerMaker: boolean | null;
  tradeTime: number;
  receivedAt: number;
  monoAt: number;
}

export interface AsterFeedHealth {
  connected: boolean;
  subscribedCount: number;
  activeConnections: number;
  startedAt: number | null;
  lastMessageAt: number | null;
  lastMessageAgeMs: number | null;
  outageCount: number;
  lastError: string | null;
}

export interface AsterPublicFeedOptions {
  wsFactory?: WebSocketFactory;
  now?: () => number;
  monoNow?: () => number;
  onBookTick?: (tick: AsterBookTick) => void;
  onAggTrade?: (trade: AsterAggTrade) => void;
  wsBase?: string;
  log?: (line: string) => void;
}

interface SocketMeta {
  chunk: string[];
  chunkSet: Set<string>;
  attempt: number;
  createdAtMono: number;
  openedAtMono: number | null;
  lastRecvMono: number | null;
  lastMarketMono: number | null;
  hasMarketMsg: boolean;
  lastKeepaliveSentMono: number | null;
  triggerRetry: (reason: string) => void;
}

function streamsFor(symbols: readonly string[]): string[] {
  const out: string[] = [];
  for (const s of symbols) {
    const low = s.toLowerCase();
    out.push(`${low}@bookTicker`, `${low}@aggTrade`);
  }
  return out;
}

export class AsterPublicFeed {
  private readonly wsFactory: WebSocketFactory;
  private readonly now: () => number;
  private readonly monoNow: () => number;
  private readonly onBookTick?: (tick: AsterBookTick) => void;
  private readonly onAggTrade?: (trade: AsterAggTrade) => void;
  private readonly wsBase: string;
  private readonly log?: (line: string) => void;

  private readonly books = new Map<string, AsterBookTick>();
  private readonly lastAgg = new Map<string, { id: number | null; time: number }>();
  private symbols: string[] = [];
  private active = false;
  private stopCtrl: AbortController | null = null;
  private readonly sockets = new Map<WsLike, SocketMeta>();
  private connectedSockets = 0;
  private chunkCount = 0;
  private pendingRetries = 0;
  private startedAt: number | null = null;
  private lastMessageAt: number | null = null;
  private lastMessageMono: number | null = null;
  private outageCount = 0;
  private lastError: string | null = null;
  private watchdog: ReturnType<typeof setInterval> | null = null;
  private generation = 0;
  private subMsgId = 1;

  constructor(options: AsterPublicFeedOptions = {}) {
    this.wsFactory = options.wsFactory ?? (url => createLowLatencyWs(url) as unknown as WsLike);
    this.now = options.now ?? Date.now;
    this.monoNow = options.monoNow ?? (() => performance.now());
    this.onBookTick = options.onBookTick;
    this.onAggTrade = options.onAggTrade;
    this.wsBase = options.wsBase ?? ASTER_WS_BASE;
    this.log = options.log;
  }

  /** Replace the subscribed symbol set (without adding BTCUSDT unless explicitly included). */
  setSymbols(nextSymbols: readonly string[]): void {
    const uniq = new Set<string>();
    for (const s of nextSymbols) {
      const clean = s.trim().toUpperCase();
      if (clean) uniq.add(clean);
    }
    const sorted = [...uniq].sort();
    const unchanged = sorted.length === this.symbols.length && sorted.every((s, idx) => s === this.symbols[idx]);
    if (unchanged) return;
    const prevSet = new Set(this.symbols);
    const nextSet = new Set(sorted);
    const added = sorted.filter(s => !prevSet.has(s));
    const removed = this.symbols.filter(s => !nextSet.has(s));
    this.symbols = sorted;
    for (const key of this.books.keys()) if (!nextSet.has(key)) this.books.delete(key);
    for (const key of this.lastAgg.keys()) if (!nextSet.has(key)) this.lastAgg.delete(key);
    if (!this.active) return;
    if (sorted.length === 0) {
      this.generation++;
      this.closeAll();
      return;
    }

    if (
      sorted.length <= MAX_SYMBOLS_PER_CONN
      && this.chunkCount === 1
      && this.pendingRetries === 0
      && this.sockets.size === 1
      && this.connectedSockets === 1
    ) {
      const entry = this.sockets.entries().next().value;
      if (entry) {
        const [sock, meta] = entry;
        if (typeof sock.send === 'function' && sock.readyState === 1) {
          try {
            if (removed.length > 0) {
              sock.send(JSON.stringify({ method: 'UNSUBSCRIBE', params: streamsFor(removed), id: this.subMsgId++ }));
            }
            if (added.length > 0) {
              sock.send(JSON.stringify({ method: 'SUBSCRIBE', params: streamsFor(added), id: this.subMsgId++ }));
            }
            meta.chunk = [...sorted];
            meta.chunkSet = new Set(sorted);
            return;
          } catch { /* fall through to reconnectAll */ }
        }
      }
    }
    this.reconnectAll();
  }

  start(): void {
    if (this.active) return;
    this.active = true;
    this.startedAt = this.now();
    if (this.symbols.length > 0) this.reconnectAll();
    this.watchdog = setInterval(() => this.checkWatchdog(), 5_000);
    this.watchdog.unref?.();
  }

  stop(): void {
    this.active = false;
    this.startedAt = null;
    this.generation++;
    if (this.watchdog) {
      clearInterval(this.watchdog);
      this.watchdog = null;
    }
    this.closeAll();
  }

  /** Inject one raw Aster combined or single stream frame (also used for deterministic tests). */
  ingestPayload(raw: unknown): boolean {
    return this.ingestMessage(raw, null);
  }

  private ingestMessage(raw: unknown, sourceMeta: SocketMeta | null): boolean {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
    const envelope = raw as Record<string, unknown>;
    const streamName = typeof envelope.stream === 'string' ? envelope.stream.toLowerCase() : null;
    const data = (envelope.data && typeof envelope.data === 'object' && !Array.isArray(envelope.data)
      ? envelope.data
      : envelope) as Record<string, unknown>;
    if (data.st !== undefined && data.st !== 1) return false;

    const eventType = typeof data.e === 'string' ? data.e : null;
    const isBookTicker = eventType === 'bookTicker' || (eventType === null && streamName !== null && streamName.endsWith('@bookticker'));
    const isAggTrade = eventType === 'aggTrade' || (eventType === null && streamName !== null && streamName.endsWith('@aggtrade'));
    if (!isBookTicker && !isAggTrade) return false;

    const symbol = typeof data.s === 'string' ? data.s.trim().toUpperCase() : '';
    if (!symbol) return false;
    if (streamName !== null) {
      const atIdx = streamName.indexOf('@');
      if (atIdx <= 0 || streamName.slice(0, atIdx).toUpperCase() !== symbol) return false;
    }
    // Drop post-UNSUBSCRIBE in-flight frames arriving on an active WS connection (P2-4)
    if (sourceMeta !== null && !sourceMeta.chunkSet.has(symbol)) return false;

    const receivedAt = this.now();
    const monoAt = this.monoNow();

    if (isBookTicker) {
      if (data.b === undefined || data.a === undefined) return false;
      let bid: string;
      let ask: string;
      let bidQty: string | null = null;
      let askQty: string | null = null;
      try {
        bid = decimal(String(data.b), 'positive');
        ask = decimal(String(data.a), 'positive');
        if (data.B !== undefined) {
          bidQty = decimal(String(data.B), 'nonnegative');
          if (isZero(bidQty)) return false;
        }
        if (data.A !== undefined) {
          askQty = decimal(String(data.A), 'nonnegative');
          if (isZero(askQty)) return false;
        }
      } catch {
        return false;
      }
      if (cmp(bid, ask) > 0) return false;
      const eventTime = typeof data.T === 'number' && Number.isFinite(data.T) && data.T > 0
        ? data.T
        : typeof data.E === 'number' && Number.isFinite(data.E) && data.E > 0
          ? data.E
          : receivedAt;
      const updateId = typeof data.u === 'number' && Number.isSafeInteger(data.u) ? data.u : null;
      const prev = this.books.get(symbol);
      if (prev) {
        if (eventTime < prev.eventTime) return false;
        if (eventTime === prev.eventTime && updateId !== null && prev.updateId !== null && updateId <= prev.updateId) return false;
      }
      const tick: AsterBookTick = {
        symbol,
        bid,
        ask,
        bidQty,
        askQty,
        mid: midDecimal(bid, ask),
        eventTime,
        updateId,
        receivedAt,
        monoAt,
      };
      this.books.set(symbol, tick);
      this.lastMessageAt = receivedAt;
      this.lastMessageMono = monoAt;
      if (sourceMeta) {
        sourceMeta.lastMarketMono = monoAt;
        sourceMeta.hasMarketMsg = true;
      }
      try {
        this.onBookTick?.(tick);
      } catch { /* isolate feed from consumer error */ }
      return true;
    }

    // aggTrade frame (requires positive trade price and positive quantity)
    if (data.p === undefined || data.q === undefined) return false;
    let price: string;
    let qty: string;
    try {
      price = decimal(String(data.p), 'positive');
      qty = decimal(String(data.q), 'positive');
    } catch {
      return false;
    }
    const aggTradeId = typeof data.a === 'number' && Number.isSafeInteger(data.a) ? data.a : null;
    const tradeTime = typeof data.T === 'number' && Number.isFinite(data.T) && data.T > 0
      ? data.T
      : typeof data.E === 'number' && Number.isFinite(data.E) && data.E > 0
        ? data.E
        : receivedAt;
    const isBuyerMaker = typeof data.m === 'boolean' ? data.m : null;

    const prevAgg = this.lastAgg.get(symbol);
    if (prevAgg) {
      if (aggTradeId !== null && prevAgg.id !== null) {
        if (aggTradeId <= prevAgg.id) return false;
      } else if (tradeTime < prevAgg.time) {
        return false;
      }
    }
    this.lastAgg.set(symbol, {
      id: aggTradeId !== null ? aggTradeId : prevAgg?.id ?? null,
      time: Math.max(tradeTime, prevAgg?.time ?? 0),
    });
    this.lastMessageAt = receivedAt;
    this.lastMessageMono = monoAt;
    if (sourceMeta) {
      sourceMeta.lastMarketMono = monoAt;
      sourceMeta.hasMarketMsg = true;
    }

    const trade: AsterAggTrade = {
      symbol,
      aggTradeId,
      price,
      qty,
      isBuyerMaker,
      tradeTime,
      receivedAt,
      monoAt,
    };
    try {
      this.onAggTrade?.(trade);
    } catch { /* isolate feed from consumer error */ }
    return true;
  }

  getBook(symbol: string, maxAgeMs?: number): AsterBookTick | null {
    const tick = this.books.get(symbol);
    if (!tick) return null;
    if (maxAgeMs !== undefined) {
      const ageMono = this.monoNow() - tick.monoAt;
      const ageWall = this.now() - tick.receivedAt;
      if (ageMono > maxAgeMs || ageMono < -1_000 || ageWall > maxAgeMs + 2_000) return null;
    }
    return tick;
  }

  health(): AsterFeedHealth {
    const ageMs = this.lastMessageMono === null ? null : Math.max(0, Math.round(this.monoNow() - this.lastMessageMono));
    return {
      connected: this.active && this.connectedSockets > 0,
      subscribedCount: this.symbols.length,
      activeConnections: this.connectedSockets,
      startedAt: this.startedAt,
      lastMessageAt: this.lastMessageAt,
      lastMessageAgeMs: ageMs,
      outageCount: this.outageCount,
      lastError: this.lastError,
    };
  }

  private clearChunkCache(chunk: readonly string[]): void {
    for (const sym of chunk) {
      this.books.delete(sym);
      this.lastAgg.delete(sym);
    }
  }

  private reconnectAll(): void {
    this.generation++;
    const gen = this.generation;
    this.closeAll();
    if (!this.active || this.symbols.length === 0) return;
    const ctrl = new AbortController();
    this.stopCtrl = ctrl;

    const chunks: string[][] = [];
    for (let i = 0; i < this.symbols.length; i += MAX_SYMBOLS_PER_CONN) {
      chunks.push(this.symbols.slice(i, i + MAX_SYMBOLS_PER_CONN));
    }
    this.chunkCount = chunks.length;
    for (const chunk of chunks) {
      this.openChunk(chunk, gen, ctrl.signal, 0);
    }
  }

  private openChunk(chunk: string[], gen: number, signal: AbortSignal, attempt: number): void {
    if (!this.active || gen !== this.generation || signal.aborted || chunk.length === 0) return;
    const url = `${this.wsBase}${streamsFor(chunk).join('/')}`;
    let ws: WsLike;
    try {
      ws = this.wsFactory(url);
    } catch (error) {
      this.recordOutage(error instanceof Error ? error.message : 'Aster WS 创建失败');
      this.scheduleRetry(chunk, gen, signal, attempt + 1);
      return;
    }
    let opened = false;
    let closed = false;

    const cleanup = () => {
      if (closed) return;
      closed = true;
      const saved = this.sockets.get(ws);
      this.sockets.delete(ws);
      if (opened) this.connectedSockets = Math.max(0, this.connectedSockets - 1);
      if (saved) this.clearChunkCache(saved.chunk);
      if (this.connectedSockets === 0) this.lastMessageMono = null;
      try { ws.close(); } catch { /* ignore */ }
    };

    const nextAttemptAfterClose = (currentMeta: SocketMeta): number => {
      const stable = opened
        && currentMeta.hasMarketMsg
        && currentMeta.openedAtMono !== null
        && this.monoNow() - currentMeta.openedAtMono >= STABLE_RESET_MS;
      return stable ? 0 : attempt + 1;
    };

    const meta: SocketMeta = {
      chunk: [...chunk],
      chunkSet: new Set(chunk),
      attempt,
      createdAtMono: this.monoNow(),
      openedAtMono: null,
      lastRecvMono: null,
      lastMarketMono: null,
      hasMarketMsg: false,
      lastKeepaliveSentMono: null,
      triggerRetry: (reason: string) => {
        if (closed || !this.active || gen !== this.generation || signal.aborted) return;
        const retryChunk = this.sockets.get(ws)?.chunk ?? chunk;
        const nextAttempt = nextAttemptAfterClose(meta);
        signal.removeEventListener('abort', onAbort);
        cleanup();
        this.recordOutage(reason);
        this.scheduleRetry(retryChunk, gen, signal, nextAttempt);
      },
    };
    this.sockets.set(ws, meta);

    const onAbort = () => cleanup();
    signal.addEventListener('abort', onAbort, { once: true });

    ws.addEventListener('open', () => {
      if (closed || gen !== this.generation) { cleanup(); return; }
      opened = true;
      this.connectedSockets++;
      const mNow = this.monoNow();
      meta.openedAtMono = mNow;
      meta.lastKeepaliveSentMono = mNow;
      this.lastError = null;
    });

    ws.addEventListener('message', (event: unknown) => {
      if (closed || gen !== this.generation) return;
      let parsed: unknown;
      try {
        const rawData = (event as { data?: unknown })?.data;
        const text = typeof rawData === 'string'
          ? rawData
          : Buffer.isBuffer(rawData)
            ? rawData.toString('utf8')
            : rawData instanceof Uint8Array
              ? Buffer.from(rawData.buffer, rawData.byteOffset, rawData.byteLength).toString('utf8')
              : String(rawData ?? '');
        parsed = JSON.parse(text);
      } catch {
        return;
      }
      meta.lastRecvMono = this.monoNow();
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const obj = parsed as Record<string, unknown>;
        if (obj.e === undefined && !('stream' in obj) && !('data' in obj)) {
          if ('error' in obj || (obj.code !== undefined && !['0', '200'].includes(String(obj.code)))) {
            const detail = typeof obj.msg === 'string' ? obj.msg : String(obj.code ?? 'protocol_error');
            meta.triggerRetry(`Aster WS 协议错误：${detail.slice(0, 80)}`);
          } else if (Array.isArray(obj.result) && obj.result.length === 0 && meta.chunk.length > 0) {
            meta.triggerRetry('Aster WS 订阅列表为空');
          }
          return;
        }
      }
      this.ingestMessage(parsed, meta);
    });

    ws.addEventListener('error', () => {
      if (closed || gen !== this.generation) return;
      this.recordOutage('Aster WS 连接错误');
    });

    ws.addEventListener('close', () => {
      signal.removeEventListener('abort', onAbort);
      const wasActive = !closed && this.active && gen === this.generation && !signal.aborted;
      const retryChunk = this.sockets.get(ws)?.chunk ?? chunk;
      const nextAttempt = nextAttemptAfterClose(meta);
      cleanup();
      if (wasActive) {
        this.recordOutage('Aster WS 断开');
        this.scheduleRetry(retryChunk, gen, signal, nextAttempt);
      }
    });
  }

  private scheduleRetry(chunk: string[], gen: number, signal: AbortSignal, attempt: number): void {
    if (!this.active || gen !== this.generation || signal.aborted) return;
    const delayMs = Math.min(MAX_BACKOFF_MS, 500 * Math.pow(2, Math.min(attempt, 5)));
    this.pendingRetries++;
    const waitSig = anySignal([signal], delayMs);
    const onDone = () => {
      if (gen === this.generation) this.pendingRetries = Math.max(0, this.pendingRetries - 1);
      if (signal.aborted || gen !== this.generation || !this.active) return;
      this.openChunk(chunk, gen, signal, attempt);
    };
    waitSig.addEventListener('abort', onDone, { once: true });
  }

  /** Periodic watchdog for business-stream silence, 23h50m rotation, and 30s LIST_SUBSCRIPTIONS keepalive. */
  checkWatchdog(): void {
    if (!this.active || this.sockets.size === 0) return;
    const mNow = this.monoNow();
    for (const [sock, meta] of [...this.sockets.entries()]) {
      const marketRefMono = meta.lastMarketMono ?? meta.openedAtMono ?? meta.createdAtMono;
      const silentMs = mNow - marketRefMono;
      if (silentMs > SILENT_RECONNECT_MS) {
        meta.triggerRetry(`Aster WS 业务行情静默超过 ${Math.round(silentMs)} ms`);
        continue;
      }
      if (meta.openedAtMono !== null && mNow - meta.openedAtMono >= PERIODIC_RECONNECT_MS) {
        this.log?.('Aster 公开行情流达到 23h50m 例行重连');
        this.reconnectAll();
        return;
      }
      if (meta.openedAtMono !== null && typeof sock.send === 'function' && sock.readyState === 1) {
        const lastPing = meta.lastKeepaliveSentMono ?? meta.openedAtMono;
        if (mNow - lastPing >= KEEPALIVE_MS) {
          meta.lastKeepaliveSentMono = mNow;
          try {
            sock.send(JSON.stringify({ method: 'LIST_SUBSCRIPTIONS', id: this.subMsgId++ }));
          } catch {
            meta.triggerRetry('Aster WS 保活发送失败');
            continue;
          }
        }
      }
    }
  }

  private recordOutage(reason: string): void {
    this.lastError = reason;
    this.outageCount++;
  }

  private closeAll(): void {
    this.stopCtrl?.abort();
    this.stopCtrl = null;
    for (const ws of this.sockets.keys()) {
      try { ws.close(); } catch { /* ignore */ }
    }
    this.sockets.clear();
    this.connectedSockets = 0;
    this.chunkCount = 0;
    this.pendingRetries = 0;
    this.lastMessageMono = null;
    this.books.clear();
    this.lastAgg.clear();
  }
}
