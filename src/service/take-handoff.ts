import { randomUUID } from 'node:crypto';
import { lstatSync, readdirSync, renameSync, rmdirSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { readBounded } from './handoff-file.ts';

export const TAKEN_QUARANTINE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const TAKEN_ENTRY_NAME = /^[A-Za-z0-9._-]+\.taken-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_QUARANTINE_DEPTH = 16;

/** Refuse root-owned hand-off targets when running as root so child writes always drop privileges. */
export function assertNonRootOwner(owner: { uid: number }, label: string, currentUid = process.getuid?.()): void {
  if (currentUid === 0 && owner.uid === 0) throw new Error(`${label} 的属主不能是 root`);
}

function removeQuarantinedTree(target: string, remainingDepth: number): void {
  const stat = lstatSync(target);
  if (!stat.isDirectory()) {
    unlinkSync(target);
    return;
  }
  if (remainingDepth <= 0) throw new Error('quarantine tree too deep');
  for (const child of readdirSync(target)) {
    removeQuarantinedTree(join(target, child), remainingDepth - 1);
  }
  rmdirSync(target);
}

/** Remove `.taken-<uuid>` quarantine items older than `maxAgeMs` without following symlinks. */
export function sweepStaleTaken(dir: string, options: { now?: number; maxAgeMs?: number } = {}): number {
  const { now = Date.now(), maxAgeMs = TAKEN_QUARANTINE_TTL_MS } = options;
  let entries: string[];
  try { entries = readdirSync(dir); } catch { return 0; }
  let removed = 0;
  for (const name of entries) {
    if (!TAKEN_ENTRY_NAME.test(name)) continue;
    const target = join(dir, name);
    try {
      const stat = lstatSync(target);
      if (now - stat.mtimeMs <= maxAgeMs) continue;
      removeQuarantinedTree(target, MAX_QUARANTINE_DEPTH);
      removed += 1;
    } catch { /* best-effort quarantine sweep never blocks request handling */ }
  }
  return removed;
}

/** Claim one name before reading it. A newer request at the watched path belongs to the next run. */
export function takeHandoff(path: string, maxBytes: number, uid: number, options?: { now?: number; maxAgeMs?: number }): string | null {
  sweepStaleTaken(dirname(path), options);
  const claimed = `${path}.taken-${randomUUID()}`;
  try { renameSync(path, claimed); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
  try {
    return readBounded(claimed, maxBytes, stat => {
      if (stat.uid !== uid) throw new Error('请求文件不属于服务账户');
      if (stat.nlink !== 1) throw new Error('请求文件有多个硬链接');
    });
  } finally {
    // A directory in the queue is invalid. Leave its contents in quarantine and free the watched name.
    try { if (!lstatSync(claimed).isDirectory()) unlinkSync(claimed); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
}
