// Dedicated CrossEx connection, following cex-wick/setup.ts. Never fall back to Gate keys from other modules.
import { randomBytes } from 'node:crypto';
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readSync,
  renameSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { exactSecretKeys } from '../contracts.ts';
import type { Credentials } from './types.ts';

const FILE = 'crossex-koru-credentials.json';
const MAX_BYTES = 4096;

export function validateCredentials(raw: unknown): Credentials {
  const { key, secret } = exactSecretKeys(raw, ['key', 'secret']);
  if (typeof key !== 'string' || typeof secret !== 'string' ||
      !/^[\x21-\x7e]{1,256}$/.test(key) || !/^[\x21-\x7e]{1,256}$/.test(secret)) {
    throw new Error('CrossEx API 密钥格式无效');
  }
  return { key, secret };
}

/** Re-read before sending. A missing file revokes the connection, an unreadable one must never look absent. */
export function readCredentials(dir: string): Credentials | null {
  const path = join(dir, FILE);
  try {
    let file;
    try { file = lstatSync(path); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
    if (!file.isFile() || file.isSymbolicLink()) throw new Error();
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || stat.dev !== file.dev || stat.ino !== file.ino ||
          stat.size <= 0 || stat.size > MAX_BYTES ||
          (process.platform !== 'win32' && ((stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.()))) {
        throw new Error();
      }
      const buf = Buffer.alloc(stat.size + 1);
      if (readSync(fd, buf) !== stat.size) throw new Error();
      return validateCredentials(JSON.parse(buf.toString('utf8', 0, stat.size)));
    } finally { closeSync(fd); }
  } catch { throw new Error('CrossEx 凭据文件格式或权限异常，已禁止访问'); }
}

export function saveCredentials(dir: string, value: Credentials | null): void {
  const path = join(dir, FILE);
  const credentials = value === null ? null : validateCredentials(value);
  try {
    if (credentials === null) {
      try { unlinkSync(path); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    } else {
      const temp = `${path}.${randomBytes(12).toString('hex')}.tmp`;
      const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try {
        try {
          writeFileSync(fd, JSON.stringify(credentials));
          fsyncSync(fd);
        } finally { closeSync(fd); }
        renameSync(temp, path);
      } catch (error) {
        unlinkSync(temp);
        throw error;
      }
    }
    if (process.platform !== 'win32') {
      const directory = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY);
      try { fsyncSync(directory); } finally { closeSync(directory); }
    }
  } catch { throw new Error('CrossEx 凭据变更无法确认，请重新核对连接状态'); }
}
