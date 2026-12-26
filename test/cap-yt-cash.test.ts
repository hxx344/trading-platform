import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import { readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { withTempDir } from './helpers/temp-dir.ts';
import { CAP_YT_CAMPAIGN } from '../src/cap-yt/contracts.ts';
import { CapCashEvidence, createBnbPriceReader, readCapCash, replayCapCash, restoreCapCash } from '../src/asset/cap-history.ts';
import type { HistoryEvent, HistoryTrade } from '../src/asset/history-records.ts';
import { position, PositionsPermissionError, POSITIONS_FAILED } from '../src/asset/positions-values.ts';
import { openAssetDb } from '../src/asset/db.ts';
import { accountHistory, historyGeneration, invalidateHistory } from '../src/asset/history-cache.ts';
import { BINANCE_LATEST_WINDOW_MS, WEEK } from '../src/asset/positions-history.ts';

const start = CAP_YT_CAMPAIGN.startMs;
const at = start + 100_000;
const noBnb = async () => { throw new Error('unexpected BNB'); };
const held = (quantity: string) => ({ ...position('CAPUSDT', 'short', quantity, 'CAP'), pnlCurrency: 'USDT' });
function fill(id: number, side: 'buy' | 'sell', quantity: string, pnl = '0', change: Partial<HistoryTrade> = {}): HistoryTrade {
  return { kind: 'trade', symbol: 'CAPUSDT', id: String(id), time: start + id, side, positionSide: 'short',
    price: '0.097835', quantity, fee: '-1', realizedPnl: pnl, feeCurrency: 'USDT', ...change };
}
const funding = (id: number, amount: string): HistoryEvent => ({ id: String(id), time: start + id, kind: 'funding', amount, currency: 'USDT' });

test('Binance 本期完整平仓后重开，空单部分平仓、手续费返还、双向资金费和同毫秒顺序', async () => {
  const events = [fill(0, 'sell', '50'), funding(1, '5'), fill(2, 'buy', '50', '12'),
    fill(3, 'sell', '120000', '0', { time: start + 2 }), fill(4, 'buy', '20000', '-4', { fee: '0.2' }), funding(5, '-2')];
  assert.deepEqual(await replayCapCash(events.reverse(), [held('100000')], at, noBnb), {
    from: start, at, feesUsd: -2.8, realizedUsd: 8, fundingUsd: 3, netUsd: 8.2, trades: 4, fundingEvents: 2, bnbEstimated: false,
  });
  const closed = await replayCapCash([fill(1, 'sell', '5'), fill(2, 'buy', '5', '3')], [], at, noBnb);
  assert.equal(closed.netUsd, 1);
});

test('单向反手只拆空头手续费和平空盈亏，多头资金费不计', async () => {
  const net = { positionSide: 'net' } as const;
  const events = [fill(1, 'buy', '10', '0', net), funding(2, '-10'), fill(3, 'sell', '20', '9', net),
    funding(4, '3'), fill(5, 'buy', '20', '5', net), fill(6, 'sell', '10', '-17', net)];
  const result = await replayCapCash(events, [], at, noBnb);
  assert.equal(result.netUsd, 7);
  assert.equal(result.trades, 2);
  assert.equal(result.feesUsd, -1);
});

test('拒绝部分流水、重复流水、无归属资金费和方向不符的持仓', async () => {
  const open = fill(1, 'sell', '100');
  const long = fill(2, 'buy', '30', '0', { positionSide: 'long' });
  for (const events of [[open, open], [open, funding(1, '1')], [open, long, funding(3, '-7')],
    [{ ...open, fee: null }], [{ ...open, feeCurrency: 'CAP' }], [{ ...open, time: start - 1 }], [funding(4, '5')], []]) {
    await assert.rejects(replayCapCash(events, [held('100')], at, noBnb));
  }
  const zero = await replayCapCash([], [], at, noBnb);
  assert.equal(zero.netUsd, 0);
});

test('BNB 手续费按成交分钟开盘价折算，缺价拒绝，以无凭据公开请求合并同分钟', async () => {
  const time = Math.floor(start / 60_000) * 60_000;
  let calls = 0;
  const price = createBnbPriceReader(async (input, init) => {
    calls++;
    const url = new URL(String(input));
    assert.equal(url.searchParams.get('symbol'), 'BNBUSDT');
    assert.equal(url.searchParams.get('startTime'), String(time));
    assert.equal(init?.headers, undefined);
    return Response.json([[time, '800']]);
  })(new AbortController().signal);
  const rows = [fill(1, 'sell', '3', '0', { fee: '-0.001', feeCurrency: 'BNB' }), fill(2, 'buy', '3', '0', { fee: '-0.002', feeCurrency: 'BNB' })];
  const converted = await replayCapCash(rows, [], at, price);
  assert.equal(converted.feesUsd, -2.4);
  assert.ok(converted.bnbEstimated);
  assert.equal(calls, 1);
  await assert.rejects(replayCapCash(rows, [], at, createBnbPriceReader(async () => Response.json([[time + 1, '42']]))(new AbortController().signal)), /汇率/);
});

test('组合保证金按周无缝读到起点，超过 85 天后仅接受已覆盖的本地旧分段', async t => {
  const db = openAssetDb(':memory:'); t.after(() => db.close());
  const generation = historyGeneration(() => db, 'binance', 'test');
  await generation.verify(async () => {});
  const history = accountHistory(() => db, 'binance', 'test', 'pm-um', () => true, generation);
  let clock = start + 11 * WEEK;
  const calls: number[] = [];
  const ctx = { now: () => clock, get: async (path: string, params: Record<string, string>) => {
    assert.match(path, /^\/papi\/v1\/um\/(userTrades|income)$/);
    assert.equal(params.symbol, 'CAPUSDT');
    const from = Number(params.startTime), to = Number(params.endTime ?? clock);
    assert.ok(to >= from && to - from < WEEK);
    calls.push(from);
    if (path.endsWith('income')) { assert.equal(params.incomeType, 'FUNDING_FEE'); return []; }
    return from === start ? [{ symbol: 'CAPUSDT', positionSide: 'SHORT', side: 'SELL', time: start, qty: '10', price: '0.09', id: 1,
      realizedPnl: '0', commission: '0.7', commissionAsset: 'USDT' }] : [];
  } };
  const query = () => readCapCash(ctx, 'pm-um', [held('10')], clock, history, noBnb);
  assert.equal((await query()).netUsd, -0.7);
  assert.equal(Math.min(...calls), start);
  clock += 4 * WEEK;
  calls.length = 0;
  assert.equal((await query()).netUsd, -0.7);
  assert.equal((await query()).netUsd, -0.7);
  assert.ok(Math.min(...calls) > start);
  db.prepare('DELETE FROM asset_history_windows WHERE start=?').bind(start).run();
  await assert.rejects(query(), /缺口/);
});

test('满页不能作为完整流水，查询失败也不能当零', async () => {
  await assert.rejects(readCapCash({ now: () => at, get: async (_, p) => Array.from({ length: 1000 }, () => ({ time: p.startTime })) },
    'um', [], at, undefined, noBnb), /过多/);
  await assert.rejects(readCapCash({ now: () => at, get: async path => {
    if (path.endsWith('income')) throw new Error('offline');
    return [];
  } }, 'um', [], at, undefined, noBnb), /offline/);
});

test('同量换仓时核对采样边界、开放尾窗和实际成交均价', async () => {
  const pos = { ...held('100'), entryPrice: '0.08' };
  const query = (item: typeof pos, recent: boolean) => readCapCash({ now: () => at + 500, get: async (path, p) => {
    if (path.endsWith('/income')) return [];
    assert.equal(p.endTime, undefined);
    const sell = { symbol: 'CAPUSDT', positionSide: 'SHORT', side: 'SELL', time: start, qty: '100', price: '0.10', id: 1,
      realizedPnl: '0', commission: '1', commissionAsset: 'USDT' };
    return recent ? [sell, { ...sell, side: 'BUY', id: 2, time: at + 1, realizedPnl: '2', price: '0.08' },
      { ...sell, time: at + 2, price: '0.08', id: 3 }] : [sell];
  } }, 'um', [item], at, undefined, noBnb);
  await assert.rejects(query({ ...pos, sourceUpdatedAt: new Date(at + 100).toISOString() }, false), /采样期间/);
  await assert.rejects(query(pos, true), /采样期间/);
  await assert.rejects(query(pos, false), /回放/);
  assert.equal((await query({ ...pos, entryPrice: '0.1' }, false)).netUsd, -1);
});

test('同修订已清仓流水突然消失或换模式后查询为空，禁止变成完整的零，恢复后只计一次', async t => {
  const db = openAssetDb(':memory:'); t.after(() => db.close());
  const generation = historyGeneration(() => db, 'binance', 'test');
  await generation.verify(async () => {});
  const source = (scope: string) => accountHistory(() => db, 'binance', 'test', scope, () => true, generation);
  let clock = at, empty = false, price = '0.1', commission = '1';
  const proof = new CapCashEvidence();
  const read = (scope = 'um', memory = proof) => readCapCash({ now: () => clock, get: async (path, p) => {
    if (empty || path.endsWith('income') || Number(p.startTime) > start) return [];
    return ['SELL', 'BUY'].map((side, i) => ({ symbol: 'CAPUSDT', side, positionSide: 'SHORT', id: i,
      time: start + i, qty: '10', commission, commissionAsset: 'USDT', price, realizedPnl: i ? '8' : '0' }));
  } }, scope, [], clock, source(scope), noBnb, { proof: memory, other: source(scope === 'um' ? 'pm-um' : 'um') });
  assert.equal((await read()).netUsd, 6);
  empty = true; clock += 90_000;
  await assert.rejects(read(), /记录缺失/);
  await assert.rejects(read('pm-um'), /记录缺失/);
  clock += 600_000;
  await assert.rejects(read(), /记录缺失/);
  empty = false;
  assert.equal((await read()).netUsd, 6);
  empty = true;
  await assert.rejects(read('pm-um', new CapCashEvidence()), /记录缺失/);
  empty = false; price = '0.10'; commission = '0.3';
  await assert.rejects(read('pm-um', new CapCashEvidence()), /记录缺失/);
  commission = '1.00';
  assert.equal((await read('pm-um')).netUsd, 6);
  assert.equal((await read('pm-um', new CapCashEvidence())).netUsd, 6);
});

test('慢节点回补超过单轮期限时按已核实的分段接续，不能提前用部分合计', async t => {
  const db = openAssetDb(':memory:'); t.after(() => db.close());
  const generation = historyGeneration(() => db, 'binance', 'test');
  await generation.verify(async () => {});
  const account = (scope: string) => accountHistory(() => db, 'binance', 'test', scope, () => true, generation);
  const guard = { proof: new CapCashEvidence(), other: account('pm-um') };
  let clock = start + 11 * WEEK, requests = 0;
  const query = () => readCapCash({ now: () => clock, get: async () => {
    clock += 2000;
    if (++requests * 2000 >= 45000) throw new Error('deadline');
    return [];
  } }, 'um', [], clock, account('um'), noBnb, guard);
  await assert.rejects(query(), /deadline/);
  const count = () => db.prepare('SELECT COUNT(*) AS count FROM asset_history_windows').get<{ count: number }>()!.count;
  assert.equal(count(), 0, '超时不能让共享缓存误判覆盖');
  requests = 0;
  assert.equal((await query()).netUsd, 0);
  assert.ok(requests < 10);
  assert.ok(count() > 0);
});

test('首次空页和超时续读后核仓失败都不写稳定缓存，下一轮重新查询并找回开仓', async t => {
  for (const interrupted of [false, true]) {
    const db = openAssetDb(':memory:'); t.after(() => db.close());
    const generation = historyGeneration(() => db, 'binance', 'test');
    await generation.verify(async () => {});
    const account = (scope: string) => accountHistory(() => db, 'binance', 'test', scope, () => true, generation);
    const guard = { proof: new CapCashEvidence(), other: account('pm-um') };
    let clock = start + 3_600_000, empty = true, stop = interrupted;
    const starts: number[] = [];
    const query = () => readCapCash({ now: () => clock, get: async (path, p) => {
      if (path.endsWith('income')) {
        if (stop) throw new Error('timeout');
        return [];
      }
      starts.push(Number(p.startTime));
      if (empty || Number(p.startTime) > start + 10_000) return [];
      return [{ symbol: 'CAPUSDT', side: 'SELL', positionSide: 'SHORT', id: 4, time: start + 10_000,
        qty: '10', commission: '0.1', commissionAsset: 'USDT', price: '0.1', realizedPnl: '0' }];
    } }, 'um', [held('10')], clock, account('um'), noBnb, guard);
    if (stop) { await assert.rejects(query(), /timeout/); stop = false; clock += 60_000; }
    await assert.rejects(query(), /回放/);
    const count = () => db.prepare('SELECT COUNT(*) AS count FROM asset_history_windows').get<{ count: number }>()!.count;
    assert.equal(count(), 0);
    empty = false; clock += 60_000;
    assert.equal((await query()).feesUsd, -0.1);
    assert.equal(starts.at(-1), start);
    assert.ok(count() > 0);
  }
});

test('超时暂存按保证金模式和权限代次隔离，不覆盖并行完成的历史分段', async t => {
  const db = openAssetDb(':memory:'); t.after(() => db.close());
  const generation = historyGeneration(() => db, 'binance', 'test');
  await generation.verify(async () => {});
  const account = (scope: string) => accountHistory(() => db, 'binance', 'test', scope, () => true, generation);
  const proof = new CapCashEvidence();
  const clock = start + 3_600_000;
  const starts: number[] = [];
  const query = (scope: string, guard: CapCashEvidence, interrupt: boolean) => readCapCash({ now: () => clock, get: async (path, p) => {
    if (path.endsWith('income') && interrupt) throw new Error('timeout');
    if (path.endsWith('userTrades')) starts.push(Number(p.startTime));
    return [];
  } }, scope, [], clock, account(scope), noBnb, { proof: guard, other: account(scope === 'um' ? 'pm-um' : 'um') });
  await assert.rejects(query('um', proof, true), /timeout/);
  await assert.rejects(query('pm-um', proof, true), /timeout/);
  await assert.rejects(query('um', new CapCashEvidence(), true), /timeout/);
  assert.deepEqual(starts, [start, start, start]);
  const sample = { symbol: 'CAPUSDT', side: 'SELL', positionSide: 'SHORT', id: 1, time: start + 1,
    qty: '1', price: '0.1', commission: '1', commissionAsset: 'USDT', realizedPnl: '0' };
  const stream = { source: '/fapi/v1/userTrades', instrument: 'CAPUSDT' };
  account('um').save(stream, start, start + 60_000, [sample], row => Number(row.time), clock);
  await assert.rejects(query('um', proof, false), /回放/);
  assert.deepEqual(JSON.parse(account('um').load(stream, start, clock)[0]!.data), [sample]);
  generation.deny();
  await assert.rejects(query('um', proof, false));
});

for (const place of ['普通段', '跨周', '尾窗']) {
  test('读取资金费期间同仓位并行补入更早已平仓记录，当前轮待核且不提交旧证据 · ' + place, async t => {
    const db = openAssetDb(':memory:'); t.after(() => db.close());
    const generation = historyGeneration(() => db, 'binance', 'test');
    await generation.verify(async () => {});
    const account = (scope: string) => accountHistory(() => db, 'binance', 'test', scope, () => true, generation);
    const guard = { proof: new CapCashEvidence(), other: account('pm-um') };
    const history = account('um');
    const clock = start + (place === '跨周' ? WEEK : 3_600_000);
    const time = place === '跨周' ? clock - BINANCE_LATEST_WINDOW_MS : place === '尾窗' ? clock - 599_000 : start;
    const rows = ['SELL', 'BUY', 'SELL'].map((side, id) => ({ symbol: 'CAPUSDT', side, positionSide: 'SHORT', id, time: time + id,
      qty: '10', commission: '1', commissionAsset: 'USDT', price: '0.1', realizedPnl: id === 1 ? '8' : '0' }));
    let race = true;
    const query = (at = clock) => readCapCash({ now: () => at, get: async (path, p) => {
      if (path.endsWith('userTrades')) return race && Number(p.startTime) <= time && Number(p.endTime ?? clock) >= time ? rows.slice(-1) : [];
      if (race) {
        race = false;
        history.save({ source: '/fapi/v1/userTrades', instrument: 'CAPUSDT' }, start, time + 1000, rows, row => Number(row.time), clock + 6000);
      }
      return [];
    } }, 'um', [held('10')], at, history, noBnb, guard);
    await assert.rejects(query(), /并行读取/);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM asset_history_windows').get<{ n: number }>()!.n, 1);
    const complete = await query(clock + 6000);
    assert.equal(complete.trades, 3);
    assert.equal(complete.netUsd, 5);
  });
}

test('并行稳定段取代暂存后，已移除的暂存记录不占回放限额', () => {
  const progress = new CapCashEvidence().progress('um');
  const stream = { source: '/fapi/v1/userTrades', instrument: 'CAPUSDT' };
  const stable = { start, end: start + 1000, data: '[]' };
  const mock = { load: () => [stable], check() {}, discard() {}, save() {} };
  const cache = progress.begin(mock, at);
  const rows = Array.from({ length: 11000 }, (_, i) => ({ time: start + 1001 + i }));
  cache.save(stream, start, at, rows, row => Number(row.time), at);
  assert.deepEqual(cache.load(stream, start, at), [stable]);
  assert.doesNotThrow(() => cache.save(stream, start + 1001, at, rows, row => Number(row.time), at));
});

test('成交和资金费并行但两路都收束，后到的拒权优先于网络错误', async () => {
  const calls: string[] = [];
  const refusal = new PositionsPermissionError(POSITIONS_FAILED);
  await assert.rejects(readCapCash({ now: () => at, get: async path => {
    calls.push(path);
    if (path.endsWith('/userTrades')) throw new Error('timeout');
    await new Promise(resolve => setImmediate(resolve));
    throw refusal;
  } }, 'um', [], at, undefined, noBnb), error => error === refusal);
  assert.equal(calls.length, 2);
});

test('批量补价按准确分钟匹配，缺少所需分钟或冲突重复不能插值', async () => {
  const first = start, last = start + 239 * 60_000;
  const events = [fill(1, 'sell', '5', '0', { time: first, feeCurrency: 'BNB' }),
    fill(2, 'sell', '5', '0', { time: last, feeCurrency: 'BNB' })];
  let calls = 0;
  const read = (rows: unknown[]) => replayCapCash(events, [held('10')], last + 1,
    createBnbPriceReader(async input => {
      calls++;
      const url = new URL(String(input));
      assert.equal(url.searchParams.get('limit'), '240');
      return Response.json(rows);
    })(new AbortController().signal));
  assert.equal((await read([[first, '600'], [last, '701']])).feesUsd, -1301);
  assert.equal(calls, 1);
  await assert.rejects(read([[first, '600'], [last - 60000, '701']]), /汇率/);
  await assert.rejects(read([[first, '600'], [first, '701'], [last, '701']]), /汇率/);
});

test('同账户同仓位重启直读核实结果，后续只回放尾部，历史冲突、同量换仓或撤权时失效', async t => {
  const db = openAssetDb(':memory:'); t.after(() => db.close());
  const generation = historyGeneration(() => db, 'binance', 'test');
  await generation.verify(async () => {});
  const account = (scope: string) => accountHistory(() => db, 'binance', 'test', scope, () => true, generation);
  const history = account('um'), other = account('pm-um');
  const pos = { ...held('10'), entryPrice: '0.1', sourceUpdatedAt: new Date(start).toISOString() };
  const calls: number[] = [];
  let clock = start + 30 * 86400000, proof = new CapCashEvidence(), bnb = 0;
  const initial = clock;
  const trade = { symbol: 'CAPUSDT', side: 'SELL', positionSide: 'SHORT', id: 1, time: start,
    qty: '10', price: '0.1', realizedPnl: '0', commission: '0.001', commissionAsset: 'BNB' };
  const query = () => readCapCash({ now: () => clock, get: async (path, p) => {
    const from = Number(p.startTime), to = Number(p.endTime ?? clock);
    calls.push(from);
    if (path.endsWith('/userTrades')) return from === start ? [trade] : [];
    return from <= initial + 10_000 && to >= initial + 10_000
      ? [{ time: initial + 10_000, symbol: 'CAPUSDT', income: '2', asset: 'USDT', tranId: 2, incomeType: 'FUNDING_FEE' }] : [];
  } }, 'um', [pos], clock, history, async () => { bnb++; return 700; }, { proof, other });
  const cold = await query();
  assert.equal(cold.netUsd, -.7);
  assert.equal(bnb, 1);
  proof = new CapCashEvidence();
  clock += 5000;
  const restore = (position = pos) => restoreCapCash(history, other, [position], clock, proof, 'um');
  assert.deepEqual(restore(), cold);
  assert.equal(restore({ ...pos, sourceUpdatedAt: new Date(start + 1).toISOString() }), null);
  assert.equal(restore({ ...pos, entryPrice: '0.2' }), null);
  assert.equal(restore({ ...pos, quantityUnit: 'BNB' }), null);
  clock = initial + 60_000;
  assert.equal(restore(), null);
  calls.length = 0;
  const fresh = await query();
  assert.equal(fresh.netUsd, 1.3);
  assert.equal(fresh.trades, 1);
  assert.equal(fresh.fundingEvents, 1);
  assert.equal(bnb, 1, '旧手续费已在已核分段内，不再查价或重算');
  assert.deepEqual(calls, [initial - 600_000, initial - 600_000]);
  history.save({ instrument: 'CAPUSDT', source: '/fapi/v1/userTrades' }, start, start, [{ ...trade, commission: '0.1' }], r => Number(r.time), clock);
  assert.equal(restore(), null);
  await assert.rejects(query(), /记录缺失/);
  generation.deny();
  assert.throws(() => restore());
});

test('增量跨过稳定边界不重复收费，新仓变动重算，尾部成交争议撤销持久汇总', async t => {
  const db = openAssetDb(':memory:'); t.after(() => db.close());
  const generation = historyGeneration(() => db, 'binance', 'fixture');
  await generation.verify(async () => {});
  const account = (scope: string) => accountHistory(() => db, 'binance', 'fixture', scope, () => true, generation);
  const history = account('um'), other = account('pm-um');
  const initial = start + 3_600_000;
  const trades = [start, initial - 600_000, initial + 30_000].map((time, i) => ({
    symbol: 'CAPUSDT', positionSide: 'SHORT', id: i + 1, time, qty: '10', price: '0.1', commissionAsset: 'USDT',
    side: i === 2 ? 'BUY' : 'SELL', realizedPnl: i === 2 ? '5' : '0', commission: '1',
  }));
  const query = async (clock: number, quantity: string) => {
    const proof = new CapCashEvidence();
    const pos = [{ ...held(quantity), entryPrice: '0.1' }];
    const cash = await readCapCash({ now: () => clock, get: async (path, p) => path.endsWith('/income') ? []
      : trades.filter(e => e.time >= Number(p.startTime) && e.time <= Number(p.endTime ?? clock)) },
    'um', pos, clock, history, noBnb, { proof, other });
    assert.deepEqual(restoreCapCash(history, other, pos, clock, new CapCashEvidence(), 'um'), cash);
    return cash;
  };
  assert.equal((await query(initial, '20')).netUsd, -2);
  const advanced = await query(initial + 60_000, '10');
  assert.equal(advanced.trades, 3);
  assert.equal(advanced.netUsd, 2);
  assert.deepEqual(await query(initial + 120_000, '10'), { ...advanced, at: initial + 120_000 });
  invalidateHistory(db, 'binance', 'fixture', { scope: 'um', slot: 'um',
    records: [{ symbol: 'CAPUSDT', time: new Date(initial + 30_000).toISOString() }] });
  assert.throws(() => history.check());
  const reloaded = (scope: string) => accountHistory(() => db, 'binance', 'fixture', scope, () => true);
  assert.equal(restoreCapCash(reloaded('um'), reloaded('pm-um'), [{ ...held('10'), entryPrice: '0.1' }],
    initial + 125_000, new CapCashEvidence(), 'um'), null);
});

function closedRound(time: number, id: number) {
  return ['SELL', 'BUY'].map((side, i) => ({
    symbol: 'CAPUSDT', positionSide: 'SHORT', side, time: time + i, id: id + i,
    qty: '10', price: '0.1', realizedPnl: i ? '8' : '0', commission: '1', commissionAsset: 'USDT',
  }));
}

function ledgerFixture(file = ':memory:') {
  const db = openAssetDb(file);
  const access = () => historyGeneration(() => db, 'binance', 'fixture');
  const account = (scope: string) => accountHistory(() => db, 'binance', 'fixture', scope, () => true, access());
  const starts: number[] = [];
  const read = (at: number, rows: ReturnType<typeof closedRound>, scope = 'um') => readCapCash({
    now: () => at, get: async (path, params) => {
      starts.push(Number(params.startTime));
      return path.endsWith('/income') ? [] : rows.filter(row => row.time >= Number(params.startTime) && row.time <= Number(params.endTime ?? at));
    },
  }, scope, [], at, account(scope), noBnb, { proof: new CapCashEvidence(), other: account(scope === 'um' ? 'pm-um' : 'um') });
  const restore = (at: number) => restoreCapCash(account('um'), account('pm-um'), [], at, new CapCashEvidence(), 'um');
  return { db, access, starts, account, read, restore };
}

test('只有最近十分钟内的平仓也需保留证据，重启后空页不得冲销，包含活动刚开始时', async t => {
  for (const initial of [start + 100_000, start + 3_600_000]) {
    const f = ledgerFixture(); t.after(() => f.db.close());
    await f.access().verify(async () => {});
    const rows = closedRound(initial - 90_000, 1);
    const cash = await f.read(initial, rows);
    assert.equal(cash.netUsd, 6);
    assert.deepEqual(f.restore(initial + 5000), cash);
    await assert.rejects(f.read(initial + 90_000, []), /记录缺失/);
    assert.equal((await f.read(initial + 120_000, rows)).netUsd, 6);
  }
});

test('重启换保证金模式时，两边已核实的近期记录必须都在当期返回，不跨模式拼金额', async t => {
  const f = ledgerFixture(); t.after(() => f.db.close());
  await f.access().verify(async () => {});
  const clock = start + 3_600_000;
  const stable = closedRound(start, 1), both = stable.concat(closedRound(clock - 90_000, 3));
  assert.equal((await f.read(clock, both)).netUsd, 12);
  await assert.rejects(f.read(clock + 90_000, stable, 'pm-um'), /记录缺失/);
  assert.equal((await f.read(clock + 120_000, both, 'pm-um')).netUsd, 12);
  const more = both.concat(closedRound(clock + 125_000, 5));
  assert.equal((await f.read(clock + 135_000, more, 'um')).netUsd, 18);
  assert.equal((await f.read(clock + 145_000, more.concat(closedRound(clock + 139_000, 7)), 'pm-um')).netUsd, 24);
  assert.equal(f.restore(clock + 150_000), null, '旧模式的缓存缺另一模式已核实的最近一轮');
});

test('并发第一路先拒权，另一路即使满页也不能翻页，拒权先于两路收束', async t => {
  const f = ledgerFixture(); t.after(() => f.db.close());
  const access = f.access();
  await access.verify(async () => {});
  let queries = 0, currentBeforeEnd: boolean | undefined;
  const refusal = new PositionsPermissionError(POSITIONS_FAILED);
  const read = readCapCash({ now: () => at, get: async path => {
    if (path.endsWith('/userTrades')) throw refusal;
    if (++queries > 1) return [];
    await new Promise(resolve => setImmediate(resolve));
    currentBeforeEnd = access.current();
    return Array.from({ length: 1000 }, (_, i) => ({ time: start + i, symbol: 'CAPUSDT', income: '1',
      asset: 'USDT', tranId: i + 1, incomeType: 'FUNDING_FEE' }));
  } }, 'um', [], at, f.account('um'), noBnb, { proof: new CapCashEvidence(), other: f.account('pm-um'), onDenied: access.deny });
  await assert.rejects(read, e => e === refusal);
  assert.equal(currentBeforeEnd, false);
  assert.equal(queries, 1);
});

test('成交争议清理遇只读锁时禁用汇总，恢复写入后先清理再重核原始区间', async t => {
  const f = ledgerFixture(); t.after(() => f.db.close());
  await f.access().verify(async () => {});
  const clock = start + 3_600_000, rows = closedRound(start, 1);
  assert.equal((await f.read(clock, rows)).netUsd, 6);
  f.db.prepare('PRAGMA query_only=ON').run();
  invalidateHistory(f.db, 'binance', 'fixture', { scope: 'um', slot: 'um',
    records: [{ symbol: 'CAPUSDT', time: new Date(start + 1).toISOString() }] });
  assert.throws(() => f.restore(clock + 5000), /仓位读取失败/);
  await assert.rejects(f.read(clock + 90_000, rows), /仓位读取失败/);
  f.db.prepare('PRAGMA query_only=OFF').run();
  f.starts.length = 0;
  const corrected = closedRound(start, 1);
  corrected[1]!.realizedPnl = '10';
  assert.equal((await f.read(clock + 95_000, corrected)).netUsd, 8);
  assert.equal(f.starts.includes(start), true);
});

test('只读锁下的成交争议跨库连接隔离，重开后清理原始窗并用更正金额替换旧值', async () => {
  await withTempDir('cap-disputed-', async dir => {
    const path = join(dir, 'asset.sqlite'), clock = start + 3_600_000;
    const before = ledgerFixture(path);
    try {
      await before.access().verify(async () => {});
      assert.equal((await before.read(clock, closedRound(start, 1))).netUsd, 6);
      before.db.prepare('PRAGMA query_only=ON').run();
      invalidateHistory(before.db, 'binance', 'fixture', { scope: 'um', slot: 'um',
        records: [{ symbol: 'CAPUSDT', time: new Date(start + 1).toISOString() }] });
    } finally { before.db.close(); }
    const after = ledgerFixture(path);
    try {
      await after.access().verify(async () => {});
      assert.equal(after.restore(clock + 5000), null);
      const corrected = closedRound(start, 1);
      corrected[1]!.realizedPnl = '10';
      const fresh = await after.read(clock + 95_000, corrected);
      assert.ok(after.starts.includes(start));
      assert.equal(fresh.netUsd, 8);
      assert.deepEqual(after.restore(clock + 96_000), fresh);
      assert.ok(readdirSync(dir).every(name => !name.includes('fixture')));
    } finally { after.db.close(); }
    const clean = ledgerFixture(path);
    try {
      await clean.access().verify(async () => {});
      assert.equal(clean.restore(clock + 97_000)?.netUsd, 8);
    } finally { clean.db.close(); }
  });
});

test('争议标记目录异常时禁止读缓存，目录恢复后另一个连接重试清理，不能覆盖同名文件', async () => {
  await withTempDir('cap-marker-', async dir => {
    const path = join(dir, 'asset.sqlite'), clock = start + 3_600_000;
    const marker = path + '.cap-disputed-' + createHash('sha256').update('fixture').digest('hex');
    const before = ledgerFixture(path);
    try {
      await before.access().verify(async () => {});
      await before.read(clock, closedRound(start, 1));
      writeFileSync(marker, 'occupied', { flag: 'wx' });
      before.db.prepare('PRAGMA query_only=ON').run();
      invalidateHistory(before.db, 'binance', 'fixture', { scope: 'um', slot: 'um',
        records: [{ symbol: 'CAPUSDT', time: new Date(start + 1).toISOString() }] });
    } finally { before.db.close(); }
    const after = ledgerFixture(path);
    try {
      await after.access().verify(async () => {});
      assert.throws(() => after.restore(clock + 5000), /仓位读取失败/);
      unlinkSync(marker);
      assert.equal(after.restore(clock + 6000), null);
      assert.deepEqual(readdirSync(marker), []);
    } finally { after.db.close(); }
  });
});
