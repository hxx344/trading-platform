import assert from 'node:assert/strict';
import { test } from 'node:test';
import { perpetualSpreadKey } from '../../../src/vendor/perpetual-spreads.ts';
import { shortlistOpportunities } from '../../src/monitor-perpetual/perpetual-shortlist.ts';
import { keepPositions, rankingKey } from '../../src/monitor-perpetual/perpetual-ranking-order.ts';
import { defaultStrictFundingStabilityFilter } from '../../src/monitor-perpetual/perpetual-truth.ts';
import { scannerHistoryPairKey } from '../../src/monitor-perpetual/perpetual-scanner-filters.ts';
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

test('ranking keeps live objects in their slots as history batches arrive, including both directions of one base', () => {
  const a = row('ETH', .003), b = row('BTC', .002);
  const reverse = { ...a, long: a.short, short: a.long };
  const keys = [a, b, reverse].map(rankingKey);
  const next = row('ETH', .0008), backfill = row('NEW', .008);
  const live = [backfill, reverse, b, next];
  const ordered = keepPositions(live, keys, rankingKey);
  assert.deepEqual(ordered, [next, b, reverse, backfill]);
  assert.equal(ordered[0], next);
  assert.equal(live[0], backfill);
  assert.deepEqual(keepPositions([reverse, backfill, next], keys, rankingKey), [next, backfill, reverse]);
  assert.deepEqual(keepPositions([reverse, b], keys, rankingKey), [reverse, b]);
  assert.deepEqual(keepPositions([backfill, reverse, b], [...keys, rankingKey(backfill)], rankingKey, 2), [reverse, b, backfill]);
  // A new pair for BTC cannot take over its existing lead when ETH drops out.
  const other = { ...b, long: b.short, short: b.long };
  assert.deepEqual(keepPositions([other, b], keys, rankingKey, 0), [b, other]);
  assert.deepEqual(keepPositions([], keys, rankingKey), []);
  const relisted = { ...next, long: { ...next.long, listedAt: now } };
  assert.deepEqual(keepPositions([backfill, relisted, b, reverse], keys, rankingKey), [backfill, b, reverse, relisted]);
});

test('a reading slot retains an eligible pair outside the top three, never a stale, rejected or relisted pair', () => {
  const a = row('ETH', .008), b = row('BTC', .005), c = row('SOL', .004);
  const displayed = new Map([a, b, c].map(r => [r.base, rankingKey(r)]));
  const next = row('ETH', .0018), other = row('ETH', .012), extra = row('NEW', .009);
  Object.assign(other.short, { exchange: 'okx', takerFeeRate: .0005, takerFeeSource: 'okx-standard', takerFeeAt: now });
  const current = [other, extra, c, b, next];
  const retained = (rows, options = {}) => shortlistOpportunities(rows, true, budget, now, 30000,
    { displayed, ...options }).leaders.map(item => item.row);
  assert.deepEqual(retained(current), [next, b, c]);
  assert.deepEqual(retained(current.toReversed()), [next, b, c]);
  assert.deepEqual(picks(current).leaders.map(item => item.row), [other, extra, b]);
  for (const patch of [{ bidAskAt: now - 6000 }, { reduceOnly: true }, { listedAt: now }, { fundingRate: 0 }]) {
    const changed = { ...next, short: { ...next.short, ...patch } };
    assert.deepEqual(retained([changed, extra, b, c]), [extra, b, c], JSON.stringify(patch));
  }
  assert.deepEqual(retained([extra, b, c, next], {
    depthReport: { items: { [perpetualSpreadKey(next)]: { status: 'insufficient' } } },
  }), [extra, b, c]);
});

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

test('shortlistOpportunities under strict fundingStabilityFilter spotlights CAP-like 30d steady earners over unstable spikes', () => {
  // CAP-like steady earner: 0.00024/8h (~0.072%/day -> 24h net < 0 vs 0.30% cost, but 30d settled = +2.16% >> 0.30% cost!).
  const steady = row('CAP', 0.00024, 0.02);
  // High-rate unstable spike: huge current 8h rate (0.004) but fails 30d stability (60% positive, 5d negative streak).
  const spike = row('SPIKE', 0.004, 0.02);
  // Second steady coin with slightly lower score than CAP.
  const steady2 = row('STEADY2', 0.00018, 0.02);
  // Tiny 30d net (+0.15%) that cannot even cover 0.30% round-trip cost.
  const tiny = row('TINY', 0.00005, 0.02);

  const mkEntry = (r, m30, m7, net30, net7) => [scannerHistoryPairKey(r), {
    720: { hours: 720, asOf: now, longPercent: 0, shortPercent: net30, netPercent: net30, longCount: 90, shortCount: 90, status: 'ready', reason: '', stability: { days: 30, status: 'ready', reason: '', validDays: 30, totalDays: 30, forward: m30, reverse: m30 } },
    168: { hours: 168, asOf: now, longPercent: 0, shortPercent: net7, netPercent: net7, longCount: 21, shortCount: 21, status: 'ready', reason: '', stability: { days: 7, status: 'ready', reason: '', validDays: 7, totalDays: 7, forward: m7, reverse: m7 } },
  }];
  const scannerHistory = Object.fromEntries([
    mkEntry(steady, { positiveDays: 27, positiveRatio: 0.9, worstDayPercent: -0.01, longestNegativeDays: 1, maxDrawdownPercent: 0.04, meanDayPercent: 0.072 }, { positiveDays: 6, positiveRatio: 6 / 7, worstDayPercent: -0.01, longestNegativeDays: 1, maxDrawdownPercent: 0.01, meanDayPercent: 0.07 }, 2.16, 0.49),
    mkEntry(spike, { positiveDays: 18, positiveRatio: 0.6, worstDayPercent: -0.1, longestNegativeDays: 5, maxDrawdownPercent: 0.4, meanDayPercent: 0.09 }, { positiveDays: 4, positiveRatio: 4 / 7, worstDayPercent: -0.08, longestNegativeDays: 2, maxDrawdownPercent: 0.2, meanDayPercent: 0.05 }, 2.7, 0.35),
    mkEntry(steady2, { positiveDays: 25, positiveRatio: 25 / 30, worstDayPercent: -0.02, longestNegativeDays: 2, maxDrawdownPercent: 0.09, meanDayPercent: 0.055 }, { positiveDays: 5, positiveRatio: 5 / 7, worstDayPercent: -0.01, longestNegativeDays: 1, maxDrawdownPercent: 0.02, meanDayPercent: 0.05 }, 1.65, 0.35),
    mkEntry(tiny, { positiveDays: 28, positiveRatio: 28 / 30, worstDayPercent: 0, longestNegativeDays: 0, maxDrawdownPercent: 0, meanDayPercent: 0.005 }, { positiveDays: 7, positiveRatio: 1, worstDayPercent: 0, longestNegativeDays: 0, maxDrawdownPercent: 0, meanDayPercent: 0.005 }, 0.15, 0.035),
  ]);
  const res = shortlistOpportunities([spike, steady2, tiny, steady], true, budget, now, 30_000, {
    scannerHistory,
    fundingStabilityFilter: defaultStrictFundingStabilityFilter,
  });
  assert.deepEqual(res.leaders.map(x => x.row.base), ['CAP', 'STEADY2']);
  assert.ok(res.leaders[0].stabilityScore > res.leaders[1].stabilityScore);
  assert.ok(Math.abs(res.leaders[0].net - (2.16 - 0.30)) < 1e-8);
});
