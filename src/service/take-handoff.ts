import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstatSync, readdirSync, renameSync, rmdirSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { readBounded } from './handoff-file.ts';
import { readerIdentity } from './import-shared.ts';

export const TAKEN_QUARANTINE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const TAKEN_ENTRY_NAME = /^[A-Za-z0-9._-]+\.taken-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_QUARANTINE_DEPTH = 16;

const REMOVE_TREE_NOFOLLOW_PY = `
import os, stat, sys
parent_dir, entry_name, max_depth_s = sys.argv[1], sys.argv[2], int(sys.argv[3])
O_DIR_NOFOLLOW = os.O_RDONLY | getattr(os, 'O_DIRECTORY', 0) | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_CLOEXEC', 0)

def clear_fd(dfd, rem):
    if rem <= 0:
        raise RuntimeError('quarantine tree too deep')
    with os.scandir(os.dup(dfd)) as it:
        for ent in it:
            st = ent.stat(follow_symlinks=False)
            if stat.S_ISDIR(st.st_mode):
                cfd = os.open(ent.name, O_DIR_NOFOLLOW, dir_fd=dfd)
                try:
                    clear_fd(cfd, rem - 1)
                finally:
                    os.close(cfd)
                os.rmdir(ent.name, dir_fd=dfd)
            else:
                os.unlink(ent.name, dir_fd=dfd)

pfd = os.open(parent_dir, O_DIR_NOFOLLOW)
try:
    tfd = os.open(entry_name, O_DIR_NOFOLLOW, dir_fd=pfd)
    try:
        clear_fd(tfd, max_depth_s)
    finally:
        os.close(tfd)
    os.rmdir(entry_name, dir_fd=pfd)
finally:
    os.close(pfd)
`.trim();

const REMOVE_TREE_UNPRIV_NODE = `
const { lstatSync, readdirSync, rmdirSync, unlinkSync } = require('node:fs');
const { join } = require('node:path');
const [parentDir, entryName, maxDepthRaw] = process.argv.slice(1);
function walk(p, rem) {
  const st = lstatSync(p);
  if (!st.isDirectory()) { unlinkSync(p); return; }
  if (rem <= 0) throw new Error('quarantine tree too deep');
  for (const c of readdirSync(p)) walk(join(p, c), rem - 1);
  rmdirSync(p);
}
walk(join(parentDir, entryName), Number(maxDepthRaw));
`.trim();

export interface HandoffOwner {
  uid: number;
  gid: number;
}

export interface SweepStaleTakenOptions {
  now?: number;
  maxAgeMs?: number;
  owner?: HandoffOwner;
  currentUid?: number;
  /** Test hook for privilege-dropped directory removal on platforms without POSIX setuid. */
  spawnUnprivilegedRemove?: (dir: string, name: string, owner: HandoffOwner, identity: { uid: number; gid: number }) => boolean;
}

/** Refuse root-owned hand-off targets when running as root so child writes always drop privileges. */
export function assertNonRootOwner(owner: { uid: number }, label: string, currentUid = process.getuid?.()): void {
  if (currentUid === 0 && owner.uid === 0) throw new Error(`${label} 的属主不能是 root`);
}

function removeQuarantinedTreeInProcess(target: string, remainingDepth: number): void {
  const stat = lstatSync(target);
  if (!stat.isDirectory()) {
    unlinkSync(target);
    return;
  }
  if (remainingDepth <= 0) throw new Error('quarantine tree too deep');
  for (const child of readdirSync(target)) {
    removeQuarantinedTreeInProcess(join(target, child), remainingDepth - 1);
  }
  rmdirSync(target);
}

function removeDirectoryWithPythonNofollow(dir: string, name: string, identity: { uid: number; gid: number } | Record<string, never>): 'ok' | 'no_python' | 'failed' {
  if (process.platform === 'win32') return 'no_python';
  const py = spawnSync('python3', ['-I', '-B', '-c', REMOVE_TREE_NOFOLLOW_PY, dir, name, String(MAX_QUARANTINE_DEPTH)], {
    cwd: '/',
    env: {},
    stdio: 'ignore',
    timeout: 10_000,
    ...identity,
  });
  if (py.error) {
    return (py.error as NodeJS.ErrnoException).code === 'ENOENT' ? 'no_python' : 'failed';
  }
  return py.status === 0 ? 'ok' : 'failed';
}

function removeNonEmptyQuarantinedDir(dir: string, name: string, options: SweepStaleTakenOptions): boolean {
  const effectiveUid = options.currentUid ?? process.getuid?.();
  if (effectiveUid === 0) {
    // L201 / D4: NEVER recursively traverse or unlink inside a group-writable handoff directory as root (uid=0).
    const owner = options.owner;
    if (!owner || !Number.isInteger(owner.uid) || !Number.isInteger(owner.gid) || owner.uid <= 0 || owner.gid < 0) {
      return false;
    }
    assertNonRootOwner(owner, dir, effectiveUid);
    const id = readerIdentity(owner, effectiveUid);
    if (!('uid' in id) || typeof id.uid !== 'number' || typeof id.gid !== 'number' || id.uid <= 0) return false;
    const dropped = { uid: id.uid, gid: id.gid };
    if (options.spawnUnprivilegedRemove) {
      return options.spawnUnprivilegedRemove(dir, name, owner, dropped);
    }
    if (process.getuid?.() !== 0) {
      // Simulated root in non-root/Windows process without spawn hook: fail closed, never traverse in-process.
      return false;
    }
    const pyRes = removeDirectoryWithPythonNofollow(dir, name, dropped);
    if (pyRes === 'ok') return true;
    if (pyRes === 'failed') return false;
    const nodeRes = spawnSync(process.execPath, ['-e', REMOVE_TREE_UNPRIV_NODE, dir, name, String(MAX_QUARANTINE_DEPTH)], {
      cwd: '/',
      env: {},
      stdio: 'ignore',
      timeout: 10_000,
      ...dropped,
    });
    return !nodeRes.error && nodeRes.status === 0;
  }

  const pyRes = removeDirectoryWithPythonNofollow(dir, name, {});
  if (pyRes === 'ok') return true;
  if (pyRes === 'failed') return false;
  removeQuarantinedTreeInProcess(join(dir, name), MAX_QUARANTINE_DEPTH);
  return true;
}

/** Remove `.taken-<uuid>` quarantine items older than `maxAgeMs` without following symlinks or recursing as root. */
export function sweepStaleTaken(dir: string, options: SweepStaleTakenOptions = {}): number {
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
      if (!stat.isDirectory()) {
        unlinkSync(target);
        removed += 1;
        continue;
      }
      try {
        rmdirSync(target);
        removed += 1;
        continue;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== 'ENOTEMPTY' && code !== 'EEXIST') throw err;
      }
      if (removeNonEmptyQuarantinedDir(dir, name, options)) {
        removed += 1;
      }
    } catch { /* best-effort quarantine sweep never blocks request handling */ }
  }
  return removed;
}

/** Claim one name before reading it. A newer request at the watched path belongs to the next run. */
export function takeHandoff(path: string, maxBytes: number, uid: number, options?: SweepStaleTakenOptions): string | null {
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
