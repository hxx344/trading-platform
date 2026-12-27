// Only the root import helper claims requests and writes results in the shared directory.
import { randomBytes } from 'node:crypto';
import { closeSync, constants, fchownSync, fsyncSync, openSync, renameSync, rmSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { MAX_REQUEST_BYTES, REQUEST_FILE, RESULT_FILE, parseImportRequest, type ImportRequest, type ImportResult } from './import-handoff.ts';
import { takeHandoff, type SweepStaleTakenOptions } from './take-handoff.ts';

/**
 * Takes the pending request, if any, as root: only a plain file of the service account with one link, small enough,
 * is read. The request is removed either way, so a bad one is answered once and not taken again.
 */
export function takeImportRequest(dir: string, owner: { uid: number; gid?: number }, options?: SweepStaleTakenOptions): ImportRequest | { invalid: string } | null {
  const path = join(dir, REQUEST_FILE);
  const sweepOpts: SweepStaleTakenOptions | undefined = owner.gid !== undefined
    ? { ...options, owner: options?.owner ?? { uid: owner.uid, gid: owner.gid } }
    : options;
  let text: string | null;
  try { text = takeHandoff(path, MAX_REQUEST_BYTES, owner.uid, sweepOpts); }
  catch (error) { return { invalid: error instanceof Error ? error.message : String(error) }; }
  if (text === null) return null;
  try { return parseImportRequest(JSON.parse(text)); }
  catch (error) { return { invalid: error instanceof SyntaxError ? '请求不是有效 JSON' : error instanceof Error ? error.message : String(error) }; }
}

/** Replaces the result file as root: a fresh private file of the service account, renamed over whatever is there. */
export function writeImportResult(dir: string, result: ImportResult, owner: { uid: number; gid: number }): void {
  const temporary = join(dir, `.result.${randomBytes(6).toString('hex')}.tmp`);
  try {
    const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      if (process.getuid?.() === 0) fchownSync(fd, owner.uid, owner.gid);
      writeSync(fd, JSON.stringify(result)); fsyncSync(fd);
    } finally { closeSync(fd); }
    renameSync(temporary, join(dir, RESULT_FILE));
  } catch (error) { rmSync(temporary, { force: true }); throw error; }
}
