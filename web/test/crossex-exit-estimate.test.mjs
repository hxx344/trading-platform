import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pairKey } from '../../src/crossex/pair.ts';
import { BN_PEPE_CONTRACT, OK_PEPE_CONTRACT } from '../../src/crossex/pepe.ts';
import { exitEstimate } from '../src/crossex/exit-estimate.ts';

const now = 1798380800000;
const btcPair = {
  legA: { venue: 'BYBIT', symbol: 'BYBIT_FUTURE_BTC_USDT', side: 'LONG' },
  legB: { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_BTC_USDT', side: 'SHORT' },
  ratioMode: 'qty', ratio: '1',
};

function snapshot(pair = structuredClone(btcPair), ownedA = '3', ownedB = '-3') {
  const row = { pair, key: pairKey(pair), ownedA, ownedB, holding: { at: now, fundingUsd: '1',
    cycle: { from: now - 2000, grossUsd: '18', feesUsd: '2' } } };
  const { legA: a, legB: b } = pair;
  const quantities = { [a.symbol]: ownedA, [b.symbol]: ownedB };
  const account = {
    uid: 'current', at: now, positionVersion: 'same', positionsBySymbol: { ...quantities }, openOrders: [],
    positionDetailsBySymbol: {
      [a.symbol]: { qty: ownedA, markPrice: '100', fundingFee: '-1' },
      [b.symbol]: { qty: ownedB, markPrice: '98', fundingFee: '2' },
    },
  };
  const quote = ({ venue, symbol }) => ({
    venue, symbol, at: now, markAt: now, mark: '102', ruleAt: now,
    rule: { step: '1', min: '1', maxLimit: '5000', maxMarket: '4000', tick: '0.01' },
    bid: '99', bids: [['99', '1'], ['98', '4']], ask: '100', asks: [['100', '2'], ['101', '1']],
  });
  const state = {
    configured: true, bindingVersion: 'current', account, activePair: pair, ownedPair: pair,
    owned: {}, ownedBySymbol: quantities, market: { gate: quote(a), short: quote(b) },
    accountFees: { bindingVersion: 'current', at: now - 1, entries: [
      { symbol: a.symbol, role: 'taker', bps: '10', source: 'special' },
      { symbol: b.symbol, role: 'taker', bps: '0', source: 'default' },
      { symbol: a.symbol, role: 'maker', bps: '-5', source: 'special' },
    ] },
  };
  return { state, row };
}

test('按整仓余量逐档平多和平空，相对账户标记计差额，费用含零与返佣，各情景不写回草稿或触发条件', () => {
  const { state, row } = snapshot();
  state.job = { status: 'running', plan: { feeBps: '20', exit: { netProfitUsd: '6' } } };
  const original = structuredClone({ state, row });
  const { base, active, makers, spread } = exitEstimate(state, row, '8', now);
  assert.equal(base.toFixed(), '17');
  assert.deepEqual(active.values.map(v => v.toFixed()), ['295', '301']);
  assert.equal(active.impact.toFixed(), '-12');
  assert.deepEqual(active.fees.map(v => v.toFixed()), ['0.295', '0']);
  assert.equal(active.net.toFixed(), '4.705');
  assert.deepEqual(makers.map(m => [m.index, m.net.toFixed()]), [[0, '10.15'], [1, '8.4674']]);
  assert.equal(makers[1].rates[1].source, '假设');
  assert.equal(spread.current.toFixed(6), (-6 / 301 * 10000).toFixed(6));
  // 保本时空腿买回 301，多腿卖出额乘 0.999 后须为 290。
  assert.equal(spread.breakEven.toFixed(6), ((290 / 0.999 / 301 - 1) * 10000).toFixed(6));
  assert.deepEqual({ state, row }, original);
});

test('未通过表单校验的负费率草稿不能抬高净额或保本价差，真实返佣仍可用', () => {
  const { state, row } = snapshot();
  for (const text of ['-10000', '-0.01', '10001', ' ', '0.000000001']) {
    assert.match(exitEstimate({ ...state, accountFees: undefined }, row, text, now), /费率假设/);
  }
  assert.equal(exitEstimate({ ...state, accountFees: undefined }, row, '0', now).active.net.toFixed(), '5');
  const priced = exitEstimate(state, row, '-10000', now);
  assert.equal(priced.active.net.toFixed(), '4.705');
  assert.deepEqual(priced.makers.map(m => [m.index, m.net.toFixed()]), [[0, '10.15']]);
});

test('短腿在 A，反向价差按多腿卖出除以空腿买回，跨币按实时汇率计入资金费、深度和退出费', () => {
  const pair = structuredClone(btcPair);
  pair.legA.side = 'SHORT';
  pair.legA.symbol = 'BYBIT_FUTURE_BTC_USDC';
  pair.legB.side = 'LONG';
  const { state, row } = snapshot(pair, '-3', '3');
  assert.match(exitEstimate(state, row, '0', now), /折算汇率/);
  state.account.assetPrices = { USDC: '0.9' };
  row.holding.fundingUsd = '1.1';
  const { active, spread } = exitEstimate(state, row, '0', now);
  assert.equal(active.impact.toFixed(), '0.1');
  assert.equal(active.totalFee.toFixed(), '0.2709');
  assert.equal(active.net.toFixed(), '16.9291');
  assert.equal(spread.current.toFixed(6), ((295 / 270.9 - 1) * 10000).toFixed(6));
  assert.equal(spread.breakEven.toFixed(6), (((295 - 16.9291) / 270.9 - 1) * 10000).toFixed(6));
});

test('薄盘逐腿按独立覆盖量与逐档价格估费，禁止推算余量、整仓及 Maker 收益', () => {
  const { state, row } = snapshot();
  state.market.short.asks[1][1] = '0.2';
  const view = exitEstimate(state, row, '5', now);
  assert.equal(view.type, 'partial');
  assert.deepEqual(view.coverage.map(c => [c.covered.toFixed(), c.qty.toFixed()]), [['3', '3'], ['2.2', '3']]);
  assert.deepEqual(view.coverage.map(c => c.average.toFixed(6)), ['98.333333', '100.090909']);
  assert.deepEqual(view.coverage.map(c => c.feeUsd.toFixed()), ['0.295', '0']);
  assert.equal(view.active, undefined);
  assert.equal(view.makers, undefined);
  assert.equal(view.base, undefined);
  assert.equal(view.spread, undefined);
});

test('两腿都薄时逐腿保留原币均价，只按可核实费率与汇率折算覆盖费用，不采用草稿费率', () => {
  const pair = structuredClone(btcPair);
  pair.legA.symbol = 'BYBIT_FUTURE_BTC_USDC';
  const { state, row } = snapshot(pair);
  state.account.assetPrices = { USDC: '0.9' };
  row.holding.fundingUsd = '1.1';
  state.market.gate.bids = [['99', '0.4'], ['98', '1.6']];
  state.market.short.asks = [['100', '1']];
  state.accountFees.entries = [{ symbol: pair.legA.symbol, role: 'taker', bps: '-1', source: 'special' }];
  const view = exitEstimate(state, row, '7.5', now);
  assert.equal(view.type, 'partial');
  assert.deepEqual(view.coverage.map(c => [c.covered.toFixed(), c.average.toFixed(), c.rate.coin, c.feeUsd?.toFixed()]),
    [['2', '98.2', 'USDC', '-0.017676'], ['1', '100', 'USDT', undefined]]);
  assert.equal(view.coverage[1].feeUsd, null);
  state.accountFees.at = now - 300000;
  assert.equal(exitEstimate(state, row, '7.5', now).coverage[0].feeUsd, null);
  row.pending = true;
  assert.equal(typeof exitEstimate(state, row, '7.5', now), 'string');
  row.pending = false;
  state.market.short.asks = [];
  assert.equal(typeof exitEstimate(state, row, '7.5', now), 'string');
});

test('待核、过期、共享腿与缺失凭证不显示完整收益', () => {
  const symbol = btcPair.legA.symbol;
  for (const mutate of [
    s => { s.accountError = '失败'; }, s => { s.configured = false; },
    s => { s.account.positionVersion = ''; }, s => { s.account.at -= 6000; },
    s => { s.ownedBySymbol[symbol] = '2'; }, s => { s.account.positionsBySymbol[symbol] = '4'; },
    s => { s.account.positionDetailsBySymbol[symbol].markPrice = ''; },
    s => { s.account.positionDetailsBySymbol[symbol].fundingFee = '0'; },
    s => { s.account.peerPositionsBySymbol = { [symbol]: '1' }; },
    s => { s.account.openOrders = [{}]; }, s => { s.rebalance = { pending: {} }; },
    s => { s.adl = { incident: { status: 'checking' } }; }, s => { s.iocConflict = true; },
    s => { s.ownedPair = { ...s.ownedPair, ratio: '2' }; }, s => { s.activePair = undefined; },
    (s, r) => { r.job = { status: 'review' }; }, (s, r) => { r.job = { pendingHedge: {} }; },
    (s, r) => { r.pending = true; }, (s, r) => { r.residual = true; },
    (s, r) => { r.pendingLeverage = true; }, (s, r) => { r.holding.at--; },
    (s, r) => { delete r.holding.cycle; }, (s, r) => { delete r.holding.cycle.feesUsd; },
  ]) {
    const { state, row } = snapshot();
    mutate(state, row);
    assert.equal(typeof exitEstimate(state, row, '8', now), 'string', String(mutate));
  }
});

test('撤盘、不同步、过期或乱序行情拒绝估值，普通盘口与合约标识均须匹配', () => {
  for (const fields of [
    { symbol: 'BYBIT_FUTURE_ETH_USDT' }, { quoteCoin: 'USDC' }, { venue: 'GATE' },
    { error: '错误' }, { halted: true }, { change: { empty: true } }, { withdrawnAt: now },
    { bookSpec: { at: now, validAfter: now } }, { bookSpec: { at: now - 30000 } },
    { at: now - 2001 }, { at: now + 1001 }, { markAt: now - 12000 }, { ruleAt: now - 30000 },
    { bids: [] }, { bids: [['99', '1'], ['98', '-2']] }, { bids: [['99', '1'], ['100', '4']] },
    { ask: '99', asks: [['99', '4']] },
  ]) {
    const { state, row } = snapshot();
    Object.assign(state.market.gate, fields);
    assert.equal(typeof exitEstimate(state, row, '8', now), 'string', JSON.stringify(fields));
  }
  const { state, row } = snapshot();
  state.market.gate.at = state.market.short.at = now - 6000;
  assert.equal(typeof exitEstimate(state, row, '8', now), 'string');
});

test('PEPE 按合约原数量走深度、按相同基础币份额算保本；非等量名义组合只算净额', () => {
  const pair = { ...btcPair, ratio: '1000',
    legA: { venue: 'BINANCE', symbol: BN_PEPE_CONTRACT, side: 'LONG' },
    legB: { venue: 'OKX', symbol: OK_PEPE_CONTRACT, side: 'SHORT' } };
  const { state, row } = snapshot(pair, '3', '-3000');
  state.account.positionDetailsBySymbol[OK_PEPE_CONTRACT].markPrice = '0.098';
  Object.assign(state.market.short, { bid: '0.099', bids: [['0.099', '1000']],
    ask: '0.1', asks: [['0.1', '2000'], ['0.101', '1000']] });
  const view = exitEstimate(state, row, '0', now);
  assert.equal(view.active.net.toFixed(), '4.705');
  assert.equal(view.spread.current.toFixed(6), (-6 / 301 * 10000).toFixed(6));
  const other = snapshot({ ...btcPair, ratioMode: 'notional' }, '2', '-3');
  const result = exitEstimate(other.state, other.row, '0', now);
  assert.equal(result.type, 'complete');
  assert.equal(result.spread, null);
});

test('工作台按已筛选的普通盘口估值，推送撤盘或时钟超出有效期不能沿用旧状态的价格', () => {
  const { state, row } = snapshot();
  const books = { a: { at: now + 500, bids: [['99', '3']], asks: [['100', '3']] },
    b: state.market.short, time: now + 500 };
  const view = exitEstimate(state, row, '8', now, books);
  assert.equal(view.active.values[0].toFixed(), '297');
  assert.equal(view.atA, now + 500);
  for (const missing of [null, { ...books, b: null }, { ...books, a: null }, { ...books, time: now + 6000 }]) {
    assert.equal(typeof exitEstimate(state, row, '8', now, missing), 'string');
  }
  assert.equal(typeof exitEstimate(state, row, '8', now + 6000, books), 'string');
});

test('挂单超出可用规格、缺失费率时省略对应情景，不用模拟抵扣费用', () => {
  const { state, row } = snapshot();
  state.market.gate.rule.maxLimit = '1';
  const view = exitEstimate(state, row, '8', now);
  assert.deepEqual(view.makers, []);
  state.market.gate.rule.maxLimit = '10';
  const valid = exitEstimate(state, row, '', now);
  assert.deepEqual(valid.makers.map(m => m.index), [0]);
  assert.equal(valid.active.net.toFixed(), '4.705');
  state.bindingVersion = 'changed';
  assert.equal(typeof exitEstimate(state, row, '', now), 'string');
});

test('KORU 普通挂 Gate 对冲 Binance 的市价单上限只限制该种情景', () => {
  const pair = { ...btcPair,
    legA: { venue: 'GATE', symbol: 'GATE_FUTURE_KORU_USDT', side: 'LONG' },
    legB: { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_KORU_USDT', side: 'SHORT' } };
  const { state, row } = snapshot(pair);
  state.market.short.rule.maxMarket = '1';
  assert.deepEqual(exitEstimate(state, row, '8', now).makers.map(m => m.index), [1]);
  state.market.short.rule.maxMarket = '3';
  assert.deepEqual(exitEstimate(state, row, '8', now).makers.map(m => m.index), [0, 1]);
});
