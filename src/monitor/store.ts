// Monitor history in a database file of its own (monitor.sqlite), like the balance samples: the executor's database keeps
// its schema, so an older release still opens it after a rollback, and losing this file loses only the monitor history
// (the venues serve the last ~50 days of Anthropic, the oil history since 2026-04-01, the last 5000 Hynix hours and both
// markets' funding settlements again). Nothing here takes part in a trading decision.
import {
  expectSqliteNullableNumber,
  expectSqliteNumber,
  openManagedSqlite,
  queryRows,
  type SqliteRow,
} from '../core/sqlite-base.ts';
import type { AnthropicCandleRow } from '../vendor/anthropic-market.mjs';
import type { HynixCandleRow } from '../vendor/hynix-market.mjs';
import type { OilCandleRow } from '../vendor/oil-market.mjs';
import type { GoldOilCandleRow } from './goldoil-market.ts';
import type { HynixFundingRow, OilFundingRow } from '../vendor/settled-funding.mjs';
import type { FundingFact, FundingProof } from './funding-archive.ts';

export const MONITOR_FILE = 'monitor.sqlite';

export interface CandleWrite<Row = AnthropicCandleRow> {
  /** Rows to insert or overwrite by time. */
  rows: readonly Row[];
  /** Rows opening before this are deleted. */
  cutoff: number;
  /** Clears the table first: the history held in memory no longer matches what is stored. */
  replace?: boolean;
  /** Written in the same transaction, so the rows and their round's metadata never disagree. */
  state?: { key: string; value: unknown };
}

const decodeFundingFactRow = (row: SqliteRow) => ({
  time: expectSqliteNumber(row, 'time'),
  rate: expectSqliteNumber(row, 'rate'),
  special: expectSqliteNumber(row, 'special'),
});

const decodeFundingProof = (row: SqliteRow): FundingProof => ({
  from: expectSqliteNumber(row, 'from'),
  to: expectSqliteNumber(row, 'to'),
  checkedAt: expectSqliteNumber(row, 'checkedAt'),
});

const decodeAnthropicCandle = (row: SqliteRow): AnthropicCandleRow => ({
  time: expectSqliteNumber(row, 'time'),
  binance: expectSqliteNullableNumber(row, 'binance'),
  xyz: expectSqliteNullableNumber(row, 'xyz'),
  io: expectSqliteNullableNumber(row, 'io'),
  rh: expectSqliteNullableNumber(row, 'rh'),
});

const decodeOilCandle = (row: SqliteRow): OilCandleRow => ({
  time: expectSqliteNumber(row, 'time'),
  brent: expectSqliteNullableNumber(row, 'brent'),
  wti: expectSqliteNullableNumber(row, 'wti'),
});

const decodeGoldOilCandle = (row: SqliteRow): GoldOilCandleRow => ({
  time: expectSqliteNumber(row, 'time'),
  xau: expectSqliteNullableNumber(row, 'xau'),
  wti: expectSqliteNullableNumber(row, 'wti'),
  brent: expectSqliteNullableNumber(row, 'brent'),
});

const decodeHynixCandle = (row: SqliteRow): HynixCandleRow => ({
  time: expectSqliteNumber(row, 'time'),
  adr: expectSqliteNumber(row, 'adr'),
  ordinary: expectSqliteNumber(row, 'ordinary'),
});

const decodeOilFunding = (row: SqliteRow): OilFundingRow => ({
  time: expectSqliteNumber(row, 'time'),
  brent: expectSqliteNullableNumber(row, 'brent'),
  wti: expectSqliteNullableNumber(row, 'wti'),
});

const decodeHynixFunding = (row: SqliteRow): HynixFundingRow => ({
  time: expectSqliteNumber(row, 'time'),
  adr: expectSqliteNullableNumber(row, 'adr'),
  ordinary: expectSqliteNullableNumber(row, 'ordinary'),
});

export function createMonitorStore({ file, now = Date.now }: { file: string; now?: () => number }) {
  const managed = openManagedSqlite(file, {
    busyTimeoutMs: 2000,
    cacheSize: -512,
    initSql: `
      CREATE TABLE IF NOT EXISTS anthropic_candles (time INTEGER PRIMARY KEY, binance REAL, xyz REAL, io REAL, rh REAL);
      CREATE TABLE IF NOT EXISTS oil_candles (time INTEGER PRIMARY KEY, brent REAL, wti REAL);
      CREATE TABLE IF NOT EXISTS goldoil_candles (time INTEGER PRIMARY KEY, xau REAL, wti REAL, brent REAL);
      CREATE TABLE IF NOT EXISTS hynix_candles (time INTEGER PRIMARY KEY, adr REAL NOT NULL, ordinary REAL NOT NULL);
      CREATE TABLE IF NOT EXISTS oil_funding (time INTEGER PRIMARY KEY, brent REAL, wti REAL);
      CREATE TABLE IF NOT EXISTS hynix_funding (time INTEGER PRIMARY KEY, adr REAL, ordinary REAL);
      CREATE TABLE IF NOT EXISTS funding_facts (series TEXT NOT NULL, time INTEGER NOT NULL, rate REAL NOT NULL, special INTEGER NOT NULL, PRIMARY KEY(series, time));
      CREATE TABLE IF NOT EXISTS funding_reads (series TEXT NOT NULL, start INTEGER NOT NULL, end INTEGER NOT NULL, checked_at INTEGER NOT NULL, PRIMARY KEY(series, start));
      CREATE TABLE IF NOT EXISTS monitor_state (key TEXT PRIMARY KEY, json TEXT NOT NULL, updated_at INTEGER NOT NULL);
    `,
  });
  const { db } = managed;
  const upsertCandle = db.prepare(`INSERT INTO anthropic_candles(time, binance, xyz, io, rh) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(time) DO UPDATE SET binance = excluded.binance, xyz = excluded.xyz, io = excluded.io, rh = excluded.rh`);
  const pruneCandles = db.prepare('DELETE FROM anthropic_candles WHERE time < ?');
  const upsertOil = db.prepare(`INSERT INTO oil_candles(time, brent, wti) VALUES (?, ?, ?)
    ON CONFLICT(time) DO UPDATE SET brent = excluded.brent, wti = excluded.wti`);
  const pruneOil = db.prepare('DELETE FROM oil_candles WHERE time < ?');
  const upsertGoldOil = db.prepare(`INSERT INTO goldoil_candles(time, xau, wti, brent) VALUES (?, ?, ?, ?)
    ON CONFLICT(time) DO UPDATE SET xau = excluded.xau, wti = excluded.wti, brent = excluded.brent`);
  const pruneGoldOil = db.prepare('DELETE FROM goldoil_candles WHERE time < ?');
  const upsertHynix = db.prepare(`INSERT INTO hynix_candles(time, adr, ordinary) VALUES (?, ?, ?)
    ON CONFLICT(time) DO UPDATE SET adr = excluded.adr, ordinary = excluded.ordinary`);
  const pruneHynix = db.prepare('DELETE FROM hynix_candles WHERE time < ?');
  const upsertOilFunding = db.prepare(`INSERT INTO oil_funding(time, brent, wti) VALUES (?, ?, ?)
    ON CONFLICT(time) DO UPDATE SET brent = excluded.brent, wti = excluded.wti`);
  const pruneOilFunding = db.prepare('DELETE FROM oil_funding WHERE time < ?');
  const upsertHynixFunding = db.prepare(`INSERT INTO hynix_funding(time, adr, ordinary) VALUES (?, ?, ?)
    ON CONFLICT(time) DO UPDATE SET adr = excluded.adr, ordinary = excluded.ordinary`);
  const pruneHynixFunding = db.prepare('DELETE FROM hynix_funding WHERE time < ?');
  const upsertState = db.prepare(`INSERT INTO monitor_state(key, json, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at`);
  const selectState = db.prepare('SELECT json, updated_at FROM monitor_state WHERE key = ?');
  const deleteState = db.prepare('DELETE FROM monitor_state WHERE key = ?');
  const selectFundingFacts = db.prepare('SELECT time, rate, special FROM funding_facts WHERE series=? ORDER BY time');
  const selectFundingReads = db.prepare('SELECT start AS "from", end AS "to", checked_at AS checkedAt FROM funding_reads WHERE series=? ORDER BY start');
  const insertFundingFact = db.prepare('INSERT INTO funding_facts(series, time, rate, special) VALUES (?, ?, ?, ?)');
  const deleteFundingRead = db.prepare('DELETE FROM funding_reads WHERE series=? AND start=?');
  const insertFundingRead = db.prepare('INSERT INTO funding_reads(series, start, end, checked_at) VALUES (?, ?, ?, ?)');
  const pruneFundingFacts = db.prepare('DELETE FROM funding_facts WHERE series=? AND time<?');
  const selectCandles = db.prepare('SELECT time, binance, xyz, io, rh FROM anthropic_candles ORDER BY time');
  const selectOilCandles = db.prepare('SELECT time, brent, wti FROM oil_candles ORDER BY time');
  const selectGoldOilCandles = db.prepare('SELECT time, xau, wti, brent FROM goldoil_candles ORDER BY time');
  const selectHynixCandles = db.prepare('SELECT time, adr, ordinary FROM hynix_candles ORDER BY time');
  const selectOilFunding = db.prepare('SELECT time, brent, wti FROM oil_funding ORDER BY time');
  const selectHynixFunding = db.prepare('SELECT time, adr, ordinary FROM hynix_funding ORDER BY time');

  function writeState(key: string, value: unknown): void { upsertState.run(key, JSON.stringify(value), now()); }
  /** One transaction: the rows, the retention cut and the round's state. Returns how many rows the cut removed. */
  function writeRows<Row>(table: string, upsert: (row: Row) => void, prune: { run(cutoff: number): { changes: number | bigint } }, { rows, cutoff, replace = false, state }: CandleWrite<Row>): number {
    return managed.withImmediateTransaction(() => {
      if (replace) db.exec(`DELETE FROM ${table}`);
      for (const row of rows) upsert(row);
      const removed = Number(prune.run(cutoff).changes);
      if (state) writeState(state.key, state.value);
      return removed;
    });
  }

  const checkpointPassive = () => {
    const res = managed.checkpointPassive();
    if (res.ok && !res.skipped && res.busy === 0 && res.logFrames > 0 && res.checkpointedFrames === res.logFrames) {
      try {
        try { db.exec('PRAGMA busy_timeout = 0; PRAGMA wal_checkpoint(TRUNCATE);'); }
        finally { db.exec('PRAGMA busy_timeout = 2000;'); }
      } catch { /* best effort */ }
    }
    return res;
  };
  const checkpointTimer = file !== ':memory:' ? setInterval(() => { checkpointPassive(); }, 10 * 60_000) : null;
  checkpointTimer?.unref?.();

  return {
    loadFundingFacts(series: string): { records: FundingFact[]; proofs: FundingProof[] } {
      const rows = queryRows(selectFundingFacts, decodeFundingFactRow, series);
      const proofs = queryRows(selectFundingReads, decodeFundingProof, series);
      return { records: rows.map(({ time, rate, special }) => ({ time, rate, ...(special ? { special: true } : {}) })), proofs };
    },
    writeFundingFacts(series: string, added: FundingFact[], cutoff: number, removed: FundingProof[], confirmed: FundingProof[]): void {
      managed.withImmediateTransaction(() => {
        for (const row of added) insertFundingFact.run(series, row.time, row.rate, Number(Boolean(row.special)));
        for (const range of removed) deleteFundingRead.run(series, range.from);
        for (const range of confirmed) insertFundingRead.run(series, range.from, range.to, range.checkedAt);
        pruneFundingFacts.run(series, cutoff);
      });
    },
    /** Every stored candle row, oldest first. */
    candles(): AnthropicCandleRow[] {
      return queryRows(selectCandles, decodeAnthropicCandle);
    },
    /** One transaction: the rows, the retention cut and the round's state. Returns how many rows the cut removed. */
    writeCandles: (write: CandleWrite): number => writeRows('anthropic_candles', row => upsertCandle.run(row.time, row.binance, row.xyz, row.io, row.rh), pruneCandles, write),
    /** Every stored oil row (Brent and WTI closes), oldest first. */
    oilCandles(): OilCandleRow[] {
      return queryRows(selectOilCandles, decodeOilCandle);
    },
    writeOilCandles: (write: CandleWrite<OilCandleRow>): number => writeRows('oil_candles', row => upsertOil.run(row.time, row.brent, row.wti), pruneOil, write),
    /** M-2f: every stored gold/oil row (XAU, WTI and Brent 15-minute mark closes, null where a leg had no bar), oldest first. */
    goldOilCandles(): GoldOilCandleRow[] {
      return queryRows(selectGoldOilCandles, decodeGoldOilCandle);
    },
    writeGoldOilCandles: (write: CandleWrite<GoldOilCandleRow>): number => writeRows('goldoil_candles', row => upsertGoldOil.run(row.time, row.xau, row.wti, row.brent), pruneGoldOil, write),
    /** Every stored Hynix hour (ADR and ordinary-share closes), oldest first. */
    hynixCandles(): HynixCandleRow[] {
      return queryRows(selectHynixCandles, decodeHynixCandle);
    },
    writeHynixCandles: (write: CandleWrite<HynixCandleRow>): number => writeRows('hynix_candles', row => upsertHynix.run(row.time, row.adr, row.ordinary), pruneHynix, write),
    /** Every stored oil settlement (each leg's settled rate, null when that leg had none), oldest first. */
    oilFunding(): OilFundingRow[] {
      return queryRows(selectOilFunding, decodeOilFunding);
    },
    writeOilFunding: (write: CandleWrite<OilFundingRow>): number => writeRows('oil_funding', row => upsertOilFunding.run(row.time, row.brent, row.wti), pruneOilFunding, write),
    /** Every stored Hynix settlement hour, oldest first. */
    hynixFunding(): HynixFundingRow[] {
      return queryRows(selectHynixFunding, decodeHynixFunding);
    },
    writeHynixFunding: (write: CandleWrite<HynixFundingRow>): number => writeRows('hynix_funding', row => upsertHynixFunding.run(row.time, row.adr, row.ordinary), pruneHynixFunding, write),
    /** null when the key was never written; a value that no longer parses throws. */
    readState(key: string): { value: unknown; updatedAt: number } | null {
      const row = selectState.get(key) as { json: string; updated_at: number } | undefined;
      return row ? { value: JSON.parse(row.json) as unknown, updatedAt: row.updated_at } : null;
    },
    writeState,
    /** One transaction: the values written and the keys removed (an imported alert config replacing the saved one). */
    commitStates(writes: readonly (readonly [string, unknown])[], removes: readonly string[] = []): void {
      managed.withImmediateTransaction(() => {
        for (const [key, value] of writes) writeState(key, value);
        for (const key of removes) deleteState.run(key);
      });
    },
    checkpointPassive,
    close: (): void => { if (checkpointTimer) clearInterval(checkpointTimer); managed.close(); },
  };
}
export type MonitorStore = ReturnType<typeof createMonitorStore>;
