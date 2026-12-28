// Pure query-building, control-log merging, export & trace timeline helpers for LogsPage (zero DOM dependencies).
import type { LogLine, LogSource, LogSourceStatus } from '../shared/types.ts';

export type LogFilter = 'all' | 'problems';
export type LogSourceFilter = 'all' | LogSource;
export type LogWindowPreset = 'all' | '1h' | '6h' | '24h' | '7d' | 'custom';

export const LOG_EXPORT_MAX_ROWS = 2_000;
export const LOG_EXPORT_MAX_BYTES = 2 * 1024 * 1024;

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

export interface ControlLogEntry {
  seq: number;
  at: number;
  level: LogLine['level'];
  source?: LogSource;
  traceId?: string | null;
  text: string;
}

export interface ControlLogsResponse {
  source: 'control';
  available?: boolean;
  items?: ControlLogEntry[];
}

export type ControlFetchState =
  | { status: 'idle'; items: LogLine[] }
  | { status: 'ok'; items: LogLine[]; lastSyncAt: number }
  | { status: 'unconfigured'; items: [] }
  | { status: 'unsupported'; items: [] }
  | { status: 'unavailable'; items: LogLine[]; error: string; lastSyncAt: number | null };

export function parseLocalDateTimeMs(raw: string): number | null {
  const parts = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d)(?::(\d\d))?$/.exec(raw);
  if (!parts) return null;
  const date = new Date(raw);
  // Date 会将无效的日、24:00 或不存在的本地时间自动进位，不能拿进位后的时间查询。
  const local = [date.getFullYear(), date.getMonth() + 1, date.getDate(), date.getHours(), date.getMinutes(), date.getSeconds()];
  return date.getTime() >= 0 && local.every((value, i) => value === Number(parts[i + 1] ?? 0)) ? date.getTime() : null;
}

/** 自定义区间必须是本机时间输入框能展示的有效值，倒置时整个区间回落。 */
export function savedLogRange(from: string, to: string) {
  const fromMs = parseLocalDateTimeMs(from);
  const toMs = parseLocalDateTimeMs(to);
  if ((!from && !to) || (from && fromMs === null) || (to && toMs === null)
    || (fromMs !== null && toMs !== null && fromMs > toMs)) return null;
  return { fromMs, toMs };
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

function parseUnsignedIntFast(s: string): number {
  const len = s.length;
  if (len === 0 || len > 15) return Number.NaN;
  let n = 0;
  for (let i = 0; i < len; i++) {
    const d = s.charCodeAt(i) - 48;
    if (d < 0 || d > 9) return Number.NaN;
    n = n * 10 + d;
  }
  return n;
}

function compareLogIdAsc(a: string, b: string): number {
  if (a === b) return 0;
  if (a.startsWith('control-') && b.startsWith('control-')) {
    const delta = parseUnsignedIntFast(a.slice(8)) - parseUnsignedIntFast(b.slice(8));
    if (Number.isFinite(delta)) return delta;
  }
  const na = parseUnsignedIntFast(a);
  const nb = parseUnsignedIntFast(b);
  if (Number.isFinite(na) && Number.isFinite(nb)) return na - nb;
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareLogIdDesc(a: string, b: string): number {
  return compareLogIdAsc(b, a);
}

/** Converts GET /api/logs/control ring entries into LogLine rows compatible with LogsPage & Trace timeline. */
export function toControlLogLines(entries: readonly ControlLogEntry[]): LogLine[] {
  const lines: LogLine[] = [];
  for (const entry of entries) {
    if (!entry || typeof entry.text !== 'string') continue;
    const seq = Number.isFinite(entry.seq) ? Math.trunc(entry.seq) : lines.length + 1;
    const at = Number.isFinite(entry.at) ? Math.trunc(entry.at) : 0;
    const level: LogLine['level'] = entry.level === 'alert' || entry.level === 'problem' ? entry.level : 'info';
    lines.push({
      id: `control-${seq}`,
      at,
      level,
      source: 'control',
      traceId: typeof entry.traceId === 'string' && entry.traceId ? entry.traceId : null,
      text: entry.text,
    });
  }
  return lines;
}

let cachedQueryRaw = '';
let cachedQueryLower = '';
let cachedQueryAsciiOnly = true;
let cachedTraceRaw = '';
let cachedTraceTrimmed = '';

function resolveNormalizedQuery(raw: string): { lower: string; asciiOnly: boolean } {
  if (raw === cachedQueryRaw) return { lower: cachedQueryLower, asciiOnly: cachedQueryAsciiOnly };
  const lower = raw.trim().toLowerCase();
  let asciiOnly = true;
  for (let i = 0; i < lower.length; i++) {
    if (lower.charCodeAt(i) > 127) {
      asciiOnly = false;
      break;
    }
  }
  cachedQueryRaw = raw;
  cachedQueryLower = lower;
  cachedQueryAsciiOnly = asciiOnly;
  return { lower, asciiOnly };
}

function resolveTrimmedTrace(raw: string): string {
  if (raw === cachedTraceRaw) return cachedTraceTrimmed;
  cachedTraceRaw = raw;
  cachedTraceTrimmed = raw.trim();
  return cachedTraceTrimmed;
}

function containsLowerAscii(text: string, lowerNeedle: string): boolean {
  const nLen = lowerNeedle.length;
  const tLen = text.length;
  if (nLen > tLen) return false;
  const first = lowerNeedle.charCodeAt(0);
  outer: for (let i = 0; i <= tLen - nLen; i++) {
    let ch = text.charCodeAt(i);
    if (ch >= 65 && ch <= 90) ch += 32;
    if (ch !== first) continue;
    for (let j = 1; j < nLen; j++) {
      let cj = text.charCodeAt(i + j);
      if (cj >= 65 && cj <= 90) cj += 32;
      if (cj !== lowerNeedle.charCodeAt(j)) continue outer;
    }
    return true;
  }
  return false;
}

/** Matches a single log line against the active LogsPage filter criteria. */
export function matchesLogCriteria(row: LogLine, criteria: LogSearchCriteria): boolean {
  if (criteria.filter === 'problems' && row.level !== 'alert' && row.level !== 'problem') return false;
  const src: LogSource = row.source ?? 'executor';
  if (criteria.source !== 'all' && src !== criteria.source) return false;
  if (criteria.fromMs !== null && row.at < criteria.fromMs) return false;
  if (criteria.toMs !== null && row.at > criteria.toMs) return false;
  if (criteria.traceId.length > 0) {
    const trace = resolveTrimmedTrace(criteria.traceId);
    if (trace && row.traceId !== trace && !row.text.includes(trace)) return false;
  }
  if (criteria.q.length > 0) {
    const { lower, asciiOnly } = resolveNormalizedQuery(criteria.q);
    if (lower) {
      const matches = (value: string) => asciiOnly ? containsLowerAscii(value, lower) : value.toLowerCase().includes(lower);
      if (!matches(row.text) && !(row.traceId && matches(row.traceId))) return false;
    }
  }
  return true;
}

/** Merges executor/aggregator rows with filtered split control-plane rows, deduplicated and sorted newest-first. */
export function mergeLogRows(baseRows: readonly LogLine[], controlRows: readonly LogLine[]): LogLine[] {
  if (!controlRows.length) {
    const len = baseRows.length;
    let alreadySorted = true;
    for (let i = 1; i < len; i++) {
      const prev = baseRows[i - 1]!;
      const cur = baseRows[i]!;
      if (prev.at < cur.at || (prev.at === cur.at && compareLogIdDesc(prev.id, cur.id) > 0)) {
        alreadySorted = false;
        break;
      }
    }
    return alreadySorted ? [...baseRows] : [...baseRows].sort((a, b) => b.at - a.at || compareLogIdDesc(a.id, b.id));
  }
  // Control ring IDs carry the per-process sequence. Other processes can never
  // overlap, so do not allocate a copy of every message for every refresh.
  const seen = new Set<string>();
  const merged = [...baseRows];
  for (const row of baseRows) if (row.source === 'control') seen.add(row.id);
  for (let i = 0; i < controlRows.length; i++) {
    const row = controlRows[i]!;
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    merged.push(row);
  }
  return merged.sort((a, b) => b.at - a.at || compareLogIdDesc(a.id, b.id));
}

/** Updates the control-plane pill in the source status bar using the live /api/logs/control probe state. */
export function mergeLogSources(
  baseSources: readonly LogSourceStatus[],
  controlState: ControlFetchState,
): LogSourceStatus[] {
  if (!baseSources.length) return [];
  return baseSources.map(item => {
    if (item.source !== 'control') return item;
    if (controlState.status === 'ok') {
      return {
        ...item,
        state: 'ok',
        lastSyncAt: controlState.lastSyncAt,
        lastError: null,
        ingested: controlState.items.length,
      };
    }
    if (controlState.status === 'unsupported' && item.state === 'unconfigured') {
      return { ...item, state: 'unsupported', lastError: null };
    }
    if (controlState.status === 'unavailable' && item.state === 'unconfigured') {
      return { ...item, state: 'unavailable', lastError: controlState.error, lastSyncAt: controlState.lastSyncAt };
    }
    return item;
  });
}

const UTF8_ENCODER = new TextEncoder();

function utf8Bytes(text: string): number {
  return UTF8_ENCODER.encode(text).length;
}

function normalizeCellText(value: unknown): string {
  const raw = value === null || value === undefined ? '' : String(value);
  return raw.replace(/\r\n|\r|\n/g, ' ');
}

function neutralizeFormulaText(text: string): string {
  return /^[\s]*[\t=+\-@]/.test(text) ? `'${text}` : text;
}

/** Mirrors server OWASP CSV formula-injection neutralization for browser-merged control-plane log rows. */
export function sanitizeCsvCell(value: unknown): string {
  const safe = neutralizeFormulaText(normalizeCellText(value));
  if (/[",\t]/.test(safe) || safe.startsWith(' ') || safe.endsWith(' ') || safe.startsWith("'")) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

function formatCsvRow(row: LogLine): string {
  const iso = Number.isFinite(row.at) ? new Date(row.at).toISOString() : '';
  return [
    sanitizeCsvCell(row.id),
    sanitizeCsvCell(iso),
    sanitizeCsvCell(row.at),
    sanitizeCsvCell(row.source ?? 'control'),
    sanitizeCsvCell(row.level),
    sanitizeCsvCell(row.traceId ?? ''),
    sanitizeCsvCell(row.text),
  ].join(',');
}

function parseSingleCsvLine(line: string): string[] {
  const fields: string[] = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      fields.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  fields.push(cur);
  return fields;
}

/** Merges matching control-plane rows into a server-returned CSV export while preserving formula safety and 2 MiB cap. */
export function mergeCsvExportText(
  serverCsv: string,
  controlRows: readonly LogLine[],
  maxRows = LOG_EXPORT_MAX_ROWS,
  maxBytes = LOG_EXPORT_MAX_BYTES,
): string {
  if (!controlRows.length) return serverCsv;
  const rawLines = serverCsv.replace(/\r\n/g, '\n').split('\n').filter(line => line.length > 0);
  const header = rawLines[0] ?? 'id,timestamp,at_ms,source,level,trace_id,text';
  const entries: { id: string; atMs: number; rawLine: string }[] = [];
  const seen = new Set<string>();
  for (let i = 1; i < rawLines.length; i++) {
    const rawLine = rawLines[i]!;
    const cols = parseSingleCsvLine(rawLine);
    const id = cols[0] ?? '';
    const atMs = Number(cols[2] ?? 0) || 0;
    const source = cols[3] ?? 'executor';
    if (source === 'control') seen.add(id);
    entries.push({ id, atMs, rawLine });
  }
  for (const row of controlRows) {
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    entries.push({ id: row.id, atMs: row.at, rawLine: formatCsvRow(row) });
  }
  entries.sort((a, b) => b.atMs - a.atMs || compareLogIdDesc(a.id, b.id));
  const out: string[] = [header];
  let bytes = utf8Bytes(header) + 1;
  for (const entry of entries.slice(0, maxRows)) {
    const lineBytes = utf8Bytes(entry.rawLine) + 1;
    if (bytes + lineBytes > maxBytes) break;
    out.push(entry.rawLine);
    bytes += lineBytes;
  }
  return out.join('\n') + '\n';
}

/** Merges matching control-plane rows into a server-returned JSON export while preserving row and 2 MiB byte caps. */
export function mergeJsonExportText(
  serverJson: string,
  controlRows: readonly LogLine[],
  maxRows = LOG_EXPORT_MAX_ROWS,
  maxBytes = LOG_EXPORT_MAX_BYTES,
): string {
  if (!controlRows.length) return serverJson;
  let parsed: unknown;
  try { parsed = JSON.parse(serverJson); }
  catch { return serverJson; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return serverJson;
  const envelope = parsed as Record<string, unknown>;
  const rawItems = Array.isArray(envelope.items) ? envelope.items : [];
  const baseRows: LogLine[] = [];
  for (const item of rawItems) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    baseRows.push({
      id: typeof rec.id === 'string' || typeof rec.id === 'number' ? String(rec.id) : '',
      at: typeof rec.at === 'number' && Number.isFinite(rec.at) ? rec.at : 0,
      level: rec.level === 'alert' || rec.level === 'problem' ? rec.level : 'info',
      source: typeof rec.source === 'string' ? rec.source as LogSource : 'executor',
      traceId: typeof rec.traceId === 'string' && rec.traceId ? rec.traceId : null,
      text: typeof rec.text === 'string' ? rec.text : '',
    });
  }
  const merged = mergeLogRows(baseRows, controlRows);
  let truncated = Boolean(envelope.truncated) || merged.length > maxRows;
  const target = merged.slice(0, maxRows);
  const kept: LogLine[] = [];
  const baseMeta = { ...envelope, count: 0, truncated: true, items: [] as LogLine[] };
  let bytes = utf8Bytes(JSON.stringify(baseMeta)) + 16;
  for (const row of target) {
    const itemBytes = utf8Bytes(JSON.stringify(row)) + (kept.length > 0 ? 1 : 0);
    if (bytes + itemBytes > maxBytes) {
      truncated = true;
      break;
    }
    kept.push(row);
    bytes += itemBytes;
  }
  // The server cursor follows insertion IDs, not wall time. Resume before the
  // last contiguous server row even when a clock step changed the display order.
  const present = new Set(kept);
  const gap = baseRows.findIndex(row => !present.has(row));
  const next = gap < 0 ? envelope.next : gap === 0 ? null : baseRows[gap - 1]!.id;
  return JSON.stringify({
    ...envelope,
    next,
    count: kept.length,
    truncated,
    items: kept,
  });
}

export interface TraceStep {
  row: LogLine;
  source: LogSource;
  offsetMs: number;
}

/** Orders matched trace rows chronologically (oldest -> newest) with relative elapsed ms from step 1. */
export function buildTraceTimeline(rows: readonly LogLine[]): TraceStep[] {
  if (!rows.length) return [];
  const chronological = [...rows].sort((a, b) => a.at - b.at || compareLogIdAsc(a.id, b.id));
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
