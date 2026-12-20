// 公共 SQLite 托管底座（Layer 0，docs/shared-primitives.md）：
// - 统一开启 WAL、busy_timeout、synchronous=NORMAL、journal_size_limit=4 MiB、foreign_keys=ON、temp_store=FILE
// - 提供幂等加列 ensureColumns、支持嵌套 SAVEPOINT 且回滚异常绝不遮蔽原错的 withImmediateTransaction
// - 提供空闲 WAL 非阻塞检查点 checkpointPassive（L049 / L202）与幂等安全关闭 close()
import { chmodSync, existsSync, lstatSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync, type SQLInputValue, type SQLOutputValue, type StatementSync } from 'node:sqlite';

export const DEFAULT_SQLITE_BUSY_TIMEOUT_MS = 5_000;
export const DEFAULT_SQLITE_JOURNAL_SIZE_LIMIT = 4_194_304;

export type SqliteSynchronousMode = 'OFF' | 'NORMAL' | 'FULL' | 'EXTRA';
export type SqliteTempStoreMode = 'DEFAULT' | 'FILE' | 'MEMORY';
export type SqliteCheckpointMode = 'PASSIVE' | 'FULL' | 'RESTART' | 'TRUNCATE';

const VALID_SYNCHRONOUS = new Set<SqliteSynchronousMode>(['OFF', 'NORMAL', 'FULL', 'EXTRA']);
const VALID_TEMP_STORE = new Set<SqliteTempStoreMode>(['DEFAULT', 'FILE', 'MEMORY']);
const VALID_CHECKPOINT = new Set<SqliteCheckpointMode>(['PASSIVE', 'FULL', 'RESTART', 'TRUNCATE']);
const SQL_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

let savepointCounter = 0;

export interface SqliteColumnSpec {
  readonly name: string;
  /** `ALTER TABLE ... ADD COLUMN <name> <definition>` 中的列类型与约束定义。 */
  readonly definition: string;
}

export interface ManagedSqliteOptions {
  readonly busyTimeoutMs?: number;
  readonly synchronous?: SqliteSynchronousMode;
  readonly journalSizeLimitBytes?: number;
  readonly foreignKeys?: boolean;
  readonly tempStore?: SqliteTempStoreMode;
  /** SQLite PRAGMA cache_size（负数表示 KiB，如 -256 / -512）。 */
  readonly cacheSize?: number;
  /** 为 true 时在打开前递归创建父目录（`:memory:` 忽略）；默认 false 以保留既有失败路径语义。 */
  readonly mkdirParent?: boolean;
  /** POSIX 文件权限（如 0o600）；Windows 或 `:memory:` 自动跳过。 */
  readonly fileMode?: number;
  /** 关闭前是否执行一次 best-effort WAL 检查点（如 `'TRUNCATE'`）；默认 false。 */
  readonly checkpointOnClose?: SqliteCheckpointMode | false;
  /** 打开并设置 PRAGMA 后立即执行的建表/索引 DDL；若失败自动关闭句柄再重抛。 */
  readonly initSql?: string;
}

export interface ImmediateTransactionControl {
  /** 标记本次事务在回调正常返回时执行 ROLLBACK 而非 COMMIT（适合业务拒绝分支无异常回滚）。 */
  rollback(): void;
}

export interface WalCheckpointResult {
  readonly ok: boolean;
  readonly skipped: boolean;
  readonly busy: number;
  readonly logFrames: number;
  readonly checkpointedFrames: number;
}

export interface SqlitePragmaSummary {
  readonly journalMode: string;
  readonly synchronous: number;
  readonly busyTimeoutMs: number;
  readonly journalSizeLimitBytes: number;
  readonly foreignKeys: boolean;
  readonly tempStore: number;
  readonly cacheSize: number;
}

export interface ManagedSqlite {
  readonly db: DatabaseSync;
  readonly path: string;
  readonly isClosed: boolean;
  ensureColumns(table: string, cols: readonly SqliteColumnSpec[]): string[];
  withImmediateTransaction<T>(fn: (tx: ImmediateTransactionControl) => T): T;
  checkpointPassive(): WalCheckpointResult;
  pragmaSummary(): SqlitePragmaSummary;
  close(): void;
}

export type SqliteRow = Record<string, SQLOutputValue>;
export type SqliteNamedParams = Record<string, SQLInputValue>;

function isNamedParams(value: SqliteNamedParams | SQLInputValue): value is SqliteNamedParams {
  return typeof value === 'object' && value !== null && !ArrayBuffer.isView(value);
}

/** 严格读取 SQLite 字符串列；列缺失或非 string 时抛 TypeError，避免静默吞错。 */
export function expectSqliteString(row: SqliteRow, column: string): string {
  const value = row[column];
  if (typeof value !== 'string') {
    throw new TypeError(`SQLite 列 ${column} 预期为 string，实际为 ${value === null ? 'null' : typeof value}`);
  }
  return value;
}

/** 严格读取可空 SQLite 字符串列。 */
export function expectSqliteNullableString(row: SqliteRow, column: string): string | null {
  const value = row[column];
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') {
    throw new TypeError(`SQLite 列 ${column} 预期为 string | null，实际为 ${typeof value}`);
  }
  return value;
}

/** 严格读取 SQLite 有限数值列（不接受 null / string / bigint / NaN / Infinity）。 */
export function expectSqliteNumber(row: SqliteRow, column: string): number {
  const value = row[column];
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`SQLite 列 ${column} 预期为有限 number，实际为 ${value === null ? 'null' : String(value)}`);
  }
  return value;
}

/** 严格读取可空 SQLite 有限数值列。 */
export function expectSqliteNullableNumber(row: SqliteRow, column: string): number | null {
  const value = row[column];
  if (value === null || value === undefined) return null;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`SQLite 列 ${column} 预期为有限 number | null，实际为 ${String(value)}`);
  }
  return value;
}

/** 严格校验并读取 SQLite 枚举字符串列。 */
export function expectSqliteEnum<T extends string>(
  row: SqliteRow,
  column: string,
  allowed: readonly T[],
): T {
  const value = expectSqliteString(row, column);
  for (const item of allowed) {
    if (item === value) return item;
  }
  throw new TypeError(`SQLite 列 ${column} 枚举值非法：${value.slice(0, 40)}`);
}

/** 严格校验并读取可空 SQLite 枚举字符串列。 */
export function expectSqliteNullableEnum<T extends string>(
  row: SqliteRow,
  column: string,
  allowed: readonly T[],
): T | null {
  const value = expectSqliteNullableString(row, column);
  if (value === null) return null;
  for (const item of allowed) {
    if (item === value) return item;
  }
  throw new TypeError(`SQLite 列 ${column} 枚举值非法：${value.slice(0, 40)}`);
}

/** 类型安全的 SQLite 多行查询辅助函数：通过显式解码器替代 `as unknown as T[]`。 */
export function queryRows<T>(
  stmt: StatementSync,
  decode: (row: SqliteRow) => T,
  ...params: SQLInputValue[]
): T[];
export function queryRows<T>(
  stmt: StatementSync,
  decode: (row: SqliteRow) => T,
  namedParameters: SqliteNamedParams,
  ...anonymousParameters: SQLInputValue[]
): T[];
export function queryRows<T>(
  stmt: StatementSync,
  decode: (row: SqliteRow) => T,
  first?: SqliteNamedParams | SQLInputValue,
  ...rest: SQLInputValue[]
): T[] {
  if (first === undefined) return stmt.all().map(decode);
  if (isNamedParams(first)) return stmt.all(first, ...rest).map(decode);
  return stmt.all(first, ...rest).map(decode);
}

/** 类型安全的 SQLite 单行查询辅助函数：通过显式解码器替代 `as unknown as T`。 */
export function queryOne<T>(
  stmt: StatementSync,
  decode: (row: SqliteRow) => T,
  ...params: SQLInputValue[]
): T | undefined;
export function queryOne<T>(
  stmt: StatementSync,
  decode: (row: SqliteRow) => T,
  namedParameters: SqliteNamedParams,
  ...anonymousParameters: SQLInputValue[]
): T | undefined;
export function queryOne<T>(
  stmt: StatementSync,
  decode: (row: SqliteRow) => T,
  first?: SqliteNamedParams | SQLInputValue,
  ...rest: SQLInputValue[]
): T | undefined {
  const row = first === undefined
    ? stmt.get()
    : isNamedParams(first)
      ? stmt.get(first, ...rest)
      : stmt.get(first, ...rest);
  return row === undefined ? undefined : decode(row);
}

function assertSqlIdentifier(name: string, label: string): string {
  if (typeof name !== 'string' || !SQL_IDENT_RE.test(name)) {
    throw new TypeError(`非法 SQLite ${label}标识符：${String(name).slice(0, 40)}`);
  }
  return name;
}

function assertNonNegativeInt(value: number, label: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new TypeError(`SQLite ${label} 须为非负整数`);
  }
  return value;
}

function readPragmaValue(db: DatabaseSync, pragmaSql: string, key: string): unknown {
  const row = db.prepare(pragmaSql).get() as Record<string, unknown> | undefined;
  return row?.[key];
}

function applyFileModeBestEffort(filePath: string, mode: number): void {
  if (process.platform === 'win32' || filePath === ':memory:') return;
  for (const target of [filePath, `${filePath}-wal`, `${filePath}-shm`]) {
    try {
      if (existsSync(target) && !lstatSync(target).isSymbolicLink()) {
        chmodSync(target, mode);
      }
    } catch {
      /* best effort on non-POSIX fs */
    }
  }
}

/**
 * 幂等检查并补齐 SQLite 表缺失列；返回本次实际新增的列名列表（全已存在时返回空数组）。
 * 若目标表不存在或标识符非法则抛错。
 */
export function ensureColumns(
  db: DatabaseSync,
  table: string,
  cols: readonly SqliteColumnSpec[],
): string[] {
  const safeTable = assertSqlIdentifier(table, '表名');
  const existingRows = db.prepare(`PRAGMA table_info("${safeTable}")`).all() as Record<string, unknown>[];
  if (existingRows.length === 0) {
    throw new Error(`SQLite 表不存在，无法执行幂等加列：${safeTable}`);
  }
  const existingNames = new Set<string>();
  for (const row of existingRows) {
    if (typeof row.name === 'string') existingNames.add(row.name.toLowerCase());
  }
  const added: string[] = [];
  for (const col of cols) {
    const safeCol = assertSqlIdentifier(col.name, '列名');
    const def = typeof col.definition === 'string' ? col.definition.trim() : '';
    if (!def || def.includes(';')) {
      throw new TypeError(`非法 SQLite 列定义：${safeCol}`);
    }
    if (existingNames.has(safeCol.toLowerCase())) continue;
    db.exec(`ALTER TABLE "${safeTable}" ADD COLUMN "${safeCol}" ${def}`);
    existingNames.add(safeCol.toLowerCase());
    added.push(safeCol);
  }
  return added;
}

/**
 * 原子写事务封装：
 * - 顶层使用 `BEGIN IMMEDIATE` / `COMMIT` / `ROLLBACK`；
 * - 若调用时已处于外层事务中（`db.isTransaction === true`），自动降级为命名 `SAVEPOINT` 支持嵌套回滚；
 * - 回调或提交抛错时，回滚自身的任何异常均被吞掉，确保绝不遮蔽原始业务/数据库错误。
 */
export function withImmediateTransaction<T>(
  db: DatabaseSync,
  fn: (tx: ImmediateTransactionControl) => T,
): T {
  let rollbackRequested = false;
  const control: ImmediateTransactionControl = {
    rollback() {
      rollbackRequested = true;
    },
  };

  const assertSyncResult = (value: unknown): void => {
    if (value !== null && (typeof value === 'object' || typeof value === 'function') && typeof (value as { then?: unknown }).then === 'function') {
      Promise.resolve(value).catch(() => undefined);
      throw new TypeError('SQLite 写事务回调不能是异步函数');
    }
  };

  if (db.isTransaction) {
    const sp = `tp_sp_${++savepointCounter}`;
    db.exec(`SAVEPOINT ${sp}`);
    let result: T;
    try {
      result = fn(control);
      assertSyncResult(result);
    } catch (originalError) {
      try { db.exec(`ROLLBACK TO SAVEPOINT ${sp}`); } catch { /* never mask originalError */ }
      try { db.exec(`RELEASE SAVEPOINT ${sp}`); } catch { /* never mask originalError */ }
      throw originalError;
    }
    if (rollbackRequested) {
      db.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
      db.exec(`RELEASE SAVEPOINT ${sp}`);
      return result;
    }
    try {
      db.exec(`RELEASE SAVEPOINT ${sp}`);
    } catch (commitError) {
      try { db.exec(`ROLLBACK TO SAVEPOINT ${sp}`); } catch { /* never mask commitError */ }
      try { db.exec(`RELEASE SAVEPOINT ${sp}`); } catch { /* never mask commitError */ }
      throw commitError;
    }
    return result;
  }

  db.exec('BEGIN IMMEDIATE');
  let result: T;
  try {
    result = fn(control);
    assertSyncResult(result);
  } catch (originalError) {
    if (db.isTransaction) {
      try { db.exec('ROLLBACK'); } catch { /* never mask originalError */ }
    }
    throw originalError;
  }
  if (rollbackRequested) {
    if (db.isTransaction) db.exec('ROLLBACK');
    return result;
  }
  try {
    if (db.isTransaction) db.exec('COMMIT');
  } catch (commitError) {
    if (db.isTransaction) {
      try { db.exec('ROLLBACK'); } catch { /* never mask commitError */ }
    }
    throw commitError;
  }
  return result;
}

/**
 * 执行单次非阻塞 `PRAGMA wal_checkpoint(PASSIVE)`（L049 / L202）：
 * - 处于活跃事务中时安全跳过，避免干扰写事务；
 * - 不阻塞并发读写连接，返回 SQLite 的 `(busy, log, checkpointed)` 计数。
 */
export function runPassiveCheckpoint(db: DatabaseSync): WalCheckpointResult {
  if (db.isTransaction) {
    return { ok: false, skipped: true, busy: 0, logFrames: 0, checkpointedFrames: 0 };
  }
  try {
    const row = db.prepare('PRAGMA wal_checkpoint(PASSIVE)').get() as Record<string, unknown> | undefined;
    const busy = Number(row?.busy ?? 0);
    const rawLog = Number(row?.log ?? 0);
    const rawCheckpointed = Number(row?.checkpointed ?? 0);
    const logFrames = Number.isFinite(rawLog) && rawLog >= 0 ? rawLog : 0;
    const checkpointedFrames = Number.isFinite(rawCheckpointed) && rawCheckpointed >= 0 ? rawCheckpointed : 0;
    return {
      ok: busy === 0,
      skipped: false,
      busy: Number.isFinite(busy) ? busy : 1,
      logFrames,
      checkpointedFrames,
    };
  } catch {
    return { ok: false, skipped: false, busy: 1, logFrames: 0, checkpointedFrames: 0 };
  }
}

export function openManagedSqlite(
  filePath: string,
  opts: ManagedSqliteOptions = {},
): ManagedSqlite {
  if (typeof filePath !== 'string' || !filePath.trim()) {
    throw new TypeError('SQLite 文件路径不能为空');
  }
  const busyTimeoutMs = assertNonNegativeInt(opts.busyTimeoutMs ?? DEFAULT_SQLITE_BUSY_TIMEOUT_MS, 'busyTimeoutMs');
  const journalSizeLimitBytes = assertNonNegativeInt(
    opts.journalSizeLimitBytes ?? DEFAULT_SQLITE_JOURNAL_SIZE_LIMIT,
    'journalSizeLimitBytes',
  );
  const synchronous = opts.synchronous ?? 'NORMAL';
  if (!VALID_SYNCHRONOUS.has(synchronous)) {
    throw new TypeError(`非法 SQLite synchronous 模式：${String(synchronous)}`);
  }
  const tempStore = opts.tempStore ?? 'FILE';
  if (!VALID_TEMP_STORE.has(tempStore)) {
    throw new TypeError(`非法 SQLite tempStore 模式：${String(tempStore)}`);
  }
  const foreignKeys = opts.foreignKeys ?? true;
  if (opts.cacheSize !== undefined && (!Number.isInteger(opts.cacheSize) || !Number.isSafeInteger(opts.cacheSize))) {
    throw new TypeError('SQLite cacheSize 须为整数');
  }
  if (opts.fileMode !== undefined && (!Number.isInteger(opts.fileMode) || opts.fileMode < 0 || opts.fileMode > 0o7777)) {
    throw new TypeError('SQLite fileMode 无效');
  }
  const checkpointOnClose = opts.checkpointOnClose ?? false;
  if (checkpointOnClose !== false && !VALID_CHECKPOINT.has(checkpointOnClose)) {
    throw new TypeError(`非法 SQLite checkpointOnClose 模式：${String(checkpointOnClose)}`);
  }

  if (opts.mkdirParent && filePath !== ':memory:') {
    mkdirSync(dirname(filePath), { recursive: true });
  }

  const db = new DatabaseSync(filePath);
  try {
    const pragmas: string[] = [
      `PRAGMA busy_timeout = ${busyTimeoutMs};`,
      'PRAGMA journal_mode = WAL;',
      `PRAGMA synchronous = ${synchronous};`,
      `PRAGMA journal_size_limit = ${journalSizeLimitBytes};`,
      `PRAGMA foreign_keys = ${foreignKeys ? 'ON' : 'OFF'};`,
      `PRAGMA temp_store = ${tempStore};`,
    ];
    if (opts.cacheSize !== undefined) {
      pragmas.push(`PRAGMA cache_size = ${opts.cacheSize};`);
    }
    db.exec(pragmas.join('\n'));
    if (filePath !== ':memory:') {
      const mode = String(readPragmaValue(db, 'PRAGMA journal_mode', 'journal_mode') ?? '').toLowerCase();
      if (mode !== 'wal') {
        throw new Error(`SQLite 未能进入 WAL 模式：${mode || '未知'}`);
      }
    }
    if (opts.initSql) {
      db.exec(opts.initSql);
    }
    if (opts.fileMode !== undefined) {
      applyFileModeBestEffort(filePath, opts.fileMode);
    }
  } catch (error) {
    try { db.close(); } catch { /* never mask open/init error */ }
    throw error;
  }

  let closed = false;

  return {
    db,
    path: filePath,
    get isClosed(): boolean {
      return closed;
    },
    ensureColumns(table: string, cols: readonly SqliteColumnSpec[]): string[] {
      if (closed) throw new Error('SQLite 连接已关闭');
      return ensureColumns(db, table, cols);
    },
    withImmediateTransaction<T>(fn: (tx: ImmediateTransactionControl) => T): T {
      if (closed) throw new Error('SQLite 连接已关闭');
      return withImmediateTransaction(db, fn);
    },
    checkpointPassive(): WalCheckpointResult {
      if (closed) {
        return { ok: false, skipped: true, busy: 0, logFrames: 0, checkpointedFrames: 0 };
      }
      return runPassiveCheckpoint(db);
    },
    pragmaSummary(): SqlitePragmaSummary {
      if (closed) throw new Error('SQLite 连接已关闭');
      return {
        journalMode: String(readPragmaValue(db, 'PRAGMA journal_mode', 'journal_mode') ?? '').toLowerCase(),
        synchronous: Number(readPragmaValue(db, 'PRAGMA synchronous', 'synchronous') ?? -1),
        busyTimeoutMs: Number(readPragmaValue(db, 'PRAGMA busy_timeout', 'timeout') ?? -1),
        journalSizeLimitBytes: Number(readPragmaValue(db, 'PRAGMA journal_size_limit', 'journal_size_limit') ?? -1),
        foreignKeys: Number(readPragmaValue(db, 'PRAGMA foreign_keys', 'foreign_keys') ?? 0) === 1,
        tempStore: Number(readPragmaValue(db, 'PRAGMA temp_store', 'temp_store') ?? -1),
        cacheSize: Number(readPragmaValue(db, 'PRAGMA cache_size', 'cache_size') ?? 0),
      };
    },
    close(): void {
      if (closed) return;
      closed = true;
      if (checkpointOnClose !== false && !db.isTransaction) {
        try { db.exec(`PRAGMA wal_checkpoint(${checkpointOnClose});`); } catch { /* best effort */ }
      }
      try { db.close(); } catch { /* idempotent best effort */ }
    },
  };
}
