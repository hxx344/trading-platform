// Aster 接针页（#/aster-wick，docs/aster-wick.md）本地替身预览：零外网、零真实密钥，预置逼真的选币池、挂单网、在途持仓、异常核对样本与历史曲线。
//   pnpm build:web; node scripts/dev-aster-wick.ts [--port 4739] [--setup]
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { AsterClient, RequestBudget } from '../src/aster/client.ts';
import { AsterOrderError, type AsterAccountBalance, type AsterContractSummary, type AsterDepth, type AsterPremiumIndex, type AsterTicker24h, type LimitMarketRule, type LimitOrderReport } from '../src/aster/trading.ts';
import { WickEngine, type EngineAsterApi } from '../src/aster-wick/engine.ts';
import { asterWickHttp, asterWickTradeRequests } from '../src/aster-wick/http.ts';
import { openAsterWick } from '../src/service/aster-wick.ts';
import type { WsLike } from '../src/aster-wick/binance-feed.ts';
import type { AccountBinding } from '../src/contracts.ts';
import { createExecutor } from '../src/executor.ts';
import { runExecutor } from '../src/runtime.ts';
import { createSimulatedVenues } from '../src/simulation.ts';
import { openStore } from '../src/store.ts';
import { loadWebApp } from '../src/web-assets.ts';
import { demoHttp } from './demo-http.ts';

const { values } = parseArgs({ options: { port: { type: 'string', default: '4739' }, setup: { type: 'boolean', default: false }, recovered: { type: 'boolean', default: false } } });
const port = Number(values.port);
if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('--port 无效');
const setupMode = values.setup === true;
const recoveredMode = values.recovered === true;

const app = loadWebApp();
const dir = mkdtempSync(join(tmpdir(), 'tp-dev-aster-wick-'));
const now = Date.now();

const MOCK_COINS = [
  { symbol: 'ALGOUSDT', base: 'ALGO', mid: 0.165, astVol: 4_800_000, binVol: 48_000_000, astDepth: 18_000, binDepth: 95_000, tick: '0.0001', step: '1' },
  { symbol: 'PENGUUSDT', base: 'PENGU', mid: 0.0112, astVol: 7_200_000, binVol: 82_000_000, astDepth: 23_000, binDepth: 134_000, tick: '0.000001', step: '10' },
  { symbol: 'STRKUSDT', base: 'STRK', mid: 0.184, astVol: 3_600_000, binVol: 44_000_000, astDepth: 15_000, binDepth: 78_000, tick: '0.0001', step: '1' },
  { symbol: '1000PEPEUSDT', base: '1000PEPE', mid: 0.0094, astVol: 9_100_000, binVol: 210_000_000, astDepth: 32_000, binDepth: 260_000, tick: '0.000001', step: '10' },
  { symbol: 'EVAAUSDT', base: 'EVAA', mid: 0.62, astVol: 920_000, binVol: 14_500_000, astDepth: 4_200, binDepth: 26_000, tick: '0.0001', step: '1' },
  { symbol: 'HEIUSDT', base: 'HEI', mid: 0.34, astVol: 165_000, binVol: 5_200_000, astDepth: 1_900, binDepth: 5_800, tick: '0.0001', step: '1' },
  { symbol: 'BTWUSDT', base: 'BTW', mid: 0.032, astVol: 1_500_000, binVol: 22_000_000, astDepth: 6_500, binDepth: 42_000, tick: '0.00001', step: '10' },
  { symbol: 'BULLAUSDT', base: 'BULLA', mid: 0.085, astVol: 450_000, binVol: 12_000_000, astDepth: 800, binDepth: 1_800, tick: '0.0001', step: '1' },
];

function makeDepth(mid: number, depth50Usd: number): { bids: [string, string][]; asks: [string, string][] } {
  const levels = 10;
  const perLvlUsd = depth50Usd / levels;
  const bids: [string, string][] = [];
  const asks: [string, string][] = [];
  for (let i = 0; i < levels; i++) {
    const offset = 0.0004 * (i + 1);
    const bp = (mid * (1 - offset)).toFixed(6);
    const ap = (mid * (1 + offset)).toFixed(6);
    bids.push([bp, (perLvlUsd / Number(bp)).toFixed(2)]);
    asks.push([ap, (perLvlUsd / Number(ap)).toFixed(2)]);
  }
  return { bids, asks };
}

const fakeFetch: typeof fetch = (async (input: string | URL | Request) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
  const json = (data: unknown) => new Response(JSON.stringify(data), { status: 200, headers: { 'content-type': 'application/json' } });
  if (url.includes('/fapi/v1/exchangeInfo')) {
    return json({
      symbols: MOCK_COINS.map(c => ({
        symbol: c.symbol, baseAsset: c.base, status: 'TRADING', contractType: 'PERPETUAL', underlyingType: 'COIN',
        underlyingSubType: ['Layer1'], quoteAsset: 'USDT', marginAsset: 'USDT', deliveryDate: 4133404800000,
        orderTypes: ['LIMIT', 'MARKET'], timeInForce: ['GTC', 'IOC', 'GTX'],
        filters: [
          { filterType: 'PRICE_FILTER', tickSize: c.tick },
          { filterType: 'LOT_SIZE', stepSize: c.step, minQty: c.step, maxQty: '10000000' },
          { filterType: 'MARKET_LOT_SIZE', stepSize: c.step, minQty: c.step, maxQty: '10000000' },
          { filterType: 'MIN_NOTIONAL', notional: '5' },
        ],
      })),
    });
  }
  if (url.includes('/fapi/v1/ticker/24hr')) {
    return json(MOCK_COINS.map(c => ({ symbol: c.symbol, lastPrice: String(c.mid), quoteVolume: String(c.binVol) })));
  }
  if (url.includes('/fapi/v1/premiumIndex')) {
    return json(MOCK_COINS.map(c => ({ symbol: c.symbol, markPrice: String(c.mid), lastFundingRate: '0.0001', nextFundingTime: Date.now() + 3_600_000 })));
  }
  if (url.includes('/fapi/v1/depth')) {
    const sym = new URL(url).searchParams.get('symbol') ?? 'ALGOUSDT';
    const coin = MOCK_COINS.find(c => c.symbol === sym) ?? MOCK_COINS[0]!;
    return json(makeDepth(coin.mid, coin.binDepth));
  }
  return new Response('{}', { status: 404 });
}) as typeof fetch;

const fakeAster: EngineAsterApi = {
  async allLimitRules(): Promise<AsterContractSummary[]> {
    return MOCK_COINS.map(c => ({
      symbol: c.symbol, baseAsset: c.base, contractType: 'PERPETUAL', underlyingType: 'COIN', status: 'TRADING',
      tickSize: c.tick, minPrice: c.tick, maxPrice: '100000', quantityStep: c.step, minQuantity: c.step, maxQuantity: '10000000',
      minNotional: '5', quoteAsset: 'USDT', tradable: true, supportsGtx: true, supportsHidden: false,
      percentPriceUp: '1.1', percentPriceDown: '0.9',
    }));
  },
  async limitRule(symbol: string): Promise<LimitMarketRule> {
    const c = MOCK_COINS.find(item => item.symbol === symbol) ?? MOCK_COINS[0]!;
    return {
      symbol: c.symbol, tickSize: c.tick, minPrice: c.tick, maxPrice: '100000', quantityStep: c.step, minQuantity: c.step, maxQuantity: '10000000',
      minNotional: '5', quoteAsset: 'USDT', tradable: true, supportsGtx: true, supportsHidden: false,
    };
  },
  async tickers24h(): Promise<AsterTicker24h[]> {
    return MOCK_COINS.map(c => ({ symbol: c.symbol, lastPrice: String(c.mid), quoteVolume: String(c.astVol), count: 12_000 }));
  },
  async premiumIndex(): Promise<AsterPremiumIndex[]> {
    return MOCK_COINS.map(c => ({ symbol: c.symbol, markPrice: String(c.mid), indexPrice: String(c.mid), lastFundingRate: '0.00012', nextFundingTime: Date.now() + 3_600_000 }));
  },
  async depth(symbol: string): Promise<AsterDepth> {
    const coin = MOCK_COINS.find(c => c.symbol === symbol) ?? MOCK_COINS[0]!;
    const d = makeDepth(coin.mid * 1.0003, coin.astDepth);
    return { symbol, bids: d.bids, asks: d.asks, lastUpdateId: 1, venueTime: Date.now(), receivedAt: Date.now() };
  },
  async placeLimit(_acc, req): Promise<LimitOrderReport> {
    return {
      clientOrderId: req.clientOrderId, orderId: '90001', symbol: req.symbol, side: req.side, positionSide: req.positionSide,
      price: req.price, quantity: req.quantity, filledQuantity: '0', averagePrice: null, status: 'new', updateTime: Date.now(),
    };
  },
  async placeMarket(_acc, req): Promise<LimitOrderReport> {
    const coin = MOCK_COINS.find(c => c.symbol === req.symbol) ?? MOCK_COINS[0]!;
    return {
      clientOrderId: req.clientOrderId, orderId: '90002', symbol: req.symbol, side: req.side, positionSide: req.positionSide,
      price: String(coin.mid), quantity: req.quantity, filledQuantity: req.quantity, averagePrice: String(coin.mid), status: 'filled', updateTime: Date.now(),
    };
  },
  async cancelOrder() { return { missing: true as const }; },
  async queryOrder() { return null; },
  async allOpenOrdersDetailed() { return []; },
  async positions() { return { accountId: '0x0', receivedAt: Date.now(), positions: [] }; },
  async accountBalance(accountId): Promise<AsterAccountBalance> {
    return {
      accountId,
      canTrade: true,
      availableBalance: '18420.50',
      totalWalletBalance: '22000.00',
      totalMarginBalance: '22180.40',
      totalPositionInitialMargin: '320.00',
      totalOpenOrderInitialMargin: '1150.00',
      receivedAt: Date.now(),
    };
  },
  async getPositionMode() { return 'one-way'; },
  async setLeverage(_acc, symbol, leverage) {
    if (symbol === 'HEIUSDT' && leverage > 5) {
      throw new AsterOrderError('rejected', 'ASTER HTTP 400 错误码 -4028：Leverage is not valid', -4028);
    }
    return { symbol, leverage };
  },
  subscribePrefixedOrders() { return () => undefined; },
};

// Local fake WS that feeds live-looking multi-route ticks (with `u` / `E` / `T` and pure-qty updates) every 800ms
let mockUpdateId = 10_000;
const emitLiveBatch = () => {
  const ts = Date.now();
  for (const c of MOCK_COINS) {
    const u = ++mockUpdateId;
    const jitter = 1 + (Math.sin(ts / 3000 + c.mid * 100) * 0.0005);
    const bid = (c.mid * jitter * 0.9998).toFixed(6);
    const ask = (c.mid * jitter * 1.0002).toFixed(6);
    const payload = JSON.stringify({
      stream: `${c.symbol.toLowerCase()}@bookTicker`,
      data: { s: c.symbol, u, b: bid, B: '50000', a: ask, A: '50000', T: ts - 5, E: ts - 3 },
    });
    for (const fn of wsListeners) fn({ data: payload });
  }
  const btcU = ++mockUpdateId;
  const btcPayload = JSON.stringify({
    stream: 'btcusdt@bookTicker',
    data: { s: 'BTCUSDT', u: btcU, b: '95400.0', B: String(12 + (btcU % 5)), a: '95401.0', A: '10', T: ts - 4, E: ts - 3 },
  });
  for (const fn of wsListeners) fn({ data: btcPayload });
};

const wsListeners = new Set<(event: unknown) => void>();
const wsFactory = (): WsLike => {
  const listeners = new Map<string, Set<(event: unknown) => void>>();
  const emit = (type: string, ev: unknown) => {
    for (const fn of listeners.get(type) ?? []) fn(ev);
  };
  setTimeout(() => {
    emit('open', {});
    emitLiveBatch();
  }, 10);
  const msgForward = (ev: unknown) => emit('message', ev);
  wsListeners.add(msgForward);
  return {
    readyState: 1,
    addEventListener(type, fn) {
      let s = listeners.get(type);
      if (!s) { s = new Set(); listeners.set(type, s); }
      s.add(fn);
    },
    removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
    send() {},
    close() { wsListeners.delete(msgForward); },
  };
};

const tickTimer = setInterval(emitLiveBatch, 800);
tickTimer.unref?.();

const store = openStore(join(dir, 'executor.sqlite'));
const { binance, bybit } = createSimulatedVenues(Date.now);
const service = createExecutor({ store, connectors: [binance, bybit] });
if (!service.acquire()) throw new Error('写入租约被占用');

const binanceBinding: AccountBinding = {
  venue: 'binance', environment: 'mainnet', accountId: '10008899', accountMode: 'portfolio-margin', credentialVersion: 1,
};

const wickManager = setupMode
  ? openAsterWick({
      oilBinanceBinding: binanceBinding,
      oilBinanceCredentials: { apiKey: 'demo-oil-key', apiSecret: 'demo-oil-secret' },
      otherAddresses: () => ['0x9999999999999999999999999999999999999999'],
      describeAddress: () => ' ASTER 账户「main」的账户地址',
      asterClient: new AsterClient({ budget: new RequestBudget({ limitPerMinute: 1200 }) }),
      executorDb: store.db,
    }, dir, {
      fetchImpl: fakeFetch,
      wsFactory,
      locks: async () => ({ release() {} }),
      createAster: () => fakeAster,
      createBinance: () => binance,
    }, {
      log: line => process.stderr.write(`${line}\n`),
      notify: (cat, text) => process.stderr.write(`[notify:${cat}] ${text}\n`),
    })
  : null;

const wick = setupMode
  ? null
  : new WickEngine({
      dataDir: dir,
      asterAccountName: 'wick-demo',
      asterAccountId: '0x111122223333444455556666777788889999abcd',
      binanceSource: 'oil',
      binanceBinding,
      aster: fakeAster,
      binance,
      fetchImpl: fakeFetch,
      wsFactory,
      wsConnections: 3,
      isAsterStreamHealthy: () => true,
      l205Check: async () => ({
        blocked: new Map([['BTWUSDT', 'Binance 账户已有外部持仓（空 52120），按 L205 隔离跳过']]),
      }),
    });

// Seed realistic history + 1 active hedged position + 1 attention position + telemetry samples
if (wick) {
  for (let i = 0; i < 6; i++) {
    const closedAt = now - (6 - i) * 35 * 60_000;
    const pnl = i === 2 ? -4.2 : 12.5 + i * 3.8;
    const fees = 1.65;
    wick.store.upsertPosition({
      id: `00000000-0000-4000-8000-00000000000${i + 1}`,
      mode: 'shadow',
      symbol: MOCK_COINS[i % 4]!.symbol,
      direction: i % 2 === 0 ? 'short_aster' : 'long_aster',
      status: 'closed',
      asterQty: '12000',
      asterAvgPrice: String(MOCK_COINS[i % 4]!.mid),
      asterClosedQty: '12000',
      asterCloseAvgPrice: String(MOCK_COINS[i % 4]!.mid),
      binanceQty: '12000',
      binanceAvgPrice: String(MOCK_COINS[i % 4]!.mid),
      binanceClosedQty: '12000',
      binanceCloseAvgPrice: String(MOCK_COINS[i % 4]!.mid),
      residualQty: '0',
      entrySpreadBps: 112.5 + i * 14,
      exitSpreadBps: 9.4,
      realizedPnlUsd: (pnl + fees).toFixed(4),
      feesUsd: fees.toFixed(4),
      netPnlUsd: pnl.toFixed(4),
      openedAt: closedAt - 185_000,
      hedgedAt: closedAt - 184_900,
      unwindingAt: closedAt - 12_000,
      closedAt,
      attentionReason: null,
      updatedAt: closedAt,
    });
    wick.store.insertTelemetry({
      at: closedAt - 184_900, mode: 'shadow', kind: 'hedge', symbol: MOCK_COINS[i % 4]!.symbol,
      wsDelayMs: 18 + i * 4, prepMs: 3, roundTripMs: 38 + i * 9, expectedSlipBps: 35, actualSlipBps: 2.1 + i * 0.4, note: '第 1 轮 LIMIT_IOC',
    });
  }
  // Order evidence for the first closed position (ALGOUSDT, short_aster, 12000): more than one
  // 20-row page of Aster orders, one partial catch fill and one unwind fill without an average price.
  {
    const posId = '00000000-0000-4000-8000-000000000001';
    const closedAt = now - 6 * 35 * 60_000;
    const openedAt = closedAt - 185_000;
    const asterOrders: { role: 'catch' | 'unwind'; tier: number; side: 'buy' | 'sell'; type: 'GTX' | 'IOC'; price: string; qty: string; filled: string; avg: string | null; notional: string | null; status: 'filled' | 'canceled'; at: number }[] = [];
    for (let i = 0; i < 15; i++) {
      const tier = (i % 3) + 1;
      asterOrders.push({ role: 'catch', tier, side: 'sell', type: 'GTX', price: (0.1660 + tier * 0.0004).toFixed(4), qty: String(tier * 4000), filled: '0', avg: null, notional: '0', status: 'canceled', at: openedAt - 600_000 + i * 30_000 });
    }
    asterOrders.push({ role: 'catch', tier: 1, side: 'sell', type: 'GTX', price: '0.1652', qty: '5000', filled: '5000', avg: '0.1652', notional: '826', status: 'filled', at: openedAt - 2_000 });
    asterOrders.push({ role: 'catch', tier: 2, side: 'sell', type: 'GTX', price: '0.1648', qty: '8000', filled: '4000', avg: '0.1648', notional: '659.2', status: 'canceled', at: openedAt - 1_500 });
    asterOrders.push({ role: 'catch', tier: 3, side: 'sell', type: 'GTX', price: '0.1645', qty: '3000', filled: '3000', avg: '0.1645', notional: '493.5', status: 'filled', at: openedAt - 1_000 });
    asterOrders.push({ role: 'unwind', tier: 0, side: 'buy', type: 'GTX', price: '0.1650', qty: '6000', filled: '6000', avg: '0.1650', notional: '990', status: 'filled', at: closedAt - 12_000 });
    asterOrders.push({ role: 'unwind', tier: 0, side: 'buy', type: 'GTX', price: '0.1649', qty: '6000', filled: '0', avg: null, notional: '0', status: 'canceled', at: closedAt - 9_000 });
    asterOrders.push({ role: 'unwind', tier: 0, side: 'buy', type: 'GTX', price: '0.1651', qty: '4000', filled: '4000', avg: '0.1651', notional: '660.4', status: 'filled', at: closedAt - 6_000 });
    asterOrders.push({ role: 'unwind', tier: 0, side: 'buy', type: 'IOC', price: '0.1653', qty: '2000', filled: '2000', avg: null, notional: null, status: 'filled', at: closedAt - 3_000 });
    asterOrders.forEach((o, i) => {
      wick.store.upsertOrder({
        clientOrderId: `wk-demo-${String(i + 1).padStart(3, '0')}`, exchangeOrderId: String(7_100_000 + i), mode: 'shadow', symbol: 'ALGOUSDT',
        role: o.role, tier: o.tier, side: o.side, price: o.price, qty: o.qty, filledQty: o.filled, accountedQty: o.filled,
        accountedNotional: o.notional, accountedAt: o.filled === '0' ? null : o.at + 400, reportAt: o.at + 300, statusAt: o.at + 300,
        orderType: o.type, avgPrice: o.avg, anchorPrice: '0.1650', targetBps: o.role === 'catch' ? 60 + o.tier * 40 : 0,
        status: o.status, positionId: posId, createdAt: o.at, updatedAt: o.at + 400, closedAt: o.at + 400,
      });
    });
    const hedges: { role: 'hedge' | 'unwind'; attempt: number; side: 'buy' | 'sell'; type: 'LIMIT_IOC' | 'MARKET'; limit: string | null; qty: string; filled: string; avg: string; notional: string; fee: string | null; status: 'filled' | 'partial'; at: number }[] = [
      { role: 'hedge', attempt: 1, side: 'buy', type: 'LIMIT_IOC', limit: '0.1655', qty: '12000', filled: '7000', avg: '0.1651', notional: '1155.7', fee: '0.4623', status: 'partial', at: openedAt + 60 },
      { role: 'hedge', attempt: 2, side: 'buy', type: 'MARKET', limit: null, qty: '5000', filled: '5000', avg: '0.1653', notional: '826.5', fee: '0.3306', status: 'filled', at: openedAt + 100 },
      { role: 'unwind', attempt: 1, side: 'sell', type: 'LIMIT_IOC', limit: '0.1645', qty: '12000', filled: '12000', avg: '0.1649', notional: '1978.8', fee: null, status: 'filled', at: closedAt - 2_500 },
    ];
    hedges.forEach((h, i) => {
      wick.store.insertHedge({
        clientOrderId: `wk-demo-h${i + 1}`, positionId: posId, mode: 'shadow', role: h.role, attempt: h.attempt, symbol: 'ALGOUSDT',
        side: h.side, orderType: h.type, limitPrice: h.limit, qty: h.qty, filledQty: h.filled, avgPrice: h.avg, accountedNotional: h.notional,
        feeUsd: h.fee, status: h.status, remoteId: String(8_200_000 + i), sentAt: h.at, ackAt: h.at + 35, fillTriggerAt: h.at - 20, error: null,
      });
    });
  }
  wick.store.upsertPosition({
    id: '11111111-1111-4111-8111-111111111111',
    mode: 'shadow',
    symbol: 'ALGOUSDT',
    direction: 'short_aster',
    status: 'hedged',
    asterQty: '12000',
    asterAvgPrice: '0.1672',
    asterClosedQty: '0',
    asterCloseAvgPrice: null,
    binanceQty: '12000',
    binanceAvgPrice: '0.1651',
    binanceClosedQty: '0',
    binanceCloseAvgPrice: null,
    residualQty: '0',
    entrySpreadBps: 127.2,
    exitSpreadBps: null,
    realizedPnlUsd: null,
    feesUsd: null,
    netPnlUsd: null,
    openedAt: now - 75_000,
    hedgedAt: now - 74_940,
    unwindingAt: null,
    closedAt: null,
    attentionReason: null,
    updatedAt: now - 74_940,
  });

  if (recoveredMode) {
    wick.store.saveRuntimeState({
      desiredStatus: 'shadow',
      desiredMode: 'shadow',
      asterAccountId: '0x111122223333444455556666777788889999abcd',
      binanceSource: 'oil',
      binanceAccountId: binanceBinding.accountId,
      pauseReason: null,
      haltReason: null,
      lossCooldownUntil: null,
      updatedAt: now - 5_000,
    });
    await wick.initialize(new AbortController().signal);
  } else {
    await wick.initialize(new AbortController().signal);
    await wick.start({ requestId: '00000000-0000-4000-8000-000000000099', mode: 'shadow' }, 'demo-session');
  }
}

const httpTarget = wickManager ? wickManager.views : wick!;
const run = runExecutor({
  executor: service, store, dir, port, app, passes: [],
  tradeRequests: { 'aster-wick': asterWickTradeRequests(httpTarget) },
  ...demoHttp(service, {
    modules: [asterWickHttp(httpTarget)],
    flags: { asterWick: true },
  }),
  startedMessage: `Aster 接针预览（${setupMode ? '页面配置向导模式' : '替身后端'}）已启动，数据目录 ${dir}`,
  background: ctx => [wickManager ? wickManager.loop(ctx) : wick!.runLoop(ctx)],
});

let link = '';
for (let i = 0; i < 100 && !link; i++) {
  try { link = readFileSync(join(dir, 'access-url'), 'utf8').trim().split('\n').at(-1)!; }
  catch { await new Promise(resolve => setTimeout(resolve, 50)); }
}
process.stdout.write(`登录预览地址：${link ? `${link.replace(/#.*$/, '')}#/aster-wick` : `http://127.0.0.1:${port}/#/aster-wick`}\n`);

const stop = async () => {
  clearInterval(tickTimer);
  if (wickManager) await wickManager.drain().catch(() => undefined);
  else await wick?.drain().catch(() => undefined);
  await run.shutdown('signal');
  rmSync(dir, { recursive: true, force: true });
  process.exit(0);
};
process.on('SIGINT', () => void stop());
process.on('SIGTERM', () => void stop());
