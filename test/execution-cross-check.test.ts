import assert from 'node:assert/strict';
import test from 'node:test';
import { proportionalHedge, quantityForNotional, splitSteps } from '../src/legs/sizing.ts';
import { comparePremium, premiumPercent } from '../src/hynix/sizing.ts';
import { goldOilRatio } from '../src/goldoil/ratio.ts';
import { alignPriceToTick, commonCoarserStep, openingBudgetPrice, withinSlippage } from '../src/exdiv-arb/bitget-koru/pricing.ts';
import { crossedClockStep } from '../src/native-spread/clock.ts';

test('独立算例：乘数折算、切片余量与部分成交对冲按累计量取整', () => {
  // 每张价值 4 × 2.5 = 10，101 可买 10.1 张，0.3 张一步只允许取 33 步。
  assert.equal(quantityForNotional('101', '4', { contractSize: '2.5', quantityStep: '0.3' }), '9.9');
  assert.deepEqual(splitSteps('9.9', 4, '0.3'), ['2.7', '2.4', '2.4', '2.4']);
  assert.equal(splitSteps('9.8', 4, '0.3'), null);
  // 每 3 张首腿配 13 个对冲步长。回报重复一次，目标仍为 8 步，尾片补齐至 13 步。
  assert.deepEqual(['1', '2', '2', '3'].map(fill => proportionalHedge('1.3', '3', fill, '0.1')), ['0.4', '0.8', '0.8', '1.3']);
});

test('独立算例：ADR 百分比与金油比值分别使用十倍换股与每单位价格', () => {
  assert.equal(premiumPercent('42', '400'), '5');
  assert.equal(premiumPercent('38', '400'), '-5');
  assert.equal(comparePremium('42', '400', '5'), 0);
  assert.equal(comparePremium('42.000000000000000001', '400', '5'), 1);
  assert.equal(premiumPercent('42', '0'), null);
  assert.equal(goldOilRatio('2500', '80'), '31.25');
  assert.equal(goldOilRatio('2500', '0'), null);
});

test('独立算例：四腿共同步长、双侧被动价、授权预算与单侧不利滑点', () => {
  assert.equal(commonCoarserStep('0.06', '0.04'), '0.12');
  assert.equal(alignPriceToTick('100.03', '0.05', 'buy'), '100');
  assert.equal(alignPriceToTick('100.03', '0.05', 'sell'), '100.05');
  // 100 加 12 bps 的上限为 100.12，0.05 一档只能预算到 100.10。
  assert.equal(openingBudgetPrice('100', '0.05', 12), '100.1');
  assert.equal(withinSlippage('100.12', '100', 12, 'buy'), true);
  assert.equal(withinSlippage('100.13', '100', 12, 'buy'), false);
  assert.equal(withinSlippage('99.87', '100', 12, 'buy'), true);
  assert.equal(withinSlippage('99.87', '100', 12, 'sell'), false);
});

test('独立算例：跨所价差时钟向前、向后跳变都应隔离原盘口', () => {
  const start = { wallAt: 10_000, monotonicAt: 500 };
  assert.equal(crossedClockStep(start, { wallAt: 11_250, monotonicAt: 1_500 }), false);
  assert.equal(crossedClockStep(start, { wallAt: 11_251, monotonicAt: 1_500 }), true);
  assert.equal(crossedClockStep(start, { wallAt: 10_749, monotonicAt: 1_500 }), true);
});
