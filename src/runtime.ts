// The run loop shared by the prototype entry and the service: lease heartbeat, WAL upkeep, the two-leg jobs pass (or the
// history upkeep without it), the loopback page and an orderly shutdown.
import { randomBytes } from 'node:crypto';
import { chmodSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { WAIT_BUCKETS_MS, WAL_SIZE_LIMIT_BYTES, type Store } from './store.ts';
import type { Executor } from './executor.ts';
import type { RunContext } from './executor-module.ts';
import { createExecutorServer, type ExecutorShell, type HttpOptions, type ImportChannel, type ExecutorViews } from './http.ts';
import type { RegisteredModuleHttp } from './module-routes.ts';
import { listenPublic, type PublicListenOptions } from './http-public.ts';
import { writeAccessUrl } from './data-dir.ts';
import type { SessionStore } from './sessions.ts';
import type { PasswordHash } from './login-password.ts';
import type { ReadTokens } from './read-token.ts';
import type { SecurityHttpBridge } from './security/types.ts';
import type { WebApp } from './web-assets.ts';

const TICK_MS = 1_000;
const WAL_CHECK_MS = 1_000;
/** Consecutive failed passes before the entry gives up the lease and exits, so another instance can take over. */
const MAX_TICK_FAILURES = 5;
/**
 * A loop without a finished round for this long counts as stuck in /api/ready. Rounds are bounded by pass budgets and
 * per-call limits and normally end far sooner; the watchdog probes once a minute and alerts after several misses.
 */
export const READY_STALE_MS = 180_000;
/**
 * Whether every tracked loop finished a round within READY_STALE_MS; one that has never finished a round is not ready.
 * Ticks are performance.now() readings, so a step of the wall clock neither hides a stuck loop nor reports one.
 */
export function loopsReady(loops: Iterable<{ okTick: number | null }>, tick: number): boolean {
  for (const loop of loops) if (loop.okTick === null || tick - loop.okTick > READY_STALE_MS) return false;
  return true;
}

export type { RunContext } from './executor-module.ts';

export interface RunOptions {
  executor: Executor;
  store: Store;
  dir: string;
  port: number;
  /** Listen only on this local socket. The control service owns the browser port. */
  socketPath?: string;
  executionBuild?: string;
  configBuild?: string;
  /** One more address to listen on besides 127.0.0.1 (the Tailscale IP), with its URL form (an IPv6 one in brackets). */
  listen?: PublicListenOptions['listen'];
  /** The login password's digest; without one only the access-url link logs in. */
  password?: PasswordHash;
  /**
   * Retry spacing for that address while it cannot be bound (Tailscale not connected yet, or logged out): doubling from
   * firstMs up to maxMs, for as long as it takes. It never stops the run; the page stays on 127.0.0.1 meanwhile.
   */
  listenRetry?: PublicListenOptions['listenRetry'];
  page?: string;
  /** The built page; takes the place of page. */
  app?: WebApp;
  /** The page sessions, kept across restarts so open pages stay logged in; held in memory only when absent. */
  sessions?: SessionStore;
  imports?: ImportChannel;
  /** The read-only API token (docs/mcp.md); absent, a request with a token gets 401. */
  readTokens?: ReadTokens;
  /** 安全加固桥接：2FA、持久化防爆破、高危二次校验、审计链与 /api/security/*（docs/security-audit.md）。 */
  security?: SecurityHttpBridge;
  /** The service's own read-only views; the status one is shown under the run's health (start, database, loops). */
  views?: ExecutorViews;
  moduleHttp?: RegisteredModuleHttp;
  tradeRequests?: HttpOptions['tradeRequests'];
  shell?: ExecutorShell;
  /** Which passes run; a service without two-leg markets runs none and only prunes history. */
  passes?: readonly 'jobs'[];
  startedMessage: string;
  /** Extra loops started after the server; each must end soon after `stopped()` turns true. */
  background?: (context: RunContext) => Promise<void>[];
  /** Called once runtime status (including health.walBytes and loops) is ready so internal modules can read it. */
  onStatusSource?: (read: () => Record<string, unknown>) => void;
  /** Why the run is ending, before anything is closed: 'signal', 'lease-lost', 'pass-failed', 'listen-failed'. */
  onStopping?: (reason: string, detail: string) => void;
  /** Runs before the store closes. Includes a loss first detected while draining an already announced stop. */
  onStopped?: (lateLeaseLoss: string | null) => Promise<void> | void;
  log?: (line: string) => void;
  /**
   * How long a stop waits, still renewing the lease, for running passes to finish before closing the executor.
   * 0 closes at once: a write in flight then ends unknown and the next instance checks it.
   */
  drainMs?: number;
  /**
   * Bounded grace after executor.close() for any loop that outlasted drainMs (or when drainMs === 0) so store.close()
   * and process exit stay well within systemd TimeoutStopSec. Defaults to 2_500 ms.
   */
  postDrainGraceMs?: number;
}

const message = (error: unknown): string => error instanceof Error ? error.message : String(error);

export function checkSocketOptions(socketPath: string, port: number): void {
  if (!isAbsolute(socketPath)) throw new Error('--socket 必须是绝对路径');
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('使用 --socket 时需要有效的页面端口');
}

export function runExecutor({ executor, store, dir, port, socketPath, executionBuild, configBuild, listen, password, listenRetry, page, app, sessions, imports, readTokens, security, views, moduleHttp, tradeRequests, shell, passes = ['jobs'], startedMessage, background, onStatusSource, onStopping, onStopped, log = line => process.stderr.write(`${line}\n`), drainMs = 0, postDrainGraceMs = 2_500 }: RunOptions): { shutdown(reason?: string, detail?: string): Promise<void>; done: Promise<void> } {
  if (socketPath !== undefined) checkSocketOptions(socketPath, port);
  let stopping = false;
  let finished!: () => void;
  const done = new Promise<void>(resolve => { finished = resolve; });
  // Lease renewal runs apart from the passes so a slow venue call cannot let the lease lapse.
  const heartbeat = setInterval(() => {
    try { if (!executor.acquire() && !stopping) void shutdown('lease-lost'); }
    catch (error) { log(`续租失败：${message(error)}`); }
  }, Math.floor(executor.budgets.leaseTtlMs / 3));
  // Automatic checkpoints cannot reset the WAL while some reader is always active; the owner truncates it past a threshold.
  let walOverLimit = false;
  const walCheck = setInterval(() => {
    // An instance that lost the lease leaves the database to its new owner.
    if (stopping || executor.retired) return;
    try {
      const { walBytes } = store.maintainWal();
      const over = walBytes > WAL_SIZE_LIMIT_BYTES;
      if (over && !walOverLimit) log(`WAL 已达 ${Math.round(walBytes / 2 ** 20)} MiB，超过 64 MiB 上限：有读取方长时间占用快照，截断无法完成`);
      walOverLimit = over;
    } catch (error) { log(`WAL 维护失败：${message(error)}`); }
  }, WAL_CHECK_MS);
  let loops: Promise<void>[] = [];
  const sleepers = new Set<() => void>();
  const pause = (ms: number, signal?: AbortSignal) => new Promise<void>(resolve => {
    if (stopping || signal?.aborted) { resolve(); return; }
    const wake = () => {
      clearTimeout(timer);
      sleepers.delete(wake);
      signal?.removeEventListener('abort', wake);
      resolve();
    };
    const timer = setTimeout(wake, ms);
    sleepers.add(wake);
    signal?.addEventListener('abort', wake, { once: true });
  });
  const startedAt = Date.now();
  /** Per loop, for the status page: its last good round and its failures in a row; okTick is that round on the monotonic clock. */
  const loopStatus = new Map<string, { lastOkAt: number | null; okTick: number | null; failures: number; lastError: string | null; lastErrorAt: number | null }>();
  const loopOk = (label: string) => { const row = loopStatus.get(label); if (row) { row.lastOkAt = Date.now(); row.okTick = performance.now(); row.failures = 0; } };
  const loopFailed = (label: string, error: string) => { const row = loopStatus.get(label); if (row) { row.failures += 1; row.lastError = error.slice(0, 300); row.lastErrorAt = Date.now(); } };
  const loopTracked = (label: string) => { loopStatus.set(label, { lastOkAt: null, okTick: null, failures: 0, lastError: null, lastErrorAt: null }); };
  const notReady = (): string | null => {
    if (stopping) return '服务正在停止';
    if (executor.retired) return '已失去写入租约';
    const tick = performance.now();
    const stuck = [...loopStatus].filter(([, row]) => !loopsReady([row], tick)).map(([name, row]) => row.okTick === null ? `${name}尚未完成一轮` : `${name}已 ${Math.round((tick - row.okTick) / 1000)} 秒未完成一轮`);
    return stuck.length ? stuck.join('；') : null;
  };
  const context: RunContext = { stopped: () => stopping || executor.retired, pause, notReady };
  // Each pass runs on its own schedule, so a venue that answers slowly holds up only its own loop (2.4a).
  // A loop that no longer runs must not keep the lease alive: exit and let another instance take over.
  const passLoop = (label: string, pass: () => Promise<void>) => (async () => {
    let failures = 0, last = '';
    loopTracked(label);
    while (!context.stopped()) {
      try { await pass(); failures = 0; loopOk(label); }
      catch (error) {
        failures += 1; last = message(error); loopFailed(label, last);
        log(`${label}失败（${failures}/${MAX_TICK_FAILURES}）：${last}`);
        if (executor.retired || failures >= MAX_TICK_FAILURES) break;
      }
      if (context.stopped()) break;
      await pause(TICK_MS * (failures + 1));
    }
    if (!stopping) {
      if (executor.retired) void shutdown('lease-lost');
      else { process.exitCode = 1; void shutdown('pass-failed', `${label}连续失败：${last}`); }
    }
  })();
  const accessToken = randomBytes(32).toString('base64url');
  const status = (): Record<string, unknown> => {
    const writes = store.stats(false);
    return {
      health: {
        startedAt, now: Date.now(), generation: executor.generation, retired: executor.retired, schemaVersion: store.schemaVersion(), walBytes: store.walBytes(), walLimitBytes: WAL_SIZE_LIMIT_BYTES,
        writes: { transactions: writes.transactions, busy: writes.busy, waitBucketsMs: [...WAIT_BUCKETS_MS], waitBuckets: writes.waitBuckets, maxWaitMs: writes.maxWaitMs, maxHoldMs: writes.maxHoldMs },
        loops: [...loopStatus].map(([name, { okTick: _, ...row }]) => ({ name, ...row })),
      },
      ...(views?.status?.() ?? {}),
    };
  };
  onStatusSource?.(status);
  // 只在页面读取状态时统计未终结的任务，空轮巡检不会创建或累计任务。
  const inFlightJobs = (): number | null => {
    try {
      const row = store.db.prepare('SELECT COUNT(*) AS n FROM jobs INDEXED BY jobs_unfinished WHERE final = 0').get();
      return typeof row?.n === 'number' ? row.n : null;
    } catch { return null; }
  };
  const ready = (): boolean => notReady() === null;
  const server = createExecutorServer({ executor, accessToken, log, ready, moduleHttp, tradeRequests, shell, ...(listen ? { host: listen.urlHost } : {}), ...(password ? { password } : {}),
    ...(socketPath !== undefined ? { browserPort: port, executionBuild, configBuild } : { page: page || undefined, app }), ...(sessions ? { sessions } : {}), ...(imports ? { imports } : {}), ...(readTokens ? { readTokens } : {}), ...(security ? { security } : {}), views: { ...views, status, ...(passes.includes('jobs') ? { inFlightJobs } : {}) } });
  const publishAccess = (bound: number) => {
    try { process.stdout.write(`${startedMessage}，登录链接已写入 ${writeAccessUrl(dir, bound, accessToken, listen?.urlHost)}\n`); }
    catch (error) { log(`写入登录链接失败：${message(error)}`); process.exitCode = 1; void shutdown('listen-failed', message(error)); }
  };
  const listenFailed = (error: Error) => { log(`HTTP 监听失败：${error.message}`); process.exitCode = 1; void shutdown('listen-failed', error.message); };
  let closeListener: () => void;
  if (socketPath !== undefined) {
    server.on('error', error => {
      if (stopping) return;
      if (server.listening) log(`HTTP 接受连接出错：${error.message}`);
      else listenFailed(error);
    });
    // The service manager owns this private runtime directory. Never unlink another listener's socket.
    server.listen({ path: socketPath }, () => {
      if (stopping) { server.close(); return; }
      // The setgid runtime directory grants its IPC group traverse access only. The data files keep UMask=0077.
      if (process.platform !== 'win32') {
        try { chmodSync(socketPath, 0o660); }
        catch (error) { listenFailed(error as Error); return; }
      }
      publishAccess(port);
    });
    closeListener = () => { server.close(); };
  } else {
    closeListener = listenPublic(server, { port, listen, listenRetry, log, onListening: publishAccess, onError: listenFailed });
  }
  const passFns = { jobs: ['两腿任务循环', executor.tickJobs] } as const;
  loops = passes.map(name => passLoop(passFns[name][0], passFns[name][1]));
  // The jobs pass prunes history; a process without it prunes on its own schedule. Like the jobs pass (and the retired
  // transfer and ADL passes before it), each round takes the lease first, so a takeover is seen within a tick.
  if (!passes.includes('jobs')) loops.push(passLoop('历史清理', async () => { if (executor.acquire()) executor.maintain(); }));
  if (background) loops.push(...background(context).map(loop => loop.catch(error => { log(`后台循环异常退出：${message(error)}`); })));

  async function shutdown(reason = 'signal', detail = ''): Promise<void> {
    if (stopping) return done;
    stopping = true;
    if (executor.leaseLossDetail || reason === 'lease-lost') {
      reason = 'lease-lost';
      process.exitCode = 1;
      detail = executor.leaseLossDetail ?? '写入租约已失去';
      log(detail);
    }
    try { onStopping?.(reason, detail); } catch (error) { log(`停止通知失败：${message(error)}`); }
    clearInterval(walCheck);
    closeListener();
    for (const wake of [...sleepers]) wake();
    let drained = true;
    if (drainMs > 0 && !executor.retired) {
      // Sends already out finish and are written; nothing new goes out meanwhile.
      executor.stopSending();
      let timer: ReturnType<typeof setTimeout> | undefined;
      drained = await Promise.race([
        Promise.all(loops).then(() => true),
        new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), drainMs); }),
      ]);
      clearTimeout(timer);
      if (!drained) log(`停止时等待 ${drainMs / 1000} 秒后仍有循环未结束，进入有界收尾；进行中的写入由下次启动核对`);
    }
    const lateLeaseLoss = reason === 'lease-lost' ? null : executor.leaseLossDetail ?? null;
    if (lateLeaseLoss) log(lateLeaseLoss);
    // Run external module teardown & alert flush BEFORE releasing the SQLite writer lease so a restarted instance
    // cannot seize the lease while external modules are still stopping.
    try { await onStopped?.(lateLeaseLoss); } catch (error) { log(`停止收尾失败：${message(error)}`); }
    clearInterval(heartbeat);
    executor.close();
    if (!drained || drainMs <= 0) {
      const graceMs = Math.max(0, postDrainGraceMs);
      let graceTimer: ReturnType<typeof setTimeout> | undefined;
      const exited = await Promise.race([
        Promise.all(loops).then(() => true),
        new Promise<false>(resolve => {
          graceTimer = setTimeout(() => resolve(false), graceMs);
          graceTimer.unref?.();
        }),
      ]);
      clearTimeout(graceTimer);
      if (!exited) log(`停止宽限 ${graceMs / 1000} 秒后仍有循环未退出，跳过继续等待并关闭数据库`);
    } else {
      await Promise.all(loops);
    }
    store.close();
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    finished();
  }
  function onSignal(): void { void shutdown(); }
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  return { shutdown, done };
}
