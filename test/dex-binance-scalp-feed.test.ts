// Binance 美股 U 本位永续剥头皮行情源测试（docs/dexspread.md 第 49 节）。
// 覆盖：TRADIFI_PERPETUAL + EQUITY 严格筛选、USDT 优先、去分隔符唯一匹配、目录重试、动态订退、保活/静默重连、分段历史与停止清理。
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import {
  BINANCE_FAPI_TIME,
  SCALP_LEAD_CATALOG_RETRY_MS,
  SCALP_LEAD_TOP_MAX_AGE_MS,
  createBinanceScalpFeed,
  isBinanceUsEquityPerp,
  matchBinanceUsEquityCatalog,
  type ScalpLeadLagSample,
} from '../src/varlighter/binance-scalp-feed.ts';
import type { SocketLike } from '../src/varlighter/feeds.ts';
import { BINANCE_FAPI_EXCHANGE_INFO, BINANCE_FSTREAM_WS } from '../src/varlighter/lead.ts';
import type { MarketSpec } from '../src/varlighter/model.ts';
import type { LeadRefCatalogEntry } from '../src/varlighter/views.ts';

class FakeSocket implements SocketLike {
  readyState = 0;
  sent: Record<string, unknown>[] = [];
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  readonly url: string;
  constructor(url = '') { this.url = url; }
  send(data: string) { this.sent.push(JSON.parse(data)); }
  close() { this.readyState = 3; }
  open() { this.readyState = 1; this.onopen?.({}); }
  push(message: unknown) { this.onmessage?.({ data: JSON.stringify(message) }); }
}

const mkMarket = (symbol: string, id: number): MarketSpec => ({
  venue: 'entropy',
  symbol,
  name: symbol,
  id,
  coin: `io:${symbol}`,
  mark: 100,
  index: 100,
  fundingHourly: 0,
  sizeDecimals: 2,
  priceDecimals: 2,
  minBase: 0.01,
  minQuote: 10,
  takerFeeBps: 0.9,
});

const settle = () => new Promise(resolve => setTimeout(resolve, 15));

async function subscriptionFixture(t: TestContext, symbols = ['NVDA'], connections = 3, timeAvailable = true) {
  let clock = Date.parse('2026-12-04T12:00:00Z');
  const sockets: { index: number; ip: string | undefined; socket: FakeSocket }[] = [];
  const lagSamples: ScalpLeadLagSample[] = [];
  const ticks: string[] = [];
  const feed = createBinanceScalpFeed({
    fetchImpl: async url => {
      if (String(url) === BINANCE_FAPI_TIME) {
        if (!timeAvailable) throw new Error('模拟时间接口暂不可用');
        return Response.json({ serverTime: clock });
      }
      assert.equal(String(url), BINANCE_FAPI_EXCHANGE_INFO);
      return Response.json({
        symbols: symbols.map(baseAsset => ({
          symbol: `${baseAsset}USDT`, baseAsset, quoteAsset: 'USDT', marginAsset: 'USDT',
          contractType: 'TRADIFI_PERPETUAL', underlyingType: 'EQUITY', status: 'TRADING',
        })),
      });
    },
    connect: (url, meta) => {
      const socket = new FakeSocket(url);
      sockets.push({ index: meta!.slotIndex, ip: meta!.ip, socket });
      return socket;
    },
    connections,
    resolveIps: async () => ['192.0.2.1', '192.0.2.2', '192.0.2.3'].slice(0, connections),
    onLagSample: sample => lagSamples.push(sample),
    onTick: (_pair, symbol) => ticks.push(symbol),
    now: () => clock,
    stopSignal: new AbortController().signal,
  });
  t.after(() => feed.close());
  feed.setEntropyMarkets(symbols.map((symbol, index) => mkMarket(symbol, index + 1)));
  feed.setActivePairs(symbols.map(symbol => `binance:${symbol}USDT|entropy:${symbol}`));
  feed.start();
  await feed.refreshCatalog();
  assert.equal(sockets.length, connections);
  for (const { socket } of sockets) socket.open();
  return {
    feed, sockets, lagSamples, ticks, now: () => clock,
    advance(ms: number, tick = true) {
      clock += ms;
      if (tick) feed.tick();
    },
  };
}

function latestRequestId(socket: FakeSocket, method: string): number {
  const request = socket.sent.at(-1);
  assert.equal(request?.method, method);
  assert.ok(typeof request?.id === 'number');
  return request.id;
}

test('目录筛选：仅放行 Binance TRADIFI_PERPETUAL + underlyingType=EQUITY，USDT 优先与去点号唯一匹配', () => {
  const entries: LeadRefCatalogEntry[] = [
    { symbol: 'NVDAUSDT', baseAsset: 'NVDA', quoteAsset: 'USDT', contractType: 'TRADIFI_PERPETUAL', underlyingType: 'EQUITY' },
    { symbol: 'NVDAUSDC', baseAsset: 'NVDA', quoteAsset: 'USDC', contractType: 'TRADIFI_PERPETUAL', underlyingType: 'EQUITY' },
    { symbol: 'BRKBUSDT', baseAsset: 'BRKB', quoteAsset: 'USDT', contractType: 'TRADIFI_PERPETUAL', underlyingType: 'EQUITY' },
    { symbol: 'BTCUSDT', baseAsset: 'BTC', quoteAsset: 'USDT', contractType: 'PERPETUAL', underlyingType: 'COIN' },
    { symbol: 'XAUUSDT', baseAsset: 'XAU', quoteAsset: 'USDT', contractType: 'TRADIFI_PERPETUAL', underlyingType: 'COMMODITY' },
    { symbol: 'XIAOMIUSDT', baseAsset: 'XIAOMI', quoteAsset: 'USDT', contractType: 'TRADIFI_PERPETUAL', underlyingType: 'HK_EQUITY' },
    { symbol: 'SKHYUSDT', baseAsset: 'SKHY', quoteAsset: 'USDT', contractType: 'TRADIFI_PERPETUAL', underlyingType: 'KR_EQUITY' },
    { symbol: 'TSLAUSDT', baseAsset: 'TSLA', quoteAsset: 'USDT', contractType: 'TRADIFI_PERPETUAL', underlyingType: 'EQUITY', underlyingSubType: ['pre-market'] },
    { symbol: 'AAPLUSDT', baseAsset: 'AAPL', quoteAsset: 'USDT', contractType: 'PERPETUAL', underlyingType: 'EQUITY' },
    { symbol: 'MISSUSDT', baseAsset: 'MISS', quoteAsset: 'USDT', contractType: 'TRADIFI_PERPETUAL' },
  ];
  assert.deepEqual(entries.filter(isBinanceUsEquityPerp).map(e => e.symbol), ['NVDAUSDT', 'NVDAUSDC', 'BRKBUSDT']);

  const matched = matchBinanceUsEquityCatalog(entries, [
    mkMarket('NVDA', 1),
    mkMarket('BRK.B', 2),
    mkMarket('BTC', 3),
    mkMarket('XIAOMI', 4),
    mkMarket('TSLA', 5),
    mkMarket('AAPL', 6),
    mkMarket('MISS', 7),
  ]);
  assert.deepEqual(matched, [
    { pairKey: 'binance:BRKBUSDT|entropy:BRK.B', binanceSymbol: 'BRKBUSDT', entropySymbol: 'BRK.B', entropyCoin: 'io:BRK.B', baseAsset: 'BRKB', quoteAsset: 'USDT' },
    { pairKey: 'binance:NVDAUSDT|entropy:NVDA', binanceSymbol: 'NVDAUSDT', entropySymbol: 'NVDA', entropyCoin: 'io:NVDA', baseAsset: 'NVDA', quoteAsset: 'USDT' },
  ]);
});

test('WS 生命周期：目录退避重试、动态订退、保活/静默重连与分段 topAt', async () => {
  let clock = Date.parse('2026-12-03T12:00:00Z');
  let failCatalog = true;
  const fetches: string[] = [];
  const sockets: FakeSocket[] = [];
  const ticks: { pairKey: string; sym: string; bid: number; ask: number }[] = [];
  const stop = new AbortController();

  const feed = createBinanceScalpFeed({
    now: () => clock,
    monoNow: () => clock,
    stopSignal: stop.signal,
    fetchImpl: (async url => {
      fetches.push(String(url));
      if (failCatalog) return new Response('unavailable', { status: 503 });
      return Response.json({
        symbols: [
          { symbol: 'NVDAUSDT', baseAsset: 'NVDA', quoteAsset: 'USDT', marginAsset: 'USDT', contractType: 'TRADIFI_PERPETUAL', underlyingType: 'EQUITY', status: 'TRADING' },
          { symbol: 'COINUSDT', baseAsset: 'COIN', quoteAsset: 'USDT', marginAsset: 'USDT', contractType: 'TRADIFI_PERPETUAL', underlyingType: 'EQUITY', status: 'TRADING' },
          { symbol: 'BTCUSDT', baseAsset: 'BTC', quoteAsset: 'USDT', marginAsset: 'USDT', contractType: 'PERPETUAL', underlyingType: 'COIN', status: 'TRADING' },
        ],
      });
    }) as typeof fetch,
    connect: url => { const s = new FakeSocket(url); sockets.push(s); return s; },
    onTick: (pairKey, sym, top) => { ticks.push({ pairKey, sym, bid: top.bid, ask: top.ask }); },
  });

  try {
    feed.setEntropyMarkets([mkMarket('NVDA', 1), mkMarket('BTC', 2)]);
    feed.start();
    await settle();
    assert.deepEqual(fetches, [BINANCE_FAPI_EXCHANGE_INFO]);
    assert.equal(sockets.length, 0);
    assert.match(feed.status().catalogError ?? '', /503/);

    clock += SCALP_LEAD_CATALOG_RETRY_MS + 1;
    failCatalog = false;
    feed.tick();
    await settle();
    assert.equal(sockets.length, 1);
    const s1 = sockets[0]!;
    assert.equal(s1.url, BINANCE_FSTREAM_WS);
    s1.open();
    assert.deepEqual(s1.sent, [{ method: 'SUBSCRIBE', params: ['nvdausdt@bookTicker'], id: 1 }]);

    // Valid tick + combined stream format + inverted tick revokes stale top & closes open segment (P2-22).
    const tTick = clock;
    s1.push({ e: 'bookTicker', s: 'NVDAUSDT', b: '182.10', a: '182.20' });
    s1.push({ stream: 'nvdausdt@bookTicker', data: { e: 'bookTicker', s: 'NVDAUSDT', b: '182.12', a: '182.22' } });
    assert.deepEqual(feed.top('NVDAUSDT', clock), { bid: 182.12, ask: 182.22, at: tTick });
    assert.deepEqual(feed.topAt('NVDAUSDT', tTick), { bid: 182.12, ask: 182.22, at: tTick });
    s1.push({ e: 'bookTicker', s: 'NVDAUSDT', b: '183.00', a: '182.00' });
    assert.equal(ticks.length, 2);
    assert.equal(feed.top('NVDAUSDT', clock), null, 'P2-22：倒挂 bookTicker 必须撤销旧一档');
    assert.equal(feed.topAt('NVDAUSDT', tTick), null, 'P2-22：倒挂 bookTicker 必须关闭当前连续分段');

    // B/A parsed into bidQty/askQty; invalid negative qty ignored without dropping price.
    s1.push({ e: 'bookTicker', u: 2, s: 'NVDAUSDT', b: '182.15', B: '12.5', a: '182.25', A: '7.25' });
    assert.deepEqual(feed.top('NVDAUSDT', clock), { bid: 182.15, ask: 182.25, at: tTick, bidQty: 12.5, askQty: 7.25 });
    assert.deepEqual(feed.topAt('NVDAUSDT', tTick), { bid: 182.15, ask: 182.25, at: tTick, bidQty: 12.5, askQty: 7.25 });
    s1.push({ e: 'bookTicker', u: 3, s: 'NVDAUSDT', b: '182.16', B: '-1', a: '182.26', A: 'bad' });
    assert.deepEqual(feed.top('NVDAUSDT', clock), { bid: 182.16, ask: 182.26, at: tTick });

    // Dynamic target update: add COIN, keep NVDA -> SUBSCRIBE only coinusdt@bookTicker.
    feed.setEntropyMarkets([mkMarket('NVDA', 1), mkMarket('COIN', 4)]);
    assert.deepEqual(s1.sent.at(-1), { method: 'SUBSCRIBE', params: ['coinusdt@bookTicker'], id: 2 });

    // Remove NVDA -> UNSUBSCRIBE nvdausdt@bookTicker.
    feed.setEntropyMarkets([mkMarket('COIN', 4)]);
    assert.deepEqual(s1.sent.at(-1), { method: 'UNSUBSCRIBE', params: ['nvdausdt@bookTicker'], id: 3 });

    // Restore NVDA and verify 45s keepalive & 90s silence reconnect.
    feed.setEntropyMarkets([mkMarket('NVDA', 1)]);
    clock += 45_000;
    feed.tick();
    assert.equal(s1.sent.at(-1)!.method, 'LIST_SUBSCRIPTIONS');
    s1.push({ result: ['nvdausdt@bookTicker'], id: latestRequestId(s1, 'LIST_SUBSCRIPTIONS') });

    const beforeDisconnect = clock;
    clock += 90_001;
    feed.tick();
    assert.equal(feed.status().connected, false);
    assert.equal(feed.topAt('NVDAUSDT', beforeDisconnect + SCALP_LEAD_TOP_MAX_AGE_MS + 1), null);
    clock += 1_100;
    feed.tick();
    assert.equal(sockets.length, 2);

    // Clearing entropyMarkets closes active socket cleanly.
    sockets[1]!.open();
    feed.setEntropyMarkets([]);
    assert.equal(sockets[1]!.readyState, 3);
  } finally {
    feed.close();
  }
});

test('异常防护：send 抛错平滑重连、onTick 异常隔离、停订重订不误合并分段', async () => {
  let clock = Date.parse('2026-12-03T12:00:00Z');
  let mono = 10_000;
  let throwSend = false;
  let throwOnTick = true;
  const sockets: FakeSocket[] = [];
  const okTicks: number[] = [];

  class GuardFakeSocket extends FakeSocket {
    override send(data: string) {
      if (throwSend) throw new Error('ws broken');
      super.send(data);
    }
  }

  const feed = createBinanceScalpFeed({
    fetchImpl: async () => Response.json({
      symbols: [
        { symbol: 'NVDAUSDT', baseAsset: 'NVDA', quoteAsset: 'USDT', marginAsset: 'USDT', contractType: 'TRADIFI_PERPETUAL', underlyingType: 'EQUITY', status: 'TRADING' },
        { symbol: 'AAPLUSDT', baseAsset: 'AAPL', quoteAsset: 'USDT', marginAsset: 'USDT', contractType: 'TRADIFI_PERPETUAL', underlyingType: 'EQUITY', status: 'TRADING' },
      ],
    }),
    connect: url => { const s = new GuardFakeSocket(url); sockets.push(s); return s; },
    now: () => clock,
    monoNow: () => mono,
    stopSignal: new AbortController().signal,
    onTick: (_p, _s, top) => {
      if (throwOnTick) throw new Error('downstream crash');
      okTicks.push(top.bid);
    },
  });

  try {
    feed.setEntropyMarkets([mkMarket('NVDA', 1)]);
    feed.start();
    await settle();
    const s1 = sockets[0]!;
    throwSend = true;
    assert.doesNotThrow(() => s1.open(), 'onopen send 抛错不逃逸');
    assert.equal(feed.status().connected, false);
    assert.match(feed.status().lastError ?? '', /ws broken/);

    // 恢复发送后连上第二条连接，测试 onTick 抛错不影响后续推进，以及 45s keepalive send 抛错安全断开
    throwSend = false;
    mono += 2_000;
    clock += 2_000;
    feed.tick();
    const s2 = sockets[1]!;
    s2.open();
    const tFirst = clock;
    assert.doesNotThrow(() => s2.push({ e: 'bookTicker', s: 'NVDAUSDT', b: '180.00', a: '180.10' }));
    assert.match(feed.status().lastError ?? '', /downstream crash/);
    throwOnTick = false;
    clock += 100;
    s2.push({ e: 'bookTicker', s: 'NVDAUSDT', b: '180.05', a: '180.15' });
    assert.deepEqual(okTicks, [180.05]);

    // 同连接下 UNSUBSCRIBE 停订再在 5 秒（STREAM_GAP_MS）内重新 SUBSCRIBE：停订空档期 topAt 必须返回 null，不能合并旧分段
    feed.setEntropyMarkets([mkMarket('NVDA', 1), mkMarket('AAPL', 2)]);
    clock += 500;
    feed.setEntropyMarkets([mkMarket('AAPL', 2)]);
    clock += 500;
    const tGap = clock;
    clock += 500;
    feed.setEntropyMarkets([mkMarket('NVDA', 1), mkMarket('AAPL', 2)]);
    s2.push({ e: 'bookTicker', s: 'NVDAUSDT', b: '180.20', a: '180.30' });
    assert.equal(feed.topAt('NVDAUSDT', tGap), null, '显式 UNSUBSCRIBE 空档不误合并前段');
    assert.equal(feed.topAt('NVDAUSDT', tFirst)?.bid, 180.0);

    // 45s 保活 LIST_SUBSCRIPTIONS send 抛错不逃逸
    throwSend = true;
    mono += 45_000;
    assert.doesNotThrow(() => feed.tick());
    assert.equal(feed.status().connected, false);
  } finally {
    feed.close();
  }
});

test('多连接竞速与按实盘标的订阅：3 路按 u 去重、慢路保活不误断、DNS 分片与 setActivePairs 启停', async () => {
  let clock = Date.parse('2026-12-04T12:00:00Z');
  let mono = 1_000;
  const created: { slotIndex: number; ip?: string; sock: FakeSocket & { lowLatency?: boolean } }[] = [];
  const ticks: { pairKey: string; bid: number }[] = [];

  class TaggedSocket extends FakeSocket {
    readonly lowLatency = true;
  }

  const feed = createBinanceScalpFeed({
    fetchImpl: async () => Response.json({
      symbols: [
        { symbol: 'NVDAUSDT', baseAsset: 'NVDA', quoteAsset: 'USDT', marginAsset: 'USDT', contractType: 'TRADIFI_PERPETUAL', underlyingType: 'EQUITY', status: 'TRADING' },
        { symbol: 'AAPLUSDT', baseAsset: 'AAPL', quoteAsset: 'USDT', marginAsset: 'USDT', contractType: 'TRADIFI_PERPETUAL', underlyingType: 'EQUITY', status: 'TRADING' },
      ],
    }),
    connect: (url, meta) => {
      const sock = new TaggedSocket(url);
      created.push({ slotIndex: meta?.slotIndex ?? -1, ip: meta?.ip, sock });
      return sock;
    },
    connections: 3,
    resolveIps: async () => ['10.0.0.1', '10.0.0.2'],
    now: () => clock,
    monoNow: () => mono,
    stopSignal: new AbortController().signal,
    onTick: (pairKey, _sym, top) => { ticks.push({ pairKey, bid: top.bid }); },
  });

  try {
    // 1. 设为空实盘列表：0 连接待机，但目录照常加载
    feed.setActivePairs([]);
    feed.setEntropyMarkets([mkMarket('NVDA', 1), mkMarket('AAPL', 2)]);
    feed.start();
    await settle();
    assert.equal(created.length, 0, '无实盘标的不建 WS');
    assert.equal(feed.status().targetCount, 2);
    assert.equal(feed.status().subscribedCount, 0);
    assert.equal(feed.status().targetConnections, 0);
    assert.equal(feed.isWanted('NVDAUSDT'), false);

    // 2. 启用 NVDA：开启 3 路连接并按 DNS IP 轮流分配，只订阅 NVDAUSDT
    feed.setActivePairs(['binance:NVDAUSDT|entropy:NVDA']);
    assert.equal(created.length, 3);
    assert.deepEqual(created.map(c => [c.slotIndex, c.ip]), [[0, '10.0.0.1'], [1, '10.0.0.2'], [2, '10.0.0.1']]);
    for (const c of created) c.sock.open();
    assert.deepEqual(created[0]!.sock.sent, [{ method: 'SUBSCRIBE', params: ['nvdausdt@bookTicker'], id: 1 }]);
    assert.equal(feed.status().connections, 3);
    assert.equal(feed.status().targetConnections, 3);
    assert.equal(feed.status().transport, 'direct');
    assert.equal(feed.isWanted('NVDAUSDT'), true);
    assert.equal(feed.isWanted('AAPLUSDT'), false);

    // 3. 竞速去重：slot 1 先收到 u=10，slot 0/2 稍后收到 u=10 与乱序 u=9 被丢弃，onTick 只触发一次
    created[1]!.sock.push({ e: 'bookTicker', u: 10, s: 'NVDAUSDT', b: '180.10', a: '180.12', T: clock - 8, E: clock - 4 });
    created[0]!.sock.push({ e: 'bookTicker', u: 10, s: 'NVDAUSDT', b: '180.10', a: '180.12', T: clock - 8, E: clock - 4 });
    created[2]!.sock.push({ e: 'bookTicker', u: 9, s: 'NVDAUSDT', b: '180.00', a: '180.02', T: clock - 10, E: clock - 5 });
    assert.equal(ticks.length, 1);
    assert.equal(ticks[0]!.bid, 180.1);
    assert.equal(feed.status().dedupDropped, 2);

    // 4. 较慢槽位只收到被去重的包仍须刷新静默计时，不误触发 90s 静默重连
    clock += 70_000;
    mono += 70_000;
    created[0]!.sock.push({ e: 'bookTicker', u: 11, s: 'NVDAUSDT', b: '180.20', a: '180.22', T: clock - 6, E: clock - 2 });
    created[1]!.sock.push({ e: 'bookTicker', u: 11, s: 'NVDAUSDT', b: '180.20', a: '180.22', T: clock - 6, E: clock - 2 });
    created[2]!.sock.push({ e: 'bookTicker', u: 11, s: 'NVDAUSDT', b: '180.20', a: '180.22', T: clock - 6, E: clock - 2 });
    clock += 25_000;
    mono += 25_000;
    const beforeTick = created.length;
    feed.tick();
    assert.equal(created.length, beforeTick, '三路都在 70s 收到过包，95s 时不误判静默重连');
    assert.equal(feed.status().connections, 3);

    // 5. 单路断开不影响其余两路与 topAt 连续性；三路全断才关分段
    const tMid = clock;
    created[0]!.sock.onclose?.({});
    assert.equal(feed.status().connected, true);
    assert.equal(feed.status().connections, 2);
    assert.equal(feed.top('NVDAUSDT', clock)?.bid, 180.2);
    created[1]!.sock.onclose?.({});
    created[2]!.sock.onclose?.({});
    assert.equal(feed.status().connected, false);
    assert.equal(feed.topAt('NVDAUSDT', tMid + SCALP_LEAD_TOP_MAX_AGE_MS + 1), null);

    // 6. 重连后持仓保留 + 关闭后退订清零（且短时重新开启不误合并空档）
    clock += 2_000;
    mono += 2_000;
    feed.tick();
    assert.equal(created.length, 6);
    for (let i = 3; i < 6; i++) created[i]!.sock.open();
    created[3]!.sock.push({ e: 'bookTicker', u: 12, s: 'NVDAUSDT', b: '180.30', a: '180.32', T: clock - 5, E: clock - 1 });
    assert.equal(feed.top('NVDAUSDT', clock)?.bid, 180.3);

    // 持仓兜底 symbol（即使不在 activePairs 中也保持订阅）
    feed.setActivePairs([], ['AAPLUSDT']);
    assert.equal(feed.isWanted('AAPLUSDT'), true);
    assert.equal(feed.isWanted('NVDAUSDT'), false);
    assert.equal(feed.status().connections, 3);

    // 切回单标的 NVDAUSDT（复用已连槽位 3..5）后再直接清空全部实盘标的，验证 !wanted.length 分支关闭全部连接且不桥接短空档
    feed.setActivePairs(['binance:NVDAUSDT|entropy:NVDA']);
    assert.equal(created.length, 6);
    created[3]!.sock.push({ result: null, id: latestRequestId(created[3]!.sock, 'SUBSCRIBE') });
    created[3]!.sock.push({ e: 'bookTicker', u: 13, s: 'NVDAUSDT', b: '180.35', a: '180.37', T: clock - 5, E: clock - 1 });
    assert.equal(feed.top('NVDAUSDT', clock)?.bid, 180.35);

    feed.setActivePairs([]);
    assert.equal(feed.status().connected, false);
    assert.equal(feed.status().targetConnections, 0);
    clock += 500;
    mono += 500;
    const tPauseGap = clock;
    clock += 500;
    mono += 500;
    feed.setActivePairs(['binance:NVDAUSDT|entropy:NVDA']);
    assert.equal(created.length, 9);
    for (let i = 6; i < 9; i++) created[i]!.sock.open();
    created[6]!.sock.push({ e: 'bookTicker', u: 1, s: 'NVDAUSDT', b: '180.40', a: '180.42', T: clock - 5, E: clock - 1 });
    assert.equal(feed.topAt('NVDAUSDT', tPauseGap), null, '停订空档期不误合并旧分段');
    assert.equal(feed.top('NVDAUSDT', clock)?.bid, 180.4);
  } finally {
    feed.close();
  }
});

test('订阅按请求 ID 确认；有效清单维持休市连接，盘口仍按行情时刻过期', async t => {
  const { feed, sockets, advance, now } = await subscriptionFixture(t, ['NVDA', 'AAPL'], 2);
  const [{ socket: first }, { socket: second }] = sockets;
  assert.equal(feed.status().subscribedCount, 0);
  second.push({ result: null, id: latestRequestId(first, 'SUBSCRIBE') });
  assert.equal(feed.status().subscribedCount, 0, '其他槽位的 ACK 无效');
  first.push({ result: null, id: latestRequestId(first, 'SUBSCRIBE') });
  assert.equal(feed.status().subscribedCount, 2);
  assert.equal(feed.top('NVDAUSDT'), null, '确认订阅后仍须等待真实报价');

  first.push({ e: 'bookTicker', s: 'NVDAUSDT', b: '180.10', a: '180.12' });
  assert.equal(feed.top('NVDAUSDT')?.bid, 180.1);
  const confirmed = ['nvdausdt@bookTicker', 'aaplusdt@bookTicker'];
  advance(45_000);
  for (const socket of [first, second]) {
    socket.push({ result: confirmed, id: latestRequestId(socket, 'LIST_SUBSCRIPTIONS') });
  }
  first.onclose?.({});
  assert.equal(feed.status().subscribedCount, 2, '一直无 ACK 的槽位可由清单独立确认');
  advance(1_000);
  const replacement = sockets[2]!.socket;
  replacement.open();
  for (let i = 0; i < 3; i++) {
    advance(45_000);
    for (const socket of [second, replacement]) {
      socket.push({ result: confirmed, id: latestRequestId(socket, 'LIST_SUBSCRIPTIONS') });
    }
    assert.equal(feed.status().subscribedCount, 2, '完整清单也能确认未收到 ACK 的订阅');
    assert.equal(feed.status().connections, 2);
    assert.equal(feed.top('NVDAUSDT'), null);
    assert.equal(feed.topAt('NVDAUSDT', now()), null, '清单响应不延长盘口有效期');
  }
  assert.equal(feed.status().reconnects, 1);
});

test('单槽漏订时独立退避，保留其他槽位的报价和更新号', async t => {
  const { feed, sockets, advance } = await subscriptionFixture(t);
  const [{ socket: failed }, { socket: live }, { socket: standby }] = sockets;
  for (const { socket } of sockets) socket.push({ result: null, id: latestRequestId(socket, 'SUBSCRIBE') });
  advance(45_000);

  const top = { e: 'bookTicker', s: 'NVDAUSDT', u: 10, b: '180.10', a: '180.12' };
  live.push(top);
  const healthyId = latestRequestId(live, 'LIST_SUBSCRIPTIONS');
  const failedId = latestRequestId(failed, 'LIST_SUBSCRIPTIONS');
  failed.push({ result: [], id: healthyId });
  failed.push({ result: null, id: failedId });
  assert.equal(feed.status().connections, 3, '跨槽或形状错误的应答不能触发恢复');
  live.push({ result: ['nvdausdt@bookTicker'], id: healthyId });
  standby.push({ result: ['nvdausdt@bookTicker'], id: latestRequestId(standby, 'LIST_SUBSCRIPTIONS') });
  failed.push({ result: [], id: failedId });
  assert.equal(feed.status().connections, 2);
  assert.equal(feed.status().reconnects, 1);
  assert.equal(feed.status().subscribedCount, 1);
  assert.equal(feed.top('NVDAUSDT')?.bid, 180.1);

  advance(999);
  assert.equal(sockets.length, 3);
  advance(1);
  assert.equal(sockets.length, 4);
  const { index, socket: replacement } = sockets[3]!;
  assert.equal(index, 0);
  replacement.open();
  assert.deepEqual(replacement.sent[0]?.params, ['nvdausdt@bookTicker']);
  replacement.push({ ...top, b: '180.00', a: '180.02' });
  assert.equal(feed.top('NVDAUSDT')?.bid, 180.1);
  assert.equal(feed.status().dedupDropped, 1);
});

test('全槽返回空清单触发恢复，最后一个已确认槽位丢失时撤销报价', async t => {
  const { feed, sockets, advance, now } = await subscriptionFixture(t);
  advance(45_000);
  const [{ socket: first }, { socket: second }, { socket: third }] = sockets;
  first.push({ e: 'bookTicker', s: 'NVDAUSDT', u: 99, b: '180.10', a: '180.12' });
  assert.equal(feed.status().subscribedCount, 1, '先到的盘口可以确认订阅');
  assert.equal(feed.top('NVDAUSDT')?.bid, 180.1);
  const oldMessage = first.onmessage!;
  const failedId = latestRequestId(first, 'LIST_SUBSCRIPTIONS');
  first.push({ result: [], id: failedId });
  assert.equal(feed.status().connections, 2);
  assert.equal(feed.status().subscribedCount, 0);
  assert.equal(feed.top('NVDAUSDT'), null);
  const lostAt = now();
  assert.equal(feed.topAt('NVDAUSDT', lostAt), null, '尚未确认的槽位不能延长旧盘口分段');

  advance(0);
  for (const socket of [second, third]) socket.push({ result: [], id: latestRequestId(socket, 'LIST_SUBSCRIPTIONS') });
  oldMessage({ data: JSON.stringify({ result: [], id: failedId }) });
  assert.equal(feed.status().reconnects, 3, '关闭槽位的迟到应答不会重复重连');
  assert.equal(feed.status().connections, 0);
  advance(1_000);
  assert.equal(sockets.length, 6);
  const replacement = sockets[3]!.socket;
  replacement.open();
  replacement.push({ result: null, id: latestRequestId(replacement, 'SUBSCRIBE') });
  assert.equal(feed.top('NVDAUSDT'), null, '新订阅确认不会恢复旧价');
  replacement.push({ e: 'bookTicker', s: 'NVDAUSDT', u: 1, b: '180.20', a: '180.22' });
  assert.equal(feed.top('NVDAUSDT')?.bid, 180.2);
  assert.equal(feed.topAt('NVDAUSDT', lostAt + 1), null, '核对失败后的空档不会被重连合并');
});

test('订阅清单单独计时，活跃标的无法掩盖同槽漏订', async t => {
  const { feed, sockets, advance } = await subscriptionFixture(t, ['NVDA', 'AAPL'], 1);
  const { socket } = sockets[0]!;
  socket.push({ result: null, id: latestRequestId(socket, 'SUBSCRIBE') });
  assert.equal(feed.status().subscribedCount, 2);
  advance(45_000);
  const listId = latestRequestId(socket, 'LIST_SUBSCRIPTIONS');
  advance(44_999);
  socket.push({ result: ['aaplusdt@bookTicker', null], id: listId });
  socket.push({ e: 'bookTicker', s: 'AAPLUSDT', u: 12, b: '160.10', a: '160.12' });
  assert.equal(feed.top('AAPLUSDT')?.bid, 160.1);
  assert.equal(latestRequestId(socket, 'LIST_SUBSCRIPTIONS'), listId);

  advance(1);
  assert.equal(feed.status().connections, 0);
  assert.equal(feed.status().subscribedCount, 0);
  assert.match(feed.status().lastError ?? '', /清单核对超时/);
  advance(1_000);
  assert.equal(sockets.length, 2);
});

test('幸存槽位用断档后采样的交易所时间拒绝旧包，恢复分段记录首笔同价行情', async t => {
  const { feed, sockets, advance, now } = await subscriptionFixture(t, ['NVDA', 'AAPL'], 2);
  const [{ socket: first }, { socket: standby }] = sockets;
  const ticker = { e: 'bookTicker', s: 'NVDAUSDT', b: '180.10', a: '180.12' };
  advance(45_000);
  const oldList = latestRequestId(standby, 'LIST_SUBSCRIPTIONS');
  first.push({ ...ticker, u: 100 });
  advance(100);
  const lostAt = now();
  first.push({ result: [], id: latestRequestId(first, 'LIST_SUBSCRIPTIONS') });
  assert.equal(feed.top('NVDAUSDT'), null);
  advance(100);
  standby.push({ ...ticker, u: 99, T: lostAt - 50 });
  standby.push({ ...ticker, u: 101, T: lostAt - 50 });
  standby.push(ticker);
  standby.push({ result: ['nvdausdt@bookTicker', 'aaplusdt@bookTicker'], id: oldList });
  assert.equal(feed.status().subscribedCount, 2, '有效清单可继续核对其他标的');
  assert.equal(feed.top('NVDAUSDT'), null);

  await new Promise<void>(resolve => setImmediate(resolve));
  advance(0);
  await new Promise<void>(resolve => setImmediate(resolve));
  feed.setActivePairs([], ['AAPLUSDT']);
  feed.setActivePairs([], ['AAPLUSDT', 'NVDAUSDT']);
  standby.push({ result: null, id: latestRequestId(standby, 'SUBSCRIBE') });
  standby.push({ ...ticker, u: 102, T: lostAt - 50 });
  assert.equal(feed.top('NVDAUSDT'), null, '清单和同连接退订再订不能证明先前的高更新号属于新行情');

  advance(1);
  standby.push({ ...ticker, u: 103, E: now() });
  assert.equal(feed.top('NVDAUSDT'), null, '网关推送时间不能证明撮合发生在断档之后');
  standby.push({ ...ticker, u: 104, T: now() });
  assert.equal(feed.top('NVDAUSDT')?.bid, 180.1);
  assert.equal(feed.topAt('NVDAUSDT', lostAt + 1), null);
  assert.deepEqual(feed.topAt('NVDAUSDT', now()), { bid: 180.1, ask: 180.12, at: now() });
});

test('时间接口持续不可用时先确认替代连接，较慢的新连接也能恢复行情', async t => {
  const { feed, sockets, advance, now } = await subscriptionFixture(t, ['NVDA'], 3, false);
  const [first, standby, other] = sockets.map(({ socket }) => socket);
  const ticker = { e: 'bookTicker', s: 'NVDAUSDT', b: '180.10', a: '180.12' };
  advance(45_000);
  first.push({ ...ticker, u: 100 });
  first.push({ result: [], id: latestRequestId(first, 'LIST_SUBSCRIPTIONS') });
  for (const socket of [standby, other]) {
    socket.push({ result: ['nvdausdt@bookTicker'], id: latestRequestId(socket, 'LIST_SUBSCRIPTIONS') });
    socket.push({ ...ticker, u: 101, T: now() });
  }
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.match(feed.status().lag.clockError ?? '', /时间探测失败/);
  advance(4_999);
  assert.equal(standby.readyState, 1);
  assert.equal(feed.top('NVDAUSDT'), null);
  assert.equal(sockets[3]?.index, 0, '第一路重连仍未建立');
  advance(1);
  const replacement = sockets[4]!;
  assert.equal(replacement.index, 1);
  replacement.socket.open();
  advance(22_000);
  assert.equal(standby.readyState, 1, '替代路尚未确认时继续保留原始连接');
  assert.equal(other.readyState, 1, '候选建立期间不轮换另一路');
  standby.push({ ...ticker, u: 102, T: now() });
  assert.equal(feed.top('NVDAUSDT'), null);
  standby.onclose?.({});
  other.onclose?.({});
  replacement.socket.push({ ...ticker, u: 103, T: now() });
  assert.equal(feed.top('NVDAUSDT')?.bid, 180.1, '同一断档中旧线路相继掉线，不会把新连接标成旧连接');
});

test('替代路失败后换路尝试并优先接管离线槽，独家供价的旧路不受漏订影响', async t => {
  const { feed, sockets, advance, now } = await subscriptionFixture(t, ['NVDA', 'AAPL'], 2, false);
  const [first, active] = sockets.map(({ socket }) => socket);
  const nvda = { e: 'bookTicker', s: 'NVDAUSDT', b: '180.10', a: '180.12' };
  const aapl = { e: 'bookTicker', s: 'AAPLUSDT', b: '161.00', a: '161.10' };
  advance(45_000);
  const activeList = latestRequestId(active, 'LIST_SUBSCRIPTIONS');
  first.push({ ...nvda, u: 40 });
  active.push({ ...aapl, u: 60 });
  first.push({ result: [], id: latestRequestId(first, 'LIST_SUBSCRIPTIONS') });
  active.push({ result: ['aaplusdt@bookTicker', 'nvdausdt@bookTicker'], id: activeList });
  active.push({ ...nvda, u: 41, T: now() });
  advance(5_000);
  const failed = sockets.slice(2).find(entry => entry.index === 1);
  assert.ok(failed);
  assert.equal(failed.ip, '192.0.2.2');
  failed.socket.onclose?.({});
  assert.equal(active.readyState, 1);
  assert.equal(feed.top('AAPLUSDT')?.bid, 161);
  advance(21_000);
  const replacement = sockets.at(-1)!;
  assert.equal(replacement.index, 0, '同一路新建失败后尝试另一个接入槽位');
  assert.equal(replacement.ip, '192.0.2.1');
  replacement.socket.open();
  active.push({ ...aapl, u: 61 });
  replacement.socket.push({ ...nvda, u: 42, T: now() });
  assert.equal(feed.top('NVDAUSDT')?.bid, 180.1);
  assert.equal(active.readyState, 1, '离线槽接管不撤销原 AAPL 订阅');
  assert.equal(feed.top('AAPLUSDT')?.bid, 161);
  advance(19_000);
  active.push({ result: ['aaplusdt@bookTicker', 'nvdausdt@bookTicker'], id: latestRequestId(active, 'LIST_SUBSCRIPTIONS') });
  advance(26_000);
  active.push({ ...aapl, u: 62 });
  replacement.socket.push({ result: ['nvdausdt@bookTicker'], id: latestRequestId(replacement.socket, 'LIST_SUBSCRIPTIONS') });
  assert.equal(replacement.socket.readyState, 3);
  assert.equal(active.readyState, 1);
  assert.equal(feed.top('AAPLUSDT')?.bid, 161, '新路的 AAPL 漏订不影响旧路的实时报价');
});

test('槽位全部在线时接管须追平其他盘口，并保留原时刻收到的首笔报价', async t => {
  const { feed, sockets, lagSamples, ticks, advance, now } = await subscriptionFixture(t, ['NVDA', 'AAPL', 'AMZN'], 2, false);
  const [first, active] = sockets.map(({ socket }) => socket);
  const nvda = { e: 'bookTicker', s: 'NVDAUSDT', b: '180.10', a: '180.12' };
  const aapl = { e: 'bookTicker', s: 'AAPLUSDT', b: '161.00', a: '161.10' };
  const amzn = { e: 'bookTicker', s: 'AMZNUSDT', b: '193.00', a: '193.10' };
  advance(45_000);
  first.push({ ...nvda, u: 40 });
  active.push({ ...aapl, u: 60 });
  active.push({ ...amzn, u: 70 });
  first.push({ result: [], id: latestRequestId(first, 'LIST_SUBSCRIPTIONS') });
  active.push({ result: ['aaplusdt@bookTicker', 'amznusdt@bookTicker', 'nvdausdt@bookTicker'], id: latestRequestId(active, 'LIST_SUBSCRIPTIONS') });
  active.push({ ...nvda, u: 41, T: now() });
  advance(5_000);
  const replacement = sockets.slice(2).find(entry => entry.index === 1)?.socket;
  const rebuilding = sockets.slice(2).find(entry => entry.index === 0)?.socket;
  assert.ok(replacement && rebuilding);
  rebuilding.open();
  replacement.open();
  replacement.push({ result: null, id: latestRequestId(replacement, 'SUBSCRIBE') });
  const quoteAt = now();
  replacement.push({ ...nvda, u: 42, T: quoteAt - 12, E: quoteAt - 7 });
  assert.equal(feed.top('NVDAUSDT'), null);
  assert.equal(lagSamples.length, 0, '尚未接管的报价不提前计入遥测');
  assert.equal(active.readyState, 1, '订阅应答不能取代正在工作的 AAPL 行情');
  advance(70, false);
  replacement.push({ ...aapl, u: 61 });
  active.push({ ...aapl, u: 62, b: '161.05' });
  replacement.push({ ...amzn, u: 71 });
  assert.equal(active.readyState, 1, '候选 AAPL 盘口已被原连接的更新超越');
  active.push({ ...amzn, u: 72 });
  replacement.push({ ...aapl, u: 64, b: '161.07' });
  advance(1, false);
  active.push({ ...aapl, u: 63, b: '161.06' });
  replacement.push({ ...amzn, u: 72 });
  assert.equal(active.readyState, 1, '接管证据也必须保持已记录行情的接收顺序');
  const previousNvdaTicks = ticks.filter(sym => sym === 'NVDAUSDT').length;
  replacement.push({ ...aapl, u: 64, b: '161.07' });
  assert.equal(active.readyState, 3);
  assert.equal(feed.top('AAPLUSDT')?.bid, 161.07);
  const quote = { bid: 180.1, ask: 180.12, at: quoteAt };
  assert.deepEqual(feed.top('NVDAUSDT'), quote, '无需再收到一笔 NVDA 才能恢复');
  assert.deepEqual(feed.topAt('NVDAUSDT', quoteAt), quote);
  assert.equal(ticks.filter(sym => sym === 'NVDAUSDT').length, previousNvdaTicks);
  assert.deepEqual(lagSamples, [{ at: quoteAt, rawMs: 12, queueMs: 5, wireRawMs: 7, clockOffsetMs: null }]);
});

test('旧路自行恢复最新行情时取消正在等待的替代连接', async t => {
  const { feed, sockets, advance, now } = await subscriptionFixture(t, ['NVDA'], 2);
  const [first, active] = sockets.map(({ socket }) => socket);
  const nvda = { e: 'bookTicker', s: 'NVDAUSDT', b: '180.10', a: '180.12' };
  advance(45_000);
  first.push({ ...nvda, u: 40 });
  first.push({ result: [], id: latestRequestId(first, 'LIST_SUBSCRIPTIONS') });
  active.push({ result: ['nvdausdt@bookTicker'], id: latestRequestId(active, 'LIST_SUBSCRIPTIONS') });
  active.push({ ...nvda, u: 41, T: now() - 10 });
  await new Promise<void>(resolve => setImmediate(resolve));
  advance(0);
  await new Promise<void>(resolve => setImmediate(resolve));
  advance(5_000);
  const replacement = sockets.slice(2).find(entry => entry.index === 1)?.socket;
  assert.ok(replacement);
  replacement.open();
  active.push({ ...nvda, u: 42, T: now() });
  assert.equal(feed.top('NVDAUSDT')?.bid, 180.1);
  replacement.push({ result: null, id: latestRequestId(replacement, 'SUBSCRIBE') });
  assert.equal(replacement.readyState, 3);
  assert.equal(active.readyState, 1);
});

test('频繁改订与无关标的活跃时，清单核对的原截止时间仍然生效', async t => {
  const { feed, sockets, advance } = await subscriptionFixture(t, ['NVDA', 'AAPL', 'AMZN'], 1);
  const { socket } = sockets[0]!;
  socket.push({ result: null, id: latestRequestId(socket, 'SUBSCRIBE') });
  advance(45_000);
  const keep = ['NVDAUSDT', 'AAPLUSDT'];
  for (const extra of [[], ['AMZNUSDT'], [], ['AMZNUSDT']]) {
    advance(10_000);
    feed.setActivePairs([], [...keep, ...extra]);
    socket.push({ result: null, id: socket.sent.at(-1)!.id });
    socket.push({ e: 'bookTicker', s: 'AAPLUSDT', b: '160.10', a: '160.12' });
  }
  assert.equal(feed.status().connections, 1);
  advance(5_000);
  assert.equal(feed.status().connections, 0);
  assert.match(feed.status().lastError ?? '', /清单核对超时/);
});

test('订阅已确认时，迟到的完整清单仍触发清单超时', async t => {
  const { feed, sockets, advance } = await subscriptionFixture(t, ['NVDA'], 1);
  const { socket } = sockets[0]!;
  socket.push({ result: null, id: latestRequestId(socket, 'SUBSCRIBE') });
  advance(45_000);
  const id = latestRequestId(socket, 'LIST_SUBSCRIPTIONS');
  advance(45_000, false);
  socket.push({ result: ['nvdausdt@bookTicker'], id });
  assert.equal(feed.status().subscribedCount, 0);
  assert.match(feed.status().lastError ?? '', /清单核对超时/);
});

for (const action of ['tick', 'ticker', 'ack', 'close'] as const) {
  test(`清单与订阅确认一同超时后的 ${action} 仍保留历史断档`, async t => {
    const { feed, sockets, advance, now } = await subscriptionFixture(t, ['NVDA', 'AAPL'], 1);
    const { socket } = sockets[0]!;
    const id = latestRequestId(socket, 'SUBSCRIBE');
    advance(45_000);
    advance(44_900);
    const ticker = { e: 'bookTicker', s: 'NVDAUSDT', b: '180.10', a: '180.12' };
    socket.push({ ...ticker, u: 100 });
    advance(100, false);
    const lostAt = now();
    if (action === 'tick') feed.tick();
    else if (action === 'ticker') socket.push({ ...ticker, u: 101 });
    else if (action === 'ack') socket.push({ result: null, id });
    else socket.onclose?.({});
    assert.equal(feed.status().connections, 0);
    assert.equal(feed.top('NVDAUSDT'), null);
    advance(1_000);
    const replacement = sockets[1]!.socket;
    replacement.open();
    replacement.push({ ...ticker, u: 102 });
    assert.equal(feed.top('NVDAUSDT')?.at, now());
    assert.equal(feed.topAt('NVDAUSDT', lostAt + 500), null, '重连不会补出失核期间的行情');
  });
}

test('改订期间忽略已经过期的清单和被替换的订阅 ACK', async t => {
  const { feed, sockets, advance } = await subscriptionFixture(t, ['NVDA', 'AAPL'], 1);
  const { socket } = sockets[0]!;
  const originalSubscribeId = latestRequestId(socket, 'SUBSCRIBE');
  advance(45_000);
  const originalListId = latestRequestId(socket, 'LIST_SUBSCRIPTIONS');

  feed.setActivePairs([], ['AAPLUSDT']);
  assert.deepEqual(socket.sent.at(-1)?.params, ['nvdausdt@bookTicker']);
  assert.equal(socket.sent.at(-1)?.method, 'UNSUBSCRIBE');
  socket.push({ result: ['nvdausdt@bookTicker'], id: originalListId });
  socket.push({ result: null, id: originalSubscribeId });
  socket.push({ e: 'bookTicker', s: 'NVDAUSDT', b: '180.10', a: '180.12' });
  assert.equal(feed.isWanted('NVDAUSDT'), false);
  assert.equal(feed.top('NVDAUSDT'), null);
  assert.equal(feed.status().subscribedCount, 1, '旧批次的 ACK 只确认仍保留的持仓标的');

  feed.setActivePairs(['binance:NVDAUSDT|entropy:NVDA'], ['AAPLUSDT']);
  const replacementId = latestRequestId(socket, 'SUBSCRIBE');
  assert.notEqual(replacementId, originalSubscribeId);
  socket.push({ result: ['nvdausdt@bookTicker', 'aaplusdt@bookTicker'], id: originalListId });
  socket.push({ result: null, id: originalSubscribeId });
  const ticker = { e: 'bookTicker', s: 'NVDAUSDT', b: '180.10', a: '180.12' };
  socket.push({ ...ticker, u: 42 });
  assert.equal(feed.status().subscribedCount, 1);
  assert.equal(feed.top('NVDAUSDT'), null, '重新订阅前在途的盘口不能确认新请求');
  socket.push({ result: null, id: replacementId });
  assert.equal(feed.status().subscribedCount, 2);
  socket.push({ ...ticker, u: 43 });
  assert.equal(feed.top('NVDAUSDT')?.bid, 180.1);
  assert.equal(feed.status().reconnects, 0);
});

test('缺少有效确认会超时，连续订阅拒绝逐次延长同槽位退避', async t => {
  const { feed, sockets, advance } = await subscriptionFixture(t, ['NVDA', 'AAPL'], 1);
  const { socket } = sockets[0]!;
  advance(45_000);
  const listId = latestRequestId(socket, 'LIST_SUBSCRIPTIONS');
  advance(44_999);
  socket.push({ e: 'bookTicker', s: 'AAPLUSDT', b: '160.10', a: '160.12' });
  assert.equal(feed.status().subscribedCount, 1);
  socket.push({ result: ['nvdausdt@bookTicker', null], id: listId });
  socket.push({ result: null, id: -1 });
  assert.equal(feed.status().connections, 1);
  advance(1);
  assert.equal(feed.status().connections, 0);
  assert.match(feed.status().lastError ?? '', /订阅确认超时/);

  advance(1_000);
  const firstRetry = sockets[1]!.socket;
  firstRetry.open();
  firstRetry.push({ code: 2, msg: 'synthetic rejection', id: latestRequestId(firstRetry, 'SUBSCRIBE') });
  assert.equal(feed.status().connections, 0);
  assert.match(feed.status().lastError ?? '', /synthetic rejection/);
  advance(1_999);
  assert.equal(sockets.length, 2, '仅打开 TCP 不会重置失败退避');
  advance(1);
  const secondRetry = sockets[2]!.socket;
  secondRetry.open();
  secondRetry.push({ result: null, id: latestRequestId(secondRetry, 'SUBSCRIBE') });
  secondRetry.onclose?.({});
  advance(1_000);
  assert.equal(sockets.length, 4, '订阅确认后恢复到初始退避');
});

test('bookTicker 仅挂单量变化不触发 onTick：改走 onHeartbeat 并照常更新 latestTops、history 与到达延时', async () => {
  let clock = 1_700_000_000_000;
  let mono = 10_000;
  const sockets: FakeSocket[] = [];
  const ticks: { bid: number; ask: number; at: number }[] = [];
  const heartbeats: { bid: number; ask: number; at: number }[] = [];
  const symbolTicks: { src?: number; bidQty?: number | null; askQty?: number | null; priceChanged: boolean }[] = [];

  const feed = createBinanceScalpFeed({
    fetchImpl: async () => Response.json({
      symbols: [{ symbol: 'NVDAUSDT', baseAsset: 'NVDA', quoteAsset: 'USDT', marginAsset: 'USDT', contractType: 'TRADIFI_PERPETUAL', underlyingType: 'EQUITY', status: 'TRADING' }],
    }),
    connect: url => { const s = new FakeSocket(url); sockets.push(s); return s; },
    connections: 1,
    now: () => clock,
    monoNow: () => mono,
    stopSignal: new AbortController().signal,
    onTick: (_pair, _sym, top) => { ticks.push({ bid: top.bid, ask: top.ask, at: top.at }); },
    onHeartbeat: (_pair, _sym, top) => { heartbeats.push({ bid: top.bid, ask: top.ask, at: top.at }); },
    onSymbolTick: (_sym, top, _at, priceChanged) => { symbolTicks.push({ src: top.src, bidQty: top.bidQty, askQty: top.askQty, priceChanged }); },
  });

  try {
    feed.setEntropyMarkets([mkMarket('NVDA', 1)]);
    feed.setActivePairs(['binance:NVDAUSDT|entropy:NVDA']);
    feed.start();
    await settle();
    sockets[0]!.open();

    // 首帧（无 prevTop）触发 onTick
    sockets[0]!.push({ e: 'bookTicker', u: 100, s: 'NVDAUSDT', b: '145.00', B: '10', a: '145.02', A: '12', T: clock - 8, E: clock - 4 });
    assert.equal(ticks.length, 1);
    assert.equal(heartbeats.length, 0);

    // 仅挂单量变化（bid/ask 完全不变）：不触发 onTick，触发 onHeartbeat，且刷新 latestTops/history 与 lag
    clock += 5_000;
    mono += 5_000;
    sockets[0]!.push({ e: 'bookTicker', u: 101, s: 'NVDAUSDT', b: '145.00', B: '25', a: '145.02', A: '8', T: clock - 6, E: clock - 2 });
    assert.equal(ticks.length, 1, '纯挂单量变化不触发信号回调 onTick');
    assert.equal(heartbeats.length, 1, '纯挂单量变化触发轻量心跳 onHeartbeat');
    assert.equal(feed.top('NVDAUSDT', clock)?.at, clock, 'latestTops.at 照常刷新');
    assert.equal(feed.top('NVDAUSDT', clock)?.src, undefined, 'feed.top 不附带 src 破坏既有契约');
    assert.equal(feed.topAt('NVDAUSDT', clock)?.at, clock, 'history 照常保鲜');
    assert.equal(feed.topAt('NVDAUSDT', clock)?.src, undefined, 'feed.topAt 不附带 src 破坏既有契约');
    assert.deepEqual(symbolTicks[1], { src: clock - 6, bidQty: 25, askQty: 8, priceChanged: false }, 'onSymbolTick 应收到 src 与挂单量变更');
    assert.equal(feed.status().lag.rawMs.n, 2, '到达延时照常采样');
    assert.equal(feed.streamAliveAt(clock), clock, '连接正常且已收包时 streamAliveAt 返回 lastMessageAt');
    assert.equal(feed.streamAliveAt(clock + 1_500), clock, '后续静默期内 streamAliveAt 停在 lastMessageAt 不越过当前时间');

    // 买一或卖一价格变化：再次触发 onTick
    clock += 200;
    mono += 200;
    sockets[0]!.push({ e: 'bookTicker', u: 102, s: 'NVDAUSDT', b: '145.01', B: '25', a: '145.02', A: '8', T: clock - 5, E: clock - 1 });
    assert.equal(ticks.length, 2);
    assert.equal(heartbeats.length, 1);
    assert.equal(ticks[1]!.bid, 145.01);

    // 全部断线重连后 prevTop 清空：即使重连首帧与断线前同价，也必须触发 onTick 而非被误判为无价变
    sockets[0]!.onclose?.({});
    assert.equal(feed.streamAliveAt(clock), null, '全部断线后 streamAliveAt 须立即返回 null');
    clock += 2_000;
    mono += 2_000;
    feed.tick();
    assert.equal(sockets.length, 2);
    sockets[1]!.open();
    sockets[1]!.push({ e: 'bookTicker', u: 103, s: 'NVDAUSDT', b: '145.01', B: '30', a: '145.02', A: '9', T: clock - 4, E: clock - 1 });
    assert.equal(ticks.length, 3, '断线重连后同价首帧必须触发 onTick');
    assert.equal(heartbeats.length, 1);

    // 停订并重新订阅同一标的时 prevTop 同样清空：首帧即使同价也触发 onTick
    feed.setActivePairs([]);
    clock += 1_000;
    mono += 1_000;
    feed.setActivePairs(['binance:NVDAUSDT|entropy:NVDA']);
    assert.equal(sockets.length, 3);
    sockets[2]!.open();
    sockets[2]!.push({ e: 'bookTicker', u: 1, s: 'NVDAUSDT', b: '145.01', B: '35', a: '145.02', A: '10', T: clock - 4, E: clock - 1 });
    assert.equal(ticks.length, 4, '退订重订后同价首帧必须触发 onTick');
    assert.equal(heartbeats.length, 1);
  } finally {
    feed.close();
  }
});

test('R3 P2-22：空价/倒挂撤除旧缓存（尊重 updateId 单调性）；probeClock 首次失败后重试而非静默压制 60s', async () => {
  let clock = 1_796_400_000_000;
  let mono = 100_000;
  let timeProbes = 0;
  let failTimeProbe = true;
  const sockets: FakeSocket[] = [];
  const feed = createBinanceScalpFeed({
    fetchImpl: (async (url: string) => {
      if (url.includes('/fapi/v1/time')) {
        timeProbes++;
        if (failTimeProbe) return new Response('err', { status: 503 });
        return Response.json({ serverTime: clock });
      }
      return Response.json({
        serverTime: clock,
        symbols: [{
          symbol: 'NVDAUSDT', baseAsset: 'NVDA', quoteAsset: 'USDT', marginAsset: 'USDT',
          contractType: 'TRADIFI_PERPETUAL', underlyingType: 'EQUITY', status: 'TRADING',
        }],
      });
    }) as unknown as typeof fetch,
    connect: url => { const s = new FakeSocket(url); sockets.push(s); return s; },
    log: () => {},
    connections: 2,
    now: () => clock,
    monoNow: () => mono,
    stopSignal: new AbortController().signal,
  });

  try {
    feed.setEntropyMarkets([mkMarket('NVDA', 1)]);
    feed.setActivePairs(['binance:NVDAUSDT|entropy:NVDA']);
    feed.start();
    await settle();
    for (const s of sockets) s.open();
    // 仅确认槽位 0 订阅（槽位 1 留在待确认状态），确保后续槽位 0 断线时在幸存槽位 1 产生 quoteGap
    const subId0 = (sockets[0]!.sent.find(m => m.method === 'SUBSCRIBE') as { id: number }).id;
    sockets[0]!.push({ result: null, id: subId0 });

    // 1) 空价 ("0") 撤除最新一档，但旧 updateId 的空价/倒挂不得撤销更新的合法一档
    sockets[0]!.push({ e: 'bookTicker', u: 10, s: 'NVDAUSDT', b: '145.00', a: '145.02', T: clock - 5, E: clock - 2 });
    assert.equal(feed.top('NVDAUSDT', clock)?.bid, 145);
    sockets[1]!.push({ e: 'bookTicker', u: 9, s: 'NVDAUSDT', b: '0', a: '0', T: clock - 6, E: clock - 3 });
    assert.equal(feed.top('NVDAUSDT', clock)?.bid, 145, '滞后旧 u 的空价不得撤销更新的合法一档');
    sockets[0]!.push({ e: 'bookTicker', u: 11, s: 'NVDAUSDT', b: '0', a: '145.02', T: clock - 1, E: clock });
    assert.equal(feed.top('NVDAUSDT', clock), null, '新 u 的空价必须撤销 latestTops');
    sockets[0]!.push({ e: 'bookTicker', u: 12, s: 'NVDAUSDT', b: '145.10', a: '145.12', T: clock, E: clock });
    assert.equal(feed.top('NVDAUSDT', clock)?.bid, 145.1);

    // 2) 唯一已确认槽位 0 断线，在幸存未确认槽位 1 上制造 quoteGap -> 触发首次 probeClock（503 失败）-> 下一次 tick 必须再次探测而非停试 60s
    sockets[0]!.onclose?.({});
    feed.tick();
    await settle();
    const probesAfterFail = timeProbes;
    assert.ok(probesAfterFail >= 1, '唯一已确认槽位断线产生 quoteGap 后立即探测一次时间');
    failTimeProbe = false;
    clock += 1_500;
    mono += 1_500;
    feed.tick();
    await settle();
    assert.ok(timeProbes > probesAfterFail, `P2-22：首次 probeClock 失败后下一次 tick 须重试，不得被提前递增的 clockProbeId 压制 60s（${probesAfterFail} -> ${timeProbes}）`);
  } finally {
    feed.close();
  }
});
