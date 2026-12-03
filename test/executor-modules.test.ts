import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import test from 'node:test';
import { createExecutorServer } from '../src/http.ts';
import { createMarketClient } from '../src/market/ipc.ts';
import { createMarketServer } from '../src/market/server.ts';
import { readFundingRankingSnapshot } from '../src/market/funding-ranking-client.ts';
import { createReadTokens } from '../src/read-token.ts';
import { runExecutor } from '../src/runtime.ts';
import { assembleExecutorModules, prepareObserverModules } from '../src/service/executor-modules.ts';
import { crossexSwitchBlockers } from '../src/service/crossex.ts';
import { guardModuleSwitch } from '../src/service/module-guard.ts';
import { moduleStates } from '../src/service/module-switch.ts';
import { optionsSwitchBlockers } from '../src/service/options.ts';
import { varScreenerHttp } from '../src/service/var-screener.ts';
import { ContractError } from '../src/contracts.ts';
import type { ShellView } from '../src/shell-view.ts';
import { createHarness } from './harness.ts';
import { fakeVarScreener } from './var-screener-fake.ts';

test('执行服务模块装配：期权或 CrossEx 启动失败时仍阻止关闭', () => {
  const modules = assembleExecutorModules({
    options: { busy: () => optionsSwitchBlockers({ running: () => undefined }) },
    crossex: { busy: () => crossexSwitchBlockers({ runtime: () => undefined }) },
  });
  const states = moduleStates({ options: {}, crossex: {} });
  assert.throws(() => guardModuleSwitch({ action: 'modules', modules: { options: false, crossex: false } }, states, modules.probes),
    error => error instanceof ContractError && error.status === 409 && error.code === 'module_busy'
      && /期权还没有启动成功.*CrossEx.*还没有启动成功/.test(error.message));
});

test('执行服务模块装配：拒绝未识别的停用检查键', () => {
  assert.throws(() => assembleExecutorModules({ option: { busy: () => [] } }), /停用检查对应未知模块：option/);
});

test('执行服务模块装配：拒绝重复的路由、HTTP 模块名与既有视图', () => {
  const http = varScreenerHttp(() => undefined);
  assert.throws(() => assembleExecutorModules({ first: { http }, second: { http: { ...http, key: 'another' } } }),
    /重复的模块路由：GET \/api\/var-screener/);
  assert.throws(() => assembleExecutorModules({ first: { http }, second: { http: { ...http, routes: [] } } }),
    /重复的 HTTP 模块：varScreener/);
  const goldoil = { market: () => ({}), state: () => ({}) };
  assert.throws(() => assembleExecutorModules({ first: { views: { goldoil } }, second: { views: { goldoil } } }),
    /重复的模块视图：goldoil/);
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
  const observers = prepareObserverModules({
    config: {}, dir: harness.dir, externalFunding: () => null,
    readFundingRanking: signal => readFundingRankingSnapshot(market, signal),
  });
  let enabled = true;
  let legacyRouteCalls = 0;
  const modules = assembleExecutorModules({
    ...observers.modules,
    competingRoute: { http: {
      key: 'competingRoute',
      enabled: () => true,
      routes: [{
        path: '/api/monitor/perpetual/quote',
        method: 'GET',
        handle: () => { legacyRouteCalls++; return { status: 200, body: { claimed: true } }; },
      }],
    } },
    monitor: {
      views: { monitor: {
        state: () => ({ markets: ['perpetual'] }),
        enabled: () => enabled,
        quote: () => null,
        candles: () => null,
        perpetual: () => ({ snapshot: () => ({ old: true }), summary: () => null, stream() {} }),
      } },
    },
  });
  const tokens = createReadTokens({ dir: harness.dir, log: () => {} });
  const token = tokens.generate({ name: '排行权限检查', scopes: ['public'] }).token;
  const server = createExecutorServer({ executor: harness.ex, accessToken: 'ranking-login', views: modules.views, readTokens: tokens, log: () => {} });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const ranking = '/api/monitor/perpetual/funding-ranking';
  try {
    assert.equal((await fetch(base + ranking)).status, 401);
    assert.equal((await fetch(base + ranking, { headers: { authorization: `Bearer ${token}` } })).status, 403);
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
    assert.equal((await fetch(base + ranking, { headers: { authorization: `Bearer ${token}` } })).status, 403);
    assert.equal(calls.length, 0, '被拒绝的请求不触发本机排行读取');
    const response = await get(ranking);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), snapshot);
    assert.deepEqual(calls, [{ operation: 'fundingRanking.snapshot', input: null }]);
    malformed = true;
    await unavailable();
    assert.equal(legacyRouteCalls, 0, '显式定义的合约价差接口仍归原 HTTP 路径');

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
    const modules = assembleExecutorModules(observers.modules);
    const run = runExecutor({
      executor: harness.ex, store: harness.store, dir: harness.dir, port: 0, passes: [],
      views: modules.views, background: modules.run, onStopping: modules.beginStop, startedMessage: '模块测试已启动',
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
      assert.equal((await get('/api/monitor/perpetual/funding-ranking')).status, 503, '未配置行情 IPC 时排行单独不可用');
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
