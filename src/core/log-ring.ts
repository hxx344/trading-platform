// Shared layer-0 log helpers for all four platform processes (executor, market, dex, control) plus remote mev-worker.
// Zero dependencies outside Node built-ins so every component can import it without violating architecture layers.

export const LOG_SOURCES = ['executor', 'market', 'dex', 'control', 'mev-worker'] as const;
export type LogSource = typeof LOG_SOURCES[number];
export type LogLevel = 'alert' | 'problem' | 'info';

export interface ProcessLogEntry {
  seq: number;
  at: number;
  level: LogLevel;
  source: LogSource;
  traceId: string | null;
  text: string;
}

export interface ProcessLogSnapshot {
  source: LogSource;
  instance?: string;
  items: ProcessLogEntry[];
}

export const LOG_LINE_MAX = 2_000;
const MAX_PARTIAL = 8_192;
const MAX_TRACE_ID = 96;
const DEFAULT_RING_CAPACITY = 500;
export const LOG_EXPORT_MAX_ROWS = 2_000;
export const LOG_EXPORT_MAX_BYTES = 2 * 1024 * 1024;

export function isLogSource(value: unknown): value is LogSource {
  return typeof value === 'string' && (LOG_SOURCES as readonly string[]).includes(value);
}

/** Alerts are the lines the robot also sends; problems are failures, refusals and disconnects worth a look. */
export function logLevel(text: string): LogLevel {
  if (text.startsWith('告警：')) return 'alert';
  return /失败|出错|错误|异常|无法|拒绝|超时|断开|过期|受阻|不一致|未知/.test(text) ? 'problem' : 'info';
}

export function sanitizeLogLine(raw: string, maxLen = LOG_LINE_MAX): string {
  return raw.replace(/[\x00-\x1f\x7f]+/g, ' ').trimEnd().slice(0, maxLen);
}

const KEYED_TRACE_RE = /(?:^|[\s,，;；(（[{])(?:trace[_-]?id|request[_-]?id|req[_-]?id|job[_-]?id|client[_-]?order[_-]?id|order[_-]?id|cloid|clientId|请求编号|请求号|任务编号|任务号|订单号|委托号)\s*(?:[:=：#]\s*|\s+#?)([A-Za-z0-9][A-Za-z0-9_.:-]{3,95})/i;
const VERSIONED_REQ_RE = /\b(v1:[a-z0-9_-]{2,24}:[a-z0-9_-]{2,32}:[0-9a-f-]{8,40})\b/i;
const UUID_RE = /\b([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/i;
const PREFIXED_ID_RE = /\b((?:req|job|trace|ord)-[A-Za-z0-9_-]{6,64})\b/i;

function trimTraceToken(raw: string): string | null {
  const cleaned = raw.replace(/[\x00-\x1f\x7f]+/g, '').replace(/[.,;:)\]}>'"，。；：）]+$/g, '').trim();
  if (cleaned.length < 4 || cleaned.length > MAX_TRACE_ID) return null;
  if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]*$/.test(cleaned)) return null;
  return cleaned;
}

/** Normalizes an explicit traceId value, returning null when blank or invalid. */
export function normalizeTraceId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  return trimTraceToken(raw.trim());
}

/**
 * Extracts a stable correlation identifier (requestId / jobId / orderId / cloid / versioned request / UUID)
 * from a single log line for cross-process trace stitching.
 */
export function extractTraceId(text: string): string | null {
  const keyed = KEYED_TRACE_RE.exec(text);
  if (keyed?.[1]) {
    const token = trimTraceToken(keyed[1]);
    if (token) return token;
  }
  const versioned = VERSIONED_REQ_RE.exec(text);
  if (versioned?.[1]) {
    const token = trimTraceToken(versioned[1]);
    if (token) return token;
  }
  const uuid = UUID_RE.exec(text);
  if (uuid?.[1]) return uuid[1].toLowerCase();
  const prefixed = PREFIXED_ID_RE.exec(text);
  if (prefixed?.[1]) {
    const token = trimTraceToken(prefixed[1]);
    if (token) return token;
  }
  return null;
}

/** Infers explicit source tag when a worker line is forwarded through executor stderr/stdout. */
export function inferLogSource(text: string, fallback: LogSource = 'executor'): LogSource {
  if (/^(?:\[mev-worker\]|mev-worker:|mev-remote:)/i.test(text)) return 'mev-worker';
  return fallback;
}

export interface ProcessLogRing {
  readonly source: LogSource;
  append(raw: string, meta?: { at?: number; traceId?: string | null; level?: LogLevel }): void;
  take(chunk: string, streamKey?: string): void;
  list(options?: { limit?: number; since?: number }): ProcessLogEntry[];
  size(): number;
  clear(): void;
}

/** Bounded in-memory ring buffer for non-executor processes (market, dex, control) exposed read-only over IPC. */
export function createProcessLogRing({
  source,
  capacity = DEFAULT_RING_CAPACITY,
  now = Date.now,
}: {
  source: LogSource;
  capacity?: number;
  now?: () => number;
}): ProcessLogRing {
  const cap = Math.max(16, Math.min(2_000, Math.floor(capacity)));
  const ring: ProcessLogEntry[] = [];
  let seq = 0;
  const partials = new Map<string, string>();

  function append(raw: string, meta?: { at?: number; traceId?: string | null; level?: LogLevel }): void {
    const text = sanitizeLogLine(raw);
    if (!text.trim()) return;
    const at = typeof meta?.at === 'number' && Number.isFinite(meta.at) && meta.at >= 0 ? Math.trunc(meta.at) : now();
    const level = meta?.level ?? logLevel(text);
    const traceId = meta?.traceId !== undefined ? normalizeTraceId(meta.traceId) : extractTraceId(text);
    const entry: ProcessLogEntry = { seq: ++seq, at, level, source, traceId, text };
    if (ring.length >= cap) ring.shift();
    ring.push(entry);
  }

  function take(chunk: string, streamKey = ''): void {
    const lines = ((partials.get(streamKey) ?? '') + chunk).split('\n');
    let rest = lines.pop() ?? '';
    if (rest.length > MAX_PARTIAL) {
      lines.push(rest);
      rest = '';
    }
    if (rest) partials.set(streamKey, rest);
    else partials.delete(streamKey);
    for (const line of lines) append(line);
  }

  function list({ limit = 200, since = 0 }: { limit?: number; since?: number } = {}): ProcessLogEntry[] {
    const bounded = Math.max(1, Math.min(cap, Math.floor(limit)));
    const minSeq = Number.isSafeInteger(since) && since > 0 ? since : 0;
    const filtered = minSeq > 0 ? ring.filter(item => item.seq > minSeq) : ring;
    return filtered.length > bounded ? filtered.slice(filtered.length - bounded) : [...filtered];
  }

  return {
    source,
    append,
    take,
    list,
    size: () => ring.length,
    clear() {
      ring.length = 0;
      partials.clear();
    },
  };
}

/** Tees a process stdout/stderr stream into a ProcessLogRing without ever interfering with the stream write itself. */
export function teeProcessLogStream(stream: NodeJS.WriteStream, ring: ProcessLogRing): () => void {
  const original = stream.write;
  const streamKey = String((stream as { fd?: number }).fd ?? '');
  const tee = function (this: NodeJS.WriteStream, chunk: unknown, ...rest: unknown[]): boolean {
    try {
      const text = typeof chunk === 'string'
        ? chunk
        : Buffer.isBuffer(chunk) || chunk instanceof Uint8Array
          ? Buffer.from(chunk).toString('utf8')
          : '';
      if (text) ring.take(text, streamKey);
    } catch {
      /* never interfere with process stdout/stderr */
    }
    return (original as (...args: unknown[]) => boolean).call(this, chunk, ...rest);
  } as typeof stream.write;
  stream.write = tee;
  return () => {
    if (stream.write === tee) stream.write = original;
  };
}

/**
 * Collapses embedded CR/LF and prefixes a leading apostrophe on OWASP spreadsheet formula triggers
 * (including leading whitespace before =, +, -, @, tab, or CR).
 */
export function neutralizeCsvFormulaText(value: unknown): string {
  const raw = value === null || value === undefined ? '' : String(value);
  const safe = raw.replace(/\r\n|\r|\n/g, ' ');
  if (/^[\s]*[\t=+\-@]/.test(safe)) {
    return `'${safe}`;
  }
  return safe;
}

export function sanitizeCsvCell(value: unknown): string {
  const safe = neutralizeCsvFormulaText(value);
  if (/[",\t]/.test(safe) || safe.startsWith(' ') || safe.endsWith(' ') || safe.startsWith("'")) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

export interface CsvLogRow {
  id: string;
  at: number;
  level: LogLevel;
  source?: LogSource;
  traceId?: string | null;
  text: string;
}

/** Serializes bounded log rows to formula-safe UTF-8 CSV with strict byte cap to prevent OOM. */
export function formatLogsCsv(
  rows: readonly CsvLogRow[],
  options: { maxRows?: number; maxBytes?: number } = {},
): { csv: string; count: number; truncated: boolean } {
  const maxRows = Math.max(1, Math.min(LOG_EXPORT_MAX_ROWS, Math.floor(options.maxRows ?? LOG_EXPORT_MAX_ROWS)));
  const maxBytes = Math.max(4_096, Math.min(LOG_EXPORT_MAX_BYTES, Math.floor(options.maxBytes ?? LOG_EXPORT_MAX_BYTES)));
  const lines: string[] = ['id,timestamp,at_ms,source,level,trace_id,text'];
  let bytes = Buffer.byteLength(lines[0]!, 'utf8') + 1;
  let count = 0;
  let truncated = rows.length > maxRows;
  const target = rows.slice(0, maxRows);
  for (const row of target) {
    const iso = Number.isFinite(row.at) && Math.abs(row.at) <= 8_640_000_000_000_000
      ? new Date(row.at).toISOString()
      : '';
    const line = [
      sanitizeCsvCell(row.id),
      sanitizeCsvCell(iso),
      sanitizeCsvCell(row.at),
      sanitizeCsvCell(row.source ?? 'executor'),
      sanitizeCsvCell(row.level),
      sanitizeCsvCell(row.traceId ?? ''),
      sanitizeCsvCell(row.text),
    ].join(',');
    const lineBytes = Buffer.byteLength(line, 'utf8') + 1;
    if (bytes + lineBytes > maxBytes) {
      truncated = true;
      break;
    }
    lines.push(line);
    bytes += lineBytes;
    count += 1;
  }
  return { csv: lines.join('\n') + '\n', count, truncated };
}

export interface JsonLogExportMeta {
  exportedAt: number;
  filter: string;
  query: {
    q: string | null;
    source: LogSource | null;
    from: number | null;
    to: number | null;
    traceId: string | null;
  };
  next: string | null;
}

/** Serializes bounded log rows to UTF-8 JSON with the same 2,000-row and 2 MiB byte cap as CSV export. */
export function formatLogsJson(
  rows: readonly CsvLogRow[],
  meta: JsonLogExportMeta,
  options: { maxRows?: number; maxBytes?: number } = {},
): { json: string; count: number; truncated: boolean } {
  const maxRows = Math.max(1, Math.min(LOG_EXPORT_MAX_ROWS, Math.floor(options.maxRows ?? LOG_EXPORT_MAX_ROWS)));
  const maxBytes = Math.max(4_096, Math.min(LOG_EXPORT_MAX_BYTES, Math.floor(options.maxBytes ?? LOG_EXPORT_MAX_BYTES)));
  const target = rows.slice(0, maxRows);
  let truncated = rows.length > maxRows || meta.next !== null;

  const buildEnvelope = (serializedItems: readonly string[], isTruncated: boolean, nextCursor: string | null): string =>
    `{"exportedAt":${JSON.stringify(meta.exportedAt)},"count":${serializedItems.length},"truncated":${isTruncated ? 'true' : 'false'},"filter":${JSON.stringify(meta.filter)},"query":${JSON.stringify(meta.query)},"items":[${serializedItems.join(',')}],"next":${JSON.stringify(nextCursor)}}`;

  const overheadBytes = Buffer.byteLength(buildEnvelope([], true, meta.next ?? '999999999999999'), 'utf8') + 16;
  const serialized: string[] = [];
  let bytes = overheadBytes;
  for (const row of target) {
    const entry = JSON.stringify(row);
    const entryBytes = Buffer.byteLength(entry, 'utf8') + (serialized.length > 0 ? 1 : 0);
    if (bytes + entryBytes > maxBytes) {
      truncated = true;
      break;
    }
    serialized.push(entry);
    bytes += entryBytes;
  }
  const nextCursor = truncated && serialized.length < target.length
    ? (target[serialized.length - 1]?.id ?? meta.next)
    : meta.next;
  return {
    json: buildEnvelope(serialized, truncated, nextCursor),
    count: serialized.length,
    truncated,
  };
}
