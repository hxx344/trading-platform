// node scripts/measure-dex-push.ts mixed 1|20|50 [慢录制应答毫秒]。真实引擎与 SQLite，所有行情/账户边界使用本地替身。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { cpus, platform, release, tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { setImmediate as nextTurn, setTimeout as delay } from 'node:timers/promises';
import { run as runTests } from 'node:test';
import { parseArgs } from 'node:util';
import { routePage, varLighterViews } from '../src/dex/host.ts';
import { ARB_CONFIG_KEY, DEFAULT_ARB_CONFIG } from '../src/varlighter/arb-adaptive.ts';
import { AUTO_JITTER_MS, AUTO_REFRESH_MS, createVarLighterEngine, SETTINGS_KEY, TICKS_PAGE_MAX } from '../src/varlighter/engine.ts';
import { BOOK_KEEP_LEVELS, MAX_DEPTH_MARKETS } from '../src/varlighter/feeds.ts';
import { DEFAULT_LIVE_EXEC, DEFAULT_LIVE_SETTINGS, LIVE_SETTINGS_KEY } from '../src/varlighter/live.ts';
import { pairKey } from '../src/varlighter/model.ts';
import { DEFAULT_RECORD_SETTINGS, RECORD_SETTINGS_KEY, TICK_MAX_PENDING, TICK_RESPAWN_MS, workerTickSink } from '../src/varlighter/recorder.ts';
import { openVarLighterStore } from '../src/varlighter/store.ts';
import { DEFAULT_GLOBAL, DEFAULT_SYMBOL } from '../src/varlighter/strategy.ts';
import { TICK_SEQ } from '../src/varlighter/tick-store.ts';
import { sampleAt, Socket } from './dex-bench-market.ts';
import { compareTransports, privateOrders } from './dex-bench-private.mjs';
import { heldScalp } from './dex-bench-scalp.mjs';
import { day, denseRows, scalpKey, seedLead, seedRecording, startWire, symbols } from './dex-bench-workers.mjs';

const { values, positionals } = parseArgs({ args: process.argv.slice(3), allowPositionals: true,
  options: { recording: { type: 'string' } } });
assert.ok(positionals.length <= 5 && ['on', 'off'].includes(values.recording ?? 'on'));
const recordingOn = values.recording !== 'off';
const size = Number(positionals[0] ?? 1), slowAckMs = Number(positionals[1] ?? 160);
const injectMs = Number(positionals[2] ?? 0);
const mode = positionals[3] ?? 'adaptive';
assert.ok(mode === 'adaptive' || (mode === 'split' && size > 1));
const cadence = positionals[4];
assert.ok(!cadence || cadence === '1s' || cadence === '100ms');
assert.ok([1, 20, 50].includes(size) && Number.isInteger(slowAckMs) && slowAckMs >= 0 && slowAckMs <= 5_000);
assert.ok(Number.isInteger(injectMs) && injectMs >= 0 && injectMs <= 10_000);
const base = Date.parse('2026-12-01T15:00:00Z'), minute = 60_000, budgetMs = DEFAULT_LIVE_EXEC.openSignalMaxLagMs;
const aCount = Math.min(MAX_DEPTH_MARKETS, size), bCount = size / aCount;
const name = id => symbols[id - 1] ?? ('A' + id);
const recordSymbols = cadence ? Array.from({ length: 20 }, (_, i) => name(i + 1)) : symbols;
const pairs = Array.from({ length: size }, (_, i) => ({ a: { venue: 'lighter', symbol: name(i % aCount + 1) },
  b: { venue: 'rh', symbol: 'B' + (1 + Math.floor(i / aCount)) }, ratio: 1, kind: 'crypto', note: '' }));
const keys = pairs.map(p => pairKey(p.a, p.b));
const autoKeys = mode === 'split' ? keys.slice(size / 2) : [], arbKeys = keys.slice(0, size - autoKeys.length);
const expireAfter = (autoKeys.length ? AUTO_REFRESH_MS + AUTO_JITTER_MS : DEFAULT_ARB_CONFIG.refreshSec * 1000) + 1;
const markets = { lighter: symbols.map((symbol, i) => ({ symbol, id: i + 1 })), rh: [], entropy: [] };
const round = x => +x.toFixed(2);
function dist(list) {
  if (!list.length) return { n: 0 };
  const values = [...list].sort((a, b) => a - b), at = p => round(values[Math.ceil(p * values.length) - 1]);
  return { n: list.length, p95: at(.95), p99: at(.99), max: at(1) };
}
function query(file, sql, ...params) {
  const reader = new DatabaseSync(file, { readOnly: true });
  try { return reader.prepare(sql).all(...params); } finally { reader.close(); }
}
const dir = mkdtempSync(path.join(tmpdir(), 'dex-mixed-'));
const file = path.join(dir, 'varlighter.sqlite'), tickFile = path.join(dir, 'ticks.sqlite'), leadFile = path.join(dir, 'lead.sqlite');
const store = openVarLighterStore(file), checkpoints = [], scans = [], logs = [];
const wal = { main: 0, lead: 0, ticks: 0 }, ackLatency = [], handlersMs = [], burstMs = [], exportsMs = [], telemetryMs = [];
const log = line => { if (logs.length < 50) logs.push(line); };
let peakRss = 0, maxPending = 0, tick, lead, engine, loop, privateStream, stopping = false, now = base, ackWait = 0, stall = 0, unexpectedTradeCalls = 0;
const waiting = new Set(), wake = () => { for (const f of [...waiting]) { waiting.delete(f); f(); } };
const sampling = monitorEventLoopDelay({ resolution: 5 });
const blocking = [], pauses = [];
let heartbeat, previousBeat;
function observeBlocking(name, start) {
  const end = performance.now();
  if (end - start >= 20) blocking.push({ name, start, end });
}
const resources = () => {
  peakRss = Math.max(peakRss, process.memoryUsage.rss());
  const sizes = {};
  for (const [key, db] of Object.entries({ main: file, lead: leadFile, ticks: tickFile })) {
    sizes[key] = statSync(db + '-wal', { throwIfNoEntry: false })?.size ?? 0;
    wal[key] = Math.max(wal[key], sizes[key]);
  }
  return sizes;
};
function recordStat() {
  const at = performance.now();
  const r = engine.views.state().sources.record;
  observeBlocking('state', at);
  maxPending = Math.max(maxPending, r.pending);
  assert.ok(r.pending < TICK_MAX_PENDING && !r.error && !r.full, JSON.stringify(r));
  return r;
}
async function exportHistory(views) {
  let after = 0, rows = 0, largest = 0, pages = 0;
  do {
    await nextTurn();
    const begin = performance.now(), query = Object.entries({ symbol: scalpKey, leg: 'b', after: String(after), limit: String(TICKS_PAGE_MAX) });
    const res = await routePage(views, { method: 'GET', path: 'ticks', query }, log);
    assert.equal(res.status, 200);
    const page = res.body, bytes = Buffer.byteLength(JSON.stringify(page.rows));
    exportsMs.push(performance.now() - begin);
    assert.ok(bytes <= 480 * 1024 + 1 && page.rows.length > 0);
    for (const row of page.rows) {
      if (rows < denseRows) {
        const t = base - 3 * day + Math.floor(rows / 2) * 28_800;
        assert.deepEqual(row, [t, 100 + rows / 1e6, 100.02 + rows / 1e6, 2.3456, 5.4321, t - 2]);
      } else assert.ok(row[0] >= base);
      rows++;
    }
    if (page.next !== null) {
      assert.equal(page.next, page.rows.at(-1)[0] * TICK_SEQ + (rows - 1) % 2);
      assert.ok(page.next > after && page.rows.length < TICKS_PAGE_MAX);
    }
    after = page.next; pages++; largest = Math.max(largest, bytes);
  } while (after !== null);
  assert.ok(rows >= denseRows && pages > 1);
  return { rows, pages, largestRowsBytes: largest };
}

async function executionGuards() {
  // 守卫用例使用独立测试进程和同盘临时库。主事件循环同时处理实际连接器的订单与确认。
  const files = ['dex-arb-adaptive', 'dex-live', 'dex-orders', 'dex-spread-hotpath'].map(n => path.resolve('test', n + '.test.ts'));
  const results = [];
  for await (const { type, data } of runTests({ files, isolation: 'process', concurrency: 1,
    testNamePatterns: [/实时盘口深度缩量|Entropy 首腿等待授权期间|createEntropyTrader.placeBatch：混合|行情流推送判断持续出错/] })) {
    if (type === 'test:fail') throw data.details.error;
    if (type === 'test:pass' && !data.skip) results.push({ name: data.name, ms: round(data.details.duration_ms) });
  }
  assert.equal(results.length, 4);
  return results;
}

async function recoverRecording(socket, refreshStats) {
  const rowsAfter = k => query(tickFile, "SELECT k,bid FROM ticks JOIN legs ON ticks.leg=legs.id WHERE key='lighter:NVDA' AND k>? ORDER BY k", k);
  const last = () => query(tickFile, "SELECT MAX(k) AS k FROM ticks JOIN legs ON ticks.leg=legs.id WHERE key='lighter:NVDA'")[0].k;
  const push = mid => socket.push(JSON.stringify({ type: 'subscribed/order_book', channel: 'order_book:1', order_book: {
    bids: [{ price: String(mid), size: '90' }], asks: [{ price: String(mid + .02), size: '90' }] } }));
  const status = () => engine.views.state().sources.record;
  async function drain() {
    const end = performance.now() + 5_000;
    do { wake(); await delay(20); } while (status().pending && performance.now() < end);
    assert.equal(status().pending, 0);
  }
  async function restarted(cursor, bid) {
    push(bid); await drain();
    const rows = rowsAfter(cursor);
    assert.ok(rows.length >= 2 && rows[0].bid === null && rows.some(r => r.bid === bid), JSON.stringify({ rows, cursor, bid, state: socket.readyState, recording: recordStat(), logs: logs.slice(-6) }));
    let prev = cursor;
    for (const row of rows) {
      const page = engine.views.ticks(keys[0], 'a', String(prev), '1');
      assert.equal(page.next, row.k);
      assert.ok(row.k > prev); assert.equal(page.rows[0][1], row.bid); prev = page.next;
    }
    assert.equal(engine.views.ticks(keys[0], 'a', String(prev), '1').rows.length, 0);
    return rows.length;
  }
  await engine.views.recording({ enabled: false });
  const cursor = last(); now++; push(98);
  assert.equal(last(), cursor);
  await engine.views.recording({ enabled: true }); now++;
  const resumed = await restarted(cursor, 99);
  const beforeCrash = last(), droppedBefore = recordStat().dropped;
  await tick.worker.terminate(); now++; push(98); await drain();
  assert.equal(last(), beforeCrash);
  const droppedAfter = status().dropped;
  assert.ok(droppedAfter > droppedBefore);
  now += TICK_RESPAWN_MS + 1;
  refreshStats();
  const afterCrash = await restarted(beforeCrash, 99);
  return { resumedRows: resumed, recoveredRows: afterCrash, faultDropped: droppedAfter - droppedBefore, retryMs: TICK_RESPAWN_MS };
}

try {
  let samples = 0;
  for (const [i, key] of keys.entries()) {
    const n = (i === 0 ? 168 + 72 : 72) * 60;
    assert.equal(store.addSamples(Array.from({ length: n }, (_, j) => sampleAt(key, base - (n - j) * minute, j))), n);
    samples += n;
  }
  store.setState(SETTINGS_KEY, { revision: 1, global: { ...DEFAULT_GLOBAL, windowHours: 72, minSamples: 10 },
    symbols: Object.fromEntries(keys.map(key => [key, { ...DEFAULT_SYMBOL, enabled: true, notionalUsd: 100 }])),
    combos: [], confirmed: keys, auto: autoKeys, pairs }, base);
  store.setState(ARB_CONFIG_KEY, { ...DEFAULT_ARB_CONFIG, enabled: true, pairs: arbKeys }, base);
  store.setState(LIVE_SETTINGS_KEY, { ...DEFAULT_LIVE_SETTINGS, on: true, pairs: keys }, base);
  store.setState(RECORD_SETTINGS_KEY, { ...DEFAULT_RECORD_SETTINGS, enabled: recordingOn, symbols: recordSymbols }, base);
  seedRecording(tickFile, base); seedLead(leadFile, base, base + expireAfter + 100);
  const tickCount = () => query(tickFile, 'SELECT count(*) AS n FROM ticks')[0].n;
  const seededTicks = tickCount();
  assert.equal(seededTicks, 2 * denseRows + 2);
  for (const method of ['samplesSpaced', 'liveRecommendationSamples']) {
    const read = store[method];
    store[method] = (...args) => {
      const t = performance.now();
      if (stall) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, stall); stall = 0; }
      const data = read(...args);
      scans.push({ method, key: args[0], rows: data.length, ms: performance.now() - t });
      return data;
    };
  }
  let pendingCheckpoint;
  if (store.checkpointInBackground) {
    const checkpoint = store.checkpointInBackground;
    store.checkpointInBackground = () => {
      const t = performance.now();
      pendingCheckpoint = checkpoint().then(info => {
        checkpoints.push({ ...info, ms: round(performance.now() - t) }); return info;
      });
      return pendingCheckpoint;
    };
  } else {
    // 同一脚本可在同步检查点版本上对照。
    const checkpoint = store.checkpointPassive;
    store.checkpointPassive = () => {
      const t = performance.now(), info = checkpoint();
      observeBlocking('wal', t);
      checkpoints.push({ ...info, ms: round(performance.now() - t) }); return info;
    };
  }
  const sockets = new Map(), ackBegins = new Map();
  const trail = heldScalp(dir, store, base, () => now, { longerHold: Boolean(cadence), settleAtReversal: values.recording !== undefined });
  const warmScans = [], baselineScan = store.baselineScan;
  store.baselineScan = (...args) => {
    const t = performance.now(), read = baselineScan(...args);
    warmScans.push(performance.now() - t); return read;
  };
  lead = startWire({ leadStoreFile: leadFile, initialMarkets: markets }, base);
  engine = createVarLighterEngine({ store, leadStoreFile: ':memory:', tickStoreFile: tickFile, tickBinance: true, tickArcus: true,
    liveKeys: trail.keys, now: () => now, monoNow: () => now - base + 1000, log,
    tickSink: (file, handlers, clock) => {
      const sink = workerTickSink(file, { ...handlers, ack(ack) {
        const deliver = () => {
          const begin = ackBegins.get(ack.seq);
          if (begin !== undefined) { ackLatency.push(performance.now() - begin); ackBegins.delete(ack.seq); }
          handlers.ack(ack);
        };
        if (ackWait) setTimeout(deliver, ackWait); else deliver();
      } }, clock, undefined, tickFile => {
        tick = startWire({ tickFile }, now); return tick.worker;
      });
      const post = sink.post;
      sink.post = batch => { ackBegins.set(batch.seq, performance.now()); return post(batch); };
      return sink;
    },
    traders: (venue, keys) => {
      if (venue === 'entropy') return trail.connector(venue, keys);
      unexpectedTradeCalls++; throw Error('主策略意外尝试交易');
    },
    connect: url => {
      const scalpSocket = trail.connect(url);
      if (scalpSocket) return scalpSocket;
      const s = new Socket(); sockets.set(url.includes('mainnet') ? 'lighter' : 'rh', s); return s;
    },
    fetchImpl: async (url, init) => {
      const scalpResponse = trail.http(url, init);
      if (scalpResponse) return scalpResponse;
      if (url.includes('orderBookDetails')) {
        const lighter = url.includes('mainnet'), n = lighter ? Math.max(recordSymbols.length, aCount) : bCount;
        return Response.json({ code: 200, order_book_details: Array.from({ length: n }, (_, i) => ({
          symbol: lighter ? name(i + 1) : 'B' + (i + 1), market_id: i + 1, market_type: 'perp', status: 'active',
          size_decimals: 4, price_decimals: 4, min_base_amount: '.001', min_quote_amount: '10', taker_fee: '0', maker_fee: '0', mark_price: '100',
        })) });
      }
      // 定时目录轮询使用本地空目录，无任何网络回退。
      if (url.includes('variational')) return Response.json({ listings: [] });
      throw Error('未配置替身 ' + url);
    },
  });
  engine.startStreams();
  await engine.refreshCatalog(new AbortController().signal, 'entropy');
  for (const venue of ['lighter', 'rh']) {
    sockets.get(venue).open();
    await engine.refreshCatalog(new AbortController().signal, venue);
  }
  const snap = (id, mid = 100) => JSON.stringify({ type: 'subscribed/order_book', channel: 'order_book:' + id, order_book: {
    bids: Array.from({ length: BOOK_KEEP_LEVELS }, (_, i) => ({ price: (mid - .01 - i * .001).toFixed(3), size: '100' })),
    asks: Array.from({ length: BOOK_KEEP_LEVELS }, (_, i) => ({ price: (mid + .01 + i * .001).toFixed(3), size: '100' })) } });
  const frames = Array.from({ length: aCount }, (_, i) => snap(i + 1));
  const refreshBooks = () => {
    for (const [venue, n] of [['lighter', aCount], ['rh', bCount]]) {
      for (let i = 0; i < n; i++) sockets.get(venue).push(frames[i]);
    }
  };
  const refreshStats = () => { for (const [venue, n] of [['lighter', Math.max(aCount, recordSymbols.length)], ['rh', bCount]]) sockets.get(venue).push(JSON.stringify({
    type: 'subscribed/market_stats', channel: 'market_stats:all', market_stats: Object.fromEntries(Array.from({ length: n }, (_, i) => [i + 1, {
      market_id: i + 1, best_bid_price: '99.99', best_ask_price: '100.01', mark_price: '100' }])) })); };
  refreshStats();
  refreshBooks();
  loop = engine.loop({ stopped: () => stopping, pause: () => new Promise(resolve => waiting.add(resolve)) });
  assert.equal(Boolean(tick), recordingOn, '逐笔 Worker 的生命周期与总开关一致');
  await Promise.all([lead.ready, tick?.ready]);
  trail.pulse(engine, -1);
  lead.worker.postMessage({ type: 'markets', markets });
  const views = varLighterViews({ engine });
  const privateEpoch = performance.now();
  privateStream = await privateOrders(() => base + Math.trunc(performance.now() - privateEpoch));
  await nextTurn();
  // 暖好全部同步缓存；CPU、ELU、WAL 和门槛从此处计。只在这一个到期点测列读取。
  const before = engine.views.state().sources, beforeChecks = before.push.checks;
  assert.equal(before.record.on, recordingOn);
  maxPending = before.record.pending;
  const ticksAtStart = tickCount();
  const [leadBefore, tickBefore] = await Promise.all([lead.resources(), tick?.resources(), lead.call({ type: 'metrics' }), tick?.call({ type: 'metrics' })]);
  const startedAt = performance.now();
  const threadCpu = process.threadCpuUsage(), processCpu = process.cpuUsage(), elu = performance.eventLoopUtilization();
  let holdPeak = 0;
  sampling.enable();
  const walAtStart = resources();
  previousBeat = performance.now();
  heartbeat = setInterval(() => {
    const t = performance.now(), elapsed = t - previousBeat;
    if (elapsed >= 100) pauses.push({ ms: round(elapsed), spans: blocking.filter(s => s.start < t && s.end > previousBeat).map(s => [s.name, round(s.end - s.start)]) });
    previousBeat = t;
  }, 10);
  await delay(10);
  const socket = sockets.get('lighter');
  const bursts = [true, false].map(add => Array.from({ length: aCount }, (_, i) => JSON.stringify({
    type: 'update/order_book', channel: 'order_book:' + (i + 1), order_book: { bids: [{ price: '99.995', size: add ? '100' : '0' }], asks: [] } })));
  const measured = (promise, label) => {
    const start = performance.now();
    // 主循环继续产生行情；异步失败最后统一上报。
    const job = promise.then(value => ({ label, ms: round(performance.now() - start), value }));
    job.catch(() => {}); return job;
  };
  const arbJob = measured(engine.views.arbHistory(keys[0], '168', '360'), 'arb');
  const scalpJob = measured(engine.views.scalpBacktest({ mode: 'scalp', symbol: scalpKey, hours: 72, params: { feeBps: 0 } }), 'scalp');
  const exportJob = measured(exportHistory(views), 'export');
  const orderIds = [], orders = [], analyses = [];
  let transport, guards;
  async function burst(index) {
    const start = performance.now(), queued = nextTurn().then(() => performance.now() - start);
    for (const msg of bursts[index % 2]) {
      const at = performance.now(); socket.push(msg); handlersMs.push(performance.now() - at);
    }
    observeBlocking('push', start);
    burstMs.push(await queued);
  }
  now += expireAfter;
  trail.pulse(engine, 0);
  refreshStats();
  refreshBooks();
  orderIds.push(20_000);
  orders.push(measured(privateStream.place(20_000), 'order'));
  await privateStream.waitForSend(20_000);
  stall = injectMs;
  const scanStart = scans.length;
  // 启动后台回放后才触发第一次全体到期；下次调度前用相同盘口把深度有效期恢复。
  await burst(0);
  const expiredMs = round(burstMs[0]), dueScans = scans.slice(scanStart);
  assert.equal(new Set(dueScans.map(x => x.key)).size, size, '每个自适应配对均在推送轮到期');
  for (let i = 1; i <= 100; i++) {
    now += 100;
    const trailSettled = trail.pulse(engine, i);
    // 对侧也按秒推送相同盘口，保持正式深度时效。价格不变不会制造额外决定。
    if (i % 10 === 0) for (let id = 0; id < bCount; id++) sockets.get('rh').push(frames[id]);
    // 同一合成网格给已订阅的 Worker 注入帧。停录时没有逐笔 Worker，领先采集照常收包。
    const pulses = [lead.pulse(now, i), tick?.pulse(now, i), trailSettled];
    if (i % 10 === 0) wake();
    if (i === 20 || i === 50) ackWait = i === 20 ? slowAckMs : 0;
    if (i === 21 || i === 51) analyses.push(measured(lead.rpc('analyze', { symbol: symbols[Number(i === 51)], hours: 1 }), 'analyze'));
    if (cadence && i === 21) transport = measured(compareTransports(() => now), 'HL');
    if (cadence && i === 51) guards = measured(executionGuards(), '执行守卫');
    if (i % 10 === 1) {
      const id = 20_000 + orderIds.length; orderIds.push(id);
      orders.push(measured(privateStream.place(id), 'order'));
    }
    if (i % 10 === 5) {
      const t = performance.now(); engine.views.scalpTelemetry('168', '30'); telemetryMs.push(performance.now() - t);
    }
    if (cadence !== '1s') await burst(i);
    else if (i % 10 === 0) await burst(i / 10);
    await Promise.all(pulses);
    if (i === 1) lead.worker.postMessage({ type: 'markets', markets });
    if (i % 5 === 0) {
      const r = recordStat(); assert.equal(r.on, recordingOn);
      if (ackWait) holdPeak = Math.max(holdPeak, r.pending);
      resources();
    }
    await delay(20);
  }
  const [arb, scalp, exp, checkedLead] = await Promise.all([arbJob, scalpJob, exportJob, Promise.all(analyses), Promise.all(orders)]);
  assert.equal(arb.value.to - arb.value.from, 7 * day); assert.ok(arb.value.sampleCount >= 168 * 60 && arb.value.points.length > 1);
  assert.equal(scalp.value.to - scalp.value.from, 3 * day); assert.ok(scalp.value.lead.rows >= denseRows && scalp.value.entropy.rows >= denseRows);
  assert.ok(checkedLead.every(x => x.value.eventCount > 0));
  const confirmations = privateStream.check(orderIds);
  // 平仓结算后再跨一分钟，让真实循环执行下一次空闲 PASSIVE 检查点和遥测刷盘。
  now += minute; refreshStats(); wake(); await nextTurn();
  const trailResult = await trail.verify(engine);
  const after = engine.views.state().sources.push.checks;
  assert.equal(after - beforeChecks, size * (cadence === '1s' ? 11 : 101));
  assert.equal(unexpectedTradeCalls, 0);
  wake(); await nextTurn();
  const until = performance.now() + 5_000;
  while (recordStat().pending && performance.now() < until) { wake(); await delay(20); }
  const recorder = recordStat();
  assert.equal(recorder.on, recordingOn); assert.equal(recorder.pending, 0); assert.equal(recorder.dropped, 0);
  const writtenInWindow = recorder.written - before.record.written;
  if (recordingOn) assert.ok(writtenInWindow > 0);
  else assert.deepEqual([recorder.written, maxPending, ackLatency.length], [0, 0, 0]);
  await pendingCheckpoint;
  assert.ok(checkpoints.length && checkpoints.every(c => c.busy === 0));
  lead.worker.postMessage({ type: 'markets', markets });
  await lead.rpc('view', { compact: true, fetchCatalog: false });
  const grids = query(leadFile, "SELECT symbol,source,COUNT(*) AS n FROM lead_grid WHERE symbol <> 'EDGE' AND mid IS NOT NULL GROUP BY symbol,source");
  for (const symbol of symbols) assert.equal(grids.filter(r => r.symbol === symbol && r.n > 1).length, 8, '七个参考源和 Lighter 目标 ' + symbol);
  const events = query(leadFile, 'SELECT symbol,lead_source,COUNT(*) AS n FROM lead_events GROUP BY symbol,lead_source');
  assert.equal(events.length, 3 * 7);
  assert.deepEqual(query(leadFile, "SELECT mid FROM lead_grid WHERE symbol='EDGE'").map(r => r.mid), [101]);
  assert.deepEqual(query(tickFile, "SELECT bid FROM ticks JOIN legs ON legs.id=ticks.leg WHERE legs.key='edge' ORDER BY k").map(r => r.bid), recordingOn ? [100] : [90, 100]);
  const ref = query(tickFile, "SELECT key,COUNT(*) AS n FROM ticks JOIN legs ON legs.id=ticks.leg WHERE k>=? AND bid IS NOT NULL GROUP BY key", base * TICK_SEQ);
  if (recordingOn) assert.ok(ref.some(r => r.key.startsWith('binance:') && r.n > 1) && ref.some(r => r.key.startsWith('arcus:') && r.n > 1), JSON.stringify(ref));
  else assert.deepEqual(ref, []);
  const qtyOnly = query(tickFile, `WITH observed AS (SELECT bid,ask,bid_qty,LAG(bid) OVER w AS b,LAG(ask) OVER w AS a,LAG(bid_qty) OVER w AS q
    FROM ticks JOIN legs ON legs.id=ticks.leg WHERE key='binance:NVDAUSDT' AND k>=? WINDOW w AS (ORDER BY k))
    SELECT count(*) AS n FROM observed WHERE bid=b AND ask=a AND bid_qty<>q`, base * TICK_SEQ)[0].n;
  assert.equal(qtyOnly > 0, recordingOn);
  await delay(12);
  const walAtEnd = resources(), elapsedMs = round(performance.now() - startedAt);
  sampling.disable(); clearInterval(heartbeat);
  const mainCpu = process.threadCpuUsage(threadCpu), totalCpu = process.cpuUsage(processCpu);
  const mainActiveMs = round(performance.eventLoopUtilization(elu).active);
  const [leadEnd, tickEnd, leadWrites, tickWrites] = await Promise.all([lead.resources(), tick?.resources(), lead.call({ type: 'metrics' }), tick?.call({ type: 'metrics' })]);
  const forWorker = (before, end, writes) => ({ cpuMs: round(end.cpuMs - before.cpuMs), activeMs: round(end.loop.active - before.loop.active),
    heapMiB: round(end.heapMiB), transactionMs: dist(writes) });
  const ticksAtEnd = tickCount();
  const recordingWindow = { enabled: recordingOn, elapsedMs, seededTicks, ticksAtStart, ticksAtEnd,
    written: writtenInWindow, dropped: recorder.dropped - before.record.dropped, pendingAtStart: before.record.pending,
    maxPending, pendingAtEnd: recorder.pending, walAtStart, walAtEnd };
  if (!recordingOn) assert.deepEqual([ticksAtStart, ticksAtEnd], [seededTicks, seededTicks]);
  const ackMs = dist(ackLatency), walCheckpoints = [...checkpoints];
  if (recordingOn && slowAckMs) assert.ok(ackMs.max >= slowAckMs - 1 && holdPeak > 0);
  const dbSizes = Object.fromEntries([file, leadFile, tickFile].map(f => [path.basename(f), statSync(f).size]));
  const recovery = recordingOn ? await recoverRecording(socket, refreshStats) : null;
  let extra;
  if (cadence) {
    const tx = (await transport).value, successes = (await guards).value;
    refreshStats(); refreshBooks();
    sockets.get('rh').push(snap(1, 98));
    wake(); await nextTurn();
    await engine.views.recording({ enabled: false });
    const found = engine.views.signals(keys[0], null, '100');
    if (recordingOn) assert.ok(found.rows.some(r => r.outcome === 'blocked'), JSON.stringify(found.rows));
    else assert.equal(found.rows.length, 0);
    let cursor = 0;
    for (const row of found.rows) {
      const page = engine.views.signals(keys[0], String(cursor), '1');
      assert.equal(page.next, row.id); assert.ok(row.id > cursor); cursor = page.next;
    }
    const mapped = recorder.symbols.flatMap(s => s.legs.filter(l => l.venue === 'lighter'));
    assert.equal(mapped.length, recordSymbols.length);
    const depth = recorder.on ? mapped.filter(l => l.mode === 'tick').length : 0;
    if (recordingOn) assert.equal(depth, MAX_DEPTH_MARKETS);
    extra = { cadence, listed: mapped.length, depth, signals: found.rows.length,
      transportMs: Object.fromEntries(['batch', 'parallel', 'sequential'].map(k => [k, dist(tx.filter(x => x.mode === k).map(x => x.ms))])), guards: successes };
  }
  console.log(JSON.stringify({ sha: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), node: process.version, host: [platform(), release(), cpus()[0].model, cpus().length],
    pairs: size, adaptivePairs: arbKeys.length, autoPairs: autoKeys.length, depthLegs: [aCount, bCount], levelsPerSide: BOOK_KEEP_LEVELS, samples, feedGridMs: 100, slowAckMs, injectMs, budgetMs, decisions: after - beforeChecks,
    expiredMs, dueScans: { n: dueScans.length, method: [...new Set(dueScans.map(s => s.method))], rows: dueScans.reduce((v, s) => v + s.rows, 0),
      ms: round(dueScans.reduce((v, s) => v + s.ms, 0)) }, callbackMs: dist(handlersMs), queuedMs: dist(burstMs),
    loopDelayMs: { n: sampling.count, p95: round(sampling.percentile(95) / 1e6), p99: round(sampling.percentile(99) / 1e6), max: round(sampling.max / 1e6) },
    main: { cpuMs: round((mainCpu.user + mainCpu.system) / 1e3), activeMs: mainActiveMs },
    processCpuMs: round((totalCpu.user + totalCpu.system) / 1e3), peakRssMiB: round(peakRss / 2 ** 20),
    recordingWindow, lead: forWorker(leadBefore, leadEnd, leadWrites), recorderWorker: tickEnd ? forWorker(tickBefore, tickEnd, tickWrites) : null,
    arb: { ms: arb.ms, rows: arb.value.sampleCount, points: arb.value.points.length }, scalp: { ms: scalp.ms, rows: [scalp.value.lead.rows, scalp.value.entropy.rows] },
    leadEvents: checkedLead.map(a => a.value.eventCount), storedEventSources: events.length, analyzeMs: dist(checkedLead.map(a => a.ms)), grids, references: ref,
    export: { ...exp.value, totalMs: exp.ms, pageMs: dist(exportsMs) }, trail: trailResult, telemetryReadMs: dist(telemetryMs),
    orders: { count: orderIds.length, totalFilled: confirmations.totalFilled, restLookups: confirmations.lookups, confirmMs: dist(confirmations.confirmed), scheduledFrameLagMs: dist(confirmations.waits),
      wsWaitMs: dist(confirmations.wsWaits), wsBudgetMs: confirmations.waitBudgetMs },
    ackMs, maxPending, slowWindowPending: holdPeak, dropped: recorder.dropped, written: recorder.written, walBytes: wal, dbBytes: dbSizes, checkpoints: walCheckpoints,
    recovery, qtyOnly, baselineWarmMs: dist(warmScans), pauses, extra, overBudget: Math.max(...burstMs, sampling.max / 1e6) >= budgetMs || Math.max(...confirmations.wsWaits) >= confirmations.waitBudgetMs }));
  if (Math.max(...burstMs, sampling.max / 1e6) >= budgetMs || Math.max(...confirmations.wsWaits) >= confirmations.waitBudgetMs) process.exitCode = 1;
} finally {
  sampling.disable(); clearInterval(heartbeat); stopping = true; wake(); privateStream?.close();
  if (loop) await loop;
  if (engine) engine.close(); else store.close();
  if (lead) { await lead.worker.terminate(); }
  if (tick) await tick.worker.terminate();
  rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
}
