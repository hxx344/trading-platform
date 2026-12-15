import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ContractError, type AccountBinding } from '../src/contracts.ts';
import { SIM_ACCOUNTS, createSimulatedVenues } from '../src/simulation.ts';
import { BinanceBookFeed } from '../src/cex-wick/binance-feed.ts';
import { WickHedger } from '../src/cex-wick/hedger.ts';
import { positionOrdersView } from '../src/cex-wick/order-detail.ts';
import { computePositionPnl, pnlForPosition } from '../src/cex-wick/pnl.ts';
import {
  WickQuoter,
  assertWickReport,
  computeSymbolQuoteMarginUsd,
  mergeOrderMonotonic,
} from '../src/cex-wick/quoter.ts';
import { openWickStore } from '../src/cex-wick/store.ts';
import {
  DEFAULT_WICK_CONFIG,
  venueSymbolKey,
  type UniverseSymbolEntry,
  type WickConfig,
} from '../src/cex-wick/types.ts';
import { WickUnwinder } from '../src/cex-wick/unwinder.ts';
import { createBitgetVenueAdapter } from '../src/cex-wick/venues/bitget-adapter.ts';
import type {
  CatchVenueAdapter,
  VenueBookTick,
  VenueLimitOrderRequest,
  VenueOpenOrderSummary,
  VenueOrderReport,
} from '../src/cex-wick/venues/types.ts';

const tempDir = () => mkdtempSync(join(tmpdir(), 'tp-cex-wick-ord-'));
const cleanDir = (dir: string) => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } };

const BINANCE_BINDING: AccountBinding = {
  venue: 'binance',
  environment: 'mainnet',
  accountId: 'bn-test-1',
  accountMode: 'portfolio-margin',
  credentialVersion: 1,
};

function makeUniverseEntry(venue: 'gate' | 'bitget', symbol = 'WIFUSDT'): UniverseSymbolEntry {
  return {
    venue,
    venueKey: venueSymbolKey(venue, symbol),
    symbol,
    baseAsset: 'WIF',
    tier: 'A',
    score: 95,
    catchVol24hUsd: 8_000_000,
    binanceVol24hUsd: 40_000_000,
    catchDepth50BpsUsd: 60_000,
    binanceDepth50BpsUsd: 200_000,
    binanceSlipBps: 2,
    catchMid: '2.000',
    binanceMid: '2.000',
    liveBasisBps: 0,
    emaBasisBps: 0,
    catchFundingRatePct: 0.01,
    binanceFundingRatePct: 0.01,
    nextFundingTime: Date.now() + 3_600_000,
    basisPaused: false,
    fundingPaused: false,
    momentumCoolingUntil: null,
    rules: {
      venue,
      symbol,
      baseAsset: 'WIF',
      catchTickSize: '0.001',
      catchQtyStep: '1',
      catchMinQty: '1',
      catchMaxQty: '100000',
      catchMinNotional: '5',
      catchPercentUp: null,
      catchPercentDown: null,
      quantoMultiplier: venue === 'gate' ? '1' : null,
      binanceTickSize: '0.001',
      binanceQtyStep: '1',
      binanceMinQty: '1',
      binanceMaxQty: '100000',
      binanceMaxMarketQty: '100000',
      binanceMinNotional: '5',
      commonQtyStep: '1',
    },
  };
}

function makeQuoterStubAdapter(venue: 'gate' | 'bitget'): CatchVenueAdapter {
  const prefix = venue === 'gate' ? 't-cw' : 'cw';
  return {
    venue,
    accountId: `${venue}-acct-1`,
    orderPrefix: prefix,
    maxBatchOrders: 10,
    supportsInPlaceModify: true,
    allLimitRules: async () => [],
    limitRule: async () => ({
      venue,
      symbol: 'WIFUSDT',
      venueSymbol: venue === 'gate' ? 'WIF_USDT' : 'WIFUSDT',
      baseAsset: 'WIF',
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
    depth: async () => ({ symbol: 'WIFUSDT', bids: [['2.000', '10']], asks: [['2.001', '10']], lastUpdateId: 1, venueTime: 0, receivedAt: 0 }),
    getPositionMode: async () => 'one-way',
    accountBalance: async () => ({ venue, accountId: `${venue}-acct-1`, canTrade: true, availableBalance: '5000', totalWalletBalance: '5000', totalMarginBalance: '5000', totalInitialMargin: '0', receivedAt: 0 }),
    positions: async () => [],
    setLeverage: async (s, l) => ({ symbol: s, leverage: l }),
    placeLimit: async (req: VenueLimitOrderRequest): Promise<VenueOrderReport> => ({
      venue,
      clientOrderId: req.clientOrderId,
      orderId: `ex-${req.clientOrderId}`,
      symbol: req.symbol,
      side: req.side,
      positionSide: 'BOTH',
      price: req.price,
      quantity: req.quantity,
      averagePrice: null,
      filledQuantity: '0',
      feeUsd: null,
      status: 'new',
      updateTime: 10_000,
    }),
    placeMarket: async req => ({
      venue,
      clientOrderId: req.clientOrderId,
      orderId: `ex-mkt-${req.clientOrderId}`,
      symbol: req.symbol,
      side: req.side,
      positionSide: 'BOTH',
      price: null,
      quantity: req.quantity,
      averagePrice: '2.000',
      filledQuantity: req.quantity,
      feeUsd: '0.05',
      status: 'filled',
      updateTime: 10_000,
    }),
    cancelOrder: async (_sym, cid) => ({
      venue,
      clientOrderId: cid,
      orderId: `ex-${cid}`,
      symbol: 'WIFUSDT',
      side: 'buy',
      positionSide: 'BOTH',
      price: '1.986',
      quantity: '500',
      averagePrice: null,
      filledQuantity: '0',
      feeUsd: null,
      status: 'canceled',
      updateTime: 10_005,
    }),
    modifyLimit: async req => ({
      venue,
      clientOrderId: req.clientOrderId,
      orderId: req.orderId ?? `ex-${req.clientOrderId}`,
      symbol: req.symbol,
      side: req.side,
      positionSide: 'BOTH',
      price: req.price,
      quantity: req.quantity,
      averagePrice: null,
      filledQuantity: '0',
      feeUsd: null,
      status: 'new',
      updateTime: 10_005,
    }),
    placeBatchLimit: async () => [],
    cancelAllOpenOrders: async () => undefined,
    queryOrder: async () => null,
    allOpenOrdersDetailed: async (): Promise<VenueOpenOrderSummary[]> => [],
    subscribePrefixedOrders: () => () => undefined,
    createPublicFeed: () => ({ venue, start: () => {}, stop: () => {}, setSymbols: () => {}, getBook: () => null, ingestPayload: () => false, health: () => ({ venue, connected: false, subscribedCount: 0, activeConnections: 0, startedAt: null, lastMessageAt: null, lastMessageAgeMs: null, outageCount: 0, lastError: null }) }),
    createPrivateStream: () => ({ venue, start: () => {}, stop: () => {}, isConnected: () => false, ingestPayload: () => false, health: () => ({ connected: false, lastMessageAt: null, lastError: null, reconnectCount: 0 }) }),
  };
}

test('Day-1 shadow fidelity: pure bookTicker causes ZERO fills; directional trade fills; pollBasis never virtual-fills', async () => {
  const dir = tempDir();
  let clock = 100_000;
  let mono = 10_000;
  const store = openWickStore(dir, () => clock);
  const feed = new BinanceBookFeed({ now: () => clock, monoNow: () => mono });
  const fills: { side: string; filledQty: string; avgPrice: string | null }[] = [];
  const cfg: WickConfig = { ...DEFAULT_WICK_CONFIG };

  try {
    feed.ingestPayload({ stream: 'wifusdt@bookTicker', data: { u: 1, s: 'WIFUSDT', b: '2.000', B: '500', a: '2.001', A: '500', T: clock } });
    feed.ingestPayload({ stream: 'btcusdt@bookTicker', data: { u: 1, s: 'BTCUSDT', b: '50000', B: '10', a: '50001', A: '10', T: clock } });

    const entry = makeUniverseEntry('gate', 'WIFUSDT');
    let depthPrice = '1.900';
    const adapter = makeQuoterStubAdapter('gate');
    adapter.depth = async () => ({ symbol: 'WIFUSDT', bids: [[depthPrice, '5000']], asks: [['2.050', '5000']], lastUpdateId: 2, venueTime: clock, receivedAt: clock });

    const quoter = new WickQuoter({
      venue: 'gate',
      adapter,
      feed,
      getVenueBook: () => ({ venue: 'gate', symbol: 'WIFUSDT', bid: '2.000', bidQty: '100', ask: '2.001', askQty: '100', mid: '2.0005', eventTime: clock, updateId: 1, receivedAt: clock, monoAt: mono }),
      store,
      onFill: f => fills.push({ side: f.side, filledQty: f.filledQty, avgPrice: f.avgPrice }),
      now: () => clock,
    });

    await quoter.reconcileAll({
      universe: [entry],
      universeScannedAt: clock,
      config: cfg,
      mode: 'shadow',
      canOpenNew: true,
      blockedSymbols: new Set(),
      signal: new AbortController().signal,
    });

    const summaries = quoter.listSlotSummaries();
    assert.equal(summaries.length, 2); // Tier A buy & sell
    const buyOrder = summaries.find(s => s.side === 'buy')!;
    assert.ok(Number(buyOrder.price) < 1.99);

    // 1. bookTicker prints BELOW our buy price -> MUST NOT trigger any shadow fill!
    clock += 100;
    quoter.handleVenueBookTicker({
      venue: 'gate',
      symbol: 'WIFUSDT',
      bid: '1.800',
      bidQty: '500',
      ask: '1.805',
      askQty: '500',
      mid: '1.8025',
      eventTime: clock,
      updateId: 2,
      receivedAt: clock,
      monoAt: mono + 100,
    }, cfg);
    assert.equal(fills.length, 0);

    // 2. REST pollBasis sees ask below buy order -> MUST NOT trigger any shadow fill!
    depthPrice = '1.700';
    adapter.depth = async () => ({ symbol: 'WIFUSDT', bids: [['1.690', '5000']], asks: [['1.700', '5000']], lastUpdateId: 3, venueTime: clock, receivedAt: clock });
    await quoter.pollBasis([entry], new AbortController().signal, cfg, clock);
    assert.equal(fills.length, 0);

    // 3. Stale trade received BEFORE quote createdAt -> MUST NOT fill
    quoter.handleVenueTrade({
      venue: 'gate',
      symbol: 'WIFUSDT',
      price: '1.800',
      qty: '500',
      isBuyerMaker: true,
      tradeId: 't-old',
      tradeSeq: 1,
      tradeTime: 90_000,
      receivedAt: 99_999,
      monoAt: 9_999,
    }, 'shadow', true);
    assert.equal(fills.length, 0);

    // 4. Trade AT order price but buyer-initiated (isBuyerMaker === false) -> passive buy limit does NOT fill
    clock += 100;
    quoter.handleVenueTrade({
      venue: 'gate',
      symbol: 'WIFUSDT',
      price: buyOrder.price!,
      qty: '200',
      isBuyerMaker: false,
      tradeId: 't-taker-buy',
      tradeSeq: 2,
      tradeTime: clock,
      receivedAt: clock,
      monoAt: mono + 200,
    }, 'shadow', true);
    assert.equal(fills.length, 0);

    // 5. Partial seller-initiated trade strictly below buyOrder.price -> PARTIAL fill of 150!
    clock += 50;
    quoter.handleVenueTrade({
      venue: 'gate',
      symbol: 'WIFUSDT',
      price: '1.800',
      qty: '150',
      isBuyerMaker: true,
      tradeId: 't-hit-1',
      tradeSeq: 3,
      tradeTime: clock,
      receivedAt: clock,
      monoAt: mono + 250,
    }, 'shadow', true);
    assert.equal(fills.length, 1);
    assert.equal(fills[0]!.side, 'buy');
    assert.equal(fills[0]!.filledQty, '150');
    assert.equal(fills[0]!.avgPrice, buyOrder.price);
  } finally {
    store.close();
    cleanDir(dir);
  }
});

test('mergeOrderMonotonic & assertWickReport reject cross-venue tampering and preserve monotonic fills', () => {
  const existing = mergeOrderMonotonic(null, {
    clientOrderId: 'cw01',
    exchangeOrderId: 'ex-1',
    venue: 'bitget',
    mode: 'live',
    symbol: 'WIFUSDT',
    role: 'catch',
    tier: 1,
    side: 'buy',
    price: '1.98',
    qty: '100',
    filledQty: '40',
    avgPrice: '1.98',
    feeUsd: '0.02',
    statusAt: 2000,
    reportAt: 2000,
    anchorPrice: '2.00',
    targetBps: 70,
    status: 'partially-filled',
    positionId: null,
    createdAt: 1000,
    updatedAt: 2000,
    closedAt: null,
  });

  // Regressed filledQty at newer timestamp marks status unknown safely
  const regressed = mergeOrderMonotonic(existing, {
    ...existing,
    filledQty: '20',
    status: 'partially-filled',
    statusAt: 3000,
    reportAt: 3000,
    updatedAt: 3000,
  });
  assert.equal(regressed.filledQty, '40');
  assert.equal(regressed.status, 'unknown');

  // Cross-venue report throws
  assert.throws(() => assertWickReport({
    venue: 'gate',
    clientOrderId: 'cw01',
    orderId: 'ex-1',
    symbol: 'WIFUSDT',
    side: 'buy',
    positionSide: 'BOTH',
    price: '1.98',
    quantity: '100',
    averagePrice: '1.98',
    filledQuantity: '40',
    feeUsd: null,
    status: 'partially-filled',
    updateTime: 2500,
  }, existing, 'bitget', 'catch', 'live'));

  // computeSymbolQuoteMarginUsd checks both margin factor modes
  assert.equal(computeSymbolQuoteMarginUsd(1000, 1000, 5, 1), 200);
  assert.equal(computeSymbolQuoteMarginUsd(1000, 1000, 5, 2), 400);
});

test('Shadow maker unwind fills strictly on VenueTrade, settles 4-leg VIP0 fees, and verifies positionOrdersView', async () => {
  const dir = tempDir();
  let clock = 200_000;
  let mono = 20_000;
  const store = openWickStore(dir, () => clock);
  const feed = new BinanceBookFeed({ now: () => clock, monoNow: () => mono });
  const sim = createSimulatedVenues(() => clock);
  const entry = makeUniverseEntry('bitget', 'WIFUSDT');
  const adapter = makeQuoterStubAdapter('bitget');
  let venueTick: VenueBookTick = {
    venue: 'bitget', symbol: 'WIFUSDT', bid: '2.000', bidQty: '500', ask: '2.002', askQty: '500', mid: '2.001',
    eventTime: clock, updateId: 1, receivedAt: clock, monoAt: mono,
  };

  try {
    feed.ingestPayload({ stream: 'wifusdt@bookTicker', data: { u: 1, s: 'WIFUSDT', b: '2.000', B: '500', a: '2.001', A: '500', T: clock } });
    const cfg: WickConfig = { ...DEFAULT_WICK_CONFIG, shadowHedgeDelayMs: 5, shadowHedgeSlipBps: 2, unwindMode: 'maker_first' };

    const hedger = new WickHedger({
      binance: sim.binance,
      binanceBinding: BINANCE_BINDING,
      feed,
      store,
      getRules: () => entry.rules,
      onHaltRequired: reason => { throw new Error(reason); },
      onAlert: () => {},
      now: () => clock,
      sleep: async ms => {
        clock += ms;
        mono += ms;
        feed.ingestPayload({ stream: 'wifusdt@bookTicker', data: { u: 2, s: 'WIFUSDT', b: '1.999', B: '500', a: '2.000', A: '500', T: clock } });
      },
    });

    const unwinder = new WickUnwinder({
      adapters: { bitget: adapter },
      binance: sim.binance,
      hedger,
      feed,
      getVenueBook: () => venueTick,
      store,
      getUniverseEntry: () => entry,
      onHaltRequired: reason => { throw new Error(reason); },
      onAlert: () => {},
      now: () => clock,
    });

    // Open a shadow fill directly via store/hedger
    store.upsertOrder({
      clientOrderId: 'cw-catch-1',
      exchangeOrderId: 'shadow-cw-catch-1',
      venue: 'bitget',
      mode: 'shadow',
      symbol: 'WIFUSDT',
      role: 'catch',
      tier: 1,
      side: 'buy',
      price: '1.980',
      qty: '100',
      filledQty: '100',
      accountedQty: '0',
      avgPrice: '1.980',
      feeUsd: null,
      anchorPrice: '2.000',
      targetBps: 70,
      status: 'filled',
      orderType: 'GTX',
      positionId: null,
      createdAt: clock - 10,
      updatedAt: clock,
      closedAt: clock,
    });
    const pos = await hedger.handleCatchFill({
      venue: 'bitget',
      clientOrderId: 'cw-catch-1',
      exchangeOrderId: 'shadow-cw-catch-1',
      symbol: 'WIFUSDT',
      side: 'buy',
      filledQty: '100',
      quantity: '100',
      avgPrice: '1.980',
      status: 'filled',
      tradeTime: clock,
      receivedAt: clock,
      mode: 'shadow',
    }, cfg, new AbortController().signal);
    assert.ok(pos);
    assert.equal(pos.venue, 'bitget');
    assert.equal(pos.triggerBinMid, '2.0005');
    assert.equal(pos.postDelayBinMid, '1.9995');

    // Step unwinder after revert (Binance mid now >= catchAvg + target) -> places resting shadow maker sell order
    clock += 1_000;
    mono += 1_000;
    feed.ingestPayload({ stream: 'wifusdt@bookTicker', data: { u: 3, s: 'WIFUSDT', b: '2.004', B: '500', a: '2.005', A: '500', T: clock } });
    venueTick = { ...venueTick, bid: '2.004', ask: '2.005', mid: '2.0045', eventTime: clock, receivedAt: clock, monoAt: mono };
    await unwinder.tick(cfg, new AbortController().signal);

    // Must still be open before a real VenueTrade hits our resting maker unwind!
    assert.equal(store.getPosition(pos.id)!.status, 'unwinding');
    const unwindOrd = store.listOrdersForPosition(pos.id).find(o => o.role === 'unwind')!;
    assert.ok(unwindOrd);

    // Emit matching VenueTrade on Bitget above unwind limit price
    clock += 50;
    mono += 50;
    feed.ingestPayload({ stream: 'wifusdt@bookTicker', data: { u: 4, s: 'WIFUSDT', b: '2.005', B: '500', a: '2.006', A: '500', T: clock } });
    unwinder.handleShadowVenueTrade({
      venue: 'bitget',
      symbol: 'WIFUSDT',
      price: '2.006',
      qty: '100',
      isBuyerMaker: false,
      tradeId: 'bg-t-close',
      tradeSeq: 1,
      tradeTime: clock,
      receivedAt: clock,
      monoAt: mono,
    }, cfg, new AbortController().signal);

    // Allow microtask queue + hedge delay to settle cleanly
    for (let i = 0; i < 10; i++) {
      if (store.getPosition(pos.id)!.status === 'closed') break;
      await new Promise(r => setTimeout(r, 10));
    }

    const closed = store.getPosition(pos.id)!;
    assert.equal(closed.status, 'closed');
    const pnl = pnlForPosition(store, closed);
    assert.ok(pnl && Number(pnl.feesUsd) > 0);

    // Verify computePositionPnl matches 4-leg Bitget VIP0 (maker 0.0002 + maker 0.0002) + Binance taker (0.0004 * 2)
    const manual = computePositionPnl(closed);
    assert.ok(Math.abs(Number(manual.feesUsd) - Number(pnl.feesUsd)) < 0.01);

    const catchDetail = positionOrdersView(store, pos.id, { leg: 'catch', after: null, limit: 20, mode: 'shadow' });
    assert.equal(catchDetail.items.length, 2);
    assert.equal(catchDetail.gaps.length, 0);
    const binDetail = positionOrdersView(store, pos.id, { leg: 'binance', after: null, limit: 20, mode: 'shadow' });
    assert.equal(binDetail.items.length, 2);
    assert.equal(binDetail.gaps.length, 0);
  } finally {
    store.close();
    cleanDir(dir);
  }
});

test('#218 Bitget 多标的批挂首笔 HTTP 等待期间急停、撤权或盘口失效，下一标的不发送、不预记', async () => {
  for (const scenario of ['halt', 'revoked', 'stale', 'normal']) {
    const dir = tempDir();
    let clock = 1_700_000_000_000;
    const now = () => clock;
    const store = openWickStore(dir, now);
    const feed = new BinanceBookFeed({ now, monoNow: now });
    const symbols = ['WIFUSDT', 'SOLUSDT'];
    const posts: string[] = [];
    const signal = new AbortController().signal;
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    let valid = true;
    const adapter = createBitgetVenueAdapter({
      accountId: 'offline', credentials: () => valid ? { apiKey: 'key', apiSecret: 'secret', passphrase: 'pass' } : null,
      now, monotonic: now,
      fetchImpl: async (url, init) => {
        if (url.includes('/public/time')) return Response.json({ code: '00000', data: { serverTime: String(clock) } });
        if (url.includes('/market/contracts')) return Response.json({
          code: '00000', data: symbols.map(symbol => ({
            symbol, baseCoin: symbol.slice(0, -4), quoteCoin: 'USDT', supportMarginCoins: ['USDT'],
            symbolType: 'perpetual', symbolStatus: 'normal', offTime: '-1', limitOpenTime: '-1', deliveryTime: '0',
            isRwa: 'NO', pricePlace: '3', priceEndStep: '1', volumePlace: '0', sizeMultiplier: '1',
            minTradeNum: '1', maxOrderQty: '100000', maxMarketOrderQty: '100000', minTradeUSDT: '5',
          })),
        });
        const body = JSON.parse(String(init.body));
        posts.push(body.symbol);
        await blocked;
        return Response.json({
          code: '00000', data: {
            successList: body.orderDataList.map(({ clientOid }: { clientOid: string }) => ({ clientOid, orderId: 'ex-' + clientOid })),
          },
        });
      },
    });
    adapter.cancelOrder = async (symbol, clientOrderId, { beforeSend }) => {
      beforeSend();
      const original = store.getOrder(clientOrderId)!;
      return {
        venue: 'bitget', symbol, clientOrderId, orderId: original.exchangeOrderId!, positionSide: 'BOTH', side: original.side,
        quantity: original.qty, price: original.price, filledQuantity: '0', averagePrice: null, status: 'canceled', updateTime: clock + 1,
      };
    };
    const quoter = new WickQuoter({
      venue: 'bitget', adapter, feed, now, store, onFill: () => {},
      getVenueBook: symbol => ({
        venue: 'bitget', symbol, bid: '2.000', bidQty: '500', ask: '2.002', askQty: '500',
        mid: '2.001', eventTime: clock, updateId: 1, receivedAt: clock, monoAt: clock,
      }),
    });
    try {
      for (const symbol of ['BTCUSDT', ...symbols]) {
        feed.ingestPayload({ data: { u: 1, s: symbol, b: '2.000', B: '500', a: '2.002', A: '500', T: clock } });
      }
      const placing = quoter.reconcileAll({
        universe: symbols.map(symbol => makeUniverseEntry('bitget', symbol)), universeScannedAt: clock,
        config: DEFAULT_WICK_CONFIG, mode: 'live', canOpenNew: true, blockedSymbols: new Set(), signal,
      });
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(posts, ['WIFUSDT']);
      assert.deepEqual(store.listActiveOrders('live').map(o => o.symbol), ['WIFUSDT', 'WIFUSDT']);
      const cancel = scenario === 'halt' ? quoter.cancelAll('live', signal) : null;
      if (scenario === 'revoked') valid = false;
      if (scenario === 'stale') clock += 61_000;
      release();
      await Promise.all([placing, cancel]);
      assert.deepEqual(posts, scenario === 'normal' ? symbols : ['WIFUSDT'], scenario);
      const rows = store.db.prepare('SELECT symbol, status FROM wick_orders ORDER BY symbol').all();
      assert.equal(rows.length, scenario === 'normal' ? 4 : 2, scenario);
      assert.ok(rows.every(row => row.status === (scenario === 'halt' ? 'canceled' : 'new')), scenario);
    } finally {
      release();
      store.close();
      cleanDir(dir);
    }
  }
});

test('supportsInPlaceModify=false forces cancel-then-replace in Quoter & Unwinder without invoking modifyLimit', async () => {
  const dir = tempDir();
  let clock = 300_000;
  let mono = 30_000;
  const store = openWickStore(dir, () => clock);
  const feed = new BinanceBookFeed({ now: () => clock, monoNow: () => mono });
  const sim = createSimulatedVenues(() => clock);
  const entry = makeUniverseEntry('bitget', 'WIFUSDT');
  const adapter = makeQuoterStubAdapter('bitget');
  let modifyCalls = 0;
  let cancelCalls = 0;
  const liveOrders = new Map<string, { price: string; qty: string; side: 'buy' | 'sell'; orderId: string }>();

  const noModifyAdapter: CatchVenueAdapter = {
    ...adapter,
    supportsInPlaceModify: false,
    placeBatchLimit: undefined,
    modifyBatchLimit: undefined,
    modifyLimit: async () => {
      modifyCalls++;
      throw new Error('must not invoke modifyLimit when supportsInPlaceModify=false');
    },
    placeLimit: async (req, opts) => {
      opts.beforeSend();
      const orderId = `ex-${req.clientOrderId}`;
      liveOrders.set(req.clientOrderId, { price: req.price, qty: req.quantity, side: req.side, orderId });
      return {
        venue: 'bitget', clientOrderId: req.clientOrderId, orderId, symbol: req.symbol, side: req.side, positionSide: 'BOTH',
        price: req.price, quantity: req.quantity, averagePrice: null, filledQuantity: '0', feeUsd: null, status: 'new', updateTime: clock,
      };
    },
    cancelOrder: async (sym, cid, opts) => {
      opts.beforeSend();
      cancelCalls++;
      const prev = liveOrders.get(cid);
      liveOrders.delete(cid);
      return {
        venue: 'bitget', clientOrderId: cid, orderId: prev?.orderId ?? `ex-${cid}`, symbol: sym, side: prev?.side ?? 'buy', positionSide: 'BOTH',
        price: prev?.price ?? '1.98', quantity: prev?.qty ?? '100', averagePrice: null, filledQuantity: '0', feeUsd: null, status: 'canceled', updateTime: clock,
      };
    },
  };

  try {
    feed.ingestPayload({ stream: 'btcusdt@bookTicker', data: { u: 1, s: 'BTCUSDT', b: '50000', B: '1', a: '50001', A: '1', T: clock } });
    feed.ingestPayload({ stream: 'wifusdt@bookTicker', data: { u: 1, s: 'WIFUSDT', b: '2.000', B: '500', a: '2.002', A: '500', T: clock } });
    const cfg: WickConfig = { ...DEFAULT_WICK_CONFIG, minRestMs: 500, expandTriggerBps: 5, shrinkTriggerBps: 10 };

    const quoter = new WickQuoter({
      venue: 'bitget',
      adapter: noModifyAdapter,
      feed,
      getVenueBook: () => ({ venue: 'bitget', symbol: 'WIFUSDT', bid: '2.000', bidQty: '500', ask: '2.002', askQty: '500', mid: '2.001', eventTime: clock, updateId: 1, receivedAt: clock, monoAt: mono }),
      store,
      onFill: () => {},
      now: () => clock,
    });

    await quoter.reconcileAll({ universe: [entry], universeScannedAt: clock, config: cfg, mode: 'live', canOpenNew: true, blockedSymbols: new Set(), signal: new AbortController().signal });
    assert.equal(quoter.activeOrderCount(), 2);

    clock += 1_000;
    mono += 1_000;
    feed.ingestPayload({ stream: 'wifusdt@bookTicker', data: { u: 2, s: 'WIFUSDT', b: '2.150', B: '500', a: '2.152', A: '500', T: clock } });
    await quoter.reconcileAll({ universe: [entry], universeScannedAt: clock, config: cfg, mode: 'live', canOpenNew: true, blockedSymbols: new Set(), signal: new AbortController().signal });
    assert.equal(modifyCalls, 0);
    assert.ok(cancelCalls >= 1);

    const hedger = new WickHedger({
      binance: sim.binance,
      binanceBinding: BINANCE_BINDING,
      feed,
      store,
      getRules: () => entry.rules,
      onHaltRequired: reason => { throw new Error(reason); },
      onAlert: () => {},
      now: () => clock,
    });
    const unwinder = new WickUnwinder({
      adapters: { bitget: noModifyAdapter },
      binance: sim.binance,
      hedger,
      feed,
      getVenueBook: () => ({ venue: 'bitget', symbol: 'WIFUSDT', bid: '2.150', bidQty: '500', ask: '2.152', askQty: '500', mid: '2.151', eventTime: clock, updateId: 2, receivedAt: clock, monoAt: mono }),
      store,
      getUniverseEntry: () => entry,
      onHaltRequired: reason => { throw new Error(reason); },
      onAlert: () => {},
      now: () => clock,
    });

    store.upsertPosition({
      id: 'pos-live-unwind-1', venue: 'bitget', mode: 'live', symbol: 'WIFUSDT', direction: 'long_catch', status: 'hedged',
      catchQty: '100', catchAvgPrice: '2.000', catchClosedQty: '0', catchCloseAvgPrice: null,
      binanceQty: '100', binanceAvgPrice: '2.000', binanceClosedQty: '0', binanceCloseAvgPrice: null, residualQty: '0',
      catchMakerFeeRate: '0.0002', catchTakerFeeRate: '0.0006', binanceTakerFeeRate: '0.0004',
      entrySpreadBps: 0, exitSpreadBps: null, realizedPnlUsd: null, feesUsd: null, netPnlUsd: null,
      openedAt: clock, hedgedAt: clock, unwindingAt: null, closedAt: null, attentionReason: null, updatedAt: clock,
    });
    await unwinder.tick(cfg, new AbortController().signal);
    const cancelsBeforeReprice = cancelCalls;

    clock += 3_000;
    mono += 3_000;
    feed.ingestPayload({ stream: 'wifusdt@bookTicker', data: { u: 3, s: 'WIFUSDT', b: '2.220', B: '500', a: '2.222', A: '500', T: clock } });
    await unwinder.tick(cfg, new AbortController().signal);
    assert.equal(modifyCalls, 0);
    assert.equal(cancelCalls, cancelsBeforeReprice + 1);
  } finally {
    store.close();
    cleanDir(dir);
  }
});

test('positionOrdersView opens attention/hedged positions; dismissAttention atomically settles hedges & orders; late feeUsd updates closed PnL', async () => {
  const dir = tempDir();
  const clock = 400_000;
  const store = openWickStore(dir, () => clock);
  const feed = new BinanceBookFeed({ now: () => clock });
  const sim = createSimulatedVenues(() => clock);
  const entry = makeUniverseEntry('gate', 'WIFUSDT');
  let repriced = 0;

  try {
    const hedger = new WickHedger({
      binance: sim.binance,
      binanceBinding: { ...BINANCE_BINDING, accountId: SIM_ACCOUNTS.binance },
      feed,
      store,
      getRules: () => entry.rules,
      onPositionRepriced: () => { repriced++; },
      onHaltRequired: reason => { throw new Error(reason); },
      onAlert: () => {},
      now: () => clock,
    });
    const unwinder = new WickUnwinder({
      adapters: { gate: makeQuoterStubAdapter('gate') },
      binance: sim.binance,
      hedger,
      feed,
      store,
      getUniverseEntry: () => entry,
      onHaltRequired: reason => { throw new Error(reason); },
      onAlert: () => {},
      now: () => clock,
    });

    store.upsertPosition({
      id: 'pos-attn-1', venue: 'gate', mode: 'live', symbol: 'WIFUSDT', direction: 'long_catch', status: 'attention',
      catchQty: '50', catchAvgPrice: '2.000', catchClosedQty: '0', catchCloseAvgPrice: null,
      binanceQty: '0', binanceAvgPrice: null, binanceClosedQty: '0', binanceCloseAvgPrice: null, residualQty: '50',
      catchMakerFeeRate: '0.0002', catchTakerFeeRate: '0.0005', binanceTakerFeeRate: '0.0004',
      entrySpreadBps: null, exitSpreadBps: null, realizedPnlUsd: null, feesUsd: null, netPnlUsd: null,
      openedAt: clock - 10_000, hedgedAt: null, unwindingAt: null, closedAt: null, attentionReason: '测试待核对', updatedAt: clock - 5_000,
    });
    store.upsertOrder({
      clientOrderId: 't-cw-attn-u1', exchangeOrderId: 'ex-attn-u1', venue: 'gate', mode: 'live', symbol: 'WIFUSDT',
      role: 'unwind', tier: 0, side: 'sell', price: '2.020', qty: '50', filledQty: '10', accountedQty: '0',
      avgPrice: '2.020', feeUsd: '0.01', anchorPrice: '2.020', targetBps: 0, status: 'unknown', positionId: 'pos-attn-1',
      createdAt: clock - 6_000, updatedAt: clock - 5_000, closedAt: null,
    });
    store.insertHedge({
      clientOrderId: 'cwh-attn-1', positionId: 'pos-attn-1', venue: 'gate', mode: 'live', role: 'hedge', attempt: 1,
      symbol: 'WIFUSDT', side: 'sell', orderType: 'LIMIT_IOC', limitPrice: '1.99', qty: '50', filledQty: '0',
      avgPrice: null, feeUsd: null, status: 'unknown', remoteId: null, sentAt: clock - 9_000, ackAt: null,
      fillTriggerAt: clock - 9_000, error: '网络超时',
    });

    const attnView = positionOrdersView(store, 'pos-attn-1', { leg: 'catch', after: null, limit: 20, mode: 'live' });
    assert.equal(attnView.items.length, 1);

    const dismissed = unwinder.dismissAttention('pos-attn-1', '已核对无残余');
    assert.equal(dismissed.status, 'closed');
    assert.equal(store.listUnsettledHedges().length, 0);
    assert.equal(store.listUnaccountedOrders().length, 0);
    assert.equal(store.listActiveOrders('live').length, 0);

    // Runtime 409 unwind_busy guard while position unwind is inFlight
    let releaseSlowUnwind!: () => void;
    const slowBarrier = new Promise<void>(resolve => { releaseSlowUnwind = resolve; });
    let enteredSlow = false;
    let resolveEntered!: () => void;
    const waitEntered = new Promise<void>(resolve => { resolveEntered = resolve; });
    const slowUnwinder = new WickUnwinder({
      adapters: {
        gate: {
          ...makeQuoterStubAdapter('gate'),
          placeLimit: async (req, opts) => {
            opts.beforeSend();
            enteredSlow = true;
            resolveEntered();
            await slowBarrier;
            return {
              venue: 'gate', clientOrderId: req.clientOrderId, orderId: 'ex-slow-1', symbol: req.symbol, side: req.side,
              positionSide: 'BOTH', price: req.price, quantity: req.quantity, averagePrice: req.price,
              filledQuantity: req.quantity, feeUsd: '0.01', status: 'filled', updateTime: clock,
            };
          },
        },
      },
      binance: sim.binance,
      hedger,
      feed,
      store,
      getUniverseEntry: () => entry,
      onHaltRequired: () => undefined,
      onAlert: () => {},
      now: () => clock,
      sleep: async () => undefined,
    });
    store.upsertPosition({
      id: 'pos-inflight-1', venue: 'gate', mode: 'live', symbol: 'WIFUSDT', direction: 'long_catch', status: 'hedged',
      catchQty: '20', catchAvgPrice: '2.000', catchClosedQty: '0', catchCloseAvgPrice: null,
      binanceQty: '20', binanceAvgPrice: '2.000', binanceClosedQty: '0', binanceCloseAvgPrice: null, residualQty: '0',
      catchMakerFeeRate: '0.0002', catchTakerFeeRate: '0.0005', binanceTakerFeeRate: '0.0004',
      entrySpreadBps: 0, exitSpreadBps: null, realizedPnlUsd: null, feesUsd: null, netPnlUsd: null,
      openedAt: clock, hedgedAt: clock, unwindingAt: null, closedAt: null, attentionReason: null, updatedAt: clock,
    });
    feed.ingestPayload({ stream: 'wifusdt@bookTicker', data: { u: 2, s: 'WIFUSDT', b: '2.050', B: '100', a: '2.052', A: '100', T: clock } });
    const slowAc = new AbortController();
    const unwindPromise = slowUnwinder.forceUnwind('pos-inflight-1', { ...DEFAULT_WICK_CONFIG, unwindMode: 'bilateral_ioc' }, slowAc.signal);
    await waitEntered;
    assert.equal(enteredSlow, true);
    assert.throws(
      () => slowUnwinder.dismissAttention('pos-inflight-1', '并发归档'),
      err => err instanceof ContractError && err.status === 409 && err.code === 'unwind_busy',
    );
    slowAc.abort();
    releaseSlowUnwind();
    await unwindPromise.catch(() => undefined);

    // closeShadowPositionsOnStop closes open shadow positions & orders
    store.upsertPosition({
      id: 'pos-shadow-open-1', venue: 'gate', mode: 'shadow', symbol: 'WIFUSDT', direction: 'long_catch', status: 'hedged',
      catchQty: '10', catchAvgPrice: '2.000', catchClosedQty: '0', catchCloseAvgPrice: null,
      binanceQty: '10', binanceAvgPrice: '2.000', binanceClosedQty: '0', binanceCloseAvgPrice: null, residualQty: '0',
      catchMakerFeeRate: '0.0002', catchTakerFeeRate: '0.0005', binanceTakerFeeRate: '0.0004',
      entrySpreadBps: 0, exitSpreadBps: null, realizedPnlUsd: null, feesUsd: null, netPnlUsd: null,
      openedAt: clock, hedgedAt: clock, unwindingAt: null, closedAt: null, attentionReason: null, updatedAt: clock,
    });
    assert.equal(unwinder.closeShadowPositionsOnStop(), 1);
    assert.equal(store.getPosition('pos-shadow-open-1')!.status, 'closed');
    assert.equal(store.listActivePositions('shadow').length, 0);

    store.upsertPosition({
      id: 'pos-closed-fee-1', venue: 'gate', mode: 'live', symbol: 'WIFUSDT', direction: 'long_catch', status: 'closed',
      catchQty: '100', catchAvgPrice: '2.000', catchNotional: '200',
      catchClosedQty: '100', catchCloseAvgPrice: '2.050', catchCloseNotional: '205',
      binanceQty: '100', binanceAvgPrice: '2.040', binanceNotional: '204',
      binanceClosedQty: '100', binanceCloseAvgPrice: '2.050', binanceCloseNotional: '205',
      residualQty: '0', catchMakerFeeRate: '0.0002', catchTakerFeeRate: '0.0005', binanceTakerFeeRate: '0.0004',
      entrySpreadBps: 200, exitSpreadBps: 0, realizedPnlUsd: '4.00000000', feesUsd: '0.28560000', netPnlUsd: '3.71440000',
      openedAt: clock - 10_000, hedgedAt: clock - 9_900, unwindingAt: clock - 5_000, closedAt: clock - 1_000, attentionReason: null, updatedAt: clock - 1_000,
    });
    store.upsertOrder({
      clientOrderId: 't-cw-fee-catch-1', exchangeOrderId: 'ex-fee-1', venue: 'gate', mode: 'live', symbol: 'WIFUSDT',
      role: 'catch', tier: 1, side: 'buy', price: '2.000', qty: '100', filledQty: '100', accountedQty: '100',
      accountedNotional: '200', accountedAt: clock - 10_000, reportAt: clock - 10_000,
      avgPrice: '2.000', feeUsd: null, anchorPrice: '2.020', targetBps: 70, status: 'filled', positionId: 'pos-closed-fee-1',
      createdAt: clock - 10_000, updatedAt: clock - 10_000, closedAt: clock - 10_000,
    });
    store.upsertOrder({
      clientOrderId: 't-cw-fee-unwind-1', exchangeOrderId: 'ex-fee-u1', venue: 'gate', mode: 'live', symbol: 'WIFUSDT',
      role: 'unwind', tier: 0, side: 'sell', price: '2.050', qty: '100', filledQty: '100', accountedQty: '100',
      accountedNotional: '205', accountedAt: clock - 1_000, reportAt: clock - 1_000,
      avgPrice: '2.050', feeUsd: '0.04', orderType: 'GTX', anchorPrice: '2.050', targetBps: 0, status: 'filled', positionId: 'pos-closed-fee-1',
      createdAt: clock - 5_000, updatedAt: clock - 1_000, closedAt: clock - 1_000,
    });

    feed.ingestPayload({ stream: 'wifusdt@bookTicker', data: { u: 1, s: 'WIFUSDT', b: '2.049', B: '100', a: '2.051', A: '100', T: clock } });
    await hedger.handleCatchFill({
      venue: 'gate', clientOrderId: 't-cw-fee-catch-1', exchangeOrderId: 'ex-fee-1', symbol: 'WIFUSDT',
      side: 'buy', filledQty: '100', quantity: '100', avgPrice: '2.000', feeUsd: '0.12', status: 'filled',
      tradeTime: clock - 10_000, reportAt: clock - 9_500, receivedAt: clock, mode: 'live',
    }, DEFAULT_WICK_CONFIG, new AbortController().signal);
    const updatedClosed = store.getPosition('pos-closed-fee-1')!;
    assert.equal(repriced, 1);
    assert.ok(Number(updatedClosed.feesUsd) > 0.2856);
    assert.ok(Number(updatedClosed.netPnlUsd) < 3.7144);
  } finally {
    store.close();
    cleanDir(dir);
  }
});
