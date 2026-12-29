import test from 'node:test';
import assert from 'node:assert/strict';
import { createDeskRisk } from '../src/service/desk-risk.ts';
import { marginRisk, distance } from '../src/dual-leg/margin-risk.ts';
import type { NativeAccountPortfolioView } from '../src/dual-leg/native-portfolio.ts';
import type { MarginSnapshot } from '../src/crossex/types.ts';

test('双腿距离保留方向，缺价不报安全，初始与维持缺口取大且尊重倒数口径', () => {
  assert.equal(distance('100', '92', 'long'), 8);
  assert.equal(distance('100', '92', 'short'), -8);
  assert.equal(distance('100', '0', 'long'), null);
  const base = { equity: 100, initialMargin: 130, maintMargin: 60, currency: 'USDT' };
  assert.equal(marginRisk(base).gap, 100);
  const estimated = marginRisk({ ...base, initialMargin: null, maintMargin: null, available: 20 });
  assert.equal(estimated.im, 80);
  assert.equal(estimated.gap, null);
  assert.equal(marginRisk({ ...base, maintMargin: null }).gap, null);
  assert.equal(marginRisk({ ...base, initialMargin: 0, maintenanceRate: 1.25 }).mm, 80);
  assert.equal(marginRisk({ ...base, equity: -1 }).level, 'danger');
});

test('原生分腿、分账户锁存，失效单报，旧快照和缺价不能解除，已平和新鲜读数可解除', () => {
  let now = 200_000;
  const messages: string[] = [];
  const account = { venue: 'bybit', accountId: '***7777', balance: { data: {
    currency: 'USDT', equity: '100', initialMargin: '85', maintMargin: null }, receivedAt: now },
    positions: { receivedAt: now, data: [{ symbol: 'ETHUSDT', markPrice: '100', liquidationPrice: '105', side: 'short' }] },
  } as NativeAccountPortfolioView;
  let identity = 'private-user-key';
  const risk = createDeskRisk({ now: () => now, native: () => ({ accounts: [account], identities: [{ venue: 'bybit', identity }] }),
    send(t, c) { assert.equal(c, 'native-margin'); messages.push(t); } });
  const poll = () => risk.inspectNative();
  function fresh() { account.positions.receivedAt = account.balance.receivedAt = ++now; poll(); }
  poll(); poll();
  assert.equal(messages.length, 2);
  assert.match(messages[1]!, /ETHUSDT 空腿.*5.00%/);
  assert.ok(!messages.join('').includes(identity));
  now += 46_000; poll();
  now += 46_000; poll(); poll();
  assert.ok(messages.some(t => t.includes('失效')));
  assert.ok(!messages.some(t => t.includes('恢复')));
  account.balance.data!.initialMargin = '67';
  account.positions.data![0]!.liquidationPrice = null;
  fresh();
  assert.ok(!messages.some(t => t.includes('持仓风险恢复')));
  account.balance.data!.initialMargin = '65';
  account.positions.data![0]!.liquidationPrice = '111';
  fresh();
  assert.equal(messages.filter(t => t.includes('持仓风险恢复')).length, 1);
  account.positions.data = [];
  fresh();
  assert.equal(messages.filter(t => t.includes('持仓风险恢复')).length, 2);
  account.balance.data!.initialMargin = '90';
  fresh();
  identity = 'rebound';
  account.balance.data!.initialMargin = '20';
  fresh();
  assert.equal(messages.filter(t => t.includes('持仓风险恢复')).length, 2);
});

test('CrossEx 无页面时按全户告警，换绑中丢弃旧读取，持仓不全不判空，通知异常下轮重试', async () => {
  let now = 200_000, binding = 'a', throws = true;
  const messages: string[] = [];
  const snapshot: MarginSnapshot = { at: now, equity: '100', initialMargin: '0', maintenanceMargin: '60',
    positions: { GATE_FUTURE_ETH_USDT: { qty: '1', markPrice: '100', liqPrice: '91' } } };
  const risk = createDeskRisk({ now: () => now, native: () => ({ accounts: [], identities: [] }),
    cross: { riskBinding: () => binding, marginSnapshot: async () => snapshot },
    send(t, c) { if (throws) throw Error(); assert.equal(c, 'crossex-margin'); messages.push(t); } });
  const pending = risk.inspectCross();
  binding = 'b';
  await pending;
  await risk.inspectCross();
  throws = false;
  await risk.inspectCross();
  assert.equal(messages.length, 2);
  snapshot.positions = null;
  snapshot.at = ++now;
  await risk.inspectCross();
  assert.equal(messages.length, 2);
  snapshot.positions = {};
  snapshot.at = ++now;
  await risk.inspectCross();
  assert.match(messages.at(-1)!, /持仓风险恢复.*ETH/);
});
