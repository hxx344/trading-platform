// 后台预热只读工作线程：隔离基线扫描与自适应套利分时段统计，避免阻塞实盘下单主事件循环。
// 遵守 L211（env: {} 不传凭据）、L206（单次退出订阅）及短只读事务（SQL 读完立即关库再计算）。
import { DatabaseSync } from 'node:sqlite';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { midBasis, type AssetKind, type BaselinePoint, type Regime, type SizeBucket } from './model.ts';
import { BaselineTracker, targetRegimeStats, type RegimeStats } from './stats.ts';
import {
  prepareBaselineScan,
  prepareLatestSampleTime,
  prepareLiveRecommendationSamples,
  prepareSampleRange,
} from './store.ts';

export interface SerializedSortedBlock {
  vals: number[];
  seqs: number[];
  rws: number[];
  relWeightSum: number;
  removals: number;
}

export interface SerializedRollingWindow {
  times: number[];
  values: number[];
  seqs: number[];
  head: number;
  nextSeq: number;
  blocks: SerializedSortedBlock[];
  count: number;
  baseSeq: number;
  curRelWeight: number;
  pushes: number;
  cachedMedian: number | null;
  cachedSigma: number | null;
  windowMs: number;
  halfLifeSamples: number;
  decay: number;
  invDecay: number;
}

export interface SerializedBaselineTracker {
  kind: AssetKind;
  windowMs: number;
  minSamples: number;
  minGapMs: number;
  last: number;
  all: SerializedRollingWindow;
  l2All: SerializedRollingWindow;
  windows: Array<[Regime, SerializedRollingWindow]>;
}

export interface WarmTrackerRequest {
  pairKey: string;
  kind: AssetKind;
  windowMs: number;
  scanWindowMs: number;
  minSamples: number;
  gapMs: number;
  time: number;
  readLastLiveAt: boolean;
  halfLifeSamples?: number;
}

export interface WarmTrackerResult {
  pairKey: string;
  kind: AssetKind;
  windowMs: number;
  scanWindowMs: number;
  minSamples: number;
  gapMs: number;
  l2Warmed: boolean;
  time: number;
  lastLiveAt: number | null;
  tracker: SerializedBaselineTracker;
}

export interface WarmArbSnapshotRequest {
  pairKey: string;
  kind: AssetKind;
  l2Mode: boolean;
  regime: Regime;
  from: number;
  to: number;
  gapMs: number;
  refEntryBps: number;
  bucket: SizeBucket;
}

export interface WarmArbSnapshotResult {
  pairKey: string;
  kind: AssetKind;
  l2Mode: boolean;
  regime: Regime;
  from: number;
  to: number;
  gapMs: number;
  refEntryBps: number;
  bucket: SizeBucket;
  sampleCount: number;
  regimeStats: RegimeStats | null;
  allStats: RegimeStats;
}

type WarmRequest =
  | { id: number; file: string; op: 'tracker'; req: WarmTrackerRequest }
  | { id: number; file: string; op: 'arb'; req: WarmArbSnapshotRequest };

type WarmReply =
  | { id: number; ok: true; op: 'tracker'; result: WarmTrackerResult }
  | { id: number; ok: true; op: 'arb'; result: WarmArbSnapshotResult }
  | { id: number; ok: false; op?: 'tracker' | 'arb'; message: string };

type RollingWindowShape = SerializedRollingWindow;
interface BaselineTrackerShape {
  windows: Map<Regime, RollingWindowShape>;
  all: RollingWindowShape;
  l2All: RollingWindowShape;
  kind: AssetKind;
  minSamples: number;
  minGapMs: number;
  last: number;
}

const L2_BASELINE_WINDOW_MS = 72 * 3_600_000;
const WARM_WORKER_IDLE_MS = 5 * 60_000;
export const WARM_TIMEOUT_MS = 30_000;

const WINDOW_REQUIRED_KEYS: ReadonlyArray<keyof SerializedRollingWindow> = [
  'times', 'values', 'seqs', 'head', 'nextSeq', 'blocks', 'count', 'baseSeq',
  'curRelWeight', 'pushes', 'cachedMedian', 'cachedSigma', 'windowMs',
  'halfLifeSamples', 'decay', 'invDecay',
];

function snapshotRollingWindow(raw: RollingWindowShape): SerializedRollingWindow {
  for (const key of WINDOW_REQUIRED_KEYS) {
    if (!(key in raw)) throw new Error(`BaselineTracker 内部结构不兼容：缺少 ${key}`);
  }
  const head = raw.head;
  return {
    times: head > 0 ? raw.times.slice(head) : [...raw.times],
    values: head > 0 ? raw.values.slice(head) : [...raw.values],
    seqs: head > 0 ? raw.seqs.slice(head) : [...raw.seqs],
    head: 0,
    nextSeq: raw.nextSeq,
    blocks: raw.blocks.map(block => ({
      vals: [...block.vals],
      seqs: [...block.seqs],
      rws: [...block.rws],
      relWeightSum: block.relWeightSum,
      removals: block.removals,
    })),
    count: raw.count,
    baseSeq: raw.baseSeq,
    curRelWeight: raw.curRelWeight,
    pushes: raw.pushes,
    cachedMedian: raw.cachedMedian,
    cachedSigma: raw.cachedSigma,
    windowMs: raw.windowMs,
    halfLifeSamples: raw.halfLifeSamples,
    decay: raw.decay,
    invDecay: raw.invDecay,
  };
}

function restoreRollingWindow(target: RollingWindowShape, state: SerializedRollingWindow): void {
  for (const key of WINDOW_REQUIRED_KEYS) {
    if (!(key in target)) throw new Error(`BaselineTracker 目标结构不兼容：缺少 ${key}`);
  }
  target.times = state.head > 0 ? state.times.slice(state.head) : [...state.times];
  target.values = state.head > 0 ? state.values.slice(state.head) : [...state.values];
  target.seqs = state.head > 0 ? state.seqs.slice(state.head) : [...state.seqs];
  target.head = 0;
  target.nextSeq = state.nextSeq;
  target.blocks = state.blocks.map(block => ({
    vals: [...block.vals],
    seqs: [...block.seqs],
    rws: [...block.rws],
    relWeightSum: block.relWeightSum,
    removals: block.removals,
  }));
  target.count = state.count;
  target.baseSeq = state.baseSeq;
  target.curRelWeight = state.curRelWeight;
  target.pushes = state.pushes;
  target.cachedMedian = state.cachedMedian;
  target.cachedSigma = state.cachedSigma;
  target.windowMs = state.windowMs;
  target.halfLifeSamples = state.halfLifeSamples;
  target.decay = state.decay;
  target.invDecay = state.invDecay;
}

export function snapshotBaselineTracker(
  tracker: BaselineTracker,
  windowMs: number,
): SerializedBaselineTracker {
  const shape = tracker as unknown as BaselineTrackerShape;
  if (!(shape.windows instanceof Map) || !shape.all || !shape.l2All) {
    throw new Error('BaselineTracker 内部结构不兼容：缺少窗口容器');
  }
  const windows: Array<[Regime, SerializedRollingWindow]> = [];
  for (const [regime, win] of shape.windows) {
    windows.push([regime, snapshotRollingWindow(win)]);
  }
  return {
    kind: shape.kind,
    windowMs,
    minSamples: shape.minSamples,
    minGapMs: shape.minGapMs,
    last: shape.last,
    all: snapshotRollingWindow(shape.all),
    l2All: snapshotRollingWindow(shape.l2All),
    windows,
  };
}

export function restoreBaselineTracker(state: SerializedBaselineTracker): BaselineTracker {
  const tracker = new BaselineTracker(
    state.kind,
    state.windowMs,
    state.minSamples,
    state.minGapMs,
    state.all.halfLifeSamples,
  );
  const shape = tracker as unknown as BaselineTrackerShape;
  shape.last = state.last;
  restoreRollingWindow(shape.all, state.all);
  restoreRollingWindow(shape.l2All, state.l2All);
  for (const [regime, winState] of state.windows) {
    const target = shape.windows.get(regime);
    if (!target) throw new Error(`BaselineTracker 目标结构不兼容：缺少时段 ${regime}`);
    restoreRollingWindow(target, winState);
  }
  return tracker;
}

function withReadOnlyDb<T>(file: string, read: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=2000; PRAGMA query_only=ON; BEGIN');
    const result = read(db);
    db.exec('COMMIT');
    return result;
  } catch (error) {
    if (db.isTransaction) {
      try { db.exec('ROLLBACK'); } catch { /* 保留原始错误 */ }
    }
    throw error;
  } finally {
    db.close();
  }
}

export function runWarmTrackerJob(file: string, req: WarmTrackerRequest): WarmTrackerResult {
  // 先读完并关闭 SQLite 只读事务，再构建 RollingWindow 有序分块，避免长读事务卡住 WAL 检查点。
  const { points, lastLiveAt } = withReadOnlyDb(file, db => {
    const scan = prepareBaselineScan(db);
    const accepted: BaselinePoint[] = [];
    let last = -Infinity;
    scan(req.pairKey, req.time - req.scanWindowMs, req.time, req.gapMs, point => {
      const value = midBasis(point);
      if (!Number.isFinite(value)) return false;
      if (point.t < last) last = -Infinity;
      if (point.t - last < req.gapMs) return false;
      last = point.t;
      accepted.push(point);
      return true;
    });
    const lastLive = req.readLastLiveAt ? prepareLatestSampleTime(db)(req.pairKey) : null;
    return { points: accepted, lastLiveAt: lastLive };
  });
  const built = new BaselineTracker(
    req.kind,
    req.windowMs,
    req.minSamples,
    req.gapMs,
    ...(req.halfLifeSamples !== undefined ? [req.halfLifeSamples] : []),
  );
  for (const point of points) built.push(point);
  return {
    pairKey: req.pairKey,
    kind: req.kind,
    windowMs: req.windowMs,
    scanWindowMs: req.scanWindowMs,
    minSamples: req.minSamples,
    gapMs: req.gapMs,
    l2Warmed: req.scanWindowMs >= L2_BASELINE_WINDOW_MS,
    time: req.time,
    lastLiveAt,
    tracker: snapshotBaselineTracker(built, req.windowMs),
  };
}

export function runWarmArbSnapshotJob(file: string, req: WarmArbSnapshotRequest): WarmArbSnapshotResult {
  // 先读完并关闭 SQLite 只读事务，再执行分时段分位数与 AR(1) 计算，避免长读事务卡住 WAL 检查点。
  const samples = withReadOnlyDb(file, db =>
    req.gapMs > 0
      ? prepareLiveRecommendationSamples(db)(req.pairKey, req.from, req.to, req.gapMs)
      : [...prepareSampleRange(db)(req.pairKey, req.from, req.to)],
  );
  let bucket = req.bucket;
  let { regimeStats, allStats } = targetRegimeStats(req.kind, samples, req.refEntryBps, bucket, req.regime);
  if (bucket !== '1k' && allStats.costMedian === null) {
    bucket = '1k';
    ({ regimeStats, allStats } = targetRegimeStats(req.kind, samples, req.refEntryBps, '1k', req.regime));
  }
  return {
    pairKey: req.pairKey,
    kind: req.kind,
    l2Mode: req.l2Mode,
    regime: req.regime,
    from: req.from,
    to: req.to,
    gapMs: req.gapMs,
    refEntryBps: req.refEntryBps,
    bucket,
    sampleCount: samples.length,
    regimeStats,
    allStats,
  };
}

if (!isMainThread && parentPort && workerData?.type === 'dex-warm') {
  const port = parentPort;
  port.on('message', (msg: WarmRequest) => {
    try {
      if (msg.op === 'tracker') {
        port.postMessage({ id: msg.id, ok: true, op: 'tracker', result: runWarmTrackerJob(msg.file, msg.req) } satisfies WarmReply);
      } else {
        port.postMessage({ id: msg.id, ok: true, op: 'arb', result: runWarmArbSnapshotJob(msg.file, msg.req) } satisfies WarmReply);
      }
    } catch (error) {
      port.postMessage({ id: msg.id, ok: false, op: msg.op, message: error instanceof Error ? error.message : String(error) } satisfies WarmReply);
    }
  });
}

export interface WarmWorkerLike {
  on(event: 'message', listener: (reply: WarmReply) => void): unknown;
  on(event: 'error', listener: (err: Error) => void): unknown;
  on(event: 'exit', listener: (code: number) => void): unknown;
  postMessage(message: WarmRequest): void;
  ref(): void;
  unref(): void;
  terminate(): Promise<number>;
}

export interface WarmRunnerOptions {
  timeoutMs?: number;
  idleMs?: number;
  createWorker?: () => WarmWorkerLike;
}

export interface WarmRunner {
  buildTracker(req: WarmTrackerRequest): Promise<WarmTrackerResult>;
  buildArbSnapshot(req: WarmArbSnapshotRequest): Promise<WarmArbSnapshotResult>;
  close(): Promise<void>;
}

type PendingWarm = {
  op: 'tracker' | 'arb';
  resolve: (result: WarmTrackerResult | WarmArbSnapshotResult) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

interface ManagedWarmWorker {
  worker: WarmWorkerLike;
  inflight: Map<number, PendingWarm>;
  idleTimer: ReturnType<typeof setTimeout> | null;
  /** 单次订阅 exit（L206），避免多次 close/超时重复注册监听器。 */
  exitPromise: Promise<void>;
  terminatePromise: Promise<void> | null;
}

export function createWarmRunner(file: string, options?: WarmRunnerOptions): WarmRunner {
  const timeoutMs = Math.max(10, options?.timeoutMs ?? WARM_TIMEOUT_MS);
  const idleMs = Math.max(10, options?.idleMs ?? WARM_WORKER_IDLE_MS);
  const createWorker = options?.createWorker;
  let shared: ManagedWarmWorker | null = null;
  const pendingTerminations = new Set<Promise<void>>();
  let closed = false;
  let reqSeq = 0;

  function clearIdleTimer(managed: ManagedWarmWorker): void {
    if (managed.idleTimer) {
      clearTimeout(managed.idleTimer);
      managed.idleTimer = null;
    }
  }

  function rejectManaged(managed: ManagedWarmWorker, err: Error): void {
    if (managed.inflight.size === 0) return;
    const pending = [...managed.inflight.values()];
    managed.inflight.clear();
    for (const entry of pending) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
  }

  function terminateManaged(managed: ManagedWarmWorker, err: Error): Promise<void> {
    clearIdleTimer(managed);
    if (shared === managed) shared = null;
    rejectManaged(managed, err);
    if (!managed.terminatePromise) {
      const promise = (async () => {
        try {
          await managed.worker.terminate();
        } catch {
          // 忽略终止错误
        }
        await managed.exitPromise;
      })();
      managed.terminatePromise = promise;
      pendingTerminations.add(promise);
      promise.finally(() => { pendingTerminations.delete(promise); });
    }
    return managed.terminatePromise;
  }

  function scheduleIdleClose(managed: ManagedWarmWorker): void {
    clearIdleTimer(managed);
    if (managed.inflight.size > 0 || shared !== managed) return;
    managed.worker.unref();
    managed.idleTimer = setTimeout(() => {
      managed.idleTimer = null;
      if (shared === managed && managed.inflight.size === 0) {
        void terminateManaged(managed, new Error('预热工作线程空闲已关闭'));
      }
    }, idleMs);
    managed.idleTimer.unref?.();
  }

  function ensureWorker(): ManagedWarmWorker {
    if (shared) return shared;
    const worker: WarmWorkerLike = createWorker
      ? createWorker()
      : new Worker(new URL('./warm-worker.ts', import.meta.url), {
          workerData: { type: 'dex-warm' },
          env: {},
          execArgv: [],
          resourceLimits: { maxOldGenerationSizeMb: 256 },
        });
    let resolveExit!: () => void;
    const exitPromise = new Promise<void>(resolve => { resolveExit = resolve; });
    const managed: ManagedWarmWorker = {
      worker,
      inflight: new Map(),
      idleTimer: null,
      exitPromise,
      terminatePromise: null,
    };
    let lastError: Error | undefined;
    shared = managed;
    worker.on('message', (reply: WarmReply) => {
      const entry = managed.inflight.get(reply.id);
      if (!entry) return;
      managed.inflight.delete(reply.id);
      clearTimeout(entry.timer);
      if (reply.op !== undefined && reply.op !== entry.op) {
        entry.reject(new Error(`预热工作线程应答类型不匹配：预期 ${entry.op}，收到 ${reply.op}`));
      } else if (reply.ok) {
        entry.resolve(reply.result);
      } else {
        entry.reject(new Error(reply.message));
      }
      if (managed.inflight.size === 0) scheduleIdleClose(managed);
    });
    worker.on('error', err => { lastError = err; });
    worker.on('exit', code => {
      clearIdleTimer(managed);
      if (shared === managed) shared = null;
      rejectManaged(managed, lastError ?? new Error(`预热工作线程退出（code ${code}）`));
      resolveExit();
    });
    return managed;
  }

  function dispatch<T extends WarmTrackerResult | WarmArbSnapshotResult>(
    op: 'tracker' | 'arb',
    req: WarmTrackerRequest | WarmArbSnapshotRequest,
  ): Promise<T> {
    if (closed) return Promise.reject(new Error('预热工作线程已关闭'));
    return new Promise<T>((resolve, reject) => {
      const managed = ensureWorker();
      clearIdleTimer(managed);
      const id = ++reqSeq;
      const timer = setTimeout(() => {
        if (!managed.inflight.has(id)) return;
        void terminateManaged(managed, new Error(`预热工作线程超时（${timeoutMs}ms）`));
      }, timeoutMs);
      timer.unref?.();
      managed.inflight.set(id, {
        op,
        resolve: value => resolve(value as T),
        reject,
        timer,
      });
      managed.worker.ref();
      try {
        const message: WarmRequest = op === 'tracker'
          ? { id, file, op: 'tracker', req: req as WarmTrackerRequest }
          : { id, file, op: 'arb', req: req as WarmArbSnapshotRequest };
        managed.worker.postMessage(message);
      } catch (error) {
        managed.inflight.delete(id);
        clearTimeout(timer);
        if (managed.inflight.size === 0) scheduleIdleClose(managed);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  return {
    buildTracker: req => dispatch<WarmTrackerResult>('tracker', req),
    buildArbSnapshot: req => dispatch<WarmArbSnapshotResult>('arb', req),
    async close(): Promise<void> {
      closed = true;
      const current = shared;
      if (current) void terminateManaged(current, new Error('预热工作线程已关闭'));
      while (pendingTerminations.size > 0) {
        await Promise.allSettled([...pendingTerminations]);
      }
    },
  };
}
