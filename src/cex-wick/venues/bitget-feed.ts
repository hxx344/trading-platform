// Bitget USDT-FUTURES public WebSocket feed (`books1` + `trade`).
// Uses createLowLatencyWs, skips initial `trade` snapshot replay, applies L100 monotonic guards,
// L206 anySignal backoff, 25s literal 'ping'/'pong' keepalive, and 95s business-silence watchdog.
import { performance } from 'node:perf_hooks';
import { anySignal } from '../../any-signal.mjs';
import { cmp } from '../../decimal.ts';
import { BITGET_PRODUCT_TYPE } from '../../live/bitget-signing.ts';
import { isRecord } from '../../live/http.ts';
import { createLowLatencyWs } from '../../live/low-latency-ws.ts';
import { cexWickBitgetSymbolOf } from './bitget-rest.ts';
import {
  decodeWsText,
  midDecimal,
  parseDecimalFlexible,
  scrubVenueText,
  type CatchVenueFeed,
  type VenueBookTick,
  type VenueFeedHealth,
  type VenueTrade,
  type WebSocketFactory,
  type WsLike,
} from './types.ts';

const BITGET_PUBLIC_WS_URL = 'wss://ws.bitget.com/v2/ws/public';
const MAX_SYMBOLS_PER_CONN = 80;
const SUBSCRIBE_ARG_CHUNK = 50;
const KEEPALIVE_MS = 25_000;
const SILENT_RECONNECT_MS = 95_000;
const PERIODIC_RECONNECT_MS = (23 * 60 + 50) * 60_000;
const STABLE_RESET_MS = 10_000;
const MAX_BACKOFF_MS = 15_000;

export interface BitgetPublicFeedOptions {
  wsFactory?: WebSocketFactory;
  now?: () => number;
  monoNow?: () => number;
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

function buildSubscribeArgs(symbols: readonly string[]): { instType: string; channel: string; instId: string }[] {
  const args: { instType: string; channel: string; instId: string }[] = [];
  for (const s of symbols) {
    const resolved = cexWickBitgetSymbolOf(s);
    if (!resolved) continue;
    args.push(
      { instType: BITGET_PRODUCT_TYPE, channel: 'books1', instId: resolved.venueSymbol },
      { instType: BITGET_PRODUCT_TYPE, channel: 'trade', instId: resolved.venueSymbol },
    );
  }
  return args;
}

function sendArgsBatched(ws: WsLike, op: 'subscribe' | 'unsubscribe', args: readonly { instType: string; channel: string; instId: string }[]): void {
  for (let i = 0; i < args.length; i += SUBSCRIBE_ARG_CHUNK) {
    ws.send?.(JSON.stringify({ op, args: args.slice(i, i + SUBSCRIBE_ARG_CHUNK) }));
  }
}

export class BitgetPublicFeed implements CatchVenueFeed {
  readonly venue = 'bitget' as const;
  private readonly wsFactory: WebSocketFactory;
  private readonly now: () => number;
  private readonly monoNow: () => number;
  private readonly onBookTick?: (tick: VenueBookTick) => void;
  private readonly onTrade?: (trade: VenueTrade) => void;
  private readonly wsUrl: string;
  private readonly log?: (line: string) => void;

  private readonly books = new Map<string, VenueBookTick>();
  private readonly lastTrades = new Map<string, { idBig: bigint | null; idStr: string | null; time: number }>();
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

  constructor(options: BitgetPublicFeedOptions = {}) {
    this.wsFactory = options.wsFactory ?? (url => createLowLatencyWs(url) as unknown as WsLike);
    this.now = options.now ?? Date.now;
    this.monoNow = options.monoNow ?? (() => performance.now());
    this.onBookTick = options.onBookTick;
    this.onTrade = options.onTrade;
    this.wsUrl = options.wsUrl ?? BITGET_PUBLIC_WS_URL;
    this.log = options.log;
  }

  setSymbols(nextSymbols: readonly string[]): void {
    const uniq = new Set<string>();
    for (const s of nextSymbols) {
      const clean = s.trim().toUpperCase();
      if (clean && cexWickBitgetSymbolOf(clean)) uniq.add(clean);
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
            if (removed.length > 0) sendArgsBatched(sock, 'unsubscribe', buildSubscribeArgs(removed));
            if (added.length > 0) sendArgsBatched(sock, 'subscribe', buildSubscribeArgs(added));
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
    if (raw.event === 'subscribe' || raw.event === 'unsubscribe') return false;
    if (!isRecord(raw.arg) || !Array.isArray(raw.data)) return false;

    const channel = typeof raw.arg.channel === 'string' ? raw.arg.channel : '';
    const instId = typeof raw.arg.instId === 'string' ? raw.arg.instId.trim().toUpperCase() : '';
    const resolved = cexWickBitgetSymbolOf(instId);
    if (!resolved) return false;
    const symbol = resolved.symbol;
    if (sourceMeta !== null && !sourceMeta.chunkSet.has(symbol)) return false;

    const receivedAt = this.now();
    const monoAt = this.monoNow();

    if (channel === 'books1') {
      let emitted = false;
      for (const item of raw.data) {
        if (!isRecord(item)) continue;
        const bids = Array.isArray(item.bids) ? item.bids : [];
        const asks = Array.isArray(item.asks) ? item.asks : [];
        if (!bids.length || !asks.length || !Array.isArray(bids[0]) || !Array.isArray(asks[0])) continue;
        let bid: string;
        let ask: string;
        let bidQty: string | null = null;
        let askQty: string | null = null;
        try {
          bid = parseDecimalFlexible(bids[0][0], '买一价', 'positive');
          ask = parseDecimalFlexible(asks[0][0], '卖一价', 'positive');
          if (bids[0][1] !== undefined) bidQty = parseDecimalFlexible(bids[0][1], '买一量', 'positive');
          if (asks[0][1] !== undefined) askQty = parseDecimalFlexible(asks[0][1], '卖一量', 'positive');
        } catch {
          continue;
        }
        if (cmp(bid, ask) > 0) continue;
        const tsNum = Number(item.ts ?? 0);
        const eventTime = Number.isFinite(tsNum) && tsNum > 0 ? Math.trunc(tsNum) : receivedAt;
        const seqNum = typeof item.seq === 'number' && Number.isSafeInteger(item.seq) ? item.seq : null;
        const prev = this.books.get(symbol);
        if (prev) {
          if (eventTime < prev.eventTime) continue;
          if (eventTime === prev.eventTime && seqNum !== null && prev.updateId !== null && seqNum <= prev.updateId) continue;
        }
        const tick: VenueBookTick = {
          venue: 'bitget',
          symbol,
          bid,
          ask,
          bidQty,
          askQty,
          mid: midDecimal(bid, ask),
          eventTime,
          updateId: seqNum,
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
        emitted = true;
        try { this.onBookTick?.(tick); } catch { /* isolate consumer errors */ }
      }
      return emitted;
    }

    if (channel === 'trade') {
      // Bitget sends historical `action: 'snapshot'` right on subscribe; seed dedup high-water mark without emitting
      // historical trades as live fills.
      const isSnapshot = raw.action === 'snapshot';
      let emitted = false;
      for (const item of raw.data) {
        if (!isRecord(item)) continue;
        let price: string;
        let qty: string;
        try {
          price = parseDecimalFlexible(item.price, '成交价', 'positive');
          qty = parseDecimalFlexible(item.size ?? item.sz, '成交量', 'positive');
        } catch {
          continue;
        }
        const sideRaw = typeof item.side === 'string' ? item.side.toLowerCase() : '';
        const isBuyerMaker = sideRaw === 'buy' ? false : sideRaw === 'sell' ? true : null;
        const tsNum = Number(item.ts ?? 0);
        const tradeTime = Number.isFinite(tsNum) && tsNum > 0 ? Math.trunc(tsNum) : receivedAt;
        const rawTradeId = item.tradeId != null ? String(item.tradeId).trim() : '';
        const tradeId = rawTradeId || null;
        const idBig = tradeId && /^\d{1,30}$/.test(tradeId) ? BigInt(tradeId) : null;
        const tradeSeq = idBig !== null && idBig <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(idBig) : null;

        const prev = this.lastTrades.get(symbol);
        if (prev) {
          if (idBig !== null && prev.idBig !== null) {
            if (idBig <= prev.idBig) continue;
          } else if (tradeId !== null && prev.idStr === tradeId) {
            continue;
          } else if (tradeTime < prev.time) {
            continue;
          }
        }
        this.lastTrades.set(symbol, {
          idBig: idBig !== null && (prev?.idBig == null || idBig > prev.idBig) ? idBig : prev?.idBig ?? null,
          idStr: tradeId ?? prev?.idStr ?? null,
          time: Math.max(tradeTime, prev?.time ?? 0),
        });
        this.lastMessageAt = receivedAt;
        this.lastMessageMono = monoAt;
        if (sourceMeta) {
          sourceMeta.lastMarketMono = monoAt;
          sourceMeta.hasMarketMsg = true;
        }
        if (isSnapshot) continue;
        const trade: VenueTrade = {
          venue: 'bitget',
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
      venue: 'bitget',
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
      this.recordOutage(error instanceof Error ? error.message : 'Bitget WS 创建失败');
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
        sendArgsBatched(ws, 'subscribe', buildSubscribeArgs(meta.chunk));
      } catch {
        meta.triggerRetry('Bitget WS 订阅发送失败');
      }
    });

    ws.addEventListener('message', (event: unknown) => {
      if (closed || gen !== this.generation) return;
      const text = decodeWsText((event as { data?: unknown })?.data);
      if (text === null) return;
      meta.lastRecvMono = this.monoNow();
      if (text === 'pong') return;
      let parsed: unknown;
      try { parsed = JSON.parse(text); } catch { return; }
      if (isRecord(parsed) && parsed.event === 'error') {
        const detail = scrubVenueText(parsed.msg ?? parsed.code ?? 'protocol_error', 80);
        meta.triggerRetry(`Bitget WS 协议错误：${detail}`);
        return;
      }
      this.ingestMessage(parsed, meta);
    });

    ws.addEventListener('error', () => {
      if (closed || gen !== this.generation) return;
      this.recordOutage('Bitget WS 连接错误');
    });

    ws.addEventListener('close', () => {
      signal.removeEventListener('abort', onAbort);
      const wasActive = !closed && this.active && gen === this.generation && !signal.aborted;
      const retryChunk = this.sockets.get(ws)?.chunk ?? chunk;
      const nextAttempt = nextAttemptAfterClose(meta);
      cleanup();
      if (wasActive) {
        this.recordOutage('Bitget WS 断开');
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
        meta.triggerRetry(`Bitget WS 业务行情静默超过 ${Math.round(silentMs)} ms`);
        continue;
      }
      if (meta.openedAtMono !== null && mNow - meta.openedAtMono >= PERIODIC_RECONNECT_MS) {
        this.log?.('Bitget 公开行情流达到 23h50m 例行重连');
        this.reconnectAll();
        return;
      }
      if (meta.openedAtMono !== null && typeof sock.send === 'function' && sock.readyState === 1) {
        const lastPing = meta.lastKeepaliveSentMono ?? meta.openedAtMono;
        if (mNow - lastPing >= KEEPALIVE_MS) {
          meta.lastKeepaliveSentMono = mNow;
          try {
            sock.send('ping');
          } catch {
            meta.triggerRetry('Bitget WS 保活发送失败');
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
