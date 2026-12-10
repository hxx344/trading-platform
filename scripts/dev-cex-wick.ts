// CEX 接针页（#/cex-wick，docs/cex-wick.md）本地替身预览：零外网、零真实密钥，预置 Gate + Bitget 选币池、挂单网、在途/待核对/历史仓位与录制样本。
//   pnpm build:web; node scripts/dev-cex-wick.ts [--port 4739] [--setup]
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import type { AccountBinding } from '../src/contracts.ts';
import { createExecutor } from '../src/executor.ts';
import { runExecutor } from '../src/runtime.ts';
import { openCexWick } from '../src/service/cex-wick.ts';
import { createSimulatedVenues, SIM_ACCOUNTS } from '../src/simulation.ts';
import { openStore } from '../src/store.ts';
import { loadWebApp } from '../src/web-assets.ts';
import type { WsLike } from '../src/cex-wick/binance-feed.ts';
import { cexWickHttp, cexWickTradeRequests } from '../src/cex-wick/http.ts';
import { createWickRecordingWriter, openWickRecordingStore, WICK_RECORDING_DB_NAME } from '../src/cex-wick/recording-store.ts';
import {
  credentialsToWickAccount,
  writeCredentials,
  writeLastAccount,
  type CexWickStoredCredentials,
} from '../src/cex-wick/setup.ts';
import { openWickStore } from '../src/cex-wick/store.ts';
import type {
  CatchVenueAdapter,
  CatchVenueFeed,
  CatchVenuePrivateStream,
  CatchVenueId,
  VenueBookTick,
  VenueContractSummary,
  VenueOpenOrderSummary,
  VenueOrderReport,
  VenuePremiumIndex,
  VenueTicker24h,
  VenueTrade,
} from '../src/cex-wick/venues/types.ts';
import { demoHttp } from './demo-http.ts';

const { values } = parseArgs({
  options: {
    port: { type: 'string', default: '4739' },
    setup: { type: 'boolean', default: false },
  },
});
const port = Number(values.port);
if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('--port 无效');
const setupMode = values.setup === true;

const app = loadWebApp();
const dir = mkdtempSync(join(tmpdir(), 'tp-dev-cex-wick-'));
const now = Date.now();

const previewSymbols = [
  { symbol: 'WIFUSDT', base: 'WIF', price: '1.8520', step: '1', tick: '0.0001', volGate: 4_800_000, volBg: 6_200_000, volBn: 95_000_000, rate: '0.0001' },
  { symbol: 'BONKUSDT', base: 'BONK', price: '0.02850', step: '100', tick: '0.00001', volGate: 3_100_000, volBg: 2_900_000, volBn: 62_000_000, rate: '0.00015' },
  { symbol: 'POPCATUSDT', base: 'POPCAT', price: '0.6420', step: '1', tick: '0.0001', volGate: 1_900_000, volBg: 2_400_000, volBn: 34_000_000, rate: '0.00008' },
  { symbol: 'PENGUUSDT', base: 'PENGU', price: '0.01940', step: '10', tick: '0.00001', volGate: 850_000, volBg: 920_000, volBn: 18_500_000, rate: '-0.0001' },
  { symbol: 'FARTCOINUSDT', base: 'FARTCOIN', price: '1.1240', step: '1', tick: '0.0001', volGate: 420_000, volBg: 610_000, volBn: 14_200_000, rate: '0.0002' },
] as const;

const OIL_BINANCE: AccountBinding = {
  venue: 'binance',
  environment: 'mainnet',
  accountId: SIM_ACCOUNTS.binance,
  accountMode: 'standard',
  credentialVersion: 1,
};

function makeContract(venue: CatchVenueId, row: (typeof previewSymbols)[number]): VenueContractSummary {
  return {
    venue,
    symbol: row.symbol,
    venueSymbol: venue === 'gate' ? `${row.base}_USDT` : row.symbol,
    baseAsset: row.base,
    quoteAsset: 'USDT',
    contractType: 'perpetual',
    underlyingType: 'crypto',
    status: 'open',
    tickSize: row.tick,
    minPrice: row.tick,
    maxPrice: '100000',
    quantityStep: row.step,
    minQuantity: row.step,
    maxQuantity: '10000000',
    minNotional: '5',
    tradable: true,
    supportsGtx: true,
    supportsHidden: false,
    percentPriceUp: null,
    percentPriceDown: null,
  };
}

function makeFakeAdapter(venue: CatchVenueId, accountId: string): CatchVenueAdapter {
  let seq = 0;
  const openOrders = new Map<string, VenueOpenOrderSummary>();
  const listeners = new Set<(report: VenueOrderReport) => void>();
  let onBookCb: ((tick: VenueBookTick) => void) | undefined;
  let onTradeCb: ((trade: VenueTrade) => void) | undefined;
  let subscribed: string[] = [];
  let timer: ReturnType<typeof setInterval> | null = null;
  const books = new Map<string, VenueBookTick>();

  const emitBooks = () => {
    const t = Date.now();
    for (const row of previewSymbols) {
      if (subscribed.length > 0 && !subscribed.includes(row.symbol)) continue;
      const p = Number(row.price);
      const tick = Number(row.tick);
      const decimals = row.tick.includes('.') ? row.tick.split('.')[1]!.length : 0;
      const bid = (p - tick).toFixed(decimals);
      const ask = (p + tick).toFixed(decimals);
      const b: VenueBookTick = {
        venue,
        symbol: row.symbol,
        bid,
        ask,
        bidQty: '25000',
        askQty: '25000',
        mid: row.price,
        eventTime: t,
        updateId: t,
        receivedAt: t,
        monoAt: performance.now(),
      };
      books.set(row.symbol, b);
      onBookCb?.(b);
    }
  };

  const feed: CatchVenueFeed = {
    venue,
    setSymbols: list => { subscribed = [...list]; emitBooks(); },
    start: () => {
      emitBooks();
      if (!timer) {
        timer = setInterval(emitBooks, 600);
        timer.unref?.();
      }
    },
    stop: () => {
      if (timer) { clearInterval(timer); timer = null; }
    },
    getBook: symbol => books.get(symbol) ?? null,
    ingestPayload: () => false,
    health: () => ({
      venue,
      connected: true,
      subscribedCount: subscribed.length || previewSymbols.length,
      activeConnections: 1,
      startedAt: now,
      lastMessageAt: Date.now(),
      lastMessageAgeMs: 120,
      outageCount: 0,
      lastError: null,
    }),
  };

  const priv: CatchVenuePrivateStream = {
    venue,
    start: () => {},
    stop: () => {},
    isConnected: () => true,
    ingestPayload: () => false,
    health: () => ({ connected: true, lastMessageAt: Date.now(), lastError: null, reconnectCount: 0 }),
  };

  return {
    venue,
    accountId,
    orderPrefix: venue === 'gate' ? 't-cw' : 'cw',
    maxBatchOrders: 10,
    supportsInPlaceModify: true,
    allLimitRules: async () => previewSymbols.map(r => makeContract(venue, r)),
    limitRule: async symbol => makeContract(venue, previewSymbols.find(r => r.symbol === symbol) ?? previewSymbols[0]!),
    tickers24h: async (): Promise<VenueTicker24h[]> => previewSymbols.map(r => ({
      symbol: r.symbol,
      lastPrice: r.price,
      quoteVolume: String(venue === 'gate' ? r.volGate : r.volBg),
      count: 42_000,
    })),
    premiumIndex: async (): Promise<VenuePremiumIndex[]> => previewSymbols.map(r => ({
      symbol: r.symbol,
      markPrice: r.price,
      indexPrice: r.price,
      lastFundingRate: r.rate,
      nextFundingTime: Date.now() + 2 * 3_600_000,
    })),
    depth: async symbol => {
      const row = previewSymbols.find(r => r.symbol === symbol) ?? previewSymbols[0]!;
      const p = Number(row.price);
      const dec = row.tick.includes('.') ? row.tick.split('.')[1]!.length : 0;
      const stepQty = (20_000 / p).toFixed(0);
      return {
        symbol,
        bids: [[(p * 0.9995).toFixed(dec), stepQty], [(p * 0.997).toFixed(dec), stepQty], [(p * 0.995).toFixed(dec), stepQty]],
        asks: [[(p * 1.0005).toFixed(dec), stepQty], [(p * 1.003).toFixed(dec), stepQty], [(p * 1.005).toFixed(dec), stepQty]],
        lastUpdateId: 100,
        venueTime: Date.now(),
        receivedAt: Date.now(),
      };
    },
    getPositionMode: async () => 'one-way',
    accountBalance: async () => ({
      venue,
      accountId,
      canTrade: true,
      availableBalance: venue === 'gate' ? '12450.25' : '15800.80',
      totalWalletBalance: venue === 'gate' ? '15200.00' : '18900.00',
      totalMarginBalance: venue === 'gate' ? '15200.00' : '18900.00',
      totalInitialMargin: venue === 'gate' ? '2749.75' : '3099.20',
      receivedAt: Date.now(),
    }),
    positions: async () => [],
    setLeverage: async (symbol, leverage) => ({ symbol, leverage }),
    placeLimit: async req => {
      const orderId = `${venue}-prev-${++seq}`;
      const ts = Date.now();
      openOrders.set(req.clientOrderId, {
        venue,
        symbol: req.symbol,
        clientOrderId: req.clientOrderId,
        orderId,
        side: req.side,
        positionSide: 'BOTH',
        price: req.price,
        quantity: req.quantity,
        filledQuantity: '0',
        status: 'new',
        updateTime: ts,
      });
      return {
        venue,
        clientOrderId: req.clientOrderId,
        orderId,
        symbol: req.symbol,
        side: req.side,
        positionSide: 'BOTH',
        price: req.price,
        quantity: req.quantity,
        averagePrice: null,
        filledQuantity: '0',
        feeUsd: null,
        status: 'new',
        updateTime: ts,
      };
    },
    placeMarket: async req => ({
      venue,
      clientOrderId: req.clientOrderId,
      orderId: `${venue}-mkt-${++seq}`,
      symbol: req.symbol,
      side: req.side,
      positionSide: 'BOTH',
      price: null,
      quantity: req.quantity,
      averagePrice: previewSymbols.find(r => r.symbol === req.symbol)?.price ?? '1',
      filledQuantity: req.quantity,
      feeUsd: '0.32',
      status: 'filled',
      updateTime: Date.now(),
    }),
    cancelOrder: async (symbol, clientOrderId) => {
      const old = openOrders.get(clientOrderId);
      openOrders.delete(clientOrderId);
      return {
        venue,
        clientOrderId,
        orderId: old?.orderId ?? `${venue}-prev-${++seq}`,
        symbol,
        side: old?.side ?? 'buy',
        positionSide: 'BOTH',
        price: old?.price ?? '1',
        quantity: old?.quantity ?? '1',
        averagePrice: null,
        filledQuantity: '0',
        feeUsd: null,
        status: 'canceled',
        updateTime: Date.now(),
      };
    },
    modifyLimit: async req => ({
      venue,
      clientOrderId: req.clientOrderId,
      orderId: req.orderId ?? `${venue}-prev-${++seq}`,
      symbol: req.symbol,
      side: req.side,
      positionSide: 'BOTH',
      price: req.price,
      quantity: req.quantity,
      averagePrice: null,
      filledQuantity: '0',
      feeUsd: null,
      status: 'new',
      updateTime: Date.now(),
    }),
    cancelAllOpenOrders: async symbol => {
      for (const [k, row] of openOrders) {
        if (row.symbol === symbol) openOrders.delete(k);
      }
    },
    queryOrder: async (symbol, clientOrderId) => {
      const row = openOrders.get(clientOrderId);
      if (!row) return null;
      return {
        venue,
        clientOrderId,
        orderId: row.orderId,
        symbol,
        side: row.side,
        positionSide: 'BOTH',
        price: row.price,
        quantity: row.quantity,
        averagePrice: null,
        filledQuantity: row.filledQuantity,
        feeUsd: null,
        status: row.status,
        updateTime: row.updateTime ?? Date.now(),
      };
    },
    allOpenOrdersDetailed: async () => [...openOrders.values()],
    subscribePrefixedOrders: (_prefix, listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    createPublicFeed: ({ onBookTick, onTrade }) => {
      onBookCb = onBookTick;
      onTradeCb = onTrade;
      void onTradeCb;
      return feed;
    },
    createPrivateStream: () => priv,
  };
}

function createFakeBinanceWs(): (url: string) => WsLike {
  return (url: string): WsLike => {
    const listeners = new Map<string, Set<(ev: unknown) => void>>();
    const emit = (type: string, ev: unknown) => {
      for (const fn of listeners.get(type) ?? []) fn(ev);
    };
    const stream = url.split('streams=')[1] ?? '';
    const syms = stream.split('/').map(s => s.split('@')[0]?.toUpperCase() ?? '').filter(Boolean);
    const activeRows = syms.length
      ? syms.map(s => previewSymbols.find(p => p.symbol === s) ?? { symbol: s, price: '95000', tick: '0.1' })
      : previewSymbols;

    let open = false;
    let pushId = 1;
    const sendTick = () => {
      if (!open) return;
      const t = Date.now();
      for (const row of activeRows) {
        const p = Number(row.price);
        const tick = Number(row.tick);
        const dec = row.tick.includes('.') ? row.tick.split('.')[1]!.length : 0;
        const msg = JSON.stringify({
          stream: `${row.symbol.toLowerCase()}@bookTicker`,
          data: {
            u: pushId++,
            s: row.symbol,
            b: (p - tick).toFixed(dec),
            B: '45000',
            a: (p + tick).toFixed(dec),
            A: '45000',
            E: t,
          },
        });
        emit('message', { data: msg });
      }
    };
    const openTimer = setTimeout(() => {
      open = true;
      emit('open', {});
      sendTick();
    }, 15);
    openTimer.unref?.();
    const interval = setInterval(sendTick, 500);
    interval.unref?.();

    return {
      get readyState() { return open ? 1 : 0; },
      addEventListener(type, fn) {
        let set = listeners.get(type);
        if (!set) { set = new Set(); listeners.set(type, set); }
        set.add(fn);
      },
      removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
      send() {},
      close() { open = false; clearInterval(interval); },
    };
  };
}

async function fakeBinanceFetch(url: string): Promise<Response> {
  const t = Date.now();
  if (url.includes('/fapi/v1/exchangeInfo')) {
    return Response.json({
      symbols: [
        {
          symbol: 'BTCUSDT',
          baseAsset: 'BTC',
          quoteAsset: 'USDT',
          contractType: 'PERPETUAL',
          status: 'TRADING',
          filters: [
            { filterType: 'PRICE_FILTER', tickSize: '0.1', minPrice: '1', maxPrice: '1000000' },
            { filterType: 'LOT_SIZE', stepSize: '0.001', minQty: '0.001', maxQty: '1000' },
            { filterType: 'MARKET_LOT_SIZE', maxQty: '500' },
            { filterType: 'MIN_NOTIONAL', notional: '5' },
          ],
        },
        ...previewSymbols.map(r => ({
          symbol: r.symbol,
          baseAsset: r.base,
          quoteAsset: 'USDT',
          contractType: 'PERPETUAL',
          status: 'TRADING',
          filters: [
            { filterType: 'PRICE_FILTER', tickSize: r.tick, minPrice: r.tick, maxPrice: '100000' },
            { filterType: 'LOT_SIZE', stepSize: r.step, minQty: r.step, maxQty: '10000000' },
            { filterType: 'MARKET_LOT_SIZE', maxQty: '1000000' },
            { filterType: 'MIN_NOTIONAL', notional: '5' },
          ],
        })),
      ],
    });
  }
  if (url.includes('/fapi/v1/ticker/24hr')) {
    return Response.json([
      { symbol: 'BTCUSDT', quoteVolume: '8500000000', lastPrice: '95000' },
      ...previewSymbols.map(r => ({ symbol: r.symbol, quoteVolume: String(r.volBn), lastPrice: r.price })),
    ]);
  }
  if (url.includes('/fapi/v1/premiumIndex')) {
    return Response.json([
      { symbol: 'BTCUSDT', markPrice: '95000', lastFundingRate: '0.0001', nextFundingTime: t + 3_600_000 },
      ...previewSymbols.map(r => ({
        symbol: r.symbol,
        markPrice: r.price,
        lastFundingRate: r.rate,
        nextFundingTime: t + 2 * 3_600_000,
      })),
    ]);
  }
  if (url.includes('/fapi/v1/depth')) {
    const sym = new URL(url).searchParams.get('symbol') ?? 'WIFUSDT';
    const row = previewSymbols.find(r => r.symbol === sym) ?? previewSymbols[0]!;
    const p = Number(row.price);
    const dec = row.tick.includes('.') ? row.tick.split('.')[1]!.length : 0;
    const qty = (40_000 / p).toFixed(0);
    return Response.json({
      lastUpdateId: 100,
      bids: [[(p - Number(row.tick)).toFixed(dec), qty], [(p * 0.998).toFixed(dec), qty]],
      asks: [[(p + Number(row.tick)).toFixed(dec), qty], [(p * 1.002).toFixed(dec), qty]],
    });
  }
  return Response.json({});
}

function seedPreviewDatabases(storedCreds: CexWickStoredCredentials): void {
  const store = openWickStore(dir);
  try {
    const baseAt = now - 3 * 3_600_000;
    const closed1Id = 'pos-gate-wif-01';
    store.upsertPosition({
      id: closed1Id,
      venue: 'gate',
      mode: 'shadow',
      symbol: 'WIFUSDT',
      direction: 'long_catch',
      status: 'closed',
      catchQty: '540',
      catchAvgPrice: '1.8380',
      catchNotional: '992.52',
      catchCloseNotional: '1000.08',
      binanceNotional: '999.54',
      binanceCloseNotional: '999.00',
      catchClosedQty: '540',
      catchCloseAvgPrice: '1.8520',
      binanceQty: '540',
      binanceAvgPrice: '1.8510',
      binanceClosedQty: '540',
      binanceCloseAvgPrice: '1.8500',
      residualQty: '0',
      catchMakerFeeRate: '0.0002',
      catchTakerFeeRate: '0.0005',
      binanceTakerFeeRate: '0.0004',
      triggerBinMid: '1.8514',
      postDelayBinMid: '1.8510',
      adverseSelectionBps: 2.16,
      shadowHedgeDelayMs: 75,
      entrySpreadBps: 70.2,
      exitSpreadBps: 10.8,
      realizedPnlUsd: '8.10',
      feesUsd: '1.30',
      netPnlUsd: '6.80',
      openedAt: baseAt,
      hedgedAt: baseAt + 75,
      unwindingAt: baseAt + 12_000,
      closedAt: baseAt + 38_000,
      attentionReason: null,
      updatedAt: baseAt + 38_000,
    });
    store.upsertOrder({
      clientOrderId: 't-cw-wif-entry-1',
      exchangeOrderId: 'gate-ord-9001',
      venue: 'gate',
      mode: 'shadow',
      symbol: 'WIFUSDT',
      role: 'catch',
      tier: 1,
      side: 'buy',
      price: '1.8380',
      qty: '540',
      filledQty: '540',
      accountedQty: '540',
      accountedNotional: '992.52',
      accountedAt: baseAt,
      reportAt: baseAt,
      statusAt: baseAt,
      priceAt: baseAt,
      needsStatusCheck: false,
      orderType: 'GTX',
      avgPrice: '1.8380',
      feeUsd: '0.20',
      anchorPrice: '1.8514',
      targetBps: 72,
      status: 'filled',
      positionId: closed1Id,
      createdAt: baseAt - 25_000,
      updatedAt: baseAt,
      closedAt: baseAt,
    });
    store.insertHedge({
      clientOrderId: 'cwh-wif-hedge-1',
      positionId: closed1Id,
      venue: 'gate',
      mode: 'shadow',
      role: 'hedge',
      attempt: 1,
      symbol: 'WIFUSDT',
      side: 'sell',
      orderType: 'LIMIT_IOC',
      limitPrice: '1.8445',
      qty: '540',
      filledQty: '540',
      avgPrice: '1.8510',
      accountedNotional: '999.54',
      feeUsd: '0.40',
      status: 'filled',
      remoteId: 'bn-9001',
      sentAt: baseAt + 75,
      ackAt: baseAt + 88,
      fillTriggerAt: baseAt,
      triggerBinMid: '1.8514',
      postDelayBinMid: '1.8510',
      adverseSelectionBps: 2.16,
      hedgeDelayMs: 75,
      error: null,
    });

    const closed2Id = 'pos-bitget-bonk-02';
    store.upsertPosition({
      id: closed2Id,
      venue: 'bitget',
      mode: 'shadow',
      symbol: 'BONKUSDT',
      direction: 'short_catch',
      status: 'closed',
      catchQty: '30000',
      catchAvgPrice: '0.02875',
      catchNotional: '862.50',
      catchCloseNotional: '858.00',
      binanceNotional: '855.30',
      binanceCloseNotional: '856.20',
      catchClosedQty: '30000',
      catchCloseAvgPrice: '0.02860',
      binanceQty: '30000',
      binanceAvgPrice: '0.02851',
      binanceClosedQty: '30000',
      binanceCloseAvgPrice: '0.02854',
      residualQty: '0',
      catchMakerFeeRate: '0.0002',
      catchTakerFeeRate: '0.0006',
      binanceTakerFeeRate: '0.0004',
      triggerBinMid: '0.02850',
      postDelayBinMid: '0.02851',
      adverseSelectionBps: 3.51,
      shadowHedgeDelayMs: 75,
      entrySpreadBps: 84.2,
      exitSpreadBps: 21.0,
      realizedPnlUsd: '3.60',
      feesUsd: '1.22',
      netPnlUsd: '2.38',
      openedAt: baseAt + 900_000,
      hedgedAt: baseAt + 900_075,
      unwindingAt: baseAt + 920_000,
      closedAt: baseAt + 960_000,
      attentionReason: null,
      updatedAt: baseAt + 960_000,
    });

    // Open hedged position on Gate
    store.upsertPosition({
      id: 'pos-gate-popcat-open',
      venue: 'gate',
      mode: 'shadow',
      symbol: 'POPCATUSDT',
      direction: 'long_catch',
      status: 'hedged',
      catchQty: '900',
      catchAvgPrice: '0.6372',
      catchClosedQty: '0',
      catchCloseAvgPrice: null,
      binanceQty: '900',
      binanceAvgPrice: '0.6418',
      binanceClosedQty: '0',
      binanceCloseAvgPrice: null,
      residualQty: '0',
      catchMakerFeeRate: '0.0002',
      catchTakerFeeRate: '0.0005',
      binanceTakerFeeRate: '0.0004',
      entrySpreadBps: 71.7,
      exitSpreadBps: null,
      realizedPnlUsd: null,
      feesUsd: null,
      netPnlUsd: null,
      openedAt: now - 120_000,
      hedgedAt: now - 119_925,
      unwindingAt: null,
      closedAt: null,
      attentionReason: null,
      updatedAt: now - 119_925,
    });

    // Attention position on Bitget
    store.upsertPosition({
      id: 'pos-bitget-wif-attn',
      venue: 'bitget',
      mode: 'live',
      symbol: 'WIFUSDT',
      direction: 'long_catch',
      status: 'attention',
      catchQty: '300',
      catchAvgPrice: '1.8350',
      catchClosedQty: '0',
      catchCloseAvgPrice: null,
      binanceQty: '260',
      binanceAvgPrice: '1.8490',
      binanceClosedQty: '0',
      binanceCloseAvgPrice: null,
      residualQty: '40',
      catchMakerFeeRate: '0.0002',
      catchTakerFeeRate: '0.0006',
      binanceTakerFeeRate: '0.0004',
      entrySpreadBps: 75.7,
      exitSpreadBps: null,
      realizedPnlUsd: null,
      feesUsd: null,
      netPnlUsd: null,
      openedAt: now - 300_000,
      hedgedAt: null,
      unwindingAt: null,
      closedAt: null,
      attentionReason: 'Binance 第二轮对冲部分成交，残余 40 WIF 未对冲，请核查持仓后选择强平或标记核清',
      updatedAt: now - 295_000,
    });

    for (let i = 0; i < 6; i += 1) {
      const venue: CatchVenueId = i % 2 === 0 ? 'gate' : 'bitget';
      store.insertTelemetry({
        at: baseAt + i * 400_000,
        venue,
        mode: 'shadow',
        kind: 'hedge',
        symbol: i % 2 === 0 ? 'WIFUSDT' : 'BONKUSDT',
        wsDelayMs: venue === 'gate' ? 28 + i * 3 : 34 + i * 4,
        prepMs: 6,
        roundTripMs: venue === 'gate' ? 74 + i * 5 : 88 + i * 6,
        expectedSlipBps: 2.0,
        actualSlipBps: 1.8 + i * 0.3,
        adverseSelectionBps: 2.1 + i * 0.4,
        note: 'preview sample',
      });
    }
    store.insertTelemetry({
      at: baseAt + 1_500_000,
      venue: 'bitget',
      mode: 'shadow',
      kind: 'momentum_cancel',
      symbol: 'PENGUUSDT',
      wsDelayMs: null,
      prepMs: null,
      roundTripMs: null,
      expectedSlipBps: null,
      actualSlipBps: null,
      note: '1s momentum 52bps',
    });

    store.saveRuntimeState({
      desiredStatus: 'shadow',
      desiredMode: 'shadow',
      gateAccountId: storedCreds.gate?.accountId ?? null,
      gateSource: storedCreds.gate?.source ?? 'dedicated',
      bitgetAccountId: storedCreds.bitget?.accountId ?? null,
      bitgetSource: storedCreds.bitget?.source ?? 'dedicated',
      binanceSource: storedCreds.binanceSource,
      binanceAccountId: OIL_BINANCE.accountId,
      pauseReason: null,
      haltReason: null,
      lossCooldownUntil: null,
      updatedAt: now,
    });
  } finally {
    store.close();
  }

  const recStore = openWickRecordingStore(join(dir, WICK_RECORDING_DB_NAME));
  try {
    const writer = createWickRecordingWriter(recStore, { now: () => now });
    writer.writeBatch({
      batchId: 1,
      sessions: [
        { op: 'start', sessionId: 'cw-prev-001', at: now - 3_600_000, reason: 'start', configRevision: 1 },
      ],
      books: [],
      trades: [],
      scans: [],
      events: [
        {
          at: now - 2_400_000,
          sessionId: 'cw-prev-001',
          venue: 'gate',
          symbol: 'WIFUSDT',
          kind: 'wick_spike',
          side: 'buy',
          tier: 1,
          refId: 'pos-gate-wif-01',
          price: '1.8380',
          qty: '540',
          anchorPrice: '1.8514',
          targetBps: 72,
          basisBps: 3.2,
          spreadBps: 2.1,
          mom1sBps: -68,
          mom5sBps: -74,
          btc60sBps: 18,
          triggerBinMid: '1.8514',
          postDelayBinMid: '1.8510',
          adverseSelectionBps: 2.16,
          hedgeDelayMs: 75,
          detailJson: null,
        },
        {
          at: now - 1_200_000,
          sessionId: 'cw-prev-001',
          venue: 'bitget',
          symbol: 'BONKUSDT',
          kind: 'shadow_close',
          side: 'sell',
          tier: 1,
          refId: 'pos-bitget-bonk-02',
          price: '0.02860',
          qty: '30000',
          anchorPrice: '0.02854',
          targetBps: 80,
          basisBps: 4.1,
          spreadBps: 3.4,
          mom1sBps: 71,
          mom5sBps: 78,
          btc60sBps: 14,
          triggerBinMid: '0.02850',
          postDelayBinMid: '0.02851',
          adverseSelectionBps: 3.51,
          hedgeDelayMs: 75,
          detailJson: null,
        },
      ],
    });
  } finally {
    recStore.close();
  }
}

const storedCreds: CexWickStoredCredentials = {
  version: 1,
  gate: {
    source: 'dedicated',
    accountName: 'gate-wick-demo',
    accountId: '10086001',
    apiKey: 'gate-demo-key-01',
    apiSecret: 'gate-demo-secret-01',
  },
  bitget: {
    source: 'platform',
    accountName: 'bitget-plat-demo',
    accountId: 'bg-plat-8899',
  },
  binanceSource: 'oil',
  updatedAt: now,
};

if (!setupMode) {
  writeCredentials(dir, storedCreds);
  writeLastAccount(dir, credentialsToWickAccount(storedCreds, OIL_BINANCE.accountId));
  seedPreviewDatabases(storedCreds);
}

const store = openStore(join(dir, 'executor.sqlite'));
const venues = createSimulatedVenues(Date.now);
const executor = createExecutor({ store, connectors: [venues.binance, venues.bybit], budgets: { leaseTtlMs: 30_000 } });
executor.acquire();

const cexWick = openCexWick(
  {
    oilBinanceBinding: OIL_BINANCE,
    oilBinanceCredentials: { apiKey: 'bn-demo-key-01', apiSecret: 'bn-demo-secret-01' },
    platformBitgetCredentials: () => ({
      apiKey: 'bg-plat-key-01',
      apiSecret: 'bg-plat-secret-01',
      passphrase: 'bg-plat-pass-01',
      userId: 'bg-plat-8899',
      credentialVersion: 1,
    }),
    executorDb: store.db,
  },
  dir,
  {
    engineThread: 'main',
    locks: async () => ({ release() {} }),
    verifyGateAccount: async () => ({ userId: '10086001' }),
    verifyBitgetAccount: async () => ({ userId: 'bg-plat-8899' }),
    createAdapters: id => {
      if (!id) {
        return {
          gate: makeFakeAdapter('gate', 'observe-gate'),
          bitget: makeFakeAdapter('bitget', 'observe-bitget'),
        };
      }
      return {
        ...(id.gate ? { gate: makeFakeAdapter('gate', id.gate.accountId) } : {}),
        ...(id.bitget ? { bitget: makeFakeAdapter('bitget', id.bitget.accountId) } : {}),
      };
    },
    createBinance: () => venues.binance,
    fetchImpl: (url: string) => fakeBinanceFetch(url),
    wsFactory: createFakeBinanceWs(),
    now: Date.now,
  },
  {
    log: line => process.stderr.write(`${line}\n`),
    notify: (_cat, text) => process.stderr.write(`[notify] ${text}\n`),
  },
);

const runner = runExecutor({
  executor,
  store,
  dir,
  port,
  app,
  tradeRequests: { 'cex-wick': cexWickTradeRequests(cexWick.views) },
  ...demoHttp(executor, {
    modules: [cexWickHttp(cexWick.views)],
    flags: { cexWick: true, oil: true },
  }),
  startedMessage: `CEX 接针预览（${setupMode ? '免 API 观察模式替身后端' : '双所替身后端'}）已启动，数据目录 ${dir}`,
  background: ctx => [cexWick.loop(ctx)],
  onStopping: () => cexWick.beginStop(),
  onStopped: async () => {
    await cexWick.drain();
    try { store.close(); } catch { /* ignore */ }
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  },
});

const link = `http://127.0.0.1:${port}/#/cex-wick`;
process.stdout.write(`预览地址：${link}\n`);

let shutting = false;
const close = () => {
  if (shutting) return;
  shutting = true;
  void runner.shutdown('SIGINT').then(() => process.exit(0));
};
process.on('SIGINT', close);
process.on('SIGTERM', close);
