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
let sharedWorker: Worker | null = null;
let sharedIdleTimer: ReturnType<typeof setTimeout> | null = null;
let reqSeq = 0;
const inflight = new Map<number, { resolve: (res: CheckpointResult) => void; reject: (err: Error) => void }>();

function clearIdleTimer(): void {
  if (sharedIdleTimer) { clearTimeout(sharedIdleTimer); sharedIdleTimer = null; }
}

function scheduleIdleClose(): void {
  clearIdleTimer();
  if (!sharedWorker || inflight.size > 0) return;
  sharedWorker.unref();
  sharedIdleTimer = setTimeout(() => {
    sharedIdleTimer = null;
    if (sharedWorker && inflight.size === 0) closeCheckpointWorker();
  }, CHECKPOINT_WORKER_IDLE_MS);
  sharedIdleTimer.unref?.();
}

function rejectAllInflight(err: Error): void {
  for (const entry of inflight.values()) entry.reject(err);
  inflight.clear();
}

function ensureWorker(): Worker {
  if (sharedWorker) return sharedWorker;
  const w = new Worker(new URL('./checkpoint-worker.ts', import.meta.url), {
    workerData: { type: 'dex-checkpoint' },
    env: {},
    execArgv: [],
    resourceLimits: { maxOldGenerationSizeMb: 64 },
  });
  let lastError: Error | undefined;
  sharedWorker = w;
  w.on('message', (reply: CheckpointReply) => {
    const entry = inflight.get(reply.id);
    if (!entry) return;
    inflight.delete(reply.id);
    if (reply.ok) entry.resolve(reply.result);
    else entry.reject(new Error(reply.message));
    if (inflight.size === 0) scheduleIdleClose();
  });
  w.on('error', err => { lastError = err; });
  w.on('exit', code => {
    if (sharedWorker === w) { sharedWorker = null; clearIdleTimer(); }
    if (inflight.size > 0) rejectAllInflight(lastError ?? new Error(`WAL 检查点线程退出（code ${code}）`));
  });
  return w;
}

export function closeCheckpointWorker(): void {
  clearIdleTimer();
  const w = sharedWorker;
  sharedWorker = null;
  if (w) void w.terminate();
  if (inflight.size > 0) rejectAllInflight(new Error('WAL 检查点线程已关闭'));
}

export function checkpointFile(file: string): Promise<CheckpointResult> {
  return new Promise((resolve, reject) => {
    clearIdleTimer();
    const w = ensureWorker();
    const id = ++reqSeq;
    inflight.set(id, { resolve, reject });
    w.ref();
    try {
      w.postMessage({ id, file } satisfies CheckpointRequest);
    } catch (error) {
      inflight.delete(id);
      if (inflight.size === 0) scheduleIdleClose();
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
}
