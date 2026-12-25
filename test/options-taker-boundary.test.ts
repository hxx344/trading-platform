// 期权「对手价立即成交」的边界回归（issue #156）：受理前的风险与保证金上限拒绝、发单前与 IOC 在途的停止、ai_custom 与
// 带 BTC 永续的 M50 入口、经 HTTP 写入路由的同号意图冲突，以及定时入口带 execution 被拒。Bybit 是 options-fake.ts 的替身。
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { ContractError } from '../src/contracts.ts';
import { createOptionsClient } from '../src/options/client.ts';
import { createOptionsEngine, isoWeek, type AutoOpenSettings, type OptionsEngine, type TaskStatus } from '../src/options/engine.ts';
import { createOptionMarket } from '../src/options/market.ts';
import { openOptionsStore, type OptionsStore } from '../src/options/store.ts';
import { DEFAULT_ESTIMATES, evaluateCustomCombo, maximumLoss, reserveCustomRisk, reserveShortMargin, shortOrderMargin, type Estimates, type RiskLeg, type StrategyMode } from '../src/options/strategy.ts';
import { optionsViews } from '../src/service/options.ts';
import { optionsTradeRequests } from '../src/options/module-http.ts';
import { registerModuleHttp } from '../src/module-routes.ts';
import { tradeRequestWritePath } from '../src/trade-request.ts';
import { tradeRequestStatusHttp } from '../src/trade-request-http.ts';
import { createExecutorServer } from './executor-http-fixture.ts';
import { bindAccounts, createHarness } from './harness.ts';
import { FRIDAY, FakeOptions, UID, symbolOf } from './options-fake.ts';

const CREDENTIALS = { apiKey: 'options-taker-key', apiSecret: 'options-taker-secret' };
const TERMINAL: TaskStatus[] = ['completed', 'partial', 'stopped', 'failed', 'recovery_needed'];
const LONG_CALL = symbolOf(100_000, 'C'), SHORT_CALL = symbolOf(104_000, 'C');

interface Setup {
  fake: FakeOptions; market: ReturnType<typeof createOptionMarket>; engine: OptionsEngine; now: () => number;
  hooks: { reply?: (url: URL, init: RequestInit) => Response | Promise<Response> | undefined };
  /** Another engine on its own store over the same venue and chain, with other limits. */
  engineWith(limits: { maxRiskUsd?: number; maxMarginUsd?: number; estimates?: Estimates }): OptionsEngine;
  dispose(): void;
}

async function setup({ mode = 'iron_condor', base = FRIDAY, autoOpen }: { mode?: StrategyMode; base?: number; autoOpen?: AutoOpenSettings } = {}): Promise<Setup> {
  const started = Date.now();
  const now = () => base + (Date.now() - started);
  const fake = new FakeOptions(now);
  // The perpetual beside an M50 opening needs the futures permission; closes below the index sell a Put.
  if (mode === 'trend_m50') fake.permissions = { ContractTrade: ['Order', 'Position'], Derivatives: [], Wallet: [], Spot: [], Options: ['OptionsTrade'] };
  const hooks: Setup['hooks'] = {};
  const client = createOptionsClient({ credentials: CREDENTIALS, fetchImpl: async (url, init) => hooks.reply?.(new URL(url), init) ?? fake.fetch(url, init) });
  const market = createOptionMarket(client, { now });
  const dir = mkdtempSync(join(tmpdir(), 'options-taker-'));
  const stores: OptionsStore[] = [];
  const engineWith = ({ maxRiskUsd = 50_000, maxMarginUsd = 50_000, estimates = DEFAULT_ESTIMATES }: { maxRiskUsd?: number; maxMarginUsd?: number; estimates?: Estimates }) => {
    const store = openOptionsStore(join(dir, `options-${stores.length}.sqlite`));
    stores.push(store);
    return createOptionsEngine({
      client, market, store, uid: UID, now, notify: () => undefined, log: () => undefined,
      sleep: () => new Promise(resolve => setTimeout(resolve, 2)), pollMs: 20, sampleMs: 40,
      settings: { maxRiskUsd, maxMarginUsd, legQty: '1', strategyMode: mode, orderTimeoutMs: 600, estimates, ...(autoOpen ? { autoOpen } : {}) },
    });
  };
  const engine = engineWith({});
  await market.refresh();
  if (mode === 'trend_m50') await engine.trendTick();
  return {
    fake, market, engine, now, hooks, engineWith,
    dispose: () => { for (const store of stores) { try { store.close(); } catch { /* closed */ } } rmSync(dir, { recursive: true, force: true }); },
  };
}

async function until(check: () => boolean, ms = 8_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('等待超时');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}
const finished = (engine: OptionsEngine, id: string) => until(() => TERMINAL.includes(engine.state().tasks[id]!.status));
const refused = (code: string, message?: RegExp) => (error: unknown) => error instanceof ContractError && error.code === code && (!message || message.test(error.message));
const farSide = (s: Setup, leg: { symbol: string; side: 'Buy' | 'Sell' }): number => {
  const quote = s.fake.quote(leg.symbol);
  return leg.side === 'Buy' ? Math.floor(Number(quote.ask1Price) / 5) * 5 : Math.ceil(Number(quote.bid1Price) / 5) * 5;
};
const optionCreates = (s: Setup) => s.fake.calls.filter(call => call.path === '/v5/order/create' && call.body?.category === 'option');
/** A refused admission leaves no task, no order record and nothing sent to the venue, options or perpetual. */
function nothingSent(s: Setup, engine = s.engine): void {
  assert.deepEqual(engine.state().tasks, {});
  assert.deepEqual(engine.state().journal, {});
  assert.equal(s.fake.creates, 0);
  assert.deepEqual(s.fake.perpCreates, []);
  assert.equal(s.fake.calls.filter(call => call.path === '/v5/order/create').length, 0);
}

describe('options taker boundary', { concurrency: 4 }, () => {
test('对手价受理前：ai_custom 被动价最大亏损在风险上限内、对手价超出时拒绝受理，不建任务、不下单；同一计划被动执行可受理', async t => {
  const s = await setup();
  t.after(() => s.dispose());
  const legs = [{ symbol: LONG_CALL, side: 'Buy' as const, qty: '1' }, { symbol: SHORT_CALL, side: 'Sell' as const, qty: '1' }];
  const passive = evaluateCustomCombo(s.market.snapshot()!.rows, { legs, index: s.fake.index, estimates: DEFAULT_ESTIMATES, marketAt: s.now() });
  assert.equal(passive.riskType, 'defined');
  // Far-side prices widen this debit spread by about 40 USD: the cap sits between the passive and the far-side loss.
  const cap = passive.maxLossUsd! + 10;
  const plan = await s.engine.createPlan({ operation: 'open', mode: 'ai_custom', proposalId: '0a1b2c3d4e5f6071', customLegs: legs, customLimits: { maxRiskUsd: cap, maxMarginUsd: 50_000, allowNakedShort: false } });
  assert.ok(plan.maxLossUsd! <= cap);
  const taker = plan.taker!;
  assert.deepEqual(taker.thin, [], '第一档数量够');
  assert.deepEqual(taker.prices, Object.fromEntries(plan.legs.map(leg => [leg.symbol, farSide(s, leg)])));
  assert.equal(taker.unboundedLoss, false);
  assert.ok(typeof taker.estimatedMarginUsd === 'number' && taker.estimatedMarginUsd > plan.estimatedMarginUsd);
  assert.ok(typeof taker.maxLossUsd === 'number' && taker.maxLossUsd > cap);
  assert.match(taker.riskRefusal ?? '', /^执行价使组合最大亏损 [\d.]+ 超过上限 [\d.]+$/);
  const minNetIncomeUsd = taker.estimatedNetUsd - 500;
  await assert.rejects(s.engine.startTask({ planId: plan.planId, requestId: 'taker-risk-0001', confirmLive: true, execution: 'taker', minNetIncomeUsd }),
    error => error instanceof ContractError && error.code === 'taker_limit' && error.message === `按当前对手价：${taker.riskRefusal}，未下单`);
  nothingSent(s);
  const started = await s.engine.startTask({ planId: plan.planId, requestId: 'taker-risk-0002', confirmLive: true, minNetIncomeUsd });
  await finished(s.engine, started.taskId);
  const task = s.engine.state().tasks[started.taskId]!;
  assert.deepEqual([task.status, task.execution], ['completed', undefined], task.error ?? '');
});

test('对手价受理前：卖出宽跨被动价保证金在上限内、对手价超出时拒绝受理，不建任务、不下单；同一计划被动执行可受理', async t => {
  const s = await setup({ mode: 'short_strangle' });
  t.after(() => s.dispose());
  const probe = await s.engine.createPlan({ operation: 'open' });
  // A short leg sold at bid 1 (below its mark) needs about 10 USD more order IM than at ask 1: the cap sits in between.
  const tight = s.engineWith({ maxMarginUsd: probe.estimatedMarginUsd + 11 });
  const plan = await tight.createPlan({ operation: 'open' });
  assert.equal(plan.unboundedLoss, true);
  assert.ok(plan.estimatedMarginUsd <= probe.estimatedMarginUsd + 11);
  const taker = plan.taker!;
  assert.deepEqual(taker.thin, []);
  assert.ok(plan.legs.every(leg => leg.side === 'Sell' && taker.prices[leg.symbol] === farSide(s, leg)));
  assert.equal(taker.unboundedLoss, true);
  assert.equal(taker.maxLossUsd, null);
  assert.ok(typeof taker.estimatedMarginUsd === 'number' && taker.estimatedMarginUsd > probe.estimatedMarginUsd + 11);
  assert.match(taker.riskRefusal ?? '', /^执行价使卖腿保证金 [\d.]+ 超过预算 [\d.]+$/);
  const minNetIncomeUsd = taker.estimatedNetUsd - 500;
  await assert.rejects(tight.startTask({ planId: plan.planId, requestId: 'taker-margin-0001', confirmLive: true, execution: 'taker', minNetIncomeUsd }),
    error => error instanceof ContractError && error.code === 'taker_limit' && error.message === `按当前对手价：${taker.riskRefusal}，未下单`);
  nothingSent(s, tight);
  const started = await tight.startTask({ planId: plan.planId, requestId: 'taker-margin-0002', confirmLive: true, minNetIncomeUsd });
  await finished(tight, started.taskId);
  assert.equal(tight.state().tasks[started.taskId]!.status, 'completed', tight.state().tasks[started.taskId]!.error ?? '');
});

test('对手价停止：发单前停止时一张 IOC 都不发，任务已停止、不留未决委托，之后可以生成新计划', async t => {
  const s = await setup();
  t.after(() => s.dispose());
  const plan = await s.engine.createPlan({ operation: 'open' });
  const buys = plan.legs.filter(leg => leg.side === 'Buy');
  // Each IOC reads its own ticker right before pricing; holding that read holds every buy leg short of its create.
  let release!: () => void;
  s.fake.tickerGate = new Promise<void>(resolve => { release = resolve; });
  const started = await s.engine.startTask({ planId: plan.planId, requestId: 'taker-stop-0001', confirmLive: true, execution: 'taker' });
  await until(() => Object.keys(s.engine.state().journal).length === buys.length);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(s.fake.creates, 0);
  assert.equal(s.engine.stopTask(started.taskId).status, 'stopping');
  release();
  s.fake.tickerGate = undefined;
  await finished(s.engine, started.taskId);
  const state = s.engine.state(), task = state.tasks[started.taskId]!;
  assert.equal(task.status, 'stopped', task.error ?? '');
  assert.equal(s.fake.creates, 0);
  const entries = Object.entries(state.journal);
  assert.deepEqual(entries.map(([, entry]) => entry.side).sort(), buys.map(() => 'Buy'));
  assert.ok(entries.every(([, entry]) => entry.kind === 'ioc' && entry.terminal && entry.status === 'not_submitted' && entry.filledQty === '0'));
  assert.deepEqual(state.tracked.sizes, {});
  await s.engine.createPlan({ operation: 'open' });
});

test('对手价停止：IOC 在途时停止，应答丢失则保持待核对、拦下新计划、不重发；读到证据后按成交结算，已成交的买腿不丢、卖腿不发', async t => {
  const s = await setup();
  t.after(() => s.dispose());
  const plan = await s.engine.createPlan({ operation: 'open' });
  const buys = plan.legs.filter(leg => leg.side === 'Buy');
  // The venue takes and fills each IOC at once; its answer is held, then lost (a 503 and an order not yet readable).
  s.fake.iocMode = 'lost';
  s.fake.failExecutions = true;
  let release!: () => void, held = 0;
  const gate = new Promise<void>(resolve => { release = resolve; });
  s.hooks.reply = (url, init) => {
    if (init.method !== 'POST' || url.pathname !== '/v5/order/create') return undefined;
    const answer = s.fake.fetch(url.toString(), init);
    held++;
    return gate.then(() => answer);
  };
  const started = await s.engine.startTask({ planId: plan.planId, requestId: 'taker-stop-0002', confirmLive: true, execution: 'taker' });
  await until(() => held === buys.length);
  assert.equal(s.engine.stopTask(started.taskId).status, 'stopping');
  release();
  await finished(s.engine, started.taskId);
  const task = s.engine.state().tasks[started.taskId]!;
  assert.deepEqual([task.status, task.stopRequested], ['recovery_needed', true]);
  const links = task.links.filter(link => s.engine.state().journal[link]);
  assert.equal(links.length, buys.length);
  for (const link of links) assert.deepEqual([s.engine.state().journal[link]!.side, s.engine.state().journal[link]!.terminal], ['Buy', false]);
  await assert.rejects(s.engine.createPlan({ operation: 'open' }), refused('orders_unresolved'));
  // Without evidence a reconciliation keeps the lock and sends nothing.
  await s.engine.reconcileOnce();
  assert.equal(s.engine.state().tasks[started.taskId]!.status, 'recovery_needed');
  await assert.rejects(s.engine.createPlan({ operation: 'open' }), refused('orders_unresolved'));
  for (const order of s.fake.orders.values()) order.visible = true;
  s.fake.failExecutions = false;
  await s.engine.reconcileOnce();
  const state = s.engine.state();
  for (const link of links) assert.deepEqual([state.journal[link]!.terminal, state.journal[link]!.status, state.journal[link]!.filledQty], [true, 'filled', '1']);
  assert.equal(state.tasks[started.taskId]!.status, 'partial');
  for (const leg of buys) assert.equal(state.tracked.sizes[`${leg.symbol}|Buy`], leg.qty);
  assert.equal(s.fake.creates, buys.length);
  assert.ok([...s.fake.orders.values()].every(order => order.side === 'Buy'));
});

test('对手价入口：ai_custom 第一档数量不足时拒绝、零副作用；数量够时受理，每腿一张 IOC 按对手价先买后卖', async t => {
  const s = await setup();
  t.after(() => s.dispose());
  const custom = (qty: string, proposalId: string) => s.engine.createPlan({ operation: 'open', mode: 'ai_custom', proposalId, customLegs: [{ symbol: LONG_CALL, side: 'Buy', qty }, { symbol: SHORT_CALL, side: 'Sell', qty }], customLimits: { maxRiskUsd: 50_000, maxMarginUsd: 50_000, allowNakedShort: false } });
  // The stand-in's first level holds 5 BTC.
  const thin = await custom('6', '1a2b3c4d5e6f7081');
  assert.deepEqual([...thin.taker!.thin].sort(), [LONG_CALL, SHORT_CALL].sort());
  await assert.rejects(s.engine.startTask({ planId: thin.planId, requestId: 'taker-custom-0001', confirmLive: true, execution: 'taker', minNetIncomeUsd: thin.taker!.estimatedNetUsd - 5_000 }), refused('taker_limit', /数量不足/));
  nothingSent(s);
  const plan = await custom('1', '2a3b4c5d6e7f8091');
  const started = await s.engine.startTask({ planId: plan.planId, requestId: 'taker-custom-0002', confirmLive: true, execution: 'taker' });
  await finished(s.engine, started.taskId);
  const task = s.engine.state().tasks[started.taskId]!;
  assert.deepEqual([task.status, task.mode, task.execution, task.aiProposalId], ['completed', 'ai_custom', 'taker', '2a3b4c5d6e7f8091'], task.error ?? '');
  assert.deepEqual(optionCreates(s).map(call => [call.body!.side, call.body!.symbol, call.body!.timeInForce, call.body!.price]),
    [['Buy', LONG_CALL, 'IOC', String(plan.taker!.prices[LONG_CALL])], ['Sell', SHORT_CALL, 'IOC', String(plan.taker!.prices[SHORT_CALL])]]);
  assert.ok(task.links.every(link => s.engine.state().journal[link]?.kind === 'ioc'));
});

test('对手价入口：带永续的 M50 净价不够时拒绝、期权与永续都不发；受理后期权腿一张 IOC，结束后再发永续 IOC', async t => {
  const s = await setup({ mode: 'trend_m50' });
  t.after(() => s.dispose());
  const plan = await s.engine.createPlan({ operation: 'open', hedgeRatioPct: 50 });
  assert.equal(plan.legs.length, 1);
  assert.equal(plan.hedge?.side, 'Sell');
  const leg = plan.legs[0]!, taker = plan.taker!;
  assert.equal(taker.prices[leg.symbol], farSide(s, leg));
  await assert.rejects(s.engine.startTask({ planId: plan.planId, requestId: 'taker-m50-0001', confirmLive: true, execution: 'taker', minNetIncomeUsd: taker.estimatedNetUsd + 1 }), refused('taker_limit', /低于最低净收入/));
  nothingSent(s);
  const started = await s.engine.startTask({ planId: plan.planId, requestId: 'taker-m50-0002', confirmLive: true, execution: 'taker' });
  await finished(s.engine, started.taskId);
  const task = s.engine.state().tasks[started.taskId]!;
  assert.deepEqual([task.status, task.execution, task.hedge?.filledQty], ['completed', 'taker', '0.5'], task.error ?? '');
  assert.deepEqual(optionCreates(s).map(call => [call.body!.side, call.body!.symbol, call.body!.timeInForce, call.body!.price]), [['Sell', leg.symbol, 'IOC', String(taker.prices[leg.symbol])]]);
  assert.deepEqual(s.fake.perpCreates.map(body => [body.side, body.qty, body.timeInForce]), [['Sell', '0.5', 'IOC']]);
  const creates = s.fake.calls.filter(call => call.path === '/v5/order/create').map(call => call.body!.category);
  assert.deepEqual(creates, ['option', 'linear'], '期权腿结束后才下永续单');
});

test('对手价入口：经 HTTP 写入路由，同一请求编号带与不带 execution 互相冲突（409），不建任务、不下单', async t => {
  const s = await setup();
  const h = createHarness();
  bindAccounts(h.ex);
  const options = optionsViews(s.engine), tradeRequests = { options: optionsTradeRequests(options) };
  // The numbered write route and the receipt reader, as the service mounts them.
  const server = createExecutorServer({ executor: h.ex, accessToken: 'options-taker-token-01', session: 'options-taker-session-01', views: { options }, tradeRequests, moduleHttp: registerModuleHttp([tradeRequestStatusHttp(tradeRequests)]), log: () => undefined });
  t.after(async () => { await new Promise(resolve => server.close(resolve)); h.dispose(); s.dispose(); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const cookie = ((await fetch(`${base}/login?token=options-taker-token-01`, { redirect: 'manual' })).headers.get('set-cookie') ?? '').split(';')[0]!;
  const post = async (path: string, body: unknown) => {
    const response = await fetch(base + path, { method: 'POST', headers: { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() as Record<string, any> };
  };
  const write = tradeRequestWritePath('/api/options/tasks');
  const conflict = async (body: Record<string, unknown>) => {
    const tasks = Object.keys(s.engine.state().tasks).length, creates = s.fake.creates;
    const answer = await post(write, body);
    assert.deepEqual([answer.status, answer.body.code], [409, 'request_reused'], JSON.stringify(answer.body));
    assert.deepEqual([Object.keys(s.engine.state().tasks).length, s.fake.creates], [tasks, creates]);
  };

  // Without the execution first: a passive task that ends unfilled (its limit is above the estimate) frees the account.
  const first = (await post('/api/options/plans', { operation: 'open' })).body;
  const passive = await post(write, { planId: first.planId, requestId: 'http-taker-0001', confirmLive: true, minNetIncomeUsd: first.estimatedNetUsd + 1_000 });
  assert.equal(passive.status, 200, JSON.stringify(passive.body));
  await finished(s.engine, passive.body.taskId);
  assert.equal(s.engine.state().tasks[passive.body.taskId]!.status, 'failed');
  assert.equal(s.fake.creates, 0);
  await conflict({ planId: first.planId, requestId: 'http-taker-0001', confirmLive: true, minNetIncomeUsd: first.estimatedNetUsd + 1_000, execution: 'taker' });

  // With the execution first: the same id without it is another request.
  const second = (await post('/api/options/plans', { operation: 'open' })).body;
  const takerBody = { planId: second.planId, requestId: 'http-taker-0002', confirmLive: true, execution: 'taker' };
  const accepted = await post(write, takerBody);
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  await finished(s.engine, accepted.body.taskId);
  const task = s.engine.state().tasks[accepted.body.taskId]!;
  assert.deepEqual([task.status, task.execution], ['completed', 'taker'], task.error ?? '');
  await conflict({ planId: second.planId, requestId: 'http-taker-0002', confirmLive: true });
  await conflict({ planId: second.planId, requestId: 'http-taker-0002', confirmLive: true, execution: 'taker', minNetIncomeUsd: 0 });
  // The identical request answers with the original task, sending nothing more.
  const creates = s.fake.creates;
  const replay = await post(write, takerBody);
  assert.deepEqual([replay.status, replay.body.taskId], [200, accepted.body.taskId]);
  assert.equal(s.fake.creates, creates);
});

test('对手价入口：定时开仓带 execution 被拒，不建任务、不占本周名额、不下单；同一计划不带时照常受理', async t => {
  const opening = Date.UTC(2026, 10, 13, 21) + 5_000;
  const s = await setup({ base: opening, autoOpen: { enabled: true, hourUtc: 21, minuteUtc: 0, windowSeconds: 60 } });
  t.after(() => s.dispose());
  const plan = await s.engine.createPlan({ operation: 'open' });
  assert.ok(plan.taker);
  const requestId = `scheduled-${isoWeek(s.now())}`;
  await assert.rejects(s.engine.startTask({ planId: plan.planId, requestId, confirmLive: true, execution: 'taker' }, { scheduled: true }), refused('execution', /定时开仓不支持对手价立即成交/));
  nothingSent(s);
  assert.equal(s.engine.state().schedule.lastOpenWeek, null);
  const started = await s.engine.startTask({ planId: plan.planId, requestId, confirmLive: true }, { scheduled: true });
  const task = s.engine.state().tasks[started.taskId]!;
  assert.deepEqual([task.scheduled, task.execution], [true, undefined]);
  assert.equal(s.engine.state().schedule.lastOpenWeek, isoWeek(s.now()));
  await finished(s.engine, started.taskId);
});

test('对手价平仓入口：经 HTTP 写入路由同编号带/不带 execution 或改 maxNetCostUsd 互报 409，幂等复用原任务', async t => {
  const s = await setup();
  const h = createHarness();
  bindAccounts(h.ex);
  const options = optionsViews(s.engine), tradeRequests = { options: optionsTradeRequests(options) };
  const server = createExecutorServer({ executor: h.ex, accessToken: 'options-close-taker-token', session: 'options-close-taker-session', views: { options }, tradeRequests, moduleHttp: registerModuleHttp([tradeRequestStatusHttp(tradeRequests)]), log: () => undefined });
  t.after(async () => { await new Promise(resolve => server.close(resolve)); h.dispose(); s.dispose(); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const cookie = ((await fetch(`${base}/login?token=options-close-taker-token`, { redirect: 'manual' })).headers.get('set-cookie') ?? '').split(';')[0]!;
  const post = async (path: string, body: unknown) => {
    const response = await fetch(base + path, { method: 'POST', headers: { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() as Record<string, any> };
  };
  const write = tradeRequestWritePath('/api/options/tasks');

  // Open one tracked strategy first.
  const openPlan = (await post('/api/options/plans', { operation: 'open' })).body;
  const openRes = await post(write, { planId: openPlan.planId, requestId: 'http-close-open-01', confirmLive: true });
  assert.equal(openRes.status, 200);
  await finished(s.engine, openRes.body.taskId);

  const closePlan = (await post('/api/options/plans', { operation: 'close' })).body;
  assert.ok(closePlan.taker && closePlan.taker.minNetIncomeUsd === null && typeof closePlan.taker.maxNetCostUsd === 'number');
  const closeBody = { planId: closePlan.planId, requestId: 'http-close-taker-01', confirmLive: true, execution: 'taker', maxNetCostUsd: closePlan.taker.maxNetCostUsd + 5 };
  const accepted = await post(write, closeBody);
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  await finished(s.engine, accepted.body.taskId);
  const task = s.engine.state().tasks[accepted.body.taskId]!;
  assert.deepEqual([task.status, task.type, task.execution], ['completed', 'close', 'taker'], task.error ?? '');
  const creates = s.fake.creates;

  for (const mutated of [
    { planId: closePlan.planId, requestId: 'http-close-taker-01', confirmLive: true, maxNetCostUsd: closePlan.taker.maxNetCostUsd + 5 },
    { ...closeBody, maxNetCostUsd: closePlan.taker.maxNetCostUsd + 10 },
  ]) {
    const conflict = await post(write, mutated);
    assert.deepEqual([conflict.status, conflict.body.code], [409, 'request_reused']);
  }
  const replay = await post(write, closeBody);
  assert.deepEqual([replay.status, replay.body.taskId], [200, accepted.body.taskId]);
  assert.equal(s.fake.creates, creates);
});

test('对手价平仓入口：带永续的 M50 对手价平仓只平期权腿并保留手动平永续提醒；无对手价估算的平仓计划拒绝 execution=taker', async t => {
  const s = await setup({ mode: 'trend_m50' });
  const notes: string[] = [];
  const store = openOptionsStore(join(mkdtempSync(join(tmpdir(), 'options-m50-close-')), 'options.sqlite'));
  const client = createOptionsClient({ credentials: CREDENTIALS, fetchImpl: async (url, init) => s.hooks.reply?.(new URL(url), init) ?? s.fake.fetch(url, init) });
  const engine = createOptionsEngine({
    client, market: s.market, store, uid: UID, now: s.now, notify: text => notes.push(text), log: () => undefined,
    sleep: () => new Promise(resolve => setTimeout(resolve, 2)), pollMs: 20, sampleMs: 40,
    settings: { maxRiskUsd: 50_000, maxMarginUsd: 50_000, legQty: '1', strategyMode: 'trend_m50', orderTimeoutMs: 600, estimates: DEFAULT_ESTIMATES },
  });
  t.after(() => { try { store.close(); } catch { /* closed */ } s.dispose(); });
  await engine.trendTick();

  const openPlan = await engine.createPlan({ operation: 'open', hedgeRatioPct: 50 });
  const openStarted = await engine.startTask({ planId: openPlan.planId, requestId: 'm50-close-taker-open', confirmLive: true, execution: 'taker' });
  await finished(engine, openStarted.taskId);
  assert.equal(s.fake.perpCreates.length, 1);

  // When buy-back ask1 rounds to tick on passive bid (3 -> 5) but floors to null on toTick(3, 5, 'down'), plan.taker is absent -> execution=taker refused.
  const leg = openPlan.legs[0]!;
  s.hooks.reply = (url) => {
    if (url.pathname !== '/v5/market/tickers' || url.searchParams.get('category') !== 'option') return undefined;
    const rows = s.fake.rows().map(row => {
      const q = s.fake.quote(row.symbol as string);
      return q.symbol === leg.symbol ? { ...q, bid1Price: '3', ask1Price: '3', markPrice: '3' } : q;
    });
    return new Response(JSON.stringify({ retCode: 0, retMsg: 'OK', result: { category: 'option', list: rows, nextPageCursor: '' } }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const noTakerClose = await engine.createPlan({ operation: 'close' });
  assert.equal(noTakerClose.taker, undefined);
  await assert.rejects(engine.startTask({ planId: noTakerClose.planId, requestId: 'm50-close-no-taker', confirmLive: true, execution: 'taker' }), refused('execution', /不支持对手价立即成交/));

  // Restore normal book -> close with taker IOC closes only option leg with reduceOnly=true, leaves perp untouched and notifies heldHedgeNote.
  s.hooks.reply = undefined;
  const closePlan = await engine.createPlan({ operation: 'close' });
  assert.ok(closePlan.taker);
  assert.equal(closePlan.taker.estimatedMarginUsd, undefined, '平仓对手价不附带开仓保证金口径');
  assert.equal(closePlan.taker.maxLossUsd, undefined);
  assert.equal(closePlan.taker.unboundedLoss, undefined);
  assert.equal(closePlan.taker.riskRefusal, undefined);
  const closeStarted = await engine.startTask({ planId: closePlan.planId, requestId: 'm50-close-taker-ok', confirmLive: true, execution: 'taker' });
  await finished(engine, closeStarted.taskId);
  const closed = engine.state().tasks[closeStarted.taskId]!;
  assert.equal(closed.status, 'completed', closed.error ?? '');
  assert.equal(s.fake.perpCreates.length, 1, '平仓对手价不额外下永续单');
  const closeCreate = optionCreates(s).at(-1)!;
  assert.deepEqual([closeCreate.body!.side, closeCreate.body!.timeInForce, closeCreate.body!.reduceOnly], ['Buy', 'IOC', true]);
  assert.ok(notes.some(note => note.includes(closed.id) && note.includes('永续不会自动平仓')));
});

test('#160 对手价风险预估：铁鹰（常规与组合保证金）预览口径与 maximumLoss / takerPreflight 严格一致，超限时给出相同拒绝原因', async t => {
  const s = await setup({ mode: 'iron_condor' });
  t.after(() => s.dispose());
  const probe = await s.engine.createPlan({ operation: 'open' });
  const rowsBySym = new Map(s.market.snapshot()!.rows.map(row => [row.symbol, row]));
  const context = { ...DEFAULT_ESTIMATES, index: s.fake.index };
  const passiveRiskLegs: Record<string, RiskLeg> = Object.fromEntries(probe.legs.map(leg => {
    const row = rowsBySym.get(leg.symbol)!;
    return [leg.symbol, { side: leg.side, optionType: leg.optionType, strike: leg.strike, qty: Number(leg.qty), expiry: row.expiry, mark: row.mark, priceBound: leg.side === 'Buy' ? row.bid : row.ask }];
  }));
  const takerRiskLegs: Record<string, RiskLeg> = Object.fromEntries(probe.legs.map(leg => {
    const base = passiveRiskLegs[leg.symbol]!;
    const far = farSide(s, leg);
    return [leg.symbol, { ...base, priceBound: leg.side === 'Buy' ? Math.max(far, base.priceBound) : Math.min(far, base.priceBound) }];
  }));
  const expectedPassiveLoss = maximumLoss(passiveRiskLegs);
  const expectedTakerLoss = maximumLoss(takerRiskLegs);
  assert.equal(probe.maxLossUsd, expectedPassiveLoss);
  assert.equal(probe.taker!.maxLossUsd, expectedTakerLoss);
  assert.equal(probe.taker!.unboundedLoss, false);
  assert.equal(probe.taker!.riskRefusal, null);
  assert.ok(expectedTakerLoss > expectedPassiveLoss);
  const expectedRegularMargin = Object.values(takerRiskLegs).reduce((sum, leg) => {
    if (leg.side === 'Buy') {
      const fee = Math.min(context.feeRate * context.index, context.feeCapPct * leg.priceBound) * leg.qty;
      return sum + leg.priceBound * leg.qty + fee;
    }
    return sum + shortOrderMargin(leg, context, leg.priceBound);
  }, 0);
  assert.ok(Math.abs(probe.taker!.estimatedMarginUsd! - expectedRegularMargin) < 1e-9);

  // Portfolio margin mode: taker margin equals taker maxLoss * (1 + marginBufferPct).
  const pmEngine = s.engineWith({ estimates: { ...DEFAULT_ESTIMATES, marginMode: 'PORTFOLIO_MARGIN' } });
  const pmPlan = await pmEngine.createPlan({ operation: 'open' });
  assert.equal(pmPlan.taker!.maxLossUsd, expectedTakerLoss);
  assert.ok(Math.abs(pmPlan.taker!.estimatedMarginUsd! - expectedTakerLoss * (1 + DEFAULT_ESTIMATES.marginBufferPct)) < 1e-9);

  // Portfolio margin with 0 buffer: mark-based maxLoss & margin (both expectedTakerLoss - 40) pass validateRisk, while taker maxLoss breaches cap -> riskRefusal matches takerPreflight.
  const cap = expectedTakerLoss - 10;
  const tight = s.engineWith({ maxRiskUsd: cap, estimates: { ...DEFAULT_ESTIMATES, marginMode: 'PORTFOLIO_MARGIN', marginBufferPct: 0 } });
  const tightPlan = await tight.createPlan({ operation: 'open' });
  assert.equal(tightPlan.taker!.maxLossUsd, expectedTakerLoss);
  assert.equal(tightPlan.taker!.riskRefusal, `执行价使组合最大亏损 ${expectedTakerLoss.toFixed(2)} 超过上限 ${cap}`);
  await assert.rejects(
    tight.startTask({ planId: tightPlan.planId, requestId: 'ic-taker-risk-01', confirmLive: true, execution: 'taker', minNetIncomeUsd: tightPlan.taker!.estimatedNetUsd - 500 }),
    error => error instanceof ContractError && error.code === 'taker_limit' && error.message === `按当前对手价：${tightPlan.taker!.riskRefusal}，未下单`,
  );
  nothingSent(s, tight);
});

test('#160 对手价风险预估：自定义组合覆盖裸卖无界、跨期覆盖超限与跨期裸卖 Put（不误拦 maxRiskUsd），预览与 takerPreflight 一致', async t => {
  const s = await setup();
  t.after(() => s.dispose());
  const FAR_CALL = symbolOf(104_000, 'C', '22NOV26');
  const NEAR_PUT = symbolOf(98_000, 'P', '15NOV26');
  const FAR_PUT = symbolOf(96_000, 'P', '22NOV26');
  const rowsBySym = new Map(s.market.snapshot()!.rows.map(row => [row.symbol, row]));
  const context = { ...DEFAULT_ESTIMATES, index: s.fake.index };

  // 1) Naked short Call (manual_custom): unboundedLoss=true, maxLossUsd=null, margin refusal matches takerPreflight.
  const nakedLegs = [{ symbol: SHORT_CALL, side: 'Sell' as const, qty: '1' }];
  const nakedProbe = await s.engine.createPlan({ operation: 'open', mode: 'manual_custom', customLegs: nakedLegs });
  assert.equal(nakedProbe.unboundedLoss, true);
  assert.equal(nakedProbe.maxLossUsd, null);
  assert.equal(nakedProbe.taker!.unboundedLoss, true);
  assert.equal(nakedProbe.taker!.maxLossUsd, null);
  assert.equal(nakedProbe.taker!.riskRefusal, null);
  assert.ok(nakedProbe.taker!.estimatedMarginUsd! > nakedProbe.estimatedMarginUsd);
  const tightNakedMargin = Math.floor((nakedProbe.estimatedMarginUsd + nakedProbe.taker!.estimatedMarginUsd!) / 2);
  const tightNakedEngine = s.engineWith({ maxMarginUsd: tightNakedMargin, maxRiskUsd: 50_000 });
  const nakedPlan = await tightNakedEngine.createPlan({ operation: 'open', mode: 'manual_custom', customLegs: nakedLegs });
  assert.equal(nakedPlan.taker!.unboundedLoss, true);
  assert.equal(nakedPlan.taker!.maxLossUsd, null);
  assert.match(nakedPlan.taker!.riskRefusal ?? '', /^执行价使组合保证金 [\d.]+ 超过预算 [\d.]+$/);
  await assert.rejects(
    tightNakedEngine.startTask({ planId: nakedPlan.planId, requestId: 'naked-taker-01', confirmLive: true, execution: 'taker', minNetIncomeUsd: nakedPlan.taker!.estimatedNetUsd - 500 }),
    error => error instanceof ContractError && error.code === 'taker_limit' && error.message === `按当前对手价：${nakedPlan.taker!.riskRefusal}，未下单`,
  );
  nothingSent(s, tightNakedEngine);

  // 2) Cross-expiry calendar_covered (Sell near Call + Buy far Call): crossExpiry=true, unboundedLoss=false, taker maxLoss matches reserveCustomRisk & takerPreflight.
  const calLegs = [{ symbol: SHORT_CALL, side: 'Sell' as const, qty: '1' }, { symbol: FAR_CALL, side: 'Buy' as const, qty: '1' }];
  const calProbe = await s.engine.createPlan({ operation: 'open', mode: 'ai_custom', proposalId: '1010101010101010', customLegs: calLegs, customLimits: { maxRiskUsd: 50_000, maxMarginUsd: 50_000, allowNakedShort: false } });
  assert.equal(calProbe.crossExpiry, true);
  assert.equal(calProbe.riskType, 'calendar_covered');
  assert.equal(calProbe.taker!.unboundedLoss, false);
  const expectedCal = reserveCustomRisk(Object.fromEntries(calProbe.legs.map(leg => {
    const row = rowsBySym.get(leg.symbol)!;
    const far = farSide(s, leg);
    const passive = leg.referencePrice;
    return [leg.symbol, { side: leg.side, optionType: leg.optionType, strike: leg.strike, qty: Number(leg.qty), expiry: row.expiry, mark: row.mark, priceBound: far, priceFloor: Math.min(far, passive), priceCeiling: Math.max(far, passive) }];
  })), context);
  assert.ok(Math.abs(calProbe.taker!.estimatedMarginUsd! - expectedCal.marginUsd) < 1e-9);
  assert.ok(Math.abs(calProbe.taker!.maxLossUsd! - expectedCal.lossUsd!) < 1e-9);
  assert.ok(calProbe.taker!.maxLossUsd! > calProbe.maxLossUsd!);
  const calRiskCap = Math.floor((calProbe.maxLossUsd! + calProbe.taker!.maxLossUsd!) / 2);
  const calTightPlan = await s.engine.createPlan({ operation: 'open', mode: 'ai_custom', proposalId: '2020202020202020', customLegs: calLegs, customLimits: { maxRiskUsd: calRiskCap, maxMarginUsd: 50_000, allowNakedShort: false } });
  assert.equal(calTightPlan.taker!.riskRefusal, `执行价使组合最大亏损 ${expectedCal.lossUsd!.toFixed(2)} 超过上限 ${calRiskCap}`);
  await assert.rejects(
    s.engine.startTask({ planId: calTightPlan.planId, requestId: 'cal-taker-01', confirmLive: true, execution: 'taker', minNetIncomeUsd: calTightPlan.taker!.estimatedNetUsd - 500 }),
    error => error instanceof ContractError && error.code === 'taker_limit' && error.message === `按当前对手价：${calTightPlan.taker!.riskRefusal}，未下单`,
  );
  nothingSent(s);

  // 3) Cross-expiry naked short Put (Buy near Put + Sell far Put): riskType='naked_short', unboundedLoss=false, finite maxLossUsd, NOT blocked by maxRiskUsd (only maxMarginUsd).
  const revPutLegs = [{ symbol: NEAR_PUT, side: 'Buy' as const, qty: '0.1' }, { symbol: FAR_PUT, side: 'Sell' as const, qty: '0.1' }];
  const revPutPlan = await s.engine.createPlan({ operation: 'open', mode: 'ai_custom', proposalId: '3030303030303030', customLegs: revPutLegs, customLimits: { maxRiskUsd: 500, maxMarginUsd: 50_000, allowNakedShort: true } });
  assert.equal(revPutPlan.riskType, 'naked_short');
  assert.equal(revPutPlan.taker!.unboundedLoss, false);
  assert.ok(typeof revPutPlan.taker!.maxLossUsd === 'number' && revPutPlan.taker!.maxLossUsd > 500);
  assert.equal(revPutPlan.taker!.riskRefusal, null, '含裸卖腿按保证金上限拦截，不按 maxRiskUsd 拦截');
  const started = await s.engine.startTask({ planId: revPutPlan.planId, requestId: 'rev-put-taker-01', confirmLive: true, execution: 'taker', minNetIncomeUsd: revPutPlan.taker!.estimatedNetUsd - 500 });
  await finished(s.engine, started.taskId);
  assert.equal(s.engine.state().tasks[started.taskId]!.status, 'completed', s.engine.state().tasks[started.taskId]!.error ?? '');
});

test('#160 对手价风险预估：M50 卖 Put（含独立 BTC 永续）与卖 Call（亏损无上限）预览与 reserveShortMargin / takerPreflight 严格一致', async t => {
  // 1) M50 Sell Put + 50% BTC perpetual hedge
  const sPut = await setup({ mode: 'trend_m50' });
  t.after(() => sPut.dispose());
  const probe = await sPut.engine.createPlan({ operation: 'open', hedgeRatioPct: 50 });
  const leg = probe.legs[0]!;
  assert.equal(leg.optionType, 'Put');
  assert.ok(probe.hedge && probe.hedge.orderQty === '0.5');
  assert.equal(probe.unboundedLoss, false);
  assert.equal(probe.maxLossUsd, leg.strike * Number(leg.qty) - leg.referencePrice * Number(leg.qty));
  const farPrice = farSide(sPut, leg);
  assert.equal(probe.taker!.unboundedLoss, false);
  assert.equal(probe.taker!.maxLossUsd, leg.strike * Number(leg.qty) - farPrice * Number(leg.qty));
  assert.ok(probe.taker!.maxLossUsd! > probe.maxLossUsd!);
  const row = sPut.market.snapshot()!.rows.find(item => item.symbol === leg.symbol)!;
  const expectedMargin = reserveShortMargin({
    [leg.symbol]: { side: 'Sell', optionType: 'Put', strike: leg.strike, qty: Number(leg.qty), expiry: leg.expiry, mark: row.mark, priceBound: farPrice, priceFloor: Math.min(farPrice, row.ask), priceCeiling: Math.max(farPrice, row.ask) },
  }, { ...DEFAULT_ESTIMATES, index: sPut.fake.index }, 'trend_m50').total;
  assert.ok(Math.abs(probe.taker!.estimatedMarginUsd! - expectedMargin) < 1e-9);
  assert.equal(probe.taker!.riskRefusal, null);

  // Tight maxMarginUsd between passive and taker margin -> riskRefusal matches takerPreflight, perp stays unplaced.
  const tightCap = Math.floor((probe.estimatedMarginUsd + expectedMargin) / 2);
  const tightPut = sPut.engineWith({ maxMarginUsd: tightCap });
  await tightPut.trendTick();
  const tightPlan = await tightPut.createPlan({ operation: 'open', hedgeRatioPct: 50 });
  assert.equal(tightPlan.taker!.riskRefusal, `执行价使卖腿保证金 ${expectedMargin.toFixed(2)} 超过预算 ${tightCap}`);
  await assert.rejects(
    tightPut.startTask({ planId: tightPlan.planId, requestId: 'm50-taker-margin-01', confirmLive: true, execution: 'taker', minNetIncomeUsd: tightPlan.taker!.estimatedNetUsd - 500 }),
    error => error instanceof ContractError && error.code === 'taker_limit' && error.message === `按当前对手价：${tightPlan.taker!.riskRefusal}，未下单`,
  );
  nothingSent(sPut, tightPut);

  // 2) M50 Sell Call (index <= MA50): unboundedLoss=true, maxLossUsd=null on both passive and taker.
  const sCall = await setup({ mode: 'trend_m50' });
  t.after(() => sCall.dispose());
  sCall.fake.dailyClose = 110_000; // MA50 > index (100k) -> Sell Call
  const callEngine = sCall.engineWith({});
  await callEngine.trendTick();
  const callPlan = await callEngine.createPlan({ operation: 'open' });
  assert.equal(callPlan.legs[0]!.optionType, 'Call');
  assert.equal(callPlan.unboundedLoss, true);
  assert.equal(callPlan.maxLossUsd, null);
  assert.equal(callPlan.taker!.unboundedLoss, true);
  assert.equal(callPlan.taker!.maxLossUsd, null);
  assert.ok(callPlan.taker!.estimatedMarginUsd! > callPlan.estimatedMarginUsd);
  assert.equal(callPlan.taker!.riskRefusal, null);
});

test('#160 P2-1 并发退化快照：带永续开仓 planHedge 期间行情刷新出 mark<=0 时，takerEstimate 转为 409 ContractError 而非 500', async t => {
  const s = await setup({ mode: 'trend_m50' });
  t.after(() => s.dispose());
  const legSymbol = s.engine.previewView(null, 'trend_m50').preview.legs[0]!.symbol;
  let corruptNextOptionTickers = false;
  let injectedRefresh: Promise<unknown> | null = null;
  s.hooks.reply = (url, init) => {
    if (url.pathname === '/v5/market/tickers' && url.searchParams.get('category') === 'option' && corruptNextOptionTickers) {
      const rows = s.fake.rows().map(row => {
        const q = s.fake.quote(row.symbol as string);
        return q.symbol === legSymbol ? { ...q, markPrice: '0' } : q;
      });
      return new Response(JSON.stringify({ retCode: 0, retMsg: 'OK', result: { category: 'option', list: rows, nextPageCursor: '' } }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    // During planHedge's linear position read (after createPlan's own market.refresh), simulate a concurrent background market.refresh() delivering markPrice=0.
    if (url.pathname === '/v5/position/list' && url.searchParams.get('category') === 'linear' && !injectedRefresh) {
      corruptNextOptionTickers = true;
      injectedRefresh = s.market.refresh();
      return injectedRefresh.then(() => s.fake.fetch(url.toString(), init));
    }
    return undefined;
  };
  await assert.rejects(
    s.engine.createPlan({ operation: 'open', hedgeRatioPct: 50 }),
    error => error instanceof ContractError && error.status === 409 && error.code === 'margin',
  );
});
});
