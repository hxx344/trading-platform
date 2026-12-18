// Worker-thread bridge, crash cleanup, L205 integration, and multi-venue setup lifecycle tests for cex-wick.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promiseHooks } from 'node:v8';
import { Worker } from 'node:worker_threads';
import { wickSessionHash, type WickEngine } from '../src/cex-wick/engine.ts';
import { CREDENTIALS_FILE, readFileFingerprint } from '../src/cex-wick/setup.ts';
import { openWickLedgerReader, openWickStore } from '../src/cex-wick/store.ts';
import { buildWickWorkerEngine, runWickWorker, type WickWorkerBuild } from '../src/cex-wick/worker-main.ts';
import { isWickWorkerData, WICK_WORKER_EXIT_INVALID, WICK_WORKER_KIND, type WickWorkerData, type WickWorkerLiveData } from '../src/cex-wick/worker-protocol.ts';
import type { CatchVenueAdapter } from '../src/cex-wick/venues/types.ts';
import { ContractError, accountKey, type AccountBinding } from '../src/contracts.ts';
import type { RunContext } from '../src/executor-module.ts';
import { BITGET_ACCOUNT_FILE } from '../src/live/bitget-account.ts';
import { openCexWick } from '../src/service/cex-wick.ts';
import { createSimulatedVenues } from '../src/simulation.ts';
import { WickEngineThread, wickWorkerOptions, type SpawnWickWorker, type WickWorkerLike } from '../src/service/cex-wick-thread.ts';
import { fakeBuild, type FakeEngineHandle, type FakeEngineOptions } from './fixtures/cex-wick-fake-engine.ts';

const OIL_BINANCE: AccountBinding = {
  venue: 'binance',
  environment: 'mainnet',
  accountId: '20001234',
  accountMode: 'portfolio-margin',
  credentialVersion: 1,
};

const PLAT_BITGET_UID = 'bg-plat-8899';

const tempDir = () => mkdtempSync(join(tmpdir(), 'tp-cex-wick-thread-'));
const cleanDir = (dir: string) => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } };
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(check: () => boolean, label = '条件', timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`等待超时：${label}`);
    await sleep(10);
  }
}

function workerData(dir: string): WickWorkerLiveData {
  return {
    kind: WICK_WORKER_KIND,
    dataDir: dir,
    managed: true,
    allowAutoResume: true,
    credentialsFingerprint: null,
    gate: {
      accountName: 'gate-1',
      source: 'dedicated',
      accountId: 'gate-uid-1',
      credentials: { apiKey: 'gk1', apiSecret: 'gs1' },
    },
    bitget: {
      accountName: 'bg-1',
      source: 'platform',
      accountId: PLAT_BITGET_UID,
      credentials: { apiKey: 'bk1', apiSecret: 'bs1', passphrase: 'bp1' },
    },
    binanceSource: 'dedicated',
    binanceBinding: OIL_BINANCE,
    binanceCredentials: { apiKey: 'bnk1', apiSecret: 'bns1' },
  };
}

test('#218 默认 Worker 在两所挂单列表、Gate 规则加载或 Bitget 校时期间撤权，不再发私有请求', async t => {
  const signal = new AbortController().signal;
  const variants = ['remove', 'replace', 'prepare', 'missingFingerprint', 'valid'];
  if (process.platform !== 'win32') variants.push('permissions');
  for (const variant of variants) {
    const dir = tempDir();
    const platform = join(dir, BITGET_ACCOUNT_FILE);
    const file = join(dir, CREDENTIALS_FILE);
    writeFileSync(file, 'offline-test', { mode: 0o600 });
    writeFileSync(platform, 'offline-test', { mode: 0o600 });
    const { engine: workerEngine } = buildWickWorkerEngine({
      ...workerData(dir), managed: false,
      credentialsFingerprint: readFileFingerprint(file), platformBitgetFingerprint: variant === 'missingFingerprint' ? null : readFileFingerprint(platform),
    }, {
      log: () => undefined, notify: () => undefined, onStateChange: () => undefined,
      stopped: () => false, pause: async () => undefined,
      claims: {
        claim: async () => ({ granted: [], denied: [] }), release: () => undefined,
        localBlocked: () => ({ byVenue: { gate: new Map(), bitget: new Map(), binance: new Map() }, reasonFor: () => null }),
      },
    });
    const engine = workerEngine as WickEngine;
    let release!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    const reads: string[] = [], writes: string[] = [], prepared: string[] = [];
    const mock = t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      const path = new URL(url).pathname;
      if (init.method !== 'GET') {
        writes.push(path);
        throw new Error('已发出但回执丢失');
      }
      if (path.endsWith('/contracts') || path.endsWith('/public/time')) {
        prepared.push(path);
        if (variant === 'prepare') await barrier;
        return path.endsWith('/contracts')
          ? Response.json([{ name: 'WIF_USDT', type: 'direct', status: 'trading', order_price_round: '0.001', quanto_multiplier: '1' }])
          : Response.json({ code: '00000', data: { serverTime: String(Date.now()) } });
      }
      reads.push(path);
      await barrier;
      return path.endsWith('/orders')
        ? Response.json([{ contract: 'WIF_USDT', id: '123', text: 't-cwc1', size: '10', left: '10', price: '2', status: 'open' }])
        : Response.json({ code: '00000', data: { entrustedList: [{
          symbol: 'WIFUSDT', orderId: '123', clientOid: 'cwc1', side: 'buy', size: '10', baseVolume: '0', price: '2', state: 'live', cTime: String(Date.now()),
        }] } });
    });
    try {
      // 使用真实 Worker 装配与生产适配器，仅替换 HTTP，不启动 WS。
      const orders = (['gate', 'bitget'] as const).map(venue => {
        const clientOrderId = venue === 'gate' ? 't-cwc1' : 'cwc1';
        engine.store.upsertOrder({
          venue, mode: 'live', symbol: 'WIFUSDT', clientOrderId, exchangeOrderId: '123', role: 'catch', side: 'buy',
          tier: 1, price: '2', qty: '10', filledQty: '0', accountedQty: '0', avgPrice: null, anchorPrice: '2',
          targetBps: 0, positionId: null, status: 'unknown', createdAt: 1, updatedAt: 1, closedAt: null,
        });
        return { clientOrderId, adapter: engine['adapters'][venue]! };
      });
      engine['mode'] = 'live';
      engine['status'] = 'halted';
      if (variant === 'missingFingerprint') {
        release();
        await engine.stepOnce(signal);
        await waitFor(() => !engine['reconcileInFlight']);
        assert.deepEqual(reads, []);
      } else if (variant === 'prepare') {
        let sends = 0;
        const attempts = orders.map(({ adapter, clientOrderId }) => adapter.cancelOrder('WIFUSDT', clientOrderId, {
          signal, beforeSend: () => { sends++; },
        }));
        await waitFor(() => prepared.length === 2);
        unlinkSync(file);
        release();
        for (const attempt of attempts) await assert.rejects(attempt, { kind: 'not-sent' });
        assert.equal(sends, 0);
        assert.deepEqual(reads, []);
      } else {
        await engine.stepOnce(signal);
        await waitFor(() => reads.length === 2);
        if (variant === 'remove') unlinkSync(file);
        if (variant === 'replace') writeFileSync(platform, 'replaced-offline-test');
        if (variant === 'permissions') chmodSync(file, 0o644);
        release();
        await waitFor(() => !engine['reconcileInFlight']);
        assert.equal(reads.length, 2);
      }
      assert.equal(writes.length, variant === 'valid' ? 2 : 0, variant);
      for (const { clientOrderId } of orders) {
        assert.equal(engine.store.getOrder(clientOrderId)?.status, 'unknown');
        assert.equal(engine.store.getOrder(clientOrderId)?.closedAt, null);
      }
    } finally {
      release();
      await engine.drain();
      mock.mock.restore();
      cleanDir(dir);
    }
  }
});

function inThread(build: WickWorkerBuild) {
  const spawned: { data: WickWorkerData; crash(message?: string): void; worker: WickWorkerLike }[] = [];
  const spawn: SpawnWickWorker = data => {
    const toMain = new EventEmitter();
    const toWorker = new EventEmitter();
    let dead = false;
    const deliver = (target: EventEmitter, message: unknown) => {
      const copy = structuredClone(message);
      setImmediate(() => { if (!dead) target.emit('message', copy); });
    };
    const worker: WickWorkerLike = {
      postMessage: message => { if (!dead) deliver(toWorker, message); },
      on: ((event: string, listener: (...args: unknown[]) => void) => {
        toMain.on(event, listener);
        return worker;
      }) as WickWorkerLike['on'],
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
      data,
      worker,
      crash: (message = 'worker crashed') => {
        dead = true;
        toWorker.emit('message', { type: 'stop' });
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
      const done = () => { waiters.delete(done); resolve(); };
      waiters.add(done);
      setTimeout(done, ms).unref?.();
    }),
  };
  return { ctx, stop() { stopped = true; for (const wake of [...waiters]) wake(); } };
}

function executorDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE locks (resource TEXT PRIMARY KEY, job_id TEXT NOT NULL);
    CREATE TABLE native_spread_rules (id TEXT PRIMARY KEY, json TEXT NOT NULL, ended INTEGER NOT NULL DEFAULT 0);
  `);
  return db;
}

for (const end of ['crash', 'stop']) test(`openCexWick：心跳不重复订阅退出，未到下次心跳即可处理 ${end}`, async () => {
  const dir = tempDir();
  const db = executorDb();
  const rig = inThread(fakeBuild({ mode: 'shadow' }));
  const manager = openCexWick({ executorDb: db }, dir, {
    engineThread: 'auto', spawnEngineWorker: rig.spawn, workerExitWaitMs: 500,
  }, { log: () => undefined, notify: () => undefined });
  const runner = runContext();
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  let beats = 0;
  const loop = manager.loop({
    ...runner.ctx,
    pause(ms) {
      if (ms !== 1_000) return runner.ctx.pause(ms);
      return ++beats < 64 ? Promise.resolve() : pending;
    },
  });
  try {
    // 在连续心跳的微任务内统计同一父 Promise 的订阅，避免用不稳定的 GC/RSS 阈值做断言。
    const subscriptions = new WeakMap<Promise<unknown>, number>();
    let most = 0;
    const unhook = promiseHooks.onInit((_child, parent) => {
      if (!parent || beats >= 64) return;
      const count = (subscriptions.get(parent) ?? 0) + 1;
      subscriptions.set(parent, count);
      most = Math.max(most, count);
    });
    try {
      await new Promise<void>(resolve => setImmediate(resolve));
    } finally {
      unhook();
    }
    assert.equal(beats, 64);
    assert.equal(most, 1, `同一 Promise 被重复订阅 ${most} 次`);
    await waitFor(() => manager.views.state().setup.stage === 'ready');
    if (end === 'crash') {
      rig.spawned[0]!.crash('test exit');
      await waitFor(() => manager.views.state().setup.stage === 'error');
    } else {
      let drained = false;
      void manager.drain().then(() => { drained = true; });
      await waitFor(() => drained);
    }
    assert.equal(beats, 64);
    assert.equal(rig.spawned.length, 1);
  } finally {
    release();
    runner.stop();
    await manager.drain();
    await loop;
    db.close();
    cleanDir(dir);
  }
});

test('openCexWick：运行态 Worker 每拍续约同一额度，停机释放后迟到的心跳不能再续约', async () => {
  const dir = tempDir();
  const db = executorDb();
  const rig = inThread(fakeBuild({ mode: 'live' }));
  const calls: string[] = [];
  const beats: (() => void)[] = [];
  const runner = runContext();
  const manager = openCexWick({
    config: { gate: { source: 'dedicated', accountId: 'gate-uid-1' }, binanceSource: 'oil' },
    managedGateCredentials: { apiKey: 'gk', apiSecret: 'gs' },
    oilBinanceBinding: OIL_BINANCE,
    oilBinanceCredentials: { apiKey: 'bk', apiSecret: 'bs' },
    executorDb: db,
    platformL205Arbiter: {
      checkSymbolConflict: () => ({ ok: true, blocked: false, failClosed: false, blockerModule: null, blockerKind: null, reason: null }),
      listBusySymbols: () => ({ symbols: new Map(), failClosed: false, failClosedReason: null, blockerModule: null }),
      reserveOrderQuota(input) {
        calls.push(`reserve ${input.module} ${input.ttlMs}`);
        return { ok: true, reservationId: 'quota-1', expiresAt: Date.now() + 120_000, remainingNotionalUsd: null, appliedScopeId: null };
      },
      extendQuota(id, ttl) { calls.push(`extend ${id} ${ttl}`); return true; },
      releaseQuota(id) { calls.push(`release ${id}`); return true; },
    },
  }, dir, {
    engineThread: 'auto', spawnEngineWorker: rig.spawn,
    locks: async () => ({ release() {} }), createAdapters: () => ({}), workerExitWaitMs: 500,
  }, { log() {}, notify() {} });
  const loop = manager.loop({
    ...runner.ctx,
    pause: ms => ms === 1_000 ? new Promise<void>(resolve => beats.push(resolve)) : runner.ctx.pause(ms),
  });
  try {
    await waitFor(() => manager.views.state().setup.stage === 'ready' && beats.length === 1);
    await manager.views.start({ requestId: 'test-heartbeat', mode: 'live', confirmLive: true }, 'session-1');
    const expected = ['reserve cex-wick 120000'];
    assert.deepEqual(calls, expected);
    for (let i = 0; i < 3; i++) {
      beats[i]!();
      await waitFor(() => beats.length === i + 2);
      expected.push('extend quota-1 120000');
      assert.deepEqual(calls, expected);
    }
    await manager.drain();
    expected.push('release quota-1');
    assert.deepEqual(calls, expected);
    beats[3]!();
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(calls, expected);
    assert.equal(beats.length, 4);
  } finally {
    runner.stop();
    for (const wake of beats) wake();
    await manager.drain();
    await loop;
    db.close();
    cleanDir(dir);
  }
});

test('WickEngineThread：环境变量仅保留代理（L211）、无效 workerData 退出码 2', async () => {
  const dir = tempDir();
  try {
    const opts = wickWorkerOptions(workerData(dir), {
      HTTP_PROXY: 'http://127.0.0.1:7890',
      ALL_PROXY: 'socks5://127.0.0.1:7891',
      BINANCE_SECRET: 'must-not-leak',
      PA_SESSION_SECRET: 'must-not-leak',
    });
    assert.deepEqual(opts.execArgv, []);
    assert.deepEqual(opts.env, { HTTP_PROXY: 'http://127.0.0.1:7890', ALL_PROXY: 'socks5://127.0.0.1:7891' });

    const badExit = await new Promise<number>(resolve => {
      const w = new Worker(new URL('../src/cex-wick/worker-main.ts', import.meta.url), {
        workerData: { kind: WICK_WORKER_KIND, invalid: true },
        execArgv: [],
      });
      w.once('exit', resolve);
    });
    assert.equal(badExit, WICK_WORKER_EXIT_INVALID);
  } finally {
    cleanDir(dir);
  }
});

test('WickEngineThread：真实 Worker 线程就绪、读镜像、编号写与挂起排空强杀', async () => {
  const dir = tempDir();
  try {
    const spawnFixture = (fake: FakeEngineOptions): WickWorkerLike => new Worker(
      new URL('./fixtures/cex-wick-worker-fixture.ts', import.meta.url),
      wickWorkerOptions({ ...workerData(dir), fake } as never),
    );

    const t1 = new WickEngineThread(spawnFixture({ mode: 'live', quoteSymbols: { gate: ['SOLUSDT'] } }), {
      log: () => undefined,
      notify: () => undefined,
    });
    let t2: WickEngineThread | null = null;
    try {
      assert.equal(await t1.ready, true);
      assert.deepEqual(t1.mirror?.orderSymbols.byVenue.gate, ['SOLUSDT']);

      const reply = await t1.write('start', [{ requestId: 'req-1', mode: 'shadow' }, 'sess-a']) as { status: string };
      assert.equal(reply.status, 'shadow');
      await assert.rejects(
        () => t1.write('saveConfig', [{ requestId: 'req-2', expectedRevision: 99, config: {} }, 'sess-a']),
        (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'revision_conflict',
      );
      const exit1 = await t1.waitExit(3_000);
      assert.deepEqual([exit1.controlled, exit1.terminated], [true, false]);

      // Worker whose drain hangs must be terminated and marked uncontrolled
      t2 = new WickEngineThread(spawnFixture({ hangDrain: true }), { log: () => undefined, notify: () => undefined });
      assert.equal(await t2.ready, true);
      const exit2 = await t2.waitExit(60);
      assert.deepEqual([exit2.controlled, exit2.terminated], [false, true]);
    } finally {
      if (!t1.hasExited) await t1.waitExit(50);
      if (t2 && !t2.hasExited) await t2.waitExit(50);
    }
  } finally {
    cleanDir(dir);
  }
});

test('openCexWick：Worker 崩溃后按所清理挂单、保留脏所 L205 占用并收缩干净所占用', async () => {
  const dir = tempDir();
  const db = executorDb();
  let handle: FakeEngineHandle | null = null;
  const alerts: { category: string; text: string }[] = [];
  const cancelCalls: string[] = [];

  try {
    writeFileSync(join(dir, BITGET_ACCOUNT_FILE), 'offline-platform-account', { mode: 0o600 });
    openWickStore(dir, () => 1_000, {
      gateAccountId: 'gate-uid-1',
      gateSource: 'dedicated',
      bitgetAccountId: PLAT_BITGET_UID,
      bitgetSource: 'platform',
      binanceSource: 'oil',
      binanceAccountId: OIL_BINANCE.accountId,
    }).close();

    const rig = inThread(fakeBuild({
      mode: 'live',
      forcedClaims: ['gate:WIFUSDT', 'bitget:ETHUSDT'],
      quoteSymbols: { gate: ['WIFUSDT'], bitget: ['ETHUSDT'] },
    }, h => { handle = h; }));

    const runner = runContext();
    const mgr = openCexWick({
      config: {
        gate: { source: 'dedicated', accountId: 'gate-uid-1' },
        bitget: { source: 'platform' },
        binanceSource: 'oil',
      },
      managedGateCredentials: { apiKey: 'gk', apiSecret: 'gs' },
      oilBinanceBinding: OIL_BINANCE,
      oilBinanceCredentials: { apiKey: 'bk', apiSecret: 'bs' },
      platformBitgetCredentials: () => ({
        userId: PLAT_BITGET_UID,
        apiKey: 'bg-k',
        apiSecret: 'bg-s',
        passphrase: 'bg-p',
        credentialVersion: 1,
      }),
      executorDb: db,
    }, dir, {
      engineThread: 'auto',
      spawnEngineWorker: rig.spawn,
      locks: async () => ({ release: () => undefined }),
      createAdapters: () => ({
        gate: {
          venue: 'gate',
          orderPrefix: 't-cw',
          allOpenOrdersDetailed: async () => [],
          cancelAllOpenOrders: async (symbol: string) => { cancelCalls.push(`gate:${symbol}`); },
          cancelOrder: async () => undefined as never,
        } as unknown as CatchVenueAdapter,
        bitget: {
          venue: 'bitget',
          orderPrefix: 'cw',
          allOpenOrdersDetailed: async () => {
            // Simulate ETHUSDT order still lingering on Bitget during crash recheck
            return cancelCalls.includes('recheck-bitget-clean') ? [] : [{
              venue: 'bitget',
              symbol: 'ETHUSDT',
              clientOrderId: 'cw1234',
              orderId: 'oid-1',
              side: 'buy',
              positionSide: 'BOTH',
              price: '2000',
              quantity: '0.1',
              filledQuantity: '0',
              status: 'open',
            }];
          },
          cancelAllOpenOrders: async (symbol: string) => { cancelCalls.push(`bitget:${symbol}`); },
          cancelOrder: async () => undefined as never,
        } as unknown as CatchVenueAdapter,
      }),
      crashCancelRetryDelaysMs: [1],
      workerExitWaitMs: 500,
    }, {
      log: () => undefined,
      notify: (category, text) => alerts.push({ category, text }),
    });

    const loopDone = mgr.loop(runner.ctx);
    try {
      await waitFor(() => mgr.views.state().setup.stage === 'ready' && handle !== null, 'worker ready');
      assert.equal(mgr.usesOilBinance(), true);
      assert.equal(mgr.usesPlatformBitget(), true);
      assert.equal(mgr.busySymbols().binance.has('WIFUSDT'), true);
      assert.equal(mgr.busySymbols().bitget.has('ETHUSDT'), true);
      assert.ok(mgr.platformBitgetChangeBlockers().length > 0);
      assert.ok(mgr.oilSwitchBlockers().length > 0);

      // Crash worker -> post-crash cancel runs: Gate cleans WIFUSDT (released), Bitget keeps ETHUSDT dirty (preserved)
      rig.spawned[0]!.crash('oom crash');
      await waitFor(() => mgr.views.state().setup.stage === 'error', 'post-crash error');
      assert.ok(alerts.some(a => a.category === 'cex-wick-fault' && a.text.includes('CEX 接针加急')));
      assert.ok(cancelCalls.includes('gate:WIFUSDT'));
      assert.ok(cancelCalls.includes('bitget:ETHUSDT'));
      assert.equal(mgr.busySymbols().gate.has('WIFUSDT'), false, '干净退出的 Gate 占用已回收');
      assert.equal(mgr.busySymbols().bitget.has('ETHUSDT'), true, '未核清的 Bitget 占用保持冻结');
    } finally {
      runner.stop();
      await mgr.drain();
      await loopDone;
    }
  } finally {
    db.close();
    cleanDir(dir);
  }
});

for (const change of ['remove', 'replace', 'intact']) test(`#218 更换账户取锁失败，平台 Bitget 文件 ${change}，只恢复原身份`, async () => {
  const dir = tempDir(), db = executorDb();
  const platform = join(dir, BITGET_ACCOUNT_FILE);
  const rig = inThread(fakeBuild({ mode: 'shadow' })), runner = runContext();
  const { binance } = createSimulatedVenues(Date.now);
  binance.openAccount(OIL_BINANCE.accountId, { BTCUSDT: 'hedge' });
  let interrupt = false;
  try {
    writeFileSync(platform, 'original', { mode: 0o600 });
    const mgr = openCexWick({
      oilBinanceBinding: OIL_BINANCE,
      oilBinanceCredentials: { apiKey: 'oil-bn-key', apiSecret: 'oil-bn-sec' },
      platformBitgetCredentials: () => ({
        userId: PLAT_BITGET_UID, apiKey: 'plat-bg-key', apiSecret: 'plat-bg-sec', passphrase: 'plat-bg-pass', credentialVersion: 1,
      }),
      executorDb: db,
    }, dir, {
      engineThread: 'auto', spawnEngineWorker: rig.spawn, createBinance: () => binance,
      verifyGateAccount: async () => ({ userId: 'gate-uid-88' }),
      locks: async () => {
        if (interrupt) {
          interrupt = false;
          if (change === 'remove') unlinkSync(platform);
          if (change === 'replace') writeFileSync(platform, 'different-account');
          throw new Error('lock unavailable');
        }
        return { release: () => undefined };
      },
    }, { log: () => undefined, notify: () => undefined });
    const loop = mgr.loop(runner.ctx);
    try {
      await waitFor(() => mgr.views.state().setup.stage === 'ready');
      const dual = {
        gate: { source: 'dedicated', accountName: 'gate-main', apiKey: 'gk-live', apiSecret: 'gs-live' },
        bitget: { source: 'platform', accountName: 'bg-plat' }, binanceSource: 'oil',
      };
      await mgr.views.setup(dual);
      await waitFor(() => mgr.views.state().setup.liveReady);
      const previous = rig.spawned.length;
      interrupt = true;
      await assert.rejects(mgr.views.setup({ ...dual, confirm: PLAT_BITGET_UID }), { code: 'account_locked' });
      if (change === 'intact') {
        await waitFor(() => mgr.views.state().setup.liveReady && rig.spawned.length > previous);
      } else {
        assert.equal(mgr.views.state().setup.stage, 'none');
        assert.equal(mgr.views.state().setup.liveReady, false);
        assert.equal(mgr.usesPlatformBitget(), false);
        assert.equal(rig.spawned.length, previous);
      }
    } finally { runner.stop(); await mgr.drain(); await loop; }
  } finally { db.close(); cleanDir(dir); }
});

test('openCexWick：页面录入双所+Bitget 平台复用校验、确认码更换与移除、编号收据查询', async () => {
  const dir = tempDir();
  const db = executorDb();
  let platBg: { userId: string; apiKey: string; apiSecret: string; passphrase: string; credentialVersion: number } | null = {
    userId: PLAT_BITGET_UID,
    apiKey: 'plat-bg-key',
    apiSecret: 'plat-bg-sec',
    passphrase: 'plat-bg-pass',
    credentialVersion: 1,
  };
  const rig = inThread(fakeBuild({ mode: 'shadow' }));
  const runner = runContext();
  const { binance } = createSimulatedVenues(Date.now);
  binance.openAccount(OIL_BINANCE.accountId, { BTCUSDT: 'one-way' });

  try {
    writeFileSync(join(dir, BITGET_ACCOUNT_FILE), 'offline-platform-account', { mode: 0o600 });
    const mgr = openCexWick({
      oilBinanceBinding: OIL_BINANCE,
      oilBinanceCredentials: { apiKey: 'oil-bn-key', apiSecret: 'oil-bn-sec' },
      platformBitgetCredentials: () => platBg,
      executorDb: db,
    }, dir, {
      engineThread: 'auto',
      spawnEngineWorker: rig.spawn,
      locks: async () => ({ release: () => undefined }),
      verifyGateAccount: async () => ({ userId: 'gate-uid-88' }),
      verifyBitgetAccount: async () => ({ userId: 'bg-ded-99' }),
      createBinance: () => binance,
    }, {
      log: () => undefined,
      notify: () => undefined,
    });

    const loopDone = mgr.loop(runner.ctx);
    try {
      await waitFor(() => mgr.views.state().setup.stage === 'ready', 'observe mode ready before setup');
      assert.equal(mgr.views.state().setup.observeOnly, true);
      assert.equal(mgr.views.state().setup.liveReady, false);

      // Observe mode allows shadow start, blocks live start with 409 live_credentials_required
      await assert.rejects(
        () => mgr.views.start({ requestId: 'obs-live-blocked', mode: 'live', confirmLive: true }, 'sess-obs'),
        (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'live_credentials_required',
      );
      const startedShadow = await mgr.views.start({ requestId: 'obs-shadow-start', mode: 'shadow' }, 'sess-obs') as { status: string; sessionId: string };
      assert.equal(startedShadow.status, 'shadow');
      await mgr.views.stop({ requestId: 'obs-shadow-stop', expectedSessionId: startedShadow.sessionId }, 'sess-obs');

      const dual = {
        gate: { source: 'dedicated', accountName: 'gate-main', apiKey: 'gk-live', apiSecret: 'gs-live' },
        bitget: { source: 'platform', accountName: 'bg-plat' },
        binanceSource: 'oil',
      };
      await assert.rejects(() => mgr.views.setup(dual), /Binance.*双向持仓/);
      assert.equal(existsSync(join(dir, 'cex-wick-credentials.json')), false);
      assert.equal(mgr.views.state().setup.observeOnly, true);
      binance.setPositionMode(OIL_BINANCE.accountId, 'BTCUSDT', 'hedge');
      await mgr.views.setup(dual);
      await waitFor(() => mgr.views.state().setup.stage === 'ready' && mgr.views.state().setup.liveReady, 'page setup ready');

      const s1 = mgr.views.state().setup;
      assert.equal(s1.observeOnly, false);
      assert.equal(s1.liveReady, true);
      assert.equal(s1.gate.configured, true);
      assert.equal(s1.gate.source, 'dedicated');
      assert.equal(s1.bitget.configured, true);
      assert.equal(s1.bitget.source, 'platform');
      assert.equal(s1.binanceSource, 'oil');
      assert.equal(existsSync(join(dir, 'cex-wick-credentials.json')), true);
      assert.equal(readFileSync(join(dir, 'cex-wick-credentials.json'), 'utf8').includes('gk-live'), true);

      // Worker ledger receipt lookup from main thread
      const store = openWickStore(dir);
      store.saveCommand({
        requestId: 'cmd-1',
        operation: 'start',
        digest: 'digest-1',
        state: 'accepted',
        rejectionCode: null,
        responseJson: JSON.stringify({ status: 'shadow' }),
        referenceKind: 'cex-wick-session',
        referenceId: 'cw-s-1',
        sessionDigest: wickSessionHash('sess-1'),
        acceptedAt: 1000,
      });
      store.close();
      const rec = mgr.views.tradeRequestStatus('start', 'cmd-1', 'sess-1');
      assert.equal(rec.state, 'accepted');
      const foreignRec = mgr.views.tradeRequestStatus('start', 'cmd-1', 'other-sess');
      assert.equal(foreignRec.state, 'unknown');

      // Wrong confirm rejected, valid single-venue UID confirm swaps to dedicated Bitget only
      await assert.rejects(
        () => mgr.views.setup({
          bitget: { source: 'dedicated', accountName: 'bg-ded', apiKey: 'bk2', apiSecret: 'bs2', passphrase: 'bp2' },
          binanceSource: 'dedicated',
          binanceAccountId: '30001122',
          binanceAccountMode: 'standard',
          binanceApiKey: 'bnk2',
          binanceApiSecret: 'bns2',
          confirm: 'wrong-token',
        }),
        (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'exists',
      );
      await mgr.views.setup({
        bitget: { source: 'dedicated', accountName: 'bg-ded', apiKey: 'bk2', apiSecret: 'bs2', passphrase: 'bp2' },
        binanceSource: 'dedicated',
        binanceAccountId: '30001122',
        binanceAccountMode: 'standard',
        binanceApiKey: 'bnk2',
        binanceApiSecret: 'bns2',
        confirm: PLAT_BITGET_UID,
      });
      await waitFor(() => mgr.views.state().setup.stage === 'ready' && mgr.views.state().setup.binanceSource === 'dedicated', 'swapped to dedicated');
      assert.equal(mgr.usesPlatformBitget(), false);
      assert.equal(mgr.usesOilBinance(), false);

      // Reset with verified UID removes credentials file cleanly and falls back to observe mode
      await mgr.views.reset({ confirm: 'bg-ded-99' });
      assert.equal(existsSync(join(dir, 'cex-wick-credentials.json')), false);
      await waitFor(() => mgr.views.state().setup.stage === 'ready' && mgr.views.state().setup.observeOnly, 'fallback to observe mode after reset');
      assert.equal(mgr.views.state().setup.liveReady, false);
      assert.equal(openWickLedgerReader(dir)?.command('cmd-1')?.requestId, 'cmd-1');

      platBg = null;
    } finally {
      runner.stop();
      await mgr.drain();
      await loopDone;
    }
  } finally {
    db.close();
    cleanDir(dir);
  }
});

test('openCexWick：managed 冲突检测、bitget-account.json 删除后立即拒绝 start 并触发 idle 停止降级', async () => {
  const dir = tempDir();
  const db = executorDb();
  try {
    const conflictMgr = openCexWick({
      config: {
        gate: { source: 'dedicated', accountId: 'gate-uid-1' },
        binanceSource: 'dedicated',
        binanceAccount: OIL_BINANCE,
      },
      managedGateCredentials: { apiKey: 'gk', apiSecret: 'gs' },
      managedBinanceCredentials: { apiKey: 'bn-other', apiSecret: 'bn-s' },
      oilBinanceBinding: OIL_BINANCE,
      oilBinanceCredentials: { apiKey: 'oil-k', apiSecret: 'oil-s' },
      executorDb: db,
    }, dir, { engineThread: 'main', locks: async () => ({ release: () => undefined }) }, { log: () => undefined, notify: () => undefined });
    assert.equal(conflictMgr.views.state().setup.stage, 'error');
    await conflictMgr.drain();

    const bgFile = join(dir, BITGET_ACCOUNT_FILE);
    writeFileSync(bgFile, JSON.stringify({ userId: PLAT_BITGET_UID, apiKey: 'bg-k', apiSecret: 'bg-s', passphrase: 'bg-p' }), { mode: 0o600 });
    let platBg: { userId: string; apiKey: string; apiSecret: string; passphrase: string; credentialVersion: number } | null = {
      userId: PLAT_BITGET_UID, apiKey: 'bg-k', apiSecret: 'bg-s', passphrase: 'bg-p', credentialVersion: 1,
    };

    const rig = inThread(fakeBuild({ mode: 'shadow' }));
    const runner = runContext();
    const mgr = openCexWick({
      config: {
        gate: { source: 'dedicated', accountId: 'gate-uid-1' },
        bitget: { source: 'platform' },
        binanceSource: 'oil',
      },
      managedGateCredentials: { apiKey: 'gk', apiSecret: 'gs' },
      oilBinanceBinding: OIL_BINANCE,
      oilBinanceCredentials: { apiKey: 'oil-k', apiSecret: 'oil-s' },
      platformBitgetCredentials: () => platBg,
      executorDb: db,
    }, dir, {
      engineThread: 'auto',
      spawnEngineWorker: rig.spawn,
      locks: async () => ({ release: () => undefined }),
    }, { log: () => undefined, notify: () => undefined });

    const loopDone = mgr.loop(runner.ctx);
    try {
      await waitFor(() => mgr.views.state().setup.stage === 'ready', 'managed platform bitget ready');

      unlinkSync(bgFile);
      await assert.rejects(
        () => mgr.views.start({ requestId: 'start-after-unlink', mode: 'shadow' }, 'sess-1'),
        (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'credentials_missing',
      );

      platBg = null;
      mgr.notifyPlatformBitgetChanged();
      await waitFor(() => mgr.views.state().setup.stage === 'error', 'aborted after platform bitget removed');
    } finally {
      runner.stop();
      await mgr.drain();
      await loopDone;
    }

    if (process.platform !== 'win32') {
      const unsafeDir = tempDir();
      try {
        writeFileSync(join(unsafeDir, BITGET_ACCOUNT_FILE), JSON.stringify({
          userId: PLAT_BITGET_UID, apiKey: 'bg-k', apiSecret: 'bg-s', passphrase: 'bg-p',
        }), { mode: 0o644 });
        const unsafeMgr = openCexWick({
          config: { gate: { source: 'dedicated', accountId: 'gate-uid-1' }, bitget: { source: 'platform' }, binanceSource: 'oil' },
          managedGateCredentials: { apiKey: 'gk', apiSecret: 'gs' },
          oilBinanceBinding: OIL_BINANCE,
          oilBinanceCredentials: { apiKey: 'oil-k', apiSecret: 'oil-s' },
          platformBitgetCredentials: () => ({
            userId: PLAT_BITGET_UID, apiKey: 'bg-k', apiSecret: 'bg-s', passphrase: 'bg-p', credentialVersion: 1,
          }),
          executorDb: db,
        }, unsafeDir, {
          engineThread: 'main',
          locks: async () => ({ release: () => undefined }),
        }, { log: () => undefined, notify: () => undefined });
        try {
          await assert.rejects(
            () => unsafeMgr.views.start({ requestId: 'unsafe-mode', mode: 'shadow' }, 'sess-u'),
            (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'credentials_missing',
          );
        } finally {
          await unsafeMgr.drain();
        }
      } finally {
        cleanDir(unsafeDir);
      }
    }
  } finally {
    db.close();
    cleanDir(dir);
  }
});

test('openCexWick 免 API 观察模式：损坏凭据/未结清实盘库 fail-closed、观察态崩溃不调私有撤单、workerData 校验', async () => {
  // 1) isWickWorkerData strict validation for observe mode
  assert.equal(isWickWorkerData({
    kind: WICK_WORKER_KIND,
    dataDir: '/tmp/obs',
    observeOnly: true,
    managed: false,
    allowAutoResume: true,
    credentialsFingerprint: null,
    binanceSource: 'none',
  }), true);
  assert.equal(isWickWorkerData({
    kind: WICK_WORKER_KIND,
    dataDir: '/tmp/obs',
    observeOnly: true,
    managed: true,
    allowAutoResume: true,
    credentialsFingerprint: null,
    binanceSource: 'none',
  }), false);
  assert.equal(isWickWorkerData({
    kind: WICK_WORKER_KIND,
    dataDir: '/tmp/obs',
    observeOnly: true,
    managed: false,
    allowAutoResume: true,
    credentialsFingerprint: null,
    binanceSource: 'oil',
  }), false);

  // 2) Broken credentials file on disk must NOT silently drop into observe mode; clearing recovers into observe mode
  const brokenDir = tempDir();
  const db = executorDb();
  try {
    writeFileSync(join(brokenDir, 'cex-wick-credentials.json'), '{broken json', { mode: 0o600 });
    const rig = inThread(fakeBuild({ mode: 'shadow' }));
    const runner = runContext();
    const mgr = openCexWick({ executorDb: db }, brokenDir, {
      engineThread: 'auto',
      spawnEngineWorker: rig.spawn,
      locks: async () => ({ release: () => undefined }),
    }, { log: () => undefined, notify: () => undefined });
    const loopDone = mgr.loop(runner.ctx);
    try {
      const s0 = mgr.views.state();
      assert.equal(s0.setup.observeOnly, false);
      assert.equal(s0.setup.liveReady, false);
      assert.equal(s0.setup.storedFileOnDisk, true);
      assert.equal(s0.setup.stage, 'none');
      assert.ok(s0.setup.error);

      await mgr.views.reset({ confirm: 'clear' });
      await waitFor(() => mgr.views.state().setup.stage === 'ready' && mgr.views.state().setup.observeOnly, 'recover observe mode after clearing broken file');
      assert.equal(mgr.views.state().setup.storedFileOnDisk, false);
    } finally {
      runner.stop();
      await mgr.drain();
      await loopDone;
    }

    // 3) Unsettled live ledger on disk + no credentials must fail-closed to stage=error
    const dirtyDir = tempDir();
    try {
      const s = openWickStore(dirtyDir, () => 10_000, {
        gateAccountId: 'g-1',
        gateSource: 'dedicated',
        bitgetAccountId: null,
        bitgetSource: 'dedicated',
        binanceSource: 'oil',
        binanceAccountId: OIL_BINANCE.accountId,
      });
      s.upsertPosition({
        id: 'pos-live-dirty-1',
        venue: 'gate',
        mode: 'live',
        symbol: 'WIFUSDT',
        direction: 'long_catch',
        status: 'hedged',
        catchQty: '10',
        catchAvgPrice: '2.0',
        catchClosedQty: '0',
        catchCloseAvgPrice: null,
        binanceQty: '10',
        binanceAvgPrice: '2.0',
        binanceClosedQty: '0',
        binanceCloseAvgPrice: null,
        residualQty: '0',
        catchMakerFeeRate: '0.0002',
        catchTakerFeeRate: '0.0005',
        binanceTakerFeeRate: '0.0004',
        entrySpreadBps: 50,
        exitSpreadBps: null,
        realizedPnlUsd: null,
        feesUsd: null,
        netPnlUsd: null,
        openedAt: 10_000,
        hedgedAt: 10_000,
        unwindingAt: null,
        closedAt: null,
        attentionReason: null,
        updatedAt: 10_000,
      });
      s.close();

      const dirtyMgr = openCexWick({
        oilBinanceBinding: OIL_BINANCE,
        oilBinanceCredentials: { apiKey: 'oil-k', apiSecret: 'oil-s' },
        executorDb: db,
      }, dirtyDir, {
        engineThread: 'main',
        locks: async () => ({ release: () => undefined }),
        verifyGateAccount: async creds => ({ userId: creds.apiKey === 'gk-right' ? 'g-1' : 'g-wrong' }),
      }, { log: () => undefined, notify: () => undefined });
      try {
        const st = dirtyMgr.views.state();
        assert.equal(st.setup.observeOnly, false);
        assert.equal(st.setup.stage, 'error');
        assert.match(st.setup.error ?? '', /未平实盘持仓|未结清/);

        // P1-2: setup() fails at inspectUnsettledWickDb (account mismatch) -> must reset mutating so immediate retry succeeds
        await assert.rejects(
          () => dirtyMgr.views.setup({
            gate: { source: 'dedicated', accountName: 'g-wrong', apiKey: 'gk-wrong', apiSecret: 'gs-wrong' },
            binanceSource: 'oil',
          }),
          (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'unsettled_db_account_mismatch',
        );
        assert.equal(dirtyMgr.views.state().setup.canManage, true, 'setup 校验失败后 mutating 必须复位');

        await dirtyMgr.views.setup({
          gate: { source: 'dedicated', accountName: 'g-right', apiKey: 'gk-right', apiSecret: 'gs-right' },
          binanceSource: 'oil',
        });
        assert.equal(dirtyMgr.views.state().setup.stage, 'starting');
        assert.equal(dirtyMgr.views.state().setup.gate.configured, true);
      } finally {
        await dirtyMgr.drain();
      }
    } finally {
      cleanDir(dirtyDir);
    }

    // 4) Observe-mode setup() failure during verifyDraftCredentials must keep observe engine alive
    const obsRetryDir = tempDir();
    try {
      const rigRetry = inThread(fakeBuild({ mode: 'shadow' }));
      const runnerRetry = runContext();
      let failVerify = true;
      const retryMgr = openCexWick({
        oilBinanceBinding: OIL_BINANCE,
        oilBinanceCredentials: { apiKey: 'oil-k', apiSecret: 'oil-s' },
        executorDb: db,
      }, obsRetryDir, {
        engineThread: 'auto',
        spawnEngineWorker: rigRetry.spawn,
        locks: async () => ({ release: () => undefined }),
        verifyGateAccount: async () => {
          if (failVerify) throw new ContractError(400, 'invalid_key', 'Gate API Key 无效');
          return { userId: 'g-ok' };
        },
      }, { log: () => undefined, notify: () => undefined });
      const loopDoneRetry = retryMgr.loop(runnerRetry.ctx);
      try {
        await waitFor(() => retryMgr.views.state().setup.stage === 'ready' && retryMgr.views.state().setup.observeOnly, 'observe ready');
        await assert.rejects(
          () => retryMgr.views.setup({
            gate: { source: 'dedicated', accountName: 'g-1', apiKey: 'bad-k', apiSecret: 'bad-s' },
            binanceSource: 'oil',
          }),
          /Gate API Key 无效/,
        );
        assert.equal(retryMgr.views.state().setup.observeOnly, true);
        assert.equal(retryMgr.views.state().setup.canManage, true);
        failVerify = false;
        await retryMgr.views.setup({
          gate: { source: 'dedicated', accountName: 'g-1', apiKey: 'ok-k', apiSecret: 'ok-s' },
          binanceSource: 'oil',
        });
        await waitFor(() => retryMgr.views.state().setup.stage === 'ready' && retryMgr.views.state().setup.liveReady, 'upgraded after retry');
      } finally {
        runnerRetry.stop();
        await retryMgr.drain();
        await loopDoneRetry;
      }
    } finally {
      cleanDir(obsRetryDir);
    }

    // 5) Direct buildWickWorkerEngine(observeOnly) builds a real observe engine that rejects live start
    const realBuildDir = tempDir();
    try {
      const parts = buildWickWorkerEngine({
        kind: WICK_WORKER_KIND,
        dataDir: realBuildDir,
        observeOnly: true,
        managed: false,
        allowAutoResume: false,
        credentialsFingerprint: null,
        binanceSource: 'none',
      }, {
        log: () => undefined,
        notify: () => undefined,
        onStateChange: () => undefined,
        stopped: () => false,
        pause: async () => undefined,
        claims: {
          claim: async () => ({ granted: [], denied: [] }),
          release: () => undefined,
          localBlocked: () => ({
            byVenue: { gate: new Map(), bitget: new Map(), binance: new Map() },
            reasonFor: () => null,
          }),
        },
      });
      try {
        await parts.engine.initialize(new AbortController().signal);
        assert.equal(parts.engine.stateView().observeOnly, true);
        assert.equal(parts.engine.stateView().account.binanceSource, 'none');
        await assert.rejects(
          () => parts.engine.start({ requestId: 'real-build-live', mode: 'live', confirmLive: true }, 'sess-rb'),
          (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'live_credentials_required',
        );
      } finally {
        await parts.engine.drain();
      }
    } finally {
      cleanDir(realBuildDir);
    }

    // 6) Worker crash in observe mode skips private order cancellation cleanly
    const crashDir = tempDir();
    try {
      const cancelCalls: string[] = [];
      const rig2 = inThread(fakeBuild({ mode: 'shadow' }));
      const runner2 = runContext();
      const crashMgr = openCexWick({ executorDb: db }, crashDir, {
        engineThread: 'auto',
        spawnEngineWorker: rig2.spawn,
        locks: async () => ({ release: () => undefined }),
        createAdapters: () => {
          cancelCalls.push('should-not-create-adapters-for-observe-crash');
          return {};
        },
        workerExitWaitMs: 500,
      }, { log: () => undefined, notify: () => undefined });
      const loopDone2 = crashMgr.loop(runner2.ctx);
      try {
        await waitFor(() => crashMgr.views.state().setup.stage === 'ready' && rig2.spawned.length === 1, 'observe worker ready');
        assert.equal(rig2.spawned[0]!.data.observeOnly, true);
        rig2.spawned[0]!.crash('observe oom');
        await waitFor(() => crashMgr.views.state().setup.stage === 'error', 'observe worker error after crash');
        assert.deepEqual(cancelCalls, []);
      } finally {
        runner2.stop();
        await crashMgr.drain();
        await loopDone2;
      }
    } finally {
      cleanDir(crashDir);
    }
  } finally {
    db.close();
    cleanDir(brokenDir);
  }
});
