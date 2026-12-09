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
import {
  MAKER_ADAPTIVE_MANAGED_KEYS,
  MAKER_LIMIT_RANGES,
  MAKER_PAIR_RANGES,
  MAKER_PAPER_RANGES,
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
