import assert from 'node:assert/strict';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { asterLedgerHttp, asterUnwindHttp } from '../src/aster/module-http.ts';
import { crossexHttp, type CrossexHttpViews } from '../src/crossex/module-http.ts';
import { goldoilHttp } from '../src/goldoil/module-http.ts';
import { createExecutorServer, sessionCookieName } from '../src/http.ts';
import { hynixHttp } from '../src/hynix/module-http.ts';
import type { ModuleHttp } from '../src/module-routes.ts';
import { nativeSpreadHttp } from '../src/native-spread/module-http.ts';
import { oilHttp } from '../src/oil/module-http.ts';
import { ondoHttp } from '../src/ondo/module-http.ts';
import { optionsHttp, type OptionsHttpViews } from '../src/options/module-http.ts';
import { createReadTokens } from '../src/read-token.ts';
import { registerModuleHttp } from '../src/service/module-routes.ts';
import { createHarness, SESSION } from './harness.ts';

const testPrefix = '/api/test-trading-module';

async function withTradingHttp(mount: (executor: ReturnType<typeof createHarness>['ex']) => ModuleHttp[],
  run: (base: string, cookie: string, readToken: string) => Promise<void>) {
  const h = createHarness({ nativeSpread: true });
  const readTokens = createReadTokens({ dir: h.dir, log: () => {} });
  const readToken = readTokens.generate({ name: 'ro', scopes: ['public', 'system', 'portfolio'] }).token;
  const modules = registerModuleHttp(mount(h.ex));
  const moduleHttp = {
    enabled: modules.enabled,
    // Keep this transport regression runnable alongside the legacy handlers during extraction.
    match(method: string, path: string) {
      if (!path.startsWith(testPrefix + '/')) return undefined;
      const pathname = path.slice(testPrefix.length);
      const route = modules.match(method, pathname);
      if (!route) return undefined;
      return { ...route, handle: (request: Parameters<typeof route.handle>[0]) => {
        const url = new URL(request.url);
        url.pathname = pathname;
        return route.handle({ ...request, url });
      } };
    },
  };
  const server = createExecutorServer({ executor: h.ex, accessToken: 'trading-http-test-access', session: SESSION, readTokens, moduleHttp });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  try { await run(`http://127.0.0.1:${port}${testPrefix}`, `${sessionCookieName(port)}=${SESSION}`, readToken); }
  finally {
    await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
    h.dispose();
  }
}

const jsonHeaders = { 'content-type': 'application/json', 'x-pa-executor': '1' };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

test('期权 RFQ 保留三条写入入口、原编号和会话权限', async () => {
  const calls: { action: string; body: unknown }[] = [];
  const action = (name: string) => async (body: unknown) => {
    calls.push({ action: name, body });
    return { action: name, body };
  };
  const empty = () => ({});
  const options: OptionsHttpViews = {
    market: empty, preview: empty, state: empty, performance: empty,
    plan: async () => ({}), start: async () => ({}), stop: empty, autoOpen: empty,
    rfq: () => ({ state: 'active' }), rfqCreate: action('create'), rfqExecute: action('execute'), rfqCancel: action('cancel'),
  };
  await withTradingHttp(() => [optionsHttp(options)], async (base, cookie, readToken) => {
    const root = `${base}/api/options/rfq`;
    const create = { requestId: 'rfq-request-001', confirmLive: true };
    const execute = { rfqId: 'original-rfq', quoteId: 'original-quote', confirmLive: true };
    const cancel = { rfqId: execute.rfqId };
    assert.equal((await fetch(root, { method: 'POST', headers: jsonHeaders, body: JSON.stringify(create) })).status, 401);
    assert.equal((await fetch(root, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify(create) })).status, 403);
    assert.equal((await fetch(root, { headers: { authorization: `Bearer ${readToken}` } })).status, 403);
    const invalid = await fetch(root + '/execute', { method: 'POST', headers: { ...jsonHeaders, cookie }, body: '{' });
    assert.equal(invalid.status, 400);
    assert.deepEqual(await invalid.json(), { code: 'invalid_json', message: '请求体不是有效 JSON' });
    assert.deepEqual(calls, []);

    assert.deepEqual(await (await fetch(root, { headers: { cookie } })).json(), { state: 'active' });
    for (const [path, name, body] of [['', 'create', create], ['/execute', 'execute', execute], ['/cancel', 'cancel', cancel]] as const) {
      const response = await fetch(root + path, { method: 'POST', headers: { ...jsonHeaders, cookie }, body: JSON.stringify(body) });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { action: name, body });
    }
    assert.deepEqual(calls, [{ action: 'create', body: create }, { action: 'execute', body: execute }, { action: 'cancel', body: cancel }]);
  });
});

test('原生详情拒绝重复参数并在 HTTP 客户端断开时中止读取', { timeout: 10_000 }, async () => {
  const reading = deferred<unknown>();
  const aborted = deferred<void>();
  let calls = 0;
  const nativeSpread = { async details(input: unknown, signal: AbortSignal) {
    calls++;
    signal.addEventListener('abort', () => aborted.resolve(), { once: true });
    reading.resolve(input);
    await aborted.promise;
    return {};
  } };
  await withTradingHttp(executor => {
    const module = nativeSpreadHttp(executor, nativeSpread);
    assert.equal(registerModuleHttp([module]).match('GET', '/api/native-spread/details')?.timeoutMs, 20_000);
    return [module];
  }, async (base, cookie) => {
    const root = `${base}/api/native-spread/details`;
    const bad = await fetch(`${root}?symbol=BTCUSDT&symbol=ETHUSDT`, { headers: { cookie } });
    assert.equal(bad.status, 400);
    assert.deepEqual(await bad.json(), { code: 'invalid_query', message: '查询参数重复' });
    assert.equal(calls, 0);

    const caller = new AbortController();
    const response = assert.rejects(fetch(`${root}?symbol=BTCUSDT`, { headers: { cookie }, signal: caller.signal }), { name: 'AbortError' });
    assert.deepEqual(await reading.promise, { symbol: 'BTCUSDT' });
    caller.abort();
    await response;
    await aborted.promise;
    assert.equal(calls, 1);
  });
});

test('原生资金费接口转发配对查询、拒绝重复参数，未接线时 503，只读令牌不可访问', async () => {
  const seen: unknown[] = [];
  const view = { fetchedAt: 1, pairs: [] };
  await withTradingHttp(executor => {
    const module = nativeSpreadHttp(executor, { async funding(input: unknown) { seen.push(input); return view; } });
    assert.equal(registerModuleHttp([module]).match('GET', '/api/native-spread/funding')?.timeoutMs, 20_000);
    return [module];
  }, async (base, cookie, readToken) => {
    const root = `${base}/api/native-spread/funding`;
    const bad = await fetch(`${root}?pairs=BTCUSDT:binance:bybit&pairs=ETHUSDT:binance:bybit`, { headers: { cookie } });
    assert.equal(bad.status, 400);
    const ok = await fetch(`${root}?pairs=BTCUSDT:binance:bybit`, { headers: { cookie } });
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), view);
    assert.deepEqual(seen, [{ pairs: 'BTCUSDT:binance:bybit' }]);
    assert.equal((await fetch(`${root}?pairs=BTCUSDT:binance:bybit`, { headers: { authorization: `Bearer ${readToken}` } })).status, 403);
    assert.equal((await fetch(`${root}?pairs=BTCUSDT:binance:bybit`)).status, 401);
  });
  await withTradingHttp(executor => [nativeSpreadHttp(executor, {})], async (base, cookie) => {
    assert.equal((await fetch(`${base}/api/native-spread/funding?pairs=BTCUSDT:binance:bybit`, { headers: { cookie } })).status, 503);
  });
});

test('静态交易路由保留 PUT、原请求编号和未配置的前缀回退', async () => {
  const empty = () => ({});
  const read = async () => ({});
  const crossex: CrossexHttpViews = {
    state: empty, bootstrap: empty, settings: body => body, refresh: read, instruments: read, market: read,
    preview: read, openCapacity: read, confirm: read, cancel: read,
    async request(id) { return { id }; },
    failure: () => assert.fail('路径解码错误沿用独立响应'),
  };
  await withTradingHttp(executor => [
    asterLedgerHttp(executor, undefined), asterUnwindHttp(undefined), crossexHttp(crossex), oilHttp(undefined), ondoHttp(undefined),
    goldoilHttp({ market: () => ({ available: true }), state: empty }),
    hynixHttp({ market: empty, state: () => ({ balance: 'original' }), saveBalanceSettings: body => body }),
  ], async (base, cookie) => {
    const get = (path: string) => fetch(base + path, { headers: { cookie } });
    const paths = [
      ['/api/oil/rules/none', '本服务没有配置原油执行'],
      ['/api/oil/none', '不存在'],
      ['/api/ondo/invalid', '本服务没有配置 Ondo 模块'],
      ['/api/ondo', '不存在'],
      ['/api/aster/unwind', '本服务未启用双边拆单平仓'],
      ['/api/ASTER/unwind', '不存在'],
      ['/api/transfer-pairs/a%20b/history', '不存在'],
      ['/api/transfer-pairs/Pair_1/balances', '本服务没有余额走势'],
    ] as const;
    for (const [path, message] of paths) {
      const response = await get(path);
      assert.equal(response.status, 404, path);
      assert.deepEqual(await response.json(), { code: 'not_found', message }, path);
    }
    const settings = await fetch(base + '/api/crossex/settings', {
      method: 'PUT', headers: { ...jsonHeaders, cookie }, body: JSON.stringify({ lot: 12 }),
    });
    assert.equal(settings.status, 200);
    assert.deepEqual(await settings.json(), { lot: 12 });

    const receipt = await get('/api/crossex/requests/original%252Fnumber');
    assert.equal(receipt.status, 200);
    assert.deepEqual(await receipt.json(), { id: 'original%2Fnumber' });
    const bad = await get('/api/crossex/requests/%XY');
    assert.equal(bad.status, 400);
    assert.deepEqual(await bad.json(), { code: 'crossex', message: '请求编号无效' });

    assert.deepEqual(await (await get('/api/hynix/state')).json(), { balance: 'original' });
    assert.deepEqual(await (await get('/api/goldoil/market')).json(), { available: true });
    const balance = { rebalancePercent: '3', hardPercent: '8.5', minGapUsdt: '100' };
    const saved = await fetch(base + '/api/hynix/balance/settings', {
      method: 'POST', headers: { ...jsonHeaders, cookie }, body: JSON.stringify(balance),
    });
    assert.equal(saved.status, 200);
    assert.deepEqual(await saved.json(), balance);

    const tooLarge = await new Promise<{ status: number | undefined; body: string }>((resolve, reject) => {
      const upload = request(base + '/api/hynix/balance/settings', {
        method: 'POST', headers: { ...jsonHeaders, cookie, 'content-length': '2000000' },
      }, response => {
        let body = '';
        response.setEncoding('utf8');
        response.on('data', (chunk: string) => { body += chunk; });
        response.once('end', () => resolve({ status: response.statusCode, body }));
        response.once('error', reject);
      });
      upload.once('error', reject);
      // Only the declared length is needed to reject the payload at the shared body reader.
      upload.end();
    });
    assert.equal(tooLarge.status, 413);
    assert.deepEqual(JSON.parse(tooLarge.body), { code: 'body_too_large', message: '请求体过大' });
  });
});
