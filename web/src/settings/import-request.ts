// One request to the root helper (POST /api/import) and the wait for its answer: the helper is started by a path unit,
// answers by request id, and may restart this service on the way, so polling carries on through failed reads.
// It waits up to 100 s for a running install.sh and drops requests older than 2 minutes; a change that fails on start
// puts the files back and restarts again, all within its 12-minute limit.
import { api } from '../api.ts';

const WAIT_MS = 760_000, PICKUP_MS = 135_000, SLOW_MS = 10_000;

export interface HelperAnswer { id: string | null; action: string | null; at: number; phase?: string; message: string }
export interface HelperWait<T extends HelperAnswer> {
  /** False once the panel is gone: the wait ends quietly. */
  alive(): boolean;
  progress(text: string): void;
  /** The helper has written the files and is restarting the service. */
  restarting?(answer: T): void;
  /** How to look at the outcome when it stays unknown, as in "请稍后点「读取工作台」核对". */
  recheck: string;
}

const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const statusOf = (error: unknown): number | undefined => {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === 'number' ? status : undefined;
};

/** The helper's final answer; null when the panel went away meanwhile. Throws with the text to show otherwise. */
export async function askHelper<T extends HelperAnswer>(body: unknown, text: string, wait: HelperWait<T>): Promise<T | null> {
  const started = Date.now();
  const { id, at } = await api<{ id?: unknown; at?: unknown }>('/api/import', { body });
  if (!wait.alive()) return null;
  if (typeof id !== 'string' || typeof at !== 'number') throw new Error(`请求已发出但应答无法解析，结果未知：${wait.recheck}`);
  wait.progress(`${text}…`);
  let found = false, restarting = false;
  while (Date.now() - started < WAIT_MS) {
    await pause(1000);
    if (!wait.alive()) return null;
    let latest: T | null;
    try { latest = (await api<{ result: T | null }>('/api/import')).result; }
    catch (error) {
      if (!wait.alive()) return null;
      const status = statusOf(error);
      if (status === 401) throw new Error(`会话已失效（服务重启时更换了会话），请刷新页面重新登录（或用数据目录 access-url 里的登录链接）；结果未知，${wait.recheck}`);
      if (restarting || status === undefined || status >= 500) { wait.progress('服务重启中…'); continue; }
      throw error;
    }
    if (!wait.alive()) return null;
    // An unreadable request is answered without an id; notices about an earlier, interrupted import carry that one's id.
    if (!found && latest && latest.id === null && latest.action === null && latest.at >= at) throw new Error(latest.message);
    if (!latest || latest.id !== id) {
      if (found) continue;
      if (Date.now() - started > PICKUP_MS) throw new Error('导入助手没有响应，请求已作废：请确认已用 sudo bash install.sh 安装本版本（systemctl status trading-platform-import.path）');
      if (Date.now() - started > SLOW_MS) wait.progress(`${text}…（等待导入助手接手；安装脚本正在运行时最多等 2 分钟）`);
      continue;
    }
    found = true;
    if (latest.phase === 'running' || latest.phase === 'restarting') {
      restarting = latest.phase === 'restarting';
      wait.progress(`${latest.message}…`);
      if (restarting) wait.restarting?.(latest);
      continue;
    }
    return latest;
  }
  throw new Error(`等待超时：结果未知，${wait.recheck}`);
}
