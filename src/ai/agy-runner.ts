// Shared headless agy CLI runner and process-level FIFO execution gate (LESSONS L206 / L211).
// Used by both Bybit options AI proposals and the platform-wide daily AI report: strict environment
// allowlist (never inheriting trading secrets), isolated workdir per caller, one prompt over stdin,
// strict toolPermission, bounded output capture, process-group cleanup, and anySignal timeout composition.
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { anySignal } from '../any-signal.mjs';

export type AiEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export const AI_EFFORTS: readonly AiEffort[] = ['low', 'medium', 'high', 'xhigh', 'max'];
export const MODEL_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,79}$/;

export type AiRunFailureKind = 'auth_expired' | 'not_found' | 'timeout' | 'cancelled' | 'output_limit' | 'invalid_output' | 'exec_error';

export interface AiRunRequest {
  runId: string;
  prompt: string;
  schema: Record<string, unknown>;
  timeoutMs: number;
  model?: string | null;
  effort?: AiEffort | null;
  signal: AbortSignal;
}

export interface AiRunSuccess {
  ok: true;
  output: unknown;
  conversationId?: string;
  durationMs: number;
  usage?: Record<string, number>;
}

export interface AiRunFailure {
  ok: false;
  kind: AiRunFailureKind;
  message: string;
  durationMs: number;
}

export type AiRunResult = AiRunSuccess | AiRunFailure;

export interface AiRunner {
  readonly provider: string;
  readonly bin: string;
  run(request: AiRunRequest): Promise<AiRunResult>;
}

export const MAX_STDOUT_BYTES = 256 * 1024;
export const MAX_STDERR_BYTES = 64 * 1024;
export const MAX_PROMPT_BYTES = 96 * 1024;
const KILL_GRACE_MS = 3_000;
const POST_KILL_SETTLE_MS = 1_500;
const DEFAULT_TIMEOUT_MS = 120_000;

function normalizeTimeoutMs(timeoutMs: number): number {
  return Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS;
}

const SAFE_ENV_KEYS = [
  'PATH',
  'HOME',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
  'XDG_CACHE_HOME',
  'TMPDIR',
  'TEMP',
  'TMP',
  'LANG',
  'LC_ALL',
  'TZ',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'SSL_CERT_FILE',
  'NODE_EXTRA_CA_CERTS',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'SystemRoot',
  'ComSpec',
] as const;

const AUTH_EXPIRED_RE = /authentication required|not authenticated|please sign in|login required|credentials?\s+(?:expired|missing|not found|invalid)|invalid_grant|unauthenticated|code["':\s]+-32000/i;

/** Builds a minimal allowlisted environment for the child process so parent secrets never leak via env inheritance. */
export function buildSafeChildEnv(source: Readonly<Record<string, string | undefined>> = process.env, homeOverride?: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of SAFE_ENV_KEYS) {
    const value = source[key];
    if (typeof value === 'string' && value.length > 0) env[key] = value;
  }
  const customHome = homeOverride?.trim() || source.TP_AI_HOME?.trim() || source.TP_OPTIONS_AI_HOME?.trim();
  if (customHome) {
    env.HOME = customHome;
    if (process.platform === 'win32') env.USERPROFILE = customHome;
  }
  return env;
}

export function isAuthExpiredMessage(text: string): boolean {
  return AUTH_EXPIRED_RE.test(text);
}

/** A single user event must produce one terminal result. Progress events may echo private inputs. */
export function parseAgyStreamResult(stdout: string, stderr: string): { ok: true; output: unknown; conversationId?: string; usage?: Record<string, number> } | { ok: false; kind: AiRunFailureKind; message: string } {
  let envelope: Record<string, unknown> | undefined;
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue;
    let frame: unknown;
    try { frame = JSON.parse(line); }
    catch { return { ok: false, kind: 'invalid_output', message: 'agy 返回的事件不是有效 JSON' }; }
    if (!frame || typeof frame !== 'object' || !('event' in frame) || typeof frame.event !== 'string' || envelope) {
      return { ok: false, kind: 'invalid_output', message: 'agy 事件格式或顺序有误' };
    }
    if (frame.event !== 'result') continue;
    if (!('result' in frame) || !frame.result || typeof frame.result !== 'object' || Array.isArray(frame.result)) {
      return { ok: false, kind: 'invalid_output', message: 'agy 最终结果格式有误' };
    }
    envelope = frame.result as Record<string, unknown>;
  }
  if (!envelope) {
    if (isAuthExpiredMessage(stderr)) return { ok: false, kind: 'auth_expired', message: 'agy 凭据已过期或未登录' };
    return { ok: false, kind: 'invalid_output', message: 'agy 未返回最终结果' };
  }
  const status = typeof envelope.status === 'string' ? envelope.status.toUpperCase() : '';
  const errorText = typeof envelope.error === 'string' ? envelope.error.trim() : '';
  if (status !== 'SUCCESS') {
    const detail = errorText || stderr.trim() || (status ? `状态 ${status}` : '未返回 SUCCESS');
    if (isAuthExpiredMessage(detail)) return { ok: false, kind: 'auth_expired', message: 'agy 凭据已过期或未登录' };
    if (status === 'CANCELED' || status === 'INTERRUPTED') return { ok: false, kind: 'cancelled', message: 'agy 运行被中断' };
    return { ok: false, kind: 'exec_error', message: 'agy 分析未成功完成' };
  }
  let output: unknown = envelope.structured_output;
  if (output == null && typeof envelope.response === 'string' && envelope.response.trim()) {
    try { output = JSON.parse(envelope.response.trim()); }
    catch { return { ok: false, kind: 'invalid_output', message: 'agy response 字段不是合法 JSON' }; }
  }
  if (output === undefined || output === null || typeof output !== 'object' || Array.isArray(output)) {
    return { ok: false, kind: 'invalid_output', message: 'agy 未返回 structured_output 对象' };
  }
  const conversationId = typeof envelope.conversation_id === 'string' && envelope.conversation_id ? envelope.conversation_id : undefined;
  const usage = typeof envelope.usage === 'object' && envelope.usage !== null && !Array.isArray(envelope.usage)
    ? Object.fromEntries(Object.entries(envelope.usage as Record<string, unknown>).filter(([, v]) => typeof v === 'number' && Number.isFinite(v)) as [string, number][])
    : undefined;
  return { ok: true, output, ...(conversationId ? { conversationId } : {}), ...(usage ? { usage } : {}) };
}

function terminateChild(child: ChildProcessWithoutNullStreams, onForceSettled: () => void): () => void {
  const pid = child.pid;
  try { child.stdin.destroy(); } catch { /* ignore */ }
  const killWinTree = () => {
    try {
      const killer = spawn('taskkill', ['/T', '/F', '/PID', String(pid)], {
        shell: false,
        stdio: 'ignore',
        windowsHide: true,
      });
      killer.on('error', () => { /* best effort */ });
      killer.unref?.();
    } catch { /* best effort */ }
  };
  const send = (sig: NodeJS.Signals) => {
    if (!pid) return;
    // POSIX detached spawn owns a process group. Its leader may already have exited while a descendant
    // still holds the pipes. Only a direct PID signal (including taskkill) requires the leader to be alive.
    if (process.platform !== 'win32') {
      try { process.kill(-pid, sig); return; } catch { /* try the live child below */ }
    }
    if (child.exitCode !== null || child.signalCode !== null) return;
    if (process.platform === 'win32' && sig === 'SIGKILL') killWinTree();
    try { child.kill(sig); } catch { /* already exited */ }
  };
  send('SIGTERM');
  let settleGuard: NodeJS.Timeout | undefined;
  const force = setTimeout(() => {
    send('SIGKILL');
    settleGuard = setTimeout(onForceSettled, POST_KILL_SETTLE_MS);
    try { child.stdout.destroy(); } catch { /* ignore */ }
    try { child.stderr.destroy(); } catch { /* ignore */ }
  }, KILL_GRACE_MS);
  return () => {
    clearTimeout(force);
    clearTimeout(settleGuard);
    // A descendant might close its pipes on TERM without exiting. Never leave a delayed kill for a reused PID.
    if (!settleGuard && process.platform !== 'win32') send('SIGKILL');
  };
}

export interface AgyCliRunnerOptions {
  bin?: string;
  baseArgs?: readonly string[];
  homeDir?: string;
  workDir: string;
  envSource?: Readonly<Record<string, string | undefined>>;
  now?: () => number;
  maxStdoutBytes?: number;
  maxStderrBytes?: number;
  timeoutGraceMs?: number;
}

/** Creates the production headless CLI runner (also testable with a stub binary via `bin` + `baseArgs`). */
export function createAgyCliRunner(options: AgyCliRunnerOptions): AiRunner {
  const envSource = options.envSource ?? process.env;
  const bin = options.bin?.trim() || envSource.TP_AI_BIN?.trim() || envSource.TP_OPTIONS_AI_BIN?.trim() || 'agy';
  const baseArgs = options.baseArgs ?? [];
  const now = options.now ?? Date.now;
  const maxStdout = options.maxStdoutBytes ?? MAX_STDOUT_BYTES;
  const maxStderr = options.maxStderrBytes ?? MAX_STDERR_BYTES;
  const timeoutGraceMs = options.timeoutGraceMs ?? 5_000;

  return {
    provider: 'agy-headless',
    bin,
    async run(request: AiRunRequest): Promise<AiRunResult> {
      const started = now();
      if (request.signal.aborted) return { ok: false, kind: 'cancelled', message: '分析已取消', durationMs: 0 };
      const effectiveTimeoutMs = normalizeTimeoutMs(request.timeoutMs);
      const timeoutSec = Math.max(10, Math.min(600, Math.ceil(effectiveTimeoutMs / 1000)));
      if (request.model && !MODEL_SLUG_RE.test(request.model)) {
        return { ok: false, kind: 'exec_error', message: '模型参数不合法', durationMs: 0 };
      }
      if (!request.prompt.trim() || Buffer.byteLength(request.prompt, 'utf8') > MAX_PROMPT_BYTES) {
        return { ok: false, kind: 'exec_error', message: '提示词为空或超过长度上限', durationMs: 0 };
      }

      try { mkdirSync(options.workDir, { recursive: true, mode: 0o700 }); }
      catch (error) {
        return { ok: false, kind: 'exec_error', message: `无法创建 AI 隔离工作目录：${error instanceof Error ? error.message : String(error)}`, durationMs: Math.max(0, now() - started) };
      }
      const safeId = request.runId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32) || 'run';
      const schemaFile = join(options.workDir, `schema-${safeId}-${randomUUID().slice(0, 8)}.json`);
      try { writeFileSync(schemaFile, JSON.stringify(request.schema), { encoding: 'utf8', mode: 0o600 }); }
      catch (error) {
        return { ok: false, kind: 'exec_error', message: `无法写入 Schema 临时文件：${error instanceof Error ? error.message : String(error)}`, durationMs: Math.max(0, now() - started) };
      }

      // agy requires stream-json for both directions when the prompt is sent over stdin.
      const args = [
        ...baseArgs,
        '--input-format', 'stream-json',
        '--output-format', 'stream-json',
        '--json-schema', schemaFile,
        '--mode', 'plan',
        '--sandbox',
        '--settings', '{"toolPermission":"strict"}',
        '--print-timeout', `${timeoutSec}s`,
        ...(request.model ? ['--model', request.model] : []),
        ...(request.effort ? ['--effort', request.effort] : []),
      ];
      const env = buildSafeChildEnv(envSource, options.homeDir);

      try {
        return await new Promise<AiRunResult>(resolve => {
          let settled = false;
          let abortReason: 'timeout' | 'cancelled' | 'output_limit' | null = null;
          let stdoutBytes = 0;
          let stderrBytes = 0;
          const stdoutChunks: Buffer[] = [];
          const stderrChunks: Buffer[] = [];
          // Wall-clock deadline via anySignal (L206): grace beyond --print-timeout so agy can finish flushing JSON.
          const combined = anySignal([request.signal], effectiveTimeoutMs + timeoutGraceMs);
          let child: ChildProcessWithoutNullStreams;
          let finishTermination: (() => void) | undefined;
          const finish = (result: AiRunResult) => {
            if (settled) return;
            settled = true;
            combined.removeEventListener('abort', onAbort);
            finishTermination?.();
            resolve(result);
          };

          const forceSettleAborted = () => {
            if (settled) return;
            const durationMs = Math.max(0, now() - started);
            if (abortReason === 'cancelled') {
              finish({ ok: false, kind: 'cancelled', message: '分析已取消', durationMs });
            } else if (abortReason === 'output_limit') {
              finish({ ok: false, kind: 'output_limit', message: 'agy 输出超过大小上限已终止', durationMs });
            } else {
              finish({ ok: false, kind: 'timeout', message: `agy 分析超过 ${timeoutSec} 秒已强制终止`, durationMs });
            }
          };

          const abort = (reason: NonNullable<typeof abortReason>) => {
            if (settled || abortReason !== null) return;
            abortReason = reason;
            finishTermination = terminateChild(child, forceSettleAborted);
            if (reason === 'output_limit') {
              child.stdout.destroy();
              child.stderr.destroy();
            }
          };
          const onAbort = () => abort(request.signal.aborted ? 'cancelled' : 'timeout');

          try {
            child = spawn(bin, args, {
              shell: false,
              cwd: options.workDir,
              env,
              detached: process.platform !== 'win32',
              stdio: ['pipe', 'pipe', 'pipe'],
              windowsHide: true,
            });
          } catch (error) {
            const code = (error as NodeJS.ErrnoException)?.code;
            finish({
              ok: false,
              kind: code === 'ENOENT' ? 'not_found' : 'exec_error',
              message: code === 'ENOENT' ? `未找到可执行文件 ${bin}（请安装 agy 至系统路径或设置 TP_AI_BIN / TP_OPTIONS_AI_BIN）` : `启动 agy 失败：${error instanceof Error ? error.message : String(error)}`,
              durationMs: Math.max(0, now() - started),
            });
            return;
          }

          combined.addEventListener('abort', onAbort, { once: true });
          if (combined.aborted) onAbort();

          child.stdout.on('data', (chunk: Buffer) => {
            if (abortReason !== null) return;
            stdoutBytes += chunk.length;
            if (stdoutBytes > maxStdout) {
              abort('output_limit');
              return;
            }
            stdoutChunks.push(chunk);
          });
          child.stderr.on('data', (chunk: Buffer) => {
            if (abortReason !== null) return;
            stderrBytes += chunk.length;
            if (stderrBytes > maxStderr) {
              // Cap stderr without discarding the tail signal if stdout stays valid, or stop runaway stderr.
              if (stderrBytes > maxStderr * 2) abort('output_limit');
              return;
            }
            stderrChunks.push(chunk);
          });
          child.stdin.on('error', () => { /* child may exit before stdin closes */ });
          child.stdin.end(JSON.stringify({ event: 'user', message: { content: request.prompt } }) + '\n');

          child.on('error', error => {
            if (abortReason !== null) return; // A failed signal must not release the gate before cleanup.
            const code = (error as NodeJS.ErrnoException)?.code;
            finish({
              ok: false,
              kind: code === 'ENOENT' ? 'not_found' : 'exec_error',
              message: code === 'ENOENT' ? `未找到可执行文件 ${bin}（请安装 agy 至系统路径或设置 TP_AI_BIN / TP_OPTIONS_AI_BIN）` : `执行 agy 失败：${error.message}`,
              durationMs: Math.max(0, now() - started),
            });
          });

          child.on('close', (code, signal) => {
            if (settled) return;
            if (abortReason !== null) return forceSettleAborted();
            const durationMs = Math.max(0, now() - started);
            const stdout = Buffer.concat(stdoutChunks).toString('utf8');
            const stderr = Buffer.concat(stderrChunks).toString('utf8');
            const parsed = parseAgyStreamResult(stdout, stderr);
            if (parsed.ok) {
              if (code !== 0) {
                finish({ ok: false, kind: 'exec_error', message: 'agy 进程异常退出', durationMs });
                return;
              }
              finish({
                ok: true,
                output: parsed.output,
                ...(parsed.conversationId ? { conversationId: parsed.conversationId } : {}),
                ...(parsed.usage ? { usage: parsed.usage } : {}),
                durationMs,
              });
              return;
            }
            const exitNote = code !== 0 && code !== null ? `（退出码 ${code}）` : signal ? `（信号 ${signal}）` : '';
            finish({ ok: false, kind: parsed.kind, message: `${parsed.message}${exitNote}`, durationMs });
          });
        });
      } finally {
        try { rmSync(schemaFile, { force: true }); } catch { /* best effort */ }
      }
    },
  };
}

export interface AiExecutionGate {
  readonly busy: boolean;
  readonly queued: number;
  acquire(signal: AbortSignal): Promise<(() => void) | null>;
}

/** Single-slot FIFO execution gate shared across modules so options AI and daily report never contend on agy concurrently. */
export function createAiExecutionGate(): AiExecutionGate {
  let held = false;
  interface Waiter {
    settled: boolean;
    grant: () => void;
    cleanup: () => void;
  }
  const waiters: Waiter[] = [];

  const makeRelease = (): (() => void) => {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      while (waiters.length > 0) {
        const next = waiters.shift()!;
        if (next.settled) continue;
        next.settled = true;
        next.cleanup();
        next.grant();
        return;
      }
      held = false;
    };
  };

  return {
    get busy() { return held; },
    get queued() { return waiters.length; },
    acquire(signal: AbortSignal): Promise<(() => void) | null> {
      if (signal.aborted) return Promise.resolve(null);
      if (!held) {
        held = true;
        return Promise.resolve(makeRelease());
      }
      return new Promise<(() => void) | null>(resolve => {
        const onAbort = () => {
          if (waiter.settled) return;
          waiter.settled = true;
          const idx = waiters.indexOf(waiter);
          if (idx >= 0) waiters.splice(idx, 1);
          resolve(null);
        };
        const waiter: Waiter = {
          settled: false,
          grant: () => resolve(makeRelease()),
          cleanup: () => signal.removeEventListener('abort', onAbort),
        };
        signal.addEventListener('abort', onAbort, { once: true });
        waiters.push(waiter);
      });
    },
  };
}

/** Wraps an AiRunner with a shared execution gate while preserving total wall-clock timeout and cancellation semantics. */
export function withAiExecutionGate(runner: AiRunner, gate: AiExecutionGate, now: () => number = Date.now): AiRunner {
  return {
    get provider() { return runner.provider; },
    get bin() { return runner.bin; },
    async run(request: AiRunRequest): Promise<AiRunResult> {
      const started = now();
      if (request.signal.aborted) return { ok: false, kind: 'cancelled', message: '分析已取消', durationMs: 0 };
      const effectiveTimeoutMs = normalizeTimeoutMs(request.timeoutMs);
      const waitSignal = anySignal([request.signal], effectiveTimeoutMs);
      const release = await gate.acquire(waitSignal);
      if (!release) {
        const durationMs = Math.max(0, now() - started);
        if (request.signal.aborted) return { ok: false, kind: 'cancelled', message: '分析已取消', durationMs };
        return { ok: false, kind: 'timeout', message: '等待共享 AI 执行队列超时', durationMs };
      }
      try {
        const elapsed = Math.max(0, now() - started);
        const remainingMs = effectiveTimeoutMs - elapsed;
        if (request.signal.aborted) return { ok: false, kind: 'cancelled', message: '分析已取消', durationMs: elapsed };
        if (remainingMs <= 0) return { ok: false, kind: 'timeout', message: '等待共享 AI 执行队列超时', durationMs: elapsed };
        const result = await runner.run({ ...request, timeoutMs: remainingMs });
        return { ...result, durationMs: Math.max(result.durationMs, Math.max(0, now() - started)) };
      } finally {
        release();
      }
    },
  };
}
