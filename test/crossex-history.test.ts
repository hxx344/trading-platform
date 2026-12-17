import assert from 'node:assert/strict';
import test from 'node:test';
import { analyzeCrossExHistory, combineFeeSummaries } from '../src/crossex/history.ts';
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
  assert.deepEqual(res.orderFees.get('1')?.byCoin, { USDT: '0.015' });
  assert.equal(res.orderFees.get('1')?.complete, true);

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
  assert.equal(pair.sellNotional, '100.2');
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
