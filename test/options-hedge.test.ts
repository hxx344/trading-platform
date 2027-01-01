// M50 同时开 BTC 永续 (docs/options.md): sizing against the held position, the one IOC after the option leg, what sends
// nothing, and a lost answer that is only read back. Uses the Bybit stand-in of options-fake.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ContractError } from '../src/contracts.ts';
import { createOptionsClient } from '../src/options/client.ts';
import { createOptionsEngine, type OptionsEngine, type TaskStatus } from '../src/options/engine.ts';
import { hedgePrice, hedgeSide, parsePerpInstrument, perpHeld, perpOutcome, sizeHedge } from '../src/options/hedge.ts';
import { createOptionMarket } from '../src/options/market.ts';
import { openOptionsStore, type OptionsStore } from '../src/options/store.ts';
import { DEFAULT_ESTIMATES } from '../src/options/strategy.ts';
import { optionsViews } from '../src/service/options.ts';
import { FRIDAY, FakeOptions, UID, fail, ok } from './options-fake.ts';

const TERMINAL: TaskStatus[] = ['completed', 'partial', 'stopped', 'failed', 'recovery_needed'];
const refused = (code: string) => (error: unknown) => error instanceof ContractError && error.code === code;
const INSTRUMENT = { qtyStep: '0.001', minQty: '0.001', maxQty: '100', tick: '0.1' };

interface Setup { fake: FakeOptions; market: ReturnType<typeof createOptionMarket>; engine: OptionsEngine; store: OptionsStore; notes: string[]; logs: string[]; make(): OptionsEngine; reopen(): OptionsEngine; dispose(): void }
async function setup({ side = 'Put' as 'Put' | 'Call', missingSettleMs, clockOffset }: { side?: 'Put' | 'Call'; missingSettleMs?: number; clockOffset?: () => number } = {}): Promise<Setup> {
  const started = Date.now();
  const now = () => FRIDAY + (Date.now() - started) + (clockOffset?.() ?? 0);
  const fake = new FakeOptions(now);
  fake.permissions = { ContractTrade: ['Order', 'Position'], Derivatives: [], Wallet: [], Spot: [], Options: ['OptionsTrade'] };
  // The index is 100 000: closes below it sell a Put, above it a Call.
  fake.dailyClose = side === 'Put' ? 90_000 : 110_000;
  const client = createOptionsClient({ credentials: { apiKey: 'options-test-key', apiSecret: 'options-test-secret' }, fetchImpl: async (url, init) => fake.fetch(url, init) });
  const market = createOptionMarket(client, { now });
  const dir = mkdtempSync(join(tmpdir(), 'options-hedge-'));
  const dbPath = join(dir, 'options.sqlite');
  let store = openOptionsStore(dbPath);
  const notes: string[] = [], logs: string[] = [];
  const make = () => createOptionsEngine({
    client, market, store, uid: UID, now, notify: text => { notes.push(text); }, log: line => logs.push(line),
    sleep: () => new Promise(resolve => setTimeout(resolve, 2)), pollMs: 20, sampleMs: 40, ...(missingSettleMs === undefined ? {} : { missingSettleMs }),
    settings: { maxRiskUsd: 50_000, maxMarginUsd: 50_000, legQty: '1', strategyMode: 'trend_m50', orderTimeoutMs: 600, estimates: DEFAULT_ESTIMATES },
  });
  const engine = make();
  await market.refresh();
  await engine.trendTick();
  return { fake, market, engine, get store() { return store; }, notes, logs, make,
    reopen: () => { store.close(); store = openOptionsStore(dbPath); return make(); },
    dispose: () => { try { store.close(); } catch { /* closed */ } rmSync(dir, { recursive: true, force: true }); } };
}
async function until(check: () => boolean, ms = 8_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('等待超时');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}
let seq = 0;
async function open(s: Setup, hedgeRatioPct: number | undefined, engine = s.engine) {
  const plan = await engine.createPlan({ operation: 'open', ...(hedgeRatioPct === undefined ? {} : { hedgeRatioPct }) });
  const started = await engine.startTask({ planId: plan.planId, requestId: `hedge-${String(++seq).padStart(8, '0')}`, confirmLive: true });
  await until(() => TERMINAL.includes(engine.state().tasks[started.taskId]!.status));
  return { plan, task: engine.state().tasks[started.taskId]! };
}

async function lostPerp(s: Setup) {
  s.fake.perpMode = 'lost';
  s.fake.failExecutions = true;
  const { task } = await open(s, 50);
  s.fake.failExecutions = false;
  const hedge = task.hedge!, order = s.fake.orders.get(hedge.link)!;
  const fill = s.fake.executions.find(row => row.orderLinkId === hedge.link)!;
  assert.deepEqual([task.status, hedge.status, hedge.orderQty], ['recovery_needed', 'unknown', '0.5']);
  return { task, hedge, order, fill };
}

test('永续数量：按期权数量的百分比向下取到步长，只补同向持仓的差额，反向或已满足不下单', () => {
  assert.equal(hedgeSide('Call'), 'Buy');
  assert.equal(hedgeSide('Put'), 'Sell');
  assert.deepEqual(sizeHedge('1', 50, 'Buy', '0', INSTRUMENT), { targetQty: '0.5', orderQty: '0.5', note: null });
  assert.deepEqual(sizeHedge('0.33', 33, 'Sell', '0', INSTRUMENT), { targetQty: '0.108', orderQty: '0.108', note: null }, '0.1089 向下取到 0.001');
  const more = sizeHedge('1', 50, 'Buy', '0.3', INSTRUMENT);
  assert.deepEqual([more.targetQty, more.orderQty], ['0.5', '0.2']);
  assert.match(more.note!, /只补差额/);
  assert.equal(sizeHedge('1', 50, 'Sell', '-0.2004', INSTRUMENT).orderQty, '0.299', '差额 0.2996 向下取整，不会超过目标');
  for (const held of ['0.5', '0.7']) assert.equal(sizeHedge('1', 50, 'Buy', held, INSTRUMENT).orderQty, '0', '同向持仓已满足');
  assert.equal(sizeHedge('1', 50, 'Sell', '-0.5', INSTRUMENT).orderQty, '0');
  const opposite = sizeHedge('1', 50, 'Buy', '-0.1', INSTRUMENT);
  assert.equal(opposite.orderQty, '0');
  assert.match(opposite.note!, /反向/);
  assert.match(sizeHedge('1', 100, 'Sell', '0.001', INSTRUMENT).note!, /反向/);
  assert.match(sizeHedge('0.01', 5, 'Buy', '0', INSTRUMENT).note!, /数量步长/, '0.0005 不足一个步长');
  assert.match(sizeHedge('1', 50, 'Buy', '0.4995', INSTRUMENT).note!, /最小下单量/);
  assert.match(sizeHedge('500', 100, 'Buy', '0', INSTRUMENT).note!, /单笔上限/);
  for (const ratio of [0, 101, 1.5, Number.NaN]) assert.throws(() => sizeHedge('1', ratio, 'Buy', '0', INSTRUMENT));
});

test('永续读数：双向持仓模式、无效数量和非交易状态都拒绝；IOC 限价在对手价外 10 个基点以内', () => {
  assert.equal(perpHeld([{ symbol: 'BTCUSDT', positionIdx: 0, side: '', size: '0' }]), '0');
  assert.equal(perpHeld([]), '0');
  assert.equal(perpHeld([{ symbol: 'BTCUSDT', positionIdx: 0, side: 'Sell', size: '0.25' }]), '-0.25');
  assert.throws(() => perpHeld([{ symbol: 'BTCUSDT', positionIdx: 1, side: 'Buy', size: '0' }]), /双向持仓/);
  assert.throws(() => perpHeld([{ symbol: 'BTCUSDT', positionIdx: 0, side: '', size: '0.1' }]));
  assert.throws(() => perpHeld([{ symbol: 'ETHUSDT', positionIdx: 0, side: 'Buy', size: '1' }]));
  assert.throws(() => perpHeld([{ symbol: 'BTCUSDT', positionIdx: 0, side: 'Buy', size: 'x' }]));
  assert.throws(() => parsePerpInstrument({ symbol: 'BTCUSDT', status: 'Closed', lotSizeFilter: { minOrderQty: '0.001', qtyStep: '0.001', maxOrderQty: '100' }, priceFilter: { tickSize: '0.1' } }), /交易状态/);
  assert.throws(() => parsePerpInstrument({ symbol: 'BTCUSDT', status: 'Trading', lotSizeFilter: { minOrderQty: '0', qtyStep: '0.001', maxOrderQty: '100' }, priceFilter: { tickSize: '0.1' } }));
  const ticker = { bid1Price: '99990', ask1Price: '100010' };
  assert.equal(hedgePrice(ticker, 'Buy', '0.1'), '100110', '100010 × 1.001 = 100110.01，向下取');
  assert.equal(hedgePrice(ticker, 'Sell', '0.1'), '99890.1', '99990 × 0.999 = 99890.01，向上取');
  assert.equal(hedgePrice({ bid1Price: '', ask1Price: '0' }, 'Buy', '0.1'), null);
  const sent = { link: 'tph-1', side: 'Buy' as const, orderQty: '0.5', orderId: '', filledQty: '0' };
  const row = { symbol: 'BTCUSDT', orderLinkId: 'tph-1', side: 'Buy', qty: '0.5', cumExecQty: '0.5', orderId: 'p1', orderStatus: 'Filled', avgPrice: '100000' };
  assert.deepEqual(perpOutcome(row, sent), { terminal: true, status: 'filled', filledQty: '0.5', orderId: 'p1', avgPrice: '100000' });
  assert.equal(perpOutcome({ ...row, cumExecQty: '0', orderStatus: 'Cancelled' }, sent).status, 'unfilled');
  for (const orderStatus of ['PartiallyFilledCanceled', 'Cancelled']) assert.equal(perpOutcome({ ...row, cumExecQty: '0.2', orderStatus }, sent).status, 'partial', orderStatus);
  assert.equal(perpOutcome({ ...row, cumExecQty: '0', orderStatus: 'New' }, sent).terminal, false);
  for (const wrong of [{ side: 'Sell' }, { qty: '0.6' }, { cumExecQty: '0.6' }, { orderLinkId: 'tph-2' }, { orderId: '' }, { cumExecQty: '0.4' }]) assert.throws(() => perpOutcome({ ...row, ...wrong }, sent), JSON.stringify(wrong));
  assert.throws(() => perpOutcome(row, { ...sent, orderId: 'p9' }), '与已见订单号不同');
});

test('M50 卖 Put 同时开空：期权成交后发一张 IOC 卖单，数量为期权数量的 50%', async () => {
  const s = await setup();
  try {
    const { plan, task } = await open(s, 50);
    assert.deepEqual([plan.hedge!.side, plan.hedge!.targetQty, plan.hedge!.heldQty, plan.hedge!.orderQty, plan.hedge!.referencePrice, plan.hedge!.note], ['Sell', '0.5', '0', '0.5', '99890.1', null]);
    assert.equal(task.status, 'completed');
    assert.deepEqual([task.hedge!.status, task.hedge!.optionQty, task.hedge!.targetQty, task.hedge!.orderQty, task.hedge!.filledQty, task.hedge!.price], ['filled', '1', '0.5', '0.5', '0.5', '99890.1']);
    assert.equal(s.fake.perpCreates.length, 1);
    const sent = s.fake.perpCreates[0]!;
    assert.deepEqual([sent.category, sent.symbol, sent.side, sent.qty, sent.price, sent.timeInForce, sent.orderType, sent.reduceOnly, sent.positionIdx, sent.orderLinkId], ['linear', 'BTCUSDT', 'Sell', '0.5', '99890.1', 'IOC', 'Limit', false, 0, `tph-${task.id}`]);
    assert.equal(s.fake.perpSize, -0.5);
    // The option leg went first: its create precedes the perpetual's.
    const creates = s.fake.calls.filter(call => call.path === '/v5/order/create').map(call => call.body!.category);
    assert.deepEqual(creates, ['option', 'linear']);
    assert.match(s.notes.at(-1)!, /已完成.*BTC 永续（期权数量的 50%）：卖出开空 0\.5 BTCUSDT 已成交/);
    assert.equal(s.engine.stateView().tasks[0]!.hedge!.status, 'filled');
    assert.deepEqual(Object.keys(s.engine.state().tracked.sizes).length, 1, '永续不计入期权跟踪');
  } finally { await s.engine.close(); s.dispose(); }
});

test('M50 卖 Call 同时开多：已有多单只补差额，已满足或反向持仓都不下单', async () => {
  for (const [held, order, pattern] of [[0.3, '0.2', /只补差额/], [0.5, null, /已满足目标/], [0.9, null, /已满足目标/], [-0.1, null, /反向/]] as const) {
    const s = await setup({ side: 'Call' });
    try {
      s.fake.perpSize = held;
      const { plan, task } = await open(s, 50);
      assert.equal(plan.hedge!.side, 'Buy');
      assert.equal(plan.hedge!.orderQty, order ?? '0');
      assert.match(plan.hedge!.note!, pattern);
      assert.equal(task.status, 'completed', '期权照常开仓');
      assert.equal(task.hedge!.heldQty, String(held));
      assert.match(task.hedge!.message!, pattern);
      if (order) {
        assert.deepEqual([task.hedge!.status, task.hedge!.filledQty], ['filled', order]);
        assert.match(s.notes.at(-1)!, pattern, '飞书带上只补差额的说明');
        assert.deepEqual([s.fake.perpCreates[0]!.side, s.fake.perpCreates[0]!.qty, s.fake.perpCreates[0]!.price], ['Buy', order, '100110']);
        assert.equal(s.fake.perpSize, 0.5);
      } else {
        assert.equal(task.hedge!.status, 'skipped');
        assert.equal(s.fake.perpCreates.length, 0);
        assert.equal(s.fake.perpSize, held);
      }
    } finally { await s.engine.close(); s.dispose(); }
  }
});

test('不勾选时不读永续、不下永续单；非 M50、平仓、越界比例、缺合约权限、双向持仓模式都拒绝计划', async () => {
  const s = await setup();
  try {
    const views = optionsViews(s.engine);
    for (const value of [0, 101, 12.5, '50']) await assert.rejects(views.plan({ operation: 'open', hedgeRatioPct: value }), refused('invalid_value'));
    await assert.rejects(views.plan({ operation: 'close', hedgeRatioPct: 50 }), refused('invalid_value'));
    await assert.rejects(s.engine.createPlan({ operation: 'open', mode: 'short_strangle', hedgeRatioPct: 50 }), refused('hedge_mode'));
    await assert.rejects(s.engine.createPlan({ operation: 'open', hedgeRatioPct: 0 }), refused('hedge_ratio'));
    s.fake.permissions = { ContractTrade: ['Order'], Derivatives: [], Wallet: [], Spot: [], Options: ['OptionsTrade'] };
    await assert.rejects(s.engine.createPlan({ operation: 'open', hedgeRatioPct: 50 }), refused('hedge_permission'));
    s.fake.permissions = { ContractTrade: ['Order', 'Position'], Derivatives: [], Wallet: [], Spot: [], Options: ['OptionsTrade'] };
    s.fake.perpIdx = 1;
    await assert.rejects(s.engine.createPlan({ operation: 'open', hedgeRatioPct: 50 }), (error: unknown) => refused('hedge_unavailable')(error) && /双向持仓/.test((error as Error).message));
    s.fake.perpIdx = 0;
    const before = s.fake.calls.length;
    const { plan, task } = await open(s, undefined);
    assert.equal(plan.hedge, undefined);
    assert.equal(task.hedge, undefined);
    assert.equal(task.status, 'completed');
    assert.equal(s.fake.perpCreates.length, 0);
    assert.equal(s.fake.calls.slice(before).filter(call => call.params.get('category') === 'linear' && call.path !== '/v5/market/tickers').length, 0);
  } finally { await s.engine.close(); s.dispose(); }
});

test('期权没成交不下永续单；期权只成交一半时永续按已成交数量算', async () => {
  const none = await setup();
  try {
    none.fake.fillMode = 'rest';
    const { task } = await open(none, 100);
    assert.equal(task.status, 'failed');
    assert.equal(task.hedge!.status, 'skipped');
    assert.match(task.hedge!.message!, /期权没有成交/);
    assert.equal(none.fake.perpCreates.length, 0);
  } finally { await none.engine.close(); none.dispose(); }
  const half = await setup();
  try {
    half.fake.fillMode = 'partial';
    const { plan, task } = await open(half, 100);
    assert.equal(plan.hedge!.orderQty, '1', '计划按全部成交展示');
    assert.equal(task.status, 'partial');
    assert.deepEqual([task.hedge!.status, task.hedge!.optionQty, task.hedge!.orderQty, task.hedge!.filledQty], ['filled', '0.5', '0.5', '0.5']);
    assert.equal(half.fake.perpSize, -0.5);
  } finally { await half.engine.close(); half.dispose(); }
});

test('永续单被拒、没成交或只成交一部分：期权任务照常结束，飞书写明须手动处理，不重发', async () => {
  for (const [mode, status, filled, pattern] of [['refused', 'not_sent', '0', /未下单/], ['rest', 'unfilled', '0', /没有成交/], ['partial', 'partial', '0.25', /只成交 0\.25/]] as const) {
    const s = await setup();
    try {
      s.fake.perpMode = mode;
      const { task } = await open(s, 50);
      assert.equal(task.status, 'completed');
      assert.deepEqual([task.hedge!.status, task.hedge!.filledQty], [status, filled]);
      assert.match(s.notes.at(-1)!, pattern);
      await s.engine.reconcileOnce();
      assert.equal(s.fake.perpCreates.length, 1, '只发一次');
      assert.equal(s.engine.stateView().busy, false);
    } finally { await s.engine.close(); s.dispose(); }
  }
});

test('永续下单应答丢失：任务转人工核对并拦下新交易，重启后只查不发，读到委托后按成交结算', async () => {
  const s = await setup({ missingSettleMs: 400 });
  let engine = s.engine;
  try {
    s.fake.perpMode = 'lost';
    const { task } = await open(s, 50);
    assert.equal(task.status, 'recovery_needed');
    assert.equal(task.hedge!.status, 'unknown');
    assert.ok(task.hedge!.lastPossibleSendAt);
    assert.equal(s.fake.perpSize, -0.5, '交易所其实已成交');
    await assert.rejects(engine.createPlan({ operation: 'close' }), refused('operation_active'));
    await new Promise(resolve => setTimeout(resolve, 450));
    await engine.reconcileOnce();
    assert.equal(engine.state().tasks[task.id]!.hedge!.status, 'unknown', '过了接收时限、查不到委托但有成交记录，不按未下单结算');
    assert.match(engine.state().tasks[task.id]!.hedge!.message!, /有成交记录/);
    assert.equal(s.fake.perpCreates.length, 1);
    assert.match(engine.stateView().reconciliation.error!, /BTC 永续单状态仍未确认/);
    await engine.close();
    engine = s.make();
    assert.equal(engine.state().tasks[task.id]!.status, 'recovering');
    s.fake.perpVisible = true;
    await engine.reconcileOnce();
    const after = engine.state().tasks[task.id]!;
    assert.deepEqual([after.status, after.hedge!.status, after.hedge!.filledQty], ['completed', 'filled', '0.5']);
    assert.equal(s.fake.perpCreates.length, 1, '没有重发');
    assert.match(s.notes.at(-1)!, /已完成.*卖出开空 0\.5 BTCUSDT 已成交/);
    assert.doesNotMatch(s.notes.at(-1)!, /状态未知|有成交记录/, '结算后不再带未确认时的说明');
    assert.equal(after.hedge!.message, null);
    assert.equal(engine.stateView().busy, false);
  } finally { await engine.close(); s.dispose(); }
});

test('M50 永续对冲：不能用时限内的五次查空和跨过时限的空成交页判未发送', async () => {
  let offset = 0;
  const s = await setup({ clockOffset: () => offset });
  const fetch = s.fake.fetch;
  s.fake.perpMode = 'lost';
  s.fake.perpVisible = false;
  s.fake.fetch = async (url, init) => {
    const u = new URL(url);
    if (!offset && u.pathname === '/v5/execution/list' && u.searchParams.get('category') === 'linear') {
      offset = 121_000;
      s.fake.perpVisible = true;
      return ok({ category: 'linear', list: [], nextPageCursor: '' });
    }
    return fetch(url, init);
  };
  try {
    const { task } = await open(s, 50);
    assert.equal(s.fake.perpSize, -0.5, '卖出 1 张 Put 的 50% 永续对冲已在替身成交');
    assert.deepEqual([task.status, task.hedge!.status], ['recovery_needed', 'unknown']);
    await assert.rejects(s.engine.createPlan({ operation: 'open' }), refused('operation_active'));
    await s.engine.close();
    const restarted = s.reopen();
    await restarted.reconcileOnce();
    const hedge = restarted.state().tasks[task.id]!.hedge!;
    assert.deepEqual([hedge.status, hedge.filledQty], ['filled', '0.5']);
    assert.equal(s.fake.perpCreates.length, 1);
    await restarted.close();
  } finally { s.dispose(); }
});

test('永续下单没到交易所（应答 503）：接收时限内保持未知，过后连续查无委托与成交才按未下单结算', async () => {
  const s = await setup({ missingSettleMs: 400 });
  try {
    s.fake.perpMode = 'dropped';
    const { task } = await open(s, 50);
    assert.deepEqual([task.status, task.hedge!.status], ['recovery_needed', 'unknown']);
    await new Promise(resolve => setTimeout(resolve, 450));
    await s.engine.reconcileOnce();
    const after = s.engine.state().tasks[task.id]!;
    assert.deepEqual([after.status, after.hedge!.status, after.hedge!.filledQty], ['completed', 'not_sent', '0']);
    assert.match(after.hedge!.message!, /按未下单结算/);
    assert.equal(s.fake.perpCreates.length, 1);
    assert.equal(s.fake.perpSize, 0);
  } finally { await s.engine.close(); s.dispose(); }
});

test('M50 永续保留已见委托或成交，跨重启后空读及较低累计都不能解除未决', async t => {
  for (const evidence of ['fills', 'order-page', 'fill-page', 'conflicting-fill', 'legacy-note'] as const) await t.test(evidence, async () => {
    const s = await setup({ missingSettleMs: 0 });
    let engine = s.engine, phase: 'evidence' | 'empty' | 'stale' | 'final' = 'evidence';
    const original = s.fake.fetch;
    s.fake.perpMode = 'lost';
    s.fake.fetch = async (input, init) => {
      const url = new URL(input);
      if (url.searchParams.get('category') !== 'linear') return original(input, init);
      const link = url.searchParams.get('orderLinkId') ?? '', order = s.fake.orders.get(link);
      if (!order) return original(input, init);
      const page = (list: unknown[], nextPageCursor = '') => ok({ category: 'linear', list, nextPageCursor });
      if (phase === 'empty') return page([]);
      if (url.pathname === '/v5/execution/list') {
        const fills = s.fake.executions.filter(row => row.orderLinkId === link);
        if (evidence === 'fill-page' || evidence === 'conflicting-fill') {
          const first = { ...fills[0], execQty: '0.2' }, cursor = url.searchParams.get('cursor');
          const second = { ...first, execId: evidence === 'conflicting-fill' ? fills[0]!.execId : 'second-fill', execQty: '0.3' };
          if (phase !== 'evidence') return page([first, second]);
          if (!cursor) return page([first], 'more');
          return cursor === 'more' ? page([first, second], 'last') : fail(10016, 503);
        }
        return original(input, init);
      }
      if (url.pathname !== '/v5/order/history') return original(input, init);
      const row = { symbol: order.symbol, side: order.side, qty: order.qty, orderId: order.orderId, orderLinkId: link,
        orderStatus: phase === 'stale' ? 'Cancelled' : 'Filled', cumExecQty: phase === 'stale' ? '0' : order.qty };
      if (phase === 'evidence' && evidence === 'order-page') return url.searchParams.has('cursor') ? fail(10016, 503) : page([row], 'more');
      return phase === 'evidence' ? page([]) : page([row]);
    };
    try {
      const { task } = await open(s, 50);
      assert.equal(task.status, 'recovery_needed');
      assert.equal(s.fake.perpSize, -0.5);
      await engine.close();
      if (evidence === 'legacy-note') {
        // The previous format only persisted this wording after reading a nonempty execution list.
        const saved = engine.state(), h = saved.tasks[task.id]!.hedge!;
        saved.tasks[task.id]!.hedge = {
          ratioPct: h.ratioPct, symbol: h.symbol, side: h.side, link: h.link, status: 'unknown', optionQty: h.optionQty,
          targetQty: h.targetQty, heldQty: h.heldQty, orderQty: h.orderQty, price: h.price, orderId: '', filledQty: '0',
          avgPrice: null, message: 'BTC 永续单查不到委托但有成交记录，须到交易所人工核对', note: null,
          createdAt: h.createdAt, lastPossibleSendAt: h.lastPossibleSendAt, updatedAt: h.updatedAt,
        };
        s.store.save(saved);
      }
      phase = 'empty';
      engine = s.make();
      await engine.reconcileOnce();
      const hedge = engine.state().tasks[task.id]!.hedge!;
      assert.equal(hedge.status, 'unknown', '已见证据之后完整查空不能判未下单');
      if (evidence !== 'legacy-note') {
        assert.equal(hedge.orderId, s.fake.orders.get(hedge.link)!.orderId);
        assert.equal(hedge.filledQty, evidence === 'conflicting-fill' ? '0.2' : '0.5');
      }
      phase = 'stale';
      await engine.reconcileOnce();
      assert.equal(hedge.status, 'unknown', '零成交终态与已见成交矛盾');
      phase = 'final';
      await engine.reconcileOnce();
      if (evidence === 'conflicting-fill') {
        assert.deepEqual([hedge.status, hedge.filledQty, s.fake.perpCreates.length], ['unknown', '0.2', 1]);
        assert.match(hedge.message!, /冲突/);
      } else assert.deepEqual([hedge.status, hedge.filledQty, s.fake.perpCreates.length], ['filled', '0.5', 1]);
    } finally { await engine.close(); s.dispose(); }
  });
});

test('M50 永续重启后用已见的 0.3 BTC 核对撤单终态', async t => {
  for (const source of ['Filled 累计不足委托量', '成交明细缺订单号'] as const) await t.test(source, async () => {
    const s = await setup({ missingSettleMs: 0 });
    let engine = s.engine;
    try {
      const { task, hedge, order, fill } = await lostPerp(s);
      s.fake.perpSize = -0.3;
      order.cumExecQty = '0.3';
      fill.execQty = '0.3';
      if (source === 'Filled 累计不足委托量') {
        s.fake.perpVisible = true;
      } else {
        delete fill.orderId;
        s.fake.executions.push({ ...fill },
          { ...fill, symbol: 'ETHUSDT', orderId: 'other-symbol', execId: 'eth', execQty: '2' },
          { ...fill, side: 'Buy', orderId: 'other-side', execId: 'buy', execQty: '1' });
      }
      await engine.reconcileOnce();
      assert.equal(hedge.status, 'unknown');
      assert.equal(hedge.orderId, s.fake.perpVisible ? order.orderId : '');
      await engine.close();

      engine = s.make();
      s.fake.perpVisible = true;
      s.fake.executions = s.fake.executions.filter(row => row.orderLinkId !== hedge.link);
      order.status = 'Cancelled';
      order.cumExecQty = source === 'Filled 累计不足委托量' ? '0' : '0.1';
      await engine.reconcileOnce();
      const recovered = engine.state().tasks[task.id]!;
      assert.deepEqual([recovered.status, recovered.hedge!.status, recovered.hedge!.filledQty], ['recovery_needed', 'unknown', '0.3']);
      await assert.rejects(engine.createPlan({ operation: 'close' }), refused('operation_active'));

      order.cumExecQty = '0.30';
      await engine.reconcileOnce();
      assert.deepEqual([recovered.status, recovered.hedge!.status, recovered.hedge!.filledQty, recovered.hedge!.orderId],
        ['completed', 'partial', '0.3', order.orderId]);
      assert.equal(engine.stateView().busy, false);
      assert.equal(s.fake.perpCreates.length, 1);
    } finally { await engine.close(); s.dispose(); }
  });
});

test('M50 永续区分可由足额终态核实的残缺成交和委托冲突', async t => {
  for (const fault of ['缺成交编号', '明细缺方向', '委托缺下单量', '累计超出委托量', '同一关联号返回反向委托'] as const) await t.test(fault, async () => {
    const s = await setup({ missingSettleMs: 0 });
    let engine = s.engine;
    try {
      const { task, hedge, order, fill } = await lostPerp(s);
      const conflict = fault === '累计超出委托量' || fault === '同一关联号返回反向委托';
      if (fault === '缺成交编号' || fault === '明细缺方向') {
        if (fault === '缺成交编号') delete fill.execId;
        else delete fill.side;
        fill.execQty = '0.3';
      } else {
        s.fake.perpVisible = true;
        if (fault === '委托缺下单量') order.qty = '';
        else if (fault === '累计超出委托量') order.cumExecQty = '0.6';
        else order.side = 'Buy';
      }
      await engine.reconcileOnce();
      assert.equal(hedge.evidence, conflict ? 'conflict' : 'unquantified');
      assert.equal(hedge.filledQty, fault === '缺成交编号' ? '0.3' : fault === '委托缺下单量' ? '0.5' : '0');
      if (fault === '同一关联号返回反向委托') assert.equal(hedge.orderId, '');
      await engine.close();
      engine = s.make();

      s.fake.perpVisible = true;
      order.qty = '0.5';
      order.side = 'Sell';
      order.status = 'Cancelled';
      order.cumExecQty = '0.3';
      await engine.reconcileOnce();
      const recovered = engine.state().tasks[task.id]!;
      assert.equal(recovered.status, 'recovery_needed');
      order.status = 'Filled';
      order.cumExecQty = '0.5';
      await engine.reconcileOnce();
      assert.deepEqual([recovered.status, recovered.hedge!.status, recovered.hedge!.filledQty], conflict
        ? ['recovery_needed', 'unknown', '0'] : ['completed', 'filled', '0.5']);
      assert.equal(s.fake.perpCreates.length, 1);
    } finally { await engine.close(); s.dispose(); }
  });
});

type RecoveryReplay = Awaited<ReturnType<typeof lostPerp>> & {
  s: Setup;
  restart(): Promise<void>;
  check(status: 'unknown' | 'partial' | 'filled' | 'unfilled', qty: string): Promise<void>;
};

async function replayRecovery(run: (r: RecoveryReplay) => Promise<void>) {
  const s = await setup({ missingSettleMs: 0 });
  let engine = s.engine;
  try {
    const sent = await lostPerp(s);
    const writes = () => s.fake.calls.filter(call => call.method === 'POST').length;
    const before = writes();
    await run({ ...sent, s,
      async restart() { await engine.close(); engine = s.reopen(); },
      async check(status, qty) {
        await engine.reconcileOnce();
        const task = engine.state().tasks[sent.task.id]!;
        assert.deepEqual([task.hedge!.status, task.hedge!.filledQty], [status, qty]);
        if (status === 'unknown') {
          assert.equal(task.status, 'recovery_needed');
          await assert.rejects(engine.createPlan({ operation: 'close' }), refused('operation_active'));
        } else {
          assert.equal(task.status, 'completed');
          assert.ok((await engine.createPlan({ operation: 'close' })).planId);
        }
      },
    });
    assert.deepEqual([s.fake.perpCreates.length, writes() - before], [1, 0], '恢复及准入检查只读');
  } finally { await engine.close(); s.dispose(); }
}

test('M50 逐笔证据：旧库非零成交下限在冷启动重新核实', async t => {
  for (const history of ['有两笔', '查空'] as const) await t.test(history, () => replayRecovery(async ({ s, task, hedge, order, fill, restart, check }) => {
    const saved = structuredClone(s.engine.state());
    // This exact pre-ledger record retained A but omitted B because its venue order id was missing.
    Object.assign(saved.tasks[task.id]!.hedge!, { orderId: order.orderId, evidence: 'execution', filledQty: '0.2' });
    Reflect.deleteProperty(saved.tasks[task.id]!.hedge!, 'reconciliation');
    s.store.save(saved);
    await restart();
    fill.execQty = '0.2';
    const second = { ...fill, execId: 'fill-B', execQty: '0.3' };
    Reflect.deleteProperty(second, 'orderId');
    s.fake.executions.push(second);
    if (history === '查空') s.fake.executions = s.fake.executions.filter(row => row.orderLinkId !== hedge.link);
    s.fake.perpVisible = true;
    order.status = 'Cancelled';
    order.cumExecQty = '0.2';
    await check('unknown', history === '查空' ? '0.2' : '0.5');
    order.status = 'Filled';
    order.cumExecQty = '0.5';
    await check('filled', '0.5');
  }));
});

test('M50 逐笔证据：续查失败的第二页，跨重启按成交编号合并', () => replayRecovery(async ({ s, order, fill, restart, check }) => {
  const original = s.fake.fetch;
  let failNext = true;
  const a = { ...fill, execQty: '0.2' }, b = { ...fill, execId: 'fill-B', execQty: '0.3' };
  s.fake.fetch = async (input, init) => {
    const url = new URL(input);
    if (url.pathname !== '/v5/execution/list' || url.searchParams.get('category') !== 'linear') return original(input, init);
    if (!url.searchParams.has('cursor')) return ok({ category: 'linear', list: failNext ? [a] : [b], nextPageCursor: 'next' });
    return failNext ? fail(10016, 503) : ok({ category: 'linear', list: [b], nextPageCursor: '' });
  };
  await check('unknown', '0.2');
  await restart();
  s.fake.perpVisible = true;
  order.status = 'Cancelled';
  order.cumExecQty = '0.2';
  await check('unknown', '0.2');
  failNext = false;
  await check('unknown', '0.5');
  order.cumExecQty = '0.5';
  await check('filled', '0.5');
}));

test('M50 逐笔证据：类型缺失的成交按编号保留至补齐', () => replayRecovery(async ({ s, hedge, order, fill, restart, check }) => {
  fill.execQty = '0.3';
  delete fill.execType;
  await check('unknown', '0');
  await restart();
  s.fake.perpVisible = true;
  s.fake.executions = s.fake.executions.filter(row => row.orderLinkId !== hedge.link);
  order.status = 'Cancelled';
  order.cumExecQty = '0';
  await check('unknown', '0');
  s.fake.executions.push({ ...fill, execType: 'Trade', execQty: undefined });
  order.cumExecQty = '0.3';
  await check('partial', '0.3');
}));

test('M50 逐笔证据：先用实发数量识别超量，畸形累计可由完整终态核实', async t => {
  for (const fault of ['缺委托量并超量', '累计不可解析'] as const) await t.test(fault, () => replayRecovery(async ({ s, order, restart, check }) => {
    s.fake.perpVisible = true;
    s.fake.executions = [];
    order.qty = fault === '缺委托量并超量' ? '' : '0.5';
    order.cumExecQty = fault === '缺委托量并超量' ? '0.6' : '?';
    await check('unknown', '0');
    await restart();
    order.qty = '0.5';
    order.cumExecQty = '0.5';
    if (fault === '缺委托量并超量') await check('unknown', '0');
    else await check('filled', '0.5');
  }));
});

test('M50 逐笔证据：同一成交编号两种补齐顺序及数量冲突', async t => {
  for (const sequence of ['残缺在先', '完整在先', '两次明确数量不同'] as const) await t.test(sequence, () => replayRecovery(async ({ s, order, fill, restart, check }) => {
    const firstQty = sequence === '残缺在先' ? undefined : '0.3';
    const secondQty = sequence === '完整在先' ? undefined : sequence === '两次明确数量不同' ? '0.2' : '0.3';
    fill.execQty = firstQty;
    await check('unknown', firstQty ?? '0');
    await restart();
    fill.execQty = secondQty;
    s.fake.perpVisible = true;
    order.status = 'Cancelled';
    order.cumExecQty = '0.3';
    if (sequence !== '两次明确数量不同') { await check('partial', '0.3'); return; }
    await check('unknown', '0.3');
    await restart();
    order.status = 'Filled';
    order.cumExecQty = '0.5';
    await check('unknown', '0.3');
  }));
});

test('M50 逐笔证据：同一次分页的重复成交可双向补齐', async t => {
  for (const completeFirst of [false, true]) await t.test(completeFirst ? '完整在前' : '残缺在前', () => replayRecovery(async ({ s, order, fill, restart, check }) => {
    const complete = { ...fill, execQty: '0.3' }, partial = { ...complete, execQty: undefined };
    const original = s.fake.fetch;
    s.fake.fetch = async (input, init) => {
      const url = new URL(input);
      if (url.pathname !== '/v5/execution/list' || url.searchParams.get('category') !== 'linear') return original(input, init);
      const next = url.searchParams.has('cursor');
      return ok({ category: 'linear', list: [next === completeFirst ? partial : complete], nextPageCursor: next ? '' : 'next' });
    };
    await check('unknown', '0.3');
    await restart();
    s.fake.perpVisible = true;
    order.status = 'Cancelled';
    order.cumExecQty = '0.3';
    await check('partial', '0.3');
  }));
});

test('M50 逐笔证据：先收到只有交易所订单号的成交，绑定关联号后再核实', () => replayRecovery(async ({ s, order, fill, restart, check }) => {
  const original = s.fake.fetch;
  let visible = true;
  s.fake.fetch = async (input, init) => {
    const url = new URL(input);
    if (url.pathname !== '/v5/execution/list' || url.searchParams.get('category') !== 'linear') return original(input, init);
    return ok({ category: 'linear', list: visible ? [{ ...fill, orderLinkId: '', execQty: '0.3' }] : [], nextPageCursor: '' });
  };
  await check('unknown', '0');
  await restart();
  visible = false;
  s.fake.perpVisible = true;
  order.status = 'Cancelled';
  order.cumExecQty = '0';
  await check('unknown', '0.3');
  order.cumExecQty = '0.3';
  await check('partial', '0.3');
}));

test('M50 逐笔证据：已绑定的交易所订单号出现在另一关联号下，跨重启保留冲突', () => replayRecovery(async ({ s, order, fill, restart, check }) => {
  fill.execQty = '0.3';
  await check('unknown', '0.3');
  const original = s.fake.fetch;
  s.fake.fetch = async (input, init) => {
    const url = new URL(input);
    if (url.pathname !== '/v5/order/history' || url.searchParams.get('category') !== 'linear') return original(input, init);
    return ok({ category: 'linear', list: [{ orderLinkId: 'other-link', orderId: order.orderId, symbol: 'BTCUSDT', side: order.side }], nextPageCursor: '' });
  };
  await check('unknown', '0.3');
  await restart();
  s.fake.fetch = original;
  s.fake.perpVisible = true;
  await check('unknown', '0.3');
}));

test('M50 逐笔证据：先出现另一身份再绑定本单，跨重启保留矛盾', async t => {
  for (const source of ['委托关联号', '成交关联号', '成交合约'] as const) await t.test(source, () => replayRecovery(async ({ s, order, fill, restart, check }) => {
    const original = s.fake.fetch;
    s.fake.fetch = async (input, init) => {
      const url = new URL(input);
      if (url.searchParams.get('category') !== 'linear') return original(input, init);
      if (source === '委托关联号' && url.pathname === '/v5/order/history') {
        return ok({ category: 'linear', list: [{ orderId: order.orderId, orderLinkId: 'other', symbol: order.symbol }], nextPageCursor: '' });
      }
      if (url.pathname !== '/v5/execution/list') return original(input, init);
      const list = source === '委托关联号' ? [] : [{ ...fill, orderLinkId: source === '成交关联号' ? 'other' : order.link,
        symbol: source === '成交合约' ? 'ETHUSDT' : order.symbol }];
      return ok({ category: 'linear', list, nextPageCursor: '' });
    };
    await check('unknown', '0');
    await restart();
    s.fake.fetch = original;
    s.fake.perpVisible = true;
    await check('unknown', '0');
  }));
});

test('M50 逐笔证据：读完明细后重新核对委托，终态落盘失败保留交易锁', () => replayRecovery(async ({ s, order, fill, check }) => {
  fill.execQty = '0.3';
  s.fake.perpVisible = true;
  order.status = 'Cancelled';
  order.cumExecQty = '0.3';
  const original = s.fake.fetch;
  s.fake.fetch = async (input, init) => {
    const url = new URL(input);
    if (url.pathname === '/v5/execution/list' && url.searchParams.get('category') === 'linear') s.fake.perpVisible = false;
    return original(input, init);
  };
  await check('unknown', '0.3');
  s.fake.fetch = original;
  s.fake.perpVisible = true;
  const save = s.store.save.bind(s.store);
  s.store.save = (state, write) => {
    if (s.engine.stateView().tasks.some(task => task.hedge?.status === 'partial')) throw new Error('模拟终态落盘失败');
    save(state, write);
  };
  await check('unknown', '0.3');
  s.store.save = save;
  await check('partial', '0.3');
}));

test('M50 逐笔证据：从新的空首页继续上一次未读的旧游标', async t => {
  for (const brokenHead of [false, true]) await t.test(brokenHead ? '原首页夹有缺编号的外单' : '原尾页暂时不可用', () => replayRecovery(async ({ s, order, fill, restart, check }) => {
    const original = s.fake.fetch;
    let recovered = false, resumed = 0;
    s.fake.fetch = async (input, init) => {
      const url = new URL(input);
      if (url.pathname !== '/v5/execution/list' || url.searchParams.get('category') !== 'linear') return original(input, init);
      if (url.searchParams.get('cursor') === 'old-tail') {
        if (!recovered) return fail(10016, 503);
        resumed++;
        return ok({ category: 'linear', list: [{ ...fill, execId: 'tail-B', execQty: '0.3' }], nextPageCursor: '' });
      }
      const first = { ...fill, execQty: '0.2' };
      const foreign = { orderLinkId: 'other', orderId: 'external', symbol: 'ETHUSDT' };
      const list = recovered ? [] : brokenHead ? [first, foreign] : [first];
      return ok({ category: 'linear', list, nextPageCursor: recovered ? '' : 'old-tail' });
    };
    await check('unknown', '0.2');
    await restart();
    recovered = true;
    s.fake.perpVisible = true;
    order.status = 'Cancelled';
    order.cumExecQty = '0.2';
    await check('unknown', '0.5');
    assert.equal(resumed, 1);
    order.cumExecQty = '0.5';
    await check('filled', '0.5');
  }));
});

test('M50 逐笔证据：已见成交写库持续失败后冷启动，查空不能结清', () => replayRecovery(async ({ s, order, fill, hedge, restart, check }) => {
  fill.execQty = '0.3';
  const save = s.store.save.bind(s.store);
  s.store.save = (state, write) => {
    if (hedge.filledQty === '0.3') throw new Error('模拟介质拒写所有后续状态');
    save(state, write);
  };
  await check('unknown', '0.3');
  await restart();
  s.fake.executions = [];
  s.fake.perpVisible = true;
  order.status = 'Cancelled';
  order.cumExecQty = '0';
  await check('unknown', '0');
}));

test('M50 中断复核：旧库读取标记经重启，原号双读、完整历史和持仓齐备才核清，同号只读可审计', async () => {
  const s = await setup({ missingSettleMs: 0 });
  let engine = s.engine;
  try {
    const { task, hedge, order } = await lostPerp(s);
    const saved = structuredClone(engine.state());
    saved.tasks[task.id]!.hedge!.reconciliation!.readGuard = 'reading';
    s.store.save(saved);
    await engine.close();
    engine = s.reopen();
    const current = engine.state().tasks[task.id]!.hedge!;
    const writes = () => s.fake.calls.filter(c => c.method === 'POST').length;
    const before = writes();
    s.fake.perpVisible = true;
    const fills = s.fake.executions;
    s.fake.executions = [];
    await engine.reconcileOnce();
    assert.deepEqual([current.status, current.reconciliation!.readGuard, current.filledQty], ['unknown', 'interrupted', '0.5']);
    assert.match(current.message!, /逐笔/);
    s.fake.executions = fills;
    s.fake.perpSize = -0.3;
    const review = { kind: 'hedge', link: hedge.link, id: task.id, requestId: 'recover_m50_01' };
    const views = optionsViews(engine);
    await assert.rejects(views.review(review), refused('read_only'));
    await assert.rejects(views.review({ ...review, link: 'tph-0123456789abcdef', requestId: 'recover_m50_changed' }, 'session'), refused('review_changed'));
    const blocked = await views.review(review, 'session');
    assert.equal(blocked.settled, false);
    assert.match(blocked.message, /持仓/);
    assert.equal(current.reconciliation!.readGuard, 'interrupted');
    assert.equal(views.tradeRequestStatus('evidence-review', review.requestId, 'another').state, 'unknown');
    await engine.close();
    engine = s.reopen();
    s.fake.perpSize = -0.5;
    const next = optionsViews(engine), retry = { ...review, requestId: 'recover_m50_02' };
    assert.deepEqual(await next.review(review, 'session'), blocked);
    const [settled] = await Promise.all([next.review(retry, 'session'), engine.reconcileOnce()]);
    assert.equal(settled.settled, true);
    assert.deepEqual(await next.review(retry, 'session'), settled);
    await assert.rejects(next.review(retry, 'different'), refused('request_reused'));
    await engine.close();
    engine = s.reopen();
    await engine.reconcileOnce();
    const recovered = engine.state().tasks[task.id]!;
    assert.deepEqual([recovered.status, recovered.hedge!.status, recovered.hedge!.orderId, recovered.hedge!.filledQty], ['completed', 'filled', order.orderId, '0.5']);
    assert.equal(recovered.hedge!.reconciliation!.readGuard, undefined);
    assert.equal(recovered.hedge!.reconciliation!.rebuilt?.position, '-0.5');
    assert.equal(writes(), before);
  } finally { await engine.close(); s.dispose(); }
});

test('M50 过窗复核：只在原发送时段逐笔读尽后核清部分成交撤余，查无、分页中断及累计回退保持待核', async () => {
  let offset = 0;
  const s = await setup({ missingSettleMs: 0, clockOffset: () => offset });
  let engine = s.engine;
  try {
    const { task, order, fill, hedge } = await lostPerp(s);
    const before = s.fake.calls.length;
    offset = 6 * 86_400_000 + 60_000;
    order.status = 'Cancelled';
    order.cumExecQty = fill.execQty = '0.2';
    s.fake.perpSize = -0.2;
    const real = s.fake.fetch;
    s.fake.executions = [];
    await engine.reconcileOnce();
    assert.equal(hedge.status, 'unknown');
    s.fake.perpVisible = true;
    s.fake.fetch = async (input, init) => {
      const url = new URL(input);
      if (url.pathname === '/v5/execution/list' && url.searchParams.get('category') === 'linear') {
        return url.searchParams.has('cursor') ? fail(10016, 503) : ok({ category: 'linear', list: [fill], nextPageCursor: 'tail' });
      }
      return real(input, init);
    };
    await engine.reconcileOnce();
    assert.deepEqual([hedge.status, hedge.filledQty], ['unknown', '0.2']);
    await engine.close();
    offset = 12 * 86_400_000;
    engine = s.reopen();
    const current = engine.state().tasks[task.id]!.hedge!;
    s.fake.executions = [fill];
    s.fake.fetch = real;
    order.cumExecQty = '0.1';
    await engine.reconcileOnce();
    assert.deepEqual([current.status, current.filledQty], ['unknown', '0.2']);
    order.cumExecQty = '0.2';
    const save = s.store.save.bind(s.store);
    s.store.save = (state, write) => {
      if (current.status === 'partial') throw new Error('终态写入中断');
      save(state, write);
    };
    await engine.reconcileOnce();
    assert.deepEqual([current.status, current.reconciliation!.rebuilt], ['unknown', undefined]);
    s.store.save = save;
    await Promise.all([engine.reconcileOnce(), engine.reconcileOnce()]);
    assert.deepEqual([current.status, current.filledQty, current.reconciliation!.rebuilt?.count], ['partial', '0.2', 1]);
    await engine.close();
    engine = s.reopen();
    await engine.reconcileOnce();
    assert.equal(engine.state().tasks[task.id]!.status, 'completed');
    const calls = s.fake.calls.slice(before);
    assert.ok(!calls.some(call => call.method === 'POST'));
    for (const path of ['/v5/order/history', '/v5/execution/list']) {
      const reads = calls.filter(call => call.path === path && call.params.get('category') === 'linear');
      assert.ok(reads.length >= 3);
      for (const { params } of reads) {
        assert.equal(params.get('orderLinkId'), hedge.link);
        assert.ok(Number(params.get('startTime')) <= hedge.createdAt! && Number(params.get('endTime')) >= Number(fill.execTime));
        assert.ok(Number(params.get('endTime')) - Number(params.get('startTime')) < 7 * 86_400_000);
      }
    }
  } finally { await engine.close(); s.dispose(); }
});

test('M50 指定时段分页：重启后首页缩短仍读原窗口旧尾页，不串用默认列表的同名游标', async t => {
  for (const extra of [true, false]) await t.test(extra ? '旧尾页提高成交下限' : '有效空尾页允许核清', async () => {
    let offset = 0;
    const s = await setup({ missingSettleMs: 0, clockOffset: () => offset });
    let engine = s.engine;
    try {
      const { task, order, fill } = await lostPerp(s);
      const saved = structuredClone(engine.state());
      Object.assign(saved.tasks[task.id]!.hedge!.reconciliation!, { readGuard: 'reading', cursors: ['tail'] });
      s.store.save(saved);
      await engine.close();
      engine = s.reopen();
      s.fake.perpVisible = true;
      order.status = 'Cancelled';
      order.cumExecQty = fill.execQty = '0.2';
      s.fake.perpSize = -0.2;
      const other = { ...fill, execId: 'tail-fill', execQty: '0.1' };
      const fetch = s.fake.fetch, before = s.fake.calls.length;
      const reads: [string, string | null, string | null][] = [];
      let phase = 0;
      s.fake.fetch = async (input, init) => {
        const { pathname, searchParams: p } = new URL(input);
        if (pathname !== '/v5/execution/list' || p.get('category') !== 'linear') return fetch(input, init);
        const cursor = p.get('cursor') ?? '';
        reads.push([cursor, p.get('startTime'), p.get('endTime')]);
        if (!p.has('startTime')) return ok({ category: 'linear', list: [], nextPageCursor: '' });
        if (cursor === 'tail') return phase === 0 ? fail(10016, 503)
          : ok({ category: 'linear', list: extra ? [other] : [], nextPageCursor: '' });
        return ok({ category: 'linear', list: phase === 2 ? [fill, other] : [fill], nextPageCursor: phase === 0 ? 'tail' : '' });
      };
      await engine.reconcileOnce();
      const pending = engine.state().tasks[task.id]!.hedge!;
      assert.equal(pending.status, 'unknown');
      assert.deepEqual(pending.reconciliation!.history?.cursors, ['tail']);
      assert.equal(pending.reconciliation!.cursors, undefined);
      const { startTime, endTime } = pending.reconciliation!.history!.window;
      await engine.close();
      offset = 10 * 86_400_000;
      phase = 1;
      engine = s.reopen();
      await engine.reconcileOnce();
      const current = engine.state().tasks[task.id]!.hedge!;
      assert.deepEqual(reads, [['', null, null], ['tail', null, null], ['', startTime, endTime], ['tail', startTime, endTime],
        ['', startTime, endTime], ['tail', startTime, endTime]]);
      if (extra) {
        assert.deepEqual([current.status, current.filledQty], ['unknown', '0.3']);
        order.cumExecQty = '0.3';
        s.fake.perpSize = -0.3;
        await engine.reconcileOnce();
        assert.equal(current.status, 'unknown', '新首页缺少旧分支的逐笔，仍不能核清');
        phase = 2;
        await engine.reconcileOnce();
      }
      assert.deepEqual([current.status, current.filledQty, current.reconciliation!.history], ['partial', extra ? '0.3' : '0.2', undefined]);
      assert.equal(current.reconciliation!.rebuilt?.count, extra ? 2 : 1);
      assert.ok(!s.fake.calls.slice(before).some(call => call.method === 'POST'));
    } finally { await engine.close(); s.dispose(); }
  });
});

test('M50 指定时段分页：超过单轮预算后重启续查第 101 页，仍刷新首页并复核全部成交', async () => {
  let offset = 0;
  const s = await setup({ missingSettleMs: 0, clockOffset: () => offset });
  let engine = s.engine;
  try {
    const { task, order, fill } = await lostPerp(s);
    offset = 8 * 86_400_000;
    s.fake.perpVisible = true;
    order.status = 'Cancelled';
    order.cumExecQty = '0.101';
    const fetch = s.fake.fetch, reads: number[] = [];
    s.fake.fetch = async (input, init) => {
      const { pathname, searchParams: p } = new URL(input);
      if (pathname !== '/v5/execution/list' || p.get('category') !== 'linear') return fetch(input, init);
      const page = Number(p.get('cursor')?.slice(1) ?? 0);
      reads.push(page);
      const list = [{ ...fill, execId: 'fill-' + page, execQty: '0.001', unrelated: 'omit' }];
      return ok({ category: 'linear', list, nextPageCursor: page < 100 ? 'p' + (page + 1) : '' });
    };
    await engine.reconcileOnce();
    const pending = engine.state().tasks[task.id]!.hedge!;
    assert.deepEqual([pending.status, reads.length], ['unknown', 100]);
    assert.deepEqual(pending.reconciliation!.history!.cursors, ['p100']);
    assert.ok(!JSON.stringify(pending.reconciliation!.history).includes('unrelated'));
    await engine.close();
    engine = s.reopen();
    await engine.reconcileOnce();
    const current = engine.state().tasks[task.id]!.hedge!;
    assert.deepEqual(reads.slice(100), [0, 100]);
    assert.deepEqual([current.status, current.filledQty, current.reconciliation!.rebuilt?.count], ['partial', '0.101', 101]);
    assert.equal(current.reconciliation!.history, undefined);
    assert.equal(s.fake.perpCreates.length, 1);
  } finally { await engine.close(); s.dispose(); }
});

test('M50 指定时段分页：尾页请求中连续两轮超时，重启只重试未核页并保留已验证逐笔', async t => {
  let offset = 0;
  const s = await setup({ missingSettleMs: 0, clockOffset: () => offset });
  let engine = s.engine;
  try {
    const { task, order, fill } = await lostPerp(s);
    offset = 8 * 86_400_000;
    s.fake.perpVisible = true;
    order.status = 'Cancelled';
    order.cumExecQty = '0.007';
    const fetch = s.fake.fetch, before = s.fake.calls.length;
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    let elapsed = 0, budget = new AbortController();
    t.mock.method(AbortSignal, 'timeout', (ms: number) => {
      if (ms !== 25_000) return timeout(ms);
      elapsed = 0;
      budget = new AbortController();
      return budget.signal;
    });
    const reads: number[] = [], interrupted: number[] = [];
    s.fake.fetch = async (input, init) => {
      const { pathname, searchParams: p } = new URL(input);
      if (pathname !== '/v5/execution/list' || p.get('category') !== 'linear') return fetch(input, init);
      const page = Number(p.get('cursor')?.slice(1) ?? 0);
      reads.push(page);
      elapsed += 9_000;
      if (elapsed >= 25_000) {
        budget.abort();
        if (init.signal?.aborted) interrupted.push(page);
        throw budget.signal.reason;
      }
      const list = [{ ...fill, execId: 'fill-' + page, execQty: '0.001' }];
      return ok({ category: 'linear', list, nextPageCursor: page < 6 ? 'p' + (page + 1) : '' });
    };
    for (const page of [3, 5]) {
      await engine.reconcileOnce();
      const pending = engine.state().tasks[task.id]!.hedge!;
      assert.equal(pending.status, 'unknown');
      assert.equal(interrupted.at(-1), page);
      const scan = pending.reconciliation!.history!;
      assert.deepEqual(scan.cursors, ['p' + page]);
      assert.equal(scan.pages!.length, page - 1);
      assert.ok(!scan.resume?.some(([cursor]) => cursor === 'p' + page));
      await engine.close();
      engine = s.reopen();
    }
    await engine.reconcileOnce();
    assert.deepEqual(reads, [0, 1, 2, 3, 0, 3, 4, 5, 0, 5, 6]);
    assert.deepEqual(interrupted, [3, 5]);
    const current = engine.state().tasks[task.id]!.hedge!;
    assert.deepEqual([current.status, current.filledQty, current.reconciliation!.rebuilt?.count], ['partial', '0.007', 7]);
    assert.equal(current.reconciliation!.history, undefined);
    assert.ok(!s.fake.calls.slice(before).some(call => call.method === 'POST'));
  } finally { await engine.close(); s.dispose(); }
});

test('M50 历史满成：旧库摘要和匿名成交只允许完整满成重建，部分、零量与残缺逐笔继续拦截', async t => {
  for (const legacy of [true, false]) await t.test(legacy ? '过窗旧库无逐笔账' : '中断前出现匿名成交', async () => {
    let offset = 0;
    const s = await setup({ missingSettleMs: 0, clockOffset: () => offset });
    let engine = s.engine;
    try {
      const { task, order, fill } = await lostPerp(s);
      const before = s.fake.calls.length;
      if (!legacy) {
        s.fake.executions = [{ ...fill, execQty: '0.2', execId: undefined }];
        await engine.reconcileOnce();
      }
      const saved = structuredClone(engine.state()), prior = saved.tasks[task.id]!.hedge!;
      if (legacy) {
        Object.assign(prior, { orderId: order.orderId, filledQty: '0.2', evidence: 'execution' });
        delete prior.reconciliation;
        offset = 9 * 86_400_000;
      } else {
        assert.ok(prior.reconciliation!.bounds?.some(bound => bound.unidentified));
        prior.reconciliation!.readGuard = 'reading';
      }
      s.store.save(saved);
      await engine.close();
      engine = s.reopen();
      const current = engine.state().tasks[task.id]!.hedge!;
      s.fake.perpVisible = true;
      order.status = 'Cancelled';
      order.cumExecQty = '0';
      s.fake.executions = [];
      s.fake.perpSize = 0;
      await engine.reconcileOnce();
      assert.deepEqual([current.status, current.filledQty], ['unknown', '0.2']);
      order.cumExecQty = fill.execQty = '0.2';
      s.fake.executions = [fill];
      s.fake.perpSize = -0.2;
      await engine.reconcileOnce();
      assert.deepEqual([current.status, current.evidence], ['unknown', 'unquantified']);
      order.status = 'Filled';
      order.cumExecQty = '0.5';
      s.fake.perpSize = -0.5;
      await engine.reconcileOnce();
      assert.equal(current.status, 'unknown');
      assert.match(current.message!, /逐笔/);
      s.fake.executions.push({ ...fill, execId: 'complete', execQty: '0.3' });
      if (!legacy) {
        s.fake.perpSize = -0.4;
        await engine.reconcileOnce();
        assert.equal(current.status, 'unknown');
        assert.match(current.message!, /持仓/);
        s.fake.perpSize = -0.5;
      }
      await engine.close();
      engine = s.reopen();
      await Promise.all([engine.reconcileOnce(), engine.reconcileOnce()]);
      await engine.close();
      engine = s.reopen();
      await engine.reconcileOnce();
      const done = engine.state().tasks[task.id]!.hedge!;
      assert.deepEqual([done.status, done.filledQty, done.orderId], ['filled', '0.5', order.orderId]);
      assert.equal(done.reconciliation!.rebuilt?.count, 2);
      assert.equal(done.reconciliation!.rebuilt?.position, legacy ? null : '-0.5');
      assert.ok(!s.fake.calls.slice(before).some(call => call.method === 'POST'));
    } finally { await engine.close(); s.dispose(); }
  });
});

test('M50 逐笔证据：旧 order/0 可能来自缺成交类型，不能按零结清', () => replayRecovery(async ({ s, task, order, restart, check }) => {
  const saved = structuredClone(s.engine.state());
  const old = saved.tasks[task.id]!.hedge!;
  Object.assign(old, { orderId: order.orderId, evidence: 'order', filledQty: '0' });
  delete old.reconciliation;
  s.store.save(saved);
  await restart();
  s.fake.perpVisible = true;
  s.fake.executions = [];
  order.status = 'Cancelled';
  order.cumExecQty = '0';
  await check('unknown', '0');
}));

test('M50 逐笔证据：畸形部分累计由同号逐笔与修正的部分终态共同核实', () => replayRecovery(async ({ s, order, fill, restart, check }) => {
  s.fake.perpVisible = true;
  order.status = 'PartiallyFilled';
  order.cumExecQty = '?';
  s.fake.executions = [];
  await check('unknown', '0');
  await restart();
  s.fake.executions.push({ ...fill, execQty: '0.3' });
  order.status = 'Cancelled';
  order.cumExecQty = '0.3';
  await check('partial', '0.3');
}));

test('M50 逐笔证据：双编号已绑定的单笔超量，缺列、字段补齐与无关成交对照', async t => {
  for (const shape of ['缺方向', '缺成交号', '两项都缺', '分两次补齐', '其他合约', '外部订单'] as const) await t.test(shape, () => replayRecovery(async ({ s, order, fill, restart, check }) => {
    s.fake.perpVisible = true;
    order.status = 'New';
    order.cumExecQty = '0';
    const record = { ...fill, execQty: '0.6' } as typeof fill;
    if (shape === '缺方向' || shape === '两项都缺' || shape === '分两次补齐') delete record.side;
    if (shape === '缺成交号' || shape === '两项都缺') delete record.execId;
    if (shape === '分两次补齐') delete record.execQty;
    if (shape === '其他合约') Object.assign(record, { symbol: 'ETHUSDT', orderId: 'external', execId: 'eth' });
    if (shape === '外部订单') Object.assign(record, { orderLinkId: undefined, orderId: 'external', execId: 'other' });
    const original = s.fake.fetch;
    s.fake.fetch = async (input, init) => {
      const url = new URL(input);
      if (url.pathname !== '/v5/execution/list' || url.searchParams.get('category') !== 'linear') return original(input, init);
      return ok({ category: 'linear', list: [record, record], nextPageCursor: '' });
    };
    await check('unknown', '0');
    if (shape === '分两次补齐') {
      await restart();
      record.execQty = '0.6';
      await check('unknown', '0');
    }
    await restart();
    s.fake.fetch = original;
    order.status = 'Filled';
    order.cumExecQty = '0.5';
    if (shape === '其他合约' || shape === '外部订单') await check('filled', '0.5');
    else await check('unknown', '0');
  }));
});

test('M50 逐笔证据：关联号吻合但成交反向且没给订单号，此后连续空读仍须核对', () => replayRecovery(async ({ s, fill, restart, check }) => {
  fill.side = 'Buy';
  delete fill.orderId;
  await check('unknown', '0');
  await restart();
  s.fake.executions = [];
  await check('unknown', '0');
}));

test('M50 逐笔证据：同一成交编号换关联号并缺交易所订单号，保留矛盾', () => replayRecovery(async ({ s, order, fill, restart, check }) => {
  fill.execQty = '0.3';
  await check('unknown', '0.3');
  const original = s.fake.fetch;
  s.fake.fetch = async (input, init) => {
    const url = new URL(input);
    if (url.pathname !== '/v5/execution/list' || url.searchParams.get('category') !== 'linear') return original(input, init);
    return ok({ category: 'linear', list: [{ ...fill, orderLinkId: 'other', orderId: undefined, execQty: '0.2' }], nextPageCursor: '' });
  };
  await check('unknown', '0.3');
  await restart();
  s.fake.fetch = original;
  s.fake.perpVisible = true;
  order.status = 'Cancelled';
  order.cumExecQty = '0.3';
  await check('unknown', '0.3');
}));

test('M50 逐笔证据：已绑定订单的明确数量保留在缺方向的两种回报中', async t => {
  for (const source of ['匿名成交', '委托累计'] as const) await t.test(source, () => replayRecovery(async ({ s, order, fill, restart, check }) => {
    s.fake.perpVisible = true;
    s.fake.executions = [];
    order.status = 'New';
    order.cumExecQty = '0';
    await check('unknown', '0');
    if (source === '匿名成交') s.fake.executions.push({ ...fill, execQty: '0.6', execId: undefined, side: undefined });
    else {
      order.status = 'PartiallyFilled';
      order.cumExecQty = '0.4';
      Reflect.deleteProperty(order, 'side');
    }
    await check('unknown', source === '匿名成交' ? '0' : '0.4');
    await restart();
    s.fake.executions = [{ ...fill, execQty: '0.2' }];
    order.side = 'Sell';
    order.status = source === '匿名成交' ? 'Filled' : 'Cancelled';
    order.cumExecQty = source === '匿名成交' ? '0.5' : '0.2';
    await check('unknown', source === '匿名成交' ? '0' : '0.4');
  }));
});

test('M50 逐笔证据：明确外单自身成交数量冲突，两种绑定次序都与本单隔离', async t => {
  for (const boundFirst of [true, false]) await t.test(boundFirst ? '本单先绑定' : '外单先出现', () => replayRecovery(async ({ s, order, fill, restart, check }) => {
    const original = s.fake.fetch;
    s.fake.perpVisible = boundFirst;
    order.status = 'New';
    order.cumExecQty = '0';
    s.fake.fetch = async (input, init) => {
      const url = new URL(input);
      if (url.pathname !== '/v5/execution/list' || url.searchParams.get('category') !== 'linear') return original(input, init);
      const foreign = { ...fill, orderLinkId: undefined, orderId: 'external', execId: 'external-fill' };
      return ok({ category: 'linear', list: [{ ...foreign, execQty: '0.2' }, { ...foreign, execQty: '0.25' }], nextPageCursor: '' });
    };
    await check('unknown', '0');
    await restart();
    s.fake.fetch = original;
    s.fake.perpVisible = true;
    order.status = 'Filled';
    order.cumExecQty = '0.5';
    await check('filled', '0.5');
  }));
});

test('M50 逐笔证据：同页成交和游标首次写入失败后一起恢复', () => replayRecovery(async ({ s, hedge, order, fill, restart, check }) => {
  const original = s.fake.fetch, save = s.store.save.bind(s.store);
  let failOnce = true, recovered = false;
  s.store.save = (state, write) => {
    if (failOnce && hedge.reconciliation?.cursors?.includes('tail')) { failOnce = false; throw new Error('模拟保存游标暂时失败'); }
    save(state, write);
  };
  s.fake.fetch = async (input, init) => {
    const url = new URL(input);
    if (url.pathname !== '/v5/execution/list' || url.searchParams.get('category') !== 'linear') return original(input, init);
    if (url.searchParams.get('cursor') === 'tail') return ok({ category: 'linear', list: [{ ...fill, execId: 'B', execQty: '0.3' }], nextPageCursor: '' });
    return ok({ category: 'linear', list: recovered ? [] : [{ ...fill, execQty: '0.2' }], nextPageCursor: recovered ? '' : 'tail' });
  };
  await check('unknown', '0.2');
  assert.equal(failOnce, false);
  await restart();
  recovered = true;
  s.fake.perpVisible = true;
  order.status = 'Cancelled';
  order.cumExecQty = '0.3';
  await check('unknown', '0.5');
}));

test('M50 逐笔证据：101 个有限页跨重启续查，暂时损坏的首页也给旧尾页留预算', async t => {
  for (const badAfterRestart of [false, true]) await t.test(badAfterRestart ? '恢复时首页损坏' : '有限分页', () => replayRecovery(async ({ s, order, fill, restart, check }) => {
    const original = s.fake.fetch;
    let badHead = false, tailRequests = 0, reads = 0;
    s.fake.perpVisible = true;
    order.status = 'Cancelled';
    order.cumExecQty = '0.101';
    s.fake.fetch = async (input, init) => {
      const url = new URL(input);
      if (url.pathname !== '/v5/execution/list' || url.searchParams.get('category') !== 'linear') return original(input, init);
      const page = Number(url.searchParams.get('cursor')?.slice(1) ?? 0);
      reads++;
      if (page === 100) tailRequests++;
      const list = badHead && page === 0 ? [{ orderId: 'other', symbol: 'ETHUSDT' }] : [{ ...fill, execId: 'fill-' + page, execQty: '0.001' }];
      return ok({ category: 'linear', list, nextPageCursor: page < 100 ? 'p' + (page + 1) : '' });
    };
    await check('unknown', '0.101');
    assert.deepEqual([reads, tailRequests], [100, 0]);
    await restart();
    reads = 0;
    badHead = badAfterRestart;
    if (badHead) {
      await check('unknown', '0.101');
      assert.equal(tailRequests, 1, '首页坏掉时仍会补查已经发现的旧尾');
      assert.ok(reads <= 100);
      await restart();
      badHead = false;
      reads = 0;
    }
    await check('partial', '0.101');
    assert.ok(tailRequests >= 1 && reads <= 100);
  }));
});

test('M50 逐笔证据：无成交编号的同一行只抬高单笔下限', () => replayRecovery(async ({ s, order, fill, restart, check }) => {
  s.fake.perpVisible = true;
  order.status = 'New';
  order.cumExecQty = '0';
  const row = { ...fill, execId: undefined, side: undefined, execQty: '0.3' };
  s.fake.executions = [row, { ...row }];
  await check('unknown', '0.3');
  await restart();
  order.status = 'Filled';
  order.cumExecQty = '0.5';
  await check('filled', '0.5');
}));

test('M50 逐笔证据：循环游标跨重启保留未决，环中任一页修正后结清', async t => {
  for (const repair of ['one', 'two', 'new-branch']) await t.test(repair, () => replayRecovery(async ({ s, order, fill, restart, check }) => {
    const original = s.fake.fetch;
    let fixed = false;
    s.fake.perpVisible = true;
    order.status = 'Cancelled';
    order.cumExecQty = '0.2';
    s.fake.fetch = async (input, init) => {
      const url = new URL(input);
      if (url.pathname !== '/v5/execution/list' || url.searchParams.get('category') !== 'linear') return original(input, init);
      const cursor = url.searchParams.get('cursor') ?? '';
      const nextPageCursor = cursor === 'new-end' || (fixed && cursor === repair) ? ''
        : fixed && repair === 'new-branch' && cursor === 'one' ? 'new-end' : cursor === 'one' ? 'two' : 'one';
      return ok({ category: 'linear', list: [{ ...fill, execQty: '0.2' }], nextPageCursor });
    };
    await check('unknown', '0.2');
    await restart();
    await check('unknown', '0.2');
    fixed = true;
    await check('partial', '0.2');
  }));
});

test('M50 逐笔证据：旧游标复读失败后同轮首页引用它，必须亲自读尽才结清', () => replayRecovery(async ({ s, order, fill, restart, check }) => {
  const original = s.fake.fetch;
  let phase = 0, oneReads = 0;
  s.fake.fetch = async (input, init) => {
    const url = new URL(input);
    if (url.pathname !== '/v5/execution/list' || url.searchParams.get('category') !== 'linear') return original(input, init);
    const cursor = url.searchParams.get('cursor');
    if (!cursor) {
      const list = phase === 1 ? [{ orderId: 'external', symbol: 'ETHUSDT' }] : [{ ...fill, execQty: '0.2' }];
      return ok({ category: 'linear', list, nextPageCursor: 'one' });
    }
    if (cursor === 'two') return phase === 0 ? fail(10016, 503) : ok({ category: 'linear', list: [], nextPageCursor: '' });
    oneReads++;
    if (phase === 1 || phase === 2) return fail(10016, 503);
    return ok({ category: 'linear', list: phase === 3 ? [{ ...fill, execId: 'B', execQty: '0.3' }] : [], nextPageCursor: phase === 0 ? 'two' : '' });
  };
  await check('unknown', '0.2');
  for (phase = 1; phase <= 2; phase++) {
    await restart();
    s.fake.perpVisible = true;
    order.status = 'Cancelled';
    order.cumExecQty = '0.2';
    await check('unknown', '0.2');
  }
  await restart();
  const before = oneReads;
  await check('unknown', '0.5');
  assert.ok(oneReads > before);
  order.cumExecQty = '0.5';
  await check('filled', '0.5');
}));

test('M50 逐笔证据：新首页换出另一条尾页时，两条分支的成交都要核实', () => replayRecovery(async ({ s, order, fill, restart, check }) => {
  const original = s.fake.fetch;
  let recovered = false;
  const tails = new Set<string>();
  s.fake.fetch = async (input, init) => {
    const url = new URL(input);
    if (url.pathname !== '/v5/execution/list' || url.searchParams.get('category') !== 'linear') return original(input, init);
    const cursor = url.searchParams.get('cursor');
    if (cursor && !recovered) return fail(10016, 503);
    if (cursor) tails.add(cursor);
    const next = cursor ? '' : recovered ? 'new-tail' : 'old-tail';
    const id = cursor ?? (recovered ? 'new-head' : 'old-head');
    return ok({ category: 'linear', list: [{ ...fill, execId: id, execQty: '0.1' }], nextPageCursor: next });
  };
  await check('unknown', '0.1');
  await restart();
  recovered = true;
  s.fake.perpVisible = true;
  order.status = 'Cancelled';
  order.cumExecQty = '0.2';
  await check('unknown', '0.4');
  assert.deepEqual([...tails].sort(), ['new-tail', 'old-tail']);
  order.cumExecQty = '0.4';
  await check('partial', '0.4');
}));

test('期权腿停止后不下永续单；平仓不动永续，飞书提醒手动平', async () => {
  const stopped = await setup();
  try {
    stopped.fake.fillMode = 'partial';
    const plan = await stopped.engine.createPlan({ operation: 'open', hedgeRatioPct: 100 });
    const started = await stopped.engine.startTask({ planId: plan.planId, requestId: 'hedge-stop-0001', confirmLive: true });
    await until(() => stopped.fake.creates === 1);
    stopped.engine.stopTask(started.taskId);
    await until(() => TERMINAL.includes(stopped.engine.state().tasks[started.taskId]!.status));
    const task = stopped.engine.state().tasks[started.taskId]!;
    assert.deepEqual([task.status, task.hedge!.status], ['partial', 'skipped']);
    assert.match(task.hedge!.message!, /任务已停止/);
    assert.equal(stopped.fake.perpCreates.length, 0);
  } finally { await stopped.engine.close(); stopped.dispose(); }
  const s = await setup();
  try {
    await open(s, 50);
    const plan = await s.engine.createPlan({ operation: 'close' });
    assert.equal(plan.hedge, undefined);
    const started = await s.engine.startTask({ planId: plan.planId, requestId: 'hedge-close-0001', confirmLive: true });
    await until(() => TERMINAL.includes(s.engine.state().tasks[started.taskId]!.status));
    assert.equal(s.engine.state().tasks[started.taskId]!.status, 'completed');
    assert.equal(s.fake.perpCreates.length, 1, '平仓没有下永续单');
    assert.equal(s.fake.perpSize, -0.5);
    assert.match(s.notes.at(-1)!, /卖出的 0\.5 BTC 永续不会自动平仓/);
  } finally { await s.engine.close(); s.dispose(); }
});

test('全工作台审计回归（Options P1-1）：runHedge 发单前写盘失败回滚至 pending 并收口为 skipped，不落入 sending/lastPossibleSendAt=null 死锁', async () => {
  const s = await setup();
  try {
    const origSave = s.store.save.bind(s.store);
    let failSendingOnce = true;
    s.store.save = (doc, extra) => {
      const st = doc as { tasks: Record<string, { hedge?: { status?: string } }> };
      if (failSendingOnce && Object.values(st.tasks).some(task => task.hedge?.status === 'sending')) {
        failSendingOnce = false;
        throw new Error('SQLITE_BUSY: hedge sending write failed');
      }
      return origSave(doc, extra);
    };
    const { task } = await open(s, 50);
    assert.equal(failSendingOnce, false, '必须命中 runHedge L2094 sending 写盘失败分支');
    assert.equal(s.fake.perpCreates.length, 0, '写盘失败后绝不得发出 perpCreate 请求');
    assert.equal(task.hedge?.status, 'skipped', 'L2094 写盘失败须回滚至 pending 并由 catch 收口为 skipped');
    assert.equal(task.status, 'completed', '期权腿已完成且未发永续时任务正常结束，不得陷入 recovery_needed 死锁');
    // 验证未锁死交易：可正常创建平仓计划
    const closePlan = await s.engine.createPlan({ operation: 'close' });
    assert.equal(closePlan.operation, 'close');
  } finally {
    await s.engine.close();
    s.dispose();
  }
});
