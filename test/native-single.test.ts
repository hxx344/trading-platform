import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { accountKey } from '../src/contracts.ts';
import { OrderOwnerConflict } from '../src/connector.ts';
import { createExecutor } from '../src/executor.ts';
import { createNativeRules } from '../src/native-spread/rules.ts';
import { describeJob } from '../src/service/feishu.ts';
import { wireL205Arbiter } from '../src/service/l205-wiring.ts';
import { SimulatedVenue } from '../src/sim-venue.ts';
import { SIM_ACCOUNTS, SIM_BINDINGS } from '../src/simulation.ts';
import { bindAccounts, createHarness, SESSION, settle, type Harness } from './harness.ts';

const symbol = 'BTCUSDT', source = 'binance';
const cmd = (previewId: string) => ({ previewId, requestId: randomUUID(), confirmLive: true });
const request = (baselineId: string, method: 'add' | 'reduce' = 'add', quantity = '0.02') => ({
  single: { baselineId, quantity, method, source, target: method === 'add' ? 'bybit' : source, slippageBps: 20 },
});
async function fixture(run: (h: Harness, id: string) => Promise<void>, matched = '0.01') {
  const h = createHarness({ nativeSpread: true });
  try {
    bindAccounts(h.ex);
    h.binance.setPosition(SIM_ACCOUNTS.binance, symbol, 'long', '0.03');
    h.bybit.setPosition(SIM_ACCOUNTS.bybit, symbol, 'short', matched);
    const view = await h.ex.refreshNativePortfolio();
    const single = view.portfolio.unmatched[0]!.single!;
    assert.ok(single.baselineId);
    assert.deepEqual(single.targets, ['bybit']);
    await run(h, single.baselineId);
  } finally { h.ex.close(); h.dispose(); }
}

for (const method of ['add', 'reduce'] as const) test('单腿' + method + '绑定唯一缺口与两端合约，IOC 部成只记实际成交，不追单', () => fixture(async (h, id) => {
  const plan = await h.ex.nativePreview(request(id, method), SESSION);
  const command = cmd(plan.id), leg = plan.legs[0]!;
  assert.equal(plan.legs.length, 1);
  assert.equal(JSON.stringify(plan).includes('BN1001'), false);
  assert.equal(JSON.stringify(plan).includes('BY2002'), false);
  assert.equal(leg.reduceOnly, method === 'reduce');
  assert.equal(leg.orderSide, 'sell');
  assert.equal(leg.side, method === 'reduce' ? 'long' : 'short');
  assert.equal(h.ex.nativeState().jobs.length, 0);
  assert.throws(() => h.ex.startNative(cmd(plan.id), SESSION), /请先预览自动规则/);
  assert.throws(() => h.ex.confirm(cmd(plan.id), 'session-other'), /本会话/);
  const { job } = h.ex.confirm(command, SESSION);
  assert.equal(h.ex.confirm(command, SESSION).duplicate, true);
  assert.equal(job.market, 'native');
  assert.equal(h.store.db.prepare('SELECT COUNT(*) AS n FROM locks WHERE job_id=?').get(job.id)!.n, 2);
  assert.throws(() => h.ex.registerAccount({ ...SIM_BINDINGS[0], credentialVersion: 2 }), /未结束任务/);
  assert.throws(() => h.ex.registerAccount({ ...SIM_BINDINGS[1], credentialVersion: 2 }), /未结束任务/);
  const target = method === 'add' ? h.bybit : h.binance;
  const place = target.place.bind(target);
  let persisted = false;
  target.place = async (binding, order, options) => {
    const saved = h.store.db.prepare('SELECT state,client_order_id,json FROM operations WHERE job_id=?').get(job.id)!;
    const op = JSON.parse(String(saved.json));
    persisted = saved.state === 'sending' && saved.client_order_id === order.clientOrderId && op.filledQuantity === '0'
      && op.request.limitPrice === leg.priceBound && order.timeInForce === 'ioc' && order.reduceOnly === leg.reduceOnly;
    return place(binding, order, options);
  };
  target.inject({ operation: 'place', mode: 'partial', filled: '0.005' });
  const done = await settle(h, job.id);
  assert.equal(persisted, true);
  assert.equal(done.status, 'completed');
  assert.equal(done.locked, false);
  assert.equal(done.legs[0]!.filledQuantity, '0.005');
  assert.equal(h.bybit.calls.place + h.binance.calls.place, 1);
  assert.equal((await h.ex.refreshNativePortfolio()).portfolio.unmatched[0]!.quantity, '0.015');
  await assert.rejects(h.ex.nativePreview(request(id, method), SESSION), /发生变化|已变化/);
}));

test('孤立空仓买入只减，没有对侧也绝不新开，支持原号核对', () => fixture(async h => {
  h.binance.setPosition(SIM_ACCOUNTS.binance, symbol, 'long', '0');
  h.binance.setPosition(SIM_ACCOUNTS.binance, symbol, 'short', '0.01');
  const view = await h.ex.refreshNativePortfolio();
  const plan = await h.ex.nativePreview(request(view.portfolio.unmatched[0]!.single!.baselineId, 'reduce', '0.01'), SESSION);
  assert.equal(plan.legs[0]!.orderSide, 'buy');
  const command = cmd(plan.id), job = h.ex.confirm(command, SESSION).job;
  assert.equal((await settle(h, job.id)).status, 'completed');
  assert.equal(h.binance.position(SIM_ACCOUNTS.binance, symbol, 'short'), '0');
  assert.equal(h.bybit.arrived.place, 0);
  assert.deepEqual(h.ex.nativeRequestStatus({ kind: 'manual', requestId: command.requestId, previewId: plan.id }, SESSION), { state: 'accepted', id: job.id });
}, '0'));

test('补齐禁止改写方向、越量、错所、步长不符、过期或外部挂单', () => fixture(async (h, id) => {
  await assert.rejects(h.ex.nativePreview({ single: { ...request(id).single, side: 'long' } }, SESSION), { code: 'unknown_field' });
  await assert.rejects(h.ex.nativePreview(request(id, 'add', '0.021'), SESSION), /超过/);
  await assert.rejects(h.ex.nativePreview(request(id, 'reduce', '0.021'), SESSION), /超过/);
  await assert.rejects(h.ex.nativePreview(request(id, 'add', '0.0011'), SESSION), /步长/);
  await assert.rejects(h.ex.nativePreview({ single: { ...request(id).single, target: source } }, SESSION), /核单/);
  h.bybit.setBook(symbol, { ageMs: 20_000 });
  await assert.rejects(h.ex.nativePreview(request(id), SESSION), { code: 'quote_stale' });
  h.binance.addForeignOrder(SIM_ACCOUNTS.binance, symbol);
  h.bybit.setBook(symbol, { ageMs: 0 });
  await assert.rejects(h.ex.nativePreview(request(id), SESSION), /活动委托/);
  h.advance(40_000);
  await assert.rejects(h.ex.nativePreview(request(id), SESSION), /刷新/);
}));

test('手动保留、超出标记、身份变化和多仓都不放行，旧确认不能复用', () => fixture(async (h, id) => {
  const plan = await h.ex.nativePreview(request(id), SESSION);
  const row = h.ex.nativeState().portfolio.unmatched[0]!;
  h.ex.markNativeManual({ venue: source, accountId: row.accountId, venueSymbol: row.venueSymbol, side: 'long', marginMode: row.marginMode, manual: true }, SESSION);
  assert.throws(() => h.ex.confirm(cmd(plan.id), SESSION), /变化/);
  h.binance.setPosition(SIM_ACCOUNTS.binance, symbol, 'long', '0.04');
  const stale = (await h.ex.refreshNativePortfolio()).portfolio.unmatched[0]!;
  assert.equal(stale.manualStale, true);
  assert.equal(stale.single?.reduce, false);
  await assert.rejects(h.ex.nativePreview(request(id), SESSION));
  h.ex.markNativeManual({ venue: source, accountId: row.accountId, venueSymbol: symbol, side: 'long', marginMode: row.marginMode, manual: false }, SESSION);
  h.binance.setPosition(SIM_ACCOUNTS.binance, symbol, 'short', '0.002');
  assert.ok((await h.ex.refreshNativePortfolio()).portfolio.unmatched.every(item => !item.single?.reduce));
  h.binance.setPosition(SIM_ACCOUNTS.binance, symbol, 'short', '0');
  h.binance.setPosition(SIM_ACCOUNTS.binance, symbol, 'long', '0.03');
  h.ex.registerAccount({ ...SIM_BINDINGS[1], credentialVersion: 2 });
  await h.ex.refreshNativePortfolio();
  await assert.rejects(h.ex.nativePreview(request(id), SESSION));
}));

test('等待全部账户，不用不完整快照授权。只减临发前重查对侧，补齐临发前重查源仓', async () => {
  for (const method of ['reduce', 'add'] as const) await fixture(async (h, id) => {
    h.bybit.inject({ operation: 'native-positions', mode: 'read-fail' });
    await h.ex.refreshNativePortfolio();
    await assert.rejects(h.ex.nativePreview(request(id, method), SESSION));
    await h.ex.refreshNativePortfolio();
    const plan = await h.ex.nativePreview(request(id, method), SESSION);
    const job = h.ex.confirm(cmd(plan.id), SESSION).job;
    if (method === 'reduce') h.bybit.setPosition(SIM_ACCOUNTS.bybit, symbol, 'short', '0.02');
    else h.binance.setPosition(SIM_ACCOUNTS.binance, symbol, 'long', '0.02');
    assert.equal((await settle(h, job.id)).status, 'failed');
    assert.equal(h.bybit.calls.place + h.binance.calls.place, 0);
  });
});

test('同量换仓、第三账户缺快照或间隙内规则已接管时，旧预览不能确认', () => fixture(async (h, id) => {
  const previous = await h.ex.nativePreview(request(id), SESSION);
  h.advance(1);
  h.binance.setPosition(SIM_ACCOUNTS.binance, symbol, 'long', '0.03');
  await h.ex.refreshNativePortfolio();
  assert.throws(() => h.ex.confirm(cmd(previous.id), SESSION), /已变化/);
  const latest = h.ex.nativeState().portfolio.unmatched[0]!.single!.baselineId;
  const plan = await h.ex.nativePreview(request(latest), SESSION);
  h.ex.registerAccount({ venue: 'okx', environment: 'simulated', accountId: 'OK3333', accountMode: 'cross', credentialVersion: 1 });
  assert.throws(() => h.ex.confirm(cmd(plan.id), SESSION), /已变化/);
  assert.equal(h.ex.unregisterAccount('okx'), true);
  const after = await h.ex.nativePreview(request(latest), SESSION);
  h.binance.setPosition(SIM_ACCOUNTS.binance, symbol, 'long', '0');
  h.bybit.setPosition(SIM_ACCOUNTS.bybit, symbol, 'short', '0');
  const auto = await h.ex.nativePreview({ symbol, longVenue: 'binance', shortVenue: 'bybit', quantity: '0.01', action: 'open', slippageBps: 20,
    automation: { openPercent: '1', closePercent: '0.2', rounds: 1, maxLegUsdt: '1100' } }, SESSION);
  h.ex.startNative(cmd(auto.id), SESSION);
  assert.throws(() => h.ex.confirm(cmd(after.id), SESSION), /已变化/);
  assert.equal(h.bybit.calls.place, 0);
}));

test('不刷新页面，确认只减后同量换仓仅入场价变化，临发和旧基线预览均拒绝', () => fixture(async (h, id) => {
  h.binance.setPosition(SIM_ACCOUNTS.binance, symbol, 'long', '0.03', '80000');
  const row = (await h.ex.refreshNativePortfolio()).portfolio.unmatched[0]!;
  const order = request(row.single!.baselineId, 'reduce');
  assert.notEqual(row.single!.baselineId, id);
  const plan = await h.ex.nativePreview(order, SESSION);
  const job = h.ex.confirm(cmd(plan.id), SESSION).job;
  h.binance.setPosition(SIM_ACCOUNTS.binance, symbol, 'long', '0.03', '81000');
  assert.equal((await settle(h, job.id)).status, 'failed');
  assert.equal(h.binance.calls.place, 0);
  assert.equal(h.binance.position(SIM_ACCOUNTS.binance, symbol, 'long'), '0.03');
  await assert.rejects(h.ex.nativePreview(order, SESSION), { code: 'native_single_changed' });
}));

test('不刷新页面，预览和临发均核对第三所，第三所已补空不再向目标开空', () => fixture(async h => {
  h.ex.close();
  const now = () => h.clock.now, aster = new SimulatedVenue('aster', now);
  aster.openAccount('AS3333', { [symbol]: 'one-way' });
  const ex = h.ex = createExecutor({ store: h.store, connectors: [h.binance, h.bybit, aster], nativeRules: createNativeRules, now });
  assert.ok(ex.acquire());
  ex.registerAccount({ venue: 'aster', environment: 'simulated', accountId: 'AS3333', accountMode: 'one-way', credentialVersion: 1 });
  const row = (await ex.refreshNativePortfolio()).portfolio.unmatched[0]!;
  const order = request(row.single!.baselineId, 'add', '0.03');
  aster.setPosition('AS3333', symbol, 'short', '0.03');
  await assert.rejects(ex.nativePreview(order, SESSION), { code: 'native_single_changed' });
  aster.setPosition('AS3333', symbol, 'short', '0');
  const plan = await ex.nativePreview(order, SESSION);
  const job = ex.confirm(cmd(plan.id), SESSION).job;
  aster.setPosition('AS3333', symbol, 'short', '0.03');
  assert.equal((await settle(h, job.id)).status, 'failed');
  assert.equal(h.bybit.calls.place + h.binance.calls.place + aster.calls.place, 0);
}, '0'));

test('原生直读拒绝错账户、过期与未来时间，签名期间持仓刷新未完成不用旧快照', () => fixture(async (h, id) => {
  const read = h.bybit.nativePositions.bind(h.bybit);
  for (const [patch, code] of [
    [{ accountId: 'OTHER' }, 'account_identity'],
    [{ receivedAt: h.clock.now - 60_000 }, 'venue_read_failed'],
    [{ receivedAt: h.clock.now + 60_000 }, 'venue_read_failed'],
  ] as const) {
    h.bybit.nativePositions = async (...args) => ({ ...await read(...args), ...patch });
    await assert.rejects(h.ex.nativePreview(request(id), SESSION), { code });
  }
  h.bybit.nativePositions = read;
  const plan = await h.ex.nativePreview(request(id), SESSION);
  const job = h.ex.confirm(cmd(plan.id), SESSION).job;
  const place = h.bybit.place.bind(h.bybit);
  let refresh: Promise<unknown> | undefined;
  h.bybit.place = async (...args) => {
    refresh = h.ex.refreshNativePortfolio();
    return place(...args);
  };
  const result = await settle(h, job.id);
  assert.ok(refresh);
  await refresh;
  assert.equal(result.status, 'failed');
  assert.equal(h.bybit.arrived.place, 0);
}));

for (const method of ['add', 'reduce'] as const) test('单腿' + method + '结清使旧 ADL 基线失效，完整重读后重建，飞书按单腿报告', () => fixture(async (h, id) => {
  assert.equal(h.ex.nativeState().portfolio.pairs[0]!.adlStatus, 'monitoring');
  h.advance(25);
  const plan = await h.ex.nativePreview(request(id, method), SESSION);
  const { job } = h.ex.confirm(cmd(plan.id), SESSION);
  const done = await settle(h, job.id);
  assert.equal(done.status, 'completed');
  const notice = describeJob(done, job.id, done.status, done.reason);
  assert.match(notice, method === 'add' ? /原生跨所任务完成】BTCUSDT 单腿补齐 · Bybit 空 0.02 \/ 0.02 BTC/ : /原生跨所任务完成】BTCUSDT 单腿只减 · Binance 多 0.02 \/ 0.02 BTC/);
  assert.ok(notice.endsWith(job.id.slice(0, 8)));
  const old = h.ex.nativeState().portfolio.pairs[0]!;
  assert.equal(old.adlStatus, 'waiting');
  assert.match(old.adlWaitReason!, /一轮持仓刷新/);
  assert.equal(old.increaseBaselineId, undefined);
  h.advance(500);
  const after = (await h.ex.refreshNativePortfolio()).portfolio;
  assert.equal(after.unmatched.length, 0);
  assert.equal(after.pairs[0]!.matchedQuantity, method === 'add' ? '0.03' : '0.01');
  assert.equal(after.pairs[0]!.adlStatus, 'monitoring');
  assert.equal(after.pairs[0]!.adlWaitReason, undefined);
  assert.ok(after.pairs[0]!.increaseBaselineId);
  assert.equal(h.bybit.arrived.place + h.binance.arrived.place, 1);
}));

test('回执丢失重启按原号核实，查无不能解除两端锁或触发重发', () => fixture(async (h, id) => {
  const plan = await h.ex.nativePreview(request(id), SESSION);
  const command = cmd(plan.id), job = h.ex.confirm(command, SESSION).job;
  h.bybit.inject({ operation: 'place', mode: 'lost-response' });
  await h.ex.tick();
  const original = h.ex.jobView(job.id).legs[0]!.operation!;
  assert.equal(original.state, 'unknown');
  h.ex.close();
  assert.ok(h.restart().acquire());
  h.bybit.inject({ operation: 'query', mode: 'not-found' });
  await h.ex.tick();
  assert.equal(h.ex.jobView(job.id).locked, true);
  assert.equal(h.ex.confirm(command, SESSION).duplicate, true);
  const restored = await settle(h, job.id);
  assert.equal(restored.legs[0]!.operation?.clientOrderId, original.clientOrderId);
  assert.equal(restored.status, 'completed');
  assert.equal(h.bybit.calls.place, 1);
}));

test('人工接管释放锁后，未决原单仍拦截同账户同合约手动调平，核实后按实际剩余缺口恢复', () => fixture(async (h, id) => {
  const plan = await h.ex.nativePreview(request(id, 'add', '0.01'), SESSION);
  const job = h.ex.confirm(cmd(plan.id), SESSION).job;
  h.bybit.inject({ operation: 'place', mode: 'lost-response' });
  await h.ex.tickJobs();
  h.bybit.inject({ operation: 'query', mode: 'read-fail', times: 2 });
  h.advance(200_000);
  await h.ex.tickJobs();
  assert.equal(h.ex.jobView(job.id).status, 'attention');
  assert.equal(h.ex.acknowledge(job.id, randomUUID(), SESSION).locked, false);
  const pending = (await h.ex.refreshNativePortfolio()).portfolio.unmatched[0]!;
  assert.match(pending.single!.reason!, /原委托尚未核清/);
  assert.equal(pending.single!.baselineId, '');
  await assert.rejects(h.ex.nativePreview(request(id, 'reduce', '0.01'), SESSION));
  await h.ex.tickJobs();
  const resolved = (await h.ex.refreshNativePortfolio()).portfolio.unmatched[0]!;
  assert.equal(resolved.quantity, '0.01');
  assert.ok(resolved.single!.baselineId);
  assert.deepEqual([h.bybit.arrived.place, h.binance.arrived.place], [1, 0]);
}));

test('人工接管三次失查后重启手动复核，迟到正成交与滞后持仓不能超补', () => fixture(async (h, id) => {
  const plan = await h.ex.nativePreview(request(id, 'add', '0.01'), SESSION);
  const job = h.ex.confirm(cmd(plan.id), SESSION).job;
  h.bybit.inject({ operation: 'place', mode: 'lost-response' });
  await h.ex.tickJobs();
  h.bybit.inject({ operation: 'query', mode: 'read-fail', times: 5 });
  h.advance(200_000);
  await h.ex.tickJobs();
  h.ex.acknowledge(job.id, randomUUID(), SESSION);
  for (let i = 0; i < 4; i++) { h.advance(30_000); await h.ex.tickJobs(); }
  assert.equal(h.bybit.calls.query, 5);
  h.ex.close();
  assert.ok(h.restart().acquire());
  h.ex.registerAccount({ ...SIM_BINDINGS[1], credentialVersion: 2 });
  h.bybit.setPosition(SIM_ACCOUNTS.bybit, symbol, 'short', '0.01');
  const stale = (await h.ex.refreshNativePortfolio()).portfolio.unmatched[0]!;
  assert.equal(h.ex.jobView(job.id).legs[0]!.filledQuantity, '0.01');
  assert.match(stale.single!.reason!, /复核原单与仓位/);
  await assert.rejects(h.ex.nativePreview(request(id), SESSION));
  h.ex.close();
  assert.ok(h.restart().acquire());
  h.advance(6_000);
  assert.equal((await h.ex.refreshNativePortfolio()).portfolio.unmatched[0]!.single!.baselineId, '');
  assert.ok(h.ex.jobView(job.id).nativeReview);
  h.bybit.setPosition(SIM_ACCOUNTS.bybit, symbol, 'short', '0.02');
  h.advance(6_000);
  const current = (await h.ex.refreshNativePortfolio()).portfolio.unmatched[0]!;
  assert.equal(current.quantity, '0.01');
  assert.ok(current.single!.baselineId);
  await assert.rejects(h.ex.nativePreview(request(current.single!.baselineId), SESSION), { code: 'native_single_quantity' });
  await h.ex.nativePreview(request(current.single!.baselineId, 'add', '0.01'), SESSION);
  assert.deepEqual([h.bybit.calls.query, h.bybit.arrived.place, h.binance.arrived.place], [6, 1, 0]);
}));

test('人工交接后出现异主必须重新确认当前提示，旧请求不能代替复核', () => fixture(async (h, id) => {
  const plan = await h.ex.nativePreview(request(id, 'add', '0.01'), SESSION);
  const job = h.ex.confirm(cmd(plan.id), SESSION).job;
  h.bybit.inject({ operation: 'place', mode: 'lost-response' });
  await h.ex.tickJobs();
  h.bybit.inject({ operation: 'query', mode: 'read-fail', times: 2 });
  h.advance(200_000);
  await h.ex.tickJobs();
  const first = randomUUID();
  h.ex.acknowledge(job.id, first, SESSION);
  h.bybit.query = async () => { throw new OrderOwnerConflict('read-failed', '异主'); };
  await h.ex.tickJobs();
  const view = h.ex.jobView(job.id);
  assert.ok(view.nativeReview);
  assert.equal(h.ex.acknowledge(job.id, first, SESSION).nativeManualOnly, true);
  assert.throws(() => h.ex.acknowledge(job.id, randomUUID(), SESSION), { code: 'native_review_changed' });
  assert.equal((await h.ex.refreshNativePortfolio()).portfolio.unmatched[0]!.single!.baselineId, '');
  const after = h.ex.acknowledge(job.id, randomUUID(), SESSION, view.nativeReview);
  assert.equal(after.nativeManualOnly, undefined);
  assert.equal(after.acknowledgedAt, view.acknowledgedAt);
  assert.equal(after.legs[0]!.operation!.state, 'unknown');
  assert.ok((await h.ex.refreshNativePortfolio()).portfolio.unmatched[0]!.single!.baselineId);
}));

test('人工仓差确认只属于本轮复核，反向仓、刷新中、限频、失败、重启与同量回归均废弃旧标识', () => fixture(async (h, id) => {
  const plan = await h.ex.nativePreview(request(id, 'add', '0.01'), SESSION);
  const job = h.ex.confirm(cmd(plan.id), SESSION).job;
  await h.ex.tickJobs();
  h.bybit.setPosition(SIM_ACCOUNTS.bybit, symbol, 'short', '0.01');
  await h.ex.tickJobs();
  h.advance(65_000);
  await h.ex.tickJobs();
  h.ex.acknowledge(job.id, randomUUID(), SESSION);
  const latest = () => h.ex.jobView(job.id).nativeReview;
  const stale = (key: string) => {
    assert.throws(() => h.ex.acknowledge(job.id, randomUUID(), SESSION, key), { code: 'native_review_changed' });
    const op = JSON.parse(String(h.store.db.prepare('SELECT json FROM operations WHERE job_id=?').get(job.id)!.json));
    assert.equal(op.nativePositionPending, true);
    assert.equal(op.nativeManualAt, undefined);
  };
  const issue = async () => {
    h.advance(6_000);
    await h.ex.refreshNativePortfolio();
    const key = latest();
    assert.ok(key);
    return key;
  };
  const original = await issue();
  const pending = h.ex.refreshNativePortfolio();
  stale(original);
  await pending;
  assert.equal(latest(), undefined);
  const renewed = await issue();
  assert.notEqual(renewed, original);
  h.bybit.setPosition(SIM_ACCOUNTS.bybit, symbol, 'long', '0.01');
  h.advance(6_000);
  await h.ex.refreshNativePortfolio();
  assert.equal(latest(), undefined);
  stale(renewed);
  h.bybit.setPosition(SIM_ACCOUNTS.bybit, symbol, 'long', '0');
  const back = await issue();
  assert.notEqual(back, renewed);
  stale(renewed);
  h.bybit.inject({ operation: 'account', mode: 'read-fail' });
  h.advance(6_000);
  await h.ex.refreshNativePortfolio();
  stale(back);
  const previous = await issue();
  h.ex.close();
  assert.ok(h.restart().acquire());
  assert.equal(latest(), undefined);
  stale(previous);
  const fresh = await issue();
  assert.notEqual(fresh, previous);
  h.ex.acknowledge(job.id, randomUUID(), SESSION, fresh);
  assert.equal(latest(), undefined);
  assert.deepEqual([h.bybit.arrived.place, h.binance.arrived.place], [1, 0]);
}));

test('已成回报早于现场持仓，保留锁等候有界核查，超时交人工', () => fixture(async (h, id) => {
  const plan = await h.ex.nativePreview(request(id), SESSION);
  const job = h.ex.confirm(cmd(plan.id), SESSION).job;
  await h.ex.tick();
  h.bybit.setPosition(SIM_ACCOUNTS.bybit, symbol, 'short', '0.01');
  await h.ex.tick();
  assert.equal(h.ex.jobView(job.id).locked, true);
  h.advance(65_000);
  await h.ex.tick();
  const pending = h.ex.jobView(job.id);
  assert.equal(pending.status, 'attention');
  assert.equal(pending.locked, true);
  assert.equal(h.bybit.arrived.place, 1);
  h.ex.acknowledge(job.id, randomUUID(), SESSION);
  assert.match((await h.ex.refreshNativePortfolio()).portfolio.unmatched[0]!.single!.reason!, /复核原单与仓位/);
  const handoff = h.ex.jobView(job.id);
  assert.ok(handoff.nativeReview);
  assert.throws(() => h.ex.acknowledge(job.id, randomUUID(), SESSION, 'stale'), { code: 'native_review_changed' });
  h.ex.acknowledge(job.id, randomUUID(), SESSION, handoff.nativeReview);
  assert.ok((await h.ex.refreshNativePortfolio()).portfolio.unmatched[0]!.single!.baselineId);
}));

test('按已有总持仓和保护界限核对 Binance 额度，预览后杠杆变化不调整也不发送', () => fixture(async h => {
  h.bybit.setPosition(SIM_ACCOUNTS.bybit, symbol, 'short', '0.05');
  const row = (await h.ex.refreshNativePortfolio()).portfolio.unmatched[0]!;
  const body = { single: { ...request(row.single!.baselineId).single, source: 'bybit', target: 'binance' } };
  let leverage = 10, maxNotional = '4500', writes = 0;
  Object.assign(h.binance, { binanceLeverage: {
    async read() { return { leverage, maxNotional, isolated: false, markPrice: '99000' }; },
    async lower() { writes++; },
  } });
  await assert.rejects(h.ex.nativePreview(body, SESSION), { code: 'binance_capacity' });
  maxNotional = '6000';
  const plan = await h.ex.nativePreview(body, SESSION);
  const job = h.ex.confirm(cmd(plan.id), SESSION).job;
  leverage = 12;
  assert.equal((await settle(h, job.id)).status, 'failed');
  assert.equal(h.binance.calls.place + writes, 0);
}));

test('L205 补齐只占目标开仓额度，未决跨分钟仍占额且双端对外互斥，核清后释放', () => fixture(async h => {
  h.ex.close();
  const now = () => h.clock.now;
  const wired = wireL205Arbiter({
    executorDb: () => h.store.db, oil: () => undefined, oilRules: () => undefined, oilBinanceBinding: () => SIM_BINDINGS[0],
    apyx: () => undefined, exdivArb: () => undefined, crossEx: () => undefined, options: () => undefined, fundingbook: () => undefined,
  }, { dir: h.dir, now });
  try {
    const ex = h.ex = createExecutor({
      store: h.store, connectors: [h.binance, h.bybit], nativeRules: createNativeRules, now,
      checkExternalConflict: wired.checkExternalExecutorConflict, checkExternalNativeConflict: wired.checkExternalNativeConflict,
    });
    assert.equal(ex.acquire(), true);
    const row = (await ex.refreshNativePortfolio()).portfolio.unmatched[0]!;
    const body = request(row.single!.baselineId);
    const quota = (maxNotionalUsd: number) => wired.arbiter.setQuota({ module: 'native-spread', maxNotionalUsd });
    quota(100);
    await assert.rejects(ex.nativePreview(body, SESSION), { code: 'l205_quota_exceeded' });
    await ex.nativePreview(request(row.single!.baselineId, 'reduce'), SESSION);
    quota(3000);
    const plan = await ex.nativePreview(body, SESSION);
    quota(100);
    assert.throws(() => ex.confirm(cmd(plan.id), SESSION), { code: 'l205_quota_exceeded' });
    quota(3000);
    const accepted = await ex.nativePreview(body, SESSION);
    const job = ex.confirm(cmd(accepted.id), SESSION).job;
    h.bybit.inject({ operation: 'place', mode: 'lost-response' });
    await ex.tick();
    h.advance(61_000);
    assert.equal(wired.arbiter.getQuotas()[0]!.usedNotionalUsd, Number(accepted.notional));
    for (const b of SIM_BINDINGS) {
      assert.equal(wired.arbiter.checkSymbolConflict('oil', b.venue, accountKey(b), symbol, { action: 'open' }).ok, false);
      const q = wired.arbiter.setQuota({ accountKey: accountKey(b), maxNotionalUsd: 3000 }).quota!;
      assert.equal(q.usedNotionalUsd, b.venue === 'bybit' ? Number(accepted.notional) : 0);
    }
    assert.equal((await settle(h, job.id)).status, 'completed');
    assert.equal(wired.arbiter.snapshot().activeReservationCount, 0);
  } finally { wired.close(); }
}));
