import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { createMarket, parseTiers, type Market } from '../src/crossex/market.ts';
import { checkHedge, leverageCheck, pricePlan, qtyForAmount } from '../src/crossex/pricing.ts';
import type { Account, Plan } from '../src/crossex/types.ts';

const gate = 'GATE_FUTURE_KORU_USDT', binance = 'BINANCE_FUTURE_KORU_USDT', okx = 'OKX_FUTURE_KORU_USDT';
const plan: Plan = {
  action: 'open', short: 'BINANCE', qty: '50000', slice: '1000', intervalSec: 60,
  slippageBps: '0', spreadBps: '0', feeBps: '5', capital: '100000', dividend: '0.04',
  gateLeverage: '25', shortLeverage: '20',
};
const tier = (tier: number, min: number, max: number, rate: string, deduction: number, leverage: number) => ({
  tier: String(tier), min_risk_limit_value: String(min), max_risk_limit_value: String(max),
  maintenance_rate: rate, quick_cal_amount: String(deduction), leverage_max: String(leverage),
});
const gateTiers = [tier(1, 0, 1000000, '0.01', 0, 25)];
const shortTiers = [tier(1, 0, 250000, '0.02', 0, 20), tier(2, 250000, 1000000, '0.025', 1250, 20)];

function source() {
  const now = Date.now(), next = (Math.floor(now / 1000) + 3600) * 1000;
  const ok = (data: unknown) => ({ code: '0', data: [data] });
  const payloads: Record<string, unknown> = {
    symbols: [gate, binance, okx].map(symbol => ({
      symbol, exchange_type: symbol.split('_')[0], support_cross: 'true', business_type: 'FUTURE', state: 'live', delist_time: '0',
      min_size: symbol === gate ? '0.1' : '0.01', min_notional: symbol === binance ? '5' : null,
      lot_size: symbol === gate ? '0.1' : '0.01', tick_size: '0.001', max_limit_size: '100000', max_market_size: '40000', default_leverage: '5',
    })),
    risk_limits: [gate, binance, okx].map(symbol => ({ symbol, tiers: symbol === gate ? gateTiers : shortTiers })),
    open_capacity: [{ symbol: gate, position_side: 'SHORT', available_to_open_notional: 0 }],
    KORU_USDT: {
      name: 'KORU_USDT', type: 'direct', status: 'trading', in_delisting: false, quanto_multiplier: '0.1', mark_price: '10',
      funding_rate: '0', funding_next_apply: next / 1000,
    },
    order_book: { current: now / 1000, update: now / 1000, bids: [{ p: '9.99', s: 10000 }], asks: [{ p: '10', s: 10000 }] },
    depth: { T: now, E: now, bids: [['10', '1000']], asks: [['10.01', '1000']] },
    premiumIndex: { symbol: 'KORUUSDT', time: now, markPrice: '10', lastFundingRate: '-0.0002', nextFundingTime: next },
    instruments: ok({ instId: 'KORU-USDT-SWAP', ctType: 'linear', ctValCcy: 'KORU', ctVal: '0.01', state: 'live' }),
    books: ok({ ts: now, bids: [['10', '10', '0', '1']], asks: [['10.01', '50', '0', '1']] }),
    'mark-price': ok({ instId: 'KORU-USDT-SWAP', markPx: '10', ts: now }),
    'funding-rate': ok({ instId: 'KORU-USDT-SWAP', fundingRate: '0.0001', fundingTime: next, nextFundingTime: next + 3600000, ts: now }),
  };
  const calls: string[] = [];
  const feed = createMarket(async (input, init) => {
    const url = new URL(String(input));
    const key = url.pathname.split('/').at(-1)!;
    calls.push(key);
    assert.equal(init?.method ?? 'GET', 'GET');
    assert.ok(init?.signal);
    if (key === 'symbols' || key === 'risk_limits') assert.equal(url.searchParams.get('symbols'), [gate, binance, okx].join(','));
    const payload = payloads[key];
    return typeof payload === 'string' ? new Response(payload) : Response.json(payload);
  });
  const account: Account = {
    uid: '1', at: now, equity: '100000', initialMargin: '0', available: '100000', positions: { GATE: '0', BINANCE: '0', OKX: '0' },
    leverage: { GATE: '25', BINANCE: '20', OKX: '12' }, openBlocked: null, openOrders: [], risks: {},
  };
  return { now, next, feed, calls, payloads, account };
}

test('Gate/OKX 原生张数仅乘一次；CrossEx 规则、币安原生深度已为股；资金费按各腿下一期', async () => {
  const { feed, calls, next } = source();
  const [bn, other] = await Promise.all([feed.read('BINANCE', false), feed.read('OKX', false)]);
  assert.deepEqual(bn.gate.asks, [['10', '1000']]);
  assert.deepEqual(bn.short.bids, [['10', '1000']]);
  assert.equal(bn.gate.rule?.maxLimit, '100000');
  assert.equal(bn.gate.rule?.step, '0.1');
  assert.equal(bn.gate.capacity, null);
  assert.equal(bn.gate.capacityError, null);
  assert.deepEqual(other.short.bids, [['10', '0.1']]);
  assert.deepEqual(other.short.asks, [['10.01', '0.5']]);
  assert.deepEqual([bn.gate.funding, bn.short.funding, other.short.funding], ['0', '-0.0002', '0.0001']);
  assert.equal(other.short.nextFunding, next);
  await feed.read('BINANCE', true);
  for (const key of ['order_book', 'open_capacity', 'KORU_USDT', 'depth', 'premiumIndex', 'symbols', 'risk_limits']) {
    assert.equal(calls.filter(c => c === key).length, 2, key);
  }
});

test('等股 50 万 + 50 万，挂单预留两次、持仓一次、第二档扣速算额；手续费、股息、资金费分开', async () => {
  const { feed, now } = source();
  const market = await feed.read('BINANCE', true);
  assert.equal(qtyForAmount(market, '500000'), '50000');
  const p = pricePlan(market, plan, now, null);
  assert.deepEqual(p.errors, []);
  assert.equal(p.batches, 50);
  assert.equal(p.next, '1000');
  assert.equal(p.orderIM, '46500');
  assert.equal(p.positionIM, '45750');
  assert.equal(p.positionMM, '17000');
  assert.equal(p.requiredMargin, '46500');
  assert.equal(p.short?.tier, 2);
  assert.equal(market.short.rule?.defaultLeverage, '5');
  assert.equal(p.short?.maxLeverage, '20');
  assert.equal(p.open?.fee, '10');
  assert.equal(p.close?.gross, '-20');
  assert.equal(p.roundTripFee, '20');
  assert.equal(p.roundTripPnl, '-40');
  assert.equal(p.dividendPnl, '2000');
  assert.ok(pricePlan(market, { ...plan, capital: '46499.99999999999999999' }, now, null).errors.length);
});

test('共同步长取最小公倍数，金额和深度均不向上舍入；拆分须保留全部余单最低数量', async () => {
  const { feed, now } = source();
  const market = await feed.read('BINANCE', true);
  market.short.rule!.step = '0.03';
  assert.equal(qtyForAmount(market, '11.999999999999999999'), '0.9');
  market.gate.rule!.min = '3';
  const split = { ...plan, qty: '9', slice: '3.9' };
  for (const done of ['0', '3', '6']) {
    const p = pricePlan(market, split, now, null, done);
    assert.deepEqual([p.step, p.next, p.errors], ['0.3', '3', []]);
  }
  assert.ok(pricePlan(market, { ...split, slice: '4' }, now, null).errors.length);
  assert.ok(pricePlan(market, { ...split, qty: '8.7' }, now, null).errors.length);
  market.short.bids[0][1] = '2.999999999999999999';
  const p = pricePlan(market, split, now, null);
  assert.equal(p.open, null);
  assert.equal(p.roundTripPnl, null);
  assert.equal(p.requiredMargin, null);
  assert.ok(p.errors.length);
  market.short.rule!.maxLimit = '2.99';
  assert.match(pricePlan(market, split, now, null).errors.join(), /单笔/);
});

test('VWAP 按整批、两腿限价按最坏深度和 tick；单纯未达价差才可等待', async () => {
  const { feed, now } = source();
  const market = await feed.read('BINANCE', true);
  market.gate.asks = [['10', '900'], ['10.01', '100']];
  market.short.bids = [['10.01', '500'], ['10', '500']];
  market.short.bid = '10.01';
  market.short.asks = [['10.02', '1000']];
  market.short.ask = '10.02';
  const p = pricePlan(market, { ...plan, slippageBps: '20' }, now, null);
  assert.equal(p.waitForSpread, true);
  assert.equal(Number(p.open?.gateVwap), 10.001);
  assert.equal(Number(p.open?.shortVwap), 10.005);
  assert.ok(Number(p.open?.spreadBps) > 0 && Number(p.worstBps) < 0);
  const permitted = pricePlan(market, { ...plan, slippageBps: '20', spreadBps: '-15' }, now, null);
  assert.deepEqual(permitted.errors, []);
  assert.ok(Number(permitted.worstBps) >= -15);
  assert.ok(Number(permitted.gateLimit) >= 10.01 && Number(permitted.gateLimit) <= 10.02);
  assert.ok(Number(permitted.shortLimit) <= 10 && Number(permitted.shortLimit) >= 9.99);
  const tooFar = pricePlan(market, { ...plan, slippageBps: '9.999999999999999999' }, now, null);
  assert.match(tooFar.errors.join(), /滑点/);
  assert.equal(tooFar.waitForSpread, false);
  market.short.capacity = '0';
  assert.equal(pricePlan(market, { ...plan, slippageBps: '20' }, now, null).waitForSpread, false);
});

test('交易所源时间、两腿同步、标记与规则时效独立；盘口旧值不因响应刚到而恢复', async () => {
  const { now, payloads, feed } = source();
  (payloads.order_book as {update:number}).update = (now - 6100) / 1000;
  const market = await feed.read('BINANCE', true);
  const problems = () => pricePlan(market, plan, now, null).errors.join();
  assert.match(problems(), /盘口缺失或过期/);
  market.gate.at = now - 2001;
  assert.match(problems(), /两腿盘口/);
  market.gate.at = now;
  for (const patch of [{ at: now + 1001 }, { markAt: now - 12000 }, { ruleAt: now - 30000 }, { capacityAt: now - 6000 }]) {
    const copy: Market = { ...market, short: { ...market.short, ...patch } };
    assert.ok(pricePlan(copy, plan, now, null).errors.length);
  }
  assert.equal(problems(), '');
  payloads.depth = 'broken-json';
  payloads.premiumIndex = { symbol: 'BTCUSDT', time: now, markPrice: '10' };
  const broken = await feed.read('BINANCE', true);
  assert.equal(broken.gate.mark, '10');
  assert.equal(broken.short.mark, null);
  assert.equal(broken.short.bid, null);
  assert.equal(qtyForAmount(broken, '500000'), null);
  assert.ok(pricePlan(broken, plan, now, null).errors.length);
});

test('限额按方向与原始数值读取；开仓拒绝无效容量，减仓不依赖可用额、容量、杠杆限制', async () => {
  const { feed, now, payloads, account } = source();
  payloads.open_capacity = '[{"symbol":"BINANCE_FUTURE_KORU_USDT","position_side":"SHORT","available_to_open_notional":499999.99999999999999}]';
  const limited = await feed.read('BINANCE', true);
  assert.equal(limited.short.capacity, '499999.99999999999999');
  assert.match(pricePlan(limited, plan, now, null).errors.join(), /容量不足/);
  payloads.open_capacity = [{ symbol: gate, position_side: 'LONG' }];
  const market = await feed.read('BINANCE', true);
  assert.ok(market.gate.capacityError);
  assert.match(pricePlan(market, plan, now, null).errors.join(), /容量/);
  const close = { ...plan, action: 'close' as const, spreadBps: '-25' };
  account.positions = { GATE: '50000', BINANCE: '-50000', OKX: '0' };
  account.available = '-5000';
  account.openBlocked = '禁止开仓';
  account.leverage.GATE = '50';
  const p = pricePlan(market, close, now, account);
  assert.deepEqual(p.errors, []);
  assert.deepEqual([p.gateLimit, p.shortLimit, p.orderIM], ['9.99', '10.01', '0']);
  assert.deepEqual(checkHedge(market, close, now, p.next, p.shortLimit!), []);
});

test('实盘按累计仓位档位、私有杠杆、已成交后的剩余额度检查，风险档断档拒绝', async () => {
  const { account, now, feed } = source();
  const market = await feed.read('BINANCE', true);
  account.positions.GATE = '49000';
  account.positions.BINANCE = '-49000';
  market.gate.capacity = '10000';
  account.available = '930';
  const preview = () => pricePlan(market, plan, now, account, '49000');
  assert.deepEqual(preview().errors, []);
  account.available = '929.9999';
  assert.match(preview().errors.join(), /保证金不足/);
  account.available = '930';
  account.risks.BINANCE = parseTiers([shortTiers[0], tier(2, 250000, 1000000, '0.025', 1250, 10)]);
  assert.match(preview().errors.join(), /风险档位/);
  assert.throws(() => parseTiers([shortTiers[0], tier(2, 250001, 1000000, '0.025', 1250, 10)]));
  account.leverage.BINANCE = '10';
  assert.match(preview().errors.join(), /实际杠杆/);
  account.openBlocked = '已禁止';
  assert.match(preview().errors.join(), /已禁止/);
});

test('调杠杆按目标腿标记名义额取专属档，超过边界一个最小单位立即换档，超出末档不退回公开档', async () => {
  const { account, now, feed } = source();
  const market = await feed.read('BINANCE', true);
  account.positions = { GATE: '151.8', BINANCE: '-151.8', OKX: '0' };
  account.leverage.BINANCE = '5';
  account.available = '502.69';
  account.risks.BINANCE = parseTiers([tier(1, 0, 1518, '0.01', 0, 20), tier(2, 1518, 2000, '0.02', 0, 10)]);
  const check = (target = '20') => leverageCheck(market, account, 'BINANCE', target, now);
  assert.deepEqual(check(), { error: null, maxLeverage: '20', additionalIM: '0' });
  account.positionMaxLeverage = { BINANCE: '25' };
  assert.equal(check().maxLeverage, '20');
  account.positionMaxLeverage.BINANCE = '10';
  assert.equal(check().maxLeverage, '10');
  assert.match(check().error!, /上限/);
  account.positionMaxLeverage.BINANCE = null;
  assert.match(check('10').error!, /上限无效/);
  delete account.positionMaxLeverage;
  market.short.mark = '10.000000000000000000000001';
  assert.match(check().error!, /风险档位上限/);
  assert.deepEqual(check('10'), { error: null, maxLeverage: '10', additionalIM: '0' });
  market.short.mark = '14';
  assert.match(check('10').error!, /超出风险档位/);
  delete account.risks.BINANCE;
  assert.equal(check().error, null);
  account.openBlocked = '禁止开仓';
  assert.match(check().error!, /保证金率/);
});

test('降低杠杆只检查该腿新增持仓 IM，精确到可用保证金末位', async () => {
  const { account, now, feed } = source();
  const market = await feed.read('BINANCE', true);
  account.positions = { GATE: '151.8', BINANCE: '-151.8', OKX: '0' };
  account.available = '227.699999999999999999999999999999999999';
  const check = () => leverageCheck(market, account, 'BINANCE', '5', now);
  assert.match(check().error!, /可用保证金不足/);
  assert.equal(check().additionalIM, '227.7');
  account.available = '227.7';
  assert.equal(check().error, null);
  assert.match(leverageCheck(market, account, 'GATE', '5', now).error!, /可用保证金不足/);
});

test('调整杠杆只用所选合约新鲜规则和实仓标记价，空仓首档不依赖盘口与标记价', async () => {
  const { account, now, feed } = source();
  const market = await feed.read('OKX', true);
  const check = (target = '5') => leverageCheck(market, account, 'OKX', target, now);
  assert.match(leverageCheck(market, account, 'BINANCE', '5', now).error!, /切换/);
  for (const bad of ['0', '01', '2.5', '1e1', '1000']) assert.match(check(bad).error!, /整数/);
  market.short.mark = null;
  market.short.bid = null;
  account.available = '-1';
  assert.deepEqual(check(), { error: null, maxLeverage: '20', additionalIM: '0' });
  assert.match(check('21').error!, /风险档位上限/);
  account.positions = { GATE: '1', BINANCE: '0', OKX: '-1' };
  assert.match(check().error!, /标记价/);
  market.short.mark = '10';
  market.short.markAt = now - 12000;
  assert.match(check().error!, /标记价/);
  market.short.markAt = now;
  market.short.ruleAt = now - 30000;
  assert.match(check().error!, /规则/);
  market.short.ruleAt = now;
  account.at = now - 6000;
  assert.match(check().error!, /账户现场已过期/);
});

test('首腿成交后只校验对冲腿原保护价，不随新行情放宽；换场所或盘口回退均拒绝', async () => {
  const { feed, now } = source();
  const market = await feed.read('BINANCE', true);
  market.gate.error = '首腿断源';
  const check = () => checkHedge(market, plan, now, '1000', '10');
  assert.deepEqual(check(), []);
  market.short.bids = [['10', '999.99'], ['9.999', '0.01']];
  assert.match(check().join(), /原保护价/);
  market.short.venue = 'OKX';
  assert.match(check().join(), /场所/);
  market.short.at -= 6001;
  assert.match(check().join(), /过期/);
});

test('Gate 已成交，空腿 20× 变为 5× 须停；后续批次才会跨档时本批仍能对冲', async () => {
  const { account, feed, now, payloads } = source();
  let market = await feed.read('BINANCE', false);
  account.positions.GATE = '1000';
  const hedge = () => checkHedge(market, plan, now, '1000', '10', account);
  assert.deepEqual(hedge(), []);
  payloads.risk_limits = [{ symbol: gate, tiers: gateTiers }, { symbol: binance, tiers: [tier(1, 0, 250000, '0.02', 0, 5)] }];
  market = await feed.read('BINANCE', true);
  assert.match(hedge().join(), /风险档位/);
  account.risks.BINANCE = parseTiers([shortTiers[0], tier(2, 250000, 1000000, '0.025', 1250, 5)]);
  assert.deepEqual(hedge(), []);
  account.positions.BINANCE = '-24500';
  account.positions.GATE = '25500';
  assert.match(hedge().join(), /风险档位/);
  account.positions.BINANCE = '0';
  account.positions.GATE = '1000';
  account.available = '515';
  assert.deepEqual(hedge(), []);
  market.short.mark = '10.1';
  assert.match(hedge().join(), /保证金不足/);
});

test('保证金逐腿取峰值，Gate 成交后预留空腿建仓费和浮亏，预览与临发共用精确边界', async () => {
  const { account, feed, now } = source();
  const market = await feed.read('BINANCE', true);
  const input = { ...plan, qty: '1000', feeBps: '7.5', spreadBps: '-500' };
  market.short.bid = market.short.bids[0][0] = '9.8';
  account.available = '1120';
  const p = pricePlan(market, input, now, account);
  assert.equal(p.orderIM, '919.7');
  assert.equal(p.positionIM, '915');
  // Gate 415，空腿 max(504.7, 507.5 + 7.35) + 200。
  assert.equal(p.requiredMargin, '1129.85');
  assert.match(p.errors.join(), /保证金不足/);
  assert.equal(pricePlan(market, { ...input, feeBps: '0' }, now, account).requiredMargin, '1129.85');
  assert.equal(pricePlan(market, { ...input, feeBps: '10' }, now, account).requiredMargin, '1134.8');
  account.available = '1129.849999999999999999';
  assert.match(pricePlan(market, input, now, account).errors.join(), /保证金不足/);
  account.available = '1129.85';
  assert.deepEqual(pricePlan(market, input, now, account).errors, []);
  account.positions.GATE = '1000';
  account.available = '714.85';
  const hedge = () => checkHedge(market, input, now, p.next, p.shortLimit!, account);
  assert.deepEqual(hedge(), []);
  account.available = '714.849999999999999999';
  assert.match(hedge().join(), /保证金不足/);
});

test('已有空仓本批升档，按累计 MM 扣旧档实际占用计算剩余需求', async () => {
  const { account, feed, now } = source();
  const market = await feed.read('BINANCE', true);
  account.positions.GATE = '24500';
  account.positions.BINANCE = '-24500';
  account.risks.BINANCE = parseTiers([shortTiers[0], tier(2, 250000, 1000000, '0.10', 20000, 20)]);
  const input = { ...plan, qty: '25500' };
  const estimate = () => pricePlan(market, input, now, account, '24500');
  // 旧仓 MM 5083.75，升档后 MM 5691.25，另预留成交费 7.5，空腿共需 615。
  account.available = '1029.9999';
  assert.match(estimate().errors.join(), /保证金不足/);
  account.available = '1030';
  assert.equal(estimate().requiredMargin, '1030');
  assert.deepEqual(estimate().errors, []);
  account.positions.GATE = '25500';
  account.available = '614.9999';
  assert.match(checkHedge(market, input, now, '1000', '10', account).join(), /保证金不足/);
  account.available = '615';
  assert.deepEqual(checkHedge(market, input, now, '1000', '10', account), []);
});

test('部分平仓以实际剩余股数检查两腿最小量，分时进度只扣未完成部分，清仓可放行', async () => {
  const { account, feed, now } = source();
  const market = await feed.read('BINANCE', true);
  market.short.rule!.min = '3';
  account.positions.GATE = '9';
  account.positions.BINANCE = '-9';
  const close = { ...plan, action: 'close' as const, spreadBps: '-50', qty: '8', slice: '4' };
  assert.match(pricePlan(market, close, now, account).errors.join(), /部分平仓后余量/);
  const all = pricePlan(market, { ...close, qty: '9' }, now, account);
  assert.deepEqual(all.errors, []);
  assert.equal(all.requiredMargin, '0');
  assert.equal(all.next, '3');
  assert.deepEqual(pricePlan(market, { ...close, qty: '6' }, now, account).errors, []);
  account.positions.GATE = '6';
  account.positions.BINANCE = '-6';
  assert.deepEqual(pricePlan(market, { ...close, qty: '6' }, now, account, '3').errors, []);
  assert.match(pricePlan(market, close, now, account, '4').errors.join(), /部分平仓后余量/);
});
