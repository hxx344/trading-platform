import { createHash } from 'node:crypto';
import { MAX_VIEW_LENGTH, MAX_VIEW_PARTS, READ_BASE, READ_VERSION, ReadViewCache, readVersion, type ViewPart } from './read-view.ts';

const DELTA_BLOCK = 48;
const HASH_BASE = 131;
const HASH_TOP_POW = (() => {
  let p = 1;
  for (let i = 1; i < DELTA_BLOCK; i++) p = Math.imul(p, HASH_BASE);
  return p;
})();

function computeBlockHash(str: string, start: number): number {
  let h = 0;
  for (let i = 0; i < DELTA_BLOCK; i++) {
    h = (Math.imul(h, HASH_BASE) + str.charCodeAt(start + i)) | 0;
  }
  return h;
}

function sameBlock(a: string, aStart: number, b: string, bStart: number): boolean {
  for (let i = 0; i < DELTA_BLOCK; i++) {
    if (a.charCodeAt(aStart + i) !== b.charCodeAt(bStart + i)) return false;
  }
  return true;
}

/** Reuse unchanged runs, including rows shifted by a new fill, a correction or a sliding time window. */
function viewDelta(old: string, next: string): string | undefined {
  if (next.length < 256) return;
  let prefix = 0, oldEnd = old.length, end = next.length;
  while (prefix < oldEnd && prefix < end && old.charCodeAt(prefix) === next.charCodeAt(prefix)) prefix++;
  while (oldEnd > prefix && end > prefix && old.charCodeAt(oldEnd - 1) === next.charCodeAt(end - 1)) { oldEnd--; end--; }
  const parts: ViewPart[] = [];
  if (prefix) parts.push([0, prefix]);
  let literal = prefix;
  if (end - prefix >= DELTA_BLOCK && oldEnd - prefix >= DELTA_BLOCK) {
    const anchorCount = ((oldEnd - prefix) / DELTA_BLOCK) | 0;
    const tableSize = 1 << (32 - Math.clz32(Math.max(4, anchorCount * 2 - 1)));
    const mask = tableSize - 1;
    const slotPos = new Int32Array(tableSize).fill(-1);
    const slotHash = new Int32Array(tableSize);
    for (let i = prefix; i + DELTA_BLOCK <= oldEnd; i += DELTA_BLOCK) {
      const h = computeBlockHash(old, i);
      let s = h & mask;
      while (slotPos[s] !== -1) {
        if (slotHash[s] === h && sameBlock(old, slotPos[s]!, old, i)) break;
        s = (s + 1) & mask;
      }
      slotPos[s] = i;
      slotHash[s] = h;
    }
    // Limit unsuccessful searches on entirely different ledgers. A full reply always works.
    let misses = 0;
    let i = prefix;
    let h = computeBlockHash(next, i);
    while (i + DELTA_BLOCK <= end && misses < 65_536) {
      let at = -1;
      let s = h & mask;
      while (slotPos[s] !== -1) {
        if (slotHash[s] === h && sameBlock(old, slotPos[s]!, next, i)) {
          at = slotPos[s]!;
          break;
        }
        s = (s + 1) & mask;
      }
      if (at < 0) {
        if (i + DELTA_BLOCK < end) {
          const dropped = Math.imul(next.charCodeAt(i), HASH_TOP_POW);
          h = (Math.imul((h - dropped) | 0, HASH_BASE) + next.charCodeAt(i + DELTA_BLOCK)) | 0;
        }
        i++;
        misses++;
        continue;
      }
      if (i > literal) parts.push(next.slice(literal, i));
      let count = DELTA_BLOCK;
      while (at + count < oldEnd && i + count < end && old.charCodeAt(at + count) === next.charCodeAt(i + count)) count++;
      parts.push([at, count]);
      if (parts.length >= MAX_VIEW_PARTS - 2) return;
      i += count;
      literal = i;
      if (i + DELTA_BLOCK <= end) h = computeBlockHash(next, i);
    }
  }
  if (literal < end) parts.push(next.slice(literal, end));
  if (end < next.length) parts.push([oldEnd, next.length - end]);
  const patch = JSON.stringify(parts);
  return Buffer.byteLength(patch) + 64 < Buffer.byteLength(next) ? patch : undefined;
}

interface ImmutableViewMemo {
  text: string;
  version: string | null;
  gzip?: Buffer;
  rememberGzip?: (zipped: Buffer) => void;
}

const immutableSnapshots = new WeakMap<object, ImmutableViewMemo | null>();

const MAX_GZIP_CACHE_ENTRIES = 48;
const MAX_GZIP_CACHE_BYTES = 4 * 1024 * 1024;
const gzipByVersion = new Map<string, Buffer>();
let gzipCacheBytes = 0;

function getVersionGzip(version: string): Buffer | undefined {
  const hit = gzipByVersion.get(version);
  if (hit) {
    gzipByVersion.delete(version);
    gzipByVersion.set(version, hit);
  }
  return hit;
}

function setVersionGzip(version: string, zipped: Buffer): void {
  if (zipped.length > MAX_VIEW_LENGTH) return;
  const old = gzipByVersion.get(version);
  if (old) {
    gzipCacheBytes -= old.length;
    gzipByVersion.delete(version);
  }
  gzipByVersion.set(version, zipped);
  gzipCacheBytes += zipped.length;
  while (gzipCacheBytes > MAX_GZIP_CACHE_BYTES || gzipByVersion.size > MAX_GZIP_CACHE_ENTRIES) {
    const oldest = gzipByVersion.keys().next().value!;
    gzipCacheBytes -= gzipByVersion.get(oldest)!.length;
    gzipByVersion.delete(oldest);
  }
}

/** 声明一个只读视图对象构建完成后不再原地修改，使 readViewReply 在重复轮询时跳过 JSON.stringify、SHA-256 与重复 gzip 压缩。 */
export function markImmutableView<T extends object>(view: T): T {
  if (!immutableSnapshots.has(view)) immutableSnapshots.set(view, null);
  return view;
}

export function isImmutableView(view: unknown): view is object {
  return view !== null && typeof view === 'object' && immutableSnapshots.has(view);
}

export interface ReadViewReply {
  status: number;
  text: string;
  headers: Record<string, string>;
  gzip?: Buffer;
  rememberGzip?: (zipped: Buffer) => void;
}

// The HTTP callback can outlive the current route version. Capture only the
// original version and its immutable memo, never a request or response.
function gzipWriter(version: string, memo?: ImmutableViewMemo) {
  return (zipped: Buffer) => {
    if (memo) memo.gzip = zipped;
    setVersionGzip(version, zipped);
  };
}

export function readViewReply(cache: ReadViewCache, key: string, known: string, body: unknown): ReadViewReply {
  // null is marked but not serialized yet. Undefined means mutable.
  const snapshot = body !== null && typeof body === 'object' ? body : undefined;
  let memo = snapshot ? immutableSnapshots.get(snapshot) : undefined;
  let text: string;
  let version: string | null | undefined;
  if (memo) {
    text = memo.text;
    version = memo.version;
  } else {
    text = JSON.stringify(body) ?? '';
  }
  const headers: Record<string, string> = {};
  if (!text || text.length > MAX_VIEW_LENGTH) {
    if (snapshot && memo === null) immutableSnapshots.set(snapshot, { text, version: null });
    cache.delete(key);
    return { status: 200, text, headers };
  }
  const latest = cache.get(key);
  if (version === undefined || version === null) {
    version = latest?.text === text ? latest.version :
      readVersion(createHash('sha256').update(text).digest('hex'), text.length);
    if (snapshot && memo === null) {
      memo = { text, version };
      immutableSnapshots.set(snapshot, memo);
    }
  }
  headers[READ_VERSION] = version;
  if (latest?.version !== version) cache.set(key, { text, version });
  if (known === version) return { status: 204, text: '', headers };
  const baseline = known && known !== '1' ? cache.getVersion(key, known) : undefined;
  if (baseline) {
    const patch = viewDelta(baseline.text, text);
    if (patch !== undefined) { headers[READ_BASE] = known; return { status: 200, text: patch, headers }; }
  }
  return {
    status: 200,
    text,
    headers,
    gzip: memo?.gzip ?? getVersionGzip(version),
    rememberGzip: memo ? (memo.rememberGzip ??= gzipWriter(version, memo)) : gzipWriter(version),
  };
}
