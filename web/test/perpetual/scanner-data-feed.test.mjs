// Ported from project-aggregation 工作台 modules/monitor/tests/perpetual-scanner-data-feed.test.mjs (commit c84ba27). Changes: import paths only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as settle } from 'node:timers/promises';
import { metricRegistrationPairs, createPerpetualScannerDataCache, isPerpetualScannerDataReport, PerpetualScannerDataCache, startPerpetualScannerDataFeed } from '../../src/monitor-perpetual/perpetual-scanner-data-feed.ts';
import { createScannerDataPairSelector, scannerDataPairKey, scannerDataHistoryForPair } from '../../../src/vendor/perpetual-scanner-data.ts';
import { scannerHistoryValue } from '../../src/monitor-perpetual/perpetual-scanner-filters.ts';
import { createPerpetualScannerDataService } from '../../../src/vendor/perpetual-scanner-data-service.mjs';
import { createPerpetualFundingHistoryService } from '../../../src/vendor/perpetual-funding-history-service.mjs';
import { createPerpetualMarketMetricsService } from '../../../src/vendor/perpetual-market-metrics-service.mjs';

const NOW = Date.UTC(2026, 9, 8), HOUR = 3600000;
const pair = index => ({ base: `C${index}`, longKey: `a:C${index}`, shortKey: `b:C${index}`, identity: `C${index}:v1` });
const all = { metrics: true, historyHours: [24, 168, 720] };
const amount = (value, at = NOW) => ({ value, currency: value === null ? null : 'USDT', observedAt: value === null ? null : at, source: 'fixture', error: '' });
const total = (hours, status = 'ready', count = hours) => ({ hours, asOf: status === 'pending' ? null : NOW, longPercent: status === 'ready' ? 1 : null, shortPercent: status === 'ready' ? 2 : null, netPercent: status === 'ready' ? 1 : null, longCount: count, shortCount: count, status, reason: status === 'pending' ? '正在回补' : '' });
function response(request, status = 'ready', count) {
  return { schemaVersion: 1, generatedAt: NOW,
    metrics: request.metrics ? Object.fromEntries(request.pairs.flatMap(pair => [pair.longKey, pair.shortKey]).map(key => {
      const [exchange, symbol] = key.split(':');
      return [key, { key, exchange, symbol, identity: `${key}:v1`, status, fetchedAt: status === 'ready' ? NOW : null,
        volume24h: amount(status === 'ready' ? 0 : null), openInterest: amount(status === 'ready' ? 100 : null), error: '' }];
    })) : {},
    history: Object.fromEntries(request.pairs.map(pair => [scannerDataPairKey(pair), Object.fromEntries(request.historyHours.map(hours => [hours, total(hours, status, count)]))])),
  };
}
function runtime() {
  let now = NOW, sequence = 0;
  const timers = new Map();
  const environment = { now: () => now, schedule: (callback, delay) => { const id = ++sequence; timers.set(id, { callback, at: now + delay }); return id; }, cancel: timer => timers.delete(timer) };
  async function advance(ms) {
    const end = now + ms; let turns = 0;
    while (true) {
      const next = [...timers].filter(([, timer]) => timer.at <= end).sort(([, a], [, b]) => a.at - b.at)[0];
      if (!next) break;
      assert.ok(++turns < 20000, 'timer queue failed to make progress');
      now = next[1].at; timers.delete(next[0]); next[1].callback(); await settle();
    }
    now = end; await settle();
  }
  return { ...environment, timers, advance };
}
function fixture(load = async request => response(request), options = {}) {
  const time = options.time ?? runtime(), requests = [], reports = [], errors = [], loading = [];
  const feed = startPerpetualScannerDataFeed({ ...time, ...options,
    load: (request, signal) => { requests.push({ request: structuredClone(request), signal }); return load(request, signal); },
    onData: report => reports.push(report), onError: error => errors.push(error), onLoading: value => loading.push(value),
  });
  return { feed, time, requests, reports, errors, loading };
}

test('13,342 directions keep directory identities local and fit through the actual HTTP JSON reader', async t => {
  const { withMarketMetadata } = await import('../../../src/vendor/perpetual-stream.mjs');
  const { readJson } = await import('../../../src/http-public.ts');
  const { Readable } = await import('node:stream');
  const rows = [];
  for (let i = 0; i < 123; i++) {
    const base = 'F' + String(i).padStart(3, '0');
    const contracts = Array.from({ length: i < 121 ? 11 : i === 121 ? 6 : 2 }, (_, n) => {
      const market = { exchange: 'venue' + n, symbol: base + 'USDT', base, quoteCurrency: 'USDT', listedAt: NOW - 1000 * HOUR };
      return withMarketMetadata({ ...market, receivedAt: NOW }, market);
    });
    for (const long of contracts) for (const short of contracts) if (long !== short) rows.push({ base, long, short });
  }
  const pairs = metricRegistrationPairs(createScannerDataPairSelector()(rows));
  assert.equal(rows.length, 13342);
  assert.ok(Buffer.byteLength(JSON.stringify(pairs.slice(0, 30))) > 16384, 'fixture reproduces the untrimmed HTTP overflow');
  const f = fixture(async request => {
    const body = Buffer.from(JSON.stringify(request)), stream = Readable.from([body]);
    stream.headers = { 'content-length': body.length };
    return response(await readJson(stream));
  });
  t.after(() => f.feed.stop());
  f.feed.setSelection(pairs, { metrics: true, historyHours: [] }, true); f.feed.setActive(true);
  await settle(); await f.time.advance(200);
  assert.equal(f.requests.length, 25);
  for (const { request } of f.requests) {
    assert.ok(request.pairs.length <= 30 && Buffer.byteLength(JSON.stringify(request)) <= 16384);
    assert.ok(request.pairs.every(p => !('identity' in p) && p.shortListedAt === NOW - 1000 * HOUR));
  }
  const metrics = f.reports.at(-1).metrics;
  assert.equal(f.errors.at(-1), '');
  assert.ok(rows.every(({ long, short }) => [long, short].every(q => metrics[q.exchange + ':' + q.symbol]?.status === 'ready')));
});

test('UTF-8 byte budget splits full history requests before sending, keeping every window', async () => {
  const pairs = Array.from({ length: 30 }, (_, i) => {
    const base = '币'.repeat(70) + i;
    return { base, longKey: 'a:' + base, shortKey: 'b:' + base };
  });
  const f = fixture();
  f.feed.setSelection(pairs, all); f.feed.setActive(true); await settle();
  assert.ok(f.requests.length > 1);
  assert.ok(f.requests.every(({ request }) => Buffer.byteLength(JSON.stringify(request)) <= 16384));
  assert.equal(f.requests.flatMap(x => x.request.pairs).length, 30);
  assert.ok(pairs.every(p => f.reports.at(-1).history[scannerDataPairKey(p)][720].status === 'ready'));
  f.feed.stop();
});

test('413 learns a smaller limit, retries serially and does not replay the rejected batch', async () => {
  let rejected = 0, running = 0, peak = 0;
  const f = fixture(async request => {
    peak = Math.max(peak, ++running); await Promise.resolve(); running--;
    if (request.pairs.length > 2) { rejected++; throw Object.assign(Error('proxy'), { status: 413 }); }
    return response(request);
  });
  f.feed.setSelection([0, 1, 2, 3].map(pair), { metrics: true, historyHours: [] }); f.feed.setActive(true); await settle();
  await f.time.advance(60_000);
  assert.equal(rejected, 1); assert.equal(peak, 1);
  assert.equal(f.requests.length, 7); assert.equal(f.errors.at(-1), '');
  assert.equal(Object.keys(f.reports.at(-1).metrics).length, 8); f.feed.stop();
});

test('one invalid pair cannot overwrite a shared healthy leg or clear its own warning on a later success', async () => {
  const valid = pair(0), invalid = { ...valid, shortKey: 'z:C0' };
  let bad = true;
  const f = fixture(async request => {
    if (bad && request.pairs.some(p => p.shortKey === invalid.shortKey)) throw Object.assign(Error('catalog'), { status: 400 });
    return response(request);
  });
  const allPairs = [valid, invalid, ...Array.from({ length: 29 }, (_, i) => pair(i + 1))];
  f.feed.setSelection(allPairs, all, true); f.feed.setActive(true); await settle();
  const result = f.reports.at(-1);
  assert.ok(f.requests.length <= 12);
  assert.equal(result.metrics[valid.longKey].status, 'ready');
  assert.equal(result.metrics[invalid.shortKey].status, 'error');
  assert.equal(result.history[scannerDataPairKey(invalid)][24].status, 'error');
  assert.equal(result.history[scannerDataPairKey(pair(29))][24].status, 'ready');
  assert.match(f.errors.at(-1), /1 对读取失败.*校验失败/);
  f.feed.setSelection([valid], all, true); assert.equal(f.errors.at(-1), '');
  f.feed.setSelection(allPairs, all, true); assert.match(f.errors.at(-1), /校验失败/);
  bad = false; await f.time.advance(59_999); assert.match(f.errors.at(-1), /校验失败/);
  await f.time.advance(1); assert.equal(f.errors.at(-1), '');
  assert.equal(f.reports.at(-1).metrics[invalid.shortKey].status, 'ready'); f.feed.stop();
});

test('a rejected common venue cannot strand the other two venues in a metrics-only triangle', async () => {
  const ab = pair(0), ac = { ...ab, shortKey: 'c:C0' }, bc = { ...ac, longKey: 'b:C0' };
  const pairs = [ab, ac, bc], requirements = { metrics: true, historyHours: [] };
  let invalid = true;
  const f = fixture(async request => {
    if (invalid && request.pairs.some(p => p.longKey === 'a:C0')) throw Object.assign(Error('directory'), { status: 400 });
    return response(request);
  });
  const register = () => f.feed.setSelection(metricRegistrationPairs(pairs, new Set(f.reports.at(-1)?.rejectedMetrics)), requirements, true);
  register(); f.feed.setActive(true); await settle();
  assert.deepEqual(f.reports.at(-1).rejectedMetrics, [ab, ac].map(scannerDataPairKey));
  register(); await settle();
  assert.equal(f.requests.length, 4);
  const { metrics } = f.reports.at(-1);
  assert.equal(metrics['a:C0'].status, 'error');
  for (const leg of ['b:C0', 'c:C0']) assert.equal(metrics[leg].status, 'ready');
  register(); await settle(); assert.equal(f.requests.length, 4);
  invalid = false;
  await f.time.advance(60_000);
  assert.equal(f.reports.at(-1).rejectedMetrics, undefined);
  register(); assert.equal(f.reports.at(-1).progress.total, 2);
  assert.equal(f.errors.at(-1), ''); f.feed.stop();
});

test('four venues with two invalid directories find the healthy alternative without retry oscillation', async () => {
  const keys = ['a:X', 'b:X', 'c:X', 'd:X'];
  const pairs = keys.flatMap((longKey, i) => keys.slice(i + 1).map(shortKey => ({ base: 'X', longKey, shortKey })));
  const rejected = new Set(['a:X', 'c:X']);
  const f = fixture(async request => {
    if (request.pairs.some(p => rejected.has(p.longKey) || rejected.has(p.shortKey))) throw Object.assign(Error('directory'), { status: 400 });
    return response(request);
  });
  const select = () => {
    const next = metricRegistrationPairs(pairs, new Set(f.reports.at(-1)?.rejectedMetrics));
    f.feed.setSelection(next, { metrics: true, historyHours: [] }, true);
    return next.map(scannerDataPairKey);
  };
  select(); f.feed.setActive(true); await settle();
  select(); await settle();
  const stable = select(); await settle();
  assert.equal(stable.length, 6);
  const { metrics } = f.reports.at(-1);
  assert.deepEqual(keys.map(k => metrics[k].status), ['error', 'ready', 'error', 'ready']);
  const count = f.requests.length;
  assert.deepEqual(select(), stable); await settle();
  assert.equal(f.requests.length, count);
  await f.time.advance(59_999);
  assert.equal(f.requests.length, count + 1, 'only the healthy pair refreshed at 30 seconds');
  rejected.clear(); await f.time.advance(1);
  assert.equal(select().length, 2);
  assert.equal(f.errors.at(-1), ''); f.feed.stop();
});

for (const mode of ['429', 'timeout', 'omitted']) test('split peer failure cannot hide a successful shared metric: ' + mode, async () => {
  const ab = pair(0), ac = { ...ab, shortKey: 'c:C0' };
  const f = fixture(async request => {
    if (request.pairs.length > 1) throw Object.assign(Error('directory'), { status: 400 });
    const result = response(request);
    if (request.pairs[0].shortKey === ac.shortKey) {
      if (mode === '429') throw Object.assign(Error('busy'), { status: 429 });
      if (mode === 'timeout') return new Promise(() => {});
      delete result.metrics[ab.longKey];
    }
    return result;
  });
  f.feed.setSelection([ab, ac], all, true); f.feed.setActive(true); await settle();
  if (mode === 'timeout') await f.time.advance(12_000);
  for (const key of [ab.longKey, ab.shortKey]) assert.equal(f.reports.at(-1).metrics[key].status, 'ready');
  assert.match(f.errors.at(-1), /1 对读取失败/); f.feed.stop();
});

test('failure notices follow requested fields, clear on reset and do not fan out outages', async () => {
  const f = fixture(async request => {
    if (request.historyHours.length) throw Object.assign(Error('busy'), { status: 429 });
    return response(request);
  });
  const pairs = [pair(0), pair(1)], metrics = { metrics: true, historyHours: [] };
  f.feed.setSelection(pairs, metrics); f.feed.setActive(true); await settle();
  f.feed.setSelection(pairs, all); await settle();
  assert.equal(f.requests.length, 2); assert.match(f.errors.at(-1), /2 对读取失败/);
  f.feed.setSelection(pairs, metrics); assert.equal(f.errors.at(-1), '');
  f.feed.setSelection(pairs, all); assert.match(f.errors.at(-1), /2 对读取失败/);
  f.feed.setSelection([], metrics); assert.equal(f.errors.at(-1), ''); f.feed.stop();
});

test('split timeout keeps its completed sibling and a stop aborts the entire remaining tree', async () => {
  for (const stop of [false, true]) {
    const f = fixture(async request => {
      if (request.pairs.length > 1) throw Object.assign(Error('catalog'), { status: 400 });
      if (request.pairs[0].base === 'C1') return new Promise(() => {});
      return response(request);
    });
    f.feed.setSelection([pair(0), pair(1), pair(2)], all, true); f.feed.setActive(true); await settle();
    if (stop) f.feed.stop();
    await f.time.advance(12_000);
    assert.equal(f.requests.length, 4);
    assert.ok(f.requests.at(-1).signal.aborted);
    if (!stop) {
      assert.equal(f.reports.at(-1).metrics['a:C0'].status, 'ready');
      assert.equal(f.reports.at(-1).metrics['a:C1'].status, 'error');
      assert.match(f.errors.at(-1), /2 对读取失败/);
      f.feed.stop();
    }
    assert.equal(f.time.timers.size, 0);
  }
});

test('denial during splitting withdraws earlier replies and stops remaining reads', async () => {
  const f = fixture(async request => {
    if (request.pairs.length > 1) throw Object.assign(Error('split'), { status: 400 });
    if (request.pairs[0].base === 'C1') throw Object.assign(Error('off'), { status: 423 });
    return response(request);
  });
  f.feed.setSelection([pair(0), pair(1), pair(2)], all, true); f.feed.setActive(true); await settle();
  assert.equal(f.requests.length, 4);
  assert.ok(f.reports.every(r => !Object.keys(r.metrics).length)); assert.match(f.errors.at(-1), /不可用/); f.feed.stop();
});

test('scanner report validation rejects malformed windows and supports actual zero metric values', () => {
  const report = response({ pairs: [pair(0)], ...all });
  assert.equal(isPerpetualScannerDataReport(report), true);
  report.history[scannerDataPairKey(pair(0))][24].netPercent = NaN;
  assert.equal(isPerpetualScannerDataReport(report), false);
});

test('all candidates beyond thirty pairs and five hundred contracts remain available, including the only last-row match', async () => {
  const pairs = Array.from({ length: 320 }, (_, index) => pair(index));
  const f = fixture(async request => {
    const report = response(request);
    for (const pair of request.pairs) report.history[scannerDataPairKey(pair)][720].netPercent = pair.base === 'C319' ? 99 : 1;
    return report;
  });
  f.feed.setSelection(pairs, { metrics: true, historyHours: [720] }); f.feed.setActive(true); await settle();
  const result = f.reports.at(-1);
  assert.equal(f.requests.length, 11); assert.ok(f.requests.every(item => item.request.pairs.length <= 30));
  assert.equal(Object.keys(result.metrics).length, 640); assert.equal(Object.keys(result.history).length, 320);
  assert.equal(result.progress.completed, 320); assert.equal(result.progress.pending, 0);
  assert.deepEqual(pairs.filter(pair => scannerDataHistoryForPair(result, pair, 720)?.netPercent > 90), [pairs[319]]);
  f.feed.stop(); assert.equal(f.time.timers.size, 0);
});

test('completed positions refill immediately while a pending item keeps its place and remaining requirements', async () => {
  let ready = false;
  const f = fixture(async request => {
    const report = response(request);
    if (!ready && request.pairs.some(pair => pair.base === 'C0')) report.history[scannerDataPairKey(pair(0))][720] = total(720, 'pending', 20);
    return report;
  });
  const pairs = Array.from({ length: 31 }, (_, index) => pair(index));
  f.feed.setSelection(pairs, { metrics: true, historyHours: [720] }); f.feed.setActive(true); await settle();
  assert.equal(f.requests.length, 2);
  assert.equal(f.requests[1].request.pairs.length, 2); assert.equal(f.requests[1].request.metrics, true);
  assert.equal(f.reports.at(-1).progress.completed, 30);
  await f.time.advance(6000);
  assert.equal(f.requests.length, 4); assert.equal(f.requests[2].request.pairs.length, 1); assert.equal(f.requests[2].request.metrics, false);
  assert.deepEqual(f.requests[2].request.historyHours, [720]);
  assert.equal(new Set(f.requests.flatMap(({ request }) => request.pairs.map(pair => pair.base))).size, 31);
  ready = true; await f.time.advance(3000);
  assert.equal(f.reports.at(-1).progress.completed, 31); assert.equal(f.requests.length, 5);
  f.feed.stop();
});

test('one slow 30-day history cannot hide a later candidate matching at least 0.5 percent', async () => {
  let active = 0, maxActive = 0;
  const pairs = Array.from({ length: 91 }, (_, index) => pair(index));
  const f = fixture(async request => {
    maxActive = Math.max(maxActive, ++active); await Promise.resolve();
    const report = response(request);
    for (const candidate of request.pairs) report.history[scannerDataPairKey(candidate)][720] = candidate.base === 'C0'
      ? total(720, 'pending', 20) : { ...total(720), netPercent: candidate.base === 'C90' ? 0.75 : 0.1 };
    active--; return report;
  });
  f.feed.setSelection(pairs, { metrics: false, historyHours: [720] }); f.feed.setActive(true); await settle();
  const report = f.reports.at(-1);
  assert.deepEqual(pairs.filter(candidate => {
    const value = scannerDataHistoryForPair(report, candidate, 720);
    return value?.status === 'ready' && value.netPercent >= 0.5;
  }), [pair(90)]);
  assert.equal(report.progress.completed, 90); assert.equal(report.progress.pending, 1);
  assert.equal(maxActive, 1); assert.ok(f.requests.every(({ request }) => request.pairs.length <= 30));
  assert.ok(f.requests.every(({ request }) => request.pairs.some(candidate => candidate.base === 'C0')));
  f.feed.stop();
});

test('membership changes and refilled metrics do not restart an existing history no-progress deadline', async () => {
  const f = fixture(async request => {
    const report = response(request);
    if (request.pairs.some(candidate => candidate.base === 'C0')) report.history[scannerDataPairKey(pair(0))][720] = total(720, 'pending', 20);
    return report;
  }, { noProgressMs: 90_000 });
  const requirements = { metrics: true, historyHours: [720] };
  f.feed.setSelection([pair(0), pair(1)], requirements); f.feed.setActive(true); await settle();
  for (let index = 2; index <= 3; index++) {
    await f.time.advance(30_000);
    f.feed.setSelection([pair(index), pair(0)], requirements); await settle();
    assert.equal(f.requests.at(-1).request.metrics, true);
    assert.equal(f.reports.at(-1).progress.deferred, 0);
  }
  await f.time.advance(30_000);
  assert.equal(f.reports.at(-1).progress.deferred, 1);
  assert.equal(f.reports.at(-1).history[scannerDataPairKey(pair(0))][720].status, 'pending');
  f.feed.stop();
});

test('pending history polls do not renew completed metrics and thirty-second observations survive a history no-progress delay', async () => {
  const time = runtime(), seen = [];
  const f = fixture(async request => {
    seen.push({ at: time.now(), request });
    const report = response(request);
    for (const leg of Object.values(report.metrics)) { leg.fetchedAt = time.now(); leg.volume24h.observedAt = time.now(); leg.openInterest.observedAt = time.now(); }
    if (request.historyHours.includes(720)) report.history[scannerDataPairKey(pair(0))][720] = total(720, 'pending', 20);
    return report;
  }, { time, noProgressMs: 90_000 });
  f.feed.setSelection([pair(0)], { metrics: true, historyHours: [720] }); f.feed.setActive(true); await settle();
  await time.advance(90_000);
  assert.deepEqual(seen.filter(row => row.request.metrics).map(row => row.at - NOW), [0, 30_000, 60_000, 90_000]);
  assert.equal(f.reports.at(-1).progress.deferred, 1);
  await time.advance(30_000);
  assert.equal(f.reports.at(-1).metrics[pair(0).longKey].volume24h.observedAt, NOW + 120_000);
  assert.equal(seen.at(-1).request.metrics, true); assert.deepEqual(seen.at(-1).request.historyHours, []);
  assert.equal(f.reports.at(-1).progress.deferred, 1); f.feed.stop();
});

test('completed funding windows retain a five-minute cadence while another window is backfilling and metrics refresh every thirty seconds', async () => {
  const f = fixture(async request => {
    const report = response(request);
    if (request.historyHours.includes(720)) report.history[scannerDataPairKey(pair(0))][720] = total(720, 'pending', 20);
    return report;
  });
  f.feed.setSelection([pair(0)], { metrics: true, historyHours: [24, 720] }); f.feed.setActive(true); await settle();
  await f.time.advance(299_999);
  assert.equal(f.requests.filter(({ request }) => request.historyHours.includes(24)).length, 1);
  assert.equal(f.requests.filter(({ request }) => request.metrics).length, 10);
  await f.time.advance(1);
  assert.equal(f.requests.filter(({ request }) => request.historyHours.includes(24)).length, 2);
  assert.equal(f.requests.filter(({ request }) => request.metrics).length, 11); f.feed.stop();
});

test('upstream error or busy pending entries yield to later batches instead of blocking the queue', async () => {
  const f = fixture(async request => {
    const report = response(request);
    if (request.pairs.some(pair => pair.base === 'C0')) {
      for (const leg of Object.values(report.metrics)) { leg.status = 'pending'; leg.error = '指标缓存队列繁忙'; }
      for (const windows of Object.values(report.history)) windows[720] = { ...total(720, 'error'), reason: '历史读取失败' };
    }
    return report;
  });
  f.feed.setSelection(Array.from({ length: 31 }, (_, index) => pair(index)), { metrics: true, historyHours: [720] }); f.feed.setActive(true); await settle();
  assert.equal(f.requests.length, 2); assert.equal(f.reports.at(-1).progress.completed, 31);
  f.feed.stop();
});

test('a full stalled batch admits the next match immediately and defers only the stalled pairs after the budget', async () => {
  const f = fixture(async request => response(request, request.pairs.some(pair => pair.base === 'C0') ? 'pending' : 'ready'));
  f.feed.setSelection(Array.from({ length: 31 }, (_, index) => pair(index)), { metrics: false, historyHours: [720] }); f.feed.setActive(true); await settle();
  assert.equal(f.requests.length, 2);
  assert.equal(f.reports.at(-1).progress.completed, 1);
  await f.time.advance(19 * 60_000); assert.equal(f.reports.at(-1).progress.deferred, 0);
  await f.time.advance(60_000);
  const report = f.reports.at(-1);
  assert.equal(report.progress.completed, 1); assert.equal(report.progress.pending, 30); assert.equal(report.progress.deferred, 30);
  assert.equal(report.history[scannerDataPairKey(pair(0))][720].status, 'pending'); assert.match(f.errors.at(-1), /缺失/);
  f.feed.stop();
});

test('steady backfill progress has no arbitrary total deadline', async () => {
  const time = runtime();
  const f = fixture(async request => response(request, 'pending', Math.floor((time.now() - NOW) / 600_000)), { time });
  f.feed.setSelection(Array.from({ length: 31 }, (_, index) => pair(index)), { metrics: false, historyHours: [720] }); f.feed.setActive(true); await settle();
  await time.advance(31 * 60_000);
  assert.equal(new Set(f.requests.flatMap(({ request }) => request.pairs.map(pair => pair.base))).size, 31);
  assert.equal(f.reports.at(-1).progress.deferred, 0); f.feed.stop();
});

test('a newer tail cutoff without additional history cannot indefinitely block the remaining candidates', async () => {
  const time = runtime();
  const f = fixture(async request => {
    const report = response(request);
    for (const candidate of request.pairs) if (candidate.base !== 'C9') report.history[scannerDataPairKey(candidate)][720] = {
      ...total(720, 'pending', 96), asOf: NOW + Math.floor((time.now() - NOW) / 300_000) * 300_000,
    };
    return report;
  }, { time });
  // Canonical ordering puts C9 after the first thirty candidates.
  f.feed.setSelection(Array.from({ length: 31 }, (_, index) => pair(index)), { metrics: false, historyHours: [720] });
  f.feed.setActive(true); await settle();
  await time.advance(19 * 60_000);
  assert.equal(new Set(f.requests.flatMap(({ request }) => request.pairs.map(candidate => candidate.base))).size, 31);
  await time.advance(46 * 60_000);
  assert.equal(new Set(f.requests.flatMap(({ request }) => request.pairs.map(candidate => candidate.base))).size, 31);
  assert.equal(f.reports.at(-1).progress.completed, 1);
  assert.equal(f.reports.at(-1).history[scannerDataPairKey(pair(0))][720].status, 'pending');
  assert.ok(f.reports.some(report => report.progress.deferred > 0)); f.feed.stop();
});

test('sorting, reversing direction and fresh hide/show or remount do not restart completed work', async () => {
  const cache = createPerpetualScannerDataCache(), time = runtime(), pairs = [pair(2), pair(1)];
  const f = fixture(undefined, { cache, time }); f.feed.setSelection(pairs, all); f.feed.setActive(true); await settle();
  f.feed.setSelection(pairs.toReversed().map(pair => ({ ...pair, longKey: pair.shortKey, shortKey: pair.longKey })), all); await settle();
  f.feed.setActive(false); await time.advance(10000); f.feed.setActive(true); await settle(); assert.equal(f.requests.length, 1);
  f.feed.stop();
  const next = fixture(undefined, { cache, time }); next.feed.setSelection(pairs, all); next.feed.setActive(true); await settle();
  assert.equal(next.requests.length, 0); assert.equal(next.reports.at(-1).progress.completed, 2);
  await time.advance(19999); assert.equal(next.requests.length, 0);
  await time.advance(1); assert.equal(next.requests.length, 1); assert.equal(next.requests[0].request.metrics, true); assert.deepEqual(next.requests[0].request.historyHours, []);
  await time.advance(270000); assert.equal(next.requests.length, 10);
  assert.ok(next.requests.slice(0, 9).every(({ request }) => request.historyHours.length === 0));
  assert.deepEqual(next.requests.at(-1).request.historyHours, all.historyHours); next.feed.stop();
});

test('adding a window reads only the new requirement, removing a pending window releases the batch, and identity changes invalidate amounts', async () => {
  const f = fixture(async request => {
    const report = response(request);
    if (request.historyHours.includes(720)) report.history[scannerDataPairKey(pair(0))][720] = total(720, 'pending');
    return report;
  });
  f.feed.setSelection([pair(0)], { metrics: true, historyHours: [24] }); f.feed.setActive(true); await settle();
  f.feed.setSelection([pair(0)], { metrics: true, historyHours: [24, 720] }); await settle();
  assert.equal(f.requests[1].request.metrics, false); assert.deepEqual(f.requests[1].request.historyHours, [720]);
  f.feed.setSelection([pair(0)], { metrics: true, historyHours: [24] }); await f.time.advance(5000); assert.equal(f.requests.length, 2);
  f.feed.setSelection([{ ...pair(0), identity: 'relisted' }], { metrics: true, historyHours: [24] }); await settle(); assert.equal(f.requests.length, 3);
  f.feed.stop();
});

test('a partial settlement window cannot inherit a prior ready total', async () => {
  const f = fixture(async request => response(request, f.requests.length === 2 ? 'partial' : 'ready'));
  f.feed.setSelection([pair(0)], { metrics: false, historyHours: [24] }); f.feed.setActive(true); await settle();
  const read = () => scannerDataHistoryForPair(f.reports.at(-1), pair(0), 24);
  assert.equal(read().netPercent, 1);
  await f.time.advance(300000);
  assert.equal(read().status, 'partial');
  assert.equal(read().netPercent, null);
  await f.time.advance(300000);
  assert.equal(read().netPercent, 1);
  f.feed.stop();
});

test('first confirmed listing preserves valid legacy totals and invalidates those reaching before listing', async () => {
  const requirements = { metrics: false, historyHours: [24] };
  const f = fixture(async request => response(request, f.requests.length === 1 ? 'ready' : 'pending'));
  f.feed.setSelection([pair(0), pair(1)], requirements); f.feed.setActive(true); await settle();
  const recent = { ...pair(0), longListedAt: NOW - HOUR }, earlier = { ...pair(1), shortListedAt: NOW - 24 * HOUR };
  assert.equal(scannerDataHistoryForPair(f.reports.at(-1), recent, 24), undefined);
  f.feed.setSelection([recent, earlier], requirements); await settle();
  assert.deepEqual(f.requests[1].request.pairs.map(row => row.base), [recent.base]);
  assert.equal(scannerDataHistoryForPair(f.reports.at(-1), recent, 24).netPercent, null);
  assert.equal(scannerDataHistoryForPair(f.reports.at(-1), earlier, 24).netPercent, 1);
  f.feed.stop();
});

test('same-symbol relisting invalidates directional scanner values and ignores an in-flight older batch', async () => {
  const first = NOW - 2000 * HOUR, next = NOW - 1000 * HOUR;
  const row = at => ({ base: 'C0', long: { exchange: 'b', symbol: 'C0', quoteCurrency: 'USDT', listedAt: at },
    short: { exchange: 'a', symbol: 'C0', quoteCurrency: 'USDT' } });
  const select = createScannerDataPairSelector(), selected = select([row(first)]);
  assert.equal(select([row(undefined)]), selected);
  let release;
  const f = fixture(async request => {
    if (f.requests.length === 2) return new Promise(resolve => { release = () => resolve(response(request)); });
    return response(request, f.requests.length > 2 ? 'pending' : 'ready');
  });
  const requirements = { metrics: false, historyHours: [24] }, key = scannerDataPairKey(selected[0]);
  f.feed.setSelection(selected, requirements); f.feed.setActive(true); await settle();
  const original = f.reports.at(-1);
  const reverse = { base: 'C0', longKey: 'b:C0', shortKey: 'a:C0', longListedAt: first };
  assert.equal(scannerDataHistoryForPair(original, reverse, 24).longListedAt, first);
  assert.equal(scannerDataHistoryForPair(original, { ...reverse, longListedAt: next }, 24), undefined);
  assert.equal(scannerHistoryValue(row(first), 24, { history: original.history, now: NOW }), -1);
  assert.equal(scannerHistoryValue(row(next), 24, { history: original.history, now: NOW }), 'pending');
  await f.time.advance(300000);
  f.feed.setSelection(select([row(next)]), requirements);
  assert.equal(f.reports.at(-1).history[key], undefined);
  release(); await settle();
  const value = f.reports.at(-1).history[key][24];
  assert.equal(value.status, 'pending');
  assert.equal(value.shortListedAt, next);
  assert.equal(value.netPercent, null);
  f.feed.stop();
});

test('when the history service detects a relisting first it also drops cached windows outside the current batch', async () => {
  const key = scannerDataPairKey(pair(0));
  const f = fixture(async request => {
    const firstRead = f.requests.length === 1;
    const result = response(request, firstRead ? 'ready' : 'pending');
    for (const value of Object.values(result.history[key])) value.longListedAt = NOW - (firstRead ? 1000 : 900) * HOUR;
    return result;
  });
  f.feed.setSelection([pair(0)], { metrics: false, historyHours: [24, 168] }); f.feed.setActive(true); await settle();
  f.feed.setSelection([pair(0)], { metrics: false, historyHours: [24] }); await f.time.advance(300000);
  assert.equal(f.reports.at(-1).history[key][24].netPercent, null);
  assert.equal(f.reports.at(-1).history[key][168], undefined);
  f.feed.stop();
});

for (const inactive of [false, true]) test(`a relisted leg drops every shared scanner window, including a missing listing on re-entry (inactive=${inactive})`, async () => {
  const old = NOW - 2000 * HOUR, next = NOW - 1000 * HOUR;
  const ab = { ...pair(0), longListedAt: old };
  const ca = { base: ab.base, longKey: '0:C0', shortKey: ab.longKey };
  const abKey = scannerDataPairKey(ab), caKey = scannerDataPairKey(ca);
  const stable = pair(1), stableKey = scannerDataPairKey(stable);
  const cache = createPerpetualScannerDataCache(), time = runtime(), calls = [];
  const load = async request => {
    calls.push(request);
    if (calls.length > 2) return new Promise(() => {});
    const report = response(request);
    if (calls.length === 2) {
      assert.deepEqual(request.historyHours, [168]); assert.equal(request.pairs.length, 1);
      report.history[abKey][168].longListedAt = next;
    }
    return report;
  };
  const overview = fixture(load, { cache, time }), detail = fixture(load, { cache, time });
  const hours = { metrics: false, historyHours: [24] };
  overview.feed.setSelection([ab, ca, stable], hours); overview.feed.setActive(true); await settle();
  assert.equal(overview.reports.at(-1).history[caKey][24].shortListedAt, old);
  overview.feed.setSelection(inactive ? [stable] : [ca, stable], hours);
  detail.feed.setSelection([ab], { metrics: false, historyHours: [168] }); detail.feed.setActive(true); await settle();
  overview.feed.setSelection([ca, stable], hours); await settle();
  const current = overview.reports.at(-1);
  assert.equal(current.history[abKey][168].longListedAt, next);
  assert.equal(current.history[abKey][24], undefined);
  assert.equal(current.history[caKey], undefined, 'the shared leg is canonical short on the other pair');
  assert.equal(current.history[stableKey][24].status, 'ready');
  assert.equal(current.progress.pending, 1);
  assert.ok(calls.slice(2).some(request => request.pairs.some(row => row.shortListedAt === next)));
  detail.feed.stop(); overview.feed.stop();
});

test('first quote confirmation retires an unbound scanner read before it can reassert an older listing', async () => {
  const old = NOW - 2000 * HOUR, next = NOW - 1000 * HOUR;
  const ab = pair(0), ac = { ...ab, shortKey: 'c:C0' }, requirements = { metrics: false, historyHours: [24] };
  const key = scannerDataPairKey(ab);
  let release;
  const f = fixture(async request => {
    if (f.requests.length > 1) return response(request, 'pending');
    const report = response(request);
    report.history[key][24].longListedAt = old;
    return new Promise(resolve => { release = () => resolve(report); });
  });
  f.feed.setSelection([ab], requirements); f.feed.setActive(true);
  f.feed.setSelection([ab, { ...ac, longListedAt: next }], requirements);
  release(); await settle();
  assert.equal(f.requests.length, 2);
  assert.ok(f.reports.every(report => report.history[key]?.[24]?.netPercent == null));
  assert.equal(f.reports.at(-1).history[key][24].longListedAt, next);
  assert.equal(f.reports.at(-1).progress.completed, 0);
  f.feed.stop();
});

test('multiple hooks share a single in-flight request and only the last subscriber aborts it', async () => {
  const cache = createPerpetualScannerDataCache(), time = runtime(); let release;
  const first = fixture(request => new Promise(resolve => { release = () => resolve(response(request)); }), { cache, time });
  const second = fixture(undefined, { cache, time });
  for (const f of [first, second]) { f.feed.setSelection([pair(0)], all); f.feed.setActive(true); }
  await settle(); assert.equal(first.requests.length, 1); assert.equal(second.requests.length, 0);
  first.feed.stop(); assert.equal(first.requests[0].signal.aborted, false); release(); await settle();
  assert.equal(second.reports.at(-1).progress.completed, 1);
  await time.advance(30000); assert.equal(second.requests.length, 1); second.feed.stop();
  const stalled = fixture(() => new Promise(() => {}), { cache: createPerpetualScannerDataCache() });
  stalled.feed.setSelection([pair(1)], all); stalled.feed.setActive(true); await settle(); stalled.feed.stop();
  assert.equal(stalled.requests[0].signal.aborted, true); assert.equal(stalled.time.timers.size, 0);
});

test('failed reads preserve prior values, let unvisited candidates proceed and retry later', async () => {
  const f = fixture(async request => { if (request.pairs.some(pair => pair.base === 'C0')) throw Error('HTTP unavailable'); return response(request); });
  f.feed.setSelection(Array.from({ length: 31 }, (_, index) => pair(index)), all); f.feed.setActive(true); await settle();
  assert.equal(f.requests.length, 2); assert.equal(f.reports.at(-1).progress.completed, 31);
  await f.time.advance(59999); assert.equal(f.requests.filter(({ request }) => request.pairs.some(pair => pair.base === 'C0')).length, 1);
  await f.time.advance(1); assert.equal(f.requests.filter(({ request }) => request.pairs.some(pair => pair.base === 'C0')).length, 2); f.feed.stop();
});

test('missing response legs and windows become terminal errors with visible reasons', async () => {
  const f = fixture(async request => { const report = response(request); delete report.metrics[pair(0).longKey]; delete report.history[scannerDataPairKey(pair(0))][24]; return report; });
  f.feed.setSelection([pair(0)], { metrics: true, historyHours: [24] }); f.feed.setActive(true); await settle();
  const report = f.reports.at(-1), leg = report.metrics[pair(0).longKey], window = report.history[scannerDataPairKey(pair(0))][24];
  assert.match(f.errors.at(-1), /合约指标未返回.*历史窗口未返回/);
  assert.equal(leg.status, 'error'); assert.equal(leg.volume24h.value, null); assert.match(leg.error, /未返回/);
  assert.equal(window.status, 'error'); assert.equal(window.netPercent, null); assert.equal(report.progress.completed, 1); f.feed.stop();
});

test('failed refresh keeps numeric evidence and original timestamps but marks it ineligible as an error', async () => {
  let fail = false;
  const f = fixture(async request => { if (fail) throw Error('network'); return response(request); });
  f.feed.setSelection([pair(0)], { metrics: true, historyHours: [24] }); f.feed.setActive(true); await settle();
  fail = true; await f.time.advance(300000);
  const report = f.reports.at(-1), leg = report.metrics[pair(0).longKey], window = report.history[scannerDataPairKey(pair(0))][24];
  assert.equal(leg.openInterest.value, 100); assert.equal(leg.openInterest.observedAt, NOW); assert.equal(leg.status, 'error'); assert.match(leg.openInterest.error, /失败/);
  assert.equal(window.netPercent, 1); assert.equal(window.asOf, NOW); assert.equal(window.status, 'error'); f.feed.stop();
});

test('refilling with real bounded collectors preserves unfinished legs and persists completed contracts', async t => {
  const time = runtime(), pairs = Array.from({ length: 61 }, (_, index) => pair(index));
  const markets = pairs.flatMap(pair => [pair.longKey, pair.shortKey].map(key => {
    const [exchange, symbol] = key.split(':'); return { exchange, symbol, base: pair.base, quoteCurrency: 'USDT', comparable: true };
  }));
  const catalog = new Map(markets.map(market => [`${market.exchange}:${market.symbol}`, market]));
  const historyDisk = new Map(), metricsDisk = new Map();
  const store = {
    loadFundingHistory: key => key === undefined ? [] : historyDisk.has(key) ? [structuredClone(historyDisk.get(key))] : [],
    saveFundingHistory: entry => historyDisk.set(entry.key, structuredClone(entry)),
    loadContractMetrics: key => key === undefined ? [] : metricsDisk.has(key) ? [structuredClone(metricsDisk.get(key))] : [],
    saveContractMetrics: entry => metricsDisk.set(entry.key, structuredClone(entry)),
  };
  const getSnapshot = () => ({ quotes: markets }), getMarket = (exchange, symbol) => catalog.get(`${exchange}:${symbol}`);
  const fundingHistory = createPerpetualFundingHistoryService({ clock: time.now, getSnapshot, getMarket, store, cacheLimit: 60, hostSpacingMs: 0,
    reader: async (_market, range) => { const rows = []; for (let at = Math.ceil(range.from / HOUR) * HOUR; at <= range.to; at += HOUR) rows.push({ time: at, rate: 0.0001 }); return rows; } });
  const marketMetrics = createPerpetualMarketMetricsService({ clock: time.now, getSnapshot, getMarket, store, cacheLimit: 60, hostSpacingMs: 0, intervalMs: 1000000,
    reader: async () => ({ volume24h: amount(5, time.now()), openInterest: amount(10, time.now()) }) });
  const service = createPerpetualScannerDataService({ clock: time.now, getSnapshot, getMarket, fundingHistory, marketMetrics });
  fundingHistory.start(); marketMetrics.start(); t.after(async () => { await fundingHistory.stop(); await marketMetrics.stop(); });
  const visited = new Set();
  const f = fixture(async request => {
    const newlySeen = request.pairs.filter(pair => !visited.has(scannerDataPairKey(pair)));
    if (newlySeen.length && visited.size) {
      const previous = f.reports.at(-1), protectedPairs = new Set(request.pairs.map(scannerDataPairKey));
      for (const key of visited) if (previous.history[key]?.[720]?.status === 'pending') {
        assert.ok(protectedPairs.has(key), 'new registration must retain unfinished backfill in the protected request');
      }
    }
    assert.ok(request.pairs.length <= 30);
    for (const pair of request.pairs) visited.add(scannerDataPairKey(pair));
    return service.read(request);
  }, { time, maxPendingPairs: 30 });
  t.after(() => f.feed.stop()); f.feed.setSelection(pairs, { metrics: true, historyHours: [720] }); f.feed.setActive(true); await settle();
  for (let second = 0; second < 1400 && f.reports.at(-1).progress.completed < pairs.length; second++) {
    await Promise.all([fundingHistory.collect(), marketMetrics.collect()]); await time.advance(1000);
  }
  const report = f.reports.at(-1);
  assert.equal(report.progress.completed, 61); assert.equal(report.progress.deferred, 0);
  assert.equal(Object.keys(report.metrics).length, 122); assert.equal(Object.keys(report.history).length, 61);
  assert.ok([...historyDisk.values()].length > 60); assert.ok(fundingHistory.metrics().cached <= 60); assert.ok(marketMetrics.metrics().cached <= 60);
  assert.ok(pairs.every(pair => report.history[scannerDataPairKey(pair)][720].netPercent === 0));
});

test('a dense metrics-only scan covers each distinct contract once, including an odd peer and two separate contracts on one venue', async () => {
  const keys = ['a:X1', 'a:X2', 'b:X', 'c:X', 'd:X', 'e:X', 'f:X'];
  const pairs = keys.flatMap((longKey, i) => keys.slice(i + 1).filter(k => k[0] !== longKey[0]).map(shortKey => ({ base: 'X', longKey, shortKey })));
  const registrations = metricRegistrationPairs(pairs);
  assert.equal(registrations.length, 4);
  assert.ok(registrations.every(p => pairs.includes(p)));
  const f = fixture();
  f.feed.setSelection(registrations, { metrics: true, historyHours: [] }, true);
  f.feed.setActive(true); await settle();
  assert.deepEqual(Object.keys(f.reports.at(-1).metrics).sort(), keys);
  f.feed.stop();
});

test('ranked cold scans bound registrations, retry fairly and refill after one blocked batch clears', async () => {
  const pairs = Array.from({ length: 301 }, (_, i) => pair(300 - i));
  let done = false;
  const f = fixture(async request => response(request, done ? 'ready' : 'pending'));
  f.feed.setSelection(pairs, { metrics: false, historyHours: [24] }, true);
  f.feed.setActive(true); await settle();
  assert.equal(f.requests.length, 6);
  assert.equal(f.requests[0].request.pairs[0].base, 'C300');
  await f.time.advance(3000);
  assert.equal(f.requests.length, 12);
  assert.deepEqual(f.requests.slice(0, 6).map(x => x.request), f.requests.slice(6).map(x => x.request));
  done = true; await f.time.advance(3000);
  assert.equal(f.reports.at(-1).progress.completed, 301);
  f.feed.stop(); assert.equal(f.time.timers.size, 0);
});

test('a continuously renewed peer never hides a stalled metric leg', async () => {
  const time = runtime();
  const f = fixture(async request => {
    const data = response(request, 'pending');
    const leg = data.metrics[pair(0).longKey];
    Object.assign(leg, { status: 'ready', volume24h: amount(1, time.now()), openInterest: amount(1, time.now()) });
    return data;
  }, { time, noProgressMs: 6000 });
  f.feed.setSelection([pair(0)], { metrics: true, historyHours: [] });
  f.feed.setActive(true); await settle(); await time.advance(6000);
  assert.equal(f.reports.at(-1).progress.deferred, 1);
  f.feed.stop();
});

test('18,124 directed candidates share 1,815 metric legs in 34 requests at a simulated 50ms round trip', async () => {
  const time = runtime(), pairs = [];
  for (let i = 0; pairs.length < 9062; i++) {
    const base = 'X' + i;
    for (let a = 0; a < 11; a++) for (let b = a + 1; b < 11 && pairs.length < 9062; b++) {
      pairs.push({ base, longKey: String.fromCharCode(97 + a) + ':' + base, shortKey: String.fromCharCode(97 + b) + ':' + base });
    }
  }
  const f = fixture(request => new Promise(resolve => time.schedule(() => resolve(response(request)), 50)), { time });
  f.feed.setSelection(metricRegistrationPairs(pairs), { metrics: true, historyHours: [] }, true);
  f.feed.setActive(true); await time.advance(1700);
  assert.equal(f.requests.length, 34);
  const { metrics, progress } = f.reports.at(-1);
  assert.equal(progress.pending, 0);
  assert.equal(Object.keys(metrics).length, 1815);
  assert.ok(pairs.every(p => metrics[p.longKey] && metrics[p.shortKey]));
  f.feed.stop();
});

test('a relisting discovered by history drops the old 24h window before a slow next batch can delay publication', async () => {
  const pairs = Array.from({ length: 181 }, (_, i) => pair(i));
  const key = scannerDataPairKey(pairs[0]);
  let switching = false;
  const f = fixture(async request => {
    if (switching && request.pairs[0].base !== 'C0') return new Promise(() => {});
    const report = response(request, switching ? 'pending' : 'ready');
    for (const window of Object.values(report.history[key] ?? {})) window.longListedAt = NOW - (switching ? 900 : 1000) * HOUR;
    return report;
  });
  f.feed.setSelection(pairs, { metrics: false, historyHours: [24] }, true);
  f.feed.setActive(true); await settle();
  assert.equal(f.reports.at(-1).history[key][24].status, 'ready');
  switching = true;
  f.feed.setSelection(pairs, { metrics: false, historyHours: [24, 168] }, true);
  await settle();
  assert.equal(f.reports.at(-1).history[key][24], undefined);
  assert.equal(f.reports.at(-1).history[key][168].status, 'pending');
  f.feed.stop();
  assert.equal(f.time.timers.size, 0);
});

test('ordinary additions publish within 200ms even if the next request hangs', async () => {
  const pairs = Array.from({ length: 181 }, (_, i) => pair(i));
  const time = runtime();
  const f = fixture(async request => {
    if (f.requests.length === 3) return new Promise(() => {});
    return response(request);
  }, { time });
  f.feed.setSelection(pairs, { metrics: false, historyHours: [24] }, true);
  f.feed.setActive(true); await settle();
  await time.advance(200);
  assert.equal(f.reports.at(-1).progress.completed, 60);
  f.feed.stop();
  assert.equal(time.timers.size, 0);
});

test('leaving and returning retains more than 500 complete pairs without renewing their deadlines', async () => {
  const time = runtime(), cache = createPerpetualScannerDataCache();
  const pairs = Array.from({ length: 800 }, (_, i) => pair(i));
  const mount = (selection = pairs) => {
    const f = fixture(undefined, { time, cache });
    f.feed.setSelection(selection, all, true); f.feed.setActive(true);
    return f;
  };
  const first = mount(); await settle();
  assert.equal(first.reports.at(-1).progress.completed, 800);
  first.feed.stop(); assert.equal(time.timers.size, 0);
  await time.advance(29_900);
  const back = mount();
  assert.equal(back.requests.length, 0);
  assert.equal(back.reports.at(-1).progress.completed, 800);
  await time.advance(100);
  assert.equal(back.requests.length, 27);
  assert.ok(back.requests.every(r => r.request.metrics && !r.request.historyHours.length));
  back.feed.stop();
  const changed = mount([{ ...pairs[0], identity: 'v2' }, ...pairs.slice(1)]);
  assert.equal(changed.requests.length, 1);
  assert.equal(changed.requests[0].request.pairs.length, 1);
  await settle(); changed.feed.stop();
  await time.advance(300_000);
  const later = mount();
  assert.equal(later.reports[0].progress.completed, 0);
  assert.equal(later.requests[0].request.historyHours.length, 3);
  later.feed.stop(); assert.equal(time.timers.size, 0);
});

test('clearing the scanner aborts old work and a denied reload cannot restore earlier matches', async () => {
  const time = runtime(), cache = createPerpetualScannerDataCache(), pairs = [pair(1)];
  let release;
  const f = fixture(() => new Promise(resolve => { release = resolve; }), { cache, time });
  f.feed.setSelection(pairs, all); f.feed.setActive(true);
  cache.clear();
  assert.ok(f.requests[0].signal.aborted);
  release(response({ ...all, pairs })); await settle();
  assert.equal(Object.keys(f.reports.at(-1).metrics).length, 0);
  f.feed.stop(); assert.equal(time.timers.size, 0);
  const b = fixture(async request => {
    if (time.now() > NOW) throw Object.assign(Error('disabled'), { status: 423 });
    return response(request);
  }, { cache, time });
  b.feed.setSelection(pairs, all); b.feed.setActive(true); await settle();
  assert.ok(b.reports.at(-1).metrics['a:C1']);
  await time.advance(30_000);
  assert.equal(Object.keys(b.reports.at(-1).metrics).length, 0);
  assert.equal(Object.keys(b.reports.at(-1).history).length, 0);
  b.feed.stop(); assert.equal(time.timers.size, 0);
});

test('directory fingerprint changes on re-entry invalidate gathered pairs even with unchanged symbols', () => {
  const select = createScannerDataPairSelector();
  const rows = identity => [{ base: 'C', long: { exchange: 'a', symbol: 'C', base: 'C', quoteCurrency: 'USD', historyIdentity: identity },
    short: { exchange: 'b', symbol: 'C', base: 'C', quoteCurrency: 'USD' } }];
  const first = select(rows('v1'));
  assert.equal(select(rows('v1')), first);
  assert.notEqual(select(rows('v2'))[0].identity, first[0].identity);
});

test('a Gate face value change alone withdraws the previous amount from the first re-entry report', async () => {
  const { withMarketMetadata, createPerpetualChangedPatch } = await import('../../../src/vendor/perpetual-stream.mjs');
  const q = { base: 'BTC', exchange: 'gate', symbol: 'BTC_USDT', quoteCurrency: 'USDT', multiplier: 1, receivedAt: NOW };
  const market = { ...q, id: 'gate:BTC_USDT', contractSize: 0.001 };
  const old = withMarketMetadata(q, market), next = withMarketMetadata(old, { ...market, contractSize: 0.01 });
  assert.equal(old.historyIdentity, next.historyIdentity);
  const pairs = long => createScannerDataPairSelector()([{ base: q.base, long, short: { ...q, exchange: 'bybit' } }]);
  const time = runtime(), cache = createPerpetualScannerDataCache();
  const start = quote => {
    const f = fixture(undefined, { time, cache });
    f.feed.setSelection(pairs(quote), { metrics: true, historyHours: [] }, true); f.feed.setActive(true);
    return f;
  };
  const first = start(old); await settle(); first.feed.stop();
  const back = start(next);
  assert.equal(back.reports[0].metrics['gate:BTC_USDT'], undefined);
  assert.equal(back.requests.length, 1);
  back.feed.stop();
  const patch = createPerpetualChangedPatch({}, new Map([[market.id, next]]), new Map([[market.id, old]]), [market.id]);
  assert.equal(patch.patches.length, 1);
  assert.ok(patch.patches[0][1].metricsIdentity);
});

test('stability report validation rejects malformed stability payloads and cache upgrades cached 720h slots immediately when stability=true', async () => {
  const p = pair(1), key = scannerDataPairKey(p);
  const validMetrics = { positiveDays: 26, positiveRatio: 26 / 30, worstDayPercent: -0.02, longestNegativeDays: 2, maxDrawdownPercent: 0.05, meanDayPercent: 0.07 };
  const revMetrics = { positiveDays: 4, positiveRatio: 4 / 30, worstDayPercent: -0.1, longestNegativeDays: 10, maxDrawdownPercent: 2.2, meanDayPercent: -0.07 };
  const makeReport = (stability) => ({
    schemaVersion: 1,
    generatedAt: NOW,
    metrics: {},
    history: { [key]: { 720: { ...total(720), stability } } },
  });

  // Valid stability passes.
  assert.equal(isPerpetualScannerDataReport(makeReport({
    days: 30, status: 'ready', reason: '', validDays: 30, totalDays: 30, forward: validMetrics, reverse: revMetrics,
  })), true);
  // Malformed stability payloads are rejected.
  for (const bad of [
    { days: 7, status: 'ready', reason: '', validDays: 7, totalDays: 7, forward: validMetrics, reverse: revMetrics }, // days mismatch
    { days: 30, status: 'ready', reason: '', validDays: 30, totalDays: 30, forward: null, reverse: null }, // ready with null metrics
    { days: 30, status: 'ready', reason: '', validDays: 30, totalDays: 30, forward: { ...validMetrics, positiveDays: 31 }, reverse: revMetrics },
    { days: 30, status: 'ready', reason: '', validDays: 30, totalDays: 30, forward: { ...validMetrics, positiveDays: 20 }, reverse: { ...revMetrics, positiveDays: 15 } }, // sum > validDays
    { days: 30, status: 'ready', reason: '', validDays: 30, totalDays: 30, forward: { ...validMetrics, maxDrawdownPercent: -0.01 }, reverse: revMetrics },
  ]) {
    assert.equal(isPerpetualScannerDataReport(makeReport(bad)), false);
  }

  // Upgrade cached 720h slot from stability=false to stability=true immediately without waiting 5 minutes.
  const time = runtime(), cache = createPerpetualScannerDataCache();
  const f = fixture(async req => {
    const base = response(req);
    if (req.stability) {
      for (const windows of Object.values(base.history)) {
        if (windows[720]) {
          windows[720].stability = { days: 30, status: 'ready', reason: '', validDays: 30, totalDays: 30, forward: validMetrics, reverse: revMetrics };
        }
      }
    }
    return base;
  }, { cache, time });
  f.feed.setSelection([p], { metrics: false, historyHours: [720] });
  f.feed.setActive(true);
  await settle();
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0].request.stability, undefined);
  assert.equal(f.reports.at(-1).history[key][720].stability, undefined);

  // 10s later (well inside 5 min refresh interval), enabling stability triggers immediate fetch.
  await time.advance(10_000);
  f.feed.setSelection([p], { metrics: false, historyHours: [720], stability: true });
  await settle();
  assert.equal(f.requests.length, 2);
  assert.equal(f.requests[1].request.stability, true);
  assert.equal(f.reports.at(-1).history[key][720].stability?.status, 'ready');

  // Relisting (listedAt change) withdraws old stability immediately.
  f.feed.setSelection([{ ...p, longListedAt: NOW - 3 * 86_400_000 }], { metrics: false, historyHours: [720], stability: true });
  assert.equal(f.reports.at(-1).history[key]?.[720]?.stability, undefined);
  f.feed.stop();
});

test('stabilityAttempted resets when a newer non-stability refresh drops stability, same-asOf error downgrades stability, and cold-start failure populates error stability', async () => {
  const p = pair(2), key = scannerDataPairKey(p);
  const validMetrics = { positiveDays: 27, positiveRatio: 27 / 30, worstDayPercent: -0.01, longestNegativeDays: 1, maxDrawdownPercent: 0.03, meanDayPercent: 0.08 };
  const revMetrics = { positiveDays: 3, positiveRatio: 3 / 30, worstDayPercent: -0.1, longestNegativeDays: 12, maxDrawdownPercent: 2.4, meanDayPercent: -0.08 };
  const time = runtime(), cache = createPerpetualScannerDataCache();
  let mode = 'ready';
  let asOf = NOW;
  const f = fixture(async req => {
    const base = response(req);
    const win = base.history[key]?.[720];
    if (win) {
      win.asOf = asOf;
      if (mode === 'error') {
        win.status = 'error';
        win.reason = '上游短暂故障';
      } else if (req.stability) {
        win.stability = { days: 30, status: 'ready', reason: '', validDays: 30, totalDays: 30, forward: validMetrics, reverse: revMetrics };
      }
    }
    return base;
  }, { cache, time });

  // 1. Initial stability=true fetch succeeds.
  f.feed.setSelection([p], { metrics: false, historyHours: [720], stability: true });
  f.feed.setActive(true);
  await settle();
  assert.equal(f.requests.length, 1);
  assert.equal(f.reports.at(-1).history[key][720].stability?.status, 'ready');

  // 2. Disable stability while keeping 720h history; 5m refresh arrives with same asOf but error status -> downgrades retained stability to error.
  f.feed.setSelection([p], { metrics: false, historyHours: [720] });
  mode = 'error';
  await time.advance(300_000);
  await settle();
  assert.equal(f.requests.length, 2);
  assert.equal(f.requests[1].request.stability, undefined);
  assert.equal(f.reports.at(-1).history[key][720].stability?.status, 'error');

  // 3. Another 5m refresh arrives with newer asOf and no stability -> drops previous.stability and clears stabilityAttempted.
  mode = 'ready';
  asOf = NOW + 600_000;
  await time.advance(300_000);
  await settle();
  assert.equal(f.requests.length, 3);
  assert.equal(f.reports.at(-1).history[key][720].stability, undefined);

  // 4. Re-enable stability 10s later (well within 5m refresh) -> upgrades immediately instead of stalling 5m!
  await time.advance(10_000);
  f.feed.setSelection([p], { metrics: false, historyHours: [720], stability: true });
  await settle();
  assert.equal(f.requests.length, 4);
  assert.equal(f.requests[3].request.stability, true);
  assert.equal(f.reports.at(-1).history[key][720].stability?.status, 'ready');
  f.feed.stop();

  // 5. Cold-start stability=true failure synthesizes stability.status='error' instead of leaving stability undefined.
  const coldTime = runtime(), coldCache = createPerpetualScannerDataCache();
  const failing = fixture(async () => { throw new Error('network down'); }, { cache: coldCache, time: coldTime });
  failing.feed.setSelection([p], { metrics: false, historyHours: [720], stability: true });
  failing.feed.setActive(true);
  await settle();
  const errWin = failing.reports.at(-1).history[key][720];
  assert.equal(errWin.status, 'error');
  assert.equal(errWin.stability?.status, 'error');
  assert.equal(errWin.stability?.days, 30);
  assert.equal(errWin.stability?.forward, null);
  failing.feed.stop();
});

test('14,542 个组合在 50ms 往返下扫完已就绪历史，前 180 对阻塞也能读到尾项，重新进入只补缺项', async t => {
  const { scannerDataWireRequest } = await import('../../../src/vendor/perpetual-scanner-data.ts');
  const { readJson } = await import('../../../src/http-public.ts');
  const { Readable } = await import('node:stream');
  const time = runtime(), cache = createPerpetualScannerDataCache(), pairs = [];
  for (let i = 0; pairs.length < 14542; i++) {
    const base = 'F' + i;
    for (let a = 0; a < 11; a++) for (let b = a + 1; b < 11 && pairs.length < 14542; b++) {
      pairs.push({ base, longKey: 'venue' + a + ':' + base, shortKey: 'venue' + b + ':' + base });
    }
  }
  const requirements = { metrics: false, historyHours: [72, 168, 720], stability: true };
  const blocked = new Set(pairs.slice(0, 180).map(scannerDataPairKey));
  const load = async request => {
    const bytes = Buffer.from(JSON.stringify(scannerDataWireRequest(request)));
    const stream = Readable.from([bytes]);
    stream.headers = { 'content-length': bytes.length };
    const body = await readJson(stream);
    assert.ok(bytes.length <= 16384);
    assert.equal((body.historyKeys ?? body.pairs).length, request.pairs.length);
    const report = response(request);
    report.historyBatch = 'archive';
    for (const key of Object.keys(report.history)) {
      for (const hours of request.historyHours) {
        const days = hours / 24, status = blocked.has(key) ? 'pending' : 'ready';
        const metric = { positiveDays: 0, positiveRatio: 0, worstDayPercent: 0, longestNegativeDays: 0, maxDrawdownPercent: 0, meanDayPercent: 0 };
        report.history[key][hours] = { ...total(hours, status), stability: { days, totalDays: days, validDays: status === 'ready' ? days : 0, status, reason: '',
          forward: status === 'ready' ? metric : null, reverse: status === 'ready' ? metric : null } };
      }
    }
    return new Promise(resolve => time.schedule(() => resolve(report), 50));
  };
  const open = () => {
    const f = fixture(load, { cache, time });
    t.after(() => f.feed.stop());
    f.feed.setSelection(pairs, requirements, true);
    f.feed.setActive(true);
    return f;
  };
  const first = open();
  await settle(); await time.advance(3100);
  assert.equal(first.requests.length, 62);
  assert.equal(first.requests[0].request.pairs.length, 30);
  const result = first.reports.at(-1);
  assert.equal(result.progress.completed, pairs.length - 180);
  assert.equal(result.history[scannerDataPairKey(pairs.at(-1))][720].status, 'ready');
  first.feed.stop();
  const next = open();
  assert.equal(next.requests.length, 0);
  assert.equal(next.reports.at(-1).progress.completed, pairs.length - 180);
  blocked.clear();
  await time.advance(20_000);
  assert.equal(next.reports.at(-1).progress.completed, pairs.length);
  assert.equal(next.requests.flatMap(r => r.request.pairs).length, 180);
  next.feed.stop();
  const warm = open();
  assert.equal(warm.requests.length, 0);
  assert.equal(warm.reports.at(-1).progress.completed, pairs.length);
});

test('按需采集只占用 360 条不同待补合约，密集组合复用额度，旧服务仍走 30 对', async () => {
  const pairs = [];
  for (let i = 0; i < 45; i++) {
    const base = 'P' + i;
    for (let a = 0; a < 10; a++) for (let b = a + 1; b < 10; b++) {
      pairs.push({ base, longKey: a + ':' + base, shortKey: b + ':' + base });
    }
  }
  const f = fixture(async request => ({ ...response(request, 'pending'), historyBatch: 'bounded' }));
  f.feed.setSelection(pairs, { metrics: false, historyHours: [720] }, true);
  f.feed.setActive(true); await settle();
  const sent = f.requests.flatMap(x => x.request.pairs);
  assert.ok(sent.length > 1000 && sent.length < pairs.length);
  assert.ok(new Set(sent.flatMap(p => [p.longKey, p.shortKey])).size <= 360);
  assert.ok(f.requests.every(x => new Set(x.request.pairs.flatMap(p => [p.longKey, p.shortKey])).size <= 120));
  f.feed.stop();
});

test('历史先发现合约重新上市，独立指标通道丢弃上一代在途响应', async t => {
  const time = runtime(), p = { ...pair(1), longListedAt: NOW - 10 * HOUR }, key = scannerDataPairKey(p);
  const metrics = createPerpetualScannerDataCache(), history = new PerpetualScannerDataCache(metrics);
  const releases = [];
  const amounts = fixture(request => new Promise(resolve => releases.push(() => resolve(response(request)))), { cache: metrics, time });
  const windows = fixture(async request => {
    const result = response(request);
    result.history[key][24].longListedAt = NOW - HOUR;
    return result;
  }, { cache: history, time });
  t.after(() => { amounts.feed.stop(); windows.feed.stop(); });
  amounts.feed.setSelection([p], { metrics: true, historyHours: [] });
  amounts.feed.setActive(true);
  windows.feed.setSelection([p], { metrics: false, historyHours: [24] });
  windows.feed.setActive(true);
  await settle();
  assert.equal(windows.reports.at(-1).history[key][24].longListedAt, NOW - HOUR);
  releases.shift()(); await settle();
  assert.equal(amounts.reports.at(-1).metrics[p.longKey], undefined);
  assert.equal(amounts.requests.length, 2);
  assert.equal(amounts.requests[1].request.pairs[0].longListedAt, NOW - HOUR);
  releases.shift()(); await settle();
  assert.equal(amounts.reports.at(-1).metrics[p.longKey].status, 'ready');
});

for (const notifyMetrics of [true, false]) test('切换筛选时，另一通道确认重新上市后，缺上市日重入不复用旧' + (notifyMetrics ? '指标' : '历史'), async t => {
  const time = runtime(), metrics = createPerpetualScannerDataCache(), history = new PerpetualScannerDataCache(metrics);
  const amounts = { metrics: true, historyHours: [] }, windows = { metrics: false, historyHours: [24] };
  const targetReq = notifyMetrics ? amounts : windows, sourceReq = notifyMetrics ? windows : amounts;
  const target = fixture(async request => response(request, target.requests.length === 1 ? 'ready' : 'pending'),
    { cache: notifyMetrics ? metrics : history, time });
  const source = fixture(undefined, { cache: notifyMetrics ? history : metrics, time });
  t.after(() => { target.feed.stop(); source.feed.stop(); });
  const select = createScannerDataPairSelector();
  const row = listedAt => ({ base: 'C0', long: { exchange: 'a', symbol: 'C0', quoteCurrency: 'USDT', listedAt },
    short: { exchange: 'b', symbol: 'C0', quoteCurrency: 'USDT' } });
  const original = select([row(NOW - 1000 * HOUR)]);
  target.feed.setSelection(original, targetReq); target.feed.setActive(true); await settle();
  target.feed.setSelection([], targetReq); target.feed.setActive(false);
  source.feed.setSelection(select([row(NOW - HOUR)]), sourceReq); source.feed.setActive(true); await settle();
  source.feed.setSelection(select([]), sourceReq);
  const reentered = select([row(undefined)]);
  target.feed.setSelection(reentered, targetReq); target.feed.setActive(true); await settle();
  assert.equal(target.requests.length, 2);
  assert.equal(target.requests[1].request.pairs[0].longListedAt, NOW - HOUR);
  const latest = target.reports.at(-1);
  if (notifyMetrics) assert.equal(latest.metrics[original[0].longKey].status, 'pending');
  else assert.equal(scannerDataHistoryForPair(latest, reentered[0], 24)?.status, 'pending');
});

test('首个上市日迟于已取得的成交额，撤回旧指标，重新返回的早期观测也不能入榜', async t => {
  const time = runtime(), p = pair(0), metrics = createPerpetualScannerDataCache(), history = new PerpetualScannerDataCache(metrics);
  const amounts = fixture(async request => {
    const report = response(request);
    report.metrics[p.longKey].volume24h.observedAt = NOW - 8000;
    return report;
  }, { cache: metrics, time });
  const windows = fixture(async request => {
    const report = response(request, 'pending');
    report.history[scannerDataPairKey(p)][24].longListedAt = NOW - 4000;
    return report;
  }, { cache: history, time });
  t.after(() => { amounts.feed.stop(); windows.feed.stop(); });
  amounts.feed.setSelection([p], { metrics: true, historyHours: [] });
  amounts.feed.setActive(true); await settle();
  assert.equal(amounts.reports.at(-1).metrics[p.longKey].status, 'ready');
  windows.feed.setSelection([p], { metrics: false, historyHours: [24] });
  windows.feed.setActive(true); await settle();
  assert.equal(amounts.requests.length, 2);
  assert.equal(amounts.reports.at(-1).metrics[p.longKey].status, 'error');
  assert.equal(amounts.reports.at(-1).metrics[p.longKey].volume24h.value, null);
  assert.equal(amounts.reports.at(-1).metrics[p.shortKey].status, 'ready');
});

function memoryStore() {
  const rows = new Map(), writes = [];
  return { rows, writes, read: async () => new Map(rows), write(changes) {
    writes.push([...changes.keys()]);
    for (const [key, value] of changes) {
      if (value) rows.set(key, value);
      else rows.delete(key);
    }
  } };
}

test('独立页面恢复 14,542 个方向的稳定度，保留原定时，之后仅写入变动项', async t => {
  const { defaultStrictFundingStabilityFilter: strict, evaluateFundingStabilityFilter } = await import('../../src/monitor-perpetual/perpetual-truth.ts');
  const time = runtime(), disk = memoryStore(), pairs = [];
  const requirements = { metrics: false, historyHours: [72, 168, 720], stability: true };
  for (let i = 0; i < 317; i++) {
    const base = 'X' + i, count = i < 88 ? 8 : 7;
    for (let a = 0; a < count; a++) for (let b = a + 1; b < count && pairs.length < 7271; b++) {
      pairs.push({ base, longKey: 'v' + a + ':' + base, shortKey: 'v' + b + ':' + base, identity: base + ':' + a + ':' + b });
    }
  }
  assert.equal(pairs.length, 7271);
  const open = async () => {
    const f = fixture(async request => {
      const report = response(request);
      report.historyBatch = 'archive';
      report.generatedAt = time.now();
      for (const [key, windows] of Object.entries(report.history)) for (const value of Object.values(windows)) {
        value.freshUntil = NOW + 2 * HOUR;
        value.nextRefreshAt = NOW + (key === scannerDataPairKey(pairs[1]) ? 600_000 : HOUR);
        const days = value.hours / 24;
        const metric = { positiveDays: days, positiveRatio: 1, worstDayPercent: 0, longestNegativeDays: 0, maxDrawdownPercent: 0.05, meanDayPercent: 0.1 };
        value.stability = { days, totalDays: days, validDays: days, status: 'ready', reason: '', forward: metric, reverse: { ...metric, positiveDays: 0, positiveRatio: 0 } };
      }
      return report;
    }, { cache: new PerpetualScannerDataCache(undefined, disk), time, readFilter: () => strict });
    t.after(() => f.feed.stop());
    f.feed.setSelection(pairs, requirements, true);
    f.feed.setActive(true);
    await settle();
    await time.advance(200);
    return f;
  };
  const first = await open();
  assert.equal(first.requests.length, 32);
  assert.equal(disk.rows.size, 7271);
  const saved = JSON.parse(disk.rows.get(scannerDataPairKey(pairs[0])));
  assert.deepEqual(saved.history.find(item => item.value.hours === 720).decisions.map(d => d.pass), [true, false]);
  first.feed.stop();
  await time.advance(320_000);
  disk.writes.length = 0;
  const second = await open();
  assert.equal(second.requests.length, 0);
  assert.equal(disk.writes.length, 0);
  const current = second.reports.at(-1);
  assert.equal(current.progress.completed, 7271);
  const row = { base: 'X0', long: { exchange: 'v0', symbol: 'X0' }, short: { exchange: 'v1', symbol: 'X0' } };
  const filter = { ...strict, requirePositiveCurrent8h: false };
  const check = (row, f, now = time.now()) => evaluateFundingStabilityFilter(row, f, current, now);
  assert.equal(check(row, filter), 'match');
  assert.equal(check(row, { ...filter, maxDrawdown30dPercent: 0.04 }), 'reject');
  assert.equal(check(row, strict), 'reject');
  assert.equal(check({ ...row, long: row.short, short: row.long }, filter), 'reject');
  assert.equal(check(row, filter, NOW + 2 * HOUR + 1), 'missing');
  await time.advance(NOW + 600_000 - time.now());
  assert.deepEqual(second.requests.map(r => r.request.pairs.map(scannerDataPairKey)), [[scannerDataPairKey(pairs[1])]]);
  assert.deepEqual(disk.writes, [[scannerDataPairKey(pairs[1])]]);
  second.feed.stop();
  pairs[8] = { ...pairs[8], identity: 'changed' };
  pairs[3] = { ...pairs[3], longListedAt: NOW - 800 * HOUR };
  disk.rows.set(scannerDataPairKey(pairs[10]), '{');
  const third = await open();
  // All seven pairs sharing v0:X0 must be retired on discovery of its listing.
  assert.deepEqual(third.requests.flatMap(r => r.request.pairs.map(scannerDataPairKey)),
    [...pairs.slice(0, 7), pairs[8], pairs[10]].map(scannerDataPairKey));
});

test('恢复不能续期指标或错误窗口，失效、读取失败和旧异步返回均不会覆盖新状态', async t => {
  const time = runtime(), store = memoryStore(), p = pair(0), key = scannerDataPairKey(p);
  const open = (s = store, load = undefined, options = {}) => {
    const cache = new PerpetualScannerDataCache(undefined, s);
    const f = fixture(load, { cache, time, ...options });
    t.after(() => f.feed.stop());
    f.feed.setSelection([p], all);
    f.feed.setActive(true);
    return { ...f, cache };
  };
  const initial = open();
  await settle(); initial.feed.stop();
  const saved = store.rows.get(key);
  await time.advance(29_000);
  const restored = open();
  await settle();
  assert.equal(restored.requests.length, 0);
  await time.advance(1000);
  assert.deepEqual(restored.requests[0].request.historyHours, []);
  assert.equal(restored.requests[0].request.metrics, true);
  restored.feed.stop();
  await time.advance(270_000);
  const failure = open(store, async () => { throw new Error('offline'); });
  await settle();
  assert.equal(store.rows.has(key), false);
  failure.feed.stop();
  const broken = open({ ...store, read: async () => { throw new Error('no storage'); } });
  await settle();
  assert.equal(broken.requests.length, 1);
  broken.feed.stop();
  const future = open(store, undefined, { sourceNow: () => NOW + 2 * HOUR });
  await settle();
  assert.equal(future.requests.length, 1);
  future.feed.stop();
  const hold = Promise.withResolvers();
  const late = open({ ...store, read: () => hold.promise });
  late.cache.clear();
  hold.resolve(new Map([[key, saved]]));
  await settle();
  assert.equal(late.requests.length, 0);
  assert.equal(late.reports.at(-1).history[key], undefined);
});

test('结算周期或相位变化停止复用原计划，按周期滚动和价格变化不影响缓存', () => {
  const select = createScannerDataPairSelector();
  const long = { exchange: 'a', symbol: 'BTCUSDT', base: 'BTC', quoteCurrency: 'USDT', fundingIntervalHours: 8, nextFundingAt: NOW + 8 * HOUR };
  const read = patch => select([{ base: 'BTC', long: { ...long, ...patch }, short: { ...long, exchange: 'b' } }]);
  const first = read({});
  assert.equal(read({ bid: 1, nextFundingAt: NOW + 16 * HOUR }), first);
  assert.notEqual(read({ nextFundingAt: NOW + 7 * HOUR })[0].identity, first[0].identity);
  assert.notEqual(read({ fundingIntervalHours: 1 })[0].identity, first[0].identity);
});

test('共享腿重开按原读取时间选择新指标，后遍历的旧组合不能覆盖它', async t => {
  const time = runtime(), store = memoryStore();
  const ab = pair(2), ac = { ...ab, shortKey: 'c:C2', identity: 'ac' };
  const amountOnly = { metrics: true, historyHours: [] };
  const open = pairs => {
    const f = fixture(async request => {
      const result = response(request);
      result.generatedAt = time.now();
      result.metrics[ab.longKey].volume24h = amount(time.now() === NOW ? 100 : 300, time.now());
      return result;
    }, { time, cache: new PerpetualScannerDataCache(undefined, store) });
    t.after(() => f.feed.stop());
    f.feed.setSelection(metricRegistrationPairs(pairs), amountOnly, true);
    f.feed.setActive(true);
    return f;
  };
  const volume = f => f.reports.at(-1).metrics[ab.longKey].volume24h.value;
  const initial = open([ac]);
  await settle();
  assert.equal(volume(initial), 100);
  await time.advance(10_000);
  const selection = metricRegistrationPairs([ac, ab]);
  assert.deepEqual(selection, [ab, ac]);
  initial.feed.setSelection(selection, amountOnly, true);
  await settle();
  assert.equal(volume(initial), 300);
  initial.feed.stop();
  const restored = open([ab, ac]);
  await settle();
  assert.equal(restored.requests.length, 0);
  assert.equal(volume(restored), 300);
  await time.advance(20_000);
  assert.deepEqual(restored.requests.map(r => r.request.pairs), [[{ base: ac.base, longKey: ac.longKey, shortKey: ac.shortKey }]]);
  assert.equal(volume(restored), 300);
});
