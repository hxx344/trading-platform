import type { DatabaseSync } from 'node:sqlite';
import { GOLD_SYMBOL, MARKET_SYMBOLS, OIL_SYMBOLS, marketOfSymbols, reject, type Action, type Market, type PositionSide } from '../contracts.ts';

export function marketOfJob(job: { market?: 'native'; legs: readonly { symbol: string }[] }): Market {
  return job.market === 'native' ? 'native' : marketOfSymbols(job.legs.map(leg => leg.symbol));
}

// Historical rows have no market field except native. In particular an oil lead may belong to a gold-oil job.
const goldLeg = "EXISTS (SELECT 1 FROM json_each(jobs.json, '$.legs') WHERE json_extract(value, '$.symbol') = ?)";
const firstIn = (symbols: readonly string[]) => `json_extract(json, '$.legs[0].symbol') IN (${symbols.map(() => '?').join(', ')})`;
function marketCondition(market: Market): { where: string; params: readonly string[] } {
  switch (market) {
    case 'native': return { where: "json_extract(json, '$.market') = 'native'", params: [] };
    case 'goldoil': return { where: goldLeg, params: [GOLD_SYMBOL] };
    case 'oil': return { where: `${firstIn(OIL_SYMBOLS)} AND NOT ${goldLeg}`, params: [...OIL_SYMBOLS, GOLD_SYMBOL] };
    case 'hynix': return { where: firstIn(MARKET_SYMBOLS.hynix), params: MARKET_SYMBOLS.hynix };
    default: return reject('invalid_value', '交易品种无效');
  }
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

export function createJobHistory(db: DatabaseSync, fills: JobFillHistory['fills']): JobFillHistory & {
  recent(count: number, market?: Market): { id: string }[];
} {
  return {
    newer(market, after) {
      // Bound the scan to the visible high-water mark. Inserts after it are read next time.
      const through = Math.max(after, (db.prepare('SELECT COALESCE(MAX(rowid), 0) AS row FROM jobs').get() as { row: number }).row);
      if (through === after) return { through, rows: [] };
      const { where, params } = marketCondition(market);
      const rows = db.prepare(`SELECT rowid AS row, id, created_at AS createdAt FROM jobs WHERE rowid > ? AND rowid <= ? AND (${where}) ORDER BY rowid`)
        .all(after, through, ...params) as unknown as HistoryRow[];
      return { through, rows };
    },
    versions(ids) {
      return db.prepare(`SELECT id, version || ':' || (SELECT COALESCE(SUM(version), 0) || ':' || COUNT(*) FROM operations WHERE job_id = jobs.id) AS key
        FROM jobs WHERE id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(ids)) as { id: string; key: string }[];
    },
    fills,
    recent(count, market) {
      const filter = market === undefined ? null : marketCondition(market);
      const sql = `SELECT id FROM jobs ${filter ? `WHERE ${filter.where}` : ''} ORDER BY created_at DESC, rowid DESC LIMIT ?`;
      return db.prepare(sql).all(...(filter?.params ?? []), count) as { id: string }[];
    },
  };
}
