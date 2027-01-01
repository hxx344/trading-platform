import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createCapYtFeed } from '../../src/cap-yt/feed.ts';
import { CAP_YT_CAMPAIGN } from '../../src/cap-yt/contracts.ts';
import {
  buildCapYtExpirySchedule,
  buildCapYtHedgeGrid,
  buildCapYtHedgePlan,
  CAP_YT_CUSTOM_YT_M_MAX,
  CAP_YT_CUSTOM_YT_M_MIN,
  CAP_YT_DILUTION_SCENARIO_DEFAULT,
  CAP_YT_DILUTION_SCENARIOS,
  CAP_YT_EXPIRY_GAMMA_DEFAULT,
  CAP_YT_EXPIRY_TOLERANCE_FLOOR,
  CAP_YT_HEDGE_MODE_DEFAULT,
  CAP_YT_PUMP_MULTIPLE_DEFAULT,
  capYtEffectiveTolerance,
  capYtExpiryTargetRatio,
  capYtHedgePlanInputFromSnapshot,
  capYtTimeScaledMultiple,
  capYtToleranceFloor,
  decodeHedgePlanDrafts,
  DEFAULT_HEDGE_PLAN_DRAFTS,
  formatCapYtDilutionTag,
  formatCapYtScaleM,
  normalizeDilutionScenario,
  parseHedgePlanDrafts,
  summarizeCapYtHedgeAction,
  validateCapYtDilutionTarget,
} from '../src/cap-yt/cap-yt-hedge-plan.ts';

const BASE = {
  accruedCap: 117_000,
  myYt: 1_000_000,
  ytTotal: 20_630_000,
  cumulativeCapAllocated: 2_424_000,
  currentPoolCap: 15_000_000,
  basePoolCap: 15_000_000,
  expandedPoolCap: 25_000_000,
  expansionThresholdUsd: 65_000_000,
  totalTvlUsd: 20_630_000,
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

const D = { multiple: '', budget: '', anchor: 'relative', anchorPrice: '' };

test('parseHedgePlanDrafts 校验倍数、预算、锚定价、稀释情景与模式/曲线档位，空值与旧草稿安全回落默认', () => {
  assert.deepEqual(parseHedgePlanDrafts(D), {
    ok: true,
    params: {
      mode: CAP_YT_HEDGE_MODE_DEFAULT,
      gamma: CAP_YT_EXPIRY_GAMMA_DEFAULT,
      dilution: CAP_YT_DILUTION_SCENARIO_DEFAULT,
      targetYtTotal: null, targetTvlUsd: null,
      baseMultiple: CAP_YT_PUMP_MULTIPLE_DEFAULT,
      anchor: 'relative',
      anchorPriceUsd: null,
      marginBudgetUsd: null,
    },
  });
  assert.deepEqual(parseHedgePlanDrafts({ ...D, mode: 'pump', gamma: 0.5, dilution: '50m', multiple: ' 8 ', budget: ' 50000 ' }), {
    ok: true,
    params: {
      mode: 'pump',
      gamma: 0.5,
      dilution: '50m',
      targetYtTotal: 50_000_000, targetTvlUsd: null,
      baseMultiple: 8,
      anchor: 'relative',
      anchorPriceUsd: null,
      marginBudgetUsd: 50_000,
    },
  });
  assert.equal(parseHedgePlanDrafts({ ...D, mode: 'bogus', gamma: 2, dilution: 'bogus' }).params.mode, 'expiry');
  assert.equal(parseHedgePlanDrafts({ ...D, mode: 'bogus', gamma: 2, dilution: 'bogus' }).params.gamma, 1);
  assert.equal(parseHedgePlanDrafts({ ...D, mode: 'bogus', gamma: 2, dilution: 'bogus' }).params.dilution, 'current');
  assert.equal(parseHedgePlanDrafts({ ...D, mode: 'bogus', gamma: 2, dilution: 'bogus' }).params.targetYtTotal, null);
  assert.equal(parseHedgePlanDrafts({ ...D, gamma: 0 }).params.gamma, 0);
  assert.equal(parseHedgePlanDrafts({ ...D, multiple: '1' }).ok, false);
  assert.equal(parseHedgePlanDrafts({ ...D, multiple: 'abc' }).ok, false);
  assert.equal(parseHedgePlanDrafts({ ...D, multiple: '51' }).ok, false);
  assert.equal(parseHedgePlanDrafts({ ...D, budget: '0' }).ok, false);
  assert.equal(parseHedgePlanDrafts({ ...D, budget: '-5' }).ok, false);
  assert.equal(parseHedgePlanDrafts({ ...D, budget: 'x' }).ok, false);
  // 相对锚忽略残留的锚定价；绝对锚必须有合法锚定价
  assert.equal(parseHedgePlanDrafts({ ...D, anchorPrice: 'junk' }).ok, true);
  assert.deepEqual(parseHedgePlanDrafts({ ...D, anchor: 'absolute', anchorPrice: ' 0.127 ' }).params, {
    mode: 'expiry',
    gamma: 1,
    dilution: 'current',
    targetYtTotal: null, targetTvlUsd: null,
    baseMultiple: 10,
    anchor: 'absolute',
    anchorPriceUsd: 0.127,
    marginBudgetUsd: null,
  });
  assert.equal(parseHedgePlanDrafts({ ...D, anchor: 'absolute' }).ok, false);
  assert.equal(parseHedgePlanDrafts({ ...D, anchor: 'absolute', anchorPrice: '0' }).ok, false);
  assert.equal(parseHedgePlanDrafts({ ...D, anchor: 'absolute', anchorPrice: 'x' }).ok, false);
  assert.equal(parseHedgePlanDrafts({ ...D, anchor: 'bogus' }).params.anchor, 'relative');

  // 稀释情景预设与自定义百万 YT 校验：非自定义档忽略残留非法 customYtM
  assert.equal(parseHedgePlanDrafts({ ...D, dilution: 'current', customYtM: 'junk' }).ok, true);
  assert.equal(parseHedgePlanDrafts({ ...D, dilution: '65m_25m', customYtM: '0' }).params.targetYtTotal, 65_000_000);
  assert.equal(parseHedgePlanDrafts({ ...D, dilution: 'custom', customYtM: ' 40 ' }).params.targetYtTotal, 40_000_000);
  assert.equal(parseHedgePlanDrafts({ ...D, dilution: 'custom', customYtM: String(CAP_YT_CUSTOM_YT_M_MIN) }).params.targetYtTotal, 10_000);
  assert.equal(parseHedgePlanDrafts({ ...D, dilution: 'custom', customYtM: String(CAP_YT_CUSTOM_YT_M_MAX) }).params.targetYtTotal, 1_000_000_000);
  for (const bad of ['', '   ', '0', '-5', '0.005', '1001', '50000000', 'abc', 'Infinity']) {
    const res = parseHedgePlanDrafts({ ...D, dilution: 'custom', customYtM: bad });
    assert.equal(res.ok, false, `非法自定义目标应拒绝: ${bad}`);
    assert.match(res.error, /百万 YT/);
  }
});

test('时间维度：容错倍数按剩余天数开方收缩，90 天等于所填倍数，不低于下限', () => {
  near(capYtTimeScaledMultiple(10, 90), 10, 1e-12, '90 天');
  near(capYtTimeScaledMultiple(10, 22.5), Math.sqrt(10), 1e-12, '22.5 天');
  near(capYtTimeScaledMultiple(10, 30), Math.pow(10, Math.sqrt(1 / 3)), 1e-12, '30 天');
  assert.ok(capYtTimeScaledMultiple(10, 111) > 10);
  near(capYtTimeScaledMultiple(10, 7), 2, 0, '7 天 10^0.279≈1.9 取下限 2');
  near(capYtTimeScaledMultiple(10, 0), 2, 0, '到期取下限');
  near(capYtTimeScaledMultiple(10, -3), 2, 0, '过期取下限');
  near(capYtTimeScaledMultiple(10, Number.NaN), 2, 0, '天数无效取下限');
  near(capYtTimeScaledMultiple(1.5, 1), 1.5, 0, '所填倍数小于 2 时下限取所填值');
  assert.ok(capYtTimeScaledMultiple(10, 60) > capYtTimeScaledMultiple(10, 30));
});

test('价格维度：相对锚不随币价变，绝对锚的倍数 = 上限 / 现价，到顶后退回下限并标记', () => {
  const rel = { baseMultiple: 10, anchor: 'relative', anchorPriceUsd: null, marginBudgetUsd: null };
  const abs = { baseMultiple: 10, anchor: 'absolute', anchorPriceUsd: 0.1, marginBudgetUsd: null };
  for (const price of [0.05, 0.1, 0.3]) {
    const t = capYtEffectiveTolerance(rel, 90, price);
    near(t.multiple, 10, 1e-12, '相对锚');
    assert.equal(t.ceilingPriceUsd, null);
    assert.equal(t.ceilingExceeded, false);
  }
  const at = capYtEffectiveTolerance(abs, 90, 0.1);
  near(at.ceilingPriceUsd, 1, 1e-12, '上限');
  near(at.multiple, 10, 1e-12, '现价等于锚定价');
  near(capYtEffectiveTolerance(abs, 90, 0.25).multiple, 4, 1e-12, '涨 2.5 倍后只需再扛 4 倍');
  near(capYtEffectiveTolerance(abs, 90, 0.05).multiple, 20, 1e-12, '跌一半后要扛 20 倍');
  const near1 = capYtEffectiveTolerance(abs, 90, 0.8);
  near(near1.multiple, 2, 0, '离上限不足 2 倍取下限');
  assert.equal(near1.ceilingExceeded, false);
  const over = capYtEffectiveTolerance(abs, 90, 1.2);
  near(over.multiple, 2, 0, '超上限取下限');
  assert.equal(over.ceilingExceeded, true);
  // 时间与价格叠加：22.5 天时上限 = 0.1 × √10
  near(capYtEffectiveTolerance(abs, 22.5, 0.1).ceilingPriceUsd, 0.1 * Math.sqrt(10), 1e-12, '时间收缩后的上限');
  // 锚定价缺失或现价无效时按相对锚处理
  near(capYtEffectiveTolerance({ ...abs, anchorPriceUsd: null }, 90, 0.1).multiple, 10, 1e-12, '缺锚定价');
  assert.equal(capYtEffectiveTolerance(abs, 90, 0).ceilingPriceUsd, null);
});

test('时间 × 价格表：已累计线性外推，比例随时间上升，绝对锚下随币价上升、相对锚下随币价下降', () => {
  const state = { accruedCap: 124_000, futureCapNow: 610_000, daysLeft: 93.6, capPriceUsd: 0.127 };
  const relP = { baseMultiple: 10, anchor: 'relative', anchorPriceUsd: null, marginBudgetUsd: 30_000 };
  const absP = { ...relP, anchor: 'absolute', anchorPriceUsd: 0.127 };
  const rel = buildCapYtHedgeGrid(state, relP);
  assert.deepEqual(rel.priceMultiples, [0.5, 1, 2, 3]);
  assert.deepEqual(rel.rows.map(r => r.daysLeft), [93.6, 60, 30, 14, 7]);
  assert.deepEqual(rel.rows.map(r => r.isNow), [true, false, false, false, false]);
  near(rel.rows[0].accruedCap, 124_000, 1e-9, '现在的已累计');
  near(rel.rows[2].accruedCap, 124_000 + 610_000 * (93.6 - 30) / 93.6, 1e-6, '剩 30 天的已累计');

  const cell = (g, d, m) => g.rows.find(r => r.daysLeft === d).cells.find(c => c.priceMultiple === m);
  const k30 = Math.pow(10, Math.sqrt(30 / 90));
  const c = cell(rel, 30, 1);
  near(c.toleranceMultiple, k30, 1e-12, '剩 30 天的倍数');
  near(c.marginPerCapUsd, 0.127 * (k30 * 1.05 - 1), 1e-12, '每 CAP 保证金');
  near(c.requiredMarginUsd, rel.rows[2].accruedCap * c.marginPerCapUsd, 1e-6, '全额所需保证金');
  near(c.hedgeRatioPct, 30_000 / c.requiredMarginUsd * 100, 1e-9, '可对冲比例');
  assert.ok(cell(rel, 30, 2).hedgeRatioPct < c.hedgeRatioPct, '相对锚：币价越高比例越低');
  assert.ok(cell(rel, 7, 1).hedgeRatioPct > cell(rel, 30, 1).hedgeRatioPct, '越临近到期比例越高');

  const abs = buildCapYtHedgeGrid(state, absP);
  near(cell(abs, 30, 1).hedgeRatioPct, c.hedgeRatioPct, 1e-9, '绝对锚在锚定价处与相对锚一致');
  const k60 = Math.pow(10, Math.sqrt(60 / 90));
  near(cell(abs, 60, 2).marginPerCapUsd, 1.05 * 0.127 * k60 - 0.254, 1e-12, '每 CAP 保证金 = 1.05 × 上限 − 现价');
  assert.ok(cell(abs, 60, 2).hedgeRatioPct > cell(abs, 60, 1).hedgeRatioPct, '绝对锚：币价越高比例越高');
  const a2 = cell(abs, 30, 2);
  near(a2.toleranceMultiple, 2, 0, '剩 30 天上限约 3.78 倍，2 倍价格处离上限不足 2 倍，取下限');
  near(a2.marginPerCapUsd, 0.254 * (2 * 1.05 - 1), 1e-12, '下限倍数下的每 CAP 保证金');
  assert.ok(a2.hedgeRatioPct > cell(abs, 30, 1).hedgeRatioPct);
  assert.equal(cell(abs, 14, 3).ceilingExceeded, true, '剩 14 天上限约 2.48 倍，3 倍价格已超上限');
  assert.equal(cell(abs, 30, 3).ceilingExceeded, false);

  const rich = buildCapYtHedgeGrid(state, { ...relP, marginBudgetUsd: 1e9 });
  assert.ok(rich.rows.every(r => r.cells.every(x => x.hedgeRatioPct === 100)), '比例封顶 100%');
  const noBudget = buildCapYtHedgeGrid(state, { ...relP, marginBudgetUsd: null });
  assert.ok(noBudget.rows.every(r => r.cells.every(x => x.hedgeRatioPct === null && x.requiredMarginUsd > 0)));
  const zero = buildCapYtHedgeGrid({ ...state, accruedCap: 0, futureCapNow: 0 }, relP);
  assert.equal(zero.rows[0].cells[0].hedgeRatioPct, 100, '无已累计时视为已全额');

  assert.deepEqual(buildCapYtHedgeGrid({ ...state, daysLeft: 20 }, relP).rows.map(r => r.daysLeft), [20, 14, 7]);
  assert.deepEqual(buildCapYtHedgeGrid({ ...state, daysLeft: 7.2 }, relP).rows.map(r => r.daysLeft), [7.2]);
  assert.equal(buildCapYtHedgeGrid({ ...state, daysLeft: 0 }, relP), null);
  assert.equal(buildCapYtHedgeGrid({ ...state, capPriceUsd: 0 }, relP), null);
});

test('capYtHedgePlanInputFromSnapshot 只取测算所需字段，全网规模换成含本组实时持仓的口径', () => {
  const live = { ok: true, at: 1000, error: null };
  const snap = {
    generatedAt: 1000, staleAfterMs: 180_000,
    storage: { degraded: false },
    assetStatus: { enabled: true, imported: true, evmWalletCount: 1, positionsStatus: 'ok' },
    wallets: [{}],
    sources: { cap: live, asset: live, rpc: live, price: live, positions: live },
    position: { accruedCap: 5, totalEffectiveYt: 7, totalEligibleYt: 4, expectedRemainingCap: 1 },
    campaign: {
      ytTotal: 11, cumulativeCapAllocated: 13, currentPoolCap: 15, basePoolCap: 15, expandedPoolCap: 25,
      expansionThresholdUsd: 65, daysLeft: 3,
    },
    market: { capPriceUsd: 0.1 },
    hedge: { totalHedgedCap: 2 },
  };
  assert.deepEqual(capYtHedgePlanInputFromSnapshot(snap), {
    accruedCap: 5, myYt: 7, ytTotal: 14, cumulativeCapAllocated: 13, currentPoolCap: 15, basePoolCap: 15,
    expandedPoolCap: 25, expansionThresholdUsd: 65, totalTvlUsd: null, daysLeft: 3, capPriceUsd: 0.1, hedgedCap: 2,
  });
  assert.equal(capYtHedgePlanInputFromSnapshot({ ...snap, campaign: { ...snap.campaign, ytTotal: null } }).ytTotal, null);
  assert.equal(capYtHedgePlanInputFromSnapshot({ ...snap, position: { ...snap.position, expectedRemainingCap: null } }).ytTotal, null, '快照判定预测不可用时不出方案');
  assert.equal(capYtHedgePlanInputFromSnapshot({ ...snap, position: { ...snap.position, totalEligibleYt: 30 } }).ytTotal, null, '口径算出非正规模时不出方案');
  assert.equal(capYtHedgePlanInputFromSnapshot({ ...snap, position: { ...snap.position, totalEligibleYt: undefined } }).ytTotal, null, '资格量缺失时不出方案');
});

function planFixture(t) {
  const state = {
    now: CAP_YT_CAMPAIGN.startMs + 86_400_000,
    wallet: 'ready', positions: 'live', price: 'live', priceAge: 0, positionsAge: 0, qty: 50_000,
  };
  const iso = () => new Date(state.now).toISOString();
  const address = '0x' + 'ab'.repeat(20);
  const feed = createCapYtFeed({
    now: () => state.now,
    readEvmWallets: async () => {
      if (state.wallet === 'error') throw new Error('wallet unavailable');
      return {
        imported: state.wallet !== 'missing',
        wallets: state.wallet === 'ready' ? [{ id: 'wallet', name: '测试', label: 'abab', address, unreadable: false }] : [],
      };
    },
    readAssetPositions: async () => {
      if (state.positions === 'failed') throw new Error('positions unavailable');
      return {
        schemaVersion: 1, generatedAt: iso(),
        exchanges: [{
          id: 'okx', accounts: [{ configured: true, scopes: [{ id: 'SWAP', status: 'error', error: 'offline', positions: [] }] }],
        }, {
          id: 'binance', accounts: [{ configured: state.positions !== 'unconfigured', id: 'default', name: '测试', scopes: [
            { id: 'cm', status: 'error', positions: [] },
            {
              id: 'pm-um', label: '组合保证金 USDⓈ-M', status: state.positions, error: null,
              fetchedAt: new Date(state.now - state.positionsAge).toISOString(),
              positions: [{
                id: 'pos', symbol: 'CAPUSDT', instrumentId: 'CAPUSDT', side: 'short', quantity: '20000', quantityUnit: 'CAP',
                sourceUpdatedAt: new Date(state.now - 86_400_000).toISOString(),
              }],
            },
          ] }],
        }],
      };
    },
    clients: {
      async fetchOnchainYt(addresses) {
        return { endpointLabel: 'mock', totalSupply: 20_000_000, blockTimestamp: state.now, balances: new Map(addresses.map(a => [a, state.qty])) };
      },
      async fetchCapCampaign() {
        return { ...CAP_YT_CAMPAIGN, asOf: iso(), capTotal: 15_000_000, ytTotal: 16_000_000, cumulativeCapAllocated: 100_000 };
      },
      async fetchCapAccount() {
        return { asOf: iso(), ytBalance: state.qty, ytTotal: 16_000_000, cumulativeCapAllocated: state.qty / 10 };
      },
      async fetchPendleMarket() { return { ytPriceUsd: 0.04, ptPriceUsd: 0.96 }; },
      async fetchCapPriceAndFunding() {
        if (state.price === 'failed') throw new Error('price unavailable');
        const value = state.price === 'rateOnly' ? null : 0.1;
        return {
          capPriceUsd: value, capPriceSource: 'Gate', capPriceAt: value === null ? null : state.now - state.priceAge,
          funding: [{
            venue: 'Gate', updatedAt: state.now - state.priceAge, markPriceUsd: value,
            fundingRatePeriod: state.price === 'priceOnly' ? null : 0, fundingAt: state.now - 100,
          }],
          errors: [],
        };
      },
    },
  });
  t.after(() => feed.close());
  const plan = (snap, at = snap.generatedAt) => buildCapYtHedgePlan(capYtHedgePlanInputFromSnapshot(snap, at), K10);
  const poll = async changes => {
    state.now += 1_000;
    Object.assign(state, changes);
    return feed.pollOnce();
  };
  return { state, feed, poll, plan };
}

test('价格与资金费分别计时，价格失效时无建议，只有有效新价能恢复', async t => {
  const { state, poll, plan } = planFixture(t);
  const first = await poll({ priceAge: 40_000 });
  assert.ok(plan(first));
  assert.equal(first.sources.price.at, state.now - 40_000);
  assert.equal(first.sources.funding.at, state.now - 100);
  const down = await poll({ price: 'failed' });
  assert.equal(down.sources.price.ok, false);
  assert.equal(down.sources.funding.ok, false);
  assert.equal(plan(down), null);
  const rates = await poll({ price: 'rateOnly' });
  assert.equal(rates.sources.funding.ok, true, '零费率有效');
  assert.equal(rates.sources.price.at, first.sources.price.at);
  assert.equal(rates.sources.price.ok, false);
  assert.equal(plan(rates), null);
  for (const priceAge of [-1, 180_001]) {
    const bad = await poll({ price: 'live', priceAge });
    assert.equal(bad.sources.price.ok, false);
    assert.equal(plan(bad), null);
  }
  const replay = await poll({ price: 'priceOnly', priceAge: state.now + 1000 - first.sources.price.at });
  assert.equal(plan(replay), null, '读回失败前的同一报价不能恢复');
  const back = await poll({ price: 'priceOnly', priceAge: 0 });
  assert.equal(back.sources.funding.ok, false);
  assert.equal(back.sources.funding.at, rates.sources.funding.at + 2_000);
  assert.ok(plan(back));
  state.now += 180_000;
  const nearExpiry = await poll({ priceAge: 179_999 });
  assert.ok(plan(nearExpiry));
  assert.equal(plan(nearExpiry, state.now + 2), null, '页面等待轮询时价格也会到期');
  assert.equal(plan({ ...back, sources: { ...back.sources, price: { ...back.sources.price, ok: false } } }), null, '非空旧价不可重用');
});

test('自动持仓只按 Binance USDⓈ-M 采样过期，其他所与币本位异常不影响，失败、旧缓存与手工写入不续期', async t => {
  const { state, feed, poll, plan } = planFixture(t);
  feed.saveManualHedge({ venue: '外部', qty: 1000, entryPriceUsd: null, note: '' });
  const live = await poll({ positionsAge: 89_000 });
  assert.equal(plan(live).currentHedgeCap, 21_000);
  assert.equal(plan({ ...live, storage: { degraded: true } }), null, '本地手动对冲不可读时不能假定为零');
  assert.equal(plan(live, state.now + 1000), null);
  state.now += 1000;
  assert.equal(plan(feed.view()), null);
  const failed = await poll({ positions: 'failed' });
  assert.equal(failed.sources.positions.ok, false);
  assert.equal(failed.hedge.autoShortCap, 0, '自动持仓源失败时剔除陈旧自动空单（#42 P2-17）');
  assert.equal(failed.hedge.manualShortCap, 1000);
  assert.equal(plan(failed), null);
  assert.equal(plan(feed.saveManualHedge({ venue: '手动', qty: 500, entryPriceUsd: null, note: '' })), null);
  for (const positions of ['stale', 'error', 'loading']) assert.equal(plan(await poll({ positions, positionsAge: 0 })), null);
  for (const positionsAge of [-1, 90_000]) assert.equal(plan(await poll({ positions: 'live', positionsAge })), null);
  assert.equal(plan(await poll({ positionsAge: 0 })).currentHedgeCap, 21_500);
  await poll({ positions: 'failed' });
  assert.equal(plan(await poll({ positions: 'live', positionsAge: 2000 })), null, '旧持仓缓存需要新采样才能恢复');
  assert.equal(plan(await poll({ positions: 'unconfigured' })).currentHedgeCap, 1500, '未配置 Binance 时即使有其他交易所也仅计手动');
});

test('未导入和未配置钱包无调整建议，新增、读取失败、恢复、删除与确认零余额分别处理', async t => {
  const { feed, poll, plan } = planFixture(t);
  feed.saveManualHedge({ venue: '外部', qty: 1000, entryPriceUsd: null, note: '' });
  for (const positions of ['live', 'unconfigured']) {
    for (const wallet of ['missing', 'empty']) {
      const snap = await poll({ wallet, positions });
      assert.equal(snap.position.expectedRemainingCap, null);
      assert.equal(snap.hedge.totalHedgedCap, positions === 'live' ? 21_000 : 1000);
      assert.equal(plan(snap), null);
    }
    const ready = await poll({ wallet: 'ready', qty: 50_000 });
    assert.ok(plan(ready));
    assert.equal(plan({ ...ready, wallets: [], assetStatus: { ...ready.assetStatus, evmWalletCount: 0 } }), null);
    const failed = await poll({ wallet: 'error' });
    assert.equal(failed.wallets.length, 1);
    assert.equal(plan(failed), null);
    const zero = await poll({ wallet: 'ready', qty: 0 });
    assert.equal(zero.position.expectedRemainingCap, 0);
    assert.equal(plan(zero).adjustCap, -zero.hedge.totalHedgedCap);
    assert.equal(plan(await poll({ wallet: 'empty' })), null);
  }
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

test('临到期渐进模型：按个人累计进度 s^γ 只空已累计，零稀释反亏，且放宽尾盘容错底线至 1.5×', () => {
  assert.equal(capYtToleranceFloor('expiry'), CAP_YT_EXPIRY_TOLERANCE_FLOOR);
  assert.equal(capYtToleranceFloor('pump'), 2);
  // 7 天与 3 天不再被 2× 卡死；1 天与到期落到 1.5× 底线
  near(capYtTimeScaledMultiple(10, 7, CAP_YT_EXPIRY_TOLERANCE_FLOOR), Math.pow(10, Math.sqrt(7 / 90)), 1e-12, '7 天放宽至 ~1.90×');
  near(capYtTimeScaledMultiple(10, 3, CAP_YT_EXPIRY_TOLERANCE_FLOOR), Math.pow(10, Math.sqrt(3 / 90)), 1e-12, '3 天放宽至 ~1.52×');
  near(capYtTimeScaledMultiple(10, 1, CAP_YT_EXPIRY_TOLERANCE_FLOOR), 1.5, 0, '1 天底线 1.5×');
  near(capYtTimeScaledMultiple(10, 0, CAP_YT_EXPIRY_TOLERANCE_FLOOR), 1.5, 0, '到期底线 1.5×');
  // 显式拦截 0^0，避免刚买入已累计为 0 时 γ=0 误出 100%
  assert.equal(capYtExpiryTargetRatio(0, 0), 0);
  assert.equal(capYtExpiryTargetRatio(0, 0.5), 0);
  assert.equal(capYtExpiryTargetRatio(0, 1), 0);
  assert.equal(capYtExpiryTargetRatio(Number.NaN, 0), 0);
  assert.equal(capYtExpiryTargetRatio(0.4, 0), 1);
  near(capYtExpiryTargetRatio(0.25, 0.5), 0.5, 1e-12, 'γ=0.5');

  const p1 = buildCapYtHedgePlan(BASE, { pumpMultiple: 10, marginBudgetUsd: null, mode: 'expiry', gamma: 1 });
  const p05 = buildCapYtHedgePlan(BASE, { pumpMultiple: 10, marginBudgetUsd: null, mode: 'expiry', gamma: 0.5 });
  const p0 = buildCapYtHedgePlan(BASE, { pumpMultiple: 10, marginBudgetUsd: null, mode: 'expiry', gamma: 0 });
  assert.ok(p1 && p05 && p0);
  const s = BASE.accruedCap / (BASE.accruedCap + p1.futureCapNow);
  near(p1.accrualProgress, s, 1e-12, '个人累计进度');
  assert.equal(p1.recommendedFutureCap, 0, '绝不空未来');
  near(p1.accruedTargetRatio, s, 1e-12, 'γ=1 对已累计比');
  near(p1.targetHedgeCap, s * BASE.accruedCap, 1e-9, 'γ=1 目标空单');
  near(p05.targetHedgeCap, Math.sqrt(s) * BASE.accruedCap, 1e-9, 'γ=0.5 目标空单');
  near(p0.targetHedgeCap, BASE.accruedCap, 1e-9, 'γ=0 满空已累计');
  assert.ok(p1.targetHedgeCap < p05.targetHedgeCap && p05.targetHedgeCap < p0.targetHedgeCap);
  near(p1.totalTargetRatio, s * s, 1e-12, 'γ=1 占总量比等于 s²');
  near(p1.worstPumpNetUsd, 0, 1e-9, '上涨全程零稀释反亏');
  assert.ok(p1.stress.filter(r => r.multiple >= 1).every(r => r.recommendedNetUsd >= -1e-6));
  near(
    p1.requiredMarginToRewardRatio,
    p1.requiredMarginRecommendedUsd / ((BASE.accruedCap + p1.futureCapNow) * BASE.capPriceUsd),
    1e-12,
    '保证金占预期总奖励市值倍数',
  );

  // 刚买入尚未产生已累计奖励：即使 γ=0 且有微小预算，目标与建议空单也为 0
  const fresh = buildCapYtHedgePlan({ ...BASE, accruedCap: 0 }, { pumpMultiple: 10, marginBudgetUsd: 100, mode: 'expiry', gamma: 0 });
  assert.equal(fresh.accrualProgress, 0);
  assert.equal(fresh.accruedTargetRatio, 0);
  assert.equal(fresh.targetHedgeCap, 0);
  assert.equal(fresh.recommendedHedgeCap, 0);
  assert.equal(fresh.marginBinding, false);
  assert.equal(fresh.recommendedAccruedRatio, null);
  assert.equal(fresh.totalTargetRatio, 0);

  // 清仓 YT 仅剩已累计，或活动已到期：s = 1，所有 γ 均按 100% 已累计
  for (const gamma of [0, 0.5, 1]) {
    const cleared = buildCapYtHedgePlan({ ...BASE, myYt: 0 }, { pumpMultiple: 1.5, marginBudgetUsd: null, mode: 'expiry', gamma });
    near(cleared.accrualProgress, 1, 1e-12, '清仓 YT 进度 100%');
    near(cleared.targetHedgeCap, BASE.accruedCap, 1e-9, '清仓 YT 满空已累计');
    const matured = buildCapYtHedgePlan({ ...BASE, daysLeft: 0 }, { pumpMultiple: 1.5, marginBudgetUsd: null, mode: 'expiry', gamma });
    near(matured.accrualProgress, 1, 1e-12, '到期进度 100%');
    near(matured.targetHedgeCap, BASE.accruedCap, 1e-9, '到期满空已累计');
  }

  // 零持仓且零已累计：无 NaN，比例返回 null
  const zeroAll = buildCapYtHedgePlan({ ...BASE, accruedCap: 0, myYt: 0 }, { pumpMultiple: 10, marginBudgetUsd: null, mode: 'expiry', gamma: 1 });
  assert.equal(zeroAll.totalExpectedCap, 0);
  assert.equal(zeroAll.totalTargetRatio, null);
  assert.equal(zeroAll.recommendedTotalRatio, null);
  assert.equal(zeroAll.requiredMarginToRewardRatio, null);

  // 预算受限时压低建议空单，同时保留原目标空单
  const capped = buildCapYtHedgePlan(BASE, { pumpMultiple: 10, marginBudgetUsd: 1000, mode: 'expiry', gamma: 1 });
  assert.equal(capped.marginBinding, true);
  assert.ok(capped.recommendedHedgeCap < capped.targetHedgeCap);
  near(capped.requiredMarginRecommendedUsd, 1000, 1e-9, '受限时保证金等于预算');
});

test('buildCapYtExpirySchedule：按个人起点排日期节奏表，验证 UTC 日期、预算解绑、绝对锚超上限与边界', () => {
  const maturityAt = CAP_YT_CAMPAIGN.maturityMs; // 2027-03-18T00:00:00.000Z
  const baseParams = { baseMultiple: 10, anchor: 'relative', anchorPriceUsd: null, marginBudgetUsd: null, gamma: 1 };

  // 2026-12-18 刚买进（accruedCap = 0，剩 89.5 天）：今日 s = 0%（绝不是活动进度 20%），到期收敛至 100%
  const fresh = buildCapYtExpirySchedule(
    { accruedCap: 0, futureCapNow: 100_000, daysLeft: 89.5, maturityAt, capPriceUsd: 0.1 },
    baseParams,
  );
  assert.ok(fresh);
  assert.deepEqual(
    fresh.rows.map(r => r.dateUtc),
    ['2026-12-18', '2027-01-02', '2027-01-17', '2027-02-01', '2027-02-16', '2027-02-25', '2027-03-04', '2027-03-11', '2027-03-15', '2027-03-17', '2027-03-18'],
  );
  assert.equal(fresh.rows[0].isNow, true);
  assert.equal(fresh.rows[0].isMaturity, false);
  assert.equal(fresh.rows[0].progress, 0);
  assert.equal(fresh.rows[0].accruedTargetRatio, 0);
  assert.equal(fresh.rows[0].targetHedgeCap, 0);
  const last = fresh.rows[fresh.rows.length - 1];
  assert.equal(last.isMaturity, true);
  assert.equal(last.daysLeft, 0);
  near(last.progress, 1, 1e-12, '到期进度 100%');
  near(last.targetHedgeCap, 100_000, 1e-9, '到期全对冲');
  near(last.toleranceMultiple, 1.5, 0, '到期底线 1.5×');
  near(last.requiredMarginToRewardRatio, 1.05 * 1.5 - 1, 1e-12, '到期全对冲所需保证金为总奖 0.575×');
  // 7 天行容错倍数约为 1.90×（低于原 2× 下限）
  const d7 = fresh.rows.find(r => r.daysLeft === 7);
  near(d7.toleranceMultiple, Math.pow(10, Math.sqrt(7 / 90)), 1e-12, '剩 7 天容错倍数');

  // 固定保证金预算 10,000 USD（总奖 10,000 USD 的 1×）：中段 30 天（峰值 1.31×）受限，进入最后 7 天后自动解绑并达全对冲
  const budgeted = buildCapYtExpirySchedule(
    { accruedCap: 0, futureCapNow: 100_000, daysLeft: 89.5, maturityAt, capPriceUsd: 0.1 },
    { ...baseParams, marginBudgetUsd: 10_000 },
  );
  const d30 = budgeted.rows.find(r => r.daysLeft === 30);
  assert.equal(d30.marginBinding, true, '30 天峰值需 1.31× > 1×，受预算约束');
  near(d30.requiredMarginUsd, 10_000, 1e-6, '受限时所需保证金等于预算');
  assert.ok(d30.targetRequiredMarginUsd > 10_000, '保留目标所需保证金便于看出缺口');
  const d7b = budgeted.rows.find(r => r.daysLeft === 7);
  assert.equal(d7b.marginBinding, false, '剩 7 天仅需 ~0.85×，预算自动解绑');
  near(budgeted.rows[budgeted.rows.length - 1].recommendedHedgeCap, 100_000, 1e-9, '到期无受限达全对冲');

  // 绝对价格上限：当下未超上限，但随到期时间倍数收缩，未来节点触发超上限并回退 1.5× 底线
  const abs = buildCapYtExpirySchedule(
    { accruedCap: 20_000, futureCapNow: 80_000, daysLeft: 60, maturityAt, capPriceUsd: 0.2 },
    { baseMultiple: 10, anchor: 'absolute', anchorPriceUsd: 0.08, marginBudgetUsd: null, gamma: 1 },
  );
  assert.equal(abs.rows[0].ceilingExceeded, false, '60 天上限 0.08×6.55≈0.52 > 0.2');
  const absMat = abs.rows[abs.rows.length - 1];
  assert.equal(absMat.ceilingExceeded, true, '到期上限 0.08×1.5=0.12 <= 0.2 触发超上限');
  near(absMat.toleranceMultiple, 1.5, 0, '超上限回退 1.5× 底线');

  // 边界：已到期单行不重复、不足半天保留现在与到期两行、零奖励无 NaN、非法输入返回 null
  const matured = buildCapYtExpirySchedule(
    { accruedCap: 50_000, futureCapNow: 10_000, daysLeft: 0, maturityAt, capPriceUsd: 0.1 },
    baseParams,
  );
  assert.equal(matured.rows.length, 1);
  assert.equal(matured.rows[0].isNow, true);
  assert.equal(matured.rows[0].isMaturity, true);
  assert.equal(matured.rows[0].dateUtc, '2027-03-18');
  near(matured.rows[0].targetHedgeCap, 50_000, 1e-9, '到期忽略未来奖励，满空已累计');

  const finalHours = buildCapYtExpirySchedule(
    { accruedCap: 99_000, futureCapNow: 1_000, daysLeft: 0.3, maturityAt, capPriceUsd: 0.1 },
    baseParams,
  );
  assert.deepEqual(finalHours.rows.map(r => r.id), ['now', 'maturity']);
  assert.equal(finalHours.rows[0].dateUtc, '2027-03-17');
  assert.equal(finalHours.rows[1].dateUtc, '2027-03-18');

  const zeroReward = buildCapYtExpirySchedule(
    { accruedCap: 0, futureCapNow: 0, daysLeft: 30, maturityAt, capPriceUsd: 0.1 },
    baseParams,
  );
  assert.ok(zeroReward.rows.every(r => r.totalTargetRatio === null && r.requiredMarginToRewardRatio === null && Number.isFinite(r.recommendedHedgeCap)));

  assert.equal(buildCapYtExpirySchedule({ accruedCap: -1, futureCapNow: 100, daysLeft: 10, maturityAt, capPriceUsd: 0.1 }, baseParams), null);
  assert.equal(buildCapYtExpirySchedule({ accruedCap: 0, futureCapNow: 100, daysLeft: 10, maturityAt, capPriceUsd: 0 }, baseParams), null);
  assert.equal(buildCapYtExpirySchedule({ accruedCap: 0, futureCapNow: 100, daysLeft: 10, maturityAt, capPriceUsd: 0.1 }, { ...baseParams, baseMultiple: 1 }), null);
});

test('decodeHedgePlanDrafts 与 summarizeCapYtHedgeAction 处理草稿兜底与空方案严格隐藏', () => {
  assert.deepEqual(decodeHedgePlanDrafts(null), DEFAULT_HEDGE_PLAN_DRAFTS);
  assert.deepEqual(decodeHedgePlanDrafts('{bad json'), DEFAULT_HEDGE_PLAN_DRAFTS);
  assert.deepEqual(decodeHedgePlanDrafts(JSON.stringify({
    mode: 'pump',
    gamma: 0.5,
    dilution: '50m',
    customYtM: '42.5',
    multiple: '8',
    budget: '20000',
    anchor: 'absolute',
    anchorPrice: '0.12',
  })), {
    mode: 'pump',
    gamma: 0.5,
    dilution: '50m',
    customYtM: '42.5',
    multiple: '8',
    budget: '20000',
    anchor: 'absolute',
    anchorPrice: '0.12',
  });
  // 旧草稿缺少 dilution / customYtM 平滑回退到当前规模；超长字符串与未知字段回退默认
  assert.deepEqual(decodeHedgePlanDrafts(JSON.stringify({
    mode: 'expiry',
    gamma: 1,
    multiple: '10',
    budget: '',
    anchor: 'relative',
    anchorPrice: '',
  })), DEFAULT_HEDGE_PLAN_DRAFTS);
  assert.equal(decodeHedgePlanDrafts(JSON.stringify({ mode: 'other', gamma: 2, dilution: '999m', customYtM: '1'.repeat(20), multiple: '9'.repeat(20) })).multiple, DEFAULT_HEDGE_PLAN_DRAFTS.multiple);
  assert.equal(decodeHedgePlanDrafts(JSON.stringify({ dilution: '999m', customYtM: '1'.repeat(20) })).dilution, 'current');
  assert.equal(decodeHedgePlanDrafts(JSON.stringify({ dilution: '999m', customYtM: '1'.repeat(20) })).customYtM, '');
  assert.equal(normalizeDilutionScenario('custom'), 'custom');
  assert.equal(normalizeDilutionScenario('65m_25m'), '65m_25m');
  assert.equal(normalizeDilutionScenario(null), 'current');

  assert.equal(summarizeCapYtHedgeAction(null), null);
  assert.equal(summarizeCapYtHedgeAction({ adjustCap: Number.NaN }), null);
  assert.deepEqual(summarizeCapYtHedgeAction({ adjustCap: 0.4 }), { kind: 'balanced', qty: 0, tone: 'ok' });
  assert.deepEqual(summarizeCapYtHedgeAction({ adjustCap: -0.9 }), { kind: 'balanced', qty: 0, tone: 'ok' });
  assert.deepEqual(summarizeCapYtHedgeAction({ adjustCap: 12_500 }), { kind: 'add', qty: 12_500, tone: 'warn' });
  assert.deepEqual(summarizeCapYtHedgeAction({ adjustCap: -8_300 }), { kind: 'reduce', qty: 8_300, tone: 'info' });
});

test('固定目标全网 YT 稀释情景：与情景矩阵同口径联动 expiry/pump/节奏表，严格拦截非法与过时边界', async t => {
  // 1) 与快照情景矩阵 5 档预设 + 自定义档口径完全一致
  const fx = planFixture(t);
  const snap = await fx.poll();
  const input = capYtHedgePlanInputFromSnapshot(snap);
  for (const preset of CAP_YT_DILUTION_SCENARIOS) {
    const scenarioRow = snap.scenarios.find(s => s.id === preset.id);
    assert.ok(scenarioRow && scenarioRow.expectedTotalCap !== null, `快照应含情景 ${preset.id}`);
    const plan = buildCapYtHedgePlan(input, { pumpMultiple: 10, marginBudgetUsd: null, mode: 'expiry', gamma: 1, targetYtTotal: preset.yt, targetTvlUsd: preset.tvlUsd });
    assert.ok(plan, `情景 ${preset.id} 应生成方案`);
    assert.equal(plan.isDilutedBaseline, true);
    assert.equal(plan.effectiveYtTotal, preset.yt);
    assert.equal(plan.effectivePoolCap, scenarioRow.poolCap);
    near(plan.futureCapNow, scenarioRow.expectedRemainingCap, 0.02, `${preset.id} 未来奖励与情景矩阵一致`);
    near(plan.totalExpectedCap, scenarioRow.expectedTotalCap, 0.02, `${preset.id} 预期总奖励与情景矩阵一致`);
  }

  // 2) expiry 模式：50M 重度稀释抬升进度 s 与今日建议空单，且日期节奏表首行/到期行完全对齐
  const currentPlan = buildCapYtHedgePlan(BASE, { pumpMultiple: 10, marginBudgetUsd: null, mode: 'expiry', gamma: 1 });
  const diluted50m = buildCapYtHedgePlan(BASE, { pumpMultiple: 10, marginBudgetUsd: null, mode: 'expiry', gamma: 1, targetYtTotal: 50_000_000 });
  assert.ok(currentPlan && diluted50m);
  assert.equal(currentPlan.isDilutedBaseline, false);
  assert.equal(diluted50m.isDilutedBaseline, true);
  assert.equal(diluted50m.currentYtTotal, BASE.ytTotal);
  assert.equal(diluted50m.effectiveYtTotal, 50_000_000);
  assert.equal(diluted50m.effectivePoolCap, 15_000_000);
  const expected50mFuture = (15_000_000 - BASE.cumulativeCapAllocated) * BASE.myYt / 50_000_000;
  near(diluted50m.futureCapNow, expected50mFuture, 1e-6, '50M 稀释未来奖励');
  near(diluted50m.totalExpectedCap, BASE.accruedCap + expected50mFuture, 1e-6, '50M 稀释预期总奖励');
  assert.ok(diluted50m.totalExpectedCap < currentPlan.totalExpectedCap, '稀释后预期总奖励下降');
  assert.ok(diluted50m.accrualProgress > currentPlan.accrualProgress, '稀释后进度 s 抬升');
  assert.ok(diluted50m.targetHedgeCap > currentPlan.targetHedgeCap, '稀释后今日建议空单增加');
  near(diluted50m.worstPumpNetUsd, 0, 1e-9, '临到期渐进模式下稀释基准仍零稀释反亏');

  const sched50m = buildCapYtExpirySchedule(
    { accruedCap: diluted50m.accruedCap, futureCapNow: diluted50m.futureCapNow, daysLeft: BASE.daysLeft, maturityAt: CAP_YT_CAMPAIGN.maturityMs, capPriceUsd: BASE.capPriceUsd },
    { baseMultiple: 10, anchor: 'relative', anchorPriceUsd: null, marginBudgetUsd: null, gamma: 1 },
  );
  assert.ok(sched50m);
  near(sched50m.totalExpectedCap, diluted50m.totalExpectedCap, 1e-6, '日期节奏表预期总奖励对齐稀释值');
  near(sched50m.rows[0].progress, diluted50m.accrualProgress, 1e-12, '首行进度 s 对齐');
  near(sched50m.rows[0].targetHedgeCap, diluted50m.targetHedgeCap, 1e-6, '首行目标空单对齐');
  near(sched50m.rows[sched50m.rows.length - 1].accruedCap, diluted50m.totalExpectedCap, 1e-6, '到期行收敛至稀释后总奖');

  // pump 模式时间 × 价格双维度表同步采用稀释后 futureCapNow 外推未来已累计与保证金
  const gridCurrent = buildCapYtHedgeGrid(
    { accruedCap: currentPlan.accruedCap, futureCapNow: currentPlan.futureCapNow, daysLeft: BASE.daysLeft, capPriceUsd: BASE.capPriceUsd },
    { baseMultiple: 10, anchor: 'relative', anchorPriceUsd: null, marginBudgetUsd: null },
  );
  const grid50m = buildCapYtHedgeGrid(
    { accruedCap: diluted50m.accruedCap, futureCapNow: diluted50m.futureCapNow, daysLeft: BASE.daysLeft, capPriceUsd: BASE.capPriceUsd },
    { baseMultiple: 10, anchor: 'relative', anchorPriceUsd: null, marginBudgetUsd: null },
  );
  assert.ok(gridCurrent && grid50m);
  const g30Cur = gridCurrent.rows.find(r => r.daysLeft === 30);
  const g30Dil = grid50m.rows.find(r => r.daysLeft === 30);
  assert.ok(g30Cur && g30Dil);
  near(g30Dil.accruedCap, BASE.accruedCap + diluted50m.futureCapNow * (BASE.daysLeft - 30) / BASE.daysLeft, 1e-6, '双维度表 30 天行按 50M 稀释外推');
  assert.ok(g30Dil.accruedCap < g30Cur.accruedCap && g30Dil.cells[1].requiredMarginUsd < g30Cur.cells[1].requiredMarginUsd, '稀释后双维度表未来累计与保证金同步下降');

  // 3) 仅显式指定 TVL 达标才扩容。合格 YT 只影响稀释。
  const expanded65m = buildCapYtHedgePlan(BASE, { pumpMultiple: 10, marginBudgetUsd: null, mode: 'pump', targetYtTotal: 65_000_000, targetTvlUsd: 65e6 });
  const custom80m = buildCapYtHedgePlan(BASE, { pumpMultiple: 10, marginBudgetUsd: null, mode: 'expiry', gamma: 1, targetYtTotal: 80_000_000 });
  const pump50m = buildCapYtHedgePlan(BASE, { pumpMultiple: 10, marginBudgetUsd: null, mode: 'pump', targetYtTotal: 50_000_000 });
  assert.ok(expanded65m && custom80m && pump50m);
  assert.equal(expanded65m.effectivePoolCap, 25_000_000);
  near(expanded65m.futureCapNow, (25_000_000 - BASE.cumulativeCapAllocated) * BASE.myYt / 65_000_000, 1e-6, '65M 扩容池未来奖励');
  near(expanded65m.pumpSafeFutureCap, 0, 1e-6, '65M 已扩容无容错未来层');
  assert.ok(expanded65m.stress.every(r => r.expanded), '65M 扩容档压力表全程扩容池');
  assert.equal(custom80m.effectivePoolCap, 15_000_000);
  near(custom80m.futureCapNow, (15_000_000 - BASE.cumulativeCapAllocated) * BASE.myYt / 80_000_000, 1e-6, '自定义 80M 不扩容');
  near(pump50m.worstPumpMultiple, 65_000_000 / BASE.totalTvlUsd, 1e-6, '50M YT 不影响 TVL 触发倍数');
  near(pump50m.stress.find(r => r.multiple === 10).recommendedNetUsd, 0, 1e-6, '50M 基准 10× 处不反亏');

  // 4) 官方池已扩容至 25M 时选 50M 不缩池；流出情景（myYt <= target < current）合法且正常计算
  const alreadyExpanded = buildCapYtHedgePlan(
    { ...BASE, currentPoolCap: 25_000_000, ytTotal: 70_000_000 },
    { pumpMultiple: 10, marginBudgetUsd: null, mode: 'expiry', gamma: 1, targetYtTotal: 50_000_000 },
  );
  assert.ok(alreadyExpanded);
  assert.equal(alreadyExpanded.effectivePoolCap, 25_000_000, '已扩容官方池不得缩回 15M');
  near(alreadyExpanded.futureCapNow, (25_000_000 - BASE.cumulativeCapAllocated) * BASE.myYt / 50_000_000, 1e-6, '已扩容 + 50M 流出按 25M 池');

  const outflow = buildCapYtHedgePlan(BASE, { pumpMultiple: 10, marginBudgetUsd: null, mode: 'expiry', gamma: 1, targetYtTotal: 10_000_000 });
  assert.ok(outflow && outflow.futureCapNow > currentPlan.futureCapNow, '低于当前规模的流出情景合法且未来奖励更高');

  // 5) 显式目标小于本组持仓（禁止静默 clamp）与到期/零持仓/R3 时效边界
  assert.equal(buildCapYtHedgePlan(BASE, { pumpMultiple: 10, marginBudgetUsd: null, mode: 'expiry', gamma: 1, targetYtTotal: 500_000 }), null);
  assert.equal(buildCapYtHedgePlan(BASE, { pumpMultiple: 10, marginBudgetUsd: null, mode: 'expiry', gamma: 1, targetYtTotal: 0 }), null);
  assert.equal(buildCapYtHedgePlan(BASE, { pumpMultiple: 10, marginBudgetUsd: null, mode: 'expiry', gamma: 1, targetYtTotal: Number.NaN }), null);
  assert.match(validateCapYtDilutionTarget(500_000, 1_000_000), /小于当前本组持仓/);
  const closeErr = validateCapYtDilutionTarget(1_149_000, 1_150_000);
  assert.ok(closeErr && closeErr.includes('1.149M') && closeErr.includes('1.15M'), `相近数值报错应自动提高小数精度消歧: ${closeErr}`);
  assert.equal(validateCapYtDilutionTarget(1_000_000, 1_000_000), null);
  assert.equal(validateCapYtDilutionTarget(null, 1_000_000), null);

  const maturedDiluted = buildCapYtHedgePlan({ ...BASE, daysLeft: 0 }, { pumpMultiple: 1.5, marginBudgetUsd: null, mode: 'expiry', gamma: 1, targetYtTotal: 50_000_000 });
  assert.ok(maturedDiluted);
  near(maturedDiluted.futureCapNow, 0, 0, '到期后稀释情景未来奖励同样归零');
  near(maturedDiluted.targetHedgeCap, BASE.accruedCap, 1e-9, '到期满空已累计');

  const zeroYtDiluted = buildCapYtHedgePlan({ ...BASE, myYt: 0 }, { pumpMultiple: 1.5, marginBudgetUsd: null, mode: 'expiry', gamma: 1, targetYtTotal: 50_000_000 });
  assert.ok(zeroYtDiluted);
  near(zeroYtDiluted.futureCapNow, 0, 0, '零持仓未来奖励归零');
  near(zeroYtDiluted.accrualProgress, 1, 1e-12, '零持仓进度 100%');

  // R3 时效保护：即便选中固定 50M 档，缺少实时全网规模/价格/持仓仍必须返回 null
  assert.equal(buildCapYtHedgePlan({ ...BASE, ytTotal: null }, { pumpMultiple: 10, marginBudgetUsd: null, mode: 'expiry', gamma: 1, targetYtTotal: 50_000_000 }), null);
  assert.equal(buildCapYtHedgePlan({ ...BASE, capPriceUsd: null }, { pumpMultiple: 10, marginBudgetUsd: null, mode: 'expiry', gamma: 1, targetYtTotal: 50_000_000 }), null);
  assert.equal(buildCapYtHedgePlan({ ...BASE, hedgedCap: null }, { pumpMultiple: 10, marginBudgetUsd: null, mode: 'expiry', gamma: 1, targetYtTotal: 50_000_000 }), null);

  // 6) 规模与标签格式化
  assert.equal(formatCapYtScaleM(50_000_000), '50M');
  assert.equal(formatCapYtScaleM(20_630_000), '20.63M');
  assert.equal(formatCapYtScaleM(5_000), '0.005M');
  assert.equal(formatCapYtDilutionTag(50_000_000, false), '50M');
  assert.equal(formatCapYtDilutionTag(65_000_000, true), '65M 扩容');
});
