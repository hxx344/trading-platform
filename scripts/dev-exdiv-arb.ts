// 除息套利页（#/exdiv-arb，docs/exdiv-arb.md）本地替身预览：零外网、零真实密钥，预置路径 A/B/C 实时行情与双腿模拟执行。
//   pnpm build:web; node scripts/dev-exdiv-arb.ts [--port 4742]
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { createExecutor } from '../src/executor.ts';
import { exdivArbHttp, exdivArbTradeRequests } from '../src/exdiv-arb/http.ts';
import { openExDivStore } from '../src/exdiv-arb/store.ts';
import { runExecutor } from '../src/runtime.ts';
import { openExDivArb } from '../src/service/exdiv-arb.ts';
import { createSimulatedVenues } from '../src/simulation.ts';
import { openStore } from '../src/store.ts';
import { loadWebApp } from '../src/web-assets.ts';
import { demoHttp } from './demo-http.ts';

const { values } = parseArgs({ options: { port: { type: 'string', default: '4742' } } });
const port = Number(values.port);
if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('--port 无效');

const app = loadWebApp();
const dir = mkdtempSync(join(tmpdir(), 'tp-dev-exdiv-arb-'));

const BN_PRICES: Record<string, { mid: number; indexPrice?: number; funding: number; vol: number; step: string; tick: string }> = {
  SOXSUSDT: { mid: 52.08, funding: 0.0001, vol: 1_850_000_000, step: '0.1', tick: '0.01' },
  SOXLUSDT: { mid: 32.9, funding: 0.0001, vol: 6_180_000_000, step: '0.1', tick: '0.01' },
  SQQQUSDT: { mid: 47.82, funding: -0.00015, vol: 146_000_000, step: '0.01', tick: '0.01' },
  TQQQUSDT: { mid: 45.98, funding: 0.0001, vol: 319_000_000, step: '0.01', tick: '0.01' },
  TMFUSDT: { mid: 29.83, funding: 0.00005, vol: 22_000_000, step: '0.01', tick: '0.01' },
  TBTUSDT: { mid: 38.15, funding: -0.0001, vol: 18_000_000, step: '0.01', tick: '0.01' },
  NVDUSDT: { mid: 6.21, funding: -0.00054, vol: 95_000_000, step: '0.1', tick: '0.001' },
  NVDLUSDT: { mid: 9.63, funding: 0, vol: 210_000_000, step: '0.1', tick: '0.01' },
  KORUUSDT: { mid: 5.80, indexPrice: 5.84, funding: 0.00003, vol: 42_000_000, step: '0.1', tick: '0.001' },
  TSLLUSDT: { mid: 14.20, funding: 0.0001, vol: 48_000_000, step: '0.01', tick: '0.01' },
  TSLAUSDT: { mid: 370, funding: 0.0001, vol: 350_000_000, step: '0.01', tick: '0.01' },
  BITOUSDT: { mid: 10.24, funding: 0.0001, vol: 10_000_000, step: '0.01', tick: '0.01' },
  BTCUSDT: { mid: 80_000, funding: 0.0001, vol: 2_000_000_000, step: '0.001', tick: '0.1' },
  URNMUSDT: { mid: 36.76, funding: 0.0001, vol: 12_000_000, step: '0.01', tick: '0.01' },
  EWZUSDT: { mid: 30.43, funding: 0.0001, vol: 45_000_000, step: '0.1', tick: '0.01' },
  EWYUSDT: { mid: 120.80, indexPrice: 120.78, funding: 0, vol: 225_000_000, step: '0.01', tick: '0.01' },
  EWJUSDT: { mid: 88.13, funding: 0.0001, vol: 38_000_000, step: '0.01', tick: '0.01' },
  EWTUSDT: { mid: 84.07, funding: 0.0001, vol: 29_000_000, step: '0.01', tick: '0.01' },
  XLEUSDT: { mid: 62.3, funding: 0.0001, vol: 84_000_000, step: '0.01', tick: '0.01' },
  TZAUSDT: { mid: 52.22, funding: 0.00005, vol: 32_000_000, step: '0.1', tick: '0.01' },
  IWMUSDT: { mid: 266.61, funding: 0.0001, vol: 180_000_000, step: '0.01', tick: '0.01' },
  MUUUSDT: { mid: 13.2, funding: -0.0008, vol: 65_000_000, step: '0.01', tick: '0.01' },
  MUUSDT: { mid: 739.96, funding: 0.0001, vol: 420_000_000, step: '0.01', tick: '0.01' },
};

const HL_XYZ_COINS = [
  { coin: 'xyz:URNM', mid: 36.72, funding: 0.000012, vol: 6_500_000, oi: 2_800_000, szDecimals: 2 },
  { coin: 'xyz:EWZ', mid: 30.4, funding: 0.00001, vol: 9_200_000, oi: 4_100_000, szDecimals: 2 },
  { coin: 'xyz:EWY', mid: 120.76, funding: 0.000012, vol: 38_000_000, oi: 21_200_000, szDecimals: 2 },
  { coin: 'xyz:EWJ', mid: 88.08, funding: 0.00001, vol: 8_400_000, oi: 5_400_000, szDecimals: 2 },
  { coin: 'xyz:EWT', mid: 84.02, funding: 0.00001, vol: 4_200_000, oi: 2_100_000, szDecimals: 2 },
  { coin: 'xyz:XLE', mid: 62.26, funding: 0.000012, vol: 14_000_000, oi: 6_900_000, szDecimals: 2 },
];

const SAMPLE_KORU_CSV = [
  'Account,KORU',
  'Fund Name,Direxion Daily South Korea Bull 3X Shares',
  'Shares Outstanding:119148482',
  '',
  'TradeDate,AccountTicker,StockTicker,SecurityDescription,Shares,Price,MarketValue,Cusip,HoldingsPercent',
  '12/16/2026,KORU,EWY,EWY SWAP ASSET LEG,4820000,120.80,582256000.00,,85.08',
  '12/16/2026,KORU,EWY,EWY SWAP ASSET LEG,2410000,120.80,291128000.00,,42.54',
  '12/16/2026,KORU,EWY,ISHARES MSCI SOUTH KOREA ETF,3122750,120.80,377228200.00,464286772,55.12',
  '12/16/2026,KORU,CASH,US DOLLAR,307100000,1.00,307100000.00,,44.88',
].join('\n');

function makeDepth(mid: number) {
  const bids: [string, string][] = [];
  const asks: [string, string][] = [];
  for (let i = 0; i < 8; i++) {
    const bp = mid * (1 - 0.0002 * (i + 1));
    const ap = mid * (1 + 0.0002 * (i + 1));
    bids.push([bp.toFixed(4), (50_000 / bp).toFixed(2)]);
    asks.push([ap.toFixed(4), (50_000 / ap).toFixed(2)]);
  }
  return { bids, asks };
}

// 离线替身模拟的 Binance 实盘持仓与可用保证金（与下方预置 live KORU/EWY 样本持仓一致）
const mockPositions = new Map<string, number>([
  ['KORUUSDT', -1000],
  ['EWYUSDT', 135],
]);
let mockAvailableBalance = 25_000;
let mockOrderSeq = 10_000;
const mockOrders = new Map<string, Record<string, unknown>>();

const fakeFetch: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
  const parsedUrl = new URL(url);
  const method = (init?.method ?? 'GET').toUpperCase();
  const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });

  if (parsedUrl.pathname === '/api/v3/account') {
    return json({ uid: 1000001 });
  }
  if (parsedUrl.pathname === '/fapi/v1/time') {
    return json({ serverTime: Date.now() });
  }
  if (parsedUrl.pathname === '/fapi/v1/accountConfig') {
    return json({ dualSidePosition: false });
  }
  if (parsedUrl.pathname === '/fapi/v3/account') {
    return json({
      totalMarginBalance: '50000',
      availableBalance: String(mockAvailableBalance),
      totalWalletBalance: '50000',
      totalUnrealizedProfit: '0',
      totalInitialMargin: '2500',
      totalMaintMargin: '250',
      multiAssetsMargin: false,
      assets: [],
    });
  }
  if (parsedUrl.pathname === '/fapi/v1/openOrders' || parsedUrl.pathname === '/fapi/v1/openAlgoOrders') {
    return json([]);
  }
  if (parsedUrl.pathname === '/fapi/v3/positionRisk') {
    const reqSym = parsedUrl.searchParams.get('symbol');
    const symbols = reqSym ? [reqSym] : [...mockPositions.keys()];
    return json(symbols.map(sym => {
      const qty = mockPositions.get(sym) ?? 0;
      const mid = BN_PRICES[sym]?.mid ?? 10;
      return {
        symbol: sym,
        marginAsset: 'USDT',
        positionSide: 'BOTH',
        positionAmt: String(qty),
        entryPrice: String(mid),
        markPrice: String(mid),
        unRealizedProfit: '0',
        leverage: '5',
        liquidationPrice: '0',
        updateTime: Date.now(),
      };
    }));
  }
  if (parsedUrl.pathname === '/fapi/v1/order') {
    if (method === 'POST') {
      const sym = parsedUrl.searchParams.get('symbol') ?? 'EWYUSDT';
      const side = parsedUrl.searchParams.get('side') ?? 'BUY';
      const qty = parsedUrl.searchParams.get('quantity') ?? '0';
      const price = parsedUrl.searchParams.get('price') ?? String(BN_PRICES[sym]?.mid ?? 10);
      const clientOrderId = parsedUrl.searchParams.get('newClientOrderId') ?? `dev-${++mockOrderSeq}`;
      const reduceOnly = parsedUrl.searchParams.get('reduceOnly') === 'true';
      const fillPrice = String(BN_PRICES[sym]?.mid ?? Number(price));
      const delta = side === 'BUY' ? Number(qty) : -Number(qty);
      mockPositions.set(sym, Number(((mockPositions.get(sym) ?? 0) + delta).toFixed(4)));
      const report = {
        orderId: ++mockOrderSeq,
        clientOrderId,
        symbol: sym,
        side,
        type: 'LIMIT',
        timeInForce: parsedUrl.searchParams.get('timeInForce') ?? 'IOC',
        price,
        origQty: qty,
        executedQty: qty,
        avgPrice: fillPrice,
        positionSide: 'BOTH',
        reduceOnly,
        status: 'FILLED',
        updateTime: Date.now(),
      };
      mockOrders.set(`${sym}:${clientOrderId}`, report);
      return json(report);
    }
    const sym = parsedUrl.searchParams.get('symbol') ?? '';
    const cid = parsedUrl.searchParams.get('origClientOrderId') ?? '';
    const found = mockOrders.get(`${sym}:${cid}`);
    return found ? json(found) : json({ code: -2013, msg: 'Order does not exist.' }, 400);
  }
  if (url.includes('/fapi/v1/exchangeInfo')) {
    return json({
      symbols: Object.entries(BN_PRICES).map(([symbol, info]) => ({
        symbol,
        baseAsset: symbol.slice(0, -4),
        status: 'TRADING',
        contractType: 'TRADIFI_PERPETUAL',
        underlyingType: 'EQUITY',
        underlyingSubType: ['ETF'],
        quoteAsset: 'USDT',
        marginAsset: 'USDT',
        deliveryDate: 4133404800000,
        orderTypes: ['LIMIT', 'MARKET'],
        timeInForce: ['GTC', 'IOC', 'GTX'],
        filters: [
          { filterType: 'PRICE_FILTER', tickSize: info.tick },
          { filterType: 'LOT_SIZE', stepSize: info.step, minQty: info.step, maxQty: '1000000' },
          { filterType: 'MARKET_LOT_SIZE', stepSize: info.step, minQty: info.step, maxQty: '1000000' },
          { filterType: 'MIN_NOTIONAL', notional: '5' },
        ],
      })),
    });
  }
  if (url.includes('/fapi/v1/fundingInfo')) return json([]);
  if (url.includes('/fapi/v1/depth')) {
    const sym = new URL(url).searchParams.get('symbol') ?? 'SOXSUSDT';
    const info = BN_PRICES[sym] ?? { mid: 10 };
    return json(makeDepth(info.mid));
  }
  if (url.includes('/fapi/v1/premiumIndex')) {
    const sym = new URL(url).searchParams.get('symbol') ?? 'SOXSUSDT';
    const info = BN_PRICES[sym] ?? { mid: 10, funding: 0.0001 };
    return json({
      symbol: sym,
      markPrice: String(info.mid),
      indexPrice: String(info.indexPrice ?? info.mid),
      lastFundingRate: String(info.funding),
      nextFundingTime: Date.now() + 3_600_000,
    });
  }
  if (url.includes('direxion.com/holdings/KORU.csv')) {
    return new Response(SAMPLE_KORU_CSV, { status: 200, headers: { 'content-type': 'text/csv; charset=utf-8' } });
  }
  if (url.includes('/fapi/v1/ticker/24hr')) {
    const sym = new URL(url).searchParams.get('symbol') ?? 'SOXSUSDT';
    const info = BN_PRICES[sym] ?? { mid: 10, vol: 20_000_000 };
    return json({ symbol: sym, lastPrice: String(info.mid), quoteVolume: String(info.vol) });
  }
  if (url.includes('api.hyperliquid.xyz/info')) {
    const body = JSON.parse(String(init?.body ?? '{}')) as { type?: string; coin?: string };
    if (body.type === 'perpDexs') return json([null, { name: 'xyz' }]);
    if (body.type === 'metaAndAssetCtxs') {
      return json([
        { universe: HL_XYZ_COINS.map(c => ({ name: c.coin, szDecimals: c.szDecimals })) },
        HL_XYZ_COINS.map(c => ({
          markPx: String(c.mid),
          midPx: String(c.mid),
          funding: String(c.funding),
          dayNtlVlm: String(c.vol),
          openInterest: String(c.oi / c.mid),
        })),
      ]);
    }
    if (body.type === 'l2Book') {
      const found = HL_XYZ_COINS.find(c => c.coin === body.coin) ?? HL_XYZ_COINS[0]!;
      const d = makeDepth(found.mid);
      return json({
        levels: [
          d.bids.map(([px, sz]) => ({ px, sz })),
          d.asks.map(([px, sz]) => ({ px, sz })),
        ],
      });
    }
  }
  return new Response('{}', { status: 404 });
}) as typeof fetch;

const store = openStore(join(dir, 'executor.sqlite'));
const { binance, bybit } = createSimulatedVenues(Date.now);
const executor = createExecutor({ store, connectors: [binance, bybit] });
if (!executor.acquire()) throw new Error('写入租约被占用');
// 预置一笔 live KORU/EWY 样例持仓（与 mockPositions 及 demo-oil-bn 账户键保持一致），方便离线浏览器直接验收 EWY 单腿调仓预览与配置
{
  const seedStore = openExDivStore(dir);
  const now = Date.now();
  const demoBnKey = createHash('sha256')
    .update(JSON.stringify(['oil', 'demo-oil-bn', 'standard', 'mainnet', 'demo-oil-api-key-123456']))
    .digest('hex')
    .slice(0, 32);
  seedStore.saveAccountKey('binance', demoBnKey);
  seedStore.upsertPosition({
    id: 'exp-deadbeef0001',
    revision: 1,
    eventId: 'seed-a-koru-ewy-2026-12-29',
    eventName: 'KORU 3x 多韩国 / EWY 对冲',
    path: 'A',
    mode: 'live',
    status: 'open',
    leg1Venue: 'binance',
    leg1Symbol: 'KORUUSDT',
    leg1Side: 'short',
    leg1Qty: '1000',
    leg1EntryPrice: 5.8,
    leg1ClosePrice: null,
    leg2Venue: 'binance',
    leg2Symbol: 'EWYUSDT',
    leg2Side: 'long',
    leg2Qty: '135',
    leg2EntryPrice: 120.8,
    leg2ClosePrice: null,
    notionalLeg1Usd: 5840,
    initialLeg2NotionalUsd: 17520,
    mergedSlices: 1,
    estimatedPnlUsd: 320,
    realizedPnlUsd: null,
    attentionReason: null,
    openedAt: now - 3_600_000,
    closedAt: null,
    updatedAt: now - 3_600_000,
  });
  seedStore.close();
}

const exdivArb = openExDivArb({
  dataDir: dir,
  oilBinanceBinding: { venue: 'binance', environment: 'mainnet', accountId: 'demo-oil-bn', accountMode: 'standard', credentialVersion: 1 },
  oilBinanceCredentials: { apiKey: 'demo-oil-api-key-123456', apiSecret: 'demo-oil-api-secret-123456' },
  fetchImpl: fakeFetch,
  checkRemoteBinanceL205: false,
  intervalMs: 60_000,
});
if (!exdivArb.engine) throw new Error(`除息套利本地预览初始化失败：${exdivArb.degradedReason ?? 'unknown'}`);
const engine = exdivArb.engine;

// 初始化切换到 live 模式并预拉一次离线替身行情与 KORU.csv 快照，方便浏览器直接验收 EWY 实盘调仓与设置面板
const initCtrl = new AbortController();
await engine.refreshQuotes(initCtrl.signal);
await engine.refreshKoruHoldings(initCtrl.signal);
engine.saveSettings({
  expectedRevision: 1,
  settings: { mode: 'live' },
}, 'dev-init-settings-0000-000000000001', 'dev-bootstrap');

const runtime = runExecutor({
  executor,
  store,
  dir,
  port,
  app,
  passes: [],
  tradeRequests: { 'exdiv-arb': exdivArbTradeRequests(engine) },
  ...demoHttp(executor, {
    modules: [exdivArbHttp(engine)],
    flags: { exdivArb: true },
  }),
  startedMessage: `除息套利本地预览（替身后端）已启动，数据目录 ${dir}`,
  background: ctx => [exdivArb.loop(ctx)],
});

let loginUrl = '';
for (let i = 0; i < 100 && !loginUrl; i++) {
  try { loginUrl = readFileSync(join(dir, 'access-url'), 'utf8').trim().split(/\r?\n/).at(-1)!; }
  catch { await new Promise(resolve => setTimeout(resolve, 50)); }
}
process.stdout.write(`除息套利本地预览已启动：\n  登录链接：${loginUrl}\n  页面地址：http://127.0.0.1:${port}/#/exdiv-arb\n`);

const stop = async () => {
  await exdivArb.drain().catch(() => undefined);
  await runtime.shutdown('signal');
  rmSync(dir, { recursive: true, force: true });
  process.exit(0);
};
process.once('SIGINT', () => { void stop(); });
process.once('SIGTERM', () => { void stop(); });
