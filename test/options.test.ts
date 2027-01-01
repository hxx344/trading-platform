import { describe, test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { ContractError } from '../src/contracts.ts';
import { createExecutorServer, sessionCookieName } from './executor-http-fixture.ts';
import { bybitPermissionProblem } from '../src/live/permissions.ts';
import { createOptionsClient, type OptionsClient } from '../src/options/client.ts';
import { createOptionsEngine, isoWeek, MISSING_SETTLE_MAX_AGE_MS, type AutoOpenSettings, type OptionsEngine, type OptionsState, type TaskStatus } from '../src/options/engine.ts';
import { followOrder } from '../src/options/orders.ts';
import { createOptionMarket } from '../src/options/market.ts';
import { openOptionsStore, type OptionsStore } from '../src/options/store.ts';
import { DEFAULT_ESTIMATES, type StrategyMode } from '../src/options/strategy.ts';
import { parseServiceConfig, parseServiceSecrets } from '../src/service/config.ts';
import { parseOptionsConfig } from '../src/service/options-config.ts';
import { optionsViews, preflightOptions } from '../src/service/options.ts';
import { optionsTradeRequests } from '../src/options/module-http.ts';
import { registerModuleHttp } from '../src/module-routes.ts';
import { createReadTokens, READ_SCOPES } from '../src/read-token.ts';
import { executorSessionId, openSessionStore } from '../src/sessions.ts';
import { tradeRequestWritePath, type TradeRequestStatus } from '../src/trade-request.ts';
import { tradeRequestStatusHttp } from '../src/trade-request-http.ts';
import { bindAccounts, createHarness } from './harness.ts';
import { assertMasked, moduleReader } from './module-read-fixture.ts';
import { EXPIRY, FRIDAY, FakeOptions, UID, fail, ok, symbolOf, type FillMode, type Row } from './options-fake.ts';
import { taskSummary } from '../web/src/options/options-form.ts';

const CREDENTIALS = { apiKey: 'options-test-key', apiSecret: 'options-test-secret' };
const TERMINAL: TaskStatus[] = ['completed', 'partial', 'stopped', 'failed'];

interface Setup { fake: FakeOptions; market: ReturnType<typeof createOptionMarket>; engine: OptionsEngine; store: OptionsStore; notes: string[]; logs: string[]; dir: string; now: () => number; make(store: OptionsStore): OptionsEngine; dispose(): void;
  /** skewMs moves the engine's clock; onNote runs inside notify (synchronously, as the engine sends). */
  hooks: { skewMs: number; onNote?: (text: string) => void; reply?: (url: URL, init: RequestInit) => Response | Promise<Response> | undefined } }

function setup({ mode = 'iron_condor', fill = 'fill', maxRiskUsd = 50_000, maxMarginUsd = 50_000, orderTimeoutMs = 600, base = FRIDAY, missingSettleMs, autoOpen, marketFallback }: { mode?: StrategyMode; fill?: FillMode; maxRiskUsd?: number; maxMarginUsd?: number; orderTimeoutMs?: number; base?: number; missingSettleMs?: number; autoOpen?: AutoOpenSettings; marketFallback?: boolean } = {}): Setup {
  const started = Date.now();
  const hooks: Setup['hooks'] = { skewMs: 0 };
  const now = () => base + (Date.now() - started) + hooks.skewMs;
  const fake = new FakeOptions(now);
  fake.fillMode = fill;
  const client = createOptionsClient({ credentials: CREDENTIALS, fetchImpl: async (url, init) => hooks.reply?.(new URL(url), init) ?? fake.fetch(url, init) });
  const market = createOptionMarket(client, { now });
  const dir = mkdtempSync(join(tmpdir(), 'options-test-'));
  const store = openOptionsStore(join(dir, 'options.sqlite'));
  const notes: string[] = [], logs: string[] = [];
  const make = (target: OptionsStore) => createOptionsEngine({
    client, market, store: target, uid: UID, now, notify: text => { notes.push(text); hooks.onNote?.(text); }, log: line => logs.push(line),
    sleep: () => new Promise(resolve => setTimeout(resolve, 2)), pollMs: 20, sampleMs: 40, ...(missingSettleMs === undefined ? {} : { missingSettleMs }),
    settings: { maxRiskUsd, maxMarginUsd, legQty: '1', strategyMode: mode, orderTimeoutMs, estimates: DEFAULT_ESTIMATES, ...(autoOpen ? { autoOpen } : {}), ...(marketFallback ? { marketFallback } : {}) },
  });
  const engine = make(store);
  return { fake, market, engine, store, notes, logs, dir, now, make, hooks, dispose: () => { try { store.close(); } catch { /* closed */ } rmSync(dir, { recursive: true, force: true }); } };
}

async function until(check: () => boolean, ms = 8_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('等待超时');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}
const finished = (s: Setup, id: string) => until(() => TERMINAL.includes(s.engine.state().tasks[id]!.status) || s.engine.state().tasks[id]!.status === 'recovery_needed');
let requestSeq = 0;
async function open(s: Setup, extra: { minNetIncomeUsd?: number } = {}) {
  const plan = await s.engine.createPlan({ operation: 'open' });
  const started = await s.engine.startTask({ planId: plan.planId, requestId: `req-${String(++requestSeq).padStart(8, '0')}`, confirmLive: true, ...extra });
  return { plan, started };
}
const refused = (code: string) => (error: unknown) => error instanceof ContractError && error.code === code;

describe('options', { concurrency: 4 }, () => {
test('组合执行按最近 30 个任务带齐所有委托，跨 60 委托和 100 成交窗口仍用逐单核对的金额', async t => {
  const s = setup();
  t.after(() => s.dispose());
  const { started } = await open(s);
  await finished(s, started.taskId);
  const state = structuredClone(s.engine.state());
  const task = state.tasks[started.taskId]!;
  const original = s.store.executions();
  assert.equal(original.length, 4);
  const fills = [];
  for (let i = 1; i <= 30; i++) {
    const id = `history-${i}`;
    const links = task.links.map(link => `${link}-${i}`);
    state.tasks[id] = { ...task, id, links, acceptedAt: task.acceptedAt + i };
    for (const fill of original) {
      const link = `${fill.orderLinkId}-${i}`;
      const order = state.journal[fill.orderLinkId]!;
      state.journal[link] = { ...order, taskId: id, createdAt: order.createdAt + i * 1000 };
      fills.push({ ...fill, execId: `${fill.execId}-${i}`, taskId: id, orderLinkId: link, execTime: fill.execTime + i * 1000 });
    }
  }
  // One historical leg split between a limit order and its IOC fallback. Same overall size, wrong
  // quantities on each order. Another task has no ledger at all, and a third has incompatible fees.
  const first = fills[0]!;
  const split = fills[4]!;
  const base = state.journal[split.orderLinkId]!;
  base.filledQty = '0.25';
  const ioc = `ioc-${split.orderLinkId}`;
  state.journal[ioc] = { ...base, kind: 'ioc', qty: '0.75', filledQty: '0.75' };
  split.execQty = 0.5;
  fills.push({ ...split, execId: 'split', orderLinkId: ioc });
  fills[12]!.feeCurrency = 'USDT';
  const archived = fills.filter(row => row.taskId !== 'history-3').sort((a, b) => b.execTime - a.execTime);
  state.executions = archived.slice(0, 100);
  state.journal[task.links[0]!]!.terminal = false;
  s.store.saveExecutions(archived);
  s.store.save(state);
  const engine = s.make(s.store);
  const view = engine.stateView();
  assert.equal(view.tasks.length, 30);
  assert.equal(view.orders.length, 121);
  assert.equal(view.executions.length, 50);
  assert.equal(view.reconciliation.pendingOrders, 1, '展示窗口之外的未确认订单仍参与核对');
  assert.equal(engine.aiStateView().reconciliation.pendingOrders, 1);
  assert.ok(!view.executions.some(row => row.taskId === first.taskId));
  const summary = (id: string) => taskSummary(view.tasks.find(row => row.id === id)!, view.orders, view.executions);
  const oldest = summary('history-1');
  const gross = original.reduce((sum, item) => sum + (item.side === 'Sell' ? 1 : -1) * item.execPrice * item.execQty, 0);
  assert.deepEqual([oldest.completedLegs, oldest.totalLegs, oldest.ratio, oldest.amountsComplete], [4, 4, 1, true]);
  assert.deepEqual([oldest.gross, oldest.fee, oldest.net, oldest.currency], [gross, 2, gross - 2, 'USDC']);
  for (const id of ['history-2', 'history-3', 'history-4']) {
    assert.equal(summary(id).completedLegs, 4);
    assert.equal(summary(id).amountsComplete, false, id);
  }
  assert.equal(summary('history-2').legs.find(leg => leg.symbol === split.symbol)?.orders.length, 2);
  assert.equal(engine.stateView().orders, view.orders, '无写入时复用历史');
  assert.ok(!('amounts' in engine.state().tasks['history-1']!), '汇总不写入任务');
});

test('组合执行的单笔或累计手续费超出十进制范围时，仅对应任务金额待核对', async t => {
  const s = setup();
  t.after(() => s.dispose());
  const { started } = await open(s);
  await finished(s, started.taskId);
  const plan = await s.engine.createPlan({ operation: 'close' });
  const closing = await s.engine.startTask({ planId: plan.planId, requestId: 'req-close-overflow', confirmLive: true });
  await finished(s, closing.taskId);
  const state = structuredClone(s.engine.state());
  const link = state.tasks[started.taskId]!.links[0]!;
  state.journal[link]!.terminal = false;
  s.store.save(state);
  const opening = s.store.executions().filter(fill => fill.taskId === started.taskId);
  assert.equal(opening.length, 4);
  // 1e61 fails conversion for one fill. Four individually valid fees of 5e59 overflow only on output.
  for (const execFee of [1e61, 5e59]) {
    s.store.saveExecutions(opening.map(fill => ({ ...fill, execFee })));
    const view = s.make(s.store).stateView();
    assert.equal(view.tasks.find(task => task.id === started.taskId)?.amounts, null);
    assert.equal(view.tasks.find(task => task.id === closing.taskId)?.amounts?.fee, 2);
    assert.ok(view.orders.some(order => order.link === link && !order.terminal));
    assert.equal(view.reconciliation.pendingOrders, 1);
  }
});

test('期权令牌在任务、委托、成交和收益之间保留同号关联，会话仍能核对原号', async t => {
  const s = setup();
  t.after(() => s.dispose());
  const { started } = await open(s);
  await finished(s, started.taskId);
  await until(() => s.engine.state().executions.length === 4);
  const saved = s.store.load() as OptionsState;
  const [first, second] = saved.executions;
  assert.ok(first && second);
  const conflict = saved.journal[second.orderLinkId]!;
  conflict.conflictingOrderId = first.orderId;
  conflict.conflictingExecutionId = first.execId;
  s.store.save(saved);
  const engine = s.make(s.store);
  const r = await moduleReader(t, { options: optionsViews(engine) }, ['portfolio']);
  const before = s.fake.calls.length;
  const page = await (await r.page('/api/options/state')).json();
  const report = await (await r.page('/api/options/performance')).json();
  const state = await (await r.read('/api/options/state')).json() as ReturnType<typeof engine.stateView>;
  const performance = await r.tool<ReturnType<typeof engine.performanceView>>('module_state', { module: 'options', view: 'performance' });
  const originals = saved.executions.flatMap(row => [row.orderId, row.orderLinkId, row.execId].map(value => JSON.stringify(value)));
  assertMasked(page, state, originals);
  assertMasked(report, performance, originals);
  const task = state.tasks[0]!;
  assert.equal(task.id, started.taskId);
  const aliases = new Set<string>();
  for (const raw of saved.executions) {
    const fill = state.executions.find(row => row.symbol === raw.symbol)!;
    for (const id of [fill.orderId, fill.orderLinkId, fill.execId]) {
      assert.match(id, /^acct-[0-9a-f]{8}$/);
      aliases.add(id);
    }
    assert.deepEqual(fill, { ...raw, orderId: fill.orderId, orderLinkId: fill.orderLinkId, execId: fill.execId });
    assert.equal(task.links[saved.tasks[task.id]!.links.indexOf(raw.orderLinkId)], fill.orderLinkId);
    const order = state.orders.find(row => row.link === fill.orderLinkId)!;
    assert.equal(order.orderId, fill.orderId);
    assert.deepEqual(performance.groups[0]!.fills.find(row => row.symbol === raw.symbol), fill);
  }
  assert.equal(aliases.size, originals.length);
  const order = state.orders.find(row => row.symbol === second.symbol)!;
  const original = state.executions.find(row => row.symbol === first.symbol)!;
  assert.equal(order.conflictingOrderId, original.orderId);
  assert.equal(order.conflictingExecutionId, original.execId);
  assert.equal(s.fake.calls.length, before);
  assert.deepEqual(s.store.load(), saved);
});

test('期权账户、定时开仓诊断和行情快照经令牌读取，Bybit 客户端计数保持不变', async t => {
  const s = setup(), host = 'fixture.bybit.example.invalid';
  t.after(() => s.dispose());
  const saved = structuredClone(s.engine.state());
  saved.schedule.attemptWeek = isoWeek(s.now());
  saved.schedule.lastAttemptAt = s.now();
  saved.schedule.lastError = '账户核对失败 https://' + host + '/account 192.0.2.72';
  s.store.save(saved);
  const engine = s.make(s.store);
  await s.market.refresh();
  const r = await moduleReader(t, { options: optionsViews(engine) }, ['portfolio']);
  const before = s.fake.calls.length, persisted = s.store.load();
  assert.ok(before > 0);
  const page = await (await r.page('/api/options/state')).json();
  const state = await r.tool<ReturnType<typeof engine.stateView>>('module_state', { module: 'options' });
  assertMasked(page, state, ['***' + UID.slice(-4), host, '192.0.2.72']);
  assert.equal(state.settings.maxRiskUsd, 50_000);
  const chain = await r.tool<ReturnType<typeof engine.marketView>>('module_state', { module: 'options', view: 'market' });
  assert.ok(chain.rows.some(row => row.strike > 0));
  for (const view of ['performance', 'rfq']) assert.equal((await r.read('/api/options/' + view)).status, 200);
  assert.equal(s.fake.calls.length, before);
  assert.deepEqual(s.store.load(), persisted);
});

function optionReceiptRoutes(options: ReturnType<typeof optionsViews>) {
  const tradeRequests = { options: optionsTradeRequests(options) };
  // The domain worktree mounts the reader directly; the combined executor takes it through its common routes.
  return { tradeRequests, moduleHttp: registerModuleHttp([tradeRequestStatusHttp(tradeRequests)]) };
}

test('期权：铁鹰开仓四腿全部成交，跟踪数量、成交明细与飞书消息齐全，同一请求编号幂等', async () => {
  const s = setup();
  try {
    const plan = await s.engine.createPlan({ operation: 'open' });
    assert.deepEqual(plan.legs.map(leg => `${leg.side} ${leg.symbol}`).sort(), [`Buy ${symbolOf(116000, 'C')}`, `Buy ${symbolOf(84000, 'P')}`, `Sell ${symbolOf(102000, 'C')}`, `Sell ${symbolOf(98000, 'P')}`].sort());
    assert.equal(plan.minNetIncomeUsd, plan.estimatedNetUsd);
    const request = { planId: plan.planId, requestId: 'req-open-0001', confirmLive: true };
    const started = await s.engine.startTask(request);
    await finished(s, started.taskId);
    const task = s.engine.state().tasks[started.taskId]!;
    assert.equal(task.status, 'completed');
    assert.deepEqual(Object.values(s.engine.state().tracked.sizes), ['1', '1', '1', '1']);
    assert.equal(s.engine.state().tracked.groupId, started.taskId);
    assert.equal(s.fake.creates, 4);
    assert.ok([...s.fake.orders.keys()].every(link => link.startsWith('tpo-') && !link.startsWith('tpo-close-')));
    // The wings go out (and fill) before the short legs.
    assert.deepEqual([...s.fake.orders.values()].map(order => order.side), ['Buy', 'Buy', 'Sell', 'Sell']);
    await until(() => s.engine.state().executions.length === 4);
    assert.ok(s.engine.state().executions.every(item => item.taskId === started.taskId && item.chainPrice !== null && !item.reduceOnly));
    assert.ok(s.notes.some(text => text.includes('已确认')) && s.notes.some(text => text.includes('结束：已完成')));
    // The same request again answers the same task; other parameters under the same id are refused.
    assert.deepEqual(await s.engine.startTask(request), { ...started, status: 'completed' });
    await assert.rejects(s.engine.startTask({ ...request, minNetIncomeUsd: 1 }), refused('request_reused'));
    // A tracked strategy blocks another opening.
    await assert.rejects(s.engine.createPlan({ operation: 'open' }), refused('strategy_open'));
  } finally { s.dispose(); }
});

test('成交采样只查询已发送且仍在途或台账待补齐的委托', async () => {
  const s = setup({ orderTimeoutMs: 12_000 });
  s.fake.modes.set(symbolOf(116000, 'C'), 'rest');
  let release = () => {};
  const gate = new Promise<void>(resolve => { release = resolve; });
  // A fill may reach the ledger before the closed-order query confirms its terminal status.
  let confirmOrder = () => {};
  const history = new Promise<void>(resolve => { confirmOrder = resolve; });
  s.hooks.reply = (url, init) => {
    if (url.pathname === '/v5/order/history') return history.then(() => s.fake.fetch(url.href, init));
  };
  try {
    s.fake.tickerGate = gate;
    const { started } = await open(s);
    await until(() => Object.keys(s.engine.state().journal).length === 2);
    await new Promise(resolve => setTimeout(resolve, 125));
    assert.equal(s.fake.creates, 0);
    assert.ok(!s.fake.calls.some(call => call.path === '/v5/execution/list'), '首笔委托还在等盘口时跳过成交采样');
    release();
    await until(() => s.store.executions().length === 1);
    const filled = s.store.executions()[0]!.orderLinkId;
    assert.equal(s.engine.state().journal[filled]!.terminal, false);
    const pendingOffset = s.fake.calls.length;
    await until(() => s.fake.calls.slice(pendingOffset).some(call =>
      call.path === '/v5/execution/list' && call.params.get('orderLinkId') === filled));
    confirmOrder();
    await until(() => s.engine.state().journal[filled]!.terminal);
    const resting = [...s.fake.orders.values()].find(order => order.status === 'New')!.link;
    const offset = s.fake.calls.length;
    const samples = () => s.fake.calls.slice(offset).filter(call => call.path === '/v5/execution/list');
    await until(() => samples().length >= 2);
    assert.ok(samples().every(call => call.params.get('orderLinkId') === resting));
    assert.ok(s.fake.calls.slice(offset).some(call => call.path === '/v5/order/realtime'), '在途状态继续实时查询');
    s.engine.stopTask(started.taskId);
    await finished(s, started.taskId);
  } finally { release(); confirmOrder(); await s.engine.close(); s.dispose(); }
});

test('期权：平仓只平跟踪数量、reduceOnly，全部成交后策略结束并清空跟踪', async () => {
  const s = setup();
  try {
    const { started } = await open(s);
    await finished(s, started.taskId);
    const plan = await s.engine.createPlan({ operation: 'close' });
    assert.ok(plan.legs.every(leg => leg.qty === '1'));
    assert.equal(plan.maxNetCostUsd, -plan.estimatedNetUsd);
    const closing = await s.engine.startTask({ planId: plan.planId, requestId: 'req-close-0001', confirmLive: true });
    await finished(s, closing.taskId);
    const state = s.engine.state();
    assert.equal(state.tasks[closing.taskId]!.status, 'completed');
    assert.deepEqual(state.tracked, { groupId: null, sizes: {} });
    assert.equal(state.tasks[started.taskId]!.strategyStatus, 'closed');
    assert.equal(s.fake.positions.size, 0);
    const closingOrders = [...s.fake.orders.values()].filter(order => order.link.startsWith('tpo-close-'));
    assert.ok(closingOrders.every(order => order.reduceOnly));
    // The short legs are bought back before the wings are sold.
    assert.deepEqual(closingOrders.map(order => order.side), ['Buy', 'Buy', 'Sell', 'Sell']);
  } finally { s.dispose(); }
});

test('期权：买翼没有全部成交时卖出腿不下单，任务为部分成交，不留下无保护的卖出', async () => {
  const s = setup();
  s.fake.modes.set(symbolOf(116000, 'C'), 'partial');
  try {
    const { started } = await open(s);
    await finished(s, started.taskId);
    const task = s.engine.state().tasks[started.taskId]!;
    assert.equal(task.status, 'partial');
    assert.match(task.error ?? '', /卖出腿未下单/);
    assert.ok([...s.fake.orders.values()].every(order => order.side === 'Buy'));
    assert.deepEqual(Object.keys(s.engine.state().tracked.sizes).sort(), [`${symbolOf(116000, 'C')}|Buy`, `${symbolOf(84000, 'P')}|Buy`].sort());
  } finally { s.dispose(); }
});

test('期权：一腿部分成交，超时撤单后任务为部分成交，跟踪数量只记成交部分', async () => {
  const s = setup();
  s.fake.modes.set(symbolOf(102000, 'C'), 'partial');
  try {
    const { started } = await open(s);
    await finished(s, started.taskId);
    assert.equal(s.engine.state().tasks[started.taskId]!.status, 'partial');
    assert.equal(s.engine.state().tracked.sizes[`${symbolOf(102000, 'C')}|Sell`], '0.5');
    assert.equal([...s.fake.orders.values()].find(order => order.symbol === symbolOf(102000, 'C'))!.status, 'PartiallyFilledCanceled');
  } finally { s.dispose(); }
});

test('期权改单遇到 110001 或订单号冲突，按原委托核对已记账数量', async t => {
  for (const conflict of [false, true]) await t.test(conflict ? '同一关联号返回不同订单号' : '改单与撤单均拒绝时查到已成交', async () => {
    const s = setup({ orderTimeoutMs: 5_000 });
    const symbol = symbolOf(116000, 'C'), key = symbol + '|Buy';
    s.fake.modes.set(symbol, 'partial');
    const writes: { path: string; link: string }[] = [];
    let atAmend: string | undefined;
    s.hooks.reply = (url, init) => {
      if (init.method !== 'POST') return;
      const body = JSON.parse(String(init.body));
      if (body.symbol !== symbol) return;
      writes.push({ path: url.pathname, link: body.orderLinkId });
      if (url.pathname === '/v5/order/create') s.fake.shifts.set(symbol, -5);
      if (url.pathname === '/v5/order/amend') {
        atAmend = (s.store.load() as OptionsState).tracked.sizes[key];
        const order = s.fake.orders.get(body.orderLinkId)!;
        s.fake.fillRemaining(order);
        return conflict ? ok({ orderLinkId: order.link, orderId: 'different-id' }) : fail(110001);
      }
      if (url.pathname === '/v5/order/cancel') return fail(110001);
    };
    try {
      const { started } = await open(s);
      await finished(s, started.taskId);
      const original = [...s.fake.orders.values()].find(item => item.symbol === symbol)!;
      assert.equal(atAmend, '0.5');
      assert.deepEqual(writes, ['create', 'amend', 'cancel'].map(op => ({ path: '/v5/order/' + op, link: original.link })));
      assert.ok(s.fake.calls.some(call => call.path === '/v5/order/history' && call.params.get('orderLinkId') === original.link));
      await s.engine.reconcileOnce();
      const saved = s.store.load() as OptionsState, entry = saved.journal[original.link]!;
      assert.equal(entry.orderId, original.orderId);
      if (conflict) {
        assert.equal(entry.conflictingOrderId, 'different-id');
        assert.deepEqual([entry.terminal, entry.filledQty, saved.tracked.sizes[key]], [false, '0.5', '0.5']);
        assert.equal(saved.tasks[started.taskId]!.status, 'recovery_needed');
        assert.equal(s.fake.creates, 2, '未核实买翼时不会开出卖腿');
      } else {
        assert.deepEqual([entry.status, entry.terminal, entry.filledQty, saved.tracked.sizes[key]], ['filled', true, '1', '1']);
        assert.deepEqual(s.store.executions().filter(fill => fill.orderLinkId === original.link).map(fill => fill.execQty), [0.5, 0.5]);
        assert.equal(saved.tasks[started.taskId]!.status, 'completed');
        assert.equal(s.fake.creates, 4);
      }
    } finally { await s.engine.close(); s.dispose(); }
  });
});

test('期权 IOC 兜底：买翼超时未成交，剩余数量发一次 IOC 补齐后才下卖腿，任务完成', async () => {
  const s = setup({ marketFallback: true });
  s.fake.modes.set(symbolOf(116000, 'C'), 'rest');
  try {
    const plan = await s.engine.createPlan({ operation: 'open' });
    // Crossing the spread costs more than the passive estimate: the confirmed net limit must leave room for it.
    const started = await s.engine.startTask({ planId: plan.planId, requestId: 'req-ioc-0001', confirmLive: true, minNetIncomeUsd: plan.estimatedNetUsd - 500 });
    await finished(s, started.taskId);
    const task = s.engine.state().tasks[started.taskId]!;
    assert.equal(task.status, 'completed', task.error ?? '');
    const wing = [...s.fake.orders.values()].filter(order => order.symbol === symbolOf(116000, 'C'));
    assert.deepEqual(wing.map(order => [order.link.startsWith('tpo-ioc-'), order.status]), [[false, 'Cancelled'], [true, 'Filled']]);
    // The IOC buys at ask 1, the fake's mark + 10.
    assert.equal(wing[1]!.price, String(Number(s.fake.quote(symbolOf(116000, 'C')).ask1Price)));
    const ioc = Object.entries(s.engine.state().journal).find(([link]) => link.startsWith('tpo-ioc-'))!;
    assert.deepEqual([ioc[1].kind, ioc[1].qty, ioc[1].filledQty, ioc[1].taskId], ['ioc', '1', '1', started.taskId]);
    assert.equal(s.engine.state().tracked.sizes[`${symbolOf(116000, 'C')}|Buy`], '1');
    assert.equal([...s.fake.orders.values()].filter(order => order.side === 'Sell').length, 2);
    await until(() => s.engine.state().executions.some(item => item.orderLinkId.startsWith('tpo-ioc-')));
  } finally { s.dispose(); }
});

test('期权 IOC 兜底：部分成交只补剩余数量；默认净价限制挡住 IOC，卖腿不下', async () => {
  const partial = setup({ marketFallback: true });
  partial.fake.modes.set(symbolOf(84000, 'P'), 'partial');
  try {
    const plan = await partial.engine.createPlan({ operation: 'open' });
    const started = await partial.engine.startTask({ planId: plan.planId, requestId: 'req-ioc-0002', confirmLive: true, minNetIncomeUsd: plan.estimatedNetUsd - 500 });
    await finished(partial, started.taskId);
    assert.equal(partial.engine.state().tasks[started.taskId]!.status, 'completed');
    const ioc = [...partial.fake.orders.values()].find(order => order.link.startsWith('tpo-ioc-'))!;
    assert.deepEqual([ioc.symbol, ioc.qty, ioc.status], [symbolOf(84000, 'P'), '0.5', 'Filled']);
  } finally { partial.dispose(); }

  // The IOC itself only half fills: the leg ends partial and no sell goes out.
  const half = setup({ marketFallback: true });
  half.fake.modes.set(symbolOf(116000, 'C'), 'rest');
  half.fake.iocMode = 'partial';
  try {
    const plan = await half.engine.createPlan({ operation: 'open' });
    const started = await half.engine.startTask({ planId: plan.planId, requestId: 'req-ioc-0003', confirmLive: true, minNetIncomeUsd: plan.estimatedNetUsd - 5_000 });
    await finished(half, started.taskId);
    assert.equal(half.engine.state().tasks[started.taskId]!.status, 'partial');
    assert.equal(half.engine.state().tracked.sizes[`${symbolOf(116000, 'C')}|Buy`], '0.5');
    assert.ok([...half.fake.orders.values()].every(order => order.side === 'Buy'));
  } finally { half.dispose(); }

  const tight = setup({ marketFallback: true });
  tight.fake.modes.set(symbolOf(116000, 'C'), 'rest');
  try {
    const { started } = await open(tight);
    await finished(tight, started.taskId);
    const task = tight.engine.state().tasks[started.taskId]!;
    assert.equal(task.status, 'partial');
    assert.equal(task.netBlocked, true);
    assert.match(task.error ?? '', /净价限制/);
    assert.ok([...tight.fake.orders.values()].every(order => order.side === 'Buy' && !order.link.startsWith('tpo-ioc-')));
  } finally { tight.dispose(); }
});

const uncertainIocCancel = (url: URL, init: RequestInit): Response | undefined => {
  if (url.pathname === '/v5/order/cancel' && String(JSON.parse(String(init.body)).orderLinkId).startsWith('tpo-ioc-')) return fail(10016, 503);
};

// The original order's fill list must be available before an IOC can be sent. Fail the IOC's own fill reads.
const uncertainIocFills = (url: URL) => {
  if (url.pathname === '/v5/execution/list' && url.searchParams.get('orderLinkId')?.startsWith('tpo-ioc-')) return fail(10016, 503);
};

test('期权 IOC 兜底：撤单时或等待期间晚到的逐笔先于委托更新，重启后只核原单且不重复补量', async t => {
  for (const late of [false, true]) await t.test(late ? '等待期间' : '撤单时', async () => {
    const s = setup({ marketFallback: true, orderTimeoutMs: 1_000 });
    const symbol = symbolOf(116000, 'C'), key = `${symbol}|Buy`;
    s.fake.modes.set(symbol, 'rest');
    const original = () => [...s.fake.orders.values()].find(order => order.symbol === symbol)!;
    const fillBehindHistory = () => {
      const order = original();
      s.fake.fillRemaining(order);
      // Executions and position already show the fill, but the order history still has the cancellation.
      Object.assign(order, { status: 'Cancelled', cumExecQty: '0' });
    };
    if (!late) s.hooks.reply = (url, init) => {
      const order = original();
      if (url.pathname === '/v5/order/cancel' && order && String(init.body).includes(order.link) && order.status === 'New') fillBehindHistory();
      return undefined;
    };
    try {
      const { started } = await open(s, { minNetIncomeUsd: 0 });
      if (late) {
        await until(() => !!original() && s.engine.state().journal[original().link]?.terminal === true);
        fillBehindHistory();
      }
      await finished(s, started.taskId);
      const order = original(), state = s.engine.state();
      assert.equal(s.fake.positions.get(key)?.size, 1, '原单已经达到目标 1，允许兜底的数量应为零');
      assert.equal(s.fake.creates, 2, '只发两条买翼，不补买、不发卖腿');
      assert.equal(state.tasks[started.taskId]!.status, 'recovery_needed');
      assert.equal(state.journal[order.link]!.terminal, false);
      assert.deepEqual(s.store.executions().filter(row => row.orderLinkId === order.link).map(row => row.execQty), [1]);
      await assert.rejects(s.engine.createPlan({ operation: 'open' }), refused('orders_unresolved'));
      await s.engine.close();
      const restarted = s.make(s.store);
      await restarted.reconcileOnce();
      assert.equal(restarted.state().journal[order.link]!.terminal, false);
      Object.assign(order, { status: 'Filled', cumExecQty: '1' });
      await restarted.reconcileOnce();
      await restarted.reconcileOnce();
      assert.equal(restarted.state().tracked.sizes[key], '1');
      assert.equal(restarted.state().tasks[started.taskId]!.status, 'partial');
      assert.equal(s.fake.creates, 2);
      await restarted.close();
    } finally { await s.engine.close(); s.dispose(); }
  });
});

test('期权 IOC 兜底：同号实成一张但缺费的逐笔随后消失，空页与重启均不放行，原编号明细补齐后只记一张', async () => {
  const s = setup({ marketFallback: true, orderTimeoutMs: 600 });
  const symbol = symbolOf(116000, 'C'), key = `${symbol}|Buy`;
  s.fake.modes.set(symbol, 'rest');
  const original = () => [...s.fake.orders.values()].find(order => order.symbol === symbol)!;
  let badReads = 0;
  s.hooks.reply = (url, init) => {
    const order = original();
    if (!order) return;
    if (url.pathname === '/v5/order/cancel' && String(init.body).includes(order.link) && order.status === 'New') {
      s.fake.fillRemaining(order);
      Object.assign(order, { status: 'Cancelled', cumExecQty: '0' });
    }
    if (url.pathname !== '/v5/execution/list' || url.searchParams.get('orderLinkId') !== order.link) return;
    const fill = s.fake.executions.find(row => row.orderLinkId === order.link);
    const list = fill && badReads++ === 0 ? [{ ...fill, execFee: undefined }] : [];
    return ok({ category: 'option', list, nextPageCursor: '' });
  };
  try {
    const { started } = await open(s, { minNetIncomeUsd: 0 });
    await finished(s, started.taskId);
    const order = original();
    assert.ok(badReads >= 2, '第一轮明细缺费，后续明细为空');
    assert.equal(s.fake.positions.get(key)?.size, 1);
    assert.equal(s.fake.creates, 2, '不补买，不卖出');
    assert.equal(s.store.executions().some(row => row.orderLinkId === order.link), false);
    const seen = s.fake.executions.find(row => row.orderLinkId === order.link)!;
    assert.deepEqual((s.store.load() as OptionsState).journal[order.link]!.incompleteExecutions, [{ execId: seen.execId, execQty: 1 }]);
    assert.equal(s.engine.state().journal[order.link]!.terminal, false);
    assert.equal(s.engine.state().tasks[started.taskId]!.status, 'recovery_needed');
    await s.engine.close();
    const restarted = s.make(s.store);
    try {
      await restarted.reconcileOnce();
      assert.equal(restarted.state().journal[order.link]!.terminal, false);
      await assert.rejects(restarted.createPlan({ operation: 'open' }), refused('orders_unresolved'));
      Object.assign(order, { status: 'Filled', cumExecQty: '1' });
      await restarted.reconcileOnce();
      assert.equal(restarted.state().journal[order.link]!.terminal, false, '缺失的已见逐笔仍须核清');
      s.hooks.reply = undefined;
      await restarted.reconcileOnce();
      await restarted.reconcileOnce();
      assert.equal(restarted.state().journal[order.link]!.terminal, true);
      assert.equal((s.store.load() as OptionsState).journal[order.link]!.incompleteExecutions, undefined);
      assert.equal(restarted.state().tracked.sizes[key], '1');
      assert.deepEqual(s.store.executions().filter(row => row.orderLinkId === order.link).map(row => row.execQty), [1]);
      assert.equal(s.fake.creates, 2);
    } finally { await restarted.close(); }
  } finally { await s.engine.close(); s.dispose(); }
});

test('期权 IOC 兜底：原单逐笔尾页失败或部分明细未齐时不补单，核清后按原号记入半张', async t => {
  for (const missing of [false, true]) await t.test(missing ? '缺失半张明细' : '尾页读取失败', async () => {
    const s = setup({ marketFallback: true, orderTimeoutMs: 1_000 });
    const symbol = symbolOf(116000, 'C');
    s.fake.modes.set(symbol, 'partial');
    s.hooks.reply = url => {
      const link = url.searchParams.get('orderLinkId') ?? '';
      if (url.pathname !== '/v5/execution/list' || s.fake.orders.get(link)?.symbol !== symbol) return;
      if (url.searchParams.has('cursor')) return fail(10016, 503);
      return ok({ category: 'option', list: missing ? [] : s.fake.executions.filter(row => row.orderLinkId === link), nextPageCursor: missing ? '' : 'tail' });
    };
    try {
      const { started } = await open(s, { minNetIncomeUsd: 0 });
      await finished(s, started.taskId);
      const order = [...s.fake.orders.values()].find(item => item.symbol === symbol)!;
      assert.equal(s.engine.state().journal[order.link]!.terminal, false);
      assert.equal(s.engine.state().tasks[started.taskId]!.status, 'recovery_needed');
      assert.equal(s.fake.creates, 2);
      s.hooks.reply = undefined;
      await s.engine.reconcileOnce();
      assert.equal(s.engine.state().journal[order.link]!.status, 'partial');
      assert.equal(s.engine.state().tracked.sizes[`${symbol}|Buy`], '0.5');
      assert.equal(s.fake.creates, 2);
    } finally { await s.engine.close(); s.dispose(); }
  });
});

test('期权 IOC 兜底：应答丢失仍保存撤单返回的订单号，重启过 121 秒委托和成交查无也不解锁，终态恢复后计入跟踪', async () => {
  const s = setup({ marketFallback: true });
  s.fake.modes.set(symbolOf(116000, 'C'), 'rest');
  s.fake.iocMode = 'lost';
  s.hooks.reply = uncertainIocFills;
  const second = openOptionsStore(join(s.dir, 'second.sqlite'));
  try {
    const plan = await s.engine.createPlan({ operation: 'open' });
    const started = await s.engine.startTask({ planId: plan.planId, requestId: 'req-ioc-0004', confirmLive: true, minNetIncomeUsd: plan.estimatedNetUsd - 500 });
    await finished(s, started.taskId);
    assert.equal(s.engine.state().tasks[started.taskId]!.status, 'recovery_needed');
    const [link, entry] = Object.entries(s.engine.state().journal).find(([key]) => key.startsWith('tpo-ioc-'))!;
    assert.deepEqual([entry.terminal, entry.status], [false, 'unknown']);
    assert.equal(entry.orderId, s.fake.orders.get(link)!.orderId, '唯一已收到的正面证据是此前的撤单应答');
    assert.ok([...s.fake.orders.values()].every(order => order.side === 'Buy'));
    const creates = s.fake.creates;
    // The process dies with the IOC unresolved; the next one restores it and reconciliation reads it back.
    second.save(structuredClone(s.store.load()));
    s.hooks.skewMs += 121_000;
    s.hooks.reply = uncertainIocCancel;
    s.fake.failExecutions = false;
    const fills = s.fake.executions;
    s.fake.executions = [];
    const restarted = s.make(second);
    await restarted.reconcileOnce();
    await assert.rejects(restarted.createPlan({ operation: 'open' }), refused('orders_unresolved'));
    s.fake.executions = fills;
    const previous = s.fake.calls.length;
    await restarted.performanceTick();
    assert.ok(s.fake.calls.slice(previous).some(call => call.path === '/v5/execution/list' && call.params.get('orderLinkId') === link));
    assert.equal(restarted.state().journal[link]!.terminal, false, '恢复期即使能读到成交，也须单独实时确认委托终态');
    s.fake.orders.get(link)!.visible = true;
    await restarted.reconcileOnce();
    const settled = restarted.state().journal[link]!;
    assert.deepEqual([settled.terminal, settled.status, settled.filledQty], [true, 'filled', '1']);
    assert.equal(restarted.state().tasks[started.taskId]!.status, 'partial');
    assert.equal(restarted.state().tracked.sizes[`${symbolOf(116000, 'C')}|Buy`], '1');
    assert.equal(s.fake.creates, creates);
    assert.ok([...s.fake.orders.values()].every(order => order.side === 'Buy'));
  } finally { second.close(); s.dispose(); }
});

test('期权 IOC 的创建和撤单都丢失应答，最终成交查询的前页有成交、后页失败：跨重启保留台账，冲突终态不丢仓', async () => {
  const s = setup({ marketFallback: true });
  s.fake.modes.set(symbolOf(116000, 'C'), 'rest');
  s.fake.iocMode = 'lost';
  s.hooks.reply = (url, init) => uncertainIocFills(url) ?? uncertainIocCancel(url, init);
  try {
    const { started } = await open(s, { minNetIncomeUsd: 0 });
    await finished(s, started.taskId);
    const [link, entry] = Object.entries(s.engine.state().journal).find(([, item]) => item.kind === 'ioc')!;
    assert.deepEqual([entry.terminal, entry.orderId, entry.filledQty], [false, '', '0']);
    const creates = s.fake.creates, fill = s.fake.executions.find(row => row.orderLinkId === link)!;
    await s.engine.close();
    s.hooks.skewMs += 121_000;
    let pages = 0;
    s.hooks.reply = (url, init) => {
      if (url.pathname !== '/v5/execution/list' || url.searchParams.get('orderLinkId') !== link) return uncertainIocCancel(url, init);
      pages++;
      return url.searchParams.has('cursor') ? fail(10016, 503) : ok({ category: 'option', list: [fill], nextPageCursor: 'next-page' });
    };
    const restarted = s.make(s.store);
    await restarted.reconcileOnce();
    assert.equal(pages, 2, '必须在恢复对账本轮用原关联号实时读取成交');
    assert.equal(restarted.state().journal[link]!.terminal, false);
    assert.equal(s.store.executions().find(row => row.execId === fill.execId)?.execQty, 1);
    await restarted.close();

    // A pre-fix journal can have neither an id nor a recent fill, while the full SQLite ledger still has the trade.
    const legacy = s.store.load() as OptionsState;
    legacy.journal[link]!.orderId = '';
    delete legacy.journal[link]!.orderSeen;
    legacy.executions = [];
    s.store.save(legacy);
    s.hooks.reply = uncertainIocCancel;
    s.fake.failExecutions = false;
    s.fake.executions = [];
    const restored = s.make(s.store);
    const order = s.fake.orders.get(link)!;
    await restored.performanceTick();
    await restored.reconcileOnce();
    assert.equal(restored.state().journal[link]!.terminal, false, '完整台账中的成交不会因接口暂空而消失');
    Object.assign(order, { visible: true, status: 'Cancelled', cumExecQty: '0' });
    await restored.reconcileOnce();
    assert.equal(restored.state().journal[link]!.terminal, false, '声称零成交的撤单终态低于已见的一张');
    await assert.rejects(restored.createPlan({ operation: 'open' }), refused('orders_unresolved'));
    Object.assign(order, { status: 'Filled', cumExecQty: '1' });
    s.fake.failExecutions = true; // A consistent full order receipt can settle independently of an unavailable fill list.
    await restored.reconcileOnce();
    assert.deepEqual([restored.state().journal[link]!.status, restored.state().tracked.sizes[`${order.symbol}|Buy`]], ['filled', '1']);
    assert.equal(restored.state().tasks[started.taskId]!.status, 'partial');
    assert.equal(s.fake.creates, creates);
    assert.ok([...s.fake.orders.values()].every(item => item.side === 'Buy'));
    await restored.close();
  } finally { await s.engine.close(); s.dispose(); }
});

test('期权恢复：成交多次 503 前已保存委托累计 0.5，重启拒绝旧的零成交回报，同周期慢采样成功后只计入一次', async () => {
  const s = setup();
  const symbol = symbolOf(116000, 'C');
  s.fake.modes.set(symbol, 'partial');
  s.fake.failExecutions = true;
  s.hooks.reply = url => {
    if (url.pathname.startsWith('/v5/order/') && url.searchParams.get('symbol') === symbol) return ok({ category: 'option', list: [], nextPageCursor: '' });
  };
  let release = () => {};
  const response = new Promise<void>(resolve => { release = resolve; });
  try {
    const { started } = await open(s);
    await finished(s, started.taskId);
    const order = [...s.fake.orders.values()].find(item => item.symbol === symbol)!;
    assert.equal(order.status, 'PartiallyFilledCanceled');
    assert.equal(s.store.executions().some(row => row.orderLinkId === order.link), false);
    assert.equal(s.engine.state().journal[order.link]!.filledQty, '0');
    await s.engine.close();
    const first = s.make(s.store), key = `${symbol}|Buy`;
    const atRead: unknown[] = [];
    s.hooks.reply = url => {
      if (url.pathname === '/v5/execution/list' && url.searchParams.get('orderLinkId') === order.link) {
        const saved = s.store.load() as OptionsState, entry = saved.journal[order.link]!;
        atRead.push([entry.filledQty, entry.terminal, saved.tracked.sizes[key]]);
        return fail(10016, 503);
      }
    };
    await first.reconcileOnce();
    assert.deepEqual(atRead, Array(5).fill(['0.5', false, '0.5']), '每次成交读取之前，SQLite 都已有委托累计量，订单仍待核对');
    await first.close();
    const restarted = s.make(s.store);
    s.fake.failExecutions = false;
    Object.assign(order, { status: 'Cancelled', cumExecQty: '0' });
    s.hooks.reply = url => {
      if (url.pathname === '/v5/execution/list') return ok({ category: 'option', list: [], nextPageCursor: '' });
    };
    await restarted.performanceTick();
    await restarted.reconcileOnce();
    const pending = restarted.state().journal[order.link]!;
    assert.deepEqual([pending.filledQty, pending.terminal, restarted.state().tracked.sizes[key]], ['0.5', false, '0.5']);
    await assert.rejects(restarted.createPlan({ operation: 'open' }), refused('orders_unresolved'));
    Object.assign(order, { status: 'PartiallyFilledCanceled', cumExecQty: '0.5' });
    let reads = 0;
    const trace: string[] = [];
    s.hooks.reply = url => {
      if (url.searchParams.get('orderLinkId') === order.link) trace.push(url.pathname);
      if (url.pathname === '/v5/execution/list' && url.searchParams.get('orderLinkId') === order.link) {
        reads++;
        return response.then(() => ok({ category: 'option', list: s.fake.executions.filter(row => row.orderLinkId === order.link), nextPageCursor: '' }));
      }
    };
    const sampler = restarted.performanceTick();
    await until(() => reads === 1);
    const offset = s.fake.calls.length, recovery = restarted.reconcileOnce();
    await until(() => s.fake.calls.slice(offset).some(call => call.path === '/v5/order/history' && call.params.get('orderLinkId') === order.link));
    const nextSampler = restarted.performanceTick();
    await new Promise(resolve => setTimeout(resolve, 35)); // longer than five of the fake reconciliation polls
    assert.equal(restarted.state().journal[order.link]!.terminal, false);
    assert.equal(reads, 1, '并发采样只能有一次在途请求');
    const after = trace.length;
    release();
    await Promise.all([sampler, nextSampler, recovery]);
    assert.equal(reads, 2, '在途采样收齐后独立复核一次');
    assert.deepEqual(trace.slice(after), ['/v5/order/realtime', '/v5/order/history', '/v5/execution/list']);
    const confirmed = restarted.state().journal[order.link]!;
    assert.deepEqual([confirmed.terminal, confirmed.status, confirmed.filledQty], [true, 'partial', '0.5']);
    assert.equal(restarted.state().tracked.sizes[key], '0.5');
    assert.equal(restarted.state().tasks[started.taskId]!.status, 'partial');
    await restarted.close();
  } finally { release(); await s.engine.close(); s.dispose(); }
});

test('期权恢复：撤前在途的空成交页不能证明撤后零成交，原号复查捕获迟到的一张', async () => {
  const s = setup({ orderTimeoutMs: 600 });
  const symbol = symbolOf(116000, 'C'), key = `${symbol}|Buy`;
  s.fake.modes.set(symbol, 'rest');
  const original = () => [...s.fake.orders.values()].find(order => order.symbol === symbol)!;
  s.hooks.reply = (url, init) => {
    if (url.pathname === '/v5/order/cancel' && String(init.body).includes(symbol)) return fail(10016, 503);
    if (url.pathname.startsWith('/v5/order/') && url.searchParams.get('symbol') === symbol) return ok({ category: 'option', list: [], nextPageCursor: '' });
  };
  let release = () => {};
  const stale = new Promise<void>(resolve => { release = resolve; });
  try {
    const { started } = await open(s, { minNetIncomeUsd: 0 });
    await finished(s, started.taskId);
    await s.engine.close();
    const order = original(), restarted = s.make(s.store);
    let reads = 0;
    s.hooks.reply = (url, init) => {
      if (url.pathname === '/v5/order/cancel' && String(init.body).includes(order.link) && order.status === 'New') {
        s.fake.fillRemaining(order);
        Object.assign(order, { status: 'Cancelled', cumExecQty: '0' });
      }
      if (url.pathname === '/v5/execution/list' && url.searchParams.get('orderLinkId') === order.link && ++reads === 1) {
        return stale.then(() => ok({ category: 'option', list: [], nextPageCursor: '' }));
      }
    };
    try {
      const sample = restarted.performanceTick();
      await until(() => reads === 1);
      const offset = s.fake.calls.length, recovery = restarted.reconcileOnce();
      await until(() => s.fake.calls.slice(offset).some(call => call.path === '/v5/order/history' && call.params.get('orderLinkId') === order.link));
      assert.equal(s.fake.positions.get(key)?.size, 1);
      assert.equal(reads, 1);
      release();
      await Promise.all([sample, recovery]);
      assert.equal(restarted.state().journal[order.link]!.terminal, false, '旧页不能解除任务');
      assert.ok(reads >= 2);
      assert.deepEqual(s.store.executions().filter(row => row.orderLinkId === order.link).map(row => row.execQty), [1]);
      await assert.rejects(restarted.createPlan({ operation: 'open' }), refused('orders_unresolved'));
      Object.assign(order, { status: 'Filled', cumExecQty: '1' });
      await restarted.reconcileOnce();
      assert.equal(restarted.state().tracked.sizes[key], '1');
      assert.equal(restarted.state().tasks[started.taskId]!.status, 'partial');
      assert.equal(s.fake.creates, 2);
    } finally { release(); await restarted.close(); }
  } finally { release(); await s.engine.close(); s.dispose(); }
});

test('期权跟价：成交查询在途时读到部分终态，旧零成交回报不能抹掉已见的 0.5', async () => {
  const s = setup({ orderTimeoutMs: 5_000 });
  const symbol = symbolOf(116000, 'C'), key = `${symbol}|Buy`;
  s.fake.modes.set(symbol, 'partial');
  let reading = false, sawPartial = false, oldReply = false, release = () => {};
  const pending = new Promise<void>(resolve => { release = resolve; });
  s.hooks.reply = url => {
    const link = url.searchParams.get('orderLinkId') ?? '', order = s.fake.orders.get(link);
    if (order?.symbol !== symbol) return;
    const page = (list: Row[]) => ok({ category: 'option', list, nextPageCursor: '' });
    if (url.pathname === '/v5/execution/list') {
      if (oldReply) return page([]);
      reading = true;
      return pending.then(() => fail(10016, 503));
    }
    if (url.pathname !== '/v5/order/realtime' && url.pathname !== '/v5/order/history') return;
    if (!reading) return page([]);
    oldReply = sawPartial;
    sawPartial = true;
    if (oldReply) release();
    return page([{ orderId: order.orderId, orderLinkId: link, symbol, side: order.side, qty: order.qty,
      cumExecQty: oldReply ? '0' : '0.5', orderStatus: oldReply ? 'Cancelled' : 'PartiallyFilledCanceled' }]);
  };
  try {
    const { started } = await open(s);
    await finished(s, started.taskId);
    assert.ok(sawPartial && oldReply);
    const order = [...s.fake.orders.values()].find(item => item.symbol === symbol)!;
    await s.engine.reconcileOnce();
    const saved = s.store.load() as OptionsState, entry = saved.journal[order.link]!;
    assert.deepEqual([entry.status, entry.terminal, entry.filledQty, saved.tracked.sizes[key]], ['unknown', false, '0.5', '0.5']);
    assert.equal(s.store.executions().some(row => row.orderLinkId === order.link), false);
    await assert.rejects(s.engine.createPlan({ operation: 'open' }), refused('orders_unresolved'));
    s.hooks.reply = undefined;
    await s.engine.reconcileOnce();
    assert.equal(s.engine.state().journal[order.link]!.status, 'partial');
    assert.equal(s.engine.state().tracked.sizes[key], '0.5');
    assert.equal(s.fake.creates, 2);
  } finally { release(); await s.engine.close(); s.dispose(); }
});

test('期权 IOC 兜底：兜底等待期间停止不发 IOC；兜底前读不到原单时原单保持终态、不发 IOC', async () => {
  const wingOf = (s: Setup) => Object.entries(s.engine.state().journal).find(([, entry]) => entry.symbol === symbolOf(116000, 'C') && entry.kind !== 'ioc');
  const iocSent = (s: Setup) => [...s.fake.orders.values()].some(order => order.link.startsWith('tpo-ioc-')) || Object.keys(s.engine.state().journal).some(link => link.startsWith('tpo-ioc-'));

  const stopped = setup({ marketFallback: true });
  stopped.fake.modes.set(symbolOf(116000, 'C'), 'rest');
  try {
    const plan = await stopped.engine.createPlan({ operation: 'open' });
    const started = await stopped.engine.startTask({ planId: plan.planId, requestId: 'req-ioc-0005', confirmLive: true, minNetIncomeUsd: plan.estimatedNetUsd - 500 });
    // The wing timed out; the fallback is in its 0.8 s pause.
    await until(() => wingOf(stopped)?.[1].terminal === true);
    stopped.engine.stopTask(started.taskId);
    await finished(stopped, started.taskId);
    // The other wing filled, so the stopped task ends partial; nothing more went out.
    const task = stopped.engine.state().tasks[started.taskId]!;
    assert.deepEqual([task.status, task.stopRequested], ['partial', true]);
    assert.match(task.error ?? '', /IOC 兜底中断/);
    assert.equal(iocSent(stopped), false);
    assert.ok([...stopped.fake.orders.values()].every(order => order.side === 'Buy'));
  } finally { stopped.dispose(); }

  const blind = setup({ marketFallback: true });
  blind.fake.modes.set(symbolOf(116000, 'C'), 'rest');
  try {
    const plan = await blind.engine.createPlan({ operation: 'open' });
    const started = await blind.engine.startTask({ planId: plan.planId, requestId: 'req-ioc-0006', confirmLive: true, minNetIncomeUsd: plan.estimatedNetUsd - 500 });
    await until(() => wingOf(blind)?.[1].terminal === true);
    const [link] = wingOf(blind)!;
    blind.fake.orders.get(link)!.visible = false;
    await finished(blind, started.taskId);
    const task = blind.engine.state().tasks[started.taskId]!;
    assert.deepEqual([blind.engine.state().journal[link]!.terminal, blind.engine.state().journal[link]!.status], [true, 'timeout_cancelled']);
    assert.equal(task.status, 'partial');
    assert.match(task.error ?? '', /兜底前未能再次读到原订单/);
    assert.equal(iocSent(blind), false);
    assert.ok([...blind.fake.orders.values()].every(order => order.side === 'Buy'));
  } finally { blind.dispose(); }
});

const farSide = (s: Setup, leg: { symbol: string; side: 'Buy' | 'Sell' }): number => {
  const quote = s.fake.quote(leg.symbol);
  return leg.side === 'Buy' ? Math.floor(Number(quote.ask1Price) / 5) * 5 : Math.ceil(Number(quote.bid1Price) / 5) * 5;
};

test('期权对手价立即成交：计划带对手价估算，确认后每腿只发一张 IOC（先买后卖），默认限制取对手价估算，请求编号幂等', async () => {
  const s = setup();
  try {
    const plan = await s.engine.createPlan({ operation: 'open' });
    const taker = plan.taker!;
    assert.deepEqual(taker.prices, Object.fromEntries(plan.legs.map(leg => [leg.symbol, farSide(s, leg)])));
    assert.deepEqual(taker.thin, []);
    assert.ok(taker.estimatedGrossUsd < plan.estimatedGrossUsd && taker.estimatedNetUsd < plan.estimatedNetUsd);
    assert.equal(taker.minNetIncomeUsd, taker.estimatedNetUsd);
    assert.equal(Math.abs(taker.estimatedGrossUsd - plan.legs.reduce((sum, leg) => sum + (leg.side === 'Sell' ? 1 : -1) * taker.prices[leg.symbol]! * Number(leg.qty), 0)) < 1e-6, true);
    const request = { planId: plan.planId, requestId: 'req-taker-0001', confirmLive: true, execution: 'taker' as const };
    const started = await s.engine.startTask(request);
    await finished(s, started.taskId);
    const task = s.engine.state().tasks[started.taskId]!;
    assert.equal(task.status, 'completed', task.error ?? '');
    assert.equal(task.execution, 'taker');
    assert.equal(task.minNetIncomeUsd, taker.minNetIncomeUsd);
    // One create per leg, on the task's own links, each at the far side of the book; nothing followed or re-sent.
    const orders = [...s.fake.orders.values()];
    assert.equal(s.fake.creates, plan.legs.length);
    assert.deepEqual(orders.map(order => order.link).sort(), [...task.links].sort());
    assert.ok(orders.every(order => order.status === 'Filled' && order.price === String(taker.prices[order.symbol])));
    assert.ok(s.fake.calls.filter(call => call.path === '/v5/order/create').every(call => call.body?.timeInForce === 'IOC'));
    const sides = s.fake.calls.filter(call => call.path === '/v5/order/create').map(call => call.body?.side);
    assert.ok(sides.lastIndexOf('Buy') < sides.indexOf('Sell'), '买入腿先于卖出腿');
    assert.ok(task.links.every(link => s.engine.state().journal[link]?.kind === 'ioc' && s.engine.state().journal[link]?.terminal));
    for (const leg of plan.legs) assert.equal(s.engine.state().tracked.sizes[`${leg.symbol}|${leg.side}`], leg.qty);
    // The same request answers with the same task; the same id without the execution is a different request.
    assert.equal((await s.engine.startTask(request)).taskId, started.taskId);
    await assert.rejects(s.engine.startTask({ planId: plan.planId, requestId: 'req-taker-0001', confirmLive: true }), refused('request_reused'));
    assert.equal(s.fake.creates, plan.legs.length);
  } finally { s.dispose(); }
});

test('期权对手价立即成交：不勾选时任务不带标记、仍按被动价；平仓计划带对手价估算并走 reduceOnly IOC（先买后卖），执行方式非法被拒', async () => {
  const s = setup();
  try {
    const { plan, started } = await open(s);
    await finished(s, started.taskId);
    const opened = s.engine.state().tasks[started.taskId]!;
    assert.equal(opened.status, 'completed', opened.error ?? '');
    assert.equal(opened.execution, undefined);
    assert.equal(opened.minNetIncomeUsd, plan.minNetIncomeUsd);
    assert.ok(opened.links.every(link => s.engine.state().journal[link]?.kind === undefined));

    const closing = await s.engine.createPlan({ operation: 'close' });
    const taker = closing.taker!;
    assert.ok(taker, '平仓计划带对手价估算');
    assert.deepEqual(taker.prices, Object.fromEntries(closing.legs.map(leg => [leg.symbol, farSide(s, leg)])));
    assert.equal(taker.minNetIncomeUsd, null);
    assert.equal(taker.maxNetCostUsd, taker.estimatedNetUsd === 0 ? 0 : -taker.estimatedNetUsd);
    assert.ok(taker.estimatedNetUsd < closing.estimatedNetUsd, '对手价平仓净额低于被动价估算');

    const beforeCreates = s.fake.creates;
    await assert.rejects(s.engine.startTask({ planId: closing.planId, requestId: 'req-taker-0003', confirmLive: true, execution: 'market' as 'taker' }), refused('execution'));
    await assert.rejects(s.engine.startTask({ planId: closing.planId, requestId: 'req-taker-0003b', confirmLive: true, execution: 'taker', minNetIncomeUsd: 0 }), refused('net_limit_mismatch'));
    assert.equal(s.fake.creates, beforeCreates);
    assert.equal(Object.keys(s.engine.state().tasks).length, 1);

    const req = { planId: closing.planId, requestId: 'req-taker-close-0001', confirmLive: true, execution: 'taker' as const };
    const closeStarted = await s.engine.startTask(req);
    await finished(s, closeStarted.taskId);
    const closedTask = s.engine.state().tasks[closeStarted.taskId]!;
    assert.equal(closedTask.status, 'completed', closedTask.error ?? '');
    assert.equal(closedTask.execution, 'taker');
    assert.equal(closedTask.minNetIncomeUsd, null);
    assert.equal(closedTask.maxNetCostUsd, taker.maxNetCostUsd);
    const closeCreates = s.fake.calls.filter(call => call.path === '/v5/order/create' && String(call.body?.orderLinkId ?? '').startsWith('tpo-close-'));
    assert.equal(closeCreates.length, closing.legs.length);
    assert.ok(closeCreates.every(call => call.body?.timeInForce === 'IOC' && call.body?.reduceOnly === true), '平仓对手价每腿必带 IOC 与 reduceOnly: true');
    assert.ok(closeCreates.every(call => call.body?.price === String(taker.prices[String(call.body?.symbol)])));
    const closeSides = closeCreates.map(call => call.body?.side);
    assert.ok(closeSides.lastIndexOf('Buy') < closeSides.indexOf('Sell'), '平仓对手价仍先买后卖');
    assert.ok(closedTask.links.every(link => {
      const entry = s.engine.state().journal[link];
      return entry?.kind === 'ioc' && entry.reduceOnly === true && entry.terminal && entry.status === 'filled';
    }));
    assert.deepEqual(s.engine.state().tracked.sizes, {});
    assert.equal(s.engine.state().tasks[started.taskId]!.strategyStatus, 'closed');
    // Same requestId is idempotent; dropping execution or altering limit is refused.
    assert.equal((await s.engine.startTask(req)).taskId, closeStarted.taskId);
    await assert.rejects(s.engine.startTask({ planId: closing.planId, requestId: 'req-taker-close-0001', confirmLive: true }), refused('request_reused'));
    await assert.rejects(s.engine.startTask({ ...req, maxNetCostUsd: 999 }), refused('request_reused'));
    assert.equal(s.fake.creates, beforeCreates + closing.legs.length);
  } finally { s.dispose(); }
});

test('期权对手价立即成交：IOC 只成交一半时任务部分成交、卖腿不下、不补单；IOC 完全没成交时任务失败', async () => {
  const half = setup();
  half.fake.iocMode = 'partial';
  try {
    const plan = await half.engine.createPlan({ operation: 'open' });
    const started = await half.engine.startTask({ planId: plan.planId, requestId: 'req-taker-0004', confirmLive: true, execution: 'taker' });
    await finished(half, started.taskId);
    const task = half.engine.state().tasks[started.taskId]!;
    assert.equal(task.status, 'partial');
    assert.match(task.error ?? '', /对手价 IOC 只成交 0\.5 \/ 1，其余已撤销、不补单/);
    assert.match(task.error ?? '', /买入腿未全部成交，卖出腿未下单/);
    const buys = plan.legs.filter(leg => leg.side === 'Buy');
    assert.equal(half.fake.creates, buys.length);
    assert.ok([...half.fake.orders.values()].every(order => order.side === 'Buy' && order.status === 'PartiallyFilledCanceled'));
    for (const leg of buys) assert.equal(half.engine.state().tracked.sizes[`${leg.symbol}|Buy`], '0.5');
  } finally { half.dispose(); }

  const none = setup();
  none.fake.iocMode = 'rest';
  try {
    const plan = await none.engine.createPlan({ operation: 'open' });
    const started = await none.engine.startTask({ planId: plan.planId, requestId: 'req-taker-0005', confirmLive: true, execution: 'taker' });
    await finished(none, started.taskId);
    const task = none.engine.state().tasks[started.taskId]!;
    assert.equal(task.status, 'failed');
    assert.match(task.error ?? '', /对手价 IOC 只成交 0 \/ 1/);
    assert.equal(none.fake.creates, plan.legs.filter(leg => leg.side === 'Buy').length);
    assert.deepEqual(none.engine.state().tracked.sizes, {});
  } finally { none.dispose(); }
});

test('期权对手价立即成交：受理前按当前对手价核对净价限制，超出时不受理、不下单，计划仍可用更宽的限制提交；第一档数量不足时标出', async () => {
  const s = setup();
  try {
    const plan = await s.engine.createPlan({ operation: 'open' });
    // The passive estimate as the limit: the far side of the book cannot meet it.
    await assert.rejects(s.engine.startTask({ planId: plan.planId, requestId: 'req-taker-0006', confirmLive: true, execution: 'taker', minNetIncomeUsd: plan.estimatedNetUsd }), refused('taker_limit'));
    // The book moved against the plan after it was made: the default (far-side) limit no longer holds either.
    const sell = plan.legs.find(leg => leg.side === 'Sell')!;
    s.fake.shifts.set(sell.symbol, -60);
    await assert.rejects(s.engine.startTask({ planId: plan.planId, requestId: 'req-taker-0007', confirmLive: true, execution: 'taker' }), refused('taker_limit'));
    assert.equal(s.fake.creates, 0);
    assert.deepEqual(s.engine.state().tasks, {});
    assert.deepEqual(s.engine.state().journal, {});
    const started = await s.engine.startTask({ planId: plan.planId, requestId: 'req-taker-0008', confirmLive: true, execution: 'taker', minNetIncomeUsd: plan.taker!.estimatedNetUsd - 500 });
    await finished(s, started.taskId);
    const task = s.engine.state().tasks[started.taskId]!;
    assert.equal(task.status, 'completed', task.error ?? '');
    assert.equal([...s.fake.orders.values()].find(order => order.symbol === sell.symbol)!.price, String(farSide(s, sell)));
  } finally { s.dispose(); }

  // The fake's first level holds 5 BTC: a 6 BTC leg is marked thin on every leg.
  const thin = setup({ maxRiskUsd: 5_000_000, maxMarginUsd: 5_000_000 });
  try {
    const plan = await thin.engine.createPlan({ operation: 'open', quantity: '6' });
    assert.deepEqual([...plan.taker!.thin].sort(), plan.legs.map(leg => leg.symbol).sort());
  } finally { thin.dispose(); }
});

test('期权对手价立即成交：第一档数量不足不受理、不下单', async () => {
  const thin = setup({ maxRiskUsd: 5_000_000, maxMarginUsd: 5_000_000 });
  try {
    const plan = await thin.engine.createPlan({ operation: 'open', quantity: '6' });
    await assert.rejects(thin.engine.startTask({ planId: plan.planId, requestId: 'req-taker-0012', confirmLive: true, execution: 'taker', minNetIncomeUsd: plan.taker!.estimatedNetUsd - 50_000 }),
      (error: unknown) => error instanceof ContractError && error.code === 'taker_limit' && /数量不足/.test(error.message));
    assert.equal(thin.fake.creates, 0);
    assert.deepEqual(thin.engine.state().tasks, {});
  } finally { thin.dispose(); }
});

test('期权对手价立即成交：受理后发单时盘口变差，买腿成交、变差的卖腿被净价限制拦下不发', async () => {
  // The book is fine at admission and turns once the first order is on its way: each IOC is still reserved when sent.
  const moved = setup();
  try {
    const plan = await moved.engine.createPlan({ operation: 'open' });
    const sell = plan.legs.find(leg => leg.side === 'Sell')!;
    moved.hooks.reply = (url, init) => { if (init.method === 'POST' && url.pathname === '/v5/order/create') moved.fake.shifts.set(sell.symbol, -60); return undefined; };
    const started = await moved.engine.startTask({ planId: plan.planId, requestId: 'req-taker-0013', confirmLive: true, execution: 'taker' });
    await finished(moved, started.taskId);
    const task = moved.engine.state().tasks[started.taskId]!;
    assert.equal(task.status, 'partial');
    assert.equal(task.netBlocked, true);
    assert.match(task.error ?? '', /净价限制/);
    assert.ok(![...moved.fake.orders.values()].some(order => order.symbol === sell.symbol));
    for (const leg of plan.legs.filter(item => item.side === 'Buy')) assert.equal(moved.engine.state().tracked.sizes[`${leg.symbol}|Buy`], leg.qty);
    assert.ok(moved.fake.creates <= plan.legs.length - 1);
  } finally { moved.dispose(); }
});

test('期权对手价立即成交：IOC 应答丢失且读不到委托时任务转待核对、卖腿不发；重启后只核对不重发，委托可见后按成交结算', async () => {
  const s = setup();
  s.fake.iocMode = 'lost';
  s.fake.failExecutions = true;
  const second = openOptionsStore(join(s.dir, 'second.sqlite'));
  try {
    const plan = await s.engine.createPlan({ operation: 'open' });
    const buys = plan.legs.filter(leg => leg.side === 'Buy');
    const started = await s.engine.startTask({ planId: plan.planId, requestId: 'req-taker-0014', confirmLive: true, execution: 'taker' });
    await finished(s, started.taskId);
    const task = s.engine.state().tasks[started.taskId]!;
    assert.equal(task.status, 'recovery_needed');
    const creates = s.fake.creates;
    assert.equal(creates, buys.length);
    assert.ok([...s.fake.orders.values()].every(order => order.side === 'Buy'));
    const buyLinks = task.links.filter(link => s.engine.state().journal[link]);
    assert.equal(buyLinks.length, buys.length);
    for (const link of buyLinks) assert.deepEqual([s.engine.state().journal[link]!.kind, s.engine.state().journal[link]!.terminal], ['ioc', false]);
    // The process dies with the IOCs unresolved: the next one only reads, never sends.
    second.save(structuredClone(s.store.load()));
    s.fake.failExecutions = false;
    const restarted = s.make(second);
    await restarted.reconcileOnce();
    await assert.rejects(restarted.createPlan({ operation: 'open' }), refused('orders_unresolved'));
    assert.equal(s.fake.creates, creates);
    for (const order of s.fake.orders.values()) order.visible = true;
    await restarted.reconcileOnce();
    for (const link of buyLinks) assert.deepEqual([restarted.state().journal[link]!.terminal, restarted.state().journal[link]!.status, restarted.state().journal[link]!.filledQty], [true, 'filled', '1']);
    assert.equal(restarted.state().tasks[started.taskId]!.status, 'partial');
    for (const leg of buys) assert.equal(restarted.state().tracked.sizes[`${leg.symbol}|Buy`], '1');
    assert.equal(s.fake.creates, creates);
    assert.ok([...s.fake.orders.values()].every(order => order.side === 'Buy'));
  } finally { second.close(); s.dispose(); }
});

test('期权平仓对手价：深度不足与净价超限（含净收入与净支出平仓）受理前零副作用拒绝，平仓不受开仓风险预算误拦', async () => {
  // 1) Depth insufficient (6 BTC > fake first level 5 BTC) -> 409 taker_limit, close-specific wording.
  const thin = setup({ maxRiskUsd: 5_000_000, maxMarginUsd: 5_000_000 });
  try {
    const openedPlan = await thin.engine.createPlan({ operation: 'open', quantity: '6' });
    const opened = await thin.engine.startTask({ planId: openedPlan.planId, requestId: 'req-close-thin-open', confirmLive: true });
    await finished(thin, opened.taskId);
    const closePlan = await thin.engine.createPlan({ operation: 'close' });
    assert.deepEqual([...closePlan.taker!.thin].sort(), closePlan.legs.map(leg => leg.symbol).sort());
    const creates = thin.fake.creates;
    await assert.rejects(
      thin.engine.startTask({ planId: closePlan.planId, requestId: 'req-close-thin-0001', confirmLive: true, execution: 'taker', maxNetCostUsd: 50_000 }),
      (error: unknown) => error instanceof ContractError && error.code === 'taker_limit' && /数量不足/.test(error.message) && !/请减小数量/.test(error.message),
    );
    assert.equal(thin.fake.creates, creates);
    assert.equal(Object.keys(thin.engine.state().tasks).length, 1);
  } finally { thin.dispose(); }

  // 2) Net-cost close + net-credit close preflight refusal and recovery with wider allowance; tight risk budget does not block close (L084).
  const s = setup();
  const tightStore = openOptionsStore(join(s.dir, 'tight.sqlite'));
  try {
    // Open a debit call spread so closing it yields net credit (maxNetCostUsd < 0).
    const put96 = symbolOf(96_000, 'P'), put98 = symbolOf(98_000, 'P');
    const openPlan = await s.engine.createPlan({
      operation: 'open', mode: 'ai_custom', proposalId: 'c1d2e3f4a5b60708',
      customLegs: [{ symbol: put98, side: 'Buy', qty: '1' }, { symbol: put96, side: 'Sell', qty: '1' }],
      customLimits: { maxRiskUsd: 50_000, maxMarginUsd: 50_000, allowNakedShort: false },
    });
    const openStarted = await s.engine.startTask({ planId: openPlan.planId, requestId: 'req-close-credit-open', confirmLive: true });
    await finished(s, openStarted.taskId);

    const creditClose = await s.engine.createPlan({ operation: 'close', groupId: openStarted.taskId });
    assert.ok(creditClose.taker!.estimatedNetUsd > 0 && creditClose.taker!.maxNetCostUsd! < 0, '价差平仓应为净收入');
    const createsBefore = s.fake.creates;
    // Passive limit is tighter than taker estimate -> rejected before admission.
    await assert.rejects(
      s.engine.startTask({ planId: creditClose.planId, requestId: 'req-close-credit-0001', confirmLive: true, execution: 'taker', maxNetCostUsd: creditClose.maxNetCostUsd! }),
      (error: unknown) => error instanceof ContractError && error.code === 'taker_limit' && /最低净收入/.test(error.message),
    );
    // Book worsens into net cost -> default taker limit rejected with net-cost wording, zero side effects.
    s.fake.shifts.set(put96, 150);
    s.fake.shifts.set(put98, -150);
    await assert.rejects(
      s.engine.startTask({ planId: creditClose.planId, requestId: 'req-close-credit-0002', confirmLive: true, execution: 'taker' }),
      (error: unknown) => error instanceof ContractError && error.code === 'taker_limit' && /差于确认限制/.test(error.message),
    );
    assert.equal(s.fake.creates, createsBefore);
    assert.equal(Object.keys(s.engine.state().tasks).length, 1);

    // Reload with tight maxRiskUsd/maxMarginUsd (1 USD): close taker must still skip proposedRisk (L084) and succeed with wider maxNetCostUsd.
    tightStore.save(structuredClone(s.store.load()));
    const tightEngine = createOptionsEngine({
      client: createOptionsClient({ credentials: CREDENTIALS, fetchImpl: s.fake.fetch }),
      market: s.market, store: tightStore, uid: UID, now: s.now, notify: () => undefined, log: () => undefined,
      sleep: () => new Promise(resolve => setTimeout(resolve, 2)), pollMs: 20, sampleMs: 40,
      settings: { maxRiskUsd: 1, maxMarginUsd: 1, legQty: '1', strategyMode: 'iron_condor', orderTimeoutMs: 600, estimates: DEFAULT_ESTIMATES },
    });
    const debitClose = await tightEngine.createPlan({ operation: 'close', groupId: openStarted.taskId });
    assert.ok(debitClose.taker!.estimatedNetUsd < 0 && debitClose.taker!.maxNetCostUsd! > 0, '盘口恶化后平仓转为净支出');
    await assert.rejects(
      tightEngine.startTask({ planId: debitClose.planId, requestId: 'req-close-debit-0001', confirmLive: true, execution: 'taker', maxNetCostUsd: debitClose.taker!.maxNetCostUsd! - 10 }),
      (error: unknown) => error instanceof ContractError && error.code === 'taker_limit' && /最高净支出/.test(error.message),
    );
    const closeStarted = await tightEngine.startTask({ planId: debitClose.planId, requestId: 'req-close-debit-0002', confirmLive: true, execution: 'taker' });
    await until(() => TERMINAL.includes(tightEngine.state().tasks[closeStarted.taskId]!.status));
    const task = tightEngine.state().tasks[closeStarted.taskId]!;
    assert.equal(task.status, 'completed', task.error ?? '');
    assert.deepEqual(tightEngine.state().tracked.sizes, {});
  } finally { tightStore.close(); s.dispose(); }
});

test('期权平仓对手价：部分成交与零成交不发卖腿，盘口变差拦卖腿，应答丢失重启只核对不重发并按 reduceOnly 扣减原组', async () => {
  // 1) Partial fill on buy-back leg: sells do not go out, only filled half is deducted from tracked group.
  const partial = setup();
  try {
    const opened = await open(partial);
    await finished(partial, opened.started.taskId);
    const openCreates = partial.fake.creates;
    partial.fake.iocMode = 'partial';
    const plan = await partial.engine.createPlan({ operation: 'close' });
    const buys = plan.legs.filter(leg => leg.side === 'Buy');
    const started = await partial.engine.startTask({ planId: plan.planId, requestId: 'req-close-ioc-partial', confirmLive: true, execution: 'taker' });
    await finished(partial, started.taskId);
    const task = partial.engine.state().tasks[started.taskId]!;
    assert.equal(task.status, 'partial');
    assert.match(task.error ?? '', /对手价 IOC 只成交 0\.5 \/ 1，其余已撤销、不补单/);
    assert.match(task.error ?? '', /买入腿未全部成交，卖出腿未下单/);
    assert.equal(partial.fake.creates - openCreates, buys.length);
    for (const leg of buys) assert.equal(partial.engine.state().trackedGroups[opened.started.taskId]?.[`${leg.symbol}|Sell`], '0.5');
    for (const leg of plan.legs.filter(item => item.side === 'Sell')) assert.equal(partial.engine.state().trackedGroups[opened.started.taskId]?.[`${leg.symbol}|Buy`], '1');
  } finally { partial.dispose(); }

  // 2) Zero fill on buy-back leg: task fails, sells do not go out, tracked group stays intact.
  const none = setup();
  try {
    const opened = await open(none);
    await finished(none, opened.started.taskId);
    const beforeTracked = structuredClone(none.engine.state().tracked.sizes);
    none.fake.iocMode = 'rest';
    const plan = await none.engine.createPlan({ operation: 'close' });
    const started = await none.engine.startTask({ planId: plan.planId, requestId: 'req-close-ioc-none', confirmLive: true, execution: 'taker' });
    await finished(none, started.taskId);
    const task = none.engine.state().tasks[started.taskId]!;
    assert.equal(task.status, 'failed');
    assert.match(task.error ?? '', /对手价 IOC 只成交 0 \/ 1/);
    assert.deepEqual(none.engine.state().tracked.sizes, beforeTracked);
  } finally { none.dispose(); }

  // 3) Book worsens after admission: buy-back fills, worsened sell wing is blocked by reserveNet.
  const moved = setup();
  try {
    const opened = await open(moved);
    await finished(moved, opened.started.taskId);
    const plan = await moved.engine.createPlan({ operation: 'close' });
    const sell = plan.legs.find(leg => leg.side === 'Sell')!;
    moved.hooks.reply = (url, init) => {
      if (init.method === 'POST' && url.pathname === '/v5/order/create') moved.fake.shifts.set(sell.symbol, -60);
      return undefined;
    };
    const started = await moved.engine.startTask({ planId: plan.planId, requestId: 'req-close-ioc-moved', confirmLive: true, execution: 'taker' });
    await finished(moved, started.taskId);
    const task = moved.engine.state().tasks[started.taskId]!;
    assert.equal(task.status, 'partial');
    assert.equal(task.netBlocked, true);
    assert.match(task.error ?? '', /净价限制/);
    const closeOrders = [...moved.fake.orders.values()].filter(order => order.link.startsWith('tpo-close-'));
    assert.ok(closeOrders.every(order => order.reduceOnly && order.symbol !== sell.symbol));
  } finally { moved.dispose(); }

  // 4) Lost IOC reply on close -> recovery_needed, sells not sent; after restart reconcileOnce deducts tracked group without resending.
  const lost = setup();
  const second = openOptionsStore(join(lost.dir, 'close-lost.sqlite'));
  try {
    const opened = await open(lost);
    await finished(lost, opened.started.taskId);
    const openCreates = lost.fake.creates;
    lost.fake.iocMode = 'lost';
    lost.fake.failExecutions = true;
    const plan = await lost.engine.createPlan({ operation: 'close' });
    const buys = plan.legs.filter(leg => leg.side === 'Buy');
    const started = await lost.engine.startTask({ planId: plan.planId, requestId: 'req-close-ioc-lost', confirmLive: true, execution: 'taker' });
    await finished(lost, started.taskId);
    const task = lost.engine.state().tasks[started.taskId]!;
    assert.equal(task.status, 'recovery_needed');
    const createsAfterBuy = lost.fake.creates;
    assert.equal(createsAfterBuy - openCreates, buys.length);
    const buyLinks = task.links.filter(link => lost.engine.state().journal[link]);
    assert.equal(buyLinks.length, buys.length);
    for (const link of buyLinks) {
      const entry = lost.engine.state().journal[link]!;
      assert.deepEqual([entry.kind, entry.reduceOnly, entry.terminal], ['ioc', true, false]);
    }
    second.save(structuredClone(lost.store.load()));
    lost.fake.failExecutions = false;
    const restarted = lost.make(second);
    await restarted.reconcileOnce();
    assert.equal(restarted.state().tasks[started.taskId]!.status, 'recovery_needed');
    assert.equal(lost.fake.creates, createsAfterBuy);
    for (const order of lost.fake.orders.values()) order.visible = true;
    await restarted.reconcileOnce();
    assert.equal(restarted.state().tasks[started.taskId]!.status, 'partial');
    assert.equal(lost.fake.creates, createsAfterBuy, '重启对账不重发委托');
    for (const leg of buys) assert.equal(restarted.state().trackedGroups[opened.started.taskId]?.[`${leg.symbol}|Sell`], undefined, '已买回空头腿从跟踪组扣清');
    for (const leg of plan.legs.filter(item => item.side === 'Sell')) assert.equal(restarted.state().trackedGroups[opened.started.taskId]?.[`${leg.symbol}|Buy`], '1', '未下卖腿仍保留在跟踪组');
  } finally { second.close(); lost.dispose(); }
});

test('期权被动跟价超时：零成交与部分成交写入明确超时说明并透出至任务与告警，非超时撤单/停止/外部撤单/恰好成交/未知不串味', async () => {
  // 1) Close buy leg times out unfilled (0 filled) -> explicit bid-1 timeout reason in journal, task.error and Feishu note.
  const closeTimeout = setup({ orderTimeoutMs: 250 });
  try {
    const opened = await open(closeTimeout);
    await finished(closeTimeout, opened.started.taskId);
    closeTimeout.fake.fillMode = 'rest';
    const plan = await closeTimeout.engine.createPlan({ operation: 'close' });
    const started = await closeTimeout.engine.startTask({ planId: plan.planId, requestId: 'req-timeout-close-0', confirmLive: true });
    await finished(closeTimeout, started.taskId);
    const task = closeTimeout.engine.state().tasks[started.taskId]!;
    assert.equal(task.status, 'failed');
    assert.match(task.error ?? '', /挂买一跟价超时（250 毫秒）未成交，已撤单/);
    assert.match(task.error ?? '', /买入腿未全部成交，卖出腿未下单/);
    assert.ok(closeTimeout.notes.some(note => note.includes(task.id) && note.includes('挂买一跟价超时（250 毫秒）未成交，已撤单')));
    const buyEntries = Object.values(closeTimeout.engine.state().journal).filter(entry => entry.taskId === task.id);
    assert.ok(buyEntries.length > 0 && buyEntries.every(entry => entry.status === 'timeout_cancelled' && /挂买一跟价超时（250 毫秒）未成交，已撤单/.test(entry.message ?? '')));
  } finally { closeTimeout.dispose(); }

  // 2) Sell leg times out partially filled -> ask-1 partial timeout reason in journal and task.error.
  const partialTimeout = setup({ orderTimeoutMs: 250 });
  try {
    const sellCall = symbolOf(102_000, 'C');
    partialTimeout.fake.modes.set(sellCall, 'partial');
    const { started } = await open(partialTimeout);
    await finished(partialTimeout, started.taskId);
    const task = partialTimeout.engine.state().tasks[started.taskId]!;
    assert.equal(task.status, 'partial');
    assert.match(task.error ?? '', new RegExp(`${sellCall} 挂卖一跟价超时（250 毫秒）仅成交 0\\.5 / 1，剩余已撤单`));
    const entry = Object.values(partialTimeout.engine.state().journal).find(item => item.taskId === task.id && item.symbol === sellCall)!;
    assert.equal(entry.status, 'partial');
    assert.match(entry.message ?? '', /挂卖一跟价超时（250 毫秒）仅成交 0\.5 \/ 1，剩余已撤单/);
  } finally { partialTimeout.dispose(); }

  // 3) Manual stop must NOT be labelled as follow timeout.
  const stopped = setup({ fill: 'rest', orderTimeoutMs: 30_000 });
  try {
    const { started } = await open(stopped);
    await until(() => stopped.fake.orders.size === 2);
    stopped.engine.stopTask(started.taskId);
    await finished(stopped, started.taskId);
    const task = stopped.engine.state().tasks[started.taskId]!;
    assert.equal(task.status, 'stopped');
    assert.doesNotMatch(task.error ?? '', /跟价超时/);
    for (const entry of Object.values(stopped.engine.state().journal)) assert.doesNotMatch(entry.message ?? '', /跟价超时/);
  } finally { stopped.dispose(); }

  // 4) Net-limit breach must NOT be labelled as follow timeout.
  const netBlocked = setup({ fill: 'rest', orderTimeoutMs: 30_000 });
  try {
    const plan = await netBlocked.engine.createPlan({ operation: 'open' });
    const started = await netBlocked.engine.startTask({ planId: plan.planId, requestId: 'req-timeout-netblock', confirmLive: true, minNetIncomeUsd: plan.estimatedNetUsd + 1 });
    await finished(netBlocked, started.taskId);
    const task = netBlocked.engine.state().tasks[started.taskId]!;
    assert.equal(task.netBlocked, true);
    assert.doesNotMatch(task.error ?? '', /跟价超时/);
    for (const entry of Object.values(netBlocked.engine.state().journal)) assert.doesNotMatch(entry.message ?? '', /跟价超时/);
  } finally { netBlocked.dispose(); }

  // 5) Externally cancelled on exchange during polling -> no timeout message.
  const external = setup({ fill: 'rest', orderTimeoutMs: 30_000 });
  try {
    const { started } = await open(external);
    await until(() => external.fake.orders.size === 2);
    for (const order of external.fake.orders.values()) order.status = 'Cancelled';
    await finished(external, started.taskId);
    const task = external.engine.state().tasks[started.taskId]!;
    assert.equal(task.status, 'failed');
    assert.doesNotMatch(task.error ?? '', /跟价超时/);
    for (const entry of Object.values(external.engine.state().journal)) {
      assert.equal(entry.status, 'timeout_cancelled');
      assert.equal(entry.message, undefined);
    }
  } finally { external.dispose(); }

  // 6) Filled right as deadline cancel hits -> stays filled with no timeout message.
  const filledAtCancel = setup({ fill: 'rest', orderTimeoutMs: 120 });
  try {
    filledAtCancel.hooks.reply = (url, init) => {
      if (init.method === 'POST' && url.pathname === '/v5/order/cancel') {
        const body = JSON.parse(String(init.body)) as { orderLinkId: string };
        const order = filledAtCancel.fake.orders.get(body.orderLinkId);
        if (order && order.status === 'New') filledAtCancel.fake.fillRemaining(order);
        return ok({ orderId: order?.orderId ?? '', orderLinkId: body.orderLinkId });
      }
      return undefined;
    };
    const { started } = await open(filledAtCancel);
    await finished(filledAtCancel, started.taskId);
    const task = filledAtCancel.engine.state().tasks[started.taskId]!;
    assert.equal(task.status, 'completed', task.error ?? '');
    assert.equal(task.error, null);
    for (const entry of Object.values(filledAtCancel.engine.state().journal)) {
      assert.equal(entry.status, 'filled');
      assert.equal(entry.message, undefined);
    }
  } finally { filledAtCancel.dispose(); }

  // 7) Unknown after timeout reconcile -> keeps unknown message, not timeout message.
  const unknown = setup({ fill: 'invisible', orderTimeoutMs: 120 });
  try {
    const { started } = await open(unknown);
    await finished(unknown, started.taskId);
    const task = unknown.engine.state().tasks[started.taskId]!;
    assert.equal(task.status, 'recovery_needed');
    assert.doesNotMatch(task.error ?? '', /跟价超时/);
    for (const entry of Object.values(unknown.engine.state().journal)) {
      assert.equal(entry.terminal, false);
      assert.match(entry.message ?? '', /订单状态未知/);
      assert.doesNotMatch(entry.message ?? '', /跟价超时/);
    }
  } finally { unknown.dispose(); }
});

test('期权 IOC 兜底延迟重查晚到成交：原单升为满成清除超时说明，升为更高部分成交刷新成交量说明', async () => {
  const wingSymbol = symbolOf(116_000, 'C');
  const wingOf = (s: Setup) => Object.entries(s.engine.state().journal).find(([, entry]) => entry.symbol === wingSymbol && entry.kind !== 'ioc');

  // 1) Late full fill arrives during FALLBACK_DELAY_MS -> clears stale timeout note and skips IOC fallback.
  const lateFull = setup({ marketFallback: true, orderTimeoutMs: 250 });
  lateFull.fake.modes.set(wingSymbol, 'rest');
  try {
    const plan = await lateFull.engine.createPlan({ operation: 'open' });
    const started = await lateFull.engine.startTask({ planId: plan.planId, requestId: 'req-fallback-late-full', confirmLive: true, minNetIncomeUsd: plan.estimatedNetUsd - 500 });
    await until(() => wingOf(lateFull)?.[1].terminal === true);
    const [link, timedOutEntry] = wingOf(lateFull)!;
    assert.match(timedOutEntry.message ?? '', /挂买一跟价超时（250 毫秒）未成交，已撤单/);
    lateFull.fake.fillRemaining(lateFull.fake.orders.get(link)!);
    await finished(lateFull, started.taskId);
    const task = lateFull.engine.state().tasks[started.taskId]!;
    assert.equal(task.status, 'completed', task.error ?? '');
    assert.equal(task.error, null);
    const finalEntry = lateFull.engine.state().journal[link]!;
    assert.deepEqual([finalEntry.status, finalEntry.filledQty, finalEntry.message], ['filled', '1', undefined]);
    assert.equal([...lateFull.fake.orders.values()].some(order => order.link.startsWith('tpo-ioc-')), false);
  } finally { lateFull.dispose(); }

  // 2) Late partial fill (0 -> 0.4) arrives during FALLBACK_DELAY_MS -> refreshes timeout note to 0.4 / 1 and IOC fills remaining 0.6.
  const latePartial = setup({ marketFallback: true, orderTimeoutMs: 250 });
  latePartial.fake.modes.set(wingSymbol, 'rest');
  try {
    const plan = await latePartial.engine.createPlan({ operation: 'open' });
    const started = await latePartial.engine.startTask({ planId: plan.planId, requestId: 'req-fallback-late-partial', confirmLive: true, minNetIncomeUsd: plan.estimatedNetUsd - 500 });
    await until(() => wingOf(latePartial)?.[1].terminal === true);
    const [link, timedOutEntry] = wingOf(latePartial)!;
    assert.match(timedOutEntry.message ?? '', /挂买一跟价超时（250 毫秒）未成交，已撤单/);
    const order = latePartial.fake.orders.get(link)!;
    latePartial.fake.fill(order, 0.4);
    order.status = 'PartiallyFilledCanceled';
    await finished(latePartial, started.taskId);
    const task = latePartial.engine.state().tasks[started.taskId]!;
    assert.equal(task.status, 'completed', task.error ?? '');
    const finalEntry = latePartial.engine.state().journal[link]!;
    assert.equal(finalEntry.status, 'partial');
    assert.equal(finalEntry.filledQty, '0.4');
    assert.match(finalEntry.message ?? '', /挂买一跟价超时（250 毫秒）仅成交 0\.4 \/ 1，剩余已撤单/);
    const ioc = [...latePartial.fake.orders.values()].find(item => item.link.startsWith('tpo-ioc-'))!;
    assert.deepEqual([ioc.symbol, ioc.qty, ioc.status], [wingSymbol, '0.6', 'Filled']);
  } finally { latePartial.dispose(); }
});

test('期权跟价 amend / create 撞截止时间与秒级时长文案：超时撤单、部分成交、撤单满成、未知状态与未下单严格分流', async () => {
  const spec = { symbol: 'BTC-25DEC26-42000-P-USDT', side: 'Buy' as const, qty: '0.08', link: 'tpo-close-deadline-0', reduceOnly: true, tick: '5' };
  const runAmendAtDeadline = async (reconcileRow: Row | null) => {
    let clock = 0;
    let poll = 0;
    let cancelled = 0;
    const client = {
      async ticker() { return { bid1Price: poll === 0 ? '285' : '290', ask1Price: '295' }; },
      async create(_spec: unknown, _signal: AbortSignal, beforeSend?: () => void) { beforeSend?.(); return { orderId: 'ord-amend-1', orderLinkId: spec.link }; },
      async amend(_sym: string, _link: string, _price: string, _signal: AbortSignal, beforeSend?: () => void) {
        clock = 280_000;
        beforeSend?.();
        throw new Error('should have thrown DEADLINE_ERROR in beforeSend');
      },
      async cancel() { cancelled += 1; return { orderId: 'ord-amend-1', orderLinkId: spec.link }; },
      async order() {
        if (cancelled === 0) return { orderId: 'ord-amend-1', orderLinkId: spec.link, side: 'Buy', qty: '0.08', cumExecQty: '0', orderStatus: 'New' };
        return reconcileRow;
      },
    } as unknown as OptionsClient;
    const recorded: Array<{ status: string; terminal: boolean; filledQty: string; message?: string }> = [];
    const outcome = await followOrder(client, spec, {
      now: () => clock,
      deadline: 280_000,
      timeoutMs: 280_000,
      pollMs: 1_000,
      checkStop() {},
      checkPrice() {},
      async pause() { poll += 1; clock += 1_000; },
      record(item) { recorded.push(item); },
      async sleep() {},
      log() {},
    });
    return { outcome, cancelled, recorded };
  };

  // 1) amend hits deadline -> cancels to zero-fill with second-level duration ("280 秒").
  const zero = await runAmendAtDeadline({ orderId: 'ord-amend-1', orderLinkId: spec.link, side: 'Buy', qty: '0.08', cumExecQty: '0', orderStatus: 'Cancelled' });
  assert.equal(zero.cancelled, 1);
  assert.deepEqual([zero.outcome.status, zero.outcome.terminal, zero.outcome.filledQty], ['timeout_cancelled', true, '0']);
  assert.equal(zero.outcome.message, 'BTC-25DEC26-42000-P-USDT 挂买一跟价超时（280 秒）未成交，已撤单');

  // 2) amend hits deadline -> cancels to partial fill with exact filled / target count.
  const partial = await runAmendAtDeadline({ orderId: 'ord-amend-1', orderLinkId: spec.link, side: 'Buy', qty: '0.08', cumExecQty: '0.03', orderStatus: 'PartiallyFilledCanceled' });
  assert.deepEqual([partial.outcome.status, partial.outcome.terminal, partial.outcome.filledQty], ['partial', true, '0.03']);
  assert.equal(partial.outcome.message, 'BTC-25DEC26-42000-P-USDT 挂买一跟价超时（280 秒）仅成交 0.03 / 0.08，剩余已撤单');

  // 3) amend hits deadline -> already filled at cancel -> stays filled with no error message.
  const full = await runAmendAtDeadline({ orderId: 'ord-amend-1', orderLinkId: spec.link, side: 'Buy', qty: '0.08', cumExecQty: '0.08', orderStatus: 'Filled' });
  assert.deepEqual([full.outcome.status, full.outcome.terminal, full.outcome.filledQty, full.outcome.message], ['filled', true, '0.08', undefined]);

  // 4) amend hits deadline -> reconcile stays unknown across 5 checks -> preserves unknown message, never overwritten.
  const unknown = await runAmendAtDeadline(null);
  assert.deepEqual([unknown.outcome.status, unknown.outcome.terminal, unknown.outcome.message], ['unknown', false, '订单状态未知，已禁止自动重试']);

  // 5) create hits deadline before transmission -> not_submitted, never cancels or attaches timeout-cancel message.
  let createClock = 0;
  let createCancels = 0;
  const createOutcome = await followOrder({
    async ticker() { return { bid1Price: '285', ask1Price: '295' }; },
    async create(_spec: unknown, _signal: AbortSignal, beforeSend?: () => void) {
      createClock = 280_000;
      beforeSend?.();
      throw new Error('unreachable');
    },
    async cancel() { createCancels += 1; return {}; },
    async order() { return null; },
  } as unknown as OptionsClient, spec, {
    now: () => createClock,
    deadline: 280_000,
    timeoutMs: 280_000,
    pollMs: 1_000,
    checkStop() {},
    checkPrice() {},
    async pause() {},
    record() {},
    async sleep() {},
    log() {},
  });
  assert.equal(createCancels, 0);
  assert.deepEqual([createOutcome.status, createOutcome.terminal, createOutcome.message], ['not_submitted', true, '期权跟价已到截止时间']);
});

/** Friday 2026-11-13 21:00 UTC (the default opening time), plus offsetMs. */
const OPENING = (offsetMs = 0) => Date.UTC(2026, 10, 13, 21) + offsetMs;
const AUTO = (enabled: boolean, windowSeconds = 60): AutoOpenSettings => ({ enabled, hourUtc: 21, minuteUtc: 0, windowSeconds });

test('期权定时开仓：窗口内每周只开一次，请求编号 scheduled-<周>，结果与飞书消息标明定时；窗口外不动', async () => {
  assert.deepEqual([isoWeek(Date.UTC(2026, 10, 13)), isoWeek(Date.UTC(2027, 0, 1)), isoWeek(Date.UTC(2026, 0, 1)), isoWeek(Date.UTC(2024, 11, 30))], ['2026-W46', '2026-W53', '2026-W01', '2025-W01']);
  const s = setup({ base: OPENING(5_000), autoOpen: AUTO(true) });
  try {
    assert.deepEqual([s.engine.stateView().schedule.inWindow, s.engine.stateView().schedule.waiting], [true, true]);
    await s.engine.autoOpenTick();
    const tasks = Object.values(s.engine.state().tasks);
    assert.equal(tasks.length, 1);
    assert.deepEqual([tasks[0]!.requestId, tasks[0]!.scheduled, s.engine.state().schedule.lastOpenWeek], ['scheduled-2026-W46', true, '2026-W46']);
    await finished(s, tasks[0]!.id);
    assert.equal(s.engine.state().tasks[tasks[0]!.id]!.status, 'completed');
    assert.ok(s.notes.some(text => text.startsWith('期权定时开仓任务') && text.includes('已确认')));
    await s.engine.autoOpenTick();
    assert.equal(Object.keys(s.engine.state().tasks).length, 1);
    assert.equal(s.engine.stateView().schedule.waiting, false);
    // The next window is next Friday's.
    assert.equal(s.engine.stateView().schedule.nextAt, OPENING(7 * 86_400_000));
  } finally { s.dispose(); }

  const outside = setup({ autoOpen: AUTO(true) });
  try {
    await outside.engine.autoOpenTick();
    assert.deepEqual([Object.keys(outside.engine.state().tasks).length, outside.engine.state().schedule.attemptWeek], [0, null]);
    assert.equal(outside.engine.stateView().schedule.nextAt, OPENING());
  } finally { outside.dispose(); }
});

test('期权定时开仓：受理后重启不会再开；窗口里没跑过检查也提醒一次，页面在窗口后才打开的不提醒', async () => {
  const s = setup({ base: OPENING(5_000), autoOpen: AUTO(true) });
  try {
    await s.engine.autoOpenTick();
    const [task] = Object.values(s.engine.state().tasks);
    await finished(s, task!.id);
    const reopened = s.make(s.store);
    await reopened.autoOpenTick();
    assert.deepEqual([Object.keys(reopened.state().tasks).length, reopened.state().schedule.attemptWeek], [1, null]);
  } finally { s.dispose(); }

  const missed = setup({ base: OPENING(120_000), autoOpen: AUTO(true) });
  try {
    // The scheduler ran before (it opened last week); this week's window passed while the service was down.
    const document = structuredClone(missed.engine.state());
    Object.assign(document.schedule, { lastOpenWeek: '2026-W45', notifiedWeek: null });
    missed.store.save(document);
    const engine = missed.make(missed.store);
    await engine.autoOpenTick();
    await engine.autoOpenTick();
    assert.deepEqual(missed.notes.filter(text => text.includes('定时开仓未执行')), ['期权定时开仓未执行（2026-W46）：窗口内没有执行检查（服务没在运行，或窗口短于 5 秒的检查间隔）']);
    assert.equal(engine.stateView().schedule.lastError, null);
  } finally { missed.dispose(); }

  // A first deploy with config.json's switch on, after this week's window: nothing ran before it, so no reminder.
  const fresh = setup({ base: OPENING(120_000), autoOpen: AUTO(true) });
  try {
    await fresh.engine.autoOpenTick();
    assert.equal(fresh.notes.filter(text => text.includes('定时开仓未执行')).length, 0);
  } finally { fresh.dispose(); }

  const late = setup({ base: OPENING(120_000), autoOpen: AUTO(false) });
  try {
    late.engine.setAutoOpen(true);
    await late.engine.autoOpenTick();
    assert.equal(late.notes.filter(text => text.includes('定时开仓未执行')).length, 0);
    assert.equal(late.engine.stateView().schedule.nextAt, OPENING(7 * 86_400_000));
  } finally { late.dispose(); }
});

test('期权定时开仓：页面开关覆盖配置并在重启后保留；关闭时窗口内也不开仓', async () => {
  const s = setup({ base: OPENING(1_000), autoOpen: AUTO(false) });
  try {
    await s.engine.autoOpenTick();
    assert.equal(Object.keys(s.engine.state().tasks).length, 0);
    const view = s.engine.setAutoOpen(true);
    assert.deepEqual([view.enabled, view.source, view.configEnabled], [true, 'page', false]);
    const reopened = s.make(s.store);
    assert.deepEqual([reopened.stateView().schedule.enabled, reopened.stateView().schedule.source], [true, 'page']);
    await s.engine.autoOpenTick();
    assert.equal(Object.keys(s.engine.state().tasks).length, 1);
    assert.equal(s.engine.setAutoOpen(false).enabled, false);
  } finally { s.dispose(); }
});

test('期权定时开仓：主状态写入失败时原号确认停发，当前窗口跨重启也无场所委托', async () => {
  const s = setup({ base: OPENING(5_000), autoOpen: AUTO(false) });
  const subject = 'schedule-owner', request = { requestId: 'scheduled-stop_001', enabled: false };
  const db = new DatabaseSync(join(s.dir, 'options.sqlite'));
  try {
    const views = optionsViews(s.engine);
    await views.autoOpen({ requestId: 'scheduled-start_001', enabled: true }, subject);
    db.exec("CREATE TRIGGER fail_schedule_native BEFORE UPDATE ON state WHEN json_extract(NEW.json, '$.schedule.enabled')=0 BEGIN SELECT RAISE(ABORT, 'schedule state unavailable'); END");
    await assert.rejects(Promise.resolve(views.autoOpen(request, subject)), /schedule state unavailable/);
    assert.equal(s.engine.stateView().schedule.enabled, false);
    assert.equal((s.store.load() as OptionsState).schedule.enabled, true);
    const receipt = views.tradeRequestStatus('auto-open', request.requestId, subject);
    assert.ok(receipt.state === 'accepted' && receipt.result.state === 'available');
    assert.equal((receipt.result.value as { enabled: boolean }).enabled, false);
    assert.deepEqual(views.tradeRequestStatus('auto-open', request.requestId, 'other-session'), { state: 'unknown' });

    const reopenedStore = openOptionsStore(join(s.dir, 'options.sqlite'));
    try {
      const restarted = s.make(reopenedStore), restartedViews = optionsViews(restarted);
      assert.equal(restarted.stateView().schedule.inWindow, true);
      assert.equal(restarted.stateView().schedule.enabled, false);
      await restarted.autoOpenTick();
      assert.equal(s.fake.creates, 0);
      db.exec('DROP TRIGGER fail_schedule_native');
      await restarted.autoOpenTick();
      assert.equal((reopenedStore.load() as OptionsState).schedule.enabled, false);
      const reloaded = s.make(reopenedStore), reloadedViews = optionsViews(reloaded);
      await reloaded.autoOpenTick();
      assert.deepEqual(reloaded.state().tasks, {});
      assert.equal(s.fake.creates, 0);
      await reloadedViews.autoOpen({ requestId: 'scheduled-enable_002', enabled: true }, subject);
      await restartedViews.autoOpen(request, subject);
      await reloadedViews.autoOpen(request, subject);
      assert.equal(reloaded.stateView().schedule.enabled, true, '原停发号不能覆盖新的明确开启');
    } finally { reopenedStore.close(); }
  } finally { db.close(); s.dispose(); }
});

test('期权定时开仓：准备计划或受理前关掉开关，迟到的读取不会占用本周名额', async () => {
  for (const [path, reopen] of [['/v5/market/tickers', false], ['/v5/asset/portfolio-margin', true]] as const) {
    const s = setup({ base: OPENING(1_000), autoOpen: AUTO(true) });
    let release!: () => void, reading = false;
    const wait = new Promise<void>(resolve => { release = resolve; });
    try {
      s.fake.marginMode = 'PORTFOLIO_MARGIN';
      s.hooks.reply = (url, init) => {
        if (url.pathname !== path) return;
        reading = true;
        return wait.then(() => s.fake.fetch(url.href, init));
      };
      const attempt = s.engine.autoOpenTick();
      await until(() => reading);
      s.engine.setAutoOpen(false);
      if (reopen) s.engine.setAutoOpen(true);
      release();
      await attempt;
      assert.deepEqual(Object.keys(s.engine.state().tasks), []);
      assert.equal(s.engine.state().schedule.lastOpenWeek, null);
      assert.equal(s.engine.state().schedule.attemptWeek, null);
      assert.equal(s.engine.state().pmBaseline, null);
      assert.equal(s.fake.creates, 0);
      if (reopen) {
        s.hooks.reply = undefined;
        await s.engine.autoOpenTick();
        const [task] = Object.values(s.engine.state().tasks);
        await finished(s, task.id);
        assert.equal(s.engine.state().schedule.lastOpenWeek, '2026-W46');
        assert.equal(s.fake.creates, 4);
      }
    } finally { release(); await s.engine.close(); s.dispose(); }
  }
});

test('期权定时开仓：被拒绝时窗口内重试、同一原因只记一次日志；窗口结束发一次飞书', async () => {
  const s = setup({ base: OPENING(100), autoOpen: AUTO(true, 1), maxRiskUsd: 1_000 });
  try {
    await s.engine.autoOpenTick();
    await s.engine.autoOpenTick();
    const schedule = s.engine.state().schedule;
    assert.equal(schedule.attemptWeek, '2026-W46');
    assert.equal(schedule.lastOpenWeek, null);
    assert.match(schedule.lastError ?? '', /上限/);
    assert.equal(s.logs.filter(line => line.startsWith('期权定时开仓未执行')).length, 1);
    assert.equal(s.engine.stateView().schedule.lastError?.week, '2026-W46');
    await until(() => s.now() >= OPENING(1_000));
    await s.engine.autoOpenTick();
    await s.engine.autoOpenTick();
    assert.deepEqual(s.notes.filter(text => text.includes('定时开仓未执行')).map(text => text.split('：')[0]), ['期权定时开仓未执行（2026-W46）']);
    assert.equal(Object.keys(s.engine.state().tasks).length, 0);
  } finally { s.dispose(); }
});

test('期权定时开仓：窗口已过或停服时不受理；受理后窗口在下单前结束则不下单，本周不再开', async () => {
  const s = setup({ base: OPENING(5_000), autoOpen: AUTO(true, 10) });
  try {
    const plan = await s.engine.createPlan({ operation: 'open' });
    s.hooks.skewMs = 6_000;
    await assert.rejects(s.engine.startTask({ planId: plan.planId, requestId: 'scheduled-2026-W46', confirmLive: true }, { scheduled: true }), refused('window_closed'));
    assert.deepEqual([Object.keys(s.engine.state().tasks).length, s.engine.state().schedule.lastOpenWeek], [0, null]);
    s.hooks.skewMs = 0;
    // Admitted inside the window; the clock passes the window's end as the admission is announced, before any order.
    s.hooks.onNote = text => { if (text.includes('已确认')) s.hooks.skewMs = 6_000; };
    await s.engine.autoOpenTick();
    const [task] = Object.values(s.engine.state().tasks);
    await finished(s, task!.id);
    assert.equal(s.engine.state().tasks[task!.id]!.status, 'failed');
    assert.match(s.engine.state().tasks[task!.id]!.error ?? '', /窗口在下单前已结束/);
    assert.equal(s.fake.creates, 0);
    assert.equal(s.engine.state().schedule.lastOpenWeek, '2026-W46');
  } finally { s.dispose(); }

  const closing = setup({ base: OPENING(1_000), autoOpen: AUTO(true) });
  try {
    const plan = await closing.engine.createPlan({ operation: 'open' });
    await closing.engine.close();
    await assert.rejects(closing.engine.startTask({ planId: plan.planId, requestId: 'scheduled-2026-W46', confirmLive: true }, { scheduled: true }), (error: unknown) => error instanceof ContractError);
    await closing.engine.autoOpenTick();
    assert.deepEqual([Object.keys(closing.engine.state().tasks).length, closing.engine.state().schedule.lastOpenWeek, closing.engine.state().schedule.attemptWeek], [0, null, null]);
  } finally { closing.dispose(); }
});

test('期权：执行中停止，挂单全部撤销，任务为已停止', async () => {
  const s = setup({ fill: 'rest', orderTimeoutMs: 30_000 });
  try {
    const { started } = await open(s);
    await until(() => s.fake.orders.size === 2);
    assert.equal(s.engine.stopTask(started.taskId).status, 'stopping');
    await finished(s, started.taskId);
    assert.equal(s.engine.state().tasks[started.taskId]!.status, 'stopped');
    assert.ok([...s.fake.orders.values()].every(order => order.status === 'Cancelled' && order.side === 'Buy'));
    assert.deepEqual(s.engine.state().tracked.sizes, {});
  } finally { s.dispose(); }
});

test('期权回执库损坏或拒绝写入时仍能停任务和关定时开仓，已知同号冲突仍拒绝', async () => {
  const s = setup({ fill: 'rest', orderTimeoutMs: 30_000 });
  const journal = new DatabaseSync(join(s.dir, 'options.sqlite'));
  const owner = 'options-session', on = { requestId: 'schedule_original', enabled: true };
  const off = { requestId: 'schedule_stop_001', enabled: false }, stopId = 'task_stop_fallback';
  try {
    const views = optionsViews(s.engine);
    await views.autoOpen(on, owner);
    const corrupted = { requestId: 'schedule_corrupted', enabled: false };
    await views.autoOpen(corrupted, owner);
    await views.autoOpen({ ...on, requestId: 'schedule_enable_002' }, owner);
    journal.prepare('UPDATE domain_trade_requests SET accepted = ? WHERE id = ?').run('{', corrupted.requestId);
    await assert.rejects(Promise.resolve(views.autoOpen(corrupted, 'another-session')), refused('request_reused'));
    assert.equal(s.engine.stateView().schedule.enabled, true);
    await views.autoOpen(corrupted, owner);
    assert.equal(s.engine.stateView().schedule.enabled, false);
    await views.autoOpen({ ...on, requestId: 'schedule_enable_003' }, owner);

    const { started } = await open(s);
    await until(() => s.fake.orders.size === 2);
    journal.exec("CREATE TRIGGER fail_receipt_insert BEFORE INSERT ON domain_trade_requests BEGIN SELECT RAISE(ABORT, 'receipt store full'); END");
    await assert.rejects(Promise.resolve(views.autoOpen({ ...on, enabled: false }, owner)), refused('request_reused'));
    assert.equal(s.engine.stateView().schedule.enabled, true);
    await assert.rejects(Promise.resolve(views.autoOpen({ ...on, requestId: 'schedule_blocked_001' }, owner)), /receipt store full/);
    const stopped = await views.stop(started.taskId, { requestId: stopId }, owner);
    assert.equal(stopped.status, 'stopping');
    await views.autoOpen(off, owner);
    await finished(s, started.taskId);
    assert.ok([...s.fake.orders.values()].every(order => order.status === 'Cancelled'));
    assert.deepEqual(views.tradeRequestStatus('task-stop', stopId, owner), { state: 'unknown' });

    journal.exec('DROP TRIGGER fail_receipt_insert');
    s.store.close();
    const persisted = openOptionsStore(join(s.dir, 'options.sqlite'));
    try {
      const reopened = s.make(persisted);
      assert.equal(reopened.stateView().schedule.enabled, false);
      assert.deepEqual(reopened.tradeRequestStatus('auto-open', off.requestId, owner), { state: 'unknown' });
      assert.equal(reopened.state().tasks[started.taskId]!.status, 'stopped');
    } finally { persisted.close(); }
  } finally { journal.close(); s.dispose(); }
});

test('期权：净价限制突破后不再下单、已挂单撤销，任务失败并标记净价超限', async () => {
  const s = setup({ fill: 'rest', orderTimeoutMs: 30_000 });
  try {
    const plan = await s.engine.createPlan({ operation: 'open' });
    const started = await s.engine.startTask({ planId: plan.planId, requestId: 'req-net-0001', confirmLive: true, minNetIncomeUsd: plan.estimatedNetUsd + 1 });
    await finished(s, started.taskId);
    const task = s.engine.state().tasks[started.taskId]!;
    assert.equal(task.status, 'failed');
    assert.equal(task.netBlocked, true);
    assert.ok([...s.fake.orders.values()].every(order => order.status === 'Cancelled'));
  } finally { s.dispose(); }
});

test('期权：计划确认后指数上涨、盘口不变，默认净价限制不拦单（手续费按确认时的指数估算）', async () => {
  const s = setup();
  try {
    const plan = await s.engine.createPlan({ operation: 'open' });
    const quotes = plan.legs.map(leg => s.fake.quote(leg.symbol).bid1Price + '/' + s.fake.quote(leg.symbol).ask1Price);
    s.fake.index += 4; // Raises feeRate x index on the short legs; too small to move any quote.
    assert.deepEqual(plan.legs.map(leg => s.fake.quote(leg.symbol).bid1Price + '/' + s.fake.quote(leg.symbol).ask1Price), quotes);
    const started = await s.engine.startTask({ planId: plan.planId, requestId: 'req-net-0002', confirmLive: true });
    await finished(s, started.taskId);
    const task = s.engine.state().tasks[started.taskId]!;
    assert.equal(task.status, 'completed');
    assert.equal(task.netBlocked, false);
    assert.equal(task.feeContext.index, 100_000);
    assert.ok(Math.abs(task.reserved!.netUsd - plan.estimatedNetUsd) < 1e-9);
  } finally { s.dispose(); }
});

test('期权：风险超上限时拒绝计划；卖出宽跨保证金超上限同样拒绝', async () => {
  const condor = setup({ maxRiskUsd: 1_000 });
  try { await assert.rejects(condor.engine.createPlan({ operation: 'open' }), refused('risk_limit')); } finally { condor.dispose(); }
  const strangle = setup({ mode: 'short_strangle', maxMarginUsd: 100 });
  try {
    await assert.rejects(strangle.engine.createPlan({ operation: 'open' }), refused('risk_limit'));
    await strangle.engine.reconcileOnce();
    assert.match(String(strangle.engine.previewView(null, null).riskProblem), /保证金估算/);
  } finally { strangle.dispose(); }
});

test('期权：执行中盘口变差使组合最大亏损超上限，停止剩余开仓订单', async () => {
  const probe = setup();
  let limit: number;
  try {
    await probe.engine.createPlan({ operation: 'open' });
    const view = probe.engine.previewView(null, null).preview;
    // The plan checks both the expiry loss and the margin estimate against maxRiskUsd; the task checks the loss.
    limit = Math.max(view.maxLossUsd!, view.estimatedMarginUsd) + 5;
    assert.ok(limit - view.maxLossUsd! < 5_000);
  } finally { probe.dispose(); }
  const s = setup({ fill: 'rest', orderTimeoutMs: 30_000, maxRiskUsd: limit });
  try {
    const plan = await s.engine.createPlan({ operation: 'open' });
    const started = await s.engine.startTask({ planId: plan.planId, requestId: 'req-risk-0001', confirmLive: true, minNetIncomeUsd: -1_000_000 });
    await until(() => s.fake.orders.size === 2);
    // The wings' asks jump: chasing them costs more and grows the expiry loss past the limit.
    for (const symbol of [symbolOf(84000, 'P'), symbolOf(116000, 'C')]) s.fake.shifts.set(symbol, 3_000);
    await s.market.refresh();
    await finished(s, started.taskId);
    const task = s.engine.state().tasks[started.taskId]!;
    assert.equal(task.riskBlocked, true);
    assert.equal(task.status, 'failed');
    // Only the wings were out: the stop leaves no short leg behind.
    assert.ok([...s.fake.orders.values()].every(order => order.status === 'Cancelled' && order.side === 'Buy'));
  } finally { s.dispose(); }
});

test('期权：订单查不到时转人工核对、拒绝新计划；对账读到终态后任务结束', async () => {
  const s = setup({ fill: 'invisible' });
  try {
    const { started } = await open(s);
    await finished(s, started.taskId);
    assert.equal(s.engine.state().tasks[started.taskId]!.status, 'recovery_needed');
    assert.ok(s.notes.some(text => text.includes('有订单状态未确认')));
    await assert.rejects(s.engine.createPlan({ operation: 'open' }), refused('orders_unresolved'));
    // The wings' outcome is unknown, so the short legs never went out.
    assert.equal(s.fake.creates, 2);
    for (const order of s.fake.orders.values()) Object.assign(order, { visible: true, status: 'Filled', cumExecQty: order.qty });
    await s.engine.reconcileOnce();
    assert.equal(s.engine.state().tasks[started.taskId]!.status, 'partial');
    assert.deepEqual(Object.values(s.engine.state().tracked.sizes), ['1', '1']);
    assert.equal(s.fake.creates, 2);
  } finally { s.dispose(); }
});

test('期权：真实漏发经过接收时限后仍需完整委托和成交查询，失败、分页或时钟越界保留未决，完整查空后可以再下计划', async () => {
  const s = setup({ fill: 'dropped' });
  try {
    const { started } = await open(s);
    await finished(s, started.taskId);
    assert.equal(s.engine.state().tasks[started.taskId]!.status, 'recovery_needed');
    await assert.rejects(s.engine.createPlan({ operation: 'open' }), refused('orders_unresolved'));
    const pending = () => Object.values(s.engine.state().journal).every(entry => !entry.terminal && entry.filledQty === '0');
    await s.engine.reconcileOnce();
    assert.ok(pending(), '两分钟以内的空读不能解锁');
    s.hooks.skewMs = 121_000;
    s.fake.failExecutions = true;
    await s.engine.reconcileOnce();
    assert.ok(pending(), '最后的成交读取失败');
    s.fake.failExecutions = false;
    s.hooks.reply = url => {
      if (url.pathname === '/v5/order/realtime') return ok({ category: 'option', list: [{ symbol: url.searchParams.get('symbol'), orderId: 'foreign' }], nextPageCursor: '' });
    };
    await s.engine.reconcileOnce();
    assert.ok(pending(), '缺少关联号的委托行');
    let secondPages = 0;
    s.hooks.reply = url => {
      if (url.pathname !== '/v5/order/history') return;
      if (url.searchParams.has('cursor')) { secondPages++; return fail(10016, 503); }
      return ok({ category: 'option', list: [], nextPageCursor: 'next-order-page' });
    };
    await s.engine.reconcileOnce();
    assert.ok(secondPages >= 2 && pending(), '历史委托第二页读取失败');
    s.hooks.reply = url => {
      if (url.pathname === '/v5/execution/list') return ok({ category: 'option', list: [], nextPageCursor: 'repeated-cursor' });
    };
    await s.engine.reconcileOnce();
    assert.ok(pending(), '成交分页游标重复');
    s.hooks.reply = url => {
      if (url.pathname === '/v5/execution/list') return ok({ category: 'option', list: [{ execId: 'unidentified' }], nextPageCursor: '' });
    };
    await s.engine.reconcileOnce();
    assert.ok(pending(), '无法归属的成交行');
    for (const path of ['/v5/order/realtime', '/v5/order/history', '/v5/execution/list']) {
      for (const result of [{ list: [], nextPageCursor: '' }, { category: 'linear', list: [], nextPageCursor: '' }, { category: 'option', list: [] }, { category: 'option', list: [], nextPageCursor: null }]) {
        s.hooks.reply = url => url.pathname === path ? ok(result) : undefined;
        await s.engine.reconcileOnce();
        assert.ok(pending(), `${path} 的空页缺少期权类别或明确的末页标记`);
      }
    }
    s.hooks.reply = url => {
      if (url.pathname === '/v5/execution/list') { s.hooks.skewMs = MISSING_SETTLE_MAX_AGE_MS + 120_000; return ok({ category: 'option', list: [], nextPageCursor: '' }); }
    };
    await s.engine.reconcileOnce();
    assert.ok(pending(), '最终读完时已经超出默认历史窗口');
    s.hooks.reply = undefined;
    s.hooks.skewMs = 121_000;
    const offset = s.fake.calls.length;
    await s.engine.reconcileOnce();
    const orders = Object.values(s.engine.state().journal).filter(entry => entry.taskId === started.taskId);
    assert.deepEqual(orders.map(entry => [entry.status, entry.terminal, entry.filledQty]), Array(2).fill(['not_submitted', true, '0']));
    for (const link of Object.keys(s.engine.state().journal)) {
      const reads = s.fake.calls.slice(offset).filter(call => call.params.get('orderLinkId') === link).map(call => call.path);
      assert.deepEqual(reads.slice(-3), ['/v5/order/realtime', '/v5/order/history', '/v5/execution/list']);
    }
    assert.ok(TERMINAL.includes(s.engine.state().tasks[started.taskId]!.status));
    assert.ok(s.logs.some(line => line.includes('按未下单结算')));
    s.fake.fillMode = 'fill';
    await s.engine.createPlan({ operation: 'open' });
    assert.equal(s.fake.creates, 2);
  } finally { s.dispose(); }
});

test('期权：判无等待更早开始的采样收齐，同一笔成交数量前后冲突时保留原台账和未决状态', async () => {
  const s = setup({ fill: 'dropped' });
  let release = () => {};
  const response = new Promise<void>(resolve => { release = resolve; });
  try {
    const { started } = await open(s);
    await finished(s, started.taskId);
    const [[link, entry], [other]] = Object.entries(s.engine.state().journal);
    s.hooks.skewMs += 121_000;
    const fill = { execId: 'late-fill', orderId: 'late-order', orderLinkId: link, symbol: entry.symbol, side: entry.side, execType: 'Trade', execQty: '0.5', execPrice: '100', execFee: '0', execTime: String(entry.createdAt) };
    let startedRead = false;
    s.hooks.reply = url => {
      if (url.pathname === '/v5/execution/list' && url.searchParams.get('orderLinkId') === link) {
        startedRead = true;
        return response.then(() => ok({ category: 'option', list: [fill], nextPageCursor: '' }));
      }
    };
    const sampler = s.engine.performanceTick();
    await until(() => startedRead);
    const offset = s.fake.calls.length, recovery = s.engine.reconcileOnce();
    await until(() => s.fake.calls.slice(offset).filter(call => call.path === '/v5/order/history' && call.params.get('orderLinkId') === link).length === 5);
    release();
    await Promise.all([sampler, recovery]);
    assert.equal(entry.terminal, false);
    assert.equal(s.engine.state().journal[other]!.status, 'not_submitted');
    assert.equal(s.store.executions().find(row => row.execId === fill.execId)?.execQty, 0.5);
    fill.execQty = '0.25';
    await s.engine.performanceTick();
    assert.equal(s.store.executions().find(row => row.execId === fill.execId)?.execQty, 0.5, '同一已知成交不能被矛盾的小数量覆盖');
    assert.equal(entry.conflictingExecutionId, fill.execId);
    s.hooks.reply = url => {
      if (url.pathname === '/v5/order/history' && url.searchParams.get('orderLinkId') === link) {
        return ok({ category: 'option', list: [{ orderId: fill.orderId, orderLinkId: link, symbol: entry.symbol, side: entry.side, qty: entry.qty, cumExecQty: '0.5', orderStatus: 'Cancelled' }], nextPageCursor: '' });
      }
    };
    await s.engine.close();
    const restarted = s.make(s.store);
    await restarted.reconcileOnce();
    assert.equal(restarted.state().journal[link]!.terminal, false, '跨重启的成交编号冲突仍需核对');
    await restarted.close();
  } finally { release(); await s.engine.close(); s.dispose(); }
});

test('期权：旧版委托从恢复时起观察两分钟，无订单号但已有正累计量的一腿持续待核对', async () => {
  const s = setup({ fill: 'dropped' });
  try {
    const { started } = await open(s);
    await finished(s, started.taskId);
    await s.engine.close();
    const legacy = s.store.load() as OptionsState;
    const [[link, entry], [other, empty]] = Object.entries(legacy.journal);
    delete entry.lastPossibleSendAt;
    delete empty.lastPossibleSendAt;
    entry.filledQty = '0.25';
    legacy.tracked = { groupId: started.taskId, sizes: { [`${entry.symbol}|${entry.side}`]: '0.25' } };
    s.store.save(legacy);
    s.hooks.skewMs += 121_000;
    const restarted = s.make(s.store);
    await restarted.reconcileOnce();
    assert.equal(restarted.state().journal[other]!.terminal, false);
    s.hooks.skewMs += 121_000;
    await restarted.reconcileOnce();
    assert.equal(restarted.state().journal[other]!.status, 'not_submitted');
    assert.deepEqual([restarted.state().journal[link]!.terminal, restarted.state().journal[link]!.filledQty], [false, '0.25']);
    assert.deepEqual(restarted.state().tracked, legacy.tracked);
    await restarted.close();
  } finally { s.dispose(); }
});

test('期权：下单应答丢失（5xx）不重发，撤单核对后按终态结束', async () => {
  const s = setup({ fill: 'lost-create' });
  try {
    const { started } = await open(s);
    await finished(s, started.taskId);
    const task = s.engine.state().tasks[started.taskId]!;
    assert.equal(task.status, 'failed');
    assert.equal(s.fake.creates, 2);
    assert.ok([...s.fake.orders.values()].every(order => order.status === 'Cancelled'));
  } finally { s.dispose(); }
});

test('期权：重启后进行中的任务改为恢复中并请求停止，对账撤单核对后结束；其他账户的状态库拒绝启动', async () => {
  const s = setup({ fill: 'rest', orderTimeoutMs: 30_000 });
  const second = openOptionsStore(join(s.dir, 'second.sqlite'));
  try {
    const { started } = await open(s);
    await until(() => s.fake.orders.size === 2 && Object.keys(s.engine.state().journal).length === 2);
    second.save(structuredClone(s.store.load()));
    // The first process dies; its resting orders stay on the venue.
    const restarted = s.make(second);
    const task = restarted.state().tasks[started.taskId]!;
    assert.equal(task.status, 'recovering');
    assert.equal(task.stopRequested, true);
    await assert.rejects(restarted.createPlan({ operation: 'open' }), refused('orders_unresolved'));
    await restarted.reconcileOnce();
    assert.equal(restarted.state().tasks[started.taskId]!.status, 'stopped');
    assert.ok([...s.fake.orders.values()].every(order => order.status === 'Cancelled'));
    s.engine.stopTask(started.taskId);
    await finished(s, started.taskId);
    const document = structuredClone(second.load()) as { uid: string };
    second.save({ ...document, uid: '999' });
    assert.throws(() => s.make(second), /另一个 Bybit 账户/);
  } finally { second.close(); s.dispose(); }
});

test('期权：持仓消失须有平仓历史且再读仍不在才退役；只有空持仓不退役', async () => {
  const s = setup();
  try {
    const { started } = await open(s);
    await finished(s, started.taskId);
    // A transient empty list with no history: nothing retires, reconciliation reports it.
    s.fake.hidePositions = true;
    await s.engine.reconcileOnce();
    assert.equal(Object.keys(s.engine.state().tracked.sizes).length, 4);
    assert.match(String(s.engine.stateView().reconciliation.error), /平仓历史/);
    // Closed on the venue by hand: the history covers every leg.
    s.fake.hidePositions = false;
    const acceptedAt = s.engine.state().tasks[started.taskId]!.acceptedAt;
    for (const position of [...s.fake.positions.values()]) s.fake.closed.push({ symbol: position.symbol, side: position.side, qty: String(position.size), openTime: String(acceptedAt + 1), closeTime: String(s.now() - 1) });
    s.fake.positions.clear();
    await s.engine.reconcileOnce();
    const state = s.engine.state();
    assert.deepEqual(state.tracked, { groupId: null, sizes: {} });
    assert.equal(state.tasks[started.taskId]!.strategyStatus, 'closed');
    assert.equal(state.tasks[started.taskId]!.closeReason, 'exchange_closed_position_history');
    assert.equal(s.engine.stateView().reconciliation.error, null);
  } finally { s.dispose(); }
});

type PerformanceGroupView = { id: string; status: string; sampleCount: number; netPnl: number | null; markToMarketPnl: number | null; eligible: boolean; closureKind: string | null; issues: string[] };
type PerformanceView = { groups: PerformanceGroupView[]; series: { currency: string; closedCount: number; totalPnl: number; points: unknown[] }[]; ledger: { count: number; firstAt: number | null }; error: string | null };
const performance = (engine: OptionsEngine) => engine.performanceView() as unknown as PerformanceView;

test('期权收益：持仓每分钟一个采样，持仓数据过期时不采；到期交割证据带金额时纳入综合曲线', async () => {
  const s = setup();
  try {
    const { started } = await open(s);
    await finished(s, started.taskId);
    await s.engine.reconcileOnce();
    await s.engine.performanceTick();
    await s.engine.performanceTick();
    let group = performance(s.engine).groups.find(row => row.id === started.taskId)!;
    assert.equal(group.status, 'open');
    assert.notEqual(group.markToMarketPnl, null);
    assert.equal(group.sampleCount, 1);
    // A minute later without a fresh position read: nothing is sampled, the chart shows the gap.
    s.hooks.skewMs += 61_000;
    await s.engine.performanceTick();
    assert.equal(performance(s.engine).groups.find(row => row.id === started.taskId)!.sampleCount, 1);
    await s.engine.reconcileOnce();
    await s.engine.performanceTick();
    assert.equal(performance(s.engine).groups.find(row => row.id === started.taskId)!.sampleCount, 2);
    // Delivered at expiry: the venue's closed-position rows carry the amounts, and the retire keeps them.
    s.hooks.skewMs += EXPIRY - s.now() + 60_000;
    const acceptedAt = s.engine.state().tasks[started.taskId]!.acceptedAt;
    for (const position of [...s.fake.positions.values()]) {
      s.fake.closed.push({ symbol: position.symbol, side: position.side, qty: String(position.size), openTime: String(acceptedAt + 1), closeTime: String(EXPIRY), avgEntryPrice: '100', totalPnl: position.side === 'Sell' ? '3' : '-1', totalOpenFee: '0.5', totalCloseFee: '0', deliveryFee: '0.2' });
    }
    s.fake.positions.clear();
    await s.engine.reconcileOnce();
    assert.equal(s.engine.state().tasks[started.taskId]!.strategyStatus, 'closed');
    await s.engine.performanceTick();
    const view = performance(s.engine);
    group = view.groups.find(row => row.id === started.taskId)!;
    assert.deepEqual([group.status, group.closureKind, group.eligible, group.netPnl, group.sampleCount], ['closed', 'expiry', true, 4, 2]);
    assert.equal(view.series.length, 1);
    assert.deepEqual([view.series[0]!.currency, view.series[0]!.closedCount, view.series[0]!.totalPnl, view.series[0]!.points.length], ['USDC', 1, 4, 3]);
    // Reopen with a realistic minute series so both eviction and the restart path see persisted samples.
    for (let i = 0; i < 750; i++) {
      s.store.addSample(started.taskId, { time: EXPIRY - (1000 - i) * 60_000, pnl: String(i === 355 ? 17 : i % 3) });
    }
    const restored = s.make(s.store);
    s.hooks.skewMs += 89 * 86_400_000;
    await restored.performanceTick();
    assert.equal(s.store.samples().get(started.taskId)!.some(item => item.archiveGap !== undefined), false);
    s.hooks.skewMs += 2 * 86_400_000;
    await restored.performanceTick();
    const retained = s.store.samples().get(started.taskId)!;
    assert.ok(retained.length < 750 && retained.every(item => typeof item.archiveGap === 'boolean'));
    assert.ok(retained.some(item => item.pnl === '17'));
    assert.equal(s.make(s.store).performanceView().groups.find(item => item.id === started.taskId)!.archived, true);
    await restored.performanceTick();
    assert.deepEqual(s.store.samples().get(started.taskId), retained);
  } finally { s.dispose(); }
});

test('期权收益：成交明细读取失败时按订单补读（5 分钟内不重读）；台账超过 100 条且重启后保留', async () => {
  const s = setup();
  try {
    s.fake.failExecutions = true;
    const { started } = await open(s);
    await finished(s, started.taskId);
    assert.equal(s.engine.state().tasks[started.taskId]!.status, 'completed');
    assert.equal(performance(s.engine).ledger.count, 0);
    // One leg was filled in 125 pieces; the venue answers again only after the first backfill try.
    const link = Object.keys(s.engine.state().journal)[0]!;
    const piece = s.fake.executions.find(row => row.orderLinkId === link)!;
    s.fake.executions = s.fake.executions.filter(row => row !== piece);
    for (let index = 0; index < 125; index += 1) s.fake.executions.push({ ...piece, execId: `split-${index}`, execQty: '0.008', execFee: '0.004' });
    await s.engine.performanceTick();
    assert.match(String(performance(s.engine).error), /补读失败/);
    s.fake.failExecutions = false;
    await s.engine.performanceTick();
    assert.equal(performance(s.engine).ledger.count, 0);
    s.hooks.skewMs += 5 * 60_000;
    await s.engine.performanceTick();
    const view = performance(s.engine);
    assert.equal(view.ledger.count, 128);
    assert.equal(view.error, null);
    assert.equal(s.engine.state().executions.length, 100);
    const before = view.groups.find(row => row.id === started.taskId)!;
    assert.equal(before.issues.length, 0);
    // A restart reads the whole ledger from its table, not the capped recent list.
    await s.engine.close();
    const reopened = openOptionsStore(join(s.dir, 'options.sqlite'));
    try {
      const restarted = s.make(reopened);
      const after = performance(restarted);
      assert.equal(after.ledger.count, 128);
      // Compared as JSON: a -0 price difference comes back from the table as 0.
      assert.equal(JSON.stringify(after.groups.find(row => row.id === started.taskId)), JSON.stringify(before));
    } finally { reopened.close(); }
  } finally { s.dispose(); }
});

test('成交方向冲突与交割事件均不能满足订单台账，跨重启后仍按原订单补读', async () => {
  const s = setup();
  try {
    s.fake.failExecutions = true;
    const { started } = await open(s);
    await finished(s, started.taskId);
    s.fake.failExecutions = false;
    const fill = s.fake.executions[0]!, actual = fill.side;
    fill.side = actual === 'Buy' ? 'Sell' : 'Buy';
    await s.engine.performanceTick();
    assert.ok(!s.store.executions().some(row => row.execId === fill.execId));
    fill.side = actual;
    s.hooks.skewMs += 300_001;
    await s.engine.performanceTick();
    const saved = s.store.executions().find(row => row.execId === fill.execId)!;
    assert.equal(saved.side, actual);
    await s.engine.close();
    s.store.saveExecutions([{ ...saved, side: actual === 'Buy' ? 'Sell' : 'Buy' }, { ...saved, execId: 'settlement', execType: 'Delivery' }]);
    const recovered = s.make(s.store), offset = s.fake.calls.length;
    try {
      await recovered.performanceTick();
      assert.deepEqual(s.fake.calls.slice(offset).filter(c => c.path === '/v5/execution/list').map(c => c.params.get('orderLinkId')), [saved.orderLinkId]);
      assert.equal(s.store.executions().find(row => row.execId === fill.execId)!.side, actual);
    } finally { await recovered.close(); }
  } finally { s.dispose(); }
});

test('期权收益：到期后或平仓成交待确认时不再采样（持仓数据仍新鲜）', async () => {
  for (const when of ['expiry', 'closing'] as const) {
    const s = setup();
    try {
      const { started } = await open(s);
      await finished(s, started.taskId);
      await s.engine.reconcileOnce();
      await s.engine.performanceTick();
      s.hooks.skewMs += when === 'expiry' ? EXPIRY - s.now() + 1_000 : 61_000;
      await s.engine.reconcileOnce();
      if (when === 'closing') {
        s.fake.fillMode = 'rest';
        const plan = await s.engine.createPlan({ operation: 'close' });
        await s.engine.startTask({ planId: plan.planId, requestId: 'req-close-0001', confirmLive: true });
      }
      await s.engine.performanceTick();
      const group = performance(s.engine).groups.find(row => row.id === started.taskId)!;
      assert.equal(group.sampleCount, 1, when);
      if (when === 'closing') assert.equal(group.status, 'pending');
    } finally { s.dispose(); }
  }
});

test('期权收益：v0.13 状态里的成交在首次启动时转入台账', async () => {
  const s = setup();
  try {
    const { started } = await open(s);
    await finished(s, started.taskId);
    const saved = s.engine.state();
    assert.ok(saved.executions.length > 0);
    await s.engine.close();
    // A v0.13 database: the state document only, no ledger rows.
    const old = openOptionsStore(join(s.dir, 'v013.sqlite'));
    try {
      old.save(JSON.parse(JSON.stringify(saved)));
      const upgraded = s.make(old);
      const view = performance(upgraded);
      assert.equal(view.ledger.count, saved.executions.length);
      assert.deepEqual(view.groups.find(row => row.id === started.taskId)!.issues, []);
      assert.equal(old.executions().length, saved.executions.length);
    } finally { old.close(); }
  } finally { s.dispose(); }
});

test('期权：实盘开仓只在周五（UTC），计划过期或缺少确认被拒绝', async () => {
  const thursday = setup({ base: FRIDAY - 86_400_000 });
  try { await assert.rejects(thursday.engine.createPlan({ operation: 'open' }), refused('calendar')); } finally { thursday.dispose(); }
  const s = setup();
  try {
    const plan = await s.engine.createPlan({ operation: 'open' });
    await assert.rejects(s.engine.startTask({ planId: plan.planId, requestId: 'req-confirm-01', confirmLive: false }), refused('confirm_required'));
    await assert.rejects(s.engine.startTask({ planId: 'f'.repeat(32), requestId: 'req-missing-01', confirmLive: true }), refused('plan_missing'));
    await assert.rejects(s.engine.startTask({ planId: plan.planId, requestId: 'req-mismatch-1', confirmLive: true, maxNetCostUsd: 5 }), refused('net_limit_mismatch'));
    await assert.rejects(s.engine.createPlan({ operation: 'close' }), refused('nothing_to_close'));
  } finally { s.dispose(); }
});

test('期权：启动检查要求期权交易权限、绑定 IP、UID 一致，其余权限须关闭', async () => {
  const fake = new FakeOptions(Date.now);
  const client = createOptionsClient({ credentials: CREDENTIALS, fetchImpl: fake.fetch });
  const config = parseOptionsConfig({ accountId: UID, limits: { maxRiskUsd: 500, maxMarginUsd: 1_000 } });
  await preflightOptions(client, config, 5_000);
  fake.permissions = { ...fake.permissions, Wallet: ['AccountTransfer'] };
  await assert.rejects(preflightOptions(client, config, 5_000), /请关闭：钱包/);
  fake.permissions = { ...fake.permissions, Wallet: [], Options: [] };
  await assert.rejects(preflightOptions(client, config, 5_000), /期权交易/);
  fake.permissions = { ...fake.permissions, Options: ['OptionsTrade'] };
  fake.ips = ['*'];
  await assert.rejects(preflightOptions(client, config, 5_000), /绑定 IP/);
  fake.ips = ['203.0.113.7'];
  fake.uid = 87654321;
  await assert.rejects(preflightOptions(client, config, 5_000), /不符/);
  // The futures check is unchanged: options trading stays forbidden there.
  assert.match(String(bybitPermissionProblem({ readOnly: 0, permissions: { ContractTrade: ['Order'], Derivatives: [], Wallet: [], Spot: [], Options: ['OptionsTrade'] } })), /请关闭：期权/);
});

test('期权：配置缺省值与校验；只配 options 即可启动，密钥须有 bybitOptions', () => {
  const config = parseOptionsConfig({ accountId: UID, limits: { maxRiskUsd: 500, maxMarginUsd: 1_000 } });
  assert.deepEqual({ ...config, limits: undefined }, { accountId: UID, limits: undefined, legQty: '1', strategyMode: 'iron_condor', marginMode: 'REGULAR_MARGIN', orderTimeoutSeconds: 600, feeRate: 0.0003, marginBufferPct: 0.10, autoOpen: false, openHourUtc: 21, openMinuteUtc: 0, openWindowSeconds: 60, marketFallback: false });
  const scheduled = parseOptionsConfig({ accountId: UID, limits: { maxRiskUsd: 500, maxMarginUsd: 1_000 }, autoOpen: true, openHourUtc: 20, openMinuteUtc: 5, openWindowSeconds: 300, marketFallback: true });
  assert.deepEqual([scheduled.autoOpen, scheduled.openHourUtc, scheduled.openMinuteUtc, scheduled.openWindowSeconds, scheduled.marketFallback], [true, 20, 5, 300, true]);
  for (const [field, value] of [['autoOpen', 'yes'], ['openHourUtc', 24], ['openMinuteUtc', 1.5], ['openWindowSeconds', 0], ['openWindowSeconds', 301], ['marketFallback', 1]] as const) {
    assert.throws(() => parseOptionsConfig({ accountId: UID, limits: { maxRiskUsd: 1, maxMarginUsd: 1 }, [field]: value }), new RegExp(field));
  }
  assert.throws(() => parseOptionsConfig({ accountId: 'abc', limits: { maxRiskUsd: 500, maxMarginUsd: 1_000 } }), /UID/);
  assert.throws(() => parseOptionsConfig({ accountId: UID, limits: { maxRiskUsd: 0, maxMarginUsd: 1_000 } }), /maxRiskUsd/);
  assert.throws(() => parseOptionsConfig({ accountId: UID, limits: { maxRiskUsd: 1, maxMarginUsd: 1 }, orderTimeoutSeconds: 10 }), /orderTimeoutSeconds/);
  assert.throws(() => parseOptionsConfig({ accountId: UID, limits: { maxRiskUsd: 1, maxMarginUsd: 1 }, extra: 1 }), /不支持的字段/);
  const service = parseServiceConfig({ secretsFile: '/etc/x/secrets.json', options: { accountId: UID, limits: { maxRiskUsd: 500, maxMarginUsd: 1_000 } } });
  assert.equal(service.options?.accountId, UID);
  assert.equal(parseServiceConfig({ secretsFile: '/etc/x/secrets.json' }).options, undefined, '没有 options 时配置里没有它');
  assert.throws(() => parseServiceSecrets({ accounts: {} }, [], [], true), /bybitOptions/);
  assert.equal(parseServiceSecrets({ accounts: {}, bybitOptions: CREDENTIALS }, [], [], true).bybitOptions?.apiKey, CREDENTIALS.apiKey);
  assert.throws(() => parseServiceSecrets({ accounts: {}, bybitOptions: CREDENTIALS }, [], []), /不支持的字段/);
});

test('期权：接口未配置时 404；配置后可读状态、校验请求体，停止未知任务返回 409', async () => {
  const s = setup();
  const h = createHarness();
  bindAccounts(h.ex);
  const options = optionsViews(s.engine);
  const servers = [
    createExecutorServer({ executor: h.ex, accessToken: 'options-token-0001', session: 'options-session-0001' }),
    createExecutorServer({ executor: h.ex, accessToken: 'options-token-0001', session: 'options-session-0001', views: { options }, ...optionReceiptRoutes(options) }),
  ];
  try {
    const [plain, wired] = await Promise.all(servers.map(async server => {
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const login = await fetch(`${base}/login?token=options-token-0001`, { redirect: 'manual' });
      return { base, cookie: (login.headers.get('set-cookie') ?? '').split(';')[0]! };
    }));
    const get = (target: typeof plain, path: string) => fetch(target.base + path, { headers: { cookie: target.cookie } });
    const post = (target: typeof plain, path: string, body: unknown) => fetch(target.base + path, { method: 'POST', headers: { cookie: target.cookie, 'content-type': 'application/json', 'x-pa-executor': '1' }, body: JSON.stringify(body) });
    assert.equal((await get(plain!, '/api/options/state')).status, 404);
    const state = await get(wired!, '/api/options/state');
    assert.equal(state.status, 200);
    assert.equal(((await state.json()) as { account: string }).account, '***5678');
    assert.equal((await post(wired!, '/api/options/plans', { operation: 'open', extra: 1 })).status, 400);
    assert.equal((await post(wired!, '/api/options/plans', { operation: 'close', quantity: '1' })).status, 400);
    assert.equal((await post(wired!, '/api/options/tasks', { planId: 'x', requestId: 'req-http-0001', confirmLive: true })).status, 400);
    assert.equal((await post(wired!, '/api/options/tasks', { planId: 'a'.repeat(32), requestId: 'req-http-0002', confirmLive: true, execution: 'market' })).status, 400);
    assert.equal((await post(wired!, '/api/options/tasks/0123456789abcdef/stop', {})).status, 409);
    assert.equal((await get(wired!, '/api/options/unknown')).status, 404);
    assert.equal((await post(wired!, '/api/options/auto-open', { enabled: 'yes' })).status, 400);
    assert.equal((await post(wired!, '/api/options/auto-open', { enabled: true, extra: 1 })).status, 400);
    const requestId = 'old_http_toggle';
    const switched = await post(wired!, '/api/options/auto-open', { enabled: true, requestId });
    assert.equal(switched.status, 200);
    assert.deepEqual(((await switched.json()) as { enabled: boolean; source: string }), { ...(s.engine.stateView().schedule), enabled: true, source: 'page' });
    const reused = await post(wired!, '/api/options/auto-open', { enabled: false, requestId });
    assert.equal(reused.status, 409);
    assert.equal((await reused.json() as { code: string }).code, 'request_reused');
    const refusal = { requestId: 'old_http_refusal', planId: '0'.repeat(32), confirmLive: true };
    for (let attempt = 0; attempt < 2; attempt++) {
      const refusedWrite = await post(wired!, '/api/options/tasks', refusal);
      assert.equal(refusedWrite.status, 409);
      assert.equal((await refusedWrite.json() as { code: string }).code, 'plan_missing');
    }
    const lookup = (operation: string, id: string) => get(wired!, `/api/trade-requests/v1/status?domain=options&operation=${operation}&requestId=${id}`);
    assert.equal((await (await lookup('auto-open', requestId)).json() as { state: string }).state, 'accepted');
    const rejected = await (await lookup('task-start', refusal.requestId)).json() as { state: string; code: string };
    assert.deepEqual([rejected.state, rejected.code], ['rejected', 'precondition_failed']);
    // 组合询价 (G2c): bodies are checked before the engine; the read answers without an RFQ.
    assert.equal((await post(wired!, '/api/options/rfq', { requestId: 'req-rfq-0001', confirmLive: true, extra: 1 })).status, 400);
    assert.equal((await post(wired!, '/api/options/rfq', { requestId: 'x', confirmLive: true })).status, 400);
    assert.equal((await post(wired!, '/api/options/rfq/execute', { rfqId: 'r1', quoteId: 'q 1', confirmLive: true })).status, 400);
    assert.equal((await post(wired!, '/api/options/rfq/execute', { rfqId: 'r1', quoteId: 'q1', confirmLive: true })).status, 409);
    assert.equal((await post(wired!, '/api/options/rfq/cancel', { rfqId: 'r1' })).status, 409);
    const review = { kind: 'rfq', id: 'r1', link: 'tporfq0123456789abcdef', requestId: 'review_http_01' };
    assert.equal((await post(wired!, '/api/options/review', { ...review, filledQty: '1' })).status, 400);
    assert.equal((await post(wired!, '/api/options/review', review)).status, 409);
    assert.equal((await (await lookup('evidence-review', review.requestId)).json() as { state: string }).state, 'rejected');
    const rfqRead = (await (await get(wired!, '/api/options/rfq')).json()) as { rfq: unknown; finished: boolean };
    assert.equal(rfqRead.rfq, null);
    assert.equal(rfqRead.finished, true);
    await s.market.refresh();
    const market = (await (await get(wired!, '/api/options/market')).json()) as { rows: unknown[]; expiry: number };
    assert.ok(market.rows.length > 0 && market.expiry > 0);
    // The state carries the server's staleness verdict for the tabs that do not read the market.
    const fresh = (await (await get(wired!, '/api/options/state')).json()) as { market: { stale: boolean } };
    assert.equal(fresh.market.stale, false);
  } finally {
    await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))));
    h.dispose();
    s.dispose();
  }
});

// ---- 组合询价 RFQ (G2c) ------------------------------------------------------------------------------------------
let rfqSeq = 0;
const rfqRequest = () => ({ requestId: `rfq-${String(++rfqSeq).padStart(8, '0')}`, confirmLive: true });
async function activeRfq(s: Setup) {
  const created = await s.engine.createRfq(rfqRequest());
  assert.equal(created.status, 'Active');
  return created.rfqId!;
}

test('统一查询保留期权非 UUID 原号，并在询价换代和重启后保留原撤单证据', async () => {
  const s = setup();
  const original = 'options_owner', another = 'another_session';
  const create = { requestId: 'rfq-legacy_001', confirmLive: true };
  let store: OptionsStore | undefined;
  let views = optionsViews(s.engine);
  const status = (operation: string, requestId: string, subject = original) => optionsTradeRequests(views).read(
    { domain: 'options', operation, requestId }, { subject, signal: new AbortController().signal },
  );
  let creates = 0, cancels = 0;
  s.hooks.reply = (url) => {
    if (url.pathname === '/v5/rfq/create-rfq') creates++;
    if (url.pathname === '/v5/rfq/cancel-rfq') cancels++;
    return undefined;
  };
  try {
    const opened = await views.rfqCreate(create, original);
    assert.equal(opened.status, 'Active');
    assert.equal((await status('rfq-create', create.requestId)).state, 'accepted');
    assert.deepEqual(await status('rfq-create', create.requestId, another), { state: 'unknown' });
    await assert.rejects(views.rfqCreate(create, another), refused('request_reused'));
    await views.rfqCreate(create, original);
    assert.equal(creates, 1);

    s.fake.rfqWrite = 'lost';
    const cancel = { requestId: 'rfq-cancel_001', rfqId: opened.rfqId };
    await views.rfqCancel(cancel, original);
    await views.rfqCancel(cancel, original);
    const sameRfq = { ...cancel, requestId: 'rfq-alias_001' };
    await views.rfqCancel(sameRfq, original);
    assert.equal((await status('rfq-cancel', sameRfq.requestId)).state, 'accepted');
    assert.equal(cancels, 1);
    const journal = new DatabaseSync(join(s.dir, 'options.sqlite'));
    try {
      journal.exec("CREATE TRIGGER fail_rfq_evidence BEFORE UPDATE ON rfq_evidence WHEN json_extract(NEW.json, '$.status')='Canceled' BEGIN SELECT RAISE(ABORT, 'terminal write failed'); END");
      await s.engine.rfqTick();
      const pending = await status('rfq-cancel', cancel.requestId);
      assert.equal(pending.state === 'accepted' && pending.result.state === 'available' && (pending.result.value as { status: string }).status, 'CancelUnknown');
      journal.exec('DROP TRIGGER fail_rfq_evidence');
      await s.engine.rfqTick();
    } finally { journal.close(); }
    s.fake.rfqWrite = 'ok';
    const replaced = await views.rfqCreate({ ...create, requestId: 'rfq-replace_001' }, original);
    assert.notEqual(replaced.rfqId, opened.rfqId);
    s.fake.rfqWrite = 'dropped';
    const expired = { ...cancel, requestId: 'rfq-expire_cancel1', rfqId: replaced.rfqId };
    await views.rfqCancel(expired, original);
    s.fake.rfq!.status = 'Expired';
    await s.engine.rfqTick();
    s.fake.rfqWrite = 'ok';
    await views.rfqCreate({ ...create, requestId: 'rfq-replace_002' }, original);

    s.store.close();
    store = openOptionsStore(join(s.dir, 'options.sqlite'));
    views = optionsViews(s.make(store));
    const resolved = await status('rfq-cancel', cancel.requestId);
    assert.equal(resolved.state, 'accepted');
    assert.deepEqual(resolved.state === 'accepted' && resolved.result.state === 'available'
      ? (resolved.result.value as { status: string }).status : undefined, 'Canceled');
    assert.deepEqual(await status('rfq-cancel', cancel.requestId, another), { state: 'unknown' });
    const expiredResult = await status('rfq-cancel', expired.requestId);
    assert.equal(expiredResult.state === 'accepted' && expiredResult.result.state === 'available'
      ? (expiredResult.result.value as { status: string }).status : undefined, 'Expired');
    await views.rfqCancel(cancel, original);
    await views.rfqCancel(expired, original);
    assert.equal(cancels, 2);
  } finally { store?.close(); s.dispose(); }
});

test('期权统一查询：报价派发前的回执写入失败不会留下虚假执行或基线', async () => {
  const s = setup();
  const subject = 'options_owner', requestId = 'rfq-preflight_execute_001';
  const journal = new DatabaseSync(join(s.dir, 'options.sqlite'));
  try {
    const rfqId = await activeRfq(s), quoteId = s.fake.addQuote();
    const prior = structuredClone(s.engine.state().rfq);
    const baseline = s.engine.state().pmBaseline;
    let attempts = 0;
    s.hooks.reply = url => {
      if (url.pathname === '/v5/rfq/execute-quote') attempts++;
      return undefined;
    };
    journal.exec("CREATE TRIGGER fail_first_quote_receipt BEFORE UPDATE ON domain_trade_requests WHEN NEW.operation='rfq-execute' BEGIN SELECT RAISE(ABORT, 'initial quote receipt failed'); END");
    await assert.rejects(optionsViews(s.engine).rfqExecute({ rfqId, quoteId, requestId, confirmLive: true }, subject), /initial quote receipt failed/);
    assert.equal(attempts, 0);
    assert.deepEqual(s.engine.state().rfq, prior);
    assert.deepEqual(s.engine.state().pmBaseline, baseline);
    journal.exec('DROP TRIGGER fail_first_quote_receipt');
    await s.engine.rfqTick();
    const reopened = s.make(s.store);
    assert.equal(reopened.state().rfq?.status, 'Active');
    assert.equal(reopened.state().rfq?.selectedQuoteId, null);
    assert.deepEqual(reopened.tradeRequestStatus('rfq-execute', requestId, subject), { state: 'unknown' });
  } finally { journal.close(); s.dispose(); }
});

test('期权统一查询：末回执写入失败后，后续报价不会覆盖原选中报价的明确拒绝', async () => {
  const s = setup();
  const subject = 'options_owner', requestId = 'rfq-original_execute_001', nextId = 'rfq-original_execute_002';
  const journal = new DatabaseSync(join(s.dir, 'options.sqlite'));
  try {
    const rfqId = await activeRfq(s);
    const quoteId = s.fake.addQuote({ quoteId: 'first' }), nextQuote = s.fake.addQuote({ quoteId: 'second' });
    const request = { rfqId, quoteId, requestId, confirmLive: true };
    const views = optionsViews(s.engine);
    let attempts = 0;
    s.hooks.reply = url => {
      if (url.pathname === '/v5/rfq/execute-quote') attempts++;
      return undefined;
    };
    journal.exec("CREATE TRIGGER fail_last_quote_receipt BEFORE UPDATE ON domain_trade_requests WHEN NEW.operation='rfq-execute' AND json_extract(NEW.accepted, '$.value.status')='Active' BEGIN SELECT RAISE(ABORT, 'final quote receipt failed'); END");
    s.fake.rfqWrite = 'refused';
    const answer = await views.rfqExecute(request, subject);
    assert.equal(answer.status, 'Active');
    assert.match(answer.error!, /执行被拒绝/);
    s.fake.rfqWrite = 'ok'; s.fake.executeOutcome = 'pending';
    await views.rfqExecute({ ...request, quoteId: nextQuote, requestId: nextId }, subject);
    assert.equal(attempts, 2);
    const reopened = s.make(s.store);
    const result = reopened.tradeRequestStatus('rfq-execute', requestId, subject);
    assert.ok(result.state === 'accepted' && result.result.state === 'available');
    assert.equal((result.result.value as { quoteId: string }).quoteId, quoteId);
    assert.equal((result.result.value as { status: string }).status, 'Active');
    assert.match((result.result.value as { error: string }).error, /执行被拒绝/);
    assert.deepEqual(reopened.tradeRequestStatus('rfq-execute', requestId, 'another_session'), { state: 'unknown' });
    const next = reopened.tradeRequestStatus('rfq-execute', nextId, subject);
    assert.ok(next.state === 'accepted' && next.result.state === 'available');
    assert.equal((next.result.value as { quoteId: string }).quoteId, nextQuote);
  } finally { journal.close(); s.dispose(); }
});

test('期权统一查询：撤单派发前写入失败恢复 Active，每次实际撤单保留各自的历史结果', async () => {
  const s = setup();
  const subject = 'options_owner', initialId = 'rfq-cancel_prefailure', rejectedId = 'rfq-cancel_rejected', sentId = 'rfq-cancel_dispatched';
  const db = new DatabaseSync(join(s.dir, 'options.sqlite'));
  try {
    const rfqId = await activeRfq(s), views = optionsViews(s.engine);
    db.exec("CREATE TRIGGER fail_cancel_prepare BEFORE UPDATE ON rfq_evidence WHEN json_extract(NEW.json, '$.status')='CancelUnknown' BEGIN SELECT RAISE(ABORT, 'cancel prepare failed'); END");
    await assert.rejects(views.rfqCancel({ rfqId, requestId: initialId }, subject), /cancel prepare failed/);
    db.exec('DROP TRIGGER fail_cancel_prepare');
    await s.engine.rfqTick();
    assert.equal(s.engine.state().rfq?.status, 'Active');
    assert.equal(s.make(s.store).state().rfq?.status, 'Active');
    assert.equal(s.fake.calls.filter(call => call.path === '/v5/rfq/cancel-rfq').length, 0);
    assert.deepEqual(views.tradeRequestStatus('rfq-cancel', initialId, subject), { state: 'unknown' });

    db.exec("CREATE TRIGGER fail_cancel_finish BEFORE UPDATE ON domain_trade_requests WHEN NEW.operation='rfq-cancel' AND json_extract(NEW.accepted, '$.value.status')='Active' BEGIN SELECT RAISE(ABORT, 'cancel final receipt failed'); END");
    s.fake.rfqWrite = 'refused';
    assert.match((await views.rfqCancel({ rfqId, requestId: rejectedId }, subject)).error!, /取消被拒绝/);
    s.fake.rfqWrite = 'ok';
    await views.rfqCancel({ rfqId, requestId: sentId }, subject);
    await s.engine.rfqTick();
    const reopened = s.make(s.store);
    const result = (requestId: string) => {
      const value = reopened.tradeRequestStatus('rfq-cancel', requestId, subject);
      assert.ok(value.state === 'accepted' && value.result.state === 'available');
      return value.result.value as { status: string; error: string };
    };
    assert.equal(result(rejectedId).status, 'Active');
    assert.match(result(rejectedId).error, /取消被拒绝/);
    assert.equal(result(sentId).status, 'Canceled');
    assert.equal(s.fake.calls.filter(call => call.path === '/v5/rfq/cancel-rfq').length, 2);
  } finally { db.close(); s.dispose(); }
});

test('期权统一查询：主回执写入失败时原撤单仍在原库按编号和会话恢复', async t => {
  for (const write of ['INSERT', 'UPDATE'] as const) {
    await t.test(write, async () => {
      const s = setup(), h = createHarness();
      bindAccounts(h.ex);
      const file = join(s.dir, 'options.sqlite'), db = new DatabaseSync(file);
      const cookie = 'option-cancel-owner', another = 'option-cancel-other';
      const subject = executorSessionId(cookie), requestId = 'rfq-cancel_original_no_journal';
      let reopened: OptionsStore | undefined, server: ReturnType<typeof createExecutorServer> | undefined;
      try {
        const rfqId = await activeRfq(s), writeRequest = { requestId, rfqId };
        db.exec(`CREATE TRIGGER fail_cancel_receipt BEFORE ${write} ON domain_trade_requests
          WHEN NEW.operation = 'rfq-cancel' BEGIN SELECT RAISE(ABORT, 'receipt write failed'); END`);
        s.fake.rfqWrite = 'lost';
        assert.equal((await optionsViews(s.engine).rfqCancel(writeRequest, subject)).status, 'CancelUnknown');
        const writes = () => s.fake.calls.filter(call => call.path === '/v5/rfq/cancel-rfq').length;
        assert.equal(writes(), 1);
        const row = db.prepare('SELECT accepted FROM domain_trade_requests WHERE id = ?').get(requestId);
        assert.equal(row?.accepted, write === 'INSERT' ? undefined : null);

        s.store.close();
        reopened = openOptionsStore(file);
        const engine = s.make(reopened), options = optionsViews(engine);
        const sessions = openSessionStore({ seed: [cookie, another] });
        const running = server = createExecutorServer({ executor: h.ex, accessToken: 'options-test-token', sessions, views: { options }, ...optionReceiptRoutes(options) });
        await new Promise<void>(resolve => running.listen(0, '127.0.0.1', resolve));
        const port = (running.address() as AddressInfo).port, base = `http://127.0.0.1:${port}`;
        const session = (token: string) => `${sessionCookieName(port)}=${token}`;
        const status = async (token: string, operation = 'rfq-cancel') => {
          const response = await fetch(`${base}/api/trade-requests/v1/status?domain=options&operation=${operation}&requestId=${requestId}`, {
            headers: { cookie: session(token) },
          });
          assert.equal(response.status, 200);
          return await response.json() as TradeRequestStatus;
        };
        const cancelStatus = (result: TradeRequestStatus) => {
          assert.ok(result.state === 'accepted' && result.result.state === 'available');
          assert.equal(result.requestId, requestId);
          assert.equal(result.receipt.reference.kind, 'options-rfq');
          assert.equal((result.result.value as { rfqId: string }).rfqId, rfqId);
          return (result.result.value as { status: string }).status;
        };
        const callsBeforeRead = s.fake.calls.length;
        const pending = await status(cookie);
        assert.equal(cancelStatus(pending), 'CancelUnknown');
        assert.equal((await status(another)).state, 'unknown');
        assert.equal((await status(cookie, 'auto-open')).state, 'unknown');
        assert.equal(s.fake.calls.length, callsBeforeRead);
        await assert.rejects(options.rfqCancel(writeRequest, executorSessionId(another)), refused('request_reused'));
        await assert.rejects(options.rfqCancel({ ...writeRequest, rfqId: 'different_rfq' }, subject), refused('request_reused'));
        await assert.rejects(async () => options.autoOpen({ requestId, enabled: false }, subject), refused('request_reused'));

        await engine.rfqTick();
        assert.equal(cancelStatus(await status(cookie)), 'Canceled');
        const persisted = s.make(reopened).tradeRequestStatus('rfq-cancel', requestId, subject);
        assert.ok(persisted.state === 'accepted' && persisted.result.state === 'available');
        assert.equal((persisted.result.value as { status: string }).status, 'Canceled');
        assert.ok(pending.state === 'accepted');
        assert.deepEqual(persisted.receipt, pending.receipt);
        assert.equal((await options.rfqCancel(writeRequest, subject)).status, 'Canceled');
        assert.equal(writes(), 1);
      } finally {
        if (server) await new Promise(resolve => server!.close(resolve));
        reopened?.close();
        db.close();
        h.dispose();
        s.dispose();
      }
    });
  }
});

test('询价：校时期间停服保留首次时间戳拒绝，继续运行则按同一报价重发一次', async () => {
  for (const stop of [true, false]) {
    const s = setup();
    let release!: () => void, syncing = false, writes = 0;
    const wait = new Promise<void>(resolve => { release = resolve; });
    try {
      const rfqId = await activeRfq(s), quoteId = s.fake.addQuote();
      s.hooks.reply = (url, init) => {
        if (url.pathname === '/v5/rfq/execute-quote' && ++writes === 1) return fail(10002);
        if (url.pathname !== '/v5/market/time') return;
        syncing = true;
        return wait.then(() => s.fake.fetch(url.href, init));
      };
      const execution = s.engine.executeQuote({ rfqId, quoteId, confirmLive: true });
      await until(() => syncing);
      const closing = stop ? s.engine.close() : null;
      release();
      const result = await execution;
      await closing;
      assert.equal(writes, stop ? 1 : 2);
      if (stop) {
        const rfq = s.engine.state().rfq!;
        assert.equal(result.status, 'Active');
        assert.match(rfq.error ?? '', /时间戳被拒后未重发.*正在停止/);
        assert.equal(rfq.selectedQuoteId, null);
        assert.equal(s.fake.rfq!.status, 'Active');
      } else {
        assert.equal(s.fake.rfq!.status, 'Filled');
      }
    } finally { release(); await s.engine.close(); s.dispose(); }
  }
});

test('询价：创建发给做市商、交易被锁定；执行报价成交后成为跟踪中的开仓任务，成交明细按订单号归到该任务', async () => {
  const s = setup();
  try {
    const request = rfqRequest();
    const created = await s.engine.createRfq(request);
    assert.equal(created.status, 'Active');
    assert.deepEqual(await s.engine.createRfq(request), created, '同一请求编号幂等');
    await assert.rejects(s.engine.createRfq({ ...request, quantity: '2' }), refused('request_reused'));
    const sent = s.fake.calls.find(call => call.path === '/v5/rfq/create-rfq')!.body!;
    assert.deepEqual(sent.counterparties, ['DESK1', 'DESK2'], '最多 maxLP 家');
    assert.equal(sent.strategyType, 'Iron_Condor');
    assert.equal((sent.list as Row[]).length, 4);
    assert.ok(/^tporfq[0-9a-f]{16}$/.test(String(sent.rfqLinkId)));
    await assert.rejects(s.engine.createPlan({ operation: 'open' }), refused('rfq_active'));
    await assert.rejects(s.engine.createRfq(rfqRequest()), refused('rfq_active'));
    s.fake.addQuote({ quoteId: 'low', shift: -20 });
    s.fake.addQuote({ quoteId: 'high', deskCode: 'DESK2', shift: 5 });
    s.fake.addQuote({ quoteId: 'part', drop: symbolOf(84000, 'P') });
    await s.engine.rfqTick();
    const view = s.engine.rfqView();
    assert.deepEqual(view.quotes.map(quote => quote.quoteId), ['high', 'low', 'part'], '全覆盖在前、净收入高的在前');
    assert.equal(view.quotes[2]!.netUsd, null);
    assert.ok(view.quotes[2]!.problem);
    assert.equal(view.quotes[0]!.problem, null);
    assert.ok(view.quotes[0]!.feeUsd! > 0 && view.quotes[0]!.netUsd! > view.quotes[1]!.netUsd!);
    await assert.rejects(s.engine.executeQuote({ rfqId: created.rfqId!, quoteId: 'high', confirmLive: false }), refused('confirm_required'));
    await assert.rejects(s.engine.executeQuote({ rfqId: created.rfqId!, quoteId: 'part', confirmLive: true }), refused('quote_invalid'));
    const executed = await s.engine.executeQuote({ rfqId: created.rfqId!, quoteId: 'high', confirmLive: true });
    assert.equal(executed.status, 'PendingFill');
    assert.deepEqual(await s.engine.executeQuote({ rfqId: created.rfqId!, quoteId: 'high', confirmLive: true }), executed, '同一报价重试幂等');
    await s.engine.rfqTick();
    const state = s.engine.state(), task = state.tasks[created.taskId]!;
    assert.equal(state.rfq!.status, 'Filled');
    assert.equal(state.rfq!.trackingApplied, true);
    assert.equal(task.status, 'completed');
    assert.deepEqual(task.rfq, { rfqId: created.rfqId, quoteId: 'high', deskCode: 'DESK2' });
    assert.equal(state.tracked.groupId, task.id);
    assert.deepEqual(Object.values(state.tracked.sizes), ['1', '1', '1', '1']);
    const entries = Object.entries(state.journal).filter(([, entry]) => entry.taskId === task.id);
    assert.equal(entries.length, 4);
    assert.ok(entries.every(([link, entry]) => link.startsWith('tpo-rfq-') && entry.kind === 'rfq' && entry.terminal && entry.filledQty === '1' && entry.orderId.startsWith('b')));
    assert.ok(s.notes.some(note => note.includes('询价开仓已成交')));
    await until(() => s.engine.state().executions.filter(record => record.taskId === task.id).length === 4);
    assert.ok(s.engine.state().executions.every(record => record.taskId !== task.id || record.orderLinkId.startsWith('tpo-rfq-')));
    const group = s.engine.performanceView().groups.find(row => row.id === task.id)!;
    assert.ok(group, '收益页有这次询价开仓');
    // Trading is free again; the tracked strategy blocks another RFQ, and closes as usual.
    await assert.rejects(s.engine.createRfq(rfqRequest()), refused('strategy_open'));
    const close = await s.engine.createPlan({ operation: 'close' });
    assert.equal(close.legs.length, 4);
  } finally { s.dispose(); }
});

test('询价：创建应答丢失时按链接编号核对；被拒绝即失败不锁定；交易所始终查不到的按未创建结算', async () => {
  const lost = setup();
  try {
    lost.fake.rfqWrite = 'lost';
    const created = await lost.engine.createRfq(rfqRequest());
    assert.equal(created.status, 'CreationUnknown');
    assert.equal(lost.engine.rfqView().finished, false);
    await lost.engine.rfqTick();
    assert.equal(lost.engine.state().rfq!.status, 'Active');
    assert.equal(lost.engine.state().rfq!.rfqId, lost.fake.rfq!.rfqId);
  } finally { lost.dispose(); }
  const refusedCreate = setup();
  try {
    refusedCreate.fake.rfqWrite = 'refused';
    const created = await refusedCreate.engine.createRfq(rfqRequest());
    assert.equal(created.status, 'Failed');
    assert.equal(refusedCreate.engine.rfqView().finished, true);
    await refusedCreate.engine.createPlan({ operation: 'open' });
  } finally { refusedCreate.dispose(); }
  const dropped = setup({ missingSettleMs: 50 });
  try {
    dropped.fake.rfqWrite = 'dropped';
    assert.equal((await dropped.engine.createRfq(rfqRequest())).status, 'CreationUnknown');
    await dropped.engine.rfqTick();
    assert.equal(dropped.engine.state().rfq!.status, 'CreationUnknown', '未到结算时间仍锁定');
    dropped.hooks.skewMs = 100;
    await dropped.engine.rfqTick();
    assert.equal(dropped.engine.state().rfq!.status, 'Failed');
    assert.equal(dropped.engine.rfqView().finished, true);
  } finally { dropped.dispose(); }
});

test('询价：执行结果未知跨重启保持锁定，滞后的 Active 不会让询价重新可执行；成交或过期后才解除', async () => {
  const s = setup();
  try {
    const rfqId = await activeRfq(s);
    s.fake.addQuote({ quoteId: 'a' });
    s.fake.addQuote({ quoteId: 'b' });
    s.fake.rfqWrite = 'dropped';
    const executed = await s.engine.executeQuote({ rfqId, quoteId: 'a', confirmLive: true });
    assert.equal(executed.status, 'ExecutionUnknown');
    s.fake.rfqWrite = 'ok';
    const restarted = s.make(s.store);
    assert.equal(restarted.state().rfq!.status, 'ExecutionUnknown');
    await assert.rejects(restarted.createPlan({ operation: 'open' }), refused('rfq_active'));
    await restarted.rfqTick();
    assert.equal(restarted.state().rfq!.status, 'ExecutionUnknown', '交易所仍显示 Active');
    await assert.rejects(restarted.executeQuote({ rfqId, quoteId: 'b', confirmLive: true }), refused('rfq_state'));
    await assert.rejects(restarted.cancelRfq({ rfqId }), refused('rfq_state'));
    s.fake.rfq!.status = 'Expired';
    await restarted.rfqTick();
    const rfq = restarted.state().rfq!;
    assert.equal(rfq.status, 'Expired');
    assert.equal(rfq.executionResolved, true);
    assert.ok(s.notes.some(note => note.includes('没有成交')));
    await restarted.createPlan({ operation: 'open' });
  } finally { s.dispose(); }
  const pending = setup();
  try {
    const rfqId = await activeRfq(pending);
    pending.fake.addQuote({ quoteId: 'a' });
    pending.fake.executeOutcome = 'pending';
    pending.fake.rfqWrite = 'lost';
    assert.equal((await pending.engine.executeQuote({ rfqId, quoteId: 'a', confirmLive: true })).status, 'ExecutionUnknown');
    pending.fake.rfqWrite = 'ok';
    await pending.engine.rfqTick();
    assert.equal(pending.engine.state().rfq!.status, 'PendingFill');
    pending.fake.tradeMode = 'empty';
    pending.fake.settleRfq('a');
    await pending.engine.rfqTick();
    assert.equal(pending.engine.state().rfq!.status, 'Filled');
    assert.equal(pending.engine.rfqView().finished, false, '成交记录到达前仍锁定');
    pending.fake.tradeMode = 'ok';
    await pending.engine.rfqTick();
    assert.equal(pending.engine.state().tracked.groupId, pending.engine.state().rfq!.taskId);
    assert.equal(pending.engine.rfqView().finished, true);
  } finally { pending.dispose(); }
});

test('询价：执行前复核报价覆盖、数量、有效期、风险上限与日历；执行被拒或回复失败可换报价', async () => {
  const s = setup({ maxRiskUsd: 20_000 });
  try {
    const rfqId = await activeRfq(s);
    const legs = s.fake.rfq!.legs.map(leg => String(leg.symbol));
    s.fake.addQuote({ quoteId: 'soon', expiresInMs: 1_000 });
    s.fake.addQuote({ quoteId: 'cheap', prices: Object.fromEntries(legs.map(symbol => [symbol, s.fake.rfq!.legs.find(leg => leg.symbol === symbol)!.side === 'Sell' ? 1 : 5_000])) });
    s.fake.addQuote({ quoteId: 'good' });
    s.fake.rfqQuotes.push({ ...s.fake.rfqQuotes.at(-1)!, quoteId: 'qty', quoteSellList: (s.fake.rfqQuotes.at(-1)!.quoteSellList as Row[]).map((leg, index) => index === 0 ? { ...leg, qty: '2' } : leg) });
    await assert.rejects(s.engine.executeQuote({ rfqId, quoteId: 'soon', confirmLive: true }), refused('quote_invalid'));
    await assert.rejects(s.engine.executeQuote({ rfqId, quoteId: 'qty', confirmLive: true }), refused('quote_invalid'));
    await assert.rejects(s.engine.executeQuote({ rfqId, quoteId: 'cheap', confirmLive: true }), refused('risk_limit'));
    await assert.rejects(s.engine.executeQuote({ rfqId, quoteId: 'none', confirmLive: true }), refused('quote_missing'));
    // A Saturday execution of an RFQ (and quote) still live is refused by the calendar.
    s.fake.rfq!.expiresAt += 2 * 86_400_000;
    s.fake.addQuote({ quoteId: 'late', expiresInMs: 2 * 86_400_000 });
    await s.engine.rfqTick();
    s.hooks.skewMs = 86_400_000;
    await assert.rejects(s.engine.executeQuote({ rfqId, quoteId: 'late', confirmLive: true }), refused('calendar'));
    s.hooks.skewMs = 0;
    s.fake.rfqWrite = 'refused';
    const riskBefore = structuredClone(s.engine.state().rfq!.risk), baselineBefore = structuredClone(s.engine.state().pmBaseline);
    const refusedRun = await s.engine.executeQuote({ rfqId, quoteId: 'good', confirmLive: true });
    assert.equal(refusedRun.status, 'Active');
    assert.ok(refusedRun.error?.includes('拒绝'));
    assert.deepEqual(s.engine.state().rfq!.risk, riskBefore, '被拒的报价不留下它的风险');
    assert.deepEqual(s.engine.state().pmBaseline, baselineBefore, '被拒的报价不留下它的保证金基线');
    s.fake.rfqRefusalCode = 110304; // RFQ-specific refusal (quote no longer executable): definite, not unknown.
    assert.equal((await s.engine.executeQuote({ rfqId, quoteId: 'good', confirmLive: true })).status, 'Active');
    s.fake.rfqRefusalCode = 10001;
    s.fake.rfqWrite = 'ok';
    s.fake.executeOutcome = 'fail';
    const failed = await s.engine.executeQuote({ rfqId, quoteId: 'good', confirmLive: true });
    assert.equal(failed.status, 'Active');
    assert.equal(s.engine.state().rfq!.selectedQuoteId, null);
    s.fake.executeOutcome = 'fill';
    assert.equal((await s.engine.executeQuote({ rfqId, quoteId: 'good', confirmLive: true })).status, 'PendingFill');
    await s.engine.rfqTick();
    assert.equal(s.engine.state().rfq!.trackingApplied, true);
    const adopted = s.engine.state().tasks[s.engine.state().rfq!.taskId]!;
    assert.equal(adopted.acceptedAt, s.engine.state().rfq!.createdAt, '受理时间是询价创建时间');
    assert.equal(adopted.startedAt, s.engine.state().rfq!.executionStartedAt);
    assert.equal(s.fake.calls.filter(call => call.path === '/v5/order/create').length, 0, '询价不下普通订单');
  } finally { s.dispose(); }
});

test('询价：实时 PendingFill 一直滞后，重启后在原号下核对历史与报价成交，人工与轮询均不重发、不重记', async () => {
  const s = setup();
  try {
    const id = await activeRfq(s);
    s.fake.addQuote({ quoteId: 'a' });
    s.fake.executeOutcome = 'pending';
    await s.engine.executeQuote({ rfqId: id, quoteId: 'a', confirmLive: true });
    const link = s.engine.state().rfq!.linkId;
    const previous = structuredClone(s.fake.rfq!);
    s.fake.settleRfq('a');
    const real = s.fake.fetch;
    const before = s.fake.calls.length;
    s.fake.fetch = async (input, init) => {
      if (!new URL(input).pathname.endsWith('/rfq-realtime')) return real(input, init);
      const filled = s.fake.rfq;
      s.fake.rfq = previous;
      try { return await real(input, init); } finally { s.fake.rfq = filled; }
    };
    await s.engine.close();
    const engine = s.make(s.store);
    s.fake.rfqHistory = false;
    await engine.rfqTick();
    assert.equal(engine.state().rfq!.status, 'PendingFill');
    s.fake.rfqHistory = true;
    const quote = s.fake.rfqTrades[0]!;
    quote.quoteId = 'other';
    await engine.rfqTick();
    assert.equal(engine.rfqView().finished, false);
    assert.match(engine.rfqView().readError!, /报价号/);
    assert.deepEqual(engine.state().tracked.sizes, {});
    await engine.close();
    const reopened = s.make(s.store);
    s.hooks.skewMs = 300_000;
    await reopened.rfqTick();
    assert.equal(reopened.rfqView().finished, false);
    const input = { kind: 'rfq', id, link, requestId: 'review_rfq_test_01' };
    const views = optionsViews(reopened);
    const blocked = await views.review(input, 'session');
    assert.equal(blocked.settled, false);
    assert.match(blocked.message, /报价号/);
    quote.quoteId = 'a';
    const retry = { ...input, requestId: 'review_rfq_test_02' };
    const settled = await views.review(retry, 'session');
    assert.equal(settled.settled, true);
    assert.deepEqual(await views.review(retry, 'session'), settled);
    await Promise.all([reopened.rfqTick(), reopened.rfqTick()]);
    assert.equal(reopened.state().tracked.groupId, reopened.state().rfq!.taskId);
    assert.equal(Object.keys(reopened.state().tasks).length, 1);
    assert.equal(Object.keys(reopened.state().journal).length, reopened.state().rfq!.legs.length);
    assert.ok(s.fake.calls.slice(before).filter(c => c.path.endsWith('/rfq-list')).length >= 2);
    assert.ok(!s.fake.calls.slice(before).some(c => c.method === 'POST'));
    await reopened.close();
    const last = s.make(s.store);
    await last.rfqTick();
    assert.equal(last.rfqView().finished, true);
    assert.equal(Object.keys(last.state().tasks).length, 1);
    await last.close();
  } finally { s.dispose(); }
});

test('询价：历史方向冲突和成交视角混用均拒绝接管，重启后整组反向按原请求只记一次', async () => {
  const s = setup();
  let engine = s.engine;
  try {
    const id = await activeRfq(s);
    s.fake.addQuote({ quoteId: 'a' });
    s.fake.executeOutcome = 'pending';
    await engine.executeQuote({ rfqId: id, quoteId: 'a', confirmLive: true });
    const stale = structuredClone(s.fake.rfq!);
    s.fake.settleRfq('a');
    const fetch = s.fake.fetch, before = s.fake.calls.length;
    s.fake.fetch = async (input, init) => {
      if (!new URL(input).pathname.endsWith('/rfq-realtime')) return fetch(input, init);
      const current = s.fake.rfq;
      s.fake.rfq = stale;
      try { return await fetch(input, init); } finally { s.fake.rfq = current; }
    };
    const invert = (side: unknown) => side === 'Sell' ? 'Buy' : 'Sell';
    const request = s.fake.rfq!.legs[0]!, trade = s.fake.rfqTrades[0]!.legs as Row[];
    const blocked = async () => {
      await engine.rfqTick();
      assert.match(engine.rfqView().readError!, /方向/);
      assert.equal(engine.rfqView().finished, false);
      assert.deepEqual(engine.state().tracked.sizes, {});
      assert.equal(Object.keys(engine.state().tasks).length, 0);
      assert.equal(Object.keys(engine.state().journal).length, 0);
    };
    request.side = invert(request.side);
    await blocked();
    request.side = invert(request.side);
    trade[0]!.side = invert(trade[0]!.side);
    await blocked();
    assert.equal(engine.state().rfq!.status, 'Filled');
    await engine.close();
    engine = s.make(s.store);
    for (const leg of trade.slice(1)) leg.side = invert(leg.side);
    request.side = invert(request.side);
    await blocked();
    request.side = invert(request.side);
    await Promise.all([engine.rfqTick(), engine.rfqTick()]);
    await engine.close();
    engine = s.make(s.store);
    await engine.rfqTick();
    const state = engine.state(), rfq = state.rfq!;
    assert.equal(engine.rfqView().finished, true);
    assert.deepEqual(Object.keys(state.tasks), [rfq.taskId]);
    assert.equal(Object.keys(state.journal).length, rfq.legs.length);
    for (const leg of rfq.legs) {
      assert.equal(state.tracked.sizes[`${leg.symbol}|${leg.side}`], leg.qty);
      assert.equal(Object.values(state.journal).find(entry => entry.symbol === leg.symbol)?.side, leg.side);
    }
    assert.ok(!s.fake.calls.slice(before).some(call => call.method === 'POST'));
  } finally { await engine.close(); s.dispose(); }
});

test('询价：执行应答丢失，实时从 PendingFill 变为 Filled 也不能跳过历史方向冲突', async () => {
  const s = setup();
  let engine = s.engine;
  try {
    const rfqId = await activeRfq(s);
    s.fake.addQuote({ quoteId: 'a' });
    s.fake.executeOutcome = 'pending';
    s.fake.rfqWrite = 'lost';
    assert.equal((await engine.executeQuote({ rfqId, quoteId: 'a', confirmLive: true })).status, 'ExecutionUnknown');
    const live = structuredClone(s.fake.rfq!);
    s.fake.settleRfq('a');
    const leg = s.fake.rfq!.legs[0]!;
    leg.side = leg.side === 'Buy' ? 'Sell' : 'Buy';
    const fetch = s.fake.fetch, before = s.fake.calls.length;
    s.fake.fetch = async (input, init) => {
      if (!new URL(input).pathname.endsWith('/rfq-realtime')) return fetch(input, init);
      // The shared stand-in omits Filled from the live listing. Exercise a venue that publishes it there.
      return ok({ list: [{ ...live, expiresAt: String(live.expiresAt) }], nextPageCursor: '' });
    };
    for (const status of ['PendingFill', 'Filled']) {
      live.status = status;
      await engine.rfqTick();
      assert.equal(engine.state().rfq!.status, 'ExecutionUnknown');
      assert.match(engine.rfqView().readError!, /方向/);
      assert.equal(engine.rfqView().finished, false);
      assert.deepEqual(engine.state().tracked.sizes, {});
      assert.equal(Object.keys(engine.state().journal).length, 0);
      assert.equal(Object.keys(engine.state().tasks).length, 0);
      await engine.close();
      engine = s.make(s.store);
    }
    assert.equal(s.fake.calls.slice(before).filter(c => c.path.endsWith('/rfq-list')).length, 2);
    assert.ok(!s.fake.calls.slice(before).some(c => c.path.endsWith('/trade-list')));
    leg.side = live.legs[0]!.side;
    await Promise.all([engine.rfqTick(), engine.rfqTick()]);
    await engine.close();
    engine = s.make(s.store);
    await engine.rfqTick();
    assert.equal(engine.rfqView().finished, true);
    assert.deepEqual(Object.keys(engine.state().tasks), [engine.state().rfq!.taskId]);
    assert.equal(Object.keys(engine.state().journal).length, live.legs.length);
    assert.ok(!s.fake.calls.slice(before).some(c => c.method === 'POST'));
  } finally { await engine.close(); s.dispose(); }
});

test('询价：取消确认与拒绝沿用原状，成交明细不一致两分钟后只通知一次，保持锁定直至核齐', async () => {
  const s = setup();
  try {
    const rfqId = await activeRfq(s);
    s.fake.rfqWrite = 'refused';
    const refusedCancel = await s.engine.cancelRfq({ rfqId });
    assert.equal(refusedCancel.status, 'Active');
    s.fake.rfqWrite = 'ok';
    assert.equal((await s.engine.cancelRfq({ rfqId })).status, 'CancelUnknown');
    await s.engine.rfqTick();
    assert.equal(s.engine.state().rfq!.status, 'Canceled');
    assert.equal(s.engine.rfqView().finished, true);
  } finally { s.dispose(); }
  const bad = setup();
  try {
    const rfqId = await activeRfq(bad);
    bad.fake.addQuote({ quoteId: 'a' });
    bad.fake.tradeMode = 'mismatch';
    await bad.engine.executeQuote({ rfqId, quoteId: 'a', confirmLive: true });
    await bad.engine.rfqTick();
    await bad.engine.rfqTick();
    const rfq = bad.engine.state().rfq!;
    assert.equal(rfq.status, 'Filled');
    assert.equal(rfq.trackingApplied, false, '两分钟内成交记录对不上：继续核对，交易保持锁定');
    assert.ok(bad.engine.rfqView().readError?.includes('不一致'));
    assert.equal(Object.keys(bad.engine.state().tracked.sizes).length, 0);
    await assert.rejects(bad.engine.createPlan({ operation: 'open' }), refused('rfq_active'));
    bad.hooks.skewMs = 120_000;
    await bad.engine.rfqTick();
    await bad.engine.rfqTick();
    assert.equal(rfq.trackingApplied, false);
    assert.ok(rfq.error?.includes('不一致'));
    assert.equal(bad.notes.filter(note => note.includes('待人工核对')).length, 1);
    assert.equal(bad.engine.state().tracked.groupId, null);
    assert.deepEqual(bad.engine.state().tracked.sizes, {});
    assert.equal(bad.engine.state().tasks[rfq.taskId], undefined);
    assert.equal(bad.engine.rfqView().finished, false);
    await assert.rejects(bad.engine.createPlan({ operation: 'open' }), refused('rfq_active'));
  } finally { bad.dispose(); }
  const unread = setup();
  try {
    // The wait starts with the first observation of the fill. A missing list only triggers an alert.
    const rfqId = await activeRfq(unread);
    unread.fake.addQuote({ quoteId: 'a' });
    unread.fake.executeOutcome = 'pending';
    await unread.engine.executeQuote({ rfqId, quoteId: 'a', confirmLive: true });
    unread.hooks.skewMs = 300_000;
    unread.fake.tradeMode = 'error';
    unread.fake.settleRfq('a');
    await unread.engine.rfqTick();
    const rfq = unread.engine.state().rfq!;
    assert.equal(rfq.status, 'Filled');
    assert.equal(rfq.trackingApplied, false, '首次看到成交时不立即兜底');
    assert.ok(unread.engine.rfqView().readError?.includes('读取失败'));
    unread.hooks.skewMs = 420_000;
    await unread.engine.rfqTick();
    assert.equal(rfq.trackingApplied, false);
    assert.ok(rfq.error?.includes('读取失败'));
    assert.equal(unread.notes.filter(note => note.includes('待人工核对')).length, 1);
    unread.fake.tradeMode = 'ok';
    await unread.engine.rfqTick();
    assert.equal(rfq.trackingApplied, true);
    assert.equal(unread.engine.state().tracked.groupId, rfq.taskId);
  } finally { unread.dispose(); }
  const held = setup();
  try {
    // A strategy tracked meanwhile (only a person's change can do that) is never replaced by the RFQ.
    const rfqId = await activeRfq(held);
    held.fake.addQuote({ quoteId: 'a' });
    await held.engine.executeQuote({ rfqId, quoteId: 'a', confirmLive: true });
    const before = { groupId: 'other', sizes: { 'X|Buy': '1' } };
    held.engine.state().tracked = structuredClone(before);
    await held.engine.rfqTick();
    const rfq = held.engine.state().rfq!;
    assert.equal(rfq.trackingApplied, true);
    assert.ok(rfq.error?.includes('已有跟踪中的策略'));
    assert.deepEqual(held.engine.state().tracked, before);
    assert.equal(held.engine.state().tasks[rfq.taskId], undefined);
    assert.equal(held.notes.filter(note => note.includes('已有跟踪中的策略')).length, 1);
    await held.engine.rfqTick();
    assert.equal(held.notes.filter(note => note.includes('已有跟踪中的策略')).length, 1);
  } finally { held.dispose(); }
  const foreign = setup();
  try {
    // An answer naming another RFQ proves nothing: the execution stays unknown (and trading locked) for the loop.
    const rfqId = await activeRfq(foreign);
    foreign.fake.addQuote({ quoteId: 'a' });
    foreign.fake.executeOutcome = 'foreign';
    const answer = await foreign.engine.executeQuote({ rfqId, quoteId: 'a', confirmLive: true });
    assert.equal(answer.status, 'ExecutionUnknown');
    assert.ok(answer.error?.includes('不符'));
    await foreign.engine.rfqTick();
    assert.equal(foreign.engine.state().rfq!.status, 'ExecutionUnknown');
    assert.equal(foreign.engine.rfqView().finished, false);
  } finally { foreign.dispose(); }
});

test('期权 #8：close() 等待在途 tail 队列完成，且关闭期间阻塞的新入队操作不再启动', async () => {
  const s = setup();
  try {
    let releasePos!: () => void;
    let calls = 0;
    s.hooks.reply = url => {
      if (url.pathname === '/v5/position/list' && ++calls === 1) {
        return new Promise(resolve => { releasePos = () => resolve(ok({ category: 'option', list: [], nextPageCursor: '' })); });
      }
      return undefined;
    };
    const reconcile = s.engine.reconcileOnce();
    await until(() => typeof releasePos === 'function');
    let closed = false;
    const closing = s.engine.close().then(() => { closed = true; });
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(closed, false, 'close() 须等 tail 上的 reconcileOnce 完成');
    await assert.rejects(s.engine.createPlan({ operation: 'open' }), refused('shutting_down'));
    releasePos();
    await reconcile;
    await closing;
    assert.equal(closed, true);
  } finally { s.dispose(); }
});

test('期权 #12：存在±25秒时钟偏移时，退役与收益核算按容限归因且不误吞前一组平仓记录', async () => {
  const s = setup();
  try {
    // Group A closes first with exchange closeTime skewed +25s ahead of local clock.
    const first = await open(s);
    await finished(s, first.started.taskId);
    const closedA = s.now();
    for (const position of [...s.fake.positions.values()]) {
      s.fake.closed.push({ symbol: position.symbol, side: position.side, qty: String(position.size), openTime: String(s.engine.state().tasks[first.started.taskId]!.acceptedAt + 1), closeTime: String(closedA + 25_000), avgEntryPrice: '100', totalPnl: '1', totalOpenFee: '0.1', totalCloseFee: '0', deliveryFee: '0' });
    }
    s.fake.positions.clear();
    await s.engine.reconcileOnce();
    assert.equal(s.engine.state().tasks[first.started.taskId]!.strategyStatus, 'closed');

    // Group B opens 2s later; its closed rows carry -25s lagged openTime (< first.closedAt!) and +25s closeTime.
    s.hooks.skewMs += 2_000;
    const second = await open(s);
    await finished(s, second.started.taskId);
    const closedAtA = s.engine.state().tasks[first.started.taskId]!.closedAt!;
    s.hooks.skewMs += EXPIRY - s.now() + 5_000;
    const acceptedB = s.engine.state().tasks[second.started.taskId]!.acceptedAt;
    const skewedOpen = acceptedB - 25_000;
    assert.ok(skewedOpen < closedAtA, '测试须真实覆盖交易所时间落后于前组本机平仓时刻的场景');
    const skewedClose = s.now() + 25_000;
    for (const position of [...s.fake.positions.values()]) {
      s.fake.closed.push({ symbol: position.symbol, side: position.side, qty: String(position.size), openTime: String(skewedOpen), closeTime: String(skewedClose), avgEntryPrice: '100', totalPnl: position.side === 'Sell' ? '4' : '-1', totalOpenFee: '0.2', totalCloseFee: '0', deliveryFee: '0' });
    }
    s.fake.positions.clear();
    await s.engine.reconcileOnce();
    assert.equal(s.engine.state().tasks[second.started.taskId]!.strategyStatus, 'closed');
    assert.equal(s.engine.stateView().reconciliation.error, null);
    await s.engine.performanceTick();
    const groups = performance(s.engine).groups;
    const rowA = groups.find(row => row.id === first.started.taskId)!;
    const rowB = groups.find(row => row.id === second.started.taskId)!;
    assert.deepEqual([rowA.status, rowA.issues], ['closed', []]);
    assert.deepEqual([rowB.status, rowB.eligible, rowB.issues], ['closed', true, []]);
  } finally { s.dispose(); }
});

test('期权 #12b：前一组经 close 任务平仓且 60 秒内开同腿新组时，不误吞前组平仓历史并 fail-closed 等明细补齐', async () => {
  for (const skewMs of [-25_000, 25_000]) {
    const s = setup();
    try {
      const first = await open(s);
      await finished(s, first.started.taskId);
      await until(() => s.engine.state().executions.length === 4);

      // Fail execution fetches during Group A's close task (40s after open) to test fail-closed + backfill recovery.
      s.fake.failExecutions = true;
      s.hooks.skewMs += 40_000;
      const closePlan = await s.engine.createPlan({ operation: 'close' });
      const closeTask = await s.engine.startTask({ planId: closePlan.planId, requestId: `req-close-${skewMs}`, confirmLive: true });
      await finished(s, closeTask.taskId);
      const taskA = s.engine.state().tasks[first.started.taskId]!;
      assert.equal(taskA.strategyStatus, 'closed');
      assert.equal(taskA.closeReason, 'close_task_completed');
      assert.deepEqual(taskA.closureEvidence, {});

      // Shift Group A's close fills and closed-position rows to simulate exchange clock skew relative to local now().
      for (const row of s.fake.executions) if (String(row.orderLinkId).startsWith('tpo-close-')) row.execTime = String(Number(row.execTime) + skewMs);
      for (const row of s.fake.closed) {
        row.openTime = String(Number(row.openTime) + skewMs);
        row.closeTime = String(Number(row.closeTime) + skewMs);
      }

      // Group B opens 2s later on identical symbols/sides.
      s.hooks.skewMs += 2_000;
      const second = await open(s);
      await finished(s, second.started.taskId);
      await until(() => s.fake.executions.filter(row => String(row.orderLinkId).startsWith(`tpo-${second.started.taskId}-`)).length === 0 || s.engine.state().tasks[second.started.taskId]!.status === 'completed');

      s.hooks.skewMs += EXPIRY - s.now() + 30_000;
      const acceptedB = s.engine.state().tasks[second.started.taskId]!.acceptedAt;
      s.fake.positions.clear();

      // Step 1: Close fills for Group A are still unreachable -> retireClosedPositions fails closed, never swallows A's rows.
      await s.engine.reconcileOnce();
      assert.equal(s.engine.state().tasks[second.started.taskId]!.strategyStatus, 'open');
      assert.match(String(s.engine.stateView().reconciliation.error), /成交明细/);

      // Step 2: Restoring execution reads backfills A's close fills, excludes A's closed rows, and still waits for B's own rows.
      s.fake.failExecutions = false;
      await s.engine.reconcileOnce();
      assert.equal(s.engine.state().tasks[second.started.taskId]!.strategyStatus, 'open');
      assert.match(String(s.engine.stateView().reconciliation.error), /平仓历史/);

      // Step 3: Push B's own expiry closed rows (skewed with exchange clock) -> B retires cleanly with no ambiguity or mismatch.
      for (const leg of Object.values(s.engine.state().tasks[second.started.taskId]!.legs)) {
        s.fake.closed.push({
          symbol: leg.symbol, side: leg.side, qty: leg.qty,
          openTime: String(acceptedB + skewMs + 1), closeTime: String(s.now() + skewMs),
          avgEntryPrice: '100', totalPnl: leg.side === 'Sell' ? '4' : '-1', totalOpenFee: '0.2', totalCloseFee: '0', deliveryFee: '0',
        });
      }
      await s.engine.reconcileOnce();
      assert.equal(s.engine.state().tasks[second.started.taskId]!.strategyStatus, 'closed');
      assert.equal(s.engine.stateView().reconciliation.error, null);

      await s.engine.performanceTick();
      const groups = performance(s.engine).groups;
      const rowA = groups.find(row => row.id === first.started.taskId)!;
      const rowB = groups.find(row => row.id === second.started.taskId)!;
      assert.deepEqual([rowA.status, rowA.closureKind, rowA.issues], ['closed', 'early', []]);
      assert.deepEqual([rowB.status, rowB.closureKind, rowB.eligible, rowB.issues], ['closed', 'expiry', true, []]);
    } finally { s.dispose(); }
  }
});

test('期权链视图返回全部可用到期日、支持按 expiry 过滤并统一空/缺失 ticker 的 delta 为 null，不干扰策略预览与开仓', async () => {
  const s = setup();
  const nonSunday = Date.UTC(2026, 10, 27, 8);
  const crossYear = Date.UTC(2027, 2, 26, 8);
  const nextExpiry = Date.UTC(2026, 10, 22, 8);
  s.fake.extraExpiries = [
    { expiry: nonSunday, day: '27NOV26', strikes: [90_000, 100_000, 110_000] },
    { expiry: crossYear, day: '26MAR27', strikes: [80_000, 100_000, 120_000] },
  ];
  const blankSymbol = symbolOf(90_000, 'C', '27NOV26');
  const missingSymbol = symbolOf(120_000, 'P', '26MAR27');
  s.fake.blankDeltaSymbols.add(blankSymbol);
  s.fake.missingTickerSymbols.add(missingSymbol);
  try {
    await s.market.refresh();
    const views = optionsViews(s.engine);

    const defaultView = views.market(null) as { expiries: number[]; expiry: number; rows: { symbol: string; expiry: number; delta: number | null }[] };
    assert.deepEqual(defaultView.expiries, [EXPIRY, nextExpiry, nonSunday, crossYear]);
    assert.equal(defaultView.expiry, EXPIRY);
    assert.ok(defaultView.rows.every(row => row.expiry === EXPIRY));

    const nov27View = views.market(String(nonSunday)) as { expiries: number[]; expiry: number; rows: { symbol: string; expiry: number; delta: number | null }[] };
    assert.equal(nov27View.expiry, nonSunday);
    assert.ok(nov27View.rows.length === 6 && nov27View.rows.every(row => row.expiry === nonSunday));
    assert.equal(nov27View.rows.find(row => row.symbol === blankSymbol)?.delta, null, 'ticker 留空 delta 返回 null');

    const mar27View = views.market(String(crossYear)) as { expiry: number; rows: { symbol: string; expiry: number; delta: number | null; gamma?: number | null }[] };
    assert.equal(mar27View.expiry, crossYear);
    const missingRow = mar27View.rows.find(row => row.symbol === missingSymbol)!;
    assert.equal(missingRow.delta, null, '缺失 ticker 时 delta 统一为 null');
    assert.equal(missingRow.gamma, null);

    // Invalid or absent expiry falls back safely to the default Sunday expiry.
    const invalid = views.market('bad-expiry') as { expiry: number };
    const absent = views.market(String(Date.UTC(2028, 0, 1, 8))) as { expiry: number };
    assert.equal(invalid.expiry, EXPIRY);
    assert.equal(absent.expiry, EXPIRY);

    // Strategy preview and plan creation remain anchored to the strategy's own expiry.
    const condorPreview = views.preview('0.5', 'iron_condor') as { preview: { expiry: number; legs: { symbol: string }[] }; riskProblem: string | null };
    assert.equal(condorPreview.preview.expiry, EXPIRY);
    assert.equal(condorPreview.riskProblem, null);
    const plan = await views.plan({ operation: 'open', quantity: '0.5', mode: 'iron_condor' }) as { legs: { expiry: number }[] };
    assert.ok(plan.legs.every(leg => leg.expiry === EXPIRY));
  } finally { s.dispose(); }
});

test('期权 HTTP 路由（manual_custom）：登录/CSRF/只读令牌 403 边界、参数白名单与端到端自定义多腿+永续开仓', async () => {
  const s = setup();
  s.fake.permissions = { ContractTrade: ['Order', 'Position'], Derivatives: [], Wallet: [], Spot: [], Options: ['OptionsTrade'] };
  const h = createHarness();
  bindAccounts(h.ex);
  const options = optionsViews(s.engine), tradeRequests = { options: optionsTradeRequests(options) };
  const readTokens = createReadTokens({ dir: s.dir, now: s.now, log: () => undefined });
  const server = createExecutorServer({
    executor: h.ex,
    accessToken: 'manual-custom-http-token',
    session: 'manual-custom-http-session',
    readTokens,
    views: { options },
    tradeRequests,
    moduleHttp: registerModuleHttp([tradeRequestStatusHttp(tradeRequests)]),
    log: () => undefined,
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const putSell = symbolOf(98_000, 'P');
  const putBuy = symbolOf(94_000, 'P');
  const payload = {
    legs: [
      { symbol: putSell, side: 'Sell', qty: '1' },
      { symbol: putBuy, side: 'Buy', qty: '1' },
    ],
    hedge: { side: 'Sell', qty: '0.73' },
  };
  try {
    await s.market.refresh();
    // 1) Unauthenticated -> 401
    assert.equal((await fetch(`${base}/api/options/custom-preview`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-pa-executor': '1' }, body: JSON.stringify(payload),
    })).status, 401);

    const login = await fetch(`${base}/login?token=manual-custom-http-token`, { redirect: 'manual' });
    const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0]!;
    const post = (path: string, body: unknown, withHeader = true) => fetch(`${base}${path}`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json', ...(withHeader ? { 'x-pa-executor': '1' } : {}) },
      body: JSON.stringify(body),
    });

    // 2) Missing CSRF header -> 403
    assert.equal((await post('/api/options/custom-preview', payload, false)).status, 403);

    // 3) Read-only token -> 403 on POST /api/options/custom-preview and POST /api/options/plans
    const genRes = await post('/api/read-token/generate', { name: 'ro-custom', scopes: [...READ_SCOPES] });
    assert.equal(genRes.status, 200);
    const { token: roToken } = await genRes.json() as { token: string };
    for (const [path, body] of [['/api/options/custom-preview', payload], ['/api/options/plans', { operation: 'open', mode: 'manual_custom', ...payload }]] as const) {
      const roRes = await fetch(`${base}${path}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${roToken}`, 'content-type': 'application/json', 'x-pa-executor': '1' },
        body: JSON.stringify(body),
      });
      assert.equal(roRes.status, 403, `只读令牌访问 ${path} 必须返回 403`);
    }

    // 4) Strict parameter validation on service/options.ts
    for (const bad of [
      { operation: 'open', mode: 'manual_custom', legs: payload.legs, quantity: '1' },
      { operation: 'open', mode: 'manual_custom', legs: payload.legs, hedgeRatioPct: 50 },
      { operation: 'open', mode: 'manual_custom', legs: payload.legs, proposalId: '0123456789abcdef' },
      { operation: 'open', mode: 'iron_condor', quantity: '1', legs: payload.legs },
      { operation: 'close', legs: payload.legs },
      { operation: 'open', mode: 'manual_custom', legs: [{ symbol: 'BAD', side: 'Sell', qty: '1' }] },
      { operation: 'open', mode: 'manual_custom', legs: payload.legs, hedge: { side: 'Sell', qty: '-0.73' } },
      { operation: 'open', mode: 'manual_custom', legs: payload.legs, hedge: { side: 'Sell', qty: '2.5' } },
    ]) {
      const r = await post('/api/options/plans', bad);
      assert.equal(r.status, 400, `非法请求应拒绝 400：${JSON.stringify(bad)}`);
    }

    // 5) End-to-end: custom-preview -> plans -> trade-requests/options/tasks -> executed with fixed perp hedge
    const prevRes = await post('/api/options/custom-preview', payload);
    assert.equal(prevRes.status, 200);
    const prevBody = await prevRes.json() as { preview: { mode: string; plannedOptionQty: string }; riskProblem: string | null };
    assert.equal(prevBody.preview.mode, 'manual_custom');
    assert.equal(prevBody.preview.plannedOptionQty, '2');
    assert.equal(prevBody.riskProblem, null);

    const planRes = await post('/api/options/plans', { operation: 'open', mode: 'manual_custom', ...payload });
    assert.equal(planRes.status, 200);
    const plan = await planRes.json() as { planId: string; mode: string; hedge?: { fixedTargetQty?: string; orderQty: string } };
    assert.equal(plan.mode, 'manual_custom');
    assert.equal(plan.hedge?.fixedTargetQty, '0.73');
    assert.equal(plan.hedge?.orderQty, '0.73');

    const startRes = await post(tradeRequestWritePath('/api/options/tasks'), {
      planId: plan.planId, requestId: 'http-manual-custom-01', confirmLive: true, execution: 'taker',
    });
    assert.equal(startRes.status, 200);
    const started = await startRes.json() as { taskId: string };
    await finished(s, started.taskId);
    const task = s.engine.state().tasks[started.taskId]!;
    assert.equal(task.status, 'completed');
    assert.equal(task.mode, 'manual_custom');
    assert.equal(task.execution, 'taker');
    assert.equal(task.hedge?.status, 'filled');
    assert.equal(task.hedge?.filledQty, '0.73');
    assert.equal(s.fake.perpSize, -0.73);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    h.dispose();
    s.dispose();
  }
});

test('全工作台审计回归（Options P0-1 / P1-1 / P1-2 / P1-3）：setAutoOpen(true) 写盘失败回滚、期权腿/终态写盘失败回滚重试与 L205 声明/双轮 TTL', async t => {
  // 1) P0-1: setAutoOpen(true) 无 editor 且 pendingScheduleStop=false 时，save() 抛错必须无条件回滚内存，autoOpenTick 不得开仓
  await t.test('P0-1: setAutoOpen(true) 省略 editor 遇 SQLITE_BUSY 回滚内存且不自动开仓', async () => {
    const fridayInWindow = Date.UTC(2026, 10, 13, 21, 0, 10);
    const s = setup({ base: fridayInWindow, autoOpen: { enabled: false, hourUtc: 21, minuteUtc: 0, windowSeconds: 60 } });
    try {
      await s.market.refresh();
      const origSave = s.store.save.bind(s.store);
      let failNext = true;
      s.store.save = (doc, extra) => {
        if (failNext) {
          failNext = false;
          throw new Error('SQLITE_BUSY: database is locked');
        }
        return origSave(doc, extra);
      };
      assert.throws(() => s.engine.setAutoOpen(true), /SQLITE_BUSY/);
      assert.equal(s.engine.state().schedule.enabled, null, '写盘失败后 schedule.enabled 必须回滚为 null');
      assert.equal(s.engine.state().schedule.enabledAt, null, '写盘失败后 schedule.enabledAt 必须回滚为 null');
      assert.equal(s.engine.stateView().schedule.enabled, false, '视图层的定时开仓状态必须保持关闭');
      await s.engine.autoOpenTick();
      assert.equal(s.fake.creates, 0, '回滚后定时窗口内 autoOpenTick 绝不得发出实盘委托');
      assert.equal(Object.keys(s.engine.state().tasks).length, 0);
    } finally {
      await s.engine.close();
      s.dispose();
    }
  });

  // 2) P1-1: 期权腿 runLeg 发单前 save() 失败删除 state.journal[link]，不进入 recovery_needed 死锁
  await t.test('P1-1: 期权腿发单前写盘失败删除未落盘 journal 槽位且不锁死交易', async () => {
    const s = setup();
    try {
      await s.market.refresh();
      const origSave = s.store.save.bind(s.store);
      let failJournalOnce = true;
      s.store.save = (doc, extra) => {
        const st = doc as OptionsState;
        if (failJournalOnce && Object.keys(st.journal).length > 0) {
          failJournalOnce = false;
          throw new Error('SQLITE_BUSY: pre-send journal write failed');
        }
        return origSave(doc, extra);
      };
      const plan = await s.engine.createPlan({ operation: 'open' });
      const started = await s.engine.startTask({ planId: plan.planId, requestId: 'audit-opt-p11-leg', confirmLive: true });
      await finished(s, started.taskId);
      const task = s.engine.state().tasks[started.taskId]!;
      assert.notEqual(task.status, 'recovery_needed', '未落盘的发单前 journal 必须已回滚删除，不能把任务锁死在 recovery_needed');
      // 验证没有任何未发单却滞留的 journal 项（所有残留 journal 项均为 terminal）
      assert.equal(Object.values(s.engine.state().journal).every(e => e.terminal), true);
    } finally {
      await s.engine.close();
      s.dispose();
    }
  });

  // 3) P1-2: saveOrderOutcome 与 reconcileOnce -> finishTask 写盘失败完整回滚内存，后续重试正常落盘、释放 L205 配额并触发 onTaskFinished
  await t.test('P1-2: saveOrderOutcome 与 finishTask 写盘失败完整回滚内存并在下轮对账重试收口', async () => {
    const s = setup();
    const finishedEvents: string[] = [];
    let releasedQuotas = 0;
    const origSave = s.store.save.bind(s.store);
    let failMode: 'none' | 'outcome' | 'finish' = 'none';
    const wrappedStore: OptionsStore = {
      ...s.store,
      save(doc, extra) {
        const st = doc as OptionsState;
        if (failMode === 'outcome' && st.journal['tpo-audit-outcome-rollback']?.terminal === true) {
          throw new Error('SQLITE_BUSY: saveOrderOutcome failed');
        }
        if (failMode === 'finish' && Object.values(st.tasks).some(tk => tk.status === 'completed' && tk.finishedAt !== null)) {
          failMode = 'none';
          throw new Error('SQLITE_BUSY: finishTask failed');
        }
        return origSave(doc, extra);
      },
    };
    const eng = createOptionsEngine({
      client: createOptionsClient({ credentials: CREDENTIALS, fetchImpl: async (url, init) => s.fake.fetch(url, init) }),
      market: s.market,
      store: wrappedStore,
      uid: UID,
      now: s.now,
      sleep: () => new Promise(resolve => setTimeout(resolve, 2)),
      pollMs: 20,
      sampleMs: 40,
      onTaskFinished: task => { finishedEvents.push(task.id); },
      checkL205Order: input => {
        if (input.reserve) return () => { releasedQuotas++; };
      },
      settings: { maxRiskUsd: 50_000, maxMarginUsd: 50_000, legQty: '1', strategyMode: 'iron_condor', orderTimeoutMs: 600, estimates: DEFAULT_ESTIMATES },
    });
    try {
      await s.market.refresh();
      // 先完成一次正常开仓以便构造一个单腿待核 recovery_needed 任务
      s.fake.fillMode = 'fill';
      const putSell = symbolOf(98_000, 'P');
      const putBuy = symbolOf(94_000, 'P');
      s.fake.permissions = { ContractTrade: ['Order', 'Position'], Derivatives: [], Wallet: [], Spot: [], Options: ['OptionsTrade'] };
      const plan = await eng.createPlan({
        operation: 'open',
        mode: 'manual_custom',
        customLegs: [
          { symbol: putBuy, side: 'Buy', qty: '1' },
          { symbol: putSell, side: 'Sell', qty: '1' },
        ],
        customHedge: { side: 'Sell', qty: '0.5' },
      });
      // 用自定义模式测试 P1-3 双轮 TTL：先记录下面一并测
      // 模拟单笔在途任务进 recovery_needed：先拦截 finishTask 写盘失败
      const started = await eng.startTask({ planId: plan.planId, requestId: 'audit-opt-p12-open', confirmLive: true });
      // 在任务执行完前开启 finish 失败，使 runTask 的 finishTask 失败并进入 recovery_needed
      failMode = 'finish';
      await until(() => eng.state().tasks[started.taskId]!.status === 'recovery_needed' || eng.state().tasks[started.taskId]!.status === 'completed');
      const task = eng.state().tasks[started.taskId]!;
      assert.equal(task.status, 'recovery_needed', 'finishTask 写盘失败后任务必须保持 recovery_needed');
      assert.equal(task.finishedAt, null, 'finishTask 写盘失败必须回滚 finishedAt');
      assert.equal(releasedQuotas, 0, '未落盘终态前不得释放 L205 配额');
      assert.equal(finishedEvents.length, 0, '未落盘终态前不得触发 onTaskFinished');

      // 再次在 reconcileOnce -> finishTask 触发写盘失败，验证内存被完整回滚、requireIdle 仍阻断新下单
      failMode = 'finish';
      await eng.reconcileOnce();
      assert.equal(eng.state().tasks[started.taskId]!.status, 'recovery_needed', 'reconcileOnce 调 finishTask 失败后必须回滚保持 recovery_needed');
      assert.equal(eng.state().tasks[started.taskId]!.finishedAt, null);
      assert.equal(releasedQuotas, 0);
      assert.equal(finishedEvents.length, 0);
      assert.ok(eng.stateView().reconciliation.error);
      await assert.rejects(() => eng.createPlan({ operation: 'open' }), /未结束|核对|task/);

      // 恢复写盘，下一轮 reconcileOnce 成功收口：释放 L205 配额并触发 onTaskFinished
      failMode = 'none';
      await eng.reconcileOnce();
      assert.equal(eng.state().tasks[started.taskId]!.status, 'completed');
      assert.ok(eng.state().tasks[started.taskId]!.finishedAt !== null);
      assert.equal(releasedQuotas, 1, '重试收口后必须释放 L205 配额');
      assert.deepEqual(finishedEvents, [started.taskId], '重试收口后必须触发 onTaskFinished');

      // 验证 saveOrderOutcome 写盘失败回滚 entry 与 trackedGroups
      const testLink = task.links[0]!;
      const testEntry = eng.state().journal[testLink]!;
      // 模拟一条未终结的补单记录在 reconcileOnce 遇到写盘失败
      const manualLink = 'tpo-audit-outcome-rollback';
      eng.state().journal[manualLink] = {
        ...testEntry,
        status: 'unknown',
        terminal: false,
        filledQty: '0',
        orderId: 'ord-audit-rb',
      };
      s.fake.orders.set(manualLink, {
        orderId: 'ord-audit-rb',
        link: manualLink,
        symbol: testEntry.symbol,
        side: testEntry.side,
        qty: '1',
        price: '100',
        cumExecQty: '1',
        status: 'Filled',
        visible: true,
        reduceOnly: false,
      });
      const prevTrackedQty = eng.state().trackedGroups[started.taskId]?.[`${testEntry.symbol}|${testEntry.side}`];
      failMode = 'outcome';
      await eng.reconcileOnce();
      assert.equal(eng.state().journal[manualLink]!.terminal, false, 'saveOrderOutcome 失败必须回滚 entry.terminal');
      assert.equal(eng.state().journal[manualLink]!.filledQty, '0', 'saveOrderOutcome 失败必须回滚 entry.filledQty');
      assert.equal(
        eng.state().trackedGroups[started.taskId]?.[`${testEntry.symbol}|${testEntry.side}`],
        prevTrackedQty,
        'saveOrderOutcome 失败必须回滚 trackedGroups',
      );
      failMode = 'none';
      await eng.reconcileOnce();
      assert.equal(eng.state().journal[manualLink]!.terminal, true);
      assert.equal(eng.state().journal[manualLink]!.filledQty, '1');
    } finally {
      await eng.close();
      s.dispose();
    }
  });

  // 4) P1-3: l205Claims() 期权腿执行期声明 BTCUSDT inflight，覆盖 stopping/recovering，且双轮 Buy+Sell 配额 ttlMs >= 2*orderTimeoutMs+60_000
  await t.test('P1-3: l205Claims 声明 pending 永续与 stopping/recovering 腿占用，双轮组合扩大 L205 ttlMs', async () => {
    const s = setup({ orderTimeoutMs: 600_000 });
    const l205Calls: Array<{ symbol: string; action: string; reserve: boolean; ttlMs?: number }> = [];
    const eng = createOptionsEngine({
      client: createOptionsClient({ credentials: CREDENTIALS, fetchImpl: async (url, init) => s.fake.fetch(url, init) }),
      market: s.market,
      store: s.store,
      uid: UID,
      now: s.now,
      sleep: () => new Promise(resolve => setTimeout(resolve, 2)),
      pollMs: 20,
      sampleMs: 40,
      checkL205Order: input => {
        l205Calls.push({ symbol: input.symbol, action: input.action, reserve: input.reserve, ttlMs: input.ttlMs });
        if (input.reserve) return () => undefined;
      },
      settings: { maxRiskUsd: 50_000, maxMarginUsd: 50_000, legQty: '1', strategyMode: 'iron_condor', orderTimeoutMs: 600_000, estimates: DEFAULT_ESTIMATES },
    });
    try {
      await s.market.refresh();
      s.fake.permissions = { ContractTrade: ['Order', 'Position'], Derivatives: [], Wallet: [], Spot: [], Options: ['OptionsTrade'] };
      const putBuy = symbolOf(94_000, 'P');
      const putSell = symbolOf(98_000, 'P');
      s.fake.modes.set(putBuy, 'rest'); // 保持买入腿挂单中
      const plan = await eng.createPlan({
        operation: 'open',
        mode: 'manual_custom',
        customLegs: [
          { symbol: putBuy, side: 'Buy', qty: '1' },
          { symbol: putSell, side: 'Sell', qty: '1' },
        ],
        customHedge: { side: 'Sell', qty: '0.5' },
      });
      const started = await eng.startTask({ planId: plan.planId, requestId: 'audit-opt-p13-l205', confirmLive: true });
      const reserveCall = l205Calls.find(c => c.reserve && c.action === 'open');
      assert.ok(reserveCall, '双轮自定义组合含永续须触发 L205 reserve');
      assert.equal(reserveCall!.ttlMs, 2 * 600_000 + 60_000, '非 taker 双轮 Buy+Sell 配额 ttlMs 须扩大为 2*orderTimeoutMs + 60_000');

      await until(() => eng.state().tasks[started.taskId]!.status === 'running' && s.fake.creates >= 1);
      // 运行态且 hedge.status === 'pending'：必须声明 BTCUSDT inflight 与两腿 inflight
      const claimsRunning = eng.l205Claims().claims;
      assert.ok(claimsRunning.some(c => c.symbol === 'BTCUSDT' && c.kind === 'inflight'), '期权腿执行期 pending 永续须声明 BTCUSDT inflight');
      assert.ok(claimsRunning.some(c => c.symbol === putBuy && c.kind === 'inflight'));
      assert.ok(claimsRunning.some(c => c.symbol === putSell && c.kind === 'inflight'));

      // 切 stopping：仍须声明 BTCUSDT 与期权腿 inflight
      eng.stopTask(started.taskId);
      assert.equal(eng.state().tasks[started.taskId]!.status, 'stopping');
      const claimsStopping = eng.l205Claims().claims;
      assert.ok(claimsStopping.some(c => c.symbol === 'BTCUSDT' && c.kind === 'inflight'), 'stopping 态须保留 BTCUSDT inflight');
      assert.ok(claimsStopping.some(c => c.symbol === putBuy && c.kind === 'inflight'), 'stopping 态须保留期权腿 inflight');

      // 模拟重启进入 recovering：期权腿须声明 unknown，pending 永续须声明 BTCUSDT inflight
      const reopened = createOptionsEngine({
        client: createOptionsClient({ credentials: CREDENTIALS, fetchImpl: async (url, init) => s.fake.fetch(url, init) }),
        market: s.market,
        store: s.store,
        uid: UID,
        now: s.now,
        sleep: () => new Promise(resolve => setTimeout(resolve, 2)),
        pollMs: 20,
        sampleMs: 40,
        settings: { maxRiskUsd: 50_000, maxMarginUsd: 50_000, legQty: '1', strategyMode: 'iron_condor', orderTimeoutMs: 600_000, estimates: DEFAULT_ESTIMATES },
      });
      assert.equal(reopened.state().tasks[started.taskId]!.status, 'recovering');
      const claimsRecovering = reopened.l205Claims().claims;
      assert.ok(claimsRecovering.some(c => c.symbol === putBuy && c.kind === 'unknown'), 'recovering 态期权腿须声明 unknown');
      assert.ok(claimsRecovering.some(c => c.symbol === 'BTCUSDT' && c.kind === 'inflight'), 'recovering 态 pending 永续须声明 BTCUSDT inflight');
      await reopened.close();
    } finally {
      await eng.close();
      s.dispose();
    }
  });
});
});
