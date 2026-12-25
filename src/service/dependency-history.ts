// The dependency incidents of health-watch.ts, kept across restarts for the page's timeline (docs/observability.md
// 2.1). The file is a database of its own (dependency-history.sqlite): the executor's database keeps
// its schema, an older release ignores the file, and losing it loses only this history. Nothing here posts, retries,
// trades or ends an alert; it only records what the health watch saw and what it queued.
//
// Writes are batched in memory and committed once per health tick. A failed commit is logged and kept for the next tick,
// never thrown into the watch: the in-memory incidents and their Feishu posts carry on as before.
import { randomBytes } from 'node:crypto';
import { basename, dirname } from 'node:path';
import type { StatementSync } from 'node:sqlite';
import {
  expectSqliteEnum,
  expectSqliteNullableEnum,
  expectSqliteNullableNumber,
  expectSqliteNullableString,
  expectSqliteNumber,
  expectSqliteString,
  openManagedSqlite,
  queryRows,
  type SqliteRow,
} from '../core/sqlite-base.ts';
import { redactDiagnostic } from '../redact-diagnostic.ts';
import { dependencyBands, type DependencyBands } from './dependency-bands.ts';

export const DEPENDENCY_HISTORY_FILE = 'dependency-history.sqlite';
export const HISTORY_RETENTION_MS = 7 * 24 * 3_600_000;
export const HISTORY_MAX_EVENTS = 5_000;
export const HISTORY_MAX_RUNS = 1_000;
export const HISTORY_PAGE_DEFAULT = 50;
export const HISTORY_PAGE_MAX = 100;
export const HISTORY_RANGES: Readonly<Record<string, number>> = Object.freeze({ '1h': 3_600_000, '6h': 6 * 3_600_000, '24h': 24 * 3_600_000, '7d': HISTORY_RETENTION_MS });
export const HISTORY_MAX_NOTICES = 20_000;
const PRUNE_EVERY_MS = 3_600_000;
const MAX_EVIDENCE = 300;
// Only this process writes the file; a short wait keeps a stray lock from holding the health tick.
const BUSY_TIMEOUT_MS = 200;
// While the file cannot be written, closed episodes and notices wait in memory up to these counts (oldest dropped).
const MAX_UNWRITTEN_CLOSED = 1_000;
const MAX_UNWRITTEN_NOTICES = 2_000;
const MAX_PENDING_RESTART = 500;

export type NoticeKind = 'alert' | 'repeat' | 'recovery' | 'late-recovery';
export type EndReason = 'handoff' | 'forgotten' | 'restart';
const NOTICE_KINDS: readonly NoticeKind[] = ['alert', 'repeat', 'recovery', 'late-recovery'];
const END_REASONS: readonly EndReason[] = ['handoff', 'forgotten', 'restart'];

/** What health-watch.ts tells the history; every call only touches memory, flush() writes. */
export interface IncidentRecorder {
  problem(key: string, title: string, subject: string, problem: string, since: number, at: number): void;
  healthy(key: string, at: number): void;
  notice(key: string, kind: NoticeKind, at: number, outboxId: number | null): void;
  closed(key: string, at: number, reason: 'handoff' | 'forgotten'): void;
  flush(at: number): void;
}

interface Episode {
  id: string; key: string; title: string; subject: string; detectedAt: number; lastEvidenceAt: number; evidence: string; observations: number;
  recoveredAt: number | null; firstRecoveredAt: number | null; relapses: number; alerted: boolean;
  closedAt: number | null; endReason: EndReason | null; priorId: string | null;
}
interface NoticeRow { eventId: string; kind: NoticeKind; queuedAt: number; outboxId: number | null }
interface EventRow {
  id: string; run_id: string; dep_key: string; title: string; subject: string; detected_at: number; last_evidence_at: number; evidence: string; observations: number;
  recovered_at: number | null; first_recovered_at: number | null; relapses: number; alerted: number; closed_at: number | null; end_reason: EndReason | null;
  prior_id: string | null; continued_by: string | null; healthy_seen_at: number | null; unknown_from: number | null; last_at: number;
}
interface RunRow { run_id: string; started_at: number; last_seen_at: number | null; stopped_at: number | null }

const lastActivity = (e: Episode) => Math.max(e.lastEvidenceAt, e.recoveredAt ?? 0, e.closedAt ?? 0);

/** The current run's not-yet-committed episodes participate in the same ordering and cursor as SQLite. */
function pendingRow(e: Episode, runId: string): EventRow {
  return {
    id: e.id, run_id: runId, dep_key: e.key, title: e.title, subject: e.subject, detected_at: e.detectedAt,
    last_evidence_at: e.lastEvidenceAt, evidence: e.evidence, observations: e.observations, recovered_at: e.recoveredAt,
    first_recovered_at: e.firstRecoveredAt, relapses: e.relapses, alerted: e.alerted ? 1 : 0,
    closed_at: e.closedAt, end_reason: e.endReason, prior_id: e.priorId, last_at: lastActivity(e),
    continued_by: null, healthy_seen_at: null, unknown_from: null,
  };
}

export interface Delivery { sentAt: number | null; attempts: number; lastError: string | null; nextAt: number }
export type DeliveryState = 'sent' | 'pending' | 'retrying' | 'log-only' | 'unknown';
export interface NoticeView { kind: NoticeKind; queuedAt: number; outboxId: number | null; delivery: DeliveryState; deliveredAt: number | null; attempts: number | null; lastError: string | null; nextAt: number | null }
/**
 * open: the problem is still seen. recovered-pending: the recovery was seen, its post not yet handed to the queue.
 * recovered: seen to end. unknown: the process stopped before it saw an end. unwatched: what it watched was switched off.
 */
export type EventState = 'open' | 'recovered-pending' | 'recovered' | 'unknown' | 'unwatched';
export interface EventView {
  id: string; key: string; title: string; subject: string; runId: string;
  detectedAt: number; lastEvidenceAt: number; evidence: string; observations: number;
  state: EventState; recoveredAt: number | null; firstRecoveredAt: number | null; relapses: number;
  /** final: detected to recovered. ongoing: detected to now. at-least: detected to the last evidence, the end is unknown. */
  durationMs: number; durationKind: 'final' | 'ongoing' | 'at-least';
  alerted: boolean; closedAt: number | null; endReason: EndReason | null; priorId: string | null;
  /** Set when the process stopped while the event was open: from the last sample of that process to the next start. */
  restart: { unknownFrom: number; unknownTo: number | null; stoppedCleanly: boolean; healthySeenAt: number | null; continuedBy: string | null } | null;
  notices: NoticeView[];
}
export interface GapView { from: number; to: number; stoppedCleanly: boolean }
export interface HistoryQuery { key?: string | null; from?: number | null; to?: number | null; range?: string | null; before?: string | null; limit?: number | null }
export interface HistoryPage {
  available: boolean; error: string | null; now: number; from: number; to: number; retentionMs: number;
  items: EventView[]; next: string | null; keys: { key: string; title: string; subject: string }[]; gaps: GapView[];
  run: { startedAt: number; lastSeenAt: number | null } | null;
  /** Full-range snapshot for the first page only. The detail cursor never changes its coverage. */
  bands?: DependencyBands;
  writes: { failing: boolean; since: number | null; lastError: string | null; unwritten: number; dropped: number };
}

const clip = (text: string, max = MAX_EVIDENCE) => text.length > max ? `${text.slice(0, max)}…` : text;
const shown = (text: string) => clip(redactDiagnostic(text));
const reason = (error: unknown) => (error instanceof Error ? redactDiagnostic(error.message) : String(error)).slice(0, 200);
export const CURSOR = /^(\d{1,15})-([0-9a-f]{16})$/;

const decodeEventRow = (row: SqliteRow): EventRow => ({
  id: expectSqliteString(row, 'id'),
  run_id: expectSqliteString(row, 'run_id'),
  dep_key: expectSqliteString(row, 'dep_key'),
  title: expectSqliteString(row, 'title'),
  subject: expectSqliteString(row, 'subject'),
  detected_at: expectSqliteNumber(row, 'detected_at'),
  last_evidence_at: expectSqliteNumber(row, 'last_evidence_at'),
  evidence: expectSqliteString(row, 'evidence'),
  observations: expectSqliteNumber(row, 'observations'),
  recovered_at: expectSqliteNullableNumber(row, 'recovered_at'),
  first_recovered_at: expectSqliteNullableNumber(row, 'first_recovered_at'),
  relapses: expectSqliteNumber(row, 'relapses'),
  alerted: expectSqliteNumber(row, 'alerted'),
  closed_at: expectSqliteNullableNumber(row, 'closed_at'),
  end_reason: expectSqliteNullableEnum(row, 'end_reason', END_REASONS),
  prior_id: expectSqliteNullableString(row, 'prior_id'),
  continued_by: expectSqliteNullableString(row, 'continued_by'),
  healthy_seen_at: expectSqliteNullableNumber(row, 'healthy_seen_at'),
  unknown_from: expectSqliteNullableNumber(row, 'unknown_from'),
  last_at: expectSqliteNumber(row, 'last_at'),
});

const decodeRunRow = (row: SqliteRow): RunRow => ({
  run_id: expectSqliteString(row, 'run_id'),
  started_at: expectSqliteNumber(row, 'started_at'),
  last_seen_at: expectSqliteNullableNumber(row, 'last_seen_at'),
  stopped_at: expectSqliteNullableNumber(row, 'stopped_at'),
});

const decodeNoticeRow = (row: SqliteRow): NoticeRow => ({
  eventId: expectSqliteString(row, 'eventId'),
  kind: expectSqliteEnum(row, 'kind', NOTICE_KINDS),
  queuedAt: expectSqliteNumber(row, 'queuedAt'),
  outboxId: expectSqliteNullableNumber(row, 'outboxId'),
});

export function openDependencyHistory({ file, now = Date.now, log = line => process.stderr.write(`${line}\n`), delivery, unwatchedKeys }: {
  file: string; now?: () => number; log?: (line: string) => void;
  /** The outbox's delivery of queued posts by id (feishu.ts Notifier.delivery); an id it does not return is unknown. */
  delivery?: (ids: readonly number[]) => Map<number, Delivery>;
  /** Dependency keys intentionally not watched by this process; open/restart episodes for them converge to 'forgotten'. */
  unwatchedKeys?: readonly string[];
}) {
  const managed = openManagedSqlite(file, {
    busyTimeoutMs: BUSY_TIMEOUT_MS,
    cacheSize: -256,
    initSql: `
      CREATE TABLE IF NOT EXISTS dependency_runs (run_id TEXT PRIMARY KEY, started_at INTEGER NOT NULL, last_seen_at INTEGER, stopped_at INTEGER);
      CREATE INDEX IF NOT EXISTS dependency_runs_started ON dependency_runs(started_at);
      CREATE TABLE IF NOT EXISTS dependency_record_losses (run_id TEXT PRIMARY KEY, from_at INTEGER NOT NULL, to_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS dependency_events (id TEXT PRIMARY KEY, run_id TEXT NOT NULL, dep_key TEXT NOT NULL, title TEXT NOT NULL, subject TEXT NOT NULL,
        detected_at INTEGER NOT NULL, last_evidence_at INTEGER NOT NULL, evidence TEXT NOT NULL, observations INTEGER NOT NULL,
        recovered_at INTEGER, first_recovered_at INTEGER, relapses INTEGER NOT NULL DEFAULT 0, alerted INTEGER NOT NULL DEFAULT 0,
        closed_at INTEGER, end_reason TEXT, prior_id TEXT, continued_by TEXT, healthy_seen_at INTEGER, unknown_from INTEGER, last_at INTEGER NOT NULL);
      DROP INDEX IF EXISTS dependency_events_episode;
      CREATE INDEX IF NOT EXISTS dependency_events_detected ON dependency_events(detected_at, id);
      CREATE INDEX IF NOT EXISTS dependency_events_key ON dependency_events(dep_key, detected_at);
      CREATE INDEX IF NOT EXISTS dependency_events_last ON dependency_events(last_at);
      CREATE TABLE IF NOT EXISTS dependency_notices (event_id TEXT NOT NULL, kind TEXT NOT NULL, queued_at INTEGER NOT NULL, outbox_id INTEGER,
        PRIMARY KEY (event_id, kind, queued_at)) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS dependency_notices_queued ON dependency_notices(queued_at);
    `,
  });
  const { db } = managed;
  const runId = randomBytes(8).toString('hex');
  const startedAt = now();
  const pendingRestart = new Map<string, string[]>();
  try {
    managed.withImmediateTransaction(() => {
      // Whatever the last process left open ended with it: neither recovered nor still down, but not observed since.
      db.prepare(`UPDATE dependency_events SET end_reason = 'restart',
          unknown_from = COALESCE((SELECT COALESCE(r.last_seen_at, r.started_at) FROM dependency_runs r WHERE r.run_id = dependency_events.run_id), last_at)
        WHERE end_reason IS NULL AND run_id != ?`).run(runId);
      const cleanUnwatched = [...new Set((unwatchedKeys ?? []).filter(key => typeof key === 'string' && key.length > 0))];
      if (cleanUnwatched.length) {
        // Converge episodes of disabled/external dependencies without fabricating a recovery timestamp.
        const placeholders = cleanUnwatched.map(() => '?').join(',');
        db.prepare(`UPDATE dependency_events
          SET end_reason = 'forgotten',
              closed_at = COALESCE(closed_at, ?),
              last_at = MAX(last_at, ?)
          WHERE dep_key IN (${placeholders})
            AND recovered_at IS NULL
            AND healthy_seen_at IS NULL
            AND continued_by IS NULL
            AND (end_reason IS NULL OR end_reason = 'restart')`).run(startedAt, startedAt, ...cleanUnwatched);
      }
      db.prepare('INSERT INTO dependency_runs(run_id, started_at) VALUES (?, ?)').run(runId, startedAt);
    });
    const waiting = db.prepare(`SELECT id, dep_key AS key FROM dependency_events WHERE end_reason = 'restart' AND recovered_at IS NULL AND healthy_seen_at IS NULL
      AND continued_by IS NULL ORDER BY detected_at DESC LIMIT ${MAX_PENDING_RESTART}`).all() as { id: string; key: string }[];
    for (const row of waiting) pendingRestart.set(row.key, [...pendingRestart.get(row.key) ?? [], row.id]);
  } catch (error) { managed.close(); throw error; }

  const open = new Map<string, Episode>();
  /** Episodes changed since the last commit (open or closed); closed ones leave once written. */
  const dirty = new Map<string, Episode>();
  // At most one per monitored key. Losing its closing update would leave a permanent open row.
  const committedOpen = new Set<string>();
  let notices: NoticeRow[] = [];
  const restartUpdates = new Map<string, { healthySeenAt?: number; continuedBy?: string }>();
  let failingSince: number | null = null, lastError: string | null = null, dropped = 0, pruneAt = 0, lastSeenAt: number | null = null, closed = false;
  let savedDrops = 0, lossStart = Infinity, lossEnd = -Infinity;
  // A single conservative interval per run survives a restart without changing the actual last sample.
  function recordLoss(from: number, to: number): void {
    dropped++;
    lossStart = Math.min(lossStart, from, to);
    lossEnd = Math.max(lossEnd, from + 1, to + 1);
  }

  const upsert = db.prepare(`INSERT INTO dependency_events(id, run_id, dep_key, title, subject, detected_at, last_evidence_at, evidence, observations, recovered_at,
      first_recovered_at, relapses, alerted, closed_at, end_reason, prior_id, last_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET title = excluded.title, subject = excluded.subject, last_evidence_at = excluded.last_evidence_at, evidence = excluded.evidence,
      observations = excluded.observations, recovered_at = excluded.recovered_at, first_recovered_at = excluded.first_recovered_at, relapses = excluded.relapses,
      alerted = excluded.alerted, closed_at = excluded.closed_at, end_reason = excluded.end_reason, last_at = excluded.last_at`);
  const insertNotice = db.prepare('INSERT OR IGNORE INTO dependency_notices(event_id, kind, queued_at, outbox_id) VALUES (?, ?, ?, ?)');
  const touchRun = db.prepare('UPDATE dependency_runs SET last_seen_at = ? WHERE run_id = ?');
  const setHealthy = db.prepare('UPDATE dependency_events SET healthy_seen_at = COALESCE(healthy_seen_at, ?) WHERE id = ?');
  const setContinued = db.prepare('UPDATE dependency_events SET continued_by = COALESCE(continued_by, ?) WHERE id = ?');
  const stmtCache = new Map<string, StatementSync>();
  const stmt = (sql: string): StatementSync => {
    let prepared = stmtCache.get(sql);
    if (!prepared) {
      prepared = db.prepare(sql);
      if (stmtCache.size < 64) stmtCache.set(sql, prepared);
    }
    return prepared;
  };

  const unwritten = () => dirty.size + notices.length + restartUpdates.size;
  const markDirty = (episode: Episode) => {
    dirty.set(episode.id, episode);
    const closedWaiting = [...dirty.values()].filter(item => item.endReason !== null);
    if (closedWaiting.length > MAX_UNWRITTEN_CLOSED) {
      const lost = closedWaiting.find(item => !committedOpen.has(item.id));
      if (!lost) return;
      dirty.delete(lost.id);
      recordLoss(lost.detectedAt, lastActivity(lost));
    }
  };

  function prune(at: number): void {
    const cutoff = at - HISTORY_RETENTION_MS;
    stmt('DELETE FROM dependency_events WHERE end_reason IS NOT NULL AND last_at < ?').run(cutoff);
    const { n } = stmt('SELECT COUNT(*) AS n FROM dependency_events').get() as { n: number };
    if (n > HISTORY_MAX_EVENTS) {
      stmt('DELETE FROM dependency_events WHERE id IN (SELECT id FROM dependency_events WHERE end_reason IS NOT NULL ORDER BY last_at, id LIMIT ?)').run(n - HISTORY_MAX_EVENTS);
    }
    // An event still open keeps its posts however old they are (a problem lasting past the retention keeps its alert);
    // over the count the posts of ended events go first.
    stmt(`DELETE FROM dependency_notices WHERE event_id NOT IN (SELECT id FROM dependency_events)
      OR (queued_at < ? AND event_id NOT IN (SELECT id FROM dependency_events WHERE end_reason IS NULL))`).run(cutoff);
    const notes = (stmt('SELECT COUNT(*) AS n FROM dependency_notices').get() as { n: number }).n;
    if (notes > HISTORY_MAX_NOTICES) {
      stmt(`DELETE FROM dependency_notices WHERE (event_id, kind, queued_at) IN (SELECT n.event_id, n.kind, n.queued_at FROM dependency_notices n
        JOIN dependency_events e ON e.id = n.event_id ORDER BY e.end_reason IS NULL, n.queued_at, n.event_id, n.kind LIMIT ?)`).run(notes - HISTORY_MAX_NOTICES);
    }
    stmt('DELETE FROM dependency_runs WHERE run_id != ? AND COALESCE(last_seen_at, started_at) < ?').run(runId, cutoff);
    const runs = (stmt('SELECT COUNT(*) AS n FROM dependency_runs').get() as { n: number }).n;
    if (runs > HISTORY_MAX_RUNS) {
      stmt('DELETE FROM dependency_runs WHERE run_id IN (SELECT run_id FROM dependency_runs WHERE run_id != ? ORDER BY rowid LIMIT ?)').run(runId, runs - HISTORY_MAX_RUNS);
    }
    stmt('DELETE FROM dependency_record_losses WHERE run_id NOT IN (SELECT run_id FROM dependency_runs)').run();
  }

  const recorder: IncidentRecorder = {
    problem(key, title, subject, problem, since, at) {
      let episode = open.get(key);
      if (!episode) {
        const prior = pendingRestart.get(key);
        episode = { id: randomBytes(8).toString('hex'), key, title, subject, detectedAt: Math.min(since, at), lastEvidenceAt: at, evidence: shown(problem), observations: 0,
          recoveredAt: null, firstRecoveredAt: null, relapses: 0, alerted: false, closedAt: null, endReason: null, priorId: prior?.[0] ?? null };
        if (prior) { for (const id of prior) restartUpdates.set(id, { ...restartUpdates.get(id), continuedBy: episode.id }); pendingRestart.delete(key); }
        open.set(key, episode);
      } else if (episode.recoveredAt !== null) {
        // Seen again before the recovery post was handed over: the same incident for the watch, so the same episode here.
        episode.relapses += 1;
        episode.recoveredAt = null;
      }
      episode.title = title; episode.subject = subject;
      episode.lastEvidenceAt = at; episode.evidence = shown(problem); episode.observations += 1;
      markDirty(episode);
    },
    healthy(key, at) {
      const episode = open.get(key);
      if (episode) {
        if (episode.recoveredAt === null) { episode.recoveredAt = at; episode.firstRecoveredAt ??= at; markDirty(episode); }
        return;
      }
      const prior = pendingRestart.get(key);
      if (!prior) return;
      // An upper bound only: it got better some time between the last process's last sample and now.
      for (const id of prior) restartUpdates.set(id, { ...restartUpdates.get(id), healthySeenAt: at });
      pendingRestart.delete(key);
    },
    notice(key, kind, at, outboxId) {
      const episode = open.get(key);
      if (!episode) return;
      if (kind === 'alert' || kind === 'late-recovery') { episode.alerted = true; markDirty(episode); }
      notices.push({ eventId: episode.id, kind, queuedAt: at, outboxId });
      if (notices.length > MAX_UNWRITTEN_NOTICES) {
        const lost = notices.shift()!;
        recordLoss(lost.queuedAt, lost.queuedAt);
      }
    },
    closed(key, at, why) {
      const episode = open.get(key);
      if (!episode) return;
      episode.closedAt = at; episode.endReason = why;
      open.delete(key);
      markDirty(episode);
    },
    flush(at) { persist(at, at); },
  };

  // Flushing on shutdown drains pending writes but does not count as another probe.
  function persist(at: number, sampleAt: number | null): void {
    if (closed) return;
    const episodes = [...dirty.values()], batch = notices, updates = [...restartUpdates];
    let didPrune = false;
    try {
      managed.withImmediateTransaction(() => {
        touchRun.run(sampleAt, runId);
        if (dropped > savedDrops) {
          stmt('INSERT OR REPLACE INTO dependency_record_losses(run_id, from_at, to_at) VALUES (?, ?, ?)').run(runId, lossStart, lossEnd);
        }
        for (const e of episodes) {
          upsert.run(e.id, runId, e.key, e.title, e.subject, e.detectedAt, e.lastEvidenceAt, e.evidence, e.observations, e.recoveredAt, e.firstRecoveredAt,
            e.relapses, e.alerted ? 1 : 0, e.closedAt, e.endReason, e.priorId, lastActivity(e));
        }
        for (const n of batch) insertNotice.run(n.eventId, n.kind, n.queuedAt, n.outboxId);
        for (const [id, update] of updates) {
          if (update.healthySeenAt !== undefined) setHealthy.run(update.healthySeenAt, id);
          if (update.continuedBy !== undefined) setContinued.run(update.continuedBy, id);
        }
        if (at >= pruneAt || at < pruneAt - PRUNE_EVERY_MS) { prune(at); pruneAt = at + PRUNE_EVERY_MS; didPrune = true; }
      });
    } catch (error) {
      lastError = reason(error);
      if (failingSince === null) { failingSince = at; log(`依赖故障历史写入失败，之后每轮重试（巡检与告警照常）：${lastError}`); }
      return;
    }
    if (didPrune) managed.checkpointPassive();
    lastSeenAt = sampleAt;
    savedDrops = dropped;
    if (failingSince !== null) log(`依赖故障历史已恢复写入，期间待写 ${unwritten()} 条${dropped ? `，丢弃 ${dropped} 条` : ''}`);
    failingSince = null; lastError = null;
    for (const e of episodes) {
      if (e.endReason === null) committedOpen.add(e.id);
      else committedOpen.delete(e.id);
      dirty.delete(e.id);
    }
    notices = notices.slice(batch.length);
    for (const [id] of updates) restartUpdates.delete(id);
  }

  function deliveries(ids: number[]): Map<number, Delivery> | null {
    if (!ids.length || !delivery) return new Map();
    try { return delivery(ids); } catch { return null; }
  }

  function query(input: HistoryQuery = {}): HistoryPage {
    const at = now();
    const limit = Math.min(HISTORY_PAGE_MAX, Math.max(1, Math.trunc(input.limit ?? HISTORY_PAGE_DEFAULT)));
    const span = input.range && Object.hasOwn(HISTORY_RANGES, input.range) ? HISTORY_RANGES[input.range]! : HISTORY_RETENTION_MS;
    const to = input.to ?? at, from = input.from ?? to - span;
    const cursor = input.before ? CURSOR.exec(input.before) : null;
    const where = ['detected_at <= ?', 'last_at >= ?'], params: (string | number)[] = [to, from];
    if (input.key) { where.push('dep_key = ?'); params.push(input.key); }
    if (cursor) { where.push('(detected_at < ? OR (detected_at = ? AND id < ?))'); params.push(Number(cursor[1]), Number(cursor[1]), cursor[2]!); }
    // An early probe can report a new incident or a relapse before the rest of the tick finishes.
    // Replace older copies before paging, including if their stored last_at is outside this window.
    const pending = [...dirty.values()].filter(e => (!input.key || input.key === e.key) && e.detectedAt <= to && lastActivity(e) >= from
      && (!cursor || e.detectedAt < Number(cursor[1]) || (e.detectedAt === Number(cursor[1]) && e.id < cursor[2]!)));
    const rows = queryRows(stmt(`SELECT * FROM dependency_events WHERE ${where.join(' AND ')} ORDER BY detected_at DESC, id DESC LIMIT ?`),
      decodeEventRow, ...params, limit + 1 + dirty.size).filter(row => !dirty.has(row.id));
    if (pending.length) {
      rows.push(...pending.map(e => pendingRow(e, runId)));
      rows.sort((a, b) => b.detected_at - a.detected_at || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
    }
    const page = rows.slice(0, limit);
    // In the order the processes started (rowid), not by their wall clock: a clock set back must not reorder the restarts.
    const runs = queryRows(stmt('SELECT run_id, started_at, last_seen_at, stopped_at FROM dependency_runs ORDER BY rowid'), decodeRunRow);
    const nextStart = new Map<string, number | null>(runs.map((run, index) => [run.run_id, runs[index + 1]?.started_at ?? null]));
    const runOf = new Map(runs.map(run => [run.run_id, run]));
    const noticeRows = page.length
      ? queryRows(
          stmt(`SELECT event_id AS eventId, kind, queued_at AS queuedAt, outbox_id AS outboxId FROM dependency_notices
      WHERE event_id IN (${page.map(() => '?').join(',')}) ORDER BY queued_at`),
          decodeNoticeRow,
          ...page.map(row => row.id),
        )
      : [];
    // Not yet written (the file failing): shown from memory so the page is not behind the watch.
    for (const n of notices) if (page.some(row => row.id === n.eventId) && !noticeRows.some(row => row.eventId === n.eventId && row.kind === n.kind && row.queuedAt === n.queuedAt)) noticeRows.push(n);
    const known = deliveries([...new Set(noticeRows.map(row => row.outboxId).filter((id): id is number => id !== null))]);
    const items = page.map(row => view(row, at, runOf, nextStart, noticeRows.filter(n => n.eventId === row.id), known));
    const keys = stmt('SELECT dep_key AS key, title, subject FROM dependency_events GROUP BY dep_key ORDER BY dep_key').all() as { key: string; title: string; subject: string }[];
    if (dirty.size) {
      const knownKeys = new Set(keys.map(entry => entry.key));
      for (const { key, title, subject } of dirty.values()) {
        if (knownKeys.has(key)) continue;
        keys.push({ key, title, subject });
        knownKeys.add(key);
      }
      keys.sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
    }
    const gaps: GapView[] = [];
    for (let index = 1; index < runs.length; index++) {
      const before = runs[index - 1]!, after = runs[index]!, gapFrom = before.last_seen_at ?? before.started_at;
      // A clock set back across the restart: the boundary is kept, its length is not known (shown as none).
      const gapTo = Math.max(gapFrom, after.started_at);
      if (gapTo >= from && gapFrom <= to) gaps.push({ from: gapFrom, to: gapTo, stoppedCleanly: before.stopped_at !== null });
    }
    const run = { startedAt, lastSeenAt };
    let bands: DependencyBands | undefined;
    if (!cursor && to > from && failingSince === null && dropped === savedDrops) {
      // A long incident starting on an older page can still reach the newest cell. Read only its
      // time bounds, with exactly the same range and dependency filter as the first page.
      const overview = rows.length <= limit ? null : queryRows(stmt(`SELECT id, dep_key, detected_at, recovered_at, last_evidence_at, last_at
        FROM dependency_events WHERE ${where.join(' AND ')} ORDER BY last_at DESC LIMIT ?`), row => ({
        id: expectSqliteString(row, 'id'), key: expectSqliteString(row, 'dep_key'), detectedAt: expectSqliteNumber(row, 'detected_at'),
        recoveredAt: expectSqliteNullableNumber(row, 'recovered_at'), lastEvidenceAt: expectSqliteNumber(row, 'last_evidence_at'),
        lastAt: expectSqliteNumber(row, 'last_at'),
      }), ...params, HISTORY_MAX_EVENTS + 1);
      // When count pruning may have discarded incidents, the earliest retained end is an
      // inclusive, uncertain boundary. Open incidents are exempt from pruning.
      let completeFrom = at - HISTORY_RETENTION_MS;
      if (expectSqliteNumber(stmt('SELECT COUNT(*) AS n FROM dependency_events').get()!, 'n') >= HISTORY_MAX_EVENTS) {
        const oldest = stmt('SELECT MIN(last_at) AS oldest FROM dependency_events WHERE end_reason IS NOT NULL').get()!;
        completeFrom = Math.max(completeFrom, (expectSqliteNullableNumber(oldest, 'oldest') ?? at) + 1);
      }
      // Between hourly prunes, omitted events cannot reach beyond the last projected end.
      if (overview && overview.length > HISTORY_MAX_EVENTS) completeFrom = Math.max(completeFrom, overview[HISTORY_MAX_EVENTS]!.lastAt + 1);
      const previous = runs.filter(r => r.run_id !== runId && r.started_at < to && r.last_seen_at !== null && r.last_seen_at > from)
        .map(r => ({ startedAt: r.started_at, lastSeenAt: Math.min(r.last_seen_at!, nextStart.get(r.run_id) ?? at) }));
      const losses = queryRows(stmt('SELECT from_at, to_at FROM dependency_record_losses WHERE from_at <= ? AND to_at > ?'),
        row => ({ from: expectSqliteNumber(row, 'from_at'), to: expectSqliteNumber(row, 'to_at') }), to, from);
      const events = overview ? [...overview.filter(event => !dirty.has(event.id)), ...pending] : items;
      bands = dependencyBands({ from, to, now: at }, run, previous, [...gaps, ...losses], events, completeFrom);
    }
    const last = page.at(-1);
    return {
      available: true, error: null, now: at, from, to, retentionMs: HISTORY_RETENTION_MS, items, next: rows.length > limit && last ? `${last.detected_at}-${last.id}` : null,
      keys, gaps: gaps.reverse(), run, bands,
      writes: { failing: failingSince !== null, since: failingSince, lastError, unwritten: unwritten(), dropped },
    };
  }

  function view(row: EventRow, at: number, runOf: Map<string, RunRow>, nextStart: Map<string, number | null>, rows: NoticeRow[], known: Map<number, Delivery> | null): EventView {
    const reason = row.end_reason;
    const state: EventState = reason === null ? (row.recovered_at === null ? 'open' : 'recovered-pending')
      : row.recovered_at !== null ? 'recovered' : reason === 'restart' ? 'unknown' : reason === 'forgotten' ? 'unwatched' : 'recovered';
    const durationKind = row.recovered_at !== null ? 'final' : reason === null ? 'ongoing' : 'at-least';
    const end = durationKind === 'final' ? row.recovered_at! : durationKind === 'ongoing' ? at : row.last_evidence_at;
    const run = runOf.get(row.run_id), unknownFrom = row.unknown_from ?? row.last_at, unknownTo = nextStart.get(row.run_id) ?? null;
    return {
      id: row.id, key: row.dep_key, title: row.title, subject: row.subject, runId: row.run_id,
      detectedAt: row.detected_at, lastEvidenceAt: row.last_evidence_at, evidence: row.evidence, observations: row.observations,
      state, recoveredAt: row.recovered_at, firstRecoveredAt: row.first_recovered_at, relapses: row.relapses,
      durationMs: Math.max(0, end - row.detected_at), durationKind,
      alerted: row.alerted === 1, closedAt: row.closed_at, endReason: reason, priorId: row.prior_id,
      restart: reason === 'restart' ? { unknownFrom, unknownTo: unknownTo === null ? null : Math.max(unknownFrom, unknownTo), stoppedCleanly: run?.stopped_at != null,
        healthySeenAt: row.healthy_seen_at, continuedBy: row.continued_by } : null,
      notices: rows.map(n => {
        if (n.outboxId === null) return { kind: n.kind, queuedAt: n.queuedAt, outboxId: null, delivery: 'log-only', deliveredAt: null, attempts: null, lastError: null, nextAt: null };
        const d = known?.get(n.outboxId);
        if (!d) return { kind: n.kind, queuedAt: n.queuedAt, outboxId: n.outboxId, delivery: 'unknown', deliveredAt: null, attempts: null, lastError: null, nextAt: null };
        return { kind: n.kind, queuedAt: n.queuedAt, outboxId: n.outboxId, delivery: d.sentAt !== null ? 'sent' : d.attempts > 0 ? 'retrying' : 'pending',
          deliveredAt: d.sentAt, attempts: d.attempts, lastError: d.lastError && redactDiagnostic(d.lastError), nextAt: d.sentAt === null ? d.nextAt : null };
      }),
    };
  }

  return {
    recorder, query, runId,
    checkpointPassive: () => managed.checkpointPassive(),
    /** Marks this run stopped and writes what is left; later calls do nothing. */
    close(): void {
      if (closed) return;
      const at = now();
      persist(at, lastSeenAt);
      try { stmt('UPDATE dependency_runs SET stopped_at = ? WHERE run_id = ?').run(at, runId); } catch { /* the next start still marks the gap */ }
      closed = true;
      stmtCache.clear();
      managed.close();
    },
  };
}
export type DependencyHistory = ReturnType<typeof openDependencyHistory>;

/** Why the file could not be opened, as the page may show it: redacted, and no path beyond the file's own name. */
export function historyOpenError(error: unknown, file: string): string {
  const name = basename(file);
  let message = error instanceof Error ? error.message : String(error);
  for (const path of [file, dirname(file)]) if (path) message = message.split(path).join(path === file ? name : '<数据目录>');
  // URLs first, so their slashes are not taken for a path.
  message = redactDiagnostic(message).replace(/(?:(?<!\w)[A-Za-z]:[\\/]|\\\\)[^\s'"，。；（）()]+|(?<![\w.:/])\/(?:[^\s'"，。；（）()/]+\/)+[^\s'"，。；（）()]*/g,
    path => path.split(/[\\/]/).filter(Boolean).at(-1) ?? '<路径>');
  return message.slice(0, 200);
}

/** The answer when the file could not be opened: the page says so, nothing else changes. */
export function unavailableHistory(error: string, at: number): HistoryPage {
  return { available: false, error, now: at, from: at - HISTORY_RETENTION_MS, to: at, retentionMs: HISTORY_RETENTION_MS, items: [], next: null, keys: [], gaps: [], run: null,
    writes: { failing: false, since: null, lastError: null, unwritten: 0, dropped: 0 } };
}
