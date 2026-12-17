// Monitor history in a database file of its own (monitor.sqlite), like the balance samples: the executor's database keeps
// its schema, so an older release still opens it after a rollback, and losing this file loses only the monitor history
// (the venues serve the last ~50 days of Anthropic, the oil history since 2026-04-01, the last 5000 Hynix hours and both
// markets' funding settlements again). Nothing here takes part in a trading decision.
import { DatabaseSync } from 'node:sqlite';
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

export function createMonitorStore({ file, now = Date.now }: { file: string; now?: () => number }) {
  const db = new DatabaseSync(file);
  try {
    db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=2000; PRAGMA cache_size=-512; PRAGMA temp_store=FILE; PRAGMA journal_size_limit=4194304;
    CREATE TABLE IF NOT EXISTS anthropic_candles (time INTEGER PRIMARY KEY, binance REAL, xyz REAL, io REAL, rh REAL);
    CREATE TABLE IF NOT EXISTS oil_candles (time INTEGER PRIMARY KEY, brent REAL, wti REAL);
    CREATE TABLE IF NOT EXISTS goldoil_candles (time INTEGER PRIMARY KEY, xau REAL, wti REAL, brent REAL);
    CREATE TABLE IF NOT EXISTS hynix_candles (time INTEGER PRIMARY KEY, adr REAL NOT NULL, ordinary REAL NOT NULL);
    CREATE TABLE IF NOT EXISTS oil_funding (time INTEGER PRIMARY KEY, brent REAL, wti REAL);
    CREATE TABLE IF NOT EXISTS hynix_funding (time INTEGER PRIMARY KEY, adr REAL, ordinary REAL);
    CREATE TABLE IF NOT EXISTS funding_facts (series TEXT NOT NULL, time INTEGER NOT NULL, rate REAL NOT NULL, special INTEGER NOT NULL, PRIMARY KEY(series, time));
    CREATE TABLE IF NOT EXISTS funding_reads (series TEXT NOT NULL, start INTEGER NOT NULL, end INTEGER NOT NULL, checked_at INTEGER NOT NULL, PRIMARY KEY(series, start));
    CREATE TABLE IF NOT EXISTS monitor_state (key TEXT PRIMARY KEY, json TEXT NOT NULL, updated_at INTEGER NOT NULL);`);
  } catch (error) { db.close(); throw error; }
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
    db.exec('BEGIN IMMEDIATE');
    try {
      if (replace) db.exec(`DELETE FROM ${table}`);
      for (const row of rows) upsert(row);
      const removed = Number(prune.run(cutoff).changes);
      if (state) writeState(state.key, state.value);
      db.exec('COMMIT');
      return removed;
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }

  return {
    loadFundingFacts(series: string): { records: FundingFact[]; proofs: FundingProof[] } {
      const rows = selectFundingFacts.all(series) as unknown as { time: number; rate: number; special: number }[];
      const proofs = selectFundingReads.all(series) as unknown as FundingProof[];
      return { records: rows.map(({ time, rate, special }) => ({ time, rate, ...(special ? { special: true } : {}) })), proofs };
    },
    writeFundingFacts(series: string, added: FundingFact[], cutoff: number, removed: FundingProof[], confirmed: FundingProof[]): void {
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const row of added) insertFundingFact.run(series, row.time, row.rate, Number(Boolean(row.special)));
        for (const range of removed) deleteFundingRead.run(series, range.from);
        for (const range of confirmed) insertFundingRead.run(series, range.from, range.to, range.checkedAt);
        pruneFundingFacts.run(series, cutoff);
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    },
    /** Every stored candle row, oldest first. */
    candles(): AnthropicCandleRow[] {
      return selectCandles.all() as unknown as AnthropicCandleRow[];
    },
    /** One transaction: the rows, the retention cut and the round's state. Returns how many rows the cut removed. */
    writeCandles: (write: CandleWrite): number => writeRows('anthropic_candles', row => upsertCandle.run(row.time, row.binance, row.xyz, row.io, row.rh), pruneCandles, write),
    /** Every stored oil row (Brent and WTI closes), oldest first. */
    oilCandles(): OilCandleRow[] {
      return selectOilCandles.all() as unknown as OilCandleRow[];
    },
    writeOilCandles: (write: CandleWrite<OilCandleRow>): number => writeRows('oil_candles', row => upsertOil.run(row.time, row.brent, row.wti), pruneOil, write),
    /** M-2f: every stored gold/oil row (XAU, WTI and Brent 15-minute mark closes, null where a leg had no bar), oldest first. */
    goldOilCandles(): GoldOilCandleRow[] {
      return selectGoldOilCandles.all() as unknown as GoldOilCandleRow[];
    },
    writeGoldOilCandles: (write: CandleWrite<GoldOilCandleRow>): number => writeRows('goldoil_candles', row => upsertGoldOil.run(row.time, row.xau, row.wti, row.brent), pruneGoldOil, write),
    /** Every stored Hynix hour (ADR and ordinary-share closes), oldest first. */
    hynixCandles(): HynixCandleRow[] {
      return selectHynixCandles.all() as unknown as HynixCandleRow[];
    },
    writeHynixCandles: (write: CandleWrite<HynixCandleRow>): number => writeRows('hynix_candles', row => upsertHynix.run(row.time, row.adr, row.ordinary), pruneHynix, write),
    /** Every stored oil settlement (each leg's settled rate, null when that leg had none), oldest first. */
    oilFunding(): OilFundingRow[] {
      return selectOilFunding.all() as unknown as OilFundingRow[];
    },
    writeOilFunding: (write: CandleWrite<OilFundingRow>): number => writeRows('oil_funding', row => upsertOilFunding.run(row.time, row.brent, row.wti), pruneOilFunding, write),
    /** Every stored Hynix settlement hour, oldest first. */
    hynixFunding(): HynixFundingRow[] {
      return selectHynixFunding.all() as unknown as HynixFundingRow[];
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
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const [key, value] of writes) writeState(key, value);
        for (const key of removes) deleteState.run(key);
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    },
    close: (): void => db.close(),
  };
}
export type MonitorStore = ReturnType<typeof createMonitorStore>;
