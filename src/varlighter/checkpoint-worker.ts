// 检查点需要可写的文件句柄。mode=rw 只开既有库，query_only 禁止本连接写业务表。
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';

type Checkpoint = { busy: number; log: number; checkpointed: number };
type CheckpointResult = Checkpoint & { sqliteMs: number };
type CheckpointRequest = { id: number; file: string };
type CheckpointReply =
  | { id: number; ok: true; result: CheckpointResult }
  | { id: number; ok: false; message: string };

export function passiveCheckpoint(db: DatabaseSync): Checkpoint {
  const row = db.prepare('PRAGMA wal_checkpoint(PASSIVE)').get() as Checkpoint;
  return { busy: row.busy, log: row.log, checkpointed: row.checkpointed };
}

if (!isMainThread && parentPort && workerData?.type === 'dex-checkpoint') {
  const port = parentPort;
  port.on('message', (msg: CheckpointRequest) => {
    try {
      const url = pathToFileURL(msg.file);
      url.searchParams.set('mode', 'rw');
      const db = new DatabaseSync(url.href);
      try {
        db.exec('PRAGMA query_only=ON; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=0; PRAGMA cache_size=-256');
        const start = performance.now(), result = passiveCheckpoint(db);
        port.postMessage({ id: msg.id, ok: true, result: { ...result, sqliteMs: performance.now() - start } } satisfies CheckpointReply);
      } finally { db.close(); }
    } catch (error) {
      port.postMessage({ id: msg.id, ok: false, message: error instanceof Error ? error.message : String(error) } satisfies CheckpointReply);
    }
  });
}

const CHECKPOINT_WORKER_IDLE_MS = 5 * 60_000;
export const CHECKPOINT_TIMEOUT_MS = 30_000;

export interface CheckpointWorkerLike {
  on(event: 'message', listener: (reply: CheckpointReply) => void): unknown;
  on(event: 'error', listener: (err: Error) => void): unknown;
  on(event: 'exit', listener: (code: number) => void): unknown;
  postMessage(message: CheckpointRequest): void;
  ref(): void;
  unref(): void;
  terminate(): Promise<number>;
}

type PendingCheckpoint = {
  resolve: (res: CheckpointResult) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

interface ManagedCheckpointWorker {
  worker: CheckpointWorkerLike;
  inflight: Map<number, PendingCheckpoint>;
  idleTimer: ReturnType<typeof setTimeout> | null;
  draining: boolean;
}

export interface CheckpointClientOptions {
  timeoutMs?: number;
  idleMs?: number;
  createWorker?: () => CheckpointWorkerLike;
}

export function createCheckpointWorkerClient(options?: CheckpointClientOptions) {
  const defaultTimeoutMs = options?.timeoutMs ?? CHECKPOINT_TIMEOUT_MS;
  const idleMs = options?.idleMs ?? CHECKPOINT_WORKER_IDLE_MS;
  const createWorker = options?.createWorker;
  let shared: ManagedCheckpointWorker | null = null;
  let reqSeq = 0;

  function clearIdleTimer(managed: ManagedCheckpointWorker): void {
    if (managed.idleTimer) { clearTimeout(managed.idleTimer); managed.idleTimer = null; }
  }

  function rejectManaged(managed: ManagedCheckpointWorker, err: Error): void {
    if (managed.inflight.size === 0) return;
    const pending = [...managed.inflight.values()];
    managed.inflight.clear();
    for (const entry of pending) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
  }

  function terminateManaged(managed: ManagedCheckpointWorker, err: Error): void {
    clearIdleTimer(managed);
    if (shared === managed) shared = null;
    rejectManaged(managed, err);
    try { void managed.worker.terminate().catch(() => {}); } catch { /* 忽略终止错误 */ }
  }

  function scheduleIdleClose(managed: ManagedCheckpointWorker): void {
    clearIdleTimer(managed);
    if (managed.inflight.size > 0) return;
    if (managed.draining) {
      terminateManaged(managed, new Error('WAL 检查点线程已关闭'));
      return;
    }
    if (shared !== managed) return;
    managed.worker.unref();
    managed.idleTimer = setTimeout(() => {
      managed.idleTimer = null;
      if (shared === managed && managed.inflight.size === 0) {
        terminateManaged(managed, new Error('WAL 检查点线程已关闭'));
      }
    }, idleMs);
    managed.idleTimer.unref?.();
  }

  function ensureWorker(): ManagedCheckpointWorker {
    if (shared) return shared;
    const worker: CheckpointWorkerLike = createWorker
      ? createWorker()
      : new Worker(new URL('./checkpoint-worker.ts', import.meta.url), {
          workerData: { type: 'dex-checkpoint' },
          env: {},
          execArgv: [],
          resourceLimits: { maxOldGenerationSizeMb: 64 },
        });
    const managed: ManagedCheckpointWorker = { worker, inflight: new Map(), idleTimer: null, draining: false };
    let lastError: Error | undefined;
    shared = managed;
    worker.on('message', (reply: CheckpointReply) => {
      const entry = managed.inflight.get(reply.id);
      if (!entry) return;
      managed.inflight.delete(reply.id);
      clearTimeout(entry.timer);
      if (reply.ok) entry.resolve(reply.result);
      else entry.reject(new Error(reply.message));
      if (managed.inflight.size === 0) scheduleIdleClose(managed);
    });
    worker.on('error', err => { lastError = err; });
    worker.on('exit', code => {
      clearIdleTimer(managed);
      if (shared === managed) shared = null;
      rejectManaged(managed, lastError ?? new Error(`WAL 检查点线程退出（code ${code}）`));
    });
    return managed;
  }

  function closeCheckpointWorker(force = false): void {
    const current = shared;
    if (!current) return;
    shared = null;
    clearIdleTimer(current);
    // 多引擎同进程下若尚有其他实例的在途检查点，脱离共享槽位并等待其自然排空后再销毁，避免关一杀全。
    if (!force && current.inflight.size > 0) {
      current.draining = true;
      return;
    }
    terminateManaged(current, new Error('WAL 检查点线程已关闭'));
  }

  function checkpointFile(file: string, timeoutMs = defaultTimeoutMs): Promise<CheckpointResult> {
    const effectiveTimeoutMs = Math.max(10, timeoutMs);
    return new Promise((resolve, reject) => {
      const managed = ensureWorker();
      clearIdleTimer(managed);
      const id = ++reqSeq;
      const timer = setTimeout(() => {
        if (!managed.inflight.has(id)) return;
        terminateManaged(managed, new Error(`WAL 检查点超时（${effectiveTimeoutMs}ms）`));
      }, effectiveTimeoutMs);
      timer.unref?.();
      managed.inflight.set(id, { resolve, reject, timer });
      managed.worker.ref();
      try {
        managed.worker.postMessage({ id, file } satisfies CheckpointRequest);
      } catch (error) {
        managed.inflight.delete(id);
        clearTimeout(timer);
        if (managed.inflight.size === 0) scheduleIdleClose(managed);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  return { checkpointFile, closeCheckpointWorker };
}

const defaultClient = createCheckpointWorkerClient();

export function closeCheckpointWorker(force = false): void {
  defaultClient.closeCheckpointWorker(force);
}

export function checkpointFile(file: string, timeoutMs = CHECKPOINT_TIMEOUT_MS): Promise<CheckpointResult> {
  return defaultClient.checkpointFile(file, timeoutMs);
}
