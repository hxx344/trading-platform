import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createClient, makerBase } from '../src/crossex/client.ts';
import { emptyEvidence, flat, ledgerStore, type Ledger } from '../src/crossex/ledger.ts';
import { legacyKoruPair } from '../src/crossex/pair.ts';
import { portfolioRisk, positionEpoch, positionSeen, positionSegment, positionStateEpoch, projectBalanceAccount } from '../src/crossex/portfolio-risk.ts';
import { withPositionEvidence } from './crossex-positions-fixture.ts';

function observations() {
  const at = Date.now(), store = ledgerStore(), risk = portfolioRisk(store, () => at), pair = legacyKoruPair('BINANCE');
  const state: Ledger = {
    ...emptyEvidence(), binding: { uid: '42', fingerprint: 'test' }, bindingVersion: 'first', activePair: pair,
    job: null, owned: flat(), inBatch: false, pendingAt: null, notice: null, leverage: null,
  };
  store.rows.set('primary', { state, revision: 1 });
  const gate = pair.legA.symbol, short = pair.legB.symbol;
  const observe = async (qty: string, identity: [string, string]) => {
    const account = await withPositionEvidence({
      uid: '42', at, positions: { ...flat(), GATE: qty, BINANCE: '-3' }, openOrders: [], risks: {}, openBlocked: null,
      leverage: { GATE: '25', BINANCE: '20', OKX: '12' }, equity: '10000', available: '9000', initialMargin: '1000',
    }, { [gate]: identity });
    risk.observe('primary', account);
    return account;
  };
  return { at, store, state, risk, gate, short, observe };
}

test('CX-POS-SEGMENT 全平后逐合约固定首个非空回报，后报不得改写起点或补造完整证据', async () => {
  const old: [string, string] = ['701', '1700000000000'], next: [string, string] = ['731', '1700000000100'];
  for (const first of [old, next, ['701', ''], ['', next[1]], ['', '']] as [string, string][]) {
    const { store, state, gate, short, observe } = observations();
    assert.equal(positionSegment(store, gate), undefined);
    await observe('4', old);
    await observe('0', old);
    assert.equal(positionSegment(store, gate), null);
    await observe('4', first);
    const start = { epoch: positionEpoch(store, gate), complete: !!(first[0] && first[1]) };
    assert.deepEqual(positionSegment(store, gate), start);
    await observe('4', next);
    assert.deepEqual(positionSegment(store, gate), start);
    assert.equal(positionEpoch(store, gate) === start.epoch, !first[0] || first[0] === next[0]);
    assert.equal(positionStateEpoch(store, gate), 2);
    assert.deepEqual(positionSegment(store, short), { epoch: 0, complete: true });
    await observe('0', next);
    await observe('4', next);
    assert.deepEqual(positionSegment(store, gate), { epoch: positionEpoch(store, gate), complete: true });
    state.bindingVersion = 'second';
    assert.equal(positionSegment(store, gate), undefined);
  }
});

test('CX-POS-PARTIAL 仅仓号或仅创建时间的反证不会被同毫秒旧仓回报抹去', async () => {
  const original: [string, string] = ['702', '1700000000000'];
  for (const partial of [['799', ''], ['', '1700000000123'], ['702', '1700000000123']] as [string, string][]) {
    const { store, gate, short, observe } = observations();
    await observe('5', original);
    const concurrent = await observe('5', partial);
    assert.deepEqual(makerBase(concurrent)?.positionsBySymbol[gate], partial);
    await observe('5', original);
    assert.ok(positionEpoch(store, gate) > 0, JSON.stringify(partial));
    const next = positionEpoch(store, gate);
    await observe('4', original);
    assert.equal(positionEpoch(store, gate), next);
    assert.equal(positionEpoch(store, short), 0);
  }
});

test('CX-BALANCE-STALE 空仓与持仓往返保留独立代次，初次观察与同仓增减不误判换号', async () => {
  const { store, state, gate, short, observe } = observations();
  const row: [string, string] = ['702', '1700000000000'];
  for (const [qty, expected] of [['0', 0], ['5', 1], ['0', 2], ['5', 3], ['4', 3]] as const) {
    await observe(qty, row);
    assert.equal(positionSeen(store, gate), expected > 0);
    assert.equal(positionStateEpoch(store, gate), expected);
    assert.equal(positionStateEpoch(store, short), 0);
    assert.equal(positionEpoch(store, gate), 0);
  }
  state.bindingVersion = 'second';
  assert.equal(positionStateEpoch(store, gate), 0);
  assert.equal(positionSeen(store, gate), false);
  await observe('5', ['', '']);
  assert.equal(positionSeen(store, gate), true);
  assert.equal(positionStateEpoch(store, gate), 0);
});

test('CX-PREVIEW-GUARD 同毫秒先发读取迟到不能覆盖跨客户端后发读取的余额反证', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 });
  const { risk, gate, short } = observations();
  let release!: () => void, begin!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { begin = resolve; });
  const client = (available: string, hold = false) => createClient({ key: 'fixture', secret: 'fixture' }, async url => {
    const path = new URL(String(url)).pathname.split('crossex/')[1];
    if (path === 'positions' && hold) { begin(); await wait; }
    if (path === 'positions/leverage') return Response.json({ [gate]: '5', [short]: '5' });
    if (path === 'accounts') return Response.json({ user_id: '42', account_mode: 'CROSS_EXCHANGE',
      position_mode: 'SINGLE', exchange_type: 'CROSSEX', initial_margin: '0', maintenance_margin: '0',
      maintenance_margin_rate: '0', initial_margin_rate: '0', available_margin: available, margin_balance: '10000' });
    return Response.json([]);
  }, undefined, '42', undefined, () => [gate, short]);
  const pending = client('9000', true).account();
  await started;
  const newest = await client('0').account();
  risk.observe('primary', newest);
  release();
  const older = await pending;
  assert.equal(older.at, newest.at);
  risk.observe('primary', older);
  assert.equal(risk.latest()?.available, '0');
  risk.observe('primary', await client('8000').account());
  assert.equal(risk.latest()?.available, '8000');
});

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
