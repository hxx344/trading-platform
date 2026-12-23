// Pure view & SVG geometry helpers for MetricsTrendPanel (zero DOM dependencies, unit-testable).

export type MetricsRange = '1h' | '6h' | '24h' | '7d';

export const METRICS_RANGE_OPTIONS: readonly [MetricsRange, string][] = [
  ['1h', '1 小时'],
  ['6h', '6 小时'],
  ['24h', '24 小时'],
  ['7d', '7 天'],
];

type ServiceKey = 'executor' | 'market' | 'dex' | 'control';
interface RuntimeSample {
  cpuPct: number;
  gcPct: number | null;
  gcMs: number | null;
  gcCount: number | null;
  majorCount: number | null;
  spanMs: number;
}
export interface MetricsPointView {
  runtime?: Partial<Record<ServiceKey, RuntimeSample>>;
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
  sqliteTotalBytes: number | null;
}

export interface MetricsTrendAlertView {
  id: string;
  metric: 'rss' | 'host_memory' | 'sqlite' | 'loop_delay' | 'rate_limit' | 'ws_reconnect';
  severity: 'warn' | 'critical';
  title: string;
  detail: string;
  value: number;
  threshold: number;
}

export interface SqliteFileChange {
  name: string;
  startBytes: number | null;
  endBytes: number | null;
  growthBytes: number | null;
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
    memAvailBytes?: number | null;
    memUsedPct?: number | null;
    sqliteTotalBytes: number | null;
    sqliteTop: { name: string; bytes: number }[];
    sqliteByFile?: {
      from: number;
      to: number;
      coverage: 'complete' | 'partial' | 'unavailable';
      rows: SqliteFileChange[];
    };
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
  if (bytes !== 0 && Math.abs(bytes) < 1024) return `${bytes} B`;
  if (bytes !== 0 && Math.abs(bytes) < MiB) return `${(bytes / 1024).toFixed(1)} KiB`;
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

const CHART_TIME_SHORT_FMT = new Intl.DateTimeFormat('zh-CN', {
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});
const CHART_TIME_LONG_FMT = new Intl.DateTimeFormat('zh-CN', {
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

export function formatChartTime(ts: number, spanMs: number): string {
  if (!Number.isFinite(ts)) return '—';
  return (spanMs > 86_400_000 ? CHART_TIME_LONG_FMT : CHART_TIME_SHORT_FMT).format(new Date(ts));
}

export interface SeriesDescriptor {
  id: string;
  label: string;
  toneClass: string;
  valueOf: (pt: MetricsPointView) => number | null;
  format: (value: number) => string;
}

export const GC_VIEWS = [
  ['gcPct', '占比'], ['gcMs', '耗时'], ['gcCount', '次数'], ['majorCount', '大回收'],
] as const;
export type GcView = typeof GC_VIEWS[number][0];
export function runtimeSeries(field: GcView | 'cpuPct'): SeriesDescriptor[] {
  const services = [['executor', '执行器'], ['market', '行情'], ['dex', 'DEX'], ['control', '控制面']] as const;
  return services.map(([key, label], index) => ({
    id: key + '-' + field, label, toneClass: 'series-' + (index + 1),
    valueOf: point => point.runtime?.[key]?.[field] ?? null,
    format: value => field === 'gcMs' ? formatMs(value) : field === 'gcCount' || field === 'majorCount'
      ? value + ' 次' : value.toFixed(1) + '%',
  }));
}

export const MEMORY_VIEWS = [
  ['exec', '执行器'], ['market', '行情'], ['dex', 'DEX'], ['all', '全部 RSS'],
] as const;
export type MemoryView = typeof MEMORY_VIEWS[number][0];

type MemoryField = `${Exclude<MemoryView, 'all'>}${'Rss' | 'Heap'}Bytes`;
function memoryLine(id: string, label: string, toneClass: string, field: MemoryField): SeriesDescriptor {
  return {
    id, label, toneClass,
    valueOf: p => p[field] == null ? null : p[field] / MiB,
    format: value => `${value.toFixed(1)} MiB`,
  };
}

export function memorySeries(view: MemoryView): SeriesDescriptor[] {
  if (view === 'all') return [
    memoryLine('exec', '执行器', 'series-1', 'execRssBytes'),
    memoryLine('market', '行情', 'series-2', 'marketRssBytes'),
    memoryLine('dex', 'DEX', 'series-3', 'dexRssBytes'),
  ];
  return [
    memoryLine(`${view}-rss`, 'RSS', 'series-1', `${view}RssBytes`),
    memoryLine(`${view}-heap`, 'JS 堆', 'series-2 heap', `${view}HeapBytes`),
  ];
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
  seriesPaths: { id: string; toneClass: string; path: string; isolated: { x: number; y: number }[] }[];
  xOf: (ts: number) => number;
  yOf: (val: number) => number;
}

export const CHART_W = 560;
export const CHART_H = 180;
const PAD_LEFT = 60;
const PAD_RIGHT = 12;
const PAD_TOP = 12;
const PAD_BOTTOM = 30;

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
  bucketMs = 60_000,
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

  // Aggregated timestamps are the last actual sample, not the centre of a bucket.
  // Clamp the inclusive right endpoint to the final bucket just as the server does.
  const lastSlot = Math.ceil(span / bucketMs) - 1;
  const slot = (ts: number) => Math.min(lastSlot, Math.floor((ts - from) / bucketMs));
  const separated = (previous: number, current: number) => bucketMs > 60_000
    ? slot(current) > slot(previous) + 1 : current - previous > bucketMs * 1.5;
  const seriesPaths = series.map(s => {
    const segments: string[] = [];
    let prevTs: number | null = null;
    const isolated: { x: number; y: number }[] = [];
    let single: { x: number; y: number } | null = null;
    for (const pt of points) {
      const val = s.valueOf(pt);
      if (val === null || !Number.isFinite(val)) {
        prevTs = null;
        continue;
      }
      const x = xOf(pt.ts);
      const y = yOf(val);
      const cmd = prevTs === null || separated(prevTs, pt.ts) ? 'M' : 'L';
      // An SVG move without a following line has no ink. Retain it as a separate marker.
      if (cmd === 'M' && single) isolated.push(single);
      single = cmd === 'M' ? { x, y } : null;
      segments.push(`${cmd}${x} ${y}`);
      prevTs = pt.ts;
    }
    if (single) isolated.push(single);
    return { id: s.id, toneClass: s.toneClass, path: segments.join(' '), isolated };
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
