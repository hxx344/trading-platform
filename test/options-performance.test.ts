// The 收益 arithmetic, ported from the workbench's tests/test_performance.py (modules/greeks, commit 0c5a219) with the
// service's own additions: finished openings that filled nothing, evidence without amounts, exponent floats, thinning.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { units } from '../src/decimal.ts';
import { parseExecution, type ExecutionRecord, type Position } from '../src/options/account.ts';
import { buildPerformance, dailyRealized, exact, expiryRange, optionExpiry, thinPoints, type GroupInput, type JournalInput, type Sample } from '../src/options/performance.ts';

const NOW = Date.UTC(2026, 8, 1);
const DAY = 86_400_000, HOUR = 3_600_000;
const SYMBOL = 'BTC-6SEP26-100000-C-USDT';
const PUT = 'BTC-6SEP26-95000-P-USDT';

function fill(id: string, side: 'Buy' | 'Sell', qty: number, price: number, fee: number, day: number, group = 'a', opening: string | null = null, symbol = SYMBOL): ExecutionRecord {
  return {
    execId: id, symbol, side, orderId: id, orderLinkId: `tpo-${group}-${id}`, execFee: fee, feeCurrency: symbol.endsWith('USDT') ? 'USDT' : 'USDC',
    execPrice: price, execQty: qty, execTime: NOW + day * DAY, feeRate: null, closedSize: null, execType: 'Trade',
    reduceOnly: opening !== null, taskId: group, openingGroup: opening, chainPrice: null, chainPriceDiff: null,
  };
}
const group = (value: Partial<GroupInput> = {}): GroupInput => ({ type: 'open', status: 'completed', acceptedAt: NOW, strategyStatus: null, mode: 'iron_condor', legs: {}, closureEvidence: {}, openingGroup: null, ...value });
const entry = (taskId: string, side: 'Buy' | 'Sell', filledQty: string, reduceOnly: boolean, terminal: boolean, symbol = SYMBOL): JournalInput => ({ taskId, symbol, side, filledQty, reduceOnly, terminal });
const position = (size: string, markPrice: number): Position => ({ symbol: SYMBOL, side: 'Buy', size, avgPrice: 100, markPrice, unrealisedPnl: 30 });

function report(groups: Record<string, GroupInput>, executions: ExecutionRecord[], journal: Record<string, JournalInput> = {}, { positions = null, samples = new Map() }: { positions?: Position[] | null; samples?: Map<string, Sample[]> } = {}) {
  return buildPerformance({ groups, executions, journal, positions, samples, sampleSeconds: 60 });
}
const byId = (value: ReturnType<typeof report>) => Object.fromEntries(value.groups.map(row => [row.id, row]));

function expiryGroup({ total = 97, earlyFee = 0, closeTime = NOW + 5 * DAY + 8 * HOUR }: { total?: number; earlyFee?: number; closeTime?: number } = {}): GroupInput {
  const row = { symbol: SYMBOL, side: 'Sell', qty: '1', openTime: String(NOW), closeTime: String(closeTime), avgEntryPrice: '100', totalPnl: String(total), totalOpenFee: '1', totalCloseFee: String(earlyFee), deliveryFee: '2' };
  return group({ strategyStatus: 'closed', legs: { [SYMBOL]: { side: 'Sell', qty: '1' } }, closureEvidence: { [`${SYMBOL}|Sell`]: [row] } });
}

test('收益：只有持有到期的组合进入采样曲线，回撤按采样计算', () => {
  const partial = expiryGroup({ total: 333, earlyFee: 1 });
  // Distinct position history identities avoid ambiguous evidence reuse.
  partial.closureEvidence[`${SYMBOL}|Sell`]![0]!.openTime = String(NOW + 1_000);
  const samples = new Map<string, Sample[]>([
    ['held', [{ time: NOW + HOUR, pnl: '-1' }, { time: NOW + 2 * HOUR, pnl: '120' }, { time: NOW + 3 * HOUR, pnl: '40' }]],
    ['early', [{ time: NOW + 2 * HOUR, pnl: '999' }]],
  ]);
  const value = report({ held: expiryGroup(), early: expiryGroup({ total: 999, closeTime: NOW + 2 * DAY }), partial }, [], {}, { samples });
  assert.equal(value.series.length, 1);
  const series = value.series[0]!;
  assert.equal(series.closedCount, 1);
  assert.equal(series.totalPnl, 97);
  assert.deepEqual(series.points.map(point => point.cumulative), [-1, 120, 40, 97]);
  assert.equal(series.maxDrawdown, 80);
  assert.equal(series.sampledCount, 3);
  assert.deepEqual(value.groups.filter(row => row.eligible).map(row => row.id), ['held']);
});

test('收益：零手续费的提前部分减仓让整组到期后也不纳入', () => {
  const value = report({ a: expiryGroup() }, [fill('open', 'Sell', 1, 100, 1, 0), fill('partial', 'Buy', 0.2, 50, 0, 1, 'c', 'a')]);
  assert.equal(value.groups[0]!.status, 'closed');
  assert.equal(value.groups[0]!.closureKind, 'early');
  assert.equal(value.groups[0]!.eligible, false);
  assert.deepEqual(value.series, []);
});

test('归档持仓连续采样区间内出现另一组记录时，综合走势仍连续', () => {
  const other = expiryGroup({ total: 90 });
  other.closureEvidence[`${SYMBOL}|Sell`]![0]!.openTime = String(NOW + 1_000);
  const samples = new Map<string, Sample[]>([
    ['held', [{ time: NOW, pnl: '0', archiveGap: true }, { time: NOW + HOUR, pnl: '12', archiveGap: false }]],
    ['other', [{ time: NOW + HOUR / 2, pnl: '4' }]],
  ]);
  const value = report({ held: expiryGroup(), other }, [], {}, { samples });
  const points = thinPoints(value.series[0].points, 300, 180_000, point => point.cumulative);
  assert.deepEqual(points.slice(0, 3).map(p => [p.time, !!p.gapBefore]), [[NOW, false], [NOW + HOUR / 2, false], [NOW + HOUR, false]]);
  assert.equal(points.at(-1)!.gapBefore, true);
});

test('收益：到期后手动平仓、没有交割证据，不算到期结束', () => {
  const row = report({}, [fill('open', 'Sell', 1, 100, 1, 0), fill('late', 'Buy', 1, 50, 1, 6, 'c', 'a')]).groups[0]!;
  assert.equal(row.closureKind, 'unknown');
  assert.equal(row.eligible, false);
});

test('收益：非有限数值在入账前被拒绝；指数形式的小数按原值换算', () => {
  assert.throws(() => exact(Number.NaN));
  assert.throws(() => parseExecution({ execId: 'x', symbol: SYMBOL, side: 'Buy', execQty: '1', execPrice: 'nan', execFee: '0', execTime: '1' }));
  assert.equal(exact(1e-7), units('0.0000001'));
  assert.equal(exact(-2.5e-8), units('-0.000000025'));
  assert.equal(exact(1.5e21), units('1500000000000000000000'));
  assert.equal(optionExpiry('BTC-31FEB26-100000-C'), null);
  assert.equal(optionExpiry('BTC-6SEP26-100000-C-USDT'), Date.UTC(2026, 8, 6, 8));
});

test('收益：部分平仓、手续费返还与重复成交只算一次', () => {
  const records = [fill('open', 'Sell', 2, 100, 2, 0), fill('close1', 'Buy', 0.5, 80, -0.1, 1, 'close', 'a')];
  let value = report({}, [...records, ...records]);
  assert.equal(value.groups[0]!.netPnl, 9.6);
  assert.equal(value.groups[0]!.remainingQty, 1.5);
  assert.equal(value.groups[0]!.status, 'open');
  assert.deepEqual(value.series, []);
  records.push(fill('close2', 'Buy', 1.5, 120, 0.3, 2, 'close', 'a'));
  value = report({}, records);
  assert.equal(value.groups[0]!.netPnl, -22.2);
  assert.deepEqual(value.series, []);
  assert.equal(value.groups[0]!.closureKind, 'early');
});

test('收益：组合与结算币种互不混合', () => {
  const usdc = SYMBOL.slice(0, -5);
  const value = report({}, [fill('a-open', 'Buy', 1, 100, 1, 0), fill('b-open', 'Buy', 1, 100, 1, 1, 'b'), fill('b-close', 'Sell', 1, 120, 1, 2, 'bc', 'b'),
    fill('a-close', 'Sell', 1, 90, 1, 3, 'ac', 'a'), fill('c-open', 'Buy', 1, 100, 1, 0, 'c', null, usdc), fill('c-close', 'Sell', 1, 130, 1, 4, 'cc', 'c', usdc)]);
  assert.deepEqual(value.series, []);
  assert.deepEqual(new Set(value.groups.map(row => row.currency)), new Set(['USDT', 'USDC']));
  assert.ok(value.groups.every(row => row.closureKind === 'early'));
});

test('收益：成交历史不全或手动平仓无法归属时不算收益', () => {
  const records = [fill('open', 'Buy', 1, 100, 1, 0), fill('close', 'Sell', 1, 120, 1, 1, 'c', 'a')];
  let value = report({ a: group() }, records, { link: entry('a', 'Buy', '2', false, true) });
  assert.equal(value.groups[0]!.status, 'pending');
  assert.equal(value.groups[0]!.netPnl, null);
  assert.equal(value.groups[0]!.remainingQty, 1);
  assert.equal(value.holdings[0]!.openCount, 1);
  assert.deepEqual(value.series, []);
  records.splice(1, 0, fill('other', 'Buy', 1, 100, 1, 0, 'b'));
  records[records.length - 1] = { ...records.at(-1)!, openingGroup: null, closedSize: 1 };
  value = report({}, records);
  assert.equal(value.unassignedCloses, 1);
  assert.deepEqual(value.series, []);
});

test('收益：交易所交割证据已含手续费，不与成交收益重复计算', () => {
  const evidence = { symbol: SYMBOL, side: 'Sell', qty: '1', openTime: String(NOW), closeTime: String(NOW + 5 * DAY + 8 * HOUR), avgEntryPrice: '100', totalPnl: '97', totalOpenFee: '1', totalCloseFee: '0', deliveryFee: '2' };
  const groups = { a: group({ strategyStatus: 'closed', legs: { [SYMBOL]: { side: 'Sell', qty: '1' } }, closureEvidence: { [`${SYMBOL}|Sell`]: [evidence, { ...evidence }] } }) };
  const value = report(groups, [fill('open', 'Sell', 1, 100, 1, 0), { ...fill('close', 'Buy', 1, 0, 0, 5, 'c', 'a'), execTime: NOW + 5 * DAY + 8 * HOUR }]);
  assert.equal(value.groups[0]!.netPnl, 97);
  assert.equal(value.groups[0]!.deliveryFee, 2);
  assert.equal(value.series[0]!.totalPnl, 97);
  // Complete, verified closure records alone are enough.
  assert.equal(report(groups, []).series[0]!.totalPnl, 97);
  for (const row of groups.a.closureEvidence[`${SYMBOL}|Sell`]!) row.qty = '2';
  assert.deepEqual(report(groups, []).series, []);
});

test('收益：v0.14 之前退役、没有金额字段的证据显示待核对，不纳入', () => {
  const old = { symbol: SYMBOL, side: 'Sell', qty: '1', openTime: String(NOW), closeTime: String(NOW + 5 * DAY + 8 * HOUR) };
  const value = report({ a: group({ strategyStatus: 'closed', legs: { [SYMBOL]: { side: 'Sell', qty: '1' } }, closureEvidence: { [`${SYMBOL}|Sell`]: [old] } }) }, [fill('open', 'Sell', 1, 100, 1, 0)]);
  assert.equal(value.groups[0]!.status, 'pending');
  assert.ok(value.groups[0]!.issues.includes('交割或平仓收益待核对'));
  assert.equal(value.groups[0]!.remainingQty, 0);
  assert.deepEqual(value.holdings, []);
  assert.deepEqual(value.series, []);
});

test('收益：浮动盈亏需要唯一匹配的实时持仓', () => {
  const records = [fill('open', 'Buy', 1, 100, 1, 0)];
  assert.equal(report({}, records, {}, { positions: [position('1', 130)] }).groups[0]!.floatingPnl, 30);
  assert.equal(report({}, records, {}, { positions: null }).groups[0]!.floatingPnl, null);
  assert.equal(report({}, records, {}, { positions: [position('2', 130)] }).groups[0]!.floatingPnl, null);
  // Mark to market subtracts the open fee still carried by the holding.
  assert.equal(report({}, records, {}, { positions: [position('1', 130)] }).groups[0]!.markToMarketPnl, 29);
});

test('收益：已知组合缺腿时不能算完整', () => {
  const value = report({ a: group({ legs: { [SYMBOL]: { side: 'Buy', qty: '1' }, [PUT]: { side: 'Sell', qty: '1' } } }) }, [fill('open', 'Buy', 1, 100, 1, 0), fill('close', 'Sell', 1, 120, 1, 1, 'c', 'a')]);
  assert.equal(value.groups[0]!.status, 'pending');
  assert.deepEqual(value.series, []);
});

test('收益：同一合约被两组持有时不估浮动，平掉一组后重新判断', () => {
  const records = [fill('a-open', 'Buy', 1, 100, 1, 0), fill('b-open', 'Buy', 1, 120, 1, 0, 'b')];
  const live = position('1', 130);
  assert.ok(report({}, records, {}, { positions: [live] }).groups.every(row => row.floatingPnl === null));
  records.push(fill('b-close', 'Sell', 1, 125, 1, 1, 'bc', 'b'));
  const current = byId(report({}, records, {}, { positions: [live] }));
  assert.equal(current.a!.floatingPnl, 30);
  assert.equal(current.b!.netPnl, 3);
  assert.equal(current.b!.floatingPnl, null);
  // Duplicate live observations never prove unique ownership.
  assert.ok(report({}, records, {}, { positions: [live, live] }).groups.every(row => row.floatingPnl === null));
  assert.equal(byId(report({}, records, {}, { positions: [{ ...live, markPrice: 140 }] })).a!.floatingPnl, 40);
});

test('收益：订单未结束与数量更正留在所属组合', () => {
  const groups = { a: group(), b: group(), ac: group({ type: 'close', openingGroup: 'a' }) };
  const records = [fill('a-open', 'Buy', 1, 100, 1, 0), fill('b-open', 'Sell', 1, 120, 1, 0, 'b')];
  const journal = {
    'a-journal': entry('a', 'Buy', '1', false, true), 'b-journal': entry('b', 'Sell', '1', false, false), 'close-journal': entry('ac', 'Sell', '0', true, false),
    unrelated: entry('elsewhere', 'Buy', '1', false, false),
  };
  let value = byId(report(groups, records, journal));
  assert.deepEqual(value.a!.issues, ['平仓成交仍待确认']);
  assert.deepEqual(value.b!.issues, ['开仓成交仍待确认']);
  journal['b-journal'].terminal = journal['close-journal'].terminal = true;
  assert.ok(report(groups, records, journal).groups.filter(row => row.id !== 'elsewhere').every(row => row.status === 'open'));
  journal['b-journal'].filledQty = '2';
  value = byId(report(groups, records, journal));
  assert.deepEqual(value.a!.issues, []);
  assert.deepEqual(value.b!.issues, ['开仓成交历史尚未补齐']);
});

test('收益：先进先出、手续费精确分摊，乱序与缺归属的平仓', () => {
  const records = [fill('open1', 'Sell', 2, 100, 2, 0), fill('open2', 'Sell', 1, 120, 1, 1), fill('close1', 'Buy', 2.5, 90, 0.5, 2, 'c', 'a'),
    fill('unknown', 'Buy', 1, 90, 1, 2, 'c2', 'missing'), { ...fill('manual', 'Buy', 1, 90, 1, 2, 'c3'), reduceOnly: true }];
  const value = report({}, [...[...records].reverse(), records[0]!]);
  assert.equal(value.unassignedCloses, 2);
  assert.equal(value.groups.length, 1);
  assert.equal(value.groups[0]!.netPnl, 32);
  assert.equal(value.groups[0]!.remainingQty, 0.5);
  assert.equal(value.groups[0]!.status, 'open');
  records.push(fill('close2', 'Buy', 0.5, 130, -0.1, 3, 'c4', 'a'));
  const closed = report({}, records).groups[0]!;
  assert.equal(closed.netPnl, 26.6);
  assert.equal(closed.remainingQty, 0);
});

test('收益：数量对不上的提前减仓也让到期证据不纳入', () => {
  const value = report({ a: expiryGroup(), close: group({ type: 'close', openingGroup: 'a' }) }, [fill('open', 'Sell', 1, 100, 1, 0), fill('oversized', 'Buy', 2, 50, 0, 1, 'close')]);
  assert.equal(value.groups[0]!.status, 'closed');
  assert.equal(value.groups[0]!.closureKind, 'early');
  assert.deepEqual(value.series, []);
});

test('收益：一笔没成交就结束的开仓任务不算组合开仓', () => {
  const journal = { 'tpo-f-0': entry('f', 'Buy', '0', false, true), 'tpo-s-0': entry('s', 'Buy', '0', false, true) };
  const value = report({ f: group({ status: 'failed' }), s: group({ status: 'stopped' }), r: group({ status: 'running' }) }, [], journal);
  // A running opening without fills yet is still listed (pending).
  assert.deepEqual(value.groups.map(row => [row.id, row.status]), [['r', 'pending']]);
});

test('收益：抽稀保留首尾、结束点、缺口两侧与每段最高最低', () => {
  const points = Array.from({ length: 1_000 }, (_, index) => ({ time: index * 60_000 + (index >= 500 ? 600_000 : 0), pnl: index === 250 ? 999 : index === 750 ? -999 : index % 7, ...(index === 999 ? { terminal: true as const } : {}) }));
  const thinned = thinPoints(points, 100, 180_000, point => point.pnl);
  assert.ok(thinned.length <= 110, String(thinned.length));
  assert.equal(thinned[0]!.time, 0);
  assert.equal(thinned.at(-1)!.terminal, true);
  assert.ok(thinned.some(point => point.pnl === 999) && thinned.some(point => point.pnl === -999));
  // The break sits on the first point after the gap and nowhere else.
  assert.deepEqual(thinned.filter(point => point.gapBefore).map(point => point.time), [500 * 60_000 + 600_000]);
  assert.ok(thinned.some(point => point.time === 499 * 60_000));
  // Short series pass through whole, still marking the gap.
  assert.deepEqual(thinPoints([{ time: 0, pnl: 1 }, { time: 60_000, pnl: 2 }, { time: 600_000, pnl: 3 }], 100, 180_000, point => point.pnl).map(point => point.gapBefore ?? false), [false, false, true]);
});

test('收益：同毫秒分批平仓行带不同 orderId 或数量时不误去重', () => {
  const part1 = { symbol: SYMBOL, side: 'Sell', qty: '0.4', orderId: 'o-1', openTime: String(NOW), closeTime: String(NOW + 5 * DAY + 8 * HOUR), avgEntryPrice: '100', totalPnl: '38', totalOpenFee: '0.4', totalCloseFee: '0', deliveryFee: '0.8' };
  const part2 = { symbol: SYMBOL, side: 'Sell', qty: '0.6', orderId: 'o-2', openTime: String(NOW), closeTime: String(NOW + 5 * DAY + 8 * HOUR), avgEntryPrice: '100', totalPnl: '59', totalOpenFee: '0.6', totalCloseFee: '0', deliveryFee: '1.2' };
  const groups = { a: group({ strategyStatus: 'closed', legs: { [SYMBOL]: { side: 'Sell', qty: '1' } }, closureEvidence: { [`${SYMBOL}|Sell`]: [part1, part2] } }) };
  const value = report(groups, []);
  assert.equal(value.groups[0]!.netPnl, 97);
  assert.equal(value.groups[0]!.deliveryFee, 2);
  assert.deepEqual(value.groups[0]!.issues, []);
  assert.equal(value.series[0]!.totalPnl, 97);
});

const LOW_PUT = 'BTC-6SEP26-90000-P-USDT';
const NEXT_PUT = 'BTC-13SEP26-95000-P-USDT';

test('收益：跨期前腿金额缺失仍按核实数量退役，后腿平完不再占用持仓', () => {
  const row = { symbol: SYMBOL, side: 'Sell', qty: '1', openTime: String(NOW), closeTime: String(NOW + 5 * DAY + 8 * HOUR) };
  const groups = { a: group({ strategyStatus: 'open', closureEvidence: { [`${SYMBOL}|Sell`]: [row] } }) };
  const fills = [fill('near', 'Sell', 1, 100, 1, 0), fill('far', 'Buy', 1, 200, 1, 0, 'a', null, NEXT_PUT)];
  const open = report(groups, fills);
  assert.equal(open.groups[0]!.status, 'pending');
  assert.equal(open.groups[0]!.remainingQty, 1);
  assert.equal(open.holdings[0]!.expiryPnl, null);
  const flat = report(groups, [...fills, fill('end', 'Sell', 1, 250, 1, 6, 'close', 'a', NEXT_PUT)]);
  assert.equal(flat.groups[0]!.remainingQty, 0);
  assert.deepEqual(flat.holdings, []);
  row.qty = '0.5';
  assert.equal(report(groups, fills).groups[0]!.remainingQty, 2);
});

test('收益：已结清组合缺逐笔时不再占用同向新组估值，仍持有的两组继续拒绝分摊', () => {
  const fills = [fill('old', 'Buy', 1, 100, 1, 0), fill('new', 'Buy', 1, 110, 1, 1, 'b')];
  const positions = [position('1', 130)];
  const retired = report({ a: group({ strategyStatus: 'closed' }), b: group() }, fills, {}, { positions });
  assert.equal(byId(retired).b!.markToMarketPnl, 19);
  const shared = report({ a: group(), b: group() }, fills, {}, { positions });
  assert.deepEqual(shared.groups.map(row => row.markToMarketPnl), [null, null]);
});

const mark = (symbol: string, side: 'Buy' | 'Sell', size: string, markPrice: number): Position => ({ symbol, side, size, avgPrice: 0, markPrice, unrealisedPnl: 0 });

test('收益：持仓组合给出当前浮动盈亏与到期最高盈利、最大亏损', () => {
  const spread = [fill('sp', 'Sell', 1, 500, 1, 0, 'a', null, PUT), fill('bp', 'Buy', 1, 200, 1, 0, 'a', null, LOW_PUT)];
  const value = report({ a: group() }, spread, {}, { positions: [mark(PUT, 'Sell', '1', 400), mark(LOW_PUT, 'Buy', '1', 150)] });
  const row = value.groups[0]!;
  // 收到权利金 300、已付手续费 2：行权价之上全收，90000 之下亏掉 5000 的价差。
  assert.deepEqual(row.expiryPnl, { max: 298, min: -4702 });
  assert.equal(row.floatingPnl, 50);
  assert.equal(row.markToMarketPnl, 48);
  assert.deepEqual(value.holdings, [{ currency: 'USDT', openCount: 1, valuedCount: 1, markToMarketPnl: 48, expiryPnl: { max: 298, min: -4702 }, expiryBasis: 'combined' }]);
});

test('收益：有限风险价差加待核对裸卖看涨，按实有敞口计组数，两项汇总都不能只算价差', () => {
  const groups = { a: group(), b: group(), close: group({ type: 'close', openingGroup: 'b' }) };
  const spread = [fill('sp', 'Sell', 1, 500, 1, 0, 'a', null, PUT), fill('bp', 'Buy', 1, 200, 1, 0, 'a', null, LOW_PUT)];
  const short = fill('sc', 'Sell', 1, 300, 1, 0, 'b');
  const positions = [mark(PUT, 'Sell', '1', 400), mark(LOW_PUT, 'Buy', '1', 150), mark(SYMBOL, 'Sell', '1', 250)];
  const pending = { currency: 'USDT', openCount: 2, valuedCount: 1, markToMarketPnl: null, expiryPnl: null, expiryBasis: null };

  const closing = report(groups, [...spread, short], { close: entry('close', 'Buy', '0', true, false) }, { positions });
  assert.deepEqual(byId(closing).a!.expiryPnl, { max: 298, min: -4702 });
  assert.equal(byId(closing).a!.markToMarketPnl, 48);
  assert.deepEqual(byId(closing).b!.issues, ['平仓成交仍待确认']);
  assert.deepEqual(closing.holdings, [pending]);

  const missingClose = report(groups, [...spread, short], { close: entry('close', 'Buy', '0.4', true, true) }, { positions });
  assert.deepEqual(byId(missingClose).b!.issues, ['平仓成交历史尚未补齐']);
  assert.equal(byId(missingClose).b!.remainingQty, 0.6);
  assert.deepEqual(missingClose.holdings, [pending]);
  const retired = report({ ...groups, b: group({ strategyStatus: 'closed' }) }, [...spread, short], { close: entry('close', 'Buy', '1', true, true) }, { positions });
  assert.equal(byId(retired).b!.status, 'pending');
  assert.equal(byId(retired).b!.remainingQty, 0);
  assert.equal(retired.holdings[0]!.openCount, 1);

  // The journal confirms 1 BTC even if the trade ledger has not yet received a single fill for this leg.
  const opening = { b: entry('b', 'Sell', '1', false, true) };
  for (const fills of [[], [{ ...short, execQty: 0.4 }]]) {
    const missing = report(groups, [...spread, ...fills], opening, { positions });
    const b = byId(missing).b!;
    assert.ok(b.issues.includes('开仓成交历史尚未补齐'));
    assert.equal(b.remainingQty, 1);
    assert.deepEqual(missing.holdings, [pending]);
  }
  const reconciled = report(groups, [...spread, short], opening, { positions });
  assert.deepEqual(reconciled.holdings, [{ ...pending, valuedCount: 2, markToMarketPnl: 97, expiryPnl: { max: 597, min: null }, expiryBasis: 'combined' }]);
});

test('收益：全待核对的币种单独汇总，排除仅有开仓计划及已全部平仓的待核对组合', () => {
  const usdc = SYMBOL.replace('-USDT', '-USDC');
  const groups = {
    a: group(), b: group(), c: group(), d: group({ status: 'running', legs: { [SYMBOL]: { side: 'Buy', qty: '1' } } }),
    close: group({ type: 'close', openingGroup: 'b' }),
  };
  const records = [
    fill('a', 'Buy', 1, 100, 1, 0, 'a', null, usdc),
    fill('b', 'Sell', 1, 300, 1, 0, 'b'), fill('bc', 'Buy', 1, 200, 1, 1, 'close', 'b'),
  ];
  const journal = { close: entry('close', 'Buy', '1', true, false), c: entry('c', 'Sell', '0.5', false, true) };
  const value = report(groups, records, journal, { positions: [mark(usdc, 'Buy', '1', 120)] });
  assert.deepEqual(value.groups.filter(row => row.status === 'pending' && row.remainingQty === 0).map(row => row.id).sort(), ['b', 'd']);
  assert.deepEqual(value.holdings, [
    { currency: 'USDC', openCount: 1, valuedCount: 1, markToMarketPnl: 19, expiryPnl: { max: null, min: -101 }, expiryBasis: 'combined' },
    { currency: 'USDT', openCount: 1, valuedCount: 0, markToMarketPnl: null, expiryPnl: null, expiryBasis: null },
  ]);
});

test('收益：同一到期日的多组合并推算到期盈亏，裸卖看涨亏损无上限、买入看涨盈利无上限', () => {
  const fills = [
    fill('sp', 'Sell', 1, 500, 1, 0, 'a', null, PUT), fill('bp', 'Buy', 1, 200, 1, 0, 'a', null, LOW_PUT),
    fill('sc', 'Sell', 1, 300, 1, 0, 'b'),
  ];
  const value = report({ a: group(), b: group() }, fills);
  assert.deepEqual(byId(value).b!.expiryPnl, { max: 299, min: null });
  // 读不到持仓时不估值，到期盈亏仍可推算。
  assert.deepEqual(value.holdings, [{ currency: 'USDT', openCount: 2, valuedCount: 0, markToMarketPnl: null, expiryPnl: { max: 597, min: null }, expiryBasis: 'combined' }]);
  assert.deepEqual(byId(report({ a: group() }, [fill('lc', 'Buy', 1, 300, 1, 0)])).a!.expiryPnl, { max: null, min: -301 });
  assert.deepEqual(expiryRange([{ strike: units('100'), call: true, qty: units('1') }, { strike: units('110'), call: true, qty: units('-1') }], units('-4')), { max: units('6'), min: units('-4') });
});

test('收益：到期日不同的多组按各组相加，部分减仓后按剩余数量推算，跨到期日的单组与已结束的组不推算', () => {
  const fills = [
    fill('sp', 'Sell', 1, 500, 1, 0, 'a', null, PUT), fill('bp', 'Buy', 1, 200, 1, 0, 'a', null, LOW_PUT),
    fill('np', 'Sell', 1, 400, 1, 0, 'c', null, NEXT_PUT),
  ];
  const apart = report({ a: group(), c: group() }, fills);
  assert.deepEqual(byId(apart).c!.expiryPnl, { max: 399, min: -94601 });
  assert.deepEqual(apart.holdings[0]!.expiryPnl, { max: 697, min: -99303 });
  assert.equal(apart.holdings[0]!.expiryBasis, 'sum');

  // 卖 1 张收 500，提前买回 0.4 张：已实现 79.4，剩 0.6 张按原成本与分摊手续费推算。
  const reduced = report({ a: group() }, [fill('sp', 'Sell', 1, 500, 1, 0, 'a', null, PUT), fill('part', 'Buy', 0.4, 300, 0.2, 1, 'x', 'a', PUT)]);
  assert.equal(reduced.groups[0]!.netPnl, 79.4);
  assert.deepEqual(reduced.groups[0]!.expiryPnl, { max: 378.8, min: -56621.2 });

  const calendar = report({ a: group() }, [fill('sp', 'Sell', 1, 500, 1, 0, 'a', null, PUT), fill('np', 'Buy', 1, 700, 1, 0, 'a', null, NEXT_PUT)]);
  assert.equal(calendar.groups[0]!.expiryPnl, null);
  assert.deepEqual(calendar.holdings.map(item => [item.openCount, item.expiryPnl, item.expiryBasis]), [[1, null, null]]);

  const ended = report({ a: expiryGroup() }, []);
  assert.equal(ended.groups[0]!.expiryPnl, null);
  assert.deepEqual(ended.holdings, []);
});

test('收益：同一到期日的组合先合并再跨到期日相加，买入看涨对冲掉另一组的裸卖看涨', () => {
  const fills = [
    fill('sc', 'Sell', 1, 300, 1, 0, 'a'),
    fill('lc', 'Buy', 1, 100, 1, 0, 'b', null, 'BTC-6SEP26-110000-C-USDT'),
    fill('np', 'Sell', 1, 400, 1, 0, 'c', null, NEXT_PUT),
  ];
  const value = report({ a: group(), b: group(), c: group() }, fills);
  assert.deepEqual(byId(value).a!.expiryPnl, { max: 299, min: null });
  assert.deepEqual(byId(value).b!.expiryPnl, { max: null, min: -101 });
  // 6SEP：卖 100000 看涨 + 买 110000 看涨，最高 198、最低 198 − 10000；13SEP：卖看跌 399 / −94601。
  assert.deepEqual(value.holdings[0]!.expiryPnl, { max: 597, min: -104403 });
  assert.equal(value.holdings[0]!.expiryBasis, 'sum');
});

const daily = (groups: Record<string, GroupInput>, executions: ExecutionRecord[], day: number, journal: Record<string, JournalInput> = {}, positions: Position[] | null = null) =>
  dailyRealized({ groups, executions, journal, positions, samples: new Map(), sampleSeconds: 60 }, NOW + day * DAY, NOW + (day + 1) * DAY, NOW + (day + 1) * DAY - 1);

test('当日净额：分日部分平仓只计当天部分，含分摊开仓费，组合仍持仓也计入', () => {
  const records = [fill('open', 'Sell', 2, 100, 2, 0), fill('close1', 'Buy', 0.5, 80, 0.1, 1, 'close', 'a'), fill('close2', 'Buy', 0.5, 200, 0.3, 2, 'close', 'a')];
  const held: Position[] = [{ ...position('1', 100), side: 'Sell' }];
  assert.deepEqual(daily({ a: group() }, records, 0, {}, held), { netUsd: 0, coverage: 'complete', note: null });
  assert.equal(daily({ a: group() }, records, 1).netUsd, 9.4);
  assert.deepEqual(daily({ a: group() }, records, 2, {}, held), { netUsd: -50.8, coverage: 'complete', note: null });
  const stale = daily({ a: group() }, records, 2);
  assert.deepEqual([stale.netUsd, stale.coverage], [-50.8, 'partial'], '持仓读数过期时亏损照计，但不能报完整');
  assert.match(stale.note!, /持仓读数过期/);
  assert.equal(daily({ a: group() }, records, 3).netUsd, 0);
});

test('当日净额：区间左闭右开，超过一百笔平仓全部计入', () => {
  const records = [fill('open', 'Sell', 150, 100, 0, 0)];
  for (let i = 0; i < 150; i++) records.push(fill(`c${i}`, 'Buy', 1, 101, 0, 1 + i / 1000, 'close', 'a'));
  assert.equal(daily({ a: group() }, records, 1).netUsd, -150);
  const edge = [fill('open', 'Sell', 2, 100, 0, 0), { ...fill('before', 'Buy', 1, 110, 0, 1, 'close', 'a'), execTime: NOW + DAY - 1 }, fill('at', 'Buy', 1, 130, 0, 1, 'close', 'a')];
  assert.equal(daily({ a: group() }, edge, 0).netUsd, -10);
  assert.equal(daily({ a: group() }, edge, 1).netUsd, -30);
});

test('当日净额：交割证据替代成交，不重复计算', () => {
  const close = { ...fill('close', 'Buy', 1, 0, 0, 5, 'c', 'a'), execTime: NOW + 5 * DAY + 8 * HOUR };
  assert.deepEqual(daily({ a: expiryGroup() }, [fill('open', 'Sell', 1, 100, 1, 0), close], 5), { netUsd: 97, coverage: 'complete', note: null });
  assert.equal(daily({ a: expiryGroup() }, [fill('open', 'Sell', 1, 100, 1, 0)], 4).netUsd, 0);
});

test('当日净额：平仓结果未确认、成交缺失或到期待核对时为缺失，不当作 0', () => {
  const open = fill('open', 'Sell', 1, 100, 1, 0), groups = { a: group(), c: group({ type: 'close', openingGroup: 'a' }) };
  assert.equal(daily(groups, [open], 1, { c1: entry('c', 'Buy', '0', true, false) }).coverage, 'missing');
  const lost = { ...entry('c', 'Buy', '1', true, true), createdAt: NOW + DAY, updatedAt: NOW + DAY + HOUR };
  assert.deepEqual([daily(groups, [open], 1, { c1: lost }).coverage, daily(groups, [open], 1, { c1: lost }).netUsd], ['missing', null]);
  assert.equal(daily(groups, [open], 2, { c1: lost }).coverage, 'complete', '往日缺口不影响今天');
  assert.equal(daily({ a: group() }, [open], 5).coverage, 'missing', '当日到期但没有交割净额');
});

test('当日净额：无法归属的平仓或持仓少于台账时标部分', () => {
  const orphan = { ...fill('x', 'Buy', 1, 80, 0, 1), reduceOnly: true, closedSize: 1, taskId: null, orderLinkId: 'manual' } as unknown as ExecutionRecord;
  assert.equal(daily({ a: group() }, [fill('open', 'Sell', 1, 100, 1, 0), orphan], 1).coverage, 'partial');
  assert.equal(daily({ a: group() }, [fill('open', 'Buy', 1, 100, 1, 0)], 1, {}, []).coverage, 'partial');
});
