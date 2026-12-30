// Local preview of the asset page with made-up data: writes a workbench-style ledger (test/asset-fixture.ts), imports
// it with src/asset/import.ts and serves the built page beside simulated venues, the way src/main.ts runs them.
//   pnpm build:web; node scripts/asset-demo.ts --data-dir <absolute empty directory> [--port 4730]
// The login link is written to <data-dir>/access-url. Nothing here touches a real ledger or exchange: the sync and the
// connection checks read the made-up sources below (a credential whose key or address contains "fail" is refused;
// the made-up Zerion refuses a key containing "fail" with 401 and answers an address ending in 503 with "preparing").
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { openStore } from '../src/store.ts';
import { createExecutor, type Executor } from '../src/executor.ts';
import { DATABASE_FILES, assertDedicatedDataDir } from '../src/data-dir.ts';
import { SIM_BINDINGS, createSimulatedVenues } from '../src/simulation.ts';
import { runExecutor } from '../src/runtime.ts';
import { demoHttp } from './demo-http.ts';
import { assetHttp } from '../src/asset/http.ts';
import { loadWebApp } from '../src/web-assets.ts';
import { ASSET_DB_FILE } from '../src/asset/db.ts';
import { importLedger } from '../src/asset/import.ts';
import { createAssetStore, type AssetVariationalSession } from '../src/asset/store.ts';
import type { AssetSources } from '../src/asset/sync.ts';
import type { Balance } from '../src/asset/types.ts';
import { parseZerionPositions, ZerionError } from '../src/asset/sources/zerion.ts';
import { createVariationalSession } from '../src/monitor/variational-session.ts';
import type { VariationalFetcher } from '../src/vendor/variational-market.mjs';
import { OWNER, writeWorkbenchLedger } from '../test/asset-fixture.ts';

const { values } = parseArgs({ options: { 'data-dir': { type: 'string' }, port: { type: 'string', default: '4730' }, 'with-dex-spread': { type: 'boolean', default: false } } });
if (!values['data-dir']) throw new Error('需要 --data-dir <独立目录的绝对路径>');
const dir = assertDedicatedDataDir(values['data-dir']);
const port = Number(values.port);
if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('--port 无效');
// The import below replaces asset.sqlite, so only an empty directory or one this script made is accepted.
const DEMO_MARKER = 'asset-demo';
if (existsSync(dir) && readdirSync(dir).length > 0 && !existsSync(join(dir, DEMO_MARKER))) throw new Error(`${dir} 不是空目录，也不是本脚本建的示例目录；请换一个空目录`);
mkdirSync(dir, { recursive: true, mode: 0o700 });
writeFileSync(join(dir, DEMO_MARKER), '资产页示例数据目录，可以整个删除\n');

const source = join(dir, 'demo-workbench-ledger.sqlite');
// Rewritten on every start so the dates stay around today.
rmSync(source, { force: true });
writeWorkbenchLedger(source, { now: Date.now() });
const imported = importLedger({ from: source, owner: OWNER, dataDir: dir });
process.stdout.write(`示例账本已导入：资产 ${imported.assets} 条，快照 ${imported.snapshots} 条\n`);

const app = loadWebApp();
/** Made-up readers: fixed balances after a short delay, so the page's busy states show. */
const pause = () => new Promise(resolve => setTimeout(resolve, 400));
const balance = (coin: string, account: string, quantity: number): Balance => ({ coin, account, quantity, value: quantity, price: 1 });
const read = async (credential: { apiKey?: string; walletAddress?: string; token?: string }, total: number) => {
  await pause();
  if (JSON.stringify(credential).toLowerCase().includes('fail')) throw new Error('示例：API Key 无效或权限不足');
  return { total, details: [balance('USDT', '合约', total * 0.8), balance('USDC', '现货', total * 0.2)], updatedAt: new Date().toISOString() };
};
const demoSources: AssetSources = {
  async quotes() { await pause(); const at = new Date().toISOString(); return { VIRTUAL: { price: 1.23, at, source: '示例' }, USDT: { price: 1, at, source: '示例' }, USDC: { price: 1, at, source: '示例' } }; },
  async yuanQuote() { await pause(); return { rate: 7.12, status: { source: 'Coinbase', fetchedAt: new Date().toISOString(), rateDate: null, error: null } }; },
  syncBinance: c => read(c, 12_345.67), syncBybit: c => read(c, 8_765.43), syncAster: c => read(c, 2_500),
  validateAsterWallet: c => ({ address: c.walletAddress }),
  syncOkx: c => read(c, 3_210), syncGate: c => read(c, 1_100),
  syncBitget: async c => ({ ...(await read(c, 5_600)), verifiedAt: Date.now() }),
  syncVariational: c => read(c as never, 640),
  syncHyperliquid: c => read(c, 4_400), syncRhLighter: c => read(c, 950),
  syncLighterAccount: async accountIndex => {
    await pause();
    return { accountIndex, l1Address: '0x' + 'aa'.repeat(20), total: 1_500, details: [balance('USDC', '账户总值（含未实现盈亏）', 1_500)], updatedAt: new Date().toISOString() };
  },
  syncRhLighterAccount: async accountIndex => {
    await pause();
    return { accountIndex, l1Address: '0x' + 'bb'.repeat(20), total: 800, details: [balance('USDG', '账户总值（含未实现盈亏）', 800)], updatedAt: new Date().toISOString() };
  },
  rhLighterAccountIndices: async () => [202],
  async verifyZerionKey(apiKey) { await pause(); if (apiKey.toLowerCase().includes('fail')) throw new ZerionError('unauthorized'); },
  async readZerionPositions(apiKey, address) {
    await pause();
    if (apiKey.toLowerCase().includes('fail')) throw new ZerionError('unauthorized');
    if (address.endsWith('503')) throw new ZerionError('preparing', 1_000);
    const seed = parseInt(address.slice(-4), 16) || 1;
    return parseZerionPositions({ data: [
      { attributes: { position_type: 'wallet', quantity: { float: 1.5 }, price: 3_000, value: 4_500, fungible_info: { symbol: 'ETH' }, flags: { displayable: true } }, relationships: { chain: { data: { id: 'ethereum' } } } },
      { attributes: { position_type: 'wallet', quantity: { float: seed }, price: 1, value: seed, fungible_info: { symbol: 'USDC' }, flags: { displayable: true } }, relationships: { chain: { data: { id: 'base' } } } },
      { attributes: { position_type: 'deposit', protocol: 'Aave V3', quantity: { float: 2_000 }, price: 1, value: 2_000, fungible_info: { symbol: 'USDT' }, flags: { displayable: true } }, relationships: { chain: { data: { id: 'arbitrum' } } } },
      { attributes: { position_type: 'loan', protocol: 'Aave V3', quantity: { float: 500 }, price: 1, value: 500, fungible_info: { symbol: 'USDC' }, flags: { displayable: true } }, relationships: { chain: { data: { id: 'arbitrum' } } } },
      { attributes: { position_type: 'wallet', quantity: { float: 42 }, price: null, value: null, fungible_info: { symbol: 'NOPRICE' }, flags: { displayable: true } }, relationships: { chain: { data: { id: 'binance-smart-chain' } } } },
    ] }, Date.now());
  },
};
const demoJwt = (expSec: number, addr = '0x1111111111111111111111111111111111111111') => {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({ address: addr, exp: expSec })).toString('base64url');
  return `${header}.${payload}.demo`;
};
const demoVarFetch: VariationalFetcher = async (url, init) => {
  const cookie = new Headers(init?.headers).get('cookie') ?? '';
  if (cookie.includes('fail')) return Response.json({ message: 'invalid session' }, { status: 401 });
  const exp = Math.floor(Date.now() / 1000) + 3600;
  if (url.endsWith('/api/me')) {
    const token = demoJwt(exp);
    return Response.json({ token, address: '0x1111111111111111111111111111111111111111' });
  }
  if (url.endsWith('/api/auth/refresh')) {
    const nextToken = demoJwt(exp + 300);
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: {
        'content-type': 'application/json',
        'set-cookie': `vr-token=${nextToken}; Path=/; HttpOnly`,
      },
    });
  }
  return Response.json({ error: 'unsupported' }, { status: 404 });
};
const variationalSession = createVariationalSession({ dir, fetcher: demoVarFetch });
const assetVarSession: AssetVariationalSession = {
  view: () => variationalSession.tradingView(),
  current: () => variationalSession.current(),
  report: (revision, next, reason) => variationalSession.report(revision, next, reason),
  update: async body => { await variationalSession.update(body); return variationalSession.tradingView(); },
  refreshNow: async body => { const reply = await variationalSession.refreshNow(body); return { ...variationalSession.tradingView(), rotated: reply.rotated }; },
  remove: body => variationalSession.remove(body),
};
const asset = createAssetStore(join(dir, ASSET_DB_FILE), {
  sources: demoSources,
  variationalSession: assetVarSession,
  ...(values['with-dex-spread'] ? { dexAccounts: async () => ({ accounts: { lighter: { accountIndex: 101 }, rh: { accountIndex: 202 }, entropy: { address: '0x' + 'cc'.repeat(20) } }, problem: null }) } : {}),
});
// The environment marker is left out: its directory fsync is refused on Windows, and this directory only ever holds the demo.
const store = openStore(join(dir, DATABASE_FILES.simulated));
const { binance, bybit } = createSimulatedVenues(Date.now);
const executor: Executor = createExecutor({ store, connectors: [binance, bybit] });
if (!executor.acquire()) throw new Error('另一个实例持有这个数据目录的写入租约；等它的租约过期后再启动，或换一个数据目录');
for (const binding of SIM_BINDINGS) executor.registerAccount(binding);

runExecutor({ executor, store, dir, port, app, ...demoHttp(executor, { modules: [assetHttp(asset)], flags: { asset: true } }), startedMessage: `资产页示例（模拟交易所）已启动，打开 http://127.0.0.1:${port}/#/asset`, onStopped: () => { variationalSession.stop(); asset.close(); } });
