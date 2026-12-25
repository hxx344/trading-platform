// Pure tests for the Options AI frontend helpers (web/src/options-ai-form.ts), route parsing (#/options/ai),
// and shared strategy labels (web/src/options-form.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseRoute } from '../web/src/route-parse.ts';
import { formatPlanFloor, payoffCurve, resolvePlanAllowance, startBody, strategyName } from '../web/src/options/options-form.ts';
import { parseAiSettingsInput } from '../src/options/ai-schema.ts';
import {
  aiCanShowPayoff,
  aiCloseTargetLabel,
  aiDraftDirty,
  aiPayoffPreview,
  aiPlanAccess,
  aiPlanBody,
  aiSettingsToDraft,
  describeProposalTaskLink,
  effectiveAiProposalStatus,
  formatAiExpiryRemaining,
  formatAiLegLabel,
  formatAiSettingsSummary,
  formatAiSnapshotSummary,
  formatAiUtcSeconds,
  formatDte,
  isPlaceholderNote,
  matchCloseTargetGroups,
  optionsAiIgnorePath,
  optionsAiNoticeText,
  parseAiSettingsDraft,
  resolveProposalRun,
  summarizeProposalText,
} from '../web/src/options/options-ai-form.ts';
import type { Plan } from '../web/src/options/options-types.ts';
import type { AiRunRecord, AiSettings, CustomComboEvaluation, OptionsAiNotice } from '../web/src/options/options-ai-types.ts';
import { createResourceStore, type ResourceSnapshot } from '../web/src/live-resource.ts';
import { OPTIONS_AI_NOTICE_MS, OPTIONS_AI_NOTICE_PATH, clearNoticeOnError, currentOptionsAiNotice } from '../web/src/options/options-ai-notice.ts';

const baseSettings: AiSettings = {
  enabled: false,
  intervalMinutes: 240,
  notifyFeishu: true,
  allowNakedShort: true,
  maxRiskUsd: 400,
  maxMarginUsd: null,
  defaultQty: '0.1',
  model: 'gemini-2.5-pro',
  effort: 'medium',
  timeoutSeconds: 180,
};

const sampleEval = (crossExpiry: boolean): CustomComboEvaluation => ({
  mode: 'ai_custom',
  riskType: crossExpiry ? 'calendar_covered' : 'defined',
  hasNakedShort: false,
  unboundedLoss: false,
  crossExpiry,
  expiry: 1_700_000_000_000,
  maxExpiry: crossExpiry ? 1_701_000_000_000 : 1_700_000_000_000,
  legs: [{
    symbol: 'BTC-15NOV26-102000-C',
    side: 'Buy',
    optionType: 'Call',
    strike: 102_000,
    delta: 0.35,
    qty: '0.1',
    mark: 410,
    targetDelta: 0.35,
    estimatedFeeUsd: 1,
    feeCapUsd: 5,
    feeBasisPrice: 420,
    expiry: 1_700_000_000_000,
    bid: 400,
    ask: 420,
    iv: 0.55,
    priceBound: 420,
  }],
  netCreditUsd: -41,
  estimatedGrossUsd: -42,
  estimatedFeeUsd: 1,
  estimatedNetUsd: -43,
  maxLossUsd: 43,
  maxProfitUsd: crossExpiry ? null : 100,
  estimatedMarginUsd: 43,
  estimatedTradingCostUsd: 1,
  estimatedInitialMarginUsd: 43,
  estimatedMaintenanceMarginUsd: 0,
  marginBasis: 'regular_order_im',
  marginMode: 'REGULAR_MARGIN',
  marginBufferPct: 0.1,
  feeRate: 0.0003,
  feeCapPct: 0.125,
  index: 100_000,
  marketAt: 1_699_900_000_000,
});

test('路由与策略名称：#/options/ai 解析为 options/ai，ai_custom 显示中文标签', () => {
  assert.deepEqual(parseRoute('#/options/ai'), { page: 'options', tab: 'ai' });
  assert.equal(strategyName('ai_custom'), 'AI 提案组合');
  assert.equal(optionsAiIgnorePath('0123456789abcdef'), '/api/options/ai/proposals/0123456789abcdef/ignore');
  assert.equal(optionsAiNoticeText(null), null);
  assert.equal(optionsAiNoticeText({ pending: null }), null);
  assert.equal(optionsAiNoticeText({ pending: { action: 'open', strategyLabel: '牛市看涨价差' } }), '新 AI 提案：建议开仓 · 牛市看涨价差');
  assert.equal(optionsAiNoticeText({ pending: { action: 'close', strategyLabel: '止盈' } }), '新 AI 提案：建议平仓 · 止盈');
});

test('导航与期权页共享提示：受理、离线和后台恢复均丢弃旧读取，到期自动撤下，恢复以新答复为准', async () => {
  let now = 1_000, online = true, hidden = false;
  let wake!: () => void;
  const store = createResourceStore({
    now: () => now, online: () => online, hidden: () => hidden, listen: fn => { wake = fn; return () => {}; },
    setTimer: () => undefined, clearTimer: () => {},
  });
  type LocalNotice = OptionsAiNotice & { requestedAt: number };
  const replies: ((data: OptionsAiNotice) => void)[] = [];
  const source = {
    intervalMs: OPTIONS_AI_NOTICE_MS, clearOnError: clearNoticeOnError,
    read: () => new Promise<LocalNotice>(resolve => {
      const requestedAt = now;
      replies.push(data => resolve({ ...data, requestedAt }));
    }),
  };
  const path = OPTIONS_AI_NOTICE_PATH;
  const views: ResourceSnapshot<LocalNotice>[] = [];
  const subscriptions = [0, 1].map(index => store.subscribe(path, source, view => { views[index] = view; }));
  const visible = (id: string | null) => assert.deepEqual(views.map(view => currentOptionsAiNotice(view, now)?.pending?.id ?? null), [id, id]);
  const pending = { id: 'initial', action: 'open' as const, strategyLabel: '买 Call', title: '开仓', createdAt: 12, now: 100, expiresAt: 600 };
  assert.equal(replies.length, 1);
  replies.shift()!({ pending });
  await Promise.resolve();
  visible('initial');
  const old = store.refresh(path);
  const accepted = store.refresh(path);
  replies.pop()!({ pending: { ...pending, id: 'next' } });
  await accepted;
  replies.shift()!({ pending });
  await old;
  visible('next');
  now += 500;
  visible(null);
  const late = store.refresh(path);
  now += 2_000;
  replies.shift()!({ pending });
  await late;
  assert.equal(views[0]!.status, 'ready');
  visible(null);
  store.commit(path, { pending, requestedAt: now });
  visible('initial');
  const inFlight = store.refresh(path);
  online = false;
  wake();
  assert.equal(views[0]!.status, 'offline');
  visible(null);
  replies.shift()!({ pending });
  await inFlight;
  now += 600;
  visible(null);
  online = true;
  wake();
  visible(null);
  replies.shift()!({ pending: { ...pending, id: 'online' } });
  await Promise.resolve();
  visible('online');
  hidden = true;
  wake();
  assert.equal(views[1]!.status, 'paused');
  now += 600;
  hidden = false;
  wake();
  assert.equal(views[1]!.status, 'loading');
  visible(null);
  replies.shift()!({ pending: null });
  await Promise.resolve();
  visible(null);
  for (const leave of subscriptions) leave();
});

test('AI 预览占用账户期间保留发起提案，拒绝并发带入，到期、陈旧或已受理均作废', () => {
  const proposal = { id: 'p1', status: 'active' as const, expiresAt: 600 };
  const data = { available: true, account: { busy: false }, requestedAt: 10_000, now: 100, latest: { proposal, live: { executable: true, blockers: [] as string[] } } };
  assert.equal(aiPlanAccess(data, false, 10_010).canStart, true);
  data.latest.live.executable = false;
  data.account.busy = true;
  data.latest.live.blockers = ['正在生成预览'];
  assert.deepEqual(aiPlanAccess(data, false, 10_499), { activeId: 'p1', canStart: false, serverNow: 599 });
  assert.equal(aiPlanAccess(data, true, 10_499).activeId, null);
  assert.equal(aiPlanAccess(data, false, 10_500).activeId, null);
  data.latest.live.blockers.push('行情已过期');
  assert.equal(aiPlanAccess(data, false, 10_499).activeId, null, '同时有其他拦截时取消预览');
  data.account.busy = false;
  data.latest.live.blockers = ['目标组已消失'];
  assert.equal(aiPlanAccess(data, false, 10_499).activeId, null, '不能带入轮询已经拒绝的提案');
  data.latest.live.blockers = [];
  data.latest.live.executable = true;
  assert.equal(aiPlanAccess(data, false, 12_000).canStart, false, '请求返回时已经过期');
  assert.equal(aiPlanAccess({ ...data, latest: { ...data.latest, proposal: { ...proposal, status: 'executed' } } }, false, 10_200).activeId, null);
});

test('aiPlanBody 与到期盈亏图判定：仅传 proposalId，跨期不画单一到期图', () => {
  assert.deepEqual(aiPlanBody({ id: 'abcd1234abcd1234', output: { action: 'open' } as never }), {
    operation: 'open',
    mode: 'ai_custom',
    proposalId: 'abcd1234abcd1234',
  });
  assert.deepEqual(aiPlanBody({ id: 'abcd1234abcd1234', output: { action: 'close' } as never }), { operation: 'close' });
  assert.deepEqual(aiPlanBody({ id: 'abcd1234abcd1234', output: { action: 'close', closeGroupId: 'group1111' } as never }), { operation: 'close', groupId: 'group1111' });
  assert.deepEqual(aiPlanBody({ id: 'abcd1234abcd1234', output: { action: 'close', closeGroupId: 'all' } as never }), { operation: 'close' });
  assert.deepEqual(aiPlanBody({ id: 'abcd1234abcd1234', output: { action: 'close', closeGroupId: 'all' } as never }, 'group2222'), { operation: 'close', groupId: 'group2222' });
  assert.equal(aiCloseTargetLabel('all'), '全部剩余跟踪组合（逐组手动确认）');
  assert.equal(aiCloseTargetLabel('group1111'), '组合 #group1111');
  assert.equal(aiCloseTargetLabel(null), '当前跟踪组合');
  assert.equal(aiPlanBody({ id: 'abcd1234abcd1234', output: { action: 'wait' } as never }), null);

  const single = sampleEval(false);
  const cross = sampleEval(true);
  assert.equal(aiCanShowPayoff({ output: { action: 'open' } as never }, single), true);
  assert.equal(aiCanShowPayoff({ output: { action: 'open' } as never }, cross), false);
  assert.equal(aiCanShowPayoff({ output: { action: 'close' } as never }, single), false);
  assert.equal(aiPayoffPreview(single).netCreditUsd, -43);
});

test('aiSettingsToDraft 与 parseAiSettingsDraft：校验范围、上限与非法模型字符', () => {
  const draft = aiSettingsToDraft(baseSettings);
  assert.equal(draft.maxRiskUsd, '400');
  assert.equal(draft.maxMarginUsd, '');
  const ok = parseAiSettingsDraft(draft, 3, { maxRiskUsd: 500, maxMarginUsd: 1_000 });
  assert.ok('body' in ok);
  if ('body' in ok) {
    assert.equal(ok.body.expectedRevision, 3);
    assert.equal(ok.body.maxRiskUsd, 400);
    assert.equal(ok.body.maxMarginUsd, null);
    assert.equal(ok.body.model, 'gemini-2.5-pro');
    assert.equal(ok.body.effort, 'medium');
  }

  const checkErr = (patch: Partial<typeof draft>, re: RegExp) => {
    const res = parseAiSettingsDraft({ ...draft, ...patch }, 3, { maxRiskUsd: 500, maxMarginUsd: 1_000 });
    assert.ok('error' in res, `应拒绝 ${JSON.stringify(patch)}`);
    if ('error' in res) assert.match(res.error, re);
  };
  checkErr({ intervalMinutes: '15' }, /30 到 1440/);
  checkErr({ timeoutSeconds: '900' }, /30 到 600/);
  checkErr({ maxRiskUsd: '600' }, /不能高于账户上限/);
  checkErr({ maxMarginUsd: '0' }, /正数或留空/);
  checkErr({ defaultQty: '0' }, /默认参考数量/);
  checkErr({ model: 'bad;cmd' }, /模型名称/);
  checkErr({ model: '--no-sandbox' }, /模型名称/);
  checkErr({ model: 'gemini --mode agent' }, /模型名称/);

  // Cross-layer contract: frontend draft output passes backend parseAiSettingsInput verbatim
  if ('body' in ok) {
    const serverParsed = parseAiSettingsInput(ok.body, { maxRiskUsd: 500, maxMarginUsd: 1_000 });
    assert.equal(serverParsed.expectedRevision, 3);
    assert.equal(serverParsed.settings.model, 'gemini-2.5-pro');
  }
  assert.equal(aiDraftDirty(draft, baseSettings), false);
  assert.equal(aiDraftDirty({ ...draft, intervalMinutes: '120' }, baseSettings), true);
});

test('允许让步宽松取整、净支出开仓与平仓 startBody 及同行权价跨式 payoffCurve', () => {
  const aiPlan: Plan = {
    planId: 'a'.repeat(32),
    operation: 'open',
    mode: 'ai_custom',
    proposalId: '0123456789abcdef',
    riskType: 'calendar_covered',
    crossExpiry: true,
    maxLossUsd: 420,
    createdAt: 1,
    expiresAt: 30_001,
    legs: [],
    estimatedGrossUsd: -400,
    estimatedFeeUsd: 12,
    estimatedNetUsd: -412,
    estimatedMarginUsd: 600,
    unboundedLoss: false,
    minNetIncomeUsd: -412,
    maxNetCostUsd: null,
  };
  const limitAtZero = (patch: Partial<Plan>) => {
    const res = resolvePlanAllowance({ ...aiPlan, ...patch }, '0', 'usd');
    assert.equal(res.ok, true);
    return res.ok ? res.limitValue : Number.NaN;
  };
  // Default 0 allowance never ends up stricter than the plan's own estimate: income rounds down, cost rounds up.
  assert.equal(limitAtZero({ estimatedNetUsd: 0, minNetIncomeUsd: 0 }), 0);
  assert.equal(limitAtZero({ estimatedNetUsd: -1500.25, minNetIncomeUsd: -1500.25 }), -1500.25);
  assert.equal(limitAtZero({ estimatedNetUsd: -193.90084, minNetIncomeUsd: -193.90084 }), -193.9009);
  assert.equal(limitAtZero({ estimatedNetUsd: 98.12346, minNetIncomeUsd: 98.12346 }), 98.1234);
  assert.equal(limitAtZero({ estimatedNetUsd: -5e-7, minNetIncomeUsd: -5e-7 }), -0.0001);
  assert.equal(limitAtZero({ operation: 'close', estimatedNetUsd: -40.00001, minNetIncomeUsd: null, maxNetCostUsd: 40.00001 }), 40.0001);
  assert.equal(limitAtZero({ operation: 'close', estimatedNetUsd: 5.00009, minNetIncomeUsd: null, maxNetCostUsd: -5.00009 }), -5);
  assert.equal(limitAtZero({ operation: 'close', estimatedNetUsd: -5e-7, minNetIncomeUsd: null, maxNetCostUsd: 5e-7 }), 0.0001);

  // Debit open with positive USD / % allowance computes deeper negative minNetIncomeUsd while showing natural "最多净支出".
  const debitUsd = resolvePlanAllowance(aiPlan, '38.5', 'usd');
  assert.equal(debitUsd.ok, true);
  if (debitUsd.ok) {
    assert.equal(debitUsd.limitValue, -450.5);
    assert.equal(formatPlanFloor(debitUsd).headline, '最多净支出 450.5 USD');
  }
  const debitBody = startBody(aiPlan, 'req-ai-0001', '38.5', 'usd');
  assert.ok('body' in debitBody && debitBody.body.minNetIncomeUsd === -450.5);
  const debitPct = startBody(aiPlan, 'req-ai-0001b', '5', 'pct');
  assert.ok('body' in debitPct && debitPct.body.minNetIncomeUsd === -432.6);
  // Negative allowance (including Unicode minus) is rejected.
  assert.ok('error' in startBody(aiPlan, 'req-ai-0001c', '−10', 'usd'));
  const tinyDefault = startBody({ ...aiPlan, estimatedNetUsd: -5e-7, minNetIncomeUsd: -5e-7 }, 'req-ai-0002', '0', 'usd');
  assert.ok('body' in tinyDefault && tinyDefault.body.minNetIncomeUsd === -0.0001);

  // Same-strike straddle (2 legs at 100,000) must span ±8%+ and find 2 breakevens
  const straddle = payoffCurve({
    netCreditUsd: -3000,
    index: 100_000,
    legs: [
      { symbol: 'BTC-22NOV26-100000-C', side: 'Buy', optionType: 'Call', strike: 100_000, delta: 0.5, qty: '1', mark: 1500, targetDelta: 0.5, estimatedFeeUsd: 0, feeCapUsd: 0, feeBasisPrice: 1500 },
      { symbol: 'BTC-22NOV26-100000-P', side: 'Buy', optionType: 'Put', strike: 100_000, delta: -0.5, qty: '1', mark: 1500, targetDelta: 0.5, estimatedFeeUsd: 0, feeCapUsd: 0, feeBasisPrice: 1500 },
    ],
  });
  assert.ok(straddle !== null);
  assert.ok(straddle.high - straddle.low >= 15_000, `同行权价跨式横轴宽度不应塌缩：${straddle.high - straddle.low}`);
  assert.equal(straddle.breakevens.length, 2);
});

test('formatDte：不足 1 天按小时，1 天以上按 1 位小数天', () => {
  const base = 1_700_000_000_000;
  assert.equal(formatDte(base + 12 * 3_600_000, base), '12h');
  assert.equal(formatDte(base + 7.5 * 86_400_000, base), '7.5d');
});

test('提案精简展示辅助函数：占位过滤、长文截断、有效期、合约标签、平仓匹配与设置摘要', () => {
  // isPlaceholderNote
  for (const blank of [null, undefined, '', '  ', '无', '暂无。', '不适用！', '无额外风险；', '已满足', '已达成', 'N/A', '--', 'none']) {
    assert.equal(isPlaceholderNote(blank), true, `应识别为占位词：${String(blank)}`);
  }
  for (const real of ['浮盈 40% 平仓', '跌破 95,000 止损', '关注临近到期 Gamma']) {
    assert.equal(isPlaceholderNote(real), false, `不应误判真实条件：${real}`);
  }

  // summarizeProposalText
  assert.deepEqual(summarizeProposalText('  短句\n换行  ', 40), { preview: '短句 换行', full: '短句\n换行', truncated: false });
  const sentCut = summarizeProposalText('近月隐波明显高于远月且偏度走陡，具备卖出近月的时间价值优势。远月保护腿锁住尾部风险并降低保证金占用。', 40);
  assert.equal(sentCut.truncated, true);
  assert.equal(sentCut.preview, '近月隐波明显高于远月且偏度走陡，具备卖出近月的时间价值优势。');
  const hardCut = summarizeProposalText('无标点超长连续文本测试'.repeat(6), 20);
  assert.equal(hardCut.truncated, true);
  assert.equal(hardCut.preview.length, 20);
  assert.ok(hardCut.preview.endsWith('…'));
  // Decimal point right at limit boundary must NOT be mistaken for a sentence break
  const decimalCut = summarizeProposalText('Spot BTC 100.5k breaks higher after CPI release', 13);
  assert.equal(decimalCut.truncated, true);
  assert.equal(decimalCut.preview, 'Spot BTC 100…');
  // Surrogate pair straddling limit-1 must not leave a lone high surrogate
  const emojiCut = summarizeProposalText(`${'测'.repeat(18)}🚀后续内容`, 20);
  assert.equal(emojiCut.truncated, true);
  assert.ok(emojiCut.preview.length <= 20 && emojiCut.preview.endsWith('…'));
  assert.equal(/[\uD800-\uDFFF]/.test(emojiCut.preview), false, '前端摘要截断不得产生孤立代理项');

  // formatAiExpiryRemaining
  const now = 1_700_000_000_000;
  assert.deepEqual(formatAiExpiryRemaining(now, now), { text: '已过期', expired: true });
  assert.deepEqual(formatAiExpiryRemaining(now - 5_000, now), { text: '已过期', expired: true });
  assert.deepEqual(formatAiExpiryRemaining(now + 20_000, now), { text: '剩 <1m', expired: false });
  assert.deepEqual(formatAiExpiryRemaining(now + 18 * 60_000, now), { text: '剩 18m', expired: false });
  assert.deepEqual(formatAiExpiryRemaining(now + 6 * 3_600_000, now), { text: '剩 6h', expired: false });
  assert.deepEqual(formatAiExpiryRemaining(now + 1.5 * 86_400_000, now), { text: '剩 1.5d', expired: false });

  // formatAiLegLabel
  const leg = formatAiLegLabel('BTC-15NOV26-102000-C', now + 7 * 86_400_000, null, now);
  assert.equal(leg.title, '15NOV26 · 102,000 C');
  assert.equal(leg.subtitle, 'BTC-15NOV26-102000-C');
  assert.equal(leg.dte, '7.0d');
  const legPut = formatAiLegLabel('BTC-22NOV26-92000-P', null, 92_000, now);
  assert.equal(legPut.title, '22NOV26 · 92,000 P');
  const legUsdt = formatAiLegLabel('BTC-25DEC26-47000-P-USDT', null, null, now);
  assert.equal(legUsdt.title, '25DEC26 · 47,000 P');
  assert.equal(legUsdt.subtitle, 'BTC-25DEC26-47000-P-USDT');
  const legUsdc = formatAiLegLabel('BTC-25DEC26-98000-C-USDC', null, null, now);
  assert.equal(legUsdc.title, '25DEC26 · 98,000 C');
  const badLeg = formatAiLegLabel('INVALID-SYMBOL', null, null, now);
  assert.deepEqual(badLeg, { title: 'INVALID-SYMBOL', subtitle: '', dte: null });

  // matchCloseTargetGroups
  const g1 = { groupId: 'group1111' };
  const g2 = { groupId: 'group2222' };
  assert.deepEqual(matchCloseTargetGroups({ output: { action: 'close', closeGroupId: 'all' } as never }, [g1, g2]), [g1, g2]);
  assert.deepEqual(matchCloseTargetGroups({ output: { action: 'close', closeGroupId: 'group2222' } as never }, [g1, g2]), [g2]);
  assert.deepEqual(matchCloseTargetGroups({ output: { action: 'close', closeGroupId: null } as never }, [g1]), [g1]);
  assert.deepEqual(matchCloseTargetGroups({ output: { action: 'close', closeGroupId: null } as never }, [g1, g2]), []);
  assert.deepEqual(matchCloseTargetGroups({ output: { action: 'open', closeGroupId: null } as never }, [g1]), []);

  // formatAiSettingsSummary
  assert.equal(formatAiSettingsSummary(baseSettings, 4), '定时关 · 允许裸卖 · 修订 #4');
  assert.equal(formatAiSettingsSummary({ ...baseSettings, enabled: true, intervalMinutes: 120, allowNakedShort: false }, 9), '定时 120m · 禁裸卖 · 修订 #9');
});

test('#154 历史提案只读详情辅助函数：有效状态、指数快照、运行记录清理标记与任务关联说明', () => {
  const now = Date.UTC(2026, 10, 13, 10, 0, 0);
  // effectiveAiProposalStatus: active past expiry flips to expired; terminal statuses remain verbatim.
  assert.equal(effectiveAiProposalStatus({ status: 'active', expiresAt: now + 1 }, now), 'active');
  assert.equal(effectiveAiProposalStatus({ status: 'active', expiresAt: now }, now), 'expired');
  assert.equal(effectiveAiProposalStatus({ status: 'executed', expiresAt: now - 60_000 }, now), 'executed');
  assert.equal(effectiveAiProposalStatus({ status: 'ignored', expiresAt: now - 60_000 }, now), 'ignored');
  assert.equal(effectiveAiProposalStatus({ status: 'superseded', expiresAt: now - 60_000 }, now), 'superseded');
  assert.equal(effectiveAiProposalStatus({ status: 'invalid', expiresAt: now - 60_000 }, now), 'invalid');

  // formatAiUtcSeconds & formatAiSnapshotSummary: never falls back to live market data when null.
  assert.equal(formatAiUtcSeconds(now), '2026-11-13 10:00:00 UTC');
  assert.equal(formatAiUtcSeconds(null), '未记录');
  assert.deepEqual(formatAiSnapshotSummary(101_234.5, now), {
    hasSnapshot: true,
    indexText: '101,234.50',
    atText: '2026-11-13 10:00:00 UTC',
  });
  assert.deepEqual(formatAiSnapshotSummary(null, null), {
    hasSnapshot: false,
    indexText: '未记录',
    atText: '未记录',
  });

  // resolveProposalRun: matches retained run or explicitly marks pruned run.
  const retainedRun: AiRunRecord = {
    id: 'run0000000000001',
    trigger: 'manual',
    startedAt: now - 5_000,
    finishedAt: now,
    status: 'succeeded',
    durationMs: 5_000,
    provider: 'agy',
    model: 'gemini-2.5-pro',
    proposalId: 'prop000000000001',
    error: null,
    newsCount: 3,
    chainExpiries: 5,
  };
  const found = resolveProposalRun({ runId: 'run0000000000001' }, [retainedRun]);
  assert.equal(found.found, true);
  if (found.found) assert.equal(found.run.id, 'run0000000000001');
  const pruned = resolveProposalRun({ runId: 'run9999999999999' }, [retainedRun]);
  assert.deepEqual(pruned, { found: false, runId: 'run9999999999999', missingLabel: '运行记录已清理' });

  // describeProposalTaskLink: distinguishes normal task, close-all caveat, hold/wait, invalid, and empty taskId reopen ambiguity.
  const executed = describeProposalTaskLink({ status: 'executed', taskId: 'task-open-01', output: { action: 'open', closeGroupId: null } as never });
  assert.equal(executed.taskId, 'task-open-01');
  assert.match(executed.note, /关联执行任务/);

  const closeAll = describeProposalTaskLink({ status: 'executed', taskId: 'task-close-02', output: { action: 'close', closeGroupId: 'all' } as never });
  assert.equal(closeAll.taskId, 'task-close-02');
  assert.match(closeAll.note, /close-all.*最后一次提交/);

  const closeAllPartial = describeProposalTaskLink({ status: 'active', taskId: null, output: { action: 'close', closeGroupId: 'all' } as never });
  assert.equal(closeAllPartial.taskId, null);
  assert.match(closeAllPartial.note, /close-all 仅完成部分组平仓/);

  const hold = describeProposalTaskLink({ status: 'superseded', taskId: null, output: { action: 'hold', closeGroupId: null } as never });
  assert.equal(hold.taskId, null);
  assert.match(hold.note, /持有 \/ 观望/);

  const invalid = describeProposalTaskLink({ status: 'invalid', taskId: null, output: { action: 'open', closeGroupId: null } as never });
  assert.equal(invalid.taskId, null);
  assert.match(invalid.note, /风控拦截/);

  const reopenedOrUnfilled = describeProposalTaskLink({ status: 'active', taskId: null, output: { action: 'open', closeGroupId: null } as never });
  assert.equal(reopenedOrUnfilled.taskId, null);
  assert.match(reopenedOrUnfilled.note, /零成交失败\/停止后已恢复/);
});
