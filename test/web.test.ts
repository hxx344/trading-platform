// The built page: what the loader accepts and refuses, how the server hands it out, and the page's request-id rule.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import ts from 'typescript';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { createExecutorServer } from './executor-http-fixture.ts';
import { newsHttp } from '../src/service/news.ts';
import { registerModuleHttp } from '../src/service/module-routes.ts';
import { UUID } from '../src/contracts.ts';
import { APP_HEADERS, PAGE_HEADERS } from '../src/http-public.ts';
import { WEB_DIST, checkIndexHtml, loadWebApp } from '../src/web-assets.ts';
import { RequestIds, newRequestId } from '../web/src/shared/request-ids.ts';
import { ApiError, api } from '../web/src/api.ts';
import { bindAccounts, createHarness } from './harness.ts';

const INDEX = '<!doctype html><title>t</title><script type="module" crossorigin src="/assets/index-a1.js"></script><link rel="stylesheet" crossorigin href="/assets/index-b2.css">';

function fixture(edit?: (dir: string) => void): string {
  const dir = mkdtempSync(join(tmpdir(), 'tp-web-'));
  mkdirSync(join(dir, 'assets'));
  writeFileSync(join(dir, 'index.html'), INDEX);
  writeFileSync(join(dir, 'assets', 'index-a1.js'), 'console.info(1);');
  writeFileSync(join(dir, 'assets', 'index-b2.css'), 'body{margin:0}');
  edit?.(dir);
  return dir;
}
function refused(edit: (dir: string) => void, pattern: RegExp): void {
  const dir = fixture(edit);
  try { assert.throws(() => loadWebApp(dir), pattern); } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('页面文件：加载构建产物，按扩展名给出类型', () => {
  const dir = fixture();
  try {
    const app = loadWebApp(dir);
    assert.equal(app.index.toString('utf8'), INDEX);
    assert.deepEqual([...app.assets].map(([name, asset]) => [name, asset.type]), [['index-a1.js', 'text/javascript; charset=utf-8'], ['index-b2.css', 'text/css; charset=utf-8']]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('页面文件：缺失、内联脚本或样式、引用缺失、非普通文件与未知类型都拒绝', () => {
  refused(dir => rmSync(join(dir, 'index.html')), /页面文件缺失：index\.html（先运行 pnpm build:web）/);
  refused(dir => writeFileSync(join(dir, 'index.html'), `${INDEX}<script>alert(1)</script>`), /内联脚本/);
  refused(dir => writeFileSync(join(dir, 'index.html'), `${INDEX}<style>body{}</style>`), /内联样式/);
  refused(dir => writeFileSync(join(dir, 'index.html'), `${INDEX}<div style="color:red"></div>`), /内联样式属性或事件处理/);
  refused(dir => writeFileSync(join(dir, 'index.html'), `${INDEX}<img src="x" onerror="alert(1)">`), /内联样式属性或事件处理/);
  refused(dir => rmSync(join(dir, 'assets', 'index-b2.css')), /页面引用的文件缺失：assets\/index-b2\.css/);
  refused(dir => symlinkSync(join(dir, 'index.html'), join(dir, 'assets', 'link.js')), /不是普通文件：assets\/link\.js/);
  refused(dir => mkdirSync(join(dir, 'assets', 'nested.js')), /不是普通文件：assets\/nested\.js/);
  refused(dir => writeFileSync(join(dir, 'assets', 'page.html'), ''), /名或类型不受支持：assets\/page\.html/);
  refused(dir => writeFileSync(join(dir, 'assets', 'js'), ''), /名或类型不受支持：assets\/js/);
  refused(dir => writeFileSync(join(dir, 'assets', 'x.constructor'), ''), /名或类型不受支持：assets\/x\.constructor/);
  refused(dir => { rmSync(join(dir, 'index.html')); symlinkSync(join(dir, 'assets', 'index-a1.js'), join(dir, 'index.html')); }, /不是普通文件：index\.html/);
});

test('页面文件：仓库里的构建产物能通过同一检查', { skip: existsSync(join(WEB_DIST, 'index.html')) ? false : '未构建（pnpm build:web）' }, () => {
  const app = loadWebApp();
  assert.ok(app.assets.size >= 2, '至少一个脚本和一个样式');
  assert.doesNotThrow(() => checkIndexHtml(app.index.toString('utf8')));
});

test('页面文件：资源数量达到 256 上限可加载，超过上限时拒绝', () => {
  const okDir = fixture(dir => {
    for (let i = 0; i < 254; i++) writeFileSync(join(dir, 'assets', `extra-${i}.js`), '');
  });
  try {
    assert.equal(loadWebApp(okDir).assets.size, 256);
  } finally {
    rmSync(okDir, { recursive: true, force: true });
  }
  refused(dir => {
    for (let i = 0; i < 255; i++) writeFileSync(join(dir, 'assets', `extra-${i}.js`), '');
  }, /页面文件过多（257 个）/);
});

test('HTTP：构建出的页面与 /assets 须登录，页面 CSP 不放行内联脚本和样式', async () => {
  const css = '.panel{display:block}'.repeat(80);
  const dir = fixture(dir => writeFileSync(join(dir, 'assets', 'index-b2.css'), css));
  const h = createHarness();
  bindAccounts(h.ex);
  const server = createExecutorServer({ executor: h.ex, accessToken: 'web-access-token-0001', session: 'web-session-value-0001', app: loadWebApp(dir) });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    assert.equal((await fetch(`${base}/`)).status, 401);
    const anonymous = await fetch(`${base}/assets/index-a1.js`);
    assert.equal(anonymous.status, 401);
    assert.doesNotMatch(await anonymous.text(), /console/);
    const login = await fetch(`${base}/login?token=web-access-token-0001`, { redirect: 'manual' });
    const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0]!;

    const page = await fetch(`${base}/`, { headers: { cookie } });
    assert.equal(page.status, 200);
    assert.equal(await page.text(), INDEX);
    const csp = page.headers.get('content-security-policy') ?? '';
    assert.match(csp, /script-src 'self';/);
    assert.match(csp, /style-src 'self';/);
    assert.match(csp, /connect-src 'self' https:\/\/ethereum-rpc\.publicnode\.com https:\/\/eth\.llamarpc\.com https:\/\/1rpc\.io https:\/\/eth\.drpc\.org;/);
    assert.match(csp, /base-uri 'none'/);
    assert.doesNotMatch(csp, /unsafe-inline/);
    assert.doesNotMatch(csp, /\bhttps:(?:\s|;|$)/);
    assert.equal(page.headers.get('cache-control'), 'no-store');
    assert.equal(page.headers.get('x-frame-options'), 'DENY');

    const script = await fetch(`${base}/assets/index-a1.js`, { headers: { cookie } });
    assert.equal(script.status, 200);
    assert.equal(await script.text(), 'console.info(1);');
    assert.equal(script.headers.get('content-type'), 'text/javascript; charset=utf-8');
    assert.equal(script.headers.get('cache-control'), 'private, max-age=31536000, immutable');
    assert.equal(script.headers.get('x-content-type-options'), 'nosniff');
    for (const [accept, encoding] of [['gzip', 'gzip'], ['br, *;q=0.5', 'gzip'], ['*;q=1, gzip;q=0', null], ['br', null], ['gzip;q=.3, identity;q=1', null]] as const) {
      const style = await fetch(`${base}/assets/index-b2.css`, { headers: { cookie, 'accept-encoding': accept } });
      assert.equal(style.headers.get('content-encoding'), encoding, accept);
      assert.equal(style.headers.get('vary'), 'Accept-Encoding');
      assert.equal(Number(style.headers.get('content-length')) < css.length, encoding === 'gzip');
      assert.equal(await style.text(), css);
    }
    assert.equal((await fetch(`${base}/assets/index-b2.css`, { headers: { cookie, 'accept-encoding': '*;q=0' } })).status, 406);
    assert.equal((await fetch(`${base}/assets/index-b2.css`, { headers: { 'accept-encoding': 'gzip' } })).status, 401);
    assert.equal((await fetch(`${base}/assets/missing.js`, { headers: { cookie } })).status, 404);
    assert.equal((await fetch(`${base}/assets/%2e%2e%2findex.html`, { headers: { cookie } })).status, 404);
    assert.equal((await fetch(`${base}/assets/x/index-a1.js`, { headers: { cookie } })).status, 404);
    assert.equal((await fetch(`${base}/assets/index-a1.js`, { method: 'POST', headers: { cookie } })).status, 404);
    // The JSON API is unchanged.
    assert.equal((await fetch(`${base}/api/state`, { headers: { cookie } })).status, 200);
  } finally {
    await new Promise(resolve => server.close(resolve));
    h.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('页面导航只在会话内显示已接入模块和采集代次，免读账单、快讯与交易明细', async t => {
  const h = createHarness();
  t.after(() => h.dispose());
  const unread = () => assert.fail('导航不应读取业务视图');
  const server = createExecutorServer({ executor: h.ex, accessToken: 'shell-login', views: {
    moduleHttp: registerModuleHttp([newsHttp(() => ({ flash: unread, moves: unread }))]), oil: { market: unread, state: unread },
    monitor: { state: () => ({ markets: ['oil'], controls: { oil: { enabled: false, revision: 7, error: '仅监控页显示' } } }), quote: unread, candles: unread },
  } });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  assert.equal((await fetch(base + '/api/shell')).status, 401);
  const login = await fetch(base + '/login?token=shell-login', { redirect: 'manual' });
  const cookie = login.headers.getSetCookie()[0]!.split(';')[0]!;
  const reply = await fetch(base + '/api/shell', { headers: { cookie } });
  assert.equal(reply.status, 200);
  assert.equal(reply.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await reply.json(), {
    generation: h.ex.generation, retired: h.ex.retired, transport: 'simulated',
    modules: { oil: true, options: false, asset: false, news: true, varlighter: false, mev: false, fundingbook: false },
    monitor: { oil: { enabled: false, revision: 7 } },
  });
});

test('页面请求号：应答前重试沿用同一编号；有应答（含拒绝）或输入变化后换新编号；格式是服务端接受的 UUID', async () => {
  const ids = new Set(Array.from({ length: 200 }, () => newRequestId()));
  assert.equal(ids.size, 200);
  for (const id of ids) assert.match(id, UUID);

  const requests = new RequestIds();
  const first = requests.idFor('p1:1');
  assert.equal(requests.idFor('p1:1'), first, '没有应答时沿用');
  assert.notEqual(requests.idFor('p1:0'), first, '另一个动作另起编号');
  const config = requests.idFor('config:p1', '{"batchNotional":"100"}');
  assert.notEqual(requests.idFor('config:p1', '{"batchNotional":"200"}'), config, '输入变化另起编号');

  const seen: string[] = [];
  const lost = new Error('网络中断');
  await assert.rejects(requests.run('restart:x', '', async id => { seen.push(id); throw lost; }));
  await assert.rejects(requests.run('restart:x', '', async id => { seen.push(id); throw Object.assign(new Error('拒绝'), { status: 409 }); }));
  await requests.run('restart:x', '', async id => { seen.push(id); });
  await requests.run('restart:x', '', async id => { seen.push(id); });
  assert.equal(seen[0], seen[1], '结果未知（无状态码）后重试沿用同一编号');
  assert.notEqual(seen[2], seen[1], '收到拒绝后下一次是新请求');
  assert.notEqual(seen[3], seen[2], '成功后下一次是新请求');
});

test('页面请求号：传入 settles 时只有它认可的拒绝才换编号（原油确认：结果未知后 401/5xx/编号被占用都沿用原编号）', async () => {
  const requests = new RequestIds();
  const seen: string[] = [];
  const refused = (status: number, code?: string) => Object.assign(new Error('拒绝'), { status, code });
  const settles = (error: unknown) => { const { status, code } = error as { status?: number; code?: string }; return (status === 400 || status === 409) && code !== 'request_reused'; };
  for (const error of [new Error('网络中断'), refused(503), refused(401), refused(409, 'request_reused'), refused(409, 'preview_invalid')]) {
    await assert.rejects(requests.run('confirm', 'p1', async id => { seen.push(id); throw error; }, settles));
  }
  await requests.run('confirm', 'p1', async id => { seen.push(id); }, settles);
  assert.equal(new Set(seen.slice(0, 5)).size, 1, '确认流程自己的拒绝之前一直沿用同一编号');
  assert.notEqual(seen[5], seen[4], '确认流程拒绝后下一次是新请求');
});

test('页面请求层：网络错误、超时与读响应体时中断都不带状态码（结果未知）；拒绝带状态码；写入仅 204/空体算成功，非空不可读 200 按结果未知处理', async () => {
  const original = globalThis.fetch;
  const seen: { url: string; init: RequestInit }[] = [];
  const reply = (handler: (init: RequestInit) => Promise<Response>) => { globalThis.fetch = (async (url: string, init: RequestInit) => { seen.push({ url, init }); return handler(init); }) as typeof fetch; };
  const hang = (init: RequestInit) => new Promise<never>((_, reject) => init.signal!.addEventListener('abort', () => reject(init.signal!.reason)));
  const statusOf = (error: unknown) => (error as { status?: unknown }).status;
  try {
    reply(async () => { throw new TypeError('Failed to fetch'); });
    await assert.rejects(api('/api/x', { body: {} }), (error: unknown) => statusOf(error) === undefined && /Failed to fetch/.test((error as Error).message));

    reply(hang);
    await assert.rejects(api('/api/x', { body: {}, timeoutMs: 20 }), (error: unknown) => statusOf(error) === undefined && /请求超时，结果未知/.test((error as Error).message));

    // Headers arrived, the body did not before the timeout.
    reply(async init => new Response(new ReadableStream({ start(controller) { init.signal!.addEventListener('abort', () => controller.error(init.signal!.reason)); } }), { status: 200 }));
    await assert.rejects(api('/api/x', { body: {}, timeoutMs: 20 }), (error: unknown) => statusOf(error) === undefined);

    reply(async () => Response.json({ code: 'takeover_refused', message: '两侧持仓不对冲' }, { status: 409 }));
    await assert.rejects(api('/api/x', { body: {} }), (error: unknown) => error instanceof ApiError && error.status === 409 && error.code === 'takeover_refused' && error.message === '两侧持仓不对冲');
    reply(async () => new Response('<html>bad gateway</html>', { status: 502 }));
    await assert.rejects(api('/api/x', { body: {} }), (error: unknown) => error instanceof ApiError && error.status === 502 && /HTTP 502/.test(error.message));

    reply(async () => new Response(null, { status: 204 }));
    assert.deepEqual(await api('/api/x', { body: {} }), {}, '写入返回 204 空响应体仍算成功');
    reply(async () => new Response('not json', { status: 200 }));
    await assert.rejects(api('/api/x', { body: {} }), (error: unknown) => statusOf(error) === undefined && /响应无法解析，结果未知/.test((error as Error).message), '写入返回非空损坏响应体按结果未知处理');
    await assert.rejects(api('/api/state'), (error: unknown) => statusOf(error) === undefined && /响应无法解析/.test((error as Error).message), '读取没有结果，按读取失败处理');
    reply(async () => Response.json({ ok: 1 }));
    assert.deepEqual(await api('/api/state'), { ok: 1 });
    const [write, read] = [seen.at(-3)!.init, seen.at(-1)!.init];
    assert.equal(write.method, 'POST');
    assert.equal((write.headers as Record<string, string>)['x-pa-executor'], '1');
    assert.equal(read.method, undefined);
  } finally { globalThis.fetch = original; }
});

test('页面地址：#/overview、#/status 与 #/settings 分别打开总览驾驶舱、运行状态与设置；已下线的配对地址 #/pair/<配对> 与其他未知地址都回到总览驾驶舱', async () => {
  const { parseRoute } = await import('../web/src/route-parse.ts');
  assert.deepEqual(parseRoute(''), { page: 'overview' });
  assert.deepEqual(parseRoute('#/'), { page: 'overview' });
  assert.deepEqual(parseRoute('#/overview'), { page: 'overview' });
  assert.deepEqual(parseRoute('#/status'), { page: 'status' });
  assert.deepEqual(parseRoute('#/logs'), { page: 'logs' });
  assert.deepEqual(parseRoute('#/settings'), { page: 'settings' });
  assert.deepEqual(parseRoute('#/settings/x'), { page: 'overview' });
  assert.deepEqual(parseRoute('#/oil'), { page: 'oil' });
  assert.deepEqual(parseRoute('#/oil/x'), { page: 'overview' });
  assert.deepEqual(parseRoute('#/hynix'), { page: 'hynix' });
  assert.deepEqual(parseRoute('#/monitor'), { page: 'monitor' });
  assert.deepEqual(parseRoute('#/monitor/x'), { page: 'overview' });
  assert.deepEqual(parseRoute('#/perpetual'), { page: 'perpetual' });
  assert.deepEqual(parseRoute('#/perpetual/'), { page: 'perpetual' });
  assert.deepEqual(parseRoute('#/perpetual/x'), { page: 'overview' });
  assert.deepEqual(parseRoute('#/asset'), { page: 'asset' });
  assert.deepEqual(parseRoute('#/asset/x'), { page: 'overview' });
  assert.deepEqual(parseRoute('#/positions'), { page: 'positions' });
  assert.deepEqual(parseRoute('#/positions/x'), { page: 'overview' });
  assert.deepEqual(parseRoute('#/options'), { page: 'options', tab: 'desk' });
  assert.deepEqual(parseRoute('#/options/positions'), { page: 'options', tab: 'positions' });
  assert.deepEqual(parseRoute('#/options/orders'), { page: 'options', tab: 'orders' });
  assert.deepEqual(parseRoute('#/options/performance'), { page: 'options', tab: 'performance' });
  assert.deepEqual(parseRoute('#/options/rfq'), { page: 'options', tab: 'rfq' });
  assert.deepEqual(parseRoute('#/options/iv'), { page: 'options', tab: 'iv' });
  assert.deepEqual(parseRoute('#/options/x'), { page: 'overview' });
  assert.deepEqual(parseRoute('#/crossex'), { page: 'crossex' });
  for (const hash of ['#/crossex/trade', '#/crossex/settings']) assert.deepEqual(parseRoute(hash), { page: 'overview' }, hash);
  assert.deepEqual(parseRoute('#/cap-yt'), { page: 'cap-yt', tab: 'overview' });
  assert.deepEqual(parseRoute('#/cap-yt/'), { page: 'cap-yt', tab: 'overview' });
  assert.deepEqual(parseRoute('#/cap-yt/hedge'), { page: 'cap-yt', tab: 'hedge' });
  assert.deepEqual(parseRoute('#/cap-yt/market'), { page: 'cap-yt', tab: 'market' });
  assert.deepEqual(parseRoute('#/cap-yt/dump'), { page: 'cap-yt', tab: 'dump' });
  assert.deepEqual(parseRoute('#/cap-yt/alerts'), { page: 'cap-yt', tab: 'alerts' });
  for (const hash of ['#/cap-yt/overview', '#/cap-yt/unknown', '#/cap-yt/hedge/x', '#/cap-yt?tab=hedge']) {
    assert.deepEqual(parseRoute(hash), { page: 'overview' }, hash);
  }
  for (const hash of ['#/pair', '#/pair/', '#/pair/p_1-a', '#/pair/%E0%A4%A']) assert.deepEqual(parseRoute(hash), { page: 'overview' }, hash);
  assert.deepEqual(parseRoute('#/other'), { page: 'overview' });
});

test('历史列表合并：滑出最新页的记录保留；加载过更早页后最新页与已显示的没有交集且后面还有记录时，从最新页重新开始', async () => {
  const { emptyHistory, mergeLive, mergeOlder } = await import('../web/src/shared/history-merge.ts');
  type R = { id: string; v?: number };
  const ids = (view: { rows: Map<string, R> }) => [...view.rows.keys()].sort();
  let view = mergeLive(emptyHistory<R>(), { items: [{ id: 'e' }, { id: 'd' }], next: 'c1' });
  assert.equal(view.next, 'c1');
  view = mergeOlder(view, 'c1', { items: [{ id: 'c' }, { id: 'b' }], next: 'b1' });
  assert.deepEqual([ids(view), view.next, view.olderLoaded], [['b', 'c', 'd', 'e'], 'b1', true]);
  // One new row: d slides off the live page but stays; "load older" still continues from the older pages.
  view = mergeLive(view, { items: [{ id: 'f' }, { id: 'e', v: 2 }], next: 'e1' });
  assert.deepEqual([ids(view), view.next, view.rows.get('e')!.v], [['b', 'c', 'd', 'e', 'f'], 'b1', 2]);
  // A late older page, read from a cursor the list has left, is dropped.
  assert.equal(mergeOlder(view, 'c1', { items: [{ id: 'z' }], next: null }), view);
  // More than a page of new rows (after the page sat in the background): rows between were never read.
  view = mergeLive(view, { items: [{ id: 'j' }, { id: 'i' }], next: 'i1' });
  assert.deepEqual([ids(view), view.next, view.olderLoaded], [['i', 'j'], 'i1', false]);
  // A complete first page is authoritative, including after deletion or the retention cutoff.
  const whole = mergeLive(view, { items: [{ id: 'k' }], next: null });
  assert.deepEqual(ids(whole), ['k']);
  assert.deepEqual(ids(mergeLive(whole, { items: [], next: null })), []);
});

const REPO_ROOT = join(import.meta.dirname, '..');
const readWebSrc = (rel: string): string => readFileSync(join(REPO_ROOT, 'web', 'src', rel), 'utf8');
const staticModuleImports = (source: string): string[] => {
  const file = ts.createSourceFile('entry.tsx', source, ts.ScriptTarget.Latest);
  const specs: string[] = [];
  for (const node of file.statements) {
    if (!ts.isImportDeclaration(node) || !ts.isStringLiteralLike(node.moduleSpecifier) || node.importClause?.isTypeOnly) continue;
    const named = node.importClause?.namedBindings;
    const hasValueBinding = !node.importClause || Boolean(node.importClause.name)
      || (named && ts.isNamespaceImport(named))
      || (named && ts.isNamedImports(named) && named.elements.some(el => !el.isTypeOnly));
    if (hasValueBinding) specs.push(node.moduleSpecifier.text);
  }
  return specs;
};
const builtAssetImports = (assetText: string): string[] => {
  const deps = new Set<string>();
  for (const m of assetText.matchAll(/import\s*(?:\{[^}]*\}|[^;"\n]+)\s*from"\.\/([^"]+\.js)"|import"\.\/([^"]+\.js)"/g)) {
    const file = m[1] ?? m[2];
    if (file) deps.add(file);
  }
  return [...deps];
};

test('分包与公共提取：trading-shared 不含样式与原油专属代码，双腿页面解除对 OilPage 强依赖且各懒加载入口只保留类型/动态引用', () => {
  const shared = readWebSrc('dual-leg/trading-shared.tsx');
  assert.doesNotMatch(shared, /\.css['"]/, 'trading-shared.tsx 不应直接引入 CSS');
  for (const oilOnly of ['OIL_STATE_PATH', 'OIL_POSITIONS', 'BZUSDT', 'CLUSDT']) {
    assert.ok(!shared.includes(oilOnly), `trading-shared.tsx 不应包含原油专属标识：${oilOnly}`);
  }

  for (const [file, cssSpec] of [
    ['dual-leg/OilPage.tsx', './trading.css'],
    ['dual-leg/HynixPage.tsx', './trading.css'],
    ['dual-leg/GoldOilPage.tsx', './trading.css'],
    ['native-spread/NativeSpreadPage.tsx', '../dual-leg/trading.css'],
  ] as const) {
    assert.ok(staticModuleImports(readWebSrc(file)).includes(cssSpec), `${file} 须显式引入 trading.css`);
  }
  for (const [file, oilSpec] of [
    ['dual-leg/HynixPage.tsx', './OilPage.tsx'],
    ['dual-leg/HynixBalance.tsx', './OilPage.tsx'],
    ['dual-leg/GoldOilPage.tsx', './OilPage.tsx'],
    ['native-spread/NativeSpreadPage.tsx', '../dual-leg/OilPage.tsx'],
  ] as const) {
    const imports = staticModuleImports(readWebSrc(file));
    assert.ok(!imports.includes(oilSpec), `${file} 不得静态依赖 OilPage.tsx`);
  }

  const cases: { file: string; forbiddenStatic: string[]; requiredDynamic: string[] }[] = [
    { file: 'dual-leg/OilPage.tsx', forbiddenStatic: ['./OilRules.tsx', './OilPnl.tsx'], requiredDynamic: ['./OilRules.tsx', './OilPnl.tsx'] },
    { file: 'dual-leg/HynixPage.tsx', forbiddenStatic: ['./OilPage.tsx', './OilRules.tsx'], requiredDynamic: ['./OilRules.tsx'] },
    { file: 'native-spread/NativeSpreadPage.tsx', forbiddenStatic: ['../dual-leg/OilPage.tsx', '../monitor/MonitorVariationalSession.tsx', './NativeVenueAccount.tsx', './NativeHyperliquidAccount.tsx'], requiredDynamic: [] },
    { file: 'native-spread/NativeAccountsPage.tsx', forbiddenStatic: ['../dual-leg/OilPage.tsx', '../monitor/MonitorVariationalSession.tsx', './NativeVenueAccount.tsx', './NativeHyperliquidAccount.tsx'], requiredDynamic: ['../monitor/MonitorVariationalSession.tsx', './NativeVenueAccount.tsx', './NativeHyperliquidAccount.tsx'] },
    { file: 'options/OptionsPage.tsx', forbiddenStatic: ['./OptionsPerformance.tsx', './OptionsRfq.tsx', './OptionsIv.tsx'], requiredDynamic: ['./OptionsPerformance.tsx', './OptionsRfq.tsx', './OptionsIv.tsx'] },
    { file: 'monitor-perpetual/MonitorPerpetual.tsx', forbiddenStatic: ['./PerpetualQuality.tsx', './PerpetualFeeSettings.tsx', './PerpetualExecution.tsx', './PerpetualExit.tsx', './PerpetualManualPairs.tsx', './PerpetualPreferencesTransfer.tsx'], requiredDynamic: ['./PerpetualQuality.tsx', './PerpetualFeeSettings.tsx', './PerpetualExecution.tsx', './PerpetualExit.tsx', './PerpetualManualPairs.tsx', './PerpetualPreferencesTransfer.tsx'] },
    { file: 'asset/AssetPage.tsx', forbiddenStatic: ['./AssetConnections.tsx', './AssetImport.tsx'], requiredDynamic: ['./AssetConnections.tsx', './AssetImport.tsx'] },
    { file: 'crossex/CrossExPage.tsx', forbiddenStatic: ['./CrossExAccountPanel.tsx', './CrossExProgressPanel.tsx', './CrossExHistoryPanel.tsx', './CrossExAllTrades.tsx', './CrossExRebalanceCard.tsx'], requiredDynamic: ['./CrossExAccountPanel.tsx', './CrossExProgressPanel.tsx'] },
    { file: 'crossex/WorkbenchRecords.tsx', forbiddenStatic: ['./CrossExHistoryPanel.tsx', './CrossExAllTrades.tsx'], requiredDynamic: ['./CrossExHistoryPanel.tsx'] },
    { file: 'crossex/PairPicker.tsx', forbiddenStatic: ['./CrossExCustomPairPanel.tsx'], requiredDynamic: ['./CrossExCustomPairPanel.tsx'] },
    { file: 'ApyxPage.tsx', forbiddenStatic: ['./ApyxTradeTab.tsx', './ApyxWalletTab.tsx', './ApyxHistoryTab.tsx', './ApyxVaultOwnerPanel.tsx', './ApyxFlashLoopTab.tsx', './ApyxLoopVaultPanel.tsx', './ApyxVaultDeployPanel.tsx'], requiredDynamic: ['./ApyxTradeTab.tsx', './ApyxWalletTab.tsx', './ApyxHistoryTab.tsx', './ApyxVaultOwnerPanel.tsx', './ApyxFlashLoopTab.tsx', './ApyxLoopVaultPanel.tsx'] },
  ];

  for (const item of cases) {
    const src = readWebSrc(item.file);
    const imports = staticModuleImports(src);
    for (const mod of item.forbiddenStatic) {
      assert.ok(!imports.includes(mod), `${item.file} 不应存在静态值导入：${mod}`);
    }
    for (const mod of item.requiredDynamic) {
      assert.ok(src.includes(`import('${mod}')`), `${item.file} 须按需动态导入：${mod}`);
    }
    if (item.requiredDynamic.length > 0) {
      assert.ok(src.includes('LazyBoundary') && src.includes('Suspense'), `${item.file} 须为懒加载面板包上 LazyBoundary 与 Suspense`);
    }
  }

  const optionsSrc = readWebSrc('options/OptionsPage.tsx');
  assert.match(optionsSrc, /OptionsPerformance\.tsx[^\r\n]*memo\(m\.PerformancePane\)/);
  assert.match(optionsSrc, /OptionsIv\.tsx[^\r\n]*memo\(m\.IvPane\)/);
  assert.doesNotMatch(optionsSrc, /OptionsRfq\.tsx[^\r\n]*memo\(/, 'OptionsRfq 含 2 秒/过期时间渲染，不应套 memo');
  const perpSrc = readWebSrc('monitor-perpetual/MonitorPerpetual.tsx');
  assert.ok(perpSrc.includes('toolsVisited'), 'MonitorPerpetual 折叠工具区须按 toolsVisited 延后挂载');

  // #85 P1-1：ApyxPage 静态保留内存私钥备份与离线应急保底入口、4 页签 LazyBoundary 全部带 key、存在本机 pin 时预加载应急分包
  const apyxSrc = readWebSrc('ApyxPage.tsx');
  const apyxStatic = staticModuleImports(apyxSrc);
  assert.ok(apyxStatic.includes('./ApyxDeployMemoryBackup.tsx'), 'ApyxPage 须静态导入轻量级 ApyxDeployMemoryBackup');
  assert.ok(apyxStatic.includes('./ApyxOfflineEmergencyFallback.tsx'), 'ApyxPage 须静态导入最小离线冷钱包应急保底组件');
  assert.doesNotMatch(apyxSrc, /import\('\.\/ApyxVaultDeployPanel\.tsx'\)/, 'ApyxPage 不得懒挂载重型 ApyxVaultDeployPanel 承担内存备份');
  const apyxBoundaries = apyxSrc.match(/<LazyBoundary\b[^>]*>/g) ?? [];
  assert.ok(apyxBoundaries.length >= 6, 'ApyxPage 应包含全部 4 个页签与 2 个离线应急 LazyBoundary');
  for (const tag of apyxBoundaries) {
    assert.match(tag, /\bkey=/, `ApyxPage 每个 LazyBoundary 必须显式传 key 防跨页签错误串染：${tag}`);
  }
  assert.match(apyxSrc, /if \(offlineVaultPin\)\s+void import\('\.\/ApyxVaultOwnerPanel\.tsx'\)/, '存在 offlineVaultPin 时须后台预加载 CoW 应急台');
  assert.match(apyxSrc, /if \(offlineFlashPin\)\s+void import\('\.\/ApyxLoopVaultPanel\.tsx'\)/, '存在 offlineFlashPin 时须后台预加载循环贷应急台');

  // #85 P1-4：StepUpModal 随 KillSwitchDialog 静态打入主包，断网/版本切换时急停 2FA 仍秒开
  const appSrc = readWebSrc('App.tsx');
  const appStatic = staticModuleImports(appSrc);
  assert.ok(appStatic.includes('./shared/StepUpModal.tsx'), 'App.tsx 须静态导入 StepUpModal 防急停 2FA 断网失联');
  assert.doesNotMatch(appSrc, /import\('\.\/shared\/StepUpModal\.tsx'\)/, 'App.tsx 不得动态导入 StepUpModal');
  assert.match(appSrc, /StepUpUnavailableError/, 'StepUpModal 错误边界失败须抛具名 StepUpUnavailableError');
});

test('构建产物分包：目标页面静态依赖不包含已拆出的懒加载与重型子模块', { skip: existsSync(join(WEB_DIST, 'assets')) ? false : '未构建（pnpm build:web）' }, () => {
  const assetDir = join(WEB_DIST, 'assets');
  const jsFiles = readdirSync(assetDir).filter(name => name.endsWith('.js'));
  const findChunk = (prefix: string): string => {
    const found = jsFiles.find(name => name.startsWith(prefix));
    assert.ok(found, `缺少构建分包：${prefix}*.js`);
    return found;
  };
  const checkIsolation = (entryPrefix: string, forbiddenPrefixes: string[]): void => {
    const entry = findChunk(entryPrefix);
    const visited = new Set<string>([entry]);
    const queue = [entry];
    const reachable: string[] = [];
    while (queue.length > 0) {
      const current = queue.shift()!;
      for (const dep of builtAssetImports(readFileSync(join(assetDir, current), 'utf8'))) {
        if (visited.has(dep)) continue;
        visited.add(dep);
        reachable.push(dep);
        queue.push(dep);
      }
    }
    for (const forbidden of forbiddenPrefixes) {
      assert.ok(!reachable.some(dep => dep.startsWith(forbidden)), `${entry} 静态依赖传递图不应包含 ${forbidden}*：实际 [${reachable.join(', ')}]`);
    }
  };

  checkIsolation('NativeSpreadPage-', ['OilPage-', 'MonitorVariationalSession-', 'NativeVenueAccount-', 'NativeHyperliquidAccount-']);
  checkIsolation('NativeAccountsPage-', ['OilPage-', 'MonitorVariationalSession-', 'NativeVenueAccount-', 'NativeHyperliquidAccount-']);
  checkIsolation('HynixPage-', ['OilPage-', 'OilRules-']);
  checkIsolation('GoldOilPage-', ['OilPage-']);
  checkIsolation('OilPage-', ['OilRules-', 'OilPnl-']);
  checkIsolation('OptionsPage-', ['crypto-', 'OptionsRfq-', 'OptionsIv-', 'OptionsPerformance-']);
  checkIsolation('MonitorPage-', ['MonitorPerpetual-']);
  checkIsolation('PerpetualPage-', ['MonitorPage-', 'MonitorChart-', 'PerpetualManualPairs-', 'PerpetualFeeSettings-', 'PerpetualPreferencesTransfer-', 'PerpetualExecution-', 'PerpetualExit-', 'PerpetualQuality-']);
  checkIsolation('MonitorPerpetual-', ['PerpetualManualPairs-', 'PerpetualFeeSettings-', 'PerpetualPreferencesTransfer-', 'PerpetualExecution-', 'PerpetualExit-', 'PerpetualQuality-']);
  checkIsolation('AssetPage-', ['AssetConnections-', 'AssetImport-', 'MonitorVariationalSession-']);
  checkIsolation('CrossExPage-', ['CrossExAccountPanel-', 'CrossExProgressPanel-', 'CrossExHistoryPanel-', 'CrossExAllTrades-', 'CrossExRebalanceCard-', 'CrossExCustomPairPanel-']);
  checkIsolation('ApyxPage-', ['ApyxTradeTab-', 'ApyxWalletTab-', 'ApyxHistoryTab-', 'ApyxVaultOwnerPanel-', 'ApyxFlashLoopTab-', 'ApyxLoopVaultPanel-', 'ApyxVaultDeployPanel-']);
});

test('页面 CSP connect-src 精确白名单：仅放行同源与 4 个预设只读以太坊主网公开 RPC，禁止通配符与其他指令放宽', () => {
  const csp = APP_HEADERS['content-security-policy'];
  const directives = new Map<string, string>(
    csp.split(';').map(part => {
      const trimmed = part.trim();
      const idx = trimmed.indexOf(' ');
      return [trimmed.slice(0, idx), trimmed.slice(idx + 1).trim()];
    }),
  );
  assert.equal(directives.get('default-src'), "'none'");
  assert.equal(directives.get('script-src'), "'self'");
  assert.equal(directives.get('style-src'), "'self'");
  assert.equal(directives.get('img-src'), "'self'");
  assert.equal(directives.get('font-src'), "'self'");
  assert.equal(directives.get('form-action'), "'self'");
  assert.equal(directives.get('frame-ancestors'), "'none'");
  assert.equal(directives.get('base-uri'), "'none'");
  assert.deepEqual(
    (directives.get('connect-src') ?? '').split(/\s+/),
    [
      "'self'",
      'https://ethereum-rpc.publicnode.com',
      'https://eth.llamarpc.com',
      'https://1rpc.io',
      'https://eth.drpc.org',
    ],
  );
  assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval|\*|\bhttps:(?:\s|;|$)|\bhttp:/);
  assert.match(PAGE_HEADERS['content-security-policy'], /connect-src 'self';/);
});
