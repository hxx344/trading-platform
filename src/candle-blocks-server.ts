import { createHash } from 'node:crypto';
import { CANDLE_TAG, MAX_CANDLE_BLOCKS, type CandleBlockCache, type CandleBlocks } from './candle-blocks.ts';

type TimeRow = { time: number };
type Block<T> = CandleBlockCache<T>[number];

interface SourceMemo {
  spanMs: number;
  sorted: readonly TimeRow[] | null;
  byAt: Map<number, Block<TimeRow>>;
  fullyPartitioned: boolean;
  allBlocks: CandleBlockCache<TimeRow>;
}

// A committed snapshot is immutable. Retaining a few older block versions lets a new or corrected bar travel on its own.
const bySource = new WeakMap<readonly TimeRow[], SourceMemo>();
const closedBlockByFirstRow = new WeakMap<TimeRow, Map<number, Block<TimeRow>>>();
const byTag = new Map<string, Block<TimeRow>>();
let retainedRows = 0;

const fingerprint = (rows: readonly TimeRow[]) => createHash('sha256').update(JSON.stringify(rows)).digest('base64url').slice(0, 22);

function remember<T extends TimeRow>(at: number, rows: T[]): Block<T> {
  const tag = fingerprint(rows);
  const block = { at, tag, rows };
  const existing = byTag.get(tag);
  if (existing) { byTag.delete(tag); retainedRows -= existing.rows.length; }
  byTag.set(tag, block); retainedRows += rows.length;
  while (retainedRows > 96_000 || byTag.size > 4_096) {
    const first = byTag.keys().next().value!;
    retainedRows -= byTag.get(first)!.rows.length;
    byTag.delete(first);
  }
  return block;
}

function rememberOrReuseBlock<T extends TimeRow>(at: number, spanMs: number, sorted: readonly T[], begin: number, end: number): Block<T> {
  const firstRow = sorted[begin]!;
  const len = end - begin;
  const perSpan = closedBlockByFirstRow.get(firstRow);
  const cached = perSpan?.get(spanMs);
  if (cached && cached.at === at && cached.rows.length === len) {
    let sameRefs = true;
    for (let i = 0; i < len; i++) {
      if (cached.rows[i] !== sorted[begin + i]) {
        sameRefs = false;
        break;
      }
    }
    if (sameRefs) return cached as Block<T>;
  }
  const created = remember(at, sorted.slice(begin, end));
  // Only cache completed blocks whose rows were not mutated after slice; pointer comparison above verifies exact object identity.
  let map = perSpan;
  if (!map) {
    map = new Map();
    closedBlockByFirstRow.set(firstRow, map);
  }
  if (map.size < 8) map.set(spanMs, created);
  return created;
}

function normalizeRows<T extends TimeRow>(rows: readonly T[]): readonly T[] {
  let prev = -Infinity;
  let ordered = true;
  for (let i = 0; i < rows.length; i++) {
    const t = rows[i]!.time;
    if (!Number.isSafeInteger(t)) throw Error('历史 K 线时间无效');
    if (t <= prev) ordered = false;
    prev = t;
  }
  if (ordered) return rows;
  const dedup = new Map<number, T>();
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    dedup.set(row.time, row);
  }
  return [...dedup.values()].sort((a, b) => a.time - b.time);
}

function lowerBoundTime<T extends TimeRow>(rows: readonly T[], targetTime: number): number {
  let lo = 0;
  let hi = rows.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (rows[mid]!.time < targetTime) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function lowerBoundChecked<T extends TimeRow>(rows: readonly T[], targetTime: number, tFirst: number, tLast: number): number {
  let lo = 0;
  let hi = rows.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const t = rows[mid]!.time;
    if (!Number.isSafeInteger(t) || t < tFirst || t > tLast) return -1;
    if (t < targetTime) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function upperBoundTime<T extends TimeRow>(rows: readonly T[], targetTime: number): number {
  let lo = 0;
  let hi = rows.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (rows[mid]!.time <= targetTime) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function partitionWindow<T extends TimeRow>(rows: readonly T[], spanMs: number, fromAt: number): CandleBlockCache<T> {
  if (rows.length === 0) return [];
  let memo = bySource.get(rows);
  if (!memo || memo.spanMs !== spanMs) {
    memo = {
      spanMs,
      sorted: null,
      byAt: new Map(),
      fullyPartitioned: false,
      allBlocks: [],
    };
    bySource.set(rows, memo);
  }
  const fullScan = !(fromAt > -Infinity);
  if (fullScan && memo.fullyPartitioned) {
    return memo.allBlocks as CandleBlockCache<T>;
  }
  if (fromAt === Infinity) return [];

  let minBlockAt = -Infinity;
  if (Number.isFinite(fromAt)) {
    const aligned = Math.floor(fromAt / spanMs) * spanMs;
    minBlockAt = aligned + spanMs > fromAt ? aligned : aligned + spanMs;
  }

  let sorted = memo.sorted as readonly T[] | null;
  let begin = 0;
  if (sorted === null) {
    // Fast O(log N + K) window path when querying a suffix window on an already-sorted series (> 256 bars).
    if (!fullScan && minBlockAt > -Infinity && rows.length > 256) {
      const tFirst = rows[0]!.time;
      const tLast = rows[rows.length - 1]!.time;
      if (Number.isSafeInteger(tFirst) && Number.isSafeInteger(tLast) && tFirst <= tLast) {
        const candidateBegin = tLast < minBlockAt ? rows.length : lowerBoundChecked(rows, minBlockAt, tFirst, tLast);
        if (candidateBegin >= 0) {
          let tailValid = true;
          let prev = candidateBegin > 0 ? rows[candidateBegin - 1]!.time : -Infinity;
          if (candidateBegin > 0 && (!Number.isSafeInteger(prev) || prev >= minBlockAt)) {
            tailValid = false;
          }
          for (let i = candidateBegin; tailValid && i < rows.length; i++) {
            const t = rows[i]!.time;
            if (!Number.isSafeInteger(t) || t <= prev) tailValid = false;
            prev = t;
          }
          if (tailValid) {
            sorted = rows;
            begin = candidateBegin;
          }
        }
      }
    }
    if (sorted === null) {
      sorted = normalizeRows(rows);
      memo.sorted = sorted;
      if (sorted.length === 0) return [];
      begin = minBlockAt > -Infinity ? lowerBoundTime(sorted, minBlockAt) : 0;
    }
  } else {
    if (sorted.length === 0) return [];
    begin = minBlockAt > -Infinity ? lowerBoundTime(sorted, minBlockAt) : 0;
  }

  const result: Block<T>[] = [];
  while (begin < sorted.length) {
    const at = Math.floor(sorted[begin]!.time / spanMs) * spanMs;
    const end = lowerBoundTime(sorted, at + spanMs);
    let block = memo.byAt.get(at) as Block<T> | undefined;
    if (!block) {
      block = rememberOrReuseBlock(at, spanMs, sorted, begin, end);
      memo.byAt.set(at, block);
    }
    if (at + spanMs > fromAt) result.push(block);
    begin = end;
  }
  if (fullScan && memo.sorted !== null) {
    memo.allBlocks = result;
    memo.fullyPartitioned = true;
  }
  return result;
}

type Known = { tag: string; first: number; last: number };
function versions(known: string, spanMs: number): Map<number, Known> {
  const tags = new Map<number, Known>();
  if (typeof known !== 'string' || !known || known.length > 12_000) return tags;
  const entries = known.split('.');
  if (entries.length > MAX_CANDLE_BLOCKS) return tags;
  for (const entry of entries) {
    const parts = entry.split(':');
    if (parts.length !== 4) continue;
    const [start, tag, first, last] = parts;
    if (
      start && /^[0-9a-z]{1,11}$/.test(start)
      && tag && CANDLE_TAG.test(tag)
      && first && /^[0-9a-z]{1,9}$/.test(first)
      && last && /^[0-9a-z]{1,9}$/.test(last)
    ) {
      const at = Number.parseInt(start, 36);
      const firstOff = Number.parseInt(first, 36);
      const lastOff = Number.parseInt(last, 36);
      if (
        Number.isSafeInteger(at)
        && at >= 0
        && at % spanMs === 0
        && Number.isSafeInteger(at + firstOff)
        && Number.isSafeInteger(at + lastOff)
        && firstOff <= lastOff
      ) {
        tags.set(at, { tag, first: at + firstOff, last: at + lastOff });
      }
    }
  }
  return tags;
}

export function encodeCandleBlocks<T extends TimeRow>(rows: readonly T[], spanMs: number, known: string, fromAt = -Infinity): CandleBlocks<T> {
  if (!Number.isSafeInteger(spanMs) || spanMs <= 0) throw Error('历史 K 线分段无效');
  const client = versions(known, spanMs);
  const blocks = partitionWindow(rows, spanMs, fromAt).map(block => {
    const { at, tag, rows: blockRows } = block, before = client.get(at);
    if (before?.tag === tag) return { at, tag };
    const prior = before && byTag.get(before.tag);
    if (prior && prior.at === at) {
      const oldRows = new Map(prior.rows.map(row => [row.time, row]));
      const changed = blockRows.filter(row => {
        const old = oldRows.get(row.time);
        oldRows.delete(row.time);
        return old !== row && (!old || JSON.stringify(old) !== JSON.stringify(row));
      });
      const removed = [...oldRows.keys()];
      if (changed.length + removed.length < blockRows.length) return { at, tag, base: prior.tag, rows: changed, removed };
    } else if (before && before.first >= at && before.last < at + spanMs && before.first <= before.last) {
      // Even after a process restart, an unchanged old prefix/suffix proves that only the added hours are needed.
      const sharedStart = lowerBoundTime(blockRows, before.first);
      const sharedEnd = upperBoundTime(blockRows, before.last);
      const sharedLen = sharedEnd - sharedStart;
      if (sharedLen > 0 && sharedLen < blockRows.length) {
        const shared = blockRows.slice(sharedStart, sharedEnd);
        if (fingerprint(shared) === before.tag) {
          const added = sharedStart === 0
            ? blockRows.slice(sharedEnd)
            : sharedEnd === blockRows.length
              ? blockRows.slice(0, sharedStart)
              : [...blockRows.slice(0, sharedStart), ...blockRows.slice(sharedEnd)];
          return { at, tag, base: before.tag, rows: added, removed: [] };
        }
      }
    }
    // If the retained version is unavailable and its interior changed, send this block in full.
    return block;
  });
  return { blocks };
}
