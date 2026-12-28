import { randomBytes } from 'node:crypto';
import { closeSync, constants, fsyncSync, openSync, readFileSync, renameSync, rmSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { UUID, VERSION, isVersion } from './update-legacy.ts';
import type { InstalledVersion, UpdateRequest } from './update-types.ts';

export const RELEASE_REPO = 'hxx344/trading-platform';
export const UPDATE_REQUEST_FILE = 'update-request.json';
export const UPDATE_REQUEST_MAX_BYTES = 1024;
/** A request nobody took within this long no longer blocks a new one. */
export const UPDATE_REQUEST_STALE_MS = 120_000;

/** Orders two vX.Y.Z versions. */
export function compareVersions(a: string, b: string): number {
  const x = VERSION.exec(a), y = VERSION.exec(b);
  if (!x || !y) throw new Error(`版本号无效：${!x ? a : b}`);
  for (let i = 1; i <= 3; i++) { const d = Number(x[i]) - Number(y[i]); if (d !== 0) return Math.sign(d); }
  return 0;
}

/** Reads the VERSION file written by deploy/package.sh, or package.json in a checkout. */
export function readInstalledVersion(root = fileURLToPath(new URL('../..', import.meta.url))): InstalledVersion {
  let text: string | null = null;
  try { text = readFileSync(join(root, 'VERSION'), 'utf8'); } catch { /* a development checkout */ }
  if (text !== null) {
    const [version = '', commit] = text.split('\n')[0]!.trim().split(/\s+/);
    if (!isVersion(version)) throw new Error(`${join(root, 'VERSION')} 里的版本号无效`);
    return { version, commit: commit && /^[0-9a-f]{7,40}$/.test(commit) ? commit : null, packaged: true };
  }
  const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version?: unknown };
  const tagged = `v${String(version)}`;
  if (!isVersion(tagged)) throw new Error('package.json 里的版本号无效');
  return { version: tagged, commit: null, packaged: false };
}

export const UPDATE_REQUEST_FIELDS = Object.freeze(['id', 'version', 'at']);

export function parseUpdateRequest(raw: unknown): UpdateRequest {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('参数必须是对象');
  const unknownField = Object.keys(raw).find(key => key !== 'from' && !UPDATE_REQUEST_FIELDS.includes(key));
  if (unknownField !== undefined) throw new Error(`不支持的字段：${unknownField.slice(0, 40)}`);
  const missingField = UPDATE_REQUEST_FIELDS.find(key => !Object.hasOwn(raw, key));
  if (missingField !== undefined) throw new Error(`缺少字段：${missingField}`);
  const { id, version, at, from } = raw as Record<string, unknown>;
  if (typeof id !== 'string' || !UUID.test(id)) throw new Error('请求编号无效');
  if (!isVersion(version)) throw new Error('目标版本无效');
  if (typeof at !== 'number' || !Number.isSafeInteger(at)) throw new Error('请求时间无效');
  if (from !== undefined && !isVersion(from)) throw new Error('起始版本无效');
  return { id, version, at, ...(from !== undefined ? { from } : {}) };
}

/** Writes a small file under dir by a private temporary name and a rename, so a reader never sees half of it. */
export function writeHandoff(dir: string, name: string, text: string, chown?: (fd: number) => void): void {
  const temporary = join(dir, `.${name}.${randomBytes(6).toString('hex')}.tmp`);
  try {
    const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try { chown?.(fd); writeSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(temporary, join(dir, name));
  } catch (error) { rmSync(temporary, { force: true }); throw error; }
}
