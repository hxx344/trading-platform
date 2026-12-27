// OKX connector (docs/oil.md section 10) against the stand-in venue: rules, book, account, orders, refusals, the start
// check, PnL reads, and jobs driven end to end through the executor. No network is used.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { VenueError } from '../src/connector.ts';
import { ContractError } from '../src/contracts.ts';
import { createExecutor } from '../src/executor.ts';
import { PreflightError } from '../src/live/permissions.ts';
import { createDynamicOkxConnector, createOkxConnector, fromClOrdId, toClOrdId } from '../src/live/okx.ts';
import type { OkxKey } from '../src/live/okx-account.ts';
import { createLiveConnectors, preflightLive } from '../src/live/setup.ts';
import { openStore } from '../src/store.ts';
import { createOilMarket } from '../src/oil/market.ts';
import { createOilPnl } from '../src/oil/pnl.ts';
import { prepareOil } from '../src/service/oil.ts';
import { CREDENTIALS, FakeOkx, INST, KEY, PASSPHRASE, SECRET, binding, fail, failWrite, instrumentRow, json, order, type Row } from './live-fake-okx.ts';

const signal = () => new AbortController().signal;
const send = (beforeSend: () => void = () => undefined) => ({ signal: signal(), beforeSend });
const kind = (expected: string, pattern?: RegExp) => (error: unknown) => error instanceof VenueError && error.kind === expected && (!pattern || pattern.test(error.message));
const preflightError = (pattern: RegExp) => (error: unknown) => error instanceof PreflightError && pattern.test(error.message);
function setup(configure: (venue: FakeOkx) => void = () => undefined) {
  const venue = new FakeOkx();
  configure(venue);
  return { venue, connector: createOkxConnector({ credentials: () => CREDENTIALS, fetchImpl: venue.fetch, now: () => venue.clock, billSpacingMs: 0 }) };
}
const NATIVE = 'pa10123456789abcdef012345670';

test('OKX 鉴权失败夹带查无码不可判空', async () => {
  const { venue, connector } = setup();
  venue.script('GET /api/v5/trade/order', () => fail('51603', 'No order', 401));
  await assert.rejects(connector.query(binding(), order(), { signal: signal() }), kind('read-failed'));
});

for (const body of [{ code: '0', data: [null] }, { code: '51603', data: [{ ordId: '7', accFillSz: '0.5' }] }]) {
  test(`原号证据 OKX：损坏或矛盾的查单结果不能算查无 ${JSON.stringify(body)}`, async () => {
    const { venue, connector } = setup();
    venue.script('GET /api/v5/trade/order', () => json(body));
    await assert.rejects(connector.query(binding(), order(), { signal: signal() }), kind('read-failed'));
  });
}

test('动态 OKX：校时期间更换账户、保证金模式、版本或签名材料，写入与撤单均不得沿用此前凭据', async () => {
  for (const change of [
    { credentialVersion: 2 }, { accountMode: 'isolated' }, { userId: '1234567' },
    { apiKey: 'new-test-key' }, { apiSecret: 'new-test-secret' }, { passphrase: 'new-passphrase' },
  ] as const) {
    const venue = new FakeOkx();
    const key: OkxKey = { ...CREDENTIALS, userId: binding().accountId, accountMode: 'cross', credentialVersion: 1 };
    const connector = createDynamicOkxConnector(() => key, { fetchImpl: venue.fetch, now: () => venue.clock });
    assert.equal(connector.matchesBinding?.(binding()), true);
    venue.script('GET /api/v5/public/time', () => {
      Object.assign(key, change);
      return json({ code: '0', data: [{ ts: String(venue.clock) }] });
    });
    const cancel = 'apiSecret' in change || 'accountMode' in change;
    await assert.rejects(cancel ? connector.cancel(binding(), order(), send()) : connector.place(binding(), order(), send()), kind('not-sent', /凭据/));
    assert.equal(venue.count('GET /api/v5/public/time'), 1);
    assert.equal(venue.calls.filter(call => call.method === 'POST').length, 0);
    if ('credentialVersion' in change || 'userId' in change || 'accountMode' in change) {
      assert.equal(connector.matchesBinding?.(binding()), false);
    }
  }
});

test('动态 OKX：发送后丢回执仍为未知，拒绝用替换账户查单，原绑定恢复只按原号核对', async () => {
  const venue = new FakeOkx();
  const original: OkxKey = { ...CREDENTIALS, userId: binding().accountId, accountMode: 'cross', credentialVersion: 1 };
  let key = original;
  const connector = createDynamicOkxConnector(() => key, { fetchImpl: venue.fetch, now: () => venue.clock });
  venue.script('POST /api/v5/trade/order', call => {
    venue.create(call.body!);
    key = { ...original, userId: '77777777', credentialVersion: 2 };
    throw new TypeError('connection closed');
  });
  await assert.rejects(connector.place(binding(), order(), send()), kind('uncertain'));
  await assert.rejects(connector.query(binding(), order(), { signal: signal() }), kind('read-failed'));
  assert.equal(venue.count('GET /api/v5/trade/order'), 0);
  key = original;
  const report = await connector.query(binding(), order(), { signal: signal() });
  assert.equal(report?.status, 'filled');
  assert.equal(venue.last('GET /api/v5/trade/order').params.get('clOrdId'), NATIVE);
  assert.equal(venue.count('POST /api/v5/trade/order'), 1);
});

test('OKX 动态未成交合约按原编号查询和撤销，张数与面值分开，发送门控拒绝时零写入', async () => {
  const venue = new FakeOkx();
  const instId = 'ARB-USDT-SWAP';
  venue.instruments = [instrumentRow(instId, { ctVal: '0.25', instCategory: '1', ruleType: 'normal', expTime: '' })];
  venue.fill = 'rest';
  const opts = { fetchImpl: venue.fetch, now: () => venue.clock, credentials: () => CREDENTIALS };
  const connector = createOkxConnector({ ...opts, nativeSpreads: true });
  const off = createOkxConnector({ ...opts, nativeSpreads: false });
  const req = order({ symbol: 'ARBUSDT', quantity: '8', timeInForce: 'gtc' });
  assert.equal((await connector.instrument(req.symbol, { signal: signal() })).contractSize, '0.25');
  await assert.rejects(off.place(binding(), req, send()), kind('not-sent'));
  assert.equal(venue.count('POST /api/v5/trade/order'), 0);
  const placed = await connector.place(binding(), req, send());
  assert.equal(placed.status, 'new');
  assert.equal(venue.last('POST /api/v5/trade/order').body?.sz, '8');
  const remoteId = placed.remoteId!;
  for (const byRemote of [true, false]) {
    const report = await connector.query(binding(), req, { signal: signal(), ...(byRemote ? { remoteId } : {}) });
    const params = venue.last('GET /api/v5/trade/order').params;
    assert.deepEqual([params.get('instId'), params.get('ordId'), params.get('clOrdId')], [instId, byRemote ? remoteId : null, byRemote ? null : NATIVE]);
    assert.deepEqual([report?.status, report?.quantity, report?.filledQuantity], ['new', '8', '0']);
  }
  await assert.rejects(off.cancel(binding(), req, send()), kind('not-sent'));
  await assert.rejects(connector.cancel(binding(), req, { ...send(() => { throw new Error('gate closed'); }), remoteId }), /gate closed/);
  assert.equal(venue.count('POST /api/v5/trade/cancel-order'), 0);
  const final = await connector.cancel(binding(), req, { ...send(), remoteId });
  assert.deepEqual(venue.last('POST /api/v5/trade/cancel-order').body, { instId, ordId: remoteId });
  assert.deepEqual([final.status, final.quantity, final.filledQuantity, final.remoteId], ['canceled', '8', '0', remoteId]);
  const byClient = { ...req, clientOrderId: req.clientOrderId + 'r1' };
  const second = await connector.place(binding(), byClient, send());
  const canceled = await connector.cancel(binding(), byClient, send());
  assert.deepEqual(venue.last('POST /api/v5/trade/cancel-order').body, { instId, clOrdId: NATIVE + 'r1' });
  assert.deepEqual([second.status, canceled.status, canceled.remoteId], ['new', 'canceled', second.remoteId]);
});

test('OKX 连接器：客户订单号去掉连字符作 clOrdId 并能还原；不符合执行器格式的不发送', async () => {
  assert.equal(toClOrdId('pa1-0123456789abcdef01234567-0'), NATIVE);
  assert.equal(toClOrdId('pa1-0123456789abcdef01234567-1r999'), 'pa10123456789abcdef012345671r999');
  assert.equal(toClOrdId('pa1-0123456789abcdef01234567-1r999')!.length, 32);
  assert.equal(fromClOrdId('pa10123456789abcdef012345671r12'), 'pa1-0123456789abcdef01234567-1r12');
  for (const bad of ['pa1-0123456789abcdef01234567-2', 'pa1-0123456789ABCDEF01234567-0', 'pa1-0123456789abcdef01234567-0r1000', 'other']) assert.equal(toClOrdId(bad), null, bad);
  assert.equal(fromClOrdId('ox1234'), null);
  const { venue, connector } = setup();
  await assert.rejects(connector.place(binding(), order({ clientOrderId: 'pa1-0123456789abcdef01234567-0r1000' }), send()), kind('not-sent', /客户订单号格式无效/));
  assert.equal(venue.calls.length, 0);
});

test('OKX 连接器：合约规则按张解析（面值 × 乘数），市价上限取 maxMktSz、最小名义为 0；非 live 或非 USDT 线性读取失败；盘口取买一卖一', async () => {
  const { venue, connector } = setup();
  const rule = await connector.instrument('CLUSDT', { signal: signal() });
  assert.deepEqual({ ...rule, catalogVersion: rule.catalogVersion.slice(0, 3) }, {
    venue: 'okx', symbol: 'CLUSDT', kind: 'linear-perpetual', settleAsset: 'USDT', contractSize: '0.1', tickSize: '0.01', quantityStep: '1', minQuantity: '1', maxQuantity: '100000', maxMarketQuantity: '5000', minNotional: '0', catalogVersion: 'ok-',
  });
  assert.equal(venue.last('GET /api/v5/public/instruments').params.get('instId'), 'CL-USDT-SWAP');
  await connector.instrument('CLUSDT', { signal: signal() });
  assert.equal(venue.count('GET /api/v5/public/instruments'), 1, '60 秒内复用');
  for (const [symbol, change] of [['BZUSDT', { state: 'post_only' }], ['SKHYUSDT', { settleCcy: 'USDC' }], ['SKHYNIXUSDT', { ctType: 'inverse' }]] as const) {
    venue.instruments = venue.instruments.map(row => row.instId === INST[symbol] ? { ...row, ...change } : row);
    await assert.rejects(connector.instrument(symbol, { signal: signal() }), kind('read-failed', /不可交易/), symbol);
  }
  await assert.rejects(connector.instrument('ANTUSDT', { signal: signal() }), kind('read-failed'));
  const quote = await connector.quote('BZUSDT', { signal: signal() });
  assert.deepEqual([quote.venue, quote.bid, quote.ask, quote.sourceTime, quote.receivedAt], ['okx', '70.1', '70.12', venue.clock - 250, venue.clock]);
  assert.equal(venue.last('GET /api/v5/market/books').params.get('instId'), 'BZ-USDT-SWAP');
});

test('OKX 启动检查：权限恰为读取与交易、绑定 IP、acctLv 2 或 3、单向或双向持仓、UID 与配置一致才通过', async () => {
  const cases: [Row, RegExp][] = [
    [{ perm: 'read_only,trade,withdraw' }, /请关闭：提现/],
    [{ perm: 'read_only' }, /请开启：交易/],
    [{ perm: 'trade' }, /请开启：读取/],
    [{ ip: '' }, /未绑定 IP/],
    [{ acctLv: '4' }, /acctLv 2 或 3）.*当前为 4/],
    [{ acctLv: '1' }, /acctLv 2 或 3/],
    [{ uid: '777' }, /属于用户 \*\*\*，与配置的账户 \*\*\*4567 不一致/],
  ];
  for (const [change, pattern] of cases) {
    const { connector } = setup(venue => { venue.config = { ...venue.config, ...change }; });
    await assert.rejects(connector.preflight!(binding(), { signal: signal() }), preflightError(pattern), JSON.stringify(change));
  }
  const { venue, connector } = setup();
  await connector.preflight!(binding(), { signal: signal() });
  venue.posMode = 'long_short_mode';
  await connector.preflight!(binding(), { signal: signal() });
  await assert.rejects(connector.preflight!(binding({ accountMode: 'unified' }), { signal: signal() }), kind('read-failed', /全仓或逐仓/));
  // Keys without a passphrase never leave the process.
  const bare = createOkxConnector({ credentials: () => ({ apiKey: 'k', apiSecret: 's' }), fetchImpl: venue.fetch, now: () => venue.clock });
  const before = venue.calls.length;
  await assert.rejects(bare.preflight!(binding(), { signal: signal() }), kind('read-failed', /Passphrase/));
  assert.equal(venue.calls.length, before);
});

test('OKX 连接器：账户快照先读活动委托与策略委托、后读持仓；本服务的委托还原客户订单号，策略委托算外部委托；另一保证金模式的持仓读取失败', async () => {
  const { venue, connector } = setup();
  venue.orders.set(NATIVE, { instType: 'SWAP', instId: 'CL-USDT-SWAP', ordId: '11', clOrdId: NATIVE, state: 'live' });
  venue.orders.set('manual', { instType: 'SWAP', instId: 'CL-USDT-SWAP', ordId: '12', clOrdId: '', state: 'partially_filled' });
  venue.orders.set('done', { instType: 'SWAP', instId: 'BZ-USDT-SWAP', ordId: '13', clOrdId: 'x', state: 'filled' });
  venue.algos = [{ instId: 'BZ-USDT-SWAP', ordType: 'trigger', algoId: '99' }];
  venue.positions = [{ instType: 'SWAP', instId: 'CL-USDT-SWAP', mgnMode: 'cross', posSide: 'net', pos: '-30', ccy: 'USDT' }, { instType: 'SWAP', instId: 'BZ-USDT-SWAP', mgnMode: 'cross', posSide: 'net', pos: '0' }];
  const snapshot = await connector.account(binding(), ['CLUSDT', 'BZUSDT'], { signal: signal() });
  assert.deepEqual(snapshot, {
    venue: 'okx', accountId: '5551234567', positionModes: { CLUSDT: 'one-way', BZUSDT: 'one-way' }, receivedAt: venue.clock,
    positions: [{ symbol: 'CLUSDT', side: 'short', quantity: '30' }],
    openOrders: [{ symbol: 'CLUSDT', clientOrderId: 'pa1-0123456789abcdef01234567-0', remoteId: '11' }, { symbol: 'CLUSDT', clientOrderId: null, remoteId: '12' }, { symbol: 'BZUSDT', clientOrderId: null, remoteId: 'algo-99' }],
  });
  const paths = venue.calls.map(call => call.path).filter(path => path !== '/api/v5/account/config');
  assert.ok(paths.indexOf('/api/v5/trade/orders-pending') < paths.indexOf('/api/v5/account/positions'));
  assert.ok(paths.lastIndexOf('/api/v5/trade/orders-algo-pending') < paths.lastIndexOf('/api/v5/account/positions'));
  venue.positions = [{ instType: 'SWAP', instId: 'CL-USDT-SWAP', mgnMode: 'isolated', posSide: 'net', pos: '5' }];
  await assert.rejects(connector.account(binding(), ['CLUSDT'], { signal: signal() }), kind('read-failed', /逐仓持仓，与配置的账户模式 cross 不一致/));
  venue.positions = [{ instType: 'SWAP', instId: 'CL-USDT-SWAP', mgnMode: 'cross', posSide: 'long', pos: '5' }];
  await assert.rejects(connector.account(binding(), ['CLUSDT'], { signal: signal() }), kind('read-failed', /持仓方向与账户持仓模式不一致/));
});

test('OKX 连接器：单向持仓发 posSide net 与 reduceOnly，市价 market、限价 IOC ioc；部分成交按已撤销报告成交量；双向持仓按仓位方向发、不带 reduceOnly', async () => {
  const { venue, connector } = setup();
  let guarded = 0;
  const filled = await connector.place(binding(), order({ type: 'market', limitPrice: null, timeInForce: 'ioc', side: 'sell', positionSide: 'long', reduceOnly: true }), send(() => { guarded++; }));
  assert.equal(guarded, 1);
  assert.deepEqual(venue.last('POST /api/v5/trade/order').body, { instId: 'CL-USDT-SWAP', tdMode: 'cross', clOrdId: NATIVE, side: 'sell', posSide: 'net', ordType: 'market', sz: '20', reduceOnly: true });
  assert.deepEqual([filled.clientOrderId, filled.status, filled.terminal, filled.filledQuantity, filled.averagePrice], ['pa1-0123456789abcdef01234567-0', 'filled', true, '20', '70.11']);

  venue.fill = 'partial';
  const partial = await connector.place(binding(), order({ clientOrderId: 'pa1-0123456789abcdef01234567-1' }), send());
  assert.deepEqual(venue.last('POST /api/v5/trade/order').body, { instId: 'CL-USDT-SWAP', tdMode: 'cross', clOrdId: 'pa10123456789abcdef012345671', side: 'buy', posSide: 'net', ordType: 'ioc', sz: '20', px: '70.5', reduceOnly: false });
  assert.deepEqual([partial.status, partial.terminal, partial.filledQuantity, partial.quantity], ['canceled', true, '1', '20']);

  venue.fill = 'rest';
  const resting = await connector.place(binding(), order({ clientOrderId: 'pa1-0123456789abcdef01234567-0r1', timeInForce: 'gtc' }), send());
  assert.equal(venue.last('POST /api/v5/trade/order').body!.ordType, 'limit');
  assert.deepEqual([resting.status, resting.terminal], ['new', false]);
  const canceled = await connector.cancel(binding(), order({ clientOrderId: 'pa1-0123456789abcdef01234567-0r1', timeInForce: 'gtc' }), send());
  assert.deepEqual(venue.last('POST /api/v5/trade/cancel-order').body, { instId: 'CL-USDT-SWAP', clOrdId: 'pa10123456789abcdef012345670r1' });
  assert.deepEqual([canceled.status, canceled.terminal], ['canceled', true]);

  venue.posMode = 'long_short_mode';
  venue.fill = 'full';
  const hedge = setup(fake => { fake.posMode = 'long_short_mode'; });
  await assert.rejects(hedge.connector.place(binding(), order(), { ...send(), positionMode: 'one-way' }), kind('not-sent'));
  assert.equal(hedge.venue.count('POST /api/v5/trade/order'), 0);
  await hedge.connector.place(binding(), order({ clientOrderId: 'pa1-0123456789abcdef01234567-0r2', side: 'sell', positionSide: 'short' }), send());
  assert.deepEqual(hedge.venue.last('POST /api/v5/trade/order').body, { instId: 'CL-USDT-SWAP', tdMode: 'cross', clOrdId: 'pa10123456789abcdef012345670r2', side: 'sell', posSide: 'short', ordType: 'ioc', sz: '20', px: '70.5' });
  await assert.rejects(hedge.connector.place(binding(), order({ clientOrderId: 'pa1-0123456789abcdef01234567-0r3', side: 'sell', positionSide: 'long', reduceOnly: false }), send()), kind('not-sent', /只减仓标记与仓位方向不一致/));
  await assert.rejects(connector.place(binding(), order({ clientOrderId: 'pa1-0123456789abcdef01234567-0r4', side: 'buy', positionSide: 'short' }), send()), kind('not-sent'));
  // Isolated accounts send tdMode isolated.
  await hedge.connector.place(binding({ accountMode: 'isolated' }), order({ clientOrderId: 'pa1-0123456789abcdef01234567-0r5' }), send());
  assert.equal(hedge.venue.last('POST /api/v5/trade/order').body!.tdMode, 'isolated');
});

test('OKX 连接器：只挂单发 post_only；会立即成交被交易所撤销记为过期；用户撤单仍是已撤销；市价单不能只挂单', async () => {
  const { venue, connector } = setup(fake => { fake.fill = 'rest'; });
  const request = order({ timeInForce: 'gtx', limitPrice: '70.10' });
  const resting = await connector.place(binding(), request, send());
  assert.equal(venue.last('POST /api/v5/trade/order').body!.ordType, 'post_only');
  assert.equal(resting.status, 'new');
  assert.equal((await connector.cancel(binding(), request, send())).status, 'canceled');
  venue.crossPostOnly = true;
  const crossed = await connector.place(binding(), { ...request, clientOrderId: 'pa1-0123456789abcdef01234567-0r1' }, send());
  assert.deepEqual([crossed.status, crossed.terminal, crossed.filledQuantity], ['expired', true, '0']);
  // Only cancelSource 31 (would take liquidity) means it never rested; a venue cancel for any other reason stays canceled.
  const other = venue.orders.get('pa10123456789abcdef012345670r1')!;
  for (const source of ['', '6', '14']) {
    other.cancelSource = source;
    assert.equal((await connector.query(binding(), { ...request, clientOrderId: 'pa1-0123456789abcdef01234567-0r1' }, { signal: signal() }))!.status, 'canceled', source);
  }
  await assert.rejects(connector.place(binding(), order({ type: 'market', limitPrice: null, timeInForce: 'gtx' }), send()), kind('not-sent'));
});

test('OKX 零成交 IOC 区分未撮合、限价保护与人为或风控撤单', async () => {
  const { venue, connector } = setup(fake => { fake.fill = 'rest'; });
  await connector.place(binding(), order(), send());
  const row = venue.orders.get(NATIVE)!;
  for (const [cancelSource, reasonCode] of [
    ['14', undefined], ['15', undefined], ['', undefined], ['1', 'non_ioc'], ['3', 'non_ioc'], ['32', 'non_ioc'],
  ] as const) {
    Object.assign(row, { state: 'canceled', cancelSource });
    const report = await connector.query(binding(), order(), { signal: signal() });
    assert.deepEqual([report?.status, report?.reasonCode], ['canceled', reasonCode], cancelSource);
  }
});

test('OKX 连接器：清单内拒绝码按已拒绝且不重发；50011 限频、403/408/418/429、5xx、未知码、坏回执、断线与超时按结果未知；守卫拒绝按未发送', async () => {
  for (const [reply, expected, reasonCode] of [
    [() => failWrite('51006'), 'rejected', 'price_moved'], [() => fail('51006'), 'rejected', 'price_moved'],
    [() => json({ code: '1', data: [{ sCode: '51006', clOrdId: NATIVE, ordId: '' }] }), 'rejected', 'price_moved'],
    [() => json({ code: '1', data: [{ sCode: '51006', clOrdId: 'other', ordId: '123' }] }), 'uncertain'],
    [() => json({ code: '1', data: [{ sCode: '51006', clOrdId: 'other' }] }), 'uncertain'],
    [() => json({ code: '1', data: [{ sCode: '51006', clOrdId: NATIVE, ordId: '123' }] }), 'uncertain'],
    [() => json({ code: '1', data: [{ sCode: '51006', accFillSz: '1' }] }), 'uncertain'],
    [() => json({ code: '2', data: [{ sCode: '51006' }] }), 'uncertain'],
    [() => json({ code: '51006', data: [{ sCode: '0', ordId: '123' }] }), 'uncertain'],
    [() => json({ code: '51006', msg: { ordId: '123', accFillSz: '1' }, data: [] }), 'uncertain'],
    [() => json({ code: '1', inTime: [{ ordId: '123' }], data: [{ sCode: '51006' }] }), 'uncertain'],
    [() => failWrite('51006', 'price limit', 502), 'uncertain'],
    [() => failWrite('50011', 'Too Many Requests', 429), 'uncertain'], [() => fail('50011', 'Too Many Requests', 429), 'uncertain'],
    [() => failWrite('50011', 'Too Many Requests', 200), 'uncertain'], [() => fail('50011', 'Too Many Requests', 200), 'uncertain'],
    [() => failWrite('51008', 'gateway 403', 403), 'uncertain'], [() => failWrite('51008', 'gateway 408', 408), 'uncertain'],
    [() => failWrite('51008', 'gateway 418', 418), 'uncertain'], [() => fail('50102', 'timestamp on 429', 429), 'uncertain'],
    [() => failWrite('51008', 'Insufficient balance'), 'rejected'],
    [() => failWrite('51016', 'Duplicated clOrdId'), 'uncertain'], [() => fail('50001', 'Service temporarily unavailable', 503), 'uncertain'], [() => failWrite('51008', 'x', 502), 'uncertain'],
    [() => json({ code: '0', msg: '', data: [] }), 'uncertain'], [() => json({ code: '0', msg: '', data: [{ clOrdId: NATIVE, ordId: '1', sCode: '1' }] }), 'uncertain'],
    [() => { throw new TypeError('socket hang up'); }, 'uncertain'],
  ] as [() => Response, string, 'price_moved'?][]) {
    const { venue, connector } = setup();
    venue.script('POST /api/v5/trade/order', reply);
    await assert.rejects(connector.place(binding(), order(), send()),
      (error: unknown) => error instanceof VenueError && error.kind === expected && error.reasonCode === reasonCode, expected);
    assert.equal(venue.count('POST /api/v5/trade/order'), 1, '不重发');
    assert.equal(venue.count('GET /api/v5/trade/order'), 0);
  }
  const { venue, connector } = setup();
  await assert.rejects(connector.place(binding(), order(), send(() => { throw new Error('登记已变化'); })), kind('not-sent'));
  assert.equal(venue.count('POST /api/v5/trade/order'), 0);
  const slow = createOkxConnector({ credentials: () => CREDENTIALS, fetchImpl: (url, init) => new Promise((_resolve, reject) => init.signal!.addEventListener('abort', () => reject(init.signal!.reason))), now: () => venue.clock, timeoutMs: 100 });
  await assert.rejects(slow.place(binding(), order(), send()), kind('not-sent'), '持仓模式读不到时不发送');
});

test('OKX 连接器：写请求前时钟偏移过期就先同步，带 expTime（OKX 时钟 + 35 秒），同步失败不发送', async () => {
  // The local clock runs 29 s fast: the start offset 0 would let a signed request live about 59 s.
  const { venue, connector } = setup(fake => { fake.serverSkew = -29_000; });
  await connector.account(binding(), ['CLUSDT'], { signal: signal() });
  assert.equal(venue.count('GET /api/v5/public/time'), 0, '读取不同步时钟');
  await connector.place(binding(), order(), send());
  assert.equal(venue.count('GET /api/v5/public/time'), 1);
  assert.equal(Number(venue.last('POST /api/v5/trade/order').expTime), venue.clock - 29_000 + 35_000);
  assert.ok(connector.capabilities.requestValidityMs >= 35_000 + 2_500);
  venue.fill = 'rest';
  const resting = order({ clientOrderId: 'pa1-0123456789abcdef01234567-0r1', timeInForce: 'gtc' });
  venue.clock += 60_000;
  await connector.place(binding(), resting, send());
  await connector.cancel(binding(), resting, send());
  assert.equal(venue.count('GET /api/v5/public/time'), 1, '10 分钟内沿用偏移');
  assert.equal(Number(venue.last('POST /api/v5/trade/cancel-order').expTime), venue.clock - 29_000 + 35_000, '撤单也带 expTime');
  venue.clock += 600_001;
  venue.script('GET /api/v5/public/time', () => fail('50001', 'busy', 503));
  await assert.rejects(connector.place(binding(), order({ clientOrderId: 'pa1-0123456789abcdef01234567-0r2' }), send()), kind('not-sent', /时钟同步失败/));
  assert.equal(venue.count('POST /api/v5/trade/order'), 2, '同步失败不发送');
  await connector.place(binding(), order({ clientOrderId: 'pa1-0123456789abcdef01234567-0r2' }), send());
  assert.equal(venue.count('GET /api/v5/public/time'), 3);
});

test('OKX 连接器：同步后本机时钟相对单调时钟跳动超过 1 秒，下一笔写请求前重新同步', async () => {
  const venue = new FakeOkx();
  let mono = 5_000;
  const connector = createOkxConnector({ credentials: () => CREDENTIALS, fetchImpl: venue.fetch, now: () => venue.clock, monotonic: () => mono, billSpacingMs: 0 });
  const next = (n: number) => order({ clientOrderId: `pa1-0123456789abcdef01234567-0r${n}` });
  await connector.place(binding(), next(1), send());
  assert.equal(venue.count('GET /api/v5/public/time'), 1);
  venue.clock += 30_000; mono += 29_200;
  await connector.place(binding(), next(2), send());
  assert.equal(venue.count('GET /api/v5/public/time'), 1, '差 0.8 秒沿用偏移');
  // The local clock is stepped 40 s ahead (OKX's clock is not): the old offset would sign 40 s in the future.
  venue.clock += 40_000; venue.serverSkew -= 40_000; mono += 10;
  await connector.place(binding(), next(3), send());
  assert.equal(venue.count('GET /api/v5/public/time'), 2, '跳动后重新同步');
  assert.equal(Number(venue.last('POST /api/v5/trade/order').expTime), venue.clock + venue.serverSkew + 35_000);
  assert.equal(venue.count('POST /api/v5/trade/order'), 3, '没有 50102 重发');
});

test('OKX 连接器：时间戳过期（50102）同步时钟后同一 clOrdId 重发一次；回执后查单失败按已受理未成交报告', async () => {
  const { venue, connector } = setup();
  await connector.place(binding(), order({ clientOrderId: 'pa1-0123456789abcdef01234567-1' }), send());
  venue.serverSkew = 45_000;
  let guarded = 0;
  const report = await connector.place(binding(), order(), send(() => { guarded++; }));
  assert.equal(guarded, 2, '重发前再过一次守卫');
  assert.equal(venue.count('POST /api/v5/trade/order'), 3);
  assert.equal(venue.count('GET /api/v5/public/time'), 2);
  assert.equal(report.status, 'filled');

  const second = setup();
  second.venue.script('GET /api/v5/trade/order', () => fail('50001', 'busy', 503));
  const accepted = await second.connector.place(binding(), order(), send());
  assert.deepEqual([accepted.status, accepted.filledQuantity, accepted.terminal, accepted.remoteId], ['acknowledged', '0', false, second.venue.orders.get(NATIVE)!.ordId]);
  // Query: 51603 is "no such order"; cancel without a readable order stays open.
  assert.equal(await second.connector.query(binding(), order({ clientOrderId: 'pa1-0123456789abcdef01234567-1' }), { signal: signal() }), null);
  // Only 51603 is "no such order": a success without a row proves nothing (L093).
  second.venue.script('GET /api/v5/trade/order', () => json({ code: '0', msg: '', data: [] }));
  await assert.rejects(second.connector.query(binding(), order({ clientOrderId: 'pa1-0123456789abcdef01234567-1' }), { signal: signal() }), kind('read-failed', /没有委托记录/));
  second.venue.fill = 'rest';
  const resting = order({ clientOrderId: 'pa1-0123456789abcdef01234567-0r1', timeInForce: 'gtc' });
  await second.connector.place(binding(), resting, send());
  second.venue.script('GET /api/v5/trade/order', () => fail('50001', 'busy', 503));
  await assert.rejects(second.connector.cancel(binding(), resting, send()), kind('uncertain', /撤单已受理/));
  assert.equal((await second.connector.query(binding(), resting, { signal: signal() }))!.status, 'canceled');
  // A report that does not match the request is a read failure.
  second.venue.orders.get('pa10123456789abcdef012345670r1')!.sz = '21';
  await assert.rejects(second.connector.query(binding(), resting, { signal: signal() }), kind('read-failed', /数量/));
});

test('OKX 盈亏读取：持仓带开仓均价、标记价与浮盈亏；账单资金费、平仓与手续费分类，按 billId 翻页，未知类型或资金费方向不符整窗失败', async () => {
  const { venue, connector } = setup();
  venue.positions = [{ instType: 'SWAP', instId: 'CL-USDT-SWAP', mgnMode: 'cross', posSide: 'net', pos: '-30', avgPx: '70.5', markPx: '70.2', upl: '0.9', ccy: '' }];
  const pnl = await connector.pnlPositions!(binding(), ['CLUSDT', 'BZUSDT'], { signal: signal() });
  assert.deepEqual(pnl, { venue: 'okx', accountId: '5551234567', receivedAt: venue.clock, positions: [{ symbol: 'CLUSDT', side: 'short', quantity: '30', entryPrice: '70.5', markPrice: '70.2', unrealizedPnl: '0.9' }] });

  const bill = (billId: number, overrides: Row): Row => ({ billId: String(billId), instType: 'SWAP', instId: 'CL-USDT-SWAP', ccy: 'USDT', ts: String(venue.clock - 1_000_000 + billId), type: '2', subType: '1', pnl: '0', fee: '0', ...overrides });
  venue.bills = [
    bill(1, { type: '8', subType: '173', pnl: '-0.12' }), bill(2, { type: '8', subType: '174', pnl: '0.05' }), bill(3, { type: '2', pnl: '1.5', fee: '-0.03' }),
    bill(4, { type: '6', pnl: '0' }), bill(5, { type: '9', pnl: '-0.4', fee: '0' }),
    ...Array.from({ length: 120 }, (_, index) => bill(10 + index, { type: '2', subType: '2', pnl: '0', fee: '-0.01' })),
    bill(500, { instId: 'BZ-USDT-SWAP', type: '2', fee: '-9' }),
  ];
  const window = { from: venue.clock - 2_000_000, to: venue.clock };
  const entries = await connector.ledger!(binding(), 'CLUSDT', window, { signal: signal() });
  assert.equal(venue.count('GET /api/v5/account/bills-archive'), 2, '满页后按最后一条 billId 翻页');
  assert.equal(venue.last('GET /api/v5/account/bills-archive').params.get('after'), '30');
  assert.deepEqual(entries.slice(0, 5).map(entry => [entry.id, entry.kind, entry.amount]), [['1:funding', 'funding', '-0.12'], ['2:funding', 'funding', '0.05'], ['3:fee', 'fee', '-0.03'], ['3:realized', 'realized', '1.5'], ['5:realized', 'realized', '-0.4']]);
  assert.equal(entries.length, 125);
  for (const bad of [{ type: '1' }, { type: '8', subType: '173', pnl: '0.1' }, { type: '8', subType: '999', pnl: '0' }, { ccy: 'USDC' }]) {
    venue.bills = [bill(1, bad)];
    await assert.rejects(connector.ledger!(binding(), 'CLUSDT', window, { signal: signal() }), kind('read-failed'), JSON.stringify(bad));
  }
  venue.script('GET /api/v5/account/bills-archive', () => json({ code: '0', msg: '', data: [bill(2, {}), bill(3, {})] }));
  await assert.rejects(connector.ledger!(binding(), 'CLUSDT', window, { signal: signal() }), kind('read-failed', /严格递减/));
});

/** One OKX account and the executor; `run` drives a job to its end. */
test('OKX 连接器：再次 50102、重发前守卫拒绝、同步时钟失败都按已拒绝，不再发送', async () => {
  const cases: [string, (venue: FakeOkx) => void, () => void, number][] = [
    ['再次 50102', venue => venue.script('POST /api/v5/trade/order', () => fail('50102', 'Timestamp request expired', 401), () => fail('50102', 'Timestamp request expired', 401)), () => undefined, 2],
    ['守卫拒绝', venue => venue.script('POST /api/v5/trade/order', () => fail('50102', 'Timestamp request expired', 401)), (() => { let n = 0; return () => { if (n++ > 0) throw new Error('登记已变化'); }; })(), 1],
    ['同步失败', venue => { venue.script('POST /api/v5/trade/order', () => fail('50102', 'Timestamp request expired', 401)); venue.script('GET /api/v5/public/time', () => fail('50001', 'busy', 503)); }, () => undefined, 1],
  ];
  for (const [name, configure, guard, posts] of cases) {
    const { venue, connector } = setup();
    await connector.place(binding(), order({ clientOrderId: 'pa1-0123456789abcdef01234567-1' }), send());
    configure(venue);
    await assert.rejects(connector.place(binding(), order(), send(guard)), kind('rejected'), name);
    assert.equal(venue.count('POST /api/v5/trade/order'), 1 + posts, name);
    assert.equal(venue.orders.has(NATIVE), false, name);
  }
});

test('OKX 连接器：撤单拒绝 51400 / 51401 / 50011 均按结果未知；撤单异步时回报仍挂着，下一次查单才是已撤销', async () => {
  for (const [code, expected] of [['51400', 'uncertain'], ['51401', 'uncertain'], ['50011', 'uncertain']] as const) {
    const { venue, connector } = setup(fake => { fake.fill = 'rest'; });
    await connector.place(binding(), order({ timeInForce: 'gtc' }), send());
    venue.script('POST /api/v5/trade/cancel-order', () => failWrite(code, 'refused'));
    await assert.rejects(connector.cancel(binding(), order({ timeInForce: 'gtc' }), send()), kind(expected), code);
    assert.equal(venue.count('GET /api/v5/trade/order'), 1, `${code} 不查单`);
  }
  const { venue, connector } = setup(fake => { fake.fill = 'rest'; fake.asyncCancel = true; });
  const resting = order({ timeInForce: 'gtc' });
  await connector.place(binding(), resting, send());
  const accepted = await connector.cancel(binding(), resting, send());
  assert.deepEqual([accepted.status, accepted.terminal], ['new', false]);
  const ended = await connector.query(binding(), resting, { signal: signal() });
  assert.deepEqual([ended!.status, ended!.terminal], ['canceled', true]);
});

async function withExecutor(work: (ctx: { venue: FakeOkx; ex: ReturnType<typeof createExecutor>; run: (intent: unknown, between?: (i: number) => void) => Promise<ReturnType<ReturnType<typeof createExecutor>['jobView']>>; clock: { now: number } }) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'pa-okx-'));
  const venue = new FakeOkx(), clock = { now: venue.clock };
  const account = binding(), config = { accounts: [account] };
  const connectors = createLiveConnectors(config, new Map([['okx', CREDENTIALS]]) as never, { fetchImpl: venue.fetch, now: () => clock.now }).filter(item => item.venue === 'okx');
  const store = openStore(join(dir, 'executor.sqlite'));
  try {
    await preflightLive(config, connectors);
    const ex = createExecutor({ store, connectors, environment: 'mainnet', now: () => clock.now });
    assert.ok(ex.acquire());
    ex.registerAccount(account);
    const run = async (intent: unknown, between?: (i: number) => void) => {
      const preview = await ex.preview(intent, 'live-session');
      const { job } = ex.confirm({ previewId: preview.id, requestId: randomUUID(), confirmLive: true }, 'live-session');
      for (let i = 0; i < 200; i++) {
        await ex.tick();
        const view = ex.jobView(job.id);
        if (['completed', 'failed', 'stopped', 'attention'].includes(view.status)) return view;
        between?.(i);
        clock.now += 1_000; venue.clock = clock.now; ex.acquire();
      }
      return ex.jobView(job.id);
    };
    await work({ venue, ex, run, clock });
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
}
const sameOkx = (barrels = '2') => ({ market: 'oil', preset: 'same-exchange', action: 'open', timeoutMs: 600_000, legs: [
  { venue: 'okx', symbol: 'BZUSDT', side: 'short', orderType: 'market', barrels }, { venue: 'okx', symbol: 'CLUSDT', side: 'long', orderType: 'market', barrels }] });

test('端到端（OKX 同所）：执行器按桶数换算成张下单，两腿成交后完成；首腿下单结果未知时在观察窗内按 clOrdId 查到并继续', async () => {
  await withExecutor(async ({ venue, run }) => {
    const opened = await run(sameOkx());
    assert.equal(opened.status, 'completed', JSON.stringify(opened.events.slice(-5)));
    assert.deepEqual(opened.legs.map(leg => [leg.venue, leg.symbol, leg.filledQuantity]), [['okx', 'BZUSDT', '20'], ['okx', 'CLUSDT', '20']]);
    assert.deepEqual([venue.net.get('BZ-USDT-SWAP'), venue.net.get('CLUSDT') ?? venue.net.get('CL-USDT-SWAP')], [-20, 20]);
    const bodies = venue.calls.filter(call => call.path === '/api/v5/trade/order' && call.method === 'POST').map(call => [call.body!.instId, call.body!.ordType, call.body!.sz]);
    assert.deepEqual(bodies, [['BZ-USDT-SWAP', 'ioc', '20'], ['CL-USDT-SWAP', 'market', '20']]);

    // The lead's create reaches the venue but its answer is lost: the executor finds it by clOrdId and hedges.
    venue.script('POST /api/v5/trade/order', call => { venue.create(call.body!); throw new TypeError('socket hang up'); });
    const lost = await run({ ...sameOkx('1'), action: 'close', legs: [{ venue: 'okx', symbol: 'BZUSDT', side: 'short', orderType: 'market', barrels: '1' }, { venue: 'okx', symbol: 'CLUSDT', side: 'long', orderType: 'market', barrels: '1' }] });
    assert.equal(lost.status, 'completed', JSON.stringify(lost.events.slice(-6)));
    assert.deepEqual([venue.net.get('BZ-USDT-SWAP'), venue.net.get('CL-USDT-SWAP')], [-10, 10]);
    assert.ok(venue.count('GET /api/v5/trade/order') >= 3);
  });
});

test('端到端（OKX 本地追价）：撤单受理后查到仍挂着时不发新单，读到已撤销后才按新价重挂，成交后对冲完成', async () => {
  await withExecutor(async ({ venue, run }) => {
    venue.fill = 'rest'; venue.asyncCancel = true;
    const job = await run({ ...sameOkx(), legs: [{ venue: 'okx', symbol: 'CLUSDT', side: 'long', orderType: 'local-chase', barrels: '2' }, { venue: 'okx', symbol: 'BZUSDT', side: 'short', orderType: 'market', barrels: '2' }] }, i => {
      if (i === 3) venue.book = { bid: '70.20', ask: '70.22' };
      if (venue.count('POST /api/v5/trade/cancel-order') > 0) venue.fill = 'full';
    });
    assert.equal(job.status, 'completed', JSON.stringify(job.events.slice(-6)));
    const leads = venue.calls.filter(call => call.method === 'POST' && call.path === '/api/v5/trade/order' && call.body!.instId === 'CL-USDT-SWAP').map(call => [call.body!.ordType, call.body!.px]);
    assert.deepEqual(leads, [['post_only', '70.1'], ['post_only', '70.2']]);
    assert.ok(venue.liveAfterCancel >= 1, '撤单受理后至少一次查到仍挂着');
    assert.equal(venue.overlaps, 0, '旧挂单未结束时不发新单');
    assert.deepEqual([venue.net.get('CL-USDT-SWAP'), venue.net.get('BZ-USDT-SWAP')], [20, -20]);
  });
});

test('OKX 对冲追价首次查无又返回异号，部分成交的异步撤单结清后仅按实际余量补市价', async () => {
  await withExecutor(async ({ venue, ex, clock }) => {
    const intent = sameOkx();
    const preview = await ex.preview({ ...intent, legs: [intent.legs[0], { ...intent.legs[1], orderType: 'local-chase', chaseTimeoutMs: 3_000 }] }, 'live-session');
    const { job } = ex.confirm({ previewId: preview.id, requestId: randomUUID(), confirmLive: true }, 'live-session');
    const tick = async (ms = 0) => { clock.now += ms; venue.clock = clock.now; await ex.tickJobs(); };
    const hedge = () => ex.jobView(job.id).legs[1].operation!;
    const postings = () => venue.calls.filter(call => call.method === 'POST' && call.path === '/api/v5/trade/order').map(call => call.body!);
    await tick();
    venue.fill = 'rest'; venue.asyncCancel = true;
    venue.script('GET /api/v5/trade/order', () => fail('51603', 'Order does not exist'));
    await tick();
    const post = postings()[1], original = venue.orders.get(post.clOrdId as string)!;
    assert.deepEqual([post.ordType, post.sz, hedge().state, hedge().remoteId, hedge().filledQuantity], ['post_only', '20', 'open', original.ordId, '0']);
    const wrongFill = () => json({ code: '0', msg: '', data: [{ ...original, ordId: '80000001', state: 'filled', accFillSz: '20', avgPx: '70.11' }] });
    venue.script('GET /api/v5/trade/order', wrongFill);
    await tick(100);
    assert.deepEqual([hedge().remoteId, hedge().filledQuantity, postings().length], [original.ordId, '0', 2]);

    Object.assign(original, { state: 'partially_filled', accFillSz: '7', fillPx: '70.11', avgPx: '70.11' });
    venue.move(original.instId as string, original.side, 7);
    await tick(3_000);
    assert.deepEqual(venue.last('POST /api/v5/trade/cancel-order').body, { instId: original.instId, ordId: original.ordId });
    assert.deepEqual([original.state, hedge().state, hedge().filledQuantity, postings().length], ['partially_filled', 'open', '7', 2]);
    venue.script('GET /api/v5/trade/order', wrongFill);
    await tick(100);
    assert.deepEqual([hedge().remoteId, hedge().filledQuantity, postings().length], [original.ordId, '7', 2]);
    await tick(100);
    await tick();
    assert.deepEqual(postings().map(body => [body.instId, body.ordType, body.sz]), [
      ['BZ-USDT-SWAP', 'ioc', '20'], ['CL-USDT-SWAP', 'post_only', '20'], ['CL-USDT-SWAP', 'market', '13'],
    ]);
    assert.deepEqual([original.state, venue.overlaps, ex.jobView(job.id).status, ex.jobView(job.id).legs[1].filledQuantity], ['canceled', 0, 'completed', '20']);
  });
});

test('端到端（OKX 同所）：首腿 50011 限频按结果未知原号核查，未入队时过观察窗结清且绝不重发，已入队成交时按原号对冲不发双倍单', async () => {
  await withExecutor(async ({ venue, run }) => {
    venue.script('POST /api/v5/trade/order', () => failWrite('50011', 'Too Many Requests', 429));
    const job = await run(sameOkx());
    assert.equal(job.status, 'failed', JSON.stringify(job.events.slice(-5)));
    assert.equal(venue.count('POST /api/v5/trade/order'), 1, '首腿未落地时绝不重发');
    assert.ok(venue.count('GET /api/v5/trade/order') >= 3, '必须按原 clOrdId 查单核实');
    assert.equal(venue.net.size, 0);

    // 网关报 50011 但请求实际已入撮合成交：按原号查到成交后仅发对冲腿，绝不换新号双倍开首腿
    venue.script('POST /api/v5/trade/order', call => {
      venue.create(call.body!);
      return failWrite('50011', 'Too Many Requests', 429);
    });
    const landed = await run(sameOkx('1'));
    assert.equal(landed.status, 'completed', JSON.stringify(landed.events.slice(-5)));
    assert.equal(venue.count('POST /api/v5/trade/order'), 3, '仅原首腿 1 次 + 对冲腿 1 次，无重复首腿');
    assert.deepEqual([venue.net.get('BZ-USDT-SWAP'), venue.net.get('CL-USDT-SWAP')], [-10, 10]);
  });
});

test('P2-10 & P2-13 OKX：place 显式拒绝 FOK 抛 not-sent（不落入 GTC limit），account() receivedAt 取入口 startedAt', async () => {
  const { venue, connector } = setup();
  await assert.rejects(
    connector.place(binding(), order({ type: 'limit', limitPrice: '70.5', timeInForce: 'fok' }), send()),
    kind('not-sent', /FOK/),
  );
  await assert.rejects(
    connector.place(binding(), order({ type: 'market', limitPrice: null, timeInForce: 'fok' }), send()),
    kind('not-sent', /FOK/),
  );
  assert.equal(venue.count('POST /api/v5/trade/order'), 0, '拒绝 FOK 时零写请求');

  const slowVenue = new FakeOkx();
  const slowConnector = createOkxConnector({
    credentials: () => CREDENTIALS,
    fetchImpl: async (url, init) => {
      slowVenue.clock += 800;
      return slowVenue.fetch(url, init);
    },
    now: () => slowVenue.clock,
  });
  const entryAt = slowVenue.clock;
  const snap = await slowConnector.account(binding(), ['CLUSDT'], { signal: signal() });
  assert.equal(snap.receivedAt, entryAt);
  assert.ok(slowVenue.clock > entryAt);
});

test('原油行情：跨所价差按已配置交易所两两列出（Binance–Bybit、Binance–OKX、Bybit–OKX），OKX 盘口取自其连接器', async () => {
  const { venue, connector } = setup();
  const stub = (name: 'binance' | 'bybit', bid: string, ask: string) => ({ venue: name, quote: async (symbol: string) => ({ venue: name, symbol, bid, ask, sourceTime: null, receivedAt: venue.clock, connectionGeneration: 0, sequence: null, complete: true }) });
  const market = createOilMarket({ connectors: [stub('bybit', '70.00', '70.05'), connector, stub('binance', '70.20', '70.22')] as never, accounts: [], now: () => venue.clock });
  await market.refreshQuotes();
  const rows = market.view().crossExchange.filter(row => row.symbol === 'CLUSDT').map(row => [row.first, row.second, row.firstOverSecond, row.secondOverFirst, row.receivedAt]);
  assert.deepEqual(rows, [['binance', 'bybit', '0.15', '-0.22', venue.clock], ['binance', 'okx', '0.08', '-0.12', venue.clock - 250], ['bybit', 'okx', '-0.12', '0.05', venue.clock - 250]]);
  const two = createOilMarket({ connectors: [connector] as never, accounts: [], now: () => venue.clock });
  assert.deepEqual(two.view().crossExchange, []);
});

test('原油盈亏（OKX 腿）：盈亏库用 OKX 连接器的持仓与账单，总盈亏 = 浮盈亏 + 资金费 + 平仓盈亏 + 手续费', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pa-okx-pnl-'));
  const { venue, connector } = setup();
  try {
    venue.positions = [{ instType: 'SWAP', instId: 'CL-USDT-SWAP', mgnMode: 'cross', posSide: 'net', pos: '-30', avgPx: '70.5', markPx: '70.2', upl: '0.9', ccy: 'USDT' }];
    const bill = (billId: number, ago: number, overrides: Row): Row => ({ billId: String(billId), instType: 'SWAP', instId: 'CL-USDT-SWAP', ccy: 'USDT', ts: String(venue.clock - ago), type: '2', subType: '1', pnl: '0', fee: '0', ...overrides });
    venue.bills = [bill(1, 3_600_000, { type: '8', subType: '173', pnl: '-0.12' }), bill(2, 1_800_000, { type: '2', pnl: '1.5', fee: '-0.03' })];
    const pnl = createOilPnl({ file: join(dir, 'oil-pnl.sqlite'), connectors: [connector], accounts: [binding()], now: () => venue.clock });
    venue.clock += 1000;
    await pnl.sample();
    venue.clock += 1000;
    await pnl.syncLedgers();
    const view = pnl.read({ range: '1d' }) as { latest: { unrealizedPnl: string; fundingPnl: string; realizedPnl: string; feePnl: string; totalPnl: string } | null };
    assert.deepEqual(view.latest && [view.latest.unrealizedPnl, view.latest.fundingPnl, view.latest.realizedPnl, view.latest.feePnl, view.latest.totalPnl], ['0.9', '-0.12', '1.5', '-0.03', '2.25']);
    pnl.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('服务启动（OKX 账户）：按账户加进程锁、启动检查不通过时拒绝启动且报错不含密钥，通过后行情与执行都用 OKX 连接器', async () => {
  const venue = new FakeOkx();
  const config = { accounts: [binding({ accountId: String(Date.now()).slice(-10) })] };
  venue.config = { ...venue.config, uid: config.accounts[0]!.accountId, perm: 'read_only,trade,withdraw' };
  const keys = new Map([['okx', CREDENTIALS]]) as never;
  await assert.rejects(prepareOil(config as never, keys, { fetchImpl: venue.fetch, now: () => venue.clock }), (error: unknown) => error instanceof Error
    && /原油执行账户启动检查未通过，拒绝启动：.*请关闭：提现/.test(error.message) && ![KEY, SECRET, PASSPHRASE].some(secret => error.message.includes(secret)));
  venue.config = { ...venue.config, perm: 'read_only,trade' };
  const oil = await prepareOil(config as never, keys, { fetchImpl: venue.fetch, now: () => venue.clock });
  try {
    assert.deepEqual(oil.connectors.map(connector => connector.venue), ['okx']);
    await assert.rejects(prepareOil(config as never, keys, { fetchImpl: venue.fetch, now: () => venue.clock }), /已被本机另一个/);
  } finally { oil.locks.release(); }
});

test('OKX 回归（P1-8/P1-9）：交叉盘口统一抛 VenueError(read-failed)；code="2" 与含 ordId/异 clOrdId 的拒单回执均归 uncertain', async () => {
  const { venue, connector } = setup();
  // P1-8: OKX 交叉盘口统一抛 VenueError('read-failed') 而非 ContractError(502)
  venue.script('GET /api/v5/market/books', () => json({ code: '0', msg: '', data: [{ bids: [['70.20', '5', '0', '1']], asks: [['70.10', '5', '0', '1']], ts: String(venue.clock) }] }));
  await assert.rejects(
    connector.quote('CLUSDT', { signal: signal() }),
    (error: unknown) => error instanceof VenueError && error.kind === 'read-failed' && !(error instanceof ContractError),
  );

  // P1-9a: 顶层 code='2'（部分成功）即使内层 sCode 为已知拒单码，也必须归 uncertain
  venue.script('POST /api/v5/trade/order', () => json({
    code: '2', msg: 'Partial failure',
    data: [{ ordId: '', clOrdId: toClOrdId(order().clientOrderId), sCode: '51008', sMsg: 'Insufficient margin' }],
  }));
  await assert.rejects(connector.place(binding(), order(), send()), kind('uncertain'));

  // P1-9b: code='1' 但返回非空 ordId -> uncertain（不得判 rejected 跳过查单）
  venue.script('POST /api/v5/trade/order', () => json({
    code: '1', msg: 'Failed',
    data: [{ ordId: '999999', clOrdId: toClOrdId(order().clientOrderId), sCode: '51008', sMsg: 'Insufficient margin' }],
  }));
  await assert.rejects(connector.place(binding(), order(), send()), kind('uncertain'));

  // P1-9c: code='1' 但返回他单 clOrdId -> uncertain
  venue.script('POST /api/v5/trade/order', () => json({
    code: '1', msg: 'Failed',
    data: [{ ordId: '', clOrdId: 'otherclientid999', sCode: '51008', sMsg: 'Insufficient margin' }],
  }));
  await assert.rejects(connector.place(binding(), order(), send()), kind('uncertain'));

  // P1-9d: 干净拒单（code='1', ordId='', clOrdId 匹配）仍判 rejected
  venue.script('POST /api/v5/trade/order', () => json({
    code: '1', msg: 'Failed',
    data: [{ ordId: '', clOrdId: toClOrdId(order().clientOrderId), sCode: '51008', sMsg: 'Insufficient margin' }],
  }));
  await assert.rejects(connector.place(binding(), order(), send()), kind('rejected'));

  // P1-9e: cancel 返回 code='1' 但带他单 clOrdId -> uncertain
  venue.script('POST /api/v5/trade/cancel-order', () => json({
    code: '1', msg: 'Failed',
    data: [{ ordId: '', clOrdId: 'otherclientid999', sCode: '51400', sMsg: 'Cancel failed' }],
  }));
  await assert.rejects(connector.cancel(binding(), order(), send()), kind('uncertain'));
});

test('P1-4/P1-7/P1-9/P2-13/P2-14/P2-20 OKX：严格 IP 校验、UID 脱敏、algo 分页、paceBills 抗回拨、51000/51010 清缓存、重试保留 reasonCode', async () => {
  // P1-4: okxIpProblem 严格 net.isIP 校验，拒绝通配符/CIDR/空项；允许合法 IPv4/IPv6 列表
  for (const badIp of ['*', '0.0.0.0/0', '::/0', '*,1.2.3.4', '1.2.3.4,', '1.2.3.4,bad-ip', '203.0.113.0/24']) {
    const { connector } = setup(v => { v.config = { ...v.config, ip: badIp }; });
    await assert.rejects(connector.preflight!(binding(), { signal: signal() }), preflightError(/IP/), `ip=${badIp}`);
  }
  {
    const { connector } = setup(v => { v.config = { ...v.config, ip: '203.0.113.7, 2001:db8::1' }; });
    await connector.preflight!(binding(), { signal: signal() });
  }
  // P1-9: preflight UID 不匹配报错不得泄漏明文 UID
  {
    const { connector } = setup(v => { v.config = { ...v.config, uid: '9998887776' }; });
    await assert.rejects(
      connector.preflight!(binding(), { signal: signal() }),
      err => err instanceof PreflightError && /\*\*\*7776.*\*\*\*4567/.test(err.message) && !err.message.includes('9998887776') && !err.message.includes('5551234567'),
    );
  }

  // P1-7: orders-algo-pending >100 条跨页全部入 openOrders，重复 algoId 与超页报错
  {
    const { venue, connector } = setup();
    for (let i = 0; i < 125; i++) venue.algos.push({ instId: 'CL-USDT-SWAP', ordType: 'trigger', algoId: String(10_000 + i) });
    const snap = await connector.account(binding(), ['CLUSDT'], { signal: signal() });
    assert.equal(snap.openOrders.length, 125);
    assert.ok(snap.openOrders.some(o => o.remoteId === 'algo-10000'));
    assert.ok(snap.openOrders.some(o => o.remoteId === 'algo-10124'));
    const algoCalls = venue.calls.filter(c => c.path === '/api/v5/trade/orders-algo-pending' && c.params.get('ordType') === 'trigger');
    assert.equal(algoCalls.length, 2, '125 条策略委托应翻 2 页读全');
    assert.ok(algoCalls[1]!.params.get('after'), '第 2 页必须携带 after 游标');

    // 重复 algoId 报错
    const dup = setup();
    const dupPage = Array.from({ length: 100 }, (_, i) => ({ instId: 'CL-USDT-SWAP', ordType: 'trigger', algoId: String(20_000 + i) }));
    dup.venue.script('GET /api/v5/trade/orders-algo-pending', () => json({ code: '0', msg: '', data: dupPage }));
    dup.venue.script('GET /api/v5/trade/orders-algo-pending', () => json({ code: '0', msg: '', data: dupPage }));
    await assert.rejects(dup.connector.account(binding(), ['CLUSDT'], { signal: signal() }), kind('read-failed', /重复/));
  }

  // P2-14: 51000 / 51010 拒单后立即失效 configs 缓存，下次发单重读 /api/v5/account/config
  for (const code of ['51000', '51010']) {
    const { venue, connector } = setup();
    await connector.account(binding(), ['CLUSDT'], { signal: signal() });
    const cfgBefore = venue.count('GET /api/v5/account/config');
    venue.script('POST /api/v5/trade/order', () => failWrite(code, 'Parameter posSide error'));
    await assert.rejects(connector.place(binding(), order(), send()), kind('rejected'));
    await connector.place(binding(), order({ clientOrderId: 'pa1-0123456789abcdef01234567-1' }), send());
    assert.equal(venue.count('GET /api/v5/account/config'), cfgBefore + 1, `${code} 后必须重读 account/config`);
  }

  // P2-20: 50102 时间戳重试第 2 次被 beforeSend 拦截带 reasonCode 时，不得丢失 reasonCode
  {
    const { venue, connector } = setup();
    await connector.account(binding(), ['CLUSDT'], { signal: signal() });
    venue.script('POST /api/v5/trade/order', () => fail('50102', 'Timestamp request expired', 401));
    let beforeCalls = 0;
    await assert.rejects(
      connector.place(binding(), order(), send(() => {
        beforeCalls++;
        if (beforeCalls === 2) throw new VenueError('not-sent', 'pre-send gate transient', { reasonCode: 'pre_send_transient' });
      })),
      (err: unknown) => err instanceof VenueError && err.kind === 'rejected' && err.reasonCode === 'pre_send_transient',
    );
    assert.equal(venue.count('POST /api/v5/trade/order'), 1, '第 2 次被 beforeSend 拦截后不得发出二次写请求');
  }

  // P2-13: paceBills 使用单调时钟，墙钟大幅回拨不会导致长时间挂死等待
  {
    const venue = new FakeOkx();
    let mono = 10_000;
    const connector = createOkxConnector({
      credentials: () => CREDENTIALS,
      fetchImpl: venue.fetch,
      now: () => venue.clock,
      monotonic: () => mono,
      billSpacingMs: 50,
    });
    const t0 = venue.clock;
    venue.bills = [{ billId: '1', instType: 'SWAP', instId: 'CL-USDT-SWAP', ccy: 'USDT', ts: String(t0 - 1_000), type: '2', subType: '1', pnl: '1', fee: '0' }];
    await connector.ledger!(binding(), 'CLUSDT', { from: t0 - 5_000, to: t0 }, { signal: signal() });
    venue.clock -= 3_600_000; // 墙钟回拨 1 小时
    mono += 60; // 单调时钟正常前进 60 ms（已超过 billSpacingMs）
    const start = Date.now();
    await connector.ledger!(binding(), 'CLUSDT', { from: t0 - 5_000, to: t0 }, { signal: signal() });
    assert.ok(Date.now() - start < 500, '墙钟回拨 1 小时但单调时钟已前进，paceBills 不应阻塞等待');
  }
});
