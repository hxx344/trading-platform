// Var 标的筛选与原生跨所（Variational + 详情）本地替身预览：只启模拟执行器与替身数据源，不连真实网络。
//   pnpm build:web; node scripts/dev-var-screener.ts [--port 4735]
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { createExecutor } from '../src/executor.ts';
import { createVariationalSession } from '../src/monitor/variational-session.ts';
import { createNativeSpreadDetails } from '../src/native-spread/details.ts';
import { NATIVE_BASES, NATIVE_SYMBOLS } from '../src/live/native-symbols.ts';
import { runExecutor } from '../src/runtime.ts';
import { SimulatedVenue } from '../src/sim-venue.ts';
import { createSimulatedVenues, SIM_BINDINGS } from '../src/simulation.ts';
import { openStore } from '../src/store.ts';
import { loadWebApp } from '../src/web-assets.ts';
import { createVarScreenerModule, varScreenerHttp } from '../src/service/var-screener.ts';
import { registerModuleHttp } from '../src/service/module-routes.ts';
import { fakeVarScreener } from '../test/var-screener-fake.ts';
import { createNativeRules } from '../src/native-spread/rules.ts';

const { values } = parseArgs({ options: { port: { type: 'string', default: '4735' } } });
const port = Number(values.port);
if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('--port 无效');

const app = loadWebApp();
const dir = mkdtempSync(join(tmpdir(), 'tp-dev-var-screener-'));
const store = openStore(join(dir, 'executor.sqlite'));
const { binance, bybit, aster, asterTrading } = createSimulatedVenues(Date.now);
const ethRules = { kind: 'linear-perpetual' as const, settleAsset: 'USDT' as const, contractSize: '1', tickSize: '0.01', quantityStep: '0.001', minQuantity: '0.001', maxQuantity: '10000', maxMarketQuantity: '1000', minNotional: '5', catalogVersion: 'sim-1' };
const eqRules = { kind: 'linear-perpetual' as const, assetClass: 'equity' as const, settleAsset: 'USDT' as const, contractSize: '1', tickSize: '0.01', quantityStep: '0.1', minQuantity: '0.1', maxQuantity: '100000', maxMarketQuantity: '10000', minNotional: '5', catalogVersion: 'sim-eq-1' };
binance.listInstrument({ ...ethRules, symbol: 'ETHUSDT' }, { bid: '2679.70', ask: '2679.90' });
bybit.listInstrument({ ...ethRules, symbol: 'ETHUSDT' }, { bid: '2680.10', ask: '2680.30' });
binance.listInstrument({ ...eqRules, symbol: 'INTCUSDT' }, { bid: '59.14', ask: '59.16' });
bybit.listInstrument({ ...eqRules, symbol: 'INTCUSDT' }, { bid: '59.13', ask: '59.17' });
binance.listInstrument({ ...eqRules, symbol: 'EIDOUSDT' }, { bid: '11.03', ask: '11.05' });
bybit.listInstrument({ ...eqRules, symbol: 'EIDOUSDT' }, { bid: '11.03', ask: '11.05' });
for (const sym of ['ETHUSDT', 'INTCUSDT', 'EIDOUSDT']) {
  binance.accounts.get(SIM_BINDINGS[0].accountId)!.positionModes[sym] = 'one-way';
  bybit.accounts.get(SIM_BINDINGS[1].accountId)!.positionModes[sym] = 'one-way';
}

const varAddr = '0x9999000011112222333344445555666677778888';
const variational = new SimulatedVenue('variational', () => Date.now());
const varRules = { kind: 'linear-perpetual' as const, settleAsset: 'USDC' as const, contractSize: '1', tickSize: '0.0001', quantityStep: '0.001', minQuantity: '0.001', maxQuantity: '10000', maxMarketQuantity: '1000', minNotional: '0', catalogVersion: 'sim-var-1' };
const varEqRules = { kind: 'linear-perpetual' as const, assetClass: 'equity' as const, settleAsset: 'USDC' as const, contractSize: '1', tickSize: '0.0001', quantityStep: '0.1', minQuantity: '0.1', maxQuantity: '10000', maxMarketQuantity: '10000', minNotional: '0', catalogVersion: 'sim-var-eq-1' };
variational.listInstrument({ ...varRules, symbol: 'BTCUSDT' }, { bid: '59858.0', ask: '59862.0' });
variational.listInstrument({ ...varRules, symbol: 'ETHUSDT' }, { bid: '2679.8', ask: '2680.2' });
variational.listInstrument({ ...varEqRules, symbol: 'INTCUSDT' }, { bid: '59.10', ask: '59.14' });
variational.listInstrument({ ...varEqRules, symbol: 'EIDOUSDT' }, { bid: '11.035', ask: '11.045' });
binance.setBook('BTCUSDT', { bid: '59850.0', ask: '59852.0' });
bybit.setBook('BTCUSDT', { bid: '59861.0', ask: '59865.0' });
variational.openAccount(varAddr, { BTCUSDT: 'one-way', ETHUSDT: 'one-way', INTCUSDT: 'one-way', EIDOUSDT: 'one-way' });

const fakeJson = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const fakeVarFetch = async (url: string, init: RequestInit = {}) => {
  const path = new URL(url).pathname;
  if (path === '/api/me') {
    const cookie = new Headers(init.headers).get('cookie') ?? '';
    const match = /(?:^|;\s*)vr-token=([^;]+)/.exec(cookie);
    return fakeJson({ token: match?.[1] ?? '', address: varAddr });
  }
  if (path === '/api/auth/refresh') {
    const b64u = (obj: unknown) => Buffer.from(JSON.stringify(obj)).toString('base64url');
    const nextToken = `${b64u({ alg: 'HS256', typ: 'JWT' })}.${b64u({ exp: Math.floor(Date.now() / 1000) + 3600, sub: 'dev', address: varAddr })}.devsig`;
    return new Response(JSON.stringify({ token: nextToken }), {
      status: 200,
      headers: { 'content-type': 'application/json', 'set-cookie': `vr-token=${nextToken}; Path=/; HttpOnly` },
    });
  }
  if (path === '/api/funding/v2') {
    const sym = new URL(url).searchParams.get('underlying') ?? 'BTC';
    const intervalS = sym === 'BTC' || sym === 'ETH' || sym === 'INTC' || sym === 'EIDO' ? 28_800 : sym === 'ALT1' ? 14_400 : 3_600;
    const rate = sym === 'ETH' ? '0.09198' : sym === 'INTC' ? '0' : sym === 'EIDO' ? '0.02' : '0.1095';
    return fakeJson({ underlying: sym, predicted_funding_rate: rate, funding_interval_s: intervalS, next_funding_time: (Math.floor(Date.now() / 3_600_000) + 1) * 3_600_000 });
  }
  if (path === '/api/quotes/indicative') {
    const body = JSON.parse(String(init.body ?? '{}')) as { instrument?: Record<string, unknown>; qty?: string };
    const base = String(body.instrument?.underlying ?? 'BTC');
    const isEth = base === 'ETH';
    const isIntc = base === 'INTC';
    const isEido = base === 'EIDO';
    const [bid, ask, mark, step] = isEth
      ? ['2679.8', '2680.2', '2680.0', '0.001']
      : isIntc
        ? ['59.10', '59.14', '59.12', '0.1']
        : isEido
          ? ['11.035', '11.045', '11.04', '0.1']
          : ['59858.0', '59862.0', '59860.0', '0.001'];
    return fakeJson({
      quote_id: `dev-q-${Date.now()}`,
      instrument: body.instrument ?? { underlying: base, instrument_type: 'perpetual_future', settlement_asset: 'USDC', funding_interval_s: 3600 },
      qty: body.qty ?? '1',
      bid,
      ask,
      mark_price: mark,
      timestamp: new Date().toISOString(),
      qty_limits: { bid: { min_qty: step, max_qty: '10000', min_qty_tick: step }, ask: { min_qty: step, max_qty: '10000', min_qty_tick: step } },
    });
  }
  return fakeJson({}, 404);
};

const fakePublicFetch = async (url: string) => {
  const u = new URL(url);
  const sym = (u.searchParams.get('symbol') ?? u.searchParams.get('instId') ?? 'BTCUSDT').toUpperCase();
  const baseSym = sym.replace(/(?:-USDT-SWAP|USDT)$/, '');
  const isEth = baseSym === 'ETH';
  const isIntc = baseSym === 'INTC';
  const isEido = baseSym === 'EIDO';
  const mid = isEth ? 2680 : isIntc ? 59.15 : isEido ? 11.04 : 59855;
  const step = isEth ? 0.4 : isIntc ? 0.01 : isEido ? 0.005 : 4;
  const levelQty = (i: number) => isEth ? String((4 + i * 3).toFixed(2)) : (isIntc || isEido) ? String(60 + i * 40) : String((0.2 + i * 0.25).toFixed(2));
  const bids = Array.from({ length: 10 }, (_, i) => [String((mid - (i + 0.5) * step).toFixed(isEido ? 3 : 2)), levelQty(i)]);
  const asks = Array.from({ length: 10 }, (_, i) => [String((mid + (i + 0.5) * step).toFixed(isEido ? 3 : 2)), levelQty(i)]);
  if (u.hostname === 'fapi.binance.com' && u.pathname === '/fapi/v1/depth') return fakeJson({ E: Date.now() - 200, bids, asks });
  if (u.hostname === 'fapi.binance.com' && u.pathname === '/fapi/v1/premiumIndex') return fakeJson({ symbol: sym, markPrice: String(mid), indexPrice: String(mid - (isIntc || isEido ? 0.01 : 0.5)), lastFundingRate: isEth ? '0.00009' : isIntc ? '0.00003' : isEido ? '0.00008' : '0.00010', nextFundingTime: (Math.floor(Date.now() / 3_600_000) + 1) * 3_600_000, time: Date.now() });
  if (u.hostname === 'fapi.binance.com' && u.pathname === '/fapi/v1/fundingInfo') return fakeJson([]);
  if (u.hostname === 'api.bybit.com' && u.pathname === '/v5/market/orderbook') return fakeJson({ retCode: 0, result: { s: sym, b: bids, a: asks, ts: Date.now() - 150 } });
  if (u.hostname === 'api.bybit.com' && u.pathname === '/v5/market/tickers') return fakeJson({ retCode: 0, result: { list: [{ symbol: sym, bid1Price: bids[0]![0], ask1Price: asks[0]![0], markPrice: String(mid), indexPrice: String(mid), fundingRate: isEth ? '0.00012' : isIntc ? '0.00004' : '0.00011', fundingIntervalHour: '8', nextFundingTime: String((Math.floor(Date.now() / 3_600_000) + 1) * 3_600_000) }] } });
  if (u.hostname === 'api.bybit.com' && u.pathname === '/v5/market/instruments-info') return fakeJson({ retCode: 0, result: { list: [{ symbol: sym, fundingInterval: 480, lotSizeFilter: { qtyStep: isIntc || isEido ? '0.1' : '0.001', minOrderQty: isIntc || isEido ? '0.1' : '0.001', maxOrderQty: '10000' }, priceFilter: { tickSize: '0.01' } }] } });
  if (u.hostname === 'www.okx.com' && u.pathname === '/api/v5/market/books') return fakeJson({ code: '0', data: [{ instId: sym, bids: bids.map(b => [...b, '0', '1']), asks: asks.map(a => [...a, '0', '1']), ts: String(Date.now() - 120) }] });
  if (u.hostname === 'www.okx.com' && u.pathname === '/api/v5/public/funding-rate') return fakeJson({ code: '0', data: [{ instId: sym, fundingRate: isEth ? '0.00010' : isIntc ? '0.00005' : '0.00013', fundingTime: String((Math.floor(Date.now() / 3_600_000) + 1) * 3_600_000), nextFundingTime: String((Math.floor(Date.now() / 3_600_000) + 9) * 3_600_000) }] });
  if (u.hostname === 'www.okx.com' && u.pathname === '/api/v5/public/mark-price') return fakeJson({ code: '0', data: [{ instId: sym, markPx: String(mid), ts: String(Date.now()) }] });
  if (u.hostname === 'www.okx.com' && u.pathname === '/api/v5/public/instruments') return fakeJson({ code: '0', data: [{ instId: sym, instType: 'SWAP', ctType: 'linear', settleCcy: 'USDT', ctValCcy: baseSym, ctVal: '1', ctMult: '1', state: 'live', expTime: '', lotSz: '1', minSz: '1', maxMktSz: '1000', tickSz: '0.1' }] });
  return fakeJson({}, 404);
};

const executor = createExecutor({ store, nativeRules: createNativeRules, connectors: [binance, bybit, variational], transfers: aster, adl: asterTrading, positions: asterTrading });
if (!executor.acquire()) throw new Error('写入租约被占用');
for (const binding of SIM_BINDINGS) executor.registerAccount(binding);

const screener = createVarScreenerModule(fakeVarScreener(), dir);
const varSession = createVariationalSession({
  dir,
  fetcher: fakeVarFetch as never,
  onChange: () => {
    const creds = varSession.tradingCredentials();
    if (!creds) executor.unregisterAccount('variational');
    else executor.registerAccount({ venue: 'variational', environment: 'simulated', accountId: creds.address ?? varAddr, accountMode: 'one-way', credentialVersion: creds.credentialVersion });
  },
  log: line => process.stdout.write(`[替身Var会话] ${line}\n`),
});

// Override simulated variational.available() to mirror Var token session removal in UI preview
(variational as { available?: () => boolean }).available = () => varSession.tradingCredentials() !== null;
const nativeDetails = createNativeSpreadDetails({
  fetchImpl: fakePublicFetch as never,
  variationalFetch: fakeVarFetch as never,
  variationalSession: varSession,
  connectors: [binance, bybit, variational],
  accounts: () => (store.db.prepare('SELECT venue, environment, account_id, account_mode, credential_version FROM accounts WHERE environment = ?').all('simulated') as { venue: 'binance' | 'bybit' | 'variational'; environment: 'simulated'; account_id: string; account_mode: 'standard' | 'unified' | 'one-way'; credential_version: number }[])
    .map(r => ({ venue: r.venue, environment: r.environment, accountId: r.account_id, accountMode: r.account_mode, credentialVersion: r.credential_version })),
  varScreenerDetail: base => screener.listingDetail(base),
});

const run = runExecutor({
  executor,
  store,
  dir,
  port,
  app,
  passes: ['jobs', 'transfers'],
  views: {
    moduleHttp: registerModuleHttp([varScreenerHttp(() => screener.views)]),
    nativeSpread: {
      varSession: {
        view: () => varSession.tradingView(),
        update: async body => { await varSession.update(body); return varSession.tradingView(); },
        refreshNow: async body => { const r = await varSession.refreshNow(body); return { ...varSession.tradingView(), rotated: r.rotated }; },
        remove: body => varSession.remove(body),
      },
      symbols: () => {
        const live = screener.nativeBases();
        const bases = live ?? [...NATIVE_BASES];
        return { symbols: bases.map(b => `${b}USDT`), bases, core: [...NATIVE_SYMBOLS], source: live ? 'var-screener' : 'static' };
      },
      details: (input, sig) => nativeDetails(input, sig),
    },
  },
  startedMessage: `Var 标的筛选与原生跨所预览（替身数据）已启动，数据目录 ${dir}`,
  background: context => [
    screener.run(context),
    executor.nativeLoop(context),
    varSession.loop(context),
  ],
  onStopping: () => varSession.stop(),
});

let link = '';
for (let i = 0; i < 100 && !link; i++) {
  try { link = readFileSync(join(dir, 'access-url'), 'utf8').trim().split('\n').at(-1)!; }
  catch { await new Promise(resolve => setTimeout(resolve, 50)); }
}
process.stdout.write(link ? `登录链接：${link}\n登录后打开：http://127.0.0.1:${port}/#/var-screener\n按 Ctrl+C 停止（临时数据目录随之删除）\n` : '未能读到登录链接\n');
await run.done;
store.close();
rmSync(dir, { recursive: true, force: true });
