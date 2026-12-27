import assert from 'node:assert/strict';
import test from 'node:test';
import { readFundingHistory } from '../src/crossex/funding-history.ts';
import { legacyKoruPair, pairKey } from '../src/crossex/pair.ts';

const pair = legacyKoruPair('BINANCE'), uid = '7878787878';
const start = 1780000000000, period = start + 100000;
const legs = [pair.legA, pair.legB];
const bill = (id: string, i: number, change: string, at = period) => ({
  id, user_id: uid, coin: 'USDT', statement_type: 'FUNDING_FEE', change, symbol: legs[i]!.symbol,
  exchange_type: legs[i]!.venue, business_id: (101 + i) + '_' + at, create_time: String(at + i + 1234),
});
function example(bills: Record<string, unknown>[]) {
  const records = [false, true].flatMap((close, n) => legs.map(({ venue, symbol }, i) => ({
    jobId: 'job' + n, rowid: 1 + n * 2 + i,
    order: { venue, symbol, terminal: true, reduceOnly: close, filled: '10', side: close === !!i ? 'BUY' : 'SELL',
      at: close ? start + 980000 : start + 100 },
  })));
  const closed = legs.map(({ symbol, side }, i) => ({
    user_id: uid, symbol, position_id: String(101 + i), closed_type: 'COMPLETE_CLOSED',
    position_side: side, create_time: String(start), update_time: String(start + 990000), closed_qty: '10',
  }));
  const headers = { total: null as number | null, limit: null as number | null, offset: null as number | null,
    headerInvalid: false, hasContentRange: false };
  const ledger = { bindingVersion: 'test', binding: { uid }, bindingExecFloor: 0 };
  const executions = new Map([['primary', records]]);
  const api = { fundingPage: async (_from: number, _to: number, _page: number, symbol?: string) => ({
    rows: symbol ? closed.filter(c => c.symbol === symbol) : bills, headers,
  }) };
  const read = () => readFundingHistory({ api, pair, ledger, scope: 'primary', account: null,
    executions, from: start + 200, to: start + 1000000, check() {} } as unknown as Parameters<typeof readFundingHistory>[0]);
  return { records, closed, executions, ledger, headers, read };
}

test('历史已平仓按两腿确证，跨秒入账按实际结算期合并，异期和异币保留，缺期次单列', async () => {
  const b = { ...bill('2', 1, '-0.03'), symbol: undefined, business_id: '102_' + period / 1000 };
  const f = example([bill('1', 0, '0.1'), b, bill('3', 1, '-0.2', period + 360000),
    { ...bill('4', 1, '0.75'), coin: 'USDC' }, { ...bill('5', 0, '-0.01'), business_id: '101' }]);
  const history = await f.read();
  assert.equal(history.key, pairKey(pair));
  assert.equal(history.complete, true);
  assert.equal(history.unassigned, 0);
  assert.deepEqual(history.total, { USDT: '-0.14', USDC: '0.75' });
  assert.equal(history.periods.length, 3);
  assert.deepEqual(history.periods[0]!.a, {});
  assert.equal(history.periods[1]!.settlement, false);
  assert.deepEqual(history.periods[2], {
    at: period, settlement: true, recordedAt: period + 1235, verified: true,
    a: { USDT: '0.1' }, b: { USDT: '-0.03', USDC: '0.75' }, net: { USDT: '0.07', USDC: '0.75' },
  });
  assert.doesNotMatch(JSON.stringify(history), /7878787878|business_id|position_id/);
});

test('旧绑定、跨组共用、无终态、残缺腿、错方向和生命周期不符的流水不计入配对', async () => {
  for (const change of [
    (f: Example) => { f.ledger.bindingExecFloor = 2; },
    (f: Example) => { f.executions.set('another', [f.records[0]!]); },
    (f: Example) => { f.records[0]!.order.terminal = false; },
    (f: Example) => { f.records[1]!.order.side = 'BUY'; },
    (f: Example) => { f.records.splice(1, 1); },
    (f: Example) => { f.closed[0]!.closed_qty = '11'; },
    (f: Example) => { f.closed[0]!.position_side = 'SHORT'; },
    (f: Example) => { f.closed[0]!.create_time = String(period + 1); },
  ]) {
    const f = example([bill('1', 0, '2'), { ...bill('3', 1, '-2'), symbol: undefined, business_id: 'unknown' }]);
    change(f);
    const history = await f.read();
    assert.deepEqual(history.total, {});
    assert.equal(history.unassigned, 1);
    assert.equal(history.unmapped, 1);
    assert.equal(history.periods[0]!.verified, false);
  }
});
type Example = ReturnType<typeof example>;

test('重复账单只计一次且提示不完整，分页卡住有上限，编号冲突、错账户和无效金额整批拒绝', async () => {
  const row = bill('1', 0, '0.31');
  const f = example([row, row]);
  const history = await f.read();
  assert.equal(history.complete, false);
  assert.deepEqual(history.total, { USDT: '0.31' });
  const repeated = example([row]);
  repeated.headers.limit = 1;
  assert.equal((await repeated.read()).complete, false);
  for (const extra of [{ change: '0.32' }, { user_id: '1' }, { change: 'NaN' }, { create_time: '1' }]) {
    await assert.rejects(example([row, { ...row, ...extra }]).read());
  }
});
