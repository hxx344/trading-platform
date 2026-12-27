// Aster 连接器与账户文件（docs/native-spread.md《Aster 与 Bitget 场所》）对替身交易所的测试：签名对拍、合约核验、盘口、下单应答分类、
// 查单、撤单、账户与持仓、凭据核对、凭据文件的保存、保留账户冲突、移除、吊销与版本只升不降。不访问网络。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { recoverAddress } from 'ethers';
import { addressOf } from '../src/core/secp256k1.ts';
import { OrderOwnerConflict, VenueError, type OrderRequest } from '../src/connector.ts';
import { ContractError, type AccountBinding } from '../src/contracts.ts';
import * as legacyClient from '../src/aster/client.ts';
import * as legacySigning from '../src/aster/eip712.ts';
import { createAsterConnector, ASTER_NATIVE_REQUEST_VALIDITY_MS } from '../src/live/aster.ts';
import { ASTER_ACCOUNT_FILE, AsterAccountDenied, createAsterAccount, verifyAsterAccount, type AsterAccountTarget, type AsterKey } from '../src/live/aster-account.ts';
import * as liveClient from '../src/live/aster-client.ts';
import { AsterClient, RequestBudget, type AsterCredentials } from '../src/live/aster-client.ts';
import { asterContractRule, asterInstrument, createAsterMarket } from '../src/live/aster-market.ts';
import * as liveSigning from '../src/live/aster-signing.ts';
import { asterDigest, pythonUrlencode, signAsterMessage } from '../src/live/aster-signing.ts';
import { PreflightError } from '../src/live/permissions.ts';

type Row = Record<string, unknown>;
interface Call { method: string; path: string; params: Record<string, string>; signed: boolean }
const PRIVATE_KEY = `0x${'41'.repeat(32)}`, OTHER_KEY = `0x${'42'.repeat(32)}`;
const SIGNER = addressOf(PRIVATE_KEY).toLowerCase(), OTHER_SIGNER = addressOf(OTHER_KEY).toLowerCase();
const USER = `0x${'4a'.repeat(20)}`, OTHER_USER = `0x${'4b'.repeat(20)}`;
const CLIENT_ID = 'pa1-0123456789abcdef01234567-0';
const START = 1_800_000_000_000;
const PERPETUAL = 4_133_404_800_000;

const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const failure = (code: number, msg: string, status = 400) => () => json({ code, msg }, status);

const filters = (tick: string, step: string) => [
  { filterType: 'PRICE_FILTER', tickSize: tick, minPrice: tick, maxPrice: '1000000' },
  { filterType: 'LOT_SIZE', stepSize: step, minQty: step, maxQty: '1000' },
  { filterType: 'MARKET_LOT_SIZE', stepSize: step, minQty: step, maxQty: '120' },
  { filterType: 'MIN_NOTIONAL', notional: '5' },
  { filterType: 'PERCENT_PRICE', multiplierUp: '1.05', multiplierDown: '0.95' },
];
const cryptoRow = (symbol: string, base: string, overrides: Row = {}): Row => ({
  symbol, pair: symbol, contractType: 'PERPETUAL', deliveryDate: PERPETUAL, onboardDate: 1_569_398_400_000, status: 'TRADING',
  baseAsset: base, quoteAsset: 'USDT', marginAsset: 'USDT', underlyingType: 'COIN', underlyingSubType: [],
  filters: filters('0.01', '0.001'), orderTypes: ['LIMIT', 'MARKET', 'STOP'], timeInForce: ['GTC', 'IOC', 'FOK', 'GTX'], ...overrides,
});
const equityRow = (symbol: string, base: string, overrides: Row = {}): Row => cryptoRow(symbol, base, { symbolType: 1, underlyingSubType: ['Stock'], filters: filters('0.01', '0.01'), ...overrides });

class FakeAsterVenue {
  clock = START;
  calls: Call[] = [];
  refused: string[] = [];
  lastNonce = new Map<string, bigint>();
  /** 按 "METHOD 路径" 排队的一次性应答。 */
  replies = new Map<string, ((call: Call) => Response | Promise<Response>)[]>();
  catalog: Row[] = [
    cryptoRow('BTCUSDT', 'BTC', { filters: filters('0.1', '0.001') }), cryptoRow('ETHUSDT', 'ETH'), equityRow('AAPLUSDT', 'AAPL'),
    cryptoRow('MEMEUSDT', 'MEME'), cryptoRow('1000PEPEUSDT', '1000PEPE'), equityRow('ACNUSD1', 'ACN', { quoteAsset: 'USD1', marginAsset: 'USD1' }),
  ];
  premium: Record<string, Row> = {
    BTCUSDT: { symbol: 'BTCUSDT', markPrice: '65000.5', indexPrice: '65001', lastFundingRate: '0.00010000', nextFundingTime: START + 3_600_000, interestRate: '0.0001', time: START },
    ETHUSDT: { symbol: 'ETHUSDT', markPrice: '3000.45', indexPrice: '3000.4', lastFundingRate: '-0.00002500', nextFundingTime: START + 1_800_000, time: START },
    AAPLUSDT: { symbol: 'AAPLUSDT', markPrice: '210.5', indexPrice: '210.4', lastFundingRate: '0.00005', nextFundingTime: START + 900_000, time: START },
  };
  funding: Row[] = [{ symbol: 'BTCUSDT', fundingIntervalHours: 8, fundingFeeCap: 0.02, fundingFeeFloor: -0.02 }, { symbol: 'AAPLUSDT', fundingIntervalHours: 1 }];
  depth: Record<string, { bids: string[][]; asks: string[][] }> = {
    BTCUSDT: { bids: [['65000.0', '1.5'], ['64999.9', '2']], asks: [['65000.1', '0.8'], ['65000.5', '3']] },
    ETHUSDT: { bids: [['3000.40', '10']], asks: [['3000.50', '12']] },
  };
  orders = new Map<string, Row>();
  openOrders: Row[] = [];
  account: Row = {
    canTrade: true, totalMarginBalance: '1500.5', availableBalance: '1200.25', totalWalletBalance: '1490', totalUnrealizedProfit: '10.5', totalInitialMargin: '300', totalMaintMargin: '30',
    assets: [{ asset: 'USDT', marginBalance: '1500.5', walletBalance: '1490', availableBalance: '1200.25', unrealizedProfit: '10.5' }], positions: [],
  };
  risk: Row[] = [];
  dual: unknown = false;
  multiAssets: unknown = false;
  nextOrderId = 9_001;
  /** 下单的默认成交：按委托量全部成交。 */
  fill: (params: Record<string, string>) => { status: string; executedQty: string; avgPrice: string } = params => ({ status: 'FILLED', executedQty: params.quantity!, avgPrice: params.price ?? '3000.5' });

  queue(route: string, ...replies: ((call: Call) => Response | Promise<Response>)[]): void { this.replies.set(route, [...(this.replies.get(route) ?? []), ...replies]); }
  count(method: string, path: string): number { return this.calls.filter(call => call.method === method && call.path === path).length; }
  last(method: string, path: string): Call { return this.calls.filter(call => call.method === method && call.path === path).at(-1)!; }
  addOrder(overrides: Row = {}): Row {
    const row: Row = {
      orderId: this.nextOrderId++, symbol: 'ETHUSDT', status: 'FILLED', clientOrderId: CLIENT_ID, price: '3000.5', avgPrice: '3000.5', origQty: '0.5', executedQty: '0.5',
      timeInForce: 'IOC', type: 'LIMIT', reduceOnly: false, side: 'BUY', positionSide: 'BOTH', updateTime: this.clock - 500, ...overrides,
    };
    this.orders.set(row.clientOrderId as string, row);
    return row;
  }

  fetch = async (url: string, init: RequestInit): Promise<Response> => {
    assert.equal(init.redirect, 'error');
    const parsed = new URL(url);
    assert.equal(parsed.origin, 'https://fapi.asterdex.com');
    const method = init.method ?? 'GET';
    const params = Object.fromEntries(new URLSearchParams(method === 'GET' ? parsed.search : String(init.body ?? '')));
    const signed = typeof params.signature === 'string';
    const call: Call = { method, path: parsed.pathname, params, signed };
    this.calls.push(call);
    if (signed) {
      const { signature, ...data } = params;
      const signer = String(data.signer).toLowerCase(), nonce = BigInt(data.nonce!);
      const recovered = recoverAddress(asterDigest(pythonUrlencode(data)), signature!).toLowerCase();
      if (recovered !== signer || nonce <= (this.lastNonce.get(signer) ?? 0n)) { this.refused.push(parsed.pathname); return json({ code: -1022, msg: 'Signature for this request is not valid.' }, 400); }
      this.lastNonce.set(signer, nonce);
    }
    const scripted = this.replies.get(`${method} ${parsed.pathname}`)?.shift();
    if (scripted) return scripted(call);
    switch (`${method} ${parsed.pathname}`) {
      case 'GET /fapi/v3/exchangeInfo': return json({ timezone: 'UTC', serverTime: this.clock, symbols: this.catalog });
      case 'GET /fapi/v3/fundingInfo': return json(this.funding);
      case 'GET /fapi/v3/premiumIndex': return this.premium[params.symbol!] ? json(this.premium[params.symbol!]) : json({ code: -1121, msg: 'Invalid symbol.' }, 400);
      case 'GET /fapi/v3/depth': {
        const book = this.depth[params.symbol!];
        return book ? json({ lastUpdateId: 123456789012, E: this.clock - 120, T: this.clock - 130, ...book }) : json({ code: -1121, msg: 'Invalid symbol.' }, 400);
      }
      case 'GET /fapi/v3/accountWithJoinMargin': return json(this.account);
      case 'GET /fapi/v3/positionRisk': return json(this.risk);
      case 'GET /fapi/v3/openOrders': return json(this.openOrders.filter(row => params.symbol === undefined || row.symbol === params.symbol));
      case 'GET /fapi/v3/positionSide/dual': return json({ dualSidePosition: this.dual });
      case 'GET /fapi/v3/multiAssetsMargin': return json({ multiAssetsMargin: this.multiAssets });
      case 'POST /fapi/v3/order': {
        const outcome = this.fill(params);
        const row = this.addOrder({
          symbol: params.symbol, clientOrderId: params.newClientOrderId, side: params.side, type: params.type, timeInForce: params.timeInForce ?? 'GTC',
          price: params.price ?? '0', origQty: params.quantity, reduceOnly: params.reduceOnly === 'true', updateTime: this.clock, ...outcome,
        });
        return json(row);
      }
      case 'GET /fapi/v3/order': {
        const row = params.orderId ? [...this.orders.values()].find(item => String(item.orderId) === params.orderId) : this.orders.get(params.origClientOrderId!);
        return row ? json(row) : json({ code: -2013, msg: 'Order does not exist.' }, 400);
      }
      case 'DELETE /fapi/v3/order': {
        const row = this.orders.get(params.origClientOrderId!);
        if (!row || !['NEW', 'PARTIALLY_FILLED'].includes(row.status as string)) return json({ code: -2011, msg: 'Unknown order sent.' }, 400);
        row.status = 'CANCELED'; row.updateTime = this.clock;
        return json(row);
      }
      default: return json({ code: -1000, msg: 'unknown' }, 500);
    }
  };
}

const key = (overrides: Partial<AsterKey> = {}): AsterKey => ({ user: USER, signer: SIGNER, privateKey: PRIVATE_KEY, credentialVersion: 1, ...overrides });
const binding = (overrides: Partial<AccountBinding> = {}): AccountBinding => ({ venue: 'aster', environment: 'mainnet', accountId: USER, accountMode: 'one-way', credentialVersion: 1, ...overrides });
const order = (overrides: Partial<OrderRequest> = {}): OrderRequest => ({
  clientOrderId: CLIENT_ID, symbol: 'ETHUSDT', side: 'buy', positionSide: 'long', quantity: '0.5', type: 'limit', limitPrice: '3000.5', timeInForce: 'ioc', reduceOnly: false, ...overrides,
});
const signal = () => new AbortController().signal;
const send = (beforeSend: () => void = () => undefined) => ({ signal: signal(), beforeSend });
const kind = (expected: string, pattern?: RegExp) => (error: unknown) => error instanceof VenueError && error.kind === expected && (!pattern || pattern.test(error.message));
function setup(current: () => AsterKey | null = () => key(), timeoutMs = 1_000) {
  const venue = new FakeAsterVenue();
  const client = new AsterClient({ budget: new RequestBudget({ limitPerMinute: 2_400, now: () => venue.clock }), fetchImpl: venue.fetch, timeoutMs });
  const market = createAsterMarket({ client, now: () => venue.clock });
  return { venue, client, market, connector: createAsterConnector({ credentials: current, market, now: () => venue.clock }) };
}

for (const body of [null, { code: -2013, msg: 'No order', orderId: 7, executedQty: '0.5' }]) {
  test(`原号证据 Aster：损坏或矛盾的查单结果不能算查无 ${JSON.stringify(body)}`, async () => {
    const { venue, connector } = setup();
    venue.queue('GET /fapi/v3/order', () => json(body, body === null ? 200 : 400));
    await assert.rejects(connector.query(binding(), order(), { signal: signal() }), kind('read-failed'));
  });
}

test('Aster 签名下沉：src/live 与 src/aster 转出同一实现，已知向量逐字节一致', () => {
  const message = 'toAccountAddress=0xabababababababababababababababababababab&asset=USD1&amount=12.5&kindType=FUTURE_FUTURE&fromAccountAddress=0xcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd&nonce=1762900000000123&signer=0x19e7e376e7c213b7e7e7e46cc70a5dd086daff2a';
  const expected = '0xda6c33d1930b6f49c142321a2a7e8bd9e1e058e702f77a49b5608ad67ace899c3f7f40558be125adedd175756af44491705242ca69bc4a3e7d6bcbe2022869361b';
  assert.equal(signAsterMessage(message, `0x${'11'.repeat(32)}`), expected);
  assert.equal(legacySigning.signAsterMessage(message, `0x${'11'.repeat(32)}`), expected);
  assert.equal(pythonUrlencode({ a: "x y+z/é~*'()!", b: '中文' }), 'a=x+y%2Bz%2F%C3%A9~%2A%27%28%29%21&b=%E4%B8%AD%E6%96%87');
  assert.equal(legacySigning.pythonUrlencode, liveSigning.pythonUrlencode);
  assert.equal(legacySigning.asterDigest, liveSigning.asterDigest);
  for (const name of ['AsterClient', 'RequestBudget', 'classify', 'parseAsterCredentials', 'venueText', 'ASTER_REST', 'IP_CEILING', 'ORDER_REJECTIONS', 'UNWIND_ORDER_REJECTIONS', 'TRANSFER_REJECTIONS', 'NOT_FOUND_CODE', 'CANCEL_UNKNOWN_ORDER_CODE'] as const) {
    assert.equal(legacyClient[name], liveClient[name], name);
  }
});

test('Aster 合约核验：1:1 加密与已核对股票可交易，资金费周期取自 fundingInfo', async () => {
  const { venue, market } = setup();
  const btc = await market.contract('BTCUSDT', signal());
  assert.deepEqual({ ...btc }, {
    symbol: 'BTCUSDT', base: 'BTC', assetClass: 'crypto', tickSize: '0.1', minPrice: '0.1', maxPrice: '1000000', quantityStep: '0.001', minQuantity: '0.001',
    maxQuantity: '1000', maxMarketQuantity: '120', minNotional: '5', markPrice: '65000.5', indexPrice: '65001', fundingRate: '0.0001', fundingIntervalHours: 8,
    nextFundingTime: START + 3_600_000, receivedAt: START,
  });
  const instrument = asterInstrument(btc);
  assert.equal(instrument.venue, 'aster');
  assert.equal(instrument.settleAsset, 'USDT');
  assert.equal(instrument.contractSize, '1');
  assert.equal(instrument.assetClass, 'crypto');
  assert.match(instrument.catalogVersion, /^as-[0-9a-f]{16}$/);
  const eth = await market.contract('ETHUSDT', signal());
  assert.equal(eth.fundingIntervalHours, null, 'fundingInfo 未列出时不按默认值猜');
  assert.equal(eth.fundingRate, '-0.000025');
  const aapl = await market.contract('AAPLUSDT', signal());
  assert.equal(aapl.assetClass, 'equity');
  assert.equal(aapl.fundingIntervalHours, 1);
  assert.equal(venue.count('GET', '/fapi/v3/exchangeInfo'), 1, '目录 60 秒内复用');
  assert.equal(venue.last('GET', '/fapi/v3/premiumIndex').params.symbol, 'AAPLUSDT');
  // fundingInfo 读不到：合约照常可用，周期报未知，且不缓存失败。
  venue.clock += 61_000;
  venue.queue('GET /fapi/v3/fundingInfo', () => json({ code: -1000, msg: 'busy' }, 503));
  assert.equal((await market.contract('BTCUSDT', signal())).fundingIntervalHours, null);
  assert.equal((await market.contract('BTCUSDT', signal(), 0)).fundingIntervalHours, 8);
});

test('Aster 合约核验：倍数合约、USD1 计价、非 TRADING、真实交割日、上市前、同名异币与目录未标股票的一律拒绝', async () => {
  const { venue, market } = setup();
  for (const symbol of ['1000PEPEUSDT', 'ACNUSD1', 'MEMEUSDT', 'XAUUSDT']) await assert.rejects(market.contract(symbol, signal()), kind('read-failed'), symbol);
  const cases: [string, Row | undefined, RegExp][] = [
    ['ETHUSDT', cryptoRow('ETHUSDT', 'ETH', { status: 'SETTLING' }), /不可交易/],
    ['ETHUSDT', cryptoRow('ETHUSDT', 'ETH', { deliveryDate: START + 86_400_000 }), /交割或下架/],
    ['ETHUSDT', cryptoRow('ETHUSDT', 'ETH', { quoteAsset: 'USD1', marginAsset: 'USD1' }), /USDT/],
    ['ETHUSDT', cryptoRow('ETHUSDT', 'ETH', { marginAsset: 'USDC' }), /USDT/],
    ['ETHUSDT', cryptoRow('ETHUSDT', 'ETH', { contractType: 'CURRENT_QUARTER' }), /永续/],
    ['ETHUSDT', cryptoRow('ETHUSDT', 'ETH', { underlyingSubType: ['Pre-Launch'] }), /加密合约/],
    ['ETHUSDT', cryptoRow('ETHUSDT', 'ETH', { underlyingSubType: ['Commodities'] }), /加密合约/],
    ['ETHUSDT', cryptoRow('ETHUSDT', 'ETH', { symbolType: 1 }), /加密合约/],
    ['ETHUSDT', cryptoRow('ETHUSDT', 'WETH'), /基础币/],
    ['ETHUSDT', cryptoRow('ETHUSDT', 'ETH', { timeInForce: ['GTC'] }), /IOC/],
    ['ETHUSDT', cryptoRow('ETHUSDT', 'ETH', { filters: filters('0.01', '0.001').filter(item => item.filterType !== 'MARKET_LOT_SIZE') }), /过滤器/],
    ['AAPLUSDT', cryptoRow('AAPLUSDT', 'AAPL'), /股票/],
    ['AAPLUSDT', equityRow('AAPLUSDT', 'AAPL', { underlyingSubType: ['Stock', 'Pre-IPO'] }), /股票/],
    ['NVDAXUSDT', undefined, /没有|1:1/],
  ];
  for (const [symbol, row, pattern] of cases) assert.throws(() => asterContractRule(symbol, row), pattern, `${symbol} ${JSON.stringify(row?.status)}`);
  venue.catalog = [cryptoRow('ETHUSDT', 'ETH', { status: 'PENDING_TRADING' })];
  await assert.rejects(market.contract('ETHUSDT', signal(), 0), kind('read-failed', /不可交易/));
});

test('Aster 盘口：十进制价量、来源时间与接收时间，交叉或空盘按读取失败', async () => {
  const { venue, market, connector } = setup();
  const book = await market.book('BTCUSDT', signal());
  assert.deepEqual(book, {
    symbol: 'BTCUSDT', bids: [{ price: '65000', quantity: '1.5' }, { price: '64999.9', quantity: '2' }], asks: [{ price: '65000.1', quantity: '0.8' }, { price: '65000.5', quantity: '3' }],
    sourceTime: START - 120, receivedAt: START,
  });
  assert.equal(venue.last('GET', '/fapi/v3/depth').params.limit, '20');
  const quote = await connector.quote('ETHUSDT', { signal: signal() });
  assert.equal(quote.bid, '3000.4');
  assert.equal(quote.ask, '3000.5');
  assert.equal(quote.venue, 'aster');
  venue.depth.ETHUSDT = { bids: [['3000.6', '1']], asks: [['3000.5', '1']] };
  await assert.rejects(connector.quote('ETHUSDT', { signal: signal() }), kind('read-failed', /交叉/));
  venue.depth.ETHUSDT = { bids: [], asks: [['3000.5', '1']] };
  await assert.rejects(market.book('ETHUSDT', signal()), kind('read-failed', /为空/));
  await assert.rejects(market.book('ETHUSDT', signal(), 7), kind('read-failed', /档数/));
});

test('Aster 能力：客户订单号上限 36、请求有效期 120 秒、声明 GTX 只挂单', () => {
  const { connector } = setup();
  assert.equal(connector.venue, 'aster');
  assert.deepEqual(connector.capabilities, { transport: 'live', clientOrderId: true, queryByClientOrderId: true, cancelByClientOrderId: true, maxClientOrderIdLength: 36, postOnly: true, requestValidityMs: ASTER_NATIVE_REQUEST_VALIDITY_MS });
  assert.equal(ASTER_NATIVE_REQUEST_VALIDITY_MS, 120_000);
});

test('Aster 下单：IOC 限价全部成交，参数为单向持仓、RESULT 应答，回报逐项核对', async () => {
  const { venue, connector } = setup();
  const report = await connector.place(binding(), order(), send());
  assert.deepEqual(report, { clientOrderId: CLIENT_ID, remoteId: '9001', symbol: 'ETHUSDT', side: 'buy', quantity: '0.5', filledQuantity: '0.5', averagePrice: '3000.5', status: 'filled', terminal: true, updatedAt: START });
  const sent = venue.last('POST', '/fapi/v3/order').params;
  assert.equal(sent.symbol, 'ETHUSDT');
  assert.equal(sent.side, 'BUY');
  assert.equal(sent.positionSide, 'BOTH');
  assert.equal(sent.type, 'LIMIT');
  assert.equal(sent.timeInForce, 'IOC');
  assert.equal(sent.price, '3000.5');
  assert.equal(sent.quantity, '0.5');
  assert.equal(sent.reduceOnly, 'false');
  assert.equal(sent.newClientOrderId, CLIENT_ID);
  assert.equal(sent.newOrderRespType, 'RESULT');
  assert.equal(sent.user, USER);
  assert.equal(sent.signer, SIGNER);
  assert.deepEqual(venue.refused, []);
});

test('Aster 下单：市价减仓带 reduceOnly，部分成交与 IOC 零成交按终态如实回报', async () => {
  const { venue, connector } = setup();
  venue.fill = () => ({ status: 'FILLED', executedQty: '0.5', avgPrice: '3000.12' });
  const reduce = await connector.place(binding(), order({ side: 'buy', positionSide: 'short', reduceOnly: true, type: 'market', limitPrice: null, timeInForce: undefined }), send());
  assert.equal(reduce.status, 'filled');
  assert.equal(reduce.averagePrice, '3000.12');
  const sent = venue.last('POST', '/fapi/v3/order').params;
  assert.equal(sent.type, 'MARKET');
  assert.equal(sent.reduceOnly, 'true');
  assert.equal(sent.price, undefined);
  assert.equal(sent.timeInForce, undefined);
  venue.fill = () => ({ status: 'EXPIRED', executedQty: '0.2', avgPrice: '3000.5' });
  const partial = await connector.place(binding(), order({ clientOrderId: 'pa1-0123456789abcdef01234567-0r1' }), send());
  assert.equal(partial.status, 'expired');
  assert.equal(partial.terminal, true);
  assert.equal(partial.filledQuantity, '0.2');
  venue.fill = () => ({ status: 'EXPIRED', executedQty: '0', avgPrice: '0.00000' });
  const missed = await connector.place(binding(), order({ clientOrderId: 'pa1-0123456789abcdef01234567-0r2' }), send());
  assert.equal(missed.status, 'expired');
  assert.equal(missed.terminal, true);
  assert.equal(missed.filledQuantity, '0');
  assert.equal(missed.averagePrice, null);
});

test('Aster 下单：明确拒绝码记 rejected，5xx、限流、未知码、超时与读不懂的应答记 uncertain', async () => {
  for (const [reply, expected] of [
    [failure(-2019, 'Margin is insufficient.'), 'rejected'],
    [failure(-2022, 'ReduceOnly Order is rejected.'), 'rejected'],
    [failure(-4164, "Order's notional must be no smaller than 5"), 'rejected'],
    [failure(-4061, "Order's position side does not match user's setting."), 'rejected'],
    [failure(-1000, 'An unknown error occured', 500), 'uncertain'],
    [() => new Response('<html>bad gateway</html>', { status: 502 }), 'uncertain'],
    [failure(-1003, 'Too many requests', 429), 'uncertain'],
    [failure(-1008, 'Server is currently overloaded'), 'uncertain'],
    [failure(-2013, 'Order does not exist.'), 'uncertain'],
    [() => json({ orderId: 1, symbol: 'ETHUSDT', status: 'FILLED', clientOrderId: CLIENT_ID, price: '3000.5', avgPrice: '3000.5', origQty: '0.5', executedQty: '0.7', timeInForce: 'IOC', type: 'LIMIT', reduceOnly: false, side: 'BUY', positionSide: 'BOTH', updateTime: START }), 'uncertain'],
    [() => json({ orderId: 1, symbol: 'ETHUSDT', status: 'FILLED', clientOrderId: 'someone-else', price: '3000.5', avgPrice: '3000.5', origQty: '0.5', executedQty: '0.5', timeInForce: 'IOC', type: 'LIMIT', reduceOnly: false, side: 'BUY', positionSide: 'BOTH', updateTime: START }), 'uncertain'],
  ] as const) {
    const { venue, connector } = setup();
    venue.queue('POST /fapi/v3/order', reply);
    await assert.rejects(connector.place(binding(), order(), send()), kind(expected), String(reply));
    assert.equal(venue.count('POST', '/fapi/v3/order'), 1, '不自动重发');
  }
  const slow = setup(() => key(), 100);
  slow.venue.queue('POST /fapi/v3/order', () => new Promise<Response>(() => undefined));
  await assert.rejects(slow.connector.place(binding(), order(), send()), kind('uncertain', /超过 100 毫秒/));
});

test('Aster 下单：发送前的守卫、中止、凭据吊销与参数问题一律 not-sent，不发请求', async () => {
  const { venue, connector } = setup();
  await assert.rejects(connector.place(binding(), order(), send(() => { throw new Error('租约已失效'); })), kind('not-sent', /租约已失效/));
  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(connector.place(binding(), order(), { signal: aborted.signal, beforeSend: () => undefined }), kind('not-sent'));
  for (const [request, pattern] of [
    [order({ positionSide: 'short' }), /仓位方向/],
    [order({ timeInForce: 'gtc' }), /IOC/],
    [order({ type: 'market' }), /IOC/],
    [order({ quantity: '0.0005' }), /步长/],
    [order({ quantity: '2000' }), /上限/],
    [order({ limitPrice: '3000.505' }), /价格步长/],
    [order({ symbol: '1000PEPEUSDT' }), /不是可执行合约/],
    [order({ clientOrderId: 'x'.repeat(37) }), /客户订单号/],
    [order({ symbol: 'AAPLUSDT', quantity: '1', limitPrice: '210.5' }), /合约类别/],
  ] as const) await assert.rejects(connector.place(binding(), request, { ...send(), expectedAssetClass: 'crypto' }), kind('not-sent', pattern), JSON.stringify(request));
  await assert.rejects(connector.place(binding(), order(), { ...send(), positionMode: 'hedge' }), kind('not-sent', /持仓模式/));
  await assert.rejects(connector.place(binding({ credentialVersion: 2 }), order(), send()), kind('not-sent', /已更换/));
  await assert.rejects(connector.place(binding({ accountMode: 'hedge' }), order(), send()), kind('not-sent', /单向/));
  assert.equal(venue.count('POST', '/fapi/v3/order'), 0);
  // 签名之后、发送前最后一刻凭据文件已被删除或换成另一份。
  let calls = 0;
  const revoked = setup(() => (++calls > 1 ? null : key()));
  await assert.rejects(revoked.connector.place(binding(), order(), send()), kind('not-sent', /未配置、已移除/));
  assert.equal(revoked.venue.count('POST', '/fapi/v3/order'), 0);
  let reads = 0;
  const swapped = setup(() => (++reads > 1 ? key({ privateKey: OTHER_KEY, signer: OTHER_SIGNER }) : key()));
  await assert.rejects(swapped.connector.place(binding(), order(), send()), kind('not-sent', /凭据已更换/));
  assert.equal(swapped.venue.count('POST', '/fapi/v3/order'), 0);
});

test('Aster 查单：成交、部分成交、按交易所编号、-2013 才算查无，成交量超委托量不采信', async () => {
  const { venue, connector } = setup();
  venue.addOrder();
  const filled = await connector.query(binding(), order(), { signal: signal() });
  assert.equal(filled?.status, 'filled');
  assert.equal(filled?.remoteId, '9001');
  assert.equal(venue.last('GET', '/fapi/v3/order').params.origClientOrderId, CLIENT_ID);
  venue.addOrder({ status: 'PARTIALLY_FILLED', executedQty: '0.2', avgPrice: '3000.4' });
  const partial = await connector.query(binding(), order(), { signal: signal(), remoteId: '9002' });
  assert.deepEqual({ status: partial?.status, terminal: partial?.terminal, filled: partial?.filledQuantity, price: partial?.averagePrice }, { status: 'partially-filled', terminal: false, filled: '0.2', price: '3000.4' });
  assert.equal(venue.last('GET', '/fapi/v3/order').params.orderId, '9002');
  venue.orders.clear();
  assert.equal(await connector.query(binding(), order(), { signal: signal() }), null);
  venue.queue('GET /fapi/v3/order', failure(-1000, 'busy', 500));
  await assert.rejects(connector.query(binding(), order(), { signal: signal() }), kind('read-failed'));
  venue.addOrder({ executedQty: '0.6' });
  await assert.rejects(connector.query(binding(), order(), { signal: signal() }), kind('read-failed', /超过委托数量/));
  venue.addOrder({ status: 'NEW', executedQty: '0.1' });
  await assert.rejects(connector.query(binding(), order(), { signal: signal() }), kind('read-failed', /未成交状态/));
  venue.addOrder({ status: 'FILLED', executedQty: '0.3' });
  await assert.rejects(connector.query(binding(), order(), { signal: signal() }), kind('read-failed', /成交数量不足/));
  venue.addOrder({ side: 'SELL' });
  await assert.rejects(connector.query(binding(), order(), { signal: signal() }), kind('read-failed', /方向/));
  venue.addOrder({ positionSide: 'LONG' });
  await assert.rejects(connector.query(binding(), order(), { signal: signal() }), kind('read-failed', /单向/));
});

test('Aster 撤单证据在查单前同步保存，过时正量保留下限', async () => {
  const { venue, connector } = setup();
  const original = venue.addOrder();
  const observed: string[] = [];
  venue.queue('DELETE /fapi/v3/order', () => json({ ...original, status: 'CANCELED', executedQty: '0', avgPrice: '0', updateTime: 1_800_000_000_001 }));
  venue.queue('GET /fapi/v3/order', () => {
    observed.push('GET');
    return json({ ...original, updateTime: 1_800_000_000_000 });
  });
  const report = await connector.cancel(binding(), order(), { ...send(), onCancelEvidence: r => observed.push(r.filledQuantity) });
  assert.deepEqual(observed, ['0', 'GET', '0.5']);
  assert.equal(report.terminal, false);
});

for (const outcome of ['成交', '查无'] as const) {
  test(`Aster 零成交撤单须按原交易所编号复核（${outcome}）`, async () => {
    const { venue, connector } = setup();
    const original = venue.addOrder();
    venue.queue('DELETE /fapi/v3/order', () => json({ ...original, status: 'CANCELED', executedQty: '0', avgPrice: '0' }));
    if (outcome === '查无') venue.queue('GET /fapi/v3/order', failure(-2013, 'Missing'));
    const report = await connector.cancel(binding(), order(), send());
    assert.deepEqual([report.status, report.terminal, report.filledQuantity], outcome === '成交'
      ? ['filled', true, '0.5'] : ['acknowledged', false, '0']);
    assert.equal(report.remoteId, '9001');
    assert.equal(venue.last('GET', '/fapi/v3/order').params.orderId, '9001');
    assert.equal(venue.count('DELETE', '/fapi/v3/order'), 1);
  });
}

test('Aster 撤单：零成交时再查原单；-2011 转查单，已终结回报终态、仍在交易所拒绝、查不到记 uncertain', async () => {
  const { venue, connector } = setup();
  venue.addOrder({ status: 'NEW', executedQty: '0', avgPrice: '0' });
  const canceled = await connector.cancel(binding(), order(), send());
  assert.equal(canceled.status, 'canceled');
  assert.equal(canceled.terminal, true);
  assert.equal(venue.last('DELETE', '/fapi/v3/order').params.origClientOrderId, CLIENT_ID);
  // 已成交的单：撤单答 -2011，查单为终态。
  venue.addOrder();
  const done = await connector.cancel(binding(), order(), send());
  assert.equal(done.status, 'filled');
  // 撤单被拒但委托还在。
  venue.addOrder({ status: 'NEW', executedQty: '0', avgPrice: '0' });
  venue.queue('DELETE /fapi/v3/order', failure(-2011, 'Unknown order sent.'));
  await assert.rejects(connector.cancel(binding(), order(), send()), kind('rejected', /拒绝撤单/));
  venue.orders.clear();
  await assert.rejects(connector.cancel(binding(), order(), send()), kind('uncertain', /查不到/));
  venue.queue('DELETE /fapi/v3/order', failure(-1000, 'busy', 503));
  await assert.rejects(connector.cancel(binding(), order(), send()), kind('uncertain'));
  await assert.rejects(connector.cancel(binding(), order(), send(() => { throw new Error('停'); })), kind('not-sent'));
  // 撤单被拒后，原交易所编号返回另一客户订单号：保留归属冲突，让执行器立即停止自动查撤。
  const foreign = setup();
  const other = foreign.venue.addOrder({ orderId: 12345, clientOrderId: 'pa1-fedcba9876543210fedcba98-0', status: 'NEW', executedQty: '0', avgPrice: '0' });
  foreign.venue.queue('DELETE /fapi/v3/order', failure(-2011, 'Unknown order sent.'));
  await assert.rejects(foreign.connector.cancel(binding(), order(), { ...send(), remoteId: String(other.orderId) }),
    (error: unknown) => error instanceof OrderOwnerConflict && error.kind === 'uncertain');
});

test('Aster 账户快照：持仓两个接口交叉核对，活动委托只列所请求合约，时效取开始取样时刻', async () => {
  const { venue, connector } = setup();
  venue.account.positions = [{ symbol: 'ETHUSDT', positionSide: 'BOTH', positionAmt: '-0.5' }, { symbol: 'BTCUSDT', positionSide: 'BOTH', positionAmt: '0.01' }];
  venue.risk = [{ symbol: 'ETHUSDT', positionSide: 'BOTH', positionAmt: '-0.5', markPrice: '3000' }, { symbol: 'BTCUSDT', positionSide: 'BOTH', positionAmt: '0.01', markPrice: '65000' }];
  venue.openOrders = [{ symbol: 'ETHUSDT', orderId: 77, clientOrderId: 'pa1-0123456789abcdef01234567-1' }, { symbol: 'BTCUSDT', orderId: 78, clientOrderId: '' }];
  const snapshot = await connector.account(binding(), ['ETHUSDT'], { signal: signal() });
  assert.deepEqual(snapshot, {
    venue: 'aster', accountId: USER, positionModes: { ETHUSDT: 'one-way' }, positions: [{ symbol: 'ETHUSDT', side: 'short', quantity: '0.5' }],
    openOrders: [{ symbol: 'ETHUSDT', clientOrderId: 'pa1-0123456789abcdef01234567-1', remoteId: '77' }], receivedAt: START,
  });
  assert.equal(venue.last('GET', '/fapi/v3/openOrders').params.symbol, 'ETHUSDT');
  venue.risk[0] = { symbol: 'ETHUSDT', positionSide: 'BOTH', positionAmt: '-0.4' };
  await assert.rejects(connector.account(binding(), ['ETHUSDT'], { signal: signal() }), kind('read-failed', /尚未同步/));
  venue.risk[0] = { symbol: 'ETHUSDT', positionSide: 'SHORT', positionAmt: '-0.5' };
  await assert.rejects(connector.account(binding(), ['ETHUSDT'], { signal: signal() }), kind('read-failed', /单向/));
  await assert.rejects(connector.account(binding(), [], { signal: signal() }), kind('read-failed'));
});

test('Aster 原生持仓与账户余额：全量持仓带标识、类别、杠杆与强平价，余额以 USDT 计', async () => {
  const { venue, connector } = setup();
  venue.risk = [
    { symbol: 'ETHUSDT', positionSide: 'BOTH', positionAmt: '-0.5', entryPrice: '3100', markPrice: '3000', unRealizedProfit: '50', liquidationPrice: '5000', leverage: '10', marginType: 'cross', notional: '-1500', updateTime: START - 10 },
    { symbol: 'AAPLUSDT', positionSide: 'BOTH', positionAmt: '2', entryPrice: '200', markPrice: '210.5', unRealizedProfit: '21', liquidationPrice: '0', leverage: '5', marginType: 'isolated', notional: '421', updateTime: START - 20 },
    { symbol: 'MEMEUSDT', positionSide: 'BOTH', positionAmt: '100', entryPrice: '0.01', markPrice: '0.011', unRealizedProfit: '0.1', leverage: '3', marginType: 'cross', updateTime: 0 },
    { symbol: 'ACNUSD1', positionSide: 'BOTH', positionAmt: '1', markPrice: '300' },
    { symbol: 'BTCUSDT', positionSide: 'BOTH', positionAmt: '0' },
  ];
  const all = await connector.nativePositions!(binding(), { signal: signal() });
  assert.equal(all.venue, 'aster');
  assert.equal(all.accountId, USER);
  assert.deepEqual(all.positions.map(row => [row.symbol, row.venueSymbol, row.canonicalBase, row.assetClass, row.tradableNative, row.side, row.quantity]), [
    ['ETHUSDT', 'ETHUSDT', 'ETH', 'crypto', true, 'short', '0.5'],
    ['AAPLUSDT', 'AAPLUSDT', 'AAPL', 'equity', true, 'long', '2'],
    ['MEMEUSDT', 'MEMEUSDT', 'MEME', 'other', false, 'long', '100'],
  ]);
  const eth = all.positions[0]!;
  assert.deepEqual({ entry: eth.entryPrice, mark: eth.markPrice, notional: eth.notional, pnl: eth.unrealizedPnl, leverage: eth.leverage, liq: eth.liquidationPrice, updated: eth.updatedAt, margin: eth.marginMode, quote: eth.quoteCurrency },
    { entry: '3100', mark: '3000', notional: '1500', pnl: '50', leverage: '10', liq: '5000', updated: START - 10, margin: 'cross', quote: 'USDT' });
  assert.equal(all.positions[1]!.liquidationPrice, null);
  const some = await connector.nativePositions!(binding(), { signal: signal(), symbols: ['AAPLUSDT', 'MEMEUSDT'] });
  assert.deepEqual(some.positions.map(row => row.symbol), ['AAPLUSDT']);
  const balance = await connector.accountBalance!(binding(), { signal: signal() });
  assert.deepEqual(balance, {
    venue: 'aster', accountId: USER, currency: 'USDT', equity: '1500.5', available: '1200.25', walletBalance: '1490', unrealizedPnl: '10.5', initialMargin: '300', maintMargin: '30',
    usdt: { equity: '1500.5', walletBalance: '1490', available: '1200.25', unrealizedPnl: '10.5' }, receivedAt: START,
  });
  await assert.rejects(connector.accountBalance!(binding({ accountId: OTHER_USER }), { signal: signal() }), kind('read-failed', /已更换/));
});

test('Aster 凭据核对：可交易、单向持仓、多资产关闭才通过；明确拒绝与暂时无法核实分开', async () => {
  const credentials: AsterCredentials = { user: USER, signer: SIGNER, privateKey: PRIVATE_KEY };
  const check = async (prepare: (venue: FakeAsterVenue) => void) => {
    const { venue, client } = setup();
    prepare(venue);
    try { await verifyAsterAccount(client, credentials, signal()); return 'ok'; }
    catch (error) { return error instanceof AsterAccountDenied ? `denied:${error.message}` : `later:${(error as Error).message}`; }
  };
  assert.equal(await check(() => undefined), 'ok');
  assert.match(await check(venue => { venue.dual = true; }), /^denied:.*单向/);
  assert.match(await check(venue => { venue.account.canTrade = false; }), /^denied:.*不可交易/);
  assert.match(await check(venue => { venue.multiAssets = true; }), /^denied:.*多资产/);
  assert.match(await check(venue => venue.queue('GET /fapi/v3/accountWithJoinMargin', failure(-2015, 'Invalid API-key, IP, or permissions for action.', 401))), /^denied:.*拒绝/);
  assert.match(await check(venue => venue.queue('GET /fapi/v3/accountWithJoinMargin', failure(-1000, 'busy', 503))), /^later:暂时无法/);
  assert.match(await check(venue => { venue.account.canTrade = 'yes'; }), /^later:暂时无法/);
  assert.match(await check(venue => venue.queue('GET /fapi/v3/positionSide/dual', failure(-1000, 'busy', 500))), /^later:暂时无法/);
  assert.match(await check(venue => venue.queue('GET /fapi/v3/multiAssetsMargin', failure(-1000, 'busy', 500))), /^later:暂时无法/, 'P2-18 多资产模式瞬时失败必须 fail-closed');
  assert.match(await check(venue => { venue.multiAssets = 'no'; }), /^later:暂时无法/, 'P2-18 多资产模式非布尔值必须 fail-closed');
  const { venue, connector } = setup();
  venue.dual = true;
  await assert.rejects(connector.preflight!(binding(), { signal: signal() }), (error: unknown) => error instanceof PreflightError && /单向/.test((error as Error).message));
  venue.dual = false;
  await connector.preflight!(binding(), { signal: signal() });
});

test('Aster 连接器可用性：凭据缺失、版本或账户不一致时不可用', () => {
  let current: AsterKey | null = key();
  const { connector } = setup(() => current);
  assert.equal(connector.available!(), true);
  assert.equal(connector.matchesBinding!(binding()), true);
  assert.equal(connector.matchesBinding!(binding({ credentialVersion: 2 })), false);
  assert.equal(connector.matchesBinding!(binding({ accountId: OTHER_USER })), false);
  current = null;
  assert.equal(connector.available!(), false);
  assert.equal(connector.matchesBinding!(binding()), false);
});

// ---- 账户文件 ----
const posix = { skip: process.platform === 'win32' ? '需要 POSIX 文件权限' : false };
function accountSetup(options: { reserved?: () => { user: string; signer: string }[]; storedVersion?: () => number; verify?: (credentials: AsterCredentials, signal: AbortSignal) => Promise<void> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'aster-account-'));
  let clock = START;
  const targets: AsterAccountTarget[] = [], logs: string[] = [], verified: AsterCredentials[] = [];
  const make = () => createAsterAccount({
    dir, now: () => clock, log: line => logs.push(line), onChange: target => targets.push(target), storedVersion: options.storedVersion, reserved: options.reserved,
    verify: options.verify ?? (async credentials => { verified.push(credentials); }),
  });
  const account = make();
  return { dir, file: join(dir, ASTER_ACCOUNT_FILE), account, make, targets, logs, verified, tick: (ms: number) => { clock += ms; }, cleanup: () => { account.stop(); rmSync(dir, { recursive: true, force: true }); } };
}
const body = (overrides: Row = {}) => ({ user: USER.toUpperCase().replace('0X', '0x'), signer: SIGNER, privateKey: PRIVATE_KEY.slice(2), ...overrides });
const settle = () => new Promise(resolve => setTimeout(resolve, 5));

test('Aster 账户文件：保存后只回显掩码，登记小写账户地址，移除后吊销', async () => {
  const ctx = accountSetup();
  try {
    assert.equal(ctx.account.view().status, 'missing');
    await ctx.account.update(body());
    assert.deepEqual(ctx.verified, [{ user: USER, signer: SIGNER, privateKey: PRIVATE_KEY }]);
    const saved = JSON.parse(readFileSync(ctx.file, 'utf8')) as Row;
    assert.deepEqual(Object.keys(saved).sort(), ['credentialVersion', 'privateKey', 'savedAt', 'signer', 'user']);
    assert.equal(saved.user, USER);
    assert.equal(saved.privateKey, PRIVATE_KEY);
    assert.equal(saved.credentialVersion, 1);
    const view = ctx.account.view();
    assert.deepEqual(view, {
      available: true, configured: true, status: 'ready', userMasked: `${USER.slice(0, 6)}…${USER.slice(-4)}`, signerMasked: `${SIGNER.slice(0, 6)}…${SIGNER.slice(-4)}`,
      savedAt: new Date(START).toISOString(), credentialVersion: 1, error: '',
    });
    assert.ok(!JSON.stringify(view).includes(PRIVATE_KEY.slice(2, 20)));
    assert.deepEqual(ctx.account.credentials(), key());
    assert.deepEqual(ctx.targets, [{ action: 'register', address: USER, credentialVersion: 1 }]);
    assert.ok(ctx.logs.every(line => !line.includes(PRIVATE_KEY.slice(2, 20))));
    ctx.tick(1_000);
    await assert.rejects(ctx.account.update(body()), (error: unknown) => error instanceof ContractError && error.status === 429);
    await ctx.account.remove({});
    assert.equal(existsSync(ctx.file), false);
    assert.equal(ctx.account.credentials(), null);
    assert.equal(ctx.account.view().status, 'missing');
    assert.deepEqual(ctx.targets.at(-1), { action: 'unregister' });
  } finally { ctx.cleanup(); }
});

test('Aster 账户文件：只接受 user、signer、privateKey，私钥须推出 signer 且 signer 不是账户本身', async () => {
  const ctx = accountSetup();
  try {
    const status = (expected: number) => (error: unknown) => error instanceof ContractError && error.status === expected;
    await assert.rejects(ctx.account.update({ ...body(), extra: 1 }), status(400));
    await assert.rejects(ctx.account.update(body({ signer: OTHER_SIGNER })), (error: unknown) => error instanceof ContractError && error.status === 400 && /私钥推导/.test(error.message));
    await assert.rejects(ctx.account.update(body({ user: SIGNER })), (error: unknown) => error instanceof ContractError && /API 钱包/.test(error.message));
    await assert.rejects(ctx.account.update(body({ user: 'abc' })), status(400));
    await assert.rejects(ctx.account.remove({ user: USER }), status(400));
    assert.equal(existsSync(ctx.file), false);
    assert.deepEqual(ctx.verified, []);
  } finally { ctx.cleanup(); }
});

test('Aster 账户文件：与 Aster 接针或已下线配对保留的账户、API 钱包相同即拒绝，已载入的冲突账户停用', async () => {
  let reserved: { user: string; signer: string }[] = [{ user: OTHER_USER, signer: SIGNER }];
  const ctx = accountSetup({ reserved: () => reserved });
  try {
    for (const entry of [{ user: OTHER_USER, signer: SIGNER }, { user: USER, signer: OTHER_SIGNER }, { user: SIGNER, signer: OTHER_SIGNER }, { user: OTHER_SIGNER, signer: USER.toUpperCase().replace('0X', '0x') }]) {
      reserved = [entry];
      await assert.rejects(ctx.account.update(body()), (error: unknown) => error instanceof ContractError && error.status === 409 && /须与已下线配对保留的账户及其 API 钱包分开/.test(error.message), JSON.stringify(entry));
    }
    assert.equal(existsSync(ctx.file), false);
    assert.deepEqual(ctx.verified, []);
    reserved = [{ user: OTHER_USER, signer: OTHER_SIGNER }];
    await ctx.account.update(body());
    assert.notEqual(ctx.account.credentials(), null);
    reserved = [{ user: USER, signer: OTHER_SIGNER }];
    assert.equal(ctx.account.credentials(), null, '保留清单后来包含该账户时停用');
    assert.match(ctx.account.view().error, /分开/);
  } finally { ctx.cleanup(); }
});

test('Aster 账户文件：核对明确拒绝记 400，暂时无法核实记 503，都不写文件', async () => {
  let outcome: Error = new AsterAccountDenied('Aster 账户须为单向持仓模式');
  const ctx = accountSetup({ verify: async () => { throw outcome; } });
  try {
    await assert.rejects(ctx.account.update(body()), (error: unknown) => error instanceof ContractError && error.status === 400 && error.code === 'aster_denied');
    ctx.tick(5_000);
    outcome = new Error('暂时无法向 Aster 核实持仓模式');
    await assert.rejects(ctx.account.update(body()), (error: unknown) => error instanceof ContractError && error.status === 503 && /持仓模式/.test(error.message));
    assert.equal(existsSync(ctx.file), false);
    assert.equal(ctx.account.view().status, 'missing');
  } finally { ctx.cleanup(); }
});

test('Aster 账户文件：从磁盘删除即吊销并移除登记', async () => {
  const ctx = accountSetup();
  try {
    await ctx.account.update(body());
    unlinkSync(ctx.file);
    assert.equal(ctx.account.credentials(), null);
    assert.equal(ctx.account.view().status, 'missing');
    await settle();
    assert.deepEqual(ctx.targets.at(-1), { action: 'unregister' });
    assert.ok(ctx.logs.some(line => /已被删除/.test(line)));
  } finally { ctx.cleanup(); }
});

test('Aster 账户文件：重启后载入 600 文件，版本低于登记时抬升并在取得租约后写回', posix, async () => {
  const ctx = accountSetup();
  try {
    await ctx.account.update(body());
    assert.equal((statSync(ctx.file).mode & 0o777), 0o600);
    ctx.account.stop();
    const restarted = createAsterAccount({ dir: ctx.dir, verify: async () => undefined, now: () => START, log: () => undefined, storedVersion: () => 5, onChange: target => ctx.targets.push(target) });
    assert.equal(restarted.credentials()?.credentialVersion, 6);
    assert.equal((JSON.parse(readFileSync(ctx.file, 'utf8')) as Row).credentialVersion, 1, '取得租约前不写文件');
    restarted.syncTradingAccount();
    assert.equal((JSON.parse(readFileSync(ctx.file, 'utf8')) as Row).credentialVersion, 6);
    assert.deepEqual(ctx.targets.at(-1), { action: 'register', address: USER, credentialVersion: 6 });
    restarted.stop();
  } finally { ctx.cleanup(); }
});

test('Aster 账户文件：权限不是 600 或内容无效时忽略，换成另一份有效文件时版本只升不降', posix, async () => {
  const ctx = accountSetup();
  try {
    await ctx.account.update(body());
    assert.equal(ctx.account.credentials()?.credentialVersion, 1);
    // 版本号位数不同，文件大小随之不同：同一时钟刻度内重用 inode 时身份也能区分。
    const other = { user: OTHER_USER, signer: OTHER_SIGNER, privateKey: OTHER_KEY, credentialVersion: 12, savedAt: new Date(START).toISOString() };
    writeFileSync(`${ctx.file}.next`, `${JSON.stringify(other)}\n`, { mode: 0o600 });
    rmSync(ctx.file);
    writeFileSync(ctx.file, readFileSync(`${ctx.file}.next`), { mode: 0o600 });
    chmodSync(ctx.file, 0o600);
    const swapped = ctx.account.credentials();
    assert.equal(swapped?.user, OTHER_USER);
    assert.equal(swapped?.credentialVersion, 12);
    chmodSync(ctx.file, 0o644);
    assert.equal(ctx.account.credentials(), null);
    assert.match(ctx.account.view().error, /600/);
    chmodSync(ctx.file, 0o600);
    writeFileSync(ctx.file, '{"user":1}\n', { mode: 0o600 });
    assert.equal(ctx.account.credentials(), null);
    assert.match(ctx.account.view().error, /内容无效/);
  } finally { ctx.cleanup(); }
});

test('P0-1/P2-16/P2-20 Aster：-2010 与夹带订单字段的写/撤拒单归 uncertain，-4016/-4024 标 price_moved，EXPIRED_IN_MATCH 标 non_ioc，updateTime=0 回落 time', async () => {
  // -2010 已移出 ORDER_REJECTIONS：必须归 uncertain，禁止当 rejected 重发
  assert.equal(liveClient.ORDER_REJECTIONS.has(-2010), false);
  const { venue, connector } = setup();
  venue.queue('POST /fapi/v3/order', failure(-2010, 'NEW_ORDER_REJECTED'));
  await assert.rejects(connector.place(binding(), order(), send()), kind('uncertain'));

  // 明确拒单码（如 -2019 保证金不足）夹带 orderId / executedQty / 异单 clientOrderId 时必须降级 uncertain
  for (const payload of [
    { code: -2019, msg: 'Margin is insufficient.', orderId: 99901 },
    { code: -2019, msg: 'Margin is insufficient.', executedQty: '0.1' },
    { code: -2019, msg: 'Margin is insufficient.', clientOrderId: 'other-order' },
  ]) {
    venue.queue('POST /fapi/v3/order', () => json(payload, 400));
    await assert.rejects(connector.place(binding(), order(), send()), kind('uncertain'), JSON.stringify(payload));
  }

  // 撤单拒单 -2011 夹带 orderId 时同样降级 uncertain
  venue.queue('DELETE /fapi/v3/order', () => json({ code: -2011, msg: 'Unknown order sent.', orderId: 99902 }, 400));
  await assert.rejects(connector.cancel(binding(), order(), send()), kind('uncertain'));

  // P2-16: -4016 / -4024 归 price_moved；EXPIRED_IN_MATCH 归 non_ioc
  for (const code of [-4016, -4024]) {
    venue.queue('POST /fapi/v3/order', failure(code, 'Limit price limit exceeded'));
    await assert.rejects(
      connector.place(binding(), order(), send()),
      (err: unknown) => err instanceof VenueError && err.kind === 'rejected' && err.reasonCode === 'price_moved',
      String(code),
    );
  }
  venue.addOrder({ status: 'EXPIRED_IN_MATCH', executedQty: '0', avgPrice: '0', updateTime: 0, time: START - 300 });
  const queried = await connector.query(binding(), order(), { signal: signal() });
  assert.equal(queried?.status, 'expired');
  assert.equal(queried?.reasonCode, 'non_ioc');
  assert.equal(queried?.updatedAt, START - 300, 'P2-20 updateTime=0 应回落至 time');
});

test('P1-3 Aster account()：无论 account.positions 还是 positionRisk 出现 LONG/SHORT 行即使零仓一律拒绝为非单向持仓', async () => {
  const { venue, connector } = setup();
  venue.risk = [{ symbol: 'ETHUSDT', positionSide: 'LONG', positionAmt: '0', entryPrice: '0', markPrice: '3000', unRealizedProfit: '0', leverage: '5', marginType: 'cross', liquidationPrice: '0', updateTime: START }];
  await assert.rejects(connector.account(binding(), ['ETHUSDT'], { signal: signal() }), kind('read-failed', /单向持仓/));
  venue.risk = [];
  venue.account.positions = [{ symbol: 'BTCUSDT', positionSide: 'SHORT', positionAmt: '0.000' }];
  await assert.rejects(connector.account(binding(), ['ETHUSDT'], { signal: signal() }), kind('read-failed', /单向持仓/));
});

test('P1-5 Aster 目录与资金费周期单飞：领队 429 不惊群，waiter 中止统一抛 VenueError(read-failed) 非 DOMException', async () => {
  let clock = START;
  let infoCalls = 0;
  let fundingCalls = 0;
  let releaseInfo!: () => void;
  let releaseFunding!: () => void;
  const infoGate = new Promise<void>(resolve => { releaseInfo = resolve; });
  const fundingGate = new Promise<void>(resolve => { releaseFunding = resolve; });
  const fetchImpl = async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname;
    if (path === '/fapi/v3/exchangeInfo') {
      infoCalls++;
      if (infoCalls === 1) {
        await new Promise<void>((resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
          infoGate.then(resolve);
        });
        return json({ code: -1003, msg: 'Too many requests' }, 429);
      }
      return json({ timezone: 'UTC', serverTime: clock, symbols: [cryptoRow('BTCUSDT', 'BTC')] });
    }
    if (path === '/fapi/v3/fundingInfo') {
      fundingCalls++;
      await new Promise<void>((resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
        fundingGate.then(resolve);
      });
      return json([{ symbol: 'BTCUSDT', fundingIntervalHours: 8 }]);
    }
    if (path === '/fapi/v3/premiumIndex') {
      return json({ symbol: 'BTCUSDT', markPrice: '65000', indexPrice: '65000', lastFundingRate: '0.0001', nextFundingTime: clock + 3_600_000, time: clock });
    }
    return json({}, 404);
  };
  const client = new AsterClient({ budget: new RequestBudget({ limitPerMinute: 2_400, now: () => clock }), fetchImpl, timeoutMs: 1_000 });
  const market = createAsterMarket({ client, now: () => clock });

  // 1) 三个并发 waiter 共享同一在途 catalog 请求；领队遇 429 失败时仅发出 1 次请求，绝不惊群重试
  const ac1 = new AbortController(), ac2 = new AbortController(), ac3 = new AbortController();
  const p1 = market.catalog(ac1.signal);
  const p2 = market.catalog(ac2.signal);
  const p3 = market.catalog(ac3.signal);
  ac3.abort();
  await assert.rejects(p3, err => err instanceof VenueError && err.kind === 'read-failed' && !(err instanceof DOMException));
  releaseInfo();
  const [r1, r2] = await Promise.allSettled([p1, p2]);
  assert.equal(r1.status, 'rejected');
  assert.equal(r2.status, 'rejected');
  assert.equal(infoCalls, 1, '领队 429 失败时同批 waiter 不得触发惊群二次请求');

  // 2) fundingInfo 单飞：waiter 中止立返 VenueError('read-failed')（不泄漏 DOMException）
  clock += 180_000;
  const f1 = new AbortController(), f2 = new AbortController();
  const c1 = market.contract('BTCUSDT', f1.signal);
  const c2 = market.contract('BTCUSDT', f2.signal);
  await new Promise(resolve => setTimeout(resolve, 10));
  f2.abort();
  await assert.rejects(c2, err => err instanceof VenueError && err.kind === 'read-failed' && !(err instanceof DOMException));
  releaseFunding();
  assert.equal((await c1).fundingIntervalHours, 8);
  assert.equal(fundingCalls, 1);
});

test('P2-19 Aster RequestBudget 时钟回拨保护：冷却期与已用权重随回拨平移不失真不冻结', () => {
  let clock = START;
  const budget = new RequestBudget({ limitPerMinute: 100, now: () => clock });
  assert.equal(budget.take(40, 'normal'), null);
  budget.cooldown(10_000, 'HTTP 429');
  assert.equal(budget.state().coolingUntil, START + 10_000);
  // 时钟回拨 60 秒：冷却期剩余仍为 10 秒（不会变成 70 秒冻结），已用权重仍在 1 分钟窗内
  clock -= 60_000;
  assert.equal(budget.state().coolingUntil, clock + 10_000);
  assert.equal(budget.state().usedLastMinute, 40);
  clock += 10_000;
  assert.equal(budget.state().coolingUntil, null);
});
