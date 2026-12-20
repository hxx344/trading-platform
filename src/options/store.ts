// The options module's durable state: one JSON document in its own database (options.sqlite), written whole on every
// change, as the workbench writes engine_state.json atomically. The main database is untouched, so rolling back to a
// version without the module needs no migration. A document that does not parse, has another version or belongs to
// another Bybit account refuses start. G2b adds two tables beside the document: the fills ledger (every execution of the
// service's own orders, uncapped) and the 收益 samples (append-only); an older version does not read them.
import { DatabaseSync } from 'node:sqlite';
import type { ExecutionRecord } from './account.ts';
import type { Sample } from './performance.ts';
import { openDomainRequestJournal } from '../service/domain-request-journal.ts';

export const OPTIONS_STATE_VERSION = 1;

export interface OptionsStore {
  load(): unknown | null;
  save(document: unknown, writeRequest?: () => void): void;
  requests: ReturnType<typeof openDomainRequestJournal>;
  saveRfqEvidence(linkId: string, evidence: unknown): void;
  insertRfqEvidence(linkId: string, evidence: unknown): void;
  hasRfqEvidence(linkId: string): boolean;
  readRfqEvidence(linkId: string): unknown | null;
  scheduleStopPending(): boolean;
  markScheduleStopped(): void;
  clearScheduleStop(): void;
  /** Inserts or replaces ledger rows by execution id, all in one transaction. */
  saveExecutions(records: readonly ExecutionRecord[]): void;
  executions(): ExecutionRecord[];
  addSample(groupId: string, sample: Sample): void;
  archiveSamples(groupId: string, samples: Sample[]): void;
  samples(): Map<string, Sample[]>;
  close(): void;
}

export function openOptionsStore(file: string): OptionsStore {
  const db = new DatabaseSync(file);
  let requests: OptionsStore['requests'];
  try {
    const mode = (db.prepare('PRAGMA journal_mode=WAL').get() as { journal_mode: string }).journal_mode;
    if (mode !== 'wal') throw new Error(`期权状态库未能进入 WAL 模式：${mode}`);
    db.exec('PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000; PRAGMA journal_size_limit=4194304; PRAGMA cache_size=-256; PRAGMA temp_store=FILE; CREATE TABLE IF NOT EXISTS state (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL, json TEXT NOT NULL, updated_at INTEGER NOT NULL); '
      + 'CREATE TABLE IF NOT EXISTS executions (exec_id TEXT PRIMARY KEY, exec_time INTEGER NOT NULL, json TEXT NOT NULL); '
      + 'CREATE INDEX IF NOT EXISTS executions_time ON executions(exec_time, exec_id); '
      + 'CREATE TABLE IF NOT EXISTS samples (group_id TEXT NOT NULL, time INTEGER NOT NULL, pnl TEXT NOT NULL, PRIMARY KEY (group_id, time))');
    const columns = db.prepare('PRAGMA table_info(samples)').all();
    if (!columns.some(row => row.name === 'archived_gap')) db.exec('ALTER TABLE samples ADD COLUMN archived_gap INTEGER');
    db.exec('CREATE TABLE IF NOT EXISTS rfq_evidence (link_id TEXT PRIMARY KEY, json TEXT NOT NULL); '
      + 'CREATE TABLE IF NOT EXISTS options_schedule_stop (id INTEGER PRIMARY KEY CHECK (id = 1))');
    requests = openDomainRequestJournal(db);
  } catch (error) { db.close(); throw error; }
  const read = db.prepare('SELECT version, json FROM state WHERE id = 1');
  const write = db.prepare('INSERT INTO state (id, version, json, updated_at) VALUES (1, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET version = excluded.version, json = excluded.json, updated_at = excluded.updated_at');
  const writeRfq = db.prepare('INSERT INTO rfq_evidence (link_id, json) VALUES (?, ?) ON CONFLICT(link_id) DO UPDATE SET json = excluded.json');
  const insertRfq = db.prepare('INSERT INTO rfq_evidence (link_id, json) VALUES (?, ?)');
  const readRfq = db.prepare('SELECT json FROM rfq_evidence WHERE link_id = ?');
  const readScheduleStop = db.prepare('SELECT id FROM options_schedule_stop WHERE id = 1');
  const markScheduleStopped = db.prepare('INSERT OR IGNORE INTO options_schedule_stop VALUES (1)');
  const clearScheduleStop = db.prepare('DELETE FROM options_schedule_stop WHERE id = 1');
  const writeExecution = db.prepare('INSERT INTO executions (exec_id, exec_time, json) VALUES (?, ?, ?) ON CONFLICT(exec_id) DO UPDATE SET exec_time = excluded.exec_time, json = excluded.json');
  const readExecutions = db.prepare('SELECT json FROM executions ORDER BY exec_time, exec_id');
  const writeSample = db.prepare('INSERT OR REPLACE INTO samples (group_id, time, pnl) VALUES (?, ?, ?)');
  const clearSamples = db.prepare('DELETE FROM samples WHERE group_id = ?');
  const writeArchived = db.prepare('INSERT INTO samples (group_id, time, pnl, archived_gap) VALUES (?, ?, ?, ?)');
  const readSamples = db.prepare('SELECT group_id, time, pnl, archived_gap FROM samples ORDER BY group_id, time');
  let lastSavedStateJson: string | null = null;
  let closed = false;
  const checkpointTimer = file !== ':memory:' ? setInterval(() => {
    if (closed) return;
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
    load() {
      const row = read.get() as { version: number; json: string } | undefined;
      if (!row) return null;
      if (row.version !== OPTIONS_STATE_VERSION) throw new Error(`期权状态库版本 ${row.version} 不是本版本能读的 ${OPTIONS_STATE_VERSION}`);
      try {
        const parsed = JSON.parse(row.json);
        lastSavedStateJson = row.json;
        return parsed;
      } catch { throw new Error('期权状态库内容无法解析'); }
    },
    requests,
    scheduleStopPending: () => readScheduleStop.get() !== undefined,
    markScheduleStopped: () => { markScheduleStopped.run(); },
    clearScheduleStop: () => { clearScheduleStop.run(); },
    saveRfqEvidence(linkId, evidence) { writeRfq.run(linkId, JSON.stringify(evidence)); },
    insertRfqEvidence(linkId, evidence) { insertRfq.run(linkId, JSON.stringify(evidence)); },
    hasRfqEvidence(linkId) { return readRfq.get(linkId) !== undefined; },
    readRfqEvidence(linkId) {
      const row = readRfq.get(linkId) as { json: string } | undefined;
      return row ? JSON.parse(row.json) as unknown : null;
    },
    save(document, writeRequest) {
      const json = JSON.stringify(document);
      if (!writeRequest && lastSavedStateJson === json) return;
      const save = () => { write.run(OPTIONS_STATE_VERSION, json, Date.now()); };
      if (!writeRequest) { save(); lastSavedStateJson = json; return; }
      db.exec('BEGIN IMMEDIATE');
      try { save(); writeRequest(); db.exec('COMMIT'); lastSavedStateJson = json; }
      catch (error) { if (db.isTransaction) db.exec('ROLLBACK'); throw error; }
    },
    saveExecutions(records) {
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const record of records) writeExecution.run(record.execId, record.execTime, JSON.stringify(record));
        db.exec('COMMIT');
      } catch (error) { if (db.isTransaction) db.exec('ROLLBACK'); throw error; }
    },
    executions() {
      return (readExecutions.all() as { json: string }[]).map(row => { try { return JSON.parse(row.json) as ExecutionRecord; } catch { throw new Error('期权成交台账内容无法解析'); } });
    },
    addSample(groupId, sample) { writeSample.run(groupId, sample.time, sample.pnl); },
    archiveSamples(groupId, retained) {
      db.exec('BEGIN IMMEDIATE');
      try {
        clearSamples.run(groupId);
        for (const sample of retained) writeArchived.run(groupId, sample.time, sample.pnl, Number(sample.archiveGap === true));
        db.exec('COMMIT');
      } catch (error) { if (db.isTransaction) db.exec('ROLLBACK'); throw error; }
    },
    samples() {
      const result = new Map<string, Sample[]>();
      for (const row of readSamples.all() as { group_id: string; time: number; pnl: string; archived_gap: number | null }[]) {
        const list = result.get(row.group_id) ?? [];
        list.push({ time: Number(row.time), pnl: row.pnl, ...(row.archived_gap === null ? {} : { archiveGap: row.archived_gap !== 0 }) });
        result.set(row.group_id, list);
      }
      return result;
    },
    close() {
      if (closed) return;
      closed = true;
      if (checkpointTimer) clearInterval(checkpointTimer);
      db.close();
    },
  };
}
