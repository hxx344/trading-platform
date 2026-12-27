import { SERVICES, createRuntimeDeltas, type MetricService, type RuntimeCounters, type RuntimeSeries } from '../core/runtime-metrics.ts';
// Persistent 60s time-series operational metrics and trend warnings (docs/observability.md).
// Stored in an independent database `metrics-history.sqlite` (`CREATE TABLE IF NOT EXISTS`, WAL, bounded size/retention)
// so rolling back to v0.307.1 is completely lossless. Never returns absolute paths, hostnames, PIDs, or credentials.
import { basename, dirname } from 'node:path';
import type { StatementSync } from 'node:sqlite';
import { openManagedSqlite } from '../core/sqlite-base.ts';
import type { HostStatus } from '../host-status.ts';
import type { PerpetualStatusView } from '../monitor/perpetual.ts';
import { redactDiagnostic } from '../redact-diagnostic.ts';
import { markImmutableView } from '../read-view-server.ts';
import { SQLITE_TOP_LIMIT, compareSqliteFiles, encodeSqliteFiles, scanSqliteFootprint, sqliteSnapshot, type SqliteFileSize } from './metrics-sqlite.ts';

export { scanSqliteFootprint };

export const METRICS_HISTORY_FILE = 'metrics-history.sqlite';
export const METRICS_SAMPLE_MS = 60_000;
export const METRICS_RETENTION_MS = 7 * 24 * 3_600_000;
export const METRICS_MAX_ROWS = 12_000;
export const METRICS_MAX_POINTS = 240;
export const METRICS_VIEW_CACHE_TTL_MS = 15_000;
const PRUNE_EVERY_MS = 3_600_000;
const BUSY_TIMEOUT_MS = 200;
const MAX_REST_VENUES = 16;

export const METRICS_RANGES = Object.freeze({
  '1h': 3_600_000,
  '6h': 6 * 3_600_000,
  '24h': 24 * 3_600_000,
  '7d': METRICS_RETENTION_MS,
} as const);
export type MetricsRange = keyof typeof METRICS_RANGES;

export function isMetricsRange(value: unknown): value is MetricsRange {
  return typeof value === 'string' && Object.hasOwn(METRICS_RANGES, value);
}

export interface ProcessMetricsSlice {
  rss: number;
  heapUsed: number;
  loopDelayMs: number | null;
}

export interface VenueRestCounts {
  r429: number;
  r403: number;
  errors: number;
}

export interface MetricsSampleInput {
  runtime?: RuntimeSeries;
  ts?: number;
  cpuPct: number | null;
  memUsedPct: number | null;
  memAvailBytes: number | null;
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
  rest429Delta: number;
  rest403Delta: number;
  restErrorDelta: number;
  restByVenue?: Readonly<Record<string, VenueRestCounts>>;
  wsReconnectDelta: number;
  wsReconnectTotal: number;
  wsLiveVenues: number | null;
  wsTotalVenues: number | null;
  sqliteTotalBytes: number | null;
  sqliteTop: readonly SqliteFileSize[];
  sqliteFiles?: readonly SqliteFileSize[];
}

export interface MetricsPoint {
  runtime?: RuntimeSeries;
  ts: number;
  cpuPct: number | null;
  memUsedPct: number | null;
  memAvailBytes: number | null;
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

export interface MetricsTrendAlert {
  id: string;
  metric: 'rss' | 'host_memory' | 'sqlite' | 'loop_delay' | 'rate_limit' | 'ws_reconnect';
  severity: 'warn' | 'critical';
  title: string;
  detail: string;
  value: number;
  threshold: number;
}

export interface MetricsHistoryView {
  available: boolean;
  error: string | null;
  range: MetricsRange;
  now: number;
  from: number;
  to: number;
  sampleIntervalMs: number;
  retentionMs: number;
  bucketMs: number;
  points: MetricsPoint[];
  latest: {
    ts: number;
    memAvailBytes: number | null;
    memUsedPct: number | null;
    sqliteTotalBytes: number | null;
    sqliteTop: SqliteFileSize[];
    sqliteByFile: ReturnType<typeof compareSqliteFiles>;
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
  alerts: MetricsTrendAlert[];
  writes: { failing: boolean; since: number | null; lastError: string | null };
}

interface StoredRow {
  ts: number;
  cpuPct: number | null;
  memUsedPct: number | null;
  memAvailBytes: number | null;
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
  rest429Delta: number;
  rest403Delta: number;
  restErrorDelta: number;
  restByVenueJson: string | null;
  wsReconnectDelta: number;
  wsReconnectTotal: number;
  wsLiveVenues: number | null;
  wsTotalVenues: number | null;
  sqliteTotalBytes: number | null;
}

const KNOWN_VENUES = [
  ['binance', /\bbinance\b|币安|fapi\.binance/i],
  ['okx', /\bokx\b/i],
  ['bybit', /\bbybit\b/i],
  ['gate', /\bgate(?:\.io)?\b/i],
  ['bitget', /\bbitget\b/i],
  ['hyperliquid', /\bhyperliquid\b|\bhl[-_]?xyz\b/i],
  ['lighter', /\blighter\b/i],
  ['variational', /\bvariational\b|\bvar\b/i],
  ['aster', /\baster\b/i],
  ['deribit', /\bderibit\b/i],
  ['feishu', /飞书|feishu/i],
  ['cow', /\bcow\b/i],
  ['morpho', /\bmorpho\b/i],
] as const;

const SAFE_VENUE_RE = /^[a-z0-9_-]{1,24}$/;

function cleanVenue(raw: string): string {
  const lowered = raw.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '');
  return SAFE_VENUE_RE.test(lowered) ? lowered : 'other';
}

function numOrNull(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  return null;
}

function intOrZero(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.max(0, Math.trunc(value));
  return 0;
}

function round1(value: number | null): number | null {
  return value === null || !Number.isFinite(value) ? null : Math.round(value * 10) / 10;
}

function maxNullable(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return Math.max(a, b);
}

/**
 * Lightweight in-process REST 429/403 & error counter that observes service log lines and explicit records,
 * returning bounded per-interval deltas without holding raw error strings or URLs.
 */
export function createRestTelemetryTracker() {
  let r429 = 0;
  let r403 = 0;
  let errors = 0;
  const byVenue = new Map<string, VenueRestCounts>();

  function bump(venueRaw: string, kind: '429' | '403' | 'error'): void {
    const venue = cleanVenue(venueRaw);
    if (kind === '429') r429 += 1;
    else if (kind === '403') r403 += 1;
    else errors += 1;
    let bucket = byVenue.get(venue);
    if (!bucket) {
      if (byVenue.size >= MAX_REST_VENUES) bucket = byVenue.get('other') ?? { r429: 0, r403: 0, errors: 0 };
      else bucket = { r429: 0, r403: 0, errors: 0 };
      byVenue.set(byVenue.size >= MAX_REST_VENUES ? 'other' : venue, bucket);
    }
    if (kind === '429') bucket.r429 += 1;
    else if (kind === '403') bucket.r403 += 1;
    else bucket.errors += 1;
  }

  function detectVenue(text: string): string {
    for (const [id, pattern] of KNOWN_VENUES) {
      if (pattern.test(text)) return id;
    }
    return 'other';
  }

  function observeLogLine(text: string, level: 'alert' | 'problem' | 'info'): void {
    const has429 = /\bHTTP\s*(?:429|418)\b|\b(?:429|418)\b.*(?:限流|rate.?limit|too many requests)|(?:限流|rate.?limit|too many requests).*\b(?:429|418)\b|接口限流/i.test(text);
    const has403 = /\bHTTP\s*403\b|WAF\s*403|403\s*(?:Forbidden|冷却|限流)|(?:Binance|币安|资金费|接口).*403\b/i.test(text);
    if (has429) {
      bump(detectVenue(text), '429');
      return;
    }
    if (has403) {
      bump(detectVenue(text), '403');
      return;
    }
    if (level !== 'info' && /\bHTTP\s*5\d\d\b|REST|接口返回|读取失败|请求失败|连接失败|拉取失败|查询失败|超时/i.test(text)) {
      bump(detectVenue(text), 'error');
    }
  }

  function drain(): { r429: number; r403: number; errors: number; byVenue: Record<string, VenueRestCounts> } {
    const out: Record<string, VenueRestCounts> = {};
    for (const [venue, counts] of byVenue) {
      out[venue] = { r429: counts.r429, r403: counts.r403, errors: counts.errors };
    }
    const snapshot = { r429, r403, errors, byVenue: out };
    r429 = 0;
    r403 = 0;
    errors = 0;
    byVenue.clear();
    return snapshot;
  }

  return { record: bump, observeLogLine, drain };
}
export type RestTelemetryTracker = ReturnType<typeof createRestTelemetryTracker>;

const MiB = 1024 * 1024;
const RSS_WARN: Record<'executor' | 'market' | 'dex', number> = {
  executor: 320 * MiB,
  market: 320 * MiB,
  dex: 440 * MiB,
};
const RSS_CRIT: Record<'executor' | 'market' | 'dex', number> = {
  executor: 450 * MiB,
  market: 450 * MiB,
  dex: 560 * MiB,
};
const HOST_LOW_BYTES = 512 * MiB;
const HOST_CRIT_BYTES = 256 * MiB;
const HOST_LOW_PCT = 10;
const HOST_LOW_PCT_CAP = 2048 * MiB;
const MEMORY_MIN_SAMPLES = 3;
const LOOP_WARN_MS = 50;
const LOOP_CRIT_MS = 120;
const SQLITE_GROWTH_WARN_BYTES = 128 * MiB;
const SQLITE_GROWTH_CRIT_BYTES = 512 * MiB;
const SQLITE_TOTAL_CRIT_BYTES = 2 * 1024 * MiB;
const RATE_LIMIT_RECENT_WARN = 5;
const RATE_LIMIT_RECENT_CRIT = 20;
const WS_RECONNECT_RECENT_WARN = 5;
const WS_RECONNECT_RECENT_CRIT = 15;

function tailMedian(values: readonly number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function memoryPressure(p: MetricsPoint): 'critical' | 'low' | 'ample' | 'unknown' {
  const bytes = p.memAvailBytes;
  if (bytes === null || !Number.isFinite(bytes) || bytes < 0) return 'unknown';
  if (bytes <= HOST_CRIT_BYTES) return 'critical';
  if (bytes <= HOST_LOW_BYTES) return 'low';
  if (bytes > HOST_LOW_PCT_CAP) return 'ample';
  if (p.memUsedPct === null || !Number.isFinite(p.memUsedPct)) return 'unknown';
  return p.memUsedPct >= 100 - HOST_LOW_PCT ? 'low' : 'ample';
}

function memoryAlerts(tail: readonly MetricsPoint[]): MetricsTrendAlert[] {
  const alerts: MetricsTrendAlert[] = [];
  const samples = tail.map(point => ({ point, pressure: memoryPressure(point) }));
  const low = samples.filter(s => s.pressure === 'critical' || s.pressure === 'low');
  if (low.length >= MEMORY_MIN_SAMPLES) {
    const severe = low.filter(s => s.pressure === 'critical');
    const critical = severe.length >= MEMORY_MIN_SAMPLES;
    const hits = critical ? severe : low;
    const available = tailMedian(hits.map(s => s.point.memAvailBytes!))!;
    const relative = hits.some(s => s.point.memAvailBytes! > HOST_LOW_BYTES);
    const threshold = critical ? HOST_CRIT_BYTES : relative ? HOST_LOW_PCT_CAP : HOST_LOW_BYTES;
    const rule = relative ? '可用 ≤ 512 MiB 或可用 ≤ 10% 且 ≤ 2 GiB' : `可用 ≤ ${threshold / MiB} MiB`;
    alerts.push({
      id: 'host-memory', metric: 'host_memory', severity: critical ? 'critical' : 'warn',
      title: critical ? '服务器可用内存严重不足' : '服务器可用内存偏低',
      detail: `近 5 分钟有 ${hits.length} 次触发（${rule}），这些样本中位 ${(available / MiB).toFixed(1)} MiB`,
      value: Math.round(available), threshold,
    });
  }

  const checkRss = (key: 'executor' | 'market' | 'dex', label: string, pick: (p: MetricsPoint) => number | null) => {
    // Match RSS and host pressure on the same raw sample. Missing host data cannot lower a warning.
    const elevated = samples.flatMap(({ point, pressure }) => {
      const rss = pick(point);
      if (rss === null || rss < RSS_WARN[key] || (pressure === 'ample' && rss < RSS_CRIT[key])) return [];
      return [{ rss, pressure }];
    });
    if (elevated.length < MEMORY_MIN_SAMPLES) return;
    const severe = elevated.filter(s => s.rss >= RSS_CRIT[key] && s.pressure !== 'ample');
    const critical = severe.length >= MEMORY_MIN_SAMPLES;
    const hits = critical ? severe : elevated;
    const med = tailMedian(hits.map(s => s.rss))!;
    const unknown = hits.filter(s => s.pressure === 'unknown').length;
    const ample = hits.filter(s => s.pressure === 'ample').length;
    const tight = hits.length - unknown - ample;
    const threshold = critical || ample === hits.length ? RSS_CRIT[key] : RSS_WARN[key];
    const evidence = [
      ample ? `${ample} 次余量充足，按警告提示` : '',
      tight ? `${tight} 次服务器余量偏低` : '',
      unknown ? `${unknown} 次可用内存信息不足，按 RSS 判定` : '',
    ].filter(Boolean);
    alerts.push({
      id: `rss-${key}`, metric: 'rss', severity: critical ? 'critical' : 'warn',
      title: `${label} RSS ${critical ? '持续高水位' : '偏高'}`,
      detail: `近 5 分钟有 ${hits.length} 次达到 ${threshold / MiB} MiB，命中样本中位数 ${(med / MiB).toFixed(1)} MiB，${evidence.join('，')}`,
      value: Math.round(med), threshold,
    });
  };
  checkRss('executor', '执行器', p => p.execRssBytes);
  checkRss('market', '行情服务', p => p.marketRssBytes);
  checkRss('dex', 'DEX 价差', p => p.dexRssBytes);
  return alerts;
}

const RECENT_METRICS_WINDOW_MS = 5 * 60_000;
const RECENT_WS_WINDOW_MS = 10 * 60_000;

/**
 * Computes deterministic, actionable trend alerts from chronological raw 1-minute metric points.
 * Recent watermarks/spikes (RSS, event loop p99, 429/403, WS reconnects) always evaluate a fixed
 * recent window (5 min / 10 min) so long ranges (24h / 7d) never inflate thresholds on downsampled buckets;
 * only SQLite net growth compares the queried window's first and last points.
 */
export function computeMetricsAlerts(
  points: readonly MetricsPoint[],
  options: { recentAnchorTs?: number } = {},
): MetricsTrendAlert[] {
  if (!points.length) return [];
  const alerts: MetricsTrendAlert[] = [];
  const anchorTs = options.recentAnchorTs ?? points[points.length - 1]!.ts;
  const recent5m = points.filter(p => p.ts >= anchorTs - RECENT_METRICS_WINDOW_MS && p.ts <= anchorTs);
  const tail = recent5m.length > 5 ? recent5m.slice(recent5m.length - 5) : recent5m;
  const recent10m = points.filter(p => p.ts >= anchorTs - RECENT_WS_WINDOW_MS && p.ts <= anchorTs);
  const wsTail = recent10m.length > 10 ? recent10m.slice(recent10m.length - 10) : recent10m;

  alerts.push(...memoryAlerts(tail));

  const checkLoop = (key: 'executor' | 'market' | 'dex', label: string, pick: (p: MetricsPoint) => number | null) => {
    const vals = tail.map(pick).filter((v): v is number => v !== null);
    if (!vals.length) return;
    const med = tailMedian(vals)!;
    const highCount = vals.filter(v => v >= LOOP_WARN_MS).length;
    const critCount = vals.filter(v => v >= LOOP_CRIT_MS).length;
    const isCrit = vals.length >= 3 ? critCount >= 2 || med >= LOOP_CRIT_MS : med >= LOOP_CRIT_MS;
    const isWarn = vals.length >= 3 ? highCount >= 3 || med >= LOOP_WARN_MS : med >= LOOP_WARN_MS;
    if (!isCrit && !isWarn) return;
    const threshold = isCrit ? LOOP_CRIT_MS : LOOP_WARN_MS;
    const hits = isCrit ? critCount : highCount;
    const countTriggered = vals.length >= 3 && hits >= (isCrit ? 2 : 3);
    const evidence = countTriggered
      ? `${hits} 次达到 ${threshold} ms，中位数 ${med.toFixed(1)} ms`
      : `中位数 ${med.toFixed(1)} ms 达到 ${threshold} ms 阈值`;
    alerts.push({
      id: `loop-${key}`,
      metric: 'loop_delay',
      severity: isCrit ? 'critical' : 'warn',
      title: `${label} 事件循环 p99 ${isCrit ? '严重告警' : '偏高'}`,
      detail: `近 5 分钟 ${vals.length} 次有效采样中，${evidence}`,
      value: Math.round(med * 10) / 10,
      threshold,
    });
  };
  checkLoop('executor', '执行器', p => p.execLoopP99Ms);
  checkLoop('market', '行情服务', p => p.marketLoopP99Ms);
  checkLoop('dex', 'DEX 价差', p => p.dexLoopP99Ms);

  const firstSqlite = points[0]!.sqliteTotalBytes;
  const lastSqlite = points[points.length - 1]!.sqliteTotalBytes;
  if (lastSqlite !== null && lastSqlite >= SQLITE_TOTAL_CRIT_BYTES) {
    alerts.push({
      id: 'sqlite-total', metric: 'sqlite', severity: 'critical',
      title: 'SQLite 总占用达到容量阈值',
      detail: `最近采样总计 ${(lastSqlite / MiB).toFixed(1)} MiB，容量阈值 ${SQLITE_TOTAL_CRIT_BYTES / MiB} MiB（含 WAL 和 SHM）`,
      value: lastSqlite, threshold: SQLITE_TOTAL_CRIT_BYTES,
    });
  }
  if (points.length >= 2 && firstSqlite !== null && lastSqlite !== null) {
    const growth = lastSqlite - firstSqlite;
    const relative = firstSqlite > 0 && growth >= 32 * MiB && growth / firstSqlite >= 0.3;
    if (growth >= SQLITE_GROWTH_WARN_BYTES || relative) {
      const critical = growth >= SQLITE_GROWTH_CRIT_BYTES;
      const threshold = critical ? SQLITE_GROWTH_CRIT_BYTES : growth >= SQLITE_GROWTH_WARN_BYTES
        ? SQLITE_GROWTH_WARN_BYTES : Math.max(32 * MiB, Math.ceil(firstSqlite * 0.3));
      const pct = firstSqlite > 0 ? `（+${(100 * growth / firstSqlite).toFixed(1)}%）` : '';
      alerts.push({
        id: 'sqlite-growth', metric: 'sqlite', severity: critical ? 'critical' : 'warn',
        title: critical ? 'SQLite 区间增长过快' : 'SQLite 区间增长较快',
        detail: `区间净增 ${(growth / MiB).toFixed(1)} MiB${pct}，可在分库统计中查看来源`,
        value: growth, threshold,
      });
    }
  }

  const recent429 = tail.reduce((s, p) => s + p.rest429, 0);
  const recent403 = tail.reduce((s, p) => s + p.rest403, 0);
  const recentRl = recent429 + recent403;
  if (recentRl >= RATE_LIMIT_RECENT_CRIT || recent403 >= 3) {
    alerts.push({
      id: 'rate-limit-spike',
      metric: 'rate_limit',
      severity: 'critical',
      title: '交易所 REST 429/403 限流突增',
      detail: `近 5 分钟出现 ${recent429} 次 429 与 ${recent403} 次 403，存在被冷却或 WAF 拦截风险`,
      value: recentRl,
      threshold: RATE_LIMIT_RECENT_CRIT,
    });
  } else if (recentRl >= RATE_LIMIT_RECENT_WARN || recent403 >= 1) {
    alerts.push({
      id: 'rate-limit-spike',
      metric: 'rate_limit',
      severity: 'warn',
      title: '交易所 REST 429/403 限流抬头',
      detail: `近 5 分钟出现 ${recent429} 次 429 与 ${recent403} 次 403，请留意请求频次`,
      value: recentRl,
      threshold: RATE_LIMIT_RECENT_WARN,
    });
  }

  const recentWs = wsTail.reduce((s, p) => s + p.wsReconnects, 0);
  if (recentWs >= WS_RECONNECT_RECENT_CRIT) {
    alerts.push({
      id: 'ws-reconnect-burst',
      metric: 'ws_reconnect',
      severity: 'critical',
      title: '永续行情 WS 频繁断线重连',
      detail: `近 10 分钟累计重连 ${recentWs} 次，行情推送稳定性下降`,
      value: recentWs,
      threshold: WS_RECONNECT_RECENT_CRIT,
    });
  } else if (recentWs >= WS_RECONNECT_RECENT_WARN) {
    alerts.push({
      id: 'ws-reconnect-burst',
      metric: 'ws_reconnect',
      severity: 'warn',
      title: '永续行情 WS 重连次数偏多',
      detail: `近 10 分钟累计重连 ${recentWs} 次，请关注上游网络状态`,
      value: recentWs,
      threshold: WS_RECONNECT_RECENT_WARN,
    });
  }

  return alerts;
}

function buildAlertPoints(stored: readonly StoredRow[], to: number): MetricsPoint[] {
  if (!stored.length) return [];
  const cutoff = to - RECENT_WS_WINDOW_MS;
  const recentRows: StoredRow[] = [];
  for (let i = stored.length - 1; i >= 0; i--) {
    const row = stored[i]!;
    if (row.ts < cutoff) break;
    recentRows.push(row);
    if (recentRows.length >= 12) break;
  }
  recentRows.reverse();
  const firstRow = stored[0]!;
  const lastRow = stored[stored.length - 1]!;
  const picked: StoredRow[] = [];
  if (!recentRows.length || recentRows[0] !== firstRow) picked.push(firstRow);
  picked.push(...recentRows);
  if (picked[picked.length - 1] !== lastRow) picked.push(lastRow);
  return picked.map(toPoint);
}

function toStoredRow(raw: Record<string, unknown>): StoredRow {
  return {
    ts: intOrZero(raw.ts),
    cpuPct: numOrNull(raw.cpu_pct),
    memUsedPct: numOrNull(raw.mem_used_pct),
    memAvailBytes: numOrNull(raw.mem_avail_bytes),
    diskUsedPct: numOrNull(raw.disk_used_pct),
    execRssBytes: numOrNull(raw.exec_rss_bytes),
    execHeapBytes: numOrNull(raw.exec_heap_bytes),
    execLoopP99Ms: numOrNull(raw.exec_loop_p99_ms),
    marketRssBytes: numOrNull(raw.market_rss_bytes),
    marketHeapBytes: numOrNull(raw.market_heap_bytes),
    marketLoopP99Ms: numOrNull(raw.market_loop_p99_ms),
    dexRssBytes: numOrNull(raw.dex_rss_bytes),
    dexHeapBytes: numOrNull(raw.dex_heap_bytes),
    dexLoopP99Ms: numOrNull(raw.dex_loop_p99_ms),
    rest429Delta: intOrZero(raw.rest_429_delta),
    rest403Delta: intOrZero(raw.rest_403_delta),
    restErrorDelta: intOrZero(raw.rest_error_delta),
    restByVenueJson: typeof raw.rest_by_venue_json === 'string' ? raw.rest_by_venue_json : null,
    wsReconnectDelta: intOrZero(raw.ws_reconnect_delta),
    wsReconnectTotal: intOrZero(raw.ws_reconnect_total),
    wsLiveVenues: numOrNull(raw.ws_live_venues),
    wsTotalVenues: numOrNull(raw.ws_total_venues),
    sqliteTotalBytes: numOrNull(raw.sqlite_total_bytes),
  };
}

function toPoint(row: StoredRow): MetricsPoint {
  return {
    ts: row.ts,
    cpuPct: round1(row.cpuPct),
    memUsedPct: round1(row.memUsedPct),
    memAvailBytes: row.memAvailBytes,
    diskUsedPct: round1(row.diskUsedPct),
    execRssBytes: row.execRssBytes,
    execHeapBytes: row.execHeapBytes,
    execLoopP99Ms: round1(row.execLoopP99Ms),
    marketRssBytes: row.marketRssBytes,
    marketHeapBytes: row.marketHeapBytes,
    marketLoopP99Ms: round1(row.marketLoopP99Ms),
    dexRssBytes: row.dexRssBytes,
    dexHeapBytes: row.dexHeapBytes,
    dexLoopP99Ms: round1(row.dexLoopP99Ms),
    rest429: row.rest429Delta,
    rest403: row.rest403Delta,
    restErrors: row.restErrorDelta,
    wsReconnects: row.wsReconnectDelta,
    wsLiveVenues: row.wsLiveVenues,
    wsTotalVenues: row.wsTotalVenues,
    sqliteTotalBytes: row.sqliteTotalBytes,
  };
}

function createBuckets(from: number, to: number, reduce: boolean) {
  const span = Math.max(METRICS_SAMPLE_MS, to - from);
  const bucketMs = reduce ? Math.max(METRICS_SAMPLE_MS, Math.ceil(span / METRICS_MAX_POINTS)) : METRICS_SAMPLE_MS;
  const points: MetricsPoint[] = [];
  let previousIndex = -1;
  function append(row: StoredRow) {
    const idx = Math.min(METRICS_MAX_POINTS - 1, Math.floor(Math.max(0, row.ts - from) / bucketMs));
    const prev = points.at(-1);
    if (!reduce || !prev || previousIndex !== idx) {
      points.push(toPoint(row));
      previousIndex = idx;
      return;
    }
    prev.ts = Math.max(prev.ts, row.ts);
    prev.cpuPct = round1(maxNullable(prev.cpuPct, row.cpuPct));
    prev.memUsedPct = round1(maxNullable(prev.memUsedPct, row.memUsedPct));
    if (row.memAvailBytes !== null) prev.memAvailBytes = Math.min(prev.memAvailBytes ?? Infinity, row.memAvailBytes);
    prev.diskUsedPct = round1(maxNullable(prev.diskUsedPct, row.diskUsedPct));
    prev.execRssBytes = maxNullable(prev.execRssBytes, row.execRssBytes);
    prev.execHeapBytes = maxNullable(prev.execHeapBytes, row.execHeapBytes);
    prev.execLoopP99Ms = round1(maxNullable(prev.execLoopP99Ms, row.execLoopP99Ms));
    prev.marketRssBytes = maxNullable(prev.marketRssBytes, row.marketRssBytes);
    prev.marketHeapBytes = maxNullable(prev.marketHeapBytes, row.marketHeapBytes);
    prev.marketLoopP99Ms = round1(maxNullable(prev.marketLoopP99Ms, row.marketLoopP99Ms));
    prev.dexRssBytes = maxNullable(prev.dexRssBytes, row.dexRssBytes);
    prev.dexHeapBytes = maxNullable(prev.dexHeapBytes, row.dexHeapBytes);
    prev.dexLoopP99Ms = round1(maxNullable(prev.dexLoopP99Ms, row.dexLoopP99Ms));
    prev.rest429 += row.rest429Delta;
    prev.rest403 += row.rest403Delta;
    prev.restErrors += row.restErrorDelta;
    prev.wsReconnects += row.wsReconnectDelta;
    prev.wsLiveVenues = row.wsLiveVenues ?? prev.wsLiveVenues;
    prev.wsTotalVenues = row.wsTotalVenues ?? prev.wsTotalVenues;
    prev.sqliteTotalBytes = maxNullable(prev.sqliteTotalBytes, row.sqliteTotalBytes);
  }
  return { points, bucketMs, append };
}

function createRestTotals() {
  const totals = new Map<string, VenueRestCounts>();
  function add(row: StoredRow) {
    if (!row.restByVenueJson) return;
    try {
      const parsed: unknown = JSON.parse(row.restByVenueJson);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
      for (const [key, val] of Object.entries(parsed)) {
        if (!val || typeof val !== 'object' || Array.isArray(val)) continue;
        const venue = cleanVenue(key);
        const rec = val as { r429?: unknown; r403?: unknown; errors?: unknown };
        const entry = totals.get(venue) ?? { r429: 0, r403: 0, errors: 0 };
        entry.r429 += intOrZero(rec.r429);
        entry.r403 += intOrZero(rec.r403);
        entry.errors += intOrZero(rec.errors);
        if (entry.r429 > 0 || entry.r403 > 0 || entry.errors > 0) totals.set(venue, entry);
      }
    } catch {
      /* ignore malformed legacy json */
    }
  }
  const list = () => [...totals.entries()]
    .map(([venue, counts]) => ({ venue, ...counts }))
    .sort((a, b) => (b.r429 + b.r403 * 2 + b.errors) - (a.r429 + a.r403 * 2 + a.errors) || (a.venue < b.venue ? -1 : 1))
    .slice(0, MAX_REST_VENUES);
  return { add, list };
}

/** Redacts an open/read error so no directory path, hostname, or credential reaches the UI or logs. */
export function metricsOpenError(error: unknown, file: string): string {
  const name = basename(file);
  let message = error instanceof Error ? error.message : String(error);
  for (const path of [file, dirname(file)]) {
    if (path) message = message.split(path).join(path === file ? name : '<数据目录>');
  }
  message = redactDiagnostic(message)
    .replace(/\b(Bearer)\s+\S+/gi, '$1 [隐藏]')
    .replace(/\b(token|secret|password|passwd|apikey|api_key|private_key)\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s;,，。；（）]+)/gi, '$1=[隐藏]')
    .replace(
      /(?:(?<!\w)[A-Za-z]:[\\/]|\\\\)[^\s'"，。；（）()]+|(?<![\w.:/])\/(?:[^\s'"，。；（）()/]+\/)+[^\s'"，。；（）()]*/g,
      path => path.split(/[\\/]/).filter(Boolean).at(-1) ?? '<路径>',
    );
  return message.slice(0, 200);
}

export function unavailableMetricsHistory(error: string, range: MetricsRange = '24h', at = Date.now()): MetricsHistoryView {
  const span = METRICS_RANGES[range];
  return {
    available: false,
    error,
    range,
    now: at,
    from: at - span,
    to: at,
    sampleIntervalMs: METRICS_SAMPLE_MS,
    retentionMs: METRICS_RETENTION_MS,
    bucketMs: METRICS_SAMPLE_MS,
    points: [],
    latest: null,
    summary: {
      sampleCount: 0,
      maxExecRssBytes: null,
      maxMarketRssBytes: null,
      maxDexRssBytes: null,
      maxExecLoopP99Ms: null,
      maxMarketLoopP99Ms: null,
      maxDexLoopP99Ms: null,
      totalRest429: 0,
      totalRest403: 0,
      totalRestErrors: 0,
      totalWsReconnects: 0,
      sqliteGrowthBytes: null,
    },
    alerts: [],
    writes: { failing: false, since: null, lastError: null },
  };
}

export function openMetricsHistory({
  file,
  now = Date.now,
  log = line => process.stderr.write(`${line}\n`),
}: {
  file: string;
  now?: () => number;
  log?: (line: string) => void;
}) {
  const managed = openManagedSqlite(file, {
    busyTimeoutMs: BUSY_TIMEOUT_MS,
    cacheSize: -512,
    initSql: `
      CREATE TABLE IF NOT EXISTS metrics_samples (
        ts INTEGER PRIMARY KEY,
        cpu_pct REAL,
        mem_used_pct REAL,
        mem_avail_bytes INTEGER,
        disk_used_pct REAL,
        exec_rss_bytes INTEGER,
        exec_heap_bytes INTEGER,
        exec_loop_p99_ms REAL,
        market_rss_bytes INTEGER,
        market_heap_bytes INTEGER,
        market_loop_p99_ms REAL,
        dex_rss_bytes INTEGER,
        dex_heap_bytes INTEGER,
        dex_loop_p99_ms REAL,
        rest_429_delta INTEGER NOT NULL DEFAULT 0,
        rest_403_delta INTEGER NOT NULL DEFAULT 0,
        rest_error_delta INTEGER NOT NULL DEFAULT 0,
        rest_by_venue_json TEXT,
        ws_reconnect_delta INTEGER NOT NULL DEFAULT 0,
        ws_reconnect_total INTEGER NOT NULL DEFAULT 0,
        ws_live_venues INTEGER,
        ws_total_venues INTEGER,
        sqlite_total_bytes INTEGER NOT NULL DEFAULT 0,
        sqlite_top_json TEXT
      );
      CREATE TABLE IF NOT EXISTS metrics_runtime (
        ts INTEGER NOT NULL REFERENCES metrics_samples(ts) ON DELETE CASCADE,
        service TEXT NOT NULL, cpu_pct REAL NOT NULL, span_ms REAL NOT NULL,
        gc_count INTEGER, major_count INTEGER, gc_ms REAL, gc_pct REAL,
        PRIMARY KEY(ts, service)
      ) WITHOUT ROWID;
      CREATE TRIGGER IF NOT EXISTS metrics_replace_runtime AFTER UPDATE ON metrics_samples
      BEGIN
        DELETE FROM metrics_runtime WHERE ts = OLD.ts;
      END;
      CREATE TABLE IF NOT EXISTS metrics_sqlite_extra (
        ts INTEGER PRIMARY KEY REFERENCES metrics_samples(ts) ON DELETE CASCADE,
        files_json TEXT NOT NULL
      );
      -- Replacing the same timestamp (including from a rolled-back writer) invalidates its old file list.
      CREATE TRIGGER IF NOT EXISTS metrics_replace_inventory AFTER UPDATE OF sqlite_top_json ON metrics_samples
      BEGIN
        DELETE FROM metrics_sqlite_extra WHERE ts = OLD.ts;
      END;`,
  });
  const db = managed.db;

  const upsertStmt: StatementSync = db.prepare(`INSERT INTO metrics_samples (
      ts, cpu_pct, mem_used_pct, mem_avail_bytes, disk_used_pct,
      exec_rss_bytes, exec_heap_bytes, exec_loop_p99_ms,
      market_rss_bytes, market_heap_bytes, market_loop_p99_ms,
      dex_rss_bytes, dex_heap_bytes, dex_loop_p99_ms,
      rest_429_delta, rest_403_delta, rest_error_delta, rest_by_venue_json,
      ws_reconnect_delta, ws_reconnect_total, ws_live_venues, ws_total_venues,
      sqlite_total_bytes, sqlite_top_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(ts) DO UPDATE SET
      cpu_pct = excluded.cpu_pct, mem_used_pct = excluded.mem_used_pct, mem_avail_bytes = excluded.mem_avail_bytes, disk_used_pct = excluded.disk_used_pct,
      exec_rss_bytes = excluded.exec_rss_bytes, exec_heap_bytes = excluded.exec_heap_bytes, exec_loop_p99_ms = excluded.exec_loop_p99_ms,
      market_rss_bytes = excluded.market_rss_bytes, market_heap_bytes = excluded.market_heap_bytes, market_loop_p99_ms = excluded.market_loop_p99_ms,
      dex_rss_bytes = excluded.dex_rss_bytes, dex_heap_bytes = excluded.dex_heap_bytes, dex_loop_p99_ms = excluded.dex_loop_p99_ms,
      rest_429_delta = excluded.rest_429_delta, rest_403_delta = excluded.rest_403_delta, rest_error_delta = excluded.rest_error_delta, rest_by_venue_json = excluded.rest_by_venue_json,
      ws_reconnect_delta = excluded.ws_reconnect_delta, ws_reconnect_total = excluded.ws_reconnect_total, ws_live_venues = excluded.ws_live_venues, ws_total_venues = excluded.ws_total_venues,
      sqlite_total_bytes = excluded.sqlite_total_bytes, sqlite_top_json = excluded.sqlite_top_json`);
  // Keep large inventories out of the seven-day read. Zero with no inventory is a failed scan
  // (including older samplers). A successful empty directory is encoded as [] instead.
  const shouldReduce = db.prepare('SELECT 1 FROM metrics_samples WHERE ts BETWEEN ? AND ? LIMIT 1 OFFSET ?');
  const selectRangeStmt = db.prepare(`SELECT
      ts, cpu_pct, mem_used_pct, mem_avail_bytes, disk_used_pct,
      exec_rss_bytes, exec_heap_bytes, exec_loop_p99_ms,
      market_rss_bytes, market_heap_bytes, market_loop_p99_ms,
      dex_rss_bytes, dex_heap_bytes, dex_loop_p99_ms,
      rest_429_delta, rest_403_delta, rest_error_delta, rest_by_venue_json,
      ws_reconnect_delta, ws_reconnect_total, ws_live_venues, ws_total_venues,
      CASE WHEN sqlite_total_bytes = 0 AND sqlite_top_json IS NULL THEN NULL ELSE sqlite_total_bytes END AS sqlite_total_bytes
    FROM metrics_samples WHERE ts >= ? AND ts <= ? ORDER BY ts ASC LIMIT ?`);
  const insertRuntime = db.prepare('INSERT INTO metrics_runtime (ts,service,cpu_pct,span_ms,gc_count,major_count,gc_ms,gc_pct) VALUES (?,?,?,?,?,?,?,?)');
  // Aggregate in SQLite, never bring four times a week's worth of raw counters into V8.
  const runtimeRange = db.prepare(`SELECT CASE WHEN $width=0 THEN ts ELSE min($last, CAST((ts-$start)/$width AS INTEGER)) END AS slot,
    service, max(cpu_pct) cpu, sum(span_ms) span, sum(gc_count) collections, sum(major_count) majors,
    sum(gc_ms) duration, max(gc_pct) pct FROM metrics_runtime
    WHERE ts BETWEEN $start AND $end GROUP BY slot,service`);
  function addRuntime(points: MetricsPoint[], from: number, to: number, width: number) {
    if (!points.length) return;
    const last = METRICS_MAX_POINTS - 1;
    const bySlot = new Map(points.map(p => [width ? Math.min(last, Math.floor((p.ts - from) / width)) : p.ts, p]));
    for (const row of runtimeRange.iterate({ $width: width, $last: last, $start: from, $end: to })) {
      const point = bySlot.get(Number(row.slot));
      const service = row.service as MetricService;
      if (!point || !SERVICES.includes(service)) continue;
      (point.runtime ??= {})[service] = {
        cpuPct: Number(row.cpu), spanMs: Number(row.span), gcCount: numOrNull(row.collections),
        majorCount: numOrNull(row.majors), gcMs: numOrNull(row.duration), gcPct: numOrNull(row.pct),
      };
    }
  }
  const insertExtra = db.prepare('INSERT INTO metrics_sqlite_extra (ts, files_json) VALUES (?, ?)');
  const selectFiles = db.prepare(`SELECT sqlite_top_json, files_json
    FROM metrics_samples LEFT JOIN metrics_sqlite_extra USING (ts) WHERE ts = ?`);
  function readFiles(row: StoredRow) {
    const files = selectFiles.get(row.ts);
    return sqliteSnapshot(row.ts, row.sqliteTotalBytes, files?.sqlite_top_json, files?.files_json);
  }
  const deleteExpiredStmt: StatementSync = db.prepare('DELETE FROM metrics_samples WHERE ts < ?');
  const countStmt: StatementSync = db.prepare('SELECT COUNT(*) AS n FROM metrics_samples');
  const deleteOverflowStmt: StatementSync = db.prepare('DELETE FROM metrics_samples WHERE ts IN (SELECT ts FROM metrics_samples ORDER BY ts ASC LIMIT ?)');
  const dataVersionStmt: StatementSync = db.prepare('PRAGMA data_version');

  let closed = false;
  let prunedAt = -Infinity;
  let failingSince: number | null = null;
  let lastError: string | null = null;
  const viewCache = new Map<MetricsRange, { builtAt: number; dataVersion: number; view: MetricsHistoryView }>();

  function readDataVersion(): number {
    const row = dataVersionStmt.get();
    const raw = row?.data_version;
    return typeof raw === 'number' ? raw : Number(raw ?? 0);
  }

  function prune(at = now()): void {
    if (closed) return;
    deleteExpiredStmt.run(at - METRICS_RETENTION_MS);
    const row = countStmt.get();
    const total = typeof row?.n === 'number' ? row.n : Number(row?.n ?? 0);
    if (total > METRICS_MAX_ROWS) {
      deleteOverflowStmt.run(total - METRICS_MAX_ROWS);
    }
    prunedAt = at;
    viewCache.clear();
  }

  function record(sample: MetricsSampleInput): boolean {
    if (closed) return false;
    const ts = typeof sample.ts === 'number' && Number.isFinite(sample.ts) && sample.ts >= 0 ? Math.trunc(sample.ts) : now();
    const cleanRest: Record<string, VenueRestCounts> = {};
    if (sample.restByVenue) {
      let count = 0;
      for (const [k, v] of Object.entries(sample.restByVenue)) {
        if (count >= MAX_REST_VENUES) break;
        const venue = cleanVenue(k);
        const r429 = intOrZero(v.r429);
        const r403 = intOrZero(v.r403);
        const errs = intOrZero(v.errors);
        if (r429 > 0 || r403 > 0 || errs > 0) {
          cleanRest[venue] = { r429, r403, errors: errs };
          count += 1;
        }
      }
    }
    const restJson = Object.keys(cleanRest).length ? JSON.stringify(cleanRest) : null;
    const inventory = sample.sqliteTotalBytes === null ? null : encodeSqliteFiles(sample.sqliteFiles ?? sample.sqliteTop);
    try {
      managed.withImmediateTransaction(() => {
        upsertStmt.run(
          ts,
          numOrNull(sample.cpuPct),
          numOrNull(sample.memUsedPct),
          numOrNull(sample.memAvailBytes),
          numOrNull(sample.diskUsedPct),
          numOrNull(sample.execRssBytes),
          numOrNull(sample.execHeapBytes),
          numOrNull(sample.execLoopP99Ms),
          numOrNull(sample.marketRssBytes),
          numOrNull(sample.marketHeapBytes),
          numOrNull(sample.marketLoopP99Ms),
          numOrNull(sample.dexRssBytes),
          numOrNull(sample.dexHeapBytes),
          numOrNull(sample.dexLoopP99Ms),
          intOrZero(sample.rest429Delta),
          intOrZero(sample.rest403Delta),
          intOrZero(sample.restErrorDelta),
          restJson,
          intOrZero(sample.wsReconnectDelta),
          intOrZero(sample.wsReconnectTotal),
          numOrNull(sample.wsLiveVenues),
          numOrNull(sample.wsTotalVenues),
          intOrZero(sample.sqliteTotalBytes),
          inventory?.top ?? null,
        );
        for (const service of SERVICES) {
          const value = sample.runtime?.[service];
          if (value) insertRuntime.run(ts, service, value.cpuPct, value.spanMs, value.gcCount, value.majorCount, value.gcMs, value.gcPct);
        }
        if (inventory?.extra) insertExtra.run(ts, inventory.extra);
        if (ts < prunedAt || ts - prunedAt >= PRUNE_EVERY_MS) prune(ts);
      });
      if (failingSince !== null) {
        log('时序指标历史库已恢复写入');
        failingSince = null;
        lastError = null;
      }
      viewCache.clear();
      return true;
    } catch (error) {
      const reason = metricsOpenError(error, file);
      if (failingSince === null) {
        failingSince = ts;
        log(`时序指标历史写入失败（监控与交易照常）：${reason}`);
      }
      lastError = reason;
      viewCache.clear();
      return false;
    }
  }

  function query({ range = '24h' }: { range?: MetricsRange } = {}): MetricsHistoryView {
    const at = now();
    const safeRange: MetricsRange = isMetricsRange(range) ? range : '24h';
    if (closed) return unavailableMetricsHistory('指标库已关闭', safeRange, at);
    try {
      const dataVersion = readDataVersion();
      const cached = viewCache.get(safeRange);
      if (
        cached
        && at >= cached.builtAt
        && at - cached.builtAt <= METRICS_VIEW_CACHE_TTL_MS
        && cached.dataVersion === dataVersion
      ) {
        return cached.view;
      }
      const span = METRICS_RANGES[safeRange];
      const from = at - span;
      const to = at;
      const reduce = !!shouldReduce.get(from, to, METRICS_MAX_POINTS);
      const { points, bucketMs, append } = createBuckets(from, to, reduce);
      const rest = createRestTotals();
      // Only the two endpoints and the last 12 raw rows can affect fixed-window alerts.
      let firstRow: StoredRow | null = null, lastRow: StoredRow | null = null, sampleCount = 0;
      const recent: StoredRow[] = [];
      let maxExecRss: number | null = null;
      let maxMarketRss: number | null = null;
      let maxDexRss: number | null = null;
      let maxExecLoop: number | null = null;
      let maxMarketLoop: number | null = null;
      let maxDexLoop: number | null = null;
      let totalRest429 = 0;
      let totalRest403 = 0;
      let totalRestErrors = 0;
      let totalWsReconnects = 0;
      for (const raw of selectRangeStmt.iterate(from, to, METRICS_MAX_ROWS)) {
        const row = toStoredRow(raw);
        sampleCount++;
        firstRow ??= row;
        lastRow = row;
        if (row.ts >= to - RECENT_WS_WINDOW_MS) {
          if (recent.length === 12) recent.shift();
          recent.push(row);
        }
        append(row);
        rest.add(row);
        maxExecRss = maxNullable(maxExecRss, row.execRssBytes);
        maxMarketRss = maxNullable(maxMarketRss, row.marketRssBytes);
        maxDexRss = maxNullable(maxDexRss, row.dexRssBytes);
        maxExecLoop = maxNullable(maxExecLoop, row.execLoopP99Ms);
        maxMarketLoop = maxNullable(maxMarketLoop, row.marketLoopP99Ms);
        maxDexLoop = maxNullable(maxDexLoop, row.dexLoopP99Ms);
        totalRest429 += row.rest429Delta;
        totalRest403 += row.rest403Delta;
        totalRestErrors += row.restErrorDelta;
        totalWsReconnects += row.wsReconnectDelta;
      }

      if (firstRow && firstRow !== recent[0]) recent.unshift(firstRow);
      if (lastRow && lastRow !== recent.at(-1)) recent.push(lastRow);
      if (lastRow) addRuntime(points, from, lastRow.ts, reduce ? bucketMs : 0);
      const first = firstRow && readFiles(firstRow);
      const last = lastRow === firstRow ? first : lastRow && readFiles(lastRow);
      const sqliteGrowthBytes = first && last && first.ts !== last.ts && first.total !== null && last.total !== null
        ? last.total - first.total : null;

      const view = markImmutableView<MetricsHistoryView>({
        available: true,
        error: null,
        range: safeRange,
        now: at,
        from,
        to,
        sampleIntervalMs: METRICS_SAMPLE_MS,
        retentionMs: METRICS_RETENTION_MS,
        bucketMs,
        points,
        latest: lastRow && first && last ? {
          ts: lastRow.ts,
          memAvailBytes: lastRow.memAvailBytes,
          memUsedPct: lastRow.memUsedPct,
          sqliteTotalBytes: lastRow.sqliteTotalBytes,
          sqliteTop: last.files.slice(0, SQLITE_TOP_LIMIT),
          sqliteByFile: compareSqliteFiles(first, last),
          restByVenue: rest.list(),
        } : null,
        summary: {
          sampleCount,
          maxExecRssBytes: maxExecRss,
          maxMarketRssBytes: maxMarketRss,
          maxDexRssBytes: maxDexRss,
          maxExecLoopP99Ms: round1(maxExecLoop),
          maxMarketLoopP99Ms: round1(maxMarketLoop),
          maxDexLoopP99Ms: round1(maxDexLoop),
          totalRest429,
          totalRest403,
          totalRestErrors,
          totalWsReconnects,
          sqliteGrowthBytes,
        },
        alerts: computeMetricsAlerts(buildAlertPoints(recent, to), { recentAnchorTs: to }),
        writes: { failing: failingSince !== null, since: failingSince, lastError },
      });
      viewCache.set(safeRange, { builtAt: at, dataVersion, view });
      return view;
    } catch (error) {
      viewCache.delete(safeRange);
      return unavailableMetricsHistory(metricsOpenError(error, file), safeRange, at);
    }
  }

  return {
    record,
    query,
    prune,
    pragmas() {
      const summary = managed.pragmaSummary();
      return {
        journalMode: summary.journalMode,
        journalSizeLimit: summary.journalSizeLimitBytes,
        cacheSize: summary.cacheSize,
        tempStore: summary.tempStore,
      };
    },
    close(): void {
      if (closed) return;
      closed = true;
      viewCache.clear();
      managed.close();
    },
  };
}
export type MetricsHistory = ReturnType<typeof openMetricsHistory>;

export interface MetricsCollectorSources {
  dataDir: string;
  readHost: () => Promise<HostStatus>;
  readCounters?: () => Partial<Record<MetricService, RuntimeCounters | null | undefined>>;
  readMarketProcess?: () => ProcessMetricsSlice | null | undefined;
  readDexProcess?: () => ProcessMetricsSlice | null | undefined;
  readPerpetual?: () => PerpetualStatusView | null | undefined;
  restTracker: RestTelemetryTracker;
  now?: () => number;
}

/** Collects one 60s snapshot across host, executor/market/dex processes, REST 429/403, WS reconnects, and SQLite disk usage. */
export function createMetricsSampler(history: MetricsHistory, sources: MetricsCollectorSources) {
  let prevWsTotal: number | null = null;
  const delta = createRuntimeDeltas(METRICS_SAMPLE_MS);
  const now = sources.now ?? Date.now;

  async function sampleOnce(): Promise<MetricsSampleInput> {
    const [hostRead, sqlite] = await Promise.all([
      sources.readHost().catch(() => null),
      scanSqliteFootprint(sources.dataDir),
    ]);
    const ts = now();
    const host = hostRead && hostRead.generatedAt <= ts && ts - hostRead.generatedAt < METRICS_SAMPLE_MS ? hostRead : null;
    const market = sources.readMarketProcess?.() ?? null;
    const dex = sources.readDexProcess?.() ?? null;
    const perp = sources.readPerpetual?.() ?? null;
    const rest = sources.restTracker.drain();

    let wsTotal = 0;
    let wsLiveVenues: number | null = null;
    let wsTotalVenues: number | null = null;
    if (perp?.running) {
      const active = perp.venues.filter(v => v.status !== 'disabled');
      wsTotalVenues = active.length;
      wsLiveVenues = active.filter(v => v.status === 'live').length;
      for (const venue of active) wsTotal += Math.max(0, Math.trunc(venue.reconnects));
    }
    const wsDelta = prevWsTotal === null
      ? 0
      : wsTotal >= prevWsTotal
        ? wsTotal - prevWsTotal
        : wsTotal;
    prevWsTotal = wsTotal;

    const diskUsedPct = host
      ? host.disks.reduce<number | null>((acc, d) => typeof d.usedPercent === 'number' ? maxNullable(acc, d.usedPercent) : acc, null)
      : null;

    const runtime: RuntimeSeries = {};
    const counters = sources.readCounters?.();
    const readAt = now();
    for (const service of SERVICES) {
      const point = delta(service, counters?.[service], readAt);
      if (point) runtime[service] = point;
    }
    const snapshot: MetricsSampleInput = {
      runtime,
      ts,
      cpuPct: host?.cpu.usagePercent ?? null,
      memUsedPct: host?.memory.usedPercent ?? null,
      memAvailBytes: host?.memory.availableBytes ?? null,
      diskUsedPct,
      execRssBytes: host?.process.rssBytes ?? null,
      execHeapBytes: host?.process.heapUsedBytes ?? null,
      execLoopP99Ms: host?.process.loopDelayMs?.p99 ?? null,
      marketRssBytes: market ? market.rss : null,
      marketHeapBytes: market ? market.heapUsed : null,
      marketLoopP99Ms: market ? market.loopDelayMs : null,
      dexRssBytes: dex ? dex.rss : null,
      dexHeapBytes: dex ? dex.heapUsed : null,
      dexLoopP99Ms: dex ? dex.loopDelayMs : null,
      rest429Delta: rest.r429,
      rest403Delta: rest.r403,
      restErrorDelta: rest.errors,
      restByVenue: rest.byVenue,
      wsReconnectDelta: wsDelta,
      wsReconnectTotal: wsTotal,
      wsLiveVenues,
      wsTotalVenues,
      sqliteTotalBytes: sqlite.totalBytes,
      sqliteTop: sqlite.top,
      sqliteFiles: sqlite.files,
    };
    history.record(snapshot);
    return snapshot;
  }

  return { sampleOnce };
}
