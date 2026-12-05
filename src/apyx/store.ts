// Apyx 独立历史存储（apyx.sqlite，docs/apyx.md）：
// 1) oracle_rounds 持久保存 Chainlink Capped CR 历史轮次（INSERT OR IGNORE 不可变追加）；
// 2) apyx_samples 按 5 分钟桶落盘，保留 90 天，每小时清理并做 PASSIVE WAL checkpoint；
// 3) 遵循 L214：启动若库已存在则记录 bootMaxBucketAt，重启后绝不覆写旧桶且拒绝时钟倒退；
// 4) 无数据前延迟建库；SQLite 任意异常平滑降级至内存环形缓存并输出可读中文错误，不阻塞主监控。
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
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

const SCHEMA_SQL = `
PRAGMA journal_mode=WAL;
PRAGMA synchronous=NORMAL;
PRAGMA busy_timeout=2000;
CREATE TABLE IF NOT EXISTS oracle_rounds (
  round_id TEXT PRIMARY KEY,
  updated_at INTEGER NOT NULL,
  cr REAL NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_oracle_rounds_updated ON oracle_rounds(updated_at);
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
`;

export interface ApyxStoreOptions {
  dir?: string;
  now?: () => number;
  log?: (line: string) => void;
}

export interface ApyxStore {
  recordSample(sample: Omit<ApyxSamplePoint, 'at'>, at: number): boolean;
  upsertOracleRounds(rounds: readonly ApyxOracleRoundPoint[]): number;
  hasOracleRound(roundId: string): boolean;
  status(backfillState?: ApyxStorageStatus['backfillState']): ApyxStorageStatus;
  history(range: ApyxHistoryRange, now: number, backfillState?: ApyxStorageStatus['backfillState']): ApyxHistoryView;
  close(): void;
}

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
  const log = options.log ?? (line => process.stderr.write(`${line}\n`));

  let db: DatabaseSync | null = null;
  type SqlStmt = ReturnType<DatabaseSync['prepare']>;
  interface ApyxStmts {
    pruneSamples: SqlStmt;
    oracleStats: SqlStmt;
    sampleStats: SqlStmt;
    upsertSample: SqlStmt;
    insertRound: SqlStmt;
    samplesRange: SqlStmt;
    samplesAll: SqlStmt;
    roundsRange: SqlStmt;
    roundsAll: SqlStmt;
    prevRound: SqlStmt;
  }
  let stmts: ApyxStmts | null = null;
  type CachedStatus = Omit<ApyxStorageStatus, 'backfillState'>;
  let statusCache: CachedStatus | null = null;
  const historyCache = new Map<ApyxHistoryRange, { to: number; view: Omit<ApyxHistoryView, 'storage'> }>();
  let degraded = false;
  let dbError: string | null = null;
  let closed = false;

  let bootMaxBucketAt: number | null = null;
  let lastWrittenBucketAt: number | null = null;
  let lastPruneAt = 0;

  // 内存态（无目录测试模式，或 SQLite 故障降级时承接读写）
  const memSamples = new Map<number, ApyxSamplePoint>();
  const memRounds = new Map<string, ApyxOracleRoundPoint>();
  const knownRoundIds = new Set<string>();

  function invalidateReadCache(): void {
    statusCache = null;
    historyCache.clear();
  }

  function degrade(action: string, error: unknown): void {
    const raw = error instanceof Error ? error.message : String(error);
    const reason = `Apyx 历史库${action}失败，已降级为内存缓存：${raw.slice(0, 160)}`;
    if (!degraded) log(`apyx: ${reason}`);
    degraded = true;
    dbError = reason;
    stmts = null;
    invalidateReadCache();
    if (db) {
      try { db.close(); } catch { /* ignore */ }
      db = null;
    }
  }

  function openDb(): DatabaseSync | null {
    if (closed || degraded || !filePath) return null;
    if (db) return db;
    let conn: DatabaseSync | null = null;
    try {
      conn = new DatabaseSync(filePath);
      conn.exec(SCHEMA_SQL);
      const maxRow = conn.prepare('SELECT MAX(bucket_at) AS max_bucket FROM apyx_samples').get() as { max_bucket?: number | null } | undefined;
      if (typeof maxRow?.max_bucket === 'number' && Number.isFinite(maxRow.max_bucket)) {
        bootMaxBucketAt = maxRow.max_bucket;
      }
      const roundRows = conn.prepare('SELECT round_id FROM oracle_rounds').all() as { round_id?: string }[];
      for (const r of roundRows) {
        if (typeof r.round_id === 'string' && r.round_id) knownRoundIds.add(r.round_id);
      }
      stmts = {
        pruneSamples: conn.prepare('DELETE FROM apyx_samples WHERE bucket_at < ?'),
        oracleStats: conn.prepare('SELECT COUNT(*) AS cnt, MIN(updated_at) AS min_at, MAX(updated_at) AS max_at FROM oracle_rounds'),
        sampleStats: conn.prepare('SELECT COUNT(*) AS cnt, MIN(bucket_at) AS min_at, MAX(bucket_at) AS max_at FROM apyx_samples'),
        upsertSample: conn.prepare(`
          INSERT OR REPLACE INTO apyx_samples (
            bucket_at, capped_cr, apx_usd, apy_in_apx, apy_vault_rate, apy_implied_usd, strc_usd,
            apx_to_cr, apy_to_vault, apy_to_nav, curve_usdc_bal,
            morpho_usdc_util, morpho_usdc_borrow_apy, morpho_apx_util, morpho_apx_borrow_apy
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `),
        insertRound: conn.prepare('INSERT OR IGNORE INTO oracle_rounds (round_id, updated_at, cr) VALUES (?, ?, ?)'),
        samplesRange: conn.prepare('SELECT * FROM apyx_samples WHERE bucket_at >= ? AND bucket_at <= ? ORDER BY bucket_at ASC'),
        samplesAll: conn.prepare('SELECT * FROM apyx_samples ORDER BY bucket_at ASC'),
        roundsRange: conn.prepare('SELECT round_id, updated_at, cr FROM oracle_rounds WHERE updated_at >= ? AND updated_at <= ? ORDER BY updated_at ASC'),
        roundsAll: conn.prepare('SELECT round_id, updated_at, cr FROM oracle_rounds ORDER BY updated_at ASC'),
        prevRound: conn.prepare('SELECT round_id, updated_at, cr FROM oracle_rounds WHERE updated_at < ? ORDER BY updated_at DESC LIMIT 1'),
      };
      db = conn;
      invalidateReadCache();
      return db;
    } catch (error) {
      stmts = null;
      invalidateReadCache();
      if (conn) {
        try { conn.close(); } catch { /* ignore */ }
      }
      degrade('打开', error);
      return null;
    }
  }

  // 若历史库已存在则启动时立刻打开并加载 bootMaxBucketAt（L214）及已知轮次索引；尚不存在则延迟到首次写入时建库。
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
    if (statusCache) return { ...statusCache, backfillState };
    const conn = !degraded && db ? db : null;
    const prepared = conn ? stmts : null;
    if (conn && prepared) {
      try {
        const o = prepared.oracleStats.get() as {
          cnt?: number; min_at?: number | null; max_at?: number | null;
        };
        const s = prepared.sampleStats.get() as {
          cnt?: number; min_at?: number | null; max_at?: number | null;
        };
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
        degrade('读取状态', error);
      }
    }
    const sampleKeys = [...memSamples.keys()].sort((a, b) => a - b);
    const roundTimes = [...memRounds.values()].map(r => r.at).sort((a, b) => a - b);
    statusCache = {
      persisted: Boolean(filePath && !degraded && db),
      degraded,
      error: dbError,
      oracleRounds: memRounds.size,
      sampleCount: memSamples.size,
      oldestOracleAt: roundTimes.length > 0 ? roundTimes[0]! : null,
      latestOracleAt: roundTimes.length > 0 ? roundTimes[roundTimes.length - 1]! : null,
      oldestSampleAt: sampleKeys.length > 0 ? sampleKeys[0]! : null,
      latestSampleAt: sampleKeys.length > 0 ? sampleKeys[sampleKeys.length - 1]! : null,
    };
    return { ...statusCache, backfillState };
  }

  return {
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
          lastWrittenBucketAt = bucketAt;
          invalidateReadCache();
          return true;
        } catch (error) {
          degrade('写入采样', error);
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
              knownRoundIds.add(r.roundId);
            }
            conn.exec('COMMIT');
          } catch (inner) {
            try { conn.exec('ROLLBACK'); } catch { /* ignore */ }
            throw inner;
          }
          if (inserted > 0) invalidateReadCache();
          return inserted;
        } catch (error) {
          degrade('写入预言机轮次', error);
        }
      }
      let added = 0;
      for (const r of valid) {
        if (!memRounds.has(r.roundId)) {
          memRounds.set(r.roundId, { roundId: r.roundId, at: Math.round(r.at), cr: r.cr });
          knownRoundIds.add(r.roundId);
          added++;
        }
      }
      if (added > 0) invalidateReadCache();
      return added;
    },

    hasOracleRound(roundId: string): boolean {
      return knownRoundIds.has(roundId);
    },

    status(backfillState: ApyxStorageStatus['backfillState'] = 'idle'): ApyxStorageStatus {
      return readStatus(backfillState);
    },

    history(range: ApyxHistoryRange, now: number, backfillState: ApyxStorageStatus['backfillState'] = 'idle'): ApyxHistoryView {
      const storage = readStatus(backfillState);
      const cached = historyCache.get(range);
      if (cached && cached.to === now) {
        return {
          range: cached.view.range,
          from: cached.view.from,
          to: cached.view.to,
          generatedAt: cached.view.generatedAt,
          storage,
          reference: cached.view.reference,
          samples: cached.view.samples,
          oracleRounds: cached.view.oracleRounds,
        };
      }
      const duration = rangeDurationMs(range);
      const to = now;
      const earliest = [storage.oldestOracleAt, storage.oldestSampleAt].filter((v): v is number => v !== null);
      const from = duration !== null
        ? Math.max(0, to - duration)
        : (earliest.length > 0 ? Math.min(...earliest) : Math.max(0, to - APYX_SAMPLE_RETENTION_MS));

      let rawSamples: ApyxSamplePoint[] = [];
      let rawRounds: ApyxOracleRoundPoint[] = [];
      let readFromDb = false;

      const conn = !degraded && db ? db : null;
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
            if (prev) rawRounds = [{ roundId: prev.round_id, at: Number(prev.updated_at), cr: Number(prev.cr) }];
          }
          readFromDb = true;
        } catch (error) {
          degrade('查询历史', error);
        }
      }

      if (!readFromDb) {
        rawSamples = [...memSamples.values()]
          .filter(p => duration === null || (p.at >= from && p.at <= to))
          .sort((a, b) => a.at - b.at);
        const allMemRounds = [...memRounds.values()].sort((a, b) => a.at - b.at);
        rawRounds = duration === null
          ? allMemRounds
          : allMemRounds.filter(r => r.at >= from && r.at <= to);
        if (duration !== null && rawRounds.length === 0) {
          const prev = allMemRounds.filter(r => r.at < from).pop();
          if (prev) rawRounds = [prev];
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
      historyCache.set(range, { to, view: baseView });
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
      invalidateReadCache();
      if (db) {
        try { db.close(); } catch { /* ignore */ }
        db = null;
      }
    },
  };
}
