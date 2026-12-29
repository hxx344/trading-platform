import { test } from 'node:test';
import assert from 'node:assert/strict';
import { orderParameters, presetKey } from '../src/shared/order-preset.ts';
import { copyRule } from '../src/native-spread/rule-copy.ts';
import { makeNativeTicket } from '../src/native-spread/native-spread-form.ts';
import { PAIR_PRESETS, pairKey } from '../../src/crossex/pair.ts';
import { rowCloseDraft, closeFingerprint } from '../src/crossex/crossex-form.ts';

const template = { desk: 'native', pair: 'BTCUSDT/binance/bybit', action: 'open', unit: 'BTC', timed: true };
const params = { slippage: '12', batch: '0.002', interval: '60' };
test('模板只保存白名单参数，按组合、模块、单位、方向、模式和槽位隔离，异常本机数据失效', () => {
  const extra = { ...params, qty: '100', confirmed: true, apiKey: 'do-not-store', emergencyClose: true };
  assert.deepEqual(orderParameters(template, extra), params);
  assert.deepEqual(orderParameters({ ...template, timed: false }, extra), { slippage: '12' });
  for (const change of [{ desk: 'crossex' }, { action: 'close' }, { pair: 'BTCUSDT/bybit/binance' }, { timed: false }, { unit: 'USD' }]) {
    assert.notEqual(presetKey(template, 1), presetKey({ ...template, ...change }, 1));
  }
  assert.notEqual(presetKey(template, 1), presetKey(template, 2));
  for (const change of [{ interval: '86401' }, { interval: 3 }, { batch: '0' }, { batch: 'NaN' }, { slippage: '-1' }, { slippage: '0.5' }]) {
    assert.equal(orderParameters(template, { ...extra, ...change }), null);
  }
  const cross = { ...template, desk: 'crossex', sizing: 'amount' };
  const tiny = { ...params, batch: '0.000000001' };
  assert.equal(orderParameters(cross, tiny), null);
  assert.equal(orderParameters({ ...cross, sizing: 'quantity' }, tiny), null);
  const close = { ...cross, action: 'close', sizing: 'quantity' };
  assert.deepEqual(orderParameters(close, tiny), tiny);
  assert.equal(orderParameters(close, { ...params, batch: '1000000000000.0000001' }), null);
  assert.equal(orderParameters(template, { ...params, batch: '0.0000000000000000001' }), null);
  assert.equal(orderParameters({ ...template, desk: 'crossex' }, { ...params, slippage: '501' }), null);
});

const ticket = { symbol: 'BTCUSDT', longVenue: 'binance', shortVenue: 'bybit', action: 'open', quantity: '0.002', slippageBps: 10,
  automation: { openPercent: '0.9', closePercent: '0.1', maxLegUsdt: '300', rounds: 3 } };
test('复制自动规则只保留输入，清除运行轮次、已核实价格步长与循环标志，拒绝复用加仓基线', () => {
  const copy = copyRule({ ...ticket, held: '1', jobId: 'other', emergencyClose: true });
  assert.equal(copy.rounds, '1');
  assert.deepEqual(makeNativeTicket(copy).automation, { ...ticket.automation, rounds: 1 });
  assert.equal('held' in copy || 'jobId' in copy || 'emergencyClose' in copy, false);
  const ladder = { minOrderUsdt: '5', maxOrderUsdt: '20', repeat: true, sizing: { step: '1' },
    levels: [{ openPercent: '1', closePercent: '0.2', targetUsdt: '120' }] };
  const next = copyRule({ ...ticket, automation: { ...ticket.automation, ladder } });
  assert.equal(next.ladder.repeat, false);
  assert.equal('sizing' in next.ladder, false);
  assert.equal(next.ladder.levels[0].targetUsdt, '120');
  assert.throws(() => copyRule({ ...ticket, increase: { held: '1', baselineId: 'old' } }), /加仓/);
  const funding = { openAnnPct: 20, closeAnnPct: -2, exitSpreadCapPercent: '0.3', negativeExitPeriods: 2, settlementFreeze: true };
  assert.deepEqual(makeNativeTicket(copyRule({ ...ticket, automation: { ...ticket.automation, funding } })).automation.funding, funding);
});

test('行内平仓只复制本行实有量，拒绝在途、残腿、方向不符和已替换行，绑定版本影响签名', () => {
  const pair = PAIR_PRESETS[1];
  const row = { key: pairKey(pair), pair, revision: 12, ownedA: '20', ownedB: '-20', job: null };
  const state = { bindingVersion: 'b', account: { uid: 'u' }, portfolio: { pairs: [row] } };
  const draft = rowCloseDraft(state, row);
  assert.equal(draft.action, 'close');
  assert.equal(draft.qty, '20');
  assert.equal(draft.timed, false);
  assert.equal(draft.closeBasis.fingerprint, closeFingerprint({ ...state, revision: 12, owned: { GATE: '20', OKX: '-20', BINANCE: '0' } }, pair));
  assert.notEqual(draft.closeBasis.fingerprint, closeFingerprint({ ...state, bindingVersion: 'c' }, pair, row));
  assert.equal(rowCloseDraft(state, { ...row }), null);
  for (const patch of [{ pending: true }, { residual: true }, { ownedA: '-20' }, { ownedB: '-25' }, { dividendOwned: true }]) {
    const r = { ...row, ...patch };
    assert.equal(rowCloseDraft({ ...state, portfolio: { pairs: [r] } }, r), null);
  }
});

test('复制普通分时挂单保留明确首腿，不携带批次进度、授权或加仓基线', () => {
  const ticket = { symbol: 'BTCUSDT', longVenue: 'bybit', shortVenue: 'binance', action: 'open',
    slippageBps: 10, quantity: '0.003', firstLegMaker: true, makerLeadSide: 'short', automation: {
      timed: { totalQuantity: '0.03', maxQuantity: '0.004', spreadPercent: '0', intervalSec: 60, maxLegUsdt: '3000' },
    } };
  assert.deepEqual(makeNativeTicket(copyRule({ ...ticket, jobId: 'other' })), { ...ticket, quantity: '0' });
});
