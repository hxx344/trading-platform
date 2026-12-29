import assert from 'node:assert/strict';
import { test } from 'node:test';
import Decimal from '../src/vendor/decimal.mjs';
import { computePairPricing } from '../src/crossex/pair-pricing.ts';
import { emptyEvidence, type Ledger } from '../src/crossex/ledger.ts';
import { parsePlan, requirePlan } from '../src/crossex/guards.ts';
import { inwardPrice, limitOrderIssue, mainHyperliquidQuote } from '../src/crossex/limit-orders.ts';
import type { Plan, Account } from '../src/crossex/types.ts';
import { gate, hl, pumpFeed, pumpPair } from './crossex-hyperliquid-fixture.ts';

const plan: Plan = { pair: pumpPair(), mode: 'maker', action: 'open', short: 'BINANCE', qty: '10000', slice: '5000',
  intervalSec: 1, spreadBps: '0', slippageBps: '20', capital: '1000', gateLeverage: '5', shortLeverage: '5',
  feeBps: '5', dividend: '0' };
const account = (): Account => ({ uid: '19', at: Date.now(), available: '1000', equity: '1000', initialMargin: '0', risks: {},
  positions: { GATE: '0', BINANCE: '0', OKX: '0' }, openOrders: [], openBlocked: null, assetPrices: { USDC: '0.999' },
  leverage: { GATE: '5', BINANCE: '5', OKX: '5' }, leverageBySymbol: { [hl]: '5', [gate]: '5' } });

test('Gate × Hyperliquid PUMP 双向开平按共同步长下单，三类读取均核对主盘，跨币开仓不能缺价', async () => {
  const { feed, caps } = pumpFeed();
  for (const reverse of [false, true]) {
    const pair = pumpPair(reverse);
    const m = await feed.readPair!(pair, true);
    const h = reverse ? m.gate : m.short;
    assert.equal(h.error, null);
    assert.equal(mainHyperliquidQuote(h), true);
    assert.equal(h.rule?.maxMarket, '0');
    assert.equal(h.rule?.supportRpi, false);
    assert.equal(h.bids[0]?.[1], '1000000');
    assert.equal((reverse ? m.short : m.gate).bids[0]?.[1], '1000000');
    const protectedPair = await feed.protectionPair!(pair, true);
    assert.deepEqual((reverse ? protectedPair.gate : protectedPair.short).rule, h.rule);
    assert.deepEqual((await feed.readRuleBySymbol!(hl, true)).rule, h.rule);
    for (const makerLeg of ['A', 'B'] as const) {
      const order = { ...plan, pair, makerLeg };
      const price = computePairPricing(m, order, account(), {}, Date.now());
      assert.deepEqual(price.errors, []);
      assert.equal(price.step, '1000');
      assert.equal(price.next, '5000');
      if (!reverse && makerLeg === 'A') {
        assert.equal(price.gateLimit, '0.002997');
        const par = computePairPricing(m, order, { ...account(), assetPrices: { USDC: '1' } }, {}, Date.now());
        assert.equal(par.gateLimit, '0.002999');
      }
      const closed = computePairPricing(m, { ...order, action: 'close' }, account(),
        { [pair.legA.symbol]: '10000', [pair.legB.symbol]: '-10000' }, Date.now());
      assert.deepEqual(closed.errors, []);
    }
    assert.throws(() => parsePlan({ ...plan, pair, mode: 'fok' }), /Hyperliquid 不支持双 FOK/);
    assert.throws(() => parsePlan({ ...plan, pair, mode: 'rpi', makerLeg: reverse ? 'A' : 'B' }), /Hyperliquid 不支持 RPI/);
    assert.deepEqual(computePairPricing(m, { ...plan, pair, mode: 'rpi', makerLeg: reverse ? 'B' : 'A' }, account(), {}, Date.now()).errors, []);
    const badFx = computePairPricing(m, { ...plan, pair }, { ...account(), assetPrices: {} }, {}, Date.now());
    assert.match(badFx.errors.join(), /USDC/);
    for (const makerLeg of ['A', 'B'] as const) {
      const closed = computePairPricing(m, { ...plan, pair, makerLeg, action: 'close' }, { ...account(), assetPrices: {} },
        { [pair.legA.symbol]: '10000', [pair.legB.symbol]: '-10000' }, Date.now());
      assert.match(closed.errors.join(), /跨币.*实时估值/);
      assert.deepEqual([closed.open, closed.close, closed.gateLimit, closed.shortLimit, closed.roundTripPnl], [null, null, null, null, null]);
    }
    assert.ok(computePairPricing(m, { ...plan, pair, slice: '5100' }, account(), {}, Date.now()).errors.length);
    assert.ok(computePairPricing(m, { ...plan, pair, slice: '3000' }, account(), {}, Date.now()).errors.length);
  }
  caps.push({ symbol: hl, position_side: 'SHORT', available_to_open_notional: '0' });
  const m = await feed.readPair!(pumpPair(), true);
  assert.equal(m.short.capacity, '0');
  assert.ok(computePairPricing(m, plan, account(), {}, Date.now()).errors.length);
});

test('主盘缺规格、改分市场、错步长、超金额一律不放行，明确更小的 Gate 数量上限优先', async () => {
  for (const change of [{ tag: 'xyz' }, { max_limit_size: '0' }, { max_limit_size: undefined },
    { contract_size: '1000' }, { lot_size: '0.1' }, { tick_size: '0.0000001' }, { tick_size: '0.000003' }]) {
    const { feed, contract } = pumpFeed();
    Object.assign(contract, change);
    assert.equal((await feed.readRuleBySymbol!(hl, true)).rule, null, JSON.stringify(change));
    assert.equal((await feed.readPair!(pumpPair(), true)).short.rule, null);
    await assert.rejects(feed.protectionPair!(pumpPair(), true));
  }
  for (const change of [{ name: 'xyz:PUMP' }, { szDecimals: undefined }, { szDecimals: 2 }, { isDelisted: true }, { onlyIsolated: true }]) {
    const { native, feed } = pumpFeed();
    Object.assign(native, change);
    assert.equal((await feed.readPair!(pumpPair(), true)).short.rule, null);
    await assert.rejects(feed.protectionPair!(pumpPair(), true));
  }
  const { feed, contract } = pumpFeed();
  const q = (await feed.readPair!(pumpPair(), true)).short;
  assert.equal(limitOrderIssue(q, '5000', '0.003', false), undefined);
  assert.match(limitOrderIssue(q, '2000', '0.003', false)!, /最低名义/);
  assert.equal(limitOrderIssue(q, '2000', '0.003', true), undefined);
  assert.match(limitOrderIssue(q, '5000001', '1', true)!, /金额上限/);
  assert.match(limitOrderIssue(q, '5000.1', '0.003', true)!, /规格/);
  assert.match(limitOrderIssue(q, '5', '123.456', false)!, /规格/);
  for (const [px, buy, sell] of [['123.456', '123.45', '123.46'], ['9999.99', '9999.9', '10000'],
    ['10001.1', '10001', '10002'], ['123456', '123456', '123456']]) {
    assert.equal(inwardPrice(q, new Decimal(px!), true).toFixed(), buy);
    assert.equal(inwardPrice(q, new Decimal(px!), false).toFixed(), sell);
  }
  contract.max_limit_size = '4500';
  const limited = await feed.readPair!(pumpPair(), true);
  assert.equal(limited.short.rule?.maxLimit, '4500');
  assert.match(limitOrderIssue(limited.short, '4501', '0.003', true)!, /规格/);
});

test('共享行情源在排队中收到主盘下架、面值冲突或限额收紧，三条读取路径都撤销旧报价', async () => {
  for (const path of ['rule', 'protection', 'quote']) for (const field of ['contract', 'native', 'cap']) {
    const { feed, native, contract } = pumpFeed();
    const previous = (await feed.readPair!(pumpPair(), true)).short;
    assert.equal(feed.isBookCurrent!(previous), true);
    if (field === 'contract') contract.contract_size = '1000';
    if (field === 'native') native.isDelisted = true;
    if (field === 'cap') contract.max_limit_size = '4500';
    if (path === 'rule') await feed.readRuleBySymbol!(hl, true);
    if (path === 'quote') await feed.readPair!(pumpPair(), true);
    if (path === 'protection') {
      const latest = feed.protectionPair!(pumpPair(), true);
      if (field === 'cap') await latest;
      else await assert.rejects(latest);
    }
    assert.equal(feed.isBookCurrent!(previous), false, path + '-' + field);
    assert.equal(feed.isMarkCurrent!(previous), false);
  }
});

test('先发慢回的有效规则不能复活后发请求已撤销的主盘，重新确认只对新报价生效', async () => {
  let started!: () => void, release!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  const wait = new Promise<void>(resolve => { release = resolve; });
  const { feed, native } = pumpFeed(async () => { started(); await wait; });
  const first = (await feed.readPair!(pumpPair(), true)).short;
  const delayed = feed.readRuleBySymbol!(hl, true);
  await ready;
  native.isDelisted = true;
  assert.equal((await feed.readPair!(pumpPair(), true)).short.rule, null);
  release();
  assert.equal((await delayed).rule, null);
  assert.equal(feed.isBookCurrent!(first), false);
  native.isDelisted = false;
  const next = (await feed.readPair!(pumpPair(), true)).short;
  assert.equal(feed.isBookCurrent!(next), true);
  assert.equal(feed.isBookCurrent!(first), false);
});

test('单腿 ADL 预热的双腿缓存首次用于 Hyperliquid 时不能覆盖更新的保护上限', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1800000000000 });
  const { feed, contract } = pumpFeed();
  const pair = pumpPair(true);
  const original = (await feed.readPair!(pair, true)).gate;
  await feed.readAdlPair!(pair, 'legB', false);
  contract.max_limit_size = '4500';
  assert.equal((await feed.protectionPair!(pair, true)).gate.rule?.maxLimit, '4500');
  for (const both of [true, false]) assert.equal((await feed.readAdlPair!(pair, 'legA', both)).gate.rule, null);
  assert.equal((await feed.readPair!(pair, true)).gate.rule?.maxLimit, '4500');
  assert.equal(feed.isBookCurrent!(original), false);
});

test('同毫秒缓存不能越过主盘撤销或恢复已收紧的数量上限', async t => {
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { feed, contract } = pumpFeed();
  const first = (await feed.readPair!(pumpPair(), false)).short;
  contract.max_limit_size = '4500';
  assert.equal((await feed.readRuleBySymbol!(hl, true)).rule?.maxLimit, '4500');
  assert.equal(feed.isBookCurrent!(first), false);
  const cached = (await feed.readPair!(pumpPair(), false)).short;
  assert.equal(cached.rule, null);
  const next = (await feed.readPair!(pumpPair(), true)).short;
  assert.equal(next.rule?.maxLimit, '4500');
  assert.equal(feed.isBookCurrent!(next), true);
  assert.equal(feed.isBookCurrent!(first), false);
});

test('限额、面值、下架证据先返回时立即撤销旧报价，不等另一数据源', async () => {
  for (const field of ['max', 'value', 'native']) {
    let release!: () => void;
    let delayed = false;
    const hold = new Promise<void>(resolve => { release = resolve; });
    const wait = async () => { if (delayed) await hold; };
    const { feed, contract, native } = field === 'native' ? pumpFeed(undefined, wait) : pumpFeed(wait);
    const previous = (await feed.readPair!(pumpPair(), true)).short;
    delayed = true;
    if (field === 'max') contract.max_limit_size = '4500';
    if (field === 'value') contract.contract_size = '1000';
    if (field === 'native') native.isDelisted = true;
    const pending = feed.readRuleBySymbol!(hl, true);
    await new Promise(resolve => setImmediate(resolve));
    const current = feed.isBookCurrent!(previous);
    release();
    const updated = await pending;
    assert.equal(current, false, field);
    assert.equal(updated.rule?.maxLimit, field === 'max' ? '4500' : undefined);
  }
});

test('专用 xyz 除息 C 只减双 FOK 按实仓退出，不依赖跨币 Maker 报价', async () => {
  const pair = pumpPair(true);
  pair.id = 'exdiv';
  pair.legA.side = 'SHORT';
  pair.legB.side = 'LONG';
  const m = await pumpFeed().feed.readPair!(pair, true);
  m.gate.bookSpec!.native = 'xyz:PUMP';
  const close: Plan = { ...plan, mode: 'fok', pair, action: 'close', spreadBps: '-10000',
    dividendMandate: { nativeA: 'xyz:PUMP', eventId: 'test', route: 'C', terms: 'test', revision: 1, binding: 'test',
      balance: false, parentId: null, deadline: Date.now() + 10000, exitAt: Date.now(), budget: 0, cumulative: 0 } };
  const positionsBySymbol = { [hl]: '-10000', [gate]: '10000' };
  const acct = { ...account(), assetPrices: {}, positionsBySymbol };
  const state: Ledger = { ...emptyEvidence(), owned: acct.positions, ownedBySymbol: positionsBySymbol, activePair: pair,
    binding: { uid: acct.uid, fingerprint: 'fixture' }, bindingVersion: 'test', leverage: null, notice: null, job: null,
    inBatch: false, pendingAt: null };
  requirePlan(state, acct, close, Date.now());
  const price = computePairPricing(m, close, acct, positionsBySymbol, Date.now());
  assert.deepEqual(price.errors, []);
  assert.ok(price.gateLimit && price.shortLimit);
  assert.equal(price.waitForSpread, false);
  assert.deepEqual([price.open, price.close, price.roundTripPnl], [null, null, null]);
});
