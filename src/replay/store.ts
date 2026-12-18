// Dedicated SQLite store `replay-sim.sqlite` for historical replay & simulation reports:
// - WAL mode + journal_size_limit = 4 MiB + bounded retention pruning (MAX_STORED_RUNS = 200)
// - Graceful degradation to bounded in-memory ring buffer if SQLite is corrupt or unwritable
// - Complete close() with best-effort WAL truncation
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import type { ReplayReport, ReplayRunSummary, ReplayStrategyId } from './types.ts';

export const REPLAY_DB_FILE = 'replay-sim.sqlite';
export const MAX_STORED_RUNS = 200;
const FALLBACK_MEMORY_RUNS = 50;

export interface ReplayStore {
  save(report: ReplayReport): void;
  list(limit?: number): ReplayRunSummary[];
  get(id: string): ReplayReport | null;
  error(): string | null;
  close(): void;
}

function toSummary(report: ReplayReport): ReplayRunSummary {
  return {
    id: report.id,
    createdAt: report.createdAt,
    datasetId: report.datasetId,
    datasetTitle: report.datasetTitle,
    inputHash: report.inputHash,
    strategy: report.strategy,
    status: report.status,
    abortReason: report.abortReason,
    elapsedMs: report.elapsedMs,
    tradeCount: report.stats.tradeCount,
    winRate: report.stats.winRate,
    netPnlUsd: report.stats.netPnlUsd,
    returnPct: report.stats.returnPct,
    maxDrawdownPct: report.stats.maxDrawdownPct,
    sharpeRatio: report.stats.sharpeRatio,
    totalRejections: report.stats.totalRejections,
  };
}

function strField(row: Record<string, unknown>, key: string): string {
  const v = row[key];
  return typeof v === 'string' ? v : '';
}

function numField(row: Record<string, unknown>, key: string): number {
  const v = row[key];
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

function nullableNumField(row: Record<string, unknown>, key: string): number | null {
  const v = row[key];
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function rowToSummary(row: Record<string, unknown>): ReplayRunSummary {
  const strategy: ReplayStrategyId = row.strategy === 'native-spread' ? 'native-spread' : 'dual-leg';
  const status: 'completed' | 'aborted_limit' = row.status === 'aborted_limit' ? 'aborted_limit' : 'completed';
  const abortReason = typeof row.abort_reason === 'string' ? row.abort_reason : null;
  return {
    id: strField(row, 'id'),
    createdAt: numField(row, 'created_at'),
    datasetId: strField(row, 'dataset_id'),
    datasetTitle: strField(row, 'dataset_title'),
    inputHash: strField(row, 'input_hash'),
    strategy,
    status,
    abortReason,
    elapsedMs: numField(row, 'elapsed_ms'),
    tradeCount: numField(row, 'trade_count'),
    winRate: numField(row, 'win_rate'),
    netPnlUsd: numField(row, 'net_pnl_usd'),
    returnPct: numField(row, 'return_pct'),
    maxDrawdownPct: numField(row, 'max_drawdown_pct'),
    sharpeRatio: nullableNumField(row, 'sharpe_ratio'),
    totalRejections: numField(row, 'total_rejections'),
  };
}

export function openReplayStore(
  dirOrFile: string,
  options: { isFile?: boolean; maxRuns?: number; log?: (line: string) => void } = {},
): ReplayStore {
  const filePath = options.isFile ? dirOrFile : join(dirOrFile, REPLAY_DB_FILE);
  const maxRuns = Math.max(10, options.maxRuns ?? MAX_STORED_RUNS);
  const log = options.log ?? (() => {});

  let db: DatabaseSync | null = null;
  let storeError: string | null = null;
  let closed = false;
  const fallback = new Map<string, ReplayReport>();

  const rememberFallback = (report: ReplayReport) => {
    fallback.set(report.id, report);
    while (fallback.size > FALLBACK_MEMORY_RUNS) {
      const oldest = fallback.keys().next().value;
      if (oldest === undefined) break;
      fallback.delete(oldest);
    }
  };

  const degrade = (reason: string) => {
    if (!storeError) {
      storeError = reason;
      try { log(`回放模拟库降级为内存缓存（${REPLAY_DB_FILE}）：${reason}`); } catch { /* ignore */ }
    }
    if (db) {
      try { db.close(); } catch { /* ignore */ }
      db = null;
    }
  };

  let openedConn: DatabaseSync | null = null;
  try {
    const conn = new DatabaseSync(filePath);
    openedConn = conn;
    conn.exec('PRAGMA journal_mode = WAL;');
    conn.exec('PRAGMA journal_size_limit = 4194304;');
    conn.exec('PRAGMA synchronous = NORMAL;');
    conn.exec('PRAGMA busy_timeout = 3000;');
    conn.exec(`
      CREATE TABLE IF NOT EXISTS replay_runs (
        id TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL,
        dataset_id TEXT NOT NULL,
        dataset_title TEXT NOT NULL,
        input_hash TEXT NOT NULL,
        strategy TEXT NOT NULL,
        status TEXT NOT NULL,
        abort_reason TEXT,
        elapsed_ms INTEGER NOT NULL,
        trade_count INTEGER NOT NULL,
        win_rate REAL NOT NULL,
        net_pnl_usd REAL NOT NULL,
        return_pct REAL NOT NULL,
        max_drawdown_pct REAL NOT NULL,
        sharpe_ratio REAL,
        total_rejections INTEGER NOT NULL,
        report_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_replay_runs_created ON replay_runs(created_at DESC);
    `);
    // Migrate pre-existing tables where sharpe_ratio had NOT NULL so null Sharpe persists without degrading SQLite.
    const sharpeCol = conn.prepare("SELECT \"notnull\" AS nn FROM pragma_table_info('replay_runs') WHERE name = 'sharpe_ratio'").get() as { nn?: number } | undefined;
    if (sharpeCol?.nn === 1) {
      conn.exec(`
        BEGIN IMMEDIATE;
        CREATE TABLE replay_runs_new (
          id TEXT PRIMARY KEY,
          created_at INTEGER NOT NULL,
          dataset_id TEXT NOT NULL,
          dataset_title TEXT NOT NULL,
          input_hash TEXT NOT NULL,
          strategy TEXT NOT NULL,
          status TEXT NOT NULL,
          abort_reason TEXT,
          elapsed_ms INTEGER NOT NULL,
          trade_count INTEGER NOT NULL,
          win_rate REAL NOT NULL,
          net_pnl_usd REAL NOT NULL,
          return_pct REAL NOT NULL,
          max_drawdown_pct REAL NOT NULL,
          sharpe_ratio REAL,
          total_rejections INTEGER NOT NULL,
          report_json TEXT NOT NULL
        );
        INSERT INTO replay_runs_new SELECT
          id, created_at, dataset_id, dataset_title, input_hash, strategy, status, abort_reason,
          elapsed_ms, trade_count, win_rate, net_pnl_usd, return_pct, max_drawdown_pct,
          sharpe_ratio, total_rejections, report_json
        FROM replay_runs;
        DROP TABLE replay_runs;
        ALTER TABLE replay_runs_new RENAME TO replay_runs;
        CREATE INDEX IF NOT EXISTS idx_replay_runs_created ON replay_runs(created_at DESC);
        COMMIT;
      `);
    }
    conn.exec('PRAGMA user_version = 1;');
    // Quick integrity probe on existing table.
    conn.prepare('SELECT id FROM replay_runs LIMIT 1').get();
    db = conn;
    openedConn = null;
  } catch (error) {
    if (openedConn) {
      try { openedConn.close(); } catch { /* best effort */ }
      openedConn = null;
    }
    degrade(error instanceof Error ? error.message : String(error));
  }

  return {
    save(report: ReplayReport): void {
      if (closed) return;
      if (!db) {
        rememberFallback(report);
        return;
      }
      try {
        const insert = db.prepare(`
          INSERT OR REPLACE INTO replay_runs (
            id, created_at, dataset_id, dataset_title, input_hash, strategy, status, abort_reason,
            elapsed_ms, trade_count, win_rate, net_pnl_usd, return_pct, max_drawdown_pct,
            sharpe_ratio, total_rejections, report_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        insert.run(
          report.id,
          report.createdAt,
          report.datasetId,
          report.datasetTitle,
          report.inputHash,
          report.strategy,
          report.status,
          report.abortReason,
          report.elapsedMs,
          report.stats.tradeCount,
          report.stats.winRate,
          report.stats.netPnlUsd,
          report.stats.returnPct,
          report.stats.maxDrawdownPct,
          report.stats.sharpeRatio,
          report.stats.totalRejections,
          JSON.stringify(report),
        );
        db.prepare(`
          DELETE FROM replay_runs
          WHERE id NOT IN (
            SELECT id FROM replay_runs ORDER BY created_at DESC, rowid DESC LIMIT ?
          )
        `).run(maxRuns);
      } catch (error) {
        degrade(error instanceof Error ? error.message : String(error));
        rememberFallback(report);
      }
    },

    list(limit = 30): ReplayRunSummary[] {
      const capped = Math.max(1, Math.min(100, Math.floor(limit)));
      if (closed) return [];
      if (!db) {
        return [...fallback.values()]
          .sort((a, b) => b.createdAt - a.createdAt)
          .slice(0, capped)
          .map(toSummary);
      }
      try {
        const rows = db.prepare(`
          SELECT
            id, created_at, dataset_id, dataset_title, input_hash, strategy, status, abort_reason,
            elapsed_ms, trade_count, win_rate, net_pnl_usd, return_pct, max_drawdown_pct,
            sharpe_ratio, total_rejections
          FROM replay_runs
          ORDER BY created_at DESC, rowid DESC
          LIMIT ?
        `).all(capped);
        return rows.map(row => rowToSummary(row));
      } catch (error) {
        degrade(error instanceof Error ? error.message : String(error));
        return [...fallback.values()]
          .sort((a, b) => b.createdAt - a.createdAt)
          .slice(0, capped)
          .map(toSummary);
      }
    },

    get(id: string): ReplayReport | null {
      if (closed) return null;
      if (!db) return fallback.get(id) ?? null;
      try {
        const row = db.prepare('SELECT report_json FROM replay_runs WHERE id = ?').get(id) as { report_json?: unknown } | undefined;
        if (!row || typeof row.report_json !== 'string') return null;
        return JSON.parse(row.report_json) as ReplayReport;
      } catch (error) {
        degrade(error instanceof Error ? error.message : String(error));
        return fallback.get(id) ?? null;
      }
    },

    error: () => storeError,

    close(): void {
      if (closed) return;
      closed = true;
      if (!db) return;
      const conn = db;
      db = null;
      try { conn.exec('PRAGMA wal_checkpoint(TRUNCATE);'); } catch { /* best effort */ }
      try { conn.close(); } catch { /* best effort */ }
    },
  };
}
