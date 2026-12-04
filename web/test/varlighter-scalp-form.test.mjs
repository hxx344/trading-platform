// 单边剥头皮实盘前端表单与预设校验（web/src/varlighter/varlighter-scalp-form.ts）：
// 确保前端镜像的 6 套预设、限额范围、配对参数范围与推荐预设映射和后端 src/varlighter/scalp.ts 1:1 完全一致，
// 并验证分标的编辑、同合约冲突检测、脏草稿保留、开启确认提示与延时统计聚合。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_SCALP_LIVE_LIMITS as SERVER_LIMITS,
  SCALP_LIVE_LIMIT_RANGES as SERVER_LIMIT_RANGES,
  SCALP_LIVE_PAIR_RANGES as SERVER_PAIR_RANGES,
  SCALP_PRESETS as SERVER_PRESETS,
  recommendedScalpPreset,
} from '../../src/varlighter/scalp.ts';
import {
  SCALP_TELEMETRY_DEFAULT_HOURS as SERVER_TEL_DEFAULT_HOURS,
  SCALP_TELEMETRY_DEFAULT_LIMIT as SERVER_TEL_DEFAULT_LIMIT,
  SCALP_TELEMETRY_MAX_HOURS as SERVER_TEL_MAX_HOURS,
} from '../../src/varlighter/scalp-telemetry.ts';
import {
  SCALP_PROFIT_DEFAULT_HOURS as SERVER_PROFIT_DEFAULT_HOURS,
  SCALP_PROFIT_DEFAULT_POINTS as SERVER_PROFIT_DEFAULT_POINTS,
} from '../../src/varlighter/scalp-profit.ts';
import { bandPath } from '../src/svg-plot-geometry.ts';
import {
  DEFAULT_SCALP_LIVE_LIMITS,
  DEFAULT_SCALP_PROFIT_HOURS,
  DEFAULT_SCALP_TELEMETRY_HOURS,
  SCALP_LIVE_LIMIT_RANGES,
  SCALP_LIVE_PAIR_RANGES,
  SCALP_PRESETS,
  SCALP_PROFIT_POINTS,
  SCALP_PROFIT_RANGES,
  SCALP_TELEMETRY_RANGES,
  SCALP_TELEMETRY_TABLE_LIMIT,
  SCALP_EXIT_SHORT,
  applyPresetToPairForm,
  buildLegacyScalpProfitView,
  buildScalpProfitPlotModel,
  detectMatchingPresetId,
  findDuplicateEntropyContracts,
  formatScalpCandidateFee,
  formatScalpFeeBps,
  formatScalpFeeModelNote,
  formatScalpProfitFactor,
  formatScalpTelemetryLink,
  formatScalpTelemetrySummary,
  formatScalpTodayFoot,
  mergeScalpProfitPairs,
  mergeServerIntoDraft,
  orphanScalpPairs,
  parseScalpConfigForm,
  parseScalpProfitView,
  parseScalpTelemetryView,
  recommendedScalpPresetId,
  scalpProfitCoverageNote,
  scalpProfitRangeLabel,
  scalpProfitTickDigits,
  scalpProfitUrl,
  sameScalpConfigForm,
  scalpConfigToForm,
  scalpEnableConfirmText,
  scalpLeadFeedFoot,
  scalpLinkLatency,
  scalpReasonLabel,
  scalpTelemetryCoverageNote,
  scalpTelemetryRangeLabel,
  scalpTelemetryUrl,
  summarizeOrderLatency,
} from '../src/varlighter/varlighter-scalp-form.ts';
import { parseRoute } from '../src/route-parse.ts';

const cand = (pairKey, conflict = null) => {
  const [left, right] = pairKey.split('|');
  const [lv, ls] = left.split(':');
  const [, es] = right.split(':');
  return {
    pairKey,
    symbol: es,
    lead: { venue: lv, symbol: ls, name: lv === 'binance' ? 'Binance 美股永续' : lv === 'rh' ? 'Lighter RH' : 'Lighter' },
    entropy: { venue: 'entropy', symbol: es, name: 'Entropy' },
    entropyCoin: `io:${es}`,
    quoteAsset: lv === 'binance' ? (ls.endsWith('USDC') ? 'USDC' : 'USDT') : null,
    priceGapBps: lv === 'binance' ? 1.5 : null,
    eligible: true,
    identity: 'verified',
    growthMode: 'enabled',
    feeBps: 0.2,
    config: { enabled: false, presetId: recommendedScalpPresetId(pairKey), ...SCALP_PRESETS[0].params },
    recommendedPresetId: recommendedScalpPresetId(pairKey),
    blocker: null,
    conflict,
  };
};

test('前端与后端剥头皮预设、参数范围与推荐映射 1:1 完全一致', () => {
  assert.deepEqual(SCALP_PRESETS, SERVER_PRESETS);
  assert.deepEqual(DEFAULT_SCALP_LIVE_LIMITS, SERVER_LIMITS);
  assert.deepEqual(SCALP_LIVE_LIMIT_RANGES, SERVER_LIMIT_RANGES);
  assert.deepEqual(SCALP_LIVE_PAIR_RANGES, SERVER_PAIR_RANGES);

  for (const key of [
    'binance:SNDKUSDT|entropy:SNDK',
    'binance:SNDKUSDC|entropy:SNDK',
    'binance:NVDAUSDT|entropy:NVDA',
    'binance:AAPLUSDT|entropy:AAPL',
    'binance:TSLAUSDT|entropy:TSLA',
    'entropy:SNDK|binance:SNDKUSDT',
  ]) {
    assert.equal(recommendedScalpPresetId(key), recommendedScalpPreset(key).id, key);
  }
  assert.deepEqual(parseRoute('#/varlighter/scalp'), { page: 'varlighter', tab: 'scalp', symbol: null });
});

test('分标的预设填入、同合约互斥检查与范围拦截', () => {
  const candidates = [cand('binance:SNDKUSDT|entropy:SNDK'), cand('binance:SNDKUSDC|entropy:SNDK'), cand('binance:NVDAUSDT|entropy:NVDA')];
  const form = scalpConfigToForm({ on: true, limits: SERVER_LIMITS, pairs: {} }, candidates);

  // 给 binance:SNDKUSDT 应用 sndk_impulse，给 binance:NVDAUSDT 应用 nvda_conservative_rev
  form.pairs['binance:SNDKUSDT|entropy:SNDK'] = { ...applyPresetToPairForm(form.pairs['binance:SNDKUSDT|entropy:SNDK'], 'sndk_impulse'), enabled: true };
  form.pairs['binance:NVDAUSDT|entropy:NVDA'] = { ...applyPresetToPairForm(form.pairs['binance:NVDAUSDT|entropy:NVDA'], 'nvda_conservative_rev'), enabled: true };

  assert.equal(findDuplicateEntropyContracts(form, candidates).size, 0);
  const okRes = parseScalpConfigForm(form, candidates);
  assert.equal(okRes.ok, true);
  if (okRes.ok) {
    assert.equal(okRes.value.pairs['binance:SNDKUSDT|entropy:SNDK'].windowMs, 500);
    assert.equal(okRes.value.pairs['binance:SNDKUSDT|entropy:SNDK'].exit, 'flip');
    assert.equal(okRes.value.pairs['binance:NVDAUSDT|entropy:NVDA'].exit, 'reverse');
    assert.equal(okRes.value.pairs['binance:NVDAUSDT|entropy:NVDA'].notionalUsd, 300);
    assert.equal('trailBps' in okRes.value.pairs['binance:NVDAUSDT|entropy:NVDA'], false, '非 trail 配对不序列化 trailBps');
    assert.match(scalpEnableConfirmText(okRes.value) ?? '', /binance:SNDKUSDT\|entropy:SNDK.*binance:NVDAUSDT\|entropy:NVDA/);
  }

  // nvda_trail 预设套用、识别、trailBps 校验与中文标签
  form.pairs['binance:NVDAUSDT|entropy:NVDA'] = { ...applyPresetToPairForm(form.pairs['binance:NVDAUSDT|entropy:NVDA'], 'nvda_trail'), enabled: true };
  assert.equal(detectMatchingPresetId({ ...form.pairs['binance:NVDAUSDT|entropy:NVDA'], exitBps: '99' }), 'nvda_trail', 'trail 预设匹配忽略隐藏的 exitBps');
  const trailRes = parseScalpConfigForm({
    ...form,
    pairs: { ...form.pairs, 'binance:NVDAUSDT|entropy:NVDA': { ...form.pairs['binance:NVDAUSDT|entropy:NVDA'], exitBps: '0.1' } },
  }, candidates);
  assert.equal(trailRes.ok, true, 'trail 模式隐藏的 exitBps 不阻塞保存');
  if (trailRes.ok) {
    assert.equal(trailRes.value.pairs['binance:NVDAUSDT|entropy:NVDA'].exit, 'trail');
    assert.equal(trailRes.value.pairs['binance:NVDAUSDT|entropy:NVDA'].trailBps, 6);
  }
  assert.equal(SCALP_EXIT_SHORT.trail, '峰值追踪');
  assert.equal(scalpReasonLabel('trail'), '峰值回撤止盈/止损');
  assert.equal(sameScalpConfigForm(form, {
    ...form,
    pairs: { ...form.pairs, 'binance:SNDKUSDT|entropy:SNDK': { ...form.pairs['binance:SNDKUSDT|entropy:SNDK'], trailBps: '12' } },
  }), true, '非 trail 配对隐藏字段 trailBps 不触发误报未保存');
  assert.equal(parseScalpConfigForm({
    ...form,
    pairs: { ...form.pairs, 'binance:SNDKUSDT|entropy:SNDK': { ...form.pairs['binance:SNDKUSDT|entropy:SNDK'], trailBps: '0.2' } },
  }, candidates).ok, true, '非 trail 模式隐藏字段 trailBps 不阻塞保存');
  form.pairs['binance:NVDAUSDT|entropy:NVDA'].trailBps = '0.2';
  assert.equal(parseScalpConfigForm(form, candidates).ok, false);

  // 同时开启同合约 binance:SNDKUSDC|entropy:SNDK -> 前端立即阻断并标记两个冲突对
  form.pairs['binance:SNDKUSDC|entropy:SNDK'].enabled = true;
  const dups = findDuplicateEntropyContracts(form, candidates);
  assert.equal(dups.get('binance:SNDKUSDT|entropy:SNDK'), 'binance:SNDKUSDC|entropy:SNDK');
  assert.equal(dups.get('binance:SNDKUSDC|entropy:SNDK'), 'binance:SNDKUSDT|entropy:SNDK');
  const dupRes = parseScalpConfigForm(form, candidates);
  assert.equal(dupRes.ok, false);

  // 关闭重复对，但触发冲突阻断
  form.pairs['binance:SNDKUSDC|entropy:SNDK'].enabled = false;
  const withConflict = parseScalpConfigForm(form, [cand('binance:SNDKUSDT|entropy:SNDK', '账户冲突'), cand('binance:SNDKUSDC|entropy:SNDK'), cand('binance:NVDAUSDT|entropy:NVDA')]);
  assert.equal(withConflict.ok, false);
  if (!withConflict.ok) assert.match(withConflict.error, /冲突/);

  // 范围越界校验（含全局限额全部 5 个字段上下界/小数/非法字符串与未知预设回退）
  form.pairs['binance:NVDAUSDT|entropy:NVDA'].triggerBps = '0.1';
  const badRange = parseScalpConfigForm(form, candidates);
  assert.equal(badRange.ok, false);

  const validForm = scalpConfigToForm({ on: true, limits: SERVER_LIMITS, pairs: {} }, candidates);
  for (const [field, [min, max, integer]] of Object.entries(SCALP_LIVE_LIMIT_RANGES)) {
    assert.equal(parseScalpConfigForm({ ...validForm, limits: { ...validForm.limits, [field]: String(min) } }, candidates).ok, true, `${field} min`);
    assert.equal(parseScalpConfigForm({ ...validForm, limits: { ...validForm.limits, [field]: String(max) } }, candidates).ok, true, `${field} max`);
    assert.equal(parseScalpConfigForm({ ...validForm, limits: { ...validForm.limits, [field]: String(min - 1) } }, candidates).ok, false, `${field} below min`);
    assert.equal(parseScalpConfigForm({ ...validForm, limits: { ...validForm.limits, [field]: String(max + 1) } }, candidates).ok, false, `${field} above max`);
    for (const badVal of ['abc', 'NaN', 'Infinity', '']) {
      assert.equal(parseScalpConfigForm({ ...validForm, limits: { ...validForm.limits, [field]: badVal } }, candidates).ok, false, `${field}=${badVal}`);
    }
    if (integer) {
      assert.equal(parseScalpConfigForm({ ...validForm, limits: { ...validForm.limits, [field]: '1.5' } }, candidates).ok, false, `${field} non-int`);
    }
  }
  const unchangedPair = validForm.pairs['binance:SNDKUSDT|entropy:SNDK'];
  assert.deepEqual(applyPresetToPairForm(unchangedPair, 'nonexistent'), unchangedPair);
});

test('脏草稿保留与延时遥测汇总', () => {
  const candidates = [cand('binance:SNDKUSDT|entropy:SNDK')];
  const cfg1 = { on: false, limits: SERVER_LIMITS, pairs: {} };
  let draft = mergeServerIntoDraft(null, cfg1, candidates);
  assert.equal(draft.diverged, false);

  // 未修改时随服务端刷新自动更新
  const cfg2 = { on: true, limits: { ...SERVER_LIMITS, dailyLossUsd: 30 }, pairs: {} };
  draft = mergeServerIntoDraft(draft, cfg2, candidates);
  assert.equal(draft.form.limits.dailyLossUsd, '30');
  assert.equal(draft.diverged, false);

  // 本地已修改未保存时，服务端变了也不覆盖用户输入，标 diverged
  draft = { ...draft, form: { ...draft.form, limits: { ...draft.form.limits, maxOpen: '3' } } };
  const cfg3 = { on: true, limits: { ...SERVER_LIMITS, dailyLossUsd: 50 }, pairs: {} };
  draft = mergeServerIntoDraft(draft, cfg3, candidates);
  assert.equal(draft.form.limits.maxOpen, '3');
  assert.equal(draft.diverged, true);

  // 遥测 P50 / P90 / 平均滑点汇总 + flip 同 clientId 去重合并
  const fakeView = {
    positions: [{
      pairKey: 'binance:SNDKUSDT|entropy:SNDK',
      orders: [{ clientId: 2, qty: 2, filledQty: 2, sentAt: 2000, confirmAt: 2800, slippageBps: 2.0, totalMs: 800 }],
    }],
    trades: [{
      id: 't1',
      pairKey: 'binance:SNDKUSDT|entropy:SNDK',
      orders: [
        { clientId: 1, sentAt: 1000, confirmAt: 1650, qty: 1, filledQty: 1, slippageBps: 1.0, totalMs: 650 },
        { clientId: 2, sentAt: 2000, confirmAt: 2800, qty: 1, filledQty: 1, slippageBps: 2.0, totalMs: 800 },
        { clientId: 3, sentAt: 3000, confirmAt: 3900, qty: 1, filledQty: 0, slippageBps: null, totalMs: 900 },
      ],
    }],
  };
  const stats = summarizeOrderLatency(fakeView);
  assert.deepEqual([stats.sent, stats.filled, stats.p50TotalMs, stats.p90TotalMs, stats.avgSlippageBps], [3, 2, 800, 900, 1.5]);
  const dedupOrder = stats.recentOrders.find(item => item.order.clientId === 2).order;
  assert.equal(dedupOrder.qty, 3);
  assert.equal(dedupOrder.filledQty, 3);

  // 仅目录新增候选、serverCfg 未变时，不误标 diverged 且为新增候选补入默认表单
  draft = mergeServerIntoDraft(draft, cfg3, [cand('binance:SNDKUSDT|entropy:SNDK'), cand('binance:NVDAUSDT|entropy:NVDA')]);
  assert.equal(draft.diverged, true);
  let cleanDraft = mergeServerIntoDraft(null, cfg3, [cand('binance:SNDKUSDT|entropy:SNDK')]);
  cleanDraft = { ...cleanDraft, form: { ...cleanDraft.form, limits: { ...cleanDraft.form.limits, maxOpen: '4' } } };
  cleanDraft = mergeServerIntoDraft(cleanDraft, cfg3, [cand('binance:SNDKUSDT|entropy:SNDK'), cand('binance:NVDAUSDT|entropy:NVDA')]);
  assert.equal(cleanDraft.diverged, false, '目录新增候选但服务端配置未变时，不误报 diverged');
  assert.ok('binance:NVDAUSDT|entropy:NVDA' in cleanDraft.form.pairs);

  // orphan 配对检测与保存拦截（启用孤儿拦，停用孤儿放行）
  const formWithOrphan = scalpConfigToForm({
    on: false,
    limits: SERVER_LIMITS,
    pairs: { 'binance:AAPLUSDT|entropy:AAPL': { enabled: true, presetId: 'nvda_conservative_rev', ...SERVER_PRESETS[4].params } },
  }, [cand('binance:SNDKUSDT|entropy:SNDK')]);
  assert.deepEqual(orphanScalpPairs(formWithOrphan, [cand('binance:SNDKUSDT|entropy:SNDK')]).map(o => o.pairKey), ['binance:AAPLUSDT|entropy:AAPL']);
  assert.equal(parseScalpConfigForm(formWithOrphan, [cand('binance:SNDKUSDT|entropy:SNDK')]).ok, false);
  formWithOrphan.pairs['binance:AAPLUSDT|entropy:AAPL'].enabled = false;
  assert.equal(parseScalpConfigForm(formWithOrphan, [cand('binance:SNDKUSDT|entropy:SNDK')]).ok, true);

  // on=false 时含 conflict 仍阻断；开关关时确认文案为 null；custom 回落
  const activeHoldForm = scalpConfigToForm({ on: false, limits: SERVER_LIMITS, pairs: {} }, [cand('binance:SNDKUSDT|entropy:SNDK', '剥头皮账户在 Entropy SNDK 还有持仓')]);
  activeHoldForm.pairs['binance:SNDKUSDT|entropy:SNDK'].enabled = true;
  assert.equal(parseScalpConfigForm(activeHoldForm, [cand('binance:SNDKUSDT|entropy:SNDK', '剥头皮账户在 Entropy SNDK 还有持仓')]).ok, false);
  assert.equal(scalpEnableConfirmText({ on: false, limits: SERVER_LIMITS, pairs: {} }), null);
  assert.equal(detectMatchingPresetId({ ...activeHoldForm.pairs['binance:SNDKUSDT|entropy:SNDK'], triggerBps: '99' }), 'custom');
});

test('链路延时：优先用校正后的到达延迟，没有时钟差估计时标明未校正，旧版服务没有字段时不显示', () => {
  const dist = (n, p50, p90) => ({ n, min: p50, p50, p90, max: p90 });
  const lead = lag => ({ leadFeed: { ...(lag ? { lag } : {}) }, entropyExec: null });
  assert.equal(scalpLinkLatency(lead(null)), null);
  assert.deepEqual(
    scalpLinkLatency({
      leadFeed: { lag: { windowMs: 300_000, rawMs: dist(120, 60, 140.4), clock: { offsetMs: 25, rttMs: 20, at: 1 }, clockError: null, adjustedMs: { p50: 85, p90: 165.4 } } },
      entropyExec: { pingRttMs: dist(40, 8.26, 42.5), lastPingRttMs: 9 },
    }),
    { feed: 'P50 85ms / P90 165ms · 120 条', exec: 'P50 8.3ms / P90 43ms · 40 次' },
  );
  assert.deepEqual(
    scalpLinkLatency(lead({ windowMs: 300_000, rawMs: dist(3, -12.4, 30), clock: null, clockError: 'x', adjustedMs: null })),
    { feed: 'P50 -12ms / P90 30ms（未校正时钟差） · 3 条', exec: '—' },
  );
  assert.deepEqual(
    scalpLinkLatency({ leadFeed: { lag: { windowMs: 300_000, rawMs: { n: 0, min: null, p50: null, p90: null, max: null }, clock: null, clockError: null, adjustedMs: null } }, entropyExec: { pingRttMs: dist(0, null, null), lastPingRttMs: null } }),
    { feed: '—', exec: '—' },
  );
  // 带 E-T 与 本机-E 拆分
  assert.deepEqual(
    scalpLinkLatency({
      leadFeed: {
        lag: {
          windowMs: 300_000,
          rawMs: dist(4096, 13.2, 30.4),
          clock: { offsetMs: 8.6, rttMs: 20.9, at: 1 },
          clockError: null,
          adjustedMs: { p50: 13.2, p90: 30.4 },
          exchangeQueueMs: dist(4096, 3.1, 8.4),
          wireRawMs: dist(4096, 1.5, 13.4),
          wireAdjustedMs: { p50: 10.1, p90: 22.0 },
        },
      },
      entropyExec: null,
    }),
    { feed: 'P50 13ms / P90 30ms（币安内部 P50 3.1ms / P90 8.4ms · 网络与本机 P50 10ms / P90 22ms） · 4096 条', exec: '—' },
  );
  // 未校正时钟差时，网络与本机走 wireRawMs
  assert.deepEqual(
    scalpLinkLatency(lead({
      windowMs: 300_000,
      rawMs: dist(10, -4.2, 12),
      clock: null,
      clockError: 'err',
      adjustedMs: null,
      exchangeQueueMs: dist(10, 2.0, 4.0),
      wireRawMs: dist(10, -6.2, 8.0),
      wireAdjustedMs: null,
    })),
    { feed: 'P50 -4.2ms / P90 12ms（未校正时钟差）（币安内部 P50 2.0ms / P90 4.0ms · 网络与本机 P50 -6.2ms / P90 8.0ms） · 10 条', exec: '—' },
  );
});

test('Binance WS 连接摘要：区分待机、3 路直连、未连与旧服', () => {
  assert.equal(scalpLeadFeedFoot({ connected: false, subscribedCount: 0, targetCount: 15, connections: 0, targetConnections: 0 }), 'Binance WS 待机（0/15）');
  assert.equal(scalpLeadFeedFoot({ connected: true, subscribedCount: 1, targetCount: 15, connections: 3, targetConnections: 3, transport: 'direct' }), 'Binance WS 已连（1/15 · 3/3 路 · 无压缩）');
  assert.equal(scalpLeadFeedFoot({ connected: false, subscribedCount: 0, targetCount: 15, connections: 0, targetConnections: 3 }), 'Binance WS 未连（0/15）');
  // 旧版服务缺少新字段
  assert.equal(scalpLeadFeedFoot({ connected: true, subscribedCount: 15, targetCount: 15 }), 'Binance WS 已连（15/15）');
  assert.equal(scalpLeadFeedFoot({ connected: false, subscribedCount: 0, targetCount: 15 }), 'Binance WS 未连（0/15）');
});

test('时间范围遥测：URL/标签、前后端常量一致、摘要截断文案、链路拆解与诚实覆盖起点提示', () => {
  assert.equal(DEFAULT_SCALP_TELEMETRY_HOURS, SERVER_TEL_DEFAULT_HOURS);
  assert.equal(SCALP_TELEMETRY_TABLE_LIMIT, SERVER_TEL_DEFAULT_LIMIT);
  assert.equal(SCALP_TELEMETRY_RANGES.at(-1)?.hours, SERVER_TEL_MAX_HOURS);
  assert.deepEqual(SCALP_TELEMETRY_RANGES.map(r => r.hours), [1, 6, 24, 72, 168, 336]);
  assert.equal(scalpTelemetryRangeLabel(1), '1 小时');
  assert.equal(scalpTelemetryRangeLabel(24), '1 天');
  assert.equal(scalpTelemetryRangeLabel(168), '7 天');
  assert.equal(scalpTelemetryRangeLabel(48), '2 天');
  assert.equal(scalpTelemetryRangeLabel(12), '12 小时');
  assert.equal(scalpTelemetryUrl(168), '/api/varlighter/scalp/telemetry?hours=168&limit=40');
  assert.throws(() => parseScalpTelemetryView({ hours: 'bad' }), /应答格式不对/);
  assert.throws(() => parseScalpTelemetryView({ hours: 24, summary: { totalMs: { n: 0 }, slippageBps: { n: 0 } }, link: {}, orders: [] }), /应答格式不对/);

  const dist = (n, p50, p90) => ({ n, min: p50, p50, p90, max: p90 });
  const emptyDist = () => ({ n: 0, min: null, p50: null, p90: null, max: null });
  const validPayload = {
    hours: 24,
    summary: { totalMs: emptyDist(), slippageBps: { ...emptyDist(), mean: null } },
    link: {
      feedAdjustedMs: emptyDist(), feedRawMs: emptyDist(), exchangeQueueMs: emptyDist(),
      wireAdjustedMs: emptyDist(), wireRawMs: emptyDist(), execPingRttMs: emptyDist(),
    },
    orders: [],
  };
  assert.equal(parseScalpTelemetryView(validPayload).hours, 24);
  const baseSummary = {
    sent: 120, filled: 80, iocMiss: 35, otherZero: 5, fillRate: 80 / 120,
    byRole: { open: { sent: 60, filled: 40 }, flip: { sent: 40, filled: 25 }, close: { sent: 20, filled: 15 } },
    totalMs: dist(120, 734.2, 906.4), prepMs: dist(120, 4, 8), httpMs: dist(120, 730, 900),
    slippageBps: { ...dist(80, 0.3, 1.2), mean: 0.42 }, earliestSentAt: 1000, latestSentAt: 2000, truncated: false,
  };
  assert.equal(
    formatScalpTelemetrySummary({ summary: baseSummary, ordersShown: 40, ordersTotal: 120 }),
    '共 120 笔 · 成交 80 笔 · P50 734ms / P90 906ms · 均滑点 0.42 bps · 表列最新 40 笔',
  );
  assert.equal(
    formatScalpTelemetrySummary({ summary: { ...baseSummary, sent: 0, filled: 0, totalMs: emptyDist(), slippageBps: { ...emptyDist(), mean: null } }, ordersShown: 0, ordersTotal: 0 }),
    '共 0 笔 · 成交 0 笔 · P50 — / P90 — · 均滑点 —',
  );
  assert.equal(
    formatScalpTelemetrySummary({ summary: { ...baseSummary, sent: 12, filled: 10 }, ordersShown: 12, ordersTotal: 12 }),
    '共 12 笔 · 成交 10 笔 · P50 734ms / P90 906ms · 均滑点 0.42 bps',
  );
  assert.equal(
    formatScalpTelemetrySummary({ summary: { ...baseSummary, truncated: true }, ordersShown: 40, ordersTotal: 62000 }),
    '共 62000 笔（汇总取最新 120 笔） · 成交 80 笔 · P50 734ms / P90 906ms · 均滑点 0.42 bps · 表列最新 40 笔',
  );

  // 全量校正与部分校正、未校正时钟差、空分布
  assert.deepEqual(
    formatScalpTelemetryLink({
      feedAdjustedMs: emptyDist(), feedRawMs: emptyDist(), exchangeQueueMs: emptyDist(),
      wireAdjustedMs: emptyDist(), wireRawMs: emptyDist(), execPingRttMs: emptyDist(),
      earliestFeedAt: null, earliestExecAt: null, firstFeedInWindowAt: null, firstExecInWindowAt: null,
    }),
    { feed: '—', exec: '—' },
  );
  assert.deepEqual(
    formatScalpTelemetryLink({
      feedAdjustedMs: dist(500, 15.2, 46.1), feedRawMs: dist(500, 3.2, 34.1),
      exchangeQueueMs: dist(500, 3.1, 8.4), wireAdjustedMs: dist(500, 12.1, 38.0), wireRawMs: dist(500, 0.1, 26.0),
      execPingRttMs: dist(239, 5.8, 7.3), earliestFeedAt: 1, earliestExecAt: 1, firstFeedInWindowAt: 1, firstExecInWindowAt: 1,
    }),
    {
      feed: 'P50 15ms / P90 46ms（币安内部 P50 3.1ms / P90 8.4ms · 网络与本机 P50 12ms / P90 38ms） · 500 条',
      exec: 'P50 5.8ms / P90 7.3ms · 239 次',
    },
  );
  assert.equal(
    formatScalpTelemetryLink({
      feedAdjustedMs: dist(480, 15, 40), feedRawMs: dist(500, 3, 28),
      exchangeQueueMs: dist(0, null, null), wireAdjustedMs: dist(0, null, null), wireRawMs: dist(0, null, null),
      execPingRttMs: dist(0, null, null), earliestFeedAt: 1, earliestExecAt: null, firstFeedInWindowAt: 1, firstExecInWindowAt: null,
    }).feed,
    'P50 15ms / P90 40ms · 已校正 480 / 500 条',
  );
  assert.equal(
    formatScalpTelemetryLink({
      feedAdjustedMs: dist(0, null, null), feedRawMs: dist(12, -4.2, 12),
      exchangeQueueMs: dist(12, 2.0, 4.0), wireAdjustedMs: dist(0, null, null), wireRawMs: dist(12, -6.2, 8.0),
      execPingRttMs: dist(0, null, null), earliestFeedAt: 1, earliestExecAt: null, firstFeedInWindowAt: 1, firstExecInWindowAt: null,
    }).feed,
    'P50 -4.2ms / P90 12ms（未校正时钟差）（币安内部 P50 2.0ms / P90 4.0ms · 网络与本机 P50 -6.2ms / P90 8.0ms） · 12 条',
  );

  // 覆盖起点提示
  const fmt = ms => `T${ms}`;
  assert.equal(scalpTelemetryCoverageNote({ from: 1_000_000, telemetrySince: null, earliestOrderAt: null }, fmt), null);
  assert.equal(scalpTelemetryCoverageNote({ from: 1_000_000, telemetrySince: 1_000_000 + 60_000, earliestOrderAt: null }, fmt), null);
  assert.equal(scalpTelemetryCoverageNote({ from: 1_000_000, telemetrySince: 1_000_000 + 600_000, earliestOrderAt: null }, fmt), '记录始于 T1600000');
  assert.equal(scalpTelemetryCoverageNote({ from: 1_000_000, telemetrySince: 1_000_000 + 600_000, earliestOrderAt: 1_000_000 + 700_000 }, fmt), '记录始于 T1600000');
  assert.equal(scalpTelemetryCoverageNote({ from: 1_000_000, telemetrySince: 1_000_000 + 600_000, earliestOrderAt: 1_000_000 + 100_000 }, fmt), '全量记录始于 T1600000（更早仅含升级前保留样本）');
});

test('130% 返佣口径展示：负费率格式化、候选拆分、自返+推荐口径说明与旧版服务回退', () => {
  assert.equal(formatScalpFeeBps(-0.2592), '-0.2592');
  assert.equal(formatScalpFeeBps(0.1728), '0.1728');
  assert.equal(formatScalpFeeBps(0.864), '0.864');
  assert.equal(formatScalpFeeBps(0.9), '0.9');
  assert.equal(formatScalpFeeBps(-0), '0');
  assert.equal(formatScalpFeeBps(null), '—');

  assert.equal(
    formatScalpCandidateFee({ feeBps: -0.2592, grossFeeBps: 0.864, rebateBps: 1.1232, feeSource: 'snapshot' }),
    '返后净 -0.2592 bps（实扣 0.864）',
  );
  assert.equal(formatScalpCandidateFee({ feeBps: 0.2 }), '单边 0.2 bps');
  assert.equal(formatScalpCandidateFee({ feeBps: null }), '费率未知');

  assert.equal(formatScalpFeeModelNote(undefined, () => '12:00'), null);
  const note = formatScalpFeeModelNote({
    tier: 'T3',
    label: 'Entropy T3 自返 80%（160%×50%）+ 推荐人 T4 全返 50%（100%×50%）= 130%',
    rebateRate: 1.3,
    selfRebateRate: 0.8,
    referrerRebateRate: 0.5,
    source: 'snapshot',
    snapshotAt: 123,
    userCrossRate: 0.00045,
    referralDiscount: 0.04,
    stakingDiscount: 0,
    grossFeeBps: 0.864,
    rebateBps: 1.1232,
    selfRebateBps: 0.6912,
    referrerRebateBps: 0.432,
    netFeeBps: -0.2592,
    roundTripNetFeeBps: -0.5184,
  }, () => '12:00');
  assert.ok(note?.includes('实扣 0.864 bps − 返佣 1.1232 bps（自返 0.6912 + 推荐全返 0.432） = 单边净 -0.2592 bps（往返 -0.5184 bps'));
  assert.ok(note?.includes('HL 费率快照 12:00，含 推荐折扣 4%'));

  // 旧版 v0.175.0 应答不含 selfRebateBps / referrerRebateBps 时仍正常退回合并展示
  const legacyNote = formatScalpFeeModelNote({
    tier: 'T3',
    label: 'Entropy T3（Preferred · 160%×50% = 80% 返佣）',
    rebateRate: 0.8,
    source: 'catalog',
    snapshotAt: null,
    userCrossRate: null,
    referralDiscount: null,
    stakingDiscount: null,
    grossFeeBps: 0.9,
    rebateBps: 0.72,
    netFeeBps: 0.18,
    roundTripNetFeeBps: 0.36,
  }, () => '12:00');
  assert.ok(legacyNote?.includes('实扣 0.9 bps − 返佣 0.72 bps = 单边净 0.18 bps（往返 0.36 bps'));

  const fmtUsd = (v, d = 2) => `$${v.toFixed(d)}`;
  const fmtSigned = (v, d = 2) => `${v >= 0 ? '+' : '-'}$${Math.abs(v).toFixed(d)}`;
  assert.equal(
    formatScalpTodayFoot({ todayNetBeforeRebateUsd: -0.5, todayRebateUsd: 1.12, config: { limits: { dailyLossUsd: 20 } }, skipStats: { total: 3 } }, fmtUsd, fmtSigned),
    '返前 -$0.50 · 预期返 +$1.12 · 日亏上限 $20 · 今日跳过 3 次',
  );
  assert.equal(
    formatScalpTodayFoot({ config: { limits: { dailyLossUsd: 20 } }, skipStats: { total: 0 } }, fmtUsd, fmtSigned),
    '日亏上限 $20 · 今日跳过 0 次',
  );
});

test('剥头皮盈利曲线纯函数：常量一致、单笔锚点、404 降级曲线、覆盖提示与阶梯面积路径', () => {
  assert.equal(DEFAULT_SCALP_PROFIT_HOURS, SERVER_PROFIT_DEFAULT_HOURS);
  assert.equal(SCALP_PROFIT_POINTS, SERVER_PROFIT_DEFAULT_POINTS);
  assert.deepEqual(SCALP_PROFIT_RANGES.map(r => r.hours), [24, 72, 168, 336, 720, 0]);
  assert.equal(scalpProfitRangeLabel(0), '全部');
  assert.equal(scalpProfitRangeLabel(168), '7 天');
  assert.equal(scalpProfitRangeLabel(720), '30 天');
  assert.equal(scalpProfitRangeLabel(48), '2 天');
  assert.equal(scalpProfitUrl(168, null), '/api/varlighter/scalp/profit?hours=168&points=300');
  assert.equal(
    scalpProfitUrl(0, 'binance:NVDAUSDT|entropy:NVDA', 200),
    '/api/varlighter/scalp/profit?hours=0&points=200&symbol=binance%3ANVDAUSDT%7Centropy%3ANVDA',
  );

  assert.throws(() => parseScalpProfitView(null), /应答格式不对/);
  assert.throws(() => parseScalpProfitView({ hours: 168, points: [] }), /应答格式不对/);
  const validView = {
    now: 2_000, hours: 168, from: 1_000, to: 2_000, retentionDays: 90, symbol: null,
    tradesSince: 1_000, earliestTradeAt: 1_500, tradesTotal: 1, pointsShown: 1, downsampled: false,
    availablePairs: ['binance:SNDKUSDT|entropy:SNDK'],
    summary: {
      trades: 1, wins: 1, losses: 0, flat: 0, winRate: 1, grossUsd: 1, feesUsd: -0.02, grossFeesUsd: 0.08,
      rebateUsd: 0.1, netBeforeRebateUsd: 0.92, netUsd: 1.02, avgNetUsd: 1.02, avgNetBps: 20, avgNetBeforeRebateBps: 18,
      grossProfitUsd: 1.02, grossLossUsd: 0, profitFactor: null, maxDrawdownUsd: 0, maxDrawdownBeforeRebateUsd: 0,
      bestTradeUsd: 1.02, worstTradeUsd: 1.02, bestTradeBps: 20, worstTradeBps: 20, withoutTop5Usd: 0,
      medianHoldMs: 10_000, notionalUsd: 500, truncated: false, byReason: {},
    },
    points: [{
      t: 1_500_000, cumTrades: 1, count: 1, cumNetUsd: 1.02, cumNetBeforeRebateUsd: 0.92, cumGrossUsd: 1, cumRebateUsd: 0.1,
      drawdownNetUsd: 0, drawdownBeforeRebateUsd: 0, deltaNetUsd: 1.02, deltaNetBeforeRebateUsd: 0.92,
      pairKey: 'binance:SNDKUSDT|entropy:SNDK', side: 'buy', reason: 'flip', netBps: 20, estimated: false,
    }],
  };
  assert.equal(parseScalpProfitView(validView).hours, 168);

  // 空点列返回 null；单笔成交自动补 $0 锚点，确保可绘制阶梯图
  assert.equal(buildScalpProfitPlotModel([], 0, false), null);
  const singlePlot = buildScalpProfitPlotModel(validView.points, 1_000_000, false);
  assert.ok(singlePlot);
  assert.equal(singlePlot.rows.length, 2);
  assert.equal(singlePlot.rows[0].isAnchor, true);
  assert.equal(singlePlot.rows[0].cumNetUsd, 0);
  assert.ok(singlePlot.rows[0].time < singlePlot.rows[1].time);
  assert.equal(singlePlot.ddDomain[1], 0, '零回撤时回撤子图顶部锚在 0');

  // 压缩步进标记（cumTrades 跳变 > count）与叠加毛盈亏扩展纵轴
  const compressedPlot = buildScalpProfitPlotModel([
    validView.points[0],
    {
      ...validView.points[0], t: 2_500_000, cumTrades: 12, count: 1,
      cumNetUsd: 3.5, cumNetBeforeRebateUsd: 2.1, cumGrossUsd: 8.4, cumRebateUsd: 1.4,
      drawdownNetUsd: -0.6, drawdownBeforeRebateUsd: -1.1, deltaNetUsd: 0.3, deltaNetBeforeRebateUsd: 0.2,
    },
  ], 1_000_000, true);
  assert.ok(compressedPlot);
  assert.equal(compressedPlot.rows[2].isCompressedStep, true);
  assert.equal(compressedPlot.rows[2].stepTrades, 11);
  assert.ok(compressedPlot.yDomain[1] >= 8.4, '勾选叠加毛盈亏后纵轴须覆盖毛盈亏峰值');

  // hours=0（from===first.t）、全平（yMin=yMax=0）、全亏、同刻多笔非压缩点边界
  const allWindowPlot = buildScalpProfitPlotModel(validView.points, validView.points[0].t, false);
  assert.ok(allWindowPlot && allWindowPlot.rows[0].isAnchor && allWindowPlot.rows[0].time < allWindowPlot.rows[1].time);
  const flatPlot = buildScalpProfitPlotModel([{ ...validView.points[0], cumNetUsd: 0, cumNetBeforeRebateUsd: 0, cumGrossUsd: 0, cumRebateUsd: 0 }], 0, false);
  assert.ok(flatPlot && flatPlot.yDomain[0] < 0 && flatPlot.yDomain[1] > 0);
  const sameMsNonCompressed = buildScalpProfitPlotModel([
    validView.points[0],
    { ...validView.points[0], t: 1_900_000, cumTrades: 3, count: 2, cumNetUsd: -1.5, cumNetBeforeRebateUsd: -1.8, drawdownNetUsd: -2.52, drawdownBeforeRebateUsd: -2.72 },
  ], 0, false);
  assert.ok(sameMsNonCompressed);
  assert.equal(sameMsNonCompressed.rows[2].isCompressedStep, false, '同刻 2 笔合并时 stepTrades===count 不应误判压缩节点');
  assert.ok(sameMsNonCompressed.ddDomain[0] <= -2.72 && sameMsNonCompressed.ddDomain[1] === 0);

  // 404 旧版服务降级退化曲线（按窗口和配对过滤，并真实触发同毫秒合并与残缺返佣互补守恒）
  const sameMs = 99 * 3_600_000;
  const legacyLive = {
    now: 100 * 3_600_000,
    byPair: [{ pairKey: 'binance:SNDKUSDT|entropy:SNDK' }],
    trades: [
      { id: 'l4', pairKey: 'binance:SNDKUSDT|entropy:SNDK', symbol: 'SNDK', leadVenue: 'binance', entropySymbol: 'io:SNDK', side: 'buy', openedAt: sameMs - 5000, closedAt: sameMs, qty: 8, entryPrice: 60, exitPrice: 60.2, notionalUsd: 480, grossUsd: 1.6, feesUsd: -0.02, grossFeesUsd: 0.08, rebateUsd: 0.1, netBeforeRebateUsd: 1.52, netUsd: 1.62, netBps: 33.7, reason: 'flip', estimated: false, orders: [] },
      { id: 'l3', pairKey: 'binance:SNDKUSDT|entropy:SNDK', symbol: 'SNDK', leadVenue: 'binance', entropySymbol: 'io:SNDK', side: 'sell', openedAt: sameMs - 4000, closedAt: sameMs, qty: 8, entryPrice: 60.2, exitPrice: 60.35, notionalUsd: 480, grossUsd: -1.2, feesUsd: 0.02, rebateUsd: 0.08, netUsd: -1.22, netBps: -25.4, reason: 'toString', estimated: false, orders: [] },
      { id: 'l2', pairKey: 'binance:SNDKUSDT|entropy:SNDK', symbol: 'SNDK', leadVenue: 'binance', entropySymbol: 'io:SNDK', side: 'sell', openedAt: 98 * 3_600_000 - 5000, closedAt: 98 * 3_600_000, qty: 8, entryPrice: 60, exitPrice: 60.1, notionalUsd: 480, grossUsd: -0.8, feesUsd: 0.04, netUsd: -0.84, netBps: -17.5, reason: 'reverse', estimated: false, orders: [] },
      { id: 'l1', pairKey: 'binance:NVDAUSDT|entropy:NVDA', symbol: 'NVDA', leadVenue: 'binance', entropySymbol: 'io:NVDA', side: 'buy', openedAt: 10 * 3_600_000 - 5000, closedAt: 10 * 3_600_000, qty: 2, entryPrice: 140, exitPrice: 141, notionalUsd: 280, grossUsd: 2, feesUsd: 0.02, netUsd: 1.98, netBps: 70, reason: 'trail', estimated: false, orders: [] },
    ],
  };
  const legacy24h = buildLegacyScalpProfitView(legacyLive, 24, null);
  assert.equal(legacy24h.summary.trades, 3, '24h 窗口过滤掉 90h 前旧成交');
  assert.equal(legacy24h.points.length, 2, 'l3 与 l4 同毫秒合并为 1 个点');
  assert.equal(legacy24h.points[1].count, 2);
  assert.equal(legacy24h.points[1].pairKey, undefined, '同毫秒合并点应清除单笔 pairKey');
  assert.equal(legacy24h.points[1].reason, undefined);
  assert.ok(Math.abs(legacy24h.summary.maxDrawdownUsd - 2.06) < 1e-9, 'l2(-0.84) 后同刻 l3(-1.22) 触及最深回撤 2.06');
  assert.ok(Math.abs(legacy24h.points[1].drawdownNetUsd - (-2.06)) < 1e-9, '同刻合并点保留刻内最深回撤');
  assert.ok(Math.abs(legacy24h.summary.netUsd - (-0.84 - 1.22 + 1.62)) < 1e-9);
  assert.ok(Math.abs((legacy24h.summary.grossFeesUsd - legacy24h.summary.rebateUsd) - legacy24h.summary.feesUsd) < 1e-9, '残缺返佣项互补守恒');
  assert.equal(legacy24h.summary.byReason.toString?.trades, 1, '原型同名 reason 键安全计数');
  const legacyNvda = buildLegacyScalpProfitView(legacyLive, 0, 'binance:NVDAUSDT|entropy:NVDA');
  assert.equal(legacyNvda.summary.trades, 1);

  // 覆盖提示与指标格式化
  const fmt = ms => `T${ms}`;
  assert.equal(scalpProfitCoverageNote({ hours: 168, from: 1_000_000, tradesSince: 1_000_000 + 60_000, earliestTradeAt: null, tradesTotal: 0, symbol: null }, 0, fmt), null);
  assert.equal(scalpProfitCoverageNote({ hours: 168, from: 1_000_000, tradesSince: 1_000_000 + 600_000, earliestTradeAt: 1_000_000 + 100_000, tradesTotal: 5, symbol: null }, 5, fmt), '全量逐笔记录始于 T1600000（更早仅含升级前保留样本）');
  assert.equal(scalpProfitCoverageNote({ hours: 0, from: 1_000_000, tradesSince: 2_000_000, earliestTradeAt: 2_100_000, tradesTotal: 10, symbol: null }, 50, fmt), '全量逐笔记录始于 T2000000（更早仅含升级前保留样本）');

  assert.equal(formatScalpProfitFactor({ trades: 0, profitFactor: null, grossProfitUsd: 0, grossLossUsd: 0 }), '—');
  assert.equal(formatScalpProfitFactor({ trades: 3, profitFactor: null, grossProfitUsd: 5, grossLossUsd: 0 }), '∞');
  assert.equal(formatScalpProfitFactor({ trades: 3, profitFactor: 1.856, grossProfitUsd: 5, grossLossUsd: 2.69 }), '1.86');
  assert.equal(scalpProfitTickDigits(20), 0);
  assert.equal(scalpProfitTickDigits(2), 1);
  assert.equal(scalpProfitTickDigits(0.25), 2);
  assert.deepEqual(
    mergeScalpProfitPairs(
      ['binance:SNDKUSDT|entropy:SNDK', 'rh:SNDK|entropy:SNDK'],
      [{ pairKey: 'binance:NVDAUSDT|entropy:NVDA' }, { pairKey: 'lighter:NVDA|entropy:NVDA' }],
      [{ pairKey: 'binance:AAPLUSDT|entropy:AAPL', config: { enabled: true } }],
      '',
    ),
    ['binance:SNDKUSDT|entropy:SNDK', 'binance:NVDAUSDT|entropy:NVDA', 'binance:AAPLUSDT|entropy:AAPL'],
  );

  // bandPath(step=true) 全边界：纯负值、跨零轴正负交替、null 断点两段闭合、单点、变量 lower 键逆向阶梯与 step=false 回归
  const stepArea = bandPath([{ time: 0, v: 0 }, { time: 10, v: -2 }, { time: 20, v: -1 }], 'v', 0, t => t, v => -v * 10, true);
  assert.equal(stepArea, 'M0.0,0.0H10.0V20.0H20.0V10.0L20.0,0.0V0.0H10.0V0.0H0.0Z');
  const crossZero = bandPath([{ time: 0, v: 2 }, { time: 10, v: -2 }, { time: 20, v: 1 }], 'v', 0, t => t, v => 50 - v * 10, true);
  assert.equal(crossZero, 'M0.0,30.0H10.0V70.0H20.0V40.0L20.0,50.0V50.0H10.0V50.0H0.0Z');
  const withNull = bandPath([{ time: 0, v: 1 }, { time: 10, v: 2 }, { time: 20, v: null }, { time: 30, v: 3 }, { time: 40, v: 1 }], 'v', 0, t => t, v => 50 - v * 10, true);
  assert.equal(withNull.split('Z').length - 1, 2, 'null 断点应分成两个独立闭合多边形');
  const singlePt = bandPath([{ time: 5, v: 2 }], 'v', 0, t => t, v => 50 - v * 10, true);
  assert.equal(singlePt, 'M5.0,30.0L5.0,50.0Z');
  const varLower = bandPath([{ time: 0, hi: 4, lo: 1 }, { time: 10, hi: 6, lo: 2 }], 'hi', 'lo', t => t, v => 100 - v * 10, true);
  assert.equal(varLower, 'M0.0,60.0H10.0V40.0L10.0,80.0V90.0H0.0Z');
  const linearReg = bandPath([{ time: 0, v: 1 }, { time: 10, v: 2 }], 'v', 0, t => t, v => 50 - v * 10);
  assert.equal(linearReg, 'M0.0,40.0L10.0,30.0L10.0,50.0L0.0,50.0Z');
});
