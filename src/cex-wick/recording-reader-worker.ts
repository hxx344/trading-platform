// No engine imports, account context or writer initialization in this worker.
import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import { ContractError } from '../contracts.ts';
import {
  queryWickRecordingExport,
  queryWickRecordingSessions,
  queryWickRecordingSummary,
  type WickRecordingExportQuery,
} from './recording-store.ts';
import type { WickRecordingExportResult, WickRecordingSessionRow, WickRecordingSummary } from './types.ts';

export type RecordingQuery =
  | { type: 'summary'; hours: number }
  | { type: 'sessions'; limit: number }
  | { type: 'export'; query: WickRecordingExportQuery };

export type RecordingReply =
  | { ok: true; result: WickRecordingSummary | WickRecordingSessionRow[] | WickRecordingExportResult }
  | { ok: false; tooLarge: boolean };

function read(path: string, request: RecordingQuery, now: number): RecordingReply {
  try {
    const result = request.type === 'summary' ? queryWickRecordingSummary(path, request.hours, now)
      : request.type === 'sessions' ? queryWickRecordingSessions(path, request.limit)
        : queryWickRecordingExport(path, request.query);
    // Bound both structured cloning and the subsequent HTTP JSON response.
    if (Buffer.byteLength(JSON.stringify(result)) > 3 * 1024 * 1024) return { ok: false, tooLarge: true };
    return { ok: true, result };
  } catch (cause) {
    return { ok: false, tooLarge: cause instanceof ContractError && cause.status === 413 };
  }
}

if (!isMainThread && parentPort && workerData?.kind === 'wick-recording-reader' && typeof workerData.path === 'string') {
  const port = parentPort;
  port.on('message', ({ request, now }: { request: RecordingQuery; now: number }) => {
    port.postMessage(read(workerData.path, request, now));
  });
}
