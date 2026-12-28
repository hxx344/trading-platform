// Real Binance connector against a stand-in fetch: request shapes, signatures, the not-sent / rejected / uncertain /
// read-failed split, the single timestamp retry and the account snapshot. No network is used.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBinanceConnector } from '../src/live/binance.ts';
import { createPageCursorGuard, isPlainCodeMsgRefusal } from '../src/live/values.ts';
import { OrderOwnerConflict, VenueError, parseOrderReport } from '../src/connector.ts';
import { ContractError, parseAccountSnapshot, parseInstrument, parseQuote } from '../src/contracts.ts';
import { createExecutor } from '../src/executor.ts';
import { createHarness } from './harness.ts';

import { KEY, json, binding, order, kind, signal, send, symbolInfo, FakeBinance, SECRET, NOW, type Call } from './live-fake-binance.ts';

function setup(options: { timeoutMs?: number; nativeSpreads?: boolean } = {}) {
  const venue = new FakeBinance();
  const credentials: { value: { apiKey: string; apiSecret: string } | null } = { value: { apiKey: KEY, apiSecret: SECRET } };
  const connector = createBinanceConnector({
    credentials: () => { if (!credentials.value) throw new Error('未配置'); return credentials.value; },
    fetchImpl: venue.fetch, now: () => venue.clock, ...options,
  });
  return { venue, connector, credentials };
}

test('PEPE 目录失效只冻结该行，保留 ADL 占位、原始份数和其他持仓', async () => {
  const { connector, venue } = setup({ nativeSpreads: true });
  const raw = '1000PEPEUSDT', symbol = 'PEPEUSDT', opts = { signal: signal() }, owner = binding();
  const coin = { contractType: 'PERPETUAL', underlyingType: 'COIN', underlyingSubType: [], deliveryDate: 4_133_404_800_000 };
  venue.info = [symbolInfo({ ...coin, symbol: raw, status: 'BREAK' }), symbolInfo({ ...coin, symbol: 'ETHUSDT' })];
  venue.positions = [raw, 'ETHUSDT'].map(s => ({ symbol: s, marginAsset: 'USDT', positionSide: 'BOTH',
    positionAmt: s === raw ? '2000' : '1', markPrice: s === raw ? '0.01' : '3000' }));
  const { positions } = await connector.nativePositions!(owner, opts);
  assert.deepEqual(positions.map(row => [row.symbol, row.venueSymbol, row.quantity, row.markPrice, row.tradableNative]), [
    [symbol, raw, '2000', '0.01', false], ['ETHUSDT', 'ETHUSDT', '1', '3000', true],
  ]);
  await assert.rejects(connector.nativePositions!(owner, { ...opts, symbols: [symbol] }), kind('read-failed'));
});

test('PEPE 原生签名接口核实面值、原号、部分成交和两种持仓口径', async () => {
  const { connector, venue } = setup({ nativeSpreads: true });
  const raw = '1000PEPEUSDT', symbol = 'PEPEUSDT', opts = { signal: signal() }, owner = binding();
  const meta = symbolInfo({ symbol: raw, contractType: 'PERPETUAL', underlyingType: 'COIN', underlyingSubType: ['Meme'], deliveryDate: 4_133_404_800_000 });
  (meta.filters as Record<string, string>[])[0]!.tickSize = '0.0000001';
  venue.info = [{ ...meta, baseAsset: 'PEPE' }];
  await assert.rejects(connector.instrument(symbol, opts), kind('read-failed'));
  venue.info = [meta, { ...meta, symbol }];
  await assert.rejects(connector.instrument(symbol, opts), kind('read-failed'));
  venue.info = [meta];
  const inst = await connector.instrument(symbol, opts);
  assert.deepEqual([inst.symbol, inst.contractSize, inst.tickSize, inst.minNotional], [symbol, '1000', '0.0000000001', '5']);
  await assert.rejects(connector.instrument(raw, opts), kind('read-failed'));
  venue.script('GET /fapi/v1/depth', () => json({ E: NOW, bids: [['0.0099999', '8000']], asks: [['0.01', '9000']] }));
  const book = await connector.quote(symbol, opts);
  assert.deepEqual([book.bid, book.ask, venue.last('GET /fapi/v1/depth').params.get('symbol')], ['0.0000099999', '0.00001', raw]);
  venue.script('GET /fapi/v1/premiumIndex', () => json({ symbol: raw, markPrice: '0.01', time: NOW }));
  assert.equal((await connector.binanceLeverage!.read(owner, symbol, opts)).markPrice, '0.00001');
  assert.equal(venue.last('GET /fapi/v1/symbolConfig').params.get('symbol'), raw);
  venue.positions = [{ symbol: raw, marginAsset: 'USDT', positionSide: 'BOTH', positionAmt: '2000', entryPrice: '0.009', markPrice: '0.01', liquidationPrice: '0.001' }];
  venue.openOrders = [{ symbol: raw, orderId: 4, clientOrderId: 'external' }];
  const snapshot = await connector.account(owner, [symbol], opts);
  assert.deepEqual([snapshot.positions[0]?.symbol, snapshot.positions[0]?.quantity, snapshot.openOrders[0]?.symbol], [symbol, '2000', symbol]);
  assert.equal(venue.last('GET /fapi/v3/positionRisk').params.get('symbol'), raw);
  for (const symbols of [[symbol], undefined]) {
    const [p] = (await connector.nativePositions!(owner, { ...opts, symbols })).positions;
    assert.deepEqual([p?.symbol, p?.venueSymbol, p?.contractSize, p?.contracts, p?.quantity, p?.entryPrice, p?.markPrice, p?.liquidationPrice, p?.notional],
      [symbol, raw, '1000', '2000', '2000000', '0.000009', '0.00001', '0.000001', '20']);
  }
  const request = order({ symbol, quantity: '2000', limitPrice: '0.0000100001' });
  const ack = await connector.place(owner, request, send());
  const params = venue.last('POST /fapi/v1/order').params;
  assert.deepEqual([params.get('symbol'), params.get('price'), params.get('quantity')], [raw, '0.0100001', '2000']);
  const row = venue.orders.get(request.clientOrderId)!;
  Object.assign(row, { status: 'NEW', avgPrice: '0.0100001', executedQty: '1000' });
  const lookup = { ...send(), remoteId: ack.remoteId };
  const canceled = await connector.cancel(owner, request, lookup);
  assert.deepEqual([canceled.symbol, canceled.quantity, canceled.filledQuantity, canceled.averagePrice], [symbol, '2000', '1000', '0.0000100001']);
  assert.equal(venue.last('DELETE /fapi/v1/order').params.get('symbol'), raw);
  const restarted = createBinanceConnector({ nativeSpreads: true, fetchImpl: venue.fetch, credentials: () => ({ apiKey: KEY, apiSecret: SECRET }), now: () => venue.clock });
  assert.deepEqual(await restarted.query(owner, request, lookup), canceled);
  assert.equal(venue.last('GET /fapi/v1/order').params.get('symbol'), raw);
  row.symbol = symbol;
  await assert.rejects(restarted.query(owner, request, { ...opts, remoteId: null }), kind('read-failed'));
  assert.equal(venue.count('POST /fapi/v1/order'), 1);
});

for (const mode of ['standard', 'portfolio-margin']) {
  test(`Binance ${mode} 原生合约空仓读取当前额度、账户分档及降档，调档前再次核对当前倍数`, async () => {
    const { connector, venue } = setup({ nativeSpreads: true });
    const api = connector.binanceLeverage!, owner = binding({ accountMode: mode });
    const symbol = 'PIEVERSEUSDT', base = mode === 'standard' ? '/fapi/v1' : '/papi/v1/um';
    const current = { symbol, marginType: 'CROSSED', maxNotionalValue: '1000.0', leverage: 50 };
    const tiers = { symbol, notionalCoef: 2, brackets: [
      { bracket: 1, initialLeverage: 50, notionalCap: 1000, notionalFloor: 0 },
      { bracket: 2, initialLeverage: 20, notionalCap: '2500', notionalFloor: 1000 },
    ] };
    venue.script('GET /fapi/v1/premiumIndex', () => json({ symbol, markPrice: '4.57228', time: venue.clock }));
    venue.script('GET ' + base + '/symbolConfig', () => json([current]), () => json([current]), () => json([{ ...current, leverage: 10 }]));
    venue.script('GET ' + base + '/leverageBracket', () => json(mode === 'standard' ? tiers : [tiers]));
    venue.script('POST ' + base + '/leverage', () => json({ symbol, leverage: 20, maxNotionalValue: '2500' }));
    const capacity = await api.read(owner, symbol, { signal: signal() });
    assert.deepEqual(capacity, { maxNotional: '1000', leverage: 50, isolated: false, markPrice: '4.57228' });
    assert.deepEqual(await api.tiers(owner, symbol, { signal: signal() }), [{ leverage: 50, cap: '1000' }, { leverage: 20, cap: '2500' }]);
    let guarded = 0;
    await api.lower(owner, symbol, capacity, 20, send(() => { guarded++; }));
    assert.equal(guarded, 1);
    const call = venue.last('POST ' + base + '/leverage');
    assert.equal(call.host, mode === 'standard' ? 'https://fapi.binance.com' : 'https://papi.binance.com');
    assert.deepEqual([call.params.get('symbol'), call.params.get('leverage'), call.params.has('signature')], [symbol, '20', true]);
    await assert.rejects(api.lower(owner, symbol, capacity, 20, send()), kind('not-sent'));
    await assert.rejects(api.lower(owner, symbol, capacity, 51, send()), kind('not-sent'));
    await assert.rejects(api.lower(owner, 'CLUSDT', capacity, 20, send()), kind('not-sent'));
    assert.equal(venue.count('POST ' + base + '/leverage'), 1);
  });
}

for (const changed of [true, false]) {
  test('Binance 降杠杆校时重试前重新读档，' + (changed ? '外部已降到更低倍数时不回升' : '现场未变时正常重试'), async () => {
    const { connector, venue } = setup({ nativeSpreads: true });
    const symbol = 'BTCUSDT', config = { leverage: 50, isolated: false, markPrice: '100000', maxNotional: '1000' };
    const current = { symbol, marginType: 'CROSSED', maxNotionalValue: '1000', leverage: 50 };
    venue.script('GET /fapi/v1/symbolConfig', () => json([current]), () => json([{ ...current, leverage: changed ? 10 : 50 }]));
    venue.script('POST /fapi/v1/leverage', () => json({ code: -1021, msg: 'time' }, 400), () => json({ symbol, leverage: 20, maxNotionalValue: '2500' }));
    const lowering = connector.binanceLeverage!.lower(binding(), symbol, config, 20, send());
    if (changed) await assert.rejects(lowering, kind('not-sent'));
    else await lowering;
    assert.equal(venue.count('GET /fapi/v1/symbolConfig'), 2);
    assert.equal(venue.count('POST /fapi/v1/leverage'), changed ? 1 : 2);
  });
}

test('Binance 拒绝错合约、重复配置、过时标记价与断档，不猜测杠杆容量', async () => {
  const { connector, venue } = setup({ nativeSpreads: true });
  const api = connector.binanceLeverage!, owner = binding(), symbol = 'BTCUSDT';
  const config = { symbol, leverage: 20, marginType: 'CROSSED', maxNotionalValue: '1000' };
  const route = 'GET /fapi/v1/symbolConfig';
  for (const rows of [[{ ...config, symbol: 'ETHUSDT' }], [config, config], [config]]) {
    venue.script(route, () => json(rows));
    venue.script('GET /fapi/v1/premiumIndex', () => json({ symbol, markPrice: '100000', time: venue.clock - (rows[0] === config && rows.length === 1 ? 30_000 : 0) }));
    await assert.rejects(api.read(owner, symbol, { signal: signal() }), kind('read-failed'));
  }
  venue.script('GET /fapi/v1/leverageBracket', () => json({ symbol, brackets: [
    { bracket: 1, initialLeverage: 20, notionalCap: 1000, notionalFloor: 0 },
    { bracket: 2, initialLeverage: 10, notionalCap: 2000, notionalFloor: 1500 },
  ] }));
  await assert.rejects(api.tiers(owner, symbol, { signal: signal() }), kind('read-failed'));
  assert.equal(venue.count('POST /fapi/v1/leverage'), 0);
});

test('Binance 只把原委托纯 HTTP 400 -2027 识别为杠杆限额，网关或夹带订单号均保持待核', async () => {
  const { connector, venue } = setup({ nativeSpreads: true });
  const msg = { code: -2027, msg: 'Exceeded the maximum allowable position at current leverage.' };
  venue.script('POST /fapi/v1/order', () => json(msg, 400), () => json(msg, 500), () => json({ ...msg, orderId: 111 }, 400));
  const place = () => connector.place(binding(), order({ symbol: 'PIEVERSEUSDT' }), send());
  await assert.rejects(place(), { kind: 'rejected', reasonCode: 'binance_position_limit' });
  await assert.rejects(place(), kind('uncertain'));
  await assert.rejects(place(), kind('uncertain'));
  assert.equal(venue.count('POST /fapi/v1/order'), 3);
});

test('Binance 鉴权失败夹带查无码不可判空', async () => {
  const { venue, connector } = setup();
  venue.script('GET /fapi/v1/order', () => json({ code: -2013, msg: 'No order' }, 401));
  await assert.rejects(connector.query(binding(), order(), { signal: signal() }), kind('read-failed'));
});

for (const body of [null, { code: -2013, msg: 'No order', orderId: 7, executedQty: '1' }]) {
  test(`原号证据 Binance：损坏或矛盾的查单结果不能算查无 ${JSON.stringify(body)}`, async () => {
    const { venue, connector } = setup();
    venue.script('GET /fapi/v1/order', () => json(body, body === null ? 200 : 400));
    await assert.rejects(connector.query(binding(), order(), { signal: signal() }), kind('read-failed'));
  });
}

test('Binance 连接器：合约规则按目录解析（TRADIFI 永续、市价数量上限、取较大的最小数量），60 秒内复用；规则不完整时读取失败', async () => {
  const { venue, connector } = setup();
  const instrument = parseInstrument(await connector.instrument('CLUSDT', { signal: signal() }), 'binance', 'CLUSDT');
  assert.deepEqual({ ...instrument, catalogVersion: undefined }, { supportsFok: true, venue: 'binance', symbol: 'CLUSDT', kind: 'linear-perpetual', settleAsset: 'USDT', contractSize: '1', tickSize: '0.01', quantityStep: '0.1', minQuantity: '0.1', maxQuantity: '10000', maxMarketQuantity: '500', minNotional: '5', catalogVersion: undefined });
  assert.match(instrument.catalogVersion, /^bn-[0-9a-f]{16}$/);
  await connector.instrument('CLUSDT', { signal: signal() });
  assert.equal(venue.count('GET /fapi/v1/exchangeInfo'), 1);

  for (const broken of [
    symbolInfo({ symbol: 'BZUSDT', status: 'SETTLING' }),
    symbolInfo({ symbol: 'BZUSDT', filters: [{ filterType: 'PRICE_FILTER', tickSize: '0.01' }, { filterType: 'LOT_SIZE', stepSize: '0.1', minQty: '0.1', maxQty: '10' }, { filterType: 'MARKET_LOT_SIZE', stepSize: '1', minQty: '1', maxQty: '10' }, { filterType: 'MIN_NOTIONAL', notional: '5' }] }),
    symbolInfo({ symbol: 'BZUSDT', timeInForce: ['GTC'] }),
  ]) {
    const fresh = setup();
    fresh.venue.info = [broken];
    await assert.rejects(fresh.connector.instrument('BZUSDT', { signal: signal() }), kind('read-failed'));
  }
  await assert.rejects(connector.instrument('BTCUSDT', { signal: signal() }), kind('read-failed'));
});

test('Binance 连接器：合约目录一次读取供全部可读合约共用，并发读取合并成一次，过期后重读；读取失败与规则不完整不缓存', async () => {
  const { venue, connector } = setup();
  venue.info = [symbolInfo(), symbolInfo({ symbol: 'BZUSDT' }), symbolInfo({ symbol: 'SKHYNIXUSDT', status: 'SETTLING' })];
  const [cl, bz, again] = await Promise.all([connector.instrument('CLUSDT', { signal: signal() }), connector.instrument('BZUSDT', { signal: signal() }), connector.instrument('CLUSDT', { signal: signal() })]);
  assert.deepEqual([cl.symbol, bz.symbol, again], ['CLUSDT', 'BZUSDT', cl]);
  assert.equal(venue.count('GET /fapi/v1/exchangeInfo'), 1);
  // A symbol the same answer could not serve is asked again; the ones it served stay cached.
  await assert.rejects(connector.instrument('SKHYNIXUSDT', { signal: signal() }), kind('read-failed'));
  assert.equal(venue.count('GET /fapi/v1/exchangeInfo'), 2);
  venue.info = [symbolInfo(), symbolInfo({ symbol: 'BZUSDT' }), symbolInfo({ symbol: 'SKHYNIXUSDT' })];
  assert.equal((await connector.instrument('SKHYNIXUSDT', { signal: signal() })).symbol, 'SKHYNIXUSDT');
  await connector.instrument('BZUSDT', { signal: signal() });
  assert.equal(venue.count('GET /fapi/v1/exchangeInfo'), 3);
  venue.clock += 60_000;
  await Promise.all([connector.instrument('CLUSDT', { signal: signal() }), connector.instrument('BZUSDT', { signal: signal() })]);
  assert.equal(venue.count('GET /fapi/v1/exchangeInfo'), 4);

  // A failed read is not kept, and a caller that joined a read cancelled by its owner reads for itself.
  venue.clock += 60_000;
  venue.script('GET /fapi/v1/exchangeInfo', () => json({ code: -1003, msg: 'busy' }, 429));
  await assert.rejects(connector.instrument('CLUSDT', { signal: signal() }), kind('read-failed'));
  // A refusal reaches every caller that waited for the read; none of them asks again on its own.
  venue.script('GET /fapi/v1/exchangeInfo', () => json({ code: -1003, msg: 'busy' }, 429));
  const refused = await Promise.allSettled(['CLUSDT', 'BZUSDT', 'CLUSDT'].map(symbol => connector.instrument(symbol, { signal: signal() })));
  assert.deepEqual(refused.map(result => result.status), ['rejected', 'rejected', 'rejected']);
  assert.equal(venue.count('GET /fapi/v1/exchangeInfo'), 6);
  const owner = new AbortController();
  let release: (reply: Response) => void = () => undefined;
  venue.script('GET /fapi/v1/exchangeInfo', () => new Promise<Response>(resolve => { release = resolve; }));
  const first = connector.instrument('CLUSDT', { signal: owner.signal }), second = connector.instrument('BZUSDT', { signal: signal() });
  await new Promise(resolve => setImmediate(resolve));
  owner.abort();
  await assert.rejects(first, kind('read-failed'));
  assert.equal((await second).symbol, 'BZUSDT');
  release(json({ symbols: [] }));
  assert.equal(venue.count('GET /fapi/v1/exchangeInfo'), 8);

  // A caller waiting on someone else's read still stops on its own signal.
  venue.clock += 60_000;
  venue.script('GET /fapi/v1/exchangeInfo', () => new Promise<Response>(resolve => { release = resolve; }));
  const waiter = new AbortController();
  const lead = connector.instrument('CLUSDT', { signal: signal() }), follow = connector.instrument('BZUSDT', { signal: waiter.signal });
  await new Promise(resolve => setImmediate(resolve));
  waiter.abort();
  await assert.rejects(follow, kind('read-failed'));
  release(json({ symbols: venue.info }));
  assert.equal((await lead).symbol, 'CLUSDT');
  assert.equal(venue.count('GET /fapi/v1/exchangeInfo'), 9);
});

test('Binance 动态目录刷新忘记失效合约，保留专用名额，驱逐后显式读取可重新加入', async () => {
  const { connector, venue } = setup({ nativeSpreads: true });
  const read = (symbol: string) => connector.instrument(symbol, { signal: signal() });
  const requests = () => venue.count('GET /fapi/v1/exchangeInfo');
  const bases = Array.from({ length: 251 }, (_, i) => `AUD${i}`);
  const rows = bases.map(base => symbolInfo({ symbol: base + 'USDT', baseAsset: base, contractType: 'PERPETUAL',
    underlyingType: 'COIN', underlyingSubType: [], deliveryDate: 4_133_404_800_000 }));
  // Five dedicated contracts absent from this catalog still have reserved slots on future refreshes.
  venue.info = [symbolInfo(), ...rows];
  const instrument = (index: number) => read(bases[index] + 'USDT');
  const shared = await Promise.all(bases.map((_, i) => instrument(i)));
  assert.equal(shared.length, 251);
  assert.equal(requests(), 1);
  venue.clock += 60_000;
  await read('CLUSDT');
  await instrument(1);
  await instrument(250);
  assert.equal(requests(), 2, '刷新预热最近 250 个动态合约');
  await instrument(0);
  assert.equal(requests(), 3, '最早进入的标的需要重新读目录');
  venue.clock += 60_000;
  rows[250]!.status = 'SETTLING';
  const [bad, pinned] = await Promise.allSettled([instrument(250), read('CLUSDT')]);
  assert.ok(bad.status === 'rejected' && kind('read-failed')(bad.reason));
  assert.equal(pinned.status, 'fulfilled');
  assert.equal(requests(), 4);
  rows[250]!.status = 'TRADING';
  venue.clock += 60_000;
  await read('CLUSDT');
  assert.equal(requests(), 5);
  assert.equal((await instrument(250)).symbol, bases[250] + 'USDT');
  assert.equal(requests(), 6, '已被忘记的坏标的不随专用合约预热，显式读取后恢复');
  assert.deepEqual((await connector.account(binding(), [bases[250] + 'USDT'], { signal: signal() })).positionModes, { [bases[250] + 'USDT']: 'one-way' });
});

test('Binance 连接器：盘口优先采用服务端响应时刻 E（缺省回退 T），并拦截空盘、交叉与乱序档位', async () => {
  const { venue, connector } = setup();
  const quote = parseQuote(await connector.quote('CLUSDT', { signal: signal() }), 'binance', 'CLUSDT');
  assert.deepEqual(quote, { venue: 'binance', symbol: 'CLUSDT', bid: '70.1', ask: '70.12', sourceTime: NOW - 250, receivedAt: NOW, connectionGeneration: 0, sequence: null, complete: true });
  // 静默合约顶档 20 秒未变动（T 滞后），服务端输出时刻 E 仍新鲜时采信 E。
  venue.script('GET /fapi/v1/depth', () => json({ lastUpdateId: 1027025, E: NOW - 100, T: NOW - 20_000, bids: [['70.10', '31.0'], ['70.09', '10']], asks: [['70.12', '12.5'], ['70.13', '8']] }));
  assert.equal((await connector.quote('CLUSDT', { signal: signal() })).sourceTime, NOW - 100);
  // 缺省 E 时回退 T。
  venue.script('GET /fapi/v1/depth', () => json({ lastUpdateId: 1027026, T: NOW - 300, bids: [['70.10', '31.0']], asks: [['70.12', '12.5']] }));
  assert.equal((await connector.quote('CLUSDT', { signal: signal() })).sourceTime, NOW - 300);
  // 盘口交叉、空盘、价格乱序均按读取失败拒绝。
  for (const bad of [
    { E: NOW, bids: [['70.12', '1']], asks: [['70.12', '1']] },
    { E: NOW, bids: [], asks: [['70.12', '1']] },
    { E: NOW, bids: [['70.09', '1'], ['70.10', '1']], asks: [['70.12', '1']] },
    { E: NOW, bids: [['70.10', '1']], asks: [['70.13', '1'], ['70.12', '1']] },
  ]) {
    venue.script('GET /fapi/v1/depth', () => json(bad));
    await assert.rejects(connector.quote('CLUSDT', { signal: signal() }), kind('read-failed'));
  }
});

test('Binance 连接器：账户快照带 UID、持仓模式、两向持仓与全部活动委托（条件单算外来委托），先读委托后读持仓；身份 60 秒内复用', async () => {
  const { venue, connector } = setup();
  venue.positions = [{ symbol: 'CLUSDT', positionSide: 'BOTH', positionAmt: '-3.500', marginAsset: 'USDT', entryPrice: '70', markPrice: '70.1' }];
  venue.openOrders = [{ symbol: 'CLUSDT', orderId: 18446744073709551615n, clientOrderId: 'pa1-0123456789abcdef01234567-0', status: 'NEW' }, { symbol: 'CLUSDT', orderId: 7, clientOrderId: 'web_X1', status: 'NEW' }];
  venue.algoOrders = [{ symbol: 'CLUSDT', algoId: 55, clientAlgoId: 'x' }];
  const snapshot = parseAccountSnapshot(await connector.account(binding(), ['CLUSDT'], { signal: signal() }), 'binance');
  assert.deepEqual(snapshot, {
    venue: 'binance', accountId: '123456789', positionModes: { CLUSDT: 'one-way' }, positions: [{ symbol: 'CLUSDT', side: 'short', quantity: '3.5' }],
    openOrders: [{ symbol: 'CLUSDT', clientOrderId: 'pa1-0123456789abcdef01234567-0', remoteId: '18446744073709551615' }, { symbol: 'CLUSDT', clientOrderId: 'web_X1', remoteId: '7' }, { symbol: 'CLUSDT', clientOrderId: null, remoteId: 'algo-55' }],
    receivedAt: NOW,
  });
  const paths = venue.calls.map(call => call.path);
  assert.ok(paths.indexOf('/fapi/v1/openOrders') < paths.indexOf('/fapi/v3/positionRisk') && paths.indexOf('/fapi/v1/openAlgoOrders') < paths.indexOf('/fapi/v3/positionRisk'));
  assert.ok(venue.calls.every(call => call.path === '/fapi/v1/time' || call.apiKey === KEY));

  venue.mode = 'hedge';
  venue.positions = [{ symbol: 'CLUSDT', positionSide: 'LONG', positionAmt: '2', marginAsset: 'USDT' }, { symbol: 'CLUSDT', positionSide: 'SHORT', positionAmt: '-1', marginAsset: 'USDT' }];
  venue.openOrders = []; venue.algoOrders = [];
  const hedge = await connector.account(binding(), ['CLUSDT'], { signal: signal() });
  assert.deepEqual([hedge.positionModes, hedge.positions], [{ CLUSDT: 'hedge' }, [{ symbol: 'CLUSDT', side: 'long', quantity: '2' }, { symbol: 'CLUSDT', side: 'short', quantity: '1' }]]);
  assert.equal(venue.count('GET /api/v3/account'), 1);

  // Rows that disagree with the account's position mode, a long row with a short amount, or a foreign symbol are unreadable.
  for (const rows of [[{ symbol: 'CLUSDT', positionSide: 'BOTH', positionAmt: '1', marginAsset: 'USDT' }], [{ symbol: 'CLUSDT', positionSide: 'LONG', positionAmt: '-1', marginAsset: 'USDT' }], [{ symbol: 'BZUSDT', positionSide: 'LONG', positionAmt: '1', marginAsset: 'USDT' }]]) {
    venue.positions = rows;
    await assert.rejects(connector.account(binding(), ['CLUSDT'], { signal: signal() }), kind('read-failed'));
  }
  // Portfolio margin uses its own host and paths.
  venue.positions = [];
  await connector.account(binding({ accountMode: 'portfolio-margin' }), ['CLUSDT'], { signal: signal() });
  assert.ok(['/papi/v1/um/openOrders', '/papi/v1/um/algo/openAlgoOrders', '/papi/v1/um/positionRisk', '/papi/v1/um/accountConfig'].every(path => venue.calls.some(call => call.path === path && call.host === 'https://papi.binance.com')));
  // Only mainnet Binance bindings are served, and a missing key never reaches the network.
  const before = venue.calls.length;
  await assert.rejects(connector.account(binding({ environment: 'simulated' }), ['CLUSDT'], { signal: signal() }), kind('read-failed'));
  await assert.rejects(connector.account(binding(), ['ANTHROPIC'], { signal: signal() }), kind('read-failed'));
  assert.equal(venue.calls.length, before);
});

test('Binance 连接器：单向持仓的限价 IOC 首腿带 BOTH 与 reduceOnly，按客户订单号下单并用 RESULT 回报；发送前守卫恰在请求前调用一次', async () => {
  const { venue, connector } = setup();
  const sent: number[] = [];
  const report = parseOrderReport(await connector.place(binding(), order(), send(() => sent.push(venue.calls.length))), order());
  assert.deepEqual(report, { clientOrderId: order().clientOrderId, remoteId: '9007199254740993', symbol: 'CLUSDT', side: 'buy', quantity: '2', filledQuantity: '1', averagePrice: '70.11', status: 'expired', terminal: true, updatedAt: NOW });
  const post = venue.calls.find(call => call.method === 'POST')!;
  assert.deepEqual(sent, [venue.calls.indexOf(post)]);
  assert.deepEqual(Object.fromEntries([...post.params].filter(([name]) => !['timestamp', 'recvWindow', 'signature'].includes(name))), {
    symbol: 'CLUSDT', side: 'BUY', type: 'LIMIT', quantity: '2', price: '70.5', timeInForce: 'IOC', positionSide: 'BOTH', reduceOnly: 'false', newClientOrderId: order().clientOrderId, newOrderRespType: 'RESULT',
  });
  // The mode came from a fresh read; within 60 s a recent account read is reused instead.
  assert.equal(venue.count('GET /fapi/v1/accountConfig'), 1);
  const market = order({ clientOrderId: 'pa1-0123456789abcdef01234567-1', side: 'sell', positionSide: 'long', type: 'market', limitPrice: null, reduceOnly: true });
  const filled = parseOrderReport(await connector.place(binding(), market, send()), market);
  assert.equal(filled.status, 'filled');
  const params = venue.calls.filter(call => call.method === 'POST')[1].params;
  assert.deepEqual([params.get('type'), params.get('price'), params.get('timeInForce'), params.get('reduceOnly')], ['MARKET', null, null, 'true']);
  assert.equal(venue.count('GET /fapi/v1/accountConfig'), 1);
});

test('Binance 连接器：双向持仓用 positionSide 表达开平且不带 reduceOnly；方向与只减仓不符时不发送', async () => {
  const { venue, connector } = setup();
  venue.mode = 'hedge';
  const close = order({ side: 'sell', positionSide: 'long', reduceOnly: true });
  await assert.rejects(connector.place(binding(), close, { ...send(), positionMode: 'one-way' }), kind('not-sent'));
  assert.equal(venue.count('POST /fapi/v1/order'), 0);
  await connector.place(binding(), close, send());
  const params = venue.calls.find(call => call.method === 'POST')!.params;
  assert.deepEqual([params.get('positionSide'), params.has('reduceOnly')], ['LONG', false]);
  const openShort = order({ clientOrderId: 'pa1-0123456789abcdef01234567-2', side: 'sell', positionSide: 'short', reduceOnly: false });
  await connector.place(binding(), openShort, send());
  assert.equal(venue.calls.filter(call => call.method === 'POST')[1].params.get('positionSide'), 'SHORT');
  const posts = venue.count('POST /fapi/v1/order');
  // A close that would open the other side in hedge mode is refused locally.
  await assert.rejects(connector.place(binding(), order({ clientOrderId: 'pa1-0123456789abcdef01234567-3', side: 'buy', positionSide: 'long', reduceOnly: true }), send()), kind('not-sent'));
  // A mode read that fails before sending is not-sent.
  const fresh = setup();
  fresh.venue.script('GET /fapi/v1/accountConfig', () => json({ code: -1001, msg: 'Internal error' }, 500));
  await assert.rejects(fresh.connector.place(binding(), order(), send()), kind('not-sent'));
  assert.equal(fresh.venue.count('POST /fapi/v1/order'), 0);
  assert.equal(venue.count('POST /fapi/v1/order'), posts);
});

test('Binance 连接器：只有清单内的拒绝码算明确拒绝；其余错误码、5xx、坏应答、断线、超时与发送后中止都按结果未知', async () => {
  const cases: [string, (call: Call) => Response | Promise<Response>, string, 'price_moved'?][] = [
    ['超出价格上限', () => json({ code: -4016 }, 400), 'rejected', 'price_moved'],
    ['低于价格下限', () => json({ code: -4024 }, 400), 'rejected', 'price_moved'],
    ['价格码带交易所订单号', () => json({ code: -4016, orderId: 123 }, 400), 'uncertain'],
    ['价格码带成交', () => json({ code: -4016, executedQty: '1' }, 400), 'uncertain'],
    ['价格码带另一客户单号', () => json({ code: -4024, clientOrderId: 'other' }, 400), 'uncertain'],
    ['价格精度错误', () => json({ code: -4014 }, 400), 'rejected'],
    ['5xx 带价格码', () => json({ code: -4016 }, 502), 'uncertain'],
    ['保证金不足', () => json({ code: -2019, msg: 'Margin is insufficient.' }, 400), 'rejected'],
    ['限流 429 -1003', () => json({ code: -1003, msg: 'Too many requests' }, 429), 'uncertain'],
    ['限流 400 -1003', () => json({ code: -1003, msg: 'Too many requests' }, 400), 'uncertain'],
    ['下单限频 -1015', () => json({ code: -1015, msg: 'Too many new orders' }, 400), 'uncertain'],
    ['服务繁忙 -1008', () => json({ code: -1008, msg: 'Server is currently overloaded with other requests.' }, 400), 'uncertain'],
    ['403 带拒绝码', () => json({ code: -2019, msg: 'WAF or gateway' }, 403), 'uncertain'],
    ['408 带拒绝码', () => json({ code: -2019, msg: 'Request Timeout' }, 408), 'uncertain'],
    ['418 IP 封禁带拒绝码', () => json({ code: -1003, msg: 'IP banned' }, 418), 'uncertain'],
    ['429 带时间戳码不重发', () => json({ code: -1021, msg: 'Timestamp' }, 429), 'uncertain'],
    ['清单外错误码', () => json({ code: -1007, msg: 'Timeout waiting for response from backend server.' }, 408), 'uncertain'],
    ['重复客户订单号', () => json({ code: -4116, msg: 'ClientOrderId is duplicated.' }, 400), 'uncertain'],
    ['服务端错误', () => json({ code: -1001, msg: 'Internal error' }, 503), 'uncertain'],
    ['5xx 带拒绝码', () => json({ code: -2019, msg: 'x' }, 502), 'uncertain'],
    ['无错误码的 4xx', () => new Response('<html>blocked</html>', { status: 403 }), 'uncertain'],
    ['成功码但不是委托', () => json({ ok: true }), 'uncertain'],
    ['回报客户订单号不同', call => json({ orderId: 1, symbol: 'CLUSDT', status: 'NEW', clientOrderId: 'other', price: '70.5', avgPrice: '0', origQty: '2', executedQty: '0', timeInForce: 'IOC', type: 'LIMIT', reduceOnly: false, side: 'BUY', positionSide: 'BOTH', updateTime: NOW, x: call.path }), 'uncertain'],
    ['断线', () => { throw new TypeError('fetch failed'); }, 'uncertain'],
    ['重定向', () => new Response(null, { status: 302, headers: { location: 'https://example.invalid' } }), 'uncertain'],
  ];
  for (const [label, reply, expected, reasonCode] of cases) {
    const { venue, connector } = setup();
    venue.script('POST /fapi/v1/order', reply);
    await assert.rejects(connector.place(binding(), order(), send()),
      (error: unknown) => error instanceof VenueError && error.kind === expected && error.reasonCode === reasonCode, label);
    assert.equal(venue.count('POST /fapi/v1/order'), 1, `${label}：绝不重发`);
  }
  // Cancel of an order the venue no longer knows (already filled) is not a refusal: it stays uncertain and is re-read.
  const { connector } = setup();
  await assert.rejects(connector.cancel(binding(), order(), send()), kind('uncertain'));
});

test('Binance 连接器：发送前守卫拒绝或已取消时不发出请求，报未发送；超时与发送后中止报结果未知；读请求的任何失败只是读取失败', async () => {
  const { venue, connector, credentials } = setup({ timeoutMs: 150 });
  await connector.account(binding(), ['CLUSDT'], { signal: signal() });
  const posts = () => venue.count('POST /fapi/v1/order');
  await assert.rejects(connector.place(binding(), order(), send(() => { throw new Error('租约已丢失'); })), kind('not-sent'));
  const aborted = new AbortController(); aborted.abort();
  await assert.rejects(connector.place(binding(), order(), { signal: aborted.signal, beforeSend: () => undefined }), kind('not-sent'));
  await assert.rejects(connector.place(binding(), order({ clientOrderId: 'bad id' }), send()), kind('not-sent'));
  await assert.rejects(connector.place(binding(), order({ symbol: 'BTCUSDT' }), send()), kind('not-sent'));
  await assert.rejects(connector.place(binding(), order({ type: 'market', limitPrice: null, timeInForce: 'gtc' }), send()), kind('not-sent'));
  credentials.value = null;
  await assert.rejects(connector.place(binding({ credentialVersion: 2 }), order(), send()), kind('not-sent'));
  // A key that cannot be a header value is refused before anything leaves.
  for (const value of [{ apiKey: 'bad key', apiSecret: SECRET }, { apiKey: KEY, apiSecret: 'two\nlines' }]) {
    credentials.value = value;
    const before = venue.calls.length;
    await assert.rejects(connector.place(binding({ credentialVersion: 3 }), order(), send()), kind('not-sent'));
    assert.equal(venue.calls.length, before, '连持仓模式也不读');
  }
  credentials.value = { apiKey: KEY, apiSecret: SECRET };
  assert.equal(posts(), 0);

  // A request that never answers times out as uncertain, and so does an abort after it left.
  venue.script('POST /fapi/v1/order', () => new Promise<Response>(() => undefined));
  await assert.rejects(connector.place(binding(), order(), send()), kind('uncertain'));
  const controller = new AbortController();
  venue.script('POST /fapi/v1/order', () => { setTimeout(() => controller.abort(), 5); return new Promise<Response>(() => undefined); });
  await assert.rejects(connector.place(binding(), order(), { signal: controller.signal, beforeSend: () => undefined }), kind('uncertain'));
  venue.script('DELETE /fapi/v1/order', () => new Promise<Response>(() => undefined));
  await assert.rejects(connector.cancel(binding(), order(), send()), kind('uncertain'));
  assert.equal(posts(), 2);

  for (const reply of [() => json({ code: -2019, msg: 'x' }, 400), () => json({ code: -1001, msg: 'x' }, 500), () => new Promise<Response>(() => undefined)]) {
    venue.script('GET /fapi/v1/order', reply);
    await assert.rejects(connector.query(binding(), order(), { signal: signal() }), kind('read-failed'));
  }
});

test('Binance 连接器：时间戳被拒时同步一次时钟后用同一客户订单号重发一次，重发前再过一次守卫；再被拒或同步失败按明确拒绝', async () => {
  const { venue, connector } = setup();
  await connector.account(binding(), ['CLUSDT'], { signal: signal() });
  venue.serverSkew = 20_000;
  let guards = 0;
  const report = await connector.place(binding(), order(), send(() => { guards++; }));
  assert.equal(report.clientOrderId, order().clientOrderId);
  const posts = venue.calls.filter(call => call.method === 'POST');
  assert.equal(posts.length, 2);
  assert.equal(guards, 2);
  assert.equal(posts[0].params.get('newClientOrderId'), posts[1].params.get('newClientOrderId'));
  assert.equal(venue.count('GET /fapi/v1/time'), 1);
  // Later requests use the synced offset without another refusal.
  await connector.query(binding(), order(), { signal: signal() });
  assert.equal(venue.count('GET /fapi/v1/time'), 1);

  const twice = setup();
  await twice.connector.account(binding(), ['CLUSDT'], { signal: signal() });
  const refuse = () => json({ code: -1021, msg: 'Timestamp outside recvWindow' }, 400);
  twice.venue.script('POST /fapi/v1/order', refuse, refuse);
  await assert.rejects(twice.connector.place(binding(), order(), send()), kind('rejected'));
  assert.equal(twice.venue.count('POST /fapi/v1/order'), 2);

  const noClock = setup();
  await noClock.connector.account(binding(), ['CLUSDT'], { signal: signal() });
  noClock.venue.script('POST /fapi/v1/order', refuse);
  noClock.venue.script('GET /fapi/v1/time', () => json({ code: -1001, msg: 'x' }, 500));
  await assert.rejects(noClock.connector.place(binding(), order(), send()), kind('rejected'));
  // A guard that refuses the resend leaves the first refusal as the answer.
  const guarded = setup();
  await guarded.connector.account(binding(), ['CLUSDT'], { signal: signal() });
  guarded.venue.script('POST /fapi/v1/order', refuse);
  let calls = 0;
  await assert.rejects(guarded.connector.place(binding(), order(), send(() => { if (++calls > 1) throw new Error('租约已丢失'); })), kind('rejected'));
  assert.equal(guarded.venue.count('POST /fapi/v1/order'), 1);
});

test('#218 Binance 校时期间凭据被移除或同 Key 的密钥变更，查单与撤单不跨身份重发', async () => {
  for (const read of [true, false]) {
    for (const removed of [true, false]) {
      const { connector, credentials, venue } = setup();
      const route = read ? 'GET /fapi/v1/order' : 'DELETE /fapi/v1/order';
      venue.script(route, () => json({ code: -1021, msg: 'Timestamp outside recvWindow' }, 400));
      venue.script('GET /fapi/v1/time', () => {
        if (removed) credentials.value = null;
        else credentials.value!.apiSecret = 'rotated-secret';
        return json({ serverTime: venue.clock });
      });
      const attempt = read ? connector.query(binding(), order(), { signal: signal() }) : connector.cancel(binding(), order(), send());
      await assert.rejects(attempt, kind(read ? 'read-failed' : 'rejected'));
      assert.equal(venue.count('GET /fapi/v1/time'), 1);
      assert.equal(venue.count(route), 1);
    }
  }
});

test('Binance 零成交 IOC 区分正常到期与自成交保护', async () => {
  const { venue, connector } = setup(), request = order();
  await connector.place(binding(), request, send());
  const row = venue.orders.get(request.clientOrderId)!;
  for (const [status, reasonCode] of [['EXPIRED', undefined], ['EXPIRED_IN_MATCH', 'non_ioc']] as const) {
    Object.assign(row, { status, executedQty: '0', avgPrice: '0' });
    const report = parseOrderReport(await connector.query(binding(), request, { signal: signal() }), request);
    assert.deepEqual([report.status, report.reasonCode], ['expired', reasonCode], status);
  }
});

for (const result of ['成交', '部分成交', '仍在挂', '查无', '超时', '旧终态', '异号', '异主'] as const) {
  test(`Binance 零成交撤单须按原交易所编号复核（${result}），只撤一次`, async () => {
    const { venue, connector } = setup();
    const request = order({ timeInForce: 'gtc' });
    const { remoteId } = await connector.place(binding(), request, send());
    const zero = { ...venue.orders.get(request.clientOrderId)!, status: 'CANCELED', executedQty: '0', avgPrice: '0', cumQuote: '0' };
    venue.script('DELETE /fapi/v1/order', () => json(zero));
    venue.script('GET /fapi/v1/order', () => {
      if (result === '查无') return json({ code: -2013, msg: 'Missing' }, 400);
      if (result === '超时') throw new DOMException('timeout', 'TimeoutError');
      if (result === '旧终态') return json({ ...zero, updateTime: NOW - 1 });
      if (result === '异号') return json({ ...zero, orderId: 55 });
      if (result === '异主') return json({ ...zero, clientOrderId: 'foreign' });
      if (result === '仍在挂') return json({ ...zero, status: 'NEW' });
      const full = result === '成交';
      return json({ ...zero, status: full ? 'FILLED' : 'PARTIALLY_FILLED', executedQty: full ? '2' : '1',
        avgPrice: '70', cumQuote: full ? '140' : '70', updateTime: NOW + 1 });
    });
    const pending = connector.cancel(binding(), request, send());
    if (result === '异主') await assert.rejects(pending, OrderOwnerConflict);
    else {
      const report = await pending;
      const expected = result === '成交' ? ['filled', true, '2'] : result === '部分成交' ? ['partially-filled', false, '1']
        : result === '仍在挂' ? ['new', false, '0'] : ['acknowledged', false, '0'];
      assert.deepEqual([report.status, report.terminal, report.filledQuantity], expected);
      assert.equal(report.remoteId, remoteId);
    }
    const calls = venue.calls.filter(call => call.path === '/fapi/v1/order');
    assert.deepEqual(calls.map(call => call.method), ['POST', 'DELETE', 'GET']);
    assert.equal(calls.at(-1)!.params.get('orderId'), remoteId);
  });
}

test('Binance 撤单证据在查单前同步保存，过时正量保留下限', async () => {
  const { venue, connector } = setup();
  const request = order({ timeInForce: 'gtc' });
  const { remoteId } = await connector.place(binding(), request, send());
  const zero = { ...venue.orders.get(request.clientOrderId)!, status: 'EXPIRED_IN_MATCH', executedQty: '0', avgPrice: '0', cumQuote: '0', updateTime: NOW };
  const observed: string[] = [];
  venue.script('DELETE /fapi/v1/order', () => json(zero));
  venue.script('GET /fapi/v1/order', () => {
    observed.push('GET');
    return json({ ...zero, status: 'PARTIALLY_FILLED', executedQty: '1', avgPrice: '70', cumQuote: '70', updateTime: NOW - 1 });
  });
  const report = await connector.cancel(binding(), request, { ...send(), onCancelEvidence: r => observed.push(`${r.remoteId}:${r.filledQuantity}:${r.reasonCode ?? '-'}`) });
  assert.deepEqual(observed, [`${remoteId}:0:non_ioc`, 'GET', `${remoteId}:1:-`]);
  assert.equal(report.terminal, false);
});

test('Binance 撤余：保留自成交保护原因，已成交部分不被空答覆盖', async () => {
  for (const partial of [false, true]) {
    const { venue, connector } = setup();
    const request = order({ timeInForce: 'gtc' });
    const { remoteId } = await connector.place(binding(), request, send());
    const row = { ...venue.orders.get(request.clientOrderId)!, status: 'CANCELED', executedQty: partial ? '1' : '0',
      avgPrice: partial ? '70' : '0', cumQuote: partial ? '70' : '0' };
    venue.script('DELETE /fapi/v1/order', () => json(partial ? row : { ...row, status: 'EXPIRED_IN_MATCH' }));
    venue.script('GET /fapi/v1/order', () => json(row));
    const report = parseOrderReport(await connector.cancel(binding(), request, { ...send(), remoteId }), request, remoteId);
    assert.equal(report.terminal, true);
    assert.equal(report.filledQuantity, partial ? '1' : '0');
    assert.equal(report.reasonCode, partial ? undefined : 'non_ioc');
    assert.equal(venue.count('GET /fapi/v1/order'), partial ? 0 : 1);
  }
});

test('Binance 连接器：按客户订单号查单与撤单；查无返回 null；回报与请求身份不符时读取失败', async () => {
  const { venue, connector } = setup();
  assert.equal(await connector.query(binding(), order(), { signal: signal() }), null);
  const resting = order({ timeInForce: 'gtc' });
  await connector.place(binding(), resting, send());
  venue.orders.get(resting.clientOrderId)!.status = 'NEW';
  venue.orders.get(resting.clientOrderId)!.executedQty = '0';
  venue.orders.get(resting.clientOrderId)!.avgPrice = '0.00';
  const open = parseOrderReport(await connector.query(binding(), resting, { signal: signal() }), resting);
  assert.deepEqual([open.status, open.terminal, open.averagePrice, open.filledQuantity], ['new', false, null, '0']);
  const query = venue.calls.filter(call => call.path === '/fapi/v1/order' && call.method === 'GET').at(-1)!;
  assert.deepEqual([query.params.get('symbol'), query.params.get('origClientOrderId')], ['CLUSDT', resting.clientOrderId]);
  const canceled = parseOrderReport(await connector.cancel(binding(), resting, send()), resting);
  assert.deepEqual([canceled.status, canceled.terminal], ['canceled', true]);
  // The same client id with another price, side or time in force is not this order.
  for (const other of [order({ timeInForce: 'gtc', limitPrice: '70.6' }), order({ timeInForce: 'ioc' }), order({ timeInForce: 'gtc', quantity: '3' })]) {
    await assert.rejects(connector.query(binding(), other, { signal: signal() }), kind('read-failed'));
  }
  venue.orders.get(resting.clientOrderId)!.executedQty = '1';
  venue.orders.get(resting.clientOrderId)!.avgPrice = '0';
  await assert.rejects(connector.query(binding(), resting, { signal: signal() }), kind('read-failed'));
});

test('Binance 标准与组合账户按已知 orderId 查撤，即使客户号已指向另一单也只撤原单', async () => {
  for (const [accountMode, path] of [['standard', '/fapi/v1/order'], ['portfolio-margin', '/papi/v1/um/order']] as const) {
    const { venue, connector } = setup();
    const account = binding({ accountMode }), request = order({ timeInForce: 'gtc' });
    const { remoteId } = await connector.place(account, request, send());
    const original = venue.orders.get(request.clientOrderId)!;
    Object.assign(original, { status: 'NEW', executedQty: '0', avgPrice: '0' });
    const other = { ...original, orderId: venue.nextOrderId++, status: 'NEW' };
    venue.orders.set(remoteId, original);
    venue.orders.set(request.clientOrderId, other);
    const lookup = { signal: signal(), remoteId, positionMode: 'one-way' as const };
    // Binance assigns order IDs per symbol. Another symbol can legitimately use the same number for another client.
    venue.script('GET ' + path, () => json({ ...original, symbol: 'BZUSDT', clientOrderId: 'someone-else' }));
    await assert.rejects(connector.query(account, request, lookup), error => kind('read-failed')(error) && !(error instanceof OrderOwnerConflict));
    assert.equal((await connector.query(account, request, lookup))?.remoteId, remoteId);
    venue.script('GET ' + path, () => json(other), () => json({ ...original, clientOrderId: 'someone-else' }), () => json({ ...original, positionSide: 'LONG' }));
    await assert.rejects(connector.query(account, request, lookup), kind('read-failed'));
    await assert.rejects(connector.query(account, request, lookup), OrderOwnerConflict);
    await assert.rejects(connector.query(account, request, lookup), kind('read-failed'));
    const cancel = { ...send(), remoteId, positionMode: 'one-way' as const };
    venue.script('DELETE ' + path, () => json({ ...original, positionSide: 'LONG', status: 'CANCELED' }));
    await assert.rejects(connector.cancel(account, request, cancel), kind('uncertain'));
    const canceled = await connector.cancel(account, request, cancel);
    assert.deepEqual([canceled.remoteId, canceled.status, original.status, other.status], ['9007199254740993', 'canceled', 'CANCELED', 'NEW']);
    const calls = venue.calls.filter(call => call.path === path && call.method !== 'POST');
    assert.deepEqual(calls.map(call => call.method), ['GET', 'GET', 'GET', 'GET', 'GET', 'DELETE', 'DELETE', 'GET']);
    for (const { params } of calls) assert.deepEqual([params.get('symbol'), params.get('orderId'), params.has('origClientOrderId')], ['CLUSDT', remoteId, false]);
  }
});

test('Binance 连接器：执行器不混用真实与模拟传输：实盘里的模拟连接器、模拟环境里的真实连接器都拒绝', () => {
  const h = createHarness();
  try {
    const { connector } = setup();
    assert.equal(connector.capabilities.transport, 'live');
    assert.throws(() => createExecutor({ store: h.store, connectors: [connector, h.bybit], environment: 'mainnet', notionalLimits: { perJob: '100', totalOpen: '500' } }),
      (error: unknown) => error instanceof ContractError && error.code === 'live_transport_refused');
    assert.throws(() => createExecutor({ store: h.store, connectors: [connector] }),
      (error: unknown) => error instanceof ContractError && error.code === 'live_transport_refused');
  } finally { h.dispose(); }
});

test('Binance 连接器：只挂单发 GTX、回报按 GTX 核对；会立即成交时 -5022 记为拒单；市价单不能只挂单', async () => {
  const { venue, connector } = setup();
  const posted = order({ timeInForce: 'gtx' });
  const report = parseOrderReport(await connector.place(binding(), posted, send()), posted);
  assert.equal(report.clientOrderId, posted.clientOrderId);
  assert.equal(venue.calls.find(call => call.method === 'POST')!.params.get('timeInForce'), 'GTX');
  assert.equal(connector.capabilities.postOnly, true);
  venue.script('POST /fapi/v1/order', () => json({ code: -5022, msg: 'Due to the order could not be executed as maker, the Post Only order will be rejected.' }, 400));
  await assert.rejects(connector.place(binding(), order({ clientOrderId: 'pa1-0123456789abcdef01234567-0r1', timeInForce: 'gtx' }), send()), kind('rejected'));
  const posts = venue.count('POST /fapi/v1/order');
  await assert.rejects(connector.place(binding(), order({ type: 'market', limitPrice: null, timeInForce: 'gtx' }), send()), kind('not-sent'));
  assert.equal(venue.count('POST /fapi/v1/order'), posts);
});

test('Binance 连接器（P1-8）：开启 allowMultiplierCrypto 时可正常读取 1000* 倍数合约盘口', async () => {
  const venue = new FakeBinance();
  const connector = createBinanceConnector({
    credentials: () => ({ apiKey: KEY, apiSecret: SECRET }),
    fetchImpl: async (url, init) => {
      if (String(url).includes('/fapi/v1/depth') && String(url).includes('symbol=1000PEPEUSDT')) {
        return json({ E: venue.clock, T: venue.clock, bids: [['0.0101', '500']], asks: [['0.0102', '500']] });
      }
      return venue.fetch(url, init);
    },
    now: () => venue.clock,
    nativeSpreads: true,
    allowMultiplierCrypto: true,
  });
  const q = await connector.quote('1000PEPEUSDT', { signal: signal() });
  assert.deepEqual([q.symbol, q.bid, q.ask], ['1000PEPEUSDT', '0.0101', '0.0102']);
});

test('Binance 写请求收到 -1021 时间戳错误但响应夹带 orderId 时按结果未知拦截，禁止自动重发', async () => {
  const { venue, connector } = setup();
  await connector.account(binding(), ['CLUSDT'], { signal: signal() });
  venue.script('POST /fapi/v1/order', () => json({ code: -1021, msg: 'Timestamp outside recvWindow', orderId: 987654 }, 400));
  await assert.rejects(connector.place(binding(), order(), send()), kind('uncertain'));
  assert.equal(venue.count('POST /fapi/v1/order'), 1, '夹带订单证据的异常时间戳响应不得重发');
  assert.equal(venue.count('GET /fapi/v1/time'), 0);
});

test('Binance 写请求拒单核验与校时凭据轮换拦截：已知拒单码对照、空对象拒绝、分页游标环检测', async () => {
  assert.equal(isPlainCodeMsgRefusal({}), false, '缺少整数 code 的空对象不得判定为明确拒单');
  assert.equal(isPlainCodeMsgRefusal({ code: -2019, msg: 'Margin is insufficient.' }), true);
  assert.equal(isPlainCodeMsgRefusal({ code: -2019, msg: 'Margin is insufficient.', orderId: 123 }), false);

  const guard = createPageCursorGuard();
  guard('cursor-a', 1);
  guard('cursor-b', 1);
  assert.throws(() => guard('cursor-a', 1), /游标重复/, 'A->B->A 多步游标环必须被阻断');
  assert.throws(() => guard('cursor-c', 0), /空页/, '空页仍有下一页必须被阻断');

  // 真实 KNOWN_REJECTIONS(-2019)：纯 { code, msg } 判 rejected，夹带 orderId 判 uncertain
  const plain = setup();
  await plain.connector.account(binding(), ['CLUSDT'], { signal: signal() });
  plain.venue.script('POST /fapi/v1/order', () => json({ code: -2019, msg: 'Margin is insufficient.' }, 400));
  await assert.rejects(plain.connector.place(binding(), order(), send()), kind('rejected'));

  const tainted = setup();
  await tainted.connector.account(binding(), ['CLUSDT'], { signal: signal() });
  tainted.venue.script('POST /fapi/v1/order', () => json({ code: -2019, msg: 'Margin is insufficient.', orderId: 555 }, 400));
  await assert.rejects(tainted.connector.place(binding(), order(), send()), kind('uncertain'));

  // -1021 校时期间 apiSecret 轮换 -> 重发前守卫拦截为 rejected，绝不发出第二次写请求
  const rotated = setup();
  await rotated.connector.account(binding(), ['CLUSDT'], { signal: signal() });
  rotated.venue.script('POST /fapi/v1/order', () => json({ code: -1021, msg: 'Timestamp outside recvWindow' }, 400));
  rotated.venue.script('GET /fapi/v1/time', () => {
    rotated.credentials.value = { apiKey: KEY, apiSecret: 'rotated-secret' };
    return json({ serverTime: NOW + 15_000 });
  });
  await assert.rejects(rotated.connector.place(binding(), order(), send()), kind('rejected'));
  assert.equal(rotated.venue.count('POST /fapi/v1/order'), 1, '校时期间凭据轮换后不得重发写请求');
});

test('P2-14/P2-20 Binance：-4061 失效持仓模式缓存，-1021 重试 beforeSend 保留 reasonCode，updateTime=0 回落 time', async () => {
  // P2-14: -4061 持仓方向不符拒单后失效 modes 缓存，下次调用重查 accountConfig
  {
    const { venue, connector } = setup();
    await connector.account(binding(), ['CLUSDT'], { signal: signal() });
    const dualBefore = venue.count('GET /fapi/v1/accountConfig');
    venue.script('POST /fapi/v1/order', () => json({ code: -4061, msg: 'Order position side does not match user setting.' }, 400));
    await assert.rejects(connector.place(binding(), order(), send()), kind('rejected'));
    await connector.place(binding(), order({ clientOrderId: 'pa1-0123456789abcdef01234567-1' }), send());
    assert.equal(venue.count('GET /fapi/v1/accountConfig'), dualBefore + 1, '-4061 后必须失效并重查持仓模式');
  }

  // P2-20a: -1021 校时重试第 2 次被 beforeSend 拦截带 reasonCode 时，不得丢失 reasonCode
  {
    const { venue, connector } = setup();
    await connector.account(binding(), ['CLUSDT'], { signal: signal() });
    venue.script('POST /fapi/v1/order', () => json({ code: -1021, msg: 'Timestamp outside recvWindow' }, 400));
    let beforeCalls = 0;
    await assert.rejects(
      connector.place(binding(), order(), send(() => {
        beforeCalls++;
        if (beforeCalls === 2) throw new VenueError('not-sent', 'pre-send gate transient', { reasonCode: 'pre_send_transient' });
      })),
      (err: unknown) => err instanceof VenueError && err.kind === 'rejected' && err.reasonCode === 'pre_send_transient',
    );
    assert.equal(venue.count('POST /fapi/v1/order'), 1);
  }

  // P2-20b: updateTime 为 0 时回落到 time
  {
    const { venue, connector } = setup();
    const req = order();
    const placed = await connector.place(binding(), req, send());
    venue.script('GET /fapi/v1/order', () => new Response(JSON.stringify({
      orderId: placed.remoteId, symbol: req.symbol, status: 'FILLED', clientOrderId: req.clientOrderId,
      price: req.limitPrice, avgPrice: req.limitPrice, origQty: req.quantity, executedQty: req.quantity, timeInForce: 'IOC', type: 'LIMIT',
      reduceOnly: req.reduceOnly, side: 'BUY', positionSide: 'BOTH', updateTime: 0, time: NOW - 456,
    }), { status: 200, headers: { 'content-type': 'application/json' } }));
    const queried = await connector.query(binding(), req, { signal: signal(), remoteId: placed.remoteId });
    assert.equal(queried?.updatedAt, NOW - 456);
  }
});

test('binance FOK 限价发单与原号核对均验证有效方式，拒绝市价 FOK', async () => {
  const { venue, connector } = setup();
  venue.fillAll = true;
  const request = order({ timeInForce: 'fok' });
  const report = await connector.place(binding(), request, send());
  assert.equal(venue.calls.find(call => call.method === 'POST')!.params.get('timeInForce'), 'FOK');
  assert.equal(report.status, 'filled');
  const options = { signal: signal(), remoteId: report.remoteId };
  assert.equal((await connector.query(binding(), request, options))?.filledQuantity, request.quantity);
  await assert.rejects(connector.query(binding(), { ...request, timeInForce: 'ioc' }, options), kind('read-failed'));
  await assert.rejects(connector.place(binding(), { ...request, type: 'market', limitPrice: null }, send()), kind('not-sent'));
});

test('Binance -5021 仅识别纯 FOK 拒单，冲突的订单、非 FOK 和 5xx 仍待核', async () => {
  for (const [status, tif, extra, refusal] of [[400,'fok',{},true], [400,'ioc',{},false], [502,'fok',{},false],
    [400,'fok',{ orderId: 1 },false], [400,'fok',{ executedQty: '1' },false]] as const) {
    const { venue, connector } = setup();
    venue.script('POST /fapi/v1/order', () => json({ code: -5021, msg: 'FOK order rejected', ...extra }, status));
    await assert.rejects(connector.place(binding(), order({ timeInForce: tif }), send()), (e: unknown) =>
      e instanceof VenueError && (refusal ? e.kind === 'rejected' && e.reasonCode === 'price_moved' : e.kind === 'uncertain'));
  }
});

test('P2-13 Binance account()：多步请求耗时推进时钟时，receivedAt 取入口 startedAt 保守时刻', async () => {
  let clock = NOW;
  const venue = new FakeBinance();
  venue.clock = clock;
  const connector = createBinanceConnector({
    credentials: () => ({ apiKey: KEY, apiSecret: SECRET }),
    fetchImpl: async (url, init) => {
      clock += 1_500;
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
