// 独立 MEV Worker 与主平台远端控制面双平面集成测试（docs/mev.md）：
// HMAC-SHA256 + Nonce 防重放、LoadCredential 配置加载、主平台零私钥、远程策略/启停转发、
// L204 发送后断连（MevWorkerOutcomeUnknown）原号恢复、离线告警与恢复、协议不兼容拒绝写入、失联熔断。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { FACTORIES, KIND_V3, USDC, WETH } from '../src/mev/chain.ts';
import { addressOf } from '../src/mev/codec.ts';
import { createFakeChain } from '../src/mev/fake-chain.ts';
import { mevHttp, mevTradeRequests } from '../src/mev/http.ts';
import { DEFAULT_SETTINGS } from '../src/mev/risk.ts';
import { createExecutorServer, sessionCookieName } from '../src/http.ts';
import { registerModuleHttp } from '../src/module-routes.ts';
import { TRADE_REQUEST_STATUS_PATH, tradeRequestWritePath, type TradeRequestStatus } from '../src/trade-request.ts';
import { buildWorkerAuthHeaders, createWorkerAuthVerifier } from '../src/mev-worker/auth.ts';
import { loadWorkerFiles, parseWorkerConfig, resolveWorkerSecretsPath } from '../src/mev-worker/config.ts';
import { MEV_WORKER_HEADERS, MevWorkerOutcomeUnknown } from '../src/mev-worker/protocol.ts';
import { createMevWorkerServer } from '../src/mev-worker/server.ts';
import { parseMevConfig } from '../src/service/mev-config.ts';
import { openRemoteMev } from '../src/service/mev-remote.ts';
import { createHarness, SESSION } from './harness.ts';

const KEY = '0x4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318';
const OPERATOR = addressOf(KEY);
const EXECUTOR = '0x00000000000000000000000000000000004d4556';
const OWNER = '0x000000000000000000000000000000000000b0b0';
const TOKEN = 'worker_ctrl_token_0123456789abcdef_XYZ';
const LEAK_RE = /4c0883a6|worker_ctrl_token_0123456789abcdef_XYZ/i;

test('Worker HMAC-SHA256 鉴权：合法请求放行，篡改请求体、超时时钟偏斜、Nonce 重放全部拒绝', () => {
  let clock = 1_800_000_000_000;
  const verifier = createWorkerAuthVerifier({ token: TOKEN, now: () => clock });
  const body = Buffer.from(JSON.stringify({ ok: true }));
  const headers = buildWorkerAuthHeaders({
    token: TOKEN,
    method: 'POST',
    path: '/worker/v1/live/start',
    body,
    timestampMs: clock,
    nonce: 'nonce-1234567890',
  });
  assert.equal(verifier.verify({ method: 'POST', path: '/worker/v1/live/start', body, headers }).ok, true);
  // 同一 nonce 立即重放必须拒绝
  const replay = verifier.verify({ method: 'POST', path: '/worker/v1/live/start', body, headers });
  assert.equal(replay.ok, false);
  if (!replay.ok) assert.equal(replay.code, 'replayed_nonce');

  // 请求体篡改必须拒绝
  const headers2 = buildWorkerAuthHeaders({
    token: TOKEN,
    method: 'POST',
    path: '/worker/v1/live/start',
    body,
    timestampMs: clock,
    nonce: 'nonce-2345678901',
  });
  const tampered = verifier.verify({ method: 'POST', path: '/worker/v1/live/start', body: Buffer.from('{"ok":false}'), headers: headers2 });
  assert.equal(tampered.ok, false);
  if (!tampered.ok) assert.equal(tampered.code, 'bad_signature');

  // 时钟偏差 > 60 秒必须拒绝
  const headers3 = buildWorkerAuthHeaders({
    token: TOKEN,
    method: 'GET',
    path: '/worker/v1/status',
    body: Buffer.alloc(0),
    timestampMs: clock - 120_000,
    nonce: 'nonce-3456789012',
  });
  const skewed = verifier.verify({ method: 'GET', path: '/worker/v1/status', body: Buffer.alloc(0), headers: headers3 });
  assert.equal(skewed.ok, false);
  if (!skewed.ok) assert.equal(skewed.code, 'timestamp_skew');

  // 篡改 x-mev-trade-subject 头亦须验签失败
  const subjHeaders = buildWorkerAuthHeaders({
    token: TOKEN, method: 'POST', path: '/worker/v1/live/start', body,
    timestampMs: clock, nonce: 'nonce-subj-1234', tradeSubject: 'operator-a',
  });
  const subjTampered = verifier.verify({
    method: 'POST', path: '/worker/v1/live/start', body,
    headers: { ...subjHeaders, [MEV_WORKER_HEADERS.tradeSubject]: 'operator-b' },
  });
  assert.equal(subjTampered.ok, false);
  if (!subjTampered.ok) assert.equal(subjTampered.code, 'bad_signature');
});

test('Worker 配置与 LoadCredential 密钥加载：遵守 L211，拒绝私钥撞车与泄漏', t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-mev-worker-cfg-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cfgPath = join(dir, 'config.json');
  const credDir = join(dir, 'creds');
  writeFileSync(cfgPath, JSON.stringify({
    listen: '127.0.0.1:4735',
    dataDir: join(dir, 'data'),
    workerId: 'hetzner-reth-1',
    executor: EXECUTOR,
    owner: OWNER,
    rpcUrl: 'http://127.0.0.1:8545',
    ipcPath: '/var/lib/reth/reth.ipc',
  }));
  const secPath = join(dir, 'secrets.json');
  writeFileSync(secPath, JSON.stringify({ controlToken: TOKEN, privateKey: KEY }));

  const loaded = loadWorkerFiles(cfgPath, secPath);
  assert.equal(loaded.config.workerId, 'hetzner-reth-1');
  assert.equal(loaded.config.ipcPath, '/var/lib/reth/reth.ipc');
  assert.equal(loaded.secrets.controlToken, TOKEN);

  // systemd LoadCredential 目录解析
  const prevCred = process.env.CREDENTIALS_DIRECTORY;
  process.env.CREDENTIALS_DIRECTORY = credDir;
  try {
    assert.equal(resolveWorkerSecretsPath(), join(credDir, 'secrets'));
  } finally {
    if (prevCred === undefined) delete process.env.CREDENTIALS_DIRECTORY;
    else process.env.CREDENTIALS_DIRECTORY = prevCred;
  }

  assert.throws(() => parseWorkerConfig({ owner: OWNER }), /rpcUrl 与 ipcPath 至少需要配置一项/);
  writeFileSync(cfgPath, JSON.stringify({ owner: OPERATOR, rpcUrl: 'http://127.0.0.1:8545' }));
  assert.throws(() => loadWorkerFiles(cfgPath, secPath), /不能与 owner 或 executor 相同/);
});

function engineSnapshot(instanceId = 'i1', minNetUsd = 1) {
  return {
    mode: 'observe', head: { number: 10, ageSec: 1, baseFeeGwei: 2 }, settings: { ...DEFAULT_SETTINGS, minNetUsd },
    worker: { mode: 'remote', instanceId, status: 'online', stale: false, lastHeartbeatAt: Date.now(), error: null,
      mevShare: {}, mempool: {}, discovery: {} },
    today: { profits: [], observed: { count: 0, netUsd: 0 }, gasSpentEth: 0, bribeEth: 0, reservedEth: 0, budgetEth: 1, success: 0, reverted: 0 },
    verification: { ok: true, checkedAt: Date.now(), reason: null },
    directory: { pools: 0, usable: 0, cycles: 0 }, counters: { blocks: 0, candidates: 0, simulated: 0 }, totals: {},
    transactions: [], pools: [], tokens: [], opportunities: [], builders: [],
  };
}

test('心跳正常不能续期旧快照，持续失败告警且仅完整恢复后解除', async t => {
  let clock = 10_000, failure: '503' | 'malformed' | 'timeout' | null = null;
  const notices: string[] = [];
  let attempts = 0;
  let missing = 'today';
  const remote = openRemoteMev({
    config: { mode: 'remote', url: 'http://127.0.0.1:49991', workerId: 'w1' },
    secrets: { controlToken: TOKEN }, now: () => clock, log() {}, notify(key) {
      if (++attempts === 1) throw new Error('outbox unavailable');
      notices.push(key);
    },
    fetchImpl: async url => {
      const headers = { [MEV_WORKER_HEADERS.protocol]: '1' };
      if (String(url).endsWith('/status')) return Response.json({ instanceId: 'i1', alerts: [] }, { headers });
      assert.ok(String(url).endsWith('/state'));
      if (failure === '503') return Response.json({ message: '不可用' }, { status: 503, headers });
      if (failure === 'malformed') {
        const partial = engineSnapshot('i1', clock);
        if (missing === 'null-list-item') return Response.json({ ...partial, transactions: [null] }, { headers });
        if (missing === 'tx-hash') return Response.json({ ...partial, transactions: [{ status: 'sent' }] }, { headers });
        return new Response(JSON.stringify(partial, (k, v) => k === missing ? undefined : v), { headers });
      }
      if (failure === 'timeout') throw new Error('timeout');
      return Response.json(engineSnapshot('i1', clock), { headers });
    },
  });
  t.after(() => remote.shutdown());
  const read = () => remote.views.state() as { worker: { lastHeartbeatAt: number; status: string; stale: boolean; error: string | null }; settings: { minNetUsd: number } };
  const poll = async () => {
    let done = false;
    await remote.loop({ stopped: () => done, pause: async () => { done = true; } });
  };
  await poll();
  assert.equal(read().worker.stale, false);
  failure = '503';
  await poll();
  clock += 16_000;
  failure = 'malformed';
  await poll();
  assert.equal(read().worker.lastHeartbeatAt, clock);
  assert.equal(read().worker.stale, true);
  assert.equal(read().worker.status, 'degraded');
  assert.match(read().worker.error ?? '', /完整状态/);
  assert.equal(read().settings.minNetUsd, 10_000);
  for (missing of ['verification', 'transactions', 'instanceId', 'settings', 'builderEndpoints', 'baseFeeGwei', 'null-list-item', 'tx-hash']) {
    await poll();
    assert.equal(read().worker.stale, true, missing);
    assert.equal(read().settings.minNetUsd, 10_000);
  }
  await assert.rejects(() => remote.views.start({ confirm: OPERATOR }), { code: 'mev_worker_offline' });
  clock += 15_000;
  failure = 'timeout';
  await poll();
  assert.deepEqual(notices, [], '通知入队失败不能当作已发送');
  await poll();
  await poll();
  assert.deepEqual(notices, ['mev:state-failed:10000']);
  failure = null;
  await poll();
  assert.equal(read().worker.stale, false);
  assert.equal(read().worker.error, null);
  assert.equal(read().settings.minNetUsd, clock);
  assert.deepEqual(notices, ['mev:state-failed:10000', 'mev:state-online:41000']);
});

test('心跳早于完整快照过期，页面失联与后端实盘启动同步拦截', async t => {
  let clock = 1_000, done = false, starts = 0;
  const remote = openRemoteMev({
    config: { mode: 'remote', url: 'http://127.0.0.1:49991', workerId: 'w1' },
    secrets: { controlToken: TOKEN }, log() {}, notify() {}, now: () => clock,
    fetchImpl: async url => {
      const headers = { [MEV_WORKER_HEADERS.protocol]: '1' };
      if (String(url).endsWith('/status')) return Response.json({ instanceId: 'i1', alerts: [] }, { headers });
      if (String(url).endsWith('/live/start')) starts++;
      clock += 5_000;
      return Response.json(engineSnapshot(), { headers });
    },
  });
  t.after(() => remote.shutdown());
  await remote.loop({ stopped: () => done, pause: async () => { done = true; } });
  clock += 11_000;
  const { worker } = remote.views.state() as { worker: { status: string; stale: boolean } };
  assert.equal(worker.status, 'offline');
  assert.equal(worker.stale, false);
  await assert.rejects(remote.views.start({ confirm: OPERATOR }), { code: 'mev_worker_offline' });
  assert.equal(starts, 0);
});

test('重启后不能借前一实例的快照启动，准备中和跨实例应答也不得放行', async t => {
  let instanceId = 'first', snapshot = 'first', setupOnly = false, starts = 0;
  const remote = openRemoteMev({
    config: { mode: 'remote', url: 'http://127.0.0.1:49991', workerId: 'w1' },
    secrets: { controlToken: TOKEN }, log() {}, notify() {},
    fetchImpl: async url => {
      const headers = { [MEV_WORKER_HEADERS.protocol]: '1' };
      if (String(url).endsWith('/status')) return Response.json({ instanceId, alerts: [] }, { headers });
      if (String(url).endsWith('/live/start')) { starts++; return Response.json({}, { headers }); }
      if (!snapshot) throw new Error('读取中断');
      return Response.json(setupOnly ? { setup: { stage: 'wallet', error: null } }
        : engineSnapshot(snapshot), { headers });
    },
  });
  t.after(() => remote.shutdown());
  const poll = async () => {
    let done = false;
    await remote.loop({ stopped: () => done, pause: async () => { done = true; } });
  };
  const read = () => remote.views.state() as { mode?: string; setup: { error: string | null } };
  await poll();
  assert.equal(read().mode, 'observe');
  instanceId = 'second';
  await poll();
  assert.equal(read().mode, undefined);
  await assert.rejects(remote.views.start({ confirm: OPERATOR }), { code: 'mev_worker_offline' });
  snapshot = instanceId;
  setupOnly = true;
  await poll();
  assert.equal(read().setup.error, null);
  await assert.rejects(remote.views.start({ confirm: OPERATOR }), { code: 'mev_worker_offline' });
  snapshot = '';
  await poll();
  assert.match(read().setup.error ?? '', /完整状态/);
  assert.equal(starts, 0);
  snapshot = instanceId;
  setupOnly = false;
  await poll();
  await remote.views.start({ confirm: OPERATOR });
  assert.equal(starts, 1);
});

test('双平面端到端：独立 Worker 持私钥运行，主平台零私钥观察/调度/L204 原号查证/断连恢复/离线告警', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-mev-dual-'));
  let clock = Date.UTC(2026, 11, 1, 12);
  const now = () => clock;
  const [uniswap] = FACTORIES.filter(f => f.kind === KIND_V3);
  const [token0, token1] = WETH < USDC ? [WETH, USDC] : [USDC, WETH];
  const chain = createFakeChain({
    executor: EXECUTOR, owner: OWNER, operator: OPERATOR, now, profit: () => null,
    tokens: [{ address: WETH, symbol: 'WETH', decimals: 18 }, { address: USDC, symbol: 'USDC', decimals: 6 }],
    pools: [{ address: '0x00000000000000000000000000000000feed0001', factory: uniswap!, token0, token1, tier: 500n, fee: 500n, price: token0 === WETH ? 3400e-12 : 1e12 / 3400, depth: 1e15 }],
  });

  const worker = createMevWorkerServer({
    config: {
      listenHost: '127.0.0.1',
      listenPort: 0,
      dataDir: join(dir, 'worker-data'),
      workerId: 'node-eth-1',
      executor: EXECUTOR,
      owner: OWNER,
      rpcUrl: 'http://127.0.0.1:8545',
      pollMs: 25,
    },
    secrets: { controlToken: TOKEN, privateKey: KEY },
    mevOptions: { fetchImpl: chain.fetchImpl, now, pollMs: 25 },
    now,
    log() {},
  });
  const bound = await worker.start();

  // 等待 Worker 引擎完成首轮链上核对
  for (let i = 0; i < 200; i++) {
    const st = worker.manager.views.state() as { verification?: { ok: boolean }; head?: unknown };
    if (st.verification?.ok && st.head) break;
    await pause(20);
  }

  let dropNextStartReply = false;
  const startAlerts: string[] = [];
  let rejectEnqueue = true, loseAck = true, ackedStart = false;
  let blockAllWorker = false;
  let blockedHeartbeats = 0;
  const notices: { key: string; text: string }[] = [];
  const remote = openRemoteMev({
    config: { mode: 'remote', url: `http://127.0.0.1:${bound.port}`, workerId: 'node-eth-1' },
    secrets: { controlToken: TOKEN },
    now,
    pollMs: 30,
    fetchImpl: async (url, init) => {
      if (blockAllWorker) {
        if (String(url).endsWith('/worker/v1/status')) blockedHeartbeats++;
        throw new TypeError('connect ECONNREFUSED');
      }
      const ack = String(url).endsWith('/worker/v1/alerts/ack') && startAlerts.length > 0
        && (JSON.parse(String(init?.body)) as { ids: string[] }).ids.includes(startAlerts[0]!);
      if (ack && loseAck) {
        loseAck = false;
        throw new TypeError('模拟确认请求丢失');
      }
      const res = await fetch(url, init);
      if (ack && res.ok) ackedStart = true;
      if (String(url).endsWith('/worker/v1/status')) {
        const { alerts } = await res.clone().json() as { alerts: { key: string; id: string }[] };
        const start = alerts.find(a => a.key.startsWith('mev:start:'));
        if (start) {
          startAlerts.push(start.id);
          if (startAlerts.length === 1) {
            await res.arrayBuffer();
            throw new TypeError('模拟告警响应丢失');
          }
        }
      }
      if (dropNextStartReply && String(url).endsWith('/worker/v1/live/start')) {
        dropNextStartReply = false;
        // 模拟 Worker 已落盘受理但回包途中网络断开（L204）
        await res.arrayBuffer();
        throw new TypeError('socket hang up after write');
      }
      return res;
    },
    log() {},
    notify(key, text) {
      if (key.startsWith('mev:start:') && rejectEnqueue) {
        rejectEnqueue = false;
        throw new Error('模拟通知入队事务失败');
      }
      notices.push({ key, text });
    },
  });
  let loopStop = false;
  let processedFailures = 0;
  const loopDone = remote.loop({ stopped: () => loopStop, pause: ms => {
    // loop 在 pollOnce 的失败处理和通知入队完成后才调用 pause。
    processedFailures = blockedHeartbeats;
    return pause(Math.min(ms, 20));
  } });

  const until = async (check: () => boolean, label: string) => {
    for (let i = 0; i < 200; i++) {
      if (check()) return;
      await pause(20);
    }
    throw new Error(`等待超时：${label}`);
  };
  await until(() => (remote.views.state() as { worker?: { status: string } }).worker?.status === 'online', '远端 Worker 上线');
  assert.deepEqual((remote.views.state() as { dailyLoss?: unknown }).dailyLoss,
    { dayStartMs: Date.UTC(2026, 10, 30, 16), netUsd: 0, complete: true, note: null }, '当日净额随 Worker 快照原样透传');

  // 挂载到主平台 HTTP 服务验证路由、脱敏、remote_managed 409 与 L204
  const harness = createHarness();
  const server = createExecutorServer({
    executor: harness.ex,
    accessToken: 'remote-mev-test',
    session: SESSION,
    moduleHttp: registerModuleHttp([mevHttp(remote.views)]),
    tradeRequests: { mev: mevTradeRequests(remote.views) },
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections?.(); });
    harness.dispose();
    loopStop = true;
    remote.shutdown();
    await loopDone;
    await worker.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  const port = (server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;
  const headers = { cookie: `${sessionCookieName(port)}=${SESSION}`, 'content-type': 'application/json', 'x-pa-executor': '1' };
  const get = (path: string) => fetch(base + path, { headers: { cookie: headers.cookie } });
  const post = (path: string, body: unknown) => fetch(base + path, { method: 'POST', headers, body: JSON.stringify(body) });

  const stateRes = await get('/api/mev/state');
  assert.equal(stateRes.status, 200);
  const stateText = await stateRes.text();
  assert.ok(!LEAK_RE.test(stateText), '主平台视图严禁泄漏私钥或控制令牌');
  const state = JSON.parse(stateText) as {
    mode: string; operator: string; setup: { remote?: boolean; managed: boolean };
    worker: { mode: string; status: string; workerId: string; urlHost: string };
  };
  assert.equal(state.mode, 'observe');
  assert.equal(state.operator, OPERATOR);
  assert.equal(state.setup.remote, true);
  assert.equal(state.setup.managed, true);
  assert.deepEqual([state.worker.mode, state.worker.status, state.worker.workerId, state.worker.urlHost], ['remote', 'online', 'node-eth-1', '127.0.0.1']);

  // 远端托管模式拒绝主平台录入/重置/改节点，守住主平台零私钥边界
  for (const route of ['/api/mev/setup', '/api/mev/setup/reset', '/api/mev/setup/rpc']) {
    const r = await post(route, {});
    assert.equal(r.status, 409, route);
    assert.equal(((await r.json()) as { code: string }).code, 'remote_managed');
  }

  // 远程更新策略参数并生效到 Worker
  const nextSettings = { ...DEFAULT_SETTINGS, minNetUsd: 7.5, maxControlDisconnectSec: 60 };
  const setRes = await post('/api/mev/settings', { settings: nextSettings });
  assert.equal(setRes.status, 200);
  await until(() => (remote.views.state() as { settings?: { minNetUsd: number } }).settings?.minNetUsd === 7.5, '参数同步');

  // L204 发送后断连：主平台抛出 MevWorkerOutcomeUnknown（非伪造拒绝），并可用原 requestId 查回已受理回执
  const startId = randomUUID();
  dropNextStartReply = true;
  await assert.rejects(
    () => remote.views.start({ confirm: OPERATOR, requestId: startId }, 'operator-a'),
    err => err instanceof MevWorkerOutcomeUnknown && err.requestId === startId,
  );
  const proof = await remote.views.tradeRequestStatus!('live-start', startId, 'operator-a');
  assert.equal(proof.state, 'accepted');
  await until(() => (remote.views.state() as { mode?: string }).mode === 'live', 'Worker 已进入实盘');
  await until(() => ackedStart, '状态响应丢失、入队失败、确认丢失后最终收到确认');
  assert.equal(startAlerts.length, 4);
  assert.equal(new Set(startAlerts).size, 1, '重放必须保留同一事件 ID');
  assert.equal(notices.filter(n => n.key.startsWith('mev:start:')).length, 1);

  // 经 HTTP v1 接口停止实盘并验证状态查询端点
  const liveSession = (remote.views.state() as { liveSession?: string }).liveSession!;
  const stopId = randomUUID();
  const stopRes = await fetch(base + tradeRequestWritePath('/api/mev/live/stop'), {
    method: 'POST', headers, body: JSON.stringify({ requestId: stopId, liveSession }),
  });
  assert.equal(stopRes.status, 200);
  const statusQuery = await (await fetch(base + TRADE_REQUEST_STATUS_PATH + '?' + new URLSearchParams({
    domain: 'mev', operation: 'live-stop', requestId: stopId,
  }), { headers })).json() as TradeRequestStatus;
  assert.equal(statusQuery.state, 'accepted');
  assert.equal(startAlerts.length, 4, '已确认事件不再重放');

  // 旧心跳可能仍在回程。串行轮询实际发出下一次被拒的心跳后，才能推进两端共享的模拟时钟。
  const waitForFailedPoll = async () => {
    const before = blockedHeartbeats;
    await until(() => processedFailures > before, '下一轮心跳失败处理完成');
  };
  blockAllWorker = true;
  await waitForFailedPoll();
  clock += 16_000;
  await waitForFailedPoll();
  await until(() => {
    const w = (remote.views.state() as { worker?: { status: string; error: string | null } }).worker;
    return w?.status === 'offline' && Boolean(w.error?.includes('不可达'));
  }, '首次轮询失败并判定离线');
  assert.ok(!notices.some(n => n.text.includes('失联')), '失联尚未满 30 秒不能提前告警');
  clock += 35_000;
  await until(() => notices.some(n => n.text.includes('失联')), '推送远端失联告警');
  await assert.rejects(() => remote.views.start({ confirm: OPERATOR }), { code: 'mev_worker_offline' });

  blockAllWorker = false;
  clock += 5_000;
  await until(() => (remote.views.state() as { worker?: { status: string } }).worker?.status === 'online', '恢复上线');
  assert.ok(notices.some(n => n.text.includes('已恢复')), '应推送远端恢复告警');

  // 失联期间只推进了时钟，控制面恢复后仍须等 Worker 核对新块才能再次启动。
  assert.equal((remote.views.state() as { lagging: boolean }).lagging, true);
  chain.advance();
  await until(() => (remote.views.state() as { lagging: boolean }).lagging === false, 'Worker 核对新块和账户');

  // 验证 Worker 侧失联熔断（maxControlDisconnectSec = 60s）：开启实盘后停止主控心跳，超时后 Worker 自动停实盘
  const latestView = remote.views.state() as { fault: string | null; haltReason: string | null };
  await remote.views.start({ confirm: OPERATOR, fault: latestView.fault, haltReason: latestView.haltReason }, 'operator-a');
  assert.equal(worker.manager.engine()?.isLive(), true);
  blockAllWorker = true;
  await waitForFailedPoll();
  clock += 65_000;
  chain.advance(1);
  await worker.manager.engine()!.tick();
  assert.equal(worker.manager.engine()?.isLive(), false, '超过 maxControlDisconnectSec 无主控心跳应自动停实盘');
  assert.match(worker.manager.engine()?.views.state().haltReason ?? '', /失联超过 60 秒|死手开关/);
});

test('远端 Worker 协议版本不兼容：标为 incompatible 并拒绝写操作', async t => {
  const srv = createServer((_req, res) => {
    res.writeHead(200, {
      'content-type': 'application/json',
      [MEV_WORKER_HEADERS.protocol]: '99',
    });
    res.end(JSON.stringify({
      protocolVersion: 99,
      instanceId: 'future-1',
      workerId: 'future-node',
      checkedAt: Date.now(),
      ready: true,
      mode: 'observe',
      operator: OPERATOR,
      owner: OWNER,
      executor: EXECUTOR,
      headBlock: 22_000_000,
      rpcError: null,
      alerts: [],
    }));
  });
  await new Promise<void>(resolve => srv.listen(0, '127.0.0.1', resolve));
  const port = (srv.address() as { port: number }).port;

  const remote = openRemoteMev({
    config: { mode: 'remote', url: `http://127.0.0.1:${port}`, workerId: 'future-node' },
    secrets: { controlToken: TOKEN },
    pollMs: 25,
    log() {},
    notify() {},
  });
  let stopped = false;
  const done = remote.loop({ stopped: () => stopped, pause: ms => pause(Math.min(ms, 20)) });
  t.after(async () => {
    stopped = true;
    remote.shutdown();
    await done;
    await new Promise<void>(resolve => { srv.close(() => resolve()); srv.closeAllConnections?.(); });
  });
  for (let i = 0; i < 100; i++) {
    if ((remote.views.state() as { worker?: { status: string } }).worker?.status === 'incompatible') break;
    await pause(20);
  }
  assert.equal((remote.views.state() as { worker?: { status: string } }).worker?.status, 'incompatible');
  await assert.rejects(() => remote.views.start({ confirm: OPERATOR }), { code: 'mev_worker_incompatible' });
});

test('Worker 未配 executor 不落盘私钥，远端 URL 拒绝路径前缀，反代 502 转 OutcomeUnknown 且 L089 迟到轮询不覆盖写后状态', async t => {
  assert.throws(() => parseMevConfig({ mode: 'remote', url: 'https://100.64.0.9:4735/api/prefix' }), /纯净源站/);
  assert.throws(() => parseMevConfig({ mode: 'remote', url: 'https://100.64.0.9:4735?k=1' }), /纯净源站/);

  const pendingDir = mkdtempSync(join(tmpdir(), 'tp-mev-worker-noexec-'));
  const pendingWorker = createMevWorkerServer({
    config: { listenHost: '127.0.0.1', listenPort: 0, dataDir: pendingDir, workerId: 'no-exec', owner: OWNER, rpcUrl: 'http://127.0.0.1:8545' },
    secrets: { controlToken: TOKEN, privateKey: KEY },
    mevOptions: { fetchImpl: async () => Response.json({ jsonrpc: '2.0', id: 1, result: '0x0' }), pollMs: 60_000 },
    log() {},
  });
  const boundPending = await pendingWorker.start();
  assert.equal(existsSync(join(pendingDir, 'mev-wallet.json')), false, 'Worker 未配 executor 时绝不落盘 mev-wallet.json 私钥');
  // 畸形 URL 编码的 trade-request 路径返回 400 且不崩溃 Worker
  const badPathHeaders = buildWorkerAuthHeaders({ token: TOKEN, method: 'GET', path: '/worker/v1/trade-requests/%E0%A4%A/req-1', body: '', timestampMs: Date.now(), nonce: 'nonce-bad-enc-1', tradeSubject: 'op-1' });
  const badEncRes = await fetch(`http://127.0.0.1:${boundPending.port}/worker/v1/trade-requests/%E0%A4%A/req-1`, { headers: badPathHeaders });
  assert.equal(badEncRes.status, 400);
  assert.equal((await fetch(`http://127.0.0.1:${boundPending.port}/healthz`)).status, 200);
  await pendingWorker.stop();
  rmSync(pendingDir, { recursive: true, force: true });

  // L089 迟到轮询不覆盖写后状态 + 反代 502 无协议头转 MevWorkerOutcomeUnknown
  let stateMinNet = 3;
  let releaseSlowPoll: (() => void) | null = null;
  let slowPollArmed = true;
  let proxy502 = false;
  const srv = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'POST' && proxy502) {
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ message: 'Bad Gateway' }));
      return;
    }
    const headers = { 'content-type': 'application/json', [MEV_WORKER_HEADERS.protocol]: '1' };
    if (url.pathname === '/worker/v1/status') {
      res.writeHead(200, headers);
      res.end(JSON.stringify({ protocolVersion: 1, instanceId: 'i1', workerId: 'w1', checkedAt: Date.now(), ready: true, mode: 'observe', operator: OPERATOR, owner: OWNER, executor: EXECUTOR, headBlock: 100, rpcError: null, alerts: [] }));
      return;
    }
    if (url.pathname === '/worker/v1/state') {
      const snap = stateMinNet;
      if (slowPollArmed) {
        slowPollArmed = false;
        new Promise<void>(r => { releaseSlowPoll = r; }).then(() => {
          if (!res.destroyed) {
            res.writeHead(200, headers);
            res.end(JSON.stringify(engineSnapshot('i1', snap)));
          }
        });
        return;
      }
      res.writeHead(200, headers);
      res.end(JSON.stringify(engineSnapshot('i1', snap)));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/worker/v1/settings') {
      stateMinNet = 12;
      res.writeHead(200, headers);
      res.end(JSON.stringify({ settings: { minNetUsd: 12 } }));
      return;
    }
    res.writeHead(404, headers);
    res.end(JSON.stringify({ code: 'not_found', message: 'not_found' }));
  });
  await new Promise<void>(r => srv.listen(0, '127.0.0.1', r));
  const port = (srv.address() as { port: number }).port;
  const remote = openRemoteMev({
    config: { mode: 'remote', url: `http://127.0.0.1:${port}`, workerId: 'w1' },
    secrets: { controlToken: TOKEN },
    pollMs: 60_000,
    log() {},
    notify() {},
  });
  let stopped = false;
  const loop = remote.loop({ stopped: () => stopped, pause: () => pause(1_000) });
  t.after(async () => {
    stopped = true;
    releaseSlowPoll?.();
    remote.shutdown();
    await new Promise<void>(r => { srv.close(() => r()); srv.closeAllConnections?.(); });
    await loop.catch(() => undefined);
  });

  for (let i = 0; i < 100 && !releaseSlowPoll; i++) await pause(15);
  assert.ok(releaseSlowPoll, '慢轮询已挂起');
  await remote.views.settings({ settings: { minNetUsd: 12 } });
  assert.equal((remote.views.state() as { settings?: { minNetUsd: number } }).settings?.minNetUsd, 12);
  (releaseSlowPoll as () => void)();
  await pause(40);
  assert.equal((remote.views.state() as { settings?: { minNetUsd: number } }).settings?.minNetUsd, 12, 'L089：迟到旧轮询不得覆盖写后最新状态');

  proxy502 = true;
  const reqId = randomUUID();
  await assert.rejects(
    async () => { await remote.views.stop({ requestId: reqId, liveSession: randomUUID() }, 'op-1'); },
    (err: unknown) => err instanceof MevWorkerOutcomeUnknown && err.requestId === reqId,
  );
});

test('P1-8 Worker 写接口带 requestId 强制校验非空 subject；无 requestId 传旧 liveSession 返回 409 stale', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-mev-worker-p18-'));
  let clock = Date.UTC(2026, 11, 1, 12);
  const now = () => clock;
  const chain = createFakeChain({
    executor: EXECUTOR, owner: OWNER, operator: OPERATOR, now, profit: () => null,
    tokens: [{ address: WETH, symbol: 'WETH', decimals: 18 }, { address: USDC, symbol: 'USDC', decimals: 6 }],
    pools: [],
  });
  const worker = createMevWorkerServer({
    config: { listenHost: '127.0.0.1', listenPort: 0, dataDir: dir, workerId: 'p18-node', executor: EXECUTOR, owner: OWNER, rpcUrl: 'http://127.0.0.1:8545', pollMs: 25 },
    secrets: { controlToken: TOKEN, privateKey: KEY },
    mevOptions: { fetchImpl: chain.fetchImpl, now, pollMs: 25 },
    now,
    log() {},
  });
  const bound = await worker.start();
  t.after(async () => { await worker.stop(); rmSync(dir, { recursive: true, force: true }); });
  for (let i = 0; i < 200; i++) {
    const st = worker.manager.views.state() as { verification?: { ok: boolean }; head?: unknown };
    if (st.verification?.ok && st.head) break;
    await pause(20);
  }

  let nonceSeq = 0;
  const signedPost = async (path: string, bodyObj: unknown, tradeSubject?: string) => {
    const body = JSON.stringify(bodyObj);
    const headers = buildWorkerAuthHeaders({
      token: TOKEN, method: 'POST', path, body, timestampMs: clock,
      nonce: `p18-nonce-${++nonceSeq}-${randomUUID().slice(0, 8)}`,
      ...(tradeSubject ? { tradeSubject } : {}),
    });
    return fetch(`http://127.0.0.1:${bound.port}${path}`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body,
    });
  };

  // 1) 开启实盘后，直调 /worker/v1/live/stop 携带 requestId 但省略 x-mev-trade-subject：必须 400 invalid_request 且不误停实盘
  const startRes = await signedPost('/worker/v1/live/start', { confirm: OPERATOR }, 'op-1');
  assert.equal(startRes.status, 200);
  const liveSession = (worker.manager.views.state() as { liveSession?: string }).liveSession!;
  assert.ok(liveSession);

  const missingSubjStop = await signedPost('/worker/v1/live/stop', { requestId: randomUUID(), liveSession });
  assert.equal(missingSubjStop.status, 400);
  assert.equal(((await missingSubjStop.json()) as { code: string }).code, 'invalid_request');
  assert.equal(worker.manager.engine()?.isLive(), true, '缺 subject 拒绝后不得停掉实盘');

  const missingSubjStart = await signedPost('/worker/v1/live/start', { requestId: randomUUID(), confirm: OPERATOR });
  assert.equal(missingSubjStart.status, 400);
  assert.equal(((await missingSubjStart.json()) as { code: string }).code, 'invalid_request');

  const missingSubjDeploy = await signedPost('/worker/v1/setup/deploy', { requestId: randomUUID(), confirm: OPERATOR });
  assert.equal(missingSubjDeploy.status, 400);
  assert.equal(((await missingSubjDeploy.json()) as { code: string }).code, 'invalid_request');

  // 2) 不带 requestId 传入过期 liveSession：必须 409 stale 且实盘继续运行
  const staleStop = await signedPost('/worker/v1/live/stop', { liveSession: randomUUID() });
  assert.equal(staleStop.status, 409);
  assert.equal(((await staleStop.json()) as { code: string }).code, 'stale');
  assert.equal(worker.manager.engine()?.isLive(), true);

  // 传入当前 liveSession 成功停止
  const okStop = await signedPost('/worker/v1/live/stop', { liveSession });
  assert.equal(okStop.status, 200);
  assert.equal(worker.manager.engine()?.isLive(), false);
});
