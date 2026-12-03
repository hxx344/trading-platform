// The service leaves a request in the handoff directory for the root import helper.
import { randomBytes, randomUUID } from 'node:crypto';
import { closeSync, constants, fsyncSync, lstatSync, openSync, renameSync, rmSync, writeSync, type Stats } from 'node:fs';
import { join } from 'node:path';
import { ContractError } from '../contracts.ts';
import { REQUEST_FILE, REQUEST_STALE_MS, RUNNING_STALE_MS, parseImportBody, readImportResult, type ImportRequest } from './import-handoff.ts';

const lstatOrNull = (path: string): Stats | null => {
  try { return lstatSync(path); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
};

/**
 * Leaves a request for the helper and returns its id. One at a time: a request not yet taken, or one the helper is
 * still working on (or restarting the service for), is not replaced.
 */
export function submitImportRequest(dir: string, body: unknown, now: () => number = Date.now): { id: string; at: number } {
  const parsed = parseImportBody(body);
  const path = join(dir, REQUEST_FILE);
  let pending: Stats | null;
  try { pending = lstatOrNull(path); } catch (error) { throw new ContractError(503, 'import_unavailable', `导入目录无法访问：${(error as NodeJS.ErrnoException).code ?? '未知错误'}`); }
  if (pending && now() - pending.mtimeMs < REQUEST_STALE_MS) throw new ContractError(409, 'import_busy', '上一个导入请求还没有被处理，请稍候');
  const latest = readImportResult(dir);
  if (latest && (latest.phase === 'running' || latest.phase === 'restarting') && now() - latest.at < RUNNING_STALE_MS) {
    throw new ContractError(409, 'import_busy', latest.phase === 'restarting' ? '上一次导入正在重启服务，请稍候' : '上一个导入请求正在处理，请稍候');
  }
  const request: ImportRequest = { id: randomUUID(), ...parsed, at: now() };
  const temporary = join(dir, `.request.${randomBytes(6).toString('hex')}.tmp`);
  try {
    const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try { writeSync(fd, JSON.stringify(request)); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw new ContractError(503, 'import_unavailable', `无法提交导入请求：${(error as NodeJS.ErrnoException).code ?? '未知错误'}`);
  }
  return { id: request.id, at: request.at };
}
