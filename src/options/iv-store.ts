// Independent SQLite storage for Deribit IV monitoring (options-iv.sqlite):
//   - iv_snapshots: low-frequency (15m) term-structure & regime snapshots, 90d retention, L214 monotonic watermark
//   - iv_alert_config: optimistic-lock revisioned alert rules (L089), disabled by default
//   - iv_alert_state: cross-restart cooldown & hysteresis arming state
//   - iv_alert_history: latest 100 alert firings
// Kept completely separate from options.sqlite and executor-live.sqlite so rollback to v0.179.0 needs no migration.
import { ContractError, exactKeys } from '../contracts.ts';
import {
  expectSqliteEnum,
  expectSqliteNullableNumber,
  expectSqliteNumber,
  expectSqliteString,
  openManagedSqlite,
  queryRows,
  type SqliteRow,
} from '../core/sqlite-base.ts';
import { IV_CURRENCIES, type IvCurrency, type IvRegime } from './iv-math.ts';

const IV_ALERT_KINDS: readonly IvAlertHistoryRow['kind'][] = ['low_vol', 'high_vol', 'vol_spike', 'backwardation'];
const IV_ALERT_SEVERITIES: readonly IvAlertHistoryRow['severity'][] = ['info', 'warning'];
const IV_ALERT_DELIVERED: readonly IvAlertHistoryRow['delivered'][] = ['queued', 'log_only', 'failed'];
const IV_REGIMES: readonly IvRegime[] = ['low_vol_window', 'vol_spike', 'backwardation', 'iv_discount', 'neutral'];

const decodeAlertHistoryRow = (row: SqliteRow): IvAlertHistoryRow => ({
  id: expectSqliteNumber(row, 'id'),
  at: expectSqliteNumber(row, 'at'),
  currency: expectSqliteEnum(row, 'currency', IV_CURRENCIES),
  kind: expectSqliteEnum(row, 'kind', IV_ALERT_KINDS),
  severity: expectSqliteEnum(row, 'severity', IV_ALERT_SEVERITIES),
  message: expectSqliteString(row, 'message'),
  value: expectSqliteNullableNumber(row, 'value'),
  threshold: expectSqliteNullableNumber(row, 'threshold'),
  delivered: expectSqliteEnum(row, 'delivered', IV_ALERT_DELIVERED),
});

const decodeSnapshotRow = (row: SqliteRow): IvSnapshotRow => ({
  currency: expectSqliteEnum(row, 'currency', IV_CURRENCIES),
  at: expectSqliteNumber(row, 'at'),
  dvol: expectSqliteNullableNumber(row, 'dvol'),
  rv: expectSqliteNullableNumber(row, 'rv'),
  frontIv: expectSqliteNullableNumber(row, 'frontIv'),
  farIv: expectSqliteNullableNumber(row, 'farIv'),
  slope: expectSqliteNullableNumber(row, 'slope'),
  regime: expectSqliteEnum(row, 'regime', IV_REGIMES),
});

export const OPTIONS_IV_DATABASE = 'options-iv.sqlite';
const SNAPSHOT_MIN_GAP_MS = 15 * 60_000;
const SNAPSHOT_RETENTION_MS = 90 * 86_400_000;
const PRUNE_EVERY_MS = 60 * 60_000;
const MAX_HISTORY_ROWS = 100;

export interface IvAlertConfig {
  enabled: boolean;
  currencies: IvCurrency[];
  /** Trigger low-vol window alert when 365D DVOL percentile <= threshold (1-50, or null to disable). */
  lowPercentile365d: number | null;
  /** Optional absolute DVOL ceiling for low-vol alert (10-150, or null to disable). */
  lowDvolMax: number | null;
  /** Trigger high-vol alert when 365D DVOL percentile >= threshold (50-99, or null to disable). */
  highPercentile365d: number | null;
  /** Trigger vol-spike alert when 24h DVOL change >= threshold vol pts (2-100, or null to disable). */
  spike24hPts: number | null;
  /** Trigger backwardation alert when (far ATM IV - front ATM IV) <= threshold vol pts (-80 to -1, or null to disable). */
  backwardationSlopePts: number | null;
  /** Minimum minutes between repeated alerts of the same rule (5-10080). */
  cooldownMinutes: number;
  /** Hysteresis buffer (vol pts / percentile pts) before a cleared rule re-arms (0-30). */
  hysteresisPts: number;
}

export interface IvAlertConfigRecord {
  revision: number;
  config: IvAlertConfig;
  updatedAt: number | null;
}

export interface IvAlertRuleState {
  ruleKey: string;
  armed: boolean;
  lastTriggeredAt: number | null;
  lastValue: number | null;
  updatedAt: number;
}

export interface IvAlertHistoryRow {
  id: number;
  at: number;
  currency: IvCurrency;
  kind: 'low_vol' | 'high_vol' | 'vol_spike' | 'backwardation';
  severity: 'info' | 'warning';
  message: string;
  value: number | null;
  threshold: number | null;
  delivered: 'queued' | 'log_only' | 'failed';
}

export interface IvSnapshotRow {
  currency: IvCurrency;
  at: number;
  dvol: number | null;
  rv: number | null;
  frontIv: number | null;
  farIv: number | null;
  slope: number | null;
  regime: IvRegime;
}

export const DEFAULT_IV_ALERT_CONFIG: IvAlertConfig = {
  enabled: false,
  currencies: ['BTC', 'ETH'],
  lowPercentile365d: 20,
  lowDvolMax: null,
  highPercentile365d: 85,
  spike24hPts: 8,
  backwardationSlopePts: -5,
  cooldownMinutes: 240,
  hysteresisPts: 3,
};

function nullableBounded(value: unknown, min: number, max: number, label: string): number | null {
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw new ContractError(400, 'invalid_value', `${label}须为 ${min} 到 ${max} 的数字或留空`);
  }
  return Math.round(value * 100) / 100;
}

function requiredBounded(value: unknown, min: number, max: number, label: string, integer = false): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || (integer && !Number.isInteger(value)) || value < min || value > max) {
    throw new ContractError(400, 'invalid_value', `${label}须为 ${min} 到 ${max} 的${integer ? '整数' : '数字'}`);
  }
  return integer ? value : Math.round(value * 100) / 100;
}

export function parseIvAlertConfig(raw: unknown): IvAlertConfig {
  const input = exactKeys(raw, [
    'enabled', 'currencies', 'lowPercentile365d', 'lowDvolMax',
    'highPercentile365d', 'spike24hPts', 'backwardationSlopePts',
    'cooldownMinutes', 'hysteresisPts',
  ]);
  if (typeof input.enabled !== 'boolean') {
    throw new ContractError(400, 'invalid_value', 'enabled 须为 true 或 false');
  }
  if (!Array.isArray(input.currencies) || !input.currencies.length) {
    throw new ContractError(400, 'invalid_value', '监控币种至少选择 BTC 或 ETH 之一');
  }
  const seen = new Set<IvCurrency>();
  for (const item of input.currencies) {
    if (item !== 'BTC' && item !== 'ETH') {
      throw new ContractError(400, 'invalid_value', '监控币种仅支持 BTC、ETH');
    }
    seen.add(item);
  }
  const currencies = IV_CURRENCIES.filter(c => seen.has(c));
  const lowPercentile365d = nullableBounded(input.lowPercentile365d, 1, 50, '低波 365D 分位阈值');
  const lowDvolMax = nullableBounded(input.lowDvolMax, 10, 150, '低波 DVOL 上限');
  const highPercentile365d = nullableBounded(input.highPercentile365d, 50, 99, '高波 365D 分位阈值');
  if (lowPercentile365d !== null && highPercentile365d !== null && lowPercentile365d >= highPercentile365d) {
    throw new ContractError(400, 'invalid_value', '低波 365D 分位阈值须小于高波分位阈值');
  }
  const spike24hPts = nullableBounded(input.spike24hPts, 2, 100, '24h 飙升阈值');
  const backwardationSlopePts = nullableBounded(input.backwardationSlopePts, -80, -1, '期限倒挂阈值');
  const cooldownMinutes = requiredBounded(input.cooldownMinutes, 5, 10_080, '冷却时间（分钟）', true);
  const hysteresisPts = requiredBounded(input.hysteresisPts, 0, 30, '回差幅度');
  return {
    enabled: input.enabled,
    currencies,
    lowPercentile365d,
    lowDvolMax,
    highPercentile365d,
    spike24hPts,
    backwardationSlopePts,
    cooldownMinutes,
    hysteresisPts,
  };
}

export interface IvStore {
  getConfig(): IvAlertConfigRecord;
  saveConfig(next: IvAlertConfig, expectedRevision: number, at: number): IvAlertConfigRecord;
  getRuleStates(): Map<string, IvAlertRuleState>;
  saveRuleState(state: IvAlertRuleState): void;
  appendHistory(row: Omit<IvAlertHistoryRow, 'id'>): IvAlertHistoryRow;
  listHistory(limit?: number): IvAlertHistoryRow[];
  recordSnapshot(row: IvSnapshotRow, nowMs: number): boolean;
  lastSnapshotAt(currency: IvCurrency): number | null;
  listSnapshots(currency: IvCurrency, sinceMs: number, limit?: number): IvSnapshotRow[];
  close(): void;
}

export function openIvStore(file: string): IvStore {
  const managed = openManagedSqlite(file, {
    busyTimeoutMs: 2000,
    cacheSize: -256,
    initSql: `
      CREATE TABLE IF NOT EXISTS iv_snapshots (
        currency TEXT NOT NULL,
        at INTEGER NOT NULL,
        dvol REAL,
        rv REAL,
        front_iv REAL,
        far_iv REAL,
        slope REAL,
        regime TEXT NOT NULL,
        PRIMARY KEY (currency, at)
      );
      CREATE INDEX IF NOT EXISTS iv_snapshots_at ON iv_snapshots(at);
      CREATE TABLE IF NOT EXISTS iv_alert_config (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        revision INTEGER NOT NULL,
        json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS iv_alert_state (
        rule_key TEXT PRIMARY KEY,
        armed INTEGER NOT NULL,
        last_triggered_at INTEGER,
        last_value REAL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS iv_alert_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        at INTEGER NOT NULL,
        currency TEXT NOT NULL,
        kind TEXT NOT NULL,
        severity TEXT NOT NULL,
        message TEXT NOT NULL,
        value REAL,
        threshold REAL,
        delivered TEXT NOT NULL
      );
    `,
  });
  const { db } = managed;
  try {

    // L214: restore each currency's last recorded source timestamp before accepting any new snapshot.
    const watermarks = new Map<IvCurrency, number>();
    const watermarkRows = db.prepare('SELECT currency, MAX(at) AS lastAt FROM iv_snapshots GROUP BY currency').all() as { currency: string; lastAt: number | null }[];
    for (const row of watermarkRows) {
      if ((row.currency === 'BTC' || row.currency === 'ETH') && typeof row.lastAt === 'number' && Number.isSafeInteger(row.lastAt)) {
        watermarks.set(row.currency, row.lastAt);
      }
    }

    let lastPruneAt = 0;

    const readConfig = (): IvAlertConfigRecord => {
      const row = db.prepare('SELECT revision, json, updated_at AS updatedAt FROM iv_alert_config WHERE id = 1').get() as { revision: number; json: string; updatedAt: number } | undefined;
      if (!row) return { revision: 0, config: { ...DEFAULT_IV_ALERT_CONFIG, currencies: [...DEFAULT_IV_ALERT_CONFIG.currencies] }, updatedAt: null };
      try {
        const parsed = parseIvAlertConfig(JSON.parse(row.json));
        return { revision: row.revision, config: parsed, updatedAt: row.updatedAt };
      } catch {
        return { revision: row.revision, config: { ...DEFAULT_IV_ALERT_CONFIG, currencies: [...DEFAULT_IV_ALERT_CONFIG.currencies] }, updatedAt: row.updatedAt };
      }
    };

    const insertSnapshot = db.prepare(`
      INSERT OR IGNORE INTO iv_snapshots (currency, at, dvol, rv, front_iv, far_iv, slope, regime)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const pruneSnapshots = db.prepare('DELETE FROM iv_snapshots WHERE at < ?');
    const upsertState = db.prepare(`
      INSERT INTO iv_alert_state (rule_key, armed, last_triggered_at, last_value, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(rule_key) DO UPDATE SET
        armed = excluded.armed,
        last_triggered_at = excluded.last_triggered_at,
        last_value = excluded.last_value,
        updated_at = excluded.updated_at
    `);
    const insertHistory = db.prepare(`
      INSERT INTO iv_alert_history (at, currency, kind, severity, message, value, threshold, delivered)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const trimHistory = db.prepare(`
      DELETE FROM iv_alert_history WHERE id NOT IN (SELECT id FROM iv_alert_history ORDER BY id DESC LIMIT ?)
    `);
    const checkpointPassive = () => {
      const res = managed.checkpointPassive();
      if (res.ok && !res.skipped && res.busy === 0 && res.logFrames > 0 && res.checkpointedFrames === res.logFrames) {
        try {
          try { db.exec('PRAGMA busy_timeout = 0; PRAGMA wal_checkpoint(TRUNCATE);'); }
          finally { db.exec('PRAGMA busy_timeout = 2000;'); }
        } catch { /* best effort */ }
      }
      return res;
    };
    const checkpointTimer = file !== ':memory:' ? setInterval(() => { checkpointPassive(); }, 10 * 60_000) : null;
    checkpointTimer?.unref?.();

    return {
      getConfig: readConfig,
      saveConfig(next, expectedRevision, at) {
        const validated = parseIvAlertConfig(next);
        return managed.withImmediateTransaction(() => {
          const current = readConfig();
          if (expectedRevision !== current.revision) {
            throw new ContractError(409, 'stale_revision', '告警设置已被其他页面更新，请刷新后再保存');
          }
          const revision = current.revision + 1;
          const json = JSON.stringify(validated);
          if (current.revision === 0 && current.updatedAt === null) {
            db.prepare('INSERT INTO iv_alert_config (id, revision, json, updated_at) VALUES (1, ?, ?, ?)').run(revision, json, at);
          } else {
            const updated = db.prepare('UPDATE iv_alert_config SET revision = ?, json = ?, updated_at = ? WHERE id = 1 AND revision = ?').run(revision, json, at, expectedRevision);
            if (updated.changes !== 1) {
              throw new ContractError(409, 'stale_revision', '告警设置已被其他页面更新，请刷新后再保存');
            }
          }
          return { revision, config: validated, updatedAt: at };
        });
      },
      getRuleStates() {
        const rows = db.prepare('SELECT rule_key AS ruleKey, armed, last_triggered_at AS lastTriggeredAt, last_value AS lastValue, updated_at AS updatedAt FROM iv_alert_state').all() as {
          ruleKey: string; armed: number; lastTriggeredAt: number | null; lastValue: number | null; updatedAt: number;
        }[];
        const map = new Map<string, IvAlertRuleState>();
        for (const row of rows) {
          map.set(row.ruleKey, {
            ruleKey: row.ruleKey,
            armed: row.armed !== 0,
            lastTriggeredAt: row.lastTriggeredAt,
            lastValue: row.lastValue,
            updatedAt: row.updatedAt,
          });
        }
        return map;
      },
      saveRuleState(state) {
        upsertState.run(state.ruleKey, state.armed ? 1 : 0, state.lastTriggeredAt, state.lastValue, state.updatedAt);
      },
      appendHistory(row) {
        return managed.withImmediateTransaction(() => {
          const result = insertHistory.run(row.at, row.currency, row.kind, row.severity, row.message, row.value, row.threshold, row.delivered);
          trimHistory.run(MAX_HISTORY_ROWS);
          return { id: Number(result.lastInsertRowid), ...row };
        });
      },
      listHistory(limit = MAX_HISTORY_ROWS) {
        const cap = Math.max(1, Math.min(MAX_HISTORY_ROWS, Math.trunc(limit)));
        return queryRows(
          db.prepare(`
            SELECT id, at, currency, kind, severity, message, value, threshold, delivered
            FROM iv_alert_history ORDER BY id DESC LIMIT ?
          `),
          decodeAlertHistoryRow,
          cap,
        );
      },
      recordSnapshot(row, nowMs) {
        if (!Number.isSafeInteger(row.at) || row.at <= 0) return false;
        const last = watermarks.get(row.currency);
        // Strictly monotonic by source time (L214) and throttled to 15-minute buckets.
        if (last !== undefined && (row.at <= last || row.at - last < SNAPSHOT_MIN_GAP_MS)) return false;
        insertSnapshot.run(row.currency, row.at, row.dvol, row.rv, row.frontIv, row.farIv, row.slope, row.regime);
        watermarks.set(row.currency, row.at);
        if (nowMs - lastPruneAt >= PRUNE_EVERY_MS) {
          lastPruneAt = nowMs;
          const pruned = pruneSnapshots.run(nowMs - SNAPSHOT_RETENTION_MS);
          if (Number(pruned.changes) > 0) checkpointPassive();
        }
        return true;
      },
      lastSnapshotAt(currency) {
        return watermarks.get(currency) ?? null;
      },
      listSnapshots(currency, sinceMs, limit = 1000) {
        const cap = Math.max(1, Math.min(2000, Math.trunc(limit)));
        return queryRows(
          db.prepare(`
            SELECT currency, at, dvol, rv, front_iv AS frontIv, far_iv AS farIv, slope, regime
            FROM iv_snapshots WHERE currency = ? AND at >= ? ORDER BY at ASC LIMIT ?
          `),
          decodeSnapshotRow,
          currency,
          sinceMs,
          cap,
        );
      },
      close() {
        if (checkpointTimer) clearInterval(checkpointTimer);
        managed.close();
      },
    };
  } catch (error) {
    managed.close();
    throw error;
  }
}
