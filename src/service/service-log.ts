// The service's own log lines, kept for the page's 日志 tab. Everything the service writes to stdout and stderr (which
// systemd puts in the journal) is copied here line by line, so the page shows the same text as `journalctl -u trading-platform`
// without a shell on the server. The journal stays the complete record: this copy keeps 14 days and at most 50000
// lines. Alerts, problems and ordinary messages have separate ingestion and retention budgets.
// Backward-compatible nullable columns `source` and `trace_id` support cross-process log aggregation and trace stitching
// without breaking v0.307.1 rollback.
import { DatabaseSync, type SQLInputValue, type StatementSync } from 'node:sqlite';
import {
  LOG_EXPORT_MAX_ROWS,
  LOG_LINE_MAX,
  LOG_SOURCES,
  extractTraceId,
  inferLogSource,
  isLogSource,
  logLevel,
  normalizeTraceId,
  sanitizeLogLine,
  type LogLevel,
  type LogSource,
} from '../core/log-ring.ts';

export { LOG_SOURCES, extractTraceId, inferLogSource, isLogSource, logLevel, normalizeTraceId, type LogLevel, type LogSource };

export const LOG_RETENTION_MS = 14 * 86_400_000;
const ROW_LIMIT = { info: 40_000, problem: 8_000, alert: 2_000 } as const;
const MINUTE_LIMIT = { info: 1200, problem: 240, alert: 120 } as const;
const BUFFER_LIMIT = { info: 1440, problem: 416, alert: 192 } as const;
const FLUSH_MS = 250;
const MAX_PARTIAL = 8_192;
export const LOG_PAGE_MAX = 200;
export const LOG_QUERY_MAX_LEN = 120;
export const LOG_TRACE_MAX_LEN = 96;
const PRUNE_EVERY_MS = 10 * 60_000;

export interface LogRow {
  id: string;
  at: number;
  level: LogLevel;
  source: LogSource;
  traceId: string | null;
  text: string;
}
export type LogFilter = 'all' | 'problems';

export interface LogAppendMeta {
  source?: LogSource;
  traceId?: string | null;
  at?: number;
  level?: LogLevel;
}

export interface LogQueryInput {
  filter?: LogFilter;
  before?: number | null;
  limit?: number;
  maxLimit?: number;
  q?: string | null;
  source?: LogSource | null;
  from?: number | null;
  to?: number | null;
  traceId?: string | null;
}

export interface LogPageResult {
  items: LogRow[];
  next: string | null;
  pendingWrites?: number;
}

export interface LogLineEvent {
  at: number;
  level: LogLevel;
  source: LogSource;
  traceId: string | null;
  text: string;
}

function asLogLevel(value: unknown): LogLevel {
  return value === 'alert' || value === 'problem' ? value : 'info';
}

function asLogSource(value: unknown): LogSource {
  return isLogSource(value) ? value : 'executor';
}

function toLogRow(row: Record<string, unknown>): LogRow {
  const id = typeof row.id === 'number' || typeof row.id === 'bigint' || typeof row.id === 'string' ? String(row.id) : '0';
  const at = typeof row.at === 'number' ? row.at : Number(row.at ?? 0);
  const text = typeof row.text === 'string' ? row.text : '';
  const traceId = typeof row.trace_id === 'string' && row.trace_id ? row.trace_id : null;
  return {
    id,
    at,
    level: asLogLevel(row.level),
    source: asLogSource(row.source),
    traceId,
    text,
  };
}

function ensureColumns(db: DatabaseSync): void {
  const cols = new Set<string>();
  for (const row of db.prepare('PRAGMA table_info(lines)').all()) {
    if (typeof row.name === 'string') cols.add(row.name);
  }
  if (!cols.has('source')) db.exec('ALTER TABLE lines ADD COLUMN source TEXT');
  if (!cols.has('trace_id')) db.exec('ALTER TABLE lines ADD COLUMN trace_id TEXT');
}

export function createServiceLog({
  file,
  now = Date.now,
  onLine,
}: {
  file: string;
  now?: () => number;
  onLine?: (event: LogLineEvent) => void;
}) {
  const db = new DatabaseSync(file);
  try {
    db.exec(`PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 2000; PRAGMA cache_size = -256; PRAGMA temp_store = FILE;
      CREATE TABLE IF NOT EXISTS lines (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, level TEXT NOT NULL, text TEXT NOT NULL, source TEXT, trace_id TEXT);
      PRAGMA journal_size_limit=4194304;`);
    ensureColumns(db);
    db.exec(`CREATE INDEX IF NOT EXISTS lines_at ON lines (at);
      CREATE INDEX IF NOT EXISTS lines_level ON lines (level, id);
      CREATE INDEX IF NOT EXISTS lines_source ON lines (source, id);
      CREATE INDEX IF NOT EXISTS lines_trace ON lines (trace_id, id);`);
  } catch (error) {
    try { db.close(); } catch { /* preserve open/init error */ }
    throw error;
  }

  const insert = db.prepare('INSERT INTO lines (at, level, text, source, trace_id) VALUES (?, ?, ?, ?, ?)');
  let minute = Math.floor(now() / 60_000), dropped = 0, prunedAt = -Infinity;
  const written = { info: 0, problem: 0, alert: 0 };
  const buffered = { info: 0, problem: 0, alert: 0 };
  const pending: { text: string; at: number; level: LogLevel; source: LogSource; traceId: string | null }[] = [];
  const listeners = new Set<(event: LogLineEvent) => void>(onLine ? [onLine] : []);
  const expired = db.prepare('DELETE FROM lines WHERE at < ?');
  const excess = db.prepare('DELETE FROM lines WHERE level = ? AND id <= (SELECT id FROM lines WHERE level = ? ORDER BY id DESC LIMIT 1 OFFSET ?)');
  const selectAll = db.prepare('SELECT id, at, level, text, source, trace_id FROM lines ORDER BY id DESC LIMIT ?');
  const selectAllBefore = db.prepare('SELECT id, at, level, text, source, trace_id FROM lines WHERE id < ? ORDER BY id DESC LIMIT ?');
  const selectProblems = db.prepare("SELECT id, at, level, text, source, trace_id FROM lines WHERE level IN ('alert', 'problem') ORDER BY id DESC LIMIT ?");
  const selectProblemsBefore = db.prepare("SELECT id, at, level, text, source, trace_id FROM lines WHERE id < ? AND level IN ('alert', 'problem') ORDER BY id DESC LIMIT ?");
  const stmtCache = new Map<string, StatementSync>();
  const prepareCached = (sql: string): StatementSync => {
    let stmt = stmtCache.get(sql);
    if (!stmt) {
      stmt = db.prepare(sql);
      if (stmtCache.size < 64) stmtCache.set(sql, stmt);
    }
    return stmt;
  };
  let timer: NodeJS.Timeout | undefined;
  let closed = false;

  function flush(forcePrune = false): void {
    if (timer) clearTimeout(timer);
    timer = undefined;
    if (closed || !db.isOpen) return;
    if (!pending.length && !forcePrune) return;
    const at = now(), prune = forcePrune || at < prunedAt || at - prunedAt >= PRUNE_EVERY_MS;
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const row of pending) insert.run(row.at, row.level, row.text, row.source, row.traceId);
      if (prune) {
        expired.run(at - LOG_RETENTION_MS);
        for (const level of ['info', 'problem', 'alert'] as const) excess.run(level, level, ROW_LIMIT[level]);
      }
      db.exec('COMMIT');
      pending.length = 0;
      buffered.info = buffered.problem = buffered.alert = 0;
      if (prune) prunedAt = at;
    } catch (error) {
      if (db.isTransaction) {
        try { db.exec('ROLLBACK'); } catch { /* preserve primary transaction failure */ }
      }
      throw error;
    }
  }
  const onExit = () => { try { flush(); } catch { /* journalctl retains the original lines */ } };
  process.once('exit', onExit);
  // Unfinished lines, one per stream, so a half line on stdout never joins a line on stderr.
  const partials = new Map<string, string>();

  function write(text: string, at: number, level: LogLevel = 'info', source: LogSource = 'executor', traceId: string | null = null) {
    if (closed) return;
    if (buffered[level] < BUFFER_LIMIT[level]) {
      pending.push({ text, at, level, source, traceId });
      buffered[level]++;
    } else {
      dropped++;
    }
    timer ??= setTimeout(onExit, FLUSH_MS).unref();
  }

  function append(raw: string, meta?: LogAppendMeta): void {
    if (closed) return;
    const clockNow = now();
    const at = typeof meta?.at === 'number' && Number.isFinite(meta.at) && meta.at >= 0 ? Math.trunc(meta.at) : clockNow;
    const current = Math.floor(clockNow / 60_000);
    if (current !== minute) {
      if (dropped && buffered.info < BUFFER_LIMIT.info) {
        write(`日志过多：有 ${dropped} 行未写入页面日志（服务日志 journalctl 里完整）`, clockNow, 'info', 'executor', null);
        dropped = 0;
      }
      minute = current;
      written.info = written.problem = written.alert = 0;
    }
    // Control characters (escape sequences included) are not shown; tabs become spaces.
    const text = sanitizeLogLine(raw, LOG_LINE_MAX);
    if (!text.trim()) return;
    const level = meta?.level ?? logLevel(text);
    const source: LogSource = meta?.source && isLogSource(meta.source) ? meta.source : inferLogSource(text, 'executor');
    const traceId = meta?.traceId !== undefined ? normalizeTraceId(meta.traceId) : extractTraceId(text);
    for (const listener of listeners) {
      try { listener({ at, level, source, traceId, text }); } catch { /* observer error never blocks logging */ }
    }
    if (written[level] >= MINUTE_LIMIT[level]) {
      dropped += 1;
      return;
    }
    written[level]++;
    write(text, at, level, source, traceId);
  }

  function query(input: LogQueryInput = {}): LogPageResult {
    try { flush(); } catch { /* Reads stay available while the journal copy cannot write. */ }
    const filter: LogFilter = input.filter === 'problems' ? 'problems' : 'all';
    const before = input.before ?? null;
    const upper = Math.max(1, Math.min(LOG_EXPORT_MAX_ROWS, Math.floor(input.maxLimit ?? LOG_PAGE_MAX)));
    const size = Math.max(1, Math.min(upper, Math.floor(input.limit ?? 100)));
    const q = typeof input.q === 'string' && input.q.trim() ? input.q.trim().slice(0, LOG_QUERY_MAX_LEN) : null;
    const source = input.source && isLogSource(input.source) ? input.source : null;
    const from = typeof input.from === 'number' && Number.isFinite(input.from) ? Math.trunc(input.from) : null;
    const to = typeof input.to === 'number' && Number.isFinite(input.to) ? Math.trunc(input.to) : null;
    const traceId = typeof input.traceId === 'string' && input.traceId.trim() ? input.traceId.trim().slice(0, LOG_TRACE_MAX_LEN) : null;

    // Fast path for legacy un-filtered queries (reuses fixed prepared statements).
    if (q === null && source === null && from === null && to === null && traceId === null) {
      const rawRows = before === null
        ? (filter === 'problems' ? selectProblems : selectAll).all(size + 1)
        : (filter === 'problems' ? selectProblemsBefore : selectAllBefore).all(before, size + 1);
      const items = rawRows.slice(0, size).map(row => toLogRow(row));
      return {
        items,
        next: rawRows.length > size ? items.at(-1)!.id : null,
        ...(pending.length ? { pendingWrites: pending.length } : {}),
      };
    }

    const clauses: string[] = [];
    const params: SQLInputValue[] = [];
    if (filter === 'problems') clauses.push("level IN ('alert', 'problem')");
    if (before !== null) {
      clauses.push('id < ?');
      params.push(before);
    }
    if (source !== null) {
      if (source === 'executor') clauses.push("(source IS NULL OR source = 'executor')");
      else {
        clauses.push('source = ?');
        params.push(source);
      }
    }
    if (from !== null) {
      clauses.push('at >= ?');
      params.push(from);
    }
    if (to !== null) {
      clauses.push('at <= ?');
      params.push(to);
    }
    if (traceId !== null) {
      clauses.push('(trace_id = ? OR instr(text, ?) > 0)');
      params.push(traceId, traceId);
    }
    if (q !== null) {
      const lowered = q.toLowerCase();
      clauses.push("(instr(lower(text), ?) > 0 OR instr(lower(COALESCE(trace_id, '')), ?) > 0)");
      params.push(lowered, lowered);
    }
    const whereSql = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const sql = `SELECT id, at, level, text, source, trace_id FROM lines ${whereSql} ORDER BY id DESC LIMIT ?`;
    const rawRows = prepareCached(sql).all(...params, size + 1);
    const items = rawRows.slice(0, size).map(row => toLogRow(row));
    return {
      items,
      next: rawRows.length > size ? items.at(-1)!.id : null,
      ...(pending.length ? { pendingWrites: pending.length } : {}),
    };
  }

  return {
    append,
    /** Text written to a stream in pieces: whole lines are kept, the rest waits for its newline (bounded, per stream). */
    take(chunk: string, streamKey = '', logSource?: LogSource): void {
      if (closed) return;
      const lines = ((partials.get(streamKey) ?? '') + chunk).split('\n');
      let rest = lines.pop() ?? '';
      if (rest.length > MAX_PARTIAL) { lines.push(rest); rest = ''; }
      if (rest) partials.set(streamKey, rest); else partials.delete(streamKey);
      const meta = logSource ? { source: logSource } : undefined;
      for (const line of lines) append(line, meta);
    },
    /** Register a lightweight observer for incoming log lines (used by metrics telemetry). */
    addListener(listener: (event: LogLineEvent) => void): () => void {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    /** Newest first; `before` is the id the previous page ended with. */
    page({ filter = 'all', before = null, limit = 100 }: { filter?: LogFilter; before?: number | null; limit?: number }): LogPageResult {
      return query({ filter, before, limit, maxLimit: LOG_PAGE_MAX });
    },
    query,
    prune: () => flush(true),
    close(): void {
      if (closed) return;
      process.off('exit', onExit);
      listeners.clear();
      if (timer) { clearTimeout(timer); timer = undefined; }
      try {
        for (const rest of partials.values()) append(rest);
        partials.clear();
        flush();
      } finally {
        closed = true;
        if (timer) { clearTimeout(timer); timer = undefined; }
        stmtCache.clear();
        if (db.isOpen) db.close();
      }
    },
  };
}
export type ServiceLog = ReturnType<typeof createServiceLog>;

/**
 * Copies what is written to `stream` into `log` as well; returns the undo. A failure to store a line never affects the
 * write itself. Undo only restores the original when no one replaced the write function since.
 */
export function teeStream(stream: NodeJS.WriteStream, log: ServiceLog): () => void {
  const original = stream.write;
  const source = String((stream as { fd?: number }).fd ?? '');
  const tee = function (this: NodeJS.WriteStream, chunk: unknown, ...rest: unknown[]): boolean {
    try { log.take(typeof chunk === 'string' ? chunk : Buffer.isBuffer(chunk) || chunk instanceof Uint8Array ? Buffer.from(chunk).toString('utf8') : '', source); }
    catch { /* the journal still has the line */ }
    return (original as (...args: unknown[]) => boolean).call(this, chunk, ...rest);
  } as typeof stream.write;
  stream.write = tee;
  return () => { if (stream.write === tee) stream.write = original; };
}
