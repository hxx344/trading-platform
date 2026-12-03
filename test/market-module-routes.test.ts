import assert from 'node:assert/strict';
import test from 'node:test';
import { assetHttp, type AssetHttpViews } from '../src/asset/http.ts';
import { IMPORT_MAX_BYTES } from '../src/asset/source-ledger.ts';
import { ContractError } from '../src/contracts.ts';
import { dexHttp } from '../src/dex/http.ts';
import { DexOutcomeUnknown } from '../src/dex/ipc.ts';
import { fundingBookHttp } from '../src/fundingbook/http.ts';
import { mevHttp } from '../src/mev/http.ts';
import type { ModuleHttp, ModuleJsonReply, ModuleRequest } from '../src/module-routes.ts';
import { monitorHttp, type MonitorHttpViews } from '../src/monitor/http.ts';
import { fundingRankingHttp } from '../src/service/funding-ranking.ts';
import { registerModuleHttp } from '../src/service/module-routes.ts';

function exchange(modules: ModuleHttp[], method: string, path: string, extras: Partial<Pick<ModuleRequest, 'readJson' | 'signal'>> = {}, readToken = false) {
  const url = new URL(path, 'http://localhost');
  const route = registerModuleHttp(modules).match(method, url.pathname);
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
  const modules = [monitorHttp(monitor), fundingRankingHttp(undefined, monitor)];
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
  const modules = [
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
  ];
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
  const module = dexHttp({
    async page(request) {
      if (request.method === 'POST') throw new DexOutcomeUnknown('替身断开');
      return { status: 200, body: request };
    },
  });
  assert.deepEqual(await exchange([module], 'GET', '/api/varlighter/state', {}, true).reply,
    { status: 200, body: { method: 'GET', path: 'state', query: [], noFetch: true } });
  assert.deepEqual(await exchange([module], 'POST', '/api/varlighter/settings', {
    async readJson(limit) { assert.deepEqual(limit, { maxBytes: 64 * 1024 }); return {}; },
  }).reply, { kind: 'disconnect' });
});
