// 除息套利页（#/exdiv-arb，docs/exdiv-arb.md）本地替身预览：零外网、零真实密钥，预置路径 A/B/C 实时行情与双腿模拟执行。
//   pnpm build:web; node scripts/dev-exdiv-arb.ts [--port 4742] [--phase pre|entry|frozen|rebalance|post]
// KORU 单次调仓计划的五个阶段靠模块内的虚拟时钟切换：启动时用 --phase，运行中登录后访问
//   GET /api/exdiv-arb/dev/phase?to=<阶段>（仅本替身提供，正式服务没有这条路由）。
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { createExecutor } from '../src/executor.ts';
import { KORU_PLAN_EVENT_ID } from '../src/exdiv-arb/calendar.ts';
import { exdivArbHttp, exdivArbTradeRequests } from '../src/exdiv-arb/http.ts';
import type { ModuleHttp } from '../src/module-routes.ts';
import { runExecutor } from '../src/runtime.ts';
import { openExDivArb } from '../src/service/exdiv-arb.ts';
import { createSimulatedVenues } from '../src/simulation.ts';
import { openStore } from '../src/store.ts';
import { loadWebApp } from '../src/web-assets.ts';
import { demoHttp } from './demo-http.ts';

const { values } = parseArgs({ options: { port: { type: 'string', default: '4742' }, phase: { type: 'string' } } });
const port = Number(values.port);
if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('--port 无效');

const PHASES = ['pre', 'entry', 'frozen', 'rebalance', 'post'] as const;
type DevPhase = typeof PHASES[number];
const isPhase = (value: unknown): value is DevPhase => PHASES.includes(value as DevPhase);
if (values.phase !== undefined && !isPhase(values.phase)) throw new Error(`--phase 须为 ${PHASES.join('|')}`);

// 只有除息套利模块用这只虚拟时钟；登录会话与 HTTP 宿主仍用系统时钟。
let clockOffsetMs = 0;
const now = () => Date.now() + clockOffsetMs;

const app = loadWebApp();
const dir = mkdtempSync(join(tmpdir(), 'tp-dev-exdiv-arb-'));

const BN_PRICES: Record<string, { mid: number; funding: number; vol: number; step: string; tick: string }> = {
  SOXSUSDT: { mid: 52.08, funding: 0.0001, vol: 1_850_000_000, step: '0.1', tick: '0.01' },
  SOXLUSDT: { mid: 32.9, funding: 0.0001, vol: 6_180_000_000, step: '0.1', tick: '0.01' },
  SQQQUSDT: { mid: 47.82, funding: -0.00015, vol: 146_000_000, step: '0.01', tick: '0.01' },
  TQQQUSDT: { mid: 45.98, funding: 0.0001, vol: 319_000_000, step: '0.01', tick: '0.01' },
  TMFUSDT: { mid: 29.83, funding: 0.00005, vol: 22_000_000, step: '0.01', tick: '0.01' },
  TBTUSDT: { mid: 38.15, funding: -0.0001, vol: 18_000_000, step: '0.01', tick: '0.01' },
  NVDUSDT: { mid: 6.21, funding: -0.00054, vol: 95_000_000, step: '0.1', tick: '0.001' },
  NVDLUSDT: { mid: 9.63, funding: 0, vol: 210_000_000, step: '0.1', tick: '0.01' },
  TSLLUSDT: { mid: 14.20, funding: 0.0001, vol: 48_000_000, step: '0.01', tick: '0.01' },
  TSLAUSDT: { mid: 370, funding: 0.0001, vol: 350_000_000, step: '0.01', tick: '0.01' },
  BITOUSDT: { mid: 10.24, funding: 0.0001, vol: 10_000_000, step: '0.01', tick: '0.01' },
  BTCUSDT: { mid: 80_000, funding: 0.0001, vol: 2_000_000_000, step: '0.001', tick: '0.1' },
  URNMUSDT: { mid: 36.76, funding: 0.0001, vol: 12_000_000, step: '0.01', tick: '0.01' },
  EWZUSDT: { mid: 30.43, funding: 0.0001, vol: 45_000_000, step: '0.1', tick: '0.01' },
  EWYUSDT: { mid: 145.42, funding: 0.0001, vol: 225_000_000, step: '0.01', tick: '0.01' },
  KORUUSDT: { mid: 153.9, funding: -0.0002, vol: 96_000_000, step: '0.01', tick: '0.01' },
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
  { coin: 'xyz:EWY', mid: 145.38, funding: 0.000012, vol: 38_000_000, oi: 21_200_000, szDecimals: 2 },
  { coin: 'xyz:EWJ', mid: 88.08, funding: 0.00001, vol: 8_400_000, oi: 5_400_000, szDecimals: 2 },
  { coin: 'xyz:EWT', mid: 84.02, funding: 0.00001, vol: 4_200_000, oi: 2_100_000, szDecimals: 2 },
  { coin: 'xyz:XLE', mid: 62.26, funding: 0.000012, vol: 14_000_000, oi: 6_900_000, szDecimals: 2 },
];

// KORU 调仓计划替身：两次收盘的指数价，以及各阶段的盘中价（EWY 涨 2%，KORU 按 3 倍涨 6% 外加几个基点的跟踪误差）。
const PLAN_CLOSES: Record<'anchor' | 'rebalance', Record<string, string>> = {
  anchor: { KORUUSDT: '150.00', EWYUSDT: '144.00' },
  rebalance: { KORUUSDT: '159.05', EWYUSDT: '146.88' },
};
const PLAN_MIDS: Record<'before' | 'after', Record<string, number>> = {
  before: { KORUUSDT: 153.9, EWYUSDT: 145.42 },
  after: { KORUUSDT: 159.6, EWYUSDT: 147.3 },
};
let planCloseTimes: { anchor: number; rebalance: number } | null = null;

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

const fakeFetch: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
  const json = (data: unknown) => new Response(JSON.stringify(data), { status: 200, headers: { 'content-type': 'application/json' } });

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
    // KORU 的指数价略高于标记价，页面上能看到负的溢价指数。
    const indexPrice = sym === 'KORUUSDT' ? info.mid * 1.0008 : info.mid;
    return json({
      symbol: sym, markPrice: String(info.mid), indexPrice: indexPrice.toFixed(4),
      lastFundingRate: String(info.funding), nextFundingTime: now() + 3_600_000,
    });
  }
  if (url.includes('/fapi/v1/indexPriceKlines')) {
    const params = new URL(url).searchParams;
    const pair = params.get('pair') ?? '';
    const openTime = Number(params.get('startTime'));
    const which = planCloseTimes?.anchor === openTime + 60_000 ? 'anchor'
      : planCloseTimes?.rebalance === openTime + 60_000 ? 'rebalance' : null;
    const close = which ? PLAN_CLOSES[which][pair] : undefined;
    return json(close ? [[openTime, close, close, close, close, '0', openTime + 59_999]] : []);
  }
  if (url.includes('/fapi/v1/fundingRate')) {
    const params = new URL(url).searchParams;
    const sym = params.get('symbol') ?? '';
    const info = BN_PRICES[sym];
    const rows: unknown[] = [];
    const step = 8 * 3_600_000;
    for (let at = Math.ceil(Number(params.get('startTime')) / step) * step; info && at <= now(); at += step) {
      rows.push({ symbol: sym, fundingTime: at, fundingRate: String(info.funding), markPrice: String(info.mid) });
    }
    return json(rows);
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
const exdivArb = openExDivArb({
  dataDir: dir,
  oilBinanceBinding: { venue: 'binance', environment: 'mainnet', accountId: 'demo-oil-bn', accountMode: 'standard', credentialVersion: 1 },
  oilBinanceCredentials: { apiKey: 'demo-oil-api-key-123456', apiSecret: 'demo-oil-api-secret-123456' },
  fetchImpl: fakeFetch,
  checkRemoteBinanceL205: false,
  intervalMs: 60_000,
  now,
});
if (!exdivArb.engine) throw new Error(`除息套利本地预览初始化失败：${exdivArb.degradedReason ?? 'unknown'}`);
const engine = exdivArb.engine;

// 初始化切换到 shadow 模式并预拉一次离线替身行情，方便浏览器直接预览与下单验证
const initCtrl = new AbortController();
await engine.refreshQuotes(initCtrl.signal);
engine.saveSettings({
  expectedRevision: 1,
  settings: { mode: 'shadow' },
}, 'dev-init-settings-0000-000000000001', 'dev-bootstrap');

/** 把虚拟时钟摆到 KORU 调仓计划的指定阶段，并立即刷新行情、触发一次价格采集与调仓判定。 */
async function setPhase(phase: DevPhase): Promise<{ phase: DevPhase; now: number }> {
  const plan = engine.stateView().events.find(row => row.event.id === KORU_PLAN_EVENT_ID)?.event.rebalancePlan;
  if (!plan) throw new Error('替身库里没有 KORU 调仓计划事件');
  planCloseTimes = { anchor: plan.anchorCloseUtcMs, rebalance: plan.rebalanceCloseUtcMs };
  const target = phase === 'pre' ? Math.min(Date.now(), plan.anchorCloseUtcMs - 2 * 86_400_000)
    : phase === 'entry' ? plan.anchorCloseUtcMs + 6 * 3_600_000
      : phase === 'frozen' ? plan.rebalanceCloseUtcMs - 5 * 60_000
        : phase === 'rebalance' ? plan.rebalanceCloseUtcMs + 5 * 60_000
          : plan.rebalanceCloseUtcMs + 45 * 60_000;
  clockOffsetMs = target - Date.now();
  const mids = PLAN_MIDS[phase === 'rebalance' || phase === 'post' ? 'after' : 'before'];
  for (const [symbol, mid] of Object.entries(mids)) BN_PRICES[symbol]!.mid = mid;
  const ctrl = new AbortController();
  await engine.refreshQuotes(ctrl.signal);
  await engine.evaluateRebalancePlans(ctrl.signal);
  return { phase, now: now() };
}
if (isPhase(values.phase)) await setPhase(values.phase);

const devHttp: ModuleHttp = {
  key: 'exdivArbDev',
  enabled: () => true,
  routes: [{
    method: 'GET',
    path: '/api/exdiv-arb/dev/phase',
    async handle(request) {
      const to = request.url.searchParams.get('to');
      if (!isPhase(to)) return { status: 400, body: { code: 'invalid_phase', message: `to 须为 ${PHASES.join('|')}` } };
      return { status: 200, body: await setPhase(to) };
    },
  }],
};

const runtime = runExecutor({
  executor,
  store,
  dir,
  port,
  app,
  passes: [],
  tradeRequests: { 'exdiv-arb': exdivArbTradeRequests(engine) },
  ...demoHttp(executor, {
    modules: [exdivArbHttp(engine), devHttp],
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
