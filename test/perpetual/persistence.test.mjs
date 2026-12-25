import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createPerpetualPersistence, SHORT_TERM_WINDOW_SEC } from '../../src/monitor/perpetual-persistence.ts';
import { perpetualSpreadKey } from '../../src/vendor/perpetual-spreads.ts';

const T0 = 1_800_000_000_000;

function makeQuote(exchange, base, now, extra = {}) {
  const symbol = `${base}USDT`;
  return {
    exchange,
    symbol,
    base,
    quoteCurrency: 'USDT',
    bid: 100,
    ask: 100.1,
    mark: 100.05,
    receivedAt: now,
    bidAskAt: now,
    markAt: now,
    fundingAt: now,
    fundingRate: 0.0001,
    fundingIntervalHours: 8,
    comparable: true,
    historyIdentity: `${exchange}:${symbol}:v1`,
    ...extra,
  };
}

test('1s ring tracks continuous positive spread/funding streaks, ratios and medians', () => {
  let now = T0;
  const tracker = createPerpetualPersistence({ clock: () => now });
  const key = perpetualSpreadKey({
    base: 'BTC',
    long: { exchange: 'binance', symbol: 'BTCUSDT' },
    short: { exchange: 'bybit', symbol: 'BTCUSDT' },
  });

  // 5 consecutive seconds of positive spread & positive 8h funding spread.
  for (let i = 0; i < 5; i++) {
    now = T0 + i * 1_000;
    const spreadBps = 10 + i * 5; // ask=100, short bid = 100.10, 100.15, 100.20, 100.25, 100.30
    const longQ = makeQuote('binance', 'BTC', now, { bid: 99.9, ask: 100, fundingRate: 0.0001 });
    const shortQ = makeQuote('bybit', 'BTC', now, { bid: 100 + spreadBps / 100, ask: 100.5, fundingRate: 0.0004 + i * 0.0001 });
    tracker.observe([longQ, shortQ], now);
  }

  const s5 = tracker.get(key, now);
  assert.ok(s5);
  assert.equal(s5.windowSec, SHORT_TERM_WINDOW_SEC);
  assert.equal(s5.samples, 5);
  assert.equal(s5.continuousPositiveSpreadSec, 5);
  assert.equal(s5.continuousPositiveFundingSec, 5);
  assert.equal(s5.positiveSpreadRatio, 1);
  assert.equal(s5.positiveFundingRatio, 1);
  assert.ok(Math.abs(s5.minSpreadPct - 0.1) < 1e-4);
  assert.ok(Math.abs(s5.medianSpreadPct - 0.2) < 1e-4);
  assert.ok(Math.abs(s5.minFundingSpread8hPct - 0.03) < 1e-4);
  assert.ok(Math.abs(s5.medianFundingSpread8hPct - 0.05) < 1e-4);

  // Tick 6: funding flips negative while spread stays positive.
  now = T0 + 5_000;
  tracker.watch([{ base: 'BTC', longKey: 'binance:BTCUSDT', shortKey: 'bybit:BTCUSDT' }], now);
  tracker.observe([
    makeQuote('binance', 'BTC', now, { bid: 99.9, ask: 100, fundingRate: 0.0005 }),
    makeQuote('bybit', 'BTC', now, { bid: 100.2, ask: 100.4, fundingRate: 0.0001 }),
  ], now);

  const s6 = tracker.get(key, now);
  assert.ok(s6);
  assert.equal(s6.samples, 6);
  assert.equal(s6.continuousPositiveSpreadSec, 6);
  assert.equal(s6.continuousPositiveFundingSec, 0);
  assert.equal(s6.positiveSpreadRatio, 1);
  assert.ok(Math.abs(s6.positiveFundingRatio - 5 / 6) < 1e-9);
});

test('L100 strict streak reset on disconnect, stale book, pair skew, tick gap and identity change', () => {
  let now = T0;
  const tracker = createPerpetualPersistence({ clock: () => now, staleAfterMs: 30_000 });
  const spec = { base: 'ETH', longKey: 'binance:ETHUSDT', shortKey: 'bybit:ETHUSDT' };
  const key = JSON.stringify([spec.base, spec.longKey, spec.shortKey]);
  tracker.watch([spec], now);

  const feed = (t, longExtra = {}, shortExtra = {}) => {
    tracker.observe([
      makeQuote('binance', 'ETH', t, { bid: 99.9, ask: 100, fundingRate: 0.0001, ...longExtra }),
      makeQuote('bybit', 'ETH', t, { bid: 100.3, ask: 100.4, fundingRate: 0.0004, ...shortExtra }),
    ], t);
  };

  feed(T0);
  feed(T0 + 1_000);
  feed(T0 + 2_000);
  assert.equal(tracker.get(key, T0 + 2_000)?.continuousPositiveFundingSec, 3);

  // Reading >2.5s after last observation immediately treats streak as expired.
  assert.equal(tracker.get(key, T0 + 5_000)?.continuousPositiveFundingSec, 0);

  // Missing a leg (disconnect) breaks streak immediately.
  tracker.observe([makeQuote('binance', 'ETH', T0 + 3_000)], T0 + 3_000);
  assert.equal(tracker.get(key, T0 + 3_000)?.continuousPositiveSpreadSec, 0);
  assert.equal(tracker.get(key, T0 + 3_000)?.continuousPositiveFundingSec, 0);

  // Gap > 1s restarts streak at 1 instead of continuing.
  feed(T0 + 4_000);
  feed(T0 + 5_000);
  assert.equal(tracker.get(key, T0 + 5_000)?.continuousPositiveFundingSec, 2);
  feed(T0 + 8_000);
  assert.equal(tracker.get(key, T0 + 8_000)?.continuousPositiveFundingSec, 1);

  // Skew > 5s breaks streak.
  feed(T0 + 9_000, { bidAskAt: T0 + 9_000 }, { bidAskAt: T0 + 3_000 });
  assert.equal(tracker.get(key, T0 + 9_000)?.continuousPositiveFundingSec, 0);

  // Stale book breaks streak.
  feed(T0 + 10_000);
  assert.equal(tracker.get(key, T0 + 10_000)?.continuousPositiveFundingSec, 1);
  feed(T0 + 11_000, { bidAskAt: T0 + 11_000 - 35_000 });
  assert.equal(tracker.get(key, T0 + 11_000)?.continuousPositiveFundingSec, 0);

  // Contract identity change (e.g. multiplier / contractUnit change) resets ring history and rejects old expectedIdentity.
  feed(T0 + 12_000);
  feed(T0 + 13_000);
  assert.equal(tracker.get(key, T0 + 13_000)?.continuousPositiveFundingSec, 2);
  const oldIdentity = JSON.stringify(['ETH', 'USDT', '', 1, '', 'ETH', 'USDT', '', 1, '']);
  feed(T0 + 14_000, { multiplier: 10 });
  const afterIdentity = tracker.get(key, T0 + 14_000);
  assert.equal(afterIdentity?.samples, 1);
  assert.equal(afterIdentity?.continuousPositiveFundingSec, 1);
  assert.equal(tracker.get(key, T0 + 14_000, oldIdentity), undefined);
});

test('bounded capacity, 180s ring wraparound, reduceOnly exclusion and clear()', () => {
  let now = T0;
  const tracker = createPerpetualPersistence({ clock: () => now });

  // Watch capacity bounded at 120.
  const manyWatches = Array.from({ length: 150 }, (_, i) => ({
    base: `W${i}`,
    longKey: `binance:W${i}USDT`,
    shortKey: `bybit:W${i}USDT`,
  }));
  tracker.watch(manyWatches, now);
  assert.equal(tracker.metrics().watchedPairs, 120);

  // Auto-observation bounded at MAX_TRACKED_PAIRS (300) and excludes reduceOnly/delisting.
  const quotes = [];
  for (let i = 0; i < 340; i++) {
    const base = `C${i}`;
    quotes.push(makeQuote('binance', base, now, { bid: 99.9, ask: 100, fundingRate: 0.0001 }));
    quotes.push(makeQuote('bybit', base, now, { bid: 100.4, ask: 100.5, fundingRate: 0.0005 }));
  }
  quotes.push(makeQuote('binance', 'REDUCE', now, { ask: 100, reduceOnly: true, fundingRate: 0.0001 }));
  quotes.push(makeQuote('bybit', 'REDUCE', now, { bid: 105, fundingRate: 0.01 }));
  quotes.push(makeQuote('binance', 'REDUCE_AT', now, { ask: 100, reduceOnlyAt: now - 1_000, fundingRate: 0.0001 }));
  quotes.push(makeQuote('bybit', 'REDUCE_AT', now, { bid: 105, fundingRate: 0.01 }));
  tracker.observe(quotes, now);
  assert.ok(tracker.metrics().trackedPairs <= 300);
  assert.equal(tracker.get(JSON.stringify(['REDUCE', 'binance:REDUCEUSDT', 'bybit:REDUCEUSDT']), now), undefined);
  assert.equal(tracker.get(JSON.stringify(['REDUCE_AT', 'binance:REDUCE_ATUSDT', 'bybit:REDUCE_ATUSDT']), now), undefined);

  // Clear resets everything.
  tracker.clear();
  assert.deepEqual(tracker.metrics(), { trackedPairs: 0, watchedPairs: 0 });

  // Ring buffer wraps cleanly across 200 seconds without exceeding 180 samples/streak.
  const key = JSON.stringify(['SOL', 'binance:SOLUSDT', 'bybit:SOLUSDT']);
  for (let s = 0; s < 200; s++) {
    now = T0 + s * 1_000;
    tracker.observe([
      makeQuote('binance', 'SOL', now, { bid: 99.9, ask: 100, fundingRate: 0.0001 }),
      makeQuote('bybit', 'SOL', now, { bid: 100.2, ask: 100.3, fundingRate: 0.0004 }),
    ], now);
  }
  const wrapped = tracker.get(key, now);
  assert.ok(wrapped);
  assert.equal(wrapped.samples, SHORT_TERM_WINDOW_SEC);
  assert.equal(wrapped.continuousPositiveSpreadSec, SHORT_TERM_WINDOW_SEC);
  assert.equal(wrapped.continuousPositiveFundingSec, SHORT_TERM_WINDOW_SEC);
});

test('P1-4: cross-currency stable pairs track 1s funding persistence without FX, and track FX-adjusted spread only while FX is fresh', () => {
  let now = T0;
  const tracker = createPerpetualPersistence({ clock: () => now });
  const spec = { base: 'HYPE', longKey: 'binance:HYPEUSDT', shortKey: 'hyperliquid:HYPE' };
  const key = JSON.stringify([spec.base, spec.longKey, spec.shortKey]);
  tracker.watch([spec], now);

  const feed = (t, fx = null) => {
    tracker.observe([
      makeQuote('binance', 'HYPE', t, { symbol: 'HYPEUSDT', quoteCurrency: 'USDT', bid: 99.9, ask: 100.0, fundingRate: 0.0001 }),
      makeQuote('hyperliquid', 'HYPE', t, { symbol: 'HYPE', quoteCurrency: 'USDC', bid: 100.3, ask: 100.4, fundingRate: 0.0005 }),
    ], t, fx);
  };

  // Without FX: funding streak advances, spread remains omitted (never mixes raw USDT/USDC).
  feed(T0, null);
  feed(T0 + 1_000, null);
  feed(T0 + 2_000, null);
  const noFx = tracker.get(key, T0 + 2_000);
  assert.ok(noFx);
  assert.equal(noFx.samples, 3);
  assert.equal(noFx.continuousPositiveFundingSec, 3);
  assert.equal(noFx.positiveFundingRatio, 1);
  assert.equal(noFx.continuousPositiveSpreadSec, 0);
  assert.equal(noFx.positiveSpreadRatio, null);

  // With fresh FX: both funding and FX-adjusted spread streaks advance.
  const fx = { baseCurrency: 'USDT', generatedAt: T0 + 3_000, staleAfterMs: 180_000, rates: { USDC: { bid: 1.0, ask: 1.0, at: T0 + 3_000, source: 'test' } } };
  feed(T0 + 3_000, fx);
  feed(T0 + 4_000, fx);
  const withFx = tracker.get(key, T0 + 4_000);
  assert.ok(withFx);
  assert.equal(withFx.continuousPositiveFundingSec, 5);
  assert.equal(withFx.continuousPositiveSpreadSec, 2);
  assert.equal(withFx.positiveSpreadRatio, 1);

  // Once FX expires past 180s, spread resets fail-closed while funding continues tracking.
  const expiredAt = T0 + 3_000 + 185_000;
  feed(expiredAt, fx);
  const afterExpiry = tracker.get(key, expiredAt);
  assert.ok(afterExpiry);
  assert.equal(afterExpiry.continuousPositiveSpreadSec, 0);
  assert.equal(afterExpiry.continuousPositiveFundingSec, 1);
});
