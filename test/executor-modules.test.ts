import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as pause } from 'node:timers/promises';
import test from 'node:test';
import { UNWIND_DB_FILE, commandDigest, openUnwindStore } from '../src/aster/unwind-store.ts';
import { createControl } from '../src/control/main.ts';
import { DATABASE_FILES } from '../src/data-dir.ts';
import { createVarLighterModule } from '../src/dex/modules.ts';
import { DEX_COMMAND_PATH } from '../src/dex/trade-commands.ts';
import { createDexServer } from '../src/dex/server.ts';
import { tokenDigest, type DexTokenPush } from '../src/dex/protocol.ts';
import type { DexPageRequest } from '../src/dex/ipc.ts';
import { declareExecutorModule } from '../src/executor-module.ts';
import { createExecutor } from '../src/executor.ts';
import { FUNDINGBOOK_FILE } from '../src/fundingbook/store.ts';
import { createExecutorServer } from '../src/http.ts';
import { createMarketClient } from '../src/market/ipc.ts';
import { createMarketServer } from '../src/market/server.ts';
import { readFundingRankingSnapshot } from '../src/market/funding-ranking-client.ts';
import { MEV_FILE, openMevStore } from '../src/mev/store.ts';
import { monitorHttp, type MonitorHttpViews } from '../src/monitor/http.ts';
import { createReadTokens } from '../src/read-token.ts';
import { runExecutor } from '../src/runtime.ts';
import { activeConfig, parseServiceConfig } from '../src/service/config.ts';
import { assembleExecutorModules } from '../src/service/executor-modules.ts';
import { prepareObserverModules } from '../src/service/observer-modules.ts';
import { fundingRankingHttp } from '../src/service/funding-ranking.ts';
import { crossexSwitchBlockers } from '../src/service/crossex.ts';
import { guardModuleSwitch } from '../src/service/module-guard.ts';
import { moduleStates } from '../src/service/module-switch.ts';
import { optionsSwitchBlockers } from '../src/service/options.ts';
import { varScreenerHttp } from '../src/service/var-screener.ts';
import { ContractError } from '../src/contracts.ts';
import { SIM_TRANSFER_PAIR } from '../src/simulation.ts';
import { executorSessionId } from '../src/sessions.ts';
import { TRADE_REQUEST_STATUS_PATH, tradeRequestWritePath, type TradeRequestStatus } from '../src/trade-request.ts';
import { openStore } from '../src/store.ts';
import type { ShellView } from '../src/shell-view.ts';
import { dexCommandFixtureId } from './dex-command-fixture.ts';
import { createHarness } from './harness.ts';
import { fakeVarScreener } from './var-screener-fake.ts';

const OPTIONS_STOP_PATH = '/api/options/tasks/0123456789abcdef/stop';

test('执行服务模块装配：期权或 CrossEx 启动失败时仍阻止关闭', () => {
  const modules = assembleExecutorModules({
    options: declareExecutorModule('executor', { switchKey: 'options', busy: 'required' }, {
      switchKey: 'options', busy: () => optionsSwitchBlockers({ running: () => undefined }),
    }),
    crossex: declareExecutorModule('executor', { switchKey: 'crossex', busy: 'required' }, {
      switchKey: 'crossex', busy: () => crossexSwitchBlockers({ runtime: () => undefined }),
    }),
  });
  const states = moduleStates({ options: {}, crossex: {} });
  assert.throws(() => guardModuleSwitch({ action: 'modules', modules: { options: false, crossex: false } }, states, modules.probes),
    error => error instanceof ContractError && error.status === 409 && error.code === 'module_busy'
      && /期权还没有启动成功.*CrossEx.*还没有启动成功/.test(error.message));
});

test('执行服务模块装配：停用检查依赖显式声明的开关', () => {
  assert.throws(() => assembleExecutorModules({
    options: declareExecutorModule('executor', { busy: 'required' }, { busy: () => [] }),
  }), /停用检查必须声明模块开关：options/);
  assert.throws(() => assembleExecutorModules({
    options: declareExecutorModule('executor', { switchKey: 'options', busy: 'required' }, { switchKey: 'crossex', busy: () => [] }),
  }), /模块开关键绑定与声明不一致：options/);
});

test('执行服务模块装配：拒绝重复的路由和 HTTP 模块名', () => {
  const http = varScreenerHttp(() => undefined);
  const first = declareExecutorModule('executor', { http: 'varScreener' }, { http });
  assert.throws(() => assembleExecutorModules({
    first, second: declareExecutorModule('executor', { http: 'another' }, { http: { ...http, key: 'another' } }),
  }), /重复的模块路由：GET \/api\/var-screener/);
  assert.throws(() => assembleExecutorModules({
    first, second: first,
  }), /重复的 HTTP 模块：varScreener/);
});

test('停机回调出错也会通知其余模块', () => {
  const failure = new Error('第一个停止通知出错');
  let stopped = false;
  const modules = assembleExecutorModules({
    failed: declareExecutorModule('executor', { beginStop: 'required' }, { beginStop() { throw failure; } }),
    draining: declareExecutorModule('executor', { beginStop: 'required' }, { beginStop() { stopped = true; } }),
  });
  assert.throws(modules.beginStop, error => error === failure);
  assert.equal(stopped, true);
});

test('真实执行入口区分未就绪和已停用的期权、CrossEx', { timeout: 15_000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'tp-supervised-modules-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const startService = await loadService();
  for (const disabled of [false, true]) {
    await t.test(disabled ? '配置保留且已停用' : '已启用但尚未就绪', async () => {
      const dir = join(root, disabled ? 'disabled' : 'unready');
      const raw = {
        options: { accountId: '112233445566', limits: { maxRiskUsd: 500, maxMarginUsd: 1_000 } },
        crossex: { accountUid: '665544332211', limits: { notionalPerLeg: 100, maxOpen: 3, maxTotalNotional: 1_000 } },
        ...(disabled ? { disabledModules: ['options', 'crossex'] } : {}),
      };
      const options = serviceOptions(dir, raw);
      const importDir = join(dir, 'import');
      mkdirSync(importDir);
      let upstreamCalls = 0;
      const unavailable = async (): Promise<Response> => { upstreamCalls++; throw new Error('离线启动替身'); };
      const credentials = { apiKey: 'offline-fixture', apiSecret: 'offline-fixture' };
      const run = await startService({
        ...options, importDir, modules: moduleStates(raw),
        secrets: { ...options.secrets, bybitOptions: credentials, gate: credentials },
        optionsFetch: unavailable, crossexOptions: { fetchImpl: unavailable },
      });
      try {
        const { link, cookie } = await serviceLogin(dir);
        const get = (path: string) => fetch(new URL(path, link), { headers: { cookie } });
        const shell = await (await get('/api/shell')).json() as ShellView;
        assert.equal(shell.modules.options, !disabled);
        assert.equal(shell.modules.crossex, !disabled);
        assert.equal((await get('/api/options/state')).status, disabled ? 404 : 503);
        assert.equal((await get('/api/crossex/state')).status, disabled ? 404 : 503);
        if (disabled) {
          assert.equal(upstreamCalls, 0);
        } else {
          const request = await fetch(new URL('/api/import', link), {
            method: 'POST', headers: { cookie, 'x-pa-executor': '1', 'content-type': 'application/json' },
            body: JSON.stringify({ action: 'modules', modules: { options: false, crossex: false } }),
          });
          assert.equal(request.status, 409);
          const body = await request.json() as { code: string; message: string };
          assert.equal(body.code, 'module_busy');
          assert.match(body.message, /期权还没有启动成功.*CrossEx.*还没有启动成功/);
        }
      } finally { await run.shutdown(); await run.done; }
      assert.throws(() => readFileSync(join(importDir, 'request.json')), { code: 'ENOENT' });
    });
  }
});

test('排行转发：需要会话，行情服务不兼容或断开时只影响新端点', { timeout: 15_000 }, async () => {
  const harness = createHarness();
  const snapshot = {
    schemaVersion: 1, status: 'live', generatedAt: Date.now(),
    coverage: { venues: 1, onlineVenues: 1, contracts: 1, eligible: 1, missing: 0, stale: 0 },
    rows: [{
      exchange: 'binance', exchangeName: 'Binance', symbol: 'ETHUSDT', quoteCurrency: 'USDT',
      fundingRate: 0.0001, intervalHours: 8, rate8h: 0.0001, annualizedRate: 0.1095,
      sourceAt: Date.now(), receivedAt: Date.now(), transport: 'ws',
    }],
  };
  const socket = process.platform === 'win32' ? `\\\\.\\pipe\\funding-ranking-${randomUUID()}` : join(harness.dir, 'market.sock');
  const market = createMarketClient(socket);
  let marketServer: ReturnType<typeof createMarketServer> | undefined;
  const calls: { operation: string; input: unknown }[] = [];
  let malformed = false;
  let holdSnapshot: (() => Promise<void>) | undefined;
  let enabled = true;
  const monitorView: MonitorHttpViews = {
    state: () => ({ markets: ['perpetual'] }), enabled: () => enabled,
    quote: () => null, candles: () => null,
    perpetual: () => ({ snapshot: () => ({ old: true }), summary: () => null }),
  };
  const modules = assembleExecutorModules({
    monitor: declareExecutorModule('executor', { http: { key: 'monitor', fallbackOnly: true } }, { http: monitorHttp(monitorView) }),
    ranking: declareExecutorModule('executor', { http: 'fundingRanking' }, {
      http: fundingRankingHttp(signal => readFundingRankingSnapshot(market, signal), monitorView),
    }),
  });
  const tokens = createReadTokens({ dir: harness.dir, log: () => {} });
  const pubToken = tokens.generate({ name: '排行公开读取', scopes: ['public'] }).token;
  const sysToken = tokens.generate({ name: '排行范围检查', scopes: ['system'] }).token;
  const server = createExecutorServer({ executor: harness.ex, accessToken: 'ranking-login', moduleHttp: modules.http, shell: modules.shell, readTokens: tokens, log: () => {} });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const ranking = '/api/monitor/perpetual/funding-ranking';
  try {
    assert.equal((await fetch(base + ranking)).status, 401);
    assert.equal((await fetch(base + ranking, { headers: { authorization: `Bearer ${sysToken}` } })).status, 403);
    assert.equal((await fetch(base + ranking + '?extra=1', { headers: { authorization: `Bearer ${pubToken}` } })).status, 403);
    assert.equal((await fetch(base + ranking, { headers: { authorization: `Bearer ${pubToken}` } })).status, 503);
    const login = await fetch(base + '/login?token=ranking-login', { redirect: 'manual' });
    const cookie = login.headers.getSetCookie()[0]!.split(';', 1)[0]!;
    const get = (path: string) => fetch(base + path, { headers: { cookie } });
    assert.equal((await get(ranking + '?extra=1')).status, 400);
    enabled = false;
    assert.equal((await get(ranking)).status, 423);
    enabled = true;
    async function unavailable() {
      const response = await get(ranking);
      assert.equal(response.status, 503);
      assert.deepEqual(await response.json(), { code: 'market_unavailable', message: '资金费率排行暂不可用' });
      assert.deepEqual(await (await get('/api/monitor/perpetual/quote')).json(), { old: true });
    }

    await unavailable();
    marketServer = createMarketServer({}, 'old-market');
    marketServer.server.listen(socket);
    await once(marketServer.server, 'listening');
    await waitFor(() => market.epoch() ?? undefined);
    await unavailable();
    const closed = once(marketServer.server, 'close');
    marketServer.close();
    await closed;
    await waitFor(() => market.epoch() === null ? true : undefined);

    marketServer = createMarketServer({ fundingRanking: {
      async call(operation, input) {
        calls.push({ operation, input });
        await holdSnapshot?.();
        return malformed ? { ...snapshot, schemaVersion: 0 } : snapshot;
      },
      stream() {},
    } }, 'new-market');
    marketServer.server.listen(socket);
    await once(marketServer.server, 'listening');
    await waitFor(() => market.epoch() ?? undefined);
    assert.equal((await fetch(base + ranking)).status, 401);
    assert.equal((await fetch(base + ranking, { headers: { authorization: `Bearer ${sysToken}` } })).status, 403);
    assert.equal((await fetch(base + ranking + '?extra=1', { headers: { authorization: `Bearer ${pubToken}` } })).status, 403);
    assert.equal(calls.length, 0, '被拒绝的请求不触发本机排行读取');
    const response = await get(ranking);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), snapshot);
    assert.deepEqual(calls, [{ operation: 'fundingRanking.snapshot', input: null }]);
    const pubResponse = await fetch(base + ranking, { headers: { authorization: `Bearer ${pubToken}` } });
    assert.equal(pubResponse.status, 200);
    assert.deepEqual(await pubResponse.json(), snapshot);
    malformed = true;
    await unavailable();

    malformed = false;
    let resumeSnapshot: (() => void) | undefined;
    holdSnapshot = () => new Promise<void>(resolve => { resumeSnapshot = resolve; });
    const inFlight = get(ranking);
    const release = await waitFor(() => resumeSnapshot);
    enabled = false;
    release();
    assert.equal((await inFlight).status, 423, '切换到停用时丢弃在途排行应答');
  } finally {
    market.close();
    marketServer?.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
    harness.dispose();
  }
});

test('排行由已配置的合约价差监控挂载', { timeout: 25_000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'tp-ranking-registration-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const socket = process.platform === 'win32' ? `\\\\.\\pipe\\ranking-registration-${randomUUID()}` : join(root, 'market.sock');
  const ranking = '/api/monitor/perpetual/funding-ranking';
  const snapshot = {
    schemaVersion: 1, status: 'connecting', generatedAt: Date.now(),
    coverage: { venues: 0, onlineVenues: 0, contracts: 0, eligible: 0, missing: 0, stale: 0 },
    rows: [],
  };
  const calls: { operation: string; input: unknown }[] = [];
  let heldRanking: Promise<void> | undefined;
  const market = createMarketServer({ fundingRanking: {
    async call(operation, input) {
      calls.push({ operation, input });
      await heldRanking;
      return snapshot;
    },
    stream() {},
  } }, 'market-ranking');
  t.after(() => market.close());
  market.server.listen(socket);
  await once(market.server, 'listening');
  const startService = await loadService();
  const scenarios = [
    { name: '没有监控配置', config: {}, ipc: socket, status: 404 },
    { name: '监控模块已关闭', config: { monitor: { perpetual: {} }, disabledModules: ['monitor'] }, ipc: socket, status: 404 },
    { name: '没有选择合约价差', config: { monitor: { anthropic: {} } }, ipc: socket, status: 404 },
    { name: '已配置合约价差但没有行情套接字', config: { monitor: { perpetual: {} } }, ipc: undefined, status: 503 },
    { name: '已配置合约价差且有行情套接字', config: { monitor: { perpetual: {} } }, ipc: socket, status: 200 },
  ];
  for (const [index, scenario] of scenarios.entries()) {
    await t.test(scenario.name, async () => {
      const dir = join(root, 'executor-' + index);
      const run = await startService(serviceOptions(dir, scenario.config, scenario.ipc));
      let releaseRanking: (() => void) | undefined;
      try {
        const { link, cookie } = await serviceLogin(dir);
        const page = (path: string) => fetch(new URL(path, link), { headers: { cookie } });
        const get = () => page(ranking);
        if (index === 0) {
          const shell = await (await page('/api/shell')).json() as ShellView;
          assert.equal(shell.modules.varlighter, false);
          assert.equal(shell.monitor, null);
          for (const [path, status] of [
            ['/api/asset/state', 404], ['/api/varlighter/state', 404], ['/api/oil/state', 404],
            ['/api/hynix/state', 404], ['/api/goldoil/state', 404], ['/api/ondo/state', 404],
            ['/api/news', 404], ['/api/var-screener', 404],
            ['/api/fundingbook/state', 200], ['/api/mev/state', 200], ['/api/native-spread/state', 200],
          ] as const) assert.equal((await page(path)).status, status, path);
        }
        const before = calls.length;
        const reply = await get();
        assert.equal(reply.status, scenario.status);
        if (scenario.status !== 200) {
          const expected = scenario.status === 404 ? 'not_found' : 'market_unavailable';
          assert.equal((await reply.json() as { code: string }).code, expected);
          assert.equal(calls.length, before, '该场景不向 market 请求排行');
          return;
        }
        assert.deepEqual(await reply.json(), snapshot);
        assert.deepEqual(calls.slice(before), [{ operation: 'fundingRanking.snapshot', input: null }]);
        for (const [encoding, expected] of [['*', null], ['br, gzip;q=0.5', 'gzip'], ['gzip;q=0, *', null]] as const) {
          const eventStream = await fetch(new URL('/api/monitor/perpetual/stream', link), { headers: { cookie, 'accept-encoding': encoding } });
          assert.equal(eventStream.headers.get('content-type'), 'text/event-stream; charset=utf-8');
          assert.equal(eventStream.headers.get('content-encoding'), expected, encoding);
          const reader = eventStream.body!.getReader();
          assert.match(Buffer.from((await reader.read()).value ?? []).toString(), /^retry: 5000\ndata: /);
          await reader.cancel();
        }

        heldRanking = new Promise<void>(resolve => { releaseRanking = resolve; });
        const delayed = get();
        await waitFor(() => calls.length === before + 2 ? true : undefined);
        const control = (enabled: boolean, revision: number) => fetch(new URL('/api/monitor/perpetual/control', link), {
          method: 'POST', headers: { cookie, 'x-pa-executor': '1', 'content-type': 'application/json' },
          body: JSON.stringify({ enabled, revision }),
        });
        const paused = await control(false, 0);
        assert.equal(paused.status, 200);
        const pausedState = await paused.json() as { enabled: boolean; revision: number };
        assert.equal(pausedState.enabled, false);
        const disabled = await get();
        assert.equal(disabled.status, 423);
        assert.equal((await disabled.json() as { code: string }).code, 'monitor_disabled');
        assert.equal(calls.length, before + 2, '监控暂停后不再向 market 请求排行');
        assert.equal((await page('/api/monitor/perpetual/unknown')).status, 423);
        assert.equal((await control(true, pausedState.revision)).status, 200);
        releaseRanking?.();
        const expired = await delayed;
        assert.equal(expired.status, 409);
        assert.equal((await expired.json() as { code: string }).code, 'monitor_changed');
      } finally {
        releaseRanking?.();
        heldRanking = undefined;
        await run.shutdown();
        await run.done;
      }
    });
  }
});

test('生产装配：DEX 原路径只读令牌脱敏，ASTER 会话原号重放沿用当前值', { timeout: 15_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-module-access-'));
  let dex: ReturnType<typeof createDexServer> | undefined;
  let run: ReturnType<typeof runExecutor> | undefined;
  t.after(async () => {
    try { if (run) { await run.shutdown(); await run.done; } }
    finally {
      if (dex?.server.listening) {
        const closed = once(dex.server, 'close');
        dex.close();
        await closed;
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });
  const options = serviceOptions(dir);
  const store = openStore(join(dir, DATABASE_FILES.mainnet));
  const seed = createExecutor({ store, connectors: [], environment: 'mainnet' });
  const expected = (() => {
    try {
      assert.equal(seed.acquire(), true);
      return seed.registerTransferPair(SIM_TRANSFER_PAIR).config;
    } finally { seed.close(); store.close(); }
  })();
  const dexSocketPath = process.platform === 'win32' ? '\\\\.\\pipe\\module-access-' + randomUUID() : join(dir, 'dex.sock');
  const accountId = 'fixture-dex-account';
  const dexCalls: DexPageRequest[] = [];
  let pushed: DexTokenPush | undefined;
  dex = createDexServer({
    async page(request) { dexCalls.push(request); return { status: 200, body: { accountId, balance: '12.5' } }; },
    token(push) { pushed = push; return true; },
    tokenDigest: () => pushed ? tokenDigest(pushed) : null,
    crash: () => null,
  }, 'dex-module-access');
  dex.server.listen(dexSocketPath);
  await once(dex.server, 'listening');

  const startService = await loadService();
  run = await startService({ ...options, dexSocketPath });
  const { link, cookie } = await serviceLogin(dir);
  const page = (path: string, headers: Record<string, string> = { cookie }) => fetch(new URL(path, link), { headers });
  const post = (path: string, body: unknown, headers: Record<string, string> = { cookie, 'x-pa-executor': '1' }) =>
    fetch(new URL(path, link), { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const issued = await post('/api/read-token/generate', { name: 'module-access', scopes: ['portfolio'] });
  assert.equal(issued.status, 200);
  const { token } = await issued.json() as { token: string };
  const bearer = { authorization: 'Bearer ' + token };
  assert.deepEqual(await (await page('/api/varlighter/state')).json(), { accountId, balance: '12.5' });
  const masked = await page('/api/varlighter/state', bearer);
  assert.equal(masked.status, 200);
  const maskedBody = await masked.json() as { accountId: string; balance: string };
  assert.notEqual(maskedBody.accountId, accountId);
  assert.ok(maskedBody.accountId);
  assert.equal(maskedBody.balance, '12.5');
  assert.deepEqual(dexCalls.map(({ path, noFetch }) => [path, noFetch]), [['state', undefined], ['state', true]]);

  const path = '/api/transfer-pairs/' + SIM_TRANSFER_PAIR.id + '/config';
  const { threshold: _threshold, ...unchanged } = expected;
  const first = { ...unchanged, expected, threshold: '20', requestId: randomUUID() };
  assert.equal((await post(path, first, { 'x-pa-executor': '1' })).status, 401);
  assert.equal((await post(path, first, { cookie })).status, 403);
  assert.equal((await post(path, first, { ...bearer, 'x-pa-executor': '1' })).status, 403);
  const saved = await post(path, first);
  assert.equal(saved.status, 200);
  const current = (await saved.json() as { config: typeof expected }).config;
  assert.equal(current.threshold, '20');
  const later = await post(path, { ...first, expected: current, threshold: '30', requestId: randomUUID() });
  assert.equal(later.status, 200);
  const replay = await post(path, first);
  assert.equal(replay.status, 200);
  assert.equal((await replay.json() as { config: typeof expected }).config.threshold, '30');
  const mismatch = await post(path, { ...first, threshold: '40' });
  assert.equal(mismatch.status, 409);
  assert.equal((await mismatch.json() as { code: string }).code, 'request_reused');
  const state = await (await page('/api/state')).json() as { transfers: { pairs: { config: typeof expected }[] }; adl: unknown; positions: unknown };
  assert.equal(state.transfers.pairs[0]!.config.threshold, '30');
  assert.ok(state.adl);
  assert.ok(state.positions);
});

test('生产装配：资产和 Ondo 只取得页面与循环能力，原会话路由和停机可用', { timeout: 15_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-asset-ondo-projection-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const startService = await loadService('asset-ondo-projection');
  const options = serviceOptions(dir, { asset: {}, ondo: {} });
  const run = await startService({
    ...options,
    ondoOptions: {
      fetchImpl: options.fetchImpl, mmIntervalMs: 0,
      rewardsClient: () => ({
        cooldownUntil: () => 0, markets: async () => new Map(),
        async depth() { throw new Error('测试无奖励市场盘口'); },
        close() {},
      }),
      rewardsStream: () => ({
        start() {}, close() {},
        status: () => ({ connected: false, publicReady: false, privateReady: false, lastFrameAt: null, error: null }),
      }),
    },
  });
  try {
    const { link, cookie } = await serviceLogin(dir);
    const get = (path: string) => fetch(new URL(path, link), { headers: { cookie } });
    const state = await get('/api/asset/state');
    assert.equal(state.status, 200);
    assert.equal((await state.json() as { imported: boolean }).imported, false);
    const shared = await get('/api/asset/variational/session');
    assert.equal(shared.status, 200);
    const { configured, revision } = await shared.json() as { configured: boolean; revision: number };
    assert.equal(configured, false);
    const notConfigured = await fetch(new URL('/api/asset/variational/session/refresh', link), {
      method: 'POST', headers: { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' }, body: JSON.stringify({ revision }),
    });
    assert.equal(notConfigured.status, 400);
    assert.equal((await notConfigured.json() as { code: string }).code, 'refresh_not_configured');
    const ondo = await get('/api/ondo/state');
    assert.equal(ondo.status, 200);
    assert.equal((await ondo.json() as { credentials: { configured: boolean } }).credentials.configured, false);
  } finally { await run.shutdown(); await run.done; }
});

test('真实执行装配拒绝无效清单、关库并允许同目录重启', { timeout: 15_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-assembly-retry-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const startService = await loadService('registration-failure');
  const service = serviceOptions(dir, {
    options: { accountId: '123456', limits: { maxRiskUsd: 500, maxMarginUsd: 1_000 } },
  });
  const options = {
    ...service, optionsFetch: service.fetchImpl,
    secrets: { ...service.secrets, bybitOptions: { apiKey: 'offline-fixture', apiSecret: 'offline-fixture' } },
  };
  const mevFile = join(dir, MEV_FILE);
  const seededMev = openMevStore(mevFile);
  try { seededMev.writeState('assembly-retry-fixture', 'existing data', 1); }
  finally { seededMev.close(); }
  const close = DatabaseSync.prototype.close;
  let failMevClose = false;
  const closed = new Map<string, number>();
  t.mock.method(DatabaseSync.prototype, 'close', function (this: DatabaseSync): void {
    const location = this.location();
    close.call(this);
    if (!location) return;
    const file = basename(location);
    closed.set(file, (closed.get(file) ?? 0) + 1);
    if (file === MEV_FILE && failMevClose) {
      failMevClose = false;
      throw new Error('MEV 关库替身报错');
    }
  });
  const assertClosed = (expected: number) => {
    assert.equal(closed.get(DATABASE_FILES.mainnet), expected, '主库关闭次数');
    assert.equal(closed.get(FUNDINGBOOK_FILE), expected, '资金费组合库关闭次数');
    assert.equal(closed.get(UNWIND_DB_FILE), expected, 'ASTER 拆单库关闭次数');
    assert.equal(closed.get(MEV_FILE), expected, 'MEV 库关闭次数');
  };

  let refused = 0;
  for (const expected of [
    /原生跨所执行 缺少可调用能力：nativeState/,
    /缺少执行模块声明：asterUnwind/,
    /模块 HTTP 绑定与声明不一致：hynix/,
    /执行模块 asset 绑定了未声明的能力：run/,
    /未知的执行模块声明：extra/,
    /执行模块 options 归属 market，不能装配到 executor/,
    /执行模块声明只接受可枚举的字符串键/,
    /模块缺少明确声明的路由：options/,
    /模块路由处理器无效：options GET \/api\/options\/state/,
    /模块路由方法无效：options/,
    /模块缺少所需入口：options GET \/api\/options\/state/,
    /模块多出未声明的入口：options GET RegExp .*tasks.*stop/,
  ]) {
    failMevClose = refused === 1;
    await assert.rejects(startService(options).then(async run => {
      await run.shutdown();
      await run.done;
    }), expected);
    assert.equal(failMevClose, false, 'MEV 清理抛错时仍应保留装配错误并关闭其余库');
    assert.equal(existsSync(join(dir, 'access-url')), false, '失败装配始终早于监听');
    assertClosed(++refused);
    if (refused === 1) {
      assert.equal(closed.get('notify.sqlite'), 3, '摘要、通知和告警设置都已关闭');
      for (const file of [mevFile, join(dir, DATABASE_FILES.mainnet)]) {
        const moved = file + '.moved';
        renameSync(file, moved);
        renameSync(moved, file);
      }
      const logs = new DatabaseSync(join(dir, 'logs.sqlite'), { readOnly: true });
      try {
        const cleanupLogs = logs.prepare('SELECT text FROM lines WHERE text LIKE ?').all('执行模块装配失败后清理出错：%');
        assert.deepEqual(cleanupLogs.map(row => row.text), [`执行模块装配失败后清理出错：${SUMMARY_CLOSE_FAILURE}`]);
      } finally { logs.close(); }
    }
  }
  const run = await startService(options);
  try {
    const { link, cookie } = await serviceLogin(dir);
    const reply = await fetch(new URL('/api/fundingbook/state', link), { headers: { cookie } });
    assert.equal(reply.status, 200);
    assert.equal((await reply.json() as { settings: { enabled: boolean } }).settings.enabled, false);
    const stop = new URL(OPTIONS_STOP_PATH, link);
    const headers = { cookie, 'content-type': 'application/json' };
    assert.equal((await fetch(stop, { headers: { cookie } })).status, 404);
    assert.equal((await fetch(stop, { method: 'POST', headers, body: '{}' })).status, 403);
    const posted = await fetch(stop, { method: 'POST', headers: { ...headers, 'x-pa-executor': '1' }, body: '{}' });
    assert.equal(posted.status, 503);
    assert.equal((await posted.json() as { code: string }).code, 'options_unavailable');
  } finally { await run.shutdown(); await run.done; }
  assertClosed(refused + 1);
  const reopenedMev = openMevStore(mevFile);
  try { assert.equal(reopenedMev.readState('assembly-retry-fixture'), 'existing data'); }
  finally { reopenedMev.close(); }
});

test('观察绑定校验失败会关闭主库并等待已启动模块释放账户，同目录可重启', { timeout: 15_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-observer-binding-retry-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const startService = await loadService('observer-binding-failure');
  const options = serviceOptions(dir, { options: { accountId: '123456', limits: { maxRiskUsd: 500, maxMarginUsd: 1000 } } });
  const close = DatabaseSync.prototype.close;
  let mainClosed = 0, newsStarts = 0;
  t.mock.method(DatabaseSync.prototype, 'close', function (this: DatabaseSync): void {
    const location = this.location();
    close.call(this);
    if (location && basename(location) === DATABASE_FILES.mainnet) mainClosed++;
  });
  const withNews = { ...options, news: {
    fetchImpl: async () => new Response('{"items":[]}'),
    connect() {
      newsStarts++;
      return { addEventListener() {}, send() {}, close() {} };
    },
  } };
  await assert.rejects(startService(withNews), /executor\/news 缺少必需能力：flash/);
  assert.equal(mainClosed, 1);
  assert.equal(newsStarts, 0, '声明校验失败不启动观察循环');
  const run = await startService(withNews);
  try {
    const { link, cookie } = await serviceLogin(dir);
    assert.equal((await fetch(new URL('/api/news', link), { headers: { cookie } })).status, 200);
    assert.equal(newsStarts, 1);
  } finally { await run.shutdown(); await run.done; }
  assert.equal(mainClosed, 2);
});

function serviceOptions(dir: string, raw: Record<string, unknown> = {}, marketSocketPath?: string) {
  // Start with an initialized directory. Fresh directory fsync and account locks are Linux-only.
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'environment'), 'mainnet\n');
  const config = activeConfig(parseServiceConfig({ secretsFile: join(dir, 'secrets.json'), pairs: [], ...raw }));
  const offline = async () => { throw new Error('测试仅使用本机行情替身'); };
  return {
    config, secrets: { accounts: new Map(), feishu: null }, dir, port: 0, marketSocketPath,
    fetchImpl: offline, monitorFetch: offline, variationalFetch: offline, updateFetch: offline, mevOptions: { fetchImpl: offline },
  };
}

async function serviceLogin(dir: string) {
  const link = await waitFor(() => {
    try { return readFileSync(join(dir, 'access-url'), 'utf8').trim().split('\n').at(-1); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  });
  const login = await fetch(link, { redirect: 'manual' });
  return { link, cookie: login.headers.getSetCookie()[0]!.split(';', 1)[0]! };
}

const SUMMARY_CLOSE_FAILURE = '摘要关闭替身报错';

/** Run the actual service entry with test-only substitutes for its direct dependencies. */
async function loadService(scenario?: 'registration-failure' | 'observer-binding-failure' | 'asset-ondo-projection'): Promise<typeof import('../src/service/main.ts')['startService']> {
  const entry = new URL('../src/service/main.ts', import.meta.url);
  if (scenario) entry.searchParams.set('test', scenario);
  const substitutes = new Map<string, string>();
  if (process.platform !== 'linux' || scenario === 'registration-failure') {
    const locks = new URL('../src/live/setup.ts', import.meta.url).href;
    substitutes.set('../live/setup.ts', `export * from ${JSON.stringify(locks)};
      let held = false;
      export async function holdAccountLocks(accounts) {
        if (accounts.length !== 0) throw new Error('测试不得装配交易账户');
        if (held) throw new Error('上一次启动未释放主账户锁');
        held = ${scenario === 'registration-failure'};
        return { release() { held = false; } };
      }`);
  }
  if (scenario === 'registration-failure') {
    for (const [specifier, factory, error] of [
      ['./summary.ts', 'createSummary', SUMMARY_CLOSE_FAILURE],
      ['./feishu.ts', 'createNotifier', '通知关闭替身报错'],
    ]) {
      const source = JSON.stringify(new URL(specifier, entry).href);
      substitutes.set(specifier, `import { ${factory} as open } from ${source};
        export * from ${source};
        let fail = true;
        export function ${factory}(options) {
          const resource = open(options);
          const close = resource.close;
          resource.close = () => {
            close();
            if (fail) {
              fail = false;
              throw new Error(${JSON.stringify(error)});
            }
          };
          return resource;
        }`);
    }
    const capabilities = new URL('./executor-capabilities.ts', entry).href;
    substitutes.set('./executor-capabilities.ts', `import { nativeSpreadExecution as project } from ${JSON.stringify(capabilities)};
      export * from ${JSON.stringify(capabilities)};
      let replace = true;
      export function nativeSpreadExecution(executor) {
        const execution = project(executor);
        if (!replace) return execution;
        replace = false;
        const { nativeState, ...withoutState } = execution;
        return withoutState;
      }`);
    const assembly = new URL('./executor-modules.ts', entry).href;
    substitutes.set('./executor-modules.ts', `import { assembleExecutorModules as assemble } from ${JSON.stringify(assembly)};
      export * from ${JSON.stringify(assembly)};
      let attempts = 0;
      export function assembleExecutorModules(manifest, expectedKeys) {
        const { asterUnwind, ...withoutUnwind } = manifest;
        const options = manifest.options;
        const http = options.bindings.http;
        const withRoutes = routes => assemble({ ...manifest,
          options: { ...options, bindings: { ...options.bindings, http: { ...http, routes } } },
        }, expectedKeys);
        const statePath = '/api/options/state';
        const changeStateRoute = field => withRoutes(http.routes.map(route => route.path === statePath ? { ...route, ...field } : route));
        const changeStopRoute = replace => {
          const target = http.routes.find(route => route.path instanceof RegExp && route.path.test(${JSON.stringify(OPTIONS_STOP_PATH)}));
          if (!target) throw new Error('测试找不到期权停单路由');
          return withRoutes(http.routes.map(route => route === target ? replace(route) : route));
        };
        switch (attempts++) {
          case 0: return assemble(withoutUnwind, expectedKeys);
          case 1: return assemble({
            ...manifest, hynix: { ...manifest.hynix, bindings: manifest.goldoil.bindings },
          }, expectedKeys);
          case 2: return assemble({
            ...manifest, asset: { ...manifest.asset, bindings: { ...manifest.asset.bindings, run: async () => {} } },
          }, expectedKeys);
          case 3: return assemble({ ...manifest, extra: manifest.news }, expectedKeys);
          case 4: return assemble({ ...manifest, options: { ...options, owner: 'market' } }, expectedKeys);
          case 5: return assemble(Object.defineProperty({ ...manifest }, 'options', { enumerable: false }), expectedKeys);
          case 6: return withRoutes([]);
          case 7: return changeStateRoute({ handle: true });
          case 8: return changeStateRoute({ method: 'go' });
          case 9: return withRoutes(http.routes.filter(route => route.path !== statePath));
          case 10: return changeStopRoute(route => ({ ...route, method: 'GET' }));
          default: return changeStopRoute(route => Object.defineProperty({ ...route }, 'handle', { enumerable: false }));
        }
      }`);
  }
  if (scenario === 'observer-binding-failure') {
    const observer = new URL('./observer-modules.ts', entry).href;
    const capabilities = new URL('../market/observer-capabilities.ts', entry).href;
    substitutes.set('./observer-modules.ts', [
      'import { prepareObserverModules as prepare } from ' + JSON.stringify(observer) + ';',
      'import { bindObserverCapabilities, observerDescriptors } from ' + JSON.stringify(capabilities) + ';',
      'let reject = true;',
      'export function prepareObserverModules(options) {',
      '  const prepared = prepare(options);',
      '  if (reject) { reject = false; bindObserverCapabilities("executor", observerDescriptors.newsExecutor, {}); }',
      '  return prepared;',
      '}',
    ].join('\n'));
    const optionSource = new URL('./options.ts', entry).href;
    substitutes.set('./options.ts', [
      'export * from ' + JSON.stringify(optionSource) + ';',
      'import { setTimeout as pause } from "node:timers/promises";',
      'let locked = false;',
      'export function createOptionsSupervisor() { return {',
      '  async start() { if (locked) throw Error("前次启动的期权账户仍被占用"); locked = true; },',
      '  running: () => false, views: () => undefined, abort() {}, async loop() {},',
      '  async stop() { await pause(30); locked = false; },',
      '}; }',
    ].join('\n'));
  }
  if (scenario === 'asset-ondo-projection') {
    const asset = new URL('../asset/module.ts', entry).href, ondo = new URL('../ondo/module.ts', entry).href;
    substitutes.set('../asset/module.ts', `import assert from 'node:assert/strict';
      import { assetModule as mount } from ${JSON.stringify(asset)};
      export function assetModule(views) {
        assert.deepEqual(Object.keys(views).sort(), [
          'cashFlows', 'connect', 'dailyChanges', 'deleteAsterAccount', 'deleteWithdrawal', 'disconnect', 'editAsset', 'editFx',
          'fills', 'history', 'importSource', 'ledger', 'period', 'positions', 'saveAsterAccount', 'saveCashFlow', 'saveWithdrawal',
          'state', 'sync', 'variationalSession', 'withdrawals',
        ]);
        assert.deepEqual(Object.keys(views.variationalSession).sort(), ['refreshNow', 'remove', 'update', 'view']);
        return mount(views);
      }`);
    substitutes.set('../ondo/module.ts', `import assert from 'node:assert/strict';
      import { ondoModule as mount } from ${JSON.stringify(ondo)};
      export function ondoModule(runtime) {
        assert.deepEqual(Object.keys(runtime).sort(), ['loop', 'switchBlockers', 'views']);
        return mount(runtime);
      }`);
  }
  const hooks = registerHooks({ resolve(specifier, context, nextResolve) {
    const substitute = context.parentURL === entry.href ? substitutes.get(specifier) : undefined;
    return substitute ? { url: 'data:text/javascript,' + encodeURIComponent(substitute), shortCircuit: true } : nextResolve(specifier, context);
  } });
  try { return (await import(entry.href) as typeof import('../src/service/main.ts')).startService; }
  finally { hooks.deregister(); }
}

async function waitFor<T>(read: () => T | undefined): Promise<T> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const value = read();
    if (value !== undefined) return value;
    await pause(20);
  }
  throw new Error('等待测试服务超时');
}

for (const enabled of [true, false]) {
  test(`执行服务模块装配：${enabled ? '默认启用与正常停止' : '停用时保留鉴权且不连接上游'}`, async () => {
    const harness = createHarness();
    const varFake = fakeVarScreener();
    const opened: string[] = [], closed: string[] = [];
    const { externalFunding, ...varOptions } = varFake;
    const observers = prepareObserverModules({
      config: enabled ? {} : { varScreener: false, news: false },
      dir: harness.dir,
      externalFunding: () => externalFunding?.() ?? null,
      varScreener: {
        ...varOptions,
        connect: url => {
          opened.push(url);
          const socket = varFake.connect!(url);
          return { ...socket, close: () => { closed.push(url); socket.close(); } };
        },
      },
      news: {
        fetchImpl: async () => new Response('{"items":[]}'),
        connect: url => {
          opened.push(url);
          return { addEventListener() {}, send() {}, close() { closed.push(url); } };
        },
      },
    });
    const lifecycle = enabled ? 'required' : 'absent';
    const modules = assembleExecutorModules({
      news: declareExecutorModule('executor', {
        http: 'news', configKey: 'news', switchKey: 'news', shell: 'news', run: lifecycle, beginStop: lifecycle,
      }, observers.modules.news),
      varScreener: declareExecutorModule('executor', {
        http: 'varScreener', configKey: 'varScreener', switchKey: 'varScreener', shell: 'varScreener', run: lifecycle, beginStop: lifecycle,
      }, observers.modules.varScreener),
    });
    const run = runExecutor({
      executor: harness.ex, store: harness.store, dir: harness.dir, port: 0, passes: [],
      // Node 24.15 node:test 的 #processRawBuffer 解析完 V8 帧后会直接按有符号 <<24 读后续文本第 3 字节，首字为中文时会得到负长度并抛反序列化错误；前缀保持 ASCII。
      moduleHttp: modules.http, shell: modules.shell, background: modules.run, onStopping: modules.beginStop, startedMessage: 'executor-modules 模块测试已启动',
    });
    try {
      const link = await waitFor(() => {
        try { return readFileSync(join(harness.dir, 'access-url'), 'utf8').trim(); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      });
      const login = await fetch(link, { redirect: 'manual' });
      const cookie = login.headers.getSetCookie()[0]!.split(';', 1)[0]!;
      const get = (path: string, authenticated = true) => fetch(new URL(path, link), { headers: authenticated ? { cookie } : {} });
      const shell = await (await get('/api/shell')).json() as ShellView;
      assert.equal(shell.modules.varScreener, enabled ? true : undefined);
      assert.equal(shell.modules.news, enabled);
      for (const path of ['/api/news', '/api/news/moves', '/api/var-screener']) {
        assert.equal((await get(path, false)).status, 401);
        assert.equal((await get(path)).status, enabled ? 200 : 404);
      }
      assert.equal((await get('/api/var-screener/watch')).status, 404);
      assert.equal((await get('/api/monitor/perpetual/funding-ranking')).status, 404, '筛选和快讯的装配不会挂载排行');
      assert.equal((await get('/api/state')).status, 200);
      if (enabled) {
        const directory = observers.varDirectory!;
        const detail = await waitFor(() => directory.listingDetail('MCD') ?? undefined);
        assert.equal(detail.listing.symbol, 'MCD');
        assert.ok(directory.nativeBases()?.includes('BTC'));
        assert.ok(opened.length >= 2, '快讯和 Var 都启动连接');
      } else {
        assert.equal(observers.varDirectory, undefined);
        assert.deepEqual(opened, []);
      }
    } finally {
      await run.shutdown();
      harness.dispose();
    }
    assert.deepEqual(closed.sort(), opened.sort(), '停服关闭所有已启动的公开连接');
    assert.equal(observers.varDirectory?.listingDetail('MCD') ?? null, null);
  });
}

test('生产回执：control 经执行器到 DEX，独立域按原登录会话和编号查询', { timeout: 20_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-trade-request-wiring-'));
  const release = join(dir, 'release'), data = join(dir, 'data'), dexData = join(dir, 'dex');
  const socket = (name: string) => process.platform === 'win32' ? '\\\\.\\pipe\\' + basename(dir) + '-' + name : join(dir, name + '.sock');
  const executionSocket = socket('executor'), dexSocket = socket('dex');
  mkdirSync(join(release, 'web', 'dist'), { recursive: true });
  writeFileSync(join(release, 'web', 'dist', 'index.html'), '<title>控制面回执测试</title>');
  writeFileSync(join(release, 'VERSION'), 'v0.166.2 0123456789ab\n');
  mkdirSync(dexData);
  const service = serviceOptions(data);
  const dexModule = createVarLighterModule('dex', dexData, {
    fetchImpl: (async () => { throw new Error('测试禁止访问外部场所'); }) as typeof fetch,
    connect: () => { throw new Error('测试禁止访问外部场所'); },
  }, () => {}, Date.now);
  let submitted = 0, dropResponse = true;
  const reads: DexPageRequest[] = [];
  const dex = createDexServer({ ...dexModule.handlers, crash: () => null, async trade(request) {
    const answer = await dexModule.handlers.trade(request);
    if (request.method === 'GET') reads.push(request);
    else {
      submitted++;
      if (dropResponse) {
        dropResponse = false;
        throw new Error('模拟 DEX 写入后掉答');
      }
    }
    return answer;
  } }, 'test-wiring');
  const control = createControl({ current: release, socketPath: executionSocket });
  let run: ReturnType<typeof runExecutor> | undefined;
  t.after(async () => {
    try {
      if (run) { await run.shutdown(); await run.done; }
      if (control.server.listening) {
        control.close();
        const closed = once(control.server, 'close');
        control.server.close();
        control.server.closeAllConnections();
        await closed;
      }
    } finally {
      if (dex.server.listening) {
        const closed = once(dex.server, 'close');
        dex.close();
        await closed;
      }
      await dexModule.run({ stopped: () => true, pause: async () => {} });
      rmSync(dir, { recursive: true, force: true });
    }
  });
  await Promise.all([once(dex.server.listen(dexSocket), 'listening'), once(control.server.listen(0, '127.0.0.1'), 'listening')]);
  const port = (control.server.address() as AddressInfo).port;
  const startService = await loadService();
  run = await startService({ ...service, port, socketPath: executionSocket, dexSocketPath: dexSocket });
  const { link, cookie } = await serviceLogin(data);
  const other = (await serviceLogin(data)).cookie;
  assert.notEqual(other, cookie);
  const get = (path: string, identity: Record<string, string> = { cookie }) =>
    fetch(new URL(path, link), { headers: { connection: 'close', ...identity } });
  const post = (path: string, body: unknown, identity: Record<string, string> = { cookie }) => fetch(new URL(path, link), {
    method: 'POST', headers: { connection: 'close', 'x-pa-executor': '1', 'content-type': 'application/json', ...identity }, body: JSON.stringify(body),
  });
  const statusPath = (domain: string, operation: string, requestId: string) =>
    TRADE_REQUEST_STATUS_PATH + '?' + new URLSearchParams({ domain, operation, requestId });

  const input = { revision: 0, global: { paused: true } };
  const dexId = dexCommandFixtureId('settings', input);
  const command = { requestId: dexId, input };
  const dexStatus = statusPath('dex', 'settings', dexId);
  const uncertain = await post('/api/varlighter/' + DEX_COMMAND_PATH + 'settings', command);
  assert.equal(uncertain.status, 502);
  assert.deepEqual(await uncertain.json(), { version: 1, domain: 'dex', operation: 'settings', requestId: dexId, state: 'unknown' });
  assert.equal(submitted, 1);
  const found = await get(dexStatus);
  assert.equal(found.status, 200);
  assert.equal(found.headers.get('cache-control'), 'no-store');
  const answer = await found.json() as TradeRequestStatus;
  assert.equal(answer.state, 'accepted');
  if (answer.state === 'accepted') assert.equal(answer.receipt.reference.kind, 'settings-revision');
  assert.deepEqual(reads[0]?.query, [['operation', 'settings'], ['requestId', dexId]]);
  const session = executorSessionId(cookie.slice(cookie.indexOf('=') + 1));
  assert.equal(reads[0]?.tradeSubject, session);
  assert.deepEqual(await (await get(dexStatus, { cookie: other })).json(), {
    domain: 'dex', operation: 'settings', requestId: dexId, version: 1, state: 'unknown',
  });
  assert.notEqual(reads[1]?.tradeSubject, session);
  assert.equal(submitted, 1, '掉答后的查询不向 DEX 重发命令');

  const unwindId = randomUUID(), taskId = randomUUID(), acceptedAt = Date.now();
  const unwind = openUnwindStore(data);
  try {
    unwind.tx(() => unwind.saveCommand({ requestId: unwindId, kind: 'pause', digest: 'fixture-only',
      sessionDigest: commandDigest(session), taskId, acceptedAt, responseJson: '{}' }));
  } finally { unwind.close(); }
  const unwindStatus = statusPath('aster-gtx', 'pause', unwindId);
  assert.deepEqual(await (await get(unwindStatus)).json(), {
    domain: 'aster-gtx', operation: 'pause', requestId: unwindId, version: 1, state: 'accepted',
    receipt: { acceptedAt, reference: { kind: 'aster-unwind-task', id: taskId } }, result: { state: 'unavailable' },
  });
  for (const [path, identity] of [[unwindStatus, { cookie: other }], [statusPath('aster-gtx', 'resume', unwindId), { cookie }]] as const) {
    assert.equal((await (await get(path, identity)).json() as TradeRequestStatus).state, 'unknown');
  }
  const token = await (await post('/api/read-token/generate', { name: 'trade-wiring-readonly', scopes: ['public', 'system', 'portfolio'] })).json() as { token: string };
  const calls = reads.length;
  for (const path of [dexStatus, unwindStatus]) {
    assert.equal((await get(path, {})).status, 401);
    assert.equal((await get(path, { authorization: 'Bearer ' + token.token })).status, 403);
  }
  assert.equal(reads.length, calls, '只读令牌和未登录请求不会抵达 DEX');

  for (const [domain, operation] of [['options', 'task-start'], ['crossex', 'confirm'], ['ondo', 'start'], ['mev', 'deploy']] as const) {
    const id = randomUUID();
    const noop = await get(statusPath(domain, operation, id));
    const state = domain === 'mev' ? 'unknown' : 'unavailable';
    assert.equal(noop.status, domain === 'mev' ? 200 : 503, domain);
    assert.deepEqual(await noop.json(), { domain, operation, requestId: id, version: 1, state });
    const otherOperation = await get(statusPath(domain, 'unregistered-operation', id));
    assert.equal(otherOperation.status, 400, domain);
  }
  assert.equal((await get('/api/trade-requests/v0/status')).status, 404);
  assert.equal((await post(tradeRequestWritePath('/api/crossex/settings'), { requestId: randomUUID() })).status, 404);

  const dexClosed = once(dex.server, 'close');
  dex.close();
  await dexClosed;
  const offlineAnswer = await get(dexStatus);
  assert.equal(offlineAnswer.status, 503);
  assert.equal((await offlineAnswer.json() as TradeRequestStatus).state, 'unavailable');
});
