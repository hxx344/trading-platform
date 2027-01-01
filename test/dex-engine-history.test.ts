import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { createVarLighterEngine, SETTINGS_KEY, VarLighterError } from '../src/varlighter/engine.ts';
import { decodeSampleFromLookup, type Sample } from '../src/varlighter/model.ts';
import { openVarLighterStore } from '../src/varlighter/store.ts';
import { DEFAULT_GLOBAL, DEFAULT_SYMBOL, ParamsError } from '../src/varlighter/strategy.ts';
import { openTickStore, TICK_SEQ, type SignalRow } from '../src/varlighter/tick-store.ts';
import { makeTempDir, removeTempDir } from './helpers/temp-dir.ts';

const T = Date.parse('2026-12-29T12:00:00Z'), HOUR = 3_600_000;
const symbol = 'rh:BTC|lighter:BTC';
const scalp = { mode: 'scalp', symbol: 'binance:NVDAUSDT|entropy:NVDA', hours: 1 };
const fails = (status: number, code: string) => (error: unknown) =>
  error instanceof VarLighterError && error.status === status && error.code === code;

function sample(t: number, key = symbol): Sample {
  const fields: Partial<Sample> = {
    symbol: key, t, aAt: t, bAt: t, aBid0: 100, aAsk0: 101, bBid0: 99, bAsk0: 100,
    aBid1k: 100, aAsk1k: 101, bBid1k: 99, bAsk1k: 100,
  };
  return decodeSampleFromLookup(field => fields[field], { allowSparse: true });
}

async function fixture(t: TestContext) {
  const dir = makeTempDir('dex-history-'), tickStoreFile = join(dir, 'ticks.sqlite');
  const store = openVarLighterStore(join(dir, 'varlighter.sqlite'));
  store.setState(SETTINGS_KEY, {
    revision: 1, global: DEFAULT_GLOBAL, symbols: { [symbol]: DEFAULT_SYMBOL },
    confirmed: [symbol], combos: ['rh|lighter'], pairs: [], auto: [],
  }, T);
  const clock = { now: T };
  const market = {
    symbol: 'BTC', market_id: 1, market_type: 'perp', status: 'active', size_decimals: 4, price_decimals: 2,
    min_base_amount: '0.001', min_quote_amount: '10', taker_fee: '0', mark_price: '100',
  };
  const engine = createVarLighterEngine({
    store, tickStoreFile, now: () => clock.now,
    tickSink: () => ({ post: () => true, async close() {} }),
    fetchImpl: async () => Response.json({ code: 200, order_book_details: [market] }),
    connect: () => ({ readyState: 1, onopen: null, onmessage: null, onclose: null, onerror: null, send() {}, close() {} }),
  });
  t.after(() => { engine.close(); removeTempDir(dir); });
  for (const venue of ['rh', 'lighter'] as const) await engine.refreshCatalog(new AbortController().signal, venue);
  return { store, tickStoreFile, clock, engine, views: engine.views };
}

test('DEX 历史只复用重放结果，跨预热边界和下一样本时重算，读取成交与参数保持原时点', async t => {
  const { store, clock, views } = await fixture(t);
  store.addSamples([sample(T - (1 + DEFAULT_GLOBAL.windowHours) * HOUR), sample(T - 120_001), sample(T - 60_001), sample(T), sample(T + 5)]);
  const closes = t.mock.method(store, 'liveClosed');
  const first = views.symbol(symbol, 1);
  assert.deepEqual(first.points.map(point => [point.t, !!point.gapBefore]), [[T - 120_001, false], [T - 60_001, false], [T, true]]);
  const same = await views.symbolAsync(symbol, '1', '1500');
  assert.strictEqual(same.points, first.points);
  assert.deepEqual(closes.mock.calls.map(call => call.arguments), [[2000], [2000]]);
  clock.now++;
  const advanced = views.symbol(symbol, 1);
  assert.notStrictEqual(advanced.points, first.points);
  clock.now = T + 4;
  assert.strictEqual(views.symbol(symbol, 1).points, advanced.points);
  clock.now++;
  assert.equal((await views.symbolAsync(symbol, 1, 0)).samples, 4);
  const pending = views.arbHistory(symbol, '1', '0');
  views.settings({ revision: 1, global: { slippageBps: 9 } });
  const before = await pending, after = await views.arbHistory(symbol, '1', '0');
  assert.deepEqual(before.points, []);
  assert.equal(before.sampleCount, 4);
  assert.equal(before.configBounds.liveSlippageBps, DEFAULT_GLOBAL.slippageBps);
  assert.equal(after.configBounds.liveSlippageBps, 9);
  assert.throws(() => views.symbol(symbol, 337), fails(400, 'invalid_hours'));
  await assert.rejects(views.symbolAsync(symbol, 1, 1501), fails(400, 'invalid_points'));
  await assert.rejects(views.arbHistory(symbol, '1e0'), fails(400, 'invalid_hours'));
  await assert.rejects(views.arbHistory(symbol, 1, '361'), fails(400, 'invalid_points'));
});

test('DEX 历史两类队列分别限流，同窗请求复用，停服后等待中的窗口不再启动', async t => {
  const { engine, views } = await fixture(t);
  let stopped = false, resume!: () => void;
  const pause = new Promise<void>(resolve => { resume = resolve; });
  const loop = engine.loop({ stopped: () => stopped, pause: () => pause });
  try {
    // 在同一轮内填满两个队列，随即停服，不依赖线程启动速度。
    const queue = (read: (hours: number) => Promise<unknown>, message: string) => {
      const requests = Array.from({ length: 16 }, (_, i) => read(i + 1));
      const duplicate = read(1);
      return Promise.all([
        ...[...requests, duplicate].map(request => assert.rejects(request, { message })),
        assert.rejects(read(17), fails(503, 'history_busy')),
      ]);
    };
    const symbols = queue(hours => views.symbolAsync(symbol, hours), '历史走势加载未完成');
    const arb = queue(hours => views.arbHistory(symbol, hours), '自适应参数演化加载未完成');
    stopped = true;
    resume();
    await Promise.all([symbols, arb]);
  } finally {
    stopped = true;
    resume();
    await loop;
  }
});

test('DEX 三类回测共用一个名额，保留参数校验顺序，录制库未建表时返回 503 并释放名额', async t => {
  const { store, tickStoreFile, views } = await fixture(t);
  store.addSamples([sample(T - HOUR), sample(T), sample(T + 1)]);
  const request = { symbol, hours: 1 };
  await assert.rejects(views.scalpBacktest(scalp), fails(404, 'ticks_unavailable'));
  new DatabaseSync(tickStoreFile).close();
  const pending = views.scalpBacktest(scalp);
  await Promise.all([
    assert.rejects(views.backtest(request), fails(429, 'backtest_busy')),
    assert.rejects(views.arbBacktest(request), fails(429, 'backtest_busy')),
    assert.rejects(views.arbBacktest({ ...request, config: { unexpected: 1 } }), fails(400, 'invalid_params')),
    assert.rejects(views.backtest({ ...request, hours: 0 }), ParamsError),
    assert.rejects(pending, fails(503, 'ticks_unavailable')),
  ]);
  const regular = await views.backtest(request), adaptive = await views.arbBacktest(request);
  for (const result of [regular, adaptive]) {
    assert.deepEqual([result.symbol, result.from, result.to, result.samples], [symbol, T - HOUR, T, 2]);
  }
  assert.equal(regular.adaptiveTrace, undefined);
  assert.ok(Array.isArray(adaptive.adaptiveTrace));
  openTickStore(tickStoreFile).close();
  const retry = await views.scalpBacktest(scalp);
  assert.deepEqual([retry.lead.leg, retry.entropy.leg, retry.from, retry.to], ['binance:NVDAUSDT', 'entropy:NVDA', T - HOUR, T]);
});

test('DEX 失联配对按旧键分页，用样本毫秒、同毫秒逐笔序号及按字节截断后的信号 id 续读', async t => {
  const { store, tickStoreFile, views } = await fixture(t);
  const key = 'var:ETH|rh:ETH', legacy = 'rh:ETH', k = T * TICK_SEQ;
  store.addSamples([sample(T, key), sample(T + 1, key)]);
  const ticks = openTickStore(tickStoreFile);
  try {
    ticks.appendTicks([['rh:ETH', k, 99, 100], ['rh:ETH', k + 1, 100, 101, null, null, T - 5]]);
    const signal: SignalRow = {
      t: T, pair: key, direction: 'a_rich', outcome: 'blocked', reason: '限'.repeat(200),
      deviation: null, baseline: null, entryBps: null, aBid: null, aAsk: null, bBid: null, bAsk: null,
    };
    ticks.appendSignals(Array.from({ length: 900 }, () => signal));
  } finally { ticks.close(); }
  const samples = views.samples(legacy, null, '1');
  assert.deepEqual([samples.symbol, samples.next, samples.firstAt], [key, T, T]);
  const more = views.samples(legacy, samples.next, null);
  assert.deepEqual([more.rows[0][more.columns.indexOf('t')], more.next], [T + 1, null]);
  const first = views.ticks(legacy, 'b', null, 1);
  assert.deepEqual([first.columns, first.rows, first.next], [['t', 'bid', 'ask'], [[T, 99, 100]], k]);
  const second = views.ticks(legacy, 'b', first.next, null);
  assert.deepEqual([second.rows, second.next], [[[T, 100, 101, null, null, T - 5]], null]);
  const signals = views.signals(legacy, null, 1000);
  assert.ok(signals.rows.length > 0 && signals.rows.length < 900);
  assert.equal(signals.next, signals.rows.at(-1)!.id);
  const tail = views.signals(null, signals.next, null);
  assert.equal(tail.next, null);
  assert.deepEqual([...signals.rows, ...tail.rows].map(row => row.id), Array.from({ length: 900 }, (_, i) => i + 1));
});

test('DEX 逐笔读取失败和无数据分开，游标、腿及信号键校验先于打开数据库', async t => {
  const { tickStoreFile, views } = await fixture(t);
  assert.deepEqual(views.ticks(symbol, 'a', 0, 1).rows, []);
  new DatabaseSync(tickStoreFile).close();
  assert.throws(() => views.ticks(symbol, 'c', 0, 1), fails(400, 'invalid_leg'));
  assert.throws(() => views.ticks(symbol, 'b', '1e3', 1), fails(400, 'invalid_after'));
  assert.throws(() => views.signals('bad', 0, 1), fails(400, 'invalid_symbol'));
  assert.throws(() => views.ticks('bad', 'a', 0, 1), fails(503, 'ticks_unavailable'));
  assert.throws(() => views.signals(null, 0, 1), fails(503, 'ticks_unavailable'));
  openTickStore(tickStoreFile).close();
  assert.deepEqual(views.signals(null, 0, 1).rows, []);
});
