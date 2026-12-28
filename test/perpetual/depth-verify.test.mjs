import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createPerpetualDepthVerifyService, DEFAULT_VERIFY_NOTIONAL } from '../../src/monitor/perpetual-depth-verify.ts';
import { createInspectionBudget, createPerpetualExecutionService } from '../../src/vendor/perpetual-depth.mjs';

const T0 = 1_800_000_000_000;

function quote(exchange, base, now, extra = {}) {
  const symbol = `${base}${extra.quoteCurrency ?? 'USDT'}`;
  return {
    exchange,
    symbol,
    base,
    quoteCurrency: extra.quoteCurrency ?? 'USDT',
    bid: 100,
    ask: 100.05,
    mark: 100.02,
    receivedAt: now,
    bidAskAt: now,
    markAt: now,
    fundingAt: now,
    fundingRate: 0.0001,
    fundingIntervalHours: 8,
    ...(exchange === 'bybit' ? { takerFeeSource: 'bybit-standard', takerFeeRate: 0.00055, takerFeeAt: now } : {}),
    ...(exchange === 'okx' ? { takerFeeSource: 'okx-standard', takerFeeRate: 0.0005, takerFeeAt: now } : {}),
    comparable: true,
    historyIdentity: `${exchange}:${symbol}:v1`,
    ...extra,
  };
}

function deepBook(q, now, { ask = 100, bid = 99.95, qty = 500 } = {}) {
  return {
    exchange: q.exchange,
    symbol: q.symbol,
    base: q.base,
    quoteCurrency: q.quoteCurrency,
    source: 'fixture',
    sourceTime: now,
    receivedAt: now,
    transport: 'rest',
    asks: [[ask, qty]],
    bids: [[bid, qty]],
  };
}

test('20k background verification transitions pending -> verified with roundTrip estimate, refreshes after 45s and expires after 90s', async () => {
  let now = T0;
  let calls = 0;
  const quotes = new Map([
    ['binance:BTCUSDT', quote('binance', 'BTC', now, { fundingRate: 0.0001 })],
    ['bybit:BTCUSDT', quote('bybit', 'BTC', now, { fundingRate: 0.0006 })],
  ]);
  const service = createPerpetualDepthVerifyService({
    clock: () => now,
    intervalMs: 60_000,
    getLiveQuotes: () => [...quotes.values()],
    getQuote: (ex, sym) => quotes.get(`${ex}:${sym}`),
    getMarket: () => undefined,
    readFx: async () => null,
    readBackgroundBooks: async ([long, short]) => {
      calls++;
      return [deepBook(long, now, { ask: 100, bid: 99.96 }), deepBook(short, now, { ask: 100.14, bid: 100.1 })];
    },
  });
  service.start();
  try {
    const req = { pairs: [{ base: 'BTC', longKey: 'binance:BTCUSDT', shortKey: 'bybit:BTCUSDT' }], notional: DEFAULT_VERIFY_NOTIONAL };
    const pairKey = JSON.stringify(['BTC', 'binance:BTCUSDT', 'bybit:BTCUSDT']);

    const first = service.read(req);
    assert.equal(first.notional, 20_000);
    assert.equal(first.available, true);
    assert.equal(first.items[pairKey]?.status, 'pending');
    assert.equal(calls, 0);

    await service.tick();
    assert.equal(calls, 1);

    const verified = service.read(req).items[pairKey];
    assert.ok(verified);
    assert.equal(verified.status, 'verified');
    assert.equal(verified.expiresAt, T0 + 90_000);
    assert.equal(verified.estimate?.complete, true);
    assert.equal(verified.estimate?.roundTrip?.complete, true);
    assert.ok(verified.estimate?.roundTrip?.totalCostPct !== null && verified.estimate.roundTrip.totalCostPct > 0);
    assert.ok(verified.estimate?.roundTrip?.fundingBreakEvenHours !== null);

    // Before 45s refresh threshold, tick does not refetch.
    now = T0 + 30_000;
    await service.tick();
    assert.equal(calls, 1);

    // After 45s refresh threshold, tick refreshes cache.
    now = T0 + 46_000;
    await service.tick();
    assert.equal(calls, 2);

    // Past 90s from the last check, read treats cache as expired -> pending.
    now = T0 + 46_000 + 91_000;
    assert.equal(service.read(req).items[pairKey]?.status, 'pending');
  } finally {
    await service.stop();
  }
});

test('CrossEx 4-venue auto-warm targets top 6 USDT funding pairs and skips non-CrossEx, USDC, reduceOnly and wide-spread legs', async () => {
  const now = T0;
  const quotes = new Map();
  const addPair = (base, longEx, shortEx, fundingShort, longExtra = {}, shortExtra = {}) => {
    const l = quote(longEx, base, now, { fundingRate: 0.0001, ...longExtra });
    const s = quote(shortEx, base, now, { fundingRate: fundingShort, ...shortExtra });
    quotes.set(`${l.exchange}:${l.symbol}`, l);
    quotes.set(`${s.exchange}:${s.symbol}`, s);
  };
  // 7 valid CrossEx 4-venue USDT funding pairs (ranking C0..C6 by funding spread).
  for (let i = 0; i < 7; i++) {
    addPair(`C${i}`, 'binance', i % 2 === 0 ? 'bybit' : 'gate', 0.0003 + i * 0.0001);
  }
  // Excluded candidates with huge funding spread: bitget (not CrossEx), hyperliquid (USDC), reduceOnly, wide spread (>1%).
  addPair('BG', 'binance', 'bitget', 0.02);
  addPair('HL', 'binance', 'hyperliquid', 0.02, {}, { quoteCurrency: 'USDC' });
  addPair('RO', 'binance', 'okx', 0.02, { reduceOnly: true });
  addPair('WIDE', 'binance', 'bybit', 0.02, { bid: 98, ask: 100 });

  const warmed = [];
  const service = createPerpetualDepthVerifyService({
    clock: () => now,
    intervalMs: 60_000,
    getLiveQuotes: () => [...quotes.values()],
    getQuote: (ex, sym) => quotes.get(`${ex}:${sym}`),
    getMarket: () => undefined,
    readFx: async () => null,
    readBackgroundBooks: async ([long, short]) => {
      warmed.push(long.base);
      return [deepBook(long, now), deepBook(short, now)];
    },
  });
  service.start();
  try {
    for (let i = 0; i < 8; i++) await service.tick();
    // Should warm top 6 valid pairs in descending funding order (C6..C1), never C0 or excluded ones.
    assert.deepEqual(warmed, ['C6', 'C5', 'C4', 'C3', 'C2', 'C1']);
  } finally {
    await service.stop();
  }
});

test('insufficient cooldown, error exponential backoff, unsupported WS venues, overload deferral, identity change and old-worker fallback', async () => {
  let now = T0;
  let defer = false;
  let mode = 'thin';
  let calls = 0;
  const quotes = new Map([
    ['binance:SOLUSDT', quote('binance', 'SOL', now, { fundingRate: 0.0001 })],
    ['bybit:SOLUSDT', quote('bybit', 'SOL', now, { fundingRate: 0.0005 })],
    ['kraken:PF_SOLUSD', quote('kraken', 'SOL', now, { symbol: 'PF_SOLUSD', quoteCurrency: 'USD' })],
  ]);

  const service = createPerpetualDepthVerifyService({
    clock: () => now,
    intervalMs: 60_000,
    shouldDeferAuxiliary: () => defer,
    getLiveQuotes: () => [...quotes.values()],
    getQuote: (ex, sym) => quotes.get(`${ex}:${sym}`),
    getMarket: () => undefined,
    readFx: async () => null,
    readBackgroundBooks: async ([long, short]) => {
      calls++;
      if (mode === 'thin') return [deepBook(long, now, { qty: 10 }), deepBook(short, now, { qty: 10 })];
      if (mode === 'error') return [{ reason: '限流' }, deepBook(short, now)];
      if (mode === 'null') return null;
      if (mode === 'mutateIdentity') {
        quotes.set('binance:SOLUSDT', { ...quotes.get('binance:SOLUSDT'), historyIdentity: 'binance:SOLUSDT:v2' });
        return [deepBook(long, now), deepBook(short, now)];
      }
      return [deepBook(long, now), deepBook(short, now)];
    },
  });
  service.start();
  try {
    const solPair = { base: 'SOL', longKey: 'binance:SOLUSDT', shortKey: 'bybit:SOLUSDT' };
    const wsPair = { base: 'SOL', longKey: 'kraken:PF_SOLUSD', shortKey: 'bybit:SOLUSDT' };
    const solKey = JSON.stringify(['SOL', solPair.longKey, solPair.shortKey]);
    const wsKey = JSON.stringify(['SOL', wsPair.longKey, wsPair.shortKey]);

    // WS-only venue immediately unsupported; REST pair pending.
    const r0 = service.read({ pairs: [solPair, wsPair], notional: 20_000 });
    assert.equal(r0.items[wsKey]?.status, 'unsupported');
    assert.equal(r0.items[solKey]?.status, 'pending');

    // Thin book -> insufficient with 120s cooldown.
    await service.tick();
    assert.equal(calls, 1);
    const thin = service.read({ pairs: [solPair], notional: 20_000 }).items[solKey];
    assert.equal(thin?.status, 'insufficient');
    assert.equal(thin?.cooldownUntil, T0 + 120_000);

    // During 120s cooldown, tick does nothing.
    now = T0 + 60_000;
    await service.tick();
    assert.equal(calls, 1);

    // After cooldown expires, error triggers exponential backoff: 60s -> 120s -> 240s -> 300s cap.
    mode = 'error';
    now = T0 + 121_000;
    const expectedWaits = [60_000, 120_000, 240_000, 300_000];
    for (const wait of expectedWaits) {
      // Simulate active browser polling keeping the lease alive across long error backoffs.
      service.read({ pairs: [solPair], notional: 20_000 });
      await service.tick();
      const entry = service.read({ pairs: [solPair], notional: 20_000 }).items[solKey];
      assert.equal(entry?.status, 'cooldown');
      assert.equal(entry?.cooldownUntil, now + wait);
      now += wait + 1_000;
    }

    // Overload deferral prevents tick work and reports deferred.
    mode = 'ok';
    defer = true;
    const beforeDefer = calls;
    const deferredRead = service.read({ pairs: [solPair], notional: 20_000 });
    assert.equal(deferredRead.deferred, true);
    assert.equal(deferredRead.items[solKey]?.status, 'deferred');
    await service.tick();
    assert.equal(calls, beforeDefer);
    defer = false;

    // Mid-flight identity change discards stale result.
    mode = 'mutateIdentity';
    await service.tick();
    assert.equal(service.read({ pairs: [solPair], notional: 20_000 }).items[solKey]?.status, 'pending');

    // Old worker returning null marks service unavailable & unsupported.
    mode = 'null';
    await service.tick();
    const unavailable = service.read({ pairs: [solPair], notional: 20_000 });
    assert.equal(unavailable.available, false);
    assert.ok(unavailable.unavailableReason);
    assert.equal(unavailable.items[solKey]?.status, 'unsupported');
  } finally {
    await service.stop();
  }
});

test('execution service dual-lane budget isolation, shared cache, catalog contractSize reuse, WS rejection and 429 backoff', async () => {
  let now = T0;
  let depthCalls = 0;
  let metadataCalls = 0;
  let return429 = false;
  const quotes = [
    quote('gate', 'BTC', now, { symbol: 'BTC_USDT' }),
    quote('okx', 'BTC', now, { symbol: 'BTC-USDT-SWAP' }),
    quote('kraken', 'BTC', now, { symbol: 'PF_XBTUSD', quoteCurrency: 'USD' }),
    quote('bybit', 'ETH', now, { symbol: 'ETHUSDT' }),
  ];
  const markets = new Map([
    ['gate:BTC_USDT', { ...quotes[0], contractSize: 0.01, multiplier: 1 }],
    ['okx:BTC-USDT-SWAP', { ...quotes[1], contractSize: 0.1, multiplier: 1 }],
  ]);

  const manualBudget = createInspectionBudget({ clock: () => now, spacingMs: 0, maxPerMinute: 20 });
  const bgBudget = createInspectionBudget({ clock: () => now, spacingMs: 0, maxPerMinute: 2 });
  const service = createPerpetualExecutionService({
    clock: () => now,
    budget: manualBudget,
    backgroundBudget: bgBudget,
    getQuote: (ex, sym) => quotes.find(q => q.exchange === ex && q.symbol === sym),
    getMarket: (ex, sym) => markets.get(`${ex}:${sym}`) ?? null,
    fetchImpl: async url => {
      if (return429) {
        return { ok: false, status: 429, headers: { get: () => '30' }, json: async () => ({}) };
      }
      if (url.includes('/contracts/') || url.includes('/instruments?')) {
        metadataCalls++;
        throw new Error('should reuse catalog contractSize');
      }
      depthCalls++;
      if (url.includes('gateio')) return { ok: true, json: async () => ({ current: now / 1000, asks: [{ p: '100', s: '50000' }], bids: [{ p: '99.9', s: '50000' }] }) };
      if (url.includes('okx')) return { ok: true, json: async () => ({ data: [{ ts: now, asks: [['100.2', '5000']], bids: [['100.1', '5000']] }] }) };
      return { ok: true, json: async () => ({ result: { s: 'ETHUSDT', ts: now, b: [['101', '500']], a: [['101.1', '500']] } }) };
    },
  });
  try {
    // 1. Background reads Gate + OKX reusing catalog contractSize (0 metadata HTTP calls).
    const bgBooks = await service.backgroundBooks([
      { exchange: 'gate', symbol: 'BTC_USDT', identity: quotes[0].historyIdentity },
      { exchange: 'okx', symbol: 'BTC-USDT-SWAP', identity: quotes[1].historyIdentity },
    ]);
    assert.equal(bgBooks.length, 2);
    assert.equal(metadataCalls, 0);
    assert.equal(depthCalls, 2);

    // 2. Manual depth() reuses background read-through cache with 0 extra fetch calls.
    const manualCached = await service.depth({ long: quotes[0], short: quotes[1], notional: 20_000 });
    assert.equal(manualCached.complete, true);
    assert.equal(manualCached.roundTrip?.complete, true);
    assert.equal(depthCalls, 2);

    // 3. Background budget is now exhausted (2/2 per minute), so another background read fails, while manual lane still succeeds!
    const bgDenied = await service.backgroundBooks([
      { exchange: 'bybit', symbol: 'ETHUSDT', identity: quotes[3].historyIdentity },
    ]);
    assert.match(bgDenied[0].reason, /限额/);

    const manualEth = await service.books([
      { exchange: 'bybit', symbol: 'ETHUSDT', identity: quotes[3].historyIdentity },
    ]);
    assert.equal(manualEth[0].exchange, 'bybit');
    assert.equal(depthCalls, 3);

    // 4. Background refuses WS-only venue (kraken) without opening socket.
    const wsRefused = await service.backgroundBooks([
      { exchange: 'kraken', symbol: 'PF_XBTUSD', identity: quotes[2].historyIdentity },
    ]);
    assert.match(wsRefused[0].reason, /手动/);

    // 5. 429 response triggers >=60s backoff on background lane.
    now += 65_000;
    return429 = true;
    const rateLimited = await service.backgroundBooks([
      { exchange: 'bybit', symbol: 'ETHUSDT', identity: quotes[3].historyIdentity },
    ]);
    assert.match(rateLimited[0].reason, /429/);
    assert.ok(service.metrics().background.blockedUntil >= now + 60_000);
  } finally {
    service.stop();
    manualBudget.stop();
    bgBudget.stop();
  }
});

test('P1-3/P2-1/P2-2: dynamic takerOverrides projection on cache hit, WS-only no-lease, and reset() aborts/discards in-flight verify', async () => {
  const now = T0;
  let calls = 0;
  let resolveSlow = null;
  let abortedSignal = false;
  let slowMode = false;
  const quotes = new Map([
    ['binance:BTCUSDT', quote('binance', 'BTC', now, { fundingRate: 0.0001, takerFeeSource: 'binance-standard', takerFeeRate: 0.0005, takerFeeAt: now })],
    ['bybit:BTCUSDT', quote('bybit', 'BTC', now, { fundingRate: 0.0008, takerFeeSource: 'bybit-standard', takerFeeRate: 0.00055, takerFeeAt: now })],
    ['kraken:PF_XBTUSD', quote('kraken', 'BTC', now, { symbol: 'PF_XBTUSD', quoteCurrency: 'USD' })],
  ]);

  const service = createPerpetualDepthVerifyService({
    clock: () => now,
    intervalMs: 60_000,
    getLiveQuotes: () => [...quotes.values()],
    getQuote: (ex, sym) => quotes.get(`${ex}:${sym}`),
    getMarket: () => undefined,
    readFx: async () => null,
    readBackgroundBooks: async ([long, short], signal) => {
      calls++;
      if (slowMode) {
        signal?.addEventListener('abort', () => { abortedSignal = true; });
        await new Promise(resolve => { resolveSlow = resolve; });
      }
      return [deepBook(long, now, { ask: 100, bid: 99.98 }), deepBook(short, now, { ask: 100.12, bid: 100.10 })];
    },
  });
  service.start();
  try {
    const btcPair = { base: 'BTC', longKey: 'binance:BTCUSDT', shortKey: 'bybit:BTCUSDT' };
    const wsPair = { base: 'BTC', longKey: 'kraken:PF_XBTUSD', shortKey: 'bybit:BTCUSDT' };
    const btcKey = JSON.stringify(['BTC', btcPair.longKey, btcPair.shortKey]);
    const wsKey = JSON.stringify(['BTC', wsPair.longKey, wsPair.shortKey]);

    // P2-1: WS-only pair returns unsupported and MUST NOT consume lease slots.
    const wsRes = service.read({ pairs: [wsPair], notional: 20_000 });
    assert.equal(wsRes.items[wsKey]?.status, 'unsupported');
    assert.equal(service.metrics().leases, 0);

    // Auto-warm or default read populates cache without overrides (public round-trip fee = 0.05*2 + 0.055*2 = 0.21%).
    await service.tick();
    assert.equal(calls, 1);
    const defaultEntry = service.read({ pairs: [btcPair], notional: 20_000 }).items[btcKey];
    assert.equal(defaultEntry?.status, 'verified');
    assert.ok(Math.abs(defaultEntry.estimate.roundTrip.roundTripFeePct - 0.21) < 1e-6);

    // P1-3: Reading with custom VIP takerOverrides re-projects fees, totalCost, breakEven and 24h net immediately with 0 extra fetches.
    const vipEntry = service.read({
      pairs: [btcPair],
      notional: 20_000,
      takerOverrides: { binance: 0.02, bybit: 0.02 },
    }).items[btcKey];
    assert.equal(calls, 1);
    assert.ok(Math.abs(vipEntry.estimate.roundTrip.roundTripFeePct - 0.08) < 1e-6);
    assert.ok(vipEntry.estimate.roundTrip.totalCostPct < defaultEntry.estimate.roundTrip.totalCostPct);
    assert.ok(vipEntry.estimate.roundTrip.fundingBreakEvenHours < defaultEntry.estimate.roundTrip.fundingBreakEvenHours);
    assert.ok(vipEntry.estimate.roundTrip.net24hAfterRoundTripPct > defaultEntry.estimate.roundTrip.net24hAfterRoundTripPct);

    // Re-reading without overrides still yields original public fee (cache entry was never mutated).
    const backToDefault = service.read({ pairs: [btcPair], notional: 20_000 }).items[btcKey];
    assert.ok(Math.abs(backToDefault.estimate.roundTrip.roundTripFeePct - 0.21) < 1e-6);

    // P2-2: reset() during in-flight verifyOne aborts signal and discards late-resolving books.
    service.reset();
    assert.equal(service.metrics().cached, 0);
    assert.equal(service.metrics().leases, 0);
    slowMode = true;
    service.read({ pairs: [btcPair], notional: 20_000 });
    const inFlight = service.tick();
    assert.equal(calls, 2);
    service.reset();
    assert.equal(abortedSignal, true);
    resolveSlow?.();
    await inFlight;
    assert.equal(service.metrics().cached, 0);
    assert.equal(service.read({ pairs: [btcPair], notional: 20_000 }).items[btcKey]?.status, 'pending');
  } finally {
    await service.stop();
  }
});
