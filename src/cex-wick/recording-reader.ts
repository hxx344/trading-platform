import { Worker } from 'node:worker_threads';
import { ContractError } from '../contracts.ts';
import type { RecordingQuery, RecordingReply } from './recording-reader-worker.ts';
import type { WickRecordingExportQuery } from './recording-store.ts';
import type { WickRecordingExportResult, WickRecordingSessionRow, WickRecordingSummary } from './types.ts';

const MAX_JOBS = 4;
const MAX_WAITERS = 8;
const IDLE_MS = 35_000;
const unavailable = () => new ContractError(503, 'recording_unavailable', '录制查询暂不可用，请稍后重试');
const busy = () => new ContractError(503, 'recording_busy', '录制查询繁忙，请稍后重试');

type Result = Extract<RecordingReply, { ok: true }>['result'];
type Waiter = (error: Error | null, result?: Result) => void;
interface Job {
  request: RecordingQuery;
  waiters: Set<Waiter>;
  timer: NodeJS.Timeout;
  started: number;
}

// One lazy reader per owner. Only one request is ever posted at a time. The queue,
// including the time spent waiting for an exiting worker, shares the HTTP deadline.
export class WickRecordingReader {
  private readonly path: string;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly jobs = new Map<string, Job>();
  private worker: Worker | null = null;
  private running: string | null = null;
  private retiring = false;
  private closed = false;
  private idle: NodeJS.Timeout | null = null;
  private summary: { key: string; result: Result; at: number } | null = null;

  constructor(path: string, now = Date.now, timeoutMs = 8_000) {
    this.path = path;
    this.now = now;
    this.timeoutMs = timeoutMs;
  }

  recordingSummary(hours: number, signal?: AbortSignal): Promise<WickRecordingSummary> {
    const h = Math.max(1, Math.min(720, Number.isFinite(hours) ? Math.round(hours) : 24));
    return this.read({ type: 'summary', hours: h }, signal) as Promise<WickRecordingSummary>;
  }

  recordingSessions(limit: number, signal?: AbortSignal): Promise<WickRecordingSessionRow[]> {
    const n = Math.max(1, Math.min(100, Number.isInteger(limit) ? limit : 50));
    return this.read({ type: 'sessions', limit: n }, signal) as Promise<WickRecordingSessionRow[]>;
  }

  recordingExport(query: WickRecordingExportQuery, signal?: AbortSignal): Promise<WickRecordingExportResult> {
    return this.read({ type: 'export', query }, signal) as Promise<WickRecordingExportResult>;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.summary = null;
    this.retire();
    for (const key of this.jobs.keys()) this.finish(key, unavailable());
  }

  private read(request: RecordingQuery, signal?: AbortSignal): Promise<Result> {
    if (this.closed || signal?.aborted) return Promise.reject(unavailable());
    const key = JSON.stringify(request);
    if (this.summary?.key === key && performance.now() - this.summary.at < 2_000) {
      return Promise.resolve(this.summary.result);
    }
    let job = this.jobs.get(key);
    if (!job) {
      if (this.jobs.size >= MAX_JOBS) return Promise.reject(busy());
      const timer = setTimeout(() => {
        if (this.running === key) this.retire();
        this.finish(key, new ContractError(503, 'recording_timeout', '录制查询超时，请缩小范围后重试'));
      }, this.timeoutMs);
      job = { request, waiters: new Set(), timer, started: 0 };
      this.jobs.set(key, job);
    }
    const waiters = job.waiters;
    // Each additional HTTP waiter serializes its own copy of a large response.
    if (waiters.size >= (request.type === 'export' ? 2 : MAX_WAITERS)) return Promise.reject(busy());
    return new Promise<Result>((resolve, reject) => {
      const done: Waiter = (error, result) => {
        signal?.removeEventListener('abort', abort);
        if (error) reject(error);
        else resolve(result!);
      };
      const abort = () => {
        waiters.delete(done);
        done(unavailable());
        // A running read may still be shared by a subsequent refresh. Never
        // restart a thread per disconnected client or cancel another waiter.
        if (!waiters.size && this.running !== key) this.finish(key, unavailable());
      };
      waiters.add(done);
      signal?.addEventListener('abort', abort, { once: true });
      this.pump();
    });
  }

  private finish(key: string, error: Error | null, result?: Result): void {
    const job = this.jobs.get(key);
    if (!job) return;
    this.jobs.delete(key);
    clearTimeout(job.timer);
    if (this.running === key) this.running = null;
    if (job.request.type === 'summary' && result) this.summary = { key, result, at: job.started };
    for (const done of job.waiters) done(error, result);
    this.pump();
  }

  private retire(): void {
    if (this.idle) clearTimeout(this.idle);
    this.idle = null;
    if (!this.worker || this.retiring) return;
    // terminate() may wait for native SQLite. Do not spawn a replacement until exit.
    this.retiring = true;
    void this.worker.terminate().catch(() => undefined);
  }

  private pump(): void {
    if (this.closed || this.retiring || this.running !== null) return;
    if (this.idle) clearTimeout(this.idle);
    const next = this.jobs.entries().next().value;
    if (!next) {
      this.worker?.unref();
      if (this.worker) this.idle = setTimeout(() => this.retire(), IDLE_MS).unref();
      return;
    }
    const [key, job] = next;
    this.running = key;
    try {
      if (!this.worker) this.start();
      this.worker!.ref();
      job.started = performance.now();
      this.worker!.postMessage({ request: job.request, now: this.now() });
    } catch {
      this.retire();
      this.finish(key, unavailable());
    }
  }

  private start(): void {
    const worker = new Worker(new URL('./recording-reader-worker.ts', import.meta.url), {
      workerData: { kind: 'wick-recording-reader', path: this.path },
      env: {},
      execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: 128 },
    });
    this.worker = worker;
    worker.on('message', (reply: RecordingReply) => {
      if (this.retiring || this.running === null) return;
      if (reply.ok) this.finish(this.running, null, reply.result);
      else this.finish(this.running, reply.tooLarge
        ? new ContractError(413, 'recording_too_large', '录制结果过大，请减小 limit 或缩小筛选范围')
        : unavailable());
    });
    const fail = () => {
      this.retire();
      if (this.running !== null) this.finish(this.running, unavailable());
    };
    worker.once('error', fail);
    worker.once('messageerror', fail);
    worker.once('exit', () => {
      this.worker = null;
      this.retiring = false;
      if (this.running !== null) this.finish(this.running, unavailable());
      else this.pump();
    });
  }
}
