import assert from 'node:assert/strict';
import { test } from 'node:test';
import { legacyKoruPair } from '../../src/crossex/pair.ts';
import { BN_PEPE_CONTRACT, OK_PEPE_CONTRACT } from '../../src/crossex/pepe.ts';
import { historyIdentity } from '../../src/crossex/price-identity.ts';
import { PRICE_WINDOWS } from '../../src/crossex/price-window.ts';
import { entryBasisView } from '../src/crossex/desk-insights.ts';
import { portfolioQuote } from '../src/crossex/portfolio-form.ts';
import { pairName } from '../src/crossex/workbench-view.ts';
import { priceLabel, tradeHistory, tradeIdentity } from '../src/crossex/trade-trend.ts';

const pair = legacyKoruPair('BINANCE');
const identity = tradeIdentity(pair);
const minute = 60_000;
const to = Date.UTC(2026, 11, 30, 1);
const point = (close, time = to) => ({ time, close });
function chart(a = [point(100)], b = [point(101)], config = pair) {
  return {
    a: { symbol: config.legA.symbol, points: a }, b: { symbol: config.legB.symbol, points: b },
    at: to + 3_000, to, from: to - 60 * minute, intervalMs: minute, minutes: 60,
  };
}
const leg = (symbol, side) => ({ symbol, side, venue: symbol.split('_')[0] });
const custom = (a, b, ratio = '1') => ({ id: 'custom', ratio, ratioMode: 'qty', legA: leg(a, 'LONG'), legB: leg(b, 'SHORT') });
const aave = custom('OKX_FUTURE_AAVE_USDT', 'BINANCE_FUTURE_AAVE_USDC');
const fx = (...points) => ({ symbol: 'BINANCE_SPOT_USDC_USDT', points });

test('AAVE 跨币仅在历史图用当期现货收盘价折算，方向和分母随多腿变化', () => {
  for (const reverse of [false, true]) {
    const config = reverse ? { ...aave, legA: { ...aave.legA, side: 'SHORT' }, legB: { ...aave.legB, side: 'LONG' } } : aave;
    const id = historyIdentity(config);
    assert.equal(id.fxSide, reverse ? 'long' : 'short');
    assert.equal(id.unit, 'USDT');
    assert.equal(tradeIdentity(config), null);
    assert.equal(portfolioQuote({ pair: config, at: to, spreadBps: '1' }, to), 'missing');
    const prices = [point(100, to - minute), point(100)];
    const snapshot = { ...chart(prices, prices, config), fx: fx(point(0.99, to - minute), point(1.01)) };
    const { rows } = tradeHistory(snapshot, id, 60);
    assert.equal(rows.at(-2)[id.fxSide], 99);
    assert.equal(rows.at(-2).spread, reverse ? 101.01010101 : -100);
    assert.equal(rows.at(-1)[id.fxSide], 101);
    assert.equal(rows.at(-1).usdc, 100);
    assert.equal(rows.at(-1).spread, reverse ? -99.00990099 : 100);
    const swapped = historyIdentity({ ...config, legA: config.legB, legB: config.legA });
    assert.deepEqual(tradeHistory({ ...snapshot, a: snapshot.b, b: snapshot.a }, swapped, 60).rows, rows);
  }
});

test('跨币缺同期汇率时保留原价，拒绝错误汇率、错位与无成交时段', () => {
  const id = historyIdentity(aave);
  const snapshot = chart([point(100)], [point(101)], aave);
  for (const rates of [undefined, fx(point(1, to - minute)), { ...fx(), error: '超时' }]) {
    const { rows, error } = tradeHistory({ ...snapshot, fx: rates }, id, 60);
    assert.deepEqual(rows.at(-1), { time: to, long: 100, usdc: 101, fx: undefined, short: undefined, spread: undefined });
    if (!rates?.points.length) assert.match(error, /USDC\/USDT/);
  }
  for (const rates of [fx(point(1, to - 1)), fx(point(0)), fx(point(-1)), fx(point(NaN)), fx(point(1), point(1)),
    { ...fx(point(1)), error: '过期' }, { ...fx(point(1)), symbol: 'BINANCE_FUTURE_USDC_USDT' }]) {
    assert.throws(() => tradeHistory({ ...snapshot, fx: rates }, id, 60), /成交行情/);
  }
  const oneLeg = tradeHistory({ ...chart([], [point(100)], aave), fx: fx(point(0.98)) }, id, 60).rows.at(-1);
  assert.equal(oneLeg.short, 98);
  assert.equal(oneLeg.spread, undefined);
  assert.equal(tradeHistory({ ...chart(), fx: fx(point(0.5)) }, identity, 60).rows.at(-1).spread, 100);
});

test('历史换算按实际报价识别 USDC 腿，拒绝异标的、错误配比和无法核实的原生合约', () => {
  const eth = 'HYPERLIQUID_FUTURE_ETH_USDC';
  assert.equal(historyIdentity(custom(eth, 'BINANCE_FUTURE_ETH_USDT')).fxSide, null);
  assert.equal(historyIdentity(custom(eth, 'BINANCE_FUTURE_ETH_USDC')).fxSide, 'short');
  assert.equal(historyIdentity(custom('HYPERLIQUID_FUTURE_HYPE_USDC', 'BINANCE_FUTURE_HYPE_USDC')).fxSide, null);
  for (const invalid of [
    custom('KRAKEN_FUTURE_AAVE_USD', aave.legB.symbol), custom('OKX_FUTURE_AAVE_USDC', aave.legB.symbol),
    custom('OKX_FUTURE_ETH_USDT', aave.legB.symbol), custom('GATE_FUTURE_TQQQ_USDT', 'BINANCE_FUTURE_TQQQ_USDC'),
    { ...aave, legB: { ...aave.legB, side: 'LONG' } }, { ...aave, ratioMode: 'notional' },
    { ...aave, ratio: '2' }, { ...aave, indexQtyRatio: '1' },
  ]) assert.equal(historyIdentity(invalid), null);
});

test('六档窗口按已收盘右边界对齐，切换时间范围不复用旧结果', () => {
  const steps = [1, 1, 1, 5, 15, 60];
  PRICE_WINDOWS.forEach((minutes, i) => {
    const snapshot = { ...chart(), minutes, from: to - minutes * minute, intervalMs: steps[i] * minute };
    const { rows } = tradeHistory(snapshot, identity, minutes);
    assert.equal(rows.length, [15, 60, 240, 288, 672, 720][i]);
    assert.equal(rows[0].time, snapshot.from + snapshot.intervalMs);
    assert.deepEqual(rows.at(-1), { time: to, long: 100, short: 101, spread: 100 });
    assert.throws(() => tradeHistory(snapshot, identity, minutes === 15 ? 60 : 15), /时间范围/);
  });
});

test('按实际方向用空腿减多腿，分母跟随多腿，反向与零价差可区分', () => {
  const reversed = tradeIdentity({ ...pair, legA: { ...pair.legA, side: 'SHORT' }, legB: { ...pair.legB, side: 'LONG' } });
  assert.equal(reversed.long, 'Binance');
  assert.equal(reversed.short, 'Gate');
  const { rows } = tradeHistory(chart([point(100, to - minute), point(105)], [point(100, to - minute), point(110)]), reversed, 60);
  assert.equal(rows.at(-2).spread, 0);
  assert.deepEqual(rows.at(-1), { time: to, long: 110, short: 105, spread: -454.54545455 });
});

test('1000PEPE 按合约原生单位折为每 PEPE 的价格，配比和腿顺序需匹配', () => {
  for (const [left, right, ratio, a, b, expected] of [
    [BN_PEPE_CONTRACT, OK_PEPE_CONTRACT, '1000', 0.01, 0.00001001, 10],
    [OK_PEPE_CONTRACT, BN_PEPE_CONTRACT, '0.001', 0.00001001, 0.01, -9.99000999],
  ]) {
    const config = custom(left, right, ratio);
    const id = tradeIdentity(config);
    assert.equal(id.base, 'PEPE');
    assert.equal(tradeIdentity({ ...config, ratio: '1' }), null);
    const { rows } = tradeHistory(chart([point(a)], [point(b)], config), id, 60);
    assert.equal(rows.at(-1).spread, expected);
    assert.equal(Math.min(rows.at(-1).long, rows.at(-1).short), 0.00001);
  }
});

test('同名异物、场所失配、异标的、异计价、名义或非等量多空均不直接比较原价', () => {
  for (const invalid of [
    custom('GATE_FUTURE_TQQQ_USDT', 'BINANCE_FUTURE_TQQQ_USDT'),
    custom('GATE_FUTURE_KORU_USDT', 'BINANCE_FUTURE_EWY_USDT'),
    custom('GATE_FUTURE_ETH_USDT', 'BINANCE_FUTURE_ETH_USDC'),
    custom('OKX_FUTURE_ETH_USDC', 'BINANCE_FUTURE_ETH_USDC'),
    { ...pair, legB: { ...pair.legB, venue: 'OKX' } },
    { ...pair, legB: { ...pair.legB, side: pair.legA.side } },
    { ...pair, ratioMode: 'notional' }, { ...pair, ratio: '2' }, { ...pair, ratio: 'bad' }, { ...pair, navQtyRatio: '2' },
  ]) assert.equal(tradeIdentity(invalid), null);
});

test('Hyperliquid 主盘按实际计价币判断可比性，不能把结算币当作价格单位', () => {
  assert.equal(tradeIdentity(custom('HYPERLIQUID_FUTURE_ETH_USDC', 'BINANCE_FUTURE_ETH_USDC')), null);
  assert.equal(tradeIdentity(custom('HYPERLIQUID_FUTURE_ETH_USDC', 'BINANCE_FUTURE_ETH_USDT')).unit, 'USDT');
  assert.equal(tradeIdentity(custom('HYPERLIQUID_FUTURE_HYPE_USDC', 'BINANCE_FUTURE_HYPE_USDC')).unit, 'USDC');
});

test('单腿缺数、整腿失败与断流留空，不填补错位收盘价或伪造最新读数', () => {
  const { rows } = tradeHistory(chart([point(103, to - minute), point(100, to - 2 * minute)],
    [point(101, to - 2 * minute), point(102)]), identity, 60);
  assert.equal(rows.at(-3).spread, 100);
  assert.deepEqual(rows.at(-2), { time: to - minute, long: 103, short: undefined, spread: undefined });
  assert.deepEqual(rows.at(-1), { time: to, long: undefined, short: 102, spread: undefined });
  const snapshot = chart([]);
  snapshot.a.error = '超时';
  const result = tradeHistory(snapshot, identity, 60);
  assert.match(result.error, /Gate 超时/);
  assert.equal(result.rows.at(-1).spread, undefined);
  assert.equal(result.rows.at(-1).short, 101);
});

test('回包腿错配、重复或越界、未闭合、错误夹带旧点、时间粒度或收盘价非法时拒绝展示', () => {
  const snapshot = chart();
  for (const invalid of [
    { a: snapshot.b }, { a: { ...snapshot.a, error: '失败' } }, { b: null },
    { at: to - 1 }, { at: to + minute }, { intervalMs: 5 * minute }, { from: snapshot.from + minute },
    chart([point(99), point(101)]), chart([point(99, snapshot.from)]), chart([point(99, to - 1)]),
    chart([point(99, to + minute)]), chart([point('9')]), chart([point(0)]), chart([point(Infinity)]), chart([point(-1)]),
  ]) assert.throws(() => tradeHistory({ ...snapshot, ...invalid }, identity, 60), /成交行情/);
});

test('Hyperliquid 的合约结算币不决定报价单位，组合列表与历史、开仓价差采用相同口径', () => {
  for (const [base, quote, unit] of [['ETH', 'USDC', 'USDT'], ['ETH', 'USDT', 'USDT'], ['HYPE', 'USDC', 'USDC']]) {
    const pair = custom('HYPERLIQUID_FUTURE_' + base + '_USDC', 'BINANCE_FUTURE_' + base + '_' + quote);
    const row = { pair, at: to, ownedA: '1', ownedB: '-1', spreadBps: '10',
      entryBasis: { avgPriceA: '100', avgPriceB: '100.1', spreadBps: '10' } };
    const same = unit === quote;
    assert.equal(priceLabel(pair.legA.symbol), unit === 'USDT' ? 'USDT（USDC 结算）' : 'USDC');
    assert.equal(pairName(pair), same ? base + '/' + unit : 'ETH/USDT / ETH/USDC');
    assert.equal(tradeIdentity(pair)?.unit, same ? unit : undefined);
    assert.equal(portfolioQuote(row, to), same ? 'fresh' : 'missing');
    const entry = entryBasisView(row, true);
    assert.equal(entry.quoteA, unit);
    assert.equal(entry.crossQuote, !same);
    assert.equal(entry.spreadCompact != null, same);
  }
});
