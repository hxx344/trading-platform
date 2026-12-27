import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { rankFunding } from '../src/funding-ranking/rank.ts';
import { FUNDING_RANKING_OPERATION, parseFundingRankingSnapshot } from '../src/funding-ranking/snapshot.ts';
import { readFundingRankingSnapshot } from '../src/market/funding-ranking-client.ts';
import { createFundingRankingData } from '../src/market/funding-ranking-data.ts';
import { createMarketClient, MarketError } from '../src/market/ipc.ts';
import { createMonitorData } from '../src/market/monitor-data.ts';
import { createMarketServer } from '../src/market/server.ts';
import type { FeedEvent } from '../src/monitor/perpetual-feed.ts';
import { fetchBookSnapshots } from '../src/vendor/perpetual-exchanges.mjs';
import type { PerpetualQuote, PerpetualUpdate } from '../src/vendor/perpetual-stream.mjs';

const NOW = Date.UTC(2026, 11, 3);
const books = ['AUSDT', 'BUSDT', 'CUSDT', 'DUSDT'];
const checkpointName = 'funding-ranking.json';
const quiet = () => {};

function quote(symbol: string, fields: Partial<PerpetualUpdate> = {}): PerpetualUpdate {
  return { exchange: 'binance', symbol, base: symbol.slice(0, -4), quoteCurrency: 'USDT', ...fields };
}

function rankingQuote(symbol: string, fundingRate: number | null, fundingIntervalHours: number | null, fundingAt: number): PerpetualQuote {
  return {
    ...quote(symbol), bid: null, ask: null, mark: null, last: null, nextFundingAt: null,
    fundingRate, fundingIntervalHours, fundingAt, sourceTime: fundingAt, receivedAt: fundingAt, transport: 'ws',
  };
}

async function waitFor(condition: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = performance.now() + 5_000;
  while (!await condition()) {
    assert.ok(performance.now() < deadline, '等待公开行情场景超时');
    await delay(10);
  }
}

function venueSockets() {
  const sockets: VenueSocket[] = [];
  class VenueSocket {
    readyState = 0;
    listeners = new Map<string, (event: { data: unknown }) => void>();
    constructor() {
      sockets.push(this);
      queueMicrotask(() => { if (!this.readyState) { this.readyState = 1; this.emit('open'); } });
    }
    addEventListener(type: string, callback: (event: { data: unknown }) => void) { this.listeners.set(type, callback); }
    send() {}
    close() { this.readyState = 3; }
    emit(type: string, data?: unknown) { this.listeners.get(type)?.({ data: JSON.stringify(data) }); }
  }
  return { sockets, VenueSocket };
}

test('按统一周期排名保留零与负费率，排除缺失、过期和下架，用固定顺序截取前 30 条', () => {
  function contract(symbol: string, rate: number | null, hours: number | null, at = NOW) {
    return { market: { symbol, quoteCurrency: 'USDT' },
      quote: rankingQuote(symbol, rate, hours, at),
      observation: { sourceAt: at, receivedAt: at, transport: 'ws' as const, connected: true } };
  }
  const retired = { ...contract('retired', 1, 8), market: { symbol: 'retired', quoteCurrency: 'USDT', delisting: true, delistingAt: NOW } };
  const entries = [contract('Z', 0.0008, 8), contract('A', 0.0001, 1), contract('zero', 0, 8, NOW - 300_000),
    contract('negative', -0.0001, 8), contract('expired', 1, 8, NOW - 300_001), contract('unknown', 1, null), retired];
  const venue = { id: 'venue', name: 'Venue', online: true, failed: false, contracts: entries };
  const snapshot = rankFunding([venue], NOW);
  assert.equal(snapshot.status, 'partial');
  assert.deepEqual(snapshot.coverage, { venues: 1, onlineVenues: 1, contracts: 6, eligible: 4, missing: 1, stale: 1 });
  assert.deepEqual(snapshot.rows.map(row => row.symbol), ['A', 'Z', 'zero', 'negative']);
  assert.equal(snapshot.rows[0]?.annualizedRate, 0.0008 * 3 * 365);
  const full = rankFunding([{ ...venue, contracts: Array.from({ length: 35 }, (_, index) => contract(String(index).padStart(2, '0'), 0, 8)).reverse() }], NOW);
  assert.equal(full.status, 'live');
  assert.equal(full.coverage.eligible, 35);
  assert.equal(full.rows.length, 30);
  assert.equal(full.rows.at(-1)?.symbol, '29');
});

test('同一 market socket 支持旧操作、独立排行和代次恢复，资金费证据不被盘口刷新', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'tp-funding-ranking-'));
  const socketPath = process.platform === 'win32' ? '\\\\.\\pipe\\tp-funding-' + randomUUID() : join(directory, 'market.sock');
  let now = NOW;
  let discoveries = 0;
  const { sockets, VenueSocket } = venueSockets();
  const monitorData = () => createMonitorData({ now: () => now, log: quiet, perpetual: {
    exchanges: [{ id: 'binance', name: 'Binance', kind: 'cex' }], observationIntervalMs: 0,
    discover: async () => { discoveries++; return books.map(symbol => ({ ...quote(symbol), id: 'binance:' + symbol })); },
    subscriptions: (_exchange, markets) => [{ url: 'wss://binance.invalid/', markets }], WebSocketImpl: VenueSocket,
    parse: (_exchange, payload) => payload as PerpetualUpdate[], control: () => null,
  } });
  const oldServer = createMarketServer({ monitor: monitorData() }, 'v0.164.0');
  const client = createMarketClient(socketPath);
  let service = oldServer;
  let unsubscribe: (() => void) | undefined;
  async function listen(next: typeof oldServer) {
    service = next;
    service.server.listen(socketPath);
    await once(service.server, 'listening');
    await waitFor(() => client.epoch() !== null);
  }
  async function stop() {
    const stopped = once(service.server, 'close');
    service.close();
    await stopped;
    await waitFor(() => client.epoch() === null);
  }
  const start = async () => {
    const monitor = monitorData();
    await listen(createMarketServer({ monitor, fundingRanking: createFundingRankingData({ feed: monitor.fundingFeed, directory, now: () => now, log: quiet }) }, 'ranking'));
  };
  try {
    await listen(oldServer);
    await assert.rejects(client.call(FUNDING_RANKING_OPERATION, null), (error: unknown) => error instanceof MarketError && error.status === 404);
    await assert.rejects(readFundingRankingSnapshot(client), (error: unknown) => error instanceof MarketError && error.status === 503);
    await stop();
    await assert.rejects(readFundingRankingSnapshot(client), (error: unknown) => error instanceof MarketError && error.status === 503);

    await start();
    await assert.rejects(client.call(FUNDING_RANKING_OPERATION, { account: 'ignored' }), (error: unknown) => error instanceof MarketError && error.status === 400);
    assert.equal(discoveries, 0);
    assert.equal((await readFundingRankingSnapshot(client)).rows.length, 0);
    await waitFor(() => sockets.at(-1)?.readyState === 1);
    let legacyQuotes = 0;
    unsubscribe = client.stream('monitor.perpetual.quotes', null, {
      data(event) { if ((event as { type: string }).type === 'quotes') legacyQuotes++; },
      down() {},
    });
    const venue = sockets.at(-1)!;
    venue.emit('message', [
      quote('AUSDT', { fundingRate: 0.0002, fundingIntervalHours: 8, sourceTime: NOW - 750 }),
      quote('BUSDT', { fundingRate: 0.0001, fundingIntervalHours: 1, sourceTime: null }),
      quote('CUSDT', { fundingRate: 0, fundingIntervalHours: 8, sourceTime: NOW }),
      quote('DUSDT', { fundingRate: 0.1, sourceTime: NOW })]);
    await waitFor(() => legacyQuotes > 0);
    const live = await readFundingRankingSnapshot(client);
    assert.equal(live.status, 'partial');
    assert.equal(live.coverage.missing, 1);
    assert.equal(discoveries, 1);
    assert.equal(sockets.length, 1);
    assert.deepEqual(live.rows.map(row => [row.symbol, row.sourceAt, row.receivedAt]), [['BUSDT', null, NOW], ['AUSDT', NOW - 750, NOW], ['CUSDT', NOW, NOW]]);
    now += 1_000;
    venue.emit('message', [quote('AUSDT', { mark: 100, sourceTime: now }), quote('AUSDT', { fundingRate: 1, sourceTime: NOW - 1_000 })]);
    assert.deepEqual((await readFundingRankingSnapshot(client)).rows, live.rows);

    now += 300_000;
    const disconnected = await readFundingRankingSnapshot(client);
    assert.equal(disconnected.status, 'snapshot');
    assert.equal(disconnected.generatedAt, NOW + 1_000);
    venue.emit('close');
    assert.equal((await readFundingRankingSnapshot(client)).status, 'snapshot');
    await waitFor(async () => Boolean(await readFile(join(directory, checkpointName)).catch(() => null)));
    unsubscribe(); unsubscribe = undefined;
    await stop();
    assert.equal(venue.readyState, 3);

    await start();
    const restored = await readFundingRankingSnapshot(client);
    assert.equal(restored.status, 'snapshot');
    assert.equal(restored.generatedAt, NOW);
    assert.deepEqual(restored.rows, live.rows);
    await waitFor(() => sockets.at(-1)?.readyState === 1);
    sockets.at(-1)!.emit('message', [quote('AUSDT', { fundingRate: -0.001, fundingIntervalHours: 8, sourceTime: now })]);
    const fresh = await readFundingRankingSnapshot(client);
    assert.equal(fresh.status, 'partial');
    assert.deepEqual(fresh.rows.map(row => row.fundingRate), [-0.001]);
    await waitFor(async () => JSON.parse(await readFile(join(directory, checkpointName), 'utf8')).generatedAt === now);
  } finally { unsubscribe?.(); client.close(); service.close(); await rm(directory, { recursive: true, force: true }); }
});

async function replayVenue(t: TestContext, exchange: 'bybit' | 'gate', symbols: string[], {
  rest, directoryHours = () => 8, discoveryIntervalMs, observationIntervalMs = 0, retryMs,
}: { rest?: () => unknown; directoryHours?: (symbol: string) => number | null; discoveryIntervalMs?: number; observationIntervalMs?: number; retryMs?: number } = {}) {
  let now = NOW;
  const { sockets, VenueSocket } = venueSockets();
  const fetchImpl = async (url: string) => {
    if (exchange === 'bybit' && url.startsWith('https://api.bybit.com/v5/market/instruments-info?')) {
      return Response.json({ retCode: 0, result: { list: symbols.map(symbol => {
        const hours = directoryHours(symbol);
        return { symbol, baseCoin: symbol.slice(0, -4), quoteCoin: 'USDT', settleCoin: 'USDT',
          status: 'Trading', contractType: 'LinearPerpetual', symbolType: '',
          ...(hours === null ? {} : { fundingInterval: hours * 60 }) };
      }) } });
    }
    assert.ok(rest && url.startsWith('https://api.bybit.com/v5/market/tickers?'));
    return Response.json(rest());
  };
  const monitor = createMonitorData({ now: () => now, log: quiet, perpetual: {
    exchanges: [{ id: exchange, name: exchange, kind: 'cex' }], observationIntervalMs, discoveryIntervalMs, retryMs,
    ...(exchange === 'gate' ? { discover: async () => symbols.map(symbol => ({
      ...quote(symbol, { exchange }), id: `${exchange}:${symbol}`, fundingIntervalHours: directoryHours(symbol),
    })) } : {}),
    subscriptions: (_exchange, markets) => [{
      url: 'wss://venue.invalid/', markets,
      ...(rest ? { snapshot: options => fetchBookSnapshots(exchange, markets, options) } : {}),
    }],
    WebSocketImpl: VenueSocket, fetchImpl,
  } });
  t.after(() => monitor.close?.());
  const legacy = new Map<string, PerpetualQuote>();
  monitor.stream('monitor.perpetual.quotes', null, event => {
    const frame = JSON.parse(JSON.stringify(event)) as FeedEvent;
    if (frame.type === 'quotes') for (const row of frame.quotes) legacy.set(row.symbol, row);
  }, new AbortController().signal);
  await waitFor(() => sockets.at(-1)?.readyState === 1);
  return {
    legacy, sockets, rank: () => rankFunding(monitor.fundingFeed.read(), now),
    advance: (at: number) => { now = at; },
    receive: (data: unknown, at = now) => { now = at; sockets.at(-1)!.emit('message', data); },
  };
}

function bybitPacket(type: 'snapshot' | 'delta', ts: number, fields: Record<string, unknown>, symbol = 'AUSDT') {
  return { topic: `tickers.${symbol}`, type, ts, data: { symbol, ...fields } };
}

test('Bybit 排行跨期不沿用旧费率，允许新费率先到、倒计时先到和断线后恢复', async t => {
  const replay = await replayVenue(t, 'bybit', ['AUSDT', 'BUSDT'], { directoryHours: () => 1, retryMs: 10 });
  const due = NOW + 1_000;
  for (const symbol of ['AUSDT', 'BUSDT']) {
    replay.receive(bybitPacket('snapshot', NOW, { fundingRate: '0.001', nextFundingTime: String(due) }, symbol));
  }
  assert.deepEqual(replay.rank().rows.map(r => r.annualizedRate), [8.76, 8.76]); // 0.1% × 24 × 365
  replay.advance(due);
  assert.equal(replay.rank().coverage.stale, 2);
  const countdown = { nextFundingTime: String(due + 3_600_000) };
  replay.receive(bybitPacket('delta', due + 1, countdown), due + 1);
  replay.receive(bybitPacket('delta', due + 2, { fundingRate: '0' }, 'BUSDT'), due + 2);
  assert.deepEqual(replay.rank().rows.map(r => [r.symbol, r.annualizedRate]), [['BUSDT', 0]]);
  replay.receive(bybitPacket('delta', due + 3, countdown, 'BUSDT'), due + 3);
  replay.receive(bybitPacket('delta', due + 4, { fundingRate: '-0.0005' }), due + 4);
  assert.deepEqual(replay.rank().rows.map(r => [r.symbol, r.annualizedRate]), [['BUSDT', 0], ['AUSDT', -4.38]]);
  replay.sockets[0]!.emit('close');
  await waitFor(() => replay.sockets.length >= 2 && replay.sockets.at(-1)!.readyState === 1);
  replay.receive(bybitPacket('snapshot', due + 5, countdown), due + 5);
  assert.deepEqual(replay.rank().rows, [], '重连后的倒计时不能单独恢复费率');
  replay.receive(bybitPacket('delta', due + 6, { fundingRate: '0.001' }), due + 6);
  assert.deepEqual(replay.rank().rows.map(r => r.annualizedRate), [8.76]);
});

test('Bybit 同毫秒更新倒计时不能把上一期费率带入下一期，正反顺序接收新零费率均有效', async t => {
  const replay = await replayVenue(t, 'bybit', ['AUSDT', 'BUSDT'], { directoryHours: () => 1 });
  const due = NOW + 1_000;
  for (const symbol of ['AUSDT', 'BUSDT']) {
    replay.receive(bybitPacket('snapshot', NOW, { fundingRate: '0.001', nextFundingTime: due }, symbol));
  }
  // A has exactly the same source time. B's newer venue clock is clamped to the same local millisecond.
  const next = { nextFundingTime: due + 3_600_000 };
  replay.receive(bybitPacket('delta', NOW, next));
  replay.receive(bybitPacket('delta', due, next, 'BUSDT'));
  assert.equal(replay.rank().coverage.eligible, 2);
  replay.advance(due);
  assert.deepEqual(replay.rank().rows, []);
  replay.receive(bybitPacket('delta', due, { fundingRate: '0' }));
  replay.receive(bybitPacket('delta', due, { fundingRate: '0' }, 'BUSDT'));
  replay.receive(bybitPacket('delta', NOW, { fundingRate: '0.003', nextFundingTime: due }));
  assert.deepEqual(replay.rank().rows.map(row => row.annualizedRate), [0, 0]);
});

test('Bybit 新倒计时先到、旧期费率后到时按费率源时跨期，保留新期零值与本机时效', async t => {
  const replay = await replayVenue(t, 'bybit', ['AUSDT'], { directoryHours: () => 1 });
  const due = NOW + 1_000;
  replay.receive(bybitPacket('snapshot', NOW, { fundingRate: '0.001', nextFundingTime: due }));
  replay.receive(bybitPacket('delta', due, { nextFundingTime: due + 3_600_000 }), NOW);
  replay.receive(bybitPacket('delta', NOW + 500, { fundingRate: '0.002' }), NOW + 500);
  const row = replay.legacy.get('AUSDT')!;
  assert.deepEqual([row.nextFundingAtUpdatedAt, row.fundingAt, row.nextFundingAt], [NOW, NOW + 500, due + 3_600_000]);
  replay.advance(due - 1);
  assert.deepEqual(replay.rank().rows.map(r => r.annualizedRate), [17.52]);
  replay.advance(due);
  assert.deepEqual(replay.rank().rows, [], '较晚入队的上期费率不能跨结算');
  replay.receive(bybitPacket('delta', due, { fundingRate: '0' }));
  replay.receive(bybitPacket('delta', NOW + 750, { fundingRate: '0.003' }), due + 1);
  replay.advance(due + 300_000);
  assert.deepEqual(replay.rank().rows.map(r => r.annualizedRate), [0]);
  replay.advance(due + 300_001);
  assert.equal(replay.rank().coverage.stale, 1);
});

test('Bybit 交易所先于本机跨期的新零值不被截平时钟误杀，时效仍以上次接收为限', async t => {
  const replay = await replayVenue(t, 'bybit', ['AUSDT', 'BUSDT'], { directoryHours: () => 1 });
  const due = NOW + 1_000;
  const next = { nextFundingTime: due + 3_600_000 };
  for (const symbol of ['AUSDT', 'BUSDT']) {
    replay.receive(bybitPacket('snapshot', NOW, { fundingRate: '0.001', nextFundingTime: due }, symbol));
  }
  replay.receive(bybitPacket('delta', due, next));
  for (const symbol of ['AUSDT', 'BUSDT']) replay.receive(bybitPacket('delta', due, { fundingRate: '0' }, symbol));
  replay.advance(due);
  assert.deepEqual(replay.rank().rows.map(row => [row.annualizedRate, row.sourceAt]), [[0, due], [0, due]]);
  replay.receive(bybitPacket('delta', due + 1, next, 'BUSDT'), due + 1);
  assert.equal(replay.rank().coverage.eligible, 2);
  replay.advance(NOW + 300_001);
  assert.equal(replay.rank().coverage.stale, 2, '只保留结算期次依据，仍在接收后五分钟过期');
});

test('Bybit 首次缺周期走目录，WS 增量及 REST 缺字段均保留已确认的结算周期', async t => {
  const replay = await replayVenue(t, 'bybit', ['AUSDT'], { rest: () => ({
    time: NOW + 3_000, result: { list: [{ symbol: 'AUSDT', fundingRate: '0.0003' }] },
  }) });
  replay.receive(bybitPacket('snapshot', NOW, { fundingRate: '0.0001' }));
  assert.equal(replay.rank().rows[0]?.intervalHours, 8);
  replay.receive(bybitPacket('snapshot', NOW + 1_000, { fundingIntervalHour: '1', fundingRate: '0.0001' }), NOW + 1_000);
  replay.receive(bybitPacket('delta', NOW + 2_000, { fundingRate: '0.0002' }), NOW + 2_000);
  assert.deepEqual(replay.rank().rows.map(row => [row.intervalHours, row.rate8h]), [[1, 0.0016]]);
  assert.equal(replay.legacy.get('AUSDT')?.fundingIntervalHoursUpdatedAt, NOW + 1_000);
  replay.advance(NOW + 3_000);
  await waitFor(() => replay.rank().rows[0]?.transport === 'rest');
  assert.equal(replay.rank().rows[0]?.intervalHours, 1);
  assert.equal(replay.legacy.get('AUSDT')?.fundingRate, 0.0003);
  replay.receive(bybitPacket('delta', NOW + 4_000, { fundingIntervalHour: '4' }), NOW + 4_000);
  assert.equal(replay.legacy.get('AUSDT')?.fundingRate, null);
  assert.deepEqual(replay.rank().rows, []);
  replay.receive(bybitPacket('delta', NOW + 5_000, { fundingRate: '0.0004' }), NOW + 5_000);
  assert.deepEqual(replay.rank().rows.map(row => [row.intervalHours, row.rate8h]), [[4, 0.0008]]);
});

test('Bybit 目录换代后以新费率采用新兜底周期，保留 ticker 明确确认的同值周期', async t => {
  let directoryHours = 8;
  const replay = await replayVenue(t, 'bybit', ['AUSDT', 'BUSDT'], { directoryHours: () => directoryHours, discoveryIntervalMs: 25 });
  for (const symbol of ['AUSDT', 'BUSDT']) replay.receive(bybitPacket('snapshot', NOW, { fundingRate: '0.0001' }, symbol));
  replay.receive(bybitPacket('delta', NOW + 1, { fundingIntervalHour: '8' }, 'BUSDT'), NOW + 1);
  assert.deepEqual(replay.rank().rows.map(row => [row.symbol, row.intervalHours]), [['AUSDT', 8], ['BUSDT', 8]]);

  const original = replay.sockets[0]!;
  directoryHours = 1;
  replay.advance(NOW + 2_000);
  await waitFor(() => replay.sockets.length === 2 && replay.sockets[1]?.readyState === 1);
  assert.equal(original.readyState, 3);
  original.emit('message', bybitPacket('delta', NOW + 1_900, { fundingRate: '0.009' }));
  replay.receive(bybitPacket('delta', NOW - 1, { fundingRate: '0.003' }));
  replay.receive(bybitPacket('delta', NOW, { fundingRate: '0.0001' }));
  assert.deepEqual(replay.rank().rows, []);
  assert.equal(replay.legacy.get('AUSDT')?.fundingIntervalHours, null, '同源重放不能让旧费率配上新周期');
  assert.equal(replay.legacy.get('AUSDT')?.fundingAt, NOW);

  for (const symbol of ['AUSDT', 'BUSDT']) replay.receive(bybitPacket('delta', NOW + 2_000, { fundingRate: '0.0002' }, symbol));
  assert.deepEqual(replay.rank().rows.map(row => [row.symbol, row.intervalHours, row.rate8h, row.sourceAt]),
    [['AUSDT', 1, 0.0016, NOW + 2_000], ['BUSDT', 8, 0.0002, NOW + 2_000]]);
  assert.equal(replay.legacy.get('AUSDT')?.fundingIntervalHoursUpdatedAt, NOW + 2_000);
  assert.equal(replay.legacy.get('BUSDT')?.fundingIntervalHoursUpdatedAt, NOW + 1);
});

test('Bybit 完整目录从 8 小时到 1 小时、空值再到 4 小时，换代保留待广播的资金费证据', async t => {
  let directoryHours: number | null = 8;
  const replay = await replayVenue(t, 'bybit', ['AUSDT', 'BUSDT', 'CUSDT'], {
    directoryHours: symbol => symbol === 'AUSDT' ? directoryHours : null, discoveryIntervalMs: 25, observationIntervalMs: 60_000,
  });
  const rate = (symbol: string, offset: number, value: string) => replay.receive(bybitPacket('delta', NOW + offset, { fundingRate: value }, symbol));
  const rows = () => replay.rank().rows.map(row => [row.symbol, row.intervalHours, row.rate8h]);
  async function rotate(hours: number | null, offset: number) {
    const original = replay.sockets.at(-1)!;
    directoryHours = hours;
    replay.advance(NOW + offset);
    await waitFor(() => replay.sockets.at(-1) !== original && replay.sockets.at(-1)?.readyState === 1);
    assert.equal(original.readyState, 3);
    return original;
  }

  rate('AUSDT', 0, '0.0001');
  replay.receive(bybitPacket('snapshot', NOW, {
    fundingRate: '0.0001', fundingIntervalHour: '8', bid1Price: '99', bid1Size: '1', ask1Price: '101', ask1Size: '1',
  }, 'BUSDT'));
  rate('CUSDT', 0, '0.01');
  assert.deepEqual(rows(), [['AUSDT', 8, 0.0001], ['BUSDT', 8, 0.0001]]);
  assert.equal(replay.legacy.size, 0, '换代前资金费还在待广播批次');

  const original = await rotate(1, 2_000);
  const carried = replay.legacy.get('BUSDT')!;
  assert.deepEqual([carried.fundingIntervalHours, carried.bid, carried.ask], [8, null, null], '待广播的旧盘口不随资金费证据进入新代');
  original.emit('message', bybitPacket('delta', NOW + 1_900, { fundingRate: '0.009' }));
  rate('AUSDT', -1, '0.004');
  rate('AUSDT', 0, '0.0001');
  rate('BUSDT', 2_000, '0.0002');
  assert.deepEqual(rows(), [['BUSDT', 8, 0.0002]]);
  rate('AUSDT', 2_000, '0.0002');
  assert.deepEqual(rows(), [['AUSDT', 1, 0.0016], ['BUSDT', 8, 0.0002]]);

  await rotate(null, 3_000);
  rate('BUSDT', 3_000, '0.0003');
  assert.equal(replay.rank().coverage.missing, 2, '目录空值立即使 A 缺数');
  rate('AUSDT', 3_000, '0.0003');
  assert.deepEqual(rows(), [['BUSDT', 8, 0.0003]]);
  assert.equal(replay.rank().coverage.missing, 2);

  await rotate(4, 4_000);
  rate('AUSDT', 2_999, '0.005');
  rate('AUSDT', 3_000, '0.0003');
  rate('AUSDT', 3_000, '0.006');
  rate('BUSDT', 4_000, '0.0003');
  assert.deepEqual(rows(), [['BUSDT', 8, 0.0003]]);
  assert.equal(replay.rank().coverage.missing, 2);
  rate('AUSDT', 4_000, '0.0004');
  assert.deepEqual(rows(), [['AUSDT', 4, 0.0008], ['BUSDT', 8, 0.0003]]);
  assert.equal(replay.rank().coverage.missing, 1, '从未获得周期的 C 始终缺数');
});

test('Bybit 较早的明确 WS 周期独立于较新 REST 费率，配对后才恢复排行', async t => {
  const replay = await replayVenue(t, 'bybit', ['AUSDT'], { rest: () => ({
    time: NOW + 1_200, result: { list: [{ symbol: 'AUSDT', fundingRate: '0.0002' }] },
  }) });
  replay.advance(NOW + 1_200);
  await waitFor(() => replay.rank().rows[0]?.transport === 'rest');
  assert.equal(replay.rank().rows[0]?.rate8h, 0.0002);

  replay.receive(bybitPacket('snapshot', NOW + 1_000, { fundingIntervalHour: '1', fundingRate: '0.0008' }), NOW + 1_400);
  const legacy = replay.legacy.get('AUSDT')!;
  assert.deepEqual([legacy.fundingRate, legacy.fundingAt, legacy.fundingIntervalHours, legacy.fundingIntervalHoursUpdatedAt],
    [null, NOW + 1_200, 1, NOW + 1_000]);
  assert.deepEqual(replay.rank().rows, []);
  replay.receive(bybitPacket('delta', NOW + 1_100, { fundingRate: '0.003' }));
  replay.receive(bybitPacket('delta', NOW + 1_200, { fundingRate: '0.0002' }));
  replay.receive(bybitPacket('delta', NOW + 1_200, { fundingRate: '0.006' }));
  assert.deepEqual(replay.rank().rows, []);

  replay.receive(bybitPacket('delta', NOW + 1_200, { fundingIntervalHour: '1', fundingRate: '0.0002' }));
  assert.deepEqual(replay.rank().rows.map(row => [row.rate8h, row.sourceAt]), [[0.0016, NOW + 1_200]]);
  replay.receive(bybitPacket('delta', NOW + 1_500, { fundingRate: '0.0004' }), NOW + 1_500);
  replay.receive(bybitPacket('delta', NOW + 1_100, { fundingIntervalHour: '4' }));
  assert.deepEqual(replay.rank().rows.map(row => [row.intervalHours, row.rate8h, row.sourceAt]), [[1, 0.0032, NOW + 1_500]]);
});

test('Bybit 拒绝迟到 REST 的同源周期冲突，只有等时同值能确认配对', async t => {
  const replay = await replayVenue(t, 'bybit', ['AUSDT', 'BUSDT'], { rest: () => ({
    time: NOW + 1_000, result: { list: [
      { symbol: 'AUSDT', fundingIntervalHour: '8', fundingRate: '0.0008' },
      { symbol: 'BUSDT', fundingIntervalHour: '8', fundingRate: '0.0008', bid1Price: '99', bid1Size: '1' },
    ] },
  }) });
  const currentRows = () => replay.rank().rows.map(row => [row.symbol, row.intervalHours, row.rate8h]);
  const legacyFunding = (symbol: string) => {
    const row = replay.legacy.get(symbol);
    return [row?.fundingIntervalHours, row?.fundingRate];
  };
  for (const symbol of ['AUSDT', 'BUSDT']) replay.receive(bybitPacket('snapshot', NOW + 1_000,
    { fundingIntervalHour: '1' }, symbol), NOW + 1_000);
  replay.receive(bybitPacket('delta', NOW + 1_001, { fundingRate: '0.0002' }), NOW + 1_001);
  assert.deepEqual(currentRows(), [['AUSDT', 1, 0.0016]]);
  await waitFor(() => replay.legacy.get('BUSDT')?.bid === 99);
  assert.deepEqual(legacyFunding('AUSDT'), [1, 0.0002]);
  assert.deepEqual(legacyFunding('BUSDT'), [1, null]);

  replay.receive(bybitPacket('delta', NOW + 1_002, { fundingRate: '0.0003' }), NOW + 1_002);
  assert.deepEqual(currentRows(), [['AUSDT', 1, 0.0024]]);
  assert.deepEqual(legacyFunding('AUSDT'), [1, 0.0003]);
  replay.receive({ ...bybitPacket('delta', NOW + 1_003, { fundingIntervalHour: '4', fundingRate: '0.009' }), ts: undefined }, NOW + 1_003);
  assert.deepEqual(currentRows(), [['AUSDT', 1, 0.0024]]);

  replay.receive(bybitPacket('delta', NOW + 1_003, { fundingRate: '0.0004' }, 'BUSDT'));
  replay.receive(bybitPacket('delta', NOW + 1_003, { fundingIntervalHour: '2' }, 'BUSDT'));
  replay.receive(bybitPacket('delta', NOW + 1_003, { fundingIntervalHour: '3', fundingRate: '0.0004' }, 'BUSDT'));
  assert.deepEqual(legacyFunding('BUSDT'), [2, null]);
  assert.deepEqual(currentRows(), [['AUSDT', 1, 0.0024]]);
  replay.receive(bybitPacket('delta', NOW + 1_003, { fundingIntervalHour: '2', fundingRate: '0.0004' }, 'BUSDT'));
  assert.deepEqual(legacyFunding('BUSDT'), [2, 0.0004]);
  assert.deepEqual(currentRows(), [['AUSDT', 1, 0.0024], ['BUSDT', 2, 0.0016]]);
});

test('Gate 资金费采用每条 ticker 的毫秒或微秒时刻，过期行不会被新封包续期', async t => {
  const replay = await replayVenue(t, 'gate', ['A_USDT', 'B_USDT', 'C_USDT', 'D_USDT', 'E_USDT']);
  const message = (result: Record<string, unknown>[], times: Record<string, unknown> = {}) => ({
    channel: 'futures.tickers', event: 'update', ...times, result,
  });
  replay.receive(message([
    { contract: 'A_USDT', t: NOW - 300_001, funding_rate: '0.005' },
    { contract: 'B_USDT', t_us: String((NOW - 200) * 1_000 + 700), funding_rate: '0.0004' },
    { contract: 'C_USDT', t: 0, funding_rate: '0.0003' },
  ], { time_ms: NOW }));
  replay.receive(message([{ contract: 'D_USDT', funding_rate: '0.0002' }], { time: (NOW - 1_000) / 1_000 }));
  replay.receive(message([{ contract: 'E_USDT', funding_rate: '0.0001' }]));
  const snapshot = replay.rank();
  assert.deepEqual(snapshot.rows.map(row => [row.symbol, row.sourceAt, row.receivedAt]),
    [['B_USDT', NOW - 200, NOW], ['C_USDT', NOW, NOW], ['D_USDT', NOW - 1_000, NOW], ['E_USDT', null, NOW]]);
  assert.equal(snapshot.coverage.stale, 1);
  assert.equal(replay.legacy.get('A_USDT')?.fundingAt, NOW - 300_001);
});

test('容差内领先的资金费按交易所源时保序，费率和来源证据一起更新', async t => {
  const replay = await replayVenue(t, 'bybit', ['AUSDT']);
  const firstFunding = NOW + 3_600_000;
  replay.receive(bybitPacket('snapshot', NOW + 3_000,
    { fundingRate: '0.0003', fundingIntervalHour: '1', nextFundingTime: firstFunding }));
  const current = replay.rank().rows;
  assert.deepEqual(current.map(row => [row.fundingRate, row.sourceAt, row.receivedAt]), [[0.0003, NOW + 3_000, NOW]]);
  replay.receive(bybitPacket('delta', NOW + 2_000,
    { fundingRate: '0.006', fundingIntervalHour: '4', nextFundingTime: firstFunding + 1_000 }), NOW + 1);
  assert.deepEqual(replay.rank().rows, current);
  assert.equal(replay.legacy.get('AUSDT')?.nextFundingAt, firstFunding);
  replay.receive(bybitPacket('delta', NOW + 4_000, { fundingRate: '0.0003' }));
  replay.receive(bybitPacket('delta', NOW + 4_500, { fundingRate: '0.0003' }));
  const confirmed = replay.rank().rows;
  assert.deepEqual(confirmed.map(row => [row.fundingRate, row.sourceAt, row.receivedAt]), [[0.0003, NOW + 4_500, NOW + 1]]);
  replay.receive(bybitPacket('delta', NOW + 4_500, { fundingRate: '0.0003', markPrice: '100' }), NOW + 2);
  replay.receive(bybitPacket('delta', NOW + 5_003, { fundingRate: '0.007' }));
  assert.deepEqual(replay.rank().rows, confirmed);
  replay.advance(NOW + 300_001);
  assert.equal(replay.rank().coverage.eligible, 1);
  replay.advance(NOW + 300_002);
  assert.equal(replay.rank().coverage.stale, 1);
});

test('损坏或过期的私有检查点冷启动后重新采集', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'tp-funding-checkpoint-'));
  const now = () => NOW + 2 * 86_400_000;
  const log: string[] = [];
  const feed = { read: () => [], retain: () => () => {} };
  const signal = new AbortController().signal;
  const file = join(directory, checkpointName);
  async function read(body: string) {
    await writeFile(file, body);
    const ranker = createFundingRankingData({ feed, directory, now, log: line => log.push(line) });
    try { return await ranker.call(FUNDING_RANKING_OPERATION, null, signal); }
    finally { ranker.close?.(); }
  }
  try {
    const expired = rankFunding([{ id: 'binance', name: 'Binance', online: true, failed: false, contracts: [{
      market: { symbol: 'AUSDT', quoteCurrency: 'USDT' }, quote: rankingQuote('AUSDT', 0, 8, NOW),
      observation: { sourceAt: NOW, receivedAt: NOW, transport: 'ws', connected: true },
    }] }], NOW);
    assert.deepEqual(await read(JSON.stringify(expired)), rankFunding([], now()));
    assert.equal(log.length, 0);
    assert.deepEqual(await read('{"invalid"'), rankFunding([], now()));
    assert.equal(log.length, 1);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('createMarketServer().close() 幂等并等待资金费排行在途检查点落盘完成', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'tp-funding-close-flush-'));
  const socketPath = process.platform === 'win32'
    ? `\\\\.\\pipe\\tp-funding-close-${randomUUID()}`
    : join(directory, 'market.sock');
  const feed = {
    read: () => [{
      id: 'binance', name: 'Binance', online: true, failed: false,
      contracts: [{
        market: { symbol: 'AUSDT', quoteCurrency: 'USDT' },
        quote: rankingQuote('AUSDT', 0.0002, 8, NOW),
        observation: { sourceAt: NOW, receivedAt: NOW, transport: 'ws' as const, connected: true },
      }],
    }],
    retain: () => () => {},
  };
  const fundingRanking = createFundingRankingData({ feed, directory, now: () => NOW, log: quiet });
  const service = createMarketServer({ fundingRanking }, 'ranking-close');
  try {
    service.server.listen(socketPath);
    await once(service.server, 'listening');
    const result = await fundingRanking.call(FUNDING_RANKING_OPERATION, null, new AbortController().signal);
    assert.equal((result as { rows: unknown[] }).rows.length, 1);
    const first = service.close();
    const second = service.close();
    assert.strictEqual(first, second, '重复调用 service.close() 应复用同一次关闭承诺');
    await first;
    const saved = JSON.parse(await readFile(join(directory, checkpointName), 'utf8')) as { rows: { symbol: string }[] };
    assert.equal(saved.rows[0]?.symbol, 'AUSDT');
  } finally {
    await service.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('createMarketServer().close() 在单模块同步抛错、异步拒绝、延迟收口与未监听状态下均安全收敛', async () => {
  let deferredDone = false;
  let releaseDeferred!: () => void;
  const deferred = new Promise<void>(resolve => { releaseDeferred = () => { deferredDone = true; resolve(); }; });
  const closedGroups: string[] = [];
  const noop = async () => null;
  const unstarted = createMarketServer({
    throws: { call: noop, close() { closedGroups.push('throws'); throw new Error('sync close failure'); } },
    deferred: { call: noop, close() { closedGroups.push('deferred'); return deferred; } },
    rejects: { call: noop, close() { closedGroups.push('rejects'); return Promise.reject(new Error('async close failure')); } },
  }, 'close-edge');
  const first = unstarted.close();
  const second = unstarted.close();
  assert.strictEqual(first, second, '未监听且有同步抛错时仍须复用同一关闭承诺');
  assert.deepEqual(closedGroups, ['throws', 'deferred', 'rejects'], '前面模块同步抛错不得阻断后续模块关闭');
  let settled = false;
  void first.then(() => { settled = true; });
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(settled, false, '在途异步模块关闭未完成前 close() 不得提前 resolve');
  releaseDeferred();
  await first;
  assert.equal(deferredDone, true);
  assert.equal(settled, true);
});

test('P1-3：rankFunding 从全量有效合约计算 topAbsApr，极端负费率不被 Top-30 截断遮蔽且兼容旧版快照解析', () => {
  const now = Date.UTC(2026, 11, 1, 12, 0, 0);
  const contracts = [
    ...Array.from({ length: 32 }, (_, i) => ({
      market: { symbol: `POS${i}USDT`, quoteCurrency: 'USDT' },
      quote: {
        exchange: 'bybit', symbol: `POS${i}USDT`, base: `POS${i}`, quoteCurrency: 'USDT', multiplier: 1,
        bid: 100, ask: 100.1, mark: 100, last: null,
        fundingRate: 0.0001 + i * 0.00001, fundingIntervalHours: 8, nextFundingAt: now + 3_600_000,
        fundingAt: now - 1_000, receivedAt: now - 1_000, sourceTime: now - 1_000, transport: 'ws' as const,
      },
      observation: { sourceAt: now - 1_000, receivedAt: now - 1_000, transport: 'ws' as const, connected: true },
    })),
    {
      market: { symbol: 'SQUEEZEUSDT', quoteCurrency: 'USDT' },
      quote: {
        exchange: 'bybit', symbol: 'SQUEEZEUSDT', base: 'SQUEEZE', quoteCurrency: 'USDT', multiplier: 1,
        bid: 100, ask: 100.1, mark: 100, last: null,
        fundingRate: -0.0025, fundingIntervalHours: 8, nextFundingAt: now + 3_600_000,
        fundingAt: now - 1_000, receivedAt: now - 1_000, sourceTime: now - 1_000, transport: 'ws' as const,
      },
      observation: { sourceAt: now - 1_000, receivedAt: now - 1_000, transport: 'ws' as const, connected: true },
    },
  ];
  const snap = rankFunding([{ id: 'bybit', name: 'Bybit', online: true, failed: false, contracts }], now);
  assert.equal(snap.coverage.eligible, 33);
  assert.equal(snap.rows.length, 30);
  assert.equal(snap.rows.some(r => r.symbol === 'SQUEEZEUSDT'), false, '前 30 条均为正费率，极端负费率已被截出 rows');
  const expectedAbsApr = Math.abs(-0.0025 * 3 * 365);
  assert.ok(Math.abs((snap.topAbsApr ?? 0) - expectedAbsApr) < 1e-9, `topAbsApr 应覆盖全量负费率：${snap.topAbsApr}`);
  const parsed = parseFundingRankingSnapshot(snap);
  assert.equal(parsed.topAbsApr, snap.topAbsApr);
  const { topAbsApr: _omitted, ...legacy } = snap;
  assert.equal(parseFundingRankingSnapshot(legacy).topAbsApr, undefined, '旧版不含 topAbsApr 的快照仍兼容解析');
});
