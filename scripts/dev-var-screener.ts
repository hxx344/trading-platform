// Var 标的筛选与原生跨所（Variational + 详情）本地替身预览：只启模拟执行器与替身数据源，不连真实网络。
//   pnpm build:web; node scripts/dev-var-screener.ts [--port 4735]
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { ContractError } from '../src/contracts.ts';
import { createExecutor } from '../src/executor.ts';
import type { HyperliquidContract } from '../src/live/hyperliquid-market.ts';
import { createVariationalSession } from '../src/monitor/variational-session.ts';
import { createNativeSpreadDetails } from '../src/native-spread/details.ts';
import { runExecutor } from '../src/runtime.ts';
import { SimulatedVenue } from '../src/sim-venue.ts';
import { createSimulatedVenues, SIM_BINDINGS } from '../src/simulation.ts';
import { openStore } from '../src/store.ts';
import { loadWebApp } from '../src/web-assets.ts';
import { createVarScreenerModule, varScreenerHttp } from '../src/service/var-screener.ts';
import { nativeSpreadModule } from '../src/native-spread/module.ts';
import { nativeSpreadExecution } from '../src/service/executor-capabilities.ts';
import { demoHttp } from './demo-http.ts';
import { fakeVarScreener, seedFakeFundingHistory } from '../test/var-screener-fake.ts';
import { fakePublicFetch } from '../test/native-public-market-fake.ts';
import { createNativeRules } from '../src/native-spread/rules.ts';

const { values } = parseArgs({ options: { port: { type: 'string', default: '4735' } } });
const port = Number(values.port);
if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('--port 无效');

const app = loadWebApp();
const dir = mkdtempSync(join(tmpdir(), 'tp-dev-var-screener-'));
const store = openStore(join(dir, 'executor.sqlite'));
const { binance, bybit } = createSimulatedVenues(Date.now);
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

// Hyperliquid 替身：模拟场所加一个只在内存里的账户卡片（不落盘、不留私钥），用来走页面流程。
const hyperliquid = new SimulatedVenue('hyperliquid', () => Date.now());
const hlRules = { kind: 'linear-perpetual' as const, settleAsset: 'USDC' as const, contractSize: '1', tickSize: '0.1', quantityStep: '0.001', minQuantity: '0.001', maxQuantity: '10000', maxMarketQuantity: '1000', minNotional: '10', catalogVersion: 'sim-hl-1' };
const hlBooks: Record<string, { bid: string; ask: string }> = { BTC: { bid: '59855', ask: '59857' }, ETH: { bid: '2679.9', ask: '2680.1' } };
for (const [base, book] of Object.entries(hlBooks)) hyperliquid.listInstrument({ ...hlRules, symbol: `${base}USDT` }, book);
let hlSaved: { address: string; updatedAt: string; version: number } | null = null, hlVersion = 0;
(hyperliquid as { available?: () => boolean }).available = () => hlSaved !== null;
const hlMask = (address: string) => `${address.slice(0, 6)}…${address.slice(-4)}`;
const hlAccount = {
  view: () => ({
    available: true, configured: hlSaved !== null, status: hlSaved ? 'ready' : 'missing', addressMasked: hlSaved ? hlMask(hlSaved.address) : null, masterMasked: null,
    agentMasked: hlSaved ? '0x19e7…0bd3' : null, validUntil: hlSaved ? new Date(Date.now() + 5 * 86_400_000).toISOString() : null, updatedAt: hlSaved?.updatedAt ?? null,
    credentialVersion: hlSaved?.version ?? 0, error: '',
  }),
  async update(body: unknown) {
    const raw = (body ?? {}) as { address?: unknown; privateKey?: unknown };
    const address = typeof raw.address === 'string' ? raw.address.trim().toLowerCase() : '';
    if (!/^0x[0-9a-f]{40}$/.test(address)) throw new ContractError(400, 'hl_account', '交易账户地址须为 0x 开头的 40 位十六进制地址');
    if (typeof raw.privateKey !== 'string' || !/^(?:0x)?[0-9a-fA-F]{64}$/.test(raw.privateKey.trim())) throw new ContractError(400, 'hl_account', 'API 钱包私钥须为 64 位十六进制');
    if (address.endsWith('dead')) throw new ContractError(400, 'hl_agent', 'Hyperliquid 未确认该 API 钱包已获授权');
    if (!hyperliquid.accounts.has(address)) hyperliquid.openAccount(address, { BTCUSDT: 'one-way', ETHUSDT: 'one-way' });
    hlSaved = { address, updatedAt: new Date().toISOString(), version: ++hlVersion };
    executor.registerAccount({ venue: 'hyperliquid', environment: 'simulated', accountId: address, accountMode: 'one-way', credentialVersion: hlSaved.version });
  },
  async remove() {
    if (!executor.unregisterAccount('hyperliquid')) throw new ContractError(409, 'account_busy', 'Hyperliquid 账户有未结束的任务，暂不能移除');
    hlSaved = null;
  },
};
const hlMarket = {
  async contract(symbol: string): Promise<HyperliquidContract> {
    const base = symbol.slice(0, -4), book = hlBooks[base];
    if (!book) throw new Error(`Hyperliquid 没有 ${base} 合约`);
    return { symbol, base, coin: base, dex: '', asset: 0, szDecimals: 3, assetClass: 'crypto', markPrice: book.bid, oraclePrice: book.bid, midPrice: null, fundingRate: '0.0000125', openInterest: '1200', maxLeverage: 20, onlyIsolated: false, receivedAt: Date.now() };
  },
  async book(coin: string) {
    const book = hlBooks[coin];
    if (!book) throw new Error(`Hyperliquid 没有 ${coin} 盘口`);
    const step = Number(book.bid) > 10_000 ? 1 : 0.1, level = (price: string, offset: number, quantity: string) => ({ price: String(Math.round((Number(price) + offset) * 10) / 10), quantity });
    return {
      coin, sourceTime: Date.now() - 300, receivedAt: Date.now(),
      bids: [level(book.bid, 0, '0.8'), level(book.bid, -step, '3'), level(book.bid, -5 * step, '40')],
      asks: [level(book.ask, 0, '0.9'), level(book.ask, step, '3'), level(book.ask, 5 * step, '40')],
    };
  },
};
// 页面录入场所替身（Aster / Bitget / Gate / Lighter / Lighter RH / Hyperliquid XYZ）：模拟场所各加一个只在内存里的账户卡片（不落盘、不留密钥），用来走页面流程。
const pagedBooks: Record<string, { bid: string; ask: string }> = { BTC: { bid: '59853', ask: '59856' }, ETH: { bid: '2679.7', ask: '2680.3' }, NVDA: { bid: '140.1', ask: '140.2' } };
type DevPagedVenue = 'aster' | 'bitget' | 'gate' | 'lighter' | 'rh-lighter' | 'hl-xyz';
const pagedSettle: Record<DevPagedVenue, 'USDT' | 'USDC' | 'USDG'> = {
  aster: 'USDT', bitget: 'USDT', gate: 'USDT', lighter: 'USDC', 'rh-lighter': 'USDG', 'hl-xyz': 'USDC',
};
function pagedVenue(venue: DevPagedVenue, masked: (body: Record<string, unknown>) => Record<string, unknown> | string) {
  const sim = new SimulatedVenue(venue, () => Date.now());
  const settleAsset = pagedSettle[venue];
  const rules = { kind: 'linear-perpetual' as const, settleAsset, contractSize: '1', tickSize: '0.1', quantityStep: '0.001', minQuantity: '0.001', maxQuantity: '10000', maxMarketQuantity: '1000', minNotional: '5', catalogVersion: `sim-${venue}-1` };
  for (const [base, book] of Object.entries(pagedBooks)) {
    if (venue === 'hl-xyz' && base !== 'NVDA') continue;
    sim.listInstrument({ ...rules, ...(base === 'NVDA' ? { assetClass: 'equity' as const } : {}), symbol: `${base}USDT` }, book);
  }
  let saved: { id: string; fields: Record<string, unknown>; savedAt: string; version: number } | null = null, version = 0;
  (sim as { available?: () => boolean }).available = () => saved !== null;
  const account = {
    view: () => ({ available: true, configured: saved !== null, status: saved ? 'ready' : 'missing', ...(saved?.fields ?? {}), savedAt: saved?.savedAt ?? null, credentialVersion: saved?.version ?? 0, warnings: [], error: '' }),
    async update(body: unknown) {
      const fields = masked((body ?? {}) as Record<string, unknown>);
      if (typeof fields === 'string') throw new ContractError(400, `${venue}_account`, fields);
      const id = `${venue}-sim-account`;
      if (!sim.accounts.has(id)) sim.openAccount(id, venue === 'hl-xyz' ? { NVDAUSDT: 'one-way' } : { BTCUSDT: 'one-way', ETHUSDT: 'one-way', NVDAUSDT: 'one-way' });
      saved = { id, fields, savedAt: new Date().toISOString(), version: ++version };
      executor.registerAccount({ venue, environment: 'simulated', accountId: id, accountMode: 'one-way', credentialVersion: saved.version });
    },
    async remove() {
      if (!executor.unregisterAccount(venue)) throw new ContractError(409, 'account_busy', `${venue} 账户有未结束的任务，暂不能移除`);
      saved = null;
    },
  };
  const market = {
    async contract(symbol: string) {
      const base = symbol.slice(0, -4);
      const book = (venue === 'hl-xyz' && base !== 'NVDA') ? undefined : pagedBooks[base];
      if (!book) throw new Error(`${venue} 没有 ${symbol} 合约`);
      const rate = venue === 'aster' ? '0.00005' : venue === 'bitget' ? '-0.000128' : venue === 'gate' ? '0.0001' : '0.000015';
      const interval = venue === 'aster' || venue === 'gate' ? 8 : venue === 'bitget' ? 4 : 1;
      return { markPrice: book.bid, indexPrice: book.bid, fundingRate: rate, fundingIntervalHours: interval, nextFundingAt: Date.now() + 3_600_000 };
    },
    async book(symbol: string) {
      const base = symbol.slice(0, -4);
      const book = (venue === 'hl-xyz' && base !== 'NVDA') ? undefined : pagedBooks[base];
      if (!book) throw new Error(`${venue} 没有 ${symbol} 盘口`);
      const level = (price: string, offset: number, quantity: string) => ({ price: String(Math.round((Number(price) + offset) * 10) / 10), quantity });
      return { sourceTime: Date.now() - 300, bids: [level(book.bid, 0, '0.8'), level(book.bid, -1, '3')], asks: [level(book.ask, 0, '0.9'), level(book.ask, 1, '3')] };
    },
  };
  return { sim, account, market };
}
const text = (value: unknown) => typeof value === 'string' ? value.trim() : '';
const okxSimVenue = new SimulatedVenue('okx', () => Date.now());
const okxRules = { kind: 'linear-perpetual' as const, settleAsset: 'USDT' as const, contractSize: '1', tickSize: '0.1', quantityStep: '0.001', minQuantity: '0.001', maxQuantity: '10000', maxMarketQuantity: '1000', minNotional: '5', catalogVersion: 'sim-okx-1' };
for (const [base, book] of Object.entries(pagedBooks)) {
  okxSimVenue.listInstrument({ ...okxRules, ...(base === 'NVDA' ? { assetClass: 'equity' as const } : {}), symbol: `${base}USDT` }, book);
}
let okxSaved: { id: string; apiKeyMasked: string; userIdMasked: string; accountMode: 'cross' | 'isolated'; savedAt: string; version: number } | null = null, okxVersion = 0;
(okxSimVenue as { available?: () => boolean }).available = () => okxSaved !== null;
const okxSimAccount = {
  view: () => ({
    available: true, configured: okxSaved !== null, status: okxSaved ? 'ready' : 'missing', managed: false,
    apiKeyMasked: okxSaved?.apiKeyMasked ?? null, userIdMasked: okxSaved?.userIdMasked ?? null, accountMode: okxSaved?.accountMode ?? null,
    savedAt: okxSaved?.savedAt ?? null, credentialVersion: okxSaved?.version ?? 0, warnings: [], versionUnsaved: false, error: '',
  }),
  async update(body: unknown) {
    const raw = (body ?? {}) as Record<string, unknown>;
    const apiKey = text(raw.apiKey), apiSecret = text(raw.apiSecret), passphrase = typeof raw.passphrase === 'string' ? raw.passphrase : '';
    const accountMode = raw.accountMode === 'isolated' ? 'isolated' : 'cross';
    if (!apiKey || !apiSecret || passphrase.length < 8) throw new ContractError(400, 'okx_account', 'API Key、API Secret 与 8 位以上 Passphrase 都要填');
    if (apiKey.endsWith('dead')) throw new ContractError(400, 'okx_denied', 'OKX 拒绝了这组凭据：API Key 无效或已失效');
    const id = 'okx-sim-account';
    if (!okxSimVenue.accounts.has(id)) okxSimVenue.openAccount(id, { BTCUSDT: 'one-way', ETHUSDT: 'one-way', NVDAUSDT: 'one-way' });
    okxSaved = {
      id,
      apiKeyMasked: apiKey.length > 8 ? `${apiKey.slice(0, 4)}…${apiKey.slice(-4)}` : `${apiKey.slice(0, 1)}…`,
      userIdMasked: '5511…8899',
      accountMode,
      savedAt: new Date().toISOString(),
      version: ++okxVersion,
    };
    executor.registerAccount({ venue: 'okx', environment: 'simulated', accountId: id, accountMode, credentialVersion: okxSaved.version });
  },
  async remove() {
    if (!executor.unregisterAccount('okx')) throw new ContractError(409, 'account_busy', 'OKX 账户有未结束的任务，暂不能移除');
    okxSaved = null;
  },
};
const devCexAccounts = () => ({
  binance: { venue: 'binance', managedByOil: true, oilDisabled: false, active: true, accountIdMasked: 'sim-…-bn', accountMode: 'standard' },
  bybit: { venue: 'bybit', managedByOil: true, oilDisabled: false, active: true, accountIdMasked: 'sim-…-bb', accountMode: 'unified' },
  okx: { venue: 'okx', managedByOil: false, oilDisabled: false, active: false, accountIdMasked: null, accountMode: null },
});
const asterSim = pagedVenue('aster', body => {
  const user = text(body.user).toLowerCase(), signer = text(body.signer).toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(user) || !/^0x[0-9a-f]{40}$/.test(signer) || user === signer) return '交易账户地址与 API 钱包地址须为不同的 0x 地址';
  if (!/^(?:0x)?[0-9a-fA-F]{64}$/.test(text(body.privateKey))) return 'API 钱包私钥须为 64 位十六进制';
  if (user.endsWith('dead')) return 'Aster 拒绝了该 API 钱包的签名请求';
  return { userMasked: `${user.slice(0, 6)}…${user.slice(-4)}`, signerMasked: `${signer.slice(0, 6)}…${signer.slice(-4)}` };
});
const bitgetSim = pagedVenue('bitget', body => {
  const apiKey = text(body.apiKey);
  if (!apiKey || !text(body.apiSecret) || !text(body.passphrase)) return 'API Key、Secret Key 与口令都要填';
  if (apiKey.endsWith('dead')) return 'Bitget 拒绝了该 API Key';
  return { apiKeyMasked: apiKey.length > 8 ? `${apiKey.slice(0, 4)}…${apiKey.slice(-4)}` : `${apiKey.slice(0, 1)}…`, userIdMasked: '1234…6789' };
});
const gateSim = pagedVenue('gate', body => {
  const apiKey = text(body.apiKey);
  if (!apiKey || !text(body.apiSecret)) return 'API Key 与 API Secret 都要填';
  if (apiKey.endsWith('dead')) return 'Gate 拒绝了该 API Key';
  return { apiKeyMasked: apiKey.length > 8 ? `${apiKey.slice(0, 4)}…${apiKey.slice(-4)}` : `${apiKey.slice(0, 1)}…`, userIdMasked: '9876…4321' };
});
const LIGHTER_MAX_ACCOUNT_INDEX = 2 ** 48 - 2;
const lighterSimFor = (venue: 'lighter' | 'rh-lighter') => pagedVenue(venue, body => {
  const accountIndex = Number(body.accountIndex), apiKeyIndex = Number(body.apiKeyIndex), pk = text(body.privateKey);
  if (!Number.isSafeInteger(accountIndex) || accountIndex < 1 || accountIndex > LIGHTER_MAX_ACCOUNT_INDEX) return `账户编号须为 1 到 ${LIGHTER_MAX_ACCOUNT_INDEX} 之间的正整数`;
  if (!Number.isSafeInteger(apiKeyIndex) || apiKeyIndex < 4 || apiKeyIndex > 254 || (venue === 'rh-lighter' && apiKeyIndex === 157)) return 'API 密钥编号不合法';
  if (!/^[0-9a-fA-F]{80}$/.test(pk)) return 'API 私钥须为 80 位十六进制（不带 0x）';
  const s = String(accountIndex);
  return { accountIndexMasked: s.length > 4 ? `${s.slice(0, 2)}…${s.slice(-2)}` : `${s.slice(0, 1)}…`, apiKeyIndex, signerProblem: null };
});
const lighterSim = lighterSimFor('lighter');
const rhLighterSim = lighterSimFor('rh-lighter');
const hlXyzSim = pagedVenue('hl-xyz', body => {
  const address = text(body.address).toLowerCase(), master = text(body.master).toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(address)) return '交易账户地址须为 0x 开头的 40 位十六进制地址';
  if (master && (!/^0x[0-9a-f]{40}$/.test(master) || master === address)) return '所属主账户地址须为不同的 0x 地址';
  if (!/^(?:0x)?[0-9a-fA-F]{64}$/.test(text(body.privateKey))) return 'API 钱包私钥须为 64 位十六进制';
  return {
    addressMasked: hlMask(address),
    masterMasked: master ? hlMask(master) : null,
    agentMasked: '0x28c4…9f12',
    validUntil: new Date(Date.now() + 30 * 86_400_000).toISOString(),
  };
});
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


const executor = createExecutor({ store, nativeRules: createNativeRules, connectors: [binance, bybit, okxSimVenue, variational, hyperliquid, asterSim.sim, bitgetSim.sim, gateSim.sim, lighterSim.sim, rhLighterSim.sim, hlXyzSim.sim] });
if (!executor.acquire()) throw new Error('写入租约被占用');
for (const binding of SIM_BINDINGS) executor.registerAccount(binding);

seedFakeFundingHistory(dir);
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
  hyperliquidMarket: hlMarket,
  venueMarkets: { aster: asterSim.market, bitget: bitgetSim.market, gate: gateSim.market, lighter: lighterSim.market, 'rh-lighter': rhLighterSim.market, 'hl-xyz': hlXyzSim.market },
  connectors: [binance, bybit, okxSimVenue, variational, hyperliquid, asterSim.sim, bitgetSim.sim, gateSim.sim, lighterSim.sim, rhLighterSim.sim, hlXyzSim.sim],
  accounts: () => (store.db.prepare('SELECT venue, environment, account_id, account_mode, credential_version FROM accounts WHERE environment = ?').all('simulated') as { venue: 'binance' | 'bybit' | 'okx' | 'variational' | 'hyperliquid' | 'aster' | 'bitget' | 'gate' | 'lighter' | 'rh-lighter' | 'hl-xyz'; environment: 'simulated'; account_id: string; account_mode: 'standard' | 'unified' | 'cross' | 'isolated' | 'one-way'; credential_version: number }[])
    .map(r => ({ venue: r.venue, environment: r.environment, accountId: r.account_id, accountMode: r.account_mode, credentialVersion: r.credential_version })),
  varScreenerDetail: base => screener.listingDetail(base),
});

const run = runExecutor({
  executor,
  store,
  dir,
  port,
  app,
  passes: ['jobs'],
  ...demoHttp(executor, {
    modules: [varScreenerHttp(() => screener.views), nativeSpreadModule(nativeSpreadExecution(executor), {
      variational: varSession, hyperliquid: hlAccount, venueAccounts: { okx: okxSimAccount, aster: asterSim.account, bitget: bitgetSim.account, gate: gateSim.account, lighter: lighterSim.account, 'rh-lighter': rhLighterSim.account, 'hl-xyz': hlXyzSim.account }, cexAccounts: devCexAccounts, nativeBases: () => screener.nativeBases(), details: nativeDetails,
    }).http!],
    flags: { varScreener: true },
  }),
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
