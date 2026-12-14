import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildCapYtHedgePlan,
  CAP_YT_PUMP_MULTIPLE_DEFAULT,
  capYtHedgePlanInputFromSnapshot,
  parseHedgePlanDrafts,
} from '../src/cap-yt-hedge-plan.ts';

const BASE = {
  accruedCap: 117_000,
  myYt: 1_000_000,
  ytTotal: 20_630_000,
  cumulativeCapAllocated: 2_424_000,
  currentPoolCap: 15_000_000,
  basePoolCap: 15_000_000,
  expandedPoolCap: 25_000_000,
  expansionThresholdYt: 65_000_000,
  daysLeft: 93.6,
  capPriceUsd: 0.127,
  hedgedCap: 0,
};
const K10 = { pumpMultiple: 10, marginBudgetUsd: null };

function near(actual, expected, tol, label) {
  assert.ok(Math.abs(actual - expected) <= tol, `${label}: ${actual} 应接近 ${expected}`);
}

test('未扩容时未来层取容错上限，10 倍处建议空单恰好不反亏', () => {
  const plan = buildCapYtHedgePlan(BASE, K10);
  assert.ok(plan);
  const future1 = (15_000_000 - 2_424_000) * 1_000_000 / 20_630_000;
  const future10 = (25_000_000 - 2_424_000) * 1_000_000 / 206_300_000;
  near(plan.futureCapNow, future1, 1e-6, '当前规模预期');
  near(plan.pumpSafeFutureCap, (10 * future10 - future1) / 9, 1e-6, '容错上限');
  near(plan.balancedFutureCap, (15_000_000 - 2_424_000) * 1_000_000 / 65_000_000, 1e-6, '均衡参考');
  assert.ok(plan.pumpSafeFutureCap < plan.balancedFutureCap);
  near(plan.recommendedFutureCap, plan.pumpSafeFutureCap, 1e-9, '建议未来层');
  near(plan.targetHedgeCap, 117_000 + plan.pumpSafeFutureCap, 1e-9, '目标量');
  assert.equal(plan.marginBinding, false);
  assert.equal(plan.marginCapHedgeCap, null);
  near(plan.adjustCap, plan.recommendedHedgeCap, 1e-9, '调整量');

  const at10 = plan.stress.find(r => r.multiple === 10);
  assert.ok(at10 && at10.isTolerance && at10.expanded);
  near(at10.recommendedNetUsd, 0, 1e-6, '10 倍净变动');
  near(at10.ytTotal, 206_300_000, 1e-3, '10 倍全网规模');
  const at1 = plan.stress.find(r => r.multiple === 1);
  assert.ok(at1 && !at1.expanded);
  near(at1.recommendedNetUsd, 0, 1e-9, '1 倍净变动');
  near(at1.unhedgedNetUsd, 0, 1e-9, '1 倍不对冲');
});

test('途中最大回撤出现在扩容前一刻，金额等于未来层空单在该倍数的亏损', () => {
  const plan = buildCapYtHedgePlan(BASE, K10);
  const edge = 65_000_000 / 20_630_000;
  near(plan.worstPumpMultiple, edge, 1e-6, '最差倍数');
  near(plan.worstPumpNetUsd, -plan.recommendedFutureCap * (edge - 1) * 0.127, 0.01, '最大回撤');
  assert.ok(plan.worstPumpNetUsd < 0);
});

test('保证金按扛到容错倍数估算，预算不足时压低建议空单', () => {
  const free = buildCapYtHedgePlan(BASE, K10);
  near(free.marginPerCapUsd, 0.127 * (10 * 1.05 - 1), 1e-12, '每 CAP 保证金');
  near(free.requiredMarginRecommendedUsd, free.recommendedHedgeCap * free.marginPerCapUsd, 1e-6, '建议量保证金');

  const capped = buildCapYtHedgePlan({ ...BASE, hedgedCap: 100_000 }, { pumpMultiple: 10, marginBudgetUsd: 50_000 });
  near(capped.marginCapHedgeCap, 50_000 / capped.marginPerCapUsd, 1e-9, '预算上限');
  assert.equal(capped.marginBinding, true);
  near(capped.recommendedHedgeCap, capped.marginCapHedgeCap, 1e-9, '受限建议量');
  assert.ok(capped.recommendedHedgeCap < capped.targetHedgeCap);
  assert.ok(capped.adjustCap < 0, '当前空单超出预算可承受量时应提示减空');
  near(capped.currentLiquidationMultiple, (50_000 / (100_000 * 0.127) + 1) / 1.05, 1e-9, '触及维持保证金倍数');
  near(capped.requiredMarginCurrentUsd, 100_000 * capped.marginPerCapUsd, 1e-6, '当前空单保证金');

  const roomy = buildCapYtHedgePlan(BASE, { pumpMultiple: 10, marginBudgetUsd: 10_000_000 });
  assert.equal(roomy.marginBinding, false);
  near(roomy.recommendedHedgeCap, roomy.targetHedgeCap, 1e-9, '预算充足');
});

test('已扩容后币价上涨只带来稀释，未来层归零，只对冲已累计', () => {
  const plan = buildCapYtHedgePlan({ ...BASE, currentPoolCap: 25_000_000, ytTotal: 70_000_000 }, K10);
  near(plan.balancedFutureCap, plan.futureCapNow * 0.5, 1e-9, '扩容后均衡参考');
  near(plan.pumpSafeFutureCap, 0, 1e-6, '扩容后容错上限');
  near(plan.targetHedgeCap, 117_000, 1e-6, '只对冲已累计');
  assert.ok(plan.stress.every(r => r.expanded));
  near(plan.worstPumpNetUsd, 0, 1e-6, '无回撤');
});

test('下跌按 0.3 弹性流出且规模不低于本组持仓，到期后未来奖励为零', () => {
  const plan = buildCapYtHedgePlan(BASE, K10);
  const half = plan.stress.find(r => r.multiple === 0.5);
  near(half.ytTotal, 20_630_000 * Math.pow(0.5, 0.3), 1e-3, '下跌规模');
  assert.ok(half.futureCap > plan.futureCapNow);
  assert.ok(half.unhedgedNetUsd < 0 && half.recommendedNetUsd > half.unhedgedNetUsd);

  const whale = buildCapYtHedgePlan({ ...BASE, myYt: 20_000_000 }, K10);
  const quarter = whale.stress.find(r => r.multiple === 0.25);
  assert.ok(quarter.ytTotal >= 20_000_000);

  const ended = buildCapYtHedgePlan({ ...BASE, daysLeft: 0 }, K10);
  near(ended.futureCapNow, 0, 0, '到期未来奖励');
  near(ended.targetHedgeCap, 117_000, 0, '到期只剩已累计');
});

test('容错倍数决定压力表行与高亮，输入缺失时不出方案', () => {
  const k8 = buildCapYtHedgePlan(BASE, { pumpMultiple: 8, marginBudgetUsd: null });
  assert.deepEqual(k8.stress.map(r => r.multiple), [0.25, 0.5, 1, 2, 3, 5, 8]);
  assert.equal(k8.stress.filter(r => r.isTolerance).length, 1);
  const k4 = buildCapYtHedgePlan(BASE, { pumpMultiple: 4.5, marginBudgetUsd: null });
  assert.deepEqual(k4.stress.map(r => r.multiple), [0.25, 0.5, 1, 2, 3, 4.5]);
  const k20 = buildCapYtHedgePlan(BASE, { pumpMultiple: 20, marginBudgetUsd: null });
  assert.deepEqual(k20.stress.map(r => r.multiple), [0.25, 0.5, 1, 2, 3, 5, 8, 10, 20]);
  assert.ok(k20.pumpSafeFutureCap < buildCapYtHedgePlan(BASE, K10).pumpSafeFutureCap);

  assert.equal(buildCapYtHedgePlan({ ...BASE, capPriceUsd: null }, K10), null);
  assert.equal(buildCapYtHedgePlan({ ...BASE, ytTotal: null }, K10), null);
  assert.equal(buildCapYtHedgePlan({ ...BASE, cumulativeCapAllocated: null }, K10), null);
  assert.equal(buildCapYtHedgePlan({ ...BASE, accruedCap: Number.NaN }, K10), null);
  assert.equal(buildCapYtHedgePlan(BASE, { pumpMultiple: 1, marginBudgetUsd: null }), null);
});

test('parseHedgePlanDrafts 校验倍数与预算，空倍数回落默认值', () => {
  assert.deepEqual(parseHedgePlanDrafts('', ''), { ok: true, params: { pumpMultiple: CAP_YT_PUMP_MULTIPLE_DEFAULT, marginBudgetUsd: null } });
  assert.deepEqual(parseHedgePlanDrafts(' 8 ', ' 50000 '), { ok: true, params: { pumpMultiple: 8, marginBudgetUsd: 50_000 } });
  assert.equal(parseHedgePlanDrafts('1', '').ok, false);
  assert.equal(parseHedgePlanDrafts('abc', '').ok, false);
  assert.equal(parseHedgePlanDrafts('51', '').ok, false);
  assert.equal(parseHedgePlanDrafts('10', '0').ok, false);
  assert.equal(parseHedgePlanDrafts('10', '-5').ok, false);
  assert.equal(parseHedgePlanDrafts('10', 'x').ok, false);
});

test('capYtHedgePlanInputFromSnapshot 只取测算所需字段，全网规模换成含本组实时持仓的口径', () => {
  const snap = {
    position: { accruedCap: 5, totalEffectiveYt: 7, totalEligibleYt: 4, expectedRemainingCap: 1 },
    campaign: {
      ytTotal: 11, cumulativeCapAllocated: 13, currentPoolCap: 15, basePoolCap: 15, expandedPoolCap: 25,
      expansionThresholdYt: 65, daysLeft: 3,
    },
    market: { capPriceUsd: 0.1 },
    hedge: { totalHedgedCap: 2 },
  };
  assert.deepEqual(capYtHedgePlanInputFromSnapshot(snap), {
    accruedCap: 5, myYt: 7, ytTotal: 14, cumulativeCapAllocated: 13, currentPoolCap: 15, basePoolCap: 15,
    expandedPoolCap: 25, expansionThresholdYt: 65, daysLeft: 3, capPriceUsd: 0.1, hedgedCap: 2,
  });
  assert.equal(capYtHedgePlanInputFromSnapshot({ ...snap, campaign: { ...snap.campaign, ytTotal: null } }).ytTotal, null);
  assert.equal(capYtHedgePlanInputFromSnapshot({ ...snap, position: { ...snap.position, expectedRemainingCap: null } }).ytTotal, null, '快照判定预测不可用时不出方案');
  assert.equal(capYtHedgePlanInputFromSnapshot({ ...snap, position: { ...snap.position, totalEligibleYt: 30 } }).ytTotal, null, '口径算出非正规模时不出方案');
  assert.equal(capYtHedgePlanInputFromSnapshot({ ...snap, position: { ...snap.position, totalEligibleYt: undefined } }).ytTotal, null, '资格量缺失时不出方案');
});

test('边界：无持仓、规模小于本组、池已扩容但规模回落、非整数倍数叠加保证金限制', () => {
  const none = buildCapYtHedgePlan({ ...BASE, myYt: 0 }, K10);
  near(none.futureCapNow, 0, 0, '无持仓未来奖励');
  near(none.targetHedgeCap, 117_000, 0, '无持仓只剩已累计');
  assert.ok(none.stress.every(r => Number.isFinite(r.recommendedNetUsd) && Number.isFinite(r.ytTotal)));

  const small = buildCapYtHedgePlan({ ...BASE, ytTotal: 500_000 }, K10);
  near(small.futureCapNow, 15_000_000 - 2_424_000, 1e-6, '规模按本组持仓托底');

  const fellBack = buildCapYtHedgePlan({ ...BASE, currentPoolCap: 25_000_000 }, K10);
  assert.ok(fellBack.stress.every(r => r.expanded), '已扩容的池不随规模回落缩回');
  near(fellBack.futureCapNow, (25_000_000 - 2_424_000) * 1_000_000 / 20_630_000, 1e-6, '扩容池当前预期');
  near(fellBack.pumpSafeFutureCap, 0, 1e-6, '已扩容无容错余量');

  const free = buildCapYtHedgePlan(BASE, { pumpMultiple: 4.5, marginBudgetUsd: null });
  const tight = buildCapYtHedgePlan(BASE, { pumpMultiple: 4.5, marginBudgetUsd: 30_000 });
  assert.equal(tight.marginBinding, true);
  assert.ok(tight.recommendedHedgeCap < 117_000, '预算连已累计层都盖不住');
  assert.ok(free.worstPumpNetUsd < 0);
  near(tight.worstPumpNetUsd, 0, 1e-9, '空单少于已累计时上涨途中不回撤');
  assert.ok(tight.stress.find(r => r.multiple === 4.5).recommendedNetUsd > 0);
});
