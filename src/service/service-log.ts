// The service's own log lines, kept for the page's 日志 tab. Everything the service writes to stdout and stderr (which
// systemd puts in the journal) is copied here line by line, so the page shows the same text as `journalctl -u trading-platform`
// without a shell on the server. The journal stays the complete record: this copy keeps 14 days and at most 50000
// lines. Alerts, problems and ordinary messages have separate ingestion and retention budgets.
import { DatabaseSync } from 'node:sqlite';

export const LOG_RETENTION_MS = 14 * 86_400_000;
const ROW_LIMIT = { info: 40_000, problem: 8_000, alert: 2_000 } as const;
const MINUTE_LIMIT = { info: 1200, problem: 240, alert: 120 } as const;
const BUFFER_LIMIT = { info: 1440, problem: 416, alert: 192 } as const;
const FLUSH_MS = 250;
const MAX_LINE = 2_000;
const MAX_PARTIAL = 8_192;
const PAGE_MAX = 200;
const PRUNE_EVERY_MS = 10 * 60_000;

export type LogLevel = 'alert' | 'problem' | 'info';
export interface LogRow { id: string; at: number; level: LogLevel; text: string }
export type LogFilter = 'all' | 'problems';

/** Alerts are the lines the robot also sends; problems are failures, refusals and disconnects worth a look. */
export function logLevel(text: string): LogLevel {
  if (text.startsWith('告警：')) return 'alert';
  return /失败|出错|错误|异常|无法|拒绝|超时|断开|过期|受阻|不一致|未知/.test(text) ? 'problem' : 'info';
}

export function createServiceLog({ file, now = Date.now }: { file: string; now?: () => number }) {
  const db = new DatabaseSync(file);
  db.exec(`PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 2000; PRAGMA cache_size = -256; PRAGMA temp_store = FILE;
    CREATE TABLE IF NOT EXISTS lines (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, level TEXT NOT NULL, text TEXT NOT NULL);
    PRAGMA journal_size_limit=4194304;
    CREATE INDEX IF NOT EXISTS lines_at ON lines (at);
    CREATE INDEX IF NOT EXISTS lines_level ON lines (level, id);`);
  const insert = db.prepare('INSERT INTO lines (at, level, text) VALUES (?, ?, ?)');
  let minute = Math.floor(now() / 60_000), dropped = 0, prunedAt = -Infinity;
  const written = { info: 0, problem: 0, alert: 0 };
  const buffered = { info: 0, problem: 0, alert: 0 };
  const pending: { text: string; at: number; level: LogLevel }[] = [];
  const expired = db.prepare('DELETE FROM lines WHERE at < ?');
  const excess = db.prepare('DELETE FROM lines WHERE level = ? AND id <= (SELECT id FROM lines WHERE level = ? ORDER BY id DESC LIMIT 1 OFFSET ?)');
  const selectAll = db.prepare('SELECT id, at, level, text FROM lines ORDER BY id DESC LIMIT ?');
  const selectAllBefore = db.prepare('SELECT id, at, level, text FROM lines WHERE id < ? ORDER BY id DESC LIMIT ?');
  const selectProblems = db.prepare("SELECT id, at, level, text FROM lines WHERE level IN ('alert', 'problem') ORDER BY id DESC LIMIT ?");
  const selectProblemsBefore = db.prepare("SELECT id, at, level, text FROM lines WHERE id < ? AND level IN ('alert', 'problem') ORDER BY id DESC LIMIT ?");
  let timer: NodeJS.Timeout | undefined;

  function flush(forcePrune = false): void {
    if (timer) clearTimeout(timer);
    timer = undefined;
    if (!pending.length && !forcePrune) return;
    const at = now(), prune = forcePrune || at < prunedAt || at - prunedAt >= PRUNE_EVERY_MS;
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const row of pending) insert.run(row.at, row.level, row.text);
      if (prune) {
        expired.run(at - LOG_RETENTION_MS);
        for (const level of ['info', 'problem', 'alert'] as const) excess.run(level, level, ROW_LIMIT[level]);
      }
      db.exec('COMMIT');
      pending.length = 0;
      buffered.info = buffered.problem = buffered.alert = 0;
      if (prune) prunedAt = at;
    } catch (error) { if (db.isTransaction) db.exec('ROLLBACK'); throw error; }
  }
  const onExit = () => { try { flush(); } catch { /* journalctl retains the original lines */ } };
  process.once('exit', onExit);
  // Unfinished lines, one per source, so a half line on stdout never joins a line on stderr.
  const partials = new Map<string, string>();

  function write(text: string, at: number, level: LogLevel = 'info') {
    if (buffered[level] < BUFFER_LIMIT[level]) { pending.push({ text, at, level }); buffered[level]++; }
    else dropped++;
    timer ??= setTimeout(onExit, FLUSH_MS).unref();
  }
  function append(raw: string): void {
    const at = now();
    const current = Math.floor(at / 60_000);
    if (current !== minute) {
      if (dropped && buffered.info < BUFFER_LIMIT.info) {
        write(`日志过多：有 ${dropped} 行未写入页面日志（服务日志 journalctl 里完整）`, at);
        dropped = 0;
      }
      minute = current; written.info = written.problem = written.alert = 0;
    }
    // Control characters (escape sequences included) are not shown; tabs become spaces.
    const text = raw.replace(/[\x00-\x1f\x7f]+/g, ' ').trimEnd().slice(0, MAX_LINE);
    if (!text.trim()) return;
    const level = logLevel(text);
    if (written[level] >= MINUTE_LIMIT[level]) { dropped += 1; return; }
    written[level]++;
    write(text, at, level);
  }

  return {
    append,
    /** Text written to a stream in pieces: whole lines are kept, the rest waits for its newline (bounded, per source). */
    take(chunk: string, source = ''): void {
      const lines = ((partials.get(source) ?? '') + chunk).split('\n');
      let rest = lines.pop() ?? '';
      if (rest.length > MAX_PARTIAL) { lines.push(rest); rest = ''; }
      if (rest) partials.set(source, rest); else partials.delete(source);
      for (const line of lines) append(line);
    },
    /** Newest first; `before` is the id the previous page ended with. */
    page({ filter = 'all', before = null, limit = 100 }: { filter?: LogFilter; before?: number | null; limit?: number }): { items: LogRow[]; next: string | null; pendingWrites?: number } {
      try { flush(); } catch { /* Reads stay available while the journal copy cannot write. */ }
      const size = Math.max(1, Math.min(PAGE_MAX, Math.floor(limit)));
      const rows = (before === null
        ? (filter === 'problems' ? selectProblems : selectAll).all(size + 1)
        : (filter === 'problems' ? selectProblemsBefore : selectAllBefore).all(before, size + 1)) as { id: number; at: number; level: LogLevel; text: string }[];
      const items = rows.slice(0, size).map(row => ({ id: String(row.id), at: row.at, level: row.level, text: row.text }));
      return { items, next: rows.length > size ? items.at(-1)!.id : null, ...(pending.length ? { pendingWrites: pending.length } : {}) };
    },
    prune: () => flush(true),
    close(): void {
      process.off('exit', onExit);
      try { for (const rest of partials.values()) append(rest); partials.clear(); flush(); }
      finally { db.close(); }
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
