// Direct Binance USD-M Futures @bookTicker WebSocket feed for aster-wick.
// Self-contained (never imports src/varlighter/* to preserve deploy/component-digests.mjs boundary).
// Uses anySignal (L206) and tracks monotonic + wall-clock freshness (L100) plus 1s/5s/60s momentum windows.
import { performance } from 'node:perf_hooks';
import { anySignal } from '../any-signal.mjs';
import { decimal } from '../decimal.ts';
import { diffBps, midDecimal, type LiveBookTick } from './types.ts';

const BINANCE_WS_BASE = 'wss://fstream.binance.com/stream?streams=';
const MAX_STREAMS_PER_CONN = 180;
const STALE_RECONNECT_MS = 15_000;
const MAX_BACKOFF_MS = 15_000;

export interface WsLike {
  readyState: number;
  addEventListener(type: string, listener: (event: unknown) => void): void;
  removeEventListener(type: string, listener: (event: unknown) => void): void;
  send?(data: string): void;
  close(code?: number, reason?: string): void;
}

export type WebSocketFactory = (url: string) => WsLike;

export interface MomentumMetrics {
  /** Signed change over the last 1s in bps (positive = upward move). */
  change1sBps: number;
  /** Signed change over the last 5s in bps. */
  change5sBps: number;
  /** Peak-to-trough range over the last 1s in bps. */
  range1sBps: number;
  /** Peak-to-trough range over the last 5s in bps. */
  range5sBps: number;
  /** Peak-to-trough range over the last 60s in bps (used for BTC crash guard). */
  range60sBps: number;
}

export interface BinanceFeedHealth {
  connected: boolean;
  subscribedCount: number;
  activeConnections: number;
  startedAt: number | null;
  lastMessageAt: number | null;
  lastMessageAgeMs: number | null;
  stableSince: number | null;
  outageCount: number;
  lastError: string | null;
}

interface PriceSample {
  monoAt: number;
  midNum: number;
}

export interface BinanceBookFeedOptions {
  wsFactory?: WebSocketFactory;
  now?: () => number;
  monoNow?: () => number;
  onTick?: (tick: LiveBookTick, momentum: MomentumMetrics) => void;
  onOutage?: (reason: string) => void;
  wsBase?: string;
}

interface SocketMeta {
  chunk: string[];
  createdAtMono: number;
  openedAtMono: number | null;
  lastBookMono: number | null;
  lastBookAt: number | null;
}

export class BinanceBookFeed {
  private readonly wsFactory: WebSocketFactory;
  private readonly now: () => number;
  private readonly monoNow: () => number;
  private readonly onTick?: (tick: LiveBookTick, momentum: MomentumMetrics) => void;
  private readonly onOutage?: (reason: string) => void;
  private readonly wsBase: string;

  private readonly books = new Map<string, LiveBookTick>();
  private readonly samples = new Map<string, PriceSample[]>();
  private readonly momentumCache = new Map<string, MomentumMetrics>();
  private symbols: string[] = [];
  private active = false;
  private stopCtrl: AbortController | null = null;
  private readonly sockets = new Map<WsLike, SocketMeta>();
  private connectedSockets = 0;
  private chunkCount = 0;
  private pendingRetries = 0;
  private startedAt: number | null = null;
  private connectedAtMono: number | null = null;
  private lastMessageAt: number | null = null;
  private lastMessageMono: number | null = null;
  private stableSince: number | null = null;
  private outageCount = 0;
  private lastError: string | null = null;
  private watchdog: ReturnType<typeof setInterval> | null = null;
  private generation = 0;
  private subMsgId = 1;

  constructor(options: BinanceFeedOptions = {}) {
    this.wsFactory = options.wsFactory ?? (url => new WebSocket(url) as unknown as WsLike);
    this.now = options.now ?? Date.now;
    this.monoNow = options.monoNow ?? (() => performance.now());
    this.onTick = options.onTick;
    this.onOutage = options.onOutage;
    this.wsBase = options.wsBase ?? BINANCE_WS_BASE;
  }

  /** Replace the subscribed symbol set (always includes BTCUSDT for market-wide crash detection). */
  setSymbols(nextSymbols: readonly string[]): void {
    const uniq = new Set<string>(['BTCUSDT']);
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
    // Prune dropped symbol caches
    for (const key of this.books.keys()) if (!nextSet.has(key)) this.books.delete(key);
    for (const key of this.samples.keys()) if (!nextSet.has(key)) this.samples.delete(key);
    for (const key of this.momentumCache.keys()) if (!nextSet.has(key)) this.momentumCache.delete(key);
    if (!this.active) return;

    // Hot incremental SUBSCRIBE/UNSUBSCRIBE on single live socket to avoid spurious outages (P2-2 / Round-2 P1-4)
    if (
      sorted.length <= MAX_STREAMS_PER_CONN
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
              sock.send(JSON.stringify({ method: 'UNSUBSCRIBE', params: removed.map(s => `${s.toLowerCase()}@bookTicker`), id: this.subMsgId++ }));
            }
            if (added.length > 0) {
              sock.send(JSON.stringify({ method: 'SUBSCRIBE', params: added.map(s => `${s.toLowerCase()}@bookTicker`), id: this.subMsgId++ }));
            }
            // Keep tracked chunk synchronized so reconnects re-subscribe the latest symbols (Round-2 P1-4)
            meta.chunk = [...sorted];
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
    this.reconnectAll();
    this.watchdog = setInterval(() => this.checkWatchdog(), 2_000);
    this.watchdog.unref?.();
  }

  stop(): void {
    this.active = false;
    this.startedAt = null;
    this.connectedAtMono = null;
    this.generation++;
    if (this.watchdog) {
      clearInterval(this.watchdog);
      this.watchdog = null;
    }
    this.closeAll();
    this.stableSince = null;
  }

  /** Inject one raw bookTicker payload (also useful for deterministic tests). */
  ingestPayload(raw: unknown): boolean {
    return this.ingestMessage(raw, null);
  }

  private ingestMessage(raw: unknown, sourceMeta: SocketMeta | null): boolean {
    if (!raw || typeof raw !== 'object') return false;
    const envelope = raw as Record<string, unknown>;
    const data = (envelope.data && typeof envelope.data === 'object' ? envelope.data : envelope) as Record<string, unknown>;
    if (typeof data.s !== 'string' || typeof data.b !== 'string' || typeof data.a !== 'string') return false;
    const symbol = data.s.toUpperCase();
    // Drop post-UNSUBSCRIBE in-flight frames arriving on an active WS socket (P2-4)
    if (sourceMeta !== null && !sourceMeta.chunk.includes(symbol)) return false;
    let bid: string, ask: string, bidQty: string, askQty: string;
    try {
      bid = decimal(data.b, 'positive');
      ask = decimal(data.a, 'positive');
      bidQty = decimal(typeof data.B === 'string' ? data.B : '0', 'nonnegative');
      askQty = decimal(typeof data.A === 'string' ? data.A : '0', 'nonnegative');
    } catch {
      return false;
    }
    if (Number(bid) > Number(ask)) return false;
    const receivedAt = this.now();
    const monoAt = this.monoNow();
    const mid = midDecimal(bid, ask);
    const spreadBps = diffBps(ask, bid);
    const eventTime = typeof data.T === 'number' && Number.isFinite(data.T) && data.T > 0
      ? data.T
      : typeof data.E === 'number' && Number.isFinite(data.E) && data.E > 0
        ? data.E
        : receivedAt;

    // L100: ignore out-of-order older exchange frames for the same symbol
    const prevTick = this.books.get(symbol);
    if (prevTick && eventTime < prevTick.eventTime) return false;

    const tick: LiveBookTick = {
      symbol,
      bid,
      bidQty,
      ask,
      askQty,
      mid,
      spreadBps,
      eventTime,
      receivedAt,
      monoAt,
    };
    this.books.set(tick.symbol, tick);
    this.lastMessageAt = receivedAt;
    this.lastMessageMono = monoAt;
    if (sourceMeta) {
      sourceMeta.lastBookMono = monoAt;
      sourceMeta.lastBookAt = receivedAt;
    } else if (this.active) {
      for (const meta of this.sockets.values()) {
        if (meta.chunk.includes(symbol) || this.chunkCount <= 1) {
          meta.lastBookMono = monoAt;
          meta.lastBookAt = receivedAt;
        }
      }
    }
    if (this.stableSince === null) this.stableSince = receivedAt;
    const momentum = this.updateMomentum(tick.symbol, Number(mid), monoAt);
    this.momentumCache.set(tick.symbol, momentum);
    try {
      this.onTick?.(tick, momentum);
    } catch { /* isolate feed from consumer error */ }
    return true;
  }

  getBook(symbol: string, maxAgeMs?: number): LiveBookTick | null {
    const tick = this.books.get(symbol);
    if (!tick) return null;
    if (maxAgeMs !== undefined) {
      const ageMono = this.monoNow() - tick.monoAt;
      const ageWall = this.now() - tick.receivedAt;
      if (ageMono > maxAgeMs || ageMono < -1_000 || ageWall > maxAgeMs + 2_000) return null;
    }
    return tick;
  }

  /**
   * Returns a symbol's cached book only when BOTH the symbol's owning WS shard (and global stream)
   * are fresh within `streamMaxAgeMs` (monotonic + wall-clock, L100) AND this symbol has a valid book
   * from the current connection within `symbolMaxAgeMs`.
   */
  getFreshBook(symbol: string, streamMaxAgeMs: number, symbolMaxAgeMs: number): LiveBookTick | null {
    const tick = this.books.get(symbol);
    if (!tick) return null;
    const monoNow = this.monoNow();
    const wallNow = this.now();
    if (this.active) {
      if (!this.isFresh(streamMaxAgeMs)) return null;
      if (this.chunkCount > 1) {
        let ownerFresh = false;
        for (const meta of this.sockets.values()) {
          if (!meta.chunk.includes(symbol)) continue;
          if (meta.lastBookMono === null || meta.lastBookAt === null) continue;
          const shardAgeMono = monoNow - meta.lastBookMono;
          const shardAgeWall = wallNow - meta.lastBookAt;
          if (shardAgeMono >= -1_000 && shardAgeMono <= streamMaxAgeMs && shardAgeWall <= streamMaxAgeMs + 2_000) {
            ownerFresh = true;
            break;
          }
        }
        if (!ownerFresh) return null;
      }
    } else {
      if (this.lastMessageMono === null || this.lastMessageAt === null) return null;
      const streamAgeMono = monoNow - this.lastMessageMono;
      const streamAgeWall = wallNow - this.lastMessageAt;
      if (streamAgeMono < -1_000 || streamAgeMono > streamMaxAgeMs || streamAgeWall > streamMaxAgeMs + 2_000) return null;
    }
    const ageMono = monoNow - tick.monoAt;
    const ageWall = wallNow - tick.receivedAt;
    if (ageMono < -1_000 || ageMono > symbolMaxAgeMs || ageWall > symbolMaxAgeMs + 2_000) return null;
    return tick;
  }

  getMomentum(symbol: string): MomentumMetrics {
    return this.momentumCache.get(symbol) ?? { change1sBps: 0, change5sBps: 0, range1sBps: 0, range5sBps: 0, range60sBps: 0 };
  }

  isFresh(maxAgeMs: number): boolean {
    if (!this.active || this.lastMessageMono === null || this.lastMessageAt === null) return false;
    const ageMono = this.monoNow() - this.lastMessageMono;
    const ageWall = this.now() - this.lastMessageAt;
    return ageMono >= -1_000 && ageMono <= maxAgeMs && ageWall <= maxAgeMs + 2_000;
  }

  health(): BinanceFeedHealth {
    const ageMs = this.lastMessageMono === null ? null : Math.max(0, Math.round(this.monoNow() - this.lastMessageMono));
    return {
      connected: this.active && this.connectedSockets > 0,
      subscribedCount: this.symbols.length,
      activeConnections: this.connectedSockets,
      startedAt: this.startedAt,
      lastMessageAt: this.lastMessageAt,
      lastMessageAgeMs: ageMs,
      stableSince: this.stableSince,
      outageCount: this.outageCount,
      lastError: this.lastError,
    };
  }

  private updateMomentum(symbol: string, midNum: number, monoAt: number): MomentumMetrics {
    if (!Number.isFinite(midNum) || midNum <= 0) {
      return { change1sBps: 0, change5sBps: 0, range1sBps: 0, range5sBps: 0, range60sBps: 0 };
    }
    let list = this.samples.get(symbol);
    if (!list) {
      list = [];
      this.samples.set(symbol, list);
    }
    // Downsample slightly if multiple frames arrive within 50ms while keeping latest value
    const last = list[list.length - 1];
    if (last && monoAt - last.monoAt < 50) {
      last.monoAt = monoAt;
      last.midNum = midNum;
    } else {
      list.push({ monoAt, midNum });
    }
    const maxWindowMs = symbol === 'BTCUSDT' ? 60_000 : 5_000;
    const cutoff = monoAt - maxWindowMs;
    while (list.length > 2 && list[0]!.monoAt < cutoff) list.shift();

    let min1 = midNum, max1 = midNum, ref1 = midNum;
    let min5 = midNum, max5 = midNum, ref5 = midNum;
    let min60 = midNum, max60 = midNum;
    let seen1 = false, seen5 = false;

    for (const s of list) {
      const age = monoAt - s.monoAt;
      if (age <= 60_000) {
        if (s.midNum < min60) min60 = s.midNum;
        if (s.midNum > max60) max60 = s.midNum;
      }
      if (age <= 5_000) {
        if (!seen5) { ref5 = s.midNum; seen5 = true; }
        if (s.midNum < min5) min5 = s.midNum;
        if (s.midNum > max5) max5 = s.midNum;
      }
      if (age <= 1_000) {
        if (!seen1) { ref1 = s.midNum; seen1 = true; }
        if (s.midNum < min1) min1 = s.midNum;
        if (s.midNum > max1) max1 = s.midNum;
      }
    }

    return {
      change1sBps: ((midNum - ref1) / ref1) * 10_000,
      change5sBps: ((midNum - ref5) / ref5) * 10_000,
      range1sBps: ((max1 - min1) / min1) * 10_000,
      range5sBps: ((max5 - min5) / min5) * 10_000,
      range60sBps: ((max60 - min60) / min60) * 10_000,
    };
  }

  private reconnectAll(): void {
    this.generation++;
    const gen = this.generation;
    this.closeAll();
    if (!this.active) return;
    if (this.symbols.length === 0) this.symbols = ['BTCUSDT'];
    const ctrl = new AbortController();
    this.stopCtrl = ctrl;

    const chunks: string[][] = [];
    if (this.symbols.length <= MAX_STREAMS_PER_CONN) {
      chunks.push([...this.symbols]);
    } else {
      // Multi-shard: include BTCUSDT on every shard as an active heartbeat canary so each shard's
      // liveness is verified independently without false-positive staleness on quiet altcoins (P1-2).
      const others = this.symbols.filter(s => s !== 'BTCUSDT');
      const perShard = MAX_STREAMS_PER_CONN - 1;
      for (let i = 0; i < others.length; i += perShard) {
        chunks.push(['BTCUSDT', ...others.slice(i, i + perShard)]);
      }
    }
    this.chunkCount = chunks.length;
    for (const chunk of chunks) {
      this.openChunk(chunk, gen, ctrl.signal, 0);
    }
  }

  private openChunk(chunk: string[], gen: number, signal: AbortSignal, attempt: number): void {
    if (!this.active || gen !== this.generation || signal.aborted) return;
    const streamPath = chunk.map(s => `${s.toLowerCase()}@bookTicker`).join('/');
    const url = `${this.wsBase}${streamPath}`;
    let ws: WsLike;
    try {
      ws = this.wsFactory(url);
    } catch (error) {
      this.recordOutage(error instanceof Error ? error.message : 'WS 创建失败');
      this.scheduleRetry(chunk, gen, signal, attempt + 1);
      return;
    }
    const meta: SocketMeta = {
      chunk: [...chunk],
      createdAtMono: this.monoNow(),
      openedAtMono: null,
      lastBookMono: null,
      lastBookAt: null,
    };
    this.sockets.set(ws, meta);
    let opened = false;
    let closed = false;

    const cleanup = () => {
      if (closed) return;
      closed = true;
      const saved = this.sockets.get(ws);
      this.sockets.delete(ws);
      if (opened) this.connectedSockets = Math.max(0, this.connectedSockets - 1);
      if (saved) {
        const hasOtherActiveShard = this.connectedSockets > 0;
        for (const sym of saved.chunk) {
          if (sym === 'BTCUSDT' && hasOtherActiveShard) continue;
          this.books.delete(sym);
          this.samples.delete(sym);
          this.momentumCache.delete(sym);
        }
      }
      if (this.connectedSockets === 0) this.lastMessageMono = null;
      try { ws.close(); } catch { /* ignore */ }
    };

    const onAbort = () => cleanup();
    signal.addEventListener('abort', onAbort, { once: true });

    ws.addEventListener('open', () => {
      if (closed || gen !== this.generation) { cleanup(); return; }
      opened = true;
      this.connectedSockets++;
      const mNow = this.monoNow();
      this.connectedAtMono = mNow;
      meta.openedAtMono = mNow;
      this.lastError = null;
      if (this.stableSince === null) this.stableSince = this.now();
    });

    ws.addEventListener('message', (event: unknown) => {
      if (closed || gen !== this.generation) return;
      try {
        const rawData = (event as { data?: unknown })?.data;
        const text = typeof rawData === 'string' ? rawData : rawData instanceof Uint8Array ? Buffer.from(rawData).toString('utf8') : String(rawData ?? '');
        const parsed = JSON.parse(text);
        this.ingestMessage(parsed, meta);
      } catch { /* ignore malformed frame */ }
    });

    ws.addEventListener('error', () => {
      if (closed || gen !== this.generation) return;
      this.recordOutage('Binance WS 连接错误');
    });

    ws.addEventListener('close', () => {
      signal.removeEventListener('abort', onAbort);
      const wasActive = !closed && this.active && gen === this.generation && !signal.aborted;
      const retryChunk = this.sockets.get(ws)?.chunk ?? chunk;
      cleanup();
      if (wasActive) {
        this.recordOutage('Binance WS 断开');
        this.scheduleRetry(retryChunk, gen, signal, opened ? 0 : attempt + 1);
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

  private checkWatchdog(): void {
    if (!this.active || this.sockets.size === 0) return;
    const mNow = this.monoNow();
    for (const meta of this.sockets.values()) {
      const refMono = meta.lastBookMono ?? meta.openedAtMono ?? meta.createdAtMono;
      const age = mNow - refMono;
      if (age > STALE_RECONNECT_MS) {
        this.recordOutage(`Binance WS 静默超过 ${Math.round(age)} ms`);
        this.reconnectAll();
        return;
      }
    }
  }

  private recordOutage(reason: string): void {
    this.lastError = reason;
    this.stableSince = null;
    this.outageCount++;
    try { this.onOutage?.(reason); } catch { /* ignore */ }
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
    this.connectedAtMono = null;
    this.lastMessageMono = null;
    this.books.clear();
    this.samples.clear();
    this.momentumCache.clear();
  }
}

export type BinanceFeedOptions = BinanceBookFeedOptions;
