import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import test from 'node:test';
import { createGateVenueAdapter } from '../src/cex-wick/venues/gate-adapter.ts';
import { GatePublicFeed } from '../src/cex-wick/venues/gate-feed.ts';
import { GatePrivateStream, gateWsAuth } from '../src/cex-wick/venues/gate-private.ts';
import {
  baseToSignedContracts,
  createGateRest,
  gateSymbolOf,
  signedContractsToBase,
  verifyGateAccount,
  GateAccountDenied,
} from '../src/cex-wick/venues/gate-rest.ts';
import { createBitgetVenueAdapter } from '../src/cex-wick/venues/bitget-adapter.ts';
import { BitgetPublicFeed } from '../src/cex-wick/venues/bitget-feed.ts';
import { BitgetPrivateStream, bitgetWsLoginArgs } from '../src/cex-wick/venues/bitget-private.ts';
import { cexWickBitgetSymbolOf, createBitgetWickRest } from '../src/cex-wick/venues/bitget-rest.ts';
import {
  BITGET_ORDER_PREFIX,
  CatchVenueOrderError,
  GATE_ORDER_PREFIX,
  isCatchClientOrderId,
  makeCatchClientOrderId,
  makeHedgeClientOrderId,
  roleOfCatchClientOrderId,
  type VenueOrderReport,
  type VenueTrade,
  type WsLike,
} from '../src/cex-wick/venues/types.ts';

class FakeWs implements WsLike {
  readyState = 0;
  sent: string[] = [];
  closed = false;
  readonly url: string;
  private listeners = new Map<string, Set<(event: unknown) => void>>();

  constructor(url: string) {
    this.url = url;
  }

  addEventListener(type: 'open' | 'close' | 'error' | 'message', listener: (event: unknown) => void): void {
    let set = this.listeners.get(type);
    if (!set) { set = new Set(); this.listeners.set(type, set); }
    set.add(listener);
  }

  removeEventListener(type: 'open' | 'close' | 'error' | 'message', listener: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.closed = true;
    this.readyState = 3;
  }

  emitOpen(): void {
    this.readyState = 1;
    for (const fn of this.listeners.get('open') ?? []) fn({});
  }

  emitMessage(data: unknown): void {
    const payload = typeof data === 'string' ? data : JSON.stringify(data);
    for (const fn of this.listeners.get('message') ?? []) fn({ data: payload });
  }

  emitClose(code = 1006, reason = ''): void {
    this.readyState = 3;
    for (const fn of this.listeners.get('close') ?? []) fn({ code, reason });
  }
}

function jsonResp(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

test('cex-wick order IDs satisfy Gate/Bitget/Binance prefix & length constraints', () => {
  const gateCatch = makeCatchClientOrderId('gate', 'catch', 1, 1_700_000_000_000);
  const gateUnwind = makeCatchClientOrderId('gate', 'unwind', 0, 1_700_000_000_000);
  assert.ok(gateCatch.startsWith(GATE_ORDER_PREFIX));
  assert.ok(Buffer.byteLength(gateCatch, 'utf8') <= 28);
  assert.equal(roleOfCatchClientOrderId('gate', gateCatch), 'catch');
  assert.equal(roleOfCatchClientOrderId('gate', gateUnwind), 'unwind');
  assert.ok(isCatchClientOrderId('gate', gateCatch));

  const bgCatch = makeCatchClientOrderId('bitget', 'catch', 1, 1_700_000_000_000);
  const bgUnwind = makeCatchClientOrderId('bitget', 'unwind', 0, 1_700_000_000_000);
  assert.ok(bgCatch.startsWith(BITGET_ORDER_PREFIX));
  assert.match(bgCatch, /^[A-Za-z0-9]{1,32}$/);
  assert.ok(!bgCatch.startsWith('pa1'));
  assert.equal(roleOfCatchClientOrderId('bitget', bgCatch), 'catch');
  assert.equal(roleOfCatchClientOrderId('bitget', bgUnwind), 'unwind');

  const hedgeOpen = makeHedgeClientOrderId('hedge', 1, 1_700_000_000_000);
  const hedgeClose = makeHedgeClientOrderId('unwind', 2, 1_700_000_000_000);
  assert.ok(hedgeOpen.startsWith('cwh'));
  assert.ok(hedgeClose.startsWith('cwx'));
  assert.ok(hedgeOpen.length <= 36 && hedgeClose.length <= 36);
});

test('Gate contract multiplier conversions keep exact decimal precision', () => {
  assert.equal(baseToSignedContracts('3.5', 'buy', '0.1'), '35');
  assert.equal(baseToSignedContracts('30', 'sell', '10'), '-3');
  assert.equal(baseToSignedContracts('2000', 'buy', '1000'), '2');
  assert.throws(
    () => baseToSignedContracts('3.55', 'buy', '0.1'),
    err => err instanceof CatchVenueOrderError && err.kind === 'not-sent',
  );

  assert.deepEqual(signedContractsToBase(-35, '0.1', 'size'), { side: 'sell', qty: '3.5' });
  assert.deepEqual(signedContractsToBase('2', '1000', 'size'), { side: 'buy', qty: '2000' });
  assert.deepEqual(signedContractsToBase(0, '0.1', 'size'), { side: null, qty: '0' });

  assert.deepEqual(gateSymbolOf('1000PEPEUSDT'), { base: '1000PEPE', venueSymbol: '1000PEPE_USDT' });
  assert.equal(gateSymbolOf('NVDAUSDT'), null);
  assert.equal(gateSymbolOf('CLUSDT'), null);
});

test('Gate REST signs requests, verifies account, converts order sizes/books, and classifies failures', async () => {
  const calls: { url: string; method: string; headers: Record<string, string>; body?: string }[] = [];
  const creds = { apiKey: 'gate-key-1', apiSecret: 'gate-secret-1' };
  const now = () => 1_700_000_100_000;

  const contractsPayload = [
    {
      name: 'WIF_USDT',
      type: 'direct',
      status: 'trading',
      in_delisting: false,
      is_pre_market: false,
      order_price_round: '0.001',
      quanto_multiplier: '0.1',
      order_size_min: 10,
      order_size_max: 100000,
      mark_price: '2.500',
      index_price: '2.501',
      funding_rate: '0.0001',
      funding_next_apply: 1_700_005_000,
      order_price_deviate: '0.5',
      maker_fee_rate: '0.0002',
      taker_fee_rate: '0.0005',
    },
    {
      name: 'PEPE_USDT',
      type: 'direct',
      status: 'trading',
      in_delisting: false,
      is_pre_market: false,
      order_price_round: '0.0000001',
      quanto_multiplier: '1000',
      order_size_min: 1,
      order_size_max: 50000,
      mark_price: '0.01',
      funding_rate: '0',
      funding_next_apply: 1_700_005_000,
    },
  ];

  let nextFailLabel: string | null = null;

  const fetchImpl = async (url: string, init: RequestInit): Promise<Response> => {
    const method = init.method ?? 'GET';
    const headers = Object.fromEntries(new Headers(init.headers).entries());
    calls.push({ url, method, headers, body: typeof init.body === 'string' ? init.body : undefined });
    const parsed = new URL(url);

    if (parsed.pathname === '/api/v4/futures/usdt/accounts') {
      return jsonResp(200, {
        user: 998877,
        in_dual_mode: false,
        available: '5000.5',
        total: '6000',
        unrealised_pnl: '12.5',
        position_margin: '400',
        order_margin: '200',
      });
    }
    if (parsed.pathname === '/api/v4/futures/usdt/contracts') {
      return jsonResp(200, contractsPayload);
    }
    if (parsed.pathname === '/api/v4/futures/usdt/tickers') {
      return jsonResp(200, [
        { contract: 'WIF_USDT', last: '2.502', volume_24h_quote: '12000000' },
      ]);
    }
    if (parsed.pathname === '/api/v4/futures/usdt/order_book') {
      return jsonResp(200, {
        id: 101,
        update: 1_700_000_100.125,
        current: 1_700_000_100.13,
        bids: [{ p: '2.499', s: 50 }, { p: '2.498', s: 100 }],
        asks: [{ p: '2.501', s: 40 }, { p: '2.502', s: 80 }],
      });
    }
    if (parsed.pathname === '/api/v4/futures/usdt/positions/WIF_USDT/leverage') {
      if (nextFailLabel === 'LEVERAGE_TOO_HIGH') {
        return jsonResp(400, { label: 'LEVERAGE_TOO_HIGH', message: 'leverage exceeds max' });
      }
      return jsonResp(200, { contract: 'WIF_USDT', cross_leverage_limit: 5 });
    }
    if (parsed.pathname === '/api/v4/futures/usdt/orders' && method === 'POST') {
      const body = JSON.parse(String(init.body));
      if (nextFailLabel === 'POC_FILL') {
        return jsonResp(400, { label: 'POC_FILL', message: 'poc would cross' });
      }
      if (nextFailLabel === 'INSUFFICIENT_AVAILABLE') {
        return jsonResp(400, { label: 'INSUFFICIENT_AVAILABLE', message: 'not enough margin' });
      }
      return jsonResp(201, {
        id: 50001,
        text: body.text,
        contract: body.contract,
        size: body.size,
        left: body.size,
        price: body.price,
        fill_price: '0',
        status: 'open',
        create_time_ms: 1_700_000_100_050,
        update_time_ms: 1_700_000_100_050,
      });
    }
    if (parsed.pathname === '/api/v4/futures/usdt/batch_orders' && method === 'POST') {
      const arr = JSON.parse(String(init.body)) as { text: string; contract: string; size: number; price: string }[];
      return jsonResp(200, [
        {
          succeeded: true,
          id: 50002,
          text: arr[0]!.text,
          contract: arr[0]!.contract,
          size: arr[0]!.size,
          left: arr[0]!.size,
          price: arr[0]!.price,
          fill_price: '0',
          status: 'open',
          create_time_ms: 1_700_000_100_060,
        },
        {
          succeeded: false,
          label: 'POC_FILL',
          message: 'would fill immediately',
        },
      ]);
    }
    if (parsed.pathname.startsWith('/api/v4/futures/usdt/orders/') && method === 'PUT') {
      const body = JSON.parse(String(init.body));
      return jsonResp(200, {
        id: 50001,
        text: 't-cwc1test1',
        contract: 'WIF_USDT',
        size: 35,
        left: 35,
        price: body.price,
        fill_price: '0',
        status: 'open',
        update_time_ms: 1_700_000_100_090,
      });
    }
    if (parsed.pathname.startsWith('/api/v4/futures/usdt/orders/') && method === 'DELETE') {
      return jsonResp(400, { label: 'ORDER_NOT_FOUND', message: 'order not found' });
    }
    if (parsed.pathname === '/api/v4/futures/usdt/orders' && method === 'GET') {
      return jsonResp(200, [{
        id: 50001,
        text: 't-cwc1test1',
        contract: 'WIF_USDT',
        size: -20,
        left: -15,
        price: '2.600',
        fill_price: '2.600',
        status: 'open',
        update_time_ms: 1_700_000_100_100,
      }]);
    }
    return jsonResp(404, { label: 'NOT_FOUND' });
  };

  const ac = new AbortController();
  const verified = await verifyGateAccount(fetchImpl, creds, ac.signal, { now });
  assert.equal(verified.userId, '998877');
  assert.equal(verified.totalMarginBalance, '6012.5');

  const rest = createGateRest({ credentials: () => creds, fetchImpl, now });
  const rules = await rest.allLimitRules({ signal: ac.signal });
  assert.equal(rules.length, 2);
  assert.equal(rules[0]!.quantityStep, '0.1');
  assert.equal(rules[0]!.minQuantity, '1');
  assert.equal(rules[1]!.quantityStep, '1000');

  const depth = await rest.depth('WIFUSDT', 10, { signal: ac.signal });
  assert.deepEqual(depth.bids[0], ['2.499', '5']);
  assert.deepEqual(depth.asks[0], ['2.501', '4']);

  // Verify signature header generation
  const placed = await rest.placeLimit({
    clientOrderId: 't-cwc1test1',
    symbol: 'WIFUSDT',
    side: 'buy',
    price: '2.300',
    quantity: '3.5',
    timeInForce: 'GTX',
    reduceOnly: false,
  }, { signal: ac.signal, beforeSend: () => undefined });
  assert.equal(placed.quantity, '3.5');
  assert.equal(placed.status, 'new');
  const postCall = calls.find(c => c.method === 'POST' && c.url.endsWith('/orders'))!;
  const expectedBodyHash = createHash('sha512').update(postCall.body!).digest('hex');
  const expectedPrehash = `POST\n/api/v4/futures/usdt/orders\n\n${expectedBodyHash}\n1700000100`;
  const expectedSign = createHmac('sha512', creds.apiSecret).update(expectedPrehash).digest('hex');
  assert.equal(postCall.headers.sign, expectedSign);
  assert.equal(JSON.parse(postCall.body!).size, 35);
  assert.equal(JSON.parse(postCall.body!).tif, 'poc');

  // Batch orders: 1 ok, 1 post-only reject
  const batch = await rest.placeBatchLimit([
    { clientOrderId: 't-cwc1b1', symbol: 'WIFUSDT', side: 'buy', price: '2.200', quantity: '2' },
    { clientOrderId: 't-cwc1b2', symbol: 'WIFUSDT', side: 'sell', price: '2.800', quantity: '2' },
  ], { signal: ac.signal, beforeSend: () => undefined });
  assert.equal(batch[0]!.ok, true);
  assert.equal(batch[1]!.ok, false);
  if (!batch[1]!.ok) assert.equal(batch[1]!.error.isPostOnlyReject, true);

  // Modify & missing cancel
  const mod = await rest.modifyLimit({
    clientOrderId: 't-cwc1test1',
    orderId: '50001',
    symbol: 'WIFUSDT',
    side: 'buy',
    price: '2.310',
    quantity: '3.5',
  }, { signal: ac.signal, beforeSend: () => undefined });
  assert.ok(!('missing' in mod) && mod.price === '2.31');

  const cancelMissing = await rest.cancelOrder('WIFUSDT', 't-cwc1test1', { signal: ac.signal, beforeSend: () => undefined });
  assert.deepEqual(cancelMissing, { missing: true });

  // Open orders partial fill conversion
  const open = await rest.allOpenOrdersDetailed({ signal: ac.signal });
  assert.equal(open.length, 1);
  assert.equal(open[0]!.side, 'sell');
  assert.equal(open[0]!.quantity, '2');
  assert.equal(open[0]!.filledQuantity, '0.5');
  assert.equal(open[0]!.status, 'partially-filled');

  // Error classification flags
  nextFailLabel = 'POC_FILL';
  await assert.rejects(
    () => rest.placeLimit({ clientOrderId: 't-cwc1x1', symbol: 'WIFUSDT', side: 'buy', price: '2.5', quantity: '1' }, { signal: ac.signal, beforeSend: () => undefined }),
    err => err instanceof CatchVenueOrderError && err.kind === 'rejected' && err.isPostOnlyReject,
  );
  nextFailLabel = 'INSUFFICIENT_AVAILABLE';
  await assert.rejects(
    () => rest.placeLimit({ clientOrderId: 't-cwc1x2', symbol: 'WIFUSDT', side: 'buy', price: '2.5', quantity: '1' }, { signal: ac.signal, beforeSend: () => undefined }),
    err => err instanceof CatchVenueOrderError && err.kind === 'rejected' && err.isInsufficientMargin,
  );
  nextFailLabel = 'LEVERAGE_TOO_HIGH';
  await assert.rejects(
    () => rest.setLeverage('WIFUSDT', 50, { signal: ac.signal }),
    err => err instanceof CatchVenueOrderError && err.kind === 'rejected' && err.isLeverageLimitReject,
  );

  // Dual mode denied
  await assert.rejects(
    () => verifyGateAccount(async () => jsonResp(200, { user: 1, in_dual_mode: true }), creds, ac.signal, { now }),
    GateAccountDenied,
  );
});

test('GatePublicFeed maps book_ticker & trades (isBuyerMaker), enforces monotonic dedup, and reconnects on silence', () => {
  let wall = 1_700_000_000_000;
  let mono = 10_000;
  const sockets: FakeWs[] = [];
  const ticks: string[] = [];
  const trades: VenueTrade[] = [];

  const feed = new GatePublicFeed({
    wsFactory: url => { const ws = new FakeWs(url); sockets.push(ws); return ws; },
    now: () => wall,
    monoNow: () => mono,
    getMultiplier: s => (s === 'WIFUSDT' || s === 'WIF_USDT' ? '0.1' : null),
    onBookTick: t => ticks.push(`${t.symbol}:${t.bid}/${t.ask}:${t.bidQty}/${t.askQty}`),
    onTrade: t => trades.push(t),
  });

  feed.setSymbols(['WIFUSDT']);
  feed.start();
  assert.equal(sockets.length, 1);
  sockets[0]!.emitOpen();
  assert.equal(sockets[0]!.sent.length, 2);

  sockets[0]!.emitMessage({
    channel: 'futures.book_ticker',
    event: 'update',
    time_ms: wall,
    result: { t: wall, u: 10, s: 'WIF_USDT', b: '2.40', B: 20, a: '2.42', A: 30 },
  });
  assert.deepEqual(ticks, ['WIFUSDT:2.4/2.42:2/3']);

  // Stale updateId ignored
  sockets[0]!.emitMessage({
    channel: 'futures.book_ticker',
    event: 'update',
    time_ms: wall,
    result: { t: wall, u: 9, s: 'WIF_USDT', b: '2.39', B: 20, a: '2.42', A: 30 },
  });
  assert.equal(ticks.length, 1);

  // Trades: size > 0 => taker buy => isBuyerMaker = false; size < 0 => taker sell => isBuyerMaker = true
  sockets[0]!.emitMessage({
    channel: 'futures.trades',
    event: 'update',
    time_ms: wall,
    result: [
      { id: 1001, create_time_ms: wall, contract: 'WIF_USDT', size: 15, price: '2.42' },
      { id: 1002, create_time_ms: wall, contract: 'WIF_USDT', size: -25, price: '2.38' },
      { id: 1002, create_time_ms: wall, contract: 'WIF_USDT', size: -25, price: '2.38' }, // duplicate
    ],
  });
  assert.equal(trades.length, 2);
  assert.equal(trades[0]!.qty, '1.5');
  assert.equal(trades[0]!.isBuyerMaker, false);
  assert.equal(trades[1]!.qty, '2.5');
  assert.equal(trades[1]!.isBuyerMaker, true);

  // Silence watchdog closes & schedules retry
  mono += 100_000;
  feed.checkWatchdog();
  assert.equal(sockets[0]!.closed, true);
  assert.equal(feed.health().outageCount, 1);
  feed.stop();
});

test('GatePrivateStream filters t-cw prefix and reconciles usertrades fees in both arrival orders', () => {
  const reports: VenueOrderReport[] = [];
  const sockets: FakeWs[] = [];
  const creds = { apiKey: 'gk', apiSecret: 'gs' };
  const auth = gateWsAuth(creds, 'futures.orders', 'subscribe', 1700000000);
  assert.equal(auth.method, 'api_key');
  assert.equal(auth.KEY, 'gk');
  assert.match(auth.SIGN, /^[0-9a-f]{128}$/);

  const stream = new GatePrivateStream({
    credentials: () => creds,
    getMultiplier: () => '0.1',
    onOrderReport: r => reports.push(r),
    wsFactory: url => { const ws = new FakeWs(url); sockets.push(ws); return ws; },
    now: () => 1_700_000_000_000,
    monoNow: () => 1_000,
  });

  stream.start();
  sockets[0]!.emitOpen();
  assert.equal(sockets[0]!.sent.length, 2);

  // Non-t-cw manual order is ignored
  stream.ingestPayload({
    channel: 'futures.orders',
    event: 'update',
    result: [{
      id: 1, text: 'manual-order', contract: 'WIF_USDT', size: 10, left: 0,
      price: '2.4', fill_price: '2.4', status: 'finished', finish_as: 'filled',
    }],
  });
  assert.equal(reports.length, 0);

  // Order arrives first, usertrade second (and duplicate usertrade is ignored)
  stream.ingestPayload({
    channel: 'futures.orders',
    event: 'update',
    result: [{
      id: 2, text: 't-cwc1abc', contract: 'WIF_USDT', size: 50, left: 0,
      price: '2.4', fill_price: '2.4', status: 'finished', finish_as: 'filled', finish_time_ms: 1_700_000_000_010,
    }],
  });
  stream.ingestPayload({
    channel: 'futures.usertrades',
    event: 'update',
    result: [
      { id: 901, order_id: 2, text: 't-cwc1abc', contract: 'WIF_USDT', size: 50, price: '2.4', fee: '0.0024', create_time_ms: 1_700_000_000_010 },
      { id: 901, order_id: 2, text: 't-cwc1abc', contract: 'WIF_USDT', size: 50, price: '2.4', fee: '0.0024', create_time_ms: 1_700_000_000_010 },
    ],
  });
  assert.equal(reports.length, 2);
  assert.equal(reports[1]!.feeUsd, '0.0024');

  // Usertrade arrives BEFORE order
  stream.ingestPayload({
    channel: 'futures.usertrades',
    event: 'update',
    result: [{ id: 902, order_id: 3, text: 't-cwu0xyz', contract: 'WIF_USDT', size: -50, price: '2.5', fee: '-0.001', create_time_ms: 1_700_000_000_020 }],
  });
  assert.equal(reports.length, 2);
  stream.ingestPayload({
    channel: 'futures.orders',
    event: 'update',
    result: [{
      id: 3, text: 't-cwu0xyz', contract: 'WIF_USDT', size: -50, left: 0,
      price: '2.5', fill_price: '2.5', status: 'finished', finish_as: 'filled', finish_time_ms: 1_700_000_000_020,
    }],
  });
  assert.equal(reports.length, 3);
  assert.equal(reports[2]!.feeUsd, '-0.001');
  stream.stop();
});

test('Bitget REST supports 1000* multipliers, post_only reject, batch-place-order grouping, modify, and cw-only cancelAll', async () => {
  assert.ok(cexWickBitgetSymbolOf('1000PEPEUSDT')?.isMultiplier);
  assert.equal(cexWickBitgetSymbolOf('NVDAUSDT'), null);
  assert.equal(cexWickBitgetSymbolOf('CLUSDT'), null);

  const creds = { apiKey: 'bg-key', apiSecret: 'bg-sec', passphrase: 'bg-pass', userId: 'u-1', credentialVersion: 1 };
  const requests: { path: string; method: string; body?: unknown }[] = [];
  let forceMode: 'ok' | 'post_only_reject' | 'dup_modify' | 'cancel_missing' = 'ok';
  const now = () => 1_700_000_200_000;

  const fetchImpl = async (url: string, init: RequestInit): Promise<Response> => {
    const parsed = new URL(url);
    const body = typeof init.body === 'string' && init.body ? JSON.parse(init.body) : undefined;
    requests.push({ path: parsed.pathname, method: init.method ?? 'GET', body });

    if (parsed.pathname === '/api/v2/public/time') {
      return jsonResp(200, { code: '00000', msg: 'success', data: { serverTime: String(now()) } });
    }
    if (parsed.pathname === '/api/v2/mix/market/contracts') {
      return jsonResp(200, {
        code: '00000',
        data: [
          {
            symbol: '1000PEPEUSDT', baseCoin: '1000PEPE', quoteCoin: 'USDT', supportMarginCoins: ['USDT'],
            symbolType: 'perpetual', symbolStatus: 'normal', offTime: '-1', limitOpenTime: '-1', deliveryTime: '0',
            isRwa: 'NO', pricePlace: '5', priceEndStep: '1', volumePlace: '0', sizeMultiplier: '1',
            minTradeNum: '10', maxOrderQty: '100000', maxMarketOrderQty: '50000', minTradeUSDT: '5',
            makerFeeRate: '0.0002', takerFeeRate: '0.0006',
          },
          {
            symbol: 'WIFUSDT', baseCoin: 'WIF', quoteCoin: 'USDT', supportMarginCoins: ['USDT'],
            symbolType: 'perpetual', symbolStatus: 'normal', offTime: '-1', limitOpenTime: '-1', deliveryTime: '0',
            isRwa: 'NO', pricePlace: '4', priceEndStep: '1', volumePlace: '1', sizeMultiplier: '0.1',
            minTradeNum: '1', maxOrderQty: '50000', maxMarketOrderQty: '20000', minTradeUSDT: '5',
          },
          {
            symbol: 'NVDAUSDT', baseCoin: 'NVDA', quoteCoin: 'USDT', supportMarginCoins: ['USDT'],
            symbolType: 'perpetual', symbolStatus: 'normal', offTime: '-1', limitOpenTime: '-1', deliveryTime: '0',
            isRwa: 'YES', pricePlace: '2', priceEndStep: '1', volumePlace: '2', sizeMultiplier: '0.01',
            minTradeNum: '1', maxOrderQty: '1000', maxMarketOrderQty: '1000', minTradeUSDT: '5',
          },
          {
            symbol: '龙虾USDT', baseCoin: '龙虾', quoteCoin: 'USDT', supportMarginCoins: ['USDT'],
            symbolType: 'perpetual', symbolStatus: 'normal', offTime: '-1', limitOpenTime: '-1', deliveryTime: '0',
            isRwa: 'NO', pricePlace: '4', priceEndStep: '1', volumePlace: '1', sizeMultiplier: '1',
            minTradeNum: '1', maxOrderQty: '50000', maxMarketOrderQty: '20000', minTradeUSDT: '5',
          },
        ],
      });
    }
    if (parsed.pathname === '/api/v2/mix/order/place-order') {
      if (forceMode === 'post_only_reject') {
        return jsonResp(400, { code: '40808', msg: 'Post only order would match' });
      }
      return jsonResp(200, { code: '00000', data: { orderId: 'bg-901', clientOid: body.clientOid } });
    }
    if (parsed.pathname === '/api/v2/mix/order/batch-place-order') {
      return jsonResp(200, {
        code: '00000',
        data: {
          successList: [{ orderId: 'bg-902', clientOid: body.orderDataList[0].clientOid }],
          failureList: [{ clientOid: body.orderDataList[1].clientOid, errorCode: '40808', errorMsg: 'post only' }],
        },
      });
    }
    if (parsed.pathname === '/api/v2/mix/order/modify-order') {
      if (forceMode === 'dup_modify') return jsonResp(400, { code: '45034', msg: 'duplicate clientOid' });
      return jsonResp(200, { code: '00000', data: { orderId: 'bg-901-m', clientOid: body.newClientOid } });
    }
    if (parsed.pathname === '/api/v2/mix/order/orders-pending') {
      return jsonResp(200, {
        code: '00000',
        data: {
          entrustedList: [
            { symbol: 'WIFUSDT', orderId: 'bg-cw1', clientOid: 'cwc1abc', side: 'buy', size: '10', baseVolume: '0', price: '2.1', state: 'live', cTime: String(now()) },
            { symbol: 'WIFUSDT', orderId: 'bg-pa1', clientOid: 'pa1deadbeef', side: 'sell', size: '5', baseVolume: '0', price: '2.9', state: 'live', cTime: String(now()) },
          ],
          endId: 'bg-pa1',
        },
      });
    }
    if (parsed.pathname === '/api/v2/mix/order/batch-cancel-orders') {
      return jsonResp(200, { code: '00000', data: { successList: body.orderIdList, failureList: [] } });
    }
    if (parsed.pathname === '/api/v2/mix/order/cancel-order') {
      if (forceMode === 'cancel_missing') return jsonResp(400, { code: '22001', msg: 'nothing to cancel' });
      return jsonResp(200, { code: '00000', data: { orderId: 'bg-901', clientOid: body.clientOid } });
    }
    if (parsed.pathname === '/api/v2/mix/order/detail') {
      return jsonResp(200, {
        code: '00000',
        data: {
          symbol: 'WIFUSDT', orderId: 'bg-901', clientOid: 'cwc1single', side: 'buy',
          size: '10', baseVolume: '2', price: '2.1', priceAvg: '2.1', state: 'canceled',
          fee: '-0.008', uTime: String(now()),
        },
      });
    }
    return jsonResp(404, { code: '40404', msg: 'not found' });
  };

  const rest = createBitgetWickRest({ credentials: () => creds, accountId: 'u-1', fetchImpl, now, monotonic: now });
  const ac = new AbortController();

  const rules = await rest.allLimitRules({ signal: ac.signal });
  assert.deepEqual(rules.map(r => r.symbol).sort(), ['1000PEPEUSDT', 'WIFUSDT']);

  // Batch place mixes WIFUSDT (2 -> batch-place-order) + 1000PEPEUSDT (1 -> single place-order)
  const batch = await rest.placeBatchLimit([
    { clientOrderId: 'cwc1w1', symbol: 'WIFUSDT', side: 'buy', price: '2.1000', quantity: '10' },
    { clientOrderId: 'cwc1p1', symbol: '1000PEPEUSDT', side: 'buy', price: '0.01000', quantity: '100' },
    { clientOrderId: 'cwc1w2', symbol: 'WIFUSDT', side: 'sell', price: '2.5000', quantity: '10' },
  ], { signal: ac.signal, beforeSend: () => undefined });
  assert.equal(batch[0]!.ok, true);
  assert.equal(batch[1]!.ok, true);
  assert.equal(batch[2]!.ok, false);
  if (!batch[2]!.ok) assert.equal(batch[2]!.error.isPostOnlyReject, true);

  // cancelAllOpenOrders only cancels cw* orders, never pa1*
  await rest.cancelAllOpenOrders('WIFUSDT', { signal: ac.signal, beforeSend: () => undefined });
  const batchCancelReq = requests.find(r => r.path === '/api/v2/mix/order/batch-cancel-orders')!;
  assert.deepEqual((batchCancelReq.body as { orderIdList: unknown[] }).orderIdList, [{ orderId: 'bg-cw1' }]);

  // post_only reject
  forceMode = 'post_only_reject';
  await assert.rejects(
    () => rest.placeLimit({ clientOrderId: 'cwc1rej', symbol: 'WIFUSDT', side: 'buy', price: '2.5000', quantity: '10' }, { signal: ac.signal, beforeSend: () => undefined }),
    err => err instanceof CatchVenueOrderError && err.kind === 'rejected' && err.isPostOnlyReject,
  );

  // modify duplicate rejected
  forceMode = 'dup_modify';
  await assert.rejects(
    () => rest.modifyLimit({ clientOrderId: 'cwc1single', orderId: 'bg-901', symbol: 'WIFUSDT', side: 'buy', price: '2.1100', quantity: '10' }, { signal: ac.signal, beforeSend: () => undefined }),
    err => err instanceof CatchVenueOrderError && err.kind === 'rejected',
  );

  // cancel ok queries detail and reads positive fee cost
  forceMode = 'ok';
  const canceled = await rest.cancelOrder('WIFUSDT', 'cwc1single', { signal: ac.signal, beforeSend: () => undefined, orderId: 'bg-901' });
  assert.ok(!('missing' in canceled));
  assert.equal(canceled.feeUsd, '0.008');

  forceMode = 'cancel_missing';
  assert.deepEqual(
    await rest.cancelOrder('WIFUSDT', 'cwc1single', { signal: ac.signal, beforeSend: () => undefined }),
    { missing: true },
  );
});

test('BitgetPublicFeed skips snapshot trade replay, maps side/isBuyerMaker, and handles ping/pong', () => {
  let wall = 1_700_000_000_000;
  let mono = 5_000;
  const sockets: FakeWs[] = [];
  const trades: VenueTrade[] = [];

  const feed = new BitgetPublicFeed({
    wsFactory: url => { const ws = new FakeWs(url); sockets.push(ws); return ws; },
    now: () => wall,
    monoNow: () => mono,
    onTrade: t => trades.push(t),
  });

  feed.setSymbols(['1000PEPEUSDT']);
  feed.start();
  sockets[0]!.emitOpen();

  // Snapshot trades seed dedup watermark without firing shadow triggers
  sockets[0]!.emitMessage({
    action: 'snapshot',
    arg: { instType: 'USDT-FUTURES', channel: 'trade', instId: '1000PEPEUSDT' },
    data: [{ ts: String(wall - 1000), price: '0.01', size: '500', side: 'sell', tradeId: '100' }],
  });
  assert.equal(trades.length, 0);

  // Live trade updates emit properly; duplicate tradeId <= 100 ignored
  sockets[0]!.emitMessage({
    action: 'update',
    arg: { instType: 'USDT-FUTURES', channel: 'trade', instId: '1000PEPEUSDT' },
    data: [
      { ts: String(wall), price: '0.01', size: '200', side: 'sell', tradeId: '100' },
      { ts: String(wall + 10), price: '0.0099', size: '300', side: 'sell', tradeId: '101' },
      { ts: String(wall + 20), price: '0.0102', size: '400', side: 'buy', tradeId: '102' },
    ],
  });
  assert.equal(trades.length, 2);
  assert.equal(trades[0]!.isBuyerMaker, true);
  assert.equal(trades[1]!.isBuyerMaker, false);

  // Literal ping/pong keepalive
  mono += 26_000;
  feed.checkWatchdog();
  assert.equal(sockets[0]!.sent.at(-1), 'ping');
  sockets[0]!.emitMessage('pong');
  assert.equal(feed.health().outageCount, 0);

  feed.stop();
});

test('BitgetPrivateStream & Adapter isolate cw* orders from pa1* native-spread orders', () => {
  const received: VenueOrderReport[] = [];
  const sockets: FakeWs[] = [];
  const creds = { apiKey: 'ak', apiSecret: 'as', passphrase: 'ap' };
  const loginArgs = bitgetWsLoginArgs(creds, 1_700_000_000);
  const expectedSign = createHmac('sha256', 'as').update('1700000000GET/user/verify').digest('base64');
  assert.equal(loginArgs[0].sign, expectedSign);

  const adapter = createBitgetVenueAdapter({
    accountId: 'bg-uid-1',
    credentials: () => creds,
    wsFactory: url => { const ws = new FakeWs(url); sockets.push(ws); return ws; },
    now: () => 1_700_000_000_000,
    monotonic: () => 1_000,
  });
  adapter.subscribePrefixedOrders(BITGET_ORDER_PREFIX, r => received.push(r));

  const stream = adapter.createPrivateStream!({ onState: () => undefined }) as BitgetPrivateStream;
  stream.start();
  sockets[0]!.emitOpen();
  assert.equal(JSON.parse(sockets[0]!.sent[0]!).op, 'login');
  sockets[0]!.emitMessage({ event: 'login', code: '0' });
  assert.equal(JSON.parse(sockets[0]!.sent[1]!).op, 'subscribe');
  assert.equal(stream.isConnected(), true);

  // Native spread pa1* order MUST be ignored; cw* order MUST be delivered with negated USDT fee cost
  sockets[0]!.emitMessage({
    arg: { instType: 'USDT-FUTURES', channel: 'orders', instId: 'default' },
    data: [
      { instId: 'WIFUSDT', ordId: '1', clOrdId: 'pa1abcdef', side: 'buy', sz: '10', accBaseVolume: '10', fillPx: '2.5', status: 'filled', uTime: '1700000000100' },
      {
        instId: 'WIFUSDT', ordId: '2', clOrdId: 'cwc1abc', side: 'buy', px: '2.3', sz: '20',
        accBaseVolume: '5', fillSz: '5', fillPx: '2.3', priceAvg: '2.3', status: 'partially_filled',
        feeDetail: [{ feeCoin: 'USDT', fee: '-0.0023' }], uTime: '1700000000200',
      },
    ],
  });

  assert.equal(received.length, 1);
  assert.equal(received[0]!.clientOrderId, 'cwc1abc');
  assert.equal(received[0]!.status, 'partially-filled');
  assert.equal(received[0]!.filledQuantity, '5');
  assert.equal(received[0]!.feeUsd, '0.0023');

  // Gate adapter smoke check
  const gateAdapter = createGateVenueAdapter({ accountId: 'gate-uid-1', credentials: () => ({ apiKey: 'gk', apiSecret: 'gs' }) });
  assert.equal(gateAdapter.orderPrefix, 't-cw');
  assert.equal(gateAdapter.supportsInPlaceModify, true);
  stream.stop();
});

test('Gate verifyGateAccount rejects classic unified-margin account (enable_credit / enable_tiered_mm)', async () => {
  const creds = { apiKey: 'gate-k', apiSecret: 'gate-s' };
  for (const field of ['enable_credit', 'enable_tiered_mm'] as const) {
    const fetchImpl = async (): Promise<Response> => new Response(
      JSON.stringify({ user: 998877, [field]: true, total: '1000', available: '500', in_dual_mode: false }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
    await assert.rejects(
      () => verifyGateAccount(fetchImpl, creds, new AbortController().signal, { now: () => 1_700_000_000_000 }),
      err => err instanceof GateAccountDenied,
    );
  }
});

test('Bitget adapter disables in-place modify and REST enforces market limits, >50 batch-cancel chunking & cancel ack identity', async () => {
  const creds = { apiKey: 'ak', apiSecret: 'as', passphrase: 'ap' };
  const adapter = createBitgetVenueAdapter({ accountId: 'bg-uid-1', credentials: () => creds });
  assert.equal(adapter.supportsInPlaceModify, false);

  const batchCancelChunks: unknown[][] = [];
  let cancelMode: 'ok' | 'mismatch' = 'ok';
  const fetchImpl = async (url: string, init: RequestInit): Promise<Response> => {
    const parsed = new URL(url);
    const body = typeof init.body === 'string' && init.body ? JSON.parse(init.body) : undefined;
    const jsonResp = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });

    if (parsed.pathname === '/api/v2/public/time') {
      return jsonResp({ code: '00000', msg: 'success', data: { serverTime: '1700000000000' } });
    }
    if (parsed.pathname === '/api/v2/mix/market/contracts') {
      return jsonResp({
        code: '00000',
        data: [{
          symbol: 'WIFUSDT', baseCoin: 'WIF', quoteCoin: 'USDT', supportMarginCoins: ['USDT'],
          symbolType: 'perpetual', symbolStatus: 'normal', offTime: '-1', limitOpenTime: '-1', deliveryTime: '0',
          isRwa: 'NO', pricePlace: '4', priceEndStep: '1', volumePlace: '0', sizeMultiplier: '1',
          minTradeNum: '5', maxOrderQty: '500', maxMarketOrderQty: '200', minTradeUSDT: '5',
        }],
      });
    }
    if (parsed.pathname === '/api/v2/mix/order/orders-pending') {
      const list = Array.from({ length: 55 }, (_, idx) => ({
        symbol: 'WIFUSDT', orderId: `bg-${idx + 1}`, clientOid: `${BITGET_ORDER_PREFIX}k${idx + 1}`,
        side: 'buy', size: '10', baseVolume: '0', price: '2.0', state: 'live', cTime: '1700000000000',
      }));
      list.push({
        symbol: 'WIFUSDT', orderId: 'bg-pa1', clientOid: 'pa1foreign',
        side: 'buy', size: '10', baseVolume: '0', price: '2.0', state: 'live', cTime: '1700000000000',
      });
      return jsonResp({ code: '00000', data: { entrustedList: list, endId: 'bg-pa1' } });
    }
    if (parsed.pathname === '/api/v2/mix/order/batch-cancel-orders') {
      batchCancelChunks.push(body.orderIdList);
      return jsonResp({ code: '00000', data: { successList: body.orderIdList, failureList: [] } });
    }
    if (parsed.pathname === '/api/v2/mix/order/cancel-order') {
      if (cancelMode === 'mismatch') {
        return jsonResp({ code: '00000', data: { orderId: 'bg-wrong', clientOid: 'other-client' } });
      }
      return jsonResp({ code: '00000', data: { orderId: 'bg-1', clientOid: body.clientOid } });
    }
    return jsonResp({ code: '40404', msg: 'not found' }, 404);
  };

  const rest = createBitgetWickRest({ credentials: () => creds, accountId: 'bg-uid-1', fetchImpl, now: () => 1_700_000_000_000, monotonic: () => 1_000 });
  const ac = new AbortController();

  // placeMarket below minTradeNum / step mismatch -> not-sent without hitting exchange
  await assert.rejects(
    () => rest.placeMarket({ clientOrderId: `${BITGET_ORDER_PREFIX}m1`, symbol: 'WIFUSDT', side: 'buy', quantity: '2', reduceOnly: false }, { signal: ac.signal, beforeSend: () => undefined }),
    err => err instanceof CatchVenueOrderError && err.kind === 'not-sent',
  );
  await assert.rejects(
    () => rest.placeMarket({ clientOrderId: `${BITGET_ORDER_PREFIX}m2`, symbol: 'WIFUSDT', side: 'buy', quantity: '600', reduceOnly: false }, { signal: ac.signal, beforeSend: () => undefined }),
    err => err instanceof CatchVenueOrderError && err.kind === 'not-sent',
  );

  // cancelAllOpenOrders with 55 cw* orders splits into [50, 5] and skips pa1*
  await rest.cancelAllOpenOrders('WIFUSDT', { signal: ac.signal, beforeSend: () => undefined });
  assert.deepEqual(batchCancelChunks.map(c => c.length), [50, 5]);

  // cancelOrder identity mismatch retries once then classifies uncertain
  cancelMode = 'mismatch';
  await assert.rejects(
    () => rest.cancelOrder('WIFUSDT', `${BITGET_ORDER_PREFIX}x1`, { signal: ac.signal, beforeSend: () => undefined, orderId: 'bg-expected' }),
    err => err instanceof CatchVenueOrderError && err.kind === 'uncertain',
  );
});
