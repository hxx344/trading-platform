import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { ContractError, type AccountBinding } from '../src/contracts.ts';
import { createBinanceConnector } from '../src/live/binance.ts';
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
    emitOrder: (report: VenueOrderReport) => { for (const listener of listeners) listener(report); },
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

function liveRig(isCredentialsValid?: () => boolean) {
  const dir = tempDir();
  const signal = new AbortController().signal;
  const state = {
    at: 1_700_000_000_000, dual: true, reads: 0, reject: false, long: 0, short: 0,
    refuseTimestampOnce: false, onClockSync: () => {},
    sends: [] as string[], queries: [] as string[], alerts: [] as string[],
  };
  const now = () => state.at;
  const gate = makeFakeVenueRig('gate', now), bitget = makeFakeVenueRig('bitget', now);
  for (const { adapter } of [gate, bitget]) {
    delete adapter.placeBatchLimit;
    delete adapter.cancelAllOpenOrders;
    const original = adapter.placeLimit;
    adapter.placeLimit = async (req, opts) => {
      opts.beforeSend();
      if (!req.reduceOnly) return original(req, opts);
      return {
        venue: adapter.venue, symbol: req.symbol, side: req.side, positionSide: 'BOTH',
        orderId: 'close-' + req.clientOrderId, clientOrderId: req.clientOrderId,
        price: req.price, quantity: req.quantity, filledQuantity: req.quantity, averagePrice: '2',
        feeUsd: '0.01', status: 'filled', updateTime: now(),
      };
    };
  }
  const binding = { ...OIL_BINDING, accountId: '123456' };
  const receipts = new Map<string, unknown>();
  // Exercise the production Binance connector, including BOTH + reduceOnly vs. independent LONG/SHORT.
  const binance = createBinanceConnector({
    credentials: () => ({ apiKey: 'offline-key', apiSecret: 'offline-secret' }), now, nativeSpreads: true,
    fetchImpl: async (url, init) => {
      const { pathname, searchParams: p } = new URL(url);
      if (pathname === '/fapi/v1/time') {
        state.onClockSync();
        return Response.json({ serverTime: now() });
      }
      if (pathname === '/api/v3/account') return Response.json({ uid: binding.accountId });
      if (pathname === '/fapi/v3/account') return Response.json({ totalMarginBalance: '5000', availableBalance: '5000' });
      if (pathname.endsWith('/accountConfig')) {
        state.reads++;
        return Response.json({ canTrade: true, dualSidePosition: state.dual });
      }
      if (pathname.endsWith('/positionRisk') && p.get('symbol') === 'WIFUSDT') {
        const row = (positionSide: string, qty: number) => ({ symbol: 'WIFUSDT', marginAsset: 'USDT', positionSide, positionAmt: String(qty) });
        return Response.json(state.dual ? [row('LONG', state.long), row('SHORT', -state.short)] : [row('BOTH', state.long - state.short)]);
      }
      if (/\/(positionRisk|openOrders|openAlgoOrders)$/.test(pathname)) return Response.json([]);
      if (pathname !== '/fapi/v1/order') throw new Error('unexpected offline route ' + pathname);
      if (init.method === 'GET') {
        const id = p.get('origClientOrderId')!;
        state.queries.push(id);
        return Response.json(receipts.get(id));
      }
      const id = p.get('newClientOrderId')!, side = p.get('side'), positionSide = p.get('positionSide');
      state.sends.push(id);
      if (state.refuseTimestampOnce) {
        state.refuseTimestampOnce = false;
        return Response.json({ code: -1021, msg: 'Timestamp outside recvWindow' }, { status: 400 });
      }
      const qty = Number(p.get('quantity')), signed = side === 'BUY' ? qty : -qty;
      if (state.reject || (positionSide === 'BOTH') === state.dual) return Response.json({ code: -4061 }, { status: 400 });
      if (positionSide === 'BOTH') {
        const old = state.long - state.short, next = old + signed;
        if (p.get('reduceOnly') === 'true' && (next * old < 0 || Math.abs(next) > Math.abs(old))) {
          return Response.json({ code: -2022 }, { status: 400 });
        }
        state.long = Math.max(0, next);
        state.short = Math.max(0, -next);
      } else if (positionSide === 'LONG') state.long += signed;
      else state.short -= signed;
      const report = {
        symbol: p.get('symbol'), orderId: String(state.sends.length), clientOrderId: id, side, positionSide,
        reduceOnly: p.get('reduceOnly') === 'true', origQty: String(qty), executedQty: String(qty), avgPrice: '2',
        type: p.get('type'), price: p.get('price'), timeInForce: p.get('timeInForce'), status: 'FILLED', updateTime: now(),
      };
      receipts.set(id, report);
      return Response.json(report);
    },
  });
  binance.quote = async symbol => ({
    symbol, venue: 'binance', bid: '1.999', ask: '2.001', sourceTime: now(), receivedAt: now(),
    connectionGeneration: 1, sequence: 1, complete: true,
  });
  const scanner = new UniverseScanner({ venues: {}, l205Check: async () => ({ blockedFor: () => null, blockedSymbols: [] }) });
  scanner.scan = async () => makeDualUniverse(now());
  function open() {
    const feed = new BinanceBookFeed({ now, monoNow: now, wsFactory: () => { throw new Error('offline'); } });
    feed.start = () => undefined;
    return new WickEngine({
      dataDir: dir, gateAccountId: gate.adapter.accountId, bitgetAccountId: bitget.adapter.accountId,
      binanceSource: 'oil', binanceBinding: binding, adapters: { gate: gate.adapter, bitget: bitget.adapter },
      binance, feed, scanner, allowAutoResume: true, preflightRetryDelaysMs: [], now,
      isCredentialsValid,
      onAlert: (_category, message) => state.alerts.push(message),
    });
  }
  const engine = open();
  let seq = 0;
  const start = () => engine.start({ requestId: 'start-' + ++seq, mode: 'live', confirmLive: true }, 'sess');
  const enable = (g: boolean, b: boolean) => engine.saveConfig({
    requestId: 'config-' + ++seq, expectedRevision: engine.stateView().configRevision,
    config: { venues: { gate: { enabled: g }, bitget: { enabled: b } } },
  }, 'sess');
  const books = () => {
    engine.feed.ingestPayload({ data: { u: ++seq, s: 'BTCUSDT', b: '50000', B: '1', a: '50001', A: '1', T: now() } });
    engine.feed.ingestPayload({ data: { u: ++seq, s: 'WIFUSDT', b: '2.000', B: '500', a: '2.002', A: '500', T: now() } });
    gate.emitBook('WIFUSDT', '2.000', '2.001');
    bitget.emitBook('WIFUSDT', '2.000', '2.001');
  };
  const fill = (venue: 'gate' | 'bitget', side: 'buy' | 'sell', qty: number, cid: string, total = qty) =>
    engine.hedger.handleCatchFill({
      venue, symbol: 'WIFUSDT', clientOrderId: cid, exchangeOrderId: 'ex-' + cid, mode: 'live', side,
      quantity: String(total), filledQty: String(qty), avgPrice: '2', tradeTime: now(), receivedAt: now(),
      status: qty === total ? 'filled' : 'partially-filled',
    }, engine.stateView().config, signal);
  return { dir, signal, engine, open, gate, bitget, state, start, enable, books, fill, binance, scanner };
}

test('#181 实盘双所拒绝单向，双向同向与异向、等量与不等量按任意顺序只平本仓', async () => {
  const { dir, signal, engine, state, start, books, fill } = liveRig();
  try {
    await engine.initialize(signal);
    state.dual = false;
    await assert.rejects(start, /Binance.*双向持仓/);
    await engine.stepOnce(signal);
    assert.equal(engine.stateView().status, 'stopped');
    assert.equal(engine.store.listActiveOrders().length, 0);
    assert.deepEqual(state.sends, []);
    state.dual = true;
    await engine.saveConfig({ requestId: 'limits', expectedRevision: 1, config: { maxConsecutiveLosses: 20 } }, 'sess');
    await start();
    books();
    for (const side of ['buy', 'sell'] as const) for (const qty of [40, 70]) for (const gateFirst of [true, false]) {
      const count: number = state.sends.length;
      const k = String(count);
      await Promise.all([
        fill('gate', 'buy', 20, 't-cwc' + k, 40),
        fill('bitget', side, qty, 'cwc' + k),
        fill('gate', 'buy', 40, 't-cwc' + k),
      ]);
      const open = engine.store.listActivePositions('live');
      assert.equal(open.length, 2);
      assert.deepEqual(open.map(p => [p.status, p.catchQty, p.binanceQty, p.residualQty]).sort(),
        [['hedged', '40', '40', '0'], ['hedged', String(qty), String(qty), '0']]);
      const bitgetLong = side === 'sell' ? qty : 0, bitgetShort = side === 'buy' ? qty : 0;
      assert.deepEqual([state.long, state.short], [bitgetLong, 40 + bitgetShort]);
      for (const venue of gateFirst ? ['gate', 'bitget'] : ['bitget', 'gate']) {
        const pos = open.find(p => p.venue === venue)!;
        const closed = await engine.forceUnwindPosition({ positionId: pos.id, requestId: 'close-' + pos.id }, 'sess');
        assert.equal(closed.status, 'closed', closed.attentionReason ?? '');
        assert.equal(closed.catchClosedQty, pos.catchQty);
        assert.equal(closed.binanceClosedQty, pos.binanceQty);
        if (engine.store.listActivePositions('live').length) {
          assert.deepEqual([state.long, state.short], gateFirst ? [bitgetLong, bitgetShort] : [0, 40]);
        }
      }
      assert.deepEqual([state.long, state.short], [0, 0]);
      assert.equal(state.sends.length - count, 5);
      assert.equal(engine.stateView().status, 'running');
    }
  } finally {
    await engine.drain();
    cleanDir(dir);
  }
});

test('#181 单向允许单所开平，禁止在有旧仓时切到另一所，配置失败不落盘', async () => {
  const { dir, signal, engine, state, start, enable, books, fill } = liveRig();
  try {
    await engine.initialize(signal);
    state.dual = false;
    const single = await enable(true, false);
    await assert.rejects(() => enable(true, true), /Binance.*双向/);
    await start();
    await assert.rejects(() => enable(true, true), /Binance.*双向/);
    books();
    const pos = await fill('gate', 'buy', 40, 't-cwc1');
    assert.equal(pos?.status, 'hedged');
    assert.equal(state.short, 40);
    await assert.rejects(() => enable(false, true), /Binance.*双向/);
    assert.equal(engine.store.getConfig().revision, single.configRevision);
    await enable(false, false);
    await assert.rejects(() => enable(false, true), /Binance.*双向/);
    await engine.forceUnwindPosition({ positionId: pos!.id, requestId: 'close-gate' }, 'sess');
    assert.equal(state.short, 0);
    assert.equal((await enable(false, true)).venues.bitget.enabled, true);
  } finally {
    await engine.drain();
    cleanDir(dir);
  }
});

test('#181 关闭场馆仍有仓位时重启须核实 Binance 模式，单向不恢复挂单', async () => {
  const { dir, signal, engine, state, start, enable, books, fill, open } = liveRig();
  let reboot: WickEngine | undefined;
  try {
    await engine.initialize(signal);
    await start();
    books();
    await fill('gate', 'buy', 40, 't-cwc2');
    await enable(false, true);
    await engine.drain();
    state.dual = false;
    reboot = open();
    await reboot.initialize(signal);
    const view = reboot.stateView();
    assert.equal(view.status, 'paused');
    assert.match(view.recoveryNotice?.message ?? '', /Binance.*双向/);
    assert.equal(view.venues.gate.openPositions, 1);
    assert.equal(reboot.store.listActiveOrders('live').length, 0);
    await assert.rejects(() => reboot!.start({ requestId: 'retry', mode: 'live', confirmLive: true }, 'sess'), /Binance.*双向/);
    assert.equal(state.sends.length, 1);
  } finally {
    await engine.drain();
    await reboot?.drain();
    cleanDir(dir);
  }
});

test('#181 旧账本双所反向仓重启时核对多空两侧，已净额抵消或无法核实均不解除接针腿', async () => {
  for (const scenario of ['netted', 'mismatch', 'unavailable', 'matched']) {
    const { dir, signal, engine, state, start, books, fill, open, binance } = liveRig();
    let reboot: WickEngine | undefined;
    try {
      await engine.initialize(signal);
      await start();
      books();
      const first = await fill('gate', 'buy', 40, 't-cwc1');
      await fill('bitget', 'sell', 70, 'cwc1');
      await engine.drain();
      if (scenario === 'netted') Object.assign(state, { dual: false, long: 30, short: 0 });
      if (scenario === 'mismatch') Object.assign(state, { long: 50, short: 20 }); // same net, wrong sides
      if (scenario === 'unavailable') binance.account = async () => { throw new Error('timeout'); };
      reboot = open();
      await reboot.initialize(signal);
      if (scenario === 'matched') {
        assert.equal(reboot.stateView().status, 'running');
        assert.equal(reboot.store.listAttentionPositions().length, 0);
      } else {
        assert.equal(reboot.stateView().status, 'halted');
        assert.match(reboot.stateView().haltReason ?? '', /双向持仓.*多 70、空 40/);
        await reboot.stepOnce(signal);
        await assert.rejects(() => reboot!.forceUnwindPosition({ positionId: first!.id, requestId: 'close' }, 'sess'), /待人工核对/);
        assert.deepEqual(reboot.store.listAttentionPositions().map(p => [p.catchQty, p.catchClosedQty, p.binanceQty]).sort(),
          [['40', '0', '40'], ['70', '0', '70']]);
      }
      assert.equal(state.sends.length, 2);
    } finally {
      await engine.drain();
      await reboot?.drain();
      cleanDir(dir);
    }
  }
});

test('#181 冷启动先接收遗留平仓成交，核清反向 Binance 两侧后才补平差额', async () => {
  for (const [source, scenario] of [['query', 'netted'], ['ws', 'mismatch'], ['stored', 'unavailable'], ['query', 'matched'], ['ws', 'matched']]) {
    const { dir, signal, engine, state, start, books, fill, open, binance, bitget } = liveRig();
    let reboot: WickEngine | undefined;
    try {
      await engine.initialize(signal);
      await start();
      books();
      await fill('gate', 'buy', 40, 't-cwca');
      const old = await fill('bitget', 'sell', 70, 'cwca');
      const report: VenueOrderReport = {
        venue: 'bitget', clientOrderId: 'cwu1', orderId: 'close-1', symbol: 'WIFUSDT', side: 'buy',
        positionSide: 'BOTH', quantity: '70', price: '2', filledQuantity: '20', averagePrice: '2',
        status: 'canceled', updateTime: state.at + 20, feeUsd: '0.02',
      };
      const stored = source === 'stored';
      engine.store.upsertOrder({
        clientOrderId: report.clientOrderId, exchangeOrderId: report.orderId, venue: 'bitget', mode: 'live',
        symbol: report.symbol, role: 'unwind', tier: 0, side: 'buy', price: '2', qty: '70', accountedQty: '0',
        filledQty: stored ? '20' : '0', avgPrice: stored ? '2' : null, anchorPrice: '2', targetBps: 0,
        status: stored ? 'canceled' : 'new', positionId: old!.id,
        createdAt: state.at, updatedAt: state.at, closedAt: stored ? state.at : null,
      });
      await engine.drain();
      state.at += 50;
      if (scenario === 'netted') Object.assign(state, { dual: false, long: 30, short: 0 });
      if (scenario === 'mismatch') Object.assign(state, { long: 50, short: 20 });
      if (scenario === 'unavailable') binance.account = async () => { throw new Error('timeout'); };
      binance.instrument = async symbol => ({
        venue: 'binance', symbol, kind: 'linear-perpetual', settleAsset: 'USDT', contractSize: '1', tickSize: '0.001',
        quantityStep: '1', minQuantity: '1', maxQuantity: '100000', maxMarketQuantity: '100000', minNotional: '5', catalogVersion: 'offline',
      });
      bitget.adapter.queryOrder = async () => report;
      if (source === 'ws') {
        const subscribe = bitget.adapter.subscribePrefixedOrders;
        bitget.adapter.subscribePrefixedOrders = (prefix, cb) => {
          const unsubscribe = subscribe(prefix, cb);
          cb(report);
          return unsubscribe;
        };
      }
      reboot = open();
      await reboot.initialize(signal);
      await new Promise(resolve => setImmediate(resolve));
      const matched = scenario === 'matched';
      const msg = source + ' ' + scenario;
      assert.equal(state.sends.length, matched ? 3 : 2, msg);
      assert.equal(reboot.store.getOrder(report.clientOrderId)?.accountedQty, '20', msg);
      assert.equal(reboot.store.getPosition(old!.id)?.catchClosedQty, '20', msg);
      assert.equal(reboot.store.getPosition(old!.id)?.binanceClosedQty, matched ? '20' : '0', msg);
      assert.equal(reboot.store.listAttentionPositions().length, matched ? 0 : 2, msg);
      assert.equal(reboot.stateView().status, matched ? 'paused' : 'halted', msg);
      if (matched) assert.deepEqual([state.long, state.short], [50, 40]);
    } finally {
      await engine.drain();
      await reboot?.drain();
      cleanDir(dir);
    }
  }
});

function delayModeRead(binance: ReturnType<typeof liveRig>['binance']) {
  let release!: () => void, entered!: () => void;
  const pending = new Promise<void>(r => { release = r; });
  const reading = new Promise<void>(r => { entered = r; });
  const read = binance.account;
  binance.account = async (...args) => {
    if (args[1].includes('BTCUSDT')) {
      entered();
      await pending;
    }
    return read(...args);
  };
  return { reading, release };
}

test('#181 冷却预检期间急停或 WS 异常优先，迟到的成功和失败均不能恢复或覆盖停机', async () => {
  for (const interrupt of ['emergency', 'ws', 'ws-fail']) {
    const { dir, signal, engine, state, start, open, binance, bitget } = liveRig();
    let reboot: WickEngine | undefined;
    try {
      await engine.initialize(signal);
      await start();
      engine.store.saveRuntimeState({ ...engine.store.getRuntimeState()!, desiredStatus: 'paused', lossCooldownUntil: state.at + 50 });
      await engine.drain();
      reboot = open();
      await reboot.initialize(signal);
      state.at += 100;
      const expectedSessionId = reboot.stateView().sessionId;
      const barrier = delayModeRead(binance);
      const resuming = reboot.stepOnce(signal);
      await barrier.reading;
      let cancelCount = 0;
      const cancel = reboot.unwinder.cancelAllMakerUnwinds.bind(reboot.unwinder);
      reboot.unwinder.cancelAllMakerUnwinds = async (...args) => { cancelCount++; await cancel(...args); };
      let emergency: Promise<unknown> | undefined;
      if (interrupt === 'emergency') {
        emergency = reboot.emergencyCancel({ requestId: 'panic', expectedSessionId }, 'sess');
      } else {
        bitget.emitOrder({
          venue: 'bitget', clientOrderId: 'cwu-missing', orderId: 'missing', symbol: 'WIFUSDT', side: 'buy', positionSide: 'BOTH',
          quantity: '20', price: '2', filledQuantity: '20', averagePrice: '2', status: 'filled', updateTime: state.at, feeUsd: null,
        });
        assert.equal(reboot.stateView().status, 'halted');
        if (interrupt === 'ws-fail') state.dual = false;
      }
      const canceledBeforeRelease = cancelCount > 0;
      barrier.release();
      await Promise.all([resuming, emergency]);
      assert.ok(canceledBeforeRelease, '急停不应等待预检返回');
      const expected = interrupt === 'emergency' ? 'paused' : 'halted';
      assert.equal(reboot.stateView().sessionId, expectedSessionId);
      assert.equal(reboot.stateView().status, expected);
      assert.equal(reboot.store.getRuntimeState()?.desiredStatus, expected);
      if (interrupt !== 'emergency') assert.match(reboot.store.getRuntimeState()?.haltReason ?? '', /找不到关联仓位/);
    } finally {
      await engine.drain();
      await reboot?.drain();
      cleanDir(dir);
    }
  }
});

test('#181 冷却预检阻塞时，急停前已排队和撤单中收到的启动均不能覆盖急停', async () => {
  for (const duringCancel of [false, true]) {
    const { dir, signal, engine, state, start, open, binance } = liveRig();
    let reboot: WickEngine | undefined;
    let finishCancel!: () => void;
    const cancelWait = new Promise<void>(resolve => { finishCancel = resolve; });
    try {
      await engine.initialize(signal);
      await start();
      engine.store.saveRuntimeState({ ...engine.store.getRuntimeState()!, desiredStatus: 'paused', lossCooldownUntil: state.at + 50 });
      await engine.drain();
      reboot = open();
      await reboot.initialize(signal);
      state.at += 100;
      const expectedSessionId = reboot.stateView().sessionId;
      const barrier = delayModeRead(binance);
      const resuming = reboot.stepOnce(signal);
      await barrier.reading;
      const reads = state.reads;
      const restart = (requestId: string) => reboot!.start({ requestId, expectedSessionId, mode: 'live', confirmLive: true }, 'sess');
      if (duringCancel) reboot.unwinder.cancelAllMakerUnwinds = () => cancelWait;
      const queued = duringCancel ? null : restart('before-panic');
      const panic = reboot.emergencyCancel({ requestId: 'panic', expectedSessionId }, 'sess');
      if (!duringCancel) await panic;
      const result = Promise.allSettled([queued ?? restart('during-panic')]);
      barrier.release();
      const [attempt] = await result;
      await resuming;
      finishCancel();
      await panic;
      assert.equal(attempt.status, 'rejected');
      assert.equal(attempt.reason.code, 'interrupted');
      assert.ok(state.reads <= reads + 1, '已中断的启动不应发起新预检');
      assert.equal(reboot.stateView().status, 'paused');
      assert.equal(reboot.stateView().sessionId, expectedSessionId);
      assert.equal(reboot.store.getRuntimeState()?.desiredStatus, 'paused');
      assert.match(reboot.store.getRuntimeState()?.pauseReason ?? '', /急停/);
      assert.equal((await restart('manual-after-panic')).status, 'running');
    } finally {
      finishCancel();
      await engine.drain();
      await reboot?.drain();
      cleanDir(dir);
    }
  }
});

function testBarrier() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

async function startWithQuotes({ engine, signal, start, books, gate }: ReturnType<typeof liveRig>) {
  await start();
  books();
  await engine.stepOnce(signal);
  await new Promise(resolve => setImmediate(resolve));
  await engine.stepOnce(signal);
  assert.equal(gate.openOrders.size, 2, '正常运行时可在 Gate 挂单双边报价');
}

test('#181 运行中急停先暂停报价，撤单阻塞、拒绝或返回失败笔数均不重挂、不误报全撤', async () => {
  for (const failure of ['reject', 'partial']) {
    const rig = liveRig();
    const { dir, engine, signal, gate, bitget, state } = rig;
    const blocked = testBarrier(), canceled = testBarrier();
    try {
      await engine.initialize(signal);
      await startWithQuotes(rig);
      const initial = engine.stateView();
      const expectedSessionId = initial.sessionId;
      const stale = { requestId: 'stale', expectedSessionId: 'stale' };
      await assert.rejects(() => engine.emergencyCancel(stale, 'sess'), { code: 'session_conflict' });
      assert.equal(engine.stateView().status, 'running');
      assert.equal(gate.openOrders.size, 2);
      const first = engine['venueRuntimes'].get('gate')!.quoter;
      const second = engine['venueRuntimes'].get('bitget')!.quoter;
      const cancelGate = first.cancelAll.bind(first), cancelBitget = second.cancelAll.bind(second);
      let calls = 0;
      first.cancelAll = async (...args) => {
        calls++;
        const result = await cancelGate(...args);
        canceled.release();
        await blocked.wait;
        return result;
      };
      second.cancelAll = async (...args) => {
        await cancelBitget(...args);
        if (failure === 'reject') throw new Error('cancel unavailable');
        return { attempted: 2, failed: 1 };
      };
      state.at++;
      const panic = { requestId: 'panic', expectedSessionId };
      const result = engine.emergencyCancel(panic, 'sess');
      assert.equal(engine.emergencyCancel(panic, 'sess'), result);
      const settled = Promise.allSettled([result]);
      await canceled.wait;
      await new Promise(resolve => setImmediate(resolve));
      const during = engine.stateView(), saved = engine.store.getRuntimeState();
      assert.equal(gate.openOrders.size + bitget.openOrders.size, 0);
      await engine.stepOnce(signal);
      const whileWaiting = gate.openOrders.size + bitget.openOrders.size;
      blocked.release();
      const [attempt] = await settled;
      assert.equal(during.status, 'paused');
      assert.ok(during.readGeneration > initial.readGeneration);
      assert.equal(during.sessionId, expectedSessionId);
      assert.equal(saved?.desiredStatus, 'paused');
      assert.match(saved?.pauseReason ?? '', /待核对/);
      assert.equal(saved?.lossCooldownUntil, null);
      assert.equal(whileWaiting, 0);
      assert.equal(attempt.status, 'rejected');
      assert.equal(attempt.reason.code, 'cancel_pending');
      await engine.stepOnce(signal);
      assert.equal(engine.stateView().status, 'paused');
      assert.match(engine.store.getRuntimeState()?.pauseReason ?? '', /待核对/);
      assert.equal(gate.openOrders.size + bitget.openOrders.size, 0);
      assert.equal(calls, 1);
      assert.ok(state.alerts.some(message => message.includes('撤单结果待核对')));
      assert.deepEqual(engine.store.listActiveOrders('live'), []);
      first.cancelAll = cancelGate;
      second.cancelAll = cancelBitget;
      const verified = await engine.emergencyCancel({ ...panic, requestId: 'retry' }, 'sess');
      assert.equal(verified.status, 'paused');
      assert.doesNotMatch(verified.pauseReason ?? '', /待核对/);
      assert.equal((await engine.start({ requestId: 'resume', expectedSessionId, mode: 'live', confirmLive: true }, 'sess')).status, 'running');
    } finally {
      blocked.release();
      await engine.drain();
      cleanDir(dir);
    }
  }
});

test('#181 急停一路撤单失败、另一路等待时开始停服，不得将失败写成成功回执', async () => {
  const { dir, engine, signal, start } = liveRig();
  const failed = testBarrier(), blocked = testBarrier();
  try {
    await engine.initialize(signal);
    await start();
    const gate = engine['venueRuntimes'].get('gate')!.quoter;
    gate.cancelAll = async () => {
      failed.release();
      throw new Error('cancel unavailable');
    };
    engine.unwinder.cancelAllMakerUnwinds = () => blocked.wait;
    const input = { requestId: 'panic-stop', expectedSessionId: engine.stateView().sessionId };
    const panic = engine.emergencyCancel(input, 'sess');
    await failed.wait;
    engine.beginStop();
    blocked.release();
    const [result] = await Promise.allSettled([panic]);
    const receipt = engine.getCommandReceipt(input.requestId, 'sess');
    assert.equal(result.status, 'rejected');
    assert.equal(result.reason.status, 409);
    assert.equal(result.reason.code, 'cancel_pending');
    assert.equal(receipt?.state, 'rejected');
    assert.equal(JSON.parse(receipt!.responseJson).code, 'cancel_pending');
    assert.match(engine.store.getRuntimeState()?.pauseReason ?? '', /待核对/);
  } finally {
    blocked.release();
    await engine.drain();
    cleanDir(dir);
  }
});

test('#181 急停撤单回包成功但 Gate 账本仍有活单时保持暂停待核对', async () => {
  const rig = liveRig();
  const { dir, engine, signal, state, gate } = rig;
  const quoter = engine['venueRuntimes'].get('gate')!.quoter;
  const cancel = quoter.cancelAll;
  try {
    await engine.initialize(signal);
    await startWithQuotes(rig);
    const ids = [...gate.openOrders.keys()].sort();
    quoter.cancelAll = async () => ({ attempted: ids.length, failed: 0 });
    state.at++;
    const input = { requestId: 'panic-active', expectedSessionId: engine.stateView().sessionId };
    await assert.rejects(() => engine.emergencyCancel(input, 'sess'), { status: 409, code: 'cancel_pending' });
    assert.deepEqual(engine.store.listActiveOrders('live', 'gate').map(o => o.clientOrderId).sort(), ids);
    assert.equal(engine.stateView().status, 'paused');
    assert.equal(engine.store.getRuntimeState()?.desiredStatus, 'paused');
    assert.match(engine.store.getRuntimeState()?.pauseReason ?? '', /待核对/);
  } finally {
    quoter.cancelAll = cancel;
    await engine.drain();
    cleanDir(dir);
  }
});

test('#181 急停不改变已停止的会话，也不覆盖撤单期间触发的异常停机', async () => {
  const { dir, engine, signal, start } = liveRig();
  const blocked = testBarrier();
  try {
    await engine.initialize(signal);
    const panic = (requestId: string) => engine.emergencyCancel({ requestId, expectedSessionId: engine.stateView().sessionId }, 'sess');
    assert.equal((await panic('stopped')).status, 'stopped');
    assert.equal(engine.store.getRuntimeState()?.desiredStatus, 'stopped');
    await start();
    engine.unwinder.cancelAllMakerUnwinds = () => blocked.wait;
    const pending = panic('running');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(engine.stateView().status, 'paused');
    engine['enterHalted']('对冲失败');
    blocked.release();
    assert.equal((await pending).status, 'halted');
    assert.equal((await panic('halted')).status, 'halted');
    assert.equal(engine.store.getRuntimeState()?.haltReason, '对冲失败');
    assert.equal(engine.store.getRuntimeState()?.desiredStatus, 'halted');
  } finally {
    blocked.release();
    await engine.drain();
    cleanDir(dir);
  }
});

test('#169 已启用场馆低余额立即生效，后续场馆阻塞、模式拒绝或本场馆不可交易均不回滚', async () => {
  for (const scenario of ['bitget', 'binance', 'canTrade', 'success']) {
    const rig = liveRig();
    const { dir, engine, signal, gate, bitget, state, enable, binance } = rig;
    const blocked = testBarrier(), entered = testBarrier();
    try {
      await engine.initialize(signal);
      await enable(true, false);
      gate.setBalance('4000', '5000');
      await startWithQuotes(rig);
      gate.setBalance('1400', '5000');
      bitget.setBalance('1100', '5000');
      if (scenario === 'bitget') {
        bitget.adapter.getPositionMode = async () => {
          entered.release();
          await blocked.wait;
          throw new Error('mode unavailable');
        };
      } else if (scenario === 'canTrade') {
        const balance = gate.adapter.accountBalance;
        gate.adapter.accountBalance = async opts => ({ ...await balance(opts), canTrade: false });
      } else state.dual = scenario === 'success';
      const barrier = scenario === 'binance' || scenario === 'success'
        ? delayModeRead(binance) : { reading: entered.wait, release: blocked.release };
      const result = Promise.allSettled([enable(true, true)]);
      if (scenario !== 'canTrade') await barrier.reading;
      else await result;
      await new Promise(resolve => setImmediate(resolve));
      const snapshot = engine.stateView();
      const pendingBalance = engine['venueRuntimes'].get('bitget')?.availableUsd;
      const open = gate.openOrders.size;
      await engine.stepOnce(signal);
      barrier.release();
      const [attempt] = await result;
      assert.equal(snapshot.venues.gate.marginGuarded, true, scenario);
      assert.equal(pendingBalance, null);
      assert.equal(snapshot.venues.gate.budgetSummary.enterBudgetUsd, 0);
      assert.equal(open, 0);
      assert.equal(gate.openOrders.size, 0);
      const saved = scenario === 'success';
      assert.equal(attempt.status, saved ? 'fulfilled' : 'rejected');
      assert.equal(engine.stateView().venues.gate.marginGuarded, true);
      assert.equal(engine['venueRuntimes'].get('gate')?.availableUsd, '1400');
      assert.equal(engine['venueRuntimes'].get('bitget')?.availableUsd, saved ? '1100' : null);
      assert.equal(engine.stateView().venues.bitget.marginGuarded, saved);
      assert.equal(engine.store.getConfig().config.venues.bitget.enabled, saved);
    } finally {
      blocked.release();
      await engine.drain();
      cleanDir(dir);
    }
  }
});

test('#169 后台余额保护不等待仓位或挂单明细，迟到的明细不能改写更新的保证金', async () => {
  for (const slow of ['positions', 'allOpenOrdersDetailed'] as const) {
    const { dir, engine, signal, gate, start, enable } = liveRig();
    const blocked = testBarrier();
    try {
      await engine.initialize(signal);
      await enable(true, false);
      await start();
      const rt = engine['venueRuntimes'].get('gate')!;
      gate.adapter[slow] = async () => { await blocked.wait; return []; };
      gate.setBalance('1400', '5000');
      const refreshing = engine['refreshBalances'](signal);
      await new Promise(resolve => setImmediate(resolve));
      const snapshot = engine.stateView();
      const balance = gate.adapter.accountBalance;
      gate.adapter.accountBalance = async opts => ({
        ...await balance(opts), totalPositionInitialMargin: '213', totalOpenOrderInitialMargin: '102',
      });
      gate.setBalance('4000', '5000');
      await enable(true, true);
      blocked.release();
      await refreshing;
      assert.equal(snapshot.venues.gate.marginGuarded, true, slow);
      assert.equal(snapshot.venues.gate.budgetSummary.enterBudgetUsd, 0);
      assert.equal(rt.availableUsd, '4000');
      assert.equal(rt.marginGuarded, false);
      assert.equal(rt.venuePositionIMUsd, 213);
      assert.equal(rt.venueOpenOrderIMUsd, 102);
      gate.adapter.positions = async () => { throw new Error('positions unavailable'); };
      gate.setBalance('1400', '5000');
      await engine['refreshBalances'](signal);
      assert.equal(rt.marginGuarded, true);
      assert.equal(rt.venuePositionIMUsd, 213);
    } finally {
      blocked.release();
      await engine.drain();
      cleanDir(dir);
    }
  }
});

test('#169 热启用时 Gate 最新预检低余额必须生效，迟返的旧后台快照不能解除保护', async () => {
  for (const oldRefresh of [false, true]) {
    const { dir, signal, engine, gate, start, enable } = liveRig();
    let release!: () => void;
    const waiting = new Promise<void>(resolve => { release = resolve; });
    try {
      await engine.initialize(signal);
      await enable(true, false);
      gate.setBalance('4000', '5000');
      await start();
      let delayed: Promise<void> | undefined;
      if (oldRefresh) {
        const read = gate.adapter.accountBalance;
        gate.adapter.accountBalance = async opts => {
          const high = await read(opts);
          await waiting;
          return high;
        };
        delayed = engine['refreshBalances'](signal);
        gate.adapter.accountBalance = read;
      }
      // 同一毫秒发起，须按请求顺序而非相同的本地时间戳判断。
      gate.setBalance('1400', '5000');
      await enable(true, true);
      const rt = engine['venueRuntimes'].get('gate')!;
      assert.equal(rt.marginGuarded, true);
      release();
      await delayed;
      assert.equal(rt.availableUsd, '1400');
      assert.equal(rt.marginGuarded, true);
      assert.equal(rt.snapRetainCapUsd, 0);
      assert.equal(engine.stateView().venues.gate.budgetSummary.enterBudgetUsd, 0);
    } finally {
      release();
      await engine.drain();
      cleanDir(dir);
    }
  }
});

test('#169 热启用 Bitget 的迟到预检不覆盖 Gate 已刷新的低余额保护', async () => {
  const { dir, signal, engine, gate, state, start, enable, binance } = liveRig();
  try {
    await engine.initialize(signal);
    await enable(true, false);
    gate.setBalance('4000', '5000');
    await start();
    const barrier = delayModeRead(binance);
    const enabling = enable(true, true);
    await barrier.reading;
    gate.setBalance('1400', '5000');
    state.at++;
    await engine['refreshBalances'](signal);
    const rt = engine['venueRuntimes'].get('gate')!;
    assert.equal(rt.marginGuarded, true);
    barrier.release();
    await enabling;
    assert.equal(rt.availableUsd, '1400');
    assert.equal(rt.marginGuarded, true);
    assert.equal(rt.snapRetainCapUsd, 0);
    assert.equal(engine.stateView().venues.gate.budgetSummary.enterBudgetUsd, 0);
    assert.equal(engine.stateView().config.venues.bitget.enabled, true);
  } finally {
    await engine.drain();
    cleanDir(dir);
  }
});

test('#181 冷却到期重读模式，切到单向后禁止恢复，未知模式和账户不匹配均拒绝', async () => {
  const { dir, signal, engine, state, start, open, binance } = liveRig();
  let reboot: WickEngine | undefined;
  try {
    await engine.initialize(signal);
    await start();
    engine.store.saveRuntimeState({ ...engine.store.getRuntimeState()!, desiredStatus: 'paused', lossCooldownUntil: state.at + 50 });
    await engine.drain();
    reboot = open();
    await reboot.initialize(signal);
    assert.equal(reboot.stateView().lossCooldownUntil, state.at + 50);
    state.dual = false;
    state.at += 100;
    await reboot.stepOnce(signal);
    assert.equal(reboot.stateView().status, 'paused');
    assert.match(reboot.stateView().pauseReason ?? '', /Binance.*双向/);
    assert.equal(state.reads, 3);
    const account = binance.account;
    binance.account = async (...args) => ({ ...await account(...args), positionModes: {} });
    await assert.rejects(() => reboot!.start({ requestId: 'unknown', mode: 'live', confirmLive: true }, 'sess'), /Binance.*双向/);
    state.dual = true;
    binance.account = async (...args) => ({ ...await account(...args), accountId: '222' });
    await assert.rejects(() => reboot!.start({ requestId: 'wrong-account', mode: 'live', confirmLive: true }, 'sess'), /账户.*不一致/);
    assert.equal(reboot.store.listActiveOrders('live').length, 0);
  } finally {
    await engine.drain();
    await reboot?.drain();
    cleanDir(dir);
  }
});

test('#181 双所开仓发送前发现模式漂移时拒绝净额下单，保留原敞口', async () => {
  const { dir, signal, engine, state, start, books, fill } = liveRig();
  try {
    await engine.initialize(signal);
    await start();
    state.at += 61_000;
    state.dual = false;
    books();
    const pos = await fill('gate', 'buy', 40, 't-cwc3');
    assert.equal(pos?.status, 'attention');
    assert.equal(pos?.residualQty, '40');
    assert.match(pos?.attentionReason ?? '', /持仓模式/);
    assert.equal(engine.stateView().status, 'halted');
    assert.equal(state.sends.length, 0);
  } finally {
    await engine.drain();
    cleanDir(dir);
  }
});

test('#181 平腿已成交但回执丢失后重启按原编号收敛，另一所持仓不变', async () => {
  const { dir, signal, engine, state, start, books, fill, binance, open } = liveRig();
  let reboot: WickEngine | undefined;
  try {
    await engine.initialize(signal);
    await start();
    books();
    const pos = await fill('gate', 'buy', 40, 't-cwc4');
    await fill('bitget', 'sell', 70, 'cwc4');
    const ctrl = new AbortController();
    const place = binance.place;
    binance.place = async (...args) => {
      await place(...args);
      ctrl.abort();
      throw new Error('lost response');
    };
    const pending = await engine.unwinder.forceUnwind(pos!.id, engine.stateView().config, ctrl.signal);
    assert.equal(pending.status, 'attention');
    assert.equal(pending.binanceClosedQty, '0');
    const originalId = engine.store.listUnsettledHedges()[0].clientOrderId;
    await engine.drain();
    reboot = open();
    await reboot.initialize(signal);
    assert.equal(reboot.store.getPosition(pos!.id)?.binanceClosedQty, '40');
    assert.deepEqual(state.queries, [originalId]);
    assert.equal(state.sends.length, 3);
    assert.deepEqual([state.long, state.short], [70, 0]);
  } finally {
    await engine.drain();
    await reboot?.drain();
    cleanDir(dir);
  }
});

test('#181 平腿被明确拒绝后有界停机，另一所的对冲与待核对数量保留', async () => {
  const { dir, signal, engine, state, start, books, fill } = liveRig();
  try {
    await engine.initialize(signal);
    await start();
    books();
    const gate = await fill('gate', 'buy', 40, 't-cwc5');
    await fill('bitget', 'sell', 70, 'cwc5');
    state.reject = true;
    const request = { positionId: gate!.id, requestId: 'close-rejected' };
    const position = await engine.forceUnwindPosition(request, 'sess');
    assert.equal(position.status, 'attention');
    assert.equal(position.catchClosedQty, '40');
    assert.equal(position.binanceClosedQty, '0');
    assert.equal(engine.stateView().status, 'halted');
    await engine.forceUnwindPosition(request, 'sess');
    assert.equal(state.sends.length, 5);
    assert.deepEqual([state.long, state.short], [70, 40]);
  } finally {
    await engine.drain();
    cleanDir(dir);
  }
});

test('首笔成交低于 Binance 最小下单量转人工后，同一接针单的后续成交仍按累计未对冲量对冲', async () => {
  const { dir, signal, engine, state, start, books, fill, scanner } = liveRig();
  try {
    await engine.initialize(signal);
    const raised = () => {
      const universe = makeDualUniverse(state.at);
      return { ...universe, active: universe.active.map(entry => ({ ...entry, rules: { ...entry.rules, binanceMinQty: '10' } })) };
    };
    scanner.scan = async () => raised();
    await start();
    await engine.refreshUniverse(signal);
    books();
    // 40 张的接针单先成交 4 张：不够 Binance 最小下单量，转人工并停机，不发对冲。
    const first = await fill('gate', 'buy', 4, 't-cwm1', 40);
    assert.equal(first!.status, 'attention');
    assert.equal(engine.stateView().status, 'halted');
    assert.deepEqual(state.sends, []);
    // 撤单落地前同一单继续成交到 30 张：按累计 30 张对冲，不能因为仓位已转人工而裸露。
    const second = await fill('gate', 'buy', 30, 't-cwm1', 40);
    assert.equal(second!.id, first!.id);
    assert.equal(second!.status, 'hedged');
    assert.equal(second!.attentionReason, null);
    assert.equal(second!.binanceQty, '30');
    assert.equal(state.sends.length, 1);
    assert.deepEqual([state.long, state.short], [0, 30]);
    assert.ok(state.alerts.some(text => /已自动补对冲/.test(text) && /请勿再手工平掉/.test(text)), '补对冲后要撤回此前「人工平清零碎仓位」的指令');
    // 已发过对冲单的转人工仓位不走这条路：再有成交只转人工，不重发。
    engine.store.upsertPosition({ ...engine.store.getPosition(second!.id)!, status: 'attention', attentionReason: '人工核对中' });
    const third = await fill('gate', 'buy', 40, 't-cwm1', 40);
    assert.equal(third!.status, 'attention');
    assert.equal(state.sends.length, 1);
    assert.deepEqual([state.long, state.short], [0, 30]);
    // 其他来源的转人工（这里是规则核验失败）即使从未发过对冲单也不续对冲：数量可能很大，人工可能已在场内处置。
    const other = await fill('gate', 'buy', 4, 't-cwm2', 40);
    assert.notEqual(other!.id, first!.id);
    assert.equal(other!.status, 'attention');
    engine.store.upsertPosition({ ...engine.store.getPosition(other!.id)!, attentionReason: '无法核实 Binance 账户或合约规则：timeout' });
    const otherNext = await fill('gate', 'buy', 30, 't-cwm2', 40);
    assert.equal(otherNext!.status, 'attention');
    assert.equal(otherNext!.catchQty, '30');
    assert.equal(state.sends.length, 1, '非最小量来源的转人工仓位不得自动下对冲单');
    assert.deepEqual([state.long, state.short], [0, 30]);
  } finally {
    await engine.drain();
    cleanDir(dir);
  }
});

test('首笔成交数量够但名义额低于 Binance 最小名义额转人工后，同一接针单的后续成交同样续对冲', async () => {
  const { dir, signal, engine, state, start, books, fill } = liveRig();
  try {
    await engine.initialize(signal);
    await start();
    books();
    // 规则：最小数量 1、最小名义额 5，价格约 2。先成交 2 张（约 4 美元）：数量够、名义额不够。
    const first = await fill('gate', 'buy', 2, 't-cwn1', 40);
    assert.equal(first!.status, 'attention');
    assert.match(first!.attentionReason ?? '', /低于 Binance 最小下单门槛/);
    assert.equal(engine.stateView().status, 'halted');
    assert.deepEqual(state.sends, []);
    const second = await fill('gate', 'buy', 30, 't-cwn1', 40);
    assert.equal(second!.id, first!.id);
    assert.equal(second!.status, 'hedged');
    assert.equal(second!.binanceQty, '30');
    assert.equal(state.sends.length, 1);
    assert.deepEqual([state.long, state.short], [0, 30]);
  } finally {
    await engine.drain();
    cleanDir(dir);
  }
});

test('实盘停机时全撤失败：停机后继续对账并重撤，直到远档挂单全部落地，不恢复报价', async () => {
  const { dir, signal, engine, gate, state, start, books } = liveRig();
  try {
    await engine.initialize(signal);
    await start();
    books();
    const quoter = engine['venueRuntimes'].get('gate')!.quoter;
    await quoter.reconcileAll({
      universe: makeDualUniverse(state.at).active, universeScannedAt: state.at, mode: 'live',
      config: engine.stateView().config, canOpenNew: true, blockedSymbols: new Set(), signal,
    });
    assert.equal(gate.openOrders.size, 2);
    const cancel = gate.adapter.cancelOrder;
    let failing = true, cancels = 0;
    gate.adapter.cancelOrder = async (...args) => {
      ++cancels;
      if (failing) throw new Error('gate unavailable');
      return cancel(...args);
    };
    const settle = async () => {
      for (let i = 0; i < 200 && (i < 5 || engine['reconcileInFlight']); i++) await new Promise(resolve => setImmediate(resolve));
    };
    engine['enterHalted']('测试：场馆异常停机');
    await settle();
    assert.equal(engine.stateView().status, 'halted');
    assert.equal(gate.openOrders.size, 2, '停机当下的全撤失败，挂单仍在场内');
    const afterHalt = cancels;
    assert.ok(afterHalt > 0);
    // 停机后的节拍不再空转：到了巡检间隔就重撤。
    failing = false;
    for (let round = 0; round < 4 && gate.openOrders.size > 0; round++) {
      state.at += 6_000;
      await engine.stepOnce(signal);
      await settle();
    }
    assert.ok(cancels > afterHalt, '停机后应重发撤单');
    assert.equal(gate.openOrders.size, 0);
    assert.equal(quoter.activeOrderCount(), 0);
    assert.equal(engine.stateView().status, 'halted', '巡检只撤单，不恢复运行');
    // 全部落地后不再发撤单。
    const done = cancels;
    state.at += 6_000;
    await engine.stepOnce(signal);
    await settle();
    assert.equal(cancels, done);
    assert.equal(gate.openOrders.size, 0);
  } finally {
    await engine.drain();
    cleanDir(dir);
  }
});

test('实盘停机后报价器已不记得的遗留接针单（停机后重启）也由巡检按原编号撤掉', async () => {
  const { dir, signal, engine, gate, state, start, books } = liveRig();
  try {
    await engine.initialize(signal);
    await start();
    books();
    const quoter = engine['venueRuntimes'].get('gate')!.quoter;
    await quoter.reconcileAll({
      universe: makeDualUniverse(state.at).active, universeScannedAt: state.at, mode: 'live',
      config: engine.stateView().config, canOpenNew: true, blockedSymbols: new Set(), signal,
    });
    assert.equal(gate.openOrders.size, 2);
    const cancel = gate.adapter.cancelOrder;
    let failing = true;
    gate.adapter.cancelOrder = async (...args) => {
      if (failing) throw new Error('gate unavailable');
      return cancel(...args);
    };
    const settle = async () => {
      for (let i = 0; i < 200 && (i < 5 || engine['reconcileInFlight']); i++) await new Promise(resolve => setImmediate(resolve));
    };
    engine['enterHalted']('测试：场馆异常停机');
    await settle();
    // 模拟重启：内存槽位没了，账本和场内的挂单还在。
    (quoter as unknown as { slots: Map<string, unknown>; orderToSlot: Map<string, unknown> }).slots.clear();
    (quoter as unknown as { slots: Map<string, unknown>; orderToSlot: Map<string, unknown> }).orderToSlot.clear();
    assert.equal(quoter.activeOrderCount(), 0);
    assert.equal(engine.store.listActiveOrders('live', 'gate').length, 2);
    failing = false;
    for (let round = 0; round < 4 && gate.openOrders.size > 0; round++) {
      state.at += 6_000;
      await engine.stepOnce(signal);
      await settle();
    }
    assert.equal(gate.openOrders.size, 0, '没有槽位的遗留挂单也要撤掉');
    assert.equal(engine.store.listActiveOrders('live', 'gate').length, 0);
    assert.equal(engine.stateView().status, 'halted');
  } finally {
    await engine.drain();
    cleanDir(dir);
  }
});

async function settleHalt(engine: WickEngine) {
  for (let i = 0; i < 200 && (i < 3 || engine['reconcileInFlight']); i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(engine['reconcileInFlight'], false, '巡检应结束');
}

async function liveMaker({ engine, signal, start, books, fill, gate, state }: ReturnType<typeof liveRig>) {
  await engine.initialize(signal);
  await start();
  books();
  const position = await fill('gate', 'buy', 40, 't-cwcmaker');
  assert.equal(position?.status, 'hedged');
  gate.adapter.placeLimit = async (request, { beforeSend }) => {
    assert.ok(request.reduceOnly);
    assert.equal(request.timeInForce, 'GTX');
    beforeSend();
    const maker: VenueOrderReport = {
      venue: 'gate', orderId: '123', clientOrderId: request.clientOrderId, symbol: request.symbol, side: request.side,
      positionSide: 'BOTH', quantity: request.quantity, price: request.price, averagePrice: null,
      filledQuantity: '0', status: 'new', updateTime: state.at,
    };
    gate.openOrders.set(maker.clientOrderId, maker);
    return maker;
  };
  await engine.unwinder.tick({ ...engine.stateView().config, unwindMode: 'maker_first' }, signal);
  assert.equal(gate.openOrders.size, 1);
  return { positionId: position!.id, order: [...gate.openOrders.values()][0]! };
}

test('#218 槽位重撤、平仓全撤和无槽位撤单在异步准备后复验，撤权保留原单并只告警一次', async () => {
  for (const path of ['slot', 'maker', 'orphan']) {
    let valid = true;
    const rig = liveRig(() => valid);
    const { engine, signal, dir, gate, state } = rig;
    const blocked = testBarrier();
    let prepared = 0, writes = 0;
    try {
      if (path === 'maker') {
        await liveMaker(rig);
      } else {
        await engine.initialize(signal);
        await startWithQuotes(rig);
      }
      const quoter = engine['venueRuntimes'].get('gate')!.quoter;
      gate.adapter.cancelOrder = async () => { throw new Error('首次撤单超时'); };
      if (path !== 'maker') {
        engine['enterHalted']('场馆故障');
        await settleHalt(engine);
        if (path === 'orphan') {
          quoter['slots'].clear();
          quoter['orderToSlot'].clear();
        }
      }
      gate.adapter.cancelOrder = async (_symbol, _id, opts) => {
        prepared++;
        await blocked.wait;
        opts.beforeSend();
        writes++;
        return { missing: true };
      };
      state.at += 15_000;
      if (path === 'maker') engine['enterHalted']('场馆故障');
      else await engine.stepOnce(signal);
      await new Promise(resolve => setImmediate(resolve));
      assert.ok(prepared > 0, path);
      valid = false;
      blocked.release();
      await settleHalt(engine);
      for (let i = 0; i < 2; i++) {
        state.at += 5_000;
        await engine.stepOnce(signal);
      }
      assert.equal(writes, 0, path);
      assert.equal(state.alerts.filter(msg => msg.includes('停机巡检暂停')).length, 1, path);
      assert.equal(engine.stateView().status, 'halted', path);
      assert.equal(engine.store.listActiveOrders('live', 'gate').length, path === 'maker' ? 1 : 2, path);
    } finally {
      blocked.release();
      await engine.drain();
      cleanDir(dir);
    }
  }
});

test('#218 Binance 校时重试沿用同一条在途对冲，撤权或账本已变则不重发、不升档', async () => {
  for (const scenario of ['retry', 'revoked', 'changed']) {
    let valid = true;
    const { engine, dir, start, signal, state, books, fill } = liveRig(() => valid);
    try {
      await engine.initialize(signal);
      await start();
      books();
      state.refuseTimestampOnce = true;
      const firstAt = state.at;
      state.onClockSync = () => {
        state.at += 1_200;
        if (scenario === 'revoked') valid = false;
        if (scenario === 'changed') {
          const original = engine.store.getHedge(state.sends[0]!)!;
          engine.store.updateHedge({ ...original, status: 'unknown' });
        }
      };
      const pos = await fill('gate', 'buy', 40, 't-cwcclock');
      assert.equal(state.at, firstAt + 1_200);
      const rows = engine.store.listHedgesForPosition(pos!.id);
      assert.equal(rows.length, 1, scenario);
      const hedge = rows[0]!;
      assert.equal(hedge.attempt, 1, scenario);
      assert.equal(hedge.orderType, 'LIMIT_IOC', scenario);
      if (scenario === 'retry') {
        assert.deepEqual(state.sends, [hedge.clientOrderId, hedge.clientOrderId]);
        assert.equal(hedge.sentAt, state.at, '查无窗口从重发时刻起算');
        assert.equal(hedge.status, 'filled');
        assert.equal(pos!.binanceQty, '40');
        assert.equal(state.short, 40);
      } else {
        assert.deepEqual(state.sends, [hedge.clientOrderId], scenario);
        assert.equal(hedge.sentAt, firstAt);
        assert.equal(hedge.status, scenario === 'changed' ? 'unknown' : 'rejected');
        assert.equal(pos!.status, 'attention');
        assert.equal(state.short, 0);
      }
    } finally {
      await engine.drain();
      cleanDir(dir);
    }
  }
});

test('#219 停机首轮撤 maker 尚未确认时不受理强平，确认后同一请求编号可继续平仓', async () => {
  const rig = liveRig();
  const { engine, gate, dir, state, books } = rig;
  const blocked = testBarrier();
  try {
    const place = gate.adapter.placeLimit;
    const { positionId, order } = await liveMaker(rig);
    gate.adapter.placeLimit = place;
    const cancel = gate.adapter.cancelOrder;
    let cancels = 0;
    gate.adapter.cancelOrder = async (symbol, id, opts) => {
      opts.beforeSend();
      cancels++;
      await blocked.wait;
      return cancel(symbol, id, opts);
    };
    engine['enterHalted']('场馆故障');
    assert.equal(cancels, 1);
    const request = { requestId: 'force-during-halt', positionId };
    await assert.rejects(engine.forceUnwindPosition(request, 'sess'), { code: 'unwind_busy' });
    assert.equal(engine.store.getCommand(request.requestId), null);
    assert.equal(cancels, 1);
    state.at += 100;
    blocked.release();
    await settleHalt(engine);
    assert.equal(engine.store.getOrder(order.clientOrderId)?.status, 'canceled');
    books();
    const closed = await engine.forceUnwindPosition(request, 'sess');
    assert.equal(engine.store.getCommand(request.requestId)?.state, 'accepted');
    assert.equal(closed.catchClosedQty, '40');
    assert.equal(closed.binanceClosedQty, '40');
    assert.equal(state.sends.length, 2);
    assert.equal(engine.stateView().status, 'halted');
  } finally {
    blocked.release();
    await engine.drain();
    cleanDir(dir);
  }
});

test('#219 强平等待深度时急停撤 maker，未受理的请求不影响暂停后的平仓策略，原号可重试', async () => {
  for (const cancelFirst of [false, true]) {
    const rig = liveRig();
    const { engine, gate, dir, signal, state, books } = rig;
    const depth = testBarrier(), cancel = testBarrier(), cancelStarted = testBarrier();
    try {
      const placeIoc = gate.adapter.placeLimit;
      const { positionId, order } = await liveMaker(rig);
      const getBook = gate.feed.getBook, readDepth = gate.adapter.depth;
      const placeMaker = gate.adapter.placeLimit, cancelOrder = gate.adapter.cancelOrder;
      const sends: string[] = [];
      gate.adapter.placeLimit = (req, opts) => {
        sends.push(req.timeInForce ?? 'unset');
        return (req.timeInForce === 'GTX' ? placeMaker : placeIoc)(req, opts);
      };
      gate.feed.getBook = () => null;
      let waiting = false;
      gate.adapter.depth = async (...args) => {
        waiting = true;
        await depth.wait;
        return readDepth(...args);
      };
      gate.adapter.cancelOrder = async (symbol, id, opts) => {
        opts.beforeSend();
        cancelStarted.release();
        await cancel.wait;
        return cancelOrder(symbol, id, opts);
      };
      const request = { requestId: 'force-awaiting-depth', positionId };
      const force = engine.forceUnwindPosition(request, 'sess');
      assert.ok(waiting);
      const panic = engine.emergencyCancel({ requestId: 'panic-during-force' }, 'sess');
      await cancelStarted.wait;
      assert.equal(engine.stateView().status, 'paused');
      state.at += 100;
      if (cancelFirst) {
        cancel.release();
        await panic;
      }
      depth.release();
      await assert.rejects(force, { code: 'unwind_busy' });
      assert.equal(engine.store.getCommand(request.requestId), null);
      cancel.release();
      await panic;
      assert.equal(engine.store.getOrder(order.clientOrderId)?.status, 'canceled');
      gate.feed.getBook = getBook;
      books();
      await engine.stepOnce(signal);
      assert.deepEqual(sends, ['GTX'], '暂停时仍按 maker_first 评估，不继承强平指令');
      assert.equal(engine.store.getPosition(positionId)?.catchClosedQty, '0');
      assert.equal(state.sends.length, 1);
      state.at += 100;
      const closed = await engine.forceUnwindPosition(request, 'sess');
      assert.equal(engine.store.getCommand(request.requestId)?.state, 'accepted');
      assert.deepEqual(sends, ['GTX', 'IOC']);
      assert.equal(closed.catchClosedQty, '40');
      assert.equal(closed.binanceClosedQty, '40');
      assert.equal(state.sends.length, 2);
    } finally {
      depth.release();
      cancel.release();
      await engine.drain();
      cleanDir(dir);
    }
  }
});

test('#219 平仓撤单失败转人工，持续部分和重复回报不延长重撤窗口，SQLite 重启后仍按原号收敛', async () => {
  const rig = liveRig();
  const { engine, gate, signal, state, dir, open } = rig;
  let reboot: WickEngine | undefined;
  try {
    const { positionId, order } = await liveMaker(rig);
    const { clientOrderId } = order;
    const attempts: number[] = [];
    let recovered = false;
    let report: VenueOrderReport = { ...order, status: 'partially-filled', filledQuantity: '4', averagePrice: '2', updateTime: state.at };
    gate.adapter.cancelOrder = async (_symbol, id, opts) => {
      assert.equal(id, clientOrderId);
      assert.equal(opts.orderId, order.orderId);
      opts.beforeSend();
      attempts.push(state.at);
      if (!recovered) throw new Error('撤单超时');
      gate.openOrders.delete(id);
      return { ...report, status: 'canceled', updateTime: state.at };
    };
    const haltAt = state.at += 12_000;
    engine['enterHalted']('场馆故障');
    await settleHalt(engine);
    assert.equal(engine.store.getPosition(positionId)?.status, 'attention');
    assert.deepEqual(attempts, [haltAt]);
    for (const qty of ['4', '4', '8', '8']) {
      state.at += 5_000;
      report = { ...report, filledQuantity: qty, updateTime: state.at };
      gate.openOrders.set(clientOrderId, report);
      gate.emitOrder(report);
      await settleHalt(engine);
      assert.equal(engine.store.getOrder(clientOrderId)?.updatedAt, state.at);
      await engine.stepOnce(signal);
      await settleHalt(engine);
      assert.equal(engine.store.getPosition(positionId)?.catchClosedQty, qty);
      assert.equal(engine.store.getOrder(clientOrderId)?.closedAt, null);
    }
    assert.deepEqual(attempts, [haltAt, haltAt + 10_000, haltAt + 20_000]);
    await engine.drain();
    state.at += 100;
    reboot = open();
    await reboot.initialize(signal);
    assert.equal(reboot.stateView().status, 'halted');
    assert.equal(reboot.store.getOrder(clientOrderId)?.closedAt, null);
    assert.equal(attempts.length, 4, '冷启动按原号重撤一次');
    recovered = true;
    const lastUpdate = reboot.store.getOrder(clientOrderId)?.updatedAt;
    state.at += 5_000;
    await reboot.stepOnce(signal);
    await settleHalt(reboot);
    assert.equal(attempts.length, 4, '刚发送的撤单仍在保护期内');
    assert.equal(reboot.store.getOrder(clientOrderId)?.updatedAt, lastUpdate, '正常活动委托列表不伪造回报');
    gate.emitOrder(report);
    state.at += 5_000;
    await reboot.stepOnce(signal);
    await settleHalt(reboot);
    assert.equal(attempts.length, 5);
    assert.equal(reboot.store.getOrder(clientOrderId)?.status, 'canceled');
    assert.equal(reboot.store.getOrder(clientOrderId)?.accountedQty, '8');
    assert.equal(reboot.store.getPosition(positionId)?.catchClosedQty, '8');
    assert.equal(reboot.store.getPosition(positionId)?.status, 'attention');
    assert.equal(reboot.stateView().status, 'halted');
    assert.equal(state.sends.length, 1, '转人工后不自动配平 Binance');
  } finally {
    await engine.drain();
    await reboot?.drain();
    cleanDir(dir);
  }
});

test('#219 停机期间人工强平已发送且正在等待结果，超过保护期也不会被巡检撤掉', async () => {
  const { engine, start, books, fill, dir, gate, signal, state } = liveRig();
  const blocked = testBarrier();
  try {
    await engine.initialize(signal);
    await start();
    books();
    const pos = await fill('gate', 'buy', 40, 't-cwcmanual');
    engine['enterHalted']('场馆故障');
    await settleHalt(engine);
    let cancels = 0;
    gate.adapter.cancelOrder = async () => { cancels++; throw new Error('不应撤单'); };
    const place = gate.adapter.placeLimit;
    gate.adapter.placeLimit = async (req, opts) => {
      state.at += 12_000; // 模拟下单前的规则准备，不能吃掉本地发送后的保护期。
      const receipt = await place(req, opts);
      await blocked.wait;
      return receipt;
    };
    const forced = engine.unwinder.forceUnwind(pos!.id, engine.stateView().config, signal);
    await settleHalt(engine);
    assert.equal(engine.store.listActiveOrders('live', 'gate')[0]?.createdAt, state.at);
    state.at += 15_000;
    await engine.stepOnce(signal);
    await settleHalt(engine);
    assert.equal(cancels, 0);
    blocked.release();
    books();
    await forced;
    assert.equal(engine.store.getPosition(pos!.id)?.catchClosedQty, '40');
  } finally {
    blocked.release();
    await engine.drain();
    cleanDir(dir);
  }
});

test('#169 全撤终态后旧币退出候选池，保证金保护恢复和再次触发均按新快照计算预算', async () => {
  const { dir, signal, engine, gate, state, start, books, scanner } = liveRig();
  try {
    await engine.initialize(signal);
    await start();
    books();
    const rt = engine['venueRuntimes'].get('gate')!;
    const quoter = rt.quoter;
    await quoter.reconcileAll({
      universe: makeDualUniverse(state.at).active, universeScannedAt: state.at, mode: 'live',
      config: engine.stateView().config, canOpenNew: true, blockedSymbols: new Set(), signal,
    });
    assert.equal(gate.openOrders.size, 2);
    let cancels = 0, reads = 0;
    const cancel = gate.adapter.cancelOrder;
    gate.adapter.cancelOrder = async (...args) => {
      ++cancels;
      args[2].beforeSend();
      return cancel(...args);
    };
    const balance = gate.adapter.accountBalance;
    gate.adapter.accountBalance = async opts => {
      ++reads;
      return { ...await balance(opts), totalOpenOrderInitialMargin: '400' };
    };
    const refresh = async (avail: number) => {
      gate.setBalance(String(avail), '5000');
      state.at++;
      await engine['refreshBalances'](signal);
      return engine.stateView().venues.gate.budgetSummary;
    };
    await refresh(1400);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(cancels, 2);
    assert.equal(rt.marginGuarded, true);
    assert.equal(quoter.hasUnsettledLiveSlots(), false);
    assert.equal(engine.busySymbols().gate.size, 0);
    scanner.scan = async () => ({ ...makeDualUniverse(state.at), active: [] });
    await engine.refreshUniverse(signal);
    rt.quoteMarginFactor = 2;
    const clear = await refresh(4000);
    assert.equal(rt.marginGuarded, false);
    assert.equal(rt.snapRetainCapUsd, null);
    assert.equal(clear.quoteMarginFactor, 1);
    assert.equal(clear.enterBudgetUsd, 2300);
    assert.equal(clear.retainBudgetUsd, 2400);
    // The account balance includes order margin. If the detailed order read fails, keep the tighter protected cap.
    gate.adapter.allOpenOrdersDetailed = async () => { throw new Error('unavailable'); };
    const protectedAgain = await refresh(1450);
    assert.equal(rt.marginGuarded, true);
    assert.equal(rt.snapRetainCapUsd, 0);
    assert.equal(protectedAgain.retainBudgetUsd, 0);
    assert.equal(protectedAgain.enterBudgetUsd, 0);
    assert.equal(reads, 3);
    assert.equal(cancels, 2);
  } finally {
    await engine.drain();
    cleanDir(dir);
  }
});

test('#169 单撤、整币及全撤均等待真终态，WS 先到仍等待 HTTP，查无不放行', async () => {
  const { dir, signal, engine, gate, state, start, books, enable } = liveRig();
  try {
    state.dual = false;
    await engine.initialize(signal);
    await enable(true, false);
    await start();
    books();
    const q = engine['venueRuntimes'].get('gate')!.quoter;
    const quote = () => q.reconcileAll({
      universe: makeDualUniverse(state.at).active, universeScannedAt: state.at, mode: 'live',
      config: engine.stateView().config, canOpenNew: true, blockedSymbols: new Set(), signal,
    });
    const terminal = (o: VenueOpenOrderSummary): VenueOrderReport => ({
      ...o, status: 'canceled', averagePrice: null, feeUsd: null, updateTime: state.at,
    });
    await quote();
    const both = [...gate.openOrders.values()];
    assert.equal(both.length, 2);
    state.at++;
    await q.cancelSymbol('WIFUSDT', 'live', signal, 'buy');
    gate.emitOrder(terminal(both.find(o => o.side === 'buy')!));
    assert.equal(q.hasUnsettledLiveSlots(), false);
    assert.equal(q.activeOrderCount(), 1);
    const cancel = gate.adapter.cancelOrder;
    let blockedAfterWs = false;
    gate.adapter.cancelOrder = async (...args) => {
      const res = await cancel(...args);
      if (!('missing' in res)) gate.emitOrder(res);
      blockedAfterWs = q.activeOrderCount() === 0 && q.hasUnsettledLiveSlots();
      return res;
    };
    const cancelAll = q.cancelAll('live', signal);
    assert.equal(q.hasUnsettledLiveSlots(), true);
    assert.deepEqual(await cancelAll, { attempted: 1, failed: 0 });
    assert.equal(blockedAfterWs, true);
    assert.equal(q.hasUnsettledLiveSlots(), false);
    await quote();
    const pending = [...gate.openOrders.values()];
    state.at++;
    let bulkCalls = 0;
    gate.adapter.cancelAllOpenOrders = async (_symbol, opts) => {
      opts.beforeSend();
      ++bulkCalls;
      gate.openOrders.clear();
    };
    await q.cancelSymbol('WIFUSDT', 'live', signal);
    assert.equal(bulkCalls, 1);
    await q.reconcileStuckSlots(new Map(), signal);
    assert.equal(q.hasUnsettledLiveSlots(), true);
    assert.equal(engine.store.listActiveOrders('live').length, 2);
    await assert.rejects(() => enable(false, true), /Binance.*双向/);
    gate.emitOrder(terminal(pending[0]));
    assert.equal(q.hasUnsettledLiveSlots(), true);
    gate.emitOrder(terminal(pending[1]));
    assert.equal(q.hasUnsettledLiveSlots(), false);
    assert.equal(engine.store.listActiveOrders('live').length, 0);
    assert.equal(engine.busySymbols().gate.size, 0);
  } finally {
    await engine.drain();
    cleanDir(dir);
  }
});

test('#169 在途挂单与改单阻断预算更新，原单明确终态后释放', async () => {
  const { dir, signal, engine, gate, state, start, books } = liveRig();
  try {
    await engine.initialize(signal);
    await start();
    books();
    const q = engine['venueRuntimes'].get('gate')!.quoter;
    const config = structuredClone(engine.stateView().config);
    const quote = () => q.reconcileAll({
      universe: makeDualUniverse(state.at).active, universeScannedAt: state.at, mode: 'live',
      config, canOpenNew: true, blockedSymbols: new Set(), signal,
    });
    const place = gate.adapter.placeLimit, modify = gate.adapter.modifyLimit!;
    const observed: boolean[] = [];
    gate.adapter.placeLimit = async (...args) => {
      observed.push(q.hasUnsettledLiveSlots());
      return place(...args);
    };
    gate.adapter.modifyLimit = async (...args) => {
      args[1].beforeSend();
      observed.push(q.hasUnsettledLiveSlots());
      return modify(...args);
    };
    await quote();
    state.at++;
    config.venues.gate.tierA.bps += 40;
    await quote();
    assert.deepEqual(observed, [true, true, true, true]);
    assert.equal(q.hasUnsettledLiveSlots(), false);
    state.at++;
    assert.equal((await q.cancelAll('live', signal)).failed, 0);
    assert.equal(q.hasUnsettledLiveSlots(), false);
  } finally {
    await engine.drain();
    cleanDir(dir);
  }
});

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
  sim.binance.setPositionMode(SIM_ACCOUNTS.binance, 'BTCUSDT', 'hedge');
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
