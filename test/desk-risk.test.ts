import test from 'node:test';
import assert from 'node:assert/strict';
import { createDeskRisk } from '../src/service/desk-risk.ts';
import { marginRisk, distance } from '../src/dual-leg/margin-risk.ts';
import { createNativePortfolio } from '../src/dual-leg/native-portfolio.ts';
import type { VenueConnector } from '../src/connector.ts';
import type { AccountBinding } from '../src/contracts.ts';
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
  const risk = createDeskRisk({ now: () => now, native: () => [{ account, identity }],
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

test('迟到的旧读数不能跨过最新滞回区间报恢复', () => {
  let at = 100;
  const data = { initialMargin: '85', equity: '100', currency: 'USD' };
  const messages: string[] = [];
  const risk = createDeskRisk({ now: () => 130, native: () => [{ identity: 'a', account: {
    venue: 'bybit', accountId: '***1', balance: { receivedAt: at, data }, positions: { receivedAt: at, data: [] },
  } as unknown as NativeAccountPortfolioView }], send(t) { messages.push(t); } });
  risk.inspectNative();
  at = 120; data.initialMargin = '67'; risk.inspectNative();
  at = 110; data.initialMargin = '60'; risk.inspectNative();
  assert.equal(messages.length, 1);
  at = 130; risk.inspectNative();
  assert.match(messages.at(-1)!, /持仓风险恢复/);
});

test('CrossEx 无页面时按全户告警，换绑中丢弃旧读取，持仓不全不判空，通知异常下轮重试', async () => {
  let now = 200_000, binding = 'a', throws = true;
  const messages: string[] = [];
  const snapshot: MarginSnapshot = { at: now, equity: '100', initialMargin: '0', maintenanceMargin: '60',
    positions: { GATE_FUTURE_ETH_USDT: { qty: '1', markPrice: '100', liqPrice: '91' } } };
  const risk = createDeskRisk({ now: () => now, native: () => [],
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

test('已实报初始占用缺项时估算值不解除，补齐实报才恢复', () => {
  let now = 1_000_000;
  const messages: string[] = [];
  const balance = { equity: '100', initialMargin: '90' as string | null, maintMargin: '1', available: '95', currency: 'USDT' };
  const risk = createDeskRisk({ now: () => now, native: () => [{ identity: 'a', account: {
    venue: 'bitget', accountId: '***1', balance: { receivedAt: now, data: balance }, positions: { receivedAt: now, data: [] },
  } as unknown as NativeAccountPortfolioView }], send(t) { messages.push(t); } });
  risk.inspectNative();
  balance.initialMargin = null;
  now++; risk.inspectNative();
  now += 45_000; risk.inspectNative();
  assert.deepEqual(messages.map(t => t.slice(0, t.indexOf('】'))), ['【持仓高危', '【风险数据失效']);
  balance.initialMargin = '65';
  now++; risk.inspectNative();
  assert.match(messages.at(-1)!, /持仓风险恢复/);
});

test('同合约同向全仓和逐仓分开，浮点边界 10% 提醒和 5% 高危', () => {
  for (const reverse of [true, false]) {
    let now = 100_000;
    const messages: string[] = [];
    const legs = ['cross', 'isolated'].map(mode => ({ symbol: 'X', marginMode: mode, side: 'long',
      markPrice: '0.1', liquidationPrice: mode === 'cross' ? '0.09' : '0.095' }));
    if (reverse) legs.reverse();
    const risk = createDeskRisk({ now: () => now, native: () => [{ identity: 'a', account: {
      venue: 'okx', accountId: '***', balance: { data: null }, positions: { receivedAt: now, data: legs },
    } as unknown as NativeAccountPortfolioView }], send(t) { messages.push(t); } });
    risk.inspectNative();
    assert.ok(messages.some(t => /持仓预警.*全仓/.test(t)));
    assert.ok(messages.some(t => /持仓高危.*逐仓/.test(t)));
    legs.splice(legs.findIndex(l => l.marginMode === 'cross'), 1);
    now++; risk.inspectNative();
    assert.equal(messages.length, 3);
    assert.match(messages.at(-1)!, /恢复.*全仓/);
  }
});

test('保证金模式未知与明确相互切换不等于已平仓', () => {
  for (const initial of ['cross', null]) {
    let now = 100_000;
    const legs = [{ symbol: 'X', marginMode: initial, side: 'long', markPrice: '100', liquidationPrice: '97' as string | null }];
    const messages: string[] = [];
    const risk = createDeskRisk({ now: () => now, native: () => [{ identity: 'a', account: {
      venue: 'hyperliquid', accountId: '***', balance: { data: null }, positions: { receivedAt: now, data: legs },
    } as unknown as NativeAccountPortfolioView }], send(t) { messages.push(t); } });
    risk.inspectNative();
    legs[0]!.marginMode = initial ? null : 'isolated';
    legs[0]!.liquidationPrice = null;
    now++; risk.inspectNative();
    now += 46_000; risk.inspectNative();
    assert.equal(messages.filter(t => t.includes('持仓风险恢复')).length, 0);
    assert.ok(messages.some(t => /失效.*X 多腿/.test(t)));
    if (initial) legs.length = 0;
    else legs[0]!.liquidationPrice = '80';
    now++; risk.inspectNative();
    assert.equal(messages.filter(t => t.includes('持仓风险恢复')).length, 1);
  }
});

test('Hyperliquid 首次缺 IM 不用全市场权益减主盘可提估算，保留实际可提额', async t => {
  const now = 200_000;
  const binding: AccountBinding = { venue: 'hyperliquid', accountId: 'test-id', accountMode: 'cross', environment: 'mainnet', credentialVersion: 1 };
  const portfolio = createNativePortfolio({ accounts: () => [binding], now: () => now, connectors: [{
    venue: binding.venue, nativePositions: async () => ({ venue: binding.venue, accountId: binding.accountId, receivedAt: now, positions: [] }),
    accountBalance: async () => ({ venue: binding.venue, accountId: binding.accountId, receivedAt: now,
      currency: 'USDC', equity: '1000', available: '100', initialMargin: null, maintMargin: '0' }),
  } as unknown as VenueConnector] });
  t.after(() => portfolio.close());
  const messages: string[] = [];
  const risk = createDeskRisk({ now: () => now, native: () => portfolio.riskAccounts([binding]), send(t) { messages.push(t); } });
  await portfolio.refresh();
  const value = portfolio.accountsSnapshot().accounts[0]!.balance.data!;
  assert.equal(value.available, '100');
  assert.equal(marginRisk(value).im, null);
  risk.inspectNative();
  assert.deepEqual(messages, []);
});

test('持仓读取跨成交作废，已绑定账户断开时只报告失效，恢复后核清', async t => {
  let now = 900_000, available = true, flat = false;
  const binding: AccountBinding = { venue: 'bitget', accountId: 'test-id', accountMode: 'cross', environment: 'mainnet', credentialVersion: 1 };
  const portfolio = createNativePortfolio({ accounts: () => available ? [binding] : [], now: () => now, connectors: [{
    venue: 'bitget', nativePositions: async () => ({ venue: 'bitget', accountId: binding.accountId, receivedAt: now,
      positions: flat ? [] : [{ symbol: 'X', side: 'long', markPrice: '100', liquidationPrice: '97' }] }),
    accountBalance: async () => ({ venue: 'bitget', accountId: binding.accountId, receivedAt: now,
      currency: 'USDT', equity: '100', initialMargin: flat ? '10' : '95', maintMargin: '4' }),
  } as unknown as VenueConnector] });
  t.after(portfolio.close);
  const messages: string[] = [];
  const risk = createDeskRisk({ now: () => now, native: () => portfolio.riskAccounts([binding]), send(t) { messages.push(t); } });
  await portfolio.refresh(); risk.inspectNative();
  assert.equal(messages.length, 2);
  flat = true; now++;
  const pending = portfolio.refresh();
  portfolio.invalidatePositions(); await pending;
  risk.inspectNative();
  available = false; now += 46_000; risk.inspectNative();
  assert.ok(messages.some(t => t.includes('数据失效')));
  assert.ok(!messages.some(t => t.includes('恢复')));
  available = true; now++; await portfolio.refresh(); risk.inspectNative();
  assert.equal(messages.filter(t => t.includes('持仓风险恢复')).length, 2);
});
