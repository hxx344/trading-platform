// 亏损熔断向 DEX 与独立 MEV Worker 的推送、租约和重启恢复（docs/loss-breaker.md）。
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { test } from 'node:test';
import { startDex } from '../src/dex/main.ts';
import { DEX_PROTOCOL, type DexStatus } from '../src/dex/protocol.ts';
import { MEV_WORKER_HEADERS } from '../src/mev-worker/protocol.ts';
import { createMevWorkerServer } from '../src/mev-worker/server.ts';
import { createDexLink } from '../src/service/dex.ts';
import { createLossBreaker } from '../src/service/loss-breaker.ts';
import { openRemoteMev } from '../src/service/mev-remote.ts';
import { createLossGateLease, LOSS_GATE_FILE, LOSS_GATE_LEASE_MS, parseLossGatePush, type LossGatePush, type LossGateView } from '../src/shared/loss-gate-lease.ts';
import type { SocketLike } from '../src/varlighter/feeds.ts';
import { closeServer } from './helpers/http-server.ts';
import { makeTempDir, removeTempDir } from './helpers/temp-dir.ts';

const push = (over: Partial<LossGatePush> = {}): LossGatePush => ({ instanceId: 'main-a', seq: 1, enabled: true, status: 'clear', tripId: null, ...over });
const socketIn = (dir: string) => process.platform === 'win32' ? `\\\\.\\pipe\\${path.basename(dir)}` : path.join(dir, 'dex.sock');
const until = async (check: () => boolean) => {
  for (let i = 0; i < 300; i++) { if (check()) return; await new Promise(resolve => setTimeout(resolve, 10)); }
  assert.fail('等待超时');
};
const TOKEN = 'worker-control-token-0123456789-abcdefghij';

test('租约：旧序号与同号改内容拒绝，同号续约，新实例号接受', t => {
  let mono = 0;
  const lease = createLossGateLease({ dir: makeTempDir('loss-lease-', t), monoNow: () => mono });
  assert.equal(lease.openBlock(), null, '从未收到过则放行');
  assert.equal(lease.view().received, false);
  assert.equal(lease.receive(push({ seq: 5, status: 'tripped', tripId: 'x' })).accepted, true);
  assert.equal(lease.receive(push({ seq: 4 })).accepted, false);
  assert.equal(lease.receive(push({ seq: 5 })).accepted, false);
  assert.equal(lease.openBlock()?.code, 'loss_breaker_open');
  assert.equal(lease.receive(push({ seq: 6 })).accepted, true);
  mono = LOSS_GATE_LEASE_MS - 1;
  assert.equal(lease.openBlock(), null);
  assert.equal(lease.receive(push({ seq: 6 })).accepted, true);
  mono += LOSS_GATE_LEASE_MS - 1;
  assert.equal(lease.openBlock(), null, '同号重推也续约');
  assert.equal(lease.receive(push({ instanceId: 'main-b', seq: 1, status: 'tripped', tripId: 'y' })).accepted, true);
  assert.equal(lease.openBlock()?.code, 'loss_breaker_open');
  for (const bad of [null, {}, push({ seq: -1 }), { ...push(), status: 'ok' }, { ...push(), enabled: 'true' }, { ...push(), instanceId: '' }]) {
    assert.throws(() => parseLossGatePush(bad));
  }
});

test('租约过期与重启：熔断继续拦，启用未熔断按未知拦且续约后放行，关闭则放行', t => {
  for (const [last, expected] of [
    [push({ status: 'tripped', tripId: 'x' }), 'loss_breaker_open'],
    [push(), 'loss_breaker_unknown'],
    [push({ status: 'unknown' }), 'loss_breaker_unknown'],
    [push({ enabled: false }), undefined],
  ] as const) {
    let mono = 0;
    const dir = makeTempDir('loss-expire-', t);
    const lease = createLossGateLease({ dir, monoNow: () => mono });
    lease.receive(last);
    mono = LOSS_GATE_LEASE_MS;
    assert.equal(lease.openBlock()?.code, expected, JSON.stringify(last));
    const restarted = createLossGateLease({ dir, monoNow: () => 0 });
    assert.equal(restarted.openBlock()?.code, expected, `重启 ${JSON.stringify(last)}`);
    assert.equal(restarted.view().expired, true);
    restarted.receive(push({ instanceId: 'main-b' }));
    assert.equal(restarted.openBlock(), null);
  }
});

test('副本损坏时拦新开仓直到收到新推送；写不进磁盘时内存状态照常生效并逐次重试', t => {
  const dir = makeTempDir('loss-broken-', t), file = path.join(dir, LOSS_GATE_FILE);
  writeFileSync(file, '{"seq":');
  const broken = createLossGateLease({ dir });
  assert.equal(broken.openBlock()?.code, 'loss_breaker_unknown');
  assert.equal(broken.receive(push()).persisted, true);
  assert.equal(broken.openBlock(), null);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), push());

  const other = makeTempDir('loss-readonly-', t), blockedFile = path.join(other, LOSS_GATE_FILE);
  const failing = createLossGateLease({ dir: other });
  mkdirSync(path.join(blockedFile, 'busy'), { recursive: true });
  const tripped = push({ status: 'tripped', tripId: 'x' });
  const answer = failing.receive(tripped);
  assert.deepEqual([answer.accepted, answer.persisted, failing.openBlock()?.code], [true, false, 'loss_breaker_open']);
  rmSync(blockedFile, { recursive: true });
  assert.equal(failing.receive(tripped).persisted, true, '同内容续约时补写');
  assert.equal(createLossGateLease({ dir: other }).openBlock()?.code, 'loss_breaker_open');
});

test('主进程快照：内容不变序号不变，启用、触发、解除逐次递增并立即通知', async t => {
  const dir = makeTempDir('loss-snapshot-'), breaker = createLossBreaker({ dir });
  t.after(() => { breaker.close(); removeTempDir(dir); });
  let loss = 0;
  breaker.bindCollector(async () => ({ sources: [{ module: 'apyx-exec', label: 'x', coverage: 'complete', netUsd: -loss, note: null }] }));
  const seen: LossGatePush[] = [];
  breaker.onGateChange(item => { seen.push(item); });
  const first = breaker.gateSnapshot();
  assert.deepEqual([first.enabled, first.status], [false, 'clear']);
  assert.deepEqual(breaker.gateSnapshot(), first);
  breaker.configure({ enabled: true, limitUsd: 100, revision: breaker.view().revision, requestId: randomUUID() });
  await breaker.evaluate();
  loss = 150;
  await breaker.evaluate();
  const view = breaker.view();
  assert.deepEqual([seen.at(-1)?.status, seen.at(-1)?.tripId], ['tripped', view.trip!.id]);
  breaker.release({ tripId: view.trip!.id, revision: view.revision, requestId: randomUUID(), confirm: true });
  assert.equal(seen.at(-1)?.status, 'clear');
  const seqs = [...new Set(seen.map(item => item.seq))];
  assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b));
  assert.ok(seqs.length >= 3 && new Set(seen.map(item => item.instanceId)).size === 1);
});

test('DEX 接口：推送生效，DEX 重启后仍拦，主进程续推后恢复', async t => {
  const dir = makeTempDir('loss-dex-'), socket = socketIn(dir);
  const silent = (): SocketLike => { const s: SocketLike = { readyState: 0, onopen: null, onmessage: null, onclose: null, onerror: null, send() {}, close() { s.readyState = 3; } }; return s; };
  const boot = () => startDex({ socket, stateDir: dir, build: 'test', log: () => {}, options: { fetchImpl: (async () => { throw new Error('offline'); }) as unknown as typeof fetch, connect: silent } });
  let dex = boot();
  await dex.ready;
  let current = push({ status: 'tripped', tripId: 'x' });
  let notify: (item: LossGatePush) => void = () => undefined;
  const link = createDexLink({ socketPath: socket, dir, notifyOnce() {}, log() {}, lossBreaker: { gateSnapshot: () => current, onGateChange: listener => { notify = listener; } } });
  t.after(async () => { link.close(); await dex.stop(); removeTempDir(dir); });
  assert.equal(link.gateStatus(), 'disconnected');
  assert.equal((await link.client.status()).lossGate?.received, false);
  await link.tick();
  assert.equal(link.gateStatus(), 'controlled');
  assert.equal((await link.client.status()).lossGate?.blocked, true);
  await dex.stop();
  await link.tick();
  assert.equal(link.gateStatus(), 'disconnected');

  dex = boot();
  await dex.ready;
  assert.deepEqual((await link.client.status()).lossGate, { received: true, expired: true, blocked: true, persistenceError: null });
  current = push({ seq: 2 });
  notify(current);
  await until(() => link.gateStatus() === 'controlled');
  assert.equal((await link.client.status()).lossGate?.blocked, false);
});

test('旧版 DEX 返回 404 显示未受控，5xx 显示断开', async t => {
  const dir = makeTempDir('loss-old-dex-'), socket = socketIn(dir);
  let code = 404;
  const server = createServer((req, res) => {
    req.resume();
    req.once('end', () => {
      const old = { build: 'x', instance: 'i', protocol: DEX_PROTOCOL, process: {}, crash: null, token: null } as unknown as DexStatus;
      const isStatus = req.url?.endsWith('/status') === true;
      res.writeHead(isStatus ? 200 : code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(isStatus ? old : { message: 'x' }));
    });
  });
  await new Promise<void>(resolve => server.listen(socket, resolve));
  const link = createDexLink({ socketPath: socket, dir, notifyOnce() {}, log() {}, lossBreaker: { gateSnapshot: () => push(), onGateChange() {} } });
  t.after(async () => { link.close(); await closeServer(server); removeTempDir(dir); });
  await link.tick();
  assert.equal(link.gateStatus(), 'uncontrolled');
  code = 500;
  await link.tick();
  assert.equal(link.gateStatus(), 'disconnected');
});

test('远端 MEV Worker：推送后受控并落盘，重启仍拦，格式错误返回 400', async t => {
  const dir = makeTempDir('loss-worker-'), dataDir = path.join(dir, 'data');
  const boot = () => createMevWorkerServer({
    config: {
      listenHost: '127.0.0.1', listenPort: 0, dataDir, workerId: 'w1', executor: `0x${'0'.repeat(34)}4d4556`,
      owner: `0x${'0'.repeat(36)}b0b0`, rpcUrl: 'http://127.0.0.1:1', pollMs: 1_000,
    },
    secrets: { controlToken: TOKEN, privateKey: `0x${'11'.repeat(32)}` },
    mevOptions: { fetchImpl: async () => { throw new Error('offline'); } },
    log() {},
  });
  let worker = boot(), port = (await worker.start()).port;
  let notify: (item: LossGatePush) => void = () => undefined;
  let current: LossGatePush = push({ status: 'tripped', tripId: 'x' }), pushStatus = 0;
  const gates: LossGateView[] = [];
  const remote = openRemoteMev({
    config: { mode: 'remote', url: 'http://127.0.0.1:49991', workerId: 'w1' },
    secrets: { controlToken: TOKEN }, log() {}, notify() {},
    gateSnapshot: () => current, onGateChange: listener => { notify = listener; },
    fetchImpl: async (url, init) => {
      const res = await fetch(String(url).replace(':49991', `:${port}`), init);
      if (String(url).endsWith('/status') && res.ok) gates.push((await res.clone().json() as { lossGate: LossGateView }).lossGate);
      if (String(url).endsWith('/loss-breaker')) pushStatus = res.status;
      return res;
    },
  });
  t.after(async () => { remote.shutdown(); await worker.stop(); removeTempDir(dir); });
  const poll = async () => { let done = false; await remote.loop({ stopped: () => done, pause: async () => { done = true; } }); };
  await poll();
  await until(() => remote.gateStatus!() === 'controlled');
  await poll();
  assert.equal(gates.at(-1)!.blocked, true);

  await worker.stop();
  worker = boot();
  port = (await worker.start()).port;
  assert.equal((JSON.parse(readFileSync(path.join(dataDir, LOSS_GATE_FILE), 'utf8')) as LossGatePush).status, 'tripped');
  current = { ...push(), status: 'bad' as LossGatePush['status'] };
  notify(current);
  await until(() => pushStatus === 400);
  await poll();
  assert.deepEqual([gates.at(-1)!.expired, gates.at(-1)!.blocked], [true, true], '重启后没有有效推送仍按上次熔断拦截');
  current = push({ seq: 2 });
  notify(current);
  await until(() => remote.gateStatus!() === 'controlled');
  await poll();
  assert.equal(gates.at(-1)!.blocked, false);
});

test('旧版 Worker 返回 404 显示未受控，超时与 5xx 显示断开，且不影响心跳', async t => {
  let mode: 404 | 500 | 'timeout' = 404, heartbeats = 0;
  let notify: (item: LossGatePush) => void = () => undefined;
  const headers = { [MEV_WORKER_HEADERS.protocol]: '1' };
  const remote = openRemoteMev({
    config: { mode: 'remote', url: 'http://127.0.0.1:49991', workerId: 'w1' },
    secrets: { controlToken: TOKEN }, log() {}, notify() {},
    gateSnapshot: () => push(), onGateChange: listener => { notify = listener; },
    fetchImpl: async url => {
      if (String(url).endsWith('/status')) { heartbeats++; return Response.json({ instanceId: 'i1', alerts: [] }, { headers }); }
      if (!String(url).endsWith('/loss-breaker')) return Response.json({}, { status: 503, headers });
      if (mode === 'timeout') throw new Error('timeout');
      return Response.json({ code: 'x', message: 'x' }, { status: mode, headers });
    },
  });
  t.after(() => remote.shutdown());
  let done = false;
  await remote.loop({ stopped: () => done, pause: async () => { done = true; } });
  assert.equal(heartbeats, 1);
  await until(() => remote.gateStatus!() === 'uncontrolled');
  for (const next of [500, 404, 'timeout'] as const) {
    mode = next;
    notify(push());
    await until(() => remote.gateStatus!() === (next === 404 ? 'uncontrolled' : 'disconnected'));
  }
});
