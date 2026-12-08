import test from 'node:test';
import assert from 'node:assert/strict';
import { ARB_CONFIG_RANGES, ARB_MAX_PAIRS, DEFAULT_ARB_CONFIG, readArbConfig } from '../../src/varlighter/arb-adaptive.ts';
import {
  ARB_ADVANCED_KEYS, ARB_GUARDIAN_KEYS, ARB_INVENTORY_MODE_OPTIONS, ARB_NUMBER_FIELDS, ARB_OPEN_MODE_OPTIONS, ARB_PROFILE_OPTIONS,
  KUANGE_IO_XYZ_PRESET_NOTE, applyKuangeIoXyzPreset,
  arbConfigForm, arbFieldErrors, arbFundingCarryBpsPerHour, arbLimitConflicts, arbMinOrderFloorUsd, arbVisibleFields, followServerArbForm, growthModeLabel,
  hasArbErrorsIn, parseArbConfigForm, sameArbForm, sortArbCandidates,
} from '../src/varlighter/varlighter-arb-form.ts';
import { parseRoute } from '../src/route-parse.ts';
import { pairLabel } from '../src/varlighter/varlighter-form.ts';

test('adaptive arb form parsing, bounds and relation validation', () => {
  assert.equal(ARB_OPEN_MODE_OPTIONS[0]?.value, 'parallel_ioc');
  const form = arbConfigForm(DEFAULT_ARB_CONFIG);
  assert.equal(form.openMode, 'parallel_ioc');
  assert.equal(form.clipUsd, '500');
  assert.equal('enabled' in form, false, '调参表单不再耦合配对开关');
  assert.equal('pairs' in form, false, '调参表单不再包含配对列表');
  assert.equal(Object.keys(arbFieldErrors(form)).length, 0);

  const parsed = parseArbConfigForm({
    ...form,
    profile: 'thin_edge',
    inventoryMode: 'rolling',
    guardianEnabled: true,
    clipUsd: '800',
    maxClipsPerPair: '30',
    minExitBps: '−4',
    guardianTriggerPct: '80',
    guardianRecoverPct: '65',
    guardianIntervalSec: '20',
  });
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.equal(parsed.value.profile, 'thin_edge');
    assert.equal(parsed.value.inventoryMode, 'rolling');
    assert.equal(parsed.value.guardianEnabled, true);
    assert.equal(parsed.value.clipUsd, 800);
    assert.equal(parsed.value.maxClipsPerPair, 30);
    assert.equal(parsed.value.minExitBps, -4);
    assert.equal(parsed.value.guardianTriggerPct, 80);
    assert.equal(parsed.value.guardianRecoverPct, 65);
    assert.equal(parsed.value.guardianIntervalSec, 20);
    assert.equal('pairs' in parsed.value, false);
  }
  assert.equal(ARB_PROFILE_OPTIONS.map(o => o.value).join(','), 'standard,thin_edge,l2_band');
  assert.equal(ARB_INVENTORY_MODE_OPTIONS.map(o => o.value).join(','), 'discrete,rolling');

  const badGuardianRel = parseArbConfigForm({ ...form, guardianTriggerPct: '70', guardianRecoverPct: '70' });
  assert.equal(badGuardianRel.ok, false);
  assert.ok(arbFieldErrors({ ...form, guardianTriggerPct: '70', guardianRecoverPct: '70' }).guardianRecoverPct);
  assert.ok(hasArbErrorsIn(arbFieldErrors({ ...form, guardianTriggerPct: '70', guardianRecoverPct: '70' }), ARB_GUARDIAN_KEYS));

  const badInteger = parseArbConfigForm({ ...form, maxClipsPerPair: '2.5' });
  assert.equal(badInteger.ok, false);
  assert.ok(arbFieldErrors({ ...form, maxClipsPerPair: '2.5' }).maxClipsPerPair);

  const badEntryRel = parseArbConfigForm({ ...form, minEntryBps: '30', maxEntryBps: '30' });
  assert.equal(badEntryRel.ok, false);

  const badExitRel = parseArbConfigForm({ ...form, minExitBps: '5', maxExitBps: '2' });
  assert.equal(badExitRel.ok, false);

  const badSlipRel = parseArbConfigForm({ ...form, minIocSlippageBps: '40', maxIocSlippageBps: '20' });
  assert.equal(badSlipRel.ok, false);

  // 前后端范围对齐、全字段越界/空值/非有限数失败路径与服务端 ARB_MAX_PAIRS
  assert.equal(ARB_MAX_PAIRS, 50);
  const tooManyPairs = Array.from({ length: 51 }, (_, i) => `xyz:SYM${i}|entropy:SYM${i}`);
  assert.throws(() => readArbConfig({ ...DEFAULT_ARB_CONFIG, pairs: tooManyPairs }), /最多 50 个/);

  for (const field of ARB_NUMBER_FIELDS) {
    const [beMin, beMax] = ARB_CONFIG_RANGES[field.key];
    assert.deepEqual([field.min, field.max], [beMin, beMax], `${field.key} 前后端上下界一致`);
    const badInputs = field.optional
      ? ['NaN', 'Infinity', String(field.min - 1), String(field.max + 1)]
      : ['', 'NaN', 'Infinity', String(field.min - 1), String(field.max + 1)];
    for (const badVal of badInputs) {
      const badForm = { ...form, [field.key]: badVal };
      const res = parseArbConfigForm(badForm);
      assert.equal(res.ok, false, `${field.key}=${badVal} 应被拒绝`);
      assert.ok(arbFieldErrors(badForm)[field.key], `${field.key}=${badVal} 应标记字段错误`);
    }
  }
  const roundTrip = parseArbConfigForm(form);
  assert.equal(roundTrip.ok, true);
  if (roundTrip.ok) assert.deepEqual(readArbConfig(roundTrip.value, DEFAULT_ARB_CONFIG), DEFAULT_ARB_CONFIG);
});

test('adaptive arb L089 dirty draft guard and candidate helpers', () => {
  const base = arbConfigForm(DEFAULT_ARB_CONFIG);
  const same = { ...base, clipUsd: '500.0' };
  assert.equal(sameArbForm(base, same), true);

  const edited = { ...base, clipUsd: '750' };
  const serverNext = arbConfigForm({ ...DEFAULT_ARB_CONFIG, refreshSec: 600 });
  assert.equal(followServerArbForm(base, base, serverNext), true, '未编辑时跟随服务器更新');
  assert.equal(followServerArbForm(edited, base, serverNext), false, '有未保存编辑时保留草稿');
  assert.equal(followServerArbForm(edited, base, edited), true, '草稿已与服务端新值一致时可收敛');

  assert.equal(arbFundingCarryBpsPerHour(0.00015, 0.00005)?.toFixed(2), '1.00');
  assert.equal(arbFundingCarryBpsPerHour(null, 0.00005), null);
  assert.deepEqual(growthModeLabel('disabled'), { text: '10× 费率拦截', tone: 'bad' });
  assert.deepEqual(growthModeLabel('enabled'), { text: 'growth', tone: 'ok' });

  assert.deepEqual(parseRoute('#/varlighter/arb'), { page: 'varlighter', tab: 'arb', symbol: null });
  assert.deepEqual(parseRoute('#/varlighter/detail/xyz:NVDA|entropy:NVDA'), { page: 'varlighter', tab: 'detail', symbol: 'xyz:NVDA|entropy:NVDA' });
  assert.equal(pairLabel('xyz:NVDA|entropy:NVDA').short, 'XYZ↔Entropy');

  const rows = [
    { key: 'lighter:ETH|entropy:ETH', symbol: 'ETH', name: 'Ethereum', a: { venue: 'lighter', symbol: 'ETH', name: 'Lighter', growthMode: null, minQuote: 10 }, b: { venue: 'entropy', symbol: 'ETH', name: 'Entropy', growthMode: 'enabled', minQuote: 10 }, arbSelected: false, adaptive: { ready: true } },
    { key: 'xyz:GOLD|entropy:GOLD', symbol: 'GOLD', name: 'Gold', a: { venue: 'xyz', symbol: 'GOLD', name: 'XYZ', growthMode: 'disabled', minQuote: 10 }, b: { venue: 'entropy', symbol: 'GOLD', name: 'Entropy', growthMode: 'disabled', minQuote: 10 }, arbSelected: false, adaptive: { ready: false } },
    { key: 'xyz:NVDA|entropy:NVDA', symbol: 'NVDA', name: 'NVIDIA', a: { venue: 'xyz', symbol: 'NVDA', name: 'XYZ', growthMode: 'enabled', minQuote: 10 }, b: { venue: 'entropy', symbol: 'NVDA', name: 'Entropy', growthMode: 'enabled', minQuote: 10 }, arbSelected: true, adaptive: { ready: true } },
  ];
  assert.deepEqual(sortArbCandidates(rows, '', 'all').map(r => r.key), [
    'xyz:NVDA|entropy:NVDA',
    'xyz:GOLD|entropy:GOLD',
    'lighter:ETH|entropy:ETH',
  ]);
  assert.deepEqual(sortArbCandidates(rows, '', 'selected').map(r => r.key), ['xyz:NVDA|entropy:NVDA']);
  assert.deepEqual(sortArbCandidates(rows, '', 'selected', false).map(r => r.key), [], 'arbEnabled=false 时不展示休眠入选');
  assert.deepEqual(sortArbCandidates(rows, 'gold', 'xyz').map(r => r.key), ['xyz:GOLD|entropy:GOLD']);
  assert.equal(ARB_NUMBER_FIELDS.length, 23);

  // 分组显示（顺序模式隐藏 IOC 滑点、l2_band 显示 L2 组并保留 wide_ioc 滑点）与实盘上限冲突提醒
  const parallelFields = arbVisibleFields('parallel_ioc');
  const seqFields = arbVisibleFields('sequential');
  const l2Fields = arbVisibleFields('sequential', undefined, 'l2_band');
  const seqErrFields = arbVisibleFields('sequential', { minIocSlippageBps: '最小保护 IOC 滑点须在 2 到 100 之间' });
  const seqCrossErrors = arbFieldErrors({ ...edited, openMode: 'sequential', minIocSlippageBps: '40', maxIocSlippageBps: '20', minEntryBps: '90', maxEntryBps: '80' });
  const seqCrossFields = arbVisibleFields('sequential', seqCrossErrors);
  assert.equal(parallelFields.core.length + parallelFields.advanced.length + parallelFields.guardian.length, 17);
  assert.equal(l2Fields.l2.length, 6);
  assert.equal(l2Fields.core.some(f => f.key === 'minIocSlippageBps'), true, 'l2_band 顺序模式下保留 wide_ioc 滑点区间');
  assert.equal(parallelFields.guardian.length, 3);
  assert.equal(seqFields.core.some(f => f.key === 'minIocSlippageBps' || f.key === 'maxIocSlippageBps'), false);
  assert.equal(seqFields.core.length, 5);
  assert.equal(seqErrFields.core.length, 7, '顺序模式下若 IOC 滑点字段仍有格式错误，保留显示以便修正');
  assert.equal(seqCrossFields.core.length, 7, '顺序模式下若 IOC 滑点存在 min > max 跨字段错误，同样保留显示');
  assert.equal(hasArbErrorsIn(seqCrossErrors, ARB_ADVANCED_KEYS), true, 'minEntry >= maxEntry 触发高级区自动展开错误标志');

  const conflictsParallel = arbLimitConflicts(
    { openMode: 'parallel_ioc', clipUsd: '500', maxClipsPerPair: '3', maxIocSlippageBps: '35' },
    { perTradeUsd: 100, maxOpen: 1, slippageBps: 30 },
  );
  assert.match(conflictsParallel.clipUsd ?? '', /100/);
  assert.match(conflictsParallel.maxClipsPerPair ?? '', /1/);
  assert.match(conflictsParallel.maxIocSlippageBps ?? '', /30/);

  const conflictsSeq = arbLimitConflicts(
    { openMode: 'sequential', clipUsd: '100', maxClipsPerPair: '1', maxIocSlippageBps: '50' },
    { perTradeUsd: 100, maxOpen: 1, slippageBps: 30 },
  );
  assert.deepEqual(conflictsSeq, {}, '顺序模式下不报 IOC 滑点截断冲突');
  assert.equal(hasArbErrorsIn({ minEntryBps: 'bad' }, ARB_ADVANCED_KEYS), true);
  assert.equal(hasArbErrorsIn({ clipUsd: 'bad' }, ARB_ADVANCED_KEYS), false);

  // l2_band 可选空轨 + 宽哥保守起步预设校验
  assert.ok(KUANGE_IO_XYZ_PRESET_NOTE.includes('300'));
  const kuangeForm = applyKuangeIoXyzPreset(base);
  const kuangeParsed = parseArbConfigForm(kuangeForm);
  assert.equal(kuangeParsed.ok, true);
  if (kuangeParsed.ok) {
    assert.equal(kuangeParsed.value.profile, 'l2_band');
    assert.equal(kuangeParsed.value.inventoryMode, 'rolling');
    assert.equal(kuangeParsed.value.l2HedgeMode, 'wide_ioc');
    assert.equal(kuangeParsed.value.clipUsd, 300);
    assert.equal(kuangeParsed.value.maxPairNotionalUsd, 2000);
    assert.equal(kuangeParsed.value.l2UpperBps, null);
    assert.equal(kuangeParsed.value.l2LowerBps, null);
    assert.equal(kuangeParsed.value.requireGrowthMode, true);
    const verified = readArbConfig({ ...DEFAULT_ARB_CONFIG, ...kuangeParsed.value, l2UpperBps: 3.5 });
    assert.equal(verified.l2UpperBps, 3.5);
    assert.equal(verified.l2LowerBps, null);
  }

  // P1-4 & P2-1：l2_band 下前端解析与表单构造统一锁定 inventoryMode=rolling，且最小地板价按 l2MinOrderUsd 计算
  const forcedForm = arbConfigForm({ ...DEFAULT_ARB_CONFIG, profile: 'l2_band', inventoryMode: 'discrete' });
  assert.equal(forcedForm.inventoryMode, 'rolling');
  const parsedForced = parseArbConfigForm({ ...kuangeForm, inventoryMode: 'discrete' });
  assert.equal(parsedForced.ok, true);
  if (parsedForced.ok) assert.equal(parsedForced.value.inventoryMode, 'rolling');
  assert.equal(arbMinOrderFloorUsd(10, 10, { profile: 'l2_band', l2MinOrderUsd: 10 }), 12);
  assert.equal(arbMinOrderFloorUsd(10, 10, { profile: 'l2_band', l2MinOrderUsd: 25 }), 25);
  assert.equal(arbMinOrderFloorUsd(10, 10, { profile: 'standard', l2MinOrderUsd: 10 }), 15);
});
