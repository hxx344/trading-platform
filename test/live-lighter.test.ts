import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parseOrderReport, VenueError, type OrderRequest } from '../src/connector.ts';
import { ContractError, parseInstrument, type AccountBinding } from '../src/contracts.ts';
import type { LighterOrderInput, LighterSigner, LighterSignerConfig } from '../src/core/lighter-signer.ts';
import {
  createLighterAccount,
  LIGHTER_ACCOUNT_FILE,
  LighterAccountDenied,
  RH_LIGHTER_ACCOUNT_FILE,
  verifyLighterAccount,
  type LighterKey,
} from '../src/live/lighter-account.ts';
import {
  createLighterMarket,
  LIGHTER_VENUES,
  lighterContractOf,
  lighterInstrument,
  lighterMaxQuantity,
  lighterSymbolOf,
  toLighterBaseAmount,
  toLighterPrice,
  type LighterSocketLike,
  type LighterVenue,
} from '../src/live/lighter-market.ts';
import {
  clientOrderIndexOf,
  createLighterConnector,
  lighterRemoteIdOf,
} from '../src/live/lighter.ts';
import { PreflightError } from '../src/live/permissions.ts';
import type { FetchLike } from '../src/live/http.ts';

const VALID_PK = 'a1'.repeat(40);
const OTHER_PK = 'b2'.repeat(40);
const NOW_MS = 1_770_000_123_456; // 整点之上

function bindingOf(venue: LighterVenue, accountIndex = 123456, credentialVersion = 1): AccountBinding {
  return {
    venue,
    environment: 'mainnet',
    accountId: String(accountIndex),
    accountMode: 'one-way',
    credentialVersion,
  };
}

function keyOf(venue: LighterVenue, overrides: Partial<LighterKey> = {}): LighterKey {
  const accountIndex = overrides.accountIndex ?? 123456;
  return {
    venue,
    accountIndex,
    apiKeyIndex: overrides.apiKeyIndex ?? 7,
    privateKey: overrides.privateKey ?? VALID_PK,
    accountId: String(accountIndex),
    credentialVersion: overrides.credentialVersion ?? 1,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function createStubSigner(config: LighterSignerConfig, log?: { signed: LighterOrderInput[]; closed: number; configs: LighterSignerConfig[] }): LighterSigner {
  log?.configs.push(config);
  return {
    signCreateOrder(order) {
      log?.signed.push(order);
      return {
        txType: 14,
        txInfo: JSON.stringify({
          MarketIndex: order.marketIndex,
          ClientOrderIndex: order.clientOrderIndex,
          BaseAmount: order.baseAmount,
          Price: order.price,
          IsAsk: order.isAsk ? 1 : 0,
          Nonce: order.nonce,
        }),
        txHash: `0x${'cd'.repeat(32)}`,
      };
    },
    createAuthToken(deadlineSec) {
      return `stub-auth:${config.chainId}:${config.accountIndex}:${config.apiKeyIndex}:${deadlineSec}`;
    },
    close() {
      if (log) log.closed++;
    },
  };
}

function sampleOrderBookDetails(venue: LighterVenue) {
  return {
    code: 200,
    order_book_details: [
      {
        symbol: 'BTC',
        market_id: 1,
        market_type: 'perp',
        status: 'active',
        funding_premium_multiplier: 100,
        multiplier: 1,
        quote_multiplier: 1,
        supported_size_decimals: 4,
        supported_price_decimals: 2,
        min_base_amount: '0.001',
        min_quote_amount: '10',
        mark_price: '80000.5',
        index_price: '80000.0',
        current_funding_rate: '0.01',
      },
      {
        symbol: 'BTC',
        market_id: 901,
        market_type: 'spot',
        status: 'active',
        supported_size_decimals: 4,
        supported_price_decimals: 2,
      },
      {
        symbol: 'AAPL',
        market_id: 20,
        market_type: 'perp',
        status: 'active',
        funding_premium_multiplier: 50,
        multiplier: 1,
        quote_multiplier: 1,
        supported_size_decimals: 2,
        supported_price_decimals: 2,
        min_base_amount: '0.1',
        min_quote_amount: '5',
        mark_price: '210.25',
        index_price: '210.20',
        current_funding_rate: '-0.005',
      },
      {
        symbol: venue === 'lighter' ? 'AI' : 'OPENAI',
        market_id: 30,
        market_type: 'perp',
        status: 'active',
        funding_premium_multiplier: venue === 'lighter' ? 100 : 1,
        multiplier: 1,
        quote_multiplier: 1,
        supported_size_decimals: 2,
        supported_price_decimals: 2,
        min_base_amount: '1',
        min_quote_amount: '5',
        mark_price: '10',
      },
      {
        symbol: 'BADCRYPTO',
        market_id: 31,
        market_type: 'perp',
        status: 'active',
        funding_premium_multiplier: 50,
        multiplier: 1,
        quote_multiplier: 1,
        supported_size_decimals: 2,
        supported_price_decimals: 2,
      },
      {
        symbol: 'NVDA',
        market_id: 32,
        market_type: 'perp',
        status: 'active',
        funding_premium_multiplier: 50,
        multiplier: 2,
        quote_multiplier: 1,
        supported_size_decimals: 2,
        supported_price_decimals: 2,
      },
    ],
  };
}

test('双场所合约核验、排除 AI/Pre-IPO、资金费率小数换算与 48-bit 最大数量', async () => {
  assert.equal(LIGHTER_VENUES.lighter.chainId, 304);
  assert.equal(LIGHTER_VENUES.lighter.settleAsset, 'USDC');
  assert.equal(LIGHTER_VENUES['rh-lighter'].chainId, 466324);
  assert.equal(LIGHTER_VENUES['rh-lighter'].settleAsset, 'USDG');

  // 符号过滤：主网排除 AI，RH 排除 OPENAI / ANTHROPIC / SHEIN，倍数合约均排除
  assert.equal(lighterSymbolOf('lighter', 'AIUSDT'), null);
  assert.deepEqual(lighterSymbolOf('rh-lighter', 'AIUSDT'), { base: 'AI', venueSymbol: 'AI', assetClass: 'crypto' });
  assert.equal(lighterSymbolOf('rh-lighter', 'OPENAIUSDT'), null);
  assert.equal(lighterSymbolOf('rh-lighter', 'ANTHROPICUSDT'), null);
  assert.equal(lighterSymbolOf('rh-lighter', 'SHEINUSDT'), null);
  assert.equal(lighterSymbolOf('lighter', '1000PEPEUSDT'), null);
  assert.deepEqual(lighterSymbolOf('lighter', 'AAPLUSDT'), { base: 'AAPL', venueSymbol: 'AAPL', assetClass: 'equity' });
  assert.deepEqual(lighterSymbolOf('rh-lighter', 'AAPLUSDT'), { base: 'AAPL', venueSymbol: 'AAPL', assetClass: 'equity' });

  for (const venue of ['lighter', 'rh-lighter'] as const) {
    const fetchImpl: FetchLike = async url => {
      assert.equal(url, `${LIGHTER_VENUES[venue].host}/api/v1/orderBookDetails`);
      return jsonResponse(sampleOrderBookDetails(venue));
    };
    const market = createLighterMarket({ venue, fetchImpl, now: () => NOW_MS });
    const btc = await market.contract('BTCUSDT', AbortSignal.timeout(5_000));
    assert.equal(btc.assetClass, 'crypto');
    assert.equal(btc.marketId, 1);
    assert.equal(btc.quantityStep, '0.0001');
    assert.equal(btc.tickSize, '0.01');
    assert.equal(btc.minQuantity, '0.001');
    assert.equal(btc.minNotional, '10');
    assert.equal(btc.maxQuantity, lighterMaxQuantity(4));
    assert.equal(btc.maxQuantity, '28147497671.0655');
    assert.equal(btc.fundingRate, '0.0001'); // 0.01% -> 0.0001
    assert.equal(btc.fundingIntervalHours, 1);
    assert.equal(btc.nextFundingAt, (Math.floor(NOW_MS / 3_600_000) + 1) * 3_600_000);

    const inst = parseInstrument(lighterInstrument(btc), venue, 'BTCUSDT');
    assert.equal(inst.settleAsset, venue === 'lighter' ? 'USDC' : 'USDG');
    assert.equal(inst.assetClass, 'crypto');

    const aapl = await market.contract('AAPLUSDT', AbortSignal.timeout(5_000));
    assert.equal(aapl.assetClass, 'equity');
    assert.equal(aapl.fundingRate, '-0.00005'); // -0.005% -> -0.00005
    assert.equal(parseInstrument(lighterInstrument(aapl), venue, 'AAPLUSDT').assetClass, 'equity');

    // 资金费档位不符或股票乘数不为 1 均拒绝
    await assert.rejects(() => market.contract('BADCRYPTOUSDT', AbortSignal.timeout(5_000)), /资金费档位/);
    await assert.rejects(() => market.contract('NVDAUSDT', AbortSignal.timeout(5_000)), /1:1 规则/);
  }

  // 直接校验 lighterContractOf 对 spot 行拒绝
  assert.throws(() => lighterContractOf('lighter', 'BTCUSDT', {
    symbol: 'BTC', market_id: 1, market_type: 'spot', status: 'active',
  }, NOW_MS), /不是永续合约/);
});

test('盘口读取：REST orderBookOrders 聚合与短连只读 WS 回退', async () => {
  // 1. REST orderBookOrders 按价格聚合（买盘降序、卖盘升序）
  const restMarket = createLighterMarket({
    venue: 'lighter',
    now: () => NOW_MS,
    fetchImpl: async url => {
      if (url.includes('/orderBookDetails')) return jsonResponse(sampleOrderBookDetails('lighter'));
      if (url.includes('/orderBookOrders?market_id=1&limit=50')) {
        return jsonResponse({
          code: 200,
          bids: [
            { price: '79999.00', remaining_base_amount: '0.5' },
            { price: '80000.00', remaining_base_amount: '0.25' },
            { price: '80000.00', remaining_base_amount: '0.75' },
          ],
          asks: [
            { price: '80002.00', remaining_base_amount: '2' },
            { price: '80001.00', remaining_base_amount: '0.4' },
            { price: '80001.00', remaining_base_amount: '0.6' },
          ],
        });
      }
      return jsonResponse({}, 404);
    },
  });
  const restBook = await restMarket.book('BTCUSDT', AbortSignal.timeout(5_000));
  assert.deepEqual(restBook.bids, [
    { price: '80000', quantity: '1' },
    { price: '79999', quantity: '0.5' },
  ]);
  assert.deepEqual(restBook.asks, [
    { price: '80001', quantity: '1' },
    { price: '80002', quantity: '2' },
  ]);

  // 2. REST 无有效档位时回退短连只读 WS，收首帧并回答 ping 后自动关闭
  const sentFrames: string[] = [];
  let wsClosed = false;
  const wsMarket = createLighterMarket({
    venue: 'rh-lighter',
    now: () => NOW_MS,
    fetchImpl: async url => {
      if (url.includes('/orderBookDetails')) return jsonResponse(sampleOrderBookDetails('rh-lighter'));
      return jsonResponse({ code: 404 }, 404);
    },
    connectSocket: url => {
      assert.equal(url, LIGHTER_VENUES['rh-lighter'].stream);
      const socket: LighterSocketLike = {
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
        send(data) {
          sentFrames.push(data);
          const msg = JSON.parse(data) as { type?: string; channel?: string };
          if (msg.type === 'subscribe') {
            queueMicrotask(() => {
              socket.onmessage?.({ data: JSON.stringify({ type: 'ping' }) });
              socket.onmessage?.({
                data: JSON.stringify({
                  type: 'subscribed/order_book',
                  channel: 'order_book:1',
                  timestamp: NOW_MS,
                  order_book: {
                    bids: [{ price: '80000.1', size: '1.2' }, { price: '80000.1', size: '0.3' }],
                    asks: [{ price: '80000.5', size: '2.0' }],
                  },
                }),
              });
            });
          }
        },
        close() {
          wsClosed = true;
        },
      };
      queueMicrotask(() => socket.onopen?.({}));
      return socket;
    },
  });
  const wsBook = await wsMarket.book('BTCUSDT', AbortSignal.timeout(5_000));
  assert.equal(wsClosed, true);
  assert.deepEqual(wsBook.bids, [{ price: '80000.1', quantity: '1.5' }]);
  assert.deepEqual(wsBook.asks, [{ price: '80000.5', quantity: '2' }]);
  assert.ok(sentFrames.some(frame => frame.includes('"channel":"order_book/1"')));
  assert.ok(sentFrames.some(frame => frame.includes('"type":"pong"')));
});

test('clientOrderIndexOf 确定性与 48-bit 范围、定点精度换算与溢出拒绝', () => {
  const min48High = 2 ** 47;
  const max48 = 2 ** 48 - 1;
  for (const id of ['pa1-0123456789abcdef01234567-0', 'pa1-fedcba9876543210fedcba98-1r2', 'custom-order-id']) {
    const first = clientOrderIndexOf(id);
    const second = clientOrderIndexOf(id);
    assert.equal(first, second);
    assert.ok(Number.isSafeInteger(first));
    assert.ok(first >= min48High && first <= max48);
  }
  assert.notEqual(clientOrderIndexOf('order-a'), clientOrderIndexOf('order-b'));

  // baseAmount 精确对齐，不允许浮点误差或非整数倍或溢出
  assert.equal(toLighterBaseAmount('0.0001', 4), 1);
  assert.equal(toLighterBaseAmount('1.2345', 4), 12345);
  assert.equal(toLighterBaseAmount('28147497671.0655', 4), 2 ** 48 - 1);
  assert.throws(() => toLighterBaseAmount('1.23456', 4), /整数倍/);
  assert.throws(() => toLighterBaseAmount('28147497671.0656', 4), /48 位定点上限/);

  // price 买单向下取整、卖单向上取整、校验 32-bit 上限
  assert.equal(toLighterPrice('100.129', 2, 'buy'), 10012);
  assert.equal(toLighterPrice('100.121', 2, 'sell'), 10013);
  assert.equal(toLighterPrice('100.12', 2, 'buy'), 10012);
  assert.equal(toLighterPrice('100.12', 2, 'sell'), 10012);
  assert.throws(() => toLighterPrice('0.004', 2, 'buy'), /32 位定点范围/);
  assert.throws(() => toLighterPrice('42949672.96', 2, 'sell'), /32 位定点范围/);
});

test('下单状态分类（not-sent / acknowledged / rejected / uncertain）、串行 Nonce 与 remoteId 一致性', async () => {
  const signerLog = { signed: [] as LighterOrderInput[], closed: 0, configs: [] as LighterSignerConfig[] };
  let nextNonceCalls = 0;
  let serverNonce = 42;
  let sendMode: 'ok' | 'reject' | '500' | '429' = 'ok';
  const sendBodies: string[] = [];

  const fetchImpl: FetchLike = async (url, init) => {
    if (url.includes('/orderBookDetails')) return jsonResponse(sampleOrderBookDetails('lighter'));
    if (url.includes('/orderBookOrders')) {
      return jsonResponse({
        code: 200,
        bids: [{ price: '80000', remaining_base_amount: '5' }],
        asks: [{ price: '80010', remaining_base_amount: '5' }],
      });
    }
    if (url.includes('/nextNonce')) {
      nextNonceCalls++;
      return jsonResponse({ code: 200, nonce: serverNonce });
    }
    if (url.includes('/sendTx')) {
      sendBodies.push(String(init.body ?? ''));
      if (sendMode === 'ok') return jsonResponse({ code: 200, tx_hash: '0xdeadbeef' });
      if (sendMode === 'reject') return jsonResponse({ code: 21706, message: 'insufficient margin' }, 400);
      if (sendMode === '429') return jsonResponse({ code: 429, message: 'rate limited' }, 429);
      return jsonResponse({ code: 500, message: 'internal error' }, 500);
    }
    return jsonResponse({ code: 404 }, 404);
  };

  const key = keyOf('lighter');
  const binding = bindingOf('lighter');
  const connector = createLighterConnector({
    venue: 'lighter',
    credentials: () => key,
    fetchImpl,
    now: () => NOW_MS,
    signerFactory: async cfg => createStubSigner(cfg, signerLog),
    signerProblem: () => null,
  });

  assert.equal(connector.capabilities.cancelable, false);
  assert.equal(connector.capabilities.requestValidityMs, 11 * 60_000);
  assert.equal(connector.capabilities.maxClientOrderIdLength, 48);

  const req1: OrderRequest = {
    clientOrderId: 'pa1-0123456789abcdef01234567-0',
    symbol: 'BTCUSDT',
    side: 'buy',
    positionSide: 'long',
    quantity: '0.01',
    type: 'market',
    limitPrice: null,
    timeInForce: 'ioc',
    reduceOnly: false,
  };

  // not-sent：不支持 GTC 限价单
  await assert.rejects(
    () => connector.place(binding, { ...req1, type: 'limit', limitPrice: '80000', timeInForce: 'gtc' }, { signal: AbortSignal.timeout(5_000), beforeSend: () => {} }),
    error => error instanceof VenueError && error.kind === 'not-sent',
  );
  // not-sent：expectedAssetClass 不匹配
  await assert.rejects(
    () => connector.place(binding, req1, { signal: AbortSignal.timeout(5_000), beforeSend: () => {}, expectedAssetClass: 'equity' }),
    error => error instanceof VenueError && error.kind === 'not-sent',
  );
  // not-sent：beforeSend 抛错不会发网
  await assert.rejects(
    () => connector.place(binding, req1, { signal: AbortSignal.timeout(5_000), beforeSend: () => { throw new Error('lease lost'); } }),
    error => error instanceof VenueError && error.kind === 'not-sent',
  );
  assert.equal(sendBodies.length, 0);

  // 连续两笔成功下单：只在首笔拉 nextNonce，次笔串行自增 nonce（42 -> 43）
  const req2: OrderRequest = { ...req1, clientOrderId: 'pa1-0123456789abcdef01234567-1', type: 'limit', limitPrice: '80100.55', timeInForce: 'ioc' };
  const [ack1, ack2] = await Promise.all([
    connector.place(binding, req1, { signal: AbortSignal.timeout(5_000), beforeSend: () => {} }),
    connector.place(binding, req2, { signal: AbortSignal.timeout(5_000), beforeSend: () => {} }),
  ]);
  assert.equal(ack1.status, 'acknowledged');
  assert.equal(ack1.terminal, false);
  assert.equal(ack1.remoteId, lighterRemoteIdOf(clientOrderIndexOf(req1.clientOrderId)));
  assert.equal(ack2.remoteId, lighterRemoteIdOf(clientOrderIndexOf(req2.clientOrderId)));
  assert.ok(parseOrderReport(ack1, req1));
  assert.ok(parseOrderReport(ack2, req2));

  // 验证两笔并发单在串行队列中严格分配连续 nonce（42, 43），市价单 5% 滑点保护价 80010 * 1.05 = 84010.50 -> 8401050
  const recentSigned = signerLog.signed.slice(-2);
  assert.deepEqual(recentSigned.map(item => item.nonce), [42, 43]);
  const signed1 = recentSigned.find(item => item.clientOrderIndex === clientOrderIndexOf(req1.clientOrderId));
  const signed2 = recentSigned.find(item => item.clientOrderIndex === clientOrderIndexOf(req2.clientOrderId));
  assert.ok(signed1 && signed2);
  assert.equal(signed1.price, 8401050);
  assert.equal(signed1.baseAmount, 100);
  assert.equal(signed1.orderType, 1);
  assert.equal(signed1.timeInForce, 0);
  assert.equal(signed2.price, 8010055);
  assert.equal(nextNonceCalls, 2); // 一次来自 beforeSend 抛错前，一次来自连续两笔中的首笔

  const params = new URLSearchParams(sendBodies[0]!);
  assert.equal(params.get('tx_type'), '14');
  assert.equal(params.get('price_protection'), 'true');
  assert.ok(params.get('tx_info')?.includes('"Nonce":42'));

  // rejected（400 + 业务错误码）后重置 nonce
  sendMode = 'reject';
  serverNonce = 44;
  await assert.rejects(
    () => connector.place(binding, { ...req1, clientOrderId: 'pa1-0123456789abcdef01234567-0r1' }, { signal: AbortSignal.timeout(5_000), beforeSend: () => {} }),
    error => error instanceof VenueError && error.kind === 'rejected',
  );
  // uncertain（500 与 429 写应答）后重置 nonce
  sendMode = '500';
  await assert.rejects(
    () => connector.place(binding, { ...req1, clientOrderId: 'pa1-0123456789abcdef01234567-0r2' }, { signal: AbortSignal.timeout(5_000), beforeSend: () => {} }),
    error => error instanceof VenueError && error.kind === 'uncertain',
  );
  sendMode = '429';
  await assert.rejects(
    () => connector.place(binding, { ...req1, clientOrderId: 'pa1-0123456789abcdef01234567-0r3' }, { signal: AbortSignal.timeout(5_000), beforeSend: () => {} }),
    error => error instanceof VenueError && error.kind === 'uncertain',
  );
  // 恢复后重新拉取 nextNonce=44
  const beforeRecover = nextNonceCalls;
  sendMode = 'ok';
  await connector.place(binding, { ...req1, clientOrderId: 'pa1-0123456789abcdef01234567-0r4' }, { signal: AbortSignal.timeout(5_000), beforeSend: () => {} });
  assert.equal(nextNonceCalls, beforeRecover + 1);
  assert.equal(signerLog.signed[signerLog.signed.length - 1]!.nonce, 44);
});

test('查单（accountOrders 精确查单 / 零成交跳过 trades / 倒序时间窗早停 / 分页上限拒信 / L093 冲突）与 cancel() 行为', async () => {
  const reqActive: OrderRequest = {
    clientOrderId: 'pa1-aaaaaaaaaaaaaaaaaaaaaaaa-0',
    symbol: 'BTCUSDT',
    side: 'buy',
    positionSide: 'long',
    quantity: '1.5',
    type: 'market',
    limitPrice: null,
    timeInForce: 'ioc',
    reduceOnly: false,
  };
  const reqFilled: OrderRequest = { ...reqActive, clientOrderId: 'pa1-bbbbbbbbbbbbbbbbbbbbbbbb-0' };
  const reqConflict: OrderRequest = { ...reqActive, clientOrderId: 'pa1-cccccccccccccccccccccccc-0' };
  const reqAbsent: OrderRequest = { ...reqActive, clientOrderId: 'pa1-dddddddddddddddddddddddd-0' };
  const reqDeepHistory: OrderRequest = { ...reqActive, clientOrderId: 'pa1-eeeeeeeeeeeeeeeeeeeeeeee-0' };
  const reqTooManyRecent: OrderRequest = { ...reqActive, clientOrderId: 'pa1-ffffffffffffffffffffffff-0' };

  const coiActive = clientOrderIndexOf(reqActive.clientOrderId);
  const coiFilled = clientOrderIndexOf(reqFilled.clientOrderId);
  const coiConflict = clientOrderIndexOf(reqConflict.clientOrderId);
  const coiDeepHistory = clientOrderIndexOf(reqDeepHistory.clientOrderId);
  const coiTooManyRecent = clientOrderIndexOf(reqTooManyRecent.clientOrderId);

  const ordersByCoi = new Map<number, Record<string, unknown>>([
    [coiActive, {
      order_id: '9001', order_index: 9001, client_order_index: coiActive, market_index: 1, owner_account_index: 123456,
      is_ask: false, initial_base_amount: '1.5', filled_base_amount: '0', remaining_base_amount: '1.5', status: 'open', timestamp: NOW_MS,
    }],
    [coiFilled, {
      order_id: '9002', order_index: 9002, client_order_index: coiFilled, market_index: 1, owner_account_index: 123456,
      is_ask: false, initial_base_amount: '1.5', filled_base_amount: '1.5', remaining_base_amount: '0', status: 'filled', timestamp: NOW_MS,
    }],
    [coiConflict, {
      order_id: '9003', order_index: 9003, client_order_index: coiConflict, market_index: 1, owner_account_index: 123456,
      is_ask: false, initial_base_amount: '1.5', filled_base_amount: '1.5', remaining_base_amount: '0', status: 'filled', timestamp: NOW_MS,
    }],
    [coiDeepHistory, {
      order_id: '9004', order_index: 9004, client_order_index: coiDeepHistory, market_index: 1, owner_account_index: 123456,
      is_ask: false, initial_base_amount: '1.5', filled_base_amount: '1.5', remaining_base_amount: '0', status: 'filled', created_at: NOW_MS, timestamp: NOW_MS,
    }],
    [coiTooManyRecent, {
      order_id: '9005', order_index: 9005, client_order_index: coiTooManyRecent, market_index: 1, owner_account_index: 123456,
      is_ask: false, initial_base_amount: '1.5', filled_base_amount: '1.5', remaining_base_amount: '0', status: 'filled', created_at: NOW_MS, timestamp: NOW_MS,
    }],
  ]);

  let tradeCalls = 0;
  let tradeMode: 'default' | 'deep-history' | 'too-many-recent' = 'default';

  const fetchImpl: FetchLike = async url => {
    if (url.includes('/orderBookDetails')) return jsonResponse(sampleOrderBookDetails('lighter'));
    if (url.includes('/accountOrders?')) {
      const u = new URL(url);
      const coi = Number(u.searchParams.get('client_order_indexes'));
      const found = ordersByCoi.get(coi);
      return jsonResponse({ code: 200, orders: found ? [found] : [] });
    }
    if (url.includes('/trades')) {
      tradeCalls++;
      const u = new URL(url);
      const cur = u.searchParams.get('cursor') ?? '';
      if (tradeMode === 'deep-history') {
        // 第 1 页包含目标成交，第 2 页时间戳跌破 created_at - 5 分钟且游标永不为空（模拟账户 >1000 笔历史成交）
        if (!cur) {
          return jsonResponse({
            code: 200,
            trades: [
              { trade_id: 41, market_id: 1, bid_order_id: '9004', bid_account_id: 123456, size: '1.5', price: '80150', timestamp: NOW_MS },
              { trade_id: 40, market_id: 1, bid_order_id: '8888', bid_account_id: 123456, size: '1.0', price: '80000', timestamp: NOW_MS - 60_000 },
            ],
            next_cursor: 'hist-page-2',
          });
        }
        return jsonResponse({
          code: 200,
          trades: [
            { trade_id: 39, market_id: 1, bid_order_id: '8887', bid_account_id: 123456, size: '1.0', price: '79900', timestamp: NOW_MS - 10 * 60_000 },
          ],
          next_cursor: `hist-page-${tradeCalls + 1}`,
        });
      }
      if (tradeMode === 'too-many-recent') {
        // 超过 10 页仍在 5 分钟时间窗内且游标未结束：必须 fail-closed 拒信（L093）
        const pageNum = cur ? Number(cur.replace('recent-', '')) : 1;
        return jsonResponse({
          code: 200,
          trades: [
            { trade_id: 1000 - pageNum, market_id: 1, bid_order_id: '8886', bid_account_id: 123456, size: '0.1', price: '80000', timestamp: NOW_MS - pageNum * 1_000 },
          ],
          next_cursor: `recent-${pageNum + 1}`,
        });
      }
      if (!cur) {
        return jsonResponse({
          code: 200,
          trades: [
            { trade_id: 1, market_id: 1, bid_order_id: '9002', bid_account_id: 123456, size: '0.5', price: '80000', timestamp: NOW_MS },
            { trade_id: 3, market_id: 1, bid_order_id: '9003', bid_account_id: 123456, size: '1.0', price: '80000', timestamp: NOW_MS - 1_000 },
          ],
          next_cursor: 't-page-2',
        });
      }
      return jsonResponse({
        code: 200,
        trades: [
          { trade_id: 2, market_id: 1, bid_order_id: '9002', bid_account_id: 123456, size: '1.0', price: '80300', timestamp: NOW_MS - 2_000 },
        ],
        next_cursor: '',
      });
    }
    return jsonResponse({ code: 404 }, 404);
  };

  const binding = bindingOf('lighter');
  const connector = createLighterConnector({
    venue: 'lighter',
    credentials: () => keyOf('lighter'),
    fetchImpl,
    now: () => NOW_MS,
    signerFactory: async cfg => createStubSigner(cfg),
    signerProblem: () => null,
  });

  // 1. 活跃零成交委托：不请求 /trades
  const activeReport = await connector.query(binding, reqActive, {
    signal: AbortSignal.timeout(5_000),
    remoteId: lighterRemoteIdOf(coiActive),
  });
  assert.ok(activeReport);
  assert.equal(activeReport.status, 'new');
  assert.equal(activeReport.terminal, false);
  assert.equal(activeReport.remoteId, lighterRemoteIdOf(coiActive));
  assert.equal(tradeCalls, 0, '零成交委托不应扫描 /api/v1/trades');
  assert.ok(parseOrderReport(activeReport, reqActive, lighterRemoteIdOf(coiActive)));

  // 2. 精确查单 + 分页成交加权均价：(0.5*80000 + 1.0*80300) / 1.5 = 80200
  const filledReport = await connector.query(binding, reqFilled, {
    signal: AbortSignal.timeout(5_000),
    remoteId: lighterRemoteIdOf(coiFilled),
  });
  assert.ok(filledReport);
  assert.equal(filledReport.status, 'filled');
  assert.equal(filledReport.terminal, true);
  assert.equal(filledReport.filledQuantity, '1.5');
  assert.equal(filledReport.averagePrice, '80200');
  assert.ok(parseOrderReport(filledReport, reqFilled, lighterRemoteIdOf(coiFilled)));

  // 3. 查无返回 null（经 /accountOrders 直接确认，不翻历史委托）
  const absentReport = await connector.query(binding, reqAbsent, { signal: AbortSignal.timeout(5_000) });
  assert.equal(absentReport, null);

  // 4. L093 成交明细合计 1.0 与订单 filled_base_amount 1.5 冲突 -> read-failed
  await assert.rejects(
    () => connector.query(binding, reqConflict, { signal: AbortSignal.timeout(5_000) }),
    error => error instanceof VenueError && error.kind === 'read-failed' && /逐笔成交合计不一致/.test(error.message),
  );

  // 5. 账户历史成交超过 10 页但按倒序越过委托创建前 5 分钟窗口：早停收敛，不误报 read-failed
  tradeMode = 'deep-history';
  const beforeDeep = tradeCalls;
  const deepReport = await connector.query(binding, reqDeepHistory, { signal: AbortSignal.timeout(5_000) });
  assert.ok(deepReport);
  assert.equal(deepReport.status, 'filled');
  assert.equal(deepReport.averagePrice, '80150');
  assert.equal(tradeCalls - beforeDeep, 2, '越过时间窗第 2 页即早停');

  // 6. 10 页都在 5 分钟时间窗内且仍有下一页游标：fail-closed 报 read-failed
  tradeMode = 'too-many-recent';
  await assert.rejects(
    () => connector.query(binding, reqTooManyRecent, { signal: AbortSignal.timeout(5_000) }),
    error => error instanceof VenueError && error.kind === 'read-failed' && /分页上限/.test(error.message),
  );
  tradeMode = 'default';

  // 7. cancel()：已终态直接返回终态报告，未终态报 not-sent
  const canceledTerminal = await connector.cancel(binding, reqFilled, {
    signal: AbortSignal.timeout(5_000),
    beforeSend: () => {},
  });
  assert.equal(canceledTerminal.status, 'filled');
  await assert.rejects(
    () => connector.cancel(binding, reqActive, { signal: AbortSignal.timeout(5_000), beforeSend: () => {} }),
    error => error instanceof VenueError && error.kind === 'not-sent' && /不支持撤单/.test(error.message),
  );
});

test('账户核验与 L207 文件吊销（拒绝 RH 157、未注册 key、无效私钥与签名失败）', async () => {
  const signerLog = { signed: [] as LighterOrderInput[], closed: 0, configs: [] as LighterSignerConfig[] };
  let registeredKeys: unknown[] = [{ account_index: 555666, api_key_index: 12, public_key: 'ab'.repeat(40) }];
  let nonceStatus = 200;

  const fetchImpl: FetchLike = async (url, init) => {
    if (url.includes('/account?by=index&value=555666')) {
      return jsonResponse({ code: 200, accounts: [{ account_index: 555666, collateral: '100', available_balance: '100', positions: [] }] });
    }
    if (url.includes('/account?by=index&value=999999')) {
      return jsonResponse({ code: 200, accounts: [] });
    }
    if (url.includes('/apikeys?')) {
      return jsonResponse({ code: 200, api_keys: registeredKeys });
    }
    if (url.includes('/nextNonce?')) {
      const headers = new Headers(init.headers);
      assert.ok(headers.get('authorization')?.startsWith('stub-auth:'));
      if (nonceStatus !== 200) return jsonResponse({ code: 21104, message: 'invalid auth' }, nonceStatus);
      return jsonResponse({ code: 200, nonce: 0 });
    }
    return jsonResponse({}, 404);
  };

  // 1. 签名器缺失时直接拒绝
  await assert.rejects(
    () => verifyLighterAccount({
      venue: 'lighter',
      key: { accountIndex: 555666, apiKeyIndex: 12, privateKey: VALID_PK },
      signal: AbortSignal.timeout(5_000),
      fetchImpl,
      signerFactory: async cfg => createStubSigner(cfg, signerLog),
      signerProblem: () => 'WASM 签名器未安装',
    }),
    error => error instanceof LighterAccountDenied && /WASM 签名器未安装/.test(error.message),
  );

  // 2. RH 拒绝 apiKeyIndex = 157
  await assert.rejects(
    () => verifyLighterAccount({
      venue: 'rh-lighter',
      key: { accountIndex: 555666, apiKeyIndex: 157, privateKey: VALID_PK },
      signal: AbortSignal.timeout(5_000),
      fetchImpl,
      signerFactory: async cfg => createStubSigner(cfg, signerLog),
      signerProblem: () => null,
    }),
    error => error instanceof LighterAccountDenied && /157/.test(error.message),
  );

  // 3. 账户不存在拒绝，且临时签名器被 close
  const closedBefore = signerLog.closed;
  await assert.rejects(
    () => verifyLighterAccount({
      venue: 'lighter',
      key: { accountIndex: 999999, apiKeyIndex: 12, privateKey: VALID_PK },
      signal: AbortSignal.timeout(5_000),
      fetchImpl,
      signerFactory: async cfg => createStubSigner(cfg, signerLog),
      signerProblem: () => null,
    }),
    error => error instanceof LighterAccountDenied && /未找到/.test(error.message),
  );
  assert.equal(signerLog.closed, closedBefore + 1);

  // 4. 未注册 apiKeyIndex 拒绝
  registeredKeys = [];
  await assert.rejects(
    () => verifyLighterAccount({
      venue: 'lighter',
      key: { accountIndex: 555666, apiKeyIndex: 12, privateKey: VALID_PK },
      signal: AbortSignal.timeout(5_000),
      fetchImpl,
      signerFactory: async cfg => createStubSigner(cfg, signerLog),
      signerProblem: () => null,
    }),
    error => error instanceof LighterAccountDenied && /未注册/.test(error.message),
  );

  // 5. 私钥鉴权被 nextNonce 拒绝（401）
  registeredKeys = [{ account_index: 555666, api_key_index: 12, public_key: 'ab'.repeat(40) }];
  nonceStatus = 401;
  await assert.rejects(
    () => verifyLighterAccount({
      venue: 'lighter',
      key: { accountIndex: 555666, apiKeyIndex: 12, privateKey: VALID_PK },
      signal: AbortSignal.timeout(5_000),
      fetchImpl,
      signerFactory: async cfg => createStubSigner(cfg, signerLog),
      signerProblem: () => null,
    }),
    error => error instanceof LighterAccountDenied && /拒绝/.test(error.message) && !error.message.includes(VALID_PK),
  );

  // 6. 成功保存、视图打码、RH 文件名独立，以及 L207 删除磁盘文件即刻吊销
  nonceStatus = 200;
  const dir = mkdtempSync(join(tmpdir(), 'tp-lighter-acct-'));
  try {
    const rhAccount = createLighterAccount({
      venue: 'rh-lighter',
      dir,
      now: () => NOW_MS,
      fetchImpl,
      signerFactory: async cfg => createStubSigner(cfg, signerLog),
      signerProblem: () => null,
    });
    assert.equal(rhAccount.view().configured, false);
    assert.equal(rhAccount.view().venue, 'rh-lighter');

    // RH 录入 157 或带 0x 私钥在 parseInput 即报 400（且报错绝不含私钥）
    await assert.rejects(
      () => rhAccount.update({ accountIndex: '555666', apiKeyIndex: '157', privateKey: VALID_PK }),
      error => error instanceof ContractError && error.status === 400 && /157/.test(error.message),
    );
    const badPk = `0x${VALID_PK}`;
    await assert.rejects(
      () => rhAccount.update({ accountIndex: '555666', apiKeyIndex: '12', privateKey: badPk }),
      error => error instanceof ContractError && error.status === 400 && !error.message.includes(VALID_PK),
    );

    // 大写十六进制保存时统一转小写
    await rhAccount.update({ accountIndex: '555666', apiKeyIndex: '12', privateKey: VALID_PK.toUpperCase() });
    const creds = rhAccount.credentials();
    assert.ok(creds);
    assert.equal(creds.accountIndex, 555666);
    assert.equal(creds.accountId, '555666');
    assert.equal(creds.apiKeyIndex, 12);
    assert.equal(creds.privateKey, VALID_PK);
    assert.equal(creds.credentialVersion, 1);

    const view = rhAccount.view();
    assert.equal(view.configured, true);
    assert.equal(view.status, 'ready');
    assert.equal(view.accountIndexMasked, '55…66');
    assert.equal(view.apiKeyIndex, 12);
    assert.equal(view.signerProblem, null);

    // L207：删除磁盘文件后立即可感知并清空内存凭据
    unlinkSync(join(dir, RH_LIGHTER_ACCOUNT_FILE));
    assert.equal(rhAccount.credentials(), null);
    assert.equal(rhAccount.view().configured, false);
    assert.equal(LIGHTER_ACCOUNT_FILE, 'lighter-account.json');
    assert.equal(RH_LIGHTER_ACCOUNT_FILE, 'rh-lighter-account.json');
    rhAccount.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Lighter 账户文件权限与符号链接守卫（POSIX 600）', { skip: process.platform === 'win32' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-lighter-posix-'));
  const fetchImpl: FetchLike = async url => {
    if (url.includes('/account?by=index&value=555666')) return jsonResponse({ code: 200, accounts: [{ account_index: 555666 }] });
    if (url.includes('/apikeys?')) return jsonResponse({ code: 200, api_keys: [{ account_index: 555666, api_key_index: 12, public_key: 'ab'.repeat(40) }] });
    if (url.includes('/nextNonce?')) return jsonResponse({ code: 200, nonce: 1 });
    return jsonResponse({ code: 404 }, 404);
  };
  try {
    const account = createLighterAccount({
      venue: 'lighter',
      dir,
      now: () => NOW_MS,
      fetchImpl,
      signerFactory: async cfg => createStubSigner(cfg),
      signerProblem: () => null,
    });
    await account.update({ accountIndex: '555666', apiKeyIndex: '12', privateKey: VALID_PK });
    const filePath = join(dir, LIGHTER_ACCOUNT_FILE);
    assert.equal(statSync(filePath).mode & 0o777, 0o600);

    chmodSync(filePath, 0o644);
    assert.equal(account.credentials(), null);
    assert.match(account.view().error, /600/);

    unlinkSync(filePath);
    const other = join(dir, 'other.json');
    writeFileSync(other, '{}', { mode: 0o600 });
    symlinkSync(other, filePath);
    assert.equal(account.credentials(), null);
    assert.match(account.view().error, /普通文件/);
    account.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('nativePositions() 排除 CL/BZ/XAU 且双场所 USDC / USDG 币种分离，preflight 转换错误类型', async () => {
  for (const venue of ['lighter', 'rh-lighter'] as const) {
    const settle = venue === 'lighter' ? 'USDC' : 'USDG';
    const fetchImpl: FetchLike = async url => {
      if (url.includes('/orderBookDetails')) return jsonResponse(sampleOrderBookDetails(venue));
      if (url.includes('/account?by=index&value=123456')) {
        return jsonResponse({
          code: 200,
          accounts: [
            {
              account_index: 123456,
              collateral: '5000.50',
              available_balance: '3200.25',
              total_asset_value: '5120.75',
              positions: [
                {
                  symbol: 'BTC',
                  position: '0.25',
                  sign: 1,
                  position_value: '20000',
                  avg_entry_price: '79500',
                  unrealized_pnl: '125.25',
                  allocated_margin: '1000',
                  initial_margin_fraction: '5',
                  liquidation_price: '60000',
                  margin_mode: 0,
                },
                {
                  symbol: 'AAPL',
                  position: '10',
                  sign: -1,
                  position_value: '2102.5',
                  avg_entry_price: '210.0',
                  unrealized_pnl: '-5',
                  allocated_margin: '420.5',
                  initial_margin_fraction: '20',
                  liquidation_price: '250',
                  margin_mode: 1,
                },
                { symbol: 'CL', position: '5', sign: 1, position_value: '350', unrealized_pnl: '0', allocated_margin: '35' },
                { symbol: 'BZ', position: '2', sign: -1, position_value: '150', unrealized_pnl: '0', allocated_margin: '15' },
                { symbol: 'XAU', position: '1', sign: 1, position_value: '2800', unrealized_pnl: '0', allocated_margin: '280' },
                { symbol: 'ETH', position: '0', sign: 0, position_value: '0', unrealized_pnl: '0', allocated_margin: '0' },
              ],
            },
          ],
        });
      }
      if (url.includes('/accountActiveOrders')) return jsonResponse({ code: 200, orders: [] });
      if (url.includes('/apikeys')) return jsonResponse({ code: 200, api_keys: [] });
      return jsonResponse({}, 404);
    };

    const binding = bindingOf(venue);
    const connector = createLighterConnector({
      venue,
      credentials: () => keyOf(venue, { privateKey: venue === 'lighter' ? VALID_PK : OTHER_PK }),
      fetchImpl,
      now: () => NOW_MS,
      signerFactory: async cfg => createStubSigner(cfg),
      signerProblem: () => null,
    });

    const pos = await connector.nativePositions!(binding, { signal: AbortSignal.timeout(5_000) });
    assert.equal(pos.venue, venue);
    assert.equal(pos.accountId, '123456');
    assert.equal(pos.positions.length, 2);
    assert.deepEqual(pos.positions.map(item => item.symbol), ['BTCUSDT', 'AAPLUSDT']);
    assert.equal(pos.positions[0]!.quoteCurrency, settle);
    assert.equal(pos.positions[0]!.assetClass, 'crypto');
    assert.equal(pos.positions[0]!.side, 'long');
    assert.equal(pos.positions[0]!.leverage, '20');
    assert.equal(pos.positions[0]!.marginMode, 'cross');
    assert.equal(pos.positions[1]!.quoteCurrency, settle);
    assert.equal(pos.positions[1]!.assetClass, 'equity');
    assert.equal(pos.positions[1]!.side, 'short');
    assert.equal(pos.positions[1]!.leverage, '5');
    assert.equal(pos.positions[1]!.marginMode, 'isolated');

    const bal = await connector.accountBalance!(binding, { signal: AbortSignal.timeout(5_000) });
    assert.equal(bal.venue, venue);
    assert.equal(bal.currency, settle);
    assert.equal(bal.equity, '5120.75');
    assert.equal(bal.walletBalance, '5000.5');
    assert.equal(bal.available, '3200.25');
    assert.equal(bal.unrealizedPnl, '120.25');
    assert.equal(bal.initialMargin, '1750.5');

    const snap = await connector.account(binding, ['BTCUSDT', 'AAPLUSDT'], { signal: AbortSignal.timeout(5_000) });
    assert.equal(snap.venue, venue);
    assert.equal(snap.positionModes.BTCUSDT, 'one-way');
    assert.equal(snap.positions.length, 2);

    // preflight 遇到未注册 apiKey 时抛出 PreflightError
    await assert.rejects(
      () => connector.preflight!(binding, { signal: AbortSignal.timeout(5_000) }),
      error => error instanceof PreflightError && /未注册/.test(error.message),
    );
  }
});

for (const row of [{}, { client_order_index: 'bad' }, { client_order_index: 7 }]) {
  test(`原号证据 Lighter：精确查单返回无效或无关客户号时不算查无 ${JSON.stringify(row)}`, async () => {
    const connector = createLighterConnector({
      venue: 'lighter', credentials: () => keyOf('lighter'), now: () => NOW_MS,
      signerFactory: async cfg => createStubSigner(cfg), signerProblem: () => null,
      fetchImpl: async url => {
        if (url.includes('/orderBookDetails')) return jsonResponse(sampleOrderBookDetails('lighter'));
        if (url.includes('/accountOrders?')) return jsonResponse({ code: 200, orders: [row] });
        return jsonResponse({}, 404);
      },
    });
    await assert.rejects(connector.query(bindingOf('lighter'), {
      clientOrderId: 'pa1-eeeeeeeeeeeeeeeeeeeeeeee-0', symbol: 'BTCUSDT', side: 'buy', positionSide: 'long',
      quantity: '0.5', type: 'market', limitPrice: null, timeInForce: 'ioc', reduceOnly: false,
    }, { signal: AbortSignal.timeout(5_000) }), error => error instanceof VenueError && error.kind === 'read-failed');
  });
}

test('查单异常结构拒判查无、成交游标循环拒信，以及方向/数量身份冲突报 read-failed', async () => {
  const req: OrderRequest = {
    clientOrderId: 'pa1-eeeeeeeeeeeeeeeeeeeeeeee-0',
    symbol: 'BTCUSDT',
    side: 'buy',
    positionSide: 'long',
    quantity: '0.5',
    type: 'market',
    limitPrice: null,
    timeInForce: 'ioc',
    reduceOnly: false,
  };
  const coi = clientOrderIndexOf(req.clientOrderId);

  // 1. /accountOrders 返回损坏结构 -> read-failed（绝不误判为查无 null）
  const malformedConnector = createLighterConnector({
    venue: 'lighter',
    credentials: () => keyOf('lighter'),
    now: () => NOW_MS,
    signerFactory: async cfg => createStubSigner(cfg),
    signerProblem: () => null,
    fetchImpl: async url => {
      if (url.includes('/orderBookDetails')) return jsonResponse(sampleOrderBookDetails('lighter'));
      if (url.includes('/accountOrders?')) return jsonResponse({ code: 200, orders: 'not-an-array' });
      return jsonResponse({}, 404);
    },
  });
  await assert.rejects(
    () => malformedConnector.query(bindingOf('lighter'), req, { signal: AbortSignal.timeout(5_000) }),
    error => error instanceof VenueError && error.kind === 'read-failed',
  );

  // 2. 成交分页游标循环 -> read-failed
  const loopConnector = createLighterConnector({
    venue: 'lighter',
    credentials: () => keyOf('lighter'),
    now: () => NOW_MS,
    signerFactory: async cfg => createStubSigner(cfg),
    signerProblem: () => null,
    fetchImpl: async url => {
      if (url.includes('/orderBookDetails')) return jsonResponse(sampleOrderBookDetails('lighter'));
      if (url.includes('/accountOrders?')) {
        return jsonResponse({
          code: 200,
          orders: [{
            order_id: '778',
            client_order_index: coi,
            market_index: 1,
            owner_account_index: 123456,
            is_ask: false,
            initial_base_amount: '0.5',
            filled_base_amount: '0.5',
            remaining_base_amount: '0',
            status: 'filled',
            timestamp: NOW_MS,
          }],
        });
      }
      if (url.includes('/trades')) {
        return jsonResponse({ code: 200, trades: [], next_cursor: 'stuck-cursor' });
      }
      return jsonResponse({}, 404);
    },
  });
  await assert.rejects(
    () => loopConnector.query(bindingOf('lighter'), req, { signal: AbortSignal.timeout(5_000) }),
    error => error instanceof VenueError && error.kind === 'read-failed' && /游标循环/.test(error.message),
  );

  // 3. 查到相同 client_order_index 但 is_ask 与请求不符 -> read-failed
  const mismatchConnector = createLighterConnector({
    venue: 'lighter',
    credentials: () => keyOf('lighter'),
    now: () => NOW_MS,
    signerFactory: async cfg => createStubSigner(cfg),
    signerProblem: () => null,
    fetchImpl: async url => {
      if (url.includes('/orderBookDetails')) return jsonResponse(sampleOrderBookDetails('lighter'));
      if (url.includes('/accountOrders?')) {
        return jsonResponse({
          code: 200,
          orders: [
            {
              order_id: '777',
              client_order_index: coi,
              market_index: 1,
              owner_account_index: 123456,
              is_ask: true, // 请求是 buy（is_ask=false），冲突
              initial_base_amount: '0.5',
              filled_base_amount: '0',
              remaining_base_amount: '0.5',
              status: 'open',
            },
          ],
        });
      }
      return jsonResponse({}, 404);
    },
  });
  await assert.rejects(
    () => mismatchConnector.query(bindingOf('lighter'), req, { signal: AbortSignal.timeout(5_000) }),
    error => error instanceof VenueError && error.kind === 'read-failed' && /方向与请求不一致/.test(error.message),
  );
});

test('Lighter 回归（P0-1/P1-14/P1-15/P1-16）：64 位 bid_id/ask_id 成交核对、sendTx 白名单拒单、查重截断与乘数严格校验', async () => {
  const req: OrderRequest = {
    clientOrderId: 'pa1-ffffffffffffffffffffffff-0',
    symbol: 'BTCUSDT',
    side: 'buy',
    positionSide: 'long',
    quantity: '0.5',
    type: 'limit',
    limitPrice: '80000.5',
    timeInForce: 'ioc',
    reduceOnly: false,
  };
  const coi = clientOrderIndexOf(req.clientOrderId);
  const bigOrderId = '9007199254740993';
  const bigTradeId = '9007199254740997';
  const rawJson = (text: string, status = 200) => new Response(text, { status, headers: { 'content-type': 'application/json' } });

  // P0-1: 真实 Lighter /api/v1/trades 返回 64 位整数 bid_id/ask_id + trade_id + bid_client_id，经 http.ts 保真匹配
  let tradesBody = `{"code":200,"trades":[{"trade_id":${bigTradeId},"bid_id":${bigOrderId},"bid_id_str":"${bigOrderId}","bid_client_id":${coi},"size":"0.5","price":"80000.1"}]}`;
  let orderExtra = '';
  let orderNextCursor = '';
  let duplicateOrder = false;
  const p0Connector = createLighterConnector({
    venue: 'lighter',
    credentials: () => keyOf('lighter'),
    now: () => NOW_MS,
    signerFactory: async cfg => createStubSigner(cfg),
    signerProblem: () => null,
    fetchImpl: async url => {
      if (url.includes('/orderBookDetails')) return jsonResponse(sampleOrderBookDetails('lighter'));
      if (url.includes('/accountOrders?')) {
        const row = `{"order_index":${bigOrderId},"client_order_index":${coi},"market_index":1,"owner_account_index":123456,"is_ask":false,"initial_base_amount":"0.5","filled_base_amount":"0.5","remaining_base_amount":"0","reduce_only":false,"type":"market","time_in_force":"immediate-or-cancel","price":"80000.50","status":"filled","timestamp":${NOW_MS}${orderExtra}}`;
        const rows = duplicateOrder ? `${row},${row}` : row;
        return rawJson(`{"code":200,"orders":[${rows}]${orderNextCursor}}`);
      }
      if (url.includes('/trades')) return rawJson(tradesBody);
      return jsonResponse({}, 404);
    },
  });
  const okReport = await p0Connector.query(bindingOf('lighter'), req, { signal: AbortSignal.timeout(5_000) });
  assert.deepEqual([okReport?.remoteId, okReport?.filledQuantity, okReport?.averagePrice, okReport?.status], [lighterRemoteIdOf(coi), '0.5', '80000.1', 'filled']);

  // P0-1 冲突路径：bid_client_id 与原 clientOrderIndex 不符 -> read-failed
  tradesBody = `{"code":200,"trades":[{"trade_id":${bigTradeId},"bid_id":${bigOrderId},"bid_client_id":${coi + 1},"size":"0.5","price":"80000.1"}]}`;
  await assert.rejects(
    () => p0Connector.query(bindingOf('lighter'), req, { signal: AbortSignal.timeout(5_000) }),
    err => err instanceof VenueError && err.kind === 'read-failed' && /客户订单序号/.test(err.message),
  );
  // P0-1 冲突路径：bid_id_str 与 bid_id 不一致 -> read-failed
  tradesBody = `{"code":200,"trades":[{"trade_id":${bigTradeId},"bid_id":${bigOrderId},"bid_id_str":"9007199254740994","size":"0.5","price":"80000.1"}]}`;
  await assert.rejects(
    () => p0Connector.query(bindingOf('lighter'), req, { signal: AbortSignal.timeout(5_000) }),
    err => err instanceof VenueError && err.kind === 'read-failed' && /编号字段不一致/.test(err.message),
  );
  tradesBody = `{"code":200,"trades":[{"trade_id":${bigTradeId},"bid_id":${bigOrderId},"size":"0.5","price":"80000.1"}]}`;

  // P1-15: findRawOrder 重复 client_order_index / next_cursor 截断，以及 query() reduce_only/type/TIF/limitPrice 不一致 -> read-failed
  duplicateOrder = true;
  await assert.rejects(() => p0Connector.query(bindingOf('lighter'), req, { signal: AbortSignal.timeout(5_000) }), err => err instanceof VenueError && err.kind === 'read-failed');
  duplicateOrder = false;
  orderNextCursor = ',"next_cursor":"more-orders"';
  await assert.rejects(() => p0Connector.query(bindingOf('lighter'), req, { signal: AbortSignal.timeout(5_000) }), err => err instanceof VenueError && err.kind === 'read-failed');
  orderNextCursor = '';
  for (const badField of [',"reduce_only":true', ',"type":"limit"', ',"time_in_force":"good-till-time"', ',"price":"81000.00"']) {
    orderExtra = badField;
    await assert.rejects(
      () => p0Connector.query(bindingOf('lighter'), req, { signal: AbortSignal.timeout(5_000) }),
      err => err instanceof VenueError && err.kind === 'read-failed',
      badField,
    );
  }
  orderExtra = '';

  // P1-14: sendTx 仅白名单 pre-exec 码且无 tx_hash 判 rejected；23000 限流 / 未知码 / 非 JSON 400 / 带 tx_hash 均归 uncertain
  let sendTxReply: () => Response = () => jsonResponse({ code: 23000, message: 'rate limit' }, 200);
  const placeConnector = createLighterConnector({
    venue: 'lighter',
    credentials: () => keyOf('lighter'),
    now: () => NOW_MS,
    signerFactory: async cfg => createStubSigner(cfg),
    signerProblem: () => null,
    fetchImpl: async url => {
      if (url.includes('/orderBookDetails')) return jsonResponse(sampleOrderBookDetails('lighter'));
      if (url.includes('/nextNonce')) return jsonResponse({ code: 200, nonce: 1 });
      if (url.includes('/sendTx')) return sendTxReply();
      return jsonResponse({}, 404);
    },
  });
  for (const [label, reply] of [
    ['23000 限流', () => jsonResponse({ code: 23000, message: 'too many requests' }, 200)],
    ['未知码 30000', () => jsonResponse({ code: 30000, message: 'internal' }, 400)],
    ['非 JSON 400', () => new Response('Bad Request', { status: 400 })],
    ['带 tx_hash 的 21706', () => jsonResponse({ code: 21706, tx_hash: '0xabc', message: 'rejected?' }, 400)],
  ] as const) {
    sendTxReply = reply;
    await assert.rejects(
      () => placeConnector.place(bindingOf('lighter'), req, { signal: AbortSignal.timeout(5_000), beforeSend: () => undefined }),
      err => err instanceof VenueError && err.kind === 'uncertain',
      label,
    );
  }
  sendTxReply = () => jsonResponse({ code: 21706, message: 'insufficient margin' }, 400);
  await assert.rejects(
    () => placeConnector.place(bindingOf('lighter'), req, { signal: AbortSignal.timeout(5_000), beforeSend: () => undefined }),
    err => err instanceof VenueError && err.kind === 'rejected',
  );

  // P1-15: account() 跨市场同 client_order_index 均保留；同市场重号或带 next_cursor 报 read-failed
  let activeOrdersForMarket: (marketId: number) => Record<string, unknown> = (marketId: number) => ({ code: 200, orders: [{ client_order_index: coi, market_index: marketId }] });
  let acctPositions: unknown[] = [];
  const acctConnector = createLighterConnector({
    venue: 'lighter',
    credentials: () => keyOf('lighter'),
    now: () => NOW_MS,
    signerFactory: async cfg => createStubSigner(cfg),
    signerProblem: () => null,
    fetchImpl: async url => {
      if (url.includes('/orderBookDetails')) return jsonResponse(sampleOrderBookDetails('lighter'));
      if (url.includes('/accountActiveOrders')) {
        const mid = Number(new URL(url).searchParams.get('market_id'));
        return jsonResponse(activeOrdersForMarket(mid));
      }
      if (url.includes('/account?by=index')) {
        return jsonResponse({ code: 200, accounts: [{ account_index: 123456, positions: acctPositions }] });
      }
      return jsonResponse({}, 404);
    },
  });
  const snap = await acctConnector.account(bindingOf('lighter'), ['BTCUSDT', 'AAPLUSDT'], { signal: AbortSignal.timeout(5_000) });
  assert.equal(snap.openOrders.length, 2);
  assert.deepEqual(snap.openOrders.map(o => o.symbol).sort(), ['AAPLUSDT', 'BTCUSDT']);

  activeOrdersForMarket = (mid) => ({ code: 200, orders: [{ order_id: '1', market_index: mid }], next_cursor: 'page2' } as never);
  await assert.rejects(() => acctConnector.account(bindingOf('lighter'), ['BTCUSDT'], { signal: AbortSignal.timeout(5_000) }), err => err instanceof VenueError && err.kind === 'read-failed');

  activeOrdersForMarket = (mid) => ({ code: 200, orders: [{ order_id: '1', market_index: mid }, { order_id: '1', market_index: mid }] });
  await assert.rejects(() => acctConnector.account(bindingOf('lighter'), ['BTCUSDT'], { signal: AbortSignal.timeout(5_000) }), err => err instanceof VenueError && err.kind === 'read-failed');

  activeOrdersForMarket = () => ({ code: 200, orders: [] });
  acctPositions = [
    { symbol: 'BTC', position: '1', sign: 1 },
    { symbol: 'BTC', position: '2', sign: 1 },
  ];
  await assert.rejects(() => acctConnector.account(bindingOf('lighter'), ['BTCUSDT'], { signal: AbortSignal.timeout(5_000) }), err => err instanceof VenueError && err.kind === 'read-failed');

  // P1-16: lighter-market 严格拒绝非 undefined 的小数/null/科学计数法乘数
  for (const badMult of [{ multiplier: '0.001' }, { multiplier: null }, { multiplier: '1e3' }, { quote_multiplier: '10' }, { quote_multiplier: null }]) {
    const details = sampleOrderBookDetails('lighter');
    Object.assign(details.order_book_details[0]!, badMult);
    const badMarket = createLighterMarket({
      venue: 'lighter',
      now: () => NOW_MS,
      fetchImpl: async () => jsonResponse(details),
    });
    await assert.rejects(
      () => badMarket.contract('BTCUSDT', AbortSignal.timeout(5_000)),
      err => err instanceof Error && /乘数/.test(err.message),
      JSON.stringify(badMult),
    );
  }
});

test('P1-5/P1-8/P2-16/P2-18/P2-19 Lighter：单飞 429 防惊群与防 DOMException、fillsForOrder 倒序早停/空页游标/null账户、non_ioc、HTML 403 瞬态与时钟回拨', async () => {
  // 1) P1-5: lighter-market readCatalog 单飞领队 429 不惊群，waiter 中止抛 VenueError('read-failed') 非 DOMException
  let catalogCalls = 0;
  let releaseCatalog!: () => void;
  const catalogGate = new Promise<void>(resolve => { releaseCatalog = resolve; });
  const market429 = createLighterMarket({
    venue: 'lighter',
    now: () => NOW_MS,
    fetchImpl: async (_url, init) => {
      catalogCalls++;
      await new Promise<void>((resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
        catalogGate.then(resolve);
      });
      return new Response('rate limited', { status: 429 });
    },
  });
  const ac1 = new AbortController(), ac2 = new AbortController(), ac3 = new AbortController();
  const c1 = market429.contract('BTCUSDT', ac1.signal);
  const c2 = market429.contract('BTCUSDT', ac2.signal);
  const c3 = market429.contract('BTCUSDT', ac3.signal);
  ac3.abort();
  await assert.rejects(c3, err => err instanceof VenueError && err.kind === 'read-failed' && !(err instanceof DOMException));
  releaseCatalog();
  const [rc1, rc2] = await Promise.allSettled([c1, c2]);
  assert.equal(rc1.status, 'rejected');
  assert.equal(rc2.status, 'rejected');
  assert.equal(catalogCalls, 1, '领队 429 失败时同批 waiter 不得触发惊群二次请求');

  // 2) P1-8: fillsForOrder 显式 sort_dir=desc、单条旧成交不得早停、空页带 cursor 拒绝、bid_account_id=null 不跳过
  const req: OrderRequest = {
    clientOrderId: 'pa1-111122223333444455556666-0',
    symbol: 'BTCUSDT', side: 'buy', positionSide: 'long',
    quantity: '0.5', type: 'limit', limitPrice: '80000', timeInForce: 'ioc', reduceOnly: false,
  };
  const coi = clientOrderIndexOf(req.clientOrderId);
  const seenTradeUrls: string[] = [];
  let tradeMode: 'single-old-then-fill' | 'empty-with-cursor' = 'single-old-then-fill';
  let inactiveStatus = 'filled';
  let inactiveFilled = '0.5';
  let clock = NOW_MS;
  const authDeadlines: number[] = [];

  const qConnector = createLighterConnector({
    venue: 'lighter',
    credentials: () => keyOf('lighter'),
    now: () => clock,
    signerFactory: async cfg => {
      const base = createStubSigner(cfg);
      return {
        ...base,
        createAuthToken(deadlineSec) {
          authDeadlines.push(deadlineSec);
          return base.createAuthToken(deadlineSec);
        },
      };
    },
    signerProblem: () => null,
    fetchImpl: async url => {
      if (url.includes('/orderBookDetails')) return jsonResponse(sampleOrderBookDetails('lighter'));
      if (url.includes('/orderBookOrders')) {
        return jsonResponse({ code: 200, bids: [{ price: '80000', remaining_base_amount: '5' }], asks: [{ price: '80010', remaining_base_amount: '5' }] });
      }
      if (url.includes('/accountActiveOrders')) return jsonResponse({ code: 200, orders: [] });
      if (url.includes('/accountOrders')) {
        return jsonResponse({
          code: 200,
          orders: [{
            order_id: '9001', market_index: 1, client_order_index: coi, owner_account_index: 123456,
            is_ask: false, reduce_only: false, type: 'market', time_in_force: 'ioc', price: '80000',
            initial_base_amount: '0.5', filled_base_amount: inactiveFilled,
            status: inactiveStatus, created_at: clock, timestamp: clock,
          }],
        });
      }
      if (url.includes('/trades?')) {
        seenTradeUrls.push(url);
        const u = new URL(url);
        assert.equal(u.searchParams.get('sort_dir'), 'desc', '必须显式请求倒序 sort_dir=desc');
        if (tradeMode === 'empty-with-cursor') {
          return jsonResponse({ code: 200, trades: [], next_cursor: 'stuck-empty' });
        }
        if (!u.searchParams.get('cursor')) {
          // 首页仅 1 条远早于 orderAnchorMs 的无关成交：缺少两条严格递减时间戳，绝不可早停，必须翻下一页
          return jsonResponse({
            code: 200,
            trades: [{ trade_id: '100', market_id: 1, bid_id: '7777', bid_account_id: 123456, size: '0.1', price: '79000', timestamp: clock - 3_600_000 }],
            next_cursor: 'page-2',
          });
        }
        // 第 2 页包含本单成交且 bid_account_id 为 null（不跳过）
        return jsonResponse({
          code: 200,
          trades: [{ trade_id: '200', market_id: 1, bid_id: '9001', bid_account_id: null, bid_client_id: coi, size: '0.5', price: '80000', timestamp: clock }],
          next_cursor: '',
        });
      }
      return jsonResponse({}, 404);
    },
  });

  const filled = await qConnector.query(bindingOf('lighter'), req, { signal: AbortSignal.timeout(5_000) });
  assert.equal(filled?.status, 'filled');
  assert.equal(filled?.filledQuantity, '0.5');
  assert.equal(filled?.averagePrice, '80000');
  assert.equal(seenTradeUrls.length, 2, '首页单条旧成交不得触发早停，应继续读取第 2 页');

  tradeMode = 'empty-with-cursor';
  await assert.rejects(
    qConnector.query(bindingOf('lighter'), req, { signal: AbortSignal.timeout(5_000) }),
    err => err instanceof VenueError && err.kind === 'read-failed' && /游标循环|空页/.test(err.message),
  );

  // 3) P2-16: canceled-margin-not-allowed / canceled-reduce-only -> reasonCode='non_ioc'；canceled-too-much-slippage -> undefined
  inactiveFilled = '0';
  for (const [st, expectedReason] of [
    ['canceled-margin-not-allowed', 'non_ioc'],
    ['canceled-reduce-only', 'non_ioc'],
    ['canceled-too-much-slippage', undefined],
  ] as const) {
    inactiveStatus = st;
    const report = await qConnector.query(bindingOf('lighter'), req, { signal: AbortSignal.timeout(5_000) });
    assert.equal(report?.status, 'canceled', st);
    assert.equal(report?.reasonCode, expectedReason, st);
  }

  // 4) P2-19: authCache 遇时钟回拨后刷新令牌，不沿用未来时刻签发的旧缓存；缺源时间戳的 REST 盘口不伪造 Quote.sourceTime
  const authCountBeforeRollback = authDeadlines.length;
  clock -= 60_000;
  await qConnector.query(bindingOf('lighter'), req, { signal: AbortSignal.timeout(5_000) });
  assert.equal(authDeadlines.length, authCountBeforeRollback + 1, '时钟回拨时必须失效 authCache 重新签发令牌');
  const quote = await qConnector.quote('BTCUSDT', { signal: AbortSignal.timeout(5_000) });
  assert.equal(quote.sourceTime, null, 'REST 盘口缺少来源时间戳时 Quote.sourceTime 须为 null，绝不伪造 receivedAt');

  // 5) P2-18: verifyLighterAccount 遇到反代 HTML 401/403/404 视为瞬态错误，绝不误判为永久 LighterAccountDenied
  for (const status of [401, 403, 404]) {
    await assert.rejects(
      verifyLighterAccount({
        venue: 'lighter',
        key: keyOf('lighter'),
        signal: AbortSignal.timeout(5_000),
        now: () => NOW_MS,
        signerFactory: async cfg => createStubSigner(cfg),
        signerProblem: () => null,
        fetchImpl: async () => new Response(`<html>${status} gateway</html>`, { status, headers: { 'content-type': 'text/html' } }),
      }),
      err => err instanceof Error && !(err instanceof LighterAccountDenied),
      `HTML ${status} 不应误判为 LighterAccountDenied`,
    );
  }

  // 6) P2-13: account() 多请求读取耗时推进虚拟时钟时，receivedAt 取入口 startedAt 保守时刻
  let acctClock = NOW_MS;
  const slowAcctConnector = createLighterConnector({
    venue: 'lighter',
    credentials: () => keyOf('lighter'),
    now: () => acctClock,
    signerFactory: async cfg => createStubSigner(cfg),
    signerProblem: () => null,
    fetchImpl: async url => {
      acctClock += 1_500;
      if (url.includes('/orderBookDetails')) return jsonResponse(sampleOrderBookDetails('lighter'));
      if (url.includes('/accountActiveOrders')) return jsonResponse({ code: 200, orders: [] });
      if (url.includes('/account?')) {
        return jsonResponse({ code: 200, accounts: [{ account_index: 123456, collateral: '100', available_balance: '100', positions: [] }] });
      }
      throw new Error(`unexpected ${url}`);
    },
  });
  const entryAt = acctClock;
  const acctSnap = await slowAcctConnector.account(bindingOf('lighter'), ['BTCUSDT'], { signal: AbortSignal.timeout(5_000) });
  assert.equal(acctSnap.receivedAt, entryAt);
  assert.ok(acctClock > entryAt);
});
