// Ported from project-aggregation 工作台 modules/monitor/tests/perpetual-funding-history.test.mjs (commit c84ba27). Changes: import paths; the case on the workbench's whole createPerpetualService
// ("perpetual runtime exposes the history action") is left out, test/monitor-perpetual-funding.test.ts covers this collector instead.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as turn } from 'node:timers/promises';
import { fundingWindowTotal, PERPETUAL_FUNDING_STALE_MS } from '../../src/vendor/perpetual-funding-history.ts';
import { createPerpetualFundingHistoryService } from '../../src/vendor/perpetual-funding-history-service.mjs';
import { createPerpetualScannerDataService } from '../../src/vendor/perpetual-scanner-data-service.mjs';

const HOUR = 3_600_000, NOW = Date.UTC(2026, 9, 6, 12);
const quote = (exchange, symbol = 'BTCUSDT', extra = {}) => ({ exchange, symbol, base: 'BTC', quoteCurrency: 'USDT', comparable: true, ...extra });
const pair = (long, short) => ({ base: long.base, longKey: `${long.exchange}:${long.symbol}`, shortKey: `${short.exchange}:${short.symbol}` });
const settlements = (hours = 96, rate = 0.0001) => Array.from({ length: hours + 1 }, (_, index) => ({ time: NOW - index * HOUR, rate }));
const within = (range, rate = 0.0001) => {
  const records = [];
  for (let time = Math.ceil(range.from / HOUR) * HOUR; time <= range.to; time += HOUR) records.push({ time, rate });
  return records;
};
const leg = (extra = {}) => ({ key: 'binance:BTCUSDT', exchange: 'binance', symbol: 'BTCUSDT', status: 'ready', fetchedAt: NOW, coverage: { from: NOW - 96 * HOUR, to: NOW }, records: settlements(), error: '', ...extra });
const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-10, `${actual} != ${expected}`);

test('rolling actual settlements exclude the left boundary and include the right, without 8h normalization', () => {
  const long = leg({ records: settlements(96, -0.0001) });
  const short = leg({ records: settlements(12, 0.0002).map((row, index) => ({ ...row, time: NOW - index * 8 * HOUR })) });
  const day = fundingWindowTotal(long, short, 24, NOW), three = fundingWindowTotal(long, short, 72, NOW);
  assert.equal(day.status, 'ready'); assert.equal(day.longCount, 24); assert.equal(day.shortCount, 3);
  near(day.netPercent, 0.30); near(three.netPercent, 0.90);
  near(fundingWindowTotal(short, long, 24, NOW).netPercent, -0.30);
});

test('two legs use the same successful coverage cutoff, excluding newer settlements on one leg', () => {
  const long = leg({ coverage: { from: NOW - 96 * HOUR, to: NOW - HOUR }, records: settlements().slice(1) });
  const short = leg({ records: [{ time: NOW, rate: 0.2 }, ...settlements(96, 0.0002).slice(1)] });
  const total = fundingWindowTotal(long, short, 24, NOW);
  assert.equal(total.asOf, NOW - HOUR); assert.equal(total.status, 'stale'); near(total.netPercent, 0.24);
});

test('one-day history may be complete while three days lack the preceding settlement', () => {
  const recent = leg({ records: settlements(40) });
  assert.equal(fundingWindowTotal(recent, leg(), 24, NOW).status, 'ready');
  const total = fundingWindowTotal(recent, leg(), 72, NOW);
  assert.equal(total.status, 'partial'); assert.equal(total.netPercent, null); assert.equal(total.longPercent, null);
});

test('missing, unsupported and empty histories never become zero; real settled zero is valid', () => {
  assert.equal(fundingWindowTotal(undefined, leg(), 24, NOW).status, 'pending');
  assert.equal(fundingWindowTotal(leg({ status: 'unsupported', error: '无法核实' }), leg(), 24, NOW).status, 'unsupported');
  assert.equal(fundingWindowTotal(leg({ records: [] }), leg(), 24, NOW).netPercent, null);
  assert.equal(fundingWindowTotal(leg({ records: settlements(96, 0) }), leg({ records: settlements(96, 0) }), 72, NOW).netPercent, 0);
  assert.equal(fundingWindowTotal(leg({ status: 'error', coverage: null, error: '读取失败' }), leg(), 24, NOW).status, 'error');
});

test('old coverage, failed updates and future clocks are explicitly marked while retaining old totals', () => {
  assert.equal(fundingWindowTotal(leg(), leg(), 24, NOW + PERPETUAL_FUNDING_STALE_MS + 1).status, 'stale');
  const failed = fundingWindowTotal(leg({ status: 'error', error: '读取失败', fetchedAt: NOW + 1000 }), leg(), 24, NOW + 1000);
  assert.equal(failed.status, 'error'); assert.equal(failed.asOf, NOW); assert.equal(failed.netPercent, 0);
  assert.equal(fundingWindowTotal(leg(), leg(), 24, NOW - 6000).status, 'stale');
});

test('7-day and 30-day windows share actual records with exact boundaries and direction', () => {
  const long = leg({ coverage: { from: NOW - 32 * 24 * HOUR, to: NOW }, records: settlements(32 * 24, -.0001) });
  const short = leg({ ...long, records: settlements(32 * 24, .0002) });
  for (const hours of [24, 72, 168, 720]) {
    const total = fundingWindowTotal(long, short, hours, NOW);
    assert.equal(total.status, 'ready'); assert.equal(total.longCount, hours);
    near(total.netPercent, hours * .03);
    near(fundingWindowTotal(short, long, hours, NOW).netPercent, -total.netPercent);
  }
  const partial = { ...long, backfillComplete: false, coverage: { from: NOW - 4 * 24 * HOUR, to: NOW }, records: settlements() };
  assert.equal(fundingWindowTotal(partial, short, 24, NOW).status, 'ready');
  assert.equal(fundingWindowTotal(partial, short, 168, NOW).status, 'pending');
  assert.equal(fundingWindowTotal({ ...partial, backfillComplete: true }, short, 720, NOW).status, 'partial');
});

function fixture(t, options = {}) {
  let now = NOW, calls = 0;
  const quotes = options.quotes ?? [quote('binance'), quote('bybit')], markets = new Map(quotes.map(row => [`${row.exchange}:${row.symbol}`, row]));
  const service = createPerpetualFundingHistoryService({ getSnapshot: () => ({ quotes }), getMarket: (exchange, symbol) => markets.get(`${exchange}:${symbol}`), clock: () => now,
    reader: async (...args) => { calls++; return options.reader ? options.reader(...args) : within(args[1]); }, hostSpacingMs: 0, ...options.service });
  service.start(); t.after(() => service.stop());
  return { service, quotes, markets, read: (pairs = [pair(quotes[0], quotes[1])]) => service.read({ pairs }), advance: ms => { now += ms; }, calls: () => calls };
}

test('回补进度只读在册同代的热缓存，不登记、触碰或重置合约', async t => {
  const key = 'binance:BTCUSDT', listedAt = NOW - 900 * HOUR;
  const quotes = [quote('binance', 'BTCUSDT', { listedAt }), quote('bybit'), quote('okx')];
  let snapshots = 0, loads = 0;
  const saves = [];
  const f = fixture(t, { quotes, service: {
    getSnapshot: () => { snapshots++; return { quotes }; },
    store: { loadFundingHistory() { loads++; return []; }, saveFundingHistory(entry) { saves.push(entry.lastAccessAt); } },
  } });
  const progress = () => f.service.progress();
  assert.equal(progress().legs.size, 0);
  f.read(); await f.service.collect();
  const before = [snapshots, loads, saves.length, f.calls()];
  const original = progress().legs.get(key);
  assert.equal(original.records.length, 97);
  assert.equal(progress().legs.has('okx:BTCUSDT'), false);
  f.advance(20_000);
  for (const change of [{ marketId: 1 }, { comparable: false }, { listedAt: NOW - HOUR }]) {
    f.markets.set(key, { ...quotes[0], ...change });
    assert.equal(progress().legs.has(key), false);
  }
  f.markets.delete(key);
  assert.equal(progress().legs.has(key), false);
  f.markets.set(key, quotes[0]);
  f.markets.set('bybit:BTCUSDT', { ...quotes[1], listedAt: NOW - HOUR });
  assert.equal(progress().legs.has('bybit:BTCUSDT'), false);
  assert.equal(progress().legs.get(key).records, original.records);
  await turn();
  assert.deepEqual([snapshots, loads, saves.length, f.calls()], before);
  assert.equal(f.service.metrics().cached, 2);
  await f.service.collect();
  assert.ok(saves.every(at => at === NOW), '进度读取不更新缓存访问时间');
  assert.equal(progress().legs.get('bybit:BTCUSDT').records.length, 2);
  await f.service.stop();
  assert.equal(progress(), null);
});

test('按交易所用实际回补跨度和经过时间测速，未推进与停启后停止估时', async t => {
  const f = fixture(t, { quotes: [quote('binance'), quote('bybit', 'BTCUSDT', { listedAt: NOW - HOUR })], service: { hostSpacingMs: 350 } });
  const venue = (name = 'binance') => f.service.progress().venues.get(name);
  f.read(); await f.service.collect();
  assert.deepEqual(venue(), { speed: null, cooldownUntil: 0, stalled: false });
  f.advance(10_000); await f.service.collect();
  assert.equal(venue().speed, null);
  f.advance(10_000); await f.service.collect();
  near(venue().speed, 8 * 24 * HOUR / 20_000);
  f.advance(20_000);
  near(venue().speed, 8 * 24 * HOUR / 40_000);
  f.advance(70_000);
  assert.deepEqual(venue(), { speed: null, cooldownUntil: 0, stalled: true });
  assert.equal(venue('bybit').stalled, false, '已查到上市日的合约不算停滞');
  await f.service.collect();
  assert.equal(venue().stalled, false);
  await f.service.stop(); f.service.start();
  assert.deepEqual(venue(), { speed: null, cooldownUntil: 0, stalled: false });
});

test('Bitget 分页回调仅计算新增覆盖，重复回调与最终合并不重复计速', async t => {
  const f = fixture(t, { quotes: [quote('bitget'), quote('bybit')], reader: async (market, range, { onProgress }) => {
    if (market.exchange === 'bitget') {
      for (const days of [8, 16, 32]) {
        if (days > 8) f.advance(10_000);
        const coverage = { from: range.to - days * 24 * HOUR, to: range.to };
        const page = { coverage, records: within(coverage) };
        onProgress(page); onProgress(page);
      }
    }
    return within(range);
  } });
  f.read(); await f.service.collect();
  const venue = () => f.service.progress().venues.get('bitget');
  near(venue().speed, 24 * 24 * HOUR / 20_000);
  f.advance(100_000);
  assert.deepEqual(venue(), { speed: null, cooldownUntil: 0, stalled: false });
});

test('reads reuse one contract cache while bounded chunks backfill once, then only the tail refreshes', async t => {
  const ranges = [], f = fixture(t, { reader: async (market, range) => { ranges.push({ key: market.exchange, ...range }); return within(range); } });
  assert.equal(f.read().legs['binance:BTCUSDT'].status, 'pending'); assert.equal(f.calls(), 0);
  f.read(); await f.service.collect();
  assert.equal(f.calls(), 2); assert.equal(f.read().legs['binance:BTCUSDT'].status, 'ready');
  for (let chunk = 1; chunk < 8; chunk++) await f.service.collect();
  assert.equal(f.calls(), 16); assert.equal(f.read().legs['binance:BTCUSDT'].backfillComplete, true);
  assert.equal(new Set(ranges.map(range => JSON.stringify(range))).size, 16);
  for (let read = 0; read < 10; read++) f.read();
  await turn(); await f.service.collect(); assert.equal(f.calls(), 16);
  f.advance(300_001); f.read(); await turn(); assert.equal(f.calls(), 16, 'Reading a cache does not trigger its refresh');
  await f.service.collect(); assert.equal(f.calls(), 16, 'No settlement is due');
  f.advance(HOUR + 60_000 - 300_001); await f.service.collect(); assert.equal(f.calls(), 18);
  assert.equal(ranges.at(-1).from, NOW); assert.equal(ranges.at(-1).to, NOW + HOUR + 60_000);
  assert.equal(f.read().legs['binance:BTCUSDT'].records.length, 768);
});

test('failed refresh retains successful records and coverage and retries with backoff', async t => {
  let fail = false;
  const f = fixture(t, { reader: async () => { if (fail) throw Error('transport'); return settlements(); } });
  f.read(); await f.service.collect(); fail = true; f.advance(300_001); f.read(); await f.service.collect();
  const cached = f.read().legs['binance:BTCUSDT'];
  assert.equal(cached.status, 'error'); assert.equal(cached.coverage.to, NOW); assert.equal(cached.fetchedAt, NOW); assert.equal(cached.records.length, 97);
  await f.service.collect(); assert.equal(f.calls(), 4);
  f.advance(60_001); f.read(); await f.service.collect(); assert.equal(f.calls(), 6);
});

test('invalid batches cannot schedule arbitrary contracts, mismatched bases, or oversized reads', async t => {
  const f = fixture(t), good = pair(...f.quotes);
  for (const pairs of [[{ ...good, longKey: 'https://example.invalid' }], [{ ...good, base: 'ETH' }], Array(31).fill(good), [good, { ...good, shortKey: good.longKey }]]) assert.throws(() => f.read(pairs), /有效/);
  await f.service.collect(); assert.equal(f.calls(), 0); assert.equal(f.service.metrics().cached, 0);
});

test('contract directory identity changes invalidate records and malformed settlements are rejected', async t => {
  let malformed = false;
  const f = fixture(t, { reader: async () => malformed ? [{ time: NOW, rate: NaN }] : settlements() });
  f.read(); await f.service.collect();
  f.markets.set('binance:BTCUSDT', { ...f.quotes[0], marketId: 123 }); malformed = true;
  assert.equal(f.read().legs['binance:BTCUSDT'].status, 'pending'); await f.service.collect();
  const value = f.read().legs['binance:BTCUSDT'];
  assert.equal(value.status, 'error'); assert.equal(value.coverage, null); assert.deepEqual(value.records, []);
});

test('queue caps concurrency, shares host budgets and keeps registered contracts updating without watches', async t => {
  const releases = [], quotes = ['hyperliquid', 'entropy', 'binance', 'bybit', 'gate'].map(exchange => quote(exchange));
  const f = fixture(t, { quotes, reader: () => new Promise(resolve => { releases.push(() => resolve(settlements())); }) });
  f.read(quotes.slice(1).map(other => pair(quotes[0], other)));
  const first = f.service.collect(); await turn();
  assert.equal(f.calls(), 3); assert.equal(f.service.metrics().inFlight, 3);
  releases.splice(0).forEach(release => release()); await first;
  f.advance(120_001); const next = f.service.collect(); await turn();
  assert.equal(f.service.metrics().inFlight, 3); assert.equal(f.calls(), 6);
  releases.splice(0).forEach(release => release()); await next;
});

test('rate limits defer all contracts on the same host; stopped jobs cannot publish', async t => {
  const called = [];
  const quotes = [quote('hyperliquid'), quote('entropy'), quote('bybit')];
  const f = fixture(t, { quotes, reader: async market => {
    called.push(market.exchange);
    if (market.exchange === 'hyperliquid') throw Object.assign(Error('limit'), { status: 429, retryAfterMs: 180_000 });
    return settlements();
  } });
  f.read([pair(quotes[0], quotes[2]), pair(quotes[1], quotes[2])]); await f.service.collect();
  await f.service.collect(); assert.equal(called.filter(exchange => exchange !== 'bybit').length, 1);
  const venues = f.service.progress().venues;
  assert.equal(venues.get('hyperliquid').cooldownUntil, NOW + 180_000);
  assert.equal(venues.get('entropy').cooldownUntil, NOW + 180_000);
  assert.equal(venues.get('bybit').cooldownUntil, 0);
  f.advance(60_000); f.read([pair(quotes[1], quotes[2])]); await f.service.collect(); assert.equal(called.filter(exchange => exchange !== 'bybit').length, 1);
  f.advance(120_000);
  assert.equal(f.service.progress().venues.get('entropy').cooldownUntil, 0);
  let aborted = false;
  const pending = fixture(t, { reader: (_market, _range, { signal }) => new Promise((resolve, reject) => { signal.addEventListener('abort', () => { aborted = true; reject(Error('aborted')); }); }) });
  pending.read(); void pending.service.collect(); await turn(); await pending.service.stop();
  assert.equal(aborted, true); assert.equal(pending.read().legs['binance:BTCUSDT'].status, 'pending');
});

test('cache is bounded and requests after stop cannot start new work', async t => {
  const quotes = [quote('bybit'), ...Array.from({ length: 6 }, (_, index) => quote('binance', `BTC${index}USDT`))];
  const f = fixture(t, { quotes, service: { cacheLimit: 4 } });
  for (const other of quotes.slice(1)) { f.read([pair(quotes[0], other)]); await f.service.collect(); }
  assert.ok(f.service.metrics().cached <= 4);
  await f.service.stop(); const calls = f.calls(); f.read(); await f.service.collect(); assert.equal(f.calls(), calls);
});

test('failed backfill preserves contiguous progress, then resumes the missing chunk', async t => {
  let fail = false;
  const requested = [], f = fixture(t, { reader: async (market, range) => {
    requested.push({ key: market.exchange, ...range });
    if (fail) throw Error('offline');
    return within(range);
  } });
  f.read(); await f.service.collect(); await f.service.collect();
  const before = f.read().legs['binance:BTCUSDT'];
  assert.equal(before.coverage.from, NOW - 8 * 24 * HOUR);
  fail = true; await f.service.collect();
  assert.deepEqual(f.read().legs['binance:BTCUSDT'].coverage, before.coverage);
  assert.equal(f.read().legs['binance:BTCUSDT'].records.length, before.records.length);
  fail = false; f.advance(60_001); await f.service.collect();
  assert.equal(requested.at(-1).to, before.coverage.from);
  assert.equal(f.read().legs['binance:BTCUSDT'].coverage.from, NOW - 12 * 24 * HOUR);
});

test('durable complete caches restart without downloads, then refresh even with no browser read', async t => {
  const disk = new Map(), ranges = [];
  const store = { loadFundingHistory: key => [...disk.values()].filter(entry => !key || entry.key === key).map(entry => structuredClone(entry)), saveFundingHistory: entry => disk.set(entry.key, structuredClone(entry)) };
  const first = fixture(t, { service: { store } }); first.read();
  for (let index = 0; index < 8; index++) await first.service.collect();
  await first.service.stop(); assert.equal(disk.size, 2);
  const restarted = fixture(t, { service: { store }, reader: async (_market, range) => { ranges.push(range); return within(range); } });
  await turn(); await restarted.service.collect(); assert.equal(restarted.calls(), 0);
  assert.equal(restarted.read().legs['binance:BTCUSDT'].backfillComplete, true);
  restarted.advance(300_001); await restarted.service.collect(); assert.equal(restarted.calls(), 0);
  restarted.advance(HOUR + 60_000 - 300_001); await restarted.service.collect();
  assert.equal(restarted.calls(), 2);
  assert.equal(ranges[0].from, NOW);
  assert.equal(disk.get('binance:BTCUSDT').value.coverage.to, NOW + HOUR + 60_000);
});

test('durable partial caches resume backfill and evicted contracts reload from disk', async t => {
  const disk = new Map();
  const store = { loadFundingHistory: key => [...disk.values()].filter(entry => !key || entry.key === key).map(entry => structuredClone(entry)), saveFundingHistory: entry => disk.set(entry.key, structuredClone(entry)) };
  const first = fixture(t, { service: { store } }); first.read(); await first.service.collect(); await first.service.collect(); await first.service.stop();
  const ranges = [], restarted = fixture(t, { service: { store }, reader: async (_market, range) => { ranges.push(range); return within(range); } });
  await restarted.service.collect();
  assert.equal(ranges[0].to, NOW - 8 * 24 * HOUR);
  assert.equal(restarted.read().legs['binance:BTCUSDT'].coverage.from, NOW - 12 * 24 * HOUR);
  await restarted.service.stop();
  // Disk-backed entries can be read even if they were outside the startup hot set.
  const late = fixture(t, { service: { store: { ...store, loadFundingHistory: key => key ? store.loadFundingHistory(key) : [] } } });
  assert.equal(late.read().legs['binance:BTCUSDT'].coverage.from, NOW - 12 * 24 * HOUR);
  assert.equal(late.calls(), 0);
});

test('published 8h terms keep both legs current without new coverage and retry only the late settlement', async t => {
  const quotes = ['binance', 'bybit'].map(exchange => quote(exchange, 'BTCUSDT', { fundingIntervalHours: 8, nextFundingAt: NOW + 8 * HOUR }));
  const ranges = []; let late = true;
  const f = fixture(t, { quotes, reader: async (market, range) => {
    ranges.push({ exchange: market.exchange, ...range });
    return within(range).filter(row => (row.time - NOW) % (8 * HOUR) === 0 && !(late && market.exchange === 'binance' && row.time === NOW + 8 * HOUR));
  } });
  f.read();
  for (let chunk = 0; chunk < 8; chunk++) await f.service.collect();
  const report = () => Object.values(f.read().legs);
  ranges.length = 0; f.advance(7 * HOUR); await f.service.collect();
  const [long, short] = report();
  assert.equal(fundingWindowTotal(long, short, 24, NOW + 7 * HOUR).status, 'ready');
  assert.equal(long.fetchedAt, NOW); assert.equal(long.coverage.to, NOW); assert.deepEqual(ranges, []);
  f.advance(HOUR + 60_000); await f.service.collect();
  assert.deepEqual(ranges.map(({ from, to }) => [from, to]), Array(2).fill([NOW, NOW + 8 * HOUR + 60_000]));
  ranges.length = 0; f.advance(PERPETUAL_FUNDING_STALE_MS);
  assert.equal(fundingWindowTotal(...report(), 24, NOW + 8 * HOUR + 60_000 + PERPETUAL_FUNDING_STALE_MS).status, 'stale');
  late = false; await f.service.collect();
  assert.deepEqual(ranges.map(({ exchange, from }) => [exchange, from]), [['binance', NOW + 8 * HOUR]]);
  assert.equal(fundingWindowTotal(...report(), 24, NOW + 8 * HOUR + 60_000 + PERPETUAL_FUNDING_STALE_MS).status, 'ready');
});

test('a missing settlement in an otherwise paged contract gets a bounded repair independently of the other leg', async t => {
  const hole = NOW - 6 * 24 * HOUR, calls = [];
  let absent = true;
  const f = fixture(t, { reader: async (market, range) => {
    calls.push({ exchange: market.exchange, ...range });
    return within(range).filter(row => !(absent && market.exchange === 'bybit' && row.time === hole));
  } });
  f.read(); for (let chunk = 0; chunk < 8; chunk++) await f.service.collect();
  const total = hours => fundingWindowTotal(...Object.values(f.read().legs), hours, NOW);
  assert.equal(total(24).status, 'ready');
  assert.equal(total(168).status, 'partial');
  assert.equal(total(168).shortPercent, null);
  assert.equal(total(720).netPercent, null);
  calls.length = 0; f.advance(HOUR); absent = false; await f.service.collect();
  assert.deepEqual(calls, [{ exchange: 'bybit', from: hole, to: hole + HOUR - 1 }]);
  assert.ok(f.read().legs['bybit:BTCUSDT'].records.some(row => row.time === hole));
  assert.equal(f.read().legs['bybit:BTCUSDT'].coverage.to, NOW);
  assert.equal(total(168).status, 'ready');
});

test('按旧周期回补跨日缺口，空读不放行，真实零费率补齐后才恢复排行', async t => {
  const quotes = ['binance', 'bybit'].map(id => quote(id, 'BTCUSDT', { fundingIntervalHours: 8, nextFundingAt: NOW + 8 * HOUR }));
  const changed = NOW - 48 * HOUR, hole = NOW - 72 * HOUR;
  const ranges = [];
  let recovered = false;
  const f = fixture(t, { quotes, reader: async (market, range) => {
    ranges.push({ exchange: market.exchange, ...range });
    return within(range).filter(({ time }) => time <= changed || (time - NOW) % (8 * HOUR) === 0)
      .flatMap(row => market.exchange === 'binance' && row.time === hole
        ? recovered ? [{ time: hole + 3, rate: 0 }] : [] : [row]);
  } });
  const scanner = createPerpetualScannerDataService({ clock: () => NOW, fundingHistory: f.service,
    getSnapshot: () => ({ quotes }), getMarket: (exchange, symbol) => f.markets.get(`${exchange}:${symbol}`) });
  const totals = () => Object.values(scanner.read({ pairs: [pair(...quotes)], metrics: false, historyHours: [24, 72, 168, 720] }).history)[0];
  f.read(); await f.service.collect();
  assert.equal(totals()[24].status, 'ready');
  assert.equal(totals()[72].status, 'ready', '缺口刚好落在开区间左界');
  for (let chunk = 1; chunk < 8; chunk++) await f.service.collect();
  const partial = totals();
  assert.equal(partial[168].status, 'partial'); assert.match(partial[720].reason, /结算缺口/);
  assert.equal(partial[168].netPercent, null); assert.ok(partial[168].shortPercent > 0);
  ranges.length = 0;
  f.advance(HOUR); await f.service.collect();
  assert.deepEqual(ranges, [{ exchange: 'binance', from: hole, to: hole + HOUR - 1 }]);
  assert.equal(totals()[168].netPercent, null);
  recovered = true; f.advance(HOUR); await f.service.collect();
  assert.equal(totals()[168].status, 'ready'); near(totals()[168].netPercent, 0.01);
  assert.equal(totals()[720].status, 'ready');
});

test('旧八小时结算改按小时结算后不补空闲小时，较短窗口缺口在首次读取即不可排行', async t => {
  const f = fixture(t, { reader: async (market, range) => within(range)
    .filter(row => row.time >= NOW - 36 * HOUR || (row.time - NOW) % (8 * HOUR) === 0)
    .filter(row => market.exchange !== 'bybit' || row.time !== NOW - 3 * HOUR) });
  f.read(); await f.service.collect();
  const values = Object.values(f.read().legs);
  assert.equal(fundingWindowTotal(values[0], values[0], 72, NOW).status, 'ready');
  const broken = fundingWindowTotal(...values, 24, NOW);
  assert.equal(broken.status, 'partial'); assert.equal(broken.netPercent, null);
  assert.equal(broken.shortCount, 23);
});

test('额外结算不抵消漏掉的常规结算，修复按八小时锚点取回且保留额外记录', async t => {
  const hole = NOW - 16 * HOUR, extra = hole - 4 * HOUR, calls = [];
  const quotes = ['binance', 'bybit'].map(id => quote(id, 'BTCUSDT', { fundingIntervalHours: 8, nextFundingAt: NOW + 8 * HOUR }));
  let absent = true;
  const f = fixture(t, { quotes, reader: (market, range) => {
    calls.push({ exchange: market.exchange, ...range });
    return within(range).filter(({ time }) => market.exchange === 'binance' && time === extra
      || ((time - NOW) % (8 * HOUR) === 0 && !(absent && market.exchange === 'binance' && time === hole)));
  } });
  f.read(); for (let i = 0; i < 8; i++) await f.service.collect();
  const day = () => fundingWindowTotal(...Object.values(f.read().legs), 24, NOW + HOUR);
  assert.equal(day().longCount, 3);
  assert.equal(day().status, 'partial'); assert.equal(day().netPercent, null);
  calls.length = 0; absent = false; f.advance(HOUR); await f.service.collect();
  assert.deepEqual(calls, [{ exchange: 'binance', from: hole, to: hole + 8 * HOUR - 1 }]);
  assert.equal(day().status, 'ready'); assert.equal(day().longCount, 4);
  near(day().netPercent, -0.01);
});

test('周期切换初期按最新公布时刻确认新段，保留旧周期且只回补新段真正缺失的一笔', async t => {
  const quotes = [quote('binance', 'BTCUSDT', { fundingIntervalHours: 8, nextFundingAt: NOW + 8 * HOUR }),
    quote('bybit', 'BTCUSDT', { fundingIntervalHours: 1, nextFundingAt: NOW + HOUR })];
  const calls = [], hole = NOW - 2 * HOUR;
  let absent = true;
  const f = fixture(t, { quotes, service: { getQuote: exchange => quotes.find(q => q.exchange === exchange) }, reader: (market, range) => {
    calls.push({ exchange: market.exchange, ...range });
    return within(range).filter(({ time }) => market.exchange === 'binance'
      ? time <= NOW - 16 * HOUR || (time - NOW) % (8 * HOUR) === 0
      : (time - NOW) % (8 * HOUR) === 0 || (time >= NOW - 4 * HOUR && !(absent && time === hole)));
  } });
  // Both catalogs still publish the previous interval while quotes show the switch.
  f.markets.set('binance:BTCUSDT', quote('binance', 'BTCUSDT', { fundingIntervalHours: 1 }));
  f.markets.set('bybit:BTCUSDT', quote('bybit', 'BTCUSDT', { fundingIntervalHours: 8 }));
  f.read(); for (let i = 0; i < 8; i++) await f.service.collect();
  const [long, short] = Object.values(f.read().legs);
  assert.equal(long.schedule.interval, 8 * HOUR);
  assert.equal(short.schedule.interval, HOUR);
  assert.equal(fundingWindowTotal(long, long, 24, NOW).status, 'ready');
  assert.equal(fundingWindowTotal(long, short, 24, NOW).status, 'partial');
  calls.length = 0; absent = false; f.advance(HOUR); await f.service.collect();
  assert.deepEqual(calls, [{ exchange: 'bybit', from: hole, to: hole + HOUR - 1 }]);
  assert.equal(fundingWindowTotal(...Object.values(f.read().legs), 24, NOW + HOUR).status, 'ready');
});

test('24 小时边界沿用每小时第 30 秒的结算偏移，不把缺口提前归入前一天', () => {
  const hole = NOW - 24 * HOUR + 30_000;
  const missing = leg({ records: settlements(95).map(row => ({ ...row, time: row.time - HOUR + 30_000 })).filter(row => row.time !== hole) });
  missing.records.at(-1).time -= 1000; // A remote outlier cannot shift this gap across the cutoff.
  for (const delta of [10_000, 30_000]) {
    missing.coverage.to = NOW + delta;
    if (delta === 30_000) missing.records.unshift({ time: NOW + delta, rate: 0 });
    const other = leg({ coverage: missing.coverage });
    const total = fundingWindowTotal(missing, other, 24, NOW + delta);
    assert.equal(total.longCount, delta === 10_000 ? 23 : 24);
    assert.equal(total.status, delta === 10_000 ? 'partial' : 'ready');
  }
});

test('超过四天的连续缺口即便首批空读也继续轮转，且不误伤空段外的短窗口', async t => {
  const start = NOW - 12 * 24 * HOUR, end = NOW - 6 * 24 * HOUR, ranges = [];
  const f = fixture(t, { reader: (market, range) => {
    if (market.exchange === 'binance' && range.from >= start && range.from < end) ranges.push(range);
    return within(range).filter(row => market.exchange !== 'binance' || row.time < start || row.time >= end);
  } });
  f.read(); for (let chunk = 0; chunk < 8; chunk++) await f.service.collect();
  ranges.length = 0;
  f.advance(HOUR); await f.service.collect();
  f.advance(HOUR); await f.service.collect(); // 新结算优先于旧缺口。
  await f.service.collect();
  assert.deepEqual(ranges, [{ from: start, to: start + 96 * HOUR - 1 }, { from: start + 96 * HOUR, to: end - 1 }]);
  const values = Object.values(f.read().legs);
  assert.equal(fundingWindowTotal(...values, 168, NOW + 2 * HOUR).netPercent, null);
  assert.equal(fundingWindowTotal(...values, 72, NOW + 2 * HOUR).status, 'ready');
});

test('同名资金费换代隔离热缓存和重启恢复，缺字段与无效上市日保留确认值', async t => {
  const key = 'binance:BTCUSDT', first = NOW - 1000 * HOUR, next = NOW - 3 * HOUR;
  const disk = new Map();
  const store = { loadFundingHistory: key => [...disk.values()].filter(entry => !key || entry.key === key).map(entry => structuredClone(entry)),
    saveFundingHistory: entry => disk.set(entry.key, structuredClone(entry)) };
  const f = fixture(t, { service: { store } });
  f.markets.set(key, { ...f.quotes[0], listedAt: first });
  f.read(); for (let i = 0; i < 8; i++) await f.service.collect();
  for (const listedAt of [undefined, null, 0, NOW + HOUR]) {
    f.markets.set(key, { ...f.quotes[0], listedAt });
    assert.equal(f.read().legs[key].listedAt, first);
    assert.equal(f.read().legs[key].records.length, 769);
  }
  await f.service.stop();
  const restored = fixture(t, { service: { store } });
  assert.equal(restored.read().legs[key].listedAt, first);
  restored.markets.set(key, { ...restored.quotes[0], listedAt: next });
  const pending = restored.read().legs;
  assert.equal(pending[key].status, 'pending'); assert.deepEqual(pending[key].records, []);
  assert.equal(pending['bybit:BTCUSDT'].records.length, 769);
  assert.equal(disk.get(key).value.coverage, null);
  await restored.service.collect(); await turn();
  assert.deepEqual(restored.read().legs[key].records, within({ from: next, to: NOW }));
  restored.markets.set(key, quote('binance', 'BTCUSDT', { fundingIntervalHours: 1 }));
  restored.quotes[0].listedAt = first;
  restored.quotes[0].fundingIntervalHours = 8;
  assert.equal(restored.read().legs[key].listedAt, next, '旧报价不能在目录缺字段时恢复上一代');
  assert.equal(restored.read().legs[key].schedule.interval, HOUR, '已知上一代的报价不能改本代结算周期');
  assert.equal(restored.read().legs[key].records.length, 4);
  await restored.service.stop();
  const again = fixture(t, { service: { store } });
  again.markets.set(key, { ...again.quotes[0], listedAt: NOW - 2 * HOUR });
  assert.deepEqual(again.read().legs[key].records, []);
});

test('资金费旧请求在分页回调和最终完成时都复核目录，无需先触发页面读取', async t => {
  const key = 'binance:BTCUSDT', first = NOW - 1000 * HOUR, next = NOW - 2 * HOUR;
  const saved = [];
  let finish;
  const f = fixture(t, { service: { store: { saveFundingHistory: entry => saved.push(structuredClone(entry)) } },
    reader: (market, range, { onProgress }) => market.exchange === 'bybit' ? within(range) : new Promise(resolve => {
      finish = () => { onProgress({ coverage: range, records: within(range, 0.9) }); resolve(within(range, 0.9)); };
    }) });
  f.markets.set(key, { ...f.quotes[0], listedAt: first });
  f.read(); const pending = f.service.collect(); await turn();
  f.markets.set(key, { ...f.quotes[0], listedAt: next });
  finish(); await pending;
  assert.ok(saved.filter(entry => entry.key === key).every(entry => !entry.value.records.length));
  assert.equal(f.read().legs[key].listedAt, next);
  assert.equal(f.read().legs[key].coverage, null);
});

test('persist retries do not fetch again and untrusted/corrupt persisted data is never exposed', async t => {
  let diskFailed = true, saved = 0;
  const store = { loadFundingHistory: () => [{ key: 'binance:BTCUSDT', market: quote('binance'), value: { records: [{ time: NOW, rate: NaN }] } }], saveFundingHistory: () => { if (diskFailed) throw Error('disk full'); saved++; } };
  const f = fixture(t, { service: { store }, reader: async (_market, range, options) => {
    options.onProgress({ coverage: range, records: within(range) }); return within(range);
  } });
  assert.equal(f.read().legs['binance:BTCUSDT'].coverage, null);
  for (let index = 0; index < 8; index++) await f.service.collect();
  assert.match(f.read().storageError, /保存失败/); const calls = f.calls();
  diskFailed = false; f.advance(5001); await f.service.collect();
  assert.equal(f.calls(), calls); assert.equal(saved, 2); assert.equal(f.read().storageError, undefined);
});

test('overlapping settlement conflicts cannot widen successful coverage or overwrite cached rates', async t => {
  let conflict = false;
  const f = fixture(t, { reader: async (_market, range) => within(range, conflict ? .5 : .0001) });
  f.read(); await f.service.collect(); const before = f.read().legs['binance:BTCUSDT'];
  conflict = true; await f.service.collect();
  const after = f.read().legs['binance:BTCUSDT'];
  assert.equal(after.status, 'error'); assert.deepEqual(after.coverage, before.coverage); assert.deepEqual(after.records, before.records);
});

test('more than 300 contracts on one host all start and backfill despite continuously due refreshes', async t => {
  let now = NOW;
  const markets = Array.from({ length: 310 }, (_, index) => quote('binance', `C${index}USDT`, { base: `C${index}` }));
  const catalog = new Map(markets.map(market => [market.symbol, market])), calls = new Map(), saved = new Map();
  const pending = markets.map(market => {
    const key = `binance:${market.symbol}`, identity = JSON.stringify([market.exchange, market.symbol, market.base, market.quoteCurrency, null, 1, null, null]);
    return { key, identity, market, lastAccessAt: NOW, retryAt: 0, value: { key, identity, exchange: 'binance', symbol: market.symbol, status: 'pending', fetchedAt: null, coverage: null, records: [], error: '', backfillComplete: false, nextRefreshAt: 0 } };
  });
  const service = createPerpetualFundingHistoryService({ clock: () => now, getSnapshot: () => ({ quotes: markets }), getMarket: (_exchange, symbol) => catalog.get(symbol),
    store: { loadFundingHistory: () => pending, saveFundingHistory: entry => saved.set(entry.key, structuredClone(entry)) },
    reader: async (market, range) => { calls.set(market.symbol, (calls.get(market.symbol) ?? 0) + 1); return within(range); } });
  t.after(() => service.stop()); service.start();
  for (let second = 0; second < 1200; second++) { await service.collect(); now += 1000; }
  assert.equal(calls.size, markets.length);
  for (const market of markets) {
    const value = saved.get(`binance:${market.symbol}`).value;
    assert.ok(value.coverage.to - value.coverage.from >= 8 * 24 * HOUR, `${market.symbol} backfill starved`);
  }
  for (let second = 1200; second < 6000; second++) { await service.collect(); now += 1000; }
  for (const market of markets) assert.equal(saved.get(`binance:${market.symbol}`).value.backfillComplete, true, `${market.symbol} never finished 32 days`);
});

test('retrying failed refreshes cannot monopolize the host ahead of new contracts', async t => {
  let now = NOW;
  const calls = new Set(), entries = Array.from({ length: 310 }, (_, index) => {
    const market = quote('binance', `C${index}USDT`, { base: `C${index}` }), key = `binance:${market.symbol}`;
    const identity = JSON.stringify([market.exchange, market.symbol, market.base, market.quoteCurrency, null, 1, null, null]);
    const coverage = index < 300 ? { from: NOW - 33 * 24 * HOUR, to: NOW - 24 * HOUR } : null;
    return { key, identity, market, lastAccessAt: NOW, retryAt: 0, value: { key, identity, exchange: 'binance', symbol: market.symbol, status: coverage ? 'ready' : 'pending', fetchedAt: coverage?.to ?? null, coverage, records: coverage ? within(coverage) : [], error: '', backfillComplete: Boolean(coverage), nextRefreshAt: coverage ? NOW - 23 * HOUR : 0 } };
  });
  const catalog = new Map(entries.map(entry => [entry.market.symbol, entry.market]));
  const service = createPerpetualFundingHistoryService({ clock: () => now, getSnapshot: () => ({ quotes: [...catalog.values()] }), getMarket: (_exchange, symbol) => catalog.get(symbol),
    store: { loadFundingHistory: () => entries }, reader: async (market, range) => {
      calls.add(market.symbol); if (Number(market.base.slice(1)) < 300) throw Error('Persistent upstream failure'); return within(range);
    } });
  t.after(() => service.stop()); service.start();
  for (let second = 0; second < 1800; second++) { await service.collect(); now += 1000; }
  assert.equal(calls.size, entries.length);
});

test('首段 4 天优先于 32 天深回补与过期缓存刷新，且 4 天到 8 天先于 8 到 32 天', async t => {
  let now = NOW;
  const order = [];
  const makeSaved = (symbol, fromOffsetDays, toOffsetHours, complete = false) => {
    const market = quote('binance', symbol, { base: symbol.replace('USDT', '') });
    const key = `binance:${symbol}`;
    const identity = JSON.stringify([market.exchange, market.symbol, market.base, market.quoteCurrency, null, 1, null, null]);
    const coverage = { from: NOW - fromOffsetDays * 24 * HOUR, to: NOW - toOffsetHours * HOUR };
    return {
      key, identity, market, lastAccessAt: NOW, retryAt: 0, backfillDueAt: NOW - 60_000,
      value: {
        key, identity, exchange: 'binance', symbol, status: 'ready', fetchedAt: coverage.to, coverage,
        records: within(coverage), error: '', backfillComplete: complete,
        nextRefreshAt: coverage.to + HOUR,
      },
    };
  };
  const saved = [
    makeSaved('DEEP1USDT', 10, 0, false),     // band 3: 8..32d deep backfill
    makeSaved('DEEP2USDT', 10, 0, false),     // band 3
    makeSaved('REF1USDT', 32, 2, true),       // band 1: overdue refresh
    makeSaved('MID1USDT', 4, 0, false),       // band 2: 4d->8d backfill
  ];
  const freshMarket = quote('binance', 'NEW1USDT', { base: 'NEW1' });
  const freshHelper = quote('bybit', 'NEW1USDT', { base: 'NEW1' });
  const allQuotes = [...saved.map(s => s.market), freshMarket, freshHelper];
  const catalog = new Map(allQuotes.map(q => [`${q.exchange}:${q.symbol}`, q]));
  const service = createPerpetualFundingHistoryService({
    clock: () => now,
    getSnapshot: () => ({ quotes: allQuotes }),
    getMarket: (exchange, symbol) => catalog.get(`${exchange}:${symbol}`),
    store: { loadFundingHistory: key => (key ? saved.filter(e => e.key === key) : saved) },
    reader: async (market, range) => {
      if (market.exchange === 'binance') order.push(market.symbol);
      return within(range);
    },
  });
  t.after(() => service.stop());
  service.start();
  service.read({ pairs: [{ base: 'NEW1', longKey: 'binance:NEW1USDT', shortKey: 'bybit:NEW1USDT' }] });
  for (let i = 0; i < 6; i++) {
    await service.collect();
    now += 1000;
  }
  assert.equal(order[0], 'NEW1USDT', '全新合约首段 4 天应排在刷新与深回补之前');
  assert.equal(order[1], 'REF1USDT', '到期刷新应排在 4d->8d 之前');
  assert.ok(order.indexOf('MID1USDT') < order.indexOf('DEEP1USDT'), '4d->8d 回补应先于 8..32d 深回补');
  assert.ok(order.indexOf('NEW1USDT', 1) < order.indexOf('DEEP1USDT'), '新合约次段 4d->8d 同样先于旧合约 32d 深回补');
});

test('持续新合约涌入下按 8:1 让位给旧合约深回补，防止饥饿', async t => {
  let now = NOW;
  const order = [];
  const deepMarket = quote('binance', 'OLD0USDT', { base: 'OLD0' });
  const deepKey = 'binance:OLD0USDT';
  const deepIdentity = JSON.stringify([deepMarket.exchange, deepMarket.symbol, deepMarket.base, deepMarket.quoteCurrency, null, 1, null, null]);
  const deepCov = { from: NOW - 10 * 24 * HOUR, to: NOW };
  const entries = [
    {
      key: deepKey, identity: deepIdentity, market: deepMarket, lastAccessAt: NOW, retryAt: 0, backfillDueAt: NOW - 60_000,
      value: {
        key: deepKey, identity: deepIdentity, exchange: 'binance', symbol: 'OLD0USDT', status: 'ready',
        fetchedAt: NOW, coverage: deepCov, records: within(deepCov), error: '', backfillComplete: false, nextRefreshAt: NOW + 2 * HOUR,
      },
    },
    ...Array.from({ length: 12 }, (_, i) => {
      const m = quote('binance', `NEW${i}USDT`, { base: `NEW${i}`, listedAt: NOW - 3 * 24 * HOUR });
      const key = `binance:${m.symbol}`;
      const identity = JSON.stringify([m.exchange, m.symbol, m.base, m.quoteCurrency, null, 1, null, null]);
      return {
        key, identity, market: m, lastAccessAt: NOW, retryAt: 0, backfillDueAt: NOW,
        value: { key, identity, exchange: 'binance', symbol: m.symbol, status: 'pending', fetchedAt: null, coverage: null, records: [], error: '', backfillComplete: false, nextRefreshAt: 0 },
      };
    }),
  ];
  const catalog = new Map(entries.map(e => [e.market.symbol, e.market]));
  const service = createPerpetualFundingHistoryService({
    clock: () => now,
    getSnapshot: () => ({ quotes: entries.map(e => e.market) }),
    getMarket: (_exchange, symbol) => catalog.get(symbol),
    store: { loadFundingHistory: key => (key ? entries.filter(e => e.key === key) : entries) },
    reader: async (market, range) => { order.push(market.symbol); return within(range); },
  });
  t.after(() => service.stop());
  service.start();
  for (let i = 0; i < 10; i++) {
    await service.collect();
    now += 1000;
  }
  assert.ok(order.slice(0, 8).every(sym => sym.startsWith('NEW')), '前 8 拍优先服务新合约首段 4 天');
  assert.equal(order[8], 'OLD0USDT', '第 9 拍按 8:1 让位给旧合约深回补');
  assert.ok(order[9].startsWith('NEW'), '让位 1 拍后恢复服务剩余新合约首段 4 天');
});

test('无全目录归档也能整月首采，截短首包只认实际左界，403 冷却不被快速调度跳过', async t => {
  const calls = [];
  const reader = Object.assign(async (m, range) => {
    calls.push({ exchange: m.exchange, ...range });
    if (m.exchange === 'binance' && calls.length === 1) throw Object.assign(Error(), { status: 403 });
    if (m.exchange === 'bybit' && calls.length === 2) return within({ from: NOW - 72 * HOUR, to: NOW });
    return within(range);
  }, { wideHistory: true });
  const f = fixture(t, { service: { reader } });
  f.read(); await turn();
  assert.equal(calls.length, 2);
  assert.ok(calls.every(r => r.to - r.from === 32 * 24 * HOUR));
  assert.equal(f.read().legs['bybit:BTCUSDT'].coverage.from, NOW - 72 * HOUR);
  f.advance(60_000); await f.service.collect();
  assert.equal(f.read().legs['bybit:BTCUSDT'].backfillComplete, true);
  assert.equal(calls.filter(c => c.exchange === 'binance').length, 1);
  f.advance(240_000); await f.service.collect();
  const binance = calls.filter(c => c.exchange === 'binance');
  assert.equal(binance.length, 2);
  assert.equal(binance[1].to - binance[1].from, 96 * HOUR);
});

test('重连未收到目录时不启动历史读取，空月窗退避后改查四天且不虚增覆盖', async t => {
  let ready = false;
  const calls = [];
  const reader = Object.assign(async (_m, range) => {
    calls.push(range);
    return range.to - range.from > 96 * HOUR ? [] : within(range);
  }, { wideHistory: true });
  const f = fixture(t, { service: { reader, catalogReady: () => ready } });
  f.read(); await turn();
  assert.equal(calls.length, 0);
  ready = true;
  await f.service.collect();
  const empty = f.read().legs['binance:BTCUSDT'];
  assert.equal(empty.status, 'error');
  assert.equal(empty.coverage, null);
  f.advance(60_000); await f.service.collect();
  const retried = f.read().legs['binance:BTCUSDT'];
  assert.equal(retried.coverage.to - retried.coverage.from, 96 * HOUR);
  assert.equal(retried.backfillComplete, false);
});

test('按需首采遗漏恰好一个结算周期时，按月初真实间隔续读，不能用当前较长的周期认定已补齐', async t => {
  const listedAt = NOW - 721 * HOUR;
  const quotes = ['binance', 'bybit'].map(id => quote(id, 'BTCUSDT', { listedAt, fundingIntervalHours: 8 }));
  const reader = Object.assign(async (_m, range) => within(range).slice(range.to === NOW ? 1 : 0), { wideHistory: true });
  const f = fixture(t, { quotes, service: { reader } });
  f.read(); await turn();
  const before = f.read().legs['bybit:BTCUSDT'];
  assert.equal(before.coverage.from, listedAt + HOUR);
  assert.equal(before.backfillComplete, false);
  f.advance(1000); await f.service.collect();
  const after = f.read().legs['bybit:BTCUSDT'];
  assert.equal(after.records[0].time, listedAt);
  assert.equal(after.backfillComplete, true);
});

test('月初 4h 改 8h 且首包少左锚点，按需采集不得用后续间隔反推覆盖', async t => {
  const anchor = NOW - 720 * HOUR, listedAt = anchor - HOUR;
  const quotes = ['binance', 'bybit'].map(id => quote(id, 'BTCUSDT', { listedAt, fundingIntervalHours: 8, nextFundingAt: NOW + 4 * HOUR }));
  const reader = Object.assign(async (_m, range) => within(range).filter(row =>
    (row.time === anchor && range.to < NOW) || (row.time - anchor) % (8 * HOUR) === 4 * HOUR), { wideHistory: true });
  const f = fixture(t, { quotes, service: { reader } });
  f.read(); await turn();
  const { legs } = f.read();
  assert.equal(legs['bybit:BTCUSDT'].coverage.from, anchor + 4 * HOUR);
  assert.equal(legs['bybit:BTCUSDT'].backfillComplete, false);
  assert.equal(fundingWindowTotal(legs['binance:BTCUSDT'], legs['bybit:BTCUSDT'], 720, NOW).status, 'pending');
  f.advance(1000); await f.service.collect();
  const after = f.read().legs;
  assert.equal(after['bybit:BTCUSDT'].records[0].time, anchor);
  assert.equal(fundingWindowTotal(after['binance:BTCUSDT'], after['bybit:BTCUSDT'], 720, NOW).status, 'ready');
});
