import type { DatabaseSync } from 'node:sqlite';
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

const decodeHistoryRow = (r: SqliteRow): HistoryRow => ({
  row: expectSqliteNumber(r, 'row'),
  id: expectSqliteString(r, 'id'),
  createdAt: expectSqliteNumber(r, 'createdAt'),
});

export function createJobHistory(db: DatabaseSync, fills: JobFillHistory['fills'], marketCondition: PairJobRecords['marketCondition']): JobFillHistory & {
  recent(count: number, market?: Market): { id: string }[];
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
  };
}
