import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_EXTERNAL_ARB_LOOKBACK_DAYS,
  buildDeleteWalletPayload,
  buildToggleWalletPayload,
  buildTriggerSyncPayload,
  externalArbWindow,
  parseLookbackDays,
  streamStatusTone,
  toggleScopeSelection,
  validateWatchWalletDraft,
} from '../src/analytics/external-arb-form.ts';

test('外部套利统计与导出共用时段，手动同步只使用允许的回看天数', () => {
  for (const days of [30, 90, 180, 365]) {
    assert.deepEqual(externalArbWindow(String(days)), { range: `${days}d`, lookbackDays: days });
  }
  assert.deepEqual(externalArbWindow('7'), { range: '7d', lookbackDays: 30 });
  assert.deepEqual(externalArbWindow('all'), { range: 'all', lookbackDays: 365 });
});

test('validateWatchWalletDraft: 规范化合法 EVM 地址并校验零地址/非法长度/备注/范围', () => {
  const ok = validateWatchWalletDraft({
    address: '  0xAbCdEf0123456789AbCdEf0123456789aBcDeF01  ',
    label: '  外部套利测试钱包  ',
    scopes: ['hyperliquid', 'evm', 'evm'],
  });
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.deepEqual(ok.payload, {
      address: '0xabcdef0123456789abcdef0123456789abcdef01',
      label: '外部套利测试钱包',
      scopes: ['hyperliquid', 'evm'],
    });
  }

  const zero = validateWatchWalletDraft({
    address: '0x0000000000000000000000000000000000000000',
    label: '零地址',
    scopes: ['evm'],
  });
  assert.equal(zero.ok, false);

  const badHex = validateWatchWalletDraft({
    address: '0x12345',
    label: '短地址',
    scopes: ['evm'],
  });
  assert.equal(badHex.ok, false);

  const emptyLabel = validateWatchWalletDraft({
    address: '0x1111111111111111111111111111111111111111',
    label: '   ',
    scopes: ['evm'],
  });
  assert.equal(emptyLabel.ok, false);

  const longLabel = validateWatchWalletDraft({
    address: '0x1111111111111111111111111111111111111111',
    label: 'a'.repeat(41),
    scopes: ['evm'],
  });
  assert.equal(longLabel.ok, false);

  const emptyScopes = validateWatchWalletDraft({
    address: '0x1111111111111111111111111111111111111111',
    label: '无范围',
    scopes: [],
  });
  assert.equal(emptyScopes.ok, false);
});

test('toggleScopeSelection / parseLookbackDays / payload builders / streamStatusTone', () => {
  assert.deepEqual(toggleScopeSelection(['evm', 'lighter'], 'hyperliquid'), ['evm', 'hyperliquid', 'lighter']);
  assert.deepEqual(toggleScopeSelection(['evm', 'hyperliquid'], 'evm'), ['hyperliquid']);

  assert.equal(parseLookbackDays('90'), 90);
  assert.equal(parseLookbackDays('365'), 365);
  assert.equal(parseLookbackDays('999'), DEFAULT_EXTERNAL_ARB_LOOKBACK_DAYS);
  assert.equal(parseLookbackDays('abc'), DEFAULT_EXTERNAL_ARB_LOOKBACK_DAYS);

  assert.deepEqual(buildTriggerSyncPayload(90, 'ant-arb'), { scope: 'ant-arb', lookbackDays: 90 });
  assert.deepEqual(buildToggleWalletPayload('  w-1  ', false), { id: 'w-1', enabled: false });
  assert.deepEqual(buildDeleteWalletPayload('  w-2  '), { id: 'w-2' });

  assert.equal(streamStatusTone('ok'), 'complete');
  assert.equal(streamStatusTone('partial'), 'partial');
  assert.equal(streamStatusTone('rate_limited'), 'partial');
  assert.equal(streamStatusTone('error'), 'danger');
  assert.equal(streamStatusTone('permission_denied'), 'danger');
  assert.equal(streamStatusTone('idle'), 'unavailable');
});
