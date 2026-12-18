import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { goldoilHttp } from '../src/goldoil/module-http.ts';
import { createExecutorServer, sessionCookieName } from '../src/http.ts';
import { hynixHttp } from '../src/hynix/module-http.ts';
import type { ModuleHttp } from '../src/module-routes.ts';
import { nativeSpreadHttp } from '../src/native-spread/module-http.ts';
import { oilHttp } from '../src/oil/module-http.ts';
import { optionsHttp, type OptionsHttpViews } from '../src/options/module-http.ts';
import { createReadTokens } from '../src/read-token.ts';
import { registerModuleHttp } from '../src/service/module-routes.ts';
import { SIM_ACCOUNTS } from '../src/simulation.ts';
import { bindAccounts, createHarness, SESSION } from './harness.ts';

const testPrefix = '/api/test-trading-module';

async function withTradingHttp(mount: (executor: ReturnType<typeof createHarness>['ex'], harness: ReturnType<typeof createHarness>) => ModuleHttp[],
  run: (base: string, cookie: string, readToken: string) => Promise<void>) {
  const h = createHarness({ nativeSpread: true });
  const readTokens = createReadTokens({ dir: h.dir, log: () => {} });
  const readToken = readTokens.generate({ name: 'ro', scopes: ['public', 'system', 'portfolio'] }).token;
  const modules = registerModuleHttp(mount(h.ex, h));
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
    market: empty, preview: empty, customPreview: empty, state: empty, performance: empty,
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

test('静态交易路由保留未配置的前缀回退与请求体大小限制', async () => {
  const empty = () => ({});
  await withTradingHttp(executor => [
    oilHttp(undefined),
    goldoilHttp({ market: () => ({ available: true }), state: empty }),
    hynixHttp({ market: empty, state: () => ({ balance: 'original' }), saveBalanceSettings: body => body }),
  ], async (base, cookie) => {
    const get = (path: string) => fetch(base + path, { headers: { cookie } });
    const paths = [
      ['/api/oil/rules/none', '本服务没有配置原油执行'],
      ['/api/oil/none', '不存在'],
      // The retired ASTER pair routes (docs/pair-removal.md) are gone, not left behind a module switch.
      ['/api/aster/unwind', '不存在'],
      ['/api/transfer-pairs/Pair_1/history', '不存在'],
      ['/api/transfer-pairs/Pair_1/balances', '不存在'],
      ['/api/adl/incidents', '不存在'],
    ] as const;
    for (const [path, message] of paths) {
      const response = await get(path);
      assert.equal(response.status, 404, path);
      assert.deepEqual(await response.json(), { code: 'not_found', message }, path);
    }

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

test('原生手动持仓标记只接受登录会话写入，账户掩码变化与规则占用返回 409', async () => {
  let harness!: ReturnType<typeof createHarness>;
  await withTradingHttp((executor, h) => {
    harness = h;
    bindAccounts(executor);
    return [nativeSpreadHttp(executor, {})];
  }, async (base, cookie, readToken) => {
    type Leg = { accountId: string; venueSymbol: string; marginMode: string | null; manual: boolean; ruleId: string | null };
    type State = { portfolio: { unmatched: Leg[]; summary: { unmatchedCount: number; manualCount: number } } };
    const post = (path: string, body: unknown, headers: Record<string, string> = { ...jsonHeaders, cookie }) =>
      fetch(base + path, { method: 'POST', headers, body: JSON.stringify(body) });
    harness.binance.setPosition(SIM_ACCOUNTS.binance, 'BTCUSDT', 'long', '0.03', '98000');
    const refreshed = await post('/api/native-spread/refresh', {});
    assert.equal(refreshed.status, 200);
    const leg = ((await refreshed.json()) as State).portfolio.unmatched[0]!;
    const path = '/api/native-spread/manual-position';
    const body = { venue: 'binance', accountId: leg.accountId, venueSymbol: leg.venueSymbol, side: 'long', marginMode: leg.marginMode, manual: true };

    assert.equal((await post(path, body, jsonHeaders)).status, 401);
    assert.equal((await post(path, body, { cookie, 'content-type': 'application/json' })).status, 403);
    const readOnly = await post(path, body, { ...jsonHeaders, authorization: `Bearer ${readToken}` });
    assert.equal(readOnly.status, 403);
    const changed = await post(path, { ...body, accountId: '***9999' });
    assert.equal(changed.status, 409);
    assert.equal(((await changed.json()) as { code: string }).code, 'native_account_changed');
    assert.equal(harness.store.db.prepare('SELECT COUNT(*) AS n FROM native_manual_positions').get()!.n, 0);

    const marked = await post(path, body);
    assert.equal(marked.status, 200);
    const markedText = await marked.text();
    assert.doesNotMatch(markedText, new RegExp(SIM_ACCOUNTS.binance));
    const markedState = JSON.parse(markedText) as State;
    assert.deepEqual([markedState.portfolio.unmatched[0]!.manual, markedState.portfolio.summary.unmatchedCount, markedState.portfolio.summary.manualCount], [true, 0, 1]);

    const cleared = await post(path, { ...body, manual: false });
    assert.equal(cleared.status, 200);
    assert.equal(harness.store.db.prepare('SELECT COUNT(*) AS n FROM native_manual_positions').get()!.n, 0);

    // Automatic rules start from flat legs; the leg they then occupy cannot be marked manual.
    harness.binance.setPosition(SIM_ACCOUNTS.binance, 'BTCUSDT', 'long', '0');
    const preview = await harness.ex.nativePreview({ symbol: 'BTCUSDT', longVenue: 'binance', shortVenue: 'bybit', action: 'open', quantity: '0.01', slippageBps: 10,
      automation: { openPercent: '50', closePercent: '0.2', rounds: 1, maxLegUsdt: '1100' } }, SESSION);
    harness.ex.startNative({ previewId: preview.id, requestId: randomUUID(), confirmLive: true }, SESSION);
    harness.binance.setPosition(SIM_ACCOUNTS.binance, 'BTCUSDT', 'long', '0.03', '98000');
    harness.bybit.setPosition(SIM_ACCOUNTS.bybit, 'BTCUSDT', 'short', '0.01', '99000');
    const occupied = (await harness.ex.refreshNativePortfolio()) as State;
    const ruled = occupied.portfolio.unmatched.find(item => item.venueSymbol === 'BTCUSDT')!;
    assert.ok(ruled.ruleId);
    assert.equal(ruled.manual, false);
    const refused = await post(path, body);
    assert.equal(refused.status, 409);
    assert.equal(((await refused.json()) as { code: string }).code, 'native_manual');
    assert.equal(harness.store.db.prepare('SELECT COUNT(*) AS n FROM native_manual_positions').get()!.n, 0);
  });
});
