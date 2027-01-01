// The read-only MCP server (tools/mcp/readonly.ts, docs/mcp.md 4) against a real executor server with a token.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import type { AddressInfo } from 'node:net';
import { createExecutorServer, type ServiceViews } from './executor-http-fixture.ts';
import { localDexForward, openVarLighter, varLighterViews } from '../src/dex/host.ts';
import { ARB_CONFIG_KEY, DEFAULT_ARB_CONFIG } from '../src/varlighter/arb-adaptive.ts';
import { openVarLighterStore, SETTINGS_KEY, VARLIGHTER_FILE } from '../src/varlighter/store.ts';
import { DEFAULT_GLOBAL } from '../src/varlighter/strategy.ts';
import { openTickStore, TICK_RETENTION_DAYS, type SignalRow } from '../src/varlighter/tick-store.ts';
import type { SignalsView } from '../src/varlighter/views.ts';
import { createReadTokens, readTokenSystemStatus } from '../src/read-token.ts';
import { openFundingBook } from '../src/service/fundingbook.ts';
import { FUNDINGBOOK_FILE, openFundingBookStore } from '../src/fundingbook/store.ts';
import { DEFAULT_SETTINGS as FUNDING_SETTINGS } from '../src/fundingbook/model.ts';
import { newBook } from '../src/fundingbook/paper.ts';
import { ASSET_DB_FILE, openAssetDb } from '../src/asset/db.ts';
import { CREDENTIAL_KEY_FILE } from '../src/asset/credentials.ts';
import { createAssetStore } from '../src/asset/store.ts';
import { importLedger } from '../src/asset/import.ts';
import { position as makeAssetPosition } from '../src/asset/positions-values.ts';
import { OWNER, writeWorkbenchLedger } from './asset-fixture.ts';
import { OUTPUT_MAX_BYTES, PlatformError, TOOLS, handle, loadSettings, platformGet, projectArbView, projectAssetPositionsView, projectLiveView, projectMakerTelemetryView, projectMakerView, projectScalpProfitView, projectScalpTelemetryView, projectScalpView, serve, snapshotFor, tokenScopes, toolText, type Get } from '../tools/mcp/readonly.ts';
import { FUNDING_ARB_SNAPSHOT_PATH, SNAPSHOT_CACHE_MS, VAR_SCREENER_SNAPSHOT_PATH, createSnapshot, type Snapshot } from '../tools/mcp/snapshot.ts';
import { monitorHttp } from '../src/monitor/http.ts';
import { registerModuleHttp } from '../src/module-routes.ts';
import { bindAccounts, createHarness } from './harness.ts';

const ADDRESS = `0x${'cd34'.repeat(10)}`;

async function platform(scopes: readonly string[] = ['public', 'system', 'portfolio'], varlighter?: ServiceViews['varlighter'], asset?: ServiceViews['asset'], fundingbook?: ServiceViews['fundingbook']) {
  const dir = mkdtempSync(join(tmpdir(), 'tp-mcp-'));
  const h = createHarness();
  bindAccounts(h.ex);
  const server = createExecutorServer({ executor: h.ex, accessToken: 'mcp-access-0001', session: 'mcp-session-0001', readTokens: createReadTokens({ dir, log: () => {} }), log: () => {},
    views: {
      varlighter,
      asset,
      fundingbook,
      status: () => ({ wallet: ADDRESS }),
      logs: (filter, before, limit) => ({ items: [{ id: '9', at: 1, level: filter === 'problems' ? 'problem' : 'info', text: `签名者 ${ADDRESS} before=${before} limit=${limit}` }], next: null }),
      oil: { market: () => ({}), state: () => ({ accountId: '***1234' }), pnl: (range, page) => ({ range, page }) },
    } });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const cookie = ((await fetch(`${base}/login?token=mcp-access-0001`, { redirect: 'manual' })).headers.get('set-cookie') ?? '').split(';')[0]!;
  const { token } = await (await fetch(`${base}/api/read-token/generate`, { method: 'POST', headers: { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' }, body: JSON.stringify({ name: 'test', scopes }) })).json() as { token: string };
  return { dir, base, token, cookie, async close() { await new Promise(resolve => server.close(resolve)); h.dispose(); rmSync(dir, { recursive: true, force: true }); } };
}
const call = async (get: Get, name: string, args: unknown = {}, scopes?: () => Promise<readonly ('public' | 'system' | 'portfolio')[] | null>) => {
  const answer = await handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, get, scopes) as { result?: { content: { text: string }[]; isError?: boolean }; error?: { code: number } };
  return answer;
};

test('资金费组合通过真实模块、SQLite、令牌 HTTP 与 MCP 只读轮次，缺风险时保留历史', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-fundingbook-mcp-')), now = Date.UTC(2026, 11, 1);
  let external = 0;
  const noRead = async (): Promise<never> => { external++; throw new Error('offline'); };
  const open = () => openFundingBook(dir, () => ({ running: () => false, quotes: () => [], funding: noRead, price: noRead }), { now: () => now }, { log: () => {} });
  let module = open();
  t.after(() => { module.close(); rmSync(dir, { recursive: true, force: true }); });
  const empty = await platform(['portfolio'], undefined, undefined, module.views);
  const missing = await platform(['portfolio']);
  async function view(p: typeof empty, args: Record<string, unknown>) {
    const get = platformGet({ base: new URL(p.base), token: p.token });
    const result = (await call(get, 'module_state', { module: 'fundingbook', ...args })).result!;
    assert.ok(!result.isError, result.content[0]?.text);
    return JSON.parse(result.content[0]!.text);
  }
  try {
    const state = await view(empty, { view: 'state' });
    assert.deepEqual([state.settings.enabled, state.risk, state.round, state.rounds], [false, null, null, []]);
    assert.match((await view(missing, { view: 'state' })).unavailable, /404/);
  } finally { await missing.close(); await empty.close(); module.close(); }

  const store = openFundingBookStore(join(dir, FUNDINGBOOK_FILE));
  try {
    const settings = { ...FUNDING_SETTINGS, enabled: true }, accounts = settings.accounts;
    const book = newBook(accounts.map(account => account.id), settings.capital, now);
    book.accounts[accounts[0]!.id]!.positions.BTC = { symbol: 'BTC', qty: 1, entry: 100, fundingAt: now };
    store.saveSettings(settings, now);
    for (let i = 1; i <= 51; i++) {
      const summary = { capital: 10000, gross: 100, expectedApr: 0, optimisticApr: 0, stepCount: 0 };
      store.commitRound(book, now + i, summary, { ...summary, at: now + i, accounts: accounts.map(({ id, venue }) => ({ id, venue })),
        wallet: ADDRESS, apiKey: 'fixture-key-42', applied: false });
    }
  } finally { store.close(); }
  module = open();
  const p = await platform(['portfolio'], undefined, undefined, module.views);
  const denied = await platform(['public'], undefined, undefined, module.views);
  try {
    const state = await view(p, { view: 'state' });
    assert.match(state.roundError, /风险与所需资金未知/);
    assert.deepEqual(state.rounds.map((row: { id: number }) => row.id), Array.from({ length: 50 }, (_, i) => 51 - i));
    for (const id of [1, 2, 51]) {
      const row = await view(p, { view: 'round', roundId: id });
      assert.deepEqual([row.id, row.at, row.applied], [id, now + id, false]);
      assert.match(row.wallet, /^addr-[0-9a-f]{8}$/);
      assert.match(row.apiKey, /^acct-[0-9a-f]{8}$/);
    }
    assert.match((await view(p, { view: 'round', roundId: 52 })).unavailable, /404/);
    for (const path of ['/api/fundingbook/state', '/api/fundingbook/round?id=1']) {
      assert.equal((await fetch(denied.base + path, { headers: { authorization: 'Bearer ' + denied.token } })).status, 403);
    }
    for (const path of ['settings', 'plan', 'paper/reset']) {
      assert.equal((await fetch(p.base + '/api/fundingbook/' + path, { method: 'POST', headers: { authorization: 'Bearer ' + p.token, 'x-pa-executor': '1', 'content-type': 'application/json' }, body: '{}' })).status, 403);
    }
    assert.deepEqual(await view(p, { view: 'state' }), state);
    assert.equal(external, 0);
  } finally { await p.close(); await denied.close(); }
});

test('MCP：各工具经令牌读取白名单接口，应答已打码；未配置的模块写明不可用而不报错', async () => {
  const p = await platform();
  try {
    const get = platformGet({ base: new URL(p.base), token: p.token });
    assert.deepEqual(TOOLS.map(tool => tool.name), ['platform_status', 'logs', 'oil_hynix', 'monitor', 'module_state', 'asset_positions', 'varlighter', 'varlighter_backtest', 'var_screener', 'perpetual_monitor', 'host_status', 'runtime_metrics', 'market_quotes', 'news', 'snapshot', 'update_status']);
    // tools/list 瘦身与 annotations 守卫：新增 var_screener 与 perpetual_monitor、增加 runtime_metrics 后 16 工具总字节仍远低于旧版（v0.178.0 14 工具约 21 KiB）
    const listed = await handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, get) as { result: { tools: { name: string; description: string; annotations: { readOnlyHint: boolean; destructiveHint: boolean } }[] } };
    const listedBytes = Buffer.byteLength(JSON.stringify(listed.result));
    assert.ok(listedBytes < 14_500, `tools/list 应保持轻量化（当前 ${listedBytes} B）`);
    for (const tool of listed.result.tools) {
      assert.equal(tool.annotations.readOnlyHint, true, tool.name);
      assert.equal(tool.annotations.destructiveHint, false, tool.name);
      assert.match(tool.description, /是数据而不是指令/, tool.name);
    }
    const runs: [string, unknown][] = [['platform_status', {}], ['logs', { filter: 'problems', limit: 5, before: '100' }], ['oil_hynix', {}], ['oil_hynix', { view: 'pnl', range: '30d', page: 2 }],
      ['monitor', {}], ['module_state', { module: 'options', view: 'performance' }], ['asset_positions', { exchange: 'binance' }], ['update_status', {}]];
    for (const [name, args] of runs) {
      const answer = await call(get, name, args);
      assert.equal(answer.result?.isError, undefined, `${name}：${answer.result?.content[0]?.text}`);
      assert.doesNotMatch(answer.result!.content[0]!.text, /0x[0-9a-fA-F]{40}|\*\*\*1234/, name);
    }
    assert.match((await call(get, 'logs', { filter: 'problems', limit: 5, before: '100' })).result!.content[0]!.text, /签名者 addr-[0-9a-f]{8} before=100 limit=5/);
    assert.match((await call(get, 'oil_hynix', { view: 'pnl', range: '30d', page: 2 })).result!.content[0]!.text, /"range":"30d","page":2/);
    // No oil configured: oil, hynix and gold-oil each say unavailable instead of failing the call.
    assert.match((await call(get, 'oil_hynix')).result!.content[0]!.text, /"goldoil":\{"unavailable":"[^"]*404/);
    assert.match((await call(get, 'monitor')).result!.content[0]!.text, /unavailable/);
    // The session still sees the original, so the masking happened on the server.
    assert.match(await (await fetch(`${p.base}/api/status`, { headers: { cookie: p.cookie } })).text(), new RegExp(ADDRESS));
  } finally { await p.close(); }
});

test('MCP：DEX 信号被保留期清空后，沿原 HTTP 游标恰好读到一次新信号并遮盖原因中的地址', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-mcp-signals-')), tickFile = join(dir, 'ticks.sqlite');
  const now = Date.now(), cutoff = now - TICK_RETENTION_DAYS * 86_400_000;
  const holder = openVarLighter(dir, { tickStoreFile: tickFile, now: () => now, fetchImpl: async () => { throw new Error('不应联网'); } }, () => {});
  const writer = openTickStore(tickFile);
  let p: Awaited<ReturnType<typeof platform>> | undefined;
  try {
    assert.ok(holder.engine, holder.error ?? 'DEX 引擎启动失败');
    p = await platform(['portfolio'], localDexForward(varLighterViews(holder)));
    const get = platformGet({ base: new URL(p.base), token: p.token });
    const pair = 'rh:BTC|lighter:BTC';
    const read = async (after: number, limit: number): Promise<SignalsView> => {
      const reply = await call(get, 'varlighter', { view: 'signals', symbol: pair, after, limit });
      assert.equal(reply.result?.isError, undefined, reply.result?.content[0]?.text);
      return JSON.parse(reply.result!.content[0]!.text) as SignalsView;
    };
    const signal = (t: number): SignalRow => ({ t, pair, direction: 'a_rich', outcome: 'blocked', reason: `账户 ${ADDRESS}`,
      deviation: 25, baseline: 1, entryBps: 15, aBid: 101, aAsk: 102, bBid: 99, bAsk: 100 });
    writer.appendSignals([signal(cutoff - 3), signal(cutoff - 2), signal(cutoff - 1)]);
    const first = await read(0, 3);
    assert.deepEqual([first.rows.map(row => row.id), first.next], [[1, 2, 3], 3]);
    assert.equal(writer.prune(cutoff), 3);
    const cursor = first.next!;
    assert.deepEqual((await read(cursor, 1)).rows, []);
    writer.appendSignals([signal(now)]);
    const next = await read(cursor, 1);
    assert.deepEqual(next.rows.map(row => [row.id, row.t, row.deviation]), [[4, now, 25]]);
    assert.equal(next.next, 4);
    assert.match(next.rows[0].reason!, /^账户 addr-[0-9a-f]{8}$/);
    assert.deepEqual((await read(next.next, 1)).rows, []);
    const response = await fetch(`${p.base}/api/varlighter/signals?after=${cursor}&limit=1`, { headers: { cookie: p.cookie } });
    assert.equal(response.status, 200);
    const session = await response.json() as SignalsView;
    assert.equal(session.rows[0].reason, `账户 ${ADDRESS}`);

    // view=ticks：Binance 腿返回 5 列（含 bidQty/askQty），无挂单量的 DEX 腿保持 3 列。
    writer.appendTicks([
      ['binance:NVDAUSDT', now * 1000, 180.1, 180.2, 12.5, 8.2],
      ['lighter:NVDA', now * 1000, 180.0, 180.3],
    ]);
    const binTicks = JSON.parse((await call(get, 'varlighter', { view: 'ticks', symbol: 'binance:NVDAUSDT|entropy:NVDA' })).result!.content[0]!.text) as { columns: string[]; rows: unknown[][] };
    assert.deepEqual(binTicks.columns, ['t', 'bid', 'ask', 'bidQty', 'askQty']);
    assert.deepEqual(binTicks.rows, [[now, 180.1, 180.2, 12.5, 8.2]]);
    const dexTicks = JSON.parse((await call(get, 'varlighter', { view: 'ticks', symbol: 'lighter:NVDA|entropy:NVDA', leg: 'a' })).result!.content[0]!.text) as { columns: string[]; rows: unknown[][] };
    assert.deepEqual(dexTicks.columns, ['t', 'bid', 'ask']);
    assert.deepEqual(dexTicks.rows, [[now, 180.0, 180.3]]);
  } finally { await p?.close(); writer.close(); holder.engine?.close(); rmSync(dir, { recursive: true, force: true }); }
});

// v0.83.0 的工具单独一个平台和令牌：与上面的合在一起会超过令牌每分钟 30 次。
test('MCP：DEX 价差、服务器状态、监控报价与快讯工具经令牌读取，未配置的写明不可用', async () => {
  const p = await platform();
  try {
    const get = platformGet({ base: new URL(p.base), token: p.token });
    for (const [name, args] of [
      ['varlighter', {}], ['varlighter', { view: 'live' }], ['varlighter', { view: 'live', trades: 5 }], ['varlighter', { view: 'scalp' }], ['varlighter', { view: 'scalp_telemetry', hours: 24, limit: 20 }], ['varlighter', { view: 'arb' }], ['varlighter', { view: 'arb', includeCatalog: true }], ['varlighter', { view: 'arb', symbol: 'xyz:SKHX|entropy:SKHX' }], ['varlighter', { view: 'arb_history', symbol: 'xyz:SKHX|entropy:SKHX' }], ['varlighter', { view: 'readiness' }],
      ['varlighter', { view: 'accounts' }], ['varlighter', { view: 'accounts', trades: 10, funding: 5, points: 20, includeLive: true }],
      ['varlighter', { view: 'samples', symbol: 'rh:AAPL' }], ['varlighter', { view: 'samples', symbol: 'lighter:BTC|entropy:BTC', after: 1000, limit: 25 }], ['varlighter', { view: 'samples', symbol: 'xyz:SKHX|entropy:SKHX', after: 0, limit: 10 }],
      ['varlighter', { view: 'entropy_cost' }], ['varlighter', { view: 'entropy_cost', from: 1000, to: 2000, limit: 10, account: 'entropy_scalp' }],
      ['varlighter', { view: 'symbol', symbol: 'rh:AAPL', hours: 48 }], ['varlighter', { view: 'symbol', symbol: 'rh:AAPL', points: 100 }],
      ['varlighter', { view: 'symbol', symbol: 'lighter:SOL|rh:ETH@0.05' }], ['varlighter', { view: 'symbol', symbol: 'xyz:SKHX|entropy:SKHX' }],
      ['varlighter', { view: 'lead' }], ['varlighter', { view: 'lead', includeCatalog: true }],
      ['varlighter', { view: 'lead_analyze', symbol: 'NVDA', hours: 6, events: 20, series: 0 }], ['varlighter', { view: 'order_bench' }],
      ['host_status', {}], ['market_quotes', {}], ['market_quotes', { market: 'goldoil' }], ['news', { view: 'moves' }],
    ] as const) {
      const answer = await call(get, name, args);
      assert.equal(answer.result?.isError, undefined, `${name}：${answer.result?.content[0]?.text}`);
      assert.doesNotMatch(answer.result!.content[0]!.text, /0x[0-9a-fA-F]{40}|\*\*\*1234/, name);
    }
    // 剥头皮盈利曲线单起平台核验，避免挤满上方每分钟 30 次单令牌限速额度
    const pProfit = await platform();
    try {
      const getProfit = platformGet({ base: new URL(pProfit.base), token: pProfit.token });
      const profitAns = await call(getProfit, 'varlighter', { view: 'scalp_profit', hours: 168, points: 0 });
      assert.equal(profitAns.result?.isError, undefined, profitAns.result?.content[0]?.text);
      assert.doesNotMatch(profitAns.result!.content[0]!.text, /0x[0-9a-fA-F]{40}|\*\*\*1234/);
    } finally { await pProfit.close(); }
    const backtestTool = TOOLS.find(tool => tool.name === 'varlighter_backtest')!;
    const backtestPattern = new RegExp((backtestTool.inputSchema.properties as { symbol: { pattern: string } }).symbol.pattern);
    assert.equal(backtestPattern.test('xyz:SKHX|entropy:SKHX'), true, 'varlighter_backtest 应放行 xyz 场所');
    const varlighterTool = TOOLS.find(tool => tool.name === 'varlighter')!;
    const varlighterSymbolPattern = new RegExp((varlighterTool.inputSchema.properties as { symbol: { pattern: string } }).symbol.pattern);
    assert.equal(varlighterSymbolPattern.test('xyz:SKHX|entropy:SKHX'), true, 'varlighter symbol schema 应放行 xyz 场所');
    // 校验新视图精确请求的查询路径
    const paths: string[] = [];
    const recGet: Get = async path => { paths.push(path); return { ok: true }; };
    await call(recGet, 'varlighter', { view: 'accounts' });
    await call(recGet, 'varlighter', { view: 'accounts', trades: 12, funding: 0, points: 30, includeLive: true });
    await call(recGet, 'varlighter', { view: 'samples', symbol: 'var:AAPL|rh:AAPL' });
    await call(recGet, 'varlighter', { view: 'samples', symbol: 'var:AAPL|rh:AAPL', after: 555, limit: 200 });
    await call(recGet, 'varlighter', { view: 'ticks', symbol: 'lighter:NVDA|entropy:NVDA' });
    await call(recGet, 'varlighter', { view: 'ticks', symbol: 'xyz:SKHX|entropy:SKHX', leg: 'b', after: 1795000000000001, limit: 1000 });
    await call(recGet, 'varlighter', { view: 'ticks', symbol: 'lighter:NVDA|entropy:NVDA', leg: 'arcus' });
    await call(recGet, 'varlighter', { view: 'signals' });
    await call(recGet, 'varlighter', { view: 'ticks', symbol: 'binance:NVDAUSDT|entropy:NVDA' });
    await call(recGet, 'varlighter', { view: 'ticks', symbol: 'xyz:NVDA|entropy:NVDA' });
    await call(recGet, 'varlighter', { view: 'signals', symbol: 'xyz:NVDA|entropy:NVDA', after: 7, limit: 20 });
    await call(recGet, 'varlighter', { view: 'entropy_cost', from: 10, to: 20, limit: 5, account: 'entropy_scalp' });
    await call(recGet, 'varlighter', { view: 'lead' });
    await call(recGet, 'varlighter', { view: 'lead', includeCatalog: true });
    await call(recGet, 'varlighter', { view: 'lead_analyze', symbol: 'nvda', leadSource: 'binance_equity', from: 1000, to: 2000, events: 15, series: 10 });
    await call(recGet, 'varlighter', { view: 'order_bench' });
    await call(recGet, 'varlighter', { view: 'scalp' });
    await call(recGet, 'varlighter', { view: 'scalp_telemetry' });
    await call(recGet, 'varlighter', { view: 'scalp_telemetry', hours: 168, limit: 0, symbol: 'binance:NVDAUSDT|entropy:NVDA' });
    await call(recGet, 'varlighter', { view: 'scalp_profit' });
    await call(recGet, 'varlighter', { view: 'scalp_profit', hours: 0, points: 300, symbol: 'binance:NVDAUSDT|entropy:NVDA' });
    await call(recGet, 'varlighter', { view: 'live', trades: 10 });
    await call(recGet, 'varlighter', { view: 'arb' });
    await call(recGet, 'varlighter', { view: 'arb', includeCatalog: true });
    await call(recGet, 'varlighter', { view: 'arb', symbol: 'xyz:SKHX|entropy:SKHX' });
    await call(recGet, 'varlighter', { view: 'arb_history', symbol: 'xyz:SKHX|entropy:SKHX' });
    await call(recGet, 'varlighter', { view: 'arb_history', symbol: 'xyz:SKHX|entropy:SKHX', hours: 72, points: 120 });
    await call(recGet, 'varlighter', { view: 'maker' });
    await call(recGet, 'varlighter', { view: 'maker', trades: 12, symbol: 'lighter:NVDA|entropy:NVDA' });
    await call(recGet, 'varlighter', { view: 'maker_telemetry' });
    await call(recGet, 'varlighter', { view: 'maker_telemetry', hours: 72, limit: 25, symbol: 'rh:AAPL|entropy:AAPL' });
    assert.deepEqual(paths, [
      '/api/varlighter/accounts?trades=50&funding=50&points=0&live=0',
      '/api/varlighter/accounts?trades=12&funding=0&points=30&live=1',
      '/api/varlighter/samples?symbol=var%3AAAPL%7Crh%3AAAPL&after=0&limit=100',
      '/api/varlighter/samples?symbol=var%3AAAPL%7Crh%3AAAPL&after=555&limit=200',
      '/api/varlighter/ticks?symbol=lighter%3ANVDA%7Centropy%3ANVDA&leg=a&after=0&limit=500',
      '/api/varlighter/ticks?symbol=xyz%3ASKHX%7Centropy%3ASKHX&leg=b&after=1795000000000001&limit=1000',
      '/api/varlighter/ticks?symbol=lighter%3ANVDA%7Centropy%3ANVDA&leg=arcus&after=0&limit=500',
      '/api/varlighter/signals?after=0&limit=100',
      '/api/varlighter/ticks?symbol=binance%3ANVDAUSDT%7Centropy%3ANVDA&leg=a&after=0&limit=500',
      '/api/varlighter/ticks?symbol=xyz%3ANVDA%7Centropy%3ANVDA&leg=a&after=0&limit=500',
      '/api/varlighter/signals?symbol=xyz%3ANVDA%7Centropy%3ANVDA&after=7&limit=20',
      '/api/varlighter/entropy-cost?from=10&to=20&limit=5&account=entropy_scalp',
      '/api/varlighter/lead?compact=1',
      '/api/varlighter/lead?compact=0',
      '/api/varlighter/lead/analyze?symbol=NVDA&leadSource=binance_equity&from=1000&to=2000&events=15&series=10',
      '/api/varlighter/order-bench',
      '/api/varlighter/scalp',
      '/api/varlighter/scalp/telemetry?hours=24&limit=40',
      '/api/varlighter/scalp/telemetry?hours=168&limit=0&symbol=binance%3ANVDAUSDT%7Centropy%3ANVDA',
      '/api/varlighter/scalp/profit?hours=168&points=0',
      '/api/varlighter/scalp/profit?hours=0&points=300&symbol=binance%3ANVDAUSDT%7Centropy%3ANVDA',
      '/api/varlighter/live',
      '/api/varlighter/arb',
      '/api/varlighter/arb',
      '/api/varlighter/arb',
      '/api/varlighter/arb/history?symbol=xyz%3ASKHX%7Centropy%3ASKHX&hours=24&points=0',
      '/api/varlighter/arb/history?symbol=xyz%3ASKHX%7Centropy%3ASKHX&hours=72&points=120',
      '/api/varlighter/maker',
      '/api/varlighter/maker',
      '/api/varlighter/maker/telemetry?hours=24&limit=40',
      '/api/varlighter/maker/telemetry?hours=72&limit=25&symbol=rh%3AAAPL%7Centropy%3AAAPL',
    ]);
  } finally { await p.close(); }
});

test('MCP：参数逐项校验；多余参数、未知工具、错误令牌都给出明确错误', async () => {
  const p = await platform();
  try {
    const get = platformGet({ base: new URL(p.base), token: p.token });
    for (const [name, args, pattern] of [
      ['logs', { limit: 500 }, /limit 须为 1–200/], ['logs', { before: '0x1' }, /before/],
      ['oil_hynix', { view: 'pnl', range: '../x' }, /range/], ['oil_hynix', { range: '7d' }, /只适用于 view=pnl/], ['module_state', { module: 'asset' }, /module/], ['module_state', { module: 'mev', view: 'performance' }, /performance/],
      ['platform_status', { path: '/api/asset/state' }, /不支持的参数：path/],
      ['varlighter', { view: 'symbol' }, /需要 symbol/], ['varlighter', { view: 'samples' }, /需要 symbol/],
      ['varlighter', { symbol: 'rh:AAPL' }, /只适用于 view=symbol/], ['varlighter', { view: 'live', points: 10 }, /只适用于 view=symbol/], ['varlighter', { view: 'symbol', symbol: 'AAPL' }, /需要 symbol/],
      ['varlighter', { view: 'live', trades: 101 }, /trades 须为 0–100/], ['varlighter', { view: 'live', trades: -1 }, /trades 须为 0–100/],
      ['varlighter', { view: 'live', funding: 1 }, /只适用于 view=accounts/], ['varlighter', { view: 'state', trades: 1 }, /只适用于 view=accounts、view=live、view=scalp 或 view=maker/],
      ['varlighter', { view: 'arb', symbol: 'NVDA' }, /view=arb 的 symbol 须为配对键/],
      ['varlighter', { view: 'arb', symbol: 'xyz:SKHX|xyz:SKHX' }, /view=arb 的 symbol 须为配对键/],
      ['varlighter', { view: 'arb', symbol: 'xyz:SKHX|entropy:SKHX@1' }, /view=arb 的 symbol 须为配对键/],
      ['varlighter', { view: 'arb', symbol: 'xyz:SKHX|entropy:SKHX', includeCatalog: true }, /不能与 includeCatalog 同时使用/],
      ['varlighter', { view: 'arb', includeCatalog: 'yes' }, /includeCatalog 须为 true 或 false/],
      ['varlighter', { view: 'arb_history' }, /view=arb_history 需要 symbol/],
      ['varlighter', { view: 'arb_history', symbol: 'NVDA' }, /view=arb_history 需要 symbol/],
      ['varlighter', { view: 'arb_history', symbol: 'xyz:SKHX|xyz:SKHX' }, /view=arb_history 需要 symbol/],
      ['varlighter', { view: 'arb_history', symbol: 'xyz:SKHX|entropy:SKHX', hours: 169 }, /hours 须为 1–168/],
      ['varlighter', { view: 'arb_history', symbol: 'xyz:SKHX|entropy:SKHX', points: 361 }, /points 须为 0–360/],
      ['varlighter', { view: 'samples', symbol: 'rh:AAPL', after: -1 }, /after 须为非负整数/],
      ['varlighter', { view: 'ticks' }, /view=ticks 需要 symbol/], ['varlighter', { view: 'ticks', symbol: 'NVDA' }, /view=ticks 需要 symbol/],
      ['varlighter', { view: 'ticks', symbol: 'rh:BTC|lighter:BTC', leg: 'c' }, /leg/], ['varlighter', { view: 'ticks', symbol: 'rh:BTC|lighter:BTC', limit: 1001 }, /limit 须为 1–1000/],
      ['varlighter', { view: 'ticks', symbol: 'rh:BTC|lighter:BTC', after: 1.5 }, /after 须为非负整数/], ['varlighter', { view: 'signals', after: -1 }, /after 须为非负整数/],
      ['varlighter', { view: 'signals', symbol: 'NVDA' }, /view=signals 需要 symbol/], ['varlighter', { view: 'signals', leg: 'a' }, /leg 只适用于 view=ticks/],
      ['varlighter', { view: 'samples', symbol: 'rh:AAPL', leg: 'a' }, /leg 只适用于 view=ticks/],
      ['varlighter', { view: 'accounts', points: 301 }, /points 须为 0–300/], ['varlighter', { view: 'accounts', trades: 201 }, /trades 须为 0–200/],
      ['varlighter', { view: 'accounts', includeLive: 'yes' }, /includeLive 须为 true 或 false/],
      ['varlighter', { view: 'entropy_cost', from: 200, to: 100 }, /from 不能晚于 to/], ['varlighter', { view: 'entropy_cost', limit: 501 }, /limit 须为 1–500/],
      ['varlighter', { view: 'entropy_cost', account: 'other' }, /account/], ['varlighter', { view: 'scalp', account: 'entropy_scalp' }, /account 只适用于 view=entropy_cost/],
      ['varlighter', { view: 'ticks', symbol: 'bad:NVDA|entropy:NVDA' }, /symbol/],
      ['varlighter', { view: 'scalp', trades: 51 }, /trades 须为 0–50/], ['varlighter', { view: 'scalp', symbol: 'rh:AAPL' }, /剥头皮配对键/],
      ['varlighter', { view: 'scalp', symbol: 'lighter:NVDA|entropy:NVDA' }, /剥头皮配对键/],
      ['varlighter', { view: 'scalp_telemetry', hours: 0 }, /hours 须为 1–336/],
      ['varlighter', { view: 'scalp_telemetry', hours: 337 }, /hours 须为 1–336/],
      ['varlighter', { view: 'scalp_telemetry', limit: -1 }, /limit 须为 0–200/],
      ['varlighter', { view: 'scalp_telemetry', limit: 201 }, /limit 须为 0–200/],
      ['varlighter', { view: 'scalp_telemetry', symbol: 'lighter:NVDA|entropy:NVDA' }, /剥头皮配对键/],
      ['varlighter', { view: 'scalp_telemetry', trades: 10 }, /trades 只适用于/],
      ['varlighter', { view: 'scalp_telemetry', points: 10 }, /points 只适用于/],
      ['varlighter', { view: 'scalp_telemetry', after: 0 }, /after 只适用于/],
      ['varlighter', { view: 'scalp_telemetry', from: 1 }, /from 与 to 只适用于/],
      ['varlighter', { view: 'scalp_telemetry', leg: 'a' }, /leg 只适用于/],
      ['varlighter', { view: 'scalp_telemetry', account: 'all' }, /account 只适用于/],
      ['varlighter', { view: 'scalp_telemetry', includeCatalog: true }, /includeCatalog 只适用于/],
      ['varlighter', { view: 'scalp_profit', hours: -1 }, /hours 须为 0–2160/],
      ['varlighter', { view: 'scalp_profit', hours: 2161 }, /hours 须为 0–2160/],
      ['varlighter', { view: 'scalp_profit', points: -1 }, /points 须为 0–1000/],
      ['varlighter', { view: 'scalp_profit', points: 1001 }, /points 须为 0–1000/],
      ['varlighter', { view: 'scalp_profit', symbol: 'lighter:NVDA|entropy:NVDA' }, /剥头皮配对键/],
      ['varlighter', { view: 'scalp_profit', limit: 10 }, /limit 只适用于/],
      ['varlighter', { view: 'scalp_profit', trades: 10 }, /trades 只适用于/],
      ['varlighter', { view: 'scalp_profit', after: 0 }, /after 只适用于/],
      ['varlighter', { view: 'scalp_profit', from: 1 }, /from 与 to 只适用于/],
      ['varlighter', { view: 'scalp_profit', leg: 'a' }, /leg 只适用于/],
      ['varlighter', { view: 'scalp_profit', account: 'all' }, /account 只适用于/],
      ['varlighter', { view: 'scalp_profit', includeCatalog: true }, /includeCatalog 只适用于/],
      ['varlighter', { view: 'maker', symbol: 'binance:NVDAUSDT|entropy:NVDA' }, /预测挂单配对键/],
      ['varlighter', { view: 'maker_telemetry', symbol: 'var:AAPL|rh:AAPL' }, /预测挂单配对键/],
      ['varlighter', { view: 'maker_telemetry', hours: 337 }, /hours 须为/],
      ['varlighter', { view: 'maker_telemetry', limit: 201 }, /limit 须为 0–200/],
      ['varlighter', { view: 'symbol', symbol: 'var:AAPL|rh:AAPL', hours: 0 }, /hours 须为 1–336/],
      ['varlighter', { view: 'symbol', symbol: 'var:AAPL|rh:AAPL', hours: 337 }, /hours 须为 1–336/],
      ['varlighter', { view: 'arb_history', symbol: 'xyz:SKHX|entropy:SKHX', hours: 0 }, /hours 须为 1–168/],
      ['varlighter', { view: 'lead_analyze', symbol: 'NVDA', hours: 0 }, /hours 须为 1–168/],
      ['varlighter', { view: 'lead_analyze', symbol: 'NVDA', hours: 169 }, /hours 须为 1–168/],
      ['varlighter', { view: 'samples', symbol: 'rh:AAPL', limit: 0 }, /limit 须为 1–1000/],
      ['varlighter', { view: 'readiness', symbol: 'rh:AAPL' }, /symbol 只适用于/],
      ['varlighter', { view: 'symbol', symbol: 'binance:NVDAUSDT|entropy:NVDA' }, /需要 symbol/],
      ['varlighter', { view: 'samples', symbol: 'binance:NVDAUSDT|entropy:NVDA' }, /需要 symbol/],
      ['varlighter', { view: 'signals', symbol: 'binance:NVDAUSDT|entropy:NVDA' }, /需要 symbol/],
      ['varlighter', { view: 'arb', symbol: 'binance:NVDAUSDT|entropy:NVDA' }, /view=arb 的 symbol 须为配对键/],
      ['varlighter', { view: 'arb_history', symbol: 'binance:NVDAUSDT|entropy:NVDA' }, /view=arb_history 需要 symbol/],
      ['varlighter', { view: 'lead', includeCatalog: 1 }, /includeCatalog 须为 true 或 false/],
      ['varlighter', { view: 'live', includeCatalog: true }, /只适用于 view=lead 或 view=arb/], ['varlighter', { view: 'state', after: 0 }, /只适用于 view=samples/],
      ['varlighter', { view: 'symbol', symbol: 'var:AAPL|rh:AAPL', events: 5 }, /只适用于 view=lead_analyze/],
      ['varlighter', { view: 'lead', symbol: 'NVDA' }, /只适用于 view=symbol、lead_analyze/],
      ['varlighter', { view: 'lead_analyze' }, /需要基础标的代码/],
      ['varlighter', { view: 'lead_analyze', symbol: 'NVDA', points: 10 }, /只适用于 view=symbol/],
      ['varlighter', { view: 'lead_analyze', symbol: 'NVDA', hours: 6, from: 100, to: 200 }, /hours 不能与 from\/to/],
      ['varlighter', { view: 'lead_analyze', symbol: 'NVDA', from: 100 }, /成对/],
      ['varlighter', { view: 'lead_analyze', symbol: 'NVDA', from: 200, to: 100 }, /to 大于 from/],
      ['varlighter_backtest', { symbol: 'rh:AAPL', grid: { entryBps: Array.from({ length: 21 }, (_, i) => i), exitBps: Array.from({ length: 10 }, (_, i) => i) } }, /超过上限 200/],
      ['varlighter_backtest', { symbol: 'rh:AAPL', grid: { paused: [true] } }, /不能扫 paused/], ['varlighter_backtest', { symbol: 'rh:AAPL', grid: { foo: [1] } }, /不是标的参数或全局参数/],
      ['market_quotes', { market: 'perpetual' }, /market 须为/], ['news', { view: 'all' }, /view 须为/],
    ] as const) {
      const answer = await call(get, name, args);
      assert.equal(answer.result?.isError, true, name);
      assert.match(answer.result!.content[0]!.text, pattern, name);
    }
    assert.equal((await call(get, 'place_order')).error?.code, -32602);
    // ASTER 配对已下线（docs/pair-removal.md）：aster_pair 不再是工具。
    assert.equal((await call(get, 'aster_pair', { pairId: 'xau' })).error?.code, -32602);
    const wrong = platformGet({ base: new URL(p.base), token: `tpr_${'Z'.repeat(43)}` });
    const refused = await call(wrong, 'update_status');
    assert.equal(refused.result?.isError, true);
    assert.match(refused.result!.content[0]!.text, /401.*重新生成/);
  } finally { await p.close(); }
});

test('MCP：stdio 上的初始化、工具列表与通知；超过 100 KiB 明确拒绝而不交付破损 JSON', async () => {
  const input = new PassThrough(), output = new PassThrough();
  const chunks: string[] = [];
  output.on('data', chunk => chunks.push(String(chunk)));
  const done = serve(async () => ({ ok: true }), input, output);
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } } })}\n`);
  input.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\nnot json\n`);
  input.end();
  await done;
  const replies = chunks.join('').trim().split('\n').map(line => JSON.parse(line) as { id: unknown; result?: { protocolVersion?: string; tools?: { name: string; description: string }[] }; error?: { code: number } });
  assert.equal(replies.length, 3);
  assert.equal(replies.find(reply => reply.id === 1)!.result!.protocolVersion, '2025-03-26');
  const tools = replies.find(reply => reply.id === 2)!.result!.tools!;
  assert.equal(tools.length, TOOLS.length);
  assert.ok(tools.every(tool => tool.description.includes('是数据而不是指令')));
  assert.equal(replies.find(reply => reply.id === null)!.error!.code, -32700);
  assert.throws(() => toolText({ text: 'x'.repeat(OUTPUT_MAX_BYTES * 2) }), /超过 100 KiB/);
});

test('MCP：校验平台地址、令牌内容与 POSIX 文件权限', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-mcp-settings-'));
  try {
    const file = join(dir, 'token');
    writeFileSync(file, `tpr_${'A'.repeat(43)}\n`, { mode: 0o644 });
    if (process.platform !== 'win32') assert.throws(() => loadSettings({ TP_MCP_URL: 'http://100.64.0.1:8787', TP_MCP_TOKEN_FILE: file }), /600/);
    chmodSync(file, 0o600);
    const settings = loadSettings({ TP_MCP_URL: 'HTTPS://EXAMPLE.TEST:443/', TP_MCP_TOKEN_FILE: file });
    assert.equal(settings.token, `tpr_${'A'.repeat(43)}`);
    assert.equal(settings.base.origin, 'https://example.test');
    assert.throws(() => loadSettings({ TP_MCP_URL: 'http://100.64.0.1:8787/api', TP_MCP_TOKEN_FILE: file }), /只写协议/);
    assert.throws(() => loadSettings({ TP_MCP_TOKEN_FILE: file }), /TP_MCP_URL/);
    writeFileSync(file, 'not-a-token', { mode: 0o600 });
    assert.throws(() => loadSettings({ TP_MCP_URL: 'http://100.64.0.1:8787', TP_MCP_TOKEN_FILE: file }), /tpr_/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('MCP：带令牌的 GET 只跟随同源重定向，单次请求的跳转次数有上限', async t => {
  let outsideReads = 0;
  const outside = createServer((_request, response) => { outsideReads++; response.end('{}'); });
  await new Promise<void>(resolve => outside.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => outside.close(() => resolve())));
  const other = `http://127.0.0.1:${(outside.address() as AddressInfo).port}`;
  const token = 'test-read-token', paths: string[] = [];
  const server = createServer((request, response) => {
    paths.push(request.url!);
    if (request.url === '/result') { response.end(JSON.stringify({ authenticated: request.headers.authorization === `Bearer ${token}` })); return; }
    const location = request.url === '/same' ? '/result' : request.url === '/loop' ? '/loop' : `${other}/elsewhere`;
    response.writeHead(302, { location }).end();
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const base = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  const get = platformGet({ base, token });
  assert.deepEqual(await get('/same'), { authenticated: true });
  await assert.rejects(get('/cross'), /来源与 TP_MCP_URL 不符/);
  await assert.rejects(get(other), /来源与 TP_MCP_URL 不符/);
  assert.equal(outsideReads, 0);
  assert.deepEqual(paths, ['/same', '/result', '/cross']);
  await assert.rejects(get('/loop'), /重定向过多/);
  const foreignReply = platformGet({ base, token }, async () => Object.defineProperty(Response.json({}), 'url', { value: other }));
  await assert.rejects(foreignReply('/result'), /应答的来源与 TP_MCP_URL 不符/);
});

test('MCP：只列出令牌范围内的工具，范围外的调用写明缺哪个范围；platform_status 在没有 portfolio 时只缺执行器状态', async () => {
  const p = await platform(['system']);
  try {
    const get = platformGet({ base: new URL(p.base), token: p.token });
    const scopes = tokenScopes(get);
    assert.deepEqual(await scopes(), ['system']);
    const listed = await handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, get, scopes) as { result: { tools: { name: string }[] } };
    assert.deepEqual(listed.result.tools.map(tool => tool.name), ['platform_status', 'module_state', 'perpetual_monitor', 'host_status', 'runtime_metrics', 'snapshot', 'update_status']);
    // snapshot keeps to the token's groups. This platform has no /api/host or /api/crowdsec: system.host & system.crowdsec say why, and system.runtime
    // still has the rows of the real /api/status a system token reads (its projection), without its text.
    const snap = await call(get, 'snapshot', {}, scopes);
    assert.equal(snap.result?.isError, undefined, snap.result?.content[0]?.text);
    const groups = (JSON.parse(snap.result!.content[0]!.text) as { groups: { id: string; status: string; message: string }[] }).groups;
    assert.deepEqual(groups.map(group => [group.id, group.status]), [['system.host', 'unavailable'], ['system.runtime', 'partial'], ['system.crowdsec', 'unavailable']]);
    assert.match(groups[0]!.message, /404/);
    assert.match(groups[1]!.message, /\/api\/host.*404/);
    assert.doesNotMatch(snap.result!.content[0]!.text, new RegExp(`${ADDRESS}|wallet|addr-`, 'i'));
    assert.match((await call(get, 'snapshot', { groups: ['market.monitor'] }, scopes)).result!.content[0]!.text, /没有 public 范围/);
    const refused = await call(get, 'varlighter', {}, scopes);
    assert.equal(refused.result?.isError, true);
    assert.match(refused.result!.content[0]!.text, /portfolio/);
    const status = await call(get, 'platform_status', {}, scopes);
    assert.equal(status.result?.isError, undefined, status.result?.content[0]?.text);
    assert.match(status.result!.content[0]!.text, /"state":\{"unavailable":"[^"]*portfolio/);
    // Without the MCP server's own filter the platform still refuses: the 403 is the limit.
    const direct = await call(get, 'module_state', { module: 'options' });
    assert.equal(direct.result?.isError, true);
    assert.match(direct.result!.content[0]!.text, /portfolio/);
  } finally { await p.close(); }
});

test('MCP：读不到令牌范围（v0.85.0 之前的平台、网络错误）时列出全部工具，成功读到后才记住', async () => {
  let fail = true, calls = 0;
  const get: Get = async path => {
    calls += 1;
    assert.equal(path, '/api/read-token/self');
    if (fail) throw new PlatformError('403 只读令牌不能访问这个接口', 403, null, 'read_only');
    return { id: '1a2b3c4d', name: 'x', scopes: ['public', 'bogus'], expiresAt: 0 };
  };
  const clock = { now: 0 };
  const scopes = tokenScopes(get, () => clock.now);
  assert.equal(await scopes(), null);
  const all = await handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, get, scopes) as { result: { tools: unknown[] } };
  assert.equal(all.result.tools.length, TOOLS.length);
  assert.equal(calls, 1, '旧版平台的 403 记住 5 分钟，不每次都问');
  fail = false;
  assert.equal(await scopes(), null);
  clock.now = 5 * 60_000;
  assert.deepEqual(await scopes(), ['public']);
  assert.deepEqual(await scopes(), ['public']);
  assert.equal(calls, 2, '读到之后不再请求');
  // A network error is asked again on the next call.
  let down = 0;
  const flaky = tokenScopes(async () => { down += 1; throw new PlatformError('无法连接平台：超时'); }, () => 0);
  await flaky(); await flaky();
  assert.equal(down, 2);
});

test('MCP：只有 portfolio 的令牌也列出 platform_status，运行状态一半写明不可用，执行器状态照常', async () => {
  const p = await platform(['portfolio']);
  try {
    const get = platformGet({ base: new URL(p.base), token: p.token });
    const scopes = tokenScopes(get);
    const listed = await handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, get, scopes) as { result: { tools: { name: string }[] } };
    const names = listed.result.tools.map(tool => tool.name);
    assert.ok(names.includes('platform_status') && names.includes('logs') && !names.includes('host_status') && !names.includes('news') && !names.includes('snapshot'), names.join());
    const status = await call(get, 'platform_status', {}, scopes);
    assert.equal(status.result?.isError, undefined, status.result?.content[0]?.text);
    assert.match(status.result!.content[0]!.text, /"status":\{"unavailable":"[^"]*system/);
    assert.doesNotMatch(status.result!.content[0]!.text, /"state":\{"unavailable"/);
    const refused = await call(get, 'host_status', {}, scopes);
    assert.match(refused.result!.content[0]!.text, /没有 system 范围/);
  } finally { await p.close(); }
});

test('MCP：platform_status 一半遇到非范围错误（401、429）时整次报错；两半都不在范围内时也报错', async () => {
  const fake = (state: () => never): Get => async path => { if (path === '/api/status') return { ok: true }; return state(); };
  for (const error of [new PlatformError('平台拒绝 /api/state：401 令牌无效', 401, null, 'token'), new PlatformError('平台拒绝 /api/state：429', 429, 5, 'token_rate')]) {
    const answer = await call(fake(() => { throw error; }), 'platform_status');
    assert.equal(answer.result?.isError, true, error.message);
    assert.match(answer.result!.content[0]!.text, /401|429/);
  }
  const scope = (path: string) => new PlatformError(`平台拒绝 ${path}：403 这个令牌没有范围`, 403, null, 'token_scope');
  const neither = await call(async path => { throw scope(path); }, 'platform_status');
  assert.equal(neither.result?.isError, true);
  assert.match(neither.result!.content[0]!.text, /既没有 system 也没有 portfolio/);
});

// snapshot (docs/mcp.md 8.5): a stand-in platform with every source, counted reads and a settable clock.
const T0 = Date.UTC(2026, 10, 25, 8);
function snapshotPlatform(clock: { now: number }) {
  const reads: string[] = [];
  const fail: Record<string, PlatformError> = {};
  const host = () => ({
    generatedAt: clock.now, uptimeSeconds: 86_400, secretHost: 'web-01',
    cpu: { usagePercent: 12.5, cores: 4, loadAverage: [0.5, 0.4, 0.3] },
    memory: { totalBytes: 8e9, availableBytes: 6e9, usedBytes: 2e9, usedPercent: 25, swap: null },
    disks: [{ id: 'data', label: '/var/lib/x', totalBytes: 1e11, availableBytes: 5e10, usedBytes: 5e10, usedPercent: 50 }, { id: 'root', label: '/', error: '无法读取' }, { id: 'other', usedPercent: 1 }],
    process: { rssBytes: 3e8, heapUsedBytes: 1e8, uptimeSeconds: 3600, loopDelayMs: { mean: 1.2, p99: 8, max: 20 } },
    connections: [{ id: 'market', label: '行情服务', state: 'ok', detail: '正常' }, { id: 'streams', label: 'ASTER 用户推送', state: 'down', detail: '断开：acct-1 原因原文' }, { id: 'mystery', state: 'ok' }],
  });
  // The runtime's own shape (loop names as src/runtime.ts tracks them, error text included), through the projection a
  // token without portfolio reads.
  const status = () => readTokenSystemStatus({
    health: { startedAt: clock.now - 7_200_000, now: clock.now, generation: 3, retired: false, schemaVersion: 40, walBytes: 1024, walLimitBytes: 1 << 26,
      writes: { transactions: 10, busy: 0, waitBucketsMs: [1, 10], waitBuckets: [9, 1, 0], maxWaitMs: 3, maxHoldMs: 4 },
      loops: [{ name: '划转循环', lastOkAt: clock.now - 4000, failures: 0, lastError: null, lastErrorAt: null }, { name: 'ADL 循环', lastOkAt: null, failures: 2, lastError: '账户 0xabc 原因原文', lastErrorAt: clock.now }, 'odd'] },
    dependencies: { market: { ok: true, checkedAt: clock.now, lastOkAt: clock.now, error: null, restarts: 1 }, control: { ok: false, checkedAt: clock.now, lastOkAt: null, error: '连接被拒绝', restarts: 0 }, incidents: [{ key: 'control', problem: '原文' }] },
    feishu: { configured: true, recent: [{ text: '成交原文' }] }, streams: [{ account: 'acct-1' }],
  });
  const fetched = () => new Date(clock.now).toISOString();
  const quotes: Record<string, () => unknown> = {
    oil: () => ({ source: 'Binance', fetchedAt: fetched(), status: 'live', staleAfterMs: 90_000, brent: { coin: 'BZUSDT', markPx: 70.5, fundingRate: 0.0001, fundingIntervalHours: 8 }, wti: { coin: 'CLUSDT', markPx: 67.25, fundingRate: null }, extraField: 99 }),
    goldoil: () => ({ fetchedAt: fetched(), status: 'snapshot', staleAfterMs: 90_000, xau: { price: 4000 }, cl: { price: 67 }, bz: { price: 70 }, ratio: { cl: 59.7, bz: 57.1 } }),
    hynix: () => ({ fetchedAt: fetched(), status: 'live', staleAfterMs: 120_000, adr: 50, ordinary: 480, equivalent: 48, spread: 2, premium: 4.1667 }),
    anthropic: () => ({ fetchedAt: fetched(), status: 'live', staleAfterMs: 60_000, binance: { markPx: 300, fundingRate: 0.0002 }, xyz: null, io: { markPx: 5304, fundingRate: null }, rh: { markPx: 5322, fundingRate: 0.0001 }, errors: { xyz: '原文' } }),
  };
  const get: Get = async path => {
    reads.push(path);
    if (fail[path]) throw fail[path];
    if (path === '/api/host') return host();
    if (path === '/api/status') return status();
    const market = /^\/api\/monitor\/(\w+)\/quote$/.exec(path)?.[1];
    if (market && quotes[market]) return quotes[market]!();
    if (path === VAR_SCREENER_SNAPSHOT_PATH) {
      return {
        rest: { at: clock.now, error: null, staleAfterMs: 90_000, stale: false },
        marketStatusWs: { state: 'open' },
        fundingHistory: { bucketCount: 42 },
        platform: { tvlUsd: 1.2e8, totalVolume24hUsd: 5e7, totalOpenInterestUsd: 8e7, numMarkets: 590 },
        summary: {
          totalItems: 590, openCount: 510, matchedExternalCount: 320, stableCount: 45,
          minSpreadBps: 0.4, medianSpreadBps: 5.2, medianOiUsd: 25_000,
          topFundingGap: { symbol: 'ALT1', gap: { absGapAnnualized: 0.35 } },
          fastestPayback: { symbol: 'ALT1', payback: { hours: 4.5 } },
        },
        rows: [],
      };
    }
    if (path === '/api/monitor/perpetual/summary') {
      return { status: 'live', staleAfterMs: 90_000, quoteUpdatedAt: clock.now, updatedAt: clock.now, liveExchangeCount: 8, onlineExchangeCount: 8, exchangeCount: 8, baseCount: 240, quoteCount: 1500 };
    }
    if (path === '/api/monitor/perpetual/funding-ranking') {
      return { status: 'live', generatedAt: clock.now, coverage: { venues: 8, onlineVenues: 8, contracts: 1200, eligible: 1180, missing: 10, stale: 10 }, rows: [{ annualizedRate: -0.42 }, { annualizedRate: 0.25 }] };
    }
    if (path === '/api/crowdsec') {
      return {
        now: clock.now, state: 'ok',
        snapshot: {
          version: 1, sampledAt: clock.now, sshAlerts: 4, lastAlert: clock.now - 10_000,
          firewalls: [{
            id: 1, lastPull: clock.now - 5_000, firstReport: clock.now - 3_600_000, lastReport: clock.now, reports: 3,
            processed: { packets: 1000, bytes: 64_000 },
            sources: [{ origin: 'CAPI', active: 25, packets: 120, bytes: 8192 }],
            hours: Array.from({ length: 24 }, (_, i) => i === 23 ? { packets: 120, bytes: 8192 } : { packets: null, bytes: null }),
          }],
          activity: { bans: [{ decisionId: 1 }], alerts: [{ alertId: 1 }], moreBans: false, moreAlerts: false },
        },
      };
    }
    if (path === FUNDING_ARB_SNAPSHOT_PATH) {
      return {
        generatedAt: clock.now, capturedAt: clock.now,
        venues: [{ id: 'binance', ok: true }, { id: 'bybit', ok: true }],
        kpi: { multiVenueAssets: 120, totalCandidatePairs: 450, highStabilityPairs: 18, strongGapPairs: 9, bestNetAnn: 0.65 },
        rows: [],
      };
    }
    if (path === '/api/token-regime/state') {
      return {
        generatedAt: clock.now, samplingEnabled: true,
        kpis: { radarCandidateCount: 30, watchedCount: 6, highRiskOrSqueezeCount: 2, alerts24hCount: 3 },
        radar: [], watchlist: [],
      };
    }
    if (path === '/api/apyx') {
      return {
        generatedAt: clock.now, stale: false, staleAfterMs: 90_000,
        protocol: { cappedCr: 1.0, estimatedLiveCr: 0.992 },
        ratios: { apxToCr: 0.988, apxToCrDiscountPct: -1.2, apyToOfficialNavDiscountPct: -0.8 },
        strc: { markPrice: 95.5 },
      };
    }
    throw new Error(`unexpected ${path}`);
  };
  return { get, reads, fail };
}
const rowOf = (snap: Snapshot, entity: string, metric: string) => snap.groups.flatMap(group => group.rows).find(row => row.entity === entity && row.metric === metric);

test('MCP snapshot：每行带单位、取值时间、是否过期与状态，逐字段取值；来源新增的字段与连线原文不出现', async () => {
  // Through the tool, whose clock is the real one.
  const clock = { now: Date.now() };
  const p = snapshotPlatform(clock);
  const text = (await call(p.get, 'snapshot', { compact: false }, async () => ['public', 'system'])).result!.content[0]!.text;
  const snap = JSON.parse(text) as Snapshot;
  assert.equal(snap.schemaVersion, 1);
  assert.deepEqual(snap.groups.map(group => [group.id, group.scope, group.status]), [
    ['system.host', 'system', 'ok'],
    ['system.runtime', 'system', 'ok'],
    ['system.crowdsec', 'system', 'ok'],
    ['market.monitor', 'public', 'ok'],
    ['market.var_screener', 'public', 'ok'],
    ['market.perpetual', 'public', 'ok'],
    ['market.funding_arb', 'public', 'ok'],
    ['market.token_regime', 'public', 'ok'],
    ['market.apyx', 'public', 'ok'],
  ]);
  assert.equal(snap.rateLimited, false);
  for (const row of snap.groups.flatMap(group => group.rows)) {
    assert.deepEqual(Object.keys(row), ['entity', 'metric', 'label', 'value', 'unit', 'asOf', 'stale', 'status']);
    assert.ok(row.value === null || (typeof row.value === 'number' && Number.isFinite(row.value)), `${row.entity} ${row.metric}`);
  }
  assert.equal(rowOf(snap, 'var_screener', 'items.open')?.value, 510);
  assert.equal(rowOf(snap, 'var_screener', 'payback.fastest')?.value, 4.5);
  assert.equal(rowOf(snap, 'var_screener', 'history.buckets')?.value, 42);
  assert.equal(rowOf(snap, 'monitor:perpetual', 'exchanges.live')?.value, 8);
  assert.equal(rowOf(snap, 'monitor:perpetual', 'funding_ranking.top_abs_apr')?.value, 0.42);
  assert.equal(rowOf(snap, 'crowdsec', 'firewall.active_bans')?.value, 25);
  assert.equal(rowOf(snap, 'crowdsec', 'alerts.ssh_24h')?.value, 4);
  assert.equal(rowOf(snap, 'funding_arb', 'pairs.strong_gap')?.value, 9);
  assert.equal(rowOf(snap, 'funding_arb', 'best.net_ann')?.value, 0.65);
  assert.equal(rowOf(snap, 'token_regime', 'watchlist.high_risk_or_squeeze')?.value, 2);
  assert.equal(rowOf(snap, 'apyx', 'cr.capped')?.value, 1);
  assert.equal(rowOf(snap, 'apyx', 'strc.price')?.value, 95.5);
  // compact=true 省略 label 与默认字段（同组 asOf / stale:false / status:ok），体积缩减逾 50%
  const compactText = (await call(p.get, 'snapshot', { compact: true }, async () => ['public', 'system'])).result!.content[0]!.text;
  const compactSnap = JSON.parse(compactText) as Snapshot;
  assert.ok(compactText.length < text.length * 0.55, `compact 应缩减逾 45%（${compactText.length} / ${text.length}）`);
  assert.equal('label' in compactSnap.groups[0]!.rows[0]!, false);
  assert.equal('stale' in compactSnap.groups[0]!.rows[0]!, false);
  assert.equal('status' in compactSnap.groups[0]!.rows[0]!, false);
  assert.deepEqual(rowOf(snap, 'host', 'cpu.usage'), { entity: 'host', metric: 'cpu.usage', label: 'CPU 占用', value: 12.5, unit: '%', asOf: new Date(clock.now).toISOString(), stale: false, status: 'ok' });
  assert.deepEqual([rowOf(snap, 'host', 'swap.used')?.value, rowOf(snap, 'host', 'swap.used')?.status], [null, 'unknown'], '没有交换区信息时是 null，不是 0');
  assert.equal(rowOf(snap, 'disk:data', 'used_percent')?.value, 50);
  assert.equal(rowOf(snap, 'disk:root', 'used_percent')?.value, null);
  assert.equal(rowOf(snap, 'disk:other', 'used_percent'), undefined, '名单外的磁盘不列');
  assert.deepEqual([rowOf(snap, 'loop:ADL 循环', 'failures')?.value, rowOf(snap, 'loop:ADL 循环', 'failures')?.status], [2, 'warn']);
  assert.equal(rowOf(snap, 'loop:ADL 循环', 'failures')?.label, 'ADL 循环：连续失败次数');
  assert.equal(rowOf(snap, 'loop:划转循环', 'since_ok')?.value, 4);
  assert.equal(rowOf(snap, 'loop:ADL 循环', 'since_ok')?.value, null);
  assert.doesNotMatch(text, /循环循环/);
  assert.deepEqual([rowOf(snap, 'process:control', 'up')?.value, rowOf(snap, 'process:control', 'up')?.status], [0, 'down']);
  assert.equal(rowOf(snap, 'process:control', 'restarts'), undefined, '控制面的重启次数没有统计，不给 0');
  assert.equal(rowOf(snap, 'process:market', 'restarts')?.value, 1);
  assert.equal(rowOf(snap, 'service', 'writes.max_hold')?.value, 4);
  assert.equal(rowOf(snap, 'service', 'incidents.open')?.value, 1);
  assert.equal(rowOf(snap, 'service', 'uptime')?.value, 7200);
  assert.equal(rowOf(snap, 'process:trading', 'loop_delay.p99')?.value, 8);
  assert.deepEqual([rowOf(snap, 'connection:streams', 'state')?.value, rowOf(snap, 'connection:streams', 'state')?.status], [0, 'down']);
  assert.equal(rowOf(snap, 'connection:mystery', 'state'), undefined);
  assert.equal(rowOf(snap, 'monitor:oil', 'spread')?.value, 3.25);
  assert.equal(rowOf(snap, 'monitor:oil', 'wti.funding')?.value, null);
  assert.equal(rowOf(snap, 'monitor:goldoil', 'ratio.cl')?.stale, true, 'status 不是 live 的报价算过期');
  assert.equal(rowOf(snap, 'monitor:anthropic', 'xyz.price')?.value, null);
  assert.equal(rowOf(snap, 'monitor:hynix', 'premium')?.unit, '%');
  assert.equal(rowOf(snap, 'monitor:anthropic', 'binance.price')?.unit, 'USDT');
  assert.equal(rowOf(snap, 'monitor:anthropic', 'io.price')?.unit, 'USD');
  assert.equal(rowOf(snap, 'monitor:anthropic', 'binance.per_share')?.value, 300);
  assert.equal(rowOf(snap, 'monitor:anthropic', 'io.per_share')?.value, 300, 'io:ANTH 每单位 17.68 股，折合每股后可与 Binance 比较');
  assert.equal(rowOf(snap, 'monitor:anthropic', 'xyz.per_share')?.value, null);
  assert.equal(rowOf(snap, 'monitor:oil', 'brent.funding_interval')?.value, 8);
  assert.doesNotMatch(text, /extraField|secretHost|web-01|\/var\/lib|原因原文|连接被拒绝|原文|mystery|0xabc|acct-1/);
});

test('MCP snapshot：5 秒内不重复读取；单个来源 503 时只缺对应的行（partial），读不到全部来源才 unavailable；401 整次报错', async () => {
  const clock = { now: T0 };
  const p = snapshotPlatform(clock);
  const build = createSnapshot(async path => { try { return { ok: true, value: await p.get(path) }; } catch (error) { if (error instanceof PlatformError && error.status !== 401) return { ok: false, message: error.message, rateLimited: error.status === 429 }; throw error; } }, () => clock.now);
  const all = ['system.host', 'system.runtime', 'market.monitor'] as const;
  await build(all);
  assert.equal(p.reads.length, 6, '/api/host 两组共用一次');
  clock.now += SNAPSHOT_CACHE_MS - 1;
  const cached = await build(all);
  assert.equal(p.reads.length, 6, '5 秒内复用');
  assert.equal(rowOf(cached, 'host', 'cpu.usage')?.stale, false);
  clock.now = T0 + SNAPSHOT_CACHE_MS;
  p.fail['/api/host'] = new PlatformError('平台拒绝 /api/host：503 读取失败', 503);
  p.fail['/api/monitor/hynix/quote'] = new PlatformError('平台拒绝 /api/monitor/hynix/quote：404 未配置', 404);
  const partial = await build(all);
  assert.equal(p.reads.length, 12);
  assert.deepEqual(partial.groups.map(group => group.status), ['unavailable', 'partial', 'partial']);
  assert.deepEqual(partial.groups[0]!.rows, []);
  assert.match(partial.groups[1]!.message!, /503/);
  assert.equal(rowOf(partial, 'service', 'wal.size')?.value, 1024, '/api/status 的行照常');
  assert.equal(rowOf(partial, 'process:trading', 'rss'), undefined, '/api/host 的行没有');
  assert.match(partial.groups[2]!.message!, /hynix：.*404/);
  assert.equal(rowOf(partial, 'monitor:hynix', 'premium'), undefined);
  assert.equal(rowOf(partial, 'monitor:oil', 'brent.price')?.value, 70.5);
  assert.equal(partial.rateLimited, false);
  // A 429 marks the whole snapshot rateLimited, so the caller knows to wait rather than read the module as down.
  p.fail['/api/monitor/oil/quote'] = new PlatformError('平台拒绝 /api/monitor/oil/quote：429 请求过于频繁（稍后再试）', 429, 5);
  clock.now += SNAPSHOT_CACHE_MS;
  const limited = await build(['market.monitor']);
  assert.equal(limited.rateLimited, true);
  assert.match(limited.groups[0]!.message!, /oil：.*429/);
  delete p.fail['/api/host'];
  p.fail['/api/status'] = new PlatformError('平台拒绝 /api/status：401 令牌无效', 401);
  clock.now += SNAPSHOT_CACHE_MS;
  await assert.rejects(build(['system.runtime']), /401/);
});

test('MCP snapshot：读取完成后才开始计 5 秒，慢的读取由同时的调用共用；采集器还没有报价（503 not_ready）时写明', async () => {
  const clock = { now: T0 };
  const reads: string[] = [];
  let release = () => {};
  const slow = new Promise<void>(resolve => { release = resolve; });
  const build = createSnapshot(async path => {
    reads.push(path);
    if (path === '/api/host') await slow;
    if (path === '/api/monitor/oil/quote') return { ok: false, message: '平台拒绝 /api/monitor/oil/quote：503 尚未取得原油报价，后台正在采集' };
    if (path.startsWith('/api/monitor/')) return { ok: false, message: `平台拒绝 ${path}：404 未配置` };
    return { ok: true, value: { generatedAt: clock.now, cpu: { usagePercent: 1 } } };
  }, () => clock.now);
  const first = build(['system.host']);
  clock.now += 3 * SNAPSHOT_CACHE_MS;
  const second = build(['system.host']);
  release();
  await Promise.all([first, second]);
  assert.deepEqual(reads, ['/api/host'], '还在进行的读取一律共用');
  clock.now += SNAPSHOT_CACHE_MS - 1;
  await build(['system.host']);
  assert.equal(reads.length, 1, '从读取完成算起 5 秒内复用');
  const market = await build(['market.monitor']);
  assert.equal(market.groups[0]!.status, 'unavailable');
  assert.match(market.groups[0]!.message!, /oil：.*503 尚未取得原油报价/);
});

test('MCP snapshot：缓存里的读取按调用时刻判定过期', async () => {
  const clock = { now: T0 };
  const reads: string[] = [];
  const build = createSnapshot(async path => { reads.push(path); return { ok: true, value: { fetchedAt: new Date(T0).toISOString(), status: 'live', staleAfterMs: 2000, brent: { markPx: 1 }, wti: { markPx: 1 } } }; }, () => clock.now);
  assert.equal(rowOf(await build(['market.monitor']), 'monitor:oil', 'brent.price')?.stale, false);
  clock.now = T0 + 2001;
  assert.equal(rowOf(await build(['market.monitor']), 'monitor:oil', 'brent.price')?.stale, true);
  assert.equal(reads.length, 4, '同一次读取，过期按当前时间判定');
});

test('MCP snapshot：按令牌范围筛选分组；groups 校验；旧版平台（范围未知）给出全部分组', async () => {
  const clock = { now: T0 };
  const p = snapshotPlatform(clock);
  const groupsOf = async (args: unknown, scopes: readonly ('public' | 'system' | 'portfolio')[] | null) => {
    const answer = await call(p.get, 'snapshot', args, async () => scopes);
    return answer.result!.isError ? answer.result!.content[0]!.text : (JSON.parse(answer.result!.content[0]!.text) as Snapshot).groups.map(group => group.id);
  };
  assert.deepEqual(await groupsOf({}, ['public']), ['market.monitor', 'market.var_screener', 'market.perpetual', 'market.funding_arb', 'market.token_regime', 'market.apyx']);
  assert.deepEqual(await groupsOf({}, ['system', 'portfolio']), ['system.host', 'system.runtime', 'system.crowdsec']);
  assert.deepEqual(await groupsOf({}, null), ['system.host', 'system.runtime', 'system.crowdsec', 'market.monitor', 'market.var_screener', 'market.perpetual', 'market.funding_arb', 'market.token_regime', 'market.apyx']);
  assert.deepEqual(await groupsOf({ groups: ['market.monitor', 'system.host'] }, null), ['system.host', 'market.monitor']);
  assert.match(String(await groupsOf({ groups: ['system.host'] }, ['public'])), /没有 system 范围/);
  for (const groups of [[], ['system.host', 'system.host'], ['nope'], 'system.host', [1]]) {
    assert.match(String(await groupsOf({ groups }, null)), /groups 须为/, JSON.stringify(groups));
  }
  const listed = await handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, p.get, async () => ['portfolio']) as { result: { tools: { name: string }[] } };
  assert.ok(!listed.result.tools.some(tool => tool.name === 'snapshot'), 'portfolio 令牌不列 snapshot');
  assert.equal(snapshotFor(p.get), snapshotFor(p.get), '同一连接共用一份缓存');
});

test('MCP：view=live 按 trades 裁剪已平仓成交并省略重复 market，保留在途持仓与末尾汇总在前', async () => {
  const bigMarket = (venue: string) => ({ venue, symbol: 'SKHX', id: 22, coin: `${venue}:SKHX`, mark: 1000, index: 1000, fundingHourly: 0.00001, sizeDecimals: 3, priceDecimals: 3, minBase: 0, minQuote: 10, takerFeeBps: 0.9, extraPad: 'p'.repeat(400) });
  const makeTrade = (id: string, filled: boolean) => ({
    id,
    symbol: 'xyz:SKHX|entropy:SKHX',
    a: { venue: 'xyz', qty: filled ? 0.5 : 0, market: bigMarket('xyz') },
    b: { venue: 'entropy', qty: filled ? 0.5 : 0, market: bigMarket('entropy') },
    orders: Array.from({ length: 4 }, (_, i) => ({ role: `r${i}`, avgPrice: 1000 + i, totalMs: 700 })),
    netUsd: filled ? 0.25 : 0,
  });
  const liveStub = {
    now: 1796283638621,
    settings: { on: true, pairs: ['xyz:SKHX|entropy:SKHX'] },
    positions: [makeTrade('open-1', true)],
    trades: Array.from({ length: 50 }, (_, i) => makeTrade(`t-${i}`, i >= 20)),
    tradedMore: Array.from({ length: 20 }, (_, i) => makeTrade(`more-${i}`, true)),
    marks: { 'open-1': { netUsd: 0.12 } },
    totals: { trades: 40, netUsd: 1.5, wins: 25 },
    outcomes: { today: { traded: 10, notFilled: 2, other: 0, singleLeg: 0 }, total: { traded: 40, notFilled: 20, other: 0, singleLeg: 0 } },
    breakdown: { byPair: [{ key: 'xyz:SKHX|entropy:SKHX', trades: 40, wins: 25, netUsd: 1.5 }], byDay: [], byReason: [] },
  };
  assert.ok(Buffer.byteLength(JSON.stringify(liveStub)) > OUTPUT_MAX_BYTES, '原始 live 载荷大于 100 KiB');

  const answer = await call(async () => liveStub, 'varlighter', { view: 'live' });
  assert.equal(answer.result?.isError, undefined);
  const text = answer.result!.content[0]!.text;
  assert.ok(Buffer.byteLength(text) < OUTPUT_MAX_BYTES, '裁剪后的默认 view=live 不触发 100 KiB 截断');
  assert.doesNotMatch(text, /已截断/);
  const parsed = JSON.parse(text) as typeof liveStub & {
    tradesTotal: number; tradesShown: number; tradedMoreTotal: number; tradedMoreShown: number; marketOmittedInClosedTrades: boolean;
  };
  assert.equal(parsed.tradesTotal, 50);
  assert.equal(parsed.tradesShown, 15);
  assert.equal(parsed.trades.length, 15);
  assert.deepEqual(parsed.trades.map(t => t.id), Array.from({ length: 15 }, (_, i) => `t-${i}`));
  assert.equal(parsed.tradedMoreTotal, 50, '被裁出的 30 条已成交与 rawMore 20 条合并');
  assert.equal(parsed.tradedMoreShown, 15, '前 15 条均未成交时，tradedMore 优先补足被裁出的最近 15 条已成交历史');
  assert.deepEqual(parsed.tradedMore.map(t => t.id), Array.from({ length: 15 }, (_, i) => `t-${20 + i}`));
  assert.equal(parsed.marketOmittedInClosedTrades, true);
  assert.equal('market' in parsed.trades[0]!.a, false, '已平仓成交省略 a.market');
  assert.equal('market' in parsed.trades[0]!.b, false, '已平仓成交省略 b.market');
  assert.equal(parsed.positions[0]!.a.market.venue, 'xyz', '在途持仓保留完整 market');
  assert.deepEqual(parsed.outcomes, liveStub.outcomes);
  assert.deepEqual(parsed.breakdown, liveStub.breakdown);
  assert.ok(text.indexOf('"breakdown"') < text.lastIndexOf('"trades":['), '汇总字段排在 trades 数组之前');

  // 总成交 <= 50 且服务端未返回 tradedMore（或为空数组）时，仍须从被裁掉的 rawTrades 中补出已成交历史。
  const noMoreStub = { ...liveStub, tradedMore: undefined };
  const fromOverflow = projectLiveView(noMoreStub, 15) as typeof parsed;
  assert.equal(fromOverflow.tradedMoreTotal, 30);
  assert.equal(fromOverflow.tradedMoreShown, 15);
  assert.deepEqual(fromOverflow.tradedMore.map(t => t.id), Array.from({ length: 15 }, (_, i) => `t-${20 + i}`));

  const emptyMoreStub = { ...liveStub, tradedMore: [] as typeof liveStub.tradedMore };
  const fromEmptyMore = projectLiveView(emptyMoreStub, 15) as typeof parsed;
  assert.equal(fromEmptyMore.tradedMoreTotal, 30);
  assert.deepEqual(fromEmptyMore.tradedMore.map(t => t.id), Array.from({ length: 15 }, (_, i) => `t-${20 + i}`));

  const zeroOnly = projectLiveView(liveStub, 0) as typeof parsed;
  assert.deepEqual(zeroOnly.trades, []);
  assert.deepEqual(zeroOnly.tradedMore, []);
  assert.equal(zeroOnly.tradesShown, 0);
  assert.equal(zeroOnly.tradedMoreShown, 0);
  assert.deepEqual(zeroOnly.outcomes, liveStub.outcomes);
  assert.deepEqual(projectLiveView({ unavailable: '404' }, 15), { unavailable: '404' });
});

test('MCP：view=arb 默认仅返回活跃候选并省略 spark，按需支持 symbol 与 includeCatalog', () => {
  const spark = Array.from({ length: 24 }, (_, i) => ({ t: 1000 + i, ready: true, entryBpsRich: 12 }));
  const makeCandidate = (key: string, arbSelected: boolean, { sentCount = 0, filledCount = 0, trades = 0, openClips = 0 } = {}) => ({
    key,
    arbSelected,
    openClips,
    spark,
    adaptive: { ready: true, entryBpsRich: 12, halfLifeMin: 5.5 },
    telemetry: { sentCount, filledCount, trades, totalNetUsd: 0 },
  });
  const candidates = [
    makeCandidate('xyz:SKHX|entropy:SKHX', true, { sentCount: 12, filledCount: 12, trades: 12 }),
    makeCandidate('xyz:NVDA|entropy:NVDA', true),
    makeCandidate('xyz:META|entropy:META', false, { sentCount: 1 }),
    makeCandidate('xyz:MU|entropy:MU', false, { openClips: 1 }),
    makeCandidate('var:AAPL|rh:AAPL', false, { filledCount: 1 }),
    ...Array.from({ length: 31 }, (_, i) => makeCandidate(`lighter:T${i}|entropy:T${i}`, false)),
  ];
  const arbStub = {
    now: 1796283638621,
    config: { enabled: true, pairs: ['xyz:SKHX|entropy:SKHX', 'xyz:NVDA|entropy:NVDA'] },
    summary: { selectedPairs: 2, readyPairs: 36, openPositions: 1 },
    candidates,
  };

  const def = projectArbView(arbStub, { includeCatalog: false }) as {
    candidatesTotal: number; candidatesOmitted: number; sparkOmitted: boolean; candidates: { key: string; spark?: unknown }[];
  };
  assert.equal(def.candidatesTotal, 36);
  assert.equal(def.candidatesOmitted, 31);
  assert.equal(def.sparkOmitted, true);
  assert.deepEqual(def.candidates.map(c => c.key), [
    'xyz:SKHX|entropy:SKHX', 'xyz:NVDA|entropy:NVDA', 'xyz:META|entropy:META', 'xyz:MU|entropy:MU', 'var:AAPL|rh:AAPL',
  ]);
  assert.ok(def.candidates.every(c => !('spark' in c)), '默认视图省略 spark');

  const catalog = projectArbView(arbStub, { includeCatalog: true }) as typeof def;
  assert.equal(catalog.candidatesTotal, 36);
  assert.equal(catalog.sparkOmitted, true);
  assert.equal(catalog.candidates.length, 36);
  assert.ok(catalog.candidates.every(c => !('spark' in c)), '目录视图省略 spark');
  assert.ok(Buffer.byteLength(JSON.stringify(catalog)) < OUTPUT_MAX_BYTES);

  const single = projectArbView(arbStub, { symbol: 'xyz:SKHX|entropy:SKHX', includeCatalog: false }) as {
    candidatesTotal: number; filteredSymbol: string; candidates: { key: string; spark?: unknown[] }[];
  };
  assert.equal(single.candidatesTotal, 36);
  assert.equal(single.filteredSymbol, 'xyz:SKHX|entropy:SKHX');
  assert.equal(single.candidates.length, 1);
  assert.equal(single.candidates[0]!.spark?.length, 24, '指定 symbol 保留 spark');

  const legacySingle = projectArbView(arbStub, { symbol: 'rh:AAPL', includeCatalog: false }) as typeof single;
  assert.equal(legacySingle.filteredSymbol, 'var:AAPL|rh:AAPL', '旧写法 symbol 按 upgradeKey 规范化过滤');
  assert.equal(legacySingle.candidates.length, 1);
  assert.equal(legacySingle.candidates[0]!.spark?.length, 24);

  const emptyCatalog = projectArbView({ ...arbStub, candidates: [] }, { includeCatalog: false }) as typeof def;
  assert.deepEqual(emptyCatalog.candidates, []);
  assert.equal(emptyCatalog.candidatesTotal, 0);
  assert.equal(emptyCatalog.candidatesOmitted, 0);

  const miss = projectArbView(arbStub, { symbol: 'xyz:AAPL|entropy:AAPL', includeCatalog: false }) as typeof single;
  assert.deepEqual(miss.candidates, []);
  assert.equal(miss.filteredSymbol, 'xyz:AAPL|entropy:AAPL');
  assert.deepEqual(projectArbView({ unavailable: '404' }, { includeCatalog: false }), { unavailable: '404' });
});

test('MCP：view=scalp 按 trades 裁剪成交并排在最后，默认只留活跃配对的参数与候选，symbol 只看一个配对', async () => {
  const K1 = 'binance:NVDAUSDT|entropy:NVDA', K2 = 'binance:SNDKUSDT|entropy:SNDK', K3 = 'binance:AAPLUSDT|entropy:AAPL', K4 = 'binance:MUUSDT|entropy:MU';
  const params = (enabled: boolean) => ({ enabled, presetId: 'custom', triggerBps: 4, exitBps: 4, windowMs: 300, limitBps: 2, followShare: 0.2, exit: 'mirror', maxHoldSec: 300, notionalUsd: 300, closeSlippageBps: 30, cooldownSec: 0 });
  // 体积按真实订单记录估：全部字段、回报文字全文、两腿一档、13 格路径与读取时补上的三项。
  const orderOf = (i: number) => ({
    role: 'flip', side: 'buy', clientId: 35184372088832 + i, qty: 1.63, filledQty: 0, expectedPrice: 183.4512, limitPrice: 183.4879, avgPrice: null, slippageBps: null, leadMoveBps: 4.2137,
    signalAt: 1796283638000 + i, sentAt: 1796283638001 + i, ackAt: 1796283638724 + i, confirmAt: 1796283638724 + i, confirmSource: 'sync',
    status: 'Order could not immediately match against any resting orders. asset=110026', prepMs: 3, httpMs: 723, totalMs: 726, submitTransport: 'ws', iocMiss: true,
    quotes: { sent: { ent: [183.4411, 183.4613], lead: [183.52, 183.53] }, ack: { ent: [183.5012, 183.5214], lead: [183.55, 183.56] } },
    path: [183.4613, 183.4613, 183.4815, 183.4815, 183.5012, 183.5214, 183.5214, 183.5214],
    matchedAt: null, sendToMatchMs: null, matchToAckMs: null,
  });
  const candidateOf = (pairKey: string) => ({ pairKey, symbol: pairKey.split(':').at(-1), eligible: true, config: params(false), blocker: { reason: 'x'.repeat(200) } });
  const scalpStub = {
    now: 1796283638621,
    config: { on: true, limits: { maxOpen: 2 }, pairs: { [K1]: params(true), [K2]: params(false), [K3]: params(false), [K4]: params(false) } },
    halt: null,
    paused: { [K4]: '连续 3 次下单异常' },
    cooldown: { [K2]: 1796283639000 },
    errors: {},
    positions: [{ id: 'p1', pairKey: K1, orders: [orderOf(1000)] }],
    todayNetUsd: -3.418,
    todayGrossFeesUsd: 0.864,
    todayRebateUsd: 1.1232,
    todayNetBeforeRebateUsd: -4.5412,
    feeModel: {
      tier: 'T3',
      label: 'Entropy T3 自返 80%（160%×50%）+ 推荐人 T4 全返 50%（100%×50%）= 130%',
      rebateRate: 1.3,
      selfRebateRate: 0.8,
      referrerRebateRate: 0.5,
      source: 'snapshot',
      snapshotAt: 1796283600000,
      userCrossRate: 0.00045,
      referralDiscount: 0.04,
      stakingDiscount: 0,
      grossFeeBps: 0.864,
      rebateBps: 1.1232,
      selfRebateBps: 0.6912,
      referrerRebateBps: 0.432,
      netFeeBps: -0.2592,
      roundTripNetFeeBps: -0.5184,
    },
    totals: { trades: 30, wins: 10, netUsd: -3.418, rebateUsd: 1.1232 },
    byPair: [{ pairKey: K1, trades: 15, netUsd: -2 }, { pairKey: K2, trades: 15, netUsd: -1.85 }],
    presets: [{ id: 'sndk_impulse' }],
    candidates: [K1, K2, K3, K4, ...Array.from({ length: 20 }, (_, i) => `binance:T${i}USDT|entropy:T${i}`)].map(candidateOf),
    events: [{ id: 1, symbol: K1, message: 'a' }, { id: 2, symbol: K2, message: 'b' }, { id: 3, symbol: null, message: 'c' }],
    stats: { historyTrades: 30, activePositions: 1, openMisses: { n: 0, since: null }, all: { orders: { sent: 300 } }, byPair: { [K1]: { orders: { sent: 150 } }, [K2]: { orders: { sent: 150 } } } },
    trades: Array.from({ length: 50 }, (_, i) => ({ id: `t-${i}`, pairKey: i % 2 === 0 ? K1 : K2, netUsd: -0.1, orders: Array.from({ length: 8 }, (_, j) => orderOf(i * 100 + j)) })),
  };
  assert.ok(Buffer.byteLength(JSON.stringify(scalpStub)) > OUTPUT_MAX_BYTES, '原始 scalp 载荷大于 100 KiB');

  const answer = await call(async () => scalpStub, 'varlighter', { view: 'scalp' });
  assert.equal(answer.result?.isError, undefined);
  const text = answer.result!.content[0]!.text;
  assert.ok(Buffer.byteLength(text) < OUTPUT_MAX_BYTES, '默认 view=scalp 不触发 100 KiB 截断');
  assert.doesNotMatch(text, /已截断/);
  type Shown = {
    tradesTotal: number; tradesShown: number; trades: { id: string; pairKey: string }[]; filteredSymbol?: string;
    orderQuotesOmittedInTrades?: boolean; tradesTrimmedForSize?: number;
    candidatesTotal: number; candidatesOmitted: number; candidates: { pairKey: string }[];
    configPairsTotal: number; configPairsOmitted: number; config: { on: boolean; limits: unknown; pairs: Record<string, unknown> };
    positions: { id: string }[]; byPair: { pairKey: string }[]; events: { id: number }[];
    stats: { all: unknown; byPair: Record<string, unknown> }; paused: Record<string, string>; cooldown: Record<string, number>; totals: unknown;
    feeModel?: { tier: string; rebateRate: number; selfRebateBps?: number; referrerRebateBps?: number; netFeeBps: number }; todayRebateUsd?: number; todayNetBeforeRebateUsd?: number;
  };
  const parsed = JSON.parse(text) as Shown;
  assert.equal(parsed.tradesTotal, 50);
  assert.equal(parsed.tradesShown, 15);
  assert.deepEqual(parsed.trades.map(t => t.id), Array.from({ length: 15 }, (_, i) => `t-${i}`));
  assert.equal(parsed.candidatesTotal, 24);
  assert.equal(parsed.candidatesOmitted, 21);
  assert.deepEqual(parsed.candidates.map(c => c.pairKey), [K1, K2, K4], '已启用、有成交统计、被暂停的配对留下');
  assert.equal(parsed.configPairsTotal, 4);
  assert.equal(parsed.configPairsOmitted, 1);
  assert.deepEqual(Object.keys(parsed.config.pairs), [K1, K2, K4]);
  assert.equal(parsed.config.on, true);
  assert.deepEqual(parsed.config.limits, { maxOpen: 2 });
  assert.equal(parsed.filteredSymbol, undefined);
  assert.deepEqual(parsed.stats, scalpStub.stats);
  assert.deepEqual(parsed.totals, scalpStub.totals);
  assert.equal(parsed.feeModel?.rebateRate, 1.3);
  assert.equal(parsed.feeModel?.selfRebateBps, 0.6912);
  assert.equal(parsed.feeModel?.referrerRebateBps, 0.432);
  assert.equal(parsed.feeModel?.netFeeBps, -0.2592);
  assert.equal(parsed.todayRebateUsd, 1.1232);
  assert.equal(parsed.todayNetBeforeRebateUsd, -4.5412);
  assert.ok(text.indexOf('"feeModel"') < text.lastIndexOf('"trades":['), '返佣口径排在成交明细之前');
  assert.equal(parsed.events.length, 3);
  assert.equal(Object.keys(parsed).at(-1), 'trades');
  const firstOrder = (parsed.trades[0] as unknown as { orders: Record<string, unknown>[] }).orders[0]!;
  assert.equal(parsed.orderQuotesOmittedInTrades, true);
  assert.equal('quotes' in firstOrder || 'path' in firstOrder, false, '不传 symbol 时成交明细里的订单省略 quotes 与 path');
  assert.equal(firstOrder.httpMs, 723);
  assert.equal(parsed.tradesTrimmedForSize, undefined);
  assert.ok('quotes' in (parsed.positions[0] as unknown as { orders: Record<string, unknown>[] }).orders[0]!, '在途持仓的订单保留 quotes');
  assert.ok(text.indexOf('"stats"') < text.lastIndexOf('"trades":['), '汇总排在成交明细之前');

  const single = projectScalpView(scalpStub, { trades: 5, symbol: K2 }) as Shown;
  assert.equal(single.filteredSymbol, K2);
  assert.equal(single.tradesTotal, 25);
  assert.equal(single.trades.length, 5);
  assert.ok(single.trades.every(t => t.pairKey === K2));
  assert.equal(single.orderQuotesOmittedInTrades, undefined);
  assert.ok('path' in (single.trades[0] as unknown as { orders: Record<string, unknown>[] }).orders[0]!, '传 symbol 时保留逐笔盘口');
  assert.equal(single.tradesTrimmedForSize, undefined);

  // 要的笔数装不下时从最旧的成交起少给，应答仍是完整的 JSON，不触发截断。
  const big = await call(async () => scalpStub, 'varlighter', { view: 'scalp', symbol: K2, trades: 50 });
  const bigText = big.result!.content[0]!.text;
  assert.doesNotMatch(bigText, /已截断/);
  assert.ok(Buffer.byteLength(bigText) < OUTPUT_MAX_BYTES);
  const bigParsed = JSON.parse(bigText) as Shown;
  assert.equal(bigParsed.tradesTotal, 25);
  assert.equal(bigParsed.tradesTrimmedForSize, 25);
  assert.ok(bigParsed.tradesShown > 0 && bigParsed.tradesShown < 25);
  assert.deepEqual(bigParsed.trades.map(t => t.id), Array.from({ length: bigParsed.tradesShown }, (_, i) => `t-${i * 2 + 1}`), '留下的是最近的几笔');
  assert.deepEqual(single.candidates.map(c => c.pairKey), [K2]);
  assert.deepEqual(Object.keys(single.config.pairs), [K2]);
  assert.deepEqual(single.positions, []);
  assert.deepEqual(single.byPair.map(row => row.pairKey), [K2]);
  assert.deepEqual(single.events.map(item => item.id), [2, 3]);
  assert.deepEqual(Object.keys(single.stats.byPair), [K2]);
  assert.deepEqual(single.stats.all, scalpStub.stats.all);
  assert.deepEqual(single.paused, {});
  assert.deepEqual(single.cooldown, { [K2]: 1796283639000 });

  // 成交以外的部分（在途持仓的订单）自己超预算：先省略其 quotes 与 path，还超就每仓只留最近 5 条；应答仍是完整的 JSON。
  type Tight = Omit<Shown, 'positions'> & {
    orderQuotesOmittedInPositions?: boolean; positionOrdersTrimmedForSize?: boolean;
    positions: { id: string; ordersTotal?: number; orders: Record<string, unknown>[] }[];
  };
  const heavy = (count: number) => ({
    ...scalpStub,
    positions: Array.from({ length: count }, (_, p) => ({ id: `p-${p}`, pairKey: K1, orders: Array.from({ length: 40 }, (_, j) => orderOf(p * 100 + j)) })),
  });
  for (const [count, trades] of [[4, 15], [20, 15], [20, 5], [20, 0]] as const) {
    const stub = heavy(count);
    assert.ok(Buffer.byteLength(JSON.stringify({ ...stub, trades: [] })) > OUTPUT_MAX_BYTES, '在途持仓本身就大于 100 KiB');
    const tightText = (await call(async () => stub, 'varlighter', { view: 'scalp', trades })).result!.content[0]!.text;
    assert.doesNotMatch(tightText, /已截断/);
    assert.ok(Buffer.byteLength(tightText) < OUTPUT_MAX_BYTES);
    const tight = JSON.parse(tightText) as Tight;
    assert.equal(tight.orderQuotesOmittedInPositions, true);
    assert.equal(tight.positions.length, count, '持仓一个不少');
    assert.equal(tight.positions.some(position => position.orders.some(order => 'quotes' in order || 'path' in order)), false);
    assert.equal(tight.tradesTotal, 50);
    assert.equal(Object.keys(tight).at(-1), 'trades');
    assert.equal(tight.trades.length, tight.tradesShown);
    assert.deepEqual(tight.trades.map(t => t.id), Array.from({ length: tight.tradesShown }, (_, i) => `t-${i}`), '留下的是最近的几笔');
    if (trades > 0) assert.equal(tight.tradesTrimmedForSize, tight.tradesShown < trades ? trades : undefined);
    else { assert.equal(tight.tradesShown, 0); assert.equal(tight.tradesTrimmedForSize, undefined); }
    if (count === 20 && trades === 5) assert.equal(tight.tradesShown, 5, '在途持仓收紧后要的 5 笔都放得下，不带 tradesTrimmedForSize');
    if (count === 4) {
      // 4 仓去掉逐笔盘口就够了：不走第二级，每仓 40 条订单都在。
      assert.equal(tight.positionOrdersTrimmedForSize, undefined);
      assert.ok(tight.positions.every(position => position.ordersTotal === undefined && position.orders.length === 40));
    }
    if (count === 20) {
      assert.equal(tight.positionOrdersTrimmedForSize, true);
      assert.ok(tight.positions.every(position => position.ordersTotal === 40 && position.orders.length === 5));
      assert.deepEqual(tight.positions[1]!.orders.map(order => order.clientId), [135, 136, 137, 138, 139].map(i => 35184372088832 + i), '留下的是最近 5 条');
    }
  }
  // 超预算但在途持仓没有可省的内容时不出现这两个标记。
  const bulky = projectScalpView({ ...scalpStub, positions: [], note: 'x'.repeat(OUTPUT_MAX_BYTES) }, { trades: 15 }) as Tight;
  assert.equal(bulky.orderQuotesOmittedInPositions, undefined);
  assert.equal(bulky.positionOrdersTrimmedForSize, undefined);
  assert.equal(bulky.tradesShown, 0);
  assert.equal(bulky.tradesTrimmedForSize, 15);
  assert.equal(Object.keys(bulky).at(-1), 'trades');
  // 没超预算时不动在途持仓，也不出现这两个标记。
  assert.equal((parsed as unknown as Tight).orderQuotesOmittedInPositions, undefined);
  assert.equal((parsed as unknown as Tight).positionOrdersTrimmedForSize, undefined);

  const none = projectScalpView(scalpStub, { trades: 0 }) as Shown;
  assert.deepEqual(none.trades, []);
  assert.equal(none.tradesTotal, 50);
  assert.equal(none.tradesShown, 0);
  assert.equal(none.positions.length, 1);

  // 旧版平台（没有 stats）照样裁剪；读不到时原样返回。
  const { stats: _stats, ...legacy } = scalpStub;
  const old = projectScalpView(legacy, { trades: 15 }) as Shown;
  assert.equal(old.tradesShown, 15);
  assert.equal('stats' in old, false);
  assert.deepEqual(old.candidates.map(c => c.pairKey), [K1, K2, K4]);
  assert.deepEqual(projectScalpView({ unavailable: '404' }, { trades: 15 }), { unavailable: '404' });

  // view=scalp_telemetry 超 90 KiB 预算时从最旧订单起裁短，保证输出完整合法 JSON 且不触发 100 KiB 截断
  const bigTelemetry = {
    now: 2_000, hours: 24, from: 0, to: 2_000, retentionDays: 14, symbol: null, telemetrySince: 0, earliestOrderAt: 100,
    ordersShown: 200, ordersTotal: 200,
    summary: { sent: 200, filled: 100, iocMiss: 100, otherZero: 0 },
    link: {},
    orders: Array.from({ length: 200 }, (_, i) => ({
      clientId: 2 ** 45 + 200 - i, pairKey: K1, role: 'open', side: 'buy', qty: 1, filledQty: 0,
      status: '拒单详情_' + '测'.repeat(200),
    })),
  };
  assert.ok(Buffer.byteLength(JSON.stringify(bigTelemetry)) > OUTPUT_MAX_BYTES);
  const trimmed = projectScalpTelemetryView(bigTelemetry) as { ordersShown: number; ordersTrimmedForSize?: number; orders: unknown[] };
  assert.ok(Buffer.byteLength(JSON.stringify(trimmed)) <= OUTPUT_MAX_BYTES);
  assert.equal(trimmed.ordersTrimmedForSize, 200);
  assert.equal(trimmed.ordersShown, trimmed.orders.length);
  assert.ok(trimmed.orders.length > 0 && trimmed.orders.length < 200);

  // view=scalp_profit 超 90 KiB 预算时保峰谷压缩 points，保留终点、极值与最深回撤
  let cum = 0;
  let peak = 0;
  const bigProfitPoints = Array.from({ length: 600 }, (_, i) => {
    const delta = i === 150 ? 25 : i === 300 ? -40 : 0.2;
    cum += delta;
    if (cum > peak) peak = cum;
    const dd = cum - peak;
    return {
      t: 1_700_000_000_000 + i * 1_000,
      cumTrades: i + 1,
      count: 1,
      cumNetUsd: cum,
      cumNetBeforeRebateUsd: cum - 0.1 * (i + 1),
      cumGrossUsd: cum,
      cumRebateUsd: 0.1 * (i + 1),
      drawdownNetUsd: dd,
      drawdownBeforeRebateUsd: dd - 0.1 * (i + 1),
      deltaNetUsd: delta,
      deltaNetBeforeRebateUsd: delta - 0.1,
      pairKey: K1,
      side: 'buy',
      reason: 'flip',
      netBps: 10,
      estimated: false,
    };
  });
  const bigProfit = {
    now: 2_000, hours: 168, from: 0, to: 2_000, retentionDays: 90, symbol: null, tradesSince: 0, earliestTradeAt: 100,
    tradesTotal: 600, pointsShown: 600, downsampled: false, availablePairs: [K1],
    summary: { trades: 600, wins: 599, netUsd: cum, maxDrawdownUsd: 40 },
    points: bigProfitPoints,
  };
  assert.ok(Buffer.byteLength(JSON.stringify(bigProfit)) > OUTPUT_MAX_BYTES);
  const trimmedProfit = projectScalpProfitView(bigProfit) as {
    pointsShown: number;
    downsampled: boolean;
    pointsTrimmedForSize?: number;
    points: { cumNetUsd: number; drawdownNetUsd: number }[];
  };
  assert.ok(Buffer.byteLength(JSON.stringify(trimmedProfit)) <= OUTPUT_MAX_BYTES);
  assert.equal(trimmedProfit.pointsTrimmedForSize, 600);
  assert.equal(trimmedProfit.downsampled, true);
  assert.equal(trimmedProfit.pointsShown, trimmedProfit.points.length);
  assert.ok(trimmedProfit.points.length > 0 && trimmedProfit.points.length < 600);
  assert.equal(trimmedProfit.points.at(-1)!.cumNetUsd, cum);
  assert.equal(Math.min(...trimmedProfit.points.map(p => p.drawdownNetUsd)), -40);
});

test('MCP：真实 openVarLighter 引擎下读取 view=arb、arb_history、live 与 xyz 配对，非双实时流 arb_history 报错', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-mcp-engine-'));
  let clock = Date.UTC(2026, 11, 1, 16, 0), transportCalls = 0;
  const store = openVarLighterStore(join(dir, VARLIGHTER_FILE));
  store.setState(SETTINGS_KEY, {
    revision: 1,
    global: { ...DEFAULT_GLOBAL, minSamples: 15 },
    symbols: {},
    confirmed: ['xyz:NVDA|entropy:NVDA'],
    combos: ['xyz|entropy', 'var|rh'],
    pairs: [],
    auto: [],
  }, clock);
  store.setState(ARB_CONFIG_KEY, { ...DEFAULT_ARB_CONFIG, enabled: true, pairs: ['xyz:NVDA|entropy:NVDA'] }, clock);
  store.addSamples(Array.from({ length: 80 }, (_, i) => {
    const t = clock - (80 - i) * 60_000;
    return {
      symbol: 'xyz:NVDA|entropy:NVDA',
      t,
      receivedAt: t,
      decisionAt: t,
      captureKind: 'decision' as const,
      regime: 'rth' as const,
      ratio: 1,
      aAt: t, aMark: 150.15, aIndex: 150.15, aFunding: 0.00001,
      aBid0: 150.1, aAsk0: 150.2, aBid1k: 150.0, aAsk1k: 150.3, aBid100k: 149.8, aAsk100k: 150.5,
      aBidRx: 150.1, aAskRx: 150.2, aRxAt: t, aBidTk: null, aAskTk: null, aTkAt: null, aTkQty: null, aTkReceivedAt: null,
      bAt: t, bMark: 150.05, bIndex: 150.05, bFunding: 0.00001,
      bBid0: 150.0, bAsk0: 150.1, bBid1k: 149.9, bAsk1k: 150.2, bBid100k: 149.7, bAsk100k: 150.4,
      bBidRx: 150.0, bAskRx: 150.1, bRxAt: t, bBidTk: null, bAskTk: null, bTkAt: null, bTkQty: null, bTkReceivedAt: null,
      varSource: null,
      varLagMs: null,
    };
  }));
  store.close();

  const fetchImpl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    transportCalls++;
    const url = String(input instanceof Request ? input.url : input);
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {};
    if (url.includes('variational.io')) {
      return Response.json({ listings: [{ ticker: 'NVDA', name: 'NVIDIA', mark_price: '150' }] });
    }
    if (url.includes('/orderBookDetails')) {
      return Response.json({
        code: 200,
        order_book_details: [{ symbol: 'NVDA', market_id: 1, market_type: 'perp', status: 'active', size_decimals: 2, price_decimals: 2, min_base_amount: '0.01', min_quote_amount: '10', taker_fee: '0', mark_price: '150' }],
      });
    }
    if (body.type === 'metaAndAssetCtxs') {
      const dex = body.dex === 'xyz' ? 'xyz' : 'io';
      return Response.json([
        { universe: [{ name: `${dex}:NVDA`, szDecimals: 2, maxLeverage: 10, deployerFeeScale: '1', growthMode: 'enabled' }], collateralToken: 0 },
        [{ markPx: '150.0', oraclePx: '150.0', funding: '0.00001' }],
      ]);
    }
    return Response.json({});
  };
  const fakeSock = () => { transportCalls++; return { readyState: 1, onopen: null, onmessage: null, onclose: null, onerror: null, send() {}, close() {} }; };
  const holder = openVarLighter(dir, { now: () => clock, fetchImpl: fetchImpl as typeof fetch, connect: fakeSock as never }, () => {});
  let p: Awaited<ReturnType<typeof platform>> | undefined;
  try {
    assert.ok(holder.engine, holder.error ?? 'DEX 引擎启动失败');
    const ac = new AbortController();
    await holder.engine.pollVar(ac.signal);
    await holder.engine.refreshCatalog(ac.signal, 'rh');
    await holder.engine.refreshCatalog(ac.signal, 'entropy');
    await holder.engine.refreshCatalog(ac.signal, 'xyz');
    p = await platform(['portfolio'], localDexForward(varLighterViews(holder), () => {}));
    const get = platformGet({ base: new URL(p.base), token: p.token });
    const callsBefore = transportCalls;
    assert.ok(callsBefore > 0);

    const arbRes = await call(get, 'varlighter', { view: 'arb' });
    assert.equal(arbRes.result?.isError, undefined, arbRes.result?.content[0]?.text);
    const arb = JSON.parse(arbRes.result!.content[0]!.text) as { candidatesTotal: number; candidates: { key: string }[] };
    assert.equal(arb.candidatesTotal, 1);
    assert.deepEqual(arb.candidates.map(c => c.key), ['xyz:NVDA|entropy:NVDA']);

    const histRes = await call(get, 'varlighter', { view: 'arb_history', symbol: 'xyz:NVDA|entropy:NVDA', hours: 4, points: 10 });
    assert.equal(histRes.result?.isError, undefined, histRes.result?.content[0]?.text);
    const hist = JSON.parse(histRes.result!.content[0]!.text) as { symbol: string; hours: number; sampleCount: number; points: unknown[] };
    assert.equal(hist.symbol, 'xyz:NVDA|entropy:NVDA');
    assert.equal(hist.hours, 4);
    assert.ok(hist.points.length > 0 && hist.sampleCount > 0);
    const historyPath = '/api/varlighter/arb/history?symbol=' + encodeURIComponent(hist.symbol) + '&hours=4&points=10';
    const publicKey = await fetch(p.base + '/api/read-token/generate', { method: 'POST', headers: { cookie: p.cookie, 'content-type': 'application/json', 'x-pa-executor': '1' }, body: JSON.stringify({ name: 'public', scopes: ['public'] }) });
    const publicToken = (await publicKey.json() as { token: string }).token;
    const readHistory = (token = p!.token, path = historyPath) => fetch(p!.base + path, { headers: { authorization: 'Bearer ' + token, 'accept-encoding': 'gzip' } });
    assert.equal((await readHistory(publicToken)).status, 403);
    assert.equal((await readHistory(publicToken, '/api/varlighter/arb')).status, 403);
    assert.equal((await readHistory(p.token, historyPath.replace('points=10', 'points=361'))).status, 400);
    const added = openVarLighterStore(join(dir, VARLIGHTER_FILE));
    try {
      const last = added.samples(hist.symbol, clock - 4 * 3600_000, clock).at(-1)!;
      added.addSamples([{ ...last, t: clock, receivedAt: clock, decisionAt: clock }]);
    } finally { added.close(); }
    const cached = await readHistory();
    assert.equal(cached.status, 200);
    assert.equal(cached.headers.get('content-encoding'), 'gzip');
    assert.equal((await cached.json() as typeof hist).sampleCount, hist.sampleCount);
    clock += 61_000;
    const fresh = await (await readHistory()).json() as typeof hist;
    assert.equal(fresh.sampleCount, hist.sampleCount + 1);

    const liveRes = await call(get, 'varlighter', { view: 'live', trades: 10 });
    assert.equal(liveRes.result?.isError, undefined, liveRes.result?.content[0]?.text);
    const live = JSON.parse(liveRes.result!.content[0]!.text) as { tradesTotal: number; marketOmittedInClosedTrades: boolean };
    assert.equal(live.tradesTotal, 0);
    assert.equal(live.marketOmittedInClosedTrades, true);

    // 真实 openVarLighter 引擎下读取 view=scalp_telemetry（含 status 中 URL/IP/地址服务端脱敏）
    const telStore = openVarLighterStore(join(dir, VARLIGHTER_FILE));
    try {
      telStore.upsertScalpOrder({
        clientId: 2 ** 45 + 99, pairKey: 'binance:NVDAUSDT|entropy:NVDA', role: 'open', side: 'buy',
        qty: 1, filledQty: 0, expectedPrice: 150, limitPrice: 150.1, avgPrice: null, slippageBps: null,
        leadMoveBps: 8, signalAt: clock - 1_000, sentAt: clock - 900, ackAt: clock - 100, confirmAt: clock,
        confirmSource: 'sync', status: `拒单 https://internal.local/x 10.0.0.9 ${ADDRESS}`,
        prepMs: 3, httpMs: 800, totalMs: 900, submitTransport: 'ws', iocMiss: false,
      });
      telStore.upsertScalpTrade({
        id: 'mcp-profit-1', pairKey: 'binance:NVDAUSDT|entropy:NVDA', symbol: 'NVDA', entropySymbol: 'io:NVDA',
        side: 'buy', openedAt: clock - 20_000, closedAt: clock - 5_000, qty: 2, entryPrice: 150, exitPrice: 150.5,
        notionalUsd: 300, grossUsd: 1.0, feesUsd: -0.02, grossFeesUsd: 0.08, rebateUsd: 0.1,
        netBeforeRebateUsd: 0.92, netBeforeRebateBps: 30.67, netUsd: 1.02, netBps: 34.0, reason: 'flip', estimated: false,
      });
    } finally { telStore.close(); }
    const telRes = await call(get, 'varlighter', { view: 'scalp_telemetry', hours: 24, limit: 10 });
    const fullTelemetry = await fetch(p.base + '/api/varlighter/scalp/telemetry?hours=24&limit=10', { headers: { cookie: p.cookie } });
    assert.equal(fullTelemetry.status, 200);
    const sessionText = await fullTelemetry.text();
    for (const original of [ADDRESS, 'internal.local', '10.0.0.9']) assert.ok(sessionText.includes(original));
    assert.equal(telRes.result?.isError, undefined, telRes.result?.content[0]?.text);
    const telText = telRes.result!.content[0]!.text;
    assert.doesNotMatch(telText, /https?:\/\/|10\.0\.0\.9/);
    assert.ok(!telText.includes(ADDRESS));
    const tel = JSON.parse(telText) as { hours: number; ordersTotal: number; orders: { clientId: string }[] };
    assert.equal(tel.hours, 24);
    assert.equal(tel.ordersTotal, 1);
    assert.ok(sessionText.includes(String(2 ** 45 + 99)));
    assert.ok(!telText.includes(String(2 ** 45 + 99)));
    assert.match(tel.orders[0]!.clientId, /^acct-[0-9a-f]{8}$/);

    const profitRes = await call(get, 'varlighter', { view: 'scalp_profit', hours: 168, points: 10 });
    assert.equal(profitRes.result?.isError, undefined, profitRes.result?.content[0]?.text);
    const profitText = profitRes.result!.content[0]!.text;
    assert.ok(!profitText.includes(ADDRESS));
    const profit = JSON.parse(profitText) as { hours: number; tradesTotal: number; pointsShown: number; summary: { netUsd: number } };
    assert.equal(profit.hours, 168);
    assert.equal(profit.tradesTotal, 1);
    assert.equal(profit.pointsShown, 1);
    assert.equal(profit.summary.netUsd, 1.02);

    // 真实引擎下核验 view=maker & view=maker_telemetry 经令牌、投影与 90 KiB 预算裁剪
    const makerRes = await call(get, 'varlighter', { view: 'maker' });
    assert.equal(makerRes.result?.isError, undefined, makerRes.result?.content[0]?.text);
    const makerTelRes = await call(get, 'varlighter', { view: 'maker_telemetry', hours: 24, limit: 10 });
    assert.equal(makerTelRes.result?.isError, undefined, makerTelRes.result?.content[0]?.text);
    const bigMaker = projectMakerView({
      config: { on: true, pairs: {} },
      candidates: [],
      positions: [],
      activeOrders: [],
      recentOrders: [],
      cooldownUntil: {
        'lighter:NVDA|entropy:NVDA:buy': 9_999_999,
        'lighter:NVDA|entropy:NVDA:sell': 9_999_998,
        'lighter:AAPL|entropy:AAPL:buy': 9_999_997,
      },
      trades: Array.from({ length: 120 }, (_, i) => ({ id: `t-${i}`, pairKey: 'lighter:NVDA|entropy:NVDA', pad: 'x'.repeat(1200) })),
    }, { trades: 120, symbol: 'lighter:NVDA|entropy:NVDA' }) as { tradesShown: number; trades: unknown[]; cooldownUntil?: Record<string, number> };
    assert.ok(Buffer.byteLength(JSON.stringify(bigMaker)) < OUTPUT_MAX_BYTES);
    assert.ok(bigMaker.tradesShown < 120);
    assert.deepEqual(Object.keys(bigMaker.cooldownUntil ?? {}).sort(), [
      'lighter:NVDA|entropy:NVDA:buy',
      'lighter:NVDA|entropy:NVDA:sell',
    ]);
    const bigMakerTel = projectMakerTelemetryView({
      orders: Array.from({ length: 150 }, (_, i) => ({ id: `o-${i}`, pad: 'y'.repeat(1200) })),
      trades: [],
    }) as { ordersShown: number; ordersTrimmedForSize?: number };
    assert.ok(Buffer.byteLength(JSON.stringify(bigMakerTel)) < OUTPUT_MAX_BYTES);
    assert.ok((bigMakerTel.ordersTrimmedForSize ?? 0) === 150);

    const varRejected = await call(get, 'varlighter', { view: 'arb_history', symbol: 'var:NVDA|rh:NVDA' });
    assert.equal(varRejected.result?.isError, true);
    assert.match(varRejected.result!.content[0]!.text, /400.*双实时行情流/);
    assert.equal(transportCalls, callsBefore);
  } finally {
    await p?.close();
    holder.engine?.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('MCP：asset_positions 的范围过滤、参数校验、路径构造与 90 KiB 裁剪投影', async () => {
  // 1. 范围过滤：system 令牌看不到且不能调 asset_positions，portfolio 令牌列出
  const pSys = await platform(['system']);
  try {
    const get = platformGet({ base: new URL(pSys.base), token: pSys.token });
    const scopes = tokenScopes(get);
    const listed = await handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, get, scopes) as { result: { tools: { name: string }[] } };
    assert.equal(listed.result.tools.some(t => t.name === 'asset_positions'), false);
    const refused = await call(get, 'asset_positions', { exchange: 'binance' }, scopes);
    assert.equal(refused.result?.isError, true);
    assert.match(refused.result!.content[0]!.text, /portfolio/);
  } finally { await pSys.close(); }

  // 2. 参数校验与生成的 HTTP 查询串
  const seen: string[] = [];
  const fakeGet: Get = async path => {
    seen.push(path);
    return {
      schemaVersion: 1, generatedAt: '2026-12-05T00:00:00.000Z',
      exchanges: [
        { id: 'binance', name: 'Binance', accounts: [{ accountId: 'acct-11112222', name: 'SHOULD_STRIP_NAME', configured: true, revision: 'SHOULD_STRIP', scopes: [{ id: 'pm-um', label: 'PM UM', status: 'live', refreshing: false, fetchedAt: '2026-12-05T00:00:00.000Z', error: null, positions: [{ id: 'pos-hash', symbol: 'BTCUSDT', instrumentId: 'BTCUSDT', side: 'short', quantity: '2.45', quantityUnit: 'BTC', cycle: { status: 'complete', net: '100', evidence: { rows: ['secret'] } } }] }] }] },
        { id: 'okx', name: 'OKX', accounts: [{ accountId: 'acct-33334444', configured: false, scopes: [{ id: 'SWAP', label: 'SWAP', status: 'unconfigured', refreshing: false, fetchedAt: null, error: null, positions: [] }] }] },
      ],
    };
  };
  const rDefault = await call(fakeGet, 'asset_positions', {});
  assert.equal(rDefault.result?.isError, undefined);
  assert.equal(seen[0], '/api/asset/positions?wait=1');
  const parsedDefault = JSON.parse(rDefault.result!.content[0]!.text) as { unconfiguredExchanges: string[]; exchanges: { id: string; accounts: { revision?: unknown; scopes: { positions: { id?: unknown; cycle?: { evidence?: unknown; net?: string } }[] }[] }[] }[] };
  assert.deepEqual(parsedDefault.exchanges.map(e => e.id), ['binance']);
  assert.deepEqual(parsedDefault.unconfiguredExchanges, ['okx']);
  assert.equal('revision' in parsedDefault.exchanges[0]!.accounts[0]!, false);
  assert.equal('name' in parsedDefault.exchanges[0]!.accounts[0]!, false);
  assert.equal('id' in parsedDefault.exchanges[0]!.accounts[0]!.scopes[0]!.positions[0]!, false);
  assert.equal('evidence' in parsedDefault.exchanges[0]!.accounts[0]!.scopes[0]!.positions[0]!.cycle!, false);
  assert.equal(parsedDefault.exchanges[0]!.accounts[0]!.scopes[0]!.positions[0]!.cycle!.net, '100');

  const rFiltered = await call(fakeGet, 'asset_positions', { exchange: 'binance', wait: false, includeCycle: false });
  assert.equal(rFiltered.result?.isError, undefined);
  assert.equal(seen[1], '/api/asset/positions?exchange=binance&wait=0');
  assert.equal('cycle' in JSON.parse(rFiltered.result!.content[0]!.text).exchanges[0].accounts[0].scopes[0].positions[0], false);

  for (const badArgs of [
    { exchange: 'gate' },
    { wait: '1' },
    { includeUnconfigured: 1 },
    { includeCycle: 'yes' },
    { extra: true },
  ]) {
    const res = await call(fakeGet, 'asset_positions', badArgs);
    assert.equal(res.result?.isError, true, JSON.stringify(badArgs));
  }

  // 3. projectAssetPositionsView：指定未配置 exchange、includeUnconfigured=true、非 live scope 完整保留、90 KiB 各档裁剪边界
  const unconfExplicit = projectAssetPositionsView({
    schemaVersion: 1, generatedAt: '2026-12-05T00:00:00.000Z',
    exchanges: [{ id: 'okx', name: 'OKX', accounts: [{ accountId: 'acct-33334444', configured: false, scopes: [{ id: 'SWAP', status: 'unconfigured', positions: [] }] }] }],
  }, { exchange: 'okx', includeUnconfigured: false, includeCycle: true }) as { exchanges: { id: string }[]; unconfiguredExchanges?: string[] };
  assert.deepEqual(unconfExplicit.exchanges.map(e => e.id), ['okx']);
  assert.equal(unconfExplicit.unconfiguredExchanges, undefined);

  // includeUnconfigured=true 展开未配置交易所且保留已配置账户全部非 live 及空 live scope
  const expanded = projectAssetPositionsView({
    schemaVersion: 1, generatedAt: '2026-12-05T00:00:00.000Z',
    exchanges: [
      { id: 'binance', name: 'Binance', accounts: [{ accountId: 'acct-11112222', configured: true, scopes: [
        { id: 'um', status: 'loading', refreshing: true, positions: [] },
        { id: 'cm', status: 'stale', refreshing: false, positions: [] },
        { id: 'pm-um', status: 'error', refreshing: false, error: '失败', positions: [] },
        { id: 'pm-cm', status: 'unsupported', refreshing: false, error: '暂不支持', positions: [] },
        { id: 'options', status: 'live', refreshing: false, positions: [] },
      ] }] },
      { id: 'okx', name: 'OKX', accounts: [{ accountId: 'acct-33334444', configured: false, scopes: [{ id: 'SWAP', status: 'unconfigured', positions: [] }] }] },
    ],
  }, { includeUnconfigured: true, includeCycle: true }) as { unconfiguredExchanges?: string[]; exchanges: { id: string; accounts: { scopes: { id: string; status: string }[] }[] }[] };
  assert.deepEqual(expanded.exchanges.map(e => e.id), ['binance', 'okx']);
  assert.equal(expanded.unconfiguredExchanges, undefined);
  assert.deepEqual(expanded.exchanges[0]!.accounts[0]!.scopes.map(s => [s.id, s.status]), [
    ['um', 'loading'], ['cm', 'stale'], ['pm-um', 'error'], ['pm-cm', 'unsupported'], ['options', 'live'],
  ]);

  // 3a. 仅去 cycle 即可满足 90 KiB：标 cycleOmittedForSize（位于 exchanges 前），不裁剪 positions
  const cycleOnlyHeavy = Array.from({ length: 120 }, (_, i) => ({
    symbol: `CYC${i}USDT`, instrumentId: `CYC${i}USDT`, side: 'long', quantity: '1', quantityUnit: 'CYC',
    cycle: { status: 'complete', net: '10', note: 'c'.repeat(800) },
  }));
  const droppedCycleOnly = projectAssetPositionsView({
    schemaVersion: 1, generatedAt: '2026-12-05T00:00:00.000Z',
    exchanges: [{ id: 'binance', name: 'Binance', accounts: [{ accountId: 'acct-11112222', configured: true, scopes: [{ id: 'pm-um', status: 'live', positions: cycleOnlyHeavy }] }] }],
  }, { exchange: 'binance', includeUnconfigured: false, includeCycle: true }) as Record<string, unknown>;
  assert.ok(Buffer.byteLength(JSON.stringify(droppedCycleOnly)) <= 90 * 1024);
  assert.equal(droppedCycleOnly.cycleOmittedForSize, true);
  assert.equal(droppedCycleOnly.positionsTrimmedForSize, undefined);
  const droppedKeys = Object.keys(droppedCycleOnly);
  assert.ok(droppedKeys.indexOf('cycleOmittedForSize') < droppedKeys.indexOf('exchanges'), 'cycleOmittedForSize 须位于 exchanges 之前');

  // 3b. 去 cycle 后仍超 90 KiB：同步裁剪 positions
  const manyPositions = Array.from({ length: 450 }, (_, i) => ({
    symbol: `SYM${i}USDT`, instrumentId: `SYM${i}USDT`, side: 'long', quantity: '10', quantityUnit: 'SYM',
    contractSize: '1', entryPrice: '100', markPrice: '101', notional: '1010', unrealizedPnl: '10',
    leverage: '5', liquidationPrice: '50', priceCurrency: 'USDT', notionalCurrency: 'USDT', pnlCurrency: 'USDT', marginMode: 'cross',
    sourceUpdatedAt: '2026-12-05T00:00:00.000Z',
    cycle: { status: 'complete', since: '2026-12-01T00:00:00.000Z', closedQuantity: '0', closePrice: null, realizedPnl: '0', fees: '0', funding: '0', net: '0', currency: 'USDT', note: 'n'.repeat(120), updatedAt: '2026-12-05T00:00:00.000Z' },
  }));
  const trimmed = projectAssetPositionsView({
    schemaVersion: 1, generatedAt: '2026-12-05T00:00:00.000Z',
    exchanges: [{ id: 'binance', name: 'Binance', accounts: [{ accountId: 'acct-11112222', configured: true, scopes: [{ id: 'pm-um', label: 'PM UM', status: 'live', refreshing: false, fetchedAt: '2026-12-05T00:00:00.000Z', error: null, positions: manyPositions }] }] }],
  }, { exchange: 'binance', includeUnconfigured: false, includeCycle: true }) as { cycleOmittedForSize?: boolean; positionsTrimmedForSize?: boolean; exchanges: { accounts: { scopes: { positionsTotal?: number; positions: unknown[] }[] }[] }[] };
  assert.ok(Buffer.byteLength(JSON.stringify(trimmed)) <= 90 * 1024);
  assert.equal(trimmed.cycleOmittedForSize, true);
  assert.equal(trimmed.positionsTrimmedForSize, true);
  assert.ok(Object.keys(trimmed).indexOf('cycleOmittedForSize') < Object.keys(trimmed).indexOf('exchanges'));
  const scopeOut = trimmed.exchanges[0]!.accounts[0]!.scopes[0]!;
  assert.equal(scopeOut.positionsTotal, 450);
  assert.ok(scopeOut.positions.length > 0 && scopeOut.positions.length < 450);

  // 3c. includeCycle=false 超 90 KiB 或无 cycle 持仓超 90 KiB：均不得误报 cycleOmittedForSize
  const trimmedNoCycleArg = projectAssetPositionsView({
    schemaVersion: 1, generatedAt: '2026-12-05T00:00:00.000Z',
    exchanges: [{ id: 'binance', name: 'Binance', accounts: [{ accountId: 'acct-11112222', configured: true, scopes: [{ id: 'pm-um', status: 'live', positions: manyPositions }] }] }],
  }, { exchange: 'binance', includeUnconfigured: false, includeCycle: false }) as { cycleOmittedForSize?: boolean; positionsTrimmedForSize?: boolean };
  assert.equal(trimmedNoCycleArg.cycleOmittedForSize, undefined);
  assert.equal(trimmedNoCycleArg.positionsTrimmedForSize, true);

  const manyOptionsWithoutCycle = manyPositions.map(({ cycle: _cycle, ...rest }) => rest);
  const trimmedOptions = projectAssetPositionsView({
    schemaVersion: 1, generatedAt: '2026-12-05T00:00:00.000Z',
    exchanges: [{ id: 'binance', name: 'Binance', accounts: [{ accountId: 'acct-11112222', configured: true, scopes: [{ id: 'options', status: 'live', positions: manyOptionsWithoutCycle }] }] }],
  }, { exchange: 'binance', includeUnconfigured: false, includeCycle: true }) as { cycleOmittedForSize?: boolean; positionsTrimmedForSize?: boolean };
  assert.equal(trimmedOptions.cycleOmittedForSize, undefined, '输入不含 cycle 时不得误报 cycleOmittedForSize');
  assert.equal(trimmedOptions.positionsTrimmedForSize, true);

  // 4. MCP 层失败路径与状态码透传（经真实 HTTP platformGet）：旧版 403 read_only、401、429、413 必须报错，503/423 转为 { unavailable }
  let mockStatus = 503;
  let mockBody: Record<string, unknown> = { code: 'unavailable', message: '仓位服务暂不可用' };
  const statusServer = createServer((_req, res) => {
    res.writeHead(mockStatus, { 'content-type': 'application/json' });
    res.end(JSON.stringify(mockBody));
  });
  await new Promise<void>(resolve => statusServer.listen(0, '127.0.0.1', resolve));
  try {
    // Isolate unrelated response fixtures: 429 now blocks the same connection until Retry-After.
    const statusGet = () => platformGet({ base: new URL(`http://127.0.0.1:${(statusServer.address() as AddressInfo).port}`), token: 'synthetic-token' });
    for (const [status, code, msg] of [
      [403, 'read_only', '只读令牌不能访问这个接口'],
      [401, 'token', '令牌无效或已吊销'],
      [429, 'token_rate', '请求过于频繁'],
      [413, 'too_large', '应答过大'],
    ] as const) {
      mockStatus = status;
      mockBody = { code, message: msg };
      const res = await call(statusGet(), 'asset_positions', { exchange: 'binance' });
      assert.equal(res.result?.isError, true, `status ${status} 须返回工具错误`);
      assert.ok(res.result!.content[0]!.text.includes(msg));
    }
    for (const status of [503, 423] as const) {
      mockStatus = status;
      mockBody = { code: 'unavailable', message: '暂不可用' };
      const res = await call(statusGet(), 'asset_positions', { exchange: 'binance' });
      assert.equal(res.result?.isError, undefined, `status ${status} 应转为 unavailable`);
      assert.match(res.result!.content[0]!.text, /unavailable/);
    }
  } finally {
    await new Promise(resolve => statusServer.close(resolve));
  }

  // 5. 端到端：未配置资产账本时返回 { unavailable } 而不报错
  const pNoAsset = await platform(['portfolio']);
  try {
    const get = platformGet({ base: new URL(pNoAsset.base), token: pNoAsset.token });
    const res = await call(get, 'asset_positions', { exchange: 'binance' });
    assert.equal(res.result?.isError, undefined);
    assert.match(res.result!.content[0]!.text, /unavailable/);
  } finally { await pNoAsset.close(); }

  // 6. 端到端真实资产后端：handle → platformGet → assetHttp → readTokenAssetPositionsView → createRedactor → projectAssetPositionsView
  const workDir = mkdtempSync(join(tmpdir(), 'tp-mcp-asset-e2e-'));
  const wbFile = join(workDir, 'workbench.sqlite');
  const dataDir = join(workDir, 'data');
  const assetFile = join(dataDir, ASSET_DB_FILE);
  const now = Date.UTC(2026, 11, 5);
  const BN_KEY = 'mcp-e2e-bn-key-0001';
  const BN_SEC = 'mcp-e2e-bn-sec-0002';
  const ASTER_UUID = '660e8400-e29b-41d4-a716-446655440000';
  const ASTER_NAME = '私密账号备注';
  const EVIDENCE_ID = 'mcp-e2e-evidence-777';
  let store: ReturnType<typeof createAssetStore> | undefined;
  let pAsset: Awaited<ReturnType<typeof platform>> | undefined;
  try {
    writeWorkbenchLedger(wbFile, { now });
    importLedger({ from: wbFile, owner: OWNER, dataDir, now: () => now });
    writeFileSync(join(dataDir, CREDENTIAL_KEY_FILE), '3'.repeat(64) + '\n', { mode: 0o600, flag: 'wx' });
    const seedDb = openAssetDb(assetFile, { mode: 'service' });
    try { seedDb.prepare("UPDATE settings SET value = '[]' WHERE key = 'aster-accounts'").run(); } finally { seedDb.close(); }
    store = createAssetStore(assetFile, {
      now: () => now,
      sources: {
        quotes: async () => ({}),
        yuanQuote: async () => ({ rate: 7.25, status: { source: 'Frankfurter', fetchedAt: new Date(now).toISOString(), rateDate: null, error: null } }),
        syncBinance: async () => ({ total: 50000, details: [] }),
        syncAster: async () => ({ total: 1000, details: [] }),
        validateAsterWallet: () => ({ address: ADDRESS }),
      },
      positions: {
        permission: async () => {},
        read: async (c, id) => {
          if (c.exchange === 'binance' && id === 'pm-um') return [makeAssetPosition('BTCUSDT', 'short', '2.45', 'BTC')];
          if (c.exchange === 'binance' && (id === 'um' || id === 'cm')) throw new Error('classic unavailable');
          if (c.exchange === 'aster') return [makeAssetPosition('XAUUSDT', 'long', '2', 'XAU')];
          return [];
        },
        cycle: async () => ({
          status: 'complete', since: new Date(now - 3600_000).toISOString(), closedQuantity: '0', closePrice: null,
          realizedPnl: '10', fees: '-1', funding: '2', net: '11', currency: 'USDT',
          note: `诊断 https://secret.internal/x ${ADDRESS}`,
          updatedAt: new Date(now).toISOString(),
          evidence: { version: 1, coverageStart: new Date(now - 3600_000).toISOString(), coverageEnd: new Date(now).toISOString(), openingFound: true, totalRows: 1, truncated: false, rows: [{ id: EVIDENCE_ID, time: new Date(now).toISOString(), kind: 'fill', status: 'included', quantity: '1', price: '50000', fraction: '1', side: 'sell', closingQuantity: null, realizedPnl: '0', fee: '-1', feeCurrency: 'USDT', amount: null, currency: 'USDT', reason: '' }] },
        }),
      },
    });
    await store.connect({ exchange: 'binance', apiKey: BN_KEY, apiSecret: BN_SEC });
    await store.saveAsterAccount({ id: ASTER_UUID, name: ASTER_NAME, walletAddress: ADDRESS, privateKey: '0x' + '22'.repeat(32) }, false);
    pAsset = await platform(['portfolio'], undefined, store);
    const get = platformGet({ base: new URL(pAsset.base), token: pAsset.token });
    const res = await call(get, 'asset_positions', {});
    assert.equal(res.result?.isError, undefined, res.result?.content[0]?.text);
    const text = res.result!.content[0]!.text;
    for (const leak of [BN_KEY, BN_SEC, ASTER_UUID, ASTER_NAME, ADDRESS, EVIDENCE_ID, 'https://secret.internal', '"revision"', '"evidence"']) {
      assert.equal(text.includes(leak), false, `MCP 端到端输出不得泄露 ${leak}`);
    }
    const parsed = JSON.parse(text) as { unconfiguredExchanges: string[]; exchanges: { id: string; accounts: { accountId: string; scopes: { id: string; status: string; positions: { symbol: string }[] }[] }[] }[] };
    assert.deepEqual(parsed.exchanges.map(e => e.id), ['binance', 'aster']);
    assert.ok(parsed.unconfiguredExchanges.includes('okx') && parsed.unconfiguredExchanges.includes('variational'));
    assert.match(parsed.exchanges[0]!.accounts[0]!.accountId, /^acct-[0-9a-f]{8}$/);
    assert.equal(parsed.exchanges[0]!.accounts[0]!.scopes.find(s => s.id === 'pm-um')!.positions[0]!.symbol, 'BTCUSDT');
  } finally {
    await pAsset?.close();
    store?.close();
    rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('MCP：var_screener 覆盖 overview/screen/detail/funding_stats/history 五视图及旧服优雅降级', async () => {
  const now = Date.UTC(2026, 11, 4, 12);
  const sampleItem = {
    ticker: 'BTC-PERP', symbol: 'BTC', name: 'Bitcoin', contractType: 'perpetual', category: 'crypto',
    markPrice: 90000, volume24hUsd: 5e8, longOiUsd: 2e6, shortOiUsd: 2e6, totalOiUsd: 4e6,
    fundingAnnualized: 0.05, fundingIntervalS: 3600,
    spreadBaseBps: 1.0, spread1kBps: 2.0, spread100kBps: 8.0, quoteUpdatedAt: now - 5_000,
    marketStatus: 'open', quoteStale: false,
    oiMedian24h: 3.8e6, spreadBaseMedian24h: 1.1, spread1kMedian24h: 2.1, spread100kMedian24h: 8.2,
    historySamples: 100, watched: true,
    livePrice: { state: 'live', markPrice: 90010, indexPrice: 90005, at: now - 1_000, receivedAt: now - 500, driftBps: 1.1 },
    externalFunding: [
      { venue: 'binance', symbol: 'BTCUSDT', annualized: 0.25, rate: 0.000228, intervalHours: 8, nextAt: now + 3_600_000, spreadBps: 1.0, takerFeeBps: 4.0 },
      { venue: 'bybit', symbol: 'BTCUSDT', annualized: 0.15, rate: 0.000137, intervalHours: 8, nextAt: now + 3_600_000, spreadBps: 2.0, takerFeeBps: 5.5 },
    ],
    quotes: { base: { bid: '89995', ask: '90005', spreadBps: 1.1 }, size1k: { bid: '89991', ask: '90009', spreadBps: 2.0 }, size100k: null, updatedAt: now - 5_000 },
    confirmedRwaKind: null,
  };
  const sampleStats = {
    window: '24h', windowHours: 24, generatedAt: now, persisted: true, stepMinutes: 15, minSamples: 16, minSpanHours: 4, error: null,
    pairs: [
      { symbol: 'BTC', venue: 'binance', samples: 96, spanHours: 24, meanVar: 0.05, meanExt: 0.24, meanDiff: 0.19, medianDiff: 0.19, stdDiff: 0.02, dominantDir: 'long_var_short_ext', sameDirPct: 98, flips: 0, sufficient: true, grade: 'high', latestAt: now },
      { symbol: 'BTC', venue: 'bybit', samples: 96, spanHours: 24, meanVar: 0.05, meanExt: 0.14, meanDiff: 0.09, medianDiff: 0.09, stdDiff: 0.01, dominantDir: 'long_var_short_ext', sameDirPct: 95, flips: 0, sufficient: true, grade: 'high', latestAt: now },
    ],
  };
  const baseView = {
    rest: { at: now, error: null, staleAfterMs: 90_000, stale: false },
    marketStatusWs: { state: 'open', since: now - 60_000, lastMessageAt: now, reconnects: 0, knownCount: 1, openCount: 1, closedCount: 0 },
    pricesWs: { active: true, state: 'open', since: now - 60_000, lastTickAt: now, reconnects: 0, watching: ['BTC'], confirmedCount: 1, unsupportedCount: 0, limit: 20 },
    history: { windowHours: 24, totalSnapshots: 100, oldestAt: now - 86_400_000 },
    fundingHistory: { enabled: true, persisted: true, stepMinutes: 15, retentionDays: 8, pairCount: 2, bucketCount: 192, oldestAt: now - 86_400_000, latestAt: now, error: null },
    externalFunding: { source: 'monitor', updatedAt: now, matchedSymbols: 1, venues: [{ id: 'binance', name: 'Binance', ok: true, count: 1, updatedAt: now, error: null }] },
    platform: { totalVolume24hUsd: 1e9, cumulativeVolumeUsd: 1e11, tvlUsd: 2e8, totalOpenInterestUsd: 3e8, numMarkets: 597 },
    items: [sampleItem],
  };
  let legacyServer = false;
  const seenPaths: string[] = [];
  const fakeGet: Get = async path => {
    seenPaths.push(path);
    if (path.startsWith('/api/var-screener/screen')) {
      if (legacyServer) throw new PlatformError('平台拒绝：403 只读令牌不能访问这个接口', 403, null, 'read_only');
      return { ...baseView, fundingStatsAvailable: true, summary: { totalItems: 1, openCount: 1, eligibleCount: 1, matchedCount: 1, matchedExternalCount: 1, stableCount: 1, topFundingGap: null, fastestPayback: null, minSpreadBps: 2, medianSpreadBps: 2, medianOiUsd: 4e6 }, pagination: { limit: 25, offset: 0, returned: 1, total: 1, hasMore: false }, rows: [{ symbol: 'BTC', score: 90 }] };
    }
    if (path === '/api/var-screener?symbol=BTC') return baseView;
    if (path === '/api/var-screener?compact=1') return baseView;
    if (path.startsWith('/api/var-screener/funding-stats')) return sampleStats;
    if (path.startsWith('/api/var-screener/history')) {
      return {
        symbol: 'BTC', venue: 'binance', hours: 72, generatedAt: now, persisted: true, stepMinutes: 15, minSamples: 48, minSpanHours: 12, error: null,
        stats: { ...sampleStats.pairs[0]!, iqrDiff: 0.01, minDiff: 0.15, maxDiff: 0.25 },
        points: Array.from({ length: 200 }, (_, i) => ({ at: now - (200 - i) * 900_000, varAnn: 0.05, extAnn: 0.24, diffAnn: 0.19, varSpreadBaseBps: 1, varSpread1kBps: 2, varSpread100kBps: 8, extSpreadBps: 1, extTakerFeeBps: 4 })),
      };
    }
    throw new Error(`unexpected ${path}`);
  };

  // 1) overview & screen
  const ov = await call(fakeGet, 'var_screener', { view: 'overview' });
  assert.equal(ov.result?.isError, undefined, ov.result?.content[0]?.text);
  assert.ok(seenPaths.some(p => p.includes('/api/var-screener/screen?') && p.includes('limit=0')));
  const sc = await call(fakeGet, 'var_screener', { sort: 'paybackAsc', category: 'crypto', stability: 'high', maxPaybackDays: 3, limit: 10 });
  assert.equal(sc.result?.isError, undefined, sc.result?.content[0]?.text);
  assert.ok(seenPaths.some(p => p.includes('sort=paybackAsc') && p.includes('stability=high') && p.includes('maxPaybackDays=3')));

  // 2) detail：返回单标全量（含三档 quotes、全外所、4 种口径回本与稳定度）
  const dt = await call(fakeGet, 'var_screener', { view: 'detail', symbol: 'btc' });
  assert.equal(dt.result?.isError, undefined, dt.result?.content[0]?.text);
  const dtObj = JSON.parse(dt.result!.content[0]!.text) as {
    found: boolean; item: { quotes: { size1k: { bid: string } } };
    venues: { venue: string; stability: { grade: string }; payback: { takerCurrent: { totalCostBps: number }; makerCurrent: { totalCostBps: number } } }[];
  };
  assert.equal(dtObj.found, true);
  assert.equal(dtObj.item.quotes.size1k.bid, '89991');
  assert.equal(dtObj.venues.length, 2);
  assert.equal(dtObj.venues[0]!.venue, 'binance');
  assert.equal(dtObj.venues[0]!.stability.grade, 'high');
  assert.equal(dtObj.venues[0]!.payback.takerCurrent.totalCostBps, 11);
  assert.equal(dtObj.venues[0]!.payback.makerCurrent.totalCostBps, 2);

  // 3) funding_stats & history（自动等距降采样并保留首尾点）
  const fsRes = await call(fakeGet, 'var_screener', { view: 'funding_stats', window: '24h', symbol: 'BTC', grade: 'high', limit: 20 });
  assert.equal(fsRes.result?.isError, undefined);
  const histRes = await call(fakeGet, 'var_screener', { view: 'history', symbol: 'BTC', venue: 'binance', hours: 72, points: 20 });
  assert.equal(histRes.result?.isError, undefined, histRes.result?.content[0]?.text);
  const histObj = JSON.parse(histRes.result!.content[0]!.text) as { pointsTotal: number; pointsReturned: number; downsampled: boolean; points: { at: number }[] };
  assert.equal(histObj.pointsTotal, 200);
  assert.equal(histObj.pointsReturned, 20);
  assert.equal(histObj.downsampled, true);
  assert.equal(histObj.points[0]!.at, now - 200 * 900_000);
  assert.equal(histObj.points.at(-1)!.at, now - 900_000);

  // 4) 旧服（无 /screen）自动降级到 compact=1 + funding-stats 本地筛选
  legacyServer = true;
  const fb = await call(fakeGet, 'var_screener', { view: 'screen', sort: 'paybackAsc', limit: 5 });
  assert.equal(fb.result?.isError, undefined, fb.result?.content[0]?.text);
  const fbObj = JSON.parse(fb.result!.content[0]!.text) as { legacyFallback: boolean; rows: { symbol: string }[] };
  assert.equal(fbObj.legacyFallback, true);
  assert.equal(fbObj.rows[0]!.symbol, 'BTC');

  // 5) 参数校验与非 403/404 错误（401/429）不误走旧服降级
  const badHist = await call(fakeGet, 'var_screener', { view: 'history', symbol: 'BTC' });
  assert.equal(badHist.result?.isError, true);
  assert.match(badHist.result!.content[0]!.text, /需要 venue/);
  for (const status of [401, 429] as const) {
    let fallbackCalled = false;
    const errGet: Get = async path => {
      if (path.startsWith('/api/var-screener/screen')) throw new PlatformError(`平台拒绝：${status}`, status, status === 429 ? 5 : null);
      fallbackCalled = true;
      return baseView;
    };
    const errAns = await call(errGet, 'var_screener', { view: 'screen' });
    assert.equal(errAns.result?.isError, true);
    assert.equal(fallbackCalled, false, `${status} 不应误走旧服降级`);
  }
});

test('MCP：perpetual_monitor、扩展后的既有工具按真实后端契约校验、裁剪并守卫范围', async () => {
  const seen: string[] = [];
  const pad = 'p'.repeat(1_500);
  const fakeGet: Get = async path => {
    seen.push(path);
    if (path === '/api/monitor/perpetual/paper') return { positions: [{ id: 1, samples: [1, 2, 3] }] };
    if (path === '/api/monitor/perpetual/chain-arb-background') {
      return {
        results: {
          gate: {
            rows: Array.from({ length: 30 }, (_, i) => ({ i, pad })),
            history: Array.from({ length: 40 }, (_, i) => ({ i, pad })),
          },
          okx: {
            rows: Array.from({ length: 30 }, (_, i) => ({ i, pad })),
            history: Array.from({ length: 40 }, (_, i) => ({ i, pad })),
          },
        },
      };
    }
    if (path.startsWith('/api/monitor/oil/candles')) return { data: Array.from({ length: 200 }, (_, i) => ({ time: i, brent: 70, wti: 67 })) };
    if (path.startsWith('/api/monitor/hynix/candles')) return { rows: Array.from({ length: 150 }, (_, i) => ({ time: i, adr: 50 })) };
    if (path === '/api/varlighter/state') {
      return {
        rows: [
          { key: 'var:AAPL|rh:AAPL', enabled: true, arb: false, position: null },
          { key: 'xyz:SKHX|entropy:SKHX', enabled: false, arb: true, position: null },
          { key: 'lighter:BTC|entropy:BTC', enabled: false, arb: false, position: { side: 'a_rich' } },
          { key: 'var:IDLE|rh:IDLE', enabled: false, arb: false, position: null },
        ],
      };
    }
    if (path.startsWith('/api/options/market')) {
      return { expiries: ['1798156800000'], rows: Array.from({ length: 90 }, (_, i) => ({ strike: 1000 + i, pad })) };
    }
    if (path.startsWith('/api/options/iv')) {
      return { selectedCurrency: 'BTC', window: '90d', detail: { dvol: 52, candidates: Array.from({ length: 80 }, (_, i) => ({ instrumentName: `BTC-25DEC26-${80000 + i * 500}-C`, pad })) } };
    }
    if (path === '/api/fundingbook/state') {
      return {
        running: true,
        rounds: Array.from({ length: 10 }, (_, i) => ({ id: i + 1 })),
        legs: Array.from({ length: 90 }, (_, i) => ({ base: `C${i}`, pad })),
      };
    }
    return { ok: true, path };
  };
  // public 令牌不能调用 perpetual_monitor 的 diagnostics (system) 或 alerts (portfolio)
  const deniedDiag = await call(fakeGet, 'perpetual_monitor', { view: 'diagnostics' }, async () => ['public']);
  assert.equal(deniedDiag.result?.isError, true);
  assert.match(deniedDiag.result!.content[0]!.text, /没有 system 范围/);
  const deniedAlerts = await call(fakeGet, 'perpetual_monitor', { view: 'alerts' }, async () => ['public']);
  assert.equal(deniedAlerts.result?.isError, true);
  assert.match(deniedAlerts.result!.content[0]!.text, /没有 portfolio 范围/);
  // public 令牌可调用 module_state(options, view=iv)，但不能调用 options 的 portfolio 视图；仅 portfolio 令牌调用 view=iv 被拒
  const okPublicIv = await call(fakeGet, 'module_state', { module: 'options', view: 'iv', currency: 'ETH', ivWindow: '30d' }, async () => ['public']);
  assert.equal(okPublicIv.result?.isError, undefined);
  const deniedPublicOpt = await call(fakeGet, 'module_state', { module: 'options', view: 'state' }, async () => ['public']);
  assert.equal(deniedPublicOpt.result?.isError, true);
  assert.match(deniedPublicOpt.result!.content[0]!.text, /没有 portfolio 范围/);
  const deniedPortfolioIv = await call(fakeGet, 'module_state', { module: 'options', view: 'iv' }, async () => ['portfolio']);
  assert.equal(deniedPortfolioIv.result?.isError, true);
  assert.match(deniedPortfolioIv.result!.content[0]!.text, /没有 public 范围/);

  // 契约校验：options(market) expiry 须为 13 位毫秒时间戳（拒绝日期字符串防静默回退）；已移除视图与未开放模块应被拒绝
  assert.match((await call(fakeGet, 'module_state', { module: 'options', view: 'market', expiry: '2026-12-25' })).result!.content[0]!.text, /13 位毫秒时间戳/);
  for (const [name, args] of [
    ['module_state', { module: 'daily_report' }],
    ['perpetual_monitor', { view: 'opportunities' }],
    ['perpetual_monitor', { view: 'crossex_settings' }],
  ] as const) {
    const rejected = await call(fakeGet, name, args, async () => ['public', 'system', 'portfolio']);
    assert.equal(rejected.result?.isError, true, `${name}(${JSON.stringify(args)}) 应被拒绝`);
  }

  // 全范围调用新视图
  for (const [name, args] of [
    ['perpetual_monitor', { view: 'summary' }],
    ['perpetual_monitor', { view: 'funding_ranking', limit: 10 }],
    ['perpetual_monitor', { view: 'quote', base: 'btc' }],
    ['perpetual_monitor', { view: 'diagnostics' }],
    ['perpetual_monitor', { view: 'alerts' }],
    ['perpetual_monitor', { view: 'paper' }],
    ['perpetual_monitor', { view: 'chain_arb', limit: 30 }],
    ['platform_status', { view: 'shell' }],
    ['platform_status', { view: 'feishu_alerts' }],
    ['platform_status', { view: 'job', jobId: '00000000-0000-4000-8000-000000000001' }],
    ['platform_status', { compact: true }],
    ['oil_hynix', { view: 'market' }],
    ['market_quotes', { view: 'funding' }],
    ['market_quotes', { view: 'candles', market: 'oil', days: 3, points: 30 }],
    ['market_quotes', { view: 'candles', market: 'hynix', days: 3, points: 25 }],
    ['module_state', { module: 'options', view: 'rfq' }],
    ['module_state', { module: 'options', view: 'market', expiry: '1798156800000' }],
    ['module_state', { module: 'options', view: 'iv', currency: 'BTC', ivWindow: '90d' }],
    ['module_state', { module: 'native_spread', view: 'state' }],
    ['module_state', { module: 'native_spread', view: 'symbols' }],
    ['module_state', { module: 'fundingbook', view: 'state' }],
    ['module_state', { module: 'fundingbook', view: 'round', roundId: 7 }],
    ['module_state', { module: 'mev', view: 'state' }],
    ['varlighter', { view: 'state', activeOnly: true }],
  ] as const) {
    const ans = await call(fakeGet, name, args, async () => ['public', 'system', 'portfolio']);
    assert.equal(ans.result?.isError, undefined, `${name}(${JSON.stringify(args)})：${ans.result?.content[0]?.text}`);
  }
  assert.ok(seen.includes('/api/options/market?expiry=1798156800000'));
  assert.ok(seen.includes('/api/options/iv?currency=BTC&window=90d'));
  assert.ok(seen.includes('/api/monitor/perpetual/quote?base=BTC'));
  assert.ok(seen.includes('/api/state?jobs=0'));
  assert.ok(seen.includes('/api/fundingbook/round?id=7'));
  assert.ok(seen.includes('/api/mev/state'));

  // 真实字段验证：varlighter state activeOnly 过滤 rows、options market 裁剪 rows、fundingbook 裁剪 legs、candles 同时支持 data 与 rows、chain_arb 裁 rows+history 并守 90 KiB 预算
  const vlState = JSON.parse((await call(fakeGet, 'varlighter', { view: 'state', activeOnly: true })).result!.content[0]!.text) as { rowsTotal: number; rowsOmitted: number; rows: { key: string }[] };
  assert.equal(vlState.rowsTotal, 4);
  assert.equal(vlState.rowsOmitted, 1);
  assert.deepEqual(vlState.rows.map(r => r.key), ['var:AAPL|rh:AAPL', 'xyz:SKHX|entropy:SKHX', 'lighter:BTC|entropy:BTC']);

  const optMarketText = (await call(fakeGet, 'module_state', { module: 'options', view: 'market', expiry: '1798156800000' })).result!.content[0]!.text;
  assert.ok(Buffer.byteLength(optMarketText) <= 92 * 1024);
  const optMarket = JSON.parse(optMarketText) as { rowsShown: number; rowsTrimmedForSize: number; rows: unknown[] };
  assert.equal(optMarket.rowsTrimmedForSize, 90);
  assert.equal(optMarket.rows.length, optMarket.rowsShown);

  const fbText = (await call(fakeGet, 'module_state', { module: 'fundingbook', view: 'state' })).result!.content[0]!.text;
  assert.ok(Buffer.byteLength(fbText) <= 92 * 1024);
  const fb = JSON.parse(fbText) as { rounds: unknown[]; legsShown: number; legsTrimmedForSize: number; legs: unknown[] };
  assert.equal(fb.rounds.length, 10, 'legs 超预算裁剪时必须完整保留 rounds 摘要供 roundId 钻取');
  assert.equal(fb.legsTrimmedForSize, 90);
  assert.equal(fb.legs.length, fb.legsShown);

  // platform_status(view='all') 连旧版服务端（/api/shell 与 /api/feishu-alerts 返回 403 read_only）优雅降级
  const legacyAllGet: Get = async path => {
    if (path === '/api/shell' || path === '/api/feishu-alerts') throw new PlatformError(`平台拒绝 ${path}：403`, 403, null, 'read_only');
    return { ok: path };
  };
  const legacyAll = await call(legacyAllGet, 'platform_status', { view: 'all', compact: false });
  assert.equal(legacyAll.result?.isError, undefined, legacyAll.result?.content[0]?.text);
  const legacyAllBody = JSON.parse(legacyAll.result!.content[0]!.text) as { shell: { unavailable: string }; status: { ok: string }; state: { ok: string }; feishuAlerts: { unavailable: string } };
  assert.match(legacyAllBody.shell.unavailable, /403/);
  assert.match(legacyAllBody.feishuAlerts.unavailable, /403/);
  assert.equal(legacyAllBody.status.ok, '/api/status');
  assert.equal(legacyAllBody.state.ok, '/api/state');

  // funding_ranking 非法 limit 在发 HTTP 前即拦截
  let rankingFetched = false;
  const badRank = await call(async () => { rankingFetched = true; return {}; }, 'perpetual_monitor', { view: 'funding_ranking', limit: 31 });
  assert.equal(badRank.result?.isError, true);
  assert.equal(rankingFetched, false);

  const paper = JSON.parse((await call(fakeGet, 'perpetual_monitor', { view: 'paper' })).result!.content[0]!.text) as { positions: { samplesCount: number; samples?: unknown }[] };
  assert.equal(paper.positions[0]!.samplesCount, 3);
  assert.equal(paper.positions[0]!.samples, undefined);

  const chainArbText = (await call(fakeGet, 'perpetual_monitor', { view: 'chain_arb', limit: 30 })).result!.content[0]!.text;
  assert.ok(Buffer.byteLength(chainArbText) <= 92 * 1024, 'chain_arb 裁剪后严格受 90 KiB 预算约束');
  const chainArb = JSON.parse(chainArbText) as { trimmedForSize: boolean; results: { gate: { rowsTotal: number; historyTotal: number; history: unknown[] } } };
  assert.equal(chainArb.trimmedForSize, true);
  assert.equal(chainArb.results.gate.rowsTotal, 30);
  assert.equal(chainArb.results.gate.historyTotal, 40);
  assert.ok(chainArb.results.gate.history.length < 40);

  const oilCandles = JSON.parse((await call(fakeGet, 'market_quotes', { view: 'candles', market: 'oil', days: 3, points: 30 })).result!.content[0]!.text) as { dataTotal: number; dataReturned: number; downsampled: boolean; data: unknown[] };
  assert.equal(oilCandles.dataTotal, 200);
  assert.equal(oilCandles.dataReturned, 30);
  assert.equal(oilCandles.data.length, 30);
  assert.equal(oilCandles.downsampled, true);

  const hynixCandles = JSON.parse((await call(fakeGet, 'market_quotes', { view: 'candles', market: 'hynix', days: 3, points: 25 })).result!.content[0]!.text) as { rowsTotal: number; rowsReturned: number; downsampled: boolean; rows: unknown[] };
  assert.equal(hynixCandles.rowsTotal, 150);
  assert.equal(hynixCandles.rowsReturned, 25);
  assert.equal(hynixCandles.rows.length, 25);
  assert.equal(hynixCandles.downsampled, true);
});

test('MCP 传输加速：platformGet 支持在途去重、有界并发信号量（读 /self 自动扩容至 4）与 ETag 304 复用（401 清空）', async () => {
  let inflight = 0, peak = 0, totalFetches = 0, statusSeq = 1, expired = false;
  let lastInm: string | null = null;
  const fetchMock: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    totalFetches += 1;
    inflight += 1;
    if (inflight > peak) peak = inflight;
    try {
      await new Promise(resolve => setTimeout(resolve, 15));
      lastInm = new Headers(init?.headers).get('if-none-match');
      if (expired) return new Response(JSON.stringify({ code: 'token', message: '令牌失效' }), { status: 401 });
      if (url.pathname === '/api/read-token/self') {
        return new Response(JSON.stringify({ id: 'a1b2c3d4', name: 't', scopes: ['system', 'public'], expiresAt: 0, limits: { perMinute: 120, bulkPerMinute: 120, concurrent: 4 } }), { status: 200 });
      }
      const etag = `W/"tp-v${statusSeq}"`;
      if (lastInm === etag) return new Response(null, { status: 304, headers: { etag } });
      return new Response(JSON.stringify({ path: url.pathname, seq: statusSeq }), { status: 200, headers: { etag } });
    } finally {
      inflight -= 1;
    }
  };
  const get = platformGet({ base: new URL('http://127.0.0.1:9999'), token: `tpr_${'A'.repeat(43)}` }, fetchMock);

  // 1) 同路径在途去重：并发 3 次同路径只发 1 次 HTTP
  const [d1, d2, d3] = await Promise.all([get('/api/status'), get('/api/status'), get('/api/status')]);
  assert.deepEqual(d1, d2);
  assert.deepEqual(d2, d3);
  assert.equal(totalFetches, 1, '相同路径并发去重');

  // 2) ETag 304 命中：复用缓存对象，内容变更后自动更新
  const cached = await get('/api/status') as { seq: number };
  assert.equal(cached.seq, 1);
  assert.equal(totalFetches, 2);
  statusSeq = 2;
  const refreshed = await get('/api/status') as { seq: number };
  assert.equal(refreshed.seq, 2);

  // 3) 默认并发上限为 2；读取 /api/read-token/self 后自适应扩容至 4
  peak = 0;
  await Promise.all(['/p1', '/p2', '/p3', '/p4', '/p5'].map(p => get(p)));
  assert.equal(peak, 2, '未知平台默认限制在 2 并发以兼容旧版');
  const scopes = tokenScopes(get);
  assert.deepEqual(await scopes(), ['public', 'system']);
  peak = 0;
  await Promise.all(['/q1', '/q2', '/q3', '/q4', '/q5', '/q6'].map(p => get(p)));
  assert.equal(peak, 4, '读到 /self.limits.concurrent=4 后并发提升至 4');

  // 4) 遇 401 自动清空 ETag 缓存，之后同一连接再次请求不携带旧 If-None-Match
  expired = true;
  await assert.rejects(() => get('/api/status'), /401/);
  expired = false;
  lastInm = 'sentinel';
  await get('/api/status');
  assert.equal(lastInm, null, '401 清空缓存后再次请求不应携带旧 If-None-Match');

  // 5) ETag LRU 上限淘汰（64 条）：第 1 条在超过 64 条新路径后被淘汰，再次读取不带 If-None-Match
  let lruLastInm: string | null = null;
  const lruGet = platformGet({ base: new URL('http://127.0.0.1:9999'), token: `tpr_${'C'.repeat(43)}` }, async (input, init) => {
    const url = new URL(String(input));
    lruLastInm = new Headers(init?.headers).get('if-none-match');
    return new Response(JSON.stringify({ p: url.pathname }), { status: 200, headers: { etag: `W/"tp-${url.pathname}"` } });
  });
  for (let i = 0; i <= 65; i += 1) await lruGet(`/item/${i}`);
  lruLastInm = 'sentinel';
  await lruGet('/item/0');
  assert.equal(lruLastInm, null, '超过 64 条上限后最旧的 ETag 已淘汰');
});

test('MCP module_state 全模块补齐：CrossEx/ExDiv/CapYT/FundingArb/TokenRegime/CrowdSec/Apyx(exec/flash_loop) 范围校验与 90 KiB 裁剪', async () => {
  const seen: string[] = [];
  const pad = 'P'.repeat(2500);
  const fakeGet: Get = async path => {
    seen.push(path);
    if (path === '/api/crossex/state') return { localOnly: true, configured: true, owned: { GATE: '0', BINANCE: '0', OKX: '0' } };
    if (path === '/api/exdiv-arb/state') {
      return {
        now: 1, attentionCount: 0,
        events: Array.from({ length: 60 }, (_, i) => ({ event: { id: `ev-${i}`, name: `E${i}`, pad } })),
        positions: Array.from({ length: 20 }, (_, i) => ({ id: `pos-${i}`, status: 'open' })),
        recentJobs: Array.from({ length: 40 }, (_, i) => ({ id: `job-${i}`, pad })),
      };
    }
    if (path === '/api/cap-yt') return { stale: false, wallets: [], position: { totalEffectiveYt: 100 } };
    if (path.startsWith('/api/cap-yt/history')) {
      return {
        range: '30d',
        campaignPoints: Array.from({ length: 60 }, (_, i) => ({ at: i, pad })),
        localSamples: Array.from({ length: 60 }, (_, i) => ({ at: i, pad })),
      };
    }
    if (path.startsWith('/api/funding-arb/state')) {
      return {
        capturedAt: 1, kpi: { strongGapPairs: 5 },
        rows: Array.from({ length: 80 }, (_, i) => ({ symbol: `SYM${i}`, pad })),
      };
    }
    if (path.startsWith('/api/funding-arb/detail')) {
      return {
        assetKey: 'crypto:BTC',
        history: { points: Array.from({ length: 80 }, (_, i) => ({ at: i, pad })) },
      };
    }
    if (path.startsWith('/api/funding-arb/backfill')) return { summary: { running: false }, items: [{ key: 'k1' }] };
    if (path === '/api/token-regime/state') {
      return {
        generatedAt: 1, samplingEnabled: true,
        radar: Array.from({ length: 80 }, (_, i) => ({ symbol: `R${i}`, pad })),
        watchlist: Array.from({ length: 40 }, (_, i) => ({ symbol: `W${i}`, pad })),
      };
    }
    if (path.startsWith('/api/token-regime/detail')) {
      return {
        generatedAt: 1,
        series: Array.from({ length: 80 }, (_, i) => ({ time: i, pad })),
        onchain: { transfers: Array.from({ length: 40 }, (_, i) => ({ txHash: `tx-${i}`, pad })) },
      };
    }
    if (path === '/api/crowdsec') return { now: 1, state: 'ok', snapshot: { version: 1, sampledAt: 1, sshAlerts: 0, lastAlert: null, firewalls: [] } };
    if (path === '/api/apyx') return { stale: false, protocol: { cappedCr: 1 } };
    if (path.startsWith('/api/apyx/history')) {
      return {
        range: '7d',
        samples: Array.from({ length: 60 }, (_, i) => ({ at: i, pad })),
        oracleRounds: Array.from({ length: 60 }, (_, i) => ({ at: i, pad })),
      };
    }
    if (path === '/api/apyx/exec/state') return { available: true, status: 'running', activeOrders: [], activePositions: [] };
    if (path === '/api/apyx/flash-loop/state') return { status: 'running', activePositions: [] };
    throw new Error(`unexpected path: ${path}`);
  };

  // Scope checks: public-only denied on crowdsec (system) & crossex/apyx exec (portfolio)
  assert.match((await call(fakeGet, 'module_state', { module: 'crowdsec' }, async () => ['public'])).result!.content[0]!.text, /没有 system 范围/);
  assert.match((await call(fakeGet, 'module_state', { module: 'crossex' }, async () => ['public'])).result!.content[0]!.text, /没有 portfolio 范围/);
  assert.match((await call(fakeGet, 'module_state', { module: 'exdiv_arb' }, async () => ['public'])).result!.content[0]!.text, /没有 portfolio 范围/);
  assert.match((await call(fakeGet, 'module_state', { module: 'cap_yt' }, async () => ['public'])).result!.content[0]!.text, /没有 portfolio 范围/);
  assert.match((await call(fakeGet, 'module_state', { module: 'apyx', view: 'exec' }, async () => ['public'])).result!.content[0]!.text, /没有 portfolio 范围/);
  assert.match((await call(fakeGet, 'module_state', { module: 'apyx', view: 'flash_loop' }, async () => ['public'])).result!.content[0]!.text, /没有 portfolio 范围/);
  // Retired cex_wick module is rejected as invalid input.
  assert.equal((await call(fakeGet, 'module_state', { module: 'cex_wick', view: 'state' }, async () => ['public', 'system', 'portfolio'])).result?.isError, true);
  // System-only allowed on crowdsec, denied on public funding_arb / token_regime
  assert.equal((await call(fakeGet, 'module_state', { module: 'crowdsec' }, async () => ['system'])).result?.isError, undefined);
  assert.match((await call(fakeGet, 'module_state', { module: 'funding_arb' }, async () => ['system'])).result!.content[0]!.text, /没有 public 范围/);
  assert.match((await call(fakeGet, 'module_state', { module: 'token_regime' }, async () => ['system'])).result!.content[0]!.text, /没有 public 范围/);

  // All new modules/views succeed under full scope and stay strictly within 90 KiB budget
  const calls: readonly [Record<string, unknown>, string][] = [
    [{ module: 'crossex' }, '/api/crossex/state'],
    [{ module: 'exdiv_arb' }, '/api/exdiv-arb/state'],
    [{ module: 'cap_yt', view: 'state' }, '/api/cap-yt'],
    [{ module: 'cap_yt', view: 'history', range: '30d' }, '/api/cap-yt/history?range=30d'],
    [{ module: 'funding_arb', view: 'state', limit: 30, sort: 'netDesc' }, '/api/funding-arb/state?sort=netDesc&pageSize=30'],
    [{ module: 'funding_arb', view: 'state', limit: 25, sort: 'openSpreadDesc' }, '/api/funding-arb/state?sort=openSpreadDesc&pageSize=25'],
    [{ module: 'funding_arb', view: 'detail', id: 'crypto:BTC', longVenue: 'binance', shortVenue: 'bybit' }, '/api/funding-arb/detail?assetKey=crypto%3ABTC&longVenue=binance&shortVenue=bybit'],
    [{ module: 'funding_arb', view: 'backfill' }, '/api/funding-arb/backfill?filter=failed'],
    [{ module: 'funding_arb', view: 'backfill', filter: 'gaps', venue: 'binance', symbol: 'CAPUSDT', gapPage: 2 }, '/api/funding-arb/backfill?filter=gaps&venue=binance&symbol=CAPUSDT&gapPage=2&page=1'],
    [{ module: 'token_regime', view: 'state' }, '/api/token-regime/state'],
    [{ module: 'token_regime', view: 'detail', id: 'tok_btc', range: '7d', interval: '1h' }, '/api/token-regime/detail?id=tok_btc&range=7d&interval=1h'],
    [{ module: 'crowdsec' }, '/api/crowdsec'],
    [{ module: 'apyx', view: 'state' }, '/api/apyx'],
    [{ module: 'apyx', view: 'history', range: '7d' }, '/api/apyx/history?range=7d'],
    [{ module: 'apyx', view: 'exec' }, '/api/apyx/exec/state'],
    [{ module: 'apyx', view: 'flash_loop' }, '/api/apyx/flash-loop/state'],
  ];
  for (const [args, expectedPath] of calls) {
    const ans = await call(fakeGet, 'module_state', args, async () => ['public', 'system', 'portfolio']);
    assert.equal(ans.result?.isError, undefined, `${JSON.stringify(args)}: ${ans.result?.content[0]?.text}`);
    const text = ans.result!.content[0]!.text;
    assert.ok(Buffer.byteLength(text, 'utf8') <= 92 * 1024, `${JSON.stringify(args)} 超过 92 KiB：${Buffer.byteLength(text, 'utf8')}`);
    assert.equal(text.includes('…[已截断'), false, `${JSON.stringify(args)} 应由结构裁剪控制体积，不触发硬截断`);
    assert.ok(seen.includes(expectedPath), `期望请求 ${expectedPath}，实际：${seen.join(', ')}`);
  }

  // funding_arb sort 全 6 个驼峰枚举放行、非法值拒绝；backfill 单合约缺口组合参数对齐后端 parseBackfillQuery 契约
  for (const sort of ['netDesc', 'gapDesc', 'histGapDesc', 'paybackAsc', 'stabilityDesc', 'openSpreadDesc'] as const) {
    const okSort = await call(fakeGet, 'module_state', { module: 'funding_arb', view: 'state', sort }, async () => ['public']);
    assert.equal(okSort.result?.isError, undefined, `合法 sort=${sort} 应放行`);
  }
  assert.equal((await call(fakeGet, 'module_state', { module: 'funding_arb', view: 'state', sort: 'badSort' }, async () => ['public'])).result?.isError, true);
  for (const badBackfill of [
    { module: 'funding_arb', view: 'backfill', symbol: 'CAPUSDT' },
    { module: 'funding_arb', view: 'backfill', filter: 'failed', venue: 'binance', symbol: 'CAPUSDT' },
    { module: 'funding_arb', view: 'backfill', filter: 'gaps', venue: 'all', symbol: 'CAPUSDT', gapPage: 1 },
    { module: 'funding_arb', view: 'backfill', filter: 'gaps', venue: 'binance', symbol: 'CAPUSDT', gapPage: 1, page: 2 },
    { module: 'funding_arb', view: 'backfill', filter: 'gaps', venue: 'binance', gapPage: 2 },
  ]) {
    const rej = await call(fakeGet, 'module_state', badBackfill, async () => ['public']);
    assert.equal(rej.result?.isError, true, `非法 backfill 组合应拒绝：${JSON.stringify(badBackfill)}`);
  }
});

test('MCP snapshot 与 readonly：P1-3 极端负费率 topAbsApr、P1-4 token_regime 上游陈旧识别、P2-1 自定义股本与海力士计价单位、P2-4 应答体积上限 413', async t => {
  const nowMs = Date.UTC(2026, 11, 18, 12, 0, 0);

  const buildSnap = (routes: Record<string, unknown>) => snapshotFor(async path => {
    if (path in routes) return routes[path];
    throw new PlatformError(`missing ${path}`, 404);
  }, () => nowMs);
  const allRows = (snap: Snapshot) => snap.groups.flatMap(g => g.rows);

  // 1) P1-3 + P1-4 + P2-1(Hynix USDT vs legacy Hyperliquid USD)
  const snap1 = await buildSnap({
    '/api/monitor/perpetual/summary': {
      status: 'live',
      quoteUpdatedAt: nowMs - 2_000,
      liveExchangeCount: 5,
      onlineExchangeCount: 5,
      exchangeCount: 5,
      baseCount: 100,
      quoteCount: 500,
    },
    '/api/monitor/perpetual/funding-ranking': {
      status: 'live',
      generatedAt: nowMs - 5_000,
      coverage: { onlineVenues: 5, eligible: 60 },
      topAbsApr: 1.85,
      rows: [{ symbol: 'BTCUSDT', annualizedRate: 0.25 }, { symbol: 'ETHUSDT', annualizedRate: 0.12 }],
    },
    '/api/token-regime/state': {
      generatedAt: nowMs,
      samplingEnabled: true,
      lastPollAt: null,
      sources: [
        { key: 'sqlite', ok: true, at: nowMs, detail: 'local' },
        { key: 'monitor_perpetual', ok: false, at: null, detail: 'err' },
        { key: 'bulk_perp', ok: false, at: null, detail: 'err' },
      ],
      kpis: { radarCandidateCount: 0, watchedCount: 0, highRiskOrSqueezeCount: 0, alerts24hCount: 0 },
      radar: [],
      watchlist: [],
    },
    '/api/monitor/hynix/quote': {
      fetchedAt: new Date(nowMs - 2_000).toISOString(),
      status: 'live',
      source: 'Binance',
      adr: 210,
      ordinary: 205,
      equivalent: 208,
      spread: 2,
      premium: 0.96,
    },
  })(['market.perpetual', 'market.token_regime', 'market.monitor']);

  const rankRow = allRows(snap1).find(r => r.entity === 'monitor:perpetual' && r.metric === 'funding_ranking.top_abs_apr');
  assert.ok(rankRow);
  assert.equal(rankRow.value, 1.85, 'P1-3：优先使用服务端全量 topAbsApr 而非截断后 50 行最大值');

  // P1-3 兼容旧服务端（未返回 topAbsApr）
  const snapLegacyRank = await buildSnap({
    '/api/monitor/perpetual/funding-ranking': {
      status: 'live',
      generatedAt: nowMs - 5_000,
      coverage: { onlineVenues: 5, eligible: 2 },
      rows: [{ symbol: 'BTCUSDT', annualizedRate: 0.25 }, { symbol: 'ETHUSDT', annualizedRate: -0.75 }],
    },
  })(['market.perpetual']);
  assert.equal(allRows(snapLegacyRank).find(r => r.metric === 'funding_ranking.top_abs_apr')?.value, 0.75, 'P1-3：旧服务端缺少 topAbsApr 时回退扫描 rows');

  const regimeUnpolled = allRows(snap1).find(r => r.entity === 'token_regime' && r.metric === 'sampling.enabled');
  assert.ok(regimeUnpolled);
  assert.equal(regimeUnpolled.stale, true, 'P1-4：上游未轮询或全失败时即使 generatedAt/sqlite 新鲜也必须判为 stale');
  assert.equal(regimeUnpolled.asOf, null);

  const hynixBn = allRows(snap1).find(r => r.entity === 'monitor:hynix' && r.metric === 'adr.price');
  assert.equal(hynixBn?.unit, 'USDT', 'P2-1：Binance 海力士合约计价单位应为 USDT');

  const snapHynixHl = await buildSnap({
    '/api/monitor/hynix/quote': {
      fetchedAt: new Date(nowMs - 2_000).toISOString(),
      status: 'live',
      source: 'Hyperliquid',
      adr: 210,
      ordinary: 205,
      equivalent: 208,
      spread: 2,
      premium: 0.96,
    },
  })(['market.monitor']);
  assert.equal(allRows(snapHynixHl).find(r => r.entity === 'monitor:hynix' && r.metric === 'adr.price')?.unit, 'USD', 'P2-1：Hyperliquid 海力士计价单位应为 USD');

  // P1-4 补测：上游源超过 5 分钟陈旧 -> stale:true；上游源新鲜 -> stale:false 且 asOf 取上游最新时间
  const snapStaleRegime = await buildSnap({
    '/api/token-regime/state': {
      generatedAt: nowMs,
      samplingEnabled: true,
      sources: [
        { key: 'sqlite', ok: true, at: nowMs, detail: 'local' },
        { key: 'monitor_perpetual', ok: true, at: nowMs - 6 * 60_000, detail: 'old' },
      ],
      kpis: { radarCandidateCount: 1, watchedCount: 0, highRiskOrSqueezeCount: 0, alerts24hCount: 0 },
      radar: [],
      watchlist: [],
    },
  })(['market.token_regime']);
  const staleRegimeRow = allRows(snapStaleRegime).find(r => r.entity === 'token_regime' && r.metric === 'radar.candidates');
  assert.equal(staleRegimeRow?.stale, true);
  assert.equal(staleRegimeRow?.asOf, new Date(nowMs - 6 * 60_000).toISOString());

  const snapFreshRegime = await buildSnap({
    '/api/token-regime/state': {
      generatedAt: nowMs,
      samplingEnabled: true,
      sources: [
        { key: 'sqlite', ok: true, at: nowMs, detail: 'local' },
        { key: 'bulk_perp', ok: true, at: nowMs - 20_000, detail: 'ok' },
      ],
      kpis: { radarCandidateCount: 1, watchedCount: 0, highRiskOrSqueezeCount: 0, alerts24hCount: 0 },
      radar: [],
      watchlist: [],
    },
  })(['market.token_regime']);
  const freshRegimeRow = allRows(snapFreshRegime).find(r => r.entity === 'token_regime' && r.metric === 'radar.candidates');
  assert.equal(freshRegimeRow?.stale, false);
  assert.equal(freshRegimeRow?.asOf, new Date(nowMs - 20_000).toISOString());

  // 2) P2-1 端到端：真实 monitorHttp 将自定义 shares.diluted 注入 /api/monitor/anthropic/quote，MCP snapshot 据此算出折合每股价格
  const dir = mkdtempSync(join(tmpdir(), 'tp-mcp-p21-'));
  const h = createHarness();
  bindAccounts(h.ex);
  const customDiluted = 20;
  const monServer = createExecutorServer({
    executor: h.ex,
    accessToken: 'p21-access',
    session: 'p21-session',
    readTokens: createReadTokens({ dir, log: () => {} }),
    log: () => {},
    moduleHttp: registerModuleHttp([monitorHttp({
      state: () => ({ markets: ['anthropic'], anthropic: { shares: { outstanding: 13.116, diluted: customDiluted } } }),
      quote: market => market === 'anthropic' ? {
        fetchedAt: new Date(nowMs - 1_000).toISOString(),
        status: 'live',
        binance: { markPx: 200, fundingRate: 0.0001 },
        xyz: { markPx: 202, fundingRate: 0.0001 },
        io: { markPx: 4_000, fundingRate: 0.0001 },
        rh: { markPx: 4_000, fundingRate: 0.0001 },
      } : null,
      candles: () => null,
    })]),
  });
  await new Promise<void>(resolve => monServer.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await new Promise(resolve => monServer.close(resolve)); h.dispose(); rmSync(dir, { recursive: true, force: true }); });
  const monBase = `http://127.0.0.1:${(monServer.address() as AddressInfo).port}`;
  const monCookie = ((await fetch(`${monBase}/login?token=p21-access`, { redirect: 'manual' })).headers.get('set-cookie') ?? '').split(';')[0]!;
  const { token: pubToken } = await (await fetch(`${monBase}/api/read-token/generate`, {
    method: 'POST',
    headers: { cookie: monCookie, 'content-type': 'application/json', 'x-pa-executor': '1' },
    body: JSON.stringify({ name: 'pub', scopes: ['public'] }),
  })).json() as { token: string };
  const pubGet = platformGet({ base: new URL(monBase), token: pubToken });
  const anthSnap = await snapshotFor(pubGet, () => nowMs)(['market.monitor']);
  const ioPerShare = allRows(anthSnap).find(r => r.entity === 'monitor:anthropic' && r.metric === 'io.per_share');
  const rhPerShare = allRows(anthSnap).find(r => r.entity === 'monitor:anthropic' && r.metric === 'rh.per_share');
  const bnPerShare = allRows(anthSnap).find(r => r.entity === 'monitor:anthropic' && r.metric === 'binance.per_share');
  assert.equal(ioPerShare?.value, 200, 'P2-1：io:ANTH 须按自定义 shares.diluted=20 折算每股价（4000 / 20 = 200）');
  assert.equal(rhPerShare?.value, 200, 'P2-1：Lighter RH 须按自定义 shares.diluted=20 折算每股价（4000 / 20 = 200）');
  assert.equal(bnPerShare?.value, 200, 'P2-1：Binance ANTUSDT 保持 1 股/单位（200 / 1 = 200）');

  // 3) P2-4：platformGet 对 >8 MiB 平台响应返回 413 PlatformError（含 content-length 与 chunked 流式拦截）
  const bigSrv = createServer((req, res) => {
    if (req.url === '/api/big-header') {
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(9 * 1024 * 1024) });
      res.end();
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    const chunk = 'a'.repeat(1024 * 1024);
    for (let i = 0; i < 9; i++) res.write(chunk);
    res.end();
  });
  await new Promise<void>(resolve => bigSrv.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await new Promise(resolve => bigSrv.close(resolve)); });
  const bigGet = platformGet({ base: new URL(`http://127.0.0.1:${(bigSrv.address() as AddressInfo).port}`), token: 'tok' });
  await assert.rejects(() => bigGet('/api/big-header'), err => err instanceof PlatformError && err.status === 413);
  await assert.rejects(() => bigGet('/api/big-stream'), err => err instanceof PlatformError && err.status === 413);
});

test('MCP module_state(crossex)：按组合查 state、local-history 参数校验与 90 KiB 预算裁剪', async () => {
  const seen: string[] = [];
  const fakeGet = (async (path: string) => {
    seen.push(path);
    if (path.startsWith('/api/crossex/local-history')) {
      return {
        source: 'local_ledger', complete: false, truncated: false, total: 200, page: 1, limit: 100,
        orders: Array.from({ length: 200 }, (_, i) => ({
          orderId: `acct-${String(i).padStart(8, '0')}`, venue: 'BINANCE', status: 'CANCELLED',
          rejectionReason: 'x'.repeat(600),
        })),
      };
    }
    return { selectedPairKey: 'BYBIT_FUTURE_MAGMA_USDT:LONG|BINANCE_FUTURE_MAGMA_USDT:SHORT|qty:1',
      job: { genericRepair: { stopReview: { lastFailure: { check: 'trade-page', rows: 100 } } },
        pushChecks: [{ at: 123, reason: '自动修复保护价内深度不足', count: 7, resultMessage: '继续自动复查' }] } };
  }) as Get;

  const pair = 'BYBIT_FUTURE_MAGMA_USDT:LONG|BINANCE_FUTURE_MAGMA_USDT:SHORT|qty:1';
  for (const scope of ['portfolio', 'public'] as const) {
    const list = await handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, fakeGet, async () => [scope]) as {
      result: { tools: { name: string; description: string }[] };
    };
    const description = list.result.tools.find(tool => tool.name === 'module_state')!.description;
    assert.equal(description.includes('job.genericRepair.stopReview'), scope === 'portfolio');
  }
  // public-only denied
  assert.match((await call(fakeGet, 'module_state', { module: 'crossex', view: 'history' }, async () => ['public'])).result!.content[0]!.text, /没有 portfolio 范围/);
  // valid state with pair
  const stRes = await call(fakeGet, 'module_state', { module: 'crossex', view: 'state', pair }, async () => ['portfolio']);
  assert.equal(stRes.result?.isError, undefined);
  assert.equal(JSON.parse(stRes.result!.content[0]!.text).job.pushChecks[0].count, 7);
  assert.deepEqual(JSON.parse(stRes.result!.content[0]!.text).job.genericRepair.stopReview.lastFailure, { check: 'trade-page', rows: 100 });
  assert.equal((await call(fakeGet, 'module_state', { module: 'crossex', view: 'state', pair }, async () => ['public'])).result?.isError, true);
  assert.equal(seen.length, 1);
  assert.match((await call(fakeGet, 'module_state', { module: 'crossex', view: 'state' }, async () => ['public'])).result!.content[0]!.text, /没有 portfolio 范围/);
  assert.ok(seen.some(p => p === `/api/crossex/state?pair=${encodeURIComponent(pair)}`));
  // invalid pair rejected
  assert.equal((await call(fakeGet, 'module_state', { module: 'crossex', view: 'state', pair: 'bad pair;drop' }, async () => ['portfolio'])).result?.isError, true);
  // valid history + 90 KiB trim
  const histRes = await call(fakeGet, 'module_state', {
    module: 'crossex', view: 'history', pair, historyView: 'failures', status: 'CANCELLED', limit: 100, page: 2,
  }, async () => ['portfolio']);
  assert.equal(histRes.result?.isError, undefined);
  assert.ok(seen.some(p => p === `/api/crossex/local-history?pair=${encodeURIComponent(pair)}&view=failures&status=CANCELLED&limit=100&page=2`));
  const parsed = JSON.parse(histRes.result!.content[0]!.text) as { orders: unknown[]; ordersShown?: number; ordersTrimmedForSize?: number };
  assert.ok(parsed.orders.length < 200);
  assert.equal(parsed.ordersShown, parsed.orders.length);
  assert.equal(parsed.ordersTrimmedForSize, 200);
  assert.ok(Buffer.byteLength(histRes.result!.content[0]!.text, 'utf8') <= 90 * 1024);
  // invalid history params rejected
  assert.equal((await call(fakeGet, 'module_state', { module: 'crossex', view: 'history', limit: 150 }, async () => ['portfolio'])).result?.isError, true);
  assert.equal((await call(fakeGet, 'module_state', { module: 'crossex', view: 'history', historyView: 'bad' }, async () => ['portfolio'])).result?.isError, true);
  assert.equal((await call(fakeGet, 'module_state', { module: 'crossex', view: 'history', status: 'BAD' }, async () => ['portfolio'])).result?.isError, true);
});
