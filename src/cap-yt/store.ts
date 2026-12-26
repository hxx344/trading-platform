// Cap Pendle YT 独立监控本地持久化（cap-yt.sqlite，docs/cap-yt.md）。
// - 独立 WAL SQLite，绝不触碰 executor-live.sqlite 或 asset.sqlite；
// - 按 wallet_id 索引投入成本与底息补录，严禁写入 42 位以太坊地址；
// - 打开失败时优雅降级为内存空态并禁用写操作，不阻断服务启动。
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ContractError } from '../contracts.ts';
import {
  DEFAULT_CAP_YT_ALERT_CONFIG,
  parsePersistedCapYtAlertConfig,
  type CapYtAlertConfig,
  type CapYtAlertConfigRecord,
  type CapYtAlertDelivered,
  type CapYtAlertHistoryRow,
  type CapYtAlertKind,
  type CapYtAlertPersistence,
  type CapYtAlertRuleState,
  type CapYtAlertSeverity,
} from './alerts.ts';
import { CAP_YT_DB_FILE, sanitizeCapYtError } from './contracts.ts';
import type { InterestStorage } from './interest-cache.ts';
import { EXIT_BUCKET_MS } from './exit.ts';
import type { CapYtExitSample, CapYtHistoryPoint, CapYtManualHedgeRecord } from './model.ts';

export const CAP_YT_SAMPLE_BUCKET_MS = EXIT_BUCKET_MS;
export const CAP_YT_MAX_MANUAL_HEDGES = 30;
const CAP_YT_SAMPLE_RETENTION_MS = 180 * 86_400_000;

export interface CapYtStore extends CapYtAlertPersistence, InterestStorage {
  status(): { degraded: boolean; error: string | null };
  listCostBasis(): ReadonlyMap<string, { costUsd: number | null; claimedYieldOverrideUsd: number | null }> | null;
  saveCostBasis(walletId: string, costUsd: number | null | undefined, now: number, claimedYieldOverrideUsd?: number | null): void;
  listManualHedges(): CapYtManualHedgeRecord[] | null;
  saveManualHedge(input: { id?: string; venue: string; qty: number; entryPriceUsd: number | null; note: string }, now: number): CapYtManualHedgeRecord;
  deleteManualHedge(id: string): boolean;
  /** null 表示没有记录，undefined 表示读写失败，需重试。 */
  expansionAt(startAt: number, observedAt?: number): number | null | undefined;
  recordSample(point: CapYtHistoryPoint): void;
  querySamples(fromMs: number, toMs: number): CapYtHistoryPoint[];
  recordExitSample(point: CapYtExitSample): void;
  queryExitSamples(fromMs: number, toMs: number): CapYtExitSample[];
  saleReference(now: number): Pick<CapYtExitSample, 'at' | 'capPriceUsd' | 'ytTotal'> | null;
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
      PRAGMA journal_size_limit = 4194304;
      PRAGMA temp_store = FILE;
      CREATE TABLE IF NOT EXISTS cap_yt_cost_basis (
        wallet_id TEXT PRIMARY KEY,
        cost_usd REAL NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS cap_yt_claim_overrides (
        wallet_id TEXT PRIMARY KEY,
        claimed_usd REAL NOT NULL,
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
      CREATE TABLE IF NOT EXISTS cap_yt_interest (
        wallet_key TEXT PRIMARY KEY,
        data TEXT NOT NULL,
        touched INTEGER NOT NULL
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS cap_yt_expansion (
        start_at INTEGER PRIMARY KEY,
        observed_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS cap_yt_emissions (
        bucket_at INTEGER PRIMARY KEY,
        daily_cap REAL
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
      CREATE TABLE IF NOT EXISTS cap_yt_exit_samples (
        bucket_at INTEGER PRIMARY KEY,
        recorded_at INTEGER NOT NULL,
        cap_price REAL NOT NULL,
        yt_total REAL NOT NULL,
        full_k REAL,
        existing_share REAL NOT NULL
      );
      CREATE TABLE IF NOT EXISTS cap_yt_alert_config (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        revision INTEGER NOT NULL,
        json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS cap_yt_alert_state (
        rule_key TEXT PRIMARY KEY,
        armed INTEGER NOT NULL,
        last_triggered_at INTEGER,
        last_value REAL,
        meta TEXT,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS cap_yt_alert_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        at INTEGER NOT NULL,
        kind TEXT NOT NULL,
        severity TEXT NOT NULL,
        message TEXT NOT NULL,
        value REAL,
        threshold REAL,
        delivered TEXT NOT NULL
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

  const checkpointTimer = db && dbPath !== ':memory:' ? setInterval(() => {
    if (closed || !db) return;
    try {
      const row = db.prepare('PRAGMA wal_checkpoint(PASSIVE)').get() as { busy?: number; log?: number; checkpointed?: number } | undefined;
      if (row && Number(row.busy) === 0 && Number(row.log) > 0 && Number(row.checkpointed) === Number(row.log)) {
        try { db.exec('PRAGMA busy_timeout = 0; PRAGMA wal_checkpoint(TRUNCATE);'); }
        finally { db.exec('PRAGMA busy_timeout = 2000;'); }
      }
    } catch { /* best effort */ }
  }, 10 * 60_000) : null;
  checkpointTimer?.unref?.();

  return {
    status() {
      return { degraded: degraded || closed || !db, error: lastError };
    },
    listCostBasis() {
      if (!db || degraded || closed) return null;
      try {
        const rows = db.prepare(`SELECT wallet_id, cost_usd, claimed_usd FROM cap_yt_cost_basis
          FULL OUTER JOIN cap_yt_claim_overrides USING (wallet_id)`).all();
        const out = new Map<string, { costUsd: number | null; claimedYieldOverrideUsd: number | null }>();
        for (const row of rows) {
          const amount = (v: unknown): v is number | null => v === null || (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1e9);
          if (typeof row.wallet_id !== 'string' || !amount(row.cost_usd) || !amount(row.claimed_usd)) throw new Error('钱包金额无效');
          out.set(row.wallet_id, { costUsd: row.cost_usd, claimedYieldOverrideUsd: row.claimed_usd });
        }
        return out;
      } catch (error) {
        lastError = sanitizeCapYtError(error, '读取钱包成本与底息失败');
        return null;
      }
    },
    saveCostBasis(walletId, costUsd, now, claimedYieldOverrideUsd) {
      const handle = requireDb();
      handle.exec('BEGIN IMMEDIATE');
      try {
        if (costUsd === null) {
          handle.prepare('DELETE FROM cap_yt_cost_basis WHERE wallet_id = ?').run(walletId);
        } else if (costUsd !== undefined) {
          handle.prepare(
            'INSERT INTO cap_yt_cost_basis (wallet_id, cost_usd, updated_at) VALUES (?, ?, ?) ON CONFLICT(wallet_id) DO UPDATE SET cost_usd = excluded.cost_usd, updated_at = excluded.updated_at',
          ).run(walletId, costUsd, now);
        }
        if (claimedYieldOverrideUsd === null) {
          handle.prepare('DELETE FROM cap_yt_claim_overrides WHERE wallet_id = ?').run(walletId);
        } else if (claimedYieldOverrideUsd !== undefined) {
          handle.prepare(`INSERT INTO cap_yt_claim_overrides (wallet_id, claimed_usd, updated_at) VALUES (?, ?, ?)
            ON CONFLICT(wallet_id) DO UPDATE SET claimed_usd = excluded.claimed_usd, updated_at = excluded.updated_at`)
            .run(walletId, claimedYieldOverrideUsd, now);
        }
        handle.exec('COMMIT');
      } catch (error) {
        handle.exec('ROLLBACK');
        throw error;
      }
      lastError = null;
    },
    listManualHedges() {
      if (!db || degraded || closed) return null;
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
        return null;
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
    recordExitSample(point) {
      if (!db || degraded || closed) return;
      const bucket = Math.floor(point.at / EXIT_BUCKET_MS) * EXIT_BUCKET_MS;
      try {
        db.prepare(`INSERT INTO cap_yt_exit_samples (bucket_at, recorded_at, cap_price, yt_total, full_k, existing_share)
          VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(bucket_at) DO UPDATE SET
          recorded_at=excluded.recorded_at, cap_price=excluded.cap_price, yt_total=excluded.yt_total,
          full_k=excluded.full_k, existing_share=excluded.existing_share
          WHERE excluded.recorded_at >= cap_yt_exit_samples.recorded_at`)
          .run(bucket, point.at, point.capPriceUsd, point.ytTotal, point.fullK, point.existingShare);
        db.prepare('DELETE FROM cap_yt_exit_samples WHERE bucket_at < ?').run(bucket - 7 * 86_400_000);
      } catch (error) {
        lastError = sanitizeCapYtError(error, '写入退出评估采样失败');
      }
    },
    queryExitSamples(fromMs, toMs) {
      if (!db || degraded || closed) return [];
      try {
        return db.prepare(`SELECT recorded_at AS at, cap_price AS capPriceUsd, yt_total AS ytTotal,
          full_k AS fullK, existing_share AS existingShare FROM cap_yt_exit_samples
          WHERE recorded_at BETWEEN ? AND ? ORDER BY bucket_at`).all(fromMs, toMs) as Array<{
            at: number; capPriceUsd: number; ytTotal: number; fullK: number | null; existingShare: number;
          }>;
      } catch (error) {
        lastError = sanitizeCapYtError(error, '查询退出评估采样失败');
        return [];
      }
    },
    readInterest(key) {
      if (!db || degraded || closed) return null;
      try {
        const row = db.prepare('SELECT data FROM cap_yt_interest WHERE wallet_key = ?').get(key);
        return typeof row?.data === 'string' ? row.data : null;
      } catch { lastError = '读取底息记录失败，重新核验'; return null; }
    },
    writeInterest(key, data) {
      if (!db || degraded || closed || !/^[a-f0-9]{64}$/.test(key)) return;
      try {
        if (data === null) db.prepare('DELETE FROM cap_yt_interest WHERE wallet_key = ?').run(key);
        else {
          db.prepare('INSERT OR REPLACE INTO cap_yt_interest (wallet_key, data, touched) VALUES (?, ?, ?)').run(key, data, Date.now());
          db.prepare('DELETE FROM cap_yt_interest WHERE wallet_key IN (SELECT wallet_key FROM cap_yt_interest ORDER BY touched DESC LIMIT -1 OFFSET 512)').run();
        }
      } catch { lastError = '底息进度暂未保存，沿用内存记录'; }
    },
    expansionAt(startAt, observedAt) {
      if (!db || degraded || closed) return undefined;
      try {
        if (observedAt !== undefined) {
          db.prepare(`INSERT INTO cap_yt_expansion (start_at, observed_at) VALUES (?, ?)
            ON CONFLICT(start_at) DO NOTHING`).run(startAt, observedAt);
        }
        const row = db.prepare('SELECT observed_at FROM cap_yt_expansion WHERE start_at = ?').get(startAt);
        if (!row) return null;
        if (typeof row.observed_at !== 'number' || !Number.isSafeInteger(row.observed_at) || row.observed_at < startAt) {
          throw new Error('扩容记录时间无效');
        }
        return row.observed_at;
      } catch (error) {
        lastError = sanitizeCapYtError(error, '读写扩容时间失败');
        log?.(lastError);
        return undefined;
      }
    },
    recordSample(point) {
      if (!db || degraded || closed) return;
      const bucketAt = Math.floor(point.at / CAP_YT_SAMPLE_BUCKET_MS) * CAP_YT_SAMPLE_BUCKET_MS;
      try {
        db.exec('BEGIN IMMEDIATE');
        db.prepare(
          `INSERT INTO cap_yt_samples (bucket_at, yt_total, holders, cumulative_cap, yt_price_usd, cap_price_usd, my_effective_yt, my_accrued_cap)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(bucket_at) DO UPDATE SET
             yt_total = COALESCE(excluded.yt_total, cap_yt_samples.yt_total),
             holders = COALESCE(excluded.holders, cap_yt_samples.holders),
             cumulative_cap = COALESCE(excluded.cumulative_cap, cap_yt_samples.cumulative_cap),
             yt_price_usd = COALESCE(excluded.yt_price_usd, cap_yt_samples.yt_price_usd),
             cap_price_usd = COALESCE(excluded.cap_price_usd, cap_yt_samples.cap_price_usd),
             my_effective_yt = COALESCE(excluded.my_effective_yt, cap_yt_samples.my_effective_yt),
             my_accrued_cap = COALESCE(excluded.my_accrued_cap, cap_yt_samples.my_accrued_cap)`,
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
        // 旧行情桶可能按列跨轮合并。只为同轮完整的价、量、释放速率保留衰减依据。
        const daily = point.ytTotal !== null && point.ytPriceUsd !== null && point.capPriceUsd !== null
          ? point.dailyEmissionCap ?? null : null;
        db.prepare(`INSERT INTO cap_yt_emissions (bucket_at, daily_cap) VALUES (?, ?)
          ON CONFLICT(bucket_at) DO UPDATE SET daily_cap = excluded.daily_cap`).run(bucketAt, daily);
        const cutoff = bucketAt - CAP_YT_SAMPLE_RETENTION_MS;
        db.prepare('DELETE FROM cap_yt_emissions WHERE bucket_at < ?').run(cutoff);
        db.prepare('DELETE FROM cap_yt_samples WHERE bucket_at < ?').run(cutoff);
        db.exec('COMMIT');
        lastError = null;
      } catch (error) {
        if (db.isTransaction) db.exec('ROLLBACK');
        lastError = sanitizeCapYtError(error, '写入采样失败');
      }
    },
    saleReference(now) {
      if (!db || degraded || closed) return null;
      // 只取同轮通过退出时效校验的公开价量。普通行情桶可能混有不同时刻的字段。
      try {
        const row = db.prepare(`SELECT recorded_at AS at, cap_price AS capPriceUsd, yt_total AS ytTotal
          FROM cap_yt_exit_samples WHERE recorded_at BETWEEN ? AND ? AND cap_price > 0 AND yt_total > 0
          ORDER BY bucket_at LIMIT 1`).get(now - 7 * 86_400_000, now - 86_400_000);
        return row ? { at: Number(row.at), capPriceUsd: Number(row.capPriceUsd), ytTotal: Number(row.ytTotal) } : null;
      } catch (error) {
        lastError = sanitizeCapYtError(error, '读取卖出情景参考行情失败');
        return null;
      }
    },
    querySamples(fromMs, toMs) {
      if (!db || degraded || closed) return [];
      try {
        const rows = db.prepare(
          `SELECT bucket_at, yt_total, holders, cumulative_cap, yt_price_usd, cap_price_usd, my_effective_yt, my_accrued_cap, daily_cap
           FROM cap_yt_samples LEFT JOIN cap_yt_emissions USING (bucket_at)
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
          daily_cap: number | null;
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
          dailyEmissionCap: r.daily_cap,
        }));
      } catch (error) {
        lastError = sanitizeCapYtError(error, '查询本地样本失败');
        return [];
      }
    },
    isAvailable() {
      return Boolean(db && !degraded && !closed);
    },
    storageError() {
      return degraded || closed || !db ? (lastError ?? 'Cap YT 本地存储当前不可用') : null;
    },
    getAlertConfig(): CapYtAlertConfigRecord {
      const fallback = (): CapYtAlertConfigRecord => ({
        revision: 0,
        config: { ...DEFAULT_CAP_YT_ALERT_CONFIG },
        updatedAt: 0,
      });
      if (!db || degraded || closed) return fallback();
      try {
        const row = db.prepare('SELECT revision, json, updated_at FROM cap_yt_alert_config WHERE id = 1').get() as
          | { revision: number; json: string; updated_at: number }
          | undefined;
        if (!row) return fallback();
        const parsed = parsePersistedCapYtAlertConfig(JSON.parse(row.json), keys => {
          log?.(`cap-yt: cap_yt_alert_config 忽略未知字段（${keys.join(', ')}）`);
        });
        return {
          revision: typeof row.revision === 'number' && Number.isInteger(row.revision) && row.revision >= 0 ? row.revision : 1,
          config: parsed,
          updatedAt: typeof row.updated_at === 'number' && Number.isFinite(row.updated_at) ? row.updated_at : 0,
        };
      } catch (error) {
        const msg = sanitizeCapYtError(error, '读取告警配置失败');
        log?.(`cap-yt: 告警配置解析失败，已回落默认配置：${msg}`);
        return fallback();
      }
    },
    saveAlertConfig(config: CapYtAlertConfig, expectedRevision: number, now: number): CapYtAlertConfigRecord {
      if (closed || !db || degraded) {
        throw new ContractError(503, 'storage_unavailable', lastError ?? 'Cap YT 本地存储当前不可用');
      }
      const handle = db;
      const json = JSON.stringify(config);
      let inTx = false;
      try {
        handle.exec('BEGIN IMMEDIATE');
        inTx = true;
        const existing = handle.prepare('SELECT revision FROM cap_yt_alert_config WHERE id = 1').get() as
          | { revision: number }
          | undefined;
        if (!existing) {
          if (expectedRevision !== 0) {
            throw new ContractError(409, 'stale_revision', '告警配置已在别处修改，请先载入最新设置');
          }
          handle.prepare(
            'INSERT INTO cap_yt_alert_config (id, revision, json, updated_at) VALUES (1, 1, ?, ?)',
          ).run(json, now);
          handle.exec('COMMIT');
          inTx = false;
          lastError = null;
          return { revision: 1, config: { ...config }, updatedAt: now };
        }
        if (existing.revision !== expectedRevision) {
          throw new ContractError(409, 'stale_revision', '告警配置已在别处修改，请先载入最新设置');
        }
        const nextRevision = existing.revision + 1;
        const res = handle.prepare(
          'UPDATE cap_yt_alert_config SET revision = ?, json = ?, updated_at = ? WHERE id = 1 AND revision = ?',
        ).run(nextRevision, json, now, expectedRevision);
        if (Number(res.changes ?? 0) !== 1) {
          throw new ContractError(409, 'stale_revision', '告警配置已在别处修改，请先载入最新设置');
        }
        handle.exec('COMMIT');
        inTx = false;
        lastError = null;
        return { revision: nextRevision, config: { ...config }, updatedAt: now };
      } catch (error) {
        if (inTx) {
          try { handle.exec('ROLLBACK'); } catch { /* ignore */ }
        }
        if (error instanceof ContractError) throw error;
        lastError = sanitizeCapYtError(error, '保存告警配置失败');
        throw new ContractError(503, 'storage_unavailable', lastError);
      }
    },
    getAlertStates(): Map<string, CapYtAlertRuleState> | null {
      const out = new Map<string, CapYtAlertRuleState>();
      if (!db || degraded || closed) return null;
      try {
        const rows = db.prepare(
          'SELECT rule_key, armed, last_triggered_at, last_value, meta, updated_at FROM cap_yt_alert_state',
        ).all() as Array<{
          rule_key: string;
          armed: number;
          last_triggered_at: number | null;
          last_value: number | null;
          meta: string | null;
          updated_at: number;
        }>;
        for (const r of rows) {
          if (typeof r.rule_key !== 'string' || !r.rule_key) continue;
          out.set(r.rule_key, {
            ruleKey: r.rule_key,
            armed: r.armed !== 0,
            lastTriggeredAt: typeof r.last_triggered_at === 'number' && Number.isFinite(r.last_triggered_at) ? r.last_triggered_at : null,
            lastValue: typeof r.last_value === 'number' && Number.isFinite(r.last_value) ? r.last_value : null,
            meta: typeof r.meta === 'string' ? r.meta : null,
            updatedAt: typeof r.updated_at === 'number' && Number.isFinite(r.updated_at) ? r.updated_at : 0,
          });
        }
      } catch (error) {
        lastError = sanitizeCapYtError(error, '读取告警状态失败');
        return null;
      }
      return out;
    },
    upsertAlertState(state: CapYtAlertRuleState): boolean {
      if (!db || degraded || closed) return false;
      try {
        const res = db.prepare(
          `INSERT INTO cap_yt_alert_state (rule_key, armed, last_triggered_at, last_value, meta, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(rule_key) DO UPDATE SET
             armed = excluded.armed,
             last_triggered_at = excluded.last_triggered_at,
             last_value = excluded.last_value,
             meta = excluded.meta,
             updated_at = excluded.updated_at`,
        ).run(
          state.ruleKey,
          state.armed ? 1 : 0,
          state.lastTriggeredAt,
          state.lastValue,
          state.meta,
          state.updatedAt,
        );
        return Number(res.changes) === 1;
      } catch (error) {
        lastError = sanitizeCapYtError(error, '更新告警状态失败');
        return false;
      }
    },
    appendAlertHistory(entry: Omit<CapYtAlertHistoryRow, 'id'>, keepLimit: number): CapYtAlertHistoryRow | null {
      if (!db || degraded || closed) return null;
      try {
        const res = db.prepare(
          `INSERT INTO cap_yt_alert_history (at, kind, severity, message, value, threshold, delivered)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          entry.at,
          entry.kind,
          entry.severity,
          entry.message,
          entry.value,
          entry.threshold,
          entry.delivered,
        );
        const id = Number(res.lastInsertRowid ?? 0);
        const safeKeep = Math.max(10, Math.min(500, Math.floor(keepLimit)));
        db.prepare(
          `DELETE FROM cap_yt_alert_history
           WHERE id NOT IN (SELECT id FROM cap_yt_alert_history ORDER BY id DESC LIMIT ?)`,
        ).run(safeKeep);
        return { id, ...entry };
      } catch (error) {
        lastError = sanitizeCapYtError(error, '写入告警历史失败');
        return null;
      }
    },
    listAlertHistory(limit: number): CapYtAlertHistoryRow[] {
      if (!db || degraded || closed) return [];
      const safeLimit = Math.max(1, Math.min(500, Math.floor(limit)));
      try {
        const rows = db.prepare(
          `SELECT id, at, kind, severity, message, value, threshold, delivered
           FROM cap_yt_alert_history
           ORDER BY id DESC
           LIMIT ?`,
        ).all(safeLimit) as Array<{
          id: number;
          at: number;
          kind: string;
          severity: string;
          message: string;
          value: number | null;
          threshold: number | null;
          delivered: string;
        }>;
        return rows
          .filter(r => typeof r.id === 'number' && typeof r.at === 'number' && typeof r.kind === 'string' && typeof r.message === 'string')
          .map(r => ({
            id: r.id,
            at: r.at,
            kind: r.kind as CapYtAlertKind,
            severity: (r.severity === 'critical' || r.severity === 'warning' || r.severity === 'info' || r.severity === 'recovery'
              ? r.severity
              : 'info') as CapYtAlertSeverity,
            message: r.message,
            value: typeof r.value === 'number' && Number.isFinite(r.value) ? r.value : null,
            threshold: typeof r.threshold === 'number' && Number.isFinite(r.threshold) ? r.threshold : null,
            delivered: (r.delivered === 'sent' || r.delivered === 'no_robot' || r.delivered === 'failed'
              ? r.delivered
              : 'no_robot') as CapYtAlertDelivered,
          }));
      } catch (error) {
        lastError = sanitizeCapYtError(error, '读取告警历史失败');
        return [];
      }
    },
    close() {
      if (closed) return;
      closed = true;
      if (checkpointTimer) clearInterval(checkpointTimer);
      try { db?.close(); } catch { /* ignore */ }
      db = null;
    },
  };
}
