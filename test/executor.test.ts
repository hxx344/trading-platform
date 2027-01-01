import { tradingFaults } from './helpers/trading-faults.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { ContractError } from '../src/contracts.ts';
import { createExecutor, type Operation } from '../src/executor.ts';
import { createHynixExecution } from '../src/hynix/execution-module.ts';
import { createExecutorCore } from '../src/legs/executor.ts';
import { legacyPairRecords } from '../src/legs/legacy-pair-records.ts';
import { oilExecution } from '../src/oil/execution-module.ts';
import { OrderOwnerConflict, VenueError, verifyZeroFillCancellation, type OrderRequest, type OrderReport } from '../src/connector.ts';
import { SIM_BINDINGS } from '../src/simulation.ts';
import { openStore } from '../src/store.ts';
import { SESSION, bindAccounts, createHarness, openIntent, previewAndConfirm, settle, type Harness } from './harness.ts';

const code = (expected: string) => (error: unknown) => error instanceof ContractError && error.code === expected;
async function withHarness(run: (h: Harness) => Promise<void>, options?: Parameters<typeof createHarness>[0]) {
  const h = createHarness(options);
  try { await run(h); } finally { h.dispose(); }
}
const opState = (h: Harness, jobId: string, leg: 0 | 1) => h.ex.jobView(jobId).legs[leg].operation?.state ?? null;

test('模拟交易所按原交易所编号查撤，客户号改指另一单时两单各自核实', () => withHarness(async h => {
  const request: OrderRequest = { clientOrderId: 'first', symbol: 'CLUSDT', side: 'buy', positionSide: 'long', quantity: '1', type: 'limit', limitPrice: '68', reduceOnly: false };
  const second = { ...request, clientOrderId: 'second' };
  const options = { signal: new AbortController().signal, beforeSend() {} }, binding = SIM_BINDINGS[0];
  const first = await h.binance.place(binding, request, options);
  const other = await h.binance.place(binding, second, options);
  h.binance.orders.set(first.remoteId, h.binance.orders.get(request.clientOrderId)!);
  h.binance.orders.set(request.clientOrderId, h.binance.orders.get(second.clientOrderId)!);
  await assert.rejects(h.binance.cancel(binding, request, { ...options, remoteId: other.remoteId }), OrderOwnerConflict);
  const original = { ...options, remoteId: first.remoteId };
  assert.equal((await h.binance.query(binding, request, original))?.status, 'new');
  assert.equal((await h.binance.cancel(binding, request, original)).remoteId, first.remoteId);
  assert.deepEqual([h.binance.orders.get(first.remoteId)?.status, h.binance.orders.get(second.clientOrderId)?.status], ['canceled', 'new']);
}));

test('正常双腿：预览不下单，确认后先发首腿，按成交量对冲并完成', () => withHarness(async h => {
  bindAccounts(h.ex);
  const preview = await h.ex.preview(openIntent(), SESSION);
  assert.equal(h.binance.calls.place + h.bybit.calls.place, 0);
  assert.equal(preview.legs[0].orderSide, 'buy');
  assert.equal(preview.legs[1]!.orderSide, 'sell');
  const confirmed = h.ex.confirm({ previewId: preview.id, requestId: randomUUID(), confirmLive: true }, SESSION);
  assert.equal(confirmed.duplicate, false);
  assert.equal(confirmed.job.status, 'accepted');
  const view = await settle(h, confirmed.job.id);
  assert.equal(view.status, 'completed');
  assert.equal(view.locked, false);
  assert.equal(h.binance.position('BN1001', 'CLUSDT', 'long'), '1');
  assert.equal(h.bybit.position('BY2002', 'CLUSDT', 'short'), '1');
  assert.deepEqual([h.binance.arrived.place, h.bybit.arrived.place], [1, 1]);
}));

test('只读查询确认过的任务：查到原任务、没确认过为空且不建任务；换会话、换预览或别的命令占用都拒绝', () => withHarness(async h => {
  bindAccounts(h.ex);
  const { preview, requestId, jobId } = await previewAndConfirm(h);
  assert.equal(h.ex.confirmedJob(requestId, preview.id, SESSION), jobId);
  assert.equal(h.ex.confirmedJob(randomUUID(), preview.id, SESSION), null);
  assert.equal(h.ex.recentJobs(20).length, 1, '查询不建任务');
  assert.throws(() => h.ex.confirmedJob(requestId, preview.id, 'other-session-01'), code('request_reused'));
  assert.throws(() => h.ex.confirmedJob(requestId, randomUUID(), SESSION), code('request_reused'));
  const stopId = randomUUID();
  h.ex.requestStop(jobId, stopId, SESSION);
  assert.throws(() => h.ex.confirmedJob(stopId, preview.id, SESSION), code('request_reused'));
  await settle(h, jobId);
}));

test('C03 重复确认只返回同一任务；换会话、换载荷、已消费或过期的预览都被拒绝', () => withHarness(async h => {
  bindAccounts(h.ex);
  const { preview, requestId, jobId } = await previewAndConfirm(h);
  const again = h.ex.confirm({ previewId: preview.id, requestId, confirmLive: true }, SESSION);
  assert.equal(again.duplicate, true);
  assert.equal(again.job.id, jobId);
  assert.throws(() => h.ex.confirm({ previewId: preview.id, requestId, confirmLive: true }, 'other-session-01'), code('request_reused'));
  assert.throws(() => h.ex.confirm({ previewId: preview.id, requestId: randomUUID(), confirmLive: true }, SESSION), code('preview_invalid'));
  assert.throws(() => h.ex.confirm({ previewId: preview.id, requestId, confirmLive: false }, SESSION), code('confirm_required'));
  await assert.rejects(h.ex.preview(openIntent(), SESSION), code('symbol_locked'));
  await settle(h, jobId);
  const second = await h.ex.preview(openIntent({ action: 'close' }), SESSION);
  assert.throws(() => h.ex.confirm({ previewId: second.id, requestId, confirmLive: true }, SESSION), code('request_reused'));
  h.advance(31_000);
  assert.throws(() => h.ex.confirm({ previewId: second.id, requestId: randomUUID(), confirmLive: true }, SESSION), code('preview_invalid'));
  assert.equal(h.store.db.prepare('SELECT COUNT(*) AS n FROM jobs').get()!.n, 1);
  assert.deepEqual([h.binance.arrived.place, h.bybit.arrived.place], [1, 1]);
}));

test('C01 能力与身份：ANT 不可执行、Bybit ANT 不可读、跨所与方向约束、身份与凭据绑定', () => withHarness(async h => {
  bindAccounts(h.ex);
  const intent = openIntent();
  await assert.rejects(h.ex.preview({ ...intent, symbol: 'ANTUSDT' }, SESSION), code('invalid_value'));
  await assert.rejects(h.ex.preview({ ...intent, legs: [intent.legs[0], { ...intent.legs[1], venue: 'binance' }] }, SESSION), code('same_venue'));
  await assert.rejects(h.ex.preview({ ...intent, legs: [intent.legs[0], { ...intent.legs[1], side: 'long' }] }, SESSION), code('same_side'));
  await assert.rejects(h.ex.preview({ ...intent, legs: [{ ...intent.legs[0], orderType: 'limit' }, intent.legs[1]] }, SESSION), code('limit_price'));
  await assert.rejects(h.ex.observe('bybit', 'ANTUSDT'), code('venue_symbol'));
  const ant = await h.ex.observe('binance', 'ANTUSDT');
  assert.equal(ant.instrument.quantityStep, '0.001');
  assert.deepEqual(ant.position, { long: '0', short: '0' });

  const rotated = h.ex.registerAccount({ venue: 'binance', environment: 'simulated', accountId: 'BN1001', accountMode: 'standard', credentialVersion: 2 });
  assert.equal(rotated.accountKey, 'binance:simulated:BN1001');
  assert.throws(() => h.ex.registerAccount({ venue: 'binance', environment: 'simulated', accountId: 'BN1001', accountMode: 'standard', credentialVersion: 1 }), code('credential_version'));
  assert.throws(() => h.ex.registerAccount({ venue: 'bybit', environment: 'simulated', accountId: 'BY2002', accountMode: 'standard', credentialVersion: 1 }), code('invalid_value'));
  assert.throws(() => h.ex.registerAccount({ venue: 'binance', environment: 'mainnet', accountId: 'BN1001', accountMode: 'standard', credentialVersion: 3 }), code('environment'));

  const preview = await h.ex.preview(openIntent(), SESSION);
  h.ex.registerAccount({ venue: 'binance', environment: 'simulated', accountId: 'BN1001', accountMode: 'standard', credentialVersion: 3 });
  assert.throws(() => h.ex.confirm({ previewId: preview.id, requestId: randomUUID(), confirmLive: true }, SESSION), code('binding_changed'));

  const { jobId } = await previewAndConfirm(h);
  assert.throws(() => h.ex.registerAccount({ venue: 'binance', environment: 'simulated', accountId: 'BN3003', accountMode: 'standard', credentialVersion: 1 }), code('account_busy'));
  await settle(h, jobId);

  // The venue reports another principal behind the bound key: no preview, no send.
  h.binance.accounts.set('BN4004', { ...h.binance.accounts.get('BN1001')!, positions: new Map() });
  h.ex.registerAccount({ venue: 'binance', environment: 'simulated', accountId: 'BN4004', accountMode: 'standard', credentialVersion: 1 });
  await assert.rejects(h.ex.preview(openIntent({ action: 'close' }), SESSION), code('account_identity'));
}));

test('C01 原型拒绝任何非模拟传输或非模拟环境', () => withHarness(async h => {
  const live = { ...h.binance, venue: 'binance', capabilities: { ...h.binance.capabilities, transport: 'live' } } as unknown as typeof h.binance;
  assert.throws(() => createExecutor({ store: h.store, connectors: [live] }), code('live_transport_refused'));
  assert.throws(() => createExecutor({ store: h.store, connectors: [h.binance], environment: 'mainnet', notionalLimits: { perJob: '1', totalOpen: '1' } }), code('live_transport_refused'));
  assert.throws(() => createExecutor({ store: h.store, connectors: [h.binance, h.binance] }), code('duplicate_connector'));
}));

test('C02 数量、名义金额、桶数平衡与持仓模式在预览阶段拒绝', () => withHarness(async h => {
  bindAccounts(h.ex);
  await assert.rejects(h.ex.preview(openIntent({ quantity: ['1e3', '1'] }), SESSION), code('invalid_decimal'));
  await assert.rejects(h.ex.preview(openIntent({ quantity: ['1.005', '1'] }), SESSION), code('quantity_step'));
  await assert.rejects(h.ex.preview(openIntent({ quantity: ['1', '1.05'] }), SESSION), code('quantity_step'));
  await assert.rejects(h.ex.preview(openIntent({ quantity: ['2000', '2000'] }), SESSION), code('quantity_range'));
  await assert.rejects(h.ex.preview(openIntent({ quantity: ['0.05', '0.1'] }), SESSION), code('min_notional'));
  await assert.rejects(h.ex.preview(openIntent({ quantity: ['1', '2'] }), SESSION), code('unbalanced'));
  // Within one hedge step is still unequal: completion needs equal barrels, so it is refused up front.
  await assert.rejects(h.ex.preview(openIntent({ quantity: ['1.01', '1'] }), SESSION), code('unbalanced'));
  await assert.rejects(h.ex.preview(openIntent({ quantity: ['1', '1.1'] }), SESSION), code('unbalanced'));
  await assert.rejects(h.ex.preview(openIntent({ action: 'close' }), SESSION), code('close_exceeds_position'));
  h.binance.setPosition('BN1001', 'CLUSDT', 'short', '1');
  await assert.rejects(h.ex.preview(openIntent(), SESSION), code('implicit_reduce'));
  h.binance.setPosition('BN1001', 'CLUSDT', 'short', '0');
  h.bybit.addForeignOrder('BY2002', 'CLUSDT');
  await assert.rejects(h.ex.preview(openIntent(), SESSION), code('external_orders'));
  assert.equal(h.binance.calls.place + h.bybit.calls.place, 0);
}));

test('C04 首腿部分成交：对冲腿按实际成交量发送；步长取整留下的差额转人工并保留合约锁', () => withHarness(async h => {
  bindAccounts(h.ex);
  h.binance.inject({ operation: 'place', mode: 'partial', filled: '0.4' });
  const first = await previewAndConfirm(h);
  const done = await settle(h, first.jobId);
  assert.equal(done.status, 'completed');
  assert.equal(done.legs[1].operation?.quantity, '0.4');
  assert.equal(h.bybit.position('BY2002', 'CLUSDT', 'short'), '0.4');

  h.binance.inject({ operation: 'place', mode: 'partial', filled: '0.45' });
  const second = await previewAndConfirm(h);
  const view = await settle(h, second.jobId);
  assert.equal(view.status, 'attention');
  assert.equal(view.legs[1].operation?.quantity, '0.4');
  assert.match(view.reason ?? '', /未对冲 0.05 桶/);
  assert.equal(view.locked, true);
  await assert.rejects(h.ex.preview(openIntent(), SESSION), code('symbol_locked'));
  const requestId = randomUUID();
  const acknowledged = h.ex.acknowledge(second.jobId, requestId, SESSION);
  assert.equal(acknowledged.locked, false);
  assert.equal(h.ex.acknowledge(second.jobId, requestId, SESSION).status, 'attention');
  assert.throws(() => h.ex.acknowledge(first.jobId, randomUUID(), SESSION), code('not_attention'));
  await h.ex.preview(openIntent(), SESSION);
}));

test('C04 对冲腿被交易所拒绝：不重发，首腿敞口保留并转人工', () => withHarness(async h => {
  bindAccounts(h.ex);
  tradingFaults.failedHedge(h);
  const { jobId } = await previewAndConfirm(h);
  const view = await settle(h, jobId);
  assert.equal(view.status, 'attention');
  assert.equal(view.legs[1].operation?.state, 'rejected');
  for (let i = 0; i < 3; i++) { await h.ex.tick(); h.advance(1_000); }
  assert.equal(h.bybit.calls.place, 1);
  assert.equal(h.binance.position('BN1001', 'CLUSDT', 'long'), '1');
}));

test('C05 首腿回报丢失：按原客户订单号核对到成交，不重发', () => withHarness(async h => {
  bindAccounts(h.ex);
  h.binance.inject({ operation: 'place', mode: 'lost-response' });
  const { jobId } = await previewAndConfirm(h);
  await h.ex.tick();
  assert.equal(opState(h, jobId, 0), 'unknown');
  const view = await settle(h, jobId);
  assert.equal(view.status, 'completed');
  assert.deepEqual([h.binance.calls.place, h.binance.arrived.place, h.bybit.arrived.place], [1, 1, 1]);
}));

test('C05 首腿查询短暂查无（可见性滞后）：观察窗内不判定未创建，随后查到成交', () => withHarness(async h => {
  bindAccounts(h.ex);
  h.binance.inject({ operation: 'place', mode: 'lost-response' });
  const { jobId } = await previewAndConfirm(h);
  await h.ex.tick();
  h.binance.inject({ operation: 'query', mode: 'not-found', times: 3 });
  for (let i = 0; i < 3; i++) { h.advance(10_000); await h.ex.tick(); assert.equal(opState(h, jobId, 0), 'unknown'); }
  const view = await settle(h, jobId);
  assert.equal(view.status, 'completed');
  assert.equal(h.binance.calls.place, 1);
}));

for (const remaining of ['0', '0.5', '1']) test(`恢复补单先核对首腿，实际剩余 ${remaining}`, () => withHarness(async h => {
  bindAccounts(h.ex);
  const { jobId } = await previewAndConfirm(h);
  await h.ex.tick();
  assert.equal(opState(h, jobId, 0), 'filled');
  assert.equal(h.bybit.arrived.place, 0);
  h.binance.setPosition('BN1001', 'CLUSDT', 'long', remaining);
  h.clock.now += 600_000;
  assert.equal(h.restart().acquire(), true);
  const view = await settle(h, jobId, { ticks: 9, stepMs: 10_000 });
  const unchanged = remaining === '1';
  assert.equal(view.status, unchanged ? 'completed' : 'attention');
  assert.equal(view.locked, !unchanged);
  assert.equal(h.bybit.position('BY2002', 'CLUSDT', 'short'), unchanged ? '1' : '0');
  assert.equal(h.bybit.arrived.place, unchanged ? 1 : 0);
}));

for (const stage of ['account', 'place'] as const) test(`即时对冲在 ${stage} 期间跨过时限，首腿已平则不再下单`, () => withHarness(async h => {
  bindAccounts(h.ex);
  const { jobId } = await previewAndConfirm(h);
  await h.ex.tick();
  assert.equal(opState(h, jobId, 0), 'filled');
  h.advance(9_900);
  const closeLead = () => {
    h.clock.now += 200;
    h.binance.setPosition('BN1001', 'CLUSDT', 'long', '0');
  };
  const read = h.bybit.account.bind(h.bybit), place = h.bybit.place.bind(h.bybit);
  if (stage === 'account') h.bybit.account = async (...args) => { h.bybit.account = read; closeLead(); return read(...args); };
  else h.bybit.place = async (...args) => { h.bybit.place = place; closeLead(); return place(...args); };
  await h.ex.tick();
  assert.equal(h.bybit.arrived.place, 0);
  const end = await settle(h, jobId, { ticks: 9, stepMs: 10_000 });
  assert.equal(end.status, 'attention');
  assert.equal(end.locked, true);
  assert.equal(h.bybit.arrived.place, 0);
}));

test('恢复对冲不采用过期的首腿快照，新的现场确认后才补单', () => withHarness(async h => {
  bindAccounts(h.ex);
  const { jobId } = await previewAndConfirm(h);
  await h.ex.tick();
  h.clock.now += 61_000;
  assert.equal(h.restart().acquire(), true);
  const account = h.binance.account.bind(h.binance);
  h.binance.account = async (...args) => ({ ...await account(...args), receivedAt: h.clock.now - 30_000 });
  await h.ex.tick();
  assert.equal(h.bybit.calls.place, 0);
  h.binance.account = account;
  assert.equal((await settle(h, jobId)).status, 'completed');
  assert.equal(h.bybit.arrived.place, 1);
}));

test('对冲委托查无后，首腿在等待中被手动平掉，不能再反向开仓', () => withHarness(async h => {
  bindAccounts(h.ex);
  h.bybit.inject({ operation: 'place', mode: 'lost-request' });
  const { jobId } = await previewAndConfirm(h);
  await h.ex.tick();
  await h.ex.tick();
  assert.equal(opState(h, jobId, 1), 'unknown');
  h.advance(90_000);
  h.binance.setPosition('BN1001', 'CLUSDT', 'long', '0');
  const view = await settle(h, jobId, { ticks: 14, stepMs: 10_000 });
  assert.equal(opState(h, jobId, 1), 'not-created');
  assert.equal(view.status, 'attention');
  assert.equal(view.locked, true);
  assert.equal(h.bybit.arrived.place, 0);
}));

test('查无期间已经看到矛盾仓位，重启、仓位归零也不能推翻先前证据', () => withHarness(async h => {
  bindAccounts(h.ex);
  h.binance.inject({ operation: 'place', mode: 'lost-request' });
  const { jobId } = await previewAndConfirm(h);
  await h.ex.tick();
  h.binance.setPosition('BN1001', 'CLUSDT', 'long', '1');
  h.advance(121_000); await h.ex.tick();
  h.advance(6_000); await h.ex.tick();
  assert.match(h.ex.jobView(jobId).legs[0].operation?.note ?? '', /不一致/);
  h.binance.setPosition('BN1001', 'CLUSDT', 'long', '0');
  h.clock.now += 61_000;
  assert.equal(h.restart().acquire(), true);
  const view = await settle(h, jobId, { ticks: 9, stepMs: 10_000 });
  assert.equal(view.status, 'attention');
  assert.equal(view.locked, true);
  assert.equal(opState(h, jobId, 0), 'unknown');
}));

test('旧版 Gate 任务按原始基础币展示，接管时不自动补发或放锁', () => withHarness(async h => {
  bindAccounts(h.ex);
  const { jobId } = await previewAndConfirm(h);
  await h.ex.tick();
  h.store.db.prepare(`UPDATE jobs SET json = json_set(json, '$.market', 'native', '$.legs[0].venue', 'gate',
    '$.legs[0].instrument.contractSize', '0.0001', '$.legs[0].instrument.catalogVersion', 'gt-1234567890abcdef') WHERE id = ?`).run(jobId);
  h.clock.now += 61_000;
  assert.equal(h.restart().acquire(), true);
  const view = await settle(h, jobId);
  assert.equal(view.legs[0].filledBarrels, '1');
  assert.match(view.reason ?? '', /旧版 Gate/);
  assert.equal(view.status, 'attention');
  assert.equal(view.locked, true);
  assert.equal(h.bybit.calls.place, 0);
}));

test('原生跨所两腿同量超额也不得标记为完成', () => withHarness(async h => {
  bindAccounts(h.ex);
  const { jobId } = await previewAndConfirm(h);
  await h.ex.tick();
  await h.ex.tick();
  h.store.db.prepare(`UPDATE jobs SET json = json_set(json, '$.market', 'native',
    '$.legs[0].quantity', '0.5', '$.legs[1].quantity', '0.5') WHERE id = ?`).run(jobId);
  const view = await settle(h, jobId);
  assert.equal(view.status, 'attention');
  assert.match(view.reason ?? '', /超过计划/);
  assert.equal(view.locked, true);
}));

test('C05 请求未到达交易所：过有效窗口、间隔多次查无且账户无痕迹才判定未创建，期间不重发', () => withHarness(async h => {
  bindAccounts(h.ex);
  h.binance.inject({ operation: 'place', mode: 'lost-request' });
  const { jobId } = await previewAndConfirm(h);
  await h.ex.tick();
  assert.equal(opState(h, jobId, 0), 'unknown');
  for (let i = 0; i < 11; i++) { h.advance(10_000); await h.ex.tick(); }
  assert.equal(opState(h, jobId, 0), 'unknown', '有效窗口内不得判定');
  h.advance(11_000); await h.ex.tick();
  assert.equal(opState(h, jobId, 0), 'unknown', '只查无一次不得判定');
  h.advance(1_000); await h.ex.tick();
  assert.equal(opState(h, jobId, 0), 'unknown', '两次查无间隔不足不得判定');
  h.advance(5_000); await h.ex.tick();
  assert.equal(opState(h, jobId, 0), 'not-created');
  const view = await settle(h, jobId);
  assert.equal(view.status, 'failed');
  assert.deepEqual([h.binance.calls.place, h.binance.arrived.place, h.bybit.calls.place], [1, 0, 0]);
}));

for (const fault of ['过期', '早于查单', '慢读', '未来', '模式缺失', '模式变化'] as const) {
  test(`查无后账户证据无效（${fault}）：已成交首腿保留原号，恢复后只对冲一次`, () => withHarness(async h => {
    bindAccounts(h.ex);
    h.binance.inject({ operation: 'place', mode: 'lost-response' });
    h.binance.inject({ operation: 'query', mode: 'not-found', times: 2 });
    const { jobId } = await previewAndConfirm(h);
    await h.ex.tick();
    assert.equal(h.binance.position('BN1001', 'CLUSDT', 'long'), '1');
    const read = h.binance.account.bind(h.binance);
    h.binance.account = async (...args) => {
      const snapshot = await read(...args);
      if (fault === '慢读') h.advance(10_001);
      return {
        ...snapshot, positions: [],
        receivedAt: h.clock.now + (fault === '过期' ? -30_000 : fault === '早于查单' ? -1 : fault === '未来' ? 1_001 : 0),
        positionModes: fault === '模式缺失' ? {} : fault === '模式变化' ? { CLUSDT: 'hedge' as const } : snapshot.positionModes,
      };
    };
    h.advance(121_000); await h.ex.tick();
    h.advance(5_000); await h.ex.tick();
    assert.equal(opState(h, jobId, 0), 'unknown');
    assert.equal(h.ex.jobView(jobId).locked, true);
    assert.equal(h.bybit.calls.place, 0);
    h.binance.account = read;
    assert.equal((await settle(h, jobId)).status, 'completed');
    assert.deepEqual([h.binance.calls.place, h.bybit.calls.place, h.bybit.position('BY2002', 'CLUSDT', 'short')], [1, 1, '1']);
  }));
}

for (const mode of ['one-way', 'hedge'] as const) {
  test(`查无原单的反向持仓证据（${mode}）：单向保锁且保留反证，双向分仓独立`, () => withHarness(async h => {
    bindAccounts(h.ex);
    h.binance.setPositionMode('BN1001', 'CLUSDT', mode);
    h.binance.inject({ operation: 'place', mode: 'lost-request' });
    const { jobId } = await previewAndConfirm(h);
    await h.ex.tick();
    h.binance.setPosition('BN1001', 'CLUSDT', 'short', '1');
    h.advance(121_000); await h.ex.tick();
    h.advance(5_000); await h.ex.tick();
    if (mode === 'one-way') {
      assert.equal(opState(h, jobId, 0), 'unknown');
      assert.equal(h.ex.jobView(jobId).locked, true);
      assert.equal(h.ex.jobView(jobId).events.filter(event => event.type === 'operation-mismatch').length, 1);
      h.binance.setPosition('BN1001', 'CLUSDT', 'short', '0');
      h.advance(5_000); await h.ex.tick();
      assert.equal(opState(h, jobId, 0), 'unknown', '外仓回平不能抹去反证');
    } else {
      assert.equal(opState(h, jobId, 0), 'not-created');
    }
    assert.deepEqual([h.binance.calls.place, h.bybit.calls.place], [1, 0]);
  }));
}

test('查无原号的请求发起时仍在观察窗内，迟到空答不能计入窗外两次查无', () => withHarness(async h => {
  bindAccounts(h.ex);
  h.binance.inject({ operation: 'place', mode: 'lost-request' });
  const { jobId } = await previewAndConfirm(h);
  await h.ex.tick();
  const query = h.binance.query.bind(h.binance);
  h.binance.query = async (...args) => {
    const result = await query(...args);
    h.advance(1_000);
    h.binance.query = query;
    return result;
  };
  h.advance(119_000); await h.ex.tick();
  h.advance(5_000); await h.ex.tick();
  assert.equal(opState(h, jobId, 0), 'unknown');
  h.advance(5_000); await h.ex.tick();
  assert.equal(opState(h, jobId, 0), 'not-created');
  assert.equal(h.binance.calls.place, 1);
}));

test('C05 查无原委托但账户有不明仓位：不判定未创建；超过观察窗加宽限仍不明则转人工并保留锁', () => withHarness(async h => {
  bindAccounts(h.ex);
  h.binance.inject({ operation: 'place', mode: 'lost-request' });
  const { jobId } = await previewAndConfirm(h);
  await h.ex.tick();
  h.binance.setPosition('BN1001', 'CLUSDT', 'long', '1');
  for (let i = 0; i < 16; i++) { h.advance(10_000); await h.ex.tick(); }
  let view = h.ex.jobView(jobId);
  assert.equal(view.legs[0].operation?.state, 'unknown');
  assert.match(view.legs[0].operation?.note ?? '', /不一致/);
  assert.equal(view.status, 'running', '观察窗（120 秒）加宽限（60 秒）之内继续核对');
  for (let i = 0; i < 3; i++) { h.advance(10_000); await h.ex.tick(); }
  view = h.ex.jobView(jobId);
  assert.equal(view.status, 'attention');
  assert.equal(view.legs[0].operation?.state, 'unknown', '转人工不等于判定未创建');
  assert.equal(view.locked, true);
  await assert.rejects(h.ex.preview(openIntent(), SESSION), code('symbol_locked'));
  assert.equal(h.ex.acknowledge(jobId, randomUUID(), SESSION).locked, false);
  assert.deepEqual([h.binance.calls.place, h.bybit.calls.place], [1, 0]);
}));

test('C05 按客户订单号的查询持续失败：查无计数不跨失败累计，宽限后转人工', () => withHarness(async h => {
  bindAccounts(h.ex);
  h.binance.inject({ operation: 'place', mode: 'lost-request' });
  const { jobId } = await previewAndConfirm(h);
  await h.ex.tick();
  h.binance.inject({ operation: 'query', mode: 'read-fail', times: 1_000 });
  for (let i = 0; i < 17; i++) { h.advance(10_000); await h.ex.tick(); }
  assert.equal(h.ex.jobView(jobId).status, 'running');
  for (let i = 0; i < 2; i++) { h.advance(10_000); await h.ex.tick(); }
  const view = h.ex.jobView(jobId);
  assert.equal(view.status, 'attention');
  assert.equal(view.legs[0].operation?.state, 'unknown');
  assert.equal(view.locked, true);
  assert.equal(h.binance.calls.place, 1);
}));

test('C05 查无原委托且账户读取持续失败：不判定未创建，宽限后转人工', () => withHarness(async h => {
  bindAccounts(h.ex);
  h.binance.inject({ operation: 'place', mode: 'lost-request' });
  const { jobId } = await previewAndConfirm(h);
  await h.ex.tick();
  h.binance.inject({ operation: 'account', mode: 'read-fail', times: 1_000 });
  for (let i = 0; i < 17; i++) { h.advance(10_000); await h.ex.tick(); }
  let view = h.ex.jobView(jobId);
  assert.equal(view.status, 'running');
  assert.equal(view.legs[0].operation?.state, 'unknown');
  assert.match(view.legs[0].operation?.note ?? '', /账户读取失败/);
  for (let i = 0; i < 2; i++) { h.advance(10_000); await h.ex.tick(); }
  view = h.ex.jobView(jobId);
  assert.equal(view.status, 'attention');
  assert.equal(view.legs[0].operation?.state, 'unknown');
  assert.equal(view.locked, true);
  assert.equal(h.binance.calls.place, 1);
}));

test('C06 长时间停机后接管：宽限从接管开始计，先完成查无判定而不是直接转人工', () => withHarness(async h => {
  bindAccounts(h.ex);
  h.binance.inject({ operation: 'place', mode: 'lost-request' });
  const { jobId } = await previewAndConfirm(h);
  await h.ex.tick();
  assert.equal(opState(h, jobId, 0), 'unknown');
  h.clock.now += 600_000;
  h.restart();
  assert.equal(h.ex.acquire(), true);
  await h.ex.tick();
  assert.equal(h.ex.jobView(jobId).status, 'running');
  h.advance(6_000); await h.ex.tick();
  assert.equal(opState(h, jobId, 0), 'not-created');
  assert.equal((await settle(h, jobId)).status, 'failed');
  assert.equal(h.binance.calls.place, 1);
}));

test('C04 对冲腿账户读取持续失败：首腿敞口不无限等待，宽限后转人工', () => withHarness(async h => {
  bindAccounts(h.ex);
  const { jobId } = await previewAndConfirm(h);
  await h.ex.tick();
  assert.equal(opState(h, jobId, 0), 'filled');
  h.bybit.inject({ operation: 'account', mode: 'read-fail', times: 1_000 });
  await h.ex.tick();
  assert.match(h.ex.jobView(jobId).reason ?? '', /对冲腿等待账户读取/);
  for (let i = 0; i < 5; i++) { h.advance(10_000); await h.ex.tick(); }
  assert.equal(h.ex.jobView(jobId).status, 'running');
  h.advance(10_000); await h.ex.tick();
  const view = h.ex.jobView(jobId);
  assert.equal(view.status, 'attention');
  assert.match(view.reason ?? '', /对冲腿持续无法发送（最后原因：账户读取/);
  assert.equal(view.locked, true);
  assert.equal(h.bybit.calls.place, 0);
}));

test('C05 同一实例内结果未写入（发送中或已落盘未标记）：不等重启即恢复，不重发', () => withHarness(async h => {
  bindAccounts(h.ex);
  h.binance.inject({ operation: 'place', mode: 'lost-response' });
  const sent = await previewAndConfirm(h);
  await h.ex.tick();
  // Emulates a failed write-back after the venue call returned: the row still says sending.
  h.store.db.prepare("UPDATE operations SET state = 'sending', json = json_set(json, '$.state', 'sending') WHERE job_id = ?").run(sent.jobId);
  await h.ex.tick();
  assert.equal(opState(h, sent.jobId, 0), 'sending', '调用超时之内不改写');
  h.advance(1_000);
  await h.ex.tick();
  assert.equal(opState(h, sent.jobId, 0), 'filled');
  assert.equal((await settle(h, sent.jobId)).status, 'completed');
  assert.equal(h.binance.calls.place, 1);

  h.binance.inject({ operation: 'place', mode: 'lost-request' });
  const prepared = await previewAndConfirm(h, openIntent({ action: 'close' }));
  await h.ex.tick();
  h.store.db.prepare("UPDATE operations SET state = 'prepared', json = json_set(json, '$.state', 'prepared') WHERE job_id = ?").run(prepared.jobId);
  await h.ex.tick();
  assert.equal(opState(h, prepared.jobId, 0), 'not-sent');
  assert.equal((await settle(h, prepared.jobId)).status, 'failed');
  assert.equal(h.binance.calls.place, 2);
}));

test('C05 调用超时（交易所已受理但无回答）记为未知，再按原身份核对', () => withHarness(async h => {
  bindAccounts(h.ex);
  tradingFaults.timeout(h);
  const { jobId } = await previewAndConfirm(h);
  await h.ex.tick();
  assert.equal(opState(h, jobId, 0), 'unknown');
  h.binance.releaseHung();
  const view = await settle(h, jobId);
  assert.equal(view.status, 'completed');
  assert.equal(h.binance.calls.place, 1);
}));

async function waitFor(check: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 200; i++) { if (check()) return; await new Promise(resolve => setTimeout(resolve, 2)); }
  throw new Error(`等待超时：${label}`);
}

test('C05/C06 发送中崩溃并被接管：新写者把发送中记为未知，核对原委托，首腿不再新发；首腿查到成交后补发对冲腿；旧实例写入被隔离', () => withHarness(async h => {
  bindAccounts(h.ex);
  h.binance.inject({ operation: 'place', mode: 'hang-after-apply' });
  const { jobId } = await previewAndConfirm(h);
  const old = h.ex;
  const pending = old.tick();
  await waitFor(() => opState(h, jobId, 0) === 'sending', '首腿进入发送中');
  h.clock.now += 61_000;
  const next = h.restart();
  assert.equal(next.acquire(), true);
  assert.equal(next.generation, old.generation + 1);
  assert.equal(opState(h, jobId, 0), 'unknown');
  assert.equal(h.ex.jobView(jobId).holdNewSends, true);
  await assert.rejects(pending, (error: unknown) => error instanceof ContractError && error.code === 'writer_lost');
  assert.equal(old.retired, true);
  const loss = old.leaseLossDetail!;
  assert.match(loss, /其他实例已接管.*持有者已变化/);
  assert.match(loss, /本实例租约到期 2026-11-12 09:01:00\.000，检测时库内租约到期 2026-11-12 09:02:01\.000/);
  assert.ok(!loss.includes(old.owner) && !loss.includes(next.owner));
  assert.equal(opState(h, jobId, 0), 'unknown', '旧实例的迟到结果不得写回');
  const view = await settle(h, jobId);
  assert.equal(view.legs[0].operation?.state, 'filled');
  assert.equal(view.status, 'completed');
  assert.equal(view.legs[1].operation?.quantity, '1');
  assert.deepEqual([h.binance.calls.place, h.bybit.calls.place], [1, 1]);
  assert.equal(h.bybit.position('BY2002', 'CLUSDT', 'short'), '1');
  h.binance.releaseHung();
}, { budgets: { callTimeoutMs: 400 } }));

test('C05 落盘后、发送前崩溃：恢复为未发送，不补发', () => withHarness(async h => {
  bindAccounts(h.ex);
  h.binance.inject({ operation: 'place', mode: 'lost-request' });
  const { jobId } = await previewAndConfirm(h);
  await h.ex.tick();
  // Emulates a kill between the prepare and send transactions: the row says prepared.
  h.store.db.prepare("UPDATE operations SET state = 'prepared', json = json_set(json, '$.state', 'prepared') WHERE job_id = ?").run(jobId);
  h.clock.now += 61_000;
  h.restart();
  assert.equal(h.ex.acquire(), true);
  assert.equal(opState(h, jobId, 0), 'not-sent');
  const view = await settle(h, jobId);
  assert.equal(view.status, 'failed');
  assert.equal(h.binance.calls.place, 1);
}));

test('发送标记写入失败：prepared 已提交，接管记未发送且不补首腿', () => withHarness(async h => {
  bindAccounts(h.ex);
  const { jobId } = await previewAndConfirm(h);
  tradingFaults.interruptSending(h);
  await h.ex.tickJobs();
  assert.equal(opState(h, jobId, 0), 'prepared');
  const events = h.ex.jobView(jobId).events.map(event => event.type);
  assert.equal(events.filter(type => type === 'operation-prepared').length, 1);
  assert.ok(!events.includes('operation-sent'));
  assert.equal(h.binance.calls.place + h.bybit.calls.place, 0);

  h.clock.now += 61_000;
  h.restart();
  assert.equal(h.ex.acquire(), true);
  assert.equal(opState(h, jobId, 0), 'not-sent');
  assert.equal((await settle(h, jobId)).status, 'failed');
  assert.equal(h.binance.calls.place + h.bybit.calls.place, 0);
}));

test('签名后发包前被接管：旧写者的守卫拒绝，原编号在新写者处保留未知', () => withHarness(async h => {
  bindAccounts(h.ex);
  const { jobId } = await previewAndConfirm(h);
  const old = h.ex, place = h.binance.place.bind(h.binance);
  let clientOrderId: string | undefined;
  h.binance.place = (binding, request, options) => place(binding, request, { ...options, beforeSend() {
    const row = h.store.db.prepare('SELECT state, client_order_id FROM operations WHERE job_id=?').get(jobId);
    assert.deepEqual({ ...row }, { state: 'sending', client_order_id: request.clientOrderId });
    clientOrderId = request.clientOrderId;
    h.clock.now += 61_000;
    h.restart();
    assert.equal(h.ex.acquire(), true);
    options.beforeSend();
  } });

  await assert.rejects(old.tickJobs(), (error: unknown) => error instanceof ContractError && error.code === 'writer_lost');
  assert.ok(clientOrderId);
  assert.equal(h.binance.arrived.place + h.bybit.arrived.place, 0);
  const row = h.store.db.prepare('SELECT state, client_order_id FROM operations WHERE job_id=?').get(jobId);
  assert.deepEqual({ ...row }, { state: 'unknown', client_order_id: clientOrderId });
  assert.ok(!h.ex.jobView(jobId).events.some(event => event.type === 'operation-sent'));
}));

function recoveryRows(db: Harness['store']['db']) {
  return {
    writer: db.prepare('SELECT * FROM writer').get(),
    operations: db.prepare('SELECT * FROM operations ORDER BY id').all(),
    jobs: db.prepare('SELECT * FROM jobs ORDER BY id').all(),
    locks: db.prepare('SELECT * FROM locks ORDER BY resource').all(),
    events: db.prepare('SELECT * FROM events ORDER BY seq').all(),
  };
}

test('查单应答晚于接管：旧写者不能落账，新写者撤原挂单并按确认成交量对冲', () => withHarness(async h => {
  bindAccounts(h.ex);
  h.binance.inject({ operation: 'place', mode: 'lost-response' });
  const { jobId } = await previewAndConfirm(h, openIntent({ orderType: 'limit', limitPrice: '68', timeoutMs: 180_000 }));
  const old = h.ex;
  await old.tickJobs();
  const lead = old.jobView(jobId).legs[0].operation!;
  assert.equal(lead.state, 'unknown');
  h.binance.fillResting(lead.clientOrderId, '0.4');

  let releaseResponse!: () => void;
  const response = new Promise<void>(resolve => { releaseResponse = resolve; });
  const originalQuery = h.binance.query.bind(h.binance);
  const lookedUp: string[] = [];
  let firstReply: string | undefined;
  h.binance.query = async (...args) => {
    lookedUp.push(args[1].clientOrderId);
    const report = await originalQuery(...args);
    if (lookedUp.length === 1) {
      firstReply = report?.filledQuantity;
      await response;
    }
    return report;
  };
  const pending = assert.rejects(old.tickJobs(), code('writer_lost'));
  try {
    await waitFor(() => firstReply === '0.4', '旧写者查到部分成交');
    h.clock.now += 61_000;
    const next = h.restart();
    assert.equal(next.acquire(), true);
    assert.equal(next.jobView(jobId).holdNewSends, true);
    const before = recoveryRows(h.store.db);
    releaseResponse();
    await pending;
    assert.deepEqual(recoveryRows(h.store.db), before);
    assert.deepEqual([h.binance.arrived.cancel, h.bybit.arrived.place], [0, 0]);

    const view = await settle(h, jobId);
    assert.equal(view.legs[0].operation?.clientOrderId, lead.clientOrderId);
    assert.equal(view.legs[0].operation?.state, 'canceled');
    assert.equal(view.legs[0].operation?.filledQuantity, '0.4');
    assert.equal(view.legs[1].operation?.filledQuantity, '0.4');
    assert.ok(lookedUp.length >= 2 && lookedUp.every(id => id === lead.clientOrderId));
    assert.deepEqual([h.binance.arrived.place, h.binance.arrived.cancel, h.bybit.arrived.place], [1, 1, 1]);
  } finally {
    releaseResponse();
  }
}, { budgets: { callTimeoutMs: 5_000 } }));

test('接管恢复委托后写任务事件失败：代次、行版本、锁和事件回滚，后继写者仅恢复一次', () => withHarness(async h => {
  bindAccounts(h.ex);
  h.binance.inject({ operation: 'place', mode: 'hang-after-apply' });
  const { jobId } = await previewAndConfirm(h);
  const old = h.ex;
  const pending = assert.rejects(old.tickJobs(), code('writer_lost'));
  try {
    await waitFor(() => h.binance.arrived.place === 1, '原首腿到达交易所');
    const lead = old.jobView(jobId).legs[0].operation!;
    assert.equal(lead.state, 'sending');
    h.clock.now += 61_000;
    const interrupted = h.restart();
    const before = recoveryRows(h.store.db);
    h.store.db.exec(`CREATE TEMP TRIGGER block_recovery_event BEFORE INSERT ON events
      WHEN NEW.type = 'job-held' AND EXISTS (SELECT 1 FROM events WHERE job_id = NEW.job_id AND type = 'operation-recovered')
      BEGIN SELECT RAISE(ABORT, 'recovering job event blocked'); END`);
    assert.throws(() => interrupted.acquire(), /recovering job event blocked/);
    assert.deepEqual(recoveryRows(h.store.db), before);
    assert.equal(interrupted.jobView(jobId).locked, true);

    const next = h.restart();
    assert.equal(next.acquire(), true);
    assert.equal(next.generation, old.generation + 1);
    assert.equal(next.jobView(jobId).legs[0].operation?.state, 'unknown');
    assert.equal(next.jobView(jobId).locked, true);
    h.binance.releaseHung();
    await pending;
    const view = await settle(h, jobId);
    assert.equal(view.status, 'completed');
    assert.equal(view.legs[0].operation?.clientOrderId, lead.clientOrderId);
    assert.equal(view.events.filter(item => item.type === 'operation-recovered').length, 1);
    assert.equal(view.events.filter(item => item.type === 'job-held').length, 1);
    assert.deepEqual([h.binance.arrived.place, h.bybit.arrived.place], [1, 1]);
  } finally {
    h.binance.releaseHung();
  }
}, { budgets: { callTimeoutMs: 5_000 } }));

test('C06 重启：未发送的已受理任务取消并释放锁', () => withHarness(async h => {
  bindAccounts(h.ex);
  const { jobId } = await previewAndConfirm(h);
  h.clock.now += 61_000;
  h.restart();
  assert.equal(h.ex.acquire(), true);
  assert.equal(h.ex.jobView(jobId).status, 'failed');
  assert.equal(h.ex.jobView(jobId).locked, false);
  assert.equal(h.binance.calls.place, 0);
}));

test('C06 旧代次预览在接管后确认被拒绝', () => withHarness(async h => {
  bindAccounts(h.ex);
  const preview = await h.ex.preview(openIntent(), SESSION);
  h.clock.now += 61_000;
  h.restart();
  assert.equal(h.ex.acquire(), true);
  assert.throws(() => h.ex.confirm({ previewId: preview.id, requestId: randomUUID(), confirmLive: true }, SESSION), code('preview_generation'));
}, { budgets: { previewTtlMs: 120_000 } }));

test('C06 写者租约：有效期内第二实例取不到写入权；租约过期后原实例停止写入', () => withHarness(async h => {
  bindAccounts(h.ex);
  const first = h.ex;
  const secondStore = openStore(h.file);
  try {
  const second = createExecutor({ store: secondStore, connectors: [h.binance, h.bybit], now: () => h.clock.now, budgets: { callTimeoutMs: 50 } });
  assert.equal(second.acquire(), false);
  await assert.rejects(second.preview(openIntent(), SESSION), code('writer_lost'));
  assert.equal(second.leaseLossDetail, null, '尚未获租的竞争者没有失租现场');
  h.clock.now += 60_001;
  assert.equal(first.acquire(), false);
  assert.equal(first.retired, true);
  const loss = first.leaseLossDetail!;
  assert.match(loss, /续租超时.*持有者未变化/);
  assert.match(loss, /尚未续租（首次获租 2026-11-12 09:00:00\.000）/);
  assert.throws(() => first.registerAccount({ venue: 'binance', environment: 'simulated', accountId: 'BN1001', accountMode: 'standard', credentialVersion: 9 }), code('writer_lost'));
  assert.equal(second.acquire(), true);
  assert.equal(second.generation, 2);
  assert.equal(first.acquire(), false);
  assert.equal(first.leaseLossDetail, loss, '后续接管不改写首次失效现场');
  } finally { secondStore.close(); }
}));

test('C06 续租事务回滚后，到期边界的写入校验仍报告最后一次已提交的续租', () => withHarness(async h => {
  h.clock.now += 12_345;
  assert.equal(h.ex.acquire(), true);
  const tx = h.store.tx;
  h.clock.now += 5_000;
  h.store.tx = operation => tx(() => { operation(); throw new Error('模拟提交失败'); });
  try { assert.throws(() => h.ex.acquire(), /模拟提交失败/); } finally { h.store.tx = tx; }
  assert.equal(h.ex.leaseLossDetail, null);
  h.clock.now += 55_000;
  assert.throws(() => h.ex.registerAccount(SIM_BINDINGS[0]!), code('writer_lost'));
  const loss = h.ex.leaseLossDetail!;
  assert.match(loss, /续租超时.*持有者未变化/);
  assert.match(loss, /上次成功续租 2026-11-12 09:00:12\.345，本实例租约到期 2026-11-12 09:01:12\.345，检测时间 2026-11-12 09:01:12\.345（北京时间）/);
  assert.equal(h.ex.acquire(), false);
}));

for (const [mutation, expected] of [
  ['DELETE FROM writer', /租约记录缺失.*持有者变化情况未知/],
  ['UPDATE writer SET generation = generation + 1', /租约代次已变化.*持有者未变化/],
] as const) {
  test(`C06 租约记录异常时保留本实例的到期时间：${mutation}`, () => withHarness(async h => {
    h.store.db.exec(mutation);
    assert.equal(h.ex.acquire(), false);
    assert.match(h.ex.leaseLossDetail!, expected);
    assert.match(h.ex.leaseLossDetail!, /本实例租约到期 2026-11-12 09:01:00\.000/);
    assert.throws(() => h.ex.registerAccount(SIM_BINDINGS[0]!), code('writer_lost'));
  }));
}

test('停止：发送前停止不发任何委托；停止请求幂等', () => withHarness(async h => {
  bindAccounts(h.ex);
  const { jobId } = await previewAndConfirm(h);
  const requestId = randomUUID();
  h.ex.requestStop(jobId, requestId, SESSION);
  assert.equal(h.ex.requestStop(jobId, requestId, SESSION).stopRequested, true);
  const view = await settle(h, jobId);
  assert.equal(view.status, 'stopped');
  assert.equal(h.binance.calls.place + h.bybit.calls.place, 0);
  const other = await previewAndConfirm(h);
  assert.throws(() => h.ex.requestStop(other.jobId, requestId, SESSION), code('request_reused'));
}));

test('停止：首腿限价挂单被撤销；部分成交后停止不发对冲腿并转人工', () => withHarness(async h => {
  bindAccounts(h.ex);
  const first = await previewAndConfirm(h, openIntent({ orderType: 'limit', limitPrice: '69.00' }));
  await h.ex.tick();
  assert.equal(opState(h, first.jobId, 0), 'open');
  h.ex.requestStop(first.jobId, randomUUID(), SESSION);
  const stopped = await settle(h, first.jobId);
  assert.equal(stopped.status, 'stopped');
  assert.equal(stopped.legs[0].operation?.state, 'canceled');

  const second = await previewAndConfirm(h, openIntent({ orderType: 'limit', limitPrice: '69.00' }));
  await h.ex.tick();
  tradingFaults.fillBeforeCancel(h, second.jobId, '0.3');
  h.ex.requestStop(second.jobId, randomUUID(), SESSION);
  const partial = await settle(h, second.jobId);
  assert.equal(partial.status, 'attention');
  assert.equal(partial.legs[0].operation?.filledQuantity, '0.3');
  assert.equal(h.bybit.calls.place, 0);
}));

function useUncancelableLead(h: Harness): void {
  // Like Variational, this venue can only reconcile the original venue ID and rejects cancels locally.
  Object.assign(h.binance.capabilities, {
    cancelable: false, clientOrderId: false, queryByClientOrderId: false, cancelByClientOrderId: false, maxClientOrderIdLength: 0,
  });
  h.binance.inject({ operation: 'cancel', mode: 'not-sent', times: 20 });
}

function assertNoLeadCancel(h: Harness, jobId: string): void {
  assert.equal(h.binance.calls.cancel, 0, '不可撤委托不调用连接器撤单');
  const row = h.store.db.prepare('SELECT json FROM operations WHERE job_id = ? AND leg = 0').get(jobId);
  assert.ok(row && typeof row.json === 'string');
  const op = JSON.parse(row.json) as Operation;
  assert.deepEqual([op.cancelSent, op.cancelRequestedAt, op.cancelNotSentSince ?? null, op.manualStops ?? 0, op.manualStopAt ?? null],
    [0, null, null, 0, null], '执行中和转人工后的撤单预算均未使用');
  assert.equal(h.store.db.prepare("SELECT COUNT(*) AS n FROM events WHERE job_id = ? AND type = 'cancel-sent'").get(jobId)!.n, 0);
}

test('#128 不可撤委托停止后跨多个周期按原编号核对并记录迟到成交', () => withHarness(async h => {
  useUncancelableLead(h);
  bindAccounts(h.ex);
  const { jobId } = await previewAndConfirm(h, openIntent({ orderType: 'limit', limitPrice: '69.00' }));
  await h.ex.tickJobs();
  const original = h.ex.jobView(jobId).legs[0].operation!;
  assert.ok(original.remoteId);
  h.binance.fillResting(original.clientOrderId, '0.3');
  h.ex.requestStop(jobId, randomUUID(), SESSION);
  await h.ex.tickJobs();
  assert.equal(h.ex.jobView(jobId).status, 'running');

  h.advance(h.ex.budgets.unresolvedGraceMs);
  await h.ex.tickJobs();
  const attention = h.ex.jobView(jobId);
  assert.deepEqual([attention.status, attention.locked], ['attention', true]);
  assert.match(attention.reason ?? '', /不支持撤单/);
  assert.equal(attention.legs[0].filledQuantity, '0.3');

  const queried: (string | null | undefined)[] = [];
  const query = h.binance.query.bind(h.binance);
  h.binance.query = (binding, request, options) => {
    queried.push(options.remoteId);
    return query(binding, request, options);
  };
  h.binance.inject({ operation: 'query', mode: 'not-found', times: 2 });
  const cycles = h.ex.budgets.cancelAttempts + 3;
  for (let i = 0; i < cycles; i++) {
    h.advance(h.ex.budgets.cancelRetryMs);
    await h.ex.tickJobs();
    const view = h.ex.jobView(jobId), op = view.legs[0].operation!;
    assert.deepEqual([view.reason, view.locked, op.state, op.remoteId, op.filledQuantity],
      [attention.reason, true, 'open', original.remoteId, '0.3']);
  }
  assert.deepEqual(queried, Array(cycles).fill(original.remoteId));
  assertNoLeadCancel(h, jobId);

  h.binance.fillResting(original.clientOrderId, '0.7');
  await h.ex.tickJobs();
  const latest = h.ex.jobView(jobId), op = latest.legs[0].operation!;
  assert.deepEqual([latest.status, latest.locked, latest.reason, op.state, op.remoteId, op.filledQuantity],
    ['attention', true, attention.reason, 'filled', original.remoteId, '1']);
  assert.deepEqual([h.binance.calls.place, h.bybit.calls.place], [1, 0]);
}, { budgets: { unresolvedGraceMs: 2_000, cancelAttempts: 3, cancelRetryMs: 1_000 } }));

for (const [scenario, mode, filled, cause] of [
  ['被拒绝', 'reject', '0', /对冲腿被交易所拒绝/],
  ['部分成交达到补发上限', 'partial', '0.2', /对冲腿已有 1 笔未全部成交/],
] as const) test(`#128 对冲${scenario}时保留不可撤首腿和失败原因`, () => withHarness(async h => {
  useUncancelableLead(h);
  bindAccounts(h.ex);
  const { jobId } = await previewAndConfirm(h, openIntent({ orderType: 'limit', limitPrice: '69.00' }));
  await h.ex.tickJobs();
  const original = h.ex.jobView(jobId).legs[0].operation!;
  assert.ok(original.remoteId);
  h.binance.fillResting(original.clientOrderId, '0.6');
  h.bybit.inject({ operation: 'place', mode, filled });
  await h.ex.tickJobs();
  assert.equal(h.bybit.calls.place, 1);
  await h.ex.tickJobs();
  const waiting = h.ex.jobView(jobId);
  assert.equal(waiting.status, 'running');
  assert.match(waiting.reason ?? '', cause);
  assert.match(waiting.reason ?? '', /不支持撤单/);
  assertNoLeadCancel(h, jobId);

  h.advance(h.ex.budgets.unresolvedGraceMs);
  await h.ex.tickJobs();
  const attention = h.ex.jobView(jobId);
  assert.deepEqual([attention.status, attention.locked], ['attention', true]);
  assert.match(attention.reason ?? '', cause);
  assert.match(attention.reason ?? '', /不支持撤单/);
  assert.deepEqual(attention.legs.map(leg => leg.filledQuantity), ['0.6', filled]);

  h.binance.fillResting(original.clientOrderId, '0.4');
  h.advance(h.ex.budgets.cancelRetryMs);
  await h.ex.tickJobs();
  const latest = h.ex.jobView(jobId), lead = latest.legs[0].operation!;
  assert.deepEqual([latest.status, latest.locked, latest.reason, lead.state, lead.remoteId, lead.filledQuantity],
    ['attention', true, attention.reason, 'filled', original.remoteId, '1']);
  assert.deepEqual([h.binance.calls.place, h.bybit.calls.place], [1, 1]);
  assertNoLeadCancel(h, jobId);
}, { budgets: { unresolvedGraceMs: 2_000, cancelRetryMs: 1_000, hedgeAttempts: 1 } }));

test('超过最长执行时间：撤销未成交挂单，任务失败', () => withHarness(async h => {
  bindAccounts(h.ex);
  const { jobId } = await previewAndConfirm(h, openIntent({ orderType: 'limit', limitPrice: '69.00', timeoutMs: 30_000 }));
  await h.ex.tick();
  h.advance(31_000);
  const view = await settle(h, jobId);
  assert.equal(view.status, 'failed');
  assert.equal(view.legs[0].operation?.state, 'canceled');
}));

for (const path of ['首报', '独立查单', '撤单末报'] as const) {
  for (const failure of path === '撤单末报' ? ['委托行'] : ['委托行', '事件']) {
    for (const kind of ['活动零量', '部分成交', '非正常撤单']) {
      test(`收报事务中断只补存待核下限（${path} / ${failure} / ${kind}）`, () => withHarness(async h => {
        bindAccounts(h.ex);
        const { jobId } = await previewAndConfirm(h, openIntent({ orderType: 'limit', limitPrice: '69', timeoutMs: 30_000 }));
        const place = h.binance.place.bind(h.binance);
        let original!: OrderReport;
        let interrupted = 0;
        const t = h.clock.now;
        const newer = (): OrderReport => ({
          ...original, updatedAt: t + 200, terminal: kind === '非正常撤单',
          status: kind === '非正常撤单' ? 'canceled' : kind === '部分成交' ? 'partially-filled' : 'new',
          filledQuantity: kind === '部分成交' ? '0.4' : '0', averagePrice: kind === '部分成交' ? '69' : null,
          ...(kind === '非正常撤单' ? { reasonCode: 'non_ioc' as const } : {}),
        });
        const zero = (updatedAt: number): OrderReport => ({ ...original, status: 'canceled', terminal: true, updatedAt });
        h.binance.place = async (...args) => {
          original = await place(...args);
          return path === '首报' ? newer() : original;
        };
        if (path !== '首报') {
          await h.ex.tick();
          h.advance(31_000);
          h.binance.query = async () => ({ ...original, updatedAt: t + 50 });
          h.binance.cancel = async (_binding, _request, options) => {
            if (path === '撤单末报') return newer();
            return verifyZeroFillCancellation(zero(t + 100), async () => null, options.onCancelEvidence);
          };
          if (path === '独立查单') {
            await h.ex.tick();
            h.binance.query = async () => newer();
          }
        }
        h.store.db.function('fail_receipt_once', () => Number(interrupted++ === 0));
        const trigger = failure === '事件'
          ? `INSERT ON events WHEN NEW.type='${path === '首报' ? 'operation-sent' : 'operation-reconciled'}'`
          : `UPDATE ON operations WHEN (json_extract(NEW.json,'$.cancelEvidence.updatedAt')=${t + 200}
            OR json_extract(NEW.json,'$.reasonCode')='non_ioc')`;
        h.store.db.exec(`CREATE TEMP TRIGGER abort_receipt BEFORE ${trigger} AND fail_receipt_once()
          BEGIN SELECT RAISE(ABORT, '收报事务写入失败'); END`);
        await h.ex.tick();
        assert.ok(interrupted > 0, '确实中断了本次回报写入');
        const row = h.store.db.prepare('SELECT json FROM operations WHERE job_id=? AND leg=0').get(jobId) as { json: string };
        const op = JSON.parse(row.json) as Operation;
        assert.equal(op.remoteId, original.remoteId);
        assert.equal(op.cancelEvidence?.updatedAt, t + 200);
        assert.equal(op.cancelEvidence?.filledQuantity, newer().filledQuantity);
        assert.equal(op.cancelEvidence?.nonIoc, kind === '非正常撤单' ? true : undefined);
        assert.equal(op.filledQuantity, '0', '独立待核证据不作已成交');
        assert.equal(h.bybit.calls.place, 0);
        h.ex.close();
        assert.equal(h.restart().acquire(), true);
        h.binance.query = h.binance.cancel = async () => zero(t + 150);
        await h.ex.tick();
        assert.equal(opState(h, jobId, 0), 'open');
        assert.equal(h.ex.jobView(jobId).locked, true);
        if (kind === '部分成交') {
          h.binance.query = h.binance.cancel = async () => zero(t + 250);
          await h.ex.tick();
          assert.equal(opState(h, jobId, 0), 'open');
          assert.equal(h.bybit.calls.place, 0);
          h.binance.setPosition('BN1001', 'CLUSDT', 'long', '0.4', '69');
          h.binance.query = async () => ({ ...zero(t + 300), filledQuantity: '0.4', averagePrice: '69' });
          assert.equal((await settle(h, jobId)).legs[1].operation?.quantity, '0.4');
          assert.equal(h.bybit.calls.place, 1);
        }
        assert.equal(h.binance.calls.place, 1);
      }));
    }
  }
}

for (const mode of ['撤后活动', '撤前活动', '撤单证据首写中断'] as const) {
  test(`活动回报抬高撤单时标，接管后不得采信中间旧终态（${mode}）`, () => withHarness(async h => {
    bindAccounts(h.ex);
    const { jobId } = await previewAndConfirm(h, openIntent({ orderType: 'limit', limitPrice: '69', timeoutMs: 30_000 }));
    await h.ex.tick();
    h.advance(31_000);
    const t = h.clock.now, query = h.binance.query.bind(h.binance), cancel = h.binance.cancel.bind(h.binance);
    const floor = mode === '撤单证据首写中断' ? t : t + 100;
    let receipt!: OrderReport, interrupted = 0;
    h.binance.query = async (...args) => ({ ...(await query(...args))!, updatedAt: mode === '撤前活动' ? floor : t - 1 });
    h.binance.cancel = async (binding, request, options) => {
      if (receipt) return { ...receipt, updatedAt: floor - 1 };
      receipt = await cancel(binding, request, options);
      if (mode === '撤单证据首写中断') {
        h.store.db.function('fail_once', () => Number(interrupted++ === 0));
        h.store.db.exec(`CREATE TEMP TRIGGER cancel_write_failure BEFORE UPDATE ON operations
          WHEN json_extract(NEW.json,'$.cancelEvidence.updatedAt')=${floor} AND fail_once()
          BEGIN SELECT RAISE(ABORT, '单次写入中断'); END`);
      }
      return verifyZeroFillCancellation(receipt, async () => mode === '撤后活动'
        ? { ...receipt, status: 'new', terminal: false, updatedAt: floor } : null, options.onCancelEvidence);
    };
    await h.ex.tick();
    if (mode === '撤单证据首写中断') assert.ok(interrupted > 0);
    assert.equal(opState(h, jobId, 0), 'open');
    h.ex.close();
    assert.equal(h.restart().acquire(), true);
    h.binance.query = async () => ({ ...receipt, updatedAt: floor - 1 });
    await h.ex.tick();
    assert.equal(opState(h, jobId, 0), 'open');
    assert.equal(h.ex.jobView(jobId).locked, true);
    h.binance.query = async () => ({ ...receipt, updatedAt: floor + 1 });
    assert.equal((await settle(h, jobId)).legs[0].operation?.state, 'canceled');
    assert.deepEqual([h.binance.calls.place, h.bybit.calls.place], [1, 0]);
  }));
}

for (const staleFill of ['0', '0.4', '0.3']) {
  test(`撤单跨接管保留交易所时标和过时正量 ${staleFill}，新终态仅按实量补对冲`, () => withHarness(async h => {
    bindAccounts(h.ex);
    const { jobId } = await previewAndConfirm(h, openIntent({ orderType: 'limit', limitPrice: '69', timeoutMs: 30_000 }));
    await h.ex.tick();
    const cancel = h.binance.cancel.bind(h.binance);
    let receipt!: OrderReport;
    let interrupted = 0;
    if (staleFill === '0.3') {
      h.store.db.function('fail_floor_once', () => Number(interrupted++ === 0));
      h.store.db.exec(`CREATE TEMP TRIGGER floor_failure BEFORE UPDATE ON operations
        WHEN json_extract(NEW.json,'$.cancelEvidence.filledQuantity')='0.3' AND fail_floor_once()
        BEGIN SELECT RAISE(ABORT, '成交下限写入中断'); END`);
    }
    h.binance.cancel = async (binding, request, options) => {
      if (receipt) return { ...receipt, updatedAt: receipt.updatedAt - 1 };
      receipt = await cancel(binding, request, options);
      return verifyZeroFillCancellation(receipt, async () => ({ ...receipt, updatedAt: receipt.updatedAt - 1,
        filledQuantity: staleFill, averagePrice: staleFill === '0' ? null : '69' }), options.onCancelEvidence);
    };
    h.advance(31_000);
    await h.ex.tick();
    if (staleFill === '0.3') assert.ok(interrupted > 0);
    assert.equal(opState(h, jobId, 0), 'open');
    h.binance.query = async () => ({ ...receipt, updatedAt: receipt.updatedAt - 1 });
    h.ex.close();
    assert.equal(h.restart().acquire(), true);
    await h.ex.tick();
    assert.equal(opState(h, jobId, 0), 'open', '旧零终态不能释放原单');
    if (staleFill !== '0') {
      h.binance.query = async () => ({ ...receipt, updatedAt: receipt.updatedAt + 1 });
      await h.ex.tick();
      assert.equal(opState(h, jobId, 0), 'open', '新时标也不能抹掉已观察到的正量');
    }
    assert.equal(h.ex.jobView(jobId).locked, true);
    assert.equal(h.bybit.calls.place, 0);
    h.binance.setPosition('BN1001', 'CLUSDT', 'long', '0.4', '69');
    h.binance.query = async () => ({ ...receipt, updatedAt: receipt.updatedAt + 2, filledQuantity: '0.4', averagePrice: '69' });
    const job = await settle(h, jobId);
    assert.equal(job.status, 'completed', JSON.stringify([job.reason, job.legs.map(l => l.operation), job.events.slice(-2)]));
    assert.equal(job.legs[1].operation?.quantity, '0.4');
    assert.deepEqual([h.binance.calls.place, h.bybit.calls.place], [1, 1]);
  }));
}

test('撤单结果不明：发送前计数，最多尝试上限次数且按间隔重试', () => withHarness(async h => {
  bindAccounts(h.ex);
  const { jobId } = await previewAndConfirm(h, openIntent({ orderType: 'limit', limitPrice: '69.00' }));
  await h.ex.tick();
  h.binance.inject({ operation: 'cancel', mode: 'not-sent' });
  h.binance.inject({ operation: 'cancel', mode: 'lost-request', times: 20 });
  h.ex.requestStop(jobId, randomUUID(), SESSION);
  await h.ex.tick();
  await h.ex.tick();
  assert.equal(h.binance.calls.cancel, 1, '同一间隔内不重复撤单');
  for (let i = 0; i < 10; i++) { h.advance(10_000); await h.ex.tick(); }
  assert.equal(h.binance.calls.cancel, 6, '本地未发送的一次不计入上限');
  assert.equal(h.binance.arrived.cancel, 0);
  const view = h.ex.jobView(jobId);
  assert.equal(view.status, 'attention');
  assert.match(view.reason ?? '', /撤单 5 次仍未确认/);
  assert.equal(view.locked, true);
  // attention still reconciles: a later fill of the resting order becomes visible.
  h.binance.fillResting(view.legs[0].operation!.clientOrderId, '1');
  await h.ex.tick();
  assert.equal(opState(h, jobId, 0), 'filled');
  assert.equal(h.binance.calls.cancel, 6);
  assert.equal(h.bybit.calls.place, 0);
}));

test('C06 接管后立即撤销剩余挂单，不等最长执行时间', () => withHarness(async h => {
  bindAccounts(h.ex);
  const { jobId } = await previewAndConfirm(h, openIntent({ orderType: 'limit', limitPrice: '69.00', timeoutMs: 600_000 }));
  await h.ex.tick();
  assert.equal(opState(h, jobId, 0), 'open');
  h.clock.now += 61_000;
  h.restart();
  assert.equal(h.ex.acquire(), true);
  const view = await settle(h, jobId);
  assert.equal(view.legs[0].operation?.state, 'canceled');
  assert.equal(view.status, 'failed');
  assert.equal(h.binance.arrived.cancel, 1);
  assert.equal(h.bybit.calls.place, 0);
}));

test('C06 正常关闭交还租约：新实例无需等待过期即可接管，旧实例不再写入', () => withHarness(async h => {
  bindAccounts(h.ex);
  const old = h.ex;
  old.close();
  assert.equal(old.retired, true);
  h.restart();
  assert.equal(h.ex.acquire(), true);
  assert.throws(() => old.registerAccount({ venue: 'binance', environment: 'simulated', accountId: 'BN1001', accountMode: 'standard', credentialVersion: 5 }), code('writer_lost'));
}));

test('C06 发送前盘口过期：不发送并结束任务；账户读取暂时失败：保留任务稍后再试', () => withHarness(async h => {
  bindAccounts(h.ex);
  const first = await previewAndConfirm(h);
  tradingFaults.ageBook(h);
  const failed = await settle(h, first.jobId);
  assert.equal(failed.status, 'failed');
  assert.match(failed.reason ?? '', /盘口已过期/);
  h.bybit.setBook('CLUSDT', { ageMs: 0 });

  const incomplete = await previewAndConfirm(h);
  h.binance.setBook('CLUSDT', { complete: false });
  assert.equal((await settle(h, incomplete.jobId)).status, 'failed');
  h.binance.setBook('CLUSDT', { complete: true });

  const second = await previewAndConfirm(h);
  h.binance.inject({ operation: 'account', mode: 'read-fail' });
  await h.ex.tick();
  const waiting = h.ex.jobView(second.jobId);
  assert.equal(waiting.status, 'accepted');
  assert.match(waiting.reason ?? '', /读取失败/);
  assert.equal((await settle(h, second.jobId)).status, 'completed');
  assert.equal(h.binance.calls.place, 1);
}));

test('平仓：只减仓，平掉已开双腿', () => withHarness(async h => {
  bindAccounts(h.ex);
  await settle(h, (await previewAndConfirm(h)).jobId);
  const view = await settle(h, (await previewAndConfirm(h, openIntent({ action: 'close' }))).jobId);
  assert.equal(view.status, 'completed');
  assert.equal(h.binance.position('BN1001', 'CLUSDT', 'long'), '0');
  assert.equal(h.bybit.position('BY2002', 'CLUSDT', 'short'), '0');
}));

test('#6 撤单连续未发送：超时后任务转需人工处理，不再永久抵消计数', () => withHarness(async h => {
  bindAccounts(h.ex);
  const { jobId } = await previewAndConfirm(h, openIntent({ orderType: 'limit', limitPrice: '69.00' }));
  await h.ex.tick();
  assert.equal(opState(h, jobId, 0), 'open');
  h.binance.inject({ operation: 'cancel', mode: 'not-sent', times: 50 });
  h.ex.requestStop(jobId, randomUUID(), SESSION);
  for (let i = 0; i < 8; i++) { await h.ex.tick(); h.advance(1_000); }
  const view = h.ex.jobView(jobId);
  assert.equal(view.status, 'attention');
  assert.match(view.reason ?? '', /撤单连续未能发送/);
  assert.equal(opState(h, jobId, 0), 'open');
}, { budgets: { cancelAttempts: 3, cancelRetryMs: 1_000, unresolvedGraceMs: 2_000 } }));

test('#7 未认领 attention 任务下的普通挂单从 unknown 核对为 open 后自动撤单，已认领则不再自动撤单', () => withHarness(async h => {
  bindAccounts(h.ex);
  // Unacknowledged attention job: unknown -> open must auto-cancel.
  const first = await previewAndConfirm(h, openIntent({ orderType: 'limit', limitPrice: '69.00' }));
  h.binance.inject({ operation: 'place', mode: 'lost-response' });
  h.binance.inject({ operation: 'query', mode: 'read-fail', times: 9 });
  for (let i = 0; i < 9 && h.ex.jobView(first.jobId).status !== 'attention'; i++) { await h.ex.tick(); h.advance(1_000); }
  assert.equal(h.ex.jobView(first.jobId).status, 'attention');
  assert.equal(opState(h, first.jobId, 0), 'unknown');
  for (let i = 0; i < 6 && opState(h, first.jobId, 0) !== 'canceled'; i++) { await h.ex.tick(); h.advance(500); }
  assert.equal(opState(h, first.jobId, 0), 'canceled');
  h.ex.acknowledge(first.jobId, randomUUID(), SESSION);

  // A person takes over while the read that would allow automatic withdrawal is in flight.
  const second = await previewAndConfirm(h, openIntent({ orderType: 'limit', limitPrice: '69.00' }));
  h.binance.inject({ operation: 'place', mode: 'lost-response' });
  h.binance.inject({ operation: 'query', mode: 'read-fail', times: 9 });
  for (let i = 0; i < 9 && h.ex.jobView(second.jobId).status !== 'attention'; i++) { await h.ex.tick(); h.advance(1_000); }
  const attention = h.ex.jobView(second.jobId);
  assert.deepEqual([attention.status, attention.locked], ['attention', true]);
  const clientOrderId = attention.legs[0].operation!.clientOrderId;
  let handedOff = false;
  const query = h.binance.query.bind(h.binance);
  h.binance.query = async (binding, request, options) => {
    const report = await query(binding, request, options);
    if (report?.clientOrderId === clientOrderId && report.status === 'new' && !handedOff) {
      h.ex.acknowledge(second.jobId, randomUUID(), SESSION);
      handedOff = true;
    }
    return report;
  };
  const cancelsBefore = h.binance.calls.cancel;
  for (let i = 0; i < 6; i++) { await h.ex.tick(); h.advance(500); }
  const acknowledged = h.ex.jobView(second.jobId);
  assert.deepEqual([handedOff, acknowledged.locked, acknowledged.legs[0].operation?.state], [true, false, 'open']);
  assert.equal(acknowledged.legs[0].operation?.remoteId, h.binance.orders.get(clientOrderId)?.remoteId);
  assert.equal(h.binance.calls.cancel, cancelsBefore);
  assert.equal(acknowledged.events.some(event => event.type === 'cancel-sent'), false);
}, { budgets: { createObserveMs: 1_000, createArrivalMarginMs: 1_000, absentSpacingMs: 500, unresolvedGraceMs: 1_000, cancelRetryMs: 1_000, cancelAttempts: 3 } }));

test('#8 停服排水：stopSending 拒绝新确认与四腿确认，且停发新首腿但保留已成交首腿的对冲发送', () => withHarness(async h => {
  bindAccounts(h.ex);
  const bzIntent = {
    market: 'oil', preset: 'cross-exchange', symbol: 'BZUSDT', action: 'open', timeoutMs: 60_000,
    legs: [
      { venue: 'binance', side: 'long', orderType: 'market', quantity: '1' },
      { venue: 'bybit', side: 'short', orderType: 'market', quantity: '1' },
    ],
  };
  // Previews must be created before any confirm acquires symbol locks.
  const preview = await h.ex.preview(openIntent(), SESSION);
  const fourPreview = await h.ex.previewFourLeg({
    market: 'oil', preset: 'four-leg', action: 'open', timeoutMs: 60_000,
    legs: [
      { venue: 'binance', symbol: 'BZUSDT', side: 'short', orderType: 'market', barrels: '1' },
      { venue: 'binance', symbol: 'CLUSDT', side: 'long', orderType: 'market', barrels: '1' },
      { venue: 'bybit', symbol: 'BZUSDT', side: 'long', orderType: 'market', barrels: '1' },
      { venue: 'bybit', symbol: 'CLUSDT', side: 'short', orderType: 'market', barrels: '1' },
    ],
  }, SESSION);
  const hedgedLead = await previewAndConfirm(h, openIntent());
  const acceptedLead = await previewAndConfirm(h, bzIntent);
  // Let only hedgedLead place leg 0 and keep it before hedge, then enable draining.
  const origPlace = h.binance.place.bind(h.binance);
  let places = 0;
  h.binance.place = (async (...args: Parameters<typeof origPlace>) => {
    const result = await origPlace(...args);
    if (++places === 1) h.ex.stopSending();
    return result;
  }) as typeof origPlace;
  await h.ex.tick();
  assert.throws(() => h.ex.confirm({ previewId: preview.id, requestId: randomUUID(), confirmLive: true }, SESSION), (error: unknown) => code('shutting_down')(error) && error instanceof ContractError && error.status === 503);
  assert.throws(() => h.ex.confirmFourLeg({ previewId: fourPreview.id, requestId: randomUUID(), confirmLive: true }, SESSION), (error: unknown) => code('shutting_down')(error) && error instanceof ContractError && error.status === 503);
  assert.equal(opState(h, acceptedLead.jobId, 0), 'not-sent');
  assert.equal((await settle(h, hedgedLead.jobId)).status, 'completed', '已成交首腿在 draining 下仍允许发出对冲腿');
}));

test('P1-1 连接器移除后：已成交首腿可继续补发对冲完成；unknown/open 首腿在宽限后安全转 attention 不抛 venue_unavailable', () => withHarness(async h => {
  bindAccounts(h.ex);

  // 1) 首腿已成交，重启执行器仅保留对冲所连接器（移除 binance）：progress() 不抛 venue_unavailable，安全转 attention
  const first = await previewAndConfirm(h);
  // 首腿成交后当轮 tick 只发首腿，下一轮才补发对冲腿
  await h.ex.tick();
  assert.equal(opState(h, first.jobId, 0), 'filled');
  assert.equal(opState(h, first.jobId, 1), null);
  h.ex.close();
  const bybitOnly1 = createExecutor({ store: h.store, connectors: [h.bybit], now: () => h.clock.now, budgets: h.ex.budgets });
  try {
    assert.equal(bybitOnly1.acquire(), true);
    const att1 = await settle({ ...h, ex: bybitOnly1 } as Harness, first.jobId);
    assert.equal(att1.status, 'attention', att1.reason ?? '');
    assert.match(att1.reason ?? '', /Binance 连接器不可用/);
    await bybitOnly1.acknowledge(first.jobId, randomUUID(), SESSION);
  } finally { bybitOnly1.close(); }

  // 2) 首腿为 unknown 且移除 binance 连接器：不抛 venue_unavailable，超过观察窗+宽限后转 attention
  h.restart();
  assert.equal(h.ex.acquire(), true);
  const second = await previewAndConfirm(h);
  h.binance.inject({ operation: 'place', mode: 'lost-response' });
  await h.ex.tick();
  assert.equal(opState(h, second.jobId, 0), 'unknown');
  h.ex.close();
  const bybitOnly2 = createExecutor({ store: h.store, connectors: [h.bybit], now: () => h.clock.now, budgets: h.ex.budgets });
  try {
    assert.equal(bybitOnly2.acquire(), true);
    await bybitOnly2.tickJobs();
    assert.equal(bybitOnly2.jobView(second.jobId).status, 'running');
    h.clock.now += 25_000;
    assert.equal(bybitOnly2.acquire(), true);
    await bybitOnly2.tickJobs();
    const att = bybitOnly2.jobView(second.jobId);
    assert.equal(att.status, 'attention');
    assert.equal(att.locked, true);
  } finally { bybitOnly2.close(); }

  // 3) 首腿为 open 挂单且移除 binance 连接器：不抛 venue_unavailable，超过 unresolvedGraceMs 后转 attention
  h.restart();
  assert.equal(h.ex.acquire(), true);
  await h.ex.acknowledge(second.jobId, randomUUID(), SESSION);
  const third = await previewAndConfirm(h, openIntent({ orderType: 'limit', limitPrice: '69.00', timeoutMs: 600_000 }));
  await h.ex.tick();
  assert.equal(opState(h, third.jobId, 0), 'open');
  h.ex.close();
  const bybitOnly3 = createExecutor({ store: h.store, connectors: [h.bybit], now: () => h.clock.now, budgets: h.ex.budgets });
  try {
    assert.equal(bybitOnly3.acquire(), true);
    await bybitOnly3.tickJobs();
    assert.equal(bybitOnly3.jobView(third.jobId).status, 'running');
    h.clock.now += h.ex.budgets.unresolvedGraceMs + 1_000;
    await bybitOnly3.tickJobs();
    const att3 = bybitOnly3.jobView(third.jobId);
    assert.equal(att3.status, 'attention');
    assert.match(att3.reason ?? '', /连接器不可用/);
  } finally { bybitOnly3.close(); }
}, { budgets: { createObserveMs: 1_000, createArrivalMarginMs: 1_000, unresolvedGraceMs: 2_000 } }));

test('P1-2 市价首腿零成交带 reasonCode=non_ioc 撤单时不得归为 lead_unfilled', () => withHarness(async h => {
  bindAccounts(h.ex);
  const { jobId } = await previewAndConfirm(h);
  const origPlace = h.binance.place.bind(h.binance);
  h.binance.place = async (binding, request, options) => {
    const rep = await origPlace(binding, request, options);
    return { ...rep, status: 'canceled', terminal: true, filledQuantity: '0', averagePrice: null, reasonCode: 'non_ioc' };
  };
  const view = await settle(h, jobId);
  assert.equal(view.status, 'failed');
  assert.notEqual(view.endCode, 'lead_unfilled');
}));

test('P1-1 人工接管后禁止按平仓持仓将 unknown 篡改为 not-created，且后台复核 3 次有界收敛并放行 DONE_JOB 清理', () => withHarness(async h => {
  bindAccounts(h.ex);
  const { jobId } = await previewAndConfirm(h);
  // 首腿发出后回执丢失（交易所实际已成交），持续查无进入 attention
  h.binance.inject({ operation: 'place', mode: 'lost-response' });
  h.binance.inject({ operation: 'query', mode: 'not-found', times: 100 });
  for (let i = 0; i < 20 && h.ex.jobView(jobId).status !== 'attention'; i++) {
    await h.ex.tickJobs();
    h.advance(1_000);
  }
  const att = h.ex.jobView(jobId);
  assert.deepEqual([att.status, att.locked, opState(h, jobId, 0)], ['attention', true, 'unknown']);
  assert.equal(h.binance.position('BN1001', 'CLUSDT', 'long'), '1');

  // 人工接管释放合约锁，并模拟操作员在交易所手动平回基线 0
  h.ex.acknowledge(jobId, randomUUID(), SESSION);
  assert.equal(h.ex.jobView(jobId).locked, false);
  h.binance.setPosition('BN1001', 'CLUSDT', 'long', '0');

  // 越过请求有效窗，连续多轮 tickJobs：绝不能反推为 not-created，且最多查单 3 次后停止后台轮询，不触发账户反推读取
  h.advance(10_000);
  const queriesBefore = h.binance.calls.query;
  const accountsBefore = h.binance.calls.account;
  for (let i = 0; i < 10; i++) {
    await h.ex.tickJobs();
    h.advance(5_000);
  }
  assert.equal(opState(h, jobId, 0), 'unknown', '已人工接管的 unknown 绝不能被持仓归零反推为 not-created');
  assert.equal(h.binance.calls.account, accountsBefore, '已人工接管后不再调用 readAccount 反推无痕迹');
  assert.equal(h.binance.calls.query - queriesBefore, 3, '已人工接管后最多有界复核 3 次即收敛');
  const row = JSON.parse((h.store.db.prepare('SELECT json FROM operations WHERE job_id = ? AND leg = 0').get(jobId) as { json: string }).json) as Operation;
  assert.ok(row.ackSettledAt != null, '有界收敛后应写入 ackSettledAt');

  // 超过历史保留期后，已收敛任务允许 DONE_JOB 清理，不再永久阻塞历史回收
  h.advance(h.ex.budgets.historyRetentionMs + 1_000);
  const pruned = h.ex.prune();
  assert.ok(pruned.events > 0 && pruned.commands > 0, '已收敛的人工接管任务应可被 prune 回收');
  assert.equal(h.ex.confirmedJobStops([]), null);
  const first = h.ex.handoffs().items[0]!;
  assert.ok(first.review);
  const input = { jobId, review: first.review, requestId: randomUUID() };
  const sends = [h.binance.calls.place, h.binance.calls.cancel, h.bybit.calls.place];
  await Promise.all([h.ex.reviewHandoff(input, SESSION), h.ex.reviewHandoff(input, SESSION)]);
  assert.equal(h.binance.calls.query - queriesBefore, 4);
  assert.equal(h.ex.handoffs().items[0]?.lastReview?.count, 1);
  await assert.rejects(h.ex.reviewHandoff(input, 'other'), { code: 'request_reused' });
  await assert.rejects(h.ex.reviewHandoff({ ...input, requestId: randomUUID() }, SESSION), { code: 'handoff_changed' });
  assert.equal(h.ex.confirmedJobStops([]), null);
  h.clock.now += 61_000;
  assert.equal(h.restart().acquire(), true);
  h.ex.prune();
  h.binance.clearFaults();
  await h.ex.tickJobs();
  const retry = h.ex.handoffs().items[0]!;
  assert.equal(retry.lastReview?.requestId, input.requestId);
  assert.equal(h.binance.calls.query - queriesBefore, 4);
  const second = { jobId, review: retry.review, requestId: randomUUID() };
  const bind = (accountId: string) => h.ex.registerAccount({ venue: 'binance', environment: 'simulated',
    accountId, accountMode: 'standard', credentialVersion: 2 });
  bind('BN3003');
  await assert.rejects(h.ex.reviewHandoff(second, SESSION), { code: 'binding_changed' });
  assert.equal(h.ex.confirmedJobStops([]), null);
  assert.equal(h.binance.calls.query - queriesBefore, 4);
  bind('BN1001');
  h.store.db.exec("CREATE TEMP TRIGGER abort_review BEFORE INSERT ON events WHEN NEW.type='operation-reconciled' BEGIN SELECT RAISE(ABORT, '核对写入中断'); END");
  await assert.rejects(h.ex.reviewHandoff(second, SESSION), /核对写入中断/);
  h.store.db.exec("DROP TRIGGER abort_review");
  assert.equal(h.binance.calls.query - queriesBefore, 5);
  assert.equal(h.ex.confirmedJobStops([]), null);
  assert.equal(h.ex.handoffs().items[0]!.filled, '0');
  h.ex.close();
  assert.equal(h.restart().acquire(), true);
  const query = h.binance.query.bind(h.binance);
  h.binance.query = async (...args) => {
    const found = await query(...args);
    assert.ok(found);
    return { ...found, filledQuantity: '0', averagePrice: null, status: 'canceled', terminal: true };
  };
  const again = () => ({ jobId, review: h.ex.handoffs().items[0]!.review, requestId: randomUUID() });
  await h.ex.reviewHandoff(again(), SESSION);
  assert.equal(h.ex.confirmedJobStops([]), null);
  assert.match(h.ex.handoffs().items[0]!.message, /成交下限 1/);
  h.store.db.exec("CREATE TEMP TRIGGER abort_review_floor BEFORE UPDATE ON operations WHEN json_extract(OLD.json,'$.handoffReading') IS NOT NULL BEGIN SELECT RAISE(ABORT, '独立留证中断'); END");
  await assert.rejects(h.ex.reviewHandoff(again(), SESSION), /独立留证中断/);
  h.store.db.exec("DROP TRIGGER abort_review_floor");
  h.ex.close();
  assert.equal(h.restart().acquire(), true);
  await h.ex.reviewHandoff(again(), SESSION);
  assert.match(h.ex.handoffs().items[0]!.message, /成交下限 1/);
  assert.ok(h.ex.jobView(jobId).events.some(item => item.type === 'handoff-evidence'));
  assert.equal(h.ex.confirmedJobStops([]), null);
  h.binance.query = query;
  const final = again();
  await Promise.all([h.ex.reviewHandoff(final, SESSION), h.ex.reviewHandoff(final, SESSION)]);
  assert.equal(h.binance.calls.query - queriesBefore, 9);
  assert.equal(opState(h, jobId, 0), 'filled');
  assert.equal(h.ex.jobView(jobId).legs[0].filledQuantity, '1');
  assert.equal(h.ex.handoffs().items.length, 0);
  assert.equal(h.ex.confirmedJobStops([]), 0);
  assert.deepEqual([h.binance.calls.place, h.binance.calls.cancel, h.bybit.calls.place], sends);
  assert.equal(h.ex.jobView(jobId).locked, false);
  assert.ok(h.ex.jobView(jobId).events.some(item => item.type === 'handoff-reviewed'));
}, { budgets: { createObserveMs: 1_000, createArrivalMarginMs: 1_000, absentSpacingMs: 500, absentChecks: 2, unresolvedGraceMs: 1_000, historyRetentionMs: 60_000 } }));

test('P2-1 attention 自动撤单遇间歇 not-sent 回退 manualStops，网络恢复后仍能撤单完成', () => withHarness(async h => {
  bindAccounts(h.ex);
  const { jobId } = await previewAndConfirm(h, openIntent({ orderType: 'limit', limitPrice: '69.00' }));
  h.binance.inject({ operation: 'place', mode: 'lost-response' });
  h.binance.inject({ operation: 'query', mode: 'read-fail', times: 10 });
  for (let i = 0; i < 12 && h.ex.jobView(jobId).status !== 'attention'; i++) {
    await h.ex.tickJobs();
    h.advance(1_000);
  }
  assert.equal(h.ex.jobView(jobId).status, 'attention');
  h.binance.clearFaults();
  // 连续 2 次 not-sent -> 1 次实际进入传输的 lost-request -> 再次 2 次 not-sent -> 最终成功撤单
  // 若 not-sent 不回退 manualStops，在 cancelAttempts=3 下第 4 次就耗尽并永久停撤
  h.binance.inject({ operation: 'cancel', mode: 'not-sent', times: 2 });
  h.binance.inject({ operation: 'cancel', mode: 'lost-request', times: 1 });
  h.binance.inject({ operation: 'cancel', mode: 'not-sent', times: 2 });
  for (let i = 0; i < 10 && opState(h, jobId, 0) !== 'canceled'; i++) {
    await h.ex.tickJobs();
    h.advance(1_000);
  }
  assert.equal(opState(h, jobId, 0), 'canceled', '间歇 not-sent 不应耗尽 manualStops 导致永久停撤');
}, { budgets: { createObserveMs: 1_000, createArrivalMarginMs: 1_000, unresolvedGraceMs: 1_000, cancelAttempts: 3, cancelRetryMs: 500 } }));

test('P2-3 releaseExternalQuota 与 lifecycle 回调延后至 store.tx COMMIT 之后，事务回滚绝不提前触发', () => withHarness(async h => {
  let released = 0;
  let accountChanged = 0;
  const finalized: string[] = [];
  h.ex.close();
  const hynixRebalance = createHynixExecution({ environment: 'simulated' }, {}).rebalance!;
  const core = createExecutorCore({
    store: h.store,
    connectors: [h.binance, h.bybit],
    now: () => h.clock.now,
    budgets: h.ex.budgets,
    checkExternalConflict: request => request.stage === 'confirm' ? () => { released += 1; } : undefined,
  }, {
    pairs: { oil: oilExecution.pair, hynix: oilExecution.pair, native: oilExecution.pair, goldoil: oilExecution.pair },
    rebalance: hynixRebalance.policy,
    requireRebalanceAuthority: hynixRebalance.requireAuthority,
    records: legacyPairRecords,
  }, {
    accountChanged() { accountChanged += 1; },
    jobFinalized(job) { finalized.push(`${job.id}:${job.status}`); },
    sendingStopped() {},
    close() {},
  }, () => ({ api: {}, recover() {}, retainedCommandKinds: [], prune: () => ({}), close() {} }));
  try {
    assert.equal(core.executor.acquire(), true);
    for (const binding of SIM_BINDINGS) core.executor.registerAccount(binding);
    const preview = await core.executor.preview(openIntent(), SESSION);
    const { job: { id: jobId } } = core.executor.confirm({ previewId: preview.id, requestId: randomUUID(), confirmLive: true }, SESSION);
    assert.equal(released, 0);
    // 首腿挂单转 attention（保留锁与外部额度）
    h.binance.inject({ operation: 'place', mode: 'lost-response' });
    h.binance.inject({ operation: 'query', mode: 'read-fail', times: 10 });
    for (let i = 0; i < 12 && core.executor.jobView(jobId).status !== 'attention'; i++) {
      await core.executor.tickJobs();
      h.advance(1_000);
    }
    assert.equal(core.executor.jobView(jobId).status, 'attention');
    assert.equal(released, 0);
    const finalizedBefore = finalized.length;
    const accountChangedBefore = accountChanged;

    // 模拟 acknowledge 事务在操作体完成后、提交前失败回滚：外部额度与 jobFinalized 均不得触发
    const origTx = h.store.tx;
    h.store.tx = op => origTx(() => { op(); throw new Error('模拟 COMMIT 失败'); });
    try {
      assert.throws(() => core.executor.acknowledge(jobId, randomUUID(), SESSION), /模拟 COMMIT 失败/);
    } finally {
      h.store.tx = origTx;
    }
    assert.equal(released, 0, '事务回滚时绝不能提前释放 L205 外部额度');
    assert.equal(finalized.length, finalizedBefore, '事务回滚时绝不能提前派发 jobFinalized');
    assert.equal(core.executor.jobView(jobId).locked, true);

    // 正常提交 acknowledge 后释放一次额度并派发 jobFinalized
    core.executor.acknowledge(jobId, randomUUID(), SESSION);
    assert.equal(released, 1);
    assert.equal(finalized.length, finalizedBefore + 1);

    // 解锁后模拟 registerAccount 事务回滚：accountChanged 不得提前触发，正常提交后才触发
    h.store.tx = op => origTx(() => { op(); throw new Error('模拟 COMMIT 失败'); });
    try {
      assert.throws(() => core.executor.registerAccount({ ...SIM_BINDINGS[0], credentialVersion: SIM_BINDINGS[0].credentialVersion + 1 }), /模拟 COMMIT 失败/);
    } finally {
      h.store.tx = origTx;
    }
    assert.equal(accountChanged, accountChangedBefore, '事务回滚时绝不能提前派发 accountChanged');
    core.executor.registerAccount({ ...SIM_BINDINGS[0], credentialVersion: SIM_BINDINGS[0].credentialVersion + 1 });
    assert.equal(accountChanged, accountChangedBefore + 1);
  } finally {
    core.executor.close();
  }
}, { budgets: { createObserveMs: 1_000, createArrivalMarginMs: 1_000, unresolvedGraceMs: 1_000 } }));

test('P2-5 callVenue 超时时即使连接器同步监听 abort 抛 not-sent 仍必须按 uncertain 处理', () => withHarness(async h => {
  bindAccounts(h.ex);
  const { jobId } = await previewAndConfirm(h);
  h.binance.place = (_binding, _request, options) => new Promise((_resolve, reject) => {
    options.beforeSend();
    options.signal.addEventListener('abort', () => reject(new VenueError('not-sent', 'sync abort as not-sent')), { once: true });
  });
  await h.ex.tickJobs();
  assert.equal(opState(h, jobId, 0), 'unknown', '超时必须先按 uncertain 落盘 unknown，不得被同步 abort 监听器的 not-sent 抢占');
}, { budgets: { callTimeoutMs: 25 } }));

test('R3 #88 P3-1: localPost 回调异常相互隔离，write() 仍释放外部配额且 acquire() 仍更新 lastLease', () => withHarness(async h => {
  let released = 0;
  let throwInJobFinalized = true;
  h.ex.close();
  const hynixRebalance = createHynixExecution({ environment: 'simulated' }, {}).rebalance!;
  const core1 = createExecutorCore({
    store: h.store,
    connectors: [h.binance, h.bybit],
    now: () => h.clock.now,
    budgets: h.ex.budgets,
    checkExternalConflict: request => request.stage === 'confirm' ? () => { released += 1; } : undefined,
  }, {
    pairs: { oil: oilExecution.pair, hynix: oilExecution.pair, native: oilExecution.pair, goldoil: oilExecution.pair },
    rebalance: hynixRebalance.policy,
    requireRebalanceAuthority: hynixRebalance.requireAuthority,
    records: legacyPairRecords,
  }, {
    accountChanged() {},
    jobFinalized() {
      if (throwInJobFinalized) throw new Error('模拟监听回调异常');
    },
    sendingStopped() {},
    close() {},
  }, () => ({ api: {}, recover() {}, retainedCommandKinds: [], prune: () => ({}), close() {} }));
  try {
    assert.equal(core1.executor.acquire(), true);
    for (const binding of SIM_BINDINGS) core1.executor.registerAccount(binding);
    const preview = await core1.executor.preview(openIntent(), SESSION);
    const { job: { id: jobId } } = core1.executor.confirm({ previewId: preview.id, requestId: randomUUID(), confirmLive: true }, SESSION);
    h.binance.inject({ operation: 'place', mode: 'lost-response' });
    h.binance.inject({ operation: 'query', mode: 'read-fail', times: 10 });
    for (let i = 0; i < 12 && core1.executor.jobView(jobId).status !== 'attention'; i++) {
      await core1.executor.tickJobs();
      h.advance(1_000);
    }
    assert.equal(core1.executor.jobView(jobId).status, 'attention');
    // 1) write() 事务提交后 jobFinalized 抛异常，不得跳过同批 releaseExternalQuota
    assert.doesNotThrow(() => core1.executor.acknowledge(jobId, randomUUID(), SESSION));
    assert.equal(released, 1, 'jobFinalized 异常不得阻断同批 releaseExternalQuota 释放');

    // 2) 创建一笔 prepared 挂单任务并直接停掉旧实例，模拟新实例 acquire() 接管恢复触发 jobFinalized 异常：
    //    新实例仍须正常完成 lastLease = lease 并返回 true，且后续写入正常。
    const preview2 = await core1.executor.preview(openIntent(), SESSION);
    core1.executor.confirm({ previewId: preview2.id, requestId: randomUUID(), confirmLive: true }, SESSION);
  } finally {
    core1.executor.close();
  }

  // 让原租约过期后由 core2 接管，并在 recoverAfterTakeover 终结 prepared 任务时令 jobFinalized 抛异常
  h.advance(h.ex.budgets.leaseTtlMs + 5_000);
  let jobFinalizedCalls = 0;
  const core2 = createExecutorCore({
    store: h.store,
    connectors: [h.binance, h.bybit],
    now: () => h.clock.now,
    budgets: h.ex.budgets,
  }, {
    pairs: { oil: oilExecution.pair, hynix: oilExecution.pair, native: oilExecution.pair, goldoil: oilExecution.pair },
    rebalance: hynixRebalance.policy,
    requireRebalanceAuthority: hynixRebalance.requireAuthority,
    records: legacyPairRecords,
  }, {
    accountChanged() {},
    jobFinalized() {
      jobFinalizedCalls += 1;
      throw new Error('接管恢复 jobFinalized 异常');
    },
    sendingStopped() {},
    close() {},
  }, () => ({ api: {}, recover() {}, retainedCommandKinds: [], prune: () => ({}), close() {} }));
  try {
    assert.equal(core2.executor.acquire(), true, 'acquire() 即使 localPost 抛错仍须完成 lastLease 更新并返回 true');
    assert.ok(jobFinalizedCalls >= 1, '接管恢复应触发 jobFinalized');
    // 随后让另一个写者抢走租约并检查 leaseLossDetail：能打印首次获租时间说明 lastLease 已正确落盘
    h.store.db.prepare('UPDATE writer SET owner = ?, generation = generation + 1 WHERE id = 1').run('other-owner');
    assert.equal(core2.executor.acquire(), false);
    assert.doesNotMatch(core2.executor.leaseLossDetail ?? '', /上次成功续租 无成功记录/);
  } finally {
    core2.executor.close();
  }
}, { budgets: { createObserveMs: 1_000, createArrivalMarginMs: 1_000, unresolvedGraceMs: 1_000 } }));

test('recentJobStatuses 与 recentJobs：超上限仍保留持锁 attention，确认后返回 acknowledgedAt，策略未决标为 strategyPending', () => withHarness(async h => {
  bindAccounts(h.ex);
  // 1) 在 CLUSDT 跨所原油任务制造未确认 attention（持锁）
  h.bybit.inject({ operation: 'place', mode: 'reject' });
  const { jobId: attnId } = await previewAndConfirm(h);
  const attn = await settle(h, attnId);
  assert.equal(attn.status, 'attention');
  assert.equal(attn.locked, true);
  assert.equal(attn.acknowledgedAt, null);

  // 2) 在 BZUSDT 上连续完成 2 笔较新的原油任务，把 CLUSDT 的 attention 挤出 limit=1 的近期窗口
  const bzIntent = {
    market: 'oil' as const,
    preset: 'cross-exchange' as const,
    symbol: 'BZUSDT',
    action: 'open' as const,
    timeoutMs: 60_000,
    legs: [
      { venue: 'binance' as const, side: 'long' as const, quantity: '1', orderType: 'market' as const },
      { venue: 'bybit' as const, side: 'short' as const, quantity: '1', orderType: 'market' as const },
    ],
  };
  for (let i = 0; i < 2; i++) {
    h.advance(1_000);
    const { jobId } = await previewAndConfirm(h, bzIntent);
    assert.equal((await settle(h, jobId)).status, 'completed');
  }

  // 未确认持锁任务即使落在 limit=1 之外，也必须出现在 recentJobStatuses 与 recentJobs 中
  const statusesBefore = h.ex.recentJobStatuses(1, 'oil');
  assert.equal(statusesBefore.length, 2);
  assert.ok(statusesBefore.some(item => item.status === 'attention' && item.acknowledgedAt === null && item.locked === true && item.strategyPending === false));
  const jobsBefore = h.ex.recentJobs(1, 'oil');
  assert.ok(jobsBefore.some(item => item.id === attnId && item.locked === true && item.acknowledgedAt === null));

  // 3) 人工确认释放（并在交易所平清残仓）后，recentJobStatuses 返回 acknowledgedAt 且 locked=false，且不再越过 limit=1 挤入窗口
  h.binance.setPosition('BN1001', 'CLUSDT', 'long', '0');
  const acked = h.ex.acknowledge(attnId, randomUUID(), SESSION);
  assert.equal(acked.locked, false);
  assert.ok(typeof acked.acknowledgedAt === 'number' && acked.acknowledgedAt > 0);
  assert.equal(h.ex.recentJobs(1, 'oil').length, 1);
  const statusesAfter = h.ex.recentJobStatuses(20, 'oil');
  assert.ok(statusesAfter.some(item => item.status === 'attention' && item.acknowledgedAt === acked.acknowledgedAt && item.locked === false && item.strategyPending === false));

  // 4) Bybit 追价策略回报丢失进入孤儿策略未决 -> strategyPending=true
  h.bybit.inject({ operation: 'strategy-place', mode: 'lost-response' });
  const chaseOilIntent = {
    market: 'oil' as const,
    preset: 'cross-exchange' as const,
    symbol: 'CLUSDT',
    action: 'open' as const,
    timeoutMs: 60_000,
    legs: [
      { venue: 'bybit' as const, side: 'long' as const, quantity: '1', orderType: 'chase' as const },
      { venue: 'binance' as const, side: 'short' as const, quantity: '1', orderType: 'market' as const },
    ],
  };
  const { jobId: chaseId } = await previewAndConfirm(h, chaseOilIntent);
  const chaseEnded = await settle(h, chaseId);
  assert.equal(chaseEnded.status, 'attention');
  assert.equal(chaseEnded.strategyPending, true);
  assert.ok(h.ex.recentJobStatuses(20, 'oil').some(item => item.status === 'attention' && item.acknowledgedAt === null && item.locked === true && item.strategyPending === true));
}));

test('recentJobStatuses 与 recentJobs：覆盖 goldoil/hynix/全市场与未终结任务超限', () => withHarness(async h => {
  bindAccounts(h.ex);
  const failHedgeOnce = (venue: typeof h.binance) => {
    const orig = venue.place.bind(venue);
    let calls = 0;
    venue.place = (...args) => {
      calls += 1;
      if (calls === 2) {
        venue.place = orig;
        return Promise.reject(new VenueError('rejected', '模拟对冲拒单'));
      }
      return orig(...args);
    };
  };
  const goldOilSame = (venue: 'binance' | 'bybit') => ({
    market: 'goldoil' as const,
    preset: 'same-exchange' as const,
    action: 'open' as const,
    timeoutMs: 60_000,
    legs: [
      { venue, symbol: 'XAUUSDT', side: 'long' as const, orderType: 'market' as const, notional: '1000' },
      { venue, symbol: 'CLUSDT', side: 'short' as const, orderType: 'market' as const, notional: '1000' },
    ],
  });
  const hynixSame = (venue: 'binance' | 'bybit') => ({
    market: 'hynix' as const,
    preset: 'same-exchange' as const,
    action: 'open' as const,
    timeoutMs: 60_000,
    legs: [
      { venue, symbol: 'SKHYUSDT', side: 'short' as const, orderType: 'market' as const, notional: '100' },
      { venue, symbol: 'SKHYNIXUSDT', side: 'long' as const, orderType: 'market' as const, notional: '100' },
    ],
  });

  // 1) goldoil (json_each 过滤)：Binance 持锁 attention 被 2 笔较新的 Bybit goldoil 挤出 limit=1
  failHedgeOnce(h.binance);
  const { jobId: goldAttnId } = await previewAndConfirm(h, goldOilSame('binance'));
  assert.equal((await settle(h, goldAttnId)).status, 'attention');

  for (let i = 0; i < 2; i++) {
    h.advance(1_000);
    const { jobId } = await previewAndConfirm(h, goldOilSame('bybit'));
    assert.equal((await settle(h, jobId)).status, 'completed');
  }
  const goldStatuses = h.ex.recentJobStatuses(1, 'goldoil');
  assert.equal(goldStatuses.length, 2);
  assert.ok(goldStatuses.some(item => item.status === 'attention' && item.locked === true && item.acknowledgedAt === null));
  assert.ok(h.ex.recentJobs(1, 'goldoil').some(item => item.id === goldAttnId));
  assert.equal(h.ex.recentJobStatuses(20, 'oil').length, 0, 'goldoil 任务不得泄漏到 oil 市场查询');

  // 2) hynix：Binance 持锁 attention 被 2 笔较新的 Bybit hynix 挤出 limit=1
  h.advance(1_000);
  failHedgeOnce(h.binance);
  const { jobId: hynixAttnId } = await previewAndConfirm(h, hynixSame('binance'));
  assert.equal((await settle(h, hynixAttnId)).status, 'attention');

  for (let i = 0; i < 2; i++) {
    h.advance(1_000);
    const { jobId } = await previewAndConfirm(h, hynixSame('bybit'));
    assert.equal((await settle(h, jobId)).status, 'completed');
  }
  const hynixStatuses = h.ex.recentJobStatuses(1, 'hynix');
  assert.equal(hynixStatuses.length, 2);
  assert.ok(hynixStatuses.some(item => item.status === 'attention' && item.locked === true && item.acknowledgedAt === null));
  assert.ok(h.ex.recentJobs(1, 'hynix').some(item => item.id === hynixAttnId));

  // 3) market=undefined（全市场）与未终结（final=0，status=accepted）任务落在 limit=1 之外时均保留
  h.advance(1_000);
  const oilSame = (venue: 'binance' | 'bybit') => ({
    market: 'oil' as const,
    preset: 'same-exchange' as const,
    action: 'open' as const,
    timeoutMs: 60_000,
    legs: [
      { venue, symbol: 'BZUSDT', side: 'long' as const, orderType: 'market' as const, barrels: '1' },
      { venue, symbol: 'CLUSDT', side: 'short' as const, orderType: 'market' as const, barrels: '1' },
    ],
  });
  const { jobId: pendingOilId } = await previewAndConfirm(h, oilSame('bybit'));
  h.advance(1_000);
  const { jobId: newerHynixId } = await previewAndConfirm(h, hynixSame('bybit'));
  const allStatuses = h.ex.recentJobStatuses(1);
  assert.equal(allStatuses.filter(item => item.status === 'attention' && item.locked === true).length, 2, '全市场查询应保留 goldoil 与 hynix 两笔持锁 attention');
  assert.equal(allStatuses.filter(item => item.status === 'accepted').length, 2, '全市场查询应保留落在 limit=1 之外的未终结任务');
  const allJobs = h.ex.recentJobs(1);
  assert.ok(allJobs.some(item => item.id === pendingOilId && item.status === 'accepted'));
  assert.ok(allJobs.some(item => item.id === newerHynixId));
}));

test('recentJobStatuses 与 recentJobs：四腿任务仅一腿持锁且落在 limit 之外时，同时补齐未持锁同行腿并按时间降序', () => withHarness(async h => {
  bindAccounts(h.ex);
  const origBybitPlace = h.bybit.place.bind(h.bybit);
  let bybitCalls = 0;
  h.bybit.place = (...args) => {
    bybitCalls += 1;
    if (bybitCalls === 2) {
      h.bybit.place = origBybitPlace;
      return Promise.reject(new VenueError('rejected', '模拟四腿 Bybit 对冲拒单'));
    }
    return origBybitPlace(...args);
  };
  const fourIntent = {
    market: 'oil' as const,
    preset: 'four-leg' as const,
    action: 'open' as const,
    timeoutMs: 60_000,
    legs: [
      { venue: 'binance' as const, symbol: 'BZUSDT', side: 'short' as const, orderType: 'market' as const, barrels: '1' },
      { venue: 'binance' as const, symbol: 'CLUSDT', side: 'long' as const, orderType: 'market' as const, barrels: '1' },
      { venue: 'bybit' as const, symbol: 'BZUSDT', side: 'long' as const, orderType: 'market' as const, barrels: '1' },
      { venue: 'bybit' as const, symbol: 'CLUSDT', side: 'short' as const, orderType: 'market' as const, barrels: '1' },
    ],
  };
  const preview = await h.ex.previewFourLeg(fourIntent, SESSION);
  const confirmed = h.ex.confirmFourLeg({ previewId: preview.id, requestId: randomUUID(), confirmLive: true }, SESSION);
  const [bnJobId, byJobId] = confirmed.jobs.map(job => job.id) as [string, string];
  for (let i = 0; i < 30; i++) {
    const a = h.ex.jobView(bnJobId), b = h.ex.jobView(byJobId);
    if (['completed', 'failed', 'stopped', 'attention'].includes(a.status) && ['completed', 'failed', 'stopped', 'attention'].includes(b.status)) break;
    await h.ex.tick();
    h.advance(1_000);
  }
  const bnEnded = h.ex.jobView(bnJobId);
  const byEnded = h.ex.jobView(byJobId);
  assert.equal(bnEnded.locked, false, 'Binance 同行腿应已解锁');
  assert.equal(byEnded.status, 'attention');
  assert.equal(byEnded.locked, true, 'Bybit 腿应进入持锁 attention');

  // 用 2 笔较新的 Binance 同所原油任务把四腿两笔都挤出 limit=1
  const bnOil = {
    market: 'oil' as const,
    preset: 'same-exchange' as const,
    action: 'open' as const,
    timeoutMs: 60_000,
    legs: [
      { venue: 'binance' as const, symbol: 'BZUSDT', side: 'short' as const, orderType: 'market' as const, barrels: '1' },
      { venue: 'binance' as const, symbol: 'CLUSDT', side: 'long' as const, orderType: 'market' as const, barrels: '1' },
    ],
  };
  let newestId = '';
  for (let i = 0; i < 2; i++) {
    h.advance(1_000);
    const { jobId } = await previewAndConfirm(h, bnOil);
    assert.equal((await settle(h, jobId)).status, 'completed');
    newestId = jobId;
  }

  const statuses = h.ex.recentJobStatuses(1, 'oil');
  assert.equal(statuses.length, 3, '应包含最新 1 笔 + 持锁 Bybit 腿 + 补齐的未持锁 Binance 同行腿');
  assert.equal(statuses.filter(item => item.status === 'attention' && item.locked === true).length, 1);

  const views = h.ex.recentJobs(1, 'oil');
  assert.equal(views.length, 3);
  assert.equal(views[0]!.id, newestId, '最新任务应排在首位');
  assert.ok(views.some(item => item.id === byJobId && item.locked === true));
  assert.ok(views.some(item => item.id === bnJobId && item.locked === false));
  for (let i = 1; i < views.length; i++) {
    assert.ok(views[i - 1]!.createdAt >= views[i]!.createdAt, 'recentJobs 补齐四腿同行后仍应按 createdAt 降序');
  }
}));

test('人工接管前三次后台原号读取先计次并留证，事件失败后重启不能用更低终态清账', () => withHarness(async h => {
  bindAccounts(h.ex);
  const { jobId } = await previewAndConfirm(h);
  h.binance.inject({ operation: 'place', mode: 'lost-response' });
  h.binance.inject({ operation: 'query', mode: 'not-found', times: 100 });
  for (let i = 0; i < 20 && h.ex.jobView(jobId).status !== 'attention'; i++) {
    await h.ex.tickJobs();
    h.advance(1_000);
  }
  h.ex.acknowledge(jobId, randomUUID(), SESSION);
  h.binance.clearFaults();
  const sends = [h.binance.calls.place, h.binance.calls.cancel, h.bybit.calls.place];
  const queries = h.binance.calls.query;
  const op = () => JSON.parse(String(h.store.db.prepare('SELECT json FROM operations WHERE job_id=? AND leg=0').get(jobId)!.json)) as Operation;
  h.store.db.exec("CREATE TEMP TRIGGER fail_ack_event BEFORE INSERT ON events WHEN NEW.type='operation-reconciled' BEGIN SELECT RAISE(ABORT, '复核事件中断'); END");
  await h.ex.tickJobs();
  assert.equal(op().ackReconcileChecks, 1);
  assert.equal(op().cancelEvidence?.filledQuantity, '1');
  assert.equal(op().filledQuantity, '0');
  h.store.db.exec('DROP TRIGGER fail_ack_event');
  h.ex.close();
  assert.equal(h.restart().acquire(), true);
  const query = h.binance.query.bind(h.binance);
  h.binance.query = async (...args) => {
    const remote = await query(...args);
    assert.ok(remote);
    return { ...remote, status: 'canceled', terminal: true, filledQuantity: '0', averagePrice: null };
  };
  for (let i = 0; i < 6; i++) {
    h.advance(30_000);
    await h.ex.tickJobs();
  }
  assert.equal(h.binance.calls.query - queries, 3);
  assert.equal(h.ex.confirmedJobStops([]), null);
  assert.equal(op().cancelEvidence?.filledQuantity, '1');
  const { review } = h.ex.handoffs().items[0]!;
  assert.ok(review);
  h.binance.query = query;
  await h.ex.reviewHandoff({ requestId: randomUUID(), jobId, review }, SESSION);
  assert.equal(h.ex.confirmedJobStops([]), 0);
  assert.equal(op().filledQuantity, '1');
  assert.deepEqual([h.binance.calls.place, h.binance.calls.cancel, h.bybit.calls.place], sends);
}, { budgets: { createObserveMs: 1_000, createArrivalMarginMs: 1_000, absentSpacingMs: 500, absentChecks: 2, unresolvedGraceMs: 1_000 } }));

test('人工接管后身份冲突独立于事件留存，重启不能以同号满成消除反证', () => withHarness(async h => {
  bindAccounts(h.ex);
  const { jobId } = await previewAndConfirm(h);
  h.binance.inject({ operation: 'place', mode: 'lost-response' });
  h.binance.inject({ operation: 'query', mode: 'not-found', times: 100 });
  for (let i = 0; i < 20 && h.ex.jobView(jobId).status !== 'attention'; i++) {
    await h.ex.tickJobs();
    h.advance(1_000);
  }
  h.ex.acknowledge(jobId, randomUUID(), SESSION);
  h.binance.clearFaults();
  const query = h.binance.query.bind(h.binance);
  h.binance.query = async () => { throw new OrderOwnerConflict('read-failed', '原号归属冲突'); };
  h.store.db.exec("CREATE TEMP TRIGGER fail_conflict BEFORE INSERT ON events WHEN NEW.type='order-identity-mismatch' BEGIN SELECT RAISE(ABORT, '冲突事件中断'); END");
  await h.ex.tickJobs();
  h.store.db.exec('DROP TRIGGER fail_conflict');
  h.binance.query = query;
  const queries = h.binance.calls.query;
  h.ex.close();
  assert.equal(h.restart().acquire(), true);
  await h.ex.tickJobs();
  assert.equal(h.binance.calls.query, queries);
  assert.equal(h.ex.confirmedJobStops([]), null);
  const row = h.ex.handoffs().items[0]!;
  assert.match(row.message, /身份或累计量冲突/);
  assert.equal(row.review, null);
}, { budgets: { createObserveMs: 1_000, createArrivalMarginMs: 1_000, absentSpacingMs: 500, absentChecks: 2, unresolvedGraceMs: 1_000 } }));

test('查单途中接管和重复确认固定同一次留证，独立通道中断后同号满成也不能抵销异主', async t => {
  for (const scenario of ['事件失败', '独立冲突', '两路失败'] as const) await t.test(scenario, () => withHarness(async h => {
    bindAccounts(h.ex);
    const { jobId } = await previewAndConfirm(h);
    h.binance.inject({ operation: 'place', mode: 'lost-response' });
    h.binance.inject({ operation: 'query', mode: 'not-found', times: 100 });
    for (let i = 0; i < 20 && h.ex.jobView(jobId).status !== 'attention'; i++) {
      await h.ex.tickJobs();
      h.advance(1_000);
    }
    assert.equal(h.ex.jobView(jobId).status, 'attention');
    const sends = [h.binance.calls.place, h.binance.calls.cancel, h.bybit.calls.place];
    h.binance.clearFaults();
    const query = h.binance.query.bind(h.binance);
    const op = () => JSON.parse(String(h.store.db.prepare('SELECT json FROM operations WHERE job_id=? AND leg=0').get(jobId)!.json)) as Operation;
    h.binance.query = async (...args) => {
      const found = await query(...args);
      assert.ok(found);
      const at = () => h.store.db.prepare("SELECT json_extract(json,'$.acknowledgedAt') AS at FROM jobs WHERE id=?").get(jobId)!.at;
      h.ex.acknowledge(jobId, randomUUID(), SESSION);
      const first = at();
      h.advance(50);
      h.ex.acknowledge(jobId, randomUUID(), SESSION);
      assert.equal(at(), first);
      assert.equal(typeof op().handoffReading, 'string');
      if (scenario === '事件失败') return found;
      throw new OrderOwnerConflict('read-failed', '原号异主');
    };
    if (scenario !== '事件失败') h.store.db.exec("CREATE TEMP TRIGGER fail_order BEFORE UPDATE ON operations WHEN json_extract(OLD.json,'$.handoffReading') IS NOT NULL BEGIN SELECT RAISE(ABORT, '委托无法留证'); END");
    h.store.db.exec("CREATE TEMP TRIGGER fail_receipt BEFORE INSERT ON events WHEN NEW.type IN ('operation-reconciled','order-identity-mismatch'" + (scenario === '两路失败' ? ",'handoff-evidence'" : '') + ") BEGIN SELECT RAISE(ABORT, '事件无法留证'); END");
    await h.ex.tickJobs();
    assert.equal(h.ex.jobView(jobId).locked, false);
    if (scenario === '事件失败') assert.equal(op().cancelEvidence?.filledQuantity, '1');
    else assert.ok(op().handoffReading);
    h.store.db.exec('DROP TRIGGER fail_receipt; DROP TRIGGER IF EXISTS fail_order');
    h.ex.close();
    assert.equal(h.restart().acquire(), true);
    h.binance.query = scenario === '事件失败' ? async (...args) => {
      const found = await query(...args);
      assert.ok(found);
      return { ...found, filledQuantity: '0', averagePrice: null, status: 'canceled', terminal: true };
    } : query;
    for (let i = 0; i < 5; i++) { h.advance(10_000); await h.ex.tickJobs(); }
    assert.equal(h.ex.confirmedJobStops([]), null);
    assert.equal(op().filledQuantity, '0');
    h.binance.query = query;
    const row = h.ex.handoffs().items[0]!;
    if (scenario === '独立冲突') {
      assert.ok(op().identityMismatchAt);
      assert.equal(row.review, null);
    } else {
      assert.ok(row.review);
      const result = await h.ex.reviewHandoff({ requestId: randomUUID(), jobId, review: row.review }, SESSION);
      if (scenario === '两路失败') {
        assert.match(result.message, /无法排除异主/);
        assert.equal(op().handoffIncomplete, true);
        assert.equal(h.ex.confirmedJobStops([]), null);
      } else assert.equal(h.ex.confirmedJobStops([]), 0);
    }
    assert.deepEqual([h.binance.calls.place, h.binance.calls.cancel, h.bybit.calls.place], sends);
  }, { budgets: { createObserveMs: 1_000, createArrivalMarginMs: 1_000, absentSpacingMs: 500, absentChecks: 2, unresolvedGraceMs: 1_000 } }));
});

const withdrawalHarness = { budgets: { createObserveMs: 1_000, createArrivalMarginMs: 1_000, absentSpacingMs: 500, unresolvedGraceMs: 1_000, cancelRetryMs: 1_000, cancelAttempts: 3 } };

async function attentionWithdrawal(h: Harness) {
  bindAccounts(h.ex);
  const { jobId } = await previewAndConfirm(h, openIntent({ orderType: 'limit', limitPrice: '69.00' }));
  h.binance.inject({ operation: 'place', mode: 'lost-response' });
  h.binance.inject({ operation: 'query', mode: 'read-fail', times: 9 });
  for (let i = 0; i < 9 && h.ex.jobView(jobId).status !== 'attention'; i++) { await h.ex.tick(); h.advance(1000); }
  assert.equal(h.ex.jobView(jobId).status, 'attention');
  return jobId;
}

test('撤单签名期间可先按原号人工接管，发送前检查拦截撤单且不重试', () => withHarness(async h => {
  const jobId = await attentionWithdrawal(h);
  const rid = 'exec-v1-' + randomUUID();
  const cancel = h.binance.cancel.bind(h.binance);
  h.binance.cancel = (binding, request, options) => cancel(binding, request, { ...options, beforeSend() {
    h.ex.acknowledge(jobId, rid, SESSION);
    options.beforeSend();
  } });
  for (let i = 0; i < 6; i++) { await h.ex.tickJobs(); h.advance(1000); }
  assert.equal(h.ex.jobRequestStatus('acknowledge', rid, SESSION).state, 'accepted');
  assert.equal(h.ex.acknowledge(jobId, rid, SESSION).locked, false);
  assert.equal(h.binance.calls.cancel, 1);
  assert.equal(h.binance.arrived.cancel, 0);
  assert.equal(h.bybit.calls.place, 0);
}, withdrawalHarness));

test('人工接管不越过在途撤单，拒绝有原号回执，撤单已见正量重启后不能按零结清', () => withHarness(async h => {
  const jobId = await attentionWithdrawal(h);
  const rid = 'exec-v1-' + randomUUID();
  const cancel = h.binance.cancel.bind(h.binance);
  let callback = false;
  let lateGuard: (() => void) | undefined;
  h.binance.cancel = async (binding, request, options) => {
    lateGuard = options.beforeSend;
    const result = await cancel(binding, request, options);
    assert.equal(h.binance.arrived.cancel, 1);
    assert.throws(() => h.ex.acknowledge(jobId, rid, SESSION), { code: 'withdrawal_pending' });
    assert.equal(h.ex.jobView(jobId).locked, true);
    options.onCancelEvidence!({ ...result, filledQuantity: '0.4', averagePrice: '69' });
    callback = true;
    return result;
  };
  for (let i = 0; i < 6 && !callback; i++) { await h.ex.tickJobs(); h.advance(500); }
  assert.equal(callback, true);
  assert.equal(h.ex.jobRequestStatus('acknowledge', rid, SESSION).state, 'rejected');
  assert.throws(() => h.ex.acknowledge(jobId, rid, SESSION), { code: 'withdrawal_pending' });
  assert.throws(() => lateGuard!(), code('withdrawal_changed'));
  h.ex.acknowledge(jobId, randomUUID(), SESSION);
  h.ex.close();
  assert.equal(h.restart().acquire(), true);
  for (let i = 0; i < 5; i++) { h.advance(10_000); await h.ex.tickJobs(); }
  assert.equal(h.ex.confirmedJobStops([]), null);
  assert.equal(h.binance.calls.cancel, 1);
  assert.equal(h.bybit.calls.place, 0);
  assert.ok(h.ex.handoffs().items[0]!.review);
}, withdrawalHarness));
