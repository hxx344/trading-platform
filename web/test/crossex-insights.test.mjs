import assert from 'node:assert/strict';
import { test } from 'node:test';
import { legacyKoruPair, pairKey } from '../../src/crossex/pair.ts';
import { holdingView, orderImpact, tradeResult } from '../src/crossex/desk-insights.ts';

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
