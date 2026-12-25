import assert from 'node:assert/strict';
import test from 'node:test';
import { OrderOwnerConflict } from '../src/connector.ts';
import { ShapeError } from '../src/live/values.ts';
import {
  VenueClientError,
  createBinanceClient,
  createBitgetClient,
  createOkxClient,
  redactSecrets,
  type PlaceOrderInput,
  type UtaOrderIdentity,
} from '../src/exdiv-arb/bitget-koru/clients.ts';
import { BitgetKoruError, KORU_SYMBOL, SKHYNIX_SYMBOL, SKHY_SYMBOL, type ContractRule } from '../src/exdiv-arb/bitget-koru/types.ts';
import { createFakeBitgetKoruHarness } from './helpers/fake-bitget-koru.ts';
import { createBitgetKoruMarket, normalizeUtaTiers } from '../src/exdiv-arb/bitget-koru/market.ts';
import { detectFundingTrap } from '../src/exdiv-arb/bitget-koru/pricing.ts';

const credentials = { apiKey: 'fake-key', apiSecret: 'fake-secret', passphrase: 'fake-pass' };

for (const venue of ['bitget', 'binance'] as const) {
  const createClient = venue === 'bitget' ? createBitgetClient : createBinanceClient;
  const input: PlaceOrderInput = {
    symbol: KORU_SYMBOL, clOrdId: 'original', orderType: 'market', price: '99', qty: '2',
    side: venue === 'bitget' ? 'buy' : 'sell', reduceOnly: false, posMode: 'one-way',
  };

  test(`${venue} 市价按原号开平三合约，不传限价或时效，标准和统一账户双向按仓位方向只减`, async () => {
    const signal = AbortSignal.timeout(5000);
    const modes = venue === 'binance' ? ['standard', 'portfolio-margin'] as const : ['standard'] as const;
    for (const mode of modes) for (const posMode of ['one-way', 'hedge'] as const) {
      if (venue === 'bitget' && posMode === 'hedge') continue;
      const h = createFakeBitgetKoruHarness();
      h.venues[venue].posMode = posMode;
      h.venues.binance.uta = mode === 'portfolio-margin';
      const requests: string[] = [];
      const market = createBitgetKoruMarket({ fetchImpl: h.fetch, now: h.now });
      let spec: ContractRule | null = null;
      const client = createClient({ now: h.now, currentMarketRule: () => spec, fetchImpl: (url, init) => {
        requests.push(new URL(url).pathname);
        return h.fetch(url, init);
      } });
      assert.equal((await client.verifyCredentials(credentials, signal, mode)).posMode, posMode);
      if (venue === 'binance') {
        assert.equal((await client.readTiers(credentials, KORU_SYMBOL, signal, mode)).source, 'venue');
        assert.equal(requests.at(-1), mode === 'standard' ? '/fapi/v1/leverageBracket' : '/papi/v1/um/leverageBracket');
      }
      for (const symbol of [KORU_SYMBOL, SKHYNIX_SYMBOL, SKHY_SYMBOL]) {
        const leg = await market.fetchLeg(venue, symbol, signal);
        spec = leg.spec;
        assert.equal(spec?.maxQuantity, '100000');
        assert.equal(spec?.marketMaxQuantity, venue === 'bitget' ? '50000' : '25000');
        const long = (symbol === KORU_SYMBOL) === (venue === 'bitget');
        for (const reduceOnly of [false, true]) {
          const side = long !== reduceOnly ? 'buy' : 'sell';
          const clOrdId = `client${h.orders.length}`;
          const placed = await client.placeOrder(credentials, { ...input, symbol, clOrdId, side, reduceOnly, posMode }, { signal, mode });
          assert.equal(placed.kind, 'accepted');
          const body = h.placedRequests.at(-1)!.body;
          assert.equal('price' in body || 'force' in body || 'timeInForce' in body, false);
          if (venue === 'bitget') {
            assert.equal(body.orderType, 'market');
            assert.equal(body.side, side);
            assert.equal(body.reduceOnly, reduceOnly ? 'YES' : 'NO');
            assert.equal('tradeSide' in body, false);
          } else {
            assert.equal(requests.at(-1), mode === 'standard' ? '/fapi/v1/order' : '/papi/v1/um/order');
            assert.equal(body.type, 'MARKET');
            assert.equal(body.side, side.toUpperCase());
            assert.equal(body.reduceOnly, posMode === 'hedge' ? undefined : String(reduceOnly));
            assert.equal(body.positionSide, posMode === 'hedge' ? (long ? 'LONG' : 'SHORT') : undefined);
          }
          const detail = await client.queryOrder(credentials, { symbol, clOrdId }, signal, mode);
          assert.deepEqual([detail?.ordId, detail?.orderType, detail?.tif, detail?.price, detail?.filledQty, detail?.reduceOnly],
            [placed.ordId, 'market', 'market', '0', '2', reduceOnly]);
          const fills = await client.readOrderFills(credentials, { symbol, ordId: placed.ordId }, signal, mode);
          assert.deepEqual(fills.map(f => [f.side, f.qty, f.price]), [[side, '2', side === 'buy' ? leg.bestAsk : leg.bestBid]]);
          const positions = await client.readPositions(credentials, posMode, signal, mode);
          assert.deepEqual(positions.map(p => p.signedQty), reduceOnly ? [] : [long ? '2' : '-2']);
        }
      }
    }
  });

  test(`${venue} 市价缺规格、限额异常、步长不符或方向错配均不送单，限价单独保留`, async () => {
    const signal = AbortSignal.timeout(5000);
    const h = createFakeBitgetKoruHarness();
    let spec: ContractRule | null = null;
    const client = createClient({ fetchImpl: h.fetch, now: h.now, currentMarketRule: () => spec });
    const place = (changes: Partial<PlaceOrderInput> = {}) => client.placeOrder(credentials, { ...input, ...changes }, { signal });
    assert.equal((await place()).kind, 'not-sent');
    for (const variant of ['missing', 'zero', 'ok']) {
      const market = createBitgetKoruMarket({ now: h.now, fetchImpl: async (url, init) => {
        const res = await h.fetch(url, init);
        if (!url.includes(venue === 'bitget' ? '/market/contracts?' : '/exchangeInfo')) return res;
        const data = await res.json() as { data: Record<string, unknown>[]; symbols: { filters: Record<string, unknown>[] }[] };
        const max = variant === 'missing' ? undefined : variant === 'zero' ? '0' : '2';
        if (venue === 'bitget') Object.assign(data.data[0], { maxMarketOrderQty: max });
        else Object.assign(data.symbols[0].filters.find(f => f.filterType === 'MARKET_LOT_SIZE')!, { minQty: '0.5', stepSize: '0.25', maxQty: max });
        return Response.json(data);
      } });
      spec = (await market.fetchLeg(venue, KORU_SYMBOL, signal)).spec;
      assert.equal(spec?.maxQuantity, '100000');
      if (variant !== 'ok') {
        assert.deepEqual([spec?.marketQuantityStep, spec?.marketMinQuantity, spec?.marketMaxQuantity], [undefined, undefined, undefined]);
        assert.equal((await place()).kind, 'not-sent');
      }
    }
    for (const qty of ['0', '0.001', '1.999', '2.01', ...(venue === 'binance' ? ['0.25', '1.1'] : [])]) {
      assert.equal((await place({ qty })).kind, 'not-sent');
    }
    assert.equal((await place({ reduceOnly: true })).kind, 'not-sent');
    if (venue === 'bitget') assert.equal((await place({ posMode: 'hedge' })).kind, 'not-sent');
    assert.equal(h.placedRequests.length, 0);
    assert.equal((await place()).kind, 'accepted');
    spec = null;
    assert.equal((await place({ clOrdId: 'maker', orderType: 'post_only', qty: '5' })).kind, 'accepted');
  });

  test(`${venue} 市价参考价与逐笔分离，负数、畸形、冒充限价及只挂单回显一律拦截`, async () => {
    const signal = AbortSignal.timeout(5000);
    const h = createFakeBitgetKoruHarness();
    const spec = (await createBitgetKoruMarket({ fetchImpl: h.fetch, now: h.now }).fetchLeg(venue, KORU_SYMBOL, signal)).spec;
    const client = createClient({ fetchImpl: h.fetch, now: h.now, currentMarketRule: () => spec });
    const placed = await client.placeOrder(credentials, input, { signal });
    assert.equal(placed.kind, 'accepted');
    const query = () => client.queryOrder(credentials, { symbol: KORU_SYMBOL, ordId: placed.ordId, clOrdId: input.clOrdId }, signal);
    const o = h.orders[0];
    for (const price of ['', '0', '99.992']) {
      o.price = price;
      const detail = await query();
      assert.equal(detail?.price, '0');
      assert.equal(Number(detail?.avgPx), Number(o.avgPx));
    }
    for (const price of ['-1', 'garbled']) {
      o.price = price;
      await assert.rejects(query, VenueClientError);
    }
    o.price = '0';
    o.orderType = 'ioc';
    await assert.rejects(query, VenueClientError);
    o.orderType = 'market';
    const malformed = createClient({ now: h.now, fetchImpl: async (url, init) => {
      const data = await (await h.fetch(url, init)).json() as { data: Record<string, unknown> };
      if (venue === 'bitget') data.data.force = 'post_only';
      else Object.assign(data, { timeInForce: 'GTX' });
      return Response.json(data);
    } });
    await assert.rejects(() => malformed.queryOrder(credentials, { symbol: KORU_SYMBOL, ordId: placed.ordId }, signal), VenueClientError);
  });

  test(`${venue} 只减挂单跨查询发生部成，原号保留两笔成交与均价`, async () => {
    const h = createFakeBitgetKoruHarness();
    const signal = AbortSignal.timeout(5000);
    const posMode = venue === 'binance' ? 'hedge' : 'one-way';
    h.venues[venue].posMode = posMode;
    h.venues[venue].positions = [{ symbol: KORU_SYMBOL, signedQty: venue === 'bitget' ? '2' : '-2' }];
    h.behavior.placeMode = () => ({ fillQty: '0', stayLive: true });
    const client = createClient({ now: h.now, fetchImpl: async (url, init) => {
      const res = await h.fetch(url, init);
      if (venue === 'bitget' && url.includes('/orders-pending?') && new URL(url).searchParams.get('status') === 'live'
        && h.orders[0]?.status === 'live') h.appendFill(h.orders[0], '1', '100');
      return res;
    } });
    const side = venue === 'bitget' ? 'sell' : 'buy';
    const placed = await client.placeOrder(credentials,
      { ...input, price: '100', orderType: 'post_only', side, posMode, reduceOnly: true }, { signal });
    assert.equal(placed.kind, 'accepted');
    if (venue === 'binance') h.appendFill(h.orders[0], '1', '100');
    const { orders } = await client.readPendingOrders(credentials, signal);
    assert.deepEqual(orders.map(o => [o.ordId, o.clOrdId, o.filledQty, o.price, o.reduceOnly, o.positionSide]),
      [[placed.ordId, input.clOrdId, '1', '100', true, posMode === 'hedge' ? 'short' : 'net']]);
    const params = { symbol: KORU_SYMBOL, ordId: placed.ordId };
    const first = await client.readOrderFills(credentials, params, signal);
    h.advance(1);
    h.appendFill(h.orders[0], '1', venue === 'bitget' ? '101' : '99');
    const detail = await client.queryOrder(credentials, params, signal);
    assert.deepEqual([detail?.status, detail?.filledQty, detail?.avgPx], ['filled', '2', venue === 'bitget' ? '100.5' : '99.5']);
    const latest = await client.readOrderFills(credentials, params, signal);
    assert.equal(latest.length, 2);
    assert.deepEqual(first, latest.slice(0, 1));
    assert.notEqual(latest[0].tradeId, latest[1].tradeId);
    assert.deepEqual((await client.readPendingOrders(credentials, signal)).orders, []);
    assert.deepEqual(await client.readPositions(credentials, posMode, signal), []);
  });
}

test('Bitget 详情和挂单接受 USDT 不同大小写，拒绝错币、非字符串与持仓模式冲突', async () => {
  const signal = AbortSignal.timeout(5000);
  const original = {
    orderId: '123', clientOid: 'original', symbol: KORU_SYMBOL, state: 'live', side: 'buy',
    posSide: 'net', posMode: 'one_way_mode', marginMode: 'crossed', marginCoin: 'usdt', reduceOnly: 'NO',
    orderType: 'limit', force: 'post_only', size: '2', baseVolume: '0', price: '100',
  };
  let fields: Record<string, unknown> = {};
  const client = createBitgetClient({ fetchImpl: async url => {
    const { pathname, searchParams } = new URL(url);
    const order = { ...original, ...fields };
    const data = pathname.endsWith('/order/detail') ? order
      : { entrustedList: searchParams.get('status') === 'live' ? [order] : [] };
    return Response.json({ code: '00000', data });
  } });
  const detail = () => client.queryOrder(credentials, { symbol: KORU_SYMBOL, clOrdId: original.clientOid }, signal);
  const pending = () => client.readPendingOrders(credentials, signal);
  for (const marginCoin of ['usdt', 'USDT', 'UsDt']) {
    fields = { marginCoin };
    assert.equal((await detail())?.ordId, original.orderId);
    assert.deepEqual((await pending()).orders.map(o => o.ordId), [original.orderId]);
  }
  for (const bad of [{ marginCoin: 'usdc' }, { marginCoin: ['usdt'] }, { marginCoin: ' usdt' },
    { posSide: 'long' }, { posMode: 'hedge_mode' }, { marginMode: 'isolated' }]) {
    fields = bad;
    await assert.rejects(detail, /USDT 全仓单向模式冲突/);
    await assert.rejects(pending, /USDT 全仓单向模式冲突/);
  }
});

test('Bitget client supports KORU/SKHYNIX/SKHY Post-Only/IOC, rejects read-only key and short KORU', async () => {
  const harness = createFakeBitgetKoruHarness();
  const client = createBitgetClient({ fetchImpl: harness.fetch, now: harness.now });
  const creds = { apiKey: 'bg-key-secret-1234', apiSecret: 'bg-secret-value-5678', passphrase: 'bg-pass-value-9999' };

  const verified = await client.verifyCredentials(creds, AbortSignal.timeout(5000));
  assert.equal(verified.uid, harness.venues.bitget.uid);
  assert.equal(verified.posMode, 'one-way');

  // Whitelist includes SKHYNIXUSDT and SKHYUSDT (not filtered by bitgetSymbolOf)
  const res = await client.placeOrder(creds, {
    symbol: SKHYNIX_SYMBOL,
    clOrdId: 'bk1000000000001bs000100',
    side: 'sell',
    orderType: 'post_only',
    price: '150.00',
    qty: '10',
    reduceOnly: false,
    posMode: 'one-way',
  }, { signal: AbortSignal.timeout(5000) });
  assert.equal(res.kind, 'accepted');
  assert.equal(harness.placedRequests[0]!.body.force, 'post_only');
  assert.equal(harness.placedRequests[0]!.body.reduceOnly, 'NO');

  // Direction guard at client layer blocks shorting KORU on Bitget
  const bad = await client.placeOrder(creds, {
    symbol: KORU_SYMBOL,
    clOrdId: 'bk1000000000001bk000200',
    side: 'sell',
    orderType: 'ioc',
    price: '100.00',
    qty: '1',
    reduceOnly: false,
    posMode: 'one-way',
  }, { signal: AbortSignal.timeout(5000) });
  assert.equal(bad.kind, 'not-sent');

  // Read-only key rejected
  harness.venues.bitget.readOnly = true;
  await assert.rejects(
    () => client.verifyCredentials(creds, AbortSignal.timeout(5000)),
    (err: unknown) => err instanceof BitgetKoruError && err.code === 'read_only_key_rejected',
  );

  // Fallback tiers when venue endpoint fails
  harness.behavior.tiersUnavailable = { bitget: true };
  const tierRes = await client.readTiers(creds, SKHY_SYMBOL, AbortSignal.timeout(5000));
  assert.equal(tierRes.source, 'fallback');
  assert.equal(tierRes.tiers[0]!.maxLeverage, 75);
});

const utaInput: PlaceOrderInput = {
  symbol: KORU_SYMBOL, clOrdId: 'bk-original', side: 'buy', orderType: 'post_only', price: '100', qty: '2',
  reduceOnly: false, posMode: 'one-way',
};

for (const orderType of ['post_only', 'market'] as const) {
  test(`Bitget UTA ${orderType} 开平三合约按 V3 原生参数下单，原客户号反查并读取完整成交`, async () => {
    const h = createFakeBitgetKoruHarness();
    h.venues.bitget.uta = true;
    const creds = { ...credentials, bitgetUtaUid: h.venues.bitget.uid };
    const signal = AbortSignal.timeout(5000);
    const market = createBitgetKoruMarket({ fetchImpl: h.fetch, now: h.now });
    let spec: ContractRule | null = null;
    const calls: URL[] = [];
    const client = createBitgetClient({ now: h.now, currentMarketRule: () => spec, fetchImpl: (url, init) => {
      calls.push(new URL(url));
      return h.fetch(url, init);
    } });
    for (const symbol of [KORU_SYMBOL, SKHYNIX_SYMBOL, SKHY_SYMBOL]) {
      const q = await market.fetchLeg('bitget', symbol, signal, true);
      assert.ok(q.spec?.marketQuantityStep, q.error ?? '');
      spec = q.spec;
      for (const reduceOnly of [false, true]) {
        const side = (symbol === KORU_SYMBOL) !== reduceOnly ? 'buy' : 'sell';
        const price = side === 'buy' ? q.bestBid! : q.bestAsk!;
        const clOrdId = `bk/${h.orders.length}`;
        const placed = await client.placeOrder(creds, { ...utaInput, clOrdId, symbol, price, side, orderType, reduceOnly }, { signal });
        assert.equal(placed.kind, 'accepted');
        assert.equal(calls.at(-1)?.pathname, '/api/v3/trade/place-order');
        assert.deepEqual(h.placedRequests.at(-1)?.body, {
          symbol, side, category: 'USDT-FUTURES', marginMode: 'crossed', clientOid: clOrdId, qty: '2',
          reduceOnly: reduceOnly ? 'yes' : 'no',
          ...(orderType === 'market' ? { orderType } : { orderType: 'limit', price, timeInForce: 'post_only' }),
        });
        const detail = await client.queryOrder(creds, { symbol, clOrdId }, signal);
        assert.deepEqual(Object.fromEntries(calls.at(-1)!.searchParams), { clientOid: clOrdId });
        assert.equal(calls.at(-1)?.pathname, '/api/v3/trade/order-info');
        assert.ok(detail);
        assert.deepEqual([detail.ordId, detail.clOrdId, detail.orderType, detail.tif, detail.side, detail.reduceOnly, detail.positionSide],
          [placed.ordId, clOrdId, orderType === 'market' ? 'market' : 'limit', orderType, side, reduceOnly, 'net']);
        assert.equal(Number(detail.price), orderType === 'market' ? 0 : Number(price));
        const fills = await client.readOrderFills(creds, { symbol, clOrdId, ordId: placed.ordId }, signal);
        assert.equal(calls.at(-1)?.pathname, '/api/v3/trade/fills');
        assert.deepEqual(Object.fromEntries(calls.at(-1)!.searchParams), { category: 'USDT-FUTURES', orderId: placed.ordId, limit: '100' });
        assert.deepEqual(fills.map(f => [f.symbol, f.ordId, f.side, f.qty, f.fee]), [[symbol, placed.ordId, side, '2', detail.reportedFeeUsd]]);
        assert.ok(Number(fills[0].fee) < 0);
      }
    }
    assert.deepEqual(h.venues.bitget.positions, []);
  });
}

test('Bitget UTA 部成后挂单与详情同口径，按原号撤余，逐笔保留不同成交价', async () => {
  const h = createFakeBitgetKoruHarness();
  h.venues.bitget.uta = true;
  h.venues.bitget.positions = [{ symbol: KORU_SYMBOL, signedQty: '2' }];
  h.behavior.placeMode = () => ({ fillQty: '0.5', stayLive: true });
  const creds = { ...credentials, bitgetUtaUid: h.venues.bitget.uid };
  const signal = AbortSignal.timeout(5000);
  let cancel: unknown;
  const client = createBitgetClient({ now: h.now, fetchImpl: (url, init) => {
    if (url.endsWith('/trade/cancel-order')) cancel = JSON.parse(String(init.body));
    return h.fetch(url, init);
  } });
  const placed = await client.placeOrder(creds, { ...utaInput, side: 'sell', reduceOnly: true }, { signal });
  assert.equal(placed.kind, 'accepted');
  const ref = { symbol: KORU_SYMBOL, clOrdId: placed.clOrdId, ordId: placed.ordId };
  const identities: UtaOrderIdentity[] = [];
  const { orders } = await client.readPendingOrders(creds, signal, undefined, row => identities.push(row));
  assert.deepEqual(identities, [{ ...ref, category: 'USDT-FUTURES' }]);
  assert.deepEqual(orders, [{ ...ref, venue: 'bitget', side: 'sell', reduceOnly: true, orderType: 'limit', tif: 'post_only',
    qty: '2', filledQty: '0.5', price: '100', positionSide: 'net', isAlgo: false }]);
  h.advance(1);
  h.appendFill(h.orders[0], '0.5', '101');
  assert.equal((await client.cancelOrder(creds, ref, { signal })).kind, 'accepted');
  assert.deepEqual(cancel, { category: 'USDT-FUTURES', orderId: ref.ordId });
  const detail = await client.queryOrder(creds, ref, signal);
  assert.deepEqual([detail?.status, detail?.filledQty, detail?.avgPx, detail?.reduceOnly], ['canceled', '1', '100.5', true]);
  const fills = await client.readOrderFills(creds, ref, signal);
  assert.deepEqual(fills.map(f => [f.qty, f.price]), [['0.5', '100'], ['0.5', '101']]);
  assert.notEqual(fills[0].tradeId, fills[1].tradeId);
  assert.deepEqual((await client.readPendingOrders(creds, signal)).orders, []);
});

test('Bitget UTA 市价挂单与详情忽略参考价，零成交允许双空手续费，持仓方向和时效冲突拒绝', async () => {
  const h = createFakeBitgetKoruHarness();
  h.venues.bitget.uta = true;
  const creds = { ...credentials, bitgetUtaUid: h.venues.bitget.uid };
  const signal = AbortSignal.timeout(5000);
  const ref = { symbol: SKHY_SYMBOL, clOrdId: 'close-short', ordId: '999' };
  const base = {
    category: 'USDT-FUTURES', symbol: ref.symbol, orderId: ref.ordId, clientOid: ref.clOrdId,
    orderType: 'market', side: 'buy', timeInForce: 'gtc', qty: '1', cumExecQty: '0', orderStatus: 'new',
    holdMode: 'one_way_mode', marginMode: 'crossed', posSide: 'short', reduceOnly: 'YES',
    feeDetail: [{ feeCoin: null, fee: null }],
  };
  let fields: Record<string, unknown> = {};
  const client = createBitgetClient({ now: h.now, fetchImpl: async (url, init) => {
    const path = new URL(url).pathname;
    const row = { ...base, ...fields };
    if (path.endsWith('/order-info')) return Response.json({ code: '00000', data: row });
    if (path.endsWith('/unfilled-orders')) return Response.json({ code: '00000', data: { list: [row] } });
    return h.fetch(url, init);
  } });
  const pending = () => client.readPendingOrders(creds, signal);
  const detail = () => client.queryOrder(creds, ref, signal);
  for (const echo of [{}, { price: '', timeInForce: 'ioc' }, { price: '100.001' }]) {
    fields = echo;
    for (const order of [(await pending()).orders[0], await detail()]) {
      assert.ok(order);
      assert.deepEqual([order.price, order.orderType, order.tif, order.reduceOnly, order.positionSide], ['0', 'market', 'market', true, 'net']);
    }
  }
  for (const bad of [{ posSide: 'long' }, { reduceOnly: 'NO' }, { marginMode: 'isolated' },
    { holdMode: 'hedge_mode' }, { timeInForce: 'post_only' }, { price: '-1' }]) {
    fields = bad;
    await assert.rejects(pending, ShapeError);
    await assert.rejects(detail, VenueClientError);
  }
  fields = { cumExecQty: '1', orderStatus: 'filled', avgPrice: '100' };
  await assert.rejects(detail, VenueClientError);
});

test('Bitget UTA 下撤、详情、逐笔和普通挂单先核原号归属，格式错误不覆盖异主证据', async () => {
  const h = createFakeBitgetKoruHarness();
  h.venues.bitget.uta = true;
  const creds = { ...credentials, bitgetUtaUid: h.venues.bitget.uid };
  const signal = AbortSignal.timeout(5000);
  const ref = { symbol: KORU_SYMBOL, clOrdId: utaInput.clOrdId, ordId: '999' };
  const row = { category: 'USDT-FUTURES', symbol: ref.symbol, orderId: ref.ordId, clientOid: ref.clOrdId };
  let data: unknown;
  const client = createBitgetClient({ now: h.now, fetchImpl: (url, init) => url.endsWith('/account/settings')
    ? h.fetch(url, init) : Promise.resolve(Response.json({ code: '00000', data })) });
  const readConflict = (err: unknown) => err instanceof OrderOwnerConflict && err.kind === 'read-failed';
  const writeConflict = (err: unknown) => err instanceof OrderOwnerConflict && err.kind === 'uncertain';
  for (const mismatch of [{ clientOid: 'another' }, { orderId: '998' }, { symbol: SKHY_SYMBOL }, { category: 'SPOT' }]) {
    data = { ...row, ...mismatch, orderStatus: 'unknown' };
    await assert.rejects(client.queryOrder(creds, ref, signal), readConflict);
    await assert.rejects(client.cancelOrder(creds, ref, { signal }), writeConflict);
    data = { list: [{ ...row, side: 'invalid' }, { ...row, ...mismatch }] };
    await assert.rejects(client.readOrderFills(creds, ref, signal), readConflict);
    const observed: UtaOrderIdentity[] = [];
    await assert.rejects(client.readPendingOrders(creds, signal, undefined, r => {
      observed.push(r);
      if (r.clOrdId !== ref.clOrdId || r.ordId !== ref.ordId || r.symbol !== ref.symbol || r.category !== row.category) {
        throw new OrderOwnerConflict('read-failed', '模拟执行器识别挂单异主');
      }
    }), readConflict);
    assert.equal(observed.length, 2);
  }
  data = { orderId: 'not valid', clientOid: 'other' };
  await assert.rejects(client.placeOrder(creds, utaInput, { signal }), writeConflict);
  data = { list: [{ ...row, clientOid: undefined, side: 'buy' }] };
  await assert.rejects(client.readOrderFills(creds, ref, signal), /缺少原客户号/);
});

test('Bitget UTA 重号、超时或回执含受理证据保留未知，额度拒绝不触发追价', async () => {
  const signal = AbortSignal.timeout(5000);
  const creds = { ...credentials, bitgetUtaUid: '1234' };
  let code = '25234', data: unknown = null, sent = 0;
  const client = createBitgetClient({ fetchImpl: async () => {
    sent++;
    return Response.json({ code, msg: 'post-only order quota', data }, { status: code === '00000' ? 200 : 400 });
  } });
  const place = () => client.placeOrder(creds, utaInput, { signal });
  for (const clOrdId of ['', 'bad id', 'x'.repeat(33)]) {
    assert.equal((await client.placeOrder(creds, { ...utaInput, clOrdId }, { signal })).kind, 'not-sent');
  }
  assert.equal(sent, 0);
  for (code of ['25203', '25231', '25232', '25234', '25242', '25244']) {
    const rejected = await place();
    assert.equal(rejected.kind, 'rejected');
    assert.equal(rejected.postOnlyRejected, false);
  }
  for (code of ['25212', '40010', '40725', '45001', '25209']) assert.equal((await place()).kind, 'uncertain');
  code = '25203';
  data = { orderId: '99', clientOid: utaInput.clOrdId };
  assert.equal((await place()).kind, 'uncertain');
  code = '00000';
  data = { orderId: '99' };
  assert.equal((await place()).kind, 'uncertain');
  data = { clientOid: utaInput.clOrdId };
  const original = await client.placeOrder(creds, { ...utaInput, side: 'sell', reduceOnly: true }, { signal });
  assert.equal(original.kind, 'accepted');
  assert.equal(original.ordId, '');
  assert.equal(original.clOrdId, utaInput.clOrdId);
});

test('Bitget UTA 拒绝档号或分档边界不连续的限额', () => {
  const first = { tier: '1', leverage: '75', mmr: '0.005', minTierValue: '0', maxTierValue: '200000' };
  const second = { tier: '2', leverage: '50', mmr: '0.01', minTierValue: '200000', maxTierValue: '1000000' };
  assert.equal(normalizeUtaTiers([first, second]).length, 2);
  assert.deepEqual(normalizeUtaTiers([first, { ...second, tier: '3' }]), []);
  assert.deepEqual(normalizeUtaTiers([first, { ...second, minTierValue: '300000' }]), []);
});

test('Bitget UTA 即使设置未列出目标合约，逐仓实仓也禁止记为全仓可减量', async () => {
  const h = createFakeBitgetKoruHarness();
  h.venues.bitget.uta = true;
  h.venues.bitget.utaNoConfigs = true;
  h.venues.bitget.positions = [{ symbol: KORU_SYMBOL, signedQty: '10', marginMode: 'isolated' }];
  const client = createBitgetClient({ fetchImpl: h.fetch, now: h.now });
  const creds = { apiKey: 'test-key', apiSecret: 'test-secret', passphrase: 'test-pass', bitgetUtaUid: h.venues.bitget.uid };
  await client.readPendingOrders(creds, AbortSignal.timeout(5000));
  await assert.rejects(client.readPositions(creds, 'one-way', AbortSignal.timeout(5000)), /逐仓/);
});

test('Bitget UTA 核对全仓保证金、逐笔费用符号、原号、流水方向与游标，拒绝冲突或未读全', async () => {
  const creds = { apiKey: 'test-key', apiSecret: 'test-secret', passphrase: 'test-pass', bitgetUtaUid: '123' };
  const signal = AbortSignal.timeout(5000);
  const responses: unknown[] = [];
  const calls: URL[] = [];
  const client = createBitgetClient({ now: () => 1800000000000, fetchImpl: async url => {
    calls.push(new URL(url));
    return Response.json({ code: '00000', data: responses.shift() });
  } });
  responses.push({ effEquity: '500', accountEquity: '1200', imr: '200', mmr: '10' });
  assert.deepEqual(await client.readBalance(creds, signal), { equityUsd: 500, availableUsd: 300, imUsd: 200, mmUsd: 10, fetchedAt: 1800000000000 });
  responses.push({ effEquity: '500', imr: '200' });
  await assert.rejects(client.readBalance(creds, signal), /维持保证金/);
  const pair = { category: 'USDT-FUTURES', symbol: KORU_SYMBOL };
  const ref = { symbol: KORU_SYMBOL, ordId: '999', clOrdId: 'bk123' };
  const fill = { ...pair, orderId: '999', clientOid: 'bk123', side: 'buy', execId: '100', execQty: '1', execPrice: '95',
    feeDetail: [{ feeCoin: 'USDT', fee: '0.01' }] };
  responses.push({ list: [fill] }, { list: [{ ...fill, clientOid: 'other' }] });
  assert.equal((await client.readOrderFills(creds, ref, signal))[0]!.fee, '-0.01');
  await assert.rejects(client.readOrderFills(creds, ref, signal), /委托号/);
  const bill = { ...pair, coin: 'USDT', ts: '1800000000000', amount: '12', type: 'RWA_CONTRACT_MAIN_SETTLE_FEE_USER_IN', id: '1' };
  responses.push({ list: [bill], cursor: 'next' }, { list: [{ ...bill, type: 'CONTRACT_MAIN_SETTLE_FEE_USER_OUT', id: '2' }] });
  const cash = () => client.readCash!(creds, 1799999999000, 1800000000001, signal);
  assert.deepEqual((await cash()).map(b => [b.kind, b.amount]), [['dividend', 12], ['funding', -12]]);
  assert.equal(calls.at(-1)?.search, '?category=USDT-FUTURES&coin=USDT&cursor=next&endTime=1800000000001&limit=100&startTime=1799999999000');
  responses.push({ list: [bill], cursor: 'same' }, { list: [bill], cursor: 'same' });
  await assert.rejects(cash(), /重复/);
  assert.ok(calls.every(call => call.pathname.startsWith('/api/v3/')));
});

test('Bitget client classifies timeout/5xx as uncertain and Post-Only rejection cleanly', async () => {
  const harness = createFakeBitgetKoruHarness();
  const client = createBitgetClient({ fetchImpl: harness.fetch, now: harness.now });
  const creds = { apiKey: 'bg-key-1', apiSecret: 'bg-sec-1', passphrase: 'bg-pass-1' };

  harness.behavior.placeMode = () => 'post_only_reject';
  const rej = await client.placeOrder(creds, {
    symbol: KORU_SYMBOL,
    clOrdId: 'bk1000000000001bk000100',
    side: 'buy',
    orderType: 'post_only',
    price: '100.00',
    qty: '1',
    reduceOnly: false,
    posMode: 'one-way',
  }, { signal: AbortSignal.timeout(5000) });
  assert.equal(rej.kind, 'rejected');
  if (rej.kind === 'rejected') assert.equal(rej.postOnlyRejected, true);

  harness.behavior.placeMode = () => 'timeout_5xx';
  const unc = await client.placeOrder(creds, {
    symbol: KORU_SYMBOL,
    clOrdId: 'bk1000000000001bk000101',
    side: 'buy',
    orderType: 'post_only',
    price: '100.00',
    qty: '1',
    reduceOnly: false,
    posMode: 'one-way',
  }, { signal: AbortSignal.timeout(5000) });
  assert.equal(unc.kind, 'uncertain');
});

test('Binance client supports standard/PM, GTX Post-Only, read-only rejection, and L093 userTrades cursor check', async () => {
  const harness = createFakeBitgetKoruHarness();
  const client = createBinanceClient({ fetchImpl: harness.fetch, now: harness.now });
  const creds = { apiKey: 'bn-key-secret-1234', apiSecret: 'bn-secret-value-5678' };

  const verified = await client.verifyCredentials(creds, AbortSignal.timeout(5000), 'standard');
  assert.equal(verified.uid, harness.venues.binance.uid);

  const placed = await client.placeOrder(creds, {
    symbol: KORU_SYMBOL,
    clOrdId: 'bk1000000000001ok000100',
    side: 'sell',
    orderType: 'post_only',
    price: '100.00',
    qty: '5',
    reduceOnly: false,
    posMode: 'one-way',
  }, { signal: AbortSignal.timeout(5000), mode: 'portfolio-margin' });
  assert.equal(placed.kind, 'accepted');
  assert.equal(harness.placedRequests[0]!.body.timeInForce, 'GTX');

  // L093: non-advancing full page fails read-failed
  harness.behavior.fillsPageBreak = true;
  if (placed.kind === 'accepted') {
    await assert.rejects(
      () => client.readOrderFills(creds, { symbol: KORU_SYMBOL, ordId: placed.ordId }, AbortSignal.timeout(5000)),
      (err: unknown) => err instanceof VenueClientError && err.kind === 'read-failed',
    );
  }

  harness.venues.binance.readOnly = true;
  await assert.rejects(
    () => client.verifyCredentials(creds, AbortSignal.timeout(5000), 'standard'),
    (err: unknown) => err instanceof BitgetKoruError && err.code === 'read_only_key_rejected',
  );
});

test('OKX client validates billId pagination (L093), rejects read-only key, and falls back tiers', async () => {
  const harness = createFakeBitgetKoruHarness();
  const client = createOkxClient({ fetchImpl: harness.fetch, now: harness.now });
  const creds = { apiKey: 'okx-key-1', apiSecret: 'okx-secret-1', passphrase: 'okx-passphrase-1' };

  const placed = await client.placeOrder(creds, {
    symbol: SKHY_SYMBOL,
    clOrdId: 'bk1000000000001oa000100',
    side: 'buy',
    orderType: 'post_only',
    price: '50.00',
    qty: '20',
    reduceOnly: false,
    posMode: 'one-way',
  }, { signal: AbortSignal.timeout(5000) });
  assert.equal(placed.kind, 'accepted');

  // L093 duplicate billId must throw read-failed
  harness.behavior.fillsDuplicateBillId = true;
  if (placed.kind === 'accepted') {
    await assert.rejects(
      () => client.readOrderFills(creds, { symbol: SKHY_SYMBOL, ordId: placed.ordId }, AbortSignal.timeout(5000)),
      (err: unknown) => err instanceof VenueClientError && err.kind === 'read-failed',
    );
  }

  // Fallback tiers
  harness.behavior.tiersUnavailable = { okx: true };
  const tierRes = await client.readTiers(creds, KORU_SYMBOL, AbortSignal.timeout(5000));
  assert.equal(tierRes.source, 'fallback');
  assert.equal(tierRes.tiers[0]!.maxShares, 50_000);

  // Secret redaction
  const clean = redactSecrets(`failed apiKey=${creds.apiKey} secret=${creds.apiSecret} pass=${creds.passphrase}`, creds);
  assert.ok(!clean.includes(creds.apiSecret));
  assert.ok(!clean.includes(creds.passphrase));
  assert.ok(!clean.includes(creds.apiKey));

  harness.venues.okxByApiKey.get('okx-key-1')!.readOnly = true;
  await assert.rejects(
    () => client.verifyCredentials(creds, AbortSignal.timeout(5000)),
    (err: unknown) => err instanceof BitgetKoruError && err.code === 'read_only_key_rejected',
  );
});

test('R3 fixes: OKX ctVal*ctMult conversion & fail-closed parsing, market books scaling', async () => {
  const harness = createFakeBitgetKoruHarness();
  harness.behavior.okxContractSpec = {
    'KORU-USDT-SWAP': { ctVal: '10', ctMult: '1', lotSz: '1', minSz: '1' },
  };
  const creds = { apiKey: 'okx-key-1', apiSecret: 'okx-secret-1', passphrase: 'okx-passphrase-1' };
  const client = createOkxClient({ fetchImpl: harness.fetch, now: harness.now });

  // 20 股精确折成 2 张，不允许向下取整后静默少发。
  const placed = await client.placeOrder(creds, {
    symbol: KORU_SYMBOL,
    clOrdId: 'bk1000000000001ok000900',
    side: 'sell',
    orderType: 'post_only',
    price: '100.00',
    qty: '20',
    reduceOnly: false,
    posMode: 'one-way',
  }, { signal: AbortSignal.timeout(5000) });
  assert.equal(placed.kind, 'accepted');
  assert.equal(harness.placedRequests[0]!.body.sz, '2');

  // Position, queryOrder, fills convert 2 contracts back to 20 shares
  const positions = await client.readPositions(creds, 'one-way', AbortSignal.timeout(5000));
  assert.equal(positions[0]!.qty, '20');
  if (placed.kind === 'accepted') {
    const det = await client.queryOrder(creds, { symbol: KORU_SYMBOL, ordId: placed.ordId, clOrdId: placed.clOrdId }, AbortSignal.timeout(5000));
    assert.equal(det?.filledQty, '20');
    const fills = await client.readOrderFills(creds, { symbol: KORU_SYMBOL, ordId: placed.ordId }, AbortSignal.timeout(5000));
    assert.equal(fills[0]!.qty, '20');
  }

  // Market books scaled by ctVal*ctMult=10 (500 contracts -> 5000 shares)
  const market = createBitgetKoruMarket({ fetchImpl: harness.fetch, now: harness.now });
  const leg = await market.fetchLeg('okx', KORU_SYMBOL, AbortSignal.timeout(5000));
  assert.equal(leg.spec?.contractMultiplier, '10');
  assert.equal(leg.bids[0]!.size, '5000');

  // Missing ctVal fails closed (no silent fallback to 1)
  const hMissing = createFakeBitgetKoruHarness();
  hMissing.behavior.okxContractSpec = { 'KORU-USDT-SWAP': { ctVal: null, ctMult: '1' } };
  const cMissing = createOkxClient({ fetchImpl: hMissing.fetch, now: hMissing.now });
  const resMissing = await cMissing.placeOrder(creds, {
    symbol: KORU_SYMBOL,
    clOrdId: 'bk1000000000001ok000901',
    side: 'sell',
    orderType: 'post_only',
    price: '100.00',
    qty: '10',
    reduceOnly: false,
    posMode: 'one-way',
  }, { signal: AbortSignal.timeout(5000) });
  assert.equal(resMissing.kind, 'not-sent');
});

test('R3 fixes: Binance openAlgoOrders/accountConfig fail-closed, hedge mode, rebate sign, -2011 check, balance/query/pagination guards', async () => {
  const harness = createFakeBitgetKoruHarness();
  const bn = createBinanceClient({ fetchImpl: harness.fetch, now: harness.now });
  const bg = createBitgetClient({ fetchImpl: harness.fetch, now: harness.now });
  const okx = createOkxClient({ fetchImpl: harness.fetch, now: harness.now });
  const bnCreds = { apiKey: 'bn-key-1', apiSecret: 'bn-sec-1' };
  const bgCreds = { apiKey: 'bg-key-1', apiSecret: 'bg-sec-1', passphrase: 'bg-p' };
  const okxCreds = { apiKey: 'okx-key-1', apiSecret: 'okx-sec-1', passphrase: 'okx-p' };

  // Binance openAlgoOrders error throws read-failed
  harness.behavior.binanceOpenAlgoError = true;
  await assert.rejects(() => bn.readPendingOrders(bnCreds, AbortSignal.timeout(5000)), VenueClientError);
  harness.behavior.binanceOpenAlgoError = false;

  // Binance accountConfig error fails verifyCredentials
  harness.behavior.binanceAccountConfigError = true;
  await assert.rejects(() => bn.verifyCredentials(bnCreds, AbortSignal.timeout(5000), 'standard'), BitgetKoruError);
  harness.behavior.binanceAccountConfigError = false;

  // Binance hedge mode sets positionSide
  harness.venues.binance.posMode = 'hedge';
  const hedgePlaced = await bn.placeOrder(bnCreds, {
    symbol: KORU_SYMBOL,
    clOrdId: 'bk1000000000001ok000200',
    side: 'sell',
    orderType: 'ioc',
    price: '100.00',
    qty: '1',
    reduceOnly: false,
    posMode: 'hedge',
  }, { signal: AbortSignal.timeout(5000), mode: 'portfolio-margin' });
  assert.equal(hedgePlaced.kind, 'accepted');
  assert.equal(harness.placedRequests.at(-1)!.body.positionSide, 'SHORT');

  // Negative commission (rebate) flips sign to positive fee credit
  harness.behavior.binanceCommissionOverride = '-0.25';
  if (hedgePlaced.kind === 'accepted') {
    const fills = await bn.readOrderFills(bnCreds, { symbol: KORU_SYMBOL, ordId: hedgePlaced.ordId }, AbortSignal.timeout(5000));
    assert.equal(fills[0]!.fee, '0.25');
  }

  // Malformed -2011 cancel is treated as uncertain (not already_closed)
  harness.behavior.binanceCancelMalformed2011 = true;
  const cancelRes = await bn.cancelOrder(bnCreds, { symbol: KORU_SYMBOL, ordId: '9999' }, { signal: AbortSignal.timeout(5000) });
  assert.equal(cancelRes.kind, 'uncertain');
  harness.behavior.binanceCancelMalformed2011 = false;

  // Bitget mmUsd preserved even with crossedRiskRate, multi feeDetail summed, non-USDT rejected
  harness.behavior.bitgetCrossedRiskRateWithMm = '1234.5';
  const bgBal = await bg.readBalance(bgCreds, AbortSignal.timeout(5000));
  assert.equal(bgBal.mmUsd, 1234.5);

  const bgPlaced = await bg.placeOrder(bgCreds, {
    symbol: KORU_SYMBOL,
    clOrdId: 'bk1000000000001bk000300',
    side: 'buy',
    orderType: 'post_only',
    price: '100.00',
    qty: '2',
    reduceOnly: false,
    posMode: 'one-way',
  }, { signal: AbortSignal.timeout(5000) });
  assert.equal(bgPlaced.kind, 'accepted');
  if (bgPlaced.kind === 'accepted') {
    harness.behavior.bitgetFeeDetailOverride = [
      { feeCoin: 'USDT', totalFee: '-0.1' },
      { feeCoin: 'USDT', totalFee: '-0.05' },
    ];
    const fills = await bg.readOrderFills(bgCreds, { symbol: KORU_SYMBOL, ordId: bgPlaced.ordId }, AbortSignal.timeout(5000));
    assert.equal(fills[0]!.fee, '-0.15');
    harness.behavior.bitgetFeeDetailOverride = [{ feeCoin: 'BGB', totalFee: '-0.1' }];
    await assert.rejects(() => bg.readOrderFills(bgCreds, { symbol: KORU_SYMBOL, ordId: bgPlaced.ordId }, AbortSignal.timeout(5000)), VenueClientError);
    harness.behavior.bitgetFeeDetailOverride = undefined;
  }

  // Missing equity/available throws read-failed on all 3 venues
  harness.behavior.missingBalanceEquity = { bitget: true, binance: true, okx: true };
  await assert.rejects(() => bg.readBalance(bgCreds, AbortSignal.timeout(5000)), VenueClientError);
  await assert.rejects(() => bn.readBalance(bnCreds, AbortSignal.timeout(5000)), VenueClientError);
  await assert.rejects(() => okx.readBalance(okxCreds, AbortSignal.timeout(5000)), VenueClientError);
  harness.behavior.missingBalanceEquity = undefined;

  // queryOrder symbol & clOrdId mismatch throw read-failed
  if (bgPlaced.kind === 'accepted') {
    harness.behavior.queryMismatchSymbol = { bitget: true };
    await assert.rejects(() => bg.queryOrder(bgCreds, { symbol: KORU_SYMBOL, ordId: bgPlaced.ordId, clOrdId: bgPlaced.clOrdId }, AbortSignal.timeout(5000)), VenueClientError);
    harness.behavior.queryMismatchSymbol = undefined;
    harness.behavior.queryMismatchClOrdId = { bitget: true };
    await assert.rejects(() => bg.queryOrder(bgCreds, { symbol: KORU_SYMBOL, ordId: bgPlaced.ordId, clOrdId: bgPlaced.clOrdId }, AbortSignal.timeout(5000)), VenueClientError);
    harness.behavior.queryMismatchClOrdId = undefined;
  }
  if (hedgePlaced.kind === 'accepted') {
    harness.behavior.queryMismatchSymbol = { binance: true };
    await assert.rejects(() => bn.queryOrder(bnCreds, { symbol: KORU_SYMBOL, ordId: hedgePlaced.ordId, clOrdId: hedgePlaced.clOrdId }, AbortSignal.timeout(5000)), VenueClientError);
    harness.behavior.queryMismatchSymbol = undefined;
  }

  // Pagination MAX_PAGES / missing cursor throws read-failed (Bitget & OKX pending + plan/algo)
  harness.behavior.bitgetOrdersPendingFullPage = true;
  await assert.rejects(() => bg.readPendingOrders(bgCreds, AbortSignal.timeout(5000)), VenueClientError);
  harness.behavior.bitgetOrdersPendingFullPage = false;
  harness.behavior.bitgetPlanPendingFullPage = true;
  await assert.rejects(() => bg.readPendingOrders(bgCreds, AbortSignal.timeout(5000)), VenueClientError);
  harness.behavior.bitgetPlanPendingFullPage = false;
  harness.behavior.okxOrdersPendingFullPage = true;
  await assert.rejects(() => okx.readPendingOrders(okxCreds, AbortSignal.timeout(5000)), VenueClientError);
  harness.behavior.okxOrdersPendingFullPage = false;
  harness.behavior.okxAlgoPendingFullPage = true;
  await assert.rejects(() => okx.readPendingOrders(okxCreds, AbortSignal.timeout(5000)), VenueClientError);
});

test('Bitget MM uses cross equity excluding isolated margin and PnL, union uses aggregate fields only', async () => {
  const h = createFakeBitgetKoruHarness();
  const bg = createBitgetClient({ fetchImpl: h.fetch, now: h.now });
  const creds = { apiKey: 'bg-key-1', apiSecret: 'bg-sec-1', passphrase: 'bg-p' };
  const read = () => bg.readBalance(creds, AbortSignal.timeout(5000));
  h.behavior.bitgetBalanceOverride = {
    accountEquity: '11000', crossedRiskRate: '0.3', isolatedMargin: '900', isolatedUnrealizedPL: '100',
  };
  const single = await read();
  assert.equal(single.equityUsd, 10_000);
  assert.equal(single.mmUsd, 3_000);
  h.behavior.bitgetBalanceOverride = { crossedRiskRate: '' };
  assert.equal((await read()).mmUsd, null);
  h.behavior.bitgetBalanceOverride = { isolatedMargin: '20', isolatedUnrealizedPL: null };
  assert.equal((await read()).mmUsd, null);
  h.behavior.bitgetBalanceOverride = {
    assetMode: 'union', unionTotalMargin: '10000', unionAvailable: '4000', unionMm: '3000',
    accountEquity: '99999', crossedMaxAvailable: '90000', maintenanceMargin: '123',
  };
  const union = await read();
  assert.deepEqual([union.equityUsd, union.availableUsd, union.mmUsd], [10000, 4000, 3000]);
  h.behavior.bitgetBalanceOverride.unionMm = undefined;
  assert.equal((await read()).mmUsd, null);
  h.behavior.bitgetBalanceOverride.unionAvailable = undefined;
  await assert.rejects(read, VenueClientError);
});

test('OKX matches instFamily for SWAP tiers and assigns fundingRate to this settlement', async () => {
  const h = createFakeBitgetKoruHarness();
  const settle = Date.parse('2026-12-29T00:00:00Z');
  h.setNow(settle - 60_000);
  h.behavior.fundingRateOverride = { 'okx:KORUUSDT': { rate: -0.0015, intervalHours: 8, nextFundingTime: settle } };
  h.behavior.okxContractSpec = { 'KORU-USDT-SWAP': { ctVal: '2' } };
  const opts = { fetchImpl: h.fetch, now: h.now };
  const leg = await createBitgetKoruMarket(opts).fetchLeg('okx', KORU_SYMBOL, AbortSignal.timeout(5000));
  assert.equal(leg.error, null);
  assert.equal(leg.tierSource, 'venue');
  assert.equal(leg.tiers[0]?.maxShares, 100_000);
  const privateTiers = await createOkxClient(opts).readTiers(null, KORU_SYMBOL, AbortSignal.timeout(5000));
  assert.deepEqual(privateTiers, { source: 'venue', tiers: leg.tiers });
  assert.equal(leg.nextFundingTime, settle);
  assert.equal(leg.fundingIntervalHours, 8);
  assert.equal(detectFundingTrap([leg], 'okx', 1.5, 'split_50_50', 25, h.now()).severity, 'critical');
  const wrong = createBitgetKoruMarket({
    now: h.now,
    fetchImpl: (url, init) => h.fetch(url.replace('instFamily=KORU-USDT', 'instFamily=SKHY-USDT'), init),
  });
  assert.equal((await wrong.fetchLeg('okx', KORU_SYMBOL, AbortSignal.timeout(5000))).tierSource, 'fallback');
});

test('Binance PM uses adjusted equity and filters multi-order account trades by the original ID', async () => {
  const h = createFakeBitgetKoruHarness();
  const bn = createBinanceClient({
    now: h.now,
    fetchImpl: async (url, init) => {
      if (new URL(url).pathname === '/papi/v1/account') {
        return Response.json({ actualEquity: '12345', accountEquity: '5000', totalAvailableBalance: '900', accountMaintMargin: '125' });
      }
      return h.fetch(url, init);
    },
  });
  const creds = { apiKey: 'bn-key-1', apiSecret: 'bn-sec-1' };
  const signal = AbortSignal.timeout(5000);
  const mode = 'portfolio-margin';
  assert.equal((await bn.readBalance(creds, signal, mode)).equityUsd, 5000);
  for (const qty of ['1', '2']) {
    const res = await bn.placeOrder(creds, {
      symbol: KORU_SYMBOL, clOrdId: `bk1000000000001ok00010${qty}`, side: 'sell',
      orderType: 'ioc', price: '100', qty, reduceOnly: false, posMode: 'one-way',
    }, { signal, mode });
    assert.equal(res.kind, 'accepted');
  }
  const fills = await bn.readOrderFills(creds, { symbol: KORU_SYMBOL, ordId: h.orders[1]!.ordId }, signal, mode);
  assert.deepEqual(fills.map(f => [f.ordId, f.qty]), [[h.orders[1]!.ordId, '2']]);
});

test('OKX 乘数暖缓存切换后按最新规格发单，拒绝余股与显式规格冲突', async () => {
  const h = createFakeBitgetKoruHarness();
  const creds = { apiKey: 'okx-key-1', apiSecret: 'okx-secret-1', passphrase: 'okx-passphrase-1' };
  let mult = '1';
  const client = createOkxClient({ fetchImpl: h.fetch, now: h.now, currentSpec: () => ({ contractMultiplier: mult, quantityStep: mult }) });
  const place = (id: string, qty = '10') => client.placeOrder(creds, {
    symbol: KORU_SYMBOL, clOrdId: id, side: 'sell', orderType: 'post_only',
    price: '100', qty, reduceOnly: false, posMode: 'one-way',
  }, { signal: AbortSignal.timeout(5000) });
  const set = (ctVal: string) => { h.behavior.okxContractSpec = { 'KORU-USDT-SWAP': { ctVal, lotSz: '1', minSz: '1' } }; };
  set('1');
  assert.equal((await place('initial')).kind, 'accepted');
  assert.equal(h.placedRequests[0]!.body.sz, '10');
  set('2');
  assert.equal((await place('mismatch')).kind, 'not-sent');
  mult = '2';
  assert.equal((await place('aligned')).kind, 'accepted');
  assert.equal(h.placedRequests[1]!.body.sz, '5');
  assert.equal((await place('odd', '11')).kind, 'not-sent');
  assert.equal(h.placedRequests.length, 2);
});

test('行情身份或价格异常不展示错价，JSON null 标记价保留中价回退', async () => {
  const h = createFakeBitgetKoruHarness();
  for (const venue of ['bitget', 'binance'] as const) {
    for (const mode of ['foreign', 'negative', 'absent']) {
      const reader = createBitgetKoruMarket({ now: h.now, fetchImpl: async (url, init) => {
        const raw = await h.fetch(url, init);
        if (!String(url).includes(venue === 'bitget' ? '/market/ticker?' : '/premiumIndex?')) return raw;
        const data = await raw.json() as { data?: Record<string, string>[] };
        const item = data.data?.[0] ?? data;
        Object.assign(item, { symbol: mode === 'foreign' ? 'ETHUSDT' : KORU_SYMBOL, markPrice: mode === 'absent' ? null : mode === 'negative' ? '-100' : '100' });
        return Response.json(data);
      } });
      const q = await reader.fetchLeg(venue, KORU_SYMBOL, AbortSignal.timeout(5000));
      assert.equal(q.markPrice, null);
      if (mode === 'absent') { assert.equal(q.error, null); assert.ok(q.mid); }
      else { assert.ok(q.error); if (mode === 'foreign') assert.match(q.error, /标的不符/); assert.equal(q.indexPrice, null); }
    }
  }
});

test('#291 经典合约设置按标的独立核对，限流只重读一次，缺项、错标及重复行不提供杠杆', async () => {
  const attempts = new Map<string, number>();
  const bg = createBitgetClient({ fetchImpl: async (url, init) => {
    assert.equal(init.method, 'GET');
    const symbol = new URL(url).searchParams.get('symbol')!;
    const count = (attempts.get(symbol) ?? 0) + 1;
    attempts.set(symbol, count);
    if (symbol === SKHY_SYMBOL || (symbol === KORU_SYMBOL && count === 1)) return Response.json({}, { status: 429 });
    return Response.json({ code: '00000', data: {
      symbol: KORU_SYMBOL, marginCoin: 'USDT', marginMode: 'crossed', posMode: 'one_way_mode', crossedMarginLeverage: '5',
    } });
  } });
  const signal = AbortSignal.timeout(5000);
  assert.deepEqual(await bg.readClassicLimits!(credentials, signal), { KORUUSDT: { leverage: 5 } });
  assert.deepEqual(Object.fromEntries(attempts), { KORUUSDT: 2, SKHYNIXUSDT: 1, SKHYUSDT: 2 });
  const k = { symbol: KORU_SYMBOL, leverage: 5, marginType: 'CROSSED', maxNotionalValue: '10000' };
  const bn = createBinanceClient({ fetchImpl: async () => Response.json([
    k, { ...k, leverage: 10 }, { ...k, symbol: SKHYNIX_SYMBOL, marginType: 'ISOLATED' },
  ]) });
  assert.deepEqual(await bn.readClassicLimits!(credentials, signal), {});
});
