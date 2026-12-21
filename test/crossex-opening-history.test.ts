import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createOpeningScan } from '../src/crossex/opening-history.ts';
import { canReadOpeningHistory } from '../src/crossex/pair.ts';
import type { CrossExClient, HistoryKind, HistoryPageReply, Job, Order, Trade, Venue } from '../src/crossex/types.ts';

const job: Job = {
  id: 'opening', plan: { mode: 'maker', action: 'open', short: 'BINANCE', qty: '1000', slice: '200',
    intervalSec: 1, spreadBps: '0', slippageBps: '10', capital: '100000', gateLeverage: '25',
    shortLeverage: '20', feeBps: '5', dividend: '0' },
  done: '1000', status: 'completed', message: '', batches: 7, nextAt: null, createdAt: 1,
  validUntil: 100000, updatedAt: 2000, pending: null, lastOrders: [],
};
const orders = [200, 200, 200, 160, 80, 80, 80].flatMap((size, i): Order[] => {
  const batch = '33333333-4444-5555-6666-77777777777' + i;
  const common = { terminal: true, status: 'FILLED', reduceOnly: false, at: 1000 + 10 * i, id: String(i + 1),
    qty: String(size), filled: String(size) };
  return [
    { ...common, venue: 'GATE', side: 'BUY', tif: 'POC', price: '10', average: '10', text: 'koru-m-' + batch },
    { ...common, venue: 'BINANCE', side: 'SELL', tif: 'IOC', orderType: 'MARKET', price: '', average: '10.02',
      text: 'koru-i-' + batch + '-0123456789abcdef' },
  ];
});

function fills(venue: Venue): Trade[] {
  const gate = venue === 'GATE';
  return orders.filter(o => o.venue === venue).flatMap(o => Array.from({ length: Number(o.filled) / 8 }, (_, i) => ({
    venue, id: o.id + '-' + i, orderId: i ? o.id : undefined, text: i ? undefined : o.text, qty: '8',
    price: gate ? '10' : '10.01', side: o.side, at: o.at, fee: gate ? '-0.001' : '0.003', feeCoin: 'USDT',
  })));
}

function reply(rows: (Order | Trade)[]): HistoryPageReply {
  return { rows, rawCount: rows.length, foreignVenueCount: 0, nonKoruCount: 0,
    headers: { total: null, offset: null, limit: null, headerInvalid: false, hasContentRange: false } };
}

const fake = (reader: (kind: HistoryKind, venue: Venue, page: number) => HistoryPageReply) =>
  ({ historyPage: async (kind: HistoryKind, venue: Venue, page: number) => reader(kind, venue, page) }) as CrossExClient;
const current = () => true;

test('开仓自动补查按合约和原单逐个核对，七批 Maker 分页去重，按实际成交计价并保留返佣', async () => {
  const calls: string[] = [];
  const api = fake((kind, venue, page) => {
    assert.equal(kind, 'trades');
    calls.push(venue + page);
    const rows = fills(venue);
    const unrelated = Array.from({ length: 500 }, (_, i) => ({ ...rows[2], id: 'old' + i, orderId: 'other', fee: '99' }));
    const list = [...(venue === 'GATE' ? unrelated : []), ...rows.slice(0, 100), rows[99], ...rows.slice(100)];
    return reply(list.slice(100 * (page - 1), 100 * page));
  });
  const scan = createOpeningScan(job, orders);
  await scan.advance(api, current, Date.now);
  const pending = scan.result('a', 1);
  assert.ok(pending.more);
  assert.equal(pending.coveredOrders, 7);
  assert.equal(pending.summary, null);
  assert.equal(pending.trades.length, 0);
  await scan.advance(api, current, Date.now);
  const done = scan.result('a', 1);
  assert.equal(done.issue, null);
  assert.deepEqual([done.tradeCount, done.coveredOrders, done.orderCount, done.pages], [250, 14, 14, 5]);
  assert.equal(done.summary?.pairedCount, 7);
  assert.equal(done.summary?.pairedQty, '1000');
  assert.equal(done.summary?.totalSpreadLoss, '-10');
  assert.equal(done.summary?.weightedSpreadBps, '10');
  assert.equal(done.summary?.pairedFees.byCoin.USDT, '0.25');
  assert.equal(done.summary?.totalCostUsdt, '-9.75');
  const all = Array.from({ length: 5 }, (_, i) => scan.result('a', i + 1).trades).flat();
  assert.equal(new Set(all.map(t => t.venue + t.id)).size, 250);
  assert.ok(all.every(t => t.orderId && t.orderId !== 'other'));
  assert.equal(calls.length, 9);
});

test('开仓缺手续费时按终态委托补费，不叠加；缺逐笔或币种未核清时标注暂计、保留缺口', async () => {
  for (const mode of ['fee', 'missing', 'partial', 'multi']) {
    const scan = createOpeningScan(job, orders);
    const api = fake((kind, venue) => {
      if (kind === 'orders') return reply(mode === 'missing' ? [] : orders.filter(o => o.venue === venue)
        .map(o => ({ ...o, fee: '0.1', feeCoin: 'USDT' })));
      return reply(orders.filter(o => o.venue === venue).map((o, i) => ({
        venue, id: o.id, orderId: o.id, qty: mode === 'partial' && !i ? '10' : o.qty, side: o.side,
        at: o.at, price: o.average!, fee: mode === 'multi' || i ? '0.1' : undefined,
        feeCoin: mode === 'multi' && !i ? 'BNB' : 'USDT',
      })));
    });
    await scan.advance(api, current, Date.now);
    const result = scan.result('a', 1);
    assert.equal(result.more, false);
    if (mode === 'missing') {
      assert.equal(result.summary?.totalCostUsdt, null);
      assert.match(result.issue!, /手续费/);
      assert.ok(result.retryable);
    } else if (mode === 'multi') {
      assert.equal(result.summary?.totalCostUsdt, null);
      assert.equal(result.summary?.pairedFees.byCoin.BNB, '0.2');
    } else {
      assert.equal(result.summary?.pairedFees.byCoin.USDT, '1.4');
      assert.equal(result.summary?.totalCostUsdt, '-18.6');
      if (mode === 'partial') assert.match(result.issue!, /未补齐/);
      else assert.equal(result.issue, null);
    }
  }
});

test('开仓补查拒绝无效原单、成交冲突和失效任务，分页异常有界停止', async () => {
  assert.ok(canReadOpeningHistory(job));
  assert.ok(!canReadOpeningHistory({ ...job, status: 'running' }));
  assert.ok(!canReadOpeningHistory({ ...job, plan: { ...job.plan, action: 'close' } }));
  assert.throws(() => createOpeningScan(job, orders.slice(1)), /记录不全/);
  assert.throws(() => createOpeningScan(job, [...orders, orders[0]]), /不一致/);
  for (const bad of [{ orderId: 'other' }, { qty: '9999' }, { side: 'SELL' as const }]) {
    const scan = createOpeningScan(job, orders);
    await assert.rejects(scan.advance(fake((_, venue) => reply([{ ...fills(venue)[0], ...bad }])), current, Date.now), /不一致/);
  }
  await assert.rejects(createOpeningScan(job, orders).advance(fake(() => reply([])), () => false, Date.now), /任务已变化/);
  const scan = createOpeningScan(job, orders);
  await scan.advance(fake((_, venue) => reply(fills(venue).slice(0, 100))), current, Date.now);
  assert.match(scan.result('a', 1).issue!, /没有新增/);
  const invalid = createOpeningScan(job, orders);
  await invalid.advance(fake(() => ({ ...reply([]), foreignVenueCount: 1 })), current, Date.now);
  assert.match(invalid.result('a', 1).issue!, /分页信息/);
});
