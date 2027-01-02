import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PAIR_PRESETS, legacyKoruPair } from '../../src/crossex/pair.ts';
import { bookTimes, displayBook } from '../src/crossex/use-crossex-books.ts';
import { PRICE_HOUR_MS as hour, perpetualPriceIdentity } from '../../src/vendor/perpetual-price-history.ts';
import { LIVE_WINDOW, extendOpenSeries, hourlySpread, readSpreadHistory, recordSpread, spreadPair, spreadUnit, topSpread } from '../src/crossex/spread-series.ts';

const bn = legacyKoruPair('BINANCE');
const book = (at, bid, ask) => ({ at, bids: [[bid, '1']], asks: [[ask, '1']] });
const a = book(10000, '99', '100'), b = book(12000, '101', '102');
const initial = { rows: [], gap: true };

test('CrossEx 盘口校时只记服务端观测，慢读和滞留响应都不能给旧盘口续期', () => {
  const quote = { ...a, venue: 'BYBIT' };
  const slow = { startedAt: 100, receivedAt: 6600, serverAt: 10000 };
  const first = bookTimes(slow, -Infinity, 6600);
  assert.equal(first.streamTime, 10000);
  assert.equal(first.time, 16500);
  assert.equal(displayBook(null, quote, first).book, null);
  assert.equal(displayBook(a, quote, first).source, 'WS');
  assert.equal(displayBook({ ...a, at: 11001 }, quote, first).book, null, '不能借请求耗时放行未来报价');
  assert.equal(displayBook(a, quote, first, a.at).book, null, '保留撤盘证据');

  const quick = { startedAt: 6720, receivedAt: 6740, serverAt: 10130 };
  const next = bookTimes(quick, first.offset, 6740);
  assert.equal(next.time, 10150);
  assert.equal(displayBook(null, quote, next).source, 'REST 回退');
  assert.equal(displayBook(null, { ...quote, at: 4150 }, next).book, null);
  // 同一快照重新挂载，接收时刻不能重置。盘口满 6 秒即失效。
  assert.equal(displayBook(a, null, bookTimes(slow, -Infinity, 12599)).book, a);
  assert.equal(displayBook(a, null, bookTimes(slow, -Infinity, 12600)).book, null);
  // 服务端先生成，再在网络中滞留。已见推送时间在断流后仍阻止旧帧与旧 REST。
  const delayed = bookTimes(slow, 10000 - slow.startedAt, slow.receivedAt);
  assert.equal(delayed.streamTime, 16500);
  assert.equal(displayBook(a, quote, delayed).book, null);
  const replay = bookTimes(quick, delayed.offset, 6740);
  assert.equal(replay.time, 16640);
  assert.equal(displayBook(null, quote, replay).book, null);
});

test('KORU 按完整场所与实际方向确定多空和监控目录，排除异币与同名异物', () => {
  assert.deepEqual(spreadPair(bn).history, { base: 'EQUITY:KORU', longKey: 'gate:KORU_USDT', shortKey: 'binance:KORUUSDT' });
  assert.equal(spreadPair(legacyKoruPair('OKX')).history.shortKey, 'okx:KORU-USDT-SWAP');
  const reverse = spreadPair({ ...bn, legA: { ...bn.legA, side: 'SHORT' }, legB: { ...bn.legB, side: 'LONG' } });
  assert.equal(reverse.reverse, true);
  assert.equal(reverse.history.longKey, 'binance:KORUUSDT');
  assert.equal(reverse.history.shortKey, 'gate:KORU_USDT');
  assert.equal(spreadPair({ ...bn, ratio: '2' }).history, null);
  assert.equal(spreadPair({ ...bn, legB: { ...bn.legB, side: 'LONG' } }).history, null);
  assert.equal(spreadPair({ ...bn, legB: { ...bn.legB, symbol: 'BINANCE_FUTURE_KORU_USDC' } }), null);
  assert.equal(spreadPair({ ...bn, legA: { ...bn.legA, venue: 'OKX' } }), null);
  assert.equal(spreadPair({ ...bn, legB: { ...bn.legB, symbol: 'ASTER_FUTURE_KORU_USDT', venue: 'ASTER' } }).history.shortKey, 'aster:KORUUSDT');
  assert.equal(spreadPair({ ...bn, legA: { ...bn.legA, symbol: 'GATE_FUTURE_TQQQ_USDT' },
    legB: { ...bn.legB, symbol: 'BINANCE_FUTURE_TQQQ_USDT' } }), null);
});

test('普通一档分别按买入价计算正、负、零价差，A 空 B 多反向取价', () => {
  assert.equal(topSpread('0.0000001001', '0.0000001'), '10.00000000');
  assert.equal(topSpread('1', '0'), undefined);
  assert.equal(topSpread('bad', '1'), undefined);
  const { last } = recordSpread(initial, a, b, false, false);
  assert.equal(last.time, 12000);
  assert.equal(last.open, 100);
  assert.equal(last.close, -294.11764706);
  assert.equal(spreadUnit(last, 'USDT').open, 1);
  assert.equal(spreadUnit(last, 'USDT').close, -3);
  assert.equal(spreadUnit(last, 'bp').open, 100);
  assert.equal(last.first, '100');
  assert.equal(last.second, '101');
  const reverse = recordSpread(initial, a, b, true, false).last;
  assert.equal(reverse.open, last.close);
  assert.equal(reverse.close, last.open);
  assert.equal(recordSpread(initial, a, book(10000, '100', '101'), false, false).last.open, 0);
  assert.equal(recordSpread(initial, a, book(10000, '104', '103'), false, false).last, undefined);
});

test('异标的只按 A、B 原序显示每单位中间价差，不使用对冲倍数', () => {
  const pair = spreadPair(PAIR_PRESETS.find(p => p.legB.symbol === 'GATE_FUTURE_EWY_USDT'));
  assert.equal(pair.history, null);
  const { last } = recordSpread(initial, a, b, pair.reverse, true);
  assert.equal(last.difference, -2);
  assert.equal(last.first, '99.5');
  assert.equal(last.second, '101.5');
  assert.equal(last.open, undefined);
});

test('采样按源秒去重，缺腿、时差超限、任一腿倒序和长时间停顿留下缺口，保留窗口有界', () => {
  const add = (trail, x, y) => recordSpread(trail, x && { ...a, at: x }, y && { ...b, at: y }, false, false);
  const start = add(initial, 10000, 12000);
  assert.equal(add(start, 11999, 12500).rows, start.rows);
  for (const lost of [add(start, null, 12001), add(start, 10000, 12001), add(start, 13000, 11999)]) {
    assert.ok(lost.gap);
    assert.equal(lost.rows.length, 1);
    const recovered = add(lost, 13000, 13000);
    assert.deepEqual(recovered.rows[1], { time: 12500 });
    assert.equal(recovered.gap, false);
  }
  assert.deepEqual(add(start, 18000, 18000).rows[1], { time: 15000 });
  const later = 12000 + LIVE_WINDOW;
  assert.equal(add(start, later, later).rows.length, 1);
});

test('同秒未落点的行情和单腿更新也阻止旧 REST 回填，恢复首点前保留断线', () => {
  const add = (trail, x, y) => recordSpread(trail, x && { ...a, at: x }, y && { ...b, at: y }, false, false);
  const start = add(initial, 10000, 10000);
  const observed = add(start, 10900, 10900);
  assert.equal(observed.rows, start.rows);
  assert.equal(observed.gap, false);
  for (const regressed of [add(observed, 11010, 10100), add(observed, 10100, 11010),
    add(add(start, 10900, null), 10100, 11010), add(add(start, null, 10900), 11010, 10100)]) {
    assert.equal(regressed.gap, true);
    assert.equal(regressed.rows, start.rows);
    const resumed = add(regressed, 11100, 11200);
    assert.equal(resumed.gap, false);
    assert.deepEqual(resumed.rows.map(p => p.open), [100, undefined, 100]);
    assert.deepEqual(resumed.rows.map(p => p.time), [10000, 10600, 11200]);
  }
});

test('B 规格待确认时仍记住有效 A，暂停期间不落点，恢复后不接纳较早的 A 盘', () => {
  const start = recordSpread(initial, a, { ...b, at: 10000 }, false, false);
  const left = displayBook({ ...a, at: 10900 }, null, 10900);
  const right = displayBook({ ...b, at: 10900, native: 'old' },
    { ...b, at: 10900, venue: 'OKX', bookSpec: { at: 10900, native: 'new', value: '1' } }, 10900);
  assert.equal(right.source, '规格待确认');
  const paused = recordSpread(start, left.book, right.book, false, false, true);
  assert.equal(paused.seenA, 10900);
  assert.equal(paused.rows, start.rows);
  const fallback = displayBook(null, { ...a, at: 10100, venue: 'GATE' }, 11100);
  const blocked = recordSpread(paused, fallback.book, { ...b, at: 11100 }, false, false, false);
  assert.equal(blocked.gap, true);
  assert.equal(blocked.rows, start.rows);
  const both = recordSpread(blocked, { ...a, at: 11200 }, { ...b, at: 11200 }, false, false, true);
  assert.equal(both.seenA, 11200);
  assert.equal(both.seenB, 11200);
  assert.equal(both.rows, start.rows);
  assert.deepEqual(recordSpread(both, b, b, false, false, false).rows.map(p => p.time), [10000, 11000, 12000]);
});

test('图例跟随秒内最新报价，断流的旧 REST 不参与当前价差，单腿满 6 秒暂停', () => {
  const start = recordSpread(initial, a, { ...b, at: 10000 }, false, false);
  const left = { ...a, at: 10900 }, right = book(10900, '102', '103');
  const next = recordSpread(start, left, right, false, false);
  assert.equal(next.rows.length, 1);
  assert.equal(next.rows[0].open, 100);
  assert.equal(next.last.time, 10900);
  assert.equal(next.last.open, 200);
  const fallback = displayBook(null, { ...b, at: 10100, venue: 'BINANCE' }, 11200).book;
  assert.equal(fallback.at, 10100);
  const blocked = recordSpread(next, { ...a, at: 11200 }, fallback, false, false);
  assert.equal(blocked.gap, true);
  assert.equal(blocked.rows, next.rows);
  const sample = now => recordSpread(next, displayBook(left, null, now).book, displayBook(right, null, now).book, false, false);
  assert.equal(sample(16500).last.open, 200);
  assert.equal(sample(16500).gap, false);
  assert.equal(sample(16900).gap, true);
});

test('历史拒绝过期身份、倍率、计价币、错误场所、未来记录与缺腿，只按同一已收盘小时相减', () => {
  const now = Date.UTC(2026, 11, 23, 12);
  const pair = spreadPair(bn).history;
  const leg = (key, points, base = pair.base, multiplier = 1) => {
    const [exchange, symbol] = key.split(':');
    const identity = perpetualPriceIdentity({ base, exchange, symbol, multiplier, quoteCurrency: 'USDT' });
    return { key, identity, exchange, symbol, currency: 'USDT', status: 'ready', fetchedAt: now,
      from: now - 72 * hour, to: now, points, error: '', backfillComplete: false };
  };
  const long = leg(pair.longKey, [{ time: now - 2 * hour, close: 100 }, { time: now, close: 100 }]);
  const short = leg(pair.shortKey, [{ time: now - 2 * hour, close: 99 }, { time: now - hour, close: 100 }, { time: now, close: 102 }]);
  const report = { schemaVersion: 1, intervalMs: hour, generatedAt: now, legs: { [long.key]: long, [short.key]: short } };
  assert.equal(readSpreadHistory(report, pair, 'USDT', now), report);
  assert.equal(readSpreadHistory(report, pair, 'USDC', now), null);
  assert.equal(readSpreadHistory(report, spreadPair(legacyKoruPair('OKX')).history, 'USDT', now), null);
  assert.equal(readSpreadHistory(report, pair, 'USDT', now - 6000), null);
  for (const bad of [leg(long.key, [], 'KORU'), leg(long.key, [], pair.base, 1000), undefined]) {
    assert.equal(readSpreadHistory({ ...report, legs: { ...report.legs, [long.key]: bad } }, pair, 'USDT', now), null);
  }
  for (const days of [3, 7, 30]) {
    const rows = hourlySpread(long.points, short.points, days, now + 12345);
    assert.equal(rows.length, days * 24);
    assert.equal(rows[0].time, now - (days * 24 - 1) * hour);
    assert.deepEqual(rows.slice(-3).map(p => p.difference), [-100, undefined, 200]);
    assert.deepEqual(rows.slice(-3).map(p => spreadUnit(p, 'USDT').difference), [-1, undefined, 2]);
    assert.equal(rows.at(-1).time, now);
  }
});

test('工作台长窗口价格、价差按同一点取样，间断不接线且只保留一天', () => {
  const point = time => ({ time, open: 17.33, first: '3.37000', second: '3.37584' });
  const rows = extendOpenSeries([], point(15000), false);
  assert.deepEqual(rows, [point(15000)]);
  assert.equal(extendOpenSeries(rows, point(18000), false), rows);
  assert.equal(extendOpenSeries(rows, point(10000), false), rows);
  const gap = extendOpenSeries(rows, point(20000), true);
  assert.deepEqual(gap, [{ time: 15000 }]);
  assert.equal(extendOpenSeries(gap, point(22000), false), gap);
  assert.deepEqual(extendOpenSeries(gap, point(32000), false), [{ time: 15000 }, point(32000)]);
  assert.deepEqual(extendOpenSeries(rows, point(45000), true), [point(15000), { time: 30000 }, point(45000)]);
  assert.deepEqual(extendOpenSeries(rows, point(915000), false), [point(15000), { time: 900000 }, point(915000)]);
  const day = Array.from({ length: 5760 }, (_, i) => point(i * 15000));
  const next = extendOpenSeries(day, point(86400000), false);
  assert.equal(next.length, 5760);
  assert.equal(next[0].time, 15000);
  assert.equal(next.at(-1).time, 86400000);
});
