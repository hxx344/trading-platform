// 单边剥头皮实盘前端表单与预设校验（web/src/varlighter/varlighter-scalp-form.ts）：
// 确保前端镜像的 5 套预设、限额范围、配对参数范围与推荐预设映射和后端 src/varlighter/scalp.ts 1:1 完全一致，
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
  DEFAULT_SCALP_LIVE_LIMITS,
  SCALP_LIVE_LIMIT_RANGES,
  SCALP_LIVE_PAIR_RANGES,
  SCALP_PRESETS,
  applyPresetToPairForm,
  detectMatchingPresetId,
  findDuplicateEntropyContracts,
  mergeServerIntoDraft,
  orphanScalpPairs,
  parseScalpConfigForm,
  recommendedScalpPresetId,
  scalpConfigToForm,
  scalpEnableConfirmText,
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
    lead: { venue: lv, symbol: ls, name: lv === 'rh' ? 'Lighter RH' : 'Lighter' },
    entropy: { venue: 'entropy', symbol: es, name: 'Entropy' },
    entropyCoin: `io:${es}`,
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
    'lighter:SNDK|entropy:SNDK',
    'rh:SNDK|entropy:SNDK',
    'lighter:NVDA|entropy:NVDA',
    'rh:NVDA|entropy:NVDA',
    'xyz:NVDA|entropy:NVDA',
    'rh:AAPL|entropy:AAPL',
    'entropy:SNDK|lighter:SNDK',
  ]) {
    assert.equal(recommendedScalpPresetId(key), recommendedScalpPreset(key).id, key);
  }
  assert.deepEqual(parseRoute('#/varlighter/scalp'), { page: 'varlighter', tab: 'scalp', symbol: null });
});

test('分标的预设填入、同合约互斥检查与范围拦截', () => {
  const candidates = [cand('lighter:SNDK|entropy:SNDK'), cand('rh:SNDK|entropy:SNDK'), cand('rh:NVDA|entropy:NVDA')];
  const form = scalpConfigToForm({ on: true, limits: SERVER_LIMITS, pairs: {} }, candidates);

  // 给 lighter:SNDK 应用 sndk_impulse，给 rh:NVDA 应用 nvda_conservative_rev
  form.pairs['lighter:SNDK|entropy:SNDK'] = { ...applyPresetToPairForm(form.pairs['lighter:SNDK|entropy:SNDK'], 'sndk_impulse'), enabled: true };
  form.pairs['rh:NVDA|entropy:NVDA'] = { ...applyPresetToPairForm(form.pairs['rh:NVDA|entropy:NVDA'], 'nvda_conservative_rev'), enabled: true };

  assert.equal(findDuplicateEntropyContracts(form, candidates).size, 0);
  const okRes = parseScalpConfigForm(form, candidates);
  assert.equal(okRes.ok, true);
  if (okRes.ok) {
    assert.equal(okRes.value.pairs['lighter:SNDK|entropy:SNDK'].windowMs, 500);
    assert.equal(okRes.value.pairs['lighter:SNDK|entropy:SNDK'].exit, 'flip');
    assert.equal(okRes.value.pairs['rh:NVDA|entropy:NVDA'].exit, 'reverse');
    assert.equal(okRes.value.pairs['rh:NVDA|entropy:NVDA'].notionalUsd, 300);
    assert.match(scalpEnableConfirmText(okRes.value) ?? '', /lighter:SNDK\|entropy:SNDK.*rh:NVDA\|entropy:NVDA/);
  }

  // 同时开启同合约 rh:SNDK|entropy:SNDK -> 前端立即阻断并标记两个冲突对
  form.pairs['rh:SNDK|entropy:SNDK'].enabled = true;
  const dups = findDuplicateEntropyContracts(form, candidates);
  assert.equal(dups.get('lighter:SNDK|entropy:SNDK'), 'rh:SNDK|entropy:SNDK');
  assert.equal(dups.get('rh:SNDK|entropy:SNDK'), 'lighter:SNDK|entropy:SNDK');
  const dupRes = parseScalpConfigForm(form, candidates);
  assert.equal(dupRes.ok, false);

  // 关闭重复对，但触发与双腿实盘互斥
  form.pairs['rh:SNDK|entropy:SNDK'].enabled = false;
  const withConflict = parseScalpConfigForm(form, [cand('lighter:SNDK|entropy:SNDK', '双腿实盘已启用'), cand('rh:SNDK|entropy:SNDK'), cand('rh:NVDA|entropy:NVDA')]);
  assert.equal(withConflict.ok, false);
  if (!withConflict.ok) assert.match(withConflict.error, /冲突/);

  // 范围越界校验
  form.pairs['rh:NVDA|entropy:NVDA'].triggerBps = '0.1';
  const badRange = parseScalpConfigForm(form, candidates);
  assert.equal(badRange.ok, false);
});

test('脏草稿保留与延时遥测汇总', () => {
  const candidates = [cand('lighter:SNDK|entropy:SNDK')];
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
      pairKey: 'lighter:SNDK|entropy:SNDK',
      orders: [{ clientId: 2, qty: 2, filledQty: 2, sentAt: 2000, confirmAt: 2800, slippageBps: 2.0, totalMs: 800 }],
    }],
    trades: [{
      id: 't1',
      pairKey: 'lighter:SNDK|entropy:SNDK',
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
  draft = mergeServerIntoDraft(draft, cfg3, [cand('lighter:SNDK|entropy:SNDK'), cand('rh:NVDA|entropy:NVDA')]);
  assert.equal(draft.diverged, true);
  let cleanDraft = mergeServerIntoDraft(null, cfg3, [cand('lighter:SNDK|entropy:SNDK')]);
  cleanDraft = { ...cleanDraft, form: { ...cleanDraft.form, limits: { ...cleanDraft.form.limits, maxOpen: '4' } } };
  cleanDraft = mergeServerIntoDraft(cleanDraft, cfg3, [cand('lighter:SNDK|entropy:SNDK'), cand('rh:NVDA|entropy:NVDA')]);
  assert.equal(cleanDraft.diverged, false, '目录新增候选但服务端配置未变时，不误报 diverged');
  assert.ok('rh:NVDA|entropy:NVDA' in cleanDraft.form.pairs);

  // orphan 配对检测与保存拦截（启用孤儿拦，停用孤儿放行）
  const formWithOrphan = scalpConfigToForm({
    on: false,
    limits: SERVER_LIMITS,
    pairs: { 'rh:AAPL|entropy:AAPL': { enabled: true, presetId: 'nvda_conservative_rev', ...SERVER_PRESETS[4].params } },
  }, [cand('lighter:SNDK|entropy:SNDK')]);
  assert.deepEqual(orphanScalpPairs(formWithOrphan, [cand('lighter:SNDK|entropy:SNDK')]).map(o => o.pairKey), ['rh:AAPL|entropy:AAPL']);
  assert.equal(parseScalpConfigForm(formWithOrphan, [cand('lighter:SNDK|entropy:SNDK')]).ok, false);
  formWithOrphan.pairs['rh:AAPL|entropy:AAPL'].enabled = false;
  assert.equal(parseScalpConfigForm(formWithOrphan, [cand('lighter:SNDK|entropy:SNDK')]).ok, true);

  // on=false 时含「还有持仓」conflict 仍阻断；开关关时确认文案为 null；custom 回落
  const activeHoldForm = scalpConfigToForm({ on: false, limits: SERVER_LIMITS, pairs: {} }, [cand('lighter:SNDK|entropy:SNDK', '双腿实盘在 Entropy SNDK 还有持仓')]);
  activeHoldForm.pairs['lighter:SNDK|entropy:SNDK'].enabled = true;
  assert.equal(parseScalpConfigForm(activeHoldForm, [cand('lighter:SNDK|entropy:SNDK', '双腿实盘在 Entropy SNDK 还有持仓')]).ok, false);
  assert.equal(scalpEnableConfirmText({ on: false, limits: SERVER_LIMITS, pairs: {} }), null);
  assert.equal(detectMatchingPresetId({ ...activeHoldForm.pairs['lighter:SNDK|entropy:SNDK'], triggerBps: '99' }), 'custom');
});
