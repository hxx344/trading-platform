// DEX 价差独立服务（docs/dexspread.md 第 11 节）：token 序号与租约、崩溃记录、执行面推送与转发的失败语义、库复制工具、执行面不导入 varlighter。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, existsSync, globSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, request as requestHttp } from 'node:http';
import { createServer, type AddressInfo, type Socket } from 'node:net';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { createExecutorServer } from './executor-http-fixture.ts';
import { DexOutcomeUnknown, createDexClient, pageTimeoutMs, type DexClient, type DexPageRequest } from '../src/dex/ipc.ts';
import { DEX_CRASH_REPORT_MS, startDex } from '../src/dex/main.ts';
import { CRASH_FILE } from '../src/crash-guard.ts';
import { DEX_ALERT_FORWARD_MAX, createDexLink } from '../src/service/dex.ts';
import { mergeLiveAlerts } from '../src/varlighter/engine.ts';
import { openVarLighter, routeDexTrade, routePage, varLighterViews, type VarLighterViews } from '../src/dex/host.ts';
import { createVarLighterModule } from '../src/dex/modules.ts';
import { DB_FILE, KEEP_BACKUPS, exportDb, importDb, tableCounts } from '../src/dex/move-db.ts';
import { DEX_AGENT_CHECK_TIMEOUT_MS, DEX_BACKTEST_TIMEOUT_MS, DEX_INPUT_LIMIT, DEX_PATH, DEX_PROTOCOL, DEX_READ_TIMEOUT_MS, DEX_RECONCILE_TIMEOUT_MS, DEX_TOKEN_LEASE_MS, DexError, tokenDigest, type DexStatus, type DexTokenPush } from '../src/dex/protocol.ts';
import { createDexServer } from '../src/dex/server.ts';
import { createLiveKeysStore } from '../src/varlighter/livekeys.ts';
import type { SocketLike } from '../src/varlighter/feeds.ts';
import { createHarness } from './harness.ts';
import { closeServer, listenServer, loginCookie } from './helpers/http-server.ts';
import { makeTempDir, removeTempDir } from './helpers/temp-dir.ts';
import { dexCommandFixtureId } from './dex-command-fixture.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const socketIn = (dir: string, name: string) => process.platform === 'win32' ? `\\\\.\\pipe\\${path.basename(dir)}-${name}` : path.join(dir, `${name}.sock`);
// 不联网：WebSocket 永远连不上，HTTP 一律失败。
const silent = (): SocketLike => { const s: SocketLike = { readyState: 0, onopen: null, onmessage: null, onclose: null, onerror: null, send() {}, close() { s.readyState = 3; } }; return s; };
const offline = { fetchImpl: (async () => { throw new Error('offline'); }) as unknown as typeof fetch, connect: silent };

test('DEX 只接受序号更大的 token 推送，超过租约后不再持有 token', async t => {
  const dir = makeTempDir('dex-token-');
  let clock = 1_000_000;
  const dex = startDex({ socket: socketIn(dir, 'dex'), stateDir: dir, build: 'test', options: offline, log: () => {}, now: () => clock });
  const client = createDexClient(socketIn(dir, 'dex'));
  t.after(async () => { client.close(); await dex.stop(); removeTempDir(dir); });
  await dex.ready;
  const first = { seq: 5, token: 'a', problem: '' };
  assert.equal((await client.pushToken(first)).token, tokenDigest(first));
  assert.equal((await client.pushToken({ seq: 4, token: 'b', problem: '' })).token, tokenDigest(first), '旧序号的推送被丢弃');
  assert.equal((await client.pushToken({ seq: 5, token: 'c', problem: '' })).token, tokenDigest(first), '同序号也丢弃');
  assert.equal((await client.status()).token, tokenDigest(first));
  clock += DEX_TOKEN_LEASE_MS + 1;
  assert.equal((await client.status()).token, null, '租约过期');
  const next = { seq: 3, token: '', problem: '没有 token' };
  assert.equal((await client.pushToken(next)).token, tokenDigest(next), '租约过期后序号更小也收（执行服务重启后墙钟回拨），空 token 也立即生效');
  assert.equal((await client.pushToken({ seq: 2, token: 'd', problem: '' })).token, tokenDigest(next), '租约内又只收更大的序号');
});

test('DEX 只报告 24 小时以内的崩溃记录', async t => {
  const dir = makeTempDir('dex-crash-', t);
  const at = 2_000_000_000_000;
  writeFileSync(path.join(dir, CRASH_FILE), JSON.stringify({ at, process: 'DEX 价差服务', kind: 'uncaughtException', message: 'boom', stack: '' }));
  for (const [clock, expected] of [[at + DEX_CRASH_REPORT_MS, true], [at + DEX_CRASH_REPORT_MS + 1, false]] as const) {
    const dex = startDex({ socket: socketIn(dir, `crash-${clock}`), stateDir: dir, build: 'test', options: offline, log: () => {}, now: () => clock });
    const client = createDexClient(socketIn(dir, `crash-${clock}`));
    try { await dex.ready; assert.equal(!!(await client.status()).crash, expected); }
    finally { client.close(); await dex.stop(); }
  }
});

test('执行面每轮推 token：status 读失败时照推，确知版本不兼容时停推', async t => {
  const dir = makeTempDir('dex-tick-', t);
  const pushes: DexTokenPush[] = [];
  let status: () => Promise<DexStatus> = async () => { throw new Error('timeout'); };
  const fake = {
    page: async () => ({ status: 200, body: {} }), close() {}, setCompatible() {},
    status: () => status(),
    accounts: async () => ({ accounts: {}, problem: null }),
    pushToken: async (push: DexTokenPush) => { pushes.push(push); return { instance: 'i', token: tokenDigest(push) }; },
    pushLossGate: async () => ({ accepted: true, persisted: true, view: { received: true, expired: false, blocked: false, persistenceError: null } }),
  } satisfies DexClient;
  const link = createDexLink({ socketPath: '', dir, notifyOnce() {}, log() {}, client: fake });
  await link.tick();
  assert.equal(pushes.length, 1, 'status 失败也推');
  status = async () => ({ build: 'x', instance: 'i', protocol: DEX_PROTOCOL + 1, process: {} as DexStatus['process'], crash: null, token: null });
  await link.tick();
  assert.equal(pushes.length, 1, '版本不兼容不推');
  status = async () => { throw new Error('timeout'); };
  await link.tick();
  assert.equal(pushes.length, 1, '之后 status 失败仍沿用不兼容的判断');
  status = async () => ({ build: 'x', instance: 'i', protocol: DEX_PROTOCOL, process: {} as DexStatus['process'], crash: null, token: null });
  await link.tick();
  assert.equal(pushes.length, 2);
  assert.ok(pushes[1]!.seq > pushes[0]!.seq);
});

test('实盘告警：别的来源写满 20 条也挤不掉实盘告警，执行面转发全部来源', async t => {
  const dir = makeTempDir('dex-alerts-', t);
  const full = (prefix: string) => Array.from({ length: 20 }, (_, i) => ({ key: `${prefix}:${i}`, text: `${prefix} ${i}` }));
  // DEX 侧：保证金守卫最前，其余来源各取最新逐条轮转。
  const merged = mergeLiveAlerts([{ key: 'guardian:stale:a', text: 'g' }], [full('orderbench'), [{ key: 'hedgefail:1', text: '单腿' }, { key: 'halt:2', text: '停止' }], full('scalp')]);
  assert.equal(merged.length, 43);
  assert.deepEqual(merged.slice(0, 7).map(item => item.key), ['guardian:stale:a', 'orderbench:19', 'halt:2', 'scalp:19', 'orderbench:18', 'hedgefail:1', 'scalp:18']);
  for (const key of ['hedgefail:1', 'halt:2']) assert.ok(merged.slice(0, 20).some(item => item.key === key), `${key} 须落在前 20 条内（旧版执行面只转发前 20 条）`);
  // 执行面：四个来源都写满时也全部代发，超出上限的才截断。
  assert.ok(DEX_ALERT_FORWARD_MAX >= 80);
  const sent: string[] = [];
  let alerts = mergeLiveAlerts(full('guardian'), [full('orderbench'), full('live'), full('scalp')]);
  const fake = {
    page: async () => ({ status: 200, body: {} }), close() {}, setCompatible() {},
    status: async () => ({ build: 'x', instance: 'i', protocol: DEX_PROTOCOL, process: {} as DexStatus['process'], crash: null, token: null, alerts }),
    accounts: async () => ({ accounts: {}, problem: null }),
    pushToken: async (push: DexTokenPush) => ({ instance: 'i', token: tokenDigest(push) }),
    pushLossGate: async () => ({ accepted: true, persisted: true, view: { received: true, expired: false, blocked: false, persistenceError: null } }),
  } satisfies DexClient;
  const link = createDexLink({ socketPath: '', dir, notifyOnce: key => { sent.push(key); }, log() {}, client: fake });
  await link.tick();
  assert.equal(sent.length, 80);
  for (let i = 0; i < 20; i++) assert.ok(sent.includes(`dex-live:live:${i}`));
  sent.length = 0;
  alerts = Array.from({ length: DEX_ALERT_FORWARD_MAX + 30 }, (_, i) => ({ key: `k:${i}`, text: 't' }));
  await link.tick();
  assert.equal(sent.length, DEX_ALERT_FORWARD_MAX);
});

test('执行面转发：DEX 正常时原样返回，停了以后读与写都是 503', async t => {
  const dir = makeTempDir('dex-forward-');
  const dex = startDex({ socket: socketIn(dir, 'dex'), stateDir: dir, build: 'test', options: offline, log: () => {} });
  const client = createDexClient(socketIn(dir, 'dex'));
  t.after(async () => { client.close(); await dex.stop(); removeTempDir(dir); });
  await dex.ready;
  assert.equal((await client.page({ method: 'GET', path: 'state', query: [] })).status, 200);
  const summaryRes = await client.page({ method: 'GET', path: 'report-summary', query: [], noFetch: true });
  assert.equal(summaryRes.status, 200);
  const summaryBody = summaryRes.body as { state?: { pairTotal?: number }; arb?: { candidateCount?: number } };
  assert.equal(typeof summaryBody.state?.pairTotal, 'number');
  assert.equal(typeof summaryBody.arb?.candidateCount, 'number');
  assert.equal((await client.page({ method: 'GET', path: 'nothing', query: [] })).status, 404);
  await dex.stop();
  for (const request of [{ method: 'GET', path: 'state', query: [] }, { method: 'POST', path: 'settings', query: [], body: {} }, { method: 'POST', path: 'backtest', query: [], body: {} }] satisfies DexPageRequest[]) {
    const answer = await client.page(request);
    assert.equal(answer.status, 503, `${request.method} ${request.path}`);
    assert.equal((answer.body as { code: string }).code, 'dex_unavailable');
  }
  client.setCompatible(false);
  assert.equal((await client.page({ method: 'GET', path: 'state', query: [] })).status, 503);
});

test('POST 发出后应答丢失：写操作结果未知，回测返回 504，读返回 503', async t => {
  const dir = makeTempDir('dex-lost-');
  const socket = socketIn(dir, 'lost');
  const server = createServer(connection => connection.once('data', () => connection.destroy()));
  await new Promise<void>(resolve => server.listen(socket, resolve));
  const client = createDexClient(socket);
  t.after(async () => { client.close(); await new Promise(resolve => server.close(resolve)); removeTempDir(dir); });
  await assert.rejects(client.page({ method: 'POST', path: 'settings', query: [], body: {} }), DexOutcomeUnknown);
  assert.equal((await client.page({ method: 'POST', path: 'backtest', query: [], body: {} })).status, 504);
  assert.equal((await client.page({ method: 'GET', path: 'state', query: [] })).status, 503);

  assert.equal(pageTimeoutMs({ method: 'POST', path: 'scalp/config' }), DEX_AGENT_CHECK_TIMEOUT_MS);
  assert.equal(pageTimeoutMs({ method: 'POST', path: 'live/settings' }), DEX_AGENT_CHECK_TIMEOUT_MS);
  assert.equal(pageTimeoutMs({ method: 'POST', path: 'live/keys' }), DEX_AGENT_CHECK_TIMEOUT_MS);
  assert.equal(pageTimeoutMs({ method: 'POST', path: 'pair-mode' }), DEX_AGENT_CHECK_TIMEOUT_MS);
  assert.equal(pageTimeoutMs({ method: 'POST', path: 'arb/config' }), DEX_AGENT_CHECK_TIMEOUT_MS);
  assert.equal(pageTimeoutMs({ method: 'POST', path: 'backtest' }), DEX_BACKTEST_TIMEOUT_MS);
  assert.equal(pageTimeoutMs({ method: 'POST', path: 'arb/backtest' }), DEX_BACKTEST_TIMEOUT_MS);
  assert.equal(pageTimeoutMs({ method: 'GET', path: 'scalp' }), DEX_READ_TIMEOUT_MS);
});

test('旧 DEX 的裸异常和不完整应答不能代替写入结果，确认的拒绝保留', async t => {
  const dir = makeTempDir('dex-bad-reply-');
  const socket = socketIn(dir, 'reply');
  let status = 200, answer: unknown = null;
  const server = createHttpServer((req, res) => {
    req.once('end', () => { res.writeHead(status); res.end(JSON.stringify(answer)); });
    req.resume();
  });
  await new Promise<void>(resolve => server.listen(socket, resolve));
  const client = createDexClient(socket);
  t.after(async () => { client.close(); await closeServer(server); removeTempDir(dir); });
  const post = { method: 'POST', path: 'order-bench/start', query: [], body: {} } as const;
  const write = () => client.page({ ...post, query: [] });
  for (const reply of [
    { status: 500, body: { message: '写入后应答失效' } },
    { status: 200, body: { status: 200 } },
    { status: 200, body: { status: 500, body: { code: 'internal' } } },
    { status: 400, body: null },
  ]) {
    status = reply.status; answer = reply.body;
    await assert.rejects(write(), DexOutcomeUnknown);
  }
  status = 400; answer = { message: 'DEX 页面请求无效' };
  assert.equal((await write()).status, 404, '派发前的明确拒绝沿用旧状态');
  status = 200; answer = { status: 409, body: { code: 'bench_running', message: '已有测速在运行' } };
  assert.deepEqual(await write(), answer);
  status = 500; answer = { message: '旧版异常' };
  assert.equal((await client.page({ method: 'POST', path: 'backtest', query: [], body: {} })).status, 504);
  assert.equal((await client.page({ method: 'GET', path: 'order-bench/request-status', query: [] })).status, 503);
  status = 200; answer = { status: 404, body: { code: 'not_found', message: '不存在' } };
  assert.deepEqual(await client.page({ method: 'GET', path: 'order-bench/request-status', query: [] }), answer);

  const requestId = '5edb7324-395c-4d95-a87b-2d71b9b88714';
  const otherId = '3dc77976-f92b-4b6f-ab85-9f7ab9ff4975';
  const start = () => client.page({ ...post, query: [], body: { requestId } });
  status = 200;
  for (const body of [null, { receipt: { requestId: otherId, runId: `ob-${otherId}`, acceptedAt: 1, status: 'running' } },
    { receipt: { requestId, runId: `ob-${otherId}`, acceptedAt: 1, status: 'running' } }]) {
    answer = { status: 200, body };
    await assert.rejects(start(), DexOutcomeUnknown);
  }
  answer = { status: 503, body: { code: 'dex_unavailable', message: '同行返回 503', notSentRequestId: requestId } };
  await assert.rejects(start(), DexOutcomeUnknown, '已派发的结构化 503 无权证明未派发');
  answer = { status: 504, body: { code: 'timeout' } };
  await assert.rejects(start(), DexOutcomeUnknown);
  answer = { status: 200, body: { receipt: { requestId, runId: `ob-${requestId}`, acceptedAt: 1, status: 'running' } } };
  assert.deepEqual(await start(), answer);
  answer = { status: 400, body: { code: 'invalid_body', message: '包含未知参数 requestId' } };
  assert.deepEqual(await start(), answer, '旧 DEX 明确拒绝带编号的启动');
});

function makeDb(dir: string, rows: number): void {
  const db = new DatabaseSync(path.join(dir, DB_FILE));
  db.exec("PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS t (v TEXT); CREATE TABLE IF NOT EXISTS u (v INTEGER)");
  for (let i = 0; i < rows; i++) db.prepare('INSERT INTO t VALUES (?)').run(`row-${i}`);
  db.close();
}

/** 把 export 的头与字节写成一个文件，当作 import 的输入。 */
function exported(from: string, into: string, tamper = false): string {
  const { header, file } = exportDb(from);
  const bytes = file ? readFileSync(file) : Buffer.alloc(0);
  if (file) rmSync(file);
  if (tamper && bytes.length) bytes[bytes.length - 1] ^= 1;
  const input = path.join(into, `input-${Math.random().toString(16).slice(2)}`);
  writeFileSync(input, Buffer.concat([Buffer.from(JSON.stringify(header) + '\n'), bytes]));
  return input;
}

function importFrom(input: string, dir: string, stamp: string): string {
  const fd = openSync(input, 'r');
  try { return importDb(dir, fd, stamp); } finally { closeSync(fd); }
}

test('库复制：核对行数，原有库改名为备份并只留最近几份，篡改的输入被拒绝', { skip: process.platform === 'win32' }, t => {
  const base = makeTempDir('dex-move-', t);
  const [from, to, work, empty] = ['from', 'to', 'work', 'empty'].map(name => path.join(base, name));
  for (const dir of [from, to, work, empty]) mkdirSync(dir);
  makeDb(from, 25);
  makeDb(to, 2);
  assert.match(importFrom(exported(from, work), to, '20261126T000001Z'), /25 行/);
  const copy = new DatabaseSync(path.join(to, DB_FILE));
  assert.deepEqual(tableCounts(copy), { t: 25, u: 0 });
  copy.close();
  assert.ok(readdirSync(to).includes(`${DB_FILE}.bak-20261126T000001Z`), '原有的库改名为备份');
  assert.ok(!readdirSync(from).some(name => name.endsWith('.tmp')), '源端不留临时文件');

  for (let i = 2; i <= 5; i++) importFrom(exported(from, work), to, `20261126T00000${i}Z`);
  const stamps = new Set(readdirSync(to).map(name => /\.bak-(\w+?)(?:-wal|-shm|-journal)?$/.exec(name)?.[1]).filter(Boolean));
  assert.equal(stamps.size, KEEP_BACKUPS);

  const before = readFileSync(path.join(to, DB_FILE));
  assert.throws(() => importFrom(exported(from, work, true), to, '20261126T000009Z'), /不一致/);
  assert.deepEqual(readFileSync(path.join(to, DB_FILE)), before, '核对失败时目标不变');
  assert.ok(!readdirSync(to).some(name => name.endsWith('.tmp')));

  assert.match(importFrom(exported(empty, work), to, '20261126T000010Z'), /源端没有库/);
  assert.ok(!readdirSync(to).includes(DB_FILE), '以源端为准：目标处的库也改名为备份');
});

test('库复制：还有连接持有写锁时拒绝导出，不等待', { skip: process.platform === 'win32' }, t => {
  const dir = makeTempDir('dex-lock-', t);
  makeDb(dir, 3);
  const holder = new DatabaseSync(path.join(dir, DB_FILE));
  holder.exec('BEGIN IMMEDIATE');
  try { assert.throws(() => exportDb(dir), /locked|busy/i); }
  finally { holder.exec('ROLLBACK'); holder.close(); }
  const { header, file } = exportDb(dir);
  assert.equal(header.counts.t, 3);
  if (file) rmSync(file);
});

test('库复制：收到的库含触发器或视图时拒绝，目标处的库还被占用时拒绝', { skip: process.platform === 'win32' }, t => {
  const base = makeTempDir('dex-harden-', t);
  const [from, to, work] = ['from', 'to', 'work'].map(name => path.join(base, name));
  for (const dir of [from, to, work]) mkdirSync(dir);
  makeDb(from, 3);
  makeDb(to, 1);
  const holder = new DatabaseSync(path.join(to, DB_FILE));
  holder.exec('BEGIN IMMEDIATE');
  try { assert.throws(() => importFrom(exported(from, work), to, '20261126T000001Z'), /占用/); }
  finally { holder.exec('ROLLBACK'); holder.close(); }
  assert.ok(!readdirSync(to).some(name => name.includes('.bak-') || name.endsWith('.tmp')), '没有改名、没有留下临时文件');

  const db = new DatabaseSync(path.join(from, DB_FILE));
  db.exec('CREATE TRIGGER x AFTER INSERT ON t BEGIN DELETE FROM u; END');
  db.close();
  assert.throws(() => importFrom(exported(from, work), to, '20261126T000002Z'), /表与索引以外/);
  const copy = new DatabaseSync(path.join(to, DB_FILE));
  assert.deepEqual(tableCounts(copy), { t: 1, u: 0 }, '目标不变');
  copy.close();
});

test('执行面代码不导入 src/varlighter（含动态导入），只有 DEX 进程导入', () => {
  const offenders = globSync('src/**/*.{ts,mjs}', { cwd: root })
    .map(file => file.replaceAll('\\', '/'))
    .filter(file => !file.startsWith('src/varlighter/') && !file.startsWith('src/dex/'))
    .filter(file => /(?:from\s*|import\s*\(\s*)['"`][^'"`]*varlighter\//.test(readFileSync(path.join(root, file), 'utf8')));
  assert.deepEqual(offenders, []);
});

test('执行面 http：写请求发到 DEX 后应答丢失时断开页面连接，不回 503；读请求回 503', async t => {
  const dir = makeTempDir('dex-http-');
  const socket = socketIn(dir, 'lost');
  const dex = createServer(connection => connection.once('data', () => connection.destroy()));
  await new Promise<void>(resolve => dex.listen(socket, resolve));
  const client = createDexClient(socket);
  const h = createHarness();
  const server = createExecutorServer({ executor: h.ex, accessToken: 'dex-http-access-01', session: 'dex-http-session-01', log: () => {}, views: { varlighter: { page: request => client.page(request) } } });
  const { base } = await listenServer(server);
  const stderr = process.stderr.write.bind(process.stderr);
  t.after(async () => {
    process.stderr.write = stderr;
    client.close(); await closeServer(server); await new Promise(resolve => dex.close(resolve));
    h.dispose(); removeTempDir(dir);
  });
  const cookie = await loginCookie(base, 'dex-http-access-01');
  const headers = { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' };
  let logged = '';
  process.stderr.write = ((chunk: string | Uint8Array) => { logged += String(chunk); return true; }) as typeof process.stderr.write;
  await assert.rejects(fetch(`${base}/api/varlighter/settings`, { method: 'POST', headers, body: '{}' }), '页面连接被断开，没有收到任何应答');
  assert.match(logged, /DEX 价差接口 settings 的应答丢失/);
  process.stderr.write = stderr;
  const read = await fetch(`${base}/api/varlighter/state`, { headers });
  assert.equal(read.status, 503);
  assert.equal(((await read.json()) as { code: string }).code, 'dex_unavailable');
});

test('执行面 HTTP 测速启动只在未派发时证明原号可释放', async t => {
  const dir = makeTempDir('dex-http-bench-');
  const socket = socketIn(dir, 'bench');
  const client = createDexClient(socket);
  const h = createHarness();
  const attempted: unknown[] = [];
  const notSentId = '5edb7324-395c-4d95-a87b-2d71b9b88714';
  const sentId = '3dc77976-f92b-4b6f-ab85-9f7ab9ff4975';
  const dex = createDexServer({
    async page(request) {
      attempted.push(request.body);
      return { status: 503, body: { code: 'dex_unavailable', message: '派发后故障', notSentRequestId: sentId } };
    },
    token: () => false, tokenDigest: () => null, crash: () => null,
  }, 'fixture');
  const server = createExecutorServer({
    executor: h.ex, accessToken: 'dex-bench-http-access', session: 'dex-bench-http-session', log() {},
    views: { varlighter: { page: request => client.page(request) } },
  });
  t.after(async () => {
    client.close();
    await closeServer(server);
    if (dex.server.listening) await new Promise<void>(resolve => { dex.server.once('close', resolve); dex.close(); });
    else dex.close();
    h.dispose();
    removeTempDir(dir);
  });
  const { base } = await listenServer(server);
  const cookie = await loginCookie(base, 'dex-bench-http-access');
  const headers = { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' };
  const post = (requestId: string) => fetch(`${base}/api/varlighter/order-bench/start`, { method: 'POST', headers, body: JSON.stringify({ requestId }) });
  const beforeDispatch = await post(notSentId);
  assert.equal(beforeDispatch.status, 503);
  assert.deepEqual(await beforeDispatch.json(), {
    code: 'dex_unavailable', message: 'DEX 价差服务未就绪，本次下单测速未发送', notSentRequestId: notSentId,
  });
  assert.deepEqual(attempted, []);
  await new Promise<void>(resolve => dex.server.listen(socket, resolve));
  await assert.rejects(post(sentId), '已到达 DEX 的结构化 503 仍断开浏览器连接');
  assert.deepEqual(attempted, [{ requestId: sentId }]);

  const oldExecutorId = '2ba6ea1e-9b31-4757-b35f-05936f128966';
  const body = Buffer.from(JSON.stringify({ method: 'POST', path: 'order-bench/start', query: [], body: { requestId: oldExecutorId } }));
  await assert.rejects(new Promise<void>((resolve, reject) => {
    const request = requestHttp({ socketPath: socket, path: DEX_PATH + 'page', method: 'POST', headers: {
      'content-type': 'application/json', 'content-length': body.length,
    } }, response => { response.resume(); resolve(); });
    request.once('error', reject);
    request.end(body);
  }), '旧执行面也只看到套接字断开');
  assert.deepEqual(attempted, [{ requestId: sentId }, { requestId: oldExecutorId }]);
});

test('DEX 只读场所账户接口：页面凭据优先于 keys.env，不含私钥，拒绝未知字段与旧版 404', async t => {
  const dir = makeTempDir('dex-accounts-ipc-');
  const envState = { accounts: { lighter: { accountIndex: 11 }, rh: { accountIndex: 22 } }, problem: null };
  const dex = startDex({ socket: socketIn(dir, 'dex'), stateDir: dir, build: 'test', options: { ...offline, accounts: () => envState }, log: () => {} });
  const client = createDexClient(socketIn(dir, 'dex'));
  t.after(async () => { client.close(); await dex.stop(); removeTempDir(dir); });
  await dex.ready;

  assert.deepEqual(await client.accounts(), { accounts: { lighter: { accountIndex: 11 }, rh: { accountIndex: 22 } }, problem: null });
  const liveKeys = createLiveKeysStore(dir);
  const entropyAddr = '0x' + '12'.repeat(20);
  liveKeys.set('lighter', { accountIndex: 99, apiKeyIndex: 5, privateKey: 'ab'.repeat(40) });
  liveKeys.set('entropy', { address: entropyAddr, privateKey: '0x' + '34'.repeat(32) });
  const withPage = await client.accounts();
  assert.deepEqual(withPage, { accounts: { lighter: { accountIndex: 99 }, rh: { accountIndex: 22 }, entropy: { address: entropyAddr } }, problem: null });
  const raw = JSON.stringify(withPage);
  assert.equal(raw.includes('privateKey'), false);
  assert.equal(raw.includes('apiKeyIndex'), false);
  assert.equal(raw.includes('abab'), false);

  liveKeys.remove('lighter');
  assert.deepEqual(await client.accounts(), { accounts: { lighter: { accountIndex: 11 }, rh: { accountIndex: 22 }, entropy: { address: entropyAddr } }, problem: null });

  const badSocket = socketIn(dir, 'bad');
  let mode: 'leak' | 'version' | 'old' = 'leak';
  const { createServer: createHttp } = await import('node:http');
  const httpBad = createHttp((req, res) => {
    if (req.url !== DEX_PATH + 'accounts') { res.writeHead(404); res.end('{}'); return; }
    if (mode === 'old') { res.writeHead(404, { 'content-type': 'application/json' }); res.end(JSON.stringify({ message: '未知 DEX 操作' })); return; }
    res.writeHead(200, { 'content-type': 'application/json' });
    if (mode === 'leak') res.end(JSON.stringify({ accounts: { lighter: { accountIndex: 1, privateKey: 'xx' } }, problem: null }));
    else res.end(JSON.stringify({ accounts: { version: 1, lighter: { accountIndex: 1 } }, problem: null }));
  });
  await new Promise<void>(resolve => httpBad.listen(badSocket, resolve));
  const badClient = createDexClient(badSocket);
  t.after(async () => { badClient.close(); await new Promise(resolve => httpBad.close(resolve)); });
  await assert.rejects(badClient.accounts(), DexError);
  mode = 'version';
  await assert.rejects(badClient.accounts(), DexError);
  mode = 'old';
  await assert.rejects(badClient.accounts(), { message: 'DEX 价差服务版本较旧，不支持读取场所账户' });
});

test('DEX IPC page 透传 noFetch 且拒绝非布尔 noFetch', async t => {
  const dir = makeTempDir('dex-nofetch-ipc-');
  let seen: DexPageRequest | null = null;
  const { createDexServer } = await import('../src/dex/server.ts');
  const srv = createDexServer({
    page: async req => { seen = req; return { status: 200, body: { ok: true } }; },
    token: () => true,
    tokenDigest: () => null,
    crash: () => null,
  }, 'test');
  const sock = socketIn(dir, 'custom');
  await new Promise<void>(resolve => srv.server.listen(sock, resolve));
  const client = createDexClient(sock);
  t.after(async () => { client.close(); srv.close(); await closeServer(srv.server); removeTempDir(dir); });

  assert.equal((await client.page({ method: 'GET', path: 'lead', query: [['compact', '0']], noFetch: true })).status, 200);
  assert.equal(seen!.noFetch, true);
  assert.equal((await client.page({ method: 'GET', path: 'lead', query: [] })).status, 200);
  assert.equal('noFetch' in seen!, false);
  const bad = await client.page({ method: 'GET', path: 'lead', query: [], noFetch: 'yes' as unknown as boolean });
  assert.equal(bad.status, 404);
});

test('startDex().stop() 幂等复用同一次停服承诺并在完成后释放数据库与监听', async t => {
  const dir = makeTempDir('dex-stop-idempotent-');
  const dex = startDex({ socket: socketIn(dir, 'dex'), stateDir: dir, build: 'test', options: offline, log: () => {} });
  t.after(async () => { await dex.stop(); removeTempDir(dir); });
  await dex.ready;
  const first = dex.stop();
  const second = dex.stop();
  assert.strictEqual(first, second, '并发重复调用 stop() 必须共享同一个停服承诺，避免在关库前提前返回');
  await Promise.all([first, second]);
  // 停服完成后应可立即独占打开并读写数据库，无残留锁。
  const db = new DatabaseSync(path.join(dir, DB_FILE));
  try {
    assert.ok(db.prepare('SELECT count(*) AS n FROM sqlite_master').get());
  } finally {
    db.close();
  }
});

test('DEX 与行情 CLI 进程在存在 CONNECTING 态 WebSocket 时收到 SIGTERM 迅速退出且不损库，监听失败也迅速返回 1', { skip: process.platform === 'win32' }, async t => {
  const dir = makeTempDir('dex-market-sigterm-');
  const sockets = new Set<Socket>();
  const blackhole = createServer(socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
  blackhole.listen(0, '127.0.0.1');
  await once(blackhole, 'listening');
  const { port } = blackhole.address() as AddressInfo;
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    blackhole.close();
    removeTempDir(dir);
  });
  const preload = 'data:text/javascript,' + encodeURIComponent(
    `const OrigFetch = globalThis.fetch;`
    + `globalThis.fetch = (input, init) => { const u = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url); if (u.hostname !== '127.0.0.1' && u.hostname !== 'localhost') return Promise.reject(new TypeError('offline test')); return OrigFetch(input, init); };`
    + `const OrigWS = globalThis.WebSocket;`
    + `const stuck = new OrigWS('ws://127.0.0.1:${port}/ws'); stuck.addEventListener('error', () => {});`
    + `process.on('SIGTERM', () => { try { stuck.close(); } catch {} });`
    + `globalThis.WebSocket = class OfflineGuardWebSocket extends OrigWS { constructor(url, protocols) { const u = new URL(String(url)); if (u.hostname !== '127.0.0.1' && u.hostname !== 'localhost') throw new Error('offline test ws'); super(url, protocols); } };`,
  );

  async function waitExitBounded(child: ReturnType<typeof spawn>, timeoutMs: number): Promise<[number | null, NodeJS.Signals | null]> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`子进程 ${timeoutMs}ms 内未退出`)), timeoutMs);
      child.once('exit', (code, signal) => { clearTimeout(timer); resolve([code, signal]); });
    });
  }

  async function verifySigterm(entry: string, args: string[], readyText: string) {
    const child = spawn(process.execPath, ['--import', preload, entry, ...args], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
    t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
    let stdout = '', stderr = '';
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`启动超时：${stdout} ${stderr}`)), 10_000);
      child.stdout.on('data', chunk => {
        stdout += String(chunk);
        if (stdout.includes(readyText)) { clearTimeout(timer); resolve(); }
      });
      child.stderr.on('data', chunk => { stderr += String(chunk); });
      child.once('exit', (code, signal) => { clearTimeout(timer); reject(new Error(`启动前退出 code=${code} signal=${signal} ${stderr}`)); });
    });
    const started = performance.now();
    child.kill('SIGTERM');
    const [code, signal] = await waitExitBounded(child, 5_000);
    const elapsed = performance.now() - started;
    assert.equal(code, 0, `${entry} SIGTERM 应以 0 退出，stderr=${stderr}`);
    assert.equal(signal, null);
    assert.ok(elapsed < 3_000, `${entry} SIGTERM 耗时 ${Math.round(elapsed)}ms，不应被 CONNECTING WebSocket 拖满 10s`);
  }

  async function verifyListenFailure(entry: string, args: string[]) {
    const failStarted = performance.now();
    const child = spawn(process.execPath, ['--import', preload, entry, ...args], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
    t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
    const [failCode] = await waitExitBounded(child, 5_000);
    assert.equal(failCode, 1, `${entry} 监听失败应以 1 退出`);
    assert.ok(performance.now() - failStarted < 4_000, `${entry} 监听失败时也应迅速退出，不被 CONNECTING WebSocket 拖住 10 秒`);
  }

  const dexState = path.join(dir, 'dex-state');
  mkdirSync(dexState);
  await verifySigterm('src/dex/main.ts', ['--socket', path.join(dir, 'dex.sock'), '--state-dir', dexState], 'DEX 价差服务已就绪');
  const db = new DatabaseSync(path.join(dexState, DB_FILE));
  try {
    assert.ok(db.prepare('SELECT count(*) AS n FROM sqlite_master').get());
  } finally {
    db.close();
  }

  await verifySigterm('src/market/main.ts', ['--socket', path.join(dir, 'market.sock')], '公开行情服务已就绪');

  // 失败路径：DEX 与行情服务监听到不存在目录时，即使存在 CONNECTING WebSocket 也须迅速以退出码 1 结束。
  await verifyListenFailure('src/dex/main.ts', ['--socket', path.join(dir, 'missing', 'dex.sock'), '--state-dir', dexState]);
  await verifyListenFailure('src/market/main.ts', ['--socket', path.join(dir, 'missing', 'market.sock')]);
});

test('R3 P1-17：Var token 墙钟回拨立即失效并接受小序号空推送吊销，单调时钟强制 60s 租约', async () => {
  const dir = makeTempDir('dex-token-rollback-');
  let wall = 2_000_000;
  let mono = 10_000;
  const mod = createVarLighterModule('dex', dir, { ...offline, monoNow: () => mono }, () => {}, () => wall);
  try {
    const first: DexTokenPush = { seq: 10, token: 'tok-live', problem: '' };
    assert.equal(mod.handlers.token(first), true);
    assert.equal(mod.handlers.tokenDigest(), tokenDigest(first));

    // NTP 墙钟回拨 5 分钟：租约立即失效，执行面重启后的小序号空推送必须立即生效吊销
    wall -= 5 * 60_000;
    assert.equal(mod.handlers.tokenDigest(), null, '墙钟回拨后租约应立即失效（fail-closed）');
    const revoked: DexTokenPush = { seq: 2, token: '', problem: '已吊销' };
    assert.equal(mod.handlers.token(revoked), true, '回拨失效后应接收更小序号的空 token 吊销推送');
    assert.equal(mod.handlers.tokenDigest(), tokenDigest(revoked));

    // 正常向前推进单调时钟超 60s（墙钟不变）：同样按单调租约过期
    const second: DexTokenPush = { seq: 3, token: 'tok-2', problem: '' };
    assert.equal(mod.handlers.token(second), true);
    mono += DEX_TOKEN_LEASE_MS + 1;
    assert.equal(mod.handlers.tokenDigest(), null, '单调时钟超过 60s 租约必须过期');
  } finally {
    await mod.run({ stopped: () => true, pause: async () => {} });
    removeTempDir(dir);
  }
});

test('R3 P1-18：DEX 停服有界排空在途写请求并拒绝新请求，卡死连接按 drainMs 强收', async t => {
  const dir = makeTempDir('dex-drain-', t);
  const sock1 = socketIn(dir, 'drain-ok');
  let entered!: () => void;
  let release!: () => void;
  const inHandler = new Promise<void>(resolve => { entered = resolve; });
  const hold = new Promise<void>(resolve => { release = resolve; });

  const dex1 = createDexServer({
    crash: () => null,
    accounts: () => ({ accounts: {}, problem: null }),
    logs: () => [],
    token: () => true,
    tokenDigest: () => null,
    trade: async () => ({ status: 200, body: {} }),
    page: async () => { entered(); await hold; return { status: 200, body: { committed: true } }; },
  }, 'test');
  await new Promise<void>((resolve, reject) => { dex1.server.once('error', reject); dex1.server.listen(sock1, resolve); });
  const client1 = createDexClient(sock1);
  t.after(() => { client1.close(); });

  const inflightReq = client1.page({ method: 'POST', path: 'settings', query: [], body: { x: 1 } });
  await inHandler;
  assert.equal(dex1.inflightCount(), 1);
  const closing = dex1.close(1_500);
  // 停服排空期间拒绝新请求（Windows 命名管道待排空完关闭后拒绝，Unix 立即拒绝），同时允许在途请求写完返回 200
  const rejectedNew = assert.rejects(client1.status());
  release();
  const res = await inflightReq;
  assert.deepEqual(res, { status: 200, body: { committed: true } });
  await closing;
  await rejectedNew;
  assert.equal(dex1.inflightCount(), 0);

  // 卡死请求必须在 drainMs 上限后被强制关闭，不永久阻塞停服
  const sock2 = socketIn(dir, 'drain-stuck');
  let entered2!: () => void;
  const inHandler2 = new Promise<void>(resolve => { entered2 = resolve; });
  const dex2 = createDexServer({
    crash: () => null,
    accounts: () => ({ accounts: {}, problem: null }),
    logs: () => [],
    token: () => true,
    tokenDigest: () => null,
    trade: async () => ({ status: 200, body: {} }),
    page: async () => { entered2(); return new Promise(() => {}); },
  }, 'test');
  await new Promise<void>((resolve, reject) => { dex2.server.once('error', reject); dex2.server.listen(sock2, resolve); });
  const client2 = createDexClient(sock2);
  t.after(() => { client2.close(); });
  const stuckReq = client2.page({ method: 'POST', path: 'order-bench/reconcile', query: [], body: {} });
  await inHandler2;
  const started = performance.now();
  await dex2.close(80);
  assert.ok(performance.now() - started < 1_000, '卡死请求应在有界 drainMs 内强收');
  await assert.rejects(stuckReq);
});

test('R3 P1-19：move-db 拒绝符号链接或硬链接 -wal/-shm，且 backupExisting 预检失败不破坏原主库', { skip: process.platform === 'win32' }, t => {
  const dir = makeTempDir('dex-movedb-side-', t);
  const srcDir = path.join(dir, 'src'), dstDir = path.join(dir, 'dst'), workDir = path.join(dir, 'work'), decoyDir = path.join(dir, 'decoy');
  mkdirSync(srcDir); mkdirSync(dstDir); mkdirSync(workDir); mkdirSync(decoyDir);
  makeDb(srcDir, 5);
  const archive = exported(srcDir, workDir);

  const initDst = () => {
    for (const name of readdirSync(dstDir)) rmSync(path.join(dstDir, name), { force: true });
    const dstDb = new DatabaseSync(path.join(dstDir, DB_FILE));
    dstDb.exec('PRAGMA journal_mode=DELETE; CREATE TABLE t (v TEXT); INSERT INTO t VALUES (\'orig\');');
    dstDb.close();
  };
  const countT = () => {
    const db = new DatabaseSync(path.join(dstDir, DB_FILE), { readOnly: true });
    try { return tableCounts(db).t; } finally { db.close(); }
  };

  // 1) 目标目录含符号链接 -wal：importDb 须在打开或改名主库前拒绝，原主库保持原位且不留 .tmp
  initDst();
  const decoyFile = path.join(decoyDir, 'secret');
  writeFileSync(decoyFile, 'decoy');
  const walLink = path.join(dstDir, `${DB_FILE}-wal`);
  symlinkSync(decoyFile, walLink);
  assert.throws(() => importFrom(archive, dstDir, '20261126T000001Z'), /符号链接/);
  assert.equal(existsSync(path.join(dstDir, DB_FILE)), true, '原主库未被提前改名破坏');
  assert.equal(lstatSync(walLink).isSymbolicLink(), true, '预检拒绝后未改动或覆盖原软链旁路');
  assert.equal(readFileSync(decoyFile, 'utf8'), 'decoy', '软链目标文件未被改写');
  // 清理测试自建的非法诱饵 -wal 软链，再只读打开原主库核对数据完好
  rmSync(walLink, { force: true });
  assert.equal(countT(), 1);
  assert.equal(readdirSync(dstDir).some(name => name.endsWith('.tmp')), false);

  // 2) 目标目录含硬链接 -shm（nlink > 1）：同样在改名前拒绝，原主库完整无损
  initDst();
  const hardSrc = path.join(decoyDir, 'hard');
  writeFileSync(hardSrc, 'shared');
  const shmLink = path.join(dstDir, `${DB_FILE}-shm`);
  linkSync(hardSrc, shmLink);
  assert.throws(() => importFrom(archive, dstDir, '20261126T000002Z'), /硬链接/);
  assert.equal(existsSync(path.join(dstDir, DB_FILE)), true);
  assert.equal(lstatSync(shmLink).nlink, 2, '预检拒绝后硬链接未被拆分或改写');
  assert.equal(readFileSync(hardSrc, 'utf8'), 'shared', '硬链接共享目标内容未变');
  rmSync(shmLink, { force: true });
  assert.equal(countT(), 1);
  assert.equal(readdirSync(dstDir).some(name => name.endsWith('.tmp')), false);
});

test('R3 P2-18：reconcile 超时 >30s、client.close() 立刻中止 status()、本地 413 附 notSentRequestId、内部日志脱敏', async t => {
  // 1) order-bench/reconcile 新旧路径均使用 DEX_RECONCILE_TIMEOUT_MS (35s > 30s)
  assert.ok(DEX_RECONCILE_TIMEOUT_MS > 30_000);
  assert.equal(pageTimeoutMs({ method: 'POST', path: 'order-bench/reconcile' }), DEX_RECONCILE_TIMEOUT_MS);
  assert.equal(pageTimeoutMs({ method: 'POST', path: 'commands/v1/order-bench-reconcile' }), DEX_RECONCILE_TIMEOUT_MS);

  // 2) client.close() 立即中止挂起的 status()，不苦等 5s 超时
  const dir = makeTempDir('dex-ipc-p2-', t);
  const hangSock = socketIn(dir, 'hang');
  const rawServer = createServer(socket => { socket.resume(); });
  await new Promise<void>((resolve, reject) => { rawServer.once('error', reject); rawServer.listen(hangSock, resolve); });
  t.after(() => { rawServer.close(); });
  const client = createDexClient(hangSock);
  const statusP = client.status();
  const started = performance.now();
  await new Promise(resolve => setTimeout(resolve, 20));
  client.close();
  await assert.rejects(statusP);
  assert.ok(performance.now() - started < 1_000, 'client.close() 应立即中止在途 status()');

  // 3) 本地 413 过载响应对编号命令附上 notSentRequestId
  const client2 = createDexClient(hangSock);
  t.after(() => { client2.close(); });
  const huge = 'x'.repeat(DEX_INPUT_LIMIT + 1024);
  const reqId413 = dexCommandFixtureId('settings', { huge });
  const res413 = await client2.page({
    method: 'POST',
    path: 'commands/v1/settings',
    query: [],
    tradeSubject: 's'.repeat(43),
    body: { requestId: reqId413, input: { huge } },
  });
  assert.equal(res413.status, 413);
  assert.equal((res413.body as { notSentRequestId?: string }).notSentRequestId, reqId413);

  // 4) host.ts live/keys 内部错误日志必须脱敏，不得泄露私钥或地址
  const logs: string[] = [];
  const secretKey = '0x' + 'ab'.repeat(32);
  const secretAddr = '0x1234567890abcdef1234567890abcdef12345678';
  let liveKeysCalled = false;
  const fakeViews = {
    liveKeys: async () => {
      liveKeysCalled = true;
      throw new Error(`save failed key=${secretKey} addr=${secretAddr}`);
    },
    failure: () => ({ status: 500, body: { code: 'internal', message: '内部错误' }, internal: true }),
  } as unknown as VarLighterViews;
  const errRes = await routePage(fakeViews, { method: 'POST', path: 'live/keys', query: [], body: {} }, line => logs.push(line));
  assert.equal(liveKeysCalled, true, '必须真实命中 views.liveKeys 路径');
  assert.equal(errRes.status, 500);
  assert.ok(logs.some(line => line.includes('凭据保存发生内部错误（细节已脱敏）')), '日志应包含脱敏固定文案');
  for (const line of logs) {
    assert.ok(!line.includes(secretKey), '日志不得泄露私钥');
    assert.ok(!line.includes(secretAddr), '日志不得泄露地址');
  }
});

test('#89 P2-2：DEX host/engine liveResume 向后兼容并透传可选整数 expectedHaltSeq', async t => {
  const dir = makeTempDir('dex-live-resume-seq-');
  const holder = openVarLighter(dir, offline, () => {});
  assert.ok(holder.engine, '应成功初始化 VarLighter 引擎');
  t.after(() => { holder.engine?.close(); removeTempDir(dir); });
  const views = varLighterViews(holder);

  // 1) 无 body / 空对象向后兼容成功返回 200
  const okEmpty = await routePage(views, { method: 'POST', path: 'live/resume', query: [], body: {} }, () => {});
  assert.equal(okEmpty.status, 200);

  // 2) 非法 expectedHaltSeq（负数/小数/字符串/非对象请求体）返回 400 invalid_param
  for (const badBody of [{ expectedHaltSeq: -1 }, { expectedHaltSeq: 1.5 }, { expectedHaltSeq: '0' }, 'bad']) {
    const badRes = await routePage(views, { method: 'POST', path: 'live/resume', query: [], body: badBody }, () => {});
    assert.equal(badRes.status, 400);
    assert.equal((badRes.body as { code?: string }).code, 'invalid_param');
  }

  // 3) 过期的 expectedHaltSeq（当前 haltSeq = 0，传 99）经直连与 commands/v1/live-resume 均返回 409 halt_changed
  const staleDirect = await routePage(views, { method: 'POST', path: 'live/resume', query: [], body: { expectedHaltSeq: 99 } }, () => {});
  assert.equal(staleDirect.status, 409);
  assert.equal((staleDirect.body as { code?: string }).code, 'halt_changed');

  const staleCmdInput = { expectedHaltSeq: 99 };
  const staleCmdRes = await routeDexTrade(views, {
    method: 'POST',
    path: 'commands/v1/live-resume',
    query: [],
    tradeSubject: 's'.repeat(43),
    body: { requestId: dexCommandFixtureId('live-resume', staleCmdInput), input: staleCmdInput },
  }, () => {});
  assert.equal(staleCmdRes.status, 409);
  assert.equal((staleCmdRes.body as { code?: string }).code, 'halt_changed');

  // 4) 匹配当前 haltSeq = 0 时经 commands/v1/live-resume 成功恢复 200
  const okCmdInput = { expectedHaltSeq: 0 };
  const okCmdRes = await routeDexTrade(views, {
    method: 'POST',
    path: 'commands/v1/live-resume',
    query: [],
    tradeSubject: 's'.repeat(43),
    body: { requestId: dexCommandFixtureId('live-resume', okCmdInput), input: okCmdInput },
  }, () => {});
  assert.equal(okCmdRes.status, 200);
});
