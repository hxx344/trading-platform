import assert from 'node:assert/strict';
import { test } from 'node:test';
import { legacyKoruPair, pairKey } from '../../src/crossex/pair.ts';
import { bookOverlay, marketSweep, orderedBook } from '../src/crossex/order-ladder.ts';

const now = 100_000;
const gate = { at: now, asks: [['100.01', '10'], ['100.02', '30']], bids: [['100', '85'], ['99.99', '27']] };
const hedge = { at: now, asks: [['100.13', '11'], ['100.14', '19']],
  bids: [['100.12', '8'], ['100.11', '12'], ['100.10', '20']] };
const books = { a: gate, b: hedge, time: now };
const koru = legacyKoruPair('BINANCE');
const pepe = {
  legA: { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_1000PEPE_USDT', side: 'LONG' },
  legB: { venue: 'GATE', symbol: 'GATE_FUTURE_PEPE_USDT', side: 'SHORT' }, ratioMode: 'qty', ratio: '1000',
};

function fixture(pair = koru, makerLeg = 'A', action = 'open') {
  const plan = { pair, makerLeg, mode: 'maker', action, short: 'BINANCE', qty: '150', slice: '30' };
  const pricing = { next: '30', nextB: pair === pepe ? '30000' : undefined, gateLimit: '100.0', shortLimit: '100.13',
    errors: [], expiresAt: now + 1500 };
  const vm = { activePair: pair, estimate: { plan, pricing }, busyJob: false, now };
  const quote = leg => ({ ...leg, rule: { tick: '0.01', step: '1', min: '1', maxMarket: '1000000' }, ruleAt: now });
  const ownedA = action === 'close' ? '150' : '0', ownedB = action === 'close' ? (pair === pepe ? '-150000' : '-150') : '0';
  const state = { configured: true, activePair: pair, revision: 2, orders: [], trades: [],
    owned: pair === pepe ? { GATE: '0', BINANCE: '0' } : { GATE: ownedA, BINANCE: ownedB },
    ownedBySymbol: { [pair.legA.symbol]: ownedA, [pair.legB.symbol]: ownedB },
    account: { at: now, uid: '1', openOrders: [] }, market: { gate: quote(pair.legA), short: quote(pair.legB) } };
  const view = (data = books) => bookOverlay(state, vm, data);
  function start(filled = '0') {
    vm.busyJob = true;
    const leg = makerLeg === 'A' ? pair.legA : pair.legB;
    const side = (leg.side === 'LONG') === (action === 'open') ? 'BUY' : 'SELL';
    const pending = { text: 'cx-m-original', venue: leg.venue, symbol: leg.symbol, tif: 'POC', side, reduceOnly: action === 'close',
      price: side === 'BUY' ? '100' : '100.13', qty: makerLeg === 'A' ? pricing.next : pricing.nextB };
    const order = { ...pending, id: '123', filled, terminal: false, status: filled === '0' ? 'OPEN' : 'PARTIALLY_FILLED' };
    state.account.openOrders = [order];
    const job = { id: 'job', status: 'running', updatedAt: now, validUntil: now + 60000, pending, plan, lastOrders: [],
      done: '0', makerFilled: pair === koru ? filled : undefined };
    Object.assign(state, { job, pendingId: order.id, pendingFill: filled, pendingPositive: filled !== '0', pendingConflict: false,
      portfolio: { pairs: [{ key: pairKey(pair), pair, job: structuredClone(job), revision: state.revision, pending: true, ownedA, ownedB }] } });
    return order;
  }
  return { plan, pricing, vm, state, view, start };
}

test('KORU 试算按首批而非总量，活动单优先，部分成交只扣一次，末档按所需数量', () => {
  const { view, start, state, vm } = fixture();
  assert.equal(view().maker.live, false);
  assert.deepEqual(view().sweep, { side: 'SELL', qty: '30', first: '100.12', last: '100.10',
    takes: ['8', '12', '10'], missing: '0' });
  start('10');
  state.owned.GATE = state.portfolio.pairs[0].ownedA = '10';
  state.owned.BINANCE = state.portfolio.pairs[0].ownedB = '-10';
  vm.estimate = null;
  const before = structuredClone(state);
  assert.deepEqual(view().maker, { live: true, price: '100', leg: 'A', side: 'BUY', qty: '20', rpi: false });
  assert.deepEqual(view().sweep.takes, ['8', '12']);
  assert.deepEqual(state, before);
});

test('确认期间只取同组有效预览，不借后续草稿和过期快照；平仓反向吃卖盘', () => {
  const { vm, state, pricing, plan, view } = fixture(koru, 'A', 'close');
  state.market.gate.rule.step = state.market.short.rule.step = '0.1';
  vm.preview = { plan, pricing: { ...pricing, next: '11.1', gateLimit: '100.01' }, expiresAt: now + 500 };
  assert.equal(view().maker.side, 'SELL');
  assert.equal(view().sweep.side, 'BUY');
  assert.deepEqual(view().sweep.takes, ['11', '0.1']);
  assert.deepEqual(view({ ...books, time: now + 500 }), {});
  vm.preview.plan = { ...plan, pair: pepe };
  assert.deepEqual(view(), {});
  vm.preview = null;
  pricing.errors.push('数量无效');
  assert.deepEqual(view(), {});
});

test('B 腿挂单使用原生数量和比例，反向平仓、RPI 与 IOC/FOK 彼此独立', () => {
  const { view, plan, start } = fixture(pepe, 'B');
  assert.equal(view().sweep, undefined);
  plan.mode = 'fok';
  assert.deepEqual(view(), {});
  plan.mode = 'rpi';
  plan.hedgeOrderType = 'market';
  assert.equal(view().maker.rpi, true);
  assert.equal(view().maker.qty, '30000');
  assert.equal(view().maker.price, '100.13');
  assert.deepEqual(view().sweep.takes, ['10', '20']);
  plan.mode = 'maker';
  start('1100');
  assert.equal(view().maker.qty, '28900');
  assert.equal(view().sweep.qty, '30');
  const close = fixture(pepe, 'B', 'close');
  close.plan.hedgeOrderType = 'market';
  close.start();
  assert.equal(close.view().maker.side, 'BUY');
  assert.equal(close.view().sweep.side, 'SELL');
  const okx = fixture(legacyKoruPair('OKX'));
  assert.equal(okx.view().sweep, undefined);
});

test('部分成交全成试算按累计待对冲量，通用首腿保留已成量，KORU 只扣已对冲量', () => {
  const generic = fixture(pepe, 'B');
  generic.plan.hedgeOrderType = 'market';
  generic.start('1100');
  const thin = { ...books, a: { ...gate, asks: [['100.01', '10'], ['100.02', '19']] } };
  assert.equal(generic.view(thin).maker.qty, '28900');
  assert.deepEqual(generic.view(thin).sweep, { side: 'BUY', qty: '30', first: '100.01', last: '100.02',
    takes: ['10', '19'], missing: '1' });
  generic.state.job.genericRepair = { first: {}, hedged: '10', reduced: '0' };
  assert.equal(generic.view().sweep, undefined);
  const capped = fixture(pepe, 'B');
  capped.plan.hedgeOrderType = 'market';
  capped.start('1100');
  capped.state.job.done = capped.state.portfolio.pairs[0].job.done = '135.6';
  assert.equal(capped.view().sweep.qty, '14');
  const last = fixture(pepe, 'B', 'close');
  last.plan.hedgeOrderType = 'market';
  last.start('1100');
  const { ownedBySymbol, portfolio } = last.state;
  ownedBySymbol[pepe.legA.symbol] = portfolio.pairs[0].ownedA = '29';
  ownedBySymbol[pepe.legB.symbol] = portfolio.pairs[0].ownedB = '-30000';
  assert.equal(last.view().sweep.qty, '29');
  for (const action of ['open', 'close']) {
    const { state, start, view } = fixture(koru, 'A', action);
    start('10');
    const row = state.portfolio.pairs[0];
    state.owned.GATE = row.ownedA = action === 'open' ? '10' : '140';
    state.owned.BINANCE = row.ownedB = action === 'open' ? '-7' : '-143';
    assert.equal(view().maker.qty, '20');
    assert.equal(view().sweep.qty, '23');
    state.job.makerFilled = row.job.makerFilled = '7';
    state.owned.GATE = row.ownedA = action === 'open' ? '7' : '143';
    assert.equal(view().sweep.qty, '23');
    row.ownedB = '0';
    assert.equal(view().sweep, undefined);
  }
});

test('持仓尾量不合对冲步长、超过市价上限或组合任务已有修复证据时撤下市价估算', () => {
  const { state, plan, start, view } = fixture(pepe, 'B', 'close');
  plan.hedgeOrderType = 'market';
  start('1100');
  const row = state.portfolio.pairs[0], rule = state.market.gate.rule;
  state.ownedBySymbol[pepe.legA.symbol] = row.ownedA = '29';
  state.ownedBySymbol[pepe.legB.symbol] = row.ownedB = '-30000';
  assert.equal(view().sweep.qty, '29');
  rule.step = '2';
  assert.equal(view().maker.qty, '28900');
  assert.equal(view().sweep, undefined);
  rule.step = '1';
  rule.maxMarket = '28';
  assert.equal(view().sweep, undefined);
  rule.maxMarket = '30';
  row.job.genericRepair = { first: {}, hedged: '10', reduced: '0' };
  assert.equal(view().sweep, undefined);
  const other = fixture(pepe, 'A', 'close');
  other.plan.hedgeOrderType = 'market';
  other.start();
  const group = other.state.portfolio.pairs[0];
  other.state.ownedBySymbol[pepe.legA.symbol] = group.ownedA = '30';
  other.state.ownedBySymbol[pepe.legB.symbol] = group.ownedB = '-29999';
  assert.equal(other.view().sweep.qty, '29999');
  other.state.market.short.rule.step = '2';
  assert.equal(other.view().note, '对冲量待核');
  assert.equal(other.view().sweep, undefined);
});

test('同价无归属、错原号、回报冲突、持仓组错版或撤单中均不显示挂单和推算', () => {
  for (const mutate of [
    (s, o) => { o.text = 'peer'; }, (s, o) => { o.symbol = pepe.legA.symbol; },
    (s, o) => { o.id = '999'; }, (s, o) => { o.terminal = true; }, (s, o) => { o.price = '100.1'; },
    (s, o) => { o.reduceOnly = true; }, (s, o) => { o.qty = '60'; }, (s, o) => { o.side = 'SELL'; },
    s => { s.pendingId = null; }, s => { s.account.openOrders = []; }, s => { s.pendingPositive = true; },
    s => { s.pendingConflict = true; }, s => { s.pendingFill = '1'; }, s => { s.account.at -= 6000; },
    (s, o) => { s.account.openOrders.push(o); }, s => { s.job.stopRequested = true; },
    s => { s.revision++; }, s => { s.portfolio.pairs[0].job.id = 'other'; }, s => { s.ownedPair = pepe; },
    (s, o) => { s.orders.push({ ...o, terminal: true }); },
    (s, o) => { s.trades.push({ ...o, orderId: o.id, qty: '1' }); },
    s => { s.conflictUid = 'another'; }, s => { s.account = null; },
  ]) {
    const { state, start, view } = fixture();
    mutate(state, start());
    assert.deepEqual(view(), { note: '挂单待核' }, String(mutate));
  }
});

test('深度不足只报已知区间，盘口交叉、失序、过期、偏时与规则失效不报吃单范围', () => {
  assert.deepEqual(marketSweep(hedge, 'SELL', '40.01'), {
    side: 'SELL', qty: '40.01', takes: ['8', '12', '20'], first: '100.12', last: '100.10', missing: '0.01',
  });
  assert.equal(orderedBook(hedge), hedge);
  assert.equal(orderedBook({ ...hedge, bids: [...hedge.bids].reverse() }), null);
  assert.equal(orderedBook({ ...hedge, asks: gate.asks }), null);
  const { view, state, start, vm } = fixture();
  start();
  for (const b of [null, ...[-6000, -2001, 1001].map(delta => ({ ...hedge, at: now + delta }))]) {
    assert.equal(view({ ...books, b }).sweep, undefined);
  }
  state.market.short.ruleAt -= 30000;
  assert.equal(view().sweep, undefined);
  assert.equal(view().maker.live, true);
  vm.switching = true;
  assert.equal(view().maker, undefined);
  assert.deepEqual(view(null), {});
});
