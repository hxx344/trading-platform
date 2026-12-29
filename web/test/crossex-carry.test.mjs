import assert from 'node:assert/strict';
import { test } from 'node:test';
import { legacyKoruPair, quoteCoinOf } from '../../src/crossex/pair.ts';
import { BN_PEPE_CONTRACT, OK_PEPE_CONTRACT } from '../../src/crossex/pepe.ts';
import { FEE_SAMPLE_TTL } from '../../src/crossex/types.ts';
import { perpetualPriceIdentity } from '../../src/vendor/perpetual-price-history.ts';
import { carryRequest, readCarryHistory } from '../src/crossex/carry-history.ts';
import { carryCosts } from '../src/crossex/carry-costs.ts';

const hour = 3600_000, day = 24 * hour, end = Date.UTC(2026, 11, 29), now = end + 60_000;
const pair = legacyKoruPair('BINANCE');
const reverse = p => ({ ...p, legA: { ...p.legA, side: 'SHORT' }, legB: { ...p.legB, side: 'LONG' } });
const pepe = { ...pair, ratio: '1000',
  legA: { venue: 'BINANCE', symbol: BN_PEPE_CONTRACT, side: 'LONG' },
  legB: { venue: 'OKX', symbol: OK_PEPE_CONTRACT, side: 'SHORT' } };

function snapshot(p = pair) {
  const quote = leg => ({ ...leg, quoteCoin: quoteCoinOf(leg.symbol), ruleAt: now,
    rule: { step: '0.1', min: '0.1', maxLimit: '50000', minNotional: null } });
  return { configured: true, activePair: p, bindingVersion: 'first', account: { at: now, assetPrices: { USDT: '1' } },
    market: { gate: quote(p.legA), short: quote(p.legB) },
    feeSamples: { bindingVersion: 'first', entries: [p.legA, p.legB].map(l =>
      ({ at: now - 100, symbol: l.symbol, coin: quoteCoinOf(l.symbol), role: 'taker', bps: '2' })) } };
}
const request = carryRequest(pair, snapshot().market, now);
function history(req = request) {
  function leg({ key, multiplier, quote, marketId, collateral }, interval, rate) {
    const [exchange, symbol] = key.split(':');
    const identity = perpetualPriceIdentity({ exchange, symbol, multiplier, marketId, quoteCurrency: quote,
      collateralCurrency: collateral, base: req.history.base });
    const records = [];
    for (let time = end - 32 * day; time <= end; time += interval) records.push({ time, rate });
    return { key, exchange, symbol, identity, status: 'ready', error: '', coverage: { from: records[0].time, to: end },
      records, schedule: { interval, anchor: end + interval }, fetchedAt: now, backfillComplete: true };
  }
  const long = leg(req.long, req.long.key.startsWith('hyperliquid:') ? hour : 8 * hour, 0.0001);
  const short = leg(req.short, req.short.key.startsWith('lighter:') ? hour : 4 * hour, 0.00015);
  const raw = { schemaVersion: 1, generatedAt: now, legs: { [long.key]: long, [short.key]: short } };
  return { raw, long, short, read: (time = now) => readCarryHistory(raw, req, time) };
}
const near = (x, expected) => assert.ok(typeof x === 'number' && Math.abs(x - expected) < 1e-10, x + ' ≠ ' + expected);

test('不同结算频次共用较早截止，左开右闭，按实际方向累计，反向后连负 30 天', () => {
  const { raw, long, short, read } = history();
  long.coverage.to -= 4 * hour;
  long.records.pop();
  long.freshUntil = now + hour;
  short.records.at(-1).rate = 0.5;
  const d = read();
  assert.equal(d.end, end - 4 * hour);
  assert.equal(d.month.total.longCount, 90);
  assert.equal(d.month.total.shortCount, 180);
  near(d.dayPercent, 0.06);
  near(d.weekPercent, 0.42);
  near(d.month.total.netPercent, 1.8);
  near(d.month.meanDayPercent, 0.06);
  assert.equal(d.rows[0].time, d.end - 30 * day);
  assert.equal(d.rows.at(-1).time, d.end);
  near(d.rows.at(-1).netPercent, 1.8);
  assert.equal(d.month.positiveRatio, 1);
  const other = readCarryHistory(raw, carryRequest(reverse(pair), snapshot().market, now), now);
  near(other.dayPercent, -0.06);
  assert.equal(other.month.positiveRatio, 0);
  assert.equal(other.month.longestNegativeDays, 30);
});

test('同秒同腿仅收一次，冲突拒绝，真实零日中断连续负收益', () => {
  const { short, read } = history();
  for (const row of short.records.slice(-24)) row.rate = 0;
  for (const row of short.records.slice(-12, -6)) row.rate = 0.00005;
  const last = short.records.at(-2);
  const copy = { time: last.time + 850, rate: last.rate };
  short.records.unshift(copy);
  const { month } = read();
  assert.equal(month.total.shortCount, 180);
  assert.equal(month.positiveDays, 26);
  assert.equal(month.longestNegativeDays, 2);
  assert.equal(month.daily.at(-2).netPercent, 0);
  copy.rate = 0.1;
  assert.match(read(), /同秒/);
});

test('两腿同秒抖动只画较晚的合并点，不把先扣后收误画成瞬时回撤', () => {
  const { long, read } = history();
  const at = long.records.at(-2).time;
  long.records.at(-2).time += 500;
  const d = read();
  const points = d.rows.filter(p => p.time >= at && p.time < at + 1000);
  assert.equal(points.length, 1);
  assert.equal(points[0].time, at + 500);
  near(d.dayPercent, 0.06);
});

test('缺期按天断线，后段重新累计，窗口外的缺口不抹去完整的 7 天和 24 小时', () => {
  const { long, short, read } = history();
  long.records.splice(-31, 1);
  const d = read();
  assert.equal(d.month.validDays, 29);
  for (const value of [d.month.positiveRatio, d.month.longestNegativeDays, d.month.total.netPercent, d.month.meanDayPercent]) {
    assert.equal(value, null);
  }
  near(d.dayPercent, 0.06);
  near(d.weekPercent, 0.42);
  const gap = d.rows.findIndex(row => row.netPercent === undefined);
  assert.ok(gap > 0);
  assert.equal(d.rows[gap + 1].netPercent, 0);
  short.records.splice(-4, 1);
  assert.equal(read().dayPercent, null);
  assert.equal(read().weekPercent, null);
  short.records.pop();
  assert.match(read(), /末期/);
});

test('上市前无锚点时不能宣称整窗可核，过期、待采、错误与未来数据均降级', () => {
  const { long, read } = history();
  long.records = long.records.filter(row => row.time > end - 30 * day);
  long.backfillComplete = false;
  assert.equal(read().month.total.netPercent, null);
  near(read().weekPercent, 0.42);
  const sample = history();
  assert.equal(sample.read(now + hour).month.status, 'stale');
  for (const status of ['pending', 'unsupported', 'error']) {
    const { short, read } = history();
    short.status = status;
    assert.equal(typeof read(), 'string');
  }
  for (const change of [
    (leg, raw) => { raw.generatedAt = now + 5001; },
    leg => { leg.fetchedAt = end - 1; },
    leg => { leg.coverage.to = now + 1; },
    (leg, raw) => { raw.generatedAt = leg.fetchedAt = leg.coverage.to = leg.records.at(-1).time = now + 1; },
    leg => { leg.listedAt = end - day; },
    leg => { leg.records.at(-1).rate = NaN; },
  ]) {
    const { short, raw, read } = history();
    change(short, raw);
    assert.equal(typeof read(), 'string');
  }
});

test('原生键、标的、报价币、市场号、倍率与结算币必须匹配，PEPE 费率不乘数量倍率', () => {
  const req = carryRequest(pepe, snapshot(pepe).market, now);
  assert.deepEqual(req.history, { base: 'PEPE', longKey: 'binance:1000PEPEUSDT', shortKey: 'okx:PEPE-USDT-SWAP' });
  near(history(req).read().dayPercent, 0.06);
  assert.equal(carryRequest({ ...pepe, ratio: '1' }, snapshot(pepe).market, now), null);
  for (const [index, wrong] of [[0, 'gate'], [1, 'PEPEUSDT'], [2, '1000PEPE'], [3, 'USDC'], [4, 3], [5, 1], [6, '每股'], [7, 'USD']]) {
    const { long, read } = history(req);
    const id = JSON.parse(long.identity);
    id[index] = wrong;
    long.identity = JSON.stringify(id);
    assert.match(read(), /无法核对/);
  }
  assert.equal(typeof readCarryHistory(history().raw, req, now), 'string');
  assert.equal(carryRequest(pair, snapshot(legacyKoruPair('OKX')).market, now), null);
});

function hourlyPair() {
  const p = { ...pair, legA: { venue: 'HYPERLIQUID', symbol: 'HYPERLIQUID_FUTURE_BTC_USDC', side: 'LONG' },
    legB: { venue: 'LIGHTER', symbol: 'LIGHTER_FUTURE_BTC_USDC', side: 'SHORT' } };
  const { market } = snapshot(p);
  market.gate.bookSpec = { at: now, native: 'BTC' };
  market.short.bookSpec = { at: now, native: 'BTC:1' };
  return { p, market };
}

test('Hyperliquid 主盘与 Lighter 区分报价币、结算币和市场号，目录变化不复用旧历史', () => {
  const { p, market } = hourlyPair();
  const req = carryRequest(p, market, now);
  assert.equal(req.long.quote, 'USDT');
  assert.equal(req.long.collateral, 'USDC');
  assert.equal(req.short.marketId, 1);
  const { raw, read } = history(req);
  near(read().dayPercent, 0.12);
  market.short.bookSpec.native = 'BTC:2';
  assert.equal(typeof readCarryHistory(raw, carryRequest(p, market, now), now), 'string');
  market.gate.bookSpec.native = 'xyz:BTC';
  assert.equal(carryRequest(p, market, now), null);
});

test('固定逐小时结算不能把连续隔小时缺笔当成改频，等笔数也要核对小时槽', () => {
  const { p, market } = hourlyPair();
  const req = carryRequest(p, market, now);
  for (const side of ['long', 'short']) {
    const sample = history(req);
    const before = sample.read();
    assert.equal(before.month.validDays, 30);
    near(before.month.meanDayPercent, 0.12);
    const leg = sample[side];
    leg.records = leg.records.filter(r => ![1, 3, 5].includes((end - r.time) / hour));
    const d = sample.read();
    assert.equal(d.month.validDays, 29);
    assert.equal(d.month.status, 'partial');
    assert.equal(d.rows.at(-1).netPercent, undefined);
    for (const v of [d.dayPercent, d.weekPercent, d.month.total.netPercent, d.month.positiveRatio,
      d.month.longestNegativeDays, d.month.meanDayPercent]) assert.equal(v, null);
    assert.equal(carryCosts(snapshot(), pair, books(), '10', d.month.meanDayPercent).days, null);
  }
  const { long, read } = history(req);
  long.records.at(-250).time = long.records.at(-251).time + 5000;
  const older = read();
  assert.equal(older.month.meanDayPercent, null);
  near(older.dayPercent, 0.12);
  near(older.weekPercent, 0.84);
});

const book = (bid = '99.99', ask = '100.01', size = '10') => ({ at: now, bids: [[bid, size]], asks: [[ask, size]] });
const books = () => ({ a: book(), b: book(), time: now });

test('双腿往返四笔吃单按量逐档计算，费用用各边成交额，日均净费差只乘单腿名义', () => {
  const s = snapshot(), depth = books();
  const mean = history().read().month.meanDayPercent;
  const cost = carryCosts(s, pair, depth, '10', mean);
  assert.equal(cost.nominal.toFixed(), '1000');
  assert.equal(cost.loss.toFixed(), '0.4');
  assert.equal(cost.fee.toFixed(), '0.8');
  assert.equal(cost.days.toFixed(2), '2.00');
  depth.a.asks.push(['100.11', '5']);
  depth.a.bids.push(['99.97', '5']);
  depth.b = book('99.99', '100.01', '15');
  s.feeSamples.entries[0].bps = '4';
  const walked = carryCosts(s, pair, depth, '15', mean);
  assert.equal(walked.loss.toFixed(), '1.2');
  assert.equal(walked.fee.toFixed(), '1.80016');
  for (const n of [null, 0, -0.01, Infinity]) assert.equal(carryCosts(s, pair, depth, '15', n).days, null);
});

test('PEPE 份数只转换一次，反向与倒数配比成本一致', () => {
  const depth = { time: now, a: book('0.00999', '0.01001'), b: book('0.00000999', '0.00001001', '10000') };
  const cost = carryCosts(snapshot(pepe), pepe, depth, '10', 0.06);
  assert.equal(cost.b.qty, '10000');
  assert.equal(cost.nominal.toFixed(), '0.1');
  const swapped = { ...pepe, legA: pepe.legB, legB: pepe.legA, ratio: '0.001' };
  const other = carryCosts(snapshot(swapped), swapped, { ...depth, a: depth.b, b: depth.a }, '10000', 0.06);
  assert.equal(cost.total.toFixed(), other.total.toFixed());
  assert.equal(cost.days.toFixed(), other.days.toFixed());
});

test('同为 USDC 仍需账户汇率，双腿名义与损耗按相同汇率折算', () => {
  const p = { ...pair, legA: { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_BTC_USDC', side: 'LONG' },
    legB: { venue: 'BYBIT', symbol: 'BYBIT_FUTURE_BTC_USDC', side: 'SHORT' } };
  const s = snapshot(p);
  assert.match(carryCosts(s, p, books(), '10', 0.06), /汇率/);
  s.account.assetPrices.USDC = '0.98';
  const cost = carryCosts(s, p, books(), '10', 0.06);
  assert.equal(cost.nominal.toFixed(), '980');
  assert.equal(cost.loss.toFixed(), '0.392');
  assert.equal(cost.fee.toFixed(), '0.784');
  assert.equal(cost.days.toFixed(), '2');
});

test('无效数量、错组、缺汇率、过期费率、失配或不完整深度均不报回本天数', () => {
  for (const qty of ['', '-1', '1e1', '0.09', '1.01', '10.1', '999999999999999999999']) {
    assert.equal(typeof carryCosts(snapshot(), pair, books(), qty, 0.06), 'string');
  }
  for (const change of [
    s => { s.account.assetPrices.USDT = '0'; }, s => { s.account.at -= 6000; },
    s => { s.bindingVersion = 'second'; }, s => { s.activePair = reverse(pair); },
    s => { s.feeSamples.entries[0].at = now - FEE_SAMPLE_TTL; }, s => { s.feeSamples.entries.pop(); },
    s => { s.market.short.ruleAt -= 30_000; }, s => { s.market.gate.withdrawnAt = now; },
    (_, b) => { b.a.at -= 2001; }, (_, b) => { b.a.at = b.b.at = now - 6000; },
    (_, b) => { b.a.bids[0][1] = '9.999999999999999999'; }, (_, b) => { b.a.asks.push(['95', '1']); },
  ]) {
    const s = snapshot(), b = books();
    change(s, b);
    assert.equal(typeof carryCosts(s, pair, b, '10', 0.06), 'string', String(change));
  }
});
