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
import { UniverseScanner, VENUE_DEPTH_PROBE_POLICY, isRateLimitError, type ScannerVenueApi } from '../src/cex-wick/scanner.ts';
import { DEFAULT_WICK_CONFIG } from '../src/cex-wick/types.ts';
import { VenueError } from '../src/connector.ts';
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

test('#218 私有 WS 握手期间撤权或更换同 Key 凭据，Gate 逐频道和 Bitget 登录、订阅分别拦截', () => {
  for (const venue of ['gate', 'bitget'] as const) {
    for (const phase of ['open', 'subscribe']) {
      for (const change of ['removed', 'rotated', 'unreadable']) {
        const socket = new FakeWs('offline');
        const ready: boolean[] = [];
        const key = { apiKey: 'offline-key', apiSecret: 'offline-secret', passphrase: 'offline-pass' };
        let changed = false;
        const revoke = () => {
          changed = true;
          if (change === 'rotated') {
            if (venue === 'gate') key.apiSecret = 'new-secret';
            else key.passphrase = 'new-pass';
          }
        };
        const opts = {
          credentials: () => {
            if (changed && change === 'unreadable') throw new Error('offline-secret');
            return changed && change === 'removed' ? null : key;
          },
          wsFactory: () => socket,
          onState: (connected: boolean) => ready.push(connected),
          onOrderReport: () => undefined,
        };
        const stream = venue === 'gate'
          ? new GatePrivateStream({ ...opts, getMultiplier: () => '1' })
          : new BitgetPrivateStream(opts);
        try {
          stream.start();
          if (phase === 'open') revoke();
          else if (venue === 'gate') {
            const send = socket.send.bind(socket);
            socket.send = data => { send(data); revoke(); };
          }
          socket.emitOpen();
          if (venue === 'bitget') {
            if (phase === 'subscribe') revoke();
            socket.emitMessage({ event: 'login', code: '0' });
          }
          const label = [venue, phase, change].join(' ');
          assert.equal(socket.sent.length, phase === 'open' ? 0 : 1, label);
          assert.equal(socket.closed, true, label);
          assert.equal(stream.isConnected(), false, label);
          assert.deepEqual(ready, [false], label);
          assert.doesNotMatch(stream.health().lastError ?? '', /offline-secret/);
        } finally {
          stream.stop();
        }
      }
    }
  }
});

test('GatePrivateStream filters t-cw prefix and reconciles usertrades fees in both arrival orders', () => {
  const reports: VenueOrderReport[] = [];
  const sockets: FakeWs[] = [];
  const creds = { apiKey: 'gk', apiSecret: 'gs' };
  const auth = gateWsAuth(creds, 'futures.orders', 'subscribe', 1700000000);
  assert.equal(auth.method, 'api_key');
  assert.equal(auth.KEY, 'gk');
  assert.match(auth.SIGN, /^[0-9a-f]{128}$/);

  let valid = true;
  const stream = new GatePrivateStream({
    credentials: () => valid ? creds : null,
    getMultiplier: () => '0.1',
    onOrderReport: r => reports.push(r),
    wsFactory: url => { const ws = new FakeWs(url); sockets.push(ws); return ws; },
    now: () => 1_700_000_000_000,
    monoNow: () => 1_000,
  });

  stream.start();
  sockets[0]!.emitOpen();
  assert.equal(sockets[0]!.sent.length, 2);
  valid = false; // 已订阅的订单和成交回报仍须记账。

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
  sockets[0]!.emitMessage({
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
  let checked = 0;
  const batch = await rest.placeBatchLimit([
    { clientOrderId: 'cwc1w1', symbol: 'WIFUSDT', side: 'buy', price: '2.1000', quantity: '10' },
    { clientOrderId: 'cwc1p1', symbol: '1000PEPEUSDT', side: 'buy', price: '0.01000', quantity: '100' },
    { clientOrderId: 'cwc1w2', symbol: 'WIFUSDT', side: 'sell', price: '2.5000', quantity: '10' },
  ], { signal: ac.signal, beforeSend: () => { checked++; } });
  assert.equal(checked, 2, '每个实际 HTTP 请求独立运行发送守卫');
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

  let valid = true;
  const adapter = createBitgetVenueAdapter({
    accountId: 'bg-uid-1',
    credentials: () => valid ? creds : null,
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
  valid = false;
  sockets[0]!.emitMessage({ event: 'login', code: '0' });
  assert.equal(sockets[0]!.sent.length, 2, '迟到的重复登录回包不重新订阅');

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

  // #218 第一批已发，此时撤权只能拦截下一批，不能把整笔归为未发送。
  let guards = 0;
  await assert.rejects(rest.cancelAllOpenOrders('WIFUSDT', {
    signal: ac.signal, beforeSend: () => { if (++guards === 2) throw new Error('凭据已吊销'); },
  }), { kind: 'uncertain' });
  assert.deepEqual(batchCancelChunks.map(c => c.length), [50, 5, 50]);

  // cancelOrder identity mismatch retries once then classifies uncertain
  cancelMode = 'mismatch';
  await assert.rejects(
    () => rest.cancelOrder('WIFUSDT', `${BITGET_ORDER_PREFIX}x1`, { signal: ac.signal, beforeSend: () => undefined, orderId: 'bg-expected' }),
    err => err instanceof CatchVenueOrderError && err.kind === 'uncertain',
  );
});

test('UniverseScanner paces Bitget depth probes, backs off shared window on 429, bounds retries, and aborts cleanly', async () => {
  assert.equal(VENUE_DEPTH_PROBE_POLICY.bitget.concurrency, 2);
  assert.ok(VENUE_DEPTH_PROBE_POLICY.bitget.minIntervalMs >= 100);
  assert.equal(isRateLimitError(new VenueError('read-failed', 'Bitget 读取失败（HTTP 429 错误码 429）')), true);
  assert.equal(isRateLimitError(new VenueError('read-failed', 'Bitget 盘口交叉')), false);

  const symbols = ['AAAUSDT', 'BBBUSDT', 'CCCUSDT', 'DDDUSDT', 'EEEUSDT'];
  const buildBinanceFetch = (): typeof fetch => (async (input: string | URL) => {
    const url = new URL(String(input));
    const json = (data: unknown) => new Response(JSON.stringify(data), { status: 200, headers: { 'content-type': 'application/json' } });
    if (url.pathname === '/fapi/v1/exchangeInfo') {
      return json({
        symbols: symbols.map(symbol => ({
          symbol,
          baseAsset: symbol.slice(0, -4),
          quoteAsset: 'USDT',
          marginAsset: 'USDT',
          status: 'TRADING',
          contractType: 'PERPETUAL',
          underlyingType: 'COIN',
          underlyingSubType: [],
          filters: [
            { filterType: 'PRICE_FILTER', tickSize: '0.001' },
            { filterType: 'LOT_SIZE', stepSize: '1', minQty: '1', maxQty: '1000000' },
            { filterType: 'MARKET_LOT_SIZE', stepSize: '1', minQty: '1', maxQty: '1000000' },
            { filterType: 'MIN_NOTIONAL', notional: '5' },
          ],
        })),
      });
    }
    if (url.pathname === '/fapi/v1/ticker/24hr') {
      return json(symbols.map(symbol => ({ symbol, lastPrice: '2.000', quoteVolume: '50000000' })));
    }
    if (url.pathname === '/fapi/v1/premiumIndex') {
      return json(symbols.map(symbol => ({ symbol, markPrice: '2.000', lastFundingRate: '0.0001', nextFundingTime: 1_700_003_600_000 })));
    }
    if (url.pathname === '/fapi/v1/depth') {
      return json({
        bids: [['1.999', '30000'], ['1.995', '30000']],
        asks: [['2.001', '30000'], ['2.005', '30000']],
      });
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;

  let virtualNow = 10_000;
  const sleeps: number[] = [];
  const timers: { wakeAt: number; resolve: () => void; reject: (err: unknown) => void; signal: AbortSignal; onAbort: () => void }[] = [];
  let pumpScheduled = false;
  const pumpTimers = () => {
    if (pumpScheduled) return;
    pumpScheduled = true;
    setImmediate(() => {
      pumpScheduled = false;
      if (timers.length === 0) return;
      timers.sort((a, b) => a.wakeAt - b.wakeAt);
      const next = timers.shift()!;
      next.signal.removeEventListener('abort', next.onAbort);
      virtualNow = Math.max(virtualNow, next.wakeAt);
      next.resolve();
      if (timers.length > 0) pumpTimers();
    });
  };
  const virtualSleep = (ms: number, signal: AbortSignal): Promise<void> => {
    if (signal.aborted) return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    sleeps.push(ms);
    return new Promise<void>((resolve, reject) => {
      const entry = {
        wakeAt: virtualNow + ms,
        resolve,
        reject,
        signal,
        onAbort: () => {
          const idx = timers.indexOf(entry);
          if (idx >= 0) timers.splice(idx, 1);
          reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
        },
      };
      signal.addEventListener('abort', entry.onAbort, { once: true });
      timers.push(entry);
      pumpTimers();
    });
  };

  let inFlight = 0;
  let maxInFlight = 0;
  const callTimes: { symbol: string; at: number }[] = [];
  const attemptsBySymbol = new Map<string, number>();

  const bitgetApi: ScannerVenueApi = {
    venue: 'bitget',
    allLimitRules: async () => symbols.map(symbol => ({
      venue: 'bitget' as const,
      symbol,
      venueSymbol: symbol,
      baseAsset: symbol.slice(0, -4),
      quoteAsset: 'USDT' as const,
      contractType: 'PERPETUAL',
      underlyingType: 'COIN',
      status: 'TRADING',
      tickSize: '0.001',
      minPrice: '0.001',
      maxPrice: '1000000',
      quantityStep: '1',
      minQuantity: '1',
      maxQuantity: '1000000',
      minNotional: '5',
      tradable: true,
      supportsGtx: true,
      supportsHidden: false,
      percentPriceUp: '1.15',
      percentPriceDown: '0.85',
    })),
    tickers24h: async () => symbols.map(symbol => ({ symbol, lastPrice: '2.000', quoteVolume: '2000000', count: null })),
    premiumIndex: async () => symbols.map(symbol => ({
      symbol, markPrice: '2.000', indexPrice: '2.000', lastFundingRate: '0.0001', nextFundingTime: 1_700_003_600_000,
    })),
    depth: async symbol => {
      inFlight++;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      const attempt = (attemptsBySymbol.get(symbol) ?? 0) + 1;
      attemptsBySymbol.set(symbol, attempt);
      callTimes.push({ symbol, at: virtualNow });
      try {
        await Promise.resolve();
        // AAAUSDT: transient 429 on first two attempts, succeeds on 3rd
        if (symbol === 'AAAUSDT' && attempt <= 2) {
          throw new VenueError('read-failed', 'Bitget 读取失败（HTTP 429 错误码 429）');
        }
        // BBBUSDT: persistent 429 exhausts bounded retries (1 initial + 3 retries = 4)
        if (symbol === 'BBBUSDT') {
          throw new VenueError('read-failed', 'Bitget 读取失败（HTTP 429 错误码 429）');
        }
        // CCCUSDT: non-rate-limit error fails immediately without retry
        if (symbol === 'CCCUSDT') {
          throw new VenueError('read-failed', 'Bitget 盘口交叉');
        }
        return {
          symbol,
          bids: [['1.999', '10000'], ['1.995', '10000']],
          asks: [['2.001', '10000'], ['2.005', '10000']],
          lastUpdateId: null,
          venueTime: 1_700_000_000_000,
          receivedAt: 1_700_000_000_000,
        };
      } finally {
        inFlight--;
      }
    },
  };

  const scanner = new UniverseScanner({
    venues: { bitget: bitgetApi },
    fetchImpl: buildBinanceFetch(),
    l205Check: async () => ({ blockedFor: () => null, blockedSymbols: [] }),
    now: () => 1_700_000_000_000,
    monoNow: () => virtualNow,
    sleep: virtualSleep,
  });

  const cfg = structuredClone(DEFAULT_WICK_CONFIG);
  cfg.venues.gate.enabled = false;
  cfg.venues.bitget.enabled = true;

  const snap = await scanner.scan(cfg, new Map(), new AbortController().signal);
  assert.ok(maxInFlight <= 2, `expected bitget concurrency <= 2, got ${maxInFlight}`);
  assert.deepEqual(snap.active.map(u => u.symbol).sort(), ['AAAUSDT', 'DDDUSDT', 'EEEUSDT']);
  assert.equal(attemptsBySymbol.get('AAAUSDT'), 3);
  assert.equal(attemptsBySymbol.get('BBBUSDT'), 4);
  assert.equal(attemptsBySymbol.get('CCCUSDT'), 1);
  assert.equal(attemptsBySymbol.get('DDDUSDT'), 1);
  assert.equal(attemptsBySymbol.get('EEEUSDT'), 1);

  // Verify shared pacing gap: every consecutive call respects >= 110ms spacing,
  // and after AAAUSDT triggers a 600ms 429 cooldown at t=10000, NO concurrent worker fires during [10000, 10600).
  assert.equal(callTimes[0]?.symbol, 'AAAUSDT');
  assert.equal(callTimes[0]?.at, 10_000);
  for (let i = 1; i < callTimes.length; i++) {
    assert.ok(
      callTimes[i]!.at >= 10_600,
      `expected all concurrent workers to respect shared 600ms 429 cooldown (>=10600), got ${callTimes[i]!.symbol} at ${callTimes[i]!.at}`,
    );
    assert.ok(
      callTimes[i]!.at - callTimes[i - 1]!.at >= 110,
      `expected >=110ms between depth probes, got ${callTimes[i]!.at - callTimes[i - 1]!.at}ms`,
    );
  }
  assert.ok(sleeps.some(ms => ms >= 600), `expected >=600ms 429 backoff sleep, got ${JSON.stringify(sleeps)}`);

  const bbbExcluded = snap.excluded.find(e => e.venue === 'bitget' && e.symbol === 'BBBUSDT');
  assert.ok(bbbExcluded && bbbExcluded.category === 'depth' && bbbExcluded.reason.includes('429'));
  const cccExcluded = snap.excluded.find(e => e.venue === 'bitget' && e.symbol === 'CCCUSDT');
  assert.ok(cccExcluded && cccExcluded.category === 'depth' && cccExcluded.reason.includes('盘口交叉'));

  // When Binance depth fails first, sibling Bitget probe in backoff is locally canceled and does not keep retrying
  let localAbortAttempts = 0;
  let localAbortObserved = false;
  const binFailFetch: typeof fetch = (async (input: string | URL) => {
    const url = new URL(String(input));
    if (url.pathname === '/fapi/v1/depth') {
      await new Promise(resolve => setTimeout(resolve, 10));
      return new Response('bin err', { status: 500 });
    }
    return buildBinanceFetch()(input);
  }) as typeof fetch;
  const localCancelScanner = new UniverseScanner({
    venues: {
      bitget: {
        ...bitgetApi,
        allLimitRules: async () => [(await bitgetApi.allLimitRules({ signal: new AbortController().signal }))[0]!],
        depth: async (_sym, _lim, opts) => {
          localAbortAttempts++;
          opts.signal.addEventListener('abort', () => { localAbortObserved = true; }, { once: true });
          throw new VenueError('read-failed', 'Bitget 读取失败（HTTP 429 错误码 429）');
        },
      },
    },
    fetchImpl: binFailFetch,
    l205Check: async () => ({ blockedFor: () => null, blockedSymbols: [] }),
    depthProbePolicy: { bitget: { retryBaseMs: 3_000, maxRetries: 3, minIntervalMs: 110, concurrency: 2 } },
  });
  const localCancelStartedAt = Date.now();
  const localCancelSnap = await localCancelScanner.scan(cfg, new Map(), new AbortController().signal);
  assert.equal(localAbortAttempts, 1);
  assert.equal(localAbortObserved, true);
  assert.equal(localCancelSnap.active.length, 0);
  assert.ok(Date.now() - localCancelStartedAt < 1_000, 'local cancel on Binance depth failure should stop Bitget retries promptly');

  // External abort during backoff sleep rejects immediately instead of returning a partial snapshot
  const abortCtrl = new AbortController();
  let abortAttempts = 0;
  const abortingScanner = new UniverseScanner({
    venues: {
      bitget: {
        ...bitgetApi,
        allLimitRules: async () => [(await bitgetApi.allLimitRules({ signal: abortCtrl.signal }))[0]!],
        depth: async () => {
          abortAttempts++;
          if (abortAttempts === 1) {
            setTimeout(() => abortCtrl.abort(new DOMException('Stopped', 'AbortError')), 15);
          }
          throw new VenueError('read-failed', 'Bitget 读取失败（HTTP 429 错误码 429）');
        },
      },
    },
    fetchImpl: buildBinanceFetch(),
    l205Check: async () => ({ blockedFor: () => null, blockedSymbols: [] }),
    depthProbePolicy: { bitget: { retryBaseMs: 3_000, maxRetries: 3, minIntervalMs: 110, concurrency: 2 } },
  });
  const startedAbortAt = Date.now();
  await assert.rejects(
    () => abortingScanner.scan(cfg, new Map(), abortCtrl.signal),
    err => err instanceof Error && (err.name === 'AbortError' || err.message.includes('Stopped')),
  );
  assert.equal(abortAttempts, 1);
  assert.ok(Date.now() - startedAbortAt < 1_000, 'abort during 429 backoff should reject promptly');
});
