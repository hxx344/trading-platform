// Main-thread memory buffer, throttling, spike detector, and async sink manager for aster-wick shadow recording.
// Every public ingestion method is strictly non-throwing and performs zero disk I/O so shadow matching is never blocked.
import { Worker } from 'node:worker_threads';
import type { AsterAggTrade, AsterBookTick } from './aster-feed.ts';
import type { MomentumMetrics } from './binance-feed.ts';
import {
  WICK_RECORDING_DAY_MS,
  WICK_RECORDING_DB_NAME,
  WICK_RECORDING_RETENTION_DEFAULT_DAYS,
  createWickRecordingWriter,
  openWickRecordingStore,
  type RecordingBookBatchItem,
  type RecordingEventBatchItem,
  type RecordingScanBatchItem,
  type RecordingSessionOp,
  type RecordingTradeBatchItem,
  type RecordingVenueCode,
  type WickRecordingAck,
  type WickRecordingBatch,
  type WickRecordingStorageStatus,
  type WickRecordingWriterOptions,
} from './recording-store.ts';
import type {
  WickRecordingWorkerData,
  WickRecordingWorkerReply,
  WickRecordingWorkerRequest,
} from './recording-worker.ts';
import {
  sanitizeErrorText,
  type LiveBookTick,
  type UniverseSnapshot,
  type WickConfig,
  type WickRecordingEventInput,
  type WickRecordingStatus,
} from './types.ts';

export const WICK_REC_KEYFRAME_MS = 60_000;
/** Book ticks wait this long before sampling, which is also the full-resolution lead-in kept ahead of a burst trigger. */
export const WICK_REC_FINALIZE_LAG_MS = 2_000;
export const WICK_REC_BURST_POST_MS = 3_000;
export const WICK_REC_BURST_MERGE_MS = 3_000;
/**
 * Full-resolution rows are metered so a market that keeps tripping the spike detector cannot undo the storage saving:
 * the allowance covers a market-wide wick in one go and refills slowly; without allowance a burst degrades to sampling.
 */
export const WICK_REC_BURST_BUDGET_ROWS = 10_000;
export const WICK_REC_BURST_REFILL_PER_SEC = 10;
export const WICK_REC_SPIKE_THRESHOLD_BPS = 40;
export const WICK_REC_SPIKE_WINDOW_MS = 5_000;
export const WICK_REC_NOISY_EVENT_THROTTLE_MS = 10_000;
export const WICK_REC_RESPAWN_MS = 30_000;
export const WICK_REC_CLOSE_MS = 1_500;
export const WICK_REC_MAX_PENDING_BOOKS = 100_000;
export const WICK_REC_MAX_PENDING_TRADES = 50_000;
export const WICK_REC_MAX_PENDING_EVENTS = 10_000;
export const WICK_REC_MAX_PENDING_SCANS = 64;

export interface WickRecordingSinkHandlers {
  ack(ack: WickRecordingAck): void;
  storage(status: WickRecordingStorageStatus): void;
  lost(reason: string): void;
  log(line: string): void;
}

export interface WickRecordingSink {
  post(batch: WickRecordingBatch): boolean;
  setRetentionMs(ms: number): void;
  close(graceMs?: number): Promise<void>;
}

export type WickRecordingSinkFactory = (handlers: WickRecordingSinkHandlers) => WickRecordingSink;

export interface WickRecordingStateMeta {
  cooling?: boolean;
  basisPaused?: boolean;
  fundingPaused?: boolean;
  hasPosition?: boolean;
}

interface LastBookRecord {
  bid: string;
  ask: string;
  bidQty: string | null;
  askQty: string | null;
  at: number;
  srcMs: number | null;
}

interface ActiveSpikeWindow {
  symbol: string;
  direction: 'up' | 'down';
  firstAt: number;
  peakAt: number;
  peakBps: number;
  peakPrice: string;
  anchorPrice: string;
  basisBps: number;
  triggerCount: number;
  tradeCount: number;
  tradeNotionalUsd: number;
  stateMeta: WickRecordingStateMeta;
}

const BURST_EVENT_KINDS: ReadonlySet<string> = new Set([
  'momentum_cancel',
  'shadow_fill',
  'shadow_hedge',
  'shadow_unwind_trigger',
  'shadow_close',
]);

/** Synchronous in-process sink (ideal for deterministic unit tests and local dev previews). */
export function createDirectRecordingSink(
  dbFile: string,
  options: WickRecordingWriterOptions = {},
): WickRecordingSinkFactory {
  return handlers => {
    const store = openWickRecordingStore(dbFile);
    const writer = createWickRecordingWriter(store, { ...options, log: handlers.log });
    let closed = false;
    handlers.storage(writer.maintain());
    return {
      post(batch) {
        if (closed) return false;
        handlers.ack(writer.writeBatch(batch));
        return true;
      },
      setRetentionMs(ms) {
        if (closed) return;
        if (writer.setRetentionMs(ms)) handlers.storage(writer.maintain());
      },
      async close() {
        if (closed) return;
        closed = true;
        store.close();
      },
    };
  };
}

/** Dedicated Worker thread sink with 30s crash respawn backoff and zero credential env inheritance (L207/L211). */
export function createWorkerRecordingSink(
  dbFile: string,
  options: {
    retentionMs?: number;
    maxBytes?: number;
    minFreeBytes?: number;
    now?: () => number;
    spawnWorker?: (data: WickRecordingWorkerData) => Worker;
  } = {},
): WickRecordingSinkFactory {
  const now = options.now ?? Date.now;
  const spawnWorker = options.spawnWorker ?? ((data: WickRecordingWorkerData) =>
    new Worker(new URL('./recording-worker.ts', import.meta.url), {
      workerData: data,
      env: {},
      execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: 192 },
    }));

  return handlers => {
    let worker: Worker | null = null;
    let retentionMs = options.retentionMs;
    let retryAt = -Infinity;
    let closed = false;
    let closing: Promise<void> | null = null;

    const ensureWorker = (): Worker | null => {
      if (closed) return null;
      if (worker) return worker;
      if (now() < retryAt) return null;
      try {
        const w = spawnWorker({
          dbFile,
          ...(retentionMs !== undefined ? { retentionMs } : {}),
          ...(options.maxBytes !== undefined ? { maxBytes: options.maxBytes } : {}),
          ...(options.minFreeBytes !== undefined ? { minFreeBytes: options.minFreeBytes } : {}),
        });
        worker = w;
        w.on('message', (msg: WickRecordingWorkerReply) => {
          if (worker !== w) return;
          try {
            if (msg.type === 'ack') handlers.ack(msg.ack);
            else if (msg.type === 'storage') handlers.storage(msg.status);
            else if (msg.type === 'log') handlers.log(msg.line);
          } catch { /* ignore */ }
        });
        w.on('error', err => {
          if (worker === w) {
            worker = null;
            retryAt = now() + WICK_REC_RESPAWN_MS;
          }
          handlers.lost(`录制线程异常：${sanitizeErrorText(err, 140)}`);
        });
        w.on('exit', code => {
          if (worker === w) {
            worker = null;
            if (!closed) {
              retryAt = now() + WICK_REC_RESPAWN_MS;
              handlers.lost(`录制线程意外退出（code=${code}）`);
            }
          }
        });
        return w;
      } catch (err) {
        retryAt = now() + WICK_REC_RESPAWN_MS;
        handlers.lost(`启动录制线程失败：${sanitizeErrorText(err, 140)}`);
        return null;
      }
    };

    return {
      post(batch) {
        const w = ensureWorker();
        if (!w) return false;
        try {
          w.postMessage({ type: 'batch', batch } satisfies WickRecordingWorkerRequest);
          return true;
        } catch (err) {
          handlers.lost(`投递录制批次失败：${sanitizeErrorText(err, 140)}`);
          return false;
        }
      },
      setRetentionMs(ms) {
        retentionMs = ms;
        if (worker && !closed) {
          try {
            worker.postMessage({ type: 'retention', ms } satisfies WickRecordingWorkerRequest);
          } catch { /* ignore */ }
        }
      },
      close(graceMs = WICK_REC_CLOSE_MS) {
        if (closing) return closing;
        closed = true;
        const w = worker;
        if (!w) {
          closing = Promise.resolve();
          return closing;
        }
        closing = new Promise<void>(resolve => {
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (worker === w) worker = null;
            resolve();
          };
          const timer = setTimeout(() => {
            void w.terminate().then(finish, finish);
          }, Math.max(50, graceMs));
          timer.unref?.();
          w.once('exit', finish);
          try {
            w.postMessage({ type: 'close' } satisfies WickRecordingWorkerRequest);
          } catch {
            void w.terminate().then(finish, finish);
          }
        });
        return closing;
      },
    };
  };
}

export interface WickShadowRecorderOptions {
  dbFile: string;
  sinkFactory?: (retentionMs: number) => WickRecordingSinkFactory;
  now?: () => number;
  log?: (line: string) => void;
}

export class WickShadowRecorder {
  private readonly dbFile: string;
  private readonly sinkFactoryBuilder: (retentionMs: number) => WickRecordingSinkFactory;
  private readonly now: () => number;
  private readonly log: (line: string) => void;

  private enabled = true;
  private active = false;
  private sessionId: string | null = null;
  private retentionDays = WICK_RECORDING_RETENTION_DEFAULT_DAYS;

  private sink: WickRecordingSink | null = null;
  private nextBatchId = 1;
  private inFlight: {
    batchId: number;
    bookLegs: Set<string>;
    tradeSyms: Set<string>;
    count: number;
    resolve?: () => void;
  } | null = null;

  private pendingSessions: RecordingSessionOp[] = [];
  private pendingBooks: RecordingBookBatchItem[] = [];
  private pendingTrades: RecordingTradeBatchItem[] = [];
  private pendingScans: RecordingScanBatchItem[] = [];
  private pendingEvents: RecordingEventBatchItem[] = [];

  private readonly lastBook = new Map<string, LastBookRecord>();
  // Price changes per leg not yet sampled into the pending batch, oldest first.
  private readonly bookQueues = new Map<string, LastBookRecord[]>();
  private queuedBooks = 0;
  private readonly bursts = new Map<string, { from: number; until: number }>();
  private burstBudget = WICK_REC_BURST_BUDGET_ROWS;
  private burstRefillAt: number | null = null;
  private readonly bookGapNeeded = new Set<string>();
  private readonly tradeGapNeeded = new Set<string>();
  private readonly spikeWindows = new Map<string, ActiveSpikeWindow>();
  private readonly lastNoisyEventAt = new Map<string, number>();

  private written = { books: 0, trades: 0, events: 0, scans: 0 };
  private dropped = 0;
  private bytes: number | null = null;
  private freeBytes: number | null = null;
  private full = false;
  private lastWriteAt: number | null = null;
  private checkedAt: number | null = null;
  private error: string | null = null;
  private lastErrorLogAt = -Infinity;
  private transitionQueue: Promise<void> = Promise.resolve();
  private transitionEpoch = 0;

  constructor(options: WickShadowRecorderOptions) {
    this.dbFile = options.dbFile;
    this.now = options.now ?? Date.now;
    this.log = options.log ?? (() => undefined);
    this.sinkFactoryBuilder = options.sinkFactory ?? (retentionMs => createWorkerRecordingSink(this.dbFile, { retentionMs, now: this.now }));
  }

  isActive(): boolean {
    return this.active;
  }

  syncConfigMeta(config: Pick<WickConfig, 'shadowRecordingEnabled' | 'shadowRecordingRetentionDays'>): void {
    this.enabled = config.shadowRecordingEnabled;
    this.retentionDays = config.shadowRecordingRetentionDays;
  }

  /** Start a shadow recording session (serialized with prior stop/close transitions). */
  startSession(input: {
    sessionId: string;
    reason: string;
    configRevision: number;
    config: WickConfig;
    at?: number;
  }): Promise<void> {
    this.enabled = input.config.shadowRecordingEnabled;
    this.retentionDays = input.config.shadowRecordingRetentionDays;
    if (!input.config.shadowRecordingEnabled) {
      return this.endSession('recording_disabled', input.at);
    }
    const at = input.at ?? this.now();
    const epoch = ++this.transitionEpoch;
    this.transitionQueue = this.transitionQueue.then(async () => {
      if (epoch !== this.transitionEpoch) return;
      if (this.active && this.sessionId === input.sessionId && this.sink) {
        this.sink.setRetentionMs(input.config.shadowRecordingRetentionDays * WICK_RECORDING_DAY_MS);
        return;
      }
      if (this.sink) {
        await this.stopSinkInternal('session_replaced', at);
        if (epoch !== this.transitionEpoch) return;
      }
      try {
        this.openSink(input.config.shadowRecordingRetentionDays * WICK_RECORDING_DAY_MS);
      } catch (err) {
        this.active = false;
        this.sink = null;
        this.sessionId = null;
        this.error = sanitizeErrorText(err, 160);
        this.throttledErrorLog(`初始化录制通道失败：${this.error}`);
        return;
      }
      this.active = true;
      this.sessionId = input.sessionId;
      this.error = null;
      this.written = { books: 0, trades: 0, events: 0, scans: 0 };
      this.dropped = 0;
      this.lastBook.clear();
      this.bookQueues.clear();
      this.queuedBooks = 0;
      this.bursts.clear();
      this.burstBudget = WICK_REC_BURST_BUDGET_ROWS;
      this.burstRefillAt = null;
      this.bookGapNeeded.clear();
      this.tradeGapNeeded.clear();
      this.spikeWindows.clear();
      this.lastNoisyEventAt.clear();
      this.seenTradeSymbols.clear();
      this.pendingSessions.push({
        op: 'start',
        sessionId: input.sessionId,
        at,
        reason: input.reason,
        configRevision: input.configRevision,
        configJson: JSON.stringify(input.config),
      });
    }, () => undefined);
    return this.transitionQueue;
  }

  /** Apply live config edits during an active shadow session (enable/disable or retention change). */
  updateConfig(input: {
    sessionId: string;
    configRevision: number;
    config: WickConfig;
    shadowRunning: boolean;
    at?: number;
  }): Promise<void> {
    this.enabled = input.config.shadowRecordingEnabled;
    this.retentionDays = input.config.shadowRecordingRetentionDays;
    const at = input.at ?? this.now();
    if (!input.shadowRunning || !input.config.shadowRecordingEnabled) {
      return this.endSession(input.config.shadowRecordingEnabled ? 'shadow_inactive' : 'recording_disabled', at);
    }
    if (!this.active || !this.sink) {
      return this.startSession({
        sessionId: input.sessionId,
        reason: 'config_enabled',
        configRevision: input.configRevision,
        config: input.config,
        at,
      });
    }
    const epoch = ++this.transitionEpoch;
    this.transitionQueue = this.transitionQueue.then(() => {
      if (epoch !== this.transitionEpoch || !this.active || !this.sink) return;
      this.sink.setRetentionMs(input.config.shadowRecordingRetentionDays * WICK_RECORDING_DAY_MS);
      this.pendingSessions.push({
        op: 'config',
        sessionId: this.sessionId ?? input.sessionId,
        at,
        reason: 'config_updated',
        configRevision: input.configRevision,
        configJson: JSON.stringify(input.config),
      });
    }, () => undefined);
    return this.transitionQueue;
  }

  /** Stop accepting new data, flush final batch, close session row, and close sink within graceMs. */
  endSession(reason: string, at?: number, graceMs = WICK_REC_CLOSE_MS): Promise<void> {
    const endAt = at ?? this.now();
    // Synchronously fence ingestion & invalidate any older queued startSession
    const epoch = ++this.transitionEpoch;
    this.active = false;
    this.transitionQueue = this.transitionQueue.then(async () => {
      if (epoch !== this.transitionEpoch) return;
      if (!this.sink && !this.sessionId && !this.hasPending()) return;
      await this.stopSinkInternal(reason, endAt, graceMs);
    }, () => undefined);
    return this.transitionQueue;
  }

  recordBinanceBook(tick: LiveBookTick, _momentum?: MomentumMetrics): void {
    if (!this.active) return;
    try {
      this.ingestBook(0, tick.symbol, tick.receivedAt || this.now(), tick.eventTime || null, tick.bid, tick.ask, tick.bidQty, tick.askQty);
    } catch { /* never throw into feed */ }
  }

  recordAsterBook(
    tick: AsterBookTick,
    binanceBook: LiveBookTick | null,
    emaBasisBps: number,
    stateMeta: WickRecordingStateMeta | (() => WickRecordingStateMeta) = {},
  ): void {
    if (!this.active) return;
    try {
      const at = tick.receivedAt || this.now();
      this.ingestBook(1, tick.symbol, at, tick.eventTime || null, tick.bid, tick.ask, tick.bidQty ?? null, tick.askQty ?? null);
      if (binanceBook) {
        this.detectSpikeFromBook(tick, binanceBook, emaBasisBps, stateMeta, at);
      }
    } catch { /* never throw into feed */ }
  }

  recordAsterTrade(
    trade: AsterAggTrade,
    binanceBook: LiveBookTick | null,
    emaBasisBps: number,
    stateMeta: WickRecordingStateMeta | (() => WickRecordingStateMeta) = {},
  ): void {
    if (!this.active) return;
    try {
      const at = trade.receivedAt || this.now();
      if (this.pendingTrades.length >= WICK_REC_MAX_PENDING_TRADES) {
        this.dropped++;
        this.tradeGapNeeded.add(trade.symbol);
      } else {
        const gapBefore = this.tradeGapNeeded.delete(trade.symbol) || !this.seenTradeSymbol(trade.symbol);
        this.seenTradeSymbols.add(trade.symbol);
        this.pendingTrades.push({
          symbol: trade.symbol,
          recvMs: at,
          tradeMs: trade.tradeTime || null,
          aggTradeId: trade.aggTradeId,
          price: trade.price,
          qty: trade.qty,
          isBuyerMaker: trade.isBuyerMaker,
          ...(gapBefore ? { gapBefore: true } : {}),
        });
      }
      if (binanceBook) {
        this.detectSpikeFromTrade(trade, binanceBook, emaBasisBps, stateMeta, at);
      }
    } catch { /* never throw into feed */ }
  }

  recordUniverseScan(snapshot: UniverseSnapshot): void {
    if (!this.active || !this.sessionId) return;
    try {
      if (this.pendingScans.length >= WICK_REC_MAX_PENDING_SCANS) {
        this.dropped++;
        return;
      }
      this.pendingScans.push({ sessionId: this.sessionId, snapshot });
    } catch { /* never throw */ }
  }

  recordEvent(input: WickRecordingEventInput): void {
    if (!this.active || !this.sessionId) return;
    try {
      const at = input.at ?? this.now();
      if (input.kind === 'quote_gtx_reject' || input.kind === 'quote_budget_skip') {
        const key = `${input.kind}:${input.symbol}:${input.side ?? ''}:${input.tier ?? ''}`;
        const prev = this.lastNoisyEventAt.get(key);
        if (prev !== undefined && at >= prev && at - prev < WICK_REC_NOISY_EVENT_THROTTLE_MS) return;
        this.lastNoisyEventAt.set(key, at);
      }
      if (input.symbol !== 'ALL' && BURST_EVENT_KINDS.has(input.kind)) this.noteBurst(input.symbol, at);
      this.pushEvent({
        at,
        sessionId: this.sessionId,
        symbol: input.symbol,
        kind: input.kind,
        side: input.side ?? null,
        tier: input.tier ?? null,
        refId: input.refId ?? null,
        price: input.price ?? null,
        qty: input.qty ?? null,
        anchorPrice: input.anchorPrice ?? null,
        targetBps: input.targetBps ?? null,
        basisBps: input.basisBps ?? null,
        spreadBps: input.spreadBps ?? null,
        mom1sBps: input.mom1sBps ?? null,
        mom5sBps: input.mom5sBps ?? null,
        btc60sBps: input.btc60sBps ?? null,
        detailJson: input.detail ? JSON.stringify(input.detail) : null,
      });
    } catch { /* never throw */ }
  }

  /** Remove unsubscribed symbols from keyframe cache so stale books are never emitted after rotation. */
  syncSymbols(activeSymbols: Iterable<string>): void {
    try {
      const keep = new Set<string>();
      for (const s of activeSymbols) keep.add(s);
      for (const legKey of [...this.bookQueues.keys()]) {
        const sep = legKey.indexOf(':');
        if (keep.has(sep >= 0 ? legKey.slice(sep + 1) : legKey)) continue;
        // Ticks received before the rotation are settled first, like an outage, so a wick just before it is kept.
        this.finalizeBooks(this.now(), true, legKey);
        this.bookQueues.delete(legKey);
      }
      for (const legKey of [...this.lastBook.keys()]) {
        const sep = legKey.indexOf(':');
        const symbol = sep >= 0 ? legKey.slice(sep + 1) : legKey;
        if (!keep.has(symbol)) {
          this.lastBook.delete(legKey);
          this.bookGapNeeded.add(legKey);
        }
      }
      for (const symbol of [...this.bursts.keys()]) {
        if (!keep.has(symbol)) this.bursts.delete(symbol);
      }
      for (const sym of [...this.seenTradeSymbols]) {
        if (!keep.has(sym)) {
          this.seenTradeSymbols.delete(sym);
          this.tradeGapNeeded.add(sym);
        }
      }
      for (const k of [...this.lastNoisyEventAt.keys()]) {
        const parts = k.split(':');
        const symbol = parts[1] ?? k;
        if (!keep.has(symbol)) this.lastNoisyEventAt.delete(k);
      }
    } catch { /* never throw */ }
  }

  markOutage(venue: 'binance' | 'aster' | 'all', reason: string, at: number = this.now()): void {
    if (!this.active) return;
    try {
      for (const legKey of new Set([...this.lastBook.keys(), ...this.bookQueues.keys()])) {
        if (venue === 'all' || (venue === 'binance' && legKey.startsWith('0:')) || (venue === 'aster' && legKey.startsWith('1:'))) {
          // Ticks received before the outage are settled first so the gap marker lands after them.
          this.finalizeBooks(at, true, legKey);
          this.bookGapNeeded.add(legKey);
        }
      }
      if (venue === 'all' || venue === 'aster') {
        for (const sym of this.seenTradeSymbols) this.tradeGapNeeded.add(sym);
      }
      this.recordEvent({
        at,
        symbol: 'ALL',
        kind: 'ws_outage',
        detail: { venue, reason: sanitizeErrorText(reason, 120) },
      });
    } catch { /* never throw */ }
  }

  /** Called on 1Hz engine cadence: closes aged spike windows, samples queued books, emits 60s keyframes, and posts next batch. */
  flush(at: number = this.now()): void {
    if (!this.active || !this.sink) return;
    try {
      this.flushSpikeWindows(at, false);
      this.finalizeBooks(at, false);
      this.emitKeyframes(at);
      this.postPendingBatch();
    } catch { /* never throw */ }
  }

  status(): WickRecordingStatus {
    return {
      enabled: this.enabled,
      active: this.active,
      sessionId: this.sessionId,
      retentionDays: this.retentionDays,
      written: { ...this.written },
      dropped: this.dropped,
      // Queued book ticks are not counted: most are dropped by sampling, so they are not rows waiting to be written.
      pending: this.pendingCount() + (this.inFlight?.count ?? 0),
      bytes: this.bytes,
      freeBytes: this.freeBytes,
      full: this.full,
      lastWriteAt: this.lastWriteAt,
      checkedAt: this.checkedAt,
      error: this.error,
      dbFile: WICK_RECORDING_DB_NAME,
    };
  }

  // ---- Internals -------------------------------------------------------------------------------------

  private readonly seenTradeSymbols = new Set<string>();

  private seenTradeSymbol(symbol: string): boolean {
    return this.seenTradeSymbols.has(symbol);
  }

  private pendingCount(): number {
    return this.pendingBooks.length + this.pendingTrades.length + this.pendingEvents.length + this.pendingScans.length;
  }

  private openSink(retentionMs: number): void {
    const factory = this.sinkFactoryBuilder(retentionMs);
    this.sink = factory({
      ack: ack => this.handleAck(ack),
      storage: st => this.handleStorage(st),
      lost: reason => this.handleLost(reason),
      log: line => this.log(line),
    });
  }

  private async stopSinkInternal(reason: string, at: number, graceMs = WICK_REC_CLOSE_MS): Promise<void> {
    const sid = this.sessionId;
    this.active = false;
    this.flushSpikeWindows(at, true);
    this.finalizeBooks(at, true);
    if (sid) {
      this.pendingSessions.push({ op: 'end', sessionId: sid, at, reason });
    }
    const currentSink = this.sink;
    if (currentSink) {
      // Wait briefly if a batch is already in flight, then post final batch and wait for ack (bounded by graceMs)
      const deadline = Date.now() + Math.max(100, graceMs);
      if (this.inFlight) {
        await this.waitInFlight(Math.max(50, Math.min(500, deadline - Date.now())));
      }
      // If prior inFlight timed out, clear slot so the final session-end batch can still be posted before close()
      if (this.inFlight) {
        this.inFlight = null;
      }
      if (this.hasPending()) {
        this.postPendingBatch();
        if (this.inFlight) {
          await this.waitInFlight(Math.max(50, deadline - Date.now()));
        }
      }
      await currentSink.close(Math.max(100, deadline - Date.now())).catch(() => undefined);
    }
    this.sink = null;
    this.inFlight = null;
    this.sessionId = null;
    this.pendingSessions = [];
    this.pendingBooks = [];
    this.pendingTrades = [];
    this.pendingScans = [];
    this.pendingEvents = [];
    this.lastBook.clear();
    this.bookQueues.clear();
    this.queuedBooks = 0;
    this.bursts.clear();
    this.bookGapNeeded.clear();
    this.tradeGapNeeded.clear();
    this.spikeWindows.clear();
    this.lastNoisyEventAt.clear();
    this.seenTradeSymbols.clear();
  }

  private waitInFlight(ms: number): Promise<void> {
    if (!this.inFlight || ms <= 0) return Promise.resolve();
    const flight = this.inFlight;
    return new Promise<void>(resolve => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const prev = flight.resolve;
      flight.resolve = () => { prev?.(); done(); };
      const timer = setTimeout(done, ms);
      timer.unref?.();
    });
  }

  private hasPending(): boolean {
    return this.pendingSessions.length > 0
      || this.pendingBooks.length > 0
      || this.pendingTrades.length > 0
      || this.pendingScans.length > 0
      || this.pendingEvents.length > 0;
  }

  private ingestBook(
    venue: RecordingVenueCode,
    symbol: string,
    recvMs: number,
    srcMs: number | null,
    bid: string,
    ask: string,
    bidQty: string | null,
    askQty: string | null,
  ): void {
    const legKey = `${venue}:${symbol}`;
    let queue = this.bookQueues.get(legKey);
    const tail = queue && queue.length > 0 ? queue[queue.length - 1] : undefined;
    const ref = tail ?? this.lastBook.get(legKey);
    if (ref && ref.bid === bid && ref.ask === ask && (tail !== undefined || !this.bookGapNeeded.has(legKey))) {
      // Same touch: only the resting size moved. A queued row keeps the newest size seen at its price.
      if (tail) {
        tail.bidQty = bidQty;
        tail.askQty = askQty;
      }
      return;
    }
    if (this.queuedBooks >= WICK_REC_MAX_PENDING_BOOKS) {
      // Settle what this leg already queued so the gap marker lands after those ticks, where the loss actually is.
      this.finalizeBooks(recvMs, true, legKey);
      this.dropped++;
      this.bookGapNeeded.add(legKey);
      return;
    }
    if (!queue) {
      queue = [];
      this.bookQueues.set(legKey, queue);
    }
    queue.push({ bid, ask, bidQty, askQty, at: recvMs, srcMs });
    this.queuedBooks++;
  }

  /** Full-resolution capture for a symbol from WICK_REC_FINALIZE_LAG_MS before `at` to WICK_REC_BURST_POST_MS after. */
  private noteBurst(symbol: string, at: number): void {
    const from = at - WICK_REC_FINALIZE_LAG_MS;
    const until = at + WICK_REC_BURST_POST_MS;
    const cur = this.bursts.get(symbol);
    // An older window whose ticks may still be queued is extended instead of replaced so none of them lose coverage.
    if (cur && from <= cur.until + WICK_REC_BURST_MERGE_MS) {
      if (until > cur.until) cur.until = until;
      if (from < cur.from) cur.from = from;
    } else {
      this.bursts.set(symbol, { from, until });
    }
  }

  /**
   * Move queued price changes older than the finalize lag into the pending batch: every one inside a burst window
   * with its sizes, otherwise only the newest per leg (one price-only sample per flush).
   * `force` drains everything regardless of age.
   */
  private finalizeBooks(at: number, force: boolean, onlyLeg?: string): void {
    const cutoff = force ? Infinity : at - WICK_REC_FINALIZE_LAG_MS;
    if (this.burstRefillAt !== null && at > this.burstRefillAt) {
      this.burstBudget = Math.min(
        WICK_REC_BURST_BUDGET_ROWS,
        this.burstBudget + ((at - this.burstRefillAt) / 1_000) * WICK_REC_BURST_REFILL_PER_SEC,
      );
    }
    if (this.burstRefillAt === null || at > this.burstRefillAt) this.burstRefillAt = at;
    for (const [legKey, queue] of onlyLeg === undefined ? this.bookQueues : [[onlyLeg, this.bookQueues.get(onlyLeg) ?? []] as const]) {
      let n = 0;
      while (n < queue.length && queue[n]!.at <= cutoff) n++;
      if (n === 0) continue;
      const slice = queue.splice(0, n);
      this.queuedBooks -= n;
      const sep = legKey.indexOf(':');
      const venue = Number(legKey.slice(0, sep)) as RecordingVenueCode;
      const symbol = legKey.slice(sep + 1);
      const burst = this.bursts.get(symbol);
      let prev = this.lastBook.get(legKey);
      for (let i = 0; i < n; i++) {
        const tick = slice[i]!;
        const inBurst = burst !== undefined && tick.at >= burst.from && tick.at <= burst.until && this.burstBudget >= 1;
        if (inBurst) {
          this.burstBudget--;
        } else {
          if (i < n - 1) continue;
          const changed = !prev || prev.bid !== tick.bid || prev.ask !== tick.ask;
          if (!changed && !this.bookGapNeeded.has(legKey) && tick.at - prev!.at < WICK_REC_KEYFRAME_MS) continue;
        }
        if (this.pendingBooks.length >= WICK_REC_MAX_PENDING_BOOKS) {
          this.dropped++;
          this.bookGapNeeded.add(legKey);
          continue;
        }
        // First row after session start / restart / gap requests L214 gap insertion if prior rows exist in SQLite
        const gapBefore = this.bookGapNeeded.delete(legKey) || prev === undefined;
        prev = tick;
        this.lastBook.set(legKey, tick);
        this.pendingBooks.push({
          venue,
          symbol,
          recvMs: tick.at,
          srcMs: tick.srcMs,
          bid: tick.bid,
          ask: tick.ask,
          bidQty: inBurst ? tick.bidQty : null,
          askQty: inBurst ? tick.askQty : null,
          ...(gapBefore ? { gapBefore: true } : {}),
        });
      }
    }
    if (!force) {
      for (const [symbol, burst] of this.bursts) {
        if (burst.until + WICK_REC_BURST_MERGE_MS < cutoff) this.bursts.delete(symbol);
      }
    }
  }

  private emitKeyframes(at: number): void {
    for (const [legKey, prev] of this.lastBook) {
      // L100/L214: never synthesize stale keyframes while leg is awaiting a real recovery tick after outage/gap
      if (this.bookGapNeeded.has(legKey)) continue;
      // Queued ticks are older than `at`; a keyframe stamped `at` must not land ahead of them.
      if ((this.bookQueues.get(legKey)?.length ?? 0) > 0) continue;
      if (at - prev.at < WICK_REC_KEYFRAME_MS) continue;
      if (this.pendingBooks.length >= WICK_REC_MAX_PENDING_BOOKS) {
        this.dropped++;
        this.bookGapNeeded.add(legKey);
        continue;
      }
      const sep = legKey.indexOf(':');
      const venue = Number(legKey.slice(0, sep)) as RecordingVenueCode;
      const symbol = legKey.slice(sep + 1);
      this.lastBook.set(legKey, { ...prev, at });
      this.pendingBooks.push({
        venue,
        symbol,
        recvMs: at,
        srcMs: prev.srcMs,
        bid: prev.bid,
        ask: prev.ask,
        bidQty: null,
        askQty: null,
      });
    }
  }

  private anchorString(binanceMid: string, emaBasisBps: number): string {
    const midNum = Number(binanceMid);
    if (!Number.isFinite(midNum) || midNum <= 0) return binanceMid;
    const anchor = midNum * (1 + emaBasisBps / 10_000);
    return Number.isFinite(anchor) && anchor > 0 ? anchor.toFixed(10).replace(/\.?0+$/, '') : binanceMid;
  }

  private anchorNumOf(binanceMid: string, emaBasisBps: number): number {
    const midNum = Number(binanceMid);
    if (!Number.isFinite(midNum) || midNum <= 0) return NaN;
    const anchor = midNum * (1 + emaBasisBps / 10_000);
    return Number.isFinite(anchor) && anchor > 0 ? anchor : midNum;
  }

  private diffBpsNum(a: number, b: number): number {
    if (!Number.isFinite(a) || !Number.isFinite(b) || b <= 0) return 0;
    return ((a - b) / b) * 10_000;
  }

  private detectSpikeFromBook(
    tick: AsterBookTick,
    binBook: LiveBookTick,
    emaBasisBps: number,
    stateMeta: WickRecordingStateMeta | (() => WickRecordingStateMeta),
    at: number,
  ): void {
    const anchorNum = this.anchorNumOf(binBook.mid, emaBasisBps);
    if (!Number.isFinite(anchorNum)) return;
    const downBps = this.diffBpsNum(anchorNum, Number(tick.ask)); // positive when Aster ask dropped below anchor
    const upBps = this.diffBpsNum(Number(tick.bid), anchorNum); // positive when Aster bid spiked above anchor
    if (downBps < WICK_REC_SPIKE_THRESHOLD_BPS && upBps < WICK_REC_SPIKE_THRESHOLD_BPS) return;
    const anchor = this.anchorString(binBook.mid, emaBasisBps);
    const meta = typeof stateMeta === 'function' ? stateMeta() : stateMeta;
    if (downBps >= WICK_REC_SPIKE_THRESHOLD_BPS) {
      this.accumulateSpike(tick.symbol, 'down', downBps, tick.ask, anchor, emaBasisBps, 0, false, meta, at);
    }
    if (upBps >= WICK_REC_SPIKE_THRESHOLD_BPS) {
      this.accumulateSpike(tick.symbol, 'up', upBps, tick.bid, anchor, emaBasisBps, 0, false, meta, at);
    }
  }

  private detectSpikeFromTrade(
    trade: AsterAggTrade,
    binBook: LiveBookTick,
    emaBasisBps: number,
    stateMeta: WickRecordingStateMeta | (() => WickRecordingStateMeta),
    at: number,
  ): void {
    const anchorNum = this.anchorNumOf(binBook.mid, emaBasisBps);
    if (!Number.isFinite(anchorNum)) return;
    const tradePriceNum = Number(trade.price);
    const signedBps = this.diffBpsNum(tradePriceNum, anchorNum);
    const absBps = Math.abs(signedBps);
    if (absBps < WICK_REC_SPIKE_THRESHOLD_BPS) return;
    const anchor = this.anchorString(binBook.mid, emaBasisBps);
    const meta = typeof stateMeta === 'function' ? stateMeta() : stateMeta;
    const dir: 'up' | 'down' = signedBps >= 0 ? 'up' : 'down';
    const notional = tradePriceNum * Number(trade.qty);
    this.accumulateSpike(
      trade.symbol,
      dir,
      absBps,
      trade.price,
      anchor,
      emaBasisBps,
      Number.isFinite(notional) && notional > 0 ? notional : 0,
      true,
      meta,
      at,
    );
  }

  private accumulateSpike(
    symbol: string,
    direction: 'up' | 'down',
    absBps: number,
    price: string,
    anchorPrice: string,
    basisBps: number,
    tradeNotionalUsd: number,
    isTrade: boolean,
    stateMeta: WickRecordingStateMeta,
    at: number,
  ): void {
    this.noteBurst(symbol, at);
    const key = `${symbol}:${direction}`;
    const existing = this.spikeWindows.get(key);
    if (existing && at - existing.firstAt < WICK_REC_SPIKE_WINDOW_MS) {
      existing.triggerCount++;
      if (isTrade) {
        existing.tradeCount++;
        existing.tradeNotionalUsd += tradeNotionalUsd;
      }
      if (absBps > existing.peakBps) {
        existing.peakBps = absBps;
        existing.peakAt = at;
        existing.peakPrice = price;
        existing.anchorPrice = anchorPrice;
        existing.basisBps = basisBps;
        existing.stateMeta = { ...stateMeta };
      }
      return;
    }
    if (existing) {
      this.emitSpikeWindow(existing);
    }
    this.spikeWindows.set(key, {
      symbol,
      direction,
      firstAt: at,
      peakAt: at,
      peakBps: absBps,
      peakPrice: price,
      anchorPrice,
      basisBps,
      triggerCount: 1,
      tradeCount: isTrade ? 1 : 0,
      tradeNotionalUsd,
      stateMeta: { ...stateMeta },
    });
  }

  private flushSpikeWindows(at: number, forceAll: boolean): void {
    for (const [key, win] of this.spikeWindows) {
      if (forceAll || at - win.firstAt >= WICK_REC_SPIKE_WINDOW_MS) {
        this.emitSpikeWindow(win);
        this.spikeWindows.delete(key);
      }
    }
  }

  private emitSpikeWindow(win: ActiveSpikeWindow): void {
    if (!this.sessionId) return;
    this.pushEvent({
      at: win.peakAt,
      sessionId: this.sessionId,
      symbol: win.symbol,
      kind: 'wick_spike',
      side: win.direction === 'down' ? 'buy' : 'sell',
      tier: null,
      refId: null,
      price: win.peakPrice,
      qty: null,
      anchorPrice: win.anchorPrice,
      targetBps: null,
      basisBps: Number(win.basisBps.toFixed(2)),
      spreadBps: Number((win.direction === 'down' ? -win.peakBps : win.peakBps).toFixed(2)),
      mom1sBps: null,
      mom5sBps: null,
      btc60sBps: null,
      detailJson: JSON.stringify({
        direction: win.direction,
        firstAt: win.firstAt,
        durationMs: Math.max(0, win.peakAt - win.firstAt),
        triggerCount: win.triggerCount,
        tradeCount: win.tradeCount,
        tradeNotionalUsd: Number(win.tradeNotionalUsd.toFixed(2)),
        ...win.stateMeta,
      }),
    });
  }

  private pushEvent(item: RecordingEventBatchItem): void {
    if (this.pendingEvents.length >= WICK_REC_MAX_PENDING_EVENTS) {
      this.dropped++;
      return;
    }
    this.pendingEvents.push(item);
  }

  /** L214: if newer rows for a lost leg are already buffered, tag the first buffered row with gapBefore directly. */
  private markBookGapAfterLoss(legKey: string): void {
    const sep = legKey.indexOf(':');
    const venue = Number(legKey.slice(0, sep));
    const symbol = legKey.slice(sep + 1);
    for (const b of this.pendingBooks) {
      if (b.venue === venue && b.symbol === symbol) {
        b.gapBefore = true;
        return;
      }
    }
    this.bookGapNeeded.add(legKey);
  }

  private markTradeGapAfterLoss(symbol: string): void {
    for (const t of this.pendingTrades) {
      if (t.symbol === symbol) {
        t.gapBefore = true;
        return;
      }
    }
    this.tradeGapNeeded.add(symbol);
  }

  private postPendingBatch(): void {
    if (!this.sink || this.inFlight || !this.hasPending()) return;
    const batchId = this.nextBatchId++;
    const batch: WickRecordingBatch = {
      batchId,
      sessions: this.pendingSessions,
      books: this.pendingBooks,
      trades: this.pendingTrades,
      scans: this.pendingScans,
      events: this.pendingEvents,
    };
    const bookLegs = new Set<string>();
    for (const b of batch.books) bookLegs.add(`${b.venue}:${b.symbol}`);
    const tradeSyms = new Set<string>();
    for (const t of batch.trades) tradeSyms.add(t.symbol);
    const count = batch.books.length + batch.trades.length + batch.events.length + batch.scans.length;

    this.pendingSessions = [];
    this.pendingBooks = [];
    this.pendingTrades = [];
    this.pendingScans = [];
    this.pendingEvents = [];

    const flight = { batchId, bookLegs, tradeSyms, count };
    this.inFlight = flight;
    const posted = this.sink.post(batch);
    if (!posted) {
      // Sink temporarily unavailable (e.g. respawn cooldown): drop batch and mark L214 gaps
      this.inFlight = null;
      this.dropped += count;
      for (const leg of bookLegs) this.markBookGapAfterLoss(leg);
      for (const sym of tradeSyms) this.markTradeGapAfterLoss(sym);
    }
  }

  private handleAck(ack: WickRecordingAck): void {
    const flight = this.inFlight;
    if (flight && flight.batchId === ack.batchId) {
      this.inFlight = null;
      flight.resolve?.();
    }
    this.bytes = ack.bytes;
    this.freeBytes = ack.freeBytes;
    this.full = ack.full;
    this.checkedAt = ack.at;
    if (ack.ok) {
      this.written.books += ack.written.books;
      this.written.trades += ack.written.trades;
      this.written.events += ack.written.events;
      this.written.scans += ack.written.scans;
      this.dropped += ack.dropped;
      this.lastWriteAt = ack.at;
      this.error = null;
    } else {
      this.dropped += ack.dropped;
      this.error = ack.error;
      if (flight) {
        for (const leg of flight.bookLegs) this.markBookGapAfterLoss(leg);
        for (const sym of flight.tradeSyms) this.markTradeGapAfterLoss(sym);
      }
      this.throttledErrorLog(ack.error ?? '录制写入失败');
    }
  }

  private handleStorage(st: WickRecordingStorageStatus): void {
    this.bytes = st.bytes;
    this.freeBytes = st.freeBytes;
    this.full = st.full;
    this.checkedAt = st.checkedAt;
    if (st.error) {
      this.error = st.error;
      this.throttledErrorLog(st.error);
    } else if (!st.full) {
      this.error = null;
    }
  }

  private handleLost(reason: string): void {
    const flight = this.inFlight;
    if (flight) {
      this.inFlight = null;
      this.dropped += flight.count;
      for (const leg of flight.bookLegs) this.markBookGapAfterLoss(leg);
      for (const sym of flight.tradeSyms) this.markTradeGapAfterLoss(sym);
      flight.resolve?.();
    }
    this.error = sanitizeErrorText(reason, 160);
    this.throttledErrorLog(this.error);
  }

  private throttledErrorLog(msg: string): void {
    const at = this.now();
    if (at - this.lastErrorLogAt >= 60_000) {
      this.lastErrorLogAt = at;
      this.log(`影子录制警告：${msg}`);
    }
  }
}
