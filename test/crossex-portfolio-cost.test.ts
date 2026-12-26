import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { emptyEvidence, flat, openLedger, type Ledger } from '../src/crossex/ledger.ts';
import { legacyKoruPair, ownedQtyFor, setOwnedSymbol } from '../src/crossex/pair.ts';
import { projectAccount } from '../src/crossex/portfolio-account.ts';
import { groupPnlUsd, markSharedPositions, recordRebalanceCost, trackCosts } from '../src/crossex/portfolio-cost.ts';
import { emptyRebalanceState } from '../src/crossex/rebalance.ts';
import type { Account, Intent, Order } from '../src/crossex/types.ts';

const pair = legacyKoruPair('BINANCE');
const gate = pair.legA.symbol, short = pair.legB.symbol;
const now = Date.now();
let counter = 0;
function fresh(): Ledger {
  return { ...emptyEvidence(), binding: { uid: '19', fingerprint: 'fixture' }, bindingVersion: 'v1', leverage: null,
    owned: flat(), activePair: pair, pendingAt: null, inBatch: false, notice: null,
    job: { id: 'mock', status: 'running', done: '0', batches: 0, message: '', nextAt: null, lastOrders: [],
      pending: null, createdAt: now, updatedAt: now, validUntil: now + 86_400_000,
      plan: { pair, short: 'BINANCE', action: 'open', qty: '10', slice: '5', mode: 'maker', spreadBps: '0',
        slippageBps: '20', capital: '100', feeBps: '5', dividend: '0', gateLeverage: '5', shortLeverage: '5', intervalSec: 1 } } };
}
function original(s: Ledger, qty: string, patch: Partial<Intent> = {}) {
  const intent: Intent = { venue: 'GATE', symbol: gate, text: 'test-' + (++counter), qty, price: '1000',
    side: 'BUY', reduceOnly: false, tif: 'FOK', ...patch };
  s.job!.pending = intent;
  s.job!.makerFilled = '0';
  Object.assign(s, emptyEvidence(), { pendingId: String(counter), pendingAt: now });
  return intent;
}
function terminal(s: Ledger, average: string | null, overrides: Partial<Order> = {}): Order {
  const intent = s.job!.pending!;
  return { ...intent, terminal: true, at: now, filled: intent.qty, id: s.pendingId!, average,
    status: 'FILLED', fee: '-0.01', feeCoin: 'USDT', ...overrides };
}
function credit(s: Ledger, symbol: string, qty: string, order?: Order) {
  const next = structuredClone(s);
  setOwnedSymbol(next, symbol, qty);
  if (order) { next.job!.pending = null; Object.assign(next, emptyEvidence()); }
  trackCosts(s, next, order);
  return next;
}
function account(symbol: string, qty: string, markPrice = '12'): Account {
  return { uid: '19', at: now, equity: '150', available: '100', initialMargin: '50',
    positions: { ...flat(), ...(symbol === gate && { GATE: qty }), ...(symbol === short && { BINANCE: qty }) },
    positionsBySymbol: { [symbol]: qty }, positionDetailsBySymbol: { [symbol]: {
      qty, entryPrice: '7', markPrice, unrealizedPnl: '75', fundingFee: '4', tradingFee: '0.1' } },
    assetPrices: { USDT: '1.01' }, openOrders: [], openBlocked: null, risks: {}, leverage: { GATE: '5', BINANCE: '5', OKX: '5' } };
}

test('共腿两组不同成本按已核实成交与同一标记价分开计价，不抄用合仓的费用和盈亏', () => {
  let left = fresh(), right = fresh();
  original(left, '5');
  left = credit(left, gate, '5', terminal(left, '9'));
  original(right, '10');
  right = credit(right, gate, '10', terminal(right, '13'));
  const raw = account(gate, '15');
  assert.equal(groupPnlUsd(left, raw, gate), '15.15');
  assert.equal(groupPnlUsd(right, raw, gate), '-10.1');
  const local = projectAccount(raw, { self: () => left, peers: () => [right], observe() {}, availableDebit: () => '0' });
  assert.deepEqual(local.positionDetailsBySymbol?.[gate], { qty: '5', entryPrice: '9', markPrice: '12', unrealizedPnl: '15' });
  assert.equal(raw.positionDetailsBySymbol?.[gate].entryPrice, '7');
  assert.equal(groupPnlUsd(right, account(gate, '9'), gate), null);
  assert.equal(groupPnlUsd(right, account(gate, '-15'), gate), null);
  assert.equal(groupPnlUsd(right, { ...raw, uid: '20' }, gate), null);
  assert.equal(groupPnlUsd(right, { ...raw, assetPrices: { USDT: '0' } }, gate), null);
});

test('共享历史按腿留存到本组归零，孤立余仓缺成本时不得使用交易所的合仓收益', () => {
  const first = fresh(), second = fresh(), third = fresh();
  setOwnedSymbol(first, gate, '2');
  setOwnedSymbol(first, short, '-2');
  setOwnedSymbol(second, gate, '3');
  setOwnedSymbol(third, short, '-4');
  markSharedPositions([first, second, third]);
  assert.deepEqual(first.sharedSymbols, [short, gate]);
  assert.deepEqual(second.sharedSymbols, [gate]);
  assert.deepEqual(third.sharedSymbols, [short]);
  setOwnedSymbol(second, gate, '0.0');
  setOwnedSymbol(third, short, '0');
  setOwnedSymbol(first, short, '-1');
  markSharedPositions([first, second, third]);
  assert.equal(second.sharedSymbols, undefined);
  assert.equal(third.sharedSymbols, undefined);
  assert.deepEqual(first.sharedSymbols, [short, gate]);
  assert.equal(groupPnlUsd(first, account(short, '-1'), short), null);
  setOwnedSymbol(first, short, '0');
  markSharedPositions([first]);
  assert.deepEqual(first.sharedSymbols, [gate]);
  setOwnedSymbol(first, short, '-1');
  markSharedPositions([first]);
  assert.equal(groupPnlUsd(first, account(short, '-1'), short), '75.75');
});

test('Maker 首个已入账增量保留开仓基数，原号终态累计量复算不重记，跨重启且允许对冲单穿插', () => {
  let s = fresh();
  original(s, '5');
  s = credit(s, gate, '5', terminal(s, '10'));
  original(s, '10', { tif: 'POC' });
  function partial(amount: string, total: string, average: string | null) {
    s.pendingOrderFill = amount;
    s.pendingOrderAvg = average;
    s.pendingOrderUpdate = now;
    const next = structuredClone(s);
    setOwnedSymbol(next, gate, total);
    next.job!.makerFilled = amount;
    trackCosts(s, next);
    s = JSON.parse(JSON.stringify(next));
  }
  partial('2', '7', '15');
  assert.equal(s.costs!.legs[gate].value, '80');
  const hedge: Intent = { venue: 'BINANCE', symbol: short, text: 'hedge', qty: '2', price: '', tif: 'IOC',
    orderType: 'MARKET', side: 'SELL', reduceOnly: false };
  s.job!.ioc = hedge;
  s.iocEvidence = { ...emptyEvidence(), pendingId: '900' };
  const next = structuredClone(s);
  setOwnedSymbol(next, short, '-2');
  next.job!.ioc = null;
  trackCosts(s, next, { ...hedge, id: '900', at: now, status: 'FILLED', filled: '2', average: '18',
    terminal: true, fee: '-0.03', feeCoin: 'USDC' });
  s = next;
  partial('5', '10', null);
  assert.equal(groupPnlUsd(s, account(gate, '20'), gate), null);
  partial('10', '15', '12');
  assert.equal(s.costs!.legs[gate].value, '170');
  s = credit(s, gate, '15', terminal(s, '12'));
  assert.equal(s.costs!.legs[gate].value, '170');
  assert.equal(s.costs!.maker, undefined);
  assert.equal(groupPnlUsd(s, account(gate, '20'), gate), '10.1');
  assert.equal(groupPnlUsd(s, account(short, '-5'), short), '12.12');
  assert.deepEqual(s.costs!.feesByCoin, { USDT: '-0.02', USDC: '-0.03' });
});

test('自动调仓加仓按原号入账，ADL 只保留减仓后成本，已核实平仓记录毛收益，重开不能沿用旧价', () => {
  let s = fresh();
  original(s, '5');
  s = credit(s, gate, '5', terminal(s, '10'));
  const intent = original(s, '5', { text: 'cx-reb-order' });
  const order = terminal(s, '14');
  s.job!.pending = null;
  s.rebalance = { ...emptyRebalanceState(), pending: { intent, pair, targetLeg: 'legA', reason: 'test',
    sentAt: now, updatedAt: now, orderId: order.id, filled: '5', positive: true, conflict: false,
    reads: 0, baseOwned: '5', action: 'add' } };
  const next = structuredClone(s);
  next.rebalance!.pending = null;
  setOwnedSymbol(next, gate, '10');
  recordRebalanceCost(next, order);
  trackCosts(s, next);
  assert.equal(next.costs!.legs[gate].value, '120');
  s = credit(next, gate, '7');
  assert.equal(s.costs!.legs[gate].value, '84');
  assert.equal(s.costs!.incompleteRealized, true);
  assert.deepEqual(s.costs!.realizedByCoin, {});
  original(s, '3', { reduceOnly: true, side: 'SELL', price: '1' });
  s = credit(s, gate, '4', terminal(s, '14'));
  assert.equal(s.costs!.realizedByCoin.USDT, '6');
  assert.equal(s.costs!.legs[gate].value, '48');
  original(s, '4', { reduceOnly: true, side: 'SELL', price: '1' });
  s = credit(s, gate, '0', terminal(s, '11'));
  assert.equal(Object.hasOwn(s.costs!.legs, gate), false);
  assert.equal(s.costs!.realizedByCoin.USDT, '2');
  original(s, '1');
  s = credit(s, gate, '1', terminal(s, '8'));
  assert.equal(s.costs!.legs[gate].value, '8');
});

test('缺少旧仓成本、错号、错合约、错均价或换绑定时不补造盈亏，非 USDT 必须有折算率', () => {
  const old = fresh();
  setOwnedSymbol(old, gate, '3');
  original(old, '2');
  const unpriced = credit(old, gate, '5', terminal(old, '8'));
  assert.equal(groupPnlUsd(unpriced, account(gate, '20'), gate), null);
  for (const patch of [{ text: 'other' }, { symbol: 'GATE_FUTURE_BTC_USDT' }, { id: 'other' }, { average: null }]) {
    const s = fresh();
    original(s, '2');
    assert.equal(groupPnlUsd(credit(s, gate, '2', terminal(s, '1', patch)), account(gate, '20'), gate), null);
  }
  const s = fresh(), symbol = 'BYBIT_FUTURE_EWY_USDC';
  original(s, '2', { symbol, venue: 'BYBIT' });
  const known = credit(s, symbol, '2', terminal(s, '10'));
  const a = account(symbol, '5');
  assert.equal(groupPnlUsd(known, a, symbol), null);
  a.assetPrices = { USDC: '1.1' };
  assert.equal(groupPnlUsd(known, a, symbol), '4.4');
  const rebound = { ...known, bindingVersion: 'v2' };
  trackCosts(known, rebound);
  assert.equal(rebound.costs, undefined);
});

test('SQLite 同笔事务提交成本和成交，重复原号写入失败不泄漏新成本，重开账本后读到原值', t => {
  const dir = mkdtempSync(join(tmpdir(), 'cx-cost-'));
  let book = openLedger(dir, () => {});
  t.after(() => { book.close(); rmSync(dir, { recursive: true, force: true }); });
  const s = fresh();
  original(s, '2');
  const ticket = terminal(s, '10');
  book.update(d => Object.assign(d, s));
  function fill(d: Ledger) {
    setOwnedSymbol(d, gate, String(Number(ownedQtyFor(d, gate)) + 2));
    d.job!.pending = null;
  }
  book.update(fill, undefined, ticket);
  assert.equal(book.state.costs!.legs[gate].value, '20');
  book.update(d => { d.job!.pending = s.job!.pending; });
  assert.throws(() => book.update(fill, undefined, ticket));
  assert.equal(book.state.costs!.legs[gate].value, '20');
  book.close();
  book = openLedger(dir, () => {});
  assert.equal(book.state.costs!.legs[gate].value, '20');
  assert.equal(ownedQtyFor(book.state, gate), '2');
});
