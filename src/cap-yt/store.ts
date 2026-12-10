// Cap Pendle YT 独立监控本地持久化（cap-yt.sqlite，docs/cap-yt.md）。
// - 独立 WAL SQLite，绝不触碰 executor-live.sqlite 或 asset.sqlite；
// - 仅保存按 wallet_id 索引的投入成本（USDC）、手动 CAP 空单对冲记录与 5 分钟桶样本，严禁写入 42 位以太坊地址；
// - 打开失败时优雅降级为内存空态并禁用写操作，不阻断服务启动。
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { CAP_YT_DB_FILE, sanitizeCapYtError } from './contracts.ts';
import type { CapYtHistoryPoint, CapYtManualHedgeRecord } from './model.ts';

export const CAP_YT_SAMPLE_BUCKET_MS = 5 * 60_000;
export const CAP_YT_MAX_MANUAL_HEDGES = 30;
const CAP_YT_SAMPLE_RETENTION_MS = 180 * 86_400_000;

export interface CapYtStore {
  status(): { degraded: boolean; error: string | null };
  listCostBasis(): ReadonlyMap<string, number>;
  saveCostBasis(walletId: string, costUsd: number | null, now: number): void;
  listManualHedges(): CapYtManualHedgeRecord[];
  saveManualHedge(input: { id?: string; venue: string; qty: number; entryPriceUsd: number | null; note: string }, now: number): CapYtManualHedgeRecord;
  deleteManualHedge(id: string): boolean;
  recordSample(point: CapYtHistoryPoint): void;
  querySamples(fromMs: number, toMs: number): CapYtHistoryPoint[];
  close(): void;
}

export function createCapYtStore(options: { dir?: string; log?: (line: string) => void } = {}): CapYtStore {
  const { dir, log } = options;
  let db: DatabaseSync | null = null;
  let degraded = false;
  let lastError: string | null = null;
  const dbPath = dir ? join(dir, CAP_YT_DB_FILE) : ':memory:';

  try {
    db = new DatabaseSync(dbPath);
    db.exec(`
      PRAGMA busy_timeout = 2000;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS cap_yt_cost_basis (
        wallet_id TEXT PRIMARY KEY,
        cost_usd REAL NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS cap_yt_manual_hedges (
        id TEXT PRIMARY KEY,
        venue TEXT NOT NULL,
        qty REAL NOT NULL,
        entry_price_usd REAL,
        note TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS cap_yt_samples (
        bucket_at INTEGER PRIMARY KEY,
        yt_total REAL,
        holders INTEGER,
        cumulative_cap REAL,
        yt_price_usd REAL,
        cap_price_usd REAL,
        my_effective_yt REAL,
        my_accrued_cap REAL
      );
    `);
  } catch (error) {
    degraded = true;
    lastError = sanitizeCapYtError(error, 'cap-yt.sqlite 打开失败');
    log?.(`cap-yt: 独立存储打开失败，已降级为内存模式：${lastError}`);
    try { db?.close(); } catch { /* ignore */ }
    db = null;
  }

  let closed = false;
  const requireDb = (): DatabaseSync => {
    if (closed || !db || degraded) {
      throw new Error(lastError ?? 'Cap YT 本地存储当前不可用');
    }
    return db;
  };

  return {
    status() {
      return { degraded: degraded || closed || !db, error: lastError };
    },
    listCostBasis() {
      const out = new Map<string, number>();
      if (!db || degraded || closed) return out;
      try {
        const rows = db.prepare('SELECT wallet_id, cost_usd FROM cap_yt_cost_basis').all() as Array<{ wallet_id: string; cost_usd: number }>;
        for (const row of rows) {
          if (typeof row.wallet_id === 'string' && typeof row.cost_usd === 'number' && Number.isFinite(row.cost_usd) && row.cost_usd >= 0) {
            out.set(row.wallet_id, row.cost_usd);
          }
        }
      } catch (error) {
        lastError = sanitizeCapYtError(error, '读取投入成本失败');
      }
      return out;
    },
    saveCostBasis(walletId, costUsd, now) {
      const handle = requireDb();
      if (costUsd === null) {
        handle.prepare('DELETE FROM cap_yt_cost_basis WHERE wallet_id = ?').run(walletId);
      } else {
        handle.prepare(
          'INSERT INTO cap_yt_cost_basis (wallet_id, cost_usd, updated_at) VALUES (?, ?, ?) ON CONFLICT(wallet_id) DO UPDATE SET cost_usd = excluded.cost_usd, updated_at = excluded.updated_at',
        ).run(walletId, costUsd, now);
      }
      lastError = null;
    },
    listManualHedges() {
      if (!db || degraded || closed) return [];
      try {
        const rows = db.prepare(
          'SELECT id, venue, qty, entry_price_usd, note, updated_at FROM cap_yt_manual_hedges ORDER BY updated_at DESC, id ASC',
        ).all() as Array<{ id: string; venue: string; qty: number; entry_price_usd: number | null; note: string; updated_at: number }>;
        return rows
          .filter(r => typeof r.id === 'string' && typeof r.venue === 'string' && typeof r.qty === 'number' && Number.isFinite(r.qty) && r.qty > 0)
          .map(r => ({
            id: r.id,
            venue: r.venue,
            qty: r.qty,
            entryPriceUsd: typeof r.entry_price_usd === 'number' && Number.isFinite(r.entry_price_usd) && r.entry_price_usd > 0 ? r.entry_price_usd : null,
            note: typeof r.note === 'string' ? r.note : '',
            updatedAt: typeof r.updated_at === 'number' && Number.isFinite(r.updated_at) ? r.updated_at : 0,
          }));
      } catch (error) {
        lastError = sanitizeCapYtError(error, '读取手动对冲失败');
        return [];
      }
    },
    saveManualHedge(input, now) {
      const handle = requireDb();
      const id = input.id?.trim() || randomUUID();
      const existing = handle.prepare('SELECT id FROM cap_yt_manual_hedges WHERE id = ?').get(id) as { id: string } | undefined;
      if (!existing) {
        const countRow = handle.prepare('SELECT COUNT(*) AS cnt FROM cap_yt_manual_hedges').get() as { cnt: number } | undefined;
        if ((countRow?.cnt ?? 0) >= CAP_YT_MAX_MANUAL_HEDGES) {
          throw new Error(`最多保存 ${CAP_YT_MAX_MANUAL_HEDGES} 条手动对冲记录`);
        }
      }
      handle.prepare(
        `INSERT INTO cap_yt_manual_hedges (id, venue, qty, entry_price_usd, note, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           venue = excluded.venue,
           qty = excluded.qty,
           entry_price_usd = excluded.entry_price_usd,
           note = excluded.note,
           updated_at = excluded.updated_at`,
      ).run(id, input.venue, input.qty, input.entryPriceUsd, input.note, now);
      lastError = null;
      return {
        id,
        venue: input.venue,
        qty: input.qty,
        entryPriceUsd: input.entryPriceUsd,
        note: input.note,
        updatedAt: now,
      };
    },
    deleteManualHedge(id) {
      const handle = requireDb();
      const res = handle.prepare('DELETE FROM cap_yt_manual_hedges WHERE id = ?').run(id);
      lastError = null;
      return Number(res.changes ?? 0) > 0;
    },
    recordSample(point) {
      if (!db || degraded || closed) return;
      const bucketAt = Math.floor(point.at / CAP_YT_SAMPLE_BUCKET_MS) * CAP_YT_SAMPLE_BUCKET_MS;
      try {
        db.prepare(
          `INSERT INTO cap_yt_samples (bucket_at, yt_total, holders, cumulative_cap, yt_price_usd, cap_price_usd, my_effective_yt, my_accrued_cap)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(bucket_at) DO UPDATE SET
             yt_total = excluded.yt_total,
             holders = excluded.holders,
             cumulative_cap = excluded.cumulative_cap,
             yt_price_usd = excluded.yt_price_usd,
             cap_price_usd = excluded.cap_price_usd,
             my_effective_yt = excluded.my_effective_yt,
             my_accrued_cap = excluded.my_accrued_cap`,
        ).run(
          bucketAt,
          point.ytTotal,
          point.holders,
          point.cumulativeCapAllocated,
          point.ytPriceUsd,
          point.capPriceUsd,
          point.myEffectiveYt,
          point.myAccruedCap,
        );
        const cutoff = bucketAt - CAP_YT_SAMPLE_RETENTION_MS;
        db.prepare('DELETE FROM cap_yt_samples WHERE bucket_at < ?').run(cutoff);
        lastError = null;
      } catch (error) {
        lastError = sanitizeCapYtError(error, '写入采样失败');
      }
    },
    querySamples(fromMs, toMs) {
      if (!db || degraded || closed) return [];
      try {
        const rows = db.prepare(
          `SELECT bucket_at, yt_total, holders, cumulative_cap, yt_price_usd, cap_price_usd, my_effective_yt, my_accrued_cap
           FROM cap_yt_samples
           WHERE bucket_at >= ? AND bucket_at <= ?
           ORDER BY bucket_at ASC`,
        ).all(fromMs, toMs) as Array<{
          bucket_at: number;
          yt_total: number | null;
          holders: number | null;
          cumulative_cap: number | null;
          yt_price_usd: number | null;
          cap_price_usd: number | null;
          my_effective_yt: number | null;
          my_accrued_cap: number | null;
        }>;
        return rows.map(r => ({
          at: r.bucket_at,
          ytTotal: r.yt_total,
          holders: r.holders,
          cumulativeCapAllocated: r.cumulative_cap,
          ytPriceUsd: r.yt_price_usd,
          capPriceUsd: r.cap_price_usd,
          myEffectiveYt: r.my_effective_yt,
          myAccruedCap: r.my_accrued_cap,
        }));
      } catch (error) {
        lastError = sanitizeCapYtError(error, '查询本地样本失败');
        return [];
      }
    },
    close() {
      if (closed) return;
      closed = true;
      try { db?.close(); } catch { /* ignore */ }
      db = null;
    },
  };
}
