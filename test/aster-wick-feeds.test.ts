// Unit & R3 invariant tests for AsterPublicFeed, shadow WS matching, live isolation, and Binance layered freshness.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OrderReport, VenueConnector } from '../src/connector.ts';
import type { AccountBinding } from '../src/contracts.ts';
import type { AsterContractSummary, AsterDepth, AsterPremiumIndex, AsterTicker24h, LimitOrderReport } from '../src/aster/trading.ts';
import { AsterPublicFeed, type AsterAggTrade, type AsterBookTick } from '../src/aster-wick/aster-feed.ts';
import { BinanceBookFeed, type WsLike } from '../src/aster-wick/binance-feed.ts';
import type { LowLatencySocket, LowLatencyWsOptions } from '../src/live/low-latency-ws.ts';
import { WickEngine, type EngineAsterApi } from '../src/aster-wick/engine.ts';
import { WickHedger } from '../src/aster-wick/hedger.ts';
import { positionOrdersView } from '../src/aster-wick/order-detail.ts';
import { WickQuoter, type QuoterFillEvent } from '../src/aster-wick/quoter.ts';
import { readLocalBinanceL205, UniverseScanner } from '../src/aster-wick/scanner.ts';
import { openWickStore } from '../src/aster-wick/store.ts';
import { DatabaseSync } from 'node:sqlite';
import {
  DEFAULT_WICK_CONFIG,
  normalizeWickConfig,
  type SymbolContractRules,
  type UniverseSymbolEntry,
  type WickConfig,
} from '../src/aster-wick/types.ts';
import { computeMakerUnwindPrice, WickUnwinder } from '../src/aster-wick/unwinder.ts';
import { applyBalancedL1Preset, configToDraft, validateDraft } from '../web/src/aster-wick-form.ts';

const tempDir = () => mkdtempSync(join(tmpdir(), 'tp-aster-wick-feeds-'));
const cleanDir = (dir: string) => {
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
  catch { /* ignore delayed Windows SQLite WAL handle release */ }
};

const BINDING: AccountBinding = {
  venue: 'binance', environment: 'mainnet', accountId: '10008899', accountMode: 'portfolio-margin', credentialVersion: 1,
};

function makeRules(symbol: string): SymbolContractRules {
  return {
    symbol,
    baseAsset: symbol.replace(/USDT$/, ''),
    asterTickSize: '0.0001',
    asterQtyStep: '1',
    asterMinQty: '1',
    asterMaxQty: '1000000',
    asterMinNotional: '5',
    asterPercentUp: '1.1',
    asterPercentDown: '0.9',
    binanceTickSize: '0.0001',
    binanceQtyStep: '1',
    binanceMinQty: '1',
    binanceMaxQty: '1000000',
    binanceMaxMarketQty: '1000000',
    binanceMinNotional: '5',
    commonQtyStep: '1',
  };
}

function makeUniverseEntry(symbol: string, nowMs = Date.now()): UniverseSymbolEntry {
  return {
    symbol,
    baseAsset: symbol.replace(/USDT$/, ''),
    tier: 'A',
    score: 25,
    asterVol24hUsd: 4_500_000,
    binanceVol24hUsd: 45_000_000,
    asterDepth50BpsUsd: 18_000,
    binanceDepth50BpsUsd: 95_000,
    binanceSlipBps: 2.0,
    asterMid: '0.2000',
    binanceMid: '0.2000',
    liveBasisBps: 0,
    emaBasisBps: 0,
    asterFundingRatePct: 0.01,
    binanceFundingRatePct: 0.01,
    nextFundingTime: nowMs + 3_600_000,
    basisPaused: false,
    fundingPaused: false,
    momentumCoolingUntil: null,
    rules: makeRules(symbol),
  };
}

interface MockWs {
  url: string;
  ws: WsLike;
  sent: string[];
  closed: boolean;
  emit: (type: string, event?: unknown) => void;
}

function makeMockWsFactory(): { factory: (url: string) => WsLike; sockets: MockWs[] } {
  const sockets: MockWs[] = [];
  const factory = (url: string): WsLike => {
    const listeners = new Map<string, Set<(event: unknown) => void>>();
    const sent: string[] = [];
    const mock: MockWs = {
      url,
      sent,
      closed: false,
      ws: {
        readyState: 0,
        addEventListener(type, fn) {
          let set = listeners.get(type);
          if (!set) { set = new Set(); listeners.set(type, set); }
          set.add(fn);
        },
        removeEventListener(type, fn) {
          listeners.get(type)?.delete(fn);
        },
        send(data: string) {
          sent.push(data);
        },
        close() {
          mock.closed = true;
          mock.ws.readyState = 3;
        },
      },
      emit(type, event = {}) {
        if (type === 'open') mock.ws.readyState = 1;
        if (type === 'close') mock.ws.readyState = 3;
        for (const fn of [...(listeners.get(type) ?? [])]) fn(event);
      },
    };
    sockets.push(mock);
    return mock.ws;
  };
  return { factory, sockets };
}

function makeFakeBinanceConnector(overrides: Partial<VenueConnector> = {}): VenueConnector {
  return {
    venue: 'binance',
    capabilities: { transport: 'live', clientOrderId: true, queryByClientOrderId: true, cancelByClientOrderId: true, maxClientOrderIdLength: 36, postOnly: true, requestValidityMs: 10_000 },
    preflight: async () => undefined,
    instrument: async symbol => ({
      venue: 'binance', symbol, kind: 'linear-perpetual', settleAsset: 'USDT', contractSize: '1',
      tickSize: '0.0001', quantityStep: '1', minQuantity: '1', maxQuantity: '1000000', maxMarketQuantity: '1000000',
      minNotional: '5', catalogVersion: 'bn-test',
    }),
    quote: async symbol => ({ venue: 'binance', symbol, bid: '0.1999', ask: '0.2001', receivedAt: Date.now(), sourceTime: Date.now(), connectionGeneration: 1, sequence: 1, complete: true }),
    account: async () => ({ venue: 'binance', accountId: '10008899', positionModes: {}, positions: [], openOrders: [], receivedAt: Date.now() }),
    accountBalance: async () => ({
      venue: 'binance', accountId: '10008899', currency: 'USDT', equity: '99300.00', available: '87000.00',
      walletBalance: '99000.00', unrealizedPnl: '300.00', initialMargin: '5000.00', maintMargin: '1200.00',
      usdt: { equity: '99300.00', walletBalance: '99000.00', available: '87000.00', unrealizedPnl: '300.00' },
      receivedAt: Date.now(),
    }),
    place: async (_b, req, opts): Promise<OrderReport> => {
      opts.beforeSend();
      return {
        clientOrderId: req.clientOrderId, remoteId: 'bn-1', symbol: req.symbol, side: req.side,
        quantity: req.quantity, filledQuantity: req.quantity, averagePrice: req.limitPrice ?? '0.2000',
        status: 'filled', terminal: true, updatedAt: Date.now(),
      };
    },
    query: async () => null,
    cancel: async (_b, req, opts): Promise<OrderReport> => {
      opts.beforeSend();
      return {
        clientOrderId: req.clientOrderId, remoteId: 'bn-1', symbol: req.symbol, side: req.side,
        quantity: req.quantity, filledQuantity: '0', averagePrice: null, status: 'canceled', terminal: true, updatedAt: Date.now(),
      };
    },
    ...overrides,
  };
}

function makeFakeAsterApi(overrides: Partial<EngineAsterApi> = {}, now: () => number = Date.now): EngineAsterApi {
  const placed = new Map<string, LimitOrderReport>();
  return {
    allLimitRules: async () => [],
    limitRule: async symbol => ({
      symbol, tickSize: '0.0001', minPrice: '0.0001', maxPrice: '100000', quantityStep: '1',
      minQuantity: '1', maxQuantity: '1000000', minNotional: '5', quoteAsset: 'USDT',
      tradable: true, supportsGtx: true, supportsHidden: false,
    }),
    tickers24h: async () => [],
    premiumIndex: async () => [],
    depth: async (symbol): Promise<AsterDepth> => ({
      symbol, bids: [['0.1999', '50000']], asks: [['0.2001', '50000']], lastUpdateId: 1, venueTime: now(), receivedAt: now(),
    }),
    placeLimit: async (_acc, req, opts): Promise<LimitOrderReport> => {
      opts.beforeSend();
      const report: LimitOrderReport = {
        clientOrderId: req.clientOrderId, orderId: `ast-${placed.size + 1}`, symbol: req.symbol, side: req.side, positionSide: req.positionSide,
        price: req.price, quantity: req.quantity, filledQuantity: '0', averagePrice: null, status: 'new', updateTime: now(),
      };
      placed.set(req.clientOrderId, report);
      return report;
    },
    placeMarket: async (_acc, req, opts): Promise<LimitOrderReport> => {
      opts.beforeSend();
      return {
        clientOrderId: req.clientOrderId, orderId: 'ast-mkt-1', symbol: req.symbol, side: req.side, positionSide: req.positionSide,
        price: '0.2000', quantity: req.quantity, filledQuantity: req.quantity, averagePrice: '0.2000', status: 'filled', updateTime: now(),
      };
    },
    cancelOrder: async (_acc, symbol, clientOrderId, opts): Promise<LimitOrderReport> => {
      opts.beforeSend();
      const orig = placed.get(clientOrderId);
      if (orig) return { ...orig, status: 'canceled', updateTime: now() };
      return {
        clientOrderId, orderId: 'ast-1', symbol, side: 'buy', positionSide: 'BOTH',
        price: '0.1980', quantity: '100', filledQuantity: '0', averagePrice: null, status: 'canceled', updateTime: now(),
      };
    },
    queryOrder: async () => null,
    allOpenOrdersDetailed: async () => [],
    positions: async () => ({ accountId: '0x0', receivedAt: now(), positions: [] }),
    accountBalance: async accountId => ({
      accountId, canTrade: true, availableBalance: '20000', totalWalletBalance: '25000', totalMarginBalance: '25000', receivedAt: now(),
    }),
    getPositionMode: async () => 'one-way',
    setLeverage: async (_acc, symbol, leverage) => ({ symbol, leverage }),
    subscribePrefixedOrders: () => () => undefined,
    ...overrides,
  };
}

// ---- 1. Config validation & web draft passthrough --------------------------------------------------

test('normalizeWickConfig 校验 symbolBookFreshnessMs 默认值与边界，前端草稿无损透传', () => {
  // Legacy config missing symbolBookFreshnessMs defaults to 60_000
  const legacy = { ...DEFAULT_WICK_CONFIG } as Record<string, unknown>;
  delete legacy.symbolBookFreshnessMs;
  const normalized = normalizeWickConfig(legacy);
  assert.equal(normalized.symbolBookFreshnessMs, 60_000);

  // Boundary values
  assert.equal(normalizeWickConfig({ ...DEFAULT_WICK_CONFIG, symbolBookFreshnessMs: 5_000 }).symbolBookFreshnessMs, 5_000);
  assert.equal(normalizeWickConfig({ ...DEFAULT_WICK_CONFIG, symbolBookFreshnessMs: 300_000 }).symbolBookFreshnessMs, 300_000);

  // Out-of-bounds rejected
  assert.throws(() => normalizeWickConfig({ ...DEFAULT_WICK_CONFIG, symbolBookFreshnessMs: 4_999 }), /symbolBookFreshnessMs/);
  assert.throws(() => normalizeWickConfig({ ...DEFAULT_WICK_CONFIG, symbolBookFreshnessMs: 300_001 }), /symbolBookFreshnessMs/);
  assert.throws(() => normalizeWickConfig({ ...DEFAULT_WICK_CONFIG, symbolBookFreshnessMs: 12_345.5 }), /symbolBookFreshnessMs/);

  // Web form draft preserves custom backend symbolBookFreshnessMs without UI changes
  const customCfg: WickConfig = { ...DEFAULT_WICK_CONFIG, symbolBookFreshnessMs: 90_000 };
  const draft = configToDraft(customCfg);
  const validated = validateDraft(draft, customCfg);
  assert.equal(validated.ok, true);
  if (validated.ok) assert.equal(validated.config.symbolBookFreshnessMs, 90_000);
});

// ---- 2. AsterPublicFeed parsing, L100 guards, keepalive, hot-sub, cache clear ----------------------

test('AsterPublicFeed 解析 @bookTicker/@aggTrade、L100 单调拒绝、异常帧过滤、热订阅与协议错退避重连', async () => {
  let wall = 1_700_000_000_000;
  let mono = 10_000;
  const { factory, sockets } = makeMockWsFactory();
  const books: AsterBookTick[] = [];
  const trades: AsterAggTrade[] = [];
  const feed = new AsterPublicFeed({
    wsFactory: factory,
    now: () => wall,
    monoNow: () => mono,
    onBookTick: t => books.push(t),
    onAggTrade: t => trades.push(t),
  });

  try {
    feed.setSymbols(['ALGOUSDT']);
    feed.start();
    assert.equal(sockets.length, 1);
    assert.ok(sockets[0]!.url.includes('algousdt@bookTicker/algousdt@aggTrade'));
    sockets[0]!.emit('open');
    assert.equal(feed.health().connected, true);

    // Combined stream bookTicker
    sockets[0]!.emit('message', {
      data: JSON.stringify({
        stream: 'algousdt@bookTicker',
        data: { e: 'bookTicker', u: 100, s: 'ALGOUSDT', b: '0.1998', B: '1200', a: '0.2002', A: '1500', T: wall, E: wall, st: 1 },
      }),
    });
    assert.equal(books.length, 1);
    assert.equal(feed.getBook('ALGOUSDT', 30_000)?.mid, '0.2');

    // L100: older eventTime rejected, equal eventTime with older/equal updateId rejected
    sockets[0]!.emit('message', {
      data: JSON.stringify({
        stream: 'algousdt@bookTicker',
        data: { e: 'bookTicker', u: 101, s: 'ALGOUSDT', b: '0.1900', B: '100', a: '0.1910', A: '100', T: wall - 10, E: wall - 10 },
      }),
    });
    sockets[0]!.emit('message', {
      data: JSON.stringify({
        stream: 'algousdt@bookTicker',
        data: { e: 'bookTicker', u: 100, s: 'ALGOUSDT', b: '0.1900', B: '100', a: '0.1910', A: '100', T: wall, E: wall },
      }),
    });
    assert.equal(books.length, 1);

    // Invalid frames rejected: st !== 1, crossed book, zero qty
    feed.ingestPayload({ e: 'bookTicker', u: 105, s: 'ALGOUSDT', b: '0.1998', B: '10', a: '0.2002', A: '10', T: wall + 10, st: 0 });
    feed.ingestPayload({ e: 'bookTicker', u: 106, s: 'ALGOUSDT', b: '0.2005', B: '10', a: '0.2000', A: '10', T: wall + 20 });
    feed.ingestPayload({ e: 'bookTicker', u: 107, s: 'ALGOUSDT', b: '0.1998', B: '0', a: '0.2002', A: '10', T: wall + 30 });
    assert.equal(books.length, 1);

    // Combined & single-stream aggTrade + L100 monotonic aggTradeId
    sockets[0]!.emit('message', {
      data: JSON.stringify({
        stream: 'algousdt@aggTrade',
        data: { e: 'aggTrade', E: wall + 50, s: 'ALGOUSDT', a: 5001, p: '0.1960', q: '250', T: wall + 50, m: true },
      }),
    });
    assert.equal(trades.length, 1);
    assert.equal(trades[0]!.price, '0.196');
    assert.equal(trades[0]!.isBuyerMaker, true);

    // Duplicate/older aggTradeId, zero/missing qty, and combined stream prefix mismatch rejected
    feed.ingestPayload({ e: 'aggTrade', s: 'ALGOUSDT', a: 5001, p: '0.1950', q: '100', T: wall + 60, m: true });
    feed.ingestPayload({ e: 'aggTrade', s: 'ALGOUSDT', a: 5000, p: '0.1950', q: '100', T: wall + 60, m: true });
    feed.ingestPayload({ e: 'aggTrade', s: 'ALGOUSDT', a: 5002, p: '0.1950', q: '0', T: wall + 61, m: true });
    feed.ingestPayload({ e: 'aggTrade', s: 'ALGOUSDT', a: 5003, p: '0.1950', T: wall + 62, m: true });
    feed.ingestPayload({
      stream: 'dogeusdt@aggTrade',
      data: { e: 'aggTrade', s: 'ALGOUSDT', a: 5004, p: '0.1950', q: '10', T: wall + 63, m: true },
    });
    assert.equal(trades.length, 1);

    // T: 0 must fall back to valid E instead of setting tradeTime=0
    feed.ingestPayload({ e: 'aggTrade', s: 'ALGOUSDT', a: 5005, p: '0.1950', q: '10', T: 0, E: wall + 70, m: true });
    assert.equal(trades.length, 2);
    assert.equal(trades[1]!.tradeTime, wall + 70);

    // Hot SUBSCRIBE / UNSUBSCRIBE updates chunk without reconnecting, prunes removed symbol
    feed.setSymbols(['ALGOUSDT', 'DOGEUSDT']);
    assert.equal(sockets.length, 1);
    assert.ok(sockets[0]!.sent.some(msg => msg.includes('"SUBSCRIBE"') && msg.includes('dogeusdt@aggTrade')));

    feed.setSymbols(['DOGEUSDT']);
    assert.equal(sockets.length, 1);
    assert.ok(sockets[0]!.sent.some(msg => msg.includes('"UNSUBSCRIBE"') && msg.includes('algousdt@bookTicker')));
    assert.equal(feed.getBook('ALGOUSDT'), null);

    // Post-UNSUBSCRIBE in-flight WS frame for removed ALGOUSDT must be dropped (P2-4)
    sockets[0]!.emit('message', {
      data: JSON.stringify({
        stream: 'algousdt@bookTicker',
        data: { e: 'bookTicker', u: 200, s: 'ALGOUSDT', b: '0.1998', B: '100', a: '0.2002', A: '100', T: wall + 90 },
      }),
    });
    assert.equal(feed.getBook('ALGOUSDT'), null);

    // Ingest DOGEUSDT then verify control ack does not crash or emit ticks
    sockets[0]!.emit('message', {
      data: JSON.stringify({
        stream: 'dogeusdt@bookTicker',
        data: { e: 'bookTicker', u: 1, s: 'DOGEUSDT', b: '0.1000', B: '100', a: '0.1002', A: '100', T: wall + 100 },
      }),
    });
    assert.ok(feed.getBook('DOGEUSDT', 30_000));
    sockets[0]!.emit('message', { data: JSON.stringify({ id: 1, result: ['dogeusdt@bookTicker', 'dogeusdt@aggTrade'] }) });
    assert.equal(books.length, 2);

    // Protocol error closes socket, clears cache, and schedules exponential backoff (NOT sync zero-delay reconnect, P1-1)
    sockets[0]!.emit('message', { data: JSON.stringify({ code: 3, msg: 'Invalid request' }) });
    assert.equal(sockets[0]!.closed, true);
    assert.equal(feed.getBook('DOGEUSDT'), null);
    assert.equal(feed.health().outageCount, 1);
    assert.equal(sockets.length, 1); // backoff scheduled (1000ms for attempt=1), not zero-delay!

    // After backoff elapses, replacement socket opens with latest hot-updated DOGEUSDT set only
    await new Promise(resolve => setTimeout(resolve, 1_150));
    assert.equal(sockets.length, 2);
    assert.ok(sockets[1]!.url.includes('dogeusdt@bookTicker/dogeusdt@aggTrade'));
    assert.ok(!sockets[1]!.url.includes('algousdt'));
  } finally {
    feed.stop();
  }
});

// ---- 3. Shadow WS fill matching, EMA throttling, GTX guard, race safety & REST skipping ------------

test('影子模式 WS 实时撮合：@aggTrade 买卖方向判定、@bookTicker 穿盘、EMA 10s 节流、GTX -5022 保护与跳过 REST depth', async () => {
  const dir = tempDir();
  let clock = 1_700_000_000_000;
  let mono = 50_000;
  const sig = new AbortController().signal;
  const store = openWickStore(dir, () => clock);
  const binFeed = new BinanceBookFeed({ now: () => clock, monoNow: () => mono });
  const astFeed = new AsterPublicFeed({ now: () => clock, monoNow: () => mono });
  const fills: QuoterFillEvent[] = [];
  let depthCalls = 0;

  try {
    const aster = makeFakeAsterApi({
      depth: async symbol => {
        depthCalls++;
        return { symbol, bids: [['0.1999', '50000']], asks: [['0.2001', '50000']], lastUpdateId: 1, venueTime: clock, receivedAt: clock };
      },
    }, () => clock);

    const quoter = new WickQuoter({
      asterAccountId: 'shadow-acc',
      aster,
      feed: binFeed,
      getAsterBook: (symbol, maxAgeMs) => astFeed.getBook(symbol, maxAgeMs),
      store,
      onFill: f => fills.push(f),
      now: () => clock,
    });

    const config: WickConfig = {
      ...DEFAULT_WICK_CONFIG,
      tierA: { bps: 80, notionalUsd: 2_000, maxSymbolSideUsd: 8_000 },
    };
    const universe = [makeUniverseEntry('ALGOUSDT', clock)];
    binFeed.ingestPayload({ s: 'BTCUSDT', b: '60000', a: '60001', T: clock });
    binFeed.ingestPayload({ s: 'ALGOUSDT', b: '0.1999', a: '0.2001', T: clock });
    astFeed.ingestPayload({ e: 'bookTicker', u: 1, s: 'ALGOUSDT', b: '0.1999', B: '100', a: '0.2001', A: '100', T: clock });

    // Place shadow quotes (2 slots: buy/sell single-level)
    await quoter.reconcileAll({ universe, config, mode: 'shadow', canOpenNew: true, blockedSymbols: new Set(), signal: sig });
    assert.equal(quoter.activeOrderCount(), 2);
    const slotsBefore = quoter.listSlotSummaries();
    const buyT1 = slotsBefore.find(s => s.side === 'buy' && s.tier === 1)!;
    const sellT1 = slotsBefore.find(s => s.side === 'sell' && s.tier === 1)!;
    assert.ok(buyT1.price && sellT1.price);

    // 1) EMA throttling: first @bookTicker sets EMA, rapid wick ticks within <10s do NOT move EMA
    quoter.handleAsterBookTicker(
      { symbol: 'ALGOUSDT', bid: '0.1999', ask: '0.2001', mid: '0.2000', eventTime: clock, updateId: 1, receivedAt: clock, monoAt: mono },
      config, 'shadow', true,
    );
    const ema0 = quoter.getEmaBasisMap().get('ALGOUSDT') ?? 0;
    assert.equal(ema0, 0);

    clock += 1_000; mono += 1_000;
    binFeed.ingestPayload({ s: 'BTCUSDT', b: '60000', a: '60001', T: clock });
    // Rapid Aster drop within 1s must NOT shift EMA (throttled to >= 10s)
    quoter.handleAsterBookTicker(
      { symbol: 'ALGOUSDT', bid: '0.1990', ask: '0.1995', mid: '0.19925', eventTime: clock, updateId: 2, receivedAt: clock, monoAt: mono },
      config, 'shadow', true,
    );
    assert.equal(quoter.getEmaBasisMap().get('ALGOUSDT'), ema0);

    // @aggTrade NEVER updates EMA even after >= 10s
    clock += 11_000; mono += 11_000;
    binFeed.ingestPayload({ s: 'BTCUSDT', b: '60000', a: '60001', T: clock });
    quoter.handleAsterAggTrade(
      { symbol: 'ALGOUSDT', aggTradeId: 10, price: '0.1992', qty: '50', isBuyerMaker: true, tradeTime: clock, receivedAt: clock, monoAt: mono },
      'shadow', true,
    );
    assert.equal(quoter.getEmaBasisMap().get('ALGOUSDT'), ema0);

    // 2) @aggTrade directional fill rules on buy T1:
    // At exact buyT1.price with isBuyerMaker=false (buyer was taker lifting asks) -> MUST NOT fill resting buy order
    quoter.handleAsterAggTrade(
      { symbol: 'ALGOUSDT', aggTradeId: 11, price: buyT1.price, qty: '10', isBuyerMaker: false, tradeTime: clock, receivedAt: clock, monoAt: mono },
      'shadow', true,
    );
    assert.equal(fills.length, 0);

    // At exact buyT1.price with isBuyerMaker=true (seller hit resting bids) -> MUST fill buy T1!
    quoter.handleAsterAggTrade(
      { symbol: 'ALGOUSDT', aggTradeId: 12, price: buyT1.price, qty: '15000', isBuyerMaker: true, tradeTime: clock, receivedAt: clock, monoAt: mono },
      'shadow', true,
    );
    assert.equal(fills.length, 1);
    assert.equal(fills[0]!.clientOrderId, buyT1.clientOrderId);
    assert.equal(fills[0]!.mode, 'shadow');
    assert.equal(fills[0]!.side, 'buy');
    assert.equal(fills[0]!.avgPrice, buyT1.price);

    // 3) @aggTrade directional fill rules on sell T1:
    // At exact sellT1.price with isBuyerMaker=true -> MUST NOT fill resting sell order
    quoter.handleAsterAggTrade(
      { symbol: 'ALGOUSDT', aggTradeId: 13, price: sellT1.price, qty: '15000', isBuyerMaker: true, tradeTime: clock, receivedAt: clock, monoAt: mono },
      'shadow', true,
    );
    assert.equal(fills.length, 1);

    // At exact sellT1.price with isBuyerMaker=false (buyer lifted resting asks) -> MUST fill sell T1!
    quoter.handleAsterAggTrade(
      { symbol: 'ALGOUSDT', aggTradeId: 14, price: sellT1.price, qty: '15000', isBuyerMaker: false, tradeTime: clock, receivedAt: clock, monoAt: mono },
      'shadow', true,
    );
    assert.equal(fills.length, 2);
    assert.equal(fills[1]!.clientOrderId, sellT1.clientOrderId);
    assert.equal(fills[1]!.side, 'sell');

    // 4) @bookTicker cross-book fill on fresh re-quoted buy T1 when ask <= buy.price
    await quoter.reconcileAll({ universe, config, mode: 'shadow', canOpenNew: true, blockedSymbols: new Set(), signal: sig });
    const buyCross = quoter.listSlotSummaries().find(s => s.side === 'buy' && s.tier === 1)!;
    quoter.handleAsterBookTicker(
      { symbol: 'ALGOUSDT', bid: '0.1900', ask: buyCross.price!, bidQty: '15000', askQty: '15000', mid: '0.1920', eventTime: clock, updateId: 3, receivedAt: clock, monoAt: mono },
      config, 'shadow', true,
    );
    assert.equal(fills.length, 3);
    assert.equal(fills[2]!.clientOrderId, buyCross.clientOrderId);

    // 5) pollShadowAndBasis skips REST aster.depth() when Aster WS book is fresh
    await quoter.pollShadowAndBasis(universe, 'shadow', sig, config);
    assert.equal(depthCalls, 0);

    // Once Aster WS book expires (>30s), pollShadowAndBasis falls back to REST aster.depth()
    clock += 35_000; mono += 35_000;
    binFeed.ingestPayload({ s: 'BTCUSDT', b: '60000', a: '60001', T: clock });
    binFeed.ingestPayload({ s: 'ALGOUSDT', b: '0.1999', a: '0.2001', T: clock });
    await quoter.pollShadowAndBasis(universe, 'shadow', sig, config);
    assert.equal(depthCalls, 1);

    // 6) Shadow GTX -5022 protection: if Aster WS ask is BELOW our buy quote, do not persist crossed shadow order
    await quoter.cancelAll('shadow', sig);
    assert.equal(quoter.activeOrderCount(), 0);
    astFeed.ingestPayload({ e: 'bookTicker', u: 10, s: 'ALGOUSDT', b: '0.1908', B: '100', a: '0.1910', A: '100', T: clock });
    await quoter.reconcileAll({ universe, config, mode: 'shadow', canOpenNew: true, blockedSymbols: new Set(), signal: sig });
    // Buy order around ~0.1984 crosses ask=0.1910 -> rejected by GTX guard; sell order stays open
    const afterGtx = quoter.listSlotSummaries();
    assert.equal(afterGtx.filter(s => s.side === 'buy').length, 0);
    assert.equal(afterGtx.filter(s => s.side === 'sell').length, 1);
    assert.ok(store.telemetrySummary(1, clock, 'shadow').recentSamples.some(t => t.kind === 'gtx_reject' && t.mode === 'shadow'));

    // 7) Race safety: cancelAll prevents subsequent WS trade from filling canceled slots
    const sellLive = afterGtx.find(s => s.side === 'sell' && s.tier === 1)!;
    await quoter.cancelAll('shadow', sig);
    const fillCountBefore = fills.length;
    quoter.handleAsterAggTrade(
      { symbol: 'ALGOUSDT', aggTradeId: 99, price: '0.2500', qty: '100', isBuyerMaker: false, tradeTime: clock, receivedAt: clock, monoAt: mono },
      'shadow', true,
    );
    assert.equal(fills.length, fillCountBefore);
    assert.equal(store.getOrder(sellLive.clientOrderId!)?.status, 'canceled');
  } finally {
    astFeed.stop();
    binFeed.stop();
    store.close();
    cleanDir(dir);
  }
});

// ---- 4. Live mode strict isolation (R3 invariant) --------------------------------------------------

test('R3 隔离红线：实盘模式 (live) 下 AsterPublicFeed 成交/盘口/断连绝不触发虚拟成交或故障停机', async () => {
  const dir = tempDir();
  let clock = 1_700_000_000_000;
  let mono = 10_000;
  const sig = new AbortController().signal;
  const binMock = makeMockWsFactory();
  const astMock = makeMockWsFactory();
  const entry = makeUniverseEntry('ALGOUSDT', clock);

  const engine = new WickEngine({
    dataDir: dir,
    asterAccountName: 'wick',
    asterAccountId: '0x1111',
    binanceSource: 'oil',
    binanceBinding: BINDING,
    aster: makeFakeAsterApi({
      allLimitRules: async () => [{
        symbol: 'ALGOUSDT', baseAsset: 'ALGO', quoteAsset: 'USDT', contractType: 'PERPETUAL', status: 'TRADING',
        underlyingType: 'COIN',
        tickSize: '0.0001', minPrice: '0.0001', maxPrice: '100000', quantityStep: '1', minQuantity: '1', maxQuantity: '1000000',
        minNotional: '5', percentPriceUp: '1.1', percentPriceDown: '0.9', tradable: true, supportsGtx: true, supportsHidden: false,
      }],
      tickers24h: async () => [{ symbol: 'ALGOUSDT', lastPrice: '0.2000', quoteVolume: '4500000', count: 1000 }],
      premiumIndex: async () => [{ symbol: 'ALGOUSDT', markPrice: '0.2000', indexPrice: '0.2000', lastFundingRate: '0.0001', nextFundingTime: clock + 3_600_000 }],
    }, () => clock),
    binance: makeFakeBinanceConnector(),
    l205Check: async () => ({ blocked: new Map() }),
    wsFactory: binMock.factory,
    asterWsFactory: astMock.factory,
    now: () => clock,
    log: () => undefined,
  });

  try {
    await engine.initialize(sig);
    // Start in live mode (skip scan by pre-seeding universe via scanner stub)
    engine.scanner.scan = async () => ({ scannedAt: clock, active: [entry], excluded: [], l205BlockedSymbols: [], error: null });
    const started = await engine.start({ mode: 'live', requestId: 'live-start-1', expectedSessionId: engine.stateView().sessionId, confirmLive: true }, 'sess-1');
    assert.equal(started.status, 'running');
    assert.equal(started.mode, 'live');
    assert.equal(astMock.sockets.length, 1);

    binMock.sockets[0]!.emit('open');
    astMock.sockets[0]!.emit('open');
    engine.feed.ingestPayload({ s: 'BTCUSDT', b: '60000', a: '60001', T: clock });
    engine.feed.ingestPayload({ s: 'ALGOUSDT', b: '0.1999', a: '0.2001', T: clock });

    // Place live quotes directly via quoter (L1 focus: 2 slots)
    await engine.quoter.reconcileAll({
      universe: [entry],
      config: engine.stateView().config,
      mode: 'live',
      canOpenNew: true,
      blockedSymbols: new Set(),
      signal: sig,
    });
    assert.equal(engine.quoter.activeOrderCount(), 2);

    // Blast extreme Aster public WS @aggTrade & @bookTicker straight through all live buy & sell orders
    engine.asterFeed.ingestPayload({ e: 'aggTrade', s: 'ALGOUSDT', a: 1, p: '0.1000', q: '10000', T: clock, m: true });
    engine.asterFeed.ingestPayload({ e: 'aggTrade', s: 'ALGOUSDT', a: 2, p: '0.3000', q: '10000', T: clock + 1, m: false });
    engine.asterFeed.ingestPayload({ e: 'bookTicker', u: 1, s: 'ALGOUSDT', b: '0.3000', B: '100', a: '0.3001', A: '100', T: clock + 2 });
    engine.asterFeed.ingestPayload({ e: 'bookTicker', u: 2, s: 'ALGOUSDT', b: '0.1000', B: '100', a: '0.1001', A: '100', T: clock + 3 });

    // ZERO virtual fills, ZERO live positions opened, all live orders intact
    assert.equal(engine.store.listActivePositions('live').length, 0);
    assert.equal(engine.store.listActivePositions('shadow').length, 0);
    assert.equal(engine.quoter.activeOrderCount(), 2);

    // Aster public WS disconnect MUST NOT trigger wsOutageGuarded or halted
    astMock.sockets[0]!.emit('close');
    const viewAfterClose = engine.stateView();
    assert.equal(viewAfterClose.status, 'running');
    assert.equal(viewAfterClose.haltReason, null);
    assert.equal(viewAfterClose.wsOutageGuarded, false);
  } finally {
    await engine.drain();
    cleanDir(dir);
  }
});

// ---- 5. Binance layered freshness: quiet altcoin survives, global outage / socket close / symbol timeout fail closed ----

test('Binance 分层新鲜度：全局流活跃时安静小币种 20s 不断挂不回退 REST；全局断流/断连/单币超时立即拦停', async () => {
  const dir = tempDir();
  let clock = 1_700_000_000_000;
  let mono = 100_000;
  const sig = new AbortController().signal;
  const store = openWickStore(dir, () => clock);
  const { factory, sockets } = makeMockWsFactory();
  const feed = new BinanceBookFeed({ wsFactory: factory, now: () => clock, monoNow: () => mono });
  let binanceRestQuoteCalls = 0;

  try {
    const aster = makeFakeAsterApi({}, () => clock);
    const binance = makeFakeBinanceConnector({
      quote: async symbol => {
        binanceRestQuoteCalls++;
        return { venue: 'binance', symbol, bid: '0.1999', ask: '0.2001', receivedAt: clock, sourceTime: clock, connectionGeneration: 1, sequence: 1, complete: true };
      },
    });
    const config: WickConfig = { ...DEFAULT_WICK_CONFIG, bookFreshnessMs: 1_500, symbolBookFreshnessMs: 60_000 };
    const algo = makeUniverseEntry('ALGOUSDT', clock);
    const doge = makeUniverseEntry('DOGEUSDT', clock);

    feed.setSymbols(['ALGOUSDT', 'DOGEUSDT']);
    feed.start();
    sockets[0]!.emit('open');

    const quoter = new WickQuoter({ asterAccountId: 'acc', aster, feed, store, onFill: () => {}, now: () => clock });
    const hedger = new WickHedger({
      binance, binanceBinding: BINDING, feed, store,
      getRules: symbol => makeRules(symbol),
      onPositionRepriced: () => {}, onFillOpened: () => {}, onHaltRequired: () => {}, onAlert: () => {},
      now: () => clock,
    });
    const unwinder = new WickUnwinder({
      asterAccountId: 'acc', aster, binance, hedger, feed, store,
      getUniverseEntry: () => algo,
      onPositionClosed: () => {}, onHaltRequired: () => {}, onAlert: () => {},
      now: () => clock,
    });

    // Initial ticks for BTCUSDT + ALGOUSDT + DOGEUSDT
    feed.ingestPayload({ s: 'BTCUSDT', b: '60000', a: '60001', T: clock });
    feed.ingestPayload({ s: 'ALGOUSDT', b: '0.1999', a: '0.2001', T: clock });
    feed.ingestPayload({ s: 'DOGEUSDT', b: '0.1999', a: '0.2001', T: clock });

    await quoter.reconcileAll({ universe: [algo, doge], config, mode: 'live', canOpenNew: true, blockedSymbols: new Set(), signal: sig });
    assert.equal(quoter.activeOrderCount(), 4);

    // Advance 20 seconds: ONLY BTCUSDT & DOGEUSDT tick; ALGOUSDT is quiet for 20s (> 1.5s, < 60s)
    clock += 20_000; mono += 20_000;
    feed.ingestPayload({ s: 'BTCUSDT', b: '60000', a: '60001', T: clock });
    feed.ingestPayload({ s: 'DOGEUSDT', b: '0.1999', a: '0.2001', T: clock });

    // 1) Quoter keeps all ALGOUSDT orders (NO cancelSymbol storm!)
    assert.ok(feed.getFreshBook('ALGOUSDT', config.bookFreshnessMs, config.symbolBookFreshnessMs));
    await quoter.reconcileAll({ universe: [algo, doge], config, mode: 'live', canOpenNew: true, blockedSymbols: new Set(), signal: sig });
    assert.equal(quoter.activeOrderCount(), 4);

    // 2) Hedger uses WS book directly for quiet ALGOUSDT (0 REST quote calls)
    await hedger.handleAsterFill({
      clientOrderId: 'wk-c1-quiet', exchangeOrderId: 'shadow-wk-c1-quiet', symbol: 'ALGOUSDT',
      side: 'buy', filledQty: '100', avgPrice: '0.1960', status: 'filled',
      tradeTime: clock, receivedAt: clock, mode: 'shadow',
    }, config, sig);
    assert.equal(binanceRestQuoteCalls, 0);
    const pos = store.listActivePositions('shadow')[0]!;
    assert.ok(pos);

    // 3) Unwinder sees fresh book on quiet ALGOUSDT (maker_first rests GTX unwind order; crossing trade closes shadow position)
    await unwinder.tick(config, sig);
    assert.equal(store.getPosition(pos.id)?.status, 'unwinding');
    unwinder.handleShadowAsterAggTrade(
      { symbol: 'ALGOUSDT', aggTradeId: 901, price: '0.2001', qty: '100', isBuyerMaker: false, tradeTime: clock, receivedAt: clock, monoAt: mono },
      config, sig,
    );
    for (let i = 0; i < 20 && store.getPosition(pos.id)?.status !== 'closed'; i++) {
      await new Promise(r => setTimeout(r, 10));
    }
    assert.equal(store.getPosition(pos.id)?.status, 'closed');

    // 4) Advance another 45s (ALGOUSDT now 65s old > 60s symbolBookFreshnessMs, while BTCUSDT & DOGEUSDT tick)
    clock += 45_000; mono += 45_000;
    feed.ingestPayload({ s: 'BTCUSDT', b: '60000', a: '60001', T: clock });
    feed.ingestPayload({ s: 'DOGEUSDT', b: '0.1999', a: '0.2001', T: clock });
    assert.equal(feed.getFreshBook('ALGOUSDT', config.bookFreshnessMs, config.symbolBookFreshnessMs), null);
    assert.ok(feed.getFreshBook('DOGEUSDT', config.bookFreshnessMs, config.symbolBookFreshnessMs));

    await quoter.reconcileAll({ universe: [algo, doge], config, mode: 'live', canOpenNew: true, blockedSymbols: new Set(), signal: sig });
    // ALGOUSDT canceled (0), DOGEUSDT stays quoted (2)
    assert.equal(quoter.listSlotSummaries().filter(s => s.symbol === 'ALGOUSDT').length, 0);
    assert.equal(quoter.listSlotSummaries().filter(s => s.symbol === 'DOGEUSDT').length, 2);

    // 5) Global stream silence (> 1.5s, even BTCUSDT silent) cancels DOGEUSDT immediately
    clock += 2_000; mono += 2_000;
    assert.equal(feed.getFreshBook('DOGEUSDT', config.bookFreshnessMs, config.symbolBookFreshnessMs), null);
    await quoter.reconcileAll({ universe: [algo, doge], config, mode: 'live', canOpenNew: true, blockedSymbols: new Set(), signal: sig });
    assert.equal(quoter.activeOrderCount(), 0);

    // 6) Socket close immediately clears chunk cache so getFreshBook returns null with zero elapsed time
    feed.ingestPayload({ s: 'BTCUSDT', b: '60000', a: '60001', T: clock });
    feed.ingestPayload({ s: 'DOGEUSDT', b: '0.1999', a: '0.2001', T: clock });
    assert.ok(feed.getFreshBook('DOGEUSDT', config.bookFreshnessMs, config.symbolBookFreshnessMs));
    sockets[0]!.emit('close');
    assert.equal(feed.getFreshBook('DOGEUSDT', config.bookFreshnessMs, config.symbolBookFreshnessMs), null);
    assert.equal(feed.getBook('DOGEUSDT'), null);
  } finally {
    feed.stop();
    store.close();
    cleanDir(dir);
  }
});

// ---- 6. AsterPublicFeed watchdog (keepalive vs business silence, empty subs, keepalive fail, 23h50m, multi-shard shrink) ----

test('AsterPublicFeed 看门狗：保活回包不掩盖 95s 业务静默、空订阅与发送失败走退避、23h50m 轮换与多分片缩容不复活旧分片', () => {
  let wall = 1_700_000_000_000;
  let mono = 10_000;
  const { factory, sockets } = makeMockWsFactory();
  const feed = new AsterPublicFeed({
    wsFactory: factory,
    now: () => wall,
    monoNow: () => mono,
  });

  try {
    feed.setSymbols(['ALGOUSDT']);
    feed.start();
    sockets[0]!.emit('open');

    // 1) At +31s: 30s LIST_SUBSCRIPTIONS keepalive is sent; control ack refreshes lastRecvMono ONLY (not lastMarketMono!)
    mono += 31_000; wall += 31_000;
    feed.checkWatchdog();
    assert.equal(sockets[0]!.sent.length, 1);
    assert.ok(sockets[0]!.sent[0]!.includes('"LIST_SUBSCRIPTIONS"'));
    sockets[0]!.emit('message', { data: JSON.stringify({ id: 1, result: ['algousdt@bookTicker', 'algousdt@aggTrade'] }) });
    assert.equal(sockets[0]!.closed, false);

    // At +65s: another keepalive + control ack; still under 95s business silence
    mono += 34_000; wall += 34_000;
    feed.checkWatchdog();
    assert.equal(sockets[0]!.sent.length, 2);
    sockets[0]!.emit('message', { data: JSON.stringify({ id: 2, result: ['algousdt@bookTicker', 'algousdt@aggTrade'] }) });
    assert.equal(sockets[0]!.closed, false);

    // At +96s (>95s with zero business ticks despite fresh control acks): watchdog closes and schedules backoff (no sync socket)
    mono += 31_000; wall += 31_000;
    feed.checkWatchdog();
    assert.equal(sockets[0]!.closed, true);
    assert.equal(sockets.length, 1);
    assert.match(feed.health().lastError ?? '', /业务行情静默/);

    // 2) Empty LIST_SUBSCRIPTIONS result triggers backoff retry
    feed.stop();
    feed.setSymbols(['DOGEUSDT']);
    feed.start();
    const s2 = sockets[1]!;
    s2.emit('open');
    s2.emit('message', { data: JSON.stringify({ id: 9, result: [] }) });
    assert.equal(s2.closed, true);
    assert.match(feed.health().lastError ?? '', /订阅列表为空/);

    // 3) Keepalive send failure triggers backoff retry
    feed.stop();
    feed.setSymbols(['DOGEUSDT']);
    feed.start();
    const s3 = sockets[2]!;
    s3.ws.send = () => { throw new Error('broken pipe'); };
    s3.emit('open');
    mono += 31_000; wall += 31_000;
    feed.checkWatchdog();
    assert.equal(s3.closed, true);
    assert.match(feed.health().lastError ?? '', /保活发送失败/);

    // 4) 23h50m periodic rotation reconnects cleanly while receiving business ticks
    feed.stop();
    feed.setSymbols(['DOGEUSDT']);
    feed.start();
    const s4 = sockets[3]!;
    s4.emit('open');
    const beforePeriodic = sockets.length;
    mono += (23 * 60 + 50) * 60_000; wall += (23 * 60 + 50) * 60_000;
    // Deliver a fresh market tick right before periodic check so silence check does not fire first
    s4.emit('message', {
      data: JSON.stringify({
        stream: 'dogeusdt@bookTicker',
        data: { e: 'bookTicker', u: 1, s: 'DOGEUSDT', b: '0.1', B: '10', a: '0.11', A: '10', T: wall },
      }),
    });
    feed.checkWatchdog();
    assert.equal(s4.closed, true);
    assert.equal(sockets.length, beforePeriodic + 1);

    // 5) Multi-shard (>80 symbols) shrink while shard 2 is in backoff retry forces reconnectAll (P2-2)
    feed.stop();
    const many = Array.from({ length: 90 }, (_, i) => `SYM${i}USDT`);
    feed.setSymbols(many);
    feed.start();
    const shardStart = sockets.length - 2;
    sockets[shardStart]!.emit('open');
    sockets[shardStart + 1]!.emit('open');
    // Shard 2 disconnects -> enters pendingRetries=1
    sockets[shardStart + 1]!.emit('close');
    const countBeforeShrink = sockets.length;
    // Shrink to 1 symbol: MUST reconnectAll (increment generation, abort shard 2 retry), NOT hot UNSUBSCRIBE
    feed.setSymbols(['SYM0USDT']);
    assert.equal(sockets.length, countBeforeShrink + 1);
    assert.equal(sockets[shardStart]!.closed, true);
  } finally {
    feed.stop();
  }
});

// ---- 7. BinanceBookFeed multi-shard freshness, wall-clock jump, post-UNSUBSCRIBE drop, shrink safety ----

test('BinanceBookFeed 多分片独立保鲜、墙钟跳变拒收、退订在途帧丢弃与多分片缩容防旧分片复活', () => {
  let wall = 1_700_000_000_000;
  let mono = 100_000;
  const { factory, sockets } = makeMockWsFactory();
  const feed = new BinanceBookFeed({ wsFactory: factory, now: () => wall, monoNow: () => mono });

  try {
    // 190 altcoins -> splits into 2 shards (179 + 11), BOTH shards include BTCUSDT heartbeat canary
    const syms = Array.from({ length: 190 }, (_, i) => `ALT${String(i).padStart(3, '0')}USDT`);
    feed.setSymbols(syms);
    feed.start();
    assert.equal(sockets.length, 2);
    assert.ok(sockets[0]!.url.includes('btcusdt@bookTicker'));
    assert.ok(sockets[1]!.url.includes('btcusdt@bookTicker'));
    sockets[0]!.emit('open');
    sockets[1]!.emit('open');

    // Feed initial ticks on both shards via real WS message events
    sockets[0]!.emit('message', { data: JSON.stringify({ data: { s: 'BTCUSDT', b: '60000', a: '60001', T: wall } }) });
    sockets[0]!.emit('message', { data: JSON.stringify({ data: { s: 'ALT000USDT', b: '1.00', a: '1.01', T: wall } }) });
    sockets[1]!.emit('message', { data: JSON.stringify({ data: { s: 'BTCUSDT', b: '60000', a: '60001', T: wall } }) });
    sockets[1]!.emit('message', { data: JSON.stringify({ data: { s: 'ALT185USDT', b: '2.00', a: '2.01', T: wall } }) });
    assert.ok(feed.getFreshBook('ALT000USDT', 1_500, 60_000));
    assert.ok(feed.getFreshBook('ALT185USDT', 1_500, 60_000));

    // Advance 2s: ONLY Shard 1 receives BTCUSDT; Shard 2 goes silent (> 1.5s)!
    wall += 2_000; mono += 2_000;
    sockets[0]!.emit('message', { data: JSON.stringify({ data: { s: 'BTCUSDT', b: '60001', a: '60002', T: wall } }) });
    // Shard 1 symbol stays fresh (quiet altcoin within 60s), Shard 2 symbol immediately rejected (P1-2)!
    assert.ok(feed.getFreshBook('ALT000USDT', 1_500, 60_000));
    assert.equal(feed.getFreshBook('ALT185USDT', 1_500, 60_000), null);

    // Wall-clock jump while monotonic clock stays frozen (VM wake): isFresh & getFreshBook immediately reject (P1-2)
    wall += 5_000;
    assert.equal(feed.isFresh(1_500), false);
    assert.equal(feed.getFreshBook('ALT000USDT', 1_500, 60_000), null);

    // Multi-shard shrink while Shard 2 is in backoff retry forces reconnectAll (P2-2)
    sockets[1]!.emit('close');
    const beforeShrink = sockets.length;
    feed.setSymbols(['ALT000USDT']);
    assert.equal(sockets.length, beforeShrink + 1);
    assert.equal(sockets[0]!.closed, true);

    // Single shard open -> hot UNSUBSCRIBE drops in-flight WS frames for removed symbol (P2-4)
    const activeSock = sockets[beforeShrink]!;
    activeSock.emit('open');
    feed.setSymbols(['ALT000USDT', 'ALT001USDT']);
    feed.setSymbols(['ALT000USDT']);
    activeSock.emit('message', { data: JSON.stringify({ data: { s: 'ALT001USDT', b: '3.00', a: '3.01', T: wall } }) });
    assert.equal(feed.getBook('ALT001USDT'), null);
  } finally {
    feed.stop();
  }
});

// ---- 8. Shadow GTX budget, live hedge retry REST force, engine shadow E2E & lifecycle stop ----------

test('影子 GTX 拒单不耗刷新配额、实盘对冲重试强制 REST、引擎影子 WS 端到端成交与停流生命周期', async () => {
  const dir = tempDir();
  let clock = 1_700_000_000_000;
  let mono = 50_000;
  const sig = new AbortController().signal;
  const store = openWickStore(dir, () => clock);
  const binFeed = new BinanceBookFeed({ now: () => clock, monoNow: () => mono });
  const astFeed = new AsterPublicFeed({ now: () => clock, monoNow: () => mono });

  try {
    // 1) Shadow GTX -5022 reject must NOT burn maxRestRefreshPerMin (P2-3)
    const config: WickConfig = {
      ...DEFAULT_WICK_CONFIG,
      maxRestRefreshPerMin: 3,
      tierA: { bps: 80, notionalUsd: 2_000, maxSymbolSideUsd: 8_000 },
    };
    const algo = makeUniverseEntry('ALGOUSDT', clock);
    const doge = makeUniverseEntry('DOGEUSDT', clock);
    const quoter = new WickQuoter({
      asterAccountId: 'shadow-acc',
      aster: makeFakeAsterApi({}, () => clock),
      feed: binFeed,
      getAsterBook: (symbol, maxAgeMs) => astFeed.getBook(symbol, maxAgeMs),
      store,
      onFill: () => {},
      now: () => clock,
    });
    binFeed.ingestPayload({ s: 'BTCUSDT', b: '60000', a: '60001', T: clock });
    binFeed.ingestPayload({ s: 'ALGOUSDT', b: '0.1999', a: '0.2001', T: clock });
    binFeed.ingestPayload({ s: 'DOGEUSDT', b: '0.1999', a: '0.2001', T: clock });
    // ALGOUSDT ask=0.1900 crosses buy -> locally rejected; ALGOUSDT sell (1) + DOGEUSDT buy/sell (2) = 3 slots fit budget!
    astFeed.ingestPayload({ e: 'bookTicker', u: 1, s: 'ALGOUSDT', b: '0.1898', B: '100', a: '0.1900', A: '100', T: clock });
    astFeed.ingestPayload({ e: 'bookTicker', u: 1, s: 'DOGEUSDT', b: '0.1999', B: '100', a: '0.2001', A: '100', T: clock });

    await quoter.reconcileAll({ universe: [algo, doge], config, mode: 'shadow', canOpenNew: true, blockedSymbols: new Set(), signal: sig });
    assert.equal(quoter.listSlotSummaries().filter(s => s.symbol === 'ALGOUSDT' && s.side === 'buy').length, 0);
    assert.equal(quoter.listSlotSummaries().filter(s => s.symbol === 'ALGOUSDT' && s.side === 'sell').length, 1);
    // Without P2-3 fix, the rejected ALGOUSDT buy would have burned 1 of 3 budget leaving DOGEUSDT short 1 slot!
    assert.equal(quoter.listSlotSummaries().filter(s => s.symbol === 'DOGEUSDT').length, 2);

    // 2) Live hedger: attempt 1 uses quiet WS book (0 REST), attempt 2 & 3 force live REST quote (P2-5)
    let restQuoteCalls = 0;
    let placeAttempts = 0;
    const binance = makeFakeBinanceConnector({
      quote: async symbol => {
        restQuoteCalls++;
        return { venue: 'binance', symbol, bid: '0.1999', ask: '0.2001', receivedAt: clock, sourceTime: clock, connectionGeneration: 1, sequence: 1, complete: true };
      },
      place: async (_b, req, opts) => {
        opts.beforeSend();
        placeAttempts++;
        if (placeAttempts < 3) {
          return {
            clientOrderId: req.clientOrderId, remoteId: `bn-${placeAttempts}`, symbol: req.symbol, side: req.side,
            quantity: req.quantity, filledQuantity: '0', averagePrice: null, status: 'canceled', terminal: true, updatedAt: clock,
          };
        }
        return {
          clientOrderId: req.clientOrderId, remoteId: `bn-${placeAttempts}`, symbol: req.symbol, side: req.side,
          quantity: req.quantity, filledQuantity: req.quantity, averagePrice: '0.2001', status: 'filled', terminal: true, updatedAt: clock,
        };
      },
    });
    const hedger = new WickHedger({
      binance, binanceBinding: BINDING, feed: binFeed, store,
      getRules: symbol => makeRules(symbol),
      onPositionRepriced: () => {}, onFillOpened: () => {}, onHaltRequired: reason => assert.fail(reason), onAlert: () => {},
      now: () => clock,
    });
    // Quiet ALGOUSDT for 20s while BTCUSDT stays fresh
    clock += 20_000; mono += 20_000;
    binFeed.ingestPayload({ s: 'BTCUSDT', b: '60000', a: '60001', T: clock });
    await hedger.handleAsterFill({
      clientOrderId: 'wk-c1-retry-rest', exchangeOrderId: 'ast-retry-1', symbol: 'ALGOUSDT',
      side: 'buy', filledQty: '100', avgPrice: '0.1960', status: 'filled',
      tradeTime: clock, receivedAt: clock, mode: 'live',
    }, DEFAULT_WICK_CONFIG, sig);
    assert.equal(placeAttempts, 3);
    assert.equal(restQuoteCalls, 2); // attempt 1 used WS cache, attempts 2 & 3 forced live REST quote!
  } finally {
    astFeed.stop();
    binFeed.stop();
    store.close();
    cleanDir(dir);
  }

  // 3) WickEngine shadow E2E WS fill + pause / emergencyCancel stop asterFeed lifecycle (P2-1)
  const dir2 = tempDir();
  const binMock = makeMockWsFactory();
  const astMock = makeMockWsFactory();
  const entry = makeUniverseEntry('ALGOUSDT', clock);
  const engine = new WickEngine({
    dataDir: dir2,
    asterAccountName: 'wick',
    asterAccountId: '0x2222',
    binanceSource: 'oil',
    binanceBinding: BINDING,
    aster: makeFakeAsterApi({}, () => clock),
    binance: makeFakeBinanceConnector(),
    l205Check: async () => ({ blocked: new Map() }),
    wsFactory: binMock.factory,
    asterWsFactory: astMock.factory,
    now: () => clock,
    log: () => undefined,
  });

  try {
    await engine.initialize(sig);
    engine.scanner.scan = async () => ({ scannedAt: clock, active: [entry], excluded: [], l205BlockedSymbols: [], error: null });
    const started = await engine.start({ mode: 'shadow', requestId: 'sh-start-1', expectedSessionId: engine.stateView().sessionId }, 'sess-sh');
    assert.equal(started.status, 'shadow');
    assert.equal(engine.asterFeed.health().startedAt !== null, true);

    binMock.sockets[0]!.emit('open');
    astMock.sockets[0]!.emit('open');
    engine.feed.ingestPayload({ s: 'BTCUSDT', b: '60000', a: '60001', T: clock });
    engine.feed.ingestPayload({ s: 'ALGOUSDT', b: '0.1999', a: '0.2001', T: clock });
    engine.asterFeed.ingestPayload({ e: 'bookTicker', u: 1, s: 'ALGOUSDT', b: '0.1999', B: '100', a: '0.2001', A: '100', T: clock });

    await engine.quoter.reconcileAll({
      universe: [entry],
      config: engine.stateView().config,
      mode: 'shadow',
      canOpenNew: true,
      blockedSymbols: new Set(),
      signal: sig,
    });
    const buyT1 = engine.quoter.listSlotSummaries().find(s => s.side === 'buy' && s.tier === 1)!;
    assert.ok(buyT1.price);

    // Real-time Aster @aggTrade wick hits buyT1 -> triggers shadow fill -> opens & hedges shadow position
    engine.asterFeed.ingestPayload({ e: 'aggTrade', s: 'ALGOUSDT', a: 777, p: buyT1.price, q: '500', T: clock, m: true });
    // Wait briefly for async hedger.handleAsterFill microtasks
    for (let i = 0; i < 20 && engine.store.listActivePositions('shadow').length === 0; i++) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    const shadowPositions = engine.store.listActivePositions('shadow');
    assert.equal(shadowPositions.length, 1);
    assert.equal(shadowPositions[0]!.symbol, 'ALGOUSDT');
    assert.equal(shadowPositions[0]!.status, 'hedged');

    // pause() stops asterFeed cleanly (P2-1)
    const paused = await engine.pause({ requestId: 'sh-pause-1', expectedSessionId: engine.stateView().sessionId }, 'sess-sh');
    assert.equal(paused.status, 'paused');
    assert.equal(engine.asterFeed.health().startedAt, null);
    assert.equal(engine.asterFeed.health().connected, false);

    // start() restarts asterFeed, then emergencyCancel() stops it again (P2-1)
    await engine.start({ mode: 'shadow', requestId: 'sh-start-2', expectedSessionId: engine.stateView().sessionId }, 'sess-sh');
    assert.ok(engine.asterFeed.health().startedAt !== null);
    const halted = await engine.emergencyCancel({ requestId: 'sh-emg-1', expectedSessionId: engine.stateView().sessionId, reason: '测试急停' }, 'sess-sh');
    assert.equal(halted.status, 'halted');
    assert.equal(engine.asterFeed.health().startedAt, null);
    assert.equal(engine.asterFeed.health().connected, false);
  } finally {
    await engine.drain();
    cleanDir(dir2);
  }
});

// ---- 9. Multi-route racing, monotonic `u` dedup, slow-replica keepalive, fault isolation & hot delta ----

interface MockDirectWs {
  url: string;
  options: LowLatencyWsOptions | undefined;
  ws: LowLatencySocket;
  sent: string[];
  closed: boolean;
  open: () => void;
  message: (payload: unknown) => void;
  error: (message?: string) => void;
  closeFromPeer: () => void;
}

function makeMockDirectWsFactory(): {
  factory: (url: string, options?: LowLatencyWsOptions) => LowLatencySocket;
  sockets: MockDirectWs[];
} {
  const sockets: MockDirectWs[] = [];
  const factory = (url: string, options?: LowLatencyWsOptions): LowLatencySocket => {
    const sent: string[] = [];
    let state = 0;
    const item: MockDirectWs = {
      url,
      options,
      sent,
      closed: false,
      ws: {
        lowLatency: true,
        get readyState() { return state; },
        onopen: null,
        onmessage: null,
        onerror: null,
        onclose: null,
        send(data: string) {
          if (state !== 1) throw new Error('socket not open');
          sent.push(data);
        },
        close() {
          item.closed = true;
          state = 3;
        },
      },
      open() {
        state = 1;
        item.ws.onopen?.({});
      },
      message(payload: unknown) {
        const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
        item.ws.onmessage?.({ data: text });
      },
      error(message = 'mock reset') {
        item.ws.onerror?.({ message });
      },
      closeFromPeer() {
        state = 3;
        item.closed = true;
        item.ws.onclose?.({});
      },
    };
    sockets.push(item);
    return item.ws;
  };
  return { factory, sockets };
}

test('BinanceBookFeed 多路多 IP 竞速、备用入口回退、CONNECTING 热订阅补齐、按 u 去重保活与单路故障隔离', async () => {
  let wall = 1_700_000_000_000;
  let mono = 200_000;
  const { factory, sockets } = makeMockDirectWsFactory();
  const ticks: string[] = [];
  const outages: string[] = [];

  const feed = new BinanceBookFeed({
    wsFactory: factory,
    connections: 3,
    resolveIps: async () => ['10.10.0.1', '10.10.0.2', '10.10.0.3'],
    now: () => wall,
    monoNow: () => mono,
    onTick: tick => ticks.push(`${tick.symbol}:${tick.bid}/${tick.ask}`),
    onOutage: reason => outages.push(reason),
  });

  try {
    const ips = await feed.warmIps();
    assert.deepEqual(ips, ['10.10.0.1', '10.10.0.2', '10.10.0.3']);

    feed.setSymbols(['ALGOUSDT']);
    feed.start();
    assert.equal(sockets.length, 3);
    assert.ok(sockets[0]!.url.startsWith('wss://fstream.binance.com/stream?streams='));
    assert.ok(sockets[1]!.url.startsWith('wss://fstream.binance.com/market/stream?streams='));
    assert.ok(sockets[2]!.url.startsWith('wss://fstream.binance.com/stream?streams='));
    assert.equal(sockets[0]!.options?.ip, '10.10.0.1');
    assert.equal(sockets[1]!.options?.ip, '10.10.0.2');
    assert.equal(sockets[2]!.options?.ip, '10.10.0.3');

    // Replica 1 (/market/stream) fails handshake while 0 & 2 are still CONNECTING -> zero startup outage, falls back to /stream
    sockets[1]!.error('HTTP 404');
    sockets[1]!.closeFromPeer();
    assert.equal(outages.length, 0);
    assert.equal(feed.health().outageCount, 0);

    // Open Replica 0 while Replica 2 stays CONNECTING, then hot-swap ALGOUSDT -> DOGEUSDT
    sockets[0]!.open();
    feed.setSymbols(['DOGEUSDT']);
    assert.ok(sockets[0]!.sent.some(s => s.includes('"UNSUBSCRIBE"') && s.includes('algousdt@bookTicker')));
    assert.ok(sockets[0]!.sent.some(s => s.includes('"SUBSCRIBE"') && s.includes('dogeusdt@bookTicker')));

    // Now Replica 2 finishes handshake -> automatically reconciles UNSUBSCRIBE algousdt + SUBSCRIBE dogeusdt on open!
    sockets[2]!.open();
    assert.ok(sockets[2]!.sent.some(s => s.includes('"UNSUBSCRIBE"') && s.includes('algousdt@bookTicker')));
    assert.ok(sockets[2]!.sent.some(s => s.includes('"SUBSCRIBE"') && s.includes('dogeusdt@bookTicker')));

    // Wait for Replica 1 backoff retry (~1000ms for attempt=1) -> falls back to primary /stream with latest DOGEUSDT URL
    await new Promise(resolve => setTimeout(resolve, 1_120));
    assert.equal(sockets.length, 4);
    assert.ok(sockets[3]!.url.startsWith('wss://fstream.binance.com/stream?streams='));
    assert.ok(sockets[3]!.url.includes('dogeusdt@bookTicker'));
    assert.ok(!sockets[3]!.url.includes('algousdt@bookTicker'));
    sockets[3]!.open();

    assert.equal(feed.health().transport, 'direct');
    assert.equal(feed.health().activeConnections, 3);
    assert.equal(feed.health().targetConnections, 3);

    // Replica 0 wins race for u=500 (T = wall - 10, E = wall - 7 -> queue=3ms, rawLag=10ms)
    sockets[0]!.message({ stream: 'dogeusdt@bookTicker', data: { s: 'DOGEUSDT', u: 500, b: '0.1000', B: '100', a: '0.1002', A: '100', T: wall - 10, E: wall - 7 } });
    sockets[0]!.message({ stream: 'btcusdt@bookTicker', data: { s: 'BTCUSDT', u: 900, b: '95000', B: '10', a: '95001', A: '10', T: wall - 8, E: wall - 6 } });
    assert.equal(ticks.length, 2);

    // 8s later: Replica 0 advances DOGEUSDT to u=501; 20ms later healthy backup Replica 2 delivers duplicate u=501 (caught up -> kept alive),
    // while congested Zombie Replica 3 delivers 8s-stale u=499 (rejected from keepalive -> kicked out by 15s watchdog!)
    wall += 8_000; mono += 8_000;
    sockets[0]!.message({ stream: 'dogeusdt@bookTicker', data: { s: 'DOGEUSDT', u: 501, b: '0.1010', B: '100', a: '0.1012', A: '100', T: wall - 8, E: wall - 6 } });
    wall += 20; mono += 20;
    sockets[2]!.message({ stream: 'dogeusdt@bookTicker', data: { s: 'DOGEUSDT', u: 501, b: '0.1010', B: '100', a: '0.1012', A: '100', T: wall - 28, E: wall - 26 } });
    sockets[3]!.message({ stream: 'dogeusdt@bookTicker', data: { s: 'DOGEUSDT', u: 499, b: '0.0990', B: '100', a: '0.0992', A: '100', T: wall - 8_030, E: wall - 8_027 } });
    assert.equal(ticks.length, 3);
    assert.equal(feed.getBook('DOGEUSDT')?.bid, '0.101');

    // Another 8s later (16.02s > 15s since open): Replica 2 (8s age) survives watchdog, Zombie Replica 3 (16.02s age) is kicked out with 0 outages!
    wall += 8_000; mono += 8_000;
    sockets[0]!.message({ stream: 'btcusdt@bookTicker', data: { s: 'BTCUSDT', u: 901, b: '95002', B: '10', a: '95003', A: '10', T: wall - 6, E: wall - 4 } });
    (feed as unknown as { checkWatchdog: () => void }).checkWatchdog();
    assert.equal(sockets[2]!.closed, false);
    assert.equal(sockets[3]!.closed, true);
    assert.equal(outages.length, 0);

    const h1 = feed.health();
    assert.equal(h1.dedupDropped, 2);
    assert.equal(h1.exchangeQueueMs?.n, 4);
    assert.equal(h1.exchangeQueueMs?.p50, 2);
    assert.equal(h1.rawLagMs?.p50, 8);

    // Single-replica close on Replica 0 -> books stay warm & 0 outages while healthy Replica 2 stays open
    sockets[0]!.closeFromPeer();
    assert.equal(outages.length, 0);
    assert.equal(feed.health().activeConnections, 1);
    assert.ok(feed.getFreshBook('DOGEUSDT', 1_500, 60_000));

    // Protocol error on the LAST healthy replica (Replica 2) immediately clears books and fires onOutage once
    sockets[2]!.message({ code: 3, msg: 'Invalid request' });
    assert.equal(sockets[2]!.closed, true);
    assert.equal(outages.length, 1);
    assert.equal(feed.health().outageCount, 1);
    assert.equal(feed.getFreshBook('DOGEUSDT', 1_500, 60_000), null);
  } finally {
    feed.stop();
  }
});

// ---- 10. Pure quantity-change fast path, plateau spike accuracy, BTC 60s decay & engine fault isolation ----

test('纯量变快路径：跳过报价扫描但保活盘口与录制，横盘后急拉动量不漏检、BTC 60s 熔断准时衰减，引擎单路断连不误撤单', async () => {
  let clock = 1_700_000_000_000;
  let mono = 300_000;
  let tickCalls = 0;
  let qtyCalls = 0;
  let lastMomentum = { change1sBps: 0, range1sBps: 0 };

  const feed = new BinanceBookFeed({
    now: () => clock,
    monoNow: () => mono,
    onTick: (_tick, m) => {
      tickCalls++;
      lastMomentum = { change1sBps: m.change1sBps, range1sBps: m.range1sBps };
    },
    onQtyHeartbeat: () => {
      qtyCalls++;
    },
  });

  // Initial price tick for ALGOUSDT (mid = 0.2000)
  feed.ingestPayload({ s: 'ALGOUSDT', u: 1, b: '0.1999', B: '1000', a: '0.2001', A: '1000', T: clock });
  assert.equal(tickCalls, 1);
  assert.equal(qtyCalls, 0);

  // 30 pure quantity-change frames across 3,000ms -> skips onTick, fires onQtyHeartbeat, keeps book fresh
  for (let i = 1; i <= 30; i++) {
    clock += 100;
    mono += 100;
    feed.ingestPayload({
      s: 'ALGOUSDT',
      u: 1 + i,
      b: '0.1999',
      B: String(1000 + i * 50),
      a: '0.2001',
      A: String(900 + i * 20),
      T: clock,
    });
  }
  assert.equal(tickCalls, 1);
  assert.equal(qtyCalls, 30);
  assert.equal(feed.health().priceUnchangedTicks, 30);
  assert.equal(feed.getBook('ALGOUSDT', 500)?.bidQty, '2500');

  // Sudden +200 bps spike 20ms later (within <50ms of the last qty tick!) must still measure +200 bps 1s move accurately
  clock += 20;
  mono += 20;
  feed.ingestPayload({ s: 'ALGOUSDT', u: 32, b: '0.2039', B: '500', a: '0.2041', A: '500', T: clock });
  assert.equal(tickCalls, 2);
  assert.ok(lastMomentum.change1sBps > 195 && lastMomentum.change1sBps < 205, `expected ~200 bps, got ${lastMomentum.change1sBps}`);
  assert.ok(lastMomentum.range1sBps > 195 && lastMomentum.range1sBps < 205, `expected ~200 bps, got ${lastMomentum.range1sBps}`);

  // BTCUSDT -250 bps crash latches range60sBps, then decays cleanly to ~0 after >60s of pure-qty ticks
  feed.ingestPayload({ s: 'BTCUSDT', u: 100, b: '60000', B: '10', a: '60002', A: '10', T: clock });
  clock += 200;
  mono += 200;
  feed.ingestPayload({ s: 'BTCUSDT', u: 101, b: '58500', B: '10', a: '58502', A: '10', T: clock });
  assert.ok(feed.getMomentum('BTCUSDT').range60sBps > 240);

  clock += 61_000;
  mono += 61_000;
  feed.ingestPayload({ s: 'BTCUSDT', u: 102, b: '58500', B: '15', a: '58502', A: '12', T: clock });
  assert.ok(feed.getMomentum('BTCUSDT').range60sBps < 1, `expected BTC 60s range decay to ~0, got ${feed.getMomentum('BTCUSDT').range60sBps}`);

  // WickEngine with wsConnections=3: single-route disconnect does NOT trigger wsOutageGuarded or cancel resting quotes
  const dir = tempDir();
  const sig = new AbortController().signal;
  const binMock = makeMockWsFactory();
  const astMock = makeMockWsFactory();
  const entry = makeUniverseEntry('ALGOUSDT', clock);
  const engine = new WickEngine({
    dataDir: dir,
    asterAccountName: 'wick-multi-ws',
    asterAccountId: '0x3333',
    binanceSource: 'oil',
    binanceBinding: BINDING,
    aster: makeFakeAsterApi({}, () => clock),
    binance: makeFakeBinanceConnector(),
    l205Check: async () => ({ blocked: new Map() }),
    wsFactory: binMock.factory,
    wsConnections: 3,
    asterWsFactory: astMock.factory,
    now: () => clock,
    log: () => undefined,
  });

  try {
    await engine.initialize(sig);
    engine.scanner.scan = async () => ({ scannedAt: clock, active: [entry], excluded: [], l205BlockedSymbols: [], error: null });
    await engine.start({ mode: 'shadow', requestId: 'mw-start-1', expectedSessionId: engine.stateView().sessionId }, 'sess-mw');
    assert.equal(binMock.sockets.length, 3);
    binMock.sockets[0]!.emit('open');
    binMock.sockets[1]!.emit('open');
    binMock.sockets[2]!.emit('open');
    astMock.sockets[0]!.emit('open');

    const nowTs = Date.now();
    binMock.sockets[0]!.emit('message', { data: JSON.stringify({ data: { s: 'BTCUSDT', u: 1, b: '60000', B: '10', a: '60001', A: '10', T: nowTs } }) });
    binMock.sockets[0]!.emit('message', { data: JSON.stringify({ data: { s: 'ALGOUSDT', u: 1, b: '0.1999', B: '100', a: '0.2001', A: '100', T: nowTs } }) });
    astMock.sockets[0]!.emit('message', { data: JSON.stringify({ data: { e: 'bookTicker', u: 1, s: 'ALGOUSDT', b: '0.1999', B: '100', a: '0.2001', A: '100', T: nowTs } }) });

    await engine.quoter.reconcileAll({
      universe: [entry],
      config: engine.stateView().config,
      mode: 'shadow',
      canOpenNew: true,
      blockedSymbols: new Set(),
      signal: sig,
    });
    assert.ok(engine.stateView().activeQuotes.length > 0);
    assert.equal(engine.stateView().wsOutageGuarded, false);

    // 1 of 3 Binance WS routes drops -> wsOutageGuarded stays false and quotes remain resting!
    binMock.sockets[0]!.emit('close');
    assert.equal(engine.stateView().wsOutageGuarded, false);
    assert.equal(engine.stateView().feedHealth.activeConnections, 2);
    assert.ok(engine.stateView().activeQuotes.length > 0);

    // Remaining 2 routes also drop -> wsOutageGuarded engages and cancels all quotes immediately
    binMock.sockets[1]!.emit('close');
    binMock.sockets[2]!.emit('close');
    for (let i = 0; i < 20 && engine.stateView().activeQuotes.length > 0; i++) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(engine.stateView().wsOutageGuarded, true);
    assert.equal(engine.stateView().activeQuotes.length, 0);
  } finally {
    await engine.drain();
    cleanDir(dir);
  }
});

// ---- 11. Stale duplicate freshness guard (P1), watchdog all-stale outage, emptyCloseStreaks & send failures (P2) ----

test('防滞后旧帧伪装新鲜度、看门狗全静默断流、连续空断连指数退避、热订阅单路 send 异常隔离与跨域名 IP 隔离', async () => {
  let wall = 1_700_000_000_000;
  let mono = 400_000;
  const { factory, sockets } = makeMockDirectWsFactory();
  const outages: string[] = [];

  const feed = new BinanceBookFeed({
    wsFactory: factory,
    connections: 2,
    wsBases: ['wss://fstream.binance.com/stream?streams=', 'wss://alt.example.com/stream?streams='],
    resolveIps: async () => ['10.20.0.1'],
    now: () => wall,
    monoNow: () => mono,
    onOutage: r => outages.push(r),
  });

  try {
    await feed.warmIps();
    feed.setSymbols(['ALGOUSDT']);
    feed.start();
    assert.equal(sockets.length, 2);
    // P3-1: primary host receives resolved IP, cross-host alternate base does NOT bind primary host IP
    assert.equal(sockets[0]!.options?.ip, '10.20.0.1');
    assert.equal(sockets[1]!.options?.ip, undefined);

    sockets[0]!.open();
    sockets[1]!.open();
    sockets[0]!.message({ data: { s: 'ALGOUSDT', u: 10, b: '0.2000', B: '100', a: '0.2002', A: '100', T: wall - 5, E: wall - 3 } });
    assert.equal(feed.isFresh(1_500), true);
    assert.ok(feed.getFreshBook('ALGOUSDT', 1_500, 60_000));

    // P1: Upstream stalls for 3s (> 1.5s bookFreshnessMs); zombie Replica 1 dribbles duplicate u=10 and older u=9
    wall += 3_000; mono += 3_000;
    sockets[1]!.message({ data: { s: 'ALGOUSDT', u: 10, b: '0.2000', B: '100', a: '0.2002', A: '100', T: wall - 3_005, E: wall - 3_003 } });
    sockets[1]!.message({ data: { s: 'ALGOUSDT', u: 9, b: '0.1995', B: '100', a: '0.1997', A: '100', T: wall - 3_020, E: wall - 3_018 } });
    assert.equal(feed.isFresh(1_500), false, '去重丢弃的滞后旧帧绝不能延长全局新鲜度');
    assert.equal(feed.getFreshBook('ALGOUSDT', 1_500, 60_000), null);

    // P2-1: Advance past 15s with only stale duplicate frames -> watchdog retires BOTH stale replicas, clears book, fires onOutage once
    wall += 13_000; mono += 13_000;
    sockets[1]!.message({ data: { s: 'ALGOUSDT', u: 10, b: '0.2000', B: '100', a: '0.2002', A: '100', T: wall - 16_005 } });
    (feed as unknown as { checkWatchdog: () => void }).checkWatchdog();
    assert.equal(sockets[0]!.closed, true);
    assert.equal(sockets[1]!.closed, true);
    assert.equal(outages.length, 1);
    assert.equal(feed.getBook('ALGOUSDT'), null);
  } finally {
    feed.stop();
  }

  // P2-2: emptyCloseStreaks exponential backoff (1st empty close after open = 500ms, 2nd consecutive empty close = 1000ms)
  const emptyMock = makeMockDirectWsFactory();
  const feed2 = new BinanceBookFeed({ wsFactory: emptyMock.factory, connections: 1, now: () => wall, monoNow: () => mono });
  try {
    feed2.setSymbols(['BTCUSDT']);
    feed2.start();
    assert.equal(emptyMock.sockets.length, 1);
    emptyMock.sockets[0]!.open();
    emptyMock.sockets[0]!.closeFromPeer(); // 1st empty close -> 500ms retry
    await new Promise(resolve => setTimeout(resolve, 620));
    assert.equal(emptyMock.sockets.length, 2);

    emptyMock.sockets[1]!.open();
    emptyMock.sockets[1]!.closeFromPeer(); // 2nd empty close -> escalates to 1000ms retry
    await new Promise(resolve => setTimeout(resolve, 650));
    assert.equal(emptyMock.sockets.length, 2, '第 2 次连续空断连退避应升级为 1000ms，650ms 时不应重连');
    await new Promise(resolve => setTimeout(resolve, 500));
    assert.equal(emptyMock.sockets.length, 3);
  } finally {
    feed2.stop();
  }

  // P2-3: Partial ws.send throw in setSymbols isolates broken replica + CONNECTING socket without send() reopens cleanly
  let sockIdx = 0;
  const customSockets: Array<{ url: string; closed: boolean; open: () => void }> = [];
  const outages3: string[] = [];
  const feed3 = new BinanceBookFeed({
    connections: 2,
    onOutage: r => outages3.push(r),
    wsFactory: url => {
      const idx = sockIdx++;
      const listeners = new Map<string, Set<(ev: unknown) => void>>();
      const rec = {
        url,
        closed: false,
        open() {
          wsObj.readyState = 1;
          for (const fn of [...(listeners.get('open') ?? [])]) fn({});
        },
      };
      const wsObj: WsLike = {
        readyState: 0,
        addEventListener(type, fn) {
          let s = listeners.get(type);
          if (!s) { s = new Set(); listeners.set(type, s); }
          s.add(fn);
        },
        removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
        ...(idx === 0
          ? { send() { throw new Error('broken write'); } }
          : idx === 1
            ? { send() {} }
            : {}), // idx >= 2 omits send() to test CONNECTING no-send reopen fallback
        close() {
          rec.closed = true;
          wsObj.readyState = 3;
        },
      };
      customSockets.push(rec);
      return wsObj;
    },
  });
  try {
    feed3.setSymbols(['ALGOUSDT']);
    feed3.start();
    customSockets[0]!.open();
    customSockets[1]!.open();
    // Replica 0 send throws, Replica 1 send succeeds -> Replica 0 retired without outage, Replica 1 stays open
    feed3.setSymbols(['ALGOUSDT', 'DOGEUSDT']);
    assert.equal(customSockets[0]!.closed, true);
    assert.equal(customSockets[1]!.closed, false);
    assert.equal(outages3.length, 0);

    // Wait for Replica 0 replacement (customSockets[2], which has no send()), mutate symbols while it is CONNECTING, then open it
    await new Promise(resolve => setTimeout(resolve, 620));
    assert.equal(customSockets.length, 3);
    feed3.setSymbols(['DOGEUSDT']);
    customSockets[2]!.open(); // lacks send() -> immediately closes and schedules retry with updated URL
    assert.equal(customSockets[2]!.closed, true);
    await new Promise(resolve => setTimeout(resolve, 620));
    assert.equal(customSockets.length, 4);
    assert.ok(customSockets[3]!.url.includes('dogeusdt@bookTicker') && !customSockets[3]!.url.includes('algousdt@bookTicker'));
  } finally {
    feed3.stop();
  }
});

test('BinanceBookFeed 防毒化前置去重（L100/L223）与 readLocalBinanceL205 语句/规则缓存 fail-closed 校验', () => {
  let clock = 1_700_000_000_000;
  let mono = 50_000;
  const feed = new BinanceBookFeed({
    connections: 1,
    now: () => clock,
    monoNow: () => mono,
    wsFactory: () => ({ readyState: 1, addEventListener() {}, removeEventListener() {}, close() {} }),
  });
  try {
    assert.equal(feed.ingestPayload({ s: 'ETHUSDT', u: 100, b: '3000.10', B: '5.0', a: '3000.20', A: '4.0', T: clock }), true);

    // 携带超大 u 的畸形数值帧与倒挂盘口帧（bid > ask）必须被拒且绝不能污染 lastUpdateId 或伪增 dedupDropped
    assert.equal(feed.ingestPayload({ s: 'ETHUSDT', u: 999_999_999, b: 'NaN', B: '5.0', a: '3000.20', A: '4.0', T: clock + 1 }), false);
    assert.equal(feed.ingestPayload({ s: 'ETHUSDT', u: 999_999_999, b: '-10', B: '5.0', a: '3000.20', A: '4.0', T: clock + 1 }), false);
    assert.equal(feed.ingestPayload({ s: 'ETHUSDT', u: 999_999_999, b: '3001.00', B: '5.0', a: '3000.20', A: '4.0', T: clock + 1 }), false);
    assert.equal(feed.health().dedupDropped, 0);

    // 后续正常递增 u=101 仍被正常接纳（证明 lastUpdateId 未被超大 u 毒化）
    clock += 10; mono += 10;
    assert.equal(feed.ingestPayload({ s: 'ETHUSDT', u: 101, b: '3000.30', B: '5.0', a: '3000.40', A: '4.0', T: clock }), true);
    assert.equal(feed.getBook('ETHUSDT')?.bid, '3000.3');

    // 合法字段的重复帧（u <= 101）前置快速去重并计入 dedupDropped；非法字段的旧 u 帧拒绝且不计入 dedupDropped
    assert.equal(feed.ingestPayload({ s: 'ETHUSDT', u: 101, b: '3000.30', B: '5.0', a: '3000.40', A: '4.0', T: clock }), false);
    assert.equal(feed.ingestPayload({ s: 'ETHUSDT', u: 100, b: 'bad_num', B: '5.0', a: '3000.40', A: '4.0', T: clock }), false);
    assert.equal(feed.health().dedupDropped, 1);
  } finally {
    feed.stop();
  }

  // readLocalBinanceL205：缓存预编译语句与规则解析后仍保持新规则即时可见，且缺 symbol 或损坏 JSON 严格 fail-closed 抛错
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`
      CREATE TABLE locks (resource TEXT PRIMARY KEY);
      CREATE TABLE native_spread_rules (id TEXT PRIMARY KEY, ended INTEGER NOT NULL, json TEXT NOT NULL);
    `);
    db.prepare('INSERT INTO locks VALUES (?)').run('binance:10008899:SOLUSDT');
    db.prepare('INSERT INTO native_spread_rules VALUES (?, ?, ?)').run(
      'r1',
      0,
      JSON.stringify({ ticket: { symbol: 'ADA', longVenue: 'binance', shortVenue: 'bybit' } }),
    );
    db.prepare('INSERT INTO native_spread_rules VALUES (?, ?, ?)').run(
      'r2',
      0,
      JSON.stringify({ ticket: { symbol: 'XRPUSDT', longVenue: 'okx', shortVenue: 'bybit' } }),
    );
    const first = readLocalBinanceL205(db, 'binance:10008899');
    const second = readLocalBinanceL205(db, 'binance:10008899');
    assert.deepEqual([...first.keys()].sort(), ['ADAUSDT', 'SOLUSDT']);
    assert.deepEqual([...second.keys()].sort(), ['ADAUSDT', 'SOLUSDT']);

    // 插入缺 symbol 的活动 Binance 规则 -> 必须 fail-closed 抛出异常
    db.prepare('INSERT INTO native_spread_rules VALUES (?, ?, ?)').run(
      'r_bad_empty',
      0,
      JSON.stringify({ ticket: { symbol: '  ', longVenue: 'binance', shortVenue: 'okx' } }),
    );
    assert.throws(() => readLocalBinanceL205(db, 'binance:10008899'), /缺少 symbol/);

    // 替换为损坏 JSON -> 同样 fail-closed 抛错
    db.prepare('UPDATE native_spread_rules SET ended = 1 WHERE id = ?').run('r_bad_empty');
    db.prepare('INSERT INTO native_spread_rules VALUES (?, ?, ?)').run('r_bad_json', 0, '{corrupt');
    assert.throws(() => readLocalBinanceL205(db, 'binance:10008899'));
  } finally {
    db.close();
  }
});

test('WickQuoter 影子模式批量事务失败回滚：store.tx 内写库抛错时 SQLite 与内存槽位保持原子一致，故障恢复后正常挂撤', async () => {
  const dir = tempDir();
  let clock = 1_700_000_000_000;
  let mono = 60_000;
  const sig = new AbortController().signal;
  const store = openWickStore(dir, () => clock);
  const binFeed = new BinanceBookFeed({
    connections: 1,
    now: () => clock,
    monoNow: () => mono,
    wsFactory: () => ({ readyState: 1, addEventListener() {}, removeEventListener() {}, close() {} }),
  });
  const astFeed = new AsterPublicFeed({
    now: () => clock,
    monoNow: () => mono,
    wsFactory: () => ({ readyState: 1, addEventListener() {}, removeEventListener() {}, close() {} }),
  });

  try {
    const origUpsert = store.upsertOrder.bind(store);
    let failOnNthUpsert = 0;
    let upsertSeq = 0;
    let injectedErr = 'SQLITE_IOERR: simulated write failure';
    store.upsertOrder = record => {
      upsertSeq++;
      if (failOnNthUpsert > 0 && upsertSeq === failOnNthUpsert) {
        throw new Error(injectedErr);
      }
      origUpsert(record);
    };

    const quoter = new WickQuoter({
      asterAccountId: 'shadow-rollback-acc',
      aster: makeFakeAsterApi({}, () => clock),
      feed: binFeed,
      getAsterBook: (symbol, maxAgeMs) => astFeed.getBook(symbol, maxAgeMs),
      store,
      onFill: () => undefined,
      now: () => clock,
    });
    const config: WickConfig = {
      ...DEFAULT_WICK_CONFIG,
      tierA: { bps: 80, notionalUsd: 2_000, maxSymbolSideUsd: 8_000 },
    };
    const universe = [makeUniverseEntry('ALGOUSDT', clock), makeUniverseEntry('DOGEUSDT', clock)];
    binFeed.ingestPayload({ s: 'BTCUSDT', b: '60000', a: '60001', T: clock });
    binFeed.ingestPayload({ s: 'ALGOUSDT', b: '0.1999', a: '0.2001', T: clock });
    binFeed.ingestPayload({ s: 'DOGEUSDT', b: '0.1999', a: '0.2001', T: clock });
    astFeed.ingestPayload({ e: 'bookTicker', u: 1, s: 'ALGOUSDT', b: '0.1999', B: '100', a: '0.2001', A: '100', T: clock });
    astFeed.ingestPayload({ e: 'bookTicker', u: 1, s: 'DOGEUSDT', b: '0.1999', B: '100', a: '0.2001', A: '100', T: clock });

    // 1) 批量挂单第 3 笔写库抛错：前 2 笔 SQLite 写入必须整批回滚，且内存 4 槽位全为空（afterCommit 不执行）
    upsertSeq = 0;
    failOnNthUpsert = 3;
    await assert.rejects(
      () => quoter.reconcileAll({ universe, config, mode: 'shadow', canOpenNew: true, blockedSymbols: new Set(), signal: sig }),
      /SQLITE_IOERR/,
    );
    assert.equal(store.listActiveOrders('shadow').length, 0, 'store.tx 抛错后 SQLite 不得残留半批影子挂单');
    assert.equal(quoter.activeOrderCount(), 0, 'store.tx 抛错后内存槽位不得提前写入未提交订单');
    assert.ok(quoter.listSlotSummaries().every(s => s.clientOrderId === null));

    // 故障解除后重试挂单：4 个槽位全部成功落库并同步内存
    failOnNthUpsert = 0;
    await quoter.reconcileAll({ universe, config, mode: 'shadow', canOpenNew: true, blockedSymbols: new Set(), signal: sig });
    assert.equal(quoter.activeOrderCount(), 4);
    assert.equal(store.listActiveOrders('shadow').length, 4);
    const committedIds = quoter.listSlotSummaries().map(s => s.clientOrderId!).sort();

    // 2) 批量撤单第 3 笔写库抛错：前 2 笔 canceled 更新必须回滚回 new，内存 4 槽位与 orderToSlot 原样保留
    upsertSeq = 0;
    failOnNthUpsert = 3;
    injectedErr = 'SQLITE_BUSY: simulated database locked';
    await assert.rejects(() => quoter.cancelAll('shadow', sig), /SQLITE_BUSY/);
    assert.equal(store.listActiveOrders('shadow').length, 4, '撤单事务回滚后 SQLite 4 笔订单仍为活跃态');
    assert.equal(quoter.activeOrderCount(), 4, '撤单事务回滚后内存 4 槽位仍保持挂载');
    assert.deepEqual(quoter.listSlotSummaries().map(s => s.clientOrderId!).sort(), committedIds);

    // 故障解除后重试撤单：4 个槽位一次性干净撤除
    failOnNthUpsert = 0;
    await quoter.cancelAll('shadow', sig);
    assert.equal(quoter.activeOrderCount(), 0);
    assert.equal(store.listActiveOrders('shadow').length, 0);
  } finally {
    astFeed.stop();
    binFeed.stop();
    store.close();
    cleanDir(dir);
  }
});

// ---- 12. Aster liquidity floors, Aster-side tier caps, scoring & Quoter live spread/depth guards ----

test('Aster 流动性底线、Aster 侧分级上限、排序评分、Quoter 实时点差/深度限额保护与旧配置兼容', async () => {
  // 1) normalizeWickConfig backward compatibility & balanced L1 preset
  const legacyNorm = normalizeWickConfig({ minAsterVol24hUsd: 80_000, unknownLegacyKey: 123 });
  assert.equal(legacyNorm.minAsterVol24hUsd, 80_000);
  assert.equal(legacyNorm.minAsterDepth50BpsUsd, 1_200);
  assert.equal(legacyNorm.maxAsterSpreadBps, 35);
  assert.equal(legacyNorm.minAsterTrades24h, 300);
  assert.equal('unknownLegacyKey' in (legacyNorm as unknown as Record<string, unknown>), false);
  assert.equal(DEFAULT_WICK_CONFIG.minAsterVol24hUsd, 200_000);
  assert.equal(applyBalancedL1Preset(configToDraft(DEFAULT_WICK_CONFIG)).minAsterVol24hUsd, '200000');

  // 2) UniverseScanner: rejects ZKUSDT/BABYUSDT profiles (even when BABYUSDT is in allowlist),
  //    caps Aster-thin coins from Tier A down to B/C, and ranks healthy liquid coins ahead of thin ones.
  const scanClock = 1_700_000_000_000;
  const sig = new AbortController().signal;
  const syms = ['ZKUSDT', 'BABYUSDT', 'CAPBUSDT', 'GOODAUSDT', 'THINCUSDT'];
  const asterMeta: Record<string, { vol: string; trades: number; bid: string; ask: string; qty: string }> = {
    ZKUSDT: { vol: '63900', trades: 120, bid: '0.9995', ask: '1.0005', qty: '3000' },
    BABYUSDT: { vol: '250000', trades: 600, bid: '0.9973', ask: '1.0027', qty: '480' },
    CAPBUSDT: { vol: '320000', trades: 800, bid: '0.9991', ask: '1.0009', qty: '2600' },
    GOODAUSDT: { vol: '1200000', trades: 3500, bid: '0.9998', ask: '1.0002', qty: '9000' },
    THINCUSDT: { vol: '210000', trades: 400, bid: '0.9986', ask: '1.0014', qty: '1500' },
  };
  const asterScan = makeFakeAsterApi({
    allLimitRules: async (): Promise<AsterContractSummary[]> => syms.map(symbol => ({
      symbol, baseAsset: symbol.slice(0, -4), quoteAsset: 'USDT', status: 'TRADING',
      contractType: 'PERPETUAL', underlyingType: 'COIN',
      tickSize: '0.0001', minPrice: '0.0001', maxPrice: '100000',
      quantityStep: '1', minQuantity: '1', maxQuantity: '1000000', minNotional: '5',
      percentPriceUp: '1.15', percentPriceDown: '0.85', tradable: true, supportsGtx: true, supportsHidden: false,
    })),
    tickers24h: async (): Promise<AsterTicker24h[]> => syms.map(symbol => ({
      symbol, lastPrice: '1.0000', quoteVolume: asterMeta[symbol]!.vol, count: asterMeta[symbol]!.trades,
    })),
    premiumIndex: async (): Promise<AsterPremiumIndex[]> => syms.map(symbol => ({
      symbol, markPrice: '1.0000', indexPrice: '1.0000', lastFundingRate: '0.0001', nextFundingTime: scanClock + 3_600_000,
    })),
    depth: async (symbol): Promise<AsterDepth> => {
      const m = asterMeta[symbol]!;
      return { symbol, bids: [[m.bid, m.qty]], asks: [[m.ask, m.qty]], lastUpdateId: 1, venueTime: scanClock, receivedAt: scanClock };
    },
  }, () => scanClock);
  const binFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes('exchangeInfo')) {
      return new Response(JSON.stringify({
        symbols: syms.map(symbol => ({
          symbol, baseAsset: symbol.slice(0, -4), quoteAsset: 'USDT', marginAsset: 'USDT', status: 'TRADING',
          contractType: 'PERPETUAL', underlyingType: 'COIN', underlyingSubType: [],
          filters: [
            { filterType: 'PRICE_FILTER', tickSize: '0.0001' },
            { filterType: 'LOT_SIZE', stepSize: '1', minQty: '1', maxQty: '1000000' },
            { filterType: 'MARKET_LOT_SIZE', stepSize: '1', minQty: '1', maxQty: '1000000' },
            { filterType: 'MIN_NOTIONAL', notional: '5' },
          ],
        })),
      }));
    }
    if (url.includes('ticker/24hr')) {
      return new Response(JSON.stringify(syms.map(symbol => ({ symbol, lastPrice: '1.0000', quoteVolume: '50000000' }))));
    }
    if (url.includes('premiumIndex')) {
      return new Response(JSON.stringify(syms.map(symbol => ({
        symbol, markPrice: '1.0000', indexPrice: '1.0000', lastFundingRate: '0.0001', nextFundingTime: scanClock + 3_600_000,
      }))));
    }
    return new Response(JSON.stringify({ bids: [['0.9999', '60000']], asks: [['1.0001', '60000']] }));
  };
  const scanner = new UniverseScanner({ aster: asterScan, fetchImpl: binFetch, l205Check: async () => ({ blocked: new Map() }), now: () => scanClock });
  const scanCfg: WickConfig = {
    ...DEFAULT_WICK_CONFIG,
    allowlist: ['BABYUSDT'],
  };
  const snap = await scanner.scan(scanCfg, new Map(), sig);
  assert.ok(snap.excluded.some(e => e.symbol === 'ZKUSDT'), 'ZKUSDT 低成交量/低笔数须被排除');
  assert.ok(snap.excluded.some(e => e.symbol === 'BABYUSDT'), 'BABYUSDT 深度不足且宽点差，即使在白名单也须硬排除');
  const goodA = snap.active.find(a => a.symbol === 'GOODAUSDT');
  const capB = snap.active.find(a => a.symbol === 'CAPBUSDT');
  const thinC = snap.active.find(a => a.symbol === 'THINCUSDT');
  assert.ok(goodA && capB && thinC);
  assert.equal(goodA.tier, 'A');
  assert.notEqual(capB.tier, 'A', 'Aster 深度/成交量不足 A 档上限须降档');
  assert.equal(thinC.tier, 'C', 'Aster 仅 $1,500 深度 / 28 bps 点差须降入 C 档');
  assert.ok(goodA.score > capB.score && capB.score > thinC.score, '高流动低点差标的排序评分须严格高于薄盘宽点差标的');

  // 3) Quoter: live Aster WS spread guard (pause > 35 bps, urgent cancel > 52.5 bps) + 0.4 * asterDepth50BpsUsd notional cap
  const dir = tempDir();
  let clock = 1_700_000_000_000;
  let mono = 10_000;
  const store = openWickStore(dir, () => clock);
  const binFeed = new BinanceBookFeed({ now: () => clock, monoNow: () => mono });
  const astFeed = new AsterPublicFeed({ now: () => clock, monoNow: () => mono });
  try {
    const thinEntry: UniverseSymbolEntry = {
      ...makeUniverseEntry('ALGOUSDT', clock),
      tier: 'A',
      asterDepth50BpsUsd: 1_500,
    };
    const qCfg: WickConfig = {
      ...DEFAULT_WICK_CONFIG,
      maxAsterSpreadBps: 35,
      tierA: { bps: 80, notionalUsd: 2_000, maxSymbolSideUsd: 8_000 },
    };
    const quoter = new WickQuoter({
      asterAccountId: 'shadow-guard-acc',
      aster: makeFakeAsterApi({}, () => clock),
      feed: binFeed,
      getAsterBook: (symbol, maxAgeMs) => astFeed.getBook(symbol, maxAgeMs),
      store,
      onFill: () => undefined,
      now: () => clock,
    });
    binFeed.ingestPayload({ s: 'BTCUSDT', b: '60000', a: '60001', T: clock });
    binFeed.ingestPayload({ s: 'ALGOUSDT', b: '0.1999', a: '0.2001', T: clock });
    astFeed.ingestPayload({ e: 'bookTicker', u: 1, s: 'ALGOUSDT', b: '0.1999', B: '5000', a: '0.2001', A: '5000', T: clock });

    // Depth cap: 1500 * 0.4 = $600 < $2000 tierA.notionalUsd
    await quoter.reconcileAll({ universe: [thinEntry], config: qCfg, mode: 'shadow', canOpenNew: true, blockedSymbols: new Set(), signal: sig });
    const slots = quoter.listSlotSummaries();
    assert.equal(slots.length, 2);
    for (const s of slots) {
      const notional = Number(s.price!) * Number(s.qty!);
      assert.ok(notional <= 605 && notional >= 550, `预期挂单额受 0.4 * asterDepth 封顶约 $600，实际 $${notional.toFixed(2)}`);
    }

    // Spread 42 bps (> 35, <= 52.5): pauses new placement while keeping existing resting orders
    clock += 1_000; mono += 1_000;
    binFeed.ingestPayload({ s: 'BTCUSDT', b: '60000', a: '60001', T: clock });
    astFeed.ingestPayload({ e: 'bookTicker', u: 2, s: 'ALGOUSDT', b: '0.1996', B: '5000', a: '0.20044', A: '5000', T: clock });
    await quoter.reconcileAll({ universe: [thinEntry], config: qCfg, mode: 'shadow', canOpenNew: true, blockedSymbols: new Set(), signal: sig });
    assert.equal(quoter.activeOrderCount(), 2, '中度宽点差暂停新挂但不误撤已有挂单');

    // Spread 65 bps (> max(35*1.5, 50) = 52.5): urgently cancels existing resting orders
    clock += 1_000; mono += 1_000;
    binFeed.ingestPayload({ s: 'BTCUSDT', b: '60000', a: '60001', T: clock });
    astFeed.ingestPayload({ e: 'bookTicker', u: 3, s: 'ALGOUSDT', b: '0.1990', B: '5000', a: '0.2003', A: '5000', T: clock });
    await quoter.reconcileAll({ universe: [thinEntry], config: qCfg, mode: 'shadow', canOpenNew: true, blockedSymbols: new Set(), signal: sig });
    assert.equal(quoter.activeOrderCount(), 0, '极端宽点差须立即紧急撤单');
  } finally {
    astFeed.stop();
    binFeed.stop();
    store.close();
    cleanDir(dir);
  }
});

// ---- 13. Funding cost-benefit exit (BABYUSDT profile vs high funding tight book) ----

test('资金费成本收益比平仓：BABYUSDT 6.2 bps 资金费拒绝扫 +211 bps 真空盘口；高资金费低点差触发平仓', async () => {
  const dir = tempDir();
  let clock = 1_700_000_000_000;
  let mono = 10_000;
  const sig = new AbortController().signal;
  const store = openWickStore(dir, () => clock);
  const feed = new BinanceBookFeed({ now: () => clock, monoNow: () => mono });
  try {
    const placedOrders: { timeInForce: string; side: string; price: string }[] = [];
    const aster = makeFakeAsterApi({
      placeLimit: async (_acc, req, opts) => {
        opts.beforeSend();
        placedOrders.push({ timeInForce: req.timeInForce ?? 'GTX', side: req.side, price: req.price });
        return {
          clientOrderId: req.clientOrderId, orderId: `ast-${placedOrders.length}`, symbol: req.symbol,
          side: req.side, positionSide: 'BOTH', status: req.timeInForce === 'IOC' ? 'filled' : 'new',
          price: req.price, quantity: req.quantity,
          filledQuantity: req.timeInForce === 'IOC' ? req.quantity : '0',
          averagePrice: req.timeInForce === 'IOC' ? req.price : null, updateTime: clock,
        };
      },
      cancelOrder: async (_acc, symbol, cid, opts) => {
        opts.beforeSend();
        const ord = store.getOrder(cid)!;
        return {
          clientOrderId: cid, orderId: ord.exchangeOrderId ?? 'ast-c', symbol, side: ord.side, positionSide: 'BOTH',
          status: 'canceled', price: ord.price, quantity: ord.qty, filledQuantity: ord.filledQty,
          averagePrice: ord.avgPrice, updateTime: clock,
        };
      },
    }, () => clock);
    const binance = makeFakeBinanceConnector();
    const hedger = new WickHedger({
      binance, binanceBinding: BINDING, feed, store,
      getRules: sym => makeRules(sym),
      onPositionRepriced: () => {}, onFillOpened: () => {}, onHaltRequired: () => {}, onAlert: () => {},
      now: () => clock,
    });

    // 1) BABYUSDT scenario: short_aster, netRate = 0.062% (6.2 bps), astAsk +211 bps, astBid +150 bps
    let curAstBook = { bid: '0.2030', ask: '0.2042', mid: '0.2036' };
    let curEntry: UniverseSymbolEntry = {
      ...makeUniverseEntry('BABYUSDT', clock),
      asterFundingRatePct: -0.052,
      binanceFundingRatePct: 0.01,
      nextFundingTime: clock + 4 * 60_000,
    };
    const unwinder = new WickUnwinder({
      asterAccountId: 'acc', aster, binance, hedger, feed,
      getAsterBook: () => curAstBook,
      store,
      getUniverseEntry: () => curEntry,
      onPositionClosed: () => {}, onHaltRequired: () => {}, onAlert: () => {},
      now: () => clock,
    });
    const posId = 'pos-baby-funding';
    store.upsertPosition({
      id: posId, mode: 'live', symbol: 'BABYUSDT', direction: 'short_aster', status: 'hedged',
      asterQty: '1000', asterAvgPrice: '0.2016', asterNotional: '201.6', asterClosedQty: '0', asterCloseAvgPrice: null,
      binanceQty: '1000', binanceAvgPrice: '0.2000', binanceNotional: '200.0', binanceClosedQty: '0', binanceCloseAvgPrice: null,
      residualQty: '0', entrySpreadBps: 80.8, exitSpreadBps: null, realizedPnlUsd: null, feesUsd: null, netPnlUsd: null,
      openedAt: clock - 10 * 60_000, hedgedAt: clock - 10 * 60_000, unwindingAt: null, closedAt: null, attentionReason: null, updatedAt: clock,
    });
    feed.ingestPayload({ s: 'BTCUSDT', b: '60000', a: '60001', T: clock });
    feed.ingestPayload({ s: 'BABYUSDT', b: '0.2000', a: '0.2001', T: clock });

    await unwinder.tick(DEFAULT_WICK_CONFIG, sig);
    assert.equal(store.getPosition(posId)?.status, 'hedged', 'BABYUSDT 6.2bps 资金费远小于 211bps 扫单成本，不得触发平仓');
    assert.equal(placedOrders.length, 0);

    // 2) High funding (50 bps) + tight healthy book (taker +10 bps, BBO 5 bps):
    //    maker_first at 3m -> places passive GTX Maker; at 30s -> upgrades to IOC and closes!
    curEntry = {
      ...curEntry,
      asterFundingRatePct: -0.49,
      binanceFundingRatePct: 0.01,
      nextFundingTime: clock + 3 * 60_000,
    };
    curAstBook = { bid: '0.2001', ask: '0.2002', mid: '0.20015' };
    await unwinder.tick(DEFAULT_WICK_CONFIG, sig);
    assert.equal(store.getPosition(posId)?.status, 'unwinding');
    assert.equal(placedOrders.length, 1);
    assert.equal(placedOrders[0]!.timeInForce, 'GTX', '距结算 >60s 时 maker_first 优先挂 Maker 避险');

    // Advance to 30s before funding -> upgrades to IOC
    clock += 150_000; mono += 150_000;
    feed.ingestPayload({ s: 'BTCUSDT', b: '60000', a: '60001', T: clock });
    feed.ingestPayload({ s: 'BABYUSDT', b: '0.2000', a: '0.2001', T: clock });
    await unwinder.tick(DEFAULT_WICK_CONFIG, sig);
    assert.equal(placedOrders.some(o => o.timeInForce === 'IOC'), true, '高资金费低点差且临近结算须升级 IOC');
    assert.equal(store.getPosition(posId)?.status, 'closed');
  } finally {
    feed.stop();
    store.close();
    cleanDir(dir);
  }
});

// ---- 14. Split reversion, computeMakerUnwindPrice guardrails, 3-stage timeout & shadow maker unwind ----

test('分口径回归、computeMakerUnwindPrice 护栏、三级超时真空保护与影子 Maker 平仓生命周期', async () => {
  // 1) computeMakerUnwindPrice guardrails
  // ZKUSDT vacuum buy: astBid=0.9900 lagging binBid=1.0000, astAsk=1.0125 -> improves to fairPx 1.0000 (<= ceilPx 1.0020, < astAsk)
  assert.equal(computeMakerUnwindPrice({
    closeSide: 'buy', astBid: '0.9900', astAsk: '1.0125', binBid: '1.0000', binAsk: '1.0001',
    tickSize: '0.0001', allowedMakerSpreadBps: 20, aggressive: false,
  }), '1');
  // Buy capped by ceilPx even when astBid exceeds ceilPx (both normal & aggressive)
  assert.equal(computeMakerUnwindPrice({
    closeSide: 'buy', astBid: '1.0050', astAsk: '1.0100', binBid: '1.0000', binAsk: '1.0001',
    tickSize: '0.0001', allowedMakerSpreadBps: 20, aggressive: true,
  }), '1.002');
  // Aggressive buy on normal book steps 1 tick ahead of astBid (NOT jumping straight to ceilPx!)
  assert.equal(computeMakerUnwindPrice({
    closeSide: 'buy', astBid: '1.0000', astAsk: '1.0020', binBid: '1.0000', binAsk: '1.0001',
    tickSize: '0.0001', allowedMakerSpreadBps: 20, aggressive: true,
  }), '1.0001');
  // Symmetric sell: capped by floorPx when astAsk is too low, improves toward binAsk on wide lagged book
  assert.equal(computeMakerUnwindPrice({
    closeSide: 'sell', astBid: '0.9880', astAsk: '1.0100', binBid: '0.9999', binAsk: '1.0000',
    tickSize: '0.0001', allowedMakerSpreadBps: 20, aggressive: false,
  }), '1');
  assert.equal(computeMakerUnwindPrice({
    closeSide: 'sell', astBid: '0.9900', astAsk: '0.9950', binBid: '0.9999', binAsk: '1.0000',
    tickSize: '0.0001', allowedMakerSpreadBps: 20, aggressive: true,
  }), '0.998');

  // 2) Live 3-stage timeout & vacuum protection + forceUnwind bypass
  const dir = tempDir();
  let clock = 1_700_000_000_000;
  let mono = 10_000;
  const sig = new AbortController().signal;
  const store = openWickStore(dir, () => clock);
  const feed = new BinanceBookFeed({ now: () => clock, monoNow: () => mono });
  try {
    let marketCalls = 0;
    let iocCalls = 0;
    let cancelCalls = 0;
    const alerts: { cat: string; text: string }[] = [];
    const halts: string[] = [];
    const aster = makeFakeAsterApi({
      placeLimit: async (_acc, req, opts) => {
        opts.beforeSend();
        if (req.timeInForce === 'IOC') iocCalls++;
        return {
          clientOrderId: req.clientOrderId, orderId: `ast-${clock}`, symbol: req.symbol,
          side: req.side, positionSide: 'BOTH', status: req.timeInForce === 'IOC' ? 'filled' : 'new',
          price: req.price, quantity: req.quantity,
          filledQuantity: req.timeInForce === 'IOC' ? req.quantity : '0',
          averagePrice: req.timeInForce === 'IOC' ? req.price : null, updateTime: clock,
        };
      },
      placeMarket: async (_acc, req, opts) => {
        opts.beforeSend();
        marketCalls++;
        return {
          clientOrderId: req.clientOrderId, orderId: `ast-m-${clock}`, symbol: req.symbol,
          side: req.side, positionSide: 'BOTH', status: 'filled', price: '0.2025', quantity: req.quantity,
          filledQuantity: req.quantity, averagePrice: '0.2025', updateTime: clock,
        };
      },
      cancelOrder: async (_acc, symbol, cid, opts) => {
        opts.beforeSend();
        cancelCalls++;
        const ord = store.getOrder(cid)!;
        return {
          clientOrderId: cid, orderId: ord.exchangeOrderId ?? 'ast-c', symbol, side: ord.side, positionSide: 'BOTH',
          status: 'canceled', price: ord.price, quantity: ord.qty, filledQuantity: ord.filledQty,
          averagePrice: ord.avgPrice, updateTime: clock,
        };
      },
    }, () => clock);
    const binance = makeFakeBinanceConnector();
    const hedger = new WickHedger({
      binance, binanceBinding: BINDING, feed, store,
      getRules: sym => makeRules(sym),
      onPositionRepriced: () => {}, onFillOpened: () => {}, onHaltRequired: r => halts.push(r), onAlert: () => {},
      now: () => clock,
    });
    // ZKUSDT vacuum book: astBid=0.2000 (0 bps vs binBid!), astAsk=0.2025 (+125 bps vacuum!)
    let astBook = { bid: '0.2000', ask: '0.2025', mid: '0.20125' };
    const unwinder = new WickUnwinder({
      asterAccountId: 'acc', aster, binance, hedger, feed,
      getAsterBook: () => astBook,
      store,
      getUniverseEntry: sym => makeUniverseEntry(sym, clock),
      onPositionClosed: () => {},
      onHaltRequired: r => halts.push(r),
      onAlert: (cat, text) => alerts.push({ cat, text }),
      now: () => clock,
    });
    const cfg: WickConfig = { ...DEFAULT_WICK_CONFIG, maxHoldMinutes: 20, makerUnwindTimeoutSec: 60 };
    const posId = 'pos-zk-vacuum';
    store.upsertPosition({
      id: posId, mode: 'live', symbol: 'ZKUSDT', direction: 'short_aster', status: 'hedged',
      asterQty: '1000', asterAvgPrice: '0.2015', asterNotional: '201.5', asterClosedQty: '0', asterCloseAvgPrice: null,
      binanceQty: '1000', binanceAvgPrice: '0.2000', binanceNotional: '200.0', binanceClosedQty: '0', binanceCloseAvgPrice: null,
      residualQty: '0', entrySpreadBps: 74.9, exitSpreadBps: null, realizedPnlUsd: null, feesUsd: null, netPnlUsd: null,
      openedAt: clock - 20 * 60_000, hedgedAt: clock - 20 * 60_000, unwindingAt: null, closedAt: null, attentionReason: null, updatedAt: clock,
    });
    feed.ingestPayload({ s: 'BTCUSDT', b: '60000', a: '60001', T: clock });
    feed.ingestPayload({ s: 'ZKUSDT', b: '0.2000', a: '0.2001', T: clock });

    // Stage 1 (hardTimeout reached): enters aggressive Maker grace period (0 IOC, 0 MARKET)
    await unwinder.tick(cfg, sig);
    assert.equal(store.getPosition(posId)?.status, 'unwinding');
    assert.equal(iocCalls, 0);
    assert.equal(marketCalls, 0);

    // Stage 2 (after 60s grace, book still vacuum): emits fault alert once, stays in extended Maker (0 IOC/MARKET)
    clock += 65_000; mono += 65_000;
    feed.ingestPayload({ s: 'BTCUSDT', b: '60000', a: '60001', T: clock });
    feed.ingestPayload({ s: 'ZKUSDT', b: '0.2000', a: '0.2001', T: clock });
    await unwinder.tick(cfg, sig);
    assert.equal(alerts.filter(a => a.cat === 'fault' && a.text.includes('盘口真空保护')).length, 1);
    assert.equal(store.getPosition(posId)?.status, 'unwinding');
    assert.equal(iocCalls, 0);
    assert.equal(marketCalls, 0);

    // After 300s extended vacuum window expires: live mode cancels maker & escalates attention (still 0 IOC/MARKET!)
    clock += 305_000; mono += 305_000;
    feed.ingestPayload({ s: 'BTCUSDT', b: '60000', a: '60001', T: clock });
    feed.ingestPayload({ s: 'ZKUSDT', b: '0.2000', a: '0.2001', T: clock });
    await unwinder.tick(cfg, sig);
    assert.equal(store.getPosition(posId)?.status, 'attention');
    assert.equal(iocCalls, 0);
    assert.equal(marketCalls, 0);
    assert.ok(cancelCalls >= 1);

    // Operator forceUnwind ALWAYS bypasses vacuum guard and closes immediately
    const forcedPosId = 'pos-zk-force';
    store.upsertPosition({
      id: forcedPosId, mode: 'live', symbol: 'ZKUSDT', direction: 'short_aster', status: 'hedged',
      asterQty: '1000', asterAvgPrice: '0.2015', asterNotional: '201.5', asterClosedQty: '0', asterCloseAvgPrice: null,
      binanceQty: '1000', binanceAvgPrice: '0.2000', binanceNotional: '200.0', binanceClosedQty: '0', binanceCloseAvgPrice: null,
      residualQty: '0', entrySpreadBps: 74.9, exitSpreadBps: null, realizedPnlUsd: null, feesUsd: null, netPnlUsd: null,
      openedAt: clock - 5 * 60_000, hedgedAt: clock - 5 * 60_000, unwindingAt: null, closedAt: null, attentionReason: null, updatedAt: clock,
    });
    const forcedRes = await unwinder.forceUnwind(forcedPosId, cfg, sig);
    assert.equal(forcedRes.status, 'closed');
    assert.ok(iocCalls >= 1);

    // 3) Shadow Maker unwind: partial WS fill -> dust completion auto-cancel -> order-detail reconciliation
    //    PLUS untracked orphan shadow unwind order cleanup + cancelAllMakerUnwinds never calls live aster.cancelOrder
    const shadowPosId = 'pos-shadow-maker';
    store.upsertPosition({
      id: shadowPosId, mode: 'shadow', symbol: 'ALGOUSDT', direction: 'short_aster', status: 'hedged',
      asterQty: '1000', asterAvgPrice: '0.2016', asterNotional: '201.6', asterClosedQty: '0', asterCloseAvgPrice: null,
      binanceQty: '1000', binanceAvgPrice: '0.2000', binanceNotional: '200.0', binanceClosedQty: '0', binanceCloseAvgPrice: null,
      residualQty: '0', entrySpreadBps: 80, exitSpreadBps: null, realizedPnlUsd: null, feesUsd: null, netPnlUsd: null,
      openedAt: clock - 60_000, hedgedAt: clock - 60_000, unwindingAt: null, closedAt: null, attentionReason: null, updatedAt: clock,
    });
    // Seed matching catch order + hedge so order-detail reconciles 100%
    store.upsertOrder({
      clientOrderId: 'wk-c1-shadow-m', exchangeOrderId: 'shadow-wk-c1-shadow-m', mode: 'shadow', symbol: 'ALGOUSDT',
      role: 'catch', orderType: 'GTX', tier: 1, side: 'sell', price: '0.2016', qty: '1000',
      filledQty: '1000', accountedQty: '1000', accountedNotional: '201.6', avgPrice: '0.2016',
      anchorPrice: '0.2000', targetBps: 80, status: 'filled', statusAt: clock - 60_000, reportAt: clock - 60_000,
      accountedAt: clock - 60_000, positionId: shadowPosId, createdAt: clock - 60_000, updatedAt: clock - 60_000, closedAt: clock - 60_000,
    });
    store.insertHedge({
      clientOrderId: 'wh-h1-shadow-m', positionId: shadowPosId, mode: 'shadow', role: 'hedge', attempt: 1,
      symbol: 'ALGOUSDT', side: 'buy', orderType: 'LIMIT_IOC', limitPrice: '0.2000', qty: '1000',
      filledQty: '1000', accountedNotional: '200.0', avgPrice: '0.2000', feeUsd: '0.0800', status: 'filled',
      remoteId: 'shadow-wh-h1-shadow-m', sentAt: clock - 60_000, ackAt: clock - 60_000, fillTriggerAt: clock - 60_000, error: null,
    });
    // Seed an untracked historical non-terminal shadow unwind order (simulating restart)
    store.upsertOrder({
      clientOrderId: 'wk-u0-orphan', exchangeOrderId: 'shadow-wk-u0-orphan', mode: 'shadow', symbol: 'ALGOUSDT',
      role: 'unwind', orderType: 'GTX', tier: 0, side: 'buy', price: '0.1999', qty: '1000',
      filledQty: '0', accountedQty: '0', accountedNotional: '0', avgPrice: null,
      anchorPrice: '0.1999', targetBps: 0, status: 'new', statusAt: clock - 30_000,
      positionId: shadowPosId, createdAt: clock - 30_000, updatedAt: clock - 30_000, closedAt: null,
    });
    astBook = { bid: '0.2000', ask: '0.2025', mid: '0.20125' }; // makerExitSpreadBps = 0 bps (reverted!), taker = +125 bps (vacuum!)
    feed.ingestPayload({ s: 'ALGOUSDT', b: '0.2000', a: '0.2001', T: clock });

    await unwinder.tick(cfg, sig);
    assert.equal(store.getOrder('wk-u0-orphan')?.status, 'canceled', '重启残留影子平仓单须自动作废');
    assert.equal(store.getPosition(shadowPosId)?.status, 'unwinding');

    // cancelAllMakerUnwinds must cancel shadow order locally without touching aster.cancelOrder
    const cancelCallsBefore = cancelCalls;
    await unwinder.cancelAllMakerUnwinds(sig, cfg);
    assert.equal(cancelCalls, cancelCallsBefore, '影子模式撤平仓挂单不得调用实盘 aster.cancelOrder');

    // Re-place shadow maker and fill in two partial WS trades (600 + 350 = 950, remaining 50 * 0.2 = $10 < $15 -> auto-close!)
    await unwinder.tick(cfg, sig);
    const activeMaker = store.listOrdersForPosition(shadowPosId).find(o => o.role === 'unwind' && o.status === 'new')!;
    assert.ok(activeMaker, '应挂出新的影子 GTX 平仓单');
    unwinder.handleShadowAsterAggTrade(
      { symbol: 'ALGOUSDT', aggTradeId: 1, price: activeMaker.price, qty: '600', isBuyerMaker: true, tradeTime: clock, receivedAt: clock, monoAt: mono },
      cfg, sig,
    );
    for (let i = 0; i < 20 && store.getPosition(shadowPosId)?.asterClosedQty !== '600'; i++) {
      await new Promise(r => setTimeout(r, 10));
    }
    assert.equal(store.getPosition(shadowPosId)?.asterClosedQty, '600');
    assert.equal(store.getPosition(shadowPosId)?.binanceClosedQty, '600');
    assert.equal(store.getOrder(activeMaker.clientOrderId)?.status, 'partially-filled');

    unwinder.handleShadowAsterAggTrade(
      { symbol: 'ALGOUSDT', aggTradeId: 2, price: activeMaker.price, qty: '350', isBuyerMaker: true, tradeTime: clock, receivedAt: clock, monoAt: mono },
      cfg, sig,
    );
    for (let i = 0; i < 20 && store.getPosition(shadowPosId)?.status !== 'closed'; i++) {
      await new Promise(r => setTimeout(r, 10));
    }
    assert.equal(store.getPosition(shadowPosId)?.status, 'closed');
    assert.equal(store.getOrder(activeMaker.clientOrderId)?.status, 'canceled', '余量低于 $15 自动完结时须将部分成交影子挂单标为 canceled');

    const astDet = positionOrdersView(store, shadowPosId, { leg: 'aster', after: null, limit: 20, mode: 'shadow' });
    const bnDet = positionOrdersView(store, shadowPosId, { leg: 'binance', after: null, limit: 20, mode: 'shadow' });
    assert.equal(astDet.gaps.length, 0, `Aster 账单缺口：${astDet.gaps.join('; ')}`);
    assert.ok(astDet.totals.every(t => t.matches), 'Aster 双腿对账须一致');
    assert.equal(bnDet.gaps.length, 0, `Binance 账单缺口：${bnDet.gaps.join('; ')}`);
    assert.ok(bnDet.totals.every(t => t.matches), 'Binance 双腿对账须一致');
  } finally {
    feed.stop();
    store.close();
    cleanDir(dir);
  }
});

// ---- 15. Shadow volume-capped catch matching, dust filtering, same-ms cancel race & reconciliation ----

test('影子按量撮合：过滤 <$5 碎单、按真实成交量部分成交、同毫秒撤单不回退终态且双腿对账一致', async () => {
  const dir = tempDir();
  let clock = 1_700_000_000_000;
  let mono = 10_000;
  const sig = new AbortController().signal;
  const store = openWickStore(dir, () => clock);
  const binFeed = new BinanceBookFeed({ now: () => clock, monoNow: () => mono });
  const astFeed = new AsterPublicFeed({ now: () => clock, monoNow: () => mono });
  try {
    const config: WickConfig = {
      ...DEFAULT_WICK_CONFIG,
      tierA: { bps: 80, notionalUsd: 1_500, maxSymbolSideUsd: 8_000 },
    };
    const entry = makeUniverseEntry('ZKUSDT', clock);
    const binance = makeFakeBinanceConnector();
    let quoter!: WickQuoter;
    const hedger = new WickHedger({
      binance, binanceBinding: BINDING, feed: binFeed, store,
      getRules: () => entry.rules,
      onPositionRepriced: () => {},
      onFillOpened: (symbol, side) => {
        // Same-ms cancel of the remaining slot (simulating live engine onFillOpened)
        void quoter.cancelSymbol(symbol, 'shadow', sig, side);
      },
      onHaltRequired: r => assert.fail(r),
      onAlert: () => {},
      now: () => clock,
    });
    const fills: QuoterFillEvent[] = [];
    quoter = new WickQuoter({
      asterAccountId: 'shadow-vol-acc',
      aster: makeFakeAsterApi({}, () => clock),
      feed: binFeed,
      getAsterBook: (symbol, maxAgeMs) => astFeed.getBook(symbol, maxAgeMs),
      store,
      onFill: fill => {
        fills.push(fill);
        void hedger.handleAsterFill(fill, config, sig);
      },
      now: () => clock,
    });
    binFeed.ingestPayload({ s: 'BTCUSDT', b: '60000', a: '60001', T: clock });
    binFeed.ingestPayload({ s: 'ZKUSDT', b: '0.1999', a: '0.2001', T: clock });
    astFeed.ingestPayload({ e: 'bookTicker', u: 1, s: 'ZKUSDT', b: '0.1999', B: '10000', a: '0.2001', A: '10000', T: clock });

    await quoter.reconcileAll({ universe: [entry], config, mode: 'shadow', canOpenNew: true, blockedSymbols: new Set(), signal: sig });
    const sellSlot = quoter.listSlotSummaries().find(s => s.side === 'sell' && s.tier === 1)!;
    assert.ok(sellSlot?.clientOrderId && Number(sellSlot.qty!) > 7_000, '挂单量约 $1,500 (>7000 ZK)');

    // 1) Dust trade ($2 < $5) must be ignored
    quoter.handleAsterAggTrade(
      { symbol: 'ZKUSDT', aggTradeId: 100, price: sellSlot.price!, qty: '10', isBuyerMaker: false, tradeTime: clock, receivedAt: clock, monoAt: mono },
      'shadow', true,
    );
    assert.equal(fills.length, 0, '低于 $5 的碎单成交不得触发影子建仓');

    // 2) Small real trade ($5.65 = 28 ZK) fills ONLY 28 (NOT 7400!), triggers same-ms cancel,
    //    order remains `canceled` (never reopened to `partially-filled`) with filledQty === accountedQty === '28'
    quoter.handleAsterAggTrade(
      { symbol: 'ZKUSDT', aggTradeId: 101, price: sellSlot.price!, qty: '28', isBuyerMaker: false, tradeTime: clock, receivedAt: clock, monoAt: mono },
      'shadow', true,
    );
    assert.equal(fills.length, 1);
    assert.equal(fills[0]!.filledQty, '28');
    assert.equal(fills[0]!.status, 'partially-filled');

    for (let i = 0; i < 20 && store.listActivePositions('shadow').length === 0; i++) {
      await new Promise(r => setTimeout(r, 10));
    }
    await new Promise(r => setTimeout(r, 25));

    const pos = store.listActivePositions('shadow')[0]!;
    assert.ok(pos);
    assert.equal(pos.asterQty, '28', '影子仓位数量须受真实成交量封顶为 28，而非整笔挂单量');
    assert.equal(pos.binanceQty, '28', 'Binance 对冲量须与真实部分成交量 28 一致');
    const ord = store.getOrder(sellSlot.clientOrderId!)!;
    assert.equal(ord.status, 'canceled', '同毫秒 onFillOpened 撤单后终态须保持 canceled');
    assert.equal(ord.filledQty, '28');
    assert.equal(ord.accountedQty, '28');
    const hedges = store.listHedgesForPosition(pos.id);
    assert.equal(hedges.length, 1);
    assert.ok(hedges[0]!.remoteId?.startsWith('shadow-wh-'), `影子对冲 remoteId 须与 clientOrderId 绑定，实际 ${hedges[0]!.remoteId}`);

    // Close the partial 28-ZK position and verify full-lifecycle order-detail reconciliation on both legs
    const unwinder = new WickUnwinder({
      asterAccountId: 'shadow-vol-acc', aster: makeFakeAsterApi({}, () => clock), binance, hedger, feed: binFeed,
      getAsterBook: (symbol, maxAgeMs) => astFeed.getBook(symbol, maxAgeMs), store,
      getUniverseEntry: () => entry, onPositionClosed: () => {}, onHaltRequired: r => assert.fail(r), onAlert: () => {},
      now: () => clock,
    });
    const closedPos = await unwinder.forceUnwind(pos.id, config, sig);
    assert.equal(closedPos.status, 'closed');

    const astDet = positionOrdersView(store, pos.id, { leg: 'aster', after: null, limit: 20, mode: 'shadow' });
    const bnDet = positionOrdersView(store, pos.id, { leg: 'binance', after: null, limit: 20, mode: 'shadow' });
    assert.equal(astDet.gaps.length, 0);
    assert.ok(astDet.totals.every(t => t.matches));
    assert.equal(bnDet.gaps.length, 0);
    assert.ok(bnDet.totals.every(t => t.matches));
  } finally {
    astFeed.stop();
    binFeed.stop();
    store.close();
    cleanDir(dir);
  }
});

// ---- 16. R3 Round-1 review regressions (P0-1, P1-1..3, P2-1..4) ----

test('R3 首轮审查回归：防自我竞价、影子并发防双平、资金费不绕过门禁、宽点差不虚占预算、缩额急撤与小额影子 Maker', async () => {
  const sig = new AbortController().signal;

  // 1) P0-1: Aggressive Maker must NOT self-front-run when our resting order becomes BBO
  {
    const dir = tempDir();
    let clock = 1_700_000_000_000;
    let mono = 10_000;
    const store = openWickStore(dir, () => clock);
    const feed = new BinanceBookFeed({ now: () => clock, monoNow: () => mono });
    try {
      let placeCount = 0;
      let modifyCount = 0;
      let curAstBook: { bid: string; ask: string; mid: string; bidQty: string; askQty: string } = {
        bid: '0.2000', ask: '0.2025', mid: '0.20125', bidQty: '500', askQty: '500',
      };
      const aster = makeFakeAsterApi({
        placeLimit: async (_acc, req, opts) => {
          opts.beforeSend();
          placeCount++;
          // Simulate exchange book reflecting our own new bid as top-of-book
          curAstBook = { ...curAstBook, bid: req.price, bidQty: req.quantity };
          return {
            clientOrderId: req.clientOrderId, orderId: `ast-p-${placeCount}`, symbol: req.symbol,
            side: req.side, positionSide: 'BOTH', status: 'new', price: req.price, quantity: req.quantity,
            filledQuantity: '0', averagePrice: null, updateTime: clock,
          };
        },
        modifyLimit: async (_acc, req, opts) => {
          opts.beforeSend();
          modifyCount++;
          curAstBook = { ...curAstBook, bid: req.price, bidQty: req.quantity };
          return {
            clientOrderId: req.clientOrderId, orderId: 'ast-p-1', symbol: req.symbol,
            side: req.side, positionSide: 'BOTH', status: 'new', price: req.price, quantity: req.quantity,
            filledQuantity: '0', averagePrice: null, updateTime: clock,
          };
        },
      }, () => clock);
      const binance = makeFakeBinanceConnector();
      const hedger = new WickHedger({
        binance, binanceBinding: BINDING, feed, store,
        getRules: sym => makeRules(sym),
        onPositionRepriced: () => {}, onFillOpened: () => {}, onHaltRequired: () => {}, onAlert: () => {},
        now: () => clock,
      });
      const unwinder = new WickUnwinder({
        asterAccountId: 'acc', aster, binance, hedger, feed,
        getAsterBook: () => curAstBook, store,
        getUniverseEntry: sym => makeUniverseEntry(sym, clock),
        onPositionClosed: () => {}, onHaltRequired: () => {}, onAlert: () => {},
        now: () => clock,
      });
      const posId = 'pos-self-front-run';
      store.upsertPosition({
        id: posId, mode: 'live', symbol: 'ZKUSDT', direction: 'short_aster', status: 'hedged',
        asterQty: '1000', asterAvgPrice: '0.2015', asterNotional: '201.5', asterClosedQty: '0', asterCloseAvgPrice: null,
        binanceQty: '1000', binanceAvgPrice: '0.2000', binanceNotional: '200.0', binanceClosedQty: '0', binanceCloseAvgPrice: null,
        residualQty: '0', entrySpreadBps: 74.9, exitSpreadBps: null, realizedPnlUsd: null, feesUsd: null, netPnlUsd: null,
        openedAt: clock - 20 * 60_000, hedgedAt: clock - 20 * 60_000, unwindingAt: null, closedAt: null, attentionReason: null, updatedAt: clock,
      });
      feed.ingestPayload({ s: 'BTCUSDT', b: '60000', a: '60001', T: clock });
      feed.ingestPayload({ s: 'ZKUSDT', b: '0.2000', a: '0.2001', T: clock });

      // T=0: aggressive Maker steps 1 tick ahead of 0.2000 -> 0.2001
      await unwinder.tick(DEFAULT_WICK_CONFIG, sig);
      assert.equal(placeCount, 1);
      assert.equal(curAstBook.bid, '0.2001');

      // T=3s & T=6s: our order IS top of book alone (bidQty=1000 <= our 1000) -> ZERO self-front-running modifies!
      for (let i = 0; i < 3; i++) {
        clock += 3_000; mono += 3_000;
        feed.ingestPayload({ s: 'BTCUSDT', b: '60000', a: '60001', T: clock });
        feed.ingestPayload({ s: 'ZKUSDT', b: '0.2000', a: '0.2001', T: clock });
        await unwinder.tick(DEFAULT_WICK_CONFIG, sig);
      }
      assert.equal(modifyCount, 0, '本方独居买一时不得每 2s 自我竞价加价');
      assert.equal(curAstBook.bid, '0.2001');

      // Competitor joins at 0.2001 (bidQty=2500 > 1000) -> steps 1 tick to 0.2002, then stops when alone again
      curAstBook = { ...curAstBook, bidQty: '2500' };
      clock += 3_000; mono += 3_000;
      feed.ingestPayload({ s: 'BTCUSDT', b: '60000', a: '60001', T: clock });
      feed.ingestPayload({ s: 'ZKUSDT', b: '0.2000', a: '0.2001', T: clock });
      await unwinder.tick(DEFAULT_WICK_CONFIG, sig);
      assert.equal(modifyCount, 1);
      assert.equal(curAstBook.bid, '0.2002');
      clock += 3_000; mono += 3_000;
      feed.ingestPayload({ s: 'BTCUSDT', b: '60000', a: '60001', T: clock });
      feed.ingestPayload({ s: 'ZKUSDT', b: '0.2000', a: '0.2001', T: clock });
      await unwinder.tick(DEFAULT_WICK_CONFIG, sig);
      assert.equal(modifyCount, 1, '越过对手独居新买一后须立即停止加价');
    } finally {
      feed.stop();
      store.close();
      cleanDir(dir);
    }
  }

  // 2) P1-1: Concurrent WS applyShadowMakerFill (mid-async Binance unwind) + forceUnwind/executeShadowIoc -> NO double close!
  {
    const dir = tempDir();
    let clock = 1_700_000_000_000;
    let mono = 10_000;
    const store = openWickStore(dir, () => clock);
    const feed = new BinanceBookFeed({ now: () => clock, monoNow: () => mono });
    try {
      let releaseQuote!: () => void;
      const quoteGate = new Promise<void>(resolve => { releaseQuote = resolve; });
      let quoteEntered!: () => void;
      const quoteEnteredReady = new Promise<void>(resolve => { quoteEntered = resolve; });
      const binance = makeFakeBinanceConnector({
        quote: async symbol => {
          quoteEntered();
          await quoteGate;
          return { venue: 'binance', symbol, bid: '0.1999', ask: '0.2001', receivedAt: clock, sourceTime: clock, connectionGeneration: 1, sequence: 1, complete: true };
        },
      });
      const hedger = new WickHedger({
        binance, binanceBinding: BINDING, feed, store,
        getRules: sym => makeRules(sym),
        onPositionRepriced: () => {}, onFillOpened: () => {}, onHaltRequired: r => assert.fail(r), onAlert: () => {},
        now: () => clock,
      });
      const unwinder = new WickUnwinder({
        asterAccountId: 'acc', aster: makeFakeAsterApi({}, () => clock), binance, hedger, feed,
        getAsterBook: () => ({ bid: '0.1999', ask: '0.2001', mid: '0.2000' }), store,
        getUniverseEntry: sym => makeUniverseEntry(sym, clock),
        onPositionClosed: () => {}, onHaltRequired: r => assert.fail(r), onAlert: () => {},
        now: () => clock,
      });
      const posId = 'pos-shadow-race';
      store.upsertPosition({
        id: posId, mode: 'shadow', symbol: 'ALGOUSDT', direction: 'short_aster', status: 'hedged',
        asterQty: '1000', asterAvgPrice: '0.2016', asterNotional: '201.6', asterClosedQty: '0', asterCloseAvgPrice: null,
        binanceQty: '1000', binanceAvgPrice: '0.2000', binanceNotional: '200.0', binanceClosedQty: '0', binanceCloseAvgPrice: null,
        residualQty: '0', entrySpreadBps: 80, exitSpreadBps: null, realizedPnlUsd: null, feesUsd: null, netPnlUsd: null,
        openedAt: clock - 60_000, hedgedAt: clock - 60_000, unwindingAt: null, closedAt: null, attentionReason: null, updatedAt: clock,
      });
      store.upsertOrder({
        clientOrderId: 'wk-c1-srace', exchangeOrderId: 'shadow-wk-c1-srace', mode: 'shadow', symbol: 'ALGOUSDT',
        role: 'catch', orderType: 'GTX', tier: 1, side: 'sell', price: '0.2016', qty: '1000',
        filledQty: '1000', accountedQty: '1000', accountedNotional: '201.6', avgPrice: '0.2016',
        anchorPrice: '0.2000', targetBps: 80, status: 'filled', statusAt: clock - 60_000, reportAt: clock - 60_000,
        accountedAt: clock - 60_000, positionId: posId, createdAt: clock - 60_000, updatedAt: clock - 60_000, closedAt: clock - 60_000,
      });
      store.insertHedge({
        clientOrderId: 'wh-h1-srace', positionId: posId, mode: 'shadow', role: 'hedge', attempt: 1,
        symbol: 'ALGOUSDT', side: 'buy', orderType: 'LIMIT_IOC', limitPrice: '0.2000', qty: '1000',
        filledQty: '1000', accountedNotional: '200.0', avgPrice: '0.2000', feeUsd: '0.0800', status: 'filled',
        remoteId: 'shadow-wh-h1-srace', sentAt: clock - 60_000, ackAt: clock - 60_000, fillTriggerAt: clock - 60_000, error: null,
      });
      feed.ingestPayload({ s: 'BTCUSDT', b: '60000', a: '60001', T: clock });
      feed.ingestPayload({ s: 'ALGOUSDT', b: '0.1999', a: '0.2001', T: clock });

      await unwinder.tick(DEFAULT_WICK_CONFIG, sig);
      const maker = store.listOrdersForPosition(posId).find(o => o.role === 'unwind' && o.status === 'new')!;
      assert.ok(maker);

      // Force binance.quote REST path by aging feed past bookFreshnessMs before WS fill hits
      clock += 5_000; mono += 5_000;
      unwinder.handleShadowAsterAggTrade(
        { symbol: 'ALGOUSDT', aggTradeId: 1, price: maker.price, qty: '1000', isBuyerMaker: true, tradeTime: clock, receivedAt: clock, monoAt: mono },
        DEFAULT_WICK_CONFIG, sig,
      );
      await quoteEnteredReady;

      // While applyShadowMakerFill is suspended awaiting binance.quote (state.makerOrder is already null!),
      // fire concurrent forceUnwind -> must wait on reportQueues and NOT double-close Binance!
      const forcePromise = unwinder.forceUnwind(posId, DEFAULT_WICK_CONFIG, sig);
      await new Promise(r => setTimeout(r, 15));
      releaseQuote();
      const res = await forcePromise;
      assert.equal(res.status, 'closed');
      assert.equal(res.binanceClosedQty, '1000', '并发 forceUnwind 绝不得双平 Binance 腿');
      const unwindHedges = store.listHedgesForPosition(posId).filter(h => h.role === 'unwind');
      assert.equal(unwindHedges.length, 1, 'wick_hedges 只能有 1 笔平仓对冲单');
      const bnDet = positionOrdersView(store, posId, { leg: 'binance', after: null, limit: 20, mode: 'shadow' });
      assert.equal(bnDet.gaps.length, 0);
      assert.ok(bnDet.totals.every(t => t.matches));
    } finally {
      feed.stop();
      store.close();
      cleanDir(dir);
    }
  }

  // 3) P1-2: fundingMakerExit must NOT bypass fundingIocExit cost-benefit & 60s gate via maker_timeout_ioc
  {
    const dir = tempDir();
    let clock = 1_700_000_000_000;
    let mono = 10_000;
    const store = openWickStore(dir, () => clock);
    const feed = new BinanceBookFeed({ now: () => clock, monoNow: () => mono });
    try {
      let iocCount = 0;
      const aster = makeFakeAsterApi({
        placeLimit: async (_acc, req, opts) => {
          opts.beforeSend();
          if (req.timeInForce === 'IOC') iocCount++;
          return {
            clientOrderId: req.clientOrderId, orderId: `ast-f-${clock}`, symbol: req.symbol,
            side: req.side, positionSide: 'BOTH', status: 'new', price: req.price, quantity: req.quantity,
            filledQuantity: '0', averagePrice: null, updateTime: clock,
          };
        },
      }, () => clock);
      const binance = makeFakeBinanceConnector();
      const hedger = new WickHedger({
        binance, binanceBinding: BINDING, feed, store,
        getRules: sym => makeRules(sym),
        onPositionRepriced: () => {}, onFillOpened: () => {}, onHaltRequired: () => {}, onAlert: () => {},
        now: () => clock,
      });
      // entrySpread=80 (target=24); fundingCostBps=35 (35*0.8=28); makerExitSpreadBps=26 (>24 not reverted, <=28 fundingMakerExit!);
      // takerExitSpreadBps=35 -> iocExtraCostBps=34, 35 <= 34*1.2 (fundingIocExit=false), msToFunding=4m (>60s)
      const fundEntry: UniverseSymbolEntry = {
        ...makeUniverseEntry('ALGOUSDT', clock),
        asterFundingRatePct: -0.34,
        binanceFundingRatePct: 0.01,
        nextFundingTime: clock + 4 * 60_000,
      };
      const unwinder = new WickUnwinder({
        asterAccountId: 'acc', aster, binance, hedger, feed,
        getAsterBook: () => ({ bid: '0.20052', ask: '0.20070', mid: '0.20061' }), store,
        getUniverseEntry: () => fundEntry,
        onPositionClosed: () => {}, onHaltRequired: () => {}, onAlert: () => {},
        now: () => clock,
      });
      const posId = 'pos-fund-no-bypass';
      store.upsertPosition({
        id: posId, mode: 'live', symbol: 'ALGOUSDT', direction: 'short_aster', status: 'hedged',
        asterQty: '1000', asterAvgPrice: '0.2016', asterNotional: '201.6', asterClosedQty: '0', asterCloseAvgPrice: null,
        binanceQty: '1000', binanceAvgPrice: '0.2000', binanceNotional: '200.0', binanceClosedQty: '0', binanceCloseAvgPrice: null,
        residualQty: '0', entrySpreadBps: 80, exitSpreadBps: null, realizedPnlUsd: null, feesUsd: null, netPnlUsd: null,
        openedAt: clock - 5 * 60_000, hedgedAt: clock - 5 * 60_000, unwindingAt: null, closedAt: null, attentionReason: null, updatedAt: clock,
      });
      feed.ingestPayload({ s: 'BTCUSDT', b: '60000', a: '60001', T: clock });
      feed.ingestPayload({ s: 'ALGOUSDT', b: '0.2000', a: '0.2001', T: clock });

      const cfg: WickConfig = { ...DEFAULT_WICK_CONFIG, makerUnwindTimeoutSec: 60 };
      await unwinder.tick(cfg, sig);
      assert.equal(store.getPosition(posId)?.status, 'unwinding');
      assert.equal(iocCount, 0);

      // Advance 70s (> makerUnwindTimeoutSec, msToFunding still 170s > 60s, reverted=false, fundingIocExit=false)
      clock += 70_000; mono += 70_000;
      feed.ingestPayload({ s: 'BTCUSDT', b: '60000', a: '60001', T: clock });
      feed.ingestPayload({ s: 'ALGOUSDT', b: '0.2000', a: '0.2001', T: clock });
      await unwinder.tick(cfg, sig);
      assert.equal(iocCount, 0, 'fundingMakerExit 满 makerUnwindTimeoutSec 时不得绕过资金费成本收益比升级 IOC');
    } finally {
      feed.stop();
      store.close();
      cleanDir(dir);
    }
  }

  // 4) P1-3 & P2-1: asterWidePauseNew must not reserve margin budget; depthCapUsd shrink below minNotional must cancel old order
  {
    const dir = tempDir();
    let clock = 1_700_000_000_000;
    let mono = 10_000;
    const store = openWickStore(dir, () => clock);
    const binFeed = new BinanceBookFeed({ now: () => clock, monoNow: () => mono });
    const astFeed = new AsterPublicFeed({ now: () => clock, monoNow: () => mono });
    try {
      const wideSym = makeUniverseEntry('WIDEUSDT', clock);
      const okSym = makeUniverseEntry('OKAYUSDT', clock);
      const quoter = new WickQuoter({
        asterAccountId: 'acc', aster: makeFakeAsterApi({}, () => clock), feed: binFeed,
        getAsterBook: (symbol, maxAgeMs) => astFeed.getBook(symbol, maxAgeMs), store,
        onFill: () => {}, now: () => clock,
      });
      const cfg: WickConfig = { ...DEFAULT_WICK_CONFIG, maxAsterSpreadBps: 35, tierA: { bps: 80, notionalUsd: 500, maxSymbolSideUsd: 2_000 } };
      binFeed.ingestPayload({ s: 'BTCUSDT', b: '60000', a: '60001', T: clock });
      binFeed.ingestPayload({ s: 'WIDEUSDT', b: '0.1999', a: '0.2001', T: clock });
      binFeed.ingestPayload({ s: 'OKAYUSDT', b: '0.1999', a: '0.2001', T: clock });
      // WIDEUSDT spread 42 bps (>35 pauseNew, <=52.5); OKAYUSDT spread 10 bps (healthy)
      astFeed.ingestPayload({ e: 'bookTicker', u: 1, s: 'WIDEUSDT', b: '0.1996', B: '5000', a: '0.20044', A: '5000', T: clock });
      astFeed.ingestPayload({ e: 'bookTicker', u: 1, s: 'OKAYUSDT', b: '0.1999', B: '5000', a: '0.2001', A: '5000', T: clock });

      // Budget fits ONLY 1 symbol ($100 margin = $500 notional / 5x)
      await quoter.reconcileAll({
        universe: [wideSym, okSym], config: cfg, mode: 'shadow', canOpenNew: true, blockedSymbols: new Set(), signal: sig,
        marginBudget: { enterBudgetUsd: 110, retainBudgetUsd: 120, quoteMarginFactor: 1, allowNewPlaces: true, effectiveLeverageOf: () => 5 },
      });
      assert.equal(quoter.listSlotSummaries().filter(s => s.symbol === 'WIDEUSDT').length, 0);
      assert.equal(quoter.listSlotSummaries().filter(s => s.symbol === 'OKAYUSDT').length, 2, '前排宽点差空槽不得虚占预算挤出后排健康币种');

      // P2-1: If OKAYUSDT asterDepth50BpsUsd shrinks so 0.4 * depth ($4) < minNotional ($5), existing orders must be canceled!
      const shrunkOk: UniverseSymbolEntry = { ...okSym, asterDepth50BpsUsd: 10 };
      await quoter.reconcileAll({
        universe: [shrunkOk], config: cfg, mode: 'shadow', canOpenNew: true, blockedSymbols: new Set(), signal: sig,
      });
      assert.equal(quoter.activeOrderCount(), 0, '深度封顶跌破最小下单额时须撤销旧挂单');
    } finally {
      astFeed.stop();
      binFeed.stop();
      store.close();
      cleanDir(dir);
    }
  }

  // 5) P2-2 & P2-4: Small $12 shadow position keeps unwinding after $6 partial fill; scanner rejects NaN volume even for allowlist
  {
    const dir = tempDir();
    let clock = 1_700_000_000_000;
    let mono = 10_000;
    const store = openWickStore(dir, () => clock);
    const feed = new BinanceBookFeed({ now: () => clock, monoNow: () => mono });
    try {
      const binance = makeFakeBinanceConnector();
      const hedger = new WickHedger({
        binance, binanceBinding: BINDING, feed, store,
        getRules: sym => makeRules(sym),
        onPositionRepriced: () => {}, onFillOpened: () => {}, onHaltRequired: r => assert.fail(r), onAlert: () => {},
        now: () => clock,
      });
      const unwinder = new WickUnwinder({
        asterAccountId: 'acc', aster: makeFakeAsterApi({}, () => clock), binance, hedger, feed,
        getAsterBook: () => ({ bid: '0.1999', ask: '0.2001', mid: '0.2000' }), store,
        getUniverseEntry: sym => makeUniverseEntry(sym, clock),
        onPositionClosed: () => {}, onHaltRequired: r => assert.fail(r), onAlert: () => {},
        now: () => clock,
      });
      const posId = 'pos-small-shadow';
      store.upsertPosition({
        id: posId, mode: 'shadow', symbol: 'ALGOUSDT', direction: 'short_aster', status: 'hedged',
        asterQty: '60', asterAvgPrice: '0.2016', asterNotional: '12.096', asterClosedQty: '0', asterCloseAvgPrice: null,
        binanceQty: '60', binanceAvgPrice: '0.2000', binanceNotional: '12.0', binanceClosedQty: '0', binanceCloseAvgPrice: null,
        residualQty: '0', entrySpreadBps: 80, exitSpreadBps: null, realizedPnlUsd: null, feesUsd: null, netPnlUsd: null,
        openedAt: clock - 30_000, hedgedAt: clock - 30_000, unwindingAt: null, closedAt: null, attentionReason: null, updatedAt: clock,
      });
      store.upsertOrder({
        clientOrderId: 'wk-c1-small', exchangeOrderId: 'shadow-wk-c1-small', mode: 'shadow', symbol: 'ALGOUSDT',
        role: 'catch', orderType: 'GTX', tier: 1, side: 'sell', price: '0.2016', qty: '60',
        filledQty: '60', accountedQty: '60', accountedNotional: '12.096', avgPrice: '0.2016',
        anchorPrice: '0.2000', targetBps: 80, status: 'filled', statusAt: clock - 30_000, reportAt: clock - 30_000,
        accountedAt: clock - 30_000, positionId: posId, createdAt: clock - 30_000, updatedAt: clock - 30_000, closedAt: clock - 30_000,
      });
      store.insertHedge({
        clientOrderId: 'wh-h1-small', positionId: posId, mode: 'shadow', role: 'hedge', attempt: 1,
        symbol: 'ALGOUSDT', side: 'buy', orderType: 'LIMIT_IOC', limitPrice: '0.2000', qty: '60',
        filledQty: '60', accountedNotional: '12.0', avgPrice: '0.2000', feeUsd: '0.0048', status: 'filled',
        remoteId: 'shadow-wh-h1-small', sentAt: clock - 30_000, ackAt: clock - 30_000, fillTriggerAt: clock - 30_000, error: null,
      });
      feed.ingestPayload({ s: 'BTCUSDT', b: '60000', a: '60001', T: clock });
      feed.ingestPayload({ s: 'ALGOUSDT', b: '0.1999', a: '0.2001', T: clock });

      await unwinder.tick(DEFAULT_WICK_CONFIG, sig);
      const maker = store.listOrdersForPosition(posId).find(o => o.role === 'unwind' && o.status === 'new')!;
      assert.ok(maker);

      // First partial fill 30 ($6): remaining $6 >= $1.20 proportional dust threshold -> must stay unwinding (NOT drop 50%!)
      unwinder.handleShadowAsterAggTrade(
        { symbol: 'ALGOUSDT', aggTradeId: 10, price: maker.price, qty: '30', isBuyerMaker: true, tradeTime: clock, receivedAt: clock, monoAt: mono },
        DEFAULT_WICK_CONFIG, sig,
      );
      for (let i = 0; i < 20 && store.getPosition(posId)?.asterClosedQty !== '30'; i++) await new Promise(r => setTimeout(r, 10));
      assert.equal(store.getPosition(posId)?.status, 'unwinding', '$12 仓位平一半剩 $6 不得按 $15 灰尘门槛提前丢弃半仓');
      assert.equal(store.getOrder(maker.clientOrderId)?.status, 'partially-filled');

      // Second partial fill completes remaining 30 -> closes cleanly with zero gaps
      unwinder.handleShadowAsterAggTrade(
        { symbol: 'ALGOUSDT', aggTradeId: 11, price: maker.price, qty: '30', isBuyerMaker: true, tradeTime: clock, receivedAt: clock, monoAt: mono },
        DEFAULT_WICK_CONFIG, sig,
      );
      for (let i = 0; i < 20 && store.getPosition(posId)?.status !== 'closed'; i++) await new Promise(r => setTimeout(r, 10));
      assert.equal(store.getPosition(posId)?.status, 'closed');
      assert.equal(store.getPosition(posId)?.asterClosedQty, '60');
      assert.equal(store.getPosition(posId)?.binanceClosedQty, '60');
      const astDet = positionOrdersView(store, posId, { leg: 'aster', after: null, limit: 20, mode: 'shadow' });
      const bnDet = positionOrdersView(store, posId, { leg: 'binance', after: null, limit: 20, mode: 'shadow' });
      assert.equal(astDet.gaps.length, 0);
      assert.ok(astDet.totals.every(t => t.matches));
      assert.equal(bnDet.gaps.length, 0);
      assert.ok(bnDet.totals.every(t => t.matches));
    } finally {
      feed.stop();
      store.close();
      cleanDir(dir);
    }

    // P2-4: Scanner rejects allowlisted symbol with NaN quoteVolume
    const scanClock = 1_700_000_000_000;
    const asterScan = makeFakeAsterApi({
      allLimitRules: async (): Promise<AsterContractSummary[]> => [{
        symbol: 'NANUSDT', baseAsset: 'NAN', quoteAsset: 'USDT', status: 'TRADING',
        contractType: 'PERPETUAL', underlyingType: 'COIN', tickSize: '0.0001', minPrice: '0.0001', maxPrice: '100000',
        quantityStep: '1', minQuantity: '1', maxQuantity: '1000000', minNotional: '5',
        percentPriceUp: '1.15', percentPriceDown: '0.85', tradable: true, supportsGtx: true, supportsHidden: false,
      }],
      tickers24h: async (): Promise<AsterTicker24h[]> => [{ symbol: 'NANUSDT', lastPrice: '1.0000', quoteVolume: 'NaN', count: 500 }],
      premiumIndex: async (): Promise<AsterPremiumIndex[]> => [{ symbol: 'NANUSDT', markPrice: '1.0000', indexPrice: '1.0000', lastFundingRate: '0.0001', nextFundingTime: scanClock + 3_600_000 }],
      depth: async (symbol): Promise<AsterDepth> => ({ symbol, bids: [['0.9999', '5000']], asks: [['1.0001', '5000']], lastUpdateId: 1, venueTime: scanClock, receivedAt: scanClock }),
    }, () => scanClock);
    const binFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('exchangeInfo')) {
        return new Response(JSON.stringify({
          symbols: [{
            symbol: 'NANUSDT', baseAsset: 'NAN', quoteAsset: 'USDT', marginAsset: 'USDT', status: 'TRADING',
            contractType: 'PERPETUAL', underlyingType: 'COIN', underlyingSubType: [],
            filters: [
              { filterType: 'PRICE_FILTER', tickSize: '0.0001' },
              { filterType: 'LOT_SIZE', stepSize: '1', minQty: '1', maxQty: '1000000' },
              { filterType: 'MARKET_LOT_SIZE', stepSize: '1', minQty: '1', maxQty: '1000000' },
              { filterType: 'MIN_NOTIONAL', notional: '5' },
            ],
          }],
        }));
      }
      if (url.includes('ticker/24hr')) return new Response(JSON.stringify([{ symbol: 'NANUSDT', lastPrice: '1.0000', quoteVolume: '50000000' }]));
      if (url.includes('premiumIndex')) return new Response(JSON.stringify([{ symbol: 'NANUSDT', markPrice: '1.0000', lastFundingRate: '0.0001', nextFundingTime: scanClock + 3_600_000 }]));
      return new Response(JSON.stringify({ bids: [['0.9999', '60000']], asks: [['1.0001', '60000']] }));
    };
    const scanner = new UniverseScanner({ aster: asterScan, fetchImpl: binFetch, l205Check: async () => ({ blocked: new Map() }), now: () => scanClock });
    const snap = await scanner.scan({ ...DEFAULT_WICK_CONFIG, allowlist: ['NANUSDT'] }, new Map(), sig);
    assert.equal(snap.active.length, 0);
    assert.ok(snap.excluded.some(e => e.symbol === 'NANUSDT' && e.reason.includes('成交额数据无效')));
  }
});
