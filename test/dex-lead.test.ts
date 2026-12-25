// DEX 价差子模块「Binance & 多参考源领先测速」测试：
// 覆盖 6 公开目录解析与美股识别、7 个领先参考源 + 3 个 DEX 目标低延迟 WS 流、多源常驻滑窗与稀疏网格断线哨兵、
// 独立数据库 lead.sqlite 事务/清理/损坏降级、真实只读 Worker 离线分析、与 DEX 服务路由/引擎生命周期集成。
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createLeadTesterWorkerProxy, type LeadWorkerLike } from '../src/varlighter/lead-runtime-worker.ts';
import { makeTempDir, removeTempDir, withTempDir } from './helpers/temp-dir.ts';
import { localDexForward, openVarLighter, varLighterViews } from '../src/dex/host.ts';
import {
  BinanceBookTickerStream,
  BinanceEquityQuoteStream,
  BybitOrderBookTopStream,
  CoinbaseTickerStream,
  ENTROPY_CONFIRM_MS,
  EntropyBboStream,
  HyperliquidBboStream,
  LighterOrderBookTopStream,
  OkxBboStream,
  createLeadTester,
} from '../src/varlighter/lead-streams.ts';
import {
  DEFAULT_LEAD_WATCHER_PARAMS,
  LEAD_GRID_STEP_MS,
  LEAD_MAX_WATCHERS,
  LEAD_RETENTION_DAYS,
  LEAD_SOURCE_CODES,
  LeadError,
  LeadTracker,
  buildLeadCandidates,
  parseBinanceExchangeInfo,
  parseBinanceSpotTickers,
  parseBybitLinearCatalog,
  parseCoinbaseSpotCatalog,
  parseHyperliquidXyzCatalog,
  parseOkxSwapCatalog,
  readLeadAnalyzeRequest,
  readLeadWatcherConfig,
  readLeadWatcherMutation,
  type PersistLeadEvent,
  type PersistLeadGrid,
} from '../src/varlighter/lead.ts';
import { LEAD_DB_FILE, openLeadStore } from '../src/varlighter/lead-store.ts';
import { analyzeLeadDatabase } from '../src/varlighter/lead-worker.ts';
import { BOOK_KEEP_LEVELS, type SocketLike } from '../src/varlighter/feeds.ts';
import type { MarketSpec } from '../src/varlighter/model.ts';
import { ParamsError } from '../src/varlighter/strategy.ts';
import type { LeadAnalyzeView, LeadView } from '../src/varlighter/views.ts';

const spec = (venue: MarketSpec['venue'], symbol: string, id = 1, extra: Partial<MarketSpec> = {}): MarketSpec => ({
  venue,
  symbol,
  name: symbol,
  id,
  mark: 100,
  index: null,
  fundingHourly: null,
  sizeDecimals: 2,
  priceDecimals: 2,
  minBase: 0.1,
  minQuote: 10,
  takerFeeBps: 0,
  ...extra,
});

class MockSocket implements SocketLike {
  readonly url: string;
  readyState = 0;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  readonly sent: string[] = [];
  closed = false;

  constructor(url = 'wss://mock') {
    this.url = url;
  }

  open(): void {
    this.readyState = 1;
    this.onopen?.({});
  }
  push(payload: unknown): void {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }
  pushRaw(text: string): void {
    this.onmessage?.({ data: text });
  }
  send(data: string): void {
    this.sent.push(data);
  }
  close(): void {
    this.closed = true;
    this.readyState = 3;
    this.onclose?.({});
  }
}

test('6 个参考源公开目录解析、美股自动补全 Binance Equity 与多源候选构建', () => {
  const perp = parseBinanceExchangeInfo({
    symbols: [
      { symbol: 'BTCUSDT', baseAsset: 'BTC', quoteAsset: 'USDT', marginAsset: 'USDT', contractType: 'PERPETUAL', status: 'TRADING' },
      { symbol: 'NVDAUSDT', baseAsset: 'NVDA', quoteAsset: 'USDT', marginAsset: 'USDT', contractType: 'TRADIFI_PERPETUAL', status: 'TRADING' },
      { symbol: 'ANTUSDT', baseAsset: 'ANT', quoteAsset: 'USDT', marginAsset: 'USDT', contractType: 'TRADIFI_PERPETUAL', status: 'TRADING' },
      { symbol: '1000PEPEUSDT', baseAsset: '1000PEPE', quoteAsset: 'USDT', marginAsset: 'USDT', contractType: 'PERPETUAL', status: 'TRADING' },
      { symbol: 'OLDUSDT', baseAsset: 'OLD', quoteAsset: 'USDT', marginAsset: 'USDT', contractType: 'PERPETUAL', status: 'SETTLING' },
      { symbol: 'BTCBUSD', baseAsset: 'BTC', quoteAsset: 'BUSD', marginAsset: 'BUSD', contractType: 'PERPETUAL', status: 'TRADING' },
    ],
  });
  assert.deepEqual(perp.map(c => c.symbol), ['1000PEPEUSDT', 'ANTUSDT', 'BTCUSDT', 'NVDAUSDT']);
  assert.throws(() => parseBinanceExchangeInfo({}), /Binance 合约目录格式无效/);

  const spot = parseBinanceSpotTickers([
    { symbol: 'BTCUSDT', bidPrice: '98000', askPrice: '98005' },
    { symbol: 'ETHUSDC', bidPrice: '3500', askPrice: '3501' },
    { symbol: 'DEADUSDT', bidPrice: '0', askPrice: '0' },
    { symbol: 'BTCBNB', bidPrice: '150', askPrice: '151' },
  ]);
  assert.deepEqual(spot.map(c => c.symbol), ['BTCUSDT', 'ETHUSDC']);
  assert.throws(() => parseBinanceSpotTickers({}), /Binance 现货目录格式无效/);

  const hlXyz = parseHyperliquidXyzCatalog([
    {
      universe: [
        { name: 'xyz:NVDA' },
        { name: 'AAPL' },
        { name: 'xyz:DELIST', isDelisted: true },
      ],
    },
  ]);
  assert.deepEqual(hlXyz.map(c => c.symbol), ['xyz:AAPL', 'xyz:NVDA']);
  assert.throws(() => parseHyperliquidXyzCatalog([]), /Hyperliquid xyz 目录格式无效/);

  const okx = parseOkxSwapCatalog({
    data: [
      { instType: 'SWAP', state: 'live', settleCcy: 'USDT', instId: 'BTC-USDT-SWAP' },
      { instType: 'SWAP', state: 'live', settleCcy: 'USDT', instId: 'NVDA-USDT-SWAP' },
      { instType: 'SWAP', state: 'suspend', settleCcy: 'USDT', instId: 'OLD-USDT-SWAP' },
      { instType: 'SWAP', state: 'live', settleCcy: 'BTC', instId: 'BTC-USD-SWAP' },
    ],
  });
  assert.deepEqual(okx.map(c => c.symbol), ['BTC-USDT-SWAP', 'NVDA-USDT-SWAP']);
  assert.throws(() => parseOkxSwapCatalog({}), /OKX 永续目录格式无效/);

  const bybit = parseBybitLinearCatalog({
    result: {
      list: [
        { symbol: 'BTCUSDT', baseCoin: 'BTC', quoteCoin: 'USDT', contractType: 'LinearPerpetual', status: 'Trading' },
        { symbol: 'ETHUSDC', baseCoin: 'ETH', quoteCoin: 'USDC', contractType: 'LinearPerpetual', status: 'Trading' },
        { symbol: 'BTCUSD', baseCoin: 'BTC', quoteCoin: 'USD', contractType: 'InversePerpetual', status: 'Trading' },
      ],
    },
  });
  assert.deepEqual(bybit.map(c => c.symbol), ['BTCUSDT', 'ETHUSDC']);
  assert.throws(() => parseBybitLinearCatalog({}), /Bybit 永续目录格式无效/);

  const cb = parseCoinbaseSpotCatalog([
    { id: 'BTC-USD', base_currency: 'BTC', quote_currency: 'USD', status: 'online' },
    { id: 'BTC-USDC', base_currency: 'BTC', quote_currency: 'USDC', status: 'online' },
    { id: 'OFF-USD', base_currency: 'OFF', quote_currency: 'USD', status: 'delisted' },
    { id: 'DIS-USD', base_currency: 'DIS', quote_currency: 'USD', status: 'online', trading_disabled: true },
  ]);
  assert.deepEqual(cb.map(c => c.symbol), ['BTC-USD']);
  assert.throws(() => parseCoinbaseSpotCatalog(null), /Coinbase 现货目录格式无效/);

  const dex = {
    lighter: [spec('lighter', 'BTC', 1), spec('lighter', 'NVDA', 110), spec('lighter', 'ANTHROPIC', 50), spec('lighter', 'PEPE', 77)],
    rh: [spec('rh', 'NVDA', 3), spec('rh', 'ANTHROPIC', 8)],
    entropy: [spec('entropy', 'NVDA', 2, { coin: 'io:NVDA' }), spec('entropy', 'ANTH', 9, { coin: 'io:ANTH' })],
  };
  const candidates = buildLeadCandidates({
    binance_perp: perp,
    binance_spot: spot,
    binance_equity: [],
    hl_xyz: hlXyz,
    coinbase_spot: cb,
    okx_perp: okx,
    bybit_perp: bybit,
  }, dex);

  const nvda = candidates.find(c => c.symbol === 'NVDA')!;
  assert.equal(nvda.kind, 'us_equity');
  assert.equal(nvda.leads.binance_equity, 'NVDA', '美股应自动补全 Binance 股票 @quote 通道');
  assert.equal(nvda.leads.binance_perp, 'NVDAUSDT');
  assert.equal(nvda.leads.hl_xyz, 'xyz:NVDA');
  assert.equal(nvda.leads.okx_perp, 'NVDA-USDT-SWAP');
  assert.deepEqual(nvda.targets, { lighter: 'NVDA', rh: 'NVDA', entropy: 'NVDA' });

  const btc = candidates.find(c => c.symbol === 'BTC')!;
  assert.equal(btc.kind, 'crypto');
  assert.equal(btc.leads.binance_equity, undefined, '非美股不应配对 Binance 股票流');
  assert.equal(btc.leads.coinbase_spot, 'BTC-USD');
  assert.equal(btc.leads.bybit_perp, 'BTCUSDT');

  const anth = candidates.find(c => c.symbol === 'ANTHROPIC')!;
  assert.equal(anth.leads.binance_perp, 'ANTUSDT');
  assert.equal(candidates.filter(c => c.targets.lighter === 'PEPE').length, 1, 'PEPE 与 1000PEPEUSDT 不应生成重复候选');
  assert.equal(candidates[0]!.targetCount, 3);

  // 跨 DEX 分别挂牌 1000PEPE 与 PEPE 时，同样应归并去重为单条候选
  const crossDex = buildLeadCandidates({
    binance_perp: perp,
    binance_spot: [],
    binance_equity: [],
    hl_xyz: [],
    coinbase_spot: [],
    okx_perp: [],
    bybit_perp: [],
  }, {
    lighter: [spec('lighter', '1000PEPE', 77)],
    rh: [spec('rh', 'PEPE', 78)],
    entropy: [],
  });
  assert.equal(crossDex.length, 1, '跨所 1000PEPE 与 PEPE 不应生成两条重复候选');
  assert.deepEqual(crossDex[0]!.targets, { lighter: '1000PEPE', rh: 'PEPE' });
  assert.equal(crossDex[0]!.kind, 'crypto');
});

test('参数校验：readLeadWatcherConfig / readLeadAnalyzeRequest / readLeadWatcherMutation 边界', () => {
  const valid = readLeadWatcherConfig({
    symbol: ' nvda ',
    leads: { binance_perp: ' nvdausdt ', hl_xyz: ' xyz:NVDA ', binance_equity: ' nvda ' },
    targets: { lighter: 'NVDA', rh: '', entropy: undefined },
  });
  assert.deepEqual(valid, {
    ...DEFAULT_LEAD_WATCHER_PARAMS,
    symbol: 'NVDA',
    leads: { binance_perp: 'NVDAUSDT', hl_xyz: 'xyz:NVDA', binance_equity: 'NVDA' },
    targets: { lighter: 'NVDA' },
  });

  const badConfigs = [
    null,
    { symbol: 'NVDA', leads: { binance_perp: 'NVDAUSDT' }, targets: { lighter: 'NVDA' }, extra: 1 },
    { symbol: '', leads: { binance_perp: 'NVDAUSDT' }, targets: { lighter: 'NVDA' } },
    { symbol: 'NVDA', leads: {}, targets: { lighter: 'NVDA' } },
    { symbol: 'NVDA', leads: { unknown: 'NVDA' }, targets: { lighter: 'NVDA' } },
    { symbol: 'NVDA', leads: { binance_perp: 'NVDAUSDT' }, targets: {} },
    { symbol: 'NVDA', leads: { binance_perp: 'NVDAUSDT' }, targets: { lighter: 'bad symbol' } },
    { symbol: 'NVDA', leads: { binance_perp: 'NVDAUSDT' }, targets: { lighter: 'NVDA' }, thresholdBps: 0.1 },
    { symbol: 'NVDA', leads: { binance_perp: 'NVDAUSDT' }, targets: { lighter: 'NVDA' }, impulseWindowMs: 50 },
    { symbol: 'NVDA', leads: { binance_perp: 'NVDAUSDT' }, targets: { lighter: 'NVDA' }, followRatio: 1.5 },
    { symbol: 'NVDA', leads: { binance_perp: 'NVDAUSDT' }, targets: { lighter: 'NVDA' }, maxWaitMs: 500 },
    { symbol: 'NVDA', leads: { binance_perp: 'NVDAUSDT' }, targets: { lighter: 'NVDA' }, cooldownMs: 100 },
  ];
  for (const raw of badConfigs) assert.throws(() => readLeadWatcherConfig(raw), e => e instanceof ParamsError);

  const nowMs = 1_700_000_000_000;
  const aq = readLeadAnalyzeRequest({ symbol: 'nvda', leadSource: 'hl_xyz', hours: 24 }, nowMs);
  assert.deepEqual(aq, { symbol: 'NVDA', leadSource: 'hl_xyz', from: nowMs - 24 * 3_600_000, to: nowMs });
  assert.throws(() => readLeadAnalyzeRequest({ symbol: 'NVDA', from: 1000, to: 10_000 }, nowMs), e => e instanceof ParamsError);
  assert.throws(() => readLeadAnalyzeRequest({ symbol: 'NVDA', from: 0, to: (LEAD_RETENTION_DAYS + 1) * 86_400_000 }, nowMs), e => e instanceof ParamsError);

  assert.deepEqual(readLeadWatcherMutation({ symbol: 'nvda', enabled: false, updatedAt: 123 }, true), { symbol: 'NVDA', enabled: false, updatedAt: 123 });
  assert.throws(() => readLeadWatcherMutation({ symbol: 'NVDA', updatedAt: -1 }, false), e => e instanceof ParamsError);
  assert.throws(() => readLeadWatcherMutation({ symbol: 'NVDA', updatedAt: 10 }, true), e => e instanceof ParamsError);
});

test('7 个领先源 + 3 个 DEX 目标低延迟 WS 流：协议解析、单边更新、保活与断线重试', (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  try {
    let mono = 1_000;
    const sockets: MockSocket[] = [];
    const connect = (url: string) => {
      const s = new MockSocket(url);
      sockets.push(s);
      return s;
    };

    // 1. Binance Perp (含 e) 与 Binance Spot (无 e 字段)
    const spotTicks: [number, number][] = [];
    const perpTicks: [number, number][] = [];
    const perp = new BinanceBookTickerStream({
      symbol: 'BTCUSDT', mode: 'perp', connect, monoNow: () => mono,
      callbacks: { onStatus: () => {}, onTick: (b, a) => perpTicks.push([b, a]) },
    });
    const spot = new BinanceBookTickerStream({
      symbol: 'BTCUSDT', mode: 'spot', connect, monoNow: () => mono,
      callbacks: { onStatus: () => {}, onTick: (b, a) => spotTicks.push([b, a]) },
    });
    perp.start();
    spot.start();
    assert.ok(sockets[0]!.url.includes('fstream.binance.com'));
    assert.ok(sockets[1]!.url.includes('stream.binance.com'));
    sockets[0]!.open();
    sockets[1]!.open();
    sockets[0]!.push({ e: 'bookTicker', u: 1, s: 'BTCUSDT', b: '98000', B: '1', a: '98002', A: '1' });
    sockets[1]!.push({ u: 10, s: 'BTCUSDT', b: '98001', B: '2', a: '98003', A: '2' }); // Spot 无 e 字段
    assert.deepEqual(perpTicks, [[98000, 98002]]);
    assert.deepEqual(spotTicks, [[98001, 98003]]);
    perp.close();
    spot.close();

    // 2. Binance Equity @quote
    const eqTicks: [number, number][] = [];
    const eq = new BinanceEquityQuoteStream({
      symbol: 'NVDA', connect, monoNow: () => mono,
      callbacks: { onStatus: () => {}, onTick: (b, a) => eqTicks.push([b, a]) },
    });
    eq.start();
    const eqSock = sockets.at(-1)!;
    assert.ok(eqSock.url.includes('nbstream.binance.com/equity/ws'));
    eqSock.open();
    assert.ok(eqSock.sent.some(m => m.includes('NVDA@quote')));
    eqSock.push({ e: 'quote', s: 'NVDA', bp: '182.10', ap: '182.14', T: 1_700_000_000_000 });
    assert.deepEqual(eqTicks, [[182.1, 182.14]]);
    eq.close();

    // 3. Coinbase Ticker + Heartbeats
    const cbTicks: [number, number][] = [];
    const cb = new CoinbaseTickerStream({
      productId: 'BTC-USD', connect, monoNow: () => mono,
      callbacks: { onStatus: () => {}, onTick: (b, a) => cbTicks.push([b, a]) },
    });
    cb.start();
    const cbSock = sockets.at(-1)!;
    cbSock.open();
    assert.ok(cbSock.sent.some(m => m.includes('"channel":"ticker"')));
    assert.ok(cbSock.sent.some(m => m.includes('"channel":"heartbeats"')));
    cbSock.push({
      channel: 'ticker',
      timestamp: '2026-11-28T00:00:00Z',
      events: [{ tickers: [{ product_id: 'BTC-USD', best_bid: '98100.5', best_ask: '98101.5' }] }],
    });
    assert.deepEqual(cbTicks, [[98100.5, 98101.5]]);
    cb.close();

    // 4. OKX bbo-tbt + 文本 'ping'/'pong' 保活
    const okxTicks: [number, number][] = [];
    const okxErrs: (string | null)[] = [];
    const okx = new OkxBboStream({
      instId: 'BTC-USDT-SWAP', connect, monoNow: () => mono,
      callbacks: { onStatus: (_c, err) => okxErrs.push(err), onTick: (b, a) => okxTicks.push([b, a]) },
    });
    okx.start();
    const okxSock = sockets.at(-1)!;
    okxSock.open();
    assert.ok(okxSock.sent.some(m => m.includes('"channel":"bbo-tbt"')));
    okxSock.push({ arg: { channel: 'bbo-tbt', instId: 'BTC-USDT-SWAP' }, data: [{ bids: [['98050', '1']], asks: [['98051', '1']], ts: '1700000000100' }] });
    assert.deepEqual(okxTicks, [[98050, 98051]]);
    for (let i = 0; i < 22; i++) {
      mono += 1_000;
      t.mock.timers.tick(1_000);
    }
    assert.ok(okxSock.sent.includes('ping'), 'OKX 超过 20s 应发送文本 ping');
    okxSock.pushRaw('pong');
    assert.equal(okxErrs.at(-1), null, 'OKX 原生 pong 文本帧不应触发 JSON 解析报错');
    okx.close();

    // 5. Bybit orderbook.1：snapshot、单边 delta 更新与删档重置
    const bybitTicks: [number, number][] = [];
    const bybit = new BybitOrderBookTopStream({
      symbol: 'BTCUSDT', connect, monoNow: () => mono,
      callbacks: { onStatus: () => {}, onTick: (b, a) => bybitTicks.push([b, a]) },
    });
    bybit.start();
    const bybitSock = sockets.at(-1)!;
    bybitSock.open();
    bybitSock.push({ topic: 'orderbook.1.BTCUSDT', type: 'snapshot', ts: 1000, data: { b: [['98000', '1']], a: [['98002', '1']], u: 1 } });
    bybitSock.push({ topic: 'orderbook.1.BTCUSDT', type: 'delta', ts: 1050, data: { b: [['98001', '2']], a: [], u: 2 } });
    bybitSock.push({ topic: 'orderbook.1.BTCUSDT', type: 'delta', ts: 1100, data: { b: [['98001', '0']], a: [], u: 3 } }); // 删去当前买一后缺档，应等待新档而非沿用旧价
    bybitSock.push({ topic: 'orderbook.1.BTCUSDT', type: 'delta', ts: 1200, data: { b: [['97999', '3']], a: [['98001', '3']], u: 1 } }); // u===1 重置快照
    assert.deepEqual(bybitTicks, [[98000, 98002], [98001, 98002], [97999, 98001]]);
    bybit.close();

    // 6. HyperliquidBboStream / EntropyBboStream 兼容 + 45s l2Book 保活 + 倒挂 BBO 忽略
    assert.equal(EntropyBboStream, HyperliquidBboStream);
    let heartbeats = 0;
    const ent = new HyperliquidBboStream({
      coin: 'xyz:NVDA', connect, monoNow: () => mono,
      callbacks: { onStatus: () => {}, onTick: () => {}, onHeartbeat: () => { heartbeats++; } },
    });
    ent.start();
    const entSock = sockets.at(-1)!;
    entSock.open();
    entSock.push({ channel: 'post', data: { id: 1, response: { type: 'info', payload: { type: 'l2Book', data: { coin: 'xyz:NVDA', time: 10, levels: [[{ px: '100', sz: '1', n: 1 }], [{ px: '101', sz: '1', n: 1 }]] } } } } });
    const postsBefore = entSock.sent.filter(m => m.includes('"l2Book"')).length;
    entSock.push({ channel: 'bbo', data: { coin: 'xyz:NVDA', time: 15, bbo: [{ px: '105', sz: '1', n: 1 }, { px: '101', sz: '1', n: 1 }] } }); // 倒挂忽略
    for (let i = 0; i < Math.ceil(ENTROPY_CONFIRM_MS / 1_000) + 1; i++) {
      mono += 1_000;
      t.mock.timers.tick(1_000);
      if (i % 10 === 0) entSock.push({ channel: 'pong' });
    }
    assert.ok(entSock.sent.filter(m => m.includes('"l2Book"')).length > postsBefore);
    entSock.push({ channel: 'post', data: { id: 2, response: { type: 'info', payload: { type: 'l2Book', data: { coin: 'xyz:NVDA', time: 20, levels: [[{ px: '100', sz: '1', n: 1 }], [{ px: '101', sz: '1', n: 1 }]] } } } } });
    assert.equal(heartbeats, 1);
    ent.close();

    // 7. LighterOrderBookTopStream 超阈值裁盘变浅触发重订 & 死连接超时重连
    const lt = new LighterOrderBookTopStream({
      venue: 'lighter', marketId: 9, connect, monoNow: () => mono,
      callbacks: { onStatus: () => {}, onTick: () => {} },
    });
    lt.start();
    const ltSock = sockets.at(-1)!;
    ltSock.open();
    const manyBids = Array.from({ length: BOOK_KEEP_LEVELS + 1_005 }, (_, i) => ({ price: String(10_000 - i * 0.01), size: '1' }));
    ltSock.push({ type: 'subscribed/order_book', channel: 'order_book:9', order_book: { code: 0, nonce: 1, bids: manyBids, asks: [{ price: '10100', size: '1' }] } });
    mono += 10_000;
    ltSock.push({ type: 'update/order_book', channel: 'order_book:9', order_book: { begin_nonce: 1, nonce: 2, bids: manyBids.slice(0, 3_600).map(b => ({ price: b.price, size: '0' })), asks: [] } });
    assert.ok(ltSock.sent.some(m => m.includes('unsubscribe')));
    lt.close();

    // 7b. Lighter ticker：撮合时间更晚的一条先发，后到的旧盘口批次不发，盘口追上后照常（docs/dexspread.md 第 28 节）
    const tkTicks: [number, number, number | null][] = [];
    const tk = new LighterOrderBookTopStream({
      venue: 'lighter', marketId: 7, connect, monoNow: () => mono,
      callbacks: { onStatus: () => {}, onTick: (b, a, ms) => tkTicks.push([b, a, ms]) },
    });
    tk.start();
    const tkSock = sockets.at(-1)!;
    tkSock.open();
    assert.deepEqual(tkSock.sent.map(m => JSON.parse(m).channel), ['order_book/7', 'ticker/7']);
    const tkBook = (type: string, book: Record<string, unknown>) => tkSock.push({ type: `${type}/order_book`, channel: 'order_book:7', order_book: book });
    const tkTop = (bid: string, ask: string, updatedAt: number) => tkSock.push({ type: 'update/ticker', channel: 'ticker:7', ticker: { s: 'X', b: { price: bid, size: '1' }, a: { price: ask, size: '1' }, last_updated_at: updatedAt } });
    tkBook('subscribed', { code: 0, nonce: 1, last_updated_at: 1_000_000, bids: [{ price: '99.95', size: '1' }, { price: '99.9', size: '1' }], asks: [{ price: '100.05', size: '1' }] });
    tkTop('99.96', '100.05', 2_000_000);
    tkBook('update', { begin_nonce: 1, nonce: 2, last_updated_at: 1_500_000, bids: [{ price: '99.97', size: '1' }], asks: [] });
    assert.deepEqual(tkTicks, [[99.95, 100.05, null], [99.96, 100.05, 2_000]], '旧盘口批次不把一档改回去');
    tkBook('update', { begin_nonce: 2, nonce: 3, last_updated_at: 3_000_000, bids: [{ price: '99.97', size: '0' }, { price: '99.96', size: '0' }], asks: [] });
    tkTop('99.99', '100.01', 2_500_000);
    tkTop('100.2', '100.1', 3_500_000);
    assert.deepEqual(tkTicks.slice(2), [[99.95, 100.05, null]], '盘口更晚时取盘口的；比盘口早的与倒挂的 ticker 不发');
    // ticker 超过 1 秒没有新的：撮合时间更早的盘口也照发，不被卡住。
    tkTop('99.96', '100.04', 5_000_000);
    tkBook('update', { begin_nonce: 3, nonce: 4, last_updated_at: 3_200_000, bids: [{ price: '99.98', size: '1' }], asks: [] });
    assert.deepEqual(tkTicks.slice(3), [[99.96, 100.04, 5_000]], '1 秒内仍以 ticker 为准');
    mono += 1_500;
    tkBook('update', { begin_nonce: 4, nonce: 5, last_updated_at: 3_300_000, bids: [{ price: '99.99', size: '1' }], asks: [] });
    assert.deepEqual(tkTicks.at(-1), [99.99, 100.05, null]);
    // 撮合时间异常偏大的 ticker：1 秒内挡住撮合时间更早的，过期后正常的照收。
    tkTop('99.9', '100.1', 8_000_000_000_000_000);
    tkTop('99.91', '100.1', 6_000_000);
    assert.deepEqual(tkTicks.at(-1), [99.9, 100.1, 8_000_000_000_000]);
    mono += 1_001;
    tkTop('99.91', '100.1', 6_000_000);
    assert.deepEqual(tkTicks.at(-1), [99.91, 100.1, 6_000]);
    tk.close();

    const deadStatuses: [boolean, string | null, number][] = [];
    const dead = new BinanceBookTickerStream({
      symbol: 'BTCUSDT', connect, monoNow: () => mono,
      callbacks: { onStatus: (c, e, r) => deadStatuses.push([c, e, r]), onTick: () => {} },
    });
    dead.start();
    for (let i = 0; i < 22; i++) {
      mono += 1_000;
      t.mock.timers.tick(1_000);
    }
    assert.ok(deadStatuses.some(x => x[1] === '连接超时' && x[2] >= 1));
    dead.close();
  } finally {
    t.mock.timers.reset();
  }
});

test('领先测速 Hyperliquid：迟到应答只补缺侧，页面、lead.sqlite 和只读分析均沿用有效报价', async t => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const dir = makeTempDir('tp-lead-late-book-'), file = path.join(dir, LEAD_DB_FILE);
  const start = 1_700_200_000_000, sockets: MockSocket[] = [];
  let mono = 0;
  const seed = openLeadStore(file);
  try { seed.upsertWatcher(readLeadWatcherConfig({ symbol: 'NVDA', leads: { hl_xyz: 'xyz:NVDA' }, targets: { entropy: 'NVDA' } }), true, start); }
  finally { seed.close(); }
  const holder = openVarLighter(dir, {
    now: () => start + mono, monoNow: () => mono,
    fetchImpl: async (_url, init) => {
      assert.deepEqual(JSON.parse(String(init.body)), { type: 'metaAndAssetCtxs', dex: 'io' });
      return Response.json([{ universe: [{ name: 'io:NVDA', szDecimals: 2 }], collateralToken: 0 }, [{ markPx: '110' }]]);
    },
    connect: url => { const socket = new MockSocket(url); sockets.push(socket); return socket; },
  }, () => {});
  t.after(() => { holder.engine?.close(); removeTempDir(dir); });
  await holder.engine!.refreshCatalog(new AbortController().signal, 'entropy');
  const forward = localDexForward(varLighterViews(holder));
  const streams = async () => {
    const page = await forward.page({ method: 'GET', path: 'lead', query: [['compact', '1']] });
    assert.equal(page.status, 200);
    return (page.body as LeadView).watchers[0]!.streams;
  };
  await streams(); // 已保存的 watcher 用当前目录恢复两条真实流
  for (const socket of sockets) socket.open();
  const subscribed = (coin: string) => sockets.findLast(socket => socket.sent.some(msg => JSON.parse(msg).subscription?.coin === coin))!;
  const requestId = (socket: MockSocket) => {
    const request = socket.sent.map(msg => JSON.parse(msg)).findLast(msg => msg.method === 'post');
    assert.ok(request);
    return request.id as number;
  };
  const bbo = (socket: MockSocket, coin: string, bid: number | null, ask: number | null) => socket.push({
    channel: 'bbo', data: { coin, time: start + mono - 30, bbo: [bid, ask].map(px => px === null ? null : { px, sz: 5 }) },
  });
  const frame = (id: number, coin: string | undefined, bid: number, ask: number, time = start + mono - 20) => ({ channel: 'post', data: { id, response: {
    type: 'info', payload: { type: 'l2Book', data: { coin, time, levels: [[{ px: bid, sz: 1 }], [{ px: ask, sz: 2 }]] } },
  } } });
  const xyzCoin = 'xyz:NVDA', entCoin = 'io:NVDA';
  const xyz = subscribed(xyzCoin), ent = subscribed(entCoin), xyzId = requestId(xyz), entId = requestId(ent);
  const readings = async () => (await streams()).map(s => [s.source, s.bid, s.ask, s.ticks, s.lastTickAt, s.exchangeLagMs]);
  mono = 100;
  bbo(xyz, xyzCoin, 110, 120); bbo(ent, entCoin, null, 114);
  mono = 300;
  xyz.push(frame(xyzId, xyzCoin, 100, 115, start)); ent.push(frame(entId, undefined, 100, 118, start));
  assert.deepEqual(await readings(), [['hl_xyz', 110, 120, 1, start + 100, 30], ['entropy', 100, 114, 1, start + 300, null]]);
  mono = 500;
  bbo(xyz, xyzCoin, 110, 120); // 同价有效推送确认时刻，价变笔数维持一次
  xyz.push(frame(xyzId, xyzCoin, 110, 120));
  assert.equal((await streams())[0]!.lastTickAt, start + 500);

  mono = 45_600;
  for (const socket of [xyz, ent]) socket.push({ channel: 'pong' });
  t.mock.timers.tick(1_000);
  const nextXyz = requestId(xyz), oldEnt = requestId(ent);
  assert.ok(nextXyz > xyzId && oldEnt > entId);
  mono = 45_700; bbo(xyz, xyzCoin, 117, null); bbo(xyz, xyzCoin, 118, null);
  mono = 45_900; xyz.push(frame(nextXyz, xyzCoin, 100, 124));
  bbo(ent, entCoin, 300, null); // 断线前的单侧也须随请求失效
  const detached = ent.onmessage!;
  mono = 46_000; ent.close();
  mono = 47_000; t.mock.timers.tick(1_000);
  const reconnected = sockets.at(-1)!;
  assert.notEqual(reconnected, ent);
  reconnected.open();
  const current = requestId(reconnected);
  assert.ok(current > oldEnt);
  detached({ data: JSON.stringify(frame(current, entCoin, 95, 96)) });
  reconnected.push(frame(oldEnt, entCoin, 95, 96));
  assert.deepEqual(await readings(), [['hl_xyz', 118, 124, 2, start + 45_900, 30], ['entropy', 100, 114, 1, start + 300, null]]);
  mono = 47_200; reconnected.push(frame(current, entCoin, 125, 127));
  mono = 47_400; reconnected.push(frame(current, entCoin, 93, 94));
  const restored = (await streams()).find(s => s.source === 'entropy')!;
  assert.deepEqual([restored.bid, restored.ask, restored.ticks, restored.lastTickAt, restored.reconnects], [125, 127, 2, start + 47_200, 1]);

  const history = await forward.page({ method: 'GET', path: 'lead/analyze', query: [
    ['symbol', 'NVDA'], ['leadSource', 'hl_xyz'], ['hours', '1'], ['series', '500'],
  ] });
  assert.equal(history.status, 200);
  const series = (history.body as LeadAnalyzeView).series;
  assert.equal(series.at(-1)!.values.hl_xyz, Number(((121 / 115 - 1) * 10_000).toFixed(2)));
  assert.equal(series.at(-1)!.values.entropy, Number(((126 / 107 - 1) * 10_000).toFixed(2)));
  assert.ok(series.some(p => p.t >= start + 46_000 && p.t < start + 47_200 && p.values.entropy === null));
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const mids = (source: 'hl_xyz' | 'entropy') => db.prepare('SELECT DISTINCT mid FROM lead_grid WHERE source=? AND mid IS NOT NULL ORDER BY mid')
      .all(LEAD_SOURCE_CODES[source]).map(row => row.mid);
    assert.deepEqual(mids('hl_xyz'), [115, 121]);
    assert.deepEqual(mids('entropy'), [107, 126]);
  } finally { db.close(); }
});

test('领先测速 Hyperliquid：重发、超时或合成倒挂均不确认行情，两个独立推送可恢复', t => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const coin = 'xyz:NVDA', socket = new MockSocket(), ticks: (number | null)[][] = [];
  let mono = 0, confirmations = 0;
  const stream = new HyperliquidBboStream({ coin, connect: () => socket, monoNow: () => mono, callbacks: {
    onStatus() {}, onTick: (bid, ask, time) => ticks.push([bid, ask, time]), onHeartbeat: () => { confirmations++; },
  } });
  t.after(() => stream.close());
  stream.start(); socket.open();
  const lastRequest = () => socket.sent.map(msg => JSON.parse(msg)).findLast(msg => msg.method === 'post').id as number;
  const renew = () => {
    const previous = lastRequest();
    mono += ENTROPY_CONFIRM_MS; socket.push({ channel: 'pong' }); t.mock.timers.tick(1_000);
    const current = lastRequest();
    assert.ok(current > previous);
    return current;
  };
  const reply = (id: number) => socket.push({ channel: 'post', data: { id, response: { type: 'info', payload: { type: 'l2Book',
    data: { coin, time: 100, levels: [[{ px: '100', sz: '1' }], [{ px: '115', sz: '1' }]] } } } } });
  const old = lastRequest(), crossed = renew();
  reply(old);
  socket.push({ channel: 'bbo', data: { coin, bbo: [{ px: '116' }, null] } });
  reply(crossed);
  const expired = renew();
  mono += 60_001; reply(expired);
  assert.deepEqual([ticks, confirmations], [[], 0]);
  const pending = renew();
  socket.push({ channel: 'bbo', data: { coin, bbo: [null, { px: '118' }] } });
  socket.push({ channel: 'bbo', data: { coin, bbo: [{ px: '116' }, null] } });
  reply(pending);
  assert.deepEqual([ticks, confirmations], [[[116, 118, null]], 0]);
});

test('LeadTracker：多源独立事件冷却、30m 滑动窗口淘汰、稀疏网格锚点与断线哨兵', () => {
  const wall0 = 1_700_000_000_000;
  const settled: PersistLeadEvent[] = [];
  const grids: PersistLeadGrid[] = [];
  const config = readLeadWatcherConfig({
    symbol: 'NVDA',
    leads: { binance_equity: 'NVDA', binance_perp: 'NVDAUSDT' },
    targets: { lighter: 'NVDA', entropy: 'NVDA' },
    thresholdBps: 4,
    impulseWindowMs: 1_000,
    followRatio: 0.5,
    maxWaitMs: 5_000,
    cooldownMs: 3_000,
  });

  const tracker = new LeadTracker({
    symbol: 'NVDA',
    runId: 7,
    config,
    startedAt: wall0,
    startMono: 0,
    onSettled: ev => settled.push(ev),
    onGridPoint: pt => grids.push(pt),
  });
  for (const s of ['binance_equity', 'binance_perp', 'lighter', 'entropy'] as const) tracker.setConnected(s, true, 0, wall0);
  const tick = (source: 'binance_equity' | 'binance_perp' | 'lighter' | 'entropy', mono: number, mid: number) =>
    tracker.onTick(source, { monoMs: mono, wallMs: wall0 + mono, bid: mid - 0.01, ask: mid + 0.01, mid, exchangeMs: null });

  tick('binance_equity', 500, 100);
  tick('binance_perp', 500, 100);
  tick('lighter', 500, 100);
  tick('entropy', 500, 100);

  // binance_equity 在 2000ms 先跃动 +6bps
  tick('binance_equity', 2_000, 100.06);
  // 处于 binance_equity 冷却期内，binance_perp 跃动不应被屏蔽（多源冷却各自独立）
  tick('binance_perp', 2_200, 100.06);
  // entropy 在 2250ms 跟进 (+250ms / +50ms)，lighter 在 2400ms 跟进 (+400ms / +200ms)
  tick('entropy', 2_250, 100.03);
  tick('lighter', 2_400, 100.03);

  assert.equal(settled.length, 2, '两个参考源应各自独立结算一次事件');
  const eqEv = settled.find(e => e.leadSource === 'binance_equity')!;
  const perpEv = settled.find(e => e.leadSource === 'binance_perp')!;
  assert.equal(eqEv.venues.entropy!.lagMs, 250);
  assert.equal(eqEv.venues.lighter!.lagMs, 400);
  assert.equal(perpEv.venues.entropy!.lagMs, 50);
  assert.equal(perpEv.venues.lighter!.lagMs, 200);

  // 推进 30s+ 仅应在 <= 30s 处产生单轮锚点，配合 Worker 30s 最大前向填充确保总静默外推严格 <= 60s
  const gridsBeforeAnchor = grids.length;
  tracker.tickTimeouts(35_000);
  assert.ok(grids.length > gridsBeforeAnchor, '推进 30s+ 应生成稀疏心跳锚点');
  const maxAnchorAt35 = Math.max(...grids.map(g => g.gridIdx));
  tracker.tickTimeouts(95_000);
  const countAt95 = grids.length;
  tracker.tickTimeouts(140_000);
  assert.equal(grids.length, countAt95, '超过静默外推上限后不应继续补写心跳锚点');
  assert.ok(maxAnchorAt35 <= 350, `静默超过 30s 后不应继续落新锚点（实得 maxIdx=${maxAnchorAt35}）`);

  // 断线应产出 mid === null 哨兵并重置段 segId
  const gridsBeforeDrop = grids.length;
  tracker.setConnected('lighter', false, 150_000, wall0 + 150_000, 'drop');
  const sentinel = grids.slice(gridsBeforeDrop).find(g => g.source === 'lighter' && g.mid === null);
  assert.ok(sentinel, '断线应向 lead_grid 写入 mid=null 哨兵');
  tracker.setConnected('lighter', true, 160_000, wall0 + 160_000);
  tick('lighter', 160_000, 102);
  const afterReconnect = grids.at(-1)!;
  assert.ok(afterReconnect.segId > sentinel!.segId);

  // 推进超过 30 分钟滑窗，旧事件淘汰，recentEventCount 须等于 recentSettled.length
  const futureMono = 35 * 60_000;
  for (const s of ['binance_equity', 'binance_perp', 'lighter', 'entropy'] as const) tick(s, futureMono, 102);
  tick('binance_equity', futureMono + 200, 102.08);
  tick('lighter', futureMono + 350, 102.05);
  tick('entropy', futureMono + 300, 102.05);
  const wView = tracker.watcherView({ enabled: true, status: 'running', createdAt: wall0, updatedAt: wall0 }, wall0 + futureMono + 400, futureMono + 400);
  assert.equal(wView.recentEventCount, 1, '30 分钟滑窗外的旧事件应被淘汰');
  assert.equal(wView.recentSummary.find(r => r.leadSource === 'binance_perp')!.events, 0);
});

test('lead-store.ts：WITHOUT ROWID 建表、run 收口、7 天分批清理、L202 乐观锁与损坏库降级', () => withTempDir('tp-lead-store-', dir => {
    const dbFile = path.join(dir, LEAD_DB_FILE);
    const store = openLeadStore(dbFile);
    const tbl = store.db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'lead_grid'").get() as { sql: string };
    assert.match(tbl.sql, /WITHOUT ROWID/);
    const idxNames = (store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('lead_events_run', 'lead_grid_run')").all() as { name: string }[]).map(r => r.name);
    assert.deepEqual(idxNames.sort(), ['lead_events_run', 'lead_grid_run'], '应建好 run_id 清理索引');

    const cfg = readLeadWatcherConfig({ symbol: 'NVDA', leads: { binance_perp: 'NVDAUSDT' }, targets: { lighter: 'NVDA' } });
    const now = 1_700_000_000_000;
    store.upsertWatcher(cfg, true, now);
    assert.equal(store.setWatcherEnabled('NVDA', false, now - 1, now + 1), false, '旧 updatedAt 应被 L202 拒绝');
    assert.equal(store.deleteWatcher('NVDA', now - 1), false, '旧 updatedAt 删除应被拒绝');
    assert.equal(store.setWatcherEnabled('NVDA', false, now, now + 1), true);

    // startRun 自动收口历史未关闭 run
    const run1 = store.startRun('NVDA', now - 10_000_000, cfg);
    const oldAt = now - (LEAD_RETENTION_DAYS + 1) * 86_400_000;
    const recentAt = now - 60_000;
    const oldGrid: PersistLeadGrid[] = Array.from({ length: 12 }, (_, i) => ({
      symbol: 'NVDA', at: oldAt + i * 100, source: 'binance_perp', runId: run1, gridIdx: i, segId: 1, mid: 180 + i * 0.01,
    }));
    const oldEvents: PersistLeadEvent[] = Array.from({ length: 6 }, (_, i) => ({
      symbol: 'NVDA', runId: run1, leadSource: 'binance_perp', at: oldAt + i * 1_000, direction: 1,
      baseMid: 180, triggerMid: 180.1, moveBps: 5.5, thresholdBps: 3, followBps: 1.5,
      venues: { lighter: { status: 'followed', lagMs: 200, maxMoveBps: 4 } },
    }));
    store.flushBatch(oldEvents, oldGrid);

    const run2 = store.startRun('NVDA', recentAt, cfg);
    const run1Row = store.db.prepare('SELECT ended_at AS endedAt FROM lead_runs WHERE id = ?').get(run1) as { endedAt: number | null };
    assert.ok(run1Row.endedAt !== null, '新起 run 时历史未收口 run 应自动关闭');

    store.flushBatch(
      [{ symbol: 'NVDA', runId: run2, leadSource: 'binance_perp', at: recentAt, direction: 1, baseMid: 181, triggerMid: 181.1, moveBps: 5.5, thresholdBps: 3, followBps: 1.5, venues: { lighter: { status: 'followed', lagMs: 180, maxMoveBps: 3.5 } } }],
      [{ symbol: 'NVDA', at: recentAt, source: 'binance_perp', runId: run2, gridIdx: 0, segId: 1, mid: 181 }],
    );

    const cutoff = now - LEAD_RETENTION_DAYS * 86_400_000;
    const step1 = store.pruneBatch(cutoff, 5);
    assert.equal(step1.more, true);
    let safety = 0;
    while (safety++ < 10) {
      const next = store.pruneBatch(cutoff, 5);
      if (!next.more) break;
    }
    const sum = store.summary();
    assert.equal(sum.totalEvents, 1);
    assert.equal(sum.totalGridPoints, 1);
    const oldRunGone = store.db.prepare('SELECT COUNT(*) AS cnt FROM lead_runs WHERE id = ?').get(run1) as { cnt: number };
    assert.equal(oldRunGone.cnt, 0, '无残余数据的过期 run 记录也应清理');

    // clearData 按标的隔离清除
    const btcCfg = readLeadWatcherConfig({ symbol: 'BTC', leads: { binance_perp: 'BTCUSDT' }, targets: { lighter: 'BTC' } });
    const runBtc = store.startRun('BTC', recentAt, btcCfg);
    store.flushBatch(
      [{ symbol: 'BTC', runId: runBtc, leadSource: 'binance_perp', at: recentAt, direction: 1, baseMid: 98000, triggerMid: 98060, moveBps: 6, thresholdBps: 3, followBps: 1.5, venues: { lighter: { status: 'followed', lagMs: 150, maxMoveBps: 4 } } }],
      [],
    );
    store.clearData('BTC');
    assert.equal(store.summary().totalEvents, 1, '仅清空 BTC 不应误删 NVDA');
    store.clearData();
    assert.equal(store.summary().totalEvents, 0);
    store.close();

    // 损坏数据库文件应触发 createLeadTester 优雅降级而非崩溃
    const corruptFile = path.join(dir, 'corrupt.sqlite');
    writeFileSync(corruptFile, 'not-a-valid-sqlite-database-header');
    const tester = createLeadTester({
      leadStoreFile: corruptFile,
      fetchImpl: (async () => Response.json({})) as unknown as typeof fetch,
      connect: () => new MockSocket(),
      now: () => now,
      monoNow: () => 0,
      log: () => {},
      dexMarkets: () => ({ lighter: [], rh: [], entropy: [] }),
    });
    const degraded = tester.view();
    assert.ok(degraded.storage.error, '损坏数据库应暴露 storage.error 且不阻断 view()');
    assert.throws(() => tester.addWatcher(cfg), e => e instanceof LeadError && e.status === 503 && e.code === 'storage_unavailable');
    tester.close();
}));

test('lead-worker.ts：真实只读 Worker 离线分析、Leaderboard/vsBinancePerpMs、6h 互相关截断、跨段/断线隔离与 429 互斥', () => withTempDir('tp-lead-worker-', async dir => {
  let tester: ReturnType<typeof createLeadTester> | undefined;
  try {
    const dbFile = path.join(dir, LEAD_DB_FILE);
    const store = openLeadStore(dbFile);
    const cfg = readLeadWatcherConfig({
      symbol: 'NVDA',
      leads: { binance_equity: 'NVDA', binance_perp: 'NVDAUSDT' },
      targets: { lighter: 'NVDA', entropy: 'NVDA' },
    });
    const now = 1_700_100_000_000;
    store.upsertWatcher(cfg, false, now - 10 * 3_600_000);

    // Run 1（已结束且带跨段价格跳变）：不得把断线/已结束点向后续时刻填充
    const run1 = store.startRun('NVDA', now - 120_000, cfg);
    const grid1: PersistLeadGrid[] = [
      { symbol: 'NVDA', at: now - 120_000, source: 'binance_perp', runId: run1, gridIdx: 0, segId: 1, mid: 150 },
      { symbol: 'NVDA', at: now - 115_000, source: 'binance_perp', runId: run1, gridIdx: 50, segId: 2, mid: null },
      { symbol: 'NVDA', at: now - 120_000, source: 'lighter', runId: run1, gridIdx: 0, segId: 1, mid: 150 },
      { symbol: 'NVDA', at: now - 115_000, source: 'lighter', runId: run1, gridIdx: 50, segId: 2, mid: null },
    ];
    store.flushBatch([], grid1);
    store.endRun(run1, now - 110_000);

    // Run 2：最近 25 秒生成清晰的领先序列：
    // binance_equity 比 binance_perp 快 +100ms（1格）；entropy 滞后 binance_perp 100ms；lighter 滞后 300ms
    const run2 = store.startRun('NVDA', now - 40_000, cfg);
    const grid2: PersistLeadGrid[] = [];
    const origin = Math.floor((now - 25_000) / LEAD_GRID_STEP_MS) * LEAD_GRID_STEP_MS;
    const priceAt = (tMs: number): number => 180 * (1 + Math.sin((tMs - origin) / 1_200) * 0.002 + ((tMs - origin) % 5_000 < 2_500 ? 0.0008 : -0.0008));
    for (let idx = 0; idx <= 200; idx++) {
      const t = origin + idx * LEAD_GRID_STEP_MS;
      grid2.push(
        { symbol: 'NVDA', at: t, source: 'binance_equity', runId: run2, gridIdx: idx, segId: 1, mid: Number(priceAt(t + 100).toFixed(5)) },
        { symbol: 'NVDA', at: t, source: 'binance_perp', runId: run2, gridIdx: idx, segId: 1, mid: Number(priceAt(t).toFixed(5)) },
        { symbol: 'NVDA', at: t, source: 'entropy', runId: run2, gridIdx: idx, segId: 1, mid: Number(priceAt(t - 100).toFixed(5)) },
        { symbol: 'NVDA', at: t, source: 'lighter', runId: run2, gridIdx: idx, segId: 1, mid: Number(priceAt(t - 300).toFixed(5)) },
      );
    }
    const events2: PersistLeadEvent[] = [
      {
        symbol: 'NVDA', runId: run2, leadSource: 'binance_equity', at: now - 8 * 3_600_000, direction: 1,
        baseMid: 180, triggerMid: 180.1, moveBps: 5.5, thresholdBps: 3, followBps: 1.5,
        venues: { entropy: { status: 'followed', lagMs: 200, maxMoveBps: 5 }, lighter: { status: 'followed', lagMs: 400, maxMoveBps: 4.5 } },
      },
      {
        symbol: 'NVDA', runId: run2, leadSource: 'binance_perp', at: now - 8 * 3_600_000 + 30_000, direction: 1,
        baseMid: 180, triggerMid: 180.1, moveBps: 5.5, thresholdBps: 3, followBps: 1.5,
        venues: { entropy: { status: 'followed', lagMs: 100, maxMoveBps: 5 }, lighter: { status: 'followed', lagMs: 300, maxMoveBps: 4.5 } },
      },
    ];
    store.flushBatch(events2, grid2);
    store.endRun(run2, origin + 20_100);

    // 验证直调 analyzeLeadDatabase 对纯空事件排序不会出现 NaN / 顺序混乱
    const emptyEventsRes = analyzeLeadDatabase(store.db, { file: dbFile, symbol: 'UNKNOWN', leadSource: null, from: now - 3_600_000, to: now });
    assert.equal(emptyEventsRes.eventCount, 0);
    store.close();

    // 通过 createLeadTester 真实启动 node:worker_threads Worker 进行分析，并检验并发 429 互斥
    tester = createLeadTester({
      leadStoreFile: dbFile,
      fetchImpl: (async () => Response.json({})) as unknown as typeof fetch,
      connect: () => new MockSocket(),
      now: () => now,
      monoNow: () => 0,
      log: () => {},
      dexMarkets: () => ({ lighter: [], rh: [], entropy: [] }),
    });

    const p1 = tester.analyze({ symbol: 'NVDA', hours: 24 });
    await assert.rejects(() => tester!.analyze({ symbol: 'NVDA', hours: 6 }), e => e instanceof LeadError && e.status === 429 && e.code === 'lead_analyze_busy');
    const res = await p1;

    assert.equal(res.symbol, 'NVDA');
    assert.equal(res.xcorrTruncated, true, '24h 查询应将网格互相关窗口截断至近 6 小时');
    assert.equal(res.leaderboard.length, 2);
    assert.equal(res.leaderboard[0]!.leadSource, 'binance_equity', '综合最快的 BN 美股应排在首位');
    assert.equal(res.leaderboard[0]!.vsBinancePerpMs, 100, 'vsBinancePerpMs 应精确识别快 Binance 合约 +100 ms');
    assert.equal(res.leaderboard[1]!.leadSource, 'binance_perp');
    assert.equal(res.leaderboard[1]!.vsBinancePerpMs, 0);
    const ltStats = res.venues.find(v => v.venue === 'lighter')!;
    assert.equal(ltStats.xcorr?.peakLagMs, 400, '主基准为 BN 美股时，Lighter 互相关峰值应约为 +400 ms');
    assert.ok(res.buckets.length >= 1 && res.series.length >= 2);

    // 验证静默锚点最大总外推严格 <= 60s（不延续到 120s）
    const capStore = openLeadStore(dbFile);
    try {
      const capCfg = readLeadWatcherConfig({ symbol: 'TESTCAP', leads: { binance_perp: 'TESTUSDT' }, targets: { lighter: 'TEST' } });
      const capRun = capStore.startRun('TESTCAP', now - 200_000, capCfg);
      const capTracker = new LeadTracker({
        symbol: 'TESTCAP', runId: capRun, config: capCfg, startedAt: now - 200_000, startMono: 0,
        onGridPoint: pt => capStore.flushBatch([], [pt]),
      });
      capTracker.setConnected('binance_perp', true, 0, now - 200_000);
      capTracker.onTick('binance_perp', { monoMs: 0, wallMs: now - 200_000, bid: 100, ask: 100.1, mid: 100.05, exchangeMs: null });
      capTracker.setConnected('lighter', true, 0, now - 200_000);
      capTracker.onTick('lighter', { monoMs: 0, wallMs: now - 200_000, bid: 100, ask: 100.1, mid: 100.05, exchangeMs: null });
      capTracker.tickTimeouts(40_000);
      capTracker.tickTimeouts(80_000);
      const capRes = analyzeLeadDatabase(capStore.db, { file: dbFile, symbol: 'TESTCAP', leadSource: null, from: now - 200_000, to: now - 50_000 });
      const lastValidAt = Math.max(...capRes.series.filter(p => p.values.binance_perp !== null).map(p => p.t));
      assert.ok(lastValidAt <= now - 200_000 + 60_500, `静默总外推不应超过 60s（lastValidOffset=${lastValidAt - (now - 200_000)}ms）`);
    } finally {
      capStore.close();
    }

    // 验证 analyzeTimeoutMs 超时返回 504 且 close() 拦截后续调用返回 503
    const timeoutTester = createLeadTester({
      leadStoreFile: dbFile,
      analyzeTimeoutMs: 1,
      fetchImpl: (async () => Response.json({})) as unknown as typeof fetch,
      connect: () => new MockSocket(),
      now: () => now,
      monoNow: () => 0,
      log: () => {},
      dexMarkets: () => ({ lighter: [], rh: [], entropy: [] }),
    });
    try {
      await assert.rejects(
        () => timeoutTester.analyze({ symbol: 'NVDA', hours: 6 }),
        e => e instanceof LeadError && e.status === 504 && e.code === 'analyze_timeout',
      );
    } finally {
      timeoutTester.close();
    }
    assert.throws(() => timeoutTester.view(), e => e instanceof LeadError && e.status === 503 && e.code === 'unavailable');
    await assert.rejects(
      () => timeoutTester.analyze({ symbol: 'NVDA', hours: 6 }),
      e => e instanceof LeadError && e.status === 503 && e.code === 'unavailable',
    );
  } finally {
    tester?.close();
  }
}));

test('写库错误隔离与退避：startRun / flush 失败不被 summary() 清零，且 30s 内不重复刷日志', () => withTempDir('tp-lead-writeerr-', dir => {
  let tester: ReturnType<typeof createLeadTester> | undefined;
  try {
    const dbFile = path.join(dir, LEAD_DB_FILE);
    let wall = 1_700_300_000_000;
    const logs: string[] = [];
    const sockets: MockSocket[] = [];
    const cfg = readLeadWatcherConfig({ symbol: 'NVDA', leads: { binance_perp: 'NVDAUSDT' }, targets: { lighter: 'NVDA' } });

    const prep = openLeadStore(dbFile);
    prep.upsertWatcher(cfg, true, wall);
    prep.db.exec("CREATE TRIGGER fail_run BEFORE INSERT ON lead_runs BEGIN SELECT RAISE(ABORT, 'disk full'); END;");
    prep.close();

    tester = createLeadTester({
      leadStoreFile: dbFile,
      fetchImpl: (async () => Response.json({})) as unknown as typeof fetch,
      connect: url => { const s = new MockSocket(url); sockets.push(s); return s; },
      now: () => wall,
      monoNow: () => wall - 1_700_300_000_000,
      log: line => logs.push(line),
      dexMarkets: () => ({ lighter: [spec('lighter', 'NVDA', 110)], rh: [], entropy: [] }),
    });

    // 初次 view() 触发 startRuntime -> 触及 fail_run：写错应保留且 watcher 显示写库退避提示
    const v1 = tester.view();
    assert.match(v1.storage.error ?? '', /disk full/);
    assert.match(v1.watchers[0]!.streams[0]!.lastError ?? '', /写库失败/);
    assert.equal(logs.length, 1);

    // 冷却期内多次维护不触发重复日志
    wall += 5_000;
    tester.tickMaintenance();
    wall += 5_000;
    tester.tickMaintenance();
    assert.equal(logs.length, 1, '写库失败冷却期内不应每秒重复写日志');

    tester.close();
    tester = undefined;

    // 去掉 fail_run、改用 fail_events 检验 flushBatch 失败后即使 35s 刷新 summary() 仍保留 lastWriteError
    const prep2 = openLeadStore(dbFile);
    prep2.db.exec('DROP TRIGGER fail_run;');
    prep2.db.exec("CREATE TRIGGER fail_events BEFORE INSERT ON lead_events BEGIN SELECT RAISE(ABORT, 'readonly events'); END;");
    prep2.close();

    const sockets2: MockSocket[] = [];
    tester = createLeadTester({
      leadStoreFile: dbFile,
      fetchImpl: (async () => Response.json({})) as unknown as typeof fetch,
      connect: url => { const s = new MockSocket(url); sockets2.push(s); return s; },
      now: () => wall,
      monoNow: () => wall - 1_700_300_000_000,
      log: line => logs.push(line),
      dexMarkets: () => ({ lighter: [spec('lighter', 'NVDA', 110)], rh: [], entropy: [] }),
    });
    for (const s of sockets2) s.open();
    sockets2[0]!.push({ e: 'bookTicker', s: 'NVDAUSDT', b: '180.00', B: '1', a: '180.02', A: '1' });
    sockets2[1]!.push({ type: 'subscribed/order_book', channel: 'order_book:110', order_book: { code: 0, nonce: 1, bids: [{ price: '180.00', size: '5' }], asks: [{ price: '180.02', size: '5' }] } });
    wall += 400;
    sockets2[0]!.push({ e: 'bookTicker', s: 'NVDAUSDT', b: '180.12', B: '1', a: '180.14', A: '1' });
    wall += 200;
    sockets2[1]!.push({ type: 'update/order_book', channel: 'order_book:110', order_book: { begin_nonce: 1, nonce: 2, bids: [{ price: '180.00', size: '0' }, { price: '180.12', size: '5' }], asks: [{ price: '180.02', size: '0' }, { price: '180.14', size: '5' }] } });
    tester.tickMaintenance();
    const afterWriteErr = tester.view();
    assert.match(afterWriteErr.storage.error ?? '', /readonly events/);
    // 推进 35s 让 STORAGE_SUMMARY_TTL_MS 过期并重新执行只读 summary()
    wall += 35_000;
    const afterSummaryRefresh = tester.view();
    assert.match(afterSummaryRefresh.storage.error ?? '', /readonly events/, '只读 summary() 刷新不得抹掉未恢复的写库错误');
  } finally {
    tester?.close();
  }
}));

test('DEX 服务路由与引擎全生命周期：3 标的上限制约、L202 冲突、L054 查前刷盘与重启恢复', () => withTempDir('tp-dex-lead-', async dir => {
  let holder: ReturnType<typeof openVarLighter> | undefined;
  let holder2: ReturnType<typeof openVarLighter> | undefined;
  try {
    let wall = 1_700_200_000_000;
    const sockets: MockSocket[] = [];
    let allowDexCatalog = true;

    const fetchImpl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes('fapi.binance.com')) {
        return Response.json({
          symbols: ['NVDA', 'BTC', 'ETH', 'SOL'].map(s => ({
            symbol: `${s}USDT`, baseAsset: s, quoteAsset: 'USDT', marginAsset: 'USDT', contractType: s === 'NVDA' ? 'TRADIFI_PERPETUAL' : 'PERPETUAL', status: 'TRADING',
          })),
        });
      }
      if (url.includes('data-api.binance.vision')) {
        return Response.json(['BTC', 'ETH', 'SOL'].map(s => ({ symbol: `${s}USDT`, bidPrice: '100', askPrice: '101' })));
      }
      if (url.includes('okx.com')) {
        return Response.json({ code: '0', data: ['NVDA', 'BTC', 'ETH', 'SOL'].map(s => ({ instType: 'SWAP', state: 'live', settleCcy: 'USDT', instId: `${s}-USDT-SWAP` })) });
      }
      if (url.includes('bybit.com')) {
        return Response.json({ retCode: 0, result: { list: ['BTC', 'ETH', 'SOL'].map(s => ({ symbol: `${s}USDT`, baseCoin: s, quoteCoin: 'USDT', contractType: 'LinearPerpetual', status: 'Trading' })) } });
      }
      if (url.includes('coinbase.com')) {
        return Response.json(['BTC', 'ETH', 'SOL'].map(s => ({ id: `${s}-USD`, base_currency: s, quote_currency: 'USD', status: 'online' })));
      }
      if (url.includes('hyperliquid')) {
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) as { dex?: string } : {};
        if (body.dex === 'xyz') {
          return Response.json([{ universe: [{ name: 'xyz:NVDA' }], collateralToken: 0 }, [{ markPx: '180' }]]);
        }
        return Response.json([{ universe: [{ name: 'io:NVDA', szDecimals: 2 }], collateralToken: 0 }, [{ markPx: '180', oraclePx: '180', funding: '0' }]]);
      }
      if (url.includes('orderBookDetails')) {
        if (!allowDexCatalog) return Response.json({ code: 200, order_book_details: [] });
        return Response.json({
          code: 200,
          order_book_details: [
            { symbol: 'NVDA', market_id: 110, market_type: 'perp', status: 'active', size_decimals: 2, price_decimals: 2, min_base_amount: '0.1', min_quote_amount: '10', taker_fee: '0', maker_fee: '0', mark_price: '180' },
            { symbol: 'BTC', market_id: 1, market_type: 'perp', status: 'active', size_decimals: 4, price_decimals: 1, min_base_amount: '0.001', min_quote_amount: '10', taker_fee: '0', maker_fee: '0', mark_price: '98000' },
            { symbol: 'ETH', market_id: 2, market_type: 'perp', status: 'active', size_decimals: 3, price_decimals: 2, min_base_amount: '0.01', min_quote_amount: '10', taker_fee: '0', maker_fee: '0', mark_price: '3600' },
            { symbol: 'SOL', market_id: 3, market_type: 'perp', status: 'active', size_decimals: 2, price_decimals: 2, min_base_amount: '0.1', min_quote_amount: '10', taker_fee: '0', maker_fee: '0', mark_price: '180' },
          ],
        });
      }
      return Response.json({ listings: [] });
    };

    holder = openVarLighter(dir, {
      fetchImpl: fetchImpl as typeof fetch,
      connect: url => { const s = new MockSocket(url); sockets.push(s); return s; },
      now: () => wall,
      monoNow: () => wall - 1_700_200_000_000,
    }, () => {});
    const engine = holder.engine!;
    await engine.refreshCatalog(AbortSignal.timeout(5_000), 'lighter');
    const views = varLighterViews(holder);
    const forward = localDexForward(views, () => {});

    // 刷新 6 个参考源目录并构建候选
    const catRes = await forward.page({ method: 'POST', path: 'lead/catalog', query: [] });
    assert.equal(catRes.status, 200);
    const lead0 = catRes.body as LeadView;
    assert.ok(lead0.candidates.some(c => c.symbol === 'NVDA' && c.leads.binance_equity === 'NVDA' && c.leads.hl_xyz === 'xyz:NVDA'));

    // 未知 DEX 标的拒绝 400
    const badTarget = await forward.page({
      method: 'POST', path: 'lead/watchers/add', query: [],
      body: { symbol: 'NVDA', leads: { binance_perp: 'NVDAUSDT' }, targets: { lighter: 'UNKNOWN' } },
    });
    assert.equal(badTarget.status, 400);

    // 添加第 1 个常驻标的 NVDA（binance_equity + binance_perp -> lighter）
    const addNvda = await forward.page({
      method: 'POST', path: 'lead/watchers/add', query: [],
      body: { symbol: 'NVDA', leads: { binance_equity: 'NVDA', binance_perp: 'NVDAUSDT' }, targets: { lighter: 'NVDA' } },
    });
    assert.equal(addNvda.status, 200);
    const nvdaView = (addNvda.body as LeadView).watchers[0]!;
    assert.equal(nvdaView.status, 'running');
    assert.equal(sockets.length, 3);
    for (const s of sockets) s.open();

    // 重复添加 409
    const dup = await forward.page({
      method: 'POST', path: 'lead/watchers/add', query: [],
      body: { symbol: 'NVDA', leads: { binance_perp: 'NVDAUSDT' }, targets: { lighter: 'NVDA' } },
    });
    assert.equal(dup.status, 409);
    assert.equal((dup.body as { code: string }).code, 'duplicate_watcher');

    // 推送行情并在不满 1s 定时器时直接调用 lead/analyze 验证 L054 pre-analyze 刷盘
    const eqSock = sockets.find(s => s.url.includes('nbstream.binance.com'))!;
    const perpSock = sockets.find(s => s.url.includes('fstream.binance.com'))!;
    const ltSock = sockets.find(s => !s.url.includes('binance.com'))!;
    eqSock.push({ e: 'quote', s: 'NVDA', bp: '180.00', ap: '180.02' });
    perpSock.push({ e: 'bookTicker', s: 'NVDAUSDT', b: '180.00', B: '1', a: '180.02', A: '1' });
    ltSock.push({ type: 'subscribed/order_book', channel: 'order_book:110', order_book: { code: 0, nonce: 1, bids: [{ price: '180.00', size: '5' }], asks: [{ price: '180.02', size: '5' }] } });
    wall += 500;
    eqSock.push({ e: 'quote', s: 'NVDA', bp: '180.10', ap: '180.12' });
    wall += 100;
    perpSock.push({ e: 'bookTicker', s: 'NVDAUSDT', b: '180.10', B: '1', a: '180.12', A: '1' });
    wall += 150;
    ltSock.push({ type: 'update/order_book', channel: 'order_book:110', order_book: { begin_nonce: 1, nonce: 2, bids: [{ price: '180.00', size: '0' }, { price: '180.10', size: '5' }], asks: [{ price: '180.02', size: '0' }, { price: '180.12', size: '5' }] } });

    const analyzeRes = await forward.page({ method: 'POST', path: 'lead/analyze', query: [], body: { symbol: 'NVDA', hours: 1 } });
    assert.equal(analyzeRes.status, 200);
    const analyzed = analyzeRes.body as LeadAnalyzeView;
    assert.equal(analyzed.eventCount, 1, 'L054: lead/analyze 应在调用前刷盘，刚结算未满 1s 的事件立即可查');
    assert.equal(analyzed.leaderboard[0]!.leadSource, 'binance_equity');

    // Source times are synthetic microseconds. The independent wall clock below controls receipt time.
    const target = async () => ((await forward.page({ method: 'GET', path: 'lead', query: [] })).body as LeadView)
      .watchers.find(w => w.symbol === 'NVDA')!.streams.find(s => s.source === 'lighter')!;
    const sourceUs = wall * 1_000;
    ltSock.push({ type: 'update/ticker', channel: 'ticker:110', ticker: { last_updated_at: sourceUs, b: { price: '180.11' }, a: { price: '180.13' } } });
    const ahead = await target();
    wall += 1_000;
    ltSock.push({ type: 'update/order_book', channel: 'order_book:110', order_book: { begin_nonce: 2, nonce: 3, last_updated_at: sourceUs - 500, bids: [], asks: [] } });
    ltSock.push({ type: 'ping' });
    assert.deepEqual([(await target()).bid, (await target()).lastTickAt], [180.11, ahead.lastTickAt]);
    wall++;
    ltSock.push({ type: 'update/order_book', channel: 'order_book:110', order_book: { begin_nonce: 9, nonce: 10, last_updated_at: sourceUs + 200, bids: [], asks: [] } });
    ltSock.push({ type: 'ping' });
    assert.equal((await target()).lastTickAt, ahead.lastTickAt, '缺口后的旧盘口和 ping 都不能造出新价格');
    ltSock.push({ type: 'subscribed/order_book', channel: 'order_book:110', order_book: { code: 0, nonce: 20, last_updated_at: sourceUs + 1000, bids: [{ price: '180.10', size: '5' }], asks: [{ price: '180.12', size: '5' }] } });
    const recovered = await target();
    assert.deepEqual([recovered.bid, recovered.ask, recovered.lastTickAt], [180.10, 180.12, wall]);

    // 再加第 2、第 3 个常驻标的并检验第 4 个超出上限 409
    assert.equal(LEAD_MAX_WATCHERS, 3);
    assert.equal((await forward.page({ method: 'POST', path: 'lead/watchers/add', query: [], body: { symbol: 'BTC', leads: { binance_perp: 'BTCUSDT' }, targets: { lighter: 'BTC' } } })).status, 200);
    assert.equal((await forward.page({ method: 'POST', path: 'lead/watchers/add', query: [], body: { symbol: 'ETH', leads: { binance_perp: 'ETHUSDT' }, targets: { lighter: 'ETH' } } })).status, 200);
    const overMax = await forward.page({ method: 'POST', path: 'lead/watchers/add', query: [], body: { symbol: 'SOL', leads: { binance_perp: 'SOLUSDT' }, targets: { lighter: 'SOL' } } });
    assert.equal(overMax.status, 409);
    assert.equal((overMax.body as { code: string }).code, 'max_watchers');

    // L202：过期 updatedAt toggle 返回 409；正确 updatedAt 暂停与恢复
    const curState = (await forward.page({ method: 'GET', path: 'lead', query: [] })).body as LeadView;
    const btcWatcher = curState.watchers.find(w => w.symbol === 'BTC')!;
    const staleToggle = await forward.page({
      method: 'POST', path: 'lead/watchers/toggle', query: [],
      body: { symbol: 'BTC', enabled: false, updatedAt: btcWatcher.updatedAt - 1 },
    });
    assert.equal(staleToggle.status, 409);
    const pausedRes = await forward.page({
      method: 'POST', path: 'lead/watchers/toggle', query: [],
      body: { symbol: 'BTC', enabled: false, updatedAt: btcWatcher.updatedAt },
    });
    assert.equal(pausedRes.status, 200);
    assert.equal((pausedRes.body as LeadView).watchers.find(w => w.symbol === 'BTC')!.status, 'paused');

    const ethWatcher = (pausedRes.body as LeadView).watchers.find(w => w.symbol === 'ETH')!;
    const openEthBeforeConflict = sockets.filter(s => !s.closed).length;
    const staleRemove = await forward.page({
      method: 'POST', path: 'lead/watchers/remove', query: [],
      body: { symbol: 'ETH', updatedAt: ethWatcher.updatedAt - 1 },
    });
    assert.equal(staleRemove.status, 409, '过期 updatedAt 移除应拦截并返回 409');
    assert.equal(sockets.filter(s => !s.closed).length, openEthBeforeConflict, '409 移除失败不应误停 ETH 在连流');
    const removedRes = await forward.page({
      method: 'POST', path: 'lead/watchers/remove', query: [],
      body: { symbol: 'ETH', updatedAt: ethWatcher.updatedAt },
    });
    assert.equal(removedRes.status, 200);
    assert.equal((removedRes.body as LeadView).watchers.length, 2);

    engine.close();
    holder.engine = null;
    assert.ok(sockets.every(s => s.closed), '停服应关闭全部常驻 WS 连接');

    // 重启恢复：先在无 DEX 目录时处于 waiting_catalog，同步目录后自动拉起并创建新 runId
    allowDexCatalog = false;
    const sockets2: MockSocket[] = [];
    holder2 = openVarLighter(dir, {
      fetchImpl: fetchImpl as typeof fetch,
      connect: url => { const s = new MockSocket(url); sockets2.push(s); return s; },
      now: () => wall,
      monoNow: () => wall - 1_700_200_000_000,
    }, () => {});
    const engine2 = holder2.engine!;
    const forward2 = localDexForward(varLighterViews(holder2), () => {});
    const beforeCat = (await forward2.page({ method: 'GET', path: 'lead', query: [] })).body as LeadView;
    assert.equal(beforeCat.watchers.find(w => w.symbol === 'NVDA')!.status, 'waiting_catalog');
    assert.equal(beforeCat.watchers.find(w => w.symbol === 'BTC')!.status, 'paused');
    assert.equal(sockets2.length, 0);

    allowDexCatalog = true;
    await engine2.refreshCatalog(AbortSignal.timeout(5_000), 'lighter');
    const afterCat = (await forward2.page({ method: 'GET', path: 'lead', query: [] })).body as LeadView;
    assert.equal(afterCat.watchers.find(w => w.symbol === 'NVDA')!.status, 'running');
    assert.ok(sockets2.length >= 3, '目录同步后 waiting_catalog 的常驻标的应自动恢复拉流');

    const cleared = await forward2.page({ method: 'POST', path: 'lead/clear', query: [], body: {} });
    assert.equal(cleared.status, 200);
    assert.equal((cleared.body as LeadView).storage.totalEvents, 0);

    engine2.close();
    holder2.engine = null;

    // 停服后所有 lead_runs.ended_at 均应已关闭
    const checkDb = new DatabaseSync(path.join(dir, LEAD_DB_FILE), { readOnly: true });
    try {
      const openRuns = checkDb.prepare('SELECT COUNT(*) AS cnt FROM lead_runs WHERE ended_at IS NULL').get() as { cnt: number };
      assert.equal(openRuns.cnt, 0, '停服后 lead_runs 不应遗留未闭合的 ended_at IS NULL');
    } finally {
      checkDb.close();
    }
  } finally {
    holder?.engine?.close();
    holder2?.engine?.close();
  }
}));

test('领先测速只读 MCP 接口：compact=1 略去全量目录并跳过冷启动拉取；GET lead/analyze 支持参数校验与裁剪', () => withTempDir('tp-dex-lead-mcp-', async dir => {
  let holder: ReturnType<typeof openVarLighter> | undefined;
  try {
    let wall = 1_700_300_000_000;
    const sockets: MockSocket[] = [];
    let catalogFetches = 0;

    const fetchImpl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes('fapi.binance.com') || url.includes('data-api.binance.vision') || url.includes('okx.com') || url.includes('bybit.com') || url.includes('coinbase.com')) {
        catalogFetches++;
        return Response.json({ symbols: [], code: '0', data: [], retCode: 0, result: { list: [] } });
      }
      if (url.includes('hyperliquid')) {
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) as { dex?: string } : {};
        if (body.dex === 'xyz') {
          catalogFetches++;
          return Response.json([{ universe: [], collateralToken: 0 }, []]);
        }
        return Response.json([{ universe: [{ name: 'io:NVDA', szDecimals: 2 }], collateralToken: 0 }, [{ markPx: '180' }]]);
      }
      if (url.includes('orderBookDetails')) {
        return Response.json({
          code: 200,
          order_book_details: [{ symbol: 'NVDA', market_id: 110, market_type: 'perp', status: 'active', size_decimals: 2, price_decimals: 2, min_base_amount: '0.1', min_quote_amount: '10', taker_fee: '0', maker_fee: '0', mark_price: '180' }],
        });
      }
      return Response.json({ listings: [] });
    };

    holder = openVarLighter(dir, {
      fetchImpl: fetchImpl as typeof fetch,
      connect: url => { const s = new MockSocket(url); sockets.push(s); return s; },
      now: () => wall,
      monoNow: () => wall - 1_700_300_000_000,
    }, () => {});
    const engine = holder.engine!;
    await engine.refreshCatalog(AbortSignal.timeout(5_000), 'lighter');
    const views = varLighterViews(holder);
    const forward = localDexForward(views, () => {});

    // 未调 lead 前先用 compact=1 请求：不应触发冷启动参考目录外部请求
    const compactBefore = await forward.page({ method: 'GET', path: 'lead', query: [['compact', '1']] });
    assert.equal(compactBefore.status, 200);
    assert.equal(catalogFetches, 0, 'compact=1 不得触发参考源目录网络拉取');
    const compactView = compactBefore.body as LeadView;
    assert.deepEqual(compactView.candidates, []);
    assert.deepEqual(compactView.dexCatalogs, { lighter: [], rh: [], entropy: [] });
    for (const src of Object.values(compactView.catalog.contracts)) assert.deepEqual(src, []);

    // noFetch=true 时即使 compact=0（展开目录视图），也绝不得触发任何参考源目录网络拉取
    const noFetchExpand = await forward.page({ method: 'GET', path: 'lead', query: [['compact', '0']], noFetch: true });
    assert.equal(noFetchExpand.status, 200);
    assert.equal(catalogFetches, 0, 'noFetch=true 时 compact=0 不得触发参考源目录网络拉取');

    // 页面会话（不带 noFetch）且 compact=0 时按需拉取参考源目录
    const sessionExpand = await forward.page({ method: 'GET', path: 'lead', query: [['compact', '0']] });
    assert.equal(sessionExpand.status, 200);
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.ok(catalogFetches >= 1, '非 noFetch 的 compact=0 应照常触发目录拉取');

    const badCompact = await forward.page({ method: 'GET', path: 'lead', query: [['compact', '2']] });
    assert.equal(badCompact.status, 400);
    const unknownParam = await forward.page({ method: 'GET', path: 'lead', query: [['foo', '1']] });
    assert.equal(unknownParam.status, 400);

    // 写入 1 个 watcher 与 3 笔按时间递增（analyze 返回 newest-first）的事件并校验 events/series 裁剪
    await forward.page({
      method: 'POST',
      path: 'lead/watchers/add',
      query: [],
      body: { symbol: 'NVDA', leads: { binance_perp: 'NVDAUSDT' }, targets: { lighter: 'NVDA' }, thresholdBps: 3, cooldownMs: 500 },
    });
    for (const s of sockets) s.open();
    const perpSock = sockets.find(s => s.url.includes('fstream.binance.com'))!;
    const ltSock = sockets.find(s => !s.url.includes('binance.com'))!;
    perpSock.push({ e: 'bookTicker', s: 'NVDAUSDT', b: '180.00', B: '1', a: '180.02', A: '1' });
    ltSock.push({ type: 'subscribed/order_book', channel: 'order_book:110', order_book: { code: 0, nonce: 1, bids: [{ price: '180.00', size: '5' }], asks: [{ price: '180.02', size: '5' }] } });
    let prevBid = '180.00';
    let prevAsk = '180.02';
    for (let i = 1; i <= 3; i++) {
      wall += 800;
      const p = (180 + i * 0.5).toFixed(2);
      const a = (180.02 + i * 0.5).toFixed(2);
      perpSock.push({ e: 'bookTicker', s: 'NVDAUSDT', b: p, B: '1', a, A: '1' });
      wall += 50;
      ltSock.push({
        type: 'update/order_book',
        channel: 'order_book:110',
        order_book: {
          begin_nonce: i,
          nonce: i + 1,
          bids: [{ price: prevBid, size: '0' }, { price: p, size: '5' }],
          asks: [{ price: prevAsk, size: '0' }, { price: a, size: '5' }],
        },
      });
      prevBid = p;
      prevAsk = a;
    }

    const analyzeGet = await forward.page({
      method: 'GET',
      path: 'lead/analyze',
      query: [['symbol', 'NVDA'], ['hours', '6'], ['events', '2'], ['series', '2']],
    });
    assert.equal(analyzeGet.status, 200);
    const analyzeBody = analyzeGet.body as LeadAnalyzeView;
    assert.equal(analyzeBody.eventCount, 3);
    assert.equal(analyzeBody.events.length, 2, '应截取最新的前 2 条（events 为 newest-first）');
    assert.ok(analyzeBody.events[0]!.at >= analyzeBody.events[1]!.at, '保留最新事件而非最旧事件');
    assert.ok(analyzeBody.series.length <= 2);

    for (const q of [
      [['symbol', 'NVDA'], ['hours', '6'], ['from', '0'], ['to', '1000']],
      [['symbol', 'NVDA'], ['events', '201']],
      [['symbol', 'NVDA'], ['series', '-1']],
      [['symbol', 'NVDA'], ['bad', '1']],
    ] as [string, string][][]) {
      assert.equal((await forward.page({ method: 'GET', path: 'lead/analyze', query: q })).status, 400, JSON.stringify(q));
    }
  } finally {
    holder?.engine?.close();
  }
}));

test('VarLighterLead 存储摘要 1s 刷盘不击穿 30s TTL（轻量增量 + 30s 校准）与 catalogVersion 协同', () => withTempDir('tp-lead-ttl-catver-', async dir => {
  let tester: ReturnType<typeof createLeadTester> | undefined;
  try {
    const dbFile = path.join(dir, LEAD_DB_FILE);
    let wall = 1_700_400_000_000;
    const sockets: MockSocket[] = [];
    let dexList = [spec('lighter', 'NVDA', 110, { mark: 180 })];
    let refPerp = ['NVDAUSDT'];

    const fetchImpl = async (input: string | URL | Request): Promise<Response> => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes('fapi.binance.com')) {
        return Response.json({
          symbols: refPerp.map(s => ({ symbol: s, baseAsset: s.replace('USDT', ''), quoteAsset: 'USDT', marginAsset: 'USDT', contractType: 'TRADIFI_PERPETUAL', status: 'TRADING' })),
        });
      }
      if (url.includes('data-api.binance.vision')) return Response.json([]);
      if (url.includes('okx.com')) return Response.json({ code: '0', data: [] });
      if (url.includes('bybit.com')) return Response.json({ retCode: 0, result: { list: [] } });
      if (url.includes('coinbase.com')) return Response.json([]);
      if (url.includes('hyperliquid')) return Response.json([{ universe: [], collateralToken: 0 }, []]);
      return Response.json({});
    };

    tester = createLeadTester({
      leadStoreFile: dbFile,
      fetchImpl: fetchImpl as typeof fetch,
      connect: url => { const s = new MockSocket(url); sockets.push(s); return s; },
      now: () => wall,
      monoNow: () => wall - 1_700_400_000_000,
      log: () => {},
      dexMarkets: () => ({ lighter: dexList, rh: [], entropy: [] }),
    });

    const initial = tester.view({ fetchCatalog: false });
    const ver0 = initial.catalogVersion;
    assert.equal(typeof ver0, 'number');

    // 仅 mark 价变动不触发 catalogVersion 递增；新增 DEX 标的后 compact=1 响应立即携带新版本号
    dexList = [spec('lighter', 'NVDA', 110, { mark: 181.25 })];
    assert.equal(tester.view({ compact: true }).catalogVersion, ver0, '仅 mark 价格变动不应引发目录全量重拉');
    dexList = [spec('lighter', 'NVDA', 110, { mark: 181.25 }), spec('lighter', 'BTC', 1, { mark: 98_000 })];
    const ver1 = tester.view({ compact: true }).catalogVersion!;
    assert.ok(ver1 > ver0!, 'DEX 目录符号变化须递增 catalogVersion');

    // 参考源目录刷新：有新增合同时递增，同符号重复刷新不变
    const refreshed1 = await tester.refreshCatalog();
    const ver2 = refreshed1.catalogVersion!;
    assert.ok(ver2 > ver1);
    const refreshedSame = await tester.refreshCatalog();
    assert.equal(refreshedSame.catalogVersion, ver2, '相同参考目录重复刷新不递增版本号');
    refPerp = ['NVDAUSDT', 'BTCUSDT'];
    const refreshed2 = await tester.refreshCatalog();
    assert.ok(refreshed2.catalogVersion! > ver2, '参考目录新增合同时递增版本号');

    // 添加常驻监听并在 30s TTL 窗口内多次 1s 刷盘：增量计数实时上升，但 dbBytes 保持缓存值（证明未每次调 summary()+statSync）
    tester.addWatcher({ symbol: 'NVDA', leads: { binance_perp: 'NVDAUSDT' }, targets: { lighter: 'NVDA' }, thresholdBps: 3, cooldownMs: 500 });
    for (const s of sockets) s.open();
    const seeded = tester.view({ compact: true });
    const cachedBytesAtSeed = seeded.storage.dbBytes;
    assert.equal(seeded.storage.totalEvents, 0);

    sockets[0]!.push({ e: 'bookTicker', s: 'NVDAUSDT', b: '180.00', B: '1', a: '180.02', A: '1' });
    sockets[1]!.push({ type: 'subscribed/order_book', channel: 'order_book:110', order_book: { code: 0, nonce: 1, bids: [{ price: '180.00', size: '5' }], asks: [{ price: '180.02', size: '5' }] } });
    wall += 500;
    sockets[0]!.push({ e: 'bookTicker', s: 'NVDAUSDT', b: '180.50', B: '1', a: '180.52', A: '1' });
    wall += 100;
    sockets[1]!.push({ type: 'update/order_book', channel: 'order_book:110', order_book: { begin_nonce: 1, nonce: 2, bids: [{ price: '180.00', size: '0' }, { price: '180.50', size: '5' }], asks: [{ price: '180.02', size: '0' }, { price: '180.52', size: '5' }] } });
    tester.tickMaintenance();

    const withinTtl = tester.view({ compact: true });
    assert.equal(withinTtl.storage.totalEvents, 1, '1s 刷盘后增量统计应立即反映新事件');
    assert.ok(withinTtl.storage.totalGridPoints > 0, '1s 刷盘后增量统计应立即反映新网格点');
    assert.equal(withinTtl.storage.dbBytes, cachedBytesAtSeed, '30s TTL 内不应击穿缓存重新 statDbBytes');

    // 推进 31s 让 30s TTL 过期：summary() 重新执行校准 dbBytes 与精确行数
    wall += 31_000;
    const afterTtl = tester.view({ compact: true });
    assert.equal(afterTtl.storage.totalEvents, withinTtl.storage.totalEvents);
    assert.ok((afterTtl.storage.dbBytes ?? 0) > (cachedBytesAtSeed ?? 0), '30s TTL 到期后应重新扫描校准真实 dbBytes');

    // clearData 属于结构性变更，必须立即失效缓存而非等待 30s
    const cleared = tester.clearData({});
    assert.equal(cleared.storage.totalEvents, 0);
    assert.equal(cleared.storage.totalGridPoints, 0);

    // flushBatch 失败：不虚增内存计数且暴露 lastWriteError，恢复后可正常累加
    const dbTrigger = new DatabaseSync(dbFile);
    try {
      dbTrigger.exec("CREATE TRIGGER block_lead_ev BEFORE INSERT ON lead_events BEGIN SELECT RAISE(ABORT, 'disk_full_sim'); END;");
      dbTrigger.exec("CREATE TRIGGER block_lead_grid BEFORE INSERT ON lead_grid BEGIN SELECT RAISE(ABORT, 'disk_full_sim'); END;");
      wall += 2_000;
      sockets[0]!.push({ e: 'bookTicker', s: 'NVDAUSDT', b: '181.50', B: '1', a: '181.52', A: '1' });
      wall += 100;
      sockets[1]!.push({ type: 'update/order_book', channel: 'order_book:110', order_book: { begin_nonce: 2, nonce: 3, bids: [{ price: '181.50', size: '5' }], asks: [{ price: '181.52', size: '5' }] } });
      tester.tickMaintenance();
      const errView = tester.view({ compact: true });
      assert.ok(errView.storage.error?.includes('disk_full_sim'), 'flushBatch 抛错时应通过 storage.error 暴露');
      assert.equal(errView.storage.totalEvents, 0, '写盘失败时不得虚增 totalEvents');
    } finally {
      dbTrigger.exec('DROP TRIGGER IF EXISTS block_lead_ev; DROP TRIGGER IF EXISTS block_lead_grid;');
      dbTrigger.close();
    }

    // 写入过期旧事件（超过 7 天保留期），先刷新摘要缓存，再在 30s TTL 内触发 pruneBatch 清理与时钟回拨校验
    const extStore = openLeadStore(dbFile);
    try {
      extStore.flushBatch([{
        symbol: 'NVDA', runId: 1, leadSource: 'binance_perp', at: wall - 8 * 86_400_000, direction: 1,
        baseMid: 180, triggerMid: 180.1, moveBps: 5, thresholdBps: 3, followBps: 1.5, venues: {},
      }], []);
    } finally {
      extStore.close();
    }
    assert.equal(tester.view({ compact: true }).storage.totalEvents, 0, 'removeWatcher 前仍在 TTL 内应继续命中缓存');
    tester.removeWatcher({ symbol: 'NVDA', updatedAt: seeded.watchers[0]!.updatedAt });
    const afterRemoveEvents = tester.view({ compact: true }).storage.totalEvents;
    assert.ok(afterRemoveEvents >= 1, 'removeWatcher 应立即失效摘要缓存并重读到外部写入');

    // 时钟回拨防御：wall 倒退后，写入的新事件应触发 TTL 防御刷新而不是停滞超过 30s
    const extRollback = openLeadStore(dbFile);
    try {
      extRollback.flushBatch([{
        symbol: 'NVDA', runId: 1, leadSource: 'binance_perp', at: wall - 1_000, direction: 1,
        baseMid: 180, triggerMid: 180.1, moveBps: 5, thresholdBps: 3, followBps: 1.5, venues: {},
      }], []);
    } finally {
      extRollback.close();
    }
    wall -= 5_000;
    assert.equal(tester.view({ compact: true }).storage.totalEvents, afterRemoveEvents + 1, '系统时钟回拨时不应跳过 TTL 校准');

    // pruneBatch 在 30s TTL 窗口内实际删行后须立即失效摘要缓存（nextPruneAt = start + 60s）
    wall += 70_000;
    assert.equal(tester.view({ compact: true }).storage.totalEvents, afterRemoveEvents + 1, '清理前先按最新 wall 刷新摘要缓存');
    wall += 10_000;
    tester.tickMaintenance();
    assert.equal(tester.view({ compact: true }).storage.totalEvents, afterRemoveEvents, '10s 后 pruneBatch 删除旧事件须立即失效缓存（无需等 30s）');
  } finally {
    tester?.close();
  }
}));

test('R3 P1-23/P2-22：BaseLeadStream.send 抛错平滑重连、平价 60s 不断联、Bybit 删侧清缓存、Lighter 倒挂/错码重订、flushNow 失败保留缓冲', t => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  try {
    let mono = 10_000;
    const sockets: MockSocket[] = [];
    const connect = (url: string) => { const s = new MockSocket(url); sockets.push(s); return s; };

    // 1) P1-23：send() 在半关闭瞬间同步抛错不得抛出 uncaughtException，而是平滑 drop + 计划重连
    const statuses: [boolean, string | null, number][] = [];
    const flaky = new BinanceBookTickerStream({
      symbol: 'BTCUSDT', connect, monoNow: () => mono,
      callbacks: { onStatus: (c, e, r) => statuses.push([c, e, r]), onTick: () => {} },
    });
    flaky.start();
    const s0 = sockets[0]!;
    s0.send = () => { throw new Error('EPIPE half-closed'); };
    assert.doesNotThrow(() => s0.open(), 'onConnected 内 send() 同步抛错必须被兜住');
    assert.ok(statuses.some(x => x[0] === false && x[1]?.includes('发送失败') && x[2] === 1));
    t.mock.timers.tick(1_000);
    assert.equal(sockets.length, 2, 'send 失败后应按退避自动重连');
    flaky.close();

    // 2) P2-22：平价（同 bid/ask 仅量变）推送超 60s 持续触发 onHeartbeat 保活，不断链也不误判 no_data
    let hbCount = 0;
    let tickCount = 0;
    const flat = new BinanceBookTickerStream({
      symbol: 'ETHUSDT', connect, monoNow: () => mono,
      callbacks: { onStatus: () => {}, onTick: () => { tickCount++; }, onHeartbeat: () => { hbCount++; } },
    });
    flat.start();
    const sFlat = sockets.at(-1)!;
    sFlat.open();
    sFlat.push({ e: 'bookTicker', s: 'ETHUSDT', b: '3000', B: '1', a: '3001', A: '1' });
    mono += 20_000;
    sFlat.push({ e: 'bookTicker', s: 'ETHUSDT', b: '3000', B: '5', a: '3001', A: '2' });
    mono += 25_000;
    sFlat.push({ e: 'bookTicker', s: 'ETHUSDT', b: '3000', B: '9', a: '3001', A: '4' });
    assert.equal(tickCount, 1);
    assert.equal(hbCount, 2, '同价量变推送须节流触发 onHeartbeat 保持 LeadTracker 鲜度');
    // Binance { code, msg } 错误帧上报状态
    const binErrs: (string | null)[] = [];
    const errStream = new BinanceBookTickerStream({
      symbol: 'SOLUSDT', connect, monoNow: () => mono,
      callbacks: { onStatus: (_c, e) => binErrs.push(e), onTick: () => {} },
    });
    errStream.start();
    const sErr = sockets.at(-1)!;
    sErr.open();
    sErr.push({ code: -1121, msg: 'Invalid symbol.' });
    assert.ok(binErrs.some(e => e?.includes('Invalid symbol')));
    flat.close();
    errStream.close();

    // 3) Bybit 单边删空清除 lastBid/lastAsk 缓存，恢复同价时正常触发 onTick
    const bybitTicks: [number, number][] = [];
    const bybit = new BybitOrderBookTopStream({
      symbol: 'NVDAUSDT', connect, monoNow: () => mono,
      callbacks: { onStatus: () => {}, onTick: (b, a) => bybitTicks.push([b, a]) },
    });
    bybit.start();
    const sBy = sockets.at(-1)!;
    sBy.open();
    sBy.push({ topic: 'orderbook.1.NVDAUSDT', type: 'snapshot', ts: 1000, data: { b: [['100', '1']], a: [['101', '1']], u: 1 } });
    sBy.push({ topic: 'orderbook.1.NVDAUSDT', type: 'delta', ts: 1010, data: { b: [['100', '0']], a: [], u: 2 } });
    sBy.push({ topic: 'orderbook.1.NVDAUSDT', type: 'delta', ts: 1020, data: { b: [['100', '2']], a: [], u: 3 } });
    assert.deepEqual(bybitTicks, [[100, 101], [100, 101]], 'Bybit 删侧恢复同价不得被旧缓存静默吞掉');
    bybit.close();

    // 4) LighterOrderBookTopStream：增量非零 code、缺 begin_nonce 与盘口倒挂均触发重订
    const lt = new LighterOrderBookTopStream({
      venue: 'lighter', marketId: 12, connect, monoNow: () => mono,
      callbacks: { onStatus: () => {}, onTick: () => {} },
    });
    lt.start();
    const sLt = sockets.at(-1)!;
    sLt.open();
    sLt.push({ type: 'subscribed/order_book', channel: 'order_book:12', order_book: { code: 0, nonce: 1, bids: [{ price: '100', size: '1' }], asks: [{ price: '101', size: '1' }] } });
    mono += 6_000;
    sLt.push({ type: 'update/order_book', channel: 'order_book:12', order_book: { begin_nonce: 1, nonce: 2, bids: [{ price: '102', size: '1' }], asks: [] } }); // 倒挂
    assert.ok(sLt.sent.some(m => m.includes('unsubscribe')), 'Lighter 增量盘口倒挂必须触发重订');
    lt.close();

    // 5) P2-22：flushNow() 在 SQLITE_BUSY/写库失败时不清空待写缓冲，恢复后补落全部事件与网格
    withTempDir('tp-lead-flush-retain-', dir => {
      const dbFile = path.join(dir, LEAD_DB_FILE);
      let wall = 1_700_600_000_000;
      let m = 5_000;
      const runSockets: MockSocket[] = [];
      const tester = createLeadTester({
        leadStoreFile: dbFile,
        fetchImpl: (async () => new Response('[]')) as typeof fetch,
        connect: url => { const s = new MockSocket(url); runSockets.push(s); return s; },
        now: () => wall,
        monoNow: () => m,
        log: () => {},
        dexMarkets: () => ({ lighter: [spec('lighter', 'NVDA', 110)], rh: [], entropy: [] }),
      });
      try {
        tester.addWatcher({ symbol: 'NVDA', leads: { binance_perp: 'NVDAUSDT' }, targets: { lighter: 'NVDA' }, thresholdBps: 5, followRatio: 0.5, maxWaitMs: 3_000 });
        for (const s of runSockets) s.open();
        runSockets[0]!.push({ e: 'bookTicker', s: 'NVDAUSDT', b: '180.00', a: '180.02' });
        runSockets[1]!.push({ type: 'subscribed/order_book', channel: 'order_book:110', order_book: { code: 0, nonce: 1, bids: [{ price: '180.00', size: '5' }], asks: [{ price: '180.02', size: '5' }] } });
        m += 200; wall += 200;
        runSockets[0]!.push({ e: 'bookTicker', s: 'NVDAUSDT', b: '180.30', a: '180.32' });
        m += 50; wall += 50;
        runSockets[1]!.push({ type: 'update/order_book', channel: 'order_book:110', order_book: { begin_nonce: 1, nonce: 2, bids: [{ price: '180.30', size: '5' }], asks: [{ price: '180.32', size: '5' }] } });
        // 推进超过 maxWaitMs (3000ms) 使事件完成采样并进入待落盘缓冲
        m += 3_500; wall += 3_500;

        // 注入临时写库失败触发器 -> flushNow() 失败但不得丢失待写事件
        const faultDb = new DatabaseSync(dbFile);
        try {
          faultDb.exec(`CREATE TRIGGER tmp_fail_ev BEFORE INSERT ON lead_events BEGIN SELECT RAISE(ABORT, 'busy_sim'); END;`);
          tester.tickMaintenance();
          assert.ok(tester.view({ compact: true }).storage.error?.includes('busy_sim'));
          assert.equal(tester.view({ compact: true }).storage.totalEvents, 0);
        } finally {
          faultDb.exec('DROP TRIGGER IF EXISTS tmp_fail_ev;');
          faultDb.close();
        }
        // 故障恢复后的下一次 flushNow() 须把刚才保留在内存缓冲里的事件成功补落盘
        m += 1_000; wall += 1_000;
        tester.tickMaintenance();
        const checkDb = new DatabaseSync(dbFile, { readOnly: true });
        try {
          const evCount = (checkDb.prepare('SELECT count(*) AS n FROM lead_events').get() as { n: number }).n;
          assert.ok(evCount >= 1, '写库故障恢复后保留的缓冲事件必须成功补落库');
        } finally {
          checkDb.close();
        }
      } finally {
        tester.close();
      }
    });
  } finally {
    t.mock.timers.reset();
  }
});

test('R3 P1-29：lead-runtime-worker 异常退出自动指数退避重启，RPC 卡死按时限超时回收并恢复可用', async () => {
  interface FakeWorker extends LeadWorkerLike {
    terminated: boolean;
    messages: unknown[];
    hangRpc: boolean;
    crash(code: number): void;
  }
  const spawned: FakeWorker[] = [];
  const logs: string[] = [];
  let watchersActive = true;
  const makeWorker = (): FakeWorker => {
    const ee = new EventEmitter();
    const w: FakeWorker = {
      terminated: false,
      messages: [],
      hangRpc: false,
      on: ee.on.bind(ee),
      once: ee.once.bind(ee),
      crash(code: number) { ee.emit('exit', code); },
      postMessage(msg: unknown) {
        w.messages.push(msg);
        const m = msg as { type?: string; id?: number; method?: string };
        if (m.type === 'rpc' && m.method === 'close') {
          queueMicrotask(() => ee.emit('exit', 0));
          return;
        }
        if (m.type === 'rpc' && !w.hangRpc) {
          queueMicrotask(() => ee.emit('message', { type: 'rpc', id: m.id, ok: true, result: { ok: true, workerIndex: spawned.indexOf(w) } }));
        }
      },
      async terminate() {
        w.terminated = true;
        queueMicrotask(() => ee.emit('exit', 1));
        return 1;
      },
    };
    spawned.push(w);
    return w;
  };

  const proxy = createLeadTesterWorkerProxy({
    leadStoreFile: ':memory:',
    log: line => logs.push(line),
    dexMarkets: () => ({ lighter: [], rh: [], entropy: [] }),
    rpcTimeoutMs: 40,
    restartBaseMs: 25,
    restartMaxMs: 200,
    hasWatchers: () => watchersActive,
    createWorker: () => makeWorker(),
  });
  try {
    // 1) 启动期存在已启用 watcher -> 自动拉起第 1 个 Worker
    assert.equal(spawned.length, 1);

    // 2) 第 1 个 Worker 异常崩溃 -> 在途 RPC 失败且指数退避自动拉起第 2 个 Worker
    spawned[0]!.hangRpc = true;
    const inflight = proxy.view();
    spawned[0]!.crash(137);
    await assert.rejects(inflight, err => err instanceof LeadError && err.code === 'lead_worker_exited');
    for (let i = 0; i < 40 && spawned.length < 2; i++) await new Promise(r => setTimeout(r, 10));
    assert.equal(spawned.length, 2, '崩溃后有启用 watcher 必须自动重拉起');

    // 3) 第 2 个 Worker RPC 卡死 -> 40ms 后超时拒单（504 lead_worker_timeout）并终止回收
    spawned[1]!.hangRpc = true;
    await assert.rejects(proxy.view(), err => err instanceof LeadError && err.status === 504 && err.code === 'lead_worker_timeout');
    assert.equal(spawned[1]!.terminated, true, '卡死 Worker 必须被强制 terminate');

    // 4) 后续 RPC 立即走新恢复的健康 Worker 并正常返回
    const recovered = await proxy.view() as unknown as { ok: boolean; workerIndex: number };
    assert.equal(recovered.ok, true);
    assert.ok(recovered.workerIndex >= 2);
  } finally {
    watchersActive = false;
    proxy.close();
    await proxy.idle();
  }
});

test('#275 事件统计按全源总量区分正好 20 万与截断，同毫秒按行号稳定取最新', () => {
  const store = openLeadStore(':memory:');
  try {
    const job = { file: ':memory:', symbol: 'CAP', leadSource: 'binance_spot' as const, from: 1, to: 300000 };
    const analyze = () => analyzeLeadDatabase(store.db, job);
    assert.deepEqual(analyze().eventRange, { retained: 0, omitted: 0, firstAt: null, lastAt: null, partialFirstMs: false });
    store.db.exec(`
      WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i < 200000)
      INSERT INTO lead_events(symbol,run_id,lead_source,at,direction,base_mid,trigger_mid,move_bps,threshold_bps,follow_bps,venues_json)
      SELECT 'CAP', 1, i%2, MAX(2,i), 1, 100, 101, 100, 10, 5, '{}' FROM n;
    `);
    const full = analyze();
    assert.equal(full.eventTruncated, false);
    assert.equal(full.eventCount, 100000);
    assert.deepEqual(full.eventRange, { retained: 200000, omitted: 0, firstAt: 2, lastAt: 200000, partialFirstMs: false });
    store.db.exec("INSERT INTO lead_events VALUES (NULL, 'CAP', 1, 0, 200001, 1, 100, 101, 100, 10, 5, '{}')");
    const capped = analyze();
    assert.equal(capped.eventTruncated, true);
    assert.deepEqual(capped.eventRange, { retained: 200000, omitted: null, firstAt: 2, lastAt: 200001, partialFirstMs: true });
    assert.equal(capped.eventCount, 99999);
    assert.equal(capped.buckets.reduce((sum, bucket) => sum + bucket.events, 0), 99999);
    assert.equal(capped.from, 1);
    assert.equal(capped.to, 300000);
    assert.equal(capped.xcorrTruncated, false);
    assert.equal(capped.gridTruncated, false);
  } finally { store.close(); }
});
