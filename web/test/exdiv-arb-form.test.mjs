import assert from 'node:assert/strict';
import test from 'node:test';
import {
  autoRuleToDraft, defaultEventDraft, filterAndSortEvents, formatBp, formatBpAsPct,
  formatBpOptional, formatCountdown, formatCutoffUtc8, formatFundingFlow, formatFundingNet,
  formatIntegerShares, formatKoruCloseStatus, formatKoruFreshness, formatKoruFundingSummary,
  formatKoruRebalanceSummary, formatSignedPct, formatUsd4, settingsToDraft, validateAutoRuleDraft,
  validateEventDraft, validateSettingsDraft,
} from '../src/exdiv-arb-form.ts';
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
