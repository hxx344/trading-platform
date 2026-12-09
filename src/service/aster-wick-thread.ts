// Main-thread side of the aster-wick engine worker (docs/aster-wick.md section 18): spawns the worker, forwards page
// reads and numbered writes as request/reply pairs, keeps the state mirror that the executor's synchronous interfaces
// read, and reports how the worker ended so the manager can tell a drained exit from a crash.
import { Worker, type WorkerOptions } from 'node:worker_threads';
import type { WickClaimReason, WickClaimResult } from '../aster-wick/claims.ts';
import { ContractError } from '../contracts.ts';
import { proxyEnvOnly } from '../live/proxy-env.ts';
import {
  WICK_WORKER_EXIT_DRAINED,
  WICK_WORKER_EXIT_FAILED,
  fromWorkerError,
  isWickWorkerMessage,
  type WickWorkerData,
  type WickWorkerMirror,
  type WickWorkerOp,
  type WickWorkerRead,
  type WickWorkerRequest,
  type WickWorkerWrite,
} from '../aster-wick/worker-protocol.ts';

export interface WickWorkerLike {
  postMessage(message: unknown): void;
  on(event: 'message', listener: (message: unknown) => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
  on(event: 'exit', listener: (code: number) => void): unknown;
  terminate(): Promise<number>;
}

export type SpawnWickWorker = (data: WickWorkerData) => WickWorkerLike;

/** Old-generation heap cap of the worker: a leak there ends the worker (handled as a crash), not the executor. */
export const WICK_WORKER_HEAP_MB = 384;

export function wickWorkerOptions(data: WickWorkerData, env: NodeJS.ProcessEnv = process.env): WorkerOptions {
  return {
    workerData: data,
    // Only the proxy variables (L211): the worker's REST and WebSocket traffic leaves through the same proxy and exit IP
    // as the rest of the executor; credentials travel in workerData alone.
    env: proxyEnvOnly(env),
    execArgv: [],
    resourceLimits: { maxOldGenerationSizeMb: WICK_WORKER_HEAP_MB },
  };
}

export const spawnWickWorker: SpawnWickWorker = data => new Worker(new URL('../aster-wick/worker-main.ts', import.meta.url), wickWorkerOptions(data));

export interface WickWorkerExit {
  code: number;
  /** The engine drained (orders cancelled, store closed) before the worker ended. */
  controlled: boolean;
  /** Why the engine failed to start or run, when it reported one before a controlled exit. */
  failedMessage: string | null;
  /** Uncaught error or resource-limit error from the worker, if any. */
  error: string | null;
  /** The worker did not exit in time and was terminated. */
  terminated: boolean;
}

export interface WickEngineThreadHooks {
  log(line: string): void;
  notify(category: 'aster-wick-fault' | 'aster-wick-progress', text: string): void;
  /** The worker's Aster budget started a rate-limit cooldown until `until` (epoch ms). */
  cooldown?(until: number, reason: string): void;
  /** Runs synchronously while the `ready` message is handled, right after `claims.ready` (docs/aster-wick.md 22.2 item 6). */
  onReady?(): void;
}

/** The main thread's L205 arbiter as the bridge uses it (oil identity only, docs/aster-wick.md 22). */
export interface WickThreadClaims {
  decide(symbols: readonly string[], reason: WickClaimReason): WickClaimResult;
  release(symbols: readonly string[]): void;
  ready(forced: readonly string[]): void;
  localSnapshot(): { blocked: [string, string][]; error: string | null };
}

export interface WickEngineThreadOptions {
  /** Page reads answer 503 after this. */
  readTimeoutMs?: number;
  /** A numbered write without an answer after this is reported as an unknown outcome (L204). */
  writeTimeoutMs?: number;
  /** tryBeginDeactivate without an answer after this counts as refused. */
  controlTimeoutMs?: number;
  /** The arbiter, for an engine on the shared oil Binance account; its local L205 reading is pushed to the worker. */
  claims?: WickThreadClaims;
  /** Local L205 reading interval (default 250 ms); an unchanged reading still goes out every `l205HeartbeatMs` (1 s). */
  l205PushMs?: number;
  l205HeartbeatMs?: number;
}

interface PendingCall {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
  kind: 'read' | 'write' | 'control';
}

const lostWrite = (detail: string): ContractError =>
  new ContractError(503, 'result_unknown', `Aster 接针工作线程${detail}，本次操作结果未知，请按原请求号核对后再决定是否重试`);

export class WickEngineThread {
  readonly ready: Promise<boolean>;
  readonly exited: Promise<WickWorkerExit>;
  private readonly worker: WickWorkerLike;
  private readonly hooks: WickEngineThreadHooks;
  private readonly readTimeoutMs: number;
  private readonly writeTimeoutMs: number;
  private readonly controlTimeoutMs: number;
  private readonly pending = new Map<number, PendingCall>();
  private nextId = 1;
  private mirrorValue: WickWorkerMirror | null = null;
  private failedMessage: string | null = null;
  private errorText: string | null = null;
  private exitValue: WickWorkerExit | null = null;
  private stopSent = false;
  private terminated = false;
  private markReady!: (ok: boolean) => void;
  private markExited!: (exit: WickWorkerExit) => void;
  private readonly claims: WickThreadClaims | null;
  private readonly l205HeartbeatMs: number;
  private l205Timer: ReturnType<typeof setInterval> | null = null;
  private l205Seq = 0;
  private l205Last: { key: string; sentAt: number } | null = null;

  constructor(worker: WickWorkerLike, hooks: WickEngineThreadHooks, options: WickEngineThreadOptions = {}) {
    this.worker = worker;
    this.hooks = hooks;
    this.readTimeoutMs = options.readTimeoutMs ?? 10_000;
    this.writeTimeoutMs = options.writeTimeoutMs ?? 120_000;
    this.controlTimeoutMs = options.controlTimeoutMs ?? 10_000;
    this.ready = new Promise(resolve => { this.markReady = resolve; });
    this.exited = new Promise(resolve => { this.markExited = resolve; });
    worker.on('message', message => this.onMessage(message));
    worker.on('error', error => {
      this.errorText = (error instanceof Error ? error.message : String(error)).replace(/[\u0000-\u001f\u007f]+/g, ' ').slice(0, 200);
    });
    worker.on('exit', code => this.onExit(code));
    this.claims = options.claims ?? null;
    this.l205HeartbeatMs = options.l205HeartbeatMs ?? 1_000;
    if (this.claims) {
      this.pushL205Local(true);
      this.l205Timer = setInterval(() => this.pushL205Local(false), options.l205PushMs ?? 250);
      this.l205Timer.unref?.();
    }
  }

  /**
   * Reads the local L205 state of the shared account and pushes it when it changed, or as a heartbeat (22.2 item 5).
   * The worker stops quoting when no push arrives for 3 s.
   */
  private pushL205Local(force: boolean): void {
    if (!this.claims || this.exitValue) return;
    let snapshot: { blocked: [string, string][]; error: string | null };
    try {
      snapshot = this.claims.localSnapshot();
    } catch (cause) {
      snapshot = { blocked: [], error: cause instanceof Error ? cause.message.slice(0, 120) : '未知错误' };
    }
    const key = JSON.stringify(snapshot);
    const now = Date.now();
    if (!force && this.l205Last && this.l205Last.key === key && now - this.l205Last.sentAt < this.l205HeartbeatMs) return;
    this.l205Last = { key, sentAt: now };
    try {
      this.worker.postMessage({ type: 'l205Local', seq: ++this.l205Seq, at: now, blocked: snapshot.blocked, error: snapshot.error } satisfies WickWorkerRequest);
    } catch { /* the worker is gone; exit follows */ }
  }

  /** The latest state the worker pushed; null before its first push. */
  get mirror(): WickWorkerMirror | null { return this.mirrorValue; }
  get hasExited(): boolean { return this.exitValue !== null; }

  private onMessage(message: unknown): void {
    if (!isWickWorkerMessage(message)) return;
    switch (message.type) {
      case 'mirror':
        this.mirrorValue = message.mirror;
        return;
      case 'ready':
        this.mirrorValue = message.mirror;
        // Claims and the manager's stage change in this one synchronous step (22.2 item 6).
        try { this.claims?.ready(message.forcedClaims); } catch (cause) { this.hooks.log(`aster-wick: 接针占用初始化失败：${cause instanceof Error ? cause.message : cause}`); }
        try { this.hooks.onReady?.(); } catch (cause) { this.hooks.log(`aster-wick: 工作线程就绪处理失败：${cause instanceof Error ? cause.message : cause}`); }
        this.markReady(true);
        return;
      case 'claim': {
        const result: WickClaimResult = this.claims
          ? this.claims.decide(message.symbols, message.reason)
          : { granted: [], denied: message.symbols.map(symbol => ({ symbol, reason: '当前身份不使用同账户占用裁决' })) };
        try {
          this.worker.postMessage({ type: 'claimReply', id: message.id, granted: result.granted, denied: result.denied } satisfies WickWorkerRequest);
        } catch { /* the worker is gone: what was granted stays held (frozen) until the crash handling shrinks it */ }
        this.pushL205Local(true);
        return;
      }
      case 'release':
        this.claims?.release(message.symbols);
        return;
      case 'reply': {
        const call = this.pending.get(message.id);
        if (!call) return;
        this.pending.delete(message.id);
        clearTimeout(call.timer);
        if (message.ok) call.resolve(message.value);
        else call.reject(fromWorkerError(message.error));
        return;
      }
      case 'log':
        try { this.hooks.log(message.line); } catch { /* logging never breaks the bridge */ }
        return;
      case 'notify':
        try { this.hooks.notify(message.category, message.text); } catch { /* notification failure never blocks */ }
        return;
      case 'failed':
        this.failedMessage = message.message;
        return;
      case 'cooldown':
        try { this.hooks.cooldown?.(message.until, message.reason); } catch { /* best effort */ }
        return;
    }
  }

  private onExit(code: number): void {
    if (this.exitValue) return;
    if (this.l205Timer) {
      clearInterval(this.l205Timer);
      this.l205Timer = null;
    }
    const controlled = !this.terminated && (code === WICK_WORKER_EXIT_DRAINED || code === WICK_WORKER_EXIT_FAILED);
    this.exitValue = {
      code,
      controlled,
      failedMessage: code === WICK_WORKER_EXIT_FAILED ? (this.failedMessage ?? 'Aster 接针初始化或运行失败') : null,
      error: this.errorText,
      terminated: this.terminated,
    };
    for (const [id, call] of this.pending) {
      this.pending.delete(id);
      clearTimeout(call.timer);
      call.reject(call.kind === 'write'
        ? lostWrite('在应答前退出')
        : new ContractError(503, 'unavailable', 'Aster 接针工作线程已退出，请稍候刷新'));
    }
    this.markReady(false);
    this.markExited(this.exitValue);
  }

  private call(op: WickWorkerOp, args: unknown[], kind: PendingCall['kind']): Promise<unknown> {
    if (this.exitValue || this.stopSent) {
      return Promise.reject(new ContractError(503, kind === 'write' ? 'stopping' : 'unavailable', 'Aster 接针正在停止或已停止，暂不受理新请求'));
    }
    const id = this.nextId++;
    const timeoutMs = kind === 'read' ? this.readTimeoutMs : kind === 'write' ? this.writeTimeoutMs : this.controlTimeoutMs;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return;
        reject(kind === 'write'
          ? lostWrite(`在 ${Math.round(timeoutMs / 1000)} 秒内未应答`)
          : new ContractError(503, 'unavailable', 'Aster 接针工作线程未及时应答，请稍后重试'));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer, kind });
      try {
        this.worker.postMessage({ type: 'call', id, op, args } satisfies WickWorkerRequest);
      } catch (cause) {
        this.pending.delete(id);
        clearTimeout(timer);
        // postMessage refusing to clone the arguments proves nothing reached the worker.
        reject(new ContractError(500, 'unavailable', `请求无法发送到 Aster 接针工作线程：${cause instanceof Error ? cause.message.slice(0, 120) : '未知错误'}`));
      }
    });
  }

  read(op: WickWorkerRead, args: unknown[]): Promise<unknown> {
    return this.call(op, args, 'read');
  }

  write(op: WickWorkerWrite, args: unknown[]): Promise<unknown> {
    return this.call(op, args, 'write');
  }

  /** The engine's atomic check-and-fence, run on the worker; any failure to answer counts as refused. */
  async tryBeginDeactivate(): Promise<{ ok: true } | { ok: false; reasons: string[] }> {
    try {
      const value = await this.call('tryBeginDeactivate', [], 'control') as { ok?: unknown; reasons?: unknown };
      if (value?.ok === true) return { ok: true };
      const reasons = Array.isArray(value?.reasons) ? value.reasons.filter((r): r is string => typeof r === 'string') : [];
      return { ok: false, reasons: reasons.length ? reasons : ['Aster 接针当前不能停用'] };
    } catch (cause) {
      return { ok: false, reasons: [cause instanceof Error ? cause.message : 'Aster 接针工作线程未应答'] };
    }
  }

  /** Copies the main thread's rate-limit cooldown to the worker's Aster budget. */
  cooldown(until: number, reason: string): void {
    if (this.exitValue) return;
    try { this.worker.postMessage({ type: 'cooldown', until, reason } satisfies WickWorkerRequest); } catch { /* the worker is gone */ }
  }

  /** Asks the engine to drain and the worker to exit; idempotent. */
  stop(): void {
    if (this.stopSent || this.exitValue) return;
    this.stopSent = true;
    try { this.worker.postMessage({ type: 'stop' } satisfies WickWorkerRequest); } catch { /* the worker is gone; exit follows */ }
  }

  /** Waits for the worker to end; terminates it after `timeoutMs` (that exit then counts as uncontrolled). */
  async waitExit(timeoutMs: number): Promise<WickWorkerExit> {
    if (this.exitValue) return this.exitValue;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = await Promise.race([
      this.exited.then(() => false),
      new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(true), timeoutMs); }),
    ]);
    clearTimeout(timer);
    if (timedOut && !this.exitValue) {
      this.terminated = true;
      try { await this.worker.terminate(); } catch { /* exit event still follows */ }
    }
    return this.exited;
  }
}
