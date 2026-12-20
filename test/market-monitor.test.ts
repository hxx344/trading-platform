import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import test, { describe } from 'node:test';
import { makeTempDir, removeTempDir } from './helpers/temp-dir.ts';
import { setTimeout as pause } from 'node:timers/promises';
import { createMarketClient, type MarketClient } from '../src/market/ipc.ts';
import { createMarketServer } from '../src/market/server.ts';
import { createMonitorData } from '../src/market/monitor-data.ts';
import { exchangeError } from '../src/monitor/exchanges.ts';
import { fundingLegStale } from '../src/vendor/exchange-funding-history.mjs';
import { OIL_CANDLE_WINDOW_MS, boundedReply, unwrapMarketRead, type MarketRead } from '../src/monitor/market-contract.ts';
import { OIL_CANDLE_KEY, createOilMonitor } from '../src/monitor/oil.ts';
import { createGoldOilMonitor } from '../src/monitor/goldoil.ts';
import { createHynixMonitor } from '../src/monitor/hynix.ts';
import { CANDLE_KEY, QUOTE_KEY, createAnthropicMonitor } from '../src/monitor/anthropic.ts';
import { createMonitorStore } from '../src/monitor/store.ts';
import { discoverLinearContracts } from '../src/vendor/perpetual-contracts.mjs';
import { ANTHROPIC_LEG_KEYS, createBinanceGate, mergeAnthropicCandleBatch, type AnthropicCandleBatch, type AnthropicCandleStarts, type AnthropicQuote } from '../src/vendor/anthropic-market.mjs';
import { HISTORY_START, OIL_CANDLE_MS } from '../src/vendor/oil-market.mjs';
import { createRemoteMonitor } from '../src/service/remote-monitor.ts';
import { closeMonitor, openMonitor, settleMonitor, stopMonitor } from '../src/service/monitor.ts';
import { parseServiceConfig } from '../src/service/config.ts';
import { createPerpetualMonitor, type PerpetualOptions } from '../src/monitor/perpetual.ts';
import { createPerpetualFeed } from '../src/monitor/perpetual-feed.ts';
import { openSettlementStore } from '../src/monitor/settlement-store.ts';
import { perpetualSource } from '../src/service/fundingbook.ts';
import { perpetualPriceIdentity, type PerpetualMarket, type PerpetualUpdate } from '../src/vendor/perpetual-stream.mjs';
import { fakePerpetualVenues } from './perpetual-fake.ts';
import { fakeAnthropicPrice, fakeAnthropicVenues, fakeVariationalToken } from './monitor-fake.ts';

const quiet = () => {};
const HOUR = 3_600_000, DAY = 24 * HOUR;
async function until(condition: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 5_000;
  while (!await condition()) { assert.ok(Date.now() < deadline, '等待行情服务超时'); await pause(10); }
}
function socketPath(dir: string): string {
  return process.platform === 'win32' ? '\\\\.\\pipe\\tp-monitor-' + randomUUID() : join(dir, 'market.sock');
}

describe('market-monitor', { concurrency: 4 }, () => {
test('三组价差历史从 SQLite 恢复后连续十分钟无新收盘，八条腿都不向交易所重读', async () => {
  let at = Date.UTC(2026, 9, 1, 8, 1);
  const now = () => at, venues = fakeAnthropicVenues({ now });
  const store = createMonitorStore({ file: ':memory:' });
  const settings = { store, now, gate: createBinanceGate(), fetchImpl: venues.fetch, log: quiet };
  const open = () => [createAnthropicMonitor(settings), createOilMonitor(settings), createHynixMonitor(settings)];
  try {
    const cold = open();
    await Promise.all(cold.map(m => m.refreshCandles()));
    const stored = [store.candles(), store.oilCandles(), store.hynixCandles()];
    assert.ok(stored.every(rows => rows.length > 0));
    const restored = open();
    venues.requests.clear();
    for (let min = 0; min < 10; min++) {
      at += 60_000;
      await Promise.all(restored.map(m => m.refreshCandles()));
    }
    assert.deepEqual([...venues.requests], []);
    assert.deepEqual([store.candles(), store.oilCandles(), store.hynixCandles()], stored);
  } finally { store.close(); }
});
async function listen(path: string, options: Parameters<typeof createMonitorData>[0]) {
  const worker = createMarketServer({ monitor: createMonitorData(options) }, 'test-market');
  await new Promise<void>((resolve, reject) => { worker.server.once('error', reject); worker.server.listen(path, resolve); });
  return worker;
}

// v0.80.2 的两个操作均不携带合约名。旧采集端直接保存 binance/legs.binance，展示时除以流通股数。
test('Anthropic 新旧行情和采集协议四种组合：混合窗口只停 Binance 腿，独立重启后从检查点恢复', async () => {
  const step = 900_000, oldShares = 12.7, others = ['xyz', 'io', 'rh'] as const;
  let time = Date.UTC(2026, 10, 23, 12, 0, 5);
  const now = () => time, target = () => Math.floor(time / step) * step;
  const range = (value: number): AnthropicCandleStarts => ({ binance: value, xyz: value, io: value, rh: value });
  const dir = makeTempDir('tp-ant-protocol-'), socket = socketPath(dir);
  const oldStore = createMonitorStore({ file: ':memory:', now }), store = createMonitorStore({ file: join(dir, 'monitor.sqlite'), now });
  const signal = new AbortController().signal;
  const venues = fakeAnthropicVenues({ now, listedAt: range(target() - 3 * step) });
  const oldWorker = createMarketServer({ monitor: {
    async call(op, input) {
      const at = target() - step;
      if (op === 'monitor.anthropic.quote') return { ok: true, value: {
        fetchedAt: new Date(time).toISOString(), errors: {},
        binance: { markPx: fakeAnthropicPrice('binance', time) * oldShares, fundingRate: null, nextFundingTime: null },
        xyz: { markPx: fakeAnthropicPrice('xyz', time), fundingRate: null, oraclePx: null },
        io: { markPx: fakeAnthropicPrice('io', time), fundingRate: null, oraclePx: null },
        rh: { markPx: fakeAnthropicPrice('rh', time), fundingRate: null, indexPx: null },
      } };
      if (op === 'monitor.anthropic.candles') {
        const { starts, ends } = input as { starts: AnthropicCandleStarts; ends: AnthropicCandleStarts };
        const batch: AnthropicCandleBatch = { at: time, legs: {}, through: {}, errors: {} };
        for (const key of ANTHROPIC_LEG_KEYS) if (starts[key] < ends[key]) {
          batch.legs[key] = at >= starts[key] && at < ends[key] ? [[at, fakeAnthropicPrice(key, at) * (key === 'binance' ? oldShares : 1)]] : [];
          batch.through![key] = ends[key];
        }
        return { ok: true, value: batch };
      }
      return { ok: false, error: { name: 'Error', message: '未知公开行情操作' } };
    },
    stream() {},
  } }, 'v0.80.2-fixture');
  await new Promise<void>((resolve, reject) => { oldWorker.server.once('error', reject); oldWorker.server.listen(socket, resolve); });
  let worker = oldWorker;
  const conn = createMarketClient(socket);
  const start = () => createAnthropicMonitor({ store, now, log: quiet, readers: createRemoteMonitor(conn, now).rounds });
  let monitor = start();
  async function oldRound() {
    const at = target() - step;
    const q = unwrapMarketRead(await conn.call<MarketRead<AnthropicQuote>>('monitor.anthropic.quote', null, signal));
    const b = unwrapMarketRead(await conn.call<MarketRead<AnthropicCandleBatch>>('monitor.anthropic.candles', { starts: range(at), ends: range(target()), at: time }, signal));
    oldStore.writeState(QUOTE_KEY, q);
    const data = mergeAnthropicCandleBatch(null, b).data;
    oldStore.writeCandles({ rows: data, cutoff: 0 });
    for (const key of others) {
      assert.equal(q[key]?.markPx, fakeAnthropicPrice(key, time));
      assert.equal(data.at(-1)?.[key], fakeAnthropicPrice(key, at));
    }
    return { q, b, candle: oldStore.candles().at(-1)!.binance };
  }
  async function newRound() {
    await Promise.all([monitor.refreshQuote(), monitor.refreshCandles()]);
    const q = monitor.quote()!, candles = monitor.candles(null)!;
    for (const key of others) {
      assert.equal(q[key]?.markPx, fakeAnthropicPrice(key, time));
      assert.equal(candles.data.at(-1)?.[key], fakeAnthropicPrice(key, target() - step));
    }
    return { q, candle: store.candles().at(-1)!.binance,
      through: (store.readState(CANDLE_KEY)!.value as { coverage: Record<string, { through: number }> }).coverage.binance.through };
  }
  try {
    const oldOld = await oldRound();
    assert.equal(oldOld.q.binanceSymbol, undefined);
    assert.ok(Math.abs(oldOld.q.binance!.markPx / oldShares - fakeAnthropicPrice('binance', time)) < 1e-9);
    assert.ok(Math.abs(oldOld.candle! / oldShares - fakeAnthropicPrice('binance', target() - step)) < 1e-9);
    const oldMarket = await newRound();
    assert.deepEqual([oldMarket.q.binance, oldMarket.candle, oldMarket.through], [null, null, 0]);
    assert.match(oldMarket.q.errors.binance!, /等待其更新/);

    worker.close(); await until(() => !conn.epoch());
    assert.equal(monitor.quote()!.status, 'snapshot');
    time += step;
    worker = await listen(socket, { fetchImpl: venues.fetch, now, log: quiet });
    const oldCollector = await oldRound();
    assert.deepEqual([oldCollector.q.binance, oldCollector.b.legs.binance, oldCollector.b.through?.binance, oldCollector.candle], [null, undefined, undefined, null]);
    assert.equal(oldCollector.q.errors.binance, oldCollector.b.errors.binance);
    assert.match(oldCollector.q.errors.binance!, /采集端须更新/);
    assert.equal((oldStore.readState(QUOTE_KEY)!.value as AnthropicQuote).binance, null);
    assert.equal(venues.requests.get('candles:binance') ?? 0, 0, '旧采集请求不会触发 Binance 回补');

    const newNew = await newRound();
    assert.equal(newNew.q.binance?.markPx, fakeAnthropicPrice('binance', time));
    assert.equal(newNew.candle, fakeAnthropicPrice('binance', target() - step));
    assert.equal(newNew.through, target());
    const committed = store.candles();
    assert.equal(committed.find(row => row.time === target() - 2 * step)!.binance, fakeAnthropicPrice('binance', target() - 2 * step), '混合窗口缺失的每股收盘已补齐');
    monitor.stop(); monitor = start();
    assert.equal(monitor.quote()!.status, 'snapshot');
    await newRound();
    assert.deepEqual(store.candles(), committed, '采集端重启保留原单位和行数');
    time += step;
    const rolledBack = await oldRound();
    assert.equal(rolledBack.candle, null, '旧协议在新版采集离开后继续受保护');
  } finally {
    monitor.stop(); conn.close(); worker.close(); oldStore.close(); store.close(); removeTempDir(dir);
  }
});

test('独立行情经本机套接字整轮回补；各腿原时间、落盘检查点以及 Var 私有会话留在正确一侧', async () => {
  const at = Date.UTC(2026, 9, 1, 9, 0, 5), now = () => at;
  const venues = fakeAnthropicVenues({ now, listedAt: { brent: Date.UTC(2026, 3, 1, 9), wti: Date.UTC(2026, 3, 1, 9), skhy: Date.UTC(2026, 6, 10, 15), skhx: Date.UTC(2026, 6, 10, 15) } }), dir = makeTempDir('tp-market-rounds-'), socket = socketPath(dir);
  let publicFailure: 'none' | 'python' | 'challenge' | 'timeout' = 'none';
  const publicVar: string[] = [], privateVar: string[] = [], attemptedLocal: string[] = [];
  const worker = await listen(socket, { fetchImpl: venues.fetch, now, log: quiet, WebSocketImpl: venues.WebSocket,
    variationalFetch: async (url, init) => {
      publicVar.push(url); assert.equal(new Headers(init.headers).has('cookie'), false);
      if (publicFailure === 'python') throw Object.assign(new Error(), { code: 'VARIATIONAL_PYTHON_MISSING' });
      if (publicFailure === 'challenge') return new Response('upstream-body-not-for-display', { status: 403 });
      if (publicFailure === 'timeout') throw new DOMException('upstream-body-not-for-display', 'TimeoutError');
      return venues.variationalFetch(url, init);
    } });
  const conn = createMarketClient(socket), sent: { op: string; input: unknown }[] = [];
  const client: MarketClient = { ...conn, call<T>(op: string, input: unknown, signal?: AbortSignal) { sent.push({ op, input }); return conn.call<T>(op, input, signal); } };
  const config = parseServiceConfig({ secretsFile: '/secrets', monitor: { oil: {}, hynix: {}, anthropic: {} } }).monitor!;
  const options = { marketClient: client, now, log: quiet, fetchImpl: async (url: string) => { attemptedLocal.push(url); throw Error('unexpected executor fetch'); },
    variationalFetch: (url: string, init: RequestInit) => { privateVar.push(url); assert.ok(new Headers(init.headers).has('cookie')); return venues.variationalFetch(url, init); } };
  let runtime = openMonitor(config, dir, options);
  try {
    await Promise.all([runtime.anthropic!.refreshQuote(), runtime.oil!.refreshQuote(), runtime.hynix!.refreshQuote(),
      runtime.anthropic!.refreshCandles(), runtime.oil!.refreshCandles(), runtime.hynix!.refreshCandles(), runtime.oil!.refreshFunding(), runtime.hynix!.refreshFunding()]);
    for (const market of ['anthropic', 'oil', 'hynix'] as const) {
      assert.equal(runtime[market]!.quote()?.status, 'live', market);
      assert.equal(runtime[market]!.candles(null)?.status, 'live', market);
    }
    assert.ok(runtime.oil!.funding()!.coverage.rows > 1000);
    assert.ok(runtime.hynix!.funding()!.coverage.rows > 1000);
    assert.equal((await runtime.exchanges!.quote('hynix', 'hyperliquid')).exchange, 'hyperliquid');
    assert.equal((await runtime.exchanges!.fundingHistory('hynix', 'gate')).left.symbol, 'SKHY_USDT');
    const first = sent.find(item => item.op === 'monitor.anthropic.ANTUSDT.candles');
    assert.ok(first);
    const expected = runtime.anthropic!.candles(null)!.metadata.fetchedAt;
    stopMonitor(runtime); closeMonitor(runtime);
    runtime = openMonitor(config, dir, options);
    assert.deepEqual([runtime.anthropic!.candles(null)?.status, runtime.anthropic!.candles(null)?.metadata.fetchedAt], ['snapshot', expected]);
    await runtime.anthropic!.refreshCandles();
    assert.equal(sent.filter(item => item.op === first.op).at(-1), first, '从已核实的收盘区间恢复，重启不重读');
    assert.equal(runtime.anthropic!.candles(null)?.metadata.fetchedAt, expected, '命中缓存保留采集时间');

    const token = fakeVariationalToken(at + DAY);
    await runtime.variational!.update({ token, revision: 0 });
    const quote = await runtime.exchanges!.quote('oil', 'variational');
    assert.equal(quote.exchange, 'variational'); assert.ok(quote.left.fundingRate);
    assert.ok(publicVar.every(url => url.includes('/funding/')) && publicVar.length === 2);
    assert.ok(privateVar.some(url => url.includes('/quotes/indicative')));
    assert.ok(!JSON.stringify(sent).includes(token));
    assert.deepEqual(attemptedLocal, []);
    const comparison = createRemoteMonitor(conn, now).comparison;
    for (const [failure, reason] of [['python', /Python 3/], ['challenge', /被拦截/], ['timeout', /请求超时/]] as const) {
      publicFailure = failure;
      await assert.rejects(comparison.variationalFunding(new AbortController().signal), (error: Error & { blocked?: boolean; variational?: boolean }) => {
        assert.equal(error.variational, true); assert.equal(error.blocked, failure === 'challenge'); assert.match(exchangeError(error), reason);
        assert.ok(!error.message.includes('upstream-body')); return true;
      });
    }
    await Promise.all([runtime.oil!.refreshQuote(), runtime.hynix!.refreshQuote(), runtime.anthropic!.refreshQuote()]);
    assert.equal(runtime.oil!.quote()?.status, 'live');
    const liveRow = await runtime.exchanges!.quote('hynix', 'hyperliquid');
    assert.ok(liveRow.left.fundingRate); const callsBeforeOutage = sent.length;
    worker.close(); await until(() => !conn.epoch());
    const held = await runtime.exchanges!.quote('hynix', 'hyperliquid');
    assert.deepEqual([held.status, held.left.price, held.right.price, held.fetchedAt, held.fundingFetchedAt, held.left.fundingRate, held.right.fundingRate],
      ['snapshot', liveRow.left.price, liveRow.right.price, liveRow.fetchedAt, null, null, null]);
    assert.equal(sent.length, callsBeforeOutage, '缓存中已有 live 行，断开后立即从执行端持久化报价生成快照');
    for (const market of ['anthropic', 'oil', 'hynix'] as const) assert.equal(runtime[market]!.quote()?.status, 'snapshot');
  } finally {
    stopMonitor(runtime); closeMonitor(runtime); conn.close(); worker.close(); removeTempDir(dir);
  }
});

test('对比面板和双腿共用执行端原始结算，双进程重启保留采集时间，Special 只被对比口径接受', async () => {
  const nextSettlement = Date.UTC(2026, 10, 15, 12);
  let at = nextSettlement - 3.5 * HOUR, specialAt = 0;
  const now = () => at, dir = makeTempDir('tp-funding-ipc-'), venues = fakeAnthropicVenues({ now });
  const reads: { symbol: string; from: number; to: number }[] = [];
  const fetchImpl = async (href: string, init: RequestInit) => {
    const url = new URL(href), reply = await venues.fetch(href, init);
    if (url.pathname === '/fapi/v1/fundingRate') {
      const symbol = url.searchParams.get('symbol')!, from = Number(url.searchParams.get('startTime')), to = Number(url.searchParams.get('endTime'));
      reads.push({ symbol, from, to });
      if (symbol === 'BZUSDT' && specialAt >= from && specialAt <= to && reply.ok) {
        const rows = await reply.json() as { fundingTime: number }[];
        return Response.json([...rows, { symbol, fundingTime: specialAt, fundingRate: '0.005', rateType: 'Special' }].sort((a, b) => a.fundingTime - b.fundingTime));
      }
    }
    return reply;
  };
  const config = parseServiceConfig({ secretsFile: '/secrets', monitor: { oil: {}, hynix: {} } }).monitor!;
  async function start() {
    const socket = socketPath(dir), worker = await listen(socket, { now, fetchImpl, log: quiet }), client = createMarketClient(socket);
    const runtime = openMonitor(config, dir, { now, marketClient: client, log: quiet, fetchImpl: async () => { throw Error('unexpected executor fetch'); } });
    return { runtime, end() { stopMonitor(runtime); closeMonitor(runtime); client.close(); worker.close(); } };
  }
  let app = await start();
  try {
    const oil = await app.runtime.exchanges!.fundingHistory('oil', 'binance');
    const from = oil.left.coverage!.from;
    assert.equal(oil.rows[0]!.time % (4 * HOUR), 7);
    reads.length = 0;
    await app.runtime.oil!.refreshFunding();
    assert.equal(app.runtime.oil!.funding()!.rows.at(-1)!.time, oil.rows[0]!.time - 7);
    assert.ok(reads.length && reads.every(read => read.to < from), '原油仅补面板范围之前的区间');
    for (let i = 0; i < 3; i++) await app.runtime.hynix!.refreshFunding();
    const before = venues.requests.get('settled:skhy');
    const hynix = await app.runtime.exchanges!.fundingHistory('hynix', 'hyperliquid');
    assert.equal(hynix.rows[0]!.time % HOUR, 3);
    assert.equal(venues.requests.get('settled:skhy'), before, '海力士已读完，面板直接读取原始时刻');
    app.end(); app = await start(); reads.length = 0;
    for (let poll = 0; poll < 3; poll++) {
      at += 5 * 60_000;
      const cached = await app.runtime.exchanges!.fundingHistory('oil', 'binance');
      assert.equal(cached.fetchedAt, oil.fetchedAt); assert.deepEqual(cached.left.coverage, oil.left.coverage);
      assert.equal(fundingLegStale(cached.left, at), false);
      assert.equal(fundingLegStale(cached.left, nextSettlement + 11 * 60_000), true);
      assert.equal(reads.length, 0, '08:35、08:40、08:45 两腿都已有 08:00 结算');
    }
    const kept = app.runtime.oil!.funding()!;
    specialAt = at + HOUR + 17; at = nextSettlement + 60_000;
    const next = await app.runtime.exchanges!.fundingHistory('oil', 'binance');
    assert.equal(next.rows.find(row => row.time === specialAt)!.leftRate, .005);
    assert.deepEqual([next.rows[0]!.time, reads.length, Date.parse(next.fetchedAt)], [nextSettlement + 7, 2, at]);
    assert.ok(reads.every(read => read.from > Date.parse(oil.fetchedAt)), '面板只读取原始缺失尾段');
    reads.length = 0;
    await app.runtime.oil!.refreshFunding();
    assert.deepEqual([app.runtime.oil!.funding()!.status, app.runtime.oil!.funding()!.fetchedAt, reads], ['snapshot', kept.fetchedAt, []]);
  } finally { app.end(); removeTempDir(dir); }
});

test('Var 公开资金费在真实 IPC 调用中直到执行端 10 秒截止才中止，比较行保留超时原因和公开价格', async () => {
  const venues = fakeAnthropicVenues(), dir = makeTempDir('tp-market-var-deadline-'), socket = socketPath(dir);
  let started = 0, aborted = 0;
  const worker = await listen(socket, { log: quiet, fetchImpl: venues.fetch, variationalFetch: async (_url, init) => {
    started++;
    const signal = init.signal!;
    return new Promise<Response>((_resolve, reject) => {
      signal.addEventListener('abort', () => { aborted++; reject(signal.reason); }, { once: true });
    });
  } });
  const client = createMarketClient(socket), config = parseServiceConfig({ secretsFile: '/secrets', monitor: { oil: {} } }).monitor!;
  const runtime = openMonitor(config, dir, { marketClient: client, log: quiet });
  try {
    await until(() => !!client.epoch());
    const quote = await runtime.exchanges!.quote('oil', 'variational');
    assert.ok(quote.left.price > 0 && quote.right.price > 0);
    assert.equal(quote.left.fundingRate, null);
    assert.match(quote.fundingError, /Variational 请求超时/);
    await until(() => aborted === 2);
    assert.equal(started, 2);
  } finally { stopMonitor(runtime); closeMonitor(runtime); client.close(); worker.close(); removeTempDir(dir); }
});

function controlledBooks(now: () => number) {
  const sockets: Socket[] = [], markets: PerpetualMarket[] = [{ id: 'binance:BZUSDT', exchange: 'binance', symbol: 'BZUSDT', base: 'BZ', quoteCurrency: 'USDT' }];
  class Socket {
    url: string; readyState = 0; listeners = new Map<string, ((event: { data: unknown }) => void)[]>();
    constructor(url: string) { this.url = url; sockets.push(this); queueMicrotask(() => { if (!this.readyState) { this.readyState = 1; this.emit('open'); } }); }
    addEventListener(type: string, fn: (event: { data: unknown }) => void) { this.listeners.set(type, [...this.listeners.get(type) ?? [], fn]); }
    emit(type: string, data?: string) { for (const fn of this.listeners.get(type) ?? []) fn({ data }); }
    send() {}
    close() { this.readyState = 3; }
    drop() { this.close(); this.emit('close'); }
    tick(fields: Partial<PerpetualUpdate>) { this.emit('message', JSON.stringify({ ...markets[0], ...fields })); }
  }
  const options: PerpetualOptions = { now, exchanges: [{ id: 'binance', name: 'Binance', kind: 'cex' }],
    discover: async () => markets, subscriptions: (_exchange, markets) => ['book', 'ticker'].map(id => ({ url: 'wss://' + id + '.test/ws', markets })),
    parse: (_exchange, value) => [value as PerpetualUpdate], control: () => null, WebSocketImpl: Socket, retryMs: 15, observationIntervalMs: 0,
    quality: { fundamentals: { refresh: async () => ({}), get: () => null, describe: base => ({ base, coinId: null, status: 'unmapped', reason: null }) }, positioningFetch: async () => null },
  };
  return { options, markets, sockets, active: (type: string) => sockets.filter(s => s.url.includes(type) && s.readyState === 1).at(-1) };
}

test('费率连接断开即撤下自动规则信号，原盘口、无来源时间和旧费率不能在重连时恢复', async () => {
  let time = Date.now();
  const now = () => time, venue = controlledBooks(now);
  const collector = createPerpetualMonitor({ ...venue.options, log: quiet });
  const read = () => collector.fundingQuote('binance', 'BZUSDT');
  try {
    collector.start();
    await until(() => !!venue.active('book') && !!venue.active('ticker'));
    venue.active('book')!.tick({ bid: 74, ask: 75, sourceTime: time });
    venue.active('ticker')!.tick({ fundingRate: 0.0002 });
    assert.equal(read(), undefined);
    time += 100;
    venue.active('ticker')!.tick({ fundingRate: 0.0002, sourceTime: time });
    assert.equal(read()?.fundingRate, 0.0002);
    venue.active('ticker')!.drop();
    assert.equal(read(), undefined);
    await until(() => !!venue.active('ticker'));
    venue.active('book')!.tick({ bid: 74, ask: 75, sourceTime: ++time });
    assert.equal(read(), undefined);
    venue.active('ticker')!.tick({ fundingRate: 0.0003, sourceTime: ++time });
    assert.equal(read()?.fundingRate, 0.0003);
    venue.active('ticker')!.tick({ fundingRate: 0.0004, sourceTime: time + 3_000 });
    assert.equal(read(), undefined);
  } finally { await collector.stop(); }
});

test('批量发布前费率先被置空再断线，已发布费率必须立即失效', async () => {
  let time = Date.now();
  const venue = controlledBooks(() => time);
  const collector = createPerpetualMonitor({ ...venue.options, observationIntervalMs: 120, log: quiet });
  const read = () => collector.fundingQuote('binance', 'BZUSDT');
  try {
    collector.start();
    await until(() => !!venue.active('book') && !!venue.active('ticker'));
    const ticker = venue.active('ticker')!;
    venue.active('book')!.tick({ bid: 74, ask: 75, sourceTime: time });
    ticker.tick({ fundingRate: 0.001, sourceTime: time });
    await until(() => read()?.fundingRate === 0.001);
    ticker.tick({ fundingRate: null, sourceTime: ++time });
    ticker.drop();
    assert.equal(collector.snapshot().quotes[0]?.fundingRate, 0.001, '下一批还未发布');
    assert.equal(collector.book('binance', 'BZUSDT')?.bid, 74);
    assert.equal(read(), undefined);
  } finally { await collector.stop(); }
});

test('行情服务丢失/恢复、单个盘口连接丢失、迟到或缺源时间行情均不能续鲜；历史读验证目录身份', async () => {
  let time = Date.now();
  const now = () => time, venue = controlledBooks(now), dir = makeTempDir('tp-market-feed-'), path = socketPath(dir);
  venue.markets[0] = { ...venue.markets[0]!, listedAt: time - 90 * DAY };
  const publicReads: string[] = [];
  const fetchImpl = async (url: string) => {
    publicReads.push(url); const u = new URL(url);
    const t = Number(u.searchParams.get('startTime'));
    if (u.pathname.endsWith('/fundingRate')) return Response.json([{ symbol: 'BZUSDT', fundingTime: t, fundingRate: '0.0003' }]);
    if (u.pathname.endsWith('/klines')) return Response.json([[t, '0', '0', '0', '74.1', '0', t + HOUR - 1]]);
    throw Error('unexpected public request');
  };
  const source = { now, log: quiet, fetchImpl, perpetual: venue.options };
  let daemon = await listen(path, source);
  const client = createMarketClient(path);
  const config = parseServiceConfig({ secretsFile: '/secrets', monitor: { perpetual: {} } }).monitor!;
  const runtime = openMonitor(config, dir, { marketClient: client, now, log: quiet, perpetualOptions: { discover: async () => { assert.fail('executor discovery'); } } });
  const collector = runtime.perpetual!, book = () => collector.book('binance', 'BZUSDT');
  try {
    collector.start();
    await until(() => !!venue.active('book') && !!venue.active('ticker'));
    const original = venue.active('book')!, originalAt = time - 2_000;
    original.tick({ bid: 74, ask: 75, sourceTime: originalAt });
    await until(() => book() !== null);
    assert.equal(book()!.at, originalAt);
    venue.active('ticker')!.tick({ fundingRate: 0.0002, sourceTime: time });
    await until(() => collector.snapshot().quotes[0]?.fundingRate === 0.0002);
    const rate = () => collector.fundingQuote('binance', 'BZUSDT');
    assert.equal(rate()?.fundingRate, 0.0002);
    venue.active('ticker')!.drop();
    await until(() => !rate());
    assert.equal(book()!.at, originalAt);
    await until(() => !!venue.active('ticker'));
    assert.equal(rate(), undefined);
    venue.active('ticker')!.tick({ fundingRate: 0.0003, sourceTime: ++time });
    await until(() => rate()?.fundingRate === 0.0003);
    assert.equal(book()!.at, originalAt);
    original.drop();
    await until(() => book() === null);
    assert.ok(venue.active('ticker'), '同一所的另一条连接仍在线');
    const planner = perpetualSource(() => collector)()!;
    assert.deepEqual(planner.quotes().map(q => [q.bid, q.ask]), [[null, null]], '资金费组合立即撤下仍在时效内的断线盘口');
    await until(() => !!venue.active('book'));
    original.tick({ bid: 200, ask: 201, sourceTime: time });
    venue.active('book')!.tick({ bid: 74.2, sourceTime: time });
    await until(() => collector.snapshot().quotes[0]?.bid === 74.2);
    assert.equal(book(), null, '另一边未重新确认');
    venue.active('book')!.tick({ ask: 75.2, sourceTime: time });
    await until(() => book()?.bid === 74.2);

    const remote = createRemoteMonitor(client, now).perpetual, from = Math.floor((time - 2 * HOUR) / HOUR) * HOUR;
    const market = venue.markets[0]!;
    const range = { from, to: from + HOUR }, signal = new AbortController().signal;
    assert.deepEqual(await planner.funding('binance', 'BZUSDT', range, signal), [{ time: from, rate: 0.0003 }]);
    assert.deepEqual(await planner.price('binance', 'BZUSDT', range, signal), [{ time: range.to, close: 74.1 }]);
    const count = publicReads.length;
    await assert.rejects(remote.price({ ...market, multiplier: 6 }, { from, to: from + HOUR }), /身份/);
    for (const kind of ['price', 'funding'] as const) {
      await assert.rejects(remote[kind]({ ...market, listedAt: time - 80 * DAY }, range), /身份/);
    }
    assert.equal(publicReads.length, count, '身份错误不会发出上游读');

    daemon.close(); await until(() => !client.epoch() && !book());
    assert.deepEqual(planner.quotes(), []);
    time += 4_000;
    daemon = await listen(path, source); await until(() => !!client.epoch() && !!venue.active('book'));
    const replacement = venue.active('book')!;
    replacement.tick({ bid: 71, ask: 72, sourceTime: originalAt });
    await until(() => collector.snapshot().quotes[0]?.bid === 71);
    assert.equal(book(), null, '断连前旧数据即使新进程收到也不可用');
    replacement.tick({ bid: 72, ask: 73, sourceTime: null });
    await until(() => collector.snapshot().quotes[0]?.bid === 72);
    assert.equal(book(), null, '没有原始时间的公开行情仅供展示');
    replacement.tick({ bid: 75, ask: 76, sourceTime: time });
    await until(() => book()?.bid === 75);
    assert.equal(book()!.at, time);
    collector.stop(); await until(() => !venue.active('book') && !venue.active('ticker'));
  } finally {
    stopMonitor(runtime); await settleMonitor(runtime); closeMonitor(runtime); client.close(); daemon.close();
    removeTempDir(dir);
  }
});

test('资金费组合直连采集器：目录、标记价和两边盘口时效、历史请求限速、单读者取消与停服重启', async t => {
  let time = Date.UTC(2026, 11, 1, 12), hold = false;
  const now = () => time, venue = controlledBooks(now);
  const range = { from: time - 2 * HOUR, to: time - HOUR };
  const reads = new Map<string, number[]>(), pending: AbortSignal[] = [];
  const fetchImpl = async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    const times = reads.get(path) ?? [];
    times.push(performance.now()); reads.set(path, times);
    if (hold) {
      const life = init.signal!;
      pending.push(life);
      return new Promise<Response>((_, reject) => life.addEventListener('abort', () => reject(life.reason), { once: true }));
    }
    if (path.endsWith('/fundingRate')) {
      const row = { symbol: 'BZUSDT', fundingTime: range.from + 3, fundingRate: '-0.0001' };
      return Response.json([row, row]);
    }
    if (path.endsWith('/klines')) {
      const row = [range.from, '1', '1', '1', '74.1', '0', range.to - 1];
      return Response.json([row, row]);
    }
    throw Error('offline');
  };
  const collector = createPerpetualMonitor({ ...venue.options, fetchImpl, now, staleAfterMs: 3_000, log: quiet });
  t.after(async () => { collector.stop(); await collector.settled(); });
  const source = perpetualSource(() => collector)()!, signal = new AbortController().signal;
  const read = (kind: 'funding' | 'price', s = signal, symbol = 'BZUSDT') => source[kind]('binance', symbol, range, s);
  assert.deepEqual(source.quotes(), []);
  for (const kind of ['funding', 'price'] as const) assert.throws(() => read(kind), /采集未运行/);
  collector.start();
  await until(() => !!venue.active('book') && !!venue.active('ticker'));
  for (const kind of ['funding', 'price'] as const) assert.throws(() => read(kind, signal, 'UNKNOWN'), /目录/);
  const book = venue.active('book')!, ticker = venue.active('ticker')!;
  book.tick({ bid: 72, ask: 74, sourceTime: time });
  ticker.tick({ mark: 75, last: 99, sourceTime: time });
  const prices = () => { const q = source.quotes()[0]; return q && [q.mark, q.bid, q.ask, q.last]; };
  await until(() => prices()?.[0] === 75 && prices()?.[1] === 72);
  assert.deepEqual(prices(), [75, 72, 74, null]);
  time += 3_001;
  assert.deepEqual(prices(), [null, null, null, null]);
  book.tick({ bid: 73, ask: 75, sourceTime: time });
  await until(() => prices()?.[1] === 73);
  assert.deepEqual(prices(), [null, 73, 75, null]);
  time += 3_001;
  ticker.tick({ mark: 76, sourceTime: time });
  await until(() => prices()?.[0] === 76);
  assert.deepEqual(prices(), [76, null, null, null]);
  time -= 10_000;
  assert.deepEqual(prices(), [null, null, null, null], '来源时刻落在未来');
  time += 10_000;
  for (const kind of ['funding', 'price'] as const) {
    const replies = await Promise.all([read(kind), read(kind), read(kind)]);
    for (const reply of replies) assert.deepEqual(reply, kind === 'price' ? [{ time: range.to, close: 74.1 }] : [{ time: range.from + 3, rate: -0.0001 }]);
    const starts = reads.get('/fapi/v1/' + (kind === 'price' ? 'klines' : 'fundingRate'))!;
    assert.equal(starts.length, 3);
    assert.ok(starts.slice(1).every((at, i) => at - starts[i]! >= 330), '同一读取器并发请求仍按 350 ms 错开');
  }
  const caller = new AbortController();
  hold = true;
  const cancelled = assert.rejects(read('funding', caller.signal), { name: 'AbortError' });
  const stopped = assert.rejects(read('price'), { name: 'AbortError' });
  await until(() => pending.length === 2);
  caller.abort();
  assert.equal(pending.filter(s => s.aborted).length, 1);
  await cancelled;
  collector.stop();
  assert.ok(pending.every(s => s.aborted));
  await stopped;
  assert.deepEqual(source.quotes(), []);
  hold = false;
  venue.markets[0] = { ...venue.markets[0]!, id: 'binance:CLUSDT', symbol: 'CLUSDT', base: 'CL' };
  collector.start();
  await until(() => !!venue.active('book'));
  for (const kind of ['funding', 'price'] as const) assert.throws(() => read(kind), /目录/);
  assert.deepEqual(await read('price', signal, 'CLUSDT'), [{ time: range.to, close: 74.1 }]);
});

for (const change of ['倍率', '上市日'] as const) test(`资金费组合在途历史读跨过同名合约${change}换代时拒绝旧结果，新目录可以续读`, async t => {
  const now = () => Date.UTC(2026, 11, 1, 12), venue = controlledBooks(now);
  const listed = now() - 90 * DAY;
  venue.markets[0] = { ...venue.markets[0]!, listedAt: listed };
  const range = { from: now() - 2 * HOUR, to: now() - HOUR };
  let release!: () => void, requests = 0;
  const held = new Promise<void>(resolve => { release = resolve; });
  const fetchImpl = async (url: string) => {
    requests++;
    await held;
    return new URL(url).pathname.endsWith('/fundingRate')
      ? Response.json([{ symbol: 'BZUSDT', fundingTime: range.from + 1, fundingRate: '-0.0001' }])
      : Response.json([[range.from, '1', '1', '1', '74.1', '0', range.to - 1]]);
  };
  const collector = createPerpetualMonitor({ ...venue.options, fetchImpl, now, discoveryIntervalMs: 40, log: quiet });
  t.after(async () => { release(); collector.stop(); await collector.settled(); });
  collector.start();
  await until(() => !!venue.active('book'));
  const source = perpetualSource(() => collector)()!, signal = new AbortController().signal, initial = venue.active('book');
  initial!.tick({ bid: 74, ask: 75, sourceTime: now() });
  await until(() => source.quotes().some(quote => quote.bid === 74));
  const oldIdentity = source.contract!('binance', 'BZUSDT')!.identity;
  const rejected = Promise.allSettled([source.funding('binance', 'BZUSDT', range, signal, oldIdentity), source.price('binance', 'BZUSDT', range, signal, oldIdentity)]);
  await until(() => requests === 2);
  venue.markets[0] = { ...venue.markets[0]!, ...(change === '倍率' ? { multiplier: 10 } : { listedAt: listed + DAY }) };
  await until(() => !!venue.active('book') && venue.active('book') !== initial);
  release();
  for (const reply of await rejected) {
    assert.equal(reply.status, 'rejected');
    assert.match(String(reply.reason), /合约目录已变化/);
  }
  const newIdentity = source.contract!('binance', 'BZUSDT')!.identity;
  if (change === '倍率') assert.notEqual(oldIdentity, newIdentity);
  else assert.equal(newIdentity, oldIdentity, '交易条款相同，单独校验上市时刻');
  await until(() => !source.quotes().some(quote => quote.bid === 74));
  for (const kind of ['price', 'funding'] as const) assert.throws(() => source[kind]('binance', 'BZUSDT', range, signal, oldIdentity, listed), /合约目录已变化/);
  assert.equal(requests, 2, '排队前已换代的读取不能送出');
  assert.deepEqual(await source.funding('binance', 'BZUSDT', range, signal, newIdentity), [{ time: range.from + 1, rate: -0.0001 }]);
  assert.deepEqual(await source.price('binance', 'BZUSDT', range, signal, newIdentity), [{ time: range.to, close: change === '倍率' ? 74.1 / 10 : 74.1 }]);
});

test('Lighter 同名换 marketId 撤下旧盘标记，等新订阅给出自己的报价', async t => {
  const now = () => Date.UTC(2026, 11, 1, 12), venue = controlledBooks(now);
  venue.markets[0] = { exchange: 'lighter', id: 'lighter:BTC', symbol: 'BTC', base: 'BTC', quoteCurrency: 'USDC', marketId: 1 };
  const collector = createPerpetualMonitor({ ...venue.options, exchanges: [{ id: 'lighter', name: 'Lighter', kind: 'dex' }], discoveryIntervalMs: 40, log: quiet });
  t.after(async () => { collector.stop(); await collector.settled(); });
  collector.start(); await until(() => !!venue.active('ticker'));
  const planner = perpetualSource(() => collector)()!, old = venue.active('ticker')!;
  old.tick({ mark: 100_000, sourceTime: now() });
  await until(() => planner.quotes().some(q => q.mark === 100_000));
  const original = planner.contract!('lighter', 'BTC')!.identity;
  venue.markets[0] = { ...venue.markets[0], marketId: 2 };
  await until(() => !!venue.active('ticker') && venue.active('ticker') !== old);
  const next = planner.contract!('lighter', 'BTC')!.identity;
  assert.notEqual(next, original); assert.deepEqual(planner.quotes(), []);
  old.tick({ mark: 100_000, sourceTime: now() });
  venue.active('ticker')!.tick({ mark: 90_000, sourceTime: now() });
  await until(() => planner.quotes().some(q => q.historyIdentity === next && q.mark === 90_000));
});

test('独立行情进程在应答前重新核对上市日，原请求失效后新盘可读', async t => {
  const now = () => Date.UTC(2026, 11, 1, 12), venue = controlledBooks(now);
  const old = { ...venue.markets[0]!, listedAt: now() - 90 * DAY }, range = { from: now() - 2 * HOUR, to: now() - HOUR };
  venue.markets[0] = old;
  let release!: () => void, pending = 0;
  const held = new Promise<void>(resolve => { release = resolve; });
  const dir = makeTempDir('tp-market-listing-'), path = socketPath(dir);
  const daemon = await listen(path, { now, log: quiet, perpetual: { ...venue.options, discoveryIntervalMs: 40 }, fetchImpl: async url => {
    pending++; await held;
    return new URL(url).pathname.endsWith('/fundingRate') ? Response.json([{ symbol: old.symbol, fundingTime: range.from, fundingRate: '0.0001' }])
      : Response.json([[range.from, '1', '1', '1', '1', '0', range.to - 1]]);
  } });
  const client = createMarketClient(path), remote = createRemoteMonitor(client, now).perpetual;
  const stop = client.stream('monitor.perpetual.quotes', null, { data() {}, down() {} });
  t.after(() => { release(); stop(); client.close(); daemon.close(); removeTempDir(dir); });
  await until(() => !!venue.active('book'));
  const initial = venue.active('book');
  const reads = Promise.allSettled([remote.price(old, range), remote.funding(old, range)]);
  await until(() => pending === 2);
  venue.markets[0] = { ...old, listedAt: old.listedAt + DAY };
  await until(() => !!venue.active('book') && venue.active('book') !== initial);
  release();
  for (const row of await reads) { assert.equal(row.status, 'rejected'); assert.match(String(row.reason), /身份已变化/); }
  assert.deepEqual(await remote.price(venue.markets[0]!, range), [{ time: range.to, close: 1 }]);
  assert.deepEqual(await remote.funding(venue.markets[0]!, range), [{ time: range.from, rate: 0.0001 }]);
});

test('资金费归档 IPC 断开后撤回全市场统计，Bitget 产品目录收齐后恢复', async t => {
  const now = Date.now, venue = controlledBooks(now), dir = makeTempDir('tp-funding-catalog-'), path = socketPath(dir);
  const first = { ...venue.markets[0]!, exchange: 'bitget', id: 'bitget:BZUSDT' };
  venue.markets[0] = first;
  const exchanges = [{ id: 'bitget', name: 'Bitget', kind: 'cex' as const }];
  const source = { now, log: quiet, perpetual: { ...venue.options, exchanges, discoveryIntervalMs: 50 },
    fetchImpl: async () => Response.json({ code: '00000', data: [] }) };
  let daemon = await listen(path, source);
  const client = createMarketClient(path), remote = createRemoteMonitor(client, now).perpetual;
  const settlements = openSettlementStore(':memory:');
  const collector = createPerpetualMonitor({ ...venue.options, exchanges, now, remote, settlements, log: quiet });
  t.after(async () => {
    collector.stop(); await collector.settled(); settlements.close(); client.close(); daemon.close(); removeTempDir(dir);
  });
  const progress = () => collector.fundingProgress()!;
  collector.start();
  await until(() => progress().archive?.size === 1);
  assert.equal(progress().catalogs?.get('bitget'), false);
  venue.markets.push({ ...first, symbol: 'BZUSDC', id: 'bitget:BZUSDC', quoteCurrency: 'USDC' });
  await until(() => progress().archive?.size === 2 && progress().catalogs?.get('bitget') === true);
  daemon.close();
  await until(() => !client.epoch() && progress().archive?.size === 0);
  assert.equal(progress().catalogs?.get('bitget'), false);
  daemon = await listen(path, source);
  await until(() => progress().archive?.size === 2 && progress().catalogs?.get('bitget') === true);
});

for (const exchange of ['binance', 'bitget'] as const) test(`资金费 IPC ${exchange} 在请求前和返回时均隔离未知上市日`, async t => {
  const now = () => Date.UTC(2026, 11, 1, 12), venue = controlledBooks(now);
  const old = { ...venue.markets[0]!, exchange, id: exchange + ':BZUSDT' };
  const known = { ...old, listedAt: now() - 90 * DAY };
  venue.markets[0] = old;
  const range = { from: now() - 2 * HOUR, to: now() - HOUR };
  const dir = makeTempDir('tp-funding-listing-'), path = socketPath(dir);
  let calls = 0, hold = false, release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const daemon = await listen(path, { now, log: quiet, perpetual: {
    ...venue.options, exchanges: [{ id: exchange, name: exchange, kind: 'cex' }], discoveryIntervalMs: 40,
  }, fetchImpl: async url => {
    calls++;
    if (hold) await held;
    if (new URL(url).pathname.endsWith('/klines')) return Response.json([[range.from, '1', '1', '1', '1', '0', range.to - 1]]);
    const data = [{ symbol: old.symbol, fundingTime: range.from, fundingRate: '0.0001' }];
    return Response.json(exchange === 'bitget' ? { code: '00000', data } : data);
  } });
  const client = createMarketClient(path), remote = createRemoteMonitor(client, now).perpetual;
  const stop = client.stream('monitor.perpetual.quotes', null, { data() {}, down() {} });
  t.after(() => { release(); stop(); client.close(); daemon.close(); removeTempDir(dir); });
  await until(() => !!venue.active('book'));
  const read = (market: PerpetualMarket) => exchange === 'bitget'
    ? remote.funding.bitgetPage!(market, range, null).then(page => page.records)
    : remote.funding(market, range);
  await assert.rejects(read(known), /身份已变化/);
  assert.equal(calls, 0, '执行端已有上市日、行情端仍未知时不向上游发请求');
  const initial = venue.active('book');
  hold = true;
  const pending = assert.rejects(read(old), /身份已变化/);
  await until(() => calls === 1);
  venue.markets[0] = known;
  await until(() => !!venue.active('book') && venue.active('book') !== initial);
  release();
  await pending;
  await assert.rejects(read(old), /身份已变化/);
  if (exchange === 'bitget') await assert.rejects(remote.funding(old, range), /身份已变化/);
  assert.equal(calls, 1, '行情端已确认上市日，执行端未更新时不能混入未知代次');
  assert.deepEqual(await read(known), [{ time: range.from, rate: 0.0001 }]);
  const page = exchange === 'bitget';
  const legacy = await client.call<MarketRead<unknown>>(page ? 'monitor.perpetual.fundingPage' : 'monitor.perpetual.funding',
    { exchange, symbol: old.symbol, identity: perpetualPriceIdentity(old), range, ...(page ? { cursor: null } : {}) });
  assert.equal(legacy.ok, true, '旧版调用省略字段仍可读取');
  if (!page) assert.deepEqual(await remote.price(old, range), [{ time: range.to, close: 1 }]);
});

test('合约详情只向行情服务传合约身份；资金、成交和市场指标经原页面入口落入原缓存', async () => {
  const dir = makeTempDir('tp-market-perpetual-'), path = socketPath(dir);
  // 本例只验 ETH 两腿的跨进程契约和落库，避免全目录随机费差排名挤占归档队列。
  const venues = fakePerpetualVenues();
  const daemon = await listen(path, { perpetual: {
    ...venues, observationIntervalMs: 20,
    exchanges: venues.exchanges!.filter(v => v.id === 'binance' || v.id === 'bybit'),
    discover: async (...args) => (await venues.discover!(...args)).filter(m => m.symbol === 'ETHUSDT'),
    parse: (...args) => venues.parse!(...args).filter(q => q.symbol === 'ETHUSDT'),
  }, log: quiet });
  const conn = createMarketClient(path), seen: { op: string; input: unknown }[] = [];
  const client: MarketClient = { ...conn, call<T>(op: string, input: unknown, signal?: AbortSignal) { seen.push({ op, input }); return conn.call<T>(op, input, signal); } };
  const config = parseServiceConfig({ secretsFile: '/secrets', monitor: { perpetual: {} } }).monitor!;
  const runtime = openMonitor(config, dir, { marketClient: client, log: quiet });
  const collector = runtime.perpetual!, pair = { base: 'ETH', longKey: 'binance:ETHUSDT', shortKey: 'bybit:ETHUSDT' };
  try {
    collector.start();
    await until(() => [pair.longKey, pair.shortKey].every(key => collector.snapshot().quotes.some(quote => `${quote.exchange}:${quote.symbol}` === key)));
    const legs = { long: { exchange: 'binance', symbol: 'ETHUSDT' }, short: { exchange: 'bybit', symbol: 'ETHUSDT' } };
    const [depth, exit, fx] = await Promise.all([collector.depth({ ...legs, notional: 2000 }),
      collector.exit({ ...legs, quantity: 0.3, entryLongPrice: 3123, entryShortPrice: 3656, entryFeePaid: 1.22, capital: 451.78, settledFunding: -3.4 }),
      collector.fx()]);
    assert.equal(depth.complete, true); assert.equal(exit.bookComplete, true); assert.ok(fx.rates.USDC);
    const calls = seen.filter(item => item.op === 'monitor.perpetual.books');
    assert.equal(calls.length, 2);
    for (const item of calls) {
      const sent = item.input as { legs: Record<string, unknown>[] };
      assert.deepEqual(Object.keys(sent), ['legs']);
      assert.ok(sent.legs.every(key => JSON.stringify(Object.keys(key).sort()) === '["exchange","identity","symbol"]'));
    }
    const batches = { pairs: [pair] };
    await until(async () => {
      const [metrics, funding, history] = await Promise.all([collector.marketMetrics(batches), collector.fundingHistory(batches), collector.priceHistory({ pair, days: 3 })]);
      return Boolean(metrics.legs[pair.longKey]?.volume24h.value && funding.legs[pair.longKey]?.records.length && history.legs[pair.longKey]?.points.length);
    });
    const aux = createRemoteMonitor(conn).perpetual;
    await aux.fundamentals.refresh(['ETH', 'BTC']); assert.equal(aux.fundamentals.get('ETH')?.coinId, 'ethereum');
    const quote = collector.snapshot().quotes.find(q => q.exchange === 'binance' && q.base === 'ETH')!;
    assert.ok((await aux.positioning(quote))?.observedAt);
    collector.stop(); await settleMonitor(runtime);
    assert.ok(runtime.perpetualCache!.loadFundingHistory(pair.longKey).length);
    assert.ok(runtime.perpetualCache!.loadPriceHistory(pair.longKey).length);
    assert.ok(runtime.perpetualCache!.loadContractMetrics(pair.longKey).length);
  } finally {
    stopMonitor(runtime); await settleMonitor(runtime); closeMonitor(runtime); conn.close(); daemon.close(); removeTempDir(dir);
  }
});


test('原油长区间逐段写入，空区间和单腿历史在中断后从各自的已提交检查点恢复', async () => {
  const width = OIL_CANDLE_WINDOW_MS, listed = HISTORY_START + width, paired = listed + width;
  const at = paired + width + DAY, now = () => at;
  const venues = fakeAnthropicVenues({ now, listedAt: { brent: listed, wti: paired } });
  const dir = makeTempDir('tp-market-oil-windows-'), path = socketPath(dir), starts: number[] = [];
  let failing = listed;
  const daemon = await listen(path, { now, log: quiet, fetchImpl: async (url, init) => {
    const q = new URL(url).searchParams, start = Number(q.get('startTime')), end = Number(q.get('endTime'));
    assert.ok(end - start <= width, '一次任务最多请求 14 天，单腿可在一页内返回');
    starts.push(start);
    if (start === failing) return new Response('unavailable', { status: 503 });
    return venues.fetch(url, init);
  } });
  const client = createMarketClient(path), config = parseServiceConfig({ secretsFile: '/secrets', monitor: { oil: {} } }).monitor!;
  const open = () => openMonitor(config, dir, { marketClient: client, now, log: quiet });
  let runtime = open();
  try {
    for (const [expectedStart, pending] of [[HISTORY_START, listed], [listed, paired]] as const) {
      failing = pending; starts.length = 0;
      await runtime.oil!.refreshCandles();
      assert.match(runtime.oil!.status().candleError!, /读取失败/);
      assert.equal(Math.min(...starts), expectedStart);
      assert.equal((runtime.store.readState(OIL_CANDLE_KEY)!.value as { resumeAt: number }).resumeAt, pending);
      const raw = runtime.store.oilCandles();
      assert.equal(raw.length, pending === listed ? 0 : width / OIL_CANDLE_MS);
      assert.ok(raw.every(row => row.brent && row.wti === null));
      assert.equal(runtime.oil!.candles(null), null);
      stopMonitor(runtime); closeMonitor(runtime); runtime = open();
    }
    failing = 0; starts.length = 0;
    await runtime.oil!.refreshCandles();
    assert.equal(Math.min(...starts), paired);
    const view = runtime.oil!.candles(null)!;
    assert.equal(view.status, 'live'); assert.equal(view.data[0]!.time, listed);
    assert.ok(view.data.find(row => row.time === paired)?.wti);
    assert.equal(view.data.at(-1)!.time, at - OIL_CANDLE_MS);
    assert.equal((runtime.store.readState(OIL_CANDLE_KEY)!.value as { resumeAt: number | null }).resumeAt, null);
  } finally { stopMonitor(runtime); closeMonitor(runtime); client.close(); daemon.close(); removeTempDir(dir); }
});

test('Bitget 下一页在途时关闭行情服务，已确认的上一页留在原 SQLite，回补从该覆盖边界继续', async () => {
  let at = Math.floor(Date.now() / HOUR) * HOUR + 1_000;
  const now = () => at, endOfData = Math.floor(at / HOUR) * HOUR, source = controlledBooks(now), dir = makeTempDir('tp-market-bitget-page-'), path = socketPath(dir);
  let blockSecond = true, waiting = false;
  const market = (exchange: string): PerpetualMarket => ({ id: exchange + ':BZUSDT', exchange, symbol: 'BZUSDT', base: 'BZ', quoteCurrency: 'USDT' });
  const options: PerpetualOptions = { ...source.options, exchanges: [{ id: 'bitget', name: 'Bitget', kind: 'cex' }, { id: 'binance', name: 'Binance', kind: 'cex' }],
    discover: async exchange => [market(exchange)], subscriptions: (exchange, markets) => [{ url: 'wss://' + exchange + '.test/ws', markets }] };
  const fetchImpl = async (url: string, init: RequestInit) => {
    const u = new URL(url);
    if (u.hostname !== 'api.bitget.com') return Response.json([]);
    const page = Number(u.searchParams.get('pageNo'));
    if (page === 2 && blockSecond) {
      waiting = true;
      return new Promise<Response>((_resolve, reject) => init.signal!.addEventListener('abort', () => reject(init.signal!.reason), { once: true }));
    }
    return Response.json({ code: '00000', data: Array.from({ length: 100 }, (_, i) => ({ symbol: 'BZUSDT', fundingTime: String(endOfData - ((page - 1) * 100 + i) * HOUR), fundingRate: '0.0001' })) });
  };
  const settings = { now, log: quiet, fetchImpl, perpetual: options };
  let daemon = await listen(path, settings);
  const client = createMarketClient(path), inputs: { op: string; range: { from: number; to: number } }[] = [];
  const instrumented: MarketClient = { ...client, call<T>(op: string, input: unknown, signal?: AbortSignal) {
    if (op === 'monitor.perpetual.fundingPage') inputs.push({ op, range: (input as { range: { from: number; to: number } }).range });
    return client.call<T>(op, input, signal);
  } };
  const config = parseServiceConfig({ secretsFile: '/secrets', monitor: { perpetual: {} } }).monitor!;
  const runtime = openMonitor(config, dir, { marketClient: instrumented, now, log: quiet }), collector = runtime.perpetual!;
  const pair = { base: 'BZ', longKey: 'bitget:BZUSDT', shortKey: 'binance:BZUSDT' };
  const saved = () => runtime.perpetualCache!.loadFundingHistory(pair.longKey)[0]?.value as { status: string; records: { time: number }[]; coverage: { from: number; to: number } } | undefined;
  async function quotes() {
    await until(() => !!source.active('binance') && !!source.active('bitget'));
    for (const exchange of ['binance', 'bitget']) source.active(exchange)!.tick({ exchange, base: 'BZ', symbol: 'BZUSDT', bid: 74, ask: 75, sourceTime: now() });
    await until(() => collector.snapshot().quotes.length === 2);
  }
  try {
    collector.start(); await quotes(); await collector.fundingHistory({ pairs: [pair] });
    await until(() => waiting); const edge = endOfData - 99 * HOUR;
    assert.deepEqual([saved()?.records.length, saved()?.coverage.from], [100, edge]);
    daemon.close(); await until(() => !client.epoch() && saved()?.status === 'error');
    assert.equal(saved()?.coverage.from, edge);
    blockSecond = false; at += 6 * 60_000; inputs.length = 0;
    daemon = await listen(path, settings); await until(() => !!client.epoch()); await quotes();
    await until(() => (saved()?.records.length ?? 0) > 100);
    assert.ok(inputs.some(request => request.range.to === edge), '已有的连续覆盖给出了下一轮要补的上界');
  } finally {
    stopMonitor(runtime); await settleMonitor(runtime); closeMonitor(runtime); client.close(); daemon.close(); removeTempDir(dir);
  }
});

test('永续行情 quotePatches 无损增量与滚动升级兼容：裸 ping/pong、同价推进时间戳（L049）、可选字段清理、断线清空 bookTimes 及 v0.240.0 新旧守护进程热切换', async () => {
  let time = Date.UTC(2026, 11, 9, 12, 0, 0);
  const now = () => time;
  const venue = controlledBooks(now);
  venue.markets[0] = {
    ...venue.markets[0]!,
    listedAt: time - 30 * DAY,
    delisting: true,
    delistingAt: time + 7 * DAY,
    takerFeeRate: 0.0004,
    takerFeeAt: time - 1_000,
    takerFeeSource: 'schedule',
  };
  const dir = makeTempDir('tp-market-quotepatches-'), path = socketPath(dir);
  const newSettings = { now, log: quiet, perpetual: { ...venue.options, discoveryIntervalMs: 40 } };

  // 构造模拟 v0.240.0 旧版 market server（无 capabilities 接口、仅识别 monitor.perpetual.quotes，未知 stream 直接断开）
  async function listenLegacyV240() {
    const legacyData = createMonitorData(newSettings);
    const worker = createMarketServer({
      monitor: {
        async call(op, input, signal) {
          if (op === 'monitor.perpetual.capabilities') {
            return { ok: false, error: { name: 'Error', message: '未知公开行情操作' } };
          }
          return legacyData.call(op, input, signal);
        },
        stream(op, input, send, signal) {
          if (op !== 'monitor.perpetual.quotes') {
            throw new Error('未知公开行情流');
          }
          return legacyData.stream(op, input, send, signal);
        },
        close() {
          legacyData.close?.();
        },
      },
    }, 'v0.240.0-fixture');
    await new Promise<void>((resolve, reject) => { worker.server.once('error', reject); worker.server.listen(path, resolve); });
    return worker;
  }

  // 阶段 1：新版客户端连接模拟 v0.240.0 旧行情进程 -> 自动回退 monitor.perpetual.quotes
  let daemon = await listenLegacyV240();
  const client = createMarketClient(path);
  const streamOps: string[] = [];
  const instrumented: MarketClient = {
    ...client,
    stream(op, input, handlers) {
      streamOps.push(op);
      return client.stream(op, input, handlers);
    },
  };
  const config = parseServiceConfig({ secretsFile: '/secrets', monitor: { perpetual: {} } }).monitor!;
  const runtime = openMonitor(config, dir, { marketClient: instrumented, now, log: quiet });
  const collector = runtime.perpetual!;
  const planner = perpetualSource(() => collector)()!;

  // 同时让一个旧版直连订阅者订阅新版服务的 monitor.perpetual.quotes，验证向后兼容
  const legacyEvents: unknown[] = [];
  let stopLegacySub: (() => void) | null = null;

  try {
    collector.start();
    await until(() => !!venue.active('book') && streamOps.includes('monitor.perpetual.quotes'));
    venue.active('book')!.tick({ bid: 70, ask: 71, sourceTime: time });
    await until(() => collector.snapshot().quotes[0]?.bid === 70 && planner.quotes()[0]?.bid === 70);

    // 阶段 2：热重启切换为新版行情进程 -> 自动协商 capabilities 并升级到 monitor.perpetual.quotePatches
    await daemon.close();
    await until(() => !client.epoch());
    time += 2_000;
    daemon = await listen(path, newSettings);
    stopLegacySub = client.stream('monitor.perpetual.quotes', null, {
      data(ev) { legacyEvents.push(ev); },
      down() {},
    });
    await until(() => !!client.epoch() && !!venue.active('book') && streamOps.includes('monitor.perpetual.quotePatches'));

    const bookSock = venue.active('book')!;
    // 裸文本 'pong' / 'ping' 与二进制 Buffer 'pong' 不得触发协议错误或断连
    bookSock.emit('message', 'pong');
    bookSock.emit('message', 'ping');
    for (const fn of bookSock.listeners.get('message') ?? []) fn({ data: Buffer.from('pong', 'utf8') });
    assert.equal(bookSock.readyState, 1);

    // 首帧完整报价与元数据无损传输
    bookSock.tick({ bid: 80, ask: 81, sourceTime: time });
    await until(() => collector.snapshot().quotes[0]?.bid === 80);
    const firstQuote = collector.snapshot().quotes[0]!;
    assert.equal(firstQuote.bidAt, time);
    assert.equal(firstQuote.delisting, true);
    assert.equal(firstQuote.delistingAt, time - 2_000 + 7 * DAY);
    assert.equal(planner.quotes()[0]?.bid, 80);
    assert.ok(legacyEvents.some(ev => (ev as { type?: string })?.type === 'quotes'), '旧 monitor.perpetual.quotes 流并存工作正常');

    // L049：同价但更新的 sourceTime 必须无损推进 bidAt / askAt / bidAskAt 与执行侧 bookTimes
    time += 2_500;
    bookSock.tick({ bid: 80, ask: 81, sourceTime: time });
    await until(() => collector.snapshot().quotes[0]?.bidAt === time);
    assert.equal(collector.snapshot().quotes[0]?.bidAskAt, time);
    time += 1_000; // 若未推进则距首次已过 3.5s (> 3s staleAfterMs)，推进后仅差 1.0s 仍鲜活
    assert.equal(planner.quotes()[0]?.bid, 80);

    // 单连接断开时 bookTimes 置 null（即使价格未变也必须经 quotePatches 同步失效执行侧盘口）
    bookSock.drop();
    await until(() => planner.quotes()[0]?.bid === null);

    // 目录元数据撤销（delisting -> false，delistingAt -> null，takerFee* -> null）由定时目录刷新经 quotePatches 同步
    await until(() => !!venue.active('book'));
    venue.markets[0] = {
      id: 'binance:BZUSDT',
      exchange: 'binance',
      symbol: 'BZUSDT',
      base: 'BZ',
      quoteCurrency: 'USDT',
      listedAt: venue.markets[0]!.listedAt,
    };
    await until(() => collector.snapshot().quotes[0]?.delisting === false);
    const afterCatalogClear = collector.snapshot().quotes[0]!;
    assert.equal(afterCatalogClear.delisting, false);
    assert.equal(afterCatalogClear.delistingAt, null);
    assert.equal(afterCatalogClear.takerFeeRate, null);
    assert.equal(afterCatalogClear.takerFeeSource, null);

    // 可选字段转为 undefined（合约身份 multiplier 变更且仅报单边 bid，使原先已有的 askAt / bidAskAt / displayBase 变为 undefined）必须经 unset 列表删除远端属性
    time += 1_000;
    venue.active('book')!.tick({ bid: 82, ask: 83, displayBase: 'BZ-PERP', sourceTime: time });
    await until(() => collector.snapshot().quotes[0]?.bid === 82 && collector.snapshot().quotes[0]?.displayBase === 'BZ-PERP');
    assert.equal(collector.snapshot().quotes[0]?.bidAskAt, time);
    time += 1_000;
    venue.active('book')!.tick({ multiplier: 1000, bid: 84, sourceTime: time });
    await until(() => collector.snapshot().quotes[0]?.bid === 84 && collector.snapshot().quotes[0]?.multiplier === 1000);
    const afterUnset = collector.snapshot().quotes[0]!;
    assert.equal(afterUnset.ask, null);
    assert.equal(afterUnset.askAt, undefined);
    assert.equal(afterUnset.bidAskAt, undefined);
    assert.equal(afterUnset.displayBase, undefined);
    assert.equal(Object.hasOwn(afterUnset, 'askAt'), false);
    assert.equal(Object.hasOwn(afterUnset, 'bidAskAt'), false);
    assert.equal(Object.hasOwn(afterUnset, 'displayBase'), false);

    // 阶段 3：从新版行情进程热回滚至模拟 v0.240.0 旧行情进程 -> 新 epoch 重新探测并无缝回退 quotes
    const quotesCountBeforeRollback = streamOps.filter(op => op === 'monitor.perpetual.quotes').length;
    await daemon.close();
    await until(() => !client.epoch());
    time += 2_000;
    daemon = await listenLegacyV240();
    await until(() => !!client.epoch() && !!venue.active('book') && streamOps.filter(op => op === 'monitor.perpetual.quotes').length > quotesCountBeforeRollback);
    venue.active('book')!.tick({ bid: 88, ask: 89, sourceTime: time });
    await until(() => collector.snapshot().quotes[0]?.bid === 88 && planner.quotes()[0]?.bid === 88);
  } finally {
    stopLegacySub?.();
    stopMonitor(runtime);
    await settleMonitor(runtime);
    closeMonitor(runtime);
    client.close();
    daemon.close();
    removeTempDir(dir);
  }
});

test('createRemoteMonitor.perpetual.subscribe 跨 epoch 重建流令牌隔离：旧流异步 down() 不反杀新建流，capabilities 后瞬间断连不滞留死流', async () => {
  let curEpoch: string | null = 'e1/1';
  let dropAfterFirstCapProbe = true;
  const opened: {
    id: number;
    op: string;
    aborted: boolean;
    handlers: Parameters<MarketClient['stream']>[2];
  }[] = [];
  let streamSeq = 0;

  const mockClient: MarketClient = {
    epoch: () => curEpoch,
    async call<T>(op: string): Promise<T> {
      assert.equal(op, 'monitor.perpetual.capabilities');
      // 场景 A：首次 capabilities 探测返回瞬间连接断开（epoch 变为 null），不得误建无监控死流
      if (dropAfterFirstCapProbe) {
        dropAfterFirstCapProbe = false;
        curEpoch = null;
        setTimeout(() => { curEpoch = 'e1/1'; }, 40);
        return { ok: true, value: { quotePatches: 1 } } as T;
      }
      if (curEpoch === 'e2/2') {
        return { ok: false, error: { name: 'Error', message: '未知公开行情操作' } } as T;
      }
      return { ok: true, value: { quotePatches: 1 } } as T;
    },
    stream(op, _input, handlers) {
      const entry = { id: ++streamSeq, op, aborted: false, handlers };
      opened.push(entry);
      return () => {
        if (entry.aborted) return;
        entry.aborted = true;
        // 模拟 ipc.ts 中已达 HTTP 200 (online=true) 但尚未收到首帧的旧流在 abort 后于微任务异步触发 callbacks.down()
        queueMicrotask(() => {
          entry.handlers.down();
        });
      };
    },
  };

  const remote = createRemoteMonitor(mockClient, () => 1_700_000_000_000);
  const events: { type: string }[] = [];
  let downCalls = 0;
  const unsubscribe = remote.perpetual.subscribe(ev => events.push(ev), () => { downCalls++; });

  try {
    // 场景 A 恢复后应在 e1/1 建立首条有效 quotePatches 流 S1（且此前 curEpoch === null 时未创建流）
    await until(() => opened.length === 1);
    assert.equal(opened[0]!.op, 'monitor.perpetual.quotePatches');
    assert.equal(opened[0]!.aborted, false);

    // 场景 B：首帧到达前服务端重启切换为旧版 e2/2，bootstrapWatch 中止 S1 并建立回退流 S2；S1 的延迟 down() 绝不能反杀 S2 或误报 down()
    curEpoch = 'e2/2';
    await until(() => opened.length >= 2);
    await pause(50);
    assert.equal(opened.length, 2, '旧流 S1 的异步 down() 不得重复触发第 3 条流');
    assert.equal(opened[0]!.aborted, true);
    assert.equal(opened[1]!.op, 'monitor.perpetual.quotes');
    assert.equal(opened[1]!.aborted, false, '新建流 S2 不得被旧流 S1 的异步 down() 反杀');
    assert.equal(downCalls, 0, '跨 epoch bootstrap 切换期间旧流中止不得向上游误报 down()');

    // S2 正常投递行情事件；主动 unsubscribe 后 S2 的异步 down() 同样静默忽略
    opened[1]!.handlers.data({ type: 'reset' });
    assert.equal(events.length, 1);
    assert.equal(events[0]!.type, 'reset');
  } finally {
    unsubscribe();
  }
  await pause(20);
  assert.equal(downCalls, 0, '主动退订后底层流中止不得触发 down()');
});

test('P1-1：双流断线、多分片单分片断线与无源时间分片（Hyperliquid）在 liveQuotes 中立即剥离过期资金费与标记价', async t => {
  let time = Date.UTC(2026, 11, 18, 12, 0, 0);
  const now = () => time;
  const markets: PerpetualMarket[] = [
    { id: 'binance:BZUSDT', exchange: 'binance', symbol: 'BZUSDT', base: 'BZ', quoteCurrency: 'USDT' },
    { id: 'bybit:BTCUSDT', exchange: 'bybit', symbol: 'BTCUSDT', base: 'BTC', quoteCurrency: 'USDT' },
    { id: 'bybit:ETHUSDT', exchange: 'bybit', symbol: 'ETHUSDT', base: 'ETH', quoteCurrency: 'USDT' },
    { id: 'hyperliquid:HYPE', exchange: 'hyperliquid', symbol: 'HYPE', base: 'HYPE', quoteCurrency: 'USDC' },
    { id: 'hyperliquid:SOL', exchange: 'hyperliquid', symbol: 'SOL', base: 'SOL', quoteCurrency: 'USDC' },
  ];
  const sockets: MultiSocket[] = [];
  class MultiSocket {
    url: string;
    readyState = 0;
    listeners = new Map<string, ((event: { data: unknown }) => void)[]>();
    constructor(url: string) {
      this.url = url;
      sockets.push(this);
      queueMicrotask(() => {
        if (!this.readyState) { this.readyState = 1; this.emit('open'); }
      });
    }
    addEventListener(type: string, fn: (event: { data: unknown }) => void) { this.listeners.set(type, [...this.listeners.get(type) ?? [], fn]); }
    emit(type: string, data?: string) { for (const fn of this.listeners.get(type) ?? []) fn({ data }); }
    send() {}
    close() { this.readyState = 3; }
    drop() { this.close(); this.emit('close'); }
    tick(market: PerpetualMarket, fields: Partial<PerpetualUpdate>) { this.emit('message', JSON.stringify({ ...market, ...fields })); }
  }
  const active = (tag: string) => sockets.filter(s => s.url.includes(tag) && s.readyState === 1).at(-1);
  const collector = createPerpetualMonitor({
    now,
    exchanges: [
      { id: 'binance', name: 'Binance', kind: 'cex' },
      { id: 'bybit', name: 'Bybit', kind: 'cex' },
      { id: 'hyperliquid', name: 'Hyperliquid', kind: 'dex' },
    ],
    discover: async exchange => markets.filter(m => m.exchange === exchange),
    subscriptions: (exchange, list) => {
      if (exchange === 'binance') return ['bn-book', 'bn-ticker'].map(tag => ({ url: `wss://${tag}.test/ws`, markets: list }));
      if (exchange === 'bybit') return list.map(m => ({ url: `wss://bybit-${m.base.toLowerCase()}.test/ws`, markets: [m] }));
      return list.map(m => ({ url: `wss://hl-${m.base.toLowerCase()}.test/ws`, markets: [m] }));
    },
    parse: (_exchange, value) => [value as PerpetualUpdate],
    control: () => null,
    WebSocketImpl: MultiSocket,
    retryMs: 2_000,
    observationIntervalMs: 0,
    log: quiet,
    quality: { fundamentals: { refresh: async () => ({}), get: () => null, describe: base => ({ base, coinId: null, status: 'unmapped', reason: null }) }, positioningFetch: async () => null },
  });
  t.after(async () => { collector.stop(); await collector.settled(); });
  collector.start();
  await until(() => !!active('bn-book') && !!active('bn-ticker') && !!active('bybit-btc') && !!active('bybit-eth') && !!active('hl-hype') && !!active('hl-sol'));

  const bn = markets[0]!, byBtc = markets[1]!, byEth = markets[2]!, hl = markets[3]!, hlSol = markets[4]!;
  active('bn-book')!.tick(bn, { bid: 72, ask: 74, sourceTime: time });
  active('bn-ticker')!.tick(bn, { mark: 73, last: 73.5, fundingRate: 0.0002, fundingIntervalHours: 8, sourceTime: time });
  active('bybit-btc')!.tick(byBtc, { bid: 99_990, ask: 100_010, mark: 100_000, fundingRate: 0.0001, fundingIntervalHours: 8, sourceTime: time });
  active('bybit-eth')!.tick(byEth, { bid: 3_499, ask: 3_501, mark: 3_500, fundingRate: 0.0003, fundingIntervalHours: 8, sourceTime: time });
  // Hyperliquid activeAssetCtx 无源时间（sourceTime: null），双分片以便单分片断线时交易所仍在线
  active('hl-hype')!.tick(hl, { mark: 25, fundingRate: 0.00005, fundingIntervalHours: 1, sourceTime: null });
  active('hl-sol')!.tick(hlSol, { mark: 180, fundingRate: 0.00004, fundingIntervalHours: 1, sourceTime: null });

  const findLive = (exchange: string, symbol: string) => collector.liveQuotes().find(q => q.exchange === exchange && q.symbol === symbol);
  await until(() => findLive('binance', 'BZUSDT')?.fundingRate === 0.0002 && findLive('hyperliquid', 'HYPE')?.fundingRate === 0.00005);

  // 1) Binance 双流：ticker 断线，book 仍在线 -> liveQuotes 保留 bid/ask，立即剥离 fundingRate/mark/last
  assert.equal(findLive('binance', 'BZUSDT')?.last, null, '快路径也必须清零无独立时间戳的 last');
  active('bn-ticker')!.drop();
  const bnAfter = findLive('binance', 'BZUSDT');
  assert.equal(bnAfter?.bid, 72);
  assert.equal(bnAfter?.ask, 74);
  assert.equal(bnAfter?.fundingRate, null, 'Binance ticker 断线后 liveQuotes 必须立即清空 fundingRate');
  assert.equal(bnAfter?.mark, null, 'Binance ticker 断线后 liveQuotes 必须立即清空 mark');

  // 2) Bybit 2 分片：仅 ETH 分片断线 -> BTC 保持完好，ETH 立即清空 fundingRate/mark/bid/ask
  active('bybit-eth')!.drop();
  const btcAfter = findLive('bybit', 'BTCUSDT');
  const ethAfter = findLive('bybit', 'ETHUSDT');
  assert.equal(btcAfter?.fundingRate, 0.0001);
  assert.equal(btcAfter?.mark, 100_000);
  assert.equal(ethAfter?.fundingRate, null, 'Bybit 单分片断线后 ETH fundingRate 必须立即失效');
  assert.equal(ethAfter?.mark, null, 'Bybit 单分片断线后 ETH mark 必须立即失效');
  assert.equal(ethAfter?.bid, null);

  // 3) Hyperliquid 无源时间分片：在线时 liveQuotes 可见，fundingQuote 仍严格要求正交易所时钟；单分片断线后 HYPE 立即清空，SOL 保留
  assert.equal(findLive('hyperliquid', 'HYPE')?.fundingRate, 0.00005);
  assert.equal(findLive('hyperliquid', 'HYPE')?.mark, 25);
  assert.equal(collector.fundingQuote('hyperliquid', 'HYPE'), undefined, '无正交易所时钟时 fundingQuote 仍不放行（L231）');
  active('hl-hype')!.drop();
  assert.equal(findLive('hyperliquid', 'HYPE')?.fundingRate, null, 'Hyperliquid 单分片断线后 liveQuotes 必须立即清空 HYPE fundingRate');
  assert.equal(findLive('hyperliquid', 'HYPE')?.mark, null, 'Hyperliquid 单分片断线后 liveQuotes 必须立即清空 HYPE mark');
  assert.equal(findLive('hyperliquid', 'SOL')?.fundingRate, 0.00004, 'Hyperliquid 另一在线分片 SOL 保持完好');
});

test('P2-3：anthropic/oil/hynix/goldoil 循环按 L049 扣除本轮耗时，防止慢轮漂移', async () => {
  let at = Date.UTC(2026, 9, 1, 8, 1);
  const now = () => at;
  const slowFetch: typeof fetch = (async () => {
    at += 4_000;
    return new Response('{}', { status: 500 });
  }) as unknown as typeof fetch;
  const store = createMonitorStore({ file: ':memory:' });
  try {
    const monitors = [
      { name: 'anthropic', mon: createAnthropicMonitor({ store, now, gate: createBinanceGate(), fetchImpl: slowFetch, log: quiet }), intervals: [15_000, 60_000] },
      { name: 'oil', mon: createOilMonitor({ store, now, gate: createBinanceGate(), fetchImpl: slowFetch, log: quiet }), intervals: [30_000, 60_000, 60_000] },
      { name: 'hynix', mon: createHynixMonitor({ store, now, gate: createBinanceGate(), fetchImpl: slowFetch, log: quiet }), intervals: [30_000, 60_000, 60_000] },
      { name: 'goldoil', mon: createGoldOilMonitor({ store, now, gate: createBinanceGate(), fetchImpl: slowFetch, log: quiet }), intervals: [30_000, 60_000] },
    ];
    for (const { name, mon, intervals } of monitors) {
      let stopped = false;
      const waits: number[] = [];
      const loops = mon.loops({
        stopped: () => stopped,
        pause: async ms => {
          waits.push(ms);
          if (waits.length >= intervals.length) stopped = true;
        },
      });
      await Promise.all(loops);
      assert.ok(waits.length >= intervals.length, `${name} 全部循环应至少进入一次等待`);
      assert.ok(waits.some(w => !intervals.includes(w) && w < Math.max(...intervals) && w >= 100), `${name} 至少有一条循环等待(${waits.join(',')})扣除了慢轮耗时`);
    }
  } finally {
    store.close();
  }
});

test('P2-4：boundedReply 与 vendor discoverLinearContracts(readBoundedJson) 拦截畸形 content-length 与超限流式应答', async () => {
  assert.throws(() => boundedReply(new Response('ok', { headers: { 'content-length': 'abc' } })), /大小上限/);
  assert.throws(() => boundedReply(new Response('ok', { headers: { 'content-length': String(9 * 1024 * 1024) } })), /大小上限/);
  const bigStream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(5 * 1024 * 1024));
      controller.enqueue(new Uint8Array(4 * 1024 * 1024));
      controller.close();
    },
  });
  await assert.rejects(() => boundedReply(new Response(bigStream)).arrayBuffer(), /大小上限/);

  await assert.rejects(() => discoverLinearContracts('gate', {
    fetchImpl: async () => new Response('[]', { headers: { 'content-length': 'not-a-number' } }),
  }), err => (err as { code?: string })?.code === 'response_limit');
  await assert.rejects(() => discoverLinearContracts('gate', {
    fetchImpl: async () => new Response('[]', { headers: { 'content-length': String(20 * 1024 * 1024) } }),
  }), err => (err as { code?: string })?.code === 'response_limit');
  const hugeStream = new ReadableStream<Uint8Array>({
    start(controller) {
      const chunk = new Uint8Array(4 * 1024 * 1024);
      for (let i = 0; i < 5; i++) controller.enqueue(chunk);
      controller.close();
    },
  });
  await assert.rejects(() => discoverLinearContracts('gate', {
    fetchImpl: async () => new Response(hugeStream),
  }), err => (err as { code?: string })?.code === 'response_limit');
  assert.deepEqual(await discoverLinearContracts('gate', { fetchImpl: async () => Response.json([]) }), []);
});

test('perpetual-feed 大分片断连同步清空活跃态并将千条报价拆批到后续事件循环推送', async () => {
  const nowMs = Date.UTC(2026, 11, 1, 12, 0, 0);
  const contracts: PerpetualMarket[] = Array.from({ length: 600 }, (_, i) => ({
    id: `bybit:TOK${i}USDT`,
    exchange: 'bybit',
    symbol: `TOK${i}USDT`,
    base: `TOK${i}`,
    quoteCurrency: 'USDT',
    fundingIntervalHours: 8,
  }));
  const listenersByType = new Map<string, Array<(ev: { data: unknown }) => void>>();
  class FakeShardSocket {
    readyState = 1;
    send() {}
    close() { this.readyState = 3; }
    addEventListener(type: 'open' | 'error' | 'close', listener: () => void): void;
    addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
    addEventListener(type: string, fn: (event: { data: unknown }) => void): void {
      const list = listenersByType.get(type) ?? [];
      list.push(fn);
      listenersByType.set(type, list);
    }
  }
  const emit = (type: string, ev: { data: unknown } = { data: '' }) => {
    for (const fn of listenersByType.get(type) ?? []) fn(ev);
  };
  let syncBatches = 0;
  let totalBatches = 0;
  let inSyncClose = false;
  let deliveredQuotes = 0;
  const feed = createPerpetualFeed({
    exchanges: [{ id: 'bybit', name: 'Bybit', kind: 'cex' }],
    discover: async () => contracts,
    subscriptions: (_ex, markets) => [{ url: 'wss://bybit.invalid/ws', subscribe: [], markets }],
    WebSocketImpl: FakeShardSocket,
    now: () => nowMs,
    observationIntervalMs: 50,
    parse: () => contracts.map(c => ({ ...c, bid: 10, ask: 10.1, mark: 10.05, fundingRate: 0.0001, sourceTime: nowMs })),
  });
  try {
    const unsub = feed.subscribe(event => {
      if (event.type !== 'quotes') return;
      if (inSyncClose) syncBatches++;
      if (totalBatches >= 0) {
        totalBatches++;
        deliveredQuotes += event.quotes.length;
      }
    });
    await until(() => (listenersByType.get('open')?.length ?? 0) > 0);
    emit('open');
    emit('message', { data: '{}' });
    await pause(120);
    assert.equal(feed.isFundingLive('bybit:TOK0USDT'), true);
    assert.equal(feed.isMarkLive('bybit:TOK599USDT'), true);

    totalBatches = 0;
    deliveredQuotes = 0;
    inSyncClose = true;
    emit('close');
    inSyncClose = false;
    // 断连瞬间分片活跃位已全部同步失效，且同步阶段最多只发出 1 批（256 条），剩余批次经 setImmediate 排空
    assert.equal(feed.isFundingLive('bybit:TOK0USDT'), false);
    assert.equal(feed.isMarkLive('bybit:TOK599USDT'), false);
    assert.equal(syncBatches, 1, '大分片断连同步阶段最多推送 1 批 256 条');
    await until(() => deliveredQuotes >= 600);
    assert.ok(totalBatches >= 3, '剩余断连报价应在后续事件循环拆批送达全部 600 条');
    unsub();
  } finally {
    feed.close();
  }
});
});
