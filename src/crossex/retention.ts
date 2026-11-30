// Housekeeping for crossex.sqlite (docs/crossex.md《排队上限、执行锁恢复与历史行清理》): deletes rows that no page or
// route reads any more. Orders, executions and the request (idempotency) records are never touched.
// - live_previews: never confirmed and expired over a day ago (a confirm refuses an expired preview).
// - live_trades / live_account_book: older than 90 days and outside the newest 200 of the current connection version,
//   in the order live-runtime.mjs historyRows reads them (created_at DESC, rowid). The trade sync looks back 60 s from
//   its last round and the book sync follows its checkpoint, so neither reads a row this old; a trade Gate reported
//   again after 90 days would be stored anew without the comparison against its old row.
// - terminal_candles: beyond the newest 480 of a contract and interval. The terminal reads the newest 240 before the
//   current bar; only a clock set back by more than 240 bars would have shown older ones, and those are public data
//   read again once the clock is right.
// A round deletes at most PRUNE_BATCH rows of a table and reads the candle table by key ranges, one contract and
// interval at a time (never the whole table), so a first run on a large database does not hold the event loop.
import { CANDLE_LIMIT } from '../vendor/crossex/terminal-intervals.ts';
import type { CrossexStore } from './store.ts';

export const PREVIEW_KEEP_MS = 86_400_000;
export const HISTORY_KEEP_MS = 90 * 86_400_000;
/** live-runtime.mjs historyRows: the rows of the current version a view returns. */
export const HISTORY_VISIBLE_ROWS = 200;
export const CANDLE_KEEP = 2 * CANDLE_LIMIT;
export const PRUNE_BATCH = 5000;
export const PRUNE_EVERY_MS = 86_400_000;
/** The pause before the next round when a table still had rows to delete. */
export const PRUNE_CONTINUE_MS = 5_000;

export interface PruneResult { deleted: Record<string, number>; more: boolean }

export function pruneCrossexHistory(store: Pick<CrossexStore, 'db' | 'transaction'>, now: number, batch = PRUNE_BATCH): PruneResult {
  const db = store.db;
  const tables = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map(row => row.name));
  const deleted: Record<string, number> = {};
  const run = (table: string, sql: string, ...values: (string | number)[]): void => {
    if (!tables.has(table)) return;
    deleted[table] = Number(store.transaction(() => db.prepare(sql).run(...values).changes));
  };
  let version = 0;
  if (tables.has('live_connection')) {
    const row = db.prepare('SELECT json FROM live_connection WHERE singleton=1').get() as { json: string } | undefined;
    const value = row ? (JSON.parse(row.json) as { version?: unknown }).version : undefined;
    if (typeof value === 'number' && Number.isSafeInteger(value)) version = value;
  }
  run('live_previews', 'DELETE FROM live_previews WHERE id IN (SELECT id FROM live_previews WHERE consumed=0 AND expires_at<? LIMIT ?)', now - PREVIEW_KEEP_MS, batch);
  for (const table of ['live_trades', 'live_account_book']) {
    run(table, `DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} WHERE created_at<?
      AND rowid NOT IN (SELECT rowid FROM ${table} WHERE version=? ORDER BY created_at DESC, rowid LIMIT ?) LIMIT ?)`, now - HISTORY_KEEP_MS, version, HISTORY_VISIBLE_ROWS, batch);
  }
  if (tables.has('terminal_candles')) {
    // The primary key is (identity, interval, opened_at): each step below is a seek or a short range of it.
    const firstGroup = db.prepare('SELECT identity, interval FROM terminal_candles ORDER BY identity, interval LIMIT 1');
    const nextGroup = db.prepare('SELECT identity, interval FROM terminal_candles WHERE (identity, interval) > (?, ?) ORDER BY identity, interval LIMIT 1');
    const oldestKept = db.prepare('SELECT opened_at FROM terminal_candles WHERE identity=? AND interval=? ORDER BY opened_at DESC LIMIT 1 OFFSET ?');
    const remove = db.prepare(`DELETE FROM terminal_candles WHERE identity=? AND interval=? AND opened_at IN (
      SELECT opened_at FROM terminal_candles WHERE identity=? AND interval=? AND opened_at<? ORDER BY opened_at LIMIT ?)`);
    type Group = { identity: string; interval: string };
    let left = batch;
    // One transaction (one fsync) for the round's deletes.
    store.transaction(() => {
      for (let group = firstGroup.get() as Group | undefined; group && left > 0; group = nextGroup.get(group.identity, group.interval) as Group | undefined) {
        const kept = oldestKept.get(group.identity, group.interval, CANDLE_KEEP - 1) as { opened_at: number } | undefined;
        if (kept) left -= Number(remove.run(group.identity, group.interval, group.identity, group.interval, kept.opened_at, left).changes);
      }
    });
    deleted.terminal_candles = batch - left;
  }
  return { deleted, more: Object.values(deleted).some(count => count >= batch) };
}
