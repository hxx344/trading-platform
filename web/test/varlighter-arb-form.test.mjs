import test from 'node:test';
import assert from 'node:assert/strict';
import { ARB_CONFIG_RANGES, ARB_MAX_PAIRS, DEFAULT_ARB_CONFIG, persistableArbConfig, readArbConfig } from '../../src/varlighter/arb-adaptive.ts';
import {
  ARB_COLLAPSED_KEYS, ARB_GUARDIAN_KEYS, ARB_INVENTORY_MODE_OPTIONS, ARB_LEGACY_KEYS, ARB_NUMBER_FIELDS, ARB_OPEN_MODE_OPTIONS, ARB_PROFILE_OPTIONS,
  KUANGE_IO_XYZ_PRESET_NOTE, KUANGE_IO_XYZ_TIERS, KUANGE_LIVE_EXEC_PRESET, applyKuangeIoXyzPreset, arbCollapsedConflictCount, arbCollapsedErrorCount,
  arbConfigForm, arbFieldErrors, arbFundingCarryBpsPerHour, arbLimitConflicts, arbMinOrderFloorUsd, arbVisibleFields, computeKuangeLiveLimits,
  followServerArbForm, growthModeLabel, hasArbErrorsIn, inspectKuangeAlignment, pairGrowthModeBadge, parseArbConfigForm, sameArbForm, sortArbCandidates,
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
  assert.deepEqual(growthModeLabel(null), { text: '标准', tone: '' });
  assert.deepEqual(growthModeLabel(null, 'lighter'), { text: '标准', tone: '' });
  assert.deepEqual(growthModeLabel(null, 'entropy'), { text: '费率未知（拦截）', tone: 'warn' });
  assert.deepEqual(growthModeLabel(null, 'xyz'), { text: '费率未知（拦截）', tone: 'warn' });
  // #85 P3-1：双 HL 腿一为 enabled 一为 null 时严禁渲染绿色 growth，须显 warn 对齐后端 fail-closed
  assert.deepEqual(
    pairGrowthModeBadge({ venue: 'xyz', growthMode: 'enabled' }, { venue: 'entropy', growthMode: null }),
    { text: 'growth 未知', tone: 'warn' },
  );
  assert.deepEqual(
    pairGrowthModeBadge({ venue: 'xyz', growthMode: 'enabled' }, { venue: 'entropy', growthMode: 'enabled' }),
    { text: 'growth', tone: 'ok' },
  );
  assert.deepEqual(
    pairGrowthModeBadge({ venue: 'lighter', growthMode: null }, { venue: 'entropy', growthMode: 'enabled' }),
    { text: 'growth', tone: 'ok' },
  );
  assert.deepEqual(
    pairGrowthModeBadge({ venue: 'lighter', growthMode: null }, { venue: 'entropy', growthMode: null }),
    { text: 'growth 未知', tone: 'warn' },
  );
  assert.deepEqual(
    pairGrowthModeBadge({ venue: 'xyz', growthMode: 'disabled' }, { venue: 'entropy', growthMode: 'enabled' }),
    { text: '10× 费率', tone: 'bad' },
  );
  assert.equal(pairGrowthModeBadge({ venue: 'lighter', growthMode: null }, { venue: 'rh', growthMode: null }), null);

  assert.deepEqual(parseRoute('#/varlighter/arb'), { page: 'varlighter', tab: 'arb' });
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
  assert.equal(ARB_NUMBER_FIELDS.length, 24);

  // 精简后的分组显示：l2_band 主区仅 4 项、关闭守卫隐藏 3 项、旧版 8 项数值与档位选择器隐藏、出错自动兜底显露
  const l2Main = arbVisibleFields({ profile: 'l2_band', openMode: 'parallel_ioc', guardianEnabled: false, l2HedgeMode: 'wide_ioc' });
  assert.deepEqual(l2Main.primary.map(f => f.key), ['clipUsd', 'maxPairNotionalUsd', 'l2UpperBps', 'l2LowerBps']);
  assert.deepEqual(l2Main.l2Tuning.map(f => f.key), ['l2TakeFraction', 'l2MinOrderUsd', 'l2InvFloorFrac', 'l2InvScaleBps', 'l2ShortVolMult']);
  assert.deepEqual(l2Main.execution.map(f => f.key), ['clipCooldownSec', 'minIocSlippageBps', 'maxIocSlippageBps']);
  assert.equal(l2Main.guardian.length, 0, '守卫未开启时隐藏 3 项保证金阈值');
  assert.equal(l2Main.legacy.length, 0, 'l2_band 下隐藏全部 8 项旧版数值参数');
  assert.equal(l2Main.showLegacyInventory, false);
  assert.equal(l2Main.showL2HedgeMode, false, '并发模式下不展示顺序对冲选项');
  assert.equal(l2Main.showL2PreSendGuard, true);

  const l2SeqWide = arbVisibleFields({ profile: 'l2_band', openMode: 'sequential', guardianEnabled: true, l2HedgeMode: 'wide_ioc' });
  assert.equal(l2SeqWide.showL2HedgeMode, true, '顺序模式下展示对冲策略选项');
  assert.equal(l2SeqWide.execution.some(f => f.key === 'minIocSlippageBps'), true, 'wide_ioc 顺序模式保留 IOC 滑点区间');
  assert.equal(l2SeqWide.guardian.length, 3, '开启守卫时展示 3 项保证金阈值');

  const l2SeqEcon = arbVisibleFields({ profile: 'l2_band', openMode: 'sequential', guardianEnabled: false, l2HedgeMode: 'economic' });
  assert.equal(l2SeqEcon.execution.some(f => f.key === 'minIocSlippageBps' || f.key === 'maxIocSlippageBps'), false, 'economic 顺序模式无错时隐藏 IOC 滑点区间');

  // 隐藏字段存在错误时兜底显露，避免保存死锁
  const l2HiddenErr = arbFieldErrors({ ...applyKuangeIoXyzPreset(base), minEntryBps: '90', maxEntryBps: '80', guardianTriggerPct: '60', guardianRecoverPct: '70' });
  const l2Fallback = arbVisibleFields({ profile: 'l2_band', openMode: 'parallel_ioc', guardianEnabled: false, l2HedgeMode: 'wide_ioc' }, l2HiddenErr);
  assert.deepEqual(l2Fallback.legacy.map(f => f.key), ['minEntryBps', 'maxEntryBps'], 'l2_band 下仅显露出错的旧版字段');
  assert.equal(l2Fallback.guardian.length, 3, '守卫字段报错时即使未勾选也显露');
  assert.equal(arbCollapsedErrorCount(l2HiddenErr, 'l2_band'), 4);

  // 旧档位兼容展示：主区仅 2 项，旧版参数收进折叠区，顺序模式无错隐藏 IOC 滑点
  const legacyParallel = arbVisibleFields({ profile: 'standard', openMode: 'parallel_ioc', guardianEnabled: false });
  assert.deepEqual(legacyParallel.primary.map(f => f.key), ['clipUsd', 'maxPairNotionalUsd']);
  assert.equal(legacyParallel.l2Tuning.length, 0);
  assert.equal(legacyParallel.execution.length, 4);
  assert.equal(legacyParallel.legacy.length, ARB_LEGACY_KEYS.length);
  assert.equal(legacyParallel.showLegacyInventory, true);
  assert.equal(legacyParallel.showL2HedgeMode, false);
  assert.equal(legacyParallel.showL2PreSendGuard, false);

  const legacySeq = arbVisibleFields({ profile: 'standard', openMode: 'sequential', guardianEnabled: false });
  assert.equal(legacySeq.execution.some(f => f.key === 'minIocSlippageBps' || f.key === 'maxIocSlippageBps'), false);
  assert.equal(legacySeq.execution.length, 2);

  const legacyCrossErrors = arbFieldErrors({ ...edited, openMode: 'sequential', minIocSlippageBps: '40', maxIocSlippageBps: '20', minEntryBps: '90', maxEntryBps: '80', l2UpperBps: '99' });
  const legacyCrossFields = arbVisibleFields({ profile: 'standard', openMode: 'sequential', guardianEnabled: false }, legacyCrossErrors);
  assert.equal(legacyCrossFields.execution.length, 4, '旧档位顺序模式下 IOC 滑点跨字段错误时兜底显露');
  assert.deepEqual(legacyCrossFields.l2Tuning.map(f => f.key), ['l2UpperBps'], '旧档位下若 L2 上轨出错仍兜底显露');
  assert.equal(arbCollapsedErrorCount(legacyCrossErrors, 'standard'), 5);

  const conflictsParallel = arbLimitConflicts(
    { openMode: 'parallel_ioc', clipUsd: '500', maxClipsPerPair: '3', maxIocSlippageBps: '35' },
    { perTradeUsd: 100, maxOpen: 1, slippageBps: 30 },
  );
  assert.match(conflictsParallel.clipUsd ?? '', /100/);
  assert.match(conflictsParallel.maxClipsPerPair ?? '', /1/);
  assert.match(conflictsParallel.maxIocSlippageBps ?? '', /30/);
  assert.equal(arbCollapsedConflictCount(conflictsParallel, 'l2_band'), 2, '折叠区冲突计数排除主区 clipUsd');

  const conflictsSeq = arbLimitConflicts(
    { openMode: 'sequential', clipUsd: '100', maxClipsPerPair: '1', maxIocSlippageBps: '50' },
    { perTradeUsd: 100, maxOpen: 1, slippageBps: 30 },
  );
  assert.deepEqual(conflictsSeq, {}, '顺序模式下不报 IOC 滑点截断冲突');

  const conflictsL2SeqWide = arbLimitConflicts(
    { profile: 'l2_band', openMode: 'sequential', l2HedgeMode: 'wide_ioc', clipUsd: '100', maxClipsPerPair: '1', maxIocSlippageBps: '50' },
    { perTradeUsd: 100, maxOpen: 1, slippageBps: 30 },
  );
  assert.match(conflictsL2SeqWide.maxIocSlippageBps ?? '', /30/, 'l2_band 顺序 wide_ioc 应报 IOC 滑点截断');
  const conflictsL2SeqDefault = arbLimitConflicts(
    { profile: 'l2_band', openMode: 'sequential', clipUsd: '100', maxClipsPerPair: '1', maxIocSlippageBps: '50' },
    { perTradeUsd: 100, maxOpen: 1, slippageBps: 30 },
  );
  assert.match(conflictsL2SeqDefault.maxIocSlippageBps ?? '', /30/, 'l2_band 顺序缺省 l2HedgeMode 与 wide_ioc 口径一致');
  const conflictsL2SeqEcon = arbLimitConflicts(
    { profile: 'l2_band', openMode: 'sequential', l2HedgeMode: 'economic', clipUsd: '100', maxClipsPerPair: '1', maxIocSlippageBps: '50' },
    { perTradeUsd: 100, maxOpen: 1, slippageBps: 30 },
  );
  assert.deepEqual(conflictsL2SeqEcon, {}, 'l2_band 顺序 economic 不报 IOC 滑点截断');

  assert.equal(hasArbErrorsIn({ minEntryBps: 'bad' }, ARB_COLLAPSED_KEYS), true);
  assert.equal(hasArbErrorsIn({ clipUsd: 'bad' }, ARB_COLLAPSED_KEYS), false);

  // 存量 standard / thin_edge 用户只改金额时，保留原档位与库存模式不被静默改写
  const legacyThinBase = arbConfigForm({ ...DEFAULT_ARB_CONFIG, profile: 'thin_edge', inventoryMode: 'discrete' });
  const legacyThinParsed = parseArbConfigForm({ ...legacyThinBase, clipUsd: '420' });
  assert.equal(legacyThinParsed.ok, true);
  if (legacyThinParsed.ok) {
    assert.equal(legacyThinParsed.value.profile, 'thin_edge');
    assert.equal(legacyThinParsed.value.inventoryMode, 'discrete');
    assert.equal(legacyThinParsed.value.clipUsd, 420);
  }
  const legacyStdParsed = parseArbConfigForm({ ...base, clipUsd: '380' });
  assert.equal(legacyStdParsed.ok, true);
  if (legacyStdParsed.ok) {
    assert.equal(legacyStdParsed.value.profile, 'standard');
    assert.equal(legacyStdParsed.value.inventoryMode, 'discrete');
  }

  // 宽哥预设保留守卫字段；若守卫预先有非法值，切换后折叠区仍准确计数并兜底显露
  const kuangeBadGuard = applyKuangeIoXyzPreset({ ...base, guardianEnabled: false, guardianTriggerPct: '60', guardianRecoverPct: '70' });
  const kuangeGuardErrors = arbFieldErrors(kuangeBadGuard);
  assert.equal(arbCollapsedErrorCount(kuangeGuardErrors, 'l2_band'), 2);
  assert.equal(arbVisibleFields(kuangeBadGuard, kuangeGuardErrors).guardian.length, 3);
  assert.equal(parseArbConfigForm(kuangeBadGuard).ok, false);

  // l2_band 可选空轨 + 宽哥实盘 1:1 预设（保守起步 & 原版大仓两档，含从脏旧字段一键切回有效状态）
  assert.ok(KUANGE_IO_XYZ_PRESET_NOTE.includes('双腿并发保护 IOC'));
  assert.deepEqual(KUANGE_IO_XYZ_TIERS.map(t => [t.id, t.clipUsd, t.maxPairNotionalUsd]), [
    ['conservative', 300, 2000],
    ['original', 1500, 10000],
  ]);
  const kuangeForm = applyKuangeIoXyzPreset({ ...base, minExitBps: 'bad', refreshSec: 'bad' });
  const kuangeParsed = parseArbConfigForm(kuangeForm);
  assert.equal(kuangeParsed.ok, true);
  if (kuangeParsed.ok) {
    assert.equal(kuangeParsed.value.profile, 'l2_band');
    assert.equal(kuangeParsed.value.inventoryMode, 'rolling');
    assert.equal(kuangeParsed.value.openMode, 'parallel_ioc');
    assert.equal(kuangeParsed.value.l2HedgeMode, 'wide_ioc');
    assert.equal(kuangeParsed.value.clipUsd, 300);
    assert.equal(kuangeParsed.value.maxPairNotionalUsd, 2000);
    assert.equal(kuangeParsed.value.maxClipsPerPair, 8);
    assert.equal(kuangeParsed.value.clipCooldownSec, 1);
    assert.equal(kuangeParsed.value.clipStepBps, 0);
    assert.equal(kuangeParsed.value.minIocSlippageBps, 4);
    assert.equal(kuangeParsed.value.maxIocSlippageBps, 10);
    assert.equal(kuangeParsed.value.l2ShortVolMult, 3);
    assert.equal(kuangeParsed.value.minEntryBps, 5.5);
    assert.equal(kuangeParsed.value.l2UpperBps, null);
    assert.equal(kuangeParsed.value.l2LowerBps, null);
    assert.equal(kuangeParsed.value.requireGrowthMode, true);
    assert.equal(kuangeParsed.value.minExitBps, DEFAULT_ARB_CONFIG.minExitBps);
    assert.equal(kuangeParsed.value.refreshSec, DEFAULT_ARB_CONFIG.refreshSec);
    const verified = readArbConfig({ ...DEFAULT_ARB_CONFIG, ...kuangeParsed.value, l2UpperBps: 3.5 });
    assert.equal(verified.l2UpperBps, 3.5);
    assert.equal(verified.l2LowerBps, null);
  }
  const kuangeOriginal = parseArbConfigForm(applyKuangeIoXyzPreset(base, 'original'));
  assert.equal(kuangeOriginal.ok, true);
  if (kuangeOriginal.ok) {
    assert.equal(kuangeOriginal.value.openMode, 'parallel_ioc');
    assert.equal(kuangeOriginal.value.clipUsd, 1500);
    assert.equal(kuangeOriginal.value.maxPairNotionalUsd, 10000);
  }

  // 实盘限额只升不降（低则抬升，高则保留）
  assert.deepEqual(computeKuangeLiveLimits({ perTradeUsd: 100, maxOpen: 3, slippageBps: 30 }, 'conservative'), {
    perTradeUsd: 300, maxOpen: 8, slippageBps: 50,
  });
  assert.deepEqual(computeKuangeLiveLimits({ perTradeUsd: 2500, maxOpen: 12, slippageBps: 80 }, 'original'), {
    perTradeUsd: 2500, maxOpen: 12, slippageBps: 80,
  });
  assert.deepEqual(computeKuangeLiveLimits({ perTradeUsd: 1000, maxOpen: 3, slippageBps: 30 }, 'original'), {
    perTradeUsd: 1500, maxOpen: 8, slippageBps: 50,
  });
  // 非有限数 / 非正数 / 小数 maxOpen 兜底至目标下限，不传播 NaN/Infinity
  assert.deepEqual(computeKuangeLiveLimits({ perTradeUsd: Number.NaN, maxOpen: Number.POSITIVE_INFINITY, slippageBps: -10 }, 'conservative'), {
    perTradeUsd: 300, maxOpen: 8, slippageBps: 50,
  });
  assert.deepEqual(computeKuangeLiveLimits({ perTradeUsd: 400, maxOpen: 10.9, slippageBps: 60 }, 'conservative'), {
    perTradeUsd: 400, maxOpen: 10, slippageBps: 60,
  });

  // 差异检测：全对齐、多项差异、l2_band 自动轨道边界漂移、旧服务端未返回 liveExec 兼容
  const alignedCfg = kuangeParsed.ok ? readArbConfig(kuangeParsed.value, DEFAULT_ARB_CONFIG) : DEFAULT_ARB_CONFIG;
  const fullAligned = inspectKuangeAlignment(alignedCfg, {
    livePerTradeUsd: 1000, liveMaxOpen: 8, liveSlippageBps: 50, liveOpenLegASlippageBps: 2, liveExec: { ...KUANGE_LIVE_EXEC_PRESET },
  }, 'conservative');
  assert.equal(fullAligned.aligned, true);
  assert.deepEqual(fullAligned.diffs, []);
  assert.deepEqual(fullAligned.unknownExecFields, []);

  const driftedBounds = inspectKuangeAlignment(
    { ...alignedCfg, minEntryBps: 6, maxEntryBps: 80, minExitBps: -4, fundingWeight: 0, refreshSec: 600 },
    { livePerTradeUsd: 500, liveMaxOpen: 8, liveSlippageBps: 50, liveOpenLegASlippageBps: 2, liveExec: { ...KUANGE_LIVE_EXEC_PRESET } },
    'conservative',
  );
  assert.equal(driftedBounds.aligned, false, 'l2_band 自动轨道边界（minEntryBps/maxEntryBps 等）偏离时不得误报已对齐');
  assert.ok(driftedBounds.diffs.some(d => d.label === '入场阈值区间'));
  assert.ok(driftedBounds.diffs.some(d => d.label === '出场阈值区间'));
  assert.ok(driftedBounds.diffs.some(d => d.label === '资金费率倾斜'));
  assert.ok(driftedBounds.diffs.some(d => d.label === '参数刷新间隔'));

  const drifted = inspectKuangeAlignment(
    { ...alignedCfg, openMode: 'sequential', minIocSlippageBps: 25, maxIocSlippageBps: 50 },
    {
      livePerTradeUsd: 100, liveMaxOpen: 3, liveSlippageBps: 30, liveOpenLegASlippageBps: 5,
      liveExec: { firstLeg: 'a', openLegASlippageBps: 5, confirmMs: 200, hedgeQuietMs: 300, autoSizeByBalance: false },
    },
    'conservative',
  );
  assert.equal(drifted.aligned, false);
  assert.ok(drifted.diffs.some(d => d.label === '开仓方式' && d.target === '并发 IOC'));
  assert.ok(drifted.diffs.some(d => d.label === 'IOC 滑点区间' && d.target === '4–10 bps'));
  assert.ok(drifted.diffs.some(d => d.label === '实盘单笔上限' && d.target === '$300'));
  assert.ok(drifted.diffs.some(d => d.label === '实盘同时上限' && d.target === '8 笔'));
  assert.ok(drifted.diffs.some(d => d.label === '实盘保护滑点' && d.target === '50 bps'));
  assert.ok(drifted.diffs.some(d => d.label === '优先第一腿'));
  assert.ok(drifted.diffs.some(d => d.label === '对冲腿静默'));
  assert.deepEqual(drifted.syncLive, {
    limits: { perTradeUsd: 300, maxOpen: 8, slippageBps: 50 },
    exec: KUANGE_LIVE_EXEC_PRESET,
  });

  const legacyServer = inspectKuangeAlignment(alignedCfg, {
    livePerTradeUsd: 500, liveMaxOpen: 8, liveSlippageBps: 50, liveOpenLegASlippageBps: 4,
  }, 'conservative');
  assert.equal(legacyServer.aligned, false, '旧服务端缺 liveExec 时不得误判已对齐');
  assert.ok(legacyServer.unknownExecFields.includes('优先第一腿'));
  assert.ok(legacyServer.diffs.some(d => d.label === '第一腿滑点'));

  // P1-4 & P2-1：l2_band 下前端解析与表单构造统一锁定 inventoryMode=rolling，且最小地板价按 l2MinOrderUsd 计算
  const forcedForm = arbConfigForm({ ...DEFAULT_ARB_CONFIG, profile: 'l2_band', inventoryMode: 'discrete' });
  assert.equal(forcedForm.inventoryMode, 'rolling');
  const parsedForced = parseArbConfigForm({ ...kuangeForm, inventoryMode: 'discrete' });
  assert.equal(parsedForced.ok, true);
  if (parsedForced.ok) assert.equal(parsedForced.value.inventoryMode, 'rolling');
  assert.equal(arbMinOrderFloorUsd(10, 10, { profile: 'l2_band', l2MinOrderUsd: 10 }), 12);
  assert.equal(arbMinOrderFloorUsd(10, 10, { profile: 'l2_band', l2MinOrderUsd: 25 }), 25);
  assert.equal(arbMinOrderFloorUsd(10, 10, { profile: 'standard', l2MinOrderUsd: 10 }), 15);

  // 第 69 节：l2PreSendGuard 开关透传与脏值校验、l2_band 隐藏 maxClipsPerPair 及其限额冲突
  assert.equal(kuangeForm.l2PreSendGuard, true);
  const toggledForm = { ...kuangeForm, l2PreSendGuard: false };
  assert.equal(sameArbForm(kuangeForm, toggledForm), false, 'l2PreSendGuard 切换应触发脏检测');
  const parsedToggled = parseArbConfigForm(toggledForm);
  assert.equal(parsedToggled.ok, true);
  if (parsedToggled.ok) assert.equal(parsedToggled.value.l2PreSendGuard, false);
  const restoredOffForm = arbConfigForm({ ...DEFAULT_ARB_CONFIG, profile: 'l2_band', l2PreSendGuard: false });
  assert.equal(restoredOffForm.l2PreSendGuard, false);

  const l2BandVisible = arbVisibleFields({ profile: 'l2_band', openMode: 'parallel_ioc', guardianEnabled: false, l2HedgeMode: 'wide_ioc' });
  assert.equal(l2BandVisible.execution.some(f => f.key === 'maxClipsPerPair'), false, 'l2_band 下隐藏 maxClipsPerPair 字段');
  assert.equal(l2BandVisible.showL2PreSendGuard, true);
  const l2BandErrVisible = arbVisibleFields({ profile: 'l2_band', openMode: 'parallel_ioc', guardianEnabled: false, l2HedgeMode: 'wide_ioc' }, { maxClipsPerPair: '切片数须为整数' });
  assert.equal(l2BandErrVisible.execution.some(f => f.key === 'maxClipsPerPair'), true, '有报错时保留 maxClipsPerPair 便于修正');
  const l2BandConflicts = arbLimitConflicts(
    { openMode: 'parallel_ioc', profile: 'l2_band', clipUsd: '300', maxClipsPerPair: '8', maxIocSlippageBps: '50' },
    { perTradeUsd: 500, maxOpen: 1, slippageBps: 60 },
  );
  assert.equal(l2BandConflicts.maxClipsPerPair, undefined, 'l2_band 下不因 maxClipsPerPair > liveMaxOpen 报冲突');

  // l2ShortVolMult 边界校验与回滚兼容性
  assert.equal(arbFieldErrors({ ...kuangeForm, l2ShortVolMult: '0' }).l2ShortVolMult, undefined);
  assert.equal(arbFieldErrors({ ...kuangeForm, l2ShortVolMult: '20' }).l2ShortVolMult, undefined);
  assert.ok(arbFieldErrors({ ...kuangeForm, l2ShortVolMult: '25' }).l2ShortVolMult);
  assert.ok(arbFieldErrors({ ...kuangeForm, l2ShortVolMult: '-1' }).l2ShortVolMult);
  const persistedDefault = persistableArbConfig(readArbConfig({ ...DEFAULT_ARB_CONFIG, profile: 'l2_band', l2ShortVolMult: 3 }));
  assert.equal('l2ShortVolMult' in persistedDefault, false, '默认值 3 在序列化时省略以兼容 v0.254.1 回滚');
  const persistedCustom = persistableArbConfig(readArbConfig({ ...DEFAULT_ARB_CONFIG, profile: 'l2_band', l2ShortVolMult: 5 }));
  assert.equal(persistedCustom.l2ShortVolMult, 5);
  const alignedWithDrift = inspectKuangeAlignment(
    { ...alignedCfg, l2InvFloorFrac: 0.4, l2InvScaleBps: 15, l2ShortVolMult: 6 },
    { livePerTradeUsd: 1000, liveMaxOpen: 8, liveSlippageBps: 50, liveOpenLegASlippageBps: 2, liveExec: { ...KUANGE_LIVE_EXEC_PRESET } },
    'conservative',
  );
  assert.ok(alignedWithDrift.diffs.some(d => d.label === '5 秒波幅倍数' && d.target === '3×'));
  assert.equal(new Set(alignedWithDrift.diffs.map(d => d.label)).size, alignedWithDrift.diffs.length, '对齐差异标签不得重复');
  assert.equal(alignedWithDrift.diffs.filter(d => d.label.includes('库存加价起点')).length, 1);
  assert.equal(alignedWithDrift.diffs.filter(d => d.label.includes('加价')).length, 2);
});
