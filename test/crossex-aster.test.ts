import assert from 'node:assert/strict';
import { test } from 'node:test';
import { filterCatalogRows } from '../src/crossex/catalog.ts';
import { parsePlan } from '../src/crossex/guards.ts';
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
