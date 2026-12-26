// Only used when the normal SQLite conflict cleanup failed. Each independent marker names
// one window to discard, never an amount or an authorization. No read/modify/write races
// between disputes, and acknowledgement only removes the markers that were actually seen.
import { createHash, randomUUID } from 'node:crypto';
import { accessSync, constants, lstatSync, mkdirSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export type CapDispute = { scope: string; slot: string; at: number };
// If the directory itself is unavailable, retain the invalidation across file handles, too.
const unsaved = new Map<string, Map<string, CapDispute>>();
const name = /^[a-z0-9:-]{1,48}$/;
function validate({ scope, slot, at }: CapDispute) {
  if (!name.test(scope) || !name.test(slot) || !Number.isSafeInteger(at) || at <= 0) throw new Error('Invalid CAP dispute');
}

export function capDisputeJournal(file: string) {
  if (file === ':memory:') return undefined;
  const directory = (revision: string) => file + '.cap-disputed-' + createHash('sha256').update(revision).digest('hex');
  function present(path: string, dir: boolean) {
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (!info) return false;
    const uid = process.getuid?.();
    if ((uid !== undefined && info.uid !== uid) || !(dir ? info.isDirectory() : info.isFile() && info.size === 0)) {
      throw new Error('Invalid CAP dispute storage');
    }
    return true;
  }

  function persist(revision: string, item: CapDispute) {
    validate(item);
    const dir = directory(revision);
    if (!present(dir, true)) {
      try { mkdirSync(dir, { mode: 0o700 }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
      if (!present(dir, true)) throw new Error('Missing CAP dispute storage');
    }
    const key = Buffer.from(item.scope + '/' + item.slot).toString('hex');
    const path = join(dir, key + '-' + item.at + '-' + randomUUID());
    writeFileSync(path, '', { flag: 'wx', mode: 0o600, flush: true });
  }

  function record(revision: string, item: CapDispute) {
    try { persist(revision, item); }
    catch {
      const dir = directory(revision);
      const pending = unsaved.get(dir) ?? new Map<string, CapDispute>();
      pending.set([item.scope, item.slot, item.at].join('/'), item);
      unsaved.set(dir, pending);
    }
  }

  function read(revision: string) {
    accessSync(dirname(file), constants.W_OK);
    const dir = directory(revision);
    const pending = unsaved.get(dir);
    if (pending) {
      for (const [key, item] of pending) {
        persist(revision, item);
        pending.delete(key);
      }
      unsaved.delete(dir);
    }
    if (!present(dir, true)) return [];
    return readdirSync(dir).flatMap(entry => {
      const match = /^([a-f0-9]{6,194})-([0-9]{1,16})-[a-f0-9-]{36}$/.exec(entry);
      if (!match) throw new Error('Invalid CAP dispute marker');
      const path = join(dir, entry);
      if (!present(path, false)) return [];
      const [scope, slot, ...rest] = Buffer.from(match[1]!, 'hex').toString('utf8').split('/');
      if (rest.length || !scope || !slot) throw new Error('Invalid CAP dispute key');
      const item = { scope, slot, at: Number(match[2]) };
      validate(item);
      return [{ ...item, done: () => unlinkSync(path) }];
    });
  }
  return { record, read };
}
