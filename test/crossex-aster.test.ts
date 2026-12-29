import assert from 'node:assert/strict';
import { test } from 'node:test';
import { filterCatalogRows } from '../src/crossex/catalog.ts';
import { emptyEvidence, type Ledger } from '../src/crossex/ledger.ts';
import { parsePlan, requirePlan } from '../src/crossex/guards.ts';
import { limitOrderIssue } from '../src/crossex/limit-orders.ts';
import { executionPrices } from '../src/crossex/maker-market.ts';
import { legLeverageLimit } from '../src/crossex/pair-leverage.ts';
import { computePairPricing } from '../src/crossex/pair-pricing.ts';
import type { Account, Plan } from '../src/crossex/types.ts';
import { aster, bybit, magma, magmaFeed } from './crossex-aster-fixture.ts';

const plan: Plan = { pair: magma, mode: 'maker', action: 'open', short: 'BINANCE', qty: '100', slice: '100',
  intervalSec: 1, spreadBps: '-20', slippageBps: '20', capital: '1000', gateLeverage: '2', shortLeverage: '2',
  feeBps: '5', dividend: '0' };
const account = (): Account => ({ uid: '19', at: Date.now(), available: '1000', equity: '1000', initialMargin: '0',
  risks: {}, positions: { GATE: '0', BINANCE: '0', OKX: '0' }, openOrders: [], openBlocked: null,
  leverage: { GATE: '2', BINANCE: '2', OKX: '2' }, leverageBySymbol: { [bybit]: '2', [aster]: '2' } });

test('MAGMA 双向挂单及对冲，按合约、杠杆、方向容量和委托价核对 Aster 限价及数量', async () => {
  const { feed, contract, caps, lot, flags } = magmaFeed();
  contract.support_rpi = 'true';
  contract.max_market_size = null;
  assert.equal(filterCatalogRows([contract])[0].supportRpi, false);
  assert.throws(() => parsePlan({ ...plan, mode: 'fok' }), /Aster 不支持双 FOK/);
  assert.throws(() => parsePlan({ ...plan, mode: 'rpi', makerLeg: 'B' }), /Aster 不支持 RPI/);
  const m = await feed.readPair!(magma, true);
  assert.deepEqual([m.gate.error, m.short.error], [null, null]);
  const q = m.short;
  assert.deepEqual([q.rule?.supportRpi, q.rule?.maxLimit, q.rule?.maxMarket, q.rule?.tick], [false, '1000000', '0', '0.00001']);
  assert.deepEqual((await feed.protectionPair!(magma, true)).short.rule, q.rule);
  assert.deepEqual((await feed.readRuleBySymbol!(aster, true)).rule, q.rule);
  assert.equal(legLeverageLimit(magma, 'B', q, account(), Date.now()).error, null);
  for (const makerLeg of ['A', 'B'] as const) {
    assert.deepEqual(computePairPricing(m, { ...plan, makerLeg }, account(), {}, Date.now()).errors, []);
  }
  assert.deepEqual(computePairPricing(m, { ...plan, mode: 'rpi' }, account(), {}, Date.now()).errors, []);
  assert.equal(limitOrderIssue(q, '5', '1', false, 'SELL'), undefined);
  assert.match(limitOrderIssue(q, '4', '1', false, 'BUY')!, /最低名义额/);
  assert.equal(limitOrderIssue(q, '4', '1', true, 'BUY'), undefined);
  for (const [qty, px] of [['0.1', '1'], ['10', '1.000001'], ['1000001', '1'], ['10', '201']]) {
    assert.match(limitOrderIssue(q, qty, px, true, 'SELL')!, /规格/);
  }
  assert.match(limitOrderIssue(q, '10', '1.10001', true, 'BUY')!, /保护范围/);
  assert.match(limitOrderIssue(q, '10', '0.89999', false, 'SELL')!, /保护范围/);
  caps.push({ symbol: aster, position_side: 'SHORT', available_to_open_notional: '0' });
  assert.equal((await feed.readQuoteBySymbol!(aster, 'LONG', { fresh: true })).capacity, null);
  assert.match(computePairPricing(await feed.readPair!(magma, true), plan, account(), {}, Date.now()).errors.join(), /可开额度不足/);
  flags.stale = true;
  assert.equal((await feed.readPair!(magma, true)).short.bid, null);
  lot.maxQty = '80';
  contract.max_limit_size = '90';
  assert.equal((await feed.readRuleBySymbol!(aster, true)).rule?.maxLimit, '80');
  contract.max_limit_size = '60';
  assert.equal((await feed.readRuleBySymbol!(aster, true)).rule?.maxLimit, '60');
});

test('Aster 目录、原生规格、交易模式或风险档失效，报价和杠杆入口都不复用旧授权', async () => {
  for (const change of [
    { contract: { contract_size: '1000' } }, { contract: { tag: 'xyz' } }, { contract: { max_limit_size: null } },
    { contract: { state: 'delisted' } }, { contract: { min_notional: null } }, { contract: { tick_size: '0.001' } },
    { native: { marginModeRestriction: 'ISOLATED_ONLY' } }, { native: { quoteAsset: 'USDC' } }, { native: { status: 'HALT' } }, { native: { timeInForce: ['IOC'] } },
    { native: { orderTypes: ['MARKET'] } }, { tier: { tier: '2' } },
  ]) {
    const { feed, contract, native, tier } = magmaFeed();
    const original = (await feed.readPair!(magma, true)).short;
    assert.equal(feed.isBookCurrent!(original), true);
    Object.assign(contract, change.contract);
    Object.assign(native, change.native);
    Object.assign(tier, change.tier);
    assert.equal((await feed.readRuleBySymbol!(aster, true)).rule, null, JSON.stringify(change));
    assert.equal(feed.isBookCurrent!(original), false, JSON.stringify(change));
    assert.equal((await feed.readPair!(magma, true)).short.rule, null);
    await assert.rejects(feed.protectionPair!(magma, true));
  }
});

for (const warm of [false, true]) test('Aster 原生停牌迟于' + (warm ? '已有缓存' : '首次缓存') +
  '展示返回也撤销旧授权，恢复后旧报价仍失效', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1800000000000 });
  const { feed, flags, native } = magmaFeed();
  if (warm) await feed.readPair!(magma, false);
  const original = (await feed.readPair!(magma, true)).short;
  assert.ok(feed.isBookCurrent!(original));
  let start!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { start = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  flags.beforeNative = async () => { start(); await held; };
  const pending = feed.readRuleBySymbol!(aster, true);
  await started;
  flags.beforeNative = async () => {};
  const cached = await feed.readPair!(magma, false);
  assert.ok(cached.short.rule);
  native.status = 'HALT';
  release();
  assert.equal((await pending).rule, null);
  assert.equal(feed.isBookCurrent!(original), false);
  assert.equal(feed.isBookCurrent!(cached.short), false);
  assert.equal((await feed.readPair!(magma, false)).short.rule, null);
  t.mock.timers.tick(1100);
  native.status = 'TRADING';
  const restored = (await feed.readPair!(magma, true)).short;
  assert.ok(restored.rule && feed.isBookCurrent!(restored));
  assert.equal(feed.isBookCurrent!(original), false);
});

test('Aster 首次缓存后迟到的目录收紧限额，ADL 不可复用旧上限', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1800000000000 });
  const { feed, flags, contract } = magmaFeed();
  const original = (await feed.readPair!(magma, true)).short;
  let start!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { start = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  flags.beforeCatalog = async () => { start(); await held; };
  const pending = feed.readPair!(magma, true);
  await started;
  flags.beforeCatalog = async () => {};
  const cached = await feed.readPair!(magma, false);
  assert.equal(cached.short.rule?.maxLimit, '1000000');
  contract.max_limit_size = '8';
  release();
  assert.equal((await pending).short.rule, null);
  assert.equal(feed.isBookCurrent!(original), false);
  assert.equal(feed.isBookCurrent!(cached.short), false);
  const adl = await feed.readAdlPair!(magma, 'legB', false);
  assert.equal(adl.short.rule, null);
  assert.equal(feed.isBookCurrent!(adl.short), false);
  assert.equal((await feed.readPair!(magma, true)).short.rule?.maxLimit, '8');
});

test('Bybit 单腿 ADL 收到双腿目录时及时撤销已收紧的 Aster 报价，不追加原生读取', async () => {
  const { feed, contract, flags } = magmaFeed();
  const initial = (await feed.readPair!(magma, true)).short;
  contract.max_limit_size = '8';
  let nativeReads = 0;
  flags.beforeNative = async () => { nativeReads++; };
  const single = await feed.readAdlPair!(magma, 'legA', false);
  assert.ok(single.gate.rule);
  assert.equal(single.short.rule, null);
  assert.equal(nativeReads, 0);
  assert.equal(feed.isBookCurrent!(initial), false);
  assert.equal((await feed.readAdlPair!(magma, 'legB', false)).short.rule?.maxLimit, '8');
});

for (const tighten of ['目录', '风险档'] as const) test('只查 Bybit 的 ADL 缓存不能重签 Aster 已收紧的' + tighten, async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1800000000000 });
  const { feed, contract, tier, flags } = magmaFeed();
  let count = 0;
  flags.beforeCatalog = async () => { count++; };
  const initial = (await feed.readPair!(magma, true)).short;
  await Promise.all([feed.readAdlPair!(magma, 'legA', false), feed.readAdlPair!(magma, 'legA', false)]);
  assert.equal(count, 2);
  if (tighten === '目录') contract.max_limit_size = '8';
  else tier.leverage_max = '1';
  const current = (await feed.readPair!(magma, true)).short;
  const limit = (q: typeof current) => tighten === '目录' ? q.rule?.maxLimit : q.rule?.tiers[0]?.leverage;
  assert.equal(limit(current), tighten === '目录' ? '8' : '1');
  assert.equal(feed.isBookCurrent!(initial), false);
  for (const both of [false, true]) {
    const old = (await feed.readAdlPair!(magma, 'legB', both)).short;
    assert.equal(old.rule, null);
    assert.equal(feed.isBookCurrent!(old), false);
    assert.equal(feed.isBookCurrent!(current), true);
  }
  assert.equal(count, 3);
  const fresh = (await feed.readPair!(magma, true)).short;
  assert.equal(limit(fresh), limit(current));
  assert.ok(feed.isBookCurrent!(fresh));
  assert.equal(feed.isBookCurrent!(initial), false);
});

test('Aster 跨币等量平仓两侧挂单都必须有估值，恢复后按折算价挂单', async () => {
  const m = await magmaFeed().feed.readPair!(magma, true);
  const symbol = 'BYBIT_FUTURE_MAGMA_USDC';
  const pair = { ...magma, legA: { ...magma.legA, symbol } };
  const market = { ...m, gate: { ...m.gate, symbol, quoteCoin: 'USDC' } };
  const positionsBySymbol = { [symbol]: '100', [aster]: '-100' };
  const acct = { ...account(), assetPrices: {}, positionsBySymbol, leverageBySymbol: { [symbol]: '2', [aster]: '2' } };
  const state: Ledger = { ...emptyEvidence(), owned: acct.positions, ownedBySymbol: positionsBySymbol, activePair: pair,
    binding: { uid: acct.uid, fingerprint: 'fixture' }, bindingVersion: 'test', leverage: null, notice: null, job: null,
    inBatch: false, pendingAt: null };
  for (const makerLeg of ['A', 'B'] as const) {
    const close: Plan = { ...plan, makerLeg, pair, action: 'close', spreadBps: '0' };
    assert.throws(() => requirePlan(state, acct, close, Date.now()), /跨币挂单缺少/);
    const blocked = computePairPricing(market, close, acct, positionsBySymbol, Date.now());
    assert.match(blocked.errors.join(), /跨币挂单缺少/);
    assert.deepEqual([blocked.gateLimit, blocked.shortLimit, blocked.close], [null, null, null]);
    const valued = { ...acct, assetPrices: { USDC: '0.99' } };
    requirePlan(state, valued, close, Date.now());
    const price = computePairPricing(market, close, valued, positionsBySymbol, Date.now());
    assert.deepEqual(price.errors, []);
    if (makerLeg === 'A') assert.ok(Number(price.gateLimit) >= 1.01);
    else assert.ok(Number(price.shortLimit) > 0 && Number(price.shortLimit) < 1);
  }
});

test('Aster 执行盘口订阅 20 档与独立标记价，按基础币核量，错步长和已撤销规则不能发单', async t => {
  const { feed, contract } = magmaFeed();
  const sent: { channel: string; payload: string[] }[] = [];
  const ws = { onopen() {}, onmessage(_e: { data: string }) {}, send(data: string) { sent.push(JSON.parse(data)); }, close() {} };
  const prices = executionPrices(() => ws as unknown as WebSocket, [bybit, aster]);
  t.after(() => prices.close());
  ws.onopen();
  assert.deepEqual(sent.find(m => m.channel === 'order_book_20')?.payload, [aster]);
  const market = await feed.readPair!(magma, true);
  prices.track(feed, plan, market);
  function push(channel: string, s: string, qty: string) {
    ws.onmessage({ data: JSON.stringify({ event: 'update', channel, time_ms: Date.now(),
      result: { s, ts: Date.now(), mp: '1', b: [['1', qty]], a: [['1.0001', '10']] } }) });
  }
  push('order_book_1', bybit, '10');
  push('order_book_20', aster, '10');
  assert.equal(prices.snapshot(plan), undefined);
  for (const s of [aster, bybit]) push('mark_price', s, '10');
  const q = prices.snapshot(plan)!.short;
  assert.deepEqual(q.bids, [['1', '10']]);
  push('order_book_20', aster, '0.1');
  assert.equal(prices.snapshot(plan), undefined);
  push('order_book_20', aster, '10');
  const valid = prices.snapshot(plan)!.short;
  prices.guard(valid);
  contract.max_limit_size = '8';
  await feed.readRuleBySymbol!(aster, true);
  assert.throws(() => prices.guard(valid));
});
