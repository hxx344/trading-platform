import assert from 'node:assert/strict';
import { test } from 'node:test';
import { computePairPricing } from '../../src/crossex/pair-pricing.ts';
import { legacyKoruPair } from '../../src/crossex/pair.ts';
import { computePricing } from '../../src/crossex/pricing.ts';
import { entryDraft, toPlan } from '../src/crossex/crossex-form.ts';
import { hedgeBatch, makerAdvice } from '../src/crossex/maker-advice.ts';
import { entryCosts } from '../src/crossex/entry-costs.ts';

const time = 100_000;
const pair = {
  legA: { symbol: 'BYBIT_FUTURE_FIGHT_USDT', venue: 'BYBIT', side: 'LONG' },
  legB: { symbol: 'GATE_FUTURE_FIGHT_USDT', venue: 'GATE', side: 'SHORT' },
  ratioMode: 'qty', ratio: '1',
};
const a = { at: time, bids: [['99.98', '40']], asks: [['100.02', '20']] };
const b = { at: time, bids: [['99.99', '40']], asks: [['100.01', '2']] };
const quote = (leg, book) => ({
  ...book, ...leg, ruleAt: time, markAt: time, capacityAt: time, mark: '100', capacity: null,
  bid: book.bids[0][0], ask: book.asks[0][0],
  rule: { tick: '0.01', step: '1', min: '1', minNotional: '5', maxLimit: '100000', maxMarket: '50000',
    tiers: [{ min: '0', max: '1000000', maintenance: '0.01', deduction: '0', leverage: '25' }] },
});
const market = { gate: quote(pair.legA, a), short: quote(pair.legB, b) };
const draft = { ...entryDraft(pair), mode: 'maker', amount: '10000', sliceAmount: '1000' };
const batch = { a: '10', b: '10', expiresAt: time + 6000 };
test('首批成本按每腿成交价和费率分解，支持返佣，不更改委托，旧盘和薄盘不报节省', () => {
  const state = { market, account: null, owned: { GATE: '0', BINANCE: '0', OKX: '0' } };
  const inputs = { ...draft, makerLeg: 'A', spreadBps: '-80' };
  const rates = { maker: '-1', taker: '4', rpi: '' };
  const snapshot = structuredClone({ inputs, state });
  const price = (books = {}, options = {}) =>
    entryCosts({ a, b, time, ...books }, pair, inputs, state, { ...rates, ...options });
  const { rows, saving } = price();
  const [passive, , fok] = rows.map(r => r.value);
  assert.equal(passive.sizes, '10 / 10');
  assert.equal(fok.fee.toFixed(), '0.80004');
  assert.equal(fok.impact.toFixed(), '0.3');
  assert.ok(passive.fee.lt('0.3'));
  assert.equal(saving.toFixed(), fok.total.minus(passive.total).toFixed());
  assert.equal(price({}, { maker: 'x' }).saving, null);
  assert.equal(price({ b: { ...b, bids: [['99.99', '1']] } }).saving, null);
  assert.match(price({ time: time + 6000 }), /同步/);
  assert.deepEqual({ inputs, state }, snapshot);
  const withRpi = { ...state, market: { ...market, gate: { ...market.gate, rule: { ...market.gate.rule, supportRpi: true } } } };
  assert.equal(entryCosts({ a, b, time }, pair, inputs, withRpi, rates).rows.at(-1).mode, 'rpi');
});
const advise = (books, options = {}, size = batch, selected = pair) =>
  makerAdvice({ a, b, time, ...books }, selected, market, { ...draft, ...options }, size);

test('FIGHT 开仓挂多则卖入空腿买盘，挂空则买入多腿卖盘，平仓和反向组合随之反转', () => {
  const open = advise({});
  assert.equal(open.maker, 'A');
  assert.deepEqual([open.a.side, open.b.side], ['BUY', 'SELL']);
  assert.deepEqual([open.a.width.toFixed(), open.b.width.toFixed()], ['4', '2']);
  assert.deepEqual([open.a.cost.toFixed(), open.b.cost.toFixed()], ['2', '1']);
  const close = advise({}, { action: 'close' });
  assert.equal(close.maker, 'B');
  assert.deepEqual([close.a.side, close.b.side], ['SELL', 'BUY']);
  assert.equal(close.b.coverage.toFixed(), '0.2');
  const reverse = { ...pair, legA: { ...pair.legA, side: 'SHORT' }, legB: { ...pair.legB, side: 'LONG' } };
  assert.equal(advise({}, {}, batch, reverse).maker, 'B');
});

test('窄点差也要逐档核对首批，保护价按 tick 收紧，不用未覆盖的部分均价推荐', () => {
  const deep = { ...b, bids: [['99.99', '1'], ['99.92', '19']] };
  const walked = advise({ b: deep });
  assert.equal(walked.b.coverage.toFixed(), '2');
  assert.equal(walked.b.cost.toFixed(), '7.3');
  assert.equal(walked.maker, 'B');
  const thin = { ...b, bids: [['99.99', '1'], ['99.90', '2'], ['99.89', '100']] };
  const one = advise({ b: thin });
  assert.equal(one.b.depth.toFixed(), '3');
  assert.equal(one.b.cost, null);
  assert.equal(one.maker, 'B');
  const both = advise({ b: thin }, {}, { ...batch, a: '21' });
  assert.equal(both.maker, null);
  assert.match(both.reason, /均不足/);
  assert.equal(advise({ b: deep }, { slippageBps: '0' }).b.depth.toFixed(), '1');
});

test('同成本按各自首批覆盖倍数决胜，名义比例不直接比较数量，完全相同不偏向当前选择', () => {
  const equal = { ...a, bids: [['99.98', '20']] };
  assert.equal(advise({ b: equal }).maker, null);
  const byValue = { ...pair, legB: { ...pair.legB, symbol: 'GATE_FUTURE_ETH_USDT' }, ratioMode: 'notional', ratio: '3' };
  assert.equal(advise({ b: equal }, {}, { ...batch, b: '15' }, byValue).maker, 'B');
  assert.equal(advise({ b: equal }, {}, null, byValue).maker, 'B');
  assert.equal(advise({}, {}, null, { ...byValue, legB: { ...byValue.legB, symbol: 'GATE_FUTURE_ETH_USDC' } }).maker, null);
});

test('同所同标的不同计价币按合约列出对冲方向，优势反转时原因也指向正确合约', () => {
  const btc = {
    ...pair, legA: { ...pair.legA, symbol: 'BYBIT_FUTURE_BTC_USDT' },
    legB: { ...pair.legA, symbol: 'BYBIT_FUTURE_BTC_USDC' },
  };
  const first = advise({}, {}, batch, btc);
  assert.deepEqual(first.names, ['Bybit BTC/USDT', 'Bybit BTC/USDC']);
  assert.equal(first.maker, 'B');
  assert.match(first.reason, /^Bybit BTC\/USDT /);
  const flipped = advise({ b: { ...b, asks: [['100.01', '20']] } }, {}, batch, btc);
  assert.equal(flipped.maker, 'A');
  assert.match(flipped.reason, /^Bybit BTC\/USDC /);
});

test('空金额初判，优势冲突不强推，填入后使用实际分批数量，不覆盖草稿', () => {
  const state = { market, account: null, owned: { GATE: '0', BINANCE: '0', OKX: '0' } };
  assert.equal(hedgeBatch({ ...draft, amount: '' }, state, null, time), null);
  assert.equal(advise({}, {}, null).maker, 'A');
  assert.equal(advise({ b: { ...b, bids: [['99.99', '1']] } }, {}, null).maker, null);
  for (const makerLeg of ['A', 'B']) {
    const input = Object.freeze({ ...draft, makerLeg });
    const pricing = computePairPricing(market, toPlan(input, market, null), null, {}, time);
    assert.deepEqual(hedgeBatch(input, state, pricing, time), batch);
  }
  assert.equal(hedgeBatch({ ...draft, amount: 'bad' }, state, null, time), undefined);
  assert.match(makerAdvice({ a, b, time }, pair, market, draft, undefined), /数量待确认/);
  const quantity = { ...draft, unit: 'quantity', qty: '11', slice: '10' };
  const clips = structuredClone(market);
  clips.short.rule.min = '3';
  const priced = computePairPricing(clips, toPlan(quantity, clips, null), null, {}, time);
  assert.deepEqual(hedgeBatch(quantity, { ...state, market: clips }, priced, time), { ...batch, a: '8', b: '8' });
  assert.equal(hedgeBatch(quantity, { ...state, market: clips }, { ...priced, nextB: undefined }, time), undefined);
});

test('KORU 切挂单腿时金额按两条定价路径分别折算，各自只用对冲腿的量', () => {
  const koru = legacyKoruPair('BINANCE');
  const market = { gate: quote(koru.legA, a), short: { ...quote(koru.legB, b), mark: '110' } };
  const state = { market, account: null, owned: { GATE: '0', BINANCE: '0', OKX: '0' } };
  for (const makerLeg of ['A', 'B']) {
    const input = { ...draft, pair: koru, makerLeg };
    const plan = toPlan(input, market, null);
    const pricing = makerLeg === 'A' ? computePricing(market, plan, null).pricing
      : computePairPricing(market, plan, null, {}, time);
    assert.deepEqual(hedgeBatch(input, state, pricing, time), { ...batch, b: '9' });
  }
});

test('切换、撤盘、过期、跨腿时间差、无效档位和输入均撤下建议', () => {
  assert.equal(advise({ b: { ...b, at: time - 2000 } }).maker, 'A');
  assert.match(advise({ b: { ...b, at: time - 2001 } }), /2 秒/);
  for (const change of [null, { ...a, asks: [] }, { ...a, at: time - 6000 }, { ...a, at: time + 1001 },
    { ...a, bids: [['101', '4']] }, { ...a, asks: [['100', '2'], ['99.99', '2']] }]) {
    assert.equal(typeof advise({ a: change }), 'string');
  }
  assert.match(advise({}, {}, { ...batch, expiresAt: time }), /刷新/);
  assert.match(advise({}, { slippageBps: '501' }), /滑点/);
  assert.match(makerAdvice({ a, b, time }, pair, { ...market, gate: { ...market.gate, ruleAt: time - 30000 } }, draft, null), /规则/);
});
