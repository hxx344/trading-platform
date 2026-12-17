// Pure query-building & trace timeline helpers for LogsPage (zero DOM dependencies, unit-testable).
import type { LogLine, LogSource } from './types.ts';

export type LogFilter = 'all' | 'problems';
export type LogSourceFilter = 'all' | LogSource;
export type LogWindowPreset = 'all' | '1h' | '6h' | '24h' | '7d' | 'custom';

export const LOG_SOURCE_OPTIONS: readonly [LogSourceFilter, string][] = [
  ['all', '全部进程'],
  ['executor', '执行器'],
  ['market', '行情服务'],
  ['dex', 'DEX 价差'],
  ['control', '控制面'],
  ['mev-worker', 'MEV 节点'],
];

export const LOG_SOURCE_LABELS: Record<LogSource, string> = {
  executor: '执行器',
  market: '行情',
  dex: 'DEX',
  control: '控制面',
  'mev-worker': 'MEV',
};

export const LOG_WINDOW_PRESETS: readonly [Exclude<LogWindowPreset, 'custom'>, string, number | null][] = [
  ['all', '全部时间', null],
  ['1h', '1 小时', 3_600_000],
  ['6h', '6 小时', 6 * 3_600_000],
  ['24h', '24 小时', 24 * 3_600_000],
  ['7d', '7 天', 7 * 24 * 3_600_000],
];

export interface LogSearchCriteria {
  filter: LogFilter;
  source: LogSourceFilter;
  q: string;
  traceId: string;
  fromMs: number | null;
  toMs: number | null;
}

export function parseLocalDateTimeMs(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.trunc(parsed) : null;
}

export function windowSpanMs(preset: LogWindowPreset): number | null {
  const found = LOG_WINDOW_PRESETS.find(([key]) => key === preset);
  return found ? found[2] : null;
}

/** Builds the GET /api/logs (or /api/logs/problems) URL path + query string for live paging or export. */
export function buildLogsUrl(
  criteria: LogSearchCriteria,
  options: { format?: 'csv' | 'json'; limit?: number } = {},
): string {
  const hasAdvanced = criteria.source !== 'all'
    || criteria.q.trim() !== ''
    || criteria.traceId.trim() !== ''
    || criteria.fromMs !== null
    || criteria.toMs !== null
    || options.format !== undefined;

  // Preserve exact legacy paths when no advanced filter or export format is active.
  if (!hasAdvanced) {
    const base = criteria.filter === 'problems' ? '/api/logs/problems' : '/api/logs';
    return options.limit !== undefined ? `${base}?limit=${options.limit}` : base;
  }

  const params = new URLSearchParams();
  if (criteria.filter === 'problems') params.set('filter', 'problems');
  if (criteria.source !== 'all') params.set('source', criteria.source);
  const q = criteria.q.trim().slice(0, 120);
  if (q) params.set('q', q);
  const trace = criteria.traceId.trim().slice(0, 96);
  if (trace) params.set('traceId', trace);
  if (criteria.fromMs !== null) params.set('from', String(Math.trunc(criteria.fromMs)));
  if (criteria.toMs !== null) params.set('to', String(Math.trunc(criteria.toMs)));
  if (options.format) params.set('format', options.format);
  if (options.limit !== undefined) params.set('limit', String(options.limit));
  const query = params.toString();
  return query ? `/api/logs?${query}` : '/api/logs';
}

export interface TraceStep {
  row: LogLine;
  source: LogSource;
  offsetMs: number;
}

/** Orders matched trace rows chronologically (oldest -> newest) with relative elapsed ms from step 1. */
export function buildTraceTimeline(rows: readonly LogLine[]): TraceStep[] {
  if (!rows.length) return [];
  const chronological = [...rows].sort((a, b) => a.at - b.at || (Number(a.id) - Number(b.id)));
  const start = chronological[0]!.at;
  return chronological.map(row => ({
    row,
    source: row.source ?? 'executor',
    offsetMs: Math.max(0, row.at - start),
  }));
}

export function formatOffsetMs(ms: number): string {
  if (ms === 0) return '+0 ms';
  if (ms < 1_000) return `+${ms} ms`;
  if (ms < 60_000) return `+${(ms / 1_000).toFixed(2)} s`;
  const mins = Math.floor(ms / 60_000);
  const secs = Math.round((ms % 60_000) / 1_000);
  return `+${mins}m ${secs}s`;
}
