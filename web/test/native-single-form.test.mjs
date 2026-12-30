import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { makeSingleOrder, pairBalance, singleDescription, singleIssue, verifySingle } from '../src/native-spread/single-order-form.ts';

const baselineId = 'a'.repeat(64);
const row = { venue: 'binance', accountId: '***1001', accountMode: 'standard', symbol: 'BTCUSDT', base: 'BTC', quoteCurrency: 'USDT', side: 'short', quantity: '0.05',
  tradableNative: true, single: { baselineId, reduce: true, targets: ['okx'] } };
const draft = { row, method: 'add' };
const now = 1_800_000_000_000;
const accounts = [row, { venue: 'okx', accountId: '***7777', accountMode: 'cross' }].map(a => ({ ...a, positions: { receivedAt: now, data: [] } }));
const portfolio = { now, accounts, readEveryMs: 15000, timeoutMs: 10000, summary: { complete: true }, unmatched: [row] };

test('MAGMA 配对手动调平仅允许减多余 3 空或补原对侧 3 多，拒绝过期、换仓与多归属', () => {
  const residual = { ...row, symbol: 'MAGMAUSDT', base: 'MAGMA', venueSymbol: 'MAGMAUSDT', accountId: '***1001',
    assetClass: 'crypto', totalQuantity: '10', quantity: '3', single: { baselineId, reduce: true, targets: ['bitget'] } };
  const pair = { id: 'p', symbol: 'MAGMAUSDT', base: 'MAGMA', assetClass: 'crypto', canCloseManually: true, matchedQuantity: '7',
    netQuantity: '-3', long: { venue: 'bitget', totalQuantity: '7' }, short: residual };
  const view = { ...portfolio, accounts: [accounts[0], { ...accounts[1], venue: 'bitget' }], pairs: [pair], unmatched: [residual] };
  assert.equal(pairBalance(pair, view).gap, '3');
  for (const method of ['add', 'reduce']) {
    const draft = { row: residual, method, pairId: pair.id };
    assert.equal(singleIssue(draft, view, false), '');
    const target = method === 'add' ? 'bitget' : 'binance';
    assert.equal(makeSingleOrder(draft, target, '3', '20').single.quantity, '3');
    assert.throws(() => makeSingleOrder(draft, target, '4', '20'), /超过/);
    assert.ok(singleIssue(draft, view, true));
    assert.ok(singleIssue(draft, { ...view, unmatched: [residual, residual] }, false));
    for (const change of [{ long: { ...pair.long, totalQuantity: '8' } }, { ruleId: 'working' }, { adlStatus: 'pending' }, { manualConflict: true }]) {
      assert.ok(singleIssue(draft, { ...view, pairs: [{ ...pair, ...change }] }, false));
    }
  }
});

test('未配平空仓只带入可用方向和基线，过期、缺失、手动或超量拒绝', () => {
  assert.equal(singleIssue(draft, portfolio, false), '');
  assert.ok(singleIssue(draft, { ...portfolio, now: now + 41000 }, false));
  assert.ok(singleIssue(draft, { ...portfolio, unmatched: [] }, false));
  assert.ok(singleIssue(draft, { ...portfolio, unmatched: [{ ...row, manualStale: true }] }, false));
  assert.throws(() => makeSingleOrder(draft, 'okx', '0.051', '20'));
  assert.throws(() => makeSingleOrder(draft, 'binance', '0.01', '20'));
  assert.throws(() => makeSingleOrder({ ...draft, method: 'reduce' }, 'okx', '0.01', '20'));
  assert.throws(() => makeSingleOrder({ ...draft, row: { ...row, manual: true } }, 'okx', '0.01', '20'));
  assert.throws(() => makeSingleOrder(draft, 'okx', '0.01', '0'));
  assert.deepEqual(makeSingleOrder(draft, 'okx', '0.020', '20'), {
    single: { method: 'add', source: 'binance', target: 'okx', baselineId, quantity: '0.02', slippageBps: 20 },
  });
});

test('按委托张数和面值重算标的数量，错误场所、错向、改价与伪造双腿预览均无效', () => {
  const { single } = makeSingleOrder(draft, 'okx', '0.02', '20');
  const leg = { venue: 'okx', symbol: row.symbol, side: 'long', orderSide: 'buy', reduceOnly: false, quantity: '2',
    accountId: '***7777', priceBound: '60000', nativeLead: { tif: 'ioc' }, instrument: { contractSize: '0.01', settleAsset: 'USDT' } };
  const plan = { id: randomUUID(), expiresAt: now + 30_000, intent: { preset: 'single', single }, notional: '1200', legs: [leg] };
  assert.equal(verifySingle(plan, single, row, leg.accountId), plan);
  for (const change of [{ quantity: '3' }, { venue: 'bybit' }, { side: 'short' }, { orderSide: 'sell' }, { priceBound: '-1' }, { reduceOnly: true }, { accountId: '***8888' }]) {
    assert.throws(() => verifySingle({ ...plan, legs: [{ ...leg, ...change }] }, single, row, leg.accountId));
  }
  assert.throws(() => verifySingle({ ...plan, legs: [leg, leg] }, single, row, leg.accountId));
});

test('跨币补齐同时说明来源和目标结算币，保护限价和名义金额用 USDC，不换汇', () => {
  const source = { ...row, single: { ...row.single, targets: ['hyperliquid'] } };
  const { single } = makeSingleOrder({ ...draft, row: source }, 'hyperliquid', '0.02', '20');
  const leg = { venue: 'hyperliquid', symbol: row.symbol, side: 'long', orderSide: 'buy', reduceOnly: false, quantity: '0.02',
    accountId: '***7777', priceBound: '60000', nativeLead: { tif: 'ioc' }, instrument: { contractSize: '1', settleAsset: 'USDC' } };
  const plan = { id: randomUUID(), expiresAt: now + 30_000, intent: { preset: 'single', single }, notional: '1200', legs: [leg] };
  const text = singleDescription(verifySingle(plan, single, source, leg.accountId), source);
  assert.match(text, /原仓以 USDT 结算，补齐仓以 USDC 结算，按标的数量补齐，不换汇/);
  assert.match(text, /保护限价 60000 USDC，预计名义金额 1200 USDC/);
  leg.instrument.settleAsset = 'USDT';
  assert.throws(() => verifySingle(plan, single, source, leg.accountId));
});
