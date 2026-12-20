import assert from 'node:assert/strict';
import { test } from 'node:test';
import { shortlistOpportunities } from '../../src/monitor-perpetual/perpetual-shortlist.ts';
import { pendingScannerSortCount } from '../../src/monitor-perpetual/perpetual-scanner-sort.ts';
import { createPerpetualDisplay, PERPETUAL_SNAPSHOT_POLL_MS } from '../../src/monitor-perpetual/perpetual-display.ts';

const now = 1_800_000_000_000;
const budget = { takerOverrides: {}, slippagePercent: 0.1 };
const row = (base, fee, spread = 0.5) => {
  const quote = (exchange, price, fundingRate) => ({ exchange, symbol: base + 'USDT', base, quoteCurrency: 'USDT',
    bid: price, ask: price, receivedAt: now, bidAskAt: now, fundingAt: now, fundingIntervalHours: 8, nextFundingAt: now + 60000, fundingRate });
  return { base, long: quote('binance', 100, 0), short: quote('gate', 100 + spread, fee), spreadPercent: spread,
    netSpreadPercent: spread - 0.3, roundTripFeePercent: 0.2, updatedAt: now, crossCurrency: false };
};
const picks = (rows, funding = true) => shortlistOpportunities(rows, funding, budget, now, 30000);

test('shortlist compares every matched direction, one per base, without moving manual rankings', () => {
  const rows = Array.from({ length: 40 }, (_, i) => row('S' + i, 0.0001, 0.1));
  rows.push(row('ETH', 0.003), row('BTC', 0.005, -0.3), row('SOL', 0.002), row('ETH', 0.006), row('XRP', 0.0015));
  const result = picks(rows);
  assert.equal(result.positive, 5);
  assert.equal(result.bases, 4);
  assert.deepEqual(result.leaders.map(item => item.row.base), ['ETH', 'BTC', 'SOL']);
  assert.equal(result.leaders[0].row, rows.at(-2));
  assert.ok(Math.abs(result.leaders[0].net - 1.5) < 1e-8);
  assert.equal(picks(rows, false).positive, 4);
  assert.equal(picks([row('X', 0, 0.1)], false).leaders.length, 0);
  assert.equal(rows[0].base, 'S0');
});

test('stale, misaligned, crossed, delisting, unsupported and unpriced rows never lead, nor does carry lost to the book', () => {
  for (const patch of [{ bidAskAt: now - 5001 }, { receivedAt: now - 30001 }, { fundingAt: now - 300001 },
    { fundingIntervalHours: null }, { nextFundingAt: now }, { ask: null }, { bid: 110 }, { bid: 96 },
    { delisting: true }, { delistingAt: now + 60000 }, { exchange: 'variational' }, { comparable: false }]) {
    const candidate = row('ETH', 0.005);
    Object.assign(candidate.long, patch);
    assert.deepEqual(picks([candidate]).leaders, [], JSON.stringify(patch));
  }
  for (const patch of [{ crossCurrency: true }, { netUnavailableReason: 'mark' }, { roundTripFeePercent: null }]) {
    assert.deepEqual(picks([{ ...row('X', 0.005), ...patch }]).leaders, []);
  }
});

test('sort progress follows only the required data and selected leg, never the unrelated filter backlog', () => {
  const rows = [row('ETH', 0.005)], data = { now, metrics: { 'binance:ETHUSDT': { status: 'unsupported' } } };
  assert.equal(pendingScannerSortCount(rows, { column: 'roc' }, data), 0);
  assert.equal(pendingScannerSortCount(rows, { column: 'volume', leg: 'long' }, data), 0);
  assert.equal(pendingScannerSortCount(rows, { column: 'volume', leg: 'short' }, data), 1);
  assert.equal(pendingScannerSortCount(rows, { column: 'history30d' }, data), 1);
  rows[0].long.delistingAt = now;
  assert.equal(pendingScannerSortCount(rows, { column: 'history30d' }, data), 0);
  assert.equal(pendingScannerSortCount(rows, { column: 'volume', leg: 'short' }, data), 0);
});

test('stream bursts keep only the newest frame for 200ms, with independent background and HTTP pacing', () => {
  const frames = [];
  let delay, flush, now = 0;
  const display = createPerpetualDisplay({ now: () => now, onData: frame => frames.push(frame),
    schedule: (fn, ms) => { delay = ms; flush = fn; return 1; }, cancel: () => { flush = null; } });
  display.accept(1); display.accept(2); display.accept(3);
  assert.equal(delay, 200);
  assert.deepEqual(frames, [1]);
  now = 200; flush();
  assert.deepEqual(frames, [1, 3]);
  now = 1000; display.accept(4);
  assert.deepEqual(frames, [1, 3, 4]);
  display.accept(5); display.stop(); assert.equal(flush, null);
  assert.equal(PERPETUAL_SNAPSHOT_POLL_MS, 20000);
});
