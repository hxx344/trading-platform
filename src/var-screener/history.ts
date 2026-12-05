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

interface Series {
  times: number[];
  oi: number[];
  spreadBase: number[];
  spread1k: number[];
  spread100k: number[];
  lastAt: number;
  cached: CachedHistoryStats | null;
}

const SCRATCH = new Float64Array(MAX_HISTORY_SAMPLES);

const orNaN = (value: number | null): number => (value !== null && Number.isFinite(value) ? value : Number.NaN);

function firstIndexAtOrAfter(times: readonly number[], cutoff: number): number {
  let lo = 0;
  let hi = times.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (times[mid]! < cutoff) lo = mid + 1;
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

function medianFromSlice(values: readonly number[], startIdx: number): number | null {
  const len = values.length;
  const span = len - startIdx;
  if (span <= 0) return null;
  const buf = span <= SCRATCH.length ? SCRATCH : new Float64Array(span);
  let count = 0;
  for (let i = startIdx; i < len; i++) {
    const v = values[i]!;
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
  while (drop < series.times.length && series.times[drop]! < cutoff) drop++;
  if (drop === 0) return;
  series.times.splice(0, drop);
  series.oi.splice(0, drop);
  series.spreadBase.splice(0, drop);
  series.spread1k.splice(0, drop);
  series.spread100k.splice(0, drop);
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
        series = { times: [], oi: [], spreadBase: [], spread1k: [], spread100k: [], lastAt: -Infinity, cached: null };
        this.byTicker.set(item.ticker, series);
      }
      if (at - series.lastAt < HISTORY_STEP_MS) continue;
      series.lastAt = at;
      series.cached = null;
      series.times.push(at);
      series.oi.push(orNaN(item.totalOiUsd));
      series.spreadBase.push(orNaN(item.spreadBaseBps));
      series.spread1k.push(orNaN(item.spread1kBps));
      series.spread100k.push(orNaN(item.spread100kBps));
      pruneSeries(series, cutoff);
      if (series.times.length > MAX_HISTORY_SAMPLES) {
        const extra = series.times.length - MAX_HISTORY_SAMPLES;
        series.times.splice(0, extra);
        series.oi.splice(0, extra);
        series.spreadBase.splice(0, extra);
        series.spread1k.splice(0, extra);
        series.spread100k.splice(0, extra);
      }
    }

    for (const [ticker, series] of this.byTicker) {
      pruneSeries(series, cutoff);
      if (series.times.length === 0) this.byTicker.delete(ticker);
    }

    let minTime: number | null = null;
    for (const series of this.byTicker.values()) {
      const first = series.times[0];
      if (first !== undefined && (minTime === null || first < minTime)) minTime = first;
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
    const len = series.times.length;
    const startIdx = firstIndexAtOrAfter(series.times, cutoff);
    const stats: VarScreenerHistoryStats = {
      samples: len - startIdx,
      oiMedian24h: medianFromSlice(series.oi, startIdx),
      spreadBaseMedian24h: medianFromSlice(series.spreadBase, startIdx),
      spread1kMedian24h: medianFromSlice(series.spread1k, startIdx),
      spread100kMedian24h: medianFromSlice(series.spread100k, startIdx),
    };
    series.cached = {
      minCutoffExclusive: startIdx > 0 ? series.times[startIdx - 1]! : -Infinity,
      maxCutoffInclusive: startIdx < len ? series.times[startIdx]! : Infinity,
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
