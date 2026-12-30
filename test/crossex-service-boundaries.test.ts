import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ContractError } from '../src/contracts.ts';
import { createClient } from '../src/crossex/client.ts';
import { flat } from '../src/crossex/ledger.ts';
import type { Quote } from '../src/crossex/market.ts';
import { openCrossEx, sessionScope } from '../src/crossex/service.ts';
import type { CrossExClient, Order, Venue } from '../src/crossex/types.ts';

const subject = 'service-session';

async function fixture(t: TestContext, historyPage?: CrossExClient['historyPage']) {
  const dir = mkdtempSync(join(tmpdir(), 'tp-cx-service-'));
  const at = 1_797_512_500_000;
  const offline = (venue: Venue): Quote => ({
    venue, at, bids: [], asks: [], bid: null, ask: null, mark: null, markAt: 0, funding: null, nextFunding: null,
    rule: null, ruleAt: 0, capacity: null, capacityAt: 0, capacityError: '离线', error: '离线',
  });
  const unexpected = async () => assert.fail('不应发送交易请求');
  const reads = { history: 0, account: 0, duringHistory: async () => {} };
  const service = openCrossEx({
    dir, assertWriter() {}, now: () => at, holdLocks: async () => ({ release() {} }),
    market: { async read(short) { return { gate: offline('GATE'), short: offline(short) }; } },
    clientFactory: () => ({
      historyPage,
      async account() {
        reads.account++;
        return {
          uid: '42', at, available: '100000', equity: '100000', initialMargin: '0', positions: flat(), openOrders: [], risks: {},
          leverage: { GATE: '25', BINANCE: '20', OKX: '12' }, openBlocked: null,
        };
      },
      async history() {
        const id = String(++reads.history);
        await reads.duringHistory();
        const order: Order = { id, venue: 'GATE', side: 'BUY', qty: '1', price: '10', at, reduceOnly: false,
          text: 'fixture-' + id, status: 'FILLED', terminal: true, filled: '1', average: '10' };
        return { orders: [order], trades: [{ id, orderId: id, venue: 'GATE', side: 'BUY', qty: '1', price: '10', at }],
          ordersTruncated: true, tradesTruncated: true };
      },
      place: unexpected, lookup: unexpected, proveMissing: unexpected, setLeverage: unexpected,
    }),
  });
  t.after(() => { service.close(); rmSync(dir, { recursive: true, force: true }); });
  await service.command('setup', { requestId: 'connect', confirm: true, credentials: { key: 'test-key', secret: 'test-secret' },
    bindingVersion: service.readonlyState().bindingVersion }, subject);
  const disable = (requestId: string) => service.command('rebalance-config', {
    requestId, confirm: true, sessionScope: sessionScope(subject), config: { enabled: false, intervalMin: 30 },
  }, subject);
  return { service, reads, disable };
}

test('CX-HISTORY 委托与成交分页沿用已报总数，缺头空页或短页不能误报完整', async t => {
  const page = { full: 1, first: 105 as number | null, last: null as number | null, tail: 0, overlap: 0, split: false };
  const api = createClient({ key: 'test-key', secret: 'test-secret' }, async url => {
    const { searchParams, pathname } = new URL(String(url));
    const symbol = searchParams.get('symbol');
    if (symbol !== 'GATE_FUTURE_KORU_USDT') return Response.json([]);
    const n = Number(searchParams.get('page'));
    const trade = pathname.endsWith('history_trades');
    const first = page.split && trade ? 103 : page.first;
    const total = n === 1 ? first : n > page.full ? page.last : null;
    const length = n <= page.full ? 100 : n === page.full + 1 ? page.tail : 0;
    const rows = Array.from({ length }, (_, i) => {
      const seq = (n - 1) * 100 + i + 1 - (n > page.full ? page.overlap : 0);
      const order_id = String(seq), time = String(1_797_512_500_000 - seq);
      const row = { user_id: '42', symbol, order_id, side: 'BUY', qty: '1', price: '10', create_time: time };
      return trade ? { ...row, transaction_id: order_id }
        : { ...row, text: 'fixture-' + order_id, state: 'FILLED', executed_qty: '1', executed_avg_price: '10',
          reduce_only: 'false', update_time: time };
    });
    return Response.json(rows, { headers: total === null ? {} : { 'x-pagination-total': String(total) } });
  }, undefined, '42');
  const { service } = await fixture(t, api.historyPage);
  for (const [name, first, last, tail, overlap, reason] of [
    ['空页', 105, null, 0, 0, 'pagination-mismatch'],
    ['短页', 105, null, 3, 0, 'pagination-mismatch'],
    ['完整', 105, null, 5, 0, null],
    ['尾页才报告总数', null, 105, 5, 0, null],
    ['重复一条', 105, null, 5, 1, 'pagination-mismatch'],
    ['整页重复', 200, null, 100, 100, 'no-progress'],
    ['超过已知总数', 105, null, 6, 0, 'pagination-mismatch'],
    ['总数缩小', 105, 103, 3, 0, 'pagination-mismatch'],
    ['总数增大', 105, 106, 6, 0, 'pagination-mismatch'],
    ['满页后空页', 100, null, 0, 0, null],
    ['无头空页', null, null, 0, 0, null],
    ['无头短页', null, null, 3, 0, null],
    ['无头部分重叠', null, null, 5, 2, null],
  ] as const) {
    await t.test(name, async () => {
      Object.assign(page, { first, last, tail, overlap });
      const result = await service.history({ refresh: true }, subject);
      const streams = result.streams.filter(s => s.venue === 'GATE');
      assert.deepEqual(streams.map(s => s.kind), ['orders', 'trades']);
      for (const s of streams) {
        assert.equal(s.error, null);
        assert.equal(s.reportedTotal, first ?? last);
        assert.equal(s.loadedRows, 100 + tail - overlap);
        assert.equal(s.complete, reason === null);
        assert.equal(s.truncatedReason, reason);
        assert.equal(s.overlapDetected, overlap > 0);
      }
      assert.equal(result.complete, reason === null);
      assert.equal(result.canLoadMore, false);
      assert.equal(result.totalItems, 100 + tail - overlap);
    });
  }
  Object.assign(page, { first: 105, tail: 3, overlap: 0, split: true });
  const split = await service.history({ refresh: true }, subject);
  assert.deepEqual(split.streams.filter(s => s.venue === 'GATE').map(s => [s.kind, s.reportedTotal, s.complete]),
    [['orders', 105, false], ['trades', 103, true]]);
  assert.equal(split.complete, false);

  Object.assign(page, { full: 5, first: 505, split: false });
  const batch = await service.history({ refresh: true }, subject);
  assert.equal(batch.canLoadMore, true);
  const more = await service.history({ loadMore: true }, subject);
  assert.equal(more.totalItems, 503);
  assert.equal(more.complete, false);
  for (const s of more.streams.filter(s => s.venue === 'GATE')) {
    assert.equal(s.reportedTotal, 505);
    assert.equal(s.truncatedReason, 'pagination-mismatch');
  }
});

test('CrossEx 连续两次读取遇修订变更，清空旧账户、委托和逐笔，下一轮重新加载', async t => {
  const { service, reads, disable } = await fixture(t);
  const before = reads.account;
  reads.duringHistory = async () => { if (reads.history <= 2) await disable('change-' + reads.history); };
  const state = await service.state('BINANCE', subject);
  assert.equal(reads.history, 2);
  assert.equal(reads.account - before, 2);
  assert.equal(state.account, null);
  assert.equal(state.accountError, '任务或账户正在变化，等待最新现场');
  assert.equal(state.leverageBlocked, state.accountError);
  assert.equal(state.historyError, state.accountError);
  assert.equal(state.historyLoaded, false);
  assert.deepEqual(state.orders, []);
  assert.deepEqual(state.trades, []);
  assert.equal(state.ordersTruncated, false);
  assert.equal(state.tradesTruncated, false);
  const next = await service.state('BINANCE', subject);
  assert.equal(next.account?.uid, '42');
  assert.equal(next.historyLoaded, true);
  assert.deepEqual(next.orders.map(o => o.id), ['3']);
  assert.deepEqual(next.trades.map(o => o.id), ['3']);
});

test('CrossEx 同步配置受理不跨额外微任务，调度互斥和请求号各自按原时序释放', async t => {
  const { service, disable } = await fixture(t);
  const revision = service.readonlyState().revision;
  const requestId = 'sync-disable';
  const state = () => service.status('rebalance-config', requestId, subject).state;
  const pending = disable(requestId);
  assert.equal(state(), 'unknown');
  assert.equal(service.readonlyState().revision, revision);
  await Promise.resolve();
  assert.equal(service.readonlyState().revision, revision + 1);
  assert.equal(service.readonlyState().commanding, false);
  assert.equal(state(), 'unknown');
  await Promise.resolve();
  assert.equal(state(), 'accepted');
  const receipt = await pending;
  const replay = { requestId, confirm: true, sessionScope: sessionScope(subject), config: { intervalMin: 30, enabled: false } };
  assert.deepEqual(await service.command('rebalance-config', replay, subject), receipt);
  await assert.rejects(service.command('rebalance-config', { ...replay, config: { ...replay.config, intervalMin: 31 } }, subject),
    (error: ContractError) => error.code === 'request_reused');
  await assert.rejects(service.command('rebalance-config', replay, 'other-session'), /登录会话已变化/);
  assert.equal(service.readonlyState().revision, revision + 1);
});
