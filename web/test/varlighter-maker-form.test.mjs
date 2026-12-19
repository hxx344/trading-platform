import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_MAKER_CONFIG,
  DEFAULT_MAKER_PAIR,
  MAKER_ADAPTIVE_MANAGED_KEYS as BACKEND_ADAPTIVE_KEYS,
  MAKER_LIMIT_RANGES as BACKEND_LIMIT_RANGES,
  MAKER_PAIR_RANGES as BACKEND_PAIR_RANGES,
  MAKER_PAPER_RANGES as BACKEND_PAPER_RANGES,
} from '../../src/varlighter/maker-types.ts';
import { dexReductionInput } from '../../src/dex/trade-commands.ts';
import {
  MAKER_ADAPTIVE_MANAGED_KEYS,
  MAKER_LIMIT_RANGES,
  MAKER_PAIR_RANGES,
  MAKER_PAPER_RANGES,
  buildMakerConfigPayload,
  formatFunnelSummary,
  formatHedgeSlipSummary,
  formatMarkoutRow,
  makerConfigToForm,
  makerTelemetryRangeLabel,
  makerTelemetryUrl,
  mergeMakerServerIntoDraft,
  parseMakerConfigForm,
  parseMakerTelemetryView,
  parseMakerView,
  sameMakerConfigForm,
} from '../src/varlighter/varlighter-maker-form.ts';

test('前端参数边界常量与后端 maker-types.ts 严格一致', () => {
  assert.deepEqual(MAKER_LIMIT_RANGES, BACKEND_LIMIT_RANGES);
  assert.deepEqual(MAKER_PAPER_RANGES, BACKEND_PAPER_RANGES);
  assert.deepEqual(MAKER_PAIR_RANGES, BACKEND_PAIR_RANGES);
  assert.deepEqual(MAKER_ADAPTIVE_MANAGED_KEYS, BACKEND_ADAPTIVE_KEYS);
});

test('表单转换、范围/逻辑校验与 mode=live 防误开启保护', () => {
  const cfg = {
    ...DEFAULT_MAKER_CONFIG,
    on: true,
    pairs: { 'lighter:NVDA|entropy:NVDA': { ...DEFAULT_MAKER_PAIR, enabled: true, adaptive: true, notionalUsd: 350 } },
  };
  const form = makerConfigToForm(cfg, []);
  const parsed = parseMakerConfigForm(form);
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.equal(parsed.value.on, true);
    assert.equal(parsed.value.mode, 'observe');
    assert.equal(parsed.value.pairs['lighter:NVDA|entropy:NVDA']?.notionalUsd, 350);
    assert.equal(parsed.value.pairs['lighter:NVDA|entropy:NVDA']?.adaptive, true);
  }

  // M1 拦截 live 模式提交
  const liveAttempt = parseMakerConfigForm({ ...form, mode: 'live' });
  assert.equal(liveAttempt.ok, false);
  if (!liveAttempt.ok) assert.match(liveAttempt.error, /M1 阶段/);

  // 最小偏移 > 最大偏移校验
  const badOffset = parseMakerConfigForm({
    ...form,
    pairs: { 'lighter:NVDA|entropy:NVDA': { ...form.pairs['lighter:NVDA|entropy:NVDA'], minQuoteOffsetBps: '30', maxQuoteOffsetBps: '10' } },
  });
  assert.equal(badOffset.ok, false);
  if (!badOffset.ok) assert.match(badOffset.error, /最小偏移不能大于最大偏移/);
});

test('mergeMakerServerIntoDraft 保护脏草稿不被后台刷新覆盖', () => {
  const cfg1 = {
    ...DEFAULT_MAKER_CONFIG,
    pairs: { 'lighter:NVDA|entropy:NVDA': { ...DEFAULT_MAKER_PAIR, enabled: true } },
  };
  const d1 = mergeMakerServerIntoDraft(null, cfg1, []);
  assert.equal(d1.diverged, false);

  const edited = {
    ...d1,
    form: {
      ...d1.form,
      paper: { ...d1.form.paper, simPlaceLatencyMs: '650' },
    },
  };
  const cfg2 = { ...cfg1, on: true };
  const d2 = mergeMakerServerIntoDraft(edited, cfg2, []);
  assert.equal(d2.diverged, true);
  assert.equal(d2.form.paper.simPlaceLatencyMs, '650');
});

test('P1-12：mergeMakerServerIntoDraft 在 cfg 未变或脏草稿下无损回填晚到候选标的，且不触发误 diverged', () => {
  const makeCand = (pairKey, symbol) => ({
    pairKey,
    symbol,
    config: { ...DEFAULT_MAKER_PAIR, enabled: false, notionalUsd: 200 },
  });
  const candA = makeCand('lighter:NVDA|entropy:NVDA', 'NVDA');
  const candB = makeCand('lighter:AAPL|entropy:AAPL', 'AAPL');
  const candC = makeCand('lighter:TSLA|entropy:TSLA', 'TSLA');
  const cfg = { ...DEFAULT_MAKER_CONFIG, pairs: {} };

  // 1) 初始候选为空，随后 cfg 未变但新候选晚到 -> onSameServer 同时补齐 base 与 form，不脏不 diverged
  const d0 = mergeMakerServerIntoDraft(null, cfg, []);
  assert.deepEqual(Object.keys(d0.form.pairs), []);
  const d1 = mergeMakerServerIntoDraft(d0, cfg, [candA]);
  assert.equal(d1.diverged, false);
  assert.equal(sameMakerConfigForm(d1.form, d1.base), true);
  assert.equal(d1.form.pairs[candA.pairKey]?.notionalUsd, '200');
  assert.equal(d1.base.pairs[candA.pairKey]?.notionalUsd, '200');

  // 2) 无新候选且 cfg 未变 -> 返回原引用避免无效重渲染
  assert.equal(mergeMakerServerIntoDraft(d1, cfg, [candA]), d1);

  // 3) 用户已编辑 candA（脏草稿），cfg 未变时 candB 晚到 -> 保留用户编辑，补齐 candB 到 base 与 form，不误设 diverged
  const dirty = {
    ...d1,
    form: {
      ...d1.form,
      pairs: {
        ...d1.form.pairs,
        [candA.pairKey]: { ...d1.form.pairs[candA.pairKey], notionalUsd: '450' },
      },
    },
  };
  const d2 = mergeMakerServerIntoDraft(dirty, cfg, [candA, candB]);
  assert.equal(d2.diverged, false);
  assert.equal(d2.form.pairs[candA.pairKey]?.notionalUsd, '450', '不得覆盖用户对已有标的的未保存编辑');
  assert.equal(d2.form.pairs[candB.pairKey]?.notionalUsd, '200', '晚到候选须补齐到 form');
  assert.equal(d2.base.pairs[candB.pairKey]?.notionalUsd, '200', '晚到候选须补齐到 base');
  assert.equal(sameMakerConfigForm(d2.form, d2.base), false, '仅因用户编辑 candA 仍保持 dirty');

  // 4) 用户脏草稿期间服务端 cfg 变更且同时出现新候选 candC（顺序倒置）-> patchDirtyForm 补齐 candC，保留用户编辑并标记 diverged
  const cfgChanged = { ...cfg, limits: { ...cfg.limits, maxOpen: 5 } };
  const d3 = mergeMakerServerIntoDraft(d2, cfgChanged, [candC, candB, candA]);
  assert.equal(d3.diverged, true);
  assert.equal(d3.form.pairs[candA.pairKey]?.notionalUsd, '450');
  assert.equal(d3.form.pairs[candC.pairKey]?.notionalUsd, '200');
  assert.equal(d3.base.limits.maxOpen, '5');

  // 5) sameMakerConfigForm 对 pairs 键顺序不敏感
  const reordered = {
    ...d3.base,
    pairs: {
      [candA.pairKey]: d3.base.pairs[candA.pairKey],
      [candB.pairKey]: d3.base.pairs[candB.pairKey],
      [candC.pairKey]: d3.base.pairs[candC.pairKey],
    },
  };
  assert.equal(sameMakerConfigForm(d3.base, reordered), true);
});

test('遥测 URL、视图解析与漏斗/Markout/滑点格式化', () => {
  assert.equal(makerTelemetryUrl(72, 'lighter:NVDA|entropy:NVDA', 40), '/api/varlighter/maker/telemetry?hours=72&limit=40&symbol=lighter%3ANVDA%7Centropy%3ANVDA');
  assert.equal(makerTelemetryRangeLabel(168), '7 天');
  assert.match(formatFunnelSummary({
    submitted: 10, aloRejected: 1, placed: 9, canceled: 6, filledNormal: 2, filledDuringCancel: 2, touchWithoutFill: 1, cancelEscapeRate: 0.75,
  }), /75\.0%/);
  assert.match(formatMarkoutRow({
    count1s: 4, avg1sBps: 0.45, count3s: 4, avg3sBps: -0.25, count10s: 2, avg10sBps: -0.5,
    avgLighter1sBps: 0.1, avgLighter3sBps: -0.1, avgLighter10sBps: -0.3,
  }), /\+0\.45 bps/);
  assert.match(formatHedgeSlipSummary({ n: 5, avgBps: 0.8, p50Bps: 0.5, p90Bps: 1.9 }), /P50 \+0\.50 bps/);

  assert.throws(() => parseMakerView({ bad: true }), /格式不对/);
  assert.throws(() => parseMakerTelemetryView({ hours: 'x' }), /格式不对/);
});

test('#89 P1-1：buildMakerConfigPayload 运行中取消勾选总开关保存附带 sessionId 且满足 dexReductionInput 停机契约', () => {
  const stopCfg = { ...DEFAULT_MAKER_CONFIG, on: false, mode: 'observe' };
  const startCfg = { ...DEFAULT_MAKER_CONFIG, on: true, mode: 'observe' };

  // 运行中 -> 关闭：附带 sessionId，满足后端 assertConfigStopSession 与 dexReductionInput('maker-config')
  const stopping = buildMakerConfigPayload(stopCfg, { on: true, sessionId: 'mk-abc123456789', mode: 'observe' });
  assert.equal(stopping.ok, true);
  if (stopping.ok) {
    assert.equal(stopping.stopping, true);
    assert.equal(stopping.payload.on, false);
    assert.equal(stopping.payload.sessionId, 'mk-abc123456789');
    assert.equal(stopping.payload.mode, 'observe');
    assert.deepEqual(
      dexReductionInput('maker-config', stopping.payload),
      { on: false, sessionId: 'mk-abc123456789', mode: 'observe' },
    );
  }

  // 运行中 -> 仍开启，或已停止 -> 仍关闭 / 开启：不附带 sessionId，不触发停机确认
  const keepOn = buildMakerConfigPayload(startCfg, { on: true, sessionId: 'mk-abc123456789', mode: 'observe' });
  assert.equal(keepOn.ok, true);
  if (keepOn.ok) {
    assert.equal(keepOn.stopping, false);
    assert.equal('sessionId' in keepOn.payload, false);
  }
  const alreadyOff = buildMakerConfigPayload(stopCfg, { on: false, sessionId: 'mk-abc123456789', mode: 'observe' });
  assert.equal(alreadyOff.ok, true);
  if (alreadyOff.ok) {
    assert.equal(alreadyOff.stopping, false);
    assert.equal('sessionId' in alreadyOff.payload, false);
  }

  // 缺失 sessionId 或模式不一致时显式拦截（L202）
  assert.equal(buildMakerConfigPayload(stopCfg, { on: true, sessionId: '   ', mode: 'observe' }).ok, false);
  assert.equal(buildMakerConfigPayload(stopCfg, { on: true, sessionId: 'mk-abc', mode: 'live' }).ok, false);
});
