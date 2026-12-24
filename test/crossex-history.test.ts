import assert from 'node:assert/strict';
import test from 'node:test';
import { analyzeCrossExHistory, combineFeeSummaries, historyRowKey } from '../src/crossex/history.ts';
import { historyRepairBatches } from '../src/crossex/history-repairs.ts';
import type { Order, Trade, Venue } from '../src/crossex/types.ts';

const T0 = 1_797_512_500_000;

function makeOrder(patch: Partial<Order> & { id: string; venue: Venue; side: 'BUY' | 'SELL' }): Order {
  return {
    qty: '10',
    price: '10',
    reduceOnly: false,
    text: 'cx-' + patch.id,
    status: 'FILLED',
    terminal: true,
    filled: patch.qty ?? '10',
    average: patch.price ?? '10',
    at: T0,
    ...patch,
  };
}

function makeTrade(patch: Partial<Trade> & { id: string; venue: Venue; side: 'BUY' | 'SELL' }): Trade {
  return {
    qty: '10',
    price: '10',
    at: T0,
    ...patch,
  };
}

function rpiBatch() {
  const batch = '01501893-0123-4abc-8020-fedcba987654';
  const gate = makeOrder({
    id: 'maker', tif: 'RPI', text: 'koru-r-' + batch, venue: 'GATE', side: 'BUY',
    qty: '12', filled: '10', status: 'CANCELLED', fee: '-0.01', feeCoin: 'USDT', at: T0 + 3000,
  });
  const first = makeOrder({
    id: 'ioc-1', tif: 'IOC', text: 'koru-i-' + batch + '-0123456789abcdef', venue: 'BINANCE', side: 'SELL',
    qty: '4', average: '10.05', fee: '0.02', feeCoin: 'USDT', at: T0 + 100,
  });
  const second = makeOrder({
    id: 'ioc-2', tif: 'IOC', text: 'koru-i-' + batch + '-fedcba9876543210', venue: 'BINANCE', side: 'SELL',
    qty: '6', average: '10.1', fee: '0.03', feeCoin: 'USDT', at: T0 + 3100,
  });
  return { gate, first, second };
}

test('同一任务的 Gate Maker 与对侧独立原号补齐按完整批次计算，保留原号和实际成本', () => {
  const gate = makeOrder({ id: 'gate', venue: 'GATE', side: 'BUY', qty: '200', price: '6.233',
    tif: 'POC', text: 'koru-m-11111111-2222-4333-8444-555555555555', fee: '0.174524', feeCoin: 'USDT' });
  const repair = makeOrder({ id: 'repair', venue: 'BINANCE', side: 'SELL', qty: '200', price: '6.228',
    text: 'koru-bh-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', at: T0 + 2000, fee: '0.21798', feeCoin: 'USDT' });
  const orders = [repair, gate];
  const fills = orders.map(o => makeTrade({ id: 'trade-' + o.id, orderId: o.id, text: o.text, at: o.at,
    venue: o.venue, side: o.side, qty: o.filled, price: o.average!, fee: o.fee, feeCoin: o.feeCoin }));
  const ledger = (rows: Order[]) => rows.map(order => ({ jobId: 'same-job', order }));
  const executions = ledger([gate, repair]);
  assert.equal(analyzeCrossExHistory(orders, fills).pairs.length, 0);
  const repairBatches = historyRepairBatches(executions, orders);
  const result = analyzeCrossExHistory(orders, fills, { repairBatches, ordersTruncated: true });
  const [pair] = result.pairs;
  assert.deepEqual([result.pairs.length, result.unmatched.length, pair.at, pair.qty, pair.action, pair.mode, pair.fokRepair],
    [1, 0, repair.at, '200', 'open', 'maker', 'full']);
  assert.deepEqual([pair.short.text, pair.spreadLoss, pair.fee.byCoin.USDT, pair.totalCostUsdt],
    [repair.text, '1', '0.392504', '1.392504']);
  assert.equal(result.summary.unmatchedFees.byCoin.USDT, undefined);
  assert.equal(analyzeCrossExHistory(orders, fills, { repairBatches, openOrders: [gate] }).pairs.length, 0);
  const unrelated = { ...gate, symbol: 'GATE_FUTURE_EWY_USDT', text: 'other', terminal: false, filled: '0' };
  assert.equal(analyzeCrossExHistory(orders, fills, { repairBatches, openOrders: [unrelated] }).pairs.length, 1);
  const external = makeTrade({ id: '44', venue: 'GATE', symbol: unrelated.symbol, side: 'BUY', fee: '0.03', feeCoin: 'USDT' });
  const withExternal = analyzeCrossExHistory(orders, [external], { repairBatches });
  assert.equal(withExternal.unmatched.length, 1);
  assert.equal(withExternal.summary.allFees.byCoin.USDT, '0.422504');
  assert.equal(analyzeCrossExHistory(orders, [...fills, { ...fills[0], id: 'extra' }], { repairBatches }).pairs.length, 0);
  for (const row of orders) {
    const live = { ...row, id: 'other', terminal: false };
    assert.equal(analyzeCrossExHistory(orders, fills, { repairBatches, openOrders: [live] }).pairs.length, 0);
  }
  for (const change of [
    { orderId: 'other' }, { orderId: gate.id }, { orderId: undefined, side: 'BUY' as const },
    { price: '2' }, { price: '2', orderId: undefined }, { price: '2', text: undefined },
  ]) {
    const conflict = analyzeCrossExHistory(orders, [{ ...fills[0], ...change }, fills[1]], { repairBatches });
    assert.equal(conflict.pairs.length, 0, JSON.stringify(change));
    assert.equal(conflict.unmatched.length, 2);
    assert.equal(conflict.summary.allFees.complete, false);
    assert.equal(conflict.summary.allFees.byCoin.USDT, '0.392504');
  }
  const highBuy = analyzeCrossExHistory(orders, [fills[0], { ...fills[1], price: '6.24' }], { repairBatches });
  assert.equal(highBuy.pairs.length, 0);
  const oldHedge = rpiBatch().first;
  const afterCut = historyRepairBatches(ledger([oldHedge, gate, repair]), orders);
  assert.equal(analyzeCrossExHistory(orders, fills, { repairBatches: afterCut }).pairs.length, 1);

  const undo = makeOrder({ id: 'undo', venue: 'GATE', side: 'SELL', reduceOnly: true, qty: '200',
    text: 'koru-br-aaaaaaaa-bbbb-4ccc-8ddd-ffffffffffff' });
  for (const rows of [
    [], [repair], [gate], [repair, gate], [gate, undo, repair], [gate, { ...gate, text: gate.text.slice(0, -1) + '0' }, repair],
  ]) assert.deepEqual(historyRepairBatches(ledger(rows), [...orders, ...rows.filter(o => !orders.includes(o))]), {});
  assert.deepEqual(historyRepairBatches([executions[0], { jobId: 'next-job', order: repair }], orders), {});
  for (const rows of [[gate], [repair], [gate, repair, { ...repair, id: 'dupe' }]]) {
    assert.deepEqual(historyRepairBatches(executions, rows), {});
  }
  for (const change of [
    { terminal: false }, { id: 'other' }, { symbol: 'BINANCE_FUTURE_BTC_USDT' }, { venue: 'OKX' },
    { side: 'BUY' }, { filled: '199.9' }, { reduceOnly: true }, { tif: 'IOC' }, { average: '6.23' },
  ] as Partial<Order>[]) {
    assert.deepEqual(historyRepairBatches(executions, [gate, { ...repair, ...change }]), {}, JSON.stringify(change));
  }
});

test('无订单号的同名逐笔按合约归属，其他合约的多单回退不吞手续费', () => {
  const shared = { venue: 'GATE', side: 'BUY', text: 'web', feeCoin: 'USDT' } as const;
  const a = makeOrder({ ...shared, id: '1', fee: '0.01' });
  const b = makeOrder({ ...shared, id: '2', fee: '0.01' });
  const koru = makeTrade({ ...shared, id: '44', fee: '0.01' });
  const ewy = makeTrade({ ...shared, id: '44', symbol: 'GATE_FUTURE_EWY_USDT', fee: '0.03' });
  for (const fills of [[koru, ewy], [ewy, koru]]) {
    for (const orders of [[a, b], [a]]) {
      const result = analyzeCrossExHistory(orders, fills);
      assert.equal(result.unmatched.length, orders.length + 1);
      assert.equal(result.unmatched.find(l => l.symbol === ewy.symbol)?.fee.byCoin.USDT, '0.03');
      assert.equal(result.summary.allFees.byCoin.USDT, orders.length === 2 ? '0.05' : '0.04');
      assert.equal(result.summary.allFees.complete, true);
    }
    const scoped = analyzeCrossExHistory([{ ...a, fee: undefined }, { ...b, symbol: ewy.symbol, fee: undefined }], fills);
    assert.equal(scoped.orderFees.get(historyRowKey(a))?.byCoin.USDT, '0.01');
    assert.equal(scoped.orderFees.get(historyRowKey({ ...b, symbol: ewy.symbol }))?.byCoin.USDT, '0.03');
    assert.equal(scoped.summary.allFees.complete, true);
  }
});

test('同场所不同合约的同号匿名成交不互相覆盖，挂单只影响本合约', () => {
  const koru = makeTrade({ id: '44', venue: 'GATE', side: 'BUY', fee: '0.01', feeCoin: 'USDT' });
  const ewy = { ...koru, symbol: 'GATE_FUTURE_EWY_USDT', fee: '0.03' };
  const open = makeOrder({ id: '42', venue: 'GATE', side: 'BUY', terminal: false });
  for (const patch of [{}, { text: 'other' }]) {
    for (const rows of [[koru, ewy], [ewy, koru]]) {
      const result = analyzeCrossExHistory([], rows.map(row => ({ ...row, ...patch })));
      assert.equal(result.unmatched.length, 2);
      assert.equal(result.summary.allFees.byCoin.USDT, '0.04');
    }
  }
  for (const patch of [{}, { orderId: open.id }, { text: open.text }]) {
    const result = analyzeCrossExHistory([], [{ ...ewy, ...patch }], { openOrders: [open] });
    assert.notEqual(result.unmatched[0].reason, 'non-terminal');
    assert.equal(result.summary.allFees.complete, true);
    assert.equal(analyzeCrossExHistory([], [{ ...koru, ...patch }], { openOrders: [open] }).unmatched[0].reason, 'non-terminal');
  }
});

test('委托缺页、只到一张及两张到齐时，跨合约同号逐笔各自聚合，换序或重读不影响归属', () => {
  const gate = makeOrder({ id: '42', venue: 'GATE', side: 'BUY', qty: '5', price: '11.2' });
  const a = makeTrade({ id: '90', orderId: '42', venue: 'GATE', side: 'BUY', qty: '2', price: '10', fee: '0.01', feeCoin: 'USDT' });
  const b = { ...a, id: '91', qty: '3', price: '12', fee: '-0.003' };
  for (const venue of ['GATE', 'BINANCE'] as const) {
    const symbol = venue === 'GATE' ? 'GATE_FUTURE_EWY_USDT' : 'BINANCE_FUTURE_KORU_USDT';
    const other = makeOrder({ id: '42', venue, symbol, side: 'SELL', qty: '7', price: '30' });
    const c = makeTrade({ id: '90', orderId: '42', venue, symbol, side: 'SELL', qty: '7', price: '30', fee: '0.2', feeCoin: 'GT' });
    for (const orders of [[], [gate], [other], [other, gate], [gate, other, gate]]) {
      for (const trades of [[a, c, b, c], [c, b, a, a]]) {
        const result = analyzeCrossExHistory(orders, trades, { ordersTruncated: orders.length < 2 });
        assert.equal(result.pairs.length, 0);
        assert.equal(result.unmatched.length, 2);
        assert.equal(new Set(result.unmatched.map(row => row.key)).size, 2);
        const legs = result.unmatched.toSorted((l, r) => Number(l.qty) - Number(r.qty));
        assert.deepEqual(legs.map(l => [l.orderId, l.venue, l.symbol, l.side, l.qty, l.vwap, l.fillCount, l.fee.byCoin]), [
          ['42', 'GATE', undefined, 'BUY', '5', '11.2', 2, { USDT: '0.007' }],
          ['42', venue, symbol, 'SELL', '7', '30', 1, { GT: '0.2' }],
        ]);
        assert.deepEqual(result.summary.unmatchedFees.byCoin, { USDT: '0.007', GT: '0.2' });
        for (const order of orders) assert.deepEqual(result.orderFees.get(historyRowKey(order))?.byCoin,
          order === gate ? { USDT: '0.007' } : { GT: '0.2' });
      }
    }
  }
});

test('同合约同号的任务原号冲突禁止配对，另一场所相同订单号仍独立', () => {
  const gate = makeOrder({ id: '42', venue: 'GATE', side: 'BUY', text: 'koru-11111111-2222-4333-8444-555555555555' });
  const short = makeOrder({ id: '42', venue: 'BINANCE', side: 'SELL', text: 'koru-11111111-2222-4333-8444-555555555556' });
  const fill = makeTrade({ id: '90', orderId: '42', venue: 'GATE', side: 'BUY', text: gate.text });
  assert.equal(analyzeCrossExHistory([gate, short], [fill]).pairs.length, 1);
  for (const orders of [[gate, short], [short, gate]]) {
    const result = analyzeCrossExHistory(orders, [{ ...fill, text: short.text }]);
    assert.equal(result.pairs.length, 0);
    assert.equal(result.unmatched.find(l => l.venue === 'GATE')?.reason, 'inconsistent');
    assert.equal(result.unmatched.find(l => l.venue === 'BINANCE')?.reason, 'unpaired');
  }
});

test('不同合约订单号或逐笔编号相同时独立计费，原始展示编号不被改写', () => {
  for (const sameOrderId of [true, false]) {
    const gate = makeOrder({ id: '1', venue: 'GATE', side: 'BUY', qty: '200', tif: 'POC',
      text: 'koru-m-11111111-2222-4333-8444-555555555555' });
    const repair = makeOrder({ id: sameOrderId ? '1' : '2', venue: 'BINANCE', side: 'SELL', qty: '200',
      price: '10', average: '10.02', text: 'koru-bh-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' });
    const orders = [gate, repair];
    const fills = orders.map(o => makeTrade({ id: '99', orderId: o.id, venue: o.venue, side: o.side, qty: o.qty,
      price: o.average!, fee: '0.01', feeCoin: 'USDT' }));
    const repairBatches = historyRepairBatches(orders.map(order => ({ jobId: 'job', order })), orders);
    const result = analyzeCrossExHistory(orders, [...fills, fills[1]], { repairBatches });
    assert.deepEqual([result.summary.pairedQty, result.summary.totalCostUsdt, result.summary.allFees.byCoin.USDT],
      ['200', '-3.98', '0.02']);
    const [pair] = result.pairs;
    assert.deepEqual([pair.gate.orderId, pair.short.orderId], [gate.id, repair.id]);
    assert.notEqual(pair.gate.key, pair.short.key);
    assert.equal(result.orderFees.size, 2);
  }
});

test('补齐兼容 IOC 先结清、分片 FOK 和对侧只减平仓，不跨批拼接或借用残量', () => {
  const { gate, first, second } = rpiBatch();
  const repair = { ...second, tif: 'FOK' as const, text: 'koru-bh-11111111-1111-4111-8111-111111111111' };
  const close = makeOrder({ id: 'close', venue: 'GATE', side: 'SELL', reduceOnly: true,
    text: 'koru-f-22222222-2222-4222-8222-222222222222', at: T0 + 10000 });
  const reduce = makeOrder({ id: 'reduce', venue: 'OKX', side: 'BUY', reduceOnly: true, tif: 'FOK',
    text: 'koru-br-33333333-3333-4333-8333-333333333333', at: T0 + 120000 });
  const rows = [first, gate, { ...repair, id: 'reject', text: repair.text.slice(0, -1) + '2', filled: '0' },
    repair, close, reduce];
  const analyze = (local: Order[], remote: Order[] = local) => analyzeCrossExHistory(remote, [], {
    repairBatches: historyRepairBatches(local.map(order => ({ jobId: order.reduceOnly ? 'close' : 'open', order })), remote),
  });
  const result = analyze(rows);
  assert.deepEqual(result.pairs.map(p => [p.action, p.qty, p.fokRepair]), [['close', '10', undefined], ['open', '10', 'partial']]);
  assert.equal(result.pairs[1].totalCostUsdt, '-0.76');
  assert.equal(result.unmatched.length, 0);
  const market = { ...first, orderType: 'MARKET' as const, price: '' };
  const mixed = [market, gate, repair];
  const repairBatches = historyRepairBatches(mixed.map(order => ({ jobId: 'mixed', order })), mixed);
  const marketFill = makeTrade({ id: '11', venue: 'BINANCE', side: 'SELL', orderId: market.id, qty: '4', price: '9.98' });
  assert.equal(analyzeCrossExHistory(mixed, [marketFill], { repairBatches }).pairs[0]?.hedgeOrderType, 'MARKET');
  assert.equal(analyze([first, gate, repair], [gate, repair]).pairs.length, 0);
  assert.equal(analyze([first, gate, { ...repair, filled: '7', qty: '7' }]).pairs.length, 0);
  assert.equal(analyze([gate, { ...repair, filled: '10', qty: '10', text: repair.text.replace('-bh-', '-br-') }]).pairs.length, 0);
  const slice = { ...repair, filled: '3', qty: '3' };
  assert.equal(analyze([first, gate, slice, { ...slice, id: 'last', text: slice.text.slice(0, -1) + '3' }]).pairs.length, 1);
});

test('POC 按同批多笔 IOC 汇总，模式、原号、回报或终态缺失不与附近双 FOK 猜配', () => {
  const { gate, first, second } = rpiBatch();
  const maker: Order = { ...gate, tif: 'POC', text: gate.text.replace('koru-r-', 'koru-m-') };
  const [pair] = analyzeCrossExHistory([maker, first, second], []).pairs;
  assert.deepEqual([pair.mode, pair.qty, pair.shortPrice, pair.totalCostUsdt], ['maker', '10', '10.08', '-0.76']);
  const short = makeOrder({ id: 'fok', venue: 'BINANCE', side: 'SELL', tif: 'FOK' });
  const fok = [
    makeOrder({ id: 'g', venue: 'GATE', side: 'BUY', text: 'koru-f1501893-0123-4abc-8020-fedcba987654' }),
    { ...short, text: 'koru-f1501893-0123-4abc-8020-fedcba987655' },
  ];
  assert.deepEqual(analyzeCrossExHistory([maker, first, second, ...fok], []).pairs.map(p => p.mode), ['maker', 'fok']);
  for (const patch of [{ text: gate.text }, { text: '' }, { text: '', tif: undefined }, { tif: 'RPI' }, { tif: undefined },
    { tif: 'FOK' }, { status: 'PARTIALLY_FILLED', terminal: false }] as Partial<Order>[]) {
    const result = analyzeCrossExHistory([{ ...maker, ...patch }, first, second, short], []);
    assert.equal(result.pairs.length, 0, JSON.stringify(patch));
  }
  const orphan = makeTrade({ id: 'only', text: maker.text, orderId: maker.id, venue: 'GATE', side: 'BUY' });
  assert.equal(analyzeCrossExHistory([short], [orphan]).pairs.length, 0);
  assert.equal(analyzeCrossExHistory([maker, gate, first, second].map((o, i) => ({ ...o, id: String(i) })), []).pairs.length, 0);
});

test('切回 FOK 后，关联了交易所订单号的无原号挂单或截断记录也不能计入配对成本', () => {
  const gate = makeOrder({ id: '23', venue: 'GATE', side: 'BUY', text: '' });
  const short = makeOrder({ id: '24', venue: 'BINANCE', side: 'SELL', price: '10.5', at: T0 + 100,
    text: 'koru-f1501893-0123-4abc-8020-fedcba987655' });
  const trade = makeTrade({ id: '123', orderId: gate.id, venue: 'GATE', side: 'BUY', role: 'MAKER' });
  for (const truncated of [false, true]) {
    const result = analyzeCrossExHistory([gate, short], [truncated ? { ...trade, role: 'TAKER' } : trade],
      { makerJob: false, ordersTruncated: truncated });
    assert.equal(result.pairs.length, 0);
    assert.equal(result.summary.unmatchedCount, 2);
    assert.equal(result.summary.pairedQty, '0');
  }
  const known = { ...gate, text: 'koru-f1501893-0123-4abc-8020-fedcba987654' };
  assert.equal(analyzeCrossExHistory([known, short], [], { ordersTruncated: true }).pairs[0]?.mode, 'fok');
});

test('RPI 撤余后按已成数量汇总同批多张 IOC，逐笔去重、缺行回退委托，返佣与价差只计一次', () => {
  const { gate, first, second } = rpiBatch();
  const fills = [
    makeTrade({ id: 'g1', orderId: gate.id, venue: 'GATE', side: 'BUY', qty: '4', fee: '-0.004', feeCoin: 'USDT' }),
    makeTrade({ id: 'g2', orderId: gate.id, venue: 'GATE', side: 'BUY', qty: '6', fee: '-0.006', feeCoin: 'USDT', at: T0 + 3000 }),
    makeTrade({ id: 's1', orderId: first.id, venue: 'BINANCE', side: 'SELL', qty: '3', price: '10.06', fee: '0.015', feeCoin: 'USDT', at: T0 + 90 }),
    makeTrade({ id: 's2', orderId: first.id, venue: 'BINANCE', side: 'SELL', qty: '1', price: '10.02', fee: '0.005', feeCoin: 'USDT', at: T0 + 100 }),
    makeTrade({ id: 's3', orderId: second.id, venue: 'BINANCE', side: 'SELL', qty: '2', price: '10.11', fee: '0.01', feeCoin: 'USDT', at: T0 + 3100 }),
  ];
  const { pairs, summary, orderFees } = analyzeCrossExHistory(
    [second, gate, first, first], [fills[0], ...fills], { tradesTruncated: true },
  );
  assert.equal(summary.pairedCount, 1);
  assert.equal(summary.unmatchedCount, 0);
  const [pair] = pairs;
  assert.deepEqual([pair.mode, pair.action, pair.shortVenue, pair.qty], ['rpi', 'open', 'BINANCE', '10']);
  assert.equal(pair.short.orderId, undefined);
  assert.deepEqual([pair.gatePrice, pair.shortPrice, pair.buyNotional, pair.sellNotional], ['10', '10.08', '100', '100.8']);
  assert.deepEqual([pair.gate.fillCount, pair.short.fillCount], [2, 3]);
  assert.deepEqual([pair.spreadLoss, pair.spreadBps, pair.totalCostUsdt], ['-0.8', '80', '-0.76']);
  assert.deepEqual(orderFees.get(historyRowKey(second))?.byCoin, { USDT: '0.03' });
  assert.deepEqual(summary.allFees.byCoin, { USDT: '0.04' });
  assert.deepEqual([summary.pairedQty, summary.weightedSpreadBps, summary.totalCostUsdt], ['10', '80', '-0.76']);
});

test('RPI 平仓按已核实的 OKX 买入与 Gate 卖出计价，一张 IOC 缺费时保留价差、合计成本留空', () => {
  const { gate, first, second } = rpiBatch();
  const orders: Order[] = [
    { ...gate, side: 'SELL', price: '9.9', average: '9.9', reduceOnly: true },
    { ...first, venue: 'OKX', side: 'BUY', price: '9.7', average: '9.7', reduceOnly: true },
    { ...second, venue: 'OKX', side: 'BUY', price: '10.2', average: '10.2', reduceOnly: true, fee: undefined },
  ];
  const { pairs, summary } = analyzeCrossExHistory(orders, []);
  assert.equal(pairs.length, 1);
  assert.deepEqual([pairs[0].mode, pairs[0].action, pairs[0].shortVenue], ['rpi', 'close', 'OKX']);
  assert.deepEqual([pairs[0].buyNotional, pairs[0].sellNotional, pairs[0].spreadBps], ['100', '99', '-100']);
  assert.equal(summary.totalSpreadLoss, '1');
  assert.equal(summary.costUnavailableReason, 'missing-fee');
  assert.equal(summary.totalCostUsdt, null);
  assert.equal(pairs[0].totalCostUsdt, null);
});

test('截断、缺腿、仅逐笔和活动 RPI 都不推断配对，也不借用时间相邻的等股双 FOK', () => {
  const { gate, first, second } = rpiBatch();
  const fokGate = makeOrder({ id: 'fok-g', tif: 'FOK', venue: 'GATE', side: 'BUY', at: gate.at, fee: '0.1', feeCoin: 'USDT' });
  const fokShort = makeOrder({ id: 'fok-s', tif: 'FOK', venue: 'BINANCE', side: 'SELL', at: gate.at, fee: '0.2', feeCoin: 'USDT' });
  const partial = analyzeCrossExHistory([gate, first, fokGate, fokShort], [], { ordersTruncated: true });
  assert.equal(partial.pairs.length, 1);
  assert.deepEqual([partial.pairs[0].gate.orderId, partial.pairs[0].short.orderId], [fokGate.id, fokShort.id]);
  assert.deepEqual(partial.summary.pairedFees.byCoin, { USDT: '0.3' });
  assert.deepEqual(partial.summary.unmatchedFees.byCoin, { USDT: '0.01' });
  assert.equal(partial.summary.unmatchedCount, 2);
  const orphan = makeTrade({
    id: 'ioc-only-trade', orderId: second.id, text: second.text, venue: 'BINANCE', side: 'SELL', qty: '6', price: '10.1',
  });
  const missing = analyzeCrossExHistory([gate, first], [orphan], { ordersTruncated: true });
  assert.equal(missing.pairs.length, 0);
  assert.equal(missing.summary.unmatchedCount, 3);
  assert.equal(missing.summary.totalSpreadLoss, null);
  const anonymousMaker = makeTrade({ id: 'anon', orderId: '100', venue: 'GATE', side: 'BUY', role: 'MAKER', at: gate.at });
  assert.equal(analyzeCrossExHistory([fokShort], [anonymousMaker], { ordersTruncated: true }).pairs.length, 0);
  const anonymousIoc = makeTrade({ id: 'anon-ioc', orderId: '200', venue: 'OKX', side: 'SELL', at: gate.at });
  assert.equal(analyzeCrossExHistory([fokGate, gate], [anonymousIoc]).pairs.length, 0);
  const live = { ...gate, terminal: false, status: 'PARTIALLY_FILLED' };
  assert.equal(analyzeCrossExHistory([fokGate], [anonymousIoc], { openOrders: [live] }).pairs.length, 0);
  assert.equal(analyzeCrossExHistory([fokGate], [anonymousIoc], { makerJob: true }).pairs.length, 0);
  for (const row of [live, gate]) {
    const result = analyzeCrossExHistory([row, first, second], [], { openOrders: [live] });
    assert.equal(result.pairs.length, 0);
    assert.equal(result.summary.unmatchedCount, 3);
  }
});

test('RPI 同批校验原号、唯一 IOC 编号、委托类型、方向、只减、空腿场所和累计股数', () => {
  const { gate, first, second } = rpiBatch();
  const bad: Partial<Order>[] = [
    { text: second.text.replace('01501893', '11501893') }, { text: first.text }, { text: second.text.slice(0, -1) },
    { tif: 'FOK' }, { side: 'BUY' }, { reduceOnly: true }, { venue: 'OKX' }, { filled: '5.999999999999999999' },
    { terminal: false, status: 'PARTIALLY_FILLED' },
  ];
  for (const patch of bad) {
    const result = analyzeCrossExHistory([gate, first, { ...second, ...patch }], []);
    assert.equal(result.pairs.length, 0, JSON.stringify(patch));
    assert.equal(result.summary.unmatchedCount, 3);
    assert.equal(result.summary.totalCostUsdt, null);
  }
  const wrongText = makeTrade({
    id: 'wrong-text', orderId: first.id, text: second.text, venue: 'BINANCE', side: 'SELL', qty: '4', price: '10.05',
  });
  const mismatch = analyzeCrossExHistory([gate, first, second], [wrongText]);
  assert.equal(mismatch.pairs.length, 0);
  assert.equal(mismatch.unmatched.find(u => u.orderId === first.id)?.reason, 'inconsistent');
});

test('单单多笔拆分成交按委托聚合 VWAP 与精确净手续费（含 Maker 负返佣），计算开平仓差价损失与合计执行成本', () => {
  const orders: Order[] = [
    // Batch 1 (open): Buy 10 Gate (split into 4 @ 10.00 + 6 @ 10.05 => notional 100.3, vwap 10.03),
    // Sell 10 Binance @ 10.01 (notional 100.1) => spreadLoss = +0.2 USDT, spreadBps = -19.94017946
    makeOrder({ id: '1', venue: 'GATE', side: 'BUY', qty: '10', filled: '10', price: '10.1', average: '10.03', at: T0 + 200 }),
    makeOrder({ id: '2', venue: 'BINANCE', side: 'SELL', qty: '10', filled: '10', price: '10.0', average: '10.01', at: T0 + 1200 }),
    // Batch 2 (close): Sell 10 Gate @ 10.10 (notional 101.0), Buy 10 OKX @ 10.04 (notional 100.4)
    // => spreadLoss = -0.6 USDT (gain), spreadBps = +59.76095618
    makeOrder({ id: '3', venue: 'GATE', side: 'SELL', reduceOnly: true, qty: '10', filled: '10', price: '10.05', average: '10.10', at: T0 + 60_000 }),
    makeOrder({ id: '4', venue: 'OKX', side: 'BUY', reduceOnly: true, qty: '10', filled: '10', price: '10.05', average: '10.04', at: T0 + 60_800 }),
  ];
  const trades: Trade[] = [
    makeTrade({ id: 't1', orderId: '1', venue: 'GATE', side: 'BUY', qty: '4', price: '10.00', at: T0 + 100, fee: '0.02', feeCoin: 'USDT', role: 'TAKER' }),
    makeTrade({ id: 't2', orderId: '1', venue: 'GATE', side: 'BUY', qty: '6', price: '10.05', at: T0 + 150, fee: '-0.005', feeCoin: 'USDT', role: 'MAKER' }),
    makeTrade({ id: 't3', orderId: '2', venue: 'BINANCE', side: 'SELL', qty: '10', price: '10.01', at: T0 + 1100, fee: '0.05005', feeCoin: 'USDT', role: 'TAKER' }),
    makeTrade({ id: 't4', orderId: '3', venue: 'GATE', side: 'SELL', qty: '10', price: '10.10', at: T0 + 59_900, fee: '0.0505', feeCoin: 'USDT', role: 'TAKER' }),
    makeTrade({ id: 't5', orderId: '4', venue: 'OKX', side: 'BUY', qty: '10', price: '10.04', at: T0 + 60_700, fee: '0.0502', feeCoin: 'USDT', role: 'TAKER' }),
  ];

  const res = analyzeCrossExHistory(orders, trades);
  assert.equal(res.unmatched.length, 0);
  assert.equal(res.pairs.length, 2);

  // Sorted newest first: close batch first, then open batch
  const [closePair, openPair] = res.pairs;
  assert.equal(closePair.action, 'close');
  assert.equal(closePair.shortVenue, 'OKX');
  assert.equal(closePair.spreadLoss, '-0.6');
  assert.equal(closePair.spreadPnl, '0.6');
  assert.equal(closePair.spreadBps, '59.76095618');
  assert.deepEqual(closePair.fee.byCoin, { USDT: '0.1007' });
  assert.equal(closePair.totalCostUsdt, '-0.4993');

  assert.equal(openPair.action, 'open');
  assert.equal(openPair.shortVenue, 'BINANCE');
  assert.equal(openPair.gatePrice, '10.03');
  assert.equal(openPair.shortPrice, '10.01');
  assert.equal(openPair.spreadLoss, '0.2');
  assert.equal(openPair.spreadBps, '-19.94017946');
  assert.deepEqual(openPair.fee.byCoin, { USDT: '0.06505' });
  assert.equal(openPair.totalCostUsdt, '0.26505');

  // Order fee lookup falls back to complete trades when order.fee is absent
  assert.deepEqual(res.orderFees.get(historyRowKey(orders[0]))?.byCoin, { USDT: '0.015' });
  assert.equal(res.orderFees.get(historyRowKey(orders[0]))?.complete, true);

  // Summary totals: buy = 100.3 + 100.4 = 200.7, sell = 100.1 + 101.0 = 201.1
  // totalSpreadLoss = -0.4, weightedSpreadBps = 0.4 / 200.7 * 10000 = 19.93024415
  // pairedFees = 0.06505 + 0.1007 = 0.16575, totalCostUsdt = -0.4 + 0.16575 = -0.23425
  assert.equal(res.summary.pairedCount, 2);
  assert.equal(res.summary.pairedQty, '20');
  assert.equal(res.summary.totalSpreadLoss, '-0.4');
  assert.equal(res.summary.weightedSpreadBps, '19.93024415');
  assert.deepEqual(res.summary.pairedFees.byCoin, { USDT: '0.16575' });
  assert.equal(res.summary.totalCostUsdt, '-0.23425');
  assert.equal(res.summary.costUnavailableReason, null);
});

test('逐笔残缺或缺失时回退终态委托并校核 executedAmount，绝不累加残缺逐笔费', () => {
  const orders: Order[] = [
    // Truncated trade window (only 4 of 10 filled shares in trades); executedAmount within 0.1% is trusted.
    makeOrder({
      id: '10', venue: 'GATE', side: 'BUY', qty: '10', filled: '10', average: '10.00',
      executedAmount: '100.05', fee: '0.05', feeCoin: 'USDT', at: T0,
    }),
    // No trades at all; executedAmount wildly off (>0.1%) falls back to filled * average.
    makeOrder({
      id: '11', venue: 'BINANCE', side: 'SELL', qty: '10', filled: '10', average: '10.02',
      executedAmount: '10020', fee: '0.06', feeCoin: 'USDT', at: T0 + 500,
    }),
  ];
  const trades: Trade[] = [
    makeTrade({ id: 't10', orderId: '10', venue: 'GATE', side: 'BUY', qty: '4', price: '9.99', fee: '0.02', feeCoin: 'USDT', at: T0 }),
  ];

  const res = analyzeCrossExHistory(orders, trades);
  assert.equal(res.pairs.length, 1);
  const [pair] = res.pairs;
  assert.equal(pair.gate.source, 'order');
  assert.equal(pair.short.source, 'order');
  assert.equal(pair.buyNotional, '100.05');
  assert.equal(pair.gatePrice, '10.005');
  assert.equal(pair.sellNotional, '100.2');
  assert.equal(pair.shortPrice, '10.02');
  assert.equal(pair.spreadLoss, '-0.15');
  assert.deepEqual(pair.fee.byCoin, { USDT: '0.11' });
  assert.equal(pair.totalCostUsdt, '-0.04');

  // Truncated trades with order missing fee must NOT reuse the partial trade fee!
  const missingOrderFee = analyzeCrossExHistory([
    makeOrder({ id: '10', venue: 'GATE', side: 'BUY', qty: '10', filled: '10', average: '10.00', at: T0 }),
    makeOrder({ id: '11', venue: 'BINANCE', side: 'SELL', qty: '10', filled: '10', average: '10.02', fee: '0.06', feeCoin: 'USDT', at: T0 + 500 }),
  ], trades);
  assert.equal(missingOrderFee.pairs.length, 1);
  assert.equal(missingOrderFee.pairs[0].fee.complete, false);
  assert.deepEqual(missingOrderFee.pairs[0].fee.byCoin, { USDT: '0.06' });
  assert.equal(missingOrderFee.pairs[0].totalCostUsdt, null);
  assert.equal(missingOrderFee.pairs[0].costUnavailableReason, 'missing-fee');
});

test('多批次含残腿时非交叉 DP 匹配最近合法批次不连环错配，超窗与方向冲突拒配', () => {
  const orders: Order[] = [
    // Residual Gate leg from batch 1 (no short fill)
    makeOrder({ id: 'g1', venue: 'GATE', side: 'BUY', qty: '10', filled: '10', average: '10.0', fee: '0.05', feeCoin: 'USDT', at: T0 }),
    // Batch 2 complete pair 5s later (both G1 and G2 are within 30s of S2, DP must pick G2)
    makeOrder({ id: 'g2', venue: 'GATE', side: 'BUY', qty: '10', filled: '10', average: '10.1', fee: '0.05', feeCoin: 'USDT', at: T0 + 5_000 }),
    makeOrder({ id: 's2', venue: 'BINANCE', side: 'SELL', qty: '10', filled: '10', average: '10.2', fee: '0.05', feeCoin: 'USDT', at: T0 + 5_400 }),
    // Out-of-window pair (> 30s gap)
    makeOrder({ id: 'g3', venue: 'GATE', side: 'BUY', qty: '5', filled: '5', average: '10.0', fee: '0.02', feeCoin: 'USDT', at: T0 + 100_000 }),
    makeOrder({ id: 's3', venue: 'BINANCE', side: 'SELL', qty: '5', filled: '5', average: '10.1', fee: '0.02', feeCoin: 'USDT', at: T0 + 130_001 }),
    // External direction violation (GATE SELL with reduceOnly: false)
    makeOrder({ id: 'g4', venue: 'GATE', side: 'SELL', reduceOnly: false, qty: '3', filled: '3', average: '10.0', fee: '0.01', feeCoin: 'USDT', at: T0 + 200_000 }),
    makeOrder({ id: 's4', venue: 'BINANCE', side: 'BUY', reduceOnly: true, qty: '3', filled: '3', average: '9.9', fee: '0.01', feeCoin: 'USDT', at: T0 + 200_100 }),
  ];

  const res = analyzeCrossExHistory(orders, []);
  assert.equal(res.pairs.length, 1);
  assert.equal(res.pairs[0].gate.orderId, 'g2');
  assert.equal(res.pairs[0].short.orderId, 's2');
  assert.equal(res.summary.unmatchedCount, 5);
  // Paired fees only count G2 + S2 (0.10 USDT), never mixing G1/G3/S3/G4/S4!
  assert.deepEqual(res.summary.pairedFees.byCoin, { USDT: '0.1' });
  assert.deepEqual(res.summary.unmatchedFees.byCoin, { USDT: '0.11' });
  assert.deepEqual(res.summary.allFees.byCoin, { USDT: '0.21' });
  assert.equal(res.unmatched.find(u => u.orderId === 'g4')?.reason, 'direction-mismatch');
  assert.equal(res.unmatched.find(u => u.orderId === 'g1')?.reason, 'unpaired');
});

test('小幅负时差 (-500ms) 在无更优正向配对时允许匹配，超过 -1000ms 拒绝', () => {
  const jitter = analyzeCrossExHistory([
    makeOrder({ id: 'g1', venue: 'GATE', side: 'BUY', qty: '2', average: '10', fee: '0.01', feeCoin: 'USDT', at: T0 + 500 }),
    makeOrder({ id: 's1', venue: 'BINANCE', side: 'SELL', qty: '2', average: '10.1', fee: '0.01', feeCoin: 'USDT', at: T0 }),
  ], []);
  assert.equal(jitter.pairs.length, 1);
  assert.equal(jitter.pairs[0].gapMs, -500);

  const tooEarly = analyzeCrossExHistory([
    makeOrder({ id: 'g1', venue: 'GATE', side: 'BUY', qty: '2', average: '10', fee: '0.01', feeCoin: 'USDT', at: T0 + 1_001 }),
    makeOrder({ id: 's1', venue: 'BINANCE', side: 'SELL', qty: '2', average: '10.1', fee: '0.01', feeCoin: 'USDT', at: T0 }),
  ], []);
  assert.equal(tooEarly.pairs.length, 0);
});

test('tradesTruncated 时截断尾部无委托佐证的逐笔组禁自动配对，较新孤立逐笔组与有委托验证组不受影响', () => {
  const trades: Trade[] = [
    // At truncation tail (T0..T0+500) without orders -> guarded!
    makeTrade({ id: 'tail-g', orderId: 'og-tail', venue: 'GATE', side: 'BUY', qty: '10', price: '10.0', fee: '0.05', feeCoin: 'USDT', at: T0 }),
    makeTrade({ id: 'tail-s', orderId: 'os-tail', venue: 'BINANCE', side: 'SELL', qty: '10', price: '10.1', fee: '0.05', feeCoin: 'USDT', at: T0 + 500 }),
    // Newer orphan pair (well past T0 + 5000) without orders -> allowed!
    makeTrade({ id: 'new-g', orderId: 'og-new', venue: 'GATE', side: 'BUY', qty: '10', price: '10.0', fee: '0.05', feeCoin: 'USDT', at: T0 + 20_000 }),
    makeTrade({ id: 'new-s', orderId: 'os-new', venue: 'BINANCE', side: 'SELL', qty: '10', price: '10.1', fee: '0.05', feeCoin: 'USDT', at: T0 + 20_500 }),
    // Tail pair WITH matching terminal orders -> verified by order.filled, allowed!
    makeTrade({ id: 'ver-g', orderId: 'ov-g', venue: 'GATE', side: 'BUY', qty: '5', price: '10.0', fee: '0.02', feeCoin: 'USDT', at: T0 + 100 }),
    makeTrade({ id: 'ver-s', orderId: 'ov-s', venue: 'BINANCE', side: 'SELL', qty: '5', price: '10.2', fee: '0.02', feeCoin: 'USDT', at: T0 + 200 }),
  ];
  const orders: Order[] = [
    makeOrder({ id: 'ov-g', venue: 'GATE', side: 'BUY', qty: '5', filled: '5', average: '10.0', at: T0 + 100 }),
    makeOrder({ id: 'ov-s', venue: 'BINANCE', side: 'SELL', qty: '5', filled: '5', average: '10.2', at: T0 + 200 }),
  ];

  const truncated = analyzeCrossExHistory(orders, trades, { tradesTruncated: true });
  assert.equal(truncated.pairs.length, 2);
  assert.equal(truncated.summary.truncatedBoundaryCount, 2);
  assert.equal(truncated.summary.unmatchedCount, 2);
  assert.ok(truncated.unmatched.every(u => u.reason === 'truncated-boundary'));

  const untruncated = analyzeCrossExHistory(orders, trades, { tradesTruncated: false });
  assert.equal(untruncated.pairs.length, 3);
  assert.equal(untruncated.summary.truncatedBoundaryCount, 0);
});

test('多币种手续费、未知币种非零费、零费省略币种与矛盾数据均按规则降级', () => {
  // Multi-currency: USDT + GT => totalCostUsdt = null ('non-usdt-fee'), spreadLoss preserved
  const multiCoin = analyzeCrossExHistory([
    makeOrder({ id: '1', venue: 'GATE', side: 'BUY', qty: '10', average: '10.0', fee: '0.02', feeCoin: 'GT', at: T0 }),
    makeOrder({ id: '2', venue: 'BINANCE', side: 'SELL', qty: '10', average: '10.05', fee: '0.05', feeCoin: 'USDT', at: T0 + 100 }),
  ], []);
  assert.equal(multiCoin.pairs.length, 1);
  assert.equal(multiCoin.pairs[0].spreadLoss, '-0.5');
  assert.deepEqual(multiCoin.pairs[0].fee.byCoin, { USDT: '0.05', GT: '0.02' });
  assert.equal(multiCoin.pairs[0].totalCostUsdt, null);
  assert.equal(multiCoin.pairs[0].costUnavailableReason, 'non-usdt-fee');
  assert.equal(multiCoin.summary.totalCostUsdt, null);
  assert.equal(multiCoin.summary.costUnavailableReason, 'non-usdt-fee');

  // Unknown coin on non-zero fee => 'unknown-fee-coin'
  const unknownCoin = analyzeCrossExHistory([
    makeOrder({ id: '1', venue: 'GATE', side: 'BUY', qty: '10', average: '10.0', fee: '0.02', at: T0 }),
    makeOrder({ id: '2', venue: 'BINANCE', side: 'SELL', qty: '10', average: '10.05', fee: '0.05', feeCoin: 'USDT', at: T0 + 100 }),
  ], []);
  assert.equal(unknownCoin.pairs[0].costUnavailableReason, 'unknown-fee-coin');
  assert.equal(unknownCoin.pairs[0].fee.unknownCoinAmount, '0.02');
  assert.equal(unknownCoin.pairs[0].totalCostUsdt, null);

  // Zero fee with omitted feeCoin does NOT block totalCostUsdt
  const zeroFee = analyzeCrossExHistory([
    makeOrder({ id: '1', venue: 'GATE', side: 'BUY', qty: '10', average: '10.0', fee: '0', at: T0 }),
    makeOrder({ id: '2', venue: 'BINANCE', side: 'SELL', qty: '10', average: '10.05', fee: '0', feeCoin: 'GT', at: T0 + 100 }),
  ], []);
  assert.equal(zeroFee.pairs[0].costUnavailableReason, null);
  assert.equal(zeroFee.pairs[0].totalCostUsdt, '-0.5');

  // Contradictory trades exceeding order.filled and non-terminal order are excluded from pairing
  const broken = analyzeCrossExHistory([
    makeOrder({ id: '1', venue: 'GATE', side: 'BUY', qty: '10', filled: '10', average: '10.0', fee: '0.05', feeCoin: 'USDT', at: T0 }),
    makeOrder({ id: '2', venue: 'BINANCE', side: 'SELL', qty: '10', filled: '10', average: '10.05', fee: '0.05', feeCoin: 'USDT', terminal: false, status: 'PARTIALLY_FILLED', at: T0 + 100 }),
  ], [
    makeTrade({ id: 'over', orderId: '1', venue: 'GATE', side: 'BUY', qty: '11', price: '10.0', fee: '0.05', feeCoin: 'USDT', at: T0 }),
  ]);
  assert.equal(broken.pairs.length, 0);
  assert.equal(broken.unmatched.find(u => u.orderId === '1')?.reason, 'inconsistent');
  assert.equal(broken.unmatched.find(u => u.orderId === '2')?.reason, 'non-terminal');
  assert.equal(broken.summary.allFees.complete, false);

  // combineFeeSummaries preserves hasUnknownCoin even if two unknown-coin fees numerically cancel
  const combined = combineFeeSummaries([
    { byCoin: {}, complete: true, hasNonUsdt: false, hasUnknownCoin: true, unknownCoinAmount: '0.02' },
    { byCoin: {}, complete: true, hasNonUsdt: false, hasUnknownCoin: true, unknownCoinAmount: '-0.02' },
  ]);
  assert.equal(combined.hasUnknownCoin, true);
  assert.equal(combined.unknownCoinAmount, null);
});

test('无 orderId 的匿名/重名 text 逐笔绝不双倍计数，零成交 text 冲突、跨所同 orderId 孤立与跨时段 text 拆分均受控', () => {
  // 1. Anonymous trades (no orderId/text) alongside matching filled orders must NOT double-count
  const anonOrders: Order[] = [
    makeOrder({ id: 'a1', venue: 'GATE', side: 'BUY', qty: '10', average: '10', fee: '0.05', feeCoin: 'USDT', at: T0 }),
    makeOrder({ id: 'a2', venue: 'BINANCE', side: 'SELL', qty: '10', average: '10.1', fee: '0.05', feeCoin: 'USDT', at: T0 + 200 }),
  ];
  const anonTrades: Trade[] = [
    makeTrade({ id: 'at1', venue: 'GATE', side: 'BUY', qty: '4', price: '10', fee: '0.02', feeCoin: 'USDT', at: T0 }),
    makeTrade({ id: 'at2', venue: 'GATE', side: 'BUY', qty: '6', price: '10', fee: '0.03', feeCoin: 'USDT', at: T0 + 10 }),
    makeTrade({ id: 'at3', venue: 'BINANCE', side: 'SELL', qty: '10', price: '10.1', fee: '0.05', feeCoin: 'USDT', at: T0 + 200 }),
  ];
  const anonRes = analyzeCrossExHistory(anonOrders, anonTrades);
  assert.equal(anonRes.pairs.length, 1);
  assert.equal(anonRes.unmatched.length, 0);
  assert.equal(anonRes.summary.pairedQty, '10');
  assert.equal(anonRes.summary.totalSpreadLoss, '-1');
  assert.deepEqual(anonRes.summary.pairedFees.byCoin, { USDT: '0.1' });
  assert.equal(anonRes.summary.totalCostUsdt, '-0.9');

  // When orders are empty, anonymous trades still pair legitimately
  const tradeOnlyAnon = analyzeCrossExHistory([], [
    makeTrade({ id: 'to1', venue: 'GATE', side: 'BUY', qty: '10', price: '10', fee: '0.05', feeCoin: 'USDT', at: T0 }),
    makeTrade({ id: 'to2', venue: 'BINANCE', side: 'SELL', qty: '10', price: '10.1', fee: '0.05', feeCoin: 'USDT', at: T0 + 200 }),
  ]);
  assert.equal(tradeOnlyAnon.pairs.length, 1);
  assert.equal(tradeOnlyAnon.summary.pairedQty, '10');

  // 2. Ambiguous shared text ('web') across 2 filled orders + 2 no-orderId trades must NOT create a 3rd orphan leg
  const ambigRes = analyzeCrossExHistory([
    makeOrder({ id: 'w1', venue: 'GATE', side: 'BUY', text: 'web', qty: '10', average: '10', fee: '0.05', feeCoin: 'USDT', at: T0 }),
    makeOrder({ id: 'w2', venue: 'GATE', side: 'BUY', text: 'web', qty: '10', average: '10.1', fee: '0.05', feeCoin: 'USDT', at: T0 + 5_000 }),
  ], [
    makeTrade({ id: 'wt1', venue: 'GATE', side: 'BUY', text: 'web', qty: '10', price: '10', fee: '0.05', feeCoin: 'USDT', at: T0 }),
    makeTrade({ id: 'wt2', venue: 'GATE', side: 'BUY', text: 'web', qty: '10', price: '10.1', fee: '0.05', feeCoin: 'USDT', at: T0 + 5_000 }),
  ]);
  assert.equal(ambigRes.pairs.length, 0);
  assert.equal(ambigRes.unmatched.length, 2);
  assert.deepEqual(ambigRes.summary.allFees.byCoin, { USDT: '0.1' });

  // 3. Unique no-orderId text matching a filled === '0' order triggers inconsistent (never pairs)
  const zeroTextConflict = analyzeCrossExHistory([
    makeOrder({ id: 'z1', venue: 'GATE', side: 'BUY', text: 'cx-zero', status: 'CANCELLED', qty: '10', filled: '0', average: null, at: T0 }),
    makeOrder({ id: 'z2', venue: 'BINANCE', side: 'SELL', qty: '10', filled: '10', average: '10.1', fee: '0.05', feeCoin: 'USDT', at: T0 + 100 }),
  ], [
    makeTrade({ id: 'zt1', venue: 'GATE', side: 'BUY', text: 'cx-zero', qty: '10', price: '10', fee: '0.05', feeCoin: 'USDT', at: T0 }),
  ]);
  assert.equal(zeroTextConflict.pairs.length, 0);
  assert.equal(zeroTextConflict.unmatched.find(u => u.orderId === 'z1')?.reason, 'inconsistent');
  assert.equal(zeroTextConflict.orderFees.get(historyRowKey({ venue: 'GATE', id: 'z1' }))?.complete, false);

  // 4. Unique no-orderId text matching a filled > 0 order aggregates split fills cleanly
  const uniqueTextMatch = analyzeCrossExHistory([
    makeOrder({ id: 'u1', venue: 'GATE', side: 'BUY', text: 'cx-uniq', qty: '10', filled: '10', average: '10.03', at: T0 }),
    makeOrder({ id: 'u2', venue: 'BINANCE', side: 'SELL', text: 'cx-uniq-s', qty: '10', filled: '10', average: '10.05', fee: '0.05', feeCoin: 'USDT', at: T0 + 300 }),
  ], [
    makeTrade({ id: 'ut1', venue: 'GATE', side: 'BUY', text: 'cx-uniq', qty: '4', price: '10.00', fee: '0.02', feeCoin: 'USDT', at: T0 }),
    makeTrade({ id: 'ut2', venue: 'GATE', side: 'BUY', text: 'cx-uniq', qty: '6', price: '10.05', fee: '0.03', feeCoin: 'USDT', at: T0 + 100 }),
  ]);
  assert.equal(uniqueTextMatch.pairs.length, 1);
  assert.equal(uniqueTextMatch.pairs[0].gate.source, 'trades');
  assert.deepEqual(uniqueTextMatch.pairs[0].fee.byCoin, { USDT: '0.1' });

  // 5. Cross-venue orphans with the same orderId stay independent even at equal sizes.
  const crossVenueOid = analyzeCrossExHistory([], [
    makeTrade({ id: 'co1', orderId: 'same-oid', venue: 'GATE', side: 'BUY', qty: '5', price: '10', fee: '0.02', feeCoin: 'USDT', at: T0 }),
    makeTrade({ id: 'co2', orderId: 'same-oid', venue: 'BINANCE', side: 'SELL', qty: '5', price: '10.1', fee: '0.02', feeCoin: 'USDT', at: T0 + 50 }),
  ]);
  assert.equal(crossVenueOid.pairs.length, 0);
  assert.deepEqual(crossVenueOid.unmatched.map(l => [l.venue, l.qty, l.vwap, l.reason, l.fee.complete]), [
    ['BINANCE', '5', '10.1', 'unpaired', true], ['GATE', '5', '10', 'unpaired', true],
  ]);

  // 6. Orphan text trades with different sides or >60s apart do NOT falsely merge into one leg
  const splitTxtOrphans = analyzeCrossExHistory([], [
    makeTrade({ id: 'st1', venue: 'GATE', side: 'BUY', text: 'web', qty: '5', price: '10', fee: '0.02', feeCoin: 'USDT', at: T0 }),
    makeTrade({ id: 'st2', venue: 'GATE', side: 'SELL', text: 'web', qty: '5', price: '10.2', fee: '0.02', feeCoin: 'USDT', at: T0 + 100 }),
    makeTrade({ id: 'st3', venue: 'GATE', side: 'BUY', text: 'web', qty: '5', price: '10.3', fee: '0.02', feeCoin: 'USDT', at: T0 + 120_000 }),
  ]);
  assert.equal(splitTxtOrphans.unmatched.length, 3);
});

test('同币种非 USDT 正负抵消归零、活动挂单禁配对、跨所交错批次、同毫秒批次、回退选费与去重', () => {
  // 1. Same non-USDT coin (+0.02 GT + -0.02 GT) nets to 0 => hasNonUsdt = false, totalCostUsdt valid
  const nettedGt = analyzeCrossExHistory([
    makeOrder({ id: 'gt1', venue: 'GATE', side: 'BUY', qty: '10', average: '10.0', fee: '0.02', feeCoin: 'GT', at: T0 }),
    makeOrder({ id: 'gt2', venue: 'BINANCE', side: 'SELL', qty: '10', average: '10.05', fee: '-0.02', feeCoin: 'GT', at: T0 + 100 }),
  ], []);
  assert.equal(nettedGt.pairs.length, 1);
  assert.deepEqual(nettedGt.pairs[0].fee.byCoin, {});
  assert.equal(nettedGt.pairs[0].fee.hasNonUsdt, false);
  assert.equal(nettedGt.pairs[0].costUnavailableReason, null);
  assert.equal(nettedGt.pairs[0].totalCostUsdt, '-0.5');

  // Also works across pairs via combineFeeSummaries
  const multiPairNet = analyzeCrossExHistory([
    makeOrder({ id: 'mp1', venue: 'GATE', side: 'BUY', qty: '10', average: '10.0', fee: '0.02', feeCoin: 'GT', at: T0 }),
    makeOrder({ id: 'mp2', venue: 'BINANCE', side: 'SELL', qty: '10', average: '10.0', fee: '0.05', feeCoin: 'USDT', at: T0 + 100 }),
    makeOrder({ id: 'mp3', venue: 'GATE', side: 'BUY', qty: '10', average: '10.0', fee: '-0.02', feeCoin: 'GT', at: T0 + 40_000 }),
    makeOrder({ id: 'mp4', venue: 'BINANCE', side: 'SELL', qty: '10', average: '10.0', fee: '0.05', feeCoin: 'USDT', at: T0 + 40_100 }),
  ], []);
  assert.equal(multiPairNet.pairs.length, 2);
  assert.deepEqual(multiPairNet.summary.pairedFees.byCoin, { USDT: '0.1' });
  assert.equal(multiPairNet.summary.pairedFees.hasNonUsdt, false);
  assert.equal(multiPairNet.summary.totalCostUsdt, '0.1');

  // 2. Active openOrders (PARTIALLY_FILLED) trades excluded from auto-pairing as non-terminal
  const activeOpen: Order = makeOrder({
    id: 'open-1', venue: 'GATE', side: 'BUY', qty: '20', filled: '10', average: '10.0',
    status: 'PARTIALLY_FILLED', terminal: false, at: T0,
  });
  const withOpen = analyzeCrossExHistory([
    makeOrder({ id: 's-open', venue: 'BINANCE', side: 'SELL', qty: '10', average: '10.1', fee: '0.05', feeCoin: 'USDT', at: T0 + 100 }),
  ], [
    makeTrade({ id: 'to-open', orderId: 'open-1', venue: 'GATE', side: 'BUY', qty: '10', price: '10.0', fee: '0.05', feeCoin: 'USDT', at: T0 }),
  ], { openOrders: [activeOpen] });
  assert.equal(withOpen.pairs.length, 0);
  const openLeg = withOpen.unmatched.find(u => u.orderId === 'open-1');
  assert.equal(openLeg?.reason, 'non-terminal');
  assert.equal(openLeg?.fee.complete, false);

  // 3. Interleaved Binance/OKX same-qty, same-ms batch, residual short leg, chooseOrderLegFee fallback, and dedup
  const orderWithFee = makeOrder({ id: 'cf1', venue: 'GATE', side: 'BUY', qty: '10', average: '10', fee: '0.05', feeCoin: 'USDT', at: T0 });
  const shortBn = makeOrder({ id: 'cf2', venue: 'BINANCE', side: 'SELL', qty: '10', average: '10.1', fee: '0.05', feeCoin: 'USDT', at: T0 });
  const residualShort = makeOrder({ id: 'cf-res', venue: 'BINANCE', side: 'SELL', qty: '10', average: '10.05', fee: '0.05', feeCoin: 'USDT', at: T0 + 2_000 });
  const gate2 = makeOrder({ id: 'cf3', venue: 'GATE', side: 'BUY', qty: '10', average: '10.2', fee: '0.05', feeCoin: 'USDT', at: T0 + 5_000 });
  const shortOkx = makeOrder({ id: 'cf4', venue: 'OKX', side: 'SELL', qty: '10', average: '10.3', fee: '0.05', feeCoin: 'USDT', at: T0 + 5_200 });
  // Trade for cf1 lacks feeCoin -> chooseOrderLegFee falls back to orderFee (known USDT)
  const cfTrade = makeTrade({ id: 'cft1', orderId: 'cf1', venue: 'GATE', side: 'BUY', qty: '10', price: '10', fee: '0.05', at: T0 });
  const complex = analyzeCrossExHistory(
    [orderWithFee, orderWithFee, shortBn, residualShort, gate2, shortOkx],
    [cfTrade, cfTrade],
  );
  assert.equal(complex.pairs.length, 2);
  assert.equal(complex.unmatched.length, 1);
  assert.equal(complex.unmatched[0].orderId, 'cf-res');
  const [pOkx, pBn] = complex.pairs;
  assert.equal(pOkx.shortVenue, 'OKX');
  assert.equal(pBn.shortVenue, 'BINANCE');
  assert.equal(pBn.gapMs, 0);
  assert.equal(pBn.gate.source, 'order');
  assert.deepEqual(pBn.gate.fee.byCoin, { USDT: '0.05' });

  // 4. A side conflict on the same venue and contract still blocks pairing.
  const mismatch = analyzeCrossExHistory([
    makeOrder({ id: 'mm1', venue: 'GATE', side: 'BUY', qty: '10', average: '10', fee: '0.05', feeCoin: 'USDT', at: T0 }),
  ], [
    makeTrade({ id: 'mmt1', orderId: 'mm1', venue: 'GATE', side: 'SELL', qty: '10', price: '10', fee: '0.05', feeCoin: 'USDT', at: T0 }),
  ]);
  assert.equal(mismatch.pairs.length, 0);
  assert.equal(mismatch.unmatched[0].reason, 'inconsistent');
  assert.equal(mismatch.orderFees.get(historyRowKey({ venue: 'GATE', id: 'mm1' }))?.complete, false);
});

test('双 FOK 延迟/分片补对冲（koru-f-/koru-h-）跨分钟按批次精确配对，一键平衡腿（koru-br-/koru-bh-）不参与时间猜测误配', () => {
  const batchId = '11111111-2222-3333-4444-555555555555';
  const delayed = analyzeCrossExHistory([
    makeOrder({ id: 'df-1', text: 'koru-f-' + batchId, venue: 'GATE', side: 'BUY', qty: '10', filled: '10', average: '6.237', fee: '0.03', feeCoin: 'USDT', at: T0 }),
    makeOrder({ id: 'df-rej', text: 'koru-h-' + batchId + '-0000000000000001', venue: 'BINANCE', side: 'SELL', status: 'REJECT', qty: '10', filled: '0', average: null, at: T0 + 1_000 }),
    // Delayed multi-slice hedges 10 minutes later (> 60s guess window)
    makeOrder({ id: 'df-h1', text: 'koru-h-' + batchId + '-0000000000000002', venue: 'BINANCE', side: 'SELL', qty: '6', filled: '6', average: '6.240', fee: '0.018', feeCoin: 'USDT', at: T0 + 600_000 }),
    makeOrder({ id: 'df-h2', text: 'koru-h-' + batchId + '-0000000000000003', venue: 'BINANCE', side: 'SELL', qty: '4', filled: '4', average: '6.245', fee: '0.012', feeCoin: 'USDT', at: T0 + 605_000 }),
  ], []);
  assert.equal(delayed.pairs.length, 1);
  assert.equal(delayed.pairs[0].mode, 'fok');
  assert.equal(delayed.pairs[0].qty, '10');
  assert.equal(delayed.pairs[0].gatePrice, '6.237');
  assert.equal(delayed.pairs[0].shortPrice, '6.242');
  assert.equal(delayed.unmatched.length, 0);

  // One-click balance legs koru-br- / koru-bh- must not guess-pair with a nearby regular order
  const withBalance = analyzeCrossExHistory([
    makeOrder({ id: 'b-gate', text: 'koru-f-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', venue: 'GATE', side: 'BUY', qty: '1', filled: '1', average: '6.237', fee: '0.002', feeCoin: 'USDT', at: T0 }),
    makeOrder({ id: 'b-red', text: 'koru-br-99999999-8888-7777-6666-555555555555', venue: 'GATE', side: 'SELL', reduceOnly: true, qty: '1', filled: '1', average: '6.236', fee: '0.002', feeCoin: 'USDT', at: T0 + 5_000 }),
    makeOrder({ id: 'b-hdg', text: 'koru-bh-99999999-8888-7777-6666-555555555556', venue: 'BINANCE', side: 'SELL', qty: '1', filled: '1', average: '6.235', fee: '0.001', feeCoin: 'USDT', at: T0 + 6_000 }),
  ], []);
  assert.equal(withBalance.pairs.length, 0);
  assert.equal(withBalance.unmatched.length, 3);

  // RPI maker (koru-r-) partially hedged by IOC (koru-i-) and completed later by delayed FOK (koru-h-) pairs cleanly
  const rpiBatchId = '22222222-3333-4444-5555-666666666666';
  const linkedOrders: Order[] = [
    makeOrder({ id: 'rpi-m', text: 'koru-r-' + rpiBatchId, tif: 'RPI', venue: 'GATE', side: 'BUY', qty: '10', filled: '10', average: '6.230', fee: '0.01', feeCoin: 'USDT', at: T0 }),
    makeOrder({ id: 'rpi-i', text: 'koru-i-' + rpiBatchId + '-0000000000000001', tif: 'IOC', venue: 'BINANCE', side: 'SELL', qty: '4', filled: '4', average: '6.240', fee: '0.01', feeCoin: 'USDT', at: T0 + 1_000 }),
    makeOrder({ id: 'rpi-h', text: 'koru-h-' + rpiBatchId + '-0000000000000002', tif: 'FOK', venue: 'BINANCE', side: 'SELL', qty: '6', filled: '6', average: '6.250', fee: '0.02', feeCoin: 'USDT', at: T0 + 600_000 }),
  ];
  const rpiDelayed = analyzeCrossExHistory(linkedOrders, [], { makerJob: true });
  const ordinary = analyzeCrossExHistory(linkedOrders.map(o => o.venue !== 'GATE' ? o :
    { ...o, tif: 'POC', text: 'koru-m-' + rpiBatchId }), [], { makerJob: true });
  assert.equal(ordinary.pairs[0].mode, 'maker');
  assert.equal(ordinary.pairs[0].qty, '10');
  assert.equal(ordinary.pairs[0].shortPrice, '6.246');
  assert.equal(ordinary.pairs[0].fokRepair, 'partial');
  assert.equal(ordinary.pairs[0].short.key, 'hedge:' + rpiBatchId);
  assert.equal(ordinary.pairs[0].short.text, undefined);
  assert.equal(ordinary.pairs[0].short.orderId, undefined);
  const onlyFok = analyzeCrossExHistory(linkedOrders.map(o => o.tif !== 'IOC' ? o :
    { ...o, tif: 'FOK', text: o.text.replace('koru-i-', 'koru-h-') }), [], { makerJob: true });
  assert.equal(onlyFok.pairs[0].fokRepair, 'full');
  assert.equal(onlyFok.pairs[0].short.text, undefined);
  assert.equal(onlyFok.pairs[0].shortPrice, '6.246');
  assert.equal(rpiDelayed.pairs.length, 1);
  assert.equal(rpiDelayed.pairs[0].mode, 'rpi');
  assert.equal(rpiDelayed.pairs[0].fokRepair, 'partial');
  assert.equal(rpiDelayed.pairs[0].qty, '10');
  assert.equal(rpiDelayed.pairs[0].shortPrice, '6.246');
  assert.equal(rpiDelayed.unmatched.length, 0);
});

test('Binance 普通 Maker / RPI 关联市价对冲按原号汇总，区分市价与旧版限价 IOC，并隔离非法市价单', () => {
  const b1 = '33333333-4444-5555-6666-777777777777';
  const makerGate = makeOrder({
    id: 'mk-g1', tif: 'POC', text: 'koru-m-' + b1, venue: 'GATE', side: 'BUY',
    qty: '10', filled: '10', price: '10', average: '10', fee: '-0.01', feeCoin: 'USDT', at: T0,
  });
  const mkt1 = makeOrder({
    id: 'mk-b1', orderType: 'MARKET', tif: 'IOC', text: 'koru-i-' + b1 + '-0123456789abcdef',
    venue: 'BINANCE', side: 'SELL', qty: '4', filled: '4', price: '', average: '10.05', fee: '0.02', feeCoin: 'USDT', at: T0 + 100,
  });
  const mkt2 = makeOrder({
    id: 'mk-b2', orderType: 'MARKET', tif: 'IOC', text: 'koru-i-' + b1 + '-fedcba9876543210',
    venue: 'BINANCE', side: 'SELL', qty: '6', filled: '6', price: '', average: '10.1', fee: '0.03', feeCoin: 'USDT', at: T0 + 200,
  });
  const res = analyzeCrossExHistory([makerGate, mkt1, mkt2], []);
  assert.equal(res.pairs.length, 1);
  assert.deepEqual([res.pairs[0].mode, res.pairs[0].hedgeOrderType, res.pairs[0].shortPrice, res.pairs[0].totalCostUsdt],
    ['maker', 'MARKET', '10.08', '-0.76']);

  // Mixed MARKET koru-i- + delayed FOK koru-h- on RPI pairs cleanly with hedgeOrderType='MARKET' & fokRepair='partial'
  const b2 = '44444444-5555-6666-7777-888888888888';
  const mixed = analyzeCrossExHistory([
    makeOrder({ id: 'mx-g', tif: 'RPI', text: 'koru-r-' + b2, venue: 'GATE', side: 'BUY', qty: '10', filled: '10', average: '10', fee: '0', feeCoin: 'USDT', at: T0 }),
    makeOrder({ id: 'mx-m', orderType: 'MARKET', tif: 'IOC', text: 'koru-i-' + b2 + '-0000000000000001', venue: 'BINANCE', side: 'SELL', qty: '4', filled: '4', price: '', average: '10.05', fee: '0.01', feeCoin: 'USDT', at: T0 + 50 }),
    makeOrder({ id: 'mx-h', tif: 'FOK', text: 'koru-h-' + b2 + '-0000000000000002', venue: 'BINANCE', side: 'SELL', qty: '6', filled: '6', price: '10.05', average: '10.1', fee: '0.02', feeCoin: 'USDT', at: T0 + 60000 }),
  ], []);
  assert.equal(mixed.pairs.length, 1);
  assert.deepEqual([mixed.pairs[0].mode, mixed.pairs[0].hedgeOrderType, mixed.pairs[0].fokRepair, mixed.pairs[0].shortPrice],
    ['rpi', 'MARKET', 'partial', '10.08']);

  // Pure delayed FOK repair on Binance ordinary Maker keeps hedgeOrderType=undefined & fokRepair='full'
  const b3 = '55555555-6666-7777-8888-999999999999';
  const pureFok = analyzeCrossExHistory([
    makeOrder({ id: 'pf-g', tif: 'POC', text: 'koru-m-' + b3, venue: 'GATE', side: 'BUY', qty: '4', filled: '4', average: '10', fee: '0', feeCoin: 'USDT', at: T0 }),
    makeOrder({ id: 'pf-h', tif: 'FOK', text: 'koru-h-' + b3 + '-0000000000000001', venue: 'BINANCE', side: 'SELL', qty: '4', filled: '4', price: '10.02', average: '10.02', fee: '0.01', feeCoin: 'USDT', at: T0 + 60000 }),
  ], []);
  assert.equal(pureFok.pairs.length, 1);
  assert.deepEqual([pureFok.pairs[0].mode, pureFok.pairs[0].hedgeOrderType, pureFok.pairs[0].fokRepair],
    ['maker', undefined, 'full']);

  // Legacy Binance LIMIT/IOC and OKX LIMIT/IOC keep hedgeOrderType='LIMIT'
  const legacy = analyzeCrossExHistory([makerGate, { ...mkt1, orderType: undefined, price: '10.05' }, { ...mkt2, orderType: undefined, price: '10.1' }], []);
  assert.equal(legacy.pairs[0]?.hedgeOrderType, 'LIMIT');
  const okxLegacy = analyzeCrossExHistory([
    makerGate,
    { ...mkt1, venue: 'OKX', orderType: undefined, price: '10.05' },
    { ...mkt2, venue: 'OKX', orderType: undefined, price: '10.1' },
  ], []);
  assert.equal(okxLegacy.pairs[0]?.hedgeOrderType, 'LIMIT');

  // Reject unverified MARKET (missing tif), OKX MARKET, Gate MARKET, and never time-guess textless MARKET into FOK
  for (const bad of [
    [{ ...makerGate }, { ...mkt1, tif: undefined }, { ...mkt2 }],
    [{ ...makerGate }, { ...mkt1, venue: 'OKX' as const }, { ...mkt2, venue: 'OKX' as const }],
    [{ ...makerGate, orderType: 'MARKET' as const, price: '' }, mkt1, mkt2],
    [
      makeOrder({ id: 'fg', venue: 'GATE', side: 'BUY', text: 'koru-f-11111111-1111-1111-1111-111111111111', at: T0 }),
      makeOrder({ id: 'fm', orderType: 'MARKET', tif: undefined, venue: 'BINANCE', side: 'SELL', text: '', price: '', average: '10.05', at: T0 + 10 }),
    ],
  ]) {
    assert.equal(analyzeCrossExHistory(bad, []).pairs.length, 0);
  }
});

test('truncatedTailByVenue 按场所独立保护截断尾部，避免已完结场所掩盖未完结场所尾单', () => {
  const bnOld = makeTrade({ id: 'bn-old', venue: 'BINANCE', side: 'SELL', at: T0 - 10_000_000, text: 'cx-bn-old' });
  const gateTail = makeTrade({ id: 'g-tail', venue: 'GATE', side: 'BUY', at: T0, text: 'cx-g-tail' });
  const gateNew = makeTrade({ id: 'g-new', venue: 'GATE', side: 'BUY', at: T0 + 20_000, text: 'cx-g-new' });

  const perVenue = analyzeCrossExHistory([], [bnOld, gateTail, gateNew], {
    tradesTruncated: true,
    truncatedTailByVenue: { GATE: T0 },
  });
  const byId = new Map(perVenue.unmatched.map(u => [u.text, u.reason]));
  assert.equal(byId.get('cx-bn-old'), 'unpaired');
  assert.equal(byId.get('cx-g-tail'), 'truncated-boundary');
  assert.equal(byId.get('cx-g-new'), 'unpaired');

  // Legacy global fallback keeps minKoruTradeAt behavior when truncatedTailByVenue is omitted
  const legacy = analyzeCrossExHistory([], [bnOld, gateTail, gateNew], { tradesTruncated: true });
  const legacyById = new Map(legacy.unmatched.map(u => [u.text, u.reason]));
  assert.equal(legacyById.get('cx-bn-old'), 'truncated-boundary');
  assert.equal(legacyById.get('cx-g-tail'), 'unpaired');
  assert.equal(legacyById.get('cx-g-new'), 'unpaired');
});

test('P2-9: 非终态订单即便当前 100 条逐笔恰凑齐已成交量，手续费与汇总仍统一标记 complete=false', () => {
  const partial = makeOrder({
    id: 'nt-1', venue: 'GATE', side: 'BUY', qty: '10', filled: '4', average: '10',
    status: 'PARTIALLY_FILLED', terminal: false, fee: '0.02', feeCoin: 'USDT', at: T0,
  });
  const fills = [
    makeTrade({ id: 'nt-t1', orderId: 'nt-1', venue: 'GATE', side: 'BUY', qty: '1.5', price: '10', fee: '0.0075', feeCoin: 'USDT', at: T0 }),
    makeTrade({ id: 'nt-t2', orderId: 'nt-1', venue: 'GATE', side: 'BUY', qty: '2.5', price: '10', fee: '0.0125', feeCoin: 'USDT', at: T0 + 10 }),
  ];

  const nonTerminal = analyzeCrossExHistory([partial], fills);
  assert.equal(nonTerminal.pairs.length, 0);
  assert.equal(nonTerminal.unmatched.length, 1);
  assert.equal(nonTerminal.unmatched[0].reason, 'non-terminal');
  assert.equal(nonTerminal.unmatched[0].incomplete, true);
  assert.equal(nonTerminal.unmatched[0].fee.complete, false);
  assert.deepEqual(nonTerminal.unmatched[0].fee.byCoin, { USDT: '0.02' });
  assert.equal(nonTerminal.orderFees.get(historyRowKey(partial))?.complete, false);
  assert.deepEqual(nonTerminal.orderFees.get(historyRowKey(partial))?.byCoin, { USDT: '0.02' });
  assert.equal(nonTerminal.summary.unmatchedFees.complete, false);
  assert.equal(nonTerminal.summary.allFees.complete, false);

  // 对照：完全相同的逐笔若订单已终态，则 complete 为 true
  const terminal = analyzeCrossExHistory([{ ...partial, status: 'CANCELLED', terminal: true }], fills);
  assert.equal(terminal.orderFees.get(historyRowKey(partial))?.complete, true);
  assert.equal(terminal.unmatched[0].fee.complete, true);
  assert.equal(terminal.summary.allFees.complete, true);
});

test('cx- 前缀与非 GATE Maker 腿（makerLeg=B）按批次精确配对，不截断 UUID、不误认 GATE 为 Maker', () => {
  const id = '12345678-1234-4234-8234-1234567890ab';
  const bnMakerOpen = makeOrder({
    id: 'cxm-1', venue: 'BINANCE', side: 'SELL', tif: 'POC', text: `cx-m-${id}`,
    qty: '10', filled: '10', average: '10.1', price: '10.1', reduceOnly: false, fee: '-0.02', feeCoin: 'USDT', at: T0,
  });
  const gateIocOpen = makeOrder({
    id: 'cxi-1', venue: 'GATE', side: 'BUY', tif: 'IOC', text: `cx-i-${id}-abcdef0123456789`,
    qty: '10', filled: '10', average: '10.0', price: '10.05', reduceOnly: false, fee: '0.05', feeCoin: 'USDT', at: T0 + 100,
  });
  const resOpen = analyzeCrossExHistory([bnMakerOpen, gateIocOpen], []);
  assert.equal(resOpen.pairs.length, 1);
  assert.equal(resOpen.pairs[0]?.action, 'open');
  assert.equal(resOpen.pairs[0]?.mode, 'maker');
  assert.equal(resOpen.pairs[0]?.shortVenue, 'BINANCE');
  assert.equal(resOpen.pairs[0]?.hedgeOrderType, 'LIMIT');
  assert.equal(resOpen.unmatched.length, 0);

  // cx-f- / cx-h- 同样不截断 UUID
  const idFok = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const fokRes = analyzeCrossExHistory([
    makeOrder({ id: 'cxf-1', venue: 'GATE', side: 'SELL', tif: 'FOK', text: `cx-f-${idFok}`, qty: '5', filled: '5', average: '10.2', price: '10.1', reduceOnly: true, at: T0 }),
    makeOrder({ id: 'cxh-1', venue: 'OKX', side: 'BUY', tif: 'FOK', text: `cx-h-${idFok}-0123456789abcdef`, qty: '5', filled: '5', average: '10.1', price: '10.2', reduceOnly: true, at: T0 + 50 }),
  ], []);
  assert.equal(fokRes.pairs.length, 1);
  assert.equal(fokRes.pairs[0]?.action, 'close');
  assert.equal(fokRes.pairs[0]?.shortVenue, 'OKX');

  // 异量不误配对
  const mismatch = analyzeCrossExHistory([bnMakerOpen, { ...gateIocOpen, qty: '60', filled: '60' }], []);
  assert.equal(mismatch.pairs.length, 0);
  assert.equal(mismatch.unmatched.length, 2);

  // makerLeg=B 平仓 + cx-r- + cx-h- fokRepair
  const idClose = '33333333-3333-4333-8333-333333333333';
  const rpiCloseRes = analyzeCrossExHistory([
    makeOrder({ id: 'cxrc-1', venue: 'OKX', side: 'BUY', tif: 'RPI', text: `cx-r-${idClose}`, qty: '4', filled: '4', average: '10.0', price: '10.0', reduceOnly: true, at: T0 }),
    makeOrder({ id: 'cxhc-1', venue: 'GATE', side: 'SELL', tif: 'FOK', text: `cx-h-${idClose}-1111222233334444`, qty: '4', filled: '4', average: '10.2', price: '10.1', reduceOnly: true, at: T0 + 20 }),
  ], []);
  assert.equal(rpiCloseRes.pairs.length, 1);
  assert.equal(rpiCloseRes.pairs[0]?.action, 'close');
  assert.equal(rpiCloseRes.pairs[0]?.mode, 'rpi');
  assert.equal(rpiCloseRes.pairs[0]?.fokRepair, 'full');
  assert.equal(rpiCloseRes.pairs[0]?.shortVenue, 'OKX');

  // 非 GATE cx-f- + GATE cx-h- 双 FOK 不误选 GATE 为首腿；异标的（KORU vs EWY）不误配
  const idRevFok = '44444444-4444-4444-8444-444444444444';
  const revFokRes = analyzeCrossExHistory([
    makeOrder({ id: 'rf-1', venue: 'BINANCE', side: 'SELL', tif: 'FOK', text: `cx-f-${idRevFok}`, qty: '5', filled: '5', average: '10.2', price: '10.1', reduceOnly: false, at: T0 }),
    makeOrder({ id: 'rf-2', venue: 'GATE', side: 'BUY', tif: 'FOK', text: `cx-h-${idRevFok}-5555666677778888`, qty: '5', filled: '5', average: '10.0', price: '10.1', reduceOnly: false, at: T0 + 30 }),
  ], []);
  assert.equal(revFokRes.pairs.length, 1);
  assert.equal(revFokRes.pairs[0]?.action, 'open');
  assert.equal(revFokRes.pairs[0]?.shortVenue, 'BINANCE');

  const diffBase = analyzeCrossExHistory([
    { ...bnMakerOpen, symbol: 'BINANCE_FUTURE_KORU_USDT' },
    { ...gateIocOpen, symbol: 'GATE_FUTURE_EWY_USDT' },
  ], []);
  assert.equal(diffBase.pairs.length, 0);
});

test('P1-17 回归：历史配对还原 legacy symbol、强校 base+quote 一致、时间回退按币种分桶且非 USDT 计价币不按 USDT 汇总', () => {
  // 1. 无 symbol 的 legacy 订单与明确 EWY 同量异标的订单不误配（时间回退 & 关联均拦截）
  const legacyNoSym = makeOrder({
    id: 'p17-1', venue: 'GATE', side: 'BUY', qty: '10', filled: '10', average: '10',
    fee: '0.02', feeCoin: 'USDT', at: T0,
  });
  const ewySameQty = makeOrder({
    id: 'p17-2', venue: 'BINANCE', side: 'SELL', symbol: 'BINANCE_FUTURE_EWY_USDT',
    qty: '10', filled: '10', average: '10.1', fee: '0.02', feeCoin: 'USDT', at: T0 + 50,
  });
  const diffBaseFallback = analyzeCrossExHistory([legacyNoSym, ewySameQty], []);
  assert.equal(diffBaseFallback.pairs.length, 0);
  assert.equal(diffBaseFallback.unmatched.length, 2);

  // 2. 同标的但异计价币（USDT vs USDC）无论批次关联还是时间回退均拒绝配对
  const bid = '55555555-6666-4777-8888-999999999999';
  const crossQuoteLinked = analyzeCrossExHistory([
    makeOrder({ id: 'p17-q1', venue: 'GATE', symbol: 'GATE_FUTURE_EWY_USDT', side: 'BUY', tif: 'POC', text: `cx-m-${bid}`, qty: '10', filled: '10', average: '50', fee: '0.05', feeCoin: 'USDT', at: T0 }),
    makeOrder({ id: 'p17-q2', venue: 'BYBIT', symbol: 'BYBIT_FUTURE_EWY_USDC', side: 'SELL', tif: 'IOC', text: `cx-i-${bid}-0123456789abcdef`, qty: '10', filled: '10', average: '50.1', fee: '0.05', feeCoin: 'USDC', at: T0 + 100 }),
  ], []);
  assert.equal(crossQuoteLinked.pairs.length, 0);
  assert.equal(crossQuoteLinked.unmatched.length, 2);

  const crossQuoteTime = analyzeCrossExHistory([
    makeOrder({ id: 'p17-t1', venue: 'GATE', symbol: 'GATE_FUTURE_EWY_USDT', side: 'BUY', qty: '10', filled: '10', average: '50', at: T0 }),
    makeOrder({ id: 'p17-t2', venue: 'BYBIT', symbol: 'BYBIT_FUTURE_EWY_USDC', side: 'SELL', qty: '10', filled: '10', average: '50.1', at: T0 + 100 }),
  ], []);
  assert.equal(crossQuoteTime.pairs.length, 0);

  // 3. 双腿同为 USDC 计价可正常配对，但 costUnavailableReason = 'non-usdt-quote' 且不按 USDT 汇总 totalCostUsdt / totalSpreadLoss
  const bidUsdc = '66666666-7777-4888-9999-aaaaaaaaaaaa';
  const usdcPairRes = analyzeCrossExHistory([
    makeOrder({ id: 'p17-u1', venue: 'GATE', symbol: 'GATE_FUTURE_EWY_USDC', side: 'BUY', tif: 'POC', text: `cx-m-${bidUsdc}`, qty: '10', filled: '10', average: '50', fee: '0.05', feeCoin: 'USDC', at: T0 }),
    makeOrder({ id: 'p17-u2', venue: 'BINANCE', symbol: 'BINANCE_FUTURE_EWY_USDC', side: 'SELL', tif: 'IOC', text: `cx-i-${bidUsdc}-abcdef0123456789`, qty: '10', filled: '10', average: '50.2', fee: '0.05', feeCoin: 'USDC', at: T0 + 100 }),
  ], []);
  assert.equal(usdcPairRes.pairs.length, 1);
  assert.equal(usdcPairRes.pairs[0].costUnavailableReason, 'non-usdt-quote');
  assert.equal(usdcPairRes.pairs[0].totalCostUsdt, null);
  assert.equal(usdcPairRes.summary.totalCostUsdt, null);
  assert.equal(usdcPairRes.summary.totalSpreadLoss, null);
  assert.equal(usdcPairRes.summary.totalSpreadPnl, null);

  // 4. text 匹配无 orderId 成交时，若 symbol 不一致标 inconsistent
  const textSymMismatch = analyzeCrossExHistory([
    makeOrder({ id: 'p17-tm1', venue: 'GATE', symbol: 'GATE_FUTURE_KORU_USDT', side: 'BUY', text: 'cx-same-txt', qty: '5', filled: '5', average: '10', at: T0 }),
  ], [
    makeTrade({ id: 'p17-tr1', venue: 'GATE', symbol: 'GATE_FUTURE_EWY_USDT', side: 'BUY', text: 'cx-same-txt', qty: '5', price: '10', at: T0 }),
  ]);
  assert.equal(textSymMismatch.unmatched.find(u => u.orderId === 'p17-tm1')?.reason, 'inconsistent');
});

test('R3 #88 P2-1: truncatedTailBySymbol 按合约精确标记 truncated-boundary，不被同场所更旧截断流收缩保护窗', () => {
  const koruTail = T0 + 50_000;
  const ewyTail = T0 + 1_000;
  const koruOrphan = makeTrade({
    id: 'tr-koru-tail', venue: 'BINANCE', symbol: 'BINANCE_FUTURE_KORU_USDT',
    side: 'SELL', text: 'cx-orphan-koru', qty: '5', price: '10', at: koruTail,
  });
  const ewyMid = makeTrade({
    id: 'tr-ewy-mid', venue: 'BINANCE', symbol: 'BINANCE_FUTURE_EWY_USDT',
    side: 'BUY', text: 'cx-orphan-ewy-mid', qty: '5', price: '50', at: T0 + 25_000,
  });
  const ewyTailTrade = makeTrade({
    id: 'tr-ewy-tail', venue: 'BINANCE', symbol: 'BINANCE_FUTURE_EWY_USDT',
    side: 'BUY', text: 'cx-orphan-ewy-tail', qty: '5', price: '50', at: ewyTail,
  });
  const res = analyzeCrossExHistory([], [koruOrphan, ewyMid, ewyTailTrade], {
    tradesTruncated: true,
    truncatedTailByVenue: { BINANCE: koruTail },
    truncatedTailBySymbol: {
      BINANCE_FUTURE_KORU_USDT: koruTail,
      BINANCE_FUTURE_EWY_USDT: ewyTail,
    },
  });
  assert.equal(
    res.unmatched.find(u => u.text === 'cx-orphan-koru')?.reason,
    'truncated-boundary',
    '较新截断的 KORU 尾成交必须标 truncated-boundary',
  );
  assert.equal(
    res.unmatched.find(u => u.text === 'cx-orphan-ewy-tail')?.reason,
    'truncated-boundary',
    '较旧截断的 EWY 尾成交必须标 truncated-boundary',
  );
  assert.notEqual(
    res.unmatched.find(u => u.text === 'cx-orphan-ewy-mid')?.reason,
    'truncated-boundary',
    '远新于 EWY 截断尾的 EWY 成交不得因 KORU 更晚截断被误标为 truncated-boundary',
  );
});
