// Main-thread side of the cex-wick engine worker: spawns the worker, forwards page reads & numbered writes,
// pushes 250ms L205 snapshots (oil Binance + platform Bitget/Gate), and distinguishes drained exits from crashes.
import { Worker, type WorkerOptions } from 'node:worker_threads';
import type { SerializedLocalBlocked, WickClaimReason, WickClaimResult } from '../cex-wick/claims.ts';
import type { VenueSymbolKey } from '../cex-wick/types.ts';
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
} from '../cex-wick/worker-protocol.ts';

export interface WickWorkerLike {
  postMessage(message: unknown): void;
  on(event: 'message', listener: (message: unknown) => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
  on(event: 'exit', listener: (code: number) => void): unknown;
  terminate(): Promise<number>;
}

export type SpawnWickWorker = (data: WickWorkerData) => WickWorkerLike;

/** Old-generation heap cap of the worker: a leak ends the worker cleanly (handled as a crash), not the executor. */
export const WICK_WORKER_HEAP_MB = 384;

export function wickWorkerOptions(data: WickWorkerData, env: NodeJS.ProcessEnv = process.env): WorkerOptions {
  return {
    workerData: data,
    env: proxyEnvOnly(env),
    execArgv: [],
    resourceLimits: { maxOldGenerationSizeMb: WICK_WORKER_HEAP_MB },
  };
}

export const spawnWickWorker: SpawnWickWorker = data =>
  new Worker(new URL('../cex-wick/worker-main.ts', import.meta.url), wickWorkerOptions(data));

export interface WickWorkerExit {
  code: number;
  controlled: boolean;
  failedMessage: string | null;
  error: string | null;
  terminated: boolean;
}

export interface WickEngineThreadHooks {
  log(line: string): void;
  notify(category: 'cex-wick-fault' | 'cex-wick-progress', text: string): void;
  onReady?(): void;
}

export interface WickThreadClaims {
  decide(keys: readonly VenueSymbolKey[], reason: WickClaimReason): WickClaimResult;
  release(keys: readonly VenueSymbolKey[]): void;
  ready(forced: readonly VenueSymbolKey[]): void;
  localSnapshot(): { blocked: SerializedLocalBlocked; error: string | null };
}

export interface WickEngineThreadOptions {
  readTimeoutMs?: number;
  writeTimeoutMs?: number;
  controlTimeoutMs?: number;
  claims?: WickThreadClaims;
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
  new ContractError(503, 'result_unknown', `CEX 接针工作线程${detail}，本次操作结果未知，请按原请求号核对后再决定是否重试`);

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

  private pushL205Local(force: boolean): void {
    if (!this.claims || this.exitValue) return;
    let snapshot: { blocked: SerializedLocalBlocked; error: string | null };
    try {
      snapshot = this.claims.localSnapshot();
    } catch (cause) {
      snapshot = {
        blocked: { binance: [], gate: [], bitget: [] },
        error: cause instanceof Error ? cause.message.slice(0, 120) : '未知错误',
      };
    }
    const key = JSON.stringify(snapshot);
    const now = Date.now();
    if (!force && this.l205Last && this.l205Last.key === key && now - this.l205Last.sentAt < this.l205HeartbeatMs) return;
    this.l205Last = { key, sentAt: now };
    try {
      this.worker.postMessage({
        type: 'l205Local',
        seq: ++this.l205Seq,
        blocked: snapshot.blocked,
        error: snapshot.error,
      } satisfies WickWorkerRequest);
    } catch { /* worker exited */ }
  }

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
        try {
          this.claims?.ready(message.forcedClaims);
        } catch (cause) {
          this.hooks.log(`cex-wick: 接针占用初始化失败：${cause instanceof Error ? cause.message : cause}`);
        }
        try {
          this.hooks.onReady?.();
        } catch (cause) {
          this.hooks.log(`cex-wick: 工作线程就绪处理失败：${cause instanceof Error ? cause.message : cause}`);
        }
        this.markReady(true);
        return;
      case 'claim': {
        const result: WickClaimResult = this.claims
          ? this.claims.decide(message.keys, message.reason)
          : { granted: [], denied: message.keys.map(key => ({ key, reason: '当前身份不使用同账户占用裁决' })) };
        try {
          this.worker.postMessage({ type: 'claimReply', id: message.id, granted: result.granted, denied: result.denied } satisfies WickWorkerRequest);
        } catch { /* worker exited */ }
        this.pushL205Local(true);
        return;
      }
      case 'release':
        this.claims?.release(message.keys);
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
        try { this.hooks.log(message.line); } catch { /* ignore */ }
        return;
      case 'notify':
        try { this.hooks.notify(message.category, message.text); } catch { /* ignore */ }
        return;
      case 'failed':
        this.failedMessage = message.message;
        return;
    }
  }

  private onExit(code: number): void {
    if (this.exitValue) return;
    if (this.l205Timer) { clearInterval(this.l205Timer); this.l205Timer = null; }
    const controlled = !this.terminated && (code === WICK_WORKER_EXIT_DRAINED || code === WICK_WORKER_EXIT_FAILED);
    const exit: WickWorkerExit = {
      code,
      controlled,
      failedMessage: this.failedMessage,
      error: this.errorText,
      terminated: this.terminated,
    };
    this.exitValue = exit;
    this.markReady(false);
    for (const [id, call] of this.pending) {
      this.pending.delete(id);
      clearTimeout(call.timer);
      call.reject(call.kind === 'write'
        ? lostWrite(controlled ? '在应答前已退出' : '在应答前异常退出')
        : call.kind === 'control'
          ? new Error('CEX 接针工作线程在停机确认前已退出')
          : new ContractError(503, 'unavailable', 'CEX 接针工作线程已退出'));
    }
    this.markExited(exit);
  }

  private call<T>(op: WickWorkerOp, args: unknown[], kind: 'read' | 'write' | 'control', timeoutMs: number): Promise<T> {
    if (this.exitValue) {
      return Promise.reject(kind === 'write'
        ? lostWrite('已退出')
        : kind === 'control'
          ? new Error('CEX 接针工作线程已退出')
          : new ContractError(503, 'unavailable', 'CEX 接针工作线程已退出'));
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(kind === 'write'
          ? lostWrite('处理超时')
          : kind === 'control'
            ? new Error('等待 CEX 接针工作线程确认停用超时')
            : new ContractError(503, 'timeout', '读取 CEX 接针工作线程状态超时'));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer, kind });
      try {
        this.worker.postMessage({ type: 'call', id, op, args } satisfies WickWorkerRequest);
      } catch (cause) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(kind === 'write'
          ? lostWrite('发送请求失败')
          : new ContractError(503, 'unavailable', `发送到 CEX 接针工作线程失败：${cause instanceof Error ? cause.message : cause}`));
      }
    });
  }

  read<T = unknown>(op: WickWorkerRead, args: unknown[] = []): Promise<T> {
    return this.call(op, args, 'read', this.readTimeoutMs);
  }

  write<T = unknown>(op: WickWorkerWrite, args: unknown[] = []): Promise<T> {
    return this.call(op, args, 'write', this.writeTimeoutMs);
  }

  async tryBeginDeactivate(): Promise<{ ok: boolean; reasons: string[] }> {
    try {
      const ok = await this.call<boolean>('tryBeginDeactivate', [], 'control', this.controlTimeoutMs);
      if (ok) return { ok: true, reasons: [] };
      const reasons = this.mirrorValue?.deactivationBlockers ?? ['CEX 接针尚未停止或仍有未结清实盘状态'];
      return { ok: false, reasons };
    } catch (cause) {
      const reason = cause instanceof Error ? cause.message : String(cause);
      return { ok: false, reasons: this.mirrorValue?.deactivationBlockers.length ? this.mirrorValue.deactivationBlockers : [reason] };
    }
  }

  stop(): void {
    if (this.stopSent || this.exitValue) return;
    this.stopSent = true;
    try { this.worker.postMessage({ type: 'stop' } satisfies WickWorkerRequest); } catch { /* already gone */ }
  }

  async waitExit(waitMs: number): Promise<WickWorkerExit> {
    if (this.exitValue) return this.exitValue;
    this.stop();
    const timer = waitMs > 0
      ? new Promise<null>(resolve => { const t = setTimeout(() => resolve(null), waitMs); t.unref?.(); })
      : Promise.resolve(null);
    const done = await Promise.race([this.exited, timer]);
    if (done) return done;
    this.terminated = true;
    try { await this.worker.terminate(); } catch { /* ignore */ }
    return this.exited;
  }
}
