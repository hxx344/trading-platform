import assert from 'node:assert/strict';
import { test } from 'node:test';
import { riskCommands } from '../src/crossex/risk-commands.ts';
import { DEFAULT_REBALANCE_CONFIG, PAIR_PRESETS } from '../../src/crossex/pair.ts';

const now = 200000;
const account = {
  uid: '31415', at: now, available: '50000', positions: { GATE: '12', BINANCE: '0', OKX: '0' },
  leverage: { GATE: '10', BINANCE: '20', OKX: '5' }, positionVersion: 'held',
};
function commands(state, write, confirm) {
  const serverNow = () => now;
  return riskCommands({
    state, account: state.account, serverNow, latest: { current: { state, serverNow } },
    perform: fn => fn(), tradeInvalid: () => false, tradeDialog: { confirm }, dialog: { confirm }, write,
  });
}

test('CX-RECOVERED 只有本次提交可清除调仓与杠杆草稿，旧号、取消和作用域失效均保留', async () => {
  for (const result of ['recovered', 'cancelled', undefined, 'submitted']) {
    const ops = [];
    const state = { account, revision: 17, bindingVersion: 'binding', leverageBlocked: null, market: { gate: {}, short: {} } };
    const vm = commands(state, async op => { ops.push(op); return result; }, async () => true);
    assert.equal(await vm.saveRebalanceConfig(DEFAULT_REBALANCE_CONFIG, PAIR_PRESETS[0]), result === 'submitted');
    assert.equal(await vm.leverage('OKX', '6'), result === 'submitted');
    assert.deepEqual(ops, ['rebalance-config', 'leverage']);
  }
});

test('CX-LEV-UNIT 单腿杠杆结清确认按合约原始单位展示 PEPE、1000PEPE 与股票实仓', async () => {
  for (const [venue, symbol, qty, unit] of [
    ['OKX', 'OKX_FUTURE_PEPE_USDT', '-12000', 'PEPE'],
    ['BINANCE', 'BINANCE_FUTURE_1000PEPE_USDT', '12', '1000PEPE'],
    ['GATE', 'GATE_FUTURE_EWY_USDT', '3.5', '股'],
    ['GATE', undefined, '12', '股'],
  ]) {
    const pendingLeverage = { venue, symbol, target: '15', requestId: 'settle', requestedAt: 1000 };
    const state = { revision: 17, bindingVersion: 'binding', leverageBlocked: null, pendingLeverage, account: {
      ...account, positionsBySymbol: { [symbol]: qty }, leverageBySymbol: { [symbol]: '10' },
    } };
    const writes = [];
    let question;
    const vm = commands(state, (...args) => writes.push(args), async text => { question = text; return true; });
    await vm.settleLeverage();
    assert.ok(question.includes('实仓 ' + qty + ' ' + unit + '，目标 15×'), question);
    assert.deepEqual(writes, [['settle-leverage', { pendingRequestId: 'settle', uid: account.uid,
      observed: '10', revision: 17, positionVersion: 'held' }]]);
  }
});
