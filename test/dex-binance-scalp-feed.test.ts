// Binance 美股 U 本位永续剥头皮行情源测试（docs/dexspread.md 第 49 节）。
// 覆盖：TRADIFI_PERPETUAL + EQUITY 严格筛选、USDT 优先、去分隔符唯一匹配、目录重试、动态订退、保活/静默重连、分段历史与停止清理。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SCALP_LEAD_CATALOG_RETRY_MS,
  SCALP_LEAD_TOP_MAX_AGE_MS,
  createBinanceScalpFeed,
  isBinanceUsEquityPerp,
  matchBinanceUsEquityCatalog,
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

    // Valid tick + combined stream format + inverted tick dropped.
    const tTick = clock;
    s1.push({ e: 'bookTicker', s: 'NVDAUSDT', b: '182.10', a: '182.20' });
    s1.push({ stream: 'nvdausdt@bookTicker', data: { e: 'bookTicker', s: 'NVDAUSDT', b: '182.12', a: '182.22' } });
    s1.push({ e: 'bookTicker', s: 'NVDAUSDT', b: '183.00', a: '182.00' });
    assert.equal(ticks.length, 2);
    assert.deepEqual(feed.top('NVDAUSDT', clock), { bid: 182.12, ask: 182.22, at: tTick });
    assert.deepEqual(feed.topAt('NVDAUSDT', tTick), { bid: 182.12, ask: 182.22, at: tTick });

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
    s1.push({ result: ['coinusdt@bookTicker', 'nvdausdt@bookTicker'], id: 5 });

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
