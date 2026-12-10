// Direct Binance USD-M Futures @bookTicker WebSocket feed for cex-wick.
// Supports uncompressed TCP_NODELAY multi-connection / multi-IP / multi-endpoint racing via src/live/low-latency-ws.ts
// (never imports src/varlighter/* to preserve deploy/component-digests.mjs boundary).
// Uses anySignal (L206), monotonic `u` deduplication + wall/mono freshness (L100), single-replica fault isolation,
// pure top-of-book quantity-change fast path, and 1s/5s/60s OHLC plateau momentum windows.
import { performance } from 'node:perf_hooks';
import { anySignal } from '../any-signal.mjs';
import { decimal } from '../decimal.ts';
import { createLatencyWindow, type LatencyDist, type LatencyWindow } from '../live/latency-window.ts';
import {
  createLowLatencyWs,
  resolveHostIps,
  type LowLatencySocket,
  type LowLatencyWsOptions,
} from '../live/low-latency-ws.ts';
import { diffBps, midDecimal, type LiveBookTick } from './types.ts';

const BINANCE_WS_BASE = 'wss://fstream.binance.com/stream?streams=';
const BINANCE_MARKET_WS_BASE = 'wss://fstream.binance.com/market/stream?streams=';
const DEFAULT_WS_BASES = [BINANCE_WS_BASE, BINANCE_MARKET_WS_BASE] as const;
const MAX_STREAMS_PER_CONN = 180;
const STALE_RECONNECT_MS = 15_000;
const MAX_BACKOFF_MS = 15_000;
const CONNECT_TIMEOUT_MS = 8_000;
const MAX_DEDUP_KEEPALIVE_LAG_MS = 1_500;
const IP_CACHE_TTL_MS = 5 * 60_000;
const LATENCY_WINDOW_MS = 5 * 60_000;
const LATENCY_CAPACITY = 4_096;
const HEALTH_DIST_CACHE_MS = 1_000;
const MOMENTUM_BUCKET_MS = 50;
const MOMENTUM_LAZY_REFRESH_MS = 250;
const DEFAULT_PROD_CONNECTIONS = 3;
const MIN_CONNECTIONS = 1;
const MAX_CONNECTIONS = 4;

export interface WsLike {
  readyState: number;
  addEventListener(type: string, listener: (event: unknown) => void): void;
  removeEventListener(type: string, listener: (event: unknown) => void): void;
  send?(data: string): void;
  close(code?: number, reason?: string): void;
}

export type WebSocketFactory = (url: string) => WsLike;
export type FeedSocket = WsLike | LowLatencySocket;
export type MultiRouteWsFactory = (url: string, options?: LowLatencyWsOptions) => FeedSocket;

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

const ZERO_MOMENTUM: MomentumMetrics = {
  change1sBps: 0,
  change5sBps: 0,
  range1sBps: 0,
  range5sBps: 0,
  range60sBps: 0,
};

export interface BinanceFeedHealth {
  connected: boolean;
  subscribedCount: number;
  activeConnections: number;
  targetConnections?: number;
  startedAt: number | null;
  lastMessageAt: number | null;
  lastMessageAgeMs: number | null;
  stableSince: number | null;
  outageCount: number;
  lastError: string | null;
  dedupDropped?: number;
  priceUnchangedTicks?: number;
  transport?: 'direct' | 'native';
  exchangeQueueMs?: LatencyDist;
  rawLagMs?: LatencyDist;
}

interface MomentumBucket {
  startMono: number;
  endMono: number;
  openMid: number;
  minMid: number;
  maxMid: number;
  closeMid: number;
}

interface CachedMomentum {
  metrics: MomentumMetrics;
  calcMono: number;
}

export interface BinanceBookFeedOptions {
  wsFactory?: MultiRouteWsFactory;
  now?: () => number;
  monoNow?: () => number;
  onTick?: (tick: LiveBookTick, momentum: MomentumMetrics) => void;
  /** Fired on fresh subscribed frames where bid & ask prices are unchanged (only top-of-book B/A quantities changed). */
  onQtyHeartbeat?: (tick: LiveBookTick) => void;
  onOutage?: (reason: string) => void;
  wsBase?: string;
  /** Optional combined-stream base URLs rotated across parallel racing replicas when `wsBase` is omitted. */
  wsBases?: readonly string[];
  /** Parallel racing connections per shard (clamped to 1..4; defaults to 1 when custom `wsFactory` is passed, else 3). */
  connections?: number;
  /** Optional DNS IPv4 resolver override (defaults to `resolveHostIps` when using built-in low-latency transport). */
  resolveIps?: (host: string) => Promise<string[]>;
}

interface ShardGroup {
  readonly shardIdx: number;
  symbols: string[];
  symbolSet: Set<string>;
  readonly replicas: Map<number, ReplicaConn>;
  readonly fallbackReplicas: Set<number>;
  readonly emptyCloseStreaks: Map<number, number>;
  everOpened: boolean;
  inOutage: boolean;
}

interface ReplicaConn {
  readonly shard: ShardGroup;
  readonly replicaIdx: number;
  readonly ws: FeedSocket;
  readonly urlSymbols: Set<string>;
  readonly lowLatency: boolean;
  opened: boolean;
  hadBook: boolean;
  closed: boolean;
  createdAtMono: number;
  openedAtMono: number | null;
  lastBookMono: number | null;
  lastBookAt: number | null;
  retireForStale: (ageMs: number) => void;
  retireAndRetry: () => void;
}

const isWsLike = (ws: FeedSocket): ws is WsLike =>
  typeof (ws as WsLike).addEventListener === 'function';

const isDirectLowLatency = (ws: FeedSocket): boolean =>
  'lowLatency' in ws && ws.lowLatency === true;

function clampConnections(raw: number | undefined, hasCustomFactory: boolean): number {
  if (raw === undefined || !Number.isFinite(raw)) {
    return hasCustomFactory ? 1 : DEFAULT_PROD_CONNECTIONS;
  }
  return Math.min(MAX_CONNECTIONS, Math.max(MIN_CONNECTIONS, Math.trunc(raw)));
}

const NONNEG_DECIMAL_RE = /^\d{1,60}(?:\.\d{1,18})?$/;

function isFastValidBookFields(data: Record<string, unknown>): boolean {
  const b = data.b as string;
  const a = data.a as string;
  if (!NONNEG_DECIMAL_RE.test(b) || !NONNEG_DECIMAL_RE.test(a)) return false;
  const bNum = Number(b);
  const aNum = Number(a);
  if (!(bNum > 0 && aNum >= bNum && Number.isFinite(aNum))) return false;
  if (typeof data.B === 'string' && !NONNEG_DECIMAL_RE.test(data.B)) return false;
  if (typeof data.A === 'string' && !NONNEG_DECIMAL_RE.test(data.A)) return false;
  return true;
}

function parseUpdateId(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isSafeInteger(raw) && raw > 0 ? raw : null;
  }
  if (typeof raw === 'string' && /^\d+$/.test(raw)) {
    const num = Number(raw);
    return Number.isSafeInteger(num) && num > 0 ? num : null;
  }
  return null;
}

function extractProtocolError(parsed: unknown): string | null {
  if (!parsed || typeof parsed !== 'object') return null;
  const rec = parsed as Record<string, unknown>;
  if (typeof rec.s === 'string' || (rec.data && typeof rec.data === 'object')) return null;
  if (rec.error && typeof rec.error === 'object') {
    const err = rec.error as Record<string, unknown>;
    const code = err.code !== undefined ? String(err.code) : '';
    const msg = typeof err.msg === 'string' ? err.msg : '订阅请求被拒绝';
    return code ? `Binance WS 协议错误(${code}): ${msg}` : `Binance WS 协议错误: ${msg}`;
  }
  if (typeof rec.code === 'number' && rec.code !== 0) {
    const msg = typeof rec.msg === 'string' ? rec.msg : '请求异常';
    return `Binance WS 协议错误(${rec.code}): ${msg}`;
  }
  return null;
}

function extractHost(wsBase: string): string {
  try {
    return new URL(wsBase).hostname;
  } catch {
    return '';
  }
}

export class BinanceBookFeed {
  private readonly connectSocket: MultiRouteWsFactory;
  private readonly hasCustomFactory: boolean;
  private readonly now: () => number;
  private readonly monoNow: () => number;
  private onTick?: (tick: LiveBookTick, momentum: MomentumMetrics) => void;
  private readonly onQtyHeartbeat?: (tick: LiveBookTick) => void;
  private readonly onOutage?: (reason: string) => void;
  private readonly wsBases: readonly string[];
  private readonly connectionsPerShard: number;
  private readonly resolveIps: ((host: string) => Promise<string[]>) | null;
  private readonly primaryHost: string;

  private readonly books = new Map<string, LiveBookTick>();
  private readonly lastUpdateId = new Map<string, number>();
  private readonly samples = new Map<string, MomentumBucket[]>();
  private readonly momentumCache = new Map<string, CachedMomentum>();
  private readonly exchangeQueueWindow: LatencyWindow = createLatencyWindow(LATENCY_WINDOW_MS, LATENCY_CAPACITY);
  private readonly rawLagWindow: LatencyWindow = createLatencyWindow(LATENCY_WINDOW_MS, LATENCY_CAPACITY);

  private symbols: string[] = [];
  private active = false;
  private stopCtrl: AbortController | null = null;
  private shards: ShardGroup[] = [];
  private connectedSockets = 0;
  private pendingRetries = 0;
  private startedAt: number | null = null;
  private lastMessageAt: number | null = null;
  private lastMessageMono: number | null = null;
  private stableSince: number | null = null;
  private outageCount = 0;
  private lastError: string | null = null;
  private dedupDropped = 0;
  private priceUnchangedTicks = 0;
  private lastTransport: 'direct' | 'native';
  private watchdog: ReturnType<typeof setInterval> | null = null;
  private generation = 0;
  private subMsgId = 1;

  private resolvedIps: string[] = [];
  private ipsResolvedAtMono = -Infinity;
  private ipRefreshPromise: Promise<string[]> | null = null;

  private cachedDistAtMono = -Infinity;
  private cachedQueueDist: LatencyDist = { n: 0, min: null, p50: null, p90: null, max: null };
  private cachedLagDist: LatencyDist = { n: 0, min: null, p50: null, p90: null, max: null };

  constructor(options: BinanceFeedOptions = {}) {
    this.hasCustomFactory = options.wsFactory !== undefined;
    this.connectSocket = options.wsFactory ?? ((url, opts) => createLowLatencyWs(url, opts));
    this.now = options.now ?? Date.now;
    this.monoNow = options.monoNow ?? (() => performance.now());
    this.onTick = options.onTick;
    this.onQtyHeartbeat = options.onQtyHeartbeat;
    this.onOutage = options.onOutage;
    this.wsBases = options.wsBase
      ? [options.wsBase]
      : options.wsBases && options.wsBases.length > 0
        ? [...options.wsBases]
        : DEFAULT_WS_BASES;
    this.connectionsPerShard = clampConnections(options.connections, this.hasCustomFactory);
    this.resolveIps = options.resolveIps ?? (this.hasCustomFactory ? null : resolveHostIps);
    this.primaryHost = extractHost(this.wsBases[0]!);
    this.lastTransport = this.hasCustomFactory ? 'native' : 'direct';
  }

  setOnTick(cb: (tick: LiveBookTick, momentum: MomentumMetrics) => void): void {
    this.onTick = cb;
  }

  /** Pre-resolve and cache edge IPv4 addresses for multi-route racing (safe no-op in offline custom-wsFactory tests). */
  warmIps(): Promise<string[]> {
    if (!this.resolveIps || !this.primaryHost) return Promise.resolve([]);
    const mNow = this.monoNow();
    if (this.resolvedIps.length > 0 && mNow - this.ipsResolvedAtMono < IP_CACHE_TTL_MS) {
      return Promise.resolve(this.resolvedIps);
    }
    if (this.ipRefreshPromise) return this.ipRefreshPromise;
    const resolver = this.resolveIps;
    const host = this.primaryHost;
    const task = resolver(host)
      .then(ips => {
        const clean = [...new Set(ips.map(ip => ip.trim()).filter(Boolean))];
        if (clean.length > 0) {
          this.resolvedIps = clean;
          this.ipsResolvedAtMono = this.monoNow();
        }
        return this.resolvedIps;
      })
      .catch(() => this.resolvedIps)
      .finally(() => {
        if (this.ipRefreshPromise === task) this.ipRefreshPromise = null;
      });
    this.ipRefreshPromise = task;
    return task;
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

    // Prune dropped symbol caches immediately
    for (const key of this.books.keys()) if (!nextSet.has(key)) this.books.delete(key);
    for (const key of this.lastUpdateId.keys()) if (!nextSet.has(key)) this.lastUpdateId.delete(key);
    for (const key of this.samples.keys()) if (!nextSet.has(key)) this.samples.delete(key);
    for (const key of this.momentumCache.keys()) if (!nextSet.has(key)) this.momentumCache.delete(key);
    if (!this.active) return;

    // Hot incremental SUBSCRIBE/UNSUBSCRIBE across all live replicas of a single shard (avoids tearing down live routes)
    if (sorted.length <= MAX_STREAMS_PER_CONN && this.shards.length === 1) {
      const shard = this.shards[0]!;
      const openReps = [...shard.replicas.values()].filter(r => r.opened && !r.closed);
      if (openReps.length > 0 && openReps.every(r => typeof r.ws.send === 'function' && r.ws.readyState === 1)) {
        shard.symbols = [...sorted];
        shard.symbolSet = new Set(sorted);
        let sentCount = 0;
        const failedReps: ReplicaConn[] = [];
        const unsubPayload = removed.length > 0
          ? JSON.stringify({ method: 'UNSUBSCRIBE', params: removed.map(s => `${s.toLowerCase()}@bookTicker`), id: this.subMsgId++ })
          : null;
        const subPayload = added.length > 0
          ? JSON.stringify({ method: 'SUBSCRIBE', params: added.map(s => `${s.toLowerCase()}@bookTicker`), id: this.subMsgId++ })
          : null;
        for (const rep of openReps) {
          try {
            if (unsubPayload) rep.ws.send!(unsubPayload);
            if (subPayload) rep.ws.send!(subPayload);
            sentCount++;
          } catch {
            failedReps.push(rep);
          }
        }
        if (sentCount > 0) {
          for (const bad of failedReps) bad.retireAndRetry();
          // Any CONNECTING sibling reconciles delta against its urlSymbols snapshot upon open; backoff siblings read shard.symbols.
          return;
        }
      }
    }
    this.reconnectAll();
  }

  start(): void {
    if (this.active) return;
    this.active = true;
    this.startedAt = this.now();
    void this.warmIps();
    this.reconnectAll();
    this.watchdog = setInterval(() => this.checkWatchdog(), 2_000);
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
    this.stableSince = null;
  }

  /** Inject one raw bookTicker payload (also useful for deterministic tests). */
  ingestPayload(raw: unknown): boolean {
    return this.ingestMessage(raw, null);
  }

  private ingestMessage(raw: unknown, sourceRep: ReplicaConn | null): boolean {
    if (!raw || typeof raw !== 'object') return false;
    const envelope = raw as Record<string, unknown>;
    const data = (envelope.data && typeof envelope.data === 'object' ? envelope.data : envelope) as Record<string, unknown>;
    if (typeof data.s !== 'string' || typeof data.b !== 'string' || typeof data.a !== 'string') return false;
    const symbol = data.s.toUpperCase();
    // Drop post-UNSUBSCRIBE in-flight frames arriving on an active WS replica (P2-4)
    if (sourceRep !== null && !sourceRep.shard.symbolSet.has(symbol)) return false;

    const receivedAt = this.now();
    const monoAt = this.monoNow();
    const txTime = typeof data.T === 'number' && Number.isFinite(data.T) && data.T > 0 ? data.T : null;
    const evTime = typeof data.E === 'number' && Number.isFinite(data.E) && data.E > 0 ? data.E : null;
    const srcTime = txTime ?? evTime;
    const eventTime = srcTime ?? receivedAt;
    const updateId = parseUpdateId(data.u);
    const prevTick = this.books.get(symbol);

    // Refresh slow-backup replica watchdog timestamp ONLY when its duplicate frame is genuinely caught up to live head
    // (capped at `prevTick.monoAt` and never touching global `lastMessageMono`, so stale replays cannot spoof freshness or escape watchdog, L100).
    const maybeKeepAliveBackupReplica = () => {
      if (sourceRep === null || prevTick === undefined) return;
      const monoLag = monoAt - prevTick.monoAt;
      const eventLag = prevTick.eventTime - eventTime;
      const wallSrcOk = srcTime === null || (receivedAt - srcTime <= MAX_DEDUP_KEEPALIVE_LAG_MS + 2_000);
      if (monoLag >= 0 && monoLag <= MAX_DEDUP_KEEPALIVE_LAG_MS && eventLag <= MAX_DEDUP_KEEPALIVE_LAG_MS && wallSrcOk) {
        sourceRep.hadBook = true;
        if (sourceRep.lastBookMono === null || prevTick.monoAt > sourceRep.lastBookMono) {
          sourceRep.lastBookMono = prevTick.monoAt;
          sourceRep.lastBookAt = prevTick.receivedAt;
        }
      }
    };

    // L100 / L223: fast duplicate drop before 4x BigInt decimal() scaling on 3-way WS race,
    // while strictly delaying `lastUpdateId.set(...)` until after decimal() + bid <= ask succeed so corrupt high-u frames cannot poison replicas.
    if (updateId !== null) {
      const prevU = this.lastUpdateId.get(symbol);
      if (prevU !== undefined && updateId <= prevU) {
        if (!isFastValidBookFields(data)) return false;
        this.dedupDropped++;
        maybeKeepAliveBackupReplica();
        return false;
      }
    } else if (prevTick && eventTime < prevTick.eventTime) {
      if (!isFastValidBookFields(data)) return false;
      this.dedupDropped++;
      maybeKeepAliveBackupReplica();
      return false;
    }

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
    if (updateId !== null) {
      this.lastUpdateId.set(symbol, updateId);
    }

    // Global & winning-replica freshness ONLY advances on frames that strictly advance book state
    this.lastMessageAt = receivedAt;
    this.lastMessageMono = monoAt;
    if (sourceRep !== null) {
      sourceRep.hadBook = true;
      sourceRep.lastBookMono = monoAt;
      sourceRep.lastBookAt = receivedAt;
    } else if (this.active) {
      for (const shard of this.shards) {
        if (shard.symbolSet.has(symbol) || this.shards.length <= 1) {
          for (const rep of shard.replicas.values()) {
            if (rep.opened && !rep.closed) {
              rep.hadBook = true;
              rep.lastBookMono = monoAt;
              rep.lastBookAt = receivedAt;
            }
          }
        }
      }
    }
    if (this.stableSince === null) this.stableSince = receivedAt;

    // Record winning-frame exchange queue (E - T) and arrival lag (receivedAt - (T ?? E))
    if (txTime !== null && evTime !== null) {
      const queueMs = evTime - txTime;
      if (queueMs >= -1_000 && queueMs <= 600_000) this.exchangeQueueWindow.add(monoAt, queueMs);
    }
    if (srcTime !== null) {
      const lagMs = receivedAt - srcTime;
      if (lagMs >= -600_000 && lagMs <= 600_000) this.rawLagWindow.add(monoAt, lagMs);
    }

    // Fast path: pure top-of-book quantity change (`b` and `a` unchanged, only `B`/`A` changed)
    if (prevTick !== undefined && prevTick.bid === bid && prevTick.ask === ask) {
      this.priceUnchangedTicks++;
      const tick: LiveBookTick = {
        symbol,
        bid,
        bidQty,
        ask,
        askQty,
        mid: prevTick.mid,
        spreadBps: prevTick.spreadBps,
        eventTime,
        receivedAt,
        monoAt,
      };
      this.books.set(symbol, tick);
      this.touchMomentumPlateau(symbol, Number(prevTick.mid), monoAt);
      try {
        this.onQtyHeartbeat?.(tick);
      } catch { /* isolate feed from consumer error */ }
      return true;
    }

    const mid = midDecimal(bid, ask);
    const spreadBps = diffBps(ask, bid);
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
    this.books.set(symbol, tick);
    const momentum = this.updateMomentum(symbol, Number(mid), monoAt);
    this.momentumCache.set(symbol, { metrics: momentum, calcMono: monoAt });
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

  /** Return cached book only if it arrived at or after `minReceivedAt` (used after shadowHedgeDelayMs). */
  getBookAfter(symbol: string, minReceivedAt: number, maxAgeMs?: number): LiveBookTick | null {
    const tick = this.getBook(symbol, maxAgeMs);
    if (!tick || tick.receivedAt < minReceivedAt) return null;
    return tick;
  }

  /**
   * Returns a symbol's cached book only when BOTH the symbol's owning WS shard (any healthy open replica)
   * and global stream are fresh within `streamMaxAgeMs` (monotonic + wall-clock, L100) AND this symbol
   * has a valid book within `symbolMaxAgeMs`.
   */
  getFreshBook(symbol: string, streamMaxAgeMs: number, symbolMaxAgeMs: number): LiveBookTick | null {
    const tick = this.books.get(symbol);
    if (!tick) return null;
    const monoNow = this.monoNow();
    const wallNow = this.now();
    if (this.active) {
      if (!this.isFresh(streamMaxAgeMs)) return null;
      if (this.shards.length > 1) {
        let ownerFresh = false;
        for (const shard of this.shards) {
          if (!shard.symbolSet.has(symbol)) continue;
          for (const rep of shard.replicas.values()) {
            if (!rep.opened || rep.closed || rep.lastBookMono === null || rep.lastBookAt === null) continue;
            const shardAgeMono = monoNow - rep.lastBookMono;
            const shardAgeWall = wallNow - rep.lastBookAt;
            if (shardAgeMono >= -1_000 && shardAgeMono <= streamMaxAgeMs && shardAgeWall <= streamMaxAgeMs + 2_000) {
              ownerFresh = true;
              break;
            }
          }
          if (ownerFresh) break;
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
    const list = this.samples.get(symbol);
    const cached = this.momentumCache.get(symbol);
    if (!list || list.length === 0) return cached?.metrics ?? ZERO_MOMENTUM;
    const mNow = this.monoNow();
    if (cached && mNow - cached.calcMono <= MOMENTUM_LAZY_REFRESH_MS) {
      return cached.metrics;
    }
    const curMid = list[list.length - 1]!.closeMid;
    const refreshed = this.computeMomentumAt(symbol, list, curMid, mNow);
    this.momentumCache.set(symbol, { metrics: refreshed, calcMono: mNow });
    return refreshed;
  }

  isFresh(maxAgeMs: number): boolean {
    if (!this.active || this.lastMessageMono === null || this.lastMessageAt === null) return false;
    const ageMono = this.monoNow() - this.lastMessageMono;
    const ageWall = this.now() - this.lastMessageAt;
    return ageMono >= -1_000 && ageMono <= maxAgeMs && ageWall <= maxAgeMs + 2_000;
  }

  health(): BinanceFeedHealth {
    const mNow = this.monoNow();
    const ageMs = this.lastMessageMono === null ? null : Math.max(0, Math.round(mNow - this.lastMessageMono));
    if (mNow - this.cachedDistAtMono >= HEALTH_DIST_CACHE_MS || mNow < this.cachedDistAtMono) {
      this.cachedQueueDist = this.exchangeQueueWindow.view(mNow);
      this.cachedLagDist = this.rawLagWindow.view(mNow);
      this.cachedDistAtMono = mNow;
    }
    let hasDirect = false;
    let hasOpen = false;
    for (const shard of this.shards) {
      for (const rep of shard.replicas.values()) {
        if (!rep.closed) {
          hasOpen = true;
          if (rep.lowLatency) hasDirect = true;
        }
      }
    }
    const transport: 'direct' | 'native' = hasOpen ? (hasDirect ? 'direct' : 'native') : this.lastTransport;
    const targetShardCount = this.shards.length > 0
      ? this.shards.length
      : this.symbols.length <= MAX_STREAMS_PER_CONN
        ? 1
        : Math.ceil(Math.max(1, this.symbols.length - 1) / (MAX_STREAMS_PER_CONN - 1));
    return {
      connected: this.active && this.connectedSockets > 0,
      subscribedCount: this.symbols.length,
      activeConnections: this.connectedSockets,
      targetConnections: this.active ? targetShardCount * this.connectionsPerShard : 0,
      startedAt: this.startedAt,
      lastMessageAt: this.lastMessageAt,
      lastMessageAgeMs: ageMs,
      stableSince: this.stableSince,
      outageCount: this.outageCount,
      lastError: this.lastError,
      dedupDropped: this.dedupDropped,
      priceUnchangedTicks: this.priceUnchangedTicks,
      transport,
      exchangeQueueMs: this.cachedQueueDist,
      rawLagMs: this.cachedLagDist,
    };
  }

  /** O(1) plateau timestamp extension on pure quantity-change ticks so subsequent 1s/5s price spikes & 60s decay stay exact. */
  private touchMomentumPlateau(symbol: string, midNum: number, monoAt: number): void {
    if (!Number.isFinite(midNum) || midNum <= 0) return;
    let list = this.samples.get(symbol);
    if (!list || list.length === 0) {
      list = [{ startMono: monoAt, endMono: monoAt, openMid: midNum, minMid: midNum, maxMid: midNum, closeMid: midNum }];
      this.samples.set(symbol, list);
      return;
    }
    const last = list[list.length - 1]!;
    if (last.openMid === midNum && last.minMid === midNum && last.maxMid === midNum && last.closeMid === midNum) {
      if (monoAt > last.endMono) last.endMono = monoAt;
    } else {
      list.push({ startMono: monoAt, endMono: monoAt, openMid: midNum, minMid: midNum, maxMid: midNum, closeMid: midNum });
    }
    this.pruneMomentumBuckets(symbol, list, monoAt);
  }

  private updateMomentum(symbol: string, midNum: number, monoAt: number): MomentumMetrics {
    if (!Number.isFinite(midNum) || midNum <= 0) return ZERO_MOMENTUM;
    let list = this.samples.get(symbol);
    if (!list) {
      list = [];
      this.samples.set(symbol, list);
    }
    const last = list[list.length - 1];
    if (last && monoAt - last.startMono < MOMENTUM_BUCKET_MS) {
      if (monoAt > last.endMono) last.endMono = monoAt;
      if (midNum < last.minMid) last.minMid = midNum;
      if (midNum > last.maxMid) last.maxMid = midNum;
      last.closeMid = midNum;
    } else {
      list.push({ startMono: monoAt, endMono: monoAt, openMid: midNum, minMid: midNum, maxMid: midNum, closeMid: midNum });
    }
    return this.computeMomentumAt(symbol, list, midNum, monoAt);
  }

  private pruneMomentumBuckets(symbol: string, list: MomentumBucket[], monoAt: number): void {
    const maxWindowMs = symbol === 'BTCUSDT' ? 60_000 : 5_000;
    const cutoff = monoAt - maxWindowMs;
    while (list.length > 1 && list[0]!.endMono < cutoff) list.shift();
  }

  private computeMomentumAt(symbol: string, list: MomentumBucket[], midNum: number, monoAt: number): MomentumMetrics {
    this.pruneMomentumBuckets(symbol, list, monoAt);
    let min1 = midNum, max1 = midNum, ref1 = midNum;
    let min5 = midNum, max5 = midNum, ref5 = midNum;
    let min60 = midNum, max60 = midNum;
    let seen1 = false, seen5 = false;

    for (const b of list) {
      const ageEnd = monoAt - b.endMono;
      if (ageEnd <= 60_000) {
        if (b.minMid < min60) min60 = b.minMid;
        if (b.maxMid > max60) max60 = b.maxMid;
      }
      if (ageEnd <= 5_000) {
        if (!seen5) { ref5 = b.openMid; seen5 = true; }
        if (b.minMid < min5) min5 = b.minMid;
        if (b.maxMid > max5) max5 = b.maxMid;
      }
      if (ageEnd <= 1_000) {
        if (!seen1) { ref1 = b.openMid; seen1 = true; }
        if (b.minMid < min1) min1 = b.minMid;
        if (b.maxMid > max1) max1 = b.maxMid;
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

    this.shards = chunks.map((chunk, shardIdx) => ({
      shardIdx,
      symbols: [...chunk],
      symbolSet: new Set(chunk),
      replicas: new Map(),
      fallbackReplicas: new Set(),
      emptyCloseStreaks: new Map(),
      everOpened: false,
      inOutage: false,
    }));

    for (const shard of this.shards) {
      for (let replicaIdx = 0; replicaIdx < this.connectionsPerShard; replicaIdx++) {
        this.openReplica(shard, replicaIdx, gen, ctrl.signal, 0);
      }
    }
  }

  private pickEndpointBase(shard: ShardGroup, replicaIdx: number, attempt: number): string {
    if (this.wsBases.length <= 1 || attempt > 0 || shard.fallbackReplicas.has(replicaIdx)) {
      return this.wsBases[0]!;
    }
    return this.wsBases[replicaIdx % this.wsBases.length]!;
  }

  private pickIp(base: string, shardIdx: number, replicaIdx: number, attempt: number): string | undefined {
    if (!this.primaryHost || extractHost(base) !== this.primaryHost) return undefined;
    const mNow = this.monoNow();
    if (this.resolveIps && mNow - this.ipsResolvedAtMono >= IP_CACHE_TTL_MS) {
      void this.warmIps();
    }
    if (this.resolvedIps.length === 0) return undefined;
    return this.resolvedIps[(shardIdx + replicaIdx + attempt) % this.resolvedIps.length];
  }

  private shardHasHealthySibling(shard: ShardGroup, excludeReplicaIdx: number, mNow: number): boolean {
    for (const rep of shard.replicas.values()) {
      if (rep.replicaIdx === excludeReplicaIdx || rep.closed) continue;
      if (rep.opened) {
        const refMono = rep.lastBookMono ?? rep.openedAtMono ?? rep.createdAtMono;
        if (mNow - refMono <= STALE_RECONNECT_MS) return true;
      } else if (!shard.everOpened) {
        // Initial cold connect: do not declare startup outage while sibling handshakes are still in flight
        const age = mNow - rep.createdAtMono;
        if (age <= STALE_RECONNECT_MS) return true;
      }
    }
    return false;
  }

  private anyOtherShardHealthy(excludeShardIdx: number, mNow: number): boolean {
    for (const shard of this.shards) {
      if (shard.shardIdx === excludeShardIdx) continue;
      if (this.shardHasHealthySibling(shard, -1, mNow)) return true;
    }
    return false;
  }

  private invalidateShardCache(shard: ShardGroup, mNow: number): void {
    const keepCanary = this.anyOtherShardHealthy(shard.shardIdx, mNow);
    for (const sym of shard.symbols) {
      if (sym === 'BTCUSDT' && keepCanary) continue;
      this.books.delete(sym);
      this.lastUpdateId.delete(sym);
      this.samples.delete(sym);
      this.momentumCache.delete(sym);
    }
    if (this.connectedSockets === 0) {
      this.lastMessageMono = null;
    }
  }

  private handleReplicaLoss(shard: ShardGroup, excludeReplicaIdx: number, reason: string): void {
    const mNow = this.monoNow();
    if (this.shardHasHealthySibling(shard, excludeReplicaIdx, mNow)) {
      // Single-replica fault isolated: keep books, dedup watermarks, and resting Aster quotes undisturbed!
      return;
    }
    this.invalidateShardCache(shard, mNow);
    if (!shard.inOutage) {
      shard.inOutage = true;
      this.recordOutage(reason);
    }
  }

  private openReplica(shard: ShardGroup, replicaIdx: number, gen: number, signal: AbortSignal, attempt: number): void {
    if (!this.active || gen !== this.generation || signal.aborted) return;
    const urlSnapshot = [...shard.symbols];
    const streamPath = urlSnapshot.map(s => `${s.toLowerCase()}@bookTicker`).join('/');
    const base = this.pickEndpointBase(shard, replicaIdx, attempt);
    const url = `${base}${streamPath}`;
    const ip = this.pickIp(base, shard.shardIdx, replicaIdx, attempt);
    const sockOpts: LowLatencyWsOptions = {
      ...(ip !== undefined ? { ip } : {}),
      connectTimeoutMs: CONNECT_TIMEOUT_MS,
    };

    let ws: FeedSocket;
    try {
      ws = this.connectSocket(url, sockOpts);
    } catch (error) {
      this.handleReplicaLoss(shard, replicaIdx, error instanceof Error ? error.message : 'WS 创建失败');
      this.scheduleRetry(shard, replicaIdx, gen, signal, attempt + 1);
      return;
    }

    const lowLatency = isDirectLowLatency(ws);
    this.lastTransport = lowLatency ? 'direct' : 'native';

    const computeNextAttempt = (wasOpened: boolean, hadBook: boolean): number => {
      if (hadBook) {
        shard.emptyCloseStreaks.delete(replicaIdx);
        return 0;
      }
      if (base !== this.wsBases[0]) {
        shard.fallbackReplicas.add(replicaIdx);
      }
      if (!wasOpened) {
        return attempt + 1;
      }
      const streak = (shard.emptyCloseStreaks.get(replicaIdx) ?? 0) + 1;
      shard.emptyCloseStreaks.set(replicaIdx, streak);
      return streak <= 1 ? 0 : Math.min(streak - 1, 5);
    };

    const rep: ReplicaConn = {
      shard,
      replicaIdx,
      ws,
      urlSymbols: new Set(urlSnapshot),
      lowLatency,
      opened: false,
      hadBook: false,
      closed: false,
      createdAtMono: this.monoNow(),
      openedAtMono: null,
      lastBookMono: null,
      lastBookAt: null,
      retireForStale: (ageMs: number) => {
        if (rep.closed || gen !== this.generation || !this.active || signal.aborted) return;
        const nextAttempt = computeNextAttempt(rep.opened, rep.hadBook);
        cleanup();
        this.handleReplicaLoss(shard, replicaIdx, `Binance WS 静默超过 ${Math.round(ageMs)} ms`);
        this.scheduleRetry(shard, replicaIdx, gen, signal, nextAttempt);
      },
      retireAndRetry: () => {
        if (rep.closed || gen !== this.generation || !this.active || signal.aborted) return;
        const nextAttempt = computeNextAttempt(rep.opened, rep.hadBook);
        cleanup();
        this.handleReplicaLoss(shard, replicaIdx, 'Binance WS 发送订阅变更失败');
        this.scheduleRetry(shard, replicaIdx, gen, signal, nextAttempt);
      },
    };
    shard.replicas.set(replicaIdx, rep);

    let pendingErrorReason: string | null = null;

    const cleanup = () => {
      if (rep.closed) return;
      rep.closed = true;
      signal.removeEventListener('abort', onAbort);
      if (shard.replicas.get(replicaIdx) === rep) {
        shard.replicas.delete(replicaIdx);
      }
      if (rep.opened) {
        this.connectedSockets = Math.max(0, this.connectedSockets - 1);
      }
      try { ws.close(); } catch { /* ignore */ }
    };

    const onAbort = () => cleanup();
    signal.addEventListener('abort', onAbort, { once: true });

    const onOpen = () => {
      if (rep.closed || gen !== this.generation) { cleanup(); return; }
      rep.opened = true;
      shard.everOpened = true;
      shard.inOutage = false;
      this.connectedSockets++;
      const mNow = this.monoNow();
      rep.openedAtMono = mNow;
      this.lastError = null;
      if (this.stableSince === null) this.stableSince = this.now();

      // Reconcile any setSymbols() delta that occurred while this replica was in CONNECTING state
      const toRemove = [...rep.urlSymbols].filter(s => !shard.symbolSet.has(s));
      const toAdd = shard.symbols.filter(s => !rep.urlSymbols.has(s));
      if (toRemove.length > 0 || toAdd.length > 0) {
        if (typeof ws.send === 'function' && ws.readyState === 1) {
          try {
            if (toRemove.length > 0) {
              ws.send(JSON.stringify({ method: 'UNSUBSCRIBE', params: toRemove.map(s => `${s.toLowerCase()}@bookTicker`), id: this.subMsgId++ }));
            }
            if (toAdd.length > 0) {
              ws.send(JSON.stringify({ method: 'SUBSCRIBE', params: toAdd.map(s => `${s.toLowerCase()}@bookTicker`), id: this.subMsgId++ }));
            }
          } catch {
            rep.retireAndRetry();
          }
        } else {
          // Socket does not support live SUBSCRIBE/UNSUBSCRIBE -> reopen immediately with latest shard.symbols URL
          cleanup();
          this.scheduleRetry(shard, replicaIdx, gen, signal, 0);
        }
      }
    };

    const onMessage = (event: unknown) => {
      if (rep.closed || gen !== this.generation) return;
      let parsed: unknown;
      try {
        const rawData = (event as { data?: unknown })?.data;
        const text = typeof rawData === 'string'
          ? rawData
          : Buffer.isBuffer(rawData)
            ? rawData.toString('utf8')
            : rawData instanceof Uint8Array
              ? Buffer.from(rawData).toString('utf8')
              : String(rawData ?? '');
        parsed = JSON.parse(text);
      } catch {
        return; // ignore malformed frame
      }
      const protoErr = extractProtocolError(parsed);
      if (protoErr !== null) {
        if (base !== this.wsBases[0]) shard.fallbackReplicas.add(replicaIdx);
        cleanup();
        this.handleReplicaLoss(shard, replicaIdx, protoErr);
        this.scheduleRetry(shard, replicaIdx, gen, signal, attempt + 1);
        return;
      }
      this.ingestMessage(parsed, rep);
    };

    const onError = (event: unknown) => {
      if (rep.closed || gen !== this.generation) return;
      const msg = typeof (event as { message?: unknown })?.message === 'string' && (event as { message: string }).message.trim()
        ? `Binance WS 连接错误: ${(event as { message: string }).message.trim()}`
        : 'Binance WS 连接错误';
      pendingErrorReason = msg;
      this.handleReplicaLoss(shard, replicaIdx, msg);
    };

    const onClose = () => {
      const wasActive = !rep.closed && this.active && gen === this.generation && !signal.aborted;
      const wasOpened = rep.opened;
      const hadBook = rep.hadBook;
      cleanup();
      if (wasActive) {
        this.handleReplicaLoss(shard, replicaIdx, pendingErrorReason ?? 'Binance WS 断开');
        this.scheduleRetry(shard, replicaIdx, gen, signal, computeNextAttempt(wasOpened, hadBook));
      }
    };

    if (isWsLike(ws)) {
      ws.addEventListener('open', onOpen);
      ws.addEventListener('message', onMessage);
      ws.addEventListener('error', onError);
      ws.addEventListener('close', onClose);
    } else {
      ws.onopen = onOpen;
      ws.onmessage = onMessage;
      ws.onerror = onError;
      ws.onclose = onClose;
    }
  }

  private scheduleRetry(shard: ShardGroup, replicaIdx: number, gen: number, signal: AbortSignal, attempt: number): void {
    if (!this.active || gen !== this.generation || signal.aborted) return;
    const delayMs = Math.min(MAX_BACKOFF_MS, 500 * Math.pow(2, Math.min(attempt, 5)));
    this.pendingRetries++;
    const waitSig = anySignal([signal], delayMs);
    const onDone = () => {
      if (gen === this.generation) this.pendingRetries = Math.max(0, this.pendingRetries - 1);
      if (signal.aborted || gen !== this.generation || !this.active) return;
      if (!this.shards.includes(shard)) return;
      this.openReplica(shard, replicaIdx, gen, signal, attempt);
    };
    waitSig.addEventListener('abort', onDone, { once: true });
  }

  private checkWatchdog(): void {
    if (!this.active || this.shards.length === 0) return;
    const mNow = this.monoNow();
    const staleReplicas: Array<{ rep: ReplicaConn; age: number }> = [];
    for (const shard of this.shards) {
      for (const rep of shard.replicas.values()) {
        if (rep.closed) continue;
        const refMono = rep.lastBookMono ?? rep.openedAtMono ?? rep.createdAtMono;
        const age = mNow - refMono;
        if (age > STALE_RECONNECT_MS) {
          staleReplicas.push({ rep, age });
        }
      }
    }
    for (const { rep, age } of staleReplicas) {
      rep.retireForStale(age);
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
    for (const shard of this.shards) {
      for (const rep of shard.replicas.values()) {
        try { rep.ws.close(); } catch { /* ignore */ }
      }
      shard.replicas.clear();
    }
    this.shards = [];
    this.connectedSockets = 0;
    this.pendingRetries = 0;
    this.lastMessageMono = null;
    this.books.clear();
    this.lastUpdateId.clear();
    this.samples.clear();
    this.momentumCache.clear();
    this.cachedDistAtMono = -Infinity;
  }
}

export type BinanceFeedOptions = BinanceBookFeedOptions;
