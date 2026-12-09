// Dedicated Worker thread for aster-wick shadow live recording.
// Performs batched SQLite writes and 60s retention/disk maintenance completely off the main event loop.
// Spawned with `env: {}` (L207/L211) and never imports src/varlighter/*.
import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import {
  WICK_RECORDING_MAINTENANCE_MS,
  createWickRecordingWriter,
  openWickRecordingStore,
  validRecordingRetentionMs,
  type WickRecordingAck,
  type WickRecordingBatch,
  type WickRecordingStorageStatus,
} from './recording-store.ts';

export interface WickRecordingWorkerData {
  dbFile: string;
  retentionMs?: number;
  maxBytes?: number;
  minFreeBytes?: number;
}

export type WickRecordingWorkerRequest =
  | { type: 'batch'; batch: WickRecordingBatch }
  | { type: 'retention'; ms: number }
  | { type: 'close' };

export type WickRecordingWorkerReply =
  | { type: 'ack'; ack: WickRecordingAck }
  | { type: 'storage'; status: WickRecordingStorageStatus }
  | { type: 'log'; line: string };

const isWorkerJob = (data: unknown): data is WickRecordingWorkerData =>
  data !== null && typeof data === 'object' && typeof (data as WickRecordingWorkerData).dbFile === 'string';

if (!isMainThread && parentPort && isWorkerJob(workerData)) {
  const port = parentPort;
  const reply = (msg: WickRecordingWorkerReply) => port.postMessage(msg);
  const store = openWickRecordingStore(workerData.dbFile);
  const writer = createWickRecordingWriter(store, {
    retentionMs: validRecordingRetentionMs(workerData.retentionMs) ? workerData.retentionMs : undefined,
    maxBytes: typeof workerData.maxBytes === 'number' && workerData.maxBytes > 0 ? workerData.maxBytes : undefined,
    minFreeBytes: typeof workerData.minFreeBytes === 'number' && workerData.minFreeBytes >= 0 ? workerData.minFreeBytes : undefined,
    log: line => reply({ type: 'log', line }),
  });

  const runMaintain = () => {
    reply({ type: 'storage', status: writer.maintain(Date.now()) });
  };
  runMaintain();
  const timer = setInterval(runMaintain, WICK_RECORDING_MAINTENANCE_MS);

  port.on('message', (msg: WickRecordingWorkerRequest) => {
    if (msg.type === 'batch') {
      reply({ type: 'ack', ack: writer.writeBatch(msg.batch) });
      return;
    }
    if (msg.type === 'retention') {
      if (writer.setRetentionMs(msg.ms)) {
        reply({ type: 'storage', status: writer.maintain(Date.now()) });
      }
      return;
    }
    if (msg.type === 'close') {
      clearInterval(timer);
      try { store.close(); } catch { /* closing */ }
      port.close();
      process.exit(0);
    }
  });
}
