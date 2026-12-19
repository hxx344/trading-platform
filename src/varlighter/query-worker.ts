// DEX 价差查询与离线计算共用的 Worker 生命周期管理与 Epoch 缓存。
// 注意：调用方必须把字面量 `new Worker(new URL('./...-worker.ts', import.meta.url), isolatedWorkerOptions(job))` 留在业务文件内，
// 以满足 test/architecture.test.ts 与 component-digests.mjs 对静态 Worker 入口的扫描守卫。
import type { Worker, WorkerOptions } from 'node:worker_threads';
import { VarLighterError } from './errors.ts';

/** 隔离主线程环境变量与执行参数的 Worker 构造选项。 */
export const isolatedWorkerOptions = (workerData: unknown): WorkerOptions => ({
  workerData,
  env: {},
  execArgv: [],
  resourceLimits: { maxOldGenerationSizeMb: 256 },
});

export const DEFAULT_GATE_QUEUE_TIMEOUT_MS = 10_000;

export interface ConcurrencyGateOptions {
  queueTimeoutMs?: number;
}

export interface ConcurrencyRunOptions {
  signal?: AbortSignal;
  queueTimeoutMs?: number;
}

/** 轻量并发闸门：限制同时运行的离线查询/重放 Worker 数量，避免多 Isolate 并发撑爆内存；支持取消与排队超时，避免调用方超时后继续起僵尸 Worker。 */
export function createConcurrencyGate(limit: number, gateOptions?: ConcurrencyGateOptions) {
  const cap = Math.max(1, Math.trunc(limit));
  const defaultQueueTimeoutMs = gateOptions?.queueTimeoutMs ?? DEFAULT_GATE_QUEUE_TIMEOUT_MS;
  let active = 0;
  const waiters: Array<{ wake: () => void; cancelled: boolean }> = [];
  const release = (): void => {
    while (waiters.length > 0) {
      const next = waiters.shift()!;
      if (!next.cancelled) {
        next.wake();
        return;
      }
    }
    active--;
  };
  return async function run<T>(task: () => Promise<T>, runOptions?: ConcurrencyRunOptions): Promise<T> {
    const signal = runOptions?.signal;
    const timeoutMs = runOptions?.queueTimeoutMs ?? defaultQueueTimeoutMs;
    if (signal?.aborted) {
      throw new VarLighterError(504, 'history_aborted', '历史查询已取消');
    }
    if (active >= cap) {
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const entry = {
          cancelled: false,
          wake() {
            if (settled) return;
            settled = true;
            cleanup();
            resolve();
          },
        };
        const cancel = (error: Error) => {
          if (settled) return;
          settled = true;
          entry.cancelled = true;
          const idx = waiters.indexOf(entry);
          if (idx >= 0) waiters.splice(idx, 1);
          cleanup();
          reject(error);
        };
        const onAbort = () => cancel(new VarLighterError(504, 'history_aborted', '历史查询已取消'));
        const timer = Number.isFinite(timeoutMs) && timeoutMs > 0
          ? setTimeout(() => cancel(new VarLighterError(504, 'history_queue_timeout', '历史查询排队超时，请稍后重试')), timeoutMs)
          : null;
        timer?.unref?.();
        const cleanup = () => {
          if (timer) clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        waiters.push(entry);
      });
    } else {
      active++;
    }
    try {
      if (signal?.aborted) {
        throw new VarLighterError(504, 'history_aborted', '历史查询已取消');
      }
      return await task();
    } finally {
      release();
    }
  };
}

export interface ManagedWorkerOptions {
  timeoutMs: number;
  unref?: boolean;
  track?: Set<Worker>;
  onStart?: (worker: Worker) => void;
  onFinish?: (worker: Worker) => void;
  onError?: (error: unknown) => unknown;
  onTimeout?: () => unknown;
  onIncomplete: () => unknown;
}

/** 托管单个查询/回测 Worker 的超时终止、活跃集合追踪与 message/error/exit 收敛。 */
export function runManagedWorker<T>(worker: Worker, options: ManagedWorkerOptions): Promise<T> {
  const { timeoutMs, unref = false, track, onStart, onFinish, onError, onTimeout, onIncomplete } = options;
  track?.add(worker);
  onStart?.(worker);
  return new Promise<T>((resolve, reject) => {
    let result: T | undefined, timedOut = false, settled = false;
    const finish = () => {
      if (settled) return false;
      settled = true;
      clearTimeout(timer);
      track?.delete(worker);
      onFinish?.(worker);
      return true;
    };
    const timer = setTimeout(() => { timedOut = true; void worker.terminate(); }, timeoutMs);
    if (unref) timer.unref?.();
    worker.once('message', msg => { result = msg as T; });
    worker.once('error', error => { if (finish()) reject(onError ? onError(error) : error); });
    worker.once('exit', code => {
      if (!finish()) return;
      if (timedOut) reject((onTimeout ?? onIncomplete)());
      else if (code === 0 && result) resolve(result);
      else reject(onIncomplete());
    });
  });
}

export interface HistoryWindowBounds { firstSampleAt: number | null; firstInRangeAt: number | null; nextAt: number | null }

/** 历史重放只在窗口完全相同时共用在途查询，完成后才有样本边界可供滑动窗口复用。 */
export class HistoryWindowCache<T> {
  private readonly entries = new Map<string, { key: string; from: number; expires: number; value: T }>();
  private readonly inflight = new Map<string, { key: string; promise: Promise<T> }>();
  private pending = 0;
  private readonly maxEntries: number;
  private readonly maxTtlMs: number;

  constructor(maxEntries: number, maxTtlMs: number) { this.maxEntries = maxEntries; this.maxTtlMs = maxTtlMs; }

  get(id: string, from: number, time: number): T | undefined {
    const hit = this.entries.get(id);
    return hit && from >= hit.from && time <= hit.expires ? hit.value : undefined;
  }

  set(id: string, key: string, from: number, span: number, windowMs: number, time: number, bounds: HistoryWindowBounds, value: T): T {
    // 同一配对不同窗口可能并行完成，较早的结果只返回给原读者。
    if ((this.entries.get(id)?.from ?? -Infinity) > from) return value;
    const expires = Math.min(
      (bounds.firstSampleAt ?? Infinity) + span + windowMs,
      (bounds.firstInRangeAt ?? Infinity) + span,
      bounds.nextAt !== null ? bounds.nextAt - 1 : Infinity,
      time + this.maxTtlMs,
    );
    if (!this.entries.has(id) && this.entries.size >= this.maxEntries) this.entries.delete(this.entries.keys().next().value!);
    this.entries.set(id, { key, from, expires, value });
    return value;
  }

  deleteByKey(key: string): void {
    this.deleteByKeys(new Set([key]));
  }

  deleteByKeys(keys: ReadonlySet<string>): void {
    for (const [id, entry] of this.entries) if (keys.has(entry.key)) this.entries.delete(id);
    for (const [id, active] of this.inflight) if (keys.has(active.key)) this.inflight.delete(id);
  }

  clear(): void { this.entries.clear(); this.inflight.clear(); }

  runInflight(id: string, key: string, from: number, time: number, factory: () => Promise<T>): Promise<T> {
    const windowId = JSON.stringify([id, from, time]);
    const active = this.inflight.get(windowId);
    if (active) return active.promise;
    // 精确到毫秒后，密集刷新不能无限排队。失效只解除复用，旧任务退出前仍占名额。
    if (this.pending >= this.maxEntries) return Promise.reject(new VarLighterError(503, 'history_busy', '历史查询繁忙，请稍后重试'));
    const promise = factory().finally(() => {
      this.pending--;
      if (this.inflight.get(windowId)?.promise === promise) this.inflight.delete(windowId);
    });
    this.pending++;
    this.inflight.set(windowId, { key, promise });
    return promise;
  }
}

/** 带 Epoch 失效与 TTL 的有界视图缓存（写满整体清空，与原剥头皮遥测/收益缓存语义一致）。 */
export class EpochTtlCache<T> {
  private epoch = 0;
  private readonly entries = new Map<string, { at: number; epoch: number; value: T }>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;

  constructor(ttlMs: number, maxEntries: number) { this.ttlMs = ttlMs; this.maxEntries = maxEntries; }

  bump(): void { this.epoch++; }

  get(key: string, time: number): T | undefined {
    const hit = this.entries.get(key);
    return hit && hit.epoch === this.epoch && time >= hit.at && time - hit.at <= this.ttlMs ? hit.value : undefined;
  }

  set(key: string, time: number, value: T): T {
    if (this.entries.size >= this.maxEntries) this.entries.clear();
    this.entries.set(key, { at: time, epoch: this.epoch, value });
    return value;
  }
}
