import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ContractError } from '../src/contracts.ts';
import { flat } from '../src/crossex/ledger.ts';
import type { Quote } from '../src/crossex/market.ts';
import { openCrossEx, sessionScope } from '../src/crossex/service.ts';
import type { Order, Venue } from '../src/crossex/types.ts';

const subject = 'service-session';

async function fixture(t: TestContext) {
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
