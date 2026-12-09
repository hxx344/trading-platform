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
import type { LowLatencySocket, LowLatencyWsOptions } from '../src/live/low-latency-ws.ts';
import { WickEngine, type EngineAsterApi } from '../src/aster-wick/engine.ts';
import { WickHedger } from '../src/aster-wick/hedger.ts';
import { WickQuoter, type QuoterFillEvent } from '../src/aster-wick/quoter.ts';
import { readLocalBinanceL205 } from '../src/aster-wick/scanner.ts';
import { openWickStore } from '../src/aster-wick/store.ts';
import { DatabaseSync } from 'node:sqlite';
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
      tierA: {
        levels: [
          { bps: 80, notionalUsd: 2_000 },
          { bps: 130, notionalUsd: 3_000 },
          { bps: 220, notionalUsd: 3_000 },
        ],
        maxSymbolSideUsd: 8_000,
      },
    };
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
      maxRestRefreshPerMin: 6,
      tierA: {
        levels: [
          { bps: 80, notionalUsd: 2_000 },
          { bps: 130, notionalUsd: 3_000 },
          { bps: 220, notionalUsd: 3_000 },
        ],
        maxSymbolSideUsd: 8_000,
      },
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
    // ALGOUSDT ask=0.1900 crosses all 3 buy tiers -> locally rejected; sell 3 tiers + DOGEUSDT buy 3 tiers = 6 slots fit budget!
    astFeed.ingestPayload({ e: 'bookTicker', u: 1, s: 'ALGOUSDT', b: '0.1890', B: '100', a: '0.1900', A: '100', T: clock });
    astFeed.ingestPayload({ e: 'bookTicker', u: 1, s: 'DOGEUSDT', b: '0.1999', B: '100', a: '0.2001', A: '100', T: clock });

    await quoter.reconcileAll({ universe: [algo, doge], config, mode: 'shadow', canOpenNew: true, blockedSymbols: new Set(), signal: sig });
    assert.equal(quoter.listSlotSummaries().filter(s => s.symbol === 'ALGOUSDT' && s.side === 'buy').length, 0);
    assert.equal(quoter.listSlotSummaries().filter(s => s.symbol === 'ALGOUSDT' && s.side === 'sell').length, 3);
    // Without P2-3 fix, the 3 rejected ALGOUSDT buys would have burned 3 of 6 budget leaving DOGEUSDT with 0 slots!
    assert.equal(quoter.listSlotSummaries().filter(s => s.symbol === 'DOGEUSDT').length, 3);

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
      tierA: {
        levels: [
          { bps: 80, notionalUsd: 2_000 },
          { bps: 130, notionalUsd: 3_000 },
          { bps: 220, notionalUsd: 3_000 },
        ],
        maxSymbolSideUsd: 8_000,
      },
    };
    const universe = [makeUniverseEntry('ALGOUSDT', clock)];
    binFeed.ingestPayload({ s: 'BTCUSDT', b: '60000', a: '60001', T: clock });
    binFeed.ingestPayload({ s: 'ALGOUSDT', b: '0.1999', a: '0.2001', T: clock });
    astFeed.ingestPayload({ e: 'bookTicker', u: 1, s: 'ALGOUSDT', b: '0.1999', B: '100', a: '0.2001', A: '100', T: clock });

    // 1) 批量挂单第 3 笔写库抛错：前 2 笔 SQLite 写入必须整批回滚，且内存 6 槽位全为空（afterCommit 不执行）
    upsertSeq = 0;
    failOnNthUpsert = 3;
    await assert.rejects(
      () => quoter.reconcileAll({ universe, config, mode: 'shadow', canOpenNew: true, blockedSymbols: new Set(), signal: sig }),
      /SQLITE_IOERR/,
    );
    assert.equal(store.listActiveOrders('shadow').length, 0, 'store.tx 抛错后 SQLite 不得残留半批影子挂单');
    assert.equal(quoter.activeOrderCount(), 0, 'store.tx 抛错后内存槽位不得提前写入未提交订单');
    assert.ok(quoter.listSlotSummaries().every(s => s.clientOrderId === null));

    // 故障解除后重试挂单：6 个槽位全部成功落库并同步内存
    failOnNthUpsert = 0;
    await quoter.reconcileAll({ universe, config, mode: 'shadow', canOpenNew: true, blockedSymbols: new Set(), signal: sig });
    assert.equal(quoter.activeOrderCount(), 6);
    assert.equal(store.listActiveOrders('shadow').length, 6);
    const committedIds = quoter.listSlotSummaries().map(s => s.clientOrderId!).sort();

    // 2) 批量撤单第 3 笔写库抛错：前 2 笔 canceled 更新必须回滚回 new，内存 6 槽位与 orderToSlot 原样保留
    upsertSeq = 0;
    failOnNthUpsert = 3;
    injectedErr = 'SQLITE_BUSY: simulated database locked';
    await assert.rejects(() => quoter.cancelAll('shadow', sig), /SQLITE_BUSY/);
    assert.equal(store.listActiveOrders('shadow').length, 6, '撤单事务回滚后 SQLite 6 笔订单仍为活跃态');
    assert.equal(quoter.activeOrderCount(), 6, '撤单事务回滚后内存 6 槽位仍保持挂载');
    assert.deepEqual(quoter.listSlotSummaries().map(s => s.clientOrderId!).sort(), committedIds);

    // 故障解除后重试撤单：6 个槽位一次性干净撤除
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
