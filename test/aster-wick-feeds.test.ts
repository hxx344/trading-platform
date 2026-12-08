// Unit & R3 invariant tests for AsterPublicFeed, shadow WS matching, live isolation, and Binance layered freshness.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OrderReport, VenueConnector } from '../src/connector.ts';
import type { AccountBinding } from '../src/contracts.ts';
import type { AsterDepth, LimitOrderReport } from '../src/aster/trading.ts';
import { AsterPublicFeed, type AsterAggTrade, type AsterBookTick } from '../src/aster-wick/aster-feed.ts';
import { BinanceBookFeed, type WsLike } from '../src/aster-wick/binance-feed.ts';
import { WickEngine, type EngineAsterApi } from '../src/aster-wick/engine.ts';
import { WickHedger } from '../src/aster-wick/hedger.ts';
import { WickQuoter, type QuoterFillEvent } from '../src/aster-wick/quoter.ts';
import { openWickStore } from '../src/aster-wick/store.ts';
import {
  DEFAULT_WICK_CONFIG,
  normalizeWickConfig,
  type SymbolContractRules,
  type UniverseSymbolEntry,
  type WickConfig,
} from '../src/aster-wick/types.ts';
import { WickUnwinder } from '../src/aster-wick/unwinder.ts';
import { configToDraft, validateDraft } from '../web/src/aster-wick-form.ts';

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

test('AsterPublicFeed 解析 @bookTicker/@aggTrade、L100 单调拒绝、异常帧过滤、热订阅与断连清缓存', () => {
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

    // Duplicate/older aggTradeId rejected
    feed.ingestPayload({ e: 'aggTrade', s: 'ALGOUSDT', a: 5001, p: '0.1950', q: '100', T: wall + 60, m: true });
    feed.ingestPayload({ e: 'aggTrade', s: 'ALGOUSDT', a: 5000, p: '0.1950', q: '100', T: wall + 60, m: true });
    assert.equal(trades.length, 1);

    // Hot SUBSCRIBE / UNSUBSCRIBE updates chunk without reconnecting, prunes removed symbol
    feed.setSymbols(['ALGOUSDT', 'DOGEUSDT']);
    assert.equal(sockets.length, 1);
    assert.ok(sockets[0]!.sent.some(msg => msg.includes('"SUBSCRIBE"') && msg.includes('dogeusdt@aggTrade')));

    feed.setSymbols(['DOGEUSDT']);
    assert.equal(sockets.length, 1);
    assert.ok(sockets[0]!.sent.some(msg => msg.includes('"UNSUBSCRIBE"') && msg.includes('algousdt@bookTicker')));
    assert.equal(feed.getBook('ALGOUSDT'), null);

    // Ingest DOGEUSDT then verify control ack does not crash or emit ticks
    feed.ingestPayload({ e: 'bookTicker', u: 1, s: 'DOGEUSDT', b: '0.1000', B: '100', a: '0.1002', A: '100', T: wall + 100 });
    assert.ok(feed.getBook('DOGEUSDT', 30_000));
    sockets[0]!.emit('message', { data: JSON.stringify({ id: 1, result: ['dogeusdt@bookTicker', 'dogeusdt@aggTrade'] }) });
    assert.equal(books.length, 2);

    // Protocol error triggers close, clears cache, and opens replacement socket with hot-updated symbol set
    sockets[0]!.emit('message', { data: JSON.stringify({ code: 3, msg: 'Invalid request' }) });
    assert.equal(sockets[0]!.closed, true);
    assert.equal(feed.getBook('DOGEUSDT'), null);
    assert.equal(feed.health().outageCount, 1);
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

    const config: WickConfig = { ...DEFAULT_WICK_CONFIG };
    const universe = [makeUniverseEntry('ALGOUSDT', clock)];
    binFeed.ingestPayload({ s: 'BTCUSDT', b: '60000', a: '60001', T: clock });
    binFeed.ingestPayload({ s: 'ALGOUSDT', b: '0.1999', a: '0.2001', T: clock });
    astFeed.ingestPayload({ e: 'bookTicker', u: 1, s: 'ALGOUSDT', b: '0.1999', B: '100', a: '0.2001', A: '100', T: clock });

    // Place shadow quotes (6 slots: buy/sell T1..T3)
    await quoter.reconcileAll({ universe, config, mode: 'shadow', canOpenNew: true, blockedSymbols: new Set(), signal: sig });
    assert.equal(quoter.activeOrderCount(), 6);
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
      { symbol: 'ALGOUSDT', aggTradeId: 12, price: buyT1.price, qty: '10', isBuyerMaker: true, tradeTime: clock, receivedAt: clock, monoAt: mono },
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
      { symbol: 'ALGOUSDT', aggTradeId: 13, price: sellT1.price, qty: '10', isBuyerMaker: true, tradeTime: clock, receivedAt: clock, monoAt: mono },
      'shadow', true,
    );
    assert.equal(fills.length, 1);

    // At exact sellT1.price with isBuyerMaker=false (buyer lifted resting asks) -> MUST fill sell T1!
    quoter.handleAsterAggTrade(
      { symbol: 'ALGOUSDT', aggTradeId: 14, price: sellT1.price, qty: '10', isBuyerMaker: false, tradeTime: clock, receivedAt: clock, monoAt: mono },
      'shadow', true,
    );
    assert.equal(fills.length, 2);
    assert.equal(fills[1]!.clientOrderId, sellT1.clientOrderId);
    assert.equal(fills[1]!.side, 'sell');

    // 4) @bookTicker cross-book fill on buy T2 when ask <= buyT2.price
    const buyT2 = quoter.listSlotSummaries().find(s => s.side === 'buy' && s.tier === 2)!;
    quoter.handleAsterBookTicker(
      { symbol: 'ALGOUSDT', bid: '0.1900', ask: buyT2.price!, mid: '0.1920', eventTime: clock, updateId: 3, receivedAt: clock, monoAt: mono },
      config, 'shadow', true,
    );
    assert.equal(fills.length, 3);
    assert.equal(fills[2]!.clientOrderId, buyT2.clientOrderId);

    // 5) pollShadowAndBasis skips REST aster.depth() when Aster WS book is fresh
    await quoter.pollShadowAndBasis(universe, 'shadow', sig, config);
    assert.equal(depthCalls, 0);

    // Once Aster WS book expires (>30s), pollShadowAndBasis falls back to REST aster.depth()
    clock += 35_000; mono += 35_000;
    binFeed.ingestPayload({ s: 'BTCUSDT', b: '60000', a: '60001', T: clock });
    binFeed.ingestPayload({ s: 'ALGOUSDT', b: '0.1999', a: '0.2001', T: clock });
    await quoter.pollShadowAndBasis(universe, 'shadow', sig, config);
    assert.equal(depthCalls, 1);

    // 6) Shadow GTX -5022 protection: if Aster WS ask is BELOW our buy T1 quote, do not persist crossed shadow order
    await quoter.cancelAll('shadow', sig);
    assert.equal(quoter.activeOrderCount(), 0);
    astFeed.ingestPayload({ e: 'bookTicker', u: 10, s: 'ALGOUSDT', b: '0.1900', B: '100', a: '0.1910', A: '100', T: clock });
    await quoter.reconcileAll({ universe, config, mode: 'shadow', canOpenNew: true, blockedSymbols: new Set(), signal: sig });
    // Buy orders around ~0.1984 / ~0.1972 / ~0.1960 all cross ask=0.1910 -> rejected by GTX guard; sell orders stay open
    const afterGtx = quoter.listSlotSummaries();
    assert.equal(afterGtx.filter(s => s.side === 'buy').length, 0);
    assert.equal(afterGtx.filter(s => s.side === 'sell').length, 3);
    assert.ok(store.telemetrySummary(1, clock, 'shadow').recentSamples.some(t => t.kind === 'gtx_reject' && t.mode === 'shadow'));

    // 7) Race safety: cancelAll prevents subsequent WS trade from filling canceled slots
    const sellT2 = afterGtx.find(s => s.side === 'sell' && s.tier === 2)!;
    await quoter.cancelAll('shadow', sig);
    const fillCountBefore = fills.length;
    quoter.handleAsterAggTrade(
      { symbol: 'ALGOUSDT', aggTradeId: 99, price: '0.2500', qty: '100', isBuyerMaker: false, tradeTime: clock, receivedAt: clock, monoAt: mono },
      'shadow', true,
    );
    assert.equal(fills.length, fillCountBefore);
    assert.equal(store.getOrder(sellT2.clientOrderId!)?.status, 'canceled');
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

    // Place live quotes directly via quoter
    await engine.quoter.reconcileAll({
      universe: [entry],
      config: engine.stateView().config,
      mode: 'live',
      canOpenNew: true,
      blockedSymbols: new Set(),
      signal: sig,
    });
    assert.equal(engine.quoter.activeOrderCount(), 6);

    // Blast extreme Aster public WS @aggTrade & @bookTicker straight through all live buy & sell orders
    engine.asterFeed.ingestPayload({ e: 'aggTrade', s: 'ALGOUSDT', a: 1, p: '0.1000', q: '10000', T: clock, m: true });
    engine.asterFeed.ingestPayload({ e: 'aggTrade', s: 'ALGOUSDT', a: 2, p: '0.3000', q: '10000', T: clock + 1, m: false });
    engine.asterFeed.ingestPayload({ e: 'bookTicker', u: 1, s: 'ALGOUSDT', b: '0.3000', B: '100', a: '0.3001', A: '100', T: clock + 2 });
    engine.asterFeed.ingestPayload({ e: 'bookTicker', u: 2, s: 'ALGOUSDT', b: '0.1000', B: '100', a: '0.1001', A: '100', T: clock + 3 });

    // ZERO virtual fills, ZERO live positions opened, all 6 live orders intact
    assert.equal(engine.store.listActivePositions('live').length, 0);
    assert.equal(engine.store.listActivePositions('shadow').length, 0);
    assert.equal(engine.quoter.activeOrderCount(), 6);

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
    assert.equal(quoter.activeOrderCount(), 12);

    // Advance 20 seconds: ONLY BTCUSDT & DOGEUSDT tick; ALGOUSDT is quiet for 20s (> 1.5s, < 60s)
    clock += 20_000; mono += 20_000;
    feed.ingestPayload({ s: 'BTCUSDT', b: '60000', a: '60001', T: clock });
    feed.ingestPayload({ s: 'DOGEUSDT', b: '0.1999', a: '0.2001', T: clock });

    // 1) Quoter keeps all 6 ALGOUSDT orders (NO cancelSymbol storm!)
    assert.ok(feed.getFreshBook('ALGOUSDT', config.bookFreshnessMs, config.symbolBookFreshnessMs));
    await quoter.reconcileAll({ universe: [algo, doge], config, mode: 'live', canOpenNew: true, blockedSymbols: new Set(), signal: sig });
    assert.equal(quoter.activeOrderCount(), 12);

    // 2) Hedger uses WS book directly for quiet ALGOUSDT (0 REST quote calls)
    await hedger.handleAsterFill({
      clientOrderId: 'wk-c1-quiet', exchangeOrderId: 'shadow-wk-c1-quiet', symbol: 'ALGOUSDT',
      side: 'buy', filledQty: '100', avgPrice: '0.1960', status: 'filled',
      tradeTime: clock, receivedAt: clock, mode: 'shadow',
    }, config, sig);
    assert.equal(binanceRestQuoteCalls, 0);
    const pos = store.listActivePositions('shadow')[0]!;
    assert.ok(pos);

    // 3) Unwinder sees fresh book on quiet ALGOUSDT (reverted spread closes shadow position)
    await unwinder.tick(config, sig);
    assert.equal(store.getPosition(pos.id)?.status, 'closed');

    // 4) Advance another 45s (ALGOUSDT now 65s old > 60s symbolBookFreshnessMs, while BTCUSDT & DOGEUSDT tick)
    clock += 45_000; mono += 45_000;
    feed.ingestPayload({ s: 'BTCUSDT', b: '60000', a: '60001', T: clock });
    feed.ingestPayload({ s: 'DOGEUSDT', b: '0.1999', a: '0.2001', T: clock });
    assert.equal(feed.getFreshBook('ALGOUSDT', config.bookFreshnessMs, config.symbolBookFreshnessMs), null);
    assert.ok(feed.getFreshBook('DOGEUSDT', config.bookFreshnessMs, config.symbolBookFreshnessMs));

    await quoter.reconcileAll({ universe: [algo, doge], config, mode: 'live', canOpenNew: true, blockedSymbols: new Set(), signal: sig });
    // ALGOUSDT canceled (0), DOGEUSDT stays quoted (6)
    assert.equal(quoter.listSlotSummaries().filter(s => s.symbol === 'ALGOUSDT').length, 0);
    assert.equal(quoter.listSlotSummaries().filter(s => s.symbol === 'DOGEUSDT').length, 6);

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
