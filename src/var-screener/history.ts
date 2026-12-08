// 24 小时内存滚动统计（docs/var-screener.md 第 3 节）：
// 每分钟最多记一条，单标的保留最近 24h（最多 1440 个点），不落盘；重启后重新积累。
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

interface Series {
  cap: number;
  head: number;
  len: number;
  times: Float64Array;
  oi: Float64Array;
  spreadBase: Float64Array;
  spread1k: Float64Array;
  spread100k: Float64Array;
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
    spreadBase: new Float64Array(INITIAL_RING_CAP),
    spread1k: new Float64Array(INITIAL_RING_CAP),
    spread100k: new Float64Array(INITIAL_RING_CAP),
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
  const copy = (src: Float64Array): Float64Array => {
    const dst = new Float64Array(nextCap);
    const tailLen = Math.min(series.len, series.cap - series.head);
    dst.set(src.subarray(series.head, series.head + tailLen), 0);
    if (tailLen < series.len) dst.set(src.subarray(0, series.len - tailLen), tailLen);
    return dst;
  };
  series.times = copy(series.times);
  series.oi = copy(series.oi);
  series.spreadBase = copy(series.spreadBase);
  series.spread1k = copy(series.spread1k);
  series.spread100k = copy(series.spread100k);
  series.cap = nextCap;
  series.head = 0;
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
  series.spreadBase[slot] = spreadBase;
  series.spread1k[slot] = spread1k;
  series.spread100k[slot] = spread100k;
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

function medianFromSlice(values: Float64Array, head: number, cap: number, len: number, startIdx: number): number | null {
  const span = len - startIdx;
  if (span <= 0) return null;
  const buf = span <= SCRATCH.length ? SCRATCH : new Float64Array(span);
  let count = 0;
  let slot = head + startIdx;
  if (slot >= cap) slot -= cap;
  for (let i = 0; i < span; i++) {
    const v = values[slot]!;
    if (++slot === cap) slot = 0;
    if (Number.isFinite(v)) buf[count++] = v;
  }
  if (count === 0) return null;
  const mid = count >> 1;
  const upper = nthElement(buf, count, mid);
  if (count % 2 === 1) return upper;
  let lower = buf[0]!;
  for (let i = 1; i < mid; i++) {
    if (buf[i]! > lower) lower = buf[i]!;
  }
  return (lower + upper) / 2;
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
      pruneSeries(series, cutoff);
    }

    for (const [ticker, series] of this.byTicker) {
      pruneSeries(series, cutoff);
      if (series.len === 0) this.byTicker.delete(ticker);
    }

    let minTime: number | null = null;
    for (const series of this.byTicker.values()) {
      if (series.len === 0) continue;
      const first = series.times[series.head]!;
      if (minTime === null || first < minTime) minTime = first;
    }
    this.earliestAt = minTime ?? at;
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
