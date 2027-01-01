import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { OrderFillFloor, OrderOwnerConflict, VenueError, type VenueConnector } from '../src/connector.ts';
import { createExecutor } from '../src/executor.ts';
import { SimulatedVenue } from '../src/sim-venue.ts';
import { nativeIntent, parseNativeTicket } from '../src/native-contracts.ts';
import { timedVarBound } from '../src/native-spread/timed.ts';
import { createNativeRules } from '../src/native-spread/rules.ts';
import { decodeRule } from '../src/native-spread/records.ts';
import { SIM_ACCOUNTS, SIM_BINDINGS } from '../src/simulation.ts';
import { bindAccounts, createHarness, SESSION, settle, type Harness } from './harness.ts';

const symbol = 'BTCUSDT';
test('Var 分时首腿同时守住价差和价格保护，临界值向内取整', () => {
  assert.equal(timedVarBound('open', ['100', '102'], '1', 10), '100.1');
  assert.equal(timedVarBound('open', ['100', '101'], '1', 10), '100');
  assert.equal(timedVarBound('open', ['100', '101.01'], '1', 10), '100.0099009900990099');
  assert.equal(timedVarBound('close', ['100', '100'], '1', 10), '99.9');
  assert.equal(timedVarBound('close', ['100', '100.99'], '1', 10), '99.9900990099009901');
});
type Direction = 'open' | 'close';
const ticket = (action: Direction, changes: Record<string, unknown> = {}) => ({
  symbol, longVenue: 'binance', shortVenue: 'bybit', action, quantity: '0', slippageBps: 10,
  automation: { timed: { totalQuantity: '0.009', maxQuantity: '0.004', intervalSec: 15,
    ...(action === 'open' ? { spreadPercent: '1', maxLegUsdt: '1200' } : { spreadPercent: '0' }), ...changes } },
});
const command = (previewId: string) => ({ previewId, requestId: randomUUID(), confirmLive: true as const });
const rule = (h: Harness) => h.ex.nativeState().rules[0]!;
const positions = (h: Harness) => [
  h.binance.position(SIM_ACCOUNTS.binance, symbol, 'long'), h.bybit.position(SIM_ACCOUNTS.bybit, symbol, 'short'),
];
function seed(h: Harness, long = '0.02', short = '0.03') {
  h.binance.setPosition(SIM_ACCOUNTS.binance, symbol, 'long', long);
  h.bybit.setPosition(SIM_ACCOUNTS.bybit, symbol, 'short', short);
}
async function fixture(run: (h: Harness) => Promise<void>, monotonicNow?: () => number) {
  const h = createHarness({ nativeSpread: (db, hooks) => createNativeRules(db, { ...hooks, monotonicNow: monotonicNow ?? hooks.now }) });
  try { bindAccounts(h.ex); await run(h); } finally { h.ex.close(); h.dispose(); }
}
function restart(h: Harness) {
  h.ex.close();
  assert.ok(h.restart().acquire());
}
// 只改空腿的可成交一侧一个 tick，另一侧在两种情况下都达标。
function quote(h: Harness, action: Direction, eligible: boolean) {
  if (action === 'open') {
    h.binance.setBook(symbol, { bid: '99999', ask: '100000' });
    h.bybit.setBook(symbol, { bid: eligible ? '101000' : '100999.99', ask: '101001' });
  } else {
    h.binance.setBook(symbol, { bid: '100000', ask: '100001' });
    h.bybit.setBook(symbol, { bid: '99999', ask: eligible ? '100000' : '100000.01' });
  }
}
async function start(h: Harness, action: Direction, changes?: Record<string, unknown>, first = '0.004') {
  const plan = await h.ex.nativePreview(ticket(action, changes), SESSION);
  assert.ok('native' in plan.intent);
  assert.equal(plan.intent.native?.quantity, first);
  assert.deepEqual(plan.legs.map(leg => leg.reduceOnly), [action === 'close', action === 'close']);
  const cmd = command(plan.id);
  assert.equal(h.ex.startNative(cmd, SESSION).duplicate, false);
  return cmd;
}
async function accept(h: Harness, action: Direction, quantity = '0.004') {
  await Promise.all([h.ex.tickNative(), h.ex.tickNative()]);
  const jobs = h.ex.nativeState().jobs.filter(job => job.status === 'accepted');
  assert.equal(jobs.length, 1, JSON.stringify(rule(h)));
  assert.equal(jobs[0].action, action);
  assert.equal(jobs[0].id, rule(h).jobId);
  assert.deepEqual(jobs[0].legs.map(leg => leg.plannedQuantity), [quantity, quantity]);
  return jobs[0].id;
}
async function reconcile(h: Harness, id: string, expected = 'completed') {
  const job = await settle(h, id);
  assert.equal(job.status, expected, JSON.stringify(job.reason));
  await h.ex.tickNative();
}
function progress(h: Harness, phase: string, held: string, completed: number, jobs: number) {
  const state = h.ex.nativeState();
  assert.equal(state.rules.length, 1);
  const current = state.rules[0];
  assert.deepEqual([current.phase, current.held, current.completed, state.jobs.length], [phase, held, completed, jobs], current.note);
}

for (const action of ['open', 'close'] as const) {
  const opening = action === 'open', phase = opening ? 'waiting' : 'holding', initial = opening ? '0' : '0.009';
  const label = opening ? '分时开仓' : '分时平仓';
  test(`${label}在首批和中途等到恰好达标，按双腿实际成交续做，重启保留间隔，不追发或反向`, () => fixture(async h => {
    seed(h);
    quote(h, action, false);
    const cmd = await start(h, action);
    // 旧版只认识这两个字段，不能把分时委托解释成整轮开平仓。
    const legacy = () => JSON.parse(String(h.store.db.prepare('SELECT json FROM native_spread_rules WHERE id=?').get(cmd.previewId)!.json));
    assert.equal(legacy().phase, 'review');
    for (const elapsed of [0, 30_000, 90_000]) {
      h.advance(elapsed);
      await h.ex.tickNative();
      progress(h, phase, initial, 0, 0);
    }
    quote(h, action, true);
    h.bybit.setBook(symbol, { ageMs: 60_000 });
    await h.ex.tickNative();
    progress(h, phase, initial, 0, 0);
    h.bybit.setBook(symbol, { ageMs: 0 });
    const id = await accept(h, action);
    assert.equal(legacy().stopping, true);
    h.binance.inject({ operation: 'place', mode: 'partial', filled: '0.003' });
    await h.ex.tickJobs();
    assert.deepEqual([h.binance.arrived.place, h.bybit.arrived.place], [1, 0]);
    h.advance(5_000);
    await reconcile(h, id);
    const held = opening ? '0.003' : '0.006';
    progress(h, phase, held, 1, 1);
    assert.deepEqual(positions(h), opening ? ['0.023', '0.033'] : ['0.017', '0.027']);
    const nextAt = h.clock.now + 15_000;
    assert.equal(rule(h).nextAt, nextAt);
    restart(h);
    assert.equal(h.ex.startNative(cmd, SESSION).duplicate, true);
    assert.deepEqual(h.ex.nativeRequestStatus({ kind: 'auto', previewId: cmd.previewId, requestId: cmd.requestId }, SESSION),
      { state: 'accepted', id: cmd.previewId });
    assert.equal(rule(h).nextAt, nextAt);
    h.advance(14_999);
    await h.ex.tickNative();
    progress(h, phase, held, 1, 1);
    quote(h, action, false);
    for (const elapsed of [1, 60_000, 120_000]) {
      h.advance(elapsed);
      await h.ex.tickNative();
      progress(h, phase, held, 1, 1);
    }
    quote(h, action, true);
    await reconcile(h, await accept(h, action));
    await h.ex.tickNative();
    progress(h, phase, opening ? '0.007' : '0.002', 2, 2);
    h.advance(15_000);
    await reconcile(h, await accept(h, action, '0.002'));
    h.advance(60_000);
    await h.ex.tickNative();
    progress(h, 'ended', opening ? '0.009' : '0', 3, 3);
    assert.deepEqual(positions(h), opening ? ['0.029', '0.039'] : ['0.011', '0.021']);
    for (const venue of [h.binance, h.bybit]) {
      assert.equal(venue.arrived.place, 3);
      for (const order of venue.orders.values()) assert.equal(order.request.reduceOnly, !opening);
    }
  }));

  test(`${label}临发越价、交易所明确价格拒绝和 IOC 零成交均保留进度，再次达标可继续`, () => fixture(async h => {
    seed(h);
    quote(h, action, true);
    await start(h, action);
    const first = await accept(h, action);
    quote(h, action, false);
    await reconcile(h, first, 'failed');
    assert.equal(h.binance.arrived.place, 0);
    progress(h, phase, initial, 0, 1);
    h.advance(15_000);
    await h.ex.tickNative();
    progress(h, phase, initial, 0, 1);
    quote(h, action, true);
    const place = h.binance.place.bind(h.binance);
    h.binance.place = async (_account, _order, options) => {
      h.binance.place = place;
      options.beforeSend();
      h.binance.arrived.place++;
      throw new VenueError('rejected', '模拟价格保护拒绝', { reasonCode: 'price_moved' });
    };
    await reconcile(h, await accept(h, action), 'failed');
    progress(h, phase, initial, 0, 2);
    h.advance(15_000);
    h.binance.inject({ operation: 'place', mode: 'partial', filled: '0' });
    await reconcile(h, await accept(h, action), 'failed');
    progress(h, phase, initial, 0, 3);
    assert.deepEqual([h.binance.arrived.place, h.bybit.arrived.place], [2, 0]);
    assert.deepEqual(positions(h), ['0.02', '0.03']);
    h.advance(15_000);
    await reconcile(h, await accept(h, action));
    progress(h, phase, opening ? '0.004' : '0.005', 1, 4);
  }));
}

test('服务器向前校时不能缩短分时批次间隔', async () => {
  let elapsed = 0;
  await fixture(async h => {
    await start(h, 'open');
    await reconcile(h, await accept(h, 'open'));
    h.advance(17_000);
    elapsed = 5_000;
    await h.ex.tickNative();
    progress(h, 'waiting', '0.004', 1, 1);
    h.advance(10_000);
    elapsed = 15_000;
    await accept(h, 'open');
  }, () => elapsed);
});

test('首腿已成交但只收到含价格关键词的未知结果，重启后查无仍等原单，核实后只补对冲', () => fixture(async h => {
  await start(h, 'open');
  const id = await accept(h, 'open');
  const place = h.binance.place.bind(h.binance);
  h.binance.place = async (...args) => {
    await place(...args);
    throw new VenueError('uncertain', 'price_moved 价格保护，返回超时');
  };
  await h.ex.tickJobs();
  restart(h);
  h.binance.inject({ operation: 'query', mode: 'not-found', times: 2 });
  for (let i = 0; i < 2; i++) {
    h.advance(10_000);
    await h.ex.tickJobs();
    await h.ex.tickNative();
    progress(h, 'working', '0', 0, 1);
    assert.equal(rule(h).jobId, id);
    assert.deepEqual([h.binance.arrived.place, h.bybit.arrived.place], [1, 0]);
  }
  await reconcile(h, id);
  progress(h, 'waiting', '0.004', 1, 1);
  assert.deepEqual([h.binance.arrived.place, h.bybit.arrived.place], [1, 1]);
  assert.deepEqual(positions(h), ['0.004', '0.004']);
}));

test('首腿回包丢失，按原号查到明确的 IOC 价格拒单才恢复等待', () => fixture(async h => {
  await start(h, 'open');
  const id = await accept(h, 'open');
  h.binance.inject({ operation: 'place', mode: 'lost-request' });
  await h.ex.tickJobs();
  await h.ex.tickNative();
  progress(h, 'working', '0', 0, 1);
  const query = h.binance.query.bind(h.binance);
  h.binance.query = async (_account, request) => {
    h.binance.query = query;
    return { clientOrderId: request.clientOrderId, remoteId: 'ioc-1', symbol, side: request.side,
      quantity: request.quantity, filledQuantity: '0', averagePrice: null, status: 'rejected',
      terminal: true, reasonCode: 'price_moved', updatedAt: h.clock.now };
  };
  await reconcile(h, id, 'failed');
  progress(h, 'waiting', '0', 0, 1);
  assert.equal(h.ex.jobView(id).endCode, 'native_price_rejected');
  h.advance(15_000);
  await reconcile(h, await accept(h, 'open'));
  progress(h, 'waiting', '0.004', 1, 2);
}));

test('领单通过首轮守卫后、真正发出之前行情连接切换，确认未发才等新盘口', () => fixture(async h => {
  await start(h, 'open');
  const id = await accept(h, 'open');
  const place = h.binance.place.bind(h.binance);
  const peer: VenueConnector = h.bybit;
  h.binance.place = async (...args) => {
    h.binance.place = place;
    peer.quoteCurrent = () => false;
    try { return await place(...args); } finally { delete peer.quoteCurrent; }
  };
  await reconcile(h, id, 'failed');
  assert.equal(h.ex.jobView(id).endCode, 'native_quote');
  assert.equal(h.binance.arrived.place, 0);
  progress(h, 'waiting', '0', 0, 1);
  h.advance(15_000);
  await reconcile(h, await accept(h, 'open'));
  progress(h, 'waiting', '0.004', 1, 2);
}));

test('明确非 IOC 的零成交撤单需人工核对', () => fixture(async h => {
  await start(h, 'open');
  const id = await accept(h, 'open');
  h.binance.place = async (_account, request, opts) => {
    opts.beforeSend();
    return { clientOrderId: request.clientOrderId, remoteId: 'risk-1', symbol, side: request.side,
      quantity: request.quantity, filledQuantity: '0', averagePrice: null, status: 'expired',
      terminal: true, reasonCode: 'non_ioc', updatedAt: h.clock.now };
  };
  await reconcile(h, id, 'failed');
  assert.equal(h.ex.jobView(id).endCode, 'native_non_ioc');
  h.advance(60_000);
  await h.ex.tickNative();
  progress(h, 'review', '0', 0, 1);
  assert.equal(h.bybit.calls.place, 0);
}));

test('分时平仓恢复时缺少原任务，转人工仍保留方向、原因、原号和参数', () => fixture(async h => {
  seed(h);
  quote(h, 'close', true);
  const { previewId } = await start(h, 'close');
  await accept(h, 'close');
  const missing = randomUUID();
  h.store.db.prepare("UPDATE native_spread_rules SET json=json_set(json,'$.pending.jobId',?,'$.timedPlan.continuing.jobId',?) WHERE id=?").run(missing, missing, previewId);
  restart(h);
  await h.ex.tickNative();
  progress(h, 'review', '0.009', 0, 1);
  assert.match(rule(h).note, /账本缺少/);
  const stopped = h.ex.stopNative(previewId);
  assert.deepEqual([stopped.phase, stopped.jobId, stopped.ticket.action, stopped.ticket.automation.timed?.totalQuantity],
    ['ended', missing, 'close', '0.009']);
  assert.equal(rule(h).ticket.action, 'close');
}));

test('分时开仓临发断流不下单，恢复后若请求丢失，须等原单查无且账户无痕迹再继续', () => fixture(async h => {
  await start(h, 'open');
  const stale = await accept(h, 'open');
  h.bybit.setBook(symbol, { complete: false });
  await reconcile(h, stale, 'failed');
  progress(h, 'waiting', '0', 0, 1);
  assert.equal(h.binance.calls.place, 0);
  h.bybit.setBook(symbol, { complete: true });
  h.advance(15_000);
  const lost = await accept(h, 'open');
  h.binance.inject({ operation: 'place', mode: 'lost-request' });
  await h.ex.tickJobs();
  h.advance(121_000);
  await h.ex.tickJobs();
  await h.ex.tickNative();
  progress(h, 'working', '0', 0, 2);
  h.advance(5_000);
  await reconcile(h, lost, 'failed');
  progress(h, 'waiting', '0', 0, 2);
  assert.deepEqual([h.binance.calls.place, h.binance.arrived.place, h.bybit.calls.place], [1, 0, 0]);
  h.advance(15_000);
  await reconcile(h, await accept(h, 'open'));
  progress(h, 'waiting', '0.004', 1, 3);
}));

for (const issue of ['未标明价格原因的拒绝', '回报持续未知', '首腿成交后对冲被拒']) {
  test(`分时首批${issue}须转人工，不能按零成交重发`, () => fixture(async h => {
    await start(h, 'open');
    const id = await accept(h, 'open');
    if (issue === '回报持续未知') {
      h.binance.inject({ operation: 'place', mode: 'lost-response' });
      h.binance.inject({ operation: 'query', mode: 'read-fail', times: 100 });
      await h.ex.tickJobs();
      h.advance(200_000);
    } else {
      const venue = issue === '首腿成交后对冲被拒' ? h.bybit : h.binance;
      venue.inject({ operation: 'place', mode: 'reject' });
    }
    await reconcile(h, id, issue === '未标明价格原因的拒绝' ? 'failed' : 'attention');
    h.advance(60_000);
    await h.ex.tickNative();
    progress(h, 'review', '0', 0, 1);
    assert.equal(rule(h).jobId, id);
    assert.equal(rule(h).positionVerified, false);
    assert.equal(h.binance.arrived.place, 1);
    assert.equal(h.bybit.arrived.place, issue === '首腿成交后对冲被拒' ? 1 : 0);
  }));
}

test('停止在途分时平仓仍须结清当前批次，重启和原号重试均不再平下一批', () => fixture(async h => {
  seed(h);
  quote(h, 'close', true);
  const { previewId } = await start(h, 'close');
  const id = await accept(h, 'close');
  await h.ex.tickJobs();
  const request = { session: SESSION, requestId: randomUUID() };
  assert.equal(h.ex.stopNative(previewId, request).stopping, true);
  restart(h);
  await reconcile(h, id);
  assert.equal(h.ex.stopNative(previewId, request).phase, 'ended');
  h.advance(60_000);
  await h.ex.tickNative();
  progress(h, 'ended', '0.005', 1, 1);
  assert.deepEqual(positions(h), ['0.016', '0.026']);
}));

test('等待中的分时计划独占两腿，停止后迟到的报价不再启动首批', () => fixture(async h => {
  const manual = { symbol, longVenue: 'binance', shortVenue: 'bybit', action: 'open', quantity: '0.004', slippageBps: 10 };
  const prior = await h.ex.nativePreview(manual, SESSION);
  const { previewId } = await start(h, 'open');
  assert.throws(() => h.ex.confirm(command(prior.id), SESSION));
  await assert.rejects(h.ex.nativePreview(manual, SESSION));
  assert.throws(() => h.ex.stopNative(previewId, { session: SESSION, requestId: randomUUID(), closeOnly: true }));
  const read = h.bybit.quote.bind(h.bybit);
  h.bybit.quote = async (...args) => {
    h.bybit.quote = read;
    const book = await read(...args);
    h.ex.stopNative(previewId, { session: SESSION, requestId: randomUUID() });
    return book;
  };
  await h.ex.tickNative();
  progress(h, 'ended', '0', 0, 0);
  await h.ex.nativePreview(manual, SESSION);
}));

test('分时平仓任一腿不足计划总量时拒绝预览，外部改仓后即使仍够平也转人工', () => fixture(async h => {
  quote(h, 'close', true);
  for (const [long, short] of [['0.008', '0.03'], ['0.02', '0.008']]) {
    seed(h, long, short);
    await assert.rejects(h.ex.nativePreview(ticket('close'), SESSION));
  }
  seed(h);
  await start(h, 'close');
  await reconcile(h, await accept(h, 'close'));
  h.bybit.setPosition(SIM_ACCOUNTS.bybit, symbol, 'short', '0.025');
  h.advance(15_000);
  await h.ex.tickNative();
  progress(h, 'review', '0.005', 1, 1);
  assert.deepEqual(positions(h), ['0.016', '0.025']);
}));

test('分时开仓临发时单批未超限但累计额超限，保留已开数量，报价恢复后继续', () => fixture(async h => {
  quote(h, 'open', true);
  await assert.rejects(h.ex.nativePreview(ticket('open', { totalQuantity: '0.008', maxLegUsdt: '800' }), SESSION));
  await start(h, 'open', { totalQuantity: '0.008', maxLegUsdt: '809' });
  await reconcile(h, await accept(h, 'open'));
  h.advance(15_000);
  const id = await accept(h, 'open');
  h.bybit.setBook(symbol, { bid: '101500', ask: '101501' });
  await reconcile(h, id, 'failed');
  progress(h, 'waiting', '0.004', 1, 2);
  assert.deepEqual([h.binance.arrived.place, h.bybit.arrived.place], [1, 1]);
  quote(h, 'open', true);
  h.advance(15_000);
  await reconcile(h, await accept(h, 'open'));
  progress(h, 'ended', '0.008', 2, 3);
  assert.deepEqual(positions(h), ['0.008', '0.008']);
}));

test('分时拆单为全部后续批次保留最小量，不可拆的总量不能启动', () => fixture(async h => {
  h.binance.instruments.get(symbol)!.minQuantity = '0.003';
  await assert.rejects(h.ex.nativePreview(ticket('open', { totalQuantity: '0.005' }), SESSION));
  await start(h, 'open', {}, '0.003');
  for (let i = 0; i < 3; i++) {
    await reconcile(h, await accept(h, 'open', '0.003'));
    h.advance(15_000);
  }
  progress(h, 'ended', '0.009', 3, 3);
}));

test('分时首批已配平但余量不能再拆，保留成交并停止自动下单', () => fixture(async h => {
  h.binance.instruments.get(symbol)!.minQuantity = '0.003';
  await start(h, 'open', { totalQuantity: '0.006' }, '0.003');
  h.binance.inject({ operation: 'place', mode: 'partial', filled: '0.001' });
  await reconcile(h, await accept(h, 'open', '0.003'));
  h.advance(15_000);
  await h.ex.tickNative();
  progress(h, 'review', '0.001', 1, 1);
  assert.deepEqual(positions(h), ['0.001', '0.001']);
}));

test('分时参数拒绝越界、伪造首批、混用整轮条件和不符合两所步长的总量', () => fixture(async h => {
  for (const intervalSec of [1, 86_400]) parseNativeTicket(ticket('open', { intervalSec, spreadPercent: '-0.1' }));
  for (const intervalSec of [0, 1.5, 86_401, '15']) assert.throws(() => parseNativeTicket(ticket('open', { intervalSec })));
  for (const changes of [{ totalQuantity: '0' }, { maxQuantity: '0' }, { maxLegUsdt: '0' },
    { spreadPercent: '-100' }, { spreadPercent: '-101' }, { spreadPercent: 1 }]) {
    assert.throws(() => parseNativeTicket(ticket('open', changes)));
  }
  const open = ticket('open');
  assert.throws(() => parseNativeTicket({ ...ticket('close'), action: 'open' }));
  assert.throws(() => parseNativeTicket({ ...open, action: 'close' }));
  for (const extra of [{ rounds: 1 }, { funding: {} }, { ladder: {} }, { openStrategy: 'sustained-30s' }]) {
    assert.throws(() => parseNativeTicket({ ...open, automation: { ...open.automation, ...extra } }));
  }
  await assert.rejects(h.ex.nativePreview({ ...open, quantity: '0.003' }, SESSION));
  await assert.rejects(h.ex.nativePreview(ticket('open', { totalQuantity: '0.0091' }), SESSION));
  assert.equal(h.ex.nativeState().rules.length, 0);
  assert.equal(h.binance.arrived.place, 0);
}));

test('分时平仓期间动态目录限额变化自动适配，临时不可拆等待恢复，步长变化仍转人工', () => fixture(async h => {
  seed(h);
  quote(h, 'close', true);
  await start(h, 'close');
  await reconcile(h, await accept(h, 'close', '0.004'));
  progress(h, 'holding', '0.005', 1, 1);

  const bnInst = h.binance.instruments.get(symbol)!;
  bnInst.catalogVersion = 'v-dynamic-2';
  bnInst.maxQuantity = '0.003';
  bnInst.minNotional = '999999';
  h.advance(15_000);
  await reconcile(h, await accept(h, 'close', '0.003'));
  progress(h, 'holding', '0.002', 2, 2);

  bnInst.catalogVersion = 'v-dynamic-3';
  bnInst.minQuantity = '0.003';
  h.advance(15_000);
  await h.ex.tickNative();
  progress(h, 'holding', '0.002', 2, 2);
  assert.match(rule(h).note, /限制|等待恢复/);

  bnInst.catalogVersion = 'v-dynamic-4';
  bnInst.minQuantity = '0.001';
  bnInst.maxQuantity = '0.004';
  await reconcile(h, await accept(h, 'close', '0.002'));
  progress(h, 'ended', '0', 3, 3);
  assert.deepEqual(positions(h), ['0.011', '0.021']);
}));

test('分时计划结构步长变化仍转人工核对', () => fixture(async h => {
  seed(h);
  quote(h, 'close', true);
  await start(h, 'close');
  const bnInst = h.binance.instruments.get(symbol)!;
  bnInst.quantityStep = '0.002';
  bnInst.catalogVersion = 'v-step-changed';
  await h.ex.tickNative();
  progress(h, 'review', '0.009', 0, 0);
  assert.match(rule(h).note, /步长/);
}));

test('分时发送前瞬时失败（读失败超时、临发快照过期、重启取消未发任务）恢复等待且冷却封顶 15 秒', () => fixture(async h => {
  seed(h);
  quote(h, 'close', true);
  await start(h, 'close', { intervalSec: 300 });

  // 1. guardLead 持续读失败直至任务超时 -> native_pre_send，15s 冷却
  const j1 = await accept(h, 'close');
  h.binance.inject({ operation: 'account', mode: 'read-fail', times: 100 });
  const r1 = await settle(h, j1, { ticks: 65, stepMs: 1_000 });
  assert.deepEqual([r1.status, r1.endCode], ['failed', 'native_pre_send']);
  await h.ex.tickNative();
  assert.equal(h.binance.arrived.place, 0);
  progress(h, 'holding', '0.009', 0, 1);
  assert.equal(rule(h).nextAt! - h.clock.now, 15_000);
  h.binance.clearFaults();

  // 2. beforeSend 临发超期（deadlineAt）-> native_pre_send，15s 冷却
  h.advance(15_000);
  const j2 = await accept(h, 'close');
  const origPlace = h.binance.place.bind(h.binance);
  h.binance.place = async (account, req, opts) => {
    h.binance.place = origPlace;
    h.advance(60_001);
    return origPlace(account, req, opts);
  };
  await reconcile(h, j2, 'failed');
  assert.equal(h.ex.jobView(j2).endCode, 'native_pre_send');
  assert.equal(h.binance.arrived.place, 0);
  progress(h, 'holding', '0.009', 0, 2);
  assert.equal(rule(h).nextAt! - h.clock.now, 15_000);

  // 3. 重启取消 0-op accepted 任务 -> native_pre_send，15s 冷却
  h.advance(15_000);
  const j3 = await accept(h, 'close');
  restart(h);
  assert.equal(h.ex.jobView(j3).status, 'failed');
  assert.equal(h.ex.jobView(j3).endCode, 'native_pre_send');
  await h.ex.tickNative();
  progress(h, 'holding', '0.009', 0, 3);
  assert.equal(rule(h).nextAt! - h.clock.now, 15_000);

  // 4. 真实成交仍遵守完整 300 秒间隔
  h.advance(15_000);
  await reconcile(h, await accept(h, 'close'));
  progress(h, 'holding', '0.005', 1, 4);
  assert.equal(rule(h).nextAt! - h.clock.now, 300_000);
}));

test('分时临发账户绑定失效属于安全红线，转人工而非自动重试', () => fixture(async h => {
  seed(h);
  quote(h, 'close', true);
  await start(h, 'close');
  const id = await accept(h, 'close');
  const origPlace = h.binance.place.bind(h.binance);
  const bnConn: VenueConnector = h.binance;
  h.binance.place = async (...args) => {
    h.binance.place = origPlace;
    bnConn.matchesBinding = () => false;
    try { return await origPlace(...args); } finally { delete bnConn.matchesBinding; }
  };
  await reconcile(h, id, 'failed');
  assert.equal(h.ex.jobView(id).endCode, null);
  assert.equal(h.binance.arrived.place, 0);
  progress(h, 'review', '0.009', 0, 1);
}));

test('分时预览期间动态限额与开仓最小额变化自动重算完成预览，步长变化仍拒绝', () => fixture(async h => {
  seed(h);
  quote(h, 'close', true);
  const orig = h.binance.instrument.bind(h.binance);

  // 1. quantity_range: 首次读取后 maxQuantity 下调，planPair 触发 quantity_range 并自动重算为 0.003
  let reads = 0;
  h.binance.instrument = async (sym, opts) => {
    reads++;
    if (reads === 2) {
      const inst = h.binance.instruments.get(sym)!;
      inst.maxQuantity = '0.003';
      inst.catalogVersion = 'v-timed-dyn-1';
    }
    return orig(sym, opts);
  };
  const closePlan = await h.ex.nativePreview(ticket('close'), SESSION);
  assert.ok('native' in closePlan.intent);
  assert.equal(closePlan.intent.native!.quantity, '0.003');

  // 2. min_notional: 开仓首批因 minNotional 上调触发重算，在可用上限内自动收敛到新批量
  quote(h, 'open', true);
  const bnInst = h.binance.instruments.get(symbol)!;
  bnInst.maxQuantity = '0.002';
  bnInst.minNotional = '5';
  let minReads = 0;
  h.binance.instrument = async (sym, opts) => {
    minReads++;
    if (minReads === 2) {
      bnInst.maxQuantity = '0.004';
      bnInst.minNotional = '250';
      bnInst.catalogVersion = 'v-timed-min-2';
    }
    return orig(sym, opts);
  };
  const openPlan = await h.ex.nativePreview(ticket('open', { totalQuantity: '0.006', maxQuantity: '0.004' }), SESSION);
  assert.ok('native' in openPlan.intent);
  assert.equal(openPlan.intent.native!.quantity, '0.003');

  // 3. step 变化：即使触发 quantity_range 重试也立刻拒绝 native_instrument
  bnInst.minNotional = '5';
  bnInst.maxQuantity = '100';
  let stepReads = 0;
  h.binance.instrument = async (sym, opts) => {
    stepReads++;
    if (stepReads === 2) {
      bnInst.maxQuantity = '0.003';
      bnInst.quantityStep = '0.002';
      bnInst.catalogVersion = 'v-timed-step-3';
    }
    return orig(sym, opts);
  };
  await assert.rejects(h.ex.nativePreview(ticket('open', { totalQuantity: '0.008', maxQuantity: '0.004' }), SESSION), { code: 'native_instrument' });
}));

test('有底仓的分时开仓未成交时按规则身份监控，触发只减并暂停原规则', () => fixture(async h => {
  seed(h, '0.03', '0.03');
  quote(h, 'open', false);
  await start(h, 'open');
  await h.ex.tickNative();
  const initial = await h.ex.refreshNativePortfolio();
  const pair = initial.portfolio.pairs[0]!;
  assert.equal(pair.ruleId, rule(h).id);
  assert.equal(rule(h).held, '0');
  assert.equal(pair.adlStatus, 'monitoring');
  assert.equal(pair.increaseBaselineId, undefined);
  h.binance.setPosition(SIM_ACCOUNTS.binance, symbol, 'long', '0.02', '80000');
  const updated = await h.ex.refreshNativePortfolio();
  assert.equal(updated.adl.incidents[0]?.pausedRuleId, pair.ruleId);
  assert.equal(rule(h).phase, 'review');
  assert.deepEqual(positions(h), ['0.02', '0.02']);
}));

async function increaseTicket(h: Harness) {
  seed(h, '0.03', '0.03');
  quote(h, 'open', true);
  const pair = (await h.ex.refreshNativePortfolio()).portfolio.pairs[0]!;
  assert.ok(pair.increaseBaselineId);
  return { ...ticket('open', { totalQuantity: '0.006' }),
    increase: { baselineId: pair.increaseBaselineId, held: pair.matchedQuantity } };
}

test('配对分时加仓从底仓续加，部分成交只记新增，跨重启等待完整读仓，尾批不重发', () => fixture(async h => {
  const input = await increaseTicket(h);
  const plan = await h.ex.nativePreview(input, SESSION);
  const cmd = command(plan.id);
  h.ex.startNative(cmd, SESSION);
  assert.equal(h.ex.startNative(cmd, SESSION).duplicate, true);
  quote(h, 'open', false);
  await h.ex.tickNative();
  progress(h, 'waiting', '0', 0, 0);
  quote(h, 'open', true);
  const first = await accept(h, 'open');
  h.binance.inject({ operation: 'place', mode: 'partial', filled: '0.003' });
  await reconcile(h, first);
  progress(h, 'waiting', '0.003', 1, 1);
  assert.deepEqual(positions(h), ['0.033', '0.033']);
  restart(h);
  h.advance(15_000);
  await h.ex.tickNative();
  progress(h, 'waiting', '0.003', 1, 1);
  assert.match(rule(h).note, /持仓刷新/);
  await h.ex.refreshNativePortfolio();
  const tail = await accept(h, 'open', '0.003');
  await reconcile(h, tail);
  progress(h, 'ended', '0.006', 2, 2);
  assert.deepEqual(positions(h), ['0.036', '0.036']);
  assert.deepEqual([h.binance.arrived.place, h.bybit.arrived.place], [2, 2]);
}));

test('配对分时加仓在启动事务重新核实原基线，拒绝换仓或伪造底仓', () => fixture(async h => {
  const input = await increaseTicket(h);
  await assert.rejects(h.ex.nativePreview({ ...input, increase: { ...input.increase, held: '0.02' } }, SESSION), { code: 'native_increase_changed' });
  const plan = await h.ex.nativePreview(input, SESSION);
  seed(h, '0.04', '0.04');
  await h.ex.refreshNativePortfolio();
  assert.throws(() => h.ex.startNative(command(plan.id), SESSION), { code: 'native_increase_changed' });
  assert.equal(h.ex.nativeState().rules.length, 0);
}));

test('单次、分时开平与配对加仓可选挂单腿，未授权或不支持的场所拒绝', () => {
  const increase = { baselineId: randomUUID(), held: '1' };
  const input = { ...ticket('open'), increase, shortVenue: 'okx', firstLegMaker: true };
  for (const makerLeadSide of ['long', 'short']) {
    const parsed = parseNativeTicket({ ...input, makerLeadSide });
    const [lead, hedge] = nativeIntent(parsed, ['10', '20']).legs;
    assert.deepEqual([lead.side, lead.orderType, lead.priceBound, hedge.priceBound],
      [makerLeadSide, 'local-chase', makerLeadSide === 'short' ? '20' : '10', makerLeadSide === 'short' ? '10' : '20']);
  }
  assert.throws(() => parseNativeTicket({ ...input, makerLeadSide: 'other' }), { code: 'invalid_value' });
  for (const changes of [{ shortVenue: 'bybit' }, { firstLegMaker: false }]) {
    assert.throws(() => parseNativeTicket({ ...input, makerLeadSide: 'short', ...changes }), { code: 'native_maker' });
  }
  for (const action of ['open', 'close'] as const) {
    const base = { ...ticket(action), firstLegMaker: true, makerLeadSide: 'short', shortVenue: 'bitget' };
    for (const row of [base, { ...base, quantity: '1', automation: undefined }]) {
      const [lead, peer] = nativeIntent(parseNativeTicket(row)).legs;
      assert.deepEqual([lead.venue, lead.orderType, peer.venue, peer.orderType], ['bitget', 'local-chase', 'binance', 'market']);
    }
  }
  assert.throws(() => parseNativeTicket({ ...ticket('open'), firstLegMaker: true }), { code: 'native_maker' });
  assert.throws(() => parseNativeTicket({ ...ticket('close'), increase }), { code: 'native_increase' });
});

async function bitgetPair(run: (h: Harness, bitget: SimulatedVenue) => Promise<void>) {
  const h = createHarness({ nativeSpread: true });
  h.ex.close();
  const now = () => h.clock.now, bitget = new SimulatedVenue('bitget', now);
  bitget.listInstrument(h.binance.instruments.get(symbol)!, { bid: '99000', ask: '99001' });
  h.binance.setBook(symbol, { bid: '102000', ask: '102001' });
  bitget.openAccount('BG1114', { [symbol]: 'one-way' });
  h.ex = createExecutor({ store: h.store, now, nativeRules: createNativeRules, connectors: [bitget, h.binance] });
  try {
    assert.ok(h.ex.acquire());
    h.ex.registerAccount(SIM_BINDINGS[0]!);
    h.ex.registerAccount({ venue: 'bitget', environment: 'simulated', accountId: 'BG1114', accountMode: 'one-way', credentialVersion: 1 });
    await run(h, bitget);
  } finally { h.ex.close(); h.dispose(); }
}
const bgTicket = { symbol, longVenue: 'bitget', shortVenue: 'binance', action: 'open', quantity: '0.01', slippageBps: 20, firstLegMaker: true };

test('Bitget 多配 Binance 空旧票据仍在 Binance 挂，新规则按选择挂单并按 7 + 3 增量市价对冲及只减平仓', () => bitgetPair(async (h, bg) => {
  h.advance(300_000); // 整点平仓保护窗外
  const legacy = await h.ex.nativePreview(bgTicket, SESSION);
  assert.equal(legacy.legs[0]!.venue, 'binance');
  const plan = await h.ex.nativePreview({ ...bgTicket, makerLeadSide: 'long',
    automation: { openPercent: '1', closePercent: '0.2', rounds: 1, maxLegUsdt: '1500' } }, SESSION);
  h.ex.startNative(command(plan.id), SESSION);
  const raw = JSON.parse(String(h.store.db.prepare('SELECT json FROM native_spread_rules').get()!.json));
  assert.deepEqual([raw.phase, raw.makerGuard, raw.selectedMaker.side], ['review', undefined, 'long']);
  const generation = raw.selectedMaker.resume.generation;
  assert.equal(decodeRule(JSON.stringify(raw), 0, generation + 1).ticket.makerLeadSide, 'long');
  assert.equal(decodeRule(JSON.stringify(raw), 0, generation + 2).phase, 'review');
  for (const change of [{ selectedMaker: undefined }, { selectedMaker: { ...raw.selectedMaker, side: 'short' } },
    { principals: [...raw.principals].reverse() }]) {
    assert.equal(decodeRule(JSON.stringify({ ...raw, ...change }), 0, generation).phase, 'review');
  }
  const id = await accept(h, 'open', '0.01');
  await h.ex.tickJobs();
  const first = [...bg.orders.values()][0]!.request;
  assert.deepEqual([first.timeInForce, first.side, first.limitPrice, h.binance.calls.place], ['gtx', 'buy', '99000', 0]);
  bg.fillResting(first.clientOrderId, '0.007');
  bg.inject({ operation: 'query', mode: 'read-fail' });
  await h.ex.tickJobs();
  assert.equal(h.binance.calls.place, 0);
  await h.ex.tickJobs();
  assert.equal(h.binance.position(SIM_ACCOUNTS.binance, symbol, 'short'), '0.007');
  bg.fillResting(first.clientOrderId, '0.003');
  await reconcile(h, id);
  assert.deepEqual([...h.binance.orders.values()].map(o => [o.request.type, o.request.quantity]), [['market', '0.007'], ['market', '0.003']]);
  h.advance(4_000); // Bitget REST 行情复查间隔
  h.binance.setBook(symbol, { bid: '98998', ask: '98999' });
  const close = await accept(h, 'close', '0.01');
  await h.ex.tickJobs();
  const exit = [...bg.orders.values()][1]!.request;
  assert.deepEqual([exit.timeInForce, exit.side, exit.reduceOnly], ['gtx', 'sell', true]);
  bg.fillResting(exit.clientOrderId, '0.01');
  await reconcile(h, close);
  assert.equal(rule(h).phase, 'ended');
  assert.equal(h.binance.position(SIM_ACCOUNTS.binance, symbol, 'short'), '0');
  assert.equal(bg.position('BG1114', symbol, 'long'), '0');
}));

for (const uncertain of [false, true]) test('原生改价仅在撤单核清后立即重挂，增量对冲完成不等下一轮 · ' + (uncertain ? '未核' : '已核'), () => bitgetPair(async (h, bg) => {
  const plan = await h.ex.nativePreview(bgTicket, SESSION);
  const id = h.ex.confirm(command(plan.id), SESSION).job.id;
  await h.ex.tickJobs();
  const first = [...h.binance.orders.values()][0]!;
  h.binance.fillResting(first.request.clientOrderId, '0.007');
  await h.ex.tickJobs();
  assert.equal(bg.arrived.place, 1);
  const stop = new AbortController();
  const loop = h.ex.nativeLoop({ stopped: () => stop.signal.aborted, async pause(_ms, signal) {
    const combined = signal ? AbortSignal.any([stop.signal, signal]) : stop.signal;
    if (!combined.aborted) await new Promise<void>(resolve => combined.addEventListener('abort', () => resolve(), { once: true }));
  } });
  try {
    h.advance(4_000);
    h.binance.setBook(symbol, { bid: '101999', ask: '102000' });
    if (uncertain) h.binance.inject({ operation: 'cancel', mode: 'lost-response' });
    await h.ex.tickJobs();
    assert.equal(h.binance.arrived.cancel, 1);
    for (let n = 0; n < (uncertain ? 5 : 100) && h.binance.arrived.place < 2; n++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(h.binance.arrived.place, uncertain ? 1 : 2);
    if (uncertain) return;
    const next = [...h.binance.orders.values()][1]!.request;
    assert.equal(next.quantity, '0.003');
    h.binance.fillResting(next.clientOrderId, next.quantity);
    await h.ex.tickJobs();
    for (let n = 0; n < 100 && h.ex.jobView(id).status !== 'completed'; n++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(h.ex.jobView(id).status, 'completed');
    assert.deepEqual([...bg.orders.values()].map(o => o.filled), ['0.007', '0.003']);
  } finally { stop.abort(); await loop; }
}));

test('Bitget 同号异主停止查撤且不对冲，重启后仅允许有记录的人工交接', () => bitgetPair(async (h, bg) => {
  const plan = await h.ex.nativePreview({ ...bgTicket, makerLeadSide: 'long' }, SESSION);
  const id = h.ex.confirm(command(plan.id), SESSION).job.id;
  await h.ex.tickJobs();
  let reads = 0;
  bg.query = async () => { reads++; throw new OrderOwnerConflict('read-failed', '另一客户订单号'); };
  h.ex.requestStop(id, randomUUID(), SESSION);
  await h.ex.tickJobs();
  assert.equal(h.ex.jobView(id).nativeManualOnly, true);
  h.ex.close();
  h.ex = createExecutor({ store: h.store, now: () => h.clock.now, nativeRules: createNativeRules, connectors: [bg, h.binance] });
  assert.ok(h.ex.acquire());
  await h.ex.tickJobs();
  assert.equal(h.ex.jobView(id).locked, true);
  assert.throws(() => h.ex.acknowledge(id, randomUUID(), SESSION), { code: 'native_review_changed' });
  const after = h.ex.acknowledge(id, randomUUID(), SESSION, h.ex.jobView(id).nativeReview);
  assert.equal(after.locked, false);
  assert.ok(after.events.some(e => e.type === 'native-order-manually-handled'));
  assert.equal(after.legs[0]!.operation!.state, 'open');
  assert.deepEqual([reads, bg.arrived.place, bg.calls.cancel, h.binance.arrived.place], [1, 1, 0, 0]);
}));

test('Bitget 无编号受理后首查异主在发送事务内冻结，不再自动查撤或对冲', () => bitgetPair(async (h, bg) => {
  const plan = await h.ex.nativePreview({ ...bgTicket, makerLeadSide: 'long' }, SESSION);
  const id = h.ex.confirm(command(plan.id), SESSION).job.id;
  const place = bg.place.bind(bg);
  bg.place = async (...args) => {
    await place(...args);
    throw new OrderOwnerConflict('uncertain', '逐笔异主');
  };
  await h.ex.tickJobs();
  h.advance(90_000);
  await h.ex.tickJobs();
  const job = h.ex.jobView(id);
  assert.deepEqual([job.status, job.nativeManualOnly, job.locked], ['attention', true, true]);
  assert.deepEqual([bg.arrived.place, bg.calls.query, bg.calls.cancel, h.binance.arrived.place], [1, 0, 0, 0]);
}));

test('Bitget 挂单的活动时标和逐笔正量抵御旧零撤，重启只按所见下限核原单', () => bitgetPair(async (h, bg) => {
  const plan = await h.ex.nativePreview({ ...bgTicket, makerLeadSide: 'long' }, SESSION);
  const id = h.ex.confirm(command(plan.id), SESSION).job.id;
  await h.ex.tickJobs();
  const first = [...bg.orders.values()][0]!, at = h.clock.now;
  const read = bg.query.bind(bg);
  const cancel = bg.cancel.bind(bg);
  bg.cancel = async (...args) => {
    args[2].beforeSend();
    return { ...(await read(...args))!, status: 'canceled', terminal: true, updatedAt: at - 1 };
  };
  bg.setBook(symbol, { bid: '98999', ask: '99001' });
  h.advance(4_000);
  await h.ex.tickJobs();
  assert.match(h.ex.jobView(id).legs[0]!.operation!.note!, /时标/);
  assert.equal(first.status, 'new');
  bg.query = async () => { throw new OrderFillFloor('read-failed', '明细待核', first.remoteId, { updatedAt: at, filledQuantity: '0.007' }); };
  await h.ex.tickJobs();
  bg.query = async (...args) => ({ ...(await read(...args))!, status: 'canceled', terminal: true, updatedAt: h.clock.now });
  bg.cancel = cancel;
  h.ex.close();
  h.ex = createExecutor({ store: h.store, now: () => h.clock.now, nativeRules: createNativeRules, connectors: [bg, h.binance] });
  assert.ok(h.ex.acquire());
  await h.ex.tickJobs();
  assert.equal(h.ex.jobView(id).legs[0]!.operation!.state, 'open');
  assert.deepEqual([bg.arrived.place, h.binance.arrived.place], [1, 0]);
  bg.fillResting(first.request.clientOrderId, first.request.quantity);
  bg.query = read;
  await h.ex.tickJobs();
  await h.ex.tickJobs();
  assert.deepEqual([bg.arrived.place, h.binance.arrived.place], [1, 1]);
  assert.equal(h.ex.jobView(id).legs[1]!.filledQuantity, '0.01');
}));

test('Bitget 挂单回执丢失且核单失败时拒绝释放与调平，原号确认后可交接', () => bitgetPair(async (h, bg) => {
  const plan = await h.ex.nativePreview({ ...bgTicket, makerLeadSide: 'long' }, SESSION);
  const id = h.ex.confirm(command(plan.id), SESSION).job.id;
  bg.inject({ operation: 'place', mode: 'lost-response' });
  await h.ex.tickJobs();
  const order = [...bg.orders.values()][0]!.request;
  bg.fillResting(order.clientOrderId, order.quantity);
  bg.inject({ operation: 'query', mode: 'read-fail', times: 2 });
  h.advance(200_000);
  await h.ex.tickJobs();
  const job = h.ex.jobView(id);
  assert.deepEqual([job.status, job.nativeOrderPending, job.locked], ['attention', true, true]);
  assert.throws(() => h.ex.acknowledge(id, randomUUID(), SESSION), { code: 'native_order_pending' });
  const view = await h.ex.refreshNativePortfolio();
  const single = view.portfolio.unmatched[0]!.single!;
  assert.match(single.reason!, /待核/);
  await assert.rejects(h.ex.nativePreview({ single: { source: 'bitget', target: 'binance', method: 'add',
    baselineId: single.baselineId, quantity: '0.01', slippageBps: 20 } }, SESSION), { code: 'symbol_locked' });
  await h.ex.tickJobs();
  assert.equal(h.ex.jobView(id).legs[0]!.filledQuantity, '0.01');
  assert.equal(h.ex.acknowledge(id, randomUUID(), SESSION).locked, false);
  assert.equal(bg.arrived.place, 1);
  assert.equal(h.binance.arrived.place, 0);
}));

test('Binance 首腿已成、Bitget 市价仅回执，撤单五次后重启按原号核实，不重发不自动解除人工处理', () => bitgetPair(async (h, bg) => {
  const plan = await h.ex.nativePreview({ ...bgTicket, quantity: '0.003' }, SESSION);
  const id = h.ex.confirm(command(plan.id), SESSION).job.id;
  await h.ex.tickJobs();
  const lead = [...h.binance.orders.values()][0]!.request;
  h.binance.fillResting(lead.clientOrderId, lead.quantity);
  const place = bg.place.bind(bg), query = bg.query.bind(bg);
  bg.place = async (...args) => ({ ...await place(...args), status: 'acknowledged', filledQuantity: '0', averagePrice: null, terminal: false });
  bg.query = async () => { throw new VenueError('read-failed', '统一账户分页不是有效列表'); };
  bg.inject({ operation: 'cancel', mode: 'lost-response', times: 5 });
  await h.ex.tickJobs();
  const hedge = [...bg.orders.values()][0]!;
  assert.deepEqual([hedge.request.type, hedge.filled], ['market', '0.003']);
  h.advance(60_000);
  for (let i = 0; i <= 5; i++) { await h.ex.tickJobs(); h.advance(10_000); }
  const stuck = h.ex.jobView(id);
  assert.match(stuck.reason!, /对冲腿撤单 5 次仍未确认.*活动挂单 0 笔/);
  assert.deepEqual([stuck.status, stuck.nativeOrderPending, stuck.legs[1]!.filledQuantity], ['attention', true, '0']);
  assert.throws(() => h.ex.acknowledge(id, randomUUID(), SESSION), { code: 'native_order_pending' });
  h.ex.close();
  bg.query = query;
  h.ex = createExecutor({ store: h.store, now: () => h.clock.now, nativeRules: createNativeRules, connectors: [bg, h.binance] });
  assert.ok(h.ex.acquire());
  await h.ex.tickJobs();
  const after = h.ex.jobView(id);
  assert.match(after.reason!, /^原委托后续已核清/);
  assert.deepEqual([after.status, after.locked, after.nativeOrderPending, after.legs[1]!.operation?.remoteId],
    ['attention', true, undefined, hedge.remoteId]);
  assert.deepEqual(after.legs.map(l => l.filledQuantity), ['0.003', '0.003']);
  assert.equal(h.ex.acknowledge(id, randomUUID(), SESSION).locked, false);
  assert.deepEqual([h.binance.arrived.place, bg.arrived.place, bg.calls.cancel], [1, 1, 5]);
}));

async function pendingBitgetClose(h: Harness, bg: SimulatedVenue, side: 'long' | 'short', filled: string) {
  h.advance(300_000);
  const long = side === 'long';
  bg.setPosition('BG1114', symbol, side, '0.02');
  h.binance.setPosition(SIM_ACCOUNTS.binance, symbol, long ? 'short' : 'long', '0.02');
  if (long) h.binance.setBook(symbol, { bid: '98998', ask: '98999' });
  const plan = await h.ex.nativePreview({ ...bgTicket, action: 'close', makerLeadSide: side,
    longVenue: long ? 'bitget' : 'binance', shortVenue: long ? 'binance' : 'bitget' }, SESSION);
  const confirm = command(plan.id), id = h.ex.confirm(confirm, SESSION).job.id;
  const place = bg.place.bind(bg), query = bg.query.bind(bg);
  bg.place = async (...args) => ({ ...await place(...args), status: 'acknowledged' });
  bg.query = async () => { throw new VenueError('read-failed', 'Bitget 统一账户委托持仓方向不符'); };
  await h.ex.tickJobs();
  const first = [...bg.orders.values()][0]!;
  assert.deepEqual([first.request.side, first.request.timeInForce, first.request.reduceOnly], [long ? 'sell' : 'buy', 'gtx', true]);
  if (filled !== '0') bg.fillResting(first.request.clientOrderId, filled);
  bg.inject({ operation: 'cancel', mode: 'lost-response', times: 5 });
  h.advance(60_000);
  for (let n = 0; n <= 5; n++) { await h.ex.tickJobs(); h.advance(10_000); }
  const stuck = h.ex.jobView(id);
  assert.match(stuck.reason!, /首腿撤单 5 次仍未确认.*活动挂单 0 笔/);
  assert.match(stuck.legs[0]!.operation!.note!, /委托持仓方向不符/);
  assert.deepEqual([stuck.status, stuck.nativeOrderPending, stuck.locked], ['attention', true, true]);
  assert.throws(() => h.ex.acknowledge(id, randomUUID(), SESSION), { code: 'native_order_pending' });
  const lookups: unknown[] = [];
  bg.query = async (binding, request, options) => {
    lookups.push([binding.accountId, request.clientOrderId, options.remoteId]);
    return query(binding, request, options);
  };
  const reboot = () => {
    h.ex.close();
    h.ex = createExecutor({ store: h.store, now: () => h.clock.now, nativeRules: createNativeRules, connectors: [bg, h.binance] });
    assert.ok(h.ex.acquire());
  };
  return { id, confirm, reboot, lookups, original: ['BG1114', first.request.clientOrderId, first.remoteId] };
}

test('Bitget 平多平空首腿五撤待核，升级自动查原号，零撤、部分撤和全成均不重发或自动对冲', async () => {
  for (const side of ['long', 'short'] as const) for (const filled of ['0', '0.003', '0.01']) await bitgetPair(async (h, bg) => {
    const { id, confirm, reboot, lookups, original } = await pendingBitgetClose(h, bg, side, filled);
    reboot();
    bg.inject({ operation: 'query', mode: 'not-found' });
    await h.ex.tickJobs();
    assert.equal(h.ex.jobView(id).nativeOrderPending, true);
    assert.equal(h.ex.confirm(confirm, SESSION).duplicate, true);
    await h.ex.tickJobs();
    const result = h.ex.jobView(id);
    assert.deepEqual([result.status, result.locked, result.nativeOrderPending], ['attention', true, undefined]);
    assert.deepEqual(result.legs.map(leg => leg.filledQuantity), [filled, '0']);
    assert.equal(result.legs[0]!.operation!.state, filled === '0.01' ? 'filled' : 'canceled');
    assert.match(result.reason!, /原委托后续已核清，未自动补单/);
    reboot();
    await h.ex.tickJobs();
    assert.deepEqual(lookups, [original, original]);
    assert.deepEqual([bg.calls.place, bg.calls.cancel, h.binance.calls.place], [1, 5, 0]);
    assert.equal(h.ex.jobView(id).legs[0]!.filledQuantity, filled);
    assert.equal(h.ex.acknowledge(id, randomUUID(), SESSION).locked, false);
  });
});

function legacyBitgetHandoff(h: Harness, id: string, checks = 3) {
  // 旧版允许先接管再查三次，当前版已禁止带着可查的原单交接。
  const at = h.clock.now, db = h.store.db;
  db.prepare("UPDATE jobs SET json=json_set(json,'$.acknowledgedAt',?) WHERE id=?").run(at, id);
  db.prepare('DELETE FROM locks WHERE job_id=?').run(id);
  db.prepare("UPDATE operations SET json=json_set(json,'$.ackSettledAt',?,'$.ackReconcileChecks',?,'$.ackReconcileAt',?) WHERE job_id=?")
    .run(checks === 3 ? at : null, checks, at, id);
  return at;
}

test('Bitget 已交接的旧平仓原单复核耗尽后只补一轮，重启不重置次数也不重下单', async () => {
  for (const recover of [true, false]) await bitgetPair(async (h, bg) => {
    const { id, reboot, lookups, original } = await pendingBitgetClose(h, bg, 'short', '0.003');
    const at = legacyBitgetHandoff(h, id);
    bg.inject({ operation: 'query', mode: 'read-fail', times: recover ? 1 : 10 });
    reboot();
    await h.ex.tickJobs();
    assert.equal(h.ex.jobView(id).nativeOrderPending, true);
    for (let n = 0; n < 4; n++) { reboot(); h.advance(15_000); await h.ex.tickJobs(); }
    assert.deepEqual(lookups, Array(recover ? 2 : 3).fill(original));
    const after = h.ex.jobView(id);
    assert.deepEqual([after.status, after.acknowledgedAt, after.locked], ['attention', at, false]);
    assert.equal(after.nativeOrderPending, recover ? undefined : true);
    assert.deepEqual(after.legs.map(leg => leg.filledQuantity), [recover ? '0.003' : '0', '0']);
    const op = JSON.parse(String(h.store.db.prepare('SELECT json FROM operations WHERE job_id=?').get(id)!.json));
    assert.equal(op.nativePositionPending, recover ? true : undefined);
    assert.deepEqual([bg.calls.place, bg.calls.cancel, h.binance.calls.place], [1, 5, 0]);
  });
});

test('Bitget 旧平仓原单等原户恢复再复核，查询中换绑不能采纳迟到回报或重置预算', () => bitgetPair(async (h, bg) => {
  const { id, reboot, lookups, original } = await pendingBitgetClose(h, bg, 'long', '0.01');
  legacyBitgetHandoff(h, id);
  const bind = (accountId: string) => h.ex.registerAccount({ venue: 'bitget', environment: 'simulated',
    accountId, accountMode: 'one-way', credentialVersion: 1 });
  bind('other');
  reboot();
  for (let n = 0; n < 4; n++) { h.advance(15_000); await h.ex.tickJobs(); }
  assert.equal(lookups.length, 0);
  const query = bg.query.bind(bg);
  bg.query = async (...args) => {
    const found = await query(...args);
    bind('other');
    return found;
  };
  for (let n = 0; n < 4; n++) {
    bind('BG1114');
    reboot();
    h.advance(15_000);
    await h.ex.tickJobs();
  }
  assert.deepEqual(lookups, [original, original, original]);
  const result = h.ex.jobView(id);
  assert.deepEqual([result.nativeOrderPending, result.legs[0]!.filledQuantity, result.nativeReview], [true, '0', undefined]);
  assert.deepEqual([bg.calls.place, bg.calls.cancel, h.binance.calls.place], [1, 5, 0]);
}));

test('Bitget 旧平仓原单剩一次查询时等原户，换绑丢弃迟到回报，重启不再分配次数', async () => {
  for (const switched of [true, false]) await bitgetPair(async (h, bg) => {
    const { id, reboot, lookups, original } = await pendingBitgetClose(h, bg, 'long', '0.003');
    legacyBitgetHandoff(h, id, 2);
    const bind = (accountId: string) => h.ex.registerAccount({ venue: 'bitget', environment: 'simulated',
      accountId, accountMode: 'one-way', credentialVersion: 1 });
    bind('other');
    reboot();
    h.advance(15_000);
    await h.ex.tickJobs();
    assert.equal(lookups.length, 0);
    bind('BG1114');
    const query = bg.query.bind(bg);
    bg.query = async (...args) => {
      const found = await query(...args);
      if (switched) bind('other');
      return found;
    };
    await h.ex.tickJobs();
    assert.deepEqual(lookups, [original]);
    bg.query = query;
    bind('BG1114');
    for (let n = 0; n < 2; n++) { reboot(); h.advance(15_000); await h.ex.tickJobs(); }
    assert.deepEqual(lookups, [original]);
    assert.equal(h.ex.jobView(id).legs[0]!.filledQuantity, switched ? '0' : '0.003');
    assert.equal(h.ex.jobView(id).nativeOrderPending, switched ? true : undefined);
    assert.deepEqual([bg.calls.place, bg.calls.cancel, h.binance.calls.place], [1, 5, 0]);
  });
});

test('Bitget 已交接旧原单正成交或下限写入中断，重启后旧零撤不能结清', async () => {
  for (const failure of ['event', 'floor']) await bitgetPair(async (h, bg) => {
    const { id, reboot } = await pendingBitgetClose(h, bg, 'long', '0.003');
    legacyBitgetHandoff(h, id);
    reboot();
    const db = h.store.db, query = bg.query.bind(bg);
    const order = [...bg.orders.values()][0]!;
    let interrupted = 0;
    db.function('fail_recheck_once', () => Number(interrupted++ === 0));
    const trigger = failure === 'event' ? "INSERT ON events WHEN NEW.type='operation-reconciled'"
      : "UPDATE ON operations WHEN json_extract(NEW.json,'$.cancelEvidence.filledQuantity')='0.003'";
    db.exec(`CREATE TEMP TRIGGER interrupt_recheck BEFORE ${trigger} AND fail_recheck_once()
      BEGIN SELECT RAISE(ABORT, '模拟原单复核写入失败'); END`);
    if (failure === 'floor') bg.query = async () => {
      throw new OrderFillFloor('read-failed', '逐笔待核', order.remoteId, { filledQuantity: order.filled, updatedAt: order.updatedAt });
    };
    await h.ex.tickJobs();
    assert.ok(interrupted > 0);
    const saved = JSON.parse(String(db.prepare('SELECT json FROM operations WHERE job_id=?').get(id)!.json));
    assert.deepEqual([saved.filledQuantity, saved.cancelEvidence?.filledQuantity, saved.cancelEvidence?.updatedAt],
      ['0', '0.003', order.updatedAt]);
    assert.equal(h.ex.jobView(id).nativeOrderPending, true);
    reboot();
    bg.query = async (...args) => ({ ...(await query(...args))!, filledQuantity: '0', averagePrice: null, updatedAt: order.updatedAt - 1 });
    h.advance(15_000);
    await h.ex.tickJobs();
    assert.equal(h.ex.jobView(id).nativeOrderPending, true);
    bg.query = query;
    h.advance(15_000);
    await h.ex.tickJobs();
    const after = h.ex.jobView(id);
    assert.deepEqual([after.nativeOrderPending, after.legs[0]!.filledQuantity], [undefined, '0.003']);
    assert.equal(after.events.filter(e => e.type === 'operation-reconciled').length, 2);
    assert.deepEqual([bg.calls.place, bg.calls.cancel, h.binance.calls.place], [1, 5, 0]);
  });
});

test('Bitget 交接旧平仓缺交易所号时只查原客户号，连续查无不算未送达', async () => {
  for (const found of [true, false]) await bitgetPair(async (h, bg) => {
    const { id, reboot, lookups, original } = await pendingBitgetClose(h, bg, 'short', '0.003');
    legacyBitgetHandoff(h, id);
    h.store.db.prepare(`UPDATE operations SET state='unknown',
      json=json_set(json,'$.state','unknown','$.remoteId',null,'$.venueStatus',null) WHERE job_id=?`).run(id);
    bg.inject({ operation: 'query', mode: 'not-found', times: found ? 1 : 5 });
    for (let n = 0; n < 5; n++) { reboot(); h.advance(35_000); await h.ex.tickJobs(); }
    assert.deepEqual(lookups, Array(found ? 2 : 3).fill(['BG1114', original[1], null]));
    const leg = h.ex.jobView(id).legs[0]!;
    assert.deepEqual([leg.operation!.state, leg.operation!.remoteId, leg.filledQuantity],
      found ? ['canceled', original[2], '0.003'] : ['unknown', null, '0']);
    assert.deepEqual([bg.calls.place, bg.calls.cancel, h.binance.calls.place], [1, 5, 0]);
  });
});

test('Bitget 平仓受理查单或撤单带回成交下限，首写中断后仍拒绝新时标零撤', async () => {
  for (const path of ['place', 'cancel']) await bitgetPair(async (h, bg) => {
    h.advance(300_000);
    bg.setPosition('BG1114', symbol, 'long', '0.02');
    h.binance.setPosition(SIM_ACCOUNTS.binance, symbol, 'short', '0.02');
    h.binance.setBook(symbol, { bid: '98998', ask: '98999' });
    const plan = await h.ex.nativePreview({ ...bgTicket, action: 'close', makerLeadSide: 'long' }, SESSION);
    const id = h.ex.confirm(command(plan.id), SESSION).job.id;
    let interrupted = 0;
    h.store.db.function('fail_first_floor', () => Number(interrupted++ === 0));
    h.store.db.exec(`CREATE TEMP TRIGGER abort_first_floor BEFORE UPDATE ON operations
      WHEN json_extract(NEW.json,'$.cancelEvidence.filledQuantity')='0.003' AND fail_first_floor()
      BEGIN SELECT RAISE(ABORT, '模拟成交下限写入中断'); END`);
    const place = bg.place.bind(bg), cancel = bg.cancel.bind(bg), query = bg.query.bind(bg);
    const disputed = (remoteId: string) => new OrderFillFloor('uncertain', '逐笔待核', remoteId,
      { updatedAt: h.clock.now, filledQuantity: '0.003' });
    if (path === 'place') bg.place = async (...args) => { throw disputed((await place(...args)).remoteId); };
    else bg.cancel = async (...args) => { throw disputed((await cancel(...args)).remoteId); };
    await h.ex.tickJobs();
    if (path === 'cancel') {
      h.ex.requestStop(id, randomUUID(), SESSION);
      await h.ex.tickJobs();
    }
    assert.ok(interrupted > 0);
    const saved = JSON.parse(String(h.store.db.prepare('SELECT json FROM operations WHERE job_id=?').get(id)!.json));
    assert.deepEqual([saved.state, saved.remoteId, saved.filledQuantity, saved.cancelEvidence?.filledQuantity],
      ['open', [...bg.orders.values()][0]!.remoteId, '0', '0.003']);
    h.ex.close();
    h.ex = createExecutor({ store: h.store, now: () => h.clock.now, nativeRules: createNativeRules, connectors: [bg, h.binance] });
    assert.ok(h.ex.acquire());
    bg.query = async (...args) => ({ ...(await query(...args))!, status: 'canceled', terminal: true, updatedAt: h.clock.now + 1 });
    bg.cancel = async (...args) => ({ ...await cancel(...args), updatedAt: h.clock.now + 1 });
    await h.ex.tickJobs();
    const after = h.ex.jobView(id);
    assert.deepEqual([after.locked, after.legs[0]!.operation!.state, bg.calls.place, h.binance.calls.place], [true, 'open', 1, 0]);
  });
});

test('分时平仓选空腿挂买一，成交后多腿市价只减', () => fixture(async h => {
  h.bybit.setPosition(SIM_ACCOUNTS.bybit, symbol, 'long', '0.004');
  h.binance.setPosition(SIM_ACCOUNTS.binance, symbol, 'short', '0.004');
  h.binance.setBook(symbol, { bid: '99998', ask: '99999' });
  h.bybit.setBook(symbol, { bid: '100000', ask: '100001' });
  const plan = await h.ex.nativePreview({ ...ticket('close', { totalQuantity: '0.004' }), longVenue: 'bybit', shortVenue: 'binance',
    firstLegMaker: true, makerLeadSide: 'short' }, SESSION);
  h.ex.startNative(command(plan.id), SESSION);
  restart(h);
  const id = await accept(h, 'close');
  await h.ex.tickJobs();
  const lead = [...h.binance.orders.values()][0]!.request;
  assert.deepEqual([lead.side, lead.timeInForce, lead.reduceOnly, lead.limitPrice], ['buy', 'gtx', true, '99998']);
  h.binance.fillResting(lead.clientOrderId, lead.quantity);
  await reconcile(h, id);
  assert.equal(rule(h).phase, 'ended');
  const hedge = [...h.bybit.orders.values()][0]!.request;
  assert.deepEqual([hedge.type, hedge.side, hedge.reduceOnly], ['market', 'sell', true]);
}));

test('分时开仓显式选择空腿，降级不续跑，重启保留挂单腿，部分成交先对冲已成量', () => fixture(async h => {
  h.binance.setBook(symbol, { bid: '110000', ask: '110001' });
  h.bybit.setBook(symbol, { bid: '99999', ask: '100000' });
  const input = { ...ticket('open', { totalQuantity: '0.004' }), longVenue: 'bybit', shortVenue: 'binance',
    firstLegMaker: true, makerLeadSide: 'short' };
  const plan = await h.ex.nativePreview(input, SESSION);
  assert.deepEqual(plan.legs.map(l => [l.venue, l.side]), [['binance', 'short'], ['bybit', 'long']]);
  h.ex.startNative(command(plan.id), SESSION);
  const raw = JSON.parse(String(h.store.db.prepare('SELECT json FROM native_spread_rules').get()!.json));
  assert.deepEqual([raw.phase, raw.timedPlan, raw.increasePlan, raw.ticket.firstLegMaker], ['review', undefined, undefined, undefined]);
  assert.equal(raw.passiveTimedPlan.makerLeadSide, 'short');
  for (const broken of [{ makerLeadSide: undefined }, { makerLeadSide: 'long' }, { firstLegMaker: false }, { action: 'close' }]) {
    const record = { ...raw, passiveTimedPlan: { ...raw.passiveTimedPlan, ...broken } };
    assert.equal(decodeRule(JSON.stringify(record), 0, null).phase, 'review');
  }
  for (const change of [{ principals: [...raw.principals].reverse() }, { timedPlan: raw.passiveTimedPlan }, { passiveTimedPlan: undefined }]) {
    assert.equal(decodeRule(JSON.stringify({ ...raw, ...change }), 0, null).phase, 'review');
  }
  restart(h);
  assert.equal(rule(h).ticket.makerLeadSide, 'short');
  const job = await accept(h, 'open');
  await h.ex.tickJobs();
  const lead = [...h.binance.orders.values()][0]!.request;
  assert.deepEqual([lead.side, lead.timeInForce, h.bybit.arrived.place], ['sell', 'gtx', 0]);
  h.binance.fillResting(lead.clientOrderId, '0.002');
  h.advance(1_000);
  await h.ex.tickJobs();
  assert.equal(h.bybit.position(SIM_ACCOUNTS.bybit, symbol, 'long'), '0.002');
  h.binance.fillResting(lead.clientOrderId, '0.002');
  await reconcile(h, job);
  progress(h, 'ended', '0.004', 1, 1);
  assert.equal(h.bybit.position(SIM_ACCOUNTS.bybit, symbol, 'long'), '0.004');
  assert.equal(h.binance.position(SIM_ACCOUNTS.binance, symbol, 'short'), '0.004');
}));

test('普通分时挂单的旧版待核标记、缺失授权代次或跨代不能自动复活', () => fixture(async h => {
  quote(h, 'open', true);
  const plan = await h.ex.nativePreview({ ...ticket('open'), firstLegMaker: true, makerLeadSide: 'long' }, SESSION);
  h.ex.startNative(command(plan.id), SESSION);
  const record = () => JSON.parse(String(h.store.db.prepare('SELECT json FROM native_spread_rules').get()!.json));
  const raw = record(), generation = raw.passiveTimedPlan.resume.generation;
  assert.ok(Number.isSafeInteger(generation));
  assert.equal(decodeRule(JSON.stringify(raw), 0, generation + 2).phase, 'review');
  const noEpoch = record();
  delete noEpoch.passiveTimedPlan.resume.generation;
  assert.equal(decodeRule(JSON.stringify(noEpoch), 0, generation).phase, 'review');
  restart(h);
  quote(h, 'open', false);
  await h.ex.tickNative();
  assert.equal(record().passiveTimedPlan.resume.generation, generation + 1);
  const reviewed = { ...record(), alert: { reviewed: true } };
  h.store.db.prepare('UPDATE native_spread_rules SET json=?').run(JSON.stringify(reviewed));
  restart(h);
  quote(h, 'open', true);
  await h.ex.tickNative();
  await h.ex.tickJobs();
  assert.equal(rule(h).phase, 'review');
  assert.equal(rule(h).positionVerified, false);
  assert.equal(h.ex.nativeState().jobs.length, 0);
  assert.deepEqual([h.binance.arrived.place, h.bybit.arrived.place], [0, 0]);
}));

test('分时开仓临发毛价差低于阈值，即使被动价达标也不挂单', () => fixture(async h => {
  quote(h, 'open', true);
  const plan = await h.ex.nativePreview({ ...ticket('open'), firstLegMaker: true, makerLeadSide: 'long' }, SESSION);
  h.ex.startNative(command(plan.id), SESSION);
  const id = await accept(h, 'open');
  quote(h, 'open', false);
  await reconcile(h, id, 'failed');
  progress(h, 'waiting', '0', 0, 1);
  assert.deepEqual([h.binance.arrived.place, h.bybit.arrived.place], [0, 0]);
}));

test('普通分时重挂前重算两腿价差，原单已撤而价差回落时不再发单', () => fixture(async h => {
  quote(h, 'open', true);
  const plan = await h.ex.nativePreview({ ...ticket('open'), firstLegMaker: true, makerLeadSide: 'long' }, SESSION);
  h.ex.startNative(command(plan.id), SESSION);
  const id = await accept(h, 'open');
  await h.ex.tickJobs();
  assert.equal(h.binance.arrived.place, 1);
  h.advance(2_100);
  quote(h, 'open', false);
  h.binance.setBook(symbol, { bid: '99998', ask: '100000' });
  const waiting = await settle(h, id, { ticks: 5 });
  assert.equal(waiting.status, 'running');
  assert.match(waiting.reason ?? '', /价差已越过阈值/);
  assert.equal(h.binance.arrived.cancel, 1);
  assert.deepEqual([h.binance.arrived.place, h.bybit.arrived.place], [1, 0]);
  assert.equal(rule(h).held, '0');
}));

test('空腿挂单的分时加仓跨重启按多空分别核对最低名义额，成交前不对冲，异常底仓或首腿禁止续跑', () => fixture(async h => {
  h.binance.setPosition(SIM_ACCOUNTS.binance, symbol, 'short', '0.03');
  h.bybit.setPosition(SIM_ACCOUNTS.bybit, symbol, 'long', '0.03');
  h.binance.setBook(symbol, { bid: '110000', ask: '110001' });
  h.bybit.setBook(symbol, { bid: '99999', ask: '100000' });
  h.binance.instruments.get(symbol)!.minNotional = '210';
  const pair = (await h.ex.refreshNativePortfolio()).portfolio.pairs[0]!;
  const input = { ...ticket('open', { totalQuantity: '0.006' }), longVenue: 'bybit', shortVenue: 'binance',
    firstLegMaker: true, makerLeadSide: 'short', increase: { baselineId: pair.increaseBaselineId!, held: '0.03' } };
  const plan = await h.ex.nativePreview(input, SESSION);
  assert.deepEqual(plan.legs.map(l => [l.venue, l.quantity]), [['binance', '0.004'], ['bybit', '0.004']]);
  h.ex.startNative(command(plan.id), SESSION);
  const raw = JSON.parse(String(h.store.db.prepare('SELECT json FROM native_spread_rules').get()!.json));
  assert.equal(raw.phase, 'review');
  assert.equal(raw.timedPlan, undefined);
  assert.equal(raw.ticket.increase, undefined);
  assert.equal(raw.timedGrid.shortMinimum, '210');
  assert.equal(raw.timedGrid.longMinimum, '5');
  for (const broken of [{ makerLeadSide: undefined }, { makerLeadSide: 'long' }, { increase: { ...input.increase, held: '0.05' } }]) {
    const record = { ...raw, increasePlan: { ...raw.increasePlan, ...broken } };
    assert.equal(decodeRule(JSON.stringify(record), 0, null).phase, 'review');
  }
  restart(h);
  await h.ex.refreshNativePortfolio();
  assert.equal(rule(h).ticket.makerLeadSide, 'short');
  const first = await accept(h, 'open');
  await h.ex.tickJobs();
  const lead = [...h.binance.orders.values()][0]!.request;
  assert.deepEqual([lead.side, lead.timeInForce, lead.limitPrice, h.bybit.arrived.place], ['sell', 'gtx', '110001', 0]);
  h.binance.fillResting(lead.clientOrderId, '0.004');
  await reconcile(h, first);
  h.advance(15_000);
  await h.ex.refreshNativePortfolio();
  const tail = await accept(h, 'open', '0.002');
  await h.ex.tickJobs();
  const last = [...h.binance.orders.values()][1]!.request;
  assert.equal(last.timeInForce, 'gtx');
  h.binance.fillResting(last.clientOrderId, '0.002');
  await reconcile(h, tail);
  progress(h, 'ended', '0.006', 2, 2);
  assert.equal(h.binance.position(SIM_ACCOUNTS.binance, symbol, 'short'), '0.036');
  assert.equal(h.bybit.position(SIM_ACCOUNTS.bybit, symbol, 'long'), '0.036');
}));

test('加仓首批后持仓与底仓加已成数量不符，后续批次转人工', () => fixture(async h => {
  const plan = await h.ex.nativePreview(await increaseTicket(h), SESSION);
  h.ex.startNative(command(plan.id), SESSION);
  await reconcile(h, await accept(h, 'open'));
  h.advance(15_000);
  seed(h, '0.035', '0.035');
  await h.ex.refreshNativePortfolio();
  await h.ex.tickNative();
  progress(h, 'review', '0.004', 1, 1);
  assert.equal(h.binance.arrived.place, 1);
}));

for (const maker of [false, true]) {
  test('分时加仓签名期间两侧同量改仓禁止发单和重挂 ' + (maker ? 'Maker' : 'IOC'), () => fixture(async h => {
    const input = await increaseTicket(h);
    const plan = await h.ex.nativePreview({ ...input, ...(maker ? { firstLegMaker: true, makerLeadSide: 'long' } : {}) }, SESSION);
    h.ex.startNative(command(plan.id), SESSION);
    const id = await accept(h, 'open');
    const place = h.binance.place.bind(h.binance);
    h.binance.place = async (...args) => {
      seed(h, '0.04', '0.04');
      await h.ex.refreshNativePortfolio();
      try { return await place(...args); }
      finally {
        seed(h, '0.03', '0.03');
        await h.ex.refreshNativePortfolio();
      }
    };
    await reconcile(h, id, 'failed');
    progress(h, 'review', '0', 0, 1);
    assert.match(h.ex.jobView(id).reason ?? '', /加仓.*持仓/);
    assert.deepEqual([h.binance.calls.place, h.binance.arrived.place, h.bybit.arrived.place], [1, 0, 0]);
  }));
}

for (const change of [false, true]) {
  test('挂单加仓追价按前单已核清成交核仓，' + (change ? '签名期间外部减回底仓不再追挂' : '旧轮快照不阻拦剩余量'), () => fixture(async h => {
    const input = { ...await increaseTicket(h), firstLegMaker: true, makerLeadSide: 'long' };
    const plan = await h.ex.nativePreview(input, SESSION);
    h.ex.startNative(command(plan.id), SESSION);
    const id = await accept(h, 'open');
    await h.ex.tickJobs();
    h.advance(3_000);
    h.binance.fillResting([...h.binance.orders.values()][0]!.request.clientOrderId, '0.002');
    h.binance.setBook(symbol, { bid: '99998', ask: '100000' });
    const place = h.binance.place.bind(h.binance);
    h.binance.place = async (...args) => {
      if (change) {
        h.advance(1);
        seed(h, '0.03', '0.03');
        await h.ex.refreshNativePortfolio();
      }
      return place(...args);
    };
    for (let i = 0; i < 10 && h.binance.calls.place < 2; i++) { await h.ex.tickJobs(); h.advance(500); }
    assert.equal(h.binance.calls.place, 2, h.ex.jobView(id).reason ?? '');
    assert.equal(h.bybit.arrived.place, 1);
    if (change) {
      await reconcile(h, id, 'attention');
      assert.equal(h.binance.arrived.place, 1);
      assert.equal(h.bybit.arrived.place, 1);
      assert.equal(rule(h).phase, 'review');
    } else {
      const next = [...h.binance.orders.values()][1]!.request;
      assert.equal(next.quantity, '0.002');
      h.binance.fillResting(next.clientOrderId, '0.002');
      await reconcile(h, id);
      assert.deepEqual(positions(h), ['0.034', '0.034']);
      progress(h, 'waiting', '0.004', 1, 1);
    }
  }));
}

for (const restored of [false, true]) {
  test('加仓追挂冲突释放对冲保留量，' + (restored ? '核清两腿后只补实际缺口' : '首腿已减回底仓不单开对冲腿'), () => fixture(async h => {
    h.bybit.instruments.get(symbol)!.minNotional = '150';
    const input = { ...await increaseTicket(h), firstLegMaker: true, makerLeadSide: 'long' };
    const plan = await h.ex.nativePreview(input, SESSION);
    h.ex.startNative(command(plan.id), SESSION);
    const id = await accept(h, 'open');
    await h.ex.tickJobs();
    h.advance(3_000);
    h.binance.fillResting([...h.binance.orders.values()][0]!.request.clientOrderId, '0.002');
    h.binance.setBook(symbol, { bid: '99998', ask: '100000' });
    const place = h.binance.place.bind(h.binance);
    h.binance.place = async (...args) => {
      assert.deepEqual(positions(h), ['0.032', '0.03']);
      h.advance(1);
      seed(h, '0.03', '0.03');
      await h.ex.refreshNativePortfolio();
      return place(...args);
    };
    for (let i = 0; i < 10 && h.binance.calls.place < 2; i++) { await h.ex.tickJobs(); h.advance(500); }
    assert.deepEqual([h.binance.calls.place, h.binance.arrived.place, h.bybit.arrived.place], [2, 1, 0]);
    await h.ex.tickJobs();
    assert.equal(h.bybit.arrived.place, 0);
    assert.match(h.ex.jobView(id).reason ?? '', /等待持仓核对/);
    if (restored) seed(h, '0.032', '0.03');
    else h.advance(61_000);
    await reconcile(h, id, 'attention');
    assert.deepEqual([h.binance.arrived.place, h.bybit.arrived.place], [1, restored ? 1 : 0]);
    assert.deepEqual(positions(h), restored ? ['0.032', '0.032'] : ['0.03', '0.03']);
    assert.equal(rule(h).phase, 'review');
  }));
}

test('分时加仓签名时刷新尚未完成，明确未发送才回到等待，按原增量续跑', () => fixture(async h => {
  const plan = await h.ex.nativePreview(await increaseTicket(h), SESSION);
  h.ex.startNative(command(plan.id), SESSION);
  const id = await accept(h, 'open');
  const place = h.binance.place.bind(h.binance);
  h.binance.place = async (...args) => {
    h.binance.place = place;
    const read = h.bybit.nativePositions.bind(h.bybit);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    h.bybit.nativePositions = async (...params) => { await gate; return read(...params); };
    const refresh = h.ex.refreshNativePortfolio();
    try { return await place(...args); }
    finally { release(); await refresh; h.bybit.nativePositions = read; }
  };
  await reconcile(h, id, 'failed');
  assert.equal(h.ex.jobView(id).endCode, 'native_pre_send');
  progress(h, 'waiting', '0', 0, 1);
  assert.deepEqual([h.binance.arrived.place, h.bybit.arrived.place], [0, 0]);
  h.advance(15_000);
  await h.ex.refreshNativePortfolio();
  await reconcile(h, await accept(h, 'open'));
  progress(h, 'waiting', '0.004', 1, 2);
  assert.deepEqual(positions(h), ['0.034', '0.034']);
}));

test('配对分时挂单临发价差不足，即使被动价达标也不发送，零成交保留全部增量', () => fixture(async h => {
  const input = { ...await increaseTicket(h), firstLegMaker: true, makerLeadSide: 'long' };
  const plan = await h.ex.nativePreview(input, SESSION);
  h.ex.startNative(command(plan.id), SESSION);
  const id = await accept(h, 'open');
  quote(h, 'open', false);
  await reconcile(h, id, 'failed');
  progress(h, 'waiting', '0', 0, 1);
  assert.equal(h.binance.arrived.place, 0);
  assert.deepEqual(positions(h), ['0.03', '0.03']);
}));

test('配对加仓的挂单丢回执，重启、查无和请求停止均不重发，仍按原单补齐已成交增量', () => fixture(async h => {
  const input = { ...await increaseTicket(h), firstLegMaker: true, makerLeadSide: 'long' };
  const plan = await h.ex.nativePreview(input, SESSION);
  h.ex.startNative(command(plan.id), SESSION);
  const id = await accept(h, 'open');
  const place = h.binance.place.bind(h.binance);
  h.binance.place = async (...args) => {
    await place(...args);
    throw new VenueError('uncertain', '挂单应答超时');
  };
  await h.ex.tickJobs();
  const lead = [...h.binance.orders.values()][0]!.request;
  assert.equal(lead.timeInForce, 'gtx');
  h.binance.fillResting(lead.clientOrderId, lead.quantity);
  restart(h);
  h.binance.inject({ operation: 'query', mode: 'not-found', times: 1 });
  h.advance(5_000);
  await h.ex.tickJobs();
  await h.ex.tickNative();
  progress(h, 'working', '0', 0, 1);
  assert.equal(rule(h).jobId, id);
  assert.deepEqual([h.binance.arrived.place, h.bybit.arrived.place], [1, 0]);
  h.ex.stopNative(plan.id);
  await reconcile(h, id);
  h.advance(60_000);
  await h.ex.refreshNativePortfolio();
  await h.ex.tickNative();
  progress(h, 'ended', '0.004', 1, 1);
  assert.deepEqual(positions(h), ['0.034', '0.034']);
  assert.deepEqual([h.binance.arrived.place, h.bybit.arrived.place], [1, 1]);
}));
