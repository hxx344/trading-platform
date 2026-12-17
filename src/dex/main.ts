// DEX 价差服务入口（docs/dexspread.md 第 11 节）：trading-platform-dex.service 以独立账户运行，库在自己的状态目录，
// 只对执行服务开放本机套接字。Var token 由执行服务推送，只存在内存里。
import { once } from 'node:events';
import { chmodSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { readComponentBuild } from '../component-build.ts';
import { crashReportKey, installCrashGuard, readCrashRecord } from '../crash-guard.ts';
import { createProcessLogRing, teeProcessLogStream, type ProcessLogRing } from '../core/log-ring.ts';
import type { VarLighterOptions } from './host.ts';
import { configuredVenues, guardedAccounts, takeDexKeys } from './keys.ts';
import { createVarLighterModule } from './modules.ts';
import type { DexCrashView } from './protocol.ts';
import { createDexServer } from './server.ts';

export const DEX_PROCESS_NAME = 'DEX 价差服务';
/** 崩溃记录不清除（状态目录只有 DEX 自己写）；只报告这么久以内的，免得每次启动都把很久以前的那次带出去。 */
export const DEX_CRASH_REPORT_MS = 24 * 3600_000;

/** 起 DEX 服务：打开库、监听套接字、跑采集循环；返回停止函数（等循环关库后才结束）。测试与本地预览在同一进程里调用。 */
export function startDex({ socket, stateDir, build, options = {}, log, now = Date.now, logRing: givenRing }:
  { socket: string; stateDir: string; build: string; options?: VarLighterOptions; log?: (line: string) => void; now?: () => number; logRing?: ProcessLogRing }) {
  const logRing = givenRing ?? createProcessLogRing({ source: 'dex', capacity: 500, now });
  const sink = log ?? (line => process.stderr.write(`${line}\n`));
  // When main() provides a shared logRing already teeing stdout/stderr, avoid double-recording default stderr writes.
  const captureLog = givenRing && !log ? sink : (line: string) => { logRing.append(line); sink(line); };
  const varlighter = createVarLighterModule('dex', stateDir, options, captureLog, now);
  const last = readCrashRecord(stateDir);
  const crash: DexCrashView | null = last && now() - last.at <= DEX_CRASH_REPORT_MS ? { at: last.at, key: crashReportKey(last), text: `${last.kind === 'unhandledRejection' ? '未处理的 Promise 拒绝' : '未捕获的异常'}：${last.message}` } : null;
  const service = createDexServer({ ...varlighter.handlers, crash: () => crash, logs: opts => logRing.list(opts) }, build);
  let stopped = false;
  let stopPromise: Promise<void> | null = null;
  const stopping = new AbortController();
  const loop = varlighter.run({ stopped: () => stopped, pause: ms => pause(ms, undefined, { signal: stopping.signal }).catch(() => undefined) });
  const ready = new Promise<void>((resolve, reject) => {
    service.server.once('error', reject);
    service.server.listen({ path: socket }, () => {
      try { if (process.platform !== 'win32') chmodSync(socket, 0o660); resolve(); }
      catch (error) { reject(error as Error); }
    });
  });
  return {
    ready, instance: service.instance,
    stop() {
      stopPromise ??= (async () => {
        stopped = true; stopping.abort();
        const closed = service.server.listening ? once(service.server, 'close') : Promise.resolve();
        service.close();
        await Promise.allSettled([closed]);
        await loop;
      })();
      return stopPromise;
    },
  };
}

function main(): void {
  const { values } = parseArgs({ options: { socket: { type: 'string' }, 'state-dir': { type: 'string' }, 'keys-file': { type: 'string' } } });
  // 先取走场所账户并从环境里删掉，之后启动的子进程不再继承（启动时的环境块仍在 /proc/<pid>/environ，见 L211）。
  const taken = takeDexKeys(process.env);
  const keysFile = values['keys-file'];
  if (keysFile !== undefined && !isAbsolute(keysFile)) throw new Error('--keys-file 须为绝对路径');
  if (!values.socket || !isAbsolute(values.socket)) throw new Error('需要绝对路径 --socket');
  const stateDir = values['state-dir'];
  if (!stateDir || !isAbsolute(stateDir)) throw new Error('需要绝对路径 --state-dir');
  const build = readComponentBuild(fileURLToPath(new URL('../..', import.meta.url)), 'dex');
  const accounts = guardedAccounts(taken, keysFile ?? null);
  const logRing = createProcessLogRing({ source: 'dex', capacity: 500 });
  const undoOut = teeProcessLogStream(process.stdout, logRing);
  const undoErr = teeProcessLogStream(process.stderr, logRing);
  // 启动时说一句账户取用的结果（只有场所个数，没有编号与地址）：真实 systemd 验收靠它确认正常录入的文件被接受。
  const first = accounts();
  if (taken.present || first.problem) process.stdout.write(first.problem ? `场所账户未使用：${first.problem}\n` : `场所账户：已取到 ${configuredVenues(first.accounts).length} 个场所\n`);
  const dex = startDex({ socket: values.socket, stateDir, build, options: { accounts }, logRing });
  let exiting = false;
  const shutdown = (code: number) => {
    if (code) process.exitCode = code;
    if (exiting) return;
    exiting = true;
    undoOut();
    undoErr();
    // Node 24 undici CONNECTING 态 WebSocket 关闭后可能残留长达 10 秒的连接超时句柄；
    // 等 IPC 套接字、采集循环与所有状态库/工作线程彻底关闭后再退出，避免升级重启卡顿。
    void dex.stop()
      .catch(error => { process.stderr.write(`DEX 价差服务停止出错：${error instanceof Error ? error.message : String(error)}\n`); process.exitCode = 1; })
      .finally(() => { process.exit(process.exitCode ?? 0); });
  };
  dex.ready.then(() => process.stdout.write('DEX 价差服务已就绪\n'), (error: Error) => {
    if (exiting) return;
    process.stderr.write(`DEX 价差服务监听失败：${error.message}\n`);
    shutdown(1);
  });
  process.once('SIGTERM', () => shutdown(0));
  process.once('SIGINT', () => shutdown(0));
}

if (import.meta.main) {
  const dir = parseArgs({ options: { socket: { type: 'string' }, 'state-dir': { type: 'string' }, 'keys-file': { type: 'string' } }, strict: false }).values['state-dir'];
  installCrashGuard(DEX_PROCESS_NAME, typeof dir === 'string' && isAbsolute(dir) ? { dir } : {});
  try { main(); } catch (error) { process.stderr.write(`${error instanceof Error ? error.message : 'DEX 价差服务启动失败'}\n`); process.exitCode = 1; }
}
