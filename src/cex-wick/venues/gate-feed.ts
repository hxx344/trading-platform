// Gate USDT Perpetual public WebSocket feed (`futures.book_ticker` + `futures.trades`).
// Mirrors AsterPublicFeed resilience: createLowLatencyWs, L100 monotonic guards, L206 anySignal backoff,
// 25s futures.ping keepalive, 95s business-stream silence watchdog, and chunked symbol connections.
import { performance } from 'node:perf_hooks';
import { anySignal } from '../../any-signal.mjs';
import { cmp, isZero } from '../../decimal.ts';
import { createLowLatencyWs } from '../../live/low-latency-ws.ts';
import { isRecord } from '../../live/http.ts';
import {
  canonicalGateSymbol,
  gateSymbolOf,
  signedContractsToBase,
} from './gate-rest.ts';
import {
  decodeWsText,
  midDecimal,
  parseDecimalFlexible,
  type CatchVenueFeed,
  type VenueBookTick,
  type VenueFeedHealth,
  type VenueTrade,
  type WebSocketFactory,
  type WsLike,
} from './types.ts';

const GATE_WS_URL = 'wss://fx-ws.gateio.ws/v4/ws/usdt';
const MAX_SYMBOLS_PER_CONN = 80;
const KEEPALIVE_MS = 25_000;
const SILENT_RECONNECT_MS = 95_000;
const PERIODIC_RECONNECT_MS = (23 * 60 + 50) * 60_000;
const STABLE_RESET_MS = 10_000;
const MAX_BACKOFF_MS = 15_000;

export interface GatePublicFeedOptions {
  wsFactory?: WebSocketFactory;
  now?: () => number;
  monoNow?: () => number;
  getMultiplier?: (symbolOrVenue: string) => string | null;
  onBookTick?: (tick: VenueBookTick) => void;
  onTrade?: (trade: VenueTrade) => void;
  wsUrl?: string;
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

export class GatePublicFeed implements CatchVenueFeed {
  readonly venue = 'gate' as const;
  private readonly wsFactory: WebSocketFactory;
  private readonly now: () => number;
  private readonly monoNow: () => number;
  private readonly getMultiplier?: (symbolOrVenue: string) => string | null;
  private readonly localMultipliers = new Map<string, string>();
  private readonly onBookTick?: (tick: VenueBookTick) => void;
  private readonly onTrade?: (trade: VenueTrade) => void;
  private readonly wsUrl: string;
  private readonly log?: (line: string) => void;

  private readonly books = new Map<string, VenueBookTick>();
  private readonly lastTrades = new Map<string, { id: number | null; time: number }>();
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

  constructor(options: GatePublicFeedOptions = {}) {
    this.wsFactory = options.wsFactory ?? (url => createLowLatencyWs(url) as unknown as WsLike);
    this.now = options.now ?? Date.now;
    this.monoNow = options.monoNow ?? (() => performance.now());
    this.getMultiplier = options.getMultiplier;
    this.onBookTick = options.onBookTick;
    this.onTrade = options.onTrade;
    this.wsUrl = options.wsUrl ?? GATE_WS_URL;
    this.log = options.log;
  }

  setMultipliers(map: ReadonlyMap<string, string>): void {
    for (const [key, value] of map) {
      this.localMultipliers.set(key, value);
    }
  }

  private resolveMultiplier(symbol: string, venueSymbol: string): string | null {
    return this.getMultiplier?.(symbol)
      ?? this.getMultiplier?.(venueSymbol)
      ?? this.localMultipliers.get(symbol)
      ?? this.localMultipliers.get(venueSymbol)
      ?? null;
  }

  setSymbols(nextSymbols: readonly string[]): void {
    const uniq = new Set<string>();
    for (const s of nextSymbols) {
      const clean = s.trim().toUpperCase();
      if (clean && gateSymbolOf(clean)) uniq.add(clean);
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
    for (const key of this.lastTrades.keys()) if (!nextSet.has(key)) this.lastTrades.delete(key);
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
            const ts = Math.floor(this.now() / 1000);
            if (removed.length > 0) {
              const contracts = removed.map(s => gateSymbolOf(s)!.venueSymbol);
              sock.send(JSON.stringify({ time: ts, channel: 'futures.book_ticker', event: 'unsubscribe', payload: contracts }));
              sock.send(JSON.stringify({ time: ts, channel: 'futures.trades', event: 'unsubscribe', payload: contracts }));
            }
            if (added.length > 0) {
              const contracts = added.map(s => gateSymbolOf(s)!.venueSymbol);
              sock.send(JSON.stringify({ time: ts, channel: 'futures.book_ticker', event: 'subscribe', payload: contracts }));
              sock.send(JSON.stringify({ time: ts, channel: 'futures.trades', event: 'subscribe', payload: contracts }));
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

  ingestPayload(raw: unknown): boolean {
    return this.ingestMessage(raw, null);
  }

  private ingestMessage(raw: unknown, sourceMeta: SocketMeta | null): boolean {
    if (!isRecord(raw)) return false;
    const channel = typeof raw.channel === 'string' ? raw.channel : '';
    const event = typeof raw.event === 'string' ? raw.event : '';
    if (channel === 'futures.pong' || event === 'subscribe' || event === 'unsubscribe') return false;
    if (event !== 'update') return false;

    const receivedAt = this.now();
    const monoAt = this.monoNow();

    if (channel === 'futures.book_ticker') {
      if (!isRecord(raw.result)) return false;
      const res = raw.result;
      const venueSymbol = typeof res.s === 'string' ? res.s.trim().toUpperCase() : '';
      const symbol = canonicalGateSymbol(venueSymbol);
      if (!symbol) return false;
      if (sourceMeta !== null && !sourceMeta.chunkSet.has(symbol)) return false;
      let bid: string;
      let ask: string;
      try {
        bid = parseDecimalFlexible(res.b, '买一价', 'positive');
        ask = parseDecimalFlexible(res.a, '卖一价', 'positive');
      } catch {
        return false;
      }
      if (cmp(bid, ask) > 0) return false;

      const mult = this.resolveMultiplier(symbol, venueSymbol);
      let bidQty: string | null = null;
      let askQty: string | null = null;
      if (mult) {
        try {
          if (res.B !== undefined && res.B !== null) {
            const q = signedContractsToBase(res.B, mult, '买一量').qty;
            if (isZero(q)) return false;
            bidQty = q;
          }
          if (res.A !== undefined && res.A !== null) {
            const q = signedContractsToBase(res.A, mult, '卖一量').qty;
            if (isZero(q)) return false;
            askQty = q;
          }
        } catch {
          return false;
        }
      }

      const tRaw = typeof res.t === 'number' && Number.isFinite(res.t) && res.t > 0 ? res.t : null;
      const timeMsRaw = typeof raw.time_ms === 'number' && Number.isFinite(raw.time_ms) && raw.time_ms > 0 ? raw.time_ms : null;
      const eventTime = tRaw ?? timeMsRaw ?? receivedAt;
      const updateId = typeof res.u === 'number' && Number.isSafeInteger(res.u) ? res.u : null;
      const prev = this.books.get(symbol);
      if (prev) {
        if (eventTime < prev.eventTime) return false;
        if (eventTime === prev.eventTime && updateId !== null && prev.updateId !== null && updateId <= prev.updateId) return false;
      }
      const tick: VenueBookTick = {
        venue: 'gate',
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
      try { this.onBookTick?.(tick); } catch { /* isolate consumer errors */ }
      return true;
    }

    if (channel === 'futures.trades') {
      const items = Array.isArray(raw.result) ? raw.result : isRecord(raw.result) ? [raw.result] : [];
      let emitted = false;
      for (const item of items) {
        if (!isRecord(item)) continue;
        const venueSymbol = typeof item.contract === 'string' ? item.contract.trim().toUpperCase() : '';
        const symbol = canonicalGateSymbol(venueSymbol);
        if (!symbol) continue;
        if (sourceMeta !== null && !sourceMeta.chunkSet.has(symbol)) continue;
        const mult = this.resolveMultiplier(symbol, venueSymbol);
        if (!mult) continue;
        let price: string;
        let qty: string;
        let isBuyerMaker: boolean | null = null;
        try {
          price = parseDecimalFlexible(item.price, '成交价', 'positive');
          const parsedSize = signedContractsToBase(item.size, mult, '成交张数');
          if (!parsedSize.side || isZero(parsedSize.qty)) continue;
          qty = parsedSize.qty;
          // Gate futures.trades: size > 0 means buyer initiated (taker buy => isBuyerMaker = false);
          // size < 0 means seller initiated (taker sell => isBuyerMaker = true).
          isBuyerMaker = parsedSize.side === 'sell';
        } catch {
          continue;
        }
        const tradeSeq = typeof item.id === 'number' && Number.isSafeInteger(item.id) ? item.id : null;
        const tradeId = item.id != null ? String(item.id) : null;
        const tradeTime = typeof item.create_time_ms === 'number' && Number.isFinite(item.create_time_ms) && item.create_time_ms > 0
          ? Math.trunc(item.create_time_ms)
          : typeof item.create_time === 'number' && Number.isFinite(item.create_time) && item.create_time > 0
            ? Math.round(item.create_time * 1000)
            : typeof raw.time_ms === 'number' && Number.isFinite(raw.time_ms) && raw.time_ms > 0
              ? Math.trunc(raw.time_ms)
              : receivedAt;

        const prev = this.lastTrades.get(symbol);
        if (prev) {
          if (tradeSeq !== null && prev.id !== null) {
            if (tradeSeq <= prev.id) continue;
          } else if (tradeTime < prev.time) {
            continue;
          }
        }
        this.lastTrades.set(symbol, {
          id: tradeSeq !== null ? tradeSeq : prev?.id ?? null,
          time: Math.max(tradeTime, prev?.time ?? 0),
        });
        this.lastMessageAt = receivedAt;
        this.lastMessageMono = monoAt;
        if (sourceMeta) {
          sourceMeta.lastMarketMono = monoAt;
          sourceMeta.hasMarketMsg = true;
        }
        const trade: VenueTrade = {
          venue: 'gate',
          symbol,
          tradeId,
          tradeSeq,
          price,
          qty,
          isBuyerMaker,
          tradeTime,
          receivedAt,
          monoAt,
        };
        emitted = true;
        try { this.onTrade?.(trade); } catch { /* isolate consumer errors */ }
      }
      return emitted;
    }

    return false;
  }

  getBook(symbol: string, maxAgeMs?: number): VenueBookTick | null {
    const tick = this.books.get(symbol);
    if (!tick) return null;
    if (maxAgeMs !== undefined) {
      const ageMono = this.monoNow() - tick.monoAt;
      const ageWall = this.now() - tick.receivedAt;
      if (ageMono > maxAgeMs || ageMono < -1_000 || ageWall > maxAgeMs + 2_000) return null;
    }
    return tick;
  }

  health(): VenueFeedHealth {
    const ageMs = this.lastMessageMono === null ? null : Math.max(0, Math.round(this.monoNow() - this.lastMessageMono));
    return {
      venue: 'gate',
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
      this.lastTrades.delete(sym);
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
    let ws: WsLike;
    try {
      ws = this.wsFactory(this.wsUrl);
    } catch (error) {
      this.recordOutage(error instanceof Error ? error.message : 'Gate WS 创建失败');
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
      try {
        const ts = Math.floor(this.now() / 1000);
        const contracts = meta.chunk.map(s => gateSymbolOf(s)!.venueSymbol);
        ws.send?.(JSON.stringify({ time: ts, channel: 'futures.book_ticker', event: 'subscribe', payload: contracts }));
        ws.send?.(JSON.stringify({ time: ts, channel: 'futures.trades', event: 'subscribe', payload: contracts }));
      } catch {
        meta.triggerRetry('Gate WS 订阅发送失败');
      }
    });

    ws.addEventListener('message', (event: unknown) => {
      if (closed || gen !== this.generation) return;
      const text = decodeWsText((event as { data?: unknown })?.data);
      if (text === null) return;
      let parsed: unknown;
      try { parsed = JSON.parse(text); } catch { return; }
      meta.lastRecvMono = this.monoNow();
      if (isRecord(parsed) && isRecord(parsed.error)) {
        const msg = typeof parsed.error.message === 'string' ? parsed.error.message : String(parsed.error.code ?? 'protocol_error');
        meta.triggerRetry(`Gate WS 协议错误：${msg.slice(0, 80)}`);
        return;
      }
      this.ingestMessage(parsed, meta);
    });

    ws.addEventListener('error', () => {
      if (closed || gen !== this.generation) return;
      this.recordOutage('Gate WS 连接错误');
    });

    ws.addEventListener('close', () => {
      signal.removeEventListener('abort', onAbort);
      const wasActive = !closed && this.active && gen === this.generation && !signal.aborted;
      const retryChunk = this.sockets.get(ws)?.chunk ?? chunk;
      const nextAttempt = nextAttemptAfterClose(meta);
      cleanup();
      if (wasActive) {
        this.recordOutage('Gate WS 断开');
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

  checkWatchdog(): void {
    if (!this.active || this.sockets.size === 0) return;
    const mNow = this.monoNow();
    for (const [sock, meta] of [...this.sockets.entries()]) {
      const marketRefMono = meta.lastMarketMono ?? meta.openedAtMono ?? meta.createdAtMono;
      const silentMs = mNow - marketRefMono;
      if (silentMs > SILENT_RECONNECT_MS) {
        meta.triggerRetry(`Gate WS 业务行情静默超过 ${Math.round(silentMs)} ms`);
        continue;
      }
      if (meta.openedAtMono !== null && mNow - meta.openedAtMono >= PERIODIC_RECONNECT_MS) {
        this.log?.('Gate 公开行情流达到 23h50m 例行重连');
        this.reconnectAll();
        return;
      }
      if (meta.openedAtMono !== null && typeof sock.send === 'function' && sock.readyState === 1) {
        const lastPing = meta.lastKeepaliveSentMono ?? meta.openedAtMono;
        if (mNow - lastPing >= KEEPALIVE_MS) {
          meta.lastKeepaliveSentMono = mNow;
          try {
            sock.send(JSON.stringify({ time: Math.floor(this.now() / 1000), channel: 'futures.ping' }));
          } catch {
            meta.triggerRetry('Gate WS 保活发送失败');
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
    this.lastTrades.clear();
  }
}
