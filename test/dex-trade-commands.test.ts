import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { basename, join } from 'node:path';
import test from 'node:test';
import { closeServer, listenServer, loginCookie } from './helpers/http-server.ts';
import { makeTempDir, removeTempDir } from './helpers/temp-dir.ts';
import { COMMAND_RETENTION_MS, MAX_NULL_ROW_CLAIMS, createDexCommandStore, type CommandStorage } from '../src/dex/command-store.ts';
import { dexCommandKey, type DexCommandWrite } from '../src/dex/command-write.ts';
import { dexHttp, dexTradeRequestReader } from '../src/dex/http.ts';
import { createDexClient, pageTimeoutMs } from '../src/dex/ipc.ts';
import { startDex } from '../src/dex/main.ts';
import { createVarLighterModule } from '../src/dex/modules.ts';
import { createDexServer } from '../src/dex/server.ts';
import { DEX_COMMAND_PATH, DEX_COMMAND_STATUS } from '../src/dex/trade-commands.ts';
import { createExecutorServer } from '../src/http.ts';
import { registerModuleHttp } from '../src/module-routes.ts';
import { createReadTokens, READ_SCOPES } from '../src/read-token.ts';
import { openSessionStore } from '../src/sessions.ts';
import type { TradeRequestStatus } from '../src/trade-request.ts';
import { DEFAULT_LIVE_SETTINGS, LIVE_SETTINGS_KEY, type LiveSettings } from '../src/varlighter/live.ts';
import { openVarLighterStore, SETTINGS_KEY, VARLIGHTER_FILE } from '../src/varlighter/store.ts';
import { DEX_COMMANDS, isPureDexReduction } from '../src/dex/trade-commands.ts';
import { DEFAULT_GLOBAL, DEFAULT_SYMBOL } from '../src/varlighter/strategy.ts';
import type { Settings } from '../src/varlighter/views.ts';
import { dexCommandFixtureId as commandId } from './dex-command-fixture.ts';
import { createHarness } from './harness.ts';

const socketIn = (dir: string, name: string) => process.platform === 'win32'
  ? `\\\\.\\pipe\\${basename(dir)}-${name}` : join(dir, `${name}.sock`);
const offline = { fetchImpl: (async () => { throw new Error('不接外网'); }) as typeof fetch, connect: () => { throw new Error('不接外网'); } };

test('编号命令通过网页会话、执行面和 DEX IPC，写前掉答未知，写后按号核对且重启不重做', async t => {
  const dir = makeTempDir('tp-dex-trade-');
  const socket = socketIn(dir, 'dex');
  const h = createHarness();
  const client = createDexClient(socket);
  const forward = { page: client.page };
  const seeded = openVarLighterStore(join(dir, VARLIGHTER_FILE));
  seeded.setState(LIVE_SETTINGS_KEY, { ...DEFAULT_LIVE_SETTINGS, on: true }, Date.now());
  seeded.close();
  const module = createVarLighterModule('dex', dir, offline, () => {}, Date.now);
  const path = `${DEX_COMMAND_PATH}settings`;
  let fault: 'before' | 'after' | null = null;
  let dispatched = 0;
  const dex = createDexServer({ ...module.handlers, crash: () => null, async trade(request) {
    if (request.method === 'POST' && fault === 'before') throw new Error('模拟写前掉答');
    if (request.method === 'POST') dispatched++;
    const answer = await module.handlers.trade(request);
    if (request.method === 'POST' && fault === 'after') throw new Error('模拟写后掉答');
    return answer;
  } }, 'new');
  let finishDex = async () => {
    const closed = once(dex.server, 'close');
    dex.close(); await closed;
    await module.run({ stopped: () => true, pause: async () => {} });
  };
  const executorHttp = () => createExecutorServer({
    executor: h.ex, accessToken: 'test-dex-access-only', readTokens: createReadTokens({ dir, log() {} }), log() {},
    sessions: openSessionStore({ file: join(dir, 'http-session'), log() {} }),
    moduleHttp: registerModuleHttp([dexHttp(forward)]),
    tradeRequests: { dex: dexTradeRequestReader(forward) },
  });
  let server = executorHttp();
  const stopExecutor = async () => {
    server.closeAllConnections();
    await closeServer(server);
  };
  t.after(async () => {
    client.close(); await stopExecutor();
    await finishDex(); h.dispose(); removeTempDir(dir);
  });
  await new Promise<void>(resolve => dex.server.listen(socket, resolve));
  const { port: executorPort, base } = await listenServer(server);
  const login = () => loginCookie(base, 'test-dex-access-only');
  const cookie = await login(), other = await login();
  const write = (path: string, body: unknown, identity = cookie, csrf = true) => fetch(base + path, { method: 'POST',
    headers: { connection: 'close', cookie: identity, 'content-type': 'application/json', ...(csrf ? { 'x-pa-executor': '1' } : {}) }, body: JSON.stringify(body) });
  const submit = (requestId: string, input: unknown, identity = cookie) => write(`/api/varlighter/${path}`, { requestId, input }, identity);
  const assertUnconfirmed = async (requestId: string, input: unknown) => {
    const response = await submit(requestId, input);
    assert.equal(response.status, 502);
    assert.deepEqual(await response.json(), { version: 1, domain: 'dex', operation: 'settings', requestId, state: 'unknown' });
  };
  const statusUrl = (id: string, operation = 'settings') => `${base}/api/trade-requests/v1/status?domain=dex&operation=${operation}&requestId=${id}`;
  const status = (id: string, identity = cookie, operation = 'settings') => fetch(statusUrl(id, operation), { headers: { connection: 'close', cookie: identity } });
  const json = async <T,>(reply: Promise<Response>) => await (await reply).json() as T;
  const view = async () => (await json<{ settings: { revision: number } }>(fetch(`${base}/api/varlighter/state`, { headers: { connection: 'close', cookie } }))).settings;
  const input = { revision: 0, global: { paused: true } };
  const longestId = commandId('order-bench-reconcile', { clientId: 70_368_744_177_665 });
  assert.equal(longestId.length, 115);
  assert.deepEqual(await json<TradeRequestStatus>(status(longestId, cookie, 'order-bench-reconcile')), {
    version: 1, domain: 'dex', operation: 'order-bench-reconcile', requestId: longestId, state: 'unknown',
  });

  assert.equal((await fetch(statusUrl(randomUUID()))).status, 401);
  const tokenReply = await write('/api/read-token/generate', { name: 'dex-read-test', scopes: READ_SCOPES });
  assert.equal(tokenReply.status, 200);
  const { token } = await tokenReply.json() as { token: string };
  assert.equal((await fetch(statusUrl(randomUUID()), { headers: { authorization: `Bearer ${token}` } })).status, 403);
  assert.equal((await write(`/api/varlighter/${path}`, { requestId: randomUUID(), input }, cookie, false)).status, 403);

  const before = commandId('settings', input);
  fault = 'before';
  await assertUnconfirmed(before, input);
  assert.equal((await json<TradeRequestStatus>(status(before))).state, 'unknown');
  assert.equal((await view()).revision, 0);

  const after = commandId('settings', input);
  fault = 'after';
  await assertUnconfirmed(after, input);
  fault = null;
  const proof = await json<TradeRequestStatus>(status(after));
  assert.ok(proof.state === 'accepted');
  assert.deepEqual(proof.receipt.reference, { kind: 'settings-revision', id: '1' });
  assert.equal((await view()).revision, 1);
  assert.equal((await json<TradeRequestStatus>(status(after, other))).state, 'unknown');
  assert.equal((await json<TradeRequestStatus>(status(after, cookie, 'live-close'))).state, 'unknown');
  const [header, fingerprint] = after.split('.') as [string, string];
  const alternateCase = header + '.' + fingerprint.slice(0, -1).replace(/[a-z]/i,
    letter => letter === letter.toLowerCase() ? letter.toUpperCase() : letter.toLowerCase()) + fingerprint.at(-1);
  assert.notEqual(alternateCase, after);
  assert.equal((await json<TradeRequestStatus>(status(alternateCase))).state, 'unknown');
  assert.equal((await submit(after, input, other)).status, 409);
  const duplicate = await json<TradeRequestStatus>(submit(after, { global: { paused: true }, revision: 0 }));
  assert.ok(duplicate.state === 'accepted');
  assert.equal(duplicate.requestId, after);
  assert.deepEqual(duplicate.receipt, proof.receipt);
  assert.equal((await submit(after, { ...input, global: { paused: false } })).status, 409);
  assert.equal((await view()).revision, 1);

  const rejectedLost = commandId('settings', input);
  fault = 'after';
  await assertUnconfirmed(rejectedLost, input);
  fault = null;
  const denied = await json<TradeRequestStatus>(status(rejectedLost));
  assert.deepEqual(denied, { version: 1, domain: 'dex', operation: 'settings', requestId: rejectedLost, state: 'rejected', code: 'precondition_failed' });
  assert.equal((await json<TradeRequestStatus>(status(rejectedLost, other))).state, 'unknown');

  // Legacy executor adapter leaves the new request on the legacy IPC page path.
  assert.equal((await client.page({ method: 'POST', path, query: [], body: { requestId: randomUUID(), input } })).status, 404);
  assert.equal((await client.page({ method: 'GET', path: DEX_COMMAND_STATUS, query: [['operation', 'settings'], ['requestId', after]] })).status, 404);

  await finishDex(); finishDex = async () => {};
  assert.equal((await status(after)).status, 503);
  const restarted = startDex({ socket, stateDir: dir, build: 'new-restarted', options: offline, log() {} });
  finishDex = restarted.stop;
  await restarted.ready;
  assert.deepEqual(await (await status(after)).json(), proof);
  const repeat = await json<TradeRequestStatus>(submit(after, input));
  assert.ok(repeat.state === 'accepted');
  assert.deepEqual(repeat.receipt, proof.receipt);
  assert.equal((await view()).revision, 1);
  assert.equal(dispatched, 5, '写前断开没有进入处理，重复和冲突只进回执层');
  assert.equal((await write('/api/varlighter/settings', { revision: 1, global: { paused: false } })).status, 200);
  assert.equal((await view()).revision, 2);
  const original = await json<TradeRequestStatus>(status(after));
  assert.ok(original.state === 'accepted');
  assert.deepEqual(original.result, { state: 'available', value: { revision: 1 } });
  assert.deepEqual(await json<TradeRequestStatus>(submit(after, input)), original);
  const rejectedId = commandId('settings', input);
  assert.equal((await submit(rejectedId, input)).status, 409);
  assert.deepEqual(await json<TradeRequestStatus>(status(rejectedId)), {
    version: 1, domain: 'dex', operation: 'settings', requestId: rejectedId, state: 'rejected', code: 'precondition_failed',
  });

  const live = () => json<{ settings: LiveSettings }>(fetch(`${base}/api/varlighter/live`, { headers: { connection: 'close', cookie } }));
  const switchPath = `/api/varlighter/${DEX_COMMAND_PATH}live-settings`;
  const initialLimits = (await live()).settings.limits;
  const initialLimit = initialLimits.perTradeUsd;
  const firstCfg = { limits: { ...initialLimits, perTradeUsd: initialLimit + 1 } };
  const configA = commandId('live-settings', firstCfg);
  const firstLimit = await json<TradeRequestStatus>(write(switchPath, { requestId: configA, input: firstCfg }));
  assert.equal(firstLimit.state, 'accepted', JSON.stringify(firstLimit));
  if (firstLimit.state !== 'accepted') throw new Error('缺少实盘设置回执');
  assert.equal(firstLimit.receipt.reference.id, configA);
  const secondCfg = { limits: { ...initialLimits, perTradeUsd: initialLimit + 2 } };
  assert.equal((await write(switchPath, { requestId: commandId('live-settings', secondCfg), input: secondCfg })).status, 200);
  assert.equal((await live()).settings.limits.perTradeUsd, initialLimit + 2);
  assert.deepEqual(await json<TradeRequestStatus>(status(configA, cookie, 'live-settings')), firstLimit);
  assert.deepEqual(await json<TradeRequestStatus>(write(switchPath, { requestId: configA, input: firstCfg })), firstLimit);

  const initialLive = (await live()).settings;
  assert.equal(initialLive.on, true);
  const legacyStart = (requestId: string) => write('/api/varlighter/order-bench/start', {
    requestId, confirmed: true, venue: 'entropy', symbol: 'NVDA', count: 1,
  });
  const db = new DatabaseSync(join(dir, VARLIGHTER_FILE));
  try {
    const originalKey = dexCommandKey(configA);
    const changeAcceptedAt = db.prepare("UPDATE state SET json = json_set(json, '$.receipt.acceptedAt', ?) WHERE key = ?");
    changeAcceptedAt.run('invalid', originalKey);
    const brokenStatus = await status(configA, cookie, 'live-settings');
    assert.equal(brokenStatus.status, 503);
    assert.equal(((await brokenStatus.json()) as TradeRequestStatus).state, 'unavailable');
    assert.equal((await json<TradeRequestStatus>(status(configA, other, 'live-settings'))).state, 'unknown');
    assert.equal((await write(switchPath, { requestId: configA, input: firstCfg }, other)).status, 409);
    assert.equal((await write(switchPath, { requestId: configA, input: { ...firstCfg, on: false } }, other)).status, 409);
    assert.equal((await submit(configA, { revision: 2, global: { paused: true } })).status, 400);
    assert.equal((await live()).settings.on, true);
    changeAcceptedAt.run(firstLimit.receipt.acceptedAt, originalKey);
    assert.deepEqual(await json<TradeRequestStatus>(status(configA, cookie, 'live-settings')), firstLimit);

    db.exec("CREATE TRIGGER fail_dex_receipt BEFORE INSERT ON state WHEN NEW.key LIKE 'dexCommand:v2:%' AND json_type(NEW.json, '$.receipt') IS NOT NULL BEGIN SELECT RAISE(ABORT, 'receipt fault'); END");
    const stopInput = { on: false, limits: { ...initialLive.limits, perTradeUsd: initialLive.limits.perTradeUsd + 1 } };
    const reduceId = commandId('live-settings', stopInput);
    const stop = await json<TradeRequestStatus>(write(switchPath, { requestId: reduceId, input: stopInput }));
    assert.equal(stop.state, 'unknown');
    assert.equal((await live()).settings.on, false);
    assert.deepEqual((await live()).settings.limits, initialLive.limits);
    assert.equal((await json<TradeRequestStatus>(status(reduceId, cookie, 'live-settings'))).state, 'unknown');
    assert.equal((await write(switchPath, { requestId: reduceId, input: { on: true } })).status, 409);
    db.exec('DROP TRIGGER fail_dex_receipt');

    db.exec("CREATE TRIGGER fail_dex_claim BEFORE INSERT ON state WHEN NEW.key LIKE 'dexCommand:v2:%' BEGIN SELECT RAISE(ABORT, 'claim fault'); END");
    const paused = { revision: 2, global: { paused: true } }, pauseId = commandId('settings', paused);
    const changed = { revision: 2, global: { minSamples: 180 } };
    await assertUnconfirmed(commandId('settings', changed), changed);
    assert.equal((await view()).revision, 2);
    assert.equal((await json<TradeRequestStatus>(submit(pauseId, paused))).state, 'unknown');
    assert.equal((await view()).revision, 3);
    db.exec('DROP TRIGGER fail_dex_claim');
    const alreadyClaimed = await legacyStart(pauseId);
    assert.equal(alreadyClaimed.status, 400);
    assert.equal(((await alreadyClaimed.json()) as { code: string }).code, 'invalid_request_id');

    await finishDex(); finishDex = async () => {};
    const afterOutage = startDex({ socket, stateDir: dir, build: 'reopened-after-outage', options: offline, log() {} });
    finishDex = afterOutage.stop;
    await afterOutage.ready;
    await stopExecutor();
    server = executorHttp();
    await new Promise<void>(resolve => server.listen(executorPort, '127.0.0.1', resolve));
    assert.deepEqual(await json<TradeRequestStatus>(status(rejectedLost)), denied);
    assert.deepEqual(await json<TradeRequestStatus>(status(configA, cookie, 'live-settings')), firstLimit);
    assert.equal((await submit(pauseId, { revision: 3, global: { paused: false } })).status, 409);
    assert.equal((await legacyStart(pauseId)).status, 400, '重启后旧入口仍拒绝新版编号');
    assert.equal((await json<TradeRequestStatus>(status(pauseId))).state, 'unknown');
    assert.equal((await view()).revision, 3);
  } finally { db.close(); }
});

test('新版执行面遇到旧 DEX 时不会调度旧 page handler，旧路径仍可用', async t => {
  const dir = makeTempDir('tp-dex-old-');
  const socket = socketIn(dir, 'old');
  let legacyWrites = 0;
  const legacy = createDexServer({ async page() { legacyWrites++; return { status: 200, body: { ok: true } }; }, token() { return false; }, tokenDigest() { return null; }, crash() { return null; } }, 'old');
  const client = createDexClient(socket);
  t.after(async () => { client.close(); const closed = once(legacy.server, 'close'); legacy.close(); await closed; removeTempDir(dir); });
  await new Promise<void>(resolve => legacy.server.listen(socket, resolve));
  const tradeSubject = 's'.repeat(43), requestId = commandId('live-resume', {}), path = `${DEX_COMMAND_PATH}live-resume`;
  assert.deepEqual(await client.page({ method: 'POST', path, query: [], tradeSubject, body: { requestId, input: {} } }), {
    status: 404, body: { code: 'dex_command_unsupported', message: '未知 DEX 操作', notSentRequestId: requestId },
  });
  client.setCompatible(false);
  assert.deepEqual(await client.page({ method: 'POST', path, query: [], tradeSubject, body: { requestId, input: {} } }), {
    status: 503, body: { code: 'dex_unavailable', message: 'DEX 价差服务版本与执行服务不匹配', notSentRequestId: requestId },
  });
  client.setCompatible(true);
  assert.deepEqual(await dexTradeRequestReader({ page: client.page }).read({ domain: 'dex', operation: 'live-resume', requestId }, {
    subject: tradeSubject, signal: new AbortController().signal,
  }), { state: 'unavailable' });
  assert.equal(legacyWrites, 0);
  assert.equal((await client.page({ method: 'POST', path: 'live/resume', query: [], body: {} })).status, 200);
  assert.equal(legacyWrites, 1);
  assert.equal(pageTimeoutMs({ method: 'POST', path: `${DEX_COMMAND_PATH}scalp-config` }), 25_000);
  assert.equal(pageTimeoutMs({ method: 'POST', path: 'maker/close' }), 35_000);
  assert.equal(pageTimeoutMs({ method: 'POST', path: `${DEX_COMMAND_PATH}maker-close` }), 35_000);
});

test('并发原号在异步业务检查期间只领取一次；受理事务失败时业务写回滚，重开库后保留未知', async t => {
  const dir = makeTempDir('tp-dex-durable-');
  const file = join(dir, VARLIGHTER_FILE);
  let store = openVarLighterStore(file);
  t.after(() => { store.close(); removeTempDir(dir); });
  const subject = 's'.repeat(43), input = { id: 'position-A', confirm: 'DISMISS' };
  const requestId = commandId('live-dismiss', input);
  const journal = createDexCommandStore(store, () => 10);
  const raw = { requestId, input };
  const project = () => undefined;
  let executions = 0;
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const run = async (_input: unknown, commit: Parameters<Parameters<typeof journal.submit>[3]>[1]) => {
    executions++;
    await hold;
    assert.ok(commit);
    commit(() => store.setState('fake-position', 'closed', 10), 'position-A');
    return { status: 200, body: { ok: true } };
  };
  const first = journal.submit('live-dismiss', raw, subject, run, project);
  const racing = await journal.submit('live-dismiss', raw, subject, run, project);
  assert.equal((racing.body as TradeRequestStatus).state, 'unknown');
  assert.equal(executions, 1);
  assert.deepEqual(journal.read('live-dismiss', requestId, subject, project), { state: 'unknown' });
  assert.equal((await journal.submit('live-close', raw, subject, run, project)).status, 400);
  release();
  assert.equal((await first).status, 200);
  assert.equal(store.state('fake-position'), 'closed');
  assert.equal(journal.read('live-dismiss', requestId, subject, project).state, 'accepted');

  const failedId = commandId('live-dismiss', input);
  const faulty = createDexCommandStore({ ...store, setState(key, value, at) {
    store.setState(key, value, at);
    if (key === dexCommandKey(failedId) && (value as { receipt?: unknown })?.receipt) throw new Error('模拟回执提交失败');
  } }, () => 10);
  await assert.rejects(faulty.submit('live-dismiss', { ...raw, requestId: failedId }, subject, async (_input, commit) => {
    executions++;
    assert.ok(commit);
    commit(() => store.setState('fake-position', 'bad-write', 10), 'position-A');
    return { status: 200, body: { ok: true } };
  }, project), /模拟回执提交失败/);
  store.close();
  store = openVarLighterStore(file);
  const reopened = createDexCommandStore(store, () => 20);
  assert.equal(store.state('fake-position'), 'closed');
  assert.deepEqual(reopened.read('live-dismiss', failedId, subject, project), { state: 'unknown' });
  await reopened.submit('live-dismiss', { ...raw, requestId: failedId }, subject, run, project);
  assert.equal(executions, 2);
});

for (const fault of ['回执读取失败', '受理时间损坏'] as const) test(`${fault}时，已用编号仍拒绝跨会话、异操作和异内容，空闲编号仍可停发`, async t => {
  const dir = makeTempDir('tp-dex-command-identity-'), file = join(dir, VARLIGHTER_FILE);
  let store = openVarLighterStore(file);
  t.after(() => { store.close(); removeTempDir(dir); });
  const original = 'a'.repeat(43), other = 'b'.repeat(43);
  const beforeStop = { runId: 'ob-original' }, current = { runId: 'ob-current' };
  const usedId = commandId('order-bench-stop', beforeStop), newId = commandId('order-bench-stop', current);
  const usedKey = dexCommandKey(usedId);
  const originalInput = { requestId: usedId, input: beforeStop };
  const newInput = { requestId: newId, input: current };
  const project = () => undefined;
  const executions: [unknown, boolean][] = [];
  const run = async (input: Record<string, unknown>, commit?: DexCommandWrite) => {
    executions.push([input.runId ?? 'other-operation', !!commit]);
    commit?.(() => {}, String(input.runId ?? 'other-operation'));
    return { status: 200, body: { ok: true } };
  };
  let failRead = false;
  const startJournal = () => createDexCommandStore({ ...store,
    state(key) {
      if (failRead && key === usedKey) throw new Error('模拟主回执读失败');
      return store.state(key);
    },
    setState(key, value, at) {
      if (key === dexCommandKey(newId)) throw new Error('模拟新编号主表写失败');
      store.setState(key, value, at);
    },
  }, () => 10);
  let journal = startJournal();
  const first = (await journal.submit('order-bench-stop', originalInput, original, run, project)).body as TradeRequestStatus;
  assert.equal(first.state, 'accepted');
  const durable = store.state<Record<string, unknown>>(usedKey)!;
  if (fault === '回执读取失败') failRead = true;
  else store.setState(usedKey, { ...durable, receipt: { ...(durable.receipt as object), acceptedAt: 'invalid' } }, 20);

  const assertOriginalOwner = async () => {
    assert.equal((await journal.submit('order-bench-stop', originalInput, other, run, project)).status, 409);
    assert.equal((await journal.submit('live-settings', { requestId: usedId, input: { on: false } }, original, run, project)).status, 400);
    assert.equal((await journal.submit('order-bench-stop', { requestId: usedId, input: { runId: 'ob-other' } }, original, run, project)).status, 409);
    const duplicate = (await journal.submit('order-bench-stop', originalInput, original, run, project)).body as TradeRequestStatus;
    assert.equal(duplicate.state, 'unavailable');
    assert.equal(journal.read('order-bench-stop', usedId, original, project).state, 'unavailable');
    assert.equal(journal.read('order-bench-stop', usedId, other, project).state, 'unknown');
    assert.equal(store.commandIdentity('no-primary-record', `dexCommandReduction:v2:${usedId}`), null);
    assert.deepEqual(executions, [['ob-original', true]]);
  };
  await assertOriginalOwner();
  store.close();
  store = openVarLighterStore(file);
  journal = startJournal();
  await assertOriginalOwner();

  assert.equal(store.commandIdentity(dexCommandKey(newId), `dexCommandReduction:v2:${newId}`), null);
  const reduction = (await journal.submit('order-bench-stop', newInput, other, run, project)).body as TradeRequestStatus;
  assert.equal(reduction.state, 'unknown');
  assert.deepEqual(executions, [['ob-original', true], ['ob-current', false]]);
  assert.equal((await journal.submit('order-bench-stop', newInput, original, run, project)).status, 409);

  failRead = false;
  store.setState(usedKey, durable, 30);
  const recovered = journal.read('order-bench-stop', usedId, original, project);
  assert.ok(first.state === 'accepted' && recovered.state === 'accepted');
  assert.deepEqual(recovered.receipt, first.receipt);
});

test('编号身份整体不可读时保留进程已知冲突，暂查不到归属的编号不执行停发', async t => {
  const dir = makeTempDir('tp-dex-command-unavailable-');
  const store = openVarLighterStore(join(dir, VARLIGHTER_FILE));
  t.after(() => { store.close(); removeTempDir(dir); });
  const original = 'a'.repeat(43), other = 'b'.repeat(43);
  let offline = false, executions = 0;
  const create = () => createDexCommandStore({ ...store,
    commandIdentity(primary, fallback) {
      if (offline) throw new Error('模拟编号身份查询不可用');
      return store.commandIdentity(primary, fallback);
    },
    state(key) {
      if (offline) throw new Error('模拟主回执查询不可用');
      return store.state(key);
    },
  }, () => 10);
  const liveJournal = create(), coldJournal = create();
  const beforeStop = { runId: 'ob-original' }, current = { runId: 'ob-current' };
  const first = { requestId: commandId('order-bench-stop', beforeStop), input: beforeStop };
  const newInput = { requestId: commandId('order-bench-stop', current), input: current };
  const project = () => undefined;
  const stop = async (_input: unknown, commit?: DexCommandWrite) => {
    executions++;
    commit?.(() => {}, 'ob-original');
    return { status: 200, body: { ok: true } };
  };
  assert.equal((await liveJournal.submit('order-bench-stop', first, original, stop, project)).status, 200);

  offline = true;
  assert.equal((await liveJournal.submit('order-bench-stop', first, other, stop, project)).status, 409);
  for (const request of [first, newInput]) {
    const result = (await coldJournal.submit('order-bench-stop', request, other, stop, project)).body as TradeRequestStatus;
    assert.equal(result.state, 'unavailable');
  }
  assert.equal(executions, 1);

  offline = false;
  assert.equal((await coldJournal.submit('order-bench-stop', first, other, stop, project)).status, 409);
  assert.equal((await coldJournal.submit('order-bench-stop', newInput, other, stop, project)).status, 200);
  assert.equal(executions, 2);
});

test('纯停发的原号在两处编号写入失败并重开库后仍无法启动测速或启用同一策略', async t => {
  const dir = makeTempDir('tp-dex-stop-scope-'), file = join(dir, VARLIGHTER_FILE);
  let store = openVarLighterStore(file);
  t.after(() => { store.close(); removeTempDir(dir); });
  const faultConnection = new DatabaseSync(file);
  try {
    faultConnection.exec("CREATE TRIGGER fail_dex_claims BEFORE INSERT ON state WHEN NEW.key LIKE 'dexCommand%:v2:%' BEGIN SELECT RAISE(ABORT, 'stop journal unavailable'); END");
    const subject = 's'.repeat(43), stopId = commandId('live-settings', { on: false });
    const project = () => undefined;
    const shouldNotRun = async () => assert.fail('错误的范围不能进入业务');
    let journal = createDexCommandStore(store, () => 10);
    let liveEnabled = true;
    const stop = await journal.submit('live-settings', { requestId: stopId, input: { on: false } }, subject, async (input, commit) => {
      assert.deepEqual(input, { on: false });
      assert.equal(commit, undefined);
      liveEnabled = false;
      return { status: 200, body: { on: liveEnabled } };
    }, project);
    assert.equal((stop.body as TradeRequestStatus).state, 'unknown');
    assert.equal(liveEnabled, false);
    assert.equal(store.commandIdentity(dexCommandKey(stopId), 'dexCommandReduction:v2:' + stopId), null);
    const mixed = { on: false, limits: { perTradeUsd: 180 } };
    await assert.rejects(journal.submit('live-settings', { requestId: commandId('live-settings', mixed), input: mixed }, subject, shouldNotRun, project), /stop journal unavailable/);

    faultConnection.exec('DROP TRIGGER fail_dex_claims');
    store.close();
    store = openVarLighterStore(file);
    journal = createDexCommandStore(store, () => 20);
    assert.equal(journal.read('live-settings', stopId, subject, project).state, 'unknown');
    assert.equal((await journal.submit('live-settings', { requestId: stopId, input: { on: true } }, subject, shouldNotRun, project)).status, 409);
    assert.equal((await journal.submit('live-settings', { requestId: stopId, input: mixed }, subject, shouldNotRun, project)).status, 409);
    assert.equal((await journal.submit('order-bench-start', { requestId: stopId, input: { confirmed: true } }, subject, shouldNotRun, project)).status, 400);
    assert.equal(journal.read('live-settings', stopId, subject, project).state, 'unknown');
  } finally { faultConnection.close(); }
});

test('纯停发两处失写并重启后，原编号仍只绑定同一配对及提交的设置版本', async t => {
  const dir = makeTempDir('tp-dex-stop-intent-'), file = join(dir, VARLIGHTER_FILE);
  const firstPair = 'xyz:NVDA|entropy:NVDA', nextPair = 'xyz:TSLA|entropy:TSLA';
  const seeded = openVarLighterStore(file);
  seeded.setState(SETTINGS_KEY, {
    revision: 7,
    global: DEFAULT_GLOBAL,
    symbols: { [firstPair]: { ...DEFAULT_SYMBOL, enabled: true }, [nextPair]: { ...DEFAULT_SYMBOL, enabled: true } },
    confirmed: [], combos: ['xyz|entropy'], pairs: [], auto: [],
  } satisfies Settings, Date.now());
  seeded.close();

  const fault = new DatabaseSync(file);
  let dex = createVarLighterModule('dex', dir, offline, () => {}, Date.now);
  const stop = () => dex.run({ stopped: () => true, pause: async () => {} });
  t.after(async () => { await stop(); fault.close(); removeTempDir(dir); });
  fault.exec("CREATE TRIGGER fail_dex_claims BEFORE INSERT ON state WHEN NEW.key LIKE 'dexCommand%:v2:%' BEGIN SELECT RAISE(ABORT, 'stop journal unavailable'); END");

  const operation = 'pair-mode', tradeSubject = 's'.repeat(43);
  const settings = async () => ((await dex.handlers.page({ method: 'GET', path: 'state', query: [] })).body as { settings: Settings }).settings;
  const input = { symbol: firstPair, mode: 'off', revision: (await settings()).revision };
  const requestId = commandId(operation, input);
  const write = (next: object, id = requestId) => dex.handlers.trade({
    method: 'POST', path: DEX_COMMAND_PATH + operation, query: [], tradeSubject, body: { requestId: id, input: next },
  });
  const query = async () => (await dex.handlers.trade({
    method: 'GET', path: DEX_COMMAND_STATUS, query: [['operation', operation], ['requestId', requestId]], tradeSubject,
  })).body as TradeRequestStatus;
  const state = async () => {
    const { symbols, revision } = await settings();
    return { first: symbols[firstPair]?.enabled, next: symbols[nextPair]?.enabled, revision };
  };
  const retained = { first: false, next: true, revision: input.revision + 1 };
  assert.deepEqual(await state(), { first: true, next: true, revision: input.revision });
  assert.equal(((await write(input)).body as TradeRequestStatus).state, 'unknown');
  assert.deepEqual(await state(), retained);
  const claim = fault.prepare('SELECT key FROM state WHERE key IN (?, ?)');
  const claims = () => claim.all(dexCommandKey(requestId), 'dexCommandReduction:v2:' + requestId);
  assert.deepEqual(claims(), []);

  fault.exec('DROP TRIGGER fail_dex_claims');
  await stop();
  dex = createVarLighterModule('dex', dir, offline, () => {}, Date.now);
  assert.deepEqual(await state(), retained);
  assert.equal((await query()).state, 'unknown');
  for (const different of [
    { ...input, symbol: nextPair },
    { ...input, revision: retained.revision },
    { symbol: input.symbol, mode: input.mode },
    { symbol: nextPair, mode: input.mode, revision: retained.revision },
  ]) {
    const reply = await write(different);
    assert.equal(reply.status, 409);
    assert.equal((reply.body as { code: string }).code, 'request_reused');
    assert.equal(Object.hasOwn(reply.body as object, 'rejectedRequestId'), false);
    assert.deepEqual(await state(), retained);
  }
  assert.deepEqual(claims(), []);
  assert.equal((await query()).state, 'unknown');

  const next = { ...input, symbol: nextPair, revision: retained.revision };
  const accepted = await write(next, commandId(operation, next));
  assert.equal((accepted.body as TradeRequestStatus).state, 'accepted');
  assert.deepEqual(await state(), { first: false, next: false, revision: retained.revision + 1 });
});

test('预测挂单命令 maker-config / maker-stop（L202 冲突）/ maker-reset-paper 与纯停发校验', async t => {
  const dir = makeTempDir('tp-dex-maker-cmd-');
  const dex = createVarLighterModule('dex', dir, offline, () => {}, Date.now);
  t.after(async () => { await dex.run({ stopped: () => true, pause: async () => {} }); removeTempDir(dir); });
  const tradeSubject = 's'.repeat(43);

  assert.equal(DEX_COMMANDS['maker-stop'].path, 'maker/stop');
  assert.equal(isPureDexReduction('maker-config', { on: false }), false, 'P2-17：缺少 sessionId+mode 时 maker-config 不算安全纯停发');
  assert.equal(isPureDexReduction('maker-config', { on: false, sessionId: 'mk-1', mode: 'observe' }), true);
  assert.equal(isPureDexReduction('maker-config', { on: true }), false);
  assert.equal(isPureDexReduction('maker-stop', { sessionId: 'mk-1', mode: 'observe' }), true);

  const postCmd = (op: 'maker-config' | 'maker-stop' | 'maker-reset-paper', input: Record<string, unknown>) => dex.handlers.trade({
    method: 'POST', path: DEX_COMMAND_PATH + op, query: [], tradeSubject, body: { requestId: commandId(op, input), input },
  });

  // 启用观察模式总开关
  const enableRes = await postCmd('maker-config', { on: true });
  assert.equal(enableRes.status, 200);
  const view1 = (await dex.handlers.page({ method: 'GET', path: 'maker', query: [] })).body as { config: { on: boolean }; sessionId: string };
  assert.equal(view1.config.on, true);

  // P2-17：跨标签页经 maker-config { on: false }（缺 sessionId 或旧 sessionId）不得绕过 L202 会话绑定
  const bareOffRes = await postCmd('maker-config', { on: false });
  assert.equal(bareOffRes.status, 409);
  assert.equal((bareOffRes.body as { code: string; rejectedRequestId?: string }).code, 'session_conflict');
  assert.ok((bareOffRes.body as { rejectedRequestId?: string }).rejectedRequestId);
  const staleOffRes = await postCmd('maker-config', { on: false, sessionId: 'mk-stale', mode: 'observe' });
  assert.equal(staleOffRes.status, 409);
  assert.equal((staleOffRes.body as { code: string; rejectedRequestId?: string }).code, 'session_conflict');
  assert.equal(((await dex.handlers.page({ method: 'GET', path: 'maker', query: [] })).body as { config: { on: boolean } }).config.on, true, '被拒的跨会话停机不得关掉运行中的策略');

  // L202 sessionId 冲突 -> 返回 409 session_conflict + rejectedRequestId
  const badStop = { sessionId: 'mk-stale', mode: 'observe' };
  const badRes = await postCmd('maker-stop', badStop);
  assert.equal(badRes.status, 409);
  assert.equal((badRes.body as { code: string; rejectedRequestId?: string }).code, 'session_conflict');
  assert.ok((badRes.body as { rejectedRequestId?: string }).rejectedRequestId);

  // 精确 sessionId + mode -> 经 maker-config 停机成功并轮转 sessionId
  const cfgOffRes = await postCmd('maker-config', { on: false, sessionId: view1.sessionId, mode: 'observe' });
  assert.equal(cfgOffRes.status, 200);
  assert.equal((cfgOffRes.body as TradeRequestStatus).state, 'accepted');
  const viewAfterCfgOff = (await dex.handlers.page({ method: 'GET', path: 'maker', query: [] })).body as { config: { on: boolean }; sessionId: string };
  assert.equal(viewAfterCfgOff.config.on, false);
  assert.notEqual(viewAfterCfgOff.sessionId, view1.sessionId);

  // 再次启用，再走 maker-stop 精确停机
  assert.equal((await postCmd('maker-config', { on: true })).status, 200);
  const view1b = (await dex.handlers.page({ method: 'GET', path: 'maker', query: [] })).body as { config: { on: boolean }; sessionId: string };
  const okRes = await postCmd('maker-stop', { sessionId: view1b.sessionId, mode: 'observe' });
  assert.equal(okRes.status, 200);
  assert.equal((okRes.body as TradeRequestStatus).state, 'accepted');
  const view2 = (await dex.handlers.page({ method: 'GET', path: 'maker', query: [] })).body as { config: { on: boolean }; sessionId: string };
  assert.equal(view2.config.on, false);
  assert.notEqual(view2.sessionId, view1b.sessionId);

  // 清空模拟盘状态
  const resetRes = await postCmd('maker-reset-paper', {});
  assert.equal(resetRes.status, 200);
  assert.equal((resetRes.body as TradeRequestStatus).state, 'accepted');
});

test('R3 P2-18：command-store 限制持续写库故障下的 null-row 兜底滞留上限并按 90 天裁剪过期载荷', async () => {
  let clock = 1_700_000_000_000;
  let dbBroken = true;
  const rows = new Map<string, unknown>();
  const prunedCalls: { olderThan: number; limit: number }[] = [];
  const fakeStorage: CommandStorage = {
    commandIdentity(primary, fallback) {
      const hit = rows.has(primary) ? primary : rows.has(fallback) ? fallback : null;
      if (!hit) return null;
      const value = rows.get(hit) as Record<string, unknown>;
      return { key: hit, subject: value.subject, operation: value.operation, fingerprint: value.fingerprint };
    },
    state: <T,>(key: string): T | null => (rows.get(key) as T | undefined) ?? null,
    setState: (key, value) => {
      if (dbBroken) throw new Error('disk full');
      rows.set(key, value);
    },
    writeLiveTransaction: work => {
      if (dbBroken) throw new Error('disk full');
      return work();
    },
    pruneCommandStates: (olderThan, limit) => {
      prunedCalls.push({ olderThan, limit });
      return 3;
    },
  };
  const cs = createDexCommandStore(fakeStorage, () => clock);
  const subject = 's'.repeat(43);

  // 1) 持续写库失败时，rowKey === null 的兜底条目必须受 MAX_NULL_ROW_CLAIMS 硬上限约束
  for (let i = 0; i < MAX_NULL_ROW_CLAIMS + 25; i++) {
    const input = { on: false };
    const reqId = commandId('live-settings', input);
    await cs.submit('live-settings', { requestId: reqId, input }, subject, async () => ({ status: 200, body: { ok: true } }), () => undefined);
  }
  assert.ok(cs.retainedCount().nullRows <= MAX_NULL_ROW_CLAIMS, `null-row 兜底滞留数不得超过 ${MAX_NULL_ROW_CLAIMS}，实得 ${cs.retainedCount().nullRows}`);

  // 2) 恢复写库后提交大结果命令，90 天后 prune 触发底层清理钩子并裁剪过期 result 载荷同时保留编号身份
  dbBroken = false;
  const agedInput = { a: 1 };
  const agedId = commandId('settings', agedInput);
  const accepted = await cs.submit(
    'settings',
    { requestId: agedId, input: agedInput },
    subject,
    async (_input, commit) => {
      commit?.(() => {}, '1', { big: 'x'.repeat(2048) });
      return { status: 200, body: { big: 'x'.repeat(2048) } };
    },
    () => undefined,
  );
  assert.equal(accepted.status, 200);
  const key = dexCommandKey(agedId);
  assert.ok((rows.get(key) as { result?: unknown }).result !== undefined);

  prunedCalls.length = 0;
  clock += COMMAND_RETENTION_MS + 10_000;
  const cleaned = cs.prune(clock);
  assert.equal(cleaned, 4, '3 条底层过期行 + 1 条过期 result 载荷裁剪');
  assert.equal(prunedCalls.length, 1);
  assert.equal(prunedCalls[0]!.olderThan, clock - COMMAND_RETENTION_MS);
  const afterRow = rows.get(key) as { operation: string; receipt?: { acceptedAt: number }; result?: unknown };
  assert.equal(afterRow.operation, 'settings');
  assert.ok(afterRow.receipt !== undefined, '裁剪载荷后须保留 receipt 证明');
  assert.equal(afterRow.result, undefined, '过期回执的冗余 result 载荷应被裁剪');
});

test('#269 测速终态只压缩结果，SQLite 重启后旧号不再派发', async () => {
  const dir = makeTempDir('dex-cmd-prune-');
  const file = join(dir, 'varlighter.sqlite');
  let db = openVarLighterStore(file);
  let clock = 1_700_000_000_000;
  const operation = 'order-bench-start', subject = 's'.repeat(43), input = { confirmed: true, count: 1 };
  const make = () => ({ requestId: commandId(operation, input), input });
  const request = make(), rejected = make(), pending = make(), fresh = make();
  const old = (id: string) => id.replace('dex-v2-', 'dex-v1-');
  const key = dexCommandKey(request.requestId);
  const project = () => undefined;
  let runs = 0, dispatches = 0;
  const submit = (cs: ReturnType<typeof createDexCommandStore>, item = request, session = subject) =>
    cs.submit(operation, item, session, async (_, commit) => {
      runs++;
      commit!(() => { dispatches++; }, 'ob-cmd-fixture', { big: 'x'.repeat(2048) });
      return { status: 200, body: {} };
    }, project);
  try {
    const cs = createDexCommandStore(db, () => clock);
    assert.equal((await submit(cs)).status, 200);
    await cs.submit(operation, rejected, subject, async () => ({ status: 409, body: { code: 'busy', message: 'busy' } }), project);
    await cs.submit(operation, pending, subject, async () => ({ status: 500, body: {} }), project);
    const accepted = db.state<Record<string, unknown>>(key)!;
    assert.ok(accepted.result);
    const legacy = old(request.requestId);
    db.setState(dexCommandKey(legacy), accepted, clock);
    assert.equal(((await submit(cs, { requestId: legacy, input })).body as TradeRequestStatus).state, 'accepted');
    const reduction = 'dexCommandReduction:v1:fixture';
    db.setState(reduction, { ...accepted, extra: 42 }, clock);
    db.setState('other:key', accepted, clock);
    clock += COMMAND_RETENTION_MS;
    assert.equal(cs.prune(), 0);
    assert.ok(db.state<typeof accepted>(key)?.result);
    db.setState(dexCommandKey(fresh.requestId), accepted, clock);
    clock++;
    db.close();
    db = openVarLighterStore(file);
    assert.equal(db.pruneCommandStates(clock - COMMAND_RETENTION_MS, 1), 1);
    assert.equal(createDexCommandStore(db, () => clock).prune(), 2);
    assert.equal(db.state<typeof accepted>(key)?.result, undefined);
    assert.equal(db.state<typeof accepted>(reduction)?.extra, 42);
    assert.ok(db.state<typeof accepted>(dexCommandKey(fresh.requestId))?.result);
    assert.deepEqual(db.state('other:key'), accepted);
    db.close();
    db = openVarLighterStore(file);
    clock += 10 * COMMAND_RETENTION_MS;
    // 旧版回退后按原 SQL 删除所有 v1 超龄终态。新号仍可查，旧号查无时只保留未知。
    const rollback = new DatabaseSync(file);
    try {
      rollback.prepare(`DELETE FROM state WHERE (key LIKE 'dexCommand:v1:%' OR key LIKE 'dexCommandReduction:v1:%')
        AND updated_at < ? AND (json_extract(json, '$.receipt') IS NOT NULL OR json_extract(json, '$.rejected') IS NOT NULL)`)
        .run(clock - COMMAND_RETENTION_MS);
    } finally { rollback.close(); }
    const restarted = createDexCommandStore(db, () => clock);
    assert.equal(((await submit(restarted, { requestId: legacy, input })).body as TradeRequestStatus).state, 'unknown');
    {
      const requestId = request.requestId;
      const res = await submit(restarted, { requestId, input });
      assert.deepEqual((res.body as { receipt: unknown }).receipt, accepted.receipt);
      assert.equal((await submit(restarted, { requestId, input }, 'x'.repeat(43))).status, 409);
      assert.equal((await submit(restarted, { requestId, input: { ...input, count: 2 } })).status, 409);
    }
    assert.equal((await submit(restarted, rejected)).status, 409);
    assert.equal(((await submit(restarted, pending)).body as TradeRequestStatus).state, 'unknown');
    assert.equal(((await submit(restarted, { requestId: old(make().requestId), input })).body as TradeRequestStatus).state, 'unknown');
    const failed = createDexCommandStore({ ...db, pruneCommandStates() { throw new Error('busy'); } }, () => clock);
    assert.equal(((await submit(failed)).body as TradeRequestStatus).state, 'accepted');
    assert.deepEqual([runs, dispatches], [1, 1]);
  } finally {
    db.close();
    removeTempDir(dir);
  }
});
