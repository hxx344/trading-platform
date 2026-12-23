import type { DatabaseSync } from 'node:sqlite';
import { crc32 } from 'node:zlib';
import { packNumbers, unpackNumbers, type NumericRow } from '../core/numeric-block.ts';

const DAY = 86_400_000;
const LIMIT = 96;
const floorCheck = (cutoff: number) => crc32(`funding-floor-v1/${cutoff}`);
export function legFloor(db: DatabaseSync) {
  const [row, extra] = db.prepare('SELECT id,cutoff,checksum FROM leg_history_floor LIMIT 2').all();
  if (!row || extra || row.id !== 1 || typeof row.cutoff !== 'number' || !Number.isSafeInteger(row.cutoff)
      || row.cutoff < 0 || row.checksum !== floorCheck(row.cutoff)) {
    throw Error('资金费历史裁剪水位无效');
  }
  return row.cutoff;
}
export function validateLegFloor(db: DatabaseSync) {
  const columns = db.prepare('PRAGMA table_xinfo(leg_history_floor)').all();
  if (columns.map(r => r.name).join(',') !== 'id,cutoff,checksum' || columns.some(r => r.type !== 'INTEGER' || r.hidden !== 0)
      || columns[0]!.pk !== 1 || columns[1]!.pk !== 0 || columns[2]!.pk !== 0) throw Error('裁剪水位表结构无效');
  return legFloor(db);
}
export const LEG_FIELDS = 'asset_key,venue,bucket_at,ann_rate,rate,interval_h,spread_bps,spread_1k_bps,spread_100k_bps,taker_fee_bps,contract_id,observed_at,bid,ask,book_at';
export const LEG_BLOCK_FIELDS = 'asset_key,venue,first_at,last_at,sealed,block_v1';
export const LEG_BLOCK_SCHEMA = `CREATE TABLE leg_funding_samples (
  asset_key TEXT NOT NULL, venue TEXT NOT NULL, first_at INTEGER NOT NULL, last_at INTEGER NOT NULL,
  sealed INTEGER NOT NULL, block_v1 BLOB NOT NULL,
  PRIMARY KEY(asset_key,venue,first_at)
);
CREATE INDEX leg_end ON leg_funding_samples(last_at);
CREATE INDEX leg_pending ON leg_funding_samples(first_at) WHERE first_at=last_at AND sealed=0;
CREATE TABLE leg_history_floor(id INTEGER PRIMARY KEY CHECK(id=1), cutoff INTEGER NOT NULL, checksum INTEGER NOT NULL);
INSERT INTO leg_history_floor VALUES(1,0,${floorCheck(0)});`;
// Preserve the legacy column order, including the five nullable columns added by migrate().
export const LEG_ROW_SCHEMA = `CREATE TABLE leg_funding_samples (
  asset_key TEXT NOT NULL, venue TEXT NOT NULL, bucket_at INTEGER NOT NULL, ann_rate REAL NOT NULL,
  rate REAL, interval_h REAL, spread_bps REAL, spread_1k_bps REAL, spread_100k_bps REAL, taker_fee_bps REAL,
  contract_id INTEGER, observed_at INTEGER, bid REAL, ask REAL, book_at INTEGER,
  PRIMARY KEY(asset_key,venue,bucket_at)
) WITHOUT ROWID;
CREATE INDEX idx_leg_funding_bucket ON leg_funding_samples(bucket_at);`;

const SCALES = [0, 1e6, 1e8, 1, 1e6, 1e6, 1e6, 1e6, 1, 0, 1e6, 1e6, 0];
export type LegValues = [number, number, ...NumericRow];
export type LegBlock = [string, string, number, number, number, Uint8Array];
export function hasLegBlocks(db: DatabaseSync) {
  return !!db.prepare("SELECT 1 FROM pragma_table_info('leg_funding_samples') WHERE name='block_v1'").get();
}

export function legBlock(asset: string, venue: string, rows: LegValues[], sealed = true): LegBlock {
  const first = rows[0]![0], last = rows.at(-1)![0];
  if (!Number.isSafeInteger(first) || first <= 0 || last - first >= DAY) throw Error('资金费桶时间无效');
  const key = JSON.stringify([asset, venue, first, last, Number(sealed)]);
  return [asset, venue, first, last, Number(sealed), packNumbers(key, SCALES, rows, LIMIT, first)];
}

export function legValues([asset, venue, first, last, sealed, blob]: LegBlock): LegValues[] {
  const data = unpackNumbers(JSON.stringify([asset, venue, first, last, sealed]), SCALES, blob, LIMIT, first);
  if (data[0]![0] !== first || data.at(-1)![0] !== last || last - first >= DAY ||
      (sealed === 0 ? first !== last : sealed !== 1)) throw Error('资金费采样块边界无效');
  let prior = 0;
  for (const row of data) {
    if (!Number.isSafeInteger(row[0]) || row[0]! <= prior || row[1] === null) throw Error('资金费采样块顺序无效');
    prior = row[0]!;
  }
  return data as LegValues[];
}

export function legBlocks(db: DatabaseSync) {
  const add = db.prepare('INSERT INTO leg_funding_samples VALUES(?,?,?,?,?,?)');
  const oldest = db.prepare(`SELECT asset_key,venue,first_at FROM leg_funding_samples
    WHERE first_at=last_at AND sealed=0 AND first_at<=? ORDER BY first_at LIMIT 1`);
  const group = db.prepare(`SELECT ${LEG_BLOCK_FIELDS} FROM leg_funding_samples
    WHERE asset_key=? AND venue=? AND first_at>=? AND first_at<? AND first_at=last_at AND sealed=0
    ORDER BY first_at LIMIT ${LIMIT}`);
  group.setReturnArrays(true);
  const remove = db.prepare(`DELETE FROM leg_funding_samples WHERE asset_key=? AND venue=?
    AND first_at BETWEEN ? AND ? AND first_at=last_at AND sealed=0`);
  validateLegFloor(db);
  const pending = db.prepare('SELECT 1 FROM leg_funding_samples WHERE last_at<? LIMIT 1');
  const expired = db.prepare(`SELECT ${LEG_BLOCK_FIELDS} FROM leg_funding_samples WHERE last_at<? ORDER BY last_at LIMIT 32`);
  expired.setReturnArrays(true);
  const expire = db.prepare('DELETE FROM leg_funding_samples WHERE asset_key=? AND venue=? AND first_at=?');
  function reclaim(cutoff: number) {
    const candidates: unknown[] = expired.all(cutoff);
    for (const candidate of candidates) {
      const block = candidate as LegBlock;
      // last_at is an index hint, never sufficient evidence to discard an entire block.
      const rows = legValues(block);
      if (rows.at(-1)![0] >= cutoff || expire.run(block[0], block[1], block[2]).changes !== 1) throw Error('历史块裁剪冲突');
    }
  }
  const trim = db.prepare('UPDATE leg_history_floor SET cutoff=?,checksum=? WHERE id=1');
  const high = db.prepare('SELECT MAX(last_at) AS t FROM leg_funding_samples');
  function atomic(work: () => void) {
    db.exec('BEGIN IMMEDIATE');
    try { work(); db.exec('COMMIT'); }
    catch (error) { if (db.isTransaction) db.exec('ROLLBACK'); throw error; }
  }
  return {
    insert(asset: string, venue: string, ...values: LegValues) {
      // SQLite REAL stores -0 as 0. Keep the same value after restart and offline rollback.
      for (let i = 0; i < values.length; i++) if (values[i] === 0) values[i] = 0;
      add.run(...legBlock(asset, venue, [values], false));
    },
    // Only seal complete historical windows. A partial index keeps idle checks independent of archive size.
    seal() {
      if (pending.get(legFloor(db))) {
        atomic(() => reclaim(legFloor(db)));
        return;
      }
      const max = Number(high.get()!.t);
      if (!max || !oldest.get(max - DAY)) return;
      atomic(() => {
        for (let i = 0; i < 8; i++) {
          const next = oldest.get(max - DAY);
          if (!next) break;
          const asset = String(next.asset_key), venue = String(next.venue), start = Number(next.first_at);
          const raw: unknown[] = group.all(asset, venue, start, start + DAY);
          const rows = raw.flatMap(block => legValues(block as LegBlock));
          const packed = legBlock(asset, venue, rows);
          const verified = legValues(packed);
          if (verified.length !== rows.length || rows.some((r, j) => r.some((v, k) => v !== verified[j]![k]))) throw Error('资金费封存校验失败');
          if (Number(remove.run(asset, venue, start, packed[3]).changes) !== rows.length) throw Error('资金费封存冲突');
          add.run(...packed);
        }
      });
    },
    prune(cutoff: number) {
      atomic(() => {
        if (cutoff <= legFloor(db)) return;
        reclaim(cutoff);
        // Hide only the expired prefix. Reclaim the block once the last bucket expires.
        trim.run(cutoff, floorCheck(cutoff));
      });
    },
  };
}

export function* hydrateBlocks(blocks: Iterable<unknown>, cutoff: number, limit: number) {
  let count = 0;
  for (const block of blocks) {
    const [asset, venue] = block as LegBlock;
    for (const v of legValues(block as LegBlock)) {
      if (v[0] < cutoff) continue;
      yield [asset, venue, v[0], v[1], v[8], v[9], v[10], v[11], v[12]];
      count++;
    }
    // Never split a block at a keyset boundary.
    if (count >= limit) break;
  }
}

export function legRange(db: DatabaseSync, asset: string, venue: string, identity: string, from: number, to: number, observedTo: number) {
  from = Math.max(from, legFloor(db));
  const id = db.prepare('SELECT id FROM funding_contracts WHERE identity=?').get(identity)?.id;
  const rows = new Map<number, LegValues>();
  if (id === undefined) return rows;
  const select = db.prepare(`SELECT ${LEG_BLOCK_FIELDS} FROM leg_funding_samples
    WHERE asset_key=? AND venue=? AND first_at<=? AND last_at>=? ORDER BY first_at`);
  select.setReturnArrays(true);
  const blocks: Iterable<unknown> = select.iterate(asset, venue, to, from);
  for (const block of blocks) {
    for (const v of legValues(block as LegBlock)) {
      if (v[0] >= from && v[0] <= to && v[8] === id && v[9] !== null && v[9]! <= observedTo) rows.set(v[0], v);
    }
  }
  return rows;
}
