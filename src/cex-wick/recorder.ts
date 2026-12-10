// Main-thread memory buffer, throttling, spike detector, and async sink manager for cex-wick shadow recording.
// Multi-venue (Binance + Gate + Bitget) non-blocking recording with single-venue outage gap isolation.
import { Worker } from 'node:worker_threads';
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
  venueToRecordingCode,
  type CatchVenueId,
  type LiveBookTick,
  type RecordingVenueCode,
  type UniverseSnapshot,
  type VenueSymbolKey,
  type WickConfig,
  type WickRecordingEventInput,
  type WickRecordingStatus,
} from './types.ts';
import type { VenueBookTick, VenueTrade } from './venues/types.ts';

export const WICK_REC_KEYFRAME_MS = 60_000;
export const WICK_REC_QTY_CHANGE_RATIO = 0.25;
export const WICK_REC_QTY_THROTTLE_MS = 500;
export const WICK_REC_SPIKE_THRESHOLD_BPS = 40;
export const WICK_REC_SPIKE_WINDOW_MS = 5_000;
export const WICK_REC_NOISY_EVENT_THROTTLE_MS = 10_000;
export const WICK_REC_RESPAWN_MS = 30_000;
export const WICK_REC_CLOSE_MS = 1_500;
export const WICK_REC_MAX_PENDING_BOOKS = 100_000;
export const WICK_REC_MAX_PENDING_TRADES = 50_000;
export const WICK_REC_MAX_PENDING_EVENTS = 10_000;
export const WICK_REC_MAX_PENDING_SCANS = 64;

const CODEC_MAX_EXACT = 2 ** 51;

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
  venue: CatchVenueId;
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

function qtyChangedEnough(prev: string | null, next: string | null): boolean {
  if (prev === next) return false;
  if (prev === null || next === null) return true;
  const a = Number(prev);
  const b = Number(next);
  if (!Number.isFinite(a) || !Number.isFinite(b) || a <= 0) return true;
  return Math.abs(b - a) / a >= WICK_REC_QTY_CHANGE_RATIO;
}

function safeTradeSeqId(trade: VenueTrade): number | null {
  if (trade.tradeSeq !== null && Number.isSafeInteger(trade.tradeSeq) && Math.abs(trade.tradeSeq) < CODEC_MAX_EXACT) {
    return trade.tradeSeq;
  }
  if (trade.tradeId && /^\d{1,15}$/.test(trade.tradeId)) {
    const n = Number(trade.tradeId);
    if (Number.isSafeInteger(n) && Math.abs(n) < CODEC_MAX_EXACT) return n;
  }
  return null;
}

export function createDirectRecordingSink(
  dbFile: string,
  options: WickRecordingWriterOptions = {},
): WickRecordingSinkFactory {
  return handlers => {
    const store = openWickRecordingStore(dbFile);
    const writer = createWickRecordingWriter(store, {
      ...options,
      log: line => {
        options.log?.(line);
        handlers.log(line);
      },
    });
    return {
      post(batch) {
        const ack = writer.writeBatch(batch);
        handlers.ack(ack);
        return true;
      },
      setRetentionMs(ms) {
        writer.setRetentionMs(ms);
      },
      async close() {
        store.close();
      },
    };
  };
}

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
          if (worker === w) { worker = null; retryAt = now() + WICK_REC_RESPAWN_MS; }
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
          try { worker.postMessage({ type: 'retention', ms } satisfies WickRecordingWorkerRequest); } catch { /* ignore */ }
        }
      },
      close(graceMs = WICK_REC_CLOSE_MS) {
        if (closing) return closing;
        closed = true;
        const w = worker;
        if (!w) { closing = Promise.resolve(); return closing; }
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
          try { w.postMessage({ type: 'close' } satisfies WickRecordingWorkerRequest); }
          catch { void w.terminate().then(finish, finish); }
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
    tradeLegs: Set<string>;
    count: number;
    resolve?: () => void;
  } | null = null;

  private pendingSessions: RecordingSessionOp[] = [];
  private pendingBooks: RecordingBookBatchItem[] = [];
  private pendingTrades: RecordingTradeBatchItem[] = [];
  private pendingScans: RecordingScanBatchItem[] = [];
  private pendingEvents: RecordingEventBatchItem[] = [];

  private readonly lastBook = new Map<string, LastBookRecord>();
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
      this.bookGapNeeded.clear();
      this.tradeGapNeeded.clear();
      this.spikeWindows.clear();
      this.lastNoisyEventAt.clear();
      this.seenTradeLegs.clear();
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

  endSession(reason: string, at?: number, graceMs = WICK_REC_CLOSE_MS): Promise<void> {
    const endAt = at ?? this.now();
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
    } catch { /* non-throwing */ }
  }

  recordVenueBook(
    tick: VenueBookTick,
    binanceBook: LiveBookTick | null,
    emaBasisBps: number,
    stateMeta: WickRecordingStateMeta | (() => WickRecordingStateMeta) = {},
  ): void {
    if (!this.active) return;
    try {
      const at = tick.receivedAt || this.now();
      const vCode = venueToRecordingCode(tick.venue);
      this.ingestBook(vCode, tick.symbol, at, tick.eventTime || null, tick.bid, tick.ask, tick.bidQty ?? null, tick.askQty ?? null);
      if (binanceBook) {
        this.detectSpikeFromBook(tick, binanceBook, emaBasisBps, stateMeta, at);
      }
    } catch { /* non-throwing */ }
  }

  recordVenueTrade(
    trade: VenueTrade,
    binanceBook: LiveBookTick | null,
    emaBasisBps: number,
    stateMeta: WickRecordingStateMeta | (() => WickRecordingStateMeta) = {},
  ): void {
    if (!this.active) return;
    try {
      const at = trade.receivedAt || this.now();
      const tVenue: 1 | 2 = trade.venue === 'gate' ? 1 : 2;
      const legKey = `${tVenue}:${trade.symbol}`;
      if (this.pendingTrades.length >= WICK_REC_MAX_PENDING_TRADES) {
        this.dropped++;
        this.tradeGapNeeded.add(legKey);
      } else {
        const gapBefore = this.tradeGapNeeded.delete(legKey) || !this.seenTradeLegs.has(legKey);
        this.seenTradeLegs.add(legKey);
        this.pendingTrades.push({
          venue: tVenue,
          symbol: trade.symbol,
          recvMs: at,
          tradeMs: trade.tradeTime || null,
          aggTradeId: safeTradeSeqId(trade),
          price: trade.price,
          qty: trade.qty,
          isBuyerMaker: trade.isBuyerMaker,
          ...(gapBefore ? { gapBefore: true } : {}),
        });
      }
      if (binanceBook) {
        this.detectSpikeFromTrade(trade, binanceBook, emaBasisBps, stateMeta, at);
      }
    } catch { /* non-throwing */ }
  }

  recordUniverseScan(snapshot: UniverseSnapshot): void {
    if (!this.active || !this.sessionId) return;
    try {
      if (this.pendingScans.length >= WICK_REC_MAX_PENDING_SCANS) { this.dropped++; return; }
      this.pendingScans.push({ sessionId: this.sessionId, snapshot });
    } catch { /* non-throwing */ }
  }

  recordEvent(input: WickRecordingEventInput): void {
    if (!this.active || !this.sessionId) return;
    try {
      const at = input.at ?? this.now();
      if (input.kind === 'quote_gtx_reject' || input.kind === 'quote_budget_skip') {
        const key = `${input.venue}:${input.kind}:${input.symbol}:${input.side ?? ''}:${input.tier ?? ''}`;
        const prev = this.lastNoisyEventAt.get(key);
        if (prev !== undefined && at >= prev && at - prev < WICK_REC_NOISY_EVENT_THROTTLE_MS) return;
        this.lastNoisyEventAt.set(key, at);
      }
      this.pushEvent({
        at,
        sessionId: this.sessionId,
        venue: input.venue,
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
        triggerBinMid: input.triggerBinMid ?? null,
        postDelayBinMid: input.postDelayBinMid ?? null,
        adverseSelectionBps: input.adverseSelectionBps ?? null,
        hedgeDelayMs: input.hedgeDelayMs ?? null,
        detailJson: input.detail ? JSON.stringify(input.detail) : null,
      });
    } catch { /* non-throwing */ }
  }

  /** Sync subscribed keys (`gate:SYM` / `bitget:SYM`) and prune deselected legs cleanly. */
  syncSymbols(activeKeys: Iterable<VenueSymbolKey>): void {
    try {
      const keepBookLegs = new Set<string>();
      const keepTradeLegs = new Set<string>();
      const keepAnySymbols = new Set<string>();
      for (const vk of activeKeys) {
        const sep = vk.indexOf(':');
        if (sep <= 0) continue;
        const venue = vk.slice(0, sep) as CatchVenueId;
        const symbol = vk.slice(sep + 1);
        const code = venueToRecordingCode(venue);
        keepAnySymbols.add(symbol);
        keepBookLegs.add(`0:${symbol}`);
        keepBookLegs.add(`${code}:${symbol}`);
        keepTradeLegs.add(`${code}:${symbol}`);
      }
      for (const legKey of [...this.lastBook.keys()]) {
        if (!keepBookLegs.has(legKey)) {
          this.lastBook.delete(legKey);
          this.bookGapNeeded.add(legKey);
        }
      }
      for (const tKey of [...this.seenTradeLegs]) {
        if (!keepTradeLegs.has(tKey)) {
          this.seenTradeLegs.delete(tKey);
          this.tradeGapNeeded.add(tKey);
        }
      }
      for (const k of [...this.lastNoisyEventAt.keys()]) {
        const parts = k.split(':');
        const symbol = parts[2] ?? '';
        if (!keepAnySymbols.has(symbol)) this.lastNoisyEventAt.delete(k);
      }
    } catch { /* non-throwing */ }
  }

  markOutage(venue: 'binance' | CatchVenueId | 'all', reason: string, at: number = this.now()): void {
    if (!this.active) return;
    try {
      const targetCode = venue === 'all' ? null : venueToRecordingCode(venue);
      for (const legKey of this.lastBook.keys()) {
        if (venue === 'all' || legKey.startsWith(`${targetCode}:`)) {
          this.bookGapNeeded.add(legKey);
        }
      }
      if (venue === 'all') {
        for (const tKey of this.seenTradeLegs) this.tradeGapNeeded.add(tKey);
      } else if (venue === 'gate' || venue === 'bitget') {
        for (const tKey of this.seenTradeLegs) {
          if (tKey.startsWith(`${targetCode}:`)) this.tradeGapNeeded.add(tKey);
        }
      }
      if (venue === 'gate' || venue === 'bitget') {
        this.recordEvent({ at, venue, symbol: 'ALL', kind: 'ws_outage', detail: { venue, reason: sanitizeErrorText(reason, 120) } });
      } else {
        for (const v of ['gate', 'bitget'] as const) {
          this.recordEvent({ at, venue: v, symbol: 'ALL', kind: 'ws_outage', detail: { venue, reason: sanitizeErrorText(reason, 120) } });
        }
      }
    } catch { /* non-throwing */ }
  }

  flush(at: number = this.now()): void {
    if (!this.active || !this.sink) return;
    try {
      this.flushSpikeWindows(at, false);
      this.emitKeyframes(at);
      this.postPendingBatch();
    } catch { /* non-throwing */ }
  }

  status(): WickRecordingStatus {
    return {
      enabled: this.enabled,
      active: this.active,
      sessionId: this.sessionId,
      retentionDays: this.retentionDays,
      written: { ...this.written },
      dropped: this.dropped,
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

  private readonly seenTradeLegs = new Set<string>();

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
    this.active = false;
    this.flushSpikeWindows(at, true);
    if (this.sessionId) {
      this.pendingSessions.push({ op: 'end', sessionId: this.sessionId, at, reason });
    }
    this.lastBook.clear();
    this.bookGapNeeded.clear();
    this.tradeGapNeeded.clear();
    this.spikeWindows.clear();
    this.lastNoisyEventAt.clear();
    this.seenTradeLegs.clear();

    const drainDeadline = Date.now() + graceMs;
    while (this.sink && (this.inFlight || this.hasPending())) {
      if (!this.inFlight && this.hasPending()) this.postPendingBatch();
      if (!this.inFlight && !this.hasPending()) break;
      const remain = drainDeadline - Date.now();
      if (remain <= 0) break;
      await this.waitInFlight(Math.min(remain, 500));
    }

    if (this.hasPending()) {
      this.dropped += this.pendingCount();
      this.pendingSessions = [];
      this.pendingBooks = [];
      this.pendingTrades = [];
      this.pendingScans = [];
      this.pendingEvents = [];
    }
    this.inFlight = null;

    const s = this.sink;
    this.sink = null;
    this.sessionId = null;
    if (s) await s.close(Math.max(100, Math.min(graceMs, 1_000)));
  }

  private waitInFlight(ms: number): Promise<void> {
    const flight = this.inFlight;
    if (!flight) return Promise.resolve();
    return new Promise<void>(resolve => {
      let done = false;
      const finish = () => { if (!done) { done = true; clearTimeout(timer); resolve(); } };
      const prev = flight.resolve;
      flight.resolve = () => { prev?.(); finish(); };
      const timer = setTimeout(finish, ms);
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
    const prev = this.lastBook.get(legKey);
    const gapPending = this.bookGapNeeded.has(legKey);
    let shouldRecord = false;
    if (!prev || gapPending) {
      shouldRecord = true;
    } else if (prev.bid !== bid || prev.ask !== ask) {
      shouldRecord = true;
    } else if (recvMs - prev.at >= WICK_REC_QTY_THROTTLE_MS && (qtyChangedEnough(prev.bidQty, bidQty) || qtyChangedEnough(prev.askQty, askQty))) {
      shouldRecord = true;
    }
    if (!shouldRecord) return;

    if (this.pendingBooks.length >= WICK_REC_MAX_PENDING_BOOKS) {
      this.dropped++;
      this.bookGapNeeded.add(legKey);
      return;
    }
    const gapBefore = this.bookGapNeeded.delete(legKey) || prev === undefined;
    this.lastBook.set(legKey, { bid, ask, bidQty, askQty, at: recvMs, srcMs });
    this.pendingBooks.push({
      venue,
      symbol,
      recvMs,
      srcMs,
      bid,
      ask,
      bidQty,
      askQty,
      ...(gapBefore ? { gapBefore: true } : {}),
    });
  }

  private emitKeyframes(at: number): void {
    for (const [legKey, prev] of this.lastBook) {
      if (this.bookGapNeeded.has(legKey)) continue;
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
      this.pendingBooks.push({ venue, symbol, recvMs: at, srcMs: prev.srcMs, bid: prev.bid, ask: prev.ask, bidQty: prev.bidQty, askQty: prev.askQty });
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
    tick: VenueBookTick,
    binBook: LiveBookTick,
    emaBasisBps: number,
    stateMeta: WickRecordingStateMeta | (() => WickRecordingStateMeta),
    at: number,
  ): void {
    const anchorNum = this.anchorNumOf(binBook.mid, emaBasisBps);
    if (!Number.isFinite(anchorNum)) return;
    const downBps = this.diffBpsNum(anchorNum, Number(tick.ask));
    const upBps = this.diffBpsNum(Number(tick.bid), anchorNum);
    if (downBps < WICK_REC_SPIKE_THRESHOLD_BPS && upBps < WICK_REC_SPIKE_THRESHOLD_BPS) return;
    const anchor = this.anchorString(binBook.mid, emaBasisBps);
    const meta = typeof stateMeta === 'function' ? stateMeta() : stateMeta;
    if (downBps >= WICK_REC_SPIKE_THRESHOLD_BPS) {
      this.accumulateSpike(tick.venue, tick.symbol, 'down', downBps, tick.ask, anchor, emaBasisBps, 0, false, meta, at);
    }
    if (upBps >= WICK_REC_SPIKE_THRESHOLD_BPS) {
      this.accumulateSpike(tick.venue, tick.symbol, 'up', upBps, tick.bid, anchor, emaBasisBps, 0, false, meta, at);
    }
  }

  private detectSpikeFromTrade(
    trade: VenueTrade,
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
      trade.venue,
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
    venue: CatchVenueId,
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
    const key = `${venue}:${symbol}:${direction}`;
    const existing = this.spikeWindows.get(key);
    if (existing && at - existing.firstAt < WICK_REC_SPIKE_WINDOW_MS) {
      existing.triggerCount++;
      if (isTrade) { existing.tradeCount++; existing.tradeNotionalUsd += tradeNotionalUsd; }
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
    if (existing) this.emitSpikeWindow(existing);
    this.spikeWindows.set(key, {
      venue,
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
      venue: win.venue,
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
      triggerBinMid: null,
      postDelayBinMid: null,
      adverseSelectionBps: null,
      hedgeDelayMs: null,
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
    if (this.pendingEvents.length >= WICK_REC_MAX_PENDING_EVENTS) { this.dropped++; return; }
    this.pendingEvents.push(item);
  }

  private markBookGapAfterLoss(legKey: string): void {
    const sep = legKey.indexOf(':');
    const venue = Number(legKey.slice(0, sep));
    const symbol = legKey.slice(sep + 1);
    for (const b of this.pendingBooks) {
      if (b.venue === venue && b.symbol === symbol) { b.gapBefore = true; return; }
    }
    this.bookGapNeeded.add(legKey);
  }

  private markTradeGapAfterLoss(legKey: string): void {
    const sep = legKey.indexOf(':');
    const venue = Number(legKey.slice(0, sep));
    const symbol = legKey.slice(sep + 1);
    for (const t of this.pendingTrades) {
      if (t.venue === venue && t.symbol === symbol) { t.gapBefore = true; return; }
    }
    this.tradeGapNeeded.add(legKey);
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
    const tradeLegs = new Set<string>();
    for (const t of batch.trades) tradeLegs.add(`${t.venue}:${t.symbol}`);
    const count = batch.books.length + batch.trades.length + batch.events.length + batch.scans.length;

    this.pendingSessions = [];
    this.pendingBooks = [];
    this.pendingTrades = [];
    this.pendingScans = [];
    this.pendingEvents = [];

    const flight = { batchId, bookLegs, tradeLegs, count };
    this.inFlight = flight;
    const posted = this.sink.post(batch);
    if (!posted) {
      this.inFlight = null;
      this.dropped += count;
      for (const leg of bookLegs) this.markBookGapAfterLoss(leg);
      for (const tLeg of tradeLegs) this.markTradeGapAfterLoss(tLeg);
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
        for (const tLeg of flight.tradeLegs) this.markTradeGapAfterLoss(tLeg);
      }
      this.throttledErrorLog(ack.error ?? '录制写入失败');
    }
  }

  private handleStorage(st: WickRecordingStorageStatus): void {
    this.bytes = st.bytes;
    this.freeBytes = st.freeBytes;
    this.full = st.full;
    this.checkedAt = st.checkedAt;
    if (st.error) { this.error = st.error; this.throttledErrorLog(st.error); }
    else if (!st.full) { this.error = null; }
  }

  private handleLost(reason: string): void {
    const flight = this.inFlight;
    if (flight) {
      this.inFlight = null;
      this.dropped += flight.count;
      for (const leg of flight.bookLegs) this.markBookGapAfterLoss(leg);
      for (const tLeg of flight.tradeLegs) this.markTradeGapAfterLoss(tLeg);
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
