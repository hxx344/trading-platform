import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isHarmlessSettledOrderEcho } from '../src/crossex/batch-push.ts';
import { historyRepairBatches } from '../src/crossex/history-repairs.ts';
import { checkKoruVeto } from '../src/crossex/koru-hedge-veto.ts';
import type { Book } from '../src/crossex/ledger.ts';
import { classifyOpenOrders, STALE_SETTLED_OPEN_WINDOW_MS } from '../src/crossex/rpi.ts';
import type { Job, Order } from '../src/crossex/types.ts';

const at = 1_750_000_000_000, uid = '1234', batch = '12345678-1234-1234-1234-123456789abc';
const settled: Order = {
  venue: 'BINANCE', symbol: 'BINANCE_FUTURE_MAGMA_USDT', side: 'BUY', qty: '5', price: '',
  tif: 'IOC', orderType: 'MARKET', text: 'cx-i-' + batch + '-0123456789abcdef', id: '71',
  reduceOnly: true, filled: '5', terminal: true, status: 'FILLED', at, fillTick: '0.0000100',
  average: '3.85494', executedAmount: '19.27474',
};
const fine = '3.854948';
function classify(open: Partial<Order>, order = settled, now = at) {
  return classifyOpenOrders([{ ...order, fillTick: undefined, ...open }], null, null,
    new Map([[order.id, { order, settledAt: at }]]), now);
}

test('已结原号滞留挂单仅容许同额可复算的均价差异，仍限制身份、方向和时间窗', () => {
  assert.equal(classify({ average: fine }), 'stale-settled');
  assert.equal(classify({ average: settled.average }, { ...settled, average: fine }), 'stale-settled');
  for (const patch of [
    { id: '72' }, { text: 'other' }, { symbol: 'BINANCE_FUTURE_OTHER_USDT' }, { reduceOnly: false },
    { at: at + 1 }, { qty: '6' }, { filled: '4' }, { status: 'CANCELLED' },
    { average: '3.85493' }, { executedAmount: undefined }, { executedAmount: '19.27475' }, { fillTick: '0.01' },
  ]) assert.equal(classify({ average: fine, ...patch }), 'foreign', JSON.stringify(patch));
  assert.equal(classify({ average: fine }, { ...settled, fillTick: undefined }), 'foreign');
  assert.equal(classify({ average: fine }, settled, at + STALE_SETTLED_OPEN_WINDOW_MS + 1), 'foreign');
});

test('回声同均价不能掩盖错误累计额，先到的较小累计量对应金额必须更小', () => {
  assert.equal(classify({ executedAmount: '10000' }), 'foreign');
  const partial = { terminal: false, status: 'PARTIALLY_FILLED', filled: '4', average: '3.85495' };
  assert.equal(classify({ ...partial, executedAmount: '15.4198' }), 'stale-settled');
  assert.equal(classify({ ...partial, executedAmount: '12' }), 'foreign');
  assert.equal(classify({ executedAmount: '10000' }, { ...settled, executedAmount: undefined }), 'foreign');
  assert.equal(classify({ ...partial, executedAmount: settled.executedAmount }), 'foreign');
  const cancelled = { ...settled, qty: '6', status: 'CANCELLED' };
  assert.equal(classify({ terminal: false, status: partial.status, average: fine }, cancelled), 'stale-settled');
  assert.equal(classify({ terminal: false, status: partial.status, average: fine, executedAmount: undefined }, cancelled), 'foreign');
  assert.equal(classify({ terminal: false, status: partial.status, executedAmount: '10000' }, cancelled), 'foreign');
});

function row(o: Order) {
  return { user_id: uid, order_id: o.id, text: o.text, symbol: o.symbol, side: o.side, qty: o.qty,
    price: o.price, reduce_only: String(o.reduceOnly), state: o.status, position_side: 'NONE',
    exchange_type: o.venue, business_type: 'FUTURE', type: o.orderType ?? 'LIMIT', time_in_force: o.tif,
    attribute: 'COMMON', executed_qty: o.filled, executed_avg_price: fine, executed_amount: o.executedAmount,
    update_time: String(at) };
}
test('已核首腿推送以同一原号及累计额复核，不因同价错额或迟到而保留排位', () => {
  const first: Order = { ...settled, orderType: undefined, price: '4', tif: 'POC', text: 'cx-m-' + batch };
  const raw = row(first);
  const harmless = (patch = {}, now = at) =>
    isHarmlessSettledOrderEcho({ ...raw, ...patch }, { lastOrders: [] } as unknown as Job, uid, now, first);
  assert.equal(harmless({ executed_amount: '19.2747400' }), true);
  assert.equal(harmless({ executed_avg_price: first.average, executed_amount: '10000' }), false);
  assert.equal(harmless({ executed_amount: undefined }), false);
  assert.equal(harmless({ user_id: '4321' }), false);
  assert.equal(harmless({}, at + 6000), false);
});

const repair: Order = { ...settled, orderType: undefined, price: '3', side: 'SELL', reduceOnly: false,
  symbol: 'BINANCE_FUTURE_KORU_USDT', tif: 'FOK', text: 'koru-bh-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' };
test('KORU 旧补齐历史仅按同批同额关联', () => {
  const gate: Order = { ...repair, id: '72', venue: 'GATE', symbol: 'GATE_FUTURE_KORU_USDT', side: 'BUY',
    price: '4', tif: 'POC', text: 'koru-m-' + batch };
  const match = (patch: Partial<Order>) => historyRepairBatches([gate, repair].map(order => ({ jobId: '1', order })),
    [gate, { ...repair, fillTick: undefined, ...patch }]);
  assert.equal(match({ average: fine })[repair.text], batch);
  assert.deepEqual(match({ executedAmount: '10000' }), {});
  assert.deepEqual(match({ average: fine, executedAmount: undefined }), {});
  assert.deepEqual(match({ status: 'CANCELLED' }), {});
});

test('KORU 无客户号的已结原号只用独立同额证明排除另一张拒单候选', () => {
  function disputed(patch: Record<string, unknown>) {
    let count = 0;
    const intent = { ...repair, text: 'koru-bh-bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee' };
    const book = {
      state: { binding: { uid }, inBatch: true, koruRefusals: [{ intent, at: at - 2 }],
        koruSettled: [{ id: repair.id, text: repair.text, sentAt: at - 1, trades: {} }] },
      currentMakerExecution: () => repair, hedgeDisputed: () => false, disputeKoruRefusal: () => { count++; },
    } as unknown as Book;
    checkKoruVeto(book, { ...row(repair), text: undefined, ...patch }, false, at);
    return count;
  }
  assert.equal(disputed({}), 0);
  assert.equal(disputed({ executed_amount: undefined }), 1);
  assert.equal(disputed({ executed_avg_price: repair.average, executed_amount: '10000' }), 1);
  assert.equal(disputed({ update_time: String(at + 1) }), 1);
});
