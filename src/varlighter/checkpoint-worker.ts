// 检查点需要可写的文件句柄。mode=rw 只开既有库，query_only 禁止本连接写业务表。
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';

type Checkpoint = { busy: number; log: number; checkpointed: number };
export function passiveCheckpoint(db: DatabaseSync): Checkpoint {
  const row = db.prepare('PRAGMA wal_checkpoint(PASSIVE)').get() as Checkpoint;
  return { busy: row.busy, log: row.log, checkpointed: row.checkpointed };
}

if (!isMainThread && parentPort && workerData?.type === 'dex-checkpoint') {
  const url = pathToFileURL(workerData.file);
  url.searchParams.set('mode', 'rw');
  const db = new DatabaseSync(url.href);
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=0');
    const start = performance.now(), result = passiveCheckpoint(db);
    parentPort.postMessage({ ...result, sqliteMs: performance.now() - start });
  } finally { db.close(); }
}

export function checkpointFile(file: string): Promise<Checkpoint & { sqliteMs: number }> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./checkpoint-worker.ts', import.meta.url), {
      workerData: { type: 'dex-checkpoint', file }, env: {}, execArgv: [],
    });
    let reply: (Checkpoint & { sqliteMs: number }) | undefined;
    let failure: Error | undefined;
    worker.once('message', result => { reply = result; });
    worker.once('error', err => { failure = err; });
    worker.once('exit', code => {
      if (code === 0 && reply) resolve(reply);
      else reject(failure ?? new Error(`WAL 检查点线程退出（code ${code}）`));
    });
  });
}
