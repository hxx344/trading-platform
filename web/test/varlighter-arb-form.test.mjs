import test from 'node:test';
import assert from 'node:assert/strict';
import { ARB_CONFIG_RANGES, DEFAULT_ARB_CONFIG, readArbConfig } from '../../src/varlighter/arb-adaptive.ts';
import {
  ARB_ADVANCED_KEYS, ARB_MAX_PAIRS, ARB_NUMBER_FIELDS, ARB_OPEN_MODE_OPTIONS, arbConfigForm, arbFieldErrors, arbFundingCarryBpsPerHour,
  arbLimitConflicts, arbVisibleFields, followServerArbForm, growthModeLabel, hasArbErrorsIn, parseArbConfigForm, sameArbForm, sortArbCandidates, toggleArbPair,
} from '../src/varlighter/varlighter-arb-form.ts';
import { parseRoute } from '../src/route-parse.ts';
import { pairLabel } from '../src/varlighter/varlighter-form.ts';

test('adaptive arb form parsing, bounds and relation validation', () => {
  assert.equal(ARB_OPEN_MODE_OPTIONS[0]?.value, 'parallel_ioc');
  const form = arbConfigForm(DEFAULT_ARB_CONFIG);
  assert.equal(form.enabled, false);
  assert.equal(form.openMode, 'parallel_ioc');
  assert.equal(form.clipUsd, '500');
  assert.equal(Object.keys(arbFieldErrors(form)).length, 0);

  const parsed = parseArbConfigForm({
    ...form,
    enabled: true,
    pairs: ['xyz:NVDA|entropy:NVDA', 'xyz:NVDA|entropy:NVDA'],
    clipUsd: '800',
    minExitBps: '−4',
  });
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.deepEqual(parsed.value.pairs, ['xyz:NVDA|entropy:NVDA']);
    assert.equal(parsed.value.clipUsd, 800);
    assert.equal(parsed.value.minExitBps, -4);
  }

  const badInteger = parseArbConfigForm({ ...form, maxClipsPerPair: '2.5' });
  assert.equal(badInteger.ok, false);
  assert.ok(arbFieldErrors({ ...form, maxClipsPerPair: '2.5' }).maxClipsPerPair);

  const badEntryRel = parseArbConfigForm({ ...form, minEntryBps: '30', maxEntryBps: '30' });
  assert.equal(badEntryRel.ok, false);

  const badExitRel = parseArbConfigForm({ ...form, minExitBps: '5', maxExitBps: '2' });
  assert.equal(badExitRel.ok, false);

  const badSlipRel = parseArbConfigForm({ ...form, minIocSlippageBps: '40', maxIocSlippageBps: '20' });
  assert.equal(badSlipRel.ok, false);

  // 前后端范围对齐、全字段越界/空值/非有限数失败路径、pairs > 50 上限
  assert.equal(ARB_MAX_PAIRS, 50);
  const tooManyPairs = Array.from({ length: 51 }, (_, i) => `xyz:SYM${i}|entropy:SYM${i}`);
  const pairsLimitErr = parseArbConfigForm({ ...form, pairs: tooManyPairs });
  assert.equal(pairsLimitErr.ok, false);
  if (!pairsLimitErr.ok) assert.match(pairsLimitErr.error, /最多 50 个/);

  for (const field of ARB_NUMBER_FIELDS) {
    const [beMin, beMax] = ARB_CONFIG_RANGES[field.key];
    assert.deepEqual([field.min, field.max], [beMin, beMax], `${field.key} 前后端上下界一致`);
    for (const badVal of ['', 'NaN', 'Infinity', String(field.min - 1), String(field.max + 1)]) {
      const badForm = { ...form, [field.key]: badVal };
      const res = parseArbConfigForm(badForm);
      assert.equal(res.ok, false, `${field.key}=${badVal} 应被拒绝`);
      assert.ok(arbFieldErrors(badForm)[field.key], `${field.key}=${badVal} 应标记字段错误`);
    }
  }
  const roundTrip = parseArbConfigForm({ ...form, enabled: true, pairs: ['xyz:NVDA|entropy:NVDA'] });
  assert.equal(roundTrip.ok, true);
  if (roundTrip.ok) assert.deepEqual(readArbConfig(roundTrip.value), roundTrip.value);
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

  assert.deepEqual(toggleArbPair(['lighter:NVDA|entropy:NVDA'], 'xyz:NVDA|entropy:NVDA', true), [
    'lighter:NVDA|entropy:NVDA',
    'xyz:NVDA|entropy:NVDA',
  ]);
  assert.deepEqual(toggleArbPair(['xyz:NVDA|entropy:NVDA'], 'xyz:NVDA|entropy:NVDA', false), []);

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
  assert.deepEqual(sortArbCandidates(rows, 'gold', 'xyz').map(r => r.key), ['xyz:GOLD|entropy:GOLD']);
  assert.equal(ARB_NUMBER_FIELDS.length, 14);

  // 分组显示（顺序模式隐藏 IOC 滑点）与实盘上限冲突提醒
  const parallelFields = arbVisibleFields('parallel_ioc');
  const seqFields = arbVisibleFields('sequential');
  const seqErrFields = arbVisibleFields('sequential', { minIocSlippageBps: '最小保护 IOC 滑点须在 2 到 100 之间' });
  const seqCrossErrors = arbFieldErrors({ ...edited, openMode: 'sequential', minIocSlippageBps: '40', maxIocSlippageBps: '20', minEntryBps: '90', maxEntryBps: '80' });
  const seqCrossFields = arbVisibleFields('sequential', seqCrossErrors);
  assert.equal(parallelFields.core.length + parallelFields.advanced.length, 14);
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
});
