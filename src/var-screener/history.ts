// 24 小时内存滚动统计（docs/var-screener.md 第 3 节）：
// 每分钟最多记一条，单标的保留最近 24h（最多 1440 个点），不落盘；重启后重新积累。
import type { VarScreenerHistoryStats, VarStatsListing } from './model.ts';

export const HISTORY_WINDOW_MS = 24 * 3_600_000;
export const HISTORY_STEP_MS = 60_000;
export const MAX_HISTORY_SAMPLES = 1440;

interface Series {
  times: number[];
  oi: number[];
  spreadBase: number[];
  spread1k: number[];
  spread100k: number[];
  lastAt: number;
}

const orNaN = (value: number | null): number => (value !== null && Number.isFinite(value) ? value : Number.NaN);

function medianFromWindow(times: readonly number[], values: readonly number[], cutoff: number): number | null {
  const valid: number[] = [];
  for (let i = 0; i < times.length; i++) {
    if (times[i]! < cutoff) continue;
    const v = values[i]!;
    if (Number.isFinite(v)) valid.push(v);
  }
  if (valid.length === 0) return null;
  valid.sort((a, b) => a - b);
  const mid = valid.length >> 1;
  return valid.length % 2 === 1 ? valid[mid]! : (valid[mid - 1]! + valid[mid]!) / 2;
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
        series = { times: [], oi: [], spreadBase: [], spread1k: [], spread100k: [], lastAt: -Infinity };
        this.byTicker.set(item.ticker, series);
      }
      if (at - series.lastAt < HISTORY_STEP_MS) continue;
      series.lastAt = at;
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
    let samples = 0;
    for (let i = 0; i < series.times.length; i++) {
      if (series.times[i]! >= cutoff) samples++;
    }
    return {
      samples,
      oiMedian24h: medianFromWindow(series.times, series.oi, cutoff),
      spreadBaseMedian24h: medianFromWindow(series.times, series.spreadBase, cutoff),
      spread1kMedian24h: medianFromWindow(series.times, series.spread1k, cutoff),
      spread100kMedian24h: medianFromWindow(series.times, series.spread100k, cutoff),
    };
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
