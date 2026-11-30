/** 时间、权益和缺口都以原始快照为准。缺口独立于展示点数，避免降采样把两段数据连起来。 */
export interface EquityPoint { t: number; equity: number; gapBefore?: number }
export interface CurveCoverage {
  from: number | null; to: number | null; samples: number; gaps: number;
  lastGap: { from: number; to: number } | null;
}
export interface AccountCurve { points: EquityPoint[]; coverage: CurveCoverage }
export const EQUITY_ROUND_MERGE_MS = 30_000;

export function sampleExtrema<T>(points: readonly T[], max: number, time: (point: T) => number, value: (point: T) => number): T[] {
  if (!points.length || max <= 0) return [];
  if (points.length <= max) return [...points];
  const first = points[0]!, last = points.at(-1)!;
  if (max === 1) return [last];
  if (max === 2) return [first, last];
  const from = time(first), span = Math.max(1, time(last) - from);
  if (max === 3) {
    let selected = points[1]!, deviation = -1;
    for (let i = 1; i < points.length - 1; i++) {
      const p = points[i]!, baseline = value(first) + (value(last) - value(first)) * (time(p) - from) / span;
      const distance = Math.abs(value(p) - baseline);
      if (distance > deviation) { selected = p; deviation = distance; }
    }
    return [first, selected, last];
  }
  const count = Math.floor((max - 2) / 2);
  const buckets: { low: number; high: number }[] = [];
  for (let i = 1; i < points.length - 1; i++) {
    const p = points[i]!, index = Math.min(count - 1, Math.floor((time(p) - from) / span * count));
    const bucket = buckets[index];
    if (!bucket) { buckets[index] = { low: i, high: i }; continue; }
    if (value(p) < value(points[bucket.low]!)) bucket.low = i;
    if (value(p) > value(points[bucket.high]!)) bucket.high = i;
  }
  const kept = [first];
  for (const bucket of buckets) if (bucket) {
    const { low, high } = bucket;
    kept.push(points[Math.min(low, high)]!);
    if (low !== high) kept.push(points[Math.max(low, high)]!);
  }
  kept.push(last);
  return kept;
}

/** 每轮用三分钟内的各场所快照相加；五分钟采样的间隔与场所之间的对齐容差分开判断。 */
export function accountCurve(series: readonly (readonly EquityPoint[])[], staleMs: number, cadenceMs: number): AccountCurve {
  const points: EquityPoint[] = [];
  const coverage: CurveCoverage = { from: null, to: null, samples: 0, gaps: 0, lastGap: null };
  if (!series.length || series.some(list => !list.length)) return { points, coverage };
  let incompleteSince: number | null = null;
  function gap(from: number, to: number): void {
    coverage.gaps++;
    coverage.lastGap = { from, to };
  }
  function add(t: number, equity: number): void {
    const previous = coverage.to;
    const start = incompleteSince ?? (previous !== null && t - previous > cadenceMs + staleMs ? previous : null);
    if (start !== null) gap(start, t);
    points.push(start !== null && previous !== null ? { t, equity, gapBefore: start + (t - start) / 2 } : { t, equity });
    incompleteSince = null;
    coverage.from ??= t;
    coverage.to = t;
    coverage.samples++;
  }
  if (series.length === 1) {
    for (const point of series[0]!) add(point.t, point.equity);
    return { points, coverage };
  }
  const times = series.flatMap(list => list.map(point => point.t)).sort((a, b) => a - b);
  const indices = series.map(() => -1);
  for (let i = 0; i < times.length; i++) {
    const t = times[i]!;
    if (i + 1 < times.length && times[i + 1]! - t <= EQUITY_ROUND_MERGE_MS) continue;
    let equity = 0, valid = true;
    for (const [v, list] of series.entries()) {
      let cursor = indices[v]!;
      while (cursor + 1 < list.length && list[cursor + 1]!.t <= t) cursor++;
      indices[v] = cursor;
      const point = list[cursor];
      if (!point || t - point.t > staleMs) valid = false;
      else equity += point.equity;
    }
    if (valid) add(t, equity);
    else incompleteSince ??= coverage.to ?? t;
  }
  if (incompleteSince !== null) gap(incompleteSince, times.at(-1)!);
  return { points, coverage };
}

export function sampleEquity(points: readonly EquityPoint[], max: number): EquityPoint[] {
  const sampled = sampleExtrema(points, max, p => p.t, p => p.equity);
  let cursor = 0;
  return sampled.map((point, index) => {
    let gapAt: number | undefined;
    while (cursor < points.length && points[cursor]!.t <= point.t) {
      gapAt ??= points[cursor]!.gapBefore;
      cursor++;
    }
    return index && gapAt !== undefined ? { ...point, gapBefore: gapAt } : { t: point.t, equity: point.equity };
  });
}
