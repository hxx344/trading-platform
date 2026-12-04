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
  DEFAULT_SCALP_LIVE_LIMITS,
  DEFAULT_SCALP_TELEMETRY_HOURS,
  SCALP_LIVE_LIMIT_RANGES,
  SCALP_LIVE_PAIR_RANGES,
  SCALP_PRESETS,
  SCALP_TELEMETRY_RANGES,
  SCALP_TELEMETRY_TABLE_LIMIT,
  SCALP_EXIT_SHORT,
  applyPresetToPairForm,
  detectMatchingPresetId,
  findDuplicateEntropyContracts,
  formatScalpCandidateFee,
  formatScalpFeeBps,
  formatScalpFeeModelNote,
  formatScalpTelemetryLink,
  formatScalpTelemetrySummary,
  formatScalpTodayFoot,
  mergeServerIntoDraft,
  orphanScalpPairs,
  parseScalpConfigForm,
  parseScalpTelemetryView,
  recommendedScalpPresetId,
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
