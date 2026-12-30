import assert from 'node:assert/strict';
import { test } from 'node:test';
import { emptyEvidence, flat, ledgerStore, type Ledger } from '../src/crossex/ledger.ts';
import { legacyKoruPair } from '../src/crossex/pair.ts';
import { portfolioRisk, positionEpoch, projectBalanceAccount } from '../src/crossex/portfolio-risk.ts';
import { withPositionEvidence } from './crossex-positions-fixture.ts';

test('同户逐合约保留持仓换号代次，首次观察、同仓增减和归零不换代', async () => {
  const now = Date.now(), store = ledgerStore(), risk = portfolioRisk(store, () => now);
  const state: Ledger = {
    ...emptyEvidence(), binding: { uid: '42', fingerprint: 'test' }, bindingVersion: 'first', activePair: legacyKoruPair('BINANCE'),
    job: null, owned: flat(), inBatch: false, pendingAt: null, notice: null, leverage: null,
  };
  store.rows.set('primary', { state, revision: 1 });
  const gate = state.activePair!.legA.symbol, short = state.activePair!.legB.symbol;
  const observe = async (qty: string, id: string, uid = '42', at = now) => {
    risk.observe('primary', await withPositionEvidence({
      uid, at, positions: { ...flat(), GATE: qty, BINANCE: '-3' }, openOrders: [], risks: {}, openBlocked: null,
      leverage: { GATE: '25', BINANCE: '20', OKX: '12' }, equity: '10000', available: '9000', initialMargin: '1000',
    }, { [gate]: [id, '1700000000000'] }));
    return positionEpoch(store, gate);
  };
  assert.equal(await observe('0', '1'), 0);
  assert.equal(await observe('2', '1'), 0);
  assert.equal(await observe('5', '1'), 0);
  assert.equal(await observe('5', '99', '43'), 0);
  assert.equal(await observe('0', '1'), 0);
  assert.equal(await observe('5', '99'), 1);
  assert.equal(await observe('5', '1', '42', now - 200), 2);
  assert.equal(await observe('5', '99'), 3);
  assert.equal(await observe('5', '1'), 4);
  assert.equal(positionEpoch(store, short), 0);
  state.bindingVersion = 'rotated';
  assert.equal(await observe('5', '99'), 0);
});

test('其他组合观察的通用腿换仓只影响该合约，平衡临发复核扣除其他组归属和预留', async () => {
  const now = Date.now(), store = ledgerStore(), risk = portfolioRisk(store, () => now);
  const state: Ledger = {
    ...emptyEvidence(), binding: { uid: '42', fingerprint: 'test' }, bindingVersion: 'first', activePair: legacyKoruPair('BINANCE'),
    job: null, owned: { ...flat(), GATE: '5', BINANCE: '-3' }, inBatch: true, pendingAt: null, notice: null, leverage: null,
  };
  const x = 'GATE_FUTURE_BTC_USDT', y = 'BINANCE_FUTURE_BTC_USDT';
  store.rows.set('primary', { state, revision: 1 });
  store.rows.set('btc', { revision: 1, state: { ...state, inBatch: false, owned: flat(),
    ownedBySymbol: { [x]: '2', [y]: '-2' }, activePair: { id: 'btc', ratio: '1', ratioMode: 'qty',
      legA: { venue: 'GATE', symbol: x, side: 'LONG' }, legB: { venue: 'BINANCE', symbol: y, side: 'SHORT' } } } });
  store.reservations.set('btc', { margin: '99', usd: '990', notionalUsd: 990 });
  store.reservations.set('primary', { margin: '1', usd: '20', notionalUsd: 20 });
  for (const [scope, id] of [['primary', '1'], ['btc', '2']]) {
    risk.observe(scope, await withPositionEvidence({
      uid: '42', at: now, positions: { ...state.owned }, positionsBySymbol: { [x]: '2', [y]: '-2' },
      openOrders: [], risks: {}, openBlocked: null, leverage: { GATE: '25', BINANCE: '20', OKX: '12' },
      equity: '10000', available: '100', initialMargin: '1000',
    }, { [y]: [id, '1700000000000'] }));
  }
  assert.equal(positionEpoch(store, y), 1);
  assert.equal(positionEpoch(store, x), 0);
  assert.equal(positionEpoch(store, state.activePair!.legB.symbol), 0);
  const raw = risk.latest()!;
  const projected = projectBalanceAccount(store, 'primary', raw);
  assert.equal(projected.available, '1');
  assert.equal(projected.positionsBySymbol![y], '0');
  assert.equal(raw.available, '100');
  assert.equal(raw.positionsBySymbol![y], '-2');
});
