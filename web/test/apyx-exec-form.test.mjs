import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_APYX_EXEC_CONFIG, validateApyxExecConfig } from '../../src/apyx/exec-types.ts';
import {
  configToDraft,
  createTierDraft,
  recommendCowVaultGuardDraft,
  roundDecimalHalfUp,
  validateConfigDraft,
} from '../src/apyx-exec-form.ts';

test('roundDecimalHalfUp 精确按十进制 half-up 舍入，不受二进制浮点误差影响', () => {
  assert.equal(roundDecimalHalfUp('1.005', 2), 1.01);
  assert.equal(roundDecimalHalfUp(1.005, 2), 1.01);
  assert.equal(roundDecimalHalfUp('19.995', 2), 20);
  assert.equal(roundDecimalHalfUp('50.015', 2), 50.02);
  assert.equal(roundDecimalHalfUp('100.015', 2), 100.02);
  assert.equal(roundDecimalHalfUp('5e-3', 2), 0.01);
  assert.equal(roundDecimalHalfUp('.005', 2), 0.01);
  assert.equal(roundDecimalHalfUp('0.91005', 4), 0.9101);
  assert.equal(roundDecimalHalfUp('1.00499', 2), 1);
  assert.equal(roundDecimalHalfUp('-0.001', 2), 0);
});

test('validateConfigDraft 对 *.005 / *.015 边界十进制输入执行精确 half-up 舍入', () => {
  const draft = configToDraft(DEFAULT_APYX_EXEC_CONFIG);
  draft.tiers = [createTierDraft('12.005', '50.015', true)];
  draft.apyUsdTiers = [createTierDraft('12.005', '50.015', true)];
  draft.maxTotalUsdc = '100.015';
  draft.strcDrop1mPct = '1.005';
  draft.exitTargetRatio = '0.91005';

  const res = validateConfigDraft(draft);
  assert.equal(res.ok, true);
  assert.equal(res.config.tiers[0].discountPct, 12.01);
  assert.equal(res.config.tiers[0].amountUsdc, 50.02);
  assert.equal(res.config.apyUsdTiers[0].discountPct, 12.01);
  assert.equal(res.config.apyUsdTiers[0].amountUsdc, 50.02);
  assert.equal(res.config.maxTotalUsdc, 100.02);
  assert.equal(res.config.strcDrop1mPct, 1.01);
  assert.equal(res.config.exitTargetRatio, 0.9101);
});

test('recommendCowVaultGuardDraft 对 1.005 边界护栏值执行精确 half-up 舍入', () => {
  // 1.005 / 0.945 在 IEEE-754 下乘以 0.945 恰好为 1.005，Math.round(v * 100) / 100 会误舍为 1.00
  const guard = recommendCowVaultGuardDraft({ vaultVersion: 2, anchorCr: 1.005 / 0.945 });
  assert.equal(guard.maxBuyPrice, '1.01');
});

test('configToDraft / createTierDraft 生成唯一 clientKey，validateConfigDraft 提交前剥离并兼容服务端校验', () => {
  const draft = configToDraft(DEFAULT_APYX_EXEC_CONFIG);
  const added = createTierDraft('14', '500', true);
  const addedApy = createTierDraft('14', '500', true);
  const allKeys = [
    ...draft.tiers.map(t => t.clientKey),
    added.clientKey,
    ...draft.apyUsdTiers.map(t => t.clientKey),
    addedApy.clientKey,
  ];
  for (const key of allKeys) {
    assert.equal(typeof key, 'string');
    assert.ok(key.length > 0);
  }
  assert.equal(new Set(allKeys).size, allKeys.length);

  draft.tiers.push(added);
  draft.apyUsdTiers.push(addedApy);
  const res = validateConfigDraft(draft);
  assert.equal(res.ok, true);
  for (const tier of [...res.config.tiers, ...res.config.apyUsdTiers]) {
    assert.equal('clientKey' in tier, false);
    assert.deepEqual(Object.keys(tier).sort(), ['amountUsdc', 'discountPct', 'enabled']);
  }
  assert.deepEqual(validateApyxExecConfig(res.config), res.config);
});
