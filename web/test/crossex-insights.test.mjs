import assert from 'node:assert/strict';
import { test } from 'node:test';
import { legacyKoruPair, pairKey } from '../../src/crossex/pair.ts';
import { flatFundingRate, holdingView, orderImpact, tradeResult } from '../src/crossex/desk-insights.ts';

const pair = legacyKoruPair('BINANCE'), now = 123000;
const row = { pair, key: pairKey(pair), ownedA: '2', ownedB: '-2', pnlUsd: '1',
  realizedByCoin: { USDT: '8' }, feesByCoin: { USDT: '1', USDC: '-0.1' } };
const account = { at: now, assetPrices: { USDC: '0.9' }, available: '142.34',
  positions: { GATE: '2', BINANCE: '-2', OKX: '0' }, positionDetails: {
    GATE: { qty: '2', fundingFee: '-0.2', initialMargin: '2' },
    BINANCE: { qty: '-2', fundingFee: '0.1', initialMargin: '3' },
  } };
const quote = { venue: 'GATE', markAt: now, mark: '100', funding: '0.001', nextFunding: now + 300000 };
const market = { gate: quote, short: { ...quote, venue: 'BINANCE', funding: '0.002' } };
const state = { account, activePair: pair, market, owned: account.positions };

test('组合净额减手续费含返佣，缺凭证、无汇率和未决不臆算，未混入持仓累计资金费', () => {
  assert.equal(tradeResult(row, account).net.toFixed(), '8.09');
  assert.equal(tradeResult(row, { ...account, assetPrices: {} }).net, null);
  assert.equal(tradeResult({ ...row, feesByCoin: null }, account).net, null);
  assert.equal(tradeResult({ ...row, pending: true }, account), null);
  assert.equal(tradeResult({ ...row, realizedByCoin: {}, feesByCoin: {} }, account).net.toFixed(), '1');
});

test('下期资金费按方向和时点，错期、共享、旧价与账户切换均降级', () => {
  const view = holdingView(state, row, now);
  assert.equal(view.im.toFixed(), '5');
  assert.equal(view.paid.toFixed(), '-0.1');
  assert.equal(view.next.toFixed(), '0.2');
  const short = { ...market.short, nextFunding: quote.nextFunding + 60001 };
  const separate = holdingView({ ...state, market: { ...market, short } }, row, now);
  assert.equal(separate.separate, true);
  assert.equal(separate.next, null);
  assert.equal(separate.b.next.value.toFixed(), '0.4');
  assert.equal(holdingView({ ...state, account: { ...account, peerPositionsBySymbol: { [pair.legA.symbol]: '1' } } }, row, now).paid, null);
  assert.equal(holdingView({ ...state, market: { ...market, gate: { ...quote, markAt: now - 12000 } } }, row, now).next, null);
  assert.equal(holdingView(state, row, now + 6000), null);
  assert.equal(holdingView({ ...state, activePair: legacyKoruPair('OKX') }, row, now), null);
  assert.equal(holdingView(state, { ...row, ownedB: '-1' }, now), null);
});

test('本组在仓累计净收付与下期净年化分开，按实仓各自周期、方向和换汇折算', () => {
  const gate = { ...market.gate, intervalHours: 8, fundingAt: now };
  const short = { ...market.short, mark: '110', intervalHours: 4, fundingAt: now,
    intervalUntil: now + 1000, nextFunding: now + 720000 };
  const read = (overrides = {}) => holdingView({ ...state, market: { gate, short: { ...short, ...overrides } } }, row, now);
  const view = read();
  assert.equal(view.paid.toFixed(), '-0.1');
  assert.equal(view.next, null);
  assert.equal(view.annual.toFixed(), '3.723');
  assert.equal(read({ funding: '-0.001' }).annual.toFixed(), '-3.504');
  assert.equal(read({ funding: '0.001', mark: '100', intervalHours: 8 }).annual.toFixed(), '0');
  const early = { ...short, intervalHours: 1 / 12, nextFunding: gate.nextFunding, fundingAt: now - 1 };
  for (const at of [now, short.intervalUntil, short.intervalUntil + 1]) {
    const crossed = holdingView({ ...state, market: { gate, short: early } }, row, at);
    assert.equal(crossed.b.next, null);
    assert.equal(crossed.next, null);
    assert.equal(crossed.annual, null);
    assert.equal(crossed.paid.toFixed(), '-0.1');
  }
  assert.equal(read({ intervalHours: undefined, nextFunding: gate.nextFunding }).next.toFixed(), '0.24');
  for (const stale of [{ intervalUntil: now }, { intervalHours: 0 }, { intervalHours: undefined },
    { fundingAt: now - 20000 }, { fundingAt: now - 15000, nextFunding: now + 14400000 }, { nextFunding: now },
    { funding: null }, { symbol: 'BINANCE_FUTURE_OTHER_USDT' }]) {
    assert.equal(read(stale).annual, null);
    assert.equal(read(stale).paid.toFixed(), '-0.1');
  }
  assert.equal(holdingView({ ...state, market: { gate, short } }, { ...row, residual: true }, now).annual, null);
  const legB = { venue: 'LIGHTER', symbol: 'LIGHTER_FUTURE_KORU_USDC', side: 'SHORT' };
  const custom = { ...pair, legB, ratioMode: 'notional', ratio: '3' };
  const positions = { ...account.positions, BINANCE: '0' };
  const positionsBySymbol = { [legB.symbol]: '-4' };
  const customState = { ...state, activePair: custom, owned: positions, ownedBySymbol: positionsBySymbol,
    market: { gate: { ...gate, symbol: pair.legA.symbol }, short: { ...short, ...legB, mark: '100' } },
    account: { ...account, positions, positionsBySymbol, positionDetailsBySymbol: { [legB.symbol]: { qty: '-4', fundingFee: '1' } } } };
  const customRow = { ...row, pair: custom, key: pairKey(custom), ownedB: '-4' };
  const held = holdingView(customState, customRow, now);
  assert.equal(held.paid.toFixed(), '0.7');
  assert.equal(held.annual.toFixed(), '30.441');
  assert.equal(flatFundingRate(customState, custom, now), null);
  customState.account.assetPrices = {};
  assert.equal(holdingView(customState, customRow, now).annual, null);
  assert.equal(holdingView(customState, customRow, now).paid, null);
  const empty = { GATE: '0', BINANCE: '0', OKX: '0' };
  const flat = { ...customState, owned: empty, ownedBySymbol: {}, account: { ...account, positions: empty } };
  assert.equal(flatFundingRate(flat, custom, now).toFixed(), '51.465');
});

test('下单前后按首批带符号数量，开仓预留计整笔，减仓不预报保证金释放', () => {
  const plan = { pair, short: 'BINANCE', action: 'open', qty: '5' };
  const pricing = { next: '1.5', requiredMargin: '15.5' };
  const view = orderImpact(plan, pricing, account);
  assert.deepEqual(view.rows.map(r => r.after.toFixed()), ['3.5', '-3.5']);
  assert.equal(view.buffer.toFixed(), '126.84');
  const close = { ...plan, action: 'close' };
  const reduce = orderImpact(close, pricing, account);
  assert.deepEqual(reduce.rows.map(r => r.after.toFixed()), ['0.5', '-0.5']);
  assert.equal(reduce.buffer, null);
  assert.equal(orderImpact(close, { next: '2.1' }, account), null);
});
