import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { rankFunding } from '../src/funding-ranking/rank.ts';
import { FUNDING_RANKING_OPERATION } from '../src/funding-ranking/snapshot.ts';
import { readFundingRankingSnapshot } from '../src/market/funding-ranking-client.ts';
import { createFundingRankingData } from '../src/market/funding-ranking-data.ts';
import { createMarketClient, MarketError } from '../src/market/ipc.ts';
import { createMonitorData } from '../src/market/monitor-data.ts';
import { createMarketServer } from '../src/market/server.ts';
import type { PerpetualUpdate } from '../src/vendor/perpetual-stream.mjs';

const NOW = Date.UTC(2026, 11, 3);
const books = ['AUSDT', 'BUSDT', 'CUSDT', 'DUSDT'];
const checkpointName = 'funding-ranking.json';
const quiet = () => {};

function quote(symbol: string, fields: Partial<PerpetualUpdate> = {}): PerpetualUpdate {
  return { exchange: 'binance', symbol, base: symbol.slice(0, -4), quoteCurrency: 'USDT', ...fields };
}

async function waitFor(condition: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = performance.now() + 5_000;
  while (!await condition()) {
    assert.ok(performance.now() < deadline, '等待公开行情场景超时');
    await delay(10);
  }
}

test('按统一周期排名保留零与负费率，排除缺失、过期和下架，用固定顺序截取前 30 条', () => {
  function contract(symbol: string, rate: number | null, hours: number | null, at = NOW) {
    return { market: { symbol, quoteCurrency: 'USDT' },
      quote: { fundingAt: at, fundingRate: rate, fundingIntervalHours: hours },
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
    emit(type: string, ...updates: PerpetualUpdate[]) { this.listeners.get(type)?.({ data: JSON.stringify(updates) }); }
  }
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
    venue.emit('message',
      quote('AUSDT', { fundingRate: 0.0002, fundingIntervalHours: 8, sourceTime: NOW - 750 }),
      quote('BUSDT', { fundingRate: 0.0001, fundingIntervalHours: 1, sourceTime: null }),
      quote('CUSDT', { fundingRate: 0, fundingIntervalHours: 8, sourceTime: NOW }),
      quote('DUSDT', { fundingRate: 0.1, sourceTime: NOW }));
    await waitFor(() => legacyQuotes > 0);
    const live = await readFundingRankingSnapshot(client);
    assert.equal(live.status, 'partial');
    assert.equal(live.coverage.missing, 1);
    assert.equal(discoveries, 1);
    assert.equal(sockets.length, 1);
    assert.deepEqual(live.rows.map(row => [row.symbol, row.sourceAt, row.receivedAt]), [['BUSDT', null, NOW], ['AUSDT', NOW - 750, NOW], ['CUSDT', NOW, NOW]]);
    now += 1_000;
    venue.emit('message', quote('AUSDT', { mark: 100, sourceTime: now }), quote('AUSDT', { fundingRate: 1, sourceTime: NOW - 1_000 }));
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
    sockets.at(-1)!.emit('message', quote('AUSDT', { fundingRate: -0.001, fundingIntervalHours: 8, sourceTime: now }));
    const fresh = await readFundingRankingSnapshot(client);
    assert.equal(fresh.status, 'partial');
    assert.deepEqual(fresh.rows.map(row => row.fundingRate), [-0.001]);
    await waitFor(async () => JSON.parse(await readFile(join(directory, checkpointName), 'utf8')).generatedAt === now);
  } finally { unsubscribe?.(); client.close(); service.close(); await rm(directory, { recursive: true, force: true }); }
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
      market: { symbol: 'AUSDT', quoteCurrency: 'USDT' }, quote: { fundingRate: 0, fundingIntervalHours: 8, fundingAt: NOW },
      observation: { sourceAt: NOW, receivedAt: NOW, transport: 'ws', connected: true },
    }] }], NOW);
    assert.deepEqual(await read(JSON.stringify(expired)), rankFunding([], now()));
    assert.equal(log.length, 0);
    assert.deepEqual(await read('{"invalid"'), rankFunding([], now()));
    assert.equal(log.length, 1);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
