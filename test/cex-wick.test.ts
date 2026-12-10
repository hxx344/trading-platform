import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { ContractError, type AccountBinding } from '../src/contracts.ts';
import { SIM_ACCOUNTS, createSimulatedVenues } from '../src/simulation.ts';
import { BinanceBookFeed } from '../src/cex-wick/binance-feed.ts';
import { WickEngine } from '../src/cex-wick/engine.ts';
import { LEGACY_WICK_DB_FILE } from '../src/cex-wick/setup.ts';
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
