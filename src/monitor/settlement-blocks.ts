import type { DatabaseSync } from 'node:sqlite';
import { packNumbers, unpackNumbers } from '../core/numeric-block.ts';
import type { SettledFundingRecord } from '../vendor/exchange-funding-history.mjs';

// With rowid tables most compressed payloads stay on a leaf, instead of spilling at ~1/4 page.
const SPAN = 32 * 86_400_000;
const LIMIT = 4096;
const SCALES = [0, 1e8];
export const settlementStart = (time: number) => Math.floor(time / SPAN) * SPAN;
export const SETTLEMENT_BLOCKS = `CREATE TABLE settlements (
  contract INTEGER NOT NULL, block_v1 INTEGER NOT NULL, payload BLOB NOT NULL,
  PRIMARY KEY(contract,block_v1)
)`;
export const SETTLEMENT_ROWS = `CREATE TABLE settlements (
  contract INTEGER NOT NULL, time INTEGER NOT NULL, rate REAL NOT NULL,
  PRIMARY KEY(contract,time)
) WITHOUT ROWID`;

export function encodeSettlements(id: number, start: number, data: SettledFundingRecord[]) {
  return packNumbers(`settlements/${id}/${start}`, SCALES, data.map(r => [r.time - start, r.rate]), LIMIT);
}

export function decodeSettlements(id: number, start: number, payload: unknown): SettledFundingRecord[] {
  let previous = -1;
  return unpackNumbers(`settlements/${id}/${start}`, SCALES, payload, LIMIT).map(([offset, rate]) => {
    if (offset === null || !Number.isSafeInteger(offset) || offset <= previous || offset >= SPAN
      || rate === null || Math.abs(rate) > 1 || settlementStart(start) !== start) throw Error('结算块无效');
    previous = offset;
    return { time: start + offset, rate };
  });
}

export function settlementBlocks(db: DatabaseSync) {
  const pick = db.prepare('SELECT payload FROM settlements WHERE contract=? AND block_v1=?');
  const write = db.prepare('INSERT INTO settlements VALUES(?,?,?) ON CONFLICT(contract,block_v1) DO UPDATE SET payload=excluded.payload');
  const range = db.prepare('SELECT block_v1,payload FROM settlements WHERE contract=? AND block_v1 BETWEEN ? AND ? ORDER BY block_v1');
  const earlier = db.prepare('SELECT block_v1,payload FROM settlements WHERE contract=? AND block_v1<=? ORDER BY block_v1 DESC LIMIT 7');
  const later = db.prepare('SELECT block_v1,payload FROM settlements WHERE contract=? AND block_v1>=? ORDER BY block_v1 LIMIT 7');
  return {
    // Only hold decoded state for this invocation. A later checkpoint failure rolls back the enclosing transaction.
    merge(id: number, incoming: SettledFundingRecord[], conflict: () => never, persist: boolean) {
      const groups = new Map<number, SettledFundingRecord[]>();
      for (const row of incoming) {
        const start = settlementStart(row.time);
        const group = groups.get(start);
        if (group) group.push(row);
        else groups.set(start, [row]);
      }
      const added = new Set<number>();
      for (const [start, rows] of groups) {
        const saved = pick.get(id, start);
        const values = new Map((saved ? decodeSettlements(id, start, saved.payload) : []).map(r => [r.time, r.rate]));
        let changed = false;
        for (const row of rows) {
          if (values.has(row.time)) {
            if (values.get(row.time) !== row.rate) conflict();
          } else if (persist) {
            if (!Number.isSafeInteger(row.time) || !Number.isFinite(row.rate) || Math.abs(row.rate) > 1) throw Error('结算记录无效');
            values.set(row.time, row.rate === 0 ? 0 : row.rate);
            added.add(row.time);
            changed = true;
          }
        }
        if (changed) {
          const data = [...values].sort(([a], [b]) => a - b).map(([time, rate]) => ({ time, rate }));
          write.run(id, start, encodeSettlements(id, start, data));
        }
      }
      return added;
    },
    records(id: number, from: number, to: number) {
      const rows: SettledFundingRecord[] = [];
      for (const block of range.iterate(id, settlementStart(from), settlementStart(to))) {
        for (const r of decodeSettlements(id, Number(block.block_v1), block.payload)) {
          if (r.time >= from && r.time <= to) rows.push(r);
          if (rows.length === 2001) return rows;
        }
      }
      return rows;
    },
    neighbors(id: number, time: number, before: boolean) {
      const rows: SettledFundingRecord[] = [];
      for (const block of (before ? earlier : later).iterate(id, settlementStart(time))) {
        const data = decodeSettlements(id, Number(block.block_v1), block.payload);
        for (const r of before ? data.reverse() : data) {
          if (before ? r.time < time : r.time > time) rows.push(r);
          if (rows.length === 6) return rows;
        }
      }
      return rows;
    },
  };
}
