// Dedicated SQLite store for Bybit options AI proposals (options-ai.sqlite), completely isolated from options.sqlite
// and config.json so rolling back to v0.190.0 needs zero config or schema migration.
import { DatabaseSync } from 'node:sqlite';
import { ContractError } from '../contracts.ts';
import {
  DEFAULT_AI_SETTINGS,
  emptyAiMemory,
  okAiAuth,
  type AiAuthStatus,
  type AiMemory,
  type AiProposalRecord,
  type AiRunRecord,
  type AiSettings,
} from './ai-schema.ts';

export const OPTIONS_AI_DATABASE = 'options-ai.sqlite';
const MAX_PROPOSALS = 100;
const MAX_RUNS = 50;
const MAX_MEMORY_BYTES = 8 * 1024;
const MAX_MEMORY_RECENT = 5;

export interface AiNotifyState {
  lastFingerprint: string | null;
  lastAt: number | null;
  lastAuthAlertEpisode: number;
}

export interface OptionsAiStore {
  readonly available: boolean;
  readonly error: string | null;
  loadSettings(fallbackQty?: string): { revision: number; settings: AiSettings };
  saveSettings(settings: AiSettings, expectedRevision: number, at: number): { revision: number; settings: AiSettings };
  forceDisableSchedule(at: number): void;
  saveProposal(record: AiProposalRecord, options?: { supersedeOthers?: boolean }): void;
  getProposal(id: string): AiProposalRecord | null;
  listProposals(limit?: number): AiProposalRecord[];
  latestActiveProposal(limit: number): AiProposalRecord | null;
  supersedeActive(exceptId: string | null): void;
  loadMemory(): AiMemory;
  saveMemory(memory: AiMemory, at: number): void;
  saveRun(record: AiRunRecord): void;
  listRuns(limit?: number): AiRunRecord[];
  loadAuthStatus(): AiAuthStatus;
  saveAuthStatus(status: AiAuthStatus): void;
  loadNotifyState(): AiNotifyState;
  saveNotifyState(state: AiNotifyState): void;
  close(): void;
}

function fitMemory(memory: AiMemory): AiMemory {
  const copy: AiMemory = {
    updatedAt: memory.updatedAt,
    lastThesis: memory.lastThesis ? memory.lastThesis.slice(0, 1200) : null,
    lastTakeProfit: memory.lastTakeProfit ? memory.lastTakeProfit.slice(0, 500) : null,
    lastInvalidation: memory.lastInvalidation ? memory.lastInvalidation.slice(0, 500) : null,
    recent: memory.recent.slice(0, MAX_MEMORY_RECENT),
  };
  while (Buffer.byteLength(JSON.stringify(copy), 'utf8') > MAX_MEMORY_BYTES && copy.recent.length > 0) {
    copy.recent = copy.recent.slice(0, -1);
  }
  if (Buffer.byteLength(JSON.stringify(copy), 'utf8') > MAX_MEMORY_BYTES) {
    copy.lastThesis = copy.lastThesis ? copy.lastThesis.slice(0, 600) : null;
    copy.lastTakeProfit = copy.lastTakeProfit ? copy.lastTakeProfit.slice(0, 300) : null;
    copy.lastInvalidation = copy.lastInvalidation ? copy.lastInvalidation.slice(0, 300) : null;
  }
  return copy;
}

/** Opens options-ai.sqlite; a failure degrades AI persistence to read-only/503 without blocking the options engine. */
export function openOptionsAiStore(file: string, { defaultQty = DEFAULT_AI_SETTINGS.defaultQty, log = (_line: string) => undefined }: { defaultQty?: string; log?: (line: string) => void } = {}): OptionsAiStore {
  const initialSettings = (qty = defaultQty): AiSettings => ({ ...DEFAULT_AI_SETTINGS, defaultQty: qty });
  let db: DatabaseSync | null = null;
  let openError: string | null = null;
  try {
    db = new DatabaseSync(file);
    db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=5000; PRAGMA journal_size_limit=4194304; PRAGMA cache_size=-256; PRAGMA temp_store=FILE;
      CREATE TABLE IF NOT EXISTS ai_config (id INTEGER PRIMARY KEY CHECK (id = 1), revision INTEGER NOT NULL, json TEXT NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS ai_proposals (id TEXT PRIMARY KEY, created_at INTEGER NOT NULL, status TEXT NOT NULL, action TEXT NOT NULL, fingerprint TEXT NOT NULL, json TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS ai_proposals_created ON ai_proposals(created_at DESC, id DESC);
      CREATE TABLE IF NOT EXISTS ai_memory (id INTEGER PRIMARY KEY CHECK (id = 1), json TEXT NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS ai_runs (id TEXT PRIMARY KEY, started_at INTEGER NOT NULL, finished_at INTEGER, status TEXT NOT NULL, json TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS ai_runs_started ON ai_runs(started_at DESC, id DESC);
      CREATE TABLE IF NOT EXISTS ai_meta (key TEXT PRIMARY KEY, json TEXT NOT NULL);`);
  } catch (failure) {
    try { db?.close(); } catch { /* best effort */ }
    db = null;
    openError = `options-ai.sqlite 无法打开，AI 提案持久化不可用：${failure instanceof Error ? failure.message.slice(0, 200) : String(failure)}`;
    log(openError);
  }

  const requireDb = (): DatabaseSync => {
    if (!db) throw new ContractError(503, 'ai_store_unavailable', openError ?? 'AI 提案存储不可用');
    return db;
  };

  const readConfigStmt = db?.prepare('SELECT revision, json FROM ai_config WHERE id = 1');
  const writeConfigStmt = db?.prepare('INSERT INTO ai_config (id, revision, json, updated_at) VALUES (1, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET revision = excluded.revision, json = excluded.json, updated_at = excluded.updated_at');
  const saveProposalStmt = db?.prepare('INSERT INTO ai_proposals (id, created_at, status, action, fingerprint, json) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET status = excluded.status, action = excluded.action, fingerprint = excluded.fingerprint, json = excluded.json');
  const getProposalStmt = db?.prepare('SELECT json FROM ai_proposals WHERE id = ?');
  const listProposalsStmt = db?.prepare('SELECT json FROM ai_proposals ORDER BY created_at DESC, id DESC LIMIT ?');
  // Same bounded window as the AI tab, without deserializing its entire history for the navigation.
  const latestActiveStmt = db?.prepare(`SELECT json FROM (
    SELECT status, json FROM ai_proposals ORDER BY created_at DESC, id DESC LIMIT ?
  ) WHERE status = 'active' LIMIT 1`);
  const pruneProposalsStmt = db?.prepare('DELETE FROM ai_proposals WHERE id NOT IN (SELECT id FROM ai_proposals ORDER BY created_at DESC, id DESC LIMIT ?)');
  const readActiveStmt = db?.prepare("SELECT id, json FROM ai_proposals WHERE status = 'active'");
  const readMemoryStmt = db?.prepare('SELECT json FROM ai_memory WHERE id = 1');
  const writeMemoryStmt = db?.prepare('INSERT INTO ai_memory (id, json, updated_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at');
  const saveRunStmt = db?.prepare('INSERT INTO ai_runs (id, started_at, finished_at, status, json) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET finished_at = excluded.finished_at, status = excluded.status, json = excluded.json');
  const listRunsStmt = db?.prepare('SELECT json FROM ai_runs ORDER BY started_at DESC, id DESC LIMIT ?');
  const pruneRunsStmt = db?.prepare('DELETE FROM ai_runs WHERE id NOT IN (SELECT id FROM ai_runs ORDER BY started_at DESC, id DESC LIMIT ?)');
  const readMetaStmt = db?.prepare('SELECT json FROM ai_meta WHERE key = ?');
  const writeMetaStmt = db?.prepare('INSERT INTO ai_meta (key, json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET json = excluded.json');

  const safeParse = <T>(text: string, fallback: T): T => {
    try { return JSON.parse(text) as T; } catch { return fallback; }
  };

  const loadSettings = (fallbackQty = defaultQty): { revision: number; settings: AiSettings } => {
    if (!db || !readConfigStmt) return { revision: 0, settings: initialSettings(fallbackQty) };
    const row = readConfigStmt.get() as { revision: number; json: string } | undefined;
    if (!row) return { revision: 0, settings: initialSettings(fallbackQty) };
    const parsed = safeParse<Partial<AiSettings>>(row.json, {});
    return { revision: Number(row.revision) || 0, settings: { ...initialSettings(fallbackQty), ...parsed } };
  };

  let closed = false;
  const checkpointTimer = db && file !== ':memory:' ? setInterval(() => {
    if (closed || !db) return;
    try {
      const row = db.prepare('PRAGMA wal_checkpoint(PASSIVE)').get() as { busy?: number; log?: number; checkpointed?: number } | undefined;
      if (row && Number(row.busy) === 0 && Number(row.log) > 0 && Number(row.checkpointed) === Number(row.log)) {
        try { db.exec('PRAGMA busy_timeout = 0; PRAGMA wal_checkpoint(TRUNCATE);'); }
        finally { db.exec('PRAGMA busy_timeout = 5000;'); }
      }
    } catch { /* best effort */ }
  }, 10 * 60_000) : null;
  checkpointTimer?.unref?.();

  return {
    get available() { return db !== null; },
    get error() { return openError; },
    loadSettings,
    saveSettings(settings, expectedRevision, at) {
      const conn = requireDb();
      conn.exec('BEGIN IMMEDIATE');
      try {
        const current = loadSettings();
        if (current.revision !== expectedRevision) {
          throw new ContractError(409, 'config_changed', 'AI 提案设置已被其他会话修改，请刷新后再保存');
        }
        const nextRevision = current.revision + 1;
        writeConfigStmt!.run(nextRevision, JSON.stringify(settings), at);
        conn.exec('COMMIT');
        return { revision: nextRevision, settings };
      } catch (error) {
        if (conn.isTransaction) conn.exec('ROLLBACK');
        throw error;
      }
    },
    forceDisableSchedule(at) {
      if (!db) return;
      db.exec('BEGIN IMMEDIATE');
      try {
        const current = loadSettings();
        if (current.settings.enabled) {
          writeConfigStmt!.run(current.revision + 1, JSON.stringify({ ...current.settings, enabled: false }), at);
        }
        db.exec('COMMIT');
      } catch (error) {
        if (db.isTransaction) db.exec('ROLLBACK');
        throw error;
      }
    },
    saveProposal(record, options) {
      const conn = requireDb();
      conn.exec('BEGIN IMMEDIATE');
      try {
        if (options?.supersedeOthers && readActiveStmt && saveProposalStmt) {
          for (const row of readActiveStmt.all() as { id: string; json: string }[]) {
            if (row.id === record.id) continue;
            const prev = safeParse<AiProposalRecord | null>(row.json, null);
            if (!prev) continue;
            const updated: AiProposalRecord = { ...prev, status: 'superseded' };
            saveProposalStmt.run(updated.id, updated.createdAt, updated.status, updated.output.action, updated.fingerprint, JSON.stringify(updated));
          }
        }
        saveProposalStmt!.run(record.id, record.createdAt, record.status, record.output.action, record.fingerprint, JSON.stringify(record));
        pruneProposalsStmt!.run(MAX_PROPOSALS);
        conn.exec('COMMIT');
      } catch (error) {
        if (conn.isTransaction) conn.exec('ROLLBACK');
        throw error;
      }
    },
    getProposal(id) {
      if (!db || !getProposalStmt) return null;
      const row = getProposalStmt.get(id) as { json: string } | undefined;
      return row ? safeParse<AiProposalRecord | null>(row.json, null) : null;
    },
    latestActiveProposal(limit) {
      const row = latestActiveStmt?.get(limit) as { json: string } | undefined;
      const proposal = row ? safeParse<AiProposalRecord | null>(row.json, null) : null;
      return proposal?.status === 'active' ? proposal : null;
    },
    listProposals(limit = 20) {
      if (!db || !listProposalsStmt) return [];
      const rows = listProposalsStmt.all(Math.max(1, Math.min(MAX_PROPOSALS, limit))) as { json: string }[];
      return rows.map(row => safeParse<AiProposalRecord | null>(row.json, null)).filter((item): item is AiProposalRecord => item !== null);
    },
    supersedeActive(exceptId) {
      if (!db || !readActiveStmt || !saveProposalStmt) return;
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const row of readActiveStmt.all() as { id: string; json: string }[]) {
          if (row.id === exceptId) continue;
          const record = safeParse<AiProposalRecord | null>(row.json, null);
          if (!record) continue;
          const updated: AiProposalRecord = { ...record, status: 'superseded' };
          saveProposalStmt.run(updated.id, updated.createdAt, updated.status, updated.output.action, updated.fingerprint, JSON.stringify(updated));
        }
        db.exec('COMMIT');
      } catch (error) {
        if (db.isTransaction) db.exec('ROLLBACK');
        throw error;
      }
    },
    loadMemory() {
      if (!db || !readMemoryStmt) return emptyAiMemory();
      const row = readMemoryStmt.get() as { json: string } | undefined;
      if (!row) return emptyAiMemory();
      const parsed = safeParse<Partial<AiMemory>>(row.json, {});
      return { ...emptyAiMemory(), ...parsed, recent: Array.isArray(parsed.recent) ? parsed.recent.slice(0, MAX_MEMORY_RECENT) : [] };
    },
    saveMemory(memory, at) {
      const conn = requireDb();
      const bounded = fitMemory(memory);
      writeMemoryStmt!.run(JSON.stringify(bounded), at);
    },
    saveRun(record) {
      if (!db || !saveRunStmt || !pruneRunsStmt) return;
      db.exec('BEGIN IMMEDIATE');
      try {
        saveRunStmt.run(record.id, record.startedAt, record.finishedAt, record.status, JSON.stringify(record));
        pruneRunsStmt.run(MAX_RUNS);
        db.exec('COMMIT');
      } catch (error) {
        if (db.isTransaction) db.exec('ROLLBACK');
        throw error;
      }
    },
    listRuns(limit = 15) {
      if (!db || !listRunsStmt) return [];
      const rows = listRunsStmt.all(Math.max(1, Math.min(MAX_RUNS, limit))) as { json: string }[];
      return rows.map(row => safeParse<AiRunRecord | null>(row.json, null)).filter((item): item is AiRunRecord => item !== null);
    },
    loadAuthStatus() {
      if (!db || !readMetaStmt) return okAiAuth();
      const row = readMetaStmt.get('auth') as { json: string } | undefined;
      if (!row) return okAiAuth();
      return { ...okAiAuth(), ...safeParse<Partial<AiAuthStatus>>(row.json, {}) };
    },
    saveAuthStatus(status) {
      if (!db || !writeMetaStmt) return;
      writeMetaStmt.run('auth', JSON.stringify(status));
    },
    loadNotifyState() {
      const defaults: AiNotifyState = { lastFingerprint: null, lastAt: null, lastAuthAlertEpisode: 0 };
      if (!db || !readMetaStmt) return defaults;
      const row = readMetaStmt.get('notify') as { json: string } | undefined;
      if (!row) return defaults;
      return { ...defaults, ...safeParse<Partial<AiNotifyState>>(row.json, {}) };
    },
    saveNotifyState(state) {
      if (!db || !writeMetaStmt) return;
      writeMetaStmt.run('notify', JSON.stringify(state));
    },
    close() {
      if (closed) return;
      closed = true;
      if (checkpointTimer) clearInterval(checkpointTimer);
      try { db?.close(); } catch { /* best effort */ }
      db = null;
    },
  };
}
