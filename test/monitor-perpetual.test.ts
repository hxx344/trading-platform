// Monitor M-4a: the perpetual-contract collector. Against stand-in venues and sockets: discovery, subscribing, merging the
// updates into one quote per contract, control replies, reconnecting, a directory change, the switch starting and stopping
// it, the endpoints (table, summary, the SSE stream with and without gzip, 404 and 423), the config and the import.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, get, type IncomingMessage, type ServerResponse } from 'node:http';
import { EventEmitter } from 'node:events';
import { createGunzip } from 'node:zlib';
import { setImmediate as settle } from 'node:timers/promises';
import { closeServer, listenServer, loginCookie } from './helpers/http-server.ts';
import { withTempDir } from './helpers/temp-dir.ts';
import { PERPETUAL_CLIENT_BACKLOG, acceptsGzip, createPerpetualMonitor, type PerpetualOptions } from '../src/monitor/perpetual.ts';
import { createPerpetualFeed, PERPETUAL_DISCOVERY_MS } from '../src/monitor/perpetual-feed.ts';
import { createMonitorData } from '../src/market/monitor-data.ts';
import type { LoopContext } from '../src/monitor/anthropic.ts';
import { parseServiceConfig } from '../src/service/config.ts';
import { parseMonitorConfig } from '../src/service/monitor-config.ts';
import { planMonitor } from '../src/service/import-modules.ts';
import { closeMonitor, settleMonitor, monitorLoops, monitorStatus, monitorViews, openMonitor } from '../src/service/monitor.ts';
import { createExecutorServer } from './executor-http-fixture.ts';
import { EXCHANGES, createSubscriptions, discoverMarkets, parseMessage } from '../src/vendor/perpetual-exchanges.mjs';
import { reduceOnlyMetadata } from '../src/vendor/perpetual-contracts.mjs';
import { MAX_CATALOG_BYTES } from '../src/vendor/perpetual-collection-policy.mjs';
import { createPerpetualChangedPatch, createPerpetualDelta, mergePerpetualQuote, perpetualPriceIdentity, type PerpetualMarket, type PerpetualQuote, type PerpetualUpdate } from '../src/vendor/perpetual-stream.mjs';
import { createPerpetualRankingSelector, defaultPerpetualFilters, isQuoteReduceOnly, quoteLegSpreadPercent, quoteMarkDeviationPercent, quoteTopNotionalUsd, rankPerpetualSpreads } from '../src/vendor/perpetual-spreads.ts';
import { disabledNotice } from '../web/src/monitor/monitor-control.ts';
import { createHarness } from './harness.ts';

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
async function until(check: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 500; i++) { if (check()) return; await sleep(4); }
  assert.fail(`等待超时：${what}`);
}

/** Two venues whose sockets the test drives: each message `{ updates }` carries parser output as it is. */
function fakeVenues() {
  const sockets: FakeSocket[] = [];
  let multiplier = 1, discoverFails = false, discoveries = 0;
  const logs: string[] = [];
  /** While set, discovery waits for the test to release it. */
  let gate: Promise<void> | null = null;
  class FakeSocket {
    readyState = 0; binaryType = 'blob'; sent: unknown[] = []; closed = false;
    readonly listeners = new Map<string, ((event: { data: unknown }) => void)[]>();
    readonly url: string; readonly options: { headers?: Record<string, string> } | undefined;
    constructor(url: string, options?: { headers?: Record<string, string> }) {
      this.url = url; this.options = options;
      sockets.push(this);
      setTimeout(() => { if (!this.closed) { this.readyState = 1; this.emit('open'); } }, 0);
    }
    addEventListener(type: string, listener: (event: { data: unknown }) => void): void { this.listeners.set(type, [...this.listeners.get(type) ?? [], listener]); }
    emit(type: string, data?: unknown): void { for (const listener of this.listeners.get(type) ?? []) listener({ data }); }
    send(text: string): void { this.sent.push(JSON.parse(text)); }
    close(): void { this.closed = true; this.readyState = 3; }
    /** The venue closing the connection. */
    drop(): void { this.readyState = 3; this.emit('close'); }
  }
  const market = (exchange: string): PerpetualMarket => ({ id: `${exchange}:BTCUSDT`, exchange, symbol: 'BTCUSDT', base: 'BTC', quoteCurrency: 'USDT', multiplier });
  const options: PerpetualOptions = {
    exchanges: [{ id: 'alpha', name: 'Alpha', kind: 'cex' }, { id: 'beta', name: 'Beta', kind: 'dex' }],
    discover: async exchange => { discoveries++; const multiple = multiplier; if (gate) await gate; if (discoverFails && exchange === 'beta') throw new Error('down'); return [{ ...market(exchange), multiplier: multiple }]; },
    subscriptions: (exchange, markets) => [{ url: `wss://${exchange}.test/ws`, markets, subscribe: [{ op: 'subscribe', exchange }], sendIntervalMs: 1, ...(exchange === 'beta' ? { headers: { 'x-size': '1' } } : {}) }],
    parse: ((_exchange: string, payload: unknown) => (payload as { updates?: PerpetualUpdate[] }).updates ?? []) as PerpetualOptions['parse'],
    control: ((_exchange: string, payload: unknown) => (payload as { ping?: number }).ping ? { pong: (payload as { ping: number }).ping } : null) as PerpetualOptions['control'],
    WebSocketImpl: FakeSocket,
    retryMs: 20, observationIntervalMs: 5, broadcastIntervalMs: 15,
    log: line => { logs.push(line); },
  };
  const live = (exchange: string) => sockets.filter(socket => socket.url.includes(exchange) && !socket.closed && socket.readyState === 1);
  /** A book (and mark) update on the venue's open socket. */
  const book = (exchange: string, bid: number, ask: number, extra: Partial<PerpetualUpdate> = {}) => {
    const socket = live(exchange).at(-1);
    assert.ok(socket, `${exchange} 没有已连接的 socket`);
    socket.emit('message', JSON.stringify({ updates: [{ exchange, symbol: 'BTCUSDT', base: 'BTC', quoteCurrency: 'USDT', bid, ask, mark: (bid + ask) / 2, ...extra }] }));
  };
  return {
    options, sockets, live, book, logs,
    setMultiplier: (value: number) => { multiplier = value; },
    failDiscovery: (value: boolean) => { discoverFails = value; },
    discoveries: () => discoveries,
    /** Holds discovery until the returned release is called. */
    holdDiscovery: () => { let release!: () => void; gate = new Promise<void>(resolve => { release = () => { gate = null; resolve(); }; }); return release; },
  };
}

test('采集：发现合约后连接并订阅，盘口合并为每合约一条，控制消息回复，快照与概要反映在线状态', async () => {
  const venues = fakeVenues();
  const perpetual = createPerpetualMonitor(venues.options);
  try {
    assert.equal(perpetual.snapshot().status, 'unavailable', '未启动');
    perpetual.start();
    perpetual.start();
    await until(() => venues.live('alpha').length === 1 && venues.live('beta').length === 1, '两家都连上');
    assert.equal(venues.sockets.length, 2, '重复 start 不会多连');
    await until(() => venues.live('alpha')[0]!.sent.length === 1, '订阅已发出');
    assert.deepEqual(venues.live('alpha')[0]!.sent, [{ op: 'subscribe', exchange: 'alpha' }]);
    assert.deepEqual([venues.live('alpha')[0]!.binaryType, venues.live('beta')[0]!.options?.headers], ['arraybuffer', { 'x-size': '1' }], '二进制按 ArrayBuffer 收，请求头照计划带上');
    venues.book('alpha', 100, 101);
    venues.book('alpha', 100.5, 101, { fundingRate: 0.0001 });
    venues.live('alpha')[0]!.emit('message', JSON.stringify({ ping: 7 }));
    assert.deepEqual(venues.live('alpha')[0]!.sent.at(-1), { pong: 7 }, '控制消息原样回复');
    await until(() => perpetual.snapshot().quotes.length === 1, '报价提交');
    const quote = perpetual.snapshot().quotes[0]!;
    assert.deepEqual([quote.exchange, quote.symbol, quote.bid, quote.ask, quote.fundingRate, quote.transport], ['alpha', 'BTCUSDT', 100.5, 101, 0.0001, 'ws']);
    const views = new Map(perpetual.snapshot().exchanges.map(exchange => [exchange.id, exchange]));
    assert.deepEqual([views.get('alpha')!.status, views.get('alpha')!.marketCount, views.get('beta')!.status], ['live', 1, 'connecting']);
    assert.equal(perpetual.snapshot().status, 'partial');
    const summary = perpetual.summary();
    assert.deepEqual([summary.status, summary.state, summary.quoteCount, summary.onlineExchangeCount, summary.baseCount, summary.message], ['partial', 'partial', 1, 1, 1, '行情待更新：Beta']);
    venues.book('beta', 99, 100);
    await until(() => perpetual.snapshot().status === 'live', '两家都在线');
    assert.deepEqual([perpetual.summary().state, perpetual.summary().message], ['online', '']);
    const status = perpetual.status();
    assert.deepEqual([status.running, status.quotes, status.connections, status.venues.map(venue => venue.status)], [true, 2, 2, ['live', 'live']]);
  } finally { perpetual.stop(); }
});

test('采集：断线按退避重连，消息无效重新订阅；合约列表失败标记错误；目录换了合约身份时剔除旧报价并重新订阅', async () => {
  const venues = fakeVenues();
  venues.failDiscovery(true);
  const perpetual = createPerpetualMonitor({ ...venues.options, discoveryIntervalMs: 60 });
  try {
    perpetual.start();
    await until(() => venues.live('alpha').length === 1, 'alpha 连上');
    await until(() => perpetual.snapshot().exchanges.find(exchange => exchange.id === 'beta')!.status === 'error', 'beta 发现失败');
    assert.equal(perpetual.snapshot().exchanges.find(exchange => exchange.id === 'beta')!.error, '合约列表获取失败，正在重试。');
    venues.book('alpha', 100, 101);
    await until(() => perpetual.snapshot().quotes.length === 1, '报价提交');
    const first = venues.live('alpha')[0]!;
    first.drop();
    assert.equal(perpetual.status().venues[0]!.error, 'WebSocket 已断开，正在重连。');
    await until(() => venues.live('alpha').length === 1 && venues.live('alpha')[0] !== first, '重连');
    assert.equal(perpetual.status().venues[0]!.reconnects, 1);
    assert.equal(perpetual.snapshot().quotes.length, 1, '断线不清报价');
    // A parser that throws is a broken message: the connection is replaced.
    const second = venues.live('alpha')[0]!;
    const broken = createPerpetualMonitor({ ...venues.options, exchanges: [{ id: 'alpha', name: 'Alpha', kind: 'cex' }], parse: (() => { throw new Error('bad frame'); }) as PerpetualOptions['parse'] });
    try {
      broken.start();
      await until(() => venues.live('alpha').length === 2, '第二个采集器连上');
      const bad = venues.live('alpha').find(socket => socket !== second)!;
      bad.emit('message', '{}');
      assert.deepEqual([broken.status().venues[0]!.error, broken.status().venues[0]!.lastProtocolError, bad.closed], ['行情消息无效，正在重新订阅。', 'bad frame', true]);
      await until(() => venues.live('alpha').length === 2 && !venues.live('alpha').includes(bad), '消息无效后换了新连接');
    } finally { broken.stop(); }
    // The next discovery finds the contract with another multiplier: the old quote goes and the venue resubscribes.
    const before = venues.sockets.length;
    venues.setMultiplier(10);
    await until(() => perpetual.snapshot().quotes.length === 0 && venues.sockets.length > before, '旧报价剔除并重新连接');
    assert.ok(second.closed, '旧一代连接已关闭');
    // Beta's directory failed on every 60 ms refresh: logged once until it recovers, then once more.
    assert.equal(venues.logs.filter(line => line.includes('Beta 合约列表获取失败')).length, 1, '失败只记首次');
    venues.failDiscovery(false);
    await until(() => venues.live('beta').length === 1, 'beta 恢复后连上');
    assert.deepEqual(venues.logs.filter(line => line.includes('Beta')).map(line => line.split('（')[0]), ['合约价差：Beta 合约列表获取失败', '合约价差：Beta 合约列表已恢复']);
  } finally { perpetual.stop(); }
});

test('目录换代：同名同计价合约的结算币改变时撤下旧报价，等待新盘口', async t => {
  const venues = fakeVenues();
  const exchanges = [{ id: 'alpha', name: 'Alpha', kind: 'cex' }] as const;
  let settlementCurrency = 'USDT';
  const feed = createPerpetualFeed({
    ...venues.options, exchanges, discoveryIntervalMs: 40, observationIntervalMs: 120,
    discover: async (...args) => (await venues.options.discover!(...args)).map(market => ({ ...market, settlementCurrency })),
  });
  const unused = async (): Promise<never> => { throw new Error('unused'); };
  const snapshots: PerpetualQuote[][] = [];
  const monitor = createPerpetualMonitor({ exchanges, remote: {
    epoch: () => 'fixture',
    subscribe: receive => feed.subscribe(event => {
      receive(event);
      if (event.type === 'catalog' && event.markets[0]?.settlementCurrency === 'USDC') {
        snapshots.push(monitor.snapshot().quotes);
      }
    }),
    execution: () => ({ fx: unused, depth: unused, exit: unused, stop() {} }),
    metrics: unused, funding: unused, price: unused, positioning: unused,
    fundamentals: { refresh: unused, get: () => null, describe: base => ({ base, coinId: null, status: 'pending', reason: 'unused' }) },
  } });
  t.after(() => monitor.stop());
  monitor.start();
  await until(() => venues.live('alpha').length === 1, '首次订阅');
  const first = venues.live('alpha')[0]!;
  venues.book('alpha', 100, 101, { fundingRate: 0.001, sourceTime: Date.now() });
  await until(() => !!monitor.fundingQuote('alpha', 'BTCUSDT'), '原报价');
  assert.equal(monitor.book('alpha', 'BTCUSDT')?.bid, 100);
  assert.equal(monitor.liveQuotes()[0]?.fundingRate, 0.001);
  settlementCurrency = 'USDC';
  await until(() => first.closed && venues.live('alpha').length === 1, '换代订阅');
  assert.deepEqual(snapshots[0], [], '远端收到新目录前已同步撤下旧合约');
  assert.equal(monitor.snapshot().quotes.length, 0);
  assert.equal(monitor.book('alpha', 'BTCUSDT'), null);
  assert.equal(monitor.fundingQuote('alpha', 'BTCUSDT'), undefined);
  assert.deepEqual(monitor.liveQuotes(), []);
  venues.book('alpha', 98, 99);
  await until(() => monitor.snapshot().quotes.length === 1, '新报价');
  const quote = monitor.snapshot().quotes[0]!;
  assert.deepEqual([quote.settlementCurrency, quote.bid, quote.fundingRate], ['USDC', 98, null]);
});

test('Bybit 原生标的换代不继承同名合约尚未广播的资金费', async t => {
  const venues = fakeVenues();
  let rawBase = 'BTC';
  const feed = createPerpetualFeed({
    ...venues.options, exchanges: [{ id: 'bybit', name: 'Bybit', kind: 'cex' }], discoveryIntervalMs: 40, observationIntervalMs: 60_000,
    discover: async (...args) => (await venues.options.discover!(...args)).map(market => ({ ...market, rawBase })),
  });
  t.after(feed.subscribe(() => {}));
  await until(() => venues.live('bybit').length === 1, '首次订阅');
  const first = venues.live('bybit')[0]!;
  venues.book('bybit', 100, 101, { fundingRate: 0.001, fundingIntervalHours: 8, sourceTime: Date.now() });
  assert.equal(feed.fundingView()[0]!.contracts[0]!.quote?.fundingRate, 0.001);
  assert.equal(feed.quote('bybit', 'BTCUSDT'), undefined);
  rawBase = 'OTHER';
  await until(() => first.closed && venues.live('bybit').length === 1, '换代订阅');
  assert.equal(feed.quote('bybit', 'BTCUSDT'), undefined);
});

test('Bitget 单一产品目录超限时保留原目录、报价和订阅，30 秒后重试', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const venues = fakeVenues();
  let usdtBase = 'BTC', usdcReads = 0;
  let usdcStatus: 'ok' | 'limit' | 'offline' = 'ok';
  const feed = createPerpetualFeed({
    ...venues.options, exchanges: [{ id: 'bitget', name: 'Bitget', kind: 'cex' }],
    discover: discoverMarkets, observationIntervalMs: 0,
    fetchImpl: async url => {
      const quoteCoin = new URL(url).searchParams.get('productType') === 'USDC-FUTURES' ? 'USDC' : 'USDT';
      if (quoteCoin === 'USDC') {
        usdcReads++;
        if (usdcStatus === 'limit') return new Response(null, { headers: { 'content-length': String(MAX_CATALOG_BYTES + 1) } });
        if (usdcStatus === 'offline') return new Response(null, { status: 503 });
      }
      const baseCoin = quoteCoin === 'USDC' ? 'BTC' : usdtBase;
      return Response.json({ code: '00000', data: [{ symbol: baseCoin + quoteCoin, baseCoin, quoteCoin, symbolStatus: 'normal', symbolType: 'perpetual' }] });
    },
  });
  t.after(feed.subscribe(() => {}));
  await settle();
  t.mock.timers.tick(0);
  const original = venues.live('bitget')[0];
  venues.book('bitget', 100, 101, { symbol: 'BTCUSDC', quoteCurrency: 'USDC' });
  assert.equal(feed.market('bitget', 'BTCUSDT')?.base, 'BTC');
  assert.equal(feed.market('bitget', 'BTCUSDC')?.base, 'BTC');
  assert.equal(feed.quote('bitget', 'BTCUSDC')?.bid, 100);

  usdtBase = 'ETH';
  usdcStatus = 'limit';
  t.mock.timers.tick(PERPETUAL_DISCOVERY_MS);
  await settle();
  assert.equal(usdcReads, 2);
  assert.equal(feed.fundingView()[0].failed, true);
  assert.equal(feed.market('bitget', 'BTCUSDC')?.base, 'BTC');
  assert.equal(feed.market('bitget', 'ETHUSDT'), undefined, '另一产品的新目录也等到整轮成功');
  assert.equal(feed.quote('bitget', 'BTCUSDC')?.bid, 100);
  assert.equal(venues.live('bitget')[0], original);

  usdcStatus = 'ok';
  t.mock.timers.tick(29_999);
  await settle();
  assert.equal(usdcReads, 2);
  t.mock.timers.tick(1);
  await settle();
  assert.equal(usdcReads, 3);
  assert.equal(feed.fundingView()[0].failed, false);
  assert.equal(feed.market('bitget', 'ETHUSDT')?.base, 'ETH');
  assert.equal(feed.market('bitget', 'BTCUSDC')?.base, 'BTC');

  usdcStatus = 'offline';
  t.mock.timers.tick(PERPETUAL_DISCOVERY_MS);
  await settle();
  assert.equal(feed.market('bitget', 'ETHUSDT')?.base, 'ETH', '普通 HTTP 错误仍允许单个产品降级');
  assert.equal(feed.market('bitget', 'BTCUSDC'), undefined);
});

test('换代：旧一代断线后挂着的重连计时作废，到期也不会再连', async () => {
  const venues = fakeVenues();
  const perpetual = createPerpetualMonitor({ ...venues.options, exchanges: [{ id: 'alpha', name: 'Alpha', kind: 'cex' }], retryMs: 200, discoveryIntervalMs: 40 });
  try {
    perpetual.start();
    await until(() => venues.live('alpha').length === 1, '连上');
    const old = venues.live('alpha')[0]!;
    old.drop(); // its reconnect is due in 200–250 ms
    venues.setMultiplier(10);
    await until(() => venues.live('alpha').length === 1 && venues.live('alpha')[0] !== old, '新一代在重连到期前连上');
    const count = venues.sockets.length;
    await sleep(350);
    assert.deepEqual([venues.live('alpha').length, venues.sockets.length], [1, count], '旧一代的重连没有发生');
  } finally { perpetual.stop(); }
});

test('停止：连接关闭、报价清空、换新的流编号；再次启动从头采集', async () => {
  const venues = fakeVenues();
  const perpetual = createPerpetualMonitor(venues.options);
  perpetual.start();
  await until(() => venues.live('alpha').length === 1, '连上');
  venues.book('alpha', 100, 101);
  await until(() => perpetual.snapshot().quotes.length === 1, '报价提交');
  const stream = perpetual.snapshot().streamId;
  perpetual.stop();
  assert.ok(venues.sockets.every(socket => socket.closed), '全部连接已关闭');
  const stopped = perpetual.snapshot();
  assert.deepEqual([stopped.status, stopped.quotes.length, stopped.exchanges.map(exchange => exchange.status), perpetual.running()], ['unavailable', 0, ['disabled', 'disabled'], false]);
  assert.notEqual(stopped.streamId, stream);
  const count = venues.sockets.length;
  await sleep(40);
  assert.equal(venues.sockets.length, count, '停止后不再重连');
  perpetual.start();
  try {
    await until(() => venues.live('alpha').length === 1 && venues.live('beta').length === 1, '重新连上');
    assert.equal(perpetual.snapshot().exchanges[0]!.status, 'connecting');
  } finally { perpetual.stop(); }
});

/** Reads an SSE response's `data:` frames as they come. */
function frames(response: IncomingMessage, gzip: boolean) {
  const received: Record<string, any>[] = [];
  let buffer = '', retry = false;
  const source = gzip ? response.pipe(createGunzip()) : response;
  source.setEncoding('utf8');
  source.on('data', (chunk: string) => {
    buffer += chunk;
    let end: number;
    while ((end = buffer.indexOf('\n\n')) >= 0) {
      const block = buffer.slice(0, end); buffer = buffer.slice(end + 2);
      for (const line of block.split('\n')) {
        if (line === 'retry: 5000') retry = true;
        if (line.startsWith('data: ')) received.push(JSON.parse(line.slice(6)));
      }
    }
  });
  return { received, retry: () => retry };
}

test('接口：合约表、概要与 SSE（首帧全量带 retry，其后按 baseSequence 增量；gzip 可选）；未配置 404，关闭后 423，开关启停采集器', () => withTempDir('tp-perpetual-', async dir => {
  const venues = fakeVenues();
  const config = parseServiceConfig({ secretsFile: '/etc/tp/secrets.json', monitor: { hynix: {}, perpetual: {} } }).monitor!;
  const runtime = openMonitor(config, dir, { fetchImpl: async () => { throw new Error('offline'); }, log: () => undefined, perpetualOptions: venues.options });
  let stopped = false;
  const context: LoopContext = { stopped: () => stopped, pause: ms => sleep(Math.min(ms, 10)) };
  const loops = monitorLoops({ ...runtime, hynix: null }, context, () => undefined);
  const h = createHarness();
  const server = createExecutorServer({ executor: h.ex, accessToken: 'perpetual-token-0001', views: { monitor: monitorViews(runtime) } });
  const responses: IncomingMessage[] = [];
  try {
    const { base: url } = await listenServer(server);
    const cookie = await loginCookie(url, 'perpetual-token-0001');
    const call = async (path: string, body?: unknown) => {
      const response = await fetch(url + path, body === undefined ? { headers: { cookie } } : { method: 'POST', headers: { cookie, 'x-pa-executor': '1', 'content-type': 'application/json' }, body: JSON.stringify(body) });
      return { status: response.status, body: await response.json() as Record<string, any> };
    };
    const open = (gzip: boolean) => new Promise<IncomingMessage>((resolve, reject) => {
      get(`${url}/api/monitor/perpetual/stream`, { headers: { cookie, ...(gzip ? { 'accept-encoding': 'gzip, br' } : {}) } }, response => { responses.push(response); resolve(response); }).on('error', reject);
    });
    assert.equal((await fetch(`${url}/api/monitor/perpetual/quote`)).status, 401, '须登录');
    await until(() => runtime.perpetual!.running() && venues.live('alpha').length === 1 && venues.live('beta').length === 1, '开关开启后循环启动采集器');
    venues.book('alpha', 100, 101);
    await until(() => runtime.perpetual!.snapshot().quotes.length === 1, '报价提交');
    const table = await call('/api/monitor/perpetual/quote');
    assert.deepEqual([table.status, table.body.monitorId, table.body.quotes.length, table.body.quotes[0].bid], [200, 'perpetual', 1, 100]);
    const reads = ['diagnostics', 'alerts'];
    for (const name of reads) assert.equal((await call('/api/monitor/perpetual/' + name)).status, 200, name);
    const blocked = await fetch(url + '/api/monitor/perpetual/alerts', { method: 'PUT', headers: { cookie, 'content-type': 'application/json' }, body: '{}' });
    assert.equal(blocked.status, 403, 'alerts');
    const summary = await call('/api/monitor/perpetual/summary');
    assert.deepEqual([summary.status, summary.body.quoteCount, summary.body.running, summary.body.available], [200, 1, true, true]);
    assert.deepEqual([monitorStatus(runtime).perpetual?.quotes, monitorStatus(runtime).perpetual?.summary.quoteCount], [1, 1], '状态页带采集器状态');

    const plain = await open(false), zipped = await open(true);
    assert.deepEqual([plain.statusCode, plain.headers['content-type'], plain.headers['content-encoding'], zipped.headers['content-encoding'], plain.headers['cache-control']],
      [200, 'text/event-stream; charset=utf-8', undefined, 'gzip', 'no-store, no-transform']);
    const a = frames(plain, false), b = frames(zipped, true);
    await until(() => a.received.length >= 1 && b.received.length >= 1, '首帧');
    assert.ok(a.retry() && b.retry(), '首帧带 retry: 5000');
    for (const { received } of [a, b]) assert.deepEqual([received[0]!.monitorId, received[0]!.type, received[0]!.quotes.length, received[0]!.quotes[0].bid], ['perpetual', undefined, 1, 100]);
    venues.book('alpha', 102, 103);
    venues.book('beta', 99, 100);
    const patched = (frame: Record<string, any>) => frame.type === 'patch' && frame.patches.length > 0;
    await until(() => a.received.some(patched) && b.received.some(patched), '增量帧');
    for (const { received } of [a, b]) {
      const patches = received.filter(frame => frame.type === 'patch');
      patches.forEach((frame, index) => { if (index) assert.equal(frame.baseSequence, patches[index - 1]!.baseSequence + 1, '序号连续'); });
      const changes = new Map(patches.flatMap(frame => frame.patches as [string, Record<string, unknown>][]));
      assert.equal(changes.get('alpha:BTCUSDT')!.bid, 102);
      assert.equal(changes.get('beta:BTCUSDT')!.bid, 99, '新合约以完整字段出现在增量里');
    }

    const off = await call('/api/monitor/perpetual/control', { enabled: false, revision: 0 });
    assert.deepEqual([off.status, off.body.enabled], [200, false]);
    await until(() => !runtime.perpetual!.running(), '关闭后循环停止采集器');
    await until(() => plain.complete && zipped.complete, '关闭时结束读者的流');
    for (const path of ['/api/monitor/perpetual/quote', '/api/monitor/perpetual/summary', '/api/monitor/perpetual/stream']) {
      const answer = await call(path);
      assert.deepEqual([answer.status, answer.body.code, answer.body.message], [423, 'monitor_disabled', '合约价差监控已关闭，行情采集已暂停；开启后重新采集'], path);
    }
    assert.ok(venues.sockets.every(socket => socket.closed), '连接全部关闭');
    assert.equal((await call('/api/monitor/perpetual/control', { enabled: true, revision: 1 })).body.enabled, true);
    await until(() => runtime.perpetual!.running(), '重新开启');
    assert.deepEqual([(await call('/api/monitor/perpetual/quote')).status, (await call('/api/monitor/perpetual/history')).status], [200, 404]);
  } finally {
    stopped = true;
    for (const response of responses) response.destroy();
    await Promise.all(loops);
    assert.equal(runtime.perpetual!.running(), false, '服务停止时采集器停下');
    await closeServer(server);
    h.dispose();
    await settleMonitor(runtime); closeMonitor(runtime);
  }
}));

test('接口：未配置合约价差时各读取 404', () => withTempDir('tp-perpetual-none-', async dir => {
  const config = parseServiceConfig({ secretsFile: '/etc/tp/secrets.json', monitor: { hynix: {} } }).monitor!;
  const runtime = openMonitor(config, dir, { fetchImpl: async () => { throw new Error('offline'); }, log: () => undefined });
  const h = createHarness();
  const server = createExecutorServer({ executor: h.ex, accessToken: 'perpetual-token-0002', views: { monitor: monitorViews(runtime) } });
  try {
    assert.equal(runtime.perpetual, null);
    const { base: url } = await listenServer(server);
    const cookie = await loginCookie(url, 'perpetual-token-0002');
    for (const path of ['quote', 'summary', 'stream', 'alerts', 'diagnostics']) {
      const response = await fetch(`${url}/api/monitor/perpetual/${path}`, { headers: { cookie } });
      assert.deepEqual([response.status, ((await response.json()) as { message: string }).message], [404, '本服务没有配置合约价差行情监控'], path);
    }
    const control = await fetch(`${url}/api/monitor/perpetual/control`, { method: 'POST', headers: { cookie, 'x-pa-executor': '1', 'content-type': 'application/json' }, body: JSON.stringify({ enabled: false, revision: 0 }) });
    assert.equal(control.status, 404);
  } finally {
    await closeServer(server);
    h.dispose(); runtime.store.close();
  }
}));

test('配置与导入：perpetual 不带设置；从工作台导入补上 perpetual，已有的保留', () => {
  assert.deepEqual(parseMonitorConfig({ perpetual: {} }), { perpetual: {} });
  assert.throws(() => parseMonitorConfig({ perpetual: { venues: ['binance'] } }), /monitor\.perpetual 无效（不带设置，写 \{\}）/);
  const fits = () => undefined;
  const fresh: Record<string, any> = {};
  planMonitor({ workbench: false }, fresh, fits, []);
  assert.deepEqual(fresh.monitor, { anthropic: {}, oil: {}, goldoil: {}, hynix: {}, perpetual: {} }, 'M-4b：新导入随页面带上 perpetual');
  const withoutPerpetual: Record<string, any> = { monitor: { anthropic: {}, oil: {}, goldoil: {}, hynix: {} } };
  const grown = planMonitor({ workbench: false }, withoutPerpetual, fits, []);
  assert.deepEqual([grown.status, withoutPerpetual.monitor.perpetual], ['added', {}]);
  assert.match(grown.detail, /^补上 合约价差（11 家交易所永续合约的公开盘口.*报价只在内存.*已有的Anthropic 价差、原油价差、金油比、海力士溢价保留现有设置/);
  // From the workbench, adding only the perpetual spreads says nothing about backfilling candles (it keeps no history).
  const onlyPerpetualNotes: string[] = [];
  planMonitor({ workbench: true }, { monitor: { anthropic: {}, oil: {}, goldoil: {}, hynix: {} } }, fits, onlyPerpetualNotes);
  assert.deepEqual(onlyPerpetualNotes, []);
  const existing: Record<string, any> = { monitor: { anthropic: {}, oil: {}, goldoil: {}, hynix: {}, perpetual: {} } };
  const item = planMonitor({ workbench: false }, existing, fits, []);
  assert.deepEqual([item.status, existing.monitor.perpetual, item.markets], ['skipped', {}, ['anthropic', 'oil', 'goldoil', 'hynix', 'perpetual']]);
  assert.match(item.detail, /合约价差/);
  assert.match(disabledNotice('perpetual'), /报价只在内存中，不保留/);
});

test('Lighter 只读行情等待有效快照，慢首包、重复回执和心跳不触发退订，真断线撤销费率', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.UTC(2026, 11, 26) });
  const { sockets, options } = fakeVenues();
  const feed = createPerpetualFeed({
    exchanges: [{ id: 'lighter', name: 'Lighter', kind: 'dex' }],
    discover: async () => [{ id: 'lighter:ETH', exchange: 'lighter', symbol: 'ETH', base: 'ETH', marketId: 0, quoteCurrency: 'USDC' }],
    WebSocketImpl: options.WebSocketImpl, observationIntervalMs: 0, retryMs: 20,
  });
  let error: string | null = null;
  t.after(feed.subscribe(e => { if (e.type === 'venues') error = e.venues[0]!.error; }));
  await settle();
  const tick = (ms: number) => t.mock.timers.tick(ms);
  tick(0);
  const socket = sockets[0]!;
  assert.equal(socket.url, 'wss://mainnet.zklighter.elliot.ai/stream?readonly=true');
  const sub = { type: 'subscribe', channel: 'market_stats/all' };
  const frame = () => ({ type: 'subscribed/market_stats', channel: 'market_stats:all', timestamp: Date.now(),
    market_stats: { 0: { symbol: 'ETH', market_id: 0, best_bid_price: '1510', best_ask_price: '1511', current_funding_rate: '0.001' } } });
  tick(1200);
  socket.emit('message', { type: 'pong' });
  socket.emit('message', { ...frame(), market_stats: {} });
  socket.emit('message', { ...frame(), market_stats: { 0: { market_id: 0 } } });
  assert.equal(feed.quote('lighter', 'ETH'), undefined);
  tick(4000);
  assert.deepEqual(socket.sent, [sub]);
  socket.emit('message', frame());
  assert.ok(feed.isFundingLive('lighter:ETH'));
  tick(500);
  socket.emit('message', frame());
  tick(2499);
  assert.deepEqual(socket.sent, [sub]);
  tick(1);
  tick(10);
  assert.deepEqual(socket.sent, [sub, { ...sub, type: 'unsubscribe' }, sub]);
  tick(6000);
  assert.equal(socket.sent.length, 3);
  socket.emit('message', frame());
  tick(3000);
  assert.equal(socket.sent.length, 4);
  const isAux = (s: typeof socket) => s.sent.some(m => String((m as { channel?: string }).channel ?? '').startsWith('ticker/'));
  const mainSockets = () => sockets.filter(s => !isAux(s));
  const closed = { data: null, code: 1008, reason: 'arbitrary details' };
  socket.listeners.get('close')![0]!(closed);
  assert.match(String(error), /关闭码 1008/);
  assert.doesNotMatch(String(error), /arbitrary/);
  assert.equal(feed.isFundingLive('lighter:ETH'), false);
  tick(30);
  assert.equal(socket.sent.length, 4, '旧连接的重订任务已清理');
  assert.equal(mainSockets().length, 2);
  assert.equal(sockets.filter(isAux).length, 1, '辅助 ticker 分片仅建立一条独立连接且不干扰主通道重连');
  socket.emit('message', frame());
  assert.equal(feed.isFundingLive('lighter:ETH'), false);
  const retry = mainSockets()[1]!;
  retry.emit('message', frame());
  assert.ok(feed.isFundingLive('lighter:ETH'));
  const failed = { data: null, message: 'WebSocket 握手失败：HTTP 400 more' };
  retry.listeners.get('error')![0]!(failed);
  assert.match(String(error), /HTTP 400/);
  assert.doesNotMatch(String(error), /more/);
  tick(40);
  const silent = mainSockets()[2]!;
  tick(40_000);
  silent.emit('message', { type: 'pong' });
  tick(10_000);
  assert.ok(silent.closed, '只有心跳仍须超时重连');
  tick(100);
  const partial = mainSockets()[3]!;
  partial.emit('message', frame());
  tick(3000);
  tick(10);
  partial.emit('message', { ...frame(), market_stats: { 0: { market_id: 0, current_funding_rate: null } } });
  assert.equal(feed.isFundingLive('lighter:ETH'), false, '显式清空不能充当有效快照');
  for (let i = 0; i < 50; i++) {
    partial.emit('message', { ...frame(), type: 'update/market_stats' });
    tick(1000);
    if (partial.closed) break;
  }
  assert.equal(partial.sent.filter(m => (m as { type: string }).type === 'subscribe').length, 2);
  assert.ok(partial.closed, '活跃合约增量不能掩盖其他合约一直收不到重订快照');
  assert.match(String(error), /全量快照超时/);
});

test('照搬的交易所模块：11 家交易所，订阅计划可由合约目录生成', () => {
  assert.equal(EXCHANGES.length, 11);
  assert.ok(EXCHANGES.every(exchange => exchange.kind === 'cex' || exchange.kind === 'dex'));
  const market = { id: 'binance:BTCUSDT', exchange: 'binance', symbol: 'BTCUSDT', base: 'BTC', quoteCurrency: 'USDT', multiplier: 1 };
  const specs = createSubscriptions('binance', [market]);
  assert.ok(specs.length >= 1 && specs.every(spec => spec.url.startsWith('wss://') && spec.markets.length >= 1));
});

/** Rebuilds a reader's table from its frames by the workbench feed's rules (lib/perpetual-feed.ts): a full frame replaces
 * the table; a patch must start at the last frame's sequence and merges `{ ...previous, ...changes }`. */
function rebuild(received: Record<string, any>[]): Map<string, Record<string, any>> {
  let table = new Map<string, Record<string, any>>(), sequence: number | null = null;
  for (const frame of received) {
    if (Array.isArray(frame.quotes)) { table = new Map(frame.quotes.map((quote: Record<string, any>) => [`${quote.exchange}:${quote.symbol}`, quote])); sequence = frame.sequence; continue; }
    assert.equal(frame.baseSequence, sequence, '增量接在上一帧之后');
    for (const [key, changes] of frame.patches as [string, Record<string, any>][]) {
      const next = { ...table.get(key), ...changes };
      assert.equal(`${next.exchange}:${next.symbol}`, key, '新合约在增量里带完整身份');
      table.set(key, next);
    }
    for (const key of frame.removed as string[]) table.delete(key);
    sequence = frame.sequence;
  }
  return table;
}
const prices = (table: Iterable<Record<string, any>>) => [...table].map(quote => `${quote.exchange}:${quote.symbol} ${quote.bid}/${quote.ask} ×${quote.multiplier}`).sort();

test('SSE：先到的与中途加入的读者都能按工作台规则拼回服务端的表，含目录换代后的移除', async () => {
  const venues = fakeVenues();
  const perpetual = createPerpetualMonitor({ ...venues.options, discoveryIntervalMs: 60 });
  const server = createServer((request, response) => perpetual.stream(request, response));
  const responses: IncomingMessage[] = [];
  const open = (url: string) => new Promise<IncomingMessage>((resolve, reject) => { get(url, response => { responses.push(response); resolve(response); }).on('error', reject); });
  try {
    const url = `${(await listenServer(server)).base}/`;
    perpetual.start();
    await until(() => venues.live('alpha').length === 1 && venues.live('beta').length === 1, '连上');
    const first = frames(await open(url), false);
    venues.book('alpha', 100, 101);
    await until(() => first.received.some(frame => frame.type === 'patch' && frame.patches.length), '第一个读者收到增量');
    venues.book('alpha', 100.5, 101.5);
    await until(() => rebuild(first.received).get('alpha:BTCUSDT')?.bid === 100.5, '共享基线已前进');
    const late = frames(await open(url), false);
    await until(() => late.received.length > 0, '中途加入的读者收到首帧');
    venues.book('beta', 99, 100);
    venues.book('alpha', 102, 103);
    await until(() => [first, late].every(reader => prices(rebuild(reader.received).values()).join() === prices(perpetual.snapshot().quotes).join()), '两个读者拼出的表与服务端一致');
    // The next directory has another multiplier: the quotes go (frames carry `removed`) and come back from the new generation.
    venues.setMultiplier(10);
    await until(() => first.received.some(frame => frame.removed?.includes('alpha:BTCUSDT')) && late.received.some(frame => frame.removed?.includes('alpha:BTCUSDT')), '增量里带移除');
    await until(() => venues.live('alpha').length === 1 && venues.live('beta').length === 1, '新一代连上');
    venues.book('alpha', 104, 105, { multiplier: 10 });
    await until(() => [first, late].every(reader => { const table = rebuild(reader.received); return table.size === 1 && table.get('alpha:BTCUSDT')?.bid === 104; }), '换代后两个读者的表一致');
    assert.deepEqual(prices(rebuild(first.received).values()), prices(perpetual.snapshot().quotes));
  } finally {
    for (const response of responses) response.destroy();
    perpetual.stop();
    await closeServer(server);
  }
});

/** A response the test controls: whether it needs a drain and how much is waiting. */
function fakeResponse() {
  const response = Object.assign(new EventEmitter(), {
    writes: [] as string[], destroyed: false, writableEnded: false, writableLength: 0, writableNeedDrain: false, status: 0,
    writeHead(status: number) { response.status = status; return response; },
    write(chunk: string) { response.writes.push(chunk); return true; },
    end() { response.writableEnded = true; response.emit('close'); return response; },
    destroy() { response.destroyed = true; response.emit('close'); return response; },
  });
  return response;
}

test('SSE：读者积压时跳过增量、可写后改发全量；积压超过上限断开；采集器未运行时流立即结束', async () => {
  const venues = fakeVenues();
  const perpetual = createPerpetualMonitor(venues.options);
  const request = { headers: {} } as IncomingMessage;
  try {
    const idle = fakeResponse();
    perpetual.stream(request, idle as unknown as ServerResponse);
    assert.deepEqual([idle.status, idle.writes.length, idle.writableEnded], [200, 1, true], '未运行：首帧后结束');
    perpetual.start();
    await until(() => venues.live('alpha').length === 1, '连上');
    const slow = fakeResponse(), fast = fakeResponse();
    perpetual.stream(request, slow as unknown as ServerResponse);
    perpetual.stream(request, fast as unknown as ServerResponse);
    slow.writableNeedDrain = true;
    venues.book('alpha', 100, 101);
    await until(() => fast.writes.some(chunk => chunk.includes('"type":"patch"') && chunk.includes('alpha:BTCUSDT')), '正常读者收到增量');
    assert.equal(slow.writes.length, 1, '积压的读者只有首帧');
    slow.writableNeedDrain = false;
    await until(() => slow.writes.length === 2, '可写后补发');
    const full = JSON.parse(slow.writes[1]!.slice(6)) as Record<string, any>;
    assert.deepEqual([full.type, full.quotes.length, full.quotes[0].bid], [undefined, 1, 100], '补发的是全量');
    slow.writableLength = PERPETUAL_CLIENT_BACKLOG + 1;
    await until(() => slow.destroyed && perpetual.status().clients === 1, '积压超过上限断开');
    perpetual.stop();
    assert.equal(fast.writableEnded, true, '停止时结束读者的流');
  } finally { perpetual.stop(); }
});

test('停止与重启的竞态：停止时还在进行的合约发现在重启后返回，不会连出旧一代的连接', async () => {
  const venues = fakeVenues();
  const perpetual = createPerpetualMonitor(venues.options);
  try {
    const release = venues.holdDiscovery();
    perpetual.start();
    await until(() => venues.discoveries() === 2, '两家的发现都在等');
    perpetual.stop();
    const releaseAgain = venues.holdDiscovery();
    perpetual.start();
    await until(() => venues.discoveries() === 4, '重启后的发现也在等');
    release();
    await sleep(30);
    assert.equal(venues.sockets.length, 0, '旧一轮的发现结果被丢弃');
    releaseAgain();
    await until(() => venues.live('alpha').length === 1 && venues.live('beta').length === 1, '新一轮照常连上');
    await sleep(30);
    assert.equal(venues.sockets.length, 2, '每家只有一条连接');
  } finally { perpetual.stop(); }
});

test('停止与重启的竞态（反向）：新一轮先连上、旧一轮的发现后返回，也不会多出连接', async () => {
  const venues = fakeVenues();
  const perpetual = createPerpetualMonitor(venues.options);
  try {
    const release = venues.holdDiscovery();
    perpetual.start();
    await until(() => venues.discoveries() === 2, '两家的发现都在等');
    perpetual.stop();
    const releaseAgain = venues.holdDiscovery();
    perpetual.start();
    await until(() => venues.discoveries() === 4, '重启后的发现也在等');
    releaseAgain();
    await until(() => venues.live('alpha').length === 1 && venues.live('beta').length === 1, '新一轮连上');
    release();
    await sleep(30);
    assert.equal(venues.sockets.length, 2, '旧一轮的发现结果被丢弃');
  } finally { perpetual.stop(); }
});

test('gzip：Accept-Encoding 含 gzip 且 q 不为 0 时才压缩', () => {
  assert.deepEqual(['gzip', 'br, GZIP', 'gzip;q=0.5', 'deflate, gzip ; q=1', 'gzip;q=0', 'gzip; q = 0', 'gzip;q=abc', 'br', '', undefined, 'x-gzip'].map(value => acceptsGzip(value)),
    [true, true, true, true, false, false, false, false, false, false, false]);
});

test('perpetualPriceIdentity 缓存感知原地字段变更，createPerpetualChangedPatch 正确处理重复键与移除', () => {
  const market: PerpetualMarket = { id: 'alpha:BTC-PERP', exchange: 'alpha', symbol: 'BTC-PERP', base: 'BTC', quoteCurrency: 'USDT', marketId: 1, multiplier: 1 };
  const id1 = perpetualPriceIdentity(market);
  assert.equal(perpetualPriceIdentity(market), id1);
  market.marketId = 12;
  const id2 = perpetualPriceIdentity(market);
  assert.notEqual(id2, id1, '原地修改 marketId 后必须重新计算身份键');
  assert.equal(id2, JSON.stringify(['alpha', 'BTC-PERP', 'BTC', 'USDT', 12, 1, null, null]));

  const q1: PerpetualQuote = {
    exchange: 'alpha', symbol: 'BTC-PERP', base: 'BTC', quoteCurrency: 'USDT', multiplier: 1,
    bid: 100, ask: 101, mark: 100.5, last: 100.5, fundingRate: 0.0001, fundingIntervalHours: 8, nextFundingAt: 10_000,
    bidAt: 1_000, askAt: 1_000, bidAskAt: 1_000, receivedAt: 1_000, sourceTime: 1_000, transport: 'ws',
  };
  const q2: PerpetualQuote = { ...q1, bid: 102, bidAt: 2_000, bidAskAt: 2_000, receivedAt: 2_000, sourceTime: 2_000 };
  const quotes = new Map<string, PerpetualQuote>([['alpha:BTC-PERP', q2]]);
  const previous = new Map<string, PerpetualQuote>([['alpha:BTC-PERP', q1], ['alpha:ETH-PERP', { ...q1, symbol: 'ETH-PERP', base: 'ETH' }]]);
  const meta = { schemaVersion: 1 as const, monitorId: 'perpetual' as const, streamId: 's1', sequence: 2, status: 'live' as const, generatedAt: 2_000, staleAfterMs: 30_000, exchanges: [], storageError: null };
  const frame = createPerpetualChangedPatch(meta, quotes, previous, ['alpha:BTC-PERP', 'alpha:BTC-PERP', 'alpha:ETH-PERP']);
  assert.equal(frame.patches.length, 1);
  assert.equal((frame.patches[0]![1] as Record<string, unknown>).bid, 102);
  assert.deepEqual(frame.removed, ['alpha:ETH-PERP']);
  assert.equal(previous.has('alpha:ETH-PERP'), false);
});

test('#90 P1-6：大分片（>256 合约）断连拆批期间，本地 isBookLive 与远程 IPC 轻量 invalidate 令第 257+ 条合约立即可见失活', async () => {
  const SHARD1_COUNT = 270;
  const makeBigShardSetup = () => {
    let clock = Date.UTC(2026, 11, 20, 12, 0, 0);
    const sockets: { url: string; readyState: number; closed: boolean; emit(type: string, data?: unknown): void; drop(): void }[] = [];
    class ShardSocket {
      readyState = 0; binaryType = 'blob'; closed = false;
      readonly listeners = new Map<string, ((event: { data: unknown }) => void)[]>();
      readonly url: string;
      constructor(url: string) {
        this.url = url;
        sockets.push(this);
        setTimeout(() => { if (!this.closed) { this.readyState = 1; this.emit('open'); } }, 0);
      }
      addEventListener(type: string, listener: (event: { data: unknown }) => void): void {
        this.listeners.set(type, [...this.listeners.get(type) ?? [], listener]);
      }
      emit(type: string, data?: unknown): void { for (const listener of this.listeners.get(type) ?? []) listener({ data }); }
      send(): void {}
      close(): void { this.closed = true; this.readyState = 3; }
      drop(): void { this.readyState = 3; this.emit('close'); }
    }
    const shard1Markets: PerpetualMarket[] = Array.from({ length: SHARD1_COUNT }, (_, i) => ({
      id: `alpha:S${i}USDT`, exchange: 'alpha', symbol: `S${i}USDT`, base: `S${i}`, quoteCurrency: 'USDT', multiplier: 1,
    }));
    const shard2Market: PerpetualMarket = {
      id: 'alpha:KEEPUSDT', exchange: 'alpha', symbol: 'KEEPUSDT', base: 'KEEP', quoteCurrency: 'USDT', multiplier: 1,
    };
    const options: PerpetualOptions = {
      exchanges: [{ id: 'alpha', name: 'Alpha', kind: 'cex' }],
      discover: async () => [...shard1Markets, shard2Market],
      subscriptions: () => [
        { url: 'wss://alpha.test/shard-1', markets: shard1Markets, subscribe: [], sendIntervalMs: 1 },
        { url: 'wss://alpha.test/shard-2', markets: [shard2Market], subscribe: [], sendIntervalMs: 1 },
      ],
      parse: ((_ex: string, payload: unknown) => (payload as { updates?: PerpetualUpdate[] }).updates ?? []) as PerpetualOptions['parse'],
      control: (() => null) as PerpetualOptions['control'],
      WebSocketImpl: ShardSocket,
      now: () => clock,
      retryMs: 60_000,
      observationIntervalMs: 10,
      broadcastIntervalMs: 60_000,
      log: () => {},
    };
    const pushAll = () => {
      const s1 = sockets.find(s => s.url.endsWith('/shard-1') && !s.closed && s.readyState === 1)!;
      const s2 = sockets.find(s => s.url.endsWith('/shard-2') && !s.closed && s.readyState === 1)!;
      s1.emit('message', JSON.stringify({
        updates: shard1Markets.map((m, i) => ({
          exchange: 'alpha', symbol: m.symbol, base: m.base, quoteCurrency: 'USDT',
          bid: 100 + i * 0.01, ask: 100.1 + i * 0.01, mark: 100.05 + i * 0.01,
          fundingRate: 0.0001, fundingIntervalHours: 8, nextFundingAt: clock + 3_600_000,
          sourceTime: clock,
        })),
      }));
      s2.emit('message', JSON.stringify({
        updates: [{
          exchange: 'alpha', symbol: 'KEEPUSDT', base: 'KEEP', quoteCurrency: 'USDT',
          bid: 50, ask: 50.1, mark: 50.05,
          fundingRate: 0.0002, fundingIntervalHours: 8, nextFundingAt: clock + 3_600_000,
          sourceTime: clock,
        }],
      }));
      return { s1, s2 };
    };
    return { options, sockets, pushAll, clock: () => clock, advance: (ms: number) => { clock += ms; } };
  };

  // 1) 本地模式：270 条合约的大分片断连瞬间（任何 setImmediate 拆批执行之前），第 270 条合约的 book()/liveQuotes() 立即可见失活
  {
    const setup = makeBigShardSetup();
    const perpetual = createPerpetualMonitor(setup.options);
    try {
      perpetual.start();
      await until(() => setup.sockets.filter(s => !s.closed && s.readyState === 1).length === 2, '双分片连接就绪');
      const { s1 } = setup.pushAll();
      await until(() => perpetual.book('alpha', 'S269USDT') !== null && perpetual.book('alpha', 'KEEPUSDT') !== null, '全量合约盘口入库');
      assert.equal(perpetual.liveQuotes().find(q => q.symbol === 'S269USDT')?.bid !== null, true);

      // 断连 shard-1（shard-2 仍在线，venueLive('alpha') === true），同步立即断言第 270 条合约
      s1.drop();
      assert.equal(perpetual.book('alpha', 'S269USDT'), null, '本地模式大分片断连瞬间第 257+ 条合约 book() 必须立即返回 null');
      const liveAfterDrop = perpetual.liveQuotes();
      const q269 = liveAfterDrop.find(q => q.symbol === 'S269USDT');
      assert.ok(q269);
      assert.equal(q269.bid, null, '第 257+ 条合约断连瞬间 bid 必须置空');
      assert.equal(q269.ask, null, '第 257+ 条合约断连瞬间 ask 必须置空');
      assert.equal(q269.fundingRate, null, '第 257+ 条合约断连瞬间 fundingRate 必须置空');
      assert.equal(q269.mark, null, '第 257+ 条合约断连瞬间 mark 必须置空');
      assert.notEqual(perpetual.book('alpha', 'KEEPUSDT'), null, '在线分片 shard-2 合约不受影响');
    } finally {
      perpetual.stop();
    }
  }

  // 2) 远程 IPC 模式（feed === null）：同步推送的轻量 invalidate 键列表使第 257+ 条合约在拆批完成前立即可见失活，且后续拆批不会复活旧 mark
  {
    const setup = makeBigShardSetup();
    const feed = createPerpetualFeed(setup.options);
    const seenEvents: Array<{ type: string; book?: string[]; funding?: string[]; mark?: string[] }> = [];
    const remote = createPerpetualMonitor({
      exchanges: setup.options.exchanges,
      now: setup.clock,
      log: () => {},
      remote: {
        epoch: () => 'remote-epoch-1',
        subscribe: (receive) => feed.subscribe(event => {
          seenEvents.push(event as { type: string; book?: string[]; funding?: string[]; mark?: string[] });
          receive(event);
        }),
        execution: () => ({
          fx: async () => { throw new Error('unused'); },
          depth: async () => { throw new Error('unused'); },
          exit: async () => { throw new Error('unused'); },
          stop: () => {},
        }),
        metrics: async () => { throw new Error('unused'); },
        funding: async () => { throw new Error('unused'); },
        price: async () => { throw new Error('unused'); },
        fundamentals: {
          refresh: async () => {},
          get: () => null,
          describe: (base: string) => ({ base, coinId: null, status: 'pending', reason: 'unused' }),
        },
        positioning: async () => { throw new Error('unused'); },
      },
    });
    try {
      remote.start();
      await until(() => setup.sockets.filter(s => !s.closed && s.readyState === 1).length === 2, '远程模式双分片连接就绪');
      const { s1 } = setup.pushAll();
      await until(() => remote.book('alpha', 'S269USDT') !== null && remote.book('alpha', 'KEEPUSDT') !== null, '远程全量合约盘口入库');
      assert.equal(feed.isBookLive('alpha:S269USDT'), true);

      seenEvents.length = 0;
      s1.drop();
      assert.equal(feed.isBookLive('alpha:S269USDT'), false, '断连后 isBookLive 立即返回 false');
      const inv = seenEvents.find(e => e.type === 'invalidate');
      assert.ok(inv, '大分片断连须同步发出轻量 invalidate 事件');
      assert.equal(inv.book?.includes('alpha:S269USDT'), true);
      assert.equal(inv.funding?.includes('alpha:S269USDT'), true);
      assert.equal(inv.mark?.includes('alpha:S269USDT'), true);

      // 拆批 setImmediate 尚未执行前，远程下游第 270 条合约已立即失活
      assert.equal(remote.book('alpha', 'S269USDT'), null, '远程模式断连瞬间第 257+ 条合约 book() 必须立即返回 null');
      const q269Sync = remote.liveQuotes().find(q => q.symbol === 'S269USDT')!;
      assert.deepEqual([q269Sync.bid, q269Sync.ask, q269Sync.fundingRate, q269Sync.mark], [null, null, null, null]);
      assert.notEqual(remote.book('alpha', 'KEEPUSDT'), null);

      // 待后台 setImmediate 拆批推送完成后，第 270 条合约仍保持失活（不会被旧 quote 复活）
      await settle();
      await settle();
      const q269AfterDrain = remote.liveQuotes().find(q => q.symbol === 'S269USDT')!;
      assert.deepEqual([q269AfterDrain.bid, q269AfterDrain.ask, q269AfterDrain.fundingRate, q269AfterDrain.mark], [null, null, null, null]);
    } finally {
      remote.stop();
      feed.close();
    }
  }
});

test('R3 复审 #104 P2-1：大分片首轮未拆批前断连携带 markTimes 防迟到帧复活 deadMarks，且 monitor-data patchMode 转发 invalidate 同步清 sentBookTimes/sentFunding', async () => {
  type MockShardSocket = { url: string; readyState: number; closed: boolean; emit(type: string, data?: unknown): void; drop(): void };
  const makeShardSocketClass = (sockets: MockShardSocket[]) => class ShardSocket {
    readyState = 0; binaryType = 'blob'; closed = false;
    readonly listeners = new Map<string, ((event: { data: unknown }) => void)[]>();
    readonly url: string;
    constructor(url: string) {
      this.url = url;
      sockets.push(this);
      setTimeout(() => { if (!this.closed) { this.readyState = 1; this.emit('open'); } }, 0);
    }
    addEventListener(type: string, listener: (event: { data: unknown }) => void): void {
      this.listeners.set(type, [...this.listeners.get(type) ?? [], listener]);
    }
    emit(type: string, data?: unknown): void { for (const listener of this.listeners.get(type) ?? []) listener({ data }); }
    send(): void {}
    close(): void { this.closed = true; this.readyState = 3; }
    drop(): void { this.readyState = 3; this.emit('close'); }
  };

  // 1) 首轮大批量 observe() 仅同步发出前 256 条，第 270 条合约（S269USDT）尚未通过 setImmediate 送达远端即断连：
  //    invalidate 携带 markTimes=[t0]，远端 quotes 尚无 S269USDT 时仍记录 deadMarks['alpha:S269USDT']=t0，
  //    随后 drainDirty 迟到旧 quote（markAt=t0）绝不复活 mark；重连后新 markAt=t1 才恢复。
  {
    let clock = Date.UTC(2026, 11, 20, 12, 30, 0);
    const sockets: MockShardSocket[] = [];
    const ShardSocket = makeShardSocketClass(sockets);
    const shard1Markets: PerpetualMarket[] = Array.from({ length: 270 }, (_, i) => ({
      id: `alpha:S${i}USDT`, exchange: 'alpha', symbol: `S${i}USDT`, base: `S${i}`, quoteCurrency: 'USDT', multiplier: 1,
    }));
    const shard2Market: PerpetualMarket = {
      id: 'alpha:KEEPUSDT', exchange: 'alpha', symbol: 'KEEPUSDT', base: 'KEEP', quoteCurrency: 'USDT', multiplier: 1,
    };
    const options: PerpetualOptions = {
      exchanges: [{ id: 'alpha', name: 'Alpha', kind: 'cex' }],
      discover: async () => [...shard1Markets, shard2Market],
      subscriptions: () => [
        { url: 'wss://alpha.test/shard-1', markets: shard1Markets, subscribe: [], sendIntervalMs: 1 },
        { url: 'wss://alpha.test/shard-2', markets: [shard2Market], subscribe: [], sendIntervalMs: 1 },
      ],
      parse: ((_ex: string, payload: unknown) => (payload as { updates?: PerpetualUpdate[] }).updates ?? []) as PerpetualOptions['parse'],
      control: (() => null) as PerpetualOptions['control'],
      WebSocketImpl: ShardSocket,
      now: () => clock,
      retryMs: 20,
      observationIntervalMs: 10,
      broadcastIntervalMs: 60_000,
      log: () => {},
    };
    const feed = createPerpetualFeed(options);

    let droppedDuringFirstBatch = false;
    let invMarkTimeFor269: number | null | undefined;
    let s1Ref: MockShardSocket | undefined;
    const remote = createPerpetualMonitor({
      exchanges: options.exchanges,
      now: () => clock,
      log: () => {},
      remote: {
        epoch: () => 'remote-p21',
        subscribe: receive => feed.subscribe(event => {
          if (event.type === 'invalidate') {
            const idx = event.mark.indexOf('alpha:S269USDT');
            if (idx >= 0) invMarkTimeFor269 = event.markTimes?.[idx];
          }
          receive(event);
          // 在首轮 observe() 同步送出前 256 条后、第 2 批（含 S269USDT）setImmediate 运行之前立刻断连 shard-1！
          if (!droppedDuringFirstBatch && event.type === 'quotes' && event.quotes.length === 256 && s1Ref) {
            droppedDuringFirstBatch = true;
            assert.equal(remote.liveQuotes().some(q => q.symbol === 'S269USDT'), false, '断连前远端尚未收到第 270 条合约');
            s1Ref.drop();
          }
        }),
        execution: () => ({
          fx: async () => { throw new Error('unused'); },
          depth: async () => { throw new Error('unused'); },
          exit: async () => { throw new Error('unused'); },
          stop: () => {},
        }),
        metrics: async () => { throw new Error('unused'); },
        funding: async () => { throw new Error('unused'); },
        price: async () => { throw new Error('unused'); },
        fundamentals: {
          refresh: async () => {},
          get: () => null,
          describe: (base: string) => ({ base, coinId: null, status: 'pending', reason: 'unused' }),
        },
        positioning: async () => { throw new Error('unused'); },
      },
    });
    try {
      remote.start();
      await until(() => sockets.filter(s => !s.closed && s.readyState === 1).length === 2, 'P2-1 双分片连接就绪');
      s1Ref = sockets.find(s => s.url.endsWith('/shard-1') && !s.closed && s.readyState === 1)!;
      const s2 = sockets.find(s => s.url.endsWith('/shard-2') && !s.closed && s.readyState === 1)!;
      // 仅发 mark（不带 fundingRate，确保无法借 co-delivered funding 兜底），精准验证 deadMarks
      s1Ref.emit('message', JSON.stringify({
        updates: shard1Markets.map((m, i) => ({
          exchange: 'alpha', symbol: m.symbol, base: m.base, quoteCurrency: 'USDT',
          bid: 100 + i * 0.01, ask: 100.1 + i * 0.01, mark: 100.05 + i * 0.01,
          sourceTime: clock,
        })),
      }));
      s2.emit('message', JSON.stringify({
        updates: [{
          exchange: 'alpha', symbol: 'KEEPUSDT', base: 'KEEP', quoteCurrency: 'USDT',
          bid: 50, ask: 50.1, mark: 50.05, sourceTime: clock,
        }],
      }));
      await until(() => droppedDuringFirstBatch, '触发首轮拆批中途断连');
      assert.equal(invMarkTimeFor269, clock, 'invalidate 必须携带被失效合约的原 markAt');

      // 让后续 setImmediate 拆批把迟到的旧 quote（含 S269USDT, markAt=clock）送到远端
      await settle();
      await settle();
      await until(() => remote.liveQuotes().some(q => q.symbol === 'S269USDT'), '迟到拆批已到达远端');
      const q269Late = remote.liveQuotes().find(q => q.symbol === 'S269USDT')!;
      assert.equal(q269Late.mark, null, '#104 P2-1：首轮拆批前即断连的迟到 quote 绝不可清除 deadMarks 误复活旧 mark');

      // 等待 shard-1 自动重连并发送更新后的 markAt（clock + 5000）-> mark 恢复在线
      await until(() => sockets.some(s => s !== s1Ref && s.url.endsWith('/shard-1') && !s.closed && s.readyState === 1), 'shard-1 自动重连');
      clock += 5_000;
      const s1Reconnected = sockets.find(s => s !== s1Ref && s.url.endsWith('/shard-1') && !s.closed && s.readyState === 1)!;
      s1Reconnected.emit('message', JSON.stringify({
        updates: [{
          exchange: 'alpha', symbol: 'S269USDT', base: 'S269', quoteCurrency: 'USDT',
          bid: 102, ask: 102.1, mark: 102.05, sourceTime: clock,
        }],
      }));
      await until(() => remote.liveQuotes().find(q => q.symbol === 'S269USDT')?.mark === 102.05, '重连新 markAt 恢复在线');
    } finally {
      remote.stop();
      feed.close();
    }
  }

  // 2) monitor-data patchMode 转发 invalidate 时同步清理 sentBookTimes/sentFunding：同 ms 恢复相同 quote+bookTime 不得被差量去重吞掉
  {
    const clock = Date.UTC(2026, 11, 20, 12, 40, 0);
    const sockets: MockShardSocket[] = [];
    const ShardSocket = makeShardSocketClass(sockets);
    const shard1Markets: PerpetualMarket[] = Array.from({ length: 270 }, (_, i) => ({
      id: `beta:B${i}USDT`, exchange: 'beta', symbol: `B${i}USDT`, base: `B${i}`, quoteCurrency: 'USDT', multiplier: 1,
    }));
    const data = createMonitorData({
      now: () => clock,
      log: () => {},
      perpetual: {
        exchanges: [{ id: 'beta', name: 'Beta', kind: 'cex' }],
        discover: async () => shard1Markets,
        subscriptions: () => [
          { url: 'wss://beta.test/shard-1', markets: shard1Markets, subscribe: [], sendIntervalMs: 1 },
          { url: 'wss://beta.test/shard-2', markets: [shard1Markets[269]!], subscribe: [], sendIntervalMs: 1 },
        ],
        parse: ((_ex: string, payload: unknown) => (payload as { updates?: PerpetualUpdate[] }).updates ?? []) as PerpetualOptions['parse'],
        control: (() => null) as PerpetualOptions['control'],
        WebSocketImpl: ShardSocket,
        now: () => clock,
        retryMs: 60_000,
        observationIntervalMs: 10,
        broadcastIntervalMs: 60_000,
        log: () => {},
      },
    });
    const ac = new AbortController();
    const emitted: Array<{ type: string; patches?: unknown[]; book?: string[]; funding?: string[] }> = [];
    let s2Ref: MockShardSocket | undefined;
    let replayedOnInvalidate = false;
    try {
      data.stream('monitor.perpetual.quotePatches', null, ev => {
        const typed = ev as { type: string; patches?: unknown[]; book?: string[]; funding?: string[] };
        emitted.push(typed);
        // 在 invalidate 同步到达、且 B269USDT 尚未通过 setImmediate 推送 null bookTime 之前，经另一活跃连接同 ms 回推完全相同的 B269USDT 报价
        if (!replayedOnInvalidate && typed.type === 'invalidate' && typed.book?.includes('beta:B269USDT') && s2Ref) {
          replayedOnInvalidate = true;
          s2Ref.emit('message', JSON.stringify({
            updates: [{
              exchange: 'beta', symbol: 'B269USDT', base: 'B269', quoteCurrency: 'USDT',
              bid: 100 + 269 * 0.01, ask: 100.1 + 269 * 0.01, mark: 100.05 + 269 * 0.01,
              sourceTime: clock,
            }],
          }));
        }
      }, ac.signal);
      await until(() => sockets.filter(s => !s.closed && s.readyState === 1).length === 2, 'monitor-data 双 socket 就绪');
      const s1 = sockets.find(s => s.url.endsWith('/shard-1') && !s.closed && s.readyState === 1)!;
      s2Ref = sockets.find(s => s.url.endsWith('/shard-2') && !s.closed && s.readyState === 1)!;
      s1.emit('message', JSON.stringify({
        updates: shard1Markets.map((m, i) => ({
          exchange: 'beta', symbol: m.symbol, base: m.base, quoteCurrency: 'USDT',
          bid: 100 + i * 0.01, ask: 100.1 + i * 0.01, mark: 100.05 + i * 0.01,
          sourceTime: clock,
        })),
      }));
      await until(() => emitted.filter(x => x.type === 'quotePatches').reduce((n, x) => n + (x.patches?.length ?? 0), 0) >= 270, '首批 270 条 quotePatches 发出');

      emitted.length = 0;
      s1.drop();
      assert.equal(replayedOnInvalidate, true, '断连应同步触发 invalidate 并在 B269USDT 拆批前重推');
      // 等后续 observe()/setImmediate 把 B269USDT（字段与 sentQuotes 完全一致、bookTime 同为 [clock, clock]）送出
      await until(() => emitted.some(e =>
        e.type === 'quotePatches' && (e.patches as Array<[string, Record<string, unknown>, string[], [number, number] | null, number | null]> | undefined)?.some(
          p => p[0] === 'beta:B269USDT' && p[3]?.[0] === clock && p[3]?.[1] === clock,
        ),
      ), '#104 P2-1：invalidate 清 sentBookTimes 后，即使 quote 字段零变化且同 ms 恢复相同 bookTime 也必须发出 patch 恢复远端 bookTimes');
    } finally {
      ac.abort();
      data.close();
    }
  }
});

test('L1 一档量换算、Bybit 增量清旧量、SSE 15% 节流与只减仓元数据', () => {
  const now = 1_800_000_000_000;
  // 1. Binance 1000PEPE multiplier scales price down and size up so notional stays exact.
  const bnPepe: PerpetualMarket = { id: 'binance:1000PEPEUSDT', exchange: 'binance', symbol: '1000PEPEUSDT', base: 'PEPE', quoteCurrency: 'USDT', multiplier: 1000 };
  const [bnParsed] = parseMessage('binance', { e: 'bookTicker', s: '1000PEPEUSDT', b: '0.01', B: '500000', a: '0.0101', A: '400000', T: now }, [bnPepe], now);
  assert.ok(bnParsed && bnParsed.bid != null && bnParsed.bidSize != null);
  assert.ok(Math.abs(bnParsed.bid - 0.00001) < 1e-12);
  assert.equal(bnParsed.bidSize, 500_000_000);
  assert.ok(Math.abs(bnParsed.bid * bnParsed.bidSize - 5_000) < 1e-6);

  // 2. OKX verified contractSize vs unverified fail-closed null.
  const okxVerified: PerpetualMarket = { id: 'okx:BTC-USDT-SWAP', exchange: 'okx', symbol: 'BTC-USDT-SWAP', base: 'BTC', quoteCurrency: 'USDT', multiplier: 1, contractSize: 0.01 };
  const okxUnverified: PerpetualMarket = { id: 'okx:ETH-USDT-SWAP', exchange: 'okx', symbol: 'ETH-USDT-SWAP', base: 'ETH', quoteCurrency: 'USDT', multiplier: 1, contractSize: null };
  const okxParsed = parseMessage('okx', {
    arg: { channel: 'tickers', instId: 'BTC-USDT-SWAP' },
    data: [{ instId: 'BTC-USDT-SWAP', bidPx: '100000', bidSz: '20', askPx: '100010', askSz: '15', ts: String(now) }],
  }, [okxVerified, okxUnverified], now);
  assert.ok(okxParsed[0] && okxParsed[0].bidSize != null);
  assert.ok(Math.abs(okxParsed[0].bidSize - 0.2) < 1e-9);
  const okxFailClosed = parseMessage('okx', {
    arg: { channel: 'tickers', instId: 'ETH-USDT-SWAP' },
    data: [{ instId: 'ETH-USDT-SWAP', bidPx: '3000', bidSz: '20', askPx: '3001', askSz: '15', ts: String(now) }],
  }, [okxVerified, okxUnverified], now);
  assert.equal(okxFailClosed[0]?.bidSize, null);
  assert.equal(okxFailClosed[0]?.askSize, null);

  // 3. Gate quanto_multiplier scales bidSize/askSize.
  const gateBtc: PerpetualMarket = { id: 'gate:BTC_USDT', exchange: 'gate', symbol: 'BTC_USDT', base: 'BTC', quoteCurrency: 'USDT', multiplier: 1, contractSize: 0.0001 };
  const [gateParsed] = parseMessage('gate', {
    event: 'update',
    channel: 'futures.book_ticker',
    result: { s: 'BTC_USDT', b: '100000', B: '100', a: '100010', A: '200', t: now },
  }, [gateBtc], now);
  assert.ok(gateParsed && gateParsed.bidSize != null && gateParsed.askSize != null);
  assert.ok(Math.abs(gateParsed.bidSize - 0.01) < 1e-9);
  assert.ok(Math.abs(gateParsed.askSize - 0.02) < 1e-9);

  // 4. Bybit delta: price-only update clears stale size; size-only update refreshes size.
  const bybitM: PerpetualMarket = { id: 'bybit:BTCUSDT', exchange: 'bybit', symbol: 'BTCUSDT', base: 'BTC', quoteCurrency: 'USDT', multiplier: 1 };
  const [bybitFull] = parseMessage('bybit', { topic: 'tickers.BTCUSDT', ts: now, data: { symbol: 'BTCUSDT', bid1Price: '100', bid1Size: '50', ask1Price: '101', ask1Size: '60' } }, [bybitM], now);
  const q1 = mergePerpetualQuote(undefined, bybitFull!, now);
  assert.ok(q1);
  assert.equal(q1.bidSize, 50);
  const [bybitPriceOnly] = parseMessage('bybit', { topic: 'tickers.BTCUSDT', ts: now + 100, data: { symbol: 'BTCUSDT', bid1Price: '100.5' } }, [bybitM], now + 100);
  const q2 = mergePerpetualQuote(q1, bybitPriceOnly!, now + 100);
  assert.ok(q2);
  assert.equal(q2.bid, 100.5);
  assert.equal(q2.bidSize, null);
  const [bybitSizeOnly] = parseMessage('bybit', { topic: 'tickers.BTCUSDT', ts: now + 200, data: { symbol: 'BTCUSDT', bid1Size: '80' } }, [bybitM], now + 200);
  const q3 = mergePerpetualQuote(q2, bybitSizeOnly!, now + 200);
  assert.ok(q3);
  assert.equal(q3.bidSize, 80);

  // 5. SSE delta 15% relative pacing on bidSize/askSize.
  const prevMap = new Map<string, PerpetualQuote>([[`${q1.exchange}:${q1.symbol}`, q1]]);
  const baseSnap = { schemaVersion: 1 as const, monitorId: 'perpetual' as const, status: 'live' as const, generatedAt: now, streamId: 's', sequence: 1, updatedAt: now, staleAfterMs: 30_000, exchanges: [] };
  const smallSizeChange: PerpetualQuote = { ...q1, bidSize: 55, bidAskAt: now + 500, receivedAt: now + 500 }; // +10% < 15%
  const snapB = { ...baseSnap, sequence: 2, generatedAt: now + 500, updatedAt: now + 500, quotes: [smallSizeChange] };
  assert.equal(createPerpetualDelta(snapB, prevMap, 5_000).updates.length, 0);
  const bigSizeChange: PerpetualQuote = { ...q1, bidSize: 65, bidAskAt: now + 600, receivedAt: now + 600 }; // +30% >= 15%
  const snapC = { ...baseSnap, sequence: 3, generatedAt: now + 600, updatedAt: now + 600, quotes: [bigSizeChange] };
  assert.equal(createPerpetualDelta(snapC, prevMap, 5_000).updates.length, 1);

  // 6. reduceOnlyMetadata (Gate & Bitget -1 -> null).
  assert.equal(reduceOnlyMetadata('gate', { in_delisting: true }, now).reduceOnly, true);
  assert.equal(reduceOnlyMetadata('gate', { delisting_time: Math.floor((now - 10_000) / 1000) }, now).reduceOnly, true);
  assert.equal(reduceOnlyMetadata('bitget', { limitOpenTime: '-1' }, now).reduceOnlyAt, null);
  const bgFuture = reduceOnlyMetadata('bitget', { limitOpenTime: String(now + 60_000) }, now);
  assert.equal(bgFuture.reduceOnly, false);
  assert.equal(bgFuture.reduceOnlyAt, now + 60_000);
  assert.equal(isQuoteReduceOnly(bgFuture, now), false);
  assert.equal(isQuoteReduceOnly(bgFuture, now + 60_000), true);
});

test('微观真实性守卫与加密同名异币异常价差熔断', () => {
  const now = 1_800_000_000_000;
  const q = (exchange: string, base: string, bid: number, ask: number, mark: number, extra: Record<string, unknown> = {}) => ({
    exchange, symbol: `${base}USDT`, base, quoteCurrency: 'USDT', assetClass: 'crypto',
    bid, ask, mark, last: mark, bidSize: 100, askSize: 100,
    receivedAt: now, bidAskAt: now, markAt: now, fundingAt: now, sourceTime: now,
    fundingRate: 0.0001, fundingIntervalHours: 8, nextFundingAt: now + 3_600_000,
    transport: 'ws' as const, comparable: true, ...extra,
  });
  const quotes = [
    // Healthy pair (leg spread 0.05%, mark dev 0.025%, top book $10,000)
    q('binance', 'OK', 99.95, 100, 99.975),
    q('bybit', 'OK', 100.3, 100.35, 100.325),
    // Wide leg spread (1.0%)
    q('binance', 'WIDE', 99, 100, 99.5),
    q('bybit', 'WIDE', 100.5, 100.6, 100.55),
    // High mark deviation (2.0%)
    q('binance', 'MARKDEV', 100, 100.05, 98),
    q('bybit', 'MARKDEV', 100.4, 100.45, 100.42),
    // Thin top-of-book ($200)
    q('binance', 'THIN', 100, 100.05, 100.02, { bidSize: 2, askSize: 2 }),
    q('bybit', 'THIN', 100.4, 100.45, 100.42, { bidSize: 2, askSize: 2 }),
    // ReduceOnly leg
    q('binance', 'RO', 100, 100.05, 100.02, { reduceOnly: true }),
    q('bybit', 'RO', 100.8, 100.85, 100.82),
    // Same-ticker-different-token (>30% price gap & >25% mark gap)
    q('binance', 'GHOST', 1.0, 1.001, 1.0005),
    q('gate', 'GHOST', 1.8, 1.802, 1.801),
  ];
  const exchanges = [
    { id: 'binance', name: 'Binance', kind: 'cex' as const, status: 'live' as const, marketCount: 6, quoteCount: 6, lastMessageAt: now, error: null },
    { id: 'bybit', name: 'Bybit', kind: 'cex' as const, status: 'live' as const, marketCount: 5, quoteCount: 5, lastMessageAt: now, error: null },
    { id: 'gate', name: 'Gate', kind: 'cex' as const, status: 'live' as const, marketCount: 1, quoteCount: 1, lastMessageAt: now, error: null },
  ];
  const snapshot = {
    schemaVersion: 1 as const, monitorId: 'perpetual' as const, status: 'live' as const, generatedAt: now,
    updatedAt: now, staleAfterMs: 30_000, exchanges, quotes,
  };

  assert.ok(Math.abs(quoteLegSpreadPercent(quotes[2]!)! - 1.005025) < 0.02);
  assert.ok(quoteMarkDeviationPercent(quotes[4]!, 'buy', now, 30_000)! > 1.9);
  assert.ok(Math.abs(quoteTopNotionalUsd(quotes[6]!, 'buy', null)! - 200.1) < 0.2);

  // Crypto anomaly breaker removes GHOST automatically and surfaces anomalyReviews().
  const selector = createPerpetualRankingSelector();
  const baseRows = selector(snapshot, defaultPerpetualFilters, now);
  assert.ok(!baseRows.some(r => r.base === 'GHOST'));
  assert.ok(selector.anomalyReviews().some(msg => msg.includes('GHOST')));

  // Truth guards filter out WIDE, MARKDEV, THIN, RO while keeping OK.
  const guarded = rankPerpetualSpreads(snapshot, {
    ...defaultPerpetualFilters,
    excludeDelisting: true,
    maxLegSpreadPercent: 0.3,
    maxMarkDeviationPercent: 0.6,
    minTopBookUsd: 3_000,
  }, now);
  assert.deepEqual(guarded.map(r => r.base), ['OK']);

  // P1-2: non-crossCurrency USDC/USDC pair with minTopBookUsd reacts to FX arrival and 180s FX expiry.
  const usdcQuotes = [
    q('binance', 'USDCCOIN', 100, 100.02, 100.01, { symbol: 'USDCCOINUSDC', quoteCurrency: 'USDC', bidSize: 60, askSize: 60 }),
    q('bybit', 'USDCCOIN', 100.5, 100.52, 100.51, { symbol: 'USDCCOINUSDC', quoteCurrency: 'USDC', bidSize: 60, askSize: 60 }),
  ];
  const usdcSnapshot = { ...snapshot, quotes: usdcQuotes };
  const usdcFilters = { ...defaultPerpetualFilters, crossCurrency: false, minTopBookUsd: 3_000 };
  const fxSelector = createPerpetualRankingSelector();
  assert.deepEqual(fxSelector(usdcSnapshot, usdcFilters, now, undefined, null), []);
  const fx = { baseCurrency: 'USDT' as const, generatedAt: now, staleAfterMs: 180_000, rates: { USDC: { bid: 1.0, ask: 1.0, at: now, source: 'test' } } };
  const withFx = fxSelector(usdcSnapshot, usdcFilters, now, undefined, fx);
  assert.deepEqual(withFx.map(r => r.base), ['USDCCOIN']);
  assert.ok(withFx[0]!.longTopNotionalUsd != null && withFx[0]!.longTopNotionalUsd >= 6_000);
  // Advance past 180s FX expiry while keeping quote timestamps fresh via refreshed snapshot -> selector must invalidate and filter out.
  const afterExpiryNow = now + 185_000;
  const refreshedUsdcSnapshot = {
    ...usdcSnapshot,
    generatedAt: afterExpiryNow,
    updatedAt: afterExpiryNow,
    quotes: usdcQuotes.map(item => ({ ...item, receivedAt: afterExpiryNow, bidAskAt: afterExpiryNow, markAt: afterExpiryNow })),
  };
  assert.deepEqual(fxSelector(refreshedUsdcSnapshot, usdcFilters, afterExpiryNow, undefined, fx), []);

  // P2-4: reduceOnlyMetadata works without explicit 3rd `now` argument.
  const defaultNowMeta = reduceOnlyMetadata('bitget', { limitOpenTime: String(Date.now() - 1_000) });
  assert.equal(defaultNowMeta.reduceOnly, true);
  assert.ok(defaultNowMeta.reduceOnlyAt !== null);
});
