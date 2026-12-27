import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createOptionsClient } from '../src/options/client.ts';
import { createOptionsEngine } from '../src/options/engine.ts';
import { createOptionMarket } from '../src/options/market.ts';
import { openOptionsStore } from '../src/options/store.ts';
import { DEFAULT_ESTIMATES } from '../src/options/strategy.ts';
import { openCockpit, type CockpitRuntime } from '../src/service/cockpit-wiring.ts';
import { KILL_SWITCH_CONFIRM_PHRASE, type KillSwitchEvent } from '../src/service/kill-switch.ts';
import { optionsViews } from '../src/service/options.ts';
import { createOrderBencher, ORDER_BENCH_PENDING_KEY } from '../src/varlighter/order-bench.ts';
import type { OrderOutcome } from '../src/varlighter/orders.ts';
import { openVarLighterStore, VARLIGHTER_FILE } from '../src/varlighter/store.ts';
import { SESSION, bindAccounts, createHarness, openIntent, previewAndConfirm, settle } from './harness.ts';
import { makeTempDir, removeTempDir } from './helpers/temp-dir.ts';
import { FakeOptions, FRIDAY, UID } from './options-fake.ts';

function stop(cockpit: CockpitRuntime, module: string, requestId: string = randomUUID()) {
  return cockpit.views.killSwitch({ confirmPhrase: KILL_SWITCH_CONFIRM_PHRASE, modules: [module], requestId }, SESSION);
}

function unknown(event: KillSwitchEvent) {
  assert.equal(event.allConfirmedStopped, false);
  assert.equal(event.summary.unknown, 1);
  assert.equal(event.summary.cancelled, 0);
  assert.equal(event.modules[0].status, 'unknown');
  assert.equal(event.modules[0].cancelledCount, 0);
}

function confirmed(event: KillSwitchEvent) {
  assert.equal(event.allConfirmedStopped, true, JSON.stringify(event.modules));
  assert.equal(event.modules[0].status, 'cancelled');
  assert.equal(event.modules[0].cancelledCount, 1);
}

async function until(check: () => boolean) {
  const deadline = Date.now() + 5_000;
  while (!check()) {
    assert.ok(Date.now() < deadline, '等待离线引擎推进超时');
    await delay(5);
  }
}

async function lead(t: TestContext, moduleTimeoutMs: number) {
  const h = createHarness({ budgets: { cancelAttempts: 1 } });
  const cockpit = openCockpit({ dir: h.dir, executor: h.ex, moduleTimeoutMs, log() {} });
  t.after(() => { cockpit.close(); h.dispose(); });
  bindAccounts(h.ex);
  const { jobId } = await previewAndConfirm(h, openIntent({ orderType: 'limit', limitPrice: '69.00' }));
  await h.ex.tick();
  const view = () => h.ex.jobView(jobId);
  assert.equal(view().legs[0].operation?.state, 'open');
  return { h, cockpit, jobId, view };
}

test('#248 双腿只写停止请求，延迟撤单超时保留锁和原回执，重试等执行器结清', async t => {
  const { h, cockpit, jobId, view } = await lead(t, 300);
  const id = randomUUID();
  unknown(await stop(cockpit, 'executor-jobs', id));
  assert.equal(view().stopRequested, true);
  assert.equal(view().locked, true);
  assert.equal(view().legs[0].operation?.state, 'open');
  assert.equal(h.binance.calls.cancel, 0);

  const retry = stop(cockpit, 'executor-jobs');
  await until(() => view().events.filter(e => e.type === 'stop-requested').length === 2);
  const ended = await settle(h, jobId);
  assert.equal(ended.status, 'stopped');
  assert.equal(ended.legs[0].operation?.state, 'canceled');
  confirmed(await retry);
  const replay = await stop(cockpit, 'executor-jobs', id);
  unknown(replay);
  assert.equal(replay.replayed, true);
  assert.equal(h.binance.calls.cancel, 1);
  assert.equal(h.bybit.calls.place, 0);
});

test('#248 双腿撤单未送达转 attention 后，重试仍核对锁和原单，人工确认不抹去未结委托', async t => {
  const { h, cockpit, jobId, view } = await lead(t, 150);
  h.binance.inject({ operation: 'cancel', mode: 'lost-request', times: 5 });
  const pending = stop(cockpit, 'executor-jobs');
  await until(() => view().stopRequested);
  const ended = await settle(h, jobId, { stepMs: 10_000 });
  assert.equal(ended.status, 'attention');
  assert.equal(ended.locked, true);
  assert.equal(ended.legs[0].operation?.state, 'open');
  assert.deepEqual(h.ex.unfinished(), []);
  unknown(await pending);
  unknown(await stop(cockpit, 'executor-jobs'));
  h.ex.acknowledge(jobId, randomUUID(), SESSION);
  assert.equal(view().locked, false);
  unknown(await stop(cockpit, 'executor-jobs'));
  assert.equal(h.binance.arrived.cancel, 0);
  assert.equal(h.bybit.calls.place, 0);
});

test('#248 双腿撤单前部分成交，委托已终结仍保留持锁残腿，人工交接后重试才空闲', async t => {
  const { h, cockpit, jobId, view } = await lead(t, 150);
  h.binance.fillResting(view().legs[0].operation!.clientOrderId, '0.3');
  const pending = stop(cockpit, 'executor-jobs');
  await until(() => view().stopRequested);
  const ended = await settle(h, jobId);
  assert.equal(ended.status, 'attention');
  assert.equal(ended.legs[0].operation?.state, 'canceled');
  assert.equal(ended.locked, true);
  unknown(await pending);
  unknown(await stop(cockpit, 'executor-jobs'));
  h.ex.acknowledge(jobId, randomUUID(), SESSION);
  const retry = await stop(cockpit, 'executor-jobs');
  assert.equal(retry.allConfirmedStopped, true);
  assert.equal(retry.modules[0].status, 'idle');
  assert.equal(h.binance.calls.place, 1);
  assert.equal(h.bybit.calls.place, 0);
});

test('#248 双腿撤单应答丢失，挂单消失尚未按原号核实仍为未知', async t => {
  const { h, cockpit, view } = await lead(t, 150);
  h.binance.inject({ operation: 'cancel', mode: 'lost-response' });
  const pending = stop(cockpit, 'executor-jobs');
  await until(() => view().stopRequested);
  await h.ex.tick();
  assert.equal(h.binance.arrived.cancel, 1);
  assert.equal(view().locked, true);
  assert.equal(view().legs[0].operation?.state, 'open');
  unknown(await pending);
});

function options(t: TestContext, moduleTimeoutMs?: number) {
  const dir = makeTempDir('tp-stop-options-');
  const start = Date.now(), now = () => FRIDAY + Date.now() - start;
  const fake = new FakeOptions(now);
  const client = createOptionsClient({ credentials: { apiKey: 'offline', apiSecret: 'offline' }, fetchImpl: fake.fetch });
  const store = openOptionsStore(join(dir, 'options.sqlite'));
  const engine = createOptionsEngine({
    client, market: createOptionMarket(client, { now }), store, uid: UID, now, sleep: () => delay(2), pollMs: 20,
    // Use production sampler timing for the successful path. Speed up the unresolved case.
    ...(moduleTimeoutMs && { sampleMs: 40 }),
    settings: { maxRiskUsd: 50_000, maxMarginUsd: 50_000, legQty: '1', strategyMode: 'iron_condor', orderTimeoutMs: 30_000, estimates: DEFAULT_ESTIMATES },
  });
  const views = optionsViews(engine);
  const cockpit = openCockpit({ dir, moduleTimeoutMs, log() {}, options: { running: () => true, views } });
  t.after(async () => { cockpit.close(); await engine.close(); store.close(); removeTempDir(dir); });
  return { fake, engine, cockpit, views, store };
}

test('#248 期权停发标记和主库同时写失败，重试须再次持久化定时停发', async t => {
  const { store, cockpit, views } = options(t, 250);
  await views.autoOpen({ enabled: true, requestId: randomUUID() }, SESSION);
  const { save, markScheduleStopped } = store;
  const fail = () => { throw new Error('offline disk full'); };
  const savedEnabled = () => (store.load() as { schedule: { enabled: boolean } }).schedule.enabled;
  store.markScheduleStopped = fail;
  store.save = fail;
  try {
    for (let i = 0; i < 2; i++) {
      const result = await stop(cockpit, 'options');
      assert.equal(result.allConfirmedStopped, false);
      assert.equal(result.modules[0].status, 'failed');
      assert.equal(result.modules[0].pausedCount, 0);
      assert.equal(views.state().schedule.enabled, false);
      assert.equal(savedEnabled(), true);
      assert.equal(store.scheduleStopPending(), false);
    }
  } finally {
    store.save = save;
    store.markScheduleStopped = markScheduleStopped;
  }
  const retry = await stop(cockpit, 'options');
  assert.equal(retry.allConfirmedStopped, true);
  assert.equal(retry.modules[0].pausedCount, 1);
  assert.equal(savedEnabled(), false);
  assert.equal(store.scheduleStopPending(), false);
});

for (const fill of ['rest', 'invisible'] as const) {
  test(`#248 期权 stopTask 后核对原任务和委托，${fill === 'rest' ? '已撤清才确认' : '查无转 recovery_needed 后仍可重试'}`, async t => {
    const { fake, engine, cockpit, views } = options(t, fill === 'rest' ? undefined : 250);
    fake.fillMode = fill;
    await views.autoOpen({ enabled: true, requestId: randomUUID() }, SESSION);
    const plan = await engine.createPlan({ operation: 'open' });
    const { taskId } = await engine.startTask({ planId: plan.planId, requestId: randomUUID(), confirmLive: true });
    await until(() => fake.orders.size === 2);
    const result = await stop(cockpit, 'options');
    assert.equal(views.state().schedule.enabled, false);
    assert.equal(engine.state().tasks[taskId].stopRequested, true);
    if (fill === 'invisible') {
      unknown(result);
      await until(() => engine.state().tasks[taskId].status === 'recovery_needed');
      assert.ok(views.state().reconciliation.pendingOrders > 0);
      unknown(await stop(cockpit, 'options'));
      for (const order of fake.orders.values()) order.visible = true;
      await engine.reconcileOnce();
      const retry = await stop(cockpit, 'options');
      assert.equal(retry.allConfirmedStopped, true);
      assert.equal(retry.modules[0].status, 'idle');
    } else {
      confirmed(result);
      assert.equal(result.modules[0].pausedCount, 1);
    }
    assert.equal(engine.state().tasks[taskId].status, 'stopped');
    assert.equal(views.state().reconciliation.pendingOrders, 0);
    assert.ok([...fake.orders.values()].every(o => o.status === 'Cancelled' && o.side === 'Buy'));
    assert.equal(fake.creates, 2);
  });
}

test('#248 期权 RFQ 撤销明确被拒时保留原询价，立即报失败且不计撤单', async t => {
  const { fake, engine, cockpit, views } = options(t, 250);
  await engine.createRfq({ requestId: randomUUID(), confirmLive: true });
  fake.rfqWrite = 'refused';
  const event = await stop(cockpit, 'options');
  assert.equal(event.allConfirmedStopped, false);
  assert.equal(event.modules[0].status, 'failed');
  assert.equal(event.modules[0].cancelledCount, 0);
  assert.equal(views.rfq().rfq?.status, 'Active');
  assert.equal(fake.calls.filter(c => c.path === '/v5/rfq/cancel-rfq').length, 1);
});

test('#248 期权 RFQ 撤销请求已送达，CancelUnknown 仍要等待原询价核实', async t => {
  const { fake, engine, cockpit, views } = options(t, 150);
  await engine.createRfq({ requestId: randomUUID(), confirmLive: true });
  unknown(await stop(cockpit, 'options'));
  assert.equal(views.rfq().rfq?.status, 'CancelUnknown');
  assert.equal(fake.rfq?.status, 'Canceled');
  await engine.rfqTick();
  assert.equal(views.rfq().finished, true);
  assert.equal((await stop(cockpit, 'options')).allConfirmedStopped, true);
  assert.equal(fake.calls.filter(c => c.path === '/v5/rfq/cancel-rfq').length, 1);
});

function bench(t: TestContext, moduleTimeoutMs: number, broken = false) {
  const dir = makeTempDir('tp-stop-bench-');
  const store = openVarLighterStore(join(dir, VARLIGHTER_FILE));
  if (broken) store.setState(ORDER_BENCH_PENDING_KEY, { invalid: true }, FRIDAY);
  const market = {
    venue: 'lighter' as const, symbol: 'NVDA', name: 'NVDA', id: 110, mark: 182, index: 182,
    fundingHourly: 0, sizeDecimals: 2, priceDecimals: 2, minBase: 0.01, minQuote: 10, takerFeeBps: 0,
  };
  let release!: (result: OrderOutcome) => void;
  const response = new Promise<OrderOutcome>(resolve => { release = resolve; });
  let places = 0, stops = 0;
  const engine = createOrderBencher({
    store, now: () => FRIDAY, monoNow: () => 1, stopped: () => false, stopSignal: new AbortController().signal, log() {},
    keys: {
      read: () => ({ keys: { lighter: { accountIndex: 1, apiKeyIndex: 1, privateKey: 'offline' } }, problem: null }),
      view: () => ({ lighter: true, rh: false, entropy: false, entropy_scalp: false }),
      accounts: () => ({}), set: () => assert.fail(), remove: () => assert.fail(),
    },
    fetchImpl: async () => new Response('{}'),
    trader: () => ({ place: async () => { places++; return response; }, resolve: async () => assert.fail('急停不代替独立查单') }),
    venueProblem: () => null, markets: () => [market], market: () => market,
    quote: () => ({ bid: 182, ask: 182.2, at: FRIDAY }), hasActivePosition: () => false, privateWsSubscribed: () => false,
  });
  const cockpit = openCockpit({
    dir, moduleTimeoutMs, log() {},
    dexForward: {
      page: async req => {
        if (req.method === 'GET' && req.path === 'report-summary') return { status: 200, body: { live: null, scalp: null, arb: null } };
        if (req.method === 'GET' && req.path === 'maker') return { status: 200, body: { config: { on: false } } };
        if (req.method === 'GET' && req.path === 'double-maker') return { status: 200, body: { config: { enabled: false }, state: { pairs: {} } } };
        if (req.method === 'GET' && req.path === 'order-bench') return { status: 200, body: engine.view() };
        assert.equal(req.path, 'order-bench/stop');
        assert.equal(req.method, 'POST');
        const body = engine.stop(req.body);
        stops++;
        assert.equal(body.active?.status, 'running');
        return { status: 200, body };
      },
    },
  });
  t.after(async () => {
    cockpit.close();
    release({ kind: 'unknown', reason: 'cleanup' });
    await engine.idle();
    store.close();
    removeTempDir(dir);
  });
  return { cockpit, engine, release, places: () => places, stops: () => stops, persisted: () => store.state(ORDER_BENCH_PENDING_KEY) };
}

for (const outcome of ['cancelled', 'unknown', 'filled'] as const) {
  test(`#248 下单测速 stop 返回 HTTP 200 且仍 active，按原 runId 等待探针 ${outcome}`, async t => {
    const b = bench(t, outcome === 'cancelled' ? 2_000 : 150);
    const runId = b.engine.start({ venue: 'lighter', symbol: 'NVDA', confirmed: true, count: 2 }).active!.id;
    await until(() => b.places() === 1);
    const pending = stop(b.cockpit, 'dex');
    await until(() => b.stops() === 1);
    assert.equal(b.engine.view().active?.id, runId);
    assert.equal(b.engine.view().pending.length, 1);
    if (outcome !== 'cancelled') {
      if (outcome === 'unknown') {
        unknown(await pending);
        assert.equal(b.engine.view().active?.id, runId);
        b.release({ kind: 'unknown', reason: '模拟回报丢失' });
      } else {
        b.release({ kind: 'done', filledQty: 0.01, avgPrice: 176, note: '意外成交' });
        unknown(await pending);
      }
      await until(() => !b.engine.view().active);
      const [item] = b.engine.view().pending;
      assert.equal(item.status, outcome);
      unknown(await stop(b.cockpit, 'dex'));
      assert.deepEqual(b.persisted(), [item]);
      await b.engine.settle({ ...item, confirm: String(item.clientId) });
      assert.deepEqual(b.persisted(), []);
      const run = b.engine.view().history[0];
      assert.equal(outcome === 'unknown' ? run.unknownOutcome : run.unexpectedFill, true);
      const checked = await stop(b.cockpit, 'dex');
      assert.equal(checked.allConfirmedStopped, true);
      assert.equal(checked.modules[0].status, 'idle');
      assert.equal(checked.modules[0].cancelledCount, 0);
    } else {
      b.release({ kind: 'done', filledQty: 0, avgPrice: null, note: '交易所撤销：canceled', confirmSource: 'rest' });
      confirmed(await pending);
      assert.equal(b.engine.view().history[0].id, runId);
      assert.equal(b.engine.view().history[0].status, 'stopped');
      assert.deepEqual(b.engine.view().pending, []);
    }
    assert.equal(b.places(), 1);
    assert.equal(b.stops(), 1);
  });
}

test('#248 测速账本损坏即使无 active 且 pending 为空也不能确认停机', async t => {
  const b = bench(t, 150, true);
  assert.equal(b.engine.view().ledgerUnavailable, true);
  unknown(await stop(b.cockpit, 'dex'));
  assert.equal(b.stops(), 0);
});

test('P0-2: 仅 double-maker 实盘开启且有在簿单时触发全局急停，自动关停并轮询确认撤清；未撤清报 unknown', async t => {
  const dir = makeTempDir('tp-stop-dm-');
  let dmEnabled = true;
  let dmRestingCount = 2;
  let releaseCancel = false;
  const posts: Array<{ path: string; body: unknown }> = [];
  const cockpit = openCockpit({
    dir,
    moduleTimeoutMs: 250,
    log() {},
    dexForward: {
      page: async req => {
        if (req.method === 'GET' && req.path === 'report-summary') return { status: 200, body: { live: null, scalp: null, arb: null } };
        if (req.method === 'GET' && req.path === 'maker') return { status: 200, body: { config: { on: false }, activeOrders: [], liveStatus: { pendingReconcilePairs: [] } } };
        if (req.method === 'GET' && req.path === 'order-bench') return { status: 200, body: { active: null, pending: [], history: [] } };
        if (req.method === 'GET' && req.path === 'double-maker') {
          if (!dmEnabled && releaseCancel) dmRestingCount = 0;
          return {
            status: 200,
            body: {
              config: { enabled: dmEnabled },
              state: {
                pairs: {
                  'xyz:NVDA|lighter:NVDA': {
                    phase: dmRestingCount > 0 ? 'quoting_dual' : 'idle',
                    orders: dmRestingCount > 0
                      ? [{ clientId: 101, status: 'resting' }, { clientId: 102, status: 'canceling' }]
                      : [],
                  },
                },
              },
            },
          };
        }
        if (req.method === 'POST' && req.path === 'double-maker/config') {
          posts.push({ path: req.path, body: req.body });
          dmEnabled = Boolean((req.body as { enabled?: boolean })?.enabled);
          return { status: 200, body: { enabled: dmEnabled } };
        }
        return assert.fail(`unexpected request ${req.method} ${req.path}`);
      },
    },
  });
  t.after(() => { cockpit.close(); removeTempDir(dir); });

  // 1) double-maker 已发关停，但在簿挂单尚未撤清 -> 绝不误报 idle/paused，必须报 unknown
  const unconfirmed = await stop(cockpit, 'dex');
  assert.equal(unconfirmed.allConfirmedStopped, false);
  assert.equal(unconfirmed.modules[0]?.status, 'unknown');
  assert.deepEqual(posts, [{ path: 'double-maker/config', body: { enabled: false } }]);

  // 2) 挂单撤清后重试全局急停 -> 确认撤清闭环
  dmEnabled = true;
  dmRestingCount = 2;
  releaseCancel = true;
  const ok = await stop(cockpit, 'dex');
  assert.equal(ok.allConfirmedStopped, true);
  assert.equal(ok.modules[0]?.status, 'cancelled');
  assert.equal(ok.modules[0]?.pausedCount, 1);
  assert.equal(ok.modules[0]?.cancelledCount, 1);
});

test('P0-2: GET maker 超时（makerMissing）时急停走免会话锁 maker/stop { emergency: true } 并轮询确认撤清', async t => {
  const dir = makeTempDir('tp-stop-maker-missing-');
  let getMakerCalls = 0;
  let makerOn = true;
  let activeOrders = [{ id: 'mko-1', status: 'resting' }];
  const postCalls: Array<{ path: string; body: unknown }> = [];
  const cockpit = openCockpit({
    dir,
    moduleTimeoutMs: 500,
    log() {},
    dexForward: {
      page: async req => {
        if (req.method === 'GET' && req.path === 'report-summary') return { status: 200, body: { live: null, scalp: null, arb: null } };
        if (req.method === 'GET' && req.path === 'double-maker') return { status: 200, body: { config: { enabled: false }, state: { pairs: {} } } };
        if (req.method === 'GET' && req.path === 'order-bench') return { status: 200, body: { active: null, pending: [], history: [] } };
        if (req.method === 'GET' && req.path === 'maker') {
          getMakerCalls++;
          if (getMakerCalls === 1) {
            return { status: 504, body: { error: 'maker view timeout' } };
          }
          return {
            status: 200,
            body: { mode: 'live', config: { on: makerOn, mode: 'live' }, activeOrders, liveStatus: { pendingReconcilePairs: [] } },
          };
        }
        if (req.method === 'POST' && req.path === 'maker/config') {
          return { status: 409, body: { code: 'session_conflict', message: '会话不匹配' } };
        }
        if (req.method === 'POST' && req.path === 'maker/stop') {
          postCalls.push({ path: req.path, body: req.body });
          assert.deepEqual(req.body, { emergency: true });
          makerOn = false;
          activeOrders = [];
          return { status: 200, body: { on: false, mode: 'live' } };
        }
        return assert.fail(`unexpected request ${req.method} ${req.path}`);
      },
    },
  });
  t.after(() => { cockpit.close(); removeTempDir(dir); });

  const res = await stop(cockpit, 'dex');
  assert.equal(postCalls.length, 1);
  assert.deepEqual(postCalls[0], { path: 'maker/stop', body: { emergency: true } });
  // 首轮 GET maker 504 记录了 errors，但写请求成功走 emergency stop 而非 409 session_conflict，再次触发急停即完全 idle 确认
  assert.equal(makerOn, false);
  assert.equal(activeOrders.length, 0);
  const verifyIdle = await stop(cockpit, 'dex');
  assert.equal(verifyIdle.allConfirmedStopped, true);
  assert.equal(verifyIdle.modules[0]?.status, 'idle');
});
