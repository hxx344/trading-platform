import { chmodSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { readComponentBuild } from '../component-build.ts';
import { createMarketModules } from './modules.ts';
import { createMarketServer } from './server.ts';
import { createProcessLogRing, teeProcessLogStream } from '../core/log-ring.ts';
import { installCrashGuard } from '../crash-guard.ts';

const SHUTDOWN_DRAIN_MS = 2_000;

function main(): void {
  const { values } = parseArgs({ options: { socket: { type: 'string' } } });
  if (!values.socket || !isAbsolute(values.socket)) throw new Error('需要绝对路径 --socket');
  const socket = values.socket;
  const build = readComponentBuild(fileURLToPath(new URL('../..', import.meta.url)), 'market');
  const state = process.env.STATE_DIRECTORY;
  const logRing = createProcessLogRing({ source: 'market', capacity: 500 });
  const undoOut = teeProcessLogStream(process.stdout, logRing);
  const undoErr = teeProcessLogStream(process.stderr, logRing);
  const service = createMarketServer(createMarketModules(state && isAbsolute(state) ? state : undefined), build, {
    logs: options => logRing.list(options),
  });
  let exiting = false;
  const shutdown = (code: number) => {
    if (code) process.exitCode = code;
    if (exiting) return;
    exiting = true;
    undoOut();
    undoErr();
    const deadline = new AbortController();
    // 等 IPC 套接字与在途异步落盘（如资金费排行检查点）收口后主动退出，避免 Node 24 undici CONNECTING 态 WebSocket 拖住 10 秒。
    void Promise.race([service.close(), pause(SHUTDOWN_DRAIN_MS, undefined, { signal: deadline.signal }).catch(() => undefined)])
      .finally(() => { deadline.abort(); process.exit(process.exitCode ?? 0); });
  };
  const fail = (error: Error) => {
    if (exiting) return;
    process.stderr.write(`行情服务监听失败：${error.message}\n`);
    shutdown(1);
  };
  service.server.on('error', fail);
  service.server.listen({ path: socket }, () => {
    try { if (process.platform !== 'win32') chmodSync(socket, 0o660); }
    catch (error) { fail(error as Error); return; }
    process.stdout.write('公开行情服务已就绪\n');
  });
  process.once('SIGTERM', () => shutdown(0));
  process.once('SIGINT', () => shutdown(0));
}

if (import.meta.main) {
  installCrashGuard('行情服务');
  try { main(); } catch (error) { process.stderr.write(`${error instanceof Error ? error.message : '行情服务启动失败'}\n`); process.exitCode = 1; }
}
