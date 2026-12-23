import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compactUsd, percent, poolGroupingText, poolSummary, poolSymbols } from '../src/crossex/adl-pools-form.ts';

const pool = extra => ({ symbol: 'GATE_FUTURE_KORU_USDT', supported: true, balance: null, contractNotional: null, ...extra });

test('池子容量按同池持仓换算占比，缺任一项时不显示比例', () => {
  const view = poolSummary(pool({
    balance: { amount: 1_430_000, currency: 'USDT', at: 1, stale: false, past: { at: 0, amount: 1_300_000 } },
    contractNotional: 3_550_000, group: { count: 54, notional: 119_000_000, unchecked: 0, checkedAt: 1 },
  }));
  assert.equal(percent(view.coverage), '1.20%');
  assert.equal(percent(view.share), '2.98%');
  assert.equal(percent(view.weekChange, true), '+10.00%');
  assert.deepEqual(poolSummary(pool({})), { coverage: null, share: null, weekChange: null, rating: null });
});

test('持有合约超过 4 个时当前组合优先，无持仓时用当前组合', () => {
  assert.deepEqual(poolSymbols(['A', 'B', 'C', 'D', 'E'], ['E', 'X']), { shown: ['E', 'A', 'B', 'C'], total: 5 });
  assert.deepEqual(poolSymbols([], ['X', 'Y']), { shown: ['X', 'Y'], total: 2 });
});

test('缺失值显示横线，接近零的变化不带正负号', () => {
  assert.equal(compactUsd(null), '—');
  assert.equal(compactUsd(1_433_047), '143.3万');
  assert.equal(percent(null), '—');
  assert.equal(percent(-0.000001, true), '0.00%');
});

test('分组状态分别提示，未核对合约需提醒持仓偏低', () => {
  assert.equal(poolGroupingText(pool({ grouping: 'scanning' })).warn, false);
  assert.equal(poolGroupingText(pool({ grouping: 'failed' })).warn, true);
  assert.equal(poolGroupingText(pool({})), null);
  const partial = poolGroupingText(pool({ grouping: 'ready', group: { count: 1, notional: 1, unchecked: 3, checkedAt: 1 } }));
  assert.equal(partial.warn, true);
  assert.match(partial.text, /3 个合约无法核对/);
});