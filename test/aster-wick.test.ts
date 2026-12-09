// Comprehensive unit & R3 failure-path tests for aster-wick (docs/aster-wick.md section 10.1).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { VenueError, type OrderReport, type OrderRequest, type VenueConnector } from '../src/connector.ts';
import { ContractError, type AccountBinding } from '../src/contracts.ts';
import { AsterOrderError, orderStreamUpdate, type AsterAccountBalance, type AsterContractSummary, type AsterDepth, type AsterPremiumIndex, type AsterTicker24h, type BatchOrderItemResult, type LimitMarketRule, type LimitOrderReport, type LimitOrderRequest, type MarketOrderRequest, type ModifyLimitOrderRequest } from '../src/aster/trading.ts';
import { POST_ONLY_REJECT_CODE } from '../src/aster/client.ts';
import { BinanceBookFeed, type WsLike } from '../src/aster-wick/binance-feed.ts';
import { WickEngine, type EngineAsterApi } from '../src/aster-wick/engine.ts';
import type { WickL205Claims } from '../src/aster-wick/claims.ts';
import { inspectUnsettledWickDb, writeLastAccount } from '../src/aster-wick/setup.ts';
import { WickHedger } from '../src/aster-wick/hedger.ts';
import { asterWickHttp, asterWickTradeRequests } from '../src/aster-wick/http.ts';
import { mergeOrderMonotonic, WickQuoter } from '../src/aster-wick/quoter.ts';
import { UniverseScanner, computeDepthMetrics, readLocalBinanceL205 } from '../src/aster-wick/scanner.ts';
import { clearWickRuntimeState, openWickStore, WICK_DB_FILE } from '../src/aster-wick/store.ts';
import {
  commonDecimalStep,
  DEFAULT_WICK_CONFIG,
  normalizeWickConfig,
  priceAtOffsetBps,
  qtyFromNotional,
  type SymbolContractRules,
  type UniverseSnapshot,
  type UniverseSymbolEntry,
  type WickConfig,
  type WickPositionRecord,
  type WickOrderRecord,
} from '../src/aster-wick/types.ts';
import { WickUnwinder, computePositionPnl } from '../src/aster-wick/unwinder.ts';
import { createExecutor } from '../src/executor.ts';
import { createBinanceConnector } from '../src/live/binance.ts';
import { PreflightError } from '../src/live/permissions.ts';
import { encodeRule } from '../src/native-spread/records.ts';
import { createNativeRules } from '../src/native-spread/rules.ts';
import { assertDistinctSigners, parseServiceConfig, parseServiceSecrets } from '../src/service/config.ts';
import { oilSwitchBlockers } from '../src/service/oil.ts';
import { SIM_ACCOUNTS, createSimulatedVenues } from '../src/simulation.ts';
import { openStore } from '../src/store.ts';
import {
  applyBalancedL1Preset,
  configToDraft,
  liveStartBlocker,
  liveStartConfirmText,
  parseSymbolInput,
  validateDraft,
} from '../web/src/aster-wick-form.ts';

const tempDir = () => mkdtempSync(join(tmpdir(), 'tp-aster-wick-'));
const cleanDir = (dir: string) => {
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
  catch { /* Windows SQLite WAL handle release may lag slightly after db.close() */ }
};

const BINDING: AccountBinding = {
  venue: 'binance', environment: 'mainnet', accountId: '10008899', accountMode: 'portfolio-margin', credentialVersion: 1,
};

const SAMPLE_RULES: SymbolContractRules = {
  symbol: 'ALGOUSDT',
  baseAsset: 'ALGO',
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

const SAMPLE_UNIVERSE_ENTRY: UniverseSymbolEntry = {
  symbol: 'ALGOUSDT',
  baseAsset: 'ALGO',
  tier: 'A',
  score: 24.5,
  asterVol24hUsd: 4_500_000,
  binanceVol24hUsd: 45_000_000,
  asterDepth50BpsUsd: 18_000,
  binanceDepth50BpsUsd: 95_000,
  binanceSlipBps: 2.1,
  asterMid: '0.2000',
  binanceMid: '0.2000',
  liveBasisBps: 0,
  emaBasisBps: 0,
  asterFundingRatePct: 0.01,
  binanceFundingRatePct: 0.01,
  nextFundingTime: Date.now() + 3_600_000,
  basisPaused: false,
  fundingPaused: false,
  momentumCoolingUntil: null,
  rules: SAMPLE_RULES,
};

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
    account: async (_b, _s) => ({ venue: 'binance', accountId: '10008899', positionModes: {}, positions: [], openOrders: [], receivedAt: Date.now() }),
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

function originalReport(order: WickOrderRecord, status: LimitOrderReport['status'], at: number): LimitOrderReport {
  return {
    clientOrderId: order.clientOrderId, orderId: order.exchangeOrderId ?? 'ast-1', symbol: order.symbol, side: order.side,
    positionSide: 'BOTH', price: order.price, quantity: order.qty, filledQuantity: order.filledQty, averagePrice: order.avgPrice, status, updateTime: at,
  };
}

function makeFakeAsterApi(overrides: Partial<EngineAsterApi> = {}, now: () => number = Date.now): EngineAsterApi {
  const placed = new Map<string, LimitOrderReport>();
  return {
    allLimitRules: async () => [],
    limitRule: async (symbol): Promise<LimitMarketRule> => ({
      symbol, tickSize: '0.0001', minPrice: '0.0001', maxPrice: '100000', quantityStep: '1',
      minQuantity: '1', maxQuantity: '1000000', minNotional: '5', quoteAsset: 'USDT',
      tradable: true, supportsGtx: true, supportsHidden: false,
    }),
    tickers24h: async () => [],
    premiumIndex: async () => [],
    depth: async (symbol): Promise<AsterDepth> => ({
      symbol, bids: [['0.1999', '50000']], asks: [['0.2001', '50000']], lastUpdateId: 1, venueTime: Date.now(), receivedAt: Date.now(),
    }),
    placeLimit: async (_acc, req, opts): Promise<LimitOrderReport> => {
      opts.beforeSend();
      const report: LimitOrderReport = {
        clientOrderId: req.clientOrderId, orderId: 'ast-1', symbol: req.symbol, side: req.side, positionSide: req.positionSide,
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
      const original = placed.get(clientOrderId);
      if (original) return { ...original, status: 'canceled', updateTime: now() };
      return {
        clientOrderId, orderId: 'ast-1', symbol, side: 'buy', positionSide: 'BOTH',
        price: '0.1980', quantity: '100', filledQuantity: '0', averagePrice: null, status: 'canceled', updateTime: now(),
      };
    },
    queryOrder: async () => null,
    allOpenOrdersDetailed: async () => [],
    positions: async () => ({ accountId: '0x0', receivedAt: Date.now(), positions: [] }),
    accountBalance: async (accountId): Promise<AsterAccountBalance> => ({
      accountId, canTrade: true, availableBalance: '20000', totalWalletBalance: '25000', totalMarginBalance: '25000', receivedAt: Date.now(),
    }),
    getPositionMode: async () => 'one-way',
    setLeverage: async (_acc, symbol, leverage) => ({ symbol, leverage }),
    subscribePrefixedOrders: () => () => undefined,
    ...overrides,
  };
}

// ---- 1. Config, Signer Isolation & L205 Reverse Guards ---------------------------------------------

test('配置与账户隔离：拒绝复用已下线配对的账户与同 signer；支持 oil 复用与 dedicated 独立账户；block 模式不进入 disabledModules', () => {
  const base = {
    secretsFile: '/etc/tp/secrets.json',
    pairs: [{ id: 'xau', main: 'm1', long: 'l1', short: 's1' }],
    oil: { accounts: [{ venue: 'binance', accountId: '10008899', accountMode: 'portfolio-margin', credentialVersion: 1 }] },
  };
  // Reject reusing an account of the retired pairs (config.json `pairs` kept for a rollback)
  assert.throws(
    () => parseServiceConfig({ ...base, asterWick: { asterAccount: 'l1' } }),
    /是已下线 ASTER 配对的账户/,
  );
  // Reject oil source without binance in oil.accounts
  assert.throws(
    () => parseServiceConfig({ secretsFile: '/etc/tp/secrets.json', pairs: [], asterWick: { asterAccount: 'wick', binanceSource: 'oil' } }),
    /未配置包含 Binance 的 oil\.accounts/,
  );
  // Valid oil reuse; asterWick is a page-managed block (not parkable in disabledModules)
  const cfg = parseServiceConfig({ ...base, asterWick: { asterAccount: 'wick' } });
  assert.equal(cfg.asterWick?.asterAccount, 'wick');
  assert.equal(cfg.asterWick?.binanceSource, 'oil');
  assert.throws(
    () => parseServiceConfig({ ...base, asterWick: { asterAccount: 'wick' }, disabledModules: ['asterWick'] }),
    /disabledModules 须为列表/,
  );

  // Dedicated Binance mode requires asterWickBinance secret
  const dedCfg = parseServiceConfig({
    secretsFile: '/etc/tp/secrets.json',
    pairs: [],
    asterWick: {
      asterAccount: 'wick',
      binanceSource: 'dedicated',
      binanceAccount: { accountId: '20009999', accountMode: 'standard', credentialVersion: 1 },
    },
  });
  assert.equal(dedCfg.asterWick?.binanceSource, 'dedicated');

  const key1 = '0x0000000000000000000000000000000000000000000000000000000000000001';
  const signer1 = '0x7e5f4552091a69125d5dfcb7b8c2659029395bdf';
  const key2 = '0x0000000000000000000000000000000000000000000000000000000000000002';
  const signer2 = '0x2b5ad5c4795c026514f8317c7a215e218dccd6cf';
  const key3 = '0x0000000000000000000000000000000000000000000000000000000000000003';
  const signer3 = '0x6813eb9362372eef6200f3b1dbc3f819671cba69';
  const secretsRaw = {
    accounts: {
      m1: { user: '0x0000000000000000000000000000000000000011', signer: signer1, privateKey: key1 },
      l1: { user: '0x0000000000000000000000000000000000000012', signer: signer2, privateKey: key2 },
      s1: { user: '0x0000000000000000000000000000000000000013', signer: signer3, privateKey: key3 },
      wick: { user: '0x0000000000000000000000000000000000000014', signer: signer2, privateKey: key2 }, // shares signer2 with l1!
    },
    binance: { apiKey: 'k'.repeat(32), apiSecret: 's'.repeat(32) },
  };
  const secrets = parseServiceSecrets(secretsRaw, ['m1', 'l1', 's1', 'wick'], ['binance']);
  assert.throws(() => assertDistinctSigners(cfg, secrets), /使用同一个 signer/);
});

test('L205 双向隔离：oilSwitchBlockers 纳入 asterWick 忙碌；executor 拦截 nativePreview/startNative/confirm；orderStreamUpdate 按 wk- 前缀分发', async () => {
  // 1. oilSwitchBlockers includes extraBlockers
  const fakeDb = {
    prepare: (sql: string) => ({
      get: () => sql.includes('sqlite_master') ? undefined : { count: 0 },
    }),
  };
  const blockers = oilSwitchBlockers(
    { unfinished: () => [] },
    fakeDb,
    { view: () => ({ available: true, rules: [] }) },
    () => ['Aster 接针正在复用 oil 的 Binance 账户，请先在设置页关闭「Aster 接针」后再关闭执行账户'],
  );
  assert.ok(blockers.some(b => b.includes('Aster 接针')));

  // 2. Executor-level checkExternalNativeConflict guards prepareNative (preview), startNative, AND manual confirm
  const dir = tempDir();
  try {
    const store = openStore(join(dir, 'exec.sqlite'));
    const { binance, bybit } = createSimulatedVenues(Date.now);
    const busy = new Set<string>();
    const executor = createExecutor({
      store,
      connectors: [binance, bybit],
      nativeRules: createNativeRules,
      checkExternalNativeConflict(symbol, venues) {
        if (venues.includes('binance') && busy.has(symbol)) {
          throw new ContractError(409, 'aster_wick_busy', `${symbol} 正在 Aster 接针占用`);
        }
      },
    });
    assert.equal(executor.acquire(), true);
    executor.registerAccount({ venue: 'binance', environment: 'simulated', accountId: SIM_ACCOUNTS.binance, accountMode: 'standard', credentialVersion: 1 });
    executor.registerAccount({ venue: 'bybit', environment: 'simulated', accountId: SIM_ACCOUNTS.bybit, accountMode: 'unified', credentialVersion: 1 });

    // (2a) Preview succeeds when idle, then symbol becomes busy -> manual /api/confirm MUST reject!
    const manualPrev = await executor.nativePreview({
      symbol: 'BTCUSDT', longVenue: 'binance', shortVenue: 'bybit', action: 'open', quantity: '0.01', slippageBps: 50,
    }, 's1');
    busy.add('BTCUSDT');
    assert.throws(
      () => executor.confirm({ previewId: manualPrev.id, requestId: '11111111-1111-4111-8111-111111111111', confirmLive: true }, 's1'),
      (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'aster_wick_busy',
    );
    // (2b) New nativePreview while busy MUST reject!
    await assert.rejects(
      () => executor.nativePreview({
        symbol: 'BTCUSDT', longVenue: 'binance', shortVenue: 'bybit', action: 'open', quantity: '0.01', slippageBps: 50,
      }, 's1'),
      (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'aster_wick_busy',
    );
    // (2c) Auto preview created while idle, then symbol becomes busy -> startNative MUST reject!
    busy.delete('BTCUSDT');
    const autoPrev = await executor.nativePreview({
      symbol: 'BTCUSDT', longVenue: 'binance', shortVenue: 'bybit', action: 'open', quantity: '0.01', slippageBps: 50,
      automation: { openPercent: '1', closePercent: '0.2', maxLegUsdt: '1100', rounds: 1 },
    }, 's1');
    busy.add('BTCUSDT');
    assert.throws(
      () => executor.startNative({ previewId: autoPrev.id, requestId: '22222222-2222-4222-8222-222222222222', confirmLive: true }, 's1'),
      (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'aster_wick_busy',
    );
    executor.close();
    store.close();
  } finally {
    cleanDir(dir);
  }

  // 3. orderStreamUpdate prefix isolation (unw- vs wk-)
  const rawWickEvent = {
    e: 'ORDER_TRADE_UPDATE', T: 1700000001000,
    o: { s: 'ALGOUSDT', c: 'wk-c1-abcdef', S: 'BUY', ps: 'BOTH', p: '0.1980', q: '100', z: '50', l: '50', L: '0.1980', ap: '0.1980', X: 'PARTIALLY_FILLED', i: 999, T: 1700000000900 },
  };
  assert.equal(orderStreamUpdate(rawWickEvent, 'unw-'), null, '前缀不符的监听器绝不接收 wk- 推送');
  const parsed = orderStreamUpdate(rawWickEvent, 'wk-');
  assert.ok(parsed);
  assert.equal(parsed.clientOrderId, 'wk-c1-abcdef');
  assert.equal(parsed.filledQuantity, '50');
  assert.equal(parsed.lastFilledQuantity, '50');
});

test('BinanceConnector allowMultiplierCrypto：默认屏蔽 1000SHIBUSDT，显式开启后放行同倍率加密永续', async () => {
  const exchangeInfo = {
    symbols: [{
      symbol: '1000SHIBUSDT', baseAsset: '1000SHIB', status: 'TRADING', contractType: 'PERPETUAL',
      underlyingType: 'COIN', underlyingSubType: ['Meme'], quoteAsset: 'USDT', marginAsset: 'USDT',
      deliveryDate: 4_133_404_800_000, orderTypes: ['LIMIT', 'MARKET'], timeInForce: ['GTC', 'IOC', 'GTX'],
      filters: [
        { filterType: 'PRICE_FILTER', tickSize: '0.000001' },
        { filterType: 'LOT_SIZE', stepSize: '1', minQty: '1', maxQty: '10000000' },
        { filterType: 'MARKET_LOT_SIZE', stepSize: '1', minQty: '1', maxQty: '10000000' },
        { filterType: 'MIN_NOTIONAL', notional: '5' },
      ],
    }],
  };
  const fakeFetch = async () => new Response(JSON.stringify(exchangeInfo), { status: 200, headers: { 'content-type': 'application/json' } });
  const creds = () => ({ apiKey: 'k'.repeat(32), apiSecret: 's'.repeat(32) });

  const strict = createBinanceConnector({ nativeSpreads: true, credentials: creds, fetchImpl: fakeFetch });
  await assert.rejects(() => strict.instrument('1000SHIBUSDT', { signal: new AbortController().signal }), /不在 Binance 可读合约内/);

  const wickConn = createBinanceConnector({ nativeSpreads: true, allowMultiplierCrypto: true, credentials: creds, fetchImpl: fakeFetch });
  const inst = await wickConn.instrument('1000SHIBUSDT', { signal: new AbortController().signal });
  assert.equal(inst.symbol, '1000SHIBUSDT');
  assert.equal(inst.tickSize, '0.000001');
});

// ---- 2. Universe Scanner & Depth Tiers -------------------------------------------------------------

test('选币器：拦截同名异币(>2%)、商品/美股、深度不足与 L205 外部持仓；正确分级 A/B 与基差暂停', async () => {
  const makeDepthArr = (mid: number, totalUsd: number): [string, string][] => {
    const out: [string, string][] = [];
    for (let i = 1; i <= 5; i++) {
      const p = (mid * (1 - 0.0005 * i)).toFixed(4);
      out.push([p, String(Math.round((totalUsd / 5) / Number(p)))]);
    }
    return out;
  };
  const makeAskArr = (mid: number, totalUsd: number): [string, string][] => {
    const out: [string, string][] = [];
    for (let i = 1; i <= 5; i++) {
      const p = (mid * (1 + 0.0005 * i)).toFixed(4);
      out.push([p, String(Math.round((totalUsd / 5) / Number(p)))]);
    }
    return out;
  };

  assert.ok(computeDepthMetrics(makeDepthArr(1, 60_000), makeAskArr(1, 60_000))!.minDepth50Usd >= 55_000);

  const coins = [
    { symbol: 'ALGOUSDT', base: 'ALGO', astPx: '0.2000', binPx: '0.2000', binDepth: 90_000, astDepth: 15_000 }, // A tier
    { symbol: 'EVAAUSDT', base: 'EVAA', astPx: '1.0000', binPx: '1.0000', binDepth: 25_000, astDepth: 4_000 }, // B tier
    { symbol: 'HEIUSDT', base: 'HEI', astPx: '0.3500', binPx: '0.3500', binDepth: 5_000, astDepth: 1_500 }, // C tier
    { symbol: 'BULLAUSDT', base: 'BULLA', astPx: '0.5000', binPx: '0.5000', binDepth: 1_800, astDepth: 500 }, // depth fail (<3k)
    { symbol: 'FAKEUSDT', base: 'FAKE', astPx: '1.0000', binPx: '1.1500', binDepth: 90_000, astDepth: 15_000 }, // price div > 2%
    { symbol: 'BTWUSDT', base: 'BTW', astPx: '0.0300', binPx: '0.0300', binDepth: 60_000, astDepth: 10_000 }, // L205 blocked
    { symbol: '1000PEPEUSDT', base: '1000PEPE', astPx: '0.0100', binPx: '0.0100', binDepth: 120_000, astDepth: 20_000 }, // 1000* allowed
    { symbol: 'BASISUSDT', base: 'BASIS', astPx: '1.0040', binPx: '1.0000', binDepth: 90_000, astDepth: 15_000 }, // 40 bps basis > 30 bps -> basisPaused
  ];

  const asterApi = {
    allLimitRules: async (): Promise<AsterContractSummary[]> => coins.map(c => ({
      symbol: c.symbol, baseAsset: c.base, contractType: 'PERPETUAL', underlyingType: 'COIN', status: 'TRADING',
      tickSize: '0.0001', minPrice: '0.0001', maxPrice: '10000', quantityStep: '1', minQuantity: '1', maxQuantity: '1000000',
      minNotional: '5', quoteAsset: 'USDT', tradable: true, supportsGtx: true, supportsHidden: false,
      percentPriceUp: '1.1', percentPriceDown: '0.9',
    })),
    tickers24h: async (): Promise<AsterTicker24h[]> => coins.map(c => ({ symbol: c.symbol, lastPrice: c.astPx, quoteVolume: '2000000', count: 5000 })),
    premiumIndex: async (): Promise<AsterPremiumIndex[]> => coins.map(c => ({ symbol: c.symbol, markPrice: c.astPx, indexPrice: c.astPx, lastFundingRate: '0.0001', nextFundingTime: Date.now() + 3_600_000 })),
    depth: async (symbol: string): Promise<AsterDepth> => {
      const c = coins.find(x => x.symbol === symbol)!;
      return { symbol, bids: makeDepthArr(Number(c.astPx), c.astDepth), asks: makeAskArr(Number(c.astPx), c.astDepth), lastUpdateId: 1, venueTime: Date.now(), receivedAt: Date.now() };
    },
  };

  const binFetch = (async (url: string) => {
    const json = (d: unknown) => new Response(JSON.stringify(d), { status: 200, headers: { 'content-type': 'application/json' } });
    if (url.includes('exchangeInfo')) {
      return json({
        symbols: coins.map(c => ({
          symbol: c.symbol, baseAsset: c.base, status: 'TRADING', contractType: 'PERPETUAL', underlyingType: 'COIN',
          underlyingSubType: ['Layer1'], quoteAsset: 'USDT', marginAsset: 'USDT',
          filters: [
            { filterType: 'PRICE_FILTER', tickSize: '0.0001' },
            { filterType: 'LOT_SIZE', stepSize: '1', minQty: '1', maxQty: '1000000' },
            { filterType: 'MARKET_LOT_SIZE', stepSize: '1', minQty: '1', maxQty: '1000000' },
            { filterType: 'MIN_NOTIONAL', notional: '5' },
          ],
        })),
      });
    }
    if (url.includes('ticker/24hr')) return json(coins.map(c => ({ symbol: c.symbol, lastPrice: c.binPx, quoteVolume: '50000000' })));
    if (url.includes('premiumIndex')) return json(coins.map(c => ({ symbol: c.symbol, markPrice: c.binPx, lastFundingRate: '0.0001', nextFundingTime: Date.now() + 3_600_000 })));
    if (url.includes('depth')) {
      const sym = new URL(url).searchParams.get('symbol')!;
      const c = coins.find(x => x.symbol === sym)!;
      return json({ bids: makeDepthArr(Number(c.binPx), c.binDepth), asks: makeAskArr(Number(c.binPx), c.binDepth) });
    }
    return new Response('{}', { status: 404 });
  }) as typeof fetch;

  const scanner = new UniverseScanner({
    aster: asterApi,
    fetchImpl: binFetch,
    l205Check: async () => ({ blocked: new Map([['BTWUSDT', 'Binance 账户已有外部持仓']]) }),
  });

  const snap = await scanner.scan(DEFAULT_WICK_CONFIG, new Map(), new AbortController().signal);
  const activeMap = new Map(snap.active.map(x => [x.symbol, x]));
  assert.equal(activeMap.get('ALGOUSDT')?.tier, 'A');
  assert.equal(activeMap.get('1000PEPEUSDT')?.tier, 'A');
  assert.equal(activeMap.get('EVAAUSDT')?.tier, 'B');
  assert.equal(activeMap.get('HEIUSDT')?.tier, 'C');
  assert.equal(activeMap.get('BASISUSDT')?.basisPaused, true);
  assert.equal(activeMap.has('BTWUSDT'), false, 'L205 隔离标的必须被排除');
  assert.equal(activeMap.has('FAKEUSDT'), false, '价差 >2% 同名异币必须被排除');
  assert.equal(activeMap.has('BULLAUSDT'), false, '深度不足标的必须被排除');
  assert.ok(snap.excluded.some(e => e.symbol === 'BTWUSDT' && e.category === 'l205'));
  assert.ok(snap.excluded.some(e => e.symbol === 'FAKEUSDT' && e.category === 'identity'));
  assert.ok(snap.excluded.some(e => e.symbol === 'BULLAUSDT' && e.category === 'depth'));
});

// ---- 3. Quoter: Decimal Math, Phase A->B, Momentum Breaker & GTX -5022 -----------------------------

test('挂单网：精确十进制步长、Phase A 撤单未结清不重挂、动量熔断撤近档、GTX -5022 免费拒单记遥测', async () => {
  // Exact decimal math
  assert.equal(commonDecimalStep('0.1', '0.25'), '0.5');
  assert.equal(qtyFromNotional(1000, '0.2000', '10'), '5000');
  assert.equal(priceAtOffsetBps('1.0000', -80, '0.0001', 'floor'), '0.992');
  assert.equal(priceAtOffsetBps('1.0000', 80, '0.0001', 'ceil'), '1.008');

  const dir = tempDir();
  try {
    let clock = 1_700_000_000_000;
    let mono = 10_000;
    const store = openWickStore(dir, () => clock);
    const feed = new BinanceBookFeed({ now: () => clock, monoNow: () => mono });
    feed.setSymbols(['ALGOUSDT']);

    const placed: LimitOrderRequest[] = [];
    const canceled: string[] = [];
    let failCancel = false;
    let rejectGtxOnce = false;

    const aster = makeFakeAsterApi({
      placeLimit: async (_acc, req, opts) => {
        if (rejectGtxOnce) {
          rejectGtxOnce = false;
          opts.beforeSend();
          throw new AsterOrderError('rejected', 'Post Only rejected', POST_ONLY_REJECT_CODE);
        }
        opts.beforeSend();
        placed.push(req);
        return {
          clientOrderId: req.clientOrderId, orderId: `id-${placed.length}`, symbol: req.symbol, side: req.side,
          positionSide: req.positionSide, price: req.price, quantity: req.quantity, filledQuantity: '0', averagePrice: null,
          status: 'new', updateTime: clock,
        };
      },
      cancelOrder: async (_acc, symbol, cid, opts) => {
        opts.beforeSend();
        canceled.push(cid);
        if (failCancel) throw new VenueError('uncertain', 'network timeout');
        return originalReport(store.getOrder(cid)!, 'canceled', clock);
      },
    });

    const quoter = new WickQuoter({
      asterAccountId: '0x0000000000000000000000000000000000000014',
      aster,
      feed,
      store,
      onFill: () => undefined,
      now: () => clock,
    });

    // Feed initial book
    feed.ingestPayload({ s: 'ALGOUSDT', b: '0.1999', B: '1000', a: '0.2001', A: '1000', T: clock });
    const sig = new AbortController().signal;

    // GTX -5022 rejection records telemetry without crashing
    rejectGtxOnce = true;
    await quoter.reconcileAll({
      universe: [SAMPLE_UNIVERSE_ENTRY], config: DEFAULT_WICK_CONFIG, mode: 'live',
      canOpenNew: true, blockedSymbols: new Set(), signal: sig,
    });
    assert.equal(store.telemetrySummary(1, clock).gtxRejectCount, 1);
    assert.equal(placed.length, 1, 'L1 双边 2 档中首档 -5022 拒单，另一边正常挂出');

    // Reconcile again: fills the 2nd slot
    await quoter.reconcileAll({
      universe: [SAMPLE_UNIVERSE_ENTRY], config: DEFAULT_WICK_CONFIG, mode: 'live',
      canOpenNew: true, blockedSymbols: new Set(), signal: sig,
    });
    assert.equal(quoter.activeOrderCount(), 2);

    // Simulate sudden downward crash (-50 bps in 400ms) -> momentum breaker urgently cancels buy T1!
    clock += 400;
    mono += 400;
    const prevCancels = canceled.length;
    feed.ingestPayload({ s: 'ALGOUSDT', b: '0.1989', B: '1000', a: '0.1991', A: '1000', T: clock });
    quoter.handleBookTick(feed.getBook('ALGOUSDT')!, feed.getMomentum('ALGOUSDT'), DEFAULT_WICK_CONFIG, 'live', true, sig);
    await new Promise(r => setTimeout(r, 20));
    assert.ok(canceled.length > prevCancels, '下行动量超过 45bps 须立即撤近档买单');
    assert.ok(store.telemetrySummary(1, clock).momentumCancelCount >= 1);

    // Phase A -> Phase B invariant: when a cancel fails with uncertain timeout, reconcile must NOT place duplicate order on same slot
    failCancel = true;
    const beforeSellPlaced = placed.filter(p => p.side === 'sell').length;
    // Price jumps +80 bps approaching sell T1 -> triggers urgent cancel on sell slots which fails
    clock += 200;
    mono += 200;
    feed.ingestPayload({ s: 'ALGOUSDT', b: '0.2015', B: '1000', a: '0.2017', A: '1000', T: clock });
    await quoter.reconcileAll({
      universe: [SAMPLE_UNIVERSE_ENTRY], config: DEFAULT_WICK_CONFIG, mode: 'live',
      canOpenNew: true, blockedSymbols: new Set(), signal: sig,
    });
    await quoter.reconcileAll({
      universe: [SAMPLE_UNIVERSE_ENTRY], config: DEFAULT_WICK_CONFIG, mode: 'live',
      canOpenNew: true, blockedSymbols: new Set(), signal: sig,
    });
    assert.equal(placed.filter(p => p.side === 'sell').length, beforeSellPlaced, 'Phase A 撤单未获终态前绝不能在同槽位重复下新单');
    await new Promise(r => setTimeout(r, 20));
    feed.stop();
    store.close();
  } finally {
    cleanDir(dir);
  }
});

// ---- 4. Hedger R3 Core: Dedup, Persist-Before-Send (L095), Graded IOC->Market, Unknown Query & Cold Start ----

test('对冲引擎 R3：重复 WS 推送去重、落库失败阻止发单(L095)、分级 IOC->市价兜底、未知查单核验与冷启动恢复', async () => {
  const dir = tempDir();
  try {
    let clock = 1_700_000_000_000;
    const store = openWickStore(dir, () => clock);
    const feed = new BinanceBookFeed({ now: () => clock });
    feed.ingestPayload({ s: 'ALGOUSDT', b: '0.1999', B: '10000', a: '0.2001', A: '10000', T: clock });

    // (A) Duplicate WS fill dedup + graded IOC attempt 1 partial -> attempt 2 filled
    const sentOrders: OrderRequest[] = [];
    const halts: string[] = [];
    const alerts: string[] = [];
    const binance = makeFakeBinanceConnector({
      place: async (_b, req, opts) => {
        opts.beforeSend();
        sentOrders.push(req);
        if (sentOrders.length === 1) {
          // Attempt 1 partial fill (400 of 1000)
          return {
            clientOrderId: req.clientOrderId, remoteId: 'r1', symbol: req.symbol, side: req.side,
            quantity: req.quantity, filledQuantity: '400', averagePrice: '0.2000', status: 'canceled', terminal: true, updatedAt: clock,
          };
        }
        return {
          clientOrderId: req.clientOrderId, remoteId: 'r2', symbol: req.symbol, side: req.side,
          quantity: req.quantity, filledQuantity: req.quantity, averagePrice: '0.1998', status: 'filled', terminal: true, updatedAt: clock,
        };
      },
    });

    const hedger = new WickHedger({
      binance,
      binanceBinding: BINDING,
      feed,
      store,
      getRules: () => SAMPLE_RULES,
      onHaltRequired: r => halts.push(r),
      onAlert: (_c, t) => alerts.push(t),
      now: () => clock,
      sleep: async () => undefined,
    });

    const fillEv = {
      clientOrderId: 'wk-c1-aaa111', exchangeOrderId: 'e1', symbol: 'ALGOUSDT', side: 'buy' as const,
      filledQty: '1000', avgPrice: '0.1960', status: 'filled' as const, tradeTime: clock - 20, receivedAt: clock, mode: 'live' as const,
    };
    const [p1, p2] = await Promise.all([
      hedger.handleAsterFill(fillEv, DEFAULT_WICK_CONFIG, new AbortController().signal),
      hedger.handleAsterFill(fillEv, DEFAULT_WICK_CONFIG, new AbortController().signal), // duplicate!
    ]);
    assert.ok(p1);
    assert.equal(p2, null, '重复 WS 成交推送必须去重返回 null');
    assert.equal(sentOrders.length, 2, '第 1 轮部分成交 400 后，第 2 轮仅补发剩余 600');
    assert.equal(sentOrders[0]!.quantity, '1000');
    assert.equal(sentOrders[1]!.quantity, '600');
    assert.equal(p1.status, 'hedged');
    assert.equal(p1.binanceQty, '1000');
    assert.equal(halts.length, 0);

    // (B) L095: persist failure in insertHedge MUST abort before wire transmission
    let wireCalls = 0;
    const brokenStore = {
      ...store,
      insertHedge: () => { throw new Error('SQLITE_FULL'); },
    };
    const binanceCount = makeFakeBinanceConnector({
      place: async (_b, req, opts) => {
        opts.beforeSend();
        wireCalls++;
        return {
          clientOrderId: req.clientOrderId, remoteId: 'r3', symbol: req.symbol, side: req.side,
          quantity: req.quantity, filledQuantity: req.quantity, averagePrice: '0.2000', status: 'filled', terminal: true, updatedAt: clock,
        };
      },
    });
    const hedgerL095 = new WickHedger({
      binance: binanceCount, binanceBinding: BINDING, feed, store: brokenStore, getRules: () => SAMPLE_RULES,
      onHaltRequired: r => halts.push(r), onAlert: (_c, t) => alerts.push(t), now: () => clock, sleep: async () => undefined,
    });
    const resL095 = await hedgerL095.handleAsterFill(
      { ...fillEv, clientOrderId: 'wk-c1-bbb222', symbol: 'STRKUSDT' },
      DEFAULT_WICK_CONFIG,
      new AbortController().signal,
    );
    assert.equal(wireCalls, 0, '落库失败时绝不能向交易所发单 (L095)');
    assert.equal(resL095?.status, 'attention');
    assert.ok(halts.length >= 1);

    // (C) Uncertain timeout -> bounded query recovers settled fill without sending a 2nd order
    let placeAttempt = 0;
    let queryCount = 0;
    const binanceUncertain = makeFakeBinanceConnector({
      place: async (_b, _req, opts) => {
        opts.beforeSend();
        placeAttempt++;
        throw new VenueError('uncertain', 'socket hang up');
      },
      query: async (_b, req) => {
        queryCount++;
        if (queryCount === 1) return null;
        return {
          clientOrderId: req.clientOrderId, remoteId: 'r-recov', symbol: req.symbol, side: req.side,
          quantity: req.quantity, filledQuantity: req.quantity, averagePrice: '0.2000', status: 'filled', terminal: true, updatedAt: clock,
        };
      },
    });
    const hedgerUnk = new WickHedger({
      binance: binanceUncertain, binanceBinding: BINDING, feed, store, getRules: () => SAMPLE_RULES,
      onHaltRequired: r => halts.push(r), onAlert: (_c, t) => alerts.push(t), now: () => clock, sleep: async () => undefined,
    });
    const resUnk = await hedgerUnk.handleAsterFill(
      { ...fillEv, clientOrderId: 'wk-c1-ccc333', symbol: 'PENGUUSDT' },
      DEFAULT_WICK_CONFIG,
      new AbortController().signal,
    );
    assert.equal(placeAttempt, 1, '结果未知时绝不重发第二单');
    assert.equal(queryCount, 2);
    assert.equal(resUnk?.status, 'hedged');

    // (D) Cold-start recovery on persisted `inflight` hedge whose query stays not-found with mismatching live position -> attention + requiresHalt
    store.upsertPosition({
      id: '33333333-3333-4333-8333-333333333333', mode: 'live', symbol: 'EVAAUSDT', direction: 'long_aster', status: 'hedging',
      asterQty: '500', asterAvgPrice: '1.0000', asterClosedQty: '0', asterCloseAvgPrice: null,
      binanceQty: '0', binanceAvgPrice: null, binanceClosedQty: '0', binanceCloseAvgPrice: null,
      residualQty: '0', entrySpreadBps: null, exitSpreadBps: null, realizedPnlUsd: null, feesUsd: null, netPnlUsd: null,
      openedAt: clock, hedgedAt: null, unwindingAt: null, closedAt: null, attentionReason: null, updatedAt: clock,
    });
    store.insertHedge({
      clientOrderId: 'wh-h1-cold1234', positionId: '33333333-3333-4333-8333-333333333333', mode: 'live', role: 'hedge',
      attempt: 1, symbol: 'EVAAUSDT', side: 'sell', orderType: 'LIMIT_IOC', limitPrice: '0.9965', qty: '500',
      filledQty: '0', avgPrice: null, feeUsd: null, status: 'inflight', remoteId: null, sentAt: clock, ackAt: null, fillTriggerAt: clock, error: null,
    });
    const binanceMismatch = makeFakeBinanceConnector({
      query: async () => null,
      account: async () => ({
        venue: 'binance', accountId: '10008899', positionModes: {}, openOrders: [], receivedAt: clock,
        positions: [{ symbol: 'EVAAUSDT', side: 'short', quantity: '500' }], // mismatch vs DB binanceQty=0!
      }),
    });
    const hedgerCold = new WickHedger({
      binance: binanceMismatch, binanceBinding: BINDING, feed, store, getRules: () => SAMPLE_RULES,
      onHaltRequired: r => halts.push(r), onAlert: (_c, t) => alerts.push(t), now: () => clock, sleep: async () => undefined,
    });
    const report = await hedgerCold.recoverUnsettledHedges(new AbortController().signal);
    assert.equal(report.requiresHalt, true);
    assert.equal(store.getPosition('33333333-3333-4333-8333-333333333333')?.status, 'attention');
    store.close();
  } finally {
    cleanDir(dir);
  }
});

// ---- 5. Unwinder: Scheme A Maker->Binance IOC, Force Unwind & Attention Dismissal ------------------

test('回归平仓引擎：方案 A Aster Maker 成交触发 Binance IOC 秒跟、精确净盈亏与人工归档', async () => {
  const dir = tempDir();
  try {
    let clock = 1_700_000_000_000;
    const store = openWickStore(dir, () => clock);
    const feed = new BinanceBookFeed({ now: () => clock });
    feed.ingestPayload({ s: 'ALGOUSDT', b: '0.2000', B: '10000', a: '0.2002', A: '10000', T: clock });

    const binanceUnwindOrders: OrderRequest[] = [];
    const asterMakerOrders: LimitOrderRequest[] = [];

    const binance = makeFakeBinanceConnector({
      place: async (_b, req, opts) => {
        opts.beforeSend();
        binanceUnwindOrders.push(req);
        return {
          clientOrderId: req.clientOrderId, remoteId: 'bn-u1', symbol: req.symbol, side: req.side,
          quantity: req.quantity, filledQuantity: req.quantity, averagePrice: '0.2001', status: 'filled', terminal: true, updatedAt: clock,
        };
      },
    });
    const hedger = new WickHedger({
      binance, binanceBinding: BINDING, feed, store, getRules: () => SAMPLE_RULES,
      onHaltRequired: () => undefined, onAlert: () => undefined, now: () => clock,
    });
    const aster = makeFakeAsterApi({
      placeLimit: async (_acc, req, opts) => {
        opts.beforeSend();
        asterMakerOrders.push(req);
        return {
          clientOrderId: req.clientOrderId, orderId: 'ast-u1', symbol: req.symbol, side: req.side, positionSide: req.positionSide,
          price: req.price, quantity: req.quantity, filledQuantity: '0', averagePrice: null, status: 'new', updateTime: clock,
        };
      },
    });
    const unwinder = new WickUnwinder({
      asterAccountId: '0x0000000000000000000000000000000000000014',
      aster, binance, hedger, feed, store, getUniverseEntry: () => SAMPLE_UNIVERSE_ENTRY,
      onHaltRequired: () => undefined, onAlert: () => undefined, now: () => clock,
    });

    // Insert a hedged long_aster position entered at 120 bps discount (Aster 0.1976, Binance 0.2000)
    const posId = '44444444-4444-4444-8444-444444444444';
    store.upsertPosition({
      id: posId, mode: 'live', symbol: 'ALGOUSDT', direction: 'long_aster', status: 'hedged',
      asterQty: '1000', asterAvgPrice: '0.1976', asterClosedQty: '0', asterCloseAvgPrice: null,
      binanceQty: '1000', binanceAvgPrice: '0.2000', binanceClosedQty: '0', binanceCloseAvgPrice: null,
      residualQty: '0', entrySpreadBps: 121.46, exitSpreadBps: null, realizedPnlUsd: null, feesUsd: null, netPnlUsd: null,
      openedAt: clock - 30_000, hedgedAt: clock - 29_950, unwindingAt: null, closedAt: null, attentionReason: null, updatedAt: clock - 29_950,
    });

    // Spread has reverted to ~10 bps <= 15 bps -> Scheme A places GTX reduceOnly on Aster
    await unwinder.tick(DEFAULT_WICK_CONFIG, new AbortController().signal);
    assert.equal(asterMakerOrders.length, 1);
    assert.equal(asterMakerOrders[0]!.timeInForce, 'GTX');
    assert.equal(asterMakerOrders[0]!.reduceOnly, true);

    // Aster maker unwind order fills -> Binance reduceOnly IOC fires immediately & position closes cleanly!
    const cid = asterMakerOrders[0]!.clientOrderId;
    await unwinder.handleAsterUnwindUpdate({
      clientOrderId: cid, orderId: 'ast-u1', symbol: 'ALGOUSDT', side: 'sell', positionSide: 'BOTH',
      price: '0.2001', quantity: '1000', filledQuantity: '1000', averagePrice: '0.2001', status: 'filled', updateTime: clock + 500,
    }, DEFAULT_WICK_CONFIG, new AbortController().signal);

    assert.equal(binanceUnwindOrders.length, 1);
    assert.equal(binanceUnwindOrders[0]!.reduceOnly, true);
    assert.equal(binanceUnwindOrders[0]!.side, 'buy');
    const finalPos = store.getPosition(posId)!;
    assert.equal(finalPos.status, 'closed');
    assert.ok(Number(finalPos.netPnlUsd) > 2.0, `预期净赚 >$2，实际 ${finalPos.netPnlUsd}`);

    // Sanity check PnL calculation
    const pnlCheck = computePositionPnl(finalPos, '0');
    assert.equal(pnlCheck.netPnlUsd, finalPos.netPnlUsd);

    // Manual dismiss of an attention position
    const attnId = '55555555-5555-4555-8555-555555555555';
    store.upsertPosition({ ...finalPos, id: attnId, status: 'attention', closedAt: null, attentionReason: '单边异常' });
    const dismissed = unwinder.dismissAttention(attnId, '已手工平清');
    assert.equal(dismissed.status, 'closed');
    assert.match(dismissed.attentionReason ?? '', /已手工平清/);
    store.close();
  } finally {
    cleanDir(dir);
  }
});

// ---- 6. Engine, HTTP, Idempotency (L204), Session Guard (L202), Cold Start & Read-Token 403 -------

test('总控引擎与 HTTP：只读令牌 403、双向持仓拒绝实盘、幂等重放/冲突 409、修订与会话冲突 409、冷启动清孤儿挂单', async () => {
  const dir = tempDir();
  try {
    const canceledOrphans: string[] = [];
    let posMode: 'one-way' | 'hedge' = 'hedge';
    const aster = makeFakeAsterApi({
      getPositionMode: async () => posMode,
      allOpenOrdersDetailed: async () => [{
        symbol: 'ALGOUSDT', clientOrderId: 'wk-c1-orphan99', orderId: 'o99', side: 'buy', positionSide: 'BOTH',
        price: '0.19', quantity: '100', filledQuantity: '0', status: 'new',
      }],
      cancelOrder: async (_acc, symbol, cid, opts) => {
        opts.beforeSend();
        canceledOrphans.push(cid);
        return { clientOrderId: cid, orderId: 'o99', symbol, side: 'buy', positionSide: 'BOTH', price: '0.19', quantity: '100', filledQuantity: '0', averagePrice: null, status: 'canceled', updateTime: Date.now() };
      },
    });

    const engine = new WickEngine({
      dataDir: dir,
      asterAccountName: 'wick',
      asterAccountId: '0x0000000000000000000000000000000000000014',
      binanceSource: 'oil',
      binanceBinding: BINDING,
      aster,
      binance: makeFakeBinanceConnector(),
      fetchImpl: (async () => new Response(JSON.stringify({ symbols: [] }), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch,
      l205Check: async () => ({ blocked: new Map() }),
      wsFactory: () => ({ readyState: 1, addEventListener: () => undefined, removeEventListener: () => undefined, close: () => undefined }),
    });

    await engine.initialize(new AbortController().signal);
    assert.deepEqual(canceledOrphans, ['wk-c1-orphan99'], '冷启动必须清理遗留 wk-* 孤儿挂单');
    assert.equal(engine.stateView().status, 'stopped', '冷启动绝不自动进入 running');

    const http = asterWickHttp(engine);
    const reader = asterWickTradeRequests(engine);
    const callRoute = async (method: 'GET' | 'POST', path: string, body?: unknown, access: 'session' | 'read-token' = 'session', sessionId = 'sess-1') => {
      const route = http.routes.find(r => r.method === method && (typeof r.path === 'string' ? r.path === path : r.path.test(path)))!;
      const m = route.path instanceof RegExp ? route.path.exec(path) : null;
      return await route.handle({
        url: new URL(`http://x${path}`),
        method,
        params: m ? m.slice(1) : [],
        signal: new AbortController().signal,
        ...(access === 'session' ? { access: 'session' as const, sessionId } : { access: 'read-token' as const }),
        readJson: async () => body,
        guardReply: () => undefined,
      });
    };

    // Read-only token must get 403
    await assert.rejects(
      () => callRoute('GET', '/api/aster-wick/state', undefined, 'read-token'),
      (err: unknown) => err instanceof ContractError && err.status === 403,
    );

    // Live start refused when Aster is in hedge mode
    await assert.rejects(
      () => callRoute('POST', '/api/aster-wick/start', { requestId: 'req-live-1', mode: 'live', confirmLive: true }),
      (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'position_mode_mismatch',
    );

    // Shadow start succeeds + idempotent replay returns same sessionId + reused with different payload returns 409
    const r1 = await callRoute('POST', '/api/aster-wick/start', { requestId: 'req-sh-1', mode: 'shadow' });
    assert.equal(r1.kind, undefined);
    const s1 = (r1 as { status: number; body: { sessionId: string; status: string } }).body;
    assert.equal(s1.status, 'shadow');
    const r1Replay = await callRoute('POST', '/api/aster-wick/start', { requestId: 'req-sh-1', mode: 'shadow' });
    assert.equal((r1Replay as { body: { sessionId: string } }).body.sessionId, s1.sessionId);
    await assert.rejects(
      () => callRoute('POST', '/api/aster-wick/start', { requestId: 'req-sh-1', mode: 'live', confirmLive: true }),
      (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'request_reused',
    );

    // TradeRequestStatusReader returns accepted receipt for same session, unknown for another session
    const receipt = await reader.read({ domain: 'aster-wick', operation: 'start', requestId: 'req-sh-1' }, { subject: 'sess-1', signal: new AbortController().signal });
    assert.equal(receipt.state, 'accepted');
    const otherReceipt = await reader.read({ domain: 'aster-wick', operation: 'start', requestId: 'req-sh-1' }, { subject: 'sess-2', signal: new AbortController().signal });
    assert.equal(otherReceipt.state, 'unknown');

    // Missing or malformed expectedSessionId returns 400; wrong session returns 409
    await assert.rejects(
      () => callRoute('POST', '/api/aster-wick/pause', { requestId: 'req-p-missing' }),
      (err: unknown) => err instanceof ContractError && err.status === 400,
    );
    await assert.rejects(
      () => callRoute('POST', '/api/aster-wick/pause', { requestId: 'req-p-badfmt', expectedSessionId: 'bad-session' }),
      (err: unknown) => err instanceof ContractError && err.status === 400 && err.code === 'invalid_session_id',
    );
    await assert.rejects(
      () => callRoute('POST', '/api/aster-wick/pause', { requestId: 'req-p-stale', expectedSessionId: 'wk-s-999-1' }),
      (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'session_conflict',
    );

    // Config save increments revision; stale expectedRevision returns 409 AND persists rejected receipt
    const cfgSave = await callRoute('POST', '/api/aster-wick/config', {
      requestId: 'req-cfg-1', expectedRevision: 1, config: { ...DEFAULT_WICK_CONFIG, maxSymbols: 25 },
    });
    assert.equal((cfgSave as { body: { configRevision: number; config: WickConfig } }).body.configRevision, 2);
    await assert.rejects(
      () => callRoute('POST', '/api/aster-wick/config', {
        requestId: 'req-cfg-2', expectedRevision: 1, config: { ...DEFAULT_WICK_CONFIG, maxSymbols: 20 },
      }),
      (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'revision_conflict',
    );
    const rejReceipt = await reader.read(
      { domain: 'aster-wick', operation: 'config', requestId: 'req-cfg-2' },
      { subject: 'sess-1', signal: new AbortController().signal },
    );
    assert.equal(rejReceipt.state, 'rejected');
    assert.equal(rejReceipt.code, 'precondition_failed');

    // Switch Aster to one-way and verify live start passes
    posMode = 'one-way';
    const liveRes = await callRoute('POST', '/api/aster-wick/start', { requestId: 'req-live-ok', mode: 'live', confirmLive: true });
    assert.equal((liveRes as { body: { status: string } }).body.status, 'running');
    assert.ok(engine.busy().length > 0, '实盘运行中 busy() 必须阻塞停用模块');

    await engine.drain();
    assert.equal(engine.stateView().status, 'stopped');
  } finally {
    cleanDir(dir);
  }
});

// ---- 7. Frontend Pure Form Helpers -----------------------------------------------------------------

test('前端纯函数 aster-wick-form：草稿校验边界、黑白名单规范化、实盘拦截与确认文案', () => {
  const draft = configToDraft(DEFAULT_WICK_CONFIG);
  const ok = validateDraft(draft, DEFAULT_WICK_CONFIG);
  assert.equal(ok.ok, true);

  // Out-of-range tier bps rejected
  const badTier = validateDraft({ ...draft, tierABps: '15' }, DEFAULT_WICK_CONFIG);
  assert.equal(badTier.ok, false);
  if (!badTier.ok) assert.ok(badTier.errors.some(e => e.includes('20 到 900')));

  // minAsterFreeMarginRatioPct bounds (10–90%)
  assert.equal(validateDraft({ ...draft, minAsterFreeMarginRatioPct: '5' }, DEFAULT_WICK_CONFIG).ok, false);
  assert.equal(validateDraft({ ...draft, minAsterFreeMarginRatioPct: '95' }, DEFAULT_WICK_CONFIG).ok, false);
  const okMargin = validateDraft({ ...draft, minAsterFreeMarginRatioPct: '35' }, DEFAULT_WICK_CONFIG);
  assert.equal(okMargin.ok, true);
  if (okMargin.ok) assert.equal(okMargin.config.minAsterFreeMarginRatio, 0.35);

  // Hedge slip2 < slip1 rejected
  const badSlip = validateDraft({ ...draft, hedgeSlip1Bps: '90', hedgeSlip2Bps: '50' }, DEFAULT_WICK_CONFIG);
  assert.equal(badSlip.ok, false);

  // Symbol normalization
  assert.deepEqual(parseSymbolInput('algo, penguUSDT; 1000shib\nALGO'), ['ALGOUSDT', 'PENGUUSDT', '1000SHIBUSDT']);

  // Live blocker & confirm text
  const mockState = {
    status: 'stopped' as const,
    mode: 'shadow' as const,
    sessionId: 'wk-s-1',
    configRevision: 1,
    config: DEFAULT_WICK_CONFIG,
    asterAccountName: 'wick',
    asterAccountId: '0x111122223333444455556666777788889999abcd',
    binanceSource: 'oil' as const,
    binanceAccountId: '10008899',
    binanceAccountMode: 'portfolio-margin',
    haltReason: null,
    pauseReason: null,
    lossCooldownUntil: null,
    recoveryNotice: null,
    marginGuarded: false,
    wsOutageGuarded: false,
    asterStreamHealthy: true,
    feedHealth: { connected: true, subscribedCount: 35, activeConnections: 1, startedAt: 1, lastMessageAt: 1, lastMessageAgeMs: 12, stableSince: 1, outageCount: 0, lastError: null },
    balances: { asterAvailableUsd: '20000', asterMarginUsd: '25000', asterFreeRatio: 0.8, binanceAvailableUsd: '87000', binanceEquityUsd: '99300', updatedAt: 1 },
    marginBudget: {
      active: false, enterBudgetUsd: 0, retainBudgetUsd: 0, occupiedQuoteMarginUsd: 0, positionMarginUsd: 0,
      quoteMarginFactor: 1 as const, balanceStale: false, degradedLeverageSymbols: 0, skippedSymbols: 0, trimmedSymbols: 0,
    },
    exposure: { activeQuotesCount: 0, activeQuotesNotionalUsd: 0, openPositionsCount: 0, openPositionsNotionalUsd: 0, activePositionSymbols: [], attentionCount: 1 },
    todayStats: { netPnlUsd: 0, wins: 0, losses: 0, total: 0, consecutiveLosses: 0 },
    liveTodayStats: { netPnlUsd: 0, wins: 0, losses: 0, total: 0, consecutiveLosses: 0 },
    positions: [],
    activeQuotes: [],
    recording: {
      enabled: true,
      active: false,
      sessionId: null,
      retentionDays: 7,
      written: { books: 0, trades: 0, events: 0, scans: 0 },
      dropped: 0,
      pending: 0,
      bytes: null,
      freeBytes: null,
      full: false,
      lastWriteAt: null,
      checkedAt: null,
      error: null,
      dbFile: 'aster-wick-recording.sqlite',
    },
    busyReasons: [],
    updatedAt: 1,
  };
  assert.match(liveStartBlocker(mockState) ?? '', /待人工核对/);
  const confirm = liveStartConfirmText({ ...mockState, exposure: { ...mockState.exposure, attentionCount: 0 } });
  assert.match(confirm, /L205 同账户隔离/);
  assert.match(confirm, /Maker 优先/);
  assert.match(confirm, /自动恢复实盘/);

  // Parity checks (Frontend P1-3 / P1-4 / P2-3)
  assert.ok(ok.ok);
  if (ok.ok) assert.doesNotThrow(() => normalizeWickConfig(ok.config));
  const badDeny = validateDraft({ ...draft, denylistText: 'BULLA-USDT' }, DEFAULT_WICK_CONFIG);
  assert.equal(badDeny.ok, false);
  const badMax = validateDraft({ ...draft, tierAUsd: '3000', tierAMaxSideUsd: '2500' }, DEFAULT_WICK_CONFIG);
  assert.equal(badMax.ok, false);
  const badShrinkB = validateDraft({ ...draft, tierBBps: '40', shrinkTriggerBps: '40' }, DEFAULT_WICK_CONFIG);
  assert.equal(badShrinkB.ok, false);
  assert.equal(configToDraft({ ...DEFAULT_WICK_CONFIG, exitCaptureRatio: 0.725 }).exitCaptureRatioPct, '72.5');
  // Daily loss blocker triggers in shadow mode using liveTodayStats
  const shadowBlocked = liveStartBlocker({
    ...mockState,
    mode: 'shadow',
    exposure: { ...mockState.exposure, attentionCount: 0 },
    liveTodayStats: { netPnlUsd: -500, wins: 0, losses: 2, total: 2, consecutiveLosses: 2 },
  });
  assert.match(shadowBlocked ?? '', /日亏上限/);
});

// ---- 8. R3 Round-1 Remediation Failure-Path Regression Suite ---------------------------------------

test('R3 P0-1：跨重启落库成交去重（wk-c 与 wk-u 绝不重复对冲/平仓）+ 冷启动孤儿成交与缺漏活动单补对冲', async () => {
  const dir = tempDir();
  try {
    let clock = 1_700_000_000_000;
    const feed = new BinanceBookFeed({ now: () => clock });
    feed.ingestPayload({ s: 'ALGOUSDT', b: '0.1999', B: '10000', a: '0.2001', A: '10000', T: clock });

    let bnCalls = 0;
    const binance = makeFakeBinanceConnector({
      place: async (_b, req, opts) => {
        opts.beforeSend();
        bnCalls++;
        return {
          clientOrderId: req.clientOrderId, remoteId: `bn-${bnCalls}`, symbol: req.symbol, side: req.side,
          quantity: req.quantity, filledQuantity: req.quantity, averagePrice: '0.2000', status: 'filled', terminal: true, updatedAt: clock,
        };
      },
    });

    // Pass 1: handle entry fill and close SQLite
    const originalAccount = { asterUser: '0x0000000000000000000000000000000000000014', binanceSource: 'oil' as const, binanceAccountId: BINDING.accountId };
    const store1 = openWickStore(dir, () => clock, originalAccount);
    const hedger1 = new WickHedger({
      binance, binanceBinding: BINDING, feed, store: store1, getRules: () => SAMPLE_RULES,
      onHaltRequired: () => undefined, onAlert: () => undefined, now: () => clock, sleep: async () => undefined,
    });
    const entryEv = {
      clientOrderId: 'wk-c1-restart1', exchangeOrderId: 'ex-1', symbol: 'ALGOUSDT', side: 'buy' as const,
      filledQty: '500', avgPrice: '0.1970', status: 'filled' as const, tradeTime: clock - 10, receivedAt: clock, mode: 'live' as const,
    };
    const p1 = await hedger1.handleAsterFill(entryEv, DEFAULT_WICK_CONFIG, new AbortController().signal);
    assert.equal(p1?.status, 'hedged');
    assert.equal(bnCalls, 1);
    store1.close();

    // Pass 2: reopen SQLite with fresh WickHedger (empty in-memory map) and replay same fill -> MUST NOT re-hedge!
    const store2 = openWickStore(dir, () => clock, originalAccount);
    const hedger2 = new WickHedger({
      binance, binanceBinding: BINDING, feed, store: store2, getRules: () => SAMPLE_RULES,
      onHaltRequired: () => undefined, onAlert: () => undefined, now: () => clock, sleep: async () => undefined,
    });
    const p2 = await hedger2.handleAsterFill(entryEv, DEFAULT_WICK_CONFIG, new AbortController().signal);
    assert.equal(p2, null, '跨重启重放已落账的 wk-c 成交必须返回 null');
    assert.equal(bnCalls, 1, '绝不能对已对冲过的 Aster 成交重复发 Binance 对冲单');

    // Cold-start orphan fill recovery: DB has an active order missing from openOrders, queryOrder reports filled -> recovered!
    store2.upsertOrder({
      clientOrderId: 'wk-c1-dbmiss', exchangeOrderId: 'ex-miss', mode: 'live', role: 'catch',
      symbol: 'ALGOUSDT', side: 'buy', tier: 1, price: '0.1970', qty: '300', filledQty: '0', accountedQty: '0',
      avgPrice: null, anchorPrice: '0.2000', targetBps: 150, status: 'new', positionId: null,
      createdAt: clock - 5000, updatedAt: clock - 5000, closedAt: null,
    });
    store2.close();

    let recoveredBnQty = '0';
    const asterCold = makeFakeAsterApi({
      allOpenOrdersDetailed: async () => [],
      queryOrder: async (_acc, symbol, cid) => cid === 'wk-c1-dbmiss'
        ? {
            clientOrderId: cid, orderId: 'ex-miss', symbol, side: 'buy', positionSide: 'BOTH',
            price: '0.1970', quantity: '300', filledQuantity: '300', averagePrice: '0.1970', status: 'filled', updateTime: clock,
          }
        : null,
    });
    const binanceCold = makeFakeBinanceConnector({
      place: async (_b, req, opts) => {
        opts.beforeSend();
        recoveredBnQty = req.quantity;
        return {
          clientOrderId: req.clientOrderId, remoteId: 'bn-cold', symbol: req.symbol, side: req.side,
          quantity: req.quantity, filledQuantity: req.quantity, averagePrice: '0.2000', status: 'filled', terminal: true, updatedAt: clock,
        };
      },
    });
    const engineCold = new WickEngine({
      dataDir: dir, asterAccountName: 'wick', asterAccountId: '0x0000000000000000000000000000000000000014',
      binanceSource: 'oil', binanceBinding: BINDING, aster: asterCold, binance: binanceCold,
      fetchImpl: (async () => new Response(JSON.stringify({ symbols: [] }), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch,
      l205Check: async () => ({ blocked: new Map() }),
      wsFactory: () => ({ readyState: 1, addEventListener: () => undefined, removeEventListener: () => undefined, close: () => undefined }),
      now: () => clock,
    });
    engineCold.feed.ingestPayload({ s: 'ALGOUSDT', b: '0.1999', B: '10000', a: '0.2001', A: '10000', T: clock });
    await engineCold.initialize(new AbortController().signal);
    assert.equal(recoveredBnQty, '300', '冷启动发现停机期间已成交的 wk-c 单须自动补对冲');
    await engineCold.drain();
  } finally {
    cleanDir(dir);
  }
});

test('R3 P0-2 & P1-5：方案 B 强平与并发 WS 推单单次记账、uncertain 查单恢复、掉出选币池动态规则兜底、归档不污染连亏统计', async () => {
  const dir = tempDir();
  try {
    let clock = 1_700_000_000_000;
    const store = openWickStore(dir, () => clock);
    const feed = new BinanceBookFeed({ now: () => clock });
    feed.ingestPayload({ s: 'ALGOUSDT', b: '0.2000', B: '10000', a: '0.2002', A: '10000', T: clock });

    let binanceUnwindCalls = 0;
    let lastUnwindCid = '';
    let triggerWsDuringPlace: (() => Promise<void>) | null = null;
    const binance = makeFakeBinanceConnector({
      place: async (_b, req, opts) => {
        opts.beforeSend();
        binanceUnwindCalls++;
        return {
          clientOrderId: req.clientOrderId, remoteId: `bn-u-${binanceUnwindCalls}`, symbol: req.symbol, side: req.side,
          quantity: req.quantity, filledQuantity: req.quantity, averagePrice: '0.2001', status: 'filled', terminal: true, updatedAt: clock,
        };
      },
    });
    const aster = makeFakeAsterApi({
      placeLimit: async (_acc, req, opts) => {
        opts.beforeSend();
        lastUnwindCid = req.clientOrderId;
        if (triggerWsDuringPlace) {
          const fn = triggerWsDuringPlace;
          triggerWsDuringPlace = null;
          await fn();
        }
        return {
          clientOrderId: req.clientOrderId, orderId: 'ast-u-race', symbol: req.symbol, side: req.side, positionSide: req.positionSide,
          price: req.price, quantity: req.quantity, filledQuantity: req.quantity, averagePrice: '0.2001', status: 'filled', updateTime: clock,
        };
      },
    });
    const hedger = new WickHedger({
      binance, binanceBinding: BINDING, feed, store, getRules: () => SAMPLE_RULES,
      onHaltRequired: () => undefined, onAlert: () => undefined, now: () => clock, sleep: async () => undefined,
    });
    // Symbol intentionally NOT in universe (getUniverseEntry returns undefined) to verify dynamic rule fallback!
    const unwinder = new WickUnwinder({
      asterAccountId: '0x0000000000000000000000000000000000000014',
      aster, binance, hedger, feed, store, getUniverseEntry: () => undefined,
      onHaltRequired: () => undefined, onAlert: () => undefined, now: () => clock,
    });

    const posId = '66666666-6666-4666-8666-666666666666';
    store.upsertPosition({
      id: posId, mode: 'live', symbol: 'ALGOUSDT', direction: 'long_aster', status: 'hedged',
      asterQty: '1000', asterAvgPrice: '0.1976', asterClosedQty: '0', asterCloseAvgPrice: null,
      binanceQty: '1000', binanceAvgPrice: '0.2000', binanceClosedQty: '0', binanceCloseAvgPrice: null,
      residualQty: '0', entrySpreadBps: 120, exitSpreadBps: null, realizedPnlUsd: null, feesUsd: null, netPnlUsd: null,
      openedAt: clock - 30_000, hedgedAt: clock - 29_950, unwindingAt: null, closedAt: null, attentionReason: null, updatedAt: clock - 29_950,
    });

    // Inject concurrent Aster WS filled push BEFORE placeLimit HTTP response returns
    triggerWsDuringPlace = async () => {
      await unwinder.handleAsterUnwindUpdate({
        clientOrderId: lastUnwindCid, orderId: 'ast-u-race', symbol: 'ALGOUSDT', side: 'sell', positionSide: 'BOTH',
        price: '0.2001', quantity: '1000', filledQuantity: '1000', averagePrice: '0.2001', status: 'filled', updateTime: clock,
      }, DEFAULT_WICK_CONFIG, new AbortController().signal);
    };
    const closed = await unwinder.forceUnwind(posId, DEFAULT_WICK_CONFIG, new AbortController().signal);
    assert.equal(closed.status, 'closed');
    assert.equal(closed.asterClosedQty, '1000', '并发 WS + HTTP 应答绝不能双重累加 asterClosedQty');
    assert.equal(closed.binanceClosedQty, '1000');
    assert.equal(binanceUnwindCalls, 1, '绝不能对同一平仓成交重复发 Binance 平仓单');

    // Aster uncertain IOC recovered via queryOrder without duplicate Aster order
    let asterPlaceCount = 0;
    const asterUnc = makeFakeAsterApi({
      placeLimit: async (_acc, req, opts) => {
        opts.beforeSend();
        asterPlaceCount++;
        lastUnwindCid = req.clientOrderId;
        throw new VenueError('uncertain', 'socket reset');
      },
      queryOrder: async (_acc, symbol, cid) => ({
        clientOrderId: cid, orderId: 'ast-unc-1', symbol, side: 'sell', positionSide: 'BOTH',
        price: '0.2001', quantity: '500', filledQuantity: '500', averagePrice: '0.2001', status: 'filled', updateTime: clock,
      }),
    });
    const unwinderUnc = new WickUnwinder({
      asterAccountId: '0x0000000000000000000000000000000000000014',
      aster: asterUnc, binance, hedger, feed, store, getUniverseEntry: () => SAMPLE_UNIVERSE_ENTRY,
      onHaltRequired: () => undefined, onAlert: () => undefined, now: () => clock,
    });
    const posUncId = '77777777-7777-4777-8777-777777777777';
    store.upsertPosition({
      id: posUncId, mode: 'live', symbol: 'ALGOUSDT', direction: 'long_aster', status: 'hedged',
      asterQty: '500', asterAvgPrice: '0.1976', asterClosedQty: '0', asterCloseAvgPrice: null,
      binanceQty: '500', binanceAvgPrice: '0.2000', binanceClosedQty: '0', binanceCloseAvgPrice: null,
      residualQty: '0', entrySpreadBps: 120, exitSpreadBps: null, realizedPnlUsd: null, feesUsd: null, netPnlUsd: null,
      openedAt: clock - 30_000, hedgedAt: clock - 29_950, unwindingAt: null, closedAt: null, attentionReason: null, updatedAt: clock - 29_950,
    });
    const closedUnc = await unwinderUnc.forceUnwind(posUncId, DEFAULT_WICK_CONFIG, new AbortController().signal);
    assert.equal(asterPlaceCount, 1);
    assert.equal(closedUnc.status, 'closed');

    // dismissAttention keeps netPnlUsd null and MUST NOT alter daily wins/consecutiveLosses (Backend P2-1)
    const lossId = '88888888-8888-4888-8888-888888888888';
    store.upsertPosition({
      ...closed, id: lossId, closedAt: clock + 10, netPnlUsd: '-5.0000', realizedPnlUsd: '-4.0000', feesUsd: '1.0000',
    });
    const dayStart = clock - 3_600_000;
    const statsBefore = store.dailyClosedStats(dayStart, 'live');
    assert.equal(statsBefore.consecutiveLosses, 1);
    const attnId = '99999999-9999-4999-8999-999999999999';
    store.upsertPosition({
      ...closed, id: attnId, status: 'attention', closedAt: null, netPnlUsd: null, attentionReason: '人工处置测试',
    });
    const dismissed = unwinder.dismissAttention(attnId, '人工平清');
    assert.equal(dismissed.netPnlUsd, null);
    const statsAfter = store.dailyClosedStats(dayStart, 'live');
    assert.equal(statsAfter.consecutiveLosses, 1, '人工归档绝不能把连续亏损次数清零');
    assert.equal(statsAfter.total, statsBefore.total, '人工归档不应计入有效胜率笔数');
    store.close();
  } finally {
    cleanDir(dir);
  }
});

test('R3 P0-3 & P0-5：部分对冲立即落账防丢、10s 有效期内拒判拒单、Quoter 单调合并防 WS 抢跑回退与 -2011 查单报错锁槽', async () => {
  const dir = tempDir();
  try {
    let clock = 1_700_000_000_000;
    const store = openWickStore(dir, () => clock);
    const feed = new BinanceBookFeed({ now: () => clock });
    feed.ingestPayload({ s: 'ALGOUSDT', b: '0.1999', B: '10000', a: '0.2001', A: '10000', T: clock });

    // (A) Attempt 1 partial fill 400 -> Attempt 2 uncertain & null before 10s validity -> persists 400 & halts (no 3rd order!)
    let attempts = 0;
    const halts: string[] = [];
    const binance = makeFakeBinanceConnector({
      place: async (_b, req, opts) => {
        opts.beforeSend();
        attempts++;
        if (attempts === 1) {
          return {
            clientOrderId: req.clientOrderId, remoteId: 'r1', symbol: req.symbol, side: req.side,
            quantity: req.quantity, filledQuantity: '400', averagePrice: '0.2000', status: 'canceled', terminal: true, updatedAt: clock,
          };
        }
        throw new VenueError('uncertain', 'timeout');
      },
      query: async () => null, // stays null while clock has NOT crossed 10s requestValidityMs!
    });
    const hedger = new WickHedger({
      binance, binanceBinding: BINDING, feed, store, getRules: () => SAMPLE_RULES,
      onHaltRequired: r => halts.push(r), onAlert: () => undefined, now: () => clock, sleep: async () => undefined,
    });
    const res = await hedger.handleAsterFill({
      clientOrderId: 'wk-c1-partunc', exchangeOrderId: 'e1', symbol: 'ALGOUSDT', side: 'buy',
      filledQty: '1000', avgPrice: '0.1960', status: 'filled', tradeTime: clock - 10, receivedAt: clock, mode: 'live',
    }, DEFAULT_WICK_CONFIG, new AbortController().signal);
    assert.equal(attempts, 2, '10s 有效期内 query 返回 null 绝不误判为 rejected 而重发第 3 单');
    assert.equal(res?.status, 'attention');
    assert.equal(res?.binanceQty, '400', '第 1 轮已成交的 400 必须已落库，绝不丢失为 0');
    assert.ok(halts.length >= 1);

    // (B) Quoter P0-5: WS filled arrives before placeLimit HTTP response -> monotonic merge preserves filled
    let wsHook: ((cid: string) => void) | null = null;
    const asterRace = makeFakeAsterApi({
      placeLimit: async (_acc, req, opts) => {
        opts.beforeSend();
        if (wsHook) {
          const fn = wsHook;
          wsHook = null;
          fn(req.clientOrderId);
        }
        return {
          clientOrderId: req.clientOrderId, orderId: 'q1', symbol: req.symbol, side: req.side, positionSide: req.positionSide,
          price: req.price, quantity: req.quantity, filledQuantity: '0', averagePrice: null, status: 'new', updateTime: clock,
        };
      },
    });
    const quoter = new WickQuoter({
      asterAccountId: '0x0000000000000000000000000000000000000014',
      aster: asterRace, feed, store, onFill: () => undefined, now: () => clock,
    });
    let racedCid = '';
    wsHook = cid => {
      racedCid = cid;
      const original = store.getOrder(cid)!;
      quoter.handleOrderUpdate({
        clientOrderId: cid, orderId: 'q1', symbol: 'ALGOUSDT', side: 'buy', positionSide: 'BOTH',
        price: original.price, quantity: original.qty, filledQuantity: original.qty, averagePrice: original.price, status: 'filled', updateTime: clock,
      }, 'live', clock);
    };
    await quoter.reconcileAll({
      universe: [SAMPLE_UNIVERSE_ENTRY], config: DEFAULT_WICK_CONFIG, mode: 'live',
      canOpenNew: true, blockedSymbols: new Set(), signal: new AbortController().signal,
    });
    assert.ok(racedCid);
    assert.equal(store.getOrder(racedCid)?.status, 'filled', '后到的 HTTP new 响应绝不能把已终态的 filled 订单倒退覆盖');

    // (C) Quoter P0-5: cancelOrder -2011 missing + queryOrder throws network error -> slot stays locked, no duplicate place
    let placeCount2 = 0;
    let cancelCount2 = 0;
    const aster2011 = makeFakeAsterApi({
      placeLimit: async (_acc, req, opts) => {
        opts.beforeSend();
        placeCount2++;
        return {
          clientOrderId: req.clientOrderId, orderId: `q2-${placeCount2}`, symbol: req.symbol, side: req.side, positionSide: req.positionSide,
          price: req.price, quantity: req.quantity, filledQuantity: '0', averagePrice: null, status: 'new', updateTime: clock,
        };
      },
      cancelOrder: async (_acc, _s, _c, opts) => {
        opts.beforeSend();
        cancelCount2++;
        return { missing: true as const };
      },
      queryOrder: async () => { throw new Error('ECONNRESET'); },
    });
    const quoter2 = new WickQuoter({
      asterAccountId: '0x0000000000000000000000000000000000000014',
      aster: aster2011, feed, store, onFill: () => undefined, now: () => clock,
    });
    await quoter2.reconcileAll({
      universe: [SAMPLE_UNIVERSE_ENTRY], config: DEFAULT_WICK_CONFIG, mode: 'live',
      canOpenNew: true, blockedSymbols: new Set(), signal: new AbortController().signal,
    });
    assert.equal(placeCount2, 2);
    await quoter2.cancelAll('live', new AbortController().signal);
    assert.ok(cancelCount2 >= 1);
    // Next reconcile MUST NOT re-place on slots whose -2011 queryOrder errored!
    await quoter2.reconcileAll({
      universe: [SAMPLE_UNIVERSE_ENTRY], config: DEFAULT_WICK_CONFIG, mode: 'live',
      canOpenNew: true, blockedSymbols: new Set(), signal: new AbortController().signal,
    });
    assert.equal(placeCount2, 2, '-2011 后 queryOrder 报错的槽位必须继续锁定，不得重复挂单');
    store.close();
  } finally {
    cleanDir(dir);
  }
});

test('R3 P0-4 / P1-2 / P0-6 / P1-6：影子模式下真实成交强制实盘对冲、复合游标分页无漏重、SQLite L205 精确解析与 fail-closed、配置冲突拦截', async () => {
  // 1. Config P0-6 & P1-6 checks
  const oilBase = {
    secretsFile: '/etc/tp/secrets.json',
    pairs: [],
    oil: { accounts: [{ venue: 'binance', accountId: '10008899', accountMode: 'portfolio-margin', credentialVersion: 1 }] },
  };
  assert.throws(
    () => parseServiceConfig({ ...oilBase, asterWick: { asterAccount: 'wick', binanceSource: 'oil' }, disabledModules: ['oil'] }),
    /不能停用 oil/,
  );
  assert.throws(
    () => parseServiceConfig({
      ...oilBase,
      asterWick: {
        asterAccount: 'wick',
        binanceSource: 'dedicated',
        binanceAccount: { accountId: '10008899', accountMode: 'portfolio-margin', credentialVersion: 1 },
      },
    }),
    /不能与 oil\.accounts 的 Binance 账户相同/,
  );

  // 2. BinanceConnector.allOpenOrderSymbols merges ordinary + algo open orders
  const bnOpenConn = createBinanceConnector({
    nativeSpreads: true,
    allowMultiplierCrypto: true,
    credentials: () => ({ apiKey: 'k'.repeat(32), apiSecret: 's'.repeat(32) }),
    fetchImpl: (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('openAlgoOrders') || url.includes('conditional/openOrders')) {
        return new Response(JSON.stringify([{ symbol: 'PEPEUSDT' }]), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify([{ symbol: 'DOGEUSDT' }]), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch,
  });
  const openSyms = await bnOpenConn.allOpenOrderSymbols!(BINDING, { signal: new AbortController().signal });
  assert.equal(openSyms.includes('DOGEUSDT'), true);
  assert.equal(openSyms.includes('PEPEUSDT'), true);

  // 3. Real SQLite readLocalBinanceL205 reads locks + encodeRule(ticket.symbol) and fails closed on corrupt JSON
  const dir = tempDir();
  try {
    const store = openStore(join(dir, 'exec-l205.sqlite'));
    store.db.prepare("INSERT INTO jobs(id, status, final, version, created_at, updated_at, json) VALUES ('job-1', 'attention', 0, 1, 1, 1, '{}')").run();
    store.db.prepare('INSERT INTO locks(resource, job_id) VALUES (?, ?)').run('binance:mainnet:10008899:CLUSDT', 'job-1');
    store.db.exec('CREATE TABLE native_spread_rules (id TEXT PRIMARY KEY, ended INTEGER NOT NULL, json TEXT NOT NULL)');
    const bnRuleJson = encodeRule({
      id: 'rule-bn',
      ticket: {
        symbol: 'ETHUSDT', longVenue: 'binance', shortVenue: 'bybit', action: 'open', quantity: '1', slippageBps: 50,
        automation: { openPercent: '0.5', closePercent: '0.1', maxLegUsdt: '500', rounds: 1 },
      },
      principals: [], phase: 'waiting', held: '0', positionVerified: true, completed: 0,
      stopping: false, pending: null, lastJob: null, note: '', createdAt: 1,
    });
    const nonBnRuleJson = encodeRule({
      id: 'rule-other',
      ticket: {
        symbol: 'SOLUSDT', longVenue: 'bybit', shortVenue: 'okx', action: 'open', quantity: '1', slippageBps: 50,
        automation: { openPercent: '0.5', closePercent: '0.1', maxLegUsdt: '500', rounds: 1 },
      },
      principals: [], phase: 'waiting', held: '0', positionVerified: true, completed: 0,
      stopping: false, pending: null, lastJob: null, note: '', createdAt: 1,
    });
    store.db.prepare('INSERT INTO native_spread_rules(id, ended, json) VALUES (?, 0, ?)').run('rule-bn', bnRuleJson);
    store.db.prepare('INSERT INTO native_spread_rules(id, ended, json) VALUES (?, 0, ?)').run('rule-other', nonBnRuleJson);

    const l205 = readLocalBinanceL205(store.db, 'binance:mainnet:10008899');
    assert.equal(l205.has('CLUSDT'), true, 'locks 表中的 Binance 合约锁必须被识别');
    assert.equal(l205.has('ETHUSDT'), true, 'native_spread_rules 的 ticket.symbol 必须被识别');
    assert.equal(l205.has('SOLUSDT'), false, '不涉及 Binance 的跨所规则不应误伤');

    // Corrupt JSON must throw (fail-closed)
    store.db.prepare('INSERT INTO native_spread_rules(id, ended, json) VALUES (?, 0, ?)').run('rule-bad', '{not-json');
    assert.throws(() => readLocalBinanceL205(store.db, 'binance:mainnet:10008899'));
    store.close();

    // 4. Shadow mode real Aster WS fill -> MUST hedge as live; switching to shadow while running/live-holding refused; composite cursor pagination
    let wsListener: ((acc: string, row: LimitOrderReport) => void) | undefined;
    let realBnHedged = false;
    const engine = new WickEngine({
      dataDir: dir,
      asterAccountName: 'wick',
      asterAccountId: '0x0000000000000000000000000000000000000014',
      binanceSource: 'oil',
      binanceBinding: BINDING,
      aster: makeFakeAsterApi({
        subscribePrefixedOrders: (_prefix, fn) => { wsListener = fn; return () => { wsListener = undefined; }; },
      }),
      binance: makeFakeBinanceConnector({
        place: async (_b, req, opts) => {
          opts.beforeSend();
          realBnHedged = true;
          return {
            clientOrderId: req.clientOrderId, remoteId: 'bn-live-forced', symbol: req.symbol, side: req.side,
            quantity: req.quantity, filledQuantity: req.quantity, averagePrice: '0.2000', status: 'filled', terminal: true, updatedAt: Date.now(),
          };
        },
      }),
      fetchImpl: (async () => new Response(JSON.stringify({ symbols: [] }), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch,
      l205Check: async () => ({ blocked: new Map() }),
      wsFactory: () => ({ readyState: 1, addEventListener: () => undefined, removeEventListener: () => undefined, close: () => undefined }),
    });
    engine.feed.ingestPayload({ s: 'ALGOUSDT', b: '0.1999', B: '10000', a: '0.2001', A: '10000', T: Date.now() });
    await engine.initialize(new AbortController().signal);
    await engine.start({ requestId: 'req-sh-guard', mode: 'shadow' }, 'sess-1');
    const emitWs = wsListener;
    assert.ok(emitWs);
    // Real Aster WS fill arrives while engine.mode === 'shadow' -> MUST hedge as live!
    emitWs('0x0000000000000000000000000000000000000014', {
      clientOrderId: 'wk-c1-realinshadow', orderId: 'ex-sh', symbol: 'ALGOUSDT', side: 'buy', positionSide: 'BOTH',
      price: '0.1960', quantity: '200', filledQuantity: '200', averagePrice: '0.1960', status: 'filled', updateTime: Date.now(),
    });
    await new Promise(r => setTimeout(r, 30));
    assert.equal(realBnHedged, true, '影子模式下收到真实 Aster 成交必须按 live 真实对冲，绝不走模拟分支');
    assert.equal(engine.store.listActivePositions('live').length, 1);

    // Refuses starting shadow while a live position is open
    await engine.pause({ requestId: 'req-pause-1', expectedSessionId: engine.stateView().sessionId }, 'sess-1');
    await assert.rejects(
      () => engine.start({ requestId: 'req-sh-denied', mode: 'shadow' }, 'sess-1'),
      (err: unknown) => err instanceof ContractError && err.status === 409,
    );

    // Composite PageCursor pagination across 3 positions sharing identical closedAt
    const sameTs = 1_700_000_555_000;
    for (const id of ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3']) {
      engine.store.upsertPosition({
        id, mode: 'shadow', symbol: 'ALGOUSDT', direction: 'long_aster', status: 'closed',
        asterQty: '100', asterAvgPrice: '0.2', asterClosedQty: '100', asterCloseAvgPrice: '0.201',
        binanceQty: '100', binanceAvgPrice: '0.201', binanceClosedQty: '100', binanceCloseAvgPrice: '0.201',
        residualQty: '0', entrySpreadBps: 50, exitSpreadBps: 5, realizedPnlUsd: '0.1', feesUsd: '0.02', netPnlUsd: '0.08',
        openedAt: sameTs - 10_000, hedgedAt: sameTs - 9_900, unwindingAt: sameTs - 1_000, closedAt: sameTs,
        attentionReason: null, updatedAt: sameTs,
      });
    }
    const http = asterWickHttp(engine);
    const histRoute = http.routes.find(r => r.method === 'GET' && r.path === '/api/aster-wick/history')!;
    const callHist = async (query: string) => await histRoute.handle({
      url: new URL(`http://x/api/aster-wick/history?${query}`),
      method: 'GET', params: [], signal: new AbortController().signal, access: 'session', sessionId: 'sess-1',
      readJson: async () => undefined, guardReply: () => undefined,
    }) as { status: number; body: { items: { id: string }[]; nextBefore: string | null } };

    const pg1 = await callHist('limit=2&mode=shadow');
    assert.equal(pg1.body.items.length, 2);
    assert.equal(typeof pg1.body.nextBefore, 'string');
    const pg2 = await callHist(`limit=2&mode=shadow&before=${encodeURIComponent(pg1.body.nextBefore!)}`);
    assert.equal(pg2.body.items.length, 1);
    assert.equal(pg2.body.nextBefore, null);
    const allIds = [...pg1.body.items, ...pg2.body.items].map(i => i.id);
    assert.equal(new Set(allIds).size, 3, '同毫秒平仓复合游标翻页绝不漏单、不重复');

    await engine.drain();
  } finally {
    cleanDir(dir);
  }
});

test('实盘提速 R3：Quoter 原地改单持久化与乱序防回退、too_close 改单失败立转急撤、大偏离/部分成交回退撤重挂与 btcCrash 严格真撤', async () => {
  const dir = tempDir();
  try {
    let clock = Date.UTC(2026, 11, 9, 10, 0, 0);
    const store = openWickStore(dir, () => clock);
    const feed = new BinanceBookFeed({ now: () => clock, monoNow: () => clock });
    const modifiedReqs: ModifyLimitOrderRequest[] = [];
    const canceledReqs: { id: string; urgent: boolean }[] = [];
    let nextModifyFail: 'reject' | null = null;
    const liveOrders = new Map<string, LimitOrderReport>();

    const cfg: WickConfig = normalizeWickConfig({
      ...DEFAULT_WICK_CONFIG,
      maxSymbols: 1,
      tierA: {
        ...DEFAULT_WICK_CONFIG.tierA,
        levels: [
          { bps: 100, notionalUsd: 200 },
          { bps: 180, notionalUsd: 0 },
          { bps: 300, notionalUsd: 0 },
        ],
      },
      minRestMs: 1_000,
      shrinkTriggerBps: 25,
      expandTriggerBps: 20,
    });

    const aster = makeFakeAsterApi({
      placeLimit: async (_acc, req, opts) => {
        opts.beforeSend();
        const rep: LimitOrderReport = {
          clientOrderId: req.clientOrderId, orderId: `ast-${liveOrders.size + 1}`, symbol: req.symbol,
          side: req.side, positionSide: req.positionSide, price: req.price, quantity: req.quantity,
          filledQuantity: '0', averagePrice: null, status: 'new', updateTime: clock,
        };
        liveOrders.set(req.clientOrderId, rep);
        return rep;
      },
      modifyLimit: async (_acc, req, opts) => {
        opts.beforeSend();
        modifiedReqs.push(req);
        if (nextModifyFail === 'reject') {
          nextModifyFail = null;
          throw new AsterOrderError('rejected', 'Post Only rejected', POST_ONLY_REJECT_CODE);
        }
        const cur = liveOrders.get(req.clientOrderId);
        if (!cur) return { missing: true };
        const updated: LimitOrderReport = { ...cur, price: req.price, updateTime: clock };
        liveOrders.set(req.clientOrderId, updated);
        return updated;
      },
      cancelOrder: async (_acc, symbol, clientOrderId, opts) => {
        opts.beforeSend();
        canceledReqs.push({ id: clientOrderId, urgent: Boolean(opts.urgent) });
        const cur = liveOrders.get(clientOrderId);
        if (cur) {
          const canceled: LimitOrderReport = { ...cur, status: 'canceled', updateTime: clock };
          liveOrders.set(clientOrderId, canceled);
          return canceled;
        }
        return {
          clientOrderId, orderId: 'ast-x', symbol, side: 'buy', positionSide: 'BOTH',
          price: '0.19', quantity: '100', filledQuantity: '0', averagePrice: null, status: 'canceled', updateTime: clock,
        };
      },
    }, () => clock);

    const quoter = new WickQuoter({
      asterAccountId: '0x111122223333444455556666777788889999abcd',
      aster,
      feed,
      getAsterBook: () => ({ bid: '0.2000', ask: '0.2002', mid: '0.2001' }),
      store,
      onFill: () => undefined,
      now: () => clock,
    });
    const sig = new AbortController().signal;

    // 1. Initial quote at mid=0.2000 -> buy @ 0.1980, sell @ 0.2020 (tier 1 only)
    feed.ingestPayload({ s: 'ALGOUSDT', b: '0.1999', B: '1000', a: '0.2001', A: '1000', T: clock });
    await quoter.reconcileAll({
      universe: [SAMPLE_UNIVERSE_ENTRY], universeScannedAt: clock, config: cfg, mode: 'live',
      canOpenNew: true, blockedSymbols: new Set(), signal: sig,
    });
    const initialBuy = store.listActiveOrders('live').find(o => o.side === 'buy')!;
    assert.ok(initialBuy, '初始买单应已落库');
    const oldBuyId = initialBuy.clientOrderId;
    const oldBuyPrice = initialBuy.price;

    // 2. Price rises +0.4% (mid=0.2008): buy becomes too_far (>125bps) -> in-place modifyLimit, same clientOrderId!
    clock += 2_000;
    feed.ingestPayload({ s: 'ALGOUSDT', b: '0.2007', B: '1000', a: '0.2009', A: '1000', T: clock });
    await quoter.reconcileAll({
      universe: [SAMPLE_UNIVERSE_ENTRY], universeScannedAt: clock, config: cfg, mode: 'live',
      canOpenNew: true, blockedSymbols: new Set(), signal: sig,
    });
    assert.ok(modifiedReqs.some(r => r.clientOrderId === oldBuyId), 'too_far 漂移应走原地改单');
    const afterMod = store.getOrder(oldBuyId)!;
    assert.notEqual(afterMod.price, oldBuyPrice, '改单后 SQLite 价格须同步更新');
    assert.equal(afterMod.priceAt, clock);

    // 3. Reopen DB to verify ON CONFLICT persisted modified price + monotonic merge rejects stale/same-ms WS frame
    const reopened = openWickStore(dir, () => clock);
    assert.equal(reopened.getOrder(oldBuyId)?.price, afterMod.price, '重启重开库后改单价格必须持久保留');
    reopened.close();
    const staleMerged = mergeOrderMonotonic(afterMod, {
      ...afterMod, price: oldBuyPrice, priceAt: clock - 500, statusAt: clock - 500, updatedAt: clock + 10,
    });
    assert.equal(staleMerged.price, afterMod.price, '旧时间戳回报不得把已改价格回退');
    const sameMsNonAuth = mergeOrderMonotonic(afterMod, {
      ...afterMod, price: oldBuyPrice, priceAt: clock, filledQty: '10', status: 'partially-filled', statusAt: clock, updatedAt: clock + 10,
    });
    assert.equal(sameMsNonAuth.price, afterMod.price, '同毫秒非权威快照不得覆盖改单价');
    assert.equal(sameMsNonAuth.filledQty, '10', '价格受保护时累计成交量仍必须单调累加');
    // P1-3: zero clock-skew check — real exchange update at T+1 MUST be accepted after authoritative modify at T
    const nextMsUpdate = mergeOrderMonotonic(afterMod, {
      ...afterMod, price: '0.1975', priceAt: clock + 1, statusAt: clock + 1, updatedAt: clock + 20,
    });
    assert.equal(nextMsUpdate.price, '0.1975', '权威改单不注入 +1ms 偏移，T+1 真实改价回报必须被接受');
    // P0-1: synthetic `unknown` at equal exchange time MUST NOT downgrade a confirmed terminal order
    const confirmedFilled: WickOrderRecord = {
      ...afterMod, status: 'filled', filledQty: afterMod.qty, statusAt: clock + 5, closedAt: clock + 5, updatedAt: clock + 5,
    };
    const afterUnknown = mergeOrderMonotonic(confirmedFilled, {
      ...confirmedFilled, status: 'unknown', updatedAt: clock + 10, closedAt: null,
    });
    assert.equal(afterUnknown.status, 'filled', '同时间戳合成 unknown 不得将已确认终态降级');
    assert.equal(afterUnknown.closedAt, clock + 5, '终态 closedAt 不得被合成 unknown 清空');

    // 4. Price drops sharply (not >25%, triggers too_close on buy): modifyLimit rejects -5022 -> immediate urgent DELETE!
    clock += 2_000;
    nextModifyFail = 'reject';
    feed.ingestPayload({ s: 'ALGOUSDT', b: '0.1995', B: '1000', a: '0.1997', A: '1000', T: clock });
    await quoter.reconcileAll({
      universe: [SAMPLE_UNIVERSE_ENTRY], universeScannedAt: clock, config: cfg, mode: 'live',
      canOpenNew: true, blockedSymbols: new Set(), signal: sig,
    });
    const urgentCancel = canceledReqs.find(c => c.id === oldBuyId);
    assert.ok(urgentCancel && urgentCancel.urgent, 'too_close 改单遭拒时必须立刻降级为 urgent 真实撤单');

    // 5. Re-quote fresh order, then simulate >30% jump (exceeds 25% notional drift cap) -> MUST cancel+replace, NOT modify
    clock += 2_000;
    feed.ingestPayload({ s: 'ALGOUSDT', b: '0.1995', B: '1000', a: '0.1997', A: '1000', T: clock });
    await quoter.reconcileAll({
      universe: [SAMPLE_UNIVERSE_ENTRY], universeScannedAt: clock, config: cfg, mode: 'live',
      canOpenNew: true, blockedSymbols: new Set(), signal: sig,
    });
    const buy2 = store.listActiveOrders('live').find(o => o.side === 'buy')!;
    assert.ok(buy2);
    const modCountBeforeJump = modifiedReqs.length;
    clock += 2_000;
    feed.ingestPayload({ s: 'ALGOUSDT', b: '0.2800', B: '1000', a: '0.2802', A: '1000', T: clock });
    await quoter.reconcileAll({
      universe: [SAMPLE_UNIVERSE_ENTRY], universeScannedAt: clock, config: cfg, mode: 'live',
      canOpenNew: true, blockedSymbols: new Set(), signal: sig,
    });
    assert.equal(modifiedReqs.filter(r => r.clientOrderId === buy2.clientOrderId).length, 0, '名义漂移超过 ±25% 时不得改单');
    assert.ok(canceledReqs.some(c => c.id === buy2.clientOrderId), '名义漂移超限时须走撤单重挂');
    assert.equal(modifiedReqs.length, modCountBeforeJump);

    // 6. Momentum cancel via handleBookTick strictly calls real DELETE, never modifyLimit
    const modCountBeforeMom = modifiedReqs.length;
    const cancelCountBeforeMom = canceledReqs.length;
    clock += 2_000;
    feed.ingestPayload({ s: 'ALGOUSDT', b: '0.2800', B: '1000', a: '0.2802', A: '1000', T: clock });
    await quoter.reconcileAll({
      universe: [SAMPLE_UNIVERSE_ENTRY], universeScannedAt: clock, config: cfg, mode: 'live',
      canOpenNew: true, blockedSymbols: new Set(), signal: sig,
    });
    quoter.handleBookTick(
      { symbol: 'ALGOUSDT', bid: '0.2900', ask: '0.2902', mid: '0.2901', bidQty: '1000', askQty: '1000', spreadBps: 6.9, eventTime: clock + 50, receivedAt: clock + 50, monoAt: clock + 50 },
      { change1sBps: 90, change5sBps: 90, range1sBps: 90, range5sBps: 90, range60sBps: 90 },
      cfg, 'live', true, sig,
    );
    await new Promise(r => setTimeout(r, 20));
    assert.equal(modifiedReqs.length, modCountBeforeMom, '动量撤单严禁走改单');
    assert.ok(canceledReqs.length > cancelCountBeforeMom, '动量撤单必须发真实 DELETE 撤单');

    // 7. Partial fill (filledQty > 0) refuses modifyLimit and falls back to cancelOrder (P1-4)
    await quoter.cancelAll('live', sig);
    clock += 90_000;
    feed.ingestPayload({ s: 'ALGOUSDT', b: '0.2000', B: '1000', a: '0.2002', A: '1000', T: clock });
    await quoter.reconcileAll({
      universe: [SAMPLE_UNIVERSE_ENTRY], universeScannedAt: clock, config: cfg, mode: 'live',
      canOpenNew: true, blockedSymbols: new Set(), signal: sig,
    });
    const buyPartial = store.listActiveOrders('live').find(o => o.side === 'buy')!;
    assert.ok(buyPartial);
    quoter.handleOrderUpdate({
      clientOrderId: buyPartial.clientOrderId, orderId: buyPartial.exchangeOrderId ?? 'ast-pf', symbol: 'ALGOUSDT',
      side: 'buy', positionSide: 'BOTH', price: buyPartial.price, quantity: buyPartial.qty,
      filledQuantity: '10', averagePrice: buyPartial.price, status: 'partially-filled', updateTime: clock + 10,
    }, 'live', clock + 10);
    const modCountBeforePartial = modifiedReqs.length;
    clock += 2_000;
    feed.ingestPayload({ s: 'ALGOUSDT', b: '0.2015', B: '1000', a: '0.2017', A: '1000', T: clock });
    await quoter.reconcileAll({
      universe: [SAMPLE_UNIVERSE_ENTRY], universeScannedAt: clock, config: cfg, mode: 'live',
      canOpenNew: true, blockedSymbols: new Set(), signal: sig,
    });
    assert.equal(modifiedReqs.length, modCountBeforePartial, '已有部分成交的挂单严禁走原地改单');
    assert.ok(canceledReqs.some(c => c.id === buyPartial.clientOrderId), '部分成交挂单漂移后必须回退撤单重挂');

    // 8. btcCrash active on tier-1 too_close MUST use real urgent DELETE, never modifyLimit (P1-4)
    await quoter.cancelAll('live', sig);
    clock += 2_000;
    feed.ingestPayload({ s: 'BTCUSDT', b: '100000', B: '10', a: '100002', A: '10', T: clock });
    feed.ingestPayload({ s: 'ALGOUSDT', b: '0.2000', B: '1000', a: '0.2002', A: '1000', T: clock });
    await quoter.reconcileAll({
      universe: [SAMPLE_UNIVERSE_ENTRY], universeScannedAt: clock, config: cfg, mode: 'live',
      canOpenNew: true, blockedSymbols: new Set(), signal: sig,
    });
    const buyCrash = store.listActiveOrders('live').find(o => o.side === 'buy')!;
    assert.ok(buyCrash);
    const modCountBeforeCrash = modifiedReqs.length;
    clock += 1_500;
    // Trigger BTC 60s range > btc1mCrashBps (default 200bps): 100000 -> 97500 (~253bps)
    feed.ingestPayload({ s: 'BTCUSDT', b: '97500', B: '10', a: '97502', A: '10', T: clock });
    feed.ingestPayload({ s: 'ALGOUSDT', b: '0.1995', B: '1000', a: '0.1997', A: '1000', T: clock });
    await quoter.reconcileAll({
      universe: [SAMPLE_UNIVERSE_ENTRY], universeScannedAt: clock, config: cfg, mode: 'live',
      canOpenNew: true, blockedSymbols: new Set(), signal: sig,
    });
    assert.equal(modifiedReqs.length, modCountBeforeCrash, 'btcCrash 期间 T1 too_close 严禁改单');
    const crashCancel = canceledReqs.find(c => c.id === buyCrash.clientOrderId);
    assert.ok(crashCancel && crashCancel.urgent, 'btcCrash 期间 T1 too_close 必须立即发 urgent 真实撤单');

    store.close();
  } finally {
    cleanDir(dir);
  }
});

test('实盘提速 R3：allOpenOrders 保护边界、placeBatchLimit 原子落库与部分失败收敛、L203 全链路撤单耗时', async () => {
  const dir = tempDir();
  try {
    let clock = Date.UTC(2026, 11, 9, 10, 30, 0);
    const store = openWickStore(dir, () => clock);
    const feed = new BinanceBookFeed({ now: () => clock });
    let allowCancelAll = true;
    const allOpenCancelSyms: string[] = [];
    const singleCancelIds: string[] = [];
    let batchMode: 'normal' | 'mixed' | 'throw_before_send' = 'normal';
    let failFirstCancel = false;
    const placedOrders = new Map<string, LimitOrderReport>();

    const aster = makeFakeAsterApi({
      placeBatchLimit: async (_acc, reqs, opts): Promise<BatchOrderItemResult[]> => {
        if (batchMode === 'throw_before_send') {
          throw new AsterOrderError('not-sent', 'pre-send abort', null);
        }
        opts.beforeSend();
        return reqs.map((req, idx): BatchOrderItemResult => {
          if (batchMode === 'mixed' && idx === 1) {
            return { ok: false, error: new AsterOrderError('rejected', 'Post Only rejected', POST_ONLY_REJECT_CODE) };
          }
          if (batchMode === 'mixed' && idx === 2) {
            return { ok: false, error: new AsterOrderError('uncertain', 'timeout', -1007) };
          }
          const rep: LimitOrderReport = {
            clientOrderId: req.clientOrderId, orderId: `ast-b-${placedOrders.size + 1}`, symbol: req.symbol,
            side: req.side, positionSide: req.positionSide, price: req.price, quantity: req.quantity,
            filledQuantity: '0', averagePrice: null, status: 'new', updateTime: clock,
          };
          placedOrders.set(req.clientOrderId, rep);
          return { ok: true, report: rep };
        });
      },
      cancelAllOpenOrders: async (_acc, symbol, opts) => {
        opts.beforeSend();
        allOpenCancelSyms.push(symbol);
      },
      cancelOrder: async (_acc, symbol, clientOrderId, opts) => {
        opts.beforeSend();
        singleCancelIds.push(clientOrderId);
        if (failFirstCancel) {
          failFirstCancel = false;
          throw new AsterOrderError('uncertain', '429 rate limited', -1003);
        }
        const cur = placedOrders.get(clientOrderId);
        return cur
          ? { ...cur, status: 'canceled', updateTime: clock }
          : {
              clientOrderId, orderId: 'ast-b-1', symbol, side: 'buy', positionSide: 'BOTH',
              price: '0.19', quantity: '100', filledQuantity: '0', averagePrice: null, status: 'canceled', updateTime: clock,
            };
      },
      queryOrder: async (_acc, _symbol, clientOrderId) => {
        const cur = placedOrders.get(clientOrderId);
        return cur ? { ...cur, status: 'canceled', updateTime: clock } : null;
      },
    }, () => clock);

    const quoter = new WickQuoter({
      asterAccountId: '0x111122223333444455556666777788889999abcd',
      aster,
      feed,
      store,
      canCancelAllOnSymbol: () => allowCancelAll,
      onFill: () => undefined,
      now: () => clock,
    });
    const batchCfg: WickConfig = normalizeWickConfig({
      ...DEFAULT_WICK_CONFIG,
      maxSymbols: 2,
      tierA: {
        ...DEFAULT_WICK_CONFIG.tierA,
        bps: 100,
        notionalUsd: 200,
      },
    });
    const dogeBatchEntry: UniverseSymbolEntry = {
      ...SAMPLE_UNIVERSE_ENTRY,
      symbol: 'DOGEUSDT',
      baseAsset: 'DOGE',
      rules: { ...SAMPLE_RULES, symbol: 'DOGEUSDT', baseAsset: 'DOGE' },
    };
    const sig = new AbortController().signal;
    feed.ingestPayload({ s: 'ALGOUSDT', b: '0.1999', B: '1000', a: '0.2001', A: '1000', T: clock });
    feed.ingestPayload({ s: 'DOGEUSDT', b: '0.1999', B: '1000', a: '0.2001', A: '1000', T: clock });

    // 1. throw_before_send -> 0 DB rows persisted
    batchMode = 'throw_before_send';
    await quoter.reconcileAll({
      universe: [SAMPLE_UNIVERSE_ENTRY, dogeBatchEntry], universeScannedAt: clock, config: batchCfg, mode: 'live',
      canOpenNew: true, blockedSymbols: new Set(), signal: sig,
    });
    assert.equal(store.listActiveOrders('live').length, 0, 'beforeSend 未执行时不得落库残留');

    // 2. mixed batch outcomes (ok + -5022 rejected + -1007 uncertain + ok across 2 symbols × 2 sides)
    batchMode = 'mixed';
    await quoter.reconcileAll({
      universe: [SAMPLE_UNIVERSE_ENTRY, dogeBatchEntry], universeScannedAt: clock, config: batchCfg, mode: 'live',
      canOpenNew: true, blockedSymbols: new Set(), signal: sig,
    });
    const activeAfterMixed = store.listActiveOrders('live');
    assert.ok(activeAfterMixed.some(o => o.status === 'new'), '批量成功项应保持活动');
    assert.ok(activeAfterMixed.some(o => o.status === 'unknown'), '批量超时项应独立进入 unknown 待对账');
    const summaryAfterMixed = store.telemetrySummary(1, clock, 'live');
    assert.ok(summaryAfterMixed.gtxRejectCount >= 1, '批量中 -5022 拒绝项应计入 gtx_reject');

    // Clear all and test normal batch + allOpenOrders guard
    batchMode = 'normal';
    allowCancelAll = true;
    await quoter.cancelAll('live', sig);
    assert.ok(allOpenCancelSyms.includes('DOGEUSDT'), '同币多张接针单且安全守卫放行时应优先调用 cancelAllOpenOrders');
    // Confirm terminal via reconcileStuckSlots (empty venueMap)
    clock += 100;
    await quoter.reconcileStuckSlots(new Map(), sig);

    // Re-place full batch, then forbid cancelAllOpenOrders (simulating live unwind order / active position)
    await quoter.reconcileAll({
      universe: [SAMPLE_UNIVERSE_ENTRY], universeScannedAt: clock, config: batchCfg, mode: 'live',
      canOpenNew: true, blockedSymbols: new Set(), signal: sig,
    });
    const allOpenCountBefore = allOpenCancelSyms.length;
    const singleCountBefore = singleCancelIds.length;
    allowCancelAll = false;
    failFirstCancel = true;
    const cancelT0 = clock;
    await quoter.cancelAll('live', sig);
    assert.equal(allOpenCancelSyms.length, allOpenCountBefore, 'canCancelAllOnSymbol 为 false 时严禁调用 allOpenOrders');
    assert.ok(singleCancelIds.length > singleCountBefore, '保护触发时必须逐单撤单');

    // Advance clock by 750ms and settle stuck cancel via reconcileStuckSlots -> L203 telemetry records >= 750ms
    clock = cancelT0 + 750;
    await quoter.reconcileStuckSlots(new Map(), sig);
    const telem = store.telemetrySummary(1, clock, 'live');
    const slowCancel = telem.recentSamples.find(s => s.kind === 'cancel' && (s.roundTripMs ?? 0) >= 750);
    assert.ok(slowCancel, 'L203：重试后终结的撤单耗时必须从首次发起撤单起算完整历时');

    store.close();
  } finally {
    cleanDir(dir);
  }
});

test('实盘提速 R3：Unwinder 优先消费 Aster WS BBO 并在缺失时回退 depth；Scheme A 挂单改单与 -5022 降级撤单', async () => {
  const dir = tempDir();
  try {
    let clock = Date.UTC(2026, 11, 9, 11, 0, 0);
    const store = openWickStore(dir, () => clock);
    const feed = new BinanceBookFeed({ now: () => clock });
    const hedger = new WickHedger({
      binance: makeFakeBinanceConnector(),
      binanceBinding: BINDING,
      feed,
      store,
      getRules: () => SAMPLE_RULES,
      onHaltRequired: () => undefined,
      onAlert: () => undefined,
      now: () => clock,
    });

    let depthCalls = 0;
    let wsBook: { bid: string; ask: string; mid: string } | null = { bid: '0.1999', ask: '0.2001', mid: '0.2000' };
    const modifyReqs: ModifyLimitOrderRequest[] = [];
    const cancelUrgentFlags: boolean[] = [];
    let modifyShouldReject = false;

    const aster = makeFakeAsterApi({
      depth: async (symbol) => {
        depthCalls++;
        return { symbol, bids: [['0.1999', '50000']], asks: [['0.2001', '50000']], lastUpdateId: 1, venueTime: clock, receivedAt: clock };
      },
      placeLimit: async (_acc, req, opts) => {
        opts.beforeSend();
        return {
          clientOrderId: req.clientOrderId, orderId: 'ast-u-1', symbol: req.symbol, side: req.side,
          positionSide: req.positionSide, price: req.price, quantity: req.quantity,
          filledQuantity: '0', averagePrice: null, status: 'new', updateTime: clock,
        };
      },
      modifyLimit: async (_acc, req, opts) => {
        opts.beforeSend();
        modifyReqs.push(req);
        if (modifyShouldReject) {
          modifyShouldReject = false;
          throw new AsterOrderError('rejected', 'Post Only rejected', POST_ONLY_REJECT_CODE);
        }
        return {
          clientOrderId: req.clientOrderId, orderId: 'ast-u-1', symbol: req.symbol, side: req.side,
          positionSide: 'BOTH', price: req.price, quantity: req.quantity,
          filledQuantity: '0', averagePrice: null, status: 'new', updateTime: clock,
        };
      },
      cancelOrder: async (_acc, symbol, clientOrderId, opts) => {
        opts.beforeSend();
        cancelUrgentFlags.push(Boolean(opts.urgent));
        return {
          clientOrderId, orderId: 'ast-u-1', symbol, side: 'sell', positionSide: 'BOTH',
          price: '0.2001', quantity: '100', filledQuantity: '0', averagePrice: null, status: 'canceled', updateTime: clock,
        };
      },
    }, () => clock);

    const unwinder = new WickUnwinder({
      asterAccountId: '0x111122223333444455556666777788889999abcd',
      aster,
      binance: makeFakeBinanceConnector(),
      hedger,
      feed,
      getAsterBook: () => wsBook,
      store,
      getUniverseEntry: () => SAMPLE_UNIVERSE_ENTRY,
      onHaltRequired: () => undefined,
      onAlert: () => undefined,
      now: () => clock,
    });

    const pos: WickPositionRecord = {
      id: '66666666-6666-4666-8666-666666666601', mode: 'live', symbol: 'ALGOUSDT', direction: 'long_aster',
      status: 'hedged', asterQty: '100', asterAvgPrice: '0.1950', asterClosedQty: '0', asterCloseAvgPrice: null,
      binanceQty: '100', binanceAvgPrice: '0.2000', binanceClosedQty: '0', binanceCloseAvgPrice: null,
      residualQty: '0', entrySpreadBps: 250, exitSpreadBps: null, realizedPnlUsd: null, feesUsd: null, netPnlUsd: null,
      openedAt: clock - 10_000, hedgedAt: clock - 9_000, unwindingAt: null, closedAt: null, attentionReason: null, updatedAt: clock - 9_000,
    };
    store.upsertPosition(pos);
    feed.ingestPayload({ s: 'ALGOUSDT', b: '0.1999', B: '1000', a: '0.2001', A: '1000', T: clock });
    const sig = new AbortController().signal;

    // 1. First tick uses fresh WS BBO (0 depth calls) and places Scheme A maker order @ 0.2001
    await unwinder.tick(DEFAULT_WICK_CONFIG, sig);
    assert.equal(depthCalls, 0, 'WS 盘口新鲜时平仓评估不得调 REST depth');
    const maker1 = store.listActiveOrders('live').find(o => o.role === 'unwind')!;
    assert.ok(maker1 && maker1.price === '0.2001');

    // 2. Price shifts after MAKER_REPRICE_MS (2000ms) -> in-place modifyLimit keeps same clientOrderId!
    clock += 2_500;
    wsBook = { bid: '0.2004', ask: '0.2006', mid: '0.2005' };
    feed.ingestPayload({ s: 'ALGOUSDT', b: '0.2004', B: '1000', a: '0.2006', A: '1000', T: clock });
    await unwinder.tick(DEFAULT_WICK_CONFIG, sig);
    assert.equal(depthCalls, 0);
    assert.equal(modifyReqs.length, 1);
    assert.equal(modifyReqs[0]!.clientOrderId, maker1.clientOrderId);
    assert.equal(store.getOrder(maker1.clientOrderId)?.price, '0.2006');

    // 3. WS book absent -> falls back to REST depth; modifyLimit -5022 -> falls back to urgent cancelOrder
    clock += 2_500;
    wsBook = null;
    modifyShouldReject = true;
    feed.ingestPayload({ s: 'ALGOUSDT', b: '0.1999', B: '1000', a: '0.2001', A: '1000', T: clock });
    await unwinder.tick(DEFAULT_WICK_CONFIG, sig);
    assert.ok(depthCalls >= 1, 'WS 盘口缺失时须自动回退 REST depth');
    assert.ok(cancelUrgentFlags.includes(true), 'Scheme A 改单遭 -5022 拒绝时须降级为 urgent 撤单');

    store.close();
  } finally {
    cleanDir(dir);
  }
});

test('实盘提速 R3：WickEngine 撤单终态触发 onSlotReleased 后在 250ms 内提前唤醒 runLoop，无需苦等 1 秒', async () => {
  const dir = tempDir();
  try {
    let clock = Date.UTC(2026, 11, 9, 11, 30, 0);
    const engine = new WickEngine({
      dataDir: dir,
      asterAccountName: 'aster-wake',
      asterAccountId: '0x0000000000000000000000000000000000000019',
      binanceSource: 'dedicated',
      binanceBinding: BINDING,
      aster: makeFakeAsterApi({}, () => clock),
      binance: makeFakeBinanceConnector(),
      l205Check: async () => ({ blocked: new Map() }),
      now: () => clock,
      log: () => undefined,
      allowAutoResume: false,
    });
    await engine.initialize(new AbortController().signal);
    const internal = engine as unknown as {
      status: string;
      mode: string;
      waitLoopTick: (ctx: { stopped: () => boolean; pause: (ms: number) => Promise<void>; notReady: () => void }, waitMs: number) => Promise<void>;
    };
    internal.status = 'running';
    internal.mode = 'live';

    const ctx = {
      stopped: () => false,
      pause: (ms: number) => new Promise<void>(resolve => { const t = setTimeout(resolve, ms); t.unref?.(); }),
      notReady: () => undefined,
    };
    // Trigger a live slot release 20ms after entering a 1000ms sleep
    const t0 = Date.now();
    const waitPromise = internal.waitLoopTick(ctx, 1_000);
    setTimeout(() => {
      // Simulate quoter calling onSlotReleased via private requestFastWake hook on a live order update
      engine.feed.ingestPayload({ s: 'ALGOUSDT', b: '0.1999', B: '1000', a: '0.2001', A: '1000', T: clock });
      void engine.quoter.reconcileAll({
        universe: [SAMPLE_UNIVERSE_ENTRY], universeScannedAt: clock, config: DEFAULT_WICK_CONFIG, mode: 'live',
        canOpenNew: true, blockedSymbols: new Set(), signal: new AbortController().signal,
      }).then(() => {
        const ord = engine.store.listActiveOrders('live')[0];
        if (ord) {
          engine.quoter.handleOrderUpdate({
            clientOrderId: ord.clientOrderId, orderId: ord.exchangeOrderId ?? 'ast-1', symbol: ord.symbol,
            side: ord.side, positionSide: 'BOTH', price: ord.price, quantity: ord.qty,
            filledQuantity: '0', averagePrice: null, status: 'canceled', updateTime: clock + 5,
          }, 'live', clock + 5);
        }
      });
    }, 20);
    await waitPromise;
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 400, `撤单终态唤醒 runLoop 耗时 ${elapsed}ms 应远小于 1000ms`);
    await engine.drain();
  } finally {
    cleanDir(dir);
  }
});

test('实盘提速 R3 失败路径：modifyBatchSlots 混合结果、VenueError(not-sent) 免误杀与 uncertain 防迟到改单', async () => {
  const dir = tempDir();
  try {
    let clock = Date.UTC(2026, 11, 9, 12, 0, 0);
    const store = openWickStore(dir, () => clock);
    const feed = new BinanceBookFeed({ now: () => clock });
    const liveOrders = new Map<string, LimitOrderReport>();
    const canceledIds: string[] = [];
    const queriedIds: string[] = [];
    let modifyBatchCalls = 0;

    const cfg: WickConfig = normalizeWickConfig({
      ...DEFAULT_WICK_CONFIG,
      maxSymbols: 1,
      tierA: {
        ...DEFAULT_WICK_CONFIG.tierA,
        bps: 100,
        notionalUsd: 200,
      },
      minRestMs: 1_000,
      shrinkTriggerBps: 60,
      expandTriggerBps: 20,
    });

    const aster = makeFakeAsterApi({
      placeBatchLimit: async (_acc, reqs, opts): Promise<BatchOrderItemResult[]> => {
        opts.beforeSend();
        return reqs.map((req, idx) => {
          const rep: LimitOrderReport = {
            clientOrderId: req.clientOrderId, orderId: `ast-mb-${idx + 1}`, symbol: req.symbol,
            side: req.side, positionSide: req.positionSide, price: req.price, quantity: req.quantity,
            filledQuantity: '0', averagePrice: null, status: 'new', updateTime: clock,
          };
          liveOrders.set(req.clientOrderId, rep);
          return { ok: true, report: rep };
        });
      },
      modifyBatchLimit: async (_acc, reqs, opts): Promise<BatchOrderItemResult[]> => {
        opts.beforeSend();
        modifyBatchCalls++;
        return reqs.map((req, idx): BatchOrderItemResult => {
          const cur = liveOrders.get(req.clientOrderId)!;
          if (idx === 0) {
            const updated: LimitOrderReport = { ...cur, price: req.price, updateTime: clock };
            liveOrders.set(req.clientOrderId, updated);
            return { ok: true, report: updated };
          }
          if (idx === 1) {
            return { ok: false, missing: true, error: new AsterOrderError('rejected', 'Unknown order', -2011) };
          }
          if (idx === 2) {
            return { ok: false, error: new AsterOrderError('rejected', 'Post Only rejected', POST_ONLY_REJECT_CODE) };
          }
          return { ok: false, error: new AsterOrderError('uncertain', 'Timeout', -1007) };
        });
      },
      modifyLimit: async () => {
        // Simulate AsterClient.signed throwing parent VenueError('not-sent') (e.g. budget exhausted)
        throw new VenueError('not-sent', 'ASTER 请求额度已用完');
      },
      queryOrder: async (_acc, _symbol, clientOrderId) => {
        queriedIds.push(clientOrderId);
        const cur = liveOrders.get(clientOrderId);
        if (!cur) return null;
        // Missing order (idx 1) was already canceled on venue; uncertain order (idx 3) still rests at OLD price!
        if (queriedIds.length === 1) return { ...cur, status: 'canceled', updateTime: clock };
        return { ...cur, updateTime: clock };
      },
      cancelOrder: async (_acc, symbol, clientOrderId, opts) => {
        opts.beforeSend();
        canceledIds.push(clientOrderId);
        const cur = liveOrders.get(clientOrderId);
        return cur
          ? { ...cur, status: 'canceled', updateTime: clock }
          : {
              clientOrderId, orderId: 'ast-mb-x', symbol, side: 'buy', positionSide: 'BOTH',
              price: '0.19', quantity: '100', filledQuantity: '0', averagePrice: null, status: 'canceled', updateTime: clock,
            };
      },
    }, () => clock);

    const quoter = new WickQuoter({
      asterAccountId: '0x111122223333444455556666777788889999abcd',
      aster, feed, store, onFill: () => undefined, now: () => clock,
    });
    const sig = new AbortController().signal;

    // 1. Place 2 orders (1 buy + 1 sell) on 1 symbol, then expand to 6 symbols (6 buy orders)
    feed.ingestPayload({ s: 'ALGOUSDT', b: '0.1999', B: '1000', a: '0.2001', A: '1000', T: clock });
    await quoter.reconcileAll({
      universe: [SAMPLE_UNIVERSE_ENTRY], universeScannedAt: clock, config: cfg, mode: 'live',
      canOpenNew: true, blockedSymbols: new Set(), signal: sig,
    });
    const buyOrders = store.listActiveOrders('live').filter(o => o.side === 'buy');
    assert.equal(buyOrders.length, 1);
    const extraSyms = ['DOGEUSDT', 'SUIUSDT', 'LINKUSDT', 'AVAXUSDT', 'NEARUSDT'] as const;
    const extraEntries: UniverseSymbolEntry[] = extraSyms.map(symbol => ({
      ...SAMPLE_UNIVERSE_ENTRY,
      symbol,
      baseAsset: symbol.slice(0, -4),
      rules: { ...SAMPLE_RULES, symbol, baseAsset: symbol.slice(0, -4) },
    }));
    const entry2 = extraEntries[0]!;
    const allEntries = [SAMPLE_UNIVERSE_ENTRY, ...extraEntries];
    const cfg2: WickConfig = normalizeWickConfig({ ...cfg, maxSymbols: 6 });
    for (const symbol of extraSyms) {
      feed.ingestPayload({ s: symbol, b: '0.1999', B: '1000', a: '0.2001', A: '1000', T: clock });
    }
    await quoter.reconcileAll({
      universe: allEntries, universeScannedAt: clock, config: cfg2, mode: 'live',
      canOpenNew: true, blockedSymbols: new Set(), signal: sig,
    });
    const initialBuys = store.listActiveOrders('live').filter(o => o.side === 'buy');
    assert.equal(initialBuys.length, 6);
    const oldPrices = new Map(initialBuys.map(o => [o.clientOrderId, o.price]));

    // 2. Price rises +0.4% on all 6 -> buy orders become too_far -> triggers modifyBatchLimit!
    // Batch 1 has 5 items: idx 0 ok, idx 1 missing (-2011), idx 2 rejected (-5022), idx 3&4 uncertain (-1007);
    // Batch 2 has 1 item -> goes through single modifyLimit throwing VenueError('not-sent')!
    clock += 2_000;
    for (const entry of allEntries) {
      feed.ingestPayload({ s: entry.symbol, b: '0.2007', B: '1000', a: '0.2009', A: '1000', T: clock });
    }
    await quoter.reconcileAll({
      universe: allEntries, universeScannedAt: clock, config: cfg2, mode: 'live',
      canOpenNew: true, blockedSymbols: new Set(), signal: sig,
    });

    assert.equal(modifyBatchCalls, 1, '前 5 笔惰性改单应合并为 1 次 modifyBatchLimit');
    // idx 0 updated price
    const okOrder = store.getOrder(initialBuys[0]!.clientOrderId)!;
    assert.notEqual(okOrder.price, oldPrices.get(okOrder.clientOrderId), '批量改单成功项应更新价格');
    // idx 1 missing -> queried & settled canceled
    assert.equal(store.getOrder(initialBuys[1]!.clientOrderId)?.status, 'canceled', '批量改单 -2011 缺失项应查单并收敛终态');
    // idx 2 rejected (-5022) on lazy too_far -> keeps old far order intact + logs gtx_reject
    assert.equal(store.getOrder(initialBuys[2]!.clientOrderId)?.status, 'new', '惰性改单 -5022 拒单应保留安全原单');
    assert.ok(store.telemetrySummary(1, clock, 'live').gtxRejectCount >= 1, '改单 -5022 须计入 gtx_reject');
    // idx 3 & 4 uncertain (-1007) -> queryOrder still saw old price -> MUST cancel to prevent delayed-PUT race (P1-3)
    assert.ok(canceledIds.includes(initialBuys[3]!.clientOrderId), 'too_far 改单超时且查单仍为旧价时须撤单防迟到改价');
    // idx 5 (6th item -> single modifyLimit throwing VenueError('not-sent')) -> untouched, 0 queryOrder, NOT canceling (P1-2)
    const notSentId = initialBuys[5]!.clientOrderId;
    assert.equal(store.getOrder(notSentId)?.status, 'new', 'VenueError(not-sent) 不得污染惰性远单');
    assert.ok(!queriedIds.includes(notSentId), 'VenueError(not-sent) 不应触发多余 queryOrder');
    const summary5 = quoter.listSlotSummaries().find(s => s.clientOrderId === notSentId);
    assert.equal(summary5?.status, 'new', 'VenueError(not-sent) 不得把槽位标成 awaitingCancelTerminal');

    // 3. Round-2 P2: when modifyBatchSlots pre-filters an unsafe urgent slot (`skippedUrgent`), its urgent cancel MUST fire
    // immediately in parallel BEFORE the slow `modifyBatchLimit` request settles.
    const dirP2 = tempDir();
    try {
      let p2Clock = Date.UTC(2026, 11, 9, 12, 5, 0);
      const p2Store = openWickStore(dirP2, () => p2Clock);
      const p2Feed = new BinanceBookFeed({ now: () => p2Clock, monoNow: () => p2Clock });
      const p2Orders = new Map<string, LimitOrderReport>();
      let releaseSlowModify!: () => void;
      const slowModifyEntered = new Promise<void>(resolve => { releaseSlowModify = resolve; });
      let finishSlowModify!: () => void;
      const slowModifyGate = new Promise<void>(resolve => { finishSlowModify = resolve; });
      const urgentCanceledBeforeModifyReturn: string[] = [];
      let modifyFinished = false;

      const p2Aster = makeFakeAsterApi({
        placeBatchLimit: async (_acc, reqs, opts): Promise<BatchOrderItemResult[]> => {
          opts.beforeSend();
          return reqs.map((req, idx) => {
            const rep: LimitOrderReport = {
              clientOrderId: req.clientOrderId, orderId: `ast-p2-${idx + 1}`, symbol: req.symbol,
              side: req.side, positionSide: req.positionSide, price: req.price, quantity: req.quantity,
              filledQuantity: '0', averagePrice: null, status: 'new', updateTime: p2Clock,
            };
            p2Orders.set(req.clientOrderId, rep);
            return { ok: true, report: rep };
          });
        },
        modifyBatchLimit: async (_acc, reqs, opts): Promise<BatchOrderItemResult[]> => {
          opts.beforeSend();
          releaseSlowModify();
          await slowModifyGate;
          modifyFinished = true;
          return reqs.map(req => {
            const cur = p2Orders.get(req.clientOrderId)!;
            const updated: LimitOrderReport = { ...cur, price: req.price, updateTime: p2Clock };
            p2Orders.set(req.clientOrderId, updated);
            return { ok: true, report: updated };
          });
        },
        cancelOrder: async (_acc, symbol, clientOrderId, opts) => {
          opts.beforeSend();
          if (!modifyFinished && opts.urgent) urgentCanceledBeforeModifyReturn.push(clientOrderId);
          const cur = p2Orders.get(clientOrderId);
          return cur
            ? { ...cur, status: 'canceled', updateTime: p2Clock }
            : {
                clientOrderId, orderId: 'ast-p2-c', symbol, side: 'buy', positionSide: 'BOTH',
                price: '0.19', quantity: '100', filledQuantity: '0', averagePrice: null, status: 'canceled', updateTime: p2Clock,
              };
        },
      }, () => p2Clock);

      const p2Quoter = new WickQuoter({
        asterAccountId: '0x111122223333444455556666777788889999abcd',
        aster: p2Aster, feed: p2Feed, store: p2Store, onFill: () => undefined, now: () => p2Clock,
      });
      const p2Cfg = normalizeWickConfig({
        ...DEFAULT_WICK_CONFIG,
        maxSymbols: 2,
        tierA: { ...DEFAULT_WICK_CONFIG.tierA, bps: 100, notionalUsd: 200 },
        shrinkTriggerBps: 25,
      });
      p2Feed.ingestPayload({ s: 'ALGOUSDT', b: '0.1999', B: '1000', a: '0.2001', A: '1000', T: p2Clock });
      p2Feed.ingestPayload({ s: 'DOGEUSDT', b: '0.1999', B: '1000', a: '0.2001', A: '1000', T: p2Clock });
      await p2Quoter.reconcileAll({
        universe: [SAMPLE_UNIVERSE_ENTRY, entry2], universeScannedAt: p2Clock, config: p2Cfg, mode: 'live',
        canOpenNew: true, blockedSymbols: new Set(), signal: sig,
      });
      // Inject a 2-item urgent batch into private modifyBatchSlots where DOGEUSDT book is stale -> DOGEUSDT goes to skippedUrgent,
      // while ALGOUSDT enters slow modifyBatchLimit. DOGEUSDT's urgent cancel MUST fire before slowModifyGate resolves!
      // Advance > symbolBookFreshnessMs (60s) and refresh ONLY ALGOUSDT so DOGEUSDT is genuinely stale -> skippedUrgent!
      p2Clock += 65_000;
      p2Feed.ingestPayload({ s: 'ALGOUSDT', b: '0.1992', B: '1000', a: '0.1994', A: '1000', T: p2Clock });
      // DOGEUSDT book is NOT refreshed -> stale (> 1500ms) -> assertSafeQuotePriceBeforeSend throws in pre-filter -> skippedUrgent!
      const algoBuy = p2Store.listActiveOrders('live').find(o => o.symbol === 'ALGOUSDT' && o.side === 'buy')!;
      const dogeBuy = p2Store.listActiveOrders('live').find(o => o.symbol === 'DOGEUSDT' && o.side === 'buy')!;
      const priv = p2Quoter as unknown as {
        slots: Map<string, unknown>;
        modifyBatchSlots: (tasks: unknown[], signal: AbortSignal, epoch: number) => Promise<void>;
        cancelAllEpoch: number;
      };
      const batchPromise = priv.modifyBatchSlots([
        {
          slot: priv.slots.get('ALGOUSDT:buy'), order: algoBuy, price: '0.1973', anchorPrice: '0.1993', targetBps: 100,
          tickSize: '0.0001', urgent: true, reason: 'too_close', bookFreshnessMs: p2Cfg.bookFreshnessMs,
          symbolBookFreshnessMs: p2Cfg.symbolBookFreshnessMs, shrinkTriggerBps: p2Cfg.shrinkTriggerBps,
          btc1mCrashBps: p2Cfg.btc1mCrashBps, plannedBtcCrash: false,
        },
        {
          slot: priv.slots.get('DOGEUSDT:buy'), order: dogeBuy, price: '0.1973', anchorPrice: '0.1993', targetBps: 100,
          tickSize: '0.0001', urgent: true, reason: 'too_close', bookFreshnessMs: p2Cfg.bookFreshnessMs,
          symbolBookFreshnessMs: p2Cfg.symbolBookFreshnessMs, shrinkTriggerBps: p2Cfg.shrinkTriggerBps,
          btc1mCrashBps: p2Cfg.btc1mCrashBps, plannedBtcCrash: false,
        },
      ], sig, priv.cancelAllEpoch);
      await slowModifyEntered;
      await new Promise(r => setTimeout(r, 20));
      assert.ok(
        urgentCanceledBeforeModifyReturn.includes(dogeBuy.clientOrderId),
        'modifyBatchSlots 预过滤跳过的危险单须与 modifyBatchLimit 并行立刻紧急撤单，不得等批量改单返回',
      );
      finishSlowModify();
      await batchPromise;
      p2Store.close();
    } finally {
      cleanDir(dirP2);
    }

    store.close();
  } finally {
    cleanDir(dir);
  }
});

test('实盘提速 R3 失败路径：placeBatchSlots 事务回滚、顶层 503 unknown 与 P0-2 发送前阶段间隙守卫', async () => {
  const dir = tempDir();
  const dir2 = tempDir();
  const dir3 = tempDir();
  try {
    let clock = Date.UTC(2026, 11, 9, 12, 15, 0);
    const store = openWickStore(dir, () => clock);
    const feed = new BinanceBookFeed({ now: () => clock, monoNow: () => clock });
    const entry2: UniverseSymbolEntry = {
      ...SAMPLE_UNIVERSE_ENTRY,
      symbol: 'DOGEUSDT',
      rules: { ...SAMPLE_RULES, symbol: 'DOGEUSDT', baseAsset: 'DOGE' },
    };
    const cfg: WickConfig = normalizeWickConfig({
      ...DEFAULT_WICK_CONFIG,
      maxSymbols: 2,
      tierA: {
        ...DEFAULT_WICK_CONFIG.tierA,
        levels: [
          { bps: 100, notionalUsd: 200 },
          { bps: 180, notionalUsd: 0 },
          { bps: 300, notionalUsd: 0 },
        ],
      },
      shrinkTriggerBps: 25,
    });

    let batchAction: 'fail_mid_tx' | 'throw_503' = 'fail_mid_tx';
    let singleAction: 'jump_price' | 'trigger_mom' | 'trigger_btc_crash' = 'jump_price';
    let singlePlaceSent = 0;

    const aster = makeFakeAsterApi({
      placeBatchLimit: async (_acc, _reqs, opts): Promise<BatchOrderItemResult[]> => {
        if (batchAction === 'fail_mid_tx') {
          // Mutate DOGEUSDT book right before beforeSend so item #1 (ALGOUSDT) inserts into tx and item #2 (DOGEUSDT) fails price safety -> tx MUST roll back ALL rows!
          feed.ingestPayload({ s: 'DOGEUSDT', b: '0.1975', B: '1000', a: '0.1977', A: '1000', T: clock + 5 });
          opts.beforeSend();
          return [];
        }
        opts.beforeSend();
        throw new AsterOrderError('uncertain', 'HTTP 503 Service Unavailable', -1000);
      },
      placeLimit: async (_acc, req, opts) => {
        if (singleAction === 'jump_price') {
          // Price jumps into danger zone (< targetBps - shrinkTriggerBps) between planning and beforeSend
          feed.ingestPayload({ s: 'ALGOUSDT', b: '0.1982', B: '1000', a: '0.1984', A: '1000', T: clock + 5 });
        } else if (singleAction === 'trigger_mom') {
          quoterSingle.handleBookTick(
            { symbol: 'ALGOUSDT', bid: '0.1999', ask: '0.2001', mid: '0.2000', bidQty: '1000', askQty: '1000', spreadBps: 10, eventTime: clock + 5, receivedAt: clock + 5, monoAt: clock + 5 },
            { change1sBps: 90, change5sBps: 90, range1sBps: 90, range5sBps: 90, range60sBps: 90 },
            cfg, 'live', true, sig,
          );
        } else if (singleAction === 'trigger_btc_crash') {
          clock += 100;
          feed.ingestPayload({ s: 'BTCUSDT', b: '97000', B: '10', a: '97002', A: '10', T: clock });
        }
        opts.beforeSend();
        singlePlaceSent++;
        return {
          clientOrderId: req.clientOrderId, orderId: 'ast-s-1', symbol: req.symbol,
          side: req.side, positionSide: req.positionSide, price: req.price, quantity: req.quantity,
          filledQuantity: '0', averagePrice: null, status: 'new', updateTime: clock,
        };
      },
    }, () => clock);

    const quoter = new WickQuoter({
      asterAccountId: '0x111122223333444455556666777788889999abcd',
      aster, feed, store, onFill: () => undefined, now: () => clock,
    });
    const sig = new AbortController().signal;

    // 1. Mid-batch beforeSend failure -> SQLite tx rolls back ALL rows (0 rows persisted)
    feed.ingestPayload({ s: 'ALGOUSDT', b: '0.1999', B: '1000', a: '0.2001', A: '1000', T: clock });
    feed.ingestPayload({ s: 'DOGEUSDT', b: '0.1999', B: '1000', a: '0.2001', A: '1000', T: clock });
    await quoter.reconcileAll({
      universe: [SAMPLE_UNIVERSE_ENTRY, entry2], universeScannedAt: clock, config: cfg, mode: 'live',
      canOpenNew: true, blockedSymbols: new Set(), signal: sig,
    });
    assert.equal(store.listActiveOrders('live').length, 0, '批量下单 beforeSend 中途失败必须原子回滚整批，不得留下半批孤儿行');

    // 2. Top-level HTTP 503 after persisted=true -> ALL rows transition to `unknown` + awaitingCancelTerminal
    batchAction = 'throw_503';
    clock += 100;
    feed.ingestPayload({ s: 'DOGEUSDT', b: '0.1999', B: '1000', a: '0.2001', A: '1000', T: clock });
    await quoter.reconcileAll({
      universe: [SAMPLE_UNIVERSE_ENTRY, entry2], universeScannedAt: clock, config: cfg, mode: 'live',
      canOpenNew: true, blockedSymbols: new Set(), signal: sig,
    });
    const after503 = store.listActiveOrders('live');
    assert.equal(after503.length, 4, '顶层 503 后整批 4 笔须全部留库待对账');
    assert.ok(after503.every(o => o.status === 'unknown'), '顶层 503 后整批均须转入 unknown');
    assert.ok(quoter.listSlotSummaries().every(s => s.status === 'canceling'), '顶层 503 后所有槽位均须锁定等待对账撤单');

    // 3. P0-2 stage-gap guard on single placeLimit (price jump / momentumCool / btcCrash flip before beforeSend)
    const store2 = openWickStore(dir2, () => clock);
    const quoterSingle = new WickQuoter({
      asterAccountId: '0x111122223333444455556666777788889999abcd',
      aster: { ...aster, placeBatchLimit: undefined },
      feed, store: store2, onFill: () => undefined, now: () => clock,
    });
    const singleCfg: WickConfig = normalizeWickConfig({ ...cfg, maxSymbols: 1 });
    for (const mode of ['jump_price', 'trigger_mom', 'trigger_btc_crash'] as const) {
      singleAction = mode;
      clock += 15_000;
      feed.ingestPayload({ s: 'BTCUSDT', b: '100000', B: '10', a: '100002', A: '10', T: clock });
      feed.ingestPayload({ s: 'ALGOUSDT', b: '0.1999', B: '1000', a: '0.2001', A: '1000', T: clock });
      await quoterSingle.reconcileAll({
        universe: [SAMPLE_UNIVERSE_ENTRY], universeScannedAt: clock, config: singleCfg, mode: 'live',
        canOpenNew: true, blockedSymbols: new Set(), signal: sig,
      });
    }
    // Note: in `jump_price`, buy becomes too close (aborted) while sell became FARTHER (still safe -> 1 sent);
    // in `trigger_mom` (buyUp +90bps -> sell cooled, buy safe -> 1 sent); in `trigger_btc_crash` -> BOTH buy and sell T1 aborted (0 sent)!
    assert.ok(singlePlaceSent <= 2, `发送前阶段间隙守卫应拦截全部危险单，实际仅安全单放行 (${singlePlaceSent})`);
    // Specifically verify btcCrash aborted 100% of T1 orders:
    const sentBeforeCrashCheck = singlePlaceSent;
    singleAction = 'trigger_btc_crash';
    clock += 70_000;
    const store3 = openWickStore(dir3, () => clock);
    const quoterCrash = new WickQuoter({
      asterAccountId: '0x111122223333444455556666777788889999abcd',
      aster: { ...aster, placeBatchLimit: undefined },
      feed, store: store3, onFill: () => undefined, now: () => clock,
    });
    feed.ingestPayload({ s: 'BTCUSDT', b: '100000', B: '10', a: '100002', A: '10', T: clock });
    feed.ingestPayload({ s: 'ALGOUSDT', b: '0.1999', B: '1000', a: '0.2001', A: '1000', T: clock });
    await quoterCrash.reconcileAll({
      universe: [SAMPLE_UNIVERSE_ENTRY], universeScannedAt: clock, config: singleCfg, mode: 'live',
      canOpenNew: true, blockedSymbols: new Set(), signal: sig,
    });
    assert.ok(feed.getMomentum('BTCUSDT').range60sBps >= singleCfg.btc1mCrashBps, 'BTC 60s 振幅须确实触发 btcCrash');
    assert.equal(singlePlaceSent, sentBeforeCrashCheck, '规划后 BTC 急跌翻转时 beforeSend 必须 100% 拦截 T1 挂单');

    store3.close();
    store2.close();
    store.close();
  } finally {
    cleanDir(dir3);
    cleanDir(dir2);
    cleanDir(dir);
  }
});

test('实盘提速 R3 失败路径：allOpenOrders 收敛 engine.stop、paused 冷却防刷与在途 WS 撤单 L203 遥测', async () => {
  const dir = tempDir();
  const dir2 = tempDir();
  try {
    let clock = Date.UTC(2026, 11, 9, 12, 30, 0);
    const liveOrders = new Map<string, LimitOrderReport>();
    let allOpenCalls = 0;
    let queryReturnsNull = false;

    const aster = makeFakeAsterApi({
      placeBatchLimit: async (_acc, reqs, opts): Promise<BatchOrderItemResult[]> => {
        opts.beforeSend();
        return reqs.map((req, idx) => {
          const rep: LimitOrderReport = {
            clientOrderId: req.clientOrderId, orderId: `ast-s-${idx + 1}`, symbol: req.symbol,
            side: req.side, positionSide: req.positionSide, price: req.price, quantity: req.quantity,
            filledQuantity: '0', averagePrice: null, status: 'new', updateTime: clock,
          };
          liveOrders.set(req.clientOrderId, rep);
          return { ok: true, report: rep };
        });
      },
      cancelAllOpenOrders: async (_acc, _symbol, opts) => {
        opts.beforeSend();
        allOpenCalls++;
      },
      queryOrder: async (_acc, _symbol, clientOrderId) => {
        if (queryReturnsNull) return null;
        const cur = liveOrders.get(clientOrderId);
        return cur ? { ...cur, status: 'canceled', updateTime: clock + 50 } : null;
      },
    }, () => clock);

    // 1. engine.stop() using allOpenOrders settles via queryOrder and transitions cleanly to 'stopped' (P1-1)
    const engine = new WickEngine({
      dataDir: dir,
      asterAccountName: 'aster-stop',
      asterAccountId: '0x0000000000000000000000000000000000000021',
      binanceSource: 'dedicated',
      binanceBinding: BINDING,
      aster,
      binance: makeFakeBinanceConnector(),
      l205Check: async () => ({ blocked: new Map() }),
      now: () => clock,
      log: () => undefined,
      allowAutoResume: false,
    });
    await engine.initialize(new AbortController().signal);
    const internal = engine as unknown as { status: string; mode: string };
    internal.status = 'running';
    internal.mode = 'live';
    engine.feed.ingestPayload({ s: 'ALGOUSDT', b: '0.1999', B: '1000', a: '0.2001', A: '1000', T: clock });
    await engine.quoter.reconcileAll({
      universe: [SAMPLE_UNIVERSE_ENTRY], universeScannedAt: clock, config: DEFAULT_WICK_CONFIG, mode: 'live',
      canOpenNew: true, blockedSymbols: new Set(), signal: new AbortController().signal,
    });
    assert.ok(engine.quoter.activeOrderCount() >= 2);
    const stoppedView = await engine.stop({ requestId: 'req-stop-all-open', expectedSessionId: engine.stateView().sessionId }, 'sess-stop');
    assert.equal(stoppedView.status, 'stopped', 'allOpenOrders 收敛后 engine.stop() 必须进入 stopped 而非 paused');
    assert.equal(allOpenCalls, 1);
    assert.equal(engine.store.listActiveOrders('live').length, 0, 'stop() 返回前所有接针单须已落终态 closed_at');
    await engine.drain();

    // 2. repeatCooldownMs prevents 1Hz allOpenOrders spam when unconfirmed + L203 in-flight WS cancel telemetry (P1-1 & P2-1)
    const store2 = openWickStore(dir2, () => clock);
    const feed2 = new BinanceBookFeed({ now: () => clock });
    let releaseAllOpen!: () => void;
    let releaseSingleCancel!: () => void;
    let holdAllOpen = false;
    let singleCancelThrow = false;
    let allOpenCalls2 = 0;

    const aster2 = makeFakeAsterApi({
      placeBatchLimit: async (_acc, reqs, opts): Promise<BatchOrderItemResult[]> => {
        opts.beforeSend();
        return reqs.map((req, idx) => {
          const rep: LimitOrderReport = {
            clientOrderId: req.clientOrderId, orderId: `ast-c-${idx + 1}`, symbol: req.symbol,
            side: req.side, positionSide: req.positionSide, price: req.price, quantity: req.quantity,
            filledQuantity: '0', averagePrice: null, status: 'new', updateTime: clock,
          };
          liveOrders.set(req.clientOrderId, rep);
          return { ok: true, report: rep };
        });
      },
      cancelAllOpenOrders: async (_acc, _symbol, opts) => {
        opts.beforeSend();
        allOpenCalls2++;
        if (holdAllOpen) {
          await new Promise<void>(r => { releaseAllOpen = r; });
        }
      },
      cancelOrder: async (_acc, _symbol, _cid, opts) => {
        opts.beforeSend();
        await new Promise<void>(r => { releaseSingleCancel = r; });
        if (singleCancelThrow) throw new AsterOrderError('uncertain', 'HTTP 500', -1000);
        return { missing: true };
      },
      queryOrder: async () => null,
    }, () => clock);

    const quoter2 = new WickQuoter({
      asterAccountId: '0x111122223333444455556666777788889999abcd',
      aster: aster2, feed: feed2, store: store2, canCancelAllOnSymbol: () => true, onFill: () => undefined, now: () => clock,
    });
    const sig = new AbortController().signal;
    feed2.ingestPayload({ s: 'ALGOUSDT', b: '0.1999', B: '1000', a: '0.2001', A: '1000', T: clock });
    const singleTierCfg = normalizeWickConfig({
      ...DEFAULT_WICK_CONFIG,
      tierA: { ...DEFAULT_WICK_CONFIG.tierA, levels: [{ bps: 100, notionalUsd: 200 }, { bps: 180, notionalUsd: 0 }, { bps: 300, notionalUsd: 0 }] },
    });
    await quoter2.reconcileAll({
      universe: [SAMPLE_UNIVERSE_ENTRY], universeScannedAt: clock, config: singleTierCfg, mode: 'live',
      canOpenNew: true, blockedSymbols: new Set(), signal: sig,
    });

    // Unconfirmed allOpenOrders + repeatCooldownMs = 5_000 -> 1s later skipped, 5.5s later retried
    queryReturnsNull = true;
    await quoter2.cancelAll('live', sig, { repeatCooldownMs: 5_000 });
    assert.equal(allOpenCalls2, 1);
    clock += 1_000;
    await quoter2.cancelAll('live', sig, { repeatCooldownMs: 5_000 });
    assert.equal(allOpenCalls2, 1, '5 秒冷却期内 paused 巡检不得重复刷 allOpenOrders');
    clock += 5_500;
    holdAllOpen = true;
    const inflightAllOpen = quoter2.cancelAll('live', sig, { repeatCooldownMs: 5_000 });
    await new Promise(r => setTimeout(r, 15));
    assert.equal(allOpenCalls2, 2, '冷却期过后允许再次重试 allOpenOrders');
    // Deliver WS CANCELED while cancelSymbolAllOrders is in-flight -> L203 telemetry MUST be recorded once per order!
    const ordersInAllOpen = store2.listActiveOrders('live');
    clock += 120;
    for (const o of ordersInAllOpen) {
      quoter2.handleOrderUpdate({
        clientOrderId: o.clientOrderId, orderId: o.exchangeOrderId ?? 'ast-c', symbol: o.symbol,
        side: o.side, positionSide: 'BOTH', price: o.price, quantity: o.qty,
        filledQuantity: '0', averagePrice: null, status: 'canceled', updateTime: clock,
      }, 'live', clock);
    }
    releaseAllOpen();
    await inflightAllOpen;
    const telemAfterAllOpen = store2.telemetrySummary(1, clock, 'live').recentSamples.filter(s => s.kind === 'cancel');
    assert.equal(telemAfterAllOpen.length, ordersInAllOpen.length, 'allOpenOrders 在途收到 WS CANCELED 须准确记入 L203 撤单耗时且不重复');

    // Now test cancelSlotInner in-flight WS CANCELED + HTTP 500 error -> still records L203 telemetry exactly once!
    holdAllOpen = false;
    singleCancelThrow = true;
    const quoterSingleCancel = new WickQuoter({
      asterAccountId: '0x111122223333444455556666777788889999abcd',
      aster: { ...aster2, cancelAllOpenOrders: undefined },
      feed: feed2, store: store2, onFill: () => undefined, now: () => clock,
    });
    clock += 1_000;
    feed2.ingestPayload({ s: 'ALGOUSDT', b: '0.1999', B: '1000', a: '0.2001', A: '1000', T: clock });
    await quoterSingleCancel.reconcileAll({
      universe: [SAMPLE_UNIVERSE_ENTRY], universeScannedAt: clock, config: singleTierCfg, mode: 'live',
      canOpenNew: true, blockedSymbols: new Set(), signal: sig,
    });
    const oneBuy = store2.listActiveOrders('live').find(o => o.side === 'buy')!;
    const cancelCountBefore = store2.telemetrySummary(1, clock, 'live').recentSamples.filter(s => s.kind === 'cancel').length;
    const pCancelSide = quoterSingleCancel.cancelSymbol('ALGOUSDT', 'live', sig, 'buy');
    await new Promise(r => setTimeout(r, 15));
    clock += 240;
    quoterSingleCancel.handleOrderUpdate({
      clientOrderId: oneBuy.clientOrderId, orderId: oneBuy.exchangeOrderId ?? 'ast-c', symbol: oneBuy.symbol,
      side: oneBuy.side, positionSide: 'BOTH', price: oneBuy.price, quantity: oneBuy.qty,
      filledQuantity: '0', averagePrice: null, status: 'canceled', updateTime: clock,
    }, 'live', clock);
    releaseSingleCancel();
    await pCancelSide;
    const cancelSamplesAfter = store2.telemetrySummary(1, clock, 'live').recentSamples.filter(s => s.kind === 'cancel');
    assert.equal(cancelSamplesAfter.length, cancelCountBefore + 1, '单笔撤单在途 WS 终结后 HTTP 异常也须恰好记录一次 L203 耗时');
    assert.ok(cancelSamplesAfter.some(s => s.roundTripMs === 240), 'L203 撤单耗时应精确等于 240ms');

    store2.close();
  } finally {
    cleanDir(dir2);
    cleanDir(dir);
  }
});

test('实盘提速 R3 失败路径：Unwinder 并发 WS 成交/503 不降级终态、missing 查单收敛与 REST depth 1Hz 节流', async () => {
  const dir = tempDir();
  try {
    let clock = Date.UTC(2026, 11, 9, 13, 0, 0);
    const store = openWickStore(dir, () => clock);
    const feed = new BinanceBookFeed({ now: () => clock });
    const hedger = new WickHedger({
      binance: makeFakeBinanceConnector(),
      binanceBinding: BINDING,
      feed, store,
      getRules: () => SAMPLE_RULES,
      onHaltRequired: () => undefined,
      onAlert: () => undefined,
      now: () => clock,
    });

    let depthCalls = 0;
    let wsBook: { bid: string; ask: string; mid: string } | null = { bid: '0.1999', ask: '0.2001', mid: '0.2000' };
    let modifyScenario: 'ws_fill_before_send' | 'ws_fill_during_503' | 'missing_query' = 'ws_fill_before_send';
    let queryCalls = 0;
    let unwinder!: WickUnwinder;
    const sig = new AbortController().signal;

    const aster = makeFakeAsterApi({
      depth: async (symbol) => {
        depthCalls++;
        return { symbol, bids: [['0.1999', '50000']], asks: [['0.2001', '50000']], lastUpdateId: 1, venueTime: clock, receivedAt: clock };
      },
      placeLimit: async (_acc, req, opts) => {
        opts.beforeSend();
        return {
          clientOrderId: req.clientOrderId, orderId: `ast-uw-${clock}`, symbol: req.symbol, side: req.side,
          positionSide: req.positionSide, price: req.price, quantity: req.quantity,
          filledQuantity: '0', averagePrice: null, status: 'new', updateTime: clock,
        };
      },
      modifyLimit: async (_acc, req, opts) => {
        const cur = store.getOrder(req.clientOrderId)!;
        if (modifyScenario === 'ws_fill_before_send') {
          // Concurrent WS FILLED arrives right before beforeSend -> beforeSend throws AsterOrderError('not-sent')!
          await unwinder.handleAsterUnwindUpdate({
            clientOrderId: cur.clientOrderId, orderId: cur.exchangeOrderId ?? 'ast-uw', symbol: cur.symbol,
            side: cur.side, positionSide: 'BOTH', price: cur.price, quantity: cur.qty,
            filledQuantity: cur.qty, averagePrice: cur.price, status: 'filled', updateTime: clock + 1,
          }, DEFAULT_WICK_CONFIG, sig);
          opts.beforeSend();
        }
        if (modifyScenario === 'ws_fill_during_503') {
          opts.beforeSend();
          // Concurrent WS FILLED arrives while HTTP modify is in-flight, then HTTP returns 503 uncertain!
          await unwinder.handleAsterUnwindUpdate({
            clientOrderId: cur.clientOrderId, orderId: cur.exchangeOrderId ?? 'ast-uw', symbol: cur.symbol,
            side: cur.side, positionSide: 'BOTH', price: cur.price, quantity: cur.qty,
            filledQuantity: cur.qty, averagePrice: cur.price, status: 'filled', updateTime: clock + 1,
          }, DEFAULT_WICK_CONFIG, sig);
          throw new AsterOrderError('uncertain', 'HTTP 503', -1000);
        }
        opts.beforeSend();
        return { missing: true };
      },
      queryOrder: async (_acc, _symbol, clientOrderId) => {
        queryCalls++;
        const cur = store.getOrder(clientOrderId)!;
        return {
          clientOrderId: cur.clientOrderId, orderId: cur.exchangeOrderId ?? 'ast-uw', symbol: cur.symbol,
          side: cur.side, positionSide: 'BOTH', price: cur.price, quantity: cur.qty,
          filledQuantity: '0', averagePrice: null, status: 'canceled', updateTime: clock + 2,
        };
      },
    }, () => clock);

    unwinder = new WickUnwinder({
      asterAccountId: '0x111122223333444455556666777788889999abcd',
      aster, binance: makeFakeBinanceConnector(), hedger, feed,
      getAsterBook: () => wsBook, store,
      getUniverseEntry: () => SAMPLE_UNIVERSE_ENTRY,
      onHaltRequired: () => undefined, onAlert: () => undefined,
      now: () => clock,
    });

    const mkPos = (id: string): WickPositionRecord => ({
      id, mode: 'live', symbol: 'ALGOUSDT', direction: 'long_aster', status: 'hedged',
      asterQty: '100', asterAvgPrice: '0.1950', asterClosedQty: '0', asterCloseAvgPrice: null,
      binanceQty: '100', binanceAvgPrice: '0.2000', binanceClosedQty: '0', binanceCloseAvgPrice: null,
      residualQty: '0', entrySpreadBps: 250, exitSpreadBps: null, realizedPnlUsd: null, feesUsd: null, netPnlUsd: null,
      openedAt: clock - 10_000, hedgedAt: clock - 9_000, unwindingAt: null, closedAt: null, attentionReason: null, updatedAt: clock - 9_000,
    });

    // Subcase 1: concurrent WS FILLED before beforeSend -> VenueError('not-sent') MUST NOT downgrade to unknown!
    const pos1 = mkPos('77777777-7777-4777-8777-777777777701');
    store.upsertPosition(pos1);
    feed.ingestPayload({ s: 'ALGOUSDT', b: '0.1999', B: '1000', a: '0.2001', A: '1000', T: clock });
    await unwinder.tick(DEFAULT_WICK_CONFIG, sig);
    const maker1 = store.listActiveOrders('live').find(o => o.positionId === pos1.id)!;
    assert.ok(maker1);
    clock += 2_500;
    wsBook = { bid: '0.2004', ask: '0.2006', mid: '0.2005' };
    feed.ingestPayload({ s: 'ALGOUSDT', b: '0.2004', B: '1000', a: '0.2006', A: '1000', T: clock });
    modifyScenario = 'ws_fill_before_send';
    await unwinder.tick(DEFAULT_WICK_CONFIG, sig);
    const maker1After = store.getOrder(maker1.clientOrderId)!;
    assert.equal(maker1After.status, 'filled', '发送前并发 WS 成交后 not-sent 严禁将终态降级为 unknown');
    assert.notEqual(maker1After.closedAt, null, '终态 closedAt 不得被清空');

    // Subcase 2: concurrent WS FILLED during HTTP 503 uncertain -> MUST NOT downgrade to unknown!
    const pos2 = mkPos('77777777-7777-4777-8777-777777777702');
    store.upsertPosition(pos2);
    clock += 1_000;
    wsBook = { bid: '0.1999', ask: '0.2001', mid: '0.2000' };
    feed.ingestPayload({ s: 'ALGOUSDT', b: '0.1999', B: '1000', a: '0.2001', A: '1000', T: clock });
    await unwinder.tick(DEFAULT_WICK_CONFIG, sig);
    const maker2 = store.listActiveOrders('live').find(o => o.positionId === pos2.id)!;
    assert.ok(maker2);
    clock += 2_500;
    wsBook = { bid: '0.2004', ask: '0.2006', mid: '0.2005' };
    feed.ingestPayload({ s: 'ALGOUSDT', b: '0.2004', B: '1000', a: '0.2006', A: '1000', T: clock });
    modifyScenario = 'ws_fill_during_503';
    await unwinder.tick(DEFAULT_WICK_CONFIG, sig);
    const maker2After = store.getOrder(maker2.clientOrderId)!;
    assert.equal(maker2After.status, 'filled', '在途并发 WS 成交遇 HTTP 503 严禁将终态降级为 unknown');
    assert.notEqual(maker2After.closedAt, null);

    // Subcase 3: modifyLimit returns { missing: true } -> calls queryOrder & settles cleanly via handleAsterUnwindUpdate
    const pos3 = mkPos('77777777-7777-4777-8777-777777777703');
    store.upsertPosition(pos3);
    clock += 1_000;
    wsBook = { bid: '0.1999', ask: '0.2001', mid: '0.2000' };
    feed.ingestPayload({ s: 'ALGOUSDT', b: '0.1999', B: '1000', a: '0.2001', A: '1000', T: clock });
    await unwinder.tick(DEFAULT_WICK_CONFIG, sig);
    const maker3 = store.listActiveOrders('live').find(o => o.positionId === pos3.id)!;
    assert.ok(maker3);
    clock += 2_500;
    wsBook = { bid: '0.2004', ask: '0.2006', mid: '0.2005' };
    feed.ingestPayload({ s: 'ALGOUSDT', b: '0.2004', B: '1000', a: '0.2006', A: '1000', T: clock });
    modifyScenario = 'missing_query';
    await unwinder.tick(DEFAULT_WICK_CONFIG, sig);
    assert.equal(queryCalls, 1, 'modifyLimit 返回 missing 时必须查单核实');
    assert.equal(store.getOrder(maker3.clientOrderId)?.status, 'canceled', 'missing 查单终态须经 handleAsterUnwindUpdate 收敛');

    // Subcase 4 (P3-1): REST depth fallback throttled to <= 1Hz across rapid ticks when WS book is absent
    wsBook = null;
    const depthBefore = depthCalls;
    clock += 100;
    await unwinder.tick(DEFAULT_WICK_CONFIG, sig);
    clock += 60;
    await unwinder.tick(DEFAULT_WICK_CONFIG, sig);
    clock += 60;
    await unwinder.tick(DEFAULT_WICK_CONFIG, sig);
    assert.equal(depthCalls, depthBefore + 1, 'WS 缺失时 200ms 内连续唤醒应复用 REST depth 缓存，不超 1Hz');
    clock += 1_100;
    feed.ingestPayload({ s: 'ALGOUSDT', b: '0.1999', B: '1000', a: '0.2001', A: '1000', T: clock });
    await unwinder.tick(DEFAULT_WICK_CONFIG, sig);
    assert.equal(depthCalls, depthBefore + 2, '超过 1 秒缓存窗口后应重新拉取 REST depth');

    store.close();
  } finally {
    cleanDir(dir);
  }
});

// ---- 9. Round-2 Independent R3 Re-Review Regression Suite ------------------------------------------

test('R3 Round-2 P0-1 & P1-2：cancelAll 拦截在途 placeLimit 自动补撤；unknown 10s 内不误放行；查无保留原单至取得终态', async () => {
  const dir = tempDir();
  try {
    let clock = 1_700_000_000_000;
    const store = openWickStore(dir, () => clock);
    const feed = new BinanceBookFeed({ now: () => clock, monoNow: () => clock });
    feed.ingestPayload({ s: 'ALGOUSDT', b: '0.1999', B: '10000', a: '0.2001', A: '10000', T: clock });

    let releaseFirstPlace!: () => void;
    const firstPlaceGate = new Promise<void>(resolve => { releaseFirstPlace = resolve; });
    let placeEntered = false;
    const canceledIds: string[] = [];

    const asterRace = makeFakeAsterApi({
      placeLimit: async (_acc, req, opts) => {
        opts.beforeSend();
        if (!placeEntered) {
          placeEntered = true;
          await firstPlaceGate;
        }
        return {
          clientOrderId: req.clientOrderId, orderId: 'in-flight-1', symbol: req.symbol, side: req.side, positionSide: req.positionSide,
          price: req.price, quantity: req.quantity, filledQuantity: '0', averagePrice: null, status: 'new', updateTime: clock,
        };
      },
      cancelOrder: async (_acc, symbol, cid, opts) => {
        opts.beforeSend();
        canceledIds.push(cid);
        return originalReport(store.getOrder(cid)!, 'canceled', ++clock);
      },
    });
    const quoter = new WickQuoter({
      asterAccountId: '0x0000000000000000000000000000000000000014',
      aster: asterRace, feed, store, onFill: () => undefined, now: () => clock,
    });
    const sig = new AbortController().signal;

    // Start reconcileAll -> first placeLimit pauses mid-flight
    const recPromise = quoter.reconcileAll({
      universe: [SAMPLE_UNIVERSE_ENTRY], config: DEFAULT_WICK_CONFIG, mode: 'live',
      canOpenNew: true, blockedSymbols: new Set(), signal: sig,
    });
    await new Promise(r => setTimeout(r, 15));
    assert.equal(placeEntered, true);

    // Call cancelAll WHILE placeLimit is in flight, then resolve placeLimit
    const cancelPromise = quoter.cancelAll('live', sig);
    releaseFirstPlace();
    await Promise.all([recPromise, cancelPromise]);
    assert.equal(quoter.activeOrderCount(), 0, 'cancelAll 期间在途落地的挂单必须被自动补撤');
    assert.ok(canceledIds.length >= 1);

    // P1-2 & Round-3 P1-1:
    // (a) Slot 0 (`unknown`) receives CLEAN `null` (-2013) inside 10s validity window -> MUST stay locked (status preserved as `unknown`)!
    // (b) Slot 1 (known `new`) receives ECONNRESET on queryOrder -> its observed state stays paired with its time and the slot remains locked.
    let failPlaceOnce = true;
    let unknownCid = '';
    let knownFaultCid = '';
    let failKnownQueryOnce = true;
    let lateReport: LimitOrderReport | null = null;
    const fills: Promise<unknown>[] = [];
    const halts: string[] = [];
    const catchLedger = new WickHedger({ store, feed, binance: makeFakeBinanceConnector(), binanceBinding: BINDING,
      getRules: () => SAMPLE_RULES, onAlert: () => {}, onHaltRequired: () => {}, now: () => clock });
    const asterStuck = makeFakeAsterApi({
      placeLimit: async (_acc, req, opts) => {
        opts.beforeSend();
        if (failPlaceOnce) {
          failPlaceOnce = false;
          unknownCid = req.clientOrderId;
          throw new VenueError('uncertain', 'timeout');
        }
        if (!knownFaultCid) knownFaultCid = req.clientOrderId;
        return {
          clientOrderId: req.clientOrderId, orderId: 'norm-1', symbol: req.symbol, side: req.side, positionSide: req.positionSide,
          price: req.price, quantity: req.quantity, filledQuantity: '0', averagePrice: null, status: 'new', updateTime: clock,
        };
      },
      cancelOrder: async (_acc, _s, _c, opts) => {
        opts.beforeSend();
        return { missing: true as const };
      },
      queryOrder: async (_acc, _s, cid) => {
        if (cid === knownFaultCid && failKnownQueryOnce) {
          failKnownQueryOnce = false;
          throw new Error('ECONNRESET');
        }
        return cid === knownFaultCid ? lateReport : null;
      },
    });
    const quoter2 = new WickQuoter({
      asterAccountId: '0x0000000000000000000000000000000000000014',
      aster: asterStuck, feed, store, onHaltRequired: reason => halts.push(reason),
      onFill: fill => { fills.push(catchLedger.handleAsterFill(fill, DEFAULT_WICK_CONFIG, sig)); }, now: () => clock,
    });
    await quoter2.reconcileAll({
      universe: [SAMPLE_UNIVERSE_ENTRY], config: DEFAULT_WICK_CONFIG, mode: 'live',
      canOpenNew: true, blockedSymbols: new Set(), signal: sig,
    });
    await quoter2.cancelAll('live', sig);
    // Every DELETE returned missing; none has a terminal receipt.
    assert.equal(store.getOrder(unknownCid)?.status, 'unknown', 'cancelSlot beforeSend 绝不能把 DB 中的 unknown 覆写为 canceling');
    assert.deepEqual([store.getOrder(knownFaultCid)?.status, store.getOrder(knownFaultCid)?.statusAt], ['new', clock]);
    assert.equal(quoter2.activeOrderCount(), 2);
    clock += 11_000;
    await quoter2.reconcileStuckSlots(new Map(), sig);
    await quoter2.reconcileStuckSlots(new Map(), sig);
    assert.equal(quoter2.activeOrderCount(), 2, '重复查无不能证明原单终态');
    assert.equal(store.getOrder(knownFaultCid)?.closedAt, null);
    assert.equal(store.getOrder(unknownCid)?.closedAt, null);

    assert.ok(halts.some(reason => reason.includes(knownFaultCid)));
    const known = store.getOrder(knownFaultCid)!;
    const part: LimitOrderReport = { clientOrderId: knownFaultCid, orderId: known.exchangeOrderId!, symbol: known.symbol,
      side: known.side, positionSide: 'BOTH', quantity: known.qty, price: known.price, filledQuantity: '100',
      averagePrice: '0.2', status: 'partially-filled', updateTime: ++clock };
    quoter2.handleOrderUpdate(part, 'live');
    await Promise.all(fills);
    assert.equal(store.getOrder(knownFaultCid)?.accountedQty, '100');
    assert.equal(quoter2.activeOrderCount(), 2);
    clock += 30;
    lateReport = { ...part, status: 'canceled', updateTime: clock - 20 };
    await quoter2.reconcileStuckSlots(new Map([[knownFaultCid, { ...part, updateTime: clock }]]), sig);
    await Promise.all(fills);
    assert.deepEqual([quoter2.activeOrderCount(), store.getOrder(knownFaultCid)?.closedAt, store.getOrder(knownFaultCid)?.statusAt],
      [2, null, clock], '较新的活动单快照也须阻止旧同量终态释放槽位');
    lateReport = { ...part, status: 'filled', filledQuantity: known.qty, updateTime: ++clock };
    await quoter2.reconcileStuckSlots(new Map(), sig);
    quoter2.handleOrderUpdate(lateReport, 'live');
    await Promise.all(fills);
    const latePos = store.getPosition(store.getOrder(knownFaultCid)!.positionId!)!;
    assert.deepEqual([quoter2.activeOrderCount(), latePos.asterQty, latePos.binanceQty], [1, known.qty, known.qty]);

    // Round-3 P0-1: cancelAll MUST await an already in-flight cancelSlot (triggered by handleBookTick)
    let releaseInFlightCancel!: () => void;
    const cancelGate = new Promise<void>(resolve => { releaseInFlightCancel = resolve; });
    let cancelSettled = false;
    const asterInFlightCancel = makeFakeAsterApi({
      cancelOrder: async (_acc, symbol, cid, opts) => {
        opts.beforeSend();
        await cancelGate;
        cancelSettled = true;
        return originalReport(store.getOrder(cid)!, 'canceled', ++clock);
      },
    }, () => clock);
    const quoter3 = new WickQuoter({
      asterAccountId: '0x0000000000000000000000000000000000000014',
      aster: asterInFlightCancel, feed, store, onFill: () => undefined, now: () => clock,
    });
    // Refresh Binance book tick at current clock so quoter3 actually places orders
    feed.ingestPayload({ s: 'ALGOUSDT', b: '0.1999', B: '10000', a: '0.2001', A: '10000', T: clock });
    await quoter3.reconcileAll({
      universe: [SAMPLE_UNIVERSE_ENTRY], config: DEFAULT_WICK_CONFIG, mode: 'live',
      canOpenNew: true, blockedSymbols: new Set(), signal: sig,
    });
    assert.equal(quoter3.activeOrderCount(), 2);
    const firstCancel = quoter3.cancelSymbol('ALGOUSDT', 'live', sig);
    await new Promise(r => setTimeout(r, 15));
    let cancelAllFinished = false;
    const secondCancelAll = quoter3.cancelAll('live', sig).then(r => { cancelAllFinished = true; return r; });
    await new Promise(r => setTimeout(r, 15));
    assert.equal(cancelAllFinished, false, 'cancelAll 必须等待已在途的 cancelSlot 完成，绝不提前返回');
    releaseInFlightCancel();
    const [, secondRes] = await Promise.all([firstCancel, secondCancelAll]);
    assert.equal(secondRes.failed, 0, '在途 cancelSlot 正常结清后 cancelAll 须返回 failed=0');
    assert.equal(cancelSettled, true);
    assert.equal(quoter3.activeOrderCount(), 0);
    store.close();
  } finally {
    cleanDir(dir);
  }
});

test('R3 Round-2 P0-2 & P0-3：evaluatePosition 不覆盖并发对冲增量、禁止对 hedging 强平、平仓终态不回退、裸露看门狗按剩余净腿计算', async () => {
  const dir = tempDir();
  try {
    let clock = 1_700_000_000_000;
    const store = openWickStore(dir, () => clock);
    const feed = new BinanceBookFeed({ now: () => clock });
    feed.ingestPayload({ s: 'ALGOUSDT', b: '0.2000', B: '10000', a: '0.2002', A: '10000', T: clock });

    const posId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
    store.upsertPosition({
      id: posId, mode: 'live', symbol: 'ALGOUSDT', direction: 'long_aster', status: 'hedged',
      asterQty: '1000', asterAvgPrice: '0.1976', asterClosedQty: '0', asterCloseAvgPrice: null,
      binanceQty: '1000', binanceAvgPrice: '0.2000', binanceClosedQty: '0', binanceCloseAvgPrice: null,
      residualQty: '0', entrySpreadBps: 120, exitSpreadBps: null, realizedPnlUsd: null, feesUsd: null, netPnlUsd: null,
      openedAt: clock - 60_000, hedgedAt: clock - 59_900, unwindingAt: null, closedAt: null, attentionReason: null, updatedAt: clock - 59_900,
    });

    // Simulate a concurrent hedger merge occurring WHILE aster.depth() is in flight!
    const asterRace = makeFakeAsterApi({
      depth: async (symbol) => {
        const cur = store.getPosition(posId)!;
        store.upsertPosition({ ...cur, asterQty: '1500', status: 'hedging', updatedAt: clock + 5 });
        return { symbol, bids: [['0.2000', '50000']], asks: [['0.2002', '50000']], lastUpdateId: 1, venueTime: clock, receivedAt: clock };
      },
    });
    const binance = makeFakeBinanceConnector();
    const hedger = new WickHedger({
      binance, binanceBinding: BINDING, feed, store, getRules: () => SAMPLE_RULES,
      onHaltRequired: () => undefined, onAlert: () => undefined, now: () => clock,
    });
    const unwinder = new WickUnwinder({
      asterAccountId: '0x0000000000000000000000000000000000000014',
      aster: asterRace, binance, hedger, feed, store, getUniverseEntry: () => SAMPLE_UNIVERSE_ENTRY,
      onHaltRequired: () => undefined, onAlert: () => undefined, now: () => clock,
    });

    await unwinder.tick(DEFAULT_WICK_CONFIG, new AbortController().signal);
    const afterTick = store.getPosition(posId)!;
    assert.equal(afterTick.asterQty, '1500', 'evaluatePosition 绝不能用 await 前的旧快照覆盖并发合入的 1500 持仓');
    assert.equal(afterTick.status, 'hedging');

    // forceUnwind MUST refuse status === 'hedging' (Round-2 P0-3)
    await assert.rejects(
      () => unwinder.forceUnwind(posId, DEFAULT_WICK_CONFIG, new AbortController().signal),
      /对冲腿仍在执行中/,
    );

    // Late dust unwind update on already-closed position MUST NOT regress status back to unwinding (Round-2 P0-2b)
    const closedId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';
    store.upsertPosition({
      id: closedId, mode: 'live', symbol: 'ALGOUSDT', direction: 'long_aster', status: 'closed',
      asterQty: '1000', asterAvgPrice: '0.1976', asterClosedQty: '995', asterCloseAvgPrice: '0.2000',
      binanceQty: '1000', binanceAvgPrice: '0.2000', binanceClosedQty: '1000', binanceCloseAvgPrice: '0.2000',
      residualQty: '0', entrySpreadBps: 120, exitSpreadBps: 5, realizedPnlUsd: '2.4', feesUsd: '0.4', netPnlUsd: '2.0',
      openedAt: clock - 60_000, hedgedAt: clock - 59_900, unwindingAt: clock - 5_000, closedAt: clock - 1_000, attentionReason: null, updatedAt: clock - 1_000,
    });
    store.upsertOrder({
      clientOrderId: 'wk-u0-latedust', exchangeOrderId: 'ex-d', mode: 'live', role: 'unwind',
      symbol: 'ALGOUSDT', side: 'sell', tier: 0, price: '0.2000', qty: '5', filledQty: '0', accountedQty: '0',
      avgPrice: null, anchorPrice: '0.2000', targetBps: 0, status: 'new', positionId: closedId,
      createdAt: clock - 5_000, updatedAt: clock - 5_000, closedAt: null,
    });
    await unwinder.handleAsterUnwindUpdate({
      clientOrderId: 'wk-u0-latedust', orderId: 'ex-d', symbol: 'ALGOUSDT', side: 'sell', positionSide: 'BOTH',
      price: '0.2000', quantity: '5', filledQuantity: '5', averagePrice: '0.2000', status: 'filled', updateTime: clock,
    }, DEFAULT_WICK_CONFIG, new AbortController().signal);
    assert.equal(store.getPosition(closedId)?.status, 'closed', '已平仓记录收到迟到成交绝不能回退为 unwinding');

    // telemetrySummary equityCurve excludes dismissed attention rows (netPnlUsd === null) (Round-2 P2-4)
    assert.equal(store.getPosition(closedId)?.netPnlUsd, null, '旧仓没有平仓手续费证据，迟到回报不能伪造净收益');
    store.upsertPosition({ ...store.getPosition(closedId)!, id: 'known-profit', netPnlUsd: '2.00' });
    const dismissedId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb3';
    store.upsertPosition({
      ...store.getPosition(closedId)!, id: dismissedId, netPnlUsd: null, closedAt: clock - 500,
    });
    const tel = store.telemetrySummary(1, clock, 'live');
    assert.equal(tel.equityCurve.length, 1, 'equityCurve 不应包含人工归档(netPnlUsd=NULL)的 $0 伪点');
    store.close();
  } finally {
    cleanDir(dir);
  }
});

test('R3 Round-2 P0-4 / P1-1 / P1-3 / P1-4 / P1-5 / P1-6：停机防绕过、冷启动晋级 hedged、预检 409 回执、热订阅重连保留、多仓聚合成交反推', async () => {
  // 1. BinanceBookFeed hot SUBSCRIBE survives reconnect (Round-2 P1-4)
  const openedUrls: string[] = [];
  const sentFrames: string[] = [];
  let activeCloseCb: (() => void) | undefined;
  let activeOpenCb: (() => void) | undefined;
  const feed = new BinanceBookFeed({
    wsFactory: url => {
      openedUrls.push(url);
      return {
        readyState: 1,
        send: data => { sentFrames.push(data); },
        addEventListener: (type, fn) => {
          if (type === 'open') activeOpenCb = () => fn({});
          if (type === 'close') activeCloseCb = () => fn({});
        },
        removeEventListener: () => undefined,
        close: () => undefined,
      };
    },
  });
  feed.setSymbols(['BTCUSDT']);
  feed.start();
  activeOpenCb?.();
  feed.setSymbols(['BTCUSDT', 'ALGOUSDT']);
  assert.ok(sentFrames.some(f => f.includes('algousdt@bookTicker')));
  // Simulate WS drop -> retry after backoff MUST subscribe BOTH btcusdt AND algousdt!
  activeCloseCb?.();
  await new Promise(r => setTimeout(r, 600));
  assert.ok(openedUrls.length >= 2 && openedUrls[1]!.includes('algousdt@bookTicker'), '热订阅后断线重连必须保留新增币种');
  feed.stop();

  const dir = tempDir();
  try {
    let clock = 1_700_000_000_000;
    const store = openWickStore(dir, () => clock);
    const localFeed = new BinanceBookFeed({ now: () => clock });
    localFeed.ingestPayload({ s: 'ALGOUSDT', b: '0.2000', B: '10000', a: '0.2002', A: '10000', T: clock });

    // 2. P1-1: Cold-start recoverUnsettledHedges promotes fully hedged `hedging` position -> `hedged`
    const recPosId = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1';
    store.upsertPosition({
      id: recPosId, mode: 'live', symbol: 'ALGOUSDT', direction: 'long_aster', status: 'hedging',
      asterQty: '500', asterAvgPrice: '0.2000', asterClosedQty: '0', asterCloseAvgPrice: null,
      binanceQty: '0', binanceAvgPrice: null, binanceClosedQty: '0', binanceCloseAvgPrice: null,
      residualQty: '0', entrySpreadBps: null, exitSpreadBps: null, realizedPnlUsd: null, feesUsd: null, netPnlUsd: null,
      openedAt: clock - 20_000, hedgedAt: null, unwindingAt: null, closedAt: null, attentionReason: null, updatedAt: clock - 20_000,
    });
    store.insertHedge({
      clientOrderId: 'wh-h1-promote1', positionId: recPosId, mode: 'live', role: 'hedge',
      attempt: 1, symbol: 'ALGOUSDT', side: 'sell', orderType: 'LIMIT_IOC', limitPrice: '0.1990', qty: '500',
      filledQty: '0', avgPrice: null, feeUsd: null, status: 'inflight', remoteId: null, sentAt: clock - 15_000, ackAt: null, fillTriggerAt: clock - 15_000, error: null,
    });
    const hedgerPromote = new WickHedger({
      binance: makeFakeBinanceConnector({
        query: async (_b, req) => ({
          clientOrderId: req.clientOrderId, remoteId: 'bn-prom', symbol: req.symbol, side: req.side,
          quantity: req.quantity, filledQuantity: '500', averagePrice: '0.2000', status: 'filled', terminal: true, updatedAt: clock,
        }),
      }),
      binanceBinding: BINDING, feed: localFeed, store, getRules: () => SAMPLE_RULES,
      onHaltRequired: () => undefined, onAlert: () => undefined, now: () => clock, sleep: async () => undefined,
    });
    const recRep = await hedgerPromote.recoverUnsettledHedges(new AbortController().signal);
    assert.equal(recRep.requiresHalt, false);
    assert.equal(store.getPosition(recPosId)?.status, 'hedged', '冷启动恢复满额对冲单后必须将仓位晋级为 hedged');

    // 3. P1-5: Coexisting 2 live positions on ALGOUSDT -> reconcileUnknownHedge aggregates expected qty across both!
    const pos2Id = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc2';
    store.upsertPosition({
      id: pos2Id, mode: 'live', symbol: 'ALGOUSDT', direction: 'long_aster', status: 'unwinding',
      asterQty: '500', asterAvgPrice: '0.2000', asterClosedQty: '500', asterCloseAvgPrice: '0.2001',
      binanceQty: '500', binanceAvgPrice: '0.2000', binanceClosedQty: '0', binanceCloseAvgPrice: null,
      residualQty: '0', entrySpreadBps: 50, exitSpreadBps: null, realizedPnlUsd: null, feesUsd: null, netPnlUsd: null,
      openedAt: clock - 10_000, hedgedAt: clock - 9_900, unwindingAt: clock - 5_000, closedAt: null, attentionReason: null, updatedAt: clock - 5_000,
    });
    store.insertHedge({
      clientOrderId: 'wh-u1-coexist', positionId: pos2Id, mode: 'live', role: 'unwind',
      attempt: 1, symbol: 'ALGOUSDT', side: 'buy', orderType: 'LIMIT_IOC', limitPrice: '0.2010', qty: '500',
      filledQty: '0', avgPrice: null, feeUsd: null, status: 'unknown', remoteId: null, sentAt: clock - 20_000, ackAt: null, fillTriggerAt: clock - 20_000, error: null,
    });
    // Live Binance shows only 500 short (pos2's unwind ACTUALLY filled, leaving only pos1's 500!), whereas aggregate DB expected is 1000 short!
    const hedgerCoexist = new WickHedger({
      binance: makeFakeBinanceConnector({
        query: async () => null,
        account: async () => ({
          venue: 'binance', accountId: '10008899', positionModes: { ALGOUSDT: 'one-way' }, openOrders: [], receivedAt: clock,
          positions: [{ symbol: 'ALGOUSDT', side: 'short', quantity: '500' }],
        }),
      }),
      binanceBinding: BINDING, feed: localFeed, store, getRules: () => SAMPLE_RULES,
      onHaltRequired: () => undefined, onAlert: () => undefined, now: () => clock, sleep: async () => undefined,
    });
    const recCoexist = await hedgerCoexist.recoverUnsettledHedges(new AbortController().signal);
    assert.equal(recCoexist.requiresHalt, true, '多仓共存时 live=500 vs 聚合账本=1000 不一致必须升级 attention 而非误判未成交');
    assert.equal(store.getPosition(pos2Id)?.status, 'attention');
    store.close();

    // 4. Engine P0-4 (pause/stop refuse halted), P1-3 (preflight VenueError -> 409 rejected receipt), P1-6 (live order blocks shadow, no spurious outage alert), P0-3 (watchdog on unwinding gap)
    const dir2 = tempDir();
    try {
      const faultAlerts: string[] = [];
      let failPreflightOnce = true;
      const engine = new WickEngine({
        dataDir: dir2,
        asterAccountName: 'wick',
        asterAccountId: '0x0000000000000000000000000000000000000014',
        binanceSource: 'oil',
        binanceBinding: BINDING,
        aster: makeFakeAsterApi({
          getPositionMode: async () => {
            if (failPreflightOnce) {
              failPreflightOnce = false;
              throw new VenueError('uncertain', 'aster 503');
            }
            return 'one-way';
          },
        }),
        binance: makeFakeBinanceConnector(),
        fetchImpl: (async () => new Response(JSON.stringify({ symbols: [] }), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch,
        l205Check: async () => ({ blocked: new Map() }),
        wsFactory: () => ({ readyState: 1, addEventListener: () => undefined, removeEventListener: () => undefined, close: () => undefined }),
        onAlert: (cat, text) => { if (cat === 'aster-wick-fault') faultAlerts.push(text); },
      });
      await engine.initialize(new AbortController().signal);
      const reader = asterWickTradeRequests(engine);

      // P1-3: VenueError during live preflight -> 409 preflight_failed + durable rejected receipt
      await assert.rejects(
        () => engine.start({ requestId: 'req-pref-fail', mode: 'live', confirmLive: true }, 'sess-1'),
        (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'preflight_failed',
      );
      const prefReceipt = await reader.read(
        { domain: 'aster-wick', operation: 'start', requestId: 'req-pref-fail' },
        { subject: 'sess-1', signal: new AbortController().signal },
      );
      assert.equal(prefReceipt.state, 'rejected', '预检失败必须写 rejected 回执，避免死锁浏览器 sessionStorage');

      // P1-6: Live start succeeds with ZERO spurious WS outage alert
      const started = await engine.start({ requestId: 'req-live-clean', mode: 'live', confirmLive: true }, 'sess-1');
      assert.equal(started.status, 'running');
      assert.equal(faultAlerts.length, 0, '正常启动期间绝不误报流中断告警');

      // P0-4: emergencyCancel -> halted -> pause() and stop() MUST reject with 409 halted
      await engine.emergencyCancel({ requestId: 'req-emg-1', expectedSessionId: started.sessionId }, 'sess-1');
      assert.equal(engine.stateView().status, 'halted');
      await assert.rejects(
        () => engine.pause({ requestId: 'req-p-halted', expectedSessionId: started.sessionId }, 'sess-1'),
        (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'halted',
      );
      await assert.rejects(
        () => engine.stop({ requestId: 'req-s-halted', expectedSessionId: started.sessionId }, 'sess-1'),
        (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'halted',
      );

      // P1-6: Active live order in DB blocks switching to shadow even with clearHalt
      engine.store.upsertOrder({
        clientOrderId: 'wk-c1-openlive', exchangeOrderId: 'ex-open', mode: 'live', role: 'catch',
        symbol: 'ALGOUSDT', side: 'buy', tier: 1, price: '0.19', qty: '100', filledQty: '0', accountedQty: '0',
        avgPrice: null, anchorPrice: '0.20', targetBps: 100, status: 'unknown', positionId: null,
        createdAt: Date.now(), updatedAt: Date.now(), closedAt: null,
      });
      await assert.rejects(
        () => engine.start({ requestId: 'req-sh-liveord', mode: 'shadow', clearHalt: true }, 'sess-1'),
        (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'live_orders_open',
      );

      await assert.rejects(
        engine.start({ requestId: 'req-live-unresolved', mode: 'live', confirmLive: true, clearHalt: true }, 'sess-1'),
        (err: unknown) => err instanceof ContractError && err.code === 'orders_pending',
      );
      const pending = engine.store.getOrder('wk-c1-openlive')!;
      engine.store.upsertOrder({ ...pending, status: 'canceled', closedAt: Date.now() });
      const restarted = await engine.start({ requestId: 'req-live-res2', mode: 'live', confirmLive: true, clearHalt: true }, 'sess-1');
      assert.equal(restarted.status, 'running');
      engine.store.upsertOrder({ ...pending, clientOrderId: 'wk-c1-stop-pending' });
      const stopWithOpenOrd = await engine.stop({ requestId: 'req-stop-openord', expectedSessionId: restarted.sessionId }, 'sess-1');
      assert.equal(stopWithOpenOrd.status, 'paused', '仍有未终结实盘挂单时 stop() 必须保持 paused 继续补撤与对账，绝不进入 stopped');
      // Close the synthetic order so subsequent tests start clean
      engine.store.upsertOrder({
        clientOrderId: 'wk-c1-stop-pending', exchangeOrderId: 'ex-open', mode: 'live', role: 'catch',
        symbol: 'ALGOUSDT', side: 'buy', tier: 1, price: '0.19', qty: '100', filledQty: '0', accountedQty: '0',
        avgPrice: null, anchorPrice: '0.20', targetBps: 100, status: 'canceled', positionId: null,
        createdAt: Date.now(), updatedAt: Date.now(), closedAt: Date.now(),
      });

      // Round-3 P2-3 & Round-2 P0-3: checkNakedExposureWatchdog triggers on unwinding remaining-leg gap (asterQty==binanceQty==5000, asterClosed=5000, binanceClosed=0 -> $1000 naked!)
      let wdClock = 1_700_000_000_000;
      const dir3 = tempDir();
      try {
        const wdEngine = new WickEngine({
          dataDir: dir3,
          asterAccountName: 'wick',
          asterAccountId: '0x0000000000000000000000000000000000000014',
          binanceSource: 'oil',
          binanceBinding: BINDING,
          aster: makeFakeAsterApi(),
          binance: makeFakeBinanceConnector(),
          fetchImpl: (async () => new Response(JSON.stringify({ symbols: [] }), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch,
          l205Check: async () => ({ blocked: new Map() }),
          wsFactory: () => ({ readyState: 1, addEventListener: () => undefined, removeEventListener: () => undefined, close: () => undefined }),
          now: () => wdClock,
        });
        await wdEngine.initialize(new AbortController().signal);
        const nakedPosId = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1';
        wdEngine.store.upsertPosition({
          id: nakedPosId, mode: 'live', symbol: 'ALGOUSDT', direction: 'long_aster', status: 'unwinding',
          asterQty: '5000', asterAvgPrice: '0.2000', asterClosedQty: '5000', asterCloseAvgPrice: '0.2000',
          binanceQty: '5000', binanceAvgPrice: '0.2000', binanceClosedQty: '0', binanceCloseAvgPrice: null,
          residualQty: '0', entrySpreadBps: 80, exitSpreadBps: null, realizedPnlUsd: null, feesUsd: null, netPnlUsd: null,
          openedAt: wdClock - 10_000, hedgedAt: wdClock - 9_900, unwindingAt: wdClock - 1_000, closedAt: null, attentionReason: null, updatedAt: wdClock - 1_000,
        });
        let loopIter = 0;
        let haltedStatus = '';
        await wdEngine.runLoop({
          stopped: () => loopIter >= 2,
          notReady: () => null,
          pause: async () => {
            loopIter++;
            if (loopIter === 2) haltedStatus = wdEngine.stateView().status;
            wdClock += 6_000;
          },
        });
        assert.equal(haltedStatus, 'halted', '看门狗触发后引擎必须进入 halted');
        const verifyWdStore = openWickStore(dir3, () => wdClock);
        assert.equal(verifyWdStore.getPosition(nakedPosId)?.status, 'attention', '平仓期剩余净腿裸露超限必须被看门狗捕获升级 attention');
        verifyWdStore.close();
      } finally {
        cleanDir(dir3);
      }

      // Round-3 P1-2: concurrent enterHalted() during pause()'s await cancelAll MUST NOT be overwritten back to paused
      const dir4 = tempDir();
      try {
        let onCancelStart: (() => void) | undefined;
        let releasePauseCancel!: () => void;
        const pauseCancelGate = new Promise<void>(resolve => { releasePauseCancel = resolve; });
        const raceEngine = new WickEngine({
          dataDir: dir4,
          asterAccountName: 'wick',
          asterAccountId: '0x0000000000000000000000000000000000000014',
          binanceSource: 'oil',
          binanceBinding: BINDING,
          aster: makeFakeAsterApi({
            cancelOrder: async (_acc, symbol, cid, opts) => {
              opts.beforeSend();
              onCancelStart?.();
              await pauseCancelGate;
              return {
                clientOrderId: cid, orderId: 'r-p', symbol, side: 'buy', positionSide: 'BOTH',
                price: '0.19', quantity: '100', filledQuantity: '0', averagePrice: null, status: 'canceled', updateTime: Date.now(),
              };
            },
          }),
          binance: makeFakeBinanceConnector(),
          fetchImpl: (async () => new Response(JSON.stringify({ symbols: [] }), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch,
          l205Check: async () => ({ blocked: new Map() }),
          wsFactory: () => ({ readyState: 1, addEventListener: () => undefined, removeEventListener: () => undefined, close: () => undefined }),
        });
        await raceEngine.initialize(new AbortController().signal);
        const sLive = await raceEngine.start({ requestId: 'req-race-start', mode: 'live', confirmLive: true }, 'sess-1');
        raceEngine.feed.ingestPayload({ s: 'ALGOUSDT', b: '0.1999', B: '10000', a: '0.2001', A: '10000', T: Date.now() });
        await raceEngine.quoter.reconcileAll({
          universe: [SAMPLE_UNIVERSE_ENTRY], config: DEFAULT_WICK_CONFIG, mode: 'live',
          canOpenNew: true, blockedSymbols: new Set(), signal: new AbortController().signal,
        });
        // While pause() awaits cancelAll, trigger halt via daily loss limit / naked exposure callback!
        let haltedInjected = false;
        onCancelStart = () => {
          if (haltedInjected) return;
          haltedInjected = true;
          // Trigger enterHalted via private test-safe path: insert big live loss & call handlePositionClosed via unwinder attention or direct fault
          const attnId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1';
          raceEngine.store.upsertPosition({
            id: attnId, mode: 'live', symbol: 'ALGOUSDT', direction: 'long_aster', status: 'closed',
            asterQty: '10000', asterAvgPrice: '0.2', asterClosedQty: '10000', asterCloseAvgPrice: '0.1',
            binanceQty: '10000', binanceAvgPrice: '0.2', binanceClosedQty: '10000', binanceCloseAvgPrice: '0.2',
            residualQty: '0', entrySpreadBps: 50, exitSpreadBps: 0, realizedPnlUsd: '-500', feesUsd: '1', netPnlUsd: '-501',
            openedAt: Date.now() - 10_000, hedgedAt: Date.now() - 9_900, unwindingAt: Date.now() - 1_000, closedAt: Date.now(),
            attentionReason: null, updatedAt: Date.now(),
          });
          // Simulate unwinder invoking its onPositionClosed callback (daily loss > $300 -> enterHalted)
          (raceEngine as unknown as { handlePositionClosed(p: unknown): void }).handlePositionClosed(raceEngine.store.getPosition(attnId)!);
        };
        const pauseP = raceEngine.pause({ requestId: 'req-race-pause', expectedSessionId: sLive.sessionId }, 'sess-1');
        await new Promise(r => setTimeout(r, 20));
        releasePauseCancel();
        await assert.rejects(
          () => pauseP,
          (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'halted',
        );
        assert.equal(raceEngine.stateView().status, 'halted', 'pause 异步返回后绝不能把并发触发的 halted 覆写回 paused');
        await raceEngine.drain();
      } finally {
        cleanDir(dir4);
      }

      await engine.drain();
    } finally {
      cleanDir(dir2);
    }
  } finally {
    cleanDir(dir);
  }
});

test('AsterWick SQLite 预编译、dailyClosedStats 与 telemetrySummary 分层边界缓存及回滚/跨日/滑窗失效', () => {
  const dir = tempDir();
  try {
    let clock = Date.UTC(2026, 11, 1, 12, 0, 0);
    const store = openWickStore(dir, () => clock);

    const mkClosedPos = (id: string, closedAt: number, netPnlUsd: string, mode: 'live' | 'shadow' = 'live') => ({
      id, mode, symbol: 'ALGOUSDT', direction: 'long_aster' as const, status: 'closed' as const,
      asterQty: '100', asterAvgPrice: '0.2', asterClosedQty: '100', asterCloseAvgPrice: '0.21',
      binanceQty: '100', binanceAvgPrice: '0.2', binanceClosedQty: '100', binanceCloseAvgPrice: '0.2',
      residualQty: '0', entrySpreadBps: 50, exitSpreadBps: 5, realizedPnlUsd: netPnlUsd, feesUsd: '0', netPnlUsd,
      openedAt: closedAt - 10_000, hedgedAt: closedAt - 9_000, unwindingAt: closedAt - 1_000, closedAt,
      attentionReason: null, updatedAt: closedAt,
    });

    const day1Start = Date.UTC(2026, 11, 1, 0, 0, 0);
    store.upsertPosition(mkClosedPos('11111111-1111-4111-8111-111111111101', clock - 3_600_000, '-12.5'));
    store.upsertPosition(mkClosedPos('11111111-1111-4111-8111-111111111102', clock - 1_800_000, '-7.5'));
    const stats1 = store.dailyClosedStats(day1Start, 'live');
    assert.equal(stats1.netPnlUsd, -20);
    assert.equal(stats1.consecutiveLosses, 2);

    // 事务回滚后，dailyClosedStats 与 telemetrySummary 绝不残留假数据
    assert.throws(() => {
      store.tx(() => {
        store.upsertPosition(mkClosedPos('11111111-1111-4111-8111-111111111103', clock - 60_000, '-500'));
        store.insertTelemetry({
          at: clock - 30_000, mode: 'live', kind: 'hedge', symbol: 'ALGOUSDT',
          wsDelayMs: 5, prepMs: 2, roundTripMs: 42, expectedSlipBps: 1, actualSlipBps: 1.5, note: null,
        });
        throw new Error('rollback wick');
      });
    }, /rollback wick/);
    assert.equal(store.dailyClosedStats(day1Start, 'live').total, 2, '回滚不得污染 dailyClosedStats 缓存');
    assert.equal(store.telemetrySummary(24, clock).hedgeCount, 0, '回滚不得污染 telemetrySummary 缓存');

    // 插入一条遥测后：telemetry 统计立即更新，且复用权益曲线
    const telT1 = clock - 20 * 3_600_000; // 4 小时前于 24h 左边界内，20 小时后刚好从 24h 左边界滑出
    store.insertTelemetry({
      at: telT1, mode: 'live', kind: 'hedge', symbol: 'ALGOUSDT',
      wsDelayMs: 10, prepMs: 2, roundTripMs: 30, expectedSlipBps: 1, actualSlipBps: 2, note: null,
    });
    const sum1 = store.telemetrySummary(24, clock, 'live');
    assert.equal(sum1.hedgeCount, 1);
    assert.equal(sum1.equityCurve.length, 2);

    // 在边界之内推进时钟（since <= minTelemetryAt && since <= minClosedAt）命中缓存且结果严格一致
    clock += 60_000;
    const sumWithin = store.telemetrySummary(24, clock, 'live');
    assert.deepEqual(sumWithin, sum1);

    // 时钟前进导致最老遥测 telT1 滑出 24h 窗口（since > telT1），即便零写入也必须立即重算，且仍复用到期的 2 笔平仓曲线
    clock = telT1 + 24 * 3_600_000 + 1;
    const sumSlidTel = store.telemetrySummary(24, clock, 'live');
    assert.equal(sumSlidTel.hedgeCount, 0, '最老遥测滑出时间窗口后必须立即失效重算');
    assert.equal(sumSlidTel.equityCurve.length, 2, '平仓曲线仍在 24h 内应继续保留');

    // 继续推进时钟使全部已平仓位置也滑出 24h 窗口，即便零写入也必须立即清空 equityCurve
    clock = day1Start + 12 * 3_600_000 + 24 * 3_600_000;
    const sumSlidAll = store.telemetrySummary(24, clock, 'live');
    assert.equal(sumSlidAll.equityCurve.length, 0, '已平仓曲线滑出 24h 窗口后也应立即失效重算');

    // 跨 UTC 零点传新 sinceMs 必须清零当日起算统计
    const day2Start = Date.UTC(2026, 11, 2, 0, 0, 0);
    assert.equal(store.dailyClosedStats(day2Start, 'live').total, 0);

    // prune 清理超过保留期的遥测须失效缓存
    store.insertTelemetry({
      at: clock - 20 * 86_400_000, mode: 'live', kind: 'cancel', symbol: 'ALGOUSDT',
      wsDelayMs: null, prepMs: null, roundTripMs: null, expectedSlipBps: null, actualSlipBps: null, note: null,
    });
    assert.equal(store.telemetrySummary(336, clock - 19 * 86_400_000, 'live').cancelCount, 1);
    store.prune(clock);
    assert.equal(store.telemetrySummary(336, clock - 19 * 86_400_000, 'live').cancelCount, 0);

    // P3：非有限 hours 兜底与同毫秒并列边界/时钟回拨/外部篡改防御
    const nanFallback = store.telemetrySummary(Number.NaN, clock, 'live');
    assert.equal(nanFallback.hours, 24);

    const tieAt = clock + 100_000;
    store.insertTelemetry({
      at: tieAt, mode: 'live', kind: 'hedge', symbol: 'ALGOUSDT',
      wsDelayMs: 5, prepMs: 1, roundTripMs: 25, expectedSlipBps: 1, actualSlipBps: 1, note: 'tie-1',
    });
    store.insertTelemetry({
      at: tieAt, mode: 'live', kind: 'hedge', symbol: 'ALGOUSDT',
      wsDelayMs: 6, prepMs: 1, roundTripMs: 35, expectedSlipBps: 1, actualSlipBps: 2, note: 'tie-2',
    });
    const atTieExact = store.telemetrySummary(1, tieAt + 3_600_000, 'live');
    assert.equal(atTieExact.hedgeCount, 2, 'since === minTelemetryAt 时应完整包含同毫秒并列行');
    const pastTie = store.telemetrySummary(1, tieAt + 3_600_000 + 1, 'live');
    assert.equal(pastTie.hedgeCount, 0, 'since > minTelemetryAt 时应立即清零');
    // 时钟回拨（since < sinceLo）且扩大查询覆盖历史记录时不得误命中窄窗缓存
    store.insertTelemetry({
      at: tieAt - 10 * 3_600_000, mode: 'live', kind: 'cancel', symbol: 'ALGOUSDT',
      wsDelayMs: null, prepMs: null, roundTripMs: null, expectedSlipBps: null, actualSlipBps: null, note: null,
    });
    const earlierRollback = store.telemetrySummary(1, tieAt - 9 * 3_600_000, 'live');
    assert.equal(earlierRollback.cancelCount, 1);

    // 修改返回样本副本不得污染缓存
    const copyCheck1 = store.telemetrySummary(1, tieAt + 3_600_000, 'live');
    if (copyCheck1.recentSamples[0]) copyCheck1.recentSamples[0].symbol = 'MUTATED';
    const copyCheck2 = store.telemetrySummary(1, tieAt + 3_600_000, 'live');
    assert.notEqual(copyCheck2.recentSamples[0]?.symbol, 'MUTATED');

    store.close();
  } finally {
    cleanDir(dir);
  }

  // LIMIT 2000 截断与双层窗口独立滑出精确边沿验证
  const limitDir = tempDir();
  try {
    const t0 = Date.UTC(2026, 11, 5, 10, 0, 0);
    const lStore = openWickStore(limitDir, () => t0);
    lStore.tx(() => {
      for (let i = 0; i < 2005; i++) {
        const at = t0 + i * 1_000;
        lStore.insertTelemetry({
          at, mode: 'shadow', kind: 'hedge', symbol: 'ALGOUSDT',
          wsDelayMs: 5, prepMs: 1, roundTripMs: 20, expectedSlipBps: 1, actualSlipBps: 1, note: null,
        });
        lStore.upsertPosition({
          id: `22222222-2222-4222-8222-${String(i).padStart(12, '0')}`,
          mode: 'shadow', symbol: 'ALGOUSDT', direction: 'long_aster', status: 'closed',
          asterQty: '10', asterAvgPrice: '0.2', asterClosedQty: '10', asterCloseAvgPrice: '0.21',
          binanceQty: '10', binanceAvgPrice: '0.2', binanceClosedQty: '10', binanceCloseAvgPrice: '0.2',
          residualQty: '0', entrySpreadBps: 40, exitSpreadBps: 5, realizedPnlUsd: '1', feesUsd: '0', netPnlUsd: '1',
          openedAt: at - 100, hedgedAt: at - 50, unwindingAt: at - 10, closedAt: at,
          attentionReason: null, updatedAt: at,
        });
      }
    });

    // since = t0: DESC LIMIT 2000 选中 i=5..2004 (minTelemetryAt = t0 + 5000); ASC LIMIT 2000 选中 i=0..1999 (minClosedAt = t0)
    const sAt0 = lStore.telemetrySummary(1, t0 + 3_600_000, 'shadow');
    assert.equal(sAt0.hedgeCount, 2000);
    assert.equal(sAt0.equityCurve.length, 2000);
    assert.equal(sAt0.equityCurve[0]!.at, t0);

    // since = t0 + 5000: 遥测仍 <= minTelemetryAt 保持 2000，平仓曲线越过 minClosedAt (t0) 重算到 i=5..2004
    const sAt5000 = lStore.telemetrySummary(1, t0 + 3_600_000 + 5_000, 'shadow');
    assert.equal(sAt5000.hedgeCount, 2000);
    assert.equal(sAt5000.equityCurve.length, 2000);
    assert.equal(sAt5000.equityCurve[0]!.at, t0 + 5_000);

    // since = t0 + 5001: 同时越过 minTelemetryAt 与新 minClosedAt (t0 + 5000)，两者立即降为 1999
    const sAt5001 = lStore.telemetrySummary(1, t0 + 3_600_000 + 5_001, 'shadow');
    assert.equal(sAt5001.hedgeCount, 1999);
    assert.equal(sAt5001.equityCurve.length, 1999);
    assert.equal(sAt5001.equityCurve[0]!.at, t0 + 6_000);

    lStore.close();
  } finally {
    cleanDir(limitDir);
  }
});

// ---- 10. R3 Restart Auto-Recovery & Fail-Closed Guard Suite ----------------------------------------

function makeStubWsFactory(): () => WsLike {
  return () => {
    const listeners = new Map<string, Set<(ev: unknown) => void>>();
    const emit = (type: string, ev: unknown) => {
      for (const fn of listeners.get(type) ?? []) fn(ev);
    };
    const t = setTimeout(() => emit('open', {}), 1);
    t.unref?.();
    return {
      readyState: 1,
      addEventListener(type, fn) {
        let set = listeners.get(type);
        if (!set) { set = new Set(); listeners.set(type, set); }
        set.add(fn);
      },
      removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
      close() { clearTimeout(t); },
    };
  };
}

function makeStubEngine(
  dir: string,
  overrides: Partial<ConstructorParameters<typeof WickEngine>[0]> = {},
): WickEngine {
  return new WickEngine({
    dataDir: dir,
    asterAccountName: 'wick',
    asterAccountId: '0x111122223333444455556666777788889999abcd',
    binanceSource: 'oil',
    binanceBinding: BINDING,
    aster: makeFakeAsterApi({}, overrides.now),
    binance: makeFakeBinanceConnector(),
    l205Check: async () => ({ blocked: new Map() }),
    fetchImpl: (async () => new Response('{"symbols":[]}', { status: 200 })) as typeof fetch,
    wsFactory: makeStubWsFactory(),
    isAsterStreamHealthy: () => true,
    preflightRetryDelaysMs: [5, 10],
    preflightTimeoutMs: 500,
    asterStreamWarmupMs: 15_000,
    log: () => undefined,
    ...overrides,
  });
}

test('R3 持久化与回滚兼容：旧 v1 库平滑补建 wick_runtime_state、user_version 保持 1、clearWickRuntimeState 无库不建文件', () => {
  const emptyDir = tempDir();
  try {
    // 1. No DB yet -> clearWickRuntimeState must NOT create aster-wick.sqlite
    clearWickRuntimeState(emptyDir);
    assert.equal(existsSync(join(emptyDir, WICK_DB_FILE)), false, '未建库时清理运行态不得提前创建 SQLite 文件');

    // 2. Simulate pre-upgrade v0.186.3 database (user_version = 1 without wick_runtime_state table)
    const legacyDb = new DatabaseSync(join(emptyDir, WICK_DB_FILE));
    legacyDb.exec(`
      CREATE TABLE wick_config (id INTEGER PRIMARY KEY CHECK (id = 1), revision INTEGER NOT NULL, updated_at INTEGER NOT NULL, json TEXT NOT NULL);
      INSERT INTO wick_config (id, revision, updated_at, json) VALUES (1, 1, 1000, '${JSON.stringify(DEFAULT_WICK_CONFIG)}');
      CREATE TABLE wick_orders (client_order_id TEXT PRIMARY KEY, exchange_order_id TEXT, mode TEXT NOT NULL, symbol TEXT NOT NULL, role TEXT NOT NULL, tier INTEGER NOT NULL, side TEXT NOT NULL, price TEXT NOT NULL, qty TEXT NOT NULL, filled_qty TEXT NOT NULL, accounted_qty TEXT NOT NULL DEFAULT '0', avg_price TEXT, anchor_price TEXT NOT NULL, target_bps REAL NOT NULL, status TEXT NOT NULL, position_id TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, closed_at INTEGER);
      CREATE TABLE wick_positions (id TEXT PRIMARY KEY, mode TEXT NOT NULL, symbol TEXT NOT NULL, direction TEXT NOT NULL, status TEXT NOT NULL, aster_qty TEXT NOT NULL, aster_avg_price TEXT NOT NULL, aster_closed_qty TEXT NOT NULL, aster_close_avg_price TEXT, binance_qty TEXT NOT NULL, binance_avg_price TEXT, binance_closed_qty TEXT NOT NULL, binance_close_avg_price TEXT, residual_qty TEXT NOT NULL, entry_spread_bps REAL, exit_spread_bps REAL, realized_pnl_usd TEXT, fees_usd TEXT, net_pnl_usd TEXT, opened_at INTEGER NOT NULL, hedged_at INTEGER, unwinding_at INTEGER, closed_at INTEGER, attention_reason TEXT, updated_at INTEGER NOT NULL);
      CREATE TABLE wick_hedges (client_order_id TEXT PRIMARY KEY, position_id TEXT NOT NULL, mode TEXT NOT NULL, role TEXT NOT NULL, attempt INTEGER NOT NULL, symbol TEXT NOT NULL, side TEXT NOT NULL, order_type TEXT NOT NULL, limit_price TEXT, qty TEXT NOT NULL, filled_qty TEXT NOT NULL, avg_price TEXT, fee_usd TEXT, status TEXT NOT NULL, remote_id TEXT, sent_at INTEGER NOT NULL, ack_at INTEGER, fill_trigger_at INTEGER NOT NULL, error TEXT);
      CREATE TABLE wick_telemetry (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, mode TEXT NOT NULL, kind TEXT NOT NULL, symbol TEXT NOT NULL, ws_delay_ms REAL, prep_ms REAL, round_trip_ms REAL, expected_slip_bps REAL, actual_slip_bps REAL, note TEXT);
      CREATE TABLE wick_commands (request_id TEXT PRIMARY KEY, operation TEXT NOT NULL, digest TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'accepted', rejection_code TEXT, reference_kind TEXT NOT NULL, reference_id TEXT NOT NULL, accepted_at INTEGER NOT NULL, response_json TEXT NOT NULL, session_digest TEXT);
      INSERT INTO wick_positions (id, mode, symbol, direction, status, aster_qty, aster_avg_price, aster_closed_qty, binance_qty, binance_closed_qty, residual_qty, opened_at, updated_at, net_pnl_usd)
        VALUES ('legacy-active','live','ALGOUSDT','long_aster','hedging','2','100','0','1','0','1',1,10,NULL),
               ('legacy-closed','live','ALGOUSDT','long_aster','closed','2','100','2','2','2','0',1,10,'5.0000');
      INSERT INTO wick_hedges (client_order_id,position_id,mode,role,attempt,symbol,side,order_type,qty,filled_qty,status,sent_at,fill_trigger_at)
        VALUES ('legacy-unknown','legacy-active','live','hedge',1,'ALGOUSDT','sell','IOC','2','0','unknown',1,1),
               ('legacy-terminal','legacy-closed','live','hedge',1,'ALGOUSDT','sell','IOC','2','2','filled',1,1);
      PRAGMA user_version = 1;
    `);
    legacyDb.exec(`INSERT INTO wick_orders(client_order_id,mode,symbol,role,tier,side,price,qty,filled_qty,accounted_qty,anchor_price,target_bps,status,created_at,updated_at,closed_at)
      VALUES ('legacy-catch','live','ALGOUSDT','catch',1,'buy','0.19','5','4.00000000000000001','4','0.2',50,'canceled',1,10,10)`);
    legacyDb.close();
    assert.match(inspectUnsettledWickDb(emptyDir).reasons.join(' '), /1 笔已终态但成交待记账/);

    // 3. Upgrade opens cleanly, keeps PRAGMA user_version = 1 for seamless rollback to v0.186.3
    const store = openWickStore(emptyDir);
    const uv = (store.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
    assert.equal(uv, 1, 'PRAGMA user_version 必须保持 1 以确保回滚至 v0.186.3 兼容');
    assert.equal(store.getRuntimeState(), null, '旧库首次升级时运行态为空');
    assert.equal(store.getPosition('legacy-active')?.status, 'attention');
    assert.equal(store.getHedge('legacy-unknown')?.accountedNotional, null);
    assert.equal(store.getPosition('legacy-closed')?.status, 'closed');
    assert.equal(store.getPosition('legacy-closed')?.netPnlUsd, '5.0000');

    store.saveRuntimeState({
      desiredStatus: 'shadow',
      desiredMode: 'shadow',
      asterAccountId: '0x111122223333444455556666777788889999ABCD',
      binanceSource: 'oil',
      binanceAccountId: '10008899',
      pauseReason: null,
      haltReason: null,
      lossCooldownUntil: null,
      updatedAt: 2000,
    });
    const read = store.getRuntimeState();
    assert.equal(read?.desiredStatus, 'shadow');
    assert.equal(read?.asterAccountId, '0x111122223333444455556666777788889999abcd');
    store.close();

    // 4. clearWickRuntimeState removes only wick_runtime_state without touching wick_config
    clearWickRuntimeState(emptyDir);
    const reopened = openWickStore(emptyDir);
    assert.equal(reopened.getRuntimeState(), null);
    assert.equal(reopened.getConfig().revision, 1);
    reopened.close();
  } finally {
    cleanDir(emptyDir);
  }
});

test('R3 重启自动恢复：shadow 与 live 正常重启恢复、生成新 sessionId、Aster 流冷启动预热不误报且超时触发保护', async () => {
  const dir = tempDir();
  try {
    let clock = Date.UTC(2026, 11, 6, 1, 0, 0);
    const alerts: { cat: string; text: string }[] = [];

    // 1. Start shadow -> seed active shadow order & shadow position -> drain() -> restart
    const e1 = makeStubEngine(dir, { now: () => clock });
    await e1.initialize(new AbortController().signal);
    const startedShadow = await e1.start({ requestId: '10000000-0000-4000-8000-000000000001', mode: 'shadow' }, 'sess-1');
    assert.equal(startedShadow.status, 'shadow');
    e1.store.upsertOrder({
      clientOrderId: 'wk-c-shadow-old', exchangeOrderId: null, mode: 'shadow', symbol: 'ALGOUSDT', role: 'catch',
      tier: 1, side: 'buy', price: '0.19', qty: '100', filledQty: '0', accountedQty: '0', avgPrice: null,
      anchorPrice: '0.20', targetBps: 80, status: 'new', positionId: null, createdAt: clock, updatedAt: clock, closedAt: null,
    });
    e1.store.upsertPosition({
      id: '33333333-3333-4333-8333-333333333301', mode: 'shadow', symbol: 'ALGOUSDT', direction: 'long_aster', status: 'hedged',
      asterQty: '100', asterAvgPrice: '0.19', asterClosedQty: '0', asterCloseAvgPrice: null,
      binanceQty: '100', binanceAvgPrice: '0.20', binanceClosedQty: '0', binanceCloseAvgPrice: null,
      residualQty: '0', entrySpreadBps: 500, exitSpreadBps: null, realizedPnlUsd: null, feesUsd: null, netPnlUsd: null,
      openedAt: clock, hedgedAt: clock, unwindingAt: null, closedAt: null, attentionReason: null, updatedAt: clock,
    });
    await e1.drain();
    // drain() must preserve desiredStatus='shadow'
    const sCheck = openWickStore(dir);
    assert.equal(sCheck.getRuntimeState()?.desiredStatus, 'shadow', 'drain() 不得覆写持久化运行意图');
    sCheck.close();

    clock += 5_000;
    const e2 = makeStubEngine(dir, { now: () => clock, onAlert: (cat, text) => alerts.push({ cat, text }) });
    await e2.initialize(new AbortController().signal);
    const v2 = e2.stateView();
    assert.equal(v2.status, 'shadow', '影子观测重启后应自动恢复 shadow');
    assert.equal(v2.mode, 'shadow');
    assert.notEqual(v2.sessionId, 'wk-s-0', '自动恢复须生成新 sessionId 防止 L202 冲突');
    assert.notEqual(v2.sessionId, startedShadow.sessionId);
    assert.equal(v2.recoveryNotice?.kind, 'resumed');
    assert.equal(v2.feedHealth.startedAt !== null, true, '恢复后应立即启动 Binance 行情流');
    assert.equal(e2.store.getOrder('wk-c-shadow-old')?.status, 'canceled', '冷启动须清理遗留影子挂单');
    assert.ok(alerts.some(a => a.cat === 'aster-wick-progress' && a.text.includes('影子观测')));

    // Manual stop clears recoveryNotice and persists stopped
    await e2.stop({ requestId: '10000000-0000-4000-8000-000000000002', expectedSessionId: v2.sessionId }, 'sess-2');
    assert.equal(e2.stateView().recoveryNotice, null);
    assert.equal(e2.store.getRuntimeState()?.desiredStatus, 'stopped');

    // 2. Start live -> drain() -> restart with Aster stream still connecting (warmup check)
    const startedLive = await e2.start({ requestId: '10000000-0000-4000-8000-000000000003', mode: 'live', confirmLive: true }, 'sess-2');
    assert.equal(startedLive.status, 'running');
    await e2.drain();

    clock += 5_000;
    alerts.length = 0;
    let astHealthy = false;
    const e3 = makeStubEngine(dir, {
      now: () => clock,
      isAsterStreamHealthy: () => astHealthy,
      asterStreamWarmupMs: 15_000,
      onAlert: (cat, text) => alerts.push({ cat, text }),
    });
    await e3.initialize(new AbortController().signal);
    const v3 = e3.stateView();
    assert.equal(v3.status, 'running', '实盘核验干净重启后应自动恢复 running');
    assert.equal(v3.mode, 'live');
    assert.equal(v3.balances.asterAvailableUsd, '20000', '恢复实盘后应同步应用预检余额');
    assert.equal(v3.recoveryNotice?.kind, 'resumed');
    assert.ok(alerts.some(a => a.cat === 'aster-wick-progress' && a.text.includes('实盘运行')));

    // Within 15s Aster user-stream warmup window, stepOnce must NOT trigger spurious outage fault alert
    alerts.length = 0;
    // Simulate Binance feed tick so only Aster stream is still warming up
    e3.feed.ingestPayload({ s: 'BTCUSDT', b: '95000', B: '10', a: '95001', A: '10', T: clock });
    await (e3 as unknown as { stepOnce(s: AbortSignal): Promise<void> }).stepOnce(new AbortController().signal);
    assert.equal(e3.stateView().wsOutageGuarded, false, 'Aster 用户流预热窗口内不得误报断流保护');
    assert.equal(alerts.some(a => a.cat === 'aster-wick-fault'), false);

    // Past 15s warmup window while Aster stream STILL disconnected -> MUST trigger outage guard + alert
    clock += 16_000;
    e3.feed.ingestPayload({ s: 'BTCUSDT', b: '95000', B: '10', a: '95001', A: '10', T: clock });
    await (e3 as unknown as { stepOnce(s: AbortSignal): Promise<void> }).stepOnce(new AbortController().signal);
    assert.equal(e3.stateView().wsOutageGuarded, true, '预热超时后 Aster 用户流仍未连接必须触发断流保护');
    assert.ok(alerts.some(a => a.cat === 'aster-wick-fault' && a.text.includes('Aster 用户流断开')));

    // Once Aster stream connects and stabilizes for 10s, guard clears
    astHealthy = true;
    await (e3 as unknown as { stepOnce(s: AbortSignal): Promise<void> }).stepOnce(new AbortController().signal);
    clock += 11_000;
    e3.feed.ingestPayload({ s: 'BTCUSDT', b: '95000', B: '10', a: '95001', A: '10', T: clock });
    await (e3 as unknown as { stepOnce(s: AbortSignal): Promise<void> }).stepOnce(new AbortController().signal);
    assert.equal(e3.stateView().wsOutageGuarded, false);
    await e3.drain();
  } finally {
    cleanDir(dir);
  }
});

test('R3 重启状态保真：人工 pause、stop 因在途仓滞留 paused、emergencyCancel 与空仓 halted 均不误恢复 running', async () => {
  const dir = tempDir();
  try {
    let clock = Date.UTC(2026, 11, 6, 2, 0, 0);

    // 1. Manual pause -> restart stays paused
    const e1 = makeStubEngine(dir, { now: () => clock });
    await e1.initialize(new AbortController().signal);
    const s1 = await e1.start({ requestId: '20000000-0000-4000-8000-000000000001', mode: 'live', confirmLive: true }, 'sess');
    await e1.pause({ requestId: '20000000-0000-4000-8000-000000000002', expectedSessionId: s1.sessionId }, 'sess');
    await e1.drain();

    const e2 = makeStubEngine(dir, { now: () => clock + 1000 });
    await e2.initialize(new AbortController().signal);
    assert.equal(e2.stateView().status, 'paused', '人工暂停重启后应保持 paused');
    assert.equal(e2.stateView().mode, 'live');
    assert.equal(e2.stateView().lossCooldownUntil, null);

    // 2. stop() held in paused due to open live position -> restart MUST stay paused (never resume running!)
    const s2 = await e2.start({ requestId: '20000000-0000-4000-8000-000000000003', mode: 'live', confirmLive: true }, 'sess');
    e2.store.upsertPosition({
      id: '33333333-3333-4333-8333-333333333302', mode: 'live', symbol: 'ALGOUSDT', direction: 'long_aster', status: 'hedged',
      asterQty: '100', asterAvgPrice: '0.20', asterClosedQty: '0', asterCloseAvgPrice: null,
      binanceQty: '100', binanceAvgPrice: '0.20', binanceClosedQty: '0', binanceCloseAvgPrice: null,
      residualQty: '0', entrySpreadBps: 100, exitSpreadBps: null, realizedPnlUsd: null, feesUsd: null, netPnlUsd: null,
      openedAt: clock, hedgedAt: clock, unwindingAt: null, closedAt: null, attentionReason: null, updatedAt: clock,
    });
    const stoppedHeld = await e2.stop({ requestId: '20000000-0000-4000-8000-000000000004', expectedSessionId: s2.sessionId }, 'sess');
    assert.equal(stoppedHeld.status, 'paused');
    await e2.drain();

    const e3 = makeStubEngine(dir, { now: () => clock + 2000 });
    await e3.initialize(new AbortController().signal);
    assert.equal(e3.stateView().status, 'paused', 'stop 因实盘活仓滞留 paused 后重启绝不能恢复 running');
    assert.equal(e3.stateView().feedHealth.startedAt !== null, true, '带活仓暂停恢复后应启动行情流监控平仓');

    // Close position, trigger emergencyCancel (empty-position halted) -> restart MUST remain halted
    e3.store.upsertPosition({
      ...e3.store.getPosition('33333333-3333-4333-8333-333333333302')!,
      status: 'closed', asterClosedQty: '100', binanceClosedQty: '100', closedAt: clock + 2500, updatedAt: clock + 2500,
    });
    await e3.emergencyCancel({ requestId: '20000000-0000-4000-8000-000000000005', expectedSessionId: e3.stateView().sessionId, reason: '风控演练急停' }, 'sess');
    await e3.drain();

    const e4 = makeStubEngine(dir, { now: () => clock + 3000 });
    await e4.initialize(new AbortController().signal);
    assert.equal(e4.stateView().status, 'halted', '急停后空仓重启仍必须保持 halted');
    assert.match(e4.stateView().haltReason ?? '', /风控演练急停/);
    await e4.drain();
  } finally {
    cleanDir(dir);
  }
});

test('R3 连亏冷却重启矩阵：未到期保持冷却到期自动恢复、人工 pause 取消冷却、预检失败清冷却拦截、已到期直接走实盘预检', async () => {
  const dir = tempDir();
  try {
    let clock = Date.UTC(2026, 11, 6, 3, 0, 0);
    const cooldownUntil = clock + 15 * 60_000;

    // Seed active cooldown pause
    const s = openWickStore(dir, () => clock);
    s.saveRuntimeState({
      desiredStatus: 'paused',
      desiredMode: 'live',
      asterAccountId: '0x111122223333444455556666777788889999abcd',
      binanceSource: 'oil',
      binanceAccountId: BINDING.accountId,
      pauseReason: '连续 3 笔净亏，自动暂停 15 分钟',
      haltReason: null,
      lossCooldownUntil: cooldownUntil,
      updatedAt: clock,
    });
    s.close();

    // 1. Restart BEFORE cooldown expiry with healthy preflight -> stays paused with original lossCooldownUntil, resumes when clock passes it
    clock += 60_000;
    const e1 = makeStubEngine(dir, { now: () => clock });
    await e1.initialize(new AbortController().signal);
    assert.equal(e1.stateView().status, 'paused');
    assert.equal(e1.stateView().lossCooldownUntil, cooldownUntil);

    // Advance past cooldown -> stepOnce transitions to running and persists running
    clock = cooldownUntil + 1_000;
    e1.feed.ingestPayload({ s: 'BTCUSDT', b: '95000', B: '10', a: '95001', A: '10', T: clock });
    await (e1 as unknown as { stepOnce(sig: AbortSignal): Promise<void> }).stepOnce(new AbortController().signal);
    assert.equal(e1.stateView().status, 'running');
    assert.equal(e1.store.getRuntimeState()?.desiredStatus, 'running');
    assert.equal(e1.store.getRuntimeState()?.lossCooldownUntil, null);
    await e1.drain();

    // 2. Restart BEFORE cooldown expiry with manual pause override -> cancels cooldown in DB
    const nextCooldown = clock + 15 * 60_000;
    const s2 = openWickStore(dir, () => clock);
    s2.saveRuntimeState({
      desiredStatus: 'paused', desiredMode: 'live',
      asterAccountId: '0x111122223333444455556666777788889999abcd', binanceSource: 'oil', binanceAccountId: BINDING.accountId,
      pauseReason: '连亏冷却中', haltReason: null, lossCooldownUntil: nextCooldown, updatedAt: clock,
    });
    s2.close();

    const e2 = makeStubEngine(dir, { now: () => clock });
    await e2.initialize(new AbortController().signal);
    await e2.pause({ requestId: '30000000-0000-4000-8000-000000000001', expectedSessionId: e2.stateView().sessionId }, 'sess');
    assert.equal(e2.store.getRuntimeState()?.lossCooldownUntil, null, '人工点 pause 应取消连亏冷却计时并持久化');
    await e2.drain();

    // 3. Restart BEFORE cooldown expiry with HARD preflight failure (hedge mode) -> clears cooldown & blocks even after clock passes
    const thirdCooldown = clock + 15 * 60_000;
    const s3 = openWickStore(dir, () => clock);
    s3.saveRuntimeState({
      desiredStatus: 'paused', desiredMode: 'live',
      asterAccountId: '0x111122223333444455556666777788889999abcd', binanceSource: 'oil', binanceAccountId: BINDING.accountId,
      pauseReason: '连亏冷却中', haltReason: null, lossCooldownUntil: thirdCooldown, updatedAt: clock,
    });
    s3.close();

    let posModeCalls = 0;
    const e3 = makeStubEngine(dir, {
      now: () => clock,
      aster: makeFakeAsterApi({ getPositionMode: async () => { posModeCalls++; return 'hedge'; } }),
    });
    await e3.initialize(new AbortController().signal);
    assert.equal(posModeCalls, 1, '双向持仓硬拒绝不得重试');
    assert.equal(e3.stateView().status, 'stopped');
    assert.equal(e3.stateView().lossCooldownUntil, null);
    assert.equal(e3.store.getRuntimeState()?.desiredStatus, 'stopped');
    clock = thirdCooldown + 1_000;
    await (e3 as unknown as { stepOnce(sig: AbortSignal): Promise<void> }).stepOnce(new AbortController().signal);
    assert.equal(e3.stateView().status, 'stopped', '被拦截清冷却后时钟到期绝不复活');
    await e3.drain();

    // 4. Restart AFTER cooldown already expired -> runs full preflight and resumes running immediately
    const expiredCooldown = clock - 60_000;
    const s4 = openWickStore(dir, () => clock);
    s4.saveRuntimeState({
      desiredStatus: 'paused', desiredMode: 'live',
      asterAccountId: '0x111122223333444455556666777788889999abcd', binanceSource: 'oil', binanceAccountId: BINDING.accountId,
      pauseReason: '连亏冷却中', haltReason: null, lossCooldownUntil: expiredCooldown, updatedAt: clock - 120_000,
    });
    s4.close();

    const e4 = makeStubEngine(dir, { now: () => clock });
    await e4.initialize(new AbortController().signal);
    assert.equal(e4.stateView().status, 'running', '停机期间冷却已到期且预检通过时应直接恢复 running');
    assert.equal(e4.store.getRuntimeState()?.desiredStatus, 'running');
    assert.equal(e4.store.getRuntimeState()?.lossCooldownUntil, null);
    await e4.drain();
  } finally {
    cleanDir(dir);
  }
});

test('R3 冷启动拦截全矩阵：瞬时重试/硬拒绝不重试/挂单读取补查/日亏上限/孤儿成交/abort 保留意图/实盘仓禁切影子/跨账户三元组隔离', async () => {
  const seedRunning = (dir: string, clock: number, mode: 'live' | 'shadow' = 'live') => {
    const st = openWickStore(dir, () => clock);
    st.saveRuntimeState({
      desiredStatus: mode === 'live' ? 'running' : 'shadow',
      desiredMode: mode,
      asterAccountId: '0x111122223333444455556666777788889999abcd',
      binanceSource: 'oil',
      binanceAccountId: BINDING.accountId,
      pauseReason: null,
      haltReason: null,
      lossCooldownUntil: null,
      updatedAt: clock - 1_000,
    });
    st.close();
  };

  // A. Transient preflight failure (2 fails then success) -> retries & recovers running
  {
    const dir = tempDir();
    try {
      const clock = Date.UTC(2026, 11, 6, 4, 0, 0);
      seedRunning(dir, clock);
      let calls = 0;
      const eng = makeStubEngine(dir, {
        now: () => clock,
        aster: makeFakeAsterApi({
          getPositionMode: async () => {
            calls++;
            if (calls <= 2) throw new VenueError('read-failed', 'temporary 502');
            return 'one-way';
          },
        }),
      });
      await eng.initialize(new AbortController().signal);
      assert.equal(calls, 3, '瞬时网络故障应按有界退避重试至第 3 次成功');
      assert.equal(eng.stateView().status, 'running');
      await eng.drain();
    } finally { cleanDir(dir); }
  }

  // B. Transient preflight exhausts all 3 retries -> blocked, persists stopped so subsequent restart doesn't ghost-start
  {
    const dir = tempDir();
    try {
      const clock = Date.UTC(2026, 11, 6, 4, 5, 0);
      seedRunning(dir, clock);
      let calls = 0;
      const eng = makeStubEngine(dir, {
        now: () => clock,
        aster: makeFakeAsterApi({
          getPositionMode: async () => { calls++; throw new VenueError('read-failed', 'upstream timeout'); },
        }),
      });
      await eng.initialize(new AbortController().signal);
      assert.equal(calls, 3);
      assert.equal(eng.stateView().status, 'stopped');
      assert.equal(eng.stateView().recoveryNotice?.kind, 'blocked');
      assert.equal(eng.store.getRuntimeState()?.desiredStatus, 'stopped', '拦截后必须覆写持久化防幽灵自启');
      await eng.drain();
    } finally { cleanDir(dir); }
  }

  // C. Hard rejection (PreflightError on dedicated Binance) -> NEVER retries (1 call only)
  {
    const dir = tempDir();
    try {
      const clock = Date.UTC(2026, 11, 6, 4, 10, 0);
      const st = openWickStore(dir, () => clock);
      st.saveRuntimeState({
        desiredStatus: 'running', desiredMode: 'live',
        asterAccountId: '0x111122223333444455556666777788889999abcd',
        binanceSource: 'dedicated', binanceAccountId: '99990001',
        pauseReason: null, haltReason: null, lossCooldownUntil: null, updatedAt: clock - 1_000,
      });
      st.close();
      let preflightCalls = 0;
      const eng = makeStubEngine(dir, {
        now: () => clock,
        binanceSource: 'dedicated',
        binanceBinding: { ...BINDING, accountId: '99990001' },
        binance: makeFakeBinanceConnector({
          preflight: async () => { preflightCalls++; throw new PreflightError('API Key 未勾选合约交易权限'); },
        }),
      });
      await eng.initialize(new AbortController().signal);
      assert.equal(preflightCalls, 1, 'PreflightError 属于硬拒绝，不得重试');
      assert.equal(eng.stateView().status, 'stopped');
      assert.equal(eng.stateView().recoveryNotice?.kind, 'blocked');
      await eng.drain();
    } finally { cleanDir(dir); }
  }

  // D. allOpenOrdersDetailed fails once then succeeds on bounded retry -> recovers; fails twice -> blocks live resume
  {
    const dir = tempDir();
    try {
      const clock = Date.UTC(2026, 11, 6, 4, 15, 0);
      seedRunning(dir, clock);
      let openCalls = 0;
      const engOk = makeStubEngine(dir, {
        now: () => clock,
        aster: makeFakeAsterApi({
          allOpenOrdersDetailed: async () => {
            openCalls++;
            if (openCalls === 1) throw new VenueError('read-failed', 'blip');
            return [];
          },
        }),
      });
      await engOk.initialize(new AbortController().signal);
      assert.equal(openCalls, 2);
      assert.equal(engOk.stateView().status, 'running');
      await engOk.drain();

      seedRunning(dir, clock + 10_000);
      let failCalls = 0;
      const engFail = makeStubEngine(dir, {
        now: () => clock + 10_000,
        aster: makeFakeAsterApi({
          allOpenOrdersDetailed: async () => { failCalls++; throw new VenueError('read-failed', 'down'); },
        }),
      });
      await engFail.initialize(new AbortController().signal);
      assert.equal(failCalls, 2);
      assert.equal(engFail.stateView().status, 'stopped', '活动挂单持续读不到时拒绝自动恢复实盘');
      assert.equal(engFail.stateView().recoveryNotice?.kind, 'blocked');
      await engFail.drain();
    } finally { cleanDir(dir); }
  }

  // E. Abort mid-preflight retry (second restart / SIGTERM) -> exits cleanly AND preserves desiredStatus='running'
  {
    const dir = tempDir();
    try {
      const clock = Date.UTC(2026, 11, 6, 4, 20, 0);
      seedRunning(dir, clock);
      const ac = new AbortController();
      const eng = makeStubEngine(dir, {
        now: () => clock,
        preflightRetryDelaysMs: [5_000, 5_000],
        aster: makeFakeAsterApi({
          getPositionMode: async () => {
            setTimeout(() => ac.abort(), 15);
            throw new VenueError('read-failed', 'network flap');
          },
        }),
      });
      await eng.initialize(ac.signal);
      assert.equal(eng.store.getRuntimeState()?.desiredStatus, 'running', '预检途中收到中止信号不得覆写原 running 意图');
      await eng.drain();
    } finally { cleanDir(dir); }
  }

  // F. Daily loss limit reached before restart -> blocks running (stopped if flat, paused if open live position)
  {
    const dir = tempDir();
    try {
      const clock = Date.UTC(2026, 11, 6, 4, 25, 0);
      seedRunning(dir, clock);
      const st = openWickStore(dir, () => clock);
      st.upsertPosition({
        id: '33333333-3333-4333-8333-333333333309', mode: 'live', symbol: 'ALGOUSDT', direction: 'long_aster', status: 'closed',
        asterQty: '1000', asterAvgPrice: '1', asterClosedQty: '1000', asterCloseAvgPrice: '0.6',
        binanceQty: '1000', binanceAvgPrice: '1', binanceClosedQty: '1000', binanceCloseAvgPrice: '1',
        residualQty: '0', entrySpreadBps: 50, exitSpreadBps: 5, realizedPnlUsd: '-400', feesUsd: '0', netPnlUsd: '-400',
        openedAt: clock - 10_000, hedgedAt: clock - 9_000, unwindingAt: clock - 2_000, closedAt: clock - 1_000,
        attentionReason: null, updatedAt: clock - 1_000,
      });
      st.close();
      const eng = makeStubEngine(dir, { now: () => clock });
      await eng.initialize(new AbortController().signal);
      assert.equal(eng.stateView().status, 'stopped');
      assert.equal(eng.stateView().recoveryNotice?.kind, 'blocked');
      assert.match(eng.stateView().recoveryNotice?.message ?? '', /上限/);
      await eng.drain();
    } finally { cleanDir(dir); }
  }

  // G. Downtime orphan fill detected -> downgrades running to paused(live) & persists paused
  {
    const dir = tempDir();
    try {
      const clock = Date.UTC(2026, 11, 6, 4, 30, 0);
      seedRunning(dir, clock);
      const eng = makeStubEngine(dir, {
        now: () => clock,
        aster: makeFakeAsterApi({
          allOpenOrdersDetailed: async () => [{
            clientOrderId: 'wk-c-orphan-1', orderId: '991', symbol: 'ALGOUSDT', side: 'buy', positionSide: 'BOTH',
            price: '0.19', quantity: '100', filledQuantity: '50', status: 'partially-filled', updateTime: clock - 500,
          }],
          cancelOrder: async () => ({
            clientOrderId: 'wk-c-orphan-1', orderId: '991', symbol: 'ALGOUSDT', side: 'buy', positionSide: 'BOTH',
            price: '0.19', quantity: '100', filledQuantity: '50', averagePrice: '0.19', status: 'canceled', updateTime: clock,
          }),
        }),
      });
      await eng.initialize(new AbortController().signal);
      assert.equal(eng.stateView().status, 'paused', '停机窗口成交须拦截自动恢复并降级 paused');
      assert.equal(eng.stateView().mode, 'live');
      assert.equal(eng.stateView().recoveryNotice?.kind, 'blocked');
      assert.equal(eng.store.getRuntimeState()?.desiredStatus, 'paused');
      await eng.drain();
    } finally { cleanDir(dir); }
  }

  // H. Shadow intent while DB has open live position -> refuses shadow, downgrades paused(live)
  {
    const dir = tempDir();
    try {
      const clock = Date.UTC(2026, 11, 6, 4, 35, 0);
      seedRunning(dir, clock, 'shadow');
      const st = openWickStore(dir, () => clock);
      st.upsertPosition({
        id: '33333333-3333-4333-8333-333333333310', mode: 'live', symbol: 'ALGOUSDT', direction: 'long_aster', status: 'hedged',
        asterQty: '100', asterAvgPrice: '0.20', asterClosedQty: '0', asterCloseAvgPrice: null,
        binanceQty: '100', binanceAvgPrice: '0.20', binanceClosedQty: '0', binanceCloseAvgPrice: null,
        residualQty: '0', entrySpreadBps: 90, exitSpreadBps: null, realizedPnlUsd: null, feesUsd: null, netPnlUsd: null,
        openedAt: clock - 5_000, hedgedAt: clock - 4_000, unwindingAt: null, closedAt: null, attentionReason: null, updatedAt: clock - 4_000,
      });
      st.close();
      const eng = makeStubEngine(dir, { now: () => clock });
      await eng.initialize(new AbortController().signal);
      assert.equal(eng.stateView().status, 'paused');
      assert.equal(eng.stateView().mode, 'live');
      assert.equal(eng.stateView().recoveryNotice?.kind, 'blocked');
      assert.equal(eng.store.getRuntimeState()?.desiredStatus, 'paused');
      assert.equal(eng.store.getRuntimeState()?.desiredMode, 'live');
      await eng.drain();
    } finally { cleanDir(dir); }
  }

  // I. Cross-account tuple mismatch (different Aster address or Binance source/accountId) -> ignores old running intent
  {
    const dir = tempDir();
    try {
      const clock = Date.UTC(2026, 11, 6, 4, 40, 0);
      seedRunning(dir, clock, 'live');
      const engDifferentAster = makeStubEngine(dir, {
        now: () => clock,
        asterAccountId: '0x222233334444555566667777888899990000eeee',
      });
      await engDifferentAster.initialize(new AbortController().signal);
      assert.equal(engDifferentAster.stateView().status, 'stopped', '切换账户后绝不能用旧账户意图自动启动实盘');
      assert.equal(engDifferentAster.stateView().recoveryNotice?.kind, 'blocked');
      assert.equal(engDifferentAster.store.getRuntimeState()?.desiredStatus, 'stopped');
      assert.equal(engDifferentAster.store.getRuntimeState()?.asterAccountId, '0x222233334444555566667777888899990000eeee');
      await engDifferentAster.drain();

      // Also verify binanceSource and binanceAccountId mismatches individually
      seedRunning(dir, clock + 1_000, 'live');
      const engDiffSource = makeStubEngine(dir, { now: () => clock + 1_000, binanceSource: 'dedicated' });
      await engDiffSource.initialize(new AbortController().signal);
      assert.equal(engDiffSource.stateView().status, 'stopped', 'binanceSource 变更后不得沿用旧运行意图');
      await engDiffSource.drain();

      seedRunning(dir, clock + 2_000, 'live');
      const engDiffBnId = makeStubEngine(dir, {
        now: () => clock + 2_000,
        binanceBinding: { ...BINDING, accountId: '99998888' },
      });
      await engDiffBnId.initialize(new AbortController().signal);
      assert.equal(engDiffBnId.stateView().status, 'stopped', 'binanceAccountId 变更后不得沿用旧运行意图');
      await engDiffBnId.drain();
    } finally { cleanDir(dir); }
  }
});

test('R3 复审回归：冷启动未撤清实盘单阻断、stop/pause 撤单中 SIGTERM 防复活、冷启动日亏熔断不降级、冷却恢复补订选币池、并发切影子防竞态与 L207 窗口零发单', async () => {
  const seedRunning = (dir: string, clock: number) => {
    const st = openWickStore(dir, () => clock);
    st.saveRuntimeState({
      desiredStatus: 'running', desiredMode: 'live',
      asterAccountId: '0x111122223333444455556666777788889999abcd',
      binanceSource: 'oil', binanceAccountId: BINDING.accountId,
      pauseReason: null, haltReason: null, lossCooldownUntil: null, updatedAt: clock - 1_000,
    });
    st.close();
  };

  // 1. P0-1a/b/c: cancelOrder throws, -2011 followed by queryOrder error, and Step 3 non-terminal order -> MUST halt, NEVER auto-resume running
  for (const variant of ['cancel_throw', 'missing_query_throw', 'step3_non_terminal'] as const) {
    const dir = tempDir();
    try {
      const clock = Date.UTC(2026, 11, 6, 5, 0, 0);
      seedRunning(dir, clock);
      if (variant === 'step3_non_terminal') {
        const st = openWickStore(dir, () => clock);
        st.upsertOrder({
          clientOrderId: 'wk-c-stuck-live', exchangeOrderId: '777', mode: 'live', symbol: 'ALGOUSDT', role: 'catch',
          tier: 1, side: 'buy', price: '0.19', qty: '100', filledQty: '0', accountedQty: '0', avgPrice: null,
          anchorPrice: '0.20', targetBps: 80, status: 'new', positionId: null, createdAt: clock - 5_000, updatedAt: clock - 5_000, closedAt: null,
        });
        st.close();
      }
      const eng = makeStubEngine(dir, {
        now: () => clock,
        aster: makeFakeAsterApi({
          allOpenOrdersDetailed: async () => variant === 'step3_non_terminal' ? [] : [{
            clientOrderId: 'wk-c-orphan-unres', orderId: '888', symbol: 'ALGOUSDT', side: 'buy', positionSide: 'BOTH',
            price: '0.19', quantity: '100', filledQuantity: '0', status: 'new', updateTime: clock - 2_000,
          }],
          cancelOrder: async () => {
            if (variant === 'cancel_throw') throw new VenueError('uncertain', 'cancel timeout');
            if (variant === 'missing_query_throw') return { missing: true as const };
            return {
              clientOrderId: 'wk-c-stuck-live', orderId: '777', symbol: 'ALGOUSDT', side: 'buy', positionSide: 'BOTH',
              price: '0.19', quantity: '100', filledQuantity: '0', averagePrice: null, status: 'new', updateTime: clock,
            };
          },
          queryOrder: async () => {
            if (variant === 'missing_query_throw') throw new VenueError('read-failed', 'query blip');
            return {
              clientOrderId: 'wk-c-stuck-live', orderId: '777', symbol: 'ALGOUSDT', side: 'buy', positionSide: 'BOTH',
              price: '0.19', quantity: '100', filledQuantity: '0', averagePrice: null, status: 'new', updateTime: clock,
            };
          },
        }),
      });
      await eng.initialize(new AbortController().signal);
      assert.equal(eng.stateView().status, 'halted', `${variant} 未确认终态实盘挂单必须强制 halted`);
      assert.equal(eng.store.getRuntimeState()?.desiredStatus, 'halted');
      assert.equal(eng.stateView().recoveryNotice?.kind, 'blocked');
      await eng.drain();
    } finally { cleanDir(dir); }
  }

  // 2. P0-2: stop() and pause() interrupted by SIGTERM (beginStop) mid-cancelAll NEVER resume running after restart
  for (const action of ['stop', 'pause'] as const) {
    const dir = tempDir();
    try {
      const clock = Date.UTC(2026, 11, 6, 5, 10, 0);
      let releaseCancel!: () => void;
      const cancelEntered = new Promise<void>(resolve => { releaseCancel = resolve; });
      let finishCancel!: () => void;
      const cancelBarrier = new Promise<void>(resolve => { finishCancel = resolve; });

      const eng1: WickEngine = makeStubEngine(dir, {
        now: () => clock,
        aster: makeFakeAsterApi({
          cancelOrder: async (_acc, symbol, clientOrderId, opts) => {
            opts.beforeSend();
            releaseCancel();
            await cancelBarrier;
            return originalReport(eng1.store.getOrder(clientOrderId)!, 'canceled', clock + 1);
          },
        }, () => clock),
      });
      await eng1.initialize(new AbortController().signal);
      const started = await eng1.start({ requestId: '40000000-0000-4000-8000-000000000001', mode: 'live', confirmLive: true }, 'sess');
      // Place one active live quote in quoter so cancelAll hits our barrier
      eng1.feed.ingestPayload({ s: 'ALGOUSDT', b: '0.2000', B: '1000', a: '0.2002', A: '1000', T: clock });
      await eng1.quoter.reconcileAll({
        universe: [SAMPLE_UNIVERSE_ENTRY], config: DEFAULT_WICK_CONFIG, mode: 'live', canOpenNew: true, blockedSymbols: new Set(), signal: new AbortController().signal,
      });
      assert.ok(eng1.quoter.activeOrderCount() > 0);

      const opPromise = action === 'stop'
        ? eng1.stop({ requestId: '40000000-0000-4000-8000-000000000002', expectedSessionId: started.sessionId }, 'sess')
        : eng1.pause({ requestId: '40000000-0000-4000-8000-000000000002', expectedSessionId: started.sessionId }, 'sess');
      await cancelEntered;
      eng1.beginStop();
      finishCancel();
      await opPromise;
      await eng1.drain();

      const eng2 = makeStubEngine(dir, { now: () => clock + 2_000 });
      await eng2.initialize(new AbortController().signal);
      assert.equal(eng2.stateView().status, action === 'stop' ? 'stopped' : 'paused', `${action} 撤单途中遇 SIGTERM 重启后绝不能复活 running`);
      await eng2.drain();
    } finally { cleanDir(dir); }
  }

  // 3. P1-1: Cold-start ingestColdStartOrderFill triggers daily loss halt -> MUST stay halted, NEVER downgraded to paused by Priority 4
  {
    const dir = tempDir();
    try {
      const clock = Date.UTC(2026, 11, 6, 5, 20, 0);
      seedRunning(dir, clock);
      const st = openWickStore(dir, () => clock);
      st.upsertPosition({
        id: '55555555-5555-4555-8555-555555555501', mode: 'live', symbol: 'ALGOUSDT', direction: 'long_aster', status: 'unwinding',
        asterQty: '1000', asterAvgPrice: '1.0000', asterClosedQty: '0', asterCloseAvgPrice: null,
        binanceQty: '1000', binanceAvgPrice: '1.0000', binanceClosedQty: '0', binanceCloseAvgPrice: null,
        residualQty: '0', entrySpreadBps: 50, exitSpreadBps: null, realizedPnlUsd: null, feesUsd: null, netPnlUsd: null,
        openedAt: clock - 30_000, hedgedAt: clock - 29_000, unwindingAt: clock - 5_000, closedAt: null, attentionReason: null, updatedAt: clock - 5_000,
      });
      st.upsertOrder({
        clientOrderId: 'wk-u-loss-close', exchangeOrderId: '555', mode: 'live', symbol: 'ALGOUSDT', role: 'unwind', orderType: 'GTX',
        tier: 0, side: 'sell', price: '0.5000', qty: '1000', filledQty: '0', accountedQty: '0', avgPrice: null,
        anchorPrice: '1.0000', targetBps: 0, status: 'new', positionId: '55555555-5555-4555-8555-555555555501',
        createdAt: clock - 5_000, updatedAt: clock - 5_000, closedAt: null,
      });
      st.close();

      const eng = makeStubEngine(dir, {
        now: () => clock,
        aster: makeFakeAsterApi({
          queryOrder: async (_acc, symbol, clientOrderId) => ({
            clientOrderId, orderId: '555', symbol, side: 'sell', positionSide: 'BOTH',
            price: '0.5000', quantity: '1000', filledQuantity: '1000', averagePrice: '0.5000', status: 'filled', updateTime: clock - 1_000,
          }),
        }),
        binance: makeFakeBinanceConnector({
          quote: async symbol => ({ venue: 'binance', symbol, bid: '1.0000', ask: '1.0000', receivedAt: clock, sourceTime: clock, connectionGeneration: 1, sequence: 1, complete: true }),
          place: async (_b, req, opts) => {
            opts.beforeSend();
            return {
              clientOrderId: req.clientOrderId, remoteId: 'bn-close-1', symbol: req.symbol, side: req.side,
              quantity: req.quantity, filledQuantity: req.quantity, averagePrice: '1.0000', status: 'filled', terminal: true, updatedAt: clock,
            };
          },
        }),
      });
      await eng.initialize(new AbortController().signal);
      assert.equal(eng.stateView().status, 'halted', '冷启动平仓触发日亏熔断必须保持 halted，绝不能被 Priority 4 降级成 paused');
      assert.match(eng.stateView().haltReason ?? '', /超过上限/);
      assert.equal(eng.store.getRuntimeState()?.desiredStatus, 'halted');
      await eng.drain();
    } finally { cleanDir(dir); }
  }

  // 4. P1-2 & P0-3: Cooldown resume syncs full universe to already-started feed; stepOnce cooldown never races concurrent start('shadow'); quoter cancels live orders via Aster even if mode='shadow'
  {
    const dir = tempDir();
    try {
      let clock = Date.UTC(2026, 11, 6, 5, 30, 0);
      const cooldownUntil = clock + 10_000;
      const st = openWickStore(dir, () => clock);
      st.saveRuntimeState({
        desiredStatus: 'paused', desiredMode: 'live',
        asterAccountId: '0x111122223333444455556666777788889999abcd',
        binanceSource: 'oil', binanceAccountId: BINDING.accountId,
        pauseReason: '连亏暂停', haltReason: null, lossCooldownUntil: cooldownUntil, updatedAt: clock - 1_000,
      });
      st.close();

      let cancelSentToAster = 0;
      const eng: WickEngine = makeStubEngine(dir, {
        now: () => clock,
        aster: makeFakeAsterApi({
          cancelOrder: async (_acc, symbol, clientOrderId, opts) => {
            opts.beforeSend();
            cancelSentToAster++;
            return originalReport(eng.store.getOrder(clientOrderId)!, 'canceled', clock);
          },
        }),
      });
      await eng.initialize(new AbortController().signal);
      assert.equal(eng.stateView().status, 'paused');
      assert.equal(eng.feed.health().subscribedCount, 1, '空仓冷却恢复初期仅订阅 BTCUSDT');

      // Populate universe during cooldown (simulating first-tick scan completing while paused)
      (eng as unknown as { universe: { scannedAt: number; active: UniverseSymbolEntry[]; excluded: []; l205BlockedSymbols: []; error: null } }).universe = {
        scannedAt: clock, active: [SAMPLE_UNIVERSE_ENTRY], excluded: [], l205BlockedSymbols: [], error: null,
      };
      (eng as unknown as { universeBySymbol: Map<string, UniverseSymbolEntry> }).universeBySymbol.set('ALGOUSDT', SAMPLE_UNIVERSE_ENTRY);
      (eng as unknown as { lastScanAt: number }).lastScanAt = clock;

      // Test P0-3: while start('shadow') is mid-await, advancing clock past cooldown + calling stepOnce MUST NOT flip to live running
      let releaseScan!: () => void;
      const scanBlocked = new Promise<void>(resolve => { releaseScan = resolve; });
      const origScan = eng.scanner.scan.bind(eng.scanner);
      eng.scanner.scan = async () => { await scanBlocked; return { scannedAt: clock, active: [SAMPLE_UNIVERSE_ENTRY], excluded: [], l205BlockedSymbols: [], error: null }; };
      const shadowStartP = eng.start({ requestId: '40000000-0000-4000-8000-000000000010', mode: 'shadow' }, 'sess');
      clock = cooldownUntil + 5_000;
      await (eng as unknown as { stepOnce(s: AbortSignal): Promise<void> }).stepOnce(new AbortController().signal);
      assert.notEqual(eng.stateView().status, 'running', '并发 start(shadow) 执行期间 stepOnce 不得拉起实盘');
      releaseScan();
      await shadowStartP;
      eng.scanner.scan = origScan;
      assert.equal(eng.stateView().status, 'shadow');

      // Now verify P1-2: cooldown expiry with no concurrent lifecycle command syncs full universe to feed
      (eng as unknown as { status: string; mode: string; lossCooldownUntil: number | null; lastScanAt: number }).status = 'paused';
      (eng as unknown as { mode: string }).mode = 'live';
      (eng as unknown as { lossCooldownUntil: number | null }).lossCooldownUntil = clock - 1;
      eng.feed.setSymbols([]);
      assert.equal(eng.feed.health().subscribedCount, 1);
      await (eng as unknown as { stepOnce(s: AbortSignal): Promise<void> }).stepOnce(new AbortController().signal);
      assert.equal(eng.stateView().status, 'running');
      assert.equal(eng.feed.health().subscribedCount, 2, '冷却到期切回 running 必须同步完整选币池到已启动的 WS');

      // Also verify quoter cancelSlotInner uses order.mode (live order ALWAYS sends real Aster DELETE even if caller passes 'shadow')
      eng.feed.ingestPayload({ s: 'ALGOUSDT', b: '0.2000', B: '1000', a: '0.2002', A: '1000', T: clock });
      await eng.quoter.reconcileAll({
        universe: [SAMPLE_UNIVERSE_ENTRY], config: DEFAULT_WICK_CONFIG, mode: 'live', canOpenNew: true, blockedSymbols: new Set(), signal: new AbortController().signal,
      });
      assert.ok(eng.quoter.activeOrderCount() > 0);
      await eng.quoter.cancelAll('shadow', new AbortController().signal);
      assert.ok(cancelSentToAster > 0, '实盘挂单即使传入 shadow 撤单也必须真正调用交易所 cancelOrder');
      await eng.drain();
    } finally { cleanDir(dir); }
  }

  // 5. P1-3 (L207) & Warmup zero-quote verification:
  // 5a: Credentials already revoked before initialize() -> ZERO signed external calls, halts immediately
  {
    const dir = tempDir();
    try {
      const clock = Date.UTC(2026, 11, 6, 5, 40, 0);
      seedRunning(dir, clock);
      let externalCalls = 0;
      const eng = makeStubEngine(dir, {
        now: () => clock,
        isCredentialsValid: () => false,
        aster: makeFakeAsterApi({
          allOpenOrdersDetailed: async () => { externalCalls++; return []; },
          getPositionMode: async () => { externalCalls++; return 'one-way'; },
          accountBalance: async (acc) => { externalCalls++; return { accountId: acc, canTrade: true, availableBalance: '10000', totalWalletBalance: '10000', totalMarginBalance: '10000', receivedAt: clock }; },
        }),
      });
      await eng.initialize(new AbortController().signal);
      assert.equal(externalCalls, 0, 'L207 凭据启动前已吊销时不得发出任何签名外部请求');
      assert.equal(eng.stateView().status, 'halted');
      await eng.drain();
    } finally { cleanDir(dir); }
  }

  // 5b: Credentials revoked DURING preflight backoff retry -> stops after 1st attempt with exact credential haltReason
  {
    const dir = tempDir();
    try {
      const clock = Date.UTC(2026, 11, 6, 5, 45, 0);
      seedRunning(dir, clock);
      let credsValid = true;
      let modeCalls = 0;
      const eng = makeStubEngine(dir, {
        now: () => clock,
        isCredentialsValid: () => credsValid,
        aster: makeFakeAsterApi({
          getPositionMode: async () => {
            modeCalls++;
            credsValid = false; // revoked during transient failure
            throw new VenueError('read-failed', 'transient 502');
          },
        }),
      });
      await eng.initialize(new AbortController().signal);
      assert.equal(modeCalls, 1, 'L207 退避窗内凭据吊销后绝不得继续第 2 次签名预检');
      assert.equal(eng.stateView().status, 'halted');
      assert.match(eng.stateView().haltReason ?? '', /凭据文件/);
      await eng.drain();
    } finally { cleanDir(dir); }
  }

  // 5c: Aster user-stream 15s warmup window -> ZERO live placeLimit orders while universe & Binance feed are ready
  {
    const dir = tempDir();
    try {
      const clock = Date.UTC(2026, 11, 6, 5, 50, 0);
      seedRunning(dir, clock);
      let placedLive = 0;
      const eng = makeStubEngine(dir, {
        now: () => clock,
        isAsterStreamHealthy: () => false,
        asterStreamWarmupMs: 15_000,
        aster: makeFakeAsterApi({
          placeLimit: async (_acc, req, opts) => {
            opts.beforeSend();
            placedLive++;
            return {
              clientOrderId: req.clientOrderId, orderId: 'p1', symbol: req.symbol, side: req.side, positionSide: req.positionSide,
              price: req.price, quantity: req.quantity, filledQuantity: '0', averagePrice: null, status: 'new', updateTime: clock,
            };
          },
        }),
      });
      await eng.initialize(new AbortController().signal);
      assert.equal(eng.stateView().status, 'running');
      (eng as unknown as { universe: { scannedAt: number; active: UniverseSymbolEntry[]; excluded: []; l205BlockedSymbols: []; error: null } }).universe = {
        scannedAt: clock, active: [SAMPLE_UNIVERSE_ENTRY], excluded: [], l205BlockedSymbols: [], error: null,
      };
      (eng as unknown as { universeBySymbol: Map<string, UniverseSymbolEntry> }).universeBySymbol.set('ALGOUSDT', SAMPLE_UNIVERSE_ENTRY);
      (eng as unknown as { lastScanAt: number }).lastScanAt = clock;
      (eng as unknown as {
        effectiveLeverageBySymbol: Map<string, { targetLeverage: number; effectiveLeverage: number; degraded: boolean; confirmedAt: number }>;
      }).effectiveLeverageBySymbol.set('ALGOUSDT', {
        targetLeverage: DEFAULT_WICK_CONFIG.leverage,
        effectiveLeverage: DEFAULT_WICK_CONFIG.leverage,
        degraded: false,
        confirmedAt: clock,
      });
      eng.feed.ingestPayload({ s: 'BTCUSDT', b: '95000', B: '10', a: '95001', A: '10', T: clock });
      eng.feed.ingestPayload({ s: 'ALGOUSDT', b: '0.2000', B: '1000', a: '0.2002', A: '1000', T: clock });

      await (eng as unknown as { stepOnce(s: AbortSignal): Promise<void> }).stepOnce(new AbortController().signal);
      assert.equal(placedLive, 0, 'Aster 用户流预热窗口未连上前严禁挂出任何实盘新单');
      assert.equal(eng.stateView().wsOutageGuarded, false);
      await eng.drain();
    } finally { cleanDir(dir); }
  }

  // 6. Round-2 P1 / P2 regression:
  // 6a: Pre-flight window same-position qty increase (row count unchanged!) -> intercepted by fingerprint into paused(live)
  {
    const dir = tempDir();
    try {
      const clock = Date.UTC(2026, 11, 6, 6, 0, 0);
      seedRunning(dir, clock);
      const st = openWickStore(dir, () => clock);
      st.upsertPosition({
        id: '66666666-6666-4666-8666-666666666601', mode: 'live', symbol: 'ALGOUSDT', direction: 'long_aster', status: 'hedged',
        asterQty: '100', asterAvgPrice: '0.20', asterClosedQty: '0', asterCloseAvgPrice: null,
        binanceQty: '100', binanceAvgPrice: '0.20', binanceClosedQty: '0', binanceCloseAvgPrice: null,
        residualQty: '0', entrySpreadBps: 80, exitSpreadBps: null, realizedPnlUsd: null, feesUsd: null, netPnlUsd: null,
        openedAt: clock - 10_000, hedgedAt: clock - 9_000, unwindingAt: null, closedAt: null, attentionReason: null, updatedAt: clock - 9_000,
      });
      st.close();
      let engRef: WickEngine | null = null;
      const eng = makeStubEngine(dir, {
        now: () => clock,
        aster: makeFakeAsterApi({
          getPositionMode: async () => {
            // Simulate concurrent fill merging into the EXISTING position row during preflight await
            const existing = engRef!.store.getPosition('66666666-6666-4666-8666-666666666601')!;
            engRef!.store.upsertPosition({ ...existing, asterQty: '250', binanceQty: '250', updatedAt: clock });
            return 'one-way';
          },
        }),
      });
      engRef = eng;
      await eng.initialize(new AbortController().signal);
      assert.equal(eng.stateView().status, 'paused', '预检窗口内同仓位合并加仓（行数不变）必须被指纹捕获并降级 paused');
      assert.equal(eng.stateView().mode, 'live');
      assert.equal(eng.stateView().recoveryNotice?.kind, 'blocked');
      assert.equal(eng.store.getRuntimeState()?.desiredStatus, 'paused');
      await eng.drain();
    } finally { cleanDir(dir); }
  }

  // 6b: Pre-flight window triggers enterHalted() or leaves hedging position -> halts with desiredMode === 'live' (never 'shadow')
  for (const kind of ['late_halt', 'late_hedging'] as const) {
    const dir = tempDir();
    try {
      const clock = Date.UTC(2026, 11, 6, 6, 5, 0);
      seedRunning(dir, clock);
      let engRef: WickEngine | null = null;
      const eng = makeStubEngine(dir, {
        now: () => clock,
        aster: makeFakeAsterApi({
          getPositionMode: async () => {
            if (kind === 'late_halt') {
              (engRef as unknown as { enterHalted(r: string): void }).enterHalted('预检期间对冲异常');
            } else {
              engRef!.store.upsertPosition({
                id: '66666666-6666-4666-8666-666666666602', mode: 'live', symbol: 'ALGOUSDT', direction: 'long_aster', status: 'hedging',
                asterQty: '100', asterAvgPrice: '0.20', asterClosedQty: '0', asterCloseAvgPrice: null,
                binanceQty: '0', binanceAvgPrice: null, binanceClosedQty: '0', binanceCloseAvgPrice: null,
                residualQty: '100', entrySpreadBps: null, exitSpreadBps: null, realizedPnlUsd: null, feesUsd: null, netPnlUsd: null,
                openedAt: clock, hedgedAt: null, unwindingAt: null, closedAt: null, attentionReason: null, updatedAt: clock,
              });
            }
            return 'one-way';
          },
        }),
      });
      engRef = eng;
      await eng.initialize(new AbortController().signal);
      assert.equal(eng.stateView().status, 'halted', `${kind} 必须拦截自动恢复并保持 halted`);
      assert.equal(eng.stateView().mode, 'live', `${kind} 停机模式必须为 live 而非初始 shadow`);
      assert.equal(eng.store.getRuntimeState()?.desiredMode, 'live');
      assert.equal(eng.store.getRuntimeState()?.desiredStatus, 'halted');
      await eng.drain();
    } finally { cleanDir(dir); }
  }

  // 6c: Step 3 partially-filled live order returns -2011 on cancel and -2013 (null) on follow-up query -> L093 MUST halt (not close as canceled)
  {
    const dir = tempDir();
    try {
      const clock = Date.UTC(2026, 11, 6, 6, 10, 0);
      seedRunning(dir, clock);
      const st = openWickStore(dir, () => clock);
      st.upsertOrder({
        clientOrderId: 'wk-c-partial-missing', exchangeOrderId: '667', mode: 'live', symbol: 'ALGOUSDT', role: 'catch',
        tier: 1, side: 'buy', price: '0.19', qty: '100', filledQty: '30', accountedQty: '30', avgPrice: '0.19',
        anchorPrice: '0.20', targetBps: 80, status: 'partially-filled', positionId: null, createdAt: clock - 5_000, updatedAt: clock - 5_000, closedAt: null,
      });
      st.close();
      let qCalls = 0;
      const eng = makeStubEngine(dir, {
        now: () => clock,
        aster: makeFakeAsterApi({
          queryOrder: async () => {
            qCalls++;
            if (qCalls === 1) {
              return {
                clientOrderId: 'wk-c-partial-missing', orderId: '667', symbol: 'ALGOUSDT', side: 'buy', positionSide: 'BOTH',
                price: '0.19', quantity: '100', filledQuantity: '30', averagePrice: '0.19', status: 'partially-filled', updateTime: clock - 1_000,
              };
            }
            return null; // -2013 after -2011 cancel despite prior partial fill
          },
          cancelOrder: async () => ({ missing: true as const }),
        }),
      });
      await eng.initialize(new AbortController().signal);
      assert.equal(eng.stateView().status, 'halted', 'L093 已见部分成交的订单补撤遇 -2013 必须进入 halted');
      assert.equal(eng.store.getOrder('wk-c-partial-missing')?.closedAt, null, '不得将该未核实部分成交单标记为已关闭 canceled');
      await eng.drain();
    } finally { cleanDir(dir); }
  }

  // 6d: pause() interrupted by enterHalted() followed by beginStop() MUST reject with 409 halted instead of accepted draining
  {
    const dir = tempDir();
    try {
      const clock = Date.UTC(2026, 11, 6, 6, 15, 0);
      let entered!: () => void;
      const cancelEntered = new Promise<void>(resolve => { entered = resolve; });
      let finish!: () => void;
      const cancelWait = new Promise<void>(resolve => { finish = resolve; });
      const eng: WickEngine = makeStubEngine(dir, {
        now: () => clock,
        aster: makeFakeAsterApi({
          cancelOrder: async (_acc, symbol, clientOrderId, opts) => {
            opts.beforeSend();
            entered();
            await cancelWait;
            return originalReport(eng.store.getOrder(clientOrderId)!, 'canceled', clock);
          },
        }),
      });
      await eng.initialize(new AbortController().signal);
      const started = await eng.start({ requestId: '40000000-0000-4000-8000-000000000020', mode: 'live', confirmLive: true }, 'sess');
      eng.feed.ingestPayload({ s: 'ALGOUSDT', b: '0.2000', B: '1000', a: '0.2002', A: '1000', T: clock });
      await eng.quoter.reconcileAll({
        universe: [SAMPLE_UNIVERSE_ENTRY], config: DEFAULT_WICK_CONFIG, mode: 'live', canOpenNew: true, blockedSymbols: new Set(), signal: new AbortController().signal,
      });
      const pauseP = eng.pause({ requestId: '40000000-0000-4000-8000-000000000021', expectedSessionId: started.sessionId }, 'sess');
      await cancelEntered;
      (eng as unknown as { enterHalted(r: string): void }).enterHalted('并发熔断');
      eng.beginStop();
      finish();
      await assert.rejects(() => pauseP, (e: unknown) => e instanceof ContractError && e.status === 409 && e.code === 'halted');
      assert.equal(eng.store.getRuntimeState()?.desiredStatus, 'halted');
      await eng.drain();
    } finally { cleanDir(dir); }
  }
});

function auditPosition(id: string, qty = '4'): WickPositionRecord {
  return {
    id, mode: 'live', symbol: 'ALGOUSDT', direction: 'long_aster', status: 'hedged',
    asterQty: qty, asterAvgPrice: '100', asterClosedQty: '0', asterCloseAvgPrice: null,
    binanceQty: qty, binanceAvgPrice: '100', binanceClosedQty: '0', binanceCloseAvgPrice: null,
    residualQty: '0', entrySpreadBps: 0, exitSpreadBps: null, realizedPnlUsd: null, feesUsd: null, netPnlUsd: null,
    openedAt: 100_000, hedgedAt: 100_000, unwindingAt: null, closedAt: null, attentionReason: null, updatedAt: 100_000,
  };
}

test('#143 两种 Binance 原单在回执、仓位、COMMIT、遥测失败后重开原库，正常与未知回包均只入账一次', async () => {
  const sig = new AbortController().signal;
  for (const role of ['hedge', 'unwind'] as const) {
    for (const unknown of [false, true]) {
      for (const phase of ['receipt', 'position', 'commit', 'telemetry']) {
        const dir = tempDir();
        let store = openWickStore(dir);
        const label = `${role}/${unknown ? 'query' : 'place'}/${phase}`;
        try {
          const ids = new Set<string>();
          let sends = 0;
          const fillReport = (req: OrderRequest): OrderReport => ({
            clientOrderId: req.clientOrderId, symbol: req.symbol, side: req.side, quantity: req.quantity,
            remoteId: 'bn-original', filledQuantity: req.quantity, averagePrice: '100', status: 'filled', terminal: true, updatedAt: 100_000,
          });
          const conn = makeFakeBinanceConnector({
            quote: async symbol => ({ venue: 'binance', symbol, bid: '100', ask: '100', receivedAt: 100_000, sourceTime: 100_000, connectionGeneration: 1, sequence: 1, complete: true }),
            place: async (_b, req, opt) => {
              opt.beforeSend(); sends++; ids.add(req.clientOrderId);
              if (unknown) throw new VenueError('uncertain', 'lost reply');
              return fillReport(req);
            },
            query: async (_b, req) => { assert.ok(ids.has(req.clientOrderId), label); return fillReport(req); },
          });
          const openHedger = () => new WickHedger({
            binance: conn, binanceBinding: BINDING, feed: new BinanceBookFeed(), store, getRules: () => SAMPLE_RULES,
            onHaltRequired: () => {}, onAlert: () => {}, now: () => 100_000, sleep: async () => {},
          });
          const hedger = openHedger();
          if (role === 'unwind') store.upsertPosition({ ...auditPosition('pos'), status: 'unwinding', asterClosedQty: '4', asterCloseAvgPrice: '100' });
          if (phase === 'receipt') store.db.exec("CREATE TEMP TRIGGER fail_receipt AFTER UPDATE ON wick_hedges WHEN NEW.status='filled' BEGIN SELECT RAISE(ABORT,'receipt'); END");
          if (phase === 'position') store.db.exec(`CREATE TEMP TRIGGER fail_position AFTER UPDATE ON wick_positions WHEN NEW.${role === 'hedge' ? 'binance_qty' : 'binance_closed_qty'} != OLD.${role === 'hedge' ? 'binance_qty' : 'binance_closed_qty'} BEGIN SELECT RAISE(ABORT,'position'); END`);
          if (phase === 'commit') store.db.exec(`
            CREATE TEMP TABLE parent(id INTEGER PRIMARY KEY);
            CREATE TEMP TABLE deferred_failure(id INTEGER REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED);
            CREATE TEMP TRIGGER fail_commit AFTER UPDATE ON wick_hedges WHEN NEW.status='filled' BEGIN INSERT INTO deferred_failure VALUES (99); END;
          `);
          if (phase === 'telemetry') store.db.exec("CREATE TEMP TRIGGER fail_telemetry BEFORE INSERT ON wick_telemetry BEGIN SELECT RAISE(ABORT,'telemetry'); END");
          if (role === 'hedge') {
            await hedger.handleAsterFill({ clientOrderId: 'wk-c1-atomic', exchangeOrderId: 'a1', symbol: 'ALGOUSDT', side: 'buy',
              filledQty: '4', avgPrice: '100', status: 'filled', tradeTime: 100_000, receivedAt: 100_000, mode: 'live' }, DEFAULT_WICK_CONFIG, sig);
          } else {
            await hedger.executeBinanceUnwind('pos', '4', DEFAULT_WICK_CONFIG, sig);
          }
          const id = [...ids][0]!;
          const hedgeBefore = store.getHedge(id)!;
          const quantity = (p: WickPositionRecord) => role === 'hedge' ? p.binanceQty : p.binanceClosedQty;
          assert.equal(quantity(store.getPosition(hedgeBefore.positionId)!), phase === 'telemetry' ? '4' : '0', label);
          assert.equal(hedgeBefore.status === 'filled', phase === 'telemetry', label);
          store.close();
          store = openWickStore(dir);
          const reopened = openHedger();
          await reopened.recoverUnsettledHedges(sig);
          await reopened.recoverUnsettledHedges(sig);
          const hedge = store.getHedge(id)!;
          const p = store.getPosition(hedge.positionId)!;
          assert.deepEqual([sends, hedge.status, hedge.filledQty, hedge.accountedNotional, quantity(p), p.residualQty],
            [1, 'filled', '4', '400', '4', '0'], label);
          assert.equal(role === 'hedge' ? p.asterQty : p.asterClosedQty, quantity(p), label);
        } finally { store.close(); cleanDir(dir); }
      }
    }
  }
});

test('#145 分档累计均价、三档乱序、跨单和重启回放，较新同量修订同步修正已结净盈亏', async () => {
  const dir = tempDir();
  let store = openWickStore(dir);
  let sends = 0;
  const sig = new AbortController().signal;
  const cfg = DEFAULT_WICK_CONFIG;
  const binance = makeFakeBinanceConnector({ place: async (_b, req, opts) => {
    opts.beforeSend(); sends++;
    return { clientOrderId: req.clientOrderId, remoteId: String(sends), symbol: req.symbol, side: req.side, quantity: req.quantity,
      filledQuantity: req.quantity, averagePrice: '100', status: 'filled', terminal: true, updatedAt: 110_000 };
  } });
  const components = () => {
    const feed = new BinanceBookFeed();
    const hedger = new WickHedger({ store, feed, binance, binanceBinding: BINDING, getRules: () => SAMPLE_RULES, onHaltRequired: () => {}, onAlert: () => {} });
    const unwinder = new WickUnwinder({ store, feed, binance, hedger, aster: makeFakeAsterApi(), asterAccountId: 'test',
      getUniverseEntry: () => SAMPLE_UNIVERSE_ENTRY, onHaltRequired: () => {}, onAlert: () => {} });
    return { hedger, unwinder };
  };
  try {
    const pos = auditPosition('steps');
    store.upsertPosition(pos);
    for (const [id, qty] of [['steps-1', '3'], ['steps-2', '1']]) {
      store.upsertOrder({ clientOrderId: id, exchangeOrderId: id, mode: 'live', role: 'unwind', orderType: 'IOC',
        symbol: pos.symbol, side: 'sell', tier: 0, price: '95', qty, filledQty: '0', accountedQty: '0', avgPrice: null,
        anchorPrice: '100', targetBps: 50, status: 'new', positionId: pos.id, createdAt: 1, updatedAt: 1, closedAt: null });
    }
    const report = (id: string, qty: string, avg: string | null, at: number): LimitOrderReport => {
      const orig = id === 'steps-2' ? '1' : '3';
      return { clientOrderId: id, orderId: id, symbol: pos.symbol, side: 'sell', positionSide: 'BOTH', price: '95',
        quantity: orig, filledQuantity: qty, averagePrice: avg, status: qty === orig ? 'filled' : 'partially-filled', updateTime: at };
    };
    let { unwinder } = components();
    const apply = (id: string, qty: string, avg: string | null, at: number) => unwinder.handleAsterUnwindUpdate(report(id, qty, avg, at), cfg, sig);
    await apply('steps-1', '1', '100', 1);
    await apply('steps-1', '2', '110', 2);
    assert.equal(store.getPosition(pos.id)?.asterCloseAvgPrice, '110');
    assert.equal(store.getOrder('steps-1')?.accountedNotional, '220');
    store.close(); store = openWickStore(dir); unwinder = components().unwinder;
    await apply('steps-1', '3', '120', 3);
    await apply('steps-1', '1', '100', 1);
    await apply('steps-1', '3', '120', 3);
    await apply('steps-2', '1', '80', 4);
    let closed = store.getPosition(pos.id)!;
    assert.deepEqual([closed.status, closed.asterCloseNotional, closed.asterCloseAvgPrice, closed.realizedPnlUsd, closed.netPnlUsd],
      ['closed', '440', '110', '40.0000', '39.5040']);
    await apply('steps-2', '1', '84', 5);
    await apply('steps-2', '1', '80', 4);
    closed = store.getPosition(pos.id)!;
    assert.deepEqual([closed.asterCloseNotional, closed.asterCloseAvgPrice, closed.netPnlUsd, sends], ['444', '111', '43.5024', 4]);
    assert.equal(store.dailyClosedStats(0, 'live').netPnlUsd, 43.5024);

    // Opening uses the same cumulative claim and the original bound position.
    const { hedger } = components();
    const entry = (qty: string, avg: string, t: number) => hedger.handleAsterFill({
      clientOrderId: 'wk-c-entry', exchangeOrderId: 'a', symbol: 'ALGOUSDT', side: 'buy', filledQty: qty, avgPrice: avg,
      status: 'partially-filled', tradeTime: t, receivedAt: t, mode: 'shadow',
    }, cfg, sig);
    await entry('1', '100', 1); await entry('2', '110', 2); await entry('1', '100', 1);
    const opened = store.getPosition(store.getOrder('wk-c-entry')!.positionId!)!;
    assert.deepEqual([opened.asterNotional, opened.asterAvgPrice, opened.asterQty], ['220', '110', '2']);
  } finally { store.close(); cleanDir(dir); }
});

test('#146 原委托类型决定估算手续费：Maker、IOC、混合路径在 WS/HTTP 两种顺序和发单后冷重启结果一致', async () => {
  const sig = new AbortController().signal;
  for (const scheme of ['maker', 'ioc', 'mixed']) {
    for (const wsFirst of [false, true]) {
      const dir = tempDir(), crashDir = tempDir();
      let engine: WickEngine | undefined, recovered: WickEngine | undefined;
      try {
        const now = () => 100_000;
        const config = { ...DEFAULT_WICK_CONFIG, dailyLossLimitUsd: 105, maxConsecutiveLosses: 1 };
        const setup = openWickStore(dir); setup.saveConfig(config, 1, now()); setup.close();
        const replies = new Map<string, LimitOrderReport>();
        let push: ((accountId: string, r: LimitOrderReport) => void) | undefined;
        const account = '0x111122223333444455556666777788889999abcd';
        const aster = makeFakeAsterApi({
          subscribePrefixedOrders: (_prefix, cb) => { push = cb; return () => {}; },
          depth: async symbol => ({ symbol, bids: [['100', '1000']], asks: [['100', '1000']], venueTime: now(), receivedAt: now(), lastUpdateId: 1 }),
          cancelOrder: async (_a, _s, cid, opts) => {
            opts.beforeSend();
            const prior = replies.get(cid)!;
            const r = { ...prior, status: 'canceled' as const, updateTime: prior.updateTime + 1 }; replies.set(cid, r); return r;
          },
          queryOrder: async (_a, _s, cid) => replies.get(cid) ?? null,
          placeLimit: async (_a, req, opts) => {
            opts.beforeSend();
            const partial = scheme === 'mixed' && req.timeInForce === 'GTX';
            const r: LimitOrderReport = {
              clientOrderId: req.clientOrderId, orderId: req.clientOrderId, symbol: req.symbol, side: req.side, positionSide: 'BOTH',
              quantity: req.quantity, price: req.price, filledQuantity: partial ? '400' : req.quantity, averagePrice: '100',
              status: partial ? 'partially-filled' : 'filled', updateTime: now(),
            };
            replies.set(req.clientOrderId, r);
            if (!partial) {
              // Crash image after beforeSend and before either source delivers the terminal.
              engine!.store.db.prepare('VACUUM INTO ?').run(join(crashDir, WICK_DB_FILE));
            }
            if (wsFirst) {
              push!(account, r);
              await new Promise<void>(resolve => setImmediate(resolve));
            }
            return r;
          },
        });
        const binance = makeFakeBinanceConnector({ place: async (_b, req, opts) => {
          opts.beforeSend();
          return { clientOrderId: req.clientOrderId, remoteId: req.clientOrderId, symbol: req.symbol, side: req.side, quantity: req.quantity,
            filledQuantity: req.quantity, averagePrice: '100', status: 'filled', terminal: true, updatedAt: now() };
        } });
        engine = makeStubEngine(dir, { now, aster, binance });
        await engine.initialize(sig);
        await engine.start({ requestId: 'fee-audit-start', mode: 'live', confirmLive: true }, 'test-session');
        engine.store.upsertPosition(auditPosition('fee-evidence', '1000'));
        engine.feed.ingestPayload({ s: 'ALGOUSDT', b: '100', a: '100', T: now() });
        if (scheme !== 'ioc') await engine.unwinder.tick(config, sig);
        if (scheme !== 'maker') await engine.unwinder.forceUnwind('fee-evidence', config, sig);
        for (const r of replies.values()) push!(account, r);
        await new Promise<void>(resolve => setImmediate(resolve));
        const fees = scheme === 'maker' ? '80.0000' : scheme === 'mixed' ? '104.0000' : '120.0000';
        const check = (e: WickEngine) => {
          const p = e.store.getPosition('fee-evidence')!;
          assert.deepEqual([p.status, p.asterClosedQty, p.binanceClosedQty, p.feesUsd, p.netPnlUsd], ['closed', '1000', '1000', fees, '-' + fees]);
          assert.equal(e.store.dailyClosedStats(0, 'live').consecutiveLosses, 1);
          assert.deepEqual(e.store.listOrdersForPosition(p.id).map(o => o.orderType).sort(),
            scheme === 'mixed' ? ['GTX', 'IOC'] : [scheme === 'maker' ? 'GTX' : 'IOC']);
        };
        check(engine);
        assert.equal(engine.stateView().status, scheme === 'ioc' ? 'halted' : 'paused');
        if (scheme !== 'ioc') assert.match(engine.stateView().pauseReason ?? '', /连续 1 笔净亏/);
        recovered = makeStubEngine(crashDir, { now, aster, binance });
        await recovered.initialize(sig);
        check(recovered);
      } finally {
        await engine?.drain(); await recovered?.drain(); cleanDir(dir); cleanDir(crashDir);
      }
    }
  }
});

test('#144 已知部分成交撤单查无或网络错误：Maker 改价、转 IOC、零碎收尾和停服都保留原单，REST 补回迟到成交只记一次', async () => {
  const sig = new AbortController().signal;
  for (const reason of ['reprice', 'force', 'dust', 'drain']) {
    const dir = tempDir();
    let engine: WickEngine | undefined;
    try {
      let clock = 100_000;
      let ask = '100';
      let report!: LimitOrderReport;
      let fullReportReady = false;
      const sent: string[] = [];
      const binance = makeFakeBinanceConnector();
      const instrument = binance.instrument.bind(binance);
      binance.instrument = async (symbol, opts) => ({ ...await instrument(symbol, opts), minQuantity: '0.1', quantityStep: '0.1' });
      const aster = makeFakeAsterApi({
        depth: async symbol => ({ symbol, bids: [['100', '50']], asks: [[ask, '50']], receivedAt: clock, venueTime: clock, lastUpdateId: 1 }),
        placeLimit: async (_a, req, opts) => {
          opts.beforeSend(); sent.push(req.clientOrderId);
          report = { clientOrderId: req.clientOrderId, orderId: 'orig', symbol: req.symbol, side: req.side, positionSide: 'BOTH',
            quantity: req.quantity, price: req.price, filledQuantity: reason === 'dust' ? '3.9' : '1', averagePrice: '100',
            status: 'partially-filled', updateTime: clock };
          return report;
        },
        cancelOrder: async (_a, _s, _id, opts) => { opts.beforeSend(); return { missing: true }; },
        queryOrder: async () => {
          if (fullReportReady) return { ...report, status: 'filled', filledQuantity: '4', updateTime: ++clock };
          if (reason === 'reprice') throw new Error('ETIMEDOUT');
          return null;
        },
      });
      engine = makeStubEngine(dir, { aster, binance, now: () => clock });
      engine.store.upsertPosition(auditPosition('await-cancel'));
      const tick = () => {
        engine!.feed.ingestPayload({ s: 'ALGOUSDT', b: '100', a: '100', T: clock });
        return engine!.unwinder.tick(DEFAULT_WICK_CONFIG, sig);
      };
      await tick();
      assert.equal(engine.store.getOrder(report.clientOrderId)?.status, 'partially-filled');
      if (reason === 'force') await engine.unwinder.forceUnwind('await-cancel', DEFAULT_WICK_CONFIG, sig);
      else if (reason === 'drain') await engine.unwinder.cancelAllMakerUnwinds(sig, DEFAULT_WICK_CONFIG);
      else { clock += 3_000; ask = '100.2'; await tick(); }
      assert.equal(sent.length, 1);
      assert.equal(engine.store.getOrder(report.clientOrderId)?.closedAt, null, reason);
      assert.equal(engine.store.getPosition('await-cancel')?.status, 'attention', reason);
      fullReportReady = true;
      const fallback = engine as unknown as { reconcileLiveFallback(signal: AbortSignal): Promise<void> };
      await fallback.reconcileLiveFallback(sig);
      await engine.unwinder.handleAsterUnwindUpdate({ ...report, status: 'filled', filledQuantity: '4', updateTime: clock }, DEFAULT_WICK_CONFIG, sig);
      assert.deepEqual([engine.store.getOrder(report.clientOrderId)?.accountedQty,
        engine.store.getPosition('await-cancel')?.asterClosedQty, sent.length], ['4', '4', 1], reason);
    } finally { await engine?.drain(); cleanDir(dir); }
  }
});

test('#144 IOC 已见部分成交时拒绝旧的零成交终态，原单查到全量后只补剩余 Binance 腿', async () => {
  const dir = tempDir();
  const sig = new AbortController().signal;
  const store = openWickStore(dir);
  let places = 0, queries = 0, reductions = 0;
  let unwind: WickUnwinder;
  let original: LimitOrderReport;
  const aster = makeFakeAsterApi({
    placeLimit: async (_account, req, opts) => {
      opts.beforeSend(); places++;
      original = { clientOrderId: req.clientOrderId, orderId: 'original', symbol: req.symbol, side: req.side, positionSide: 'BOTH',
        quantity: req.quantity, price: req.price, filledQuantity: '1', averagePrice: '100', status: 'partially-filled', updateTime: 100_002 };
      await unwind.handleAsterUnwindUpdate(original, DEFAULT_WICK_CONFIG, sig);
      return { ...original, filledQuantity: '0', averagePrice: null, status: 'canceled', updateTime: 100_001 };
    },
    queryOrder: async (_a, _s, id) => {
      assert.equal(id, original.clientOrderId);
      queries++;
      return { ...original, filledQuantity: '4', status: 'filled', updateTime: 100_003 };
    },
  });
  const binance = makeFakeBinanceConnector({ place: async (_b, req, opts) => {
    opts.beforeSend(); reductions++;
    return { clientOrderId: req.clientOrderId, remoteId: req.clientOrderId, symbol: req.symbol, side: req.side, quantity: req.quantity,
      filledQuantity: req.quantity, averagePrice: '100', status: 'filled', terminal: true, updatedAt: 100_003 };
  } });
  const feed = new BinanceBookFeed({ now: () => 100_000 });
  const hedger = new WickHedger({ store, binance, feed, binanceBinding: BINDING, getRules: () => SAMPLE_RULES,
    now: () => 100_000, onHaltRequired: () => {}, onAlert: () => {}, sleep: async () => {} });
  unwind = new WickUnwinder({ store, aster, binance, hedger, feed, asterAccountId: 'offline',
    now: () => 100_000, getUniverseEntry: () => SAMPLE_UNIVERSE_ENTRY, onHaltRequired: () => {}, onAlert: () => {}, sleep: async () => {} });
  try {
    store.upsertPosition(auditPosition('stale-terminal'));
    feed.ingestPayload({ s: 'ALGOUSDT', b: '100', a: '100', T: 100_000 });
    await unwind.forceUnwind('stale-terminal', DEFAULT_WICK_CONFIG, sig);
    const p = store.getPosition('stale-terminal')!;
    assert.deepEqual([places, queries, reductions, p.status, p.asterClosedQty, p.binanceClosedQty], [1, 1, 2, 'closed', '4', '4']);
  } finally { store.close(); cleanDir(dir); }
});

test('#143 非终态 Binance 成交跨重启后查无仍保留原单，最终只补数量和金额差', async () => {
  const dir = tempDir();
  const sig = new AbortController().signal;
  let store = openWickStore(dir);
  let clock = 100_000, sends = 0, ready = false;
  let id = '';
  const makeReport = (req: OrderRequest, terminal: boolean): OrderReport => ({
    clientOrderId: req.clientOrderId, remoteId: 'partial-original', symbol: req.symbol, side: req.side, quantity: req.quantity,
    filledQuantity: terminal ? '4' : '1', averagePrice: terminal ? '110' : '100', status: terminal ? 'filled' : 'partially-filled', terminal, updatedAt: clock,
  });
  const conn = makeFakeBinanceConnector({
    place: async (_b, req, opt) => { opt.beforeSend(); id = req.clientOrderId; sends++; return makeReport(req, false); },
    query: async (_b, req) => ready ? makeReport(req, true) : null,
  });
  const create = () => new WickHedger({ store, feed: new BinanceBookFeed(), binance: conn, binanceBinding: BINDING,
    getRules: () => SAMPLE_RULES, onHaltRequired: () => {}, onAlert: () => {}, now: () => clock, sleep: async ms => { clock += ms; } });
  try {
    store.upsertPosition({ ...auditPosition('partial-bin'), status: 'unwinding', asterClosedQty: '4', asterCloseAvgPrice: '100' });
    await create().executeBinanceUnwind('partial-bin', '4', DEFAULT_WICK_CONFIG, sig);
    assert.equal(store.getHedge(id)?.status, 'unknown');
    assert.equal(store.getPosition('partial-bin')?.binanceCloseNotional, '100');
    store.close(); store = openWickStore(dir); clock += 16_000;
    await create().recoverUnsettledHedges(sig);
    assert.equal(store.getHedge(id)?.status, 'unknown');
    ready = true;
    await create().recoverUnsettledHedges(sig);
    await create().recoverUnsettledHedges(sig);
    assert.deepEqual([store.getHedge(id)?.accountedNotional, store.getPosition('partial-bin')?.binanceClosedQty,
      store.getPosition('partial-bin')?.binanceCloseNotional, sends], ['440', '4', '440', 1]);
  } finally { store.close(); cleanDir(dir); }
});

test('#144/#145 已确认接针原单在缺价、漏 WS 及回报落库后中断时，以原始累计证据补账', async () => {
  const sig = new AbortController().signal;
  const dir = tempDir();
  let engine: WickEngine | undefined;
  let avg: string | null = null;
  let sends = 0;
  const id = 'wk-c1-restore';
  const at = 100_000;
  const rep = (): LimitOrderReport => ({ clientOrderId: id, orderId: 'a', symbol: 'ALGOUSDT', side: 'buy', positionSide: 'BOTH',
    price: '95', quantity: '4', filledQuantity: '4', averagePrice: avg, status: 'filled', updateTime: at + 5 });
  const aster = makeFakeAsterApi({ queryOrder: async () => rep() });
  const binance = makeFakeBinanceConnector({ place: async (_b, req, opts) => { opts.beforeSend(); sends++;
    return { clientOrderId: req.clientOrderId, remoteId: 'h', symbol: req.symbol, side: req.side, quantity: req.quantity,
      filledQuantity: req.quantity, averagePrice: '100', status: 'filled', terminal: true, updatedAt: at };
  } });
  binance.quote = async symbol => ({ venue: 'binance', symbol, bid: '100', ask: '100', receivedAt: at, sourceTime: at, connectionGeneration: 1, sequence: 1, complete: true });
  const opts = { aster, binance, now: () => at };
  try {
    engine = makeStubEngine(dir, opts);
    const base = { clientOrderId: id, exchangeOrderId: 'a', mode: 'live' as const, role: 'catch' as const, symbol: 'ALGOUSDT',
      side: 'buy' as const, tier: 1, price: '95', qty: '4', filledQty: '4', accountedQty: '0', avgPrice: null,
      anchorPrice: '100', targetBps: 50, status: 'filled' as const, positionId: null, createdAt: at, updatedAt: at, closedAt: at };
    engine.store.upsertOrder(base);
    engine.quoter.handleOrderUpdate(rep(), 'live', at);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(engine.stateView().status, 'halted');
    assert.equal(engine.store.listActivePositions().length, 0);
    assert.equal(engine.store.listUnaccountedOrders()[0]?.price, '95');
    assert.equal(sends, 0);
    // A missed WS gets the actual aggregate from the original REST query.
    avg = '105';
    const reconcile = () => (engine as unknown as { reconcileLiveFallback(s: AbortSignal): Promise<void> }).reconcileLiveFallback(sig);
    await reconcile(); await new Promise(resolve => setImmediate(resolve));
    const order = engine.store.getOrder(id)!;
    assert.deepEqual([order.accountedNotional, engine.store.getPosition(order.positionId!)?.asterNotional, sends], ['420', '420', 1]);
    // Crash window after a same-quantity correction was observed but before its queue claimed it.
    engine.store.upsertOrder({ ...order, avgPrice: '106', reportAt: at + 10, updatedAt: at + 10 });
    assert.equal(engine.store.listUnaccountedOrders().length, 1);
    await engine.drain();
    engine = makeStubEngine(dir, opts);
    await engine.initialize(sig);
    await reconcile();
    assert.deepEqual([engine.store.getOrder(id)?.accountedNotional, engine.store.getPosition(order.positionId!)?.asterNotional,
      engine.store.listUnaccountedOrders().length, sends], ['424', '424', 0, 1]);
  } finally { await engine?.drain(); cleanDir(dir); }
});

test('增量复核：t30 已见部分成交，t10 同量撤单可补较旧缺价但不能释放 3 单位余量', async () => {
  const dir = tempDir(), sig = new AbortController().signal;
  const pos = { ...auditPosition('state-time'), status: 'unwinding' as const,
    asterClosedQty: '1', asterCloseAvgPrice: '100', asterCloseNotional: '100', binanceClosedQty: '1', binanceCloseAvgPrice: '100' };
  const order: WickOrderRecord = { clientOrderId: 'wk-u-old-terminal', exchangeOrderId: 'a', symbol: pos.symbol, role: 'unwind',
    orderType: 'GTX', mode: 'live', side: 'sell', tier: 0, qty: '4', filledQty: '1', avgPrice: '100', reportAt: 5,
    accountedQty: '1', accountedNotional: '100', accountedAt: 5, status: 'partially-filled',
    anchorPrice: '100', targetBps: 0, price: '100', positionId: pos.id, createdAt: 1, updatedAt: 5, closedAt: null };
  let sends = 0;
  const stale = { ...originalReport(order, 'canceled', 10), averagePrice: '101' };
  const aster = makeFakeAsterApi({ queryOrder: async () => stale,
    placeLimit: async () => { sends++; throw Error('unexpected replacement'); },
    placeMarket: async () => { sends++; throw Error('unexpected replacement'); } });
  let e = makeStubEngine(dir,{ aster });
  try {
    e.store.upsertPosition(pos); e.store.upsertOrder(order);
    await e.unwinder.handleAsterUnwindUpdate({ ...originalReport(order,'partially-filled',30), averagePrice: null }, DEFAULT_WICK_CONFIG,sig);
    await e.drain(); e = makeStubEngine(dir,{ aster });
    await e.initialize(sig);
    assert.equal(e.stateView().status,'halted');
    await e.forceUnwindPosition({ requestId: 'check-old-terminal', expectedSessionId: e.stateView().sessionId, positionId: pos.id }, 's');
    const retained = e.store.getOrder(order.clientOrderId)!;
    assert.deepEqual([retained.closedAt,retained.statusAt,retained.reportAt,retained.accountedNotional,retained.qty,e.store.getPosition(pos.id)?.asterClosedQty,sends],
      [null,30,10,'101','4','1',0]);
    await e.unwinder.handleAsterUnwindUpdate({ ...stale, updateTime: 40 }, DEFAULT_WICK_CONFIG,sig);
    assert.equal(e.store.getOrder(order.clientOrderId)?.status,'canceled');
  } finally { await e.drain(); cleanDir(dir); }
});

function partiallyClosedWickOrder() {
  const pos = { ...auditPosition('state-proof'), status: 'unwinding' as const, asterClosedQty: '1', asterCloseNotional: '100',
    asterCloseAvgPrice: '100', binanceClosedQty: '1', binanceCloseAvgPrice: '100' };
  const order: WickOrderRecord = { clientOrderId: 'wk-u-state-proof', exchangeOrderId: 'original', symbol: pos.symbol, mode: 'live', role: 'unwind',
    orderType: 'GTX', side: 'sell', tier: 0, price: '100', qty: '4', filledQty: '1', accountedQty: '1', accountedNotional: '100',
    avgPrice: '100', reportAt: 5, statusAt: 5, accountedAt: 5, anchorPrice: '100', targetBps: 0, status: 'partially-filled',
    positionId: pos.id, createdAt: 1, updatedAt: 5, closedAt: null };
  return { pos, order };
}

for (const [cancelAt, activeAt, cancelFirst, confirmedQty] of [
  [10, 30, true, null], [10, 30, true, '1'], [10, 30, false, '2'], [30, 30, true, '2'], [30, 30, false, null],
] as const) test(`接针原单状态时间：撤单 ${cancelAt} 活动 ${activeAt}，${cancelFirst ? '撤单' : '活动'}先到，重启强平${confirmedQty ? '确认成交 ' + confirmedQty : '仅见旧终态'}`, { timeout: 5000 }, async () => {
  const dir = tempDir(), signal = AbortSignal.timeout(4000), account = '0x111122223333444455556666777788889999abcd';
  const { pos, order } = partiallyClosedWickOrder();
  const cancel = originalReport(order, 'canceled', cancelAt), active = { ...originalReport(order, 'partially-filled', activeAt), averagePrice: null };
  const newer = { ...cancel, filledQuantity: confirmedQty ?? '1', updateTime: 40 };
  const rest: string[] = [], sent: string[] = [];
  let forcing = false;
  const aster = makeFakeAsterApi({
    queryOrder: async (owner, _symbol, id) => {
      assert.equal(owner, account); assert.equal(id, order.clientOrderId);
      if (!forcing) return null;
      rest.push('query'); return active;
    },
    cancelOrder: async (owner, _symbol, id, opts) => {
      assert.equal(owner, account); assert.equal(id, order.clientOrderId); opts.beforeSend();
      rest.push('cancel'); return confirmedQty ? newer : cancel;
    },
    depth: async symbol => ({ symbol, bids: [], asks: [], lastUpdateId: 1, venueTime: 100, receivedAt: 100 }),
    placeMarket: async (owner, req, opts) => {
      assert.equal(owner, account); opts.beforeSend(); sent.push(req.quantity);
      return { ...req, orderId: 'replacement', price: null, averagePrice: '100', filledQuantity: req.quantity, status: 'filled', updateTime: 50 };
    },
  });
  let e = makeStubEngine(dir, { aster });
  try {
    e.store.upsertPosition(pos); e.store.upsertOrder(order);
    for (const report of (cancelFirst ? [cancel, active] : [active, cancel])) await e.unwinder.handleAsterUnwindUpdate(report, DEFAULT_WICK_CONFIG, signal);
    await e.drain(); e = makeStubEngine(dir, { aster }); await e.initialize(signal);
    const previous = e.store.getOrder(order.clientOrderId)!;
    const pending = e.store.listActiveOrders('live').some(o => o.clientOrderId === order.clientOrderId);
    forcing = true;
    const result = await e.forceUnwindPosition({ requestId: 'force-state-proof', expectedSessionId: e.stateView().sessionId, positionId: pos.id }, 'test');
    assert.deepEqual({ rest, sent }, { rest: ['query', 'cancel'], sent: confirmedQty ? [String(4 - Number(confirmedQty))] : [] });
    assert.deepEqual([pending, previous.closedAt, previous.statusAt, previous.filledQty, previous.accountedQty], [true, null, activeAt, '1', '1']);
    const original = e.store.getOrder(order.clientOrderId)!;
    assert.deepEqual([original.statusAt, original.accountedQty, result.asterClosedQty, result.status],
      confirmedQty ? [40, confirmedQty, '4', 'closed'] : [activeAt, '1', '1', 'attention']);
  } finally { await e.drain(); cleanDir(dir); }
});

test('已释放的接针档位在原单重新出现时锁回原号，无时刻快照不能给旧终态补时间', { timeout: 5000 }, async () => {
  const dir = tempDir(), e = makeStubEngine(dir);
  try {
    const { order } = partiallyClosedWickOrder();
    const catchOrder = { ...order, clientOrderId: 'wk-c1-reopen', role: 'catch' as const, tier: 1, positionId: null,
      filledQty: '0', accountedQty: '0', accountedNotional: '0', avgPrice: null, status: 'canceled' as const, statusAt: 10, closedAt: 10 };
    e.store.upsertOrder(catchOrder);
    const update = (status: 'new' | 'canceled', at: number) => e.quoter.handleOrderUpdate(originalReport(catchOrder, status, at), 'live', 100);
    update('new', 30); update('canceled', 30);
    assert.deepEqual(e.quoter.listSlotSummaries().map(slot => [slot.clientOrderId, slot.status]), [[catchOrder.clientOrderId, 'canceling']]);
    assert.deepEqual([e.store.getOrder(catchOrder.clientOrderId)?.status, e.store.getOrder(catchOrder.clientOrderId)?.statusAt], ['new', 30]);
    update('canceled', 40);
    assert.equal(e.quoter.activeOrderCount(), 0);
    const { updateTime: _missing, ...untimed } = originalReport(catchOrder, 'new', 0);
    e.quoter.observeOpenOrder(untimed, catchOrder); update('canceled', 40);
    const pending = e.store.getOrder(catchOrder.clientOrderId)!;
    assert.deepEqual([e.quoter.activeOrderCount(), pending.status, pending.statusAt, pending.closedAt], [1, 'unknown', 40, null]);
    update('canceled', 50);
    assert.deepEqual([e.quoter.activeOrderCount(), e.store.getOrder(catchOrder.clientOrderId)?.statusAt], [0, 50]);
  } finally { await e.drain(); cleanDir(dir); }
});

test('活动列表在强平发送前重现原单，保留较高成交量并拦住已计算的余量', { timeout: 5000 }, async () => {
  const dir = tempDir(), sig = AbortSignal.timeout(4000), { pos, order } = partiallyClosedWickOrder();
  const active = { ...originalReport(order, 'new', 30), filledQuantity: '0', averagePrice: null };
  let listed = false, reads = 0, attempts = 0, sends = 0;
  const e = makeStubEngine(dir, { aster: makeFakeAsterApi({
    allOpenOrdersDetailed: async () => { reads++; return listed ? [active] : []; },
    queryOrder: async () => originalReport(order, 'canceled', 10),
    depth: async symbol => ({ symbol, bids: [], asks: [], lastUpdateId: 1, venueTime: 100, receivedAt: 100 }),
    placeMarket: async (_account, req, opts) => {
      attempts++; listed = true;
      await (e as unknown as { reconcileLiveFallback(signal: AbortSignal): Promise<void> }).reconcileLiveFallback(sig);
      opts.beforeSend(); sends++;
      return { ...req, orderId: 'replacement', price: null, averagePrice: '100', filledQuantity: req.quantity, status: 'filled', updateTime: 50 };
    },
  }) });
  try {
    e.store.upsertPosition(pos); e.store.upsertOrder(order);
    await e.unwinder.handleAsterUnwindUpdate(originalReport(order, 'canceled', 10), DEFAULT_WICK_CONFIG, sig);
    const update = await e.forceUnwindPosition({ requestId: 'list-before-send', expectedSessionId: e.stateView().sessionId, positionId: pos.id }, 'test');
    const saved = e.store.getOrder(order.clientOrderId)!;
    assert.deepEqual([reads, attempts, sends, saved.filledQty, saved.accountedQty, saved.statusAt, saved.closedAt, update.status], [1, 1, 0, '1', '1', 30, null, 'attention']);
  } finally { await e.drain(); cleanDir(dir); }
});

test('旧库已结撤单须按原号核实，跨账户较新推送与本账户旧终态都不能解除', { timeout: 5000 }, async () => {
  const dir = tempDir(), sig = AbortSignal.timeout(4000), { pos, order } = partiallyClosedWickOrder();
  let phase = 0, queries = 0, receive!: (account: string, report: LimitOrderReport) => void;
  const sends: string[] = [];
  const aster = makeFakeAsterApi({
    subscribePrefixedOrders: (_prefix, callback) => { receive = callback; return () => {}; },
    queryOrder: async (owner, _symbol, id) => {
      assert.equal(id, order.clientOrderId); assert.equal(owner, '0x111122223333444455556666777788889999abcd'); queries++;
      return phase ? { ...originalReport(order, 'canceled', 40), filledQuantity: '2' } : originalReport(order, 'canceled', 10);
    },
    depth: async symbol => ({ symbol, bids: [], asks: [], lastUpdateId: 1, venueTime: 100, receivedAt: 100 }),
    placeMarket: async (_owner, req, opts) => {
      opts.beforeSend(); sends.push(req.quantity);
      return { ...req, orderId: 'replacement', price: null, averagePrice: '100', filledQuantity: req.quantity, status: 'filled', updateTime: 50 };
    },
  });
  let e = makeStubEngine(dir, { aster });
  try {
    e.store.upsertPosition(pos); e.store.upsertOrder({ ...order, status: 'canceled', reportAt: 10, statusAt: 30, closedAt: 31 });
    await e.drain();
    const legacy = new DatabaseSync(join(dir, WICK_DB_FILE));
    try { legacy.exec('ALTER TABLE wick_orders DROP COLUMN needs_status_check'); } finally { legacy.close(); }
    e = makeStubEngine(dir, { aster }); await e.initialize(sig);
    receive('0x222233334444555566667777888899990000eeee', { ...originalReport(order, 'filled', 60), filledQuantity: '4' });
    await new Promise<void>(r => setImmediate(r));
    const pending = e.store.getOrder(order.clientOrderId)!;
    assert.deepEqual([queries, sends, pending.needsStatusCheck, pending.closedAt, pending.accountedQty, pending.statusAt], [1, [], true, null, '1', 30]);
    phase++;
    const done = await e.forceUnwindPosition({ requestId: 'legacy-original', expectedSessionId: e.stateView().sessionId, positionId: pos.id }, 'test');
    assert.deepEqual([queries, sends, done.status, e.store.getOrder(order.clientOrderId)?.needsStatusCheck], [2, ['2'], 'closed', false]);
  } finally { await e.drain(); cleanDir(dir); }
});

test('增量复核：普通评估等待盘口期间手动强平可同号重试，实际受理后重复请求只发送一次', async () => {
  const dir = tempDir(), sig = new AbortController().signal;
  let enter!: () => void, release!: () => void, sends = 0;
  const occupied = new Promise<void>(r => { enter = r; }), gate = new Promise<void>(r => { release = r; });
  const aster = makeFakeAsterApi({ depth: async symbol => {
    enter(); await gate; return { symbol, bids: [], asks: [], lastUpdateId: 1, venueTime: 100, receivedAt: 100 };
  }, placeMarket: async (_acc, req, opts) => {
    opts.beforeSend(); sends++; return { ...req, orderId: 'close', price: null, filledQuantity: req.quantity, averagePrice: '100', status: 'filled', updateTime: 200 };
  } });
  const e = makeStubEngine(dir, { aster });
  try {
    const pos = auditPosition('concurrent-force');
    e.store.upsertPosition(pos);
    const tick = e.unwinder.tick(DEFAULT_WICK_CONFIG,sig);
    await occupied;
    const input = { requestId: 'same-force-id', expectedSessionId: e.stateView().sessionId, positionId: pos.id };
    await assert.rejects(() => e.forceUnwindPosition(input,'s'), (err: unknown) => err instanceof ContractError && err.code === 'unwind_busy');
    assert.deepEqual([e.store.getCommand(input.requestId), e.store.getPosition(pos.id)?.status, sends], [null,'hedged',0]);
    release(); await tick;
    const update = await e.forceUnwindPosition(input,'s');
    assert.equal(update.status, 'closed');
    assert.equal(e.store.getCommand(input.requestId)?.state,'accepted');
    assert.equal((await e.forceUnwindPosition(input,'s')).status, 'closed');
    assert.equal(sends,1);
  } finally { release(); await e.drain(); cleanDir(dir); }
});

test('增量复核：已结平仓 100 改为 101，两次写入间的真实 SQLite 快照重启后补回原日盈亏', async () => {
  const dir = tempDir(), crashed = tempDir(), sig = new AbortController().signal;
  let captured = false, sends = 0;
  const opts = { now: () => 100, binance: makeFakeBinanceConnector({ place: async () => { sends++; throw Error('unexpected'); } }) };
  let e = makeStubEngine(dir,opts);
  try {
    const pos = { ...auditPosition('close-reprice'), status: 'closed' as const, asterClosedQty: '4', asterCloseAvgPrice: '100', asterCloseNotional: '400',
      binanceClosedQty: '4', binanceCloseAvgPrice: '100', binanceCloseNotional: '400', realizedPnlUsd: '0.0000', netPnlUsd: '-0.3200', feesUsd: '0.3200', closedAt: 50 };
    const order: WickOrderRecord = { clientOrderId: 'wk-u-correction', exchangeOrderId: 'a', symbol: pos.symbol, role: 'unwind',
      orderType: 'GTX', mode: 'live', side: 'sell', tier: 0, qty: '4', filledQty: '4', avgPrice: '100', reportAt: 10,
      accountedQty: '4', accountedNotional: '400', accountedAt: 10, status: 'filled',
      anchorPrice: '100', targetBps: 0, price: '100', positionId: pos.id, createdAt: 1, updatedAt: 10, closedAt: 10 };
    e.store.upsertPosition(pos); e.store.upsertOrder(order);
    const original = e.store.upsertOrder.bind(e.store);
    e.store.upsertOrder = row => {
      original(row);
      if (!captured && row.avgPrice === '101') {
        captured = true;
        e.store.db.prepare('VACUUM INTO ?').run(join(crashed,WICK_DB_FILE));
      }
    };
    await e.unwinder.handleAsterUnwindUpdate({ ...originalReport(order,'filled',30), averagePrice: '101' },DEFAULT_WICK_CONFIG,sig);
    assert.ok(captured);
    await e.drain(); e = makeStubEngine(crashed,opts);
    assert.deepEqual([e.store.getOrder(order.clientOrderId)?.avgPrice,e.store.getOrder(order.clientOrderId)?.accountedNotional,
      e.store.getPosition(pos.id)?.asterCloseNotional,e.store.dailyClosedStats(0,'live').netPnlUsd], ['101','400','400',-0.32]);
    for (let generation = 0; generation < 2; generation++) {
      await e.initialize(sig);
      assert.deepEqual([e.store.getPosition(pos.id)?.closedAt,e.store.getPosition(pos.id)?.asterCloseNotional,
        e.store.getOrder(order.clientOrderId)?.accountedNotional,e.store.dailyClosedStats(0,'live').netPnlUsd,
        e.store.dailyClosedStats(51,'live').total,e.store.listUnaccountedOrders().length,sends],[50,'404','404',3.68,0,0,0]);
      if (generation === 0) { await e.drain(); e = makeStubEngine(crashed,opts); }
    }
  } finally { await e.drain(); cleanDir(dir); cleanDir(crashed); }
});

test('独立复核：旧库终态的数量或金额待记账时，换绑、来源冲突和实际 Binance UID 不符均不能重放', async () => {
  const sig = new AbortController().signal;
  const owner = { asterUser: '0x111122223333444455556666777788889999abcd', binanceSource: 'oil' as const, binanceAccountId: BINDING.accountId };
  const row: WickOrderRecord = {
    clientOrderId: 'wk-c-owner', exchangeOrderId: 'original', mode: 'live', role: 'catch', symbol: 'ALGOUSDT', side: 'buy',
    tier: 1, price: '0.19', qty: '100', filledQty: '100', accountedQty: '0', avgPrice: '0.2',
    anchorPrice: '0.2', targetBps: 50, status: 'filled', positionId: null, createdAt: 10, updatedAt: 20, reportAt: 20, closedAt: 20,
  };
  for (const priceOnly of [false, true]) {
    const dir = tempDir();
    let engine: WickEngine | null = null, sends = 0, venueReads = 0;
    try {
      const legacy = openWickStore(dir);
      const id = 'closed-owner';
      if (priceOnly) {
        legacy.upsertPosition({ ...auditPosition(id), status: 'closed', asterQty: '100', asterNotional: '19', asterAvgPrice: '0.19',
          asterClosedQty: '100', asterCloseNotional: '20', asterCloseAvgPrice: '0.2', closedAt: 18 });
      }
      legacy.upsertOrder(priceOnly ? { ...row, positionId: id, accountedQty: '100', accountedAt: 15, accountedNotional: '19' } : row);
      legacy.db.exec('DROP TABLE wick_ledger_account; ALTER TABLE wick_orders DROP COLUMN account_scope; DROP INDEX wick_orders_unaccounted');
      legacy.close();
      assert.match(inspectUnsettledWickDb(dir).reasons.join(' '), /已终态但成交待记账/);
      const setup = { allowAutoResume: false, aster: makeFakeAsterApi({ allOpenOrdersDetailed: async () => { venueReads++; return []; } }) };
      assert.throws(() => makeStubEngine(dir, setup), /原账本记录/);
      writeLastAccount(dir, { asterUser: owner.asterUser.toUpperCase().replace('0X','0x'), binanceAccountId: owner.binanceAccountId });
      const old = openWickStore(dir);
      old.saveRuntimeState({ desiredStatus: 'stopped', desiredMode: 'live', asterAccountId: owner.asterUser, binanceSource: owner.binanceSource,
        binanceAccountId: owner.binanceAccountId, lossCooldownUntil: null, haltReason: null, pauseReason: null, updatedAt: 20 });
      old.close();
      for (const mismatch of [{ asterAccountId: '0x222233334444555566667777888899990000eeee' },
        { binanceSource: 'dedicated' as const }, { binanceBinding: { ...BINDING, accountId: '999999' } }]) {
        assert.throws(() => makeStubEngine(dir, { ...setup, ...mismatch }), /原账本记录/);
      }
      const bn = makeFakeBinanceConnector();
      const balance = bn.accountBalance!.bind(bn), place = bn.place.bind(bn);
      bn.place = (...args) => { sends++; return place(...args); };
      bn.accountBalance = async (...args) => ({ ...await balance(...args), accountId: 'other-actual-uid' });
      engine = makeStubEngine(dir, { ...setup, binance: bn });
      await assert.rejects(() => engine!.initialize(sig), /签名读取的账户/);
      await assert.rejects(() => engine!.initialize(sig), /签名读取的账户/);
      assert.deepEqual([venueReads, sends, engine.store.getOrder(row.clientOrderId)?.accountedNotional], [0, 0, priceOnly ? '19' : '0']);
      assert.ok(engine.busy().some(reason => reason.includes('待记账')));
      assert.ok(engine.busySymbols().has(row.symbol));
      await engine.drain(); engine = null;
      bn.accountBalance = balance;
      // The verified ledger owner now survives clearing runtime intent and losing the legacy sidecar.
      rmSync(join(dir, 'aster-wick-account.json'), { force: true });
      assert.throws(() => makeStubEngine(dir, { ...setup, binanceBinding: { ...BINDING, accountId: 'other' } }), /原账本记录/);
      for (let generation = 0; generation < 2; generation++) {
        engine = makeStubEngine(dir, { ...setup, binance: bn });
        await engine.initialize(sig);
        assert.equal(engine.store.getOrder(row.clientOrderId)?.accountedNotional, '20');
        assert.equal(engine.store.listUnaccountedOrders().length, 0);
        assert.equal(sends, priceOnly ? 0 : 1);
        await engine.drain(); engine = null;
      }
      if (priceOnly) {
        let receive!: (accountId: string, report: LimitOrderReport) => void;
        const other = '0x222233334444555566667777888899990000eeee';
        engine = makeStubEngine(dir, { ...setup, asterAccountId: other, binance: bn,
          aster: makeFakeAsterApi({ subscribePrefixedOrders: (_prefix, listener) => { receive = listener; return () => {}; } }) });
        await engine.initialize(sig);
        receive(other, { ...originalReport(row, 'filled', 30), averagePrice: '0.3' });
        assert.equal(engine.stateView().status, 'halted');
        assert.equal(engine.store.getPosition(id)?.asterNotional, '20');
        assert.equal(sends, 0);
      }
    } finally { await engine?.drain(); cleanDir(dir); }
  }
});

test('独立复核：同客户号的回报在 WS、撤单、补查和冷启动中必须符合整笔原单身份', async () => {
  const dir = tempDir(), sig = new AbortController().signal;
  let clock = 100_000, fills = 0, cancels = 0;
  const faults: string[] = [];
  const rows = new Map<string, LimitOrderReport>();
  let wrong: LimitOrderReport | null = null;
  const aster = makeFakeAsterApi({
    placeLimit: async (_a, req, opts) => {
      opts.beforeSend();
      const row: LimitOrderReport = { ...req, orderId: req.clientOrderId, averagePrice: null, filledQuantity: '0', status: 'new', updateTime: clock };
      rows.set(row.clientOrderId, row); return row;
    },
    cancelOrder: async (_a, _s, id, opts) => { opts.beforeSend(); cancels++; return wrong?.clientOrderId === id ? wrong : { missing: true }; },
    queryOrder: async (_a, _s, id) => wrong?.clientOrderId === id ? wrong : null,
    allOpenOrdersDetailed: async () => wrong ? [wrong] : [],
  });
  const e = makeStubEngine(dir,{ aster, now: () => clock });
  try {
    const q = new WickQuoter({ store: e.store, feed: e.feed, aster, asterAccountId: 'test', now: () => clock,
      onFill: () => { fills++; }, onHaltRequired: reason => faults.push(reason) });
    e.feed.ingestPayload({ s: 'ALGOUSDT', b: '0.1999', a: '0.2001', T: clock });
    await q.reconcileAll({ universe: [SAMPLE_UNIVERSE_ENTRY], config: DEFAULT_WICK_CONFIG, mode: 'live', canOpenNew: true, blockedSymbols: new Set(), signal: sig });
    const original = [...rows.values()][0]!;
    const corruptions: Partial<LimitOrderReport>[] = [{ orderId: 'other-id' }, { symbol: 'OTHERUSDT' }, { side: original.side === 'buy' ? 'sell' : 'buy' },
      { quantity: '1' }, { positionSide: 'LONG' }];
    for (const override of corruptions) {
      wrong = { ...original, ...override, status: 'canceled', filledQuantity: '1', averagePrice: '0.2', updateTime: ++clock };
      q.handleOrderUpdate(wrong, 'live');
      await q.cancelAll('live', sig);
      await q.reconcileStuckSlots(new Map(), sig);
      await q.reconcileStuckSlots(new Map([[original.clientOrderId, wrong]]), sig);
      const retained = e.store.getOrder(original.clientOrderId)!;
      assert.deepEqual([retained.closedAt,retained.exchangeOrderId,retained.filledQty,fills,q.activeOrderCount()], [null,original.orderId,'0',0,2]);
    }
    assert.ok(faults.some(reason => reason.includes(original.clientOrderId)));
    e.store.upsertPosition({ ...auditPosition('wrong-unwind'), status: 'unwinding' });
    const u = { ...e.store.getOrder(original.clientOrderId)!, clientOrderId: 'wk-u-check-id', exchangeOrderId: 'original-u',
      side: 'sell' as const, role: 'unwind' as const, qty: '4', positionId: 'wrong-unwind', status: 'new' as const };
    e.store.upsertOrder(u);
    for (const override of [{ orderId: 'other' }, { side: 'buy' as const }, { quantity: '5' }, { positionSide: 'SHORT' as const }]) {
      await e.unwinder.handleAsterUnwindUpdate({ ...originalReport(u,'canceled',clock), ...override, filledQuantity: '1', averagePrice: '100' }, DEFAULT_WICK_CONFIG, sig);
      assert.equal(e.store.getOrder(u.clientOrderId)?.filledQty, '0');
    }
    const orphan = { ...original, clientOrderId: 'wk-c-ws-first' };
    q.handleOrderUpdate(orphan, 'live');
    q.handleOrderUpdate({ ...orphan, orderId: 'different', filledQuantity: '1', status: 'partially-filled', averagePrice: '0.2' }, 'live');
    assert.deepEqual([e.store.getOrder(orphan.clientOrderId)?.exchangeOrderId, fills], [orphan.orderId, 0]);
    const beforeCold = cancels;
    wrong = { ...original, orderId: 'wrong-open-id' };
    await e.initialize(sig);
    assert.equal(cancels, beforeCold, '冷启动发现同客户号不同交易所号之前不能调用 DELETE');
    assert.equal(e.store.getOrder(original.clientOrderId)?.exchangeOrderId, original.orderId);
    assert.equal(e.store.getPosition('wrong-unwind')?.asterClosedQty, '0');
    assert.equal(e.store.listHedgesForPosition('wrong-unwind').length,0);
  } finally { await e.drain(); cleanDir(dir); }
});

test('独立复核：重启后手动强平必须先核对持久化 Maker / IOC / 旧委托编号', async () => {
  const sig = new AbortController().signal;
  for (const orderType of ['GTX', 'IOC', null] as const) {
    const dir = tempDir();
    let queries = 0, newOrders = 0, hedgeOrders = 0;
    let originalDone = false;
    const symbol = 'ALGOUSDT', clientOrderId = 'wk-u-restore-first';
    const report: LimitOrderReport = { clientOrderId, orderId: 'venue-original', symbol, side: 'sell', positionSide: 'BOTH',
      price: '100', quantity: '4', filledQuantity: '4', averagePrice: '100', status: 'filled', updateTime: 100_000 };
    const aster = makeFakeAsterApi({
      queryOrder: async (_a, _s, id) => { assert.equal(id, clientOrderId); queries++; return originalDone ? report : null; },
      placeLimit: async () => { newOrders++; throw new Error('unexpected replacement'); },
      placeMarket: async () => { newOrders++; throw new Error('unexpected replacement'); },
    });
    const binance = makeFakeBinanceConnector({ place: async (_b, req, opts) => {
      opts.beforeSend(); hedgeOrders++;
      return { clientOrderId: req.clientOrderId, remoteId: 'bn', symbol, side: req.side, quantity: req.quantity,
        filledQuantity: req.quantity, averagePrice: '100', status: 'filled', terminal: true, updatedAt: 100_000 };
    } });
    let e = makeStubEngine(dir, { aster, binance, now: () => 100_000 });
    try {
      e.store.upsertPosition({ ...auditPosition('restore'), status: 'unwinding' });
      e.store.upsertOrder({ clientOrderId, exchangeOrderId: report.orderId, mode: 'live', role: 'unwind', orderType,
        symbol, side: 'sell', tier: 0, price: '100', qty: '4', filledQty: '0', accountedQty: '0', avgPrice: null,
        anchorPrice: '100', targetBps: 0, status: 'unknown', positionId: 'restore', createdAt: 1, updatedAt: 1, closedAt: null });
      await e.drain();
      e = makeStubEngine(dir, { aster, binance, now: () => 100_000 });
      await e.initialize(sig);
      assert.equal(e.stateView().status, 'halted');
      assert.equal(e.store.getPosition('restore')?.status, 'unwinding');
      originalDone = orderType === 'IOC';
      const input = { requestId: 'cold-force', positionId: 'restore', expectedSessionId: e.stateView().sessionId };
      const [first, duplicate] = await Promise.all([e.forceUnwindPosition(input, 's'), e.forceUnwindPosition(input, 's')]);
      assert.equal(first.status, originalDone ? 'closed' : 'attention');
      assert.equal(duplicate.status, first.status);
      assert.ok(queries >= 2);
      assert.deepEqual([newOrders, hedgeOrders], [0, originalDone ? 1 : 0]);
      assert.equal(e.store.getOrder(clientOrderId)?.closedAt !== null, originalDone);
    } finally { await e.drain(); cleanDir(dir); }
  }
});

test('独立复核：平仓先见无均价部分成交、再见旧零终态，重开后只能按最高观察量补账', async () => {
  const dir = tempDir(), sig = new AbortController().signal;
  const opts = { now: () => 100_000 };
  let e = makeStubEngine(dir, opts);
  try {
    const id = 'wk-u-missing-price';
    e.store.upsertPosition({ ...auditPosition('missing-price'), status: 'unwinding' });
    e.store.upsertOrder({ clientOrderId: id, exchangeOrderId: 'a', mode: 'live', role: 'unwind', orderType: 'IOC',
      symbol: 'ALGOUSDT', side: 'sell', tier: 0, price: '95', qty: '4', filledQty: '0', accountedQty: '0', avgPrice: null,
      anchorPrice: '100', targetBps: 0, status: 'new', positionId: 'missing-price', createdAt: 1, updatedAt: 1, closedAt: null });
    const partial: LimitOrderReport = { clientOrderId: id, orderId: 'a', symbol: 'ALGOUSDT', side: 'sell', positionSide: 'BOTH',
      quantity: '4', price: '95', filledQuantity: '0.4', averagePrice: null, status: 'partially-filled', updateTime: 30 };
    const old: LimitOrderReport = { ...partial, filledQuantity: '0', status: 'canceled', updateTime: 10 };
    await e.unwinder.handleAsterUnwindUpdate(partial, DEFAULT_WICK_CONFIG, sig);
    await e.unwinder.handleAsterUnwindUpdate(old, DEFAULT_WICK_CONFIG, sig);
    await e.drain(); e = makeStubEngine(dir, opts);
    const observed = e.store.getOrder(id)!;
    assert.deepEqual([observed.filledQty, observed.accountedQty, observed.closedAt, e.store.getPosition('missing-price')?.status], ['0.4','0',null,'attention']);
    const priced: LimitOrderReport = { ...partial, status: 'canceled', averagePrice: '105', updateTime: 40 };
    for (const r of [priced, old, priced]) await e.unwinder.handleAsterUnwindUpdate(r, DEFAULT_WICK_CONFIG, sig);
    assert.deepEqual([e.store.getOrder(id)?.accountedQty, e.store.getOrder(id)?.accountedNotional,
      e.store.getPosition('missing-price')?.asterCloseNotional, e.store.listHedgesForPosition('missing-price').length], ['0.4','42','42',0]);
  } finally { await e.drain(); cleanDir(dir); }
});

test('独立复核：接针开仓同量补价保留已结仓位与原日期，同步修正正反向净利和风控', async () => {
  const sig = new AbortController().signal;
  for (const direction of ['long_aster','short_aster'] as const) {
    const dir = tempDir();
    const store = openWickStore(dir);
    try {
      const p = { ...auditPosition('repriced'), direction, status: 'closed' as const,
        asterNotional: '400', asterClosedQty: '4', asterCloseAvgPrice: '100', asterCloseNotional: '400',
        binanceClosedQty: '4', binanceCloseAvgPrice: '100', binanceCloseNotional: '400',
        realizedPnlUsd: '0.0000', netPnlUsd: '-0.3200', feesUsd: '0.3200', closedAt: 50 };
      store.upsertPosition(p);
      const side = direction === 'long_aster' ? 'buy' : 'sell';
      const entry = { clientOrderId: 'wk-c-entry-reprice', exchangeOrderId: 'open', mode: 'live' as const, role: 'catch' as const,
        symbol: p.symbol, side: side as 'buy'|'sell', tier: 1, price: '100', qty: '4', filledQty: '4', accountedQty: '4',
        accountedNotional: '400', avgPrice: '100', reportAt: 20, accountedAt: 20,
        anchorPrice: '100', targetBps: 50, status: 'filled' as const, positionId: p.id, createdAt: 1, updatedAt: 20, closedAt: 20 };
      store.upsertOrder(entry);
      store.upsertOrder({ ...entry, clientOrderId: 'wk-u-original', exchangeOrderId: 'exit', role: 'unwind', orderType: 'GTX', side: side === 'buy' ? 'sell' : 'buy' });
      let changed = 0, sends = 0, halted = 0;
      const h = new WickHedger({ store, feed: new BinanceBookFeed(), binance: makeFakeBinanceConnector({ place: async () => { sends++; throw Error('unexpected'); } }),
        binanceBinding: BINDING, getRules: () => SAMPLE_RULES, onHaltRequired: () => { halted++; }, onAlert: () => {}, onPositionRepriced: () => { changed++; } });
      for (const [avg,at] of [['101',40],['100',20],['101',40]] as const) {
        await h.handleAsterFill({ ...entry, side, avgPrice: avg, tradeTime: at, receivedAt: at, reportAt: at }, DEFAULT_WICK_CONFIG, sig);
      }
      const result = store.getPosition(p.id)!;
      const net = direction === 'long_aster' ? '-4.3200' : '3.6800';
      assert.deepEqual([result.status,result.closedAt,result.asterNotional,result.feesUsd,result.netPnlUsd,changed,sends,halted],
        ['closed',50,'404','0.3200',net,1,0,0]);
      const stats = store.dailyClosedStats(0,'live');
      assert.deepEqual([stats.total,stats.netPnlUsd,stats.consecutiveLosses], [1,Number(net),direction === 'long_aster' ? 1 : 0]);
    } finally { store.close(); cleanDir(dir); }
  }
});

test('#147 满规模扫描、动量全网撤单、断流与补查：确定性队列和实际 SQLite 写入', async t => {
  for (const size of [35, 50]) {
    const dir = tempDir();
    const symbols = Array.from({ length: size }, (_, i) => `COIN${i}USDT`);
    const clockStart = 100_000;
    let clock = clockStart;
    let queueDepth = 0, peakQueue = 0, quoteWrites = 0, sqliteMs = 0;
    let serial = Promise.resolve(), burstAt = 0, hostBurstAt = 0;
    const terminalAt = new Set<string>();
    const hostLatencies: number[] = [];
    const latencies: number[] = [];
    let fillSeenAt = 0, hostFillAt = 0, hedgeCompletedMs: number | null = null, hostHedgeMs: number | null = null;
    const attempts = new Map<string, number>();
    const counts: Record<string, number> = {};
    const orders = new Map<string, LimitOrderReport>();
    const failedIds = new Set<string>();
    let firstFill = '', unknown = '', timedOut = '';
    let recover = false;
    const count = (name: string) => { counts[name] = (counts[name] ?? 0) + 1; };
    // One signer with 2 ms service per original HTTP attempt. Concurrent callers queue on the same clock.
    function signed<T>(action: string, call: () => T): Promise<T> {
      count(action);
      peakQueue = Math.max(peakQueue, ++queueDepth);
      const response = serial.then(() => { clock += 2; return call(); }).finally(() => { queueDepth--; });
      serial = response.then(() => {}, () => {});
      return response;
    }
    const book = { bids: [['99.99', '2000']] as [string, string][], asks: [['100.01', '2000']] as [string, string][] };
    const aster = makeFakeAsterApi({
      allLimitRules: async () => { count('catalog'); return symbols.map(symbol => ({
        symbol, baseAsset: symbol.slice(0, -4), status: 'TRADING', contractType: 'PERPETUAL', underlyingType: 'COIN',
        tickSize: '0.01', minPrice: '0.01', maxPrice: '99999', quantityStep: '1', minQuantity: '1', maxQuantity: '1000000',
        minNotional: '5', quoteAsset: 'USDT', tradable: true, supportsGtx: true, supportsHidden: false,
        percentPriceUp: '1.1', percentPriceDown: '0.9',
      })); },
      tickers24h: async () => { count('tickers'); return symbols.map(symbol => ({ symbol, lastPrice: '100', quoteVolume: '10000000', count: 10000 })); },
      premiumIndex: async () => { count('premium'); return symbols.map(symbol => ({
        symbol, markPrice: '100', indexPrice: '100', lastFundingRate: '0', nextFundingTime: clock + 3_600_000,
      })); },
      depth: async symbol => { count('depth'); return { ...book, symbol, lastUpdateId: 1, venueTime: clock, receivedAt: clock }; },
      placeLimit: async (_a, req, opts) => signed('place', () => {
        opts.beforeSend();
        const r: LimitOrderReport = { clientOrderId: req.clientOrderId, orderId: req.clientOrderId, symbol: req.symbol, side: req.side, positionSide: 'BOTH',
          price: req.price, quantity: req.quantity, averagePrice: null, filledQuantity: '0', status: 'new', updateTime: clock };
        orders.set(req.clientOrderId, r);
        return r;
      }),
      cancelOrder: async (_a, _s, cid, opts) => signed('cancel', () => {
        opts.beforeSend();
        const n = (attempts.get(cid) ?? 0) + 1;
        attempts.set(cid, n);
        if (!firstFill) firstFill = cid;
        else if (!unknown && cid !== firstFill) unknown = cid;
        else if (!timedOut && cid !== firstFill && cid !== unknown) timedOut = cid;
        if (!recover && cid === unknown) { failedIds.add(cid); throw new Error('HTTP 429'); }
        if (!recover && cid === timedOut) { failedIds.add(cid); throw new Error('ETIMEDOUT'); }
        const prev = orders.get(cid)!;
        const r: LimitOrderReport = { ...prev, status: 'canceled', filledQuantity: cid === firstFill ? '1' : '0',
          averagePrice: cid === firstFill ? '99' : null, updateTime: clock };
        if (cid === firstFill && !fillSeenAt) { fillSeenAt = clock; hostFillAt = performance.now(); }
        orders.set(cid, r);
        return r;
      }),
      queryOrder: async (_a, _s, cid) => signed('query', () => recover ? orders.get(cid) ?? null : null),
    });
    const binFetch: typeof fetch = async input => {
      const url = String(input);
      if (url.includes('exchangeInfo')) count('binCatalog');
      if (url.includes('ticker/24hr')) count('binTickers');
      if (url.includes('premiumIndex')) count('binPremium');
      if (url.includes('exchangeInfo')) return Response.json({ symbols: symbols.map(symbol => ({
        symbol, baseAsset: symbol.slice(0, -4), status: 'TRADING', contractType: 'PERPETUAL', underlyingType: 'COIN', underlyingSubType: [],
        quoteAsset: 'USDT', marginAsset: 'USDT', filters: [
          { filterType: 'PRICE_FILTER', tickSize: '0.01' }, { filterType: 'LOT_SIZE', stepSize: '1', minQty: '1', maxQty: '1000000' },
          { filterType: 'MARKET_LOT_SIZE', stepSize: '1', minQty: '1', maxQty: '1000000' }, { filterType: 'MIN_NOTIONAL', notional: '5' },
        ],
      })) });
      if (url.includes('ticker/24hr')) return Response.json(symbols.map(symbol => ({ symbol, lastPrice: '100', quoteVolume: '50000000' })));
      if (url.includes('premiumIndex')) return Response.json(symbols.map(symbol => ({ symbol, markPrice: '100', lastFundingRate: '0', nextFundingTime: clock + 3_600_000 })));
      if (url.includes('/depth')) { count('binDepth'); return Response.json(book); }
      throw new Error('unexpected fixture URL');
    };
    const sig = new AbortController().signal;
    const store = openWickStore(dir, () => clock);
    const wsEvents = new Map<string, (event: unknown) => void>();
    const feed = new BinanceBookFeed({ now: () => clock, monoNow: () => clock,
      wsFactory: () => ({ readyState: 1, addEventListener: (type, fn) => { wsEvents.set(type, fn); },
        removeEventListener: type => { wsEvents.delete(type); }, close: () => {} }),
    });
    const config: WickConfig = {
      ...DEFAULT_WICK_CONFIG,
      maxSymbols: size,
      tierA: { bps: 80, notionalUsd: 2_000, maxSymbolSideUsd: 8_000 },
    };
    const loopDelay = monitorEventLoopDelay({ resolution: 1 });
    loopDelay.enable();
    await new Promise(resolve => setTimeout(resolve, 3));
    const cpuStart = process.cpuUsage();
    try {
      const savePosition = store.upsertPosition.bind(store);
      store.upsertPosition = pos => {
        savePosition(pos);
        if (hedgeCompletedMs === null && fillSeenAt && pos.binanceQty === '1') {
          hedgeCompletedMs = clock - fillSeenAt;
          hostHedgeMs = Math.round(performance.now() - hostFillAt);
        }
      };
      const upsert = store.upsertOrder.bind(store);
      store.upsertOrder = order => {
        const at = performance.now(); upsert(order); sqliteMs += performance.now() - at; quoteWrites++;
        if (burstAt && order.closedAt !== null && !terminalAt.has(order.clientOrderId)) {
          terminalAt.add(order.clientOrderId);
          latencies.push(clock - burstAt);
          hostLatencies.push(performance.now() - hostBurstAt);
        }
      };
      const scan = new UniverseScanner({ aster, fetchImpl: binFetch, l205Check: async () => ({ blocked: new Map() }), now: () => clock });
      const universe = (await scan.scan(config, new Map(), sig)).active;
      assert.equal(universe.length, size);
      feed.setSymbols(symbols);
      feed.start();
      wsEvents.get('open')!({});
      assert.equal(feed.health().connected, true);
      const hedgeTasks: Promise<unknown>[] = [];
      const binance = makeFakeBinanceConnector();
      const balance = binance.accountBalance!.bind(binance);
      binance.accountBalance = (...args) => { count('binAccount'); return balance(...args); };
      const hedger = new WickHedger({ binance: { ...binance,
        quote: async symbol => ({ venue: 'binance', symbol, bid: '96.99', ask: '97.01', receivedAt: clock, sourceTime: clock, connectionGeneration: 1, sequence: 1, complete: true }),
        place: async (_b, req, opts) => {
          opts.beforeSend(); count('binHedge');
          return { clientOrderId: req.clientOrderId, remoteId: req.clientOrderId, symbol: req.symbol, side: req.side, quantity: req.quantity,
            filledQuantity: req.quantity, averagePrice: '100', status: 'filled', terminal: true, updatedAt: clock };
        },
      }, binanceBinding: BINDING, feed, store, getRules: () => SAMPLE_RULES, onAlert: () => {}, onHaltRequired: reason => assert.fail(reason) });
      const quoter = new WickQuoter({ asterAccountId: 'offline', aster, feed, store, now: () => clock,
        onFill: f => { hedgeTasks.push(hedger.handleAsterFill(f, config, sig)); } });
      const reconcile = (canOpenNew: boolean) => quoter.reconcileAll({ universe, config, mode: 'live', blockedSymbols: new Set(), canOpenNew, signal: sig });
      for (const symbol of symbols) feed.ingestPayload({ s: symbol, b: '99.99', a: '100.01', T: clock });
      await reconcile(true);
      assert.equal(quoter.activeOrderCount(), size * 2);
      // A scheduled rescan overlaps a whole-market 3% move and the stop sweep. No new source ticks after this burst.
      clock += config.scanIntervalSec * 1000;
      burstAt = clock; hostBurstAt = performance.now();
      const rescan = scan.scan(config, quoter.getEmaBasisMap(), sig);
      for (const symbol of symbols) {
        feed.ingestPayload({ s: symbol, b: '96.99', a: '97.01', T: clock });
        quoter.handleBookTick(feed.getBook(symbol)!, { ...feed.getMomentum(symbol), change1sBps: -300 }, config, 'live', true, sig);
      }
      wsEvents.get('close')!({});
      assert.equal(feed.health().outageCount, 1);
      await Promise.all([rescan, quoter.cancelAll('live', sig)]);
      // Failures remain addressable, and a stale book cannot place any replacement.
      assert.deepEqual(new Set(store.listActiveOrders('live').map(o => o.clientOrderId)), failedIds);
      assert.equal(failedIds.size, 2);
      clock += config.bookFreshnessMs + 3_000;
      await reconcile(true);
      assert.equal(counts.place, size * 2);
      recover = true;
      await quoter.reconcileStuckSlots(new Map(), sig);
      await quoter.cancelAll('live', sig);
      await Promise.all(hedgeTasks);
      assert.equal(quoter.activeOrderCount(), 0);
      assert.equal(store.listActiveOrders('live').length, 0);
      assert.deepEqual([counts.binAccount, counts.binHedge], [1,1]);
      assert.notEqual(hedgeCompletedMs, null);
      assert.deepEqual([counts.binCatalog, counts.binTickers, counts.binPremium], [2, 2, 2]);
      assert.equal(store.listActivePositions('live')[0]?.binanceQty, '1');
      assert.equal(queueDepth, 0);
      assert.equal(counts.place, size * 2);
      const sorted = latencies.sort((a, b) => a - b);
      const pct = (p: number) => sorted[Math.ceil(p * sorted.length) - 1]!;
      hostLatencies.sort((a, b) => a - b);
      const hostPct = (p: number) => Math.round(hostLatencies[Math.ceil(p * hostLatencies.length) - 1]!);
      const actual = { p50: pct(.5), p95: pct(.95), p99: pct(.99), max: sorted.at(-1), peakQueue, counts };
      // At most two requests per symbol per sweep, plus retries of the two faulted originals.
      assert.equal(sorted.length, size * 2);
      assert.ok(counts.cancel <= size * 2 + 8 && peakQueue <= size * 2);
      // Exclude the 2 intentionally faulted orders that cross the stale-book sleep window (+18s).
      assert.ok(sorted.at(-3)! <= (size * 2 + 6) * 2);
      assert.equal(counts.depth, size * 2);
      await new Promise(resolve => setTimeout(resolve, 3));
      const cpu = process.cpuUsage(cpuStart);
      const weight = counts.place + counts.cancel + counts.query + 2 * counts.depth + counts.catalog + 40 * counts.tickers + 10 * counts.premium;
      t.diagnostic(JSON.stringify({ size, ...actual, asterWeight: weight, sqliteOrderWrites: quoteWrites, sqliteOrderWriteMs: Math.round(sqliteMs),
        hedgeCompletedMs, hostHedgeMs, hostMs: [hostPct(.5), hostPct(.95), hostPct(.99), hostPct(1)], cpuMs: Math.round((cpu.user + cpu.system) / 1000), eventLoopMaxMs: Math.round(loopDelay.max / 1e6) }));
    } finally { feed.stop(); loopDelay.disable(); store.close(); cleanDir(dir); }
  }
});

test('均衡扩容与单档精简：C 档门禁与禁用、旧三档库兼容、动态基差失联闭环、扫描时序与杠杆退避', async () => {
  // 1. Validation bounds: A/B notionalUsd === 0 rejected, C notionalUsd === 0 allowed,
  //    0 < notionalUsd < 20 rejected, maxSymbols 80 ok / 81 fail, strict reject on saveConfig partial patch shrink >= tierC.bps
  const cfg80 = normalizeWickConfig({ ...DEFAULT_WICK_CONFIG, maxSymbols: 80 });
  assert.equal(cfg80.maxSymbols, 80);
  assert.equal(cfg80.tierA.notionalUsd, 1_500);
  assert.equal(cfg80.tierC.notionalUsd, 300);
  const cfgNoTierC = normalizeWickConfig({
    ...DEFAULT_WICK_CONFIG,
    tierC: { ...DEFAULT_WICK_CONFIG.tierC, notionalUsd: 0 },
  });
  assert.equal(cfgNoTierC.tierC.notionalUsd, 0);
  assert.throws(() => normalizeWickConfig({ ...DEFAULT_WICK_CONFIG, maxSymbols: 81 }), /maxSymbols/);
  assert.throws(() => normalizeWickConfig({
    ...DEFAULT_WICK_CONFIG,
    tierA: { bps: 60, notionalUsd: 0, maxSymbolSideUsd: 3_000 },
  }), /20/);
  assert.throws(() => normalizeWickConfig({
    ...DEFAULT_WICK_CONFIG,
    tierB: { bps: 80, notionalUsd: 10, maxSymbolSideUsd: 1_500 },
  }), /20/);
  assert.throws(() => normalizeWickConfig({
    ...DEFAULT_WICK_CONFIG,
    shrinkTriggerBps: 50,
    tierC: { bps: 50, notionalUsd: 300, maxSymbolSideUsd: 600 },
  }), /A\/B\/C 档/);
  // Normal saveConfig partial patch omitting tierC MUST reject shrinkTriggerBps >= tierC.bps (never silently auto-lift!)
  assert.throws(() => normalizeWickConfig({
    tierA: { bps: 110, notionalUsd: 1_500, maxSymbolSideUsd: 3_000 },
    tierB: { bps: 120, notionalUsd: 600, maxSymbolSideUsd: 1_500 },
    shrinkTriggerBps: 100,
  }, DEFAULT_WICK_CONFIG), /A\/B\/C 档/);

  // 2. Legacy 3-level DB row without tierC* fields loads cleanly, maps levels[0] to single-level, ignores levels[1..2],
  //    keeps Tier C DISABLED (0), and handles extreme shrinkTriggerBps=100 without crashing startup load
  const legacyDir = tempDir();
  try {
    const store = openWickStore(legacyDir);
    const legacyJson = {
      ...DEFAULT_WICK_CONFIG,
      maxSymbols: 35,
      minAsterVol24hUsd: 300_000,
      leverage: 3,
      shrinkTriggerBps: 100,
      tierA: { levels: [{ bps: 110, notionalUsd: 2_000 }, { bps: 160, notionalUsd: 3_000 }, { bps: 240, notionalUsd: 3_000 }], maxSymbolSideUsd: 8_000 },
      tierB: { levels: [{ bps: 120, notionalUsd: 800 }, { bps: 220, notionalUsd: 1_200 }, { bps: 350, notionalUsd: 1_500 }], maxSymbolSideUsd: 3_500 },
    } as Record<string, unknown>;
    delete legacyJson.tierC;
    delete legacyJson.tierCMinDepth50BpsUsd;
    delete legacyJson.tierCMaxSlip500Bps;
    store.db.prepare('UPDATE wick_config SET json = ? WHERE id = 1').run(JSON.stringify(legacyJson));
    const loaded = store.getConfig().config;
    assert.equal(loaded.maxSymbols, 35);
    assert.equal(loaded.minAsterVol24hUsd, 300_000);
    assert.equal(loaded.leverage, 3);
    assert.deepEqual(loaded.tierA, { bps: 110, notionalUsd: 2_000, maxSymbolSideUsd: 8_000 });
    assert.deepEqual(loaded.tierB, { bps: 120, notionalUsd: 800, maxSymbolSideUsd: 3_500 });
    assert.equal(loaded.tierCMinDepth50BpsUsd, DEFAULT_WICK_CONFIG.tierCMinDepth50BpsUsd);
    assert.equal(loaded.tierC.notionalUsd, 0, '旧库升级须默认禁用 C 档，避免存量实盘静默扩至薄深度小币');
    assert.equal(loaded.tierC.bps, 110, '旧库极端 shrinkTriggerBps=100 缺 tierC 时须自动抬高默认 tierC.bps 避免冷启动崩溃');
    store.close();
  } finally {
    cleanDir(legacyDir);
  }

  // 3. Frontend preset parity: applyBalancedL1Preset on legacy draft matches DEFAULT_WICK_CONFIG & preserves custom lists/risk caps
  const legacyCfg: WickConfig = {
    ...DEFAULT_WICK_CONFIG,
    maxSymbols: 35,
    minAsterVol24hUsd: 300_000,
    minBinanceVol24hUsd: 10_000_000,
    shrinkTriggerBps: 75,
    leverage: 3,
    momentum1sBps: 30,
    momentumCooldownSec: 15,
    dailyLossLimitUsd: 888,
    minAsterFreeMarginRatio: 0.42,
    allowlist: ['ALGOUSDT'],
    denylist: ['BULLAUSDT'],
    tierA: { bps: 80, notionalUsd: 2_000, maxSymbolSideUsd: 8_000 },
    tierB: { bps: 120, notionalUsd: 800, maxSymbolSideUsd: 3_500 },
    tierC: { bps: 100, notionalUsd: 0, maxSymbolSideUsd: 600 },
  };
  const presetDraft = applyBalancedL1Preset(configToDraft(legacyCfg));
  const presetValidated = validateDraft(presetDraft, legacyCfg);
  assert.equal(presetValidated.ok, true);
  if (presetValidated.ok) {
    assert.equal(presetValidated.config.maxSymbols, DEFAULT_WICK_CONFIG.maxSymbols);
    assert.equal(presetValidated.config.minAsterVol24hUsd, DEFAULT_WICK_CONFIG.minAsterVol24hUsd);
    assert.equal(presetValidated.config.minBinanceVol24hUsd, DEFAULT_WICK_CONFIG.minBinanceVol24hUsd);
    assert.equal(presetValidated.config.shrinkTriggerBps, 25);
    assert.deepEqual(presetValidated.config.tierA, DEFAULT_WICK_CONFIG.tierA);
    assert.deepEqual(presetValidated.config.tierB, DEFAULT_WICK_CONFIG.tierB);
    assert.deepEqual(presetValidated.config.tierC, DEFAULT_WICK_CONFIG.tierC);
    assert.equal(presetValidated.config.leverage, DEFAULT_WICK_CONFIG.leverage);
    assert.equal(presetValidated.config.momentum1sBps, DEFAULT_WICK_CONFIG.momentum1sBps);
    assert.equal(presetValidated.config.momentumCooldownSec, DEFAULT_WICK_CONFIG.momentumCooldownSec);
    assert.equal(presetValidated.config.dailyLossLimitUsd, 888);
    assert.equal(presetValidated.config.minAsterFreeMarginRatio, 0.42);
    assert.deepEqual(presetValidated.config.allowlist, ['ALGOUSDT']);
    assert.deepEqual(presetValidated.config.denylist, ['BULLAUSDT']);
    assert.doesNotThrow(() => normalizeWickConfig(presetValidated.config));
  }
  assert.equal(validateDraft({ ...presetDraft, tierAUsd: '0' }, legacyCfg).ok, false);
  assert.equal(validateDraft({ ...presetDraft, tierCUsd: '0' }, legacyCfg).ok, true);
  assert.equal(validateDraft({ ...presetDraft, tierAUsd: '15' }, legacyCfg).ok, false);
  assert.equal(validateDraft({ ...presetDraft, maxSymbols: '80' }, legacyCfg).ok, true);
  assert.equal(validateDraft({ ...presetDraft, maxSymbols: '81' }, legacyCfg).ok, false);

  // 4. Scanner: Tier C slip500Bps gate, Tier C disabled skips C coins, post-probe scannedAt prevents pre-probe override, and L205 excluded entries are never truncated
  const thinTopMetrics = computeDepthMetrics(
    [['0.9960', '2000'], ['0.9955', '2500']],
    [['1.0040', '2000'], ['1.0045', '2500']],
  )!;
  assert.ok(thinTopMetrics.minDepth50Usd >= 3_000);
  assert.ok(thinTopMetrics.slip500Bps > 15, '宽点差薄盘口 500U 滑点应大于 15bps');

  {
    let scanClock = 1_700_000_000_000;
    const extraSymbols = Array.from({ length: 125 }, (_, i) => `VOL${i}USDT`);
    const allSyms = [...extraSymbols, 'HEIUSDT', 'L205ZUSDT'];
    const asterScan = makeFakeAsterApi({
      allLimitRules: async (): Promise<AsterContractSummary[]> => allSyms.map(symbol => ({
        symbol, baseAsset: symbol.slice(0, -4), quoteAsset: 'USDT', status: 'TRADING',
        contractType: 'PERPETUAL', underlyingType: 'COIN',
        tickSize: '0.0001', minPrice: '0.0001', maxPrice: '100000',
        quantityStep: '1', minQuantity: '1', maxQuantity: '1000000', minNotional: '5',
        percentPriceUp: '1.15', percentPriceDown: '0.85', tradable: true, supportsGtx: true, supportsHidden: false,
      })),
      tickers24h: async (): Promise<AsterTicker24h[]> => allSyms.map(symbol => ({
        symbol,
        lastPrice: '1.0000',
        quoteVolume: symbol === 'HEIUSDT' ? '200000' : '1000',
        count: symbol === 'HEIUSDT' ? 500 : 100,
      })),
      premiumIndex: async (): Promise<AsterPremiumIndex[]> => allSyms.map(symbol => ({
        symbol, markPrice: '1.0000', indexPrice: '1.0000', lastFundingRate: '0.0001', nextFundingTime: scanClock + 3_600_000,
      })),
      depth: async (symbol): Promise<AsterDepth> => {
        // Simulate slow depth probe advancing clock by 15s (so mid-probe samples have t < scannedAt!)
        scanClock += 15_000;
        if (symbol === 'HEIUSDT') {
          // Aster mid = 1.0040 vs Binance 1.0000 -> +40bps (>30bps basisPaused)
          return { symbol, bids: [['1.0039', '4000']], asks: [['1.0041', '4000']], lastUpdateId: 1, venueTime: scanClock, receivedAt: scanClock };
        }
        return { symbol, bids: [['0.9999', '4000']], asks: [['1.0001', '4000']], lastUpdateId: 1, venueTime: scanClock, receivedAt: scanClock };
      },
    });
    const binFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('exchangeInfo')) {
        return new Response(JSON.stringify({
          symbols: allSyms.map(symbol => ({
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
        return new Response(JSON.stringify(allSyms.map(symbol => ({
          symbol, lastPrice: '1.0000', quoteVolume: symbol === 'HEIUSDT' ? '6000000' : '1000',
        }))));
      }
      if (url.includes('premiumIndex')) {
        return new Response(JSON.stringify(allSyms.map(symbol => ({
          symbol, markPrice: '1.0000', lastFundingRate: '0.0001', nextFundingTime: scanClock + 3_600_000,
        }))));
      }
      // depth ($4,500 depth within 50bps -> Tier C only)
      return new Response(JSON.stringify({ bids: [['0.9999', '4500']], asks: [['1.0001', '4500']] }));
    };
    const scanner = new UniverseScanner({
      aster: asterScan,
      fetchImpl: binFetch,
      l205Check: async () => ({ blocked: new Map([['L205ZUSDT', '外部持仓占用']]) }),
      now: () => scanClock,
    });
    const sig = new AbortController().signal;
    const snapEnabled = await scanner.scan(DEFAULT_WICK_CONFIG, new Map(), sig);
    assert.equal(snapEnabled.active.length, 1);
    assert.equal(snapEnabled.active[0]!.symbol, 'HEIUSDT');
    assert.equal(snapEnabled.active[0]!.tier, 'C');
    assert.equal(snapEnabled.active[0]!.basisPaused, true);
    assert.equal(snapEnabled.scannedAt, 1_700_000_015_000, 'scannedAt 须在深度探测完成后取值，防止探测前/中样本覆盖 basisPaused');
    assert.equal(snapEnabled.excluded[0]!.symbol, 'L205ZUSDT', 'L205 隔离记录须优先保留在 excluded 顶部不被 120 条截断');
    assert.equal(snapEnabled.excluded[0]!.category, 'l205');

    // When Tier C is disabled (L1 = 0), HEIUSDT ($4,500 depth) must NOT enter active pool
    const snapDisabled = await scanner.scan(cfgNoTierC, new Map(), sig);
    assert.equal(snapDisabled.active.length, 0);
    assert.ok(snapDisabled.excluded.some(e => e.symbol === 'HEIUSDT' && e.reason.includes('C 档已禁用')));
  }

  // 5. Quoter: switching 3-tier -> L1-only auto-cancels T2/T3; Tier C uses tierC profile;
  //    dynamic basisPaused is FAIL-CLOSED with symmetric hysteresis, ignores pre-probe samples, exposes fresh liveBasisBps,
  //    and live uncertain cancel preserves sideNotionalAccum & Phase A discipline
  const qDir = tempDir();
  try {
    let clock = 1_700_000_000_000;
    let mono = 10_000;
    const sig = new AbortController().signal;
    const store = openWickStore(qDir, () => clock);
    const feed = new BinanceBookFeed({ now: () => clock, monoNow: () => mono });
    feed.setSymbols(['ALGOUSDT', 'HEIUSDT']);
    const quoter = new WickQuoter({
      asterAccountId: '0x0000000000000000000000000000000000000014',
      aster: makeFakeAsterApi(),
      feed,
      store,
      onFill: () => undefined,
      now: () => clock,
    });
    feed.ingestPayload({ s: 'ALGOUSDT', b: '0.1999', B: '1000', a: '0.2001', A: '1000', T: clock });
    feed.ingestPayload({ s: 'HEIUSDT', b: '0.9999', B: '1000', a: '1.0001', A: '1000', T: clock });

    const tierCEntry: UniverseSymbolEntry = {
      ...SAMPLE_UNIVERSE_ENTRY,
      symbol: 'HEIUSDT',
      baseAsset: 'HEI',
      tier: 'C',
      basisPaused: true,
      rules: { ...SAMPLE_RULES, symbol: 'HEIUSDT', baseAsset: 'HEI' },
    };

    // Mid-probe calm samples collected at t+1s and t+11s before post-probe scanAt = t+15s MUST NOT unpause HEIUSDT
    clock += 1_000; mono += 1_000;
    quoter.observeAsterMid('HEIUSDT', '1.0002', '1.0000');
    clock += 10_000; mono += 10_000;
    quoter.observeAsterMid('HEIUSDT', '1.0002', '1.0000');
    clock += 4_000; mono += 4_000;
    const postProbeScanAt = clock;
    assert.equal(quoter.isBasisPaused(tierCEntry, DEFAULT_WICK_CONFIG, postProbeScanAt), true, '探测前/中样本绝不可解除探测后 basisPaused');
    assert.equal(quoter.getFreshLiveBasisBps('HEIUSDT', postProbeScanAt), null);

    // Place 2 single-level slots on ALGOUSDT; HEIUSDT is scan-paused so 0 slots
    feed.ingestPayload({ s: 'ALGOUSDT', b: '0.1999', B: '1000', a: '0.2001', A: '1000', T: clock });
    feed.ingestPayload({ s: 'HEIUSDT', b: '0.9999', B: '1000', a: '1.0001', A: '1000', T: clock });
    await quoter.reconcileAll({
      universe: [SAMPLE_UNIVERSE_ENTRY, tierCEntry],
      universeScannedAt: postProbeScanAt,
      config: DEFAULT_WICK_CONFIG,
      mode: 'shadow',
      canOpenNew: true,
      blockedSymbols: new Set(),
      signal: sig,
    });
    const algoL1 = quoter.listSlotSummaries().filter(s => s.symbol === 'ALGOUSDT');
    assert.equal(algoL1.length, 2);
    assert.ok(algoL1.every(s => s.tier === 1));
    assert.equal(quoter.listSlotSummaries().filter(s => s.symbol === 'HEIUSDT').length, 0);

    // Dynamic basisPaused unpause for HEIUSDT: 1 calm sample at +10s stays paused; 2nd calm sample at +20s unpauses & quotes Tier C (100 bps, $300)!
    const scanAt = postProbeScanAt;
    clock += 10_000; mono += 10_000;
    feed.ingestPayload({ s: 'HEIUSDT', b: '0.9999', B: '1000', a: '1.0001', A: '1000', T: clock });
    quoter.observeAsterMid('HEIUSDT', '1.0005', '1.0000'); // +5 bps calm #1
    assert.equal(quoter.isBasisPaused(tierCEntry, DEFAULT_WICK_CONFIG, scanAt), true);
    assert.equal(quoter.getFreshLiveBasisBps('HEIUSDT', scanAt), 5);

    clock += 10_000; mono += 10_000;
    feed.ingestPayload({ s: 'HEIUSDT', b: '0.9999', B: '1000', a: '1.0001', A: '1000', T: clock });
    quoter.observeAsterMid('HEIUSDT', '1.0004', '1.0000'); // +4 bps calm #2 -> unpause!
    assert.equal(quoter.isBasisPaused(tierCEntry, DEFAULT_WICK_CONFIG, scanAt), false);
    assert.equal(quoter.getFreshLiveBasisBps('HEIUSDT', scanAt), 4);
    await quoter.reconcileAll({
      universe: [SAMPLE_UNIVERSE_ENTRY, tierCEntry],
      universeScannedAt: scanAt,
      config: DEFAULT_WICK_CONFIG,
      mode: 'shadow',
      canOpenNew: true,
      blockedSymbols: new Set(),
      signal: sig,
    });
    const heiSlots = quoter.listSlotSummaries().filter(s => s.symbol === 'HEIUSDT');
    assert.equal(heiSlots.length, 2);
    assert.ok(heiSlots.every(s => s.tier === 1 && s.targetBps === 100));

    // Dynamic basisPaused protection on active ALGOUSDT: 2 wide samples do NOT pause; 3rd consecutive wide sample latches dynamic pause!
    clock += 10_000; mono += 10_000;
    quoter.observeAsterMid('ALGOUSDT', '0.2010', '0.2000'); // +50 bps #1
    assert.equal(quoter.isBasisPaused(SAMPLE_UNIVERSE_ENTRY, DEFAULT_WICK_CONFIG, scanAt), false);
    clock += 10_000; mono += 10_000;
    quoter.observeAsterMid('ALGOUSDT', '0.2010', '0.2000'); // +50 bps #2
    assert.equal(quoter.isBasisPaused(SAMPLE_UNIVERSE_ENTRY, DEFAULT_WICK_CONFIG, scanAt), false);
    clock += 10_000; mono += 10_000;
    feed.ingestPayload({ s: 'ALGOUSDT', b: '0.1999', B: '1000', a: '0.2001', A: '1000', T: clock });
    quoter.observeAsterMid('ALGOUSDT', '0.2010', '0.2000'); // +50 bps #3 (>=20s sustained) -> latch dynamic pause!
    assert.equal(quoter.isBasisPaused(SAMPLE_UNIVERSE_ENTRY, DEFAULT_WICK_CONFIG, scanAt), true);
    await quoter.reconcileAll({
      universe: [SAMPLE_UNIVERSE_ENTRY, tierCEntry],
      universeScannedAt: scanAt,
      config: DEFAULT_WICK_CONFIG,
      mode: 'shadow',
      canOpenNew: true,
      blockedSymbols: new Set(),
      signal: sig,
    });
    assert.equal(quoter.listSlotSummaries().filter(s => s.symbol === 'ALGOUSDT').length, 0);

    // Symmetry & fail-closed checks on dynamically latched ALGOUSDT:
    // (a) Single sample at 29.9 bps (above 0.8 * 30 = 24 bps) must NOT unpause!
    clock += 10_000; mono += 10_000;
    quoter.observeAsterMid('ALGOUSDT', '0.200598', '0.2000'); // ~29.9 bps
    assert.equal(quoter.isBasisPaused(SAMPLE_UNIVERSE_ENTRY, DEFAULT_WICK_CONFIG, scanAt), true, '高于 0.8x 恢复迟滞线的样本绝不可解除动态暂停');
    // (b) TTL expiry (>120s silence) must remain FAIL-CLOSED (paused)!
    clock += 130_000; mono += 130_000;
    assert.equal(quoter.isBasisPaused(SAMPLE_UNIVERSE_ENTRY, DEFAULT_WICK_CONFIG, scanAt), true, '动态暂停样本过期后须保持 fail-closed 暂停');
    assert.equal(quoter.isBasisPaused(tierCEntry, DEFAULT_WICK_CONFIG, scanAt), true);
    assert.equal(quoter.getFreshLiveBasisBps('ALGOUSDT', scanAt), null);
    // (c) 2 consecutive fresh calm samples (<= 24 bps) clear the dynamic pause latch!
    clock += 10_000; mono += 10_000;
    quoter.observeAsterMid('ALGOUSDT', '0.2002', '0.2000'); // +10 bps calm #1
    assert.equal(quoter.isBasisPaused(SAMPLE_UNIVERSE_ENTRY, DEFAULT_WICK_CONFIG, scanAt), true);
    clock += 10_000; mono += 10_000;
    quoter.observeAsterMid('ALGOUSDT', '0.2002', '0.2000'); // +10 bps calm #2 -> resume!
    assert.equal(quoter.isBasisPaused(SAMPLE_UNIVERSE_ENTRY, DEFAULT_WICK_CONFIG, scanAt), false);
    // (d) New scan epoch supersedes any prior dynamic pause latch
    clock += 10_000; mono += 10_000;
    quoter.observeAsterMid('ALGOUSDT', '0.2010', '0.2000');
    clock += 10_000; mono += 10_000;
    quoter.observeAsterMid('ALGOUSDT', '0.2010', '0.2000');
    clock += 10_000; mono += 10_000;
    quoter.observeAsterMid('ALGOUSDT', '0.2010', '0.2000');
    assert.equal(quoter.isBasisPaused(SAMPLE_UNIVERSE_ENTRY, DEFAULT_WICK_CONFIG, scanAt), true);
    assert.equal(quoter.isBasisPaused(SAMPLE_UNIVERSE_ENTRY, DEFAULT_WICK_CONFIG, clock + 1), false);

    // Live mode: uncertain cancel (awaitingCancelTerminal) on a trimmed symbol counts against total live margin budget (L091)
    let failCancel = false;
    let livePlaced = 0;
    const liveAster = makeFakeAsterApi({
      placeLimit: async (_acct, req, opts) => {
        opts.beforeSend();
        livePlaced++;
        return {
          clientOrderId: req.clientOrderId, orderId: `ex-${livePlaced}`, symbol: req.symbol,
          side: req.side, positionSide: 'BOTH', price: req.price, quantity: req.quantity,
          filledQuantity: '0', averagePrice: null, status: 'new', updateTime: clock,
        };
      },
      cancelOrder: async () => {
        if (failCancel) throw new Error('network timeout');
        return { missing: true as const };
      },
      queryOrder: async () => null,
    });
    const liveQuoter = new WickQuoter({
      asterAccountId: '0x0000000000000000000000000000000000000014',
      aster: liveAster,
      feed,
      store,
      onFill: () => undefined,
      now: () => clock,
    });
    const algoEntry: UniverseSymbolEntry = { ...SAMPLE_UNIVERSE_ENTRY, symbol: 'ALGOUSDT', tier: 'A', score: 100 };
    const dogeEntry: UniverseSymbolEntry = { ...SAMPLE_UNIVERSE_ENTRY, symbol: 'DOGEUSDT', baseAsset: 'DOGE', tier: 'A', score: 80, rules: { ...SAMPLE_RULES, symbol: 'DOGEUSDT', baseAsset: 'DOGE' } };
    feed.ingestPayload({ s: 'ALGOUSDT', b: '0.1999', B: '1000', a: '0.2001', A: '1000', T: clock });
    feed.ingestPayload({ s: 'DOGEUSDT', b: '0.1999', B: '1000', a: '0.2001', A: '1000', T: clock });
    const liveSingleCfg: WickConfig = {
      ...DEFAULT_WICK_CONFIG,
      tierA: { bps: 60, notionalUsd: 500, maxSymbolSideUsd: 1_000 },
    };
    await liveQuoter.reconcileAll({
      universe: [algoEntry, dogeEntry],
      universeScannedAt: clock,
      config: liveSingleCfg,
      mode: 'live',
      canOpenNew: true,
      blockedSymbols: new Set(),
      marginBudget: {
        enterBudgetUsd: 250,
        retainBudgetUsd: 250,
        allowNewPlaces: true,
        quoteMarginFactor: 1,
        effectiveLeverageOf: () => 5,
      },
      signal: sig,
    });
    assert.equal(liveQuoter.listSlotSummaries().length, 4); // ALGO ($100) + DOGE ($100) = $200 <= $250

    // Tighten budget so DOGE must be trimmed, while cancel fails (uncertain -> awaitingCancelTerminal).
    // Even if a new top symbol SUIUSDT appears with budget $220, DOGE's unreleased $100 MUST block SUIUSDT!
    failCancel = true;
    const suiEntry: UniverseSymbolEntry = { ...SAMPLE_UNIVERSE_ENTRY, symbol: 'SUIUSDT', baseAsset: 'SUI', tier: 'A', score: 120, rules: { ...SAMPLE_RULES, symbol: 'SUIUSDT', baseAsset: 'SUI' } };
    feed.ingestPayload({ s: 'SUIUSDT', b: '0.1999', B: '1000', a: '0.2001', A: '1000', T: clock });
    await liveQuoter.reconcileAll({
      universe: [algoEntry, dogeEntry],
      universeScannedAt: clock,
      config: liveSingleCfg,
      mode: 'live',
      canOpenNew: true,
      blockedSymbols: new Set(),
      marginBudget: {
        enterBudgetUsd: 120,
        retainBudgetUsd: 120,
        allowNewPlaces: false,
        quoteMarginFactor: 1,
        effectiveLeverageOf: () => 5,
      },
      signal: sig,
    });
    assert.equal(liveQuoter.listSlotSummaries().filter(s => s.symbol === 'DOGEUSDT' && s.status === 'canceling').length, 2);
    await liveQuoter.reconcileAll({
      universe: [suiEntry, algoEntry, dogeEntry],
      universeScannedAt: clock,
      config: liveSingleCfg,
      mode: 'live',
      canOpenNew: true,
      blockedSymbols: new Set(),
      marginBudget: {
        enterBudgetUsd: 220,
        retainBudgetUsd: 220,
        allowNewPlaces: true,
        quoteMarginFactor: 1,
        effectiveLeverageOf: () => 5,
      },
      signal: sig,
    });
    assert.equal(liveQuoter.listSlotSummaries().filter(s => s.symbol === 'SUIUSDT').length, 0, '未终结撤单保证金释放前绝不可抢跑加挂新币');

    feed.stop();
    store.close();
  } finally {
    cleanDir(qDir);
  }

  // 6. WickEngine: saveConfig scanner param / Tier C toggle resets lastScanAt immediately; ensureLeverages backs off failing coins without starving others
  const engDir = tempDir();
  try {
    let clock = 1_700_000_000_000;
    const syms = ['FAIL1USDT', 'FAIL2USDT', 'OK1USDT', 'OK2USDT', 'OK3USDT', 'OK4USDT'];
    const setLevCalls: string[] = [];
    let allRulesCount = 0;
    const asterApi = makeFakeAsterApi({
      allLimitRules: async (): Promise<AsterContractSummary[]> => {
        allRulesCount++;
        return syms.map(symbol => ({
          symbol, baseAsset: symbol.slice(0, -4), quoteAsset: 'USDT', status: 'TRADING',
          contractType: 'PERPETUAL', underlyingType: 'COIN',
          tickSize: '0.0001', minPrice: '0.0001', maxPrice: '100000',
          quantityStep: '1', minQuantity: '1', maxQuantity: '1000000', minNotional: '5',
          percentPriceUp: '1.15', percentPriceDown: '0.85', tradable: true, supportsGtx: true, supportsHidden: false,
        }));
      },
      tickers24h: async (): Promise<AsterTicker24h[]> => syms.map(symbol => ({ symbol, lastPrice: '1.0000', quoteVolume: '200000', count: 500 })),
      premiumIndex: async (): Promise<AsterPremiumIndex[]> => syms.map(symbol => ({ symbol, markPrice: '1.0000', indexPrice: '1.0000', lastFundingRate: '0.0001', nextFundingTime: clock + 3_600_000 })),
      depth: async (symbol): Promise<AsterDepth> => ({
        symbol, bids: [['0.9999', '50000']], asks: [['1.0001', '50000']], lastUpdateId: 1, venueTime: clock, receivedAt: clock,
      }),
      setLeverage: async (_acct, symbol, lev) => {
        setLevCalls.push(`${symbol}:${lev}`);
        if (symbol.startsWith('FAIL')) throw new Error('max leverage 3x exceeded');
        return { symbol, leverage: lev };
      },
    });
    const dummyWs = (): WsLike => ({
      readyState: 1,
      addEventListener() {},
      removeEventListener() {},
      send() {},
      close() {},
    });
    const engine = new WickEngine({
      dataDir: engDir,
      asterAccountName: 'aster-test',
      asterAccountId: '0x0000000000000000000000000000000000000014',
      binanceSource: 'dedicated',
      binanceBinding: BINDING,
      aster: asterApi,
      binance: makeFakeBinanceConnector(),
      l205Check: async () => ({ blocked: new Map() }),
      wsFactory: dummyWs,
      asterWsFactory: dummyWs,
      now: () => clock,
      log: () => undefined,
      allowAutoResume: false,
      fetchImpl: (async (input) => {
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
          return new Response(JSON.stringify(syms.map(symbol => ({ symbol, lastPrice: '1.0000', quoteVolume: '10000000' }))));
        }
        if (url.includes('premiumIndex')) {
          return new Response(JSON.stringify(syms.map(symbol => ({ symbol, markPrice: '1.0000', lastFundingRate: '0.0001', nextFundingTime: clock + 3_600_000 }))));
        }
        return new Response(JSON.stringify({ bids: [['0.9999', '50000']], asks: [['1.0001', '50000']] }));
      }) as typeof fetch,
    });
    const sig = new AbortController().signal;
    await engine.initialize(sig);
    const internal = engine as unknown as {
      status: string;
      mode: string;
      lastScanAt: number;
      universe: UniverseSnapshot;
      stepOnce: (signal: AbortSignal) => Promise<void>;
      refreshUniverse: (signal: AbortSignal) => Promise<void>;
    };
    await internal.refreshUniverse(sig);
    assert.equal(internal.universe.active.length, 6);
    assert.equal(allRulesCount, 1);
    assert.ok(internal.lastScanAt > 0);

    // saveConfig toggling Tier C L1 -> 0 must reset lastScanAt = 0 and trigger immediate rescan on next stepOnce
    const curState = engine.stateView();
    await engine.saveConfig({
      requestId: 'req-toggle-tierc',
      expectedRevision: curState.configRevision,
      config: {
        ...curState.config,
        tierC: { ...curState.config.tierC, notionalUsd: 0 },
      },
    }, 'sess-1');
    assert.equal(internal.lastScanAt, 0, '切换 C 档开关后须立即归零 lastScanAt 触发重扫');

    // ensureLeverages failure backoff: FAIL1/FAIL2 fail once (generic error = transient, 30s backoff, NO degrade), while OK1..OK4 succeed!
    internal.status = 'running';
    internal.mode = 'live';
    engine.feed.start();
    const feedAll = () => {
      for (const s of syms) engine.feed.ingestPayload({ s, b: '0.9999', B: '1000', a: '1.0001', A: '1000', T: clock });
    };
    feedAll();
    await internal.stepOnce(sig);
    await new Promise(r => setTimeout(r, 30));
    assert.equal(allRulesCount, 2, 'saveConfig 重置 lastScanAt 后须在下一拍立即重扫');
    clock += 1_000;
    feedAll();
    await internal.stepOnce(sig);
    await new Promise(r => setTimeout(r, 20));
    clock += 1_000;
    feedAll();
    await internal.stepOnce(sig);
    await new Promise(r => setTimeout(r, 20));

    assert.equal(setLevCalls.filter(c => c === 'FAIL1USDT:5').length, 1, '杠杆设置失败的标的须在退避期内不再重复冲击接口');
    assert.equal(setLevCalls.filter(c => c === 'FAIL2USDT:5').length, 1);
    assert.equal(setLevCalls.some(c => c.startsWith('FAIL1USDT:') && !c.endsWith(':5')), false, '非杠杆上限错误绝不可触发降档');
    for (const okSym of ['OK1USDT', 'OK2USDT', 'OK3USDT', 'OK4USDT']) {
      assert.ok(setLevCalls.includes(`${okSym}:5`), `${okSym} 不得被前面失败标的饿死`);
    }
    await engine.drain();
  } finally {
    cleanDir(engDir);
  }
});

test('保证金预算铺网、迟滞防抖动收缩、单/双边系数自校准、自适应杠杆降档与旧 T2 复活 fail-closed', async () => {
  // 1. Quoter: score-prioritized allocation without low-score jumping ahead + legacy tier=2 resurrection fail-closed
  const qDir = tempDir();
  try {
    let clock = 1_700_000_000_000;
    let seq = 0;
    const halts: string[] = [];
    const insufficientSymbols: string[] = [];
    let rejectWith2019 = false;
    const store = openWickStore(qDir, () => clock);
    const feed = new BinanceBookFeed({ now: () => clock, monoNow: () => clock });
    const placedMap = new Map<string, LimitOrderReport>();
    const aster = makeFakeAsterApi({
      placeLimit: async (_acct, req, opts) => {
        opts.beforeSend();
        if (rejectWith2019) throw new AsterOrderError('rejected', 'ASTER HTTP 400 错误码 -2019：Margin is insufficient.', -2019);
        seq++;
        const rep: LimitOrderReport = {
          clientOrderId: req.clientOrderId, orderId: `mb-${seq}`, symbol: req.symbol,
          side: req.side, positionSide: 'BOTH', price: req.price, quantity: req.quantity,
          filledQuantity: '0', averagePrice: null, status: 'new', updateTime: clock,
        };
        placedMap.set(req.clientOrderId, rep);
        return rep;
      },
      cancelOrder: async (_acct, _sym, clientOrderId) => {
        const cur = placedMap.get(clientOrderId);
        return cur ? { ...cur, status: 'canceled', updateTime: clock } : { missing: true as const };
      },
      placeBatchLimit: undefined,
      cancelAllOpenOrders: undefined,
    });
    const quoter = new WickQuoter({
      asterAccountId: '0x0000000000000000000000000000000000000014',
      aster,
      feed,
      store,
      onFill: () => undefined,
      onHaltRequired: reason => halts.push(reason),
      onInsufficientMargin: sym => insufficientSymbols.push(sym),
      now: () => clock,
    });
    const mkEntry = (symbol: string, tier: 'A' | 'B' | 'C', score: number): UniverseSymbolEntry => ({
      ...SAMPLE_UNIVERSE_ENTRY,
      symbol,
      baseAsset: symbol.slice(0, -4),
      tier,
      score,
      rules: { ...SAMPLE_RULES, symbol, baseAsset: symbol.slice(0, -4) },
    });
    // Score order: S1(A,$1500->150@10x), S2(A,$1500->150@10x), S3(A,$1500->150@10x), S4(C,$300->30@10x)
    // Budget = $360 -> fits S1 ($150) + S2 ($150) = $300; S3 ($150) does not fit -> stops immediately, S4 ($30) MUST NOT jump ahead!
    const entries = [mkEntry('S1USDT', 'A', 100), mkEntry('S2USDT', 'A', 90), mkEntry('S3USDT', 'A', 80), mkEntry('S4USDT', 'C', 10)];
    for (const e of entries) feed.ingestPayload({ s: e.symbol, b: '0.9999', B: '1000', a: '1.0001', A: '1000', T: clock });
    const sig = new AbortController().signal;
    await quoter.reconcileAll({
      universe: entries,
      universeScannedAt: clock,
      config: DEFAULT_WICK_CONFIG,
      mode: 'live',
      canOpenNew: true,
      blockedSymbols: new Set(),
      marginBudget: {
        enterBudgetUsd: 360,
        retainBudgetUsd: 400,
        allowNewPlaces: true,
        quoteMarginFactor: 1,
        effectiveLeverageOf: () => 10,
      },
      signal: sig,
    });
    const quotedSyms = new Set(quoter.listSlotSummaries().map(s => s.symbol));
    assert.deepEqual([...quotedSyms].sort(), ['S1USDT', 'S2USDT']);
    assert.equal(quoter.getSymbolBudgetState('S1USDT'), 'quoting');
    assert.equal(quoter.getSymbolBudgetState('S2USDT'), 'quoting');
    assert.equal(quoter.getSymbolBudgetState('S3USDT'), 'budget_skipped');
    assert.equal(quoter.getSymbolBudgetState('S4USDT'), 'budget_skipped', '低分小币不得绕过高分币抢跑占预算');
    assert.deepEqual(quoter.getBudgetStateCounts(), { skipped: 2, trimmed: 0 });

    // Hysteresis band: enterBudget=250 (<300), retainBudget=320 (>=300) -> S1 & S2 both RETAINED without cancel churn!
    await quoter.reconcileAll({
      universe: entries,
      universeScannedAt: clock,
      config: DEFAULT_WICK_CONFIG,
      mode: 'live',
      canOpenNew: true,
      blockedSymbols: new Set(),
      marginBudget: {
        enterBudgetUsd: 250,
        retainBudgetUsd: 320,
        allowNewPlaces: true,
        quoteMarginFactor: 1,
        effectiveLeverageOf: () => 10,
      },
      signal: sig,
    });
    assert.deepEqual([...new Set(quoter.listSlotSummaries().map(s => s.symbol))].sort(), ['S1USDT', 'S2USDT']);

    // Mild trim: retainBudget=200 -> S1 ($150) retained, S2 ($150) trimmed!
    clock += 100;
    let trimNotified = 0;
    await quoter.reconcileAll({
      universe: entries,
      universeScannedAt: clock,
      config: DEFAULT_WICK_CONFIG,
      mode: 'live',
      canOpenNew: true,
      blockedSymbols: new Set(),
      marginBudget: {
        enterBudgetUsd: 0,
        retainBudgetUsd: 200,
        allowNewPlaces: false,
        quoteMarginFactor: 1,
        effectiveLeverageOf: () => 10,
        onBudgetTrim: () => { trimNotified++; },
      },
      signal: sig,
    });
    assert.deepEqual([...new Set(quoter.listSlotSummaries().map(s => s.symbol))], ['S1USDT']);
    assert.equal(quoter.getSymbolBudgetState('S1USDT'), 'quoting');
    assert.equal(quoter.getSymbolBudgetState('S2USDT'), 'budget_trimmed');
    assert.equal(trimNotified, 1);

    // -2019 rejection triggers onInsufficientMargin callback
    rejectWith2019 = true;
    await quoter.reconcileAll({
      universe: [entries[0]!, entries[1]!],
      universeScannedAt: clock,
      config: DEFAULT_WICK_CONFIG,
      mode: 'live',
      canOpenNew: true,
      blockedSymbols: new Set(),
      marginBudget: {
        enterBudgetUsd: 500,
        retainBudgetUsd: 550,
        allowNewPlaces: true,
        quoteMarginFactor: 1,
        effectiveLeverageOf: () => 10,
      },
      signal: sig,
    });
    assert.ok(insufficientSymbols.includes('S2USDT'));
    rejectWith2019 = false;

    // Legacy tier=2 resurrection via live WS update MUST fail-closed (onHaltRequired) and NEVER overwrite L1!
    const legacyT2: WickOrderRecord = {
      clientOrderId: 'wk-legacy-t2',
      exchangeOrderId: 'ex-legacy-t2',
      mode: 'live',
      symbol: 'S1USDT',
      role: 'catch',
      tier: 2,
      side: 'buy',
      price: '0.9800',
      qty: '500',
      filledQty: '0',
      accountedQty: '0',
      accountedNotional: '0',
      accountedAt: null,
      reportAt: clock,
      statusAt: clock,
      orderType: 'GTX',
      avgPrice: null,
      anchorPrice: '1.0000',
      targetBps: 120,
      status: 'canceled',
      positionId: null,
      createdAt: clock - 10_000,
      updatedAt: clock - 5_000,
      closedAt: clock - 5_000,
    };
    store.upsertOrder(legacyT2);
    quoter.handleOrderUpdate({
      clientOrderId: 'wk-legacy-t2',
      orderId: 'ex-legacy-t2',
      symbol: 'S1USDT',
      side: 'buy',
      positionSide: 'BOTH',
      price: '0.9800',
      quantity: '500',
      filledQuantity: '0',
      averagePrice: null,
      status: 'new',
      updateTime: clock + 100,
    }, 'live');
    assert.equal(halts.length, 1);
    assert.match(halts[0]!, /历史多档遗留委托/);

    feed.stop();
    store.close();
  } finally {
    cleanDir(qDir);
  }

  // 2. Engine: adaptive leverage downgrade (-4028/-2027/-1130 leverage), non-degrade on transient/auth,
  //    L054 anti-oscillation snapshot retain cap, auto-calibration 1x<->2x, shadow unblocked & live momentum still cancels during marginGuarded
  const engDir = tempDir();
  try {
    let clock = 1_700_000_000_000;
    const syms = ['TOP1USDT', 'DEG2USDT', 'NET3USDT', 'AUTH4USDT'];
    const levAttempts: string[] = [];
    let bal: AsterAccountBalance = {
      accountId: '0x0000000000000000000000000000000000000014',
      canTrade: true,
      availableBalance: '900',
      totalWalletBalance: '1000',
      totalMarginBalance: '1000',
      totalPositionInitialMargin: '0',
      totalOpenOrderInitialMargin: '0',
      receivedAt: clock,
    };
    let placedSeq = 0;
    let cancelCount = 0;
    let failBalanceFetch = false;
    const engPlaced = new Map<string, LimitOrderReport>();
    const asterApi = makeFakeAsterApi({
      allLimitRules: async (): Promise<AsterContractSummary[]> => syms.map(symbol => ({
        symbol, baseAsset: symbol.slice(0, -4), quoteAsset: 'USDT', status: 'TRADING',
        contractType: 'PERPETUAL', underlyingType: 'COIN',
        tickSize: '0.0001', minPrice: '0.0001', maxPrice: '100000',
        quantityStep: '1', minQuantity: '1', maxQuantity: '1000000', minNotional: '5',
        percentPriceUp: '1.15', percentPriceDown: '0.85', tradable: true, supportsGtx: true, supportsHidden: false,
      })),
      tickers24h: async (): Promise<AsterTicker24h[]> => syms.map((symbol, idx) => ({
        symbol, lastPrice: '1.0000', quoteVolume: String(5_000_000 - idx * 500_000), count: 1000,
      })),
      premiumIndex: async (): Promise<AsterPremiumIndex[]> => syms.map(symbol => ({
        symbol, markPrice: '1.0000', indexPrice: '1.0000', lastFundingRate: '0.0001', nextFundingTime: clock + 3_600_000,
      })),
      depth: async (symbol): Promise<AsterDepth> => ({
        symbol, bids: [['0.9999', '50000']], asks: [['1.0001', '50000']], lastUpdateId: 1, venueTime: clock, receivedAt: clock,
      }),
      accountBalance: async () => {
        if (failBalanceFetch) throw new Error('simulated transient balance lag');
        return { ...bal, receivedAt: clock };
      },
      placeLimit: async (_acct, req, opts) => {
        opts.beforeSend();
        placedSeq++;
        const rep: LimitOrderReport = {
          clientOrderId: req.clientOrderId, orderId: `e-${placedSeq}`, symbol: req.symbol,
          side: req.side, positionSide: 'BOTH', price: req.price, quantity: req.quantity,
          filledQuantity: '0', averagePrice: null, status: 'new', updateTime: clock,
        };
        engPlaced.set(req.clientOrderId, rep);
        return rep;
      },
      cancelOrder: async (_acct, _sym, clientOrderId) => {
        cancelCount++;
        const cur = engPlaced.get(clientOrderId);
        return cur ? { ...cur, status: 'canceled', updateTime: clock } : { missing: true as const };
      },
      placeBatchLimit: undefined,
      cancelAllOpenOrders: undefined,
      setLeverage: async (_acct, symbol, lev) => {
        levAttempts.push(`${symbol}:${lev}`);
        if (symbol === 'DEG2USDT' && lev > 5) {
          throw new AsterOrderError('rejected', 'ASTER HTTP 400 错误码 -4028：Leverage 10 is not valid', -4028);
        }
        if (symbol === 'NET3USDT') {
          throw new AsterOrderError('uncertain', 'ASTER HTTP 429 错误码 -1003：Too many requests', -1003);
        }
        if (symbol === 'AUTH4USDT') {
          throw new AsterOrderError('rejected', 'ASTER HTTP 400 错误码 -1121：Invalid symbol', -1121);
        }
        return { symbol, leverage: lev };
      },
    });
    const dummyWs = (): WsLike => ({ readyState: 1, addEventListener() {}, removeEventListener() {}, send() {}, close() {} });
    const engine = new WickEngine({
      dataDir: engDir,
      asterAccountName: 'aster-test',
      asterAccountId: '0x0000000000000000000000000000000000000014',
      binanceSource: 'dedicated',
      binanceBinding: BINDING,
      aster: asterApi,
      binance: makeFakeBinanceConnector(),
      l205Check: async () => ({ blocked: new Map() }),
      wsFactory: dummyWs,
      asterWsFactory: dummyWs,
      now: () => clock,
      log: () => undefined,
      allowAutoResume: false,
      fetchImpl: (async (input) => {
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
          return new Response(JSON.stringify(syms.map((symbol, idx) => ({
            symbol, lastPrice: '1.0000', quoteVolume: String(50_000_000 - idx * 5_000_000),
          }))));
        }
        if (url.includes('premiumIndex')) {
          return new Response(JSON.stringify(syms.map(symbol => ({
            symbol, markPrice: '1.0000', lastFundingRate: '0.0001', nextFundingTime: clock + 3_600_000,
          }))));
        }
        return new Response(JSON.stringify({ bids: [['0.9999', '50000']], asks: [['1.0001', '50000']] }));
      }) as typeof fetch,
    });
    const sig = new AbortController().signal;
    await engine.initialize(sig);
    // Set target leverage=10, tierA notional=$1500, minAsterFreeMarginRatio=0.30
    const s0 = engine.stateView();
    await engine.saveConfig({
      requestId: 'req-mb-cfg',
      expectedRevision: s0.configRevision,
      config: {
        ...s0.config,
        leverage: 10,
        minAsterFreeMarginRatio: 0.30,
        tierA: { bps: 60, notionalUsd: 1_500, maxSymbolSideUsd: 3_000 },
      },
    }, 'sess-mb');

    const internal = engine as unknown as {
      status: string;
      mode: string;
      applyAsterBalance: (b: AsterAccountBalance) => void;
      refreshUniverse: (signal: AbortSignal) => Promise<void>;
      stepOnce: (signal: AbortSignal) => Promise<void>;
    };
    internal.status = 'running';
    internal.mode = 'live';
    engine.feed.start();
    const feedAll = () => {
      engine.feed.ingestPayload({ s: 'BTCUSDT', b: '60000', B: '10', a: '60001', A: '10', T: clock });
      for (const s of syms) engine.feed.ingestPayload({ s, b: '0.9999', B: '1000', a: '1.0001', A: '1000', T: clock });
    };
    await internal.refreshUniverse(sig);
    // Adaptive leverage check: TOP1->10x, DEG2->10(-4028)->8(-4028)->5(ok, degraded!), NET3->10(uncertain, NO degrade), AUTH4->10(-1121, NO degrade)
    assert.ok(levAttempts.includes('TOP1USDT:10'));
    assert.deepEqual(levAttempts.filter(c => c.startsWith('DEG2USDT:')), ['DEG2USDT:10', 'DEG2USDT:8', 'DEG2USDT:5']);
    assert.deepEqual(levAttempts.filter(c => c.startsWith('NET3USDT:')), ['NET3USDT:10']);
    assert.deepEqual(levAttempts.filter(c => c.startsWith('AUTH4USDT:')), ['AUTH4USDT:10']);

    const uView = engine.universeView();
    const top1 = uView.active.find(u => u.symbol === 'TOP1USDT')!;
    const deg2 = uView.active.find(u => u.symbol === 'DEG2USDT')!;
    const net3 = uView.active.find(u => u.symbol === 'NET3USDT')!;
    assert.equal(top1.effectiveLeverage, 10);
    assert.equal(top1.leverageDegraded, false);
    assert.equal(deg2.effectiveLeverage, 5);
    assert.equal(deg2.leverageDegraded, true);
    assert.equal(net3.effectiveLeverage, undefined);
    assert.equal(net3.budgetState, 'leverage_pending');

    // Apply balance ($1000 equity, $900 avail -> enterBudget = 1000*(1-0.34) = $660).
    // TOP1 needs $1500/10 = $150; DEG2 (degraded 5x!) needs $1500/5 = $300 -> total $450 <= $660 -> both quote!
    internal.applyAsterBalance({ ...bal, receivedAt: clock });
    feedAll();
    await internal.stepOnce(sig);
    assert.deepEqual([...new Set(engine.quoter.listSlotSummaries().map(s => s.symbol))].sort(), ['DEG2USDT', 'TOP1USDT']);
    const st1 = engine.stateView();
    assert.equal(st1.marginBudget.active, true);
    assert.equal(st1.marginBudget.degradedLeverageSymbols, 1);
    assert.ok(st1.marginBudget.occupiedQuoteMarginUsd >= 449 && st1.marginBudget.occupiedQuoteMarginUsd <= 450.5);

    // Mild marginGuarded: avail drops to $280 (< 30% of $1000), deficit to clear (32% = $320) is $40.
    // occupiedAtSnap = $450 -> snapRetainCapUsd = $410 -> TOP1 ($150) fits, DEG2 ($300 -> 150+300=450 > 410) trimmed ONCE!
    // Repeated 1s stepOnce ticks before next balance snapshot (and stale pre-trim balance arrivals) MUST NOT trim TOP1 (L054)!
    failBalanceFetch = true;
    const preTrimBalAt = clock;
    bal = { ...bal, availableBalance: '280', totalMarginBalance: '1000', receivedAt: preTrimBalAt };
    internal.applyAsterBalance(bal);
    assert.equal(engine.stateView().marginGuarded, true);
    for (let i = 0; i < 4; i++) {
      clock += 1_000;
      feedAll();
      await internal.stepOnce(sig);
    }
    // Simulate an in-flight pre-trim balance response arriving after trim -> must NOT re-ratchet snapRetainCapUsd downward!
    (internal as unknown as { applyAsterBalance: (b: AsterAccountBalance, reqStartedAt?: number) => void })
      .applyAsterBalance({ ...bal, receivedAt: clock }, preTrimBalAt);
    clock += 1_000;
    feedAll();
    await internal.stepOnce(sig);
    failBalanceFetch = false;
    assert.deepEqual([...new Set(engine.quoter.listSlotSummaries().map(s => s.symbol))], ['TOP1USDT'], '轻度越线只应收缩低分 DEG2，不得因重复 1s tick 或收缩前旧余额迟到误撤高分 TOP1');

    // Live momentum protection MUST still fire during marginGuarded on retained TOP1!
    const cancelsBeforeMom = cancelCount;
    clock += 500;
    engine.feed.ingestPayload({ s: 'TOP1USDT', b: '0.9900', B: '1000', a: '0.9902', A: '1000', T: clock });
    await new Promise(r => setTimeout(r, 20));
    assert.ok(cancelCount > cancelsBeforeMom, 'marginGuarded 期间已保留的高分挂单仍须触发实时动量急撤');

    // Balance recovery at 31% (still < 32% hysteresis clear line) keeps marginGuarded=true; 33% clears it!
    clock += 100;
    bal = { ...bal, availableBalance: '310', totalMarginBalance: '1000', receivedAt: clock };
    internal.applyAsterBalance(bal);
    assert.equal(engine.stateView().marginGuarded, true);
    clock += 100;
    bal = { ...bal, availableBalance: '330', totalMarginBalance: '1000', receivedAt: clock };
    internal.applyAsterBalance(bal);
    assert.equal(engine.stateView().marginGuarded, false);

    // Auto-calibration: venue totalOpenOrderInitialMargin = 2x local single-sided -> factor switches 1 -> 2; then <= 1.2x -> 2 -> 1
    clock += 10_000;
    bal = { ...bal, availableBalance: '950', totalMarginBalance: '1000', receivedAt: clock };
    internal.applyAsterBalance(bal);
    feedAll();
    await internal.stepOnce(sig); // re-quotes TOP1 ($150) + DEG2 ($300) = $450 single-sided (two-sided $900)
    clock += 100;
    internal.applyAsterBalance({ ...bal, availableBalance: '550', totalOpenOrderInitialMargin: '900', receivedAt: clock });
    assert.equal(engine.stateView().marginBudget.quoteMarginFactor, 2);
    clock += 100;
    internal.applyAsterBalance({ ...bal, availableBalance: '550', totalOpenOrderInitialMargin: '450', receivedAt: clock });
    assert.equal(engine.stateView().marginBudget.quoteMarginFactor, 1);

    // Severe breach (< 0.5 * 0.30 = 15%) fails closed (retainBudget=0 -> cancels all)
    clock += 100;
    internal.applyAsterBalance({ ...bal, availableBalance: '100', totalMarginBalance: '1000', receivedAt: clock });
    assert.equal(engine.stateView().marginBudget.retainBudgetUsd, 0);
    clock += 1_000;
    feedAll();
    await internal.stepOnce(sig);
    assert.equal(engine.quoter.activeOrderCount(), 0);

    // Changing config.leverage clears effectiveLeverage cache
    const sBeforeLev = engine.stateView();
    await engine.saveConfig({
      requestId: 'req-chg-lev',
      expectedRevision: sBeforeLev.configRevision,
      config: { ...sBeforeLev.config, leverage: 8 },
    }, 'sess-mb');
    assert.equal(engine.universeView().active.find(u => u.symbol === 'TOP1USDT')!.effectiveLeverage, undefined);

    // Shadow mode MUST NOT be blocked by marginGuarded or missing balance!
    internal.mode = 'shadow';
    internal.status = 'shadow';
    clock += 1_000;
    feedAll();
    await internal.stepOnce(sig);
    assert.equal(engine.stateView().marginBudget.active, false);
    assert.ok(engine.quoter.activeOrderCount() > 0, '影子模式不得受 Aster 实盘保证金不足或 marginGuarded 阻断');

    await engine.drain();
  } finally {
    cleanDir(engDir);
  }
});

test('R3 首轮审查回归：余额过期冻结/熔断、allOpenOrders 异步收缩竞态、杠杆错误细分/停机中断、单边防误回退、未受控占用与不抢跑', async () => {
  // A. Quoter P2-5: low-score small coin MUST NOT jump ahead when higher-score existing one-sided symbol fails totalLiveOccupiedMarginUsd
  {
    const dir = tempDir();
    try {
      let clock = 1_700_100_000_000;
      let seq = 0;
      const store = openWickStore(dir, () => clock);
      const feed = new BinanceBookFeed({ now: () => clock, monoNow: () => clock });
      const aster = makeFakeAsterApi({
        placeLimit: async (_acct, req, opts) => {
          opts.beforeSend();
          seq++;
          return {
            clientOrderId: req.clientOrderId, orderId: `p25-${seq}`, symbol: req.symbol,
            side: req.side, positionSide: 'BOTH', price: req.price, quantity: req.quantity,
            filledQuantity: '0', averagePrice: null, status: 'new', updateTime: clock,
          };
        },
        placeBatchLimit: undefined,
      });
      const quoter = new WickQuoter({
        asterAccountId: '0x0000000000000000000000000000000000000015',
        aster, feed, store, onFill: () => undefined, now: () => clock,
      });
      const mk = (symbol: string, tier: 'A' | 'C', score: number): UniverseSymbolEntry => ({
        ...SAMPLE_UNIVERSE_ENTRY, symbol, baseAsset: symbol.slice(0, -4), tier, score,
        rules: { ...SAMPLE_RULES, symbol, baseAsset: symbol.slice(0, -4) },
      });
      // Seed H1USDT with one existing smaller live order ($100 margin at 10x -> notional $1000), while tierA target is $1500 ($150 margin -> +$50 delta).
      // Also seed an extra live symbol M2USDT ($100 margin) later in universe so totalLiveOccupied=200.
      // enterBudget = 240: usedEnter for H1 is 150 <= 240, BUT totalLiveOccupied (200) + additional (50) = 250 > 240 -> H1 enterFits=false!
      // Low-score C-tier L3USDT ($30 margin -> 200+30=230 <= 240) MUST NOT jump ahead of H1USDT!
      const h1 = mk('H1USDT', 'A', 100);
      const m2 = mk('M2USDT', 'A', 80);
      const l3 = mk('L3USDT', 'C', 10);
      for (const e of [h1, m2, l3]) feed.ingestPayload({ s: e.symbol, b: '0.9999', B: '1000', a: '1.0001', A: '1000', T: clock });
      // Place initial $1000/side quotes on H1 and M2
      const initCfg = normalizeWickConfig({ ...DEFAULT_WICK_CONFIG, tierA: { bps: 100, notionalUsd: 1000, maxSymbolSideUsd: 2000 } });
      await quoter.reconcileAll({
        universe: [h1, m2], universeScannedAt: clock, config: initCfg, mode: 'live',
        canOpenNew: true, blockedSymbols: new Set(), signal: new AbortController().signal,
      });
      // Now raise tierA notional to $1500 ($150/coin) with enterBudget=$240 -> H1 needs +$50 (200+50=250>240) -> L3 ($30) MUST stay budget_skipped!
      clock += 100;
      await quoter.reconcileAll({
        universe: [h1, m2, l3], universeScannedAt: clock, config: DEFAULT_WICK_CONFIG, mode: 'live',
        canOpenNew: true, blockedSymbols: new Set(),
        marginBudget: { enterBudgetUsd: 240, retainBudgetUsd: 300, allowNewPlaces: true, quoteMarginFactor: 1, effectiveLeverageOf: () => 10 },
        signal: new AbortController().signal,
      });
      assert.equal(quoter.getSymbolBudgetState('L3USDT'), 'budget_skipped', '高分币总占用超预算未能补齐时，低分小币不得抢跑');
      assert.ok(!quoter.listSlotSummaries().some(s => s.symbol === 'L3USDT'));
      feed.stop();
      store.close();
    } finally { cleanDir(dir); }
  }

  // B. Engine: -2027, -1130 (lev vs non-lev), clamped reply.leverage, ensureLeverages stop/config-change safety,
  //    allOpenOrders async trim race, one-sided quoteMarginFactor protection, otherMarginDragUsd, balance stale freeze/fail-closed
  {
    const dir = tempDir();
    try {
      let clock = 1_700_200_000_000;
      const syms = ['TOP1USDT', 'CLMPUSDT', 'L2027USDT', 'L1130OKUSDT', 'L1130BADUSDT'];
      const levCalls: string[] = [];
      let allOpenCalls: string[] = [];
      let balanceFetches = 0;
      let balanceOutage = false;
      let pauseAfterFirstLev = false;
      const placed = new Map<string, LimitOrderReport>();
      let seq = 0;
      let bal: AsterAccountBalance = {
        accountId: '0x0000000000000000000000000000000000000016',
        canTrade: true,
        availableBalance: '1000',
        totalWalletBalance: '1000',
        totalMarginBalance: '1000',
        totalPositionInitialMargin: '0',
        totalOpenOrderInitialMargin: '0',
        receivedAt: clock,
      };
      let engineRef: WickEngine | null = null;
      const asterApi = makeFakeAsterApi({
        allLimitRules: async (): Promise<AsterContractSummary[]> => syms.map(symbol => ({
          symbol, baseAsset: symbol.slice(0, -4), quoteAsset: 'USDT', status: 'TRADING',
          contractType: 'PERPETUAL', underlyingType: 'COIN',
          tickSize: '0.0001', minPrice: '0.0001', maxPrice: '100000',
          quantityStep: '1', minQuantity: '1', maxQuantity: '1000000', minNotional: '5',
          percentPriceUp: '1.15', percentPriceDown: '0.85', tradable: true, supportsGtx: true, supportsHidden: false,
        })),
        tickers24h: async (): Promise<AsterTicker24h[]> => syms.map((symbol, idx) => ({
          symbol, lastPrice: '1.0000', quoteVolume: String(10_000_000 - idx * 500_000), count: 1000,
        })),
        premiumIndex: async (): Promise<AsterPremiumIndex[]> => syms.map(symbol => ({
          symbol, markPrice: '1.0000', indexPrice: '1.0000', lastFundingRate: '0.0001', nextFundingTime: clock + 3_600_000,
        })),
        depth: async (symbol): Promise<AsterDepth> => ({
          symbol, bids: [['0.9999', '50000']], asks: [['1.0001', '50000']], lastUpdateId: 1, venueTime: clock, receivedAt: clock,
        }),
        accountBalance: async () => {
          balanceFetches++;
          if (balanceOutage) throw new Error('simulated Aster balance outage');
          return { ...bal, receivedAt: clock };
        },
        placeLimit: async (_acct, req, opts) => {
          opts.beforeSend();
          seq++;
          const rep: LimitOrderReport = {
            clientOrderId: req.clientOrderId, orderId: `r3b-${seq}`, symbol: req.symbol,
            side: req.side, positionSide: 'BOTH', price: req.price, quantity: req.quantity,
            filledQuantity: '0', averagePrice: null, status: 'new', updateTime: clock,
          };
          placed.set(req.clientOrderId, rep);
          return rep;
        },
        placeBatchLimit: undefined,
        cancelOrder: async (_acct, _sym, cid) => {
          const cur = placed.get(cid);
          return cur ? { ...cur, status: 'canceled', updateTime: clock } : { missing: true as const };
        },
        cancelAllOpenOrders: async (_acct, sym, opts) => {
          opts.beforeSend();
          allOpenCalls.push(sym);
        },
        setLeverage: async (_acct, symbol, lev) => {
          levCalls.push(`${symbol}:${lev}`);
          if (pauseAfterFirstLev && engineRef) {
            (engineRef as unknown as { status: string }).status = 'paused';
            return { symbol, leverage: lev };
          }
          if (symbol === 'CLMPUSDT') return { symbol, leverage: 4 }; // venue clamped below requested
          if (symbol === 'L2027USDT' && lev > 5) {
            throw new AsterOrderError('rejected', 'ASTER HTTP 400 错误码 -2027：Exceeded maximum allowable position at current leverage', -2027);
          }
          if (symbol === 'L1130OKUSDT' && lev > 8) {
            throw new AsterOrderError('rejected', 'ASTER HTTP 400 错误码 -1130：Invalid leverage parameter', -1130);
          }
          if (symbol === 'L1130BADUSDT') {
            throw new AsterOrderError('rejected', 'ASTER HTTP 400 错误码 -1130：Invalid parameter symbol', -1130);
          }
          return { symbol, leverage: lev };
        },
      });
      const dummyWs = (): WsLike => ({ readyState: 1, addEventListener() {}, removeEventListener() {}, send() {}, close() {} });
      const engine = new WickEngine({
        dataDir: dir,
        asterAccountName: 'aster-test',
        asterAccountId: '0x0000000000000000000000000000000000000016',
        binanceSource: 'dedicated',
        binanceBinding: BINDING,
        aster: asterApi,
        binance: makeFakeBinanceConnector(),
        l205Check: async () => ({ blocked: new Map() }),
        wsFactory: dummyWs,
        asterWsFactory: dummyWs,
        now: () => clock,
        log: () => undefined,
        allowAutoResume: false,
        fetchImpl: (async (input) => {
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
            return new Response(JSON.stringify(syms.map((symbol, idx) => ({
              symbol, lastPrice: '1.0000', quoteVolume: String(50_000_000 - idx * 5_000_000),
            }))));
          }
          if (url.includes('premiumIndex')) {
            return new Response(JSON.stringify(syms.map(symbol => ({
              symbol, markPrice: '1.0000', lastFundingRate: '0.0001', nextFundingTime: clock + 3_600_000,
            }))));
          }
          return new Response(JSON.stringify({ bids: [['0.9999', '50000']], asks: [['1.0001', '50000']] }));
        }) as typeof fetch,
      });
      engineRef = engine;
      const sig = new AbortController().signal;
      await engine.initialize(sig);
      const s0 = engine.stateView();
      await engine.saveConfig({
        requestId: 'req-r3b-cfg',
        expectedRevision: s0.configRevision,
        config: {
          ...s0.config,
          leverage: 10,
          minAsterFreeMarginRatio: 0.30,
          tierA: { bps: 60, notionalUsd: 1_500, maxSymbolSideUsd: 3_000 },
        },
      }, 'sess-r3b');
      const internal = engine as unknown as {
        status: string;
        mode: string;
        applyAsterBalance: (b: AsterAccountBalance, reqStartedAt?: number) => void;
        refreshUniverse: (s: AbortSignal) => Promise<void>;
        stepOnce: (s: AbortSignal) => Promise<void>;
        ensureLeverages: (e: readonly UniverseSymbolEntry[], s: AbortSignal) => Promise<void>;
      };
      internal.status = 'running';
      internal.mode = 'live';
      engine.feed.start();
      const feedAll = () => {
        engine.feed.ingestPayload({ s: 'BTCUSDT', b: '60000', B: '10', a: '60001', A: '10', T: clock });
        for (const s of syms) engine.feed.ingestPayload({ s, b: '0.9999', B: '1000', a: '1.0001', A: '1000', T: clock });
      };
      await internal.refreshUniverse(sig);

      // 1. Verify -2027, -1130(lev vs non-lev), and venue-clamped reply.leverage
      const uv = engine.universeView().active;
      assert.equal(uv.find(u => u.symbol === 'TOP1USDT')?.effectiveLeverage, 10);
      assert.equal(uv.find(u => u.symbol === 'CLMPUSDT')?.effectiveLeverage, 4);
      assert.equal(uv.find(u => u.symbol === 'CLMPUSDT')?.leverageDegraded, true);
      assert.equal(uv.find(u => u.symbol === 'L2027USDT')?.effectiveLeverage, 5);
      assert.equal(uv.find(u => u.symbol === 'L1130OKUSDT')?.effectiveLeverage, 8);
      assert.equal(uv.find(u => u.symbol === 'L1130BADUSDT')?.effectiveLeverage, undefined, '非杠杆语义的 -1130 不得触发降档');
      assert.deepEqual(levCalls.filter(c => c.startsWith('L1130BADUSDT:')), ['L1130BADUSDT:10']);

      // 2. Verify ensureLeverages stops immediately when status leaves 'running' mid-loop
      const sBeforePauseLev = engine.stateView();
      await engine.saveConfig({
        requestId: 'req-r3b-lev2',
        expectedRevision: sBeforePauseLev.configRevision,
        config: { ...sBeforePauseLev.config, leverage: 12 },
      }, 'sess-r3b');
      levCalls.length = 0;
      pauseAfterFirstLev = true;
      await internal.ensureLeverages(uv, sig);
      pauseAfterFirstLev = false;
      assert.equal(levCalls.length, 1, '停机/暂停后 ensureLeverages 须立刻终止，不得继续对后续币种发 setLeverage');
      assert.equal(engine.universeView().active.find(u => u.symbol === 'TOP1USDT')?.effectiveLeverage, undefined, '停机后不得写入过期杠杆缓存');

      // Restore running at leverage=10 and confirm leverages
      internal.status = 'running';
      const sRestore = engine.stateView();
      await engine.saveConfig({
        requestId: 'req-r3b-lev10',
        expectedRevision: sRestore.configRevision,
        config: { ...sRestore.config, leverage: 10 },
      }, 'sess-r3b');
      await internal.ensureLeverages(uv.slice(0, 2), sig); // TOP1 (10x -> $150), CLMP (4x -> $375)

      // 3. otherMarginDragUsd: equity=$1000, avail=$850 with 0 local orders -> $150 unaccounted drag -> enterBudget = 660 - 150 = $510
      // TOP1 ($150) fits, CLMP ($375 -> 150+375=525 > 510) skipped!
      clock += 100;
      bal = { ...bal, availableBalance: '850', totalMarginBalance: '1000', receivedAt: clock };
      internal.applyAsterBalance(bal, clock);
      assert.equal(engine.stateView().marginBudget.enterBudgetUsd, 510);
      feedAll();
      await internal.stepOnce(sig);
      assert.deepEqual([...new Set(engine.quoter.listSlotSummaries().map(s => s.symbol))], ['TOP1USDT']);

      // 4. Clean balance with avail=$1000 (0 drag) -> both TOP1 ($150) and CLMP ($375) = $525 <= $660 fit!
      clock += 100;
      bal = { ...bal, availableBalance: '850', totalMarginBalance: '1000', receivedAt: clock }; // 1000 - 150(TOP1) = 850 -> drag=0!
      internal.applyAsterBalance(bal, clock);
      assert.ok((engine.stateView().marginBudget.enterBudgetUsd ?? 0) >= 659.5);
      feedAll();
      await internal.stepOnce(sig);
      assert.deepEqual([...new Set(engine.quoter.listSlotSummaries().map(s => s.symbol))].sort(), ['CLMPUSDT', 'TOP1USDT']);

      // 5. allOpenOrders async trim + pre-terminal balance race:
      // avail drops to $280 (<30%, deficit=$40) -> occupied=$525 -> snapRetainCap=$485 -> CLMP ($375) trimmed via allOpenOrders!
      clock += 100;
      const fetchesBeforeTrim = balanceFetches;
      bal = { ...bal, availableBalance: '280', totalMarginBalance: '1000', receivedAt: clock };
      internal.applyAsterBalance(bal, clock);
      clock += 1_000;
      feedAll();
      await internal.stepOnce(sig);
      assert.ok(allOpenCalls.includes('CLMPUSDT'), '双边无持仓标的应走 allOpenOrders 异步收缩');
      assert.equal(balanceFetches, fetchesBeforeTrim, 'allOpenOrders 未收到终态前不得提前触发快速余额刷新');
      // A balance response arriving while CLMP slots are still awaitingCancelTerminal MUST NOT double-ratchet snapRetainCapUsd!
      clock += 500;
      internal.applyAsterBalance({ ...bal, availableBalance: '280', totalMarginBalance: '1000', receivedAt: clock }, clock);
      clock += 500;
      feedAll();
      await internal.stepOnce(sig);
      assert.equal(allOpenCalls.includes('TOP1USDT'), false, 'allOpenOrders 异步未终结期间旧余额到达不得连锁误撤 TOP1USDT');
      // Deliver WS CANCELED for both CLMP orders -> settles trim and triggers fast balance refresh!
      clock += 500;
      const clmpOrders = [...placed.values()].filter(o => o.symbol === 'CLMPUSDT');
      for (const ord of clmpOrders) {
        engine.quoter.handleOrderUpdate({ ...ord, status: 'canceled', updateTime: clock }, 'live', clock);
      }
      await new Promise(r => setTimeout(r, 20));
      assert.ok(balanceFetches > fetchesBeforeTrim, '异步收缩挂单全部终结后应触发快速余额刷新');

      // 6. One-sided quoteMarginFactor protection:
      // Clear marginGuarded & switch factor to 2x with two-sided TOP1 ($150 single / $300 two-sided)
      clock += 500;
      bal = { ...bal, availableBalance: '850', totalMarginBalance: '1000', totalOpenOrderInitialMargin: '300', receivedAt: clock };
      internal.applyAsterBalance(bal, clock);
      assert.equal(engine.stateView().marginBudget.quoteMarginFactor, 2);
      // Cancel TOP1 sell side so only buy side remains (one-sided: single=$150, two=$150)
      clock += 500;
      const top1Sell = [...placed.values()].find(o => o.symbol === 'TOP1USDT' && o.side === 'sell')!;
      engine.quoter.handleOrderUpdate({ ...top1Sell, status: 'canceled', updateTime: clock }, 'live', clock);
      clock += 500;
      // Venue openOrderIM=$150 -> ratioIm=1.0 <= 1.2, BUT book is one-sided -> MUST NOT falsely revert 2 -> 1!
      internal.applyAsterBalance({ ...bal, availableBalance: '850', totalOpenOrderInitialMargin: '150', receivedAt: clock }, clock);
      assert.equal(engine.stateView().marginBudget.quoteMarginFactor, 2, '单边挂单期间不得把 2x 系数误回退为 1x');

      // 7. BALANCE_STALE_FREEZE_MS (120s freeze new places while retaining) & BALANCE_STALE_FAILCLOSED_MS (300s cancel all)
      balanceOutage = true;
      clock += 130_000; // > 120s stale freeze, < 300s fail-closed
      feedAll();
      assert.equal(engine.stateView().marginBudget.balanceStale, true);
      assert.equal(engine.stateView().marginBudget.enterBudgetUsd, 0);
      assert.ok((engine.stateView().marginBudget.retainBudgetUsd ?? 0) > 0);
      await internal.stepOnce(sig);
      assert.ok(engine.quoter.listSlotSummaries().some(s => s.symbol === 'TOP1USDT'), '120s 余额过期冻结期应保留已有挂单、不新开');
      assert.ok(!engine.quoter.listSlotSummaries().some(s => s.symbol === 'CLMPUSDT'), '120s 余额过期冻结期不得新开挂单');

      clock += 180_000; // total 310s > 300s fail-closed
      feedAll();
      assert.equal(engine.stateView().marginBudget.retainBudgetUsd, 0);
      await internal.stepOnce(sig);
      assert.equal(engine.quoter.listSlotSummaries().filter(s => s.status !== 'canceling').length, 0, '300s 余额失联须 fail-closed 撤回全部挂单');

      await engine.drain();
    } finally { cleanDir(dir); }
  }
});

// ---- same-account L205 claims on the oil Binance account (docs/aster-wick.md 22) --------------------------------

interface ClaimCall { symbols: string[]; reason: string; settle(result: { granted: string[]; denied: { symbol: string; reason: string }[] }): void }

function fakeClaims() {
  const calls: ClaimCall[] = [];
  const released: string[][] = [];
  let local: Map<string, string> | Error = new Map();
  const claims: WickL205Claims = {
    claim: (symbols, reason) => new Promise(resolve => { calls.push({ symbols: [...symbols], reason, settle: resolve }); }),
    release: symbols => { released.push([...symbols]); },
    localBlocked: () => { if (local instanceof Error) throw local; return new Map(local); },
  };
  return { claims, calls, released, setLocal: (value: Map<string, string> | Error) => { local = value; } };
}

type EngineInternals = {
  stepOnce(signal: AbortSignal): Promise<void>;
  releaseUnneededClaims(): void;
  setUniverse(snap: unknown): void;
  grantedClaims: Set<string>;
  status: string;
  mode: string;
  lastScanAt: number;
  lifecycleActive: number;
  claimInFlight: number;
  quoter: {
    ensureSlot(key: string, symbol: string, side: 'buy' | 'sell'): { inFlight: boolean; awaitingCancelTerminal: boolean };
    reconcileAll(input: { blockedSymbols: Set<string> }): Promise<void>;
    cancelAll(...args: unknown[]): Promise<void>;
    pollShadowAndBasis(...args: unknown[]): Promise<void>;
  };
};
const internals = (engine: WickEngine) => engine as unknown as EngineInternals;
const universeOf = (symbols: string[], at: number) => ({
  scannedAt: at,
  active: symbols.map(symbol => ({ symbol, tier: 'A', score: 1 })),
  excluded: [],
  l205BlockedSymbols: [],
  error: null,
});
const liveOrderRow = (clientOrderId: string, symbol: string) => ({
  clientOrderId, exchangeOrderId: null, mode: 'live' as const, symbol, role: 'catch' as const, tier: 1, side: 'buy' as const,
  price: '1', qty: '10', filledQty: '0', accountedQty: '0', avgPrice: null, anchorPrice: '1', targetBps: 100, status: 'new' as const,
  positionId: null, createdAt: 1, updatedAt: 1, closedAt: null as number | null,
});
const flush = () => new Promise(resolve => setImmediate(resolve));

test('接针 L205 裁决（引擎）：释放条件——槽在途、撤单等终态、未结束实盘委托期间不释放，申请或生命周期命令进行中不释放；暂停时在途下单仍计入占用', async () => {
  const dir = tempDir();
  const fake = fakeClaims();
  const engine = makeStubEngine(dir, { l205Claims: fake.claims });
  try {
    await engine.initialize(new AbortController().signal);
    const e = internals(engine);
    e.mode = 'live';
    e.status = 'paused';
    for (const symbol of ['XUSDT', 'YUSDT', 'ZUSDT', 'WUSDT']) e.grantedClaims.add(symbol);
    const sending = e.quoter.ensureSlot('XUSDT:buy', 'XUSDT', 'buy');
    sending.inFlight = true; // a place still being sent: no order record yet
    const cancelling = e.quoter.ensureSlot('YUSDT:sell', 'YUSDT', 'sell');
    cancelling.awaitingCancelTerminal = true;
    engine.store.upsertOrder(liveOrderRow('wk-z-1', 'ZUSDT'));

    assert.ok(engine.busySymbols().has('XUSDT'), '暂停期间在途下单仍计入占用（补上 pausing 空窗）');
    assert.ok(engine.busySymbols().has('YUSDT'));

    e.claimInFlight = 1;
    e.releaseUnneededClaims();
    assert.deepEqual(fake.released, [], '申请在途时不释放');
    e.claimInFlight = 0;
    e.lifecycleActive = 1;
    e.releaseUnneededClaims();
    assert.deepEqual(fake.released, [], '生命周期命令进行中不释放');
    e.lifecycleActive = 0;

    e.releaseUnneededClaims();
    assert.deepEqual(fake.released, [['WUSDT']], '只释放毫无活动的标的');
    sending.inFlight = false;
    cancelling.awaitingCancelTerminal = false;
    engine.store.upsertOrder({ ...liveOrderRow('wk-z-1', 'ZUSDT'), status: 'canceled', closedAt: 2 });
    e.releaseUnneededClaims();
    assert.deepEqual([...((fake.released as string[][]).at(-1) ?? [])].sort(), ['XUSDT', 'YUSDT', 'ZUSDT']);
    assert.deepEqual(engine.grantedClaimSymbols(), []);
  } finally {
    await engine.drain();
    cleanDir(dir);
  }
});

test('接针 L205 裁决（引擎）：就绪时把账本与报价槽已用的标的作为强制占用；运行中的实盘选币池不释放；无裁决方时不报', async () => {
  const dir = tempDir();
  const plainDir = tempDir();
  const fake = fakeClaims();
  const engine = makeStubEngine(dir, { l205Claims: fake.claims, allowAutoResume: false });
  const plain = makeStubEngine(plainDir, { allowAutoResume: false });
  try {
    await engine.initialize(new AbortController().signal);
    await plain.initialize(new AbortController().signal);
    const e = internals(engine);
    engine.store.upsertOrder(liveOrderRow('wk-p-1', 'POSUSDT'));
    e.quoter.ensureSlot('SLOTUSDT:buy', 'SLOTUSDT', 'buy').inFlight = true;
    assert.deepEqual(engine.adoptForcedClaims(), ['POSUSDT', 'SLOTUSDT'], '账本未结束委托与在途报价槽计入强制占用');
    assert.deepEqual(engine.grantedClaimSymbols(), ['POSUSDT', 'SLOTUSDT']);
    plain.store.upsertOrder(liveOrderRow('wk-p-2', 'POSUSDT'));
    assert.deepEqual(plain.adoptForcedClaims(), [], '独立身份（无裁决方）不报强制占用');

    e.quoter.ensureSlot('SLOTUSDT:buy', 'SLOTUSDT', 'buy').inFlight = false;
    engine.store.upsertOrder({ ...liveOrderRow('wk-p-1', 'POSUSDT'), status: 'canceled', closedAt: 2 });
    e.mode = 'live';
    e.status = 'running';
    e.setUniverse(universeOf(['AAAUSDT'], Date.now()));
    e.grantedClaims.add('AAAUSDT');
    e.releaseUnneededClaims();
    assert.deepEqual(fake.released, [['POSUSDT', 'SLOTUSDT']]);
    assert.ok(!fake.released.flat().includes('AAAUSDT'), '运行中的选币池保持占用');
    e.status = 'paused';
    e.releaseUnneededClaims();
    assert.deepEqual(fake.released.at(-1), ['AAAUSDT'], '暂停且撤干净后一拍内释放');
  } finally {
    await engine.drain();
    await plain.drain();
    cleanDir(dir);
    cleanDir(plainDir);
  }
});

test('接针 L205 裁决（引擎）：实盘只在获准标的上挂单、未获准的补申请；本地 L205 推送过期或出错时撤单停挂', async () => {
  const dir = tempDir();
  let clock = Date.UTC(2026, 11, 9, 3, 0, 0);
  const fake = fakeClaims();
  const engine = makeStubEngine(dir, { l205Claims: fake.claims, now: () => clock });
  try {
    await engine.initialize(new AbortController().signal);
    const e = internals(engine);
    const reconciles: Set<string>[] = [];
    let cancels = 0;
    e.quoter.reconcileAll = async input => { reconciles.push(new Set(input.blockedSymbols)); };
    e.quoter.cancelAll = async () => { cancels++; };
    e.quoter.pollShadowAndBasis = async () => undefined;
    e.mode = 'live';
    e.status = 'running';
    e.lastScanAt = clock;
    e.setUniverse(universeOf(['AAAUSDT', 'CCCUSDT'], clock));
    e.grantedClaims.add('AAAUSDT');
    engine.feed.ingestPayload({ s: 'AAAUSDT', b: '1', B: '10', a: '1.001', A: '10', T: clock });

    await e.stepOnce(new AbortController().signal);
    assert.equal(reconciles.length, 1);
    assert.ok(reconciles[0]!.has('CCCUSDT'), '未获准标的不挂单');
    assert.deepEqual(fake.calls.map(call => [call.symbols, call.reason]), [[['CCCUSDT'], 'scan']], '未获准的运行标的补申请');
    fake.calls[0]!.settle({ granted: [], denied: [{ symbol: 'CCCUSDT', reason: '原生跨所套利规则占用（同 Binance 账户 L205 隔离）' }] });
    await flush();
    const view = (engine as unknown as { universe: { active: { symbol: string }[]; excluded: { symbol: string; category: string; reason: string }[] } }).universe;
    assert.deepEqual(view.active.map(u => u.symbol), ['AAAUSDT'], '被拒标的移出选币池');
    assert.deepEqual(view.excluded.filter(x => x.symbol === 'CCCUSDT').map(x => x.category), ['l205']);

    fake.setLocal(new Error('主线程同账户 L205 占用推送已中断 4 秒'));
    const cancelsBefore = cancels;
    clock += 1_000;
    engine.feed.ingestPayload({ s: 'AAAUSDT', b: '1', B: '10', a: '1.001', A: '10', T: clock });
    await e.stepOnce(new AbortController().signal);
    assert.equal(reconciles.length, 1, '推送过期时本拍不挂单');
    assert.ok(cancels > cancelsBefore, '推送过期时撤掉全部挂单');

    fake.setLocal(new Map([['AAAUSDT', '执行器合约锁占用（含在途或待人工处理任务）']]));
    clock += 1_000;
    engine.feed.ingestPayload({ s: 'AAAUSDT', b: '1', B: '10', a: '1.001', A: '10', T: clock });
    await e.stepOnce(new AbortController().signal);
    assert.equal(reconciles.length, 2, '推送恢复后继续');
    assert.ok(reconciles[1]!.has('AAAUSDT'), '本地 L205 占用的标的不挂单');
  } finally {
    await engine.drain();
    cleanDir(dir);
  }
});

test('接针 L205 裁决（引擎）：连亏冷却到期先申请、本拍保持暂停，答复后下一拍才恢复实盘，被拒标的记入 L205 排除', async () => {
  const dir = tempDir();
  let clock = Date.UTC(2026, 11, 9, 3, 0, 0);
  const cooldownUntil = clock + 15 * 60_000;
  const s = openWickStore(dir, () => clock);
  s.saveRuntimeState({
    desiredStatus: 'paused', desiredMode: 'live', asterAccountId: '0x111122223333444455556666777788889999abcd', binanceSource: 'oil',
    binanceAccountId: BINDING.accountId, pauseReason: '连续 3 笔净亏，自动暂停 15 分钟', haltReason: null, lossCooldownUntil: cooldownUntil, updatedAt: clock,
  });
  s.close();
  clock += 60_000;
  const fake = fakeClaims();
  const engine = makeStubEngine(dir, { now: () => clock, l205Claims: fake.claims });
  try {
    await engine.initialize(new AbortController().signal);
    assert.equal(engine.stateView().status, 'paused');
    const e = internals(engine);
    e.quoter.reconcileAll = async () => undefined;
    e.quoter.pollShadowAndBasis = async () => undefined;
    e.lastScanAt = cooldownUntil + 10_000;
    e.setUniverse(universeOf(['AAAUSDT', 'BBBUSDT'], clock));

    clock = cooldownUntil + 1_000;
    engine.feed.ingestPayload({ s: 'AAAUSDT', b: '1', B: '10', a: '1.001', A: '10', T: clock });
    await e.stepOnce(new AbortController().signal);
    assert.equal(engine.stateView().status, 'paused', '申请发出后本拍保持暂停');
    assert.deepEqual(fake.calls.map(call => [call.symbols.sort(), call.reason]), [[['AAAUSDT', 'BBBUSDT'], 'cooldownResume']]);
    e.releaseUnneededClaims();

    await e.stepOnce(new AbortController().signal);
    assert.equal(engine.stateView().status, 'paused', '答复前不恢复');
    assert.equal(fake.calls.length, 1, '同一次恢复只申请一次');

    fake.calls[0]!.settle({ granted: ['AAAUSDT'], denied: [{ symbol: 'BBBUSDT', reason: 'Apyx 占用' }] });
    await flush();
    e.releaseUnneededClaims();
    assert.deepEqual(fake.released, [], '等待恢复期间已获准的标的不释放');
    await e.stepOnce(new AbortController().signal);
    assert.equal(engine.stateView().status, 'running');
    assert.deepEqual(engine.grantedClaimSymbols(), ['AAAUSDT']);
    const view = (engine as unknown as { universe: { active: { symbol: string }[]; excluded: { symbol: string; category: string; reason: string }[] } }).universe;
    assert.deepEqual(view.active.map(u => u.symbol), ['AAAUSDT']);
    assert.deepEqual(view.excluded.find(x => x.symbol === 'BBBUSDT'), { symbol: 'BBBUSDT', reason: 'Apyx 占用', category: 'l205' });
  } finally {
    await engine.drain();
    cleanDir(dir);
  }
});

test('接针 L205 裁决（报价器）：cancelAll 撤单终态后槽位不再计入占用（pendingCancel 残留不得锁住占用）', async () => {
  const dir = tempDir();
  try {
    let clock = 1_700_000_000_000;
    const store = openWickStore(dir, () => clock);
    const feed = new BinanceBookFeed({ now: () => clock });
    feed.ingestPayload({ s: 'ALGOUSDT', b: '0.1999', B: '10000', a: '0.2001', A: '10000', T: clock });
    let placed = 0;
    const aster = makeFakeAsterApi({
      placeLimit: async (_acc, req, opts) => {
        opts.beforeSend();
        placed++;
        return {
          clientOrderId: req.clientOrderId, orderId: `c-${placed}`, symbol: req.symbol, side: req.side, positionSide: req.positionSide,
          price: req.price, quantity: req.quantity, filledQuantity: '0', averagePrice: null, status: 'new', updateTime: clock,
        };
      },
      cancelOrder: async (_acc, _symbol, clientOrderId, opts) => {
        opts.beforeSend();
        const row = store.getOrder(clientOrderId)!;
        return {
          clientOrderId, orderId: row.exchangeOrderId ?? 'c-x', symbol: row.symbol, side: row.side, positionSide: 'BOTH',
          price: row.price, quantity: row.qty, filledQuantity: '0', averagePrice: null, status: 'canceled', updateTime: clock,
        };
      },
    });
    const quoter = new WickQuoter({
      asterAccountId: '0x0000000000000000000000000000000000000014',
      aster, feed, store, onFill: () => undefined, now: () => clock,
    });
    const sig = new AbortController().signal;
    await quoter.reconcileAll({
      universe: [SAMPLE_UNIVERSE_ENTRY], config: DEFAULT_WICK_CONFIG, mode: 'live',
      canOpenNew: true, blockedSymbols: new Set(), signal: sig,
    });
    assert.equal(placed, 2);
    assert.deepEqual([...quoter.activeSlotSymbols()], ['ALGOUSDT'], '有挂单时计入占用');
    clock += 100;
    await quoter.cancelAll('live', sig);
    assert.equal(quoter.activeOrderCount(), 0, '撤单回报终态后槽位清空');
    assert.equal(store.listActiveOrders('live').length, 0);
    assert.deepEqual([...quoter.activeSlotSymbols()], [], '撤单终态后不再计入占用，暂停或停止后占用可释放');
    store.close();
  } finally { cleanDir(dir); }
});

test('接针 L205 裁决（引擎）：释放条件——实盘持仓、待人工处理、待记账成交、在途对冲期间不释放', async () => {
  const dir = tempDir();
  const fake = fakeClaims();
  const engine = makeStubEngine(dir, { l205Claims: fake.claims });
  try {
    await engine.initialize(new AbortController().signal);
    const e = internals(engine);
    e.mode = 'live';
    e.status = 'paused';
    const open = { POSUSDT: false, ATTUSDT: false, UNAUSDT: false, HEDUSDT: false };
    // The ledger rows themselves are covered by the store tests; here only which ledger list keeps which claim matters.
    const store = engine.store as unknown as Record<string, unknown>;
    const saved = Object.fromEntries(['listActivePositions', 'listAttentionPositions', 'listUnaccountedOrders', 'listUnsettledHedges'].map(key => [key, store[key]]));
    store.listActivePositions = (mode?: string) => open.POSUSDT && mode === 'live' ? [{ symbol: 'POSUSDT', mode: 'live' }] : [];
    store.listAttentionPositions = () => open.ATTUSDT ? [{ symbol: 'ATTUSDT' }] : [];
    store.listUnaccountedOrders = () => open.UNAUSDT ? [{ symbol: 'UNAUSDT' }] : [];
    store.listUnsettledHedges = () => open.HEDUSDT
      ? [{ symbol: 'HEDUSDT', mode: 'live', status: 'inflight' }, { symbol: 'SHDUSDT', mode: 'shadow', status: 'inflight' }]
      : [];
    try {
      const symbols = Object.keys(open) as (keyof typeof open)[];
      for (const symbol of [...symbols, 'SHDUSDT']) e.grantedClaims.add(symbol);
      for (const symbol of symbols) open[symbol] = true;
      e.releaseUnneededClaims();
      assert.deepEqual(fake.released, [['SHDUSDT']], '账本仍有未结项时不释放，影子对冲不占实盘标的');
      for (const symbol of symbols) {
        open[symbol] = false;
        e.releaseUnneededClaims();
        assert.deepEqual(fake.released.at(-1), [symbol], `${symbol} 结清后才释放`);
      }
      assert.deepEqual(engine.grantedClaimSymbols(), []);
    } finally {
      Object.assign(store, saved);
    }
  } finally {
    await engine.drain();
    cleanDir(dir);
  }
});

test('接针 L205 裁决（引擎）：实盘启动按 start 申请、被拒标的不上线；重启自动恢复后扫描按 scan 申请', async () => {
  const dir = tempDir();
  const clock = Date.UTC(2026, 11, 9, 4, 0, 0);
  const calls: [string[], string][] = [];
  const deny = new Map([['BBBUSDT', '原生跨所套利规则占用（同 Binance 账户 L205 隔离）']]);
  const autoClaims: WickL205Claims = {
    claim: async (symbols, reason) => {
      calls.push([[...symbols].sort(), reason]);
      return {
        granted: symbols.filter(symbol => !deny.has(symbol)),
        denied: symbols.filter(symbol => deny.has(symbol)).map(symbol => ({ symbol, reason: deny.get(symbol)! })),
      };
    },
    release: () => undefined,
    localBlocked: () => new Map(),
  };
  const entry = (symbol: string): UniverseSymbolEntry => ({
    ...SAMPLE_UNIVERSE_ENTRY, symbol, baseAsset: symbol.replace(/USDT$/, ''),
    rules: { ...SAMPLE_RULES, symbol, baseAsset: symbol.replace(/USDT$/, '') },
  });
  const scripted = (engine: WickEngine) => {
    (engine.scanner as unknown as { scan: () => Promise<unknown> }).scan = async () => ({
      scannedAt: clock, active: [entry('AAAUSDT'), entry('BBBUSDT')], excluded: [], l205BlockedSymbols: [], error: null,
    });
  };
  const viewOf = (engine: WickEngine) =>
    (engine as unknown as { universe: { active: { symbol: string }[]; excluded: { symbol: string; category: string }[] } }).universe;
  const e1 = makeStubEngine(dir, { now: () => clock, l205Claims: autoClaims });
  scripted(e1);
  let e2: WickEngine | null = null;
  try {
    await e1.initialize(new AbortController().signal);
    const started = await e1.start({ requestId: '10000000-0000-4000-8000-0000000002a1', mode: 'live', confirmLive: true }, 'sess-claims');
    assert.equal(started.status, 'running');
    assert.deepEqual(calls[0], [['AAAUSDT', 'BBBUSDT'], 'start'], '实盘启动先按 start 申请再生效');
    assert.deepEqual(viewOf(e1).active.map(u => u.symbol), ['AAAUSDT'], '被拒标的不上线');
    assert.deepEqual(viewOf(e1).excluded.filter(x => x.symbol === 'BBBUSDT').map(x => x.category), ['l205']);
    assert.deepEqual(e1.grantedClaimSymbols(), ['AAAUSDT']);
    await e1.drain();

    calls.length = 0;
    e2 = makeStubEngine(dir, { now: () => clock + 5_000, l205Claims: autoClaims });
    scripted(e2);
    await e2.initialize(new AbortController().signal);
    assert.equal(e2.stateView().status, 'running', '实盘核验干净后自动恢复');
    assert.ok(calls.every(([, reason]) => reason === 'autoResume' || reason === 'scan'), `自动恢复只按 autoResume / scan 申请：${JSON.stringify(calls)}`);
    await (e2 as unknown as { refreshUniverse(signal: AbortSignal): Promise<void> }).refreshUniverse(new AbortController().signal);
    assert.equal(calls.at(-1)?.[1], 'scan', '运行中扫描按 scan 申请');
    assert.ok(calls.at(-1)?.[0].includes('BBBUSDT'), '曾被拒的标的每轮重新申请');
    assert.deepEqual(viewOf(e2).active.map(u => u.symbol), ['AAAUSDT']);
    assert.deepEqual(e2.grantedClaimSymbols(), ['AAAUSDT']);
  } finally {
    await e1.drain();
    if (e2) await e2.drain();
    cleanDir(dir);
  }
});

test('接针 L205 裁决（引擎）：扫描申请未答复时读代际变化则不采用该轮选币池，迟到获准的标的在不再需要时交还', async () => {
  const dir = tempDir();
  const fake = fakeClaims();
  const engine = makeStubEngine(dir, { l205Claims: fake.claims, allowAutoResume: false });
  try {
    await engine.initialize(new AbortController().signal);
    const e = internals(engine) as EngineInternals & {
      readGeneration: number;
      refreshUniverse(signal: AbortSignal, reason?: string | null): Promise<void>;
    };
    (engine.scanner as unknown as { scan: () => Promise<unknown> }).scan = async () => universeOf(['AAAUSDT', 'BBBUSDT'], Date.now());
    e.mode = 'live';
    e.status = 'running';
    e.setUniverse(universeOf(['OLDUSDT'], Date.now()));
    e.grantedClaims.add('OLDUSDT');
    const scan = e.refreshUniverse(new AbortController().signal);
    await flush();
    assert.deepEqual(fake.calls.map(call => [call.symbols.sort(), call.reason]), [[['AAAUSDT', 'BBBUSDT'], 'scan']]);
    await e.refreshUniverse(new AbortController().signal);
    assert.equal(fake.calls.length, 1, '扫描在途时不重复扫描、不重复申请');
    e.readGeneration++;
    e.status = 'paused';
    fake.calls[0]!.settle({ granted: ['AAAUSDT', 'BBBUSDT'], denied: [] });
    await scan;
    const view = (engine as unknown as { universe: { active: { symbol: string }[] } }).universe;
    assert.deepEqual(view.active.map(u => u.symbol), ['OLDUSDT'], '代际变化后不采用该轮结果');
    assert.deepEqual(engine.grantedClaimSymbols(), ['AAAUSDT', 'BBBUSDT', 'OLDUSDT'], '迟到获准仍记入，交由释放条件统一交还');
    e.releaseUnneededClaims();
    assert.deepEqual([...(fake.released.at(-1) ?? [])].sort(), ['AAAUSDT', 'BBBUSDT', 'OLDUSDT'], '暂停且无活动后一并交还');
  } finally {
    await engine.drain();
    cleanDir(dir);
  }
});
