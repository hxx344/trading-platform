import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdtempDisposableSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createVenueFeeds } from '../src/market/venue-feeds.ts';
import { createMarketClient, type MarketClient, type MarketOperations } from '../src/market/ipc.ts';
import { createMarketServer } from '../src/market/server.ts';
import { remoteCrossexReaders } from '../src/service/remote-venue-feeds.ts';
import { createPublicClients } from '../src/vendor/crossex/clients.mjs';
import { createFundingClient } from '../src/vendor/crossex/funding-client.mjs';
import { createCandleReader } from '../src/vendor/crossex/candle-reader.mjs';

const controller = () => new AbortController();
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; }
const identity = { exchange: 'binance', symbol: 'BTCUSDT', base: 'BTC', rawBase: 'BTC', quoteCurrency: 'USDT', counterCurrency: 'USDT',
  settlementCurrency: 'USDT', collateralCurrency: 'USDT', crossexSymbol: 'BINANCE_FUTURE_BTC_USDT', contractKind: 'linear', multiplier: 1,
  identityVerified: true, identitySource: 'exchange-instrument-metadata', assetClass: 'crypto', identityScope: 'manual', nativeUnit: '1', comparable: true };
function connection(service: Pick<Required<MarketOperations>, 'call' | 'stream'>, observe?: (op: string, frame: Record<string, unknown>) => void) {
  let generation: string | null = 'one';
  const sent: { op: string; input: unknown }[] = [];
  const peer: MarketClient = {
    epoch: () => generation,
    async call<T>(op: string, input: unknown, signal = controller().signal) {
      sent.push({ op, input }); return JSON.parse(JSON.stringify(await service.call(op, input, signal))) as T;
    },
    stream(op, input, { data }) {
      sent.push({ op, input }); const local = controller();
      service.stream(op, input, frame => { const wire = JSON.parse(JSON.stringify(frame)); observe?.(op, wire); data(wire); }, local.signal);
      return () => local.abort();
    },
  };
  return { peer, sent, generation(value: string | null) { generation = value; } };
}

test('public operations reject unknown fields, mixed identities, invalid intervals and unbounded history before a reader runs', async t => {
  const calls: string[] = [], read = async () => { calls.push('read'); return []; };
  const feeds = createVenueFeeds({ depth: { loadDepth: read, loadManualDepth: read }, candles: read,
    funding: { read, current: read }, resolveLighter: async () => ({ symbol: 'BTC', marketId: 2 }) });
  t.after(() => feeds.close?.()); const signal = controller().signal;
  const comparable = { ...identity, identityScope: 'comparable' };
  const lighter = { ...identity, exchange: 'lighter', symbol: 'BTC', quoteCurrency: 'USDC', counterCurrency: 'USDC',
    collateralCurrency: 'USDC', settlementCurrency: 'USDC', crossexSymbol: 'LIGHTER_FUTURE_BTC_USDC', marketId: 1 };
  const to = Date.now();
  for (const [op, input] of [
    ['crossex.candles', { quote: identity, interval: '2s' }], ['crossex.candles', { quote: lighter, interval: '1h' }],
    ['crossex.candles', { quote: identity, interval: '1m', from: to }], ['crossex.candles', { quote: identity, interval: '1m', to }],
    ['crossex.candles', { quote: identity, interval: '1m', from: Math.floor(to / 60000) * 60000 - 240 * 60000, to }],
    ['crossex.manualDepth', { quote: { ...identity, crossexSymbol: 'BYBIT_FUTURE_BTC_USDT' } }],
    ['crossex.manualDepth', { quote: { ...identity, apiKey: 'invalid' } }],
    ['crossex.fundingHistory', { quote: comparable, from: to + 1, to }],
    ['crossex.fundingHistory', { quote: comparable, from: to - 367 * 86400000, to }],
    ['crossex.fundingHistory', { quote: comparable, from: to - 60000, to, cursor: 'unbounded' }],
    ['crossex.orders', { url: 'https://invalid.example' }],
  ] as const) await assert.rejects(feeds.call(op, input, signal));
  assert.throws(() => feeds.stream('crossex.terminal', { symbol: identity.crossexSymbol, channel: 'orders' }, () => {}, signal));
  assert.deepEqual(calls, []);
  await feeds.call('crossex.fundingHistory', { quote: comparable, from: to - 60000, to }, signal);
  assert.equal(calls.length, 1);
});

test('CrossEx requests the exact missing candle range through the market socket and the native reader', async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), 'tp-crossex-candles-'));
  const socket = process.platform === 'win32' ? `\\\\.\\pipe\\candles-${randomUUID()}` : join(dir.path, 'rpc.sock');
  const from = Math.floor(Date.now() / 60000) * 60000 - 91 * 60000, to = from + 119999;
  const requests: URL[] = [];
  const candles = createCandleReader({ fetcher: async url => {
    requests.push(new URL(url));
    return Response.json([[from, '1', '2', '1', '2', '3'], [from + 60000, '2', '2', '1', '1', '4']]);
  } });
  const feeds = createVenueFeeds({ candles });
  const server = createMarketServer({ crossex: feeds }, 'fixture');
  server.server.listen(socket); await once(server.server, 'listening');
  const peer = createMarketClient(socket), remote = remoteCrossexReaders(peer);
  try {
    const result = await remote.terminalOptions.candleReader(identity, '1m', undefined, { from, to });
    assert.deepEqual(result, [{ time: from, open: '1', high: '2', low: '1', close: '2', volume: '3' },
      { time: from + 60000, open: '2', high: '2', low: '1', close: '1', volume: '4' }]);
    assert.equal(requests.length, 1);
    assert.deepEqual(Object.fromEntries(requests[0]!.searchParams), { symbol: 'BTCUSDT', interval: '1m', limit: '2', startTime: String(from), endTime: String(to) });
  } finally { remote.terminalOptions.publicFeed.close(); peer.close(); server.close(); }
});

test('CrossEx binds the exact native identity and source timestamp to each confirmation generation', async t => {
  let at = Date.now() - 200, returned = identity.symbol;
  const read = async () => ({ exchange: 'binance', base: 'BTC', quoteCurrency: 'USDT', symbol: returned, at, bids: [[100, 5]], asks: [[101, 5]] });
  const feeds = createVenueFeeds({ depth: { loadDepth: read, loadManualDepth: read } }); t.after(() => feeds.close?.());
  const link = connection(feeds), remote = remoteCrossexReaders(link.peer);
  t.after(() => remote.terminalOptions.publicFeed.close());
  const depth = remote.marketOptions.manualDepthReader;
  const first = await depth({ ...identity, privateApiKey: 'excluded' });
  assert.deepEqual(link.sent[0].input, { quote: identity }); assert.equal(first.at, at); assert.equal(first.isCurrent(), true);
  link.generation(null); assert.equal(first.isCurrent(), false); link.generation('two'); assert.equal(first.isCurrent(), false);
  await assert.rejects(depth(identity), /来源时间/);
  at++; returned = 'ETHUSDT'; await assert.rejects(depth(identity), /身份/);
  returned = identity.symbol; const fresh = await depth(identity); assert.equal(fresh.isCurrent(), true);
  at -= 60_000; await assert.rejects(depth(identity), /过期/);
});

test('cancelled CrossEx readers preserve shared metadata until the remaining depth reader finishes', async t => {
  const entered = deferred<AbortSignal>(), release = deferred<void>();
  let catalogs = 0, depths = 0;
  const clients = createPublicClients({ fetcher: async (url, init) => {
    if (url.includes('exchangeInfo')) {
      catalogs++; entered.resolve(init!.signal!); await release.promise; init!.signal!.throwIfAborted();
      return Response.json({ symbols: [{ baseAsset: 'BTC', quoteAsset: 'USDT', marginAsset: 'USDT', symbol: 'BTCUSDT',
        underlyingType: 'COIN', underlyingSubType: [], contractType: 'PERPETUAL', status: 'TRADING' }] });
    }
    depths++; return Response.json({ bids: [['100', '2']], asks: [['101', '2']], T: Date.now() });
  } });
  const feeds = createVenueFeeds({ depth: clients }); t.after(() => feeds.close?.());
  const first = controller(), remaining = controller();
  const a = feeds.call('crossex.manualDepth', { quote: identity }, first.signal);
  const b = feeds.call('crossex.manualDepth', { quote: identity }, remaining.signal);
  const upstream = await entered.promise; first.abort();
  await assert.rejects(a); assert.equal(upstream.aborted, false);
  release.resolve(); const book = await b as { symbol: string };
  assert.equal(book.symbol, identity.symbol); assert.equal(catalogs, 1); assert.equal(depths, 1);
});

test('funding history aborts its native requests only after both callers cancel; private-free candles and temporary WS stop immediately', async t => {
  const entered = deferred<void>(), requests: AbortSignal[] = [];
  const fetcher = async (_url: string, init?: RequestInit): Promise<Response> => {
    const signal = init!.signal!; requests.push(signal); if (requests.length === 3) entered.resolve();
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  };
  const opened = deferred<void>(); let terminated = 0;
  class Socket extends EventEmitter {
    constructor() { super(); queueMicrotask(() => this.emit('open')); }
    send() { opened.resolve(); }
    terminate() { terminated++; }
  }
  const candleStarted = deferred<AbortSignal>();
  const candles = createCandleReader({ fetcher: async (_url, init) => {
    const signal = init!.signal!; candleStarted.resolve(signal);
    return new Promise<Response>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  } });
  const feeds = createVenueFeeds({ funding: createFundingClient({ fetcher, WebSocketImpl: Socket }), candles,
    resolveLighter: async () => ({ symbol: 'BTC', marketId: 1 }) }); t.after(() => feeds.close?.());
  const end = Date.now(), query = { quote: { ...identity, identityScope: 'comparable' }, from: end - 60_000, to: end };
  const a = controller(), b = controller();
  const first = feeds.call('crossex.fundingHistory', query, a.signal), second = feeds.call('crossex.fundingHistory', query, b.signal);
  await entered.promise; a.abort(); await assert.rejects(first); assert.ok(requests.every(s => !s.aborted));
  b.abort(); await assert.rejects(second); assert.ok(requests.every(s => s.aborted));
  const c = controller(), history = feeds.call('crossex.candles', { quote: identity, interval: '5m' }, c.signal);
  const candleSignal = await candleStarted.promise; c.abort(); await assert.rejects(history); assert.equal(candleSignal.aborted, true);
  const lighter = { ...identity, exchange: 'lighter', symbol: 'BTC', quoteCurrency: 'USDC', counterCurrency: 'USDC',
    collateralCurrency: 'USDC', settlementCurrency: 'USDC', crossexSymbol: 'LIGHTER_FUTURE_BTC_USDC', marketId: 1 };
  const d = controller(), current = feeds.call('crossex.currentFunding', { quote: lighter }, d.signal);
  await opened.promise; d.abort(); await assert.rejects(current); assert.equal(terminated, 1);
});
