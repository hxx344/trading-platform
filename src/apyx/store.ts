// Apyx 独立历史存储（apyx.sqlite，docs/apyx.md）：
// 1) oracle_rounds 持久保存 Chainlink Capped CR 历史轮次（INSERT OR IGNORE 不可变追加）；
// 2) apyx_samples 按 5 分钟桶落盘，保留 90 天，每小时清理并做 PASSIVE WAL checkpoint；
// 3) 遵循 L214：启动若库已存在则记录 bootMaxBucketAt，重启后绝不覆写旧桶且拒绝时钟倒退；
// 4) 无数据前延迟建库；SQLite 任意异常平滑降级至内存环形缓存并输出可读中文错误，不阻塞主监控。
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ContractError } from '../contracts.ts';
import {
  APYX_ALERT_HISTORY_MAX,
  DEFAULT_APYX_ALERT_CONFIG,
  parseApyxAlertConfig,
  parsePersistedApyxAlertConfig,
  type ApyxAlertConfig,
  type ApyxAlertConfigRecord,
  type ApyxAlertHistoryRow,
  type ApyxAlertPersistence,
  type ApyxAlertRuleState,
} from './alerts.ts';
import { APYX_REFERENCE } from './contracts.ts';
import {
  rangeDurationMs,
  type ApyxHistoryRange,
  type ApyxHistoryView,
  type ApyxOracleRoundPoint,
  type ApyxSamplePoint,
  type ApyxStorageStatus,
} from './model.ts';

export const APYX_DB_FILE = 'apyx.sqlite';
export const APYX_SAMPLE_STEP_MS = 5 * 60_000;
export const APYX_SAMPLE_RETENTION_DAYS = 90;
export const APYX_SAMPLE_RETENTION_MS = APYX_SAMPLE_RETENTION_DAYS * 86_400_000;
export const APYX_PRUNE_INTERVAL_MS = 60 * 60_000;
export const APYX_MAX_HISTORY_POINTS = 720;
export const APYX_MEM_SAMPLE_LIMIT = 2_016; // 7 天 × 288 桶/天
export const APYX_TRANSIENT_DEGRADE_THRESHOLD = 3;
export const APYX_RECOVERY_RETRY_MS = 30_000;
export const APYX_MAX_RECOVERY_RETRY_MS = 300_000;

export interface ApyxStorageErrorEvent {
  action: string;
  message: string;
  transient: boolean;
  degraded: boolean;
  consecutiveErrors: number;
}

/** 区分瞬时 SQLite 冲突/IO 错误与结构性/致命损坏错误，防止单次 SQLITE_BUSY 永久降级内存态。 */
export function isTransientSqliteError(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    const msg = String(error ?? '').toLowerCase();
    return /sqlite_busy|sqlite_locked|sqlite_protocol|sqlite_ioerr|database is locked|database table is locked|ebusy|eagain/.test(msg);
  }
  const rec = error as { code?: unknown; errcode?: unknown; errstr?: unknown; message?: unknown };
  const errcode = typeof rec.errcode === 'number' ? rec.errcode : null;
  // SQLite primary result codes: 5=SQLITE_BUSY, 6=SQLITE_LOCKED, 10=SQLITE_IOERR, 15=SQLITE_PROTOCOL
  if (errcode !== null) {
    const primary = errcode & 0xff;
    if (primary === 5 || primary === 6 || primary === 10 || primary === 15) return true;
    // 11=SQLITE_CORRUPT, 13=SQLITE_FULL, 14=SQLITE_CANTOPEN, 26=SQLITE_NOTADB, 8=SQLITE_READONLY
    if (primary === 8 || primary === 11 || primary === 13 || primary === 14 || primary === 26) return false;
  }
  const combined = `${String(rec.code ?? '')} ${String(rec.errstr ?? '')} ${String(rec.message ?? '')}`.toLowerCase();
  if (/no such table|sqlite_corrupt|malformed|not a database|sqlite_cantopen|sqlite_readonly|sqlite_full|enoent|enotdir|eacces|eperm|enospc/.test(combined)) {
    return false;
  }
  return /sqlite_busy|sqlite_locked|sqlite_protocol|sqlite_ioerr|database is locked|database table is locked|\bbusy\b|ebusy|eagain|emfile|enfile/.test(combined);
}

const SCHEMA_SQL = `
PRAGMA journal_mode=WAL;
PRAGMA journal_size_limit = 67108864;
PRAGMA synchronous=NORMAL;
PRAGMA busy_timeout=2000;
PRAGMA cache_size=-256;
PRAGMA temp_store=FILE;
CREATE TABLE IF NOT EXISTS oracle_rounds (
  round_id TEXT PRIMARY KEY,
  updated_at INTEGER NOT NULL,
  cr REAL NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_oracle_rounds_updated ON oracle_rounds(updated_at);
CREATE TABLE IF NOT EXISTS oracle_coverage (
  phase TEXT PRIMARY KEY, low TEXT NOT NULL, high TEXT NOT NULL
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS oracle_scan (
  phase TEXT PRIMARY KEY, low TEXT NOT NULL, high TEXT NOT NULL, next_work TEXT NOT NULL
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS oracle_retry (
  phase TEXT NOT NULL, round TEXT NOT NULL, UNIQUE(phase, round)
);
CREATE INDEX IF NOT EXISTS idx_oracle_retry_phase ON oracle_retry(phase);
CREATE TABLE IF NOT EXISTS apyx_samples (
  bucket_at INTEGER PRIMARY KEY,
  capped_cr REAL,
  apx_usd REAL,
  apy_in_apx REAL,
  apy_vault_rate REAL,
  apy_implied_usd REAL,
  strc_usd REAL,
  apx_to_cr REAL,
  apy_to_vault REAL,
  apy_to_nav REAL,
  curve_usdc_bal REAL,
  morpho_usdc_util REAL,
  morpho_usdc_borrow_apy REAL,
  morpho_apx_util REAL,
  morpho_apx_borrow_apy REAL
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS apyx_alert_config (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  revision INTEGER NOT NULL,
  json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS apyx_alert_state (
  rule_key TEXT PRIMARY KEY,
  armed INTEGER NOT NULL,
  last_triggered_at INTEGER,
  last_value REAL,
  meta TEXT,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS apyx_alert_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  kind TEXT NOT NULL,
  severity TEXT NOT NULL,
  message TEXT NOT NULL,
  value REAL,
  threshold REAL,
  delivered TEXT NOT NULL
);
`;

export interface ApyxStoreOptions {
  dir?: string;
  now?: () => number;
  log?: (line: string) => void;
  /** SQLite busy_timeout（毫秒，默认 2000）。 */
  busyTimeoutMs?: number;
  /** 连续多少次瞬时 SQLite 错误才进入临时降级（默认 3，避免单次锁冲突永久放弃磁盘库）。 */
  transientDegradeThreshold?: number;
  /** 降级后首次尝试重连 SQLite 的退避时长（毫秒，默认 30,000，指数退避上限 300,000）。 */
  recoveryRetryMs?: number;
  /** SQLite 发生瞬时错误或降级时的运维通知回调。 */
  onStorageError?: (event: ApyxStorageErrorEvent) => void;
  /** SQLite 从瞬时错误或降级态自动恢复时的回调。 */
  onStorageRecover?: (message: string) => void;
}

export interface ApyxStore extends ApyxAlertPersistence {
  recordSample(sample: Omit<ApyxSamplePoint, 'at'>, at: number): boolean;
  upsertOracleRounds(rounds: readonly ApyxOracleRoundPoint[]): number;
  hasOracleRound(roundId: string): boolean;
  /** 快速判定闭区间 [minId, maxId] 内的所有连续整数轮次是否均已入库；若返回 null 则回退逐笔核对。 */
  hasAllContiguousOracleRounds?(minId: bigint, maxId: bigint): boolean | null;
  /** 批量查询一组 roundId 中已入库的集合；若返回 null 则回退逐笔 hasOracleRound。 */
  findExistingOracleRounds?(roundIds: readonly string[]): ReadonlySet<string> | null;
  oracleScan(phase: string): OracleScan | null;
  tryOracleScan?(phase: string): OracleScanReadResult;
  oracleRetries(phase: string, target: bigint, limit: number): bigint[] | null;
  checkpointOracleScan(phase: string, scan: OracleScan, attempted: readonly bigint[], missing: readonly bigint[]): boolean;
  status(backfillState?: ApyxStorageStatus['backfillState']): ApyxStorageStatus;
  history(range: ApyxHistoryRange, now: number, backfillState?: ApyxStorageStatus['backfillState']): ApyxHistoryView;
  /** 读取历史样本库（apyx_samples）中观测到的最大 apyVaultRate，可选按 sinceAt 过滤重置后的样本。 */
  maxObservedVaultRate?(sinceAt?: number | null): number | null;
  close(): void;
}

export interface OracleScan { low: bigint; high: bigint; next: 'newer' | 'retry' | 'older' }
export type OracleScanReadResult = { ok: true; scan: OracleScan | null } | { ok: false };
// phase 内的 uint64 编号可能超出 SQLite 有符号整数；等长十进制文本可按当前 head 过滤。
const roundKey = (n: bigint) => n.toString().padStart(20, '0');

export function apyxBucketFloor(at: number): number {
  return Math.floor(at / APYX_SAMPLE_STEP_MS) * APYX_SAMPLE_STEP_MS;
}

function optNum(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * 保峰保谷抽样：在把点数压到 maxPoints 以内时保留首尾及每桶极小/极大值，避免短时脱锚砸盘插针被平滑抹平。
 */
export function downsampleMinMax<T>(
  points: readonly T[],
  maxPoints: number,
  metric: (point: T) => number | null,
): T[] {
  if (points.length <= maxPoints || maxPoints < 4) return [...points];
  const interior = points.slice(1, -1);
  const bucketCount = Math.max(1, Math.floor((maxPoints - 2) / 2));
  const step = interior.length / bucketCount;
  const kept: T[] = [points[0]!];
  for (let b = 0; b < bucketCount; b++) {
    const start = Math.floor(b * step);
    const end = Math.min(interior.length, Math.floor((b + 1) * step));
    if (start >= end) continue;
    let minIdx = start;
    let maxIdx = start;
    let minVal = Infinity;
    let maxVal = -Infinity;
    let foundNumeric = false;
    for (let i = start; i < end; i++) {
      const v = metric(interior[i]!);
      if (v === null || !Number.isFinite(v)) continue;
      if (!foundNumeric || v < minVal) { minVal = v; minIdx = i; }
      if (!foundNumeric || v > maxVal) { maxVal = v; maxIdx = i; }
      foundNumeric = true;
    }
    if (!foundNumeric) {
      kept.push(interior[start]!);
    } else if (minIdx === maxIdx) {
      kept.push(interior[minIdx]!);
    } else if (minIdx < maxIdx) {
      kept.push(interior[minIdx]!, interior[maxIdx]!);
    } else {
      kept.push(interior[maxIdx]!, interior[minIdx]!);
    }
  }
  kept.push(points[points.length - 1]!);
  return kept;
}

interface SqlSampleRow {
  bucket_at: number;
  capped_cr: number | null;
  apx_usd: number | null;
  apy_in_apx: number | null;
  apy_vault_rate: number | null;
  apy_implied_usd: number | null;
  strc_usd: number | null;
  apx_to_cr: number | null;
  apy_to_vault: number | null;
  apy_to_nav: number | null;
  curve_usdc_bal: number | null;
  morpho_usdc_util: number | null;
  morpho_usdc_borrow_apy: number | null;
  morpho_apx_util: number | null;
  morpho_apx_borrow_apy: number | null;
}

function rowToSample(row: SqlSampleRow): ApyxSamplePoint {
  return {
    at: Number(row.bucket_at),
    cappedCr: optNum(row.capped_cr),
    apxUsd: optNum(row.apx_usd),
    apyInApx: optNum(row.apy_in_apx),
    apyVaultRate: optNum(row.apy_vault_rate),
    apyImpliedUsd: optNum(row.apy_implied_usd),
    strcUsd: optNum(row.strc_usd),
    apxToCr: optNum(row.apx_to_cr),
    apyToVault: optNum(row.apy_to_vault),
    apyToNav: optNum(row.apy_to_nav),
    curveUsdcBal: optNum(row.curve_usdc_bal),
    morphoUsdcUtil: optNum(row.morpho_usdc_util),
    morphoUsdcBorrowApy: optNum(row.morpho_usdc_borrow_apy),
    morphoApxUtil: optNum(row.morpho_apx_util),
    morphoApxBorrowApy: optNum(row.morpho_apx_borrow_apy),
  };
}

export function createApyxStore(options: ApyxStoreOptions = {}): ApyxStore {
  const filePath = options.dir ? join(options.dir, APYX_DB_FILE) : null;
  const clock = options.now ?? Date.now;
  const log = options.log ?? (line => process.stderr.write(`${line}\n`));
  const busyTimeoutMs = typeof options.busyTimeoutMs === 'number' && Number.isFinite(options.busyTimeoutMs) && options.busyTimeoutMs >= 0
    ? Math.round(options.busyTimeoutMs)
    : 2_000;
  const transientDegradeThreshold = typeof options.transientDegradeThreshold === 'number' && Number.isSafeInteger(options.transientDegradeThreshold) && options.transientDegradeThreshold >= 1
    ? options.transientDegradeThreshold
    : APYX_TRANSIENT_DEGRADE_THRESHOLD;
  const recoveryRetryMs = typeof options.recoveryRetryMs === 'number' && Number.isFinite(options.recoveryRetryMs) && options.recoveryRetryMs >= 0
    ? Math.round(options.recoveryRetryMs)
    : APYX_RECOVERY_RETRY_MS;
  const onStorageError = options.onStorageError;
  const onStorageRecover = options.onStorageRecover;

  let db: DatabaseSync | null = null;
  type SqlStmt = ReturnType<DatabaseSync['prepare']>;
  interface ApyxStmts {
    pruneSamples: SqlStmt;
    oracleStats: SqlStmt;
    sampleStats: SqlStmt;
    maxVaultRate: SqlStmt;
    maxVaultRateSince: SqlStmt;
    upsertSample: SqlStmt;
    insertRound: SqlStmt;
    hasRound: SqlStmt;
    countContiguousRounds: SqlStmt;
    hasRounds64: SqlStmt;
    readCoverage: SqlStmt;
    readScan: SqlStmt;
    saveScan: SqlStmt;
    nextRetries: SqlStmt;
    removeRetry: SqlStmt;
    addRetry: SqlStmt;
    samplesRange: SqlStmt;
    samplesAll: SqlStmt;
    roundsRange: SqlStmt;
    roundsAll: SqlStmt;
    prevRound: SqlStmt;
    getAlertConfig: SqlStmt;
    insertAlertConfig: SqlStmt;
    updateAlertConfig: SqlStmt;
    listAlertStates: SqlStmt;
    upsertAlertState: SqlStmt;
    insertAlertHistory: SqlStmt;
    trimAlertHistory: SqlStmt;
    listAlertHistory: SqlStmt;
  }
  let stmts: ApyxStmts | null = null;
  type CachedStatus = Omit<ApyxStorageStatus, 'backfillState'>;
  interface CachedHistoryEntry {
    from: number;
    to: number;
    maxStoredAt: number;
    firstSampleAt: number | null;
    firstRoundAt: number | null;
    usedPrevRound: boolean;
    view: Omit<ApyxHistoryView, 'storage'>;
  }
  let statusCache: CachedStatus | null = null;
  const historyCache = new Map<ApyxHistoryRange, CachedHistoryEntry>();
  // oracle_rounds 为不可变追加表（无 DELETE），记录已证实入库的闭区间 [lo, hi] 以在 O(log K) 内完成连续历史核对
  let verifiedRoundIntervals: { lo: bigint; hi: bigint }[] = [];

  function recordVerifiedRoundInterval(lo: bigint, hi: bigint): void {
    if (lo <= 0n || hi < lo) return;
    const next: { lo: bigint; hi: bigint }[] = [];
    let curLo = lo;
    let curHi = hi;
    let inserted = false;
    for (const seg of verifiedRoundIntervals) {
      if (seg.hi + 1n < curLo) {
        next.push(seg);
      } else if (curHi + 1n < seg.lo) {
        if (!inserted) {
          next.push({ lo: curLo, hi: curHi });
          inserted = true;
        }
        next.push(seg);
      } else {
        if (seg.lo < curLo) curLo = seg.lo;
        if (seg.hi > curHi) curHi = seg.hi;
      }
    }
    if (!inserted) next.push({ lo: curLo, hi: curHi });
    verifiedRoundIntervals = next;
  }

  function isIntervalVerifiedInMemory(lo: bigint, hi: bigint): boolean {
    let left = 0;
    let right = verifiedRoundIntervals.length - 1;
    while (left <= right) {
      const mid = (left + right) >>> 1;
      const seg = verifiedRoundIntervals[mid]!;
      if (seg.hi < lo) left = mid + 1;
      else if (seg.lo > hi) right = mid - 1;
      else return seg.lo <= lo && seg.hi >= hi;
    }
    return false;
  }
  let degraded = false;
  let dbError: string | null = null;
  let closed = false;
  let consecutiveTransientErrors = 0;
  let recoveryAttempts = 0;
  let nextRecoveryAt = 0;
  let lastErrorNotifyAt = 0;

  let bootMaxBucketAt: number | null = null;
  let lastWrittenBucketAt: number | null = null;
  let lastPruneAt = 0;

  // 内存态（无目录测试模式，或 SQLite 故障降级时承接读写）
  const memSamples = new Map<number, ApyxSamplePoint>();
  const memRounds = new Map<string, ApyxOracleRoundPoint>();
  let memOldestOracleAt: number | null = null, memLatestOracleAt: number | null = null;
  const memScans = new Map<string, OracleScan>();
  const memRetries = new Map<string, Set<bigint>>();
  let memAlertConfig: ApyxAlertConfigRecord = {
    revision: 0,
    config: { ...DEFAULT_APYX_ALERT_CONFIG },
    updatedAt: null,
  };
  const memAlertStates = new Map<string, ApyxAlertRuleState>();
  let memAlertHistory: ApyxAlertHistoryRow[] = [];
  let memAlertHistorySeq = 0;

  function invalidateReadCache(): void {
    statusCache = null;
    historyCache.clear();
  }

  function recordDbSuccess(): void {
    if (consecutiveTransientErrors === 0 && (degraded || dbError === null)) return;
    consecutiveTransientErrors = 0;
    dbError = null;
    invalidateReadCache();
    const msg = 'Apyx 历史库 SQLite 瞬时错误已恢复，持续持久化正常';
    log(`apyx: ${msg}`);
    try { onStorageRecover?.(msg); } catch { /* ignore */ }
  }

  function handleDbError(action: string, error: unknown, opts?: { forceDegrade?: boolean }): void {
    const raw = error instanceof Error ? error.message : String(error);
    const transient = !opts?.forceDegrade && isTransientSqliteError(error) && db !== null;
    const t = clock();
    if (transient) {
      consecutiveTransientErrors += 1;
      if (consecutiveTransientErrors < transientDegradeThreshold) {
        const reason = `Apyx 历史库${action}遇到瞬时错误（第 ${consecutiveTransientErrors}/${transientDegradeThreshold} 次，保留 SQLite 连接稍后重试）：${raw.slice(0, 160)}`;
        dbError = reason;
        invalidateReadCache();
        log(`apyx: ${reason}`);
        try {
          onStorageError?.({
            action,
            message: reason,
            transient: true,
            degraded: false,
            consecutiveErrors: consecutiveTransientErrors,
          });
        } catch { /* ignore */ }
        return;
      }
    }

    const wasDegraded = degraded;
    const reason = `Apyx 历史库${action}失败，已降级为内存缓存：${raw.slice(0, 160)}`;
    if (!wasDegraded) log(`apyx: ${reason}`);
    degraded = true;
    dbError = reason;
    stmts = null;
    invalidateReadCache();
    if (db) {
      try { db.close(); } catch { /* ignore */ }
      db = null;
    }
    const backoff = Math.min(APYX_MAX_RECOVERY_RETRY_MS, recoveryRetryMs * (2 ** Math.min(recoveryAttempts, 4)));
    recoveryAttempts += 1;
    nextRecoveryAt = t + backoff;
    if (!wasDegraded || t - lastErrorNotifyAt >= 60_000) {
      lastErrorNotifyAt = t;
      try {
        onStorageError?.({
          action,
          message: reason,
          transient: isTransientSqliteError(error),
          degraded: true,
          consecutiveErrors: Math.max(1, consecutiveTransientErrors),
        });
      } catch { /* ignore */ }
    }
  }

  function openDb(): DatabaseSync | null {
    if (closed || !filePath) return null;
    if (db) return db;
    const wasDegraded = degraded;
    if (degraded && clock() < nextRecoveryAt) return null;
    let conn: DatabaseSync | null = null;
    try {
      conn = new DatabaseSync(filePath);
      conn.exec(SCHEMA_SQL);
      if (busyTimeoutMs !== 2_000) {
        conn.exec(`PRAGMA busy_timeout=${busyTimeoutMs};`);
      }
      const maxRow = conn.prepare('SELECT MAX(bucket_at) AS max_bucket FROM apyx_samples').get() as { max_bucket?: number | null } | undefined;
      if (typeof maxRow?.max_bucket === 'number' && Number.isFinite(maxRow.max_bucket)) {
        bootMaxBucketAt = bootMaxBucketAt === null ? maxRow.max_bucket : Math.max(bootMaxBucketAt, maxRow.max_bucket);
      }
      stmts = {
        pruneSamples: conn.prepare('DELETE FROM apyx_samples WHERE bucket_at < ?'),
        oracleStats: conn.prepare(`SELECT (SELECT COUNT(*) FROM oracle_rounds) AS cnt,
          (SELECT MIN(updated_at) FROM oracle_rounds) AS min_at, (SELECT MAX(updated_at) FROM oracle_rounds) AS max_at`),
        sampleStats: conn.prepare('SELECT COUNT(*) AS cnt, MIN(bucket_at) AS min_at, MAX(bucket_at) AS max_at FROM apyx_samples'),
        maxVaultRate: conn.prepare('SELECT MAX(apy_vault_rate) AS peak FROM apyx_samples WHERE apy_vault_rate IS NOT NULL AND apy_vault_rate > 0'),
        maxVaultRateSince: conn.prepare('SELECT MAX(apy_vault_rate) AS peak FROM apyx_samples WHERE bucket_at >= ? AND apy_vault_rate IS NOT NULL AND apy_vault_rate > 0'),
        upsertSample: conn.prepare(`
          INSERT OR REPLACE INTO apyx_samples (
            bucket_at, capped_cr, apx_usd, apy_in_apx, apy_vault_rate, apy_implied_usd, strc_usd,
            apx_to_cr, apy_to_vault, apy_to_nav, curve_usdc_bal,
            morpho_usdc_util, morpho_usdc_borrow_apy, morpho_apx_util, morpho_apx_borrow_apy
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `),
        insertRound: conn.prepare('INSERT OR IGNORE INTO oracle_rounds (round_id, updated_at, cr) VALUES (?, ?, ?)'),
        hasRound: conn.prepare('SELECT 1 FROM oracle_rounds WHERE round_id=?'),
        countContiguousRounds: conn.prepare(
          "SELECT COUNT(*) AS cnt FROM oracle_rounds WHERE round_id >= ? AND round_id <= ? AND length(round_id) = ? AND round_id NOT GLOB '*[^0-9]*'",
        ),
        hasRounds64: conn.prepare(
          `SELECT round_id FROM oracle_rounds WHERE round_id IN (${Array.from({ length: 64 }, () => '?').join(',')})`,
        ),
        readCoverage: conn.prepare('SELECT low, high FROM oracle_coverage WHERE phase=?'),
        readScan: conn.prepare('SELECT low, high, next_work FROM oracle_scan WHERE phase=?'),
        saveScan: conn.prepare('INSERT OR REPLACE INTO oracle_scan(phase,low,high,next_work) VALUES(?,?,?,?)'),
        nextRetries: conn.prepare('SELECT round FROM oracle_retry WHERE phase=? AND round<=? ORDER BY rowid LIMIT ?'),
        removeRetry: conn.prepare('DELETE FROM oracle_retry WHERE phase=? AND round=?'),
        addRetry: conn.prepare('INSERT OR REPLACE INTO oracle_retry(phase,round) VALUES(?,?)'),
        samplesRange: conn.prepare('SELECT * FROM apyx_samples WHERE bucket_at >= ? AND bucket_at <= ? ORDER BY bucket_at ASC'),
        samplesAll: conn.prepare('SELECT * FROM apyx_samples ORDER BY bucket_at ASC'),
        roundsRange: conn.prepare('SELECT round_id, updated_at, cr FROM oracle_rounds WHERE updated_at >= ? AND updated_at <= ? ORDER BY updated_at ASC'),
        roundsAll: conn.prepare('SELECT round_id, updated_at, cr FROM oracle_rounds ORDER BY updated_at ASC'),
        prevRound: conn.prepare('SELECT round_id, updated_at, cr FROM oracle_rounds WHERE updated_at < ? ORDER BY updated_at DESC LIMIT 1'),
        getAlertConfig: conn.prepare('SELECT revision, json, updated_at AS updatedAt FROM apyx_alert_config WHERE id = 1'),
        insertAlertConfig: conn.prepare('INSERT INTO apyx_alert_config (id, revision, json, updated_at) VALUES (1, ?, ?, ?)'),
        updateAlertConfig: conn.prepare('UPDATE apyx_alert_config SET revision = ?, json = ?, updated_at = ? WHERE id = 1 AND revision = ?'),
        listAlertStates: conn.prepare('SELECT rule_key AS ruleKey, armed, last_triggered_at AS lastTriggeredAt, last_value AS lastValue, meta, updated_at AS updatedAt FROM apyx_alert_state'),
        upsertAlertState: conn.prepare(`
          INSERT INTO apyx_alert_state (rule_key, armed, last_triggered_at, last_value, meta, updated_at)
          VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(rule_key) DO UPDATE SET
            armed = excluded.armed,
            last_triggered_at = excluded.last_triggered_at,
            last_value = excluded.last_value,
            meta = excluded.meta,
            updated_at = excluded.updated_at
        `),
        insertAlertHistory: conn.prepare(`
          INSERT INTO apyx_alert_history (at, kind, severity, message, value, threshold, delivered)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `),
        trimAlertHistory: conn.prepare(`
          DELETE FROM apyx_alert_history WHERE id NOT IN (SELECT id FROM apyx_alert_history ORDER BY id DESC LIMIT ?)
        `),
        listAlertHistory: conn.prepare(`
          SELECT id, at, kind, severity, message, value, threshold, delivered
          FROM apyx_alert_history ORDER BY id DESC LIMIT ?
        `),
      };
      db = conn;
      degraded = false;
      dbError = null;
      consecutiveTransientErrors = 0;
      recoveryAttempts = 0;
      nextRecoveryAt = 0;
      invalidateReadCache();
      if (wasDegraded) {
        const msg = 'Apyx 历史库已从降级状态自动恢复 SQLite 持久化';
        log(`apyx: ${msg}`);
        try { onStorageRecover?.(msg); } catch { /* ignore */ }
      }
      return db;
    } catch (error) {
      stmts = null;
      verifiedRoundIntervals = [];
      invalidateReadCache();
      if (conn) {
        try { conn.close(); } catch { /* ignore */ }
      }
      handleDbError('打开', error, { forceDegrade: true });
      return null;
    }
  }

  /** 读取时若当前处于临时降级且已过重试窗口，自动尝试恢复 SQLite 连接；正常未建库时保持延迟建库。 */
  function activeDbForRead(): DatabaseSync | null {
    if (closed) return null;
    if (degraded && filePath && clock() >= nextRecoveryAt) {
      return openDb();
    }
    return !degraded && db ? db : null;
  }

  // 仅恢复采样桶边界（L214）。历史轮次按主键分段核对。
  if (filePath && existsSync(filePath)) {
    openDb();
  }

  function putMemSample(point: ApyxSamplePoint): void {
    memSamples.set(point.at, point);
    if (memSamples.size > APYX_MEM_SAMPLE_LIMIT) {
      const keys = [...memSamples.keys()].sort((a, b) => a - b);
      const excess = keys.length - APYX_MEM_SAMPLE_LIMIT;
      for (let i = 0; i < excess; i++) memSamples.delete(keys[i]!);
    }
  }

  function maybePrune(conn: DatabaseSync, at: number, prepared: ApyxStmts): void {
    if (at - lastPruneAt < APYX_PRUNE_INTERVAL_MS) return;
    lastPruneAt = at;
    const cutoff = at - APYX_SAMPLE_RETENTION_MS;
    const info = prepared.pruneSamples.run(cutoff);
    if (Number(info.changes) > 0) invalidateReadCache();
    conn.exec('PRAGMA wal_checkpoint(PASSIVE)');
  }

  function readStatus(backfillState: ApyxStorageStatus['backfillState'] = 'idle'): ApyxStorageStatus {
    if (degraded && filePath && clock() >= nextRecoveryAt) {
      openDb();
    }
    if (degraded && backfillState === 'done') backfillState = 'partial';
    if (statusCache) return { ...statusCache, backfillState };
    const conn = activeDbForRead();
    const prepared = conn ? stmts : null;
    if (conn && prepared) {
      try {
        const o = prepared.oracleStats.get() as {
          cnt?: number; min_at?: number | null; max_at?: number | null;
        };
        const s = prepared.sampleStats.get() as {
          cnt?: number; min_at?: number | null; max_at?: number | null;
        };
        recordDbSuccess();
        statusCache = {
          persisted: true,
          degraded: false,
          error: null,
          oracleRounds: Number(o?.cnt ?? 0),
          sampleCount: Number(s?.cnt ?? 0),
          oldestOracleAt: optNum(o?.min_at),
          latestOracleAt: optNum(o?.max_at),
          oldestSampleAt: optNum(s?.min_at),
          latestSampleAt: optNum(s?.max_at),
        };
        return { ...statusCache, backfillState };
      } catch (error) {
        handleDbError('读取状态', error);
      }
    }
    const sampleKeys = [...memSamples.keys()].sort((a, b) => a - b);
    const fallbackStatus: Omit<ApyxStorageStatus, 'backfillState'> = {
      persisted: Boolean(filePath && !degraded && db),
      degraded,
      error: dbError,
      oracleRounds: memRounds.size,
      sampleCount: memSamples.size,
      oldestOracleAt: memOldestOracleAt,
      latestOracleAt: memLatestOracleAt,
      oldestSampleAt: sampleKeys.length > 0 ? sampleKeys[0]! : null,
      latestSampleAt: sampleKeys.length > 0 ? sampleKeys[sampleKeys.length - 1]! : null,
    };
    // P2-5：仅无文件纯内存模式或已正式降级态才缓存内存统计；有磁盘库但发生瞬时读错时绝不把空内存统计写进 statusCache
    if (!filePath || degraded) {
      statusCache = fallbackStatus;
    }
    return { ...fallbackStatus, backfillState: degraded && backfillState === 'done' ? 'partial' : backfillState };
  }

  function readOracleScanInternal(phase: string): OracleScanReadResult {
    if (closed) return { ok: false };
    const conn = activeDbForRead();
    if (conn && stmts) {
      try {
        // 旧版两端间每个编号都已证实，可直接作为没有空洞的扫描起点。
        const row = stmts.readScan.get(phase) ?? stmts.readCoverage.get(phase);
        recordDbSuccess();
        const scan = row
          ? { low: BigInt(String(row.low)), high: BigInt(String(row.high)), next: (row.next_work ?? 'newer') as OracleScan['next'] }
          : null;
        return { ok: true, scan };
      } catch (error) {
        handleDbError('读取回填进度', error);
        return { ok: false };
      }
    }
    if (degraded) return { ok: false };
    if (filePath !== null) {
      // 延迟建库且尚未写入磁盘文件：磁盘确实无回填游标，不回落内存 memScans
      return { ok: true, scan: null };
    }
    return { ok: true, scan: memScans.get(phase) ?? null };
  }

  const defaultHasOracleRound = (roundId: string): boolean => {
    const conn = activeDbForRead();
    if (conn && stmts) {
      try {
        const hit = Boolean(stmts.hasRound.get(roundId));
        recordDbSuccess();
        return hit;
      } catch (error) { handleDbError('核对预言机轮次', error); }
    }
    return memRounds.has(roundId);
  };

  const storeApi: ApyxStore = {
    recordSample(sample: Omit<ApyxSamplePoint, 'at'>, at: number): boolean {
      if (closed || !Number.isFinite(at) || at <= 0) return false;
      const bucketAt = apyxBucketFloor(at);
      // L214：不覆写启动前已落盘的旧桶，且拒绝本进程内时钟倒退
      if (bootMaxBucketAt !== null && bucketAt <= bootMaxBucketAt) return false;
      if (lastWrittenBucketAt !== null && bucketAt < lastWrittenBucketAt) return false;

      const point: ApyxSamplePoint = { at: bucketAt, ...sample };
      const conn = openDb();
      const prepared = conn ? stmts : null;
      if (conn && prepared) {
        try {
          prepared.upsertSample.run(
            point.at, point.cappedCr, point.apxUsd, point.apyInApx, point.apyVaultRate, point.apyImpliedUsd, point.strcUsd,
            point.apxToCr, point.apyToVault, point.apyToNav, point.curveUsdcBal,
            point.morphoUsdcUtil, point.morphoUsdcBorrowApy, point.morphoApxUtil, point.morphoApxBorrowApy,
          );
          maybePrune(conn, at, prepared);
          recordDbSuccess();
          lastWrittenBucketAt = bucketAt;
          invalidateReadCache();
          return true;
        } catch (error) {
          handleDbError('写入采样', error);
        }
      }
      putMemSample(point);
      lastWrittenBucketAt = bucketAt;
      invalidateReadCache();
      return true;
    },

    upsertOracleRounds(rounds: readonly ApyxOracleRoundPoint[]): number {
      if (closed || rounds.length === 0) return 0;
      const valid = rounds.filter(r =>
        typeof r.roundId === 'string' && r.roundId.length > 0
        && Number.isFinite(r.at) && r.at > 0
        && Number.isFinite(r.cr) && r.cr > 0,
      );
      if (valid.length === 0) return 0;
      const conn = openDb();
      const prepared = conn ? stmts : null;
      if (conn && prepared) {
        let inserted = 0;
        try {
          conn.exec('BEGIN');
          try {
            for (const r of valid) {
              const info = prepared.insertRound.run(r.roundId, Math.round(r.at), r.cr);
              if (Number(info.changes) > 0) inserted++;
            }
            conn.exec('COMMIT');
          } catch (inner) {
            try { conn.exec('ROLLBACK'); } catch { /* ignore */ }
            throw inner;
          }
          recordDbSuccess();
          for (const r of valid) {
            if (/^[1-9]\d*$/.test(r.roundId)) {
              const idBig = BigInt(r.roundId);
              recordVerifiedRoundInterval(idBig, idBig);
            }
          }
          if (inserted > 0) invalidateReadCache();
          return inserted;
        } catch (error) {
          handleDbError('写入预言机轮次', error);
        }
      }
      let added = 0;
      for (const r of valid) {
        if (!memRounds.has(r.roundId)) {
          const at = Math.round(r.at);
          memRounds.set(r.roundId, { roundId: r.roundId, at, cr: r.cr });
          memOldestOracleAt = Math.min(memOldestOracleAt ?? at, at);
          memLatestOracleAt = Math.max(memLatestOracleAt ?? at, at);
          added++;
        }
      }
      if (added > 0) invalidateReadCache();
      return added;
    },

    hasOracleRound: defaultHasOracleRound,

    hasAllContiguousOracleRounds(minId: bigint, maxId: bigint): boolean | null {
      // 若外部（如性能测量脚本）改写了 store.hasOracleRound 钩子，回退逐笔调用以触发其计数回调
      if (storeApi.hasOracleRound !== defaultHasOracleRound) return null;
      if (minId <= 0n || maxId < minId) return false;
      if (!degraded && isIntervalVerifiedInMemory(minId, maxId)) {
        return true;
      }
      const totalExpected = maxId - minId + 1n;
      const conn = activeDbForRead();
      if (conn && stmts) {
        try {
          // 按十进制位数分段（同 phase >= 1 的 Chainlink 轮次恒为 20 位，仅需 1 次 B-tree 主键范围统计）
          let cursor = minId;
          while (cursor <= maxId) {
            const curStr = String(cursor);
            const len = curStr.length;
            const maxSameDigits = 10n ** BigInt(len) - 1n;
            const segEnd = maxId <= maxSameDigits ? maxId : maxSameDigits;
            const segEndStr = segEnd === cursor ? curStr : String(segEnd);
            const expected = Number(segEnd - cursor + 1n);
            const row = stmts.countContiguousRounds.get(curStr, segEndStr, len) as { cnt?: number } | undefined;
            if (Number(row?.cnt ?? 0) !== expected) {
              recordDbSuccess();
              return false;
            }
            recordVerifiedRoundInterval(cursor, segEnd);
            cursor = segEnd + 1n;
          }
          recordDbSuccess();
          return true;
        } catch (error) {
          verifiedRoundIntervals = [];
          handleDbError('批量核对连续预言机轮次', error);
          return null;
        }
      }
      if (degraded || filePath !== null) return null;
      if (BigInt(memRounds.size) < totalExpected) return false;
      for (let id = minId; id <= maxId; id++) {
        if (!memRounds.has(String(id))) return false;
      }
      recordVerifiedRoundInterval(minId, maxId);
      return true;
    },

    findExistingOracleRounds(roundIds: readonly string[]): ReadonlySet<string> | null {
      if (storeApi.hasOracleRound !== defaultHasOracleRound) return null;
      const found = new Set<string>();
      if (roundIds.length === 0) return found;
      const conn = activeDbForRead();
      if (conn && stmts) {
        try {
          const params = new Array<string>(64);
          for (let offset = 0; offset < roundIds.length; offset += 64) {
            const chunkLen = Math.min(64, roundIds.length - offset);
            const pad = roundIds[offset]!;
            for (let j = 0; j < 64; j++) {
              params[j] = j < chunkLen ? roundIds[offset + j]! : pad;
            }
            const rows = stmts.hasRounds64.all(...params) as { round_id?: unknown }[];
            for (const row of rows) {
              if (typeof row.round_id === 'string') found.add(row.round_id);
            }
          }
          recordDbSuccess();
          return found;
        } catch (error) {
          handleDbError('批量核对预言机轮次', error);
          return null;
        }
      }
      for (const id of roundIds) {
        if (memRounds.has(id)) found.add(id);
      }
      return found;
    },

    oracleScan(phase) {
      const res = readOracleScanInternal(phase);
      if (!res.ok) {
        throw new Error(dbError ?? 'Apyx 历史库读取回填进度失败');
      }
      return res.scan;
    },

    tryOracleScan(phase) {
      return readOracleScanInternal(phase);
    },

    oracleRetries(phase, target, limit) {
      if (closed) return null;
      const conn = activeDbForRead();
      if (conn && stmts) {
        try {
          const out = stmts.nextRetries.all(phase, roundKey(target), limit).map(row => BigInt(String(row.round)));
          recordDbSuccess();
          return out;
        } catch (error) {
          handleDbError('读取待补轮次', error);
          return null;
        }
      }
      if (degraded) return null;
      if (filePath !== null) return [];
      const rows: bigint[] = [];
      for (const n of memRetries.get(phase) ?? []) {
        if (rows.length >= limit) break;
        if (n <= target) rows.push(n);
      }
      return rows;
    },

    checkpointOracleScan(phase, scan, attempted, missing) {
      if (closed) return false;
      if (filePath) {
        const conn = openDb();
        if (!conn || !stmts) return false;
        try {
          if (attempted.length === 0 && missing.length === 0) {
            stmts.saveScan.run(phase, String(scan.low), String(scan.high), scan.next);
          } else {
            conn.exec('BEGIN');
            for (const n of attempted) stmts.removeRetry.run(phase, roundKey(n));
            for (const n of missing) stmts.addRetry.run(phase, roundKey(n));
            stmts.saveScan.run(phase, String(scan.low), String(scan.high), scan.next);
            conn.exec('COMMIT');
          }
          recordDbSuccess();
        } catch (error) {
          if (conn.isTransaction) {
            try { conn.exec('ROLLBACK'); } catch { /* 连接可能已失效 */ }
          }
          handleDbError('保存回填进度', error); return false;
        }
      } else {
        if (degraded) return false;
        const retry = memRetries.get(phase) ?? new Set<bigint>();
        for (const n of attempted) retry.delete(n);
        for (const n of missing) retry.add(n);
        memRetries.set(phase, retry);
        memScans.set(phase, scan);
      }
      return true;
    },

    status(backfillState: ApyxStorageStatus['backfillState'] = 'idle'): ApyxStorageStatus {
      return readStatus(backfillState);
    },

    history(range: ApyxHistoryRange, now: number, backfillState: ApyxStorageStatus['backfillState'] = 'idle'): ApyxHistoryView {
      const storage = readStatus(backfillState);
      const duration = rangeDurationMs(range);
      const to = now;
      const earliest = [storage.oldestOracleAt, storage.oldestSampleAt].filter((v): v is number => v !== null);
      const from = duration !== null
        ? Math.max(0, to - duration)
        : (earliest.length > 0 ? Math.min(...earliest) : Math.max(0, to - APYX_SAMPLE_RETENTION_MS));
      const cached = historyCache.get(range);
      if (cached) {
        const exactMatch = cached.to === to;
        const forwardSafe = !exactMatch
          && to > cached.to
          && cached.to >= cached.maxStoredAt
          && (
            duration === null
            || (
              (cached.firstSampleAt === null || from <= cached.firstSampleAt)
              && (cached.usedPrevRound || cached.firstRoundAt === null || from <= cached.firstRoundAt)
            )
          );
        if (exactMatch || forwardSafe) {
          return {
            range: cached.view.range,
            from: exactMatch ? cached.view.from : from,
            to,
            generatedAt: now,
            storage,
            reference: cached.view.reference,
            samples: cached.view.samples,
            oracleRounds: cached.view.oracleRounds,
          };
        }
      }

      let rawSamples: ApyxSamplePoint[] = [];
      let rawRounds: ApyxOracleRoundPoint[] = [];
      let usedPrevRound = false;
      let readFromDb = false;

      const conn = activeDbForRead();
      const prepared = conn ? stmts : null;
      if (conn && prepared) {
        try {
          const sampleRows = (duration !== null
            ? prepared.samplesRange.all(from, to)
            : prepared.samplesAll.all()) as unknown as SqlSampleRow[];
          rawSamples = sampleRows.map(rowToSample);

          const roundRows = (duration !== null
            ? prepared.roundsRange.all(from, to)
            : prepared.roundsAll.all()) as unknown as {
              round_id: string; updated_at: number; cr: number;
            }[];
          rawRounds = roundRows.map(r => ({ roundId: r.round_id, at: Number(r.updated_at), cr: Number(r.cr) }));

          // 周末或休市 24h 窗口内若尚无新轮次，补一条窗口前最近轮次供参考对照
          if (duration !== null && rawRounds.length === 0) {
            const prev = prepared.prevRound.get(from) as {
              round_id: string; updated_at: number; cr: number;
            } | undefined;
            if (prev) {
              rawRounds = [{ roundId: prev.round_id, at: Number(prev.updated_at), cr: Number(prev.cr) }];
              usedPrevRound = true;
            }
          }
          recordDbSuccess();
          readFromDb = true;
        } catch (error) {
          handleDbError('查询历史', error);
        }
      }

      if (!readFromDb) {
        usedPrevRound = false;
        rawSamples = [...memSamples.values()]
          .filter(p => duration === null || (p.at >= from && p.at <= to))
          .sort((a, b) => a.at - b.at);
        const allMemRounds = [...memRounds.values()].sort((a, b) => a.at - b.at);
        rawRounds = duration === null
          ? allMemRounds
          : allMemRounds.filter(r => r.at >= from && r.at <= to);
        if (duration !== null && rawRounds.length === 0) {
          const prev = allMemRounds.filter(r => r.at < from).pop();
          if (prev) {
            rawRounds = [prev];
            usedPrevRound = true;
          }
        }
      }

      const finalStorage = statusCache ? storage : readStatus(backfillState);
      let finalFrom = from;
      if (!readFromDb && duration === null) {
        const memEarliest = [finalStorage.oldestOracleAt, finalStorage.oldestSampleAt].filter((v): v is number => v !== null);
        finalFrom = memEarliest.length > 0 ? Math.min(...memEarliest) : Math.max(0, to - APYX_SAMPLE_RETENTION_MS);
      }
      const baseView: Omit<ApyxHistoryView, 'storage'> = {
        range,
        from: finalFrom,
        to,
        generatedAt: now,
        reference: APYX_REFERENCE,
        samples: downsampleMinMax(rawSamples, APYX_MAX_HISTORY_POINTS, p => p.apxToCr ?? p.apxUsd),
        oracleRounds: downsampleMinMax(rawRounds, APYX_MAX_HISTORY_POINTS, r => r.cr),
      };
      if (readFromDb || !filePath || degraded) {
        const maxStoredAt = Math.max(finalStorage.latestSampleAt ?? -Infinity, finalStorage.latestOracleAt ?? -Infinity);
        historyCache.set(range, {
          from: finalFrom,
          to,
          maxStoredAt,
          firstSampleAt: rawSamples.length > 0 ? rawSamples[0]!.at : null,
          firstRoundAt: rawRounds.length > 0 ? rawRounds[0]!.at : null,
          usedPrevRound,
          view: baseView,
        });
      }
      return {
        range: baseView.range,
        from: baseView.from,
        to: baseView.to,
        generatedAt: baseView.generatedAt,
        storage: finalStorage,
        reference: baseView.reference,
        samples: baseView.samples,
        oracleRounds: baseView.oracleRounds,
      };
    },

    close(): void {
      closed = true;
      stmts = null;
      verifiedRoundIntervals = [];
      invalidateReadCache();
      if (db) {
        try { db.close(); } catch { /* ignore */ }
        db = null;
      }
    },

    maxObservedVaultRate(sinceAt?: number | null): number | null {
      const hasSince = typeof sinceAt === 'number' && Number.isFinite(sinceAt) && sinceAt > 0;
      const conn = activeDbForRead();
      const prepared = conn ? stmts : null;
      if (conn && prepared) {
        try {
          const row = (hasSince
            ? prepared.maxVaultRateSince.get(sinceAt)
            : prepared.maxVaultRate.get()) as { peak?: number | null } | undefined;
          recordDbSuccess();
          const peak = optNum(row?.peak);
          return peak !== null && peak > 0 ? peak : null;
        } catch (error) {
          handleDbError('查询金库净值峰值', error);
        }
      }
      let peak: number | null = null;
      for (const sample of memSamples.values()) {
        if (hasSince && sample.at < sinceAt) continue;
        if (sample.apyVaultRate !== null && Number.isFinite(sample.apyVaultRate) && sample.apyVaultRate > 0) {
          if (peak === null || sample.apyVaultRate > peak) peak = sample.apyVaultRate;
        }
      }
      return peak;
    },

    alertStorageAvailable(): boolean {
      if (closed) return false;
      if (degraded && filePath && clock() >= nextRecoveryAt) {
        openDb();
      }
      return !degraded;
    },

    alertStorageError(): string | null {
      return dbError;
    },

    getAlertConfig(): ApyxAlertConfigRecord {
      const conn = activeDbForRead();
      const prepared = conn ? stmts : null;
      if (conn && prepared) {
        try {
          const row = prepared.getAlertConfig.get() as { revision: number; json: string; updatedAt: number } | undefined;
          recordDbSuccess();
          if (!row) return { revision: 0, config: { ...DEFAULT_APYX_ALERT_CONFIG }, updatedAt: null };
          try {
            const parsed = parsePersistedApyxAlertConfig(JSON.parse(row.json), unknownKeys => {
              log(`apyx: 读取告警配置时忽略未知字段（可能为新版回滚残留）：${unknownKeys.join(', ')}`);
            });
            return { revision: row.revision, config: parsed, updatedAt: row.updatedAt };
          } catch (parseErr) {
            log(`apyx: 读取告警配置解析失败，回落默认配置：${parseErr instanceof Error ? parseErr.message.slice(0, 160) : String(parseErr)}`);
            return { revision: row.revision, config: { ...DEFAULT_APYX_ALERT_CONFIG }, updatedAt: row.updatedAt };
          }
        } catch (error) {
          handleDbError('读取告警配置', error);
        }
      }
      return { revision: memAlertConfig.revision, config: { ...memAlertConfig.config }, updatedAt: memAlertConfig.updatedAt };
    },

    saveAlertConfig(next: ApyxAlertConfig, expectedRevision: number, at: number): ApyxAlertConfigRecord {
      const validated = parseApyxAlertConfig(next);
      if (closed) {
        throw new ContractError(503, 'storage_unavailable', dbError ?? 'apyx.sqlite 不可用，无法保存飞书监控配置');
      }
      if (filePath) {
        const conn = openDb();
        const prepared = conn ? stmts : null;
        if (!conn || !prepared) {
          throw new ContractError(503, 'storage_unavailable', dbError ?? 'apyx.sqlite 不可用，无法保存飞书监控配置');
        }
        try {
          const row = prepared.getAlertConfig.get() as { revision: number; updatedAt: number } | undefined;
          const currentRevision = row?.revision ?? 0;
          if (expectedRevision !== currentRevision) {
            throw new ContractError(409, 'stale_revision', '飞书监控设置已被其他页面更新，请刷新后再保存');
          }
          const revision = currentRevision + 1;
          const json = JSON.stringify(validated);
          if (!row) {
            prepared.insertAlertConfig.run(revision, json, at);
          } else {
            const updated = prepared.updateAlertConfig.run(revision, json, at, expectedRevision);
            if (Number(updated.changes) !== 1) {
              throw new ContractError(409, 'stale_revision', '飞书监控设置已被其他页面更新，请刷新后再保存');
            }
          }
          recordDbSuccess();
          const saved: ApyxAlertConfigRecord = { revision, config: validated, updatedAt: at };
          memAlertConfig = { revision, config: { ...validated }, updatedAt: at };
          return saved;
        } catch (error) {
          if (error instanceof ContractError) throw error;
          handleDbError('保存告警配置', error);
          throw new ContractError(503, 'storage_unavailable', dbError ?? 'apyx.sqlite 写入失败，无法保存飞书监控配置');
        }
      }
      if (degraded) {
        throw new ContractError(503, 'storage_unavailable', dbError ?? 'apyx.sqlite 不可用，无法保存飞书监控配置');
      }
      if (expectedRevision !== memAlertConfig.revision) {
        throw new ContractError(409, 'stale_revision', '飞书监控设置已被其他页面更新，请刷新后再保存');
      }
      const saved: ApyxAlertConfigRecord = { revision: memAlertConfig.revision + 1, config: validated, updatedAt: at };
      memAlertConfig = { revision: saved.revision, config: { ...validated }, updatedAt: at };
      return saved;
    },

    getAlertStates(): Map<string, ApyxAlertRuleState> {
      const conn = activeDbForRead();
      const prepared = conn ? stmts : null;
      if (conn && prepared) {
        try {
          const rows = prepared.listAlertStates.all() as {
            ruleKey: string; armed: number; lastTriggeredAt: number | null; lastValue: number | null; meta: string | null; updatedAt: number;
          }[];
          recordDbSuccess();
          const out = new Map<string, ApyxAlertRuleState>();
          for (const r of rows) {
            out.set(r.ruleKey, {
              ruleKey: r.ruleKey,
              armed: r.armed !== 0,
              lastTriggeredAt: r.lastTriggeredAt,
              lastValue: r.lastValue,
              meta: r.meta,
              updatedAt: r.updatedAt,
            });
          }
          return out;
        } catch (error) {
          handleDbError('读取告警状态', error);
        }
      }
      return new Map([...memAlertStates.entries()].map(([k, v]) => [k, { ...v }]));
    },

    saveAlertState(state: ApyxAlertRuleState): void {
      if (closed) return;
      memAlertStates.set(state.ruleKey, { ...state });
      const conn = openDb();
      const prepared = conn ? stmts : null;
      if (conn && prepared) {
        try {
          prepared.upsertAlertState.run(
            state.ruleKey,
            state.armed ? 1 : 0,
            state.lastTriggeredAt,
            state.lastValue,
            state.meta,
            state.updatedAt,
          );
          recordDbSuccess();
        } catch (error) {
          handleDbError('保存告警状态', error);
        }
      }
    },

    appendAlertHistory(row: Omit<ApyxAlertHistoryRow, 'id'>): ApyxAlertHistoryRow {
      if (!closed) {
        const conn = openDb();
        const prepared = conn ? stmts : null;
        if (conn && prepared) {
          try {
            const info = prepared.insertAlertHistory.run(
              row.at, row.kind, row.severity, row.message, row.value, row.threshold, row.delivered,
            );
            prepared.trimAlertHistory.run(APYX_ALERT_HISTORY_MAX);
            recordDbSuccess();
            const id = Number(info.lastInsertRowid);
            if (id > memAlertHistorySeq) memAlertHistorySeq = id;
            const saved: ApyxAlertHistoryRow = { id, ...row };
            memAlertHistory = [saved, ...memAlertHistory].slice(0, APYX_ALERT_HISTORY_MAX);
            return saved;
          } catch (error) {
            handleDbError('写入告警历史', error);
          }
        }
      }
      memAlertHistorySeq = Math.max(memAlertHistorySeq, memAlertHistory[0]?.id ?? 0) + 1;
      const saved: ApyxAlertHistoryRow = { id: memAlertHistorySeq, ...row };
      memAlertHistory = [saved, ...memAlertHistory].slice(0, APYX_ALERT_HISTORY_MAX);
      return saved;
    },

    listAlertHistory(limit = APYX_ALERT_HISTORY_MAX): ApyxAlertHistoryRow[] {
      const cap = Math.max(1, Math.min(APYX_ALERT_HISTORY_MAX, Math.trunc(limit)));
      const conn = activeDbForRead();
      const prepared = conn ? stmts : null;
      if (conn && prepared) {
        try {
          const rows = prepared.listAlertHistory.all(cap) as unknown as ApyxAlertHistoryRow[];
          recordDbSuccess();
          for (const r of rows) {
            if (r.id > memAlertHistorySeq) memAlertHistorySeq = r.id;
          }
          return rows;
        } catch (error) {
          handleDbError('查询告警历史', error);
        }
      }
      return memAlertHistory.slice(0, cap);
    },
  };

  return storeApi;
}
