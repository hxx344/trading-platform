// DEX 价差下单测速（src/varlighter/order-bench.ts，docs/dexspread.md 第 26 节，R3）：
// 覆盖远价 IOC 限价与 $30 硬上限校验、monoNow/baseline/账户模式采集、前置拒单排除与 3 连拒中止、
// 意外成交与结果未知立即中止告警（L039/L212）、runId 绑定停止（L202）、同标的实盘持仓隔离、
// clientId >= 2^46 跨重启持久且不污染 entropy_cost，以及通过 openVarLighter + localDexForward 的路由闭环。
import test, { type TestContext } from 'node:test';
import { agentResponse } from './fixtures/dex-agent.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { closeServer, listenServer, loginCookie } from './helpers/http-server.ts';
import { makeTempDir, removeTempDir, withTempDir } from './helpers/temp-dir.ts';
import { dexCommandKey, type DexCommandWrite } from '../src/dex/command-write.ts';
import { COMMAND_RETENTION_MS, createDexCommandStore } from '../src/dex/command-store.ts';
import { dexCommandFixtureId } from './dex-command-fixture.ts';
import type { TradeRequestStatus } from '../src/trade-request.ts';
import { openVarLighter, varLighterViews, localDexForward } from '../src/dex/host.ts';
import { dexHttp } from '../src/dex/http.ts';
import { createDexClient } from '../src/dex/ipc.ts';
import { createDexServer } from '../src/dex/server.ts';
import { createExecutorServer } from '../src/http.ts';
import { registerModuleHttp } from '../src/module-routes.ts';
import { ENTROPY_ENDPOINTS, LIGHTER_ENDPOINTS, type SocketLike } from '../src/varlighter/feeds.ts';
import { LIVE_SETTINGS_KEY, type LivePosition } from '../src/varlighter/live.ts';
import { createLiveKeysStore } from '../src/varlighter/livekeys.ts';
import { pairKey, type MarketSpec, type PairInfo } from '../src/varlighter/model.ts';
import {
  BENCH_CLIENT_ID_BASE,
  ORDER_BENCH_HISTORY_KEY,
  ORDER_BENCH_PENDING_KEY,
  ORDER_BENCH_REVIEWED_KEY,
  ORDER_BENCH_RUNTIME_KEY,
  OrderBenchError,
  classifyBenchOutcome,
  computeProbeOrder,
  createOrderBencher,
  readOrderBenchRequest,
  summarizeBenchProbes,
} from '../src/varlighter/order-bench.ts';
import { createEntropyTrader, type OrderOutcome, type ResolveOutcome, type VenueOrder, type VenueTrader } from '../src/varlighter/orders.ts';
import { openVarLighterStore, VARLIGHTER_FILE } from '../src/varlighter/store.ts';
import type { OrderBenchProbeView, OrderBenchReceiptView, OrderBenchRunView, OrderBenchVenue, OrderBenchView } from '../src/varlighter/views.ts';
import { createHarness } from './harness.ts';

const T0 = Date.parse('2026-11-28T10:00:00Z');
const ENTROPY_KEY = '0x' + '11'.repeat(32);
const ADDRESS = '0x00000000000000000000000000000000000000ab';
const LIGHTER_KEY = 'ab'.repeat(40);

const MARKET_NVDA = (venue: OrderBenchVenue, extra: Partial<MarketSpec> = {}): MarketSpec => ({
  venue,
  symbol: 'NVDA',
  name: 'NVIDIA',
  id: venue === 'entropy' ? 2 : 110,
  ...(venue === 'entropy' ? { coin: 'io:NVDA' } : {}),
  mark: 182.15,
  index: 182.15,
  fundingHourly: 0,
  sizeDecimals: 2,
  priceDecimals: 2,
  minBase: 0.01,
  minQuote: 10,
  takerFeeBps: 0,
  ...extra,
});
const MARKET_BTC = (venue: OrderBenchVenue): MarketSpec => ({
  venue,
  symbol: 'BTC',
  name: 'Bitcoin',
  id: 1,
  mark: 98_500,
  index: 98_500,
  fundingHourly: 0,
  sizeDecimals: 3,
  priceDecimals: 1,
  minBase: 0.001,
  minQuote: 10,
  takerFeeBps: 0,
});

function setupKeys(dir: string) {
  const keys = createLiveKeysStore(dir);
  keys.set('entropy', { address: ADDRESS, privateKey: ENTROPY_KEY });
  keys.set('lighter', { accountIndex: 1001, apiKeyIndex: 4, privateKey: LIGHTER_KEY });
  keys.set('rh', { accountIndex: 2002, apiKeyIndex: 4, privateKey: LIGHTER_KEY });
  return keys;
}

async function waitDone(viewFn: () => OrderBenchView, timeoutMs = 4_000): Promise<OrderBenchView> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const view = viewFn();
    if (!view.active) return view;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('等待下单测速完成超时');
}

function recoveryFixture(t: TestContext) {
  const dir = makeTempDir('dex-legacy-gap-'), file = path.join(dir, VARLIGHTER_FILE);
  const store = openVarLighterStore(file), keys = setupKeys(dir);
  t.after(() => { store.close(); removeTempDir(dir); });
  const make = () => createOrderBencher({
    store, keys, now: () => T0, monoNow: () => 1, stopped: () => false, stopSignal: new AbortController().signal, log() {},
    fetchImpl: async () => assert.fail('未决期间不能访问交易所'), trader: () => assert.fail('未决期间不能发单'),
    venueProblem: () => null, markets: venue => [MARKET_NVDA(venue)], market: venue => MARKET_NVDA(venue),
    quote: () => ({ bid: 182, ask: 182.2, at: T0 }), hasActivePosition: () => false, privateWsSubscribed: () => false,
  });
  // v0.133.0 only writes runtime.lastClientId and the completed run. It never touches the newer ledger.
  const legacyRun = (id: number, classification: OrderBenchProbeView['classification'], venue: 'lighter' | 'rh' = 'lighter'): OrderBenchRunView => {
    const probe: OrderBenchProbeView = { seq: 1, sentAt: T0, clientId: id, cloid: null, bid: 182, ask: 182.2, limit: 180, qty: 0.01,
      notionalUsd: 1.8, prepMs: 2, httpMs: 8, totalMs: 10, confirmSource: classification === 'unknown' ? null : 'sync',
      submitTransport: 'http', classification, status: classification };
    return { id: `ob-${T0.toString(36)}-${id}`, venue, venueName: venue === 'rh' ? 'Lighter RH' : 'Lighter', symbol: 'NVDA', method: 'far_ioc',
      count: 1, intervalMs: 500, offsetBps: 300, note: '', startedAt: T0, finishedAt: T0, infoRttMs: null, accountMode: null,
      accountModeLabel: null, privateWsSubscribed: false, status: classification === 'filled' || classification === 'unknown' ? 'aborted' : 'completed',
      unexpectedFill: classification === 'filled', unknownOutcome: classification === 'unknown', error: null, summary: summarizeBenchProbes([probe]), probes: [probe] };
  };
  const legacyWrite = (lastClientId: number, runs: OrderBenchRunView[]) => {
    store.setState(ORDER_BENCH_RUNTIME_KEY, { lastClientId }, T0);
    store.setState(ORDER_BENCH_HISTORY_KEY, runs, T0);
  };
  return { store, file, make, legacyRun, legacyWrite };
}

test('测速受理和运行起点一起持久化，发送前崩溃也能查到中止，不重复派发', async t => {
  const dir = makeTempDir('dex-bench-acceptance-');
  const file = path.join(dir, VARLIGHTER_FILE), snapshot = path.join(dir, 'before-probes.sqlite');
  const keys = setupKeys(dir), store = openVarLighterStore(file);
  let releaseBaseline!: (value: Response) => void;
  const baseline = new Promise<Response>(resolve => { releaseBaseline = resolve; });
  let sends = 0;
  const trader: VenueTrader = { async place() { sends++; throw new Error('测试应在送单前中止'); }, async resolve() { throw new Error('没有探针'); } };
  const make = (db: ReturnType<typeof openVarLighterStore>, fetchImpl: () => Promise<Response>) => createOrderBencher({
    store: db, keys, now: () => T0, monoNow: () => 1, stopped: () => false, stopSignal: new AbortController().signal, log() {},
    fetchImpl, trader: () => trader, venueProblem: () => null, markets: venue => [MARKET_NVDA(venue)], market: venue => MARKET_NVDA(venue),
    quote: () => ({ bid: 182, ask: 182.2, at: T0 }), hasActivePosition: () => false, privateWsSubscribed: () => false,
  });
  const bencher = make(store, () => baseline);
  const db = new DatabaseSync(file, { readOnly: true });
  t.after(async () => {
    const idle = bencher.idle(); releaseBaseline(new Response('{}'));
    await idle; db.close(); store.close(); removeTempDir(dir);
  });
  const input = { venue: 'lighter', symbol: 'NVDA', confirmed: true, count: 1 };
  const subject = 's'.repeat(43), requestId = dexCommandFixtureId('order-bench-start', input, '33111111-eeee-4333-9444-555555555555');
  const first = await createDexCommandStore(store, () => T0).submit('order-bench-start', { requestId, input }, subject, async (body, commit) => ({
    status: 200, body: bencher.start(body, commit),
  }), () => undefined);
  const runId = bencher.view().active!.id;
  assert.equal(first.status, 200);
  assert.equal((first.body as { receipt: { reference: { id: string } } }).receipt.reference.id, runId);
  assert.equal(sends, 0);
  // This is the exact durable image an abrupt process exit leaves before the first probe.
  await backup(db, snapshot);
  const reopened = openVarLighterStore(snapshot);
  try {
    const recovered = make(reopened, async () => assert.fail('重启不能恢复发送测速'));
    assert.equal(recovered.view().active, null);
    assert.deepEqual(recovered.runStatus(runId), { runId, status: 'aborted' });
    assert.equal(recovered.view().legacy, undefined);
    const read = createDexCommandStore(reopened, () => T0);
    assert.deepEqual(read.read('order-bench-start', requestId, subject, (_operation, id) => recovered.runStatus(id)), {
      state: 'accepted', receipt: { acceptedAt: T0, reference: { kind: 'bench-run', id: runId } },
      result: { state: 'available', value: { runId, status: 'aborted' } },
    });
    recovered.clear();
    assert.equal(read.read('order-bench-start', requestId, subject, () => undefined).state, 'accepted');
    await read.submit('order-bench-start', { requestId, input }, subject, async () => assert.fail('清历史不释放原编号'), () => undefined);
    assert.throws(() => recovered.start({ ...input, requestId }), (error: unknown) => error instanceof OrderBenchError && error.code === 'invalid_request_id');
    assert.equal(sends, 0);
  } finally { reopened.close(); }
});

test('旧测速高水位迁移：新库、已有新账本、完整旧历史与缺失历史分别处理，人工结清后跨重启不重复上锁', async t => {
  const base = BENCH_CLIENT_ID_BASE;
  function fixture(high: number | null, ids: number[], established = false, filled = 0) {
    const { store, make } = recoveryFixture(t);
    if (high !== null) store.setState(ORDER_BENCH_RUNTIME_KEY, { lastClientId: base + high }, T0);
    if (established) { store.setState(ORDER_BENCH_PENDING_KEY, [], T0); store.setState(ORDER_BENCH_REVIEWED_KEY, base + high!, T0); }
    store.setState(ORDER_BENCH_HISTORY_KEY, ids.map(id => ({ id: String(id), venue: 'lighter', symbol: 'NVDA', summary: {},
      probes: [{ seq: 1, totalMs: 10, at: T0, sentAt: T0, qty: 0.01, limit: 180, clientId: base + id, classification: id === filled ? 'filled' : 'ok' }] })), T0);
    return { store, make };
  }
  for (const clean of [fixture(null, []), fixture(42, [], true), fixture(3, [3, 2, 1])]) {
    const app = clean.make();
    assert.equal(app.view().legacy, undefined); assert.equal(app.liveBlock('rh', 'BTC'), null);
    app.clear(); assert.equal(clean.make().view().legacy, undefined);
    assert.deepEqual(clean.store.state(ORDER_BENCH_PENDING_KEY), []);
  }
  for (const missing of [fixture(1, []), fixture(5, [1]), fixture(5, [1, 3, 4], false, 3)]) {
    const app = missing.make(), gap = app.view().legacy!;
    const top = missing.store.state<{ lastClientId: number }>(ORDER_BENCH_RUNTIME_KEY)!.lastClientId;
    assert.deepEqual(gap, { firstClientId: top === base + 1 ? top : base + 2, lastClientId: top, knownHighWater: top });
    for (const venue of ['lighter', 'rh', 'entropy'] as const) {
      assert.ok(app.liveBlock(venue, 'ANOTHER')?.attention);
      assert.throws(() => app.start({ venue, confirmed: true, symbol: 'NVDA', count: 1 }), /旧版测速/);
    }
    app.clear();
    const restarted = missing.make();
    assert.deepEqual(restarted.view().legacy, gap);
    const confirmation = { legacy: true, ...gap, highWater: top, confirm: String(top) };
    await assert.rejects(restarted.settle({ ...confirmation, lastClientId: top - 1 }), /已变化/);
    await assert.rejects(restarted.settle({ ...confirmation, highWater: top + 1, confirm: String(top + 1) }), /最高自编号/);
    const event = missing.store.event;
    missing.store.event = () => { throw new Error('audit disk full'); };
    await assert.rejects(restarted.settle(confirmation), /disk full/);
    assert.deepEqual(missing.make().view().legacy, gap);
    missing.store.event = event;
    const after = await restarted.settle(confirmation);
    const again = missing.make(); assert.equal(again.view().legacy, undefined);
    assert.equal(again.liveBlock('rh', 'NVDA'), null);
    assert.equal(Boolean(again.liveBlock('lighter', 'NVDA')), after.pending.length > 0, '单笔已知成交仍独立锁定');
    await assert.rejects(again.settle(confirmation), /已变化/);
    assert.ok(missing.store.events(10).some(e => e.kind === 'order-bench' && e.message.includes(String(top))));
  }
});

test('新版空账本回退再升级：同毫秒旧成交与未知各自阻塞，清历史和跳号全局核对，结清后不重锁', async t => {
  const { make, legacyWrite, legacyRun, store } = recoveryFixture(t), base = BENCH_CLIENT_ID_BASE;
  make(); assert.equal(store.state(ORDER_BENCH_REVIEWED_KEY), base);
  const filled = legacyRun(base + 1, 'filled');
  legacyWrite(base + 1, [filled]);
  const upgraded = make(), [order] = upgraded.view().pending;
  assert.ok(upgraded.liveBlock('lighter', 'NVDA')?.attention); assert.equal(upgraded.liveBlock('rh', 'NVDA'), null);
  assert.equal(order?.status, 'filled'); assert.equal(order?.accountHash, null);
  await upgraded.settle({ ...order, confirm: String(base + 1) });
  const unknown = legacyRun(base + 2, 'unknown', 'rh');
  legacyWrite(base + 2, [unknown, filled]);
  const twice = make();
  assert.equal(twice.liveBlock('lighter', 'NVDA'), null);
  assert.deepEqual(twice.view().pending.map(p => [p.clientId, p.status]), [[base + 2, 'unknown']]);
  legacyWrite(base + 4, []); // The old version cleared its history. Its allocated sequence still survives.
  const gap = make().view().legacy!;
  assert.deepEqual(gap, { firstClientId: base + 3, lastClientId: base + 4, knownHighWater: base + 4 });
  const top = base + 100_000_000;
  legacyWrite(top, [legacyRun(top, 'ok')]);
  const app = make(), extended = app.view().legacy!;
  assert.deepEqual(extended, { firstClientId: base + 3, lastClientId: top - 1, knownHighWater: top });
  assert.ok(app.liveBlock('entropy', 'OTHER')?.attention);
  await app.settle({ legacy: true, ...extended, highWater: top, confirm: String(top) });
  app.clear(); legacyWrite(top, [filled, unknown]);
  const last = make(); assert.equal(last.view().legacy, undefined); assert.equal(last.liveBlock('lighter', 'NVDA'), null);
  assert.ok(last.liveBlock('rh', 'NVDA')?.attention); assert.equal(store.state(ORDER_BENCH_REVIEWED_KEY), top);
});

test('过渡数组没有核对水位时回查旧结清事件；无证据或水位损坏不能放行', async t => {
  const { make, legacyWrite, legacyRun, store, file } = recoveryFixture(t), base = BENCH_CLIENT_ID_BASE;
  store.setState(ORDER_BENCH_PENDING_KEY, [], T0);
  const first = legacyRun(base + 1, 'filled');
  legacyWrite(base + 2, [first]);
  const app = make(), p = app.view().pending[0]!, gap = app.view().legacy!;
  assert.equal(gap.firstClientId, base + 2);
  await app.settle({ legacy: true, ...gap, highWater: base + 2, confirm: String(base + 2) });
  await app.settle({ ...p, confirm: String(p.clientId) });
  const db = new DatabaseSync(file);
  try {
    db.prepare('DELETE FROM state WHERE key = ?').run(ORDER_BENCH_REVIEWED_KEY);
    legacyWrite(base + 3, [legacyRun(base + 3, 'unknown', 'rh'), first]);
    const noMarker = make(); assert.equal(noMarker.view().legacy, undefined); assert.equal(noMarker.liveBlock('lighter', 'NVDA'), null);
    assert.ok(noMarker.liveBlock('rh', 'NVDA')?.attention);
    db.prepare('UPDATE state SET json = ? WHERE key = ?').run('{broken', ORDER_BENCH_REVIEWED_KEY);
    const damaged = make(); assert.ok(damaged.liveBlock('entropy', 'OTHER')?.attention);
    assert.equal(damaged.view().legacy?.lastClientId, null);
    assert.deepEqual(make().view().legacy, damaged.view().legacy);
  } finally { db.close(); }
});

test('过渡库仅有逐笔结清事件时，无水位或水位落后都只释放该编号', async t => {
  const { make, legacyWrite, legacyRun, file } = recoveryFixture(t), base = BENCH_CLIENT_ID_BASE;
  const first = legacyRun(base + 1, 'filled'), second = legacyRun(base + 2, 'unknown', 'rh');
  legacyWrite(base + 2, [second, first]);
  const before = make();
  assert.equal(before.view().legacy, undefined);
  const one = before.view().pending.find(item => item.clientId === base + 1)!;
  await before.settle({ ...one, confirm: String(one.clientId) });
  const db = new DatabaseSync(file);
  try {
    for (const previous of [null, base]) {
      if (previous === null) db.prepare('DELETE FROM state WHERE key = ?').run(ORDER_BENCH_REVIEWED_KEY);
      else db.prepare('UPDATE state SET json = ? WHERE key = ?').run(JSON.stringify(previous), ORDER_BENCH_REVIEWED_KEY);
      const restored = make();
      assert.equal(restored.view().legacy, undefined);
      assert.equal(restored.liveBlock('lighter', 'NVDA'), null);
      assert.ok(restored.liveBlock('rh', 'NVDA')?.attention);
      assert.deepEqual(restored.view().pending.map(order => order.clientId), [base + 2]);
    }
  } finally { db.close(); }
});

test('测速意图在发送前单独落盘，模拟进程退出、滚动历史、换账户和错标的都不能解封，原单零成交或人工结清可释放', async t => {
  const dir = makeTempDir('dex-bench-recover-');
  const store = openVarLighterStore(path.join(dir, VARLIGHTER_FILE)), keys = setupKeys(dir);
  t.after(() => { store.close(); removeTempDir(dir); });
  const request = { confirmed: true, venue: 'lighter', symbol: 'NVDA', count: 1, intervalMs: 500 };
  const stopSignal = new AbortController().signal;
  let placeCount = 0, resolveCount = 0, marketId = 110;
  let result: ResolveOutcome = { kind: 'absent', reason: '未找到' };
  let entered!: () => void;
  const enteredPlace = new Promise<void>(r => { entered = r; });
  const make = () => createOrderBencher({
    store, keys, now: () => T0, monoNow: () => 1000, stopped: () => false, stopSignal, log() {},
    fetchImpl: async () => Response.json({ code: 200 }), venueProblem: () => null,
    markets: () => [MARKET_NVDA('lighter', { id: marketId })], market: () => MARKET_NVDA('lighter', { id: marketId }),
    quote: () => ({ bid: 182.10, ask: 182.20, at: T0 }), hasActivePosition: () => false, privateWsSubscribed: () => false,
    trader: (_venue, bound) => ({
      async place(order) {
        const [saved] = store.state<OrderBenchView['pending']>(ORDER_BENCH_PENDING_KEY)!;
        assert.equal(saved!.clientId, order.clientId);
        assert.equal(saved!.qty, order.qty); assert.equal(saved!.status, 'pending'); assert.ok(saved!.accountHash);
        placeCount++; entered(); return new Promise<OrderOutcome>(() => {});
      },
      async resolve(order) {
        resolveCount++; assert.equal(bound.lighter?.accountIndex, 1001);
        assert.equal(order.market.id, 110); assert.equal(order.verifyIdentity, true);
        assert.equal(order.clientId, BENCH_CLIENT_ID_BASE + 1); return result;
      },
    }),
  });
  const crashed = make();
  crashed.start({ ...request, requestId: '44222222-eeee-4333-9444-555555555555' });
  await enteredPlace;
  assert.equal(store.state(ORDER_BENCH_HISTORY_KEY), null);
  const saveState = store.saveLiveState;
  let historyFaults = 0;
  store.saveLiveState = (key, value, at) => {
    if (key === ORDER_BENCH_HISTORY_KEY && historyFaults++ === 0) throw new Error('模拟重启时测速历史写入失败');
    saveState(key, value, at);
  };
  const recovered = make(), [item] = recovered.view().pending;
  store.saveLiveState = saveState;
  assert.equal(historyFaults, 1);
  assert.equal(item!.status, 'pending');
  assert.match(recovered.view().keysProblem ?? '', /新测速已暂停/);
  assert.equal(recovered.liveBlock('rh', 'BTC'), null);
  assert.match(recovered.liveBlock('lighter', 'NVDA')?.reason ?? '', /结果未知/);
  assert.throws(() => recovered.start(request), /测速历史恢复失败/);
  recovered.clear();
  assert.ok(make().liveBlock('lighter', 'NVDA')?.attention);
  keys.set('lighter', { accountIndex: 1002, apiKeyIndex: 7, privateKey: LIGHTER_KEY });
  await assert.rejects(recovered.reconcile(item), /原账户/);
  keys.set('lighter', { accountIndex: 1001, apiKeyIndex: 8, privateKey: 'cd'.repeat(40) });
  marketId = 111; await assert.rejects(recovered.reconcile(item), /原标的/); marketId = 110;
  assert.equal(resolveCount, 0);
  await assert.rejects(recovered.reconcile(item), /明确终态/);
  const recorded = store.state<OrderBenchView['pending']>(ORDER_BENCH_PENDING_KEY)!;
  result = { kind: 'done', filledQty: 0, avgPrice: null, note: '原单已撤' };
  await recovered.reconcile(item); assert.equal(recovered.liveBlock('lighter', 'NVDA'), null);
  store.setState(ORDER_BENCH_PENDING_KEY, recorded, T0);
  const recoveredFill = make();
  result = { kind: 'done', filledQty: 0.01, avgPrice: 176, note: '部分成交' };
  await recoveredFill.reconcile(item);
  assert.equal(make().view().pending[0]!.filledQty, 0.01);
  result = { kind: 'done', filledQty: 0, avgPrice: null, note: '矛盾回执' };
  await assert.rejects(recoveredFill.reconcile(item), /已有成交/);
  await assert.rejects(recoveredFill.settle({ ...item, symbol: 'OTHER', confirm: String(item!.clientId) }), /已变化/);
  const event = store.event;
  store.event = () => { throw new Error('audit disk full'); };
  await assert.rejects(recoveredFill.settle({ ...item, confirm: String(item!.clientId) }), /disk full/);
  assert.equal(make().view().pending[0]!.status, 'filled');
  store.event = event;
  await recoveredFill.settle({ ...item, confirm: String(item!.clientId) });
  assert.deepEqual(make().view().pending, []); assert.equal(placeCount, 1);
  store.setState(ORDER_BENCH_PENDING_KEY, { corrupt: true }, T0);
  const unreadable = make(); assert.throws(() => unreadable.start(request), /未决记录读取失败/);
  assert.ok(unreadable.liveBlock('rh', 'BTC')?.attention);
  store.setState(ORDER_BENCH_PENDING_KEY, [], T0);
  const save = store.saveLiveState;
  store.saveLiveState = (key, value, at) => { if (key === ORDER_BENCH_PENDING_KEY) throw new Error('disk full'); save(key, value, at); };
  const failed = make(); failed.start(request);
  const stopped = await waitDone(failed.view);
  assert.equal(stopped.history[0]!.error, '保存测速下单意图失败，未发单');
  assert.equal(placeCount, 1);
});

class MockSocket implements SocketLike {
  readyState = 0;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  sent: string[] = [];
  closed = false;
  readonly url: string;
  constructor(url: string) {
    this.url = url;
    queueMicrotask(() => {
      if (this.closed) return;
      this.readyState = 1;
      this.onopen?.({});
    });
  }
  send(data: string) { this.sent.push(data); }
  push(msg: unknown) { this.onmessage?.({ data: JSON.stringify(msg) }); }
  close() { this.closed = true; this.readyState = 3; this.onclose?.({}); }
}

test('下单测速参数与单笔探针计算：$30 硬上限、报价过期、8 位小数与 Entropy 5 位有效数字', () => {
  assert.throws(() => readOrderBenchRequest({ venue: 'entropy', symbol: 'NVDA' }), /请先确认/);
  assert.throws(() => readOrderBenchRequest({ confirmed: true, venue: 'var', symbol: 'NVDA' }), /entropy、lighter 或 rh/);
  assert.throws(() => readOrderBenchRequest({ confirmed: true, venue: 'entropy', symbol: 'NVDA', count: 11 }), /1 到 10/);
  assert.throws(() => readOrderBenchRequest({ confirmed: true, venue: 'entropy', symbol: 'NVDA', intervalMs: 499 }), /500 到 10000/);
  assert.throws(() => readOrderBenchRequest({ confirmed: true, venue: 'entropy', symbol: 'NVDA', offsetBps: 501 }), /100 到 500/);
  assert.throws(() => readOrderBenchRequest({ confirmed: true, venue: 'entropy', symbol: 'NVDA', extra: 1 }), /未知参数/);

  const req = readOrderBenchRequest({
    confirmed: true,
    venue: 'entropy',
    symbol: 'NVDA',
    note: `对比 ${ADDRESS} 备注\n换行`,
  });
  assert.deepEqual(req, {
    venue: 'entropy',
    symbol: 'NVDA',
    probeType: 'far_ioc',
    count: 5,
    intervalMs: 1500,
    offsetBps: 300,
    note: '对比 0x… 备注 换行',
  });

  const nvda = MARKET_NVDA('entropy');
  const spec = computeProbeOrder('entropy', nvda, { bid: 182.1, ask: 182.2, at: T0 }, 300, T0 + 2_000);
  // 182.1 * 0.97 = 176.637，Entropy 5 位有效数字严格向下取整为 176.63（绝不向上贴近买一）。
  assert.equal(spec.limit, 176.63);
  assert.ok(spec.limit < spec.bid && spec.limit < spec.ask);
  assert.ok(spec.notionalUsd >= 10 && spec.notionalUsd <= 30, `actual=${spec.notionalUsd}`);

  assert.throws(
    () => computeProbeOrder('entropy', nvda, { bid: 182.1, ask: 182.2, at: T0 }, 300, T0 + 16_000),
    (err: unknown) => err instanceof OrderBenchError && err.code === 'quote_stale',
  );
  assert.throws(
    () => computeProbeOrder('lighter', MARKET_BTC('lighter'), { bid: 98_500, ask: 98_510, at: T0 }, 300, T0),
    (err: unknown) => err instanceof OrderBenchError && err.code === 'notional_too_large',
  );
  assert.throws(
    () => computeProbeOrder('entropy', MARKET_NVDA('entropy', { priceDecimals: 9, minBase: 1, minQuote: 0.0001 }), { bid: 0.000012345, ask: 0.00002, at: T0 }, 300, T0),
    (err: unknown) => err instanceof OrderBenchError && err.code === 'invalid_precision',
  );
});

test('分类与汇总：前置拒单不计入成功延时分位（L203），冷首单与预热中位正确拆分', () => {
  assert.equal(classifyBenchOutcome('entropy', { kind: 'done', filledQty: 0, avgPrice: null, note: '未成交：Order could not immediately match' }), 'ok');
  assert.equal(classifyBenchOutcome('entropy', { kind: 'done', filledQty: 0, avgPrice: null, note: '交易所拒绝：bad nonce' }), 'rejected');
  assert.equal(classifyBenchOutcome('entropy', { kind: 'done', filledQty: 0, avgPrice: null, note: '交易所没有受理（HTTP 429）' }), 'rejected');
  assert.equal(classifyBenchOutcome('lighter', { kind: 'done', filledQty: 0, avgPrice: null, note: '交易所撤销：canceled-too-much-slippage', confirmSource: 'ws' }), 'ok');
  assert.equal(classifyBenchOutcome('lighter', { kind: 'done', filledQty: 0, avgPrice: null, note: '交易所撤销：canceled', confirmSource: 'sync' }), 'rejected');
  assert.equal(classifyBenchOutcome('rh', { kind: 'done', filledQty: 0.1, avgPrice: 100, note: '已成交', confirmSource: 'rest' }), 'filled');
  assert.equal(classifyBenchOutcome('entropy', { kind: 'unknown', reason: 'HTTP 502' }), 'unknown');

  const summary = summarizeBenchProbes([
    { seq: 1, sentAt: 1, clientId: 1, cloid: null, bid: 100, ask: 101, limit: 97, qty: 0.2, notionalUsd: 19.4, prepMs: 5, httpMs: 300, totalMs: 310, confirmSource: 'sync', classification: 'ok', status: '未成交：Order could not immediately match' },
    { seq: 2, sentAt: 2, clientId: 2, cloid: null, bid: 100, ask: 101, limit: 97, qty: 0.2, notionalUsd: 19.4, prepMs: 2, httpMs: 12, totalMs: 12, confirmSource: 'sync', classification: 'rejected', status: '交易所没有受理（HTTP 429）' },
    { seq: 3, sentAt: 3, clientId: 3, cloid: null, bid: 100, ask: 101, limit: 97, qty: 0.2, notionalUsd: 19.4, prepMs: 3, httpMs: 200, totalMs: 205, confirmSource: 'sync', classification: 'ok', status: '未成交：Order could not immediately match' },
    { seq: 4, sentAt: 4, clientId: 4, cloid: null, bid: 100, ask: 101, limit: 97, qty: 0.2, notionalUsd: 19.4, prepMs: 3, httpMs: 220, totalMs: 225, confirmSource: 'sync', classification: 'ok', status: '未成交：Order could not immediately match' },
  ]);
  assert.equal(summary.attempted, 4);
  assert.equal(summary.okCount, 3);
  assert.equal(summary.rejectedCount, 1);
  assert.equal(summary.coldTotalMs, 310);
  assert.equal(summary.warmMedianTotalMs, 215);
  assert.equal(summary.warmMedianHttpMs, 210);
  assert.deepEqual(summary.totalMs, { n: 3, min: 205, p50: 225, p90: 293, max: 310, mean: 246.7 });
});

test('下单测速引擎全场景：Entropy 模式探测、号段持久化、3 连拒/意外成交/未知中止、持仓锁与 runId 停止', () => withTempDir('tp-dex-bench-', async dir => {
  const ac = new AbortController();
  const store = openVarLighterStore(path.join(dir, VARLIGHTER_FILE));
  try {
    const keys = setupKeys(dir);
    let wall = T0;
    let mono = 1000;
    let modeResp = 'unifiedAccount';
    let hasLivePos = false;
    let privateWsUp = true;
    const syncCalls: (OrderBenchVenue | null)[] = [];
    const placedOrders: { venue: OrderBenchVenue; order: VenueOrder }[] = [];
    const scripts: (() => Promise<OrderOutcome>)[] = [];

    const makeBencher = () => {
      const b = createOrderBencher({
        store,
        keys,
        now: () => wall,
        monoNow: () => mono,
        log: () => {},
        fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
          const url = String(input instanceof Request ? input.url : input);
          if (url === ENTROPY_ENDPOINTS.info && typeof init?.body === 'string') {
            const req = JSON.parse(init.body) as { type?: string };
            if (req.type === 'perpDexs') {
              mono += 21;
              return Response.json([null, { name: 'io' }]);
            }
            if (req.type === 'userAbstraction') return Response.json(modeResp);
          }
          if (url.includes(`${LIGHTER_ENDPOINTS.lighter.rest}/orderBookDetails`)) {
            mono += 18;
            return Response.json({ code: 200, order_book_details: [] });
          }
          throw new Error(`unexpected fetch ${url}`);
        }) as typeof fetch,
        trader: venue => ({
          async place(order, signalFor) {
            placedOrders.push({ venue, order });
            assert.equal(order.reduceOnly, false, '必须以 reduceOnly=false 发远价单经过完整保证金检查');
            assert.equal(order.side, 'buy');
            const custom = scripts.shift();
            if (custom) return custom();
            mono += venue === 'entropy' ? 750 : 160;
            const seq = placedOrders.length;
            const total = venue === 'entropy' ? 740 + seq * 10 : 160 + seq * 5;
            void signalFor;
            return {
              kind: 'done',
              filledQty: 0,
              avgPrice: null,
              note: venue === 'entropy' ? '未成交：Order could not immediately match' : '交易所撤销：canceled-too-much-slippage',
              ackAt: wall,
              confirmAt: wall,
              confirmSource: venue === 'entropy' ? 'sync' : 'ws',
              prepMs: 4,
              httpMs: venue === 'entropy' ? total - 4 : 42,
              totalMs: total,
            };
          },
          async resolve() {
            return { kind: 'absent', reason: 'noop' };
          },
        }),
        venueProblem: () => null,
        markets: venue => [MARKET_NVDA(venue)],
        market: (venue, symbol) => symbol === 'NVDA' ? MARKET_NVDA(venue) : undefined,
        quote: () => ({ bid: 182.1, ask: 182.2, at: wall }),
        hasActivePosition: () => hasLivePos,
        privateWsSubscribed: () => privateWsUp,
        syncPrivateStreams: () => syncCalls.push(b.activeVenue()),
        stopped: () => ac.signal.aborted,
        stopSignal: ac.signal,
      });
      return b;
    };

    const bencher = makeBencher();

    // 1. 同标的在途实盘持仓拦截 409
    hasLivePos = true;
    assert.throws(
      () => bencher.start({ confirmed: true, venue: 'entropy', symbol: 'NVDA', count: 2, intervalMs: 500 }),
      (err: unknown) => err instanceof OrderBenchError && err.status === 409 && err.code === 'live_position_active',
    );
    hasLivePos = false;

    // 2. 正常跑 3 笔 Entropy（unifiedAccount）并验证并发 409 锁
    const started = bencher.start({ confirmed: true, venue: 'entropy', symbol: 'NVDA', count: 3, intervalMs: 500, offsetBps: 300, note: '统一账户测试' });
    assert.equal(started.active?.status, 'running');
    assert.throws(
      () => bencher.start({ confirmed: true, venue: 'lighter', symbol: 'NVDA', count: 1, intervalMs: 500 }),
      (err: unknown) => err instanceof OrderBenchError && err.status === 409 && err.code === 'bench_running',
    );
    assert.throws(
      () => bencher.stop({ runId: 'wrong-id' }),
      (err: unknown) => err instanceof OrderBenchError && err.status === 409 && err.code === 'run_mismatch',
    );
    assert.throws(
      () => bencher.clear(),
      (err: unknown) => err instanceof OrderBenchError && err.status === 409 && err.code === 'bench_running',
    );

    const viewAfter = await waitDone(() => bencher.view());
    const run1 = viewAfter.history[0]!;
    assert.equal(run1.status, 'completed');
    assert.equal(run1.infoRttMs, 21);
    assert.equal(run1.accountMode, 'unifiedAccount');
    assert.equal(run1.accountModeLabel, '统一账户（unifiedAccount）');
    assert.equal(run1.summary.okCount, 3);
    assert.equal(run1.probes[0]!.clientId, BENCH_CLIENT_ID_BASE + 1);
    assert.equal(run1.probes[2]!.clientId, BENCH_CLIENT_ID_BASE + 3);
    assert.match(run1.probes[0]!.cloid ?? '', /^0x[0-9a-f]{32}$/);
    const savedRuntime = store.state<{ lastClientId: number }>(ORDER_BENCH_RUNTIME_KEY);
    assert.equal(savedRuntime?.lastClientId, BENCH_CLIENT_ID_BASE + 3);

    // 3. 重新构造 bencher 验证 clientId 号段从持久化值继续递增、历史保留
    modeResp = 'disabled';
    const bencher2 = makeBencher();
    bencher2.start({ confirmed: true, venue: 'entropy', symbol: 'NVDA', count: 1, intervalMs: 500, note: '切手动分账后' });
    const view2 = await waitDone(() => bencher2.view());
    assert.equal(view2.history[0]!.accountMode, 'disabled');
    assert.equal(view2.history[0]!.accountModeLabel, '手动分账（disabled）');
    assert.equal(view2.history[0]!.probes[0]!.clientId, BENCH_CLIENT_ID_BASE + 4);
    assert.equal(view2.history.length, 2);

    // 4. 连续 3 笔前置拒绝提前中止，不混入成功分布（L203）
    for (let i = 0; i < 3; i++) {
      scripts.push(async () => ({ kind: 'done', filledQty: 0, avgPrice: null, note: '交易所拒绝：rate limit', ackAt: wall, confirmAt: wall, confirmSource: 'sync', prepMs: 2, httpMs: 10, totalMs: 12 }));
    }
    bencher2.start({ confirmed: true, venue: 'lighter', symbol: 'NVDA', count: 6, intervalMs: 500 });
    const viewRej = await waitDone(() => bencher2.view());
    assert.equal(viewRej.history[0]!.status, 'aborted');
    assert.equal(viewRej.history[0]!.privateWsSubscribed, true);
    assert.equal(viewRej.history[0]!.summary.attempted, 3);
    assert.equal(viewRej.history[0]!.summary.rejectedCount, 3);
    assert.equal(viewRej.history[0]!.summary.totalMs, null);
    assert.ok(syncCalls.includes('lighter') && syncCalls.at(-1) === null, 'Lighter 测速启动和结束时均联动刷新私有 WS 流');

    // 5. 意外成交立即中止并触发告警
    scripts.push(async () => ({ kind: 'done', filledQty: 0.05, avgPrice: 176.64, note: '已成交', ackAt: wall, confirmAt: wall, confirmSource: 'sync', prepMs: 3, httpMs: 200, totalMs: 203 }));
    bencher2.start({ confirmed: true, venue: 'entropy', symbol: 'NVDA', count: 4, intervalMs: 500 });
    const viewFill = await waitDone(() => bencher2.view());
    assert.equal(viewFill.history[0]!.status, 'aborted');
    assert.equal(viewFill.history[0]!.unexpectedFill, true);
    assert.equal(viewFill.history[0]!.probes.length, 1);
    assert.ok(bencher2.alerts().some(a => a.key.startsWith('orderbench:fill:') && a.text.includes('意外成交')));
    const filled = viewFill.pending[0]!;
    await assert.rejects(bencher2.settle({ ...filled, confirm: 'other' }), /自编号/);
    assert.throws(() => bencher2.start({ confirmed: true, venue: 'entropy', symbol: 'NVDA' }), /意外成交/);
    await bencher2.settle({ ...filled, confirm: String(filled.clientId) });

    // 6. 结果未知立即中止并触发带自编号告警（L039/L212）
    scripts.push(async () => ({ kind: 'unknown', reason: 'HTTP 504 网关超时', prepMs: 3, totalMs: 5000 }));
    bencher2.start({ confirmed: true, venue: 'entropy', symbol: 'NVDA', count: 4, intervalMs: 500 });
    const viewUnk = await waitDone(() => bencher2.view());
    const unkRun = viewUnk.history[0]!;
    assert.equal(unkRun.status, 'aborted');
    assert.equal(unkRun.unknownOutcome, true);
    assert.equal(unkRun.probes.length, 1);
    assert.ok(bencher2.alerts().some(a => a.key.startsWith('orderbench:unknown:') && a.text.includes(String(unkRun.probes[0]!.clientId))));
    const unknown = viewUnk.pending[0]!;
    await assert.rejects(bencher2.reconcile(unknown), /明确终态/);
    await bencher2.settle({ ...unknown, confirm: String(unknown.clientId) });

    // 7. 绑定 runId 停止与 idle() 停服收口
    const stopStart = bencher2.start({ confirmed: true, venue: 'entropy', symbol: 'NVDA', count: 5, intervalMs: 3_000 });
    const stopReq = bencher2.stop({ runId: stopStart.active!.id });
    assert.equal(stopReq.active?.id, stopStart.active!.id);
    const viewStopped = await waitDone(() => bencher2.view());
    assert.equal(viewStopped.history[0]!.status, 'stopped');

    // 8. 历史 30 条上限 + clear()
    const seedRuns: OrderBenchRunView[] = Array.from({ length: 30 }, (_, idx) => ({
      ...run1,
      id: `seed-${idx}`,
      startedAt: T0 + idx,
    }));
    store.setState(ORDER_BENCH_HISTORY_KEY, seedRuns, wall);
    const bencher3 = makeBencher();
    bencher3.start({ confirmed: true, venue: 'entropy', symbol: 'NVDA', count: 1, intervalMs: 500 });
    const capped = await waitDone(() => bencher3.view());
    assert.equal(capped.history.length, 30);
    const cleared = bencher3.clear();
    assert.equal(cleared.history.length, 0);

    // 停服 idle() 立即中止进行中测速并落盘
    bencher3.start({ confirmed: true, venue: 'entropy', symbol: 'NVDA', count: 5, intervalMs: 5_000 });
    await bencher3.idle();
    assert.equal(bencher3.view().active, null);
    assert.equal(bencher3.view().history[0]!.status, 'stopped');
  } finally {
    ac.abort();
    store.close();
  }
}));

test('DEX 测速真实 HTTP 和 IPC：保留旧接口，掉答后按原号恢复且同号不再发单', () => withTempDir('tp-dex-bench-host-', async dir => {
  let holder: ReturnType<typeof openVarLighter> | undefined;
  try {
    setupKeys(dir);
    let wall = T0;
    let mono = 100;
    let placed = 0;
    const sockets: MockSocket[] = [];
    const fetchImpl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes('hyperliquid') && typeof init?.body === 'string') {
        const body = JSON.parse(init.body) as { type?: string; dex?: string };
        if (body.type === 'perpDexs') { mono += 15; return Response.json([null, { name: 'io' }]); }
        if (body.type === 'userAbstraction') return Response.json('unifiedAccount');
        if (body.dex === 'io' || body.type === 'metaAndAssetCtxs') {
          return Response.json([
            { universe: [{ name: 'io:NVDA', szDecimals: 2 }], collateralToken: 0 },
            [{ markPx: '182.15', oraclePx: '182.10', funding: '0.00001' }],
          ]);
        }
      }
      if (url.includes('orderBookDetails')) {
        mono += 17;
        return Response.json({
          code: 200,
          order_book_details: [
            { symbol: 'NVDA', market_id: 110, market_type: 'perp', status: 'active', size_decimals: 2, price_decimals: 2, min_base_amount: '0.01', min_quote_amount: '10', taker_fee: '0', maker_fee: '0', mark_price: '182.15' },
          ],
        });
      }
      return Response.json({ listings: [] });
    };

    holder = openVarLighter(dir, {
      fetchImpl: fetchImpl as typeof fetch,
      connect: url => { const s = new MockSocket(url); sockets.push(s); return s; },
      now: () => wall,
      monoNow: () => mono,
      signerProblem: () => null,
      traders: venue => ({
        async place() {
          placed++;
          mono += 220;
          return {
            kind: 'done',
            filledQty: 0,
            avgPrice: null,
            note: venue === 'entropy' ? '未成交：Order could not immediately match' : '交易所撤销：canceled-too-much-slippage',
            ackAt: wall,
            confirmAt: wall,
            confirmSource: venue === 'entropy' ? 'sync' : 'ws',
            prepMs: 2,
            httpMs: 215,
            totalMs: 220,
          };
        },
        async resolve() { return { kind: 'absent', reason: 'noop' }; },
      }),
    }, () => {});
    const engine = holder.engine!;
    await engine.refreshCatalog(AbortSignal.timeout(5_000), 'entropy');
    await engine.refreshCatalog(AbortSignal.timeout(5_000), 'lighter');
    engine.startStreams();
    await new Promise(resolve => setTimeout(resolve, 20));

    // 给 Entropy BBO 流和 Lighter order_book 流推一条新鲜报价
    const hlSock = sockets.find(s => s.url.includes('hyperliquid'));
    assert.ok(hlSock, '应建立 Entropy 行情流连接');
    hlSock.push({ channel: 'bbo', data: { coin: 'io:NVDA', time: wall, bbo: [{ px: '182.10', sz: '10', n: 1 }, { px: '182.20', sz: '10', n: 1 }] } });

    const views = varLighterViews(holder);
    const forward = localDexForward(views, () => {});
    const initial = await forward.page({ method: 'GET', path: 'order-bench', query: [] });
    assert.equal(initial.status, 200);
    const initView = initial.body as OrderBenchView;
    assert.equal(initView.venues.find(v => v.venue === 'entropy')!.hasKey, true);
    assert.ok(!JSON.stringify(initView).includes(ENTROPY_KEY.slice(2)) && !JSON.stringify(initView).includes(LIGHTER_KEY));

    const badStart = await forward.page({ method: 'POST', path: 'order-bench/start', query: [], body: { venue: 'entropy', symbol: 'NVDA' } });
    assert.equal(badStart.status, 400);

    const startRes = await forward.page({
      method: 'POST',
      path: 'order-bench/start',
      query: [],
      body: { confirmed: true, venue: 'entropy', symbol: 'NVDA', count: 2, intervalMs: 500, offsetBps: 300, note: '宿主测试' },
    });
    assert.equal(startRes.status, 200, JSON.stringify(startRes.body));
    assert.equal(Object.hasOwn(startRes.body as OrderBenchView, 'receipt'), false);

    const doneView = await waitDone(() => views.orderBench() as OrderBenchView);
    assert.equal(doneView.history[0]!.status, 'completed');
    assert.equal(doneView.history[0]!.summary.okCount, 2);

    // 校验不写入 entropy_cost 订单关联
    const costRes = await forward.page({ method: 'GET', path: 'entropy-cost', query: [] });
    assert.equal((costRes.body as { fills: unknown[]; summary: { fills: number } }).summary.fills, 0);

    const badStop = await forward.page({ method: 'POST', path: 'order-bench/stop', query: [], body: {} });
    assert.equal(badStop.status, 400);

    const staleStop = await forward.page({ method: 'POST', path: 'order-bench/stop', query: [], body: { runId: startRes.body && (startRes.body as OrderBenchView).active!.id } });
    assert.equal(staleStop.status, 409);

    const clearRes = await forward.page({ method: 'POST', path: 'order-bench/clear', query: [] });
    assert.equal(clearRes.status, 200);
    assert.equal((clearRes.body as OrderBenchView).history.length, 0);

    const socket = process.platform === 'win32' ? `\\\\.\\pipe\\${path.basename(dir)}` : path.join(dir, 'dex.sock');
    let route = forward;
    let drop = true;
    const dex = createDexServer({
      async page(request) {
        const answer = await route.page(request);
        if (request.path === 'order-bench/start' && answer.status === 200 && drop) {
          drop = false;
          throw new Error('受理后应答写入失败');
        }
        return answer;
      },
      trade: request => route.page(request),
      token: () => false, tokenDigest: () => null, crash: () => null,
    }, 'fixture');
    const client = createDexClient(socket), h = createHarness();
    const http = createExecutorServer({
      executor: h.ex, accessToken: 'bench-access-001', session: 'bench-session-001', log() {},
      moduleHttp: registerModuleHttp([dexHttp(client)]),
    });
    try {
      await new Promise<void>(resolve => dex.server.listen(socket, resolve));
      const { base } = await listenServer(http);
      const cookie = await loginCookie(base, 'bench-access-001');
      const requestId = '21d78d70-9662-4c25-8b64-bb75d7c10a78', runId = `ob-${requestId}`;
      const receiptPath = `/api/varlighter/order-bench/request-status?requestId=${requestId}`;
      const readReceipt = () => fetch(base + receiptPath, { headers: { cookie } });
      const body = { confirmed: true, requestId, venue: 'entropy', symbol: 'NVDA', count: 1, note: '只存摘要' };
      const post = (payload: unknown, requestPath = '/api/varlighter/order-bench/start') => fetch(base + requestPath, {
        method: 'POST', headers: { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' }, body: JSON.stringify(payload),
      });

      assert.equal((await fetch(base + receiptPath, { redirect: 'manual' })).status, 401);
      assert.equal((await readReceipt()).status, 404, '暂未取得受理证据');
      await assert.rejects(post(body), '已受理的请求没有可读的应答');
      const recovered = await readReceipt();
      assert.equal(recovered.status, 200);
      assert.equal(((await recovered.json()) as OrderBenchReceiptView).runId, runId);
      assert.equal((await waitDone(() => views.orderBench() as OrderBenchView)).history[0]!.id, runId);
      assert.deepEqual(await (await readReceipt()).json(), { requestId, runId, acceptedAt: wall, status: 'completed' });
      assert.equal(placed, 3, '原调用两笔，带编号的调用只有一笔');
      assert.equal((await post({ ...body, count: 2 })).status, 409, '同号不接受另一份参数');
      const reusedInV1 = await post({ requestId, input: { on: true } }, '/api/varlighter/commands/v1/live-settings');
      assert.equal(reusedInV1.status, 400);
      assert.equal(((await reusedInV1.json()) as { code: string }).code, 'request_id');

      engine.close();
      const store = openVarLighterStore(path.join(dir, VARLIGHTER_FILE));
      const saved = store.state<Record<string, unknown>>(`orderBenchReceipt:${requestId}`);
      store.close();
      assert.deepEqual(Object.keys(saved ?? {}).sort(), ['acceptedAt', 'fingerprint', 'runId']);
      holder = openVarLighter(dir, { now: () => wall, fetchImpl: async () => assert.fail('回执查询和重放不需要行情') }, () => {});
      route = localDexForward(varLighterViews(holder), () => {});
      assert.deepEqual(await (await readReceipt()).json(), { requestId, runId, acceptedAt: wall, status: 'completed' });
      assert.equal((await post(body)).status, 200, '重启后仍可用原号取得同一回执');
      await route.page({ method: 'POST', path: 'order-bench/clear', query: [], body: {} });
      assert.deepEqual(await (await readReceipt()).json(), { requestId, runId, acceptedAt: wall, status: null }, '清空测速历史不删除受理证据');
      assert.equal((await post(body)).status, 200);
      assert.equal(placed, 3);
      const tokenReply = await client.page({ method: 'GET', path: 'order-bench/request-status', query: [['requestId', requestId]], noFetch: true });
      assert.equal(tokenReply.status, 403);
    } finally {
      client.close();
      http.closeAllConnections();
      await closeServer(http);
      dex.close();
      h.dispose();
    }
  } finally {
    holder?.engine?.close();
  }
}));

test('下单测速异常中断与状态损坏恢复：中途持仓/断键/过期行情、基线降级、place抛错、WS后连与损坏runtime恢复', () => withTempDir('tp-dex-bench-edge-', async dir => {
  const ac = new AbortController();
  let store = openVarLighterStore(path.join(dir, VARLIGHTER_FILE));
  try {
    const keys = setupKeys(dir);
    let wall = T0;
    let mono = 1000;
    let failBaseline = true;
    let hasPos = false;
    let vProb: string | null = null;
    let quoteAt = wall;
    let wsSubscribed = false;
    let scriptMode: 'ok' | 'throw' = 'ok';

    const validHist: OrderBenchRunView = {
      id: 'legacy-1',
      venue: 'entropy',
      venueName: 'Entropy',
      symbol: 'NVDA',
      method: 'far_ioc',
      count: 1,
      intervalMs: 500,
      offsetBps: 300,
      note: '',
      status: 'completed',
      startedAt: T0 - 10_000,
      finishedAt: T0 - 9_000,
      infoRttMs: null,
      accountMode: null,
      accountModeLabel: null,
      privateWsSubscribed: null,
      unexpectedFill: false,
      unknownOutcome: false,
      error: null,
      summary: { attempted: 1, okCount: 1, rejectedCount: 0, filledCount: 0, unknownCount: 0, prepMs: null, httpMs: null, totalMs: null, coldTotalMs: 100, warmMedianTotalMs: null, warmMedianHttpMs: null, confirmSources: undefined as unknown as { sync: number; ws: number; rest: number } },
      probes: [{ seq: 1, sentAt: T0 - 10_000, clientId: BENCH_CLIENT_ID_BASE + 55, cloid: null, bid: 182, ask: 182.1, limit: 176.5, qty: 0.1, notionalUsd: 17.65, prepMs: 2, httpMs: 98, totalMs: 100, confirmSource: 'sync', classification: 'ok', status: '未成交：Order could not immediately match' }],
    };
    store.setState(ORDER_BENCH_HISTORY_KEY, [validHist], wall);
    store.close();
    const rawDb = new DatabaseSync(path.join(dir, VARLIGHTER_FILE));
    rawDb.prepare('INSERT OR REPLACE INTO state (key, json, updated_at) VALUES (?, ?, ?)').run(ORDER_BENCH_RUNTIME_KEY, '{corrupt-json', wall);
    rawDb.close();
    store = openVarLighterStore(path.join(dir, VARLIGHTER_FILE));

    const bencher = createOrderBencher({
      store,
      keys,
      now: () => wall,
      monoNow: () => mono,
      log: () => {},
      fetchImpl: (async () => {
        if (failBaseline) return new Response('err', { status: 500 });
        return Response.json({ code: 200, order_book_details: [] });
      }) as typeof fetch,
      trader: venue => ({
        async place() {
          if (scriptMode === 'throw') throw new Error(`rpc fail ${ADDRESS}`);
          mono += 50;
          if (venue === 'lighter') wsSubscribed = true;
          return {
            kind: 'done',
            filledQty: 0,
            avgPrice: null,
            note: venue === 'entropy' ? '未成交：Order could not immediately match' : '交易所撤销：canceled-too-much-slippage',
            ackAt: wall,
            confirmAt: wall,
            confirmSource: venue === 'entropy' ? 'sync' : 'ws',
            prepMs: 1,
            httpMs: 20,
            totalMs: 50,
          };
        },
        async resolve() { return { kind: 'absent', reason: 'noop' }; },
      }),
      venueProblem: () => vProb,
      markets: venue => [MARKET_NVDA(venue)],
      market: (venue, symbol) => symbol === 'NVDA' ? MARKET_NVDA(venue) : undefined,
      quote: () => ({ bid: 182.1, ask: 182.2, at: quoteAt }),
      hasActivePosition: () => hasPos,
      privateWsSubscribed: () => wsSubscribed,
      stopped: () => false,
      stopSignal: ac.signal,
    });

    const recoveredGap = bencher.view().legacy!;
    assert.deepEqual(recoveredGap, { firstClientId: BENCH_CLIENT_ID_BASE + 1, lastClientId: null, knownHighWater: BENCH_CLIENT_ID_BASE + 55 });
    assert.throws(() => bencher.start({ confirmed: true, venue: 'lighter', symbol: 'NVDA', count: 1 }), /旧版测速/);
    await assert.rejects(bencher.settle({ legacy: true, ...recoveredGap, highWater: BENCH_CLIENT_ID_BASE + 54, confirm: String(BENCH_CLIENT_ID_BASE + 54) }), /最高自编号/);
    await bencher.settle({ legacy: true, ...recoveredGap, highWater: BENCH_CLIENT_ID_BASE + 57, confirm: String(BENCH_CLIENT_ID_BASE + 57) });
    bencher.start({ confirmed: true, venue: 'lighter', symbol: 'NVDA', count: 1, intervalMs: 500 });
    const v1 = await waitDone(() => bencher.view());
    assert.equal(v1.history[0]!.status, 'completed');
    assert.equal(v1.history[0]!.infoRttMs, null);
    assert.match(v1.history[0]!.error ?? '', /基线接口探测失败/);
    assert.equal(v1.history[0]!.privateWsSubscribed, true, '测速途中 WS 建连应回填 privateWsSubscribed');
    assert.equal(v1.history[0]!.probes[0]!.clientId, BENCH_CLIENT_ID_BASE + 58);
    assert.deepEqual(v1.history[1]!.summary.confirmSources, { sync: 0, ws: 0, rest: 0 });

    scriptMode = 'throw';
    bencher.start({ confirmed: true, venue: 'entropy', symbol: 'NVDA', count: 2, intervalMs: 500 });
    const vThrow = await waitDone(() => bencher.view());
    assert.equal(vThrow.history[0]!.status, 'aborted');
    assert.equal(vThrow.history[0]!.unknownOutcome, true);
    assert.ok(bencher.alerts().some(a => a.text.includes('结果未知') && !a.text.includes(ADDRESS)));
    const interrupted = vThrow.pending[0]!;
    await bencher.settle({ ...interrupted, confirm: String(interrupted.clientId) });
    scriptMode = 'ok';

    bencher.start({ confirmed: true, venue: 'entropy', symbol: 'NVDA', count: 2, intervalMs: 500 });
    await new Promise(resolve => setTimeout(resolve, 30));
    hasPos = true;
    const vPos = await waitDone(() => bencher.view());
    assert.equal(vPos.history[0]!.status, 'aborted');
    assert.match(vPos.history[0]!.error ?? '', /活跃|未结束的实盘持仓/);
    hasPos = false;

    bencher.start({ confirmed: true, venue: 'lighter', symbol: 'NVDA', count: 2, intervalMs: 500 });
    await new Promise(resolve => setTimeout(resolve, 30));
    quoteAt = wall - 20_000;
    const vStale = await waitDone(() => bencher.view());
    assert.equal(vStale.history[0]!.status, 'aborted');
    assert.match(vStale.history[0]!.error ?? '', /报价已过期/);
    quoteAt = wall;

    bencher.start({ confirmed: true, venue: 'lighter', symbol: 'NVDA', count: 2, intervalMs: 500 });
    await new Promise(resolve => setTimeout(resolve, 30));
    vProb = '签名器临时不可用';
    const vSigner = await waitDone(() => bencher.view());
    assert.equal(vSigner.history[0]!.status, 'aborted');
    assert.equal(vSigner.history[0]!.error, '签名器临时不可用');
  } finally {
    ac.abort();
    store.close();
  }
}));

test('双向风控、20条告警防挤丢与并发 perpDexs 去重', async () => {
  let dexCalls = 0;
  let mono = 0;
  let releaseDex = () => {};
  const gateDex = new Promise<void>(resolve => { releaseDex = resolve; });
  const slowTrader = createEntropyTrader({
    key: { address: ADDRESS, privateKey: ENTROPY_KEY },
    monoNow: () => ++mono,
    now: () => T0,
    fetchImpl: (async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { type?: string };
      const identity = agentResponse(body.type, ADDRESS);
      if (identity) return identity;
      if (body.type === 'perpDexs') {
        dexCalls++;
        await gateDex;
        return Response.json([null, { name: ENTROPY_ENDPOINTS.dex }]);
      }
      return Response.json({ status: 'ok', response: { type: 'order', data: { statuses: [{ error: 'Order could not immediately match' }] } } });
    }) as typeof fetch,
  });
  const ioSpec = MARKET_NVDA('entropy');
  const abortedCaller = new AbortController();
  const pSlowA = slowTrader.place({ market: ioSpec, side: 'buy', qty: 0.1, limit: 176, reduceOnly: false, clientId: 10 }, () => new AbortController().signal);
  const pSlowB = slowTrader.place({ market: ioSpec, side: 'buy', qty: 0.1, limit: 176, reduceOnly: false, clientId: 11 }, () => abortedCaller.signal);
  abortedCaller.abort(new Error('timeout-B'));
  const resB = await pSlowB;
  assert.match((resB as { note: string }).note, /^没有发出：/, 'B 自身 signal 中止应立即退出不阻塞');
  releaseDex();
  const resA = await pSlowA;
  assert.equal((resA as { note: string }).note, '未成交：Order could not immediately match');
  assert.equal(dexCalls, 1, '并发冷启动只发一次 perpDexs');

  await withTempDir('tp-dex-bench-bidir-', async dir => {
    let holder: ReturnType<typeof openVarLighter> | undefined;
    try {
    setupKeys(dir);
    let wall = T0;
    const preStore = openVarLighterStore(path.join(dir, VARLIGHTER_FILE));
    for (let i = 1; i <= 20; i++) {
      const pos: LivePosition = {
        id: `stuck-${i}`,
        symbol: 'rh:ETH|lighter:ETH',
        direction: 'a_rich',
        ratio: 1,
        state: 'stuck',
        step: 'settle',
        openedAt: wall - 60_000,
        updatedAt: wall - 60_000,
        closedAt: null,
        a: { venue: 'rh', symbol: 'ETH', side: 'sell', qty: 0.1, entryQuote: 300, exitQty: 0, exitQuote: 0, feesUsd: 0, estimated: false, code: 'ETH' },
        b: { venue: 'lighter', symbol: 'ETH', side: 'buy', qty: 0.1, entryQuote: 300, exitQty: 0, exitQuote: 0, feesUsd: 0, estimated: false, code: 'ETH' },
        plan: { qty: 0.1, limit: 3000 },
        pending: null,
        tries: 1,
        retryAt: 0,
        closeReason: null,
        singleLeg: true,
        netUsd: null,
        note: `需要人工处理 #${i}`,
      };
      preStore.saveLive(pos);
    }
    preStore.setState(LIVE_SETTINGS_KEY, { on: true, pairs: ['lighter:NVDA|entropy:NVDA'], limits: { perTradeUsd: 20, maxOpen: 20, dailyLossUsd: 50, slippageBps: 30 } }, wall);
    preStore.close();

    const sockets: MockSocket[] = [];
    let releaseProbe = () => {};
    let probeGate = new Promise<void>(resolve => { releaseProbe = resolve; });

    const fetchImpl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes('hyperliquid') && typeof init?.body === 'string') {
        const body = JSON.parse(init.body) as { type?: string; dex?: string };
        if (body.type === 'perpDexs') return Response.json([null, { name: 'io' }]);
        if (body.type === 'userAbstraction') return Response.json('unifiedAccount');
        if (body.type === 'spotClearinghouseState') return Response.json({ balances: [{ coin: 'USDC', token: 0, total: '500', hold: '0' }] });
        if (body.type === 'clearinghouseState') return Response.json({ marginSummary: { accountValue: '0', totalMarginUsed: '0' }, withdrawable: '0', assetPositions: [] });
        if (body.dex === 'io' || body.type === 'metaAndAssetCtxs') {
          return Response.json([{ universe: [{ name: 'io:NVDA', szDecimals: 2 }], collateralToken: 0 }, [{ markPx: '182.15', oraclePx: '182.10', funding: '0' }]]);
        }
      }
      if (url.includes('/api/v1/account')) {
        return Response.json({ code: 200, accounts: [{ account_index: 1001, collateral: '500', available_balance: '500', total_asset_value: '500', assets: [], positions: [] }] });
      }
      if (url.includes('orderBookDetails')) {
        return Response.json({ code: 200, order_book_details: [{ symbol: 'NVDA', market_id: 110, market_type: 'perp', status: 'active', size_decimals: 2, price_decimals: 2, min_base_amount: '0.01', min_quote_amount: '10', taker_fee: '0', maker_fee: '0', mark_price: '182.15' }] });
      }
      return Response.json({ listings: [] });
    };

    holder = openVarLighter(dir, {
      fetchImpl: fetchImpl as typeof fetch,
      accounts: () => ({ accounts: { lighter: { accountIndex: 1001 }, rh: { accountIndex: 2002 }, entropy: { address: ADDRESS } }, problem: null }),
      connect: url => { const s = new MockSocket(url); sockets.push(s); return s; },
      now: () => wall,
      monoNow: () => wall - T0 + 100,
      signerProblem: () => null,
      traders: () => ({
        async place() {
          await probeGate;
          return { kind: 'unknown', reason: 'HTTP 504' };
        },
        async resolve() { return { kind: 'absent', reason: 'noop' }; },
      }),
    }, () => {});
    const engine = holder.engine!;
    await engine.refreshCatalog(AbortSignal.timeout(5_000), 'entropy');
    await engine.refreshCatalog(AbortSignal.timeout(5_000), 'lighter');
    await engine.refreshAccounts(() => AbortSignal.timeout(5_000));
    engine.startStreams();
    await new Promise(resolve => setTimeout(resolve, 20));

    sockets.find(s => s.url.includes('hyperliquid'))!.push({
      channel: 'bbo',
      data: { coin: 'io:NVDA', time: wall, bbo: [{ px: '182.10', sz: '10', n: 1 }, { px: '182.20', sz: '10', n: 1 }] },
    });

    const views = varLighterViews(holder);
    const pair: PairInfo = {
      key: 'lighter:NVDA|entropy:NVDA',
      symbol: 'NVDA',
      name: 'NVIDIA',
      kind: 'equity',
      identity: 'verified',
      gapBps: 0,
      custom: false,
      note: '',
      ratio: 1,
      a: { venue: 'lighter', symbol: 'NVDA', market: MARKET_NVDA('lighter') },
      b: { venue: 'entropy', symbol: 'NVDA', market: MARKET_NVDA('entropy') },
    };

    assert.deepEqual(engine.live()!.blocker(pair, 20), { reason: '实盘持仓已到上限 20 笔', attention: false });

    views.orderBenchStart({ confirmed: true, venue: 'entropy', symbol: 'NVDA', count: 1, intervalMs: 500 });
    const whileRunning = engine.live()!.blocker(pair, 20);
    assert.ok(whileRunning && whileRunning.reason.includes('正在对 Entropy'));
    assert.equal(whileRunning.attention, false);

    const forward = localDexForward(views, () => {});
    assert.equal((await forward.page({ method: 'POST', path: 'live/keys', query: [], body: { venue: 'entropy', address: ADDRESS, privateKey: ENTROPY_KEY } })).status, 409);
    assert.equal((await forward.page({ method: 'POST', path: 'live/keys/remove', query: [], body: { venue: 'entropy' } })).status, 409);

    releaseProbe();
    await waitDone(() => views.orderBench() as OrderBenchView);
    const alerts20 = engine.liveAlerts().slice(0, 20);
    assert.ok(alerts20.some(a => a.key.startsWith('orderbench:unknown:')), '即使 liveTrader 满 20 条告警，测速高危告警仍须落在前 20 条内');
    const afterUnknown = engine.live()!.blocker(pair, 20);
    assert.ok(afterUnknown && afterUnknown.reason.includes('结果未知') && afterUnknown.attention === true);

    views.orderBenchClear();
    assert.match(engine.live()!.blocker(pair, 20)!.reason, /结果未知/, '清空历史保留阻塞');
    const [pending] = (views.orderBench() as OrderBenchView).pending;
    assert.equal((await forward.page({ method: 'POST', path: 'order-bench/settle', query: [], body: { ...pending, confirm: String(pending!.clientId) } })).status, 200);
    assert.deepEqual(engine.live()!.blocker(pair, 20), { reason: '实盘持仓已到上限 20 笔', attention: false });
    } finally {
      holder?.engine?.close();
    }
  });
});

for (const fault of ['read', 'claim', 'receipt', 'both-writes'] as const) test(`停止测速在回执故障 (${fault}) 后不中断在途探针，只跳过后续探针`, () => withTempDir('tp-dex-bench-stop-', async dir => {
  const ac = new AbortController();
  const store = openVarLighterStore(path.join(dir, VARLIGHTER_FILE));
  try {
    const keys = setupKeys(dir);
    let wall = T0;
    let mono = 1000;
    let entered1 = () => {};
    const probe1Entered = new Promise<void>(resolve => { entered1 = resolve; });
    let release1 = () => {};
    const probe1Gate = new Promise<void>(resolve => { release1 = resolve; });
    let entered2 = () => {};
    const probe2Entered = new Promise<void>(resolve => { entered2 = resolve; });
    let placeCalls = 0;
    let signalAtRelease1: boolean | null = null;
    let shutdownSignalAborted = false;

    const bencher = createOrderBencher({
      store,
      keys,
      now: () => wall,
      monoNow: () => mono,
      log: () => {},
      fetchImpl: (async () => Response.json('unifiedAccount')) as typeof fetch,
      trader: () => ({
        async place(_order, signalFor) {
          placeCalls++;
          if (placeCalls === 1) {
            entered1();
            await probe1Gate;
            signalAtRelease1 = signalFor().aborted;
            mono += 40;
            return {
              kind: 'done',
              filledQty: 0,
              avgPrice: null,
              note: '未成交：Order could not immediately match',
              ackAt: wall,
              confirmAt: wall,
              confirmSource: 'sync',
              prepMs: 2,
              httpMs: 38,
              totalMs: 40,
            };
          }
          entered2();
          const sig = signalFor();
          await new Promise<void>(resolve => {
            if (sig.aborted) { resolve(); return; }
            sig.addEventListener('abort', () => resolve(), { once: true });
          });
          shutdownSignalAborted = sig.aborted;
          return { kind: 'unknown', reason: 'aborted' };
        },
        async resolve() { return { kind: 'absent', reason: 'noop' }; },
      }),
      venueProblem: () => null,
      markets: venue => [MARKET_NVDA(venue)],
      market: (venue, symbol) => symbol === 'NVDA' ? MARKET_NVDA(venue) : undefined,
      quote: () => ({ bid: 182.1, ask: 182.2, at: wall }),
      hasActivePosition: () => false,
      privateWsSubscribed: () => false,
      stopped: () => false,
      stopSignal: ac.signal,
    });

    const started = bencher.start({ confirmed: true, venue: 'entropy', symbol: 'NVDA', count: 2, intervalMs: 500 });
    await probe1Entered;

    const subject = 's'.repeat(43), stopInput = { runId: started.active!.id };
    const stopId = dexCommandFixtureId('order-bench-stop', stopInput), stopKey = dexCommandKey(stopId);
    let failing = true;
    const commands = createDexCommandStore({ ...store,
      state(key) {
        if (failing && fault === 'read' && key === stopKey) throw new Error('模拟测速命令查询失败');
        return store.state(key);
      },
      setState(key, value, at) {
        store.setState(key, value, at);
        if (!failing) return;
        if (fault === 'both-writes' && key.endsWith(stopId)) throw new Error('模拟两处测速编号写入失败');
        if (key === stopKey && (fault === 'claim' || fault === 'receipt' && (value as { receipt?: unknown })?.receipt)) {
          throw new Error('模拟测速命令写入失败');
        }
      },
    }, () => wall);
    let calls = 0;
    const stop = async (body: unknown, commit?: DexCommandWrite) => {
      calls++;
      return { status: 200, body: bencher.stop(body, commit) };
    };
    const outcome = await commands.submit('order-bench-stop', { requestId: stopId, input: stopInput }, subject, stop, () => undefined);
    assert.equal((outcome.body as TradeRequestStatus).state, fault === 'read' ? 'accepted' : 'unknown');
    assert.equal(commands.read('order-bench-stop', stopId, subject, () => undefined).state, fault === 'read' ? 'unavailable' : 'unknown');
    assert.ok(bencher.view().active, '停止后在途探针结束前仍保留运行状态');
    const conflict = await commands.submit('order-bench-stop', { requestId: stopId, input: { runId: 'other' } }, subject, stop, () => undefined);
    assert.equal(conflict.status, 409);
    assert.equal(calls, fault === 'receipt' ? 2 : 1);
    release1();

    const afterStop = await waitDone(() => bencher.view());
    assert.equal(signalAtRelease1, false, '用户点击停止测速不得中止已经在途的 trader.place 请求');
    assert.equal(placeCalls, 1, '已请求停止时应在第一笔在途探针结束后跳过第二笔');
    assert.equal(afterStop.history[0]!.status, 'stopped');
    assert.equal(afterStop.history[0]!.probes.length, 1);
    assert.equal(afterStop.history[0]!.unknownOutcome, false);
    assert.equal(afterStop.history[0]!.unexpectedFill, false);
    assert.equal(bencher.alerts().length, 0);
    assert.equal(bencher.liveBlock('entropy', 'NVDA'), null);

    failing = false;
    const legacyStart = { confirmed: true, venue: 'entropy', symbol: 'NVDA', count: 1, intervalMs: 500 };
    assert.throws(() => bencher.start({ ...legacyStart, requestId: stopId }),
      (error: unknown) => error instanceof OrderBenchError && error.status === 400 && error.code === 'invalid_request_id');
    const restartedCommands = createDexCommandStore(store, () => wall);
    if (fault === 'both-writes') {
      assert.equal(restartedCommands.read('order-bench-stop', stopId, subject, () => undefined).state, 'unknown');
      const changedRun = await restartedCommands.submit('order-bench-stop', { requestId: stopId, input: { runId: 'ob-next' } },
        subject, async () => assert.fail('停止编号不能改为其他测速任务'), () => undefined);
      assert.equal(changedRun.status, 409);
    }
    const reuse = await restartedCommands.submit('order-bench-start', { requestId: stopId, input: legacyStart }, subject,
      async () => assert.fail('停止编号不能启动测速'), () => undefined);
    assert.equal(reuse.status, 400);
    assert.equal(bencher.view().active, null);
    assert.equal(placeCalls, 1);
    bencher.start({ ...legacyStart, requestId: randomUUID() });
    await probe2Entered;
    await bencher.idle();
    assert.equal(shutdownSignalAborted, true, '停服 idle() 须立即中止在途探针信号');
  } finally {
    ac.abort();
    store.close();
  }
}));

test('测速计时口径：setupMs 单独记录启动预热，单笔 prepMs/totalMs 含前置落盘且不含间隔暂停，旧历史无 setupMs 兼容加载', () => withTempDir('tp-dex-bench-timing-', async dir => {
  const ac = new AbortController();
  const store = openVarLighterStore(path.join(dir, VARLIGHTER_FILE));
  try {
    const keys = setupKeys(dir);
    let wall = T0;
    let mono = 1000;

    // 1. 预置一条无 setupMs 的旧版历史记录（配合合法水位），验证向后兼容
    const legacyProbe: OrderBenchProbeView = {
      seq: 1, sentAt: T0 - 60_000, clientId: BENCH_CLIENT_ID_BASE + 1, cloid: null,
      bid: 182, ask: 182.2, limit: 176.54, qty: 0.07, notionalUsd: 12.36,
      prepMs: 2, httpMs: 38, totalMs: 40, confirmSource: 'sync', classification: 'ok', status: 'ok',
    };
    store.setState(ORDER_BENCH_RUNTIME_KEY, { lastClientId: BENCH_CLIENT_ID_BASE + 1 }, wall);
    store.setState(ORDER_BENCH_PENDING_KEY, [], wall);
    store.setState(ORDER_BENCH_REVIEWED_KEY, BENCH_CLIENT_ID_BASE + 1, wall);
    store.setState(ORDER_BENCH_HISTORY_KEY, [{
      id: 'ob-legacy-nosetup',
      venue: 'entropy',
      venueName: 'Entropy',
      symbol: 'NVDA',
      method: 'far_ioc',
      count: 1,
      intervalMs: 1500,
      offsetBps: 300,
      note: '旧版记录',
      status: 'completed',
      startedAt: T0 - 60_000,
      finishedAt: T0 - 59_900,
      infoRttMs: 25,
      accountMode: 'unifiedAccount',
      accountModeLabel: '统一账户（unifiedAccount）',
      privateWsSubscribed: null,
      unexpectedFill: false,
      unknownOutcome: false,
      error: null,
      summary: summarizeBenchProbes([legacyProbe]),
      probes: [legacyProbe],
    }], wall);

    // 2. 拦截持久化事务模拟意图落盘 5ms（不含保存结果的第二次 savePending），warm 耗时 35ms > 基线 12ms
    const origTx = store.writeLiveTransaction.bind(store);
    store.writeLiveTransaction = work => {
      mono += 5;
      origTx(work);
    };

    let placeMode: 'done' | 'unknownWithTimings' | 'throw' = 'done';
    let holdWarm = false;
    let enteredWarm = () => {};
    let warmEntered = new Promise<void>(resolve => { enteredWarm = resolve; });
    let releaseWarm = () => {};
    let warmGate = new Promise<void>(resolve => { releaseWarm = resolve; });

    const bencher = createOrderBencher({
      store,
      keys,
      now: () => wall,
      monoNow: () => mono,
      log: () => {},
      fetchImpl: (async (_input: string | URL | Request, init?: RequestInit) => {
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) as { type?: string } : {};
        if (body.type === 'perpDexs') { mono += 12; return Response.json([null, { name: 'io' }]); }
        if (body.type === 'userAbstraction') return Response.json('unifiedAccount');
        throw new Error('unexpected fetch');
      }) as typeof fetch,
      trader: () => ({
        async warm() {
          if (holdWarm) {
            enteredWarm();
            await warmGate;
            return;
          }
          await new Promise(resolve => setTimeout(resolve, 10));
          mono += 35;
        },
        async place(order) {
          order.beforeSend?.();
          if (placeMode === 'throw') {
            mono += 12;
            throw new Error('socket fail');
          }
          if (placeMode === 'unknownWithTimings') {
            mono += 60;
            return { kind: 'unknown', reason: 'HTTP 504', prepMs: 4, totalMs: 60 };
          }
          mono += 40;
          return {
            kind: 'done',
            filledQty: 0,
            avgPrice: null,
            note: '未成交：Order could not immediately match',
            ackAt: wall,
            confirmAt: wall,
            confirmSource: 'sync',
            prepMs: 3,
            httpMs: 37,
            totalMs: 40,
          };
        },
        async resolve() { return { kind: 'absent', reason: 'noop' }; },
      }),
      venueProblem: () => null,
      markets: venue => [MARKET_NVDA(venue)],
      market: (venue, symbol) => symbol === 'NVDA' ? MARKET_NVDA(venue) : undefined,
      quote: () => ({ bid: 182.1, ask: 182.2, at: wall }),
      hasActivePosition: () => false,
      privateWsSubscribed: () => false,
      stopped: () => ac.signal.aborted,
      stopSignal: ac.signal,
    });

    const initialView = bencher.view();
    assert.equal(initialView.history.length, 1);
    assert.equal(initialView.history[0]!.setupMs, undefined);

    bencher.start({ confirmed: true, venue: 'entropy', symbol: 'NVDA', count: 2, intervalMs: 500, offsetBps: 300 });
    const doneView = await waitDone(() => bencher.view());
    const run = doneView.history[0]!;
    assert.equal(run.infoRttMs, 12);
    assert.equal(run.setupMs, 47, 'setupMs 应覆盖基线与 warm 启动阶段总耗时（12 + 35 = 47），且与单笔隔离');
    assert.equal(run.probes.length, 2);
    // 每笔：落盘 prePlaceMs=5 + trader.prepMs=3 => prepMs=8；httpMs=37 保持纯提交；totalMs = 5 + 40 = 45；不含 500ms intervalMs
    for (const p of run.probes) {
      assert.equal(p.prepMs, 8);
      assert.equal(p.httpMs, 37);
      assert.equal(p.totalMs, 45);
    }
    assert.equal(run.summary.prepMs?.p50, 8);
    assert.equal(run.summary.httpMs?.p50, 37);
    assert.equal(run.summary.totalMs?.p50, 45);

    // 3. unknown 带计时时：prepMs/totalMs 叠加 prePlaceMs=5，httpMs 为 null 且不混入成功分布
    placeMode = 'unknownWithTimings';
    bencher.start({ confirmed: true, venue: 'entropy', symbol: 'NVDA', count: 2, intervalMs: 500, offsetBps: 300 });
    const unkView1 = await waitDone(() => bencher.view());
    const unkRun1 = unkView1.history[0]!;
    assert.equal(unkRun1.status, 'aborted');
    assert.equal(unkRun1.probes.length, 1);
    assert.equal(unkRun1.probes[0]!.prepMs, 9);
    assert.equal(unkRun1.probes[0]!.httpMs, null);
    assert.equal(unkRun1.probes[0]!.totalMs, 65);
    assert.equal(unkRun1.summary.unknownCount, 1);
    assert.equal(unkRun1.summary.prepMs, null);
    assert.equal(unkRun1.summary.totalMs, null);
    await bencher.settle({ ...unkView1.pending[0]!, confirm: String(unkView1.pending[0]!.clientId) });

    // 4. trader.place 抛错（无 prepMs/totalMs）：prepMs 为 null、totalMs 含落盘 prePlaceMs(5) + 异常耗时(12) = 17
    placeMode = 'throw';
    bencher.start({ confirmed: true, venue: 'entropy', symbol: 'NVDA', count: 2, intervalMs: 500, offsetBps: 300 });
    const unkView2 = await waitDone(() => bencher.view());
    const unkRun2 = unkView2.history[0]!;
    assert.equal(unkRun2.status, 'aborted');
    assert.equal(unkRun2.probes.length, 1);
    assert.equal(unkRun2.probes[0]!.prepMs, null);
    assert.equal(unkRun2.probes[0]!.httpMs, null);
    assert.equal(unkRun2.probes[0]!.totalMs, 17);
    await bencher.settle({ ...unkView2.pending[0]!, confirm: String(unkView2.pending[0]!.clientId) });

    // 5. setup 阶段被中止时 setupMs 保持 null
    holdWarm = true;
    const setupAborted = bencher.start({ confirmed: true, venue: 'entropy', symbol: 'NVDA', count: 1, intervalMs: 500, offsetBps: 300 });
    await warmEntered;
    bencher.stop({ runId: setupAborted.active!.id });
    releaseWarm();
    const abortedView = await waitDone(() => bencher.view());
    assert.equal(abortedView.history[0]!.status, 'stopped');
    assert.equal(abortedView.history[0]!.setupMs, null);
    assert.equal(abortedView.history[0]!.probes.length, 0);
  } finally {
    ac.abort();
    store.close();
  }
}));

test('远价 ALO 挂撤参数校验：仅 Entropy 支持、cancelDelayMs 范围与幂等指纹隔离', () => {
  const okAlo = readOrderBenchRequest({ confirmed: true, venue: 'entropy', symbol: 'NVDA', probeType: 'far_alo_cancel', cancelDelayMs: 400, count: 3, intervalMs: 1000, offsetBps: 300 });
  assert.equal(okAlo.probeType, 'far_alo_cancel');
  assert.equal(okAlo.cancelDelayMs, 400);

  const defaultDelay = readOrderBenchRequest({ confirmed: true, venue: 'entropy', symbol: 'NVDA', probeType: 'far_alo_cancel' });
  assert.equal(defaultDelay.cancelDelayMs, 300);

  const defaultIoc = readOrderBenchRequest({ confirmed: true, venue: 'entropy', symbol: 'NVDA' });
  assert.equal(defaultIoc.probeType, 'far_ioc');
  assert.equal(defaultIoc.cancelDelayMs, undefined);

  assert.throws(() => readOrderBenchRequest({ confirmed: true, venue: 'lighter', symbol: 'NVDA', probeType: 'far_alo_cancel' }), /仅支持 Entropy/);
  assert.throws(() => readOrderBenchRequest({ confirmed: true, venue: 'rh', symbol: 'NVDA', probeType: 'far_alo_cancel' }), /仅支持 Entropy/);
  assert.throws(() => readOrderBenchRequest({ confirmed: true, venue: 'entropy', symbol: 'NVDA', probeType: 'far_ioc', cancelDelayMs: 300 }), /不支持设置撤单前驻留/);
  assert.throws(() => readOrderBenchRequest({ confirmed: true, venue: 'entropy', symbol: 'NVDA', probeType: 'far_alo_cancel', cancelDelayMs: 50 }), /100 到 3000/);
  assert.throws(() => readOrderBenchRequest({ confirmed: true, venue: 'entropy', symbol: 'NVDA', probeType: 'far_alo_cancel', cancelDelayMs: 5000 }), /100 到 3000/);
  assert.throws(() => readOrderBenchRequest({ confirmed: false, venue: 'entropy', symbol: 'NVDA', probeType: 'far_alo_cancel' }), /真实挂入簿再撤单/);
});

test('Entropy 远价 ALO 挂撤测速全路径：正常链上拆解与校准、时钟偏移回退、429 跨重试 L203、停跑必撤单、未知补撤与残单阻断', () => withTempDir('tp-dex-bench-alo-', async dir => {
  const ac = new AbortController();
  const store = openVarLighterStore(path.join(dir, VARLIGHTER_FILE));
  try {
    const keys = setupKeys(dir);
    let wall = T0;
    let mono = 10_000;
    let scenario:
      | 'normal'
      | 'skew'
      | 'retry429'
      | 'stopDuringDwell'
      | 'placeUnknownOpen'
      | 'placeUnknownAbsent'
      | 'cancelStillOpen'
      | 'cancelFilled'
      | 'cancelSuccessStatusUnknown'
      | 'cancelSuccessStatusAbsent'
      | 'cancelSuccessNonTerminal'
      | 'cancelErrRestConfirmed'
      | 'cancelErrAllFailed' = 'normal';
    let cancelCalls = 0;
    let placeCalls = 0;
    let statusCalls = 0;
    let dwellEntered = () => {};
    let dwellGate = new Promise<void>(resolve => { dwellEntered = resolve; });
    let holdDwell = false;

    const bencher = createOrderBencher({
      store,
      keys,
      now: () => wall,
      monoNow: () => mono,
      log: () => {},
      fetchImpl: (async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { type?: string };
        if (body.type === 'perpDexs') return Response.json([null, { name: 'io' }]);
        if (body.type === 'userAbstraction') return Response.json('default');
        return Response.json({});
      }) as typeof fetch,
      pause: async (ms, signal) => {
        if (holdDwell && ms === 300) {
          dwellEntered();
          await new Promise<void>(resolve => {
            if (signal.aborted) { resolve(); return; }
            signal.addEventListener('abort', () => resolve(), { once: true });
          });
          return !signal.aborted;
        }
        wall += ms;
        mono += ms;
        return !signal.aborted;
      },
      trader: () => ({
        async place() { return { kind: 'done', filledQty: 0, avgPrice: null, note: '未成交：Order could not immediately match' }; },
        async resolve() { return { kind: 'absent', reason: 'noop' }; },
        async placeAlo() {
          placeCalls++;
          const sendAt = wall;
          mono += 350;
          wall += 350;
          if (scenario === 'placeUnknownOpen' || scenario === 'placeUnknownAbsent') {
            return { kind: 'unknown', reason: 'HTTP 504', sendAt, prepMs: 5, totalMs: 350, submitTransport: 'ws' };
          }
          return { kind: 'resting', oid: 5000 + placeCalls, note: '已挂入簿', sendAt, ackAt: wall, prepMs: 5, httpMs: 345, totalMs: 350, submitTransport: 'ws' };
        },
        async cancelByCloid() {
          cancelCalls++;
          const sendAt = wall;
          if (scenario === 'retry429' && cancelCalls === 1) {
            mono += 80;
            wall += 80;
            return { kind: 'rejected', note: '撤单未受理（HTTP 429）', rateLimited: true, sendAt, ackAt: wall, prepMs: 4, httpMs: 76, totalMs: 80, submitTransport: 'ws' };
          }
          if (scenario === 'cancelErrRestConfirmed' || scenario === 'cancelErrAllFailed') {
            mono += 120;
            wall += 120;
            return { kind: 'unknown', reason: 'HTTP 502', sendAt, prepMs: 4, totalMs: 120, submitTransport: 'ws' };
          }
          mono += 300;
          wall += 300;
          return { kind: 'canceled', note: '已撤单', sendAt, ackAt: wall, prepMs: 4, httpMs: 296, totalMs: 300, submitTransport: 'ws' };
        },
        async queryOrderStatus(ord) {
          statusCalls++;
          if (scenario === 'placeUnknownOpen') {
            if (cancelCalls > 0) {
              return { kind: 'order', status: 'canceled', working: false, terminalCanceled: true, filledQty: 0, origQty: ord.qty, oid: 7777, placeChainAt: wall - 400, statusChainAt: wall - 80, note: '查单结果：canceled' };
            }
            return { kind: 'order', status: 'open', working: true, terminalCanceled: false, filledQty: 0, origQty: ord.qty, oid: 7777, placeChainAt: wall - 100, statusChainAt: wall - 100, note: '查单结果：open' };
          }
          if (scenario === 'placeUnknownAbsent') {
            return { kind: 'absent', reason: '交易所查无此单' };
          }
          if (scenario === 'cancelStillOpen') {
            return { kind: 'order', status: 'open', working: true, terminalCanceled: false, filledQty: 0, origQty: ord.qty, oid: 8888, placeChainAt: wall - 600, statusChainAt: wall - 600, note: '查单结果：open' };
          }
          if (scenario === 'cancelFilled') {
            return { kind: 'order', status: 'filled', working: false, terminalCanceled: false, filledQty: ord.qty, origQty: ord.qty, oid: 9999, placeChainAt: wall - 600, statusChainAt: wall - 100, note: '查单结果：filled' };
          }
          if (scenario === 'cancelSuccessStatusUnknown' || scenario === 'cancelErrAllFailed') {
            return { kind: 'unknown', reason: '查单应答与原订单标的、自编号或委托不符' };
          }
          if (scenario === 'cancelSuccessStatusAbsent') {
            return { kind: 'absent', reason: '交易所查无此单' };
          }
          if (scenario === 'cancelSuccessNonTerminal') {
            return { kind: 'order', status: 'rejected', working: false, terminalCanceled: false, filledQty: 0, origQty: ord.qty, oid: 9001, placeChainAt: wall - 500, statusChainAt: wall - 100, note: '查单结果：rejected' };
          }
          if (scenario === 'cancelErrRestConfirmed') {
            return { kind: 'order', status: 'canceled', working: false, terminalCanceled: true, filledQty: 0, origQty: ord.qty, oid: 5000 + placeCalls, placeChainAt: wall - 500, statusChainAt: wall - 60, note: '查单结果：canceled' };
          }
          if (scenario === 'skew') {
            // 模拟本机时钟领先交易所：placeChainAt 比 placeSendAt 早 40ms，触发 clockSkewSuspected 回退 RTT 比例估算
            return {
              kind: 'order',
              status: 'canceled',
              working: false,
              terminalCanceled: true,
              filledQty: 0,
              origQty: ord.qty,
              oid: 5000 + placeCalls,
              placeChainAt: wall - 950 - 40,
              statusChainAt: wall - 300 + 180,
              note: '查单结果：canceled',
            };
          }
          // 正常路径：挂单 sendToChain=220ms / chainToAck=130ms，撤单 sendToChain=190ms / chainToAck=110ms
          const cancelAckAt = wall;
          const cancelSendAt = cancelAckAt - 300;
          const placeSendAt = cancelSendAt - 300 - 350;
          return {
            kind: 'order',
            status: 'canceled',
            working: false,
            terminalCanceled: true,
            filledQty: 0,
            origQty: ord.qty,
            oid: 5000 + placeCalls,
            placeChainAt: placeSendAt + 220,
            statusChainAt: cancelSendAt + 190,
            note: '查单结果：canceled',
          };
        },
      }),
      venueProblem: () => null,
      markets: () => [MARKET_NVDA('entropy')],
      market: () => MARKET_NVDA('entropy'),
      quote: () => ({ bid: 182.1, ask: 182.2, at: wall }),
      hasActivePosition: () => false,
      privateWsSubscribed: () => false,
      entropyWsReady: () => true,
      stopped: () => false,
      stopSignal: ac.signal,
    });

    // 1. 正常 2 笔远价 ALO 挂撤：核对链上拆解与模拟盘校准建议
    scenario = 'normal';
    bencher.start({ confirmed: true, venue: 'entropy', symbol: 'NVDA', probeType: 'far_alo_cancel', cancelDelayMs: 300, count: 2, intervalMs: 500, offsetBps: 300, note: 'ALO 实测' });
    const vNorm = await waitDone(() => bencher.view());
    const rNorm = vNorm.history[0]!;
    assert.equal(rNorm.method, 'far_alo_cancel');
    assert.equal(rNorm.cancelDelayMs, 300);
    assert.equal(rNorm.status, 'completed');
    assert.equal(rNorm.summary.okCount, 2);
    assert.equal(rNorm.summary.placeAckMs?.p50, 345);
    assert.equal(rNorm.summary.cancelAckMs?.p50, 300);
    assert.equal(rNorm.summary.placeSendToChainMs?.p50, 220);
    assert.equal(rNorm.summary.placeChainToAckMs?.p50, 130);
    assert.equal(rNorm.summary.cancelSendToChainMs?.p50, 190);
    assert.equal(rNorm.summary.cancelChainToAckMs?.p50, 110);
    assert.deepEqual(rNorm.summary.chainCoverage, { covered: 2, total: 2 });
    assert.equal(rNorm.summary.makerCalibration?.clockSkewSuspected, false);
    assert.equal(rNorm.summary.makerCalibration?.simPlaceLatencyMs, 220);
    assert.equal(rNorm.summary.makerCalibration?.simCancelLatencyMs, 190);
    assert.equal(rNorm.summary.makerCalibration?.simFillNotifyMs, 130);
    assert.equal(rNorm.summary.makerCalibration?.simHedgeLatencyMs, null);
    assert.equal(vNorm.pending.length, 0);

    // 2. 时钟偏移回退：单向中位数 <= 0 时不截断负值且 makerCalibration 自动回退 RTT 比例估算
    scenario = 'skew';
    bencher.start({ confirmed: true, venue: 'entropy', symbol: 'NVDA', probeType: 'far_alo_cancel', cancelDelayMs: 300, count: 1, intervalMs: 500, offsetBps: 300 });
    const vSkew = await waitDone(() => bencher.view());
    const rSkew = vSkew.history[0]!;
    assert.equal(rSkew.status, 'completed');
    assert.ok((rSkew.probes[0]!.placeSendToChainMs ?? 0) < 0, '保留负值暴露时钟偏移');
    assert.equal(rSkew.summary.makerCalibration?.clockSkewSuspected, true);
    assert.equal(rSkew.summary.makerCalibration?.simPlaceLatencyMs, Math.round(345 * 0.65));
    assert.equal(rSkew.summary.makerCalibration?.simCancelLatencyMs, Math.round(300 * 0.65));
    assert.equal(rSkew.summary.makerCalibration?.simFillNotifyMs, Math.round(345 * 0.35));

    // 3. 撤单遇 429 重试（L203）：cancelAckMs 必须累计首次撤单 80ms + 退避 200ms + 二次撤单 300ms = 580ms，不重置计时器
    scenario = 'retry429';
    cancelCalls = 0;
    bencher.start({ confirmed: true, venue: 'entropy', symbol: 'NVDA', probeType: 'far_alo_cancel', cancelDelayMs: 300, count: 1, intervalMs: 500, offsetBps: 300 });
    const v429 = await waitDone(() => bencher.view());
    const r429 = v429.history[0]!;
    assert.equal(r429.status, 'completed');
    assert.equal(r429.probes[0]!.cancelAttempts, 2);
    assert.equal(r429.probes[0]!.cancelAckMs, 580);

    // 4. 驻留期间点击停止（runStop）：只缩短驻留，绝不跳过撤单且不再发第 2 笔
    scenario = 'normal';
    cancelCalls = 0;
    holdDwell = true;
    dwellGate = new Promise<void>(resolve => { dwellEntered = resolve; });
    const startedStop = bencher.start({ confirmed: true, venue: 'entropy', symbol: 'NVDA', probeType: 'far_alo_cancel', cancelDelayMs: 300, count: 3, intervalMs: 500, offsetBps: 300 });
    await dwellGate;
    bencher.stop({ runId: startedStop.active!.id });
    holdDwell = false;
    const vStopped = await waitDone(() => bencher.view());
    assert.equal(vStopped.history[0]!.status, 'stopped');
    assert.equal(vStopped.history[0]!.probes.length, 1);
    assert.equal(vStopped.history[0]!.probes[0]!.classification, 'ok');
    assert.equal(cancelCalls, 1, '点击停止必须先撤清当前已挂 ALO 单');
    assert.equal(vStopped.pending.length, 0);

    // 5. placeAlo 返回 unknown 且查单发现仍在簿：立即补发 cancelByCloid 防幽灵挂单并刷新 chainStatus，同时仍按 unknown 保留 pending 并中止告警
    scenario = 'placeUnknownOpen';
    cancelCalls = 0;
    bencher.start({ confirmed: true, venue: 'entropy', symbol: 'NVDA', probeType: 'far_alo_cancel', cancelDelayMs: 300, count: 2, intervalMs: 500, offsetBps: 300 });
    const vUnk = await waitDone(() => bencher.view());
    assert.equal(vUnk.history[0]!.status, 'aborted');
    assert.equal(vUnk.history[0]!.unknownOutcome, true);
    assert.equal(cancelCalls, 1, '挂单未知但查单为 open 时必须立即补撤');
    assert.equal(vUnk.history[0]!.probes[0]!.chainStatus, 'canceled', '补撤复查成功后应更新 chainStatus 不残留旧 open');
    assert.equal(vUnk.pending.length, 1);
    assert.ok(bencher.liveBlock('entropy', 'NVDA'), 'pending 未清时必须阻断实盘');
    await bencher.settle({ ...vUnk.pending[0]!, confirm: String(vUnk.pending[0]!.clientId) });

    // 5b. placeAlo 返回 unknown 且查单因索引滞后返回 absent：仍须发一次防御性补撤并保持 unknown + pending
    scenario = 'placeUnknownAbsent';
    cancelCalls = 0;
    bencher.start({ confirmed: true, venue: 'entropy', symbol: 'NVDA', probeType: 'far_alo_cancel', cancelDelayMs: 300, count: 1, intervalMs: 500, offsetBps: 300 });
    const vUnkAbs = await waitDone(() => bencher.view());
    assert.equal(vUnkAbs.history[0]!.status, 'aborted');
    assert.equal(vUnkAbs.history[0]!.unknownOutcome, true);
    assert.equal(cancelCalls, 1, '挂单未知且查单未证实非活动终态时仍须发防御性补撤');
    assert.equal(vUnkAbs.pending.length, 1);
    await bencher.settle({ ...vUnkAbs.pending[0]!, confirm: String(vUnkAbs.pending[0]!.clientId) });

    // 6. 撤单成功回执后 orderStatus 仍显示 open：严禁丢弃，必须升级 unknown 保留 pending 并中止
    scenario = 'cancelStillOpen';
    bencher.start({ confirmed: true, venue: 'entropy', symbol: 'NVDA', probeType: 'far_alo_cancel', cancelDelayMs: 300, count: 1, intervalMs: 500, offsetBps: 300 });
    const vOpen = await waitDone(() => bencher.view());
    assert.equal(vOpen.history[0]!.status, 'aborted');
    assert.equal(vOpen.history[0]!.unknownOutcome, true);
    assert.equal(vOpen.pending.length, 1);
    await bencher.settle({ ...vOpen.pending[0]!, confirm: String(vOpen.pending[0]!.clientId) });

    // 7. 撤单后查单发现意外成交：立即升级 filled 保留 pending 并中止
    scenario = 'cancelFilled';
    bencher.start({ confirmed: true, venue: 'entropy', symbol: 'NVDA', probeType: 'far_alo_cancel', cancelDelayMs: 300, count: 1, intervalMs: 500, offsetBps: 300 });
    const vFilled = await waitDone(() => bencher.view());
    assert.equal(vFilled.history[0]!.status, 'aborted');
    assert.equal(vFilled.history[0]!.unexpectedFill, true);
    assert.equal(vFilled.pending.length, 1);
    assert.equal(vFilled.pending[0]!.status, 'filled');
    await bencher.settle({ ...vFilled.pending[0]!, confirm: String(vFilled.pending[0]!.clientId) });

    // 8. P0 失败默认拒绝：cancelByCloid 返回成功但查单返回 unknown（含身份不符）/ absent / 非撤单终态 -> 严禁判 ok 销账，必须升级 unknown 保留 pending 并阻断实盘
    for (const sc of ['cancelSuccessStatusUnknown', 'cancelSuccessStatusAbsent', 'cancelSuccessNonTerminal'] as const) {
      scenario = sc;
      statusCalls = 0;
      bencher.start({ confirmed: true, venue: 'entropy', symbol: 'NVDA', probeType: 'far_alo_cancel', cancelDelayMs: 300, count: 1, intervalMs: 500, offsetBps: 300 });
      const vFail = await waitDone(() => bencher.view());
      assert.equal(vFail.history[0]!.status, 'aborted', `${sc} 必须中止`);
      assert.equal(vFail.history[0]!.unknownOutcome, true, `${sc} 必须标记 unknownOutcome`);
      assert.equal(vFail.history[0]!.probes[0]!.classification, 'unknown', `${sc} 严禁判 ok`);
      assert.equal(vFail.pending.length, 1, `${sc} 必须保留 pending 账本`);
      assert.ok(bencher.liveBlock('entropy', 'NVDA'), `${sc} 必须触发 liveBlock 阻断实盘`);
      assert.ok(statusCalls >= 1, `${sc} 必须执行了 orderStatus 核验`);
      await bencher.settle({ ...vFail.pending[0]!, confirm: String(vFail.pending[0]!.clientId) });
    }

    // 9. cancelByCloid 非 429 未知错误后：查单证实 terminalCanceled && filledQty===0 -> ok (confirmSource='rest')；3 次均失败 -> unknown + pending + liveBlock
    scenario = 'cancelErrRestConfirmed';
    cancelCalls = 0;
    bencher.start({ confirmed: true, venue: 'entropy', symbol: 'NVDA', probeType: 'far_alo_cancel', cancelDelayMs: 300, count: 1, intervalMs: 500, offsetBps: 300 });
    const vRestOk = await waitDone(() => bencher.view());
    assert.equal(vRestOk.history[0]!.status, 'completed');
    assert.equal(vRestOk.history[0]!.probes[0]!.classification, 'ok');
    assert.equal(vRestOk.history[0]!.probes[0]!.confirmSource, 'rest');
    assert.equal(vRestOk.pending.length, 0);

    scenario = 'cancelErrAllFailed';
    cancelCalls = 0;
    bencher.start({ confirmed: true, venue: 'entropy', symbol: 'NVDA', probeType: 'far_alo_cancel', cancelDelayMs: 300, count: 1, intervalMs: 500, offsetBps: 300 });
    const vCancelFail = await waitDone(() => bencher.view());
    assert.equal(vCancelFail.history[0]!.status, 'aborted');
    assert.equal(vCancelFail.history[0]!.unknownOutcome, true);
    assert.equal(cancelCalls, 3, '撤单失败应最多重试 3 次后有界退出');
    assert.equal(vCancelFail.pending.length, 1);
    assert.ok(bencher.liveBlock('entropy', 'NVDA'));
    await bencher.settle({ ...vCancelFail.pending[0]!, confirm: String(vCancelFail.pending[0]!.clientId) });

    // 10. 幂等指纹校验：同 requestId 下 far_alo_cancel 与 far_ioc 或不同 cancelDelayMs 必须抛 409 冲突
    scenario = 'normal';
    const reqId = '11111111-1111-4111-8111-111111111111';
    bencher.start({ confirmed: true, requestId: reqId, venue: 'entropy', symbol: 'NVDA', probeType: 'far_alo_cancel', cancelDelayMs: 300, count: 1, intervalMs: 500, offsetBps: 300 });
    await waitDone(() => bencher.view());
    assert.throws(
      () => bencher.start({ confirmed: true, requestId: reqId, venue: 'entropy', symbol: 'NVDA', probeType: 'far_ioc', count: 1, intervalMs: 500, offsetBps: 300 }),
      (err: unknown) => err instanceof OrderBenchError && err.status === 409,
    );
    assert.throws(
      () => bencher.start({ confirmed: true, requestId: reqId, venue: 'entropy', symbol: 'NVDA', probeType: 'far_alo_cancel', cancelDelayMs: 500, count: 1, intervalMs: 500, offsetBps: 300 }),
      (err: unknown) => err instanceof OrderBenchError && err.status === 409,
    );

    // 11. P1-8：驻留期间进程停机（stopSignal 中止）：独立撤单宽限窗自动撤单并核对零成交，不遗留孤儿 ALO 挂单！
    scenario = 'normal';
    cancelCalls = 0;
    statusCalls = 0;
    holdDwell = true;
    dwellGate = new Promise<void>(resolve => { dwellEntered = resolve; });
    bencher.start({ confirmed: true, venue: 'entropy', symbol: 'NVDA', probeType: 'far_alo_cancel', cancelDelayMs: 300, count: 1, intervalMs: 500, offsetBps: 300 });
    await dwellGate;
    ac.abort();
    holdDwell = false;
    await bencher.idle();
    const vShutdown = bencher.view();
    assert.ok(cancelCalls >= 1, '停服宽限窗必须执行 cancelByCloid 撤回在簿 ALO 单');
    assert.ok(statusCalls >= 1, '停服撤单后必须执行 orderStatus 核对终态');
    assert.equal(vShutdown.history[0]!.status, 'stopped');
    assert.equal(vShutdown.history[0]!.probes[0]!.classification, 'ok');
    assert.equal(vShutdown.pending.length, 0, '宽限窗内撤单并确认零成交后不应残留 pending');
    assert.equal(bencher.liveBlock('entropy', 'NVDA'), null);
  } finally {
    ac.abort();
    store.close();
  }
}));

test('P1-8：ALO 停服撤单超时有界退出保留 pending；reconcile 透出活动挂单并支持 cancel=true 撤单结清与意外成交保护', () => withTempDir('tp-dex-bench-p1-8-', async dir => {
  const store = openVarLighterStore(path.join(dir, VARLIGHTER_FILE));
  const keys = setupKeys(dir);
  let wall = T0;
  let mono = 20_000;

  // 1) 停服期间撤单挂起超过 shutdownCancelTimeoutMs：必须按有界超时退出、保留 pending 与 liveBlock
  {
    const ac = new AbortController();
    let dwellEntered = () => {};
    const dwellGate = new Promise<void>(resolve => { dwellEntered = resolve; });
    let cancelSignalsAborted = 0;
    const bencher = createOrderBencher({
      store,
      keys,
      now: () => wall,
      monoNow: () => mono,
      log: () => {},
      shutdownCancelTimeoutMs: 60,
      fetchImpl: (async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { type?: string };
        if (body.type === 'perpDexs') return Response.json([null, { name: 'io' }]);
        if (body.type === 'userAbstraction') return Response.json('default');
        return Response.json({});
      }) as typeof fetch,
      pause: async (ms, signal) => {
        if (ms === 300) {
          dwellEntered();
          await new Promise<void>(resolve => {
            if (signal.aborted) { resolve(); return; }
            signal.addEventListener('abort', () => resolve(), { once: true });
          });
          return !signal.aborted;
        }
        return !signal.aborted;
      },
      trader: () => ({
        async place() { return { kind: 'done', filledQty: 0, avgPrice: null, note: 'ok' }; },
        async resolve() { return { kind: 'absent', reason: 'noop' }; },
        async placeAlo() {
          return { kind: 'resting', oid: 7001, note: '已挂入簿', sendAt: wall, ackAt: wall + 50, prepMs: 5, httpMs: 45, totalMs: 50, submitTransport: 'ws' };
        },
        async cancelByCloid(_req, signalFor) {
          const sig = signalFor();
          await new Promise<void>(resolve => {
            if (sig.aborted) { cancelSignalsAborted++; resolve(); return; }
            sig.addEventListener('abort', () => { cancelSignalsAborted++; resolve(); }, { once: true });
          });
          return { kind: 'unknown', reason: '撤单宽限超时' };
        },
        async queryOrderStatus() { return { kind: 'unknown', reason: '宽限已结束' }; },
      }),
      venueProblem: () => null,
      markets: () => [MARKET_NVDA('entropy')],
      market: () => MARKET_NVDA('entropy'),
      quote: () => ({ bid: 182.1, ask: 182.2, at: wall - 500 }),
      hasActivePosition: () => false,
      entropyWsReady: () => true,
      privateWsSubscribed: () => false,
      stopped: () => false,
      stopSignal: ac.signal,
    });
    bencher.start({ confirmed: true, venue: 'entropy', symbol: 'NVDA', probeType: 'far_alo_cancel', cancelDelayMs: 300, count: 1, intervalMs: 500, offsetBps: 300 });
    await dwellGate;
    ac.abort();
    await bencher.idle();
    const v = bencher.view();
    assert.ok(cancelSignalsAborted >= 1, '撤单挂起必须被 shutdownCancelTimeoutMs 有界中止');
    assert.equal(v.history[0]!.probes[0]!.classification, 'unknown');
    assert.equal(v.pending.length, 1);
    assert.ok(bencher.liveBlock('entropy', 'NVDA'));
  }

  // 2) 重启后 reconcile：活动挂单返回 409 order_still_open（透出「这笔单还挂着」）；带 cancel:true 后撤单并核对零成交结清
  {
    const ac = new AbortController();
    let orderState: 'open' | 'canceled' | 'filled' = 'open';
    let reconcileCancels = 0;
    const bencher = createOrderBencher({
      store,
      keys,
      now: () => wall,
      monoNow: () => mono,
      log: () => {},
      fetchImpl: (async () => Response.json({})) as typeof fetch,
      trader: () => ({
        async place() { return { kind: 'done', filledQty: 0, avgPrice: null, note: 'ok' }; },
        async resolve() {
          if (orderState === 'open') return { kind: 'unknown', reason: '这笔单还挂着', active: true };
          if (orderState === 'filled') return { kind: 'done', filledQty: 0.1, avgPrice: 176.6, note: '已成交' };
          return { kind: 'done', filledQty: 0, avgPrice: null, note: '已撤单' };
        },
        async cancelByCloid() {
          reconcileCancels++;
          orderState = 'canceled';
          return { kind: 'canceled', note: '已撤单' };
        },
        async queryOrderStatus(ord) {
          if (orderState === 'open') {
            return { kind: 'order', status: 'open', working: true, terminalCanceled: false, filledQty: 0, origQty: ord.qty, oid: 7001, placeChainAt: wall - 1000, statusChainAt: wall - 1000, note: 'open' };
          }
          if (orderState === 'filled') {
            return { kind: 'order', status: 'filled', working: false, terminalCanceled: false, filledQty: ord.qty, origQty: ord.qty, oid: 7001, placeChainAt: wall - 1000, statusChainAt: wall - 100, note: 'filled' };
          }
          return { kind: 'order', status: 'canceled', working: false, terminalCanceled: true, filledQty: 0, origQty: ord.qty, oid: 7001, placeChainAt: wall - 1000, statusChainAt: wall - 100, note: 'canceled' };
        },
      }),
      venueProblem: () => null,
      markets: () => [MARKET_NVDA('entropy')],
      market: () => MARKET_NVDA('entropy'),
      quote: () => ({ bid: 182.1, ask: 182.2, at: wall - 500 }),
      hasActivePosition: () => false,
      entropyWsReady: () => true,
      privateWsSubscribed: () => false,
      stopped: () => false,
      stopSignal: ac.signal,
    });
    const pending = bencher.view().pending[0]!;
    assert.ok(pending);

    // 仅查单：必须明确报 order_still_open 并透出「这笔单还挂着」，不静默吞掉
    await assert.rejects(
      () => bencher.reconcile({ venue: pending.venue, symbol: pending.symbol, clientId: pending.clientId }),
      (err: unknown) => err instanceof OrderBenchError && err.status === 409 && err.code === 'order_still_open' && /这笔单还挂着/.test(err.message),
    );
    assert.equal(reconcileCancels, 0);
    assert.equal(bencher.view().pending.length, 1);

    // 带 cancel:true：执行撤单 + 终态复核，零成交自动结清并解除 liveBlock
    const afterCancel = await bencher.reconcile({ venue: pending.venue, symbol: pending.symbol, clientId: pending.clientId, cancel: true });
    assert.equal(reconcileCancels, 1);
    assert.equal(afterCancel.pending.length, 0);
    assert.equal(bencher.liveBlock('entropy', 'NVDA'), null);
    ac.abort();
  }
  store.close();
}));

test('R3 P0-7 & P1-18 & P2-14：真实 EntropyTrader + AgentProofCache 停服 4s 窗 ALO 真实撤单、idle 等待在途 reconcile、settle 清告警与远价安全边际', () => withTempDir('tp-dex-bench-p07-', async dir => {
  const store = openVarLighterStore(path.join(dir, VARLIGHTER_FILE));
  const ac = new AbortController();
  const ac2 = new AbortController();
  const ac3 = new AbortController();
  try {
  const keys = setupKeys(dir);
  let wall = T0;
  let mono = 20_000;
  const { createAgentProofCache } = await import('../src/varlighter/agent-proof.ts');
  const { verifyEntropyAgent } = await import('../src/varlighter/orders.ts');
  const entKey = { address: ADDRESS, privateKey: ENTROPY_KEY };
  const proofCache = createAgentProofCache<{ address: string; privateKey: string }>({
    same: (a, b) => a?.address === b?.address && a?.privateKey === b?.privateKey,
    current: () => entKey,
    revision: () => 1,
    failed: () => false,
    stopped: () => ac.signal.aborted,
    now: () => wall,
  }, { freshMs: 60_000, refreshMs: 30_000 });
  ac.signal.addEventListener('abort', () => proofCache.clear(), { once: true });

  let info429 = false;
  let agentVerifyCallsDuringCancel = 0;
  let cancelExchangePosts = 0;
  let cancelSeenActionType: string | null = null;
  let dwellEntered = () => {};
  const dwellPromise = new Promise<void>(resolve => { dwellEntered = resolve; });

  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input instanceof Request ? input.url : input);
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as { type?: string; action?: { type?: string } } : {};
    if (url.endsWith('/info')) {
      if (info429) {
        if (body.type === 'userRole' || body.type === 'extraAgents') agentVerifyCallsDuringCancel++;
        return new Response('rate limited', { status: 429 });
      }
      const idResp = agentResponse(body.type, ADDRESS);
      if (idResp) return idResp;
      if (body.type === 'perpDexs') return Response.json([null, { name: ENTROPY_ENDPOINTS.dex }]);
      if (body.type === 'userAbstraction') return Response.json('default');
      if (body.type === 'orderStatus') {
        return Response.json({ status: 'order', order: { status: 'canceled', order: { coin: 'io:NVDA', oid: 8801, sz: '0.1', origSz: '0.1', timestamp: wall }, statusTimestamp: wall + 5 } });
      }
      return Response.json({});
    }
    if (url.endsWith('/exchange')) {
      const actionType = body.action?.type ?? '';
      if (actionType === 'order') {
        return Response.json({ status: 'ok', response: { type: 'order', data: { statuses: [{ resting: { oid: 8801 } }] } } });
      }
      if (actionType === 'cancelByCloid') {
        cancelExchangePosts++;
        cancelSeenActionType = actionType;
        return Response.json({ status: 'ok', response: { type: 'cancel', data: { statuses: ['success'] } } });
      }
    }
    return Response.json({});
  }) as typeof fetch;

  const verifyAgent = (key: { address: string; privateKey: string }, signal: AbortSignal) =>
    proofCache.acquire(key, () => verifyEntropyAgent(key, fetchImpl, signal, () => wall), () => {}, signal);

  const realEntropyTrader = createEntropyTrader({
    key: entKey,
    fetchImpl,
    now: () => wall,
    monoNow: () => mono,
    verifyAgent,
  });

  let quoteBid = 182.1;
  const bencher = createOrderBencher({
    store,
    keys,
    now: () => wall,
    monoNow: () => mono,
    log: () => {},
    fetchImpl,
    trader: () => realEntropyTrader,
    venueProblem: () => null,
    markets: () => [MARKET_NVDA('entropy')],
    market: () => MARKET_NVDA('entropy'),
    quote: () => ({ bid: quoteBid, ask: quoteBid + 0.1, at: wall }),
    hasActivePosition: () => false,
    privateWsSubscribed: () => false,
    stopped: () => ac.signal.aborted,
    stopSignal: ac.signal,
    pause: async (ms, signal) => {
      if (ms === 300) {
        dwellEntered();
        await new Promise<void>(resolve => {
          if (signal.aborted) { resolve(); return; }
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
        return !signal.aborted;
      }
      wall += ms;
      mono += ms;
      return !signal.aborted;
    },
  });

  // 1) P0-7：ALO 驻留中触发停服（liveStop.abort -> proofCache.clear）且 /info 返回 429 -> 4s 窗内真实发出 cancelByCloid（不调 /info 验代理）
  bencher.start({ confirmed: true, venue: 'entropy', symbol: 'NVDA', probeType: 'far_alo_cancel', cancelDelayMs: 300, count: 1, intervalMs: 500, offsetBps: 300 });
  await dwellPromise;
  info429 = true;
  ac.abort();
  await bencher.idle();
  assert.equal(cancelExchangePosts, 1, '停服 4s 撤单窗必须绕过已清空的 AgentProofCache 真实发出签名 cancelByCloid');
  assert.equal(cancelSeenActionType, 'cancelByCloid');
  assert.equal(agentVerifyCallsDuringCancel, 0, 'cancelByCloid 不得在停服撤单窗内被 /info 代理核验（userRole/extraAgents）卡死');
  // 结清停服撤单窗可能遗留的 pending（因 /info 429 查不到 orderStatus 终态，但撤单请求已真实发出）
  for (const p of bencher.view().pending) {
    await bencher.settle({ ...p, confirm: String(p.clientId) });
  }

  // 2) P1-18 & P2-14：idle() 等待在途 reconcile；settle 清 benchAlerts；远价复核强制最小安全边际
  let releaseReconcile!: () => void;
  const reconcileGate = new Promise<void>(resolve => { releaseReconcile = resolve; });
  let reconcileResolved = false;
  let resolveEntered!: () => void;
  const resolveEnteredP = new Promise<void>(resolve => { resolveEntered = resolve; });
  let placeDropBid = false;
  let placedToExchange = 0;

  const bencher2 = createOrderBencher({
    store,
    keys,
    now: () => wall,
    monoNow: () => mono,
    log: () => {},
    fetchImpl: (async () => Response.json('default')) as typeof fetch,
    trader: () => ({
      async place(ord) {
        if (placeDropBid) {
          // 买单限价在 offsetBps=300 下约 176.64；若此时盘口跌到 177.2（距限价仅 ~31 bps < 安全边际 150 bps），beforeSend 须拦截！
          quoteBid = 177.2;
        }
        try {
          ord.beforeSend?.();
        } catch (err) {
          return { kind: 'done', filledQty: 0, avgPrice: null, notSent: true, note: `没有发出：${err instanceof Error ? err.message : String(err)}` };
        }
        placedToExchange++;
        return { kind: 'unknown', reason: 'simulated timeout' };
      },
      async resolve() {
        resolveEntered();
        await reconcileGate;
        reconcileResolved = true;
        return { kind: 'done', filledQty: 0, avgPrice: null, note: '已撤单' };
      },
    }),
    venueProblem: () => null,
    markets: () => [MARKET_NVDA('entropy')],
    market: () => MARKET_NVDA('entropy'),
    quote: () => ({ bid: quoteBid, ask: quoteBid + 0.1, at: wall }),
    hasActivePosition: () => false,
    privateWsSubscribed: () => false,
    stopped: () => ac2.signal.aborted,
    stopSignal: ac2.signal,
  });

  // 2a) 远价最小安全边际：盘口逼近限价（不足 max(50, offsetBps*0.5) bps）时 beforeSend 拒发
  quoteBid = 182.1;
  placeDropBid = true;
  bencher2.start({ confirmed: true, venue: 'entropy', symbol: 'NVDA', count: 1, intervalMs: 500, offsetBps: 300 });
  const vMargin = await waitDone(() => bencher2.view());
  assert.equal(placedToExchange, 0, '距 live bid 不足最小安全边际时 beforeSend 必须拦截拒发');
  assert.equal(vMargin.history[0]!.probes[0]!.classification, 'rejected');
  assert.match(vMargin.history[0]!.probes[0]!.status, /远价盘口已变化/);

  // 2b) 产生 unknown pending 后：测试 idle() 等待在途 reconcile()，以及 settle() 清掉 orderbench:pending:* 告警
  quoteBid = 182.1;
  placeDropBid = false;
  bencher2.start({ confirmed: true, venue: 'entropy', symbol: 'NVDA', count: 1, intervalMs: 500, offsetBps: 300 });
  const vUnk = await waitDone(() => bencher2.view());
  const pend = vUnk.pending[0]!;
  assert.ok(pend);
  assert.ok(bencher2.alerts().some(a => a.text.includes(String(pend.clientId))));

  const recP = bencher2.reconcile({ venue: pend.venue, symbol: pend.symbol, clientId: pend.clientId });
  await resolveEnteredP;
  let idleDone = false;
  const idleP = bencher2.idle().then(() => { idleDone = true; });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(idleDone, false, 'P1-18：reconcile 仍在途时 idle() 不得提前返回');
  releaseReconcile();
  await Promise.all([recP, idleP]);
  assert.equal(reconcileResolved, true);
  assert.equal(idleDone, true);

  // 再造一笔 pending 走人工 settle()，验证 orderbench:pending:* 告警一并清理
  const bencher3 = createOrderBencher({
    store,
    keys,
    now: () => wall,
    monoNow: () => mono,
    log: () => {},
    fetchImpl: (async () => Response.json('default')) as typeof fetch,
    trader: () => ({
      async place() { return { kind: 'unknown', reason: 'timeout' }; },
      async resolve() { return { kind: 'absent', reason: 'none' }; },
    }),
    venueProblem: () => null,
    markets: () => [MARKET_NVDA('entropy')],
    market: () => MARKET_NVDA('entropy'),
    quote: () => ({ bid: 182.1, ask: 182.2, at: wall }),
    hasActivePosition: () => false,
    privateWsSubscribed: () => false,
    stopped: () => ac3.signal.aborted,
    stopSignal: ac3.signal,
  });
  bencher3.start({ confirmed: true, venue: 'entropy', symbol: 'NVDA', count: 1, intervalMs: 500, offsetBps: 300 });
  const vUnk3 = await waitDone(() => bencher3.view());
  const pend3 = vUnk3.pending[0]!;
  // 重启重建 bencher4 加载持久化 pending -> 生成 orderbench:pending:${clientId} 告警；人工 settle 后须一并清理
  const ac4 = new AbortController();
  const bencher4 = createOrderBencher({
    store, keys, now: () => wall, monoNow: () => mono, log: () => {},
    fetchImpl: (async () => Response.json('default')) as typeof fetch,
    trader: () => ({
      async place() { return { kind: 'unknown', reason: 'timeout' }; },
      async resolve() { return { kind: 'absent', reason: 'none' }; },
    }),
    venueProblem: () => null, markets: () => [MARKET_NVDA('entropy')], market: () => MARKET_NVDA('entropy'),
    quote: () => ({ bid: 182.1, ask: 182.2, at: wall }), hasActivePosition: () => false,
    privateWsSubscribed: () => false, stopped: () => ac4.signal.aborted, stopSignal: ac4.signal,
  });
  assert.equal(bencher4.alerts().some(a => a.key === `orderbench:pending:${pend3.clientId}`), true, '重启后应生成 orderbench:pending:* 告警');
  await bencher4.settle({ ...pend3, confirm: String(pend3.clientId) });
  assert.equal(bencher4.alerts().some(a => a.key === `orderbench:pending:${pend3.clientId}`), false, 'P2-14：settle 后必须同步清除 orderbench:pending:* 告警');
  ac4.abort();
  await bencher4.idle();
  ac3.abort();
  await bencher3.idle();
  ac2.abort();
  await bencher2.idle();
  } finally {
    ac.abort();
    ac2.abort();
    ac3.abort();
    store.close();
  }
}));

test('#269 #273 测速冲突后保留原号，超龄清理并重开数据库也不能重发', async t => {
  const dir = makeTempDir('dex-bench-conflict-'), file = path.join(dir, VARLIGHTER_FILE);
  const keys = setupKeys(dir);
  let store = openVarLighterStore(file), now = T0, sends = 0, starts = 0;
  t.after(() => { store.close(); removeTempDir(dir); });
  const trader = createEntropyTrader({
    key: { address: ADDRESS, privateKey: ENTROPY_KEY }, now: () => now,
    fetchImpl: async (url, init) => {
      const body = JSON.parse(String(init.body));
      if (body.type === 'perpDexs') return Response.json([null, { name: 'io' }]);
      if (url.endsWith('/exchange')) {
        sends++;
        return Response.json({ status: 'err', response: { type: 'order', data: { statuses: [{ resting: { oid: 1 } }] } } });
      }
      return agentResponse(body.type, ADDRESS) ?? assert.fail('意外请求');
    },
  });
  const boot = () => createOrderBencher({
    store, keys, now: () => now, monoNow: () => 1, stopped: () => false, stopSignal: new AbortController().signal, log() {},
    fetchImpl: async () => Response.json('unifiedAccount'), trader: () => trader, venueProblem: () => null,
    markets: venue => [MARKET_NVDA(venue)], market: venue => MARKET_NVDA(venue),
    quote: () => ({ bid: 182, ask: 182.2, at: now }), hasActivePosition: () => false, privateWsSubscribed: () => false,
  });
  const input = { confirmed: true, venue: 'entropy', symbol: 'NVDA', count: 1, intervalMs: 500 };
  const requestId = dexCommandFixtureId('order-bench-start', input);
  let bench = boot();
  const submit = () => createDexCommandStore(store, () => now).submit('order-bench-start', { requestId, input }, 's'.repeat(43),
    async (body, commit) => { starts++; return { status: 200, body: bench.start(body, commit) }; },
    (_, runId) => bench.runStatus(runId));
  const first = await submit();
  const view = await waitDone(() => bench.view());
  const clientId = view.history[0]!.probes[0]!.clientId;
  assert.equal(view.pending[0]?.clientId, clientId);
  assert.ok(bench.liveBlock('entropy', 'NVDA'));
  now += COMMAND_RETENTION_MS + 1;
  createDexCommandStore(store, () => now).prune();
  store.close();
  store = openVarLighterStore(file);
  bench = boot();
  const replay = await submit();
  assert.deepEqual((replay.body as { receipt: unknown }).receipt, (first.body as { receipt: unknown }).receipt);
  assert.equal(bench.view().pending[0]?.clientId, clientId);
  assert.deepEqual([starts, sends], [1, 1]);
});

test('亏损熔断：下单测速启动、下一笔和发送前都被拦', async t => {
  const dir = makeTempDir('dex-bench-loss-'), store = openVarLighterStore(path.join(dir, VARLIGHTER_FILE)), keys = setupKeys(dir);
  const tripped = { code: 'loss_breaker_open' as const, message: '当日亏损熔断已触发' };
  let block: typeof tripped | null = tripped, sends = 0, guard = false;
  const bencher = createOrderBencher({
    store, keys, openGate: () => block, now: Date.now, monoNow: () => performance.now(), stopped: () => false, stopSignal: new AbortController().signal, log() {},
    fetchImpl: (async () => Response.json({ code: 200, order_book_details: [] })) as typeof fetch,
    trader: () => ({
      async place(order: VenueOrder): Promise<OrderOutcome> {
        if (guard) block = tripped;
        order.beforeSend?.();
        sends++;
        block = tripped;
        return { kind: 'done', filledQty: 0, avgPrice: null, note: '未成交' };
      },
      async resolve(): Promise<ResolveOutcome> { return { kind: 'absent', reason: '无' }; },
    }),
    venueProblem: () => null, markets: venue => [MARKET_NVDA(venue)], market: venue => MARKET_NVDA(venue),
    quote: () => ({ bid: 182, ask: 182.2, at: Date.now() }), hasActivePosition: () => false, privateWsSubscribed: () => false,
  });
  t.after(async () => { await bencher.idle(); store.close(); removeTempDir(dir); });
  const start = () => bencher.start({ confirmed: true, venue: 'lighter', symbol: 'NVDA', count: 2, intervalMs: 500 });
  assert.throws(start, (error: unknown) => error instanceof OrderBenchError && error.code === 'loss_breaker_open' && error.status === 409);
  block = null;
  start();
  const run = (await waitDone(() => bencher.view())).history[0]!;
  assert.deepEqual([sends, run.status], [1, 'aborted']);
  assert.match(run.error ?? '', /亏损熔断/);
  block = null; guard = true;
  start();
  await waitDone(() => bencher.view());
  assert.equal(sends, 1, '发送前触发时不得送单');
});
