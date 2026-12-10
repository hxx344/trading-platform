import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { ContractError, type AccountBinding } from '../src/contracts.ts';
import { SIM_ACCOUNTS, createSimulatedVenues } from '../src/simulation.ts';
import { unsettledWickReasons } from '../src/cex-wick/account.ts';
import { BinanceBookFeed } from '../src/cex-wick/binance-feed.ts';
import { WickEngine } from '../src/cex-wick/engine.ts';
import { LAST_ACCOUNT_FILE, LEGACY_WICK_DB_FILE } from '../src/cex-wick/setup.ts';
import { openWickStore } from '../src/cex-wick/store.ts';
import { UniverseScanner } from '../src/cex-wick/scanner.ts';
import { DEFAULT_WICK_CONFIG, venueSymbolKey, type UniverseSnapshot, type VenueSymbolKey } from '../src/cex-wick/types.ts';
import type {
  CatchVenueAdapter,
  CatchVenueFeed,
  CatchVenuePrivateStream,
  VenueBookTick,
  VenueOpenOrderSummary,
  VenueOrderReport,
  VenueTrade,
} from '../src/cex-wick/venues/types.ts';

const tempDir = () => mkdtempSync(join(tmpdir(), 'tp-cex-wick-eng-'));
const cleanDir = (dir: string) => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } };

const OIL_BINDING: AccountBinding = {
  venue: 'binance',
  environment: 'mainnet',
  accountId: SIM_ACCOUNTS.binance,
  accountMode: 'standard',
  credentialVersion: 1,
};

function makeFakeVenueRig(venue: 'gate' | 'bitget', getClock: () => number) {
  let feedConnected = true;
  let privConnected = true;
  let orderSeq = 0;
  const openOrders = new Map<string, VenueOpenOrderSummary>();
  const listeners = new Set<(r: VenueOrderReport) => void>();
  let onBook: ((t: VenueBookTick) => void) | undefined;
  let onTrade: ((t: VenueTrade) => void) | undefined;
  const books = new Map<string, VenueBookTick>();
  let avail = '5000';
  let margin = '5000';

  const feed: CatchVenueFeed = {
    venue,
    start: () => {},
    stop: () => {},
    setSymbols: () => {},
    getBook: sym => books.get(sym) ?? null,
    ingestPayload: () => false,
    health: () => ({
      venue,
      connected: feedConnected,
      subscribedCount: books.size,
      activeConnections: feedConnected ? 1 : 0,
      startedAt: 1000,
      lastMessageAt: getClock(),
      lastMessageAgeMs: 0,
      outageCount: feedConnected ? 0 : 1,
      lastError: feedConnected ? null : `${venue}_ws_down`,
    }),
  };

  const privateStream: CatchVenuePrivateStream = {
    venue,
    start: () => {},
    stop: () => {},
    isConnected: () => privConnected,
    ingestPayload: () => false,
    health: () => ({ connected: privConnected, lastMessageAt: getClock(), lastError: null, reconnectCount: 0 }),
  };

  const prefix = venue === 'gate' ? 't-cw' : 'cw';
  const adapter: CatchVenueAdapter = {
    venue,
    accountId: `${venue}-uid-1`,
    orderPrefix: prefix,
    maxBatchOrders: 10,
    supportsInPlaceModify: true,
    allLimitRules: async () => [],
    limitRule: async symbol => ({
      venue,
      symbol,
      venueSymbol: venue === 'gate' ? symbol.replace('USDT', '_USDT') : symbol,
      baseAsset: symbol.replace('USDT', ''),
      quoteAsset: 'USDT',
      contractType: 'perpetual',
      underlyingType: 'crypto',
      status: 'open',
      tickSize: '0.001',
      minPrice: '0.001',
      maxPrice: '1000',
      quantityStep: '1',
      minQuantity: '1',
      maxQuantity: '100000',
      minNotional: '5',
      tradable: true,
      supportsGtx: true,
      supportsHidden: false,
      percentPriceUp: null,
      percentPriceDown: null,
    }),
    tickers24h: async () => [],
    premiumIndex: async () => [],
    depth: async symbol => ({ symbol, bids: [['1.999', '1000']], asks: [['2.001', '1000']], lastUpdateId: 1, venueTime: getClock(), receivedAt: getClock() }),
    getPositionMode: async () => 'one-way',
    accountBalance: async () => ({
      venue, accountId: `${venue}-uid-1`, canTrade: true, availableBalance: avail, totalWalletBalance: margin, totalMarginBalance: margin, totalInitialMargin: '0', receivedAt: getClock(),
    }),
    positions: async () => [],
    setLeverage: async (symbol, leverage) => ({ symbol, leverage }),
    placeLimit: async req => {
      const orderId = `${venue}-ex-${++orderSeq}`;
      openOrders.set(req.clientOrderId, {
        venue, symbol: req.symbol, clientOrderId: req.clientOrderId, orderId, side: req.side, positionSide: 'BOTH',
        price: req.price, quantity: req.quantity, filledQuantity: '0', status: 'new', updateTime: getClock(),
      });
      return {
        venue, clientOrderId: req.clientOrderId, orderId, symbol: req.symbol, side: req.side, positionSide: 'BOTH',
        price: req.price, quantity: req.quantity, averagePrice: null, filledQuantity: '0', feeUsd: null, status: 'new', updateTime: getClock(),
      };
    },
    placeMarket: async req => ({
      venue, clientOrderId: req.clientOrderId, orderId: `${venue}-mkt-${++orderSeq}`, symbol: req.symbol, side: req.side, positionSide: 'BOTH',
      price: null, quantity: req.quantity, averagePrice: '2.000', filledQuantity: req.quantity, feeUsd: '0.1', status: 'filled', updateTime: getClock(),
    }),
    cancelOrder: async (symbol, cid) => {
      const existing = openOrders.get(cid);
      openOrders.delete(cid);
      return {
        venue, clientOrderId: cid, orderId: existing?.orderId ?? `${venue}-ex-${++orderSeq}`, symbol, side: existing?.side ?? 'buy', positionSide: 'BOTH',
        price: existing?.price ?? '1.98', quantity: existing?.quantity ?? '100', averagePrice: null, filledQuantity: '0', feeUsd: null, status: 'canceled', updateTime: getClock(),
      };
    },
    modifyLimit: async req => ({
      venue, clientOrderId: req.clientOrderId, orderId: req.orderId ?? `${venue}-ex-${++orderSeq}`, symbol: req.symbol, side: req.side, positionSide: 'BOTH',
      price: req.price, quantity: req.quantity, averagePrice: null, filledQuantity: '0', feeUsd: null, status: 'new', updateTime: getClock(),
    }),
    placeBatchLimit: async () => [],
    cancelAllOpenOrders: async () => { openOrders.clear(); },
    queryOrder: async (symbol, cid) => {
      const existing = openOrders.get(cid);
      if (!existing) return null;
      return {
        venue, clientOrderId: cid, orderId: existing.orderId, symbol, side: existing.side, positionSide: 'BOTH',
        price: existing.price, quantity: existing.quantity, averagePrice: null, filledQuantity: existing.filledQuantity, feeUsd: null, status: existing.status, updateTime: getClock(),
      };
    },
    allOpenOrdersDetailed: async () => [...openOrders.values()],
    subscribePrefixedOrders: (_pfx, cb) => { listeners.add(cb); return () => { listeners.delete(cb); }; },
    createPublicFeed: opts => {
      onBook = opts.onBookTick;
      onTrade = opts.onTrade;
      return feed;
    },
    createPrivateStream: () => privateStream,
  };

  return {
    adapter,
    feed,
    privateStream,
    openOrders,
    setFeedConnected: (v: boolean) => { feedConnected = v; },
    setPrivConnected: (v: boolean) => { privConnected = v; },
    setBalance: (a: string, m: string) => { avail = a; margin = m; },
    emitBook: (symbol: string, bid: string, ask: string) => {
      const mid = String((Number(bid) + Number(ask)) / 2);
      const t: VenueBookTick = { venue, symbol, bid, bidQty: '100', ask, askQty: '100', mid, eventTime: getClock(), updateId: 1, receivedAt: getClock(), monoAt: getClock() };
      books.set(symbol, t);
      onBook?.(t);
    },
    emitTrade: (symbol: string, price: string, qty: string, isBuyerMaker: boolean | null) => {
      onTrade?.({ venue, symbol, price, qty, isBuyerMaker, tradeId: `tr-${getClock()}-${Math.random()}`, tradeSeq: getClock(), tradeTime: getClock(), receivedAt: getClock(), monoAt: getClock() });
    },
  };
}

function makeDualUniverse(nowMs: number): UniverseSnapshot {
  const mkEntry = (venue: 'gate' | 'bitget', symbol: string) => ({
    venue,
    venueKey: venueSymbolKey(venue, symbol),
    symbol,
    baseAsset: symbol.replace('USDT', ''),
    tier: 'A' as const,
    score: 90,
    catchVol24hUsd: 8_000_000,
    binanceVol24hUsd: 50_000_000,
    catchDepth50BpsUsd: 50_000,
    binanceDepth50BpsUsd: 200_000,
    binanceSlipBps: 2,
    catchMid: '2.000',
    binanceMid: '2.000',
    liveBasisBps: 0,
    emaBasisBps: 0,
    catchFundingRatePct: 0.01,
    binanceFundingRatePct: 0.01,
    nextFundingTime: nowMs + 3_600_000,
    basisPaused: false,
    fundingPaused: false,
    momentumCoolingUntil: null,
    rules: {
      venue, symbol, baseAsset: symbol.replace('USDT', ''),
      catchTickSize: '0.001', catchQtyStep: '1', catchMinQty: '1', catchMaxQty: '100000', catchMinNotional: '5',
      catchPercentUp: null, catchPercentDown: null, quantoMultiplier: venue === 'gate' ? '1' : null,
      binanceTickSize: '0.001', binanceQtyStep: '1', binanceMinQty: '1', binanceMaxQty: '100000', binanceMaxMarketQty: '100000', binanceMinNotional: '5', commonQtyStep: '1',
    },
  });
  return {
    scannedAt: nowMs,
    active: [mkEntry('gate', 'WIFUSDT'), mkEntry('bitget', 'WIFUSDT')],
    excluded: [],
    l205BlockedSymbols: [],
    error: null,
  };
}

test('WickEngine runs dual-venue shadow mode with Day-1 fidelity, concurrent hedge serialization, and idempotent commands', async () => {
  const dir = tempDir();
  let clock = 1_700_000_000_000;
  let mono = 50_000;
  const gate = makeFakeVenueRig('gate', () => clock);
  const bitget = makeFakeVenueRig('bitget', () => clock);
  const sim = createSimulatedVenues(() => clock);
  const feed = new BinanceBookFeed({ now: () => clock, monoNow: () => mono });
  const scanner = new UniverseScanner({ venues: {}, l205Check: async () => ({ blockedFor: () => null, blockedSymbols: [] }) });
  scanner.scan = async () => makeDualUniverse(clock);

  const engine = new WickEngine({
    dataDir: dir,
    gateAccountId: 'gate-uid-1',
    bitgetAccountId: 'bg-uid-1',
    binanceSource: 'oil',
    binanceBinding: OIL_BINDING,
    adapters: { gate: gate.adapter, bitget: bitget.adapter },
    binance: sim.binance,
    feed,
    scanner,
    venueStreamWarmupMs: 0,
    now: () => clock,
  });

  try {
    await engine.initialize(new AbortController().signal);
    const s0 = engine.stateView();
    assert.equal(s0.status, 'stopped');

    // Save lower shadowHedgeDelayMs so test finishes deterministically while exercising non-zero delay path
    const savedCfg = { ...DEFAULT_WICK_CONFIG, shadowHedgeDelayMs: 15, shadowHedgeSlipBps: 2 };
    await engine.saveConfig({ requestId: 'req-cfg-1', expectedRevision: s0.configRevision, config: savedCfg }, 'sess-1');

    // Start shadow mode
    const s1 = await engine.start({ requestId: 'req-start-1', mode: 'shadow', expectedSessionId: s0.sessionId }, 'sess-1');
    assert.equal(s1.status, 'shadow');
    assert.equal(s1.universe.byVenueCount.gate, 1);
    assert.equal(s1.universe.byVenueCount.bitget, 1);

    // Idempotent replay with same requestId returns exact same session state
    const replay = await engine.start({ requestId: 'req-start-1', mode: 'shadow', expectedSessionId: s0.sessionId }, 'sess-1');
    assert.equal(replay.sessionId, s1.sessionId);

    // Reusing same requestId with different params throws 409 request_reused
    await assert.rejects(
      () => engine.start({ requestId: 'req-start-1', mode: 'live', confirmLive: true }, 'sess-1'),
      err => err instanceof ContractError && err.code === 'request_reused',
    );

    // Feed live Binance BBO & venue BBO + stepOnce to place quotes on BOTH Gate & Bitget
    feed.ingestPayload({ stream: 'btcusdt@bookTicker', data: { u: 1, s: 'BTCUSDT', b: '50000', B: '1', a: '50001', A: '1', T: clock } });
    feed.ingestPayload({ stream: 'wifusdt@bookTicker', data: { u: 1, s: 'WIFUSDT', b: '2.000', B: '500', a: '2.002', A: '500', T: clock } });
    gate.emitBook('WIFUSDT', '2.000', '2.001');
    bitget.emitBook('WIFUSDT', '2.000', '2.001');

    clock += 100;
    mono += 100;
    await engine.stepOnce(new AbortController().signal);
    const sQuotes = engine.stateView();
    assert.equal(sQuotes.venues.gate.activeOrders, 2);
    assert.equal(sQuotes.venues.bitget.activeOrders, 2);

    // Advance clock before trade fills, then emit cross bookTicker -> ZERO fills
    clock += 100;
    mono += 100;
    gate.emitBook('WIFUSDT', '1.800', '1.810');
    bitget.emitBook('WIFUSDT', '1.800', '1.810');
    assert.equal(engine.store.listActivePositions('shadow').length, 0);

    // Schedule a newer Binance quote after delay window (15ms) while triggering Gate + Bitget trades simultaneously
    setTimeout(() => {
      clock += 20;
      mono += 20;
      feed.ingestPayload({ stream: 'wifusdt@bookTicker', data: { u: 2, s: 'WIFUSDT', b: '1.995', B: '500', a: '1.997', A: '500', T: clock } });
    }, 5);

    clock += 50;
    mono += 50;
    gate.emitTrade('WIFUSDT', '1.960', '200', true);
    bitget.emitTrade('WIFUSDT', '1.960', '150', true);

    for (let i = 0; i < 40; i++) {
      const cur = engine.store.listActivePositions('shadow');
      if (cur.length === 2 && cur.every(p => p.status === 'hedged')) break;
      await new Promise(r => setTimeout(r, 10));
    }

    const activePos = engine.store.listActivePositions('shadow');
    assert.equal(activePos.length, 2);
    const gatePos = activePos.find(p => p.venue === 'gate')!;
    const bitgetPos = activePos.find(p => p.venue === 'bitget')!;
    assert.ok(gatePos && bitgetPos);
    assert.equal(gatePos.shadowHedgeDelayMs, 15);
    assert.equal(gatePos.triggerBinMid, '2.001');
    assert.equal(gatePos.postDelayBinMid, '1.996');
    assert.ok(typeof gatePos.adverseSelectionBps === 'number' && gatePos.adverseSelectionBps > 0);
    assert.equal(bitgetPos.shadowHedgeDelayMs, 15);
    assert.equal(bitgetPos.postDelayBinMid, '1.996');
    assert.ok((bitgetPos.hedgedAt ?? 0) >= (gatePos.hedgedAt ?? 0));

    const tel = engine.telemetryView(24, 'shadow');
    assert.equal(tel.hedgeCount, 2);
    assert.equal(tel.byVenue.gate.hedgeCount, 1);
    assert.equal(tel.byVenue.bitget.hedgeCount, 1);
    assert.ok(tel.byVenue.gate.avgAdverseSelectionBps !== null && tel.byVenue.gate.avgAdverseSelectionBps > 0);

    // Stop cleanly
    await engine.stop({ requestId: 'req-stop-1', expectedSessionId: engine.stateView().sessionId }, 'sess-1');
    assert.equal(engine.stateView().status, 'stopped');
    assert.equal(engine.store.listActivePositions('shadow').length, 0);
  } finally {
    await engine.drain();
    cleanDir(dir);
  }
});

test('WickEngine isolates Gate outage without halting or pausing Bitget', async () => {
  const dir = tempDir();
  let clock = 1_700_000_000_000;
  let mono = 10_000;
  const gate = makeFakeVenueRig('gate', () => clock);
  const bitget = makeFakeVenueRig('bitget', () => clock);
  const sim = createSimulatedVenues(() => clock);
  const feed = new BinanceBookFeed({ now: () => clock, monoNow: () => mono });
  const scanner = new UniverseScanner({ venues: {}, l205Check: async () => ({ blockedFor: () => null, blockedSymbols: [] }) });
  scanner.scan = async () => makeDualUniverse(clock);

  const engine = new WickEngine({
    dataDir: dir,
    gateAccountId: 'gate-uid-1',
    bitgetAccountId: 'bg-uid-1',
    binanceSource: 'oil',
    binanceBinding: OIL_BINDING,
    adapters: { gate: gate.adapter, bitget: bitget.adapter },
    binance: sim.binance,
    feed,
    scanner,
    venueStreamWarmupMs: 0,
    now: () => clock,
  });

  try {
    await engine.initialize(new AbortController().signal);
    const s0 = engine.stateView();
    await engine.start({ requestId: 's-1', mode: 'shadow', expectedSessionId: s0.sessionId }, 'sess-1');

    feed.ingestPayload({ stream: 'btcusdt@bookTicker', data: { u: 1, s: 'BTCUSDT', b: '50000', B: '1', a: '50001', A: '1', T: clock } });
    feed.ingestPayload({ stream: 'wifusdt@bookTicker', data: { u: 1, s: 'WIFUSDT', b: '2.000', B: '500', a: '2.002', A: '500', T: clock } });
    gate.emitBook('WIFUSDT', '2.000', '2.001');
    bitget.emitBook('WIFUSDT', '2.000', '2.001');

    clock += 100;
    mono += 100;
    await engine.stepOnce(new AbortController().signal);
    assert.equal(engine.stateView().venues.gate.activeOrders, 2);
    assert.equal(engine.stateView().venues.bitget.activeOrders, 2);

    // Drop Gate public feed -> ONLY Gate enters wsOutageGuarded and cancels its orders; Bitget stays active!
    gate.setFeedConnected(false);
    clock += 500;
    mono += 500;
    await engine.stepOnce(new AbortController().signal);
    const view = engine.stateView();
    assert.equal(view.venues.gate.wsOutageGuarded, true);
    assert.equal(view.venues.gate.activeOrders, 0);
    assert.equal(view.venues.bitget.wsOutageGuarded, false);
    assert.equal(view.venues.bitget.activeOrders, 2);
    assert.equal(view.status, 'shadow');
  } finally {
    await engine.drain();
    cleanDir(dir);
  }
});

test('Cold-start cancels orphan orders per venue, halts on unresolved hedge, and surfaces legacy aster-wick notice without blocking', async () => {
  const dir = tempDir();
  const clock = 1_700_000_000_000;

  // Seed unsettled legacy aster-wick.sqlite (non-blocking warning only)
  const legacyDb = new DatabaseSync(join(dir, LEGACY_WICK_DB_FILE));
  legacyDb.exec(`
    CREATE TABLE wick_positions (id TEXT PRIMARY KEY, mode TEXT, status TEXT);
    INSERT INTO wick_positions VALUES ('legacy-p1', 'live', 'hedged');
  `);
  legacyDb.close();

  // Seed unsettled cex-wick order & hedge with matching account ownership so cold start halts safely
  const preStore = openWickStore(dir, () => clock, {
    gateAccountId: 'gate-uid-1',
    gateSource: 'dedicated',
    bitgetAccountId: 'bg-uid-1',
    bitgetSource: 'dedicated',
    binanceSource: 'oil',
    binanceAccountId: OIL_BINDING.accountId,
  });
  preStore.upsertPosition({
    id: 'pos-live-1',
    venue: 'gate',
    mode: 'live',
    symbol: 'WIFUSDT',
    direction: 'long_catch',
    status: 'hedging',
    catchQty: '100',
    catchAvgPrice: '2.0',
    catchClosedQty: '0',
    catchCloseAvgPrice: null,
    binanceQty: '0',
    binanceAvgPrice: null,
    binanceClosedQty: '0',
    binanceCloseAvgPrice: null,
    residualQty: '0',
    catchMakerFeeRate: '0.0002',
    catchTakerFeeRate: '0.0005',
    binanceTakerFeeRate: '0.0004',
    entrySpreadBps: null,
    exitSpreadBps: null,
    realizedPnlUsd: null,
    feesUsd: null,
    netPnlUsd: null,
    openedAt: clock - 5000,
    hedgedAt: null,
    unwindingAt: null,
    closedAt: null,
    attentionReason: null,
    updatedAt: clock - 5000,
  });
  preStore.close();

  const gate = makeFakeVenueRig('gate', () => clock);
  gate.openOrders.set('t-cwc-orphan-1', {
    venue: 'gate', symbol: 'WIFUSDT', clientOrderId: 't-cwc-orphan-1', orderId: 'ex-orphan-1',
    side: 'buy', positionSide: 'BOTH', price: '1.900', quantity: '50', filledQuantity: '0', status: 'new', updateTime: clock - 2000,
  });
  const bitget = makeFakeVenueRig('bitget', () => clock);
  const sim = createSimulatedVenues(() => clock);
  const claimsAdopted: VenueSymbolKey[] = [];

  const engine = new WickEngine({
    dataDir: dir,
    gateAccountId: 'gate-uid-1',
    bitgetAccountId: 'bg-uid-1',
    binanceSource: 'oil',
    binanceBinding: OIL_BINDING,
    adapters: { gate: gate.adapter, bitget: bitget.adapter },
    binance: sim.binance,
    l205Claims: {
      claim: async keys => ({ granted: [...keys], denied: [] }),
      release: () => {},
      localBlocked: () => ({ byVenue: { gate: new Map(), bitget: new Map(), binance: new Map() }, reasonFor: () => null }),
    },
    now: () => clock,
  });

  try {
    await engine.initialize(new AbortController().signal);
    const view = engine.stateView();
    assert.equal(view.status, 'halted');
    assert.equal(gate.openOrders.size, 0); // Orphan canceled
    assert.ok(view.legacyAsterNotice?.exists && view.legacyAsterNotice.unsettled);
    assert.ok(view.attentionPositions.length >= 1);

    claimsAdopted.push(...engine.adoptForcedClaims());
    assert.equal(claimsAdopted.includes('gate:WIFUSDT'), true);
    assert.equal(engine.isHalted(), true);
  } finally {
    await engine.drain();
    cleanDir(dir);
  }
});

test('Two-venue sequential reconcileAllVenues enforces global maxTotalNotionalUsd and trims excess on cap reduction', async () => {
  const dir = tempDir();
  let clock = 1_700_100_000_000;
  let mono = 60_000;
  const gate = makeFakeVenueRig('gate', () => clock);
  const bitget = makeFakeVenueRig('bitget', () => clock);
  const sim = createSimulatedVenues(() => clock);
  const feed = new BinanceBookFeed({ now: () => clock, monoNow: () => mono });
  const scanner = new UniverseScanner({ venues: {}, l205Check: async () => ({ blockedFor: () => null, blockedSymbols: [] }) });
  scanner.scan = async () => makeDualUniverse(clock);

  const engine = new WickEngine({
    dataDir: dir,
    gateAccountId: 'gate-uid-1',
    bitgetAccountId: 'bg-uid-1',
    binanceSource: 'oil',
    binanceBinding: OIL_BINDING,
    adapters: { gate: gate.adapter, bitget: bitget.adapter },
    binance: sim.binance,
    feed,
    scanner,
    venueStreamWarmupMs: 0,
    now: () => clock,
  });

  try {
    await engine.initialize(new AbortController().signal);
    const s0 = engine.stateView();
    const cfgCap600 = {
      ...s0.config,
      maxTotalNotionalUsd: 600,
      maxActiveSymbols: 2,
      venues: {
        gate: { ...s0.config.venues.gate, maxTotalNotionalUsd: 1000, tierA: { ...s0.config.venues.gate.tierA, notionalUsd: 200, maxSymbolSideUsd: 200 } },
        bitget: { ...s0.config.venues.bitget, maxTotalNotionalUsd: 1000, tierA: { ...s0.config.venues.bitget.tierA, notionalUsd: 200, maxSymbolSideUsd: 200 } },
      },
    };
    const s1 = await engine.saveConfig({ requestId: 'cap-cfg-1', expectedRevision: s0.configRevision, config: cfgCap600 }, 'sess-cap');
    await engine.start({ requestId: 'cap-start', mode: 'shadow', expectedRevision: s1.configRevision, expectedSessionId: s1.sessionId }, 'sess-cap');

    feed.ingestPayload({ stream: 'btcusdt@bookTicker', data: { u: 1, s: 'BTCUSDT', b: '50000', B: '1', a: '50001', A: '1', T: clock } });
    feed.ingestPayload({ stream: 'wifusdt@bookTicker', data: { u: 1, s: 'WIFUSDT', b: '2.000', B: '500', a: '2.002', A: '500', T: clock } });
    gate.emitBook('WIFUSDT', '2.000', '2.001');
    bitget.emitBook('WIFUSDT', '2.000', '2.001');

    clock += 100;
    mono += 100;
    await engine.stepOnce(new AbortController().signal);
    const v1 = engine.stateView();
    const totalQuoteNotional1 = v1.activeQuotes.reduce((sum, q) => sum + Number(q.price ?? 0) * Number(q.qty ?? 0), 0);
    assert.ok(totalQuoteNotional1 > 0 && totalQuoteNotional1 <= 600, `global quote notional must stay <= 600, got ${totalQuoteNotional1}`);
    assert.equal(v1.venues.gate.activeOrders + v1.venues.bitget.activeOrders, 2);

    clock += 500;
    mono += 500;
    feed.ingestPayload({ stream: 'btcusdt@bookTicker', data: { u: 2, s: 'BTCUSDT', b: '50000', B: '1', a: '50001', A: '1', T: clock } });
    feed.ingestPayload({ stream: 'wifusdt@bookTicker', data: { u: 2, s: 'WIFUSDT', b: '2.000', B: '500', a: '2.002', A: '500', T: clock } });
    gate.emitBook('WIFUSDT', '2.000', '2.001');
    bitget.emitBook('WIFUSDT', '2.000', '2.001');
    await engine.saveConfig({
      requestId: 'cap-cfg-2',
      expectedRevision: v1.configRevision,
      config: { ...cfgCap600, maxTotalNotionalUsd: 200 },
    }, 'sess-cap');
    await engine.stepOnce(new AbortController().signal);
    const v2 = engine.stateView();
    assert.equal(v2.activeQuotes.length, 0);
  } finally {
    await engine.drain();
    cleanDir(dir);
  }
});

test('recoverUnsettledHedges never reopens dismissed closed position, and live stop blocks on unsettled hedge', async () => {
  const dir = tempDir();
  const clock = 1_700_200_000_000;

  const preStore = openWickStore(dir, () => clock, {
    gateAccountId: 'gate-uid-1',
    gateSource: 'dedicated',
    bitgetAccountId: 'bg-uid-1',
    bitgetSource: 'dedicated',
    binanceSource: 'oil',
    binanceAccountId: OIL_BINDING.accountId,
  });
  preStore.upsertPosition({
    id: 'pos-dismissed-closed-1',
    venue: 'gate',
    mode: 'live',
    symbol: 'WIFUSDT',
    direction: 'long_catch',
    status: 'closed',
    catchQty: '50',
    catchAvgPrice: '2.0',
    catchClosedQty: '0',
    catchCloseAvgPrice: null,
    binanceQty: '0',
    binanceAvgPrice: null,
    binanceClosedQty: '0',
    binanceCloseAvgPrice: null,
    residualQty: '50',
    catchMakerFeeRate: '0.0002',
    catchTakerFeeRate: '0.0005',
    binanceTakerFeeRate: '0.0004',
    entrySpreadBps: null,
    exitSpreadBps: null,
    realizedPnlUsd: null,
    feesUsd: null,
    netPnlUsd: null,
    openedAt: clock - 10_000,
    hedgedAt: null,
    unwindingAt: null,
    closedAt: clock - 5_000,
    attentionReason: '人工核对归档：已确认',
    updatedAt: clock - 5_000,
  });
  preStore.insertHedge({
    clientOrderId: 'cwh-dangling-1',
    positionId: 'pos-dismissed-closed-1',
    venue: 'gate',
    mode: 'live',
    role: 'hedge',
    attempt: 1,
    symbol: 'WIFUSDT',
    side: 'sell',
    orderType: 'LIMIT_IOC',
    limitPrice: '1.99',
    qty: '50',
    filledQty: '0',
    avgPrice: null,
    feeUsd: null,
    status: 'unknown',
    remoteId: null,
    sentAt: clock - 9_000,
    ackAt: null,
    fillTriggerAt: clock - 9_000,
    error: 'timeout',
  });
  preStore.close();

  const gate = makeFakeVenueRig('gate', () => clock);
  const bitget = makeFakeVenueRig('bitget', () => clock);
  const sim = createSimulatedVenues(() => clock);
  sim.binance.query = async () => { throw new Error('binance unreachable'); };

  const engine = new WickEngine({
    dataDir: dir,
    gateAccountId: 'gate-uid-1',
    bitgetAccountId: 'bg-uid-1',
    binanceSource: 'oil',
    binanceBinding: OIL_BINDING,
    adapters: { gate: gate.adapter, bitget: bitget.adapter },
    binance: sim.binance,
    now: () => clock,
  });

  try {
    await engine.initialize(new AbortController().signal);
    assert.equal(engine.isHalted(), true);
    assert.equal(engine.store.getPosition('pos-dismissed-closed-1')!.status, 'closed');
    assert.equal(engine.store.listAttentionPositions().length, 0);

    const s = engine.stateView();
    const ok = await engine.stop({ requestId: 'live-stop-blocked', expectedSessionId: s.sessionId }, 's1').catch(() => null);
    assert.equal(ok, null);
  } finally {
    await engine.drain();
    cleanDir(dir);
  }
});

test('Live engine.stop() keeps paused/live instead of stopped when an unknown live hedge remains', async () => {
  const dir = tempDir();
  const clock = 1_700_250_000_000;
  const gate = makeFakeVenueRig('gate', () => clock);
  const bitget = makeFakeVenueRig('bitget', () => clock);
  const sim = createSimulatedVenues(() => clock);
  const scanner = new UniverseScanner({ venues: {}, l205Check: async () => ({ blockedFor: () => null, blockedSymbols: [] }) });
  scanner.scan = async () => makeDualUniverse(clock);

  const engine = new WickEngine({
    dataDir: dir,
    gateAccountId: 'gate-uid-1',
    bitgetAccountId: 'bg-uid-1',
    binanceSource: 'oil',
    binanceBinding: OIL_BINDING,
    adapters: { gate: gate.adapter, bitget: bitget.adapter },
    binance: sim.binance,
    scanner,
    venueStreamWarmupMs: 0,
    now: () => clock,
  });

  try {
    await engine.initialize(new AbortController().signal);
    const s0 = engine.stateView();
    await engine.start({ requestId: 'live-start-1', mode: 'live', confirmLive: true, expectedSessionId: s0.sessionId }, 'sess-live');
    assert.equal(engine.stateView().status, 'running');

    engine.store.upsertPosition({
      id: 'pos-placeholder-1',
      venue: 'gate',
      mode: 'live',
      symbol: 'WIFUSDT',
      direction: 'long_catch',
      status: 'closed',
      catchQty: '25',
      catchAvgPrice: '2.0',
      catchClosedQty: '25',
      catchCloseAvgPrice: '2.01',
      binanceQty: '25',
      binanceAvgPrice: '2.0',
      binanceClosedQty: '25',
      binanceCloseAvgPrice: '2.01',
      residualQty: '0',
      catchMakerFeeRate: '0.0002',
      catchTakerFeeRate: '0.0005',
      binanceTakerFeeRate: '0.0004',
      entrySpreadBps: 0,
      exitSpreadBps: 0,
      realizedPnlUsd: '0',
      feesUsd: '0.04',
      netPnlUsd: '-0.04',
      openedAt: clock - 5_000,
      hedgedAt: clock - 4_000,
      unwindingAt: clock - 2_000,
      closedAt: clock - 1_000,
      attentionReason: null,
      updatedAt: clock - 1_000,
    });
    engine.store.insertHedge({
      clientOrderId: 'cwh-live-stop-block-1',
      positionId: 'pos-placeholder-1',
      venue: 'gate',
      mode: 'live',
      role: 'hedge',
      attempt: 1,
      symbol: 'WIFUSDT',
      side: 'sell',
      orderType: 'LIMIT_IOC',
      limitPrice: '1.99',
      qty: '25',
      filledQty: '0',
      avgPrice: null,
      feeUsd: null,
      status: 'unknown',
      remoteId: null,
      sentAt: clock,
      ackAt: null,
      fillTriggerAt: clock,
      error: 'timeout',
    });

    const stopped = await engine.stop({ requestId: 'live-stop-1', expectedSessionId: engine.stateView().sessionId }, 'sess-live');
    assert.equal(stopped.status, 'paused');
    assert.equal(stopped.mode, 'live');
    assert.match(stopped.pauseReason ?? '', /未结对冲/);
  } finally {
    await engine.drain();
    cleanDir(dir);
  }
});

test('WickEngine observeOnly 免 API 模式：零私有调用完成双所模拟闭环，多层拦截实盘写入与未结清实盘库', async () => {
  const dir = tempDir();
  let clock = 1_700_300_000_000;
  let mono = 80_000;
  let privateCallCount = 0;

  const makeObserveAdapter = (venue: 'gate' | 'bitget') => {
    const rig = makeFakeVenueRig(venue, () => clock);
    const guard = (name: string) => () => {
      privateCallCount += 1;
      throw new Error(`observeOnly 严禁调用私有接口 ${venue}.${name}`);
    };
    const adapter: CatchVenueAdapter = {
      ...rig.adapter,
      getPositionMode: guard('getPositionMode'),
      accountBalance: guard('accountBalance'),
      positions: guard('positions'),
      setLeverage: guard('setLeverage'),
      placeLimit: guard('placeLimit'),
      placeMarket: guard('placeMarket'),
      cancelOrder: guard('cancelOrder'),
      modifyLimit: guard('modifyLimit'),
      placeBatchLimit: guard('placeBatchLimit'),
      cancelAllOpenOrders: guard('cancelAllOpenOrders'),
      queryOrder: guard('queryOrder'),
      allOpenOrdersDetailed: guard('allOpenOrdersDetailed'),
      createPrivateStream: guard('createPrivateStream'),
    };
    return { rig, adapter };
  };

  const gate = makeObserveAdapter('gate');
  const bitget = makeObserveAdapter('bitget');
  const sim = createSimulatedVenues(() => clock);
  const observeBinance = Object.assign(
    Object.create(Object.getPrototypeOf(sim.binance) as object),
    sim.binance,
    {
      place: async () => {
        privateCallCount += 1;
        throw new ContractError(409, 'live_credentials_required', '免 API 观察模式不可调用 Binance 下单');
      },
      cancel: async () => {
        privateCallCount += 1;
        throw new ContractError(409, 'live_credentials_required', '免 API 观察模式不可调用 Binance 撤单');
      },
      query: async () => {
        privateCallCount += 1;
        throw new ContractError(409, 'live_credentials_required', '免 API 观察模式不可调用 Binance 查单');
      },
    },
  ) as typeof sim.binance;
  const feed = new BinanceBookFeed({ now: () => clock, monoNow: () => mono });
  const scanner = new UniverseScanner({ venues: {}, l205Check: async () => ({ blockedFor: () => null, blockedSymbols: [] }) });
  scanner.scan = async () => makeDualUniverse(clock);

  const engine = new WickEngine({
    dataDir: dir,
    observeOnly: true,
    binanceSource: 'none',
    binanceBinding: null,
    adapters: { gate: gate.adapter, bitget: bitget.adapter },
    binance: observeBinance,
    feed,
    scanner,
    venueStreamWarmupMs: 0,
    now: () => clock,
  });

  try {
    await engine.initialize(new AbortController().signal);
    const s0 = engine.stateView();
    assert.equal(s0.observeOnly, true);
    assert.equal(s0.status, 'stopped');
    assert.equal(s0.account.binanceSource, 'none');
    assert.equal(s0.account.binanceAccountIdMasked, null);
    assert.equal(s0.venues.gate.configured, true);
    assert.equal(s0.venues.gate.liveReady, false);
    assert.equal(s0.venues.bitget.configured, true);
    assert.equal(s0.venues.bitget.liveReady, false);
    assert.equal(existsSync(join(dir, LAST_ACCOUNT_FILE)), false, 'observeOnly 不得写入 cex-wick-account.json');
    const boundRow = engine.store.db.prepare('SELECT scope FROM wick_ledger_account WHERE id = 1').get();
    assert.equal(boundRow, undefined, 'observeOnly 不得绑定 wick_ledger_account');

    // 启动实盘必须被直接拒绝
    await assert.rejects(
      () => engine.start({ requestId: 'obs-live-1', mode: 'live', confirmLive: true, expectedSessionId: s0.sessionId }, 'sess-obs'),
      err => err instanceof ContractError && err.status === 409 && err.code === 'live_credentials_required',
    );

    // 存储层必须全面拒绝任何 live 写入（订单/仓位/对冲/运行态/遥测）
    assert.throws(
      () => engine.store.upsertOrder({
        clientOrderId: 'obs-live-ord-1',
        exchangeOrderId: null,
        venue: 'gate',
        mode: 'live',
        symbol: 'WIFUSDT',
        side: 'buy',
        tier: 1,
        role: 'catch',
        price: '1.90',
        qty: '10',
        filledQty: '0',
        accountedQty: '0',
        avgPrice: null,
        feeUsd: null,
        anchorPrice: '2.00',
        targetBps: 70,
        status: 'new',
        positionId: null,
        createdAt: clock,
        updatedAt: clock,
        closedAt: null,
      }),
      err => err instanceof ContractError && err.status === 409 && err.code === 'live_credentials_required',
    );
    assert.throws(
      () => engine.store.upsertPosition({
        id: 'obs-live-pos-1',
        venue: 'gate',
        mode: 'live',
        symbol: 'WIFUSDT',
        direction: 'long_catch',
        status: 'hedged',
        catchQty: '10',
        catchAvgPrice: '2.0',
        catchClosedQty: '0',
        catchCloseAvgPrice: null,
        binanceQty: '10',
        binanceAvgPrice: '2.0',
        binanceClosedQty: '0',
        binanceCloseAvgPrice: null,
        residualQty: '0',
        catchMakerFeeRate: '0.0002',
        catchTakerFeeRate: '0.0005',
        binanceTakerFeeRate: '0.0004',
        entrySpreadBps: 50,
        exitSpreadBps: null,
        realizedPnlUsd: null,
        feesUsd: null,
        netPnlUsd: null,
        openedAt: clock,
        hedgedAt: clock,
        unwindingAt: null,
        closedAt: null,
        attentionReason: null,
        updatedAt: clock,
      }),
      err => err instanceof ContractError && err.status === 409 && err.code === 'live_credentials_required',
    );
    assert.throws(
      () => engine.store.insertHedge({
        clientOrderId: 'obs-live-hedge-1',
        positionId: 'obs-live-pos-1',
        venue: 'gate',
        mode: 'live',
        role: 'hedge',
        attempt: 1,
        symbol: 'WIFUSDT',
        side: 'sell',
        orderType: 'LIMIT_IOC',
        limitPrice: '1.99',
        qty: '10',
        filledQty: '0',
        avgPrice: null,
        feeUsd: null,
        status: 'inflight',
        remoteId: null,
        sentAt: clock,
        ackAt: null,
        fillTriggerAt: clock,
        error: null,
      }),
      err => err instanceof ContractError && err.status === 409 && err.code === 'live_credentials_required',
    );
    assert.throws(
      () => engine.store.updateHedge({
        clientOrderId: 'obs-live-hedge-1',
        positionId: 'obs-live-pos-1',
        venue: 'gate',
        mode: 'live',
        role: 'hedge',
        attempt: 1,
        symbol: 'WIFUSDT',
        side: 'sell',
        orderType: 'LIMIT_IOC',
        limitPrice: '1.99',
        qty: '10',
        filledQty: '0',
        avgPrice: null,
        feeUsd: null,
        status: 'canceled',
        remoteId: null,
        sentAt: clock,
        ackAt: clock,
        fillTriggerAt: clock,
        error: null,
      }),
      err => err instanceof ContractError && err.status === 409 && err.code === 'live_credentials_required',
    );
    assert.throws(
      () => engine.store.saveRuntimeState({
        desiredStatus: 'running',
        desiredMode: 'live',
        gateAccountId: null,
        gateSource: 'dedicated',
        bitgetAccountId: null,
        bitgetSource: 'dedicated',
        binanceSource: 'none',
        binanceAccountId: '',
        pauseReason: null,
        haltReason: null,
        lossCooldownUntil: null,
        updatedAt: clock,
      }),
      err => err instanceof ContractError && err.status === 409 && err.code === 'live_credentials_required',
    );
    assert.throws(
      () => engine.store.insertTelemetry({
        at: clock,
        venue: 'gate',
        mode: 'live',
        kind: 'hedge',
        symbol: 'WIFUSDT',
        wsDelayMs: 10,
        prepMs: 5,
        roundTripMs: 20,
        expectedSlipBps: 2,
        actualSlipBps: 2,
        note: null,
      }),
      err => err instanceof ContractError && err.status === 409 && err.code === 'live_credentials_required',
    );

    // 启动模拟盘并走完挂单 + 逐笔成交 + 延迟对冲闭环
    const savedCfg = { ...DEFAULT_WICK_CONFIG, shadowHedgeDelayMs: 10, shadowHedgeSlipBps: 2 };
    await engine.saveConfig({ requestId: 'obs-cfg-1', expectedRevision: s0.configRevision, config: savedCfg }, 'sess-obs');
    const s1 = await engine.start({ requestId: 'obs-start-1', mode: 'shadow', expectedSessionId: s0.sessionId }, 'sess-obs');
    assert.equal(s1.status, 'shadow');
    assert.equal(s1.observeOnly, true);

    feed.ingestPayload({ stream: 'btcusdt@bookTicker', data: { u: 1, s: 'BTCUSDT', b: '50000', B: '1', a: '50001', A: '1', T: clock } });
    feed.ingestPayload({ stream: 'wifusdt@bookTicker', data: { u: 1, s: 'WIFUSDT', b: '2.000', B: '500', a: '2.002', A: '500', T: clock } });
    gate.rig.emitBook('WIFUSDT', '2.000', '2.001');
    bitget.rig.emitBook('WIFUSDT', '2.000', '2.001');
    clock += 100;
    mono += 100;
    await engine.stepOnce(new AbortController().signal);
    const sQuotes = engine.stateView();
    assert.equal(sQuotes.venues.gate.activeOrders, 2);
    assert.equal(sQuotes.venues.bitget.activeOrders, 2);
    assert.equal(sQuotes.venues.gate.streamHealthy, true);
    assert.equal(sQuotes.venues.bitget.streamHealthy, true);

    clock += 50;
    mono += 50;
    gate.rig.emitTrade('WIFUSDT', '1.960', '200', true);
    for (let i = 0; i < 40; i++) {
      const cur = engine.store.listActivePositions('shadow');
      if (cur.length === 1 && cur[0]!.status === 'hedged') break;
      await new Promise(r => setTimeout(r, 10));
    }
    const activeShadow = engine.store.listActivePositions('shadow');
    assert.equal(activeShadow.length, 1);
    assert.equal(activeShadow[0]!.status, 'hedged');
    assert.equal(privateCallCount, 0, '免 API 观察模式全流程不得触发任何私有接口调用');

    // 保留运行中的 shadow 状态直接排空重启，验证自动恢复 shadow
    await engine.drain();

    const engine2 = new WickEngine({
      dataDir: dir,
      observeOnly: true,
      allowAutoResume: true,
      binanceSource: 'none',
      binanceBinding: null,
      adapters: { gate: makeObserveAdapter('gate').adapter, bitget: makeObserveAdapter('bitget').adapter },
      binance: observeBinance,
      feed: new BinanceBookFeed({ now: () => clock, monoNow: () => mono }),
      scanner,
      venueStreamWarmupMs: 0,
      now: () => clock,
    });
    try {
      await engine2.initialize(new AbortController().signal);
      assert.equal(engine2.stateView().status, 'shadow');
      assert.equal(engine2.stateView().recoveryNotice?.kind, 'resumed');
      assert.equal(privateCallCount, 0);
    } finally {
      await engine2.drain();
    }

    // 模拟残留的 live runtime state：observeOnly 必须阻止恢复实盘并停在 stopped
    const rawStore = openWickStore(dir, () => clock);
    rawStore.saveRuntimeState({
      desiredStatus: 'running',
      desiredMode: 'live',
      pauseReason: null,
      haltReason: null,
      lossCooldownUntil: null,
      gateAccountId: 'g-1',
      gateSource: 'dedicated',
      bitgetAccountId: 'b-1',
      bitgetSource: 'dedicated',
      binanceSource: 'oil',
      binanceAccountId: 'bn-1',
      updatedAt: clock,
    });
    rawStore.close();

    const engine3 = new WickEngine({
      dataDir: dir,
      observeOnly: true,
      allowAutoResume: true,
      binanceSource: 'none',
      binanceBinding: null,
      adapters: { gate: makeObserveAdapter('gate').adapter, bitget: makeObserveAdapter('bitget').adapter },
      binance: observeBinance,
      feed: new BinanceBookFeed({ now: () => clock, monoNow: () => mono }),
      scanner,
      venueStreamWarmupMs: 0,
      now: () => clock,
    });
    try {
      await engine3.initialize(new AbortController().signal);
      assert.equal(engine3.stateView().status, 'stopped');
      assert.equal(engine3.stateView().recoveryNotice?.kind, 'blocked');
    } finally {
      await engine3.drain();
    }

    // 停机前为已停止的 live 状态：不产生误导性的 blocked 拦截提示
    const rawStoreStoppedLive = openWickStore(dir, () => clock);
    rawStoreStoppedLive.saveRuntimeState({
      desiredStatus: 'stopped',
      desiredMode: 'live',
      pauseReason: null,
      haltReason: null,
      lossCooldownUntil: null,
      gateAccountId: 'g-1',
      gateSource: 'dedicated',
      bitgetAccountId: 'b-1',
      bitgetSource: 'dedicated',
      binanceSource: 'oil',
      binanceAccountId: 'bn-1',
      updatedAt: clock,
    });
    rawStoreStoppedLive.close();

    const engineStoppedLive = new WickEngine({
      dataDir: dir,
      observeOnly: true,
      allowAutoResume: true,
      binanceSource: 'none',
      binanceBinding: null,
      adapters: { gate: makeObserveAdapter('gate').adapter, bitget: makeObserveAdapter('bitget').adapter },
      binance: observeBinance,
      feed: new BinanceBookFeed({ now: () => clock, monoNow: () => mono }),
      scanner,
      venueStreamWarmupMs: 0,
      now: () => clock,
    });
    try {
      await engineStoppedLive.initialize(new AbortController().signal);
      assert.equal(engineStoppedLive.stateView().status, 'stopped');
      assert.equal(engineStoppedLive.stateView().recoveryNotice, null);
    } finally {
      await engineStoppedLive.drain();
    }

    // 影子 attention 仓位 + 未结影子对冲 + halted/paused(shadow) 重启恢复：不得误判为未结清实盘而死锁
    const shadowAttnStore = openWickStore(dir, () => clock, undefined, null, { shadowOnly: true });
    shadowAttnStore.upsertPosition({
      id: 'pos-shadow-attn-1',
      venue: 'gate',
      mode: 'shadow',
      symbol: 'WIFUSDT',
      direction: 'long_catch',
      status: 'attention',
      catchQty: '10',
      catchAvgPrice: '2.0',
      catchClosedQty: '0',
      catchCloseAvgPrice: null,
      binanceQty: '0',
      binanceAvgPrice: null,
      binanceClosedQty: '0',
      binanceCloseAvgPrice: null,
      residualQty: '10',
      catchMakerFeeRate: '0.0002',
      catchTakerFeeRate: '0.0005',
      binanceTakerFeeRate: '0.0004',
      entrySpreadBps: null,
      exitSpreadBps: null,
      realizedPnlUsd: null,
      feesUsd: null,
      netPnlUsd: null,
      openedAt: clock,
      hedgedAt: null,
      unwindingAt: null,
      closedAt: null,
      attentionReason: '影子模拟成交量低于 Binance minQty',
      updatedAt: clock,
    });
    shadowAttnStore.insertHedge({
      clientOrderId: 'cwh-shadow-inflight-1',
      positionId: 'pos-shadow-attn-1',
      venue: 'gate',
      mode: 'shadow',
      role: 'hedge',
      attempt: 1,
      symbol: 'WIFUSDT',
      side: 'sell',
      orderType: 'LIMIT_IOC',
      limitPrice: '1.99',
      qty: '10',
      filledQty: '0',
      avgPrice: null,
      feeUsd: null,
      status: 'inflight',
      remoteId: null,
      sentAt: clock,
      ackAt: null,
      fillTriggerAt: clock,
      error: null,
    });
    shadowAttnStore.saveRuntimeState({
      desiredStatus: 'halted',
      desiredMode: 'shadow',
      pauseReason: null,
      haltReason: '影子对冲异常停机',
      lossCooldownUntil: null,
      gateAccountId: null,
      gateSource: 'dedicated',
      bitgetAccountId: null,
      bitgetSource: 'dedicated',
      binanceSource: 'none',
      binanceAccountId: '',
      updatedAt: clock,
    });
    assert.deepEqual(unsettledWickReasons(shadowAttnStore.db), [], '影子 attention 仓位与影子未结对冲不得计入实盘未结清原因');
    shadowAttnStore.close();

    const engineShadowHalted = new WickEngine({
      dataDir: dir,
      observeOnly: true,
      allowAutoResume: true,
      binanceSource: 'none',
      binanceBinding: null,
      adapters: { gate: makeObserveAdapter('gate').adapter, bitget: makeObserveAdapter('bitget').adapter },
      binance: observeBinance,
      feed: new BinanceBookFeed({ now: () => clock, monoNow: () => mono }),
      scanner,
      venueStreamWarmupMs: 0,
      now: () => clock,
    });
    try {
      await engineShadowHalted.initialize(new AbortController().signal);
      assert.equal(engineShadowHalted.stateView().status, 'halted');
      assert.equal(engineShadowHalted.stateView().attentionPositions.length, 1);
      assert.equal(engineShadowHalted.store.getHedge('cwh-shadow-inflight-1')?.status, 'canceled');
      await engineShadowHalted.dismissPosition({ requestId: 'dismiss-shadow-attn', positionId: 'pos-shadow-attn-1', note: '测试归档' }, 'sess-obs');
      assert.equal(engineShadowHalted.stateView().attentionPositions.length, 0);
    } finally {
      await engineShadowHalted.drain();
    }

    // paused(shadow) 带冷却时间重启恢复
    const shadowPausedStore = openWickStore(dir, () => clock, undefined, null, { shadowOnly: true });
    shadowPausedStore.saveRuntimeState({
      desiredStatus: 'paused',
      desiredMode: 'shadow',
      pauseReason: '连续亏损冷却中',
      haltReason: null,
      lossCooldownUntil: clock + 60_000,
      gateAccountId: null,
      gateSource: 'dedicated',
      bitgetAccountId: null,
      bitgetSource: 'dedicated',
      binanceSource: 'none',
      binanceAccountId: '',
      updatedAt: clock,
    });
    shadowPausedStore.close();

    const engineShadowPaused = new WickEngine({
      dataDir: dir,
      observeOnly: true,
      allowAutoResume: true,
      binanceSource: 'none',
      binanceBinding: null,
      adapters: { gate: makeObserveAdapter('gate').adapter, bitget: makeObserveAdapter('bitget').adapter },
      binance: observeBinance,
      feed: new BinanceBookFeed({ now: () => clock, monoNow: () => mono }),
      scanner,
      venueStreamWarmupMs: 0,
      now: () => clock,
    });
    try {
      await engineShadowPaused.initialize(new AbortController().signal);
      assert.equal(engineShadowPaused.stateView().status, 'paused');
      assert.equal(engineShadowPaused.stateView().lossCooldownUntil, clock + 60_000);
      assert.equal(engineShadowPaused.stateView().recoveryNotice?.kind, 'resumed');
    } finally {
      await engineShadowPaused.drain();
    }

    // 存在未结清 live 仓位时，openWickStore(shadowOnly) / WickEngine(observeOnly) 必须 fail-closed 拒绝
    const dirtyStore = openWickStore(dir, () => clock);
    dirtyStore.upsertPosition({
      id: 'pos-live-unsettled-obs',
      venue: 'gate',
      mode: 'live',
      symbol: 'WIFUSDT',
      direction: 'long_catch',
      status: 'hedged',
      catchQty: '10',
      catchAvgPrice: '2.0',
      catchClosedQty: '0',
      catchCloseAvgPrice: null,
      binanceQty: '10',
      binanceAvgPrice: '2.0',
      binanceClosedQty: '0',
      binanceCloseAvgPrice: null,
      residualQty: '0',
      catchMakerFeeRate: '0.0002',
      catchTakerFeeRate: '0.0005',
      binanceTakerFeeRate: '0.0004',
      entrySpreadBps: 50,
      exitSpreadBps: null,
      realizedPnlUsd: null,
      feesUsd: null,
      netPnlUsd: null,
      openedAt: clock,
      hedgedAt: clock,
      unwindingAt: null,
      closedAt: null,
      attentionReason: null,
      updatedAt: clock,
    });
    dirtyStore.close();

    assert.throws(
      () => new WickEngine({
        dataDir: dir,
        observeOnly: true,
        binanceSource: 'none',
        binanceBinding: null,
        adapters: { gate: makeObserveAdapter('gate').adapter, bitget: makeObserveAdapter('bitget').adapter },
        binance: observeBinance,
        now: () => clock,
      }),
      err => err instanceof ContractError && err.status === 409 && err.code === 'unsettled_live_ledger',
    );
  } finally {
    await engine.drain().catch(() => {});
    cleanDir(dir);
  }
});

test('WickEngine.refreshUniverse 记录单所 venueErrors 扫描异常日志并透传给状态视图', async () => {
  const dir = tempDir();
  const clock = 1_700_000_000_000;
  const mono = 10_000;
  const logs: string[] = [];
  const gateRig = makeFakeVenueRig('gate', () => clock);
  const bitgetRig = makeFakeVenueRig('bitget', () => clock);
  const scanner = new UniverseScanner({
    venues: { gate: gateRig.adapter, bitget: bitgetRig.adapter },
    l205Check: async () => ({ blockedFor: () => null, blockedSymbols: [] }),
  });
  scanner.scan = async (): Promise<UniverseSnapshot> => ({
    scannedAt: clock,
    active: [],
    excluded: [],
    l205BlockedSymbols: [],
    error: null,
    venueErrors: { bitget: 'Bitget 合约目录异常：合约名无效' },
  });
  const engine = new WickEngine({
    dataDir: dir,
    observeOnly: true,
    binanceSource: 'none',
    binanceBinding: null,
    adapters: { gate: gateRig.adapter, bitget: bitgetRig.adapter },
    binance: createSimulatedVenues(() => clock).binance,
    feed: new BinanceBookFeed({ now: () => clock, monoNow: () => mono }),
    scanner,
    venueStreamWarmupMs: 0,
    now: () => clock,
    log: msg => { logs.push(msg); },
  });
  try {
    await engine.refreshUniverse(new AbortController().signal, null);
    assert.ok(logs.some(line => line.includes('选币扫描异常（BITGET）：Bitget 合约目录异常：合约名无效')), `日志应记录 Bitget 选币异常，实际: ${logs.join(' | ')}`);
    assert.equal(engine.stateView().universe.venueErrors?.bitget, 'Bitget 合约目录异常：合约名无效');
  } finally {
    await engine.drain().catch(() => {});
    cleanDir(dir);
  }
});
