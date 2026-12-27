// 执行器内的永续历史采集器是唯一写者。热缓存、合约目录和归档的寿命彼此独立。
import { settlementBlocks } from './settlement-blocks.ts';
import { expectSqliteNumber, openManagedSqlite, queryRows, type SqliteRow } from '../core/sqlite-base.ts';
import type { FundingHistoryRange, SettledFundingRecord } from '../vendor/exchange-funding-history.mjs';
import { FUNDING_HISTORY_START, type BitgetCursor } from '../vendor/perpetual-funding-pages.ts';
import { settlementGaps, type SettlementGap } from '../vendor/perpetual-funding-history.ts';
import { settlementSchedule, type SettlementSchedule } from '../vendor/funding-schedule.ts';

export const SETTLEMENT_FILE = 'funding-settlements.sqlite';
export const SETTLEMENT_BUSY_TIMEOUT_MS = 25;
export const EARLIEST = FUNDING_HISTORY_START;
export const DAY = 86_400_000;
export const CHUNK = 4 * DAY;
// 修订已有推断时，紧邻缺口的连续四笔结算中必须有本次新增的记录。
// 若两端本来就是相邻两期，允许连同两端一起核实并撤销旧推断。
function newCadence(rows: SettledFundingRecord[], right: number, added: Set<number>, interval?: number) {
  const minute = (i: number) => Math.floor(rows[i]!.time / 60_000);
  const distance = minute(right) - minute(right - 1);
  const step = interval === undefined ? distance : interval / 60_000;
  if (step <= 0 || step > 1440) return false;
  const side = distance === step ? 2 : 3;
  let first = right - 1, last = right;
  while (first > 0 && first > right - 1 - side && minute(first) - minute(first - 1) === step) first--;
  while (last + 1 < rows.length && last < right + side && minute(last + 1) - minute(last) === step) last++;
  const proven = (a: number, b: number) => b - a >= 3 && rows.slice(a, b + 1).some(row => added.has(row.time));
  return distance === step ? proven(first, last) : proven(first, right - 1) || proven(right, last);
}
export interface Retry {
  at: number;
  failures: number;
  /** 兼容旧断点。仅存枚举和数值，不保存原始异常。 */
  reason?: string;
  status?: number;
  empty?: number;
  target?: number;
}
export interface SettlementCheckpoint {
  from: number;
  to: number;
  fetched: number;
  count: number;
  boundary: 'listing' | 'limit' | null;
  // 接口没有声明历史起点时，保留最后一笔可查位置，低频再探。
  probeAt: number;
  empty: number;
  page: BitgetCursor | null;
  repairPage: BitgetCursor | null;
  previous: Pick<SettlementCheckpoint, 'from' | 'to' | 'boundary' | 'page'> | null;
  head: Retry;
  back: Retry;
  repair: Retry;
  cooldown: number;
}
export interface Repair extends FundingHistoryRange { due: number; resume?: number }
export function blankCheckpoint(): SettlementCheckpoint {
  return {
    from: 0, to: 0, fetched: 0, count: 0, boundary: null, probeAt: 0, empty: 0, page: null,
    previous: null, repairPage: null,
    head: { at: 0, failures: 0 }, back: { at: 0, failures: 0 }, repair: { at: 0, failures: 0 }, cooldown: 0,
  };
}
export function verifiedRecords(records: SettledFundingRecord[], { from, to }: FundingHistoryRange) {
  if (!Array.isArray(records) || records.length > 2000 || from < EARLIEST || from > to) throw Error('历史区间无效');
  let strictlyAscending = true;
  let prev = -1;
  for (let i = 0; i < records.length; i++) {
    const row = records[i];
    if (!row) throw Error('结算记录无效或冲突');
    const { time, rate } = row;
    if (!Number.isSafeInteger(time) || time < from || time > to || !Number.isFinite(rate) || Math.abs(rate) > 1) {
      throw Error('结算记录无效或冲突');
    }
    if (time <= prev) strictlyAscending = false;
    prev = time;
  }
  if (strictlyAscending) {
    const out = new Array<SettledFundingRecord>(records.length);
    for (let i = 0; i < records.length; i++) out[i] = { time: records[i]!.time, rate: records[i]!.rate };
    return out;
  }
  const unique = new Map<number, number>();
  for (const { time, rate } of records) {
    if (unique.has(time) && unique.get(time) !== rate) throw Error('结算记录无效或冲突');
    unique.set(time, rate);
  }
  return [...unique].map(([time, rate]) => ({ time, rate })).sort((a, b) => a.time - b.time);
}

const decodeSettledRecord = (row: SqliteRow): SettledFundingRecord => ({
  time: expectSqliteNumber(row, 'time'),
  rate: expectSqliteNumber(row, 'rate'),
});

export function openSettlementStore(file: string) {
  const managed = openManagedSqlite(file, {
    busyTimeoutMs: SETTLEMENT_BUSY_TIMEOUT_MS,
    cacheSize: -2048,
    initSql: `
      CREATE TABLE IF NOT EXISTS settlement_contracts (
        id INTEGER PRIMARY KEY, identity TEXT NOT NULL, listed INTEGER NOT NULL,
        checkpoint TEXT NOT NULL, UNIQUE(identity,listed)
      );
      CREATE TABLE IF NOT EXISTS settlements (
        contract INTEGER NOT NULL, time INTEGER NOT NULL, rate REAL NOT NULL,
        PRIMARY KEY(contract,time)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS settlement_holes (
        contract INTEGER NOT NULL, start INTEGER NOT NULL, end INTEGER NOT NULL, due INTEGER NOT NULL,
        PRIMARY KEY(contract,start)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS settlement_due ON settlement_holes(contract,due,start);
      CREATE TABLE IF NOT EXISTS settlement_gap_info (
        contract INTEGER NOT NULL, start INTEGER NOT NULL, first INTEGER, last INTEGER, step INTEGER,
        checks INTEGER NOT NULL, resume INTEGER, PRIMARY KEY(contract,start)
      ) WITHOUT ROWID;
      CREATE TRIGGER IF NOT EXISTS settlement_gap_removed AFTER DELETE ON settlement_holes BEGIN
        DELETE FROM settlement_gap_info WHERE contract=old.contract AND start=old.start;
      END;
      CREATE TABLE IF NOT EXISTS settlement_hosts (host TEXT PRIMARY KEY, retry INTEGER NOT NULL);
    `,
  });
  const { db } = managed;
  try {
    const get = db.prepare('SELECT id,checkpoint FROM settlement_contracts WHERE identity=? AND listed=?');
    const listed = db.prepare('SELECT 1 FROM settlement_contracts WHERE identity=? AND listed>0 LIMIT 1');
    const start = db.prepare('INSERT INTO settlement_contracts(identity,listed,checkpoint) VALUES(?,?,?)');
    const observe = db.prepare('INSERT OR IGNORE INTO settlement_contracts(identity,listed,checkpoint) VALUES(?,?,?)');
    const initial = JSON.stringify(blankCheckpoint());
    const save = db.prepare('UPDATE settlement_contracts SET checkpoint=? WHERE id=?');
    const cooldown = db.prepare('INSERT INTO settlement_hosts VALUES(?,?) ON CONFLICT(host) DO UPDATE SET retry=MAX(retry,excluded.retry)');
    const selectHosts = db.prepare('SELECT host,retry FROM settlement_hosts');
    const packed = db.prepare("SELECT 1 FROM pragma_table_info('settlements') WHERE name='block_v1'").get()
      ? settlementBlocks(db) : null;
    const one = packed ? null : db.prepare('SELECT rate FROM settlements WHERE contract=? AND time=?');
    const insert = packed ? null : db.prepare('INSERT INTO settlements VALUES(?,?,?) ON CONFLICT(contract,time) DO NOTHING');
    const bounds = packed ? null : db.prepare('SELECT time,rate FROM settlements WHERE contract=? AND time BETWEEN ? AND ? ORDER BY time LIMIT 2001');
    const earlier = packed ? null : db.prepare('SELECT time,rate FROM settlements WHERE contract=? AND time<? ORDER BY time DESC LIMIT 6');
    const later = packed ? null : db.prepare('SELECT time,rate FROM settlements WHERE contract=? AND time>? ORDER BY time LIMIT 6');
    const before = (id: number, t: number) => packed?.neighbors(id, t, true) ?? queryRows(earlier!, decodeSettledRecord, id, t);
    const after = (id: number, t: number) => packed?.neighbors(id, t, false) ?? queryRows(later!, decodeSettledRecord, id, t);
    const conflict = (): never => { throw new SettlementConflict(); };
    const holeQuery = `SELECT start,end,due,first,last,step,checks,resume FROM settlement_holes
      LEFT JOIN settlement_gap_info USING(contract,start) WHERE contract=?`;
    const nextHole = db.prepare(holeQuery + ' AND start>=? ORDER BY due,start LIMIT 1');
    const listHoles = db.prepare(holeQuery + ' ORDER BY start DESC LIMIT ? OFFSET ?');
    const countHoles = db.prepare('SELECT COUNT(*) n FROM settlement_holes WHERE contract=?');
    const updateInfo = db.prepare(`INSERT INTO settlement_gap_info(contract,start,first,last,step,checks,resume)
      VALUES(?,?,?,?,?,?,?) ON CONFLICT(contract,start) DO UPDATE SET
      first=excluded.first,last=excluded.last,step=excluded.step,checks=excluded.checks,resume=excluded.resume`);
    const delayHole = db.prepare('UPDATE settlement_holes SET due=? WHERE contract=? AND start=?');
    const holeAt = db.prepare(holeQuery + ' AND start=?');
    const addHole = db.prepare(`INSERT INTO settlement_holes VALUES(?,?,?,?) ON CONFLICT(contract,start)
      DO UPDATE SET end=MAX(end,excluded.end)`);
    const removeHole = db.prepare('DELETE FROM settlement_holes WHERE contract=? AND start=?');
    const overlaps = db.prepare(holeQuery + ' AND start<=? AND end>=?');
    // 同一组连续四笔要同时包含新增记录和原缺口内偏离旧周期的实录。两者可以分次到达。
    function changedInRepair(id: number, target: Record<string, unknown>, checked: FundingHistoryRange,
      added: Set<number>, state: SettlementCheckpoint) {
      const offGrid = (time: number) => time >= Number(target.start) && time <= Number(target.end)
        && (Math.floor(time / 60_000) * 60_000 - Number(target.start)) % Number(target.step) !== 0;
      const adjacent: SettledFundingRecord[] = [
        ...before(id, checked.from).slice(0, 3).reverse(),
        ...records(id, checked.from, checked.to),
        ...after(id, checked.to).slice(0, 3),
      ];
      const local = adjacent.filter(r => r.time >= state.from && r.time <= state.to);
      for (let i = 3; i < local.length; i++) {
        const four = local.slice(i - 3, i + 1);
        if (four.some(r => added.has(r.time)) && four.some(r => offGrid(r.time)) && settlementSchedule(four)) return true;
      }
      return false;
    }
    function records(id: number, from: number, to: number) {
      if (!to) return [];
      return verifiedRecords(packed?.records(id, from, to) ?? queryRows(bounds!, decodeSettledRecord, id, from, to), { from, to });
    }
    function repair(id: number, from = 0): Repair | null {
      // 旧档尚未接回时先选有连续锚点的缺口。只有旧缺口时仍返回给面板，调度会等接回再修。
      const hole = nextHole.get(id, from) ?? (from ? nextHole.get(id, 0) : undefined);
      return hole ? { from: Number(hole.start), to: Number(hole.end), due: Number(hole.due),
        ...(hole.resume ? { resume: Number(hole.resume) } : {}) } : null;
    }
    function gapBounds(id: number, row: Record<string, unknown>): SettlementGap | null {
      const start = Number(row.start), end = Number(row.end);
      if (row.step) return { from: Number(row.first), to: Number(row.last), interval: Number(row.step) };
      // 旧库只有查询窗口。只用缺口两侧的实际节奏重建，不拿今日的周期外推。
      const anchors: SettledFundingRecord[] = [
        ...before(id, start).reverse(),
        ...after(id, start - 1),
      ];
      return settlementGaps(anchors).find(gap => Math.floor(gap.from / 60_000) * 60_000 === start
        && gap.to <= end && gap.to + gap.interval > end) ?? null;
    }
    const checkpointPassive = () => {
      const res = managed.checkpointPassive();
      if (res.ok && !res.skipped && res.busy === 0 && res.logFrames > 0 && res.checkpointedFrames === res.logFrames) {
        try {
          try { db.exec('PRAGMA busy_timeout = 0; PRAGMA wal_checkpoint(TRUNCATE);'); }
          finally { db.exec(`PRAGMA busy_timeout = ${SETTLEMENT_BUSY_TIMEOUT_MS};`); }
        } catch { /* best effort */ }
      }
      return res;
    };
    const checkpointTimer = file !== ':memory:' ? setInterval(() => {
      checkpointPassive();
    }, 10 * 60_000) : null;
    checkpointTimer?.unref?.();
    return {
      checkpointPassive,
      pragmaSummary: () => managed.pragmaSummary(),
      close: () => { if (checkpointTimer) clearInterval(checkpointTimer); managed.close(); },
      cooldowns: () => new Map(selectHosts.all().map(r => [String(r.host), Number(r.retry)])),
      records, repair,
      gapCount: (id: number) => Number(countHoles.get(id)!.n),
      gaps: (id: number, limit: number, offset: number) => listHoles.all(id, limit, offset).map(row => ({
        start: Number(row.start), end: Number(row.end), due: Number(row.due), gap: gapBounds(id, row),
        checks: row.checks == null ? null : Number(row.checks), resume: Number(row.resume) || null,
      })),
      defer: (host: string, retryAt: number) => { cooldown.run(host, retryAt); },
      // 目录已能辨认代次时就登记，不等该合约轮到首次请求。
      observeListings(listings: ReadonlyMap<string, number>) {
        managed.withImmediateTransaction(() => {
          for (const [identity, date] of listings) observe.run(identity, date, initial);
        });
      },
      hasListing: (identity: string) => !!listed.get(identity),
      checkOverlap(id: number, rows: SettledFundingRecord[]) {
        if (packed) { packed.merge(id, rows, conflict, false); return; }
        for (const row of rows) {
          const saved = one!.get(id, row.time);
          if (saved && saved.rate !== row.rate) throw new SettlementConflict();
        }
      },
      load(identity: string, listedAt: number | null) {
        const stored = get.get(identity, listedAt ?? 0);
        if (!stored) return null;
        const state: SettlementCheckpoint = JSON.parse(String(stored.checkpoint));
        if (![state.from, state.to, state.count, state.fetched, state.empty, state.probeAt, state.cooldown,
          ...[state.back, state.head, state.repair].flatMap(r => [r.at, r.failures])].every(n => Number.isSafeInteger(n) && n >= 0)
          || state.from > state.to || (state.to && state.from < (listedAt ?? EARLIEST))
          || ![null, 'listing', 'limit'].includes(state.boundary)) throw Error('归档断点无效');
        return { id: Number(stored.id), state };
      },
      // 先检查本批，再以事务发布游标。相同键相同值可重放，不接受静默更正。
      commit(contract: { id: number; identity: string; listedAt: number | null; host: string },
        state: SettlementCheckpoint, rows: SettledFundingRecord[], now: number,
        checked?: FundingHistoryRange, fixing?: Repair | null, schedule?: SettlementSchedule | null) {
        return managed.withImmediateTransaction(() => {
          const id = contract.id || Number(start.run(contract.identity, contract.listedAt ?? 0, '{}').lastInsertRowid);
          for (const row of rows) {
            if (row.time < (contract.listedAt ?? EARLIEST) || row.time > now) throw Error('结算时间越界');
          }
          const added = packed?.merge(id, rows, conflict, true) ?? new Set<number>();
          if (!packed) for (const row of rows) {
            if (insert!.run(id, row.time, row.rate).changes) added.add(row.time);
            else if (one!.get(id, row.time)?.rate !== row.rate) conflict();
          }
          const kraken = contract.host === 'kraken';
          let changedTarget = false;
          const target = checked && fixing ? holeAt.get(id, fixing.from)! : null;
          if (checked && fixing && target && (!added.size || (target.step
            && (kraken || !changedInRepair(id, target, checked, added, state))))) {
            // 修复请求只覆盖原缺口。逐个扣除命中的时点，不能用缺口之外的旧周期重新拆分。
            const gap = gapBounds(id, target);
            let repaired = false;
            if (gap && added.size) {
              const remaining = (from: number, to: number) => {
                if (from > to) return;
                const left = Math.floor(from / 60_000) * 60_000;
                const right = Math.min(fixing.to, Math.floor(to / 60_000) * 60_000 + gap.interval - 1);
                addHole.run(id, left, right, now + DAY);
                updateInfo.run(id, left, from, to, gap.interval, 0, null);
              };
              let cursor = gap.from;
              const origin = Math.floor(gap.from / 60_000) * 60_000;
              for (const row of rows) {
                const offset = Math.floor(row.time / 60_000) * 60_000 - origin;
                const slot = gap.from + offset;
                if (offset % gap.interval || slot < cursor || slot > gap.to) continue;
                if (!repaired) removeHole.run(id, fixing.from);
                repaired = true;
                remaining(cursor, slot - gap.interval);
                cursor = slot + gap.interval;
              }
              if (repaired) remaining(cursor, gap.to);
            }
            if (!repaired) {
              // 没有补到预期时点。长缺口逐段走完才计一次。
              const resume = checked.to < fixing.to ? checked.to + 1 : null;
              updateInfo.run(id, fixing.from, gap?.from ?? null, gap?.to ?? null, gap?.interval ?? null,
                Number(target.checks ?? 0) + (resume ? 0 : 1), resume);
              delayHole.run(now + (resume ? 0 : DAY), id, fixing.from);
            }
          } else if (checked) {
            // 两侧保留足够的真实锚点以核对翻页接缝。按实际历史节奏找缺口，
            // 只有最近一页允许使用今日的结算条款。长缺口单次最多修复四天。
            const { from, to } = checked;
            const slice: SettledFundingRecord[] = [
              ...before(id, from).reverse(),
              ...records(id, from, to),
              ...after(id, to),
            ];
            const joined = slice.filter(r => r.time >= state.from && r.time <= state.to);
            const inferred = settlementGaps(joined, schedule, contract.host);
            const prior = joined.length ? overlaps.all(id, joined.at(-1)!.time, joined[0]!.time) : [];
            const keep = new Set<SettlementGap>();
            for (const hole of prior) {
              const start = Number(hole.start), end = Number(hole.end);
              if (start < state.from) continue;
              if (!rows.some(r => added.has(r.time) && r.time >= start && r.time <= end)) {
                if (kraken) continue;
                const right = joined.findIndex(r => r.time >= start);
                if (right < 1 || joined[right]!.time <= Number(hole.last ?? end)) continue;
                // 同一对真实结算之间只保留一个推断。证据不足时禁止另插一份。
                const revised = inferred.find(g => g.from > joined[right - 1]!.time && g.to < joined[right]!.time);
                const same = revised && revised.from === hole.first && revised.to === hole.last && revised.interval === hole.step;
                if (same || !newCadence(joined, right, added, revised?.interval)) {
                  if (revised) keep.add(revised);
                  continue;
                }
              }
              removeHole.run(id, start);
              if (state.repair.target === start) changedTarget = true;
            }
            for (const gap of inferred) {
              if (keep.has(gap)) continue;
              const left = Math.max(contract.listedAt ?? EARLIEST, Math.floor(gap.from / 60_000) * 60_000);
              const right = Math.min(state.to, Math.floor(gap.to / 60_000) * 60_000 + gap.interval - 1);
              // 翻页接缝的缺笔可能落在本页右界和下一条锚点之间。
              if (right < left) continue;
              const old = holeAt.get(id, left);
              addHole.run(id, left, right, now + (fixing ? DAY : 3_600_000));
              if (!old || Number(old.end) < right || (!old.step && Number(old.end) === right)) {
                updateInfo.run(id, left, gap.from, gap.to, gap.interval, 0, null);
              }
            }
          }
          const next = { ...state, count: state.count + added.size };
          const hole = repair(id, next.from);
          // 普通翻页可能已经填平原目标，不能把失败次数和翻页位置转给另一个缺口。
          if (changedTarget || (next.repair.target && next.repair.target !== hole?.from)) {
            next.repair = { failures: 0, at: 0 };
            next.repairPage = null;
          }
          if (next.cooldown > now) cooldown.run(contract.host, next.cooldown);
          save.run(JSON.stringify(next), id);
          return { id, state: next, hole };
        });
      },
    };
  } catch (error) { managed.close(); throw error; }
}
export class SettlementConflict extends Error {}
export type SettlementStore = ReturnType<typeof openSettlementStore>;
