import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';
import { createDexCommandStore } from '../src/dex/command-store.ts';
import { dexCommandKey } from '../src/dex/command-write.ts';
import { dexHttp, dexTradeRequestReader } from '../src/dex/http.ts';
import { createDexClient, pageTimeoutMs } from '../src/dex/ipc.ts';
import { startDex } from '../src/dex/main.ts';
import { createVarLighterModule } from '../src/dex/modules.ts';
import { createDexServer } from '../src/dex/server.ts';
import { DEX_COMMAND_PATH, DEX_COMMAND_STATUS } from '../src/dex/trade-commands.ts';
import { createExecutorServer } from '../src/http.ts';
import { registerModuleHttp } from '../src/module-routes.ts';
import { createReadTokens, READ_SCOPES } from '../src/read-token.ts';
import { tradeRequestStatusHttp } from '../src/trade-request-http.ts';
import type { TradeRequestStatus } from '../src/trade-request.ts';
import { openVarLighterStore, VARLIGHTER_FILE } from '../src/varlighter/store.ts';
import { createHarness } from './harness.ts';

const socketIn = (dir: string, name: string) => process.platform === 'win32'
  ? `\\\\.\\pipe\\${basename(dir)}-${name}` : join(dir, `${name}.sock`);
const offline = { fetchImpl: (async () => { throw new Error('不接外网'); }) as typeof fetch, connect: () => { throw new Error('不接外网'); } };

test('编号命令通过网页会话、执行面和 DEX IPC，写前掉答未知，写后按号核对且重启不重做', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-dex-trade-'));
  const socket = socketIn(dir, 'dex');
  const h = createHarness();
  const client = createDexClient(socket);
  const forward = { page: client.page };
  const module = createVarLighterModule(dir, offline, () => {}, Date.now);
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
  const server = createExecutorServer({ executor: h.ex, accessToken: 'test-dex-access-only', readTokens: createReadTokens({ dir, log() {} }), log() {},
    moduleHttp: registerModuleHttp([dexHttp(forward), tradeRequestStatusHttp({ dex: dexTradeRequestReader(forward) })]) });
  t.after(async () => {
    client.close(); server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await finishDex(); h.dispose(); rmSync(dir, { recursive: true, force: true });
  });
  await new Promise<void>(resolve => dex.server.listen(socket, resolve));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const login = async () => (await fetch(`${base}/login?token=test-dex-access-only`, { redirect: 'manual' })).headers.get('set-cookie')!.split(';')[0]!;
  const cookie = await login(), other = await login();
  const write = (path: string, body: unknown, identity = cookie, csrf = true) => fetch(base + path, { method: 'POST',
    headers: { cookie: identity, 'content-type': 'application/json', ...(csrf ? { 'x-pa-executor': '1' } : {}) }, body: JSON.stringify(body) });
  const submit = (requestId: string, input: unknown, identity = cookie) => write(`/api/varlighter/${path}`, { requestId, input }, identity);
  const statusUrl = (id: string, operation = 'settings') => `${base}/api/trade-requests/v1/status?domain=dex&operation=${operation}&requestId=${id}`;
  const status = (id: string, identity = cookie, operation = 'settings') => fetch(statusUrl(id, operation), { headers: { cookie: identity } });
  const json = async <T,>(reply: Promise<Response>) => await (await reply).json() as T;
  const view = async () => (await json<{ settings: { revision: number } }>(fetch(`${base}/api/varlighter/state`, { headers: { cookie } }))).settings;
  const input = { revision: 0, global: { paused: true } };

  assert.equal((await fetch(statusUrl(randomUUID()))).status, 401);
  const tokenReply = await write('/api/read-token/generate', { name: 'dex-read-test', scopes: READ_SCOPES });
  assert.equal(tokenReply.status, 200);
  const { token } = await tokenReply.json() as { token: string };
  assert.equal((await fetch(statusUrl(randomUUID()), { headers: { authorization: `Bearer ${token}` } })).status, 403);
  assert.equal((await write(`/api/varlighter/${path}`, { requestId: randomUUID(), input }, cookie, false)).status, 403);

  const before = randomUUID();
  fault = 'before';
  await assert.rejects(submit(before, input));
  assert.equal((await json<TradeRequestStatus>(status(before))).state, 'unknown');
  assert.equal((await view()).revision, 0);

  const after = randomUUID();
  fault = 'after';
  await assert.rejects(submit(after, input));
  fault = null;
  const proof = await json<TradeRequestStatus>(status(after));
  assert.ok(proof.state === 'accepted');
  assert.deepEqual(proof.receipt.reference, { kind: 'settings-revision', id: '1' });
  assert.equal((await view()).revision, 1);
  assert.equal((await json<TradeRequestStatus>(status(after, other))).state, 'unknown');
  assert.equal((await json<TradeRequestStatus>(status(after, cookie, 'live-close'))).state, 'unknown');
  assert.equal((await submit(after, input, other)).status, 409);
  const duplicate = await json<TradeRequestStatus>(submit(after.toUpperCase(), { global: { paused: true }, revision: 0 }));
  assert.ok(duplicate.state === 'accepted');
  assert.equal(duplicate.requestId, after.toUpperCase());
  assert.deepEqual(duplicate.receipt, proof.receipt);
  assert.equal((await submit(after, { ...input, global: { paused: false } })).status, 409);
  assert.equal((await view()).revision, 1);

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
  assert.equal(dispatched, 4, '写前断开没有进入处理，重复和冲突只进回执层');
  assert.equal((await write('/api/varlighter/settings', { revision: 1, global: { paused: false } })).status, 200);
  assert.equal((await view()).revision, 2);
});

test('新版执行面遇到旧 DEX 时不会调度旧 page handler，旧路径仍可用', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-dex-old-'));
  const socket = socketIn(dir, 'old');
  let legacyWrites = 0;
  const legacy = createDexServer({ async page() { legacyWrites++; return { status: 200, body: { ok: true } }; }, token() { return false; }, tokenDigest() { return null; }, crash() { return null; } }, 'old');
  const client = createDexClient(socket);
  t.after(async () => { client.close(); const closed = once(legacy.server, 'close'); legacy.close(); await closed; rmSync(dir, { recursive: true, force: true }); });
  await new Promise<void>(resolve => legacy.server.listen(socket, resolve));
  const tradeSubject = 's'.repeat(43), requestId = randomUUID(), path = `${DEX_COMMAND_PATH}live-resume`;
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
});

test('并发原号在异步业务检查期间只领取一次；受理事务失败时业务写回滚，重开库后保留未知', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-dex-durable-'));
  const file = join(dir, VARLIGHTER_FILE);
  let store = openVarLighterStore(file);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const subject = 's'.repeat(43), requestId = randomUUID();
  const journal = createDexCommandStore(store, () => 10);
  const raw = { requestId, input: { id: 'position-A', confirm: 'DISMISS' } };
  const project = () => undefined;
  let executions = 0;
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const run = async (_input: unknown, commit: Parameters<Parameters<typeof journal.submit>[3]>[1]) => {
    executions++;
    await hold;
    commit(() => store.setState('fake-position', 'closed', 10), 'position-A');
    return { status: 200, body: { ok: true } };
  };
  const first = journal.submit('live-dismiss', raw, subject, run, project);
  const racing = await journal.submit('live-dismiss', raw, subject, run, project);
  assert.equal((racing.body as TradeRequestStatus).state, 'unknown');
  assert.equal(executions, 1);
  assert.deepEqual(journal.read('live-dismiss', requestId, subject, project), { state: 'unknown' });
  assert.equal((await journal.submit('live-close', raw, subject, run, project)).status, 409);
  release();
  assert.equal((await first).status, 200);
  assert.equal(store.state('fake-position'), 'closed');
  assert.equal(journal.read('live-dismiss', requestId, subject, project).state, 'accepted');

  const failedId = randomUUID();
  const faulty = createDexCommandStore({ ...store, setState(key, value, at) {
    store.setState(key, value, at);
    if (key === dexCommandKey(failedId) && (value as { receipt?: unknown })?.receipt) throw new Error('模拟回执提交失败');
  } }, () => 10);
  await assert.rejects(faulty.submit('live-dismiss', { ...raw, requestId: failedId }, subject, async (_input, commit) => {
    executions++;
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
