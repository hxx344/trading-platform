// The H2 balance settings (docs/hynix.md 7.4) in hynix.sqlite beside the main database; an older version never opens it.
import { DatabaseSync } from 'node:sqlite';
import {
  DEFAULT_BALANCE_SETTINGS,
  DEFAULT_BALANCE_THRESHOLDS,
  parseBalanceAlert,
  parseBalanceSettingsPatch,
  parseBalanceThresholds,
  type BalanceSettings,
  type BalanceThresholds,
} from './balance.ts';

export const HYNIX_DATABASE = 'hynix.sqlite';
export const HYNIX_SCHEMA_VERSION = 1;
const BALANCE_KEY = 'balance';
const ALERT_KEY = 'balance-alert';

function openDatabase(file: string): DatabaseSync {
  const db = new DatabaseSync(file);
  try {
    const mode = (db.prepare('PRAGMA journal_mode=WAL').get() as { journal_mode: string }).journal_mode;
    if (mode !== 'wal') throw new Error(`未能进入 WAL 模式：${mode}`);
    const version = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
    if (version > HYNIX_SCHEMA_VERSION) throw new Error(`库版本 ${version} 比本版本能读的 ${HYNIX_SCHEMA_VERSION} 新`);
    db.exec('PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000; PRAGMA cache_size=-256; PRAGMA temp_store=FILE; CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, json TEXT NOT NULL)');
    const columns = (db.prepare('PRAGMA table_info(settings)').all() as { name: string }[]).map(column => column.name).join(',');
    if (columns !== 'key,json') throw new Error(`settings 表结构不符：${columns}`);
    db.exec(`PRAGMA user_version=${HYNIX_SCHEMA_VERSION}`);
  } catch (error) { db.close(); throw error; }
  return db;
}

/**
 * Opens the store and reads the saved settings (the defaults before any save). Thresholds stay in `key = 'balance'` with
 * the original 3 fields so rolling back to v0.194.1 still reads them cleanly; the alert switch lives in its own row
 * `key = 'balance-alert'`. A saved value that no longer parses leaves its default in effect with `invalid` naming why,
 * and the next save of that part overwrites it; a file or table that is wrong throws.
 */
export function createBalanceStore(file: string) {
  const db = openDatabase(file);
  let thresholds: BalanceThresholds = { ...DEFAULT_BALANCE_THRESHOLDS };
  let alertEnabled = DEFAULT_BALANCE_SETTINGS.alertEnabled;
  let balanceInvalid: string | null = null;
  let alertInvalid: string | null = null;
  try {
    const read = db.prepare('SELECT json FROM settings WHERE key = ?');
    const row = read.get(BALANCE_KEY) as { json: string } | undefined;
    if (row) {
      try { thresholds = parseBalanceThresholds(JSON.parse(row.json)); }
      catch (error) { balanceInvalid = `已保存的设置无效，暂按默认值；重新保存即可覆盖（${error instanceof Error ? error.message.slice(0, 120) : String(error)}）`; }
    }
    const alertRow = read.get(ALERT_KEY) as { json: string } | undefined;
    if (alertRow) {
      try { alertEnabled = parseBalanceAlert(JSON.parse(alertRow.json)); }
      catch (error) { alertInvalid = `已保存的失衡告警开关无效，暂按开启；重新切换即可覆盖（${error instanceof Error ? error.message.slice(0, 120) : String(error)}）`; }
    }
  } catch (error) { db.close(); throw error; }
  const write = db.prepare('INSERT INTO settings (key, json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET json = excluded.json');
  const invalid = (): string | null => [balanceInvalid, alertInvalid].filter(Boolean).join('；') || null;
  return {
    settings: (): BalanceSettings => ({ ...thresholds, alertEnabled }),
    invalid,
    save(body: unknown): BalanceSettings {
      const patch = parseBalanceSettingsPatch(body);
      db.exec('BEGIN IMMEDIATE');
      try {
        if (patch.thresholds) write.run(BALANCE_KEY, JSON.stringify(patch.thresholds));
        if (patch.alertEnabled !== undefined) write.run(ALERT_KEY, JSON.stringify({ enabled: patch.alertEnabled }));
        db.exec('COMMIT');
      } catch (error) {
        try { db.exec('ROLLBACK'); } catch { /* rollback best effort */ }
        throw error;
      }
      if (patch.thresholds) { thresholds = patch.thresholds; balanceInvalid = null; }
      if (patch.alertEnabled !== undefined) { alertEnabled = patch.alertEnabled; alertInvalid = null; }
      return { ...thresholds, alertEnabled };
    },
    close: () => db.close(),
  };
}
export type BalanceStore = ReturnType<typeof createBalanceStore>;
