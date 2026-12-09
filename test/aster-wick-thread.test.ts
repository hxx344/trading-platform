// Aster wick engine on a worker thread (docs/aster-wick.md section 18): protocol, mirror, numbered writes, crash
// cleanup and manager wiring. Uses fake engines and stub venues only; nothing reaches a real exchange.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import { AsterClient, RequestBudget, type AsterCredentials } from '../src/live/aster-client.ts';
import { addressOf } from '../src/aster/eip712.ts';
import type { EngineAsterApi } from '../src/aster-wick/engine.ts';
import { wickSessionHash } from '../src/aster-wick/engine.ts';
import { openWickLedgerReader, openWickStore } from '../src/aster-wick/store.ts';
import { WorkerRequestBudget, runWickWorker, type WickWorkerBuild } from '../src/aster-wick/worker-main.ts';
import { WICK_WORKER_BUDGET, WICK_WORKER_EXIT_INVALID, WICK_WORKER_KIND, type WickWorkerData } from '../src/aster-wick/worker-protocol.ts';
import { accountKey, ContractError, type AccountBinding } from '../src/contracts.ts';
import type { RunContext } from '../src/executor-module.ts';
import { openAsterWick } from '../src/service/aster-wick.ts';
import { WickEngineThread, wickWorkerOptions, type SpawnWickWorker, type WickWorkerLike } from '../src/service/aster-wick-thread.ts';
import { fakeBuild, type FakeEngineHandle, type FakeEngineOptions } from './fixtures/wick-fake-engine.ts';

const KEY = '0x0000000000000000000000000000000000000000000000000000000000000044';
const ASTER: AsterCredentials = { user: '0xdddddddddddddddddddddddddddddddddddddddd', signer: addressOf(KEY), privateKey: KEY };
const BINDING: AccountBinding = { venue: 'binance', environment: 'mainnet', accountId: '20001234', accountMode: 'portfolio-margin', credentialVersion: 1 };
const ACCOUNT = { asterUser: ASTER.user, binanceSource: 'dedicated' as const, binanceAccountId: BINDING.accountId };

const tempDir = () => mkdtempSync(join(tmpdir(), 'tp-wick-thread-'));
const cleanDir = (dir: string) => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } };
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(check: () => boolean, label = '条件', timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`等待超时：${label}`);
    await sleep(10);
  }
}

function workerData(dir: string): WickWorkerData {
  return {
    kind: WICK_WORKER_KIND, dataDir: dir, asterAccountName: 'wick-1', aster: ASTER, binanceSource: 'dedicated', binanceBinding: BINDING,
    binanceCredentials: { apiKey: 'k', apiSecret: 's' }, managed: true, credentialsFingerprint: null, allowAutoResume: true,
    signerConcurrency: 4,
  };
}

/** A worker bridge that runs runWickWorker on this thread; messages still cross by structured clone. */
function inThread(build: WickWorkerBuild) {
  const spawned: { data: WickWorkerData; crash(message?: string): void; worker: WickWorkerLike }[] = [];
  const spawn: SpawnWickWorker = data => {
    const toMain = new EventEmitter(), toWorker = new EventEmitter();
    let dead = false;
    const deliver = (target: EventEmitter, message: unknown) => {
      const copy = structuredClone(message);
      setImmediate(() => { if (!dead) target.emit('message', copy); });
    };
    const worker: WickWorkerLike = {
      postMessage: message => { if (!dead) deliver(toWorker, message); },
      on: ((event: string, listener: (...args: unknown[]) => void) => { toMain.on(event, listener); return worker; }) as WickWorkerLike['on'],
      terminate: async () => {
        if (!dead) {
          dead = true;
          toWorker.emit('message', { type: 'stop' });
          setImmediate(() => toMain.emit('exit', 1));
        }
        return 1;
      },
    };
    const port = {
      postMessage: (message: unknown) => { if (!dead) deliver(toMain, message); },
      on: (event: string, listener: (message: unknown) => void) => { toWorker.on(event, listener); return port; },
    };
    void runWickWorker(port, data, build).then(code => setImmediate(() => {
      if (dead) return;
      dead = true;
      toMain.emit('exit', code);
    }));
    spawned.push({
      data, worker,
      crash: (message = 'worker crashed') => {
        dead = true;
        toWorker.emit('message', { type: 'stop' }); // let the in-thread engine wind down; its messages are dropped
        toMain.emit('error', new Error(message));
        toMain.emit('exit', 1);
      },
    });
    return worker;
  };
  return { spawn, spawned };
}

function runContext() {
  let stopped = false;
  const waiters = new Set<() => void>();
  const ctx: RunContext = {
    stopped: () => stopped,
    notReady: () => null,
    pause: ms => new Promise<void>(resolve => {
      if (stopped) { resolve(); return; }
      const done = () => { waiters.delete(done); clearTimeout(timer); resolve(); };
      const timer = setTimeout(done, ms);
      waiters.add(done);
    }),
  };
  return { ctx, stop: () => { stopped = true; for (const fn of [...waiters]) fn(); } };
}

// ---- worker loop and bridge, on this thread ---------------------------------------------------------------------

test('工作线程协议：就绪后转发读写，写命令应答前先推镜像，停止后排空并以 0 退出', async () => {
  const dir = tempDir();
  let built: FakeEngineHandle | null = null;
  const { spawn } = inThread(fakeBuild({ quoteSymbols: ['AAAUSDT'] }, handle => { built = handle; }));
  const logs: string[] = [];
  const thread = new WickEngineThread(spawn(workerData(dir)), { log: line => logs.push(line), notify: () => undefined });
  try {
    assert.equal(await thread.ready, true);
    assert.equal(thread.mirror?.state.status, 'stopped');
    assert.deepEqual(thread.mirror?.busySymbols, ['AAAUSDT']);
    assert.deepEqual(await thread.read('universe', []), { active: [], activeQuotes: [], at: 1 });
    const started = await thread.write('start', [{ requestId: 'req-1', mode: 'shadow' }, 'sess-1']) as { status: string };
    assert.equal(started.status, 'shadow');
    assert.equal(thread.mirror?.state.status, 'shadow', '镜像在应答之前已更新');
    assert.deepEqual(built!.calls, ['universe', 'start:req-1:sess-1']);
    await assert.rejects(thread.write('saveConfig', [{}, 'sess-1']), (error: unknown) =>
      error instanceof ContractError && error.status === 409 && error.code === 'revision_conflict');
    const refused = await thread.tryBeginDeactivate();
    assert.equal(refused.ok, false, '运行中拒绝停用');
    thread.stop();
    const exit = await thread.waitExit(5_000);
    assert.deepEqual({ code: exit.code, controlled: exit.controlled, failed: exit.failedMessage }, { code: 0, controlled: true, failed: null });
    assert.equal(built!.drains(), 1);
    await assert.rejects(thread.read('universe', []), (error: unknown) => error instanceof ContractError && error.status === 503);
  } finally {
    cleanDir(dir);
  }
});

test('工作线程协议：初始化失败报原因并以 3 退出；停止中的初始化失败不算失败', async () => {
  const dir = tempDir();
  try {
    const failing = inThread(fakeBuild({ initialize: async () => { throw new ContractError(409, 'unsettled', '本地账本归属不符'); } }));
    const thread = new WickEngineThread(failing.spawn(workerData(dir)), { log: () => undefined, notify: () => undefined });
    assert.equal(await thread.ready, false);
    const exit = await thread.exited;
    assert.equal(exit.code, 3);
    assert.equal(exit.controlled, true);
    assert.match(exit.failedMessage ?? '', /本地账本归属不符/);

    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const slow = inThread(fakeBuild({ initialize: async signal => { await gate; if (signal.aborted) throw new Error('aborted'); } }));
    const stopping = new WickEngineThread(slow.spawn(workerData(dir)), { log: () => undefined, notify: () => undefined });
    await assert.rejects(stopping.write('start', [{ requestId: 'r', mode: 'shadow' }, 's']), (error: unknown) =>
      error instanceof ContractError && error.status === 503, '就绪前的写命令被工作线程拒绝');
    stopping.stop();
    release();
    const stoppedExit = await stopping.exited;
    assert.deepEqual({ code: stoppedExit.code, controlled: stoppedExit.controlled, failed: stoppedExit.failedMessage }, { code: 0, controlled: true, failed: null });
  } finally {
    cleanDir(dir);
  }
});

test('线程桥：读超时 503、写超时与线程消失都报结果未知、停用无应答算拒绝、超时强制结束算失控', async () => {
  const toMain = new EventEmitter();
  const posted: unknown[] = [];
  let terminated = 0;
  const worker: WickWorkerLike = {
    postMessage: message => { posted.push(message); },
    on: ((event: string, listener: (...args: unknown[]) => void) => { toMain.on(event, listener); return worker; }) as WickWorkerLike['on'],
    terminate: async () => { terminated++; setImmediate(() => toMain.emit('exit', 0)); return 0; },
  };
  const notices: string[] = [];
  const thread = new WickEngineThread(worker, { log: () => undefined, notify: (category, text) => notices.push(`${category}:${text}`) },
    { readTimeoutMs: 30, writeTimeoutMs: 40, controlTimeoutMs: 30 });
  toMain.emit('message', { type: 'notify', category: 'other', text: '不合法的类别被丢弃' });
  toMain.emit('message', { type: 'notify', category: 'aster-wick-fault', text: '告警转交' });
  toMain.emit('message', { type: 'reply', id: 999, ok: true, value: 1 }); // nobody waits for it
  assert.deepEqual(notices, ['aster-wick-fault:告警转交']);

  await assert.rejects(thread.read('universe', []), (error: unknown) => error instanceof ContractError && error.status === 503 && error.code === 'unavailable');
  await assert.rejects(thread.write('start', [{}, 's']), (error: unknown) => error instanceof ContractError && error.status === 503 && error.code === 'result_unknown');
  assert.deepEqual(await thread.tryBeginDeactivate(), { ok: false, reasons: ['Aster 接针工作线程未及时应答，请稍后重试'] });

  const pendingWrite = thread.write('stop', [{}, 's']);
  thread.stop();
  thread.stop();
  assert.equal(posted.filter(message => (message as { type: string }).type === 'stop').length, 1, '停止只发一次');
  const exit = await thread.waitExit(20);
  assert.equal(terminated, 1);
  assert.equal(exit.terminated, true);
  assert.equal(exit.controlled, false, '强制结束即使退出码为 0 也算失控');
  await assert.rejects(pendingWrite, (error: unknown) => error instanceof ContractError && error.code === 'result_unknown');
});

test('真实工作线程：协议跨线程结构化克隆，未捕获异常按失控退出', async () => {
  const dir = tempDir();
  const fixture = new URL('./fixtures/aster-wick-worker-fixture.ts', import.meta.url);
  const spawnFixture = (fake: FakeEngineOptions) => new Worker(fixture, {
    workerData: { ...workerData(dir), kind: 'fixture', fake }, env: {}, execArgv: [],
  });
  try {
    const healthy = new WickEngineThread(spawnFixture({}), { log: () => undefined, notify: () => undefined });
    assert.equal(await healthy.ready, true);
    assert.equal((await healthy.write('start', [{ requestId: 'r-1', mode: 'shadow' }, 's']) as { status: string }).status, 'shadow');
    await assert.rejects(healthy.write('saveConfig', [{}, 's']), (error: unknown) => error instanceof ContractError && error.code === 'revision_conflict');
    healthy.stop();
    const clean = await healthy.waitExit(10_000);
    assert.deepEqual({ code: clean.code, controlled: clean.controlled }, { code: 0, controlled: true });

    const crashing = new WickEngineThread(spawnFixture({ crashOnUniverse: true }), { log: () => undefined, notify: () => undefined });
    assert.equal(await crashing.ready, true);
    await crashing.read('universe', []).catch(() => undefined);
    const crashed = await crashing.waitExit(10_000);
    assert.equal(crashed.controlled, false);
    assert.notEqual(crashed.code, 0);
    assert.match(crashed.error ?? '', /fixture crash/);
  } finally {
    cleanDir(dir);
  }
});

test('真实工作线程：接针工作线程入口在空环境与无启动参数下可加载', async () => {
  const worker = new Worker(new URL('../src/aster-wick/worker-main.ts', import.meta.url), { workerData: null, env: {}, execArgv: [] });
  const code = await new Promise<number>((resolve, reject) => { worker.once('exit', resolve); worker.once('error', reject); });
  assert.equal(code, 0);
});

// ---- ledger reader ------------------------------------------------------------------------------------------------

test('真实工作线程：带接针标记但启动参数不完整时以非 0 非 3 退出（按崩溃处理，不会被当成排空后反复重启）', async () => {
  const worker = new Worker(new URL('../src/aster-wick/worker-main.ts', import.meta.url), { workerData: { kind: WICK_WORKER_KIND }, env: {}, execArgv: [] });
  const code = await new Promise<number>((resolve, reject) => { worker.once('exit', resolve); worker.once('error', reject); });
  assert.equal(code, WICK_WORKER_EXIT_INVALID);
});

test('工作线程启动参数：环境变量只带代理键（L211），凭据只在 workerData，不带启动参数', () => {
  const data = workerData(tempDir());
  const options = wickWorkerOptions(data, {
    NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: 'http://127.0.0.1:8447', no_proxy: 'localhost', HTTP_PROXY: '',
    TP_ASTER_PRIVATE_KEY: 'secret', BINANCE_API_SECRET: 'secret', PATH: '/usr/bin', HOME: '/root',
  });
  assert.deepEqual(options.env, { NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: 'http://127.0.0.1:8447', no_proxy: 'localhost' });
  assert.deepEqual(options.execArgv, []);
  assert.equal(options.workerData, data);
  assert.equal(options.resourceLimits?.maxOldGenerationSizeMb, 384);
  assert.ok(!JSON.stringify(options.env).includes('secret'));
  cleanDir(data.dataDir);
});

test('工作线程请求额度：独立额度每分钟 1800，本线程限流冷却上报主线程，主线程转来的冷却不回传', () => {
  let at = 1_000_000;
  const reports: { until: number; reason: string }[] = [];
  const budget = new WorkerRequestBudget((until, reason) => reports.push({ until, reason }), () => at);
  assert.equal(budget.limitPerMinute, WICK_WORKER_BUDGET.limitPerMinute);
  assert.deepEqual(WICK_WORKER_BUDGET, { limitPerMinute: 1_800 });
  assert.equal(WICK_WORKER_BUDGET.limitPerMinute, 1_800);
  budget.cooldown(5_000, '429');
  assert.deepEqual(reports, [{ until: 1_005_000, reason: '429' }]);
  budget.cooldown(1_000, '短冷却');
  assert.equal(reports.length, 1, '没有延长冷却时不重复上报');
  budget.applyRemote(1_020_000, '主线程 418', at);
  assert.equal(reports.length, 1, '主线程转来的冷却不回传');
  assert.equal(budget.state().coolingUntil, 1_020_000);
  assert.match(budget.take(1, 'normal') ?? '', /./, '冷却中拒绝请求');
  at = 1_020_001;
  assert.equal(budget.take(1, 'normal'), null);
});

test('只读账本：查编号命令与未结束实盘挂单标的，不建库不写库', () => {
  const dir = tempDir();
  try {
    assert.equal(openWickLedgerReader(dir), null, '账本不存在时不创建');
    const store = openWickStore(dir, Date.now, ACCOUNT);
    store.saveCommand({
      requestId: 'req-1', operation: 'start', digest: 'd', state: 'accepted', rejectionCode: null, referenceKind: 'session',
      referenceId: 'wk-s-1', acceptedAt: 1, responseJson: '{"status":"shadow"}', sessionDigest: wickSessionHash('sess-1'),
    });
    const order = {
      clientOrderId: 'wk-c-1', exchangeOrderId: null, mode: 'live' as const, symbol: 'bbbusdt', role: 'catch' as const, tier: 1, side: 'buy' as const,
      price: '1', qty: '10', filledQty: '0', accountedQty: '0', avgPrice: null, anchorPrice: '1', targetBps: 100, status: 'new' as const,
      positionId: null, createdAt: 1, updatedAt: 1, closedAt: null,
    };
    store.upsertOrder(order);
    store.upsertOrder({ ...order, clientOrderId: 'wk-c-2', symbol: 'CCCUSDT', status: 'canceled', closedAt: 2 });
    store.upsertOrder({ ...order, clientOrderId: 'wk-c-3', symbol: 'DDDUSDT', mode: 'shadow' });
    const reader = openWickLedgerReader(dir)!;
    try {
      assert.equal(reader.command('req-1')?.responseJson, '{"status":"shadow"}');
      assert.equal(reader.command('req-2'), null);
      assert.deepEqual(reader.liveOrderSymbols(), ['BBBUSDT']);
      const before = store.getCommand('req-1');
      assert.deepEqual(before?.sessionDigest, wickSessionHash('sess-1'));
    } finally {
      reader.close();
      store.close();
    }
    const raw = new DatabaseSync(join(dir, 'aster-wick.sqlite'), { readOnly: true });
    try {
      assert.equal((raw.prepare('SELECT COUNT(*) AS n FROM wick_commands').get() as { n: number }).n, 1);
    } finally {
      raw.close();
    }
  } finally {
    cleanDir(dir);
  }
});

// ---- manager wiring ------------------------------------------------------------------------------------------------

function stubAster(openSymbols: () => string[], cancels: string[], failFirst: Set<string> = new Set()): EngineAsterApi {
  return {
    async allOpenOrdersDetailed() {
      return openSymbols().map(symbol => ({ symbol, clientOrderId: 'x', orderId: '1', side: 'buy', positionSide: 'BOTH', price: '1', quantity: '1', filledQuantity: '0' }));
    },
    async cancelAllOpenOrders(_account: string, symbol: string) {
      cancels.push(symbol);
      if (failFirst.delete(symbol)) throw new Error('网关超时');
    },
  } as unknown as EngineAsterApi;
}

function openManager(dir: string, spawn: SpawnWickWorker, aster: EngineAsterApi, extra: Record<string, unknown> = {}) {
  const logs: string[] = [];
  const alerts: { category: string; text: string }[] = [];
  const locks = new Set<string>();
  const client = new AsterClient({ budget: new RequestBudget({ limitPerMinute: 1200 }) });
  const manager = openAsterWick({
    config: { asterAccount: 'wick-1', binanceSource: 'dedicated', binanceAccount: BINDING },
    asterCredentials: ASTER,
    dedicatedBinanceCredentials: { apiKey: 'dedicated-key', apiSecret: 'dedicated-secret' },
    otherAddresses: () => [],
    asterClient: client,
    executorDb: new DatabaseSync(':memory:'),
  }, dir, {
    spawnEngineWorker: spawn,
    createAster: () => aster,
    crashCancelRetryDelaysMs: [5, 5],
    locks: (async (items: readonly { venue: string; accountId: string }[]) => {
      const keys = items.map(item => `${item.venue}:${item.accountId}`);
      for (const key of keys) locks.add(key);
      return { release: () => { for (const key of keys) locks.delete(key); } };
    }) as never,
    ...extra,
  }, {
    log: line => logs.push(line),
    notify: (category, text) => alerts.push({ category, text }),
  });
  return { manager, logs, alerts, locks, client };
}

const setupStage = (manager: ReturnType<typeof openAsterWick>) => (manager.views.state() as { setup: { stage: string; error: string | null } }).setup;

test('管理器：专用 Binance 身份跑在工作线程，状态读镜像，编号写入走只读账本核对，停服排空', async () => {
  const dir = tempDir();
  const ledger = openWickStore(dir, Date.now, ACCOUNT);
  ledger.saveCommand({
    requestId: 'req-9', operation: 'start', digest: 'd', state: 'accepted', rejectionCode: null, referenceKind: 'session',
    referenceId: 'wk-s-1', acceptedAt: 5, responseJson: '{"status":"shadow"}', sessionDigest: wickSessionHash('sess-1'),
  });
  ledger.close();
  let built: FakeEngineHandle | null = null;
  const bridge = inThread(fakeBuild({ quoteSymbols: ['AAAUSDT'] }, handle => { built = handle; }));
  const { manager, alerts, locks } = openManager(dir, bridge.spawn, stubAster(() => [], []));
  const { ctx, stop } = runContext();
  const running = manager.loop(ctx);
  try {
    await waitFor(() => setupStage(manager).stage === 'ready', '工作线程就绪');
    assert.equal(bridge.spawned.length, 1);
    assert.equal(bridge.spawned[0]!.data.signerConcurrency, 4);
    assert.equal(manager.engine(), null, '主线程没有引擎实例');
    const state = manager.views.state() as { thread: string; status: string; workerLoopDelayMs: unknown };
    assert.equal(state.thread, 'worker');
    assert.equal(state.status, 'stopped');
    assert.deepEqual([...manager.busySymbols()], ['AAAUSDT']);
    assert.equal(manager.usesOilBinance(), false);
    assert.ok(locks.has(`aster:${ASTER.user}`) && locks.has(`binance:${BINDING.accountId}`), '主线程持有账户锁');

    assert.deepEqual(await manager.views.universe(), { active: [], activeQuotes: [], at: 1 });
    const started = await manager.views.start({ requestId: 'req-10', mode: 'shadow' }, 'sess-1') as { status: string };
    assert.equal(started.status, 'shadow');
    assert.deepEqual(built!.calls.at(-1), 'start:req-10:sess-1');
    assert.deepEqual(manager.busy(), ['Aster 接针正在影子模式运行']);

    const status = manager.views.tradeRequestStatus('start', 'req-9', 'sess-1');
    assert.equal(status.state, 'accepted');
    assert.deepEqual(status.state === 'accepted' ? status.result : null, { state: 'available', value: { status: 'shadow' } });
    assert.deepEqual(manager.views.tradeRequestStatus('start', 'req-9', 'sess-2'), { state: 'unknown' }, '别的会话看不到回执');
    assert.deepEqual(manager.views.tradeRequestStatus('stop', 'req-9', 'sess-1'), { state: 'unknown' });
    assert.deepEqual(manager.views.tradeRequestStatus('start', 'req-404', 'sess-1'), { state: 'unknown' });
  } finally {
    stop();
    await manager.drain();
    await running;
    cleanDir(dir);
  }
  assert.equal(built!.drains(), 1, '停服时工作线程内排空一次');
  assert.equal(alerts.filter(alert => alert.category === 'aster-wick-fault').length, 0);
  assert.equal(locks.size, 0, '工作线程退出后释放账户锁');
});

test('管理器：工作线程崩溃后主线程按镜像、账本与交易所挂单整币撤单，加急告警，不自动重启', async () => {
  const dir = tempDir();
  const ledger = openWickStore(dir, Date.now, ACCOUNT);
  ledger.upsertOrder({
    clientOrderId: 'wk-c-1', exchangeOrderId: null, mode: 'live', symbol: 'BBBUSDT', role: 'catch', tier: 1, side: 'buy',
    price: '1', qty: '10', filledQty: '0', accountedQty: '0', avgPrice: null, anchorPrice: '1', targetBps: 100, status: 'new',
    positionId: null, createdAt: 1, updatedAt: 1, closedAt: null,
  });
  ledger.close();
  const bridge = inThread(fakeBuild({ mode: 'live', quoteSymbols: ['AAAUSDT'] }));
  const cancels: string[] = [];
  let venueOpen = ['CCCUSDT'];
  const aster = stubAster(() => venueOpen, cancels, new Set(['AAAUSDT']));
  const { manager, alerts } = openManager(dir, bridge.spawn, aster);
  const { ctx, stop } = runContext();
  const running = manager.loop(ctx);
  try {
    await waitFor(() => setupStage(manager).stage === 'ready', '工作线程就绪');
    await manager.views.start({ requestId: 'req-1', mode: 'live' }, 'sess-1');
    const write = manager.views.stop({ requestId: 'req-2', expectedSessionId: 'wk-s-1' }, 'sess-1');
    bridge.spawned[0]!.crash('Worker terminated due to reaching memory limit: JS heap out of memory');
    await assert.rejects(write, (error: unknown) => error instanceof ContractError && error.code === 'result_unknown', '在途写命令按结果未知返回');
    await waitFor(() => setupStage(manager).stage === 'error', '阶段置为 error');
    assert.deepEqual([...new Set(cancels)].sort(), ['AAAUSDT', 'BBBUSDT', 'CCCUSDT']);
    assert.equal(cancels.filter(symbol => symbol === 'AAAUSDT').length, 2, '失败的整币撤单有界重试');
    assert.equal(cancels.filter(symbol => symbol === 'CCCUSDT').length, 2, '复核仍有挂单的标的补撤一次');
    const fault = alerts.filter(alert => alert.category === 'aster-wick-fault');
    assert.equal(fault.length, 1);
    assert.match(fault[0]!.text, /加急.*工作线程异常退出.*memory limit.*3 个标的.*复核仍有挂单：CCCUSDT.*已补撤 CCCUSDT/);
    assert.match(setupStage(manager).error ?? '', /工作线程异常退出/);
    assert.throws(() => manager.views.universe(), (error: unknown) => error instanceof ContractError && error.status === 503);
    assert.ok(manager.busy().some(reason => reason.includes('未终结实盘挂单')), '账本仍有未终结挂单时模块开关拒绝关闭');
    venueOpen = [];
    await sleep(200);
    assert.equal(bridge.spawned.length, 1, '不自动重启');
  } finally {
    stop();
    await manager.drain();
    await running;
    cleanDir(dir);
  }
});

test('管理器：停止时工作线程未在限时内退出则强制结束并按崩溃撤单', async () => {
  const dir = tempDir();
  let built: FakeEngineHandle | null = null;
  const bridge = inThread(fakeBuild({ mode: 'live', quoteSymbols: ['EEEUSDT'], hangDrain: true }, handle => { built = handle; }));
  const cancels: string[] = [];
  const { manager, alerts } = openManager(dir, bridge.spawn, stubAster(() => [], cancels), { workerExitWaitMs: 50 });
  const { ctx, stop } = runContext();
  const running = manager.loop(ctx);
  try {
    await waitFor(() => setupStage(manager).stage === 'ready', '工作线程就绪');
  } finally {
    stop();
    await manager.drain();
    await running;
    built!.releaseDrain();
    cleanDir(dir);
  }
  assert.deepEqual(cancels, ['EEEUSDT']);
  assert.match(alerts.find(alert => alert.category === 'aster-wick-fault')?.text ?? '', /未在限时内退出/);
});

test('管理器：复用原油 Binance 或注入测试连接器时保持主线程', async () => {
  const dir = tempDir();
  let spawns = 0;
  const { manager } = openManager(dir, () => { spawns++; throw new Error('不应启动工作线程'); }, stubAster(() => [], []), {
    engineThread: 'main',
    fetchImpl: (async () => new Response('[]', { status: 200 })) as typeof fetch,
    createBinance: () => ({}) as never,
  });
  const { ctx, stop } = runContext();
  const running = manager.loop(ctx);
  try {
    await sleep(100);
    assert.equal(spawns, 0);
  } finally {
    stop();
    await manager.drain();
    await running;
    cleanDir(dir);
  }
});

test('管理器：页面换绑时工作线程内原子判定停用，运行中拒绝，停止后旧线程退出才起新线程', async () => {
  const dir = tempDir();
  const engines: FakeEngineHandle[] = [];
  const bridge = inThread(fakeBuild({}, handle => { engines.push(handle); }));
  const client = new AsterClient({ budget: new RequestBudget({ limitPerMinute: 1200 }) });
  const manager = openAsterWick({
    otherAddresses: () => [],
    asterClient: client,
    executorDb: new DatabaseSync(':memory:'),
  }, dir, {
    spawnEngineWorker: bridge.spawn,
    createAster: () => stubAster(() => [], []),
    locks: (async () => ({ release() {} })) as never,
  }, { log: () => undefined, notify: () => undefined });
  const { ctx, stop } = runContext();
  const running = manager.loop(ctx);
  const body = (user: string, key: string, accountId: string, confirm?: string) => ({
    ...(confirm ? { confirm } : {}),
    asterAccountName: 'wick-page', asterUser: user, asterPrivateKey: key, binanceSource: 'dedicated',
    binanceAccountId: accountId, binanceAccountMode: 'standard',
    binanceApiKey: 'pageBinanceKeyValueABCDEF1234567890abcdef', binanceApiSecret: 'pageBinanceSecretValueFEDCBA0987654321abcd',
  });
  const KEY_2 = '0x0000000000000000000000000000000000000000000000000000000000000055';
  const USER_2 = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
  try {
    await manager.views.setup(body(ASTER.user, KEY, '20005555'));
    await waitFor(() => setupStage(manager).stage === 'ready', '首个工作线程就绪');
    assert.equal(bridge.spawned.length, 1);
    assert.ok(bridge.spawned[0]!.data.credentialsFingerprint, '页面凭据把文件指纹交给工作线程核对（L207）');
    assert.equal(bridge.spawned[0]!.data.managed, false);
    assert.equal(bridge.spawned[0]!.data.allowAutoResume, false, '页面录入后的首代不自动恢复');

    await manager.views.start({ requestId: 'req-run', mode: 'shadow' }, 'sess-1');
    await assert.rejects(manager.views.setup(body(USER_2, KEY_2, '20006666', ASTER.user)), (error: unknown) =>
      error instanceof ContractError && error.status === 409 && error.code === 'busy');
    assert.equal(bridge.spawned.length, 1, '运行中拒绝换绑，旧线程照常');
    assert.equal(engines[0]!.status(), 'shadow');

    await manager.views.stop({ requestId: 'req-stop', expectedSessionId: 'wk-s-1' }, 'sess-1');
    await manager.views.setup(body(USER_2, KEY_2, '20006666', ASTER.user));
    assert.equal(engines[0]!.drains(), 1, '旧线程已排空退出后 setup 才返回');
    await waitFor(() => setupStage(manager).stage === 'ready' && bridge.spawned.length === 2, '新工作线程就绪');
    assert.equal(bridge.spawned[1]!.data.aster.user, USER_2);
  } finally {
    stop();
    await manager.drain();
    await running;
    cleanDir(dir);
  }
});

test('管理器：两个线程的 Aster 限流冷却互相同步，不回传', async () => {
  const dir = tempDir();
  let built = null as FakeEngineHandle | null;
  const bridge = inThread(fakeBuild({}, handle => { built = handle; }));
  const { manager, client } = openManager(dir, bridge.spawn, stubAster(() => [], []));
  const { ctx, stop } = runContext();
  const running = manager.loop(ctx);
  try {
    await waitFor(() => setupStage(manager).stage === 'ready', '工作线程就绪');
    built!.hooks!.cooldown(Date.now() + 5_000, 'HTTP 429');
    await waitFor(() => client.requestBudget.state().coolingUntil !== null, '主线程额度跟随工作线程冷却');
    assert.match(client.requestBudget.state().reason ?? '', /接针工作线程限流：HTTP 429/);
    await sleep(1_200);
    assert.equal(built!.cooldowns.length, 0, '工作线程转来的冷却不回传');
    client.requestBudget.cooldown(30_000, 'HTTP 418');
    await waitFor(() => built!.cooldowns.length === 1, '工作线程额度跟随主线程冷却', 3_000);
    assert.equal(built!.cooldowns[0]!.reason, 'HTTP 418');
    assert.equal(built!.cooldowns[0]!.until, client.requestBudget.state().coolingUntil);
  } finally {
    stop();
    await manager.drain();
    await running;
    cleanDir(dir);
  }
});

function pageManager(dir: string, spawn: SpawnWickWorker, aster: EngineAsterApi) {
  const alerts: { category: string; text: string }[] = [];
  const manager = openAsterWick({
    otherAddresses: () => [],
    asterClient: new AsterClient({ budget: new RequestBudget({ limitPerMinute: 1200 }) }),
    executorDb: new DatabaseSync(':memory:'),
  }, dir, {
    spawnEngineWorker: spawn,
    createAster: () => aster,
    crashCancelRetryDelaysMs: [5, 5],
    locks: (async () => ({ release() {} })) as never,
  }, { log: () => undefined, notify: (category, text) => alerts.push({ category, text }) });
  const setupBody = {
    asterAccountName: 'wick-page', asterUser: ASTER.user, asterPrivateKey: KEY, binanceSource: 'dedicated',
    binanceAccountId: '20005555', binanceAccountMode: 'standard',
    binanceApiKey: 'pageBinanceKeyValueABCDEF1234567890abcdef', binanceApiSecret: 'pageBinanceSecretValueFEDCBA0987654321abcd',
  };
  return { manager, alerts, setupBody };
}

test('管理器：页面移除凭据时工作线程内原子判定停用，运行中拒绝，停止后等旧线程退出再删凭据', async () => {
  const dir = tempDir();
  const engines: FakeEngineHandle[] = [];
  const bridge = inThread(fakeBuild({}, handle => { engines.push(handle); }));
  const { manager, setupBody } = pageManager(dir, bridge.spawn, stubAster(() => [], []));
  const { ctx, stop } = runContext();
  const running = manager.loop(ctx);
  try {
    await manager.views.setup(setupBody);
    await waitFor(() => setupStage(manager).stage === 'ready', '工作线程就绪');
    await manager.views.start({ requestId: 'req-run', mode: 'shadow' }, 'sess-1');
    await assert.rejects(manager.views.reset({ confirm: ASTER.user }), (error: unknown) =>
      error instanceof ContractError && error.status === 409 && error.code === 'busy');
    assert.equal(engines[0]!.status(), 'shadow', '被拒后旧代照常运行');
    await manager.views.stop({ requestId: 'req-stop', expectedSessionId: 'wk-s-1' }, 'sess-1');
    await manager.views.reset({ confirm: ASTER.user });
    assert.equal(engines[0]!.drains(), 1, '旧线程排空退出后 reset 才返回');
    assert.equal(setupStage(manager).stage, 'none');
    await sleep(100);
    assert.equal(bridge.spawned.length, 1, '移除后不再起新线程');
  } finally {
    stop();
    await manager.drain();
    await running;
    cleanDir(dir);
  }
});

test('管理器：崩溃撤单进行中移除凭据，等撤单结束才删凭据', async () => {
  const dir = tempDir();
  const bridge = inThread(fakeBuild({ mode: 'live', quoteSymbols: ['AAAUSDT'] }));
  const cancels: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const aster = {
    async allOpenOrdersDetailed() { return []; },
    async cancelAllOpenOrders(_account: string, symbol: string) { await gate; cancels.push(symbol); },
  } as unknown as EngineAsterApi;
  const { manager, alerts, setupBody } = pageManager(dir, bridge.spawn, aster);
  const { ctx, stop } = runContext();
  const running = manager.loop(ctx);
  try {
    await manager.views.setup(setupBody);
    await waitFor(() => setupStage(manager).stage === 'ready', '工作线程就绪');
    bridge.spawned[0]!.crash();
    await waitFor(() => manager.busy().some(reason => reason.includes('撤销专用账户挂单')), '崩溃撤单进行中');
    let settled = false;
    const resetting = manager.views.reset({ confirm: ASTER.user }).finally(() => { settled = true; });
    await sleep(100);
    assert.equal(settled, false, '撤单结束前 reset 不返回');
    assert.deepEqual(cancels, []);
    release();
    await resetting;
    assert.deepEqual(cancels, ['AAAUSDT'], '先撤完单');
    assert.equal(setupStage(manager).stage, 'none');
    assert.equal(alerts.filter(alert => alert.category === 'aster-wick-fault').length, 1);
    assert.equal(bridge.spawned.length, 1);
  } finally {
    release();
    stop();
    await manager.drain();
    await running;
    cleanDir(dir);
  }
});

test('管理器：主线程较长的冷却在工作线程上报较短冷却后仍会转发', async () => {
  const dir = tempDir();
  let built = null as FakeEngineHandle | null;
  const bridge = inThread(fakeBuild({}, handle => { built = handle; }));
  const { manager, client } = openManager(dir, bridge.spawn, stubAster(() => [], []));
  const { ctx, stop } = runContext();
  const running = manager.loop(ctx);
  try {
    await waitFor(() => setupStage(manager).stage === 'ready', '工作线程就绪');
    await sleep(1_100); // just after a forwarding check
    client.requestBudget.cooldown(30_000, 'HTTP 418');
    built!.hooks!.cooldown(Date.now() + 5_000, 'HTTP 429');
    await waitFor(() => built!.cooldowns.some(item => item.reason === 'HTTP 418'), '主线程较长冷却转发到工作线程', 3_000);
    assert.equal(built!.cooldowns.find(item => item.reason === 'HTTP 418')!.until, client.requestBudget.state().coolingUntil);
  } finally {
    stop();
    await manager.drain();
    await running;
    cleanDir(dir);
  }
});

test('管理器：崩溃撤单超过总时限后首次撤单照发、重试截断', async () => {
  const dir = tempDir();
  const bridge = inThread(fakeBuild({ mode: 'live', quoteSymbols: ['AAAUSDT', 'BBBUSDT'] }));
  const cancels: string[] = [];
  const aster = stubAster(() => [], cancels, new Set(['AAAUSDT']));
  const { manager, alerts } = openManager(dir, bridge.spawn, aster, { crashCancelDeadlineMs: 1 });
  const { ctx, stop } = runContext();
  const running = manager.loop(ctx);
  try {
    await waitFor(() => setupStage(manager).stage === 'ready', '工作线程就绪');
    await sleep(5);
    bridge.spawned[0]!.crash();
    await waitFor(() => setupStage(manager).stage === 'error', '阶段置为 error');
    assert.deepEqual([...cancels].sort(), ['AAAUSDT', 'BBBUSDT'], '每个标的首次撤单都发出，失败的不再重试');
    assert.match(alerts.find(alert => alert.category === 'aster-wick-fault')?.text ?? '', /AAAUSDT 撤单失败或未发出/);
  } finally {
    stop();
    await manager.drain();
    await running;
    cleanDir(dir);
  }
});

test('管理器：服务停止时退出等待与崩溃撤单按停止时刻截止，截止后不再发请求', async () => {
  const dir = tempDir();
  let built = null as FakeEngineHandle | null;
  const symbols = ['S1USDT', 'S2USDT', 'S3USDT', 'S4USDT', 'S5USDT', 'S6USDT'];
  const bridge = inThread(fakeBuild({ mode: 'live', quoteSymbols: symbols, hangDrain: true }, handle => { built = handle; }));
  const sent: string[] = [];
  const aster = {
    async allOpenOrdersDetailed() { return []; },
    cancelAllOpenOrders(_account: string, symbol: string, opts: { signal: AbortSignal }) {
      sent.push(symbol);
      return new Promise<void>((_resolve, reject) => {
        opts.signal.addEventListener('abort', () => reject(new Error('超时')), { once: true });
      });
    },
  } as unknown as EngineAsterApi;
  const { manager, alerts } = openManager(dir, bridge.spawn, aster, { shutdownWorkerExitWaitMs: 50, shutdownTotalMs: 300 });
  const { ctx, stop } = runContext();
  const running = manager.loop(ctx);
  const startedAt = Date.now();
  try {
    await waitFor(() => setupStage(manager).stage === 'ready', '工作线程就绪');
  } finally {
    stop();
    const stopAt = Date.now();
    await manager.drain();
    await running;
    built!.releaseDrain();
    cleanDir(dir);
    assert.ok(Date.now() - stopAt < 1_500, `停服在时限内结束（${Date.now() - stopAt} ms，自开始 ${Date.now() - startedAt} ms）`);
  }
  // The first batch (concurrency 4) goes out; a timer firing a hair early may let one more through, never all six.
  assert.ok(sent.length >= 4 && sent.length < 6, `截止后不再发送（发出 ${sent.length} 个）`);
  assert.match(alerts.find(alert => alert.category === 'aster-wick-fault')?.text ?? '', /撤单失败或未发出.*服务停止时限已到，未复核挂单/);
});

// ---- oil Binance identity on the worker: the main thread arbitrates L205 claims (docs/aster-wick.md 22) ------------

const OIL: AccountBinding = { venue: 'binance', environment: 'mainnet', accountId: '10008899', accountMode: 'portfolio-margin', credentialVersion: 1 };
const OIL_ACCOUNT = { asterUser: ASTER.user, binanceSource: 'oil' as const, binanceAccountId: OIL.accountId };
const OIL_CREDS = { apiKey: 'oilBinanceKeyValue', apiSecret: 'oilBinanceSecretValue' };

function oilExecutorDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE locks (resource TEXT PRIMARY KEY, job_id TEXT NOT NULL);
    CREATE TABLE native_spread_rules (id TEXT PRIMARY KEY, json TEXT NOT NULL, ended INTEGER NOT NULL DEFAULT 0);`);
  return db;
}
const lockSymbol = (db: DatabaseSync, symbol: string) =>
  db.prepare('INSERT INTO locks (resource, job_id) VALUES (?, ?)').run(`${accountKey(OIL)}:${symbol}`, `job-${symbol}`);

function openOilManager(dir: string, spawn: SpawnWickWorker, aster: EngineAsterApi, executorDb: DatabaseSync) {
  const alerts: { category: string; text: string }[] = [];
  const client = new AsterClient({ budget: new RequestBudget({ limitPerMinute: 1200 }) });
  const manager = openAsterWick({
    config: { asterAccount: 'wick-1', binanceSource: 'oil' },
    asterCredentials: ASTER,
    oilBinanceBinding: OIL,
    oilBinanceCredentials: OIL_CREDS,
    otherAddresses: () => [],
    asterClient: client,
    executorDb,
  }, dir, {
    spawnEngineWorker: spawn,
    createAster: () => aster,
    crashCancelRetryDelaysMs: [5, 5],
    l205PushMs: 20,
    locks: (async () => ({ release() {} })) as never,
  }, { log: () => undefined, notify: (category, text) => alerts.push({ category, text }) });
  return { manager, alerts };
}

/** src/service/main.ts checkExternalNativeConflict, the wick part, for a Binance leg. */
function nativeCheck(manager: ReturnType<typeof openAsterWick>, symbol: string): void {
  if (!manager.usesOilBinance()) return;
  if (manager.isStartingOrUnverified()) throw new ContractError(409, 'aster_wick_starting', 'starting');
  if (manager.busySymbols().has(symbol)) throw new ContractError(409, 'aster_wick_busy', `${symbol} busy`);
}
const rejectsWith = (code: string) => (error: unknown) => error instanceof ContractError && error.code === code;

test('管理器（原油身份）：跑在工作线程，原油凭据只在 workerData；就绪前原生 409，就绪时强制占用生效；申请、拒绝、释放与本地推送经主线程', async () => {
  const dir = tempDir();
  const executorDb = oilExecutorDb();
  lockSymbol(executorDb, 'LOCKUSDT');
  let openGate!: () => void;
  const gate = new Promise<void>(resolve => { openGate = resolve; });
  let built = null as FakeEngineHandle | null;
  const bridge = inThread(fakeBuild({ forcedClaims: ['POSUSDT'], initialize: () => gate }, handle => { built = handle; }));
  const { manager } = openOilManager(dir, bridge.spawn, stubAster(() => [], []), executorDb);
  const { ctx, stop } = runContext();
  const running = manager.loop(ctx);
  try {
    await waitFor(() => bridge.spawned.length === 1, '工作线程启动');
    const data = bridge.spawned[0]!.data;
    assert.equal(data.binanceSource, 'oil');
    assert.deepEqual(data.binanceCredentials, OIL_CREDS);
    assert.equal(data.binanceBinding.accountId, OIL.accountId);
    assert.equal(manager.usesOilBinance(), true);
    assert.throws(() => nativeCheck(manager, 'POSUSDT'), rejectsWith('aster_wick_starting'), '就绪前原生一律 409');
    assert.match(manager.oilSwitchBlockers().join('|'), /正在复用 oil.*\|Aster 接针正在初始化核对/);

    openGate();
    await waitFor(() => setupStage(manager).stage === 'ready', '工作线程就绪');
    assert.equal((manager.views.state() as { thread: string }).thread, 'worker');
    assert.deepEqual([...manager.busySymbols()], ['POSUSDT'], '就绪即持有账本已有的标的');
    assert.throws(() => nativeCheck(manager, 'POSUSDT'), rejectsWith('aster_wick_busy'));

    const claims = built!.hooks!.claims;
    const result = await claims.claim(['AAAUSDT', 'LOCKUSDT'], 'scan', new AbortController().signal);
    assert.deepEqual(result.granted, ['AAAUSDT']);
    assert.deepEqual(result.denied, [{ symbol: 'LOCKUSDT', reason: '执行器合约锁占用（含在途或待人工处理任务）' }]);
    assert.ok(manager.busySymbols().has('AAAUSDT'), '获准的标的在答复送达前已记入占用');
    assert.throws(() => nativeCheck(manager, 'AAAUSDT'), rejectsWith('aster_wick_busy'));
    nativeCheck(manager, 'BBBUSDT');

    await waitFor(() => { try { return claims.localBlocked().has('LOCKUSDT'); } catch { return false; } }, '本地 L205 推送到工作线程');
    executorDb.exec('DELETE FROM locks');
    await waitFor(() => claims.localBlocked().size === 0, '锁释放后推送更新');

    claims.release(['AAAUSDT']);
    await waitFor(() => !manager.busySymbols().has('AAAUSDT'), '释放送达');
    nativeCheck(manager, 'AAAUSDT');

    await manager.views.start({ requestId: 'req-1', mode: 'shadow' }, 'sess-1');
    assert.deepEqual(manager.oilSwitchBlockers().slice(1), ['Aster 接针正在影子模式运行'], '关闭 oil 的明细来自镜像');
  } finally {
    stop();
    await manager.drain();
    await running;
    cleanDir(dir);
  }
  assert.deepEqual([...manager.busySymbols()], [], '排空退出后按账本收缩（账本为空）');
});

test('管理器（原油身份）：主线程裁决读库失败时整批拒绝，读库错误随推送送达工作线程', async () => {
  const dir = tempDir();
  const executorDb = new DatabaseSync(':memory:'); // no locks table: every read fails
  let built = null as FakeEngineHandle | null;
  const bridge = inThread(fakeBuild({}, handle => { built = handle; }));
  const { manager } = openOilManager(dir, bridge.spawn, stubAster(() => [], []), executorDb);
  const { ctx, stop } = runContext();
  const running = manager.loop(ctx);
  try {
    await waitFor(() => setupStage(manager).stage === 'ready', '工作线程就绪');
    const claims = built!.hooks!.claims;
    const result = await claims.claim(['AAAUSDT'], 'start', new AbortController().signal);
    assert.deepEqual(result.granted, []);
    assert.match(result.denied[0]!.reason, /读取同账户 L205 占用失败/);
    assert.deepEqual([...manager.busySymbols()], []);
    await waitFor(() => {
      try { claims.localBlocked(); return false; } catch (error) { return /读取同账户 L205 占用失败/.test(String(error)); }
    }, '读库失败随推送送达');
  } finally {
    stop();
    await manager.drain();
    await running;
    cleanDir(dir);
  }
});

test('管理器（原油身份）：工作线程崩溃后占用冻结，撤单复核为零才收缩为账本未结清标的；复核仍有挂单则保持冻结', async () => {
  for (const scenario of ['clean', 'leftover'] as const) {
    const dir = tempDir();
    const ledger = openWickStore(dir, Date.now, OIL_ACCOUNT);
    ledger.upsertOrder({
      clientOrderId: 'wk-c-1', exchangeOrderId: null, mode: 'live', symbol: 'BBBUSDT', role: 'catch', tier: 1, side: 'buy',
      price: '1', qty: '10', filledQty: '0', accountedQty: '0', avgPrice: null, anchorPrice: '1', targetBps: 100, status: 'new',
      positionId: null, createdAt: 1, updatedAt: 1, closedAt: null,
    });
    ledger.close();
    let built = null as FakeEngineHandle | null;
    const bridge = inThread(fakeBuild({ mode: 'live', quoteSymbols: ['AAAUSDT'], forcedClaims: ['BBBUSDT'] }, handle => { built = handle; }));
    let releaseCancels!: () => void;
    const cancelsHeld = new Promise<void>(resolve => { releaseCancels = resolve; });
    const venueOpen = scenario === 'clean' ? [] : ['DDDUSDT'];
    const aster = {
      async allOpenOrdersDetailed() {
        return venueOpen.map(symbol => ({ symbol, clientOrderId: 'x', orderId: '1', side: 'buy', positionSide: 'BOTH', price: '1', quantity: '1', filledQuantity: '0' }));
      },
      async cancelAllOpenOrders() { await cancelsHeld; },
    } as unknown as EngineAsterApi;
    const { manager } = openOilManager(dir, bridge.spawn, aster, oilExecutorDb());
    const { ctx, stop } = runContext();
    const running = manager.loop(ctx);
    try {
      await waitFor(() => setupStage(manager).stage === 'ready', '工作线程就绪');
      await built!.hooks!.claims.claim(['AAAUSDT', 'CCCUSDT'], 'scan', new AbortController().signal);
      assert.deepEqual([...manager.busySymbols()].sort(), ['AAAUSDT', 'BBBUSDT', 'CCCUSDT']);
      bridge.spawned[0]!.crash();
      await waitFor(() => manager.busy().some(reason => reason.includes('正在撤销')), '崩溃撤单进行中');
      assert.deepEqual([...manager.busySymbols()].sort(), ['AAAUSDT', 'BBBUSDT', 'CCCUSDT'], '崩溃后占用原样冻结');
      assert.throws(() => nativeCheck(manager, 'CCCUSDT'), rejectsWith('aster_wick_busy'));
      releaseCancels();
      await waitFor(() => setupStage(manager).stage === 'error', '撤单处置结束');
      if (scenario === 'clean') {
        assert.deepEqual([...manager.busySymbols()], ['BBBUSDT'], '复核无挂单后收缩为账本未结清标的');
        nativeCheck(manager, 'CCCUSDT');
      } else {
        assert.deepEqual([...manager.busySymbols()].sort(), ['AAAUSDT', 'BBBUSDT', 'CCCUSDT'], '复核仍有挂单时保持冻结');
      }
    } finally {
      releaseCancels();
      stop();
      await manager.drain();
      await running;
      cleanDir(dir);
    }
  }
});

test('管理器：独立与原油身份互相换绑，新一代就绪前原生 409，切到独立身份后不带原油占用', async () => {
  const dir = tempDir();
  const engines: FakeEngineHandle[] = [];
  const gates: (() => void)[] = [];
  const build: WickWorkerBuild = (data, hooks) => fakeBuild({
    initialize: () => new Promise<void>(resolve => { gates.push(resolve); }),
  }, handle => { engines.push(handle); })(data, hooks);
  const bridge = inThread(build);
  const client = new AsterClient({ budget: new RequestBudget({ limitPerMinute: 1200 }) });
  const manager = openAsterWick({
    oilBinanceBinding: OIL,
    oilBinanceCredentials: OIL_CREDS,
    otherAddresses: () => [],
    asterClient: client,
    executorDb: oilExecutorDb(),
  }, dir, {
    spawnEngineWorker: bridge.spawn,
    createAster: () => stubAster(() => [], []),
    l205PushMs: 20,
    locks: (async () => ({ release() {} })) as never,
  }, { log: () => undefined, notify: () => undefined });
  const { ctx, stop } = runContext();
  const running = manager.loop(ctx);
  const dedicated = (confirm?: string) => ({
    ...(confirm ? { confirm } : {}),
    asterAccountName: 'wick-page', asterUser: ASTER.user, asterPrivateKey: KEY, binanceSource: 'dedicated',
    binanceAccountId: '20005555', binanceAccountMode: 'standard',
    binanceApiKey: 'pageBinanceKeyValueABCDEF1234567890abcdef', binanceApiSecret: 'pageBinanceSecretValueFEDCBA0987654321abcd',
  });
  const oil = (confirm?: string) => ({ ...(confirm ? { confirm } : {}), asterAccountName: 'wick-page', asterUser: ASTER.user, asterPrivateKey: KEY, binanceSource: 'oil' });
  try {
    await manager.views.setup(dedicated());
    await waitFor(() => gates.length === 1, '独立身份启动');
    gates[0]!();
    await waitFor(() => setupStage(manager).stage === 'ready', '独立身份就绪');
    assert.equal(manager.usesOilBinance(), false);
    nativeCheck(manager, 'AAAUSDT');

    await manager.views.setup(oil(ASTER.user));
    assert.equal(engines[0]!.drains(), 1, '旧代排空退出后才换绑');
    assert.equal(manager.usesOilBinance(), true);
    assert.throws(() => nativeCheck(manager, 'AAAUSDT'), rejectsWith('aster_wick_starting'), '原油身份新一代就绪前原生 409');
    await waitFor(() => gates.length === 2, '原油身份启动');
    assert.equal(bridge.spawned[1]!.data.binanceSource, 'oil');
    assert.deepEqual(bridge.spawned[1]!.data.binanceCredentials, OIL_CREDS);
    gates[1]!();
    await waitFor(() => setupStage(manager).stage === 'ready', '原油身份就绪');
    await engines[1]!.hooks!.claims.claim(['AAAUSDT'], 'scan', new AbortController().signal);
    assert.throws(() => nativeCheck(manager, 'AAAUSDT'), rejectsWith('aster_wick_busy'));

    await manager.views.setup(dedicated(ASTER.user));
    assert.equal(manager.usesOilBinance(), false);
    await waitFor(() => gates.length === 3, '再次切回独立身份');
    gates[2]!();
    await waitFor(() => setupStage(manager).stage === 'ready', '独立身份再次就绪');
    assert.deepEqual([...manager.busySymbols()], [], '独立身份不带原油占用');
  } finally {
    for (const open of gates) open();
    stop();
    await manager.drain();
    await running;
    cleanDir(dir);
  }
});

test('线程桥（原油身份）：本地 L205 读数变化即推，不变时按心跳重发；申请答复后立即推一次；线程退出后停推', async () => {
  const toMain = new EventEmitter();
  const posted: { type: string; seq?: number; blocked?: [string, string][]; error?: string | null; id?: number }[] = [];
  const worker: WickWorkerLike = {
    postMessage: message => { posted.push(message as never); },
    on: ((event: string, listener: (...args: unknown[]) => void) => { toMain.on(event, listener); return worker; }) as WickWorkerLike['on'],
    terminate: async () => 0,
  };
  let snapshot: { blocked: [string, string][]; error: string | null } = { blocked: [], error: null };
  const decided: string[][] = [];
  const thread = new WickEngineThread(worker, { log: () => undefined, notify: () => undefined }, {
    claims: {
      decide: symbols => { decided.push([...symbols]); return { granted: [...symbols], denied: [] }; },
      release: () => undefined,
      ready: () => undefined,
      localSnapshot: () => snapshot,
    },
    l205PushMs: 10,
    l205HeartbeatMs: 1_000,
  });
  const pushes = () => posted.filter(message => message.type === 'l205Local');
  try {
    assert.equal(pushes().length, 1, '建桥即推一次');
    await sleep(60);
    assert.equal(pushes().length, 1, '读数不变且未到心跳间隔时不重复推');
    snapshot = { blocked: [['LOCKUSDT', '执行器合约锁占用（含在途或待人工处理任务）']], error: null };
    await waitFor(() => pushes().length === 2, '读数变化即推', 1_000);
    assert.deepEqual(pushes()[1]!.blocked, snapshot.blocked);
    await waitFor(() => pushes().length === 3, '读数不变时按心跳重发', 4_000);
    assert.deepEqual(pushes()[2]!.blocked, snapshot.blocked);
    assert.ok(pushes()[2]!.seq! > pushes()[1]!.seq!, '序号递增');

    const before = pushes().length;
    toMain.emit('message', { type: 'claim', id: 7, symbols: ['AAAUSDT'], reason: 'scan' });
    assert.deepEqual(decided, [['AAAUSDT']]);
    const replyAt = posted.findIndex(message => message.type === 'claimReply' && message.id === 7);
    assert.ok(replyAt >= 0, '同步答复');
    assert.equal(pushes().length, before + 1, '答复后立即补推一次');
    assert.equal(posted[replyAt + 1]?.type, 'l205Local', '推送紧跟答复');

    snapshot = { blocked: [], error: null };
    toMain.emit('exit', 0);
    const afterExit = pushes().length;
    await sleep(60);
    assert.equal(pushes().length, afterExit, '线程退出后停推');
  } finally {
    thread.stop();
  }
});

test('管理器（原油身份）：工作线程运行失败按受控退出（退出码 3）后占用收缩为账本未结清标的', async () => {
  const dir = tempDir();
  const ledger = openWickStore(dir, Date.now, OIL_ACCOUNT);
  ledger.upsertOrder({
    clientOrderId: 'wk-c-3', exchangeOrderId: null, mode: 'live', symbol: 'BBBUSDT', role: 'catch', tier: 1, side: 'buy',
    price: '1', qty: '10', filledQty: '0', accountedQty: '0', avgPrice: null, anchorPrice: '1', targetBps: 100, status: 'new',
    positionId: null, createdAt: 1, updatedAt: 1, closedAt: null,
  });
  ledger.close();
  let fail!: () => void;
  const failed = new Promise<void>(resolve => { fail = resolve; });
  let built = null as FakeEngineHandle | null;
  const bridge = inThread(fakeBuild({ mode: 'live', forcedClaims: ['BBBUSDT'], failRunLoop: failed }, handle => { built = handle; }));
  const { manager, alerts } = openOilManager(dir, bridge.spawn, stubAster(() => [], []), oilExecutorDb());
  const { ctx, stop } = runContext();
  const running = manager.loop(ctx);
  try {
    await waitFor(() => setupStage(manager).stage === 'ready', '工作线程就绪');
    await built!.hooks!.claims.claim(['AAAUSDT'], 'scan', new AbortController().signal);
    assert.deepEqual([...manager.busySymbols()].sort(), ['AAAUSDT', 'BBBUSDT']);
    fail();
    await waitFor(() => setupStage(manager).stage === 'error', '运行失败降级');
    assert.match(setupStage(manager).error ?? '', /fixture run failure/);
    assert.ok(alerts.some(alert => alert.category === 'aster-wick-fault'), '运行失败告警');
    assert.deepEqual([...manager.busySymbols()], ['BBBUSDT'], '受控退出后收缩为账本未结清标的');
    nativeCheck(manager, 'AAAUSDT');
    assert.throws(() => nativeCheck(manager, 'BBBUSDT'), rejectsWith('aster_wick_busy'));
  } finally {
    stop();
    await manager.drain();
    await running;
    cleanDir(dir);
  }
});

test('F08 管理器（原油身份）：冷启动未达 ready 即崩溃且撤单复核失败时，isStartingOrUnverified 保持 fail-closed 拦截原生跨所下单', async () => {
  const dir = tempDir();
  let crashNow!: () => void;
  const holdInit = new Promise<void>(resolve => { crashNow = resolve; });
  const bridge = inThread(fakeBuild({
    initialize: async () => {
      await holdInit;
    },
  }));
  const failingAster = {
    async allOpenOrdersDetailed() { throw new Error('aster venue unreachable'); },
    async cancelAllOpenOrders() { throw new Error('aster cancel failed'); },
  } as unknown as EngineAsterApi;
  const { manager } = openOilManager(dir, bridge.spawn, failingAster, oilExecutorDb());
  const { ctx, stop } = runContext();
  const running = manager.loop(ctx);
  try {
    await waitFor(() => bridge.spawned.length === 1, '工作线程已拉起但仍卡在 initialize');
    assert.equal(setupStage(manager).stage, 'starting');
    assert.throws(() => nativeCheck(manager, 'ANYUSDT'), rejectsWith('aster_wick_starting'));
    bridge.spawned[0]!.crash();
    await waitFor(() => setupStage(manager).stage === 'error', '冷启动崩溃且撤单失败进入 error');
    assert.deepEqual([...manager.busySymbols()], [], '未达 ready 且未收缩账本时 busySymbols 尚无记录');
    assert.equal(manager.isStartingOrUnverified(), true, '未核实占用的降级态必须保持 fail-closed');
    assert.throws(() => nativeCheck(manager, 'ANYUSDT'), rejectsWith('aster_wick_starting'));
  } finally {
    crashNow();
    stop();
    await manager.drain();
    await running;
    cleanDir(dir);
  }
});
