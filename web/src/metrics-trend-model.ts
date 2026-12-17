// Pure view & SVG geometry helpers for MetricsTrendPanel (zero DOM dependencies, unit-testable).

export type MetricsRange = '1h' | '6h' | '24h' | '7d';

export const METRICS_RANGE_OPTIONS: readonly [MetricsRange, string][] = [
  ['1h', '1 小时'],
  ['6h', '6 小时'],
  ['24h', '24 小时'],
  ['7d', '7 天'],
];

export interface MetricsPointView {
  ts: number;
  cpuPct: number | null;
  memUsedPct: number | null;
  diskUsedPct: number | null;
  execRssBytes: number | null;
  execHeapBytes: number | null;
  execLoopP99Ms: number | null;
  marketRssBytes: number | null;
  marketHeapBytes: number | null;
  marketLoopP99Ms: number | null;
  dexRssBytes: number | null;
  dexHeapBytes: number | null;
  dexLoopP99Ms: number | null;
  rest429: number;
  rest403: number;
  restErrors: number;
  wsReconnects: number;
  wsLiveVenues: number | null;
  wsTotalVenues: number | null;
  sqliteTotalBytes: number;
}

export interface MetricsTrendAlertView {
  id: string;
  metric: 'rss' | 'sqlite' | 'loop_delay' | 'rate_limit' | 'ws_reconnect';
  severity: 'warn' | 'critical';
  title: string;
  detail: string;
  value: number;
  threshold: number;
}

export interface MetricsHistoryPayload {
  available: boolean;
  error: string | null;
  range: MetricsRange;
  now: number;
  from: number;
  to: number;
  sampleIntervalMs: number;
  retentionMs: number;
  bucketMs: number;
  points: MetricsPointView[];
  latest: {
    ts: number;
    sqliteTotalBytes: number;
    sqliteTop: { name: string; bytes: number }[];
    restByVenue: { venue: string; r429: number; r403: number; errors: number }[];
  } | null;
  summary: {
    sampleCount: number;
    maxExecRssBytes: number | null;
    maxMarketRssBytes: number | null;
    maxDexRssBytes: number | null;
    maxExecLoopP99Ms: number | null;
    maxMarketLoopP99Ms: number | null;
    maxDexLoopP99Ms: number | null;
    totalRest429: number;
    totalRest403: number;
    totalRestErrors: number;
    totalWsReconnects: number;
    sqliteGrowthBytes: number | null;
  };
  alerts: MetricsTrendAlertView[];
  writes: { failing: boolean; since: number | null; lastError: string | null };
}

export const metricsHistoryPath = (range: MetricsRange): string => `/api/metrics/history?range=${range}`;

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;

export function formatMib(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return '—';
  if (Math.abs(bytes) >= GiB) return `${(bytes / GiB).toFixed(2)} GiB`;
  return `${(bytes / MiB).toFixed(1)} MiB`;
}

export function formatSignedMib(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return '—';
  const sign = bytes > 0 ? '+' : '';
  return `${sign}${formatMib(bytes)}`;
}

export function formatMs(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return `${value.toFixed(1)} ms`;
}

export function formatChartTime(ts: number, spanMs: number): string {
  return new Date(ts).toLocaleString('zh-CN', {
    ...(spanMs > 86_400_000 ? { month: '2-digit', day: '2-digit' } as const : {}),
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

export interface SeriesDescriptor {
  id: string;
  label: string;
  toneClass: string;
  valueOf: (pt: MetricsPointView) => number | null;
  format: (value: number) => string;
}

export interface ChartGeometry {
  width: number;
  height: number;
  padLeft: number;
  padRight: number;
  padTop: number;
  padBottom: number;
  yMax: number;
  yTicks: number[];
  xAxis: { x: number; label: string }[];
  seriesPaths: { id: string; toneClass: string; path: string; lastPoint: { x: number; y: number } | null }[];
  xOf: (ts: number) => number;
  yOf: (val: number) => number;
}

export const CHART_W = 560;
export const CHART_H = 152;
const PAD_LEFT = 46;
const PAD_RIGHT = 12;
const PAD_TOP = 12;
const PAD_BOTTOM = 24;

function niceCeil(rawMax: number, minFloor: number): number {
  const target = Math.max(minFloor, rawMax * 1.12);
  const mag = 10 ** Math.floor(Math.log10(target));
  const norm = target / mag;
  const step = norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 5 ? 5 : 10;
  return step * mag;
}

/** Builds deterministic responsive SVG paths for a multi-series trend chart (zero inline styles). */
export function buildChartGeometry(
  points: readonly MetricsPointView[],
  series: readonly SeriesDescriptor[],
  from: number,
  to: number,
  minYFloor: number,
): ChartGeometry {
  let maxVal = 0;
  for (const pt of points) {
    for (const s of series) {
      const v = s.valueOf(pt);
      if (v !== null && Number.isFinite(v) && v > maxVal) maxVal = v;
    }
  }
  const yMax = niceCeil(maxVal, minYFloor);
  const yTicks = [0, yMax / 2, yMax];
  const plotW = CHART_W - PAD_LEFT - PAD_RIGHT;
  const plotH = CHART_H - PAD_TOP - PAD_BOTTOM;
  const span = Math.max(1, to - from);
  const xOf = (ts: number) => {
    const ratio = Math.max(0, Math.min(1, (ts - from) / span));
    return Math.round((PAD_LEFT + ratio * plotW) * 10) / 10;
  };
  const yOf = (val: number) => {
    const clamped = Math.max(0, Math.min(yMax, val));
    const ratio = yMax > 0 ? clamped / yMax : 0;
    return Math.round((PAD_TOP + (1 - ratio) * plotH) * 10) / 10;
  };

  // Break the line across large sampling gaps (> 4x typical spacing, minimum 6 minutes).
  const gapBreakMs = Math.max(6 * 60_000, Math.round(span / 20));
  const seriesPaths = series.map(s => {
    const segments: string[] = [];
    let prevTs: number | null = null;
    let lastPoint: { x: number; y: number } | null = null;
    for (const pt of points) {
      const val = s.valueOf(pt);
      if (val === null || !Number.isFinite(val)) {
        prevTs = null;
        continue;
      }
      const x = xOf(pt.ts);
      const y = yOf(val);
      const cmd = prevTs === null || pt.ts - prevTs > gapBreakMs ? 'M' : 'L';
      segments.push(`${cmd}${x} ${y}`);
      prevTs = pt.ts;
      lastPoint = { x, y };
    }
    return { id: s.id, toneClass: s.toneClass, path: segments.join(' '), lastPoint };
  });

  const xAxis = [
    { x: PAD_LEFT, label: formatChartTime(from, span) },
    { x: PAD_LEFT + plotW / 2, label: formatChartTime(from + span / 2, span) },
    { x: PAD_LEFT + plotW, label: formatChartTime(to, span) },
  ];

  return {
    width: CHART_W,
    height: CHART_H,
    padLeft: PAD_LEFT,
    padRight: PAD_RIGHT,
    padTop: PAD_TOP,
    padBottom: PAD_BOTTOM,
    yMax,
    yTicks,
    xAxis,
    seriesPaths,
    xOf,
    yOf,
  };
}

export function nearestPointIndex(points: readonly MetricsPointView[], targetTs: number): number {
  if (!points.length) return -1;
  let lo = 0;
  let hi = points.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (points[mid]!.ts < targetTs) lo = mid + 1;
    else hi = mid;
  }
  if (lo > 0 && Math.abs(points[lo - 1]!.ts - targetTs) <= Math.abs(points[lo]!.ts - targetTs)) {
    return lo - 1;
  }
  return lo;
}
