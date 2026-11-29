// 逐笔一档录制的写库工作线程（docs/dexspread.md 第 30 节）：主线程每秒交来一批，这里一批一个事务写进 ticks.sqlite，并每分钟清理过期行。
// 不联网、不读环境变量（主线程以 env: {} 启动，L211）。
import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import { statfsSync } from 'node:fs';
import { dirname } from 'node:path';
import { createTickWriter, openTickStore, type TickAck, type TickBatch } from './tick-store.ts';

export interface TickWorkerData { tickFile: string }
export type TickWorkerRequest = { type: 'batch'; batch: TickBatch } | { type: 'close' };
export type TickWorkerReply = { type: 'ack'; ack: TickAck } | { type: 'log'; line: string };

const MAINTAIN_MS = 60_000;
const isJob = (data: unknown): data is TickWorkerData => data !== null && typeof data === 'object' && typeof (data as TickWorkerData).tickFile === 'string';

if (!isMainThread && parentPort && isJob(workerData)) {
  const port = parentPort, reply = (message: TickWorkerReply) => port.postMessage(message);
  const store = openTickStore(workerData.tickFile);
  const dir = dirname(workerData.tickFile);
  const writer = createTickWriter(store, line => reply({ type: 'log', line }), undefined, undefined,
    () => { try { const stat = statfsSync(dir); return Number(stat.bavail) * Number(stat.bsize); } catch { return null; } });
  writer.maintain(Date.now());
  const timer = setInterval(() => writer.maintain(Date.now()), MAINTAIN_MS);
  port.on('message', (message: TickWorkerRequest) => {
    if (message.type === 'batch') { reply({ type: 'ack', ack: writer.write(message.batch) }); return; }
    if (message.type === 'close') {
      clearInterval(timer);
      try { store.close(); } catch { /* 正在退出 */ }
      port.close();
      process.exit(0);
    }
  });
}
