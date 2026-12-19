import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';

const MAX_SCAN_ENTRIES = 512;
const STAT_BATCH_SIZE = 16;
export const SQLITE_TOP_LIMIT = 5;
const SAFE_NAME = /^[A-Za-z0-9._-]{1,120}$/;
const isDatabase = (name: unknown): name is string =>
  typeof name === 'string' && SAFE_NAME.test(name) && /\.sqlite$/i.test(name);

export interface SqliteFileSize {
  name: string;
  bytes: number;
}

const bySize = (a: SqliteFileSize, b: SqliteFileSize) =>
  b.bytes - a.bytes || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

/** A partial scan must never become a zero baseline or a spurious jump after recovery. */
export async function scanSqliteFootprint(dataDir: string) {
  const unavailable = { totalBytes: null, files: [], top: [] };
  try {
    const entries = await readdir(dataDir, { withFileTypes: true });
    const candidates: { name: string; base: string }[] = [];
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const base = entry.name.replace(/-(wal|shm)$/i, '');
      if (!isDatabase(base)) continue;
      if (candidates.length >= MAX_SCAN_ENTRIES) return unavailable;
      candidates.push({ name: entry.name, base });
    }
    const totals = new Map<string, number>();
    let totalBytes = 0;
    for (let i = 0; i < candidates.length; i += STAT_BATCH_SIZE) {
      const slice = candidates.slice(i, i + STAT_BATCH_SIZE);
      const infos = await Promise.all(slice.map(item => stat(join(dataDir, item.name))));
      for (let j = 0; j < slice.length; j++) {
        const info = infos[j]!;
        if (!info.isFile()) return unavailable;
        const base = slice[j]!.base;
        totalBytes += info.size;
        totals.set(base, (totals.get(base) ?? 0) + info.size);
      }
    }
    const files = [...totals].map(([name, bytes]) => ({ name, bytes })).sort(bySize);
    return { totalBytes, files, top: files.slice(0, SQLITE_TOP_LIMIT) };
  } catch {
    // Includes a WAL disappearing between readdir and stat. Other metrics still get sampled.
    return unavailable;
  }
}

function validFiles(items: readonly unknown[]): SqliteFileSize[] {
  const files: SqliteFileSize[] = [];
  const seen = new Set<string>();
  for (const item of items.slice(0, MAX_SCAN_ENTRIES)) {
    if (!item || typeof item !== 'object') continue;
    const { name, bytes } = item as Partial<SqliteFileSize>;
    if (!isDatabase(name) || seen.has(name) || typeof bytes !== 'number' || !Number.isSafeInteger(bytes) || bytes < 0) continue;
    seen.add(name);
    files.push({ name, bytes });
  }
  return files.sort(bySize);
}

/** Older releases load the entire metrics_samples row for each minute, including the top five. */
export function encodeSqliteFiles(files: readonly SqliteFileSize[]) {
  const sorted = validFiles(files);
  return {
    top: JSON.stringify(sorted.slice(0, SQLITE_TOP_LIMIT)),
    extra: sorted.length > SQLITE_TOP_LIMIT ? JSON.stringify(sorted.slice(SQLITE_TOP_LIMIT)) : null,
  };
}

export function sqliteSnapshot(ts: number, total: number | null, raw: unknown, extra: unknown) {
  let files: SqliteFileSize[] = [];
  let complete = false;
  if (total !== null && typeof raw === 'string') {
    try {
      const top: unknown = JSON.parse(raw);
      const more: unknown = typeof extra === 'string' ? JSON.parse(extra) : [];
      if (Array.isArray(top) && Array.isArray(more)) {
        const items = [...top, ...more];
        files = validFiles(items);
        // Legacy rows only included the largest five. Omitted bytes cannot be attributed.
        complete = files.length === items.length && files.reduce((sum, file) => sum + file.bytes, 0) === total;
      }
    } catch { /* malformed historical inventory, keep the independent total */ }
  }
  return { ts, total, files, complete };
}

type Snapshot = ReturnType<typeof sqliteSnapshot>;

export function compareSqliteFiles(first: Snapshot, last: Snapshot) {
  const start = new Map(first.files.map(f => [f.name, f.bytes]));
  const end = new Map(last.files.map(f => [f.name, f.bytes]));
  const names = new Set([...start.keys(), ...end.keys()]);
  const rows = [...names].map(name => {
    const startBytes = start.get(name) ?? (first.complete ? 0 : null);
    const endBytes = end.get(name) ?? (last.complete ? 0 : null);
    const growthBytes = first.ts !== last.ts && startBytes !== null && endBytes !== null
      ? endBytes - startBytes : null;
    return { name, startBytes, endBytes, growthBytes };
  });
  return {
    from: first.ts,
    to: last.ts,
    coverage: first.total === null || last.total === null ? 'unavailable' as const
      : first.complete && last.complete ? 'complete' as const : 'partial' as const,
    rows,
  };
}
