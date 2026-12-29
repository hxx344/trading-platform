import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { test } from 'node:test';
import type { AddressInfo } from 'node:net';
import { gunzipSync, gzipSync } from 'node:zlib';
import { createExecutorServer } from './executor-http-fixture.ts';
import { CONTROL_HEADER, EXECUTION_HEADER, LEGACY_UPDATE_HEADER } from '../src/http-public.ts';
import { registerModuleHttp } from '../src/module-routes.ts';
import { isDisplayRead, MAX_VIEW_LENGTH, READ_BASE, READ_CACHE, READ_VERSION, ReadViewCache, restoreView, versionLength } from '../src/read-view.ts';
import { isImmutableView, markImmutableView, readViewReply } from '../src/read-view-server.ts';
import { createPerpetualMonitor, PERPETUAL_SNAPSHOT_CACHE_TTL_MS } from '../src/monitor/perpetual.ts';
import type { FeedEvent } from '../src/monitor/perpetual-feed.ts';
import { PERPETUAL_STALE_MS } from '../src/vendor/perpetual-stream.mjs';
import { classifyAlphaHolderBuckets, evaluateAlphaControlToken } from '../src/token-regime/alpha-control-rules.ts';
import { createTokenRegimeClients } from '../src/token-regime/clients.ts';
import { createTokenRegimeFeed } from '../src/token-regime/feed.ts';
import { tokenRegimeHttp } from '../src/token-regime/http.ts';
import { createTokenRegimeStore } from '../src/token-regime/store.ts';
import { api, ApiError } from '../web/src/api.ts';
import { createHarness } from './harness.ts';

const records = Array.from({ length: 200 }, (_, id) => ({ id, price: String(300 + id), text: '关联成交📈', time: 1_800_000_000_000 + id }));

test('成交有新增、删除、同时间修订，元数据更新后仅传差异，并精确还原顺序和数值', () => {
  const cache = new ReadViewCache();
  const first = { generatedAt: 1, fills: records, proof: { complete: true } };
  const initial = readViewReply(cache, 'account', '1', first);
  const next = { generatedAt: 2, fills: [{ ...records[0], id: 400 }, ...records.slice(2, 90), { ...records[90], price: '123.4500' }, ...records.slice(91)], proof: { complete: false } };
  const updated = readViewReply(cache, 'account', initial.headers[READ_VERSION], next);
  const version = updated.headers[READ_VERSION];
  assert.equal(updated.headers[READ_BASE], initial.headers[READ_VERSION]);
  assert.equal(restoreView(initial.text, JSON.parse(updated.text), versionLength(version)), JSON.stringify(next));
  assert.ok(Buffer.byteLength(updated.text) < Buffer.byteLength(initial.text) / 10);
  assert.deepEqual(readViewReply(cache, 'account', version, next), { status: 204, text: '', headers: { [READ_VERSION]: version } });
  assert.equal(readViewReply(cache, 'other-query', version, first).text, initial.text);
  assert.equal(readViewReply(cache, 'account', version, { fills: [], permission: 'denied' }).text, '{"fills":[],"permission":"denied"}');
  assert.throws(() => restoreView('x', [[0, 2]], 2), /区间/);
  assert.throws(() => restoreView('x', [[0, 1], [0, 1]], 1), /长度/);
  const large = { value: 'x'.repeat(MAX_VIEW_LENGTH) };
  assert.deepEqual(readViewReply(cache, 'account', version, large).headers, {});
  assert.equal(cache.get('account'), undefined);
});

test('展示资料的版本协商仅适用于列出的读取，执行盘口、在途单、预览与写入实时查询', () => {
  for (const path of ['/api/asset/positions', '/api/asset/fills', '/api/asset/cash-flows', '/api/oil/pnl', '/api/options/performance', '/api/options/iv',
    '/api/monitor/hynix/quote', '/api/monitor/oil/exchanges/bybit/funding-history',
    '/api/logs/problems', '/api/news', '/api/news/moves', '/api/apyx', '/api/apyx/history', '/api/cap-yt', '/api/cap-yt/history',
    '/api/token-regime/state', '/api/token-regime/detail', '/api/token-regime/alpha-control',
    '/api/funding-arb/state', '/api/funding-arb/detail', '/api/funding-arb/multi-leg',
    '/api/metrics/history', '/api/metrics/runtime',
    '/api/analytics/overview', '/api/analytics/attribution', '/api/analytics/execution',
    '/api/varlighter/arb/history', '/api/varlighter/scalp/telemetry', '/api/varlighter/scalp/profit',
    '/api/fundingbook/state', '/api/fundingbook/round',
    '/api/native-spread/symbols', '/api/ticker-tape']) {
    assert.ok(isDisplayRead('GET', path), path);
    assert.equal(isDisplayRead('POST', path), false, path);
  }
  for (const path of ['/api/oil/state', '/api/oil/market', '/api/hynix/state', '/api/hynix/market', '/api/goldoil/state', '/api/goldoil/market',
    '/api/state', '/api/jobs/1',
    // The retired ASTER pairs' reads (docs/pair-removal.md).
    '/api/transfer-pairs/oil/balances', '/api/transfer-pairs/oil/history', '/api/adl/pairs/gold/incidents',
    '/api/options/state', '/api/options/market', '/api/options/preview', '/api/options/rfq',
    '/api/monitor/oil/exchanges/variational/session', '/api/read-token',
    '/api/varlighter/symbol', '/api/varlighter/readiness', '/api/varlighter/entropy-cost', '/api/feishu-alerts',
    '/api/varlighter/state', '/api/varlighter/live', '/api/varlighter/scalp', '/api/varlighter/accounts',
    '/api/varlighter/order-bench', '/api/varlighter/order-bench/run',
    '/api/mev/state',
    '/api/apyx/exec/state', '/api/apyx/exec/history',
    '/api/native-spread/state', '/api/native-spread/details', '/api/native-spread/var-session', '/api/native-spread/hl-account',
    '/api/native-spread/aster-account', '/api/native-spread/bitget-account',
    '/api/native-spread/gate-account', '/api/native-spread/lighter-account', '/api/native-spread/rh-lighter-account', '/api/native-spread/hl-xyz-account',
    '/api/analytics/external-arb', '/api/analytics/external-arb/wallets', '/api/analytics/external-arb/wallets/update',
    '/api/analytics/external-arb/wallets/delete', '/api/analytics/external-arb/sync', '/api/analytics/export',
    '/api/monitor/perpetual/chain-arb', '/api/monitor/perpetual/chain-arb-scan', '/api/monitor/perpetual/chain-arb-background']) {
    assert.equal(isDisplayRead('GET', path), false, path);
    assert.equal(isDisplayRead('POST', path), false, path);
  }
  for (const path of ['/api/monitor/perpetual/depth', '/api/monitor/perpetual/exit', '/api/confirm', '/api/monitor/perpetual/paper', '/api/apyx/refresh', '/api/cap-yt/refresh', '/api/token-regime/refresh', '/api/token-regime/alpha-control/refresh', '/api/funding-arb/refresh', '/api/funding-arb/watchlist/save', '/api/funding-arb/watchlist/delete', '/api/funding-arb/alerts/config', '/api/funding-arb/alerts/test']) {
    assert.equal(isDisplayRead('POST', path), false, path);
  }
});

test('真实 HTTP 页面读取先核对鉴权与监控状态，按查询参数和 POST 请求体分别协商', async t => {
  const harness = createHarness();
  let reads = 0, bodyReads = 0, enabled = true, revision = 0;
  let reading: (() => void) | undefined, gate: Promise<void> | undefined;
  const server = createExecutorServer({ executor: harness.ex, accessToken: 'read-view-test-token', views: {
    logs: (_filter, before) => { reads++; return { before, items: records }; },
    monitor: { state: () => ({ markets: ['perpetual'], controls: { perpetual: { enabled, revision } } }), enabled: () => enabled, candles: () => null, quote: () => null,
      perpetual: () => ({ snapshot: () => ({}), summary: () => ({}), marketMetrics: async pairs => { bodyReads++; reading?.(); await gate; return { pairs, items: records }; } }) },
  } });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await new Promise<void>(resolve => server.close(() => resolve())); harness.dispose(); });
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const login = await fetch(base + '/login?token=read-view-test-token', { redirect: 'manual' });
  const cookie = login.headers.get('set-cookie')!.split(';')[0];
  const get = (query: string, known: string) => fetch(base + '/api/logs' + query, { headers: { cookie, [READ_CACHE]: known } });
  const full = await get('', '1'), known = full.headers.get(READ_VERSION)!;
  assert.deepEqual((await full.json() as { items: unknown }).items, records);
  const same = await get('', known);
  assert.equal(same.status, 204);
  assert.equal(await same.text(), '');
  assert.equal(same.headers.get('cache-control'), 'no-store');
  const page = await get('?before=123', known);
  assert.equal(page.headers.get(READ_BASE), null);
  assert.equal((await page.json() as { before: number }).before, 123);
  const oldClient = await fetch(base + '/api/logs', { headers: { cookie } });
  assert.equal(oldClient.headers.get(READ_VERSION), null);
  assert.deepEqual((await oldClient.json() as { items: unknown }).items, records);
  const denied = await fetch(base + '/api/logs', { headers: { [READ_CACHE]: known } });
  assert.equal(denied.status, 401);
  assert.equal(denied.headers.get(READ_VERSION), null);
  assert.equal(reads, 4);
  const post = (pair: string, version: string) => fetch(base + '/api/monitor/perpetual/metrics', { method: 'POST',
    headers: { cookie, 'content-type': 'application/json', 'x-pa-executor': '1', [READ_CACHE]: version }, body: JSON.stringify({ pair }) });
  const first = await post('BTC', '1'), metric = first.headers.get(READ_VERSION)!;
  assert.equal((await post('BTC', metric)).status, 204);
  const eth = await post('ETH', metric);
  assert.equal(eth.headers.get(READ_BASE), null);
  assert.deepEqual((await eth.json() as { pairs: unknown }).pairs, { pair: 'ETH' });
  enabled = false;
  assert.equal((await post('BTC', metric)).status, 423);
  assert.equal(bodyReads, 3);
  for (const reopen of [false, true]) {
    enabled = true; revision++;
    const started = new Promise<void>(resolve => { reading = resolve; });
    let release!: () => void;
    gate = new Promise<void>(resolve => { release = resolve; });
    const pending = post('BTC', metric);
    await started;
    enabled = false; revision++;
    if (reopen) { enabled = true; revision++; }
    release();
    const obsolete = await pending;
    assert.equal(obsolete.status, reopen ? 409 : 423);
    assert.equal(obsolete.headers.get(READ_VERSION), null);
  }
});

test('页面先核对私有结果，损坏增量只补读一次，权限变化使迟到的旧读取作废', async t => {
  const server = new ReadViewCache(), sent: string[] = [];
  const path = '/api/asset/fills?market=oil';
  let body: unknown = { generatedAt: 1, fills: records }, denied = 0, broken = false;
  let pause: Promise<void> | undefined;
  t.mock.method(globalThis, 'fetch', async (url: unknown, init: RequestInit) => {
    if (url !== path) return Response.json({ ok: true });
    const known = new Headers(init.headers).get(READ_CACHE)!;
    sent.push(known);
    if (denied) return Response.json({ code: 'forbidden' }, { status: denied });
    const answer = readViewReply(server, path, known, body);
    if (pause) { const gate = pause; pause = undefined; await gate; }
    return new Response(answer.status === 204 ? null : broken && answer.headers[READ_BASE] ? '[[-1,30]]' : answer.text,
      { status: answer.status, headers: answer.headers });
  });
  assert.deepEqual(await api(path), body);
  assert.deepEqual(await api(path), body);
  assert.equal(sent[0], '1');
  assert.ok(versionLength(sent[1]) > 0);
  body = { generatedAt: 2, fills: records.slice(1) };
  broken = true;
  assert.deepEqual(await api(path), body);
  assert.equal(sent.length, 4);
  assert.equal(sent[3], '1');
  let release!: () => void;
  pause = new Promise<void>(resolve => { release = resolve; });
  const late = api(path);
  denied = 403;
  await assert.rejects(api(path), (error: unknown) => error instanceof ApiError && error.status === 403);
  release();
  await assert.rejects(late, /重新读取/);
  denied = 0;
  body = { generatedAt: 3, fills: [] };
  assert.deepEqual(await api(path), body);
  assert.equal(sent.at(-1), '1');
  await api('/api/asset/sync', { body: {} });
  assert.deepEqual(await api(path), body);
  assert.ok(versionLength(sent.at(-1)!) > 0, '例行估值同步后继续复用成交基准');
  await api('/api/asset/connections/delete', { body: {} });
  assert.deepEqual(await api(path), body);
  assert.equal(sent.at(-1), '1', '更换账户范围清除私有基准');
});

test('相同长度的错误金额和不匹配的完整版本都不会进入缓存，普通 HTTP 也核对摘要', async t => {
  // WebCrypto is unavailable on plain HTTP at a LAN address.
  const crypto = Object.getOwnPropertyDescriptor(globalThis, 'crypto')!;
  Object.defineProperty(globalThis, 'crypto', { configurable: true, value: undefined });
  t.after(() => Object.defineProperty(globalThis, 'crypto', crypto));
  const path = '/api/options/performance', server = new ReadViewCache();
  const sent: string[] = [];
  let amount = '10', corruptFull = false;
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    const known = new Headers(init.headers).get(READ_CACHE)!;
    sent.push(known);
    const answer = readViewReply(server, path, known, { amount, items: records });
    const text = answer.headers[READ_BASE] ? JSON.stringify(JSON.parse(answer.text).map((part: unknown) => typeof part === 'string' ? part.replace('2', '9') : part))
      : corruptFull ? answer.text.replace('"20"', '"90"') : answer.text;
    return new Response(answer.status === 204 ? null : text, { status: answer.status, headers: answer.headers });
  });
  assert.equal((await api<{ amount: string }>(path)).amount, '10');
  amount = '20';
  assert.equal((await api<{ amount: string }>(path)).amount, '20');
  assert.equal(sent.length, 3, '增量合法但内容不匹配时完整重读');
  assert.equal(sent.at(-1), '1');
  assert.equal((await api<{ amount: string }>(path)).amount, '20');
  const otherPage = path + '?currency=USD';
  corruptFull = true;
  const before = sent.length;
  await assert.rejects(api(otherPage), /响应无法解析/);
  assert.deepEqual(sent.slice(before), ['1', '1'], '损坏的完整应答仅重试一次');
  corruptFull = false;
  assert.equal((await api<{ amount: string }>(otherPage)).amount, '20');
  assert.equal(sent.at(-1), '1');

  // 普通 HTTP 下读请求被中断或返回网络错时，并行预加载不应产生未捕获 rejection。
  const unhandled: unknown[] = [];
  const onUnhandled = (err: unknown) => unhandled.push(err);
  process.on('unhandledRejection', onUnhandled);
  try {
    const controller = new AbortController();
    t.mock.method(globalThis, 'fetch', async () => {
      controller.abort();
      throw new DOMException('Aborted', 'AbortError');
    });
    await assert.rejects(api('/api/var-screener', { signal: controller.signal }));
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(unhandled.length, 0, '并行预加载 ethers/crypto 不得泄漏未捕获 rejection');
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('首次进入资产页可在慢同步完成前读取保存的账本与历史', async t => {
  let finish!: () => void, release!: () => void;
  const sync = new Promise<void>(resolve => { finish = resolve; });
  const saved = new Promise<void>(resolve => { release = resolve; });
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url === '/api/asset/sync') { await sync; return Response.json({ ok: true }); }
    await saved; return Response.json({ source: url });
  });
  const ledger = api('/api/asset/ledger'), history = api('/api/asset/history');
  const background = api('/api/asset/sync', { body: {} });
  try {
    release();
    assert.deepEqual(await Promise.all([ledger, history]), [{ source: '/api/asset/ledger' }, { source: '/api/asset/history' }]);
  } finally { finish(); await background; }
});

function gate() {
  let open!: () => void;
  const wait = new Promise<void>(resolve => { open = resolve; });
  return { wait, open };
}

test('估值同步完成或切页取消时，受影响的展示读在原时限内重新核对，行情读继续', async t => {
  for (const cancelled of [false, true]) await t.test(cancelled ? '切出资产页' : '同步完成', async t => {
    const reads = ['/api/asset/positions', '/api/asset/fills?market=hynix', '/api/asset/ledger', '/api/monitor/hynix/quote'];
    const oldReads = gate(), finishSync = gate();
    const signals = new Map<string, AbortSignal[]>();
    t.mock.method(globalThis, 'fetch', async (path: string, init: RequestInit) => {
      if (path === '/api/asset/sync') { await finishSync.wait; init.signal!.throwIfAborted(); return Response.json({}); }
      const attempts = signals.get(path) ?? [];
      signals.set(path, attempts);
      attempts.push(init.signal!);
      const observed = attempts.length;
      if (observed === 1) await oldReads.wait;
      return Response.json({ observed });
    });
    const controller = new AbortController();
    const sync = api('/api/asset/sync', { body: {}, signal: controller.signal });
    const results = reads.map(path => api<{ observed: number }>(path));
    if (cancelled) controller.abort();
    finishSync.open();
    if (cancelled) await assert.rejects(sync, { name: 'AbortError' });
    else await sync;
    oldReads.open();
    assert.deepEqual((await Promise.all(results)).map(view => view.observed), [2, 2, 2, 1]);
    for (const path of reads.slice(0, 3)) {
      const attempts = signals.get(path)!;
      assert.equal(attempts.length, 2);
      assert.equal(attempts[0], attempts[1]);
    }
  });
});

test('补读再次遇到写入时有界退出，拒绝访问、换账户或页面中止时不重放迟到应答', async t => {
  const path = '/api/asset/positions';
  for (const event of ['write', 'denied', 'account', 'abort'] as const) await t.test(event, async t => {
    const oldRead = gate(), retryStarted = gate(), finishRetry = gate();
    const controller = new AbortController();
    let reads = 0;
    t.mock.method(globalThis, 'fetch', async (url: string) => {
      if (url !== path) return Response.json({});
      reads++;
      if (reads === 1) { await oldRead.wait; return Response.json({ owner: 'previous' }); }
      retryStarted.open();
      await finishRetry.wait;
      return event === 'denied' ? Response.json({ code: 'forbidden' }, { status: 403 }) : Response.json({ owner: 'current' });
    });
    const result = api(path, { signal: controller.signal });
    await api('/api/asset/sync', { body: {} });
    oldRead.open();
    await Promise.race([retryStarted.wait, result.then(() => assert.fail('过时应答应触发补读'))]);
    if (event === 'write') await api('/api/asset/sync', { body: {} });
    if (event === 'account') await api('/api/asset/connections/delete', { body: {} });
    if (event === 'abort') controller.abort();
    finishRetry.open();
    if (event === 'denied') await assert.rejects(result, (error: unknown) => error instanceof ApiError && error.status === 403);
    else if (event === 'abort') await assert.rejects(result, { name: 'AbortError' });
    else await assert.rejects(result, event === 'write' ? /持续更新/ : /重新读取/);
    assert.equal(reads, 2);
  });
});

test('旧正文解码时发生写入，补读得到服务端新值；随后换账户直接撤销待补读', async t => {
  for (const changeAccount of [false, true]) await t.test(changeAccount ? '更换账户' : '保持账户', async t => {
    const decoding = gate(), finishBody = gate();
    let reads = 0;
    t.mock.method(globalThis, 'fetch', async (path: string) => {
      if (path !== '/api/asset/history') return Response.json({});
      if (++reads > 1) return Response.json({ amount: 2 });
      const response = Response.json({ amount: 1 });
      t.mock.method(response, 'text', async () => { decoding.open(); await finishBody.wait; return '{"amount":1}'; });
      return response;
    });
    const result = api('/api/asset/history');
    await decoding.wait;
    await api('/api/asset/sync', { body: {} });
    if (changeAccount) await api('/api/asset/connections/delete', { body: {} });
    finishBody.open();
    if (changeAccount) await assert.rejects(result, /重新读取/);
    else assert.deepEqual(await result, { amount: 2 });
    assert.equal(reads, changeAccount ? 1 : 2);
  });
});

test('同范围写入之后迟到的短时失败可重读，拒权或范围变更直接交付服务端状态', async t => {
  for (const status of [503, 401, 403, 404, 409, 423]) await t.test(String(status), async t => {
    const oldRead = gate();
    let reads = 0;
    t.mock.method(globalThis, 'fetch', async (path: string) => {
      if (path !== '/api/asset/positions') return Response.json({});
      if (++reads > 1) return Response.json({ fresh: true });
      await oldRead.wait;
      return Response.json({ message: '上一轮应答' }, { status });
    });
    const result = api('/api/asset/positions');
    await api('/api/asset/sync', { body: {} });
    oldRead.open();
    if (status === 503) assert.deepEqual(await result, { fresh: true });
    else await assert.rejects(result, (error: unknown) => error instanceof ApiError && error.status === status);
    assert.equal(reads, status === 503 ? 2 : 1);
  });
});

test('原表预览允许账本历史继续读取，确认导入撤销旧账本的应答', async t => {
  const path = '/api/asset/history';
  for (const apply of [false, true]) await t.test(apply ? '确认导入' : '只读预览', async t => {
    const oldRead = gate();
    let reads = 0;
    t.mock.method(globalThis, 'fetch', async (url: string) => {
      if (url !== path) return Response.json({ preview: !apply });
      reads++; await oldRead.wait;
      return Response.json({ owner: 'old' });
    });
    const read = api(path);
    await api('/api/asset/import', { body: { source: {}, apply } });
    oldRead.open();
    if (apply) await assert.rejects(read, /重新读取/);
    else assert.deepEqual(await read, { owner: 'old' });
    assert.equal(reads, 1);
  });
});

test('一次性原表预览的坏正文和超时提示重选文件，确认导入超时保留结果未知', async t => {
  const path = '/api/asset/import';
  const mock = t.mock.method(globalThis, 'fetch', async () => new Response(''));
  await assert.rejects(api(path, { body: { apply: false } }), /重新选择文件/);
  mock.mock.mockImplementation((_url: unknown, init: RequestInit = {}) => new Promise<Response>((_, reject) => {
    const signal = init.signal;
    assert.ok(signal);
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  }));
  await assert.rejects(api(path, { body: { apply: false }, timeoutMs: 5 }), /预览超时，请重新选择文件/);
  await assert.rejects(api(path, { body: { apply: true }, timeoutMs: 5 }), /结果未知/);
});

test('Var 自动续期写入（session/refresh）会作废同范围原油展示读取的在途与已缓存版本', async t => {
  const quotePath = '/api/monitor/oil/exchanges/variational';
  const server = new ReadViewCache(), sent: string[] = [];
  const oldRead = gate();
  let reads = 0, stallThirdRead = false;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url !== quotePath) return Response.json({ rotated: true });
    const known = new Headers(init.headers).get(READ_CACHE)!;
    sent.push(known);
    reads++;
    if (stallThirdRead) {
      stallThirdRead = false;
      await oldRead.wait;
    }
    const answer = readViewReply(server, quotePath, known, { step: reads <= 2 ? 1 : 2 });
    return new Response(answer.status === 204 ? null : answer.text, { status: answer.status, headers: answer.headers });
  });
  await api(quotePath);
  await api(quotePath);
  assert.equal(sent[0], '1');
  assert.ok(versionLength(sent[1]!) > 0, '第二次读取携带已缓存版本');
  stallThirdRead = true;
  const read = api<{ step: number }>(quotePath);
  await api('/api/monitor/oil/exchanges/variational/session/refresh', { body: { revision: 1 } });
  oldRead.open();
  await assert.rejects(read, /重新读取/);
  assert.deepEqual(await api<{ step: number }>(quotePath), { step: 2 });
  assert.equal(sent.at(-1), '1', '已缓存版本基准在 session/refresh 后重置为 1');
  assert.equal(reads, 4);
});

test('共享 Var 会话变更（资产页/原油监控/原生跨所）互相作废在途与已缓存版本，无关市场保留', async t => {
  for (const mutationPath of [
    '/api/asset/variational/session',
    '/api/asset/variational/session/refresh',
    '/api/asset/variational/session/remove',
    '/api/native-spread/var-session',
    '/api/native-spread/var-session/refresh',
    '/api/native-spread/var-session/remove',
    '/api/monitor/oil/exchanges/variational/session',
  ]) {
    const targets = ['/api/asset/positions', '/api/asset/ledger', '/api/monitor/oil/exchanges/variational'];
    const unrelated = '/api/monitor/hynix/quote';
    const server = new ReadViewCache(), sent = new Map<string, string[]>();
    const oldReads = gate();
    let step = 1, stall = false;
    t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      if (url === mutationPath) return Response.json({ ok: true, rotated: true });
      const known = new Headers(init.headers).get(READ_CACHE)!;
      sent.set(url, [...(sent.get(url) ?? []), known]);
      if (stall && targets.includes(url)) await oldReads.wait;
      const answer = readViewReply(server, url, known, { step });
      return new Response(answer.status === 204 ? null : answer.text, { status: answer.status, headers: answer.headers });
    });
    for (const path of [...targets, unrelated]) {
      await api(path);
      await api(path);
      assert.ok(versionLength(sent.get(path)![1]!) > 0, path);
    }
    stall = true;
    const inFlight = targets.map(path => api<{ step: number }>(path));
    await api(mutationPath, { body: { revision: 1 } });
    oldReads.open();
    for (const req of inFlight) await assert.rejects(req, /重新读取/);
    step = 2;
    for (const path of targets) {
      assert.deepEqual(await api<{ step: number }>(path), { step: 2 });
      assert.equal(sent.get(path)!.at(-1), '1', `${mutationPath} 后重置 ${path}`);
    }
    assert.deepEqual(await api<{ step: number }>(unrelated), { step: 2 });
    assert.ok(versionLength(sent.get(unrelated)!.at(-1)!) > 0, `${mutationPath} 不影响 ${unrelated}`);
  }
});

function rawHttp(url: string, { method = 'GET', headers = {}, body }: { method?: string; headers?: Record<string, string>; body?: string } = {}) {
  return new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }>((resolve, reject) => {
    const req = httpRequest(url, { method, headers, agent: false }, res => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.on('error', reject);
    if (body !== undefined) req.end(body);
    else req.end();
  });
}

test('会话只读 JSON 按 Accept-Encoding 异步 gzip：覆盖全量/204/小载荷/写操作/CONTROL_HEADER 与晚到拒绝清理缓存', async t => {
  const harness = createHarness();
  let viewBody: Record<string, unknown> = {
    version: 1,
    items: Array.from({ length: 120 }, (_, i) => ({ id: i, symbol: `SYM${i}`, detail: `row-${i}-${'a'.repeat(40)}` })),
  };
  let refuseOnSecondGuard = false;
  const customHttp = registerModuleHttp([{
    key: 'varScreener',
    enabled: () => true,
    routes: [
      {
        method: 'GET',
        path: '/api/var-screener',
        handle(req) {
          if (refuseOnSecondGuard) {
            let calls = 0;
            req.guardReply(() => (++calls >= 2 ? { status: 503, body: { code: 'not_ready', message: '公开行情服务已切换，请重新读取' } } : undefined));
          }
          return { status: 200, body: viewBody };
        },
      },
      {
        method: 'POST',
        path: '/api/var-screener/watch',
        async handle(req) {
          await req.readJson();
          return { status: 200, body: { watching: Array.from({ length: 200 }, (_, i) => `SYM${i}-${'w'.repeat(24)}`) } };
        },
      },
    ],
  }]);
  const server = createExecutorServer({
    executor: harness.ex,
    accessToken: 'gzip-session-token',
    moduleHttp: customHttp,
    views: {
      logs: () => ({ items: [{ id: 1, text: 'short' }] }),
      monitor: {
        state: () => ({ markets: ['perpetual'], controls: { perpetual: { enabled: true, revision: 1 } } }),
        enabled: () => true,
        candles: () => null,
        quote: () => null,
        perpetual: () => ({
          snapshot: () => ({}),
          summary: () => ({}),
          marketMetrics: async pairs => ({
            pairs,
            items: Array.from({ length: 120 }, (_, i) => ({ id: i, metric: `m-${i}-${'p'.repeat(40)}` })),
          }),
        }),
      },
    },
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await new Promise<void>(resolve => server.close(() => resolve())); harness.dispose(); });
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const login = await rawHttp(base + '/login?token=gzip-session-token');
  assert.equal(login.status, 303);
  const rawSetCookie = login.headers['set-cookie'];
  const cookie = (Array.isArray(rawSetCookie) ? rawSetCookie[0]! : String(rawSetCookie ?? '')).split(';')[0]!;
  assert.ok(cookie.includes('='));

  // 1) >= 4 KiB 且带 Accept-Encoding: gzip -> 返回 gzip 正文并带 ReadViewCache 版本头
  const zipped = await rawHttp(base + '/api/var-screener', {
    headers: { cookie, 'accept-encoding': 'gzip, deflate', [READ_CACHE]: '1' },
  });
  assert.equal(zipped.status, 200);
  assert.equal(zipped.headers['content-encoding'], 'gzip');
  assert.equal(zipped.headers.vary, 'Accept-Encoding');
  const v1 = String(zipped.headers[READ_VERSION] ?? '');
  assert.ok(versionLength(v1) > 4096);
  const unzippedText = gunzipSync(zipped.body).toString('utf8');
  assert.deepEqual(JSON.parse(unzippedText), viewBody);
  assert.ok(zipped.body.length < Buffer.byteLength(unzippedText) / 3);

  // 2) 同版本协商返回 204，不带 content-encoding
  const notModified = await rawHttp(base + '/api/var-screener', {
    headers: { cookie, 'accept-encoding': 'gzip', [READ_CACHE]: v1 },
  });
  assert.equal(notModified.status, 204);
  assert.equal(notModified.headers['content-encoding'], undefined);
  assert.equal(notModified.body.length, 0);

  // 3) 不接受 gzip 或明确 gzip;q=0 -> 原文返回
  for (const ae of [undefined, 'gzip;q=0, identity;q=1'] as const) {
    const plain = await rawHttp(base + '/api/var-screener', {
      headers: { cookie, ...(ae ? { 'accept-encoding': ae } : {}) },
    });
    assert.equal(plain.status, 200);
    assert.equal(plain.headers['content-encoding'], undefined);
    assert.deepEqual(JSON.parse(plain.body.toString('utf8')), viewBody);
  }

  // 4) 小于 4 KiB 不压缩
  const small = await rawHttp(base + '/api/logs', { headers: { cookie, 'accept-encoding': 'gzip' } });
  assert.equal(small.status, 200);
  assert.equal(small.headers['content-encoding'], undefined);
  assert.equal(small.headers.vary, 'Accept-Encoding');

  // 5) 非展示读 POST 即使响应 >= 4 KiB 也不启用会话 gzip；展示读 POST（isDisplayRead）启用会话 gzip
  const postRes = await rawHttp(base + '/api/var-screener/watch', {
    method: 'POST',
    headers: { cookie, 'accept-encoding': 'gzip', 'content-type': 'application/json', 'x-pa-executor': '1' },
    body: JSON.stringify({ symbols: ['BTC'] }),
  });
  assert.equal(postRes.status, 200);
  assert.equal(postRes.headers['content-encoding'], undefined);
  assert.ok(postRes.body.length > 4096);

  const displayPost = await rawHttp(base + '/api/monitor/perpetual/metrics', {
    method: 'POST',
    headers: { cookie, 'accept-encoding': 'gzip', 'content-type': 'application/json', 'x-pa-executor': '1', [READ_CACHE]: '1' },
    body: JSON.stringify({ pair: 'BTC' }),
  });
  assert.equal(displayPost.status, 200);
  assert.equal(displayPost.headers['content-encoding'], 'gzip');
  assert.equal(displayPost.headers.vary, 'Accept-Encoding');
  assert.ok(versionLength(String(displayPost.headers[READ_VERSION] ?? '')) > 4096);
  assert.equal((JSON.parse(gunzipSync(displayPost.body).toString('utf8')) as { items: unknown[] }).items.length, 120);

  // 5b) >= 4 KiB 增量补丁（READ_BASE）经 gzip 压缩后能精确还原全文
  const largeDeltaBody = {
    version: 1,
    items: [
      ...(viewBody.items as Record<string, unknown>[]).slice(0, 50),
      ...Array.from({ length: 70 }, (_, i) => ({ id: 50 + i, symbol: `CHG${i}`, detail: `delta-${i}-${'d'.repeat(80)}` })),
    ],
  };
  viewBody = largeDeltaBody;
  const deltaRes = await rawHttp(base + '/api/var-screener', {
    headers: { cookie, 'accept-encoding': 'gzip', [READ_CACHE]: v1 },
  });
  assert.equal(deltaRes.status, 200);
  assert.equal(deltaRes.headers['content-encoding'], 'gzip');
  assert.equal(deltaRes.headers[READ_BASE], v1);
  const vDelta = String(deltaRes.headers[READ_VERSION] ?? '');
  assert.equal(
    restoreView(unzippedText, JSON.parse(gunzipSync(deltaRes.body).toString('utf8')), versionLength(vDelta)),
    JSON.stringify(largeDeltaBody),
  );

  // 5c) 超出 MAX_SESSION_GZIPS 并发突发全部返回合法 JSON，且结束后并发计数归零恢复 gzip
  const burst = await Promise.all(Array.from({ length: 16 }, () => rawHttp(base + '/api/var-screener', {
    headers: { cookie, 'accept-encoding': 'gzip' },
  })));
  for (const res of burst) {
    assert.equal(res.status, 200);
    const decoded = res.headers['content-encoding'] === 'gzip' ? gunzipSync(res.body).toString('utf8') : res.body.toString('utf8');
    assert.deepEqual(JSON.parse(decoded), largeDeltaBody);
  }
  const afterBurst = await rawHttp(base + '/api/var-screener', {
    headers: { cookie, 'accept-encoding': 'gzip' },
  });
  assert.equal(afterBurst.status, 200);
  assert.equal(afterBurst.headers['content-encoding'], 'gzip');

  // 6) 异步 gzip 回调期间触发 lateRefusal：返回 503、不带 READ_VERSION，且清理 readViews 防止残留
  viewBody = {
    version: 2,
    items: Array.from({ length: 120 }, (_, i) => ({ id: i, symbol: `NEW${i}`, detail: `next-${i}-${'b'.repeat(40)}` })),
  };
  refuseOnSecondGuard = true;
  const refused = await rawHttp(base + '/api/var-screener', {
    headers: { cookie, 'accept-encoding': 'gzip', [READ_CACHE]: vDelta },
  });
  assert.equal(refused.status, 503);
  assert.equal(refused.headers['content-encoding'], undefined);
  assert.equal(refused.headers[READ_VERSION], undefined);
  assert.equal((JSON.parse(refused.body.toString('utf8')) as { code: string }).code, 'not_ready');

  // 清理后再次携带旧基准请求，因 readViews 已被删除必须回完整响应而非增量补丁
  refuseOnSecondGuard = false;
  const afterRefusal = await rawHttp(base + '/api/var-screener', {
    headers: { cookie, 'accept-encoding': 'gzip', [READ_CACHE]: vDelta },
  });
  assert.equal(afterRefusal.status, 200);
  assert.equal(afterRefusal.headers['content-encoding'], 'gzip');
  assert.equal(afterRefusal.headers[READ_BASE], undefined, '晚到拒绝已清理旧基准，后续回全量响应');
  assert.deepEqual(JSON.parse(gunzipSync(afterRefusal.body).toString('utf8')), viewBody);

  // 7) CONTROL_HEADER === '1'（拆分模式旧更新交接）即使 >= 4 KiB 且带 Accept-Encoding: gzip 也不得压缩
  const handoffServer = createExecutorServer({
    executor: harness.ex,
    accessToken: 'handoff-token',
    session: 'handoff-session',
    browserPort: 4720,
    executionBuild: 'exec-build-1',
    imports: {
      submit: () => ({ id: 'i1', at: 1 }),
      latest: () => null,
      legacyUpdate: () => ({ id: 'u1', phase: 'done', target: 'v0.183.0', startedAt: 1, at: 2, detail: 'z'.repeat(6000) } as never),
    },
  });
  await new Promise<void>(resolve => handoffServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => handoffServer.close(() => resolve())));
  const handoffBase = 'http://127.0.0.1:' + (handoffServer.address() as AddressInfo).port;
  const handoff = await rawHttp(handoffBase + '/api/update', {
    headers: {
      cookie: 'pa_executor_session_4720=handoff-session',
      [EXECUTION_HEADER]: 'exec-build-1',
      [LEGACY_UPDATE_HEADER]: '1',
      'accept-encoding': 'gzip',
    },
  });
  assert.equal(handoff.status, 200);
  assert.equal(handoff.headers[CONTROL_HEADER], '1');
  assert.equal(handoff.headers['content-encoding'], undefined, 'CONTROL_HEADER 交接绝不 gzip 压缩');
  assert.ok(handoff.body.length > 5000);
  assert.equal((JSON.parse(handoff.body.toString('utf8')) as { job: { id: string } }).job.id, 'u1');
});

test('新纳入 displayGets 路由支持 ReadViewCache 204 与增量，红线接口保持无协商实时返回', async t => {
  const harness = createHarness();
  let arbNow = 2000;
  const arbPoints = Array.from({ length: 40 }, (_, i) => ({ at: 1000 + i * 60_000, spreadBps: 10 + i, pad: 'p'.repeat(40) }));
  const server = createExecutorServer({
    executor: harness.ex,
    accessToken: 'disp-extra-token',
    views: {
      metricsHistory: range => markImmutableView({ available: true, range, points: [] }),
      runtimeMetrics: before => ({ now: 1000, before, stale: false, points: [], nextBefore: null }),
      feishuAlerts: {
        view: () => ({ available: true, error: null, robot: false, groups: [] }),
        save: () => ({ available: true, error: null, robot: false, groups: [] }),
      },
    },
    moduleHttp: registerModuleHttp([
      {
        key: 'fundingArb',
        enabled: () => true,
        routes: [
          { method: 'GET', path: '/api/funding-arb/multi-leg', handle: () => ({ status: 200, body: markImmutableView({ legCount: 4, combos: [] }) }) },
        ],
      },
      {
        key: 'analytics',
        enabled: () => true,
        routes: [
          { method: 'GET', path: '/api/analytics/overview', handle: () => ({ status: 200, body: { generatedAt: arbNow, range: '30d', points: arbPoints } }) },
          { method: 'GET', path: '/api/analytics/attribution', handle: () => ({ status: 200, body: { generatedAt: 1000, range: '30d', modules: [] } }) },
          { method: 'GET', path: '/api/analytics/execution', handle: () => ({ status: 200, body: { generatedAt: 1000, range: '30d', modules: [] } }) },
          { method: 'GET', path: '/api/analytics/external-arb', handle: () => ({ status: 200, body: { wallets: ['0x1111111111111111111111111111111111111111'] } }) },
        ],
      },
      {
        key: 'mev',
        enabled: () => true,
        routes: [{ method: 'GET', path: '/api/mev/state', handle: () => ({ status: 200, body: { mode: 'observe' } }) }],
      },
      {
        key: 'nativeSpread',
        enabled: () => true,
        routes: [
          { method: 'GET', path: '/api/native-spread/symbols', handle: () => ({ status: 200, body: { symbols: ['BTC', 'ETH'], source: 'static' } }) },
          { method: 'GET', path: '/api/native-spread/state', handle: () => ({ status: 200, body: { positions: [] } }) },
        ],
      },
      {
        key: 'fundingbook',
        enabled: () => true,
        routes: [
          { method: 'GET', path: '/api/fundingbook/state', handle: () => ({ status: 200, body: { running: false, checkedAt: 1000, rounds: [] } }) },
          { method: 'GET', path: '/api/fundingbook/round', handle: () => ({ status: 200, body: { id: 1, at: 1000 } }) },
        ],
      },
      {
        key: 'varlighter',
        enabled: () => true,
        routes: [
          { method: 'GET', path: '/api/varlighter/arb/history', handle: () => ({ status: 200, body: { now: arbNow, points: arbPoints } }) },
          { method: 'GET', path: '/api/varlighter/scalp/telemetry', handle: () => ({ status: 200, body: { now: 1000, orders: [] } }) },
          { method: 'GET', path: '/api/varlighter/scalp/profit', handle: () => ({ status: 200, body: { now: 1000, points: [] } }) },
          { method: 'GET', path: '/api/varlighter/symbol', handle: () => ({ status: 200, body: { position: null, plans: [] } }) },
          { method: 'GET', path: '/api/varlighter/readiness', handle: () => ({ status: 200, body: { ready: false, items: [] } }) },
          { method: 'GET', path: '/api/varlighter/entropy-cost', handle: () => ({ status: 200, body: { configured: true, fills: [] } }) },
        ],
      },
    ]),
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await new Promise<void>(resolve => server.close(() => resolve())); harness.dispose(); });
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const login = await rawHttp(base + '/login?token=disp-extra-token');
  assert.equal(login.status, 303);
  const rawSetCookie = login.headers['set-cookie'];
  const cookie = (Array.isArray(rawSetCookie) ? rawSetCookie[0]! : String(rawSetCookie ?? '')).split(';')[0]!;

  for (const path of [
    '/api/metrics/history?range=7d',
    '/api/metrics/runtime',
    '/api/funding-arb/multi-leg?legCount=4',
    '/api/analytics/overview?range=30d',
    '/api/analytics/attribution?range=30d',
    '/api/analytics/execution?range=30d',
    '/api/native-spread/symbols',
    '/api/fundingbook/state',
    '/api/fundingbook/round?id=1',
    '/api/varlighter/scalp/telemetry?hours=24',
    '/api/varlighter/scalp/profit?hours=24',
  ]) {
    const r1 = await rawHttp(base + path, { headers: { cookie, [READ_CACHE]: '1' } });
    assert.equal(r1.status, 200);
    const ver = String(r1.headers[READ_VERSION] ?? '');
    assert.ok(ver, `${path} 应返回 READ_VERSION`);
    const r2 = await rawHttp(base + path, { headers: { cookie, [READ_CACHE]: ver } });
    assert.equal(r2.status, 204, `${path} 数据未变时应返回 204`);
  }

  // 动态时间戳类只读视图（含未调 markImmutableView 的 analytics/overview）验证 READ_BASE 增量补丁
  const arb1 = await rawHttp(base + '/api/varlighter/arb/history', { headers: { cookie, [READ_CACHE]: '1' } });
  const arbVer = String(arb1.headers[READ_VERSION] ?? '');
  const ov1 = await rawHttp(base + '/api/analytics/overview?range=30d', { headers: { cookie, [READ_CACHE]: '1' } });
  const ovVer = String(ov1.headers[READ_VERSION] ?? '');
  arbNow = 2005;
  const arb2 = await rawHttp(base + '/api/varlighter/arb/history', { headers: { cookie, [READ_CACHE]: arbVer } });
  assert.equal(arb2.status, 200);
  assert.equal(arb2.headers[READ_BASE], arbVer);
  const ov2 = await rawHttp(base + '/api/analytics/overview?range=30d', { headers: { cookie, [READ_CACHE]: ovVer } });
  assert.equal(ov2.status, 200);
  assert.equal(ov2.headers[READ_BASE], ovVer);

  for (const redline of [
    '/api/analytics/external-arb',
    '/api/mev/state', '/api/native-spread/state',
    '/api/varlighter/symbol', '/api/varlighter/readiness', '/api/varlighter/entropy-cost', '/api/feishu-alerts',
  ]) {
    const res = await rawHttp(base + redline, { headers: { cookie, [READ_CACHE]: '1' } });
    assert.equal(res.status, 200);
    assert.equal(res.headers[READ_VERSION], undefined, `${redline} 红线接口绝不能携带 READ_VERSION`);
  }
});

test('markImmutableView 跳过重复序列化与哈希，未标记对象原地变更仍实时反映', () => {
  const cache = new ReadViewCache();
  let stringifyCalls = 0;
  const immutable = markImmutableView({
    items: records,
    toJSON() { stringifyCalls++; return { items: this.items }; },
  });
  const first = readViewReply(cache, 'immutable-view', '1', immutable);
  const ver = first.headers[READ_VERSION]!;
  assert.equal(stringifyCalls, 1);
  const second = readViewReply(cache, 'immutable-view', ver, immutable);
  assert.equal(second.status, 204);
  assert.equal(stringifyCalls, 1, '已标记不可变视图复用缓存的序列化文本与版本，不得再次 JSON.stringify');

  const mutable = { count: 1, items: records };
  const m1 = readViewReply(cache, 'mutable-view', '1', mutable);
  mutable.count = 2;
  const m2 = readViewReply(cache, 'mutable-view', m1.headers[READ_VERSION], mutable);
  assert.equal(m2.status, 200, '未标记对象原地修改后必须重新计算差异而非误返 204');
  assert.equal(JSON.parse(restoreView(m1.text, JSON.parse(m2.text), versionLength(m2.headers[READ_VERSION]!))).count, 2);

  // 超出 MAX_VIEW_LENGTH 的不可变大视图：仍遵守客户端上限（返回 200 无 READ_VERSION 且不写 ReadViewCache），但复用已序列化文本
  let largeCalls = 0;
  const big = 'y'.repeat(MAX_VIEW_LENGTH + 64);
  const largeImmutable = markImmutableView({
    toJSON() { largeCalls++; return { payload: big }; },
  });
  const l1 = readViewReply(cache, 'large-immutable', '1', largeImmutable);
  assert.equal(l1.status, 200);
  assert.deepEqual(l1.headers, {});
  assert.equal(cache.get('large-immutable'), undefined);
  const l2 = readViewReply(cache, 'large-immutable', '1', largeImmutable);
  assert.equal(l2.status, 200);
  assert.deepEqual(l2.headers, {});
  assert.equal(l2.text, l1.text);
  assert.equal(largeCalls, 1, '超限不可变大视图仍应复用缓存文本，避免重复 JSON.stringify');
});

test('不可变视图复用同版本 gzip 回填函数，响应头独立，迟到的旧回填不污染 204、增量和新版本', () => {
  const cache = new ReadViewCache();
  const key = 'snapshots';
  const old = markImmutableView({ seq: 101, records });
  const next = markImmutableView({ seq: 102, records });
  const first = readViewReply(cache, key, '1', old);
  const oldVersion = first.headers[READ_VERSION]!;
  const { rememberGzip } = first;
  assert.ok(rememberGzip);
  first.headers[READ_VERSION] = 'changed by caller';
  const again = readViewReply(cache, key, '1', old);
  assert.notStrictEqual(again, first);
  assert.equal(again.headers[READ_VERSION], oldVersion);
  assert.strictEqual(again.rememberGzip, rememberGzip);

  const newer = readViewReply(cache, key, '1', next);
  const newVersion = newer.headers[READ_VERSION]!;
  assert.notEqual(oldVersion, newVersion);
  const compressed = gzipSync(newer.text);
  newer.rememberGzip!(compressed);
  const olderCompressed = gzipSync(first.text);
  rememberGzip(olderCompressed);
  const hit = readViewReply(cache, key, '1', next);
  assert.strictEqual(hit.gzip, compressed);
  assert.equal(gunzipSync(hit.gzip!).toString(), JSON.stringify(next));
  assert.strictEqual(readViewReply(cache, 'another-key', '1', old).gzip, olderCompressed);
  assert.strictEqual(readViewReply(cache, 'equal-json', '1', { ...next }).gzip, compressed);

  const unchanged = readViewReply(cache, key, newVersion, next);
  assert.deepEqual(unchanged, { status: 204, text: '', headers: { [READ_VERSION]: newVersion } });
  const patch = readViewReply(cache, key, oldVersion, next);
  assert.equal(patch.headers[READ_BASE], oldVersion);
  assert.equal(patch.gzip, undefined);
  assert.equal(patch.rememberGzip, undefined);
  assert.equal(restoreView(first.text, JSON.parse(patch.text), versionLength(newVersion)), newer.text);
});

test('可变视图原地更新后，迟到的 gzip 回填只按原版本复用', () => {
  const cache = new ReadViewCache();
  const body = { seq: 201, records };
  const original = readViewReply(cache, 'mutable', '1', body);
  body.seq++;
  const current = readViewReply(cache, 'mutable', '1', body);
  const { rememberGzip } = original;
  const oldGzip = gzipSync(original.text);
  rememberGzip!(oldGzip);
  assert.equal(readViewReply(cache, 'mutable', '1', body).gzip, undefined);
  current.rememberGzip!(gzipSync(current.text));
  const now = readViewReply(cache, 'mutable', '1', body);
  assert.equal(gunzipSync(now.gzip!).toString(), JSON.stringify(body));
  assert.strictEqual(readViewReply(cache, 'mutable', '1', { ...body, seq: 201 }).gzip, oldGzip);
});

test('连续命中与交错轮询遵守同一 LRU 次序，前一版本、前缀清理和注销不留旧内容', () => {
  const cache = new ReadViewCache();
  const view = (version: string) => ({ version, text: JSON.stringify({ version }) });
  const a = view('a'), b = view('b');
  cache.set('session/0', a);
  cache.set('session/0', b);
  for (let i = 1; i < 64; i++) cache.set('session/' + i, a);
  for (let i = 0; i < 10; i++) {
    assert.strictEqual(cache.getVersion('session/0', 'a'), a);
    assert.strictEqual(cache.get('session/0'), b);
  }
  cache.set('other', b);
  assert.equal(cache.get('session/1'), undefined);
  assert.strictEqual(cache.getVersion('session/0', 'a'), a);
  cache.set('session/2', a);
  cache.set('session/2', a);
  cache.set('more', a);
  assert.equal(cache.get('session/3'), undefined);
  assert.strictEqual(cache.get('session/2'), a);

  cache.deletePrefix('session/');
  assert.equal(cache.get('session/2'), undefined);
  assert.equal(cache.getVersion('session/0', 'a'), undefined);
  assert.strictEqual(cache.get('other'), b);
  cache.delete('other');
  assert.equal(cache.get('other'), undefined);
  cache.set('other', a);
  cache.set('other', { version: 'oversized', text: 'x'.repeat(MAX_VIEW_LENGTH + 1) });
  assert.equal(cache.get('other'), undefined);
  assert.strictEqual(cache.get('more'), a);
  cache.clear();
  assert.equal(cache.get('more'), undefined);
  cache.set('more', b);
  assert.equal(cache.getVersion('more', 'a'), undefined);
  assert.strictEqual(cache.get('more'), b);
});

test('perpetual quote 快照在修订号未变且 <1,000ms 内复用 markImmutableView 引用返回 204，保持真实 sourceTime 并在更新/过期/1s 到期时立即失效', async t => {
  assert.equal(PERPETUAL_SNAPSHOT_CACHE_TTL_MS, 1_000);
  const baseNow = Date.UTC(2026, 11, 26, 12, 0, 0);
  let now = baseNow;
  let emitFeed!: (event: FeedEvent) => void;
  const unused = async (): Promise<never> => { throw new Error('unused'); };
  const perpetual = createPerpetualMonitor({
    exchanges: [{ id: 'binance', name: 'Binance', kind: 'cex' }],
    now: () => now,
    log() {},
    remote: {
      epoch: () => 'quote-cache-epoch',
      subscribe(receive) {
        emitFeed = receive;
        return () => {};
      },
      execution: () => ({ fx: unused, depth: unused, exit: unused, stop() {} }),
      metrics: unused,
      funding: unused,
      price: unused,
      positioning: unused,
      fundamentals: { refresh: unused, get: () => null, describe: base => ({ base, coinId: null, status: 'pending', reason: 'unused' }) },
    },
  });
  const harness = createHarness();
  const server = createExecutorServer({
    executor: harness.ex,
    accessToken: 'perp-snap-cache-token',
    views: {
      monitor: {
        state: () => ({ markets: ['perpetual'], controls: { perpetual: { enabled: true, revision: 1 } } }),
        enabled: () => true,
        quote: () => null,
        candles: () => null,
        perpetual: () => perpetual,
      },
    },
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    perpetual.stop();
    await perpetual.settled();
    await new Promise<void>(resolve => server.close(() => resolve()));
    harness.dispose();
  });

  perpetual.start();
  emitFeed({ type: 'reset' });
  emitFeed({
    type: 'venues',
    connections: 1,
    venues: [{ id: 'binance', name: 'Binance', kind: 'cex', marketCount: 1, lastMessageAt: now, error: null, reconnects: 0, lastProtocolError: null, online: true }],
  });
  emitFeed({
    type: 'catalog',
    exchange: 'binance',
    first: true,
    last: true,
    markets: [{ id: 'binance:BTCUSDT', exchange: 'binance', symbol: 'BTCUSDT', base: 'BTC', quoteCurrency: 'USDT', multiplier: 1 }],
  });

  const realSourceTime = baseNow - (PERPETUAL_STALE_MS - 600);
  emitFeed({
    type: 'quotes',
    quotes: [{
      exchange: 'binance',
      symbol: 'BTCUSDT',
      base: 'BTC',
      quoteCurrency: 'USDT',
      contractUnit: 'base',
      bid: 95_000,
      ask: 95_001,
      mark: 95_000.5,
      last: 95_000,
      fundingRate: 0.0001,
      fundingIntervalHours: 8,
      nextFundingAt: baseNow + 3_600_000,
      bidAskAt: realSourceTime,
      markAt: realSourceTime,
      fundingAt: realSourceTime,
      sourceTime: realSourceTime,
      receivedAt: realSourceTime + 20,
      comparable: true,
      delisting: false,
      transport: 'ws',
      historyIdentity: 'binance:BTCUSDT:USDT:USDT:1',
    }],
    removed: [],
    bookTimes: [[realSourceTime, realSourceTime + 20]],
    fundingTimes: [realSourceTime],
  });

  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const login = await rawHttp(base + '/login?token=perp-snap-cache-token');
  const rawSetCookie = login.headers['set-cookie'];
  const cookie = (Array.isArray(rawSetCookie) ? rawSetCookie[0]! : String(rawSetCookie ?? '')).split(';')[0]!;

  // 1) 首次快照标记为 markImmutableView 且保留真实 sourceTime
  const s0 = perpetual.snapshot();
  assert.equal(isImmutableView(s0), true);
  assert.equal(s0.quotes[0]!.sourceTime, realSourceTime);
  const r1 = await rawHttp(base + '/api/monitor/perpetual/quote', { headers: { cookie, [READ_CACHE]: '1' } });
  assert.equal(r1.status, 200);
  const ver1 = String(r1.headers[READ_VERSION] ?? '');
  assert.ok(ver1);

  // 2) < 1,000ms 内且未越过 staleAfterMs 边界时复用同一不可变快照引用，HTTP 直接返回 204（而非增量 200），sourceTime 不伪造
  now = baseNow + 450;
  assert.strictEqual(perpetual.snapshot(), s0);
  assert.equal(perpetual.snapshot().quotes[0]!.sourceTime, realSourceTime);
  const r2 = await rawHttp(base + '/api/monitor/perpetual/quote', { headers: { cookie, [READ_CACHE]: ver1 } });
  assert.equal(r2.status, 204);
  assert.equal(r2.body.length, 0);

  // 3) 即使仍在 < 1,000ms 内，一旦真实 sourceTime/bidAskAt 跨过 staleAfterMs（baseNow + 601），立即失效更新过期计数与状态
  now = baseNow + 601;
  const sStale = perpetual.snapshot();
  assert.notStrictEqual(sStale, s0);
  assert.equal(sStale.exchanges[0]!.status, 'stale');
  assert.equal(sStale.quotes[0]!.sourceTime, realSourceTime, '过期后仍保持真实 sourceTime 不变');

  // 4) < 1,000ms 内收到新报价修订（quotesVer 递增）时立即失效返回 200 新数据
  const nextSourceTime = now - 50;
  emitFeed({
    type: 'quotes',
    quotes: [{
      ...s0.quotes[0]!,
      bid: 95_500,
      ask: 95_501,
      mark: 95_500.5,
      bidAskAt: nextSourceTime,
      markAt: nextSourceTime,
      sourceTime: nextSourceTime,
    }],
    removed: [],
    bookTimes: [[nextSourceTime, now]],
    fundingTimes: [nextSourceTime],
  });
  const sUpdated = perpetual.snapshot();
  assert.notStrictEqual(sUpdated, sStale);
  assert.equal(sUpdated.quotes[0]!.bid, 95_500);
  assert.equal(sUpdated.quotes[0]!.sourceTime, nextSourceTime);

  const r3 = await rawHttp(base + '/api/monitor/perpetual/quote', { headers: { cookie, [READ_CACHE]: ver1 } });
  assert.equal(r3.status, 200);
  const ver3 = String(r3.headers[READ_VERSION] ?? '');
  assert.notEqual(ver3, ver1);

  // 5) 满 1,000ms 后自动重建快照以推进 generatedAt，同时 quotes[0].sourceTime 依然保持真实 nextSourceTime
  now += 999;
  assert.strictEqual(perpetual.snapshot(), sUpdated);
  now += 1;
  const sAfter1s = perpetual.snapshot();
  assert.notStrictEqual(sAfter1s, sUpdated);
  assert.equal(sAfter1s.generatedAt, now);
  assert.equal(sAfter1s.quotes[0]!.sourceTime, nextSourceTime);
});

test('/api/token-regime/alpha-control 支持 ReadViewCache 204、READ_BASE 增量与 writeEpoch 立即失效', async t => {
  let clock = Date.UTC(2026, 11, 29, 10, 0, 0);
  const contractAddr = '0x444045b0ee1ee319a660a5e3d604ca0ffa35acaa';
  const trStore = createTokenRegimeStore();
  const { buckets, topHoldersPreview } = classifyAlphaHolderBuckets({
    chainNorm: 'bsc',
    evmChainId: 56,
    holders: [
      { address: '0x76d7753100000000000000000000000000000001', pct: 91.0, amount: 9_100_000_000, isContract: true, nonce: 1, label: 'Vault' },
      { address: '0x7d45571300000000000000000000000000000003', pct: 7.0, amount: 700_000_000, isContract: false, nonce: 0, createTimeMs: clock - 20 * 86_400_000 },
    ],
    penetrationSource: 'okx_web3_rpc',
    rpcAttempted: true,
    rpcSucceeded: true,
    holderCount: 30_000,
    fdvUsd: 100_000_000,
  });
  const seed = evaluateAlphaControlToken({
    now: clock,
    alphaKey: `bsc:${contractAddr}`,
    alphaId: 'ALPHA_778',
    symbol: 'BTW',
    name: 'Bitway',
    chainNorm: 'bsc',
    chainIdRaw: '56',
    evmChainId: 56,
    contractAddress: contractAddr,
    decimals: 18,
    listingTime: clock - 60 * 86_400_000,
    onlineTge: true,
    onlineAirdrop: false,
    alphaStatus: 'ACTIVE',
    listingCex: false,
    cexCoinName: null,
    hasPriceMatchedBnSpot: false,
    bnTags: [],
    priceUsd: 0.01,
    marketCapUsd: 20_000_000,
    fdvUsd: 100_000_000,
    circulatingSupply: 2_000_000_000,
    totalSupply: 10_000_000_000,
    alphaLiquidityUsd: 400_000,
    alphaVolume24hUsd: 800_000,
    dexLiquidityUsd: 150_000,
    dexVolume24hUsd: 200_000,
    dexTurnoverToLiq24h: 1.33,
    totalSpotVol24hUsd: 1_000_000,
    totalVol24hUsd: 20_000_000,
    holdersCount: 30_000,
    buckets,
    topHoldersPreview,
    security: {
      verdict: 'CLEAN', supported: true, source: 'goplus_evm', isMintable: false, isHoneypot: false,
      canTakeBackOwnership: false, transferPausable: false, isBlacklisted: false, selfdestruct: false,
      slippageModifiable: false, isProxy: false, isOpenSource: true, buyTaxPct: 0, sellTaxPct: 0, transferTaxPct: 0,
      holderCount: 30_000, criticalReasons: [], cautionReasons: [], checkedAt: clock,
    },
    perp: {
      windowStage: 'window_b', hasBinancePerp: true, perpVenues: ['Binance'], totalOiUsd: 6_000_000, totalPerpVol24hUsd: 19_000_000,
      oiToMcPct: 30, oiToFdvPct: 6, minFunding8h: -0.0006, maxFunding8h: -0.0002, compressed1hVenues: [],
      perpCollisionIgnored: false, gateInDelisting: false, venueQuotes: [],
    },
    krw: { krwSpotVol24hUsd: 0, krwSpotSharePct: 0, krwTotalVolSharePct: 0, krwPremiumPct: null, upbitWarning: false, krwCollisionIgnored: false, venues: [] },
    cycle: null,
    unlockLinkage: { watchedTokenId: null, externalReal30dPct: null, externalReal90dPct: null, externalReal90dTokens: 0, nominal90dTokens: 0, nextRealUnlockAt: null },
    discoveredAt: clock,
    deepScannedAt: clock,
  });
  trStore.upsertAlphaControlSnapshots([seed]);
  const feed = createTokenRegimeFeed({
    store: trStore,
    clients: createTokenRegimeClients({ fetchImpl: async () => { throw new Error('offline'); } }),
    now: () => clock,
  });
  const harness = createHarness();
  const server = createExecutorServer({
    executor: harness.ex,
    accessToken: 'alpha-read-view-token',
    moduleHttp: registerModuleHttp([tokenRegimeHttp({
      state: opts => feed.stateView(opts),
      detail: (id, r, iv, opts) => feed.detailView(id, r, iv, opts),
      alphaControl: (q, opts) => feed.alphaControlView(q, opts),
      refreshAlphaControl: (inp, sig) => feed.refreshAlphaControl(inp, sig),
      search: (q, sig) => feed.searchCandidates(q, sig),
      refresh: (tid, sig) => feed.refreshNow(tid, sig),
      saveWatchedToken: inp => feed.saveWatchedToken(inp),
      deleteWatchedToken: id => feed.deleteWatchedToken(id),
      saveAddressTag: inp => feed.saveAddressTag(inp),
      deleteAddressTag: (cid, addr, tid) => feed.deleteAddressTag(cid, addr, tid),
      saveUnlockEvent: inp => feed.saveUnlockEvent(inp),
      deleteUnlockEvent: id => feed.deleteUnlockEvent(id),
      alertsView: () => feed.alertsView(),
      saveAlerts: body => feed.saveAlerts(body),
      testAlert: () => feed.testAlert(),
    })]),
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    feed.close();
    harness.dispose();
  });

  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const login = await rawHttp(base + '/login?token=alpha-read-view-token');
  const rawSetCookie = login.headers['set-cookie'];
  const cookie = (Array.isArray(rawSetCookie) ? rawSetCookie[0]! : String(rawSetCookie ?? '')).split(';')[0]!;

  // 1) 首次读取拿到不可变视图与 READ_VERSION
  const v0 = feed.alphaControlView();
  assert.equal(isImmutableView(v0), true);
  const r1 = await rawHttp(base + '/api/token-regime/alpha-control', { headers: { cookie, [READ_CACHE]: '1' } });
  assert.equal(r1.status, 200);
  const ver1 = String(r1.headers[READ_VERSION] ?? '');
  assert.ok(ver1);
  const text1 = r1.body.toString('utf8');

  // 2) 未变更且 60s 内再次读取复用同一不可变对象并命中 204
  clock += 5_000;
  assert.strictEqual(feed.alphaControlView(), v0);
  const r2 = await rawHttp(base + '/api/token-regime/alpha-control', { headers: { cookie, [READ_CACHE]: ver1 } });
  assert.equal(r2.status, 204);

  // 3) 写入观察池递增 writeEpoch 立即失效缓存，返回 READ_BASE 增量并精准联结 watchedTokenId
  feed.saveWatchedToken({
    id: 'btw',
    symbol: 'BTW',
    chains: [{ chainId: 56, tokenAddress: contractAddr, decimals: 18, blockscoutBaseUrl: null }],
  });
  const vAfterWrite = feed.alphaControlView();
  assert.notStrictEqual(vAfterWrite, v0, 'writeEpoch 变更须立即失效 cachedAlphaControlView');
  assert.equal(vAfterWrite.items[0]!.watchedTokenId, 'btw');

  const r3 = await rawHttp(base + '/api/token-regime/alpha-control', { headers: { cookie, [READ_CACHE]: ver1 } });
  assert.equal(r3.status, 200);
  assert.equal(r3.headers[READ_BASE], ver1, '小幅变更应返回 READ_BASE 增量补丁');
  const ver3 = String(r3.headers[READ_VERSION] ?? '');
  const restored = JSON.parse(restoreView(text1, JSON.parse(r3.body.toString('utf8')), versionLength(ver3))) as {
    items: Array<{ watchedTokenId: string | null }>;
  };
  assert.equal(restored.items[0]!.watchedTokenId, 'btw');
});
