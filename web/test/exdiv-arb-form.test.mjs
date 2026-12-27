import assert from 'node:assert/strict';
import test from 'node:test';
import {
  autoRuleToDraft, defaultEventDraft, filterAndSortEvents, formatBp, formatBpAsPct,
  formatBpOptional, formatCountdown, formatCutoffUtc8, formatFundingFlow, formatFundingNet,
  formatIntegerShares, formatKoruCloseStatus, formatKoruFreshness, formatKoruFundingSummary,
  formatKoruRebalanceSummary, formatSignedPct, formatUsd4, jobActionLabel,
  koruRebalanceConfigToDraft, koruRebalanceOutcomeLabel, settingsToDraft, validateAutoRuleDraft,
  validateEventDraft, validateKoruRebalanceConfigDraft, validateSettingsDraft,
} from '../src/exdiv-arb/exdiv-arb-form.ts';
import {
  BITGET_KORU_IDLE_STOP_TITLE,
  BITGET_KORU_SHORTCUTS,
  bitgetKoruStopButtonState,
} from '../src/exdiv-arb/bitget-koru-form.ts';
import { parseRoute } from '../src/route-parse.ts';
import { breadcrumbOf, navEntries } from '../src/workspace-nav.ts';

test('除息套利前端路由与侧栏导航解析正确', () => {
  assert.deepEqual(parseRoute('#/exdiv-arb'), { page: 'exdiv-arb', tab: 'opportunities' });
  assert.deepEqual(parseRoute('#/exdiv-arb/desk'), { page: 'exdiv-arb', tab: 'desk' });
  assert.deepEqual(parseRoute('#/exdiv-arb/positions'), { page: 'exdiv-arb', tab: 'positions' });
  assert.deepEqual(parseRoute('#/exdiv-arb/settings'), { page: 'exdiv-arb', tab: 'settings' });
  assert.equal(navEntries['exdiv-arb'].workspace, 'trading');
  assert.deepEqual(breadcrumbOf({ page: 'exdiv-arb', tab: 'desk' }), { workspace: '交易中心', page: '除息套利' });
});

test('除息事件表单校验覆盖路径 A/B/C 与非法输入拦截', () => {
  const bad = validateEventDraft(defaultEventDraft('B'));
  assert.equal(bad.ok, false);

  const okC = validateEventDraft({
    path: 'C',
    name: 'URNM 跨所',
    issuer: 'Sprott',
    exDate: '2026-12-17',
    leg1Symbol: 'xyz:URNM',
    leg1DividendUsd: '2.3',
    leg2Symbol: 'URNMUSDT',
    leg2OpenSide: 'long',
    leg2DividendUsd: '0',
    hedgeRatio: '1',
    notes: '年度分红',
    enabled: true,
  });
  assert.equal(okC.ok, true);
  if (okC.ok) {
    assert.equal(okC.payload.leg1DividendUsd, 2.3);
    assert.equal(okC.payload.leg2DividendUsd, 0);
  }

  // 路径 A 支持反向杠杆 ETF 指定 leg2OpenSide='short'
  const okA = validateEventDraft({
    ...defaultEventDraft('A'),
    name: 'TZA 反向',
    exDate: '2026-12-29',
    leg1Symbol: 'TZAUSDT',
    leg1DividendUsd: '0.14',
    leg2Symbol: 'IWMUSDT',
    leg2OpenSide: 'short',
    hedgeRatio: '3',
  });
  assert.equal(okA.ok, true);
  if (okA.ok) assert.equal(okA.payload.leg2OpenSide, 'short');

  // 拦截非法日期、空 xyz:、同所重复合约、路径 C 超出 0.75-1.25 对冲比
  assert.equal(validateEventDraft({ ...defaultEventDraft('B'), name: '坏日期', exDate: '2026-02-30', leg1Symbol: 'SOXSUSDT', leg1DividendUsd: '0.1', leg2Symbol: 'SOXLUSDT' }).ok, false);
  assert.equal(validateEventDraft({ ...defaultEventDraft('C'), name: '空xyz', exDate: '2026-12-17', leg1Symbol: 'xyz:', leg1DividendUsd: '1', leg2Symbol: 'URNMUSDT' }).ok, false);
  assert.equal(validateEventDraft({ ...defaultEventDraft('B'), name: '同合约', exDate: '2026-12-29', leg1Symbol: 'SOXSUSDT', leg1DividendUsd: '0.1', leg2Symbol: 'SOXSUSDT' }).ok, false);
  assert.equal(validateEventDraft({ ...defaultEventDraft('C'), name: '错比例', exDate: '2026-12-17', leg1Symbol: 'xyz:URNM', leg1DividendUsd: '1', leg2Symbol: 'URNMUSDT', hedgeRatio: '2' }).ok, false);
});

test('自动规则与风控设置纯校验严格拦截空串、带单位文本及越界数值', () => {
  const baseRule = {
    eventId: 'seed-b-soxs-soxl-2026-12-29',
    expectedEntryTerms: 'terms',
    enabled: true,
    mode: 'shadow',
    entryLeadMinutes: '180',
    entryStopBeforeMinutes: '5',
    minNetYieldBp: '40',
    maxNegFundingBp: '50',
    sliceNotionalUsd: '500',
    maxTotalNotionalUsd: '1500',
    exitAfterCutoffMinutes: '15',
    confirmUnverifiedExemption: false,
  };
  assert.equal(validateAutoRuleDraft(baseRule, { maxSingleNotionalUsd: 2000, unverifiedExemption: false }).ok, true);
  assert.equal(validateAutoRuleDraft({ ...baseRule, minNetYieldBp: '40bp' }, { maxSingleNotionalUsd: 2000, unverifiedExemption: false }).ok, false);
  assert.equal(validateAutoRuleDraft({ ...baseRule, sliceNotionalUsd: '' }, { maxSingleNotionalUsd: 2000, unverifiedExemption: false }).ok, false);
  assert.equal(validateAutoRuleDraft({ ...baseRule, mode: 'live' }, { maxSingleNotionalUsd: 2000, unverifiedExemption: true }).ok, false);

  const opts = { maxSingleNotionalUsd: 2000, unverifiedExemption: false, minLeadMs: 1_820_000 };
  assert.equal(validateAutoRuleDraft({ ...baseRule, entryLeadMinutes: '30' }, opts).ok, false);
  assert.equal(validateAutoRuleDraft({ ...baseRule, entryLeadMinutes: '31' }, opts).payload.expectedEntryTerms, 'terms');
  assert.equal(validateAutoRuleDraft({ ...baseRule, expectedEntryTerms: '' }, opts).ok, false);
  assert.equal(validateAutoRuleDraft({ ...baseRule, expectedEntryTerms: '', enabled: false }, opts).ok, true);

  const settingsDraft = settingsToDraft({
    mode: 'shadow',
    binanceSource: 'oil',
    defaultNotionalUsd: 500,
    maxSingleNotionalUsd: 2000,
    maxSlippageBp: 40,
    maxQuoteAgeMs: 25_000,
    binanceTakerFeeBp: 4,
    hlTakerFeeBp: 4.5,
    alertMinNetYieldBp: 80,
    alertOpportunityEnabled: true,
    defaultExitHoldMinutes: 15,
    exemptSymbols: ['SOXLUSDT', 'SOXSUSDT'],
    revision: 3,
    updatedAt: 1000,
  });
  assert.equal(settingsDraft.exemptSymbols, 'SOXLUSDT, SOXSUSDT');
  assert.equal(validateSettingsDraft(settingsDraft).ok, true);
  assert.equal(validateSettingsDraft({ ...settingsDraft, maxSlippageBp: '' }).ok, false);
  assert.equal(validateSettingsDraft({ ...settingsDraft, binanceTakerFeeBp: 'abc' }).ok, false);
  const withNew = validateSettingsDraft({ ...settingsDraft, exemptSymbols: 'soxs，NVD  nvdlusdt, SOXSUSDT' });
  assert.equal(withNew.ok, true);
  if (withNew.ok) assert.deepEqual(withNew.payload.exemptSymbols, ['NVDLUSDT', 'NVDUSDT', 'SOXSUSDT']);
  assert.equal(validateSettingsDraft({ ...settingsDraft, exemptSymbols: 'xyz:URNM' }).ok, false);
});

test('机会榜格式化与排序将未来高净收益机会排在前面', () => {
  assert.equal(formatBp(123.45), '+123.5 bp');
  assert.equal(formatCountdown(90 * 60_000), '距切价 1时 30分');
  assert.equal(formatCutoffUtc8(Date.UTC(2026, 11, 29, 1, 0, 0)), '2026-12-29 09:00 UTC+8');

  const row = (id, path, netYieldLeg1Bp, msToCutoff) => ({
    event: { id, path, enabled: true, cutoffUtcMs: 1000 },
    quote: null,
    pricing: { netYieldLeg1Bp, msToCutoff },
    autoRule: null,
    openPositionCount: 0,
    openNotionalLeg1Usd: 0,
  });
  const sorted = filterAndSortEvents([
    row('past', 'A', 500, -1000),
    row('low', 'B', 50, 3_600_000),
    row('high', 'C', 420, 3_600_000),
  ], 'ALL', true);
  assert.deepEqual(sorted.map(r => r.event.id), ['high', 'low', 'past']);

  const byTime = filterAndSortEvents([
    row('past-far', 'A', 900, -5 * 3_600_000),
    row('past-near', 'A', 1, -1000),
    row('far', 'B', 800, 10 * 86_400_000),
    row('near', 'C', 5, 3_600_000),
  ], 'ALL', false, 'time');
  assert.deepEqual(byTime.map(r => r.event.id), ['near', 'far', 'past-near', 'past-far']);
});

test('资金费按持仓方向标明收或付', () => {
  assert.equal(formatFundingFlow('short', 0.00018, 8), '空单收 1.8 bp/8h（费率 +1.8）');
  assert.equal(formatFundingFlow('short', -0.00018, 8), '空单付 1.8 bp/8h（费率 -1.8）');
  assert.equal(formatFundingFlow('long', 0.00013, 8), '多单付 1.3 bp/8h（费率 +1.3）');
  assert.equal(formatFundingFlow('long', -0.00001, 1), '多单收 0.1 bp/1h（费率 -0.1）');
  assert.equal(formatFundingFlow('long', 0, 8), '多单不收不付（费率 0.0 bp/8h）');
  assert.equal(formatFundingFlow('long', 0.0005, null), '多单付 5.0 bp/期，周期未知（费率 +5.0）');
  assert.equal(formatFundingNet(23.6), '资金费付 23.6');
  assert.equal(formatFundingNet(-6.6), '资金费收 6.6');
  assert.equal(formatFundingNet(0), '资金费 0');
});

test('路径 C 待核留空、公告为零及正数分别保存，不能错配标的或把金额带到其他路径', () => {
  const draft = { ...defaultEventDraft('C'), name: 'EWY', exDate: '2026-12-15', leg1Symbol: 'xyz:EWY', leg2Symbol: 'EWY', leg1DividendUsd: '0' };
  for (const value of ['', '0', '2.1234']) {
    const result = validateEventDraft({ ...draft, binanceDividendUsd: value });
    assert.equal(result.ok, true);
    assert.equal(result.payload.binanceDividendUsd, value === '' ? undefined : Number(value));
  }
  assert.equal(validateEventDraft({ ...draft, leg2Symbol: 'EWT' }).ok, false);
  assert.equal(validateEventDraft({ ...draft, binanceDividendUsd: '-1' }).ok, false);
  const a = validateEventDraft({ ...draft, path: 'A', leg1Symbol: 'TSLL', leg2Symbol: 'TSLA', binanceDividendUsd: '1' });
  assert.equal(a.ok, true);
  assert.equal(a.payload.binanceDividendUsd, undefined);
  assert.equal(validateEventDraft({ ...draft, path: 'B', leg1Symbol: 'TQQQ' }).ok, false);
});

test('按收益排序时可开机会优先，按时间排序仍展示最近的待核事件', () => {
  const row = (executable, netYieldLeg1Bp, msToCutoff) => ({ event: { enabled: true }, pricing: { executable, netYieldLeg1Bp, msToCutoff } });
  const watch = row(false, 400, 1);
  const ready = row(true, 50, 2);
  assert.equal(filterAndSortEvents([watch, ready], 'ALL', true, 'yield')[0], ready);
  assert.equal(filterAndSortEvents([ready, watch], 'ALL', true, 'time')[0], watch);
});

test('未编辑的规则重新载入，只有相同交易条件且仍启用的实盘规则保留豁免确认', () => {
  const saved = { eventId: 'same', enabled: true, mode: 'live', entryTerms: 'AAA', confirmUnverifiedExemption: true,
    entryLeadMinutes: 180, entryStopBeforeMinutes: 5, minNetYieldBp: 30, maxNegFundingBp: 20, sliceNotionalUsd: 100,
    maxTotalNotionalUsd: 200, exitAfterCutoffMinutes: 15 };
  const draft = (terms, patch = {}) => autoRuleToDraft({ ...saved, ...patch }, saved.eventId, undefined, terms);
  assert.equal(draft('AAA').confirmUnverifiedExemption, true);
  assert.equal(draft('CCC').confirmUnverifiedExemption, false);
  assert.equal(draft('AAA', { enabled: false }).confirmUnverifiedExemption, false);
  const opts = { maxSingleNotionalUsd: 2000, unverifiedExemption: true };
  assert.equal(validateAutoRuleDraft(draft('CCC'), opts).ok, false);
  assert.equal(validateAutoRuleDraft({ ...draft('CCC'), confirmUnverifiedExemption: true }, opts).ok, true);
});

test('KORU 实物穿透监控纯格式化函数覆盖估值、鲜度、资金费、提前收盘与调仓动作', () => {
  assert.equal(formatUsd4(0.382315), '$0.3823');
  assert.equal(formatUsd4(null), '—');
  assert.equal(formatBpOptional(-68.49), '-68.5 bp');
  assert.equal(formatBpOptional(null), '—');
  assert.equal(formatSignedPct(7.053), '+7.05%');
  assert.equal(formatSignedPct(-1.2), '-1.20%');
  assert.equal(formatBpAsPct(594.65), '5.95%');
  assert.equal(formatIntegerShares(119_148_482), '119,148,482');

  assert.deepEqual(formatKoruFreshness({ holdings: null, holdingsStale: true, lastError: null }), { tone: 'muted-pill', label: '等待拉取' });
  assert.deepEqual(formatKoruFreshness({ holdings: null, holdingsStale: true, lastError: 'HTTP 503' }), { tone: 'warn', label: '拉取异常' });
  assert.deepEqual(formatKoruFreshness({ holdings: { tradeDate: '2026-12-16' }, holdingsStale: true, lastError: null }), { tone: 'warn', label: '数据陈旧' });
  assert.deepEqual(formatKoruFreshness({ holdings: { tradeDate: '2026-12-16' }, holdingsStale: false, lastError: null }), { tone: 'ok', label: '正常' });

  assert.deepEqual(
    formatKoruFundingSummary({ syntheticFundingCostBp: -0.3, dailySyntheticFundingCostBp: -0.9 }),
    { periodText: '单期 净收 0.3 bp', dailyText: '日化 净收 0.9 bp', tone: 'ok' },
  );
  assert.deepEqual(
    formatKoruFundingSummary({ syntheticFundingCostBp: 28.5, dailySyntheticFundingCostBp: 85.5 }),
    { periodText: '单期 净付 28.5 bp', dailyText: '日化 净付 85.5 bp', tone: 'danger' },
  );
  assert.equal(formatKoruFundingSummary({ syntheticFundingCostBp: null, dailySyntheticFundingCostBp: null }).tone, 'muted');
  assert.deepEqual(formatKoruFundingSummary({ syntheticFundingCostBp: 15, dailySyntheticFundingCostBp: null }),
    { periodText: '单期 净付 15.0 bp', dailyText: '日化未知（周期待核）', tone: 'warn' });

  const eveClose = Date.UTC(2026, 11, 24, 18, 0, 0);
  const nextClose = Date.UTC(2026, 11, 28, 21, 0, 0);
  assert.match(formatKoruCloseStatus({ isTradingDay: true, isEarlyClose: true, closeUtcMs: eveClose, nextCloseUtcMs: eveClose, inCloseWindow: true }), /提前收盘 13:00 ET.*调仓窗口内/);
  assert.match(formatKoruCloseStatus({ isTradingDay: false, isEarlyClose: false, closeUtcMs: null, nextCloseUtcMs: nextClose, inCloseWindow: false }), /今日美股休市.*下次收盘/);

  assert.equal(formatKoruRebalanceSummary({ action: 'no_position' }).headline, '暂无活跃 KORU/EWY 仓位');
  assert.equal(formatKoruRebalanceSummary({ action: 'index_unavailable' }).headline, '指数价不可用');
  assert.equal(
    formatKoruRebalanceSummary({
      action: 'add_long_ewy', positionMode: 'live', positionCount: 1,
      targetEwyIndexNotionalUsd: 18_000, currentEwyIndexNotionalUsd: 17_400,
      deltaEwyUsd: 600, deltaEwyShares: 5, driftPct: 3.33,
    }).headline,
    '建议加多 EWY $600.00（+5.00 股）',
  );
  assert.equal(
    formatKoruRebalanceSummary({
      action: 'reduce_long_ewy', positionMode: 'shadow', positionCount: 2,
      targetEwyIndexNotionalUsd: 18_000, currentEwyIndexNotionalUsd: 18_600,
      deltaEwyUsd: -600, deltaEwyShares: -5, driftPct: -3.33,
    }).headline,
    '建议减多 EWY $600.00（-5.00 股）',
  );
});

test('分批冷却、KORU 自动调仓配置校验与 jobActionLabel/outcome 标签准确', () => {
  assert.equal(jobActionLabel('open'), '开仓');
  assert.equal(jobActionLabel('close'), '平仓');
  assert.equal(jobActionLabel('rebalance'), 'EWY 调仓');
  assert.equal(koruRebalanceOutcomeLabel('partial_capped'), '已成交（触顶截断）');
  assert.equal(koruRebalanceOutcomeLabel('blocked_mismatch'), '拦截：实仓核对不一致');
  assert.equal(koruRebalanceOutcomeLabel(null), '暂无记录');

  const baseRule = autoRuleToDraft(null, 'seed-a-koru-ewy-2026-12-29', undefined, 'terms');
  assert.equal(baseRule.sliceCooldownSeconds, '0');
  const okRule = validateAutoRuleDraft({ ...baseRule, sliceCooldownSeconds: '600' }, { maxSingleNotionalUsd: 2000, unverifiedExemption: false });
  assert.equal(okRule.ok, true);
  if (okRule.ok) assert.equal(okRule.payload.sliceCooldownSeconds, 600);
  assert.equal(validateAutoRuleDraft({ ...baseRule, sliceCooldownSeconds: '-1' }, { maxSingleNotionalUsd: 2000, unverifiedExemption: false }).ok, false);
  assert.equal(validateAutoRuleDraft({ ...baseRule, sliceCooldownSeconds: '12.5' }, { maxSingleNotionalUsd: 2000, unverifiedExemption: false }).ok, false);
  assert.equal(validateAutoRuleDraft({ ...baseRule, sliceCooldownSeconds: '90000' }, { maxSingleNotionalUsd: 2000, unverifiedExemption: false }).ok, false);

  const cfgDraft = koruRebalanceConfigToDraft({
    enabled: false,
    windowStartBeforeCloseMin: 30,
    windowEndBeforeCloseMin: 5,
    minDriftPct: 2,
    minDeltaUsd: 50,
    forceDeltaUsd: 500,
    maxOrderNotionalUsd: 2000,
    maxSlicesPerRound: 5,
    maxEwyNotionalUsd: 0,
    maxEwyMultiplierOfBase: 1.5,
    minAvailableMarginUsd: 1000,
    pauseAddAboveDiscountRealizedPct: 85,
    pauseAddAboveDailyFundingBp: 75,
    positionMismatchTolerancePct: 2,
    revision: 0,
    updatedAt: 0,
  });
  const okCfg = validateKoruRebalanceConfigDraft(cfgDraft);
  assert.equal(okCfg.ok, true);
  assert.equal(validateKoruRebalanceConfigDraft({ ...cfgDraft, windowStartBeforeCloseMin: '10', windowEndBeforeCloseMin: '10' }).ok, false);
  assert.equal(validateKoruRebalanceConfigDraft({ ...cfgDraft, windowStartBeforeCloseMin: '30.5' }).ok, false);
  assert.equal(validateKoruRebalanceConfigDraft({ ...cfgDraft, maxSlicesPerRound: '21' }).ok, false);
  assert.equal(validateKoruRebalanceConfigDraft({ ...cfgDraft, maxEwyMultiplierOfBase: '3.5' }).ok, false);
  assert.equal(validateKoruRebalanceConfigDraft({ ...cfgDraft, positionMismatchTolerancePct: '0.05' }).ok, false);
});

test('F-P2-3: validateKoruRebalanceConfigDraft 全字段边界/空串/NaN/非整数 与 sliceCooldownSeconds 边界覆盖', () => {
  const minValid = {
    enabled: true,
    windowStartBeforeCloseMin: '5',
    windowEndBeforeCloseMin: '1',
    minDriftPct: '0.5',
    minDeltaUsd: '10',
    forceDeltaUsd: '50',
    maxOrderNotionalUsd: '20',
    maxSlicesPerRound: '1',
    maxEwyNotionalUsd: '0',
    maxEwyMultiplierOfBase: '1',
    minAvailableMarginUsd: '0',
    pauseAddAboveDiscountRealizedPct: '0',
    pauseAddAboveDailyFundingBp: '0',
    positionMismatchTolerancePct: '0.1',
  };
  const maxValid = {
    enabled: false,
    windowStartBeforeCloseMin: '60',
    windowEndBeforeCloseMin: '30',
    minDriftPct: '20',
    minDeltaUsd: '10000',
    forceDeltaUsd: '100000',
    maxOrderNotionalUsd: '50000',
    maxSlicesPerRound: '20',
    maxEwyNotionalUsd: '2000000',
    maxEwyMultiplierOfBase: '3',
    minAvailableMarginUsd: '1000000',
    pauseAddAboveDiscountRealizedPct: '100',
    pauseAddAboveDailyFundingBp: '500',
    positionMismatchTolerancePct: '10',
  };
  assert.equal(validateKoruRebalanceConfigDraft(minValid).ok, true);
  assert.equal(validateKoruRebalanceConfigDraft(maxValid).ok, true);

  // 全部 13 个数值字段的下界越界、上界越界、空串、NaN、非数字文本
  const fieldCases = [
    ['windowStartBeforeCloseMin', '4', '61', '15.5'],
    ['windowEndBeforeCloseMin', '0', '31', '2.5'],
    ['minDriftPct', '0.49', '20.01', null],
    ['minDeltaUsd', '9.99', '10000.01', null],
    ['forceDeltaUsd', '49.99', '100000.01', null],
    ['maxOrderNotionalUsd', '19.99', '50000.01', null],
    ['maxSlicesPerRound', '0', '21', '3.5'],
    ['maxEwyNotionalUsd', '-0.01', '2000000.01', null],
    ['maxEwyMultiplierOfBase', '0.99', '3.01', null],
    ['minAvailableMarginUsd', '-1', '1000000.01', null],
    ['pauseAddAboveDiscountRealizedPct', '-0.1', '100.1', null],
    ['pauseAddAboveDailyFundingBp', '-1', '500.1', null],
    ['positionMismatchTolerancePct', '0.09', '10.01', null],
  ];
  const baseValid = { ...minValid, windowStartBeforeCloseMin: '30', windowEndBeforeCloseMin: '5' };
  for (const [field, low, high, nonInt] of fieldCases) {
    for (const badVal of [low, high, '', '   ', 'NaN', 'Infinity', 'abc', ...(nonInt ? [nonInt] : [])]) {
      assert.equal(
        validateKoruRebalanceConfigDraft({ ...baseValid, [field]: badVal }).ok,
        false,
        `${field}=${JSON.stringify(badVal)} should fail`,
      );
    }
  }
  assert.equal(validateKoruRebalanceConfigDraft({ ...baseValid, windowStartBeforeCloseMin: '15', windowEndBeforeCloseMin: '15' }).ok, false);
  assert.equal(validateKoruRebalanceConfigDraft({ ...baseValid, windowStartBeforeCloseMin: '10', windowEndBeforeCloseMin: '20' }).ok, false);

  // validateAutoRuleDraft sliceCooldownSeconds 边界（空串默认 0，上限 86400）
  const baseRule = autoRuleToDraft(null, 'seed-a-koru-ewy-2026-12-29', undefined, 'terms');
  const ruleOpts = { maxSingleNotionalUsd: 2000, unverifiedExemption: false };
  const emptyCd = validateAutoRuleDraft({ ...baseRule, sliceCooldownSeconds: '' }, ruleOpts);
  assert.equal(emptyCd.ok, true);
  if (emptyCd.ok) assert.equal(emptyCd.payload.sliceCooldownSeconds, 0);
  const spaceCd = validateAutoRuleDraft({ ...baseRule, sliceCooldownSeconds: '   ' }, ruleOpts);
  assert.equal(spaceCd.ok, true);
  if (spaceCd.ok) assert.equal(spaceCd.payload.sliceCooldownSeconds, 0);
  const maxCd = validateAutoRuleDraft({ ...baseRule, sliceCooldownSeconds: '86400' }, ruleOpts);
  assert.equal(maxCd.ok, true);
  if (maxCd.ok) assert.equal(maxCd.payload.sliceCooldownSeconds, 86400);
  for (const badCd of ['-1', '86401', 'NaN', '10.5', '60s']) {
    assert.equal(validateAutoRuleDraft({ ...baseRule, sliceCooldownSeconds: badCd }, ruleOpts).ok, false, `cooldown=${badCd}`);
  }

  // P1-4: maxSingleNotionalUsd 下调后，停用（enabled: false）既有高额自动规则放行，启用仍拦截
  const highRule = { ...baseRule, sliceNotionalUsd: '1500', maxTotalNotionalUsd: '3000' };
  const loweredOpts = { maxSingleNotionalUsd: 500, unverifiedExemption: false };
  assert.equal(validateAutoRuleDraft({ ...highRule, enabled: true }, loweredOpts).ok, false);
  assert.equal(validateAutoRuleDraft({ ...highRule, enabled: false }, loweredOpts).ok, true);
});

test('Bitget 50× 四腿停止续批按钮空闲态禁用防误触，保留在途盲停与失联急停，快捷定位按真实纵向顺序包含账户区', () => {
  const idle = bitgetKoruStopButtonState({
    activeJob: null,
    busyKey: null,
    pollBlocked: false,
    stopping: false,
  });
  assert.deepEqual(idle, {
    canStop: false,
    disabled: true,
    title: BITGET_KORU_IDLE_STOP_TITLE,
  });

  // 空闲态仅手动刷新行情（busyKey === 'refresh'）时仍保持禁用，不误亮红色急停钮
  const refreshingIdle = bitgetKoruStopButtonState({
    activeJob: null,
    busyKey: 'refresh',
    pollBlocked: false,
    stopping: false,
  });
  assert.equal(refreshingIdle.canStop, false);
  assert.equal(refreshingIdle.disabled, true);
  assert.equal(refreshingIdle.title, BITGET_KORU_IDLE_STOP_TITLE);

  // 在途实盘提交（exec-*）尚未拿到 activeJob 时允许盲停
  for (const busyKey of ['exec-open', 'exec-close', 'exec-rebalance', 'exec-repair']) {
    const inFlight = bitgetKoruStopButtonState({
      activeJob: null,
      busyKey,
      pollBlocked: false,
      stopping: false,
    });
    assert.deepEqual(inFlight, { canStop: true, disabled: false, title: undefined });
  }

  // 轮询异常/离线（pollBlocked）允许失联急停
  const offline = bitgetKoruStopButtonState({
    activeJob: null,
    busyKey: null,
    pollBlocked: true,
    stopping: false,
  });
  assert.deepEqual(offline, { canStop: true, disabled: false, title: undefined });

  // 有进行中任务时可点；正在发送停止指令时防重复点击并带原因提示
  const fakeJob = /** @type {any} */ ({ id: 'bgj-1', status: 'running' });
  assert.deepEqual(
    bitgetKoruStopButtonState({ activeJob: fakeJob, busyKey: 'refresh', pollBlocked: false, stopping: false }),
    { canStop: true, disabled: false, title: undefined },
  );
  const stopping = bitgetKoruStopButtonState({
    activeJob: fakeJob,
    busyKey: null,
    pollBlocked: false,
    stopping: true,
  });
  assert.equal(stopping.canStop, true);
  assert.equal(stopping.disabled, true);
  assert.ok(stopping.title);

  assert.deepEqual(
    BITGET_KORU_SHORTCUTS.map(([id]) => id),
    ['settlement', 'capital-calc', 'market', 'controls', 'terms', 'jobs', 'accounts'],
  );
});
