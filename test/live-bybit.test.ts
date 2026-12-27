// Real Bybit connector against a stand-in fetch: request shapes, signatures, the not-sent / rejected / uncertain /
// read-failed split, the single timestamp retry, pagination and the native chase lifecycle as observed on a real account
// (docs/unified-platform-phase0-inventory.md item 47). No network is used.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBybitConnector } from '../src/live/bybit.ts';
import { isBybitWriteRefusal } from '../src/live/values.ts';
import { VenueError, parseOrderReport, parseStrategyReport } from '../src/connector.ts';
import { ContractError, parseAccountSnapshot, parseInstrument, parseQuote } from '../src/contracts.ts';
import { createExecutor } from '../src/executor.ts';
import { createHarness } from './harness.ts';

import { KEY, STRATEGY_A, json, ok, fail, binding, order, chase, kind, signal, send, instrumentRow, strategyRow, childRow, FakeBybit, SECRET, NOW, type Row, type Call } from './live-fake-bybit.ts';

function setup(options: { timeoutMs?: number } = {}) {
  const venue = new FakeBybit();
  const connector = createBybitConnector({ credentials: () => ({ apiKey: KEY, apiSecret: SECRET }), fetchImpl: venue.fetch, now: () => venue.clock, ...options });
  return { venue, connector };
}

for (const body of [null]) {
  test(`原号证据 Bybit：损坏或矛盾的查单结果不能算查无 ${JSON.stringify(body)}`, async () => {
    const { venue, connector } = setup();
    venue.script('GET /v5/order/realtime', () => ok({ category: 'linear', list: [body] }));
    await assert.rejects(connector.query(binding(), order(), { signal: signal() }), kind('read-failed'));
  });
}

test('Bybit 连接器：合约规则与盘口按 V5 字段解析，规则 60 秒内复用；不可交易或规则缺字段时读取失败', async () => {
  const { venue, connector } = setup();
  const instrument = parseInstrument(await connector.instrument('CLUSDT', { signal: signal() }), 'bybit', 'CLUSDT');
  assert.deepEqual([instrument.tickSize, instrument.quantityStep, instrument.minQuantity, instrument.maxMarketQuantity, instrument.minNotional], ['0.01', '0.1', '0.1', '500', '5']);
  assert.match(instrument.catalogVersion, /^by-[0-9a-f]{16}$/);
  await connector.instrument('CLUSDT', { signal: signal() });
  assert.equal(venue.count('GET /v5/market/instruments-info'), 1);
  const quote = parseQuote(await connector.quote('CLUSDT', { signal: signal() }), 'bybit', 'CLUSDT');
  assert.deepEqual([quote.bid, quote.ask, quote.sourceTime, quote.receivedAt], ['70.1', '70.12', NOW - 250, NOW]);
  const lot = instrumentRow().lotSizeFilter as Row;
  for (const broken of [instrumentRow({ status: 'Settling' }), instrumentRow({ contractType: 'LinearFutures' }), instrumentRow({ unifiedMarginTrade: false }), instrumentRow({ lotSizeFilter: { ...lot, maxMktOrderQty: undefined } })]) {
    const fresh = setup();
    fresh.venue.instruments = [broken];
    await assert.rejects(fresh.connector.instrument('CLUSDT', { signal: signal() }), kind('read-failed'));
  }
  await assert.rejects(connector.instrument('BTCUSDT', { signal: signal() }), kind('read-failed'));
});

test('Bybit 连接器：账户快照先读委托与追价策略、后读持仓；追价挂单与运行中策略都算外部委托；用户编号保留全部位数', async () => {
  const { venue, connector } = setup();
  venue.orders.push(
    { orderId: 'own-1', orderLinkId: 'pa1-own', symbol: 'CLUSDT', orderStatus: 'New' },
    { orderId: 'chase-child', orderLinkId: '', symbol: 'CLUSDT', orderStatus: 'New', createType: 'CreateByChaseOrder' },
    { orderId: 'done-1', orderLinkId: 'pa1-done', symbol: 'CLUSDT', orderStatus: 'Filled' },
  );
  // A strategy created elsewhere without a maximum chase price still counts and does not break the snapshot.
  venue.strategies.push(strategyRow(), strategyRow({ strategyId: 'paused-1', status: 5, maxChasePrice: undefined }), strategyRow({ strategyId: 'ended-1', status: 3 }));
  venue.positions = [{ symbol: 'CLUSDT', positionIdx: 0, side: 'Buy', size: '3' }];
  const snapshot = parseAccountSnapshot(await connector.account(binding(), ['CLUSDT'], { signal: signal() }), 'bybit');
  assert.equal(snapshot.accountId, '9007199254740993');
  assert.deepEqual(snapshot.positionModes, { CLUSDT: 'one-way' });
  assert.deepEqual(snapshot.positions, [{ symbol: 'CLUSDT', side: 'long', quantity: '3' }]);
  assert.deepEqual(snapshot.openOrders.map(item => [item.clientOrderId, item.remoteId]), [['pa1-own', 'own-1'], [null, 'chase-child'], [null, `chase-${STRATEGY_A}`], [null, 'chase-paused-1']]);
  const paths = venue.calls.map(call => `${call.path}${call.params.get('status') ? `:${call.params.get('status')}` : ''}`);
  assert.deepEqual(paths.slice(1), ['/v5/order/realtime', '/v5/strategy/list:2', '/v5/strategy/list:4', '/v5/strategy/list:5', '/v5/strategy/list:6', '/v5/position/list']);
  assert.equal(venue.last('GET /v5/order/realtime').params.get('openOnly'), '0');

  // Hedge mode: both position rows, sides fixed by the index; an incomplete set is a read failure.
  venue.mode = 'hedge';
  venue.positions = [{ symbol: 'CLUSDT', positionIdx: 1, side: 'Buy', size: '1' }, { symbol: 'CLUSDT', positionIdx: 2, side: 'Sell', size: '2' }];
  const hedge = parseAccountSnapshot(await connector.account(binding(), ['CLUSDT'], { signal: signal() }), 'bybit');
  assert.deepEqual(hedge.positionModes, { CLUSDT: 'hedge' });
  assert.deepEqual(hedge.positions.map(item => [item.side, item.quantity]), [['long', '1'], ['short', '2']]);
  assert.equal(venue.count('GET /v5/user/query-api'), 1, '用户编号 60 秒内复用');
  for (const broken of [[{ symbol: 'CLUSDT', positionIdx: 1, side: 'Buy', size: '1' }], [{ symbol: 'CLUSDT', positionIdx: 0, side: '', size: '0' }, { symbol: 'CLUSDT', positionIdx: 1, side: '', size: '0' }], [{ symbol: 'CLUSDT', positionIdx: 1, side: 'Sell', size: '1' }, { symbol: 'CLUSDT', positionIdx: 2, side: '', size: '0' }]]) {
    venue.positions = broken;
    await assert.rejects(connector.account(binding(), ['CLUSDT'], { signal: signal() }), kind('read-failed'));
  }
  await assert.rejects(connector.account(binding({ environment: 'simulated' }), ['CLUSDT'], { signal: signal() }), kind('read-failed'));
  await assert.rejects(connector.account(binding(), ['ANTUSDT'], { signal: signal() }), kind('read-failed'));
});

test('Bybit 连接器：下单参数按持仓模式带 positionIdx；回执后读一次委托取首个状态，读不到时按已受理未成交报告', async () => {
  const { venue, connector } = setup();
  let guard = 0;
  const filled = parseOrderReport(await connector.place(binding(), order(), send(() => { guard++; })), order());
  assert.equal(guard, 1);
  assert.deepEqual(venue.last('POST /v5/order/create').body, { category: 'linear', symbol: 'CLUSDT', side: 'Buy', orderType: 'Limit', qty: '2', price: '70.5', timeInForce: 'IOC', positionIdx: 0, reduceOnly: false, orderLinkId: order().clientOrderId });
  assert.deepEqual([filled.status, filled.terminal, filled.filledQuantity, filled.averagePrice, filled.remoteId], ['canceled', true, '1', '70.11', '0000-1']);
  const market = order({ clientOrderId: 'pa1-market', type: 'market', limitPrice: null, side: 'sell', positionSide: 'long', reduceOnly: true });
  const sold = parseOrderReport(await connector.place(binding(), market, send()), market);
  assert.deepEqual(venue.last('POST /v5/order/create').body, { category: 'linear', symbol: 'CLUSDT', side: 'Sell', orderType: 'Market', qty: '2', positionIdx: 0, reduceOnly: true, orderLinkId: 'pa1-market' });
  assert.deepEqual([sold.status, sold.filledQuantity], ['filled', '2']);

  // Both an unreadable order and a Created row preserve the receipt until the venue reports New.
  venue.script('GET /v5/order/realtime', () => fail(10016, 'server error', 500));
  const pending = order({ clientOrderId: 'pa1-acked', timeInForce: 'gtc' });
  const acked = parseOrderReport(await connector.place(binding(), pending, send()), pending);
  assert.deepEqual([acked.status, acked.terminal, acked.filledQuantity, acked.remoteId], ['acknowledged', false, '0', '0000-3']);
  const row = venue.orders.at(-1)!;
  Object.assign(row, { orderStatus: 'Created', cumExecQty: '0', avgPrice: '' });
  const created = parseOrderReport(await connector.query(binding(), pending, { signal: signal() }), pending);
  assert.deepEqual([created.status, created.remoteId, created.filledQuantity], ['acknowledged', acked.remoteId, '0']);
  row.orderStatus = 'New';
  const working = parseOrderReport(await connector.query(binding(), pending, { signal: signal() }), pending);
  assert.deepEqual([working.status, working.remoteId, working.filledQuantity], ['new', acked.remoteId, '0']);
  // A follow-up read that finds this client id with another venue id, or a row that does not match, is not a fallback.
  const echo = (change: Row) => (call: Call) => ok({ category: 'linear', list: venue.orders.filter(row => row.orderId === call.params.get('orderId')).map(row => ({ ...row, ...change })), nextPageCursor: '' });
  venue.script('GET /v5/order/realtime', echo({ orderId: 'someone-else' }));
  await assert.rejects(connector.place(binding(), order({ clientOrderId: 'pa1-other-id' }), send()), kind('uncertain'));
  venue.script('GET /v5/order/realtime', echo({ positionIdx: 2 }));
  await assert.rejects(connector.place(binding(), order({ clientOrderId: 'pa1-mismatch' }), send()), kind('uncertain'));
  // An acknowledgement for another client id is not this order.
  venue.script('POST /v5/order/create', () => ok({ orderId: 'x', orderLinkId: 'someone-else' }));
  await assert.rejects(connector.place(binding(), order({ clientOrderId: 'pa1-other' }), send()), kind('uncertain'));

  // Hedge mode: positionIdx follows the position side; reduceOnly must agree with it before anything is sent.
  const hedge = setup();
  hedge.venue.mode = 'hedge';
  await assert.rejects(hedge.connector.place(binding(), order(), { ...send(), positionMode: 'one-way' }), kind('not-sent'));
  assert.equal(hedge.venue.count('POST /v5/order/create'), 0);
  await hedge.connector.place(binding(), order({ side: 'sell', positionSide: 'short' }), send());
  assert.equal(hedge.venue.last('POST /v5/order/create').body!.positionIdx, 2);
  await assert.rejects(hedge.connector.place(binding(), order({ clientOrderId: 'pa1-bad', side: 'sell', positionSide: 'long', reduceOnly: false }), send()), kind('not-sent'));
  // One-way: the position side must follow from side and reduceOnly.
  await assert.rejects(connector.place(binding(), order({ clientOrderId: 'pa1-bad', side: 'buy', positionSide: 'short' }), send()), kind('not-sent'));
  assert.equal(hedge.venue.count('POST /v5/order/create'), 1);
  assert.equal(venue.count('POST /v5/order/create'), 6);
});

test('Bybit 连接器：只有明确拒绝码才算已拒绝；5xx、未知码、超时与发出后中止都算结果未知；发送前拒绝算未发送', async () => {
  const cases: [Response, string, 'price_moved'?][] = [
    [fail(110003, 'Order price exceeds the allowable range'), 'rejected', 'price_moved'],
    [fail(110003, 'Order price exceeds the allowable range', 503), 'uncertain'],
    [json({ retCode: 110003, result: { orderLinkId: order().clientOrderId, orderId: '' } }), 'rejected', 'price_moved'],
    [json({ retCode: 110003, result: { orderLinkId: 'other' } }), 'uncertain'],
    [json({ retCode: 110003, result: { orderId: '123' } }), 'uncertain'],
    [json({ retCode: 110003, result: { cumExecQty: '1' } }), 'uncertain'],
    [json({ retCode: 110003, retMsg: { orderId: '123', cumExecQty: '1' }, result: {} }), 'uncertain'],
    [json({ retCode: 110003, time: [{ orderId: '123' }] }), 'uncertain'],
    [fail(110007, 'ab not enough for new order'), 'rejected'],
    [fail(10001, 'params error'), 'rejected'],
    [fail(10006, 'Too many visits!'), 'uncertain'],
    [fail(10006, 'Too many visits!', 429), 'uncertain'],
    [fail(10028, 'System busy'), 'uncertain'],
    [fail(110007, 'gateway 403', 403), 'uncertain'],
    [fail(110007, 'gateway 408', 408), 'uncertain'],
    [fail(110007, 'gateway 418', 418), 'uncertain'],
    [fail(10002, 'timestamp on 429 must not retry', 429), 'uncertain'],
    [fail(110072, 'OrderLinkedID is duplicate'), 'uncertain'],
    [fail(10016, 'server error', 500), 'uncertain'],
    [json({ retMsg: 'no code' }), 'uncertain'],
    [json({ retCode: 0, retMsg: 'OK', result: [] }), 'uncertain'],
  ];
  for (const [reply, expected, reasonCode] of cases) {
    const { venue, connector } = setup();
    venue.script('POST /v5/order/create', () => reply.clone());
    await assert.rejects(connector.place(binding(), order(), send()),
      (error: unknown) => error instanceof VenueError && error.kind === expected && error.reasonCode === reasonCode, expected);
    assert.equal(venue.count('POST /v5/order/create'), 1, '绝不自动重发');
    const read = setup();
    read.venue.script('GET /v5/order/realtime', () => reply.clone());
    await assert.rejects(read.connector.query(binding(), order(), { signal: signal() }),
      (error: unknown) => error instanceof VenueError && error.kind === 'read-failed' && error.reasonCode === undefined);
  }
  const guarded = setup();
  await assert.rejects(guarded.connector.place(binding(), order(), send(() => { throw new Error('租约已丢失'); })), kind('not-sent'));
  assert.equal(guarded.venue.count('POST /v5/order/create'), 0);
  // No post-only here: sent as GTC it could take liquidity.
  await assert.rejects(guarded.connector.place(binding(), order({ timeInForce: 'gtx' }), send()), kind('not-sent'));
  assert.equal(guarded.venue.count('POST /v5/order/create'), 0);
  const sentBefore = guarded.venue.calls.length;
  for (const apiKey of ['bad key', 'line\nbreak', '']) {
    const odd = createBybitConnector({ credentials: () => ({ apiKey, apiSecret: SECRET }), fetchImpl: guarded.venue.fetch, now: () => NOW });
    await assert.rejects(odd.place(binding(), order(), send()), kind('not-sent'));
    await assert.rejects(odd.account(binding(), ['CLUSDT'], { signal: signal() }), kind('read-failed'));
  }
  assert.equal(guarded.venue.calls.length, sentBefore);
  const noKey = createBybitConnector({ credentials: () => { throw new Error('未配置'); }, fetchImpl: setup().venue.fetch, now: () => NOW });
  await assert.rejects(noKey.place(binding(), order(), send()), kind('not-sent'));
  const slow = setup({ timeoutMs: 100 });
  await slow.connector.account(binding(), ['CLUSDT'], { signal: signal() });
  slow.venue.script('POST /v5/order/create', () => new Promise<Response>(() => undefined));
  await assert.rejects(slow.connector.place(binding(), order(), send()), kind('uncertain'));
  const aborted = setup();
  await aborted.connector.account(binding(), ['CLUSDT'], { signal: signal() });
  const controller = new AbortController();
  aborted.venue.script('POST /v5/order/create', () => { controller.abort(); return new Promise<Response>(() => undefined); });
  await assert.rejects(aborted.connector.place(binding(), order(), { signal: controller.signal, beforeSend: () => undefined }), kind('uncertain'));
});

test('Bybit 连接器：时间戳被拒（10002）后同步时钟重发一次；再被拒、同步失败或守卫拒绝重发都算已拒绝', async () => {
  const { venue, connector } = setup();
  await connector.account(binding(), ['CLUSDT'], { signal: signal() });
  venue.serverSkew = 20_000;
  let guard = 0;
  await connector.place(binding(), order(), send(() => { guard++; }));
  assert.deepEqual([venue.count('POST /v5/order/create'), guard, venue.count('GET /v5/market/time')], [2, 2, 1]);
  const first = venue.calls.filter(call => call.path === '/v5/order/create');
  assert.deepEqual(first[0].body, first[1].body, '重发同一请求体');
  // A read after the sync is signed with the corrected clock.
  await connector.account(binding(), ['CLUSDT'], { signal: signal() });
  assert.equal(venue.count('GET /v5/market/time'), 1);

  const refuse = () => fail(10002, 'timestamp');
  const twice = setup();
  await twice.connector.account(binding(), ['CLUSDT'], { signal: signal() });
  twice.venue.script('POST /v5/order/create', refuse, refuse);
  await assert.rejects(twice.connector.place(binding(), order(), send()), kind('rejected'));
  const noClock = setup();
  await noClock.connector.account(binding(), ['CLUSDT'], { signal: signal() });
  noClock.venue.script('POST /v5/order/create', refuse);
  noClock.venue.script('GET /v5/market/time', () => fail(10016, 'x', 500));
  await assert.rejects(noClock.connector.place(binding(), order(), send()), kind('rejected'));
  const guarded = setup();
  await guarded.connector.account(binding(), ['CLUSDT'], { signal: signal() });
  guarded.venue.script('POST /v5/order/create', refuse);
  let calls = 0;
  await assert.rejects(guarded.connector.place(binding(), order(), send(() => { if (++calls > 1) throw new Error('租约已丢失'); })), kind('rejected'));
  assert.equal(guarded.venue.count('POST /v5/order/create'), 1);
});

test('Bybit 零成交 IOC 区分未撮合、人工撤单与系统风控', async () => {
  const { venue, connector } = setup(), request = order();
  await connector.place(binding(), request, send());
  const row = venue.orders[0];
  for (const [cancelType, rejectReason, reasonCode] of [
    ['UNKNOWN', 'EC_NoImmediateQtyToFill', undefined], ['UNKNOWN', 'EC_BySelfMatch', 'non_ioc'],
    ['CancelByUser', 'EC_NoError', 'non_ioc'], ['CancelByReduceOnly', 'EC_NoError', 'non_ioc'],
  ] as const) {
    Object.assign(row, { orderStatus: 'Cancelled', cumExecQty: '0', avgPrice: '', cancelType, rejectReason });
    const report = parseOrderReport(await connector.query(binding(), request, { signal: signal() }), request);
    assert.deepEqual([report.status, report.reasonCode], ['canceled', reasonCode], cancelType);
  }
});

test('Bybit 连接器：查单先查实时再查历史，查无返回 null，多笔同号读取失败；撤单回执后读委托，读不到时结果未知', async () => {
  const { venue, connector } = setup();
  assert.equal(await connector.query(binding(), order(), { signal: signal() }), null);
  assert.deepEqual([venue.count('GET /v5/order/realtime'), venue.count('GET /v5/order/history')], [1, 1]);
  const resting = order({ timeInForce: 'gtc' });
  await connector.place(binding(), resting, send());
  Object.assign(venue.orders[0], { orderStatus: 'New', cumExecQty: '0', avgPrice: '' });
  const open = parseOrderReport(await connector.query(binding(), resting, { signal: signal() }), resting);
  assert.deepEqual([open.status, open.terminal, open.averagePrice], ['new', false, null]);
  const canceled = parseOrderReport(await connector.cancel(binding(), resting, send()), resting);
  assert.deepEqual([canceled.status, canceled.terminal], ['canceled', true]);
  assert.deepEqual(venue.last('POST /v5/order/cancel').body, { category: 'linear', symbol: 'CLUSDT', orderLinkId: resting.clientOrderId });
  // Moved to history.
  venue.history.push(venue.orders.pop()!);
  assert.equal(parseOrderReport(await connector.query(binding(), resting, { signal: signal() }), resting).status, 'canceled');
  for (const other of [order({ timeInForce: 'gtc', limitPrice: '70.6' }), order({ timeInForce: 'ioc' }), order({ timeInForce: 'gtc', quantity: '3' }), order({ timeInForce: 'gtc', reduceOnly: true })]) {
    await assert.rejects(connector.query(binding(), other, { signal: signal() }), kind('read-failed'));
  }
  venue.history[0].positionIdx = 2;
  await assert.rejects(connector.query(binding(), resting, { signal: signal() }), kind('read-failed'));
  venue.history[0].positionIdx = 0;
  venue.history.push({ ...venue.history[0], orderId: 'dup' });
  await assert.rejects(connector.query(binding(), resting, { signal: signal() }), kind('read-failed'));
  // Cancel acknowledged but the order cannot be read: the outcome stays open.
  const lost = setup();
  lost.venue.script('POST /v5/order/cancel', call => ok({ orderId: 'x', orderLinkId: call.body!.orderLinkId }));
  await assert.rejects(lost.connector.cancel(binding(), resting, send()), kind('uncertain'));
  // 110001 (not found or too late) is not a proof either way.
  await assert.rejects(lost.connector.cancel(binding(), resting, send()), kind('uncertain'));
});

test('Bybit 连接器：分页按游标读完；重复游标、满页无游标、超过页数都算读取失败；短页无游标视为读完', async () => {
  const page = (list: Row[], cursor?: string) => () => ok({ category: 'linear', list, ...(cursor === undefined ? {} : { nextPageCursor: cursor }) });
  const row = (id: number): Row => ({ orderId: `o-${id}`, orderLinkId: `ext-${id}`, symbol: 'CLUSDT', orderStatus: 'New' });
  const full = Array.from({ length: 50 }, (_item, i) => row(i));
  const { venue, connector } = setup();
  venue.script('GET /v5/order/realtime', page(full, 'c1'), page([row(50)], ''));
  const snapshot = await connector.account(binding(), ['CLUSDT'], { signal: signal() });
  assert.equal(snapshot.openOrders.length, 51);
  assert.equal(venue.calls.filter(call => call.path === '/v5/order/realtime')[1].params.get('cursor'), 'c1');
  for (const replies of [[page(full, 'c1'), page([row(60)], 'c1')], [page(full)], [page([row(1)], 7 as unknown as string)]]) {
    const broken = setup();
    broken.venue.script('GET /v5/order/realtime', ...replies);
    await assert.rejects(broken.connector.account(binding(), ['CLUSDT'], { signal: signal() }), kind('read-failed'));
  }
  const short = setup();
  short.venue.script('GET /v5/order/realtime', page([row(1)]));
  assert.equal((await short.connector.account(binding(), ['CLUSDT'], { signal: signal() })).openOrders.length, 1);
});

test('Bybit 连接器：原生追价按真实账户的形状走完一生：挂单时子单为空、子单先于策略结束出现且类型为 UNKNOWN、结束且合计一致才结清', async () => {
  const { venue, connector } = setup();
  let guard = 0;
  const ack = await connector.placeChase(binding(), chase(), send(() => { guard++; }));
  assert.deepEqual([ack, guard], [{ strategyId: STRATEGY_A }, 1]);
  assert.deepEqual(venue.last('POST /v5/strategy/create').body, { category: 'UTA_USDT', symbol: 'CLUSDT', side: 'Buy', size: '2', strategyType: 'chaseOrder', positionIdx: 0, reduceOnly: false, chasePercentE4: 0, maxChasePrice: '71' });
  const identity = { strategyId: STRATEGY_A, symbol: 'CLUSDT', side: 'buy' as const, positionSide: 'long' as const, reduceOnly: false, quantity: '2', maxChasePrice: '71' };

  // Resting: the child list is empty; the resting order shows only in realtime.
  const resting = parseStrategyReport(await connector.queryStrategy(binding(), STRATEGY_A, { signal: signal() }), identity);
  assert.deepEqual([resting.status, resting.filledQuantity, resting.averagePrice, resting.childrenSettled, resting.createdAt], ['working', '0', null, false, NOW]);
  assert.equal(venue.count('GET /v5/strategy/list'), 1, '本进程创建的策略只查它的合约');
  assert.equal(venue.last('GET /v5/strategy/order-list').params.get('strategyId'), STRATEGY_A);
  // Filled child appears about 6 s before the strategy record ends.
  venue.children.push(childRow());
  const lagging = parseStrategyReport(await connector.queryStrategy(binding(), STRATEGY_A, { signal: signal() }), identity);
  assert.deepEqual([lagging.status, lagging.filledQuantity, lagging.childrenSettled], ['working', '0', false]);
  Object.assign(venue.strategies[0], { status: 3, executedSize: '2', executedAvgPrice: '70.12', chaseOrderPrice: '' });
  const done = parseStrategyReport(await connector.queryStrategy(binding(), STRATEGY_A, { signal: signal() }), identity);
  assert.deepEqual([done.status, done.filledQuantity, done.averagePrice, done.childrenSettled], ['terminal', '2', '70.12', true]);
  // The reverse order (strategy ended, child not yet listed) waits instead of failing.
  venue.children = [];
  assert.equal((await connector.queryStrategy(binding(), STRATEGY_A, { signal: signal() }))!.childrenSettled, false);
  // An ended strategy with nothing filled and no children is settled.
  Object.assign(venue.strategies[0], { executedSize: '0', executedAvgPrice: '' });
  assert.equal((await connector.queryStrategy(binding(), STRATEGY_A, { signal: signal() }))!.childrenSettled, true);
  // Status 4 is still ending: not settled even with nothing filled and no children.
  venue.strategies[0].status = 4;
  assert.equal((await connector.queryStrategy(binding(), STRATEGY_A, { signal: signal() }))!.childrenSettled, false);
  venue.strategies[0].status = 3;
  // The resting order is listed only in realtime and may linger after the strategy ends; one on the other side does not count.
  venue.orders.push({ orderId: 'rest-1', orderLinkId: '', symbol: 'CLUSDT', side: 'Buy', orderStatus: 'New', createType: 'CreateByChaseOrder' });
  assert.equal((await connector.queryStrategy(binding(), STRATEGY_A, { signal: signal() }))!.childrenSettled, false);
  venue.orders[0].side = 'Sell';
  assert.equal((await connector.queryStrategy(binding(), STRATEGY_A, { signal: signal() }))!.childrenSettled, true);
  venue.orders[0].side = 'Buy';
  venue.orders[0].orderStatus = 'Cancelled';
  assert.equal((await connector.queryStrategy(binding(), STRATEGY_A, { signal: signal() }))!.childrenSettled, true);
  venue.orders = [];
  // A child still open, or a child that disagrees with the strategy, is not settled or is unreadable.
  venue.children = [childRow({ status: '2', executedSize: '0' })];
  assert.equal((await connector.queryStrategy(binding(), STRATEGY_A, { signal: signal() }))!.childrenSettled, false);
  for (const broken of [childRow({ side: 'Sell' }), childRow({ positionIdx: 2 }), childRow({ orderType: 1 }), childRow({ status: '5', executedSize: '1' }), childRow({ executedSize: '3', size: '3' })]) {
    venue.children = [broken];
    await assert.rejects(connector.queryStrategy(binding(), STRATEGY_A, { signal: signal() }), kind('read-failed'));
  }
  venue.children = [];

  // A same-side duplicate is a definite refusal; stopping an ended strategy (60062) is not a proof.
  venue.strategies[0].status = 2;
  await assert.rejects(connector.placeChase(binding(), chase(), send()), kind('rejected'));
  assert.deepEqual(await connector.stopStrategy(binding(), STRATEGY_A, send()), { strategyId: STRATEGY_A });
  assert.deepEqual(venue.last('POST /v5/strategy/stop').body, { strategyId: STRATEGY_A });
  await assert.rejects(connector.stopStrategy(binding(), STRATEGY_A, send()), kind('uncertain'));
  venue.script('POST /v5/strategy/stop', () => ok({ strategyId: 'other' }));
  await assert.rejects(connector.stopStrategy(binding(), STRATEGY_A, send()), kind('uncertain'));

  // A strategy id this process did not create is searched on every execution symbol; an unknown id answers an empty list.
  const fresh = setup();
  fresh.venue.strategies.push(strategyRow({ symbol: 'BZUSDT' }));
  assert.equal((await fresh.connector.queryStrategy(binding(), STRATEGY_A, { signal: signal() }))!.symbol, 'BZUSDT');
  assert.deepEqual(fresh.venue.calls.filter(call => call.path === '/v5/strategy/list').map(call => call.params.get('symbol')), ['CLUSDT', 'BZUSDT']);
  assert.equal(await fresh.connector.queryStrategy(binding(), 'aaaaaaaa-0000-4000-8000-000000000000', { signal: signal() }), null);
  // The caller's contract limits the search to it (the executor always passes the leg's), so an oil reconcile never reads the hynix contracts.
  const hinted = setup();
  hinted.venue.strategies.push(strategyRow({ symbol: 'BZUSDT' }));
  assert.equal(await hinted.connector.queryStrategy(binding(), STRATEGY_A, { signal: signal(), symbol: 'CLUSDT' }), null);
  assert.equal((await hinted.connector.queryStrategy(binding(), STRATEGY_A, { signal: signal(), symbol: 'BZUSDT' }))!.symbol, 'BZUSDT');
  assert.deepEqual(hinted.venue.calls.filter(call => call.path === '/v5/strategy/list').map(call => call.params.get('symbol')), ['CLUSDT', 'BZUSDT']);
  await assert.rejects(hinted.connector.queryStrategy(binding(), STRATEGY_A, { signal: signal(), symbol: 'ETHUSDT' }), kind('read-failed'));
  // A strategy created here is read on its own symbol only.
  fresh.venue.strategies = [];
  await fresh.connector.placeChase(binding(), chase({ symbol: 'BZUSDT' }), send());
  const before = fresh.venue.count('GET /v5/strategy/list');
  assert.equal((await fresh.connector.queryStrategy(binding(), STRATEGY_A, { signal: signal() }))!.symbol, 'BZUSDT');
  assert.deepEqual(fresh.venue.calls.filter(call => call.path === '/v5/strategy/list').slice(before).map(call => call.params.get('symbol')), ['BZUSDT']);
  // A sell that closes a long is reported on the long side (the record has no positionIdx).
  fresh.venue.strategies[0] = strategyRow({ symbol: 'BZUSDT', side: 'Sell', reduceOnly: true });
  assert.equal((await fresh.connector.queryStrategy(binding(), STRATEGY_A, { signal: signal() }))!.positionSide, 'long');
  // Hedge mode: positionIdx follows the position side; a create answer of another shape is uncertain.
  const hedge = setup();
  hedge.venue.mode = 'hedge';
  await hedge.connector.placeChase(binding(), chase({ side: 'sell', positionSide: 'short' }), send());
  assert.equal(hedge.venue.last('POST /v5/strategy/create').body!.positionIdx, 2);
  hedge.venue.script('POST /v5/strategy/create', () => ok({ strategyId: STRATEGY_A, result: 'x' }));
  await assert.rejects(hedge.connector.placeChase(binding(), chase(), send()), kind('uncertain'));
});

test('Bybit 连接器：策略列表含全部运行中、暂停与结束中的策略，已结束的只读时间窗内创建的；超过 7 天的时间窗读取失败', async () => {
  const { venue, connector } = setup();
  const from = NOW - 60_500, to = NOW - 500;
  venue.strategies.push(
    strategyRow({ strategyId: 'running-old', status: 2, createdTimeE3: String(NOW - 30 * 86_400_000) }),
    strategyRow({ strategyId: 'paused-1', status: 6 }),
    strategyRow({ strategyId: 'ending-in', status: 4, createdTimeE3: String(from + 1) }),
    strategyRow({ strategyId: 'ending-old', status: 4, createdTimeE3: String(from - 5_000) }),
    strategyRow({ strategyId: 'ended-in', status: 3, createdTimeE3: String(to) }),
    strategyRow({ strategyId: 'ended-early', status: 3, createdTimeE3: String(from - 200) }),
    strategyRow({ strategyId: 'ended-late', status: 3, createdTimeE3: String(to + 400) }),
  );
  const listed = await connector.listStrategies(binding(), 'CLUSDT', { from, to }, { signal: signal() });
  for (const report of listed) parseStrategyReport(report);
  assert.deepEqual(listed.map(report => [report.strategyId, report.status, report.childrenSettled]).sort(), [
    ['ended-in', 'terminal', false], ['ending-in', 'terminal', false], ['paused-1', 'paused', false], ['running-old', 'working', false],
  ]);
  const ended = venue.calls.find(call => call.path === '/v5/strategy/list' && call.params.get('status') === '3')!;
  assert.deepEqual([ended.params.get('beginTimeE0'), ended.params.get('endTimeE0')], [String(Math.floor(from / 1000) - 1), String(Math.floor(to / 1000) + 1)]);
  assert.ok(venue.calls.filter(call => call.path === '/v5/strategy/list' && call.params.get('status') !== '3').every(call => !call.params.has('beginTimeE0')));
  // Longer windows are read in segments of 7 days less 2 s (the venue's limit), as the production client does.
  const segmented = setup(), long = { from: NOW - 10 * 86_400_000, to: NOW };
  segmented.venue.strategies.push(strategyRow({ strategyId: 'ended-9d', status: 3, createdTimeE3: String(NOW - 9 * 86_400_000) }), strategyRow({ strategyId: 'ended-1d', status: 3, createdTimeE3: String(NOW - 86_400_000) }));
  assert.deepEqual((await segmented.connector.listStrategies(binding(), 'CLUSDT', long, { signal: signal() })).map(report => report.strategyId).sort(), ['ended-1d', 'ended-9d']);
  const segments = segmented.venue.calls.filter(call => call.path === '/v5/strategy/list' && call.params.get('status') === '3').map(call => [Number(call.params.get('beginTimeE0')), Number(call.params.get('endTimeE0'))]);
  const step = 7 * 86_400 - 2;
  assert.deepEqual(segments, [[long.from / 1000 - 1, long.from / 1000 + step + 1], [long.from / 1000 + step - 1, long.to / 1000 + 1]]);
  await assert.rejects(connector.listStrategies(binding(), 'CLUSDT', { from: NOW - 367 * 86_400_000, to: NOW }, { signal: signal() }), kind('read-failed'));
  await assert.rejects(connector.listStrategies(binding(), 'CLUSDT', { from: NOW, to: NOW - 1 }, { signal: signal() }), kind('read-failed'));
});

test('Bybit 连接器：执行器不混用真实与模拟传输：实盘里的模拟连接器、模拟环境里的真实连接器都拒绝', () => {
  const h = createHarness();
  try {
    const { connector } = setup();
    assert.deepEqual([connector.capabilities.transport, connector.capabilities.chase], ['live', true]);
    assert.throws(() => createExecutor({ store: h.store, connectors: [h.binance, connector], environment: 'mainnet', notionalLimits: { perJob: '100', totalOpen: '500' } }),
      (error: unknown) => error instanceof ContractError && error.code === 'live_transport_refused');
    assert.throws(() => createExecutor({ store: h.store, connectors: [connector] }),
      (error: unknown) => error instanceof ContractError && error.code === 'live_transport_refused');
  } finally { h.dispose(); }
});

test('Bybit 连接器 #12：存在时钟偏移时，strategyReport 与 listStrategies 换算回本地时钟且不错漏已结束策略', async () => {
  const { venue, connector } = setup();
  await connector.account(binding(), ['CLUSDT'], { signal: signal() });
  // Simulate exchange server clock 20s behind local clock, calibrated via 10002 retry (offset = -20_000).
  venue.serverSkew = -20_000;
  venue.strategies.push(strategyRow({ strategyId: 'chase-skew', status: 2, createdTimeE3: String(NOW - 20_000), updatedTimeE3: String(NOW - 19_000) }));
  await connector.place(binding(), order(), send());
  const queried = await connector.queryStrategy(binding(), 'chase-skew', { signal: signal(), symbol: 'CLUSDT' });
  assert.deepEqual([queried?.createdAt, queried?.updatedAt], [NOW, NOW + 1_000]);

  const endedServerCreated = NOW - 22_000;
  venue.strategies.push(strategyRow({ strategyId: 'ended-skew', status: 3, createdTimeE3: String(endedServerCreated), updatedTimeE3: String(endedServerCreated + 500) }));
  const listed = await connector.listStrategies(binding(), 'CLUSDT', { from: NOW - 5_000, to: NOW }, { signal: signal() });
  assert.equal(listed.find(item => item.strategyId === 'ended-skew')?.createdAt, endedServerCreated + 20_000);
  const endedCall = venue.calls.filter(call => call.path === '/v5/strategy/list' && call.params.get('status') === '3').at(-1)!;
  assert.deepEqual([endedCall.params.get('beginTimeE0'), endedCall.params.get('endTimeE0')], [String(Math.floor((NOW - 25_000) / 1000) - 1), String(Math.floor((NOW - 20_000) / 1000) + 1)]);
});

test('Bybit 连接器（P1-8）：交叉盘口统一抛 VenueError(read-failed) 而非 ContractError(502)', async () => {
  const { venue, connector } = setup();
  venue.script('GET /v5/market/orderbook', () => ok({ s: 'CLUSDT', b: [['70.20', '5']], a: [['70.10', '5']], ts: venue.clock }));
  await assert.rejects(
    connector.quote('CLUSDT', { signal: signal() }),
    (error: unknown) => error instanceof VenueError && error.kind === 'read-failed' && !(error instanceof ContractError),
  );
});

test('Bybit 写请求收到 10002 时间戳错误但 result 含非空 orderId 时按结果未知拦截，禁止自动重发', async () => {
  const { venue, connector } = setup();
  await connector.account(binding(), ['CLUSDT'], { signal: signal() });
  venue.script('POST /v5/order/create', () => json({ retCode: 10002, retMsg: 'timestamp', result: { orderId: 'ord-1' }, retExtInfo: {}, time: NOW }));
  await assert.rejects(connector.place(binding(), order(), send()), kind('uncertain'));
  assert.equal(venue.count('POST /v5/order/create'), 1, '夹带订单证据的异常时间戳响应不得重发');
  assert.equal(venue.count('GET /v5/market/time'), 0);
});

test('Bybit 写请求拒单核验与校时凭据轮换拦截：普通非零 retCode 夹带 orderId 判 uncertain，轮换不重发', async () => {
  assert.equal(isBybitWriteRefusal({}), false, '缺少整数 retCode 的空对象不得判定为明确拒单');
  assert.equal(isBybitWriteRefusal({ retCode: 110007, retMsg: 'Insufficient', result: {} }), true);
  assert.equal(isBybitWriteRefusal({ retCode: 110007, retMsg: 'Insufficient', result: { orderId: 'ord-9' } }), false);

  const { venue, connector } = setup();
  await connector.account(binding(), ['CLUSDT'], { signal: signal() });
  venue.script('POST /v5/order/create', () => json({ retCode: 110007, retMsg: 'Insufficient', result: { orderId: 'ord-9' }, retExtInfo: {}, time: NOW }));
  await assert.rejects(connector.place(binding(), order(), send()), kind('uncertain'));

  // 10002 校时期间 apiSecret 轮换 -> 重发前守卫拦截为 rejected，绝不发出第二次写请求
  const rotVenue = new FakeBybit();
  const rotCreds = { apiKey: KEY, apiSecret: SECRET };
  const rotConnector = createBybitConnector({ credentials: () => ({ ...rotCreds }), fetchImpl: rotVenue.fetch, now: () => rotVenue.clock });
  await rotConnector.account(binding(), ['CLUSDT'], { signal: signal() });
  rotVenue.script('POST /v5/order/create', () => fail(10002, 'timestamp'));
  rotVenue.script('GET /v5/market/time', () => {
    rotCreds.apiSecret = 'rotated-bybit-secret';
    return ok({ timeSecond: String(Math.floor((NOW + 20_000) / 1000)), timeNano: String((NOW + 20_000) * 1_000_000) });
  });
  await assert.rejects(rotConnector.place(binding(), order(), send()), kind('rejected'));
  assert.equal(rotVenue.count('POST /v5/order/create'), 1, '校时期间凭据轮换后不得重发写请求');
});

test('P2-11/P2-12/P2-14/P2-20 Bybit：endTimeE0 右开+1、chaseOrderOpen 异合约报错、ledger 窗长上限、10001 清缓存、重试保留 reasonCode、updatedTime="0" 回落', async () => {
  // P2-12a: chaseOrderOpen 收到不同 symbol 的活动单必须报 read-failed（不得静默当无挂单）
  {
    const { venue, connector } = setup();
    venue.strategies.push(strategyRow({ strategyId: 'chase-mismatch', status: 3 }));
    venue.script('GET /v5/order/realtime', () => ok({ category: 'linear', list: [{ orderId: 'other-1', symbol: 'BZUSDT', orderStatus: 'New', createType: 'CreateByChaseOrder' }] }));
    await assert.rejects(
      connector.queryStrategy(binding(), 'chase-mismatch', { signal: signal(), symbol: 'CLUSDT' }),
      err => err instanceof VenueError && err.kind === 'read-failed' && /合约与请求不一致/.test(err.message),
    );
  }

  // P2-12b: ledger 超过 366 天窗口必须直接拒绝
  {
    const { connector } = setup();
    await assert.rejects(
      connector.ledger!(binding(), 'CLUSDT', { from: NOW - 367 * 86_400_000, to: NOW }, { signal: signal() }),
      kind('read-failed'),
    );
  }

  // P2-14: 10001 拒单后失效 modes 缓存，下次调用重查 /v5/position/list
  {
    const { venue, connector } = setup();
    await connector.account(binding(), ['CLUSDT'], { signal: signal() });
    const posBefore = venue.count('GET /v5/position/list');
    venue.script('POST /v5/order/create', () => fail(10001, 'position idx not match position mode'));
    await assert.rejects(connector.place(binding(), order(), send()), kind('rejected'));
    await connector.place(binding(), order({ clientOrderId: 'pa1-0123456789abcdef01234567-1' }), send());
    assert.equal(venue.count('GET /v5/position/list'), posBefore + 1, '10001 后必须失效并重查持仓模式');
  }

  // P2-20a: 10002 时间戳重试第 2 次被 beforeSend 拦截带 reasonCode 时，不得丢失 reasonCode
  {
    const { venue, connector } = setup();
    await connector.account(binding(), ['CLUSDT'], { signal: signal() });
    venue.script('POST /v5/order/create', () => fail(10002, 'timestamp'));
    let beforeCalls = 0;
    await assert.rejects(
      connector.place(binding(), order(), send(() => {
        beforeCalls++;
        if (beforeCalls === 2) throw new VenueError('not-sent', 'pre-send gate transient', { reasonCode: 'pre_send_transient' });
      })),
      (err: unknown) => err instanceof VenueError && err.kind === 'rejected' && err.reasonCode === 'pre_send_transient',
    );
    assert.equal(venue.count('POST /v5/order/create'), 1);
  }

  // P2-20b: updatedTime 为 '0' 时回落至 createdTime
  {
    const { venue, connector } = setup();
    const req = order();
    const placed = await connector.place(binding(), req, send());
    venue.script('GET /v5/order/realtime', () => ok({ category: 'linear', list: [] }));
    venue.script('GET /v5/order/history', () => ok({
      category: 'linear',
      list: [{
        orderId: placed.remoteId, orderLinkId: req.clientOrderId, symbol: req.symbol, side: 'Buy', positionIdx: 0,
        orderType: 'Limit', timeInForce: 'IOC', price: req.limitPrice, qty: req.quantity, cumExecQty: req.quantity, avgPrice: req.limitPrice,
        orderStatus: 'Filled', reduceOnly: req.reduceOnly, updatedTime: '0', createdTime: String(NOW - 321),
      }],
    }));
    const queried = await connector.query(binding(), req, { signal: signal(), remoteId: placed.remoteId });
    assert.equal(queried?.updatedAt, NOW - 321);
  }
});

test('bybit FOK 限价发单与原号核对均验证有效方式，拒绝市价 FOK', async () => {
  const { venue, connector } = setup();
  venue.fillAll = true;
  const request = order({ timeInForce: 'fok' });
  const report = await connector.place(binding(), request, send());
  assert.equal(venue.last('POST /v5/order/create').body!.timeInForce, 'FOK');
  assert.equal(report.status, 'filled');
  const options = { signal: signal(), remoteId: report.remoteId };
  assert.equal((await connector.query(binding(), request, options))?.filledQuantity, request.quantity);
  await assert.rejects(connector.query(binding(), { ...request, timeInForce: 'ioc' }, options), kind('read-failed'));
  await assert.rejects(connector.place(binding(), { ...request, type: 'market', limitPrice: null }, send()), kind('not-sent'));
});

test('P2-13 Bybit account()：多页与策略桶读取耗时推进时钟时，receivedAt 取入口 startedAt 保守时刻', async () => {
  let clock = NOW;
  const venue = new FakeBybit();
  venue.clock = clock;
  const connector = createBybitConnector({
    credentials: () => ({ apiKey: KEY, apiSecret: SECRET }),
    fetchImpl: async (url, init) => {
      clock += 1_200;
      venue.clock = clock;
      return venue.fetch(url, init);
    },
    now: () => clock,
  });
  const entryAt = clock;
  const snap = await connector.account(binding(), ['CLUSDT'], { signal: signal() });
  assert.equal(snap.receivedAt, entryAt);
  assert.ok(clock > entryAt);
});
