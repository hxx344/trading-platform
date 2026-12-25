// The options page's conversions (web/src/options-form.ts): the bodies it sends pass the server's own checks
// (optionsViews), and the payoff, chain rows and task summaries read the way the workbench Greeks page shows them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ContractError } from '../src/contracts.ts';
import { createOptionsClient } from '../src/options/client.ts';
import { createOptionsEngine, type OptionsEngine, type TaskStatus } from '../src/options/engine.ts';
import { createOptionMarket } from '../src/options/market.ts';
import { openOptionsStore } from '../src/options/store.ts';
import { DEFAULT_ESTIMATES } from '../src/options/strategy.ts';
import { optionsViews } from '../src/service/options.ts';
import { FRIDAY, FakeOptions, UID, symbolOf } from './options-fake.ts';
import { autoOpenConfirm, chainLegSummary, chainLines, chainStrikeRefs, defaultMarketExpiry, fallbackStrategyExpiry, formatAllowanceNumber, formatDte, formatExpiryOption, formatPlanFloor, hedgePlanLines, hedgeTaskLine, isOptionsMarketStale, isOptionsReadStale, isRfqExecutionPending, marketPath, normalizeTrackedGroups, OPTIONS_QUOTE_STALE_MS, optionsReadProblem, parseHedgeRatio, legWord, m50Summary, planBaseNet, planPctAvailable, planPctBase, resolvePlanAllowance, rfqEstimatedServerNow, rfqStrategyLabel, resolveChainRequestExpiry, resolveViewingExpiry, stickyStrategyExpiry, strategyLegsText, strategyName, quoteFingerprint, quoteSecondsLeft, rfqCreateBody, rfqCreateProblem, rfqExecuteBody, rfqOpen, coverageLine, expiryBound, groupLabel, markedRows, performanceStatus, plotRows, plotTick, utcMinute, selectedSeries, orderState, parseQuantity, payoffCurve, planBody, scheduleTime, startBody, startRefused, takerAvailable, takerNetDiffText, planFigures, planLimit, taskSummary, validateFetchedExpiryRows } from '../web/src/options/options-form.ts';
import type { ChainRow, Execution, OrderRow, PerformanceGroup, PerformanceView, Plan, PreviewLeg, RfqQuote, Task } from '../web/src/options/options-types.ts';

const PLAN: Plan = {
  planId: 'a'.repeat(32), operation: 'open', mode: 'iron_condor', createdAt: 0, expiresAt: 30_000, legs: [], estimatedGrossUsd: 100, estimatedFeeUsd: 2,
  estimatedNetUsd: 98, estimatedMarginUsd: 500, unboundedLoss: false, minNetIncomeUsd: 98, maxNetCostUsd: null,
};

function captured() {
  const calls: unknown[] = [];
  const engine = { createPlan: async (request: unknown) => { calls.push(request); return {}; }, startTask: async (request: unknown) => { calls.push(request); return {}; } } as unknown as OptionsEngine;
  return { calls, views: optionsViews(engine) };
}

test('期权页面表单：数量只收正数（最多 8 位小数），计划与启动请求体通过服务端校验，净价限制按开仓 / 平仓换字段', async () => {
  assert.equal(parseQuantity(' 0.25 '), '0.25');
  assert.equal(parseQuantity('01'), '1');
  for (const bad of ['0', '-1', '1e2', '0.123456789', 'abc', '']) assert.equal(parseQuantity(bad), null);
  const { calls, views } = captured();
  await views.plan(planBody('open', '0.5', 'short_strangle'));
  await views.plan(planBody('close', '0.5', 'iron_condor'));
  await views.plan(planBody('close', '0.5', 'iron_condor', null, 'group0001'));
  assert.deepEqual(calls, [
    { operation: 'open', quantity: '0.5', mode: 'short_strangle' },
    { operation: 'close' },
    { operation: 'close', groupId: 'group0001' },
  ]);
  assert.equal(normalizeTrackedGroups(null).length, 0);
  assert.equal(normalizeTrackedGroups({ tracked: { groupId: 'legacy01', mode: 'ai_custom', legs: [{ symbol: 'BTC-15NOV26-100000-C', side: 'Buy', size: '0.1' }] } }).length, 1);

  const kept = startBody(PLAN, 'req-0000-0001', '');
  assert.ok('body' in kept && kept.body.minNetIncomeUsd === 98 && !('maxNetCostUsd' in kept.body));
  await views.start(kept.body);
  const typed = startBody(PLAN, 'req-0000-0002', ' 7.5 ', 'usd');
  assert.ok('body' in typed && typed.body.minNetIncomeUsd === 90.5);
  await views.start(typed.body);
  const openPct = startBody(PLAN, 'req-0000-0002b', '10', 'pct');
  assert.ok('body' in openPct && openPct.body.minNetIncomeUsd === 88.2);
  await views.start(openPct.body);

  // Close with net income (+23.32 USD): allowance reduces min net income and can cross into net cost without user typing negatives.
  const creditClose: Plan = { ...PLAN, operation: 'close', estimatedGrossUsd: 25, estimatedFeeUsd: 1.68, estimatedNetUsd: 23.32, minNetIncomeUsd: null, maxNetCostUsd: -23.32 };
  const closeZero = startBody(creditClose, 'req-0000-0003a', '0', 'usd');
  assert.ok('body' in closeZero && closeZero.body.maxNetCostUsd === -23.32 && !('minNetIncomeUsd' in closeZero.body));
  await views.start(closeZero.body);
  const closeSlip = startBody(creditClose, 'req-0000-0003b', '5', 'usd');
  assert.ok('body' in closeSlip && closeSlip.body.maxNetCostUsd === -18.32);
  await views.start(closeSlip.body);
  const closeCross = startBody(creditClose, 'req-0000-0003c', '30', 'usd');
  assert.ok('body' in closeCross && closeCross.body.maxNetCostUsd === 6.68);
  await views.start(closeCross.body);
  const closePct = startBody(creditClose, 'req-0000-0003d', '10', 'pct');
  assert.ok('body' in closePct && closePct.body.maxNetCostUsd === -20.988);
  await views.start(closePct.body);

  // Close with net cost (-40 USD): allowance increases accepted maxNetCostUsd.
  const debitClose: Plan = { ...PLAN, operation: 'close', estimatedNetUsd: -40, minNetIncomeUsd: null, maxNetCostUsd: 40 };
  const closeDebit = startBody(debitClose, 'req-0000-0003e', '5', 'usd');
  assert.ok('body' in closeDebit && closeDebit.body.maxNetCostUsd === 45);
  await views.start(closeDebit.body);
  const closeDebitPct = startBody(debitClose, 'req-0000-0003f', '5', 'pct');
  assert.ok('body' in closeDebitPct && closeDebitPct.body.maxNetCostUsd === 42);
  await views.start(closeDebitPct.body);
  assert.equal(calls.length, 12);

  for (const bad of ['-1', '−5', 'abc', '1e3', '99999999', '--1', '.5', '5.']) {
    assert.ok('error' in startBody(PLAN, 'req-0000-0004', bad, 'usd'), `USD 模式应拒绝 ${bad}`);
  }
  for (const bad of ['-1', '−2', '100.01', '150', 'abc', '1e2']) {
    assert.ok('error' in startBody(PLAN, 'req-0000-0005', bad, 'pct'), `% 模式应拒绝 ${bad}`);
  }
});

test('期权页面表单：允许让步纯函数处理 IEEE-754 边界、零净额禁用 %、底线文案与上下限拦截', () => {
  const creditClose: Plan = { ...PLAN, operation: 'close', estimatedGrossUsd: 25, estimatedFeeUsd: 1.68, estimatedNetUsd: 23.32, minNetIncomeUsd: null, maxNetCostUsd: -23.32 };
  assert.equal(planBaseNet(creditClose), 23.32);
  assert.equal(planPctBase(creditClose), 23.32);
  assert.equal(planPctAvailable(creditClose), true);

  // 23.32 - 0.03 = 23.289999999999999 in IEEE-754; must resolve cleanly to 23.29 rather than 23.2899.
  const ieee = resolvePlanAllowance(creditClose, '0.03', 'usd');
  assert.equal(ieee.ok, true);
  if (ieee.ok) {
    assert.equal(ieee.resultingNetUsd, 23.29);
    assert.equal(ieee.limitValue, -23.29);
  }

  // Exact breakeven floor: 23.32 - 23.32 = 0 (never -0).
  const exactZero = resolvePlanAllowance(creditClose, '23.32', 'usd');
  assert.equal(exactZero.ok, true);
  if (exactZero.ok) {
    assert.equal(Object.is(exactZero.resultingNetUsd, 0), true);
    assert.equal(Object.is(exactZero.limitValue, 0), true);
    const floor = formatPlanFloor(exactZero);
    assert.equal(floor.headline, '不低于 0 USD（不接受净支出）');
    assert.equal(floor.tone, 'neutral');
  }

  // Crossing from net income to net cost renders natural wording without negative sign.
  const flipped = resolvePlanAllowance(creditClose, '30', 'usd');
  assert.equal(flipped.ok, true);
  if (flipped.ok) {
    const floor = formatPlanFloor(flipped);
    assert.equal(floor.headline, '最多净支出 6.68 USD');
    assert.equal(floor.tone, 'loss');
    assert.match(floor.detail, /预估 \+23\.32 USD 最多让步 30 USD/);
  }

  // Percentage mode renders transparent base & converted USD allowance.
  const pct = resolvePlanAllowance(creditClose, '10', 'pct');
  assert.equal(pct.ok, true);
  if (pct.ok) {
    assert.equal(pct.resultingNetUsd, 20.988);
    assert.equal(pct.limitValue, -20.988);
    const floor = formatPlanFloor(pct);
    assert.equal(floor.headline, '最低净收入 +20.988 USD');
    assert.equal(floor.tone, 'profit');
    assert.match(floor.detail, /23\.32 USD × 10% = 让步 2\.332 USD/);
  }

  // Tiny positive allowance (< 0.0001) never displays misleading "让步 0 USD".
  const tiny = resolvePlanAllowance(creditClose, '0.00001', 'usd');
  assert.equal(tiny.ok, true);
  if (tiny.ok) {
    assert.equal(tiny.resultingNetUsd, 23.3199);
    assert.match(formatPlanFloor(tiny).detail, /< 0\.0001 USD/);
  }
  assert.equal(formatAllowanceNumber(-0), '0');

  // Zero-net and sub-0.0001 floating dust plans disable % mode but still allow USD mode.
  for (const zeroPlan of [
    { ...PLAN, estimatedNetUsd: 0, minNetIncomeUsd: 0 },
    { ...PLAN, estimatedNetUsd: 1e-13, minNetIncomeUsd: 1e-13 },
  ]) {
    assert.equal(planPctAvailable(zeroPlan), false);
    const pctDenied = resolvePlanAllowance(zeroPlan, '5', 'pct');
    assert.equal(pctDenied.ok, false);
    if (!pctDenied.ok) assert.match(pctDenied.error, /预估净额为 0/);
    const usdOk = resolvePlanAllowance(zeroPlan, '5', 'usd');
    assert.equal(usdOk.ok, true);
    if (usdOk.ok) assert.equal(usdOk.limitValue, -5);
  }

  // Explicit error messages for negatives, >100%, resulting floor > 10M, and NaN plan net.
  const neg = resolvePlanAllowance(PLAN, '-5', 'usd');
  assert.equal(neg.ok, false);
  if (!neg.ok) assert.match(neg.error, /不能为负数/);
  const overPct = resolvePlanAllowance(PLAN, '101', 'pct');
  assert.equal(overPct.ok, false);
  if (!overPct.ok) assert.match(overPct.error, /100%/);
  const hugeDebit: Plan = { ...PLAN, estimatedNetUsd: -9_999_995, minNetIncomeUsd: -9_999_995 };
  const overflow = resolvePlanAllowance(hugeDebit, '10', 'usd');
  assert.equal(overflow.ok, false);
  if (!overflow.ok) assert.match(overflow.error, /10,000,000 USD/);
  const badPlan: Plan = { ...PLAN, estimatedNetUsd: Number.NaN, minNetIncomeUsd: null };
  assert.equal(resolvePlanAllowance(badPlan, '0', 'usd').ok, false);
});

test('期权页面表单：startBody 输出直连真实 createOptionsEngine / reserveNet（净支出开仓、净收入平仓与跨零翻号平仓）', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'options-allowance-e2e-'));
  let clock = FRIDAY;
  const now = () => clock;
  const fake = new FakeOptions(now);
  const client = createOptionsClient({ credentials: { apiKey: 'k', apiSecret: 's' }, fetchImpl: fake.fetch.bind(fake) });
  const market = createOptionMarket(client, { now });
  const store = openOptionsStore(join(dir, 'options.sqlite'));
  const engine = createOptionsEngine({
    client, market, store, uid: UID, now,
    sleep: () => new Promise(resolve => setTimeout(resolve, 2)), pollMs: 15, sampleMs: 40,
    log() {}, notify() {},
    settings: { maxRiskUsd: 50_000, maxMarginUsd: 50_000, legQty: '1', strategyMode: 'iron_condor', orderTimeoutMs: 600, estimates: DEFAULT_ESTIMATES },
  });
  t.after(async () => { await engine.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  const views = optionsViews(engine);
  const terminal: TaskStatus[] = ['completed', 'partial', 'stopped', 'failed', 'recovery_needed'];
  const waitTask = async (taskId: string) => {
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline) {
      const task = engine.state().tasks[taskId];
      if (task && terminal.includes(task.status)) return task;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error(`任务 ${taskId} 等待超时`);
  };

  await market.refresh();
  const put98 = symbolOf(98_000, 'P');

  // 1) Debit open (Buy 0.2 Put -> estimatedNetUsd < 0, minNetIncomeUsd < 0):
  //    adverse +50 shift worsens cost by 10 USD -> 5 USD allowance blocks, 15 USD allowance completes.
  const openPlanTight = await engine.createPlan({ operation: 'open', mode: 'manual_custom', customLegs: [{ symbol: put98, side: 'Buy', qty: '0.2' }] });
  assert.ok(openPlanTight.estimatedNetUsd < 0 && openPlanTight.minNetIncomeUsd! < 0, '单买腿开仓应为净支出');
  const tightOpenBody = startBody(openPlanTight, 'req-e2e-open-block', '5', 'usd');
  assert.ok('body' in tightOpenBody);
  fake.shifts.set(put98, 50);
  const tightOpenAccepted = await views.start(tightOpenBody.body) as { taskId: string };
  const tightOpenTask = await waitTask(tightOpenAccepted.taskId);
  assert.equal(tightOpenTask.netBlocked, true, '让步 5 USD 应拦下恶化 10 USD 的净支出开仓');
  assert.equal(tightOpenTask.status, 'failed');

  fake.shifts.clear();
  const openPlanWide = await engine.createPlan({ operation: 'open', mode: 'manual_custom', customLegs: [{ symbol: put98, side: 'Buy', qty: '0.2' }] });
  const wideOpenBody = startBody(openPlanWide, 'req-e2e-open-ok', '15', 'usd');
  assert.ok('body' in wideOpenBody);
  fake.shifts.set(put98, 50);
  const wideOpenAccepted = await views.start(wideOpenBody.body) as { taskId: string };
  const wideOpenTask = await waitTask(wideOpenAccepted.taskId);
  assert.equal(wideOpenTask.netBlocked, false, '让步 15 USD 应放行恶化 10 USD 的净支出开仓');
  assert.equal(wideOpenTask.status, 'completed');

  // 2) Credit close (Sell back 0.2 Put -> estimatedNetUsd > 0, maxNetCostUsd < 0):
  //    adverse -50 shift reduces proceeds by 10 USD -> 5 USD blocks, 10% allowance (> 10 USD) completes.
  fake.shifts.clear();
  const closePlanTight = await engine.createPlan({ operation: 'close', groupId: wideOpenAccepted.taskId });
  assert.ok(closePlanTight.estimatedNetUsd > 0 && closePlanTight.maxNetCostUsd! < 0, '平多腿应为净收入平仓');
  const tightCloseBody = startBody(closePlanTight, 'req-e2e-close-block', '5', 'usd');
  assert.ok('body' in tightCloseBody && Number(tightCloseBody.body.maxNetCostUsd) < 0);
  fake.shifts.set(put98, -50);
  const tightCloseAccepted = await views.start(tightCloseBody.body) as { taskId: string };
  const tightCloseTask = await waitTask(tightCloseAccepted.taskId);
  assert.equal(tightCloseTask.netBlocked, true, '让步 5 USD 应拦下少收 10 USD 的净收入平仓');
  assert.equal(tightCloseTask.status, 'failed');

  fake.shifts.clear();
  const closePlanPct = await engine.createPlan({ operation: 'close', groupId: wideOpenAccepted.taskId });
  const pctCloseBody = startBody(closePlanPct, 'req-e2e-close-pct', '10', 'pct');
  assert.ok('body' in pctCloseBody && Number(pctCloseBody.body.maxNetCostUsd) < 0);
  fake.shifts.set(put98, -50);
  const pctCloseAccepted = await views.start(pctCloseBody.body) as { taskId: string };
  const pctCloseTask = await waitTask(pctCloseAccepted.taskId);
  assert.equal(pctCloseTask.netBlocked, false, '10% 让步应放行少收 10 USD 的净收入平仓');
  assert.equal(pctCloseTask.status, 'completed');

  // 3) Cross-zero credit close (small net income flips to positive maxNetCostUsd under USD allowance):
  //    Buy 0.02 98k-P + Sell 0.02 96k-P -> closing yields small net income, adverse shift flips actual close into net cost.
  fake.shifts.clear();
  const put96 = symbolOf(96_000, 'P');
  const spreadOpenPlan = await engine.createPlan({
    operation: 'open',
    mode: 'manual_custom',
    customLegs: [
      { symbol: put98, side: 'Buy', qty: '0.02' },
      { symbol: put96, side: 'Sell', qty: '0.02' },
    ],
  });
  const spreadOpenBody = startBody(spreadOpenPlan, 'req-e2e-spread-open', '0', 'usd');
  assert.ok('body' in spreadOpenBody);
  const spreadOpenAccepted = await views.start(spreadOpenBody.body) as { taskId: string };
  const spreadOpenTask = await waitTask(spreadOpenAccepted.taskId);
  assert.equal(spreadOpenTask.status, 'completed');

  const crossClosePlan = await engine.createPlan({ operation: 'close', groupId: spreadOpenAccepted.taskId });
  assert.ok(crossClosePlan.estimatedNetUsd > 0 && crossClosePlan.maxNetCostUsd! < 0, '价差平仓应为小额净收入');
  const crossAllowanceUsd = Math.ceil(crossClosePlan.estimatedNetUsd) + 15;
  const crossCloseBody = startBody(crossClosePlan, 'req-e2e-cross-close', String(crossAllowanceUsd), 'usd');
  assert.ok('body' in crossCloseBody && Number(crossCloseBody.body.maxNetCostUsd) > 0, '跨零让步应换算出正数 maxNetCostUsd');
  // Adverse move on both legs turns close into net cost (still within crossAllowanceUsd): engine reserveNet must accept & fill.
  fake.shifts.set(put96, 200); // Buy-back costs +4 USD more
  fake.shifts.set(put98, -200); // Sell receives 4 USD less -> total 8 USD worse
  const crossCloseAccepted = await views.start(crossCloseBody.body) as { taskId: string };
  const crossCloseTask = await waitTask(crossCloseAccepted.taskId);
  assert.equal(crossCloseTask.netBlocked, false, '跨零翻号后的正数 maxNetCostUsd 应被真实 reserveNet 正确放行');
  assert.equal(crossCloseTask.status, 'completed');
});

test('期权页面表单：开仓与平仓带对手价估算时均可勾选对手价，数字、允许让步与请求体切换为对手价口径并兼容真实引擎', async t => {
  const farOpen = { prices: { A: 110, B: 40 }, estimatedGrossUsd: 70, estimatedFeeUsd: 3, estimatedNetUsd: 67, minNetIncomeUsd: 66.99996, maxNetCostUsd: null, thin: ['B'] };
  const plan: Plan = { ...PLAN, taker: farOpen };
  assert.equal(takerAvailable(PLAN), false);
  assert.equal(takerAvailable(plan), true);
  assert.equal(planLimit(plan), 98);
  assert.equal(planLimit(plan, true), 66.99996);
  assert.equal(planLimit(PLAN, true), 98);
  assert.equal(planBaseNet(plan, true), 66.99996);
  const passive = planFigures(plan, false), taker = planFigures(plan, true);
  assert.deepEqual([passive.price('A', 120), passive.grossUsd, passive.feeUsd, passive.netUsd], [120, 100, 2, 98]);
  assert.deepEqual([taker.price('A', 120), taker.price('C', 9), taker.grossUsd, taker.feeUsd, taker.netUsd], [110, 9, 70, 3, 67]);
  assert.deepEqual(planFigures(PLAN, true).netUsd, 98);

  // Closing plan with taker estimate (credit close & debit close & legacy fallback without maxNetCostUsd).
  const farCloseCredit = { prices: { A: 290, B: 1140 }, estimatedGrossUsd: 22.4, estimatedFeeUsd: 1.68, estimatedNetUsd: 20.72, minNetIncomeUsd: null, maxNetCostUsd: -20.72, thin: [] };
  const closeCreditPlan: Plan = {
    ...PLAN, operation: 'close', estimatedGrossUsd: 25, estimatedFeeUsd: 1.68, estimatedNetUsd: 23.32,
    minNetIncomeUsd: null, maxNetCostUsd: -23.32, taker: farCloseCredit,
  };
  assert.equal(takerAvailable({ ...closeCreditPlan, taker: undefined }), false);
  assert.equal(takerAvailable(closeCreditPlan), true);
  assert.equal(planLimit(closeCreditPlan, false), -23.32);
  assert.equal(planLimit(closeCreditPlan, true), -20.72);
  assert.equal(planBaseNet(closeCreditPlan, true), 20.72);
  assert.equal(planLimit({ ...closeCreditPlan, taker: { ...farCloseCredit, maxNetCostUsd: undefined } }, true), -20.72, '缺 maxNetCostUsd 时按 -estimatedNetUsd 兜底');

  const closeTakerZero = startBody(closeCreditPlan, 'req-close-taker-0', '0', 'usd', true);
  assert.ok('body' in closeTakerZero);
  assert.deepEqual(closeTakerZero.body, { planId: closeCreditPlan.planId, requestId: 'req-close-taker-0', confirmLive: true, execution: 'taker', maxNetCostUsd: -20.72 });
  const closeTakerPct = startBody(closeCreditPlan, 'req-close-taker-pct', '5', 'pct', true);
  assert.ok('body' in closeTakerPct && closeTakerPct.body.execution === 'taker' && closeTakerPct.body.maxNetCostUsd === -19.684);
  const closeTakerCross = startBody(closeCreditPlan, 'req-close-taker-cross', '25', 'usd', true);
  assert.ok('body' in closeTakerCross && closeTakerCross.body.execution === 'taker' && closeTakerCross.body.maxNetCostUsd === 4.28);
  const closePassive = startBody(closeCreditPlan, 'req-close-passive', '0', 'usd', false);
  assert.ok('body' in closePassive && !('execution' in closePassive.body) && closePassive.body.maxNetCostUsd === -23.32);

  // Zero-net taker close disables % allowance cleanly.
  const zeroCloseTaker: Plan = { ...closeCreditPlan, taker: { ...farCloseCredit, estimatedNetUsd: 0, maxNetCostUsd: 0 } };
  assert.equal(planPctAvailable(zeroCloseTaker, true), false);
  assert.equal(resolvePlanAllowance(zeroCloseTaker, '1', 'pct', true).ok, false);

  const { calls, views } = captured();
  const chosen = startBody(plan, 'req-0000-0011', '0', 'usd', true);
  assert.ok('body' in chosen);
  assert.deepEqual(chosen.body, { planId: plan.planId, requestId: 'req-0000-0011', confirmLive: true, execution: 'taker', minNetIncomeUsd: 66.9999 });
  await views.start(chosen.body);
  const takerPct = startBody(plan, 'req-0000-0011b', '2', 'pct', true);
  assert.ok('body' in takerPct && takerPct.body.execution === 'taker' && takerPct.body.minNetIncomeUsd === 65.6599);
  await views.start(takerPct.body);
  const untouched = startBody(plan, 'req-0000-0012', '', 'usd', true);
  assert.ok('body' in untouched && untouched.body.execution === 'taker' && untouched.body.minNetIncomeUsd === 66.9999);
  // Not ticked, or a plan without the estimate: no execution field, and passive floor is sent.
  for (const built of [startBody(plan, 'req-0000-0013', '', 'usd', false), startBody(PLAN, 'req-0000-0013', '', 'usd', true)]) {
    assert.ok('body' in built);
    assert.deepEqual(built.body, { planId: plan.planId, requestId: 'req-0000-0013', confirmLive: true, minNetIncomeUsd: 98 });
  }
  assert.deepEqual(calls, [
    { planId: plan.planId, requestId: 'req-0000-0011', confirmLive: true, execution: 'taker', minNetIncomeUsd: 66.9999 },
    { planId: plan.planId, requestId: 'req-0000-0011b', confirmLive: true, execution: 'taker', minNetIncomeUsd: 65.6599 },
  ]);
  await assert.rejects(async () => views.start({ planId: plan.planId, requestId: 'req-0000-0014', confirmLive: true, execution: 'market' }));
  await assert.rejects(async () => views.start({ planId: plan.planId, requestId: 'req-0000-0015', confirmLive: true, execution: true }));

  // Live contract test: startBody close+taker output directly drives real createOptionsEngine takerPreflight & reserveNet.
  const startedAt = Date.now();
  const now = () => FRIDAY + (Date.now() - startedAt);
  const fake = new FakeOptions(now);
  const client = createOptionsClient({ credentials: { apiKey: 'form-taker-k', apiSecret: 'form-taker-s' }, fetchImpl: fake.fetch });
  const market = createOptionMarket(client, { now });
  const dir = mkdtempSync(join(tmpdir(), 'options-form-close-taker-'));
  const store = openOptionsStore(join(dir, 'options.sqlite'));
  const engine = createOptionsEngine({
    client, market, store, uid: UID, now, notify: () => undefined, log: () => undefined,
    sleep: () => new Promise(resolve => setTimeout(resolve, 2)), pollMs: 10, sampleMs: 20,
    settings: { maxRiskUsd: 50_000, maxMarginUsd: 50_000, legQty: '1', strategyMode: 'iron_condor', orderTimeoutMs: 600, estimates: DEFAULT_ESTIMATES },
  });
  t.after(async () => { await engine.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  const liveViews = optionsViews(engine);
  const openPlan = await engine.createPlan({ operation: 'open' });
  const openBuilt = startBody(openPlan, 'req-e2e-close-taker-open', '0', 'usd');
  assert.ok('body' in openBuilt);
  const openTask = await liveViews.start(openBuilt.body) as { taskId: string };
  for (let i = 0; i < 200 && !['completed', 'partial', 'stopped', 'failed'].includes(engine.state().tasks[openTask.taskId]!.status); i++) await new Promise(r => setTimeout(r, 10));
  assert.equal(engine.state().tasks[openTask.taskId]!.status, 'completed');

  const closePlan = await engine.createPlan({ operation: 'close' });
  assert.ok(closePlan.taker);
  const closeBuilt = startBody(closePlan, 'req-e2e-close-taker-go', '0', 'usd', true);
  assert.ok('body' in closeBuilt && closeBuilt.body.execution === 'taker' && typeof closeBuilt.body.maxNetCostUsd === 'number');
  const closeAccepted = await liveViews.start(closeBuilt.body) as { taskId: string };
  for (let i = 0; i < 200 && !['completed', 'partial', 'stopped', 'failed'].includes(engine.state().tasks[closeAccepted.taskId]!.status); i++) await new Promise(r => setTimeout(r, 10));
  const finishedClose = engine.state().tasks[closeAccepted.taskId]!;
  assert.deepEqual([finishedClose.status, finishedClose.execution, finishedClose.netBlocked], ['completed', 'taker', false], finishedClose.error ?? '');
  assert.ok(fake.calls.filter(c => c.path === '/v5/order/create' && String(c.body?.orderLinkId ?? '').startsWith('tpo-close-')).every(c => c.body?.timeInForce === 'IOC' && c.body?.reduceOnly === true));
});

test('期权页面表单：只有服务端对启动本身的拒绝才换请求编号；无应答、401/403 与 5xx 保留编号', () => {
  assert.equal(startRefused(new ContractError(409, 'plan_used', 'x')), true);
  assert.equal(startRefused({ status: 400 }), true);
  for (const unknown of [new Error('timeout'), { status: 401 }, { status: 403 }, { status: 503 }]) assert.equal(startRefused(unknown), false);
  // Options not started: refused before anything is sent (service/options.ts createOptionsSupervisor).
  assert.equal(startRefused({ status: 503, code: 'options_unavailable' }), true);
});

const leg = (symbol: string, side: 'Buy' | 'Sell', optionType: 'Call' | 'Put', strike: number): PreviewLeg => ({ symbol, side, optionType, strike, delta: 0, qty: '1', mark: 0, targetDelta: 0, estimatedFeeUsd: 0, feeCapUsd: 0, feeBasisPrice: 0 });

test('期权页面：到期盈亏曲线照工作台取样，铁鹰平衡点在卖出行权价外侧净权利金处', () => {
  const legs = [leg('p1', 'Buy', 'Put', 84_000), leg('p2', 'Sell', 'Put', 98_000), leg('c2', 'Sell', 'Call', 102_000), leg('c1', 'Buy', 'Call', 116_000)];
  const curve = payoffCurve({ netCreditUsd: 1_000, legs })!;
  assert.equal(curve.samples.length, 121);
  assert.equal(curve.max, 1_000);
  assert.equal(curve.min, -13_000);
  assert.deepEqual(curve.breakevens.map(Math.round), [97_000, 103_000]);
  assert.equal(payoffCurve({ netCreditUsd: 0, legs: [] }), null);
});

test('到期盈亏曲线：双卖宽跨两侧平衡价超出原绘图区时，按两端斜率求根并扩展图幅', () => {
  const legs = [leg('c', 'Sell', 'Call', 101_000), leg('p', 'Sell', 'Put', 99_000)];
  const curve = payoffCurve({ netCreditUsd: 1_500, legs })!;
  assert.deepEqual(curve.breakevens, [97_500, 102_500]);
  assert.ok(curve.low < 97_500 && curve.high > 102_500);
  assert.equal(curve.samples.length, 121);
  for (const price of curve.breakevens) assert.ok(curve.samples.some(point => point.price === price && point.pnl === 0));
  assert.ok(curve.samples.every((point, i) => i === 0 || curve.samples[i - 1]!.price < point.price));
});

test('到期盈亏曲线：结算价零、共享行权价相切及零收益平台边界各计一次', () => {
  const put = leg('p', 'Buy', 'Put', 100_000), call = leg('c', 'Buy', 'Call', 100_000);
  assert.deepEqual(payoffCurve({ netCreditUsd: -100_000, legs: [put] })!.breakevens, [0]);
  assert.deepEqual(payoffCurve({ netCreditUsd: -100_001, legs: [put] })!.breakevens, []);
  const touch = payoffCurve({ netCreditUsd: 0, legs: [put, call], index: 91_234 })!;
  assert.deepEqual(touch.breakevens, [100_000]);
  assert.ok(touch.samples.some(point => point.price === 100_000 && point.pnl === 0));
  assert.deepEqual(payoffCurve({ netCreditUsd: 0, legs: [put, { ...call, strike: 102_000 }] })!.breakevens, [100_000, 102_000]);
  assert.deepEqual(payoffCurve({ netCreditUsd: 0, legs: [call] })!.breakevens, [100_000]);
});

test('到期盈亏曲线：窄翼内两次穿零保留折点，抵消的看涨数量不会产生极远的伪根', () => {
  const butterfly = payoffCurve({ netCreditUsd: -0.25, legs: [
    leg('a', 'Buy', 'Call', 99_999), { ...leg('b', 'Sell', 'Call', 100_000), qty: '2' }, leg('c', 'Buy', 'Call', 100_001),
  ] })!;
  assert.deepEqual(butterfly.breakevens, [99_999.25, 100_000.75]);
  assert.equal(butterfly.max, 0.75);
  const flat = payoffCurve({ netCreditUsd: -5_000, legs: [
    { ...leg('a', 'Buy', 'Call', 99_000), qty: '0.1' },
    { ...leg('b', 'Buy', 'Call', 100_000), qty: '0.2' },
    { ...leg('c', 'Sell', 'Call', 101_000), qty: '0.3' },
  ] })!;
  assert.deepEqual(flat.breakevens, []);
  assert.ok(flat.high < 110_000);
});

const row = (strike: number, optionType: 'Call' | 'Put'): ChainRow => ({ symbol: `BTC-${strike}-${optionType[0]}`, expiry: 1, strike, optionType, delta: 0, mark: 1, bid: 1, ask: 1, iv: 0, volume: 0, openInterest: 0, bidSize: 0, askSize: 0 });

test('期权页面：期权链显示离指数最近的 12 个行权价，加上策略腿的行权价，并标出平值与策略行', () => {
  const rows = Array.from({ length: 30 }, (_, index) => 60_000 + index * 2_000).flatMap(strike => [row(strike, 'Call'), row(strike, 'Put')]);
  const lines = chainLines(rows, 100_500, ['BTC-60000-P']);
  assert.equal(lines.length, 13);
  assert.equal(lines[0]!.strike, 60_000);
  assert.ok(lines[0]!.selected);
  assert.equal(lines[0]!.reference, false);
  assert.deepEqual(lines.filter(line => line.atm).map(line => line.strike), [100_000]);
  assert.deepEqual(chainLines([], null, []), []);

  // Viewing another expiry: legSymbols belong to strategy expiry, so rows stay unselected; matching referenceStrikes are annotated.
  const other = chainLines(rows, 100_500, ['BTC-22NOV26-60000-P'], [60_000, 98_000, 99_500]);
  assert.equal(other.length, 13);
  assert.ok(other.every(line => line.selected === false));
  assert.equal(other[0]!.strike, 60_000);
  assert.equal(other[0]!.reference, true);
  assert.equal(other.find(line => line.strike === 98_000)!.reference, true);
  assert.equal(other.some(line => line.strike === 99_500), false, '当前到期日不存在的行权价不凭空补行');
});

test('期权页面：多到期日路径、默认跟随与策略推荐切换、DTE 格式化及跨到期日腿参照', () => {
  const sun1 = Date.UTC(2026, 10, 15, 8);
  const fri1 = Date.UTC(2026, 10, 20, 8);
  const sun2 = Date.UTC(2026, 10, 22, 8);
  const friFar = Date.UTC(2027, 2, 26, 8);
  const expiries = [fri1, sun1, sun2, friFar];
  const now = Date.UTC(2026, 10, 13, 10);

  assert.equal(marketPath(null), '/api/options/market');
  assert.equal(marketPath(sun1), `/api/options/market?expiry=${sun1}`);
  assert.equal(marketPath(123), '/api/options/market');
  assert.equal(defaultMarketExpiry(expiries), sun1);
  assert.equal(defaultMarketExpiry([fri1, friFar]), fri1);
  assert.equal(defaultMarketExpiry([]), null);

  assert.equal(fallbackStrategyExpiry('iron_condor', expiries, now), sun1);
  assert.equal(fallbackStrategyExpiry('trend_m50', expiries, now), sun2);
  assert.equal(fallbackStrategyExpiry('trend_m50', [sun1], now), null, '不足 2 天时不选作 M50 到期');

  assert.equal(resolveChainRequestExpiry(null, sun1, 'iron_condor', expiries), null, '铁鹰默认周日省略 query');
  assert.equal(resolveChainRequestExpiry(null, sun2, 'iron_condor', expiries), sun2, '若默认周日不可用导致推荐后延则显式请求');
  assert.equal(resolveChainRequestExpiry(null, sun2, 'trend_m50', expiries), sun2, 'M50 自动请求 14 天推荐到期日');
  assert.equal(resolveChainRequestExpiry(null, sun2, 'trend_m50', []), sun2, 'M50 首屏预览先返回时直接请求推荐到期日');
  assert.equal(resolveChainRequestExpiry(friFar, sun1, 'iron_condor', expiries), friFar, '手动选中别的到期日优先');
  assert.equal(resolveViewingExpiry(null, null, sun1, expiries), sun1, '非周日列首时加载期不回退到周五');
  assert.equal(resolveViewingExpiry(null, null, null, expiries), sun1);
  assert.equal(resolveViewingExpiry(null, friFar, sun1, expiries), friFar);
  assert.equal(resolveViewingExpiry(sun2, friFar, sun1, expiries), sun2);
  assert.equal(resolveViewingExpiry(null, null, null, []), null);
  assert.equal(stickyStrategyExpiry({ key: 'iron_condor|', expiry: sun2 }, 'iron_condor|', false, false), sun2, '切回页签首帧或清空数量时保留上次推荐到期日');
  assert.equal(stickyStrategyExpiry({ key: 'iron_condor|', expiry: sun2 }, 'iron_condor|', false, true), null, '预览出错或 409 时不粘滞');
  assert.equal(stickyStrategyExpiry({ key: 'iron_condor|', expiry: sun2 }, 'trend_m50|2026-11-13|Put', false, false), null, '切换策略或信号键后不沿用旧到期日');

  assert.equal(formatDte(now - 1, now), '已到期');
  assert.equal(formatDte(now + 1_800_000, now), '<1h');
  assert.equal(formatDte(now + 6 * 3_600_000, now), '6h');
  assert.equal(formatDte(sun1, now), '1.9d');
  assert.equal(formatDte(sun1, null), null);
  assert.equal(formatExpiryOption(sun1, now, sun1), '2026-11-15 周日 · 1.9d · 策略推荐');
  assert.equal(formatExpiryOption(friFar, null, sun1), '2027-03-26 周五');

  const legs = [leg('p1', 'Buy', 'Put', 84_000), leg('p2', 'Sell', 'Put', 98_000), leg('c2', 'Sell', 'Call', 98_000), leg('c1', 'Buy', 'Call', 116_000)];
  const refs = chainStrikeRefs(legs);
  assert.equal(refs.get(84_000), '买P');
  assert.equal(refs.get(98_000), '卖P/卖C');
  assert.equal(refs.get(116_000), '买C');
  assert.deepEqual(chainLegSummary(legs, sun1, sun1), { text: 'BUY 2 · SELL 2', sameExpiry: true, otherExpiry: false });
  assert.deepEqual(chainLegSummary(legs, sun1, friFar), { text: '策略(11月15日) BUY 2 · SELL 2', sameExpiry: false, otherExpiry: true });
  assert.deepEqual(chainLegSummary([], null, friFar), { text: '暂无策略腿', sameExpiry: false, otherExpiry: false });
  assert.equal(strategyLegsText(legs), '买P 84,000 / 卖C 98,000 / 卖P 98,000 / 买C 116,000');
});

const TASK = {
  id: 't1', type: 'open', status: 'running', planId: 'p', requestId: 'r', acceptedAt: 0, startedAt: 0, finishedAt: null, stopRequested: false, stopRequestedAt: null,
  mode: 'iron_condor', links: [], minNetIncomeUsd: null, maxNetCostUsd: null, netBlocked: false, riskBlocked: false, openingGroup: null, strategyStatus: null, closedAt: null, closeReason: null, error: null,
  legs: { A: { symbol: 'A', side: 'Sell', qty: '1', expiry: 0, strike: 1, optionType: 'Call', referencePrice: 0, chainPrice: 0 }, B: { symbol: 'B', side: 'Buy', qty: '1', expiry: 0, strike: 2, optionType: 'Call', referencePrice: 0, chainPrice: 0 } },
} as Task;
const order = (symbol: string, filledQty: string, terminal: boolean, status = terminal ? 'filled' : 'unknown'): OrderRow => ({ link: `l-${symbol}`, taskId: 't1', symbol, side: 'Sell', qty: '1', reduceOnly: false, status, terminal, filledQty, orderId: 'o', createdAt: 0, updatedAt: 0 });
const fill = (symbol: string, side: 'Buy' | 'Sell', execQty: number, execPrice: number, feeCurrency = 'USDT'): Execution => ({ execId: `${symbol}${execQty}`, symbol, side, orderId: 'o', orderLinkId: 'l', execFee: 0.5, feeCurrency, execPrice, execQty, execTime: 0, reduceOnly: false, taskId: 't1', chainPrice: null, chainPriceDiff: null });

test('期权页面：组合进度按委托成交数量，金额只在各腿成交明细齐全且同一币种时显示，结束后未终结的委托为待核对', () => {
  const orders = [order('A', '1', true), order('B', '0.5', false)];
  const summary = taskSummary(TASK, orders, [fill('A', 'Sell', 1, 100), fill('B', 'Buy', 0.5, 20)]);
  assert.deepEqual([summary.completedLegs, summary.totalLegs, summary.ratio], [1, 2, 0.75]);
  assert.equal(summary.amountsComplete, true);
  assert.deepEqual([summary.gross, summary.fee, summary.net], [90, 1, 89]);
  assert.equal(summary.legs[1]!.unknown, false);
  assert.equal(orderState(orders[1]!, TASK).label, '挂单中');
  // A fill missing from the list (only the latest are kept) or two currencies: the amounts read 待核对.
  assert.equal(taskSummary(TASK, orders, [fill('A', 'Sell', 1, 100)]).amountsComplete, false);
  assert.equal(taskSummary(TASK, orders, [fill('A', 'Sell', 1, 100), fill('B', 'Buy', 0.5, 20, 'USDC')]).amountsComplete, false);
  const ended = { ...TASK, status: 'failed' } as Task;
  assert.equal(taskSummary(ended, orders, []).legs[1]!.unknown, true);
  const truncated = taskSummary({ ...TASK, status: 'completed' }, [], []);
  assert.equal(truncated.ratio, null, '回滚后的旧服务缺全部委托时不能显示已完成任务的进度为 0%');
  assert.equal(truncated.amountsComplete, false);
  assert.equal(orderState(orders[1]!, ended).label, '状态未知 · 待核对');
  assert.equal(orderState(order('A', '0.3', true, 'timeout_cancelled'), ended).label, '部分成交 · 已结束');
  assert.equal(orderState(order('A', '0', true, 'timeout_cancelled'), ended).label, '已撤单');
  assert.deepEqual(orderState({ ...order('A', '0', true, 'timeout_cancelled'), message: 'A 挂买一跟价超时（280 秒）未成交，已撤单' }, ended), { label: '超时已撤单', tone: 'warning' });
  assert.deepEqual(orderState({ ...order('A', '0.3', true, 'timeout_cancelled'), message: 'A 挂买一跟价超时（280 秒）仅成交 0.3 / 1，剩余已撤单' }, ended), { label: '部分成交 · 已结束', tone: 'warning' });
  assert.deepEqual(orderState({ ...order('A', '0', true, 'timeout_cancelled'), message: '已请求停止' }, ended), { label: '已撤单', tone: 'ended' });
  assert.deepEqual(orderState({ ...order('A', '0', true, 'timeout_cancelled'), message: '组合价格（含估算手续费）超出确认的净价限制' }, ended), { label: '已撤单', tone: 'ended' });
  assert.deepEqual(orderState({ ...order('A', '0', true, 'timeout_cancelled'), kind: 'ioc', message: 'A 对手价 IOC 只成交 0 / 1，其余已撤销、不补单' }, ended), { label: '已撤单', tone: 'ended' });
});

test('the auto-open confirmation names the window, the strategy, the limits and what IOC can and cannot do', () => {
  const settings = { maxRiskUsd: 1500, maxMarginUsd: 8000, legQty: '0.05', strategyMode: 'iron_condor' as const, orderTimeoutSeconds: 60, feeRate: 0.0003, marginBufferPct: 10, marginMode: 'PORTFOLIO_MARGIN' };
  const schedule = { enabled: false, source: 'config' as const, configEnabled: false, hourUtc: 8, minuteUtc: 5, windowSeconds: 60, marketFallback: false, nextAt: 0, inWindow: false, waiting: false, lastOpenWeek: null, lastError: null };
  assert.equal(scheduleTime(schedule), '周五 08:05 UTC');
  const text = autoOpenConfirm(settings, schedule);
  assert.match(text, /每周五 08:05 UTC 起 60 秒内/);
  assert.match(text, /四腿铁鹰，每腿 0\.05 BTC，最大亏损上限 \$1,500，保证金上限 \$8,000/);
  assert.match(text, /不补单/);
  assert.doesNotMatch(text, /5 秒内就会实盘开仓/);
  assert.match(autoOpenConfirm(settings, { ...schedule, waiting: true }).split('\n')[0]!, /确认后约 5 秒内就会实盘开仓/);
  assert.match(autoOpenConfirm(settings, { ...schedule, marketFallback: true }), /补发一次 IOC.*通常会把 IOC 拦下/);
});

// The page reads the engine's view with these types; a field renamed on either side fails the type check here.
const _performanceViewMatches = (engine: OptionsEngine): PerformanceView => engine.performanceView();
void _performanceViewMatches;

test('期权收益页：缺口前插入断开行，鼠标只落在真实点上；结束点不算采样', () => {
  const { rows, hover, gaps, sampled } = plotRows([{ time: 0, pnl: 1, gapBefore: true }, { time: 60_000, pnl: 2 }, { time: 600_000, pnl: 3, gapBefore: true }, { time: 660_000, pnl: 4, terminal: true }], point => point.pnl);
  // A leading gap flag has nothing before it to break from.
  assert.deepEqual(rows.map(row => row.value), [1, 2, null, 3, 4]);
  assert.deepEqual(hover.map(row => row.value), [1, 2, 3, 4]);
  assert.deepEqual([gaps, sampled], [1, 3]);
});

test('期权收益页：综合曲线只取全部点属于纳入组合的币种曲线；状态与覆盖说明同工作台', () => {
  const group = (id: string, value: Partial<PerformanceGroup>) => ({ id, currency: 'USDC', eligible: false, status: 'closed', closureKind: 'early', ...value }) as PerformanceGroup;
  const series = { currency: 'USDC', points: [{ time: 1, pnl: 2, cumulative: 2, groupId: 'a', terminal: true as const }], totalPnl: 2, closedCount: 1, wins: 1, maxDrawdown: 0, sampleSeconds: 60, sampledCount: 0, unsampledCount: 1 };
  const groups = [group('a', { eligible: true, closureKind: 'expiry' }), group('b', { status: 'pending', closureKind: 'unknown' }), group('c', { status: 'open', closureKind: 'early' })];
  assert.equal(selectedSeries({ series: [series], groups }, 'USDC').totalPnl, 2);
  assert.equal(selectedSeries({ series: [series], groups: groups.slice(1) }, 'USDC').closedCount, 0);
  assert.equal(selectedSeries({ series: [series], groups }, 'USDT').points.length, 0);
  assert.deepEqual(groups.map(groupLabel), ['到期结束', '待核对', '提前减仓 · 持仓中']);
  assert.equal(coverageLine(groups, 0), '3 次组合开仓 · 1 组到期纳入 · 1 组提前平仓排除 · 1 组待核对');
  assert.match(coverageLine(groups, 2), /2 笔平仓尚未可靠归属$/);
  const view = { error: null, ledger: { count: 4, firstAt: Date.UTC(2026, 10, 13, 10) } };
  assert.deepEqual(performanceStatus(view, null), { text: '台账起始 2026-11-13 UTC · 4 笔成交 · 按订单同步成交与手续费', warning: false });
  assert.equal(performanceStatus(view, '超时').warning, true);
  assert.deepEqual(performanceStatus({ ...view, error: '部分订单的成交明细补读失败，下次再读' }, null).warning, true);
  assert.equal(performanceStatus(null, null).text, '正在同步收益台账…');
  assert.deepEqual(performanceStatus(null, '超时'), { text: '收益台账读取失败：超时', warning: true });
  assert.deepEqual(performanceStatus(view, '超时').text, '收益台账同步失败，等待重试；下方为上次快照。');
  assert.deepEqual(expiryBound(null, 'max'), { text: '--', tone: '' });
  assert.deepEqual(expiryBound(undefined, 'min'), { text: '--', tone: '' });
  assert.deepEqual(expiryBound({ max: null, min: -29 }, 'max'), { text: '无上限', tone: 'profit' });
  assert.deepEqual(expiryBound({ max: 571, min: null }, 'min'), { text: '无上限', tone: 'loss' });
  assert.deepEqual(expiryBound({ max: 571, min: -29 }, 'max'), { text: '$571', tone: 'profit' });
  assert.deepEqual(expiryBound({ max: 571, min: -29 }, 'min'), { text: '$-29', tone: 'loss' });
  const more = [group('d', { status: 'open', closureKind: 'unknown' }), group('e', {}), group('f', { closureKind: 'unknown' })];
  assert.deepEqual(more.map(groupLabel), ['持仓中', '提前平仓', '结束待验证']);
});

test('期权收益页：时间刻度跨一天改显示日期；无时间显示 --；圆点约 80 个且保留最后与结束点', () => {
  const at = Date.UTC(2026, 10, 13, 9, 5);
  assert.equal(plotTick(86_400_000 - 1)(at), '09:05');
  assert.equal(plotTick(86_400_000)(at), '11-13');
  assert.equal(utcMinute(null), '--');
  assert.equal(utcMinute(at), '2026-11-13 09:05');
  const rows = Array.from({ length: 200 }, (_, index) => ({ time: index, value: index, point: index === 101 ? { time: index, pnl: index, terminal: true as const } : { time: index, pnl: index } }));
  const marked = markedRows(rows).map(row => row.time);
  assert.ok(marked.length <= 82, String(marked.length));
  assert.deepEqual([marked[0], marked.includes(101), marked.at(-1)], [0, true, 199]);
  assert.deepEqual(markedRows(rows.slice(0, 5)).map(row => row.time), [0, 1, 2, 3, 4]);
});

test('组合询价表单：创建与执行请求体通过服务端校验；创建前提按顺序说明原因；报价内容任一变化都换确认指纹', async () => {
  const calls: unknown[] = [];
  const engine = { createRfq: async (request: unknown) => { calls.push(request); return {}; }, executeQuote: async (request: unknown) => { calls.push(request); return {}; } } as unknown as OptionsEngine;
  const views = optionsViews(engine);
  await views.rfqCreate({ ...rfqCreateBody('0.5', 'short_strangle'), requestId: 'req-0000-0009' });
  await views.rfqExecute(rfqExecuteBody('rfq-1', 'quote-1'));
  assert.deepEqual(calls, [{ requestId: 'req-0000-0009', confirmLive: true, quantity: '0.5', mode: 'short_strangle' }, { rfqId: 'rfq-1', quoteId: 'quote-1', confirmLive: true }]);

  const ready = { finished: true, blocked: null, market: { at: 1, stale: false } };
  assert.equal(rfqCreateProblem(null, '1'), '等待询价状态同步');
  assert.equal(rfqCreateProblem({ ...ready, finished: false }, '1'), '上一笔询价尚未结束');
  assert.equal(rfqCreateProblem({ ...ready, blocked: '先平掉跟踪中的策略再询价开仓' }, '1'), '先平掉跟踪中的策略再询价开仓');
  assert.match(rfqCreateProblem(ready, null) ?? '', /正数/);
  assert.match(rfqCreateProblem({ ...ready, market: { at: 1, stale: true } }, '1') ?? '', /行情已过期/);
  assert.equal(rfqCreateProblem(ready, '1'), null);

  assert.equal(rfqOpen({ rfqId: 'r', status: 'Active', selectedQuoteId: null }), true);
  for (const rfq of [null, { rfqId: null, status: 'Active' as const, selectedQuoteId: null }, { rfqId: 'r', status: 'Active' as const, selectedQuoteId: 'q' }, { rfqId: 'r', status: 'CancelUnknown' as const, selectedQuoteId: null }]) assert.equal(rfqOpen(rfq), false);

  const quote: RfqQuote = {
    quoteId: 'q1', deskCode: 'D', status: 'Active', expiresAt: 60_000, covered: 1, total: 1, netUsd: 10, chainNetUsd: 9, diffUsd: 1, feeUsd: 0.5, problem: null,
    legs: [{ symbol: 'BTC-1', side: 'Sell', qty: '1', price: 10, chain: 9, diff: 1 }],
  };
  const base = quoteFingerprint('r', quote);
  assert.equal(quoteFingerprint('r', { ...quote, problem: 'x', diffUsd: 3 } as RfqQuote), base, '只看报价本身，不看链价与提示');
  for (const other of [{ ...quote, expiresAt: 61_000 }, { ...quote, quoteId: 'q2' }, { ...quote, legs: [{ ...quote.legs[0]!, price: 11 }] }, { ...quote, legs: [{ ...quote.legs[0]!, qty: '2' }] }]) assert.notEqual(quoteFingerprint('r', other), base);
  assert.notEqual(quoteFingerprint('r2', quote), base);
  assert.equal(quoteSecondsLeft(quote, 50_500), 9);
  assert.equal(quoteSecondsLeft(quote, 70_000), 0);
});

test('M50 页面文案：信号、建议动作与开仓按钮的腿数；计划请求带上 trend_m50', () => {
  const signal = { day: '2026-11-13', at: 1, index: 101_234, ma: 95_000, side: 'Put' as const };
  const base = { configured: true, day: '2026-11-13', signal, lastSignal: signal, trackedSide: null, trackedExpiry: null, error: null, notifiedDay: null };
  assert.deepEqual(m50Summary({ ...base, action: 'open' }), { signal: '2026-11-13 · 指数 101,234 > MA50 95,000', action: '建议开仓：卖 Put' });
  assert.equal(m50Summary({ ...base, action: 'switch', trackedSide: 'Call' }).action, '建议换边：先平仓卖 Call，再开卖 Put');
  assert.equal(m50Summary({ ...base, action: 'hold', trackedSide: 'Put' }).action, '持有：卖 Put，方向与信号一致');
  assert.match(m50Summary({ ...base, signal: null, action: 'no_signal', error: '读取失败' }).signal, /信号读取失败：读取失败/);
  assert.match(m50Summary({ ...base, signal: null, action: 'no_signal' }).signal, /08:15 UTC 后/);
  assert.equal(m50Summary(undefined).signal, '读取中');
  const call = { ...signal, index: 90_000, side: 'Call' as const };
  assert.equal(m50Summary({ ...base, signal: call, lastSignal: call, action: 'open' }).signal, '2026-11-13 · 指数 90,000 ≤ MA50 95,000');
  assert.equal(m50Summary({ ...base, action: 'settling', trackedSide: 'Put' }).action, '跟踪腿已到期，等待交割退役后再开仓');
  assert.equal(m50Summary({ ...base, action: 'other_strategy' }).action, '跟踪中的是其他策略，平掉后才能开 M50');
  assert.equal(m50Summary({ ...base, signal: null, action: 'no_signal', trackedSide: 'Call' }).action, '没有当天信号，暂不能开仓（持有卖 Call）');
  assert.match(rfqStrategyLabel('trend_m50'), /M50/);
  const rfqView = { finished: true, blocked: null, market: { stale: false } } as unknown as Parameters<typeof rfqCreateProblem>[0];
  assert.equal(rfqCreateProblem(rfqView, '0.5', 'trend_m50'), 'M50 是单腿策略，不走组合询价');
  assert.equal(rfqCreateProblem(rfqView, '0.5', 'iron_condor'), null);
  const callLeg = { symbol: 'BTC-22NOV26-108000-C', side: 'Sell' as const, optionType: 'Call' as const, strike: 108_000, delta: 0.3, qty: '0.1', mark: 700, targetDelta: 0.3, estimatedFeeUsd: 0, feeCapUsd: 0, feeBasisPrice: 0 };
  const callCurve = payoffCurve({ netCreditUsd: 70, legs: [callLeg], index: 80_000 })!;
  assert.equal(callCurve.breakevens.length, 1);
  assert.ok(Math.abs(callCurve.breakevens[0]! - 108_700) < 1, '卖 Call 的盈亏平衡点是行权价加权利金');
  assert.ok(callCurve.low <= 80_000, '远离行权价时现价仍在图内');
  assert.equal(legWord('trend_m50'), '单腿');
  assert.equal(strategyName('trend_m50'), 'M50 均线择边');
  const single = payoffCurve({ netCreditUsd: 65, legs: [{ symbol: 'BTC-22NOV26-92000-P', side: 'Sell', optionType: 'Put', strike: 92_000, delta: -0.3, qty: '0.1', mark: 650, targetDelta: 0.3, estimatedFeeUsd: 0, feeCapUsd: 0, feeBasisPrice: 0 }] })!;
  assert.ok(single.low < 86_000 && single.high > 98_000, '单腿也画出足够的价格范围');
  assert.equal(single.breakevens.length, 1);
  assert.ok(Math.abs(single.breakevens[0]! - 91_350) < 1);
  assert.deepEqual(planBody('open', '0.5', 'trend_m50'), { operation: 'open', quantity: '0.5', mode: 'trend_m50' });
  const views = optionsViews({ createPlan: async (request: unknown) => request } as unknown as OptionsEngine);
  return views.plan(planBody('open', '0.5', 'trend_m50')).then(request => assert.deepEqual(request, { operation: 'open', quantity: '0.5', mode: 'trend_m50' }));
});

test('M50 同时开 BTC 永续：比例只接受 1–100 的整数，只有 M50 开仓带上；确认框与任务卡片的说明', async () => {
  for (const [text, value] of [['50', 50], [' 100 ', 100], ['1', 1], ['0', null], ['101', null], ['12.5', null], ['', null], ['abc', null], ['050', 50], ['５０', null], ['+50', null], ['1e2', null], ['0100', null]] as const) assert.equal(parseHedgeRatio(text), value, text);
  assert.deepEqual(planBody('open', '0.5', 'trend_m50', 50), { operation: 'open', quantity: '0.5', mode: 'trend_m50', hedgeRatioPct: 50 });
  assert.deepEqual(planBody('open', '0.5', 'trend_m50', null), { operation: 'open', quantity: '0.5', mode: 'trend_m50' });
  assert.deepEqual(planBody('open', '0.5', 'iron_condor', 50), { operation: 'open', quantity: '0.5', mode: 'iron_condor' }, '其他结构不带');
  assert.deepEqual(planBody('close', '0.5', 'trend_m50', 50), { operation: 'close' });
  const views = optionsViews({ createPlan: async (request: unknown) => request } as unknown as OptionsEngine);
  assert.deepEqual(await views.plan(planBody('open', '0.5', 'trend_m50', 50)), { operation: 'open', quantity: '0.5', mode: 'trend_m50', hedgeRatioPct: 50 });
  const plan = { ratioPct: 50, symbol: 'BTCUSDT', side: 'Buy' as const, targetQty: '0.5', heldQty: '0.3', orderQty: '0.2', referencePrice: '100110', notionalUsd: 20_022, note: '已有 BTC 永续多单 0.3，只补差额' };
  assert.deepEqual(hedgePlanLines(plan), { order: '买入开多 0.2 BTC', detail: '目标 0.5 BTC（期权数量的 50%）· 现有持仓 多 0.3 · IOC 限价约 100110，名义 $20,022', note: '已有 BTC 永续多单 0.3，只补差额' });
  assert.deepEqual(hedgePlanLines({ ...plan, side: 'Sell', heldQty: '0.1', orderQty: '0', referencePrice: null, notionalUsd: null, note: '反向' }), { order: '不下单', detail: '目标 0.5 BTC（期权数量的 50%）· 现有持仓 多 0.1', note: '反向' });
  const hedge = { ratioPct: 50, symbol: 'BTCUSDT', side: 'Sell' as const, link: 'tph-1', status: 'filled' as const, optionQty: '1', targetQty: '0.5', heldQty: '0', orderQty: '0.5', price: '99890.1', orderId: 'p1', filledQty: '0.5', avgPrice: '99990', message: null, updatedAt: 1 };
  assert.deepEqual(hedgeTaskLine(hedge), { label: '已成交', tone: 'profit', detail: '期权数量的 50% · 目标 0.5 · 下单前持仓 无 · 委托 0.5 @ 99890.1 · 成交 0.5 @ 99990' });
  assert.deepEqual([hedgeTaskLine({ ...hedge, status: 'unknown' }).label, hedgeTaskLine({ ...hedge, status: 'unknown' }).tone], ['状态未确认，请到交易所核对', 'loss']);
  assert.deepEqual([hedgeTaskLine({ ...hedge, status: 'sending' }).label, hedgeTaskLine({ ...hedge, status: 'sending' }).tone], ['正在下单', 'muted']);
  assert.deepEqual([hedgeTaskLine({ ...hedge, status: 'partial' }).tone, hedgeTaskLine({ ...hedge, status: 'unfilled' }).tone, hedgeTaskLine({ ...hedge, status: 'not_sent' }).tone], ['loss', 'loss', 'loss']);
  assert.deepEqual(hedgeTaskLine({ ...hedge, status: 'pending', optionQty: null, targetQty: null, heldQty: null, orderQty: null, price: null, filledQty: '0', avgPrice: null }), { label: '等待期权腿结束', tone: 'muted', detail: '期权数量的 50%' });
  assert.equal(hedgeTaskLine({ ...hedge, status: 'skipped', heldQty: '-0.7', orderQty: null }).detail, '期权数量的 50% · 目标 0.5 · 下单前持仓 空 0.7');
});

test('全工作台审计前端回归（P1-14 / P1-15 / P1-16）：RFQ 单调钟与未知结果保护、离线/报错/超龄行情门禁、到期日缓存严格匹配', () => {
  // P1-14: rfqEstimatedServerNow 从发请求前的单调钟起算，保守扣减整段 RTT 且不受浏览器墙钟回拨影响
  assert.equal(rfqEstimatedServerNow(1_700_000_000_000, 10_000, 13_500), 1_700_000_003_500);
  assert.equal(rfqEstimatedServerNow(1_700_000_000_000, 10_000, 9_500), 1_700_000_000_000, '单调钟异常倒退不回退服务端时间');
  const q: Pick<RfqQuote, 'expiresAt'> = { expiresAt: 1_700_000_010_000 };
  // 若发请求耗时 8.5s，即便响应瞬间刚到也只剩 1s（<2s 禁发），且 10s 后归零禁用卡片
  assert.equal(quoteSecondsLeft(q, rfqEstimatedServerNow(1_700_000_000_000, 10_000, 18_500)), 1);
  assert.equal(quoteSecondsLeft(q, rfqEstimatedServerNow(1_700_000_000_000, 10_000, 20_500)), 0);

  // P1-14: L204 待核 rfq-execute 或 ExecutionUnknown 时禁止自动关窗/覆写提示
  assert.equal(isRfqExecutionPending('rfq-1', 'q-1', { rfqId: 'rfq-1', quoteId: 'q-1' }, true, null), true);
  assert.equal(isRfqExecutionPending('rfq-1', 'q-1', { rfqId: 'rfq-1', quoteId: 'q-1' }, false, null), false);
  assert.equal(
    isRfqExecutionPending('rfq-1', 'q-1', null, false, { rfqId: 'rfq-1', status: 'ExecutionUnknown', selectedQuoteId: null }),
    true,
  );
  assert.equal(
    isRfqExecutionPending('rfq-1', 'q-1', null, false, { rfqId: 'rfq-1', status: 'Filled', selectedQuoteId: 'q-1' }),
    false,
  );

  // P1-15: 统一覆盖 status!=='ready'、error 与本地单调钟超龄（>30s）
  const freshRead = { status: 'ready' as const, error: null, startedMonoMs: 50_000 };
  assert.equal(isOptionsReadStale(freshRead, 50_000 + OPTIONS_QUOTE_STALE_MS), false);
  assert.equal(isOptionsReadStale(freshRead, 50_000 + OPTIONS_QUOTE_STALE_MS + 1), true);
  assert.equal(isOptionsReadStale({ ...freshRead, status: 'offline' }, 50_100), true);
  assert.equal(isOptionsReadStale({ ...freshRead, error: new Error('502') }, 50_100), true);
  assert.match(optionsReadProblem({ ...freshRead, status: 'offline' }, '期权行情', 50_100) ?? '', /离线/);
  assert.match(optionsReadProblem({ ...freshRead, error: new Error('timeout') }, '策略预览', 50_100) ?? '', /timeout/);
  assert.match(optionsReadProblem(freshRead, '账户与任务状态', 50_000 + OPTIONS_QUOTE_STALE_MS + 5) ?? '', /超过 30 秒/);

  // desk 页与 positions 页（非 desk 页）均在离线/报错/超龄时返回 marketStale=true
  assert.equal(isOptionsMarketStale({
    activeTabDesk: true,
    market: { ...freshRead, stale: false, errorText: null },
    state: { ...freshRead, marketStale: false, marketError: null },
    nowMonoMs: 60_000,
  }), false);
  assert.equal(isOptionsMarketStale({
    activeTabDesk: true,
    market: { ...freshRead, status: 'offline', stale: false, errorText: null },
    state: { ...freshRead, marketStale: false, marketError: null },
    nowMonoMs: 60_000,
  }), true, 'desk 离线保留旧快照时必须判陈旧');
  assert.equal(isOptionsMarketStale({
    activeTabDesk: false,
    market: { status: 'paused', error: null, startedMonoMs: null, stale: null, errorText: null },
    state: { ...freshRead, marketStale: false, marketError: null },
    nowMonoMs: 60_000,
  }), false, 'positions 页 market 暂停但 state 新鲜时正常放行');
  assert.equal(isOptionsMarketStale({
    activeTabDesk: false,
    market: { status: 'paused', error: null, startedMonoMs: null, stale: null, errorText: null },
    state: { ...freshRead, error: new Error('network'), marketStale: false, marketError: null },
    nowMonoMs: 60_000,
  }), true, 'positions 页 state 报错保留旧数据时必须判陈旧阻断平仓');
  assert.equal(isOptionsMarketStale({
    activeTabDesk: false,
    market: { status: 'paused', error: null, startedMonoMs: null, stale: null, errorText: null },
    state: { ...freshRead, marketStale: false, marketError: null },
    nowMonoMs: 50_000 + OPTIONS_QUOTE_STALE_MS + 1,
  }), true, 'positions 页 state 超过本地单调钟 30s 必须判陈旧');

  // P1-16: ensureExpiryRows 缓存前严格校验 fetched.expiry===expiry 且全行归属目标到期日
  const targetExp = Date.UTC(2026, 10, 22, 8);
  const fallbackExp = Date.UTC(2026, 10, 15, 8);
  const goodRow: ChainRow = { ...row(100_000, 'Call'), expiry: targetExp };
  const wrongRow: ChainRow = { ...row(100_000, 'Call'), expiry: fallbackExp };
  assert.equal(validateFetchedExpiryRows(targetExp, { expiry: fallbackExp, rows: [wrongRow], error: null }).ok, false, '后端静默回退他期时禁止写入缓存');
  assert.equal(validateFetchedExpiryRows(targetExp, { expiry: targetExp, rows: [goodRow, wrongRow], error: null }).ok, false, '混入他期合约行时禁止写入缓存');
  assert.equal(validateFetchedExpiryRows(targetExp, { expiry: targetExp, rows: [], error: null }).ok, false, '空行禁止写入缓存');
  const valid = validateFetchedExpiryRows(targetExp, { expiry: targetExp, rows: [goodRow], error: null });
  assert.equal(valid.ok, true);
});

test('#160 期权页面表单：planFigures 按被动价与对手价切换保证金、最大亏损、无界标识与超限拒因，兼容旧版无风险字段计划', () => {
  const openWithTakerRisk: Plan = {
    ...PLAN,
    maxLossUsd: 400,
    taker: {
      prices: { A: 110 },
      estimatedGrossUsd: 70,
      estimatedFeeUsd: 3,
      estimatedNetUsd: 67,
      minNetIncomeUsd: 67,
      maxNetCostUsd: null,
      thin: [],
      estimatedMarginUsd: 560,
      maxLossUsd: 440,
      unboundedLoss: false,
      riskRefusal: '执行价使组合最大亏损 440.00 超过上限 420',
    },
  };
  const passiveFig = planFigures(openWithTakerRisk, false);
  assert.deepEqual(
    { marginUsd: passiveFig.marginUsd, maxLossUsd: passiveFig.maxLossUsd, unboundedLoss: passiveFig.unboundedLoss, riskRefusal: passiveFig.riskRefusal, riskFallbackPassive: passiveFig.riskFallbackPassive },
    { marginUsd: 500, maxLossUsd: 400, unboundedLoss: false, riskRefusal: null, riskFallbackPassive: false },
  );
  const takerFig = planFigures(openWithTakerRisk, true);
  assert.deepEqual(
    { marginUsd: takerFig.marginUsd, maxLossUsd: takerFig.maxLossUsd, unboundedLoss: takerFig.unboundedLoss, riskRefusal: takerFig.riskRefusal, riskFallbackPassive: takerFig.riskFallbackPassive },
    { marginUsd: 560, maxLossUsd: 440, unboundedLoss: false, riskRefusal: '执行价使组合最大亏损 440.00 超过上限 420', riskFallbackPassive: false },
  );

  // Unbounded taker plan exposes null maxLossUsd & unboundedLoss=true.
  const unboundedPlan: Plan = {
    ...PLAN,
    mode: 'short_strangle',
    unboundedLoss: true,
    maxLossUsd: null,
    taker: { ...openWithTakerRisk.taker!, estimatedMarginUsd: 1_280, maxLossUsd: null, unboundedLoss: true, riskRefusal: null },
  };
  const unboundedTaker = planFigures(unboundedPlan, true);
  assert.deepEqual(
    { marginUsd: unboundedTaker.marginUsd, maxLossUsd: unboundedTaker.maxLossUsd, unboundedLoss: unboundedTaker.unboundedLoss, riskRefusal: unboundedTaker.riskRefusal, riskFallbackPassive: unboundedTaker.riskFallbackPassive },
    { marginUsd: 1_280, maxLossUsd: null, unboundedLoss: true, riskRefusal: null, riskFallbackPassive: false },
  );

  // Legacy server open plan lacking taker.estimatedMarginUsd falls back to passive margin/loss with explicit flag.
  const legacyOpenPlan: Plan = {
    ...PLAN,
    maxLossUsd: 400,
    taker: { prices: { A: 110 }, estimatedGrossUsd: 70, estimatedFeeUsd: 3, estimatedNetUsd: 67, minNetIncomeUsd: 67, maxNetCostUsd: null, thin: [] },
  };
  const legacyTaker = planFigures(legacyOpenPlan, true);
  assert.deepEqual(
    { marginUsd: legacyTaker.marginUsd, maxLossUsd: legacyTaker.maxLossUsd, riskFallbackPassive: legacyTaker.riskFallbackPassive, riskRefusal: legacyTaker.riskRefusal },
    { marginUsd: 500, maxLossUsd: 400, riskFallbackPassive: true, riskRefusal: null },
  );

  // Close plan with taker never sets riskFallbackPassive or riskRefusal.
  const closeTakerPlan: Plan = {
    ...PLAN,
    operation: 'close',
    minNetIncomeUsd: null,
    maxNetCostUsd: -20,
    taker: { prices: { A: 110 }, estimatedGrossUsd: 20, estimatedFeeUsd: 2, estimatedNetUsd: 18, minNetIncomeUsd: null, maxNetCostUsd: -18, thin: [] },
  };
  const closeFig = planFigures(closeTakerPlan, true);
  assert.equal(closeFig.riskFallbackPassive, false);
  assert.equal(closeFig.riskRefusal, null);

  // Sign-aware taker net diff wording (credit, debit, sign-flip, non-worse).
  assert.equal(takerNetDiffText(100, 80), '少收 $20');
  assert.equal(takerNetDiffText(-100, -125.5), '多支出 $25.5');
  assert.equal(takerNetDiffText(10, -15), '净额变差 $25（由净收入转为净支出）');
  assert.equal(takerNetDiffText(80, 80), '没有更差');
  assert.equal(takerNetDiffText(-80, -70), '没有更差');
});
