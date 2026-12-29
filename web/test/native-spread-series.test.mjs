import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  nativePricePair, matchesNativeDetails, readNativeHistory, nativeHistoryWindow,
  nativePercentiles, nativeSample, appendNativeSample,
} from '../src/native-spread/native-spread-series.ts';

const hour = 3_600_000;
const now = Date.UTC(2026, 11, 28, 4, 30);
const end = now - hour / 2;
const pair = nativePricePair('BTCUSDT', 'binance', 'bybit');

function details() {
  const book = { venueSymbol: 'BTCUSDT', quoteTime: now, settleAsset: 'USDT', quoteStale: false, depthKind: 'clob' };
  return {
    symbol: 'BTCUSDT', base: 'BTC', longVenue: 'binance', shortVenue: 'bybit', fetchedAt: now,
    long: { ...book, venue: 'binance', side: 'long', bid: '99', ask: '100' },
    short: { ...book, venue: 'bybit', side: 'short', bid: '101', ask: '102' },
  };
}

function report({ base, longKey, shortKey }) {
  const leg = (key, sell) => {
    const [exchange, symbol] = key.split(':');
    const identity = JSON.stringify([exchange, symbol, base, 'USDT', null, symbol === '1000PEPEUSDT' ? 1000 : 1, null, null]);
    return {
      key, exchange, symbol, identity, status: 'ready', currency: 'USDT', error: '',
      fetchedAt: now, from: end - 720 * hour, to: end, backfillComplete: true,
      points: Array.from({ length: 720 }, (_, i) => ({ time: end - (719 - i) * hour, close: sell ? 101 : 100 })),
    };
  };
  return { schemaVersion: 1, generatedAt: now, intervalMs: hour, legs: { [longKey]: leg(longKey, false), [shortKey]: leg(shortKey, true) } };
}

test('核对原生多空、交易所、原生币名与结算币，换合约时拒绝前一个组合', () => {
  const d = details();
  assert.equal(matchesNativeDetails(d, 'BTCUSDT', 'binance', 'bybit'), true);
  assert.equal(matchesNativeDetails(d, 'ETHUSDT', 'binance', 'bybit'), false);
  assert.equal(matchesNativeDetails(d, 'BTCUSDT', 'bybit', 'binance'), false);
  d.long.venueSymbol = 'BTCUSDC';
  assert.equal(matchesNativeDetails(d, 'BTCUSDT', 'binance', 'bybit'), false);
  assert.deepEqual(nativePricePair('AAPLUSDT', 'hyperliquid', 'okx'),
    { base: 'EQUITY:AAPL', longKey: 'entropy:io:AAPL', shortKey: 'okx:AAPL-USDT-SWAP' });
  assert.equal(nativePricePair('PEPEUSDT', 'binance', 'bybit'), null);
  assert.equal(nativePricePair('BTCUSDT', 'bybit', 'bybit'), null);
});

test('平仓按空卖一相对多买一，同向保留升贴水，过滤过期、交叉盘、错时和公开询价', () => {
  const d = details();
  const live = nativeSample(d, now);
  assert.equal(live.open, 1);
  assert.equal(live.close, 100 * 3 / 99);
  assert.equal(nativeSample({ ...d, long: d.short, short: d.long }, now).close, -100 / 101);
  assert.equal(nativeSample(d, now + 30_001), null);
  for (const patch of [{ quoteTime: now - 5_001 }, { quoteStale: true }, { quoteTime: now + 5_001 },
    { quoteTime: null }, { bid: '101' }, { ask: null }, { bid: '0' }, { depthKind: 'olp_tiers' }]) {
    assert.equal(nativeSample({ ...d, long: { ...d.long, ...patch } }, now), null);
  }
});

function varDetails(reverse = false) {
  const d = details();
  const [varSide, peerSide] = reverse ? ['short', 'long'] : ['long', 'short'];
  Object.assign(d, { base: 'AAPL', symbol: 'AAPLUSDT', quantity: '2', [varSide + 'Venue']: 'variational', [peerSide + 'Venue']: 'okx' });
  const leg = d[varSide];
  Object.assign(leg, { venue: 'variational', venueSymbol: 'AAPL', settleAsset: 'USDC', assetClass: 'equity',
    depthKind: 'olp_tiers', authRequired: false, indicative: { qty: '2', bid: leg.bid, ask: leg.ask, receivedAt: now } });
  Object.assign(d[peerSide], { venue: 'okx', venueSymbol: 'AAPL-USDT-SWAP', assetClass: 'equity' });
  return d;
}

test('Var 股票双向按认证数量采样，历史不支持，拒绝同名错类、公开档和未核对股票', () => {
  for (const reverse of [false, true]) {
    const d = varDetails(reverse);
    assert.equal(nativePricePair(d.symbol, d.longVenue, d.shortVenue), null);
    assert.equal(nativeSample(d, now, '2.00').varQty, '2');
    const leg = reverse ? d.short : d.long;
    const peer = reverse ? d.long : d.short;
    for (const patch of [{ authRequired: true }, { indicative: null }, { assetClass: 'crypto' }, { assetClass: null },
      { bid: '1' }, { venueSymbol: 'MSFT' }]) {
      const rejected = { ...d, [leg.side]: { ...leg, ...patch } };
      assert.equal(nativeSample(rejected, now, '2'), null);
    }
    peer.assetClass = 'crypto';
    assert.equal(nativeSample(d, now, '2'), null);
    peer.assetClass = 'equity';
    d.base = leg.venueSymbol = 'FAKEEQ';
    peer.venueSymbol = 'FAKEEQ-USDT-SWAP';
    d.symbol = 'FAKEEQUSDT';
    assert.equal(nativeSample(d, now, '2'), null);
  }
});

test('Var 认证报价源时间不能用收件时间代替，独立校验两者新鲜度与实际询价量', () => {
  const d = varDetails();
  d.long.quoteTime = now - 20_000;
  assert.equal(nativeSample(d, now, '2'), null);
  d.long.quoteTime = now;
  d.long.indicative.receivedAt = now - 30_001;
  assert.equal(nativeSample(d, now, '2'), null);
  d.long.indicative.receivedAt = now;
  assert.equal(nativeSample(d, now, '3'), null);
  assert.equal(nativeSample(d, now, ''), null);
  d.quantity = '3';
  assert.equal(nativeSample(d, now, '3'), null);
  d.quantity = null;
  assert.equal(nativeSample(d, now, '2'), null);
  assert.equal(nativeSample(d, now, '').varQty, '2');
  d.long.indicative.qty = '0';
  assert.equal(nativeSample(d, now, ''), null);
});

test('去重、拒绝来源回退、断流后不跨缺口连线，滚动窗口清空旧点', () => {
  const sample = nativeSample(details(), now);
  const first = appendNativeSample({ rows: [], gap: true }, sample, now);
  assert.equal(appendNativeSample(first, sample, now), first);
  const gap = appendNativeSample(first, { ...sample, longAt: now - 1 }, now);
  assert.ok(gap.gap);
  const next = now + 5000;
  const again = appendNativeSample(gap, { ...sample, time: next, longAt: next, shortAt: next }, next);
  assert.deepEqual(again.rows[1], { time: now + 2500 });
  assert.equal(again.rows.length, 3);
  assert.deepEqual(appendNativeSample(again, null, next + 900_000).rows, []);
});

test('历史只读已归一基础单位，拒绝错误倍率、身份、计价币、异币抵押与未来快照', () => {
  const pepe = nativePricePair('PEPEUSDT', 'okx', 'binance');
  assert.deepEqual(pepe, { base: 'PEPE', longKey: 'okx:PEPE-USDT-SWAP', shortKey: 'binance:1000PEPEUSDT' });
  const data = report(pepe);
  assert.equal(readNativeHistory(data, pepe, now), data);
  assert.equal(nativeHistoryWindow(data, pepe, 7, now).last.reference, 1);
  assert.equal(readNativeHistory(data, pair, now), null);
  assert.equal(readNativeHistory(data, pepe, now - 6000), null);
  for (const [index, value] of [[2, 'BTC'], [3, 'USDC'], [5, 1], [7, 'USDG']]) {
    const changed = structuredClone(data);
    const leg = changed.legs[pepe.shortKey], identity = JSON.parse(leg.identity);
    identity[index] = value;
    if (index === 3) leg.currency = value;
    leg.identity = JSON.stringify(identity);
    assert.equal(readNativeHistory(changed, pepe, now), null);
  }
});

test('按完整小时对齐，边界排除窗口外数据，反向重算分母，缺档不补零', () => {
  const data = report(pair);
  data.legs[pair.shortKey].points.splice(-2, 1);
  const week = nativeHistoryWindow(data, pair, 7, now);
  assert.equal(week.rows.length, 168);
  assert.equal(week.values.length, 167);
  assert.equal(week.rows[0].time, end - 167 * hour);
  assert.deepEqual(week.rows.at(-2), { time: end - hour });
  const month = nativeHistoryWindow(data, { ...pair, longKey: pair.shortKey, shortKey: pair.longKey }, 30, now);
  assert.equal(month.values.length, 719);
  assert.ok(Math.abs(month.last.reference + 100 / 101) < 1e-12);
  assert.equal(nativeHistoryWindow(data, pair, 7, now + 168 * hour).values.length, 0);
});

test('分位采用线性插值和含并列样本的累计占比，缺盘口不显示当前排名，缺样本不估算', () => {
  const values = Array.from({ length: 25 }, (_, i) => i - 12);
  const q = nativePercentiles(values, { open: -1, close: 0 });
  assert.equal(q.p50, 0);
  assert.ok(Math.abs(q.p10 + 9.6) < 1e-10 && Math.abs(q.p90 - 9.6) < 1e-10);
  assert.equal(q.open, 48);
  assert.equal(q.close, 52);
  assert.equal(nativePercentiles(values.slice(0, 23), null), null);
  assert.equal(nativePercentiles(values, null).open, null);
  assert.equal(nativePercentiles(Array(24).fill(0), { open: 0, close: 1 }).open, 100);
});
