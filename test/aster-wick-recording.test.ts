// Unit & integration tests for aster-wick shadow live recording, worker sink, L214 continuation,
// live-mode isolation, HTTP export/auth routes, and shadow unwind order-detail reconciliation.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Worker } from 'node:worker_threads';
import type { VenueConnector } from '../src/connector.ts';
import { ContractError, type AccountBinding } from '../src/contracts.ts';
import type { ModuleJsonReply, ModuleReply, ModuleRequest } from '../src/module-routes.ts';
import { createSimulatedVenues } from '../src/simulation.ts';
import type { AsterAccountBalance, AsterContractSummary, AsterDepth, AsterPremiumIndex, AsterTicker24h, LimitMarketRule, LimitOrderReport } from '../src/aster/trading.ts';
import { BinanceBookFeed, type WsLike } from '../src/aster-wick/binance-feed.ts';
import { WickEngine, type EngineAsterApi } from '../src/aster-wick/engine.ts';
import { WickHedger } from '../src/aster-wick/hedger.ts';
import { asterWickHttp } from '../src/aster-wick/http.ts';
import { positionOrdersView } from '../src/aster-wick/order-detail.ts';
import {
  createDirectRecordingSink,
  createWorkerRecordingSink,
  WickShadowRecorder,
  WICK_REC_KEYFRAME_MS,
  WICK_REC_SPIKE_WINDOW_MS,
} from '../src/aster-wick/recorder.ts';
import {
  createWickRecordingWriter,
  openWickRecordingStore,
  parseWickRecordingExportQuery,
  queryWickRecordingExport,
  queryWickRecordingSessions,
  queryWickRecordingSummary,
  recordingDbPath,
  WICK_RECORDING_DAY_MS,
  WICK_RECORDING_SEQ_PER_MS,
} from '../src/aster-wick/recording-store.ts';
import {
  decodeWickRecChunk,
  encodeWickRecChunk,
  type WickRecBookRow,
  type WickRecLeg,
  type WickRecTradeRow,
} from '../src/aster-wick/recording-codec.ts';
import { openWickStore } from '../src/aster-wick/store.ts';
import { DEFAULT_WICK_CONFIG, normalizeWickConfig, type UniverseSnapshot } from '../src/aster-wick/types.ts';
import { WickUnwinder } from '../src/aster-wick/unwinder.ts';
import {
  configToDraft,
  formatBytes,
  itemsToJsonl,
  recordingExportUrl,
  validateDraft,
} from '../web/src/aster-wick-form.ts';

const tempDir = () => mkdtempSync(join(tmpdir(), 'tp-aster-wick-rec-'));
const cleanDir = (dir: string) => {
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
  catch { /* ignore Windows SQLite WAL handle release */ }
};

const BINDING: AccountBinding = {
  venue: 'binance',
  environment: 'mainnet',
  accountId: '10008899',
  accountMode: 'portfolio-margin',
  credentialVersion: 1,
};

interface MockWs {
  url: string;
  ws: WsLike;
  emit: (type: string, event?: unknown) => void;
}

function makeMockWsFactory(): { factory: (url: string) => WsLike; sockets: MockWs[] } {
  const sockets: MockWs[] = [];
  const factory = (url: string): WsLike => {
    const listeners = new Map<string, Set<(event: unknown) => void>>();
    const mock: MockWs = {
      url,
      ws: {
        readyState: 0,
        addEventListener(type, fn) {
          let set = listeners.get(type);
          if (!set) { set = new Set(); listeners.set(type, set); }
          set.add(fn);
        },
        removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
        send() { /* noop */ },
        close() { mock.ws.readyState = 3; },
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

function makeFakeFetch(mid = 0.2000): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const json = (data: unknown) => new Response(JSON.stringify(data), { status: 200, headers: { 'content-type': 'application/json' } });
    if (url.includes('/fapi/v1/exchangeInfo')) {
      return json({
        symbols: [{
          symbol: 'ALGOUSDT', baseAsset: 'ALGO', status: 'TRADING', contractType: 'PERPETUAL',
          underlyingType: 'COIN', underlyingSubType: ['Layer1'], quoteAsset: 'USDT', marginAsset: 'USDT',
          deliveryDate: 4133404800000, orderTypes: ['LIMIT', 'MARKET'], timeInForce: ['GTC', 'IOC', 'GTX'],
          filters: [
            { filterType: 'PRICE_FILTER', tickSize: '0.0001' },
            { filterType: 'LOT_SIZE', stepSize: '1', minQty: '1', maxQty: '10000000' },
            { filterType: 'MARKET_LOT_SIZE', stepSize: '1', minQty: '1', maxQty: '10000000' },
            { filterType: 'MIN_NOTIONAL', notional: '5' },
          ],
        }],
      });
    }
    if (url.includes('/fapi/v1/ticker/24hr')) {
      return json([{ symbol: 'ALGOUSDT', lastPrice: String(mid), quoteVolume: '50000000' }]);
    }
    if (url.includes('/fapi/v1/premiumIndex')) {
      return json([{ symbol: 'ALGOUSDT', markPrice: String(mid), lastFundingRate: '0.0001', nextFundingTime: Date.now() + 3_600_000 }]);
    }
    if (url.includes('/fapi/v1/depth')) {
      const bids: [string, string][] = [];
      const asks: [string, string][] = [];
      for (let i = 1; i <= 5; i++) {
        bids.push([(mid * (1 - 0.0003 * i)).toFixed(4), '100000']);
        asks.push([(mid * (1 + 0.0003 * i)).toFixed(4), '100000']);
      }
      return json({ bids, asks });
    }
    return new Response('{}', { status: 404 });
  }) as typeof fetch;
}

function makeFakeAster(depthRef: { bid: string; ask: string }): EngineAsterApi {
  return {
    async allLimitRules(): Promise<AsterContractSummary[]> {
      return [{
        symbol: 'ALGOUSDT', baseAsset: 'ALGO', contractType: 'PERPETUAL', underlyingType: 'COIN', status: 'TRADING',
        tickSize: '0.0001', minPrice: '0.0001', maxPrice: '1000', quantityStep: '1', minQuantity: '1', maxQuantity: '10000000',
        minNotional: '5', quoteAsset: 'USDT', tradable: true, supportsGtx: true, supportsHidden: false,
        percentPriceUp: '1.1', percentPriceDown: '0.9',
      }];
    },
    async limitRule(symbol: string): Promise<LimitMarketRule> {
      return {
        symbol, tickSize: '0.0001', minPrice: '0.0001', maxPrice: '1000', quantityStep: '1', minQuantity: '1',
        maxQuantity: '10000000', minNotional: '5', quoteAsset: 'USDT', tradable: true, supportsGtx: true, supportsHidden: false,
      };
    },
    async tickers24h(): Promise<AsterTicker24h[]> {
      return [{ symbol: 'ALGOUSDT', lastPrice: depthRef.bid, quoteVolume: '5000000', count: 10_000 }];
    },
    async premiumIndex(): Promise<AsterPremiumIndex[]> {
      return [{ symbol: 'ALGOUSDT', markPrice: depthRef.bid, indexPrice: depthRef.bid, lastFundingRate: '0.0001', nextFundingTime: Date.now() + 3_600_000 }];
    },
    async depth(symbol: string): Promise<AsterDepth> {
      return {
        symbol,
        bids: [[depthRef.bid, '100000']],
        asks: [[depthRef.ask, '100000']],
        lastUpdateId: 1,
        venueTime: Date.now(),
        receivedAt: Date.now(),
      };
    },
    async placeLimit(_acc, req): Promise<LimitOrderReport> {
      return {
        clientOrderId: req.clientOrderId, orderId: '88801', symbol: req.symbol, side: req.side,
        positionSide: req.positionSide, price: req.price, quantity: req.quantity,
        filledQuantity: '0', averagePrice: null, status: 'new', updateTime: Date.now(),
      };
    },
    async placeMarket(_acc, req): Promise<LimitOrderReport> {
      return {
        clientOrderId: req.clientOrderId, orderId: '88802', symbol: req.symbol, side: req.side,
        positionSide: req.positionSide, price: depthRef.bid, quantity: req.quantity,
        filledQuantity: req.quantity, averagePrice: depthRef.bid, status: 'filled', updateTime: Date.now(),
      };
    },
    async cancelOrder() { return { missing: true as const }; },
    async queryOrder() { return null; },
    async allOpenOrdersDetailed() { return []; },
    async positions() { return { accountId: '0x1111', receivedAt: Date.now(), positions: [] }; },
    async accountBalance(accountId): Promise<AsterAccountBalance> {
      return { accountId, canTrade: true, availableBalance: '20000', totalWalletBalance: '25000', totalMarginBalance: '25000', receivedAt: Date.now() };
    },
    async getPositionMode() { return 'one-way'; },
    async setLeverage(_acc, symbol, leverage) { return { symbol, leverage }; },
    subscribePrefixedOrders() { return () => undefined; },
  };
}

function makeFakeBinance(): VenueConnector {
  const sim = createSimulatedVenues(Date.now).binance;
  sim.accountBalance = async () => ({
    venue: 'binance',
    accountId: BINDING.accountId,
    currency: 'USDT',
    available: '20000',
    equity: '25000',
    walletBalance: '25000',
    unrealizedPnl: '0',
    initialMargin: '0',
    maintMargin: '0',
    usdt: { equity: '25000', walletBalance: '25000', available: '20000', unrealizedPnl: '0' },
    receivedAt: Date.now(),
  });
  return sim;
}

function makeGetReq(urlStr: string, access: 'session' | 'read-token'): ModuleRequest {
  const base = {
    method: 'GET',
    url: new URL(urlStr),
    params: [] as readonly (string | undefined)[],
    signal: new AbortController().signal,
    readJson: async () => ({}),
    guardReply: () => undefined,
  };
  return access === 'session'
    ? { ...base, access: 'session', sessionId: 's-1' }
    : { ...base, access: 'read-token' };
}

function asJson(reply: ModuleReply): ModuleJsonReply {
  assert.ok('status' in reply, 'expected JSON module reply');
  return reply;
}

// ----------------------------------------------------------------------------------------------------
// 1. Store, L214 monotonic cursor continuation, gap rows, retention, and disk hysteresis
// ----------------------------------------------------------------------------------------------------

test('recording store preserves L214 monotonic cursors across restart and inserts gap rows on reconnect', () => {
  const dir = tempDir();
  try {
    const dbFile = recordingDbPath(dir);
    let nowMs = 1_700_000_000_000;

    // First writer writes 2 books + 1 trade at same ms
    const s1 = openWickRecordingStore(dbFile);
    const w1 = createWickRecordingWriter(s1, { now: () => nowMs, freeBytesOf: () => 50 * 1024 ** 3 });
    const ack1 = w1.writeBatch({
      batchId: 1,
      sessions: [{ op: 'start', sessionId: 'wk-s-1', at: nowMs, reason: 'shadow_start', configRevision: 1, configJson: '{}' }],
      books: [
        { venue: 0, symbol: 'ALGOUSDT', recvMs: nowMs, srcMs: nowMs - 5, bid: '0.2000', ask: '0.2002', bidQty: '100', askQty: '120', gapBefore: true },
        { venue: 0, symbol: 'ALGOUSDT', recvMs: nowMs, srcMs: nowMs - 2, bid: '0.2001', ask: '0.2003', bidQty: '110', askQty: '130' },
      ],
      trades: [
        { symbol: 'ALGOUSDT', recvMs: nowMs, tradeMs: nowMs - 1, aggTradeId: 101, price: '0.2001', qty: '500', isBuyerMaker: true, gapBefore: true },
      ],
      scans: [],
      events: [],
    });
    assert.equal(ack1.ok, true);
    // Leading gapBefore on empty table must NOT insert a null row
    assert.equal(ack1.written.books, 2);
    assert.equal(ack1.written.trades, 1);
    s1.close();

    // Restart writer with clock stepped BACKWARD (L214: must still advance monotonically past persisted tail!)
    const s2 = openWickRecordingStore(dbFile);
    const w2 = createWickRecordingWriter(s2, { now: () => nowMs - 5_000, freeBytesOf: () => 50 * 1024 ** 3 });
    const ack2 = w2.writeBatch({
      batchId: 2,
      sessions: [],
      books: [
        { venue: 0, symbol: 'ALGOUSDT', recvMs: nowMs - 5_000, srcMs: nowMs - 5_001, bid: '0.2005', ask: '0.2007', bidQty: '90', askQty: '95', gapBefore: true },
      ],
      trades: [
        { symbol: 'ALGOUSDT', recvMs: nowMs, tradeMs: nowMs, aggTradeId: 102, price: '0.2005', qty: '300', isBuyerMaker: false, gapBefore: true },
      ],
      scans: [],
      events: [],
    });
    assert.equal(ack2.ok, true);
    // 1 gap row + 1 data row each
    assert.equal(ack2.written.books, 2);
    assert.equal(ack2.written.trades, 2);
    s2.close();

    const books = queryWickRecordingExport(dbFile, { table: 'books', symbol: 'ALGOUSDT', venue: 'binance', limit: 20 });
    assert.equal(books.items.length, 4);
    const ks = books.items.map(r => Number((r as { k: number }).k));
    for (let i = 1; i < ks.length; i++) {
      assert.ok(ks[i]! > ks[i - 1]!, `expected monotonic k: ${ks.join(', ')}`);
    }
    assert.equal((books.items[2] as { bid: string | null; ask: string | null }).bid, null);
    assert.equal((books.items[2] as { bid: string | null; ask: string | null }).ask, null);
    assert.equal((books.items[3] as { bid: string }).bid, '0.2005');

    const trades = queryWickRecordingExport(dbFile, { table: 'trades', symbol: 'ALGOUSDT', limit: 20 });
    assert.equal(trades.items.length, 3);
    assert.equal((trades.items[1] as { price: string | null }).price, null);
    assert.equal((trades.items[2] as { price: string }).price, '0.2005');
  } finally {
    cleanDir(dir);
  }
});

test('recording store enforces retention pruning and 10% disk/size hysteresis', () => {
  const dir = tempDir();
  try {
    const dbFile = recordingDbPath(dir);
    let nowMs = 1_700_000_000_000;
    let fakeFreeBytes = 10 * 1024 ** 3;
    let fakeBytes = 100 * 1024 ** 2;

    const store = openWickRecordingStore(dbFile);
    const writer = createWickRecordingWriter(store, {
      retentionMs: 2 * WICK_RECORDING_DAY_MS,
      maxBytes: 1_000_000_000, // 1 GB
      minFreeBytes: 2_000_000_000, // 2 GB
      freeBytesOf: () => fakeFreeBytes,
      bytesOf: () => fakeBytes,
      now: () => nowMs,
    });

    const oldAt = nowMs - 3 * WICK_RECORDING_DAY_MS;
    const ack1 = writer.writeBatch({
      batchId: 1,
      sessions: [{ op: 'start', sessionId: 'wk-old', at: oldAt, reason: 'old', configRevision: 1, configJson: '{}' }, { op: 'end', sessionId: 'wk-old', at: oldAt + 1000, reason: 'stop' }],
      books: [
        { venue: 0, symbol: 'ALGOUSDT', recvMs: oldAt, srcMs: oldAt, bid: '0.1', ask: '0.11', bidQty: '10', askQty: '10' },
        { venue: 0, symbol: 'ALGOUSDT', recvMs: nowMs, srcMs: nowMs, bid: '0.2', ask: '0.21', bidQty: '10', askQty: '10' },
      ],
      trades: [
        { symbol: 'ALGOUSDT', recvMs: oldAt, tradeMs: oldAt, aggTradeId: 1, price: '0.1', qty: '5', isBuyerMaker: true },
        { symbol: 'ALGOUSDT', recvMs: nowMs, tradeMs: nowMs, aggTradeId: 2, price: '0.2', qty: '5', isBuyerMaker: false },
      ],
      scans: [],
      events: [
        { at: oldAt, sessionId: 'wk-old', symbol: 'ALGOUSDT', kind: 'quote_place', side: 'buy', tier: 1, refId: 'o1', price: '0.1', qty: '10', anchorPrice: '0.11', targetBps: 80, basisBps: 0, spreadBps: null, mom1sBps: null, mom5sBps: null, btc60sBps: null, detailJson: null },
        { at: nowMs, sessionId: 'wk-new', symbol: 'ALGOUSDT', kind: 'quote_place', side: 'buy', tier: 1, refId: 'o2', price: '0.2', qty: '10', anchorPrice: '0.21', targetBps: 80, basisBps: 0, spreadBps: null, mom1sBps: null, mom5sBps: null, btc60sBps: null, detailJson: null },
      ],
    });
    assert.equal(ack1.ok, true);

    const maint = writer.maintain();
    assert.ok(maint.pruned >= 4, `expected old rows pruned, got ${maint.pruned}`);

    // Trigger full via freeBytes < minFreeBytes
    fakeFreeBytes = 1_900_000_000;
    const ackFull = writer.writeBatch({
      batchId: 2,
      sessions: [],
      books: [{ venue: 0, symbol: 'ALGOUSDT', recvMs: nowMs + 10, srcMs: null, bid: '0.21', ask: '0.22', bidQty: '10', askQty: '10' }],
      trades: [],
      scans: [],
      events: [],
    });
    assert.equal(ackFull.ok, false);
    assert.equal(ackFull.full, true);
    assert.equal(ackFull.dropped, 1);

    // Inside 10% hysteresis (2.1 GB < 2.2 GB): must stay full!
    fakeFreeBytes = 2_100_000_000;
    const stMid = writer.maintain();
    assert.equal(stMid.full, true);

    // Beyond 10% hysteresis (2.25 GB >= 2.2 GB): recovers!
    fakeFreeBytes = 2_250_000_000;
    const stOk = writer.maintain();
    assert.equal(stOk.full, false);

    // Trigger full via db size >= maxBytes, stay full at 950 MB, recover at 890 MB
    fakeBytes = 1_050_000_000;
    assert.equal(writer.maintain().full, true);
    fakeBytes = 950_000_000;
    assert.equal(writer.maintain().full, true);
    fakeBytes = 890_000_000;
    assert.equal(writer.maintain().full, false);

    store.close();

    const remainingBooks = queryWickRecordingExport(dbFile, { table: 'books', symbol: 'ALGOUSDT', venue: 'binance', limit: 20 });
    assert.equal(remainingBooks.items.length, 1);
    assert.equal((remainingBooks.items[0] as { bid: string }).bid, '0.2');
    const remainingEvents = queryWickRecordingExport(dbFile, { table: 'events', limit: 20 });
    assert.equal(remainingEvents.items.length, 1);
    assert.equal((remainingEvents.items[0] as { refId: string }).refId, 'o2');
  } finally {
    cleanDir(dir);
  }
});

test('WickShadowRecorder samples one price-only row per flush and keeps every tick with sizes around a spike', async () => {
  const dir = tempDir();
  try {
    const dbFile = recordingDbPath(dir);
    const t0 = 1_700_000_200_000;
    let nowMs = t0;
    const rec = new WickShadowRecorder({
      dbFile,
      sinkFactory: retentionMs => createDirectRecordingSink(dbFile, { retentionMs, now: () => nowMs, freeBytesOf: () => 50 * 1024 ** 3 }),
      now: () => nowMs,
    });
    await rec.startSession({ sessionId: 'wk-s-sample', reason: 'shadow_start', configRevision: 1, config: DEFAULT_WICK_CONFIG, at: nowMs });
    const tick = (bid: string, at: number) => {
      nowMs = at;
      rec.recordBinanceBook({ symbol: 'ALGOUSDT', bid, ask: '0.3000', bidQty: '5', askQty: '7', mid: '0.25', spreadBps: 10, eventTime: at - 3, receivedAt: at, monoAt: at });
    };
    const flush = (at: number) => {
      nowMs = at;
      rec.flush(at);
    };

    // Three price changes inside one flush interval, no spike: only the newest survives, without sizes.
    tick('0.2000', t0);
    tick('0.2001', t0 + 100);
    tick('0.2002', t0 + 200);
    flush(t0 + 1_000);
    assert.equal(rec.status().written.books, 0, 'ticks younger than the finalize lag stay queued');
    tick('0.2003', t0 + 1_100);
    tick('0.2004', t0 + 1_200);
    flush(t0 + 2_300);
    assert.equal(rec.status().written.books, 1);

    // A 100 bps Aster trade through the anchor at t0+2500 opens a burst reaching back over the still-queued ticks.
    nowMs = t0 + 2_500;
    rec.recordAsterTrade(
      { symbol: 'ALGOUSDT', aggTradeId: 1, price: '0.2475', qty: '10', tradeTime: nowMs, isBuyerMaker: true, receivedAt: nowMs, monoAt: nowMs },
      { symbol: 'ALGOUSDT', bid: '0.2500', ask: '0.2500', bidQty: '1', askQty: '1', mid: '0.2500', spreadBps: 0, eventTime: nowMs, receivedAt: nowMs, monoAt: nowMs },
      0,
    );
    tick('0.2005', t0 + 2_600);
    tick('0.2006', t0 + 2_700);
    flush(t0 + 4_800);

    // After the burst window closes the leg is sampled again.
    tick('0.2007', t0 + 9_000);
    tick('0.2008', t0 + 9_100);
    flush(t0 + 12_000);
    // A symbol rotated out keeps the ticks it had queued instead of losing its last seconds.
    tick('0.2009', t0 + 12_500);
    rec.syncSymbols([]);
    await rec.endSession('test_done', nowMs);

    const books = queryWickRecordingExport(dbFile, { table: 'books', symbol: 'ALGOUSDT', venue: 'binance', limit: 20 }).items as {
      bid: string; bidQty: string | null; askQty: string | null; recvMs: number; srcMs: number;
    }[];
    assert.deepEqual(books.map(b => b.bid), ['0.2002', '0.2003', '0.2004', '0.2005', '0.2006', '0.2008', '0.2009']);
    assert.deepEqual(books.map(b => b.bidQty), [null, '5', '5', '5', '5', null, null]);
    assert.deepEqual(books.map(b => b.askQty), [null, '7', '7', '7', '7', null, null]);
    assert.deepEqual(books.map(b => b.recvMs - t0), [200, 1_100, 1_200, 2_600, 2_700, 9_100, 12_500]);
    assert.ok(books.every(b => b.srcMs === b.recvMs - 3));
  } finally {
    cleanDir(dir);
  }
});

test('recording chunk codec round-trips keys, nulls, gaps and awkward decimals exactly', () => {
  let seed = 12345;
  const rnd = (n: number) => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed % n;
  };
  const legs: WickRecLeg[] = [];
  for (let symId = 1; symId <= 6; symId++) {
    const dp = symId % 5;
    let k = 1_700_000_000_000_000 + symId;
    let px = 10 ** dp * (1 + rnd(90_000));
    const books: WickRecBookRow[] = [];
    const trades: WickRecTradeRow[] = [];
    for (let i = 0; i < 400; i++) {
      // Same-millisecond sequence keys, fresh milliseconds and long idle jumps
      k = rnd(4) === 0 ? k + 1 : (Math.floor(k / 1_000) + 1 + rnd(rnd(20) === 0 ? 90_000 : 40)) * 1_000;
      px = Math.max(1, px + rnd(21) - 10);
      const recv = Math.floor(k / 1_000);
      if (rnd(50) === 0) {
        books.push({ k, srcMs: null, bid: null, ask: null, bidQty: null, askQty: null });
        trades.push({ k, tradeMs: null, aggTradeId: null, price: null, qty: null, isBuyerMaker: null });
        continue;
      }
      const bid = (px / 10 ** dp).toFixed(dp);
      const ask = ((px + rnd(5)) / 10 ** dp).toFixed(dp);
      books.push({
        k,
        srcMs: rnd(10) === 0 ? null : recv - rnd(300) + 20,
        bid,
        ask,
        bidQty: rnd(3) === 0 ? null : (rnd(5_000_000) / 1_000).toFixed(3),
        askQty: rnd(3) === 0 ? null : (rnd(5_000_000) / 1_000).toFixed(3),
      });
      trades.push({
        k,
        tradeMs: recv - rnd(50),
        aggTradeId: rnd(8) === 0 ? null : 9_000_000_000 + i * 3 - rnd(2),
        price: bid,
        qty: String(rnd(1_000_000)),
        isBuyerMaker: [true, false, null][rnd(3)]!,
      });
    }
    legs.push({ stream: (symId % 2) as 0 | 1, symId, rows: books }, { stream: 2, symId, rows: trades });
  }
  // Rows the scaled columns cannot reproduce: exponent notation, mixed scale, 16+ digits, one-sided quote.
  legs.push({
    stream: 0,
    symId: 77,
    rows: [
      { k: 5_000, srcMs: 4, bid: '1e-7', ask: '0.10', bidQty: '1', askQty: '01' },
      { k: 6_000, srcMs: 5, bid: '12345678901234567.5', ask: '2', bidQty: null, askQty: null },
      { k: 6_001, srcMs: null, bid: '1', ask: null, bidQty: null, askQty: '3' },
    ],
  });
  legs.push({ stream: 1, symId: 78, rows: [{ k: 0, srcMs: 0, bid: '0', ask: '0.0', bidQty: '0', askQty: '0' }] });
  legs.push({ stream: 2, symId: 79, rows: [] });

  for (const level of [3, 19]) {
    const data = encodeWickRecChunk(legs, level);
    const decoded = decodeWickRecChunk(data);
    assert.deepEqual(decoded, legs.filter(l => l.rows.length > 0));
    // Reading one leg skips the others without losing alignment, including across verbatim legs.
    for (const leg of [legs[3]!, legs[legs.length - 3]!, legs[legs.length - 2]!]) {
      assert.deepEqual(decodeWickRecChunk(data, { stream: leg.stream, symId: leg.symId }), [leg]);
    }
    assert.deepEqual(decodeWickRecChunk(data, { stream: 2, symId: 999 }), []);
  }
  assert.throws(() => decodeWickRecChunk(new Uint8Array([1, 2, 3])));
});
test('recording store merges per-batch segments into one sealed chunk per window and still reads rows written before chunk storage', () => {
  const dir = tempDir();
  try {
    const dbFile = recordingDbPath(dir);
    const t0 = 1_700_000_100_000; // 100 s into a 5-minute window
    let nowMs = t0;
    const store = openWickRecordingStore(dbFile);
    // Rows left behind by the row-per-tick layout of earlier versions.
    store.db.exec("INSERT INTO rec_symbols(symbol) VALUES ('ALGOUSDT')");
    store.db.prepare('INSERT INTO rec_books(venue, sym_id, k, src_ms, bid, ask, bid_qty, ask_qty) VALUES (0, 1, ?, ?, ?, ?, ?, ?)')
      .run((t0 - 50) * WICK_RECORDING_SEQ_PER_MS, t0 - 51, '0.1999', '0.2001', '9', '9');
    store.db.prepare('INSERT INTO rec_agg_trades(sym_id, k, trade_ms, agg_trade_id, price, qty, is_buyer_maker) VALUES (1, ?, ?, 7, ?, ?, 1)')
      .run((t0 - 50) * WICK_RECORDING_SEQ_PER_MS, t0 - 51, '0.2000', '3');

    const writer = createWickRecordingWriter(store, { now: () => nowMs, freeBytesOf: () => 50 * 1024 ** 3 });
    const expected: string[] = ['0.1999'];
    for (let i = 0; i < 40; i++) {
      nowMs = t0 + i * 1_000;
      const bid = (0.2 + i / 10_000).toFixed(4);
      expected.push(bid);
      const ack = writer.writeBatch({
        batchId: i + 1,
        sessions: [],
        books: [
          { venue: 0, symbol: 'ALGOUSDT', recvMs: nowMs, srcMs: nowMs - 4, bid, ask: (0.2002 + i / 10_000).toFixed(4), bidQty: i % 2 ? null : '12.5', askQty: i % 2 ? null : '0.5' },
          { venue: 1, symbol: 'ALGOUSDT', recvMs: nowMs, srcMs: null, bid, ask: bid, bidQty: null, askQty: null },
          // Mixed decimal places cannot be stored as a scaled column and must still read back verbatim.
          { venue: 0, symbol: 'ODDUSDT', recvMs: nowMs, srcMs: nowMs, bid: i % 2 ? '1.5' : '1.50', ask: '2', bidQty: '1e3', askQty: null },
        ],
        trades: [{ symbol: 'ALGOUSDT', recvMs: nowMs, tradeMs: nowMs - 2, aggTradeId: 100 + i, price: bid, qty: '42', isBuyerMaker: i % 3 === 0 ? null : i % 2 === 0 }],
        scans: [],
        events: [],
      });
      assert.equal(ack.ok, true, ack.error ?? '');
    }
    // The tail continues past the pre-chunk row, so the first chunk key is above it.
    const countChunks = () => store.db.prepare('SELECT COUNT(*) AS c, SUM(sealed) AS s FROM rec_chunks').get() as { c: number; s: number };
    assert.deepEqual({ ...countChunks() }, { c: 40, s: 0 });

    const readAll = () => {
      const out: { k: number; bid: string | null; bidQty: string | null; srcMs: number | null }[] = [];
      let after: string | null = null;
      for (;;) {
        const page = queryWickRecordingExport(dbFile, { table: 'books', symbol: 'ALGOUSDT', venue: 'binance', after, limit: 7 });
        out.push(...(page.items as typeof out));
        if (!page.hasMore) break;
        after = page.nextAfter;
        assert.ok(after !== null);
      }
      return out;
    };
    const before = readAll();
    assert.deepEqual(before.map(r => r.bid), expected);

    // With a decode budget of one chunk per request every page ends early, yet paging still returns each row once.
    const tiny: typeof before = [];
    let tinyAfter: string | null = null;
    let tinyPages = 0;
    for (;;) {
      const page = queryWickRecordingExport(dbFile, { table: 'books', symbol: 'ALGOUSDT', venue: 'binance', after: tinyAfter, limit: 5_000 }, 1);
      tiny.push(...(page.items as typeof before));
      tinyPages++;
      if (!page.hasMore) break;
      assert.ok(page.nextAfter !== null && (tinyAfter === null || Number(page.nextAfter) > Number(tinyAfter)));
      tinyAfter = page.nextAfter;
    }
    assert.deepEqual(tiny, before);
    assert.ok(tinyPages >= 40, `expected one chunk per page, got ${tinyPages} pages`);
    assert.equal(before[1]!.bidQty, '12.5');
    assert.equal(before[2]!.bidQty, null);
    assert.equal(before[1]!.srcMs, t0 - 4);
    const tradesBefore = queryWickRecordingExport(dbFile, { table: 'trades', symbol: 'ALGOUSDT', limit: 100 }).items;
    assert.equal(tradesBefore.length, 41);
    const oddBefore = queryWickRecordingExport(dbFile, { table: 'books', symbol: 'ODDUSDT', venue: 'binance', limit: 100 }).items;
    assert.deepEqual((oddBefore as { bid: string; bidQty: string }[]).slice(0, 2).map(r => [r.bid, r.bidQty]), [['1.50', '1e3'], ['1.5', '1e3']]);

    // Inside the settle margin nothing merges; once the window has passed, it becomes a single sealed chunk.
    writer.maintain(t0 + 40_000);
    assert.equal(countChunks().s, 0);
    nowMs = t0 + 400_000;
    writer.maintain(nowMs);
    assert.deepEqual({ ...countChunks() }, { c: 1, s: 1 });
    assert.equal((store.db.prepare('SELECT COUNT(*) AS c FROM rec_chunk_legs').get() as { c: number }).c, 4);

    assert.deepEqual(readAll(), before);
    assert.deepEqual(queryWickRecordingExport(dbFile, { table: 'trades', symbol: 'ALGOUSDT', limit: 100 }).items, tradesBefore);
    assert.deepEqual(queryWickRecordingExport(dbFile, { table: 'books', symbol: 'ODDUSDT', venue: 'binance', limit: 100 }).items, oddBefore);
    const ranged = queryWickRecordingExport(dbFile, { table: 'books', symbol: 'ALGOUSDT', venue: 'binance', from: t0 + 5_000, to: t0 + 7_000, limit: 100 });
    assert.deepEqual((ranged.items as { bid: string }[]).map(r => r.bid), ['0.2005', '0.2006', '0.2007']);

    const summary = queryWickRecordingSummary(dbFile, 24, nowMs);
    assert.equal(summary.counts.books, 1 + 40 * 3);
    assert.equal(summary.counts.trades, 41);
    assert.equal(summary.earliestAt, t0 - 50);
    assert.equal(summary.latestAt, t0 + 39_000);

    // A writer reopened on the merged database continues every leg above its sealed tail.
    store.close();
    const store2 = openWickRecordingStore(dbFile);
    const writer2 = createWickRecordingWriter(store2, { now: () => nowMs, freeBytesOf: () => 50 * 1024 ** 3 });
    const late = writer2.writeBatch({
      batchId: 99,
      sessions: [],
      books: [{ venue: 0, symbol: 'ALGOUSDT', recvMs: t0, srcMs: t0, bid: '0.3000', ask: '0.3002', bidQty: null, askQty: null, gapBefore: true }],
      trades: [],
      scans: [],
      events: [],
    });
    assert.equal(late.written.books, 2);
    const after = readAll();
    assert.deepEqual(after.slice(0, before.length), before);
    assert.deepEqual(after.slice(before.length).map(r => r.bid), [null, '0.3000']);
    assert.ok(after[before.length]!.k > before[before.length - 1]!.k);

    // Rows that reach an already sealed window are merged into it on the next pass.
    assert.deepEqual({ ...(store2.db.prepare('SELECT COUNT(*) AS c, SUM(sealed) AS s FROM rec_chunks').get() as { c: number; s: number }) }, { c: 2, s: 1 });
    writer2.maintain(nowMs);
    assert.deepEqual({ ...(store2.db.prepare('SELECT COUNT(*) AS c, SUM(sealed) AS s FROM rec_chunks').get() as { c: number; s: number }) }, { c: 1, s: 1 });
    assert.deepEqual(readAll(), after);

    // Retention drops the whole window together with its leg index, and pre-chunk rows with it.
    writer2.setRetentionMs(WICK_RECORDING_DAY_MS);
    const pruned = writer2.maintain(t0 + 2 * WICK_RECORDING_DAY_MS);
    assert.ok(pruned.pruned >= 163, `expected every row pruned, got ${pruned.pruned}`);
    assert.equal((store2.db.prepare('SELECT COUNT(*) AS c FROM rec_chunks').get() as { c: number }).c, 0);
    assert.equal((store2.db.prepare('SELECT COUNT(*) AS c FROM rec_chunk_legs').get() as { c: number }).c, 0);
    store2.close();
    assert.equal(readAll().length, 0);
  } finally {
    cleanDir(dir);
  }
});
// ----------------------------------------------------------------------------------------------------
// 2. Recorder throttling, 60s keyframes, 40bps wick_spike aggregation & worker round-trip
// ----------------------------------------------------------------------------------------------------

test('WickShadowRecorder throttles unchanged books, writes 60s keyframes, aggregates wick_spike, and works over real Worker', async () => {
  const dir = tempDir();
  try {
    const dbFile = recordingDbPath(dir);
    let nowMs = 1_700_000_100_000;

    const recorder = new WickShadowRecorder({
      dbFile,
      sinkFactory: retentionMs => createDirectRecordingSink(dbFile, { retentionMs, now: () => nowMs, freeBytesOf: () => 50 * 1024 ** 3 }),
      now: () => nowMs,
    });
    await recorder.startSession({
      sessionId: 'wk-s-rec-1',
      reason: 'shadow_start',
      configRevision: 1,
      config: DEFAULT_WICK_CONFIG,
      at: nowMs,
    });

    // Tick 1: initial book. The spike below opens a burst that reaches back over it, so it is kept.
    const baseTick = { symbol: 'ALGOUSDT', bid: '0.2000', ask: '0.2002', bidQty: '100', askQty: '100', mid: '0.2001', spreadBps: 10, eventTime: nowMs, receivedAt: nowMs, monoAt: nowMs };
    recorder.recordBinanceBook(baseTick);
    // Ticks 2-4: same price, only the size moves -> no row of their own; tick 1 keeps the newest size
    nowMs += 100;
    recorder.recordBinanceBook({ ...baseTick, bidQty: '110', eventTime: nowMs, receivedAt: nowMs, monoAt: nowMs });
    nowMs += 100;
    recorder.recordBinanceBook({ ...baseTick, bidQty: '150', eventTime: nowMs, receivedAt: nowMs, monoAt: nowMs });
    nowMs += 400;
    recorder.recordBinanceBook({ ...baseTick, bidQty: '150', eventTime: nowMs, receivedAt: nowMs, monoAt: nowMs });
    // Tick 5 (+50ms, price changed) -> its own row inside the burst
    nowMs += 50;
    recorder.recordBinanceBook({ ...baseTick, bid: '0.2001', mid: '0.20015', eventTime: nowMs, receivedAt: nowMs, monoAt: nowMs });

    // Noisy event throttle: two quote_gtx_reject within 1s -> only 1 recorded
    recorder.recordEvent({ at: nowMs, symbol: 'ALGOUSDT', kind: 'quote_gtx_reject', side: 'buy', tier: 1, price: '0.2002' });
    recorder.recordEvent({ at: nowMs + 500, symbol: 'ALGOUSDT', kind: 'quote_gtx_reject', side: 'buy', tier: 1, price: '0.2002' });

    // 40bps wick_spike aggregation: two down-wick trades within 5s -> 1 peak event after window expires
    const binRef = { ...baseTick, bid: '0.2000', ask: '0.2000', mid: '0.2000', receivedAt: nowMs, monoAt: nowMs };
    recorder.recordAsterTrade(
      { symbol: 'ALGOUSDT', aggTradeId: 10, price: '0.1990', qty: '1000', tradeTime: nowMs, isBuyerMaker: true, receivedAt: nowMs, monoAt: nowMs },
      binRef,
      0,
      { cooling: false, hasPosition: false },
    );
    nowMs += 1_000;
    recorder.recordAsterTrade(
      { symbol: 'ALGOUSDT', aggTradeId: 11, price: '0.1980', qty: '2000', tradeTime: nowMs, isBuyerMaker: true, receivedAt: nowMs, monoAt: nowMs },
      binRef,
      0,
      { cooling: true, hasPosition: false },
    );

    // Advance past spike window + 60s keyframe
    nowMs += WICK_REC_KEYFRAME_MS + WICK_REC_SPIKE_WINDOW_MS;
    recorder.flush(nowMs);
    await recorder.endSession('test_done', nowMs);

    const bnBooks = queryWickRecordingExport(dbFile, { table: 'books', symbol: 'ALGOUSDT', venue: 'binance', limit: 20 });
    // Initial + price-change (both full resolution inside the burst) + price-only 60s keyframe = 3 rows
    const bnRows = bnBooks.items as { bid: string; bidQty: string | null }[];
    assert.deepEqual(bnRows.map(r => [r.bid, r.bidQty]), [['0.2000', '150'], ['0.2001', '100'], ['0.2001', null]]);

    const events = queryWickRecordingExport(dbFile, { table: 'events', limit: 20 });
    const gtxRejects = events.items.filter(e => (e as { kind: string }).kind === 'quote_gtx_reject');
    assert.equal(gtxRejects.length, 1);
    const spikes = events.items.filter(e => (e as { kind: string }).kind === 'wick_spike') as { price: string; spreadBps: number; detail: { tradeCount: number; cooling: boolean } }[];
    assert.equal(spikes.length, 1);
    assert.equal(spikes[0]!.price, '0.1980');
    assert.equal(spikes[0]!.detail.tradeCount, 2);
    assert.equal(spikes[0]!.detail.cooling, true);
    assert.ok(Math.abs(spikes[0]!.spreadBps) >= 95, `expected ~100bps spike, got ${spikes[0]!.spreadBps}`);

    // Real Worker thread round-trip test
    const workerDir = tempDir();
    try {
      const wDbFile = recordingDbPath(workerDir);
      const wRec = new WickShadowRecorder({
        dbFile: wDbFile,
        sinkFactory: retentionMs => createWorkerRecordingSink(wDbFile, { retentionMs }),
      });
      await wRec.startSession({
        sessionId: 'wk-s-worker-1',
        reason: 'worker_smoke',
        configRevision: 2,
        config: DEFAULT_WICK_CONFIG,
      });
      const ts = Date.now();
      wRec.recordBinanceBook({
        symbol: 'PENGUUSDT', bid: '0.0111', ask: '0.0112', bidQty: '5000', askQty: '5000', mid: '0.01115', spreadBps: 9, eventTime: ts, receivedAt: ts, monoAt: ts,
      });
      wRec.recordEvent({ at: ts, symbol: 'PENGUUSDT', kind: 'quote_place', side: 'buy', tier: 1, refId: 'wk-c1-abc', price: '0.0110', qty: '10000' });
      wRec.flush(ts);
      await wRec.endSession('worker_close', ts + 50, 3_000);

      const summary = queryWickRecordingSummary(wDbFile, 24, ts + 100);
      assert.equal(summary.exists, true);
      assert.equal(summary.counts.sessions, 1);
      assert.equal(summary.counts.books, 1);
      assert.equal(summary.counts.events, 1);
      const sessions = queryWickRecordingSessions(wDbFile, 10);
      assert.equal(sessions.length, 1);
      assert.equal(sessions[0]!.endReason, 'worker_close');
    } finally {
      cleanDir(workerDir);
    }
  } finally {
    cleanDir(dir);
  }
});

// ----------------------------------------------------------------------------------------------------
// 3. Engine lifecycle, hard live isolation, full shadow cycle + shadow unwind order-detail fix
// ----------------------------------------------------------------------------------------------------

test('WickEngine live mode never creates recording DB; shadow mode auto-records full cycle and fixes shadow unwind order details', async () => {
  const dir = tempDir();
  const liveDir = tempDir();
  try {
    // Part A: Live mode hard isolation — NEVER creates aster-wick-recording.sqlite
    const liveWs = makeMockWsFactory();
    const liveDepth = { bid: '0.1999', ask: '0.2001' };
    const liveEngine = new WickEngine({
      dataDir: liveDir,
      asterAccountName: 'wick-live-test',
      asterAccountId: '0x1111111111111111111111111111111111111111',
      binanceSource: 'dedicated',
      binanceBinding: BINDING,
      aster: makeFakeAster(liveDepth),
      binance: makeFakeBinance(),
      l205Check: async () => ({ blocked: new Map() }),
      fetchImpl: makeFakeFetch(0.2000),
      wsFactory: liveWs.factory,
      asterWsFactory: liveWs.factory,
      isAsterStreamHealthy: () => true,
      recordingSinkFactory: retentionMs => createDirectRecordingSink(recordingDbPath(liveDir), { retentionMs }),
    });
    await liveEngine.initialize(new AbortController().signal);
    await liveEngine.start({ requestId: '10000000-0000-4000-8000-000000000001', mode: 'live', confirmLive: true }, 'sess-live');
    assert.equal(liveEngine.stateView().status, 'running');
    assert.equal(liveEngine.stateView().recording.active, false);
    assert.equal(existsSync(recordingDbPath(liveDir)), false, 'live mode must never create recording DB');
    await liveEngine.drain();

    // Part B: Shadow mode auto-recording + complete shadow fill -> hedge -> unwind -> order detail check
    const bnWs = makeMockWsFactory();
    const astWs = makeMockWsFactory();
    const depthRef = { bid: '0.1999', ask: '0.2001' };
    let nowMs = 1_700_001_000_000;
    const recFile = recordingDbPath(dir);

    const engine = new WickEngine({
      dataDir: dir,
      asterAccountName: 'wick-shadow-test',
      asterAccountId: '0x2222222222222222222222222222222222222222',
      binanceSource: 'dedicated',
      binanceBinding: BINDING,
      aster: makeFakeAster(depthRef),
      binance: makeFakeBinance(),
      l205Check: async () => ({ blocked: new Map() }),
      fetchImpl: makeFakeFetch(0.2000),
      wsFactory: bnWs.factory,
      asterWsFactory: astWs.factory,
      now: () => nowMs,
      recordingSinkFactory: retentionMs => createDirectRecordingSink(recFile, { retentionMs, now: () => nowMs, freeBytesOf: () => 50 * 1024 ** 3 }),
    });
    await engine.initialize(new AbortController().signal);
    await engine.start({ requestId: '20000000-0000-4000-8000-000000000001', mode: 'shadow' }, 'sess-shadow');
    assert.equal(engine.stateView().recording.active, true);
    assert.equal(existsSync(recFile), true);

    // Open sockets and feed fresh Binance & Aster books
    for (const s of bnWs.sockets) s.emit('open');
    for (const s of astWs.sockets) s.emit('open');

    const sendBn = (symbol: string, bid: string, ask: string) => {
      for (const s of bnWs.sockets) {
        s.emit('message', { data: JSON.stringify({ data: { s: symbol, b: bid, B: '50000', a: ask, A: '50000', T: nowMs } }) });
      }
    };
    const sendAstBook = (symbol: string, bid: string, ask: string) => {
      for (const s of astWs.sockets) {
        s.emit('message', { data: JSON.stringify({ stream: `${symbol.toLowerCase()}@bookTicker`, data: { s: symbol, b: bid, B: '20000', a: ask, A: '20000', T: nowMs } }) });
      }
    };
    const sendAstTrade = (symbol: string, price: string, qty: string, isBuyerMaker: boolean, id: number) => {
      for (const s of astWs.sockets) {
        s.emit('message', { data: JSON.stringify({ stream: `${symbol.toLowerCase()}@aggTrade`, data: { e: 'aggTrade', s: symbol, a: id, p: price, q: qty, T: nowMs, m: isBuyerMaker } }) });
      }
    };

    sendBn('BTCUSDT', '95000', '95001');
    sendBn('ALGOUSDT', '0.1999', '0.2001');
    sendAstBook('ALGOUSDT', '0.1999', '0.2001');

    // Run 1 engine tick to place shadow quotes and flush initial recording batch
    await (engine as unknown as { stepOnce(sig: AbortSignal): Promise<void> }).stepOnce(new AbortController().signal);
    const quotes = engine.stateView().activeQuotes;
    const buyT1 = quotes.find(q => q.symbol === 'ALGOUSDT' && q.side === 'buy' && q.tier === 1);
    assert.ok(buyT1?.price, 'expected ALGOUSDT buy T1 shadow quote');

    // Trigger shadow fill via Aster aggTrade crossing buy T1!
    nowMs += 2_000;
    sendBn('BTCUSDT', '95000', '95001');
    sendBn('ALGOUSDT', '0.1999', '0.2001');
    sendAstTrade('ALGOUSDT', buyT1!.price!, '25000', true, 777);

    // Wait briefly for async shadow hedger to settle position
    for (let i = 0; i < 20 && engine.store.listActivePositions('shadow').length === 0; i++) {
      await new Promise(r => setTimeout(r, 15));
    }
    const activePos = engine.store.listActivePositions('shadow');
    assert.equal(activePos.length, 1);
    assert.equal(activePos[0]!.status, 'hedged');
    const posId = activePos[0]!.id;

    // Now price reverted on Aster (depthRef is 0.1999/0.2001 vs binance 0.1999/0.2001 -> ~10bps <= exitTargetBps/captureRatio)
    nowMs += 3_000;
    sendBn('BTCUSDT', '95000', '95001');
    sendBn('ALGOUSDT', '0.1999', '0.2001');
    await (engine as unknown as { stepOnce(sig: AbortSignal): Promise<void> }).stepOnce(new AbortController().signal);

    // Verify shadow position closed AND order-detail reconciliation on BOTH Aster & Binance legs!
    const closedPos = engine.store.getPosition(posId);
    assert.equal(closedPos?.status, 'closed');

    const asterOrders = engine.positionOrdersView(posId, { leg: 'aster', after: null, limit: 20, mode: 'shadow' });
    const unwindAst = asterOrders.items.find(o => o.role === 'unwind');
    assert.ok(unwindAst, 'expected Aster shadow unwind order');
    assert.ok(unwindAst!.venueOrderId?.startsWith('shadow-wk-u0-'), `expected shadow venueOrderId, got ${unwindAst!.venueOrderId}`);
    assert.ok(unwindAst!.reportAt !== null, 'expected non-null reportAt on shadow unwind order');
    assert.equal(asterOrders.gaps.length, 0, `unexpected Aster order gaps: ${asterOrders.gaps.join('; ')}`);
    assert.ok(asterOrders.totals.every(t => t.matches), 'expected Aster leg totals to match');

    const binanceOrders = engine.positionOrdersView(posId, { leg: 'binance', after: null, limit: 20, mode: 'shadow' });
    const hedgeBn = binanceOrders.items.find(o => o.role === 'hedge');
    const unwindBn = binanceOrders.items.find(o => o.role === 'unwind');
    assert.ok(hedgeBn, 'expected Binance shadow hedge order');
    assert.ok(unwindBn, 'expected Binance shadow unwind order');
    assert.ok(unwindBn!.venueOrderId?.startsWith('shadow-wh-u1-'), `expected shadow Binance remoteId, got ${unwindBn!.venueOrderId}`);
    assert.ok(unwindBn!.reportAt !== null, 'expected non-null reportAt on Binance shadow unwind');
    assert.equal(binanceOrders.gaps.length, 0, `unexpected Binance order gaps: ${binanceOrders.gaps.join('; ')}`);
    assert.ok(binanceOrders.totals.every(t => t.matches), 'expected Binance leg totals to match');

    // Toggle recording off via saveConfig live, then back on, then stop
    const rev1 = engine.stateView().configRevision;
    await engine.saveConfig({
      requestId: '20000000-0000-4000-8000-000000000002',
      expectedRevision: rev1,
      config: { ...engine.stateView().config, shadowRecordingEnabled: false, shadowRecordingRetentionDays: 14 },
    }, 'sess-shadow');
    assert.equal(engine.stateView().recording.active, false);
    assert.equal(engine.stateView().recording.retentionDays, 14);

    const rev2 = engine.stateView().configRevision;
    await engine.saveConfig({
      requestId: '20000000-0000-4000-8000-000000000003',
      expectedRevision: rev2,
      config: { ...engine.stateView().config, shadowRecordingEnabled: true, shadowRecordingRetentionDays: 14 },
    }, 'sess-shadow');
    assert.equal(engine.stateView().recording.active, true);

    await engine.stop({ requestId: '20000000-0000-4000-8000-000000000004', expectedSessionId: engine.stateView().sessionId }, 'sess-shadow');
    assert.equal(engine.stateView().recording.active, false);

    // Verify all recorded tables
    const summary = engine.recordingSummaryView(24);
    assert.equal(summary.exists, true);
    assert.ok(summary.counts.sessions >= 2);
    assert.ok(summary.counts.scans >= 1);
    assert.ok(summary.counts.books >= 2);
    assert.ok(summary.counts.trades >= 1);
    assert.ok((summary.eventKinds.quote_place ?? 0) >= 1);
    assert.ok((summary.eventKinds.shadow_fill ?? 0) >= 1);
    assert.ok((summary.eventKinds.shadow_hedge ?? 0) >= 1);
    assert.ok((summary.eventKinds.shadow_unwind_trigger ?? 0) >= 1);
    assert.ok((summary.eventKinds.shadow_close ?? 0) >= 1);

    await engine.drain();

    // Part C: Cold-start auto-resume shadow restarts recording automatically
    const dirResume = tempDir();
    try {
      const resumeRecFile = recordingDbPath(dirResume);
      const e1 = new WickEngine({
        dataDir: dirResume,
        asterAccountName: 'wick-resume',
        asterAccountId: '0x3333333333333333333333333333333333333333',
        binanceSource: 'dedicated',
        binanceBinding: BINDING,
        aster: makeFakeAster(depthRef),
        binance: makeFakeBinance(),
        l205Check: async () => ({ blocked: new Map() }),
        fetchImpl: makeFakeFetch(0.2000),
        wsFactory: makeMockWsFactory().factory,
        asterWsFactory: makeMockWsFactory().factory,
        recordingSinkFactory: retentionMs => createDirectRecordingSink(resumeRecFile, { retentionMs }),
      });
      await e1.initialize(new AbortController().signal);
      await e1.start({ requestId: '30000000-0000-4000-8000-000000000001', mode: 'shadow' }, 's1');
      await e1.drain();

      const e2 = new WickEngine({
        dataDir: dirResume,
        asterAccountName: 'wick-resume',
        asterAccountId: '0x3333333333333333333333333333333333333333',
        binanceSource: 'dedicated',
        binanceBinding: BINDING,
        aster: makeFakeAster(depthRef),
        binance: makeFakeBinance(),
        l205Check: async () => ({ blocked: new Map() }),
        fetchImpl: makeFakeFetch(0.2000),
        wsFactory: makeMockWsFactory().factory,
        asterWsFactory: makeMockWsFactory().factory,
        recordingSinkFactory: retentionMs => createDirectRecordingSink(resumeRecFile, { retentionMs }),
      });
      await e2.initialize(new AbortController().signal);
      assert.equal(e2.stateView().status, 'shadow');
      assert.equal(e2.stateView().recording.active, true);
      await e2.drain();

      const sessions = queryWickRecordingSessions(resumeRecFile, 10);
      assert.ok(sessions.some(s => s.startReason === 'cold_start_resume'));
    } finally {
      cleanDir(dirResume);
    }
  } finally {
    cleanDir(dir);
    cleanDir(liveDir);
  }
});

// ----------------------------------------------------------------------------------------------------
// 4. HTTP routes: read-token 403, missing DB non-creation, keyset pagination, query validation
// ----------------------------------------------------------------------------------------------------

test('HTTP recording routes enforce session-only auth, avoid creating DB on read, validate params, and paginate cleanly', async () => {
  const dir = tempDir();
  try {
    const dbFile = recordingDbPath(dir);
    const engine = new WickEngine({
      dataDir: dir,
      asterAccountName: 'wick-http',
      asterAccountId: '0x4444444444444444444444444444444444444444',
      binanceSource: 'dedicated',
      binanceBinding: BINDING,
      aster: makeFakeAster({ bid: '0.1999', ask: '0.2001' }),
      binance: makeFakeBinance(),
      l205Check: async () => ({ blocked: new Map() }),
      fetchImpl: makeFakeFetch(0.2000),
      wsFactory: makeMockWsFactory().factory,
      asterWsFactory: makeMockWsFactory().factory,
    });
    const http = asterWickHttp(engine);
    const findRoute = (path: string) => http.routes.find(r => r.method === 'GET' && r.path === path)!;

    // 1. Read-only token must be rejected with 403
    for (const path of ['/api/aster-wick/recording/summary', '/api/aster-wick/recording/sessions', '/api/aster-wick/recording/export']) {
      await assert.rejects(
        async () => await findRoute(path).handle(makeGetReq(`http://127.0.0.1${path}?table=events`, 'read-token')),
        (err: unknown) => err instanceof ContractError && err.status === 403 && err.code === 'read_token_forbidden',
      );
    }

    // 2. Session read when DB does not exist returns empty WITHOUT creating file
    const emptySummary = asJson(await findRoute('/api/aster-wick/recording/summary').handle(
      makeGetReq('http://127.0.0.1/api/aster-wick/recording/summary?hours=24', 'session'),
    ));
    assert.equal(emptySummary.status, 200);
    assert.equal((emptySummary.body as { exists: boolean }).exists, false);
    assert.equal(existsSync(dbFile), false, 'read route must not create recording DB');

    // 3. Query validation
    assert.throws(() => parseWickRecordingExportQuery(new URLSearchParams('table=invalid')), ContractError);
    assert.throws(() => parseWickRecordingExportQuery(new URLSearchParams('table=books&symbol=ALGOUSDT')), ContractError);
    assert.throws(() => parseWickRecordingExportQuery(new URLSearchParams('table=trades')), ContractError);
    assert.throws(() => parseWickRecordingExportQuery(new URLSearchParams('table=events&limit=99999')), ContractError);
    assert.throws(() => parseWickRecordingExportQuery(new URLSearchParams('table=events&from=200&to=100')), ContractError);
    assert.throws(() => parseWickRecordingExportQuery(new URLSearchParams('table=events&after=abc')), ContractError);

    // 4. Keyset pagination without duplicates or gaps
    const store = openWickRecordingStore(dbFile);
    const writer = createWickRecordingWriter(store, { freeBytesOf: () => 50 * 1024 ** 3 });
    const baseAt = 1_700_002_000_000;
    writer.writeBatch({
      batchId: 1,
      sessions: [],
      books: [],
      trades: [],
      scans: [],
      events: Array.from({ length: 5 }, (_, i) => ({
        at: baseAt + i * 100,
        sessionId: 'wk-s-p',
        symbol: 'ALGOUSDT',
        kind: 'quote_place' as const,
        side: 'buy' as const,
        tier: 1,
        refId: `o-${i + 1}`,
        price: '0.198',
        qty: '100',
        anchorPrice: '0.200',
        targetBps: 80,
        basisBps: 0,
        spreadBps: null,
        mom1sBps: null,
        mom5sBps: null,
        btc60sBps: null,
        detailJson: null,
      })),
    });
    store.close();

    const collected: string[] = [];
    let after: string | null = null;
    for (let page = 0; page < 5; page++) {
      const qs = new URLSearchParams({ table: 'events', limit: '2' });
      if (after) qs.set('after', after);
      const res = asJson(await findRoute('/api/aster-wick/recording/export').handle(
        makeGetReq(`http://127.0.0.1/api/aster-wick/recording/export?${qs.toString()}`, 'session'),
      ));
      assert.equal(res.status, 200);
      const body = res.body as { items: { refId: string }[]; nextAfter: string | null };
      collected.push(...body.items.map(i => i.refId));
      after = body.nextAfter;
      if (!after) break;
    }
    assert.deepEqual(collected, ['o-1', 'o-2', 'o-3', 'o-4', 'o-5']);

    await engine.drain();
  } finally {
    cleanDir(dir);
  }
});

// ----------------------------------------------------------------------------------------------------
// 5. Config normalization backward compatibility & frontend form/export helpers
// ----------------------------------------------------------------------------------------------------

test('config normalization and frontend form helpers validate shadow recording fields', () => {
  // Old config without shadowRecording* fields defaults safely
  const compat = normalizeWickConfig({ maxSymbols: 12 }, DEFAULT_WICK_CONFIG);
  assert.equal(compat.shadowRecordingEnabled, true);
  assert.equal(compat.shadowRecordingRetentionDays, 7);

  const updated = normalizeWickConfig({ shadowRecordingEnabled: false, shadowRecordingRetentionDays: 30 }, DEFAULT_WICK_CONFIG);
  assert.equal(updated.shadowRecordingEnabled, false);
  assert.equal(updated.shadowRecordingRetentionDays, 30);
  assert.throws(() => normalizeWickConfig({ shadowRecordingRetentionDays: 99 }, DEFAULT_WICK_CONFIG), ContractError);
  assert.throws(() => normalizeWickConfig({ shadowRecordingRetentionDays: 0 }, DEFAULT_WICK_CONFIG), ContractError);

  const draft = configToDraft(DEFAULT_WICK_CONFIG);
  assert.equal(draft.shadowRecordingEnabled, true);
  assert.equal(draft.shadowRecordingRetentionDays, '7');

  const ok = validateDraft({ ...draft, shadowRecordingEnabled: false, shadowRecordingRetentionDays: '14' }, DEFAULT_WICK_CONFIG);
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.equal(ok.config.shadowRecordingEnabled, false);
    assert.equal(ok.config.shadowRecordingRetentionDays, 14);
  }

  const badZero = validateDraft({ ...draft, shadowRecordingRetentionDays: '0' }, DEFAULT_WICK_CONFIG);
  assert.equal(badZero.ok, false);
  const badFloat = validateDraft({ ...draft, shadowRecordingRetentionDays: '7.5' }, DEFAULT_WICK_CONFIG);
  assert.equal(badFloat.ok, false);
  const badHigh = validateDraft({ ...draft, shadowRecordingRetentionDays: '31' }, DEFAULT_WICK_CONFIG);
  assert.equal(badHigh.ok, false);

  assert.equal(formatBytes(null), '—');
  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(1536), '1.5 KB');
  assert.equal(formatBytes(2.5 * 1024 ** 2), '2.5 MB');
  assert.equal(formatBytes(1.25 * 1024 ** 3), '1.25 GB');

  assert.equal(
    recordingExportUrl('events', 1_700_000_000_000, '42', 500),
    '/api/aster-wick/recording/export?table=events&from=1700000000000&limit=500&after=42',
  );
  assert.equal(itemsToJsonl([{ a: 1 }, { b: 'x' }]), '{"a":1}\n{"b":"x"}\n');
  assert.equal(itemsToJsonl([]), '');
});

// Keep imported constants verified
test('recording store key precision constant matches L214 spec', () => {
  assert.equal(WICK_RECORDING_SEQ_PER_MS, 1_000);
});

// ----------------------------------------------------------------------------------------------------
// 6. Review-hardening failure-path regression tests (P1/P2/P3)
// ----------------------------------------------------------------------------------------------------

test('real SQLite full -> prune -> incremental vacuum recovers without bytesOf mock, closes stale sessions, and validates export bounds', () => {
  const dir = tempDir();
  try {
    const dbFile = recordingDbPath(dir);
    const store = openWickRecordingStore(dbFile);
    let nowMs = 1_700_000_000_000;
    // Use real SQLite page_count/freelist_count + WAL accounting (NO bytesOf mock!)
    const writer = createWickRecordingWriter(store, {
      retentionMs: WICK_RECORDING_DAY_MS,
      maxBytes: 180_000,
      minFreeBytes: 1,
      freeBytesOf: () => 10_000_000_000,
      now: () => nowMs,
    });

    // Open a session that will be left unclosed (simulating crash)
    const startAck = writer.writeBatch({
      batchId: 1,
      sessions: [{ op: 'start', sessionId: 'wk-crash', at: nowMs, reason: 'shadow_start', configRevision: 1, configJson: '{}' }],
      books: [],
      trades: [],
      scans: [],
      events: [],
    });
    assert.equal(startAck.ok, true);

    // Fill real SQLite pages past maxBytes (180 KB)
    let batchId = 2;
    let hitFull = false;
    for (let round = 0; round < 20; round++) {
      const books = Array.from({ length: 400 }, (_, i) => ({
        venue: (i % 2) as 0 | 1,
        symbol: 'ALGOUSDT',
        recvMs: nowMs + round * 1000 + i,
        srcMs: nowMs + round * 1000 + i,
        bid: '0.19991234',
        ask: '0.20015678',
        bidQty: '12345.6789',
        askQty: '23456.7891',
      }));
      const ack = writer.writeBatch({ batchId: batchId++, sessions: [], books, trades: [], scans: [], events: [] });
      if (ack.full) {
        hitFull = true;
        break;
      }
    }
    assert.equal(hitFull, true, 'real SQLite usage must hit maxBytes');

    // Session start metadata still succeeds under full=true and closes orphaned session as 'interrupted'
    const metaAck = writer.writeBatch({
      batchId: batchId++,
      sessions: [{ op: 'start', sessionId: 'wk-after-crash', at: nowMs + 50_000, reason: 'auto_resume', configRevision: 1, configJson: '{}' }],
      books: [],
      trades: [],
      scans: [],
      events: [],
    });
    assert.equal(metaAck.ok, true);
    assert.equal(metaAck.full, true);

    // Verify orphaned session was immediately closed with endReason='interrupted' before retention pruning removes it
    const beforePruneSessions = queryWickRecordingSessions(dbFile, 10);
    const crashed = beforePruneSessions.find(s => s.sessionId === 'wk-crash');
    assert.ok(crashed);
    assert.equal(crashed.endReason, 'interrupted');
    assert.notEqual(crashed.endedAt, null);

    // Advance past retention and run maintain() — real freelist + incremental_vacuum + WAL truncate must clear full
    nowMs += 2 * WICK_RECORDING_DAY_MS;
    const st = writer.maintain(nowMs);
    assert.ok(st.pruned > 0);
    assert.equal(st.full, false, 'real SQLite in-use bytes must recover from full after prune');

    const sampleSnap: UniverseSnapshot = {
      scannedAt: nowMs,
      active: [{
        symbol: 'ALGOUSDT', baseAsset: 'ALGO', tier: 'A' as const, score: 85,
        asterVol24hUsd: 5_000_000, binanceVol24hUsd: 50_000_000,
        asterDepth50BpsUsd: 50_000, binanceDepth50BpsUsd: 200_000,
        binanceSlipBps: 2, asterMid: '0.2005', binanceMid: '0.2005',
        liveBasisBps: 0, emaBasisBps: 0,
        asterFundingRatePct: 0.01, binanceFundingRatePct: 0.01,
        nextFundingTime: nowMs + 3_600_000, basisPaused: false, fundingPaused: false,
        momentumCoolingUntil: null,
        rules: {
          symbol: 'ALGOUSDT', baseAsset: 'ALGO',
          asterTickSize: '0.0001', asterQtyStep: '1', asterMinQty: '1', asterMaxQty: '1000000', asterMinNotional: '5',
          asterPercentUp: '1.1', asterPercentDown: '0.9',
          binanceTickSize: '0.0001', binanceQtyStep: '1', binanceMinQty: '1', binanceMaxQty: '1000000', binanceMaxMarketQty: '1000000',
          binanceMinNotional: '5', commonQtyStep: '1',
        },
      }],
      excluded: [{ symbol: 'BADUSDT', category: 'volume', reason: '成交量不足' }],
      l205BlockedSymbols: [],
      error: null,
    };
    const postRecover = writer.writeBatch({
      batchId: batchId++,
      sessions: [],
      books: [{ venue: 0, symbol: 'ALGOUSDT', recvMs: nowMs, srcMs: nowMs, bid: '0.20', ask: '0.21', bidQty: '10', askQty: '10' }],
      trades: [],
      scans: [{ sessionId: 'wk-after-crash', snapshot: sampleSnap }],
      events: [],
    });
    assert.equal(postRecover.ok, true);
    assert.equal(postRecover.full, false);
    store.close();

    // Closed expired session 'wk-crash' must now be pruned by maintain()
    const afterPruneSessions = queryWickRecordingSessions(dbFile, 10);
    assert.equal(afterPruneSessions.some(s => s.sessionId === 'wk-crash'), false);

    // Verify export bounds: from/to overflow rejected; scans max limit capped at 200 and batched query returns items
    assert.throws(() => parseWickRecordingExportQuery(new URLSearchParams('table=books&symbol=ALGOUSDT&venue=aster&from=9007199254740000')), ContractError);
    assert.throws(() => parseWickRecordingExportQuery(new URLSearchParams('table=scans&limit=201')), ContractError);
    const scansParsed = parseWickRecordingExportQuery(new URLSearchParams('table=scans'));
    assert.equal(scansParsed.limit, 200);
    const scansRes = queryWickRecordingExport(dbFile, scansParsed);
    assert.equal(scansRes.items.length, 1);
    assert.equal(((scansRes.items[0] as { items: unknown[] }).items).length, 2);
  } finally {
    cleanDir(dir);
  }
});

test('WS outage >60s suppresses stale keyframes and preserves L214 gap; syncSymbols stops keyframes for unsubscribed symbols', async () => {
  const dir = tempDir();
  try {
    const dbFile = recordingDbPath(dir);
    let nowMs = 1_700_000_000_000;
    const rec = new WickShadowRecorder({
      dbFile,
      now: () => nowMs,
      sinkFactory: ret => createDirectRecordingSink(dbFile, { retentionMs: ret, now: () => nowMs }),
    });
    await rec.startSession({ sessionId: 'wk-outage', reason: 'shadow_start', configRevision: 1, config: DEFAULT_WICK_CONFIG, at: nowMs });

    // Record initial books for ALGOUSDT and DOGEUSDT on Aster
    rec.recordAsterBook({ symbol: 'ALGOUSDT', bid: '0.200', ask: '0.201', mid: '0.2005', bidQty: '10', askQty: '10', updateId: 1, eventTime: nowMs, receivedAt: nowMs, monoAt: 1 }, null, 0);
    rec.recordAsterBook({ symbol: 'DOGEUSDT', bid: '0.100', ask: '0.101', mid: '0.1005', bidQty: '10', askQty: '10', updateId: 1, eventTime: nowMs, receivedAt: nowMs, monoAt: 1 }, null, 0);
    rec.flush(nowMs);

    // Mark Aster WS outage and advance > 2 * keyframe interval without any live tick
    rec.markOutage('aster', 'ws_disconnected', nowMs + 1_000);
    nowMs += WICK_REC_KEYFRAME_MS + 5_000;
    rec.flush(nowMs);
    nowMs += WICK_REC_KEYFRAME_MS + 5_000;
    rec.flush(nowMs);

    // Unsubscribe DOGEUSDT via syncSymbols before recovery
    rec.syncSymbols(['ALGOUSDT']);

    // First real tick after outage arrives for ALGOUSDT
    nowMs += 2_000;
    rec.recordAsterBook({ symbol: 'ALGOUSDT', bid: '0.205', ask: '0.206', mid: '0.2055', bidQty: '12', askQty: '12', updateId: 2, eventTime: nowMs, receivedAt: nowMs, monoAt: 2 }, null, 0);
    rec.flush(nowMs);

    // Advance past another keyframe interval: ALGOUSDT gets 1 keyframe, DOGEUSDT gets 0
    nowMs += WICK_REC_KEYFRAME_MS + 1_000;
    rec.flush(nowMs);

    await rec.endSession('stop', nowMs + 100);

    const algoBooks = queryWickRecordingExport(dbFile, { table: 'books', symbol: 'ALGOUSDT', venue: 'aster', limit: 100 }).items as { bid: string | null; gap: boolean }[];
    // Expected: [initial 0.200, gap(null), recovery 0.205, keyframe 0.205] — NO stale 0.200 keyframes during outage!
    assert.equal(algoBooks.length, 4);
    assert.equal(algoBooks[0]?.bid, '0.200');
    assert.equal(algoBooks[1]?.gap, true);
    assert.equal(algoBooks[2]?.bid, '0.205');
    assert.equal(algoBooks[3]?.bid, '0.205');

    const dogeBooks = queryWickRecordingExport(dbFile, { table: 'books', symbol: 'DOGEUSDT', venue: 'aster', limit: 100 }).items as { bid: string | null; gap: boolean }[];
    // Expected: only the single initial row, zero keyframes after outage/unsubscribe
    assert.equal(dogeBooks.length, 1);
    assert.equal(dogeBooks[0]?.bid, '0.100');
  } finally {
    cleanDir(dir);
  }
});

test('in-flight batch failure retroactively tags already-buffered pending rows with L214 gapBefore and new session resets counters', async () => {
  const dir = tempDir();
  try {
    const dbFile = recordingDbPath(dir);
    let nowMs = 1_700_000_000_000;
    const store = openWickRecordingStore(dbFile);
    const writer = createWickRecordingWriter(store, { retentionMs: WICK_RECORDING_DAY_MS, now: () => nowMs });
    let holdNext = false;
    const heldAcks: (() => void)[] = [];
    const rec = new WickShadowRecorder({
      dbFile,
      now: () => nowMs,
      sinkFactory: () => handlers => ({
        post(batch) {
          if (holdNext) {
            holdNext = false;
            heldAcks.push(() => handlers.ack({
              batchId: batch.batchId,
              ok: false,
              written: { books: 0, trades: 0, events: 0, scans: 0 },
              dropped: batch.books.length + batch.trades.length,
              bytes: 0,
              freeBytes: null,
              full: false,
              at: nowMs,
              error: 'simulated_write_error',
            }));
            return true;
          }
          handlers.ack(writer.writeBatch(batch));
          return true;
        },
        setRetentionMs() {},
        async close() {},
      }),
    });

    await rec.startSession({ sessionId: 'wk-s1', reason: 'shadow_start', configRevision: 1, config: DEFAULT_WICK_CONFIG, at: nowMs });
    // Batch 1 commits initial book + trade
    rec.recordAsterBook({ symbol: 'ALGOUSDT', bid: '0.200', ask: '0.201', mid: '0.2005', bidQty: '10', askQty: '10', updateId: 1, eventTime: nowMs, receivedAt: nowMs, monoAt: 1 }, null, 0);
    rec.recordAsterTrade({ symbol: 'ALGOUSDT', aggTradeId: 1, price: '0.2005', qty: '5', isBuyerMaker: false, tradeTime: nowMs, receivedAt: nowMs, monoAt: 1 }, null, 0);
    // Books leave the sampling queue once they are older than the finalize lag
    nowMs += 2_500;
    rec.flush(nowMs);
    assert.equal(rec.status().written.books, 1);

    // Batch 2 goes in-flight and will fail
    holdNext = true;
    nowMs += 100;
    rec.recordAsterBook({ symbol: 'ALGOUSDT', bid: '0.202', ask: '0.203', mid: '0.2025', bidQty: '10', askQty: '10', updateId: 2, eventTime: nowMs, receivedAt: nowMs, monoAt: 2 }, null, 0);
    rec.recordAsterTrade({ symbol: 'ALGOUSDT', aggTradeId: 2, price: '0.2025', qty: '5', isBuyerMaker: false, tradeTime: nowMs, receivedAt: nowMs, monoAt: 2 }, null, 0);
    nowMs += 2_500;
    rec.flush(nowMs);

    // While Batch 2 is STILL in-flight, Batch 3 ticks arrive into pendingBooks/pendingTrades without gapBefore
    nowMs += 100;
    rec.recordAsterBook({ symbol: 'ALGOUSDT', bid: '0.204', ask: '0.205', mid: '0.2045', bidQty: '10', askQty: '10', updateId: 3, eventTime: nowMs, receivedAt: nowMs, monoAt: 3 }, null, 0);
    rec.recordAsterTrade({ symbol: 'ALGOUSDT', aggTradeId: 3, price: '0.2045', qty: '5', isBuyerMaker: false, tradeTime: nowMs, receivedAt: nowMs, monoAt: 3 }, null, 0);
    // Sampling moves the book into the pending batch, which cannot be posted while Batch 2 is in flight
    nowMs += 2_500;
    rec.flush(nowMs);

    // Now Batch 2 fails -> must retroactively mark pending Batch 3 first rows with gapBefore: true
    assert.equal(heldAcks.length, 1);
    heldAcks[0]!();

    // Flush Batch 3
    nowMs += 100;
    rec.flush(nowMs);
    assert.ok(rec.status().dropped >= 2);

    // Starting a new session resets per-session written & dropped counters (P3-1)
    await rec.startSession({ sessionId: 'wk-s2', reason: 'shadow_start', configRevision: 1, config: DEFAULT_WICK_CONFIG, at: nowMs + 100 });
    assert.equal(rec.status().written.books, 0);
    assert.equal(rec.status().dropped, 0);

    // Stale queued startSession cancelled immediately by endSession (transitionEpoch)
    const staleStart = rec.startSession({ sessionId: 'wk-s3', reason: 'shadow_start', configRevision: 1, config: DEFAULT_WICK_CONFIG, at: nowMs + 200 });
    const stopAfter = rec.endSession('stop', nowMs + 201);
    await Promise.all([staleStart, stopAfter]);
    assert.equal(rec.isActive(), false);
    store.close();

    const books = queryWickRecordingExport(dbFile, { table: 'books', symbol: 'ALGOUSDT', venue: 'aster', limit: 20 }).items as { bid: string | null; gap: boolean }[];
    assert.deepEqual(books.map(b => (b.gap ? 'GAP' : b.bid)), ['0.200', 'GAP', '0.204']);

    const trades = queryWickRecordingExport(dbFile, { table: 'trades', symbol: 'ALGOUSDT', limit: 20 }).items as { price: string | null; gap: boolean }[];
    assert.deepEqual(trades.map(t => (t.gap ? 'GAP' : t.price)), ['0.2005', 'GAP', '0.2045']);
  } finally {
    cleanDir(dir);
  }
});

test('worker recording sink enforces 30s crash respawn backoff and close() timeout terminate()', async () => {
  let nowMs = 1_700_000_000_000;
  let spawnCount = 0;
  let terminatedCount = 0;
  const lostReasons: string[] = [];

  class FakeWorker extends EventEmitter {
    postMessage(_msg: unknown): void {}
    async terminate(): Promise<number> {
      terminatedCount++;
      this.emit('exit', 1);
      return 1;
    }
  }
  const workers: FakeWorker[] = [];

  const factory = createWorkerRecordingSink('/tmp/unused.sqlite', {
    now: () => nowMs,
    spawnWorker: () => {
      spawnCount++;
      const w = new FakeWorker();
      workers.push(w);
      return w as unknown as Worker;
    },
  });
  const sink = factory({
    ack() {},
    storage() {},
    lost(reason) { lostReasons.push(reason); },
    log() {},
  });

  const dummyBatch = { batchId: 1, sessions: [], books: [], trades: [], scans: [], events: [] };
  assert.equal(sink.post(dummyBatch), true);
  assert.equal(spawnCount, 1);

  // Crash worker -> triggers lost and 30s backoff
  workers[0]!.emit('exit', 1);
  assert.equal(lostReasons.length, 1);

  // Within 30s cooldown: post returns false without respawning
  nowMs += 15_000;
  assert.equal(sink.post(dummyBatch), false);
  assert.equal(spawnCount, 1);

  // After 30s cooldown: respawns cleanly
  nowMs += 16_000;
  assert.equal(sink.post(dummyBatch), true);
  assert.equal(spawnCount, 2);

  // close(60ms) when worker ignores 'close' message must force terminate()
  await sink.close(60);
  assert.equal(terminatedCount, 1);
});

test('shadow unwind handles zero binanceQty and re-entrant partially-closed unwinding without duplicating orders or hedges', async () => {
  const dir = tempDir();
  try {
    const store = openWickStore(dir);
    const nowMs = 1_700_000_000_000;
    const binWsFactory = makeMockWsFactory();
    const liveFeed = new BinanceBookFeed({
      now: () => nowMs,
      monoNow: () => nowMs,
      wsFactory: binWsFactory.factory,
    });
    liveFeed.setSymbols(['ALGOUSDT']);
    liveFeed.start();
    const binWs = binWsFactory.sockets[0]!;
    binWs.emit('open');
    binWs.emit('message', {
      data: JSON.stringify({
        stream: 'algousdt@bookTicker',
        data: { s: 'ALGOUSDT', b: '0.2000', a: '0.2002', B: '1000', A: '1000', E: nowMs },
      }),
    });

    const sim = createSimulatedVenues(() => nowMs);
    const asterStub = makeFakeAster({ bid: '0.2000', ask: '0.2002' });
    const hedger = new WickHedger({
      binance: sim.binance,
      binanceBinding: BINDING,
      feed: liveFeed,
      store,
      getRules: () => undefined,
      onHaltRequired: () => undefined,
      onAlert: () => undefined,
      now: () => nowMs,
    });
    const unwinder = new WickUnwinder({
      asterAccountId: '0x1111111111111111111111111111111111111111',
      aster: asterStub,
      binance: sim.binance,
      hedger,
      feed: liveFeed,
      store,
      getUniverseEntry: () => undefined,
      onHaltRequired: () => undefined,
      onAlert: () => undefined,
      now: () => nowMs,
    });

    // Case A: zero binanceQty shadow position
    store.upsertPosition({
      id: 'pos-zero-bin',
      mode: 'shadow',
      symbol: 'ALGOUSDT',
      direction: 'long_aster',
      status: 'hedged',
      openedAt: nowMs - 10_000,
      hedgedAt: nowMs - 10_000,
      unwindingAt: null,
      closedAt: null,
      asterQty: '100',
      asterAvgPrice: '0.1950',
      asterNotional: '19.5',
      binanceQty: '0',
      binanceAvgPrice: null,
      binanceNotional: '0',
      asterClosedQty: '0',
      asterCloseAvgPrice: null,
      asterCloseNotional: '0',
      binanceClosedQty: '0',
      binanceCloseAvgPrice: null,
      binanceCloseNotional: '0',
      residualQty: '0',
      entrySpreadBps: 250,
      exitSpreadBps: null,
      realizedPnlUsd: null,
      feesUsd: null,
      netPnlUsd: null,
      attentionReason: null,
      updatedAt: nowMs - 10_000,
    });
    store.upsertOrder({
      clientOrderId: 'wk-c1-zero',
      exchangeOrderId: 'shadow-wk-c1-zero',
      mode: 'shadow',
      symbol: 'ALGOUSDT',
      role: 'catch',
      orderType: 'GTX',
      tier: 1,
      side: 'buy',
      price: '0.1950',
      qty: '100',
      filledQty: '100',
      accountedQty: '100',
      accountedNotional: '19.5',
      avgPrice: '0.1950',
      anchorPrice: '0.2000',
      targetBps: 80,
      status: 'filled',
      statusAt: nowMs - 10_000,
      reportAt: nowMs - 10_000,
      accountedAt: nowMs - 10_000,
      positionId: 'pos-zero-bin',
      createdAt: nowMs - 10_000,
      updatedAt: nowMs - 10_000,
      closedAt: nowMs - 10_000,
    });

    await unwinder.forceUnwind('pos-zero-bin', DEFAULT_WICK_CONFIG, new AbortController().signal);
    const posA = store.getPosition('pos-zero-bin');
    // Zero Binance leg lacks Binance price evidence so pnlForPosition escalates to 'attention',
    // while Aster unwind order is recorded cleanly and NO bogus zero-qty Binance unwind hedge is inserted.
    assert.equal(posA?.status, 'attention');
    assert.equal(posA?.asterClosedQty, '100');
    assert.equal(posA?.binanceClosedQty, '0');
    const asterOrdersA = store.listOrdersForPosition('pos-zero-bin').filter(o => o.role === 'unwind');
    assert.equal(asterOrdersA.length, 1);
    assert.ok(asterOrdersA[0]!.exchangeOrderId?.startsWith('shadow-'));
    assert.equal(store.listHedgesForPosition('pos-zero-bin').length, 0);

    // Case B: re-entrant partially-closed unwinding shadow position (100 of 200 already closed on both legs; remaining $20 >= $15 dust threshold)
    store.upsertPosition({
      id: 'pos-partial',
      mode: 'shadow',
      symbol: 'ALGOUSDT',
      direction: 'long_aster',
      status: 'unwinding',
      openedAt: nowMs - 20_000,
      hedgedAt: nowMs - 20_000,
      unwindingAt: nowMs - 5_000,
      closedAt: null,
      asterQty: '200',
      asterAvgPrice: '0.1950',
      asterNotional: '39',
      binanceQty: '200',
      binanceAvgPrice: '0.2000',
      binanceNotional: '40',
      asterClosedQty: '100',
      asterCloseAvgPrice: '0.2000',
      asterCloseNotional: '20',
      binanceClosedQty: '100',
      binanceCloseAvgPrice: '0.2002',
      binanceCloseNotional: '20.02',
      residualQty: '0',
      entrySpreadBps: 250,
      exitSpreadBps: null,
      realizedPnlUsd: null,
      feesUsd: null,
      netPnlUsd: null,
      attentionReason: null,
      updatedAt: nowMs - 5_000,
    });
    store.upsertOrder({
      clientOrderId: 'wk-c1-part',
      exchangeOrderId: 'shadow-wk-c1-part',
      mode: 'shadow',
      symbol: 'ALGOUSDT',
      role: 'catch',
      orderType: 'GTX',
      tier: 1,
      side: 'buy',
      price: '0.1950',
      qty: '200',
      filledQty: '200',
      accountedQty: '200',
      accountedNotional: '39',
      avgPrice: '0.1950',
      anchorPrice: '0.2000',
      targetBps: 80,
      status: 'filled',
      statusAt: nowMs - 20_000,
      reportAt: nowMs - 20_000,
      accountedAt: nowMs - 20_000,
      positionId: 'pos-partial',
      createdAt: nowMs - 20_000,
      updatedAt: nowMs - 20_000,
      closedAt: nowMs - 20_000,
    });
    store.upsertOrder({
      clientOrderId: 'wk-u0-prev100',
      exchangeOrderId: 'shadow-wk-u0-prev100',
      mode: 'shadow',
      symbol: 'ALGOUSDT',
      role: 'unwind',
      orderType: 'GTX',
      tier: 0,
      side: 'sell',
      price: '0.2000',
      qty: '100',
      filledQty: '100',
      accountedQty: '100',
      accountedNotional: '20',
      avgPrice: '0.2000',
      anchorPrice: '0.2000',
      targetBps: 0,
      status: 'filled',
      statusAt: nowMs - 5_000,
      reportAt: nowMs - 5_000,
      accountedAt: nowMs - 5_000,
      positionId: 'pos-partial',
      createdAt: nowMs - 5_000,
      updatedAt: nowMs - 5_000,
      closedAt: nowMs - 5_000,
    });
    store.insertHedge({
      clientOrderId: 'wh-h1-part',
      positionId: 'pos-partial',
      mode: 'shadow',
      role: 'hedge',
      attempt: 1,
      symbol: 'ALGOUSDT',
      side: 'sell',
      orderType: 'LIMIT_IOC',
      limitPrice: '0.2000',
      qty: '200',
      filledQty: '200',
      accountedNotional: '40',
      avgPrice: '0.2000',
      feeUsd: '0.0160',
      status: 'filled',
      remoteId: 'shadow-wh-h1-part',
      sentAt: nowMs - 20_000,
      ackAt: nowMs - 20_000,
      fillTriggerAt: nowMs - 20_000,
      error: null,
    });
    store.insertHedge({
      clientOrderId: 'wh-u1-prev100',
      positionId: 'pos-partial',
      mode: 'shadow',
      role: 'unwind',
      attempt: 1,
      symbol: 'ALGOUSDT',
      side: 'buy',
      orderType: 'LIMIT_IOC',
      limitPrice: '0.2002',
      qty: '100',
      filledQty: '100',
      accountedNotional: '20.02',
      avgPrice: '0.2002',
      feeUsd: '0.0080',
      status: 'filled',
      remoteId: 'shadow-wh-u1-prev100',
      sentAt: nowMs - 5_000,
      ackAt: nowMs - 5_000,
      fillTriggerAt: nowMs - 5_000,
      error: null,
    });

    await unwinder.forceUnwind('pos-partial', DEFAULT_WICK_CONFIG, new AbortController().signal);
    const posB = store.getPosition('pos-partial');
    assert.equal(posB?.status, 'closed');
    assert.equal(posB?.asterClosedQty, '200');
    assert.equal(posB?.binanceClosedQty, '200');
    // Must only insert delta (100), never full 200 again
    const unwindOrdersB = store.listOrdersForPosition('pos-partial').filter(o => o.role === 'unwind');
    assert.equal(unwindOrdersB.length, 2);
    assert.equal(unwindOrdersB.find(o => o.clientOrderId !== 'wk-u0-prev100')?.filledQty, '100');
    const unwindHedgesB = store.listHedgesForPosition('pos-partial').filter(h => h.role === 'unwind');
    assert.equal(unwindHedgesB.length, 2);
    assert.equal(unwindHedgesB.find(h => h.clientOrderId !== 'wh-u1-prev100')?.filledQty, '100');
    const asterViewB = positionOrdersView(store, 'pos-partial', { leg: 'aster', after: null, limit: 20, mode: 'shadow' });
    const binViewB = positionOrdersView(store, 'pos-partial', { leg: 'binance', after: null, limit: 20, mode: 'shadow' });
    assert.equal(asterViewB.totals.every(t => t.matches), true);
    assert.equal(binViewB.totals.every(t => t.matches), true);
    assert.deepEqual(asterViewB.gaps, []);
    assert.deepEqual(binViewB.gaps, []);

    liveFeed.stop();
    store.close();
  } finally {
    cleanDir(dir);
  }
});
