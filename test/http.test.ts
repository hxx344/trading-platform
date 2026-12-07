import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import type { AddressInfo } from 'node:net';
import { createExecutorServer, sessionCookieName } from './executor-http-fixture.ts';
import { createReadTokens } from '../src/read-token.ts';
import { openSessionStore } from '../src/sessions.ts';
import { assertDedicatedDataDir, writeAccessUrl } from '../src/main.ts';
import { SIM_TRANSFER_PAIR } from '../src/simulation.ts';
import { registerModuleHttp } from '../src/module-routes.ts';
import { TRADE_REQUEST_STATUS_PATH, tradeRequestIdForDomain, tradeRequestWritePath } from '../src/trade-request.ts';
import { bindAccounts, chaseIntent, createHarness, openIntent, settle } from './harness.ts';
import { writeTradeRequest } from '../web/src/api.ts';
import { createTradeRequestTracker } from '../web/src/trade-request-client.ts';

const TOKEN = 'http-access-token-0001';
const SESSION = 'http-session-value-0001';

async function startServer(h: ReturnType<typeof createHarness>, accessToken = TOKEN, session = SESSION) {
  const server = createExecutorServer({ executor: h.ex, accessToken, session });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return { server, port, base: `http://127.0.0.1:${port}` };
}
/** Logs in through /login and returns the cookie pair the browser would send back. */
async function login(base: string, token = TOKEN): Promise<string> {
  const response = await fetch(`${base}/login?token=${encodeURIComponent(token)}`, { redirect: 'manual' });
  assert.equal(response.status, 303);
  return (response.headers.get('set-cookie') ?? '').split(';')[0];
}
async function withServer(run: (base: string, cookie: string, h: ReturnType<typeof createHarness>) => Promise<void>, options?: Parameters<typeof createHarness>[0]) {
  const h = createHarness(options);
  bindAccounts(h.ex);
  const { server, base } = await startServer(h);
  try { await run(base, await login(base), h); }
  finally { await new Promise(resolve => server.close(resolve)); h.dispose(); }
}
const post = (base: string, path: string, body: unknown, headers: Record<string, string>) =>
  fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-pa-executor': '1', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });

test('HTTP：无会话的页面请求返回 401 且不下发 cookie；错误或缺失令牌 401 且不回显', () => withServer(async base => {
  const page = await fetch(base + '/');
  assert.equal(page.status, 401);
  assert.equal(page.headers.get('set-cookie'), null);
  assert.match(await page.text(), /access-url/);
  assert.match(page.headers.get('content-security-policy') ?? '', /frame-ancestors 'none'/);
  assert.equal(page.headers.get('x-frame-options'), 'DENY');
  for (const path of ['/login', '/login?token=', '/login?token=wrong-guess-XYZ', `/login?token=${TOKEN}x`, `/login?token=${SESSION}`]) {
    const response = await fetch(base + path, { redirect: 'manual' });
    assert.equal(response.status, 401, path);
    assert.equal(response.headers.get('set-cookie'), null, path);
    assert.doesNotMatch(await response.text(), /wrong-guess|http-access|http-session/, path);
  }
  assert.equal((await fetch(base + '/', { headers: { cookie: `${sessionCookieName(Number(new URL(base).port))}=${TOKEN}` } })).status, 401, '令牌本身不是会话值');
}));

test('HTTP：正确令牌 303 下发按端口命名的会话 cookie；登录后可打开页面；缺请求标记、非本机 Host 均被拒绝', () => withServer(async (base, cookie) => {
  const port = Number(new URL(base).port);
  const loginResponse = await fetch(`${base}/login?token=${TOKEN}`, { redirect: 'manual' });
  assert.equal(loginResponse.status, 303);
  assert.equal(loginResponse.headers.get('location'), '/');
  assert.equal(loginResponse.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(loginResponse.headers.get('cache-control'), 'no-store');
  const setCookie = loginResponse.headers.get('set-cookie') ?? '';
  // Each login is a session of its own, with a fresh cookie value.
  assert.match(setCookie, new RegExp(`^pa_executor_session_${port}=[A-Za-z0-9_-]{43};`), setCookie);
  assert.notEqual(setCookie.split(';')[0], cookie);
  assert.match(setCookie, /; HttpOnly; SameSite=Strict; Path=\//);
  assert.doesNotMatch(setCookie, new RegExp(TOKEN));
  assert.match(cookie, new RegExp(`^pa_executor_session_${port}=[A-Za-z0-9_-]{43}$`));
  const page = await fetch(base + '/', { headers: { cookie } });
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('set-cookie'), null);
  assert.match(page.headers.get('content-type') ?? '', /text\/html/);
  assert.match(page.headers.get('content-security-policy') ?? '', /frame-ancestors 'none'/);
  assert.equal(page.headers.get('x-frame-options'), 'DENY');
  assert.equal((await fetch(base + '/api/state', { headers: { cookie: `pa_executor_session=${SESSION}` } })).status, 401, '不带端口的旧名称不再通用');
  assert.equal((await fetch(base + '/api/state')).status, 401);
  assert.equal((await fetch(base + '/api/native-spread/state')).status, 401);
  assert.equal((await fetch(base + '/api/native-spread/var-session')).status, 401);
  assert.equal((await fetch(base + '/api/native-spread/hl-account')).status, 401);
  assert.equal((await fetch(base + '/api/native-spread/aster-account')).status, 401);
  assert.equal((await fetch(base + '/api/native-spread/bitget-account')).status, 401);
  assert.equal((await fetch(base + '/api/native-spread/symbols')).status, 401);
  assert.equal((await fetch(base + '/api/native-spread/details')).status, 401);
  for (const path of ['preview', 'start', 'stop', 'request-status', 'refresh', 'var-session', 'var-session/refresh', 'var-session/remove', 'hl-account', 'hl-account/remove', 'aster-account', 'aster-account/remove', 'bitget-account', 'bitget-account/remove']) {
    assert.equal((await post(base, '/api/native-spread/' + path, {}, {})).status, 401);
    assert.equal((await fetch(base + '/api/native-spread/' + path, { method: 'POST', headers: { cookie } })).status, 403);
  }
  assert.equal((await fetch(base + '/api/preview', { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: '{}' })).status, 403);
  assert.equal((await fetch(base + '/api/preview', { method: 'POST', headers: { cookie, 'x-pa-executor': '1', 'content-type': 'text/plain' }, body: '{}' })).status, 403);
  const status = await new Promise<number>((resolve, fail) => {
    const url = new URL(base);
    const req = httpRequest({ host: url.hostname, port: url.port, path: '/api/state', headers: { host: 'evil.example', cookie } }, res => { res.resume(); resolve(res.statusCode ?? 0); });
    req.on('error', fail); req.end();
  });
  assert.equal(status, 421);
  assert.equal((await post(base, '/api/preview', 'x'.repeat(17 * 1024), { cookie })).status, 413);
  assert.equal((await post(base, '/api/preview', '{bad', { cookie })).status, 400);
}));

test('HTTP：预览、确认、重复确认返回原任务；状态页只显示脱敏账户；ANT 仅 Binance 可读', () => withServer(async (base, cookie, h) => {
  const previewText = await (await post(base, '/api/preview', openIntent(), { cookie })).text();
  assert.doesNotMatch(previewText, /BN1001|BY2002|accountKey/);
  const preview = JSON.parse(previewText) as { id: string; legs: { accountId: string }[] };
  assert.ok(preview.legs.every(leg => leg.accountId.startsWith('***')));
  const body = { previewId: preview.id, requestId: randomUUID(), confirmLive: true };
  const first = await (await post(base, '/api/confirm', body, { cookie })).json() as { job: { id: string }; duplicate: boolean };
  const again = await (await post(base, '/api/confirm', body, { cookie })).json() as { job: { id: string }; duplicate: boolean };
  assert.equal(again.duplicate, true);
  assert.equal(again.job.id, first.job.id);
  await settle(h, first.job.id);
  // The store records a digest of the session, never the cookie itself.
  const recorded = new DatabaseSync(h.file, { readOnly: true });
  try {
    const rows = [...recorded.prepare('SELECT session FROM previews').all(), ...recorded.prepare('SELECT session FROM commands').all()] as { session: string }[];
    assert.ok(rows.length >= 2);
    assert.ok(rows.every(row => row.session !== SESSION && /^[A-Za-z0-9_-]{43}$/.test(row.session)));
  } finally { recorded.close(); }
  const state = await (await fetch(base + '/api/state', { headers: { cookie } })).json() as { jobs: { id: string; status: string }[]; accounts: { accountId: string }[] };
  assert.equal(state.jobs[0].status, 'completed');
  // The built page's read leaves out what it does not show; everything else stays.
  const slim = await (await fetch(base + '/api/state?jobs=0', { headers: { cookie } })).json() as Record<string, unknown>;
  assert.deepEqual(Object.keys(slim).sort(), Object.keys(state).filter(key => key !== 'jobs' && key !== 'notionalLimits').sort());
  assert.ok('jobs' in state && 'notionalLimits' in state);
  assert.ok(state.accounts.every(account => account.accountId.startsWith('***')));
  assert.doesNotMatch(JSON.stringify(state), /BN1001|BY2002/);
  assert.equal((await fetch(base + '/api/observe?venue=bybit&symbol=ANTUSDT', { headers: { cookie } })).status, 400);
  assert.equal((await fetch(base + '/api/observe?venue=binance&symbol=ANTUSDT', { headers: { cookie } })).status, 200);
  const stale = await post(base, '/api/confirm', { ...body, requestId: randomUUID() }, { cookie });
  assert.equal(stale.status, 409);
  assert.equal(((await stale.json()) as { code: string }).code, 'preview_invalid');
}));

function fourLegOpenIntent() {
  const leg = (venue: string, symbol: string, side: string) => ({ venue, symbol, side, orderType: 'market', barrels: '1' });
  return { market: 'oil', preset: 'four-leg', action: 'open', timeoutMs: 60_000, legs: [leg('binance', 'BZUSDT', 'short'), leg('binance', 'CLUSDT', 'long'), leg('bybit', 'BZUSDT', 'long'), leg('bybit', 'CLUSDT', 'short')] };
}

test('HTTP：四腿预览只显示脱敏账户；四腿确认建两个任务，重复确认返回同一组，普通确认拒绝四腿预览', () => withServer(async (base, cookie, h) => {
  const previewText = await (await post(base, '/api/four-leg/preview', fourLegOpenIntent(), { cookie })).text();
  assert.doesNotMatch(previewText, /BN1001|BY2002|accountKey/);
  const preview = JSON.parse(previewText) as { id: string; parts: { legs: { accountId: string }[] }[] };
  assert.ok(preview.parts.every(part => part.legs.every(item => item.accountId.startsWith('***'))));
  const plain = await post(base, '/api/confirm', { previewId: preview.id, requestId: randomUUID(), confirmLive: true }, { cookie });
  assert.equal(plain.status, 409);
  const body = { previewId: preview.id, requestId: randomUUID(), confirmLive: true };
  const first = await (await post(base, '/api/four-leg/confirm', body, { cookie })).json() as { group: string; jobs: { id: string }[]; duplicate: boolean };
  const again = await (await post(base, '/api/four-leg/confirm', body, { cookie })).json() as { group: string; jobs: { id: string }[]; duplicate: boolean };
  assert.equal(first.jobs.length, 2);
  assert.deepEqual([again.duplicate, again.group, again.jobs.map(job => job.id)], [true, first.group, first.jobs.map(job => job.id)]);
  await settle(h, first.jobs[0]!.id);
  await settle(h, first.jobs[1]!.id);
}));

test('HTTP：追价策略认领与确认未创建接口沿用会话与请求标记，参数与状态错误映射为 4xx', () => withServer(async (base, cookie, h) => {
  h.bybit.inject({ operation: 'strategy-place', mode: 'lost-response' });
  const preview = await (await post(base, '/api/preview', chaseIntent(), { cookie })).json() as { id: string };
  const { job } = await (await post(base, '/api/confirm', { previewId: preview.id, requestId: randomUUID(), confirmLive: true }, { cookie })).json() as { job: { id: string } };
  await h.ex.tick();
  const path = `/api/jobs/${job.id}`;
  const codeOf = async (response: Response) => [response.status, ((await response.json()) as { code: string }).code];
  assert.equal((await fetch(base + path + '/adopt-strategy', { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: '{}' })).status, 403);
  assert.equal((await post(base, path + '/adopt-strategy', { requestId: randomUUID(), strategyId: 'x' }, {})).status, 401);
  assert.deepEqual(await codeOf(await post(base, path + '/adopt-strategy', { requestId: randomUUID(), strategyId: 'x', more: 1 }, { cookie })), [400, 'unknown_field']);
  assert.deepEqual(await codeOf(await post(base, path + '/adopt-strategy', { requestId: randomUUID(), strategyId: randomUUID() }, { cookie })), [409, 'strategy_not_found']);
  assert.deepEqual(await codeOf(await post(base, path + '/confirm-not-created', { requestId: randomUUID() }, { cookie })), [409, 'create_window']);
  assert.deepEqual(await codeOf(await post(base, path + '/ACKNOWLEDGE', { requestId: randomUUID() }, { cookie })), [409, 'strategy_unresolved']);
  assert.equal((await post(base, path + '/STOP', { requestId: randomUUID() }, { cookie })).status, 200, '大小写不同的动作仍按原动作处理');
  const state = await (await fetch(base + '/api/state', { headers: { cookie } })).json() as { jobs: { strategyPending: boolean }[] };
  assert.equal(state.jobs[0].strategyPending, true);
  const [real] = h.bybit.strategiesOf('BY2002');
  const adopted = await post(base, path + '/adopt-strategy', { requestId: randomUUID(), strategyId: real.strategyId }, { cookie });
  assert.equal(adopted.status, 200);
  const body = await adopted.json() as { strategyPending: boolean; legs: { operation: { remoteId: string; state: string } }[] };
  assert.deepEqual([body.strategyPending, body.legs[0].operation.remoteId, body.legs[0].operation.state], [false, real.strategyId, 'filled']);
  assert.deepEqual(await codeOf(await post(base, path + '/confirm-not-created', { requestId: randomUUID() }, { cookie })), [409, 'no_pending_strategy']);
  const page = await (await fetch(base + '/', { headers: { cookie } })).text();
  assert.match(page, /认领策略/);
  assert.match(page, /确认未创建/);
}));

test('HTTP：追价强制释放须 acknowledgeRisk 严格为 true，释放后可确认人工处理；页面有强制释放按钮', () => withServer(async (base, cookie, h) => {
  h.bybit.inject({ operation: 'strategy-place', mode: 'lost-response' });
  const preview = await (await post(base, '/api/preview', chaseIntent(), { cookie })).json() as { id: string };
  const { job } = await (await post(base, '/api/confirm', { previewId: preview.id, requestId: randomUUID(), confirmLive: true }, { cookie })).json() as { job: { id: string } };
  await h.ex.tick();
  const path = `/api/jobs/${job.id}`;
  const codeOf = async (response: Response) => [response.status, ((await response.json()) as { code: string }).code];
  assert.equal((await post(base, path + '/release-strategy', { requestId: randomUUID(), acknowledgeRisk: true }, {})).status, 401);
  assert.deepEqual(await codeOf(await post(base, path + '/release-strategy', { requestId: randomUUID() }, { cookie })), [400, 'acknowledge_risk']);
  assert.deepEqual(await codeOf(await post(base, path + '/release-strategy', { requestId: randomUUID(), acknowledgeRisk: 'true' }, { cookie })), [400, 'acknowledge_risk']);
  assert.deepEqual(await codeOf(await post(base, path + '/release-strategy', { requestId: randomUUID(), acknowledgeRisk: true, jobId: job.id }, { cookie })), [400, 'unknown_field']);
  assert.deepEqual(await codeOf(await post(base, path + '/acknowledge', { requestId: randomUUID() }, { cookie })), [409, 'strategy_unresolved']);
  const requestId = randomUUID();
  const released = await post(base, path + '/release-strategy', { requestId, acknowledgeRisk: true }, { cookie });
  assert.equal(released.status, 200);
  const body = await released.json() as { strategyPending: boolean; legs: { operation: { state: string; releasedAt: number | null } }[] };
  assert.deepEqual([body.strategyPending, body.legs[0].operation.state, typeof body.legs[0].operation.releasedAt], [false, 'unknown', 'number']);
  assert.equal((await post(base, path + '/release-strategy', { requestId, acknowledgeRisk: true }, { cookie })).status, 200, '同一请求编号重试返回原结果');
  assert.deepEqual(await codeOf(await post(base, path + '/release-strategy', { requestId: randomUUID(), acknowledgeRisk: true }, { cookie })), [409, 'no_pending_strategy']);
  assert.equal((await post(base, path + '/acknowledge', { requestId: randomUUID() }, { cookie })).status, 200);
  const page = await (await fetch(base + '/', { headers: { cookie } })).text();
  assert.match(page, /强制释放（策略可能已成交）/);
  assert.match(page, /manualRequestId/);
}));
test('入口：拒绝相对路径与工作台数据目录', () => {
  const h = createHarness();
  try {
    assert.throws(() => assertDedicatedDataDir('relative/dir'), /绝对路径/);
    const legacy = join(h.dir, 'legacy');
    mkdirSync(legacy);
    writeFileSync(join(legacy, 'hub.sqlite'), '');
    assert.throws(() => assertDedicatedDataDir(legacy), /hub\.sqlite/);
    assert.throws(() => assertDedicatedDataDir(join(legacy, 'executor')), /hub\.sqlite/, '工作台数据目录的子目录也拒绝');
    assert.throws(() => assertDedicatedDataDir(join(legacy, 'a', 'b')), /hub\.sqlite/);
    const upper = join(h.dir, 'upper');
    mkdirSync(upper);
    writeFileSync(join(upper, 'Credentials.KEY'), '');
    assert.throws(() => assertDedicatedDataDir(upper), /Credentials\.KEY/, '名称不区分大小写');
    assert.equal(assertDedicatedDataDir(join(h.dir, 'fresh')), join(h.dir, 'fresh'));
  } finally { h.dispose(); }
});

test('HTTP：状态含划转配对与最近划转；启停走会话、请求标记与请求编号幂等，重放旧请求不改变当前开关', () => withServer(async (base, cookie, h) => {
  h.ex.registerTransferPair(SIM_TRANSFER_PAIR);
  const state = async () => (await (await fetch(base + '/api/state', { headers: { cookie } })).json()) as { transfers: { pairs: { id: string; enabled: boolean; long: string }[]; recent: { state: string; basis: string; amount: string }[] } };
  assert.deepEqual((await state()).transfers, { pairs: [{ ...(await state()).transfers.pairs[0], id: SIM_TRANSFER_PAIR.id, enabled: false, long: '***bbbb' }], corruptPairs: [], recent: [] });
  const path = `/api/transfer-pairs/${SIM_TRANSFER_PAIR.id}`;
  assert.equal((await fetch(base + path + '/enable', { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: '{}' })).status, 403);
  assert.equal((await post(base, path + '/enable', { requestId: randomUUID() }, {})).status, 401);
  assert.equal((await post(base, path + '/enable', { requestId: 'not-a-uuid' }, { cookie })).status, 400);
  assert.equal((await post(base, path + '/enable', { requestId: randomUUID(), enabled: false }, { cookie })).status, 400);
  assert.equal((await post(base, '/api/transfer-pairs/unknown/enable', { requestId: randomUUID() }, { cookie })).status, 404);
  assert.equal((await post(base, path + '/toggle', { requestId: randomUUID() }, { cookie })).status, 404);
  const requestId = randomUUID();
  const enabled = await post(base, path + '/enable', { requestId }, { cookie });
  assert.equal(enabled.status, 200);
  assert.equal(((await enabled.json()) as { enabled: boolean }).enabled, true);
  await h.ex.tick();
  const after = await state();
  assert.deepEqual(after.transfers.recent.map(item => [item.state, item.basis, item.amount]), [['confirmed', 'acknowledged', '100']]);
  assert.equal(((await (await post(base, path + '/disable', { requestId: randomUUID() }, { cookie })).json()) as { enabled: boolean }).enabled, false);
  const replay = await post(base, path + '/enable', { requestId }, { cookie });
  assert.equal(replay.status, 200);
  assert.equal(((await replay.json()) as { enabled: boolean }).enabled, false);
  assert.equal((await post(base, path + '/disable', { requestId }, { cookie })).status, 409);
  const page = await (await fetch(base + '/', { headers: { cookie } })).text();
  assert.match(page, /ASTER 保证金平衡（模拟）/);
}));

test('HTTP：配对记录损坏时状态接口照常返回，其余配对列出并继续划转，损坏的按编号计入 corruptPairs', () => withServer(async (base, cookie, h) => {
  const { mainAccountId, long } = SIM_TRANSFER_PAIR;
  h.ex.registerTransferPair(SIM_TRANSFER_PAIR);
  h.ex.registerTransferPair({ id: 'broken', mainAccountId, long, short: `0x${'d'.repeat(40)}` });
  h.ex.registerTransferPair({ id: 'shapeless', mainAccountId, long, short: `0x${'e'.repeat(40)}` });
  h.store.db.prepare("UPDATE transfer_pairs SET enabled = 1, json = '{' WHERE id = 'broken'").run();
  h.store.db.prepare("UPDATE transfer_pairs SET enabled = 1, json = ? WHERE id = 'shapeless'").run(JSON.stringify({ id: 'shapeless', long }));
  await h.ex.setTransferEnabled({ pairId: SIM_TRANSFER_PAIR.id, enabled: true, requestId: randomUUID() }, SESSION);
  await h.ex.tick();
  const response = await fetch(base + '/api/state', { headers: { cookie } });
  assert.equal(response.status, 200);
  const { transfers } = (await response.json()) as { transfers: { pairs: { id: string }[]; corruptPairs: string[]; recent: { pairId: string; state: string }[] } };
  assert.deepEqual([transfers.pairs.map(pair => pair.id), transfers.corruptPairs], [[SIM_TRANSFER_PAIR.id], ['broken', 'shapeless']]);
  assert.deepEqual(transfers.recent.map(item => [item.pairId, item.state]), [[SIM_TRANSFER_PAIR.id, 'confirmed']]);
  assert.equal((h.store.db.prepare("SELECT COUNT(*) AS n FROM events WHERE type = 'transfer-tick-failed'").get() as { n: number }).n, 0);
}));

test('HTTP：启用时子账户归属读不到返回 502，归属不符返回 409，配对保持停用', () => withServer(async (base, cookie, h) => {
  h.ex.registerTransferPair(SIM_TRANSFER_PAIR);
  const enable = () => post(base, `/api/transfer-pairs/${SIM_TRANSFER_PAIR.id}/enable`, { requestId: randomUUID() }, { cookie });
  h.aster.inject({ operation: 'sub-accounts', mode: 'read-fail' });
  const unreadable = await enable();
  assert.deepEqual([unreadable.status, ((await unreadable.json()) as { code: string }).code], [502, 'venue_read_failed']);
  h.aster.reassign(SIM_TRANSFER_PAIR.short, `0x${'f'.repeat(40)}`);
  const foreign = await enable();
  assert.deepEqual([foreign.status, ((await foreign.json()) as { code: string }).code], [409, 'sub_account_missing']);
  assert.equal(h.ex.transferPairs()[0].enabled, false);
}));

test('HTTP：不同端口的实例 cookie 名不同，会话互不通用', async () => {
  const a = createHarness(), b = createHarness();
  bindAccounts(a.ex); bindAccounts(b.ex);
  const one = await startServer(a, 'token-instance-a', 'session-instance-a');
  const two = await startServer(b, 'token-instance-b', 'session-instance-b');
  try {
    const cookieA = await login(one.base, 'token-instance-a'), cookieB = await login(two.base, 'token-instance-b');
    assert.notEqual(cookieA.split('=')[0], cookieB.split('=')[0]);
    assert.equal(cookieA.split('=')[0], sessionCookieName(one.port));
    assert.equal((await fetch(one.base + '/api/state', { headers: { cookie: cookieA } })).status, 200);
    assert.equal((await fetch(two.base + '/api/state', { headers: { cookie: cookieA } })).status, 401);
    assert.equal((await fetch(two.base + '/', { headers: { cookie: cookieA } })).status, 401);
    assert.equal((await fetch(two.base + '/api/state', { headers: { cookie: `${sessionCookieName(two.port)}=session-instance-a` } })).status, 401);
    assert.equal((await fetch(`${two.base}/login?token=token-instance-a`, { redirect: 'manual' })).status, 401);
    assert.equal((await fetch(two.base + '/api/state', { headers: { cookie: `${cookieA}; ${cookieB}` } })).status, 200, '同一浏览器同时持有两个实例的 cookie 时各取各的');
  } finally {
    await new Promise(resolve => one.server.close(resolve)); await new Promise(resolve => two.server.close(resolve));
    a.dispose(); b.dispose();
  }
});

test('HTTP：会话值不能与访问令牌相同，访问令牌不能为空', () => {
  const h = createHarness();
  try {
    assert.throws(() => createExecutorServer({ executor: h.ex, accessToken: 'same-value', session: 'same-value' }), /不能与访问令牌相同/);
    assert.throws(() => createExecutorServer({ executor: h.ex, accessToken: '' }), /访问令牌/);
  } finally { h.dispose(); }
});

test('入口：登录链接写入 access-url，覆盖旧文件、不留临时文件、不经 stdout/stderr', () => {
  const h = createHarness();
  const dir = join(h.dir, 'data');
  mkdirSync(dir);
  writeFileSync(join(dir, 'access-url'), 'stale');
  const written: string[] = [];
  const out = process.stdout.write, err = process.stderr.write;
  const capture = ((chunk: unknown) => { written.push(String(chunk)); return true; }) as typeof process.stdout.write;
  process.stdout.write = capture; process.stderr.write = capture;
  let path: string;
  try { path = writeAccessUrl(dir, 4711, 'tok_ABC-123'); }
  finally { process.stdout.write = out; process.stderr.write = err; }
  try {
    assert.equal(path, join(dir, 'access-url'));
    assert.equal(readFileSync(path, 'utf8'), 'http://127.0.0.1:4711/login?token=tok_ABC-123\n');
    assert.deepEqual(written, []);
    assert.deepEqual(readdirSync(dir), ['access-url']);
    if (process.platform !== 'win32') assert.equal(statSync(path).mode & 0o777, 0o600);
    writeAccessUrl(dir, 4711, 'tok_second');
    assert.equal(readFileSync(path, 'utf8'), 'http://127.0.0.1:4711/login?token=tok_second\n');
  } finally { h.dispose(); }
});

test('HTTP：页面导入只在服务提供时开放，读写都要会话与请求标记；保留的会话带有效期，重启后旧 cookie 仍有效', async () => {
  const h = createHarness();
  const submitted: unknown[] = [];
  const imports = { submit: (body: unknown) => { submitted.push(body); return { id: 'req-1', at: 1 }; }, latest: () => ({ id: 'req-1', phase: 'done' }) };
  const open = async () => {
    const server = createExecutorServer({ executor: h.ex, accessToken: TOKEN, sessions: openSessionStore({ file: join(h.dir, 'http-session'), epoch: 'e' }), imports });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    return server;
  };
  const plain = await startServer(h);
  let server = await open();
  try {
    const plainCookie = await login(plain.base);
    assert.equal((await fetch(plain.base + '/api/import', { headers: { cookie: plainCookie } })).status, 404, '没有导入通道时不开放');

    const port = (server.address() as AddressInfo).port, base = `http://127.0.0.1:${port}`, cookie = await login(base);
    assert.equal((await fetch(base + '/api/import')).status, 401);
    assert.deepEqual(await (await fetch(base + '/api/import', { headers: { cookie } })).json(), { result: { id: 'req-1', phase: 'done' } });
    assert.equal((await fetch(base + '/api/import', { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: '{}' })).status, 403);
    assert.deepEqual(await (await post(base, '/api/import', { action: 'preview' }, { cookie })).json(), { id: 'req-1', at: 1 });
    assert.deepEqual(submitted, [{ action: 'preview' }]);

    // A restart reads the kept sessions back: the open page's cookie still works.
    await new Promise(resolve => server.close(resolve));
    server = await open();
    const again = (server.address() as AddressInfo).port;
    const value = cookie.split('=')[1];
    const response = await fetch(`http://127.0.0.1:${again}/api/state`, { headers: { cookie: `${sessionCookieName(again)}=${value}` } });
    assert.equal(response.status, 200);
    assert.doesNotMatch(readFileSync(join(h.dir, 'http-session'), 'utf8'), new RegExp(value!), '文件里只有摘要');
  } finally {
    await new Promise(resolve => server.close(resolve));
    await new Promise(resolve => plain.server.close(resolve));
    h.dispose();
  }
});

test('HTTP：会话文件写入与删除都失败时，退出与注销全部返回 500 且清 cookie，不报告为已注销；存储恢复后再操作成功', async () => {
  const h = createHarness();
  const lines: string[] = [];
  let broken = false;
  const fail = () => { if (broken) throw new Error('EROFS: read-only file system'); };
  const sessions = openSessionStore({ file: join(h.dir, 'http-session'), epoch: 'e', log: line => lines.push(line),
    writeTemp: (path, text) => { fail(); writeFileSync(path, text, { mode: 0o600, flag: 'wx' }); },
    removeFile: path => { fail(); rmSync(path, { force: true }); },
    overwrite: (path, text) => { fail(); writeFileSync(path, text); } });
  const server = createExecutorServer({ executor: h.ex, accessToken: TOKEN, sessions, log: line => lines.push(line) });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const first = await login(base), second = await login(base);
    broken = true;
    const out = await post(base, '/api/session/logout', {}, { cookie: first });
    assert.equal(out.status, 500);
    assert.equal((await out.json() as { code: string }).code, 'session_not_persisted');
    assert.match(out.headers.get('set-cookie') ?? '', /Max-Age=0/);
    assert.equal((await fetch(base + '/api/state', { headers: { cookie: first } })).status, 401, '当前进程已拒绝');
    const all = await post(base, '/api/session/logout-all', {}, { cookie: second });
    assert.equal(all.status, 500);
    assert.ok(!lines.some(line => line.startsWith('已注销全部')), '没有写成已注销');
    assert.ok(!lines.some(line => line.includes(first.split('=')[1]!) || line.includes(second.split('=')[1]!)), '日志不含 cookie');
    broken = false;
    const third = await login(base);
    const done = await post(base, '/api/session/logout-all', {}, { cookie: third });
    assert.equal(done.status, 200);
    assert.equal(sessions.persisted(), true);
  } finally {
    await new Promise(resolve => server.close(resolve));
    h.dispose();
  }
});

test('HTTP：保留会话的登录 cookie 带 Max-Age，随机会话的不带', async () => {
  const h = createHarness();
  const token = 'kept-token-000001';
  const server = createExecutorServer({ executor: h.ex, accessToken: token, sessions: openSessionStore({ file: join(h.dir, 'http-session'), epoch: 'e' }) });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const plain = await startServer(h);
  try {
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const kept = await fetch(`${base}/login?token=${token}`, { redirect: 'manual' });
    assert.match(kept.headers.get('set-cookie') ?? '', /; Max-Age=2592000$/);
    const random = await fetch(`${plain.base}/login?token=${TOKEN}`, { redirect: 'manual' });
    assert.doesNotMatch(random.headers.get('set-cookie') ?? '', /Max-Age/);
  } finally {
    await new Promise(resolve => server.close(resolve));
    await new Promise(resolve => plain.server.close(resolve));
    h.dispose();
  }
});

test('HTTP：划转参数接口须会话与请求标记，字段须齐全且带起始参数；同一编号重放返回当前结果，编号用于别的内容 409；起始参数已变 409', () => withServer(async (base, cookie, h) => {
  const registered = h.ex.registerTransferPair(SIM_TRANSFER_PAIR).config;
  const path = `/api/transfer-pairs/${SIM_TRANSFER_PAIR.id}/config`;
  const config = { threshold: '20', minTransfer: '1', maxTransfer: '500', bufferRatio: '0.1', longReserve: '5', shortReserve: '0', cooldownMs: 60_000, checkIntervalMs: 10_000 };
  const first = { expected: registered, ...config };
  assert.equal((await post(base, path, { requestId: randomUUID(), ...first }, {})).status, 401);
  assert.equal((await fetch(base + path, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ requestId: randomUUID(), ...first }) })).status, 403);
  assert.equal((await fetch(base + path, { method: 'POST', headers: { cookie, 'x-pa-executor': '1', 'content-type': 'text/plain' }, body: JSON.stringify({ requestId: randomUUID(), ...first }) })).status, 403);
  const { checkIntervalMs: _omitted, ...partial } = first;
  const { checkIntervalMs: _alsoOmitted, ...partialExpected } = registered;
  for (const body of [partial, config, { ...first, expected: partialExpected }, { ...first, expected: null }, { ...first, threshold: null }, { ...first, pairId: 'x' }, { ...first, threshold: 'abc' }, { ...first, checkIntervalMs: 500 }, { ...first, requestId: undefined }]) {
    const response = await post(base, path, { requestId: randomUUID(), ...body }, { cookie });
    assert.equal(response.status, 400, JSON.stringify(body));
  }
  assert.equal((await post(base, '/api/transfer-pairs/unknown/config', { requestId: randomUUID(), ...first }, { cookie })).status, 404);
  assert.equal((await fetch(base + path, { headers: { cookie } })).status, 404, '只接受 POST');
  const requestId = randomUUID();
  const saved = await post(base, path, { requestId, ...first }, { cookie });
  assert.equal(saved.status, 200);
  assert.deepEqual(((await saved.json()) as { config: unknown }).config, config);
  assert.equal((await post(base, path, { requestId: randomUUID(), expected: config, ...config, threshold: '30' }, { cookie })).status, 200);
  const replay = await post(base, path, { requestId, ...first }, { cookie });
  assert.equal(replay.status, 200);
  assert.equal(((await replay.json()) as { config: { threshold: string } }).config.threshold, '30');
  const reused = await post(base, path, { requestId, ...first, threshold: '40' }, { cookie });
  assert.deepEqual([reused.status, ((await reused.json()) as { code: string }).code], [409, 'request_reused']);
  // A second page still holding the settings from before the change above is refused, not allowed to overwrite it.
  const behind = await post(base, path, { requestId: randomUUID(), expected: config, ...config, threshold: '40' }, { cookie });
  const refusal = (await behind.json()) as { code: string; message: string };
  assert.deepEqual([behind.status, refusal.code, refusal.message], [409, 'config_changed', '参数已被其他页面修改，请重新载入后再改']);
  const state = (await (await fetch(base + '/api/state', { headers: { cookie } })).json()) as { transfers: { pairs: { config: { threshold: string } }[] } };
  assert.equal(state.transfers.pairs[0]!.config.threshold, '30');
}));

test('HTTP：/api/native-spread/state 返回三币种分离脱敏组合快照，/api/native-spread/refresh 刷新并拒绝非法载荷与只读令牌', async () => {
  const h = createHarness({ nativeSpread: true });
  bindAccounts(h.ex);
  h.binance.setPosition('BN1001', 'BTCUSDT', 'long', '0.03', '98000');
  h.bybit.setPosition('BY2002', 'BTCUSDT', 'short', '0.03', '99100');
  const readTokens = createReadTokens({ dir: h.dir, log: () => {} });
  const issued = readTokens.generate({ name: 'ro', scopes: ['public', 'system', 'portfolio'] });
  const server = createExecutorServer({ executor: h.ex, accessToken: TOKEN, session: SESSION, readTokens });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;
  try {
    const cookie = await login(base);
    assert.equal((await post(base, '/api/native-spread/refresh', { extra: 1 }, { cookie })).status, 400);
    const roRefresh = await post(base, '/api/native-spread/refresh', {}, { authorization: `Bearer ${issued.token}` });
    assert.equal(roRefresh.status, 403);
    assert.equal(((await roRefresh.json()) as { code: string }).code, 'read_only');

    const refreshed = await post(base, '/api/native-spread/refresh', {}, { cookie });
    assert.equal(refreshed.status, 200);
    const refreshedText = await refreshed.text();
    assert.doesNotMatch(refreshedText, /BN1001|BY2002|accountKey/);
    const body = JSON.parse(refreshedText) as {
      portfolio: {
        accounts: { accountId: string; balance: { data: { currency: string; equity: string } | null } }[];
        pairs: { symbol: string; matchedQuantity: string }[];
        summary: {
          complete: boolean;
          balanceComplete: boolean;
          pairCount: number;
          byCurrency: { currency: string }[];
          byPositionCurrency: { currency: string; legCount: number }[];
        };
      };
    };
    assert.equal(body.portfolio.summary.complete, true);
    assert.equal(body.portfolio.summary.balanceComplete, true);
    assert.equal(body.portfolio.summary.pairCount, 1);
    assert.deepEqual(body.portfolio.summary.byCurrency.map(c => c.currency), ['USDT', 'USD']);
    assert.deepEqual(body.portfolio.summary.byPositionCurrency.map(c => [c.currency, c.legCount]), [['USDT', 2]]);
    assert.equal(body.portfolio.pairs[0]!.matchedQuantity, '0.03');
    assert.ok(body.portfolio.accounts.every(account => account.accountId.startsWith('***') && account.balance.data !== null));
    const state = await (await fetch(base + '/api/native-spread/state', { headers: { cookie } })).json() as typeof body;
    assert.equal(state.portfolio.pairs[0]!.symbol, 'BTCUSDT');
  } finally {
    await new Promise(resolve => server.close(resolve));
    h.dispose();
  }
});

const jsonAs = async <T>(response: Response) => await response.json() as T;

const requestStatus = (base: string, domain: string, operation: string, requestId: string, cookie?: string) =>
  fetch(base + TRADE_REQUEST_STATUS_PATH + '?' + new URLSearchParams({ domain, operation, requestId }), { headers: cookie ? { cookie } : {} });

const executionRequestId = () => tradeRequestIdForDomain('execution', randomUUID());

test('HTTP v1：确认响应丢失后同号查原任务；隔离会话，旧编号仍按原号查询', () => withServer(async (base, cookie, h) => {
  const preview = await jsonAs<{ id: string }>(await post(base, '/api/preview', openIntent(), { cookie }));
  const requestId = executionRequestId(), body = { previewId: preview.id, requestId, confirmLive: true };
  const path = tradeRequestWritePath('/api/confirm');
  const [first, replay] = await Promise.all([post(base, path, body, { cookie }), post(base, path, body, { cookie })]);
  assert.equal(first.status, 200);
  assert.equal(replay.status, 200);
  await first.body?.cancel(); // The caller can lose the submit response after acceptance.
  const duplicate = await jsonAs<{ accepted: boolean; job: { id: string } }>(replay);
  assert.equal(duplicate.accepted, true);
  const response = await requestStatus(base, 'execution', 'confirm', requestId, cookie);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.status, 200);
  const answer = await jsonAs<{ receipt: unknown; result: { value: { status: string } } }>(response);
  assert.deepEqual(answer.receipt, { acceptedAt: h.clock.now, reference: { kind: 'job', id: duplicate.job.id } });
  assert.equal(answer.result.value.status, 'accepted');
  assert.doesNotMatch(JSON.stringify(answer), /accountKey|BN1001|BY2002|"session"/);
  assert.equal(h.ex.recentJobs(10).length, 1);
  assert.equal((await requestStatus(base, 'execution', 'confirm', requestId)).status, 401);
  const unknown = { version: 1, domain: 'execution', operation: 'confirm', requestId, state: 'unknown' };
  assert.deepEqual(await (await requestStatus(base, 'execution', 'confirm', requestId, await login(base))).json(), unknown);
  assert.deepEqual(await (await requestStatus(base, 'execution', 'stop', requestId, cookie)).json(), { ...unknown, operation: 'stop' });
  assert.equal((await post(base, '/api/confirm', body, { cookie })).status, 400);
  const conflict = await post(base, path, { ...body, previewId: randomUUID() }, { cookie });
  assert.equal(conflict.status, 409);
  assert.equal((await jsonAs<{ code: string }>(conflict)).code, 'request_reused');
  const stopped = await post(base, tradeRequestWritePath(`/api/jobs/${duplicate.job.id}/stop`), { requestId: executionRequestId() }, { cookie });
  assert.equal(stopped.status, 200);
  await settle(h, duplicate.job.id);
  assert.equal((await jsonAs<{ result: { value: { status: string } } }>(await requestStatus(base, 'execution', 'confirm', requestId, cookie))).result.value.status, 'stopped');
  const legacyPreview = await jsonAs<{ id: string }>(await post(base, '/api/preview', openIntent(), { cookie }));
  const legacyId = randomUUID();
  const legacy = await post(base, '/api/confirm', { ...body, previewId: legacyPreview.id, requestId: legacyId }, { cookie });
  assert.equal(legacy.status, 200);
  const legacyJob = (await jsonAs<typeof duplicate>(legacy)).job;
  const original = await jsonAs<typeof answer>(await requestStatus(base, 'execution', 'confirm', legacyId, cookie));
  assert.deepEqual(original.receipt, { acceptedAt: h.clock.now, reference: { kind: 'job', id: legacyJob.id } });
}));

test('HTTP v1：受理事务回滚时没有回执、任务或锁', () => withServer(async (base, cookie, h) => {
  const preview = await jsonAs<{ id: string }>(await post(base, '/api/preview', openIntent(), { cookie }));
  const requestId = executionRequestId(), body = { previewId: preview.id, requestId, confirmLive: true };
  const path = tradeRequestWritePath('/api/confirm');
  h.store.db.exec(`CREATE TRIGGER test_receipt_failed BEFORE INSERT ON commands WHEN NEW.request_id='${requestId}'
    BEGIN SELECT RAISE(ABORT, 'receipt failed'); END`);
  assert.equal((await post(base, path, body, { cookie })).status, 500);
  assert.equal((await jsonAs<{ state: string }>(await requestStatus(base, 'execution', 'confirm', requestId, cookie))).state, 'unknown');
  assert.equal(h.ex.recentJobs(10).length, 0);
  assert.equal(h.store.db.prepare('SELECT COUNT(*) AS n FROM locks').get()!.n, 0);
  h.store.db.exec('DROP TRIGGER test_receipt_failed');
  assert.equal((await post(base, path, body, { cookie })).status, 200);
}));

test('HTTP v1：ASTER 回执只认原会话、动作与配对，旧开关重放不会重新打开', () => withServer(async (base, cookie, h) => {
  const { id: pairId, pairVersion: expectedPair } = h.ex.registerTransferPair(SIM_TRANSFER_PAIR);
  const requestId = executionRequestId(), prefix = '/api/transfer-pairs/' + pairId;
  const enable = tradeRequestWritePath(`/api/transfer-pairs/${pairId}/enable`);
  assert.equal((await post(base, enable, { requestId }, { cookie })).status, 400);
  const enabled = await post(base, enable, { requestId, expectedPair }, { cookie });
  assert.equal(enabled.status, 200);
  assert.equal((await jsonAs<{ enabled: boolean }>(enabled)).enabled, true);
  const disabled = await post(base, prefix + '/disable', { requestId: randomUUID() }, { cookie });
  assert.equal(disabled.status, 200);
  type SwitchStatus = { state: string; receipt: { reference: unknown }; result: { value: { phase: string; pair: { enabled: boolean } } } };
  const answer = await jsonAs<SwitchStatus>(await requestStatus(base, 'aster', 'transfer-switch', requestId, cookie));
  assert.equal(answer.state, 'accepted');
  assert.deepEqual(answer.receipt.reference, { kind: 'transfer-pair', id: pairId });
  assert.equal(answer.result.value.phase, 'superseded');
  assert.equal(answer.result.value.pair.enabled, false);
  const conflict = await post(base, tradeRequestWritePath(`/api/transfer-pairs/${pairId}/disable`), { requestId, expectedPair }, { cookie });
  assert.equal(conflict.status, 409);
  assert.equal((await jsonAs<{ code: string }>(conflict)).code, 'request_reused');
  assert.equal((await jsonAs<{ enabled: boolean }>(await post(base, enable, { requestId, expectedPair }, { cookie }))).enabled, false);
  h.ex.registerTransferPair({ ...SIM_TRANSFER_PAIR, long: `0x${'d'.repeat(40)}` });
  const afterChange = await jsonAs<{ state: string; result: unknown }>(await requestStatus(base, 'aster', 'transfer-switch', requestId, cookie));
  assert.equal(afterChange.state, 'accepted');
  assert.deepEqual(afterChange.result, { state: 'unavailable' });
}));

test('HTTP v1：划转和 ADL 停发核对原配对版本，同编号同尾号的替换账户不能被旧操作停用', () => withServer(async (base, cookie, h) => {
  const { id: pairId, mainAccountId, long } = SIM_TRANSFER_PAIR;
  const old = h.ex.registerTransferPair(SIM_TRANSFER_PAIR);
  assert.match(old.pairVersion ?? '', /^[0-9a-f]{64}$/);
  const adl = `/api/adl/pairs/${pairId}/config` as const;
  const enable = tradeRequestWritePath(`/api/transfer-pairs/${pairId}/enable`);
  const disable = tradeRequestWritePath(`/api/transfer-pairs/${pairId}/disable`);
  const configureAdl = tradeRequestWritePath(adl);
  const batchNotional = '500';
  const switchOn = (expectedPair: typeof old.pairVersion, requestId = executionRequestId(), subject = cookie) =>
    post(base, enable, { requestId, expectedPair }, { cookie: subject });
  const adlOn = (expectedPair?: typeof old.pairVersion, requestId = executionRequestId(), subject = cookie) =>
    post(base, configureAdl, { requestId, expectedPair, autoReduce: true, batchNotional }, { cookie: subject });
  const errorCode = async (answer: Response) => [answer.status, (await jsonAs<{ code: string }>(answer)).code];
  assert.equal((await adlOn()).status, 400);
  assert.equal((await post(base, adl, { requestId: randomUUID(), autoReduce: false, batchNotional }, { cookie })).status, 200);
  assert.equal((await switchOn(old.pairVersion)).status, 200);
  assert.equal((await adlOn(old.pairVersion)).status, 200);
  const firstSwitch = { requestId: executionRequestId(), expectedPair: old.pairVersion };
  const firstAdl = { requestId: executionRequestId(), expectedPair: old.pairVersion, stopOnly: true, autoReduce: false, batchNotional };
  assert.equal((await post(base, configureAdl, firstAdl, { cookie })).status, 200);
  for (const stopOnly of [false, undefined]) {
    assert.deepEqual(await errorCode(await post(base, configureAdl, { ...firstAdl, stopOnly }, { cookie })), [409, 'request_reused']);
  }
  const ordinary = { ...firstAdl, requestId: executionRequestId(), stopOnly: false };
  assert.equal((await post(base, configureAdl, ordinary, { cookie })).status, 200);
  assert.deepEqual(await errorCode(await post(base, configureAdl, { ...ordinary, stopOnly: true }, { cookie })), [409, 'request_reused']);
  assert.equal((await post(base, disable, firstSwitch, { cookie })).status, 200);

  const replacement = `0x${'d'.repeat(36)}${long.slice(-4)}`;
  h.aster.openSubAccount(mainAccountId, replacement, { available: '600' });
  h.asterTrading.openAccount(replacement);
  const current = h.ex.registerTransferPair({ ...SIM_TRANSFER_PAIR, long: replacement });
  assert.deepEqual([current.mainAccountId, current.long, current.short], [old.mainAccountId, old.long, old.short]);
  assert.notEqual(current.pairVersion, old.pairVersion);
  assert.doesNotMatch(JSON.stringify(current), new RegExp(replacement));
  const other = await login(base);
  for (const [operation, submit] of [['transfer-switch', switchOn], ['adl-config', adlOn]] as const) {
    const requestId = executionRequestId();
    const duplicate = await Promise.all([submit(old.pairVersion, requestId), submit(old.pairVersion, requestId)]);
    for (const reply of duplicate) assert.deepEqual(await errorCode(reply), [409, 'pair_changed']);
    const authority = await requestStatus(base, 'aster', operation, requestId, cookie);
    assert.deepEqual(await authority.json(), { version: 1, domain: 'aster', operation, requestId, state: 'rejected', code: 'precondition_failed' });
    assert.equal((await jsonAs<{ state: string }>(await requestStatus(base, 'aster', operation, requestId, other))).state, 'unknown');
    assert.deepEqual(await errorCode(await submit(current.pairVersion, requestId)), [409, 'request_reused']);
    assert.deepEqual(await errorCode(await submit(old.pairVersion, requestId, other)), [409, 'request_reused']);
  }
  assert.equal(h.ex.transferPairs()[0]!.enabled, false);
  assert.equal((await switchOn(current.pairVersion)).status, 200);
  assert.equal((await adlOn(current.pairVersion)).status, 200);

  for (const [operation, path, body, staleState] of [
    ['transfer-switch', disable, firstSwitch, 'unknown'],
    ['adl-config', configureAdl, firstAdl, 'unknown'],
    ['adl-config', configureAdl, ordinary, 'rejected'],
  ] as const) {
    assert.deepEqual(await errorCode(await post(base, path, body, { cookie })), [503, 'trade_request_result_unavailable']);
    const original = await jsonAs<{ state: string; result: unknown }>(await requestStatus(base, 'aster', operation, body.requestId, cookie));
    assert.deepEqual([original.state, original.result], ['accepted', { state: 'unavailable' }]);
    const requestId = executionRequestId();
    assert.deepEqual(await errorCode(await post(base, path, { ...body, requestId }, { cookie })), [409, 'pair_changed']);
    assert.equal((await jsonAs<{ state: string }>(await requestStatus(base, 'aster', operation, requestId, cookie))).state, staleState);
    assert.equal((await post(base, path, { ...body, requestId: executionRequestId(), expectedPair: undefined }, { cookie })).status, 400);
  }
  assert.equal(h.ex.transferPairs()[0]!.enabled, true);
  assert.deepEqual(h.ex.adlPairs()[0]!.config, { autoReduce: true, batchNotional });
  assert.equal(h.ex.adlPairs()[0]!.pairVersion, current.pairVersion);
  assert.equal((await post(base, configureAdl, { ...firstAdl, requestId: executionRequestId(), expectedPair: current.pairVersion }, { cookie })).status, 200);
  assert.deepEqual(h.ex.adlPairs()[0]!.config, { autoReduce: false, batchNotional });
  assert.equal((await post(base, disable, { ...firstSwitch, requestId: executionRequestId(), expectedPair: current.pairVersion }, { cookie })).status, 200);
  assert.equal(h.ex.transferPairs()[0]!.enabled, false);
}));

test('HTTP v1：ASTER 过期划转参数持久拒绝原号，载入新值后可用新号修改', () => withServer(async (base, cookie, h) => {
  const { id: pairId, pairVersion: expectedPair, config: expected } = h.ex.registerTransferPair(SIM_TRANSFER_PAIR);
  const legacy = `/api/transfer-pairs/${pairId}/config` as const;
  const path = tradeRequestWritePath(legacy);
  const latest = { ...expected, threshold: '20' };
  const body = { ...expected, threshold: '30', requestId: executionRequestId(), expected, expectedPair };
  assert.equal((await post(base, path, { ...body, expectedPair: undefined }, { cookie })).status, 400);
  assert.equal((await post(base, legacy, { ...latest, requestId: randomUUID(), expected }, { cookie })).status, 200);
  const refused = await post(base, path, body, { cookie });
  assert.deepEqual([refused.status, (await jsonAs<{ code: string }>(refused)).code], [409, 'config_changed']);
  const status = (id: string, subject = cookie) => requestStatus(base, 'aster', 'transfer-config', id, subject);
  const verdict = { version: 1, domain: 'aster', operation: 'transfer-config', requestId: body.requestId, state: 'rejected', code: 'precondition_failed' };
  assert.deepEqual(await (await status(body.requestId)).json(), verdict);
  assert.equal((await jsonAs<{ state: string }>(await status(body.requestId, await login(base)))).state, 'unknown');
  assert.equal(h.store.db.prepare('SELECT 1 FROM commands WHERE request_id=?').get(body.requestId), undefined);
  assert.deepEqual(h.ex.transferPairs()[0]!.config, latest);
  const conflict = await post(base, path, { ...body, expected: latest }, { cookie });
  assert.deepEqual([conflict.status, (await jsonAs<{ code: string }>(conflict)).code], [409, 'request_reused']);

  const legacyId = randomUUID();
  assert.equal((await post(base, legacy, { ...body, requestId: legacyId, expectedPair: undefined }, { cookie })).status, 409);
  assert.equal((await jsonAs<{ state: string }>(await status(legacyId))).state, 'unknown');
  const reloaded = { ...body, requestId: executionRequestId(), expected: latest };
  assert.equal((await post(base, path, reloaded, { cookie })).status, 200);
  assert.equal((await jsonAs<{ state: string }>(await status(reloaded.requestId))).state, 'accepted');
  assert.equal(h.ex.transferPairs()[0]!.config.threshold, '30');
  h.ex.registerTransferPair({ ...SIM_TRANSFER_PAIR, long: `0x${'d'.repeat(40)}` });
  h.ex.registerTransferPair(SIM_TRANSFER_PAIR);
  const original = await jsonAs<{ state: string; result: unknown }>(await status(reloaded.requestId));
  assert.deepEqual([original.state, original.result], ['accepted', { state: 'unavailable' }]);
  assert.equal((await post(base, path, reloaded, { cookie })).status, 503);
  assert.deepEqual(await (await status(body.requestId)).json(), verdict);
}));

test('HTTP v1：两腿及四腿预览过期的明确拒绝可按原号核对，跨会话和错误操作不可见', () => withServer(async (base, cookie, h) => {
  const cases = [
    { operation: 'confirm', original: '/api/confirm', preview: '/api/preview', intent: openIntent() },
    { operation: 'confirm-four-leg', original: '/api/four-leg/confirm', preview: '/api/four-leg/preview', intent: fourLegOpenIntent() },
  ] as const;
  for (const { operation, original, preview, intent } of cases) {
    const reply = await post(base, preview, intent, { cookie });
    assert.equal(reply.status, 200);
    const plan = await jsonAs<{ id: string; expiresAt: number }>(reply);
    assert.ok(plan.expiresAt > h.clock.now);
    h.advance(plan.expiresAt - h.clock.now);
    const path = tradeRequestWritePath(original);
    const body = { previewId: plan.id, requestId: executionRequestId(), confirmLive: true };
    const refused = await post(base, path, body, { cookie });
    assert.equal(refused.status, 409);
    assert.equal((await jsonAs<{ code: string }>(refused)).code, 'preview_invalid');
    const key = { version: 1, domain: 'execution', operation, requestId: body.requestId };
    const answer = await requestStatus(base, 'execution', operation, body.requestId, cookie);
    assert.equal(answer.status, 200);
    assert.deepEqual(await answer.json(), { ...key, state: 'rejected', code: 'precondition_failed' });
    assert.deepEqual(await (await requestStatus(base, 'execution', operation, body.requestId, await login(base))).json(),
      { ...key, state: 'unknown' });
    assert.deepEqual(await (await requestStatus(base, 'execution', 'native-start', body.requestId, cookie)).json(),
      { ...key, operation: 'native-start', state: 'unknown' });

    const replay = await post(base, path, body, { cookie });
    assert.equal((await jsonAs<{ code: string }>(replay)).code, 'preview_invalid');
    const changed = await post(base, path, { ...body, previewId: randomUUID() }, { cookie });
    assert.equal((await jsonAs<{ code: string }>(changed)).code, 'request_reused');
    assert.equal(h.ex.recentJobs(10).length, 0);
  }
}));

test('HTTP v1：写入别名保留原鉴权、标记、输入检查，只开放登记的 POST', () => withServer(async (base, cookie, h) => {
  const preview = await jsonAs<{ id: string }>(await post(base, '/api/preview', openIntent(), { cookie }));
  const path = tradeRequestWritePath('/api/confirm');
  const body = { previewId: preview.id, requestId: executionRequestId(), confirmLive: true };
  assert.equal((await post(base, path, body, {})).status, 401);
  assert.equal((await post(base, path, body, { cookie, 'x-pa-executor': '0' })).status, 403);
  assert.equal((await fetch(base + path, { headers: { cookie } })).status, 404);
  assert.equal((await post(base, tradeRequestWritePath('/api/session/logout-all'), {}, { cookie })).status, 404);
  assert.equal((await post(base, tradeRequestWritePath('/api/preview'), openIntent(), { cookie })).status, 404);
  assert.equal((await post(base, path, { ...body, requestId: undefined }, { cookie })).status, 400);
  assert.equal((await post(base, path, { ...body, requestId: randomUUID() }, { cookie })).status, 400);
  assert.equal(h.ex.recentJobs(10).length, 0);
  assert.equal((await post(base, path, body, { cookie })).status, 200);
  assert.equal(h.ex.recentJobs(10).length, 1);
}));

test('HTTP v1：原生启停别名按原请求号和登录会话回查，重复提交只处理同一规则', () => withServer(async (base, cookie, h) => {
  const plan = await post(base, '/api/native-spread/preview', {
    symbol: 'BTCUSDT', longVenue: 'binance', shortVenue: 'bybit', action: 'open', quantity: '0.01', slippageBps: 10,
    automation: { openPercent: '1', closePercent: '0.2', rounds: 1, maxLegUsdt: '1100' },
  }, { cookie });
  assert.equal(plan.status, 200);
  const { id } = await jsonAs<{ id: string }>(plan);
  const start = { previewId: id, requestId: executionRequestId(), confirmLive: true };
  const stop = { id, requestId: executionRequestId() };
  const otherCookie = await login(base);
  const scenarios = [
    ['native-start', '/api/native-spread/start', start],
    ['native-stop', '/api/native-spread/stop', stop],
  ] as const;
  for (const [operation, path, body] of scenarios) {
    const versioned = tradeRequestWritePath(path);
    assert.equal((await post(base, versioned, body, {})).status, 401);
    assert.equal((await post(base, path, body, { cookie })).status, 400);
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await post(base, versioned, body, { cookie });
      assert.equal(response.status, 200);
      if (operation === 'native-start') assert.equal((await jsonAs<{ duplicate: boolean }>(response)).duplicate, attempt > 0);
      else assert.equal((await jsonAs<{ phase: string }>(response)).phase, 'ended');
    }
    const answer = await requestStatus(base, 'execution', operation, body.requestId, cookie);
    assert.equal(answer.status, 200);
    const { state, receipt } = await jsonAs<{ state: string; receipt: { reference: unknown } }>(answer);
    assert.equal(state, 'accepted');
    assert.deepEqual(receipt.reference, { kind: 'native-rule', id });
    assert.deepEqual(await (await requestStatus(base, 'execution', operation, body.requestId, otherCookie)).json(),
      { version: 1, domain: 'execution', operation, requestId: body.requestId, state: 'unknown' });
  }
  assert.deepEqual(h.ex.nativeState().rules.map(rule => [rule.id, rule.phase]), [[id, 'ended']]);
  assert.deepEqual(h.ex.nativeState().jobs, []);
  assert.deepEqual([h.binance.arrived.place, h.bybit.arrived.place], [0, 0]);
}, { nativeSpread: true }));

test('HTTP v1：正式 v0.166.2 找不到新版写入路径，不确认或启用', async t => {
  const oldSource = process.env.TP_TRADE_REQUEST_ROLLBACK_SOURCE;
  if (!oldSource) { t.skip('没有提供 v0.166.2 源码'); return; }
  const fixture = await import(pathToFileURL(join(oldSource, 'test/executor-http-fixture.ts')).href) as typeof import('./executor-http-fixture.ts');
  const baseline = await import(pathToFileURL(join(oldSource, 'test/harness.ts')).href) as typeof import('./harness.ts');
  const h = baseline.createHarness();
  baseline.bindAccounts(h.ex);
  h.ex.registerTransferPair(SIM_TRANSFER_PAIR);
  const server = fixture.createExecutorServer({ executor: h.ex, accessToken: TOKEN });
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    const cookie = await login(base);
    const enable = '/api/transfer-pairs/sim-pair/enable', requestId = randomUUID();
    const preview = await jsonAs<{ id: string }>(await post(base, '/api/preview', openIntent(), { cookie }));
    const body = { previewId: preview.id, requestId: randomUUID(), confirmLive: true };
    const versioned = { ...body, requestId: executionRequestId() };
    assert.equal((await post(base, tradeRequestWritePath('/api/confirm'), versioned, { cookie })).status, 404);
    assert.equal((await post(base, tradeRequestWritePath(enable), { requestId: executionRequestId() }, { cookie })).status, 404);
    assert.equal((await post(base, '/api/confirm', versioned, { cookie })).status, 400);
    assert.equal((await post(base, enable, { requestId: executionRequestId() }, { cookie })).status, 400);
    assert.equal(h.ex.recentJobs(10).length, 0);
    assert.equal(h.ex.transferPairs()[0]!.enabled, false);
    assert.equal((await post(base, '/api/confirm', body, { cookie })).status, 200);
    assert.equal((await post(base, enable, { requestId }, { cookie })).status, 200);
  } finally {
    await new Promise(resolve => server.close(resolve));
    h.dispose();
  }
});

test('正式旧版首次启用原生前没有原生表，同库拒绝主执行新版编号并能接受原有 UUID', async t => {
  const oldSource = process.env.TP_TRADE_REQUEST_ROLLBACK_SOURCE;
  if (!oldSource) { t.skip('没有提供正式旧版源码'); return; }
  const fixture = await import(pathToFileURL(join(oldSource, 'test/executor-http-fixture.ts')).href) as typeof import('./executor-http-fixture.ts');
  const oldExecutor = await import(pathToFileURL(join(oldSource, 'src/executor.ts')).href) as typeof import('../src/executor.ts');
  const oldStore = await import(pathToFileURL(join(oldSource, 'src/store.ts')).href) as typeof import('../src/store.ts');
  const oldNative = await import(pathToFileURL(join(oldSource, 'src/native-spread/rules.ts')).href) as typeof import('../src/native-spread/rules.ts');
  const expectedSession = (port: number) => `${sessionCookieName(port)}=${SESSION}`;
  const requestId = executionRequestId(), legacyId = randomUUID();
  const h = createHarness();
  t.after(() => h.dispose());
  bindAccounts(h.ex);

  const first = await startServer(h);
  let jobId: string;
  try {
    const headers = { cookie: expectedSession(first.port) };
    const preview = await jsonAs<{ id: string }>(await post(first.base, '/api/preview', openIntent(), headers));
    const confirmed = await post(first.base, tradeRequestWritePath('/api/confirm'), { previewId: preview.id, requestId, confirmLive: true }, headers);
    assert.equal(confirmed.status, 200);
    jobId = (await jsonAs<{ job: { id: string } }>(confirmed)).job.id;
    assert.equal(h.store.db.prepare('SELECT job_id FROM commands WHERE request_id=?').get(requestId)?.job_id, jobId);
    assert.equal(h.store.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='native_spread_rules'").get(), undefined);
  } finally {
    await new Promise(resolve => first.server.close(resolve));
    h.ex.close();
  }

  const store = oldStore.openStore(h.file);
  try {
    const old = oldExecutor.createExecutor({ store, nativeRules: oldNative.createNativeRules, connectors: [h.binance, h.bybit], now: () => h.clock.now });
    assert.equal(old.acquire(), true);
    const server = fixture.createExecutorServer({ executor: old, accessToken: TOKEN, session: SESSION });
    try {
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      const port = (server.address() as AddressInfo).port, base = `http://127.0.0.1:${port}`;
      const headers = { cookie: expectedSession(port) };
      const preview = await jsonAs<{ id: string }>(await post(base, '/api/native-spread/preview', {
        symbol: 'BTCUSDT', longVenue: 'binance', shortVenue: 'bybit', action: 'open', quantity: '0.01', slippageBps: 10,
        automation: { openPercent: '1', closePercent: '0.2', rounds: 1, maxLegUsdt: '1100' },
      }, headers));
      const body = { previewId: preview.id, requestId, confirmLive: true };
      const oldPath = '/api/native-spread/start';
      assert.equal((await post(base, tradeRequestWritePath(oldPath), body, headers)).status, 404);
      assert.equal((await post(base, oldPath, body, headers)).status, 400);
      assert.equal(store.db.prepare('SELECT count(*) AS n FROM native_spread_rules').get()!.n, 0);
      const accepted = await post(base, oldPath, { ...body, requestId: legacyId }, headers);
      assert.equal(accepted.status, 200);
      const replay = await post(base, oldPath, { ...body, requestId: legacyId }, headers);
      assert.equal((await jsonAs<{ duplicate: boolean }>(replay)).duplicate, true);
      assert.equal(store.db.prepare('SELECT id FROM native_spread_rules WHERE request=?').get(legacyId)?.id, preview.id);
    } finally {
      await new Promise(resolve => server.close(resolve));
      old.close();
    }
  } finally { store.close(); }

  assert.equal(h.restart().acquire(), true);
  const latest = await startServer(h);
  try {
    const cookie = expectedSession(latest.port);
    const query = (operation: string, id: string, subject = cookie) => requestStatus(latest.base, 'execution', operation, id, subject);
    const accepted = await jsonAs<{ state: string; receipt: { reference: unknown } }>(await query('confirm', requestId));
    assert.equal(accepted.state, 'accepted');
    assert.deepEqual(accepted.receipt.reference, { kind: 'job', id: jobId });
    assert.equal((await jsonAs<{ state: string }>(await query('native-start', requestId))).state, 'unknown');
    assert.equal((await jsonAs<{ state: string }>(await query('native-start', legacyId))).state, 'accepted');
    assert.equal((await jsonAs<{ state: string }>(await query('confirm', requestId, await login(latest.base)))).state, 'unknown');
  } finally { await new Promise(resolve => latest.server.close(resolve)); }
});

test('HTTP v1：只有执行器已鉴权的注册别名能设置可信编号标记', async t => {
  const h = createHarness(), path = '/api/crossex/receipt-fixture';
  t.after(() => h.dispose());
  const readTokens = createReadTokens({ dir: h.dir, log: () => {} });
  const issued = readTokens.generate({ name: 'ro', scopes: ['public', 'system', 'portfolio'] });
  const moduleHttp = registerModuleHttp([{ key: 'receiptFixture', enabled: () => true, routes: [{
    method: 'POST', path, async handle(request) {
      await request.readJson();
      return { status: 200, body: { numbered: request.numberedTradeWrite === true, session: request.access === 'session' } };
    },
  }] }]);
  const server = createExecutorServer({ executor: h.ex, accessToken: TOKEN, moduleHttp, readTokens, tradeRequests: {
    crossex: { operations: ['fixture'], writePaths: [path], read: () => ({ state: 'unknown' }) },
  } });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    const cookie = await login(base), requestId = randomUUID();
    const legacy = await post(base, path, { requestId, numberedTradeWrite: true }, { cookie, 'x-numbered-trade-write': 'true' });
    assert.deepEqual(await legacy.json(), { numbered: false, session: true });
    const versioned = await post(base, tradeRequestWritePath(path), { requestId }, { cookie });
    assert.deepEqual(await versioned.json(), { numbered: true, session: true });
    const readOnly = await post(base, tradeRequestWritePath(path), { requestId }, { authorization: 'Bearer ' + issued.token, cookie });
    assert.equal(readOnly.status, 403);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('HTTP v1：代理错误、空应答或无效成功正文替换已落盘的确认应答时，页面继续按原号查证', async () => {
  const cases = [
    {
      confirmPath: '/api/confirm', previewPath: '/api/preview', intent: openIntent(), operation: 'confirm', jobs: 1,
      replies: [
        ...[409, 400].map(status => () => Response.json({ code: 'proxy_conflict', message: '合成代理应答' }, { status })),
        () => new Response(null, { status: 204 }),
        () => new Response('', { headers: { 'content-length': '0' } }),
        () => Response.json({}),
        () => Response.json({ accepted: false, job: { id: 'proxy-job' } }),
      ],
    },
    {
      confirmPath: '/api/four-leg/confirm', previewPath: '/api/four-leg/preview', intent: fourLegOpenIntent(), operation: 'confirm-four-leg', jobs: 2,
      replies: [
        () => Response.json({ accepted: true, group: 'proxy-group', jobs: [{ id: 'proxy-job' }] }),
        () => Response.json({ accepted: true, group: 'proxy-group', jobs: [{ id: 'proxy-job' }, { id: 'proxy-job' }] }),
      ],
    },
  ] as const;
  for (const item of cases) for (const reply of item.replies) await withServer(async (base, cookie, h) => {
    const preview = await (await post(base, item.previewPath, item.intent, { cookie })).json() as { id: string };
    const uuid = randomUUID(), requestId = tradeRequestIdForDomain('execution', uuid);
    const queries: string[] = [], realJobs: string[] = [];
    let writes = 0, value: string | null = null;
    const tracker = createTradeRequestTracker({
      makeId: () => uuid,
      storage: () => ({ getItem: () => value, setItem: (_key, next) => { value = next; }, removeItem: () => { value = null; } }),
    });
    const direct = globalThis.fetch;
    globalThis.fetch = async (input, options) => {
      assert.equal(typeof input, 'string');
      const url = new URL(String(input), base);
      const headers = new Headers(options?.headers);
      headers.set('cookie', cookie);
      const response = await direct(url, { ...options, headers });
      if (url.pathname === tradeRequestWritePath(item.confirmPath)) {
        writes++;
        assert.equal(response.status, 200);
        await response.arrayBuffer();
        realJobs.push(...h.ex.recentJobs(10).map(job => job.id));
        assert.equal(realJobs.length, item.jobs, '执行器在代理替换响应前已经持久受理');
        return reply();
      }
      if (url.pathname === TRADE_REQUEST_STATUS_PATH) queries.push(url.searchParams.get('requestId')!);
      return response;
    };
    try {
      const answer = await tracker.submit({ slot: 'proxy-fixture', label: '确认', domain: 'execution', operation: item.operation, target: preview.id },
        number => writeTradeRequest(item.confirmPath, { requestId: number, previewId: preview.id, confirmLive: true }));
      assert.equal(answer.state, 'recovered');
      assert.equal(answer.acceptance.state, 'accepted');
      assert.ok(realJobs.includes(answer.acceptance.receipt.reference.id));
      assert.deepEqual(queries, [requestId]);
      assert.equal(writes, 1);
      assert.equal(tracker.snapshot(), null);
    } finally { globalThis.fetch = direct; }
  });
});
