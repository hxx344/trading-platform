// A local preview of the oil, SK hynix and gold-oil pages on the simulated Binance and Bybit venues of src/simulation.ts: the
// executor (two-leg and rebalance jobs), the oil, hynix and gold-oil books and positions loops, and the hynix balance settings in a
// throwaway data directory, removed on exit. Nothing goes to the network. It starts with unequal hynix legs (Binance:
// short 10 ADR against long 0.9 ordinary share; Bybit: a single short ADR leg), so the balance panel has something to show.
// Unlike the service it takes no account locks and writes no environment marker, so it also runs on Windows.
//   pnpm build:web; node scripts/dev-hynix.ts [--port 4732]
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { openStore } from '../src/store.ts';
import { createExecutor } from '../src/executor.ts';
import { SIM_ACCOUNTS, SIM_BINDINGS, createSimulatedVenues } from '../src/simulation.ts';
import { SimulatedVenue } from '../src/sim-venue.ts';
import { validateExchangeQuote, type Exchange } from '../src/vendor/exchange-comparison.mjs';
import type { ModuleHttp } from '../src/module-routes.ts';
import { runExecutor } from '../src/runtime.ts';
import { demoHttp } from './demo-http.ts';
import { goldoilHttp } from '../src/goldoil/module-http.ts';
import { hynixHttp } from '../src/hynix/module-http.ts';
import { oilHttp } from '../src/oil/module-http.ts';
import { loadWebApp } from '../src/web-assets.ts';
import { createOilMarket } from '../src/oil/market.ts';
import { createHynixMarket } from '../src/hynix/market.ts';
import { createGoldOilMarket } from '../src/goldoil/market.ts';
import { goldoilViews, hynixViews, oilLoops, oilViews, openHynixBalance, type OilRuntime } from '../src/service/oil.ts';

const { values } = parseArgs({ options: { port: { type: 'string', default: '4732' } } });
const port = Number(values.port);
if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('--port 无效');
const app = loadWebApp();
const dir = mkdtempSync(join(tmpdir(), 'tp-dev-hynix-'));
const store = openStore(join(dir, 'executor.sqlite'));
const { binance, bybit } = createSimulatedVenues(Date.now);
const variational = new SimulatedVenue('variational', Date.now);
const varRules = { kind: 'linear-perpetual' as const, settleAsset: 'USDC' as const, contractSize: '1', tickSize: '0.01', quantityStep: '0.1', minQuantity: '0.1', maxQuantity: '500', maxMarketQuantity: '500', minNotional: '0', catalogVersion: 'sim-var-1', assetClass: 'commodity' as const };
variational.listInstrument({ ...varRules, symbol: 'BZUSDT' }, { bid: '74.12', ask: '74.14' });
variational.listInstrument({ ...varRules, symbol: 'CLUSDT' }, { bid: '70.03', ask: '70.05' });
const SIM_VAR_ACCOUNT = '0x000000000000000000000000000000000000aBcD'.toLowerCase();
variational.openAccount(SIM_VAR_ACCOUNT, { BZUSDT: 'one-way', CLUSDT: 'one-way' }, '15000');
const ALL_BINDINGS = [
  ...SIM_BINDINGS,
  { venue: 'variational', environment: 'simulated', accountId: SIM_VAR_ACCOUNT, accountMode: 'one-way', credentialVersion: 1 },
] as const;

const executor = createExecutor({ store, connectors: [binance, bybit, variational] });
if (!executor.acquire()) throw new Error('写入租约被占用');
for (const binding of ALL_BINDINGS) executor.registerAccount(binding);

binance.setPosition(SIM_ACCOUNTS.binance, 'SKHYUSDT', 'short', '10');
binance.setPosition(SIM_ACCOUNTS.binance, 'SKHYNIXUSDT', 'long', '0.9');
bybit.setPosition(SIM_ACCOUNTS.bybit, 'SKHYUSDT', 'short', '1');

const connectors = [binance, bybit];
// The service builds this in prepareOil after the live start checks; here the simulated venues stand in for the accounts.
const oil = {
  config: { accounts: SIM_BINDINGS }, connectors,
  market: createOilMarket({ connectors, accounts: SIM_BINDINGS, now: Date.now }),
  hynix: createHynixMarket({ connectors, accounts: SIM_BINDINGS, now: Date.now }),
  goldoil: createGoldOilMarket({ connectors, accounts: SIM_BINDINGS, now: Date.now }),
  locks: { release() {} },
} as unknown as OilRuntime;
const balance = openHynixBalance(dir);
const log = (line: string) => process.stderr.write(`${line}\n`);

const monitorPreviewModule: ModuleHttp = {
  key: 'oilMonitorPreview',
  enabled: () => true,
  routes: [{
    method: 'GET',
    path: /^\/api\/monitor\/oil\/exchanges\/(binance|bybit|okx|variational)$/,
    handle: request => {
      const exchange = request.params[0]! as Exchange;
      const now = Date.now(), stamp = new Date(now).toISOString(), next = new Date(Math.ceil((now + 1) / 3_600_000) * 3_600_000).toISOString();
      const leftSym = exchange === 'okx' ? 'BZ-USDT-SWAP' : exchange === 'variational' ? 'BZ' : 'BZUSDT';
      const rightSym = exchange === 'okx' ? 'CL-USDT-SWAP' : exchange === 'variational' ? 'CL' : 'CLUSDT';
      const hours = exchange === 'variational' ? 1 : 4;
      const body = validateExchangeQuote({
        exchange, monitorId: 'oil', currency: exchange === 'variational' ? 'USDC' : 'USDT', priceBasis: 'mark', fundingPriceBasis: 'mark',
        fetchedAt: stamp, fundingFetchedAt: stamp, status: 'live', fundingError: '',
        left: { symbol: leftSym, price: exchange === 'variational' ? 74.13 : 74.11, fundingPrice: exchange === 'variational' ? 74.13 : 74.11, fundingRate: exchange === 'variational' ? 0.0002 : 0.0001, fundingIntervalHours: hours, nextFundingAt: next },
        right: { symbol: rightSym, price: exchange === 'variational' ? 70.04 : 70.01, fundingPrice: exchange === 'variational' ? 70.04 : 70.01, fundingRate: exchange === 'variational' ? -0.0001 : 0.0001, fundingIntervalHours: hours, nextFundingAt: next },
      }, exchange, 'oil');
      return { status: 200, body };
    },
  }],
};

const run = runExecutor({
  executor, store, dir, port, app, passes: ['jobs'],
  ...demoHttp(executor, {
    modules: [oilHttp(oilViews(oil, executor)), hynixHttp(hynixViews(oil, executor, balance)), goldoilHttp(goldoilViews(oil, executor)), monitorPreviewModule],
    flags: { oil: true },
  }),
  startedMessage: `原油、海力士与金油预览（模拟交易所）已启动，数据目录 ${dir}`,
  background: context => oilLoops(oil, context, log),
  onStopped: async () => { balance.close(); },
});
let link = '';
for (let i = 0; i < 100 && !link; i++) {
  try { link = readFileSync(join(dir, 'access-url'), 'utf8').trim().split('\n').at(-1)!; }
  catch { await new Promise(resolve => setTimeout(resolve, 50)); }
}
process.stdout.write(link ? `登录链接：${link}\n登录后打开：http://127.0.0.1:${port}/#/hynix 或 #/goldoil\n按 Ctrl+C 停止（临时数据目录随之删除）\n` : '未能读到登录链接\n');
await run.done;
rmSync(dir, { recursive: true, force: true });
