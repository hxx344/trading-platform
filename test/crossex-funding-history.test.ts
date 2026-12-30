import assert from 'node:assert/strict';
import test from 'node:test';
import { ReadFailure } from '../src/crossex/client.ts';
import { readFundingHistory } from '../src/crossex/funding-history.ts';
import { legacyKoruPair, pairKey } from '../src/crossex/pair.ts';
import type { PairConfig } from '../src/crossex/types.ts';

const pair = legacyKoruPair('BINANCE'), uid = '7878787878';
const start = 1780000000000, period = start + 100000;
const legs = [pair.legA, pair.legB];
const bill = (id: string, i: number, change: string, at = period) => ({
  id, user_id: uid, coin: 'USDT', statement_type: 'FUNDING_FEE', change, symbol: legs[i]!.symbol,
  exchange_type: legs[i]!.venue, business_id: (101 + i) + '_' + at, create_time: String(at + i + 1234),
});
function example(bills: Record<string, unknown>[], pair: PairConfig = legacyKoruPair('BINANCE')) {
  const legs = [pair.legA, pair.legB];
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
  const calls: [number, number, string | undefined][] = [];
  const api = { fundingPage: async (from: number, to: number, _page: number, symbol?: string) => {
    calls.push([from, to, symbol]);
    return { rows: symbol ? closed.filter(c => c.symbol === symbol && Number(c.update_time) <= to) : bills, headers };
  } };
  const read = (from = start + 200, to = start + 1000000, currentSettlementsOnly = false) =>
    readFundingHistory({ api, pair, ledger, scope: 'primary', account: null, currentSettlementsOnly,
      executions, from, to, observedAt: start + 1000000,
      check() { if (ledger.binding.uid !== uid) throw new Error('账户变化'); } } as unknown as Parameters<typeof readFundingHistory>[0], 'display');
  return { records, closed, executions, ledger, headers, calls, read, api };
}

test('历史资金费按完整合约补查账户级流水，1000PEPE 与 PEPE 逐腿核对且原币不乘倍率', async () => {
  const pepe: PairConfig = { id: 'custom', ratioMode: 'qty', ratio: '1000',
    legA: { symbol: 'BINANCE_FUTURE_1000PEPE_USDT', venue: 'BINANCE', side: 'LONG' },
    legB: { symbol: 'OKX_FUTURE_PEPE_USDT', venue: 'OKX', side: 'SHORT' } };
  const rows = [pepe.legA, pepe.legB].map((l, i) => ({
    ...bill(String(10 + i), i, i ? '0.1453' : '0.5158'), symbol: l.symbol, exchange_type: 'CROSSEX',
  }));
  const f = example(rows, pepe);
  f.closed[1]!.closed_qty = '10000';
  for (const r of f.records) if (r.order.symbol === pepe.legB.symbol) r.order.filled = '10000';
  const history = await f.read();
  assert.deepEqual(f.calls.map(c => c[2]), [undefined, pepe.legA.symbol, pepe.legB.symbol]);
  assert.equal(history.complete, true);
  assert.deepEqual(history.total, { USDT: '0.6611' });
  assert.deepEqual(history.periods, [{ at: period, settlement: true, recordedAt: period + 1235, verified: true,
    a: { USDT: '0.5158' }, b: { USDT: '0.1453' }, net: { USDT: '0.6611' } }]);
  await assert.rejects(f.read(undefined, undefined, true), /资金费合约冲突/);
  f.closed.length = 0;
  const missing = await f.read();
  assert.deepEqual(missing.total, {});
  assert.equal(missing.unassigned, 2);
});

test('历史资金费隔离冲突持仓号的全部流水，保留独立可核的另一腿且不受返回顺序影响', async () => {
  const a = bill('1', 0, '1.2'), b = bill('2', 1, '-0.02');
  for (const bad of [{ ...a, id: '3', symbol: 'GATE_FUTURE_ETH_USDT' },
    { ...a, id: '3', exchange_type: 'OKX' }]) {
    for (const rows of [[a, b, bad], [bad, b, a]]) {
      const f = example(rows);
      const result = await f.read();
      assert.equal(result.complete, false);
      assert.equal(result.conflicts, 2);
      assert.deepEqual(result.total, { USDT: '-0.02' });
      assert.equal(result.periods.length, 1);
      assert.deepEqual(result.periods[0]!.a, {});
      assert.deepEqual(result.periods[0]!.b, { USDT: '-0.02' });
      assert.doesNotMatch(JSON.stringify(result), /GATE_FUTURE_ETH|1\.2"|position_id|business_id/);
    }
  }
});

test('账户级资金费缺完整合约不认领，补查场所矛盾时只保留独立持仓的金额', async () => {
  const account = { ...bill('1', 0, '0.4'), exchange_type: 'CROSSEX' };
  const b = bill('2', 1, '0.07');
  const missing = await example([{ ...account, symbol: undefined }, b]).read();
  assert.equal(missing.unassigned, 1);
  assert.deepEqual(missing.total, { USDT: '0.07' });
  assert.deepEqual(missing.periods.find(p => !p.verified)?.a, { USDT: '0.4' });
  const f = example([account, b]);
  Object.assign(f.closed[0]!, { exchange_type: 'OKX' });
  const result = await f.read();
  assert.equal(result.complete, false);
  assert.equal(result.conflicts, 1);
  assert.deepEqual(result.total, { USDT: '0.07' });
  assert.deepEqual(result.periods[0]!.a, {});
  assert.equal(result.periods.length, 1);
  await assert.rejects(example([account, { ...account, exchange_type: 'GATE' }]).read(), /流水编号冲突/);
});

test('历史持仓缺失时同号流水之间的合约或具体场所矛盾仍整号排除', async () => {
  const a = { ...bill('1', 0, '0.8'), exchange_type: 'CROSSEX' };
  const b = bill('2', 1, '-0.03');
  for (const extra of [
    { ...a, id: '3', symbol: pair.legB.symbol },
    { ...a, id: '3', symbol: 'GATE_FUTURE_ETH_USDT' },
    { ...a, id: '3', symbol: undefined, exchange_type: 'OKX' },
  ]) {
    for (const rows of [[a, b, extra], [extra, b, a]]) {
      const f = example(rows);
      f.closed.shift();
      const result = await f.read();
      assert.equal(result.conflicts, 2);
      assert.equal(result.complete, false);
      assert.equal(result.unassigned, 0);
      assert.equal(result.unmapped, 0);
      assert.deepEqual(result.total, { USDT: '-0.03' });
      assert.deepEqual(result.periods.map(p => p.net), [{ USDT: '-0.03' }]);
    }
  }
  const foreign = { ...a, id: '4', symbol: 'GATE_FUTURE_ETH_USDT', business_id: '303_' + period };
  const clean = await example([b, foreign, { ...foreign, id: '5', symbol: 'OKX_FUTURE_ETH_USDT' }]).read();
  assert.equal(clean.complete, true);
  assert.deepEqual(clean.total, { USDT: '-0.03' });
});

test('混合账单兼容带场所前缀的原币、字符串流水号、微小金额和秒或毫秒结算时间', async () => {
  const a = bill('cx_100-1', 0, '7.61E-2');
  const b = { ...bill('cx_100-2', 1, '0.0011'), business_id: '102:' + period / 1000 };
  const other = { ...bill('abc-99', 0, '-0.01'), symbol: 'KRAKEN_FUTURE_ETH_USD',
    exchange_type: 'KRAKEN', coin: 'KRAKEN_USD', business_id: '666' };
  const f = example([other, a, b, { ...bill('4', 1, '1e-7'), coin: 'HYPERLIQUID_USDC' }]);
  const history = await f.read();
  assert.equal(history.complete, true);
  assert.equal(history.periods.length, 1);
  assert.deepEqual(history.total, { USDT: '0.0772', HYPERLIQUID_USDC: '0.0000001' });
  assert.equal(history.periods[0]!.at, period);
  assert.doesNotMatch(JSON.stringify(history), /cx_100|abc-99|KRAKEN_USD/);
  // 即使上游误传 display，当前结算判断也不能接收仅页面兼容的记录。
  await assert.rejects(f.read(undefined, undefined, true), /流水/);
  await assert.rejects(example([a, { ...a, change: '1' }]).read(), /流水编号冲突/);
  await assert.rejects(example([{ ...a, change: '1e999999' }]).read());
});

test('资金费账单限频期间不发请求，不以空账单代替', async () => {
  const f = example([]);
  Object.assign(f.api, { readBackoff: () => 500 });
  await assert.rejects(f.read(), /限频/);
  assert.equal(f.calls.length, 0);
});

test('账单连接中断仅原范围原页补读一次，失败、限频和账户变化不能续读', async () => {
  for (const mode of ['success', 'fail', 'limited', 'changed']) {
    const f = example([bill('1', 0, '0.01')]);
    const read = f.api.fundingPage, attempts: Parameters<typeof read>[] = [];
    Object.assign(f.api, { readBackoff: () => mode === 'limited' && attempts.length ? 200 : 0 });
    f.api.fundingPage = async (...args) => {
      if (!args[3]) {
        attempts.push(args);
        if (mode === 'changed') f.ledger.binding.uid = '765';
        if (attempts.length === 1 || mode === 'fail') throw new ReadFailure('offline', false, true, undefined, 'network');
      }
      return read(...args);
    };
    if (mode === 'success') assert.deepEqual((await f.read()).total, { USDT: '0.01' });
    else await assert.rejects(f.read(), mode === 'limited' ? /限频/ : mode === 'changed' ? /账户/ : /offline/);
    assert.equal(attempts.length, mode === 'limited' || mode === 'changed' ? 1 : 2);
    if (attempts.length === 2) assert.deepEqual(attempts[0], attempts[1]);
  }
});

test('补查平仓缺 UID 或临时不可用，保留独立核实的流水，缺证腿不归属', async () => {
  for (const missing of ['uid', 'timeout']) {
    const f = example([bill('1', 0, '0.0761'), bill('2', 1, '0.0011')]);
    const get = f.api.fundingPage;
    f.api.fundingPage = async (...args) => {
      if (args[3] === pair.legB.symbol && missing === 'timeout') throw new ReadFailure('private response', false, true);
      return get(...args);
    };
    if (missing === 'uid') Reflect.deleteProperty(f.closed[1]!, 'user_id');
    const history = await f.read();
    assert.equal(history.complete, false);
    assert.equal(history.positionsIncomplete, true);
    assert.deepEqual(history.total, { USDT: '0.0761' });
    assert.equal(history.unassigned, 1);
    assert.deepEqual(history.periods.find(p => !p.verified)?.b, { USDT: '0.0011' });
  }
  const f = example([bill('1', 0, '1')]);
  f.closed[0]!.user_id = '999';
  await assert.rejects(f.read(), /账户/);
  const get = f.api.fundingPage;
  f.api.fundingPage = async (...args) => {
    if (args[3]) throw new ReadFailure('auth', true);
    return get(...args);
  };
  await assert.rejects(f.read(), e => e instanceof ReadFailure && e.auth);
});

test('翻到旧区间时可核对随后平仓的持仓号，提前结算的款项只按入账时间计入', async () => {
  const f = example([bill('1', 0, '1.23')]);
  const from = period + 1000, to = period + 2000;
  const history = await f.read(from, to);
  assert.deepEqual(f.calls, [[from, to, undefined], [period, start + 1000000, pair.legA.symbol]]);
  assert.deepEqual(history.total, { USDT: '1.23' });
  assert.equal(history.periods[0]!.at, period);
  assert.equal(history.to, to);
});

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
    (f: Example) => { f.records[1]!.order.terminal = false; },
    (f: Example) => { f.records[2]!.order.at = start + 1; },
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

test('同一持仓号归零后又开仓，即使两轮开平数量吻合也不归属', async () => {
  const f = example([bill('1', 0, '0.31')]);
  const second = f.records.map(r => ({
    rowid: r.rowid + 4, jobId: r.jobId + '-second',
    order: { ...r.order, at: start + (r.order.reduceOnly ? 980000 : 600000) },
  }));
  for (const r of f.records) if (r.order.reduceOnly) r.order.at = start + 400000;
  f.records.push(...second);
  for (const position of f.closed) position.closed_qty = '20';
  const history = await f.read();
  assert.deepEqual(history.total, {});
  assert.equal(history.unassigned, 1);
  assert.equal(history.periods[0]!.verified, false);
});

test('单向 NONE 仍需完整开平证据，双向或缺模式不能推断方向', async () => {
  const f = example([bill('1', 0, '0.31')]);
  Object.assign(f.closed[0]!, { position_side: 'NONE' });
  assert.deepEqual((await f.read()).total, {});
  Object.assign(f.closed[0]!, { position_mode: 'DUAL' });
  assert.deepEqual((await f.read()).total, {});
  Object.assign(f.closed[0]!, { position_mode: 'SINGLE' });
  assert.deepEqual((await f.read()).total, { USDT: '0.31' });
  f.records[1]!.order.terminal = false;
  assert.deepEqual((await f.read()).total, {});
});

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

test('先核对已知持仓号与合约和场所的一致性，再忽略其他合约的无关流水', async () => {
  const row = bill('1', 0, '1.2');
  const foreign = { ...bill('2', 0, '-1'), symbol: 'GATE_FUTURE_ETH_USDT' };
  for (const extra of [foreign, { ...bill('2', 0, '-1'), exchange_type: 'OKX' }]) {
    await assert.rejects(example([row, extra]).read(), /资金费合约冲突/);
    await assert.rejects(example([extra, row]).read(), /资金费合约冲突/);
  }
  const clean = await example([row, { ...foreign, business_id: '303_' + period }]).read();
  assert.deepEqual(clean.total, { USDT: '1.2' });
  assert.equal(clean.complete, true);
});
