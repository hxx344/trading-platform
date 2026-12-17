import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  availableToClose, canArchiveMissing, canSettleLeverage, confirmedRefusal, DEFAULT_DRAFT, ownershipError,
  refusalHint, resumeScope, summary, toClose, toPlan,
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

test('仅同一原号已核实拒绝才使用白名单提示，不回显拼接输入和错误码错配的内容', () => {
  const text = '当前杠杆已变化，请重新核对';
  const rejected = new Error('原请求 this-id 已被拒绝，未派发。');
  const hint = refusalHint(409, 'precondition_failed', text);
  assert.match(confirmedRefusal('this-id', hint, rejected), /核对最新倍数/);
  for (const value of [refusalHint(409, 'precondition_failed', text + ' fixture-secret'),
    refusalHint(409, 'precondition_failed', 'constructor'), refusalHint(400, 'precondition_failed', text),
    refusalHint(409, 'request_reused', text)]) {
    assert.equal(value, undefined);
    assert.equal(confirmedRefusal('this-id', value, rejected), null);
  }
  assert.equal(confirmedRefusal('different-id', hint, rejected), null);
  assert.equal(confirmedRefusal('this-id', hint, new Error('仍在核对原请求 this-id')), null);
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

test('人工核实未决杠杆与委托须有新鲜现场，空仓单独核对，24 小时后不能归档', () => {
  const now = 1800000000000;
  const account = { at: now, openOrders: [], positions: { GATE: '0', BINANCE: '0', OKX: '0' }, leverage: { GATE: '21' } };
  const state = { account, absentAfter: now, pendingFill: '0', pendingLeverage: { requestedAt: now - 120000, venue: 'GATE', target: '25' },
    job: { status: 'review', pending: { text: 'test' } } };
  assert.ok(canArchiveMissing(state, now));
  assert.ok(canSettleLeverage(state, now));
  for (const patch of [{ account: null }, { accountError: '断源' }, { account: { ...account, at: now - 6000 } }]) {
    assert.equal(canSettleLeverage({ ...state, ...patch }, now), false);
    assert.equal(canArchiveMissing({ ...state, ...patch }, now), false);
  }
  assert.equal(canSettleLeverage({ ...state, pendingLeverage: { ...state.pendingLeverage, requestedAt: now - 119999 } }, now), false);
  for (const patch of [
    { absentAfter: null }, { absentAfter: now + 1 }, { absentAfter: now - 86400000 + 120000 },
    { account: { ...account, openOrders: [{}] } }, { account: { ...account, positions: { ...account.positions, OKX: '-0.1' } } },
    { job: { status: 'review', pending: null } }, { pendingFill: '0.1' }, { pendingId: '123' },
    { pendingPositive: true }, { pendingConflict: true },
  ]) assert.equal(canArchiveMissing({ ...state, ...patch }, now), false);
});

test('恢复计划按实际剩余等股数量确认，账号不可用、旧读数、未决或外部仓位禁止继续', () => {
  const now = 1800000000000;
  const owned = { GATE: '3.1', BINANCE: '-3.1', OKX: '0' };
  const account = { uid: '42', positions: owned, at: now, openOrders: [] };
  const job = { status: 'paused', plan: { ...DEFAULT_DRAFT, qty: '10.3' }, done: '3.1' };
  const state = { job, account, owned, revision: 3 };
  assert.deepEqual(resumeScope(state, now), { uid: '42', remaining: '7.2', revision: 3 });
  for (const change of [{ revision: undefined }, { revision: -1 }, { account: null }, { accountError: 'offline' }, { account: { ...account, at: now - 6000 } },
    { job: { ...job, pending: {} } }, { owned: { ...owned, GATE: '1' } }]) {
    assert.equal(resumeScope({ ...state, ...change }, now), null);
  }
});
