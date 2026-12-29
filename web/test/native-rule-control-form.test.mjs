import assert from 'node:assert/strict';
import test from 'node:test';
import {
  editChanges, editFields, canPauseOpening, canPauseRule, previewMessage,
} from '../src/native-spread/rule-control-form.ts';

const rule = {
  id: 'rule', revision: 2, phase: 'holding', held: '0.003', completed: 2, ticket: {
    action: 'open', symbol: 'BTCUSDT', longVenue: 'binance', shortVenue: 'bybit', slippageBps: 20, quantity: '0.01',
    automation: { openPercent: '1', closePercent: '0.2', maxLegUsdt: '1500', rounds: 4 },
  },
};
const draft = ticket => Object.fromEntries(editFields(ticket).map(field => [field.key, field.value]));

test('只暂停本页有效开仓，排除待核、只平、停用与旧版，批量暂停后可进一步单条暂停', () => {
  assert.equal(canPauseOpening(rule), true);
  for (const changes of [{ revision: undefined }, { phase: 'review' }, { phase: 'ended' }, { closeOnly: true }, { stopping: true },
    { paused: 'open' }, { paused: 'all' }, { ticket: { action: 'close' } }]) {
    assert.equal(canPauseOpening({ ...rule, ...changes }), false);
  }
  assert.equal(canPauseRule({ ...rule, paused: 'open' }), true);
  assert.equal(canPauseRule({ ...rule, phase: 'review' }), false);
});
test('编辑表单只提交可编辑字段，分时平仓不传开仓额度，资金费条件和梯度按原单位映射', () => {
  const { ticket } = rule;
  const funding = { openAnnPct: 6, closeAnnPct: -1, negativeExitPeriods: 4, exitSpreadCapPercent: '1.2', roundTripFeeBps: 2 };
  const guarded = { ...ticket, automation: { ...ticket.automation, funding } };
  assert.deepEqual(editChanges(guarded, { ...draft(guarded), held: '1', shortVenue: 'okx' }), {
    openPercent: '1', closePercent: '0.2', quantity: '0.01', slippageBps: 20, maxLegUsdt: '1500', funding,
  });
  assert.throws(() => editChanges(guarded, { ...draft(guarded), openAnnPct: '' }));
  const timed = { spreadPercent: '-0.2', intervalSec: 9, maxQuantity: '0.003' };
  const close = { ...ticket, action: 'close', automation: { timed: { ...timed, totalQuantity: '0.009' } } };
  assert.deepEqual(editChanges(close, draft(close)), { ...timed, slippageBps: 20 });
  const levels = [{ targetUsdt: '1200', openPercent: '1', closePercent: '0.2' }];
  const ladder = { ...ticket, automation: { ...ticket.automation, ladder: { levels, maxOrderUsdt: '200', sizing: {} } } };
  assert.deepEqual(editChanges(ladder, draft(ladder)), { slippageBps: 20, levels, maxOrderUsdt: '200' });
});
test('维护预览必须与原规则、方向、修订和进度一致，确认时列明参数变动', () => {
  const preview = { ...rule, previewId: 'id', action: 'edit', ticket: { ...rule.ticket, quantity: '0.014' } };
  assert.match(previewMessage(rule, 'edit', preview, 'BTC'), /0.01 → 0.014/);
  for (const change of [{ id: 'other' }, { revision: 4 }, { completed: 3 }, { held: '1' },
    { ticket: { ...rule.ticket, longVenue: 'okx' } }]) {
    assert.throws(() => previewMessage(rule, 'edit', { ...preview, ...change }, 'BTC'), /不一致/);
  }
});
