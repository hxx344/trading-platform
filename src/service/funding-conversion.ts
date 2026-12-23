// Offline, under the caller's exclusive transaction. Compare two sorted streams, including NULLs,
// before retiring the source table. No full-history arrays or re-creation of unrelated metadata.
import type { DatabaseSync } from 'node:sqlite';
import {
  LEG_BLOCK_FIELDS, LEG_BLOCK_SCHEMA, LEG_FIELDS, LEG_ROW_SCHEMA, legBlock, legFloor, legValues, validateLegFloor,
  type LegBlock, type LegValues,
} from '../funding-arb/sample-blocks.ts';
import {
  decodeSettlements, encodeSettlements, settlementStart, SETTLEMENT_BLOCKS, SETTLEMENT_ROWS,
} from '../monitor/settlement-blocks.ts';

type Entry = (string | number | null)[];
type Kind = 'settlements' | 'leg_funding_samples';
function* history(db: DatabaseSync, kind: Kind, table: string, packed: boolean): Generator<Entry> {
  const settlements = kind === 'settlements';
  const fields = settlements ? packed ? 'contract,block_v1,payload' : 'contract,time,rate' : packed ? LEG_BLOCK_FIELDS : LEG_FIELDS;
  const order = settlements ? '1,2' : '1,2,3';
  const cutoff = packed && !settlements ? legFloor(db) : 0;
  const stmt = db.prepare(`SELECT ${fields} FROM ${table} ORDER BY ${order}`);
  stmt.setReturnArrays(true);
  const iterator: Iterable<unknown> = stmt.iterate();
  for (const row of iterator) {
    if (!packed) {
      if (!Array.isArray(row)) throw Error('历史列无效');
      yield row as Entry;
    } else if (settlements) {
      const [id, start, blob] = row as [number, number, Uint8Array];
      for (const r of decodeSettlements(id, start, blob)) yield [id, r.time, r.rate];
    } else {
      const block = row as LegBlock;
      for (const data of legValues(block)) if (data[0] >= cutoff) yield [block[0], block[1], ...data];
    }
  }
}

function writePacked(db: DatabaseSync, kind: Kind, source: Generator<Entry>) {
  if (kind === 'settlements') {
    const add = db.prepare('INSERT INTO settlements VALUES(?,?,?)');
    let id = 0, start = 0;
    let rows: { time: number; rate: number }[] = [];
    const flush = () => {
      if (rows.length) add.run(id, start, encodeSettlements(id, start, rows));
      rows = [];
    };
    for (const row of source) {
      const [contract, time, rate] = row as [number, number, number];
      if (!Number.isSafeInteger(contract) || !Number.isSafeInteger(time) || !Number.isFinite(rate)) throw Error('结算记录无效');
      if (contract !== id || settlementStart(time) !== start) {
        flush();
        id = contract;
        start = settlementStart(time);
      }
      if (rows.length >= 4096) throw Error('结算块过密');
      rows.push({ time, rate });
    }
    flush();
  } else {
    const add = db.prepare('INSERT INTO leg_funding_samples VALUES(?,?,?,?,?,?)');
    let asset = '', venue = '';
    let rows: LegValues[] = [];
    const flush = () => {
      if (rows.length) add.run(...legBlock(asset, venue, rows));
      rows = [];
    };
    for (const row of source) {
      const [a, v, ...data] = row;
      if (typeof a !== 'string' || typeof v !== 'string' || typeof data[0] !== 'number' ||
          data.some(x => x !== null && !Number.isFinite(x))) throw Error('套利采样无效');
      if (a !== asset || v !== venue || rows.length >= 96 || (rows.length && data[0] - rows[0]![0] >= 86_400_000)) {
        flush();
        asset = a;
        venue = v;
      }
      rows.push(data as LegValues);
    }
    flush();
  }
}

export function validateRelations(db: DatabaseSync, settlements: boolean) {
  // RENAME rewrites incoming references too. Never DROP a source with an unexpected dependent
  // object: ON DELETE CASCADE can destroy rows while leaving foreign_key_check clean.
  if (db.prepare('PRAGMA user_version').get()!.user_version !== 0) throw Error('无法识别数据库版本');
  if (db.prepare(`SELECT 1 FROM sqlite_schema s, pragma_foreign_key_list(s.name)
    WHERE s.type='table' LIMIT 1`).get()) throw Error('拒绝含外键的历史库');
  for (const item of db.prepare("SELECT type,name,sql FROM sqlite_schema WHERE type IN ('trigger','view')").all()) {
    const sql = String(item.sql).toLowerCase().replace(/\s+/g, ' ').trim();
    if (!settlements || item.name !== 'settlement_gap_removed' || item.type !== 'trigger' ||
        sql !== 'create trigger settlement_gap_removed after delete on settlement_holes begin delete from settlement_gap_info where contract=old.contract and start=old.start; end') {
      throw Error('拒绝未知触发器或视图');
    }
  }
}

export function convertFunding(db: DatabaseSync, kind: Kind, pack: boolean) {
  if (!db.isTransaction) throw Error('迁移必须在事务内执行');
  const settlements = kind === 'settlements';
  const columns = db.prepare(`PRAGMA table_xinfo(${kind})`).all().map(r => r.name);
  const packed = columns.includes('block_v1');
  const fields = settlements ? packed ? 'contract,block_v1,payload' : 'contract,time,rate' : packed ? LEG_BLOCK_FIELDS : LEG_FIELDS;
  const expected = fields.split(',');
  if (columns.length !== expected.length || expected.some(name => !columns.includes(name))) throw Error('无法识别历史表结构');
  validateRelations(db, settlements);
  if (packed && !settlements) validateLegFloor(db);
  if (packed === pack) {
    let count = 0;
    for (const _ of history(db, kind, kind, packed)) count++;
    return count;
  }
  db.exec(`ALTER TABLE ${kind} RENAME TO conversion_source`);
  db.exec(settlements ? pack ? SETTLEMENT_BLOCKS : SETTLEMENT_ROWS : pack ? LEG_BLOCK_SCHEMA : LEG_ROW_SCHEMA);
  const source = () => history(db, kind, 'conversion_source', packed);
  if (pack) writePacked(db, kind, source());
  else {
    const add = db.prepare(`INSERT INTO ${kind} VALUES(${Array(settlements ? 3 : 15).fill('?').join(',')})`);
    for (const row of source()) add.run(...row);
  }
  const target = history(db, kind, kind, pack);
  let count = 0;
  try {
    for (const row of source()) {
      const next = target.next();
      if (next.done || row.length !== next.value.length ||
          row.some((v, i) => v !== next.value[i])) throw Error('历史逐列核对失败');
      count++;
    }
    if (!target.next().done) throw Error('历史记录数量不符');
  } finally { target.return(undefined); }
  db.exec('DROP TABLE conversion_source');
  if (!settlements && !pack) db.exec('DROP TABLE leg_history_floor');
  return count;
}
