import type { DatabaseSync, StatementSync } from 'node:sqlite';
import type { Action, Market, PositionSide } from '../contracts.ts';
import { expectSqliteNumber, expectSqliteString, queryRows, type SqliteRow } from '../core/sqlite-base.ts';
import type { Job, Preview } from './executor.ts';

export interface JobMarketFilter { where: string; params: readonly string[] }
export interface PairJobRecords {
  marketOfJob(job: Pick<Job, 'market' | 'legs'>): Market;
  marketCondition(market: Market): JobMarketFilter;
  jobFields(plan: Preview): Pick<Job, 'market' | 'nativeOpenCap' | 'nativeOpenFloor'>;
}

export interface JobFillLeg { accountKey: string; side: PositionSide; symbol: string; filled: string; uncertain: boolean }
export interface JobFills { action: Action; legs: readonly JobFillLeg[] }
interface HistoryRow { row: number; id: string; createdAt: number }

/** Versioned reads for business projections of fills. No connections, writable store or order requests leave execution. */
export interface JobFillHistory {
  newer(market: Market, after: number): { through: number; rows: readonly HistoryRow[] };
  versions(ids: readonly string[]): readonly { id: string; key: string }[];
  fills(id: string): JobFills;
}

const KNOWN_MARKETS = new Set<Market>(['oil', 'hynix', 'goldoil', 'native']);
function normalizeKnownMarket(raw: unknown): Market | 'unknown' {
  return typeof raw === 'string' && KNOWN_MARKETS.has(raw as Market) ? (raw as Market) : 'unknown';
}

interface AttentionEntry {
  groupId: string;
  market: Market | 'unknown';
}

interface IncrementalJobCountsState {
  throughRowid: number;
  trackedOpenRowids: Set<number>;
  unackedAttention: Map<number, AttentionEntry>;
  maxRowidStmt: StatementSync;
  deltaStmt: StatementSync;
  byRowidStmt: StatementSync;
  openStmt: StatementSync;
}

const jobCountsIndexByDb = new WeakMap<DatabaseSync, IncrementalJobCountsState>();

function directJobCounts(db: DatabaseSync): { unfinished: number; review: number } {
  const count = (where: string) =>
    Number((db.prepare(`SELECT COUNT(DISTINCT COALESCE(json_extract(json, '$.group.id'), id)) AS count FROM jobs WHERE ${where}`).get() as { count: number }).count);
  return {
    unfinished: count('final = 0'),
    review: count("status = 'attention' AND json_extract(json, '$.acknowledgedAt') IS NULL"),
  };
}

function syncIncrementalJobCounts(db: DatabaseSync): {
  unfinished: number;
  review: number;
  byMarket: Record<Market, number>;
} {
  let idx = jobCountsIndexByDb.get(db);
  if (!idx) {
    idx = {
      throughRowid: 0,
      trackedOpenRowids: new Set(),
      unackedAttention: new Map(),
      maxRowidStmt: db.prepare('SELECT COALESCE(MAX(rowid), 0) AS m FROM jobs'),
      deltaStmt: db.prepare(`SELECT rowid, status, final,
        json_extract(json, '$.acknowledgedAt') AS ack,
        COALESCE(json_extract(json, '$.group.id'), id) AS grp,
        json_extract(json, '$.market') AS mkt
        FROM jobs WHERE rowid > ? AND rowid <= ?`),
      byRowidStmt: db.prepare(`SELECT status, final,
        json_extract(json, '$.acknowledgedAt') AS ack,
        COALESCE(json_extract(json, '$.group.id'), id) AS grp,
        json_extract(json, '$.market') AS mkt
        FROM jobs WHERE rowid = ?`),
      openStmt: db.prepare("SELECT rowid, COALESCE(json_extract(json, '$.group.id'), id) AS grp FROM jobs WHERE final = 0"),
    };
    jobCountsIndexByDb.set(db, idx);
  }
  const maxRowid = Number((idx.maxRowidStmt.get() as { m: number }).m);
  if (maxRowid < idx.throughRowid) {
    idx.throughRowid = 0;
    idx.trackedOpenRowids.clear();
    idx.unackedAttention.clear();
  }
  for (const rid of [...idx.trackedOpenRowids]) {
    const row = idx.byRowidStmt.get(rid) as { status: string; final: number; ack: unknown; grp: string; mkt: unknown } | undefined;
    if (!row) {
      idx.trackedOpenRowids.delete(rid);
      idx.unackedAttention.delete(rid);
    } else if (Number(row.final) !== 0) {
      idx.trackedOpenRowids.delete(rid);
      if (row.status === 'attention' && row.ack === null) {
        idx.unackedAttention.set(rid, { groupId: String(row.grp), market: normalizeKnownMarket(row.mkt) });
      } else {
        idx.unackedAttention.delete(rid);
      }
    }
  }
  if (maxRowid > idx.throughRowid) {
    const rows = idx.deltaStmt.all(idx.throughRowid, maxRowid) as {
      rowid: number; status: string; final: number; ack: unknown; grp: string; mkt: unknown;
    }[];
    for (const row of rows) {
      const rid = Number(row.rowid);
      if (Number(row.final) === 0) idx.trackedOpenRowids.add(rid);
      if (row.status === 'attention' && row.ack === null) {
        idx.unackedAttention.set(rid, { groupId: String(row.grp), market: normalizeKnownMarket(row.mkt) });
      }
    }
    idx.throughRowid = maxRowid;
  }
  const openGroups = new Set<string>();
  for (const row of idx.openStmt.all() as { rowid: number; grp: string }[]) {
    idx.trackedOpenRowids.add(Number(row.rowid));
    openGroups.add(String(row.grp));
  }
  const reviewGroups = new Set<string>();
  const marketGroups: Record<Market, Set<string>> = {
    oil: new Set(),
    hynix: new Set(),
    goldoil: new Set(),
    native: new Set(),
  };
  for (const [rid] of [...idx.unackedAttention.entries()]) {
    const row = idx.byRowidStmt.get(rid) as { status: string; final: number; ack: unknown; grp: string; mkt: unknown } | undefined;
    if (!row || row.status !== 'attention' || row.ack !== null) {
      idx.unackedAttention.delete(rid);
      continue;
    }
    const entry: AttentionEntry = { groupId: String(row.grp), market: normalizeKnownMarket(row.mkt) };
    idx.unackedAttention.set(rid, entry);
    reviewGroups.add(entry.groupId);
    if (entry.market !== 'unknown') marketGroups[entry.market].add(entry.groupId);
  }
  return {
    unfinished: openGroups.size,
    review: reviewGroups.size,
    byMarket: {
      oil: marketGroups.oil.size,
      hynix: marketGroups.hynix.size,
      goldoil: marketGroups.goldoil.size,
      native: marketGroups.native.size,
    },
  };
}

/** Incremental watermark reader for unfinished & unacknowledged attention job counts (zero SQLite schema migration). */
export function readIncrementalJobCounts(db: DatabaseSync): { unfinished: number; review: number } {
  if (db.isTransaction) return directJobCounts(db);
  const { unfinished, review } = syncIncrementalJobCounts(db);
  return { unfinished, review };
}

const decodeHistoryRow = (r: SqliteRow): HistoryRow => ({
  row: expectSqliteNumber(r, 'row'),
  id: expectSqliteString(r, 'id'),
  createdAt: expectSqliteNumber(r, 'createdAt'),
});

export function createJobHistory(db: DatabaseSync, fills: JobFillHistory['fills'], marketCondition: PairJobRecords['marketCondition']): JobFillHistory & {
  recent(count: number, market?: Market): { id: string }[];
  unackedAttentionByMarket(): Record<Market, number>;
} {
  // Jobs are retained. Their market and created_at never change, while fills, status
  // and locks do. Cache only the ordered ids, never a view or an uncommitted insert.
  const recentByMarket = new Map<Market, { through: number; count: number; rows: HistoryRow[] }>();
  return {
    newer(market, after) {
      // Bound the scan to the visible high-water mark. Inserts after it are read next time.
      const through = Math.max(after, (db.prepare('SELECT COALESCE(MAX(rowid), 0) AS row FROM jobs').get() as { row: number }).row);
      if (through === after) return { through, rows: [] };
      const { where, params } = marketCondition(market);
      const rows = queryRows(
        db.prepare(`SELECT rowid AS row, id, created_at AS createdAt FROM jobs WHERE rowid > ? AND rowid <= ? AND (${where}) ORDER BY rowid`),
        decodeHistoryRow,
        after,
        through,
        ...params,
      );
      return { through, rows };
    },
    versions(ids) {
      return db.prepare(`SELECT id, version || ':' || (SELECT COALESCE(SUM(version), 0) || ':' || COUNT(*) FROM operations WHERE job_id = jobs.id) AS key
        FROM jobs WHERE id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(ids)) as { id: string; key: string }[];
    },
    fills,
    recent(count, market) {
      if (market === undefined) return db.prepare('SELECT id FROM jobs ORDER BY created_at DESC, rowid DESC LIMIT ?').all(count) as { id: string }[];
      const { where, params } = marketCondition(market);
      const through = (db.prepare('SELECT COALESCE(MAX(rowid), 0) AS row FROM jobs').get() as { row: number }).row;
      const cached = db.isTransaction ? undefined : recentByMarket.get(market);
      const select = 'SELECT rowid AS row, id, created_at AS createdAt FROM jobs';
      const order = 'ORDER BY created_at DESC, rowid DESC LIMIT ?';
      let next;
      if (cached && cached.count >= count && cached.through <= through) {
        next = cached;
        if (through !== cached.through) {
          const delta = queryRows(
            db.prepare(`${select} WHERE rowid > ? AND rowid <= ? AND (${where}) ${order}`),
            decodeHistoryRow,
            cached.through,
            through,
            ...params,
            cached.count,
          );
          const rows = [...delta, ...cached.rows].sort((a, b) => b.createdAt - a.createdAt || b.row - a.row).slice(0, cached.count);
          next = { through, count: cached.count, rows };
        }
      } else {
        const rows = queryRows(
          db.prepare(`${select} WHERE rowid <= ? AND (${where}) ${order}`),
          decodeHistoryRow,
          through,
          ...params,
          count,
        );
        next = { through, count, rows };
      }
      if (!db.isTransaction) recentByMarket.set(market, next);
      return next.rows.slice(0, count).map(({ id }) => ({ id }));
    },
    unackedAttentionByMarket() {
      if (db.isTransaction) {
        const out: Record<Market, number> = { oil: 0, hynix: 0, goldoil: 0, native: 0 };
        for (const m of ['oil', 'hynix', 'goldoil', 'native'] as const) {
          const { where, params } = marketCondition(m);
          const row = db.prepare(
            `SELECT COUNT(DISTINCT COALESCE(json_extract(json, '$.group.id'), id)) AS c FROM jobs WHERE status = 'attention' AND json_extract(json, '$.acknowledgedAt') IS NULL AND (${where})`,
          ).get(...params) as { c: number };
          out[m] = Number(row.c);
        }
        return out;
      }
      return syncIncrementalJobCounts(db).byMarket;
    },
  };
}
