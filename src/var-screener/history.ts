// 24 小时内存滚动统计（docs/var-screener.md 第 3 节）：
// 每分钟最多记一条，单标的保留最近 24h（最多 1440 个点），不落盘；重启后重新积累。
import { exactInt32 } from '../core/compact-history.ts';
import type { VarScreenerHistoryStats, VarStatsListing } from './model.ts';

export const HISTORY_WINDOW_MS = 24 * 3_600_000;
export const HISTORY_STEP_MS = 60_000;
export const MAX_HISTORY_SAMPLES = 1440;

interface CachedHistoryStats {
  minCutoffExclusive: number;
  maxCutoffInclusive: number;
  stats: VarScreenerHistoryStats;
}

const INITIAL_RING_CAP = 32;
const SPREAD_SCALE = 10_000;
const MISSING = -0x8000_0000;
type SpreadColumn = Int32Array | Float64Array;

interface Series {
  cap: number;
  head: number;
  len: number;
  times: Float64Array;
  oi: Float64Array;
  spreadBase: SpreadColumn;
  spread1k: SpreadColumn;
  spread100k: SpreadColumn;
  lastAt: number;
  cached: CachedHistoryStats | null;
}

const SCRATCH = new Float64Array(MAX_HISTORY_SAMPLES);

const orNaN = (value: number | null): number => (value !== null && Number.isFinite(value) ? value : Number.NaN);

function createSeries(): Series {
  return {
    cap: INITIAL_RING_CAP,
    head: 0,
    len: 0,
    times: new Float64Array(INITIAL_RING_CAP),
    oi: new Float64Array(INITIAL_RING_CAP),
    spreadBase: new Int32Array(INITIAL_RING_CAP),
    spread1k: new Int32Array(INITIAL_RING_CAP),
    spread100k: new Int32Array(INITIAL_RING_CAP),
    lastAt: -Infinity,
    cached: null,
  };
}

function ringAt(series: Series, offset: number): number {
  const idx = series.head + offset;
  return idx >= series.cap ? idx - series.cap : idx;
}

function growSeries(series: Series): void {
  const nextCap = Math.min(MAX_HISTORY_SAMPLES, series.cap * 2);
  const copy = <T extends SpreadColumn>(src: T, dst: T): T => {
    const tailLen = Math.min(series.len, series.cap - series.head);
    dst.set(src.subarray(series.head, series.head + tailLen), 0);
    if (tailLen < series.len) dst.set(src.subarray(0, series.len - tailLen), tailLen);
    return dst;
  };
  const growSpread = (src: SpreadColumn) => copy(src, src instanceof Int32Array ? new Int32Array(nextCap) : new Float64Array(nextCap));
  series.times = copy(series.times, new Float64Array(nextCap));
  series.oi = copy(series.oi, new Float64Array(nextCap));
  series.spreadBase = growSpread(series.spreadBase);
  series.spread1k = growSpread(series.spread1k);
  series.spread100k = growSpread(series.spread100k);
  series.cap = nextCap;
  series.head = 0;
}

// 上游点差已保留四位小数。缺档与零点差分开，遇到更高精度或哨兵冲突只展开受影响的一列。
function writeSpread(values: SpreadColumn, slot: number, value: number): SpreadColumn {
  if (values instanceof Int32Array) {
    if (Number.isNaN(value)) {
      values[slot] = MISSING;
      return values;
    }
    const encoded = exactInt32(value, SPREAD_SCALE);
    if (Number.isFinite(encoded) && encoded !== MISSING) {
      values[slot] = encoded;
      return values;
    }
    values = Float64Array.from(values, n => n === MISSING ? NaN : n / SPREAD_SCALE);
  }
  values[slot] = value;
  return values;
}

function pushSeries(series: Series, at: number, oi: number, spreadBase: number, spread1k: number, spread100k: number): void {
  if (series.len === series.cap) {
    if (series.cap < MAX_HISTORY_SAMPLES) {
      growSeries(series);
    } else {
      series.head = (series.head + 1) % series.cap;
      series.len--;
    }
  }
  const slot = ringAt(series, series.len);
  series.times[slot] = at;
  series.oi[slot] = oi;
  series.spreadBase = writeSpread(series.spreadBase, slot, spreadBase);
  series.spread1k = writeSpread(series.spread1k, slot, spread1k);
  series.spread100k = writeSpread(series.spread100k, slot, spread100k);
  series.len++;
}

function firstIndexAtOrAfter(series: Series, cutoff: number): number {
  let lo = 0;
  let hi = series.len;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (series.times[ringAt(series, mid)]! < cutoff) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** 迭代三路 Quickselect（中位取三枢轴）：在 O(n) 均摊时间内就地求出第 k 阶统计量，并保证 [0..k-1] <= arr[k]。 */
function nthElement(arr: Float64Array, n: number, k: number): number {
  let lo = 0;
  let hi = n - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const a = arr[lo]!;
    const b = arr[mid]!;
    const c = arr[hi]!;
    const pivot = a < b ? (b < c ? b : a < c ? c : a) : (a < c ? a : b < c ? c : b);
    let lt = lo;
    let i = lo;
    let gt = hi;
    while (i <= gt) {
      const v = arr[i]!;
      if (v < pivot) {
        arr[i] = arr[lt]!;
        arr[lt] = v;
        lt++;
        i++;
      } else if (v > pivot) {
        arr[i] = arr[gt]!;
        arr[gt] = v;
        gt--;
      } else {
        i++;
      }
    }
    if (k < lt) hi = lt - 1;
    else if (k > gt) lo = gt + 1;
    else return arr[k]!;
  }
  return arr[k]!;
}

function medianFromSlice(values: SpreadColumn, head: number, cap: number, len: number, startIdx: number): number | null {
  const span = len - startIdx;
  if (span <= 0) return null;
  const buf = span <= SCRATCH.length ? SCRATCH : new Float64Array(span);
  let count = 0;
  let slot = head + startIdx;
  if (slot >= cap) slot -= cap;
  const packed = values instanceof Int32Array;
  for (let i = 0; i < span; i++) {
    const v = values[slot]!;
    if (++slot === cap) slot = 0;
    if (packed ? v !== MISSING : Number.isFinite(v)) buf[count++] = v;
  }
  if (count === 0) return null;
  const mid = count >> 1;
  const upper = nthElement(buf, count, mid);
  if (count % 2 === 1) return packed ? upper / SPREAD_SCALE : upper;
  let lower = buf[0]!;
  for (let i = 1; i < mid; i++) {
    if (buf[i]! > lower) lower = buf[i]!;
  }
  // 先分别还原再取均值，保持原双精度计算顺序。
  return packed ? (lower / SPREAD_SCALE + upper / SPREAD_SCALE) / 2 : (lower + upper) / 2;
}

function pruneSeries(series: Series, cutoff: number): void {
  let drop = 0;
  while (drop < series.len && series.times[ringAt(series, drop)]! < cutoff) drop++;
  if (drop === 0) return;
  series.head = (series.head + drop) % series.cap;
  series.len -= drop;
  if (series.len === 0) series.head = 0;
  series.cached = null;
}

export class VarScreenerHistory {
  private readonly byTicker = new Map<string, Series>();
  private snapshots = 0;
  private earliestAt: number | null = null;
  private version = 0;

  revision(): number {
    return this.version;
  }

  /** 返回当前滚动统计与 summary.windowHours 保持不变的最晚时间戳（含）。 */
  validUntil(now: number): number {
    let until = Infinity;
    const cutoff = now - HISTORY_WINDOW_MS;
    for (const series of this.byTicker.values()) {
      if (series.len === 0) continue;
      const cached = series.cached;
      const maxCutoff = cached && cutoff > cached.minCutoffExclusive && cutoff <= cached.maxCutoffInclusive
        ? cached.maxCutoffInclusive
        : (() => {
            const idx = firstIndexAtOrAfter(series, cutoff);
            return idx < series.len ? series.times[ringAt(series, idx)]! : Infinity;
          })();
      if (Number.isFinite(maxCutoff)) {
        const edge = maxCutoff + HISTORY_WINDOW_MS;
        if (edge >= now && edge < until) until = edge;
      }
    }
    const oldestAt = this.earliestAt;
    if (oldestAt !== null && this.snapshots > 0 && now >= oldestAt) {
      const spanHours = (now - oldestAt) / 3_600_000;
      if (spanHours < 24) {
        const curTenths = Math.round(spanHours * 10);
        // Math.round(x * 10) transitions at (curTenths + 0.5) / 10 hours.
        const nextEdge = Math.floor(oldestAt + ((curTenths + 0.5) * 360_000)) - 1;
        if (nextEdge >= now && nextEdge < until) until = nextEdge;
      }
    }
    return until;
  }

  record(listings: readonly VarStatsListing[], at: number): void {
    const cutoff = at - HISTORY_WINDOW_MS;
    if (this.earliestAt === null || at < this.earliestAt) this.earliestAt = at;
    this.snapshots++;

    for (const item of listings) {
      let series = this.byTicker.get(item.ticker);
      if (!series) {
        series = createSeries();
        this.byTicker.set(item.ticker, series);
      }
      if (at - series.lastAt < HISTORY_STEP_MS) continue;
      series.lastAt = at;
      series.cached = null;
      pushSeries(
        series,
        at,
        orNaN(item.totalOiUsd),
        orNaN(item.spreadBaseBps),
        orNaN(item.spread1kBps),
        orNaN(item.spread100kBps),
      );
    }

    // 每轮统一裁剪一次，也覆盖本轮没出现的标的。
    let minTime: number | null = null;
    for (const [ticker, series] of this.byTicker) {
      pruneSeries(series, cutoff);
      if (series.len === 0) {
        this.byTicker.delete(ticker);
        continue;
      }
      const first = series.times[series.head]!;
      if (minTime === null || first < minTime) minTime = first;
    }
    this.earliestAt = minTime ?? at;
    this.version++;
  }

  statsOf(ticker: string, now: number): VarScreenerHistoryStats {
    const series = this.byTicker.get(ticker);
    if (!series) {
      return {
        samples: 0,
        oiMedian24h: null,
        spreadBaseMedian24h: null,
        spread1kMedian24h: null,
        spread100kMedian24h: null,
      };
    }
    const cutoff = now - HISTORY_WINDOW_MS;
    const cached = series.cached;
    if (cached && cutoff > cached.minCutoffExclusive && cutoff <= cached.maxCutoffInclusive) {
      return { ...cached.stats };
    }
    const len = series.len;
    const startIdx = firstIndexAtOrAfter(series, cutoff);
    const stats: VarScreenerHistoryStats = {
      samples: len - startIdx,
      oiMedian24h: medianFromSlice(series.oi, series.head, series.cap, len, startIdx),
      spreadBaseMedian24h: medianFromSlice(series.spreadBase, series.head, series.cap, len, startIdx),
      spread1kMedian24h: medianFromSlice(series.spread1k, series.head, series.cap, len, startIdx),
      spread100kMedian24h: medianFromSlice(series.spread100k, series.head, series.cap, len, startIdx),
    };
    series.cached = {
      minCutoffExclusive: startIdx > 0 ? series.times[ringAt(series, startIdx - 1)]! : -Infinity,
      maxCutoffInclusive: startIdx < len ? series.times[ringAt(series, startIdx)]! : Infinity,
      stats,
    };
    return { ...stats };
  }

  summary(now: number): { windowHours: number; totalSnapshots: number; oldestAt: number | null } {
    const oldestAt = this.earliestAt;
    if (oldestAt === null || this.snapshots === 0) {
      return { windowHours: 0, totalSnapshots: this.snapshots, oldestAt: null };
    }
    const spanHours = Math.max(0, Math.min(24, (now - oldestAt) / 3_600_000));
    return {
      windowHours: Math.round(spanHours * 10) / 10,
      totalSnapshots: this.snapshots,
      oldestAt,
    };
  }
}
