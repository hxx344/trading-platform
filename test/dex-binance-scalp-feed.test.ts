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
