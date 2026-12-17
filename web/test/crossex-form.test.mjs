import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  availableToClose, DEFAULT_DRAFT, ownershipError, summary, toClose, toPlan,
} from '../src/crossex-form.ts';

const market = {
  gate: { venue: 'GATE', mark: '10', rule: { step: '0.1' } },
  short: { venue: 'BINANCE', mark: '10.01', rule: { step: '0.01' } },
};

test('按较高标记价折算，切换单笔后不沿用分时参数，实盘不套用情景杠杆', () => {
  const draft = { ...DEFAULT_DRAFT, amount: '100', timed: false, intervalSec: '', slice: '' };
  const { qty, slice } = toPlan(draft, market, null);
  assert.equal(qty, '9.9');
  assert.equal(slice, qty);
  const plan = toPlan({ ...DEFAULT_DRAFT, slice: '2', intervalSec: '12', qty, unit: 'quantity' },
    market, { leverage: { GATE: '7', BINANCE: '3' }, available: '10000' });
  assert.equal(plan.slice, '2');
  assert.equal(plan.intervalSec, 12);
  assert.equal(plan.gateLeverage, '7');
  assert.equal(plan.shortLeverage, '3');
  assert.match(summary(plan), /每腿 9.9 股 KORU，每批最多 2 股，间隔 12 秒/);
});

test('空输入、越界、组合切换期间的旧盘口均不生成计划', () => {
  for (const patch of [
    { amount: '' }, { amount: '1e5' }, { short: 'OKX' }, { slice: '0' },
    { intervalSec: '1.5' }, { intervalSec: '86401' }, { spreadBps: '-10001' }, { slippageBps: '501' },
    { capital: '' }, { gateLeverage: '0' }, { dividend: '-1' }, { feeBps: '' },
  ]) assert.throws(() => toPlan({ ...DEFAULT_DRAFT, ...patch }, market, null), Error);
});

test('平仓使用本模块等股数量，残腿和外部持仓均不可用作本地持仓', () => {
  const owned = { GATE: '5', BINANCE: '-5', OKX: '0' };
  const state = { account: { positions: owned }, owned };
  const plan = toPlan({ ...DEFAULT_DRAFT, ...toClose(state, 'BINANCE') }, market, null);
  assert.equal(plan.qty, '5');
  assert.equal(plan.action, 'close');
  assert.equal(ownershipError(state, plan), null);
  assert.ok(ownershipError(state, { ...plan, qty: '5.1' }));
  assert.ok(ownershipError({ ...state, owned: { ...owned, BINANCE: '0' } }, plan));
  assert.equal(availableToClose(state, 'OKX'), '');
  for (const change of [{ GATE: '4' }, { OKX: '1' }, { GATE: '0', BINANCE: '0' }]) {
    assert.equal(availableToClose({ owned: { ...owned, ...change } }, 'BINANCE'), '');
  }
});
