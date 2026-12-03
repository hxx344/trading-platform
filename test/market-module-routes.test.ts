import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { assetHttp, type AssetHttpViews } from '../src/asset/http.ts';
import { assetModule } from '../src/asset/module.ts';
import { IMPORT_MAX_BYTES } from '../src/asset/source-ledger.ts';
import { ContractError } from '../src/contracts.ts';
import { dexModule } from '../src/dex/executor-module.ts';
import { dexHttp } from '../src/dex/http.ts';
import { DexOutcomeUnknown } from '../src/dex/ipc.ts';
import { fundingBookHttp } from '../src/fundingbook/http.ts';
import { fundingBookModule } from '../src/fundingbook/module.ts';
import type { FundingRankingSnapshot } from '../src/market/funding-ranking-client.ts';
import { mevHttp } from '../src/mev/http.ts';
import { mevModule } from '../src/mev/module.ts';
import { registerModuleHttp, type ModuleJsonReply, type ModuleRequest, type RegisteredModuleHttp } from '../src/module-routes.ts';
import { monitorHttp, type MonitorHttpViews } from '../src/monitor/http.ts';
import { monitorModules } from '../src/monitor/module.ts';
import { DEX_TOKEN_TICK_MS } from '../src/service/dex.ts';
import { declareExecutorModule } from '../src/executor-module.ts';
import { assembleExecutorModules } from '../src/service/executor-modules.ts';
import { fundingRankingHttp } from '../src/service/funding-ranking.ts';
import { closeMonitor, openMonitor } from '../src/service/monitor.ts';

function exchange(http: RegisteredModuleHttp, method: string, path: string, extras: Partial<Pick<ModuleRequest, 'readJson' | 'signal'>> = {}, readToken = false) {
  const url = new URL(path, 'http://localhost');
  const route = http.match(method, url.pathname);
  assert.ok(route, `${method} ${path}`);
  let guard: (() => ModuleJsonReply | undefined) | undefined;
  const request: ModuleRequest = {
    method, url, params: route.params, signal: new AbortController().signal, readJson: async () => ({}),
    guardReply: check => { guard = check; },
    ...(readToken ? { access: 'read-token' } : { access: 'session', sessionId: 'fixture' }), ...extras,
  };
  return { reply: Promise.resolve().then(() => route.handle(request)), guard: () => guard?.() };
}

test('监控静态模块保留禁用、会话 SSE、405 与在途读取版本门槛', async () => {
  let revision = 1, enabled = true;
  const monitor: MonitorHttpViews = {
    state: () => ({ markets: ['perpetual'], controls: { perpetual: { revision, enabled } } }),
    enabled: () => enabled,
    quote: () => null, candles: () => null,
    perpetual: () => ({ summary: () => ({}), snapshot: () => ({}), streamSse() {}, marketMetrics: async body => body }),
  };
  const modules = registerModuleHttp([monitorHttp(monitor), fundingRankingHttp(undefined, monitor)]);
  const stream = await exchange(modules, 'GET', '/api/monitor/perpetual/stream').reply;
  assert.equal(stream.kind, 'sse');
  assert.deepEqual(await exchange(modules, 'POST', '/api/monitor/perpetual/alerts').reply,
    { status: 405, body: { code: 'method', message: '不支持的操作' } });
  const displayBody = { a: 'a', b: 'b' };
  const pending = exchange(modules, 'POST', '/api/monitor/perpetual/metrics', {
    async readJson() { revision++; return displayBody; },
  });
  assert.deepEqual(await pending.reply, { status: 200, body: displayBody });
  assert.equal(pending.guard()?.status, 409);
  assert.equal(await exchange(modules, 'GET', '/api/monitor/perpetual/funding-ranking').reply.catch(error => error.status), 503);
  enabled = false;
  for (const path of ['/api/monitor/perpetual/stream', '/api/monitor/perpetual/funding-ranking']) {
    const reply = await exchange(modules, 'GET', path).reply;
    assert.ok(!reply.kind && reply.status === 423);
  }
});

test('资产导入、资金费组合和 MEV 保留原解析边界与业务错误', async () => {
  const asset = { importSource: async (body: unknown) => body } as AssetHttpViews;
  const modules = registerModuleHttp([
    assetHttp(asset),
    fundingBookHttp({
      state: () => ({ enabled: false }), settings: () => ({}), plan: () => ({}), reset: () => ({}), round: id => id,
      failure: () => assert.fail('JSON 层的拒绝由 HTTP 宿主应答'),
    }),
    mevHttp({
      state: () => ({}), settings: () => ({}), start: async () => ({}), stop: () => assert.fail('未读完正文不能停止'),
      tokens: async () => ({}), setup: async () => ({}), deploy: async () => ({}), reset: () => ({}), rpc: () => ({}),
      failure: () => assert.fail('JSON 层的拒绝由 HTTP 宿主应答'),
    }),
  ]);
  const imported = { apply: false };
  assert.deepEqual(await exchange(modules, 'POST', '/api/asset/import', {
    async readJson(limit) {
      assert.deepEqual(limit, { maxBytes: IMPORT_MAX_BYTES, tooLarge: '导入文件不能超过 5 MB' });
      return imported;
    },
  }).reply, { status: 200, body: imported });
  assert.deepEqual(await exchange(modules, 'GET', '/api/fundingbook/state').reply, { status: 200, body: { enabled: false } });
  const invalidBody = new ContractError(400, 'invalid_json', '请求格式错误');
  for (const path of ['/api/mev/live/stop', '/api/fundingbook/plan']) {
    await assert.rejects(exchange(modules, 'POST', path, { readJson: async () => { throw invalidBody; } }).reply,
      error => error === invalidBody);
  }
});

test('DEX HTTP 转发保留只读调用限制与设置限额，已发出时让宿主断开连接', async () => {
  const module = registerModuleHttp([dexHttp({
    async page(request) {
      if (request.method === 'POST') throw new DexOutcomeUnknown('替身断开');
      return { status: 200, body: request };
    },
  })]);
  assert.deepEqual(await exchange(module, 'GET', '/api/varlighter/state', {}, true).reply,
    { status: 200, body: { method: 'GET', path: 'state', query: [], noFetch: true } });
  assert.deepEqual(await exchange(module, 'POST', '/api/varlighter/settings', {
    async readJson(limit) { assert.deepEqual(limit, { maxBytes: 64 * 1024 }); return {}; },
  }).reply, { kind: 'disconnect' });
});

test('未配置的模块保留旧入口，监控清单按同一个修订号切换排行与页面范围', async t => {
  let reads = 0;
  const snapshot: FundingRankingSnapshot = {
    schemaVersion: 1, status: 'connecting', generatedAt: 1,
    coverage: { venues: 0, onlineVenues: 0, contracts: 0, eligible: 0, missing: 0, stale: 0 }, rows: [],
  };
  const readFundingRanking = async () => { reads++; return snapshot; };
  const ranking = '/api/monitor/perpetual/funding-ranking';
  const monitorDeclaration = {
    http: { key: 'monitor', fallbackOnly: true }, configKey: 'monitor', switchKey: 'monitor', shell: 'monitor',
  } as const;
  const disabled = assembleExecutorModules({
    monitor: declareExecutorModule('executor', monitorDeclaration, monitorModules(null, readFundingRanking).monitor),
    asset: declareExecutorModule('executor', { http: 'asset', configKey: 'asset', switchKey: 'asset', shell: 'asset' }, assetModule(null)),
    dex: declareExecutorModule('executor', { http: 'varlighter', configKey: 'varLighter', shell: 'varlighter' }, dexModule(undefined)),
  });
  assert.deepEqual(disabled.shell(), { modules: { asset: false, varlighter: false }, monitor: null });
  assert.deepEqual(await exchange(disabled.http, 'GET', ranking).reply, { status: 404, body: { code: 'not_found', message: '不存在' } });
  assert.deepEqual(await exchange(disabled.http, 'GET', '/api/asset/state').reply,
    { status: 404, body: { code: 'not_found', message: '本服务没有配置资产账本' } });
  assert.deepEqual(await exchange(disabled.http, 'GET', '/api/varlighter/state').reply,
    { status: 404, body: { code: 'not_found', message: '本服务没有开启 Var/Lighter 价差模块' } });
  assert.equal(reads, 0);

  const dir = mkdtempSync(join(tmpdir(), 'tp-market-manifest-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const monitor = openMonitor({ perpetual: {} }, dir, {
    fetchImpl: async () => assert.fail('静态装配不发出外部请求'),
    log() {}, env: {},
  });
  try {
    const modules = monitorModules(monitor, readFundingRanking);
    const bound = assembleExecutorModules({
      monitor: declareExecutorModule('executor', { ...monitorDeclaration, run: 'required', beginStop: 'required' }, modules.monitor),
      fundingRanking: declareExecutorModule('executor', { http: 'fundingRanking' }, modules.fundingRanking),
    });
    assert.deepEqual(bound.shell().monitor, { perpetual: { enabled: true, revision: 0 } });
    const beforePause = exchange(bound.http, 'GET', ranking);
    assert.deepEqual(await beforePause.reply, { status: 200, body: snapshot });
    assert.equal(beforePause.guard(), undefined);
    monitor.control.update('perpetual', { enabled: false, revision: 0 });
    assert.deepEqual(bound.shell().monitor, { perpetual: { enabled: false, revision: 1 } });
    const paused = await exchange(bound.http, 'GET', ranking).reply;
    assert.ok(!paused.kind && paused.status === 423);
    assert.equal(beforePause.guard()?.status, 423);
    assert.equal(reads, 1);
    monitor.control.update('perpetual', { enabled: true, revision: 1 });
    assert.deepEqual(bound.shell().monitor, { perpetual: { enabled: true, revision: 2 } });
    assert.equal(beforePause.guard()?.status, 409);
    assert.deepEqual(await exchange(bound.http, 'GET', ranking).reply, { status: 200, body: snapshot });
    assert.equal(reads, 2);
  } finally { closeMonitor(monitor); }
});

test('业务清单同时暴露原页面与后台生命周期，DEX 在巡检循环退出后释放连接', { timeout: 5_000 }, async () => {
  const calls: string[] = [];
  let stopped = false;
  let reachedPause!: () => void;
  const paused = new Promise<void>(resolve => { reachedPause = resolve; });
  let finishPause!: () => void;
  const waiting = new Promise<void>(resolve => { finishPause = resolve; });
  const context = {
    stopped: () => stopped,
    pause(ms: number) {
      assert.equal(ms, DEX_TOKEN_TICK_MS);
      reachedPause();
      return waiting;
    },
    notReady: () => null,
  };
  const bound = assembleExecutorModules({
    dex: declareExecutorModule('executor', { http: 'varlighter', configKey: 'varLighter', shell: 'varlighter', run: 'required' }, dexModule({
      forward: { page: async () => ({ status: 200, body: { ok: true } }) },
      async tick() { calls.push('DEX 续租'); },
      close() { calls.push('DEX 关连接'); },
    })),
    mev: declareExecutorModule('executor', { http: 'mev', configKey: 'mev', shell: 'mev', run: 'required', beginStop: 'required' }, mevModule({
      views: {
        state: () => ({}), start: async () => ({}), settings: () => ({}), stop: () => ({}),
        tokens: async () => ({}), setup: async () => ({}), deploy: async () => ({}), reset: () => ({}), rpc: () => ({}),
        failure: () => assert.fail('没有 MEV 请求'),
      },
      async loop(received) { assert.equal(received, context); calls.push('MEV 循环'); },
      shutdown() { calls.push('MEV 停机'); },
    })),
    fundingbook: declareExecutorModule('executor', { http: 'fundingbook', shell: 'fundingbook', run: 'required', beginStop: 'required' }, fundingBookModule({
      views: {
        state: () => ({ enabled: false }), settings: () => ({}), plan: () => ({}), reset: () => ({}), round: () => null,
        failure: () => assert.fail('未产生资金费组合错误'),
      },
      async loop(received) { assert.equal(received, context); calls.push('资金费组合循环'); },
      shutdown() { calls.push('资金费组合停机'); },
    })),
  });
  assert.deepEqual(bound.shell().modules, { varlighter: true, mev: true, fundingbook: true });
  assert.deepEqual(await exchange(bound.http, 'GET', '/api/fundingbook/state').reply, { status: 200, body: { enabled: false } });
  const running = bound.run(context);
  await paused;
  assert.deepEqual(calls, ['DEX 续租', 'MEV 循环', '资金费组合循环']);
  stopped = true;
  bound.beginStop();
  finishPause();
  await Promise.all(running);
  assert.deepEqual(calls.slice(3), ['MEV 停机', '资金费组合停机', 'DEX 关连接']);
});
