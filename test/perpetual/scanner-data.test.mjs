// Ported from project-aggregation 工作台 modules/monitor/tests/perpetual-scanner-data.test.mjs (commit c84ba27). Changes: import paths only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPerpetualScannerDataService } from '../../src/vendor/perpetual-scanner-data-service.mjs';
import { scannerDataPairKey, scannerDataHistoryForPair, scannerDataStabilityForPair } from '../../src/vendor/perpetual-scanner-data.ts';
import { PERPETUAL_FUNDING_STALE_MS } from '../../src/vendor/perpetual-funding-history.ts';

const NOW = Date.UTC(2026, 9, 8), HOUR = 3600000;
const markets = ['a', 'b'].map(exchange => ({ exchange, symbol: 'BTCUSDT', base: 'BTC', quoteCurrency: 'USDT', comparable: true }));
const pair = { base: 'BTC', longKey: 'a:BTCUSDT', shortKey: 'b:BTCUSDT' };
const records = rate => Array.from({ length: 769 }, (_, index) => ({ time: NOW - index * HOUR, rate }));
function fixture() {
  const calls = [], catalog = new Map(markets.map(market => [`${market.exchange}:${market.symbol}`, { ...market }]));
  const service = createPerpetualScannerDataService({ clock: () => NOW, getSnapshot: () => ({ quotes: markets }), getMarket: (exchange, symbol) => catalog.get(`${exchange}:${symbol}`),
    marketMetrics: { read(input) { calls.push(['metrics', input]); return { legs: { 'a:BTCUSDT': { volume24h: { value: 0 } } }, storageError: '保存失败' }; } },
    fundingHistory: { read(input) { calls.push(['history', input]); return { legs: Object.fromEntries(markets.map((market, index) => [`${market.exchange}:${market.symbol}`, { status: 'ready', coverage: { from: NOW - 32 * 24 * HOUR, to: NOW }, records: records(index ? 0.0002 : 0.0001), error: '', backfillComplete: true }])) }; } },
  });
  return { service, calls, catalog };
}

test('compact scanner reads canonicalize reverse pairs and return exact directed window totals without raw records', () => {
  const f = fixture(), reverse = { ...pair, longKey: pair.shortKey, shortKey: pair.longKey };
  const report = f.service.read({ pairs: [reverse, pair], metrics: true, historyHours: [24, 168, 720] });
  assert.equal(f.calls.length, 2); assert.equal(f.calls[0][1].pairs.length, 1);
  assert.equal(Object.keys(report.history).length, 1); assert.equal(report.metrics['a:BTCUSDT'].volume24h.value, 0);
  const normal = scannerDataHistoryForPair(report, pair, 24), flipped = scannerDataHistoryForPair(report, reverse, 24);
  assert.ok(Math.abs(normal.netPercent - 0.24) < 1e-10); assert.equal(flipped.netPercent, -normal.netPercent);
  assert.equal(flipped.longPercent, normal.shortPercent); assert.equal(flipped.longCount, normal.shortCount);
  assert.equal(report.history[scannerDataPairKey(pair)][720].longCount, 720);
  assert.equal(JSON.stringify(report).includes('records'), false); assert.equal(report.storageError, '保存失败');
});

test('the entire scanner batch and catalog identity validate before either collector registers anything', () => {
  const f = fixture(), valid = { pairs: [pair], metrics: true, historyHours: [24] };
  for (const input of [
    { ...valid, pairs: [pair, { ...pair, shortKey: 'missing:BTC' }] },
    { ...valid, pairs: Array(31).fill(pair) }, { ...valid, historyHours: [1] }, { ...valid, metrics: 'true' },
    { ...valid, pairs: [{ ...pair, identity: 123 }] }, { ...valid, pairs: [{ ...pair, base: 'ETH' }] },
  ]) assert.throws(() => f.service.read(input), error => error.status === 400);
  f.catalog.get(pair.shortKey).comparable = false;
  assert.throws(() => f.service.read(valid), error => error.status === 400);
  assert.equal(f.calls.length, 0);
});

test('unused requirements never register the corresponding collector', () => {
  const f = fixture();
  f.service.read({ pairs: [pair], metrics: false, historyHours: [] }); assert.equal(f.calls.length, 0);
  f.service.read({ pairs: [pair], metrics: true, historyHours: [] }); assert.deepEqual(f.calls.map(([kind]) => kind), ['metrics']);
  f.calls.length = 0; f.service.read({ pairs: [pair], metrics: false, historyHours: [24] }); assert.deepEqual(f.calls.map(([kind]) => kind), ['history']);
});

test('a busy or failed funding registration becomes an explicit terminal error so later candidates can proceed', () => {
  const service = createPerpetualScannerDataService({ clock: () => NOW, getSnapshot: () => ({ quotes: markets }), getMarket: (exchange, symbol) => markets.find(market => market.exchange === exchange && market.symbol === symbol),
    fundingHistory: { read() { return { legs: Object.fromEntries(markets.map(market => [`${market.exchange}:${market.symbol}`, { status: 'pending', coverage: null, records: [], error: '历史查询队列繁忙，稍后重试' }])) }; } },
  });
  const value = service.read({ pairs: [pair], metrics: false, historyHours: [720] }).history[scannerDataPairKey(pair)][720];
  assert.equal(value.status, 'error'); assert.match(value.reason, /繁忙/); assert.equal(value.netPercent, null);
});

test('live quote index never snapshots the full market and respects removals, resets and relisting', () => {
  const quoteIndex = new Map(markets.map(q => [q.exchange + ':' + q.symbol, q]));
  const catalog = new Map(quoteIndex);
  const service = createPerpetualScannerDataService({
    clock: () => NOW, quoteIndex, getSnapshot: () => assert.fail('unexpected full-market snapshot'),
    getMarket: (exchange, symbol) => catalog.get(exchange + ':' + symbol),
  });
  const input = { pairs: [pair], metrics: false, historyHours: [] };
  assert.deepEqual(service.read(input), fixture().service.read(input));
  quoteIndex.delete(pair.shortKey);
  assert.throws(() => service.read(input), { status: 400 });
  quoteIndex.set(pair.shortKey, { ...markets[1], multiplier: 10 });
  catalog.set(pair.shortKey, { ...markets[1], multiplier: 1 });
  assert.throws(() => service.read(input), { status: 400 });
  catalog.set(pair.shortKey, quoteIndex.get(pair.shortKey));
  assert.deepEqual(service.read(input), fixture().service.read(input));
  quoteIndex.clear();
  assert.throws(() => service.read(input), { status: 400 });
});

test('stability=true attaches bidirectional 3/7/30d stability, validates boolean flag, caches via WeakMap with L049 freshness re-projection, and flips on reverse lookup', () => {
  let currentNow = NOW;
  const asymmetricRecords = (ratesByDay) => {
    const out = [{ time: NOW - 31 * 24 * HOUR, rate: 0 }];
    for (let d = 0; d < 30; d++) {
      out.push({ time: NOW - (29 - d) * 24 * HOUR, rate: ratesByDay[d] });
    }
    return out;
  };
  let legA = { status: 'ready', coverage: { from: NOW - 32 * 24 * HOUR, to: NOW }, records: asymmetricRecords(Array(30).fill(0.0001)), error: '', backfillComplete: true };
  let legB = { status: 'ready', coverage: { from: NOW - 32 * 24 * HOUR, to: NOW }, records: asymmetricRecords(Array.from({ length: 30 }, (_, d) => (d === 5 || d === 6 ? -0.0004 : 0.0004))), error: '', backfillComplete: true };
  let historyReadOptions = null;
  const catalog = new Map(markets.map(m => [`${m.exchange}:${m.symbol}`, { ...m }]));
  const service = createPerpetualScannerDataService({
    clock: () => currentNow,
    getSnapshot: () => ({ quotes: markets }),
    getMarket: (exchange, symbol) => catalog.get(`${exchange}:${symbol}`),
    fundingHistory: {
      read(_input, options) {
        historyReadOptions = options;
        return { legs: { 'a:BTCUSDT': legA, 'b:BTCUSDT': legB } };
      },
    },
  });

  // Invalid non-boolean stability flag rejected with 400.
  for (const bad of ['true', 1, null, {}]) {
    assert.throws(() => service.read({ pairs: [pair], metrics: false, historyHours: [720], stability: bad }), error => error.status === 400);
  }

  // Omitted stability does not attach stability field.
  const withoutStab = service.read({ pairs: [pair], metrics: false, historyHours: [24, 720] });
  assert.equal(historyReadOptions?.clone, false);
  assert.equal(withoutStab.history[scannerDataPairKey(pair)][720].stability, undefined);

  // stability=true attaches 72/168/720 stability but never 24h.
  const withStab = service.read({ pairs: [pair], metrics: false, historyHours: [24, 72, 168, 720], stability: true });
  const canonical = withStab.history[scannerDataPairKey(pair)];
  assert.equal(canonical[24].stability, undefined);
  assert.equal(canonical[720].stability.days, 30);
  assert.equal(canonical[720].stability.status, 'ready');
  assert.equal(canonical[720].stability.forward.positiveDays, 28);
  assert.equal(canonical[720].stability.forward.longestNegativeDays, 2);
  assert.equal(canonical[720].stability.reverse.positiveDays, 2);
  assert.equal(canonical[720].stability.reverse.longestNegativeDays, 23);

  // Reverse direction lookup swaps forward/reverse stability cleanly and negates netPercent.
  const reverse = { ...pair, longKey: pair.shortKey, shortKey: pair.longKey };
  const fwdProj = scannerDataStabilityForPair(withStab, pair, 720, NOW);
  const revProj = scannerDataStabilityForPair(withStab, reverse, 720, NOW);
  assert.equal(fwdProj.status, 'ready');
  assert.equal(fwdProj.metrics.positiveDays, 28);
  assert.equal(revProj.status, 'ready');
  assert.equal(revProj.metrics.positiveDays, 2);
  assert.equal(revProj.netPercent, -fwdProj.netPercent);

  // L049 freshness: advancing clock past PERPETUAL_FUNDING_STALE_MS re-projects cached stability as stale.
  currentNow = NOW + PERPETUAL_FUNDING_STALE_MS + 1;
  const staleReport = service.read({ pairs: [pair], metrics: false, historyHours: [720], stability: true });
  assert.equal(staleReport.history[scannerDataPairKey(pair)][720].status, 'stale');
  assert.equal(staleReport.history[scannerDataPairKey(pair)][720].stability.status, 'stale');
  assert.equal(scannerDataStabilityForPair(withStab, pair, 720, currentNow).status, 'stale');

  // Cache invalidates when leg object updates.
  currentNow = NOW;
  legB = { ...legB, records: asymmetricRecords(Array(30).fill(0.0004)) };
  const refreshed = service.read({ pairs: [pair], metrics: false, historyHours: [720], stability: true });
  assert.equal(refreshed.history[scannerDataPairKey(pair)][720].stability.forward.positiveDays, 30);

  // Listing mismatch hides cached stability.
  assert.equal(scannerDataStabilityForPair(refreshed, { ...pair, longListedAt: NOW - 2 * 24 * HOUR }, 720, NOW), undefined);

  // Queue-busy pending leg turns stability into terminal error too.
  const busyService = createPerpetualScannerDataService({
    clock: () => NOW,
    getSnapshot: () => ({ quotes: markets }),
    getMarket: (exchange, symbol) => catalog.get(`${exchange}:${symbol}`),
    fundingHistory: {
      read() {
        return { legs: Object.fromEntries(markets.map(m => [`${m.exchange}:${m.symbol}`, { status: 'pending', coverage: null, records: [], error: '历史查询队列繁忙，稍后重试' }])) };
      },
    },
  });
  const busy = busyService.read({ pairs: [pair], metrics: false, historyHours: [720], stability: true }).history[scannerDataPairKey(pair)][720];
  assert.equal(busy.status, 'error');
  assert.equal(busy.stability.status, 'error');
  assert.match(busy.stability.reason, /繁忙/);

  // P1-1: pending leg still holding full 30d coverage (e.g. settlement-collector head.empty >= 1)
  // must NOT return stability.status='ready' or bypass L049 freshness checks when asOf is null.
  let pendingNow = NOW;
  const pendingWithCoverageService = createPerpetualScannerDataService({
    clock: () => pendingNow,
    getSnapshot: () => ({ quotes: markets }),
    getMarket: (exchange, symbol) => catalog.get(`${exchange}:${symbol}`),
    fundingHistory: {
      read() {
        return {
          legs: {
            'a:BTCUSDT': { ...legA, status: 'pending' },
            'b:BTCUSDT': legB,
          },
        };
      },
    },
  });
  const pendingWin = pendingWithCoverageService.read({ pairs: [pair], metrics: false, historyHours: [720], stability: true }).history[scannerDataPairKey(pair)][720];
  assert.equal(pendingWin.status, 'pending');
  assert.equal(pendingWin.asOf, null);
  assert.equal(pendingWin.stability.status, 'pending');
  assert.equal(pendingWin.stability.forward, null);
  assert.equal(pendingWin.stability.reverse, null);
  pendingNow = NOW + PERPETUAL_FUNDING_STALE_MS + 60_000;
  const pendingWinLater = pendingWithCoverageService.read({ pairs: [pair], metrics: false, historyHours: [720], stability: true }).history[scannerDataPairKey(pair)][720];
  assert.equal(pendingWinLater.stability.status, 'pending');
  assert.equal(pendingWinLater.stability.forward, null);

  // Defensive client fail-closed: synthetic asOf=null + ready stability is downgraded, and ahead-of-clock asOf is stale.
  const corruptedNullAsOf = {
    history: {
      [scannerDataPairKey(pair)]: {
        720: {
          ...canonical[720],
          status: 'pending',
          asOf: null,
          netPercent: null,
          stability: canonical[720].stability,
        },
      },
    },
  };
  const guardedNull = scannerDataStabilityForPair(corruptedNullAsOf, pair, 720, NOW);
  assert.equal(guardedNull.status, 'pending');
  assert.equal(guardedNull.metrics, null);
  const aheadReport = {
    history: {
      [scannerDataPairKey(pair)]: {
        720: { ...canonical[720], asOf: NOW + 30_000 },
      },
    },
  };
  const guardedAhead = scannerDataStabilityForPair(aheadReport, pair, 720, NOW);
  assert.equal(guardedAhead.status, 'stale');
  assert.equal(guardedAhead.metrics, null);
});

test('紧凑历史整批先验目录，限组合、腿数与窗口，复用同一腿，正反方向与普通读取一致', async () => {
  const { scannerDataWireRequest, scannerDataStabilityForRow } = await import('../../src/vendor/perpetual-scanner-data.ts');
  const quotes = Array.from({ length: 11 }, (_, i) => ({ ...markets[0], exchange: 'v' + i }));
  const keys = quotes.map(q => q.exchange + ':' + q.symbol);
  const quoteIndex = new Map(quotes.map((q, i) => [keys[i], q]));
  const legs = new Map(keys.map((key, i) => [key, { key, status: 'ready', listedAt: NOW - 800 * HOUR,
    coverage: { from: NOW - 768 * HOUR, to: NOW }, records: records(i * 0.0001).reverse(), error: '', backfillComplete: true }]));
  const pairs = keys.flatMap((longKey, i) => keys.slice(i + 1).map(shortKey => ({ base: 'BTC', longKey, shortKey })));
  let count = 0;
  const service = createPerpetualScannerDataService({ quoteIndex, getMarket: (e, s) => quoteIndex.get(e + ':' + s),
    fullArchive: true, clock: () => NOW, fundingHistory: { read({ pairs }, options) {
      assert.equal(options.clone, false);
      assert.ok(pairs.length <= 30);
      count += pairs.length;
      return { legs: Object.fromEntries(pairs.flatMap(p => [p.longKey, p.shortKey]).map(key => [key, legs.get(key)])) };
    } } });
  const request = { pairs, metrics: false, stability: true, historyHours: [72, 168, 720] };
  const wire = scannerDataWireRequest(request);
  assert.equal(wire.historyKeys.length, 55);
  for (const bad of [{ ...wire, metrics: true }, { ...wire, pairs }, { ...wire, historyHours: [] },
    { ...wire, historyKeys: Array(241).fill(wire.historyKeys[0]) }, { ...wire, historyKeys: [['BTC', keys[0]]] },
    { ...wire, historyKeys: [...wire.historyKeys, ['BTC', keys[0], 'gone']] },
    { ...wire, historyKeys: Array.from({ length: 61 }, (_, i) => ['BTC', 'a:' + i, 'b:' + i]) }]) {
    assert.throws(() => service.read(bad), { status: 400 });
  }
  assert.equal(count, 0);
  const report = service.read(wire);
  assert.equal(report.historyBatch, 'archive');
  assert.equal(count, 10);
  assert.equal(Object.keys(report.history).length, 55);
  assert.deepEqual(report.history, { ...service.read({ ...request, pairs: pairs.slice(0, 30) }).history,
    ...service.read({ ...request, pairs: pairs.slice(30) }).history, __proto__: null });
  const row = { base: 'BTC', long: quotes[0], short: quotes[1] };
  const read = (now = NOW) => scannerDataStabilityForRow(report, row, 720, now);
  assert.equal(read().metrics.positiveDays, 30);
  assert.equal(read(NOW + PERPETUAL_FUNDING_STALE_MS + 1).status, 'stale');
  [row.long, row.short] = [row.short, row.long];
  assert.equal(read().metrics.positiveDays, 0);
  row.long = { ...row.long, listedAt: NOW - 99 * HOUR };
  assert.equal(read(), undefined);
});

test('只有完整归档的有效窗口随较早一腿刷新，重新读取时截止时间按当次状态投影', () => {
  const legs = Object.fromEntries(markets.map(({ exchange }, i) => [exchange + ':BTCUSDT', {
    status: 'ready', records: records(0.0001 * (i + 1)), coverage: { from: NOW - 768 * HOUR, to: NOW },
    schedule: { interval: HOUR, anchor: NOW }, freshUntil: NOW + HOUR, nextRefreshAt: NOW + (i ? 900_000 : HOUR),
    error: '', backfillComplete: true,
  }]));
  const make = fullArchive => createPerpetualScannerDataService({ clock: () => NOW, fullArchive,
    getSnapshot: () => ({ quotes: markets }), getMarket: exchange => markets.find(m => m.exchange === exchange), fundingHistory: { read: () => ({ legs }) } });
  const service = make(true);
  const read = (api = service) => api.read({ pairs: [pair], metrics: false, historyHours: [720], stability: true }).history[scannerDataPairKey(pair)][720];
  assert.equal(read().nextRefreshAt, NOW + 900_000);
  assert.equal(read(make(false)).nextRefreshAt, undefined);
  const short = legs[pair.shortKey];
  short.nextRefreshAt += 600_000;
  assert.equal(read().nextRefreshAt, NOW + 1_500_000);
  short.freshUntil = NOW + 60_000;
  assert.equal(read().nextRefreshAt, NOW + 60_000);
  short.backfillComplete = false;
  assert.equal(read().nextRefreshAt, undefined);
  short.backfillComplete = true;
  short.error = '读取失败';
  assert.equal(read().nextRefreshAt, undefined);
  short.error = '';
  short.schedule = null;
  assert.equal(read().nextRefreshAt, undefined);
});
