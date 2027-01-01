import assert from 'node:assert/strict';
import { test } from 'node:test';
import { emptyEvidence, flat, type FillSample, type Ledger } from '../src/crossex/ledger.ts';
import { coveredByOrder, verifySettledReports } from '../src/crossex/maker-state.ts';
import { legacyKoruPair } from '../src/crossex/pair.ts';
import { portfolioClient } from '../src/crossex/portfolio-account.ts';
import type { PrivatePush } from '../src/crossex/private-stream.ts';
import type { CrossExClient, Order } from '../src/crossex/types.ts';

const at = Date.now() - 100, batch = '00000000-0000-0000-0000-000000000001';
const order: Order = {
  at, id: '121', text: 'koru-i-' + batch + '-1111111111111111', qty: '5', filled: '5',
  venue: 'BINANCE', symbol: 'BINANCE_FUTURE_KORU_USDT', side: 'SELL', price: '', orderType: 'MARKET',
  tif: 'IOC', reduceOnly: false, terminal: true, status: 'FILLED',
  fillTick: '0.00001', average: '3.85494', executedAmount: '19.27474',
};
function fill(id: string, filled: string, tradePrice: string) {
  return { tradeId: id, orderId: order.id, at, filled, tradePrice };
}
const trades = { 'trade-1': fill('1', '1', '3.85494'), 'trade-2': fill('2', '4', '3.85495') };

test('CX-MAKER-PRECISION 快速对冲按委托独立累计额、原合约精度和逐笔核实，缺证不外推', () => {
  const check = (o: Partial<Order> = {}, rows = trades) => coveredByOrder({ ...order, ...o }, rows, at, undefined);
  assert.equal(check(), true);
  assert.equal(check({ average: '3.854948' }), true);
  for (const bad of [{ fillTick: undefined }, { fillTick: '0.000001' }, { fillTick: '0.00002' },
    { executedAmount: undefined }, { executedAmount: '19.274740001' }, { average: '3.85495' },
    { id: 'foreign' }, { side: 'BUY' }, { reduceOnly: true }] as Partial<Order>[]) assert.equal(check(bad), false);
  assert.equal(check({ average: '3.854948', executedAmount: '19.274740001' }), false);
  assert.equal(check({}, { ...trades, 'trade-1': fill('1', '1', '3.85493') }), false);
  assert.equal(check({}, { ...trades, 'trade-2': fill('2', '4.1', '3.85495') }), false);
});

test('CX-MAKER-PREFIX 同毫秒只按整笔数量核分段截短，不用到达顺序或价格猜归属', () => {
  const maker: Order = { ...order, venue: 'GATE', side: 'BUY', symbol: 'GATE_FUTURE_KORU_USDT', price: '3.86',
    orderType: undefined, tif: 'POC', text: 'koru-m-' + batch, qty: '15', filled: '15',
    average: '3.85494', executedAmount: '57.82414' };
  const row = fill('3', '10', '3.85494');
  const sample = { id: maker.id, status: 'PARTIALLY_FILLED', first: at, last: at,
    average: order.average, executedAmount: order.executedAmount };
  const check = (override: Partial<FillSample> = {}, qty = '5') =>
    coveredByOrder(maker, { 'trade-3': row, ...trades }, at, new Map([[qty, { ...sample, ...override }]]));
  assert.equal(check(), true);
  assert.equal(check({ executedAmount: '19.27475' }), false);
  assert.equal(check({ executedAmount: undefined }), false);
  assert.equal(check({ status: undefined }), false);
  assert.equal(check({ id: 'foreign' }), false);
  assert.equal(check({ first: at - 1 }), false);
  assert.equal(check({}, '6'), false);
  const tied = { 'trade-1': fill('1', '5', '3.85494'), 'trade-2': fill('2', '5', '3.85495') };
  assert.equal(coveredByOrder({ ...maker, qty: '10', filled: '10', executedAmount: '38.54945' },
    tied, at, new Map([['5', { ...sample, executedAmount: '19.2747' }]])), false);
  assert.equal(coveredByOrder({ ...order, average: '3.854948' }, trades, at,
    new Map([['5', { ...sample, status: 'FILLED' }]])), true);
  assert.equal(coveredByOrder({ ...order, average: '3.854948' }, trades, at, new Map([['5', sample]])), false);
  assert.equal(coveredByOrder({ ...order, average: '3.854948', executedAmount: undefined }, trades, at,
    new Map([['5', { ...sample, status: 'FILLED', average: '3.854948', executedAmount: '19.27475' }]])), false);
});

test('CX-MAKER-ECHO 重连原号复核允许同号同量同额的独立精度，等均价的错额也须拒绝', async () => {
  function check(update: Partial<Order>) {
    const api = { lookup: async () => ({ ...order, ...update }) } as unknown as CrossExClient;
    return verifySettledReports(api, [order], false);
  }
  await check({ average: '3.854948' });
  for (const bad of [{ executedAmount: '19.27474001' }, { average: '3.85495' }, { id: '122' },
    { average: '3.854948', executedAmount: undefined }, { average: '3.854948', side: 'BUY' }] as Partial<Order>[]) {
    await assert.rejects(check(bad), /原单与已核实的成交不符/);
  }
});

test('CX-MAKER-PEER 仅可证实的同户他组回声允许不同均价精度，身份或累计额不符必须保留', async () => {
  const self: Ledger = { ...emptyEvidence(), binding: { uid: '17', fingerprint: 'fake' }, bindingVersion: 'f',
    owned: flat(), pendingAt: null, activePair: legacyKoruPair('OKX'), job: null, leverage: null, notice: null, inBatch: false };
  const peer: Ledger = { ...self, activePair: legacyKoruPair('BINANCE'), job: {
    id: 'other', status: 'running', message: '', nextAt: null, createdAt: at - 10, validUntil: at + 60_000,
    updatedAt: at, done: '5', batches: 1, pending: null, lastOrders: [order],
    plan: { mode: 'maker', action: 'open', short: 'BINANCE', qty: '10', slice: '5', spreadBps: '0', slippageBps: '10',
      intervalSec: 5, gateLeverage: '10', shortLeverage: '10', feeBps: '5', capital: '5000', dividend: '0' },
  } };
  let push!: PrivatePush;
  const api = portfolioClient({ openMaker(notify: PrivatePush) { push = notify; return Promise.resolve({}); } } as unknown as CrossExClient,
    { self: () => self, peers: () => [peer], availableDebit: () => '0', observe() {} });
  const kept: unknown[] = [];
  await api.openMaker!((_, row) => kept.push(row), () => {});
  const row = { user_id: '17', order_id: order.id, text: order.text, exchange_type: order.venue, type: 'MARKET',
    symbol: order.symbol, side: order.side, position_side: 'NONE', attribute: 'COMMON', business_type: 'FUTURE',
    time_in_force: 'IOC', reduce_only: 'false', state: 'FILLED', qty: '5', price: '', update_time: String(at),
    executed_qty: '5', executed_amount: order.executedAmount, executed_avg_price: '3.854948' };
  push('order', row, at);
  assert.equal(kept.length, 0);
  for (const patch of [{ executed_avg_price: order.average, executed_amount: '19.27475' }, { order_id: '122' },
    { executed_amount: undefined }, { executed_avg_price: '3.85495' }, { user_id: '18' }]) {
    const bad = { ...row, ...patch };
    push('order', bad, at);
    assert.equal(kept.at(-1), bad);
  }
});
