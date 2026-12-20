// The oil page's form → intent conversion and job action rules (web/src/oil-form.ts): every intent it builds passes the
// executor's own parseIntent with the legs the form meant.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseIntent, parsePairIntent } from '../src/contracts.ts';
import { DEFAULT_FORM, describeIntent, formToIntent, hedgeVenueFor, jobActions, type OilForm } from '../web/src/dual-leg/oil-form.ts';
import { operationStatus } from '../web/src/dual-leg/oil-types.ts';

const build = (patch: Partial<OilForm>) => {
  const result = formToIntent({ ...DEFAULT_FORM, barrels: '10', ...patch });
  if ('error' in result) throw new Error(result.error);
  return result.intent;
};

test('原油下单表单：同所做多价差 = 多 BZ / 空 CL，首腿按所选合约，对冲腿市价；做空与平仓同样换算，通过执行器校验', () => {
  const long = build({});
  assert.deepEqual(long, { market: 'oil', preset: 'same-exchange', action: 'open', timeoutMs: 60_000, legs: [
    { venue: 'binance', symbol: 'CLUSDT', side: 'short', orderType: 'market', barrels: '10' },
    { venue: 'binance', symbol: 'BZUSDT', side: 'long', orderType: 'market', barrels: '10' },
  ] });
  assert.equal(describeIntent(long), '开仓 Binance 做多价差：空 CL / 多 BZ');
  const parsed = parsePairIntent(long);
  assert.deepEqual(parsed.legs.map(leg => [leg.symbol, leg.side, leg.barrels]), [['CLUSDT', 'short', '10'], ['BZUSDT', 'long', '10']]);

  const short = build({ spread: 'short', leadSymbol: 'BZUSDT', action: 'close', venue: 'bybit', leadOrderType: 'chase', timeoutSeconds: '120', slippageBps: '25' });
  assert.deepEqual(short.legs, [
    { venue: 'bybit', symbol: 'BZUSDT', side: 'short', orderType: 'chase', barrels: '10' },
    { venue: 'bybit', symbol: 'CLUSDT', side: 'long', orderType: 'market', barrels: '10' },
  ]);
  assert.deepEqual([short.action, short.timeoutMs, short.maxSlippageBps], ['close', 120_000, 25]);
  assert.equal(describeIntent(short), '平仓 Bybit 做空价差：空 BZ / 多 CL');
  assert.equal(parseIntent(short).maxSlippageBps, 25);
});

test('原油下单表单：跨所同一合约，首腿交易所与方向由表单定，对冲腿去另一个交易所反向市价，通过执行器校验', () => {
  const cross = build({ preset: 'cross-exchange', venue: 'bybit', hedgeVenue: 'binance', symbol: 'CLUSDT', leadSide: 'short', barrels: '2.5' });
  assert.deepEqual(cross, { market: 'oil', preset: 'cross-exchange', symbol: 'CLUSDT', action: 'open', timeoutMs: 60_000, legs: [
    { venue: 'bybit', side: 'short', orderType: 'market', barrels: '2.5' },
    { venue: 'binance', side: 'long', orderType: 'market', barrels: '2.5' },
  ] });
  assert.equal(describeIntent(cross), '开仓 跨所 CLUSDT：Bybit 空 CL / Binance 多 CL');
  assert.equal(parsePairIntent(cross).symbol, 'CLUSDT');
});

test('原油下单表单（OKX）：同所两腿与跨所任选两所，OKX 首腿可本地追价、不可追价策略；对冲腿须在另一所', () => {
  const same = build({ venue: 'okx', leadOrderType: 'local-chase', chaseLimit: '70.1' });
  assert.deepEqual(same.legs.map(leg => [leg.venue, leg.symbol, leg.orderType]), [['okx', 'CLUSDT', 'local-chase'], ['okx', 'BZUSDT', 'market']]);
  assert.equal((parseIntent(same) as { legs: { venue: string }[] }).legs[0]!.venue, 'okx');
  const cross = build({ preset: 'cross-exchange', venue: 'okx', hedgeVenue: 'bybit', symbol: 'BZUSDT', leadSide: 'long' });
  assert.deepEqual(cross.legs.map(leg => [leg.venue, leg.side]), [['okx', 'long'], ['bybit', 'short']]);
  assert.equal(describeIntent(cross), '开仓 跨所 BZUSDT：OKX 多 BZ / Bybit 空 BZ');
  assert.equal(parsePairIntent(cross).legs[1]!.venue, 'bybit');
  const error = (patch: Partial<OilForm>) => { const result = formToIntent({ ...DEFAULT_FORM, barrels: '10', ...patch }); return 'error' in result ? result.error : null; };
  assert.match(error({ venue: 'okx', leadOrderType: 'chase' }) ?? '', /只有 Bybit 支持；OKX 首腿/);
  assert.match(error({ preset: 'cross-exchange', venue: 'okx', hedgeVenue: 'okx' }) ?? '', /对冲腿须在另一个交易所/);
  assert.equal(hedgeVenueFor(['binance', 'bybit', 'okx'], 'okx', 'bybit'), 'bybit');
  assert.equal(hedgeVenueFor(['binance', 'bybit', 'okx'], 'bybit', 'bybit'), 'binance');
  assert.equal(hedgeVenueFor(['binance', 'okx'], 'binance', 'bybit'), 'okx');
  assert.equal(hedgeVenueFor(['okx'], 'okx', 'bybit'), null);
});

test('原油下单表单：桶数、执行时间、价格保护与 Binance 追价先在页面拒绝并说明', () => {
  const error = (patch: Partial<OilForm>) => { const result = formToIntent({ ...DEFAULT_FORM, barrels: '10', ...patch }); return 'error' in result ? result.error : null; };
  for (const barrels of ['', '0', '-1', '1e3', 'abc', '01', '1.123456789']) assert.match(error({ barrels }) ?? '', /桶数/, barrels);
  for (const timeoutSeconds of ['29', '3601', '60.5', '']) assert.match(error({ timeoutSeconds }) ?? '', /30–3600/, timeoutSeconds);
  for (const slippageBps of ['0', '1001', '2.5']) assert.match(error({ slippageBps }) ?? '', /1–1000/, slippageBps);
  assert.match(error({ leadOrderType: 'chase', venue: 'binance' }) ?? '', /只有 Bybit/);
  assert.equal(error({ slippageBps: '' }), null);
  assert.equal(error({ barrels: '0.1' }), null);
});

test('原油任务操作：运行中可停止；追价创建结果未知时给认领、确认未创建与强制释放；其余需人工处理且锁未释放时给释放合约', () => {
  const flags = { status: 'running', stopRequested: false, locked: true, strategyPending: false };
  assert.deepEqual(jobActions(flags), { stop: true, strategy: false, acknowledge: false });
  assert.deepEqual(jobActions({ ...flags, stopRequested: true }), { stop: false, strategy: false, acknowledge: false });
  assert.deepEqual(jobActions({ ...flags, status: 'accepted' }).stop, true);
  assert.deepEqual(jobActions({ ...flags, status: 'attention', strategyPending: true }), { stop: false, strategy: true, acknowledge: false });
  assert.deepEqual(jobActions({ ...flags, status: 'attention' }), { stop: false, strategy: false, acknowledge: true });
  assert.deepEqual(jobActions({ ...flags, status: 'attention', locked: false }), { stop: false, strategy: false, acknowledge: false });
  assert.deepEqual(jobActions({ ...flags, status: 'attention', locked: false, acknowledgedAt: 1_700_000_000_000 }), { stop: false, strategy: false, acknowledge: false });
  assert.deepEqual(jobActions({ ...flags, status: 'attention', locked: false, acknowledgedAt: null }), { stop: false, strategy: false, acknowledge: true });
  assert.deepEqual(jobActions({ ...flags, status: 'attention', locked: false, acknowledgedAt: 0 }), { stop: false, strategy: false, acknowledge: true });
  assert.deepEqual(jobActions({ ...flags, status: 'attention', locked: true, acknowledgedAt: 1_700_000_000_000 }), { stop: false, strategy: false, acknowledge: true });
  for (const status of ['completed', 'failed', 'stopped']) assert.deepEqual(jobActions({ ...flags, status }), { stop: false, strategy: false, acknowledge: false });
});

test('原油与海力士任务卡：按最新委托回报显示，历史挂单证据不能把本次回执显示为在挂', () => {
  const order = { kind: 'order', state: 'open', strategyStatus: null, childrenSettled: null };
  assert.equal(operationStatus(order), '挂单状态待核实');
  assert.equal(operationStatus({ ...order, venueStatus: 'new', verifiedWorking: false }), '挂单状态待核实');
  for (const verifiedWorking of [false, true]) {
    assert.equal(operationStatus({ ...order, venueStatus: 'acknowledged', verifiedWorking }), '已收到回执，挂单待核实');
  }
  for (const venueStatus of ['new', 'partially-filled'] as const) {
    assert.equal(operationStatus({ ...order, venueStatus, verifiedWorking: true }), '交易所挂单中');
  }
  assert.equal(operationStatus({ ...order, state: 'filled' }), '已成交');
  assert.equal(operationStatus({ ...order, state: 'canceled' }), '已撤销');
});

test('原油与海力士任务卡：区分策略运行、首次核对即暂停、子单待结清，以及未核对身份的回执与旧记录', () => {
  const strategy = { kind: 'strategy', state: 'open', strategyStatus: null, childrenSettled: false };
  assert.equal(operationStatus({ ...strategy, verifiedWorking: false }), '策略状态待核实');
  assert.equal(operationStatus({ ...strategy, verifiedWorking: true }), '策略状态待核实');
  assert.equal(operationStatus({ ...strategy, strategyStatus: 'working' }), '策略状态待核实');
  assert.equal(operationStatus({ ...strategy, strategyStatus: 'working', verifiedWorking: true }), '策略运行中');
  assert.equal(operationStatus({ ...strategy, strategyStatus: 'paused', verifiedWorking: false }), '策略已暂停');
  assert.equal(operationStatus({ ...strategy, strategyStatus: 'terminal', verifiedWorking: false }), '策略已结束，子单待结清');
  assert.equal(operationStatus({ ...strategy, state: 'unknown', verifiedWorking: false }), '结果未知，核对中');
});

test('原油下单表单：本地追价只给 Binance 首腿，可填追价界限；分批只用于市价与本地追价，通过执行器校验', () => {
  const chase = build({ preset: 'cross-exchange', venue: 'binance', symbol: 'CLUSDT', leadOrderType: 'local-chase', chaseLimit: ' 70.5 ', batchCount: '3', batchIntervalSeconds: '10' });
  assert.deepEqual(chase.legs[0], { venue: 'binance', side: 'long', orderType: 'local-chase', barrels: '10', limitPrice: '70.5' });
  assert.deepEqual(chase.batches, { count: 3, intervalMs: 10_000 });
  const parsed = parsePairIntent(chase);
  assert.deepEqual([parsed.legs[0].orderType, parsed.legs[0].limitPrice, parsed.batches], ['local-chase', '70.5', { count: 3, intervalMs: 10_000 }]);
  // No bound typed: the preview's price protection bound; one batch sends no batches field.
  const plain = build({ leadOrderType: 'local-chase' });
  assert.equal('limitPrice' in plain.legs[0], false);
  assert.equal('batches' in plain, false);
  assert.equal(parsePairIntent(plain).legs[0].orderType, 'local-chase');
  assert.equal('limitPrice' in build({ leadOrderType: 'market', chaseLimit: '70' }).legs[0], false, '只有本地追价带界限');
  assert.deepEqual(build({ batchCount: '2', batchIntervalSeconds: '' }).batches, { count: 2, intervalMs: 0 });

  const error = (patch: Partial<OilForm>) => { const result = formToIntent({ ...DEFAULT_FORM, barrels: '10', ...patch }); return 'error' in result ? result.error : null; };
  assert.match(error({ leadOrderType: 'local-chase', venue: 'bybit' }) ?? '', /只用于 Binance 或 OKX/);
  assert.match(error({ leadOrderType: 'local-chase', chaseLimit: '-1' }) ?? '', /追价界限/);
  for (const batchCount of ['0', '21', '1.5', '']) assert.match(error({ batchCount }) ?? '', /1–20/, batchCount);
  assert.match(error({ batchCount: '2', batchIntervalSeconds: '601' }) ?? '', /0–600/);
  assert.match(error({ venue: 'bybit', leadOrderType: 'chase', batchCount: '2' }) ?? '', /分批只用于/);
  assert.match(error({ batchCount: '3', batchIntervalSeconds: '30' }) ?? '', /短于最长执行时间/);
  assert.equal(error({ batchCount: '3', batchIntervalSeconds: '29' }), null);
});

test('原油下单表单：对冲腿本地追价（Binance、OKX）带追价时限，通过执行器校验；Bybit 对冲腿、时限越界报错；四腿对冲腿仍为市价', async () => {
  const same = build({ hedgeOrderType: 'local-chase', hedgeChaseSeconds: '15' });
  assert.deepEqual(same.legs[1], { venue: 'binance', symbol: 'BZUSDT', side: 'long', orderType: 'local-chase', chaseTimeoutMs: 15_000, barrels: '10' });
  assert.equal(parsePairIntent(same).legs[1].chaseTimeoutMs, 15_000);
  const cross = build({ preset: 'cross-exchange', venue: 'bybit', hedgeVenue: 'okx', hedgeOrderType: 'local-chase' });
  assert.deepEqual(cross.legs[1], { venue: 'okx', side: 'short', orderType: 'local-chase', chaseTimeoutMs: 10_000, barrels: '10' });
  assert.equal(parsePairIntent(cross).legs[1].orderType, 'local-chase');
  const error = (patch: Partial<OilForm>) => { const result = formToIntent({ ...DEFAULT_FORM, barrels: '10', ...patch }); return 'error' in result ? result.error : null; };
  assert.match(error({ preset: 'cross-exchange', venue: 'binance', hedgeVenue: 'bybit', hedgeOrderType: 'local-chase' }) ?? '', /只用于 Binance 或 OKX/);
  assert.match(error({ hedgeOrderType: 'local-chase', hedgeChaseSeconds: '0' }) ?? '', /1–600 秒/);
  assert.match(error({ hedgeOrderType: 'local-chase', hedgeChaseSeconds: '601' }) ?? '', /1–600 秒/);
  assert.equal(error({ hedgeOrderType: 'market', hedgeChaseSeconds: '' }), null, '市价对冲不看时限字段');
  const { fourLegFormToIntent } = await import('../web/src/dual-leg/oil-form.ts');
  const four = fourLegFormToIntent({ ...DEFAULT_FORM, barrels: '10', preset: 'four-leg', venue: 'binance', hedgeVenue: 'okx', fourSpread: 'long', hedgeOrderType: 'local-chase' });
  assert.ok('intent' in four);
  assert.deepEqual(four.intent.legs.map(leg => leg.orderType), ['market', 'market', 'market', 'market']);
});

test('对冲追价时限边界：1、600 秒经执行器校验得 1000、600000 毫秒；非整数、前导零、空串报错', () => {
  assert.equal(parsePairIntent(build({ hedgeOrderType: 'local-chase', hedgeChaseSeconds: '1' })).legs[1].chaseTimeoutMs, 1_000);
  assert.equal(parsePairIntent(build({ hedgeOrderType: 'local-chase', hedgeChaseSeconds: '600' })).legs[1].chaseTimeoutMs, 600_000);
  for (const seconds of ['1.5', '010', '', ' ']) {
    const result = formToIntent({ ...DEFAULT_FORM, barrels: '10', hedgeOrderType: 'local-chase', hedgeChaseSeconds: seconds });
    assert.ok('error' in result && /1–600 秒/.test(result.error), seconds);
  }
});

test('交易所变化后不支持的下单方式回到市价（原油页账户变化与选择交易所共用 allowedOrderTypes）', async () => {
  const { allowedOrderTypes } = await import('../web/src/dual-leg/oil-form.ts');
  const chasing = { ...DEFAULT_FORM, preset: 'cross-exchange' as const, venue: 'binance' as const, hedgeVenue: 'okx' as const, leadOrderType: 'local-chase' as const, hedgeOrderType: 'local-chase' as const };
  assert.deepEqual(allowedOrderTypes(chasing), chasing, '支持的组合原样保留');
  const moved = allowedOrderTypes({ ...chasing, hedgeVenue: 'bybit' });
  assert.deepEqual([moved.leadOrderType, moved.hedgeOrderType], ['local-chase', 'market']);
  const same = allowedOrderTypes({ ...chasing, preset: 'same-exchange', venue: 'bybit' });
  assert.deepEqual([same.leadOrderType, same.hedgeOrderType], ['market', 'market'], '同所时对冲腿在首腿交易所');
  assert.equal(allowedOrderTypes({ ...chasing, preset: 'same-exchange', hedgeVenue: 'bybit' }).hedgeOrderType, 'local-chase', '同所不看 hedgeVenue');
});

test('海力士下单表单：对冲腿本地追价通过执行器校验；Bybit 对冲腿报错；四腿对冲腿仍为市价', async () => {
  const { DEFAULT_HYNIX_FORM, hynixFormToIntent, hynixFourLegFormToIntent, draftHynixFourLegs } = await import('../web/src/dual-leg/hynix-form.ts');
  const base = { ...DEFAULT_HYNIX_FORM, notional: '200', hedgeOrderType: 'local-chase' as const, hedgeChaseSeconds: '20' };
  const same = hynixFormToIntent(base);
  assert.ok('intent' in same, 'error' in same ? same.error : '');
  assert.deepEqual(same.intent.legs[1], { venue: 'binance', symbol: 'SKHYNIXUSDT', side: 'long', orderType: 'local-chase', chaseTimeoutMs: 20_000, notional: '200' });
  const parsed = parsePairIntent(same.intent);
  assert.deepEqual([parsed.market, parsed.legs[1].orderType, parsed.legs[1].chaseTimeoutMs], ['hynix', 'local-chase', 20_000]);
  const bybit = hynixFormToIntent({ ...base, preset: 'cross-exchange', venue: 'binance', hedgeVenue: 'bybit' });
  assert.ok('error' in bybit && /只用于 Binance 或 OKX/.test(bybit.error));
  const four = hynixFourLegFormToIntent({ ...base, preset: 'four-leg', venue: 'binance', hedgeVenue: 'okx', fourPremium: 'short' });
  assert.ok('intent' in four, 'error' in four ? four.error : '');
  assert.deepEqual(four.intent.legs.map(leg => leg.orderType), ['market', 'market', 'market', 'market']);
  assert.deepEqual(draftHynixFourLegs({ ...base, preset: 'four-leg', hedgeVenue: 'okx' }, 'short').map(leg => leg.orderType), ['market', 'market', 'market', 'market']);
});

test('Variational 表单边界：两腿与海力士四腿拒绝 Variational；原油四腿只给 Variational 市价且切换自动归位', async () => {
  const { allowedOrderTypes, DEFAULT_FORM, formToIntent, fourLegFormToIntent, LEAD_TYPES, HEDGE_TYPES } = await import('../web/src/dual-leg/oil-form.ts');
  const { DEFAULT_HYNIX_FORM, hynixFormToIntent, hynixFourLegFormToIntent } = await import('../web/src/dual-leg/hynix-form.ts');
  assert.deepEqual(LEAD_TYPES.variational, [['market', '市价']]);
  assert.deepEqual(HEDGE_TYPES.variational, [['market', '市价']]);

  const twoSame = formToIntent({ ...DEFAULT_FORM, venue: 'variational', barrels: '5' });
  assert.ok('error' in twoSame && /原油四腿组合/.test(twoSame.error));
  const twoCross = formToIntent({ ...DEFAULT_FORM, preset: 'cross-exchange', venue: 'binance', hedgeVenue: 'variational', barrels: '5' });
  assert.ok('error' in twoCross && /原油四腿组合/.test(twoCross.error));

  const hynixFour = hynixFourLegFormToIntent({ ...DEFAULT_HYNIX_FORM, preset: 'four-leg', venue: 'binance', hedgeVenue: 'variational', fourPremium: 'short', notional: '200' });
  assert.ok('error' in hynixFour && /原油四腿组合/.test(hynixFour.error));
  const hynixTwo = hynixFormToIntent({ ...DEFAULT_HYNIX_FORM, venue: 'variational', notional: '200' });
  assert.ok('error' in hynixTwo && /原油四腿组合/.test(hynixTwo.error));

  const varNonMarket = fourLegFormToIntent({ ...DEFAULT_FORM, preset: 'four-leg', venue: 'binance', hedgeVenue: 'variational', peerLeadOrderType: 'chase', fourSpread: 'long', barrels: '5' });
  assert.ok('error' in varNonMarket && /Variational 只支持市价/.test(varNonMarket.error));
  const reset = allowedOrderTypes({ ...DEFAULT_FORM, preset: 'four-leg', venue: 'variational', hedgeVenue: 'bybit', leadOrderType: 'local-chase', peerLeadOrderType: 'chase', hedgeOrderType: 'local-chase' });
  assert.deepEqual([reset.leadOrderType, reset.peerLeadOrderType, reset.hedgeOrderType], ['market', 'chase', 'market']);
});
