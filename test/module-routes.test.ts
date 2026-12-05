import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { createExecutorServer, sessionCookieName, type ExecutorShell } from '../src/http.ts';
import type { ModuleFallback, ModuleHttp } from '../src/module-routes.ts';
import { hynixHttp } from '../src/hynix/module-http.ts';
import { monitorHttp } from '../src/monitor/http.ts';
import { createReadTokens } from '../src/read-token.ts';
import { declareExecutorModule } from '../src/executor-module.ts';
import { assembleExecutorModules } from '../src/service/executor-modules.ts';
import { registerModuleHttp } from '../src/service/module-routes.ts';
import { executorSessionId } from '../src/sessions.ts';
import { createHarness } from './harness.ts';

const SESSION = 'module-http-session';
const ACCOUNT = 'private-module-account';

async function withModule(routes: Omit<ModuleHttp, 'key' | 'enabled'>, exercise: (options: {
  base: string;
  cookie: string;
  token: string;
}) => Promise<void>, shell?: ExecutorShell): Promise<void> {
  const harness = createHarness();
  const tokens = createReadTokens({ dir: harness.dir, log: () => {} });
  const server = createExecutorServer({
    executor: harness.ex, accessToken: 'module-http-login', session: SESSION, readTokens: tokens, log: () => {},
    moduleHttp: registerModuleHttp([{ key: 'fixture', enabled: () => true, ...routes }]), shell,
  });
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const token = tokens.generate({ name: 'module fixture', scopes: ['public'] }).token;
    await exercise({ base: 'http://127.0.0.1:' + port, cookie: sessionCookieName(port) + '=' + SESSION, token });
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    harness.dispose();
  }
}

test('模块路由：精确入口、原始参数、最长前缀和注册冲突', () => {
  const exact = () => ({ status: 200, body: 'exact' });
  const pattern = () => ({ status: 200, body: 'pattern' });
  const fallback = () => ({ status: 404, body: 'fallback' });
  const specific = () => ({ status: 405, body: 'specific' });
  const module: ModuleHttp = {
    key: 'fixture', enabled: () => true,
    routes: [
      { method: 'PUT', path: '/api/example/fixed', handle: exact },
      { method: 'PUT', path: /\/api\/example\/([^/]+)/, handle: pattern },
      { method: 'PUT', path: /\/api\/example\/command\/(set|settings)/i, handle: pattern },
    ],
    fallbacks: [{ prefix: '/api/example/', handle: fallback }, { prefix: '/api/example/nested/', handle: specific }],
  };
  const registered = registerModuleHttp([module]);
  assert.equal(registered.match('PUT', '/api/example/fixed')?.handle, exact);
  assert.deepEqual(registered.match('PUT', '/api/example/encoded%2Fpart')?.params, ['encoded%2Fpart']);
  assert.deepEqual(registered.match('PUT', '/api/example/command/SETTINGS')?.params, ['SETTINGS']);
  assert.equal(registered.match('PUT', '/api/example/fixed/extra')?.handle, fallback);
  assert.equal(registered.match('HEAD', '/api/example/nested/fixed')?.handle, specific);
  assert.equal(registered.match('GET', '/api/examples/fixed'), undefined);
  assert.throws(() => registerModuleHttp([{ ...module, routes: [...module.routes, module.routes[1]!] }]), /重复的模块路由/);
  assert.throws(() => registerModuleHttp([{ ...module, routes: [{ method: 'GET', path: /\/api\/example\/fixed/y, handle: exact }] }]), /不能使用 g 或 y/);
  assert.throws(() => registerModuleHttp([{ ...module, fallbacks: [...module.fallbacks!, module.fallbacks![0]!] }]), /重复的模块路由前缀/);

  assert.throws(() => registerModuleHttp([{ ...module, routes: [{ method: 'GET', path: '/api/example?from=query', handle: exact }] }]),
    /模块路由路径无效：fixture/);
  assert.throws(() => registerModuleHttp([{ ...module, fallbacks: [{ prefix: '/api/example' as ModuleFallback['prefix'], handle: fallback }] }]),
    /模块路由前缀无效：fixture/);
  assert.throws(() => registerModuleHttp([{ ...module, fallbacks: [{ prefix: '/api/example/', handle: true as unknown as ModuleFallback['handle'] }] }]),
    /模块回退处理器无效：fixture/);

  const options = { configKey: 'options', switchKey: 'options' } as const;
  const descriptor = { ...options, shell: { key: 'options' }, busy: () => ['仍有委托'] } as const;
  const declared = declareExecutorModule('executor', { ...options, shell: 'options', busy: 'required' }, descriptor);
  const modules = assembleExecutorModules({
    optionsApi: declared,
    observer: declareExecutorModule('executor', { shell: 'varScreener' }, { shell: { key: 'varScreener', enabled: () => undefined } }),
  });
  assert.deepEqual(modules.probes.options?.(), ['仍有委托']);
  assert.deepEqual(modules.shell(), { modules: { options: true }, monitor: null });
  assert.throws(() => assembleExecutorModules({
    first: declared,
    second: declareExecutorModule('executor', { shell: 'options' }, { shell: descriptor.shell }),
  }), /重复的模块页面标志/);
  assert.throws(() => assembleExecutorModules({
    first: declared,
    second: declareExecutorModule('executor', options, options),
  }), /重复的模块开关/);
  assert.throws(() => assembleExecutorModules({
    first: declareExecutorModule('executor', { ...options, configKey: 'oil' }, { ...options, configKey: 'oil' }),
  }), /模块配置和开关键不一致/);
  assert.throws(() => assembleExecutorModules({
    options: declareExecutorModule('executor', { ...options, configKey: 'ondo', busy: 'required' }, { ...options, configKey: 'ondo', busy: () => [] }),
  }), /模块配置和开关键不一致：options/);
});

test('模块 HTTP：PUT 仍经过会话与请求标记，读令牌只有白名单且应答脱敏', { timeout: 15_000 }, async () => {
  let writes = 0;
  let reads = 0;
  await withModule({
    routes: [
      { method: 'PUT', path: /^\/api\/example\/(.+)$/, async handle(request) {
        assert.equal(request.access, 'session');
        assert.equal(request.sessionId, executorSessionId(SESSION));
        const value = await request.readJson({ maxBytes: 24, tooLarge: '本设置不能超过 24 字节' });
        writes++;
        return { status: 200, body: { param: request.params[0], value } };
      } },
      { method: 'GET', path: '/api/observe', handle: () => ({ status: 200, body: 'must not shadow shared execution' }) },
      { method: 'GET', path: '/api/var-screener', handle(request) {
        reads++;
        return { status: 200, body: { access: request.access, hasSession: 'sessionId' in request, accountId: ACCOUNT } };
      } },
    ],
    fallbacks: [{ prefix: '/api/example/', handle: request => ({ status: 405, body: { method: request.method } }) }],
  }, async ({ base, cookie, token }) => {
    const path = base + '/api/example/a%2Fb';
    const headers = { 'content-type': 'application/json', 'x-pa-executor': '1' };
    const put = (auth: Record<string, string>, body: string) => fetch(path, { method: 'PUT', headers: { ...headers, ...auth }, body });
    assert.equal((await put({}, '{}')).status, 401);
    assert.equal((await put({ cookie, 'x-pa-executor': '0' }, '{}')).status, 403);
    assert.equal((await put({ authorization: 'Bearer ' + token }, '{}')).status, 403);
    const rejected = await put({ cookie }, JSON.stringify('x'.repeat(24)));
    assert.equal(rejected.status, 413);
    assert.equal(rejected.headers.get('connection'), 'close');
    assert.deepEqual(await rejected.json(), { code: 'body_too_large', message: '本设置不能超过 24 字节' });
    assert.equal(writes, 0);
    const saved = await put({ cookie }, '{"ok":true}');
    assert.equal(saved.status, 200);
    assert.deepEqual(await saved.json(), { param: 'a%2Fb', value: { ok: true } });
    assert.equal(writes, 1);
    const unmatched = await fetch(path, { headers: { cookie } });
    assert.equal(unmatched.status, 405);
    assert.deepEqual(await unmatched.json(), { method: 'GET' });
    assert.equal((await fetch(base + '/api/other', { headers: { cookie } })).status, 404);
    const shared = await fetch(base + '/api/observe?venue=unknown', { headers: { cookie } });
    assert.equal(shared.status, 400);
    assert.deepEqual(await shared.json(), { code: 'venue', message: '交易所无效' });

    const shell = await (await fetch(base + '/api/shell', { headers: { cookie } })).json() as { modules: unknown; monitor: unknown };
    assert.deepEqual(shell.modules, { oil: false, options: false, asset: false, crossex: false, ondo: false, news: true, varlighter: false, mev: false, fundingbook: false, asterWick: false });
    assert.deepEqual(shell.monitor, { perpetual: { enabled: false, revision: 4 } });

    const first = await fetch(base + '/api/var-screener', { headers: { cookie, 'x-pa-read-cache': '1' } });
    assert.deepEqual(await first.json(), { access: 'session', hasSession: true, accountId: ACCOUNT });
    const version = first.headers.get('x-pa-read-version');
    assert.ok(version);
    const same = await fetch(base + '/api/var-screener', { headers: { cookie, 'x-pa-read-cache': version } });
    assert.equal(same.status, 204);
    const authorization = 'Bearer ' + token;
    assert.equal((await fetch(base + '/api/var-screener?extra=1', { headers: { authorization } })).status, 403);
    const read = await fetch(base + '/api/var-screener', { headers: { authorization, 'x-pa-read-cache': version } });
    assert.equal(read.status, 200);
    assert.equal(read.headers.get('x-pa-read-version'), null);
    const body = await read.json() as { access: string; hasSession: boolean; accountId: string };
    assert.equal(body.access, 'read-token');
    assert.equal(body.hasSession, false);
    assert.match(body.accountId, /^acct-[a-f0-9]{8}$/);
    assert.equal(reads, 3);
  }, () => ({ modules: { news: true }, monitor: { perpetual: { enabled: false, revision: 4 } } }));
});

test('模块 HTTP：仅在应答前复核有效性，保留 SSE gzip、关闭通知和结果未知断连', { timeout: 15_000 }, async () => {
  let revision = 0;
  let wake!: () => void;
  let release!: () => void;
  let onClose!: () => void;
  let failStart!: () => void;
  let onFailedClose!: () => void;
  const failedStart = new Promise<void>(resolve => { failStart = resolve; });
  const failedClosed = new Promise<void>(resolve => { onFailedClose = resolve; });
  const entered = new Promise<void>(resolve => { wake = resolve; });
  const pending = new Promise<void>(resolve => { release = resolve; });
  const closed = new Promise<void>(resolve => { onClose = resolve; });
  let opened = 0;
  let sent = 0;
  await withModule({
    routes: [
      { method: 'GET', path: '/api/example/late', async handle(request) {
        const observed = revision;
        request.guardReply(() => observed === revision ? undefined : { status: 409, body: { code: 'monitor_changed' } });
        wake();
        await pending;
        return { status: 200, body: { old: true } };
      } },
      { method: 'GET', path: '/api/example/stream', handle(request) {
        if (request.url.searchParams.has('paused')) request.guardReply(() => ({ status: 423, body: { code: 'monitor_disabled' } }));
        return { kind: 'sse', start(stream) {
          opened++;
          stream.signal.addEventListener('abort', onClose, { once: true });
          stream.write('data: {"ready":true}\n\n');
        } };
      } },
      { method: 'GET', path: '/api/example/failing-stream', handle() {
        return { kind: 'sse', async start(stream) {
          stream.signal.addEventListener('abort', onFailedClose, { once: true });
          stream.write('data: ready\n\n');
          await failedStart;
          throw new Error('fixture start failed');
        } };
      } },
      { method: 'GET', path: '/api/example/late-stream', timeoutMs: 10, async handle({ signal }) {
        await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
        return { kind: 'sse', start() { opened++; } };
      } },
      { method: 'POST', path: '/api/example/unknown', async handle(request) {
        await request.readJson();
        sent++;
        return { kind: 'disconnect' };
      } },
    ],
  }, async ({ base, cookie, token }) => {
    const first = fetch(base + '/api/example/late', { headers: { cookie } });
    await entered;
    revision++;
    release();
    const stale = await first;
    assert.equal(stale.status, 409);
    assert.deepEqual(await stale.json(), { code: 'monitor_changed' });
    assert.equal((await fetch(base + '/api/example/stream', { headers: { authorization: 'Bearer ' + token } })).status, 403);
    assert.equal((await fetch(base + '/api/example/stream?paused', { headers: { cookie } })).status, 423);
    const timedOut = await fetch(base + '/api/example/late-stream', { headers: { cookie } });
    assert.equal(timedOut.status, 504);
    assert.deepEqual(await timedOut.json(), { code: 'timeout', message: '事件流启动超时' });
    assert.equal(opened, 0);
    const stream = await fetch(base + '/api/example/stream', { headers: { cookie, 'accept-encoding': 'gzip' } });
    assert.equal(stream.headers.get('content-type'), 'text/event-stream; charset=utf-8');
    assert.equal(stream.headers.get('content-encoding'), 'gzip');
    assert.equal(stream.headers.get('cache-control'), 'no-store, no-transform');
    const reader = stream.body!.getReader();
    const frame = 'data: {"ready":true}\n\n';
    let received = '';
    while (received.length < frame.length) {
      const part = await reader.read();
      assert.equal(part.done, false);
      received += Buffer.from(part.value!).toString();
    }
    assert.equal(received, frame);
    await reader.cancel();
    await closed;
    assert.equal(opened, 1);
    const failing = await fetch(base + '/api/example/failing-stream', { headers: { cookie, 'accept-encoding': 'identity' } });
    assert.equal(failing.status, 200);
    failStart();
    await assert.rejects(failing.text(), TypeError);
    await failedClosed;
    await assert.rejects(fetch(base + '/api/example/unknown', {
      method: 'POST', headers: { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' }, body: '{}',
    }), TypeError);
    assert.equal(sent, 1);
  });
});


test('已装配的公开路径保留海力士分块请求 413 和行情展示 POST 缓存', { timeout: 15_000 }, async () => {
  let writes = 0;
  const hynix = hynixHttp({
    market: () => ({}), state: () => ({}),
    saveBalanceSettings: body => { writes++; return body; },
  });
  const monitor = monitorHttp({
    state: () => ({ markets: ['perpetual'] }), quote: () => null, candles: () => null,
    perpetual: () => ({ snapshot: () => null, summary: () => null, marketMetrics: async body => body }),
  });
  await withModule({ routes: [...hynix.routes, ...monitor.routes], fallbacks: monitor.fallbacks }, async ({ base, cookie }) => {
    const headers = { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' };
    const settings = base + '/api/hynix/balance/settings';
    const rejected = await new Promise<{ status?: number; connection?: string; body: string }>((resolve, reject) => {
      const request = httpRequest(settings, { method: 'POST', headers }, response => {
        let body = '';
        response.setEncoding('utf8');
        response.on('data', chunk => { body += chunk; });
        response.on('error', reject);
        response.on('end', () => resolve({ status: response.statusCode, connection: response.headers.connection, body }));
      });
      request.on('error', reject);
      request.write('{"input":"');
      request.write('x'.repeat(17_000));
      request.end('"}');
    });
    assert.equal(rejected.status, 413);
    assert.equal(rejected.connection, 'close');
    assert.deepEqual(JSON.parse(rejected.body), { code: 'body_too_large', message: '请求体过大' });
    assert.equal(writes, 0);
    const saved = await fetch(settings, { method: 'POST', headers, body: '{}' });
    assert.equal(saved.status, 200);
    assert.deepEqual(await saved.json(), {});
    assert.equal(writes, 1);

    const metrics = (body: string, version: string) => fetch(base + '/api/monitor/perpetual/metrics', {
      method: 'POST', headers: { ...headers, 'x-pa-read-cache': version }, body,
    });
    const first = await metrics('{"pairs":[]}', '1');
    assert.equal(first.status, 200);
    assert.deepEqual(await first.json(), { pairs: [] });
    const version = first.headers.get('x-pa-read-version');
    assert.ok(version);
    assert.equal((await metrics('{ "pairs" : [] }', version)).status, 204, '缓存按解析后的请求正文匹配');
    const changed = await metrics('{"pairs":[1]}', version);
    assert.equal(changed.status, 200);
    assert.deepEqual(await changed.json(), { pairs: [1] });
  });
});
