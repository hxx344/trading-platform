// asset.sqlite: the workbench ledger tables without the owner column (this service has one user). The statement
// wrapper keeps the shape of project_aggregation modules/asset/lib/sqlite.ts (0014655) so the copied readers run as they
// are; the migrations, the batch helper and the backup are not copied. Two writers share the file (WAL): import.ts
// replaces the whole ledger in one transaction, and the service (store.ts, since A-2) edits it under the sync lock
// (sync-lock.ts). The lock table is the workbench's sync_locks without its owner column: one row, id 1. The connections
// table (A-3/A-4) is the workbench's without its owner column: one sealed credential per connection name
// (credentials.ts); the import replaces it with the ledger. The fill_cache table (A-5) is the workbench's
// (drizzle/0002_fill_cache.sql at 7745181) without its owner column: the fills of one account and scope (slot) stored under
// the credential revision they were read with (fills-service.ts); the import empties it with the connections. A version
// before A-5 never reads it and leaves it alone. The service answers its reads from a second, read-only connection
// (mode `snapshot`), each answer in one short read transaction (snapshot() below), so an import committed between two of
// its statements cannot mix two ledgers in one answer (issue #11).
import { randomUUID } from 'node:crypto';
import { accessSync, constants, lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { QueryDatabase, QueryStatement, QueryValue } from './query.ts';
import { HISTORY_TABLE } from './history-cache.ts';
import { capDisputeJournal } from './cap-disputes.ts';
import { POSITION_SNAPSHOT_TABLE } from './position-snapshots.ts';

export const ASSET_DB_FILE = 'asset.sqlite';
// 仅在拒权清理事务失败时使用。独立于 SQLite 写锁，文件只含作废时间，不能授予权限。
const pendingStrcInvalidations = new Map<string, number>();
export function strcInvalidatedAt(file: string): number {
  const path = file + '.strc-invalidated-at';
  try { accessSync(dirname(file), constants.W_OK); } catch { return Number.MAX_SAFE_INTEGER; }
  try {
    const stat = lstatSync(path), uid = process.getuid?.();
    if (!stat.isFile() || stat.size > 16 || (uid !== undefined && stat.uid !== uid)) return Number.MAX_SAFE_INTEGER;
    const value = readFileSync(path, 'utf8'), at = Number(value);
    if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(at)) return Number.MAX_SAFE_INTEGER;
    return Math.max(pendingStrcInvalidations.get(file) ?? 0, at);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return pendingStrcInvalidations.get(file) ?? 0;
    return Number.MAX_SAFE_INTEGER;
  }
}

function invalidateStrc(file: string, at: number) {
  if (file === ':memory:') return;
  const path = file + '.strc-invalidated-at', temporary = path + '.' + randomUUID();
  const until = Math.max(at, pendingStrcInvalidations.get(file) ?? 0);
  pendingStrcInvalidations.set(file, until);
  try {
    const prior = strcInvalidatedAt(file);
    if (prior === Number.MAX_SAFE_INTEGER) return;
    writeFileSync(temporary, String(Math.max(until, prior)), { flag: 'wx', mode: 0o600, flush: true });
    renameSync(temporary, path);
    pendingStrcInvalidations.delete(file);
  } catch {
    try { unlinkSync(temporary); } catch { /* 文件未写入。保留进程内的作废时间，待下次可写打开时重试。 */ }
  }
}

const LOCK_TABLE = 'CREATE TABLE IF NOT EXISTS sync_locks (id INTEGER PRIMARY KEY CHECK (id = 1), expires INTEGER NOT NULL, token TEXT NOT NULL);';
const CONNECTIONS_TABLE = 'CREATE TABLE IF NOT EXISTS connections (exchange TEXT PRIMARY KEY NOT NULL, encrypted TEXT NOT NULL, updated_at TEXT NOT NULL);';
const FILL_CACHE_TABLE = 'CREATE TABLE IF NOT EXISTS fill_cache (account TEXT NOT NULL, scope TEXT NOT NULL, revision TEXT NOT NULL, data TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (account, scope));';
const SCHEMA = `CREATE TABLE IF NOT EXISTS assets (id TEXT PRIMARY KEY NOT NULL, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS snapshots (date TEXT PRIMARY KEY NOT NULL, data TEXT NOT NULL);
${LOCK_TABLE}
${CONNECTIONS_TABLE}
${FILL_CACHE_TABLE}
${POSITION_SNAPSHOT_TABLE}
${HISTORY_TABLE}`;

type PreparedSync = ReturnType<DatabaseSync['prepare']>;
const MAX_CACHED_STATEMENTS = 256;

class Statement implements QueryStatement {
  private prepareSql: (sql: string) => PreparedSync;
  private sql: string;
  private values: QueryValue[];
  constructor(prepareSql: (sql: string) => PreparedSync, sql: string, values: QueryValue[] = []) {
    this.prepareSql = prepareSql; this.sql = sql; this.values = values;
  }
  bind(...values: QueryValue[]): Statement { return new Statement(this.prepareSql, this.sql, values); }
  async first<T = Record<string, unknown>>(): Promise<T | null> {
    return (this.prepareSql(this.sql).get(...this.values) as T | undefined) ?? null;
  }
  async all<T = Record<string, unknown>>(): Promise<{ results: T[] }> {
    return { results: this.prepareSql(this.sql).all(...this.values) as T[] };
  }
  /** Synchronous reads for code inside a transaction (the sync lock), which must not await. */
  get<T = Record<string, unknown>>(): T | null {
    return (this.prepareSql(this.sql).get(...this.values) as T | undefined) ?? null;
  }
  /** Synchronous form of all() for code inside a transaction. */
  rows<T = Record<string, unknown>>(): T[] { return this.prepareSql(this.sql).all(...this.values) as T[]; }
  run(): number { return Number(this.prepareSql(this.sql).run(...this.values).changes); }
}

/** Thrown by a statement of a snapshot read started after its transaction ended (a reader that awaited before a query). */
export const SNAPSHOT_CLOSED = '资产库读取事务已结束：一次应答的查询必须在同一读取事务里同步发出';

/** A statement of one snapshot read: it runs only while that read transaction is open. */
class SnapshotStatement implements QueryStatement {
  private inner: Statement;
  private live: () => void;
  constructor(inner: Statement, live: () => void) { this.inner = inner; this.live = live; }
  bind(...values: QueryValue[]): SnapshotStatement { return new SnapshotStatement(this.inner.bind(...values), this.live); }
  async first<T = Record<string, unknown>>(): Promise<T | null> { this.live(); return this.inner.get<T>(); }
  async all<T = Record<string, unknown>>(): Promise<{ results: T[] }> { this.live(); return { results: this.inner.rows<T>() }; }
  get<T = Record<string, unknown>>(): T | null { this.live(); return this.inner.get<T>(); }
  rows<T = Record<string, unknown>>(): T[] { this.live(); return this.inner.rows<T>(); }
}
/** The database a snapshot read sees: the async readers (QueryDatabase) and synchronous get/rows. */
export interface SnapshotDb extends QueryDatabase { prepare(sql: string): SnapshotStatement }

export interface AssetDb extends QueryDatabase {
  prepare(sql: string): Statement;
  /**
   * Runs `read` in one deferred read transaction: every statement it issues before returning sees the same committed
   * state of the file. `read` may return a promise (the async readers), but their statements must all start before it
   * returns: one issued after the transaction ended throws SNAPSHOT_CLOSED instead of reading a later state. The
   * transaction never spans an await, so it neither holds the connection across other work nor blocks a writer (WAL);
   * an exception rolls it back before it propagates.
   */
  snapshot<T>(read: (database: SnapshotDb) => T): T;
  /** Runs `run` in one immediate transaction (BEGIN IMMEDIATE waits up to busy_timeout for the other writer); it must stay synchronous. */
  transaction<T>(run: () => T): T;
  /** The import's name for transaction(). */
  replace(write: () => void): void;
  /** Non-blocking best-effort WAL checkpoint (writable modes only). */
  checkpointPassive(): void;
  /** 资产库无法清理时，仅记录 STRC 旧证据的作废时间，不修改只读 SQLite 连接。 */
  invalidateStrc?: (at: number) => void;
  capDisputes?: ReturnType<typeof capDisputeJournal>;
  close(): void;
}

/**
 * `import` (the default) creates the tables and WAL; `read` opens an existing file without creating it or touching its
 * schema; `service` opens an existing file for the service's edits: it only adds the lock, connections and fill_cache tables
 * (a file imported before A-3 has no connections table, one before A-5 no fill_cache) and proves it can write
 * (a file the service account cannot write opens read-only in SQLite and fails only at the first write); `snapshot` is
 * `read` for the service's answers (store.ts): it waits at most a second, like `service`, because node:sqlite waits on
 * the event loop.
 */
export type AssetDbMode = 'import' | 'read' | 'service' | 'snapshot';
const SETUP: Record<AssetDbMode, string> = {
  import: `PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000; PRAGMA journal_size_limit = 4194304; PRAGMA cache_size = -512; PRAGMA temp_store = FILE; ${SCHEMA}`,
  read: 'PRAGMA busy_timeout = 5000; PRAGMA cache_size = -2048; PRAGMA temp_store = FILE;',
  snapshot: 'PRAGMA busy_timeout = 1000; PRAGMA cache_size = -2048; PRAGMA temp_store = FILE;',
  // node:sqlite waits synchronously, so the service, which also runs ADL and transfers, waits at most a second for an
  // import's transaction (the import itself waits 5 s); a write that cannot get the file in time answers 503.
  service: `PRAGMA busy_timeout = 1000; PRAGMA journal_size_limit = 4194304; PRAGMA cache_size = -2048; PRAGMA temp_store = FILE; ${LOCK_TABLE} ${CONNECTIONS_TABLE} ${FILL_CACHE_TABLE} ${POSITION_SNAPSHOT_TABLE} ${HISTORY_TABLE} DELETE FROM sync_locks WHERE 0;`,
};

export function openAssetDb(file: string, { readOnly = false, mode = readOnly ? 'read' : 'import' }: { readOnly?: boolean; mode?: AssetDbMode } = {}): AssetDb {
  const connection = mode === 'read' || mode === 'snapshot' ? new DatabaseSync(file, { readOnly: true }) : new DatabaseSync(file);
  try {
    connection.exec(SETUP[mode]);
    if ((mode === 'import' || mode === 'service')
        && !connection.prepare('PRAGMA table_info(asset_position_snapshots)').all().some(c => c.name === 'authorization_started_at')) {
      connection.exec('ALTER TABLE asset_position_snapshots ADD COLUMN authorization_started_at INTEGER');
    }
  } catch (error) { connection.close(); throw error; }
  const statements = new Map<string, PreparedSync>();
  const prepareCached = (sql: string): PreparedSync => {
    const hit = statements.get(sql);
    if (hit !== undefined) {
      statements.delete(sql);
      statements.set(sql, hit);
      return hit;
    }
    const compiled = connection.prepare(sql);
    if (statements.size >= MAX_CACHED_STATEMENTS) {
      const oldest = statements.keys().next().value;
      if (oldest !== undefined) statements.delete(oldest);
    }
    statements.set(sql, compiled);
    return compiled;
  };
  const transaction = <T>(run: () => T): T => {
    connection.exec('BEGIN IMMEDIATE');
    try { const result = run(); connection.exec('COMMIT'); return result; }
    catch (error) {
      // SQLite may have rolled back already; the first error is the one to report.
      try { connection.exec('ROLLBACK'); } catch { /* nothing left to roll back */ }
      throw error;
    }
  };
  const snapshot = <T>(read: (database: SnapshotDb) => T): T => {
    connection.exec('BEGIN');
    let open = true;
    const live = () => { if (!open) throw new Error(SNAPSHOT_CLOSED); };
    try {
      const result = read({ prepare: sql => new SnapshotStatement(new Statement(prepareCached, sql), live) });
      open = false;
      connection.exec('COMMIT');
      return result;
    } catch (error) {
      open = false;
      try { connection.exec('ROLLBACK'); } catch { /* nothing left to roll back */ }
      throw error;
    }
  };
  const isWritableMode = mode === 'import' || mode === 'service';
  const pending = pendingStrcInvalidations.get(file);
  if (isWritableMode && pending !== undefined) invalidateStrc(file, pending);
  const origTimeoutMs = mode === 'import' ? 5000 : 1000;
  let closed = false;
  const checkpointPassive = (): void => {
    if (closed || !isWritableMode) return;
    try {
      const row = connection.prepare('PRAGMA wal_checkpoint(PASSIVE)').get() as { busy?: number; log?: number; checkpointed?: number } | undefined;
      if (row && Number(row.busy) === 0 && Number(row.log) > 0 && Number(row.checkpointed) === Number(row.log)) {
        try {
          connection.exec('PRAGMA busy_timeout = 0; PRAGMA wal_checkpoint(TRUNCATE);');
        } finally {
          connection.exec(`PRAGMA busy_timeout = ${origTimeoutMs};`);
        }
      }
    } catch { /* best effort, never interrupt callers */ }
  };
  return {
    prepare: sql => new Statement(prepareCached, sql),
    snapshot,
    transaction,
    replace: write => transaction(write),
    checkpointPassive,
    invalidateStrc: at => invalidateStrc(file, at),
    capDisputes: capDisputeJournal(file),
    close: () => { if (!closed) { closed = true; statements.clear(); connection.close(); } },
  };
}

/** asset.sqlite and its side files must be plain files of this account: one left by root (a hand import) is not taken over. */
export function assertOwnFiles(dataDir: string, uid = process.getuid?.()): void {
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    const path = join(dataDir, ASSET_DB_FILE + suffix);
    let stat;
    try { stat = lstatSync(path); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error; }
    if (!stat.isFile()) throw new Error(`${path} 不是普通文件，未改动`);
    if (uid !== undefined && stat.uid !== uid) throw new Error(`${path} 归 uid ${stat.uid}，不归服务账户（uid ${uid}），未改动；请把它改回服务账户所有（chown）后重试`);
  }
}
