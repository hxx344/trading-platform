// 剥头皮订单汇总统计（docs/dexspread.md 第 53 节）：同一自编号去重、延时拆分、IOC 没对上的越价与可成交路径、零成交开仓单。
import test from 'node:test';
import assert from 'node:assert/strict';
import type { ScalpClosedTrade, ScalpLiveOrder, ScalpLivePosition, ScalpOpenMiss } from '../src/varlighter/scalp-live.ts';
import { scalpOrderTiming, scalpStats } from '../src/varlighter/scalp-stats.ts';

const K1 = 'binance:NVDAUSDT|entropy:NVDA';
const K2 = 'binance:SNDKUSDT|entropy:SNDK';
const MISS = 'Order could not immediately match against any resting orders.';

const order = (clientId: number, patch: Partial<ScalpLiveOrder>): ScalpLiveOrder => ({
  role: 'open', side: 'buy', clientId, qty: 1, filledQty: 1, expectedPrice: 100, limitPrice: 100, avgPrice: 100, slippageBps: null,
  leadMoveBps: 5, signalAt: 0, sentAt: 0, ackAt: null, confirmAt: 0, confirmSource: 'sync', status: 'filled', ...patch,
});
const trade = (id: string, pairKey: string, netUsd: number, orders: ScalpLiveOrder[]): ScalpClosedTrade => ({
  id, pairKey, symbol: 'X', leadVenue: 'binance', entropySymbol: 'io:X', side: 'buy', openedAt: 0, closedAt: 1, qty: 1, entryPrice: 100, exitPrice: 100,
  notionalUsd: 100, grossUsd: netUsd, feesUsd: 0, netUsd, netBps: netUsd, reason: 'flip', estimated: false, orders,
});

test('剥头皮统计：自编号去重、延时拆分、没对上的越价与路径、成交分组与零成交开仓单', () => {
  const o1 = order(1, { sentAt: 1000, ackAt: 1700, prepMs: 2, httpMs: 700, slippageBps: 1.5 });
  const o2 = order(2, {
    role: 'flip', side: 'sell', filledQty: 0, avgPrice: null, status: MISS, sentAt: 2000, ackAt: 2600, prepMs: 4, httpMs: 600,
    quotes: { sent: { ent: [100.02, 100.04], lead: [100, 100.02] }, ack: { ent: [99.9, 99.95], lead: null } },
    path: [100.02, 100, 99.9, null],
  });
  const o3 = order(3, { role: 'flip', side: 'sell', sentAt: 3000, ackAt: 3800, prepMs: 6, httpMs: 800, slippageBps: -0.5 });
  const o4 = order(4, { role: 'close', side: 'buy', filledQty: 0, avgPrice: null, status: 'Insufficient margin', sentAt: 3900 });
  const o5 = order(5, { sentAt: 4000 });
  const o6 = order(6, { role: 'close', side: 'sell', sentAt: 5000 });
  const o7 = order(7, {
    filledQty: 0, avgPrice: null, status: MISS, limitPrice: 50, sentAt: 500,
    quotes: { sent: { ent: [49.98, 50], lead: null }, ack: { ent: [50.04, 50.05], lead: null } },
  });
  const trades = [trade('a', K1, -1, [o1, o2, o3]), trade('b', K2, 2, [o5, o6])];
  // 反手成交同时记在旧仓（成交记录 a）与新仓（在途持仓）上，自编号相同只算一笔。
  const positions = [{ pairKey: K1, orders: [{ ...o3 }, o4] }] as unknown as ScalpLivePosition[];
  const misses: ScalpOpenMiss[] = [{ pairKey: K2, order: o7 }, { pairKey: K2, order: o5 }, null as never];
  const matched = new Map([[1, 1500], [3, 3550], [2, 2100]]);
  const stats = scalpStats(trades, positions, clientId => {
    if (clientId === 5) throw new Error('boom');
    return matched.get(clientId) ?? null;
  }, misses);

  assert.equal(stats.historyTrades, 2);
  assert.equal(stats.activePositions, 1);
  assert.deepEqual(stats.openMisses, { n: 1, since: 500 }, '已在成交记录里的自编号不重复计入');
  const all = stats.all;
  assert.equal(all.from, 500);
  assert.equal(all.to, 5000);
  assert.deepEqual({ ...all.orders, fillRate: null }, {
    sent: 7, filled: 4, iocMiss: 2, otherZero: 1, fillRate: null,
    byRole: { open: { sent: 3, filled: 2 }, flip: { sent: 2, filled: 1 }, close: { sent: 2, filled: 1 } },
  });
  assert.ok(Math.abs(all.orders.fillRate! - 4 / 7) < 1e-12);
  assert.deepEqual(all.latency.prepMs, { n: 3, p50: 4, p90: 6, max: 6 });
  assert.deepEqual(all.latency.httpMs, { n: 3, p50: 700, p90: 800, max: 800 });
  assert.deepEqual(all.latency.sendToMatchMs, { n: 2, p50: 550, p90: 550, max: 550 }, '零成交订单即使查到成交时刻也不计');
  assert.deepEqual(all.latency.matchToAckMs, { n: 2, p50: 250, p90: 250, max: 250 });
  assert.equal(all.slippageBps.n, 2);
  assert.equal(all.slippageBps.mean, 0.5);
  assert.equal(all.miss.gapBps.n, 2);
  assert.ok(Math.abs(all.miss.gapBps.max! - 10) < 1e-6 && Math.abs(all.miss.gapBps.p50! - 10) < 1e-6);
  assert.deepEqual(all.miss.fillableAtMs, [{ ms: 0, n: 1, of: 1 }, { ms: 100, n: 1, of: 1 }, { ms: 200, n: 0, of: 1 }], '没有价的格不出现');
  assert.deepEqual(all.trades, { clean: { n: 1, netUsd: 2 }, withZeroFill: { n: 1, netUsd: -1 } });

  assert.deepEqual(Object.keys(stats.byPair), [K1, K2]);
  assert.equal(stats.byPair[K1]!.orders.sent, 4);
  assert.equal(stats.byPair[K1]!.orders.otherZero, 1);
  assert.equal(stats.byPair[K2]!.orders.sent, 3);
  assert.equal(stats.byPair[K2]!.orders.iocMiss, 1);
  assert.deepEqual(stats.byPair[K2]!.trades, { clean: { n: 1, netUsd: 2 }, withZeroFill: { n: 0, netUsd: 0 } });
  assert.deepEqual(stats.byPair[K2]!.latency.sendToMatchMs, { n: 0, p50: null, p90: null, max: null });
});

test('剥头皮统计：同一自编号先见到零成交记录、后见到成交记录时按成交算；空输入与脏数据不抛错', () => {
  const zero = order(9, { role: 'flip', filledQty: 0, status: MISS, sentAt: 10 });
  const filled = order(9, { role: 'flip', sentAt: 10, ackAt: 700 });
  const stats = scalpStats([trade('a', K1, 0, [zero])], [{ pairKey: K1, orders: [filled] }] as unknown as ScalpLivePosition[], () => 500);
  assert.equal(stats.all.orders.sent, 1);
  assert.equal(stats.all.orders.filled, 1);
  assert.equal(stats.all.orders.iocMiss, 0);
  assert.deepEqual(stats.all.latency.matchToAckMs, { n: 1, p50: 200, p90: 200, max: 200 });

  const empty = scalpStats([], [], () => null);
  assert.equal(empty.all.orders.sent, 0);
  assert.equal(empty.all.orders.fillRate, null);
  assert.equal(empty.all.from, null);
  assert.deepEqual(empty.byPair, {});
  assert.deepEqual(empty.openMisses, { n: 0, since: null });

  const dirty = scalpStats(
    [{ ...trade('a', K1, 1, []), orders: undefined as never }, trade('b', K1, 1, [null as never, { clientId: 'x' } as never, order(1, { path: 'bad' as never, quotes: {} as never, filledQty: 0, status: MISS })])],
    [{ pairKey: K1 }] as unknown as ScalpLivePosition[],
    () => null,
  );
  assert.equal(dirty.all.orders.sent, 1);
  assert.equal(dirty.all.orders.iocMiss, 1);
  assert.equal(dirty.all.miss.gapBps.n, 0);
  assert.deepEqual(dirty.all.trades, { clean: { n: 1, netUsd: 1 }, withZeroFill: { n: 1, netUsd: 1 } });
});

test('剥头皮订单延时拆分：没成交或没有成交时刻时三项都是 null', () => {
  const filled = order(1, { sentAt: 1000, ackAt: 1700 });
  assert.deepEqual(scalpOrderTiming(filled, 1450), { matchedAt: 1450, sendToMatchMs: 450, matchToAckMs: 250 });
  assert.deepEqual(scalpOrderTiming(filled, null), { matchedAt: null, sendToMatchMs: null, matchToAckMs: null });
  assert.deepEqual(scalpOrderTiming(order(2, { filledQty: 0, sentAt: 1000, ackAt: 1700 }), 1450), { matchedAt: null, sendToMatchMs: null, matchToAckMs: null });
  assert.deepEqual(scalpOrderTiming(order(3, { sentAt: 1000, ackAt: null }), 1450), { matchedAt: 1450, sendToMatchMs: 450, matchToAckMs: null });
});

test('剥头皮统计：订单带 iocMiss 标记时不看回报文字；认不出用途的订单只进合计', () => {
  const flagged = order(1, { role: 'flip', side: 'sell', filledQty: 0, avgPrice: null, status: '交易所换了说法', iocMiss: true, sentAt: 10 });
  const rejected = order(2, { role: 'flip', side: 'sell', filledQty: 0, avgPrice: null, status: '交易所换了说法', sentAt: 20 });
  const odd = order(3, { role: 'hedge' as never, sentAt: 30 });
  const protoRole = order(4, { role: 'constructor' as never, sentAt: 40 });
  const stats = scalpStats([trade('a', K1, 0, [flagged, rejected, odd, protoRole])], [], () => null);
  assert.equal(stats.all.orders.iocMiss, 1);
  assert.equal(stats.all.orders.otherZero, 1);
  assert.equal(stats.all.orders.sent, 4);
  assert.equal(stats.all.orders.filled, 2);
  assert.deepEqual(stats.all.orders.byRole, { open: { sent: 0, filled: 0 }, flip: { sent: 2, filled: 0 }, close: { sent: 0, filled: 0 } });
});
