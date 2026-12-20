// Dedicated SQLite store for platform-wide daily AI reports (daily-report.sqlite), isolated from executor-live.sqlite
// and config.json so rolling back to v0.207.0 requires zero schema or config migration.
import type { DatabaseSync } from 'node:sqlite';
import { ContractError } from '../contracts.ts';
import { openManagedSqlite, withImmediateTransaction, type ManagedSqlite } from '../core/sqlite-base.ts';
import {
  DEFAULT_DAILY_REPORT_SETTINGS,
  emptyDailyReportMemory,
  emptyScheduleState,
  isValidCalendarDate,
  okDailyReportAuth,
  type DailyReportAuthStatus,
  type DailyReportMemory,
  type DailyReportMetricsSnapshot,
  type DailyReportRecord,
  type DailyReportRunRecord,
  type DailyReportScheduleState,
  type DailyReportSettings,
  type DailyReportTrackedItem,
} from './schema.ts';

export const DAILY_REPORT_DATABASE = 'daily-report.sqlite';
const MAX_REPORTS = 90;
const MAX_RUNS = 60;
export const MAX_MEMORY_BYTES = 8 * 1024;
const MAX_MEMORY_DAYS = 7;
const MAX_TRACKED_ITEMS = 16;

export interface DailyReportNotifyState {
  lastAuthAlertEpisode: number;
}

export interface DailyReportStore {
  readonly available: boolean;
  readonly error: string | null;
  loadSettings(): { revision: number; settings: DailyReportSettings };
  saveSettings(settings: DailyReportSettings, expectedRevision: number, at: number): { revision: number; settings: DailyReportSettings };
  forceDisableSchedule(at: number): void;
  saveReport(record: DailyReportRecord): void;
  getReport(id: string): DailyReportRecord | null;
  listReports(limit?: number): DailyReportRecord[];
  loadMemory(): DailyReportMemory;
  saveMemory(memory: DailyReportMemory, at: number): void;
  saveRun(record: DailyReportRunRecord): void;
  listRuns(limit?: number): DailyReportRunRecord[];
  loadAuthStatus(): DailyReportAuthStatus;
  saveAuthStatus(status: DailyReportAuthStatus): void;
  loadScheduleState(): DailyReportScheduleState;
  saveScheduleState(state: DailyReportScheduleState): void;
  loadNotifyState(): DailyReportNotifyState;
  saveNotifyState(state: DailyReportNotifyState): void;
  close(): void;
}

const SNAPSHOT_ALLOWED_KEYS = [
  'netWorth', 'positions', 'system', 'dualLeg', 'options',
  'dex', 'mev', 'apyx', 'fundingbook', 'market',
  'crossEx', 'exdivArb', 'capYt', 'fundingArb', 'tokenRegime', 'crowdsec',
] as const;

function sanitizeSnapshot(raw: unknown): DailyReportMetricsSnapshot | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.reportDate !== 'string' || !isValidCalendarDate(obj.reportDate)) return null;
  const clean: DailyReportMetricsSnapshot = { reportDate: obj.reportDate };
  const assignSection = <K extends (typeof SNAPSHOT_ALLOWED_KEYS)[number]>(key: K): void => {
    const val = obj[key];
    if (val && typeof val === 'object' && !Array.isArray(val)) {
      clean[key] = val as DailyReportMetricsSnapshot[K];
    }
  };
  for (const key of SNAPSHOT_ALLOWED_KEYS) assignSection(key);
  return clean;
}

function sanitizeTrackedItems(raw: unknown): DailyReportTrackedItem[] {
  if (!Array.isArray(raw)) return [];
  const out: DailyReportTrackedItem[] = [];
  for (const item of raw.slice(0, MAX_TRACKED_ITEMS)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    if (typeof obj.key !== 'string' || !obj.key || typeof obj.title !== 'string' || !obj.title) continue;
    if (obj.source !== 'system' && obj.source !== 'action') continue;
    if (obj.severity !== 'high' && obj.severity !== 'medium' && obj.severity !== 'low') continue;
    if (typeof obj.firstSeenDate !== 'string' || !isValidCalendarDate(obj.firstSeenDate)) continue;
    if (typeof obj.lastSeenDate !== 'string' || !isValidCalendarDate(obj.lastSeenDate)) continue;
    const cooldown = typeof obj.cooldownUntilDate === 'string' && isValidCalendarDate(obj.cooldownUntilDate)
      ? obj.cooldownUntilDate
      : undefined;
    out.push({
      key: obj.key.slice(0, 48),
      source: obj.source,
      title: obj.title.slice(0, 80),
      severity: obj.severity,
      firstSeenDate: obj.firstSeenDate,
      lastSeenDate: obj.lastSeenDate,
      ...(typeof obj.lastSeenAt === 'number' && Number.isSafeInteger(obj.lastSeenAt) && obj.lastSeenAt > 0
        ? { lastSeenAt: obj.lastSeenAt } : {}),
      daysOpen: typeof obj.daysOpen === 'number' && Number.isFinite(obj.daysOpen) && obj.daysOpen >= 1 ? Math.floor(obj.daysOpen) : 1,
      remindCount: typeof obj.remindCount === 'number' && Number.isFinite(obj.remindCount) && obj.remindCount >= 1 ? Math.floor(obj.remindCount) : 1,
      ...(typeof obj.lastMetric === 'string' && obj.lastMetric ? { lastMetric: obj.lastMetric.slice(0, 48) } : {}),
      ...(typeof obj.lastMagnitude === 'number' && Number.isFinite(obj.lastMagnitude) ? { lastMagnitude: obj.lastMagnitude } : {}),
      ...(cooldown ? { cooldownUntilDate: cooldown } : {}),
    });
  }
  return out;
}

function fitMemory(memory: DailyReportMemory): DailyReportMemory {
  const copy: DailyReportMemory = {
    updatedAt: memory.updatedAt,
    lastReportDate: memory.lastReportDate,
    lastOverallStatus: memory.lastOverallStatus,
    lastHeadline: memory.lastHeadline ? memory.lastHeadline.slice(0, 140) : null,
    openRisks: memory.openRisks.slice(0, 8).map(item => item.slice(0, 200)),
    openActions: memory.openActions.slice(0, 8).map(item => item.slice(0, 200)),
    recentDays: memory.recentDays.slice(0, MAX_MEMORY_DAYS).map(day => ({
      ...day,
      headline: day.headline.slice(0, 120),
    })),
    metricsSnapshot: sanitizeSnapshot(memory.metricsSnapshot),
    prevDayMetricsSnapshot: sanitizeSnapshot(memory.prevDayMetricsSnapshot),
    trackedItems: sanitizeTrackedItems(memory.trackedItems),
  };
  const byteSize = () => Buffer.byteLength(JSON.stringify(copy), 'utf8');

  // Tier 1: trim oldest recentDays down to 2 entries
  while (byteSize() > MAX_MEMORY_BYTES && copy.recentDays.length > 2) {
    copy.recentDays = copy.recentDays.slice(0, -1);
  }
  // Tier 2: trim legacy text arrays (openActions / openRisks)
  while (byteSize() > MAX_MEMORY_BYTES && copy.openActions.length > 0) {
    copy.openActions = copy.openActions.slice(0, -1);
  }
  while (byteSize() > MAX_MEMORY_BYTES && copy.openRisks.length > 0) {
    copy.openRisks = copy.openRisks.slice(0, -1);
  }
  // Tier 3: drop previous-day backup snapshot before losing current baseline
  if (byteSize() > MAX_MEMORY_BYTES && copy.prevDayMetricsSnapshot) {
    copy.prevDayMetricsSnapshot = null;
  }
  // Tier 4: drop cooldown/action tracked items first, then oldest system tracked items
  while (byteSize() > MAX_MEMORY_BYTES && copy.trackedItems.length > 0) {
    const cooldownIdx = copy.trackedItems.findIndex(item => item.source === 'action' && item.cooldownUntilDate);
    if (cooldownIdx >= 0) {
      copy.trackedItems.splice(cooldownIdx, 1);
      continue;
    }
    const actionIdx = copy.trackedItems.findIndex(item => item.source === 'action');
    if (actionIdx >= 0) {
      copy.trackedItems.splice(actionIdx, 1);
      continue;
    }
    copy.trackedItems = copy.trackedItems.slice(0, -1);
  }
  // Tier 5: drop non-netWorth sub-blocks of metricsSnapshot while preserving netWorth baseline
  if (byteSize() > MAX_MEMORY_BYTES && copy.metricsSnapshot) {
    const dropOrder: (keyof DailyReportMetricsSnapshot)[] = [
      'crowdsec', 'tokenRegime', 'fundingArb', 'market', 'fundingbook', 'capYt', 'mev', 'exdivArb', 'crossEx', 'apyx', 'options', 'dualLeg', 'dex', 'positions', 'system',
    ];
    for (const key of dropOrder) {
      if (byteSize() <= MAX_MEMORY_BYTES) break;
      delete copy.metricsSnapshot[key];
    }
  }
  while (byteSize() > MAX_MEMORY_BYTES && copy.recentDays.length > 0) {
    copy.recentDays = copy.recentDays.slice(0, -1);
  }
  if (byteSize() > MAX_MEMORY_BYTES) {
    copy.metricsSnapshot = null;
  }
  return copy;
}

/** Opens daily-report.sqlite; failures degrade persistence to 503 without impacting trading services. */
export function openDailyReportStore(
  file: string,
  { log = (_line: string) => undefined }: { log?: (line: string) => void } = {},
): DailyReportStore {
  let managed: ManagedSqlite | null = null;
  let db: DatabaseSync | null = null;
  let openError: string | null = null;
  let readConfigStmt: ReturnType<DatabaseSync['prepare']> | undefined;
  let writeConfigStmt: ReturnType<DatabaseSync['prepare']> | undefined;
  let saveReportStmt: ReturnType<DatabaseSync['prepare']> | undefined;
  let getReportStmt: ReturnType<DatabaseSync['prepare']> | undefined;
  let listReportsStmt: ReturnType<DatabaseSync['prepare']> | undefined;
  let pruneReportsStmt: ReturnType<DatabaseSync['prepare']> | undefined;
  let readMemoryStmt: ReturnType<DatabaseSync['prepare']> | undefined;
  let writeMemoryStmt: ReturnType<DatabaseSync['prepare']> | undefined;
  let saveRunStmt: ReturnType<DatabaseSync['prepare']> | undefined;
  let listRunsStmt: ReturnType<DatabaseSync['prepare']> | undefined;
  let pruneRunsStmt: ReturnType<DatabaseSync['prepare']> | undefined;
  let readMetaStmt: ReturnType<DatabaseSync['prepare']> | undefined;
  let writeMetaStmt: ReturnType<DatabaseSync['prepare']> | undefined;
  try {
    managed = openManagedSqlite(file, {
      busyTimeoutMs: 5000,
      cacheSize: -256,
      initSql: `
        CREATE TABLE IF NOT EXISTS dr_config (id INTEGER PRIMARY KEY CHECK (id = 1), revision INTEGER NOT NULL, json TEXT NOT NULL, updated_at INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS dr_reports (id TEXT PRIMARY KEY, report_date TEXT NOT NULL, created_at INTEGER NOT NULL, status TEXT NOT NULL, delivery_status TEXT NOT NULL, json TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS dr_reports_created ON dr_reports(created_at DESC, id DESC);
        CREATE TABLE IF NOT EXISTS dr_memory (id INTEGER PRIMARY KEY CHECK (id = 1), json TEXT NOT NULL, updated_at INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS dr_runs (id TEXT PRIMARY KEY, started_at INTEGER NOT NULL, finished_at INTEGER, status TEXT NOT NULL, json TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS dr_runs_started ON dr_runs(started_at DESC, id DESC);
        CREATE TABLE IF NOT EXISTS dr_meta (key TEXT PRIMARY KEY, json TEXT NOT NULL);
      `,
    });
    db = managed.db;
    readConfigStmt = db.prepare('SELECT revision, json FROM dr_config WHERE id = 1');
    writeConfigStmt = db.prepare('INSERT INTO dr_config (id, revision, json, updated_at) VALUES (1, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET revision = excluded.revision, json = excluded.json, updated_at = excluded.updated_at');
    saveReportStmt = db.prepare('INSERT INTO dr_reports (id, report_date, created_at, status, delivery_status, json) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET status = excluded.status, delivery_status = excluded.delivery_status, json = excluded.json');
    getReportStmt = db.prepare('SELECT json FROM dr_reports WHERE id = ?');
    listReportsStmt = db.prepare('SELECT json FROM dr_reports ORDER BY created_at DESC, id DESC LIMIT ?');
    pruneReportsStmt = db.prepare('DELETE FROM dr_reports WHERE id NOT IN (SELECT id FROM dr_reports ORDER BY created_at DESC, id DESC LIMIT ?)');
    readMemoryStmt = db.prepare('SELECT json FROM dr_memory WHERE id = 1');
    writeMemoryStmt = db.prepare('INSERT INTO dr_memory (id, json, updated_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at');
    saveRunStmt = db.prepare('INSERT INTO dr_runs (id, started_at, finished_at, status, json) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET finished_at = excluded.finished_at, status = excluded.status, json = excluded.json');
    listRunsStmt = db.prepare('SELECT json FROM dr_runs ORDER BY started_at DESC, id DESC LIMIT ?');
    pruneRunsStmt = db.prepare('DELETE FROM dr_runs WHERE id NOT IN (SELECT id FROM dr_runs ORDER BY started_at DESC, id DESC LIMIT ?)');
    readMetaStmt = db.prepare('SELECT json FROM dr_meta WHERE key = ?');
    writeMetaStmt = db.prepare('INSERT INTO dr_meta (key, json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET json = excluded.json');
  } catch (failure) {
    managed?.close();
    managed = null;
    db = null;
    readConfigStmt = undefined;
    writeConfigStmt = undefined;
    saveReportStmt = undefined;
    getReportStmt = undefined;
    listReportsStmt = undefined;
    pruneReportsStmt = undefined;
    readMemoryStmt = undefined;
    writeMemoryStmt = undefined;
    saveRunStmt = undefined;
    listRunsStmt = undefined;
    pruneRunsStmt = undefined;
    readMetaStmt = undefined;
    writeMetaStmt = undefined;
    openError = `daily-report.sqlite 无法打开，每日汇报持久化不可用：${failure instanceof Error ? failure.message.slice(0, 200) : String(failure)}`;
    log(openError);
  }

  const requireDb = (): DatabaseSync => {
    if (!db) throw new ContractError(503, 'daily_report_store_unavailable', openError ?? '每日汇报存储不可用');
    return db;
  };

  const parseObject = <T extends object>(text: string, fallback: T): T => {
    try {
      const parsed: unknown = JSON.parse(text);
      return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as T) : fallback;
    } catch {
      return fallback;
    }
  };

  const parseObjectOrNull = <T extends object>(text: string): T | null => {
    try {
      const parsed: unknown = JSON.parse(text);
      return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as T) : null;
    } catch {
      return null;
    }
  };

  const clampLimit = (limit: number, max: number, fallback: number): number =>
    Number.isFinite(limit) ? Math.max(1, Math.min(max, Math.trunc(limit))) : fallback;

  const loadSettings = (): { revision: number; settings: DailyReportSettings } => {
    if (!db || !readConfigStmt) return { revision: 0, settings: { ...DEFAULT_DAILY_REPORT_SETTINGS } };
    const row = readConfigStmt.get() as { revision: number; json: string } | undefined;
    if (!row) return { revision: 0, settings: { ...DEFAULT_DAILY_REPORT_SETTINGS } };
    const parsed = parseObject<Partial<DailyReportSettings>>(row.json, {});
    return { revision: Number(row.revision) || 0, settings: { ...DEFAULT_DAILY_REPORT_SETTINGS, ...parsed } };
  };

  return {
    get available() { return db !== null; },
    get error() { return openError; },
    loadSettings,
    saveSettings(settings, expectedRevision, at) {
      const conn = requireDb();
      return withImmediateTransaction(conn, () => {
        const current = loadSettings();
        if (current.revision !== expectedRevision) {
          throw new ContractError(409, 'config_changed', '每日汇报设置已被其他会话修改，请刷新后再保存');
        }
        const nextRevision = current.revision + 1;
        writeConfigStmt!.run(nextRevision, JSON.stringify(settings), at);
        return { revision: nextRevision, settings };
      });
    },
    forceDisableSchedule(at) {
      if (!db || !writeConfigStmt) return;
      withImmediateTransaction(db, () => {
        const current = loadSettings();
        if (current.settings.enabled) {
          writeConfigStmt!.run(current.revision + 1, JSON.stringify({ ...current.settings, enabled: false }), at);
        }
      });
    },
    saveReport(record) {
      const conn = requireDb();
      withImmediateTransaction(conn, () => {
        saveReportStmt!.run(
          record.id,
          record.reportDate,
          record.createdAt,
          record.output.overallStatus,
          record.deliveryStatus,
          JSON.stringify(record),
        );
        pruneReportsStmt!.run(MAX_REPORTS);
      });
    },
    getReport(id) {
      if (!db || !getReportStmt) return null;
      const row = getReportStmt.get(id) as { json: string } | undefined;
      return row ? parseObjectOrNull<DailyReportRecord>(row.json) : null;
    },
    listReports(limit = 30) {
      if (!db || !listReportsStmt) return [];
      const rows = listReportsStmt.all(clampLimit(limit, MAX_REPORTS, 30)) as { json: string }[];
      return rows.map(row => parseObjectOrNull<DailyReportRecord>(row.json)).filter((item): item is DailyReportRecord => item !== null);
    },
    loadMemory() {
      if (!db || !readMemoryStmt) return emptyDailyReportMemory();
      const row = readMemoryStmt.get() as { json: string } | undefined;
      if (!row) return emptyDailyReportMemory();
      const parsed = parseObject<Partial<DailyReportMemory>>(row.json, {});
      return {
        ...emptyDailyReportMemory(),
        ...parsed,
        openRisks: Array.isArray(parsed.openRisks) ? parsed.openRisks.slice(0, 8) : [],
        openActions: Array.isArray(parsed.openActions) ? parsed.openActions.slice(0, 8) : [],
        recentDays: Array.isArray(parsed.recentDays) ? parsed.recentDays.slice(0, MAX_MEMORY_DAYS) : [],
        metricsSnapshot: sanitizeSnapshot(parsed.metricsSnapshot),
        prevDayMetricsSnapshot: sanitizeSnapshot(parsed.prevDayMetricsSnapshot),
        trackedItems: sanitizeTrackedItems(parsed.trackedItems),
      };
    },
    saveMemory(memory, at) {
      const conn = requireDb();
      const bounded = fitMemory(memory);
      writeMemoryStmt!.run(JSON.stringify(bounded), at);
    },
    saveRun(record) {
      if (!db || !saveRunStmt || !pruneRunsStmt) return;
      withImmediateTransaction(db, () => {
        saveRunStmt!.run(record.id, record.startedAt, record.finishedAt, record.status, JSON.stringify(record));
        pruneRunsStmt!.run(MAX_RUNS);
      });
    },
    listRuns(limit = 20) {
      if (!db || !listRunsStmt) return [];
      const rows = listRunsStmt.all(clampLimit(limit, MAX_RUNS, 20)) as { json: string }[];
      return rows.map(row => parseObjectOrNull<DailyReportRunRecord>(row.json)).filter((item): item is DailyReportRunRecord => item !== null);
    },
    loadAuthStatus() {
      if (!db || !readMetaStmt) return okDailyReportAuth();
      const row = readMetaStmt.get('auth') as { json: string } | undefined;
      if (!row) return okDailyReportAuth();
      return { ...okDailyReportAuth(), ...parseObject<Partial<DailyReportAuthStatus>>(row.json, {}) };
    },
    saveAuthStatus(status) {
      if (!db || !writeMetaStmt) return;
      writeMetaStmt.run('auth', JSON.stringify(status));
    },
    loadScheduleState() {
      if (!db || !readMetaStmt) return emptyScheduleState();
      const row = readMetaStmt.get('schedule') as { json: string } | undefined;
      if (!row) return emptyScheduleState();
      return { ...emptyScheduleState(), ...parseObject<Partial<DailyReportScheduleState>>(row.json, {}) };
    },
    saveScheduleState(state) {
      if (!db || !writeMetaStmt) return;
      writeMetaStmt.run('schedule', JSON.stringify(state));
    },
    loadNotifyState() {
      const defaults: DailyReportNotifyState = { lastAuthAlertEpisode: 0 };
      if (!db || !readMetaStmt) return defaults;
      const row = readMetaStmt.get('notify') as { json: string } | undefined;
      if (!row) return defaults;
      return { ...defaults, ...parseObject<Partial<DailyReportNotifyState>>(row.json, {}) };
    },
    saveNotifyState(state) {
      if (!db || !writeMetaStmt) return;
      writeMetaStmt.run('notify', JSON.stringify(state));
    },
    close() {
      managed?.close();
      managed = null;
      db = null;
    },
  };
}
