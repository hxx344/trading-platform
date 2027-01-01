// Bitget 连接器与账户文件（docs/native-spread.md《Aster 与 Bitget 场所》）对替身交易所的测试：签名对拍、合约核验与规则换算、
// 下单应答分类、查单与成交明细核对、撤单、账户与持仓、凭据核对、凭据文件的保存、移除、吊销与版本只升不降。不访问网络。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { meetsCancelEvidence, OrderFillFloor, OrderOwnerConflict, VenueError, type OrderRequest } from '../src/connector.ts';
import { ContractError, type AccountBinding } from '../src/contracts.ts';
import { BITGET_REQUEST_VALIDITY_MS, BITGET_TIMESTAMP_WINDOW_MS, createBitgetConnector, createBitgetSignedGet, fromClientOid, toClientOid } from '../src/live/bitget.ts';
import { BITGET_ACCOUNT_FILE, BitgetAccountDenied, createBitgetAccount, verifyBitgetAccount, type BitgetAccountTarget, type BitgetKey } from '../src/live/bitget-account.ts';
import { bitgetInstrument, bitgetSymbolOf, createBitgetMarket } from '../src/live/bitget-market.ts';
import { bitgetHeaders, bitgetQuery, bitgetSign } from '../src/live/bitget-signing.ts';
import { PreflightError } from '../src/live/permissions.ts';
import { createNativeSpreadDetails } from '../src/native-spread/details.ts';

type Row = Record<string, unknown>;
const SECRET = 'test-secret', API_KEY = 'bg_0123456789abcdef', PASSPHRASE = 'Passphrase01';
const OTHER_SECRET = 'other-secret-value', USER_ID = '1234567890';
const CLIENT_ID = 'pa1-0123456789abcdef01234567-0', CLIENT_OID = 'pa10123456789abcdef012345670';
const START = 1_800_000_000_000;
const HOST = 'https://api.bitget.com';

const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const contractRow = (overrides: Row): Row => ({
  baseCoin: 'BTC', quoteCoin: 'USDT', symbolType: 'perpetual', symbolStatus: 'normal', supportMarginCoins: ['USDT'], offTime: '-1', limitOpenTime: '-1',
  deliveryTime: '', pricePlace: '1', priceEndStep: '1', volumePlace: '4', sizeMultiplier: '0.0001', minTradeNum: '0.0001', maxOrderQty: '1200', maxMarketOrderQty: '220',
  minTradeUSDT: '5', fundInterval: '8', maxLever: '125', isRwa: 'NO', ...overrides,
});
const equityRow = (symbol: string, baseCoin: string, overrides: Row = {}): Row => contractRow({
  symbol, baseCoin, isRwa: 'YES', pricePlace: '2', priceEndStep: '1', volumePlace: '2', sizeMultiplier: '0.01', minTradeNum: '0.01', maxOrderQty: '500', maxMarketOrderQty: '100', ...overrides,
});

interface Call { method: string; path: string; query: URLSearchParams; rawBody: string; body: Row | null; headers: Record<string, string> }

class FakeBitget {
  clock = START;
  skew = 0;
  /** 每次请求后时钟前进的毫秒数。 */
  step = 0;
  calls: Call[] = [];
  replies = new Map<string, ((call: Call) => Response | Promise<Response>)[]>();
  contracts: Row[] = [
    contractRow({ symbol: 'BTCUSDT' }),
    contractRow({ symbol: 'ETHUSDT', baseCoin: 'ETH', pricePlace: '2', volumePlace: '2', sizeMultiplier: '0.01', minTradeNum: '0.01', maxOrderQty: '5000', maxMarketOrderQty: '1000' }),
    contractRow({ symbol: 'DOGEUSDT', baseCoin: 'DOGE', pricePlace: '5', priceEndStep: '5', volumePlace: '0', sizeMultiplier: '1', minTradeNum: '10', maxOrderQty: '9000000', maxMarketOrderQty: '3000000', fundInterval: '4' }),
    equityRow('NVDAUSDT', 'NVDA'),
    equityRow('ACNSTOCKUSDT', 'ACN'),
    contractRow({ symbol: 'XYZWUSDT', baseCoin: 'XYZW', isRwa: 'YES' }),
    contractRow({ symbol: '1000BONKUSDT', baseCoin: '1000BONK' }),
    contractRow({ symbol: 'SOLUSDT', baseCoin: 'SOL', symbolStatus: 'maintain' }),
    contractRow({ symbol: 'XRPUSDT', baseCoin: 'XRP', offTime: String(START + 86_400_000) }),
    contractRow({ symbol: 'LTCUSDT', baseCoin: 'LTC', limitOpenTime: String(START) }),
    contractRow({ symbol: 'ADAUSDT', baseCoin: 'ADA', symbolType: 'delivery', deliveryTime: String(START + 86_400_000) }),
    contractRow({ symbol: 'LINKUSDT', baseCoin: 'LINK', supportMarginCoins: ['USDC'] }),
  ];
  marks: Record<string, string> = { BTCUSDT: '65000.5', ETHUSDT: '3000.45', NVDAUSDT: '130.15', ACNSTOCKUSDT: '250.1', DOGEUSDT: '0.12345' };
  books: Record<string, { bids: unknown[]; asks: unknown[] }> = { ETHUSDT: { bids: [['3000.4', '3'], ['3000.3', '5']], asks: [['3000.5', '4'], ['3000.6', '1']] } };
  orders = new Map<string, Row>();
  fills: Row[] = [];
  pending: Row[] = [];
  planPending: Row[] = [];
  positions: Row[] = [];
  settings: Row = { marginCoin: 'USDT', posMode: 'one_way_mode', marginMode: 'crossed', assetMode: 'single', available: '800.25' };
  accounts: Row[] = [{ marginCoin: 'USDT', accountEquity: '1000.5', usdtEquity: '1000.5', available: '800.25', crossedMaxAvailable: '790', unrealizedPL: '12.5', crossedMargin: '120' }];
  info: Row = { userId: USER_ID, authorities: ['coor', 'coow', 'cpor', 'cpow'], ips: '203.0.113.7', traderType: 'not_trader' };

  count(path: string): number { return this.calls.filter(call => call.path === path).length; }
  last(path: string): Call { return this.calls.filter(call => call.path === path).at(-1)!; }
  queue(path: string, reply: (call: Call) => Response | Promise<Response>): void { this.replies.set(path, [...(this.replies.get(path) ?? []), reply]); }
  ok = (data: unknown): Response => json({ code: '00000', msg: 'success', requestTime: this.clock + this.skew, data });
  fail = (code: string, msg: string, status = 400): Response => json({ code, msg, requestTime: this.clock + this.skew, data: null }, status);
  /** 登记一笔交易所里的委托（默认 ETHUSDT 买 0.5，IOC 限价全部成交）。 */
  addOrder(orderId: string, overrides: Row = {}): void {
    this.orders.set(orderId, {
      symbol: 'ETHUSDT', size: '0.5', orderId, clientOid: CLIENT_OID, baseVolume: '0.5', priceAvg: '3000.5', fee: '-0.1', price: '3000.5', state: 'filled', side: 'buy',
      force: 'ioc', posSide: 'net', marginCoin: 'USDT', orderType: 'limit', marginMode: 'crossed', reduceOnly: 'NO', posMode: 'one_way_mode',
      cTime: String(this.clock - 1_000), uTime: String(this.clock - 900), ...overrides,
    });
  }
  addFill(orderId: string, tradeId: string, baseVolume: string, price: string, symbol = 'ETHUSDT', side = 'buy'): void {
    this.fills.push({ tradeId, symbol, orderId, price, baseVolume, side, tradeSide: side === 'buy' ? 'buy_single' : 'sell_single', cTime: String(this.clock - 950) });
  }

  fetch = async (url: string, init: RequestInit): Promise<Response> => {
    assert.equal(init.redirect, 'error');
    const parsed = new URL(url);
    assert.equal(parsed.origin, HOST);
    const headers = (init.headers ?? {}) as Record<string, string>, rawBody = typeof init.body === 'string' ? init.body : '';
    const call: Call = { method: init.method!, path: parsed.pathname, query: parsed.searchParams, rawBody, body: rawBody ? JSON.parse(rawBody) as Row : null, headers };
    this.calls.push(call);
    try {
      const scripted = this.replies.get(call.path)?.shift();
      if (scripted) return await scripted(call);
      const isPublic = call.path.startsWith('/api/v2/mix/market/') || call.path === '/api/v2/public/time';
      if (!isPublic) {
        assert.equal(headers['ACCESS-KEY'], API_KEY);
        assert.equal(headers['ACCESS-PASSPHRASE'], PASSPHRASE);
        assert.equal(headers['Content-Type'], 'application/json');
        assert.equal(headers.locale, 'en-US');
        const timestamp = headers['ACCESS-TIMESTAMP']!;
        if (headers['ACCESS-SIGN'] !== bitgetSign(SECRET, timestamp, call.method, call.path, parsed.search.slice(1), rawBody)) return this.fail('40009', 'sign signature error');
        if (Math.abs(Number(timestamp) - (this.clock + this.skew)) > 30_000) return this.fail('40008', 'Request timestamp expired');
      }
      const q = (name: string): string | null => parsed.searchParams.get(name);
      switch (`${call.method} ${call.path}`) {
        case 'GET /api/v2/public/time': return this.ok({ serverTime: String(this.clock + this.skew) });
        case 'GET /api/v2/mix/market/contracts': assert.equal(q('productType'), 'USDT-FUTURES'); return this.ok(this.contracts);
        case 'GET /api/v2/mix/market/ticker': {
          const symbol = q('symbol')!;
          return this.ok([{ symbol, lastPr: this.marks[symbol], markPrice: this.marks[symbol], indexPrice: this.marks[symbol], fundingRate: '0.0001', ts: String(this.clock - 100) }]);
        }
        case 'GET /api/v2/mix/market/current-fund-rate': return this.ok([{ symbol: q('symbol'), fundingRate: '0.000125', fundingRateInterval: '4', nextUpdate: String(START + 3_600_000), minFundingRate: '-0.003', maxFundingRate: '0.003' }]);
        case 'GET /api/v2/mix/market/merge-depth': {
          const book = this.books[q('symbol')!];
          return book ? this.ok({ ...book, ts: String(this.clock + this.skew - 200), precision: 'scale0' }) : this.fail('40034', 'Parameter does not exist');
        }
        case 'POST /api/v2/mix/order/place-order': return this.ok({ orderId: '1001', clientOid: call.body!.clientOid });
        case 'GET /api/v2/mix/order/detail': {
          const found = q('orderId') !== null ? this.orders.get(q('orderId')!) : [...this.orders.values()].find(row => row.clientOid === q('clientOid'));
          return found ? this.ok(found) : this.fail('40109', 'The data of the order cannot be found, please confirm the order number');
        }
        case 'GET /api/v2/mix/order/fills': {
          const before = q('idLessThan'), limit = Number(q('limit') ?? 100);
          const rows = this.fills.filter(row => row.orderId === q('orderId')).sort((a, b) => Number(b.tradeId) - Number(a.tradeId))
            .filter(row => before === null || Number(row.tradeId) < Number(before)).slice(0, limit);
          return this.ok({ fillList: rows.length ? rows : null, endId: rows.at(-1)?.tradeId ?? null });
        }
        case 'GET /api/v2/mix/order/orders-pending': {
          const before = q('idLessThan'), limit = Number(q('limit') ?? 100);
          const page = this.pending.filter(row => row.symbol === q('symbol')).sort((a, b) => Number(b.orderId) - Number(a.orderId))
            .filter(row => before === null || Number(row.orderId) < Number(before)).slice(0, limit);
          return this.ok({ entrustedList: page.length ? page : null, endId: page.at(-1)?.orderId ?? null });
        }
        case 'GET /api/v2/mix/order/orders-plan-pending': {
          const before = q('idLessThan'), limit = Number(q('limit') ?? 100), planType = q('planType');
          const page = this.planPending.filter(row => row.symbol === q('symbol') && row.planType === planType)
            .sort((a, b) => Number(b.orderId) - Number(a.orderId))
            .filter(row => before === null || Number(row.orderId) < Number(before)).slice(0, limit);
          return this.ok({ entrustedList: page.length ? page : null, endId: page.at(-1)?.orderId ?? null });
        }
        case 'POST /api/v2/mix/order/cancel-order': {
          const body = call.body!, found = body.orderId !== undefined ? this.orders.get(body.orderId as string) : [...this.orders.values()].find(row => row.clientOid === body.clientOid);
          if (!found || (found.state !== 'live' && found.state !== 'partially_filled')) return this.fail('22001', 'No order to cancel');
          found.state = 'canceled';
          return this.ok({ orderId: found.orderId, clientOid: found.clientOid });
        }
        case 'GET /api/v2/mix/position/all-position': return this.ok(this.positions);
        case 'GET /api/v2/mix/account/account': return this.ok({ ...this.settings });
        case 'GET /api/v2/mix/account/accounts': return this.ok(this.accounts);
        case 'GET /api/v2/spot/account/info': return this.ok(this.info);
        default: return json({ code: '40404', msg: 'Request URL NOT FOUND' }, 404);
      }
    } finally { this.clock += this.step; }
  };
}

const key = (overrides: Partial<BitgetKey> = {}): BitgetKey => ({ userId: USER_ID, apiKey: API_KEY, apiSecret: SECRET, passphrase: PASSPHRASE, credentialVersion: 1, ...overrides });
const binding = (overrides: Partial<AccountBinding> = {}): AccountBinding => ({ venue: 'bitget', environment: 'mainnet', accountId: USER_ID, accountMode: 'one-way', credentialVersion: 1, ...overrides });
const order = (overrides: Partial<OrderRequest> = {}): OrderRequest => ({
  clientOrderId: CLIENT_ID, symbol: 'ETHUSDT', side: 'buy', positionSide: 'long', quantity: '0.5', type: 'limit', limitPrice: '3000.5', timeInForce: 'ioc', reduceOnly: false, ...overrides,
});
const signal = () => new AbortController().signal;
const send = (beforeSend: () => void = () => undefined) => ({ signal: signal(), beforeSend });
const kind = (expected: string, pattern?: RegExp) => (error: unknown) => error instanceof VenueError && error.kind === expected && (!pattern || pattern.test(error.message))
  && !error.message.includes(SECRET) && !error.message.includes(PASSPHRASE);
function setup(current: () => BitgetKey | null = () => key(), timeoutMs?: number) {
  const venue = new FakeBitget();
  return { venue, connector: createBitgetConnector({ credentials: current, fetchImpl: venue.fetch, now: () => venue.clock, ...(timeoutMs ? { timeoutMs } : {}) }) };
}

for (const body of [{ data: { orderId: '7', baseVolume: '0.5' }, status: 400 }, { data: null, status: 408 }]) {
  test(`原号证据 Bitget：损坏或矛盾的查单结果不能算查无 ${JSON.stringify(body)}`, async () => {
    const { venue, connector } = setup();
    venue.queue('/api/v2/mix/order/detail', () => json({ code: '40109', msg: 'No order', data: body.data }, body.status));
    await assert.rejects(connector.query(binding(), order(), { signal: signal() }), kind('read-failed'));
  });
}

test('Bitget 签名：与官方示例明文对拍，查询串与请求体都参与签名，请求头齐全', () => {
  const body = '{"productType":"usdt-futures","symbol":"BTCUSDT","size":"8","marginMode":"crossed","side":"buy","orderType":"limit","clientOid":"channel#123456"}';
  assert.equal(bitgetSign(SECRET, '16273667805456', 'POST', '/api/v2/mix/order/place-order', '', body), 'ZAUpvHG6S9IfE+kSdR9bv9Hmf/7EfK3aHX+Fk12+bAg=');
  const get = bitgetSign(SECRET, '1684814440729', 'GET', '/api/v2/mix/account/account', 'marginCoin=usdt&symbol=btcusdt', '');
  assert.equal(get, 'OvWUwOTppinYhIYQxOhgGegM1C+V6Cfc7vazrsCpdlk=');
  assert.equal(bitgetSign(SECRET, '1684814440729', 'get', '/api/v2/mix/account/account', 'marginCoin=usdt&symbol=btcusdt', ''), get, '方法按大写签');
  assert.notEqual(bitgetSign(SECRET, '1684814440729', 'GET', '/api/v2/mix/account/account', 'marginCoin=usdt', ''), get);
  assert.equal(bitgetQuery({ symbol: 'BTCUSDT', productType: 'USDT-FUTURES', idLessThan: undefined, limit: '100' }), 'symbol=BTCUSDT&productType=USDT-FUTURES&limit=100');
  const credentials = { apiKey: API_KEY, apiSecret: SECRET, passphrase: PASSPHRASE };
  assert.deepEqual(bitgetHeaders(credentials, { timestamp: '1684814440729', method: 'GET', requestPath: '/api/v2/mix/account/account', query: 'marginCoin=usdt&symbol=btcusdt' }), {
    'ACCESS-KEY': API_KEY, 'ACCESS-SIGN': get, 'ACCESS-TIMESTAMP': '1684814440729', 'ACCESS-PASSPHRASE': PASSPHRASE, 'Content-Type': 'application/json', locale: 'en-US',
  });
  for (const bad of [{ ...credentials, apiKey: 'has space' }, { ...credentials, passphrase: '' }, { ...credentials, apiSecret: 'line\nbreak' }]) {
    assert.throws(() => bitgetHeaders(bad, { timestamp: '1684814440729', method: 'GET', requestPath: '/x' }), (error: unknown) => error instanceof Error && /凭据格式无效/.test(error.message) && !error.message.includes(SECRET));
  }
  assert.throws(() => bitgetHeaders(credentials, { timestamp: '16848144407', method: 'GET', requestPath: '/x' }), /时间戳/);
  assert.equal(BITGET_TIMESTAMP_WINDOW_MS, 30_000);
  assert.ok(BITGET_REQUEST_VALIDITY_MS > BITGET_TIMESTAMP_WINDOW_MS);
});

test('Bitget clientOid：执行器订单号去掉短横线可逆映射，补单序号保留，其他格式不认', () => {
  assert.equal(toClientOid(CLIENT_ID), CLIENT_OID);
  assert.equal(fromClientOid(CLIENT_OID), CLIENT_ID);
  for (const id of ['pa1-0123456789abcdef01234567-1', 'pa1-0123456789abcdef01234567-0r1', 'pa1-fedcba9876543210fedcba98-1r12', 'pa1-0123456789abcdef01234567-0r999']) {
    const clientOid = toClientOid(id)!;
    assert.match(clientOid, /^[A-Za-z0-9]{1,32}$/);
    assert.equal(fromClientOid(clientOid), id);
  }
  for (const id of ['pa1-0123456789abcdef01234567-2', 'pa1-0123456789ABCDEF01234567-0', 'pa1-0123456789abcdef01234567-0r1000', 'x', '']) assert.equal(toClientOid(id), null);
  for (const clientOid of ['channel#123456', 'pa10123456789abcdef012345672', '']) assert.equal(fromClientOid(clientOid), null);
});

test('Bitget 合约核验：加密与已核对股票通过；未核对 RWA、倍数合约、非 normal、下架、限制开仓、交割与非 USDT 保证金拒绝', async () => {
  const venue = new FakeBitget(), market = createBitgetMarket({ fetchImpl: venue.fetch, now: () => venue.clock });
  const s = signal();
  const btc = bitgetInstrument(await market.spec('BTCUSDT', s));
  assert.deepEqual({ ...btc, catalogVersion: undefined }, {
    venue: 'bitget', symbol: 'BTCUSDT', kind: 'linear-perpetual', settleAsset: 'USDT', contractSize: '1', tickSize: '0.1', quantityStep: '0.0001', minQuantity: '0.0001',
    maxQuantity: '1200', maxMarketQuantity: '220', minNotional: '5', catalogVersion: undefined, assetClass: 'crypto',
  });
  assert.match(btc.catalogVersion, /^bg-[0-9a-f]{16}$/);
  const eth = bitgetInstrument(await market.spec('ETHUSDT', s)), doge = bitgetInstrument(await market.spec('DOGEUSDT', s));
  assert.deepEqual([eth.tickSize, eth.quantityStep, eth.minQuantity], ['0.01', '0.01', '0.01']);
  assert.deepEqual([doge.tickSize, doge.quantityStep, doge.minQuantity], ['0.00005', '1', '10'], 'tick = priceEndStep × 10^−pricePlace');
  assert.notEqual(eth.catalogVersion, btc.catalogVersion);
  const nvda = await market.spec('NVDAUSDT', s), acn = await market.spec('ACNUSDT', s);
  assert.deepEqual([nvda.venueSymbol, nvda.assetClass, acn.venueSymbol, acn.assetClass, bitgetInstrument(acn).symbol], ['NVDAUSDT', 'equity', 'ACNSTOCKUSDT', 'equity', 'ACNUSDT']);
  assert.equal(venue.count('/api/v2/mix/market/contracts'), 1, '目录缓存复用');
  for (const [symbol, pattern] of [['XYZWUSDT', /RWA/], ['SOLUSDT', /maintain/], ['XRPUSDT', /下架/], ['LTCUSDT', /限制开仓/], ['ADAUSDT', /不是永续/], ['LINKUSDT', /USDT 保证金/]] as const) {
    await assert.rejects(market.spec(symbol, s), (error: unknown) => error instanceof Error && pattern.test(error.message), symbol);
  }
  assert.equal(bitgetSymbolOf('1000BONKUSDT'), null);
  await assert.rejects(market.spec('1000BONKUSDT', s), kind('read-failed', /没有已核对/));
  // 目录换了内容：加密或股票合约的标的不符、股票合约没标 RWA，都拒绝。
  const other = new FakeBitget();
  other.contracts = [contractRow({ symbol: 'ETHUSDT', baseCoin: 'ETHW' }), equityRow('NVDAUSDT', 'OTHER'), equityRow('ACNSTOCKUSDT', 'ACN', { isRwa: 'NO' })];
  const otherMarket = createBitgetMarket({ fetchImpl: other.fetch, now: () => other.clock });
  await assert.rejects(otherMarket.spec('ETHUSDT', s), /标的不是 ETH/);
  await assert.rejects(otherMarket.spec('NVDAUSDT', s), /标的不是 NVDA/);
  await assert.rejects(otherMarket.spec('ACNUSDT', s), /未标为股票/);
  await assert.rejects(otherMarket.spec('DOGEUSDT', s), /没有 DOGEUSDT/);

  // 合约加行情：标记价、当前资金费率、周期与下次结算时间。
  const contract = await market.contract('ETHUSDT', s);
  assert.deepEqual([contract.markPrice, contract.indexPrice, contract.fundingRate, contract.fundingIntervalHours, contract.nextFundingTime, contract.receivedAt],
    ['3000.45', '3000.45', '0.000125', 4, START + 3_600_000, START]);
  await market.contract('ETHUSDT', s);
  assert.equal(venue.count('/api/v2/mix/market/ticker'), 1, '时效内复用');
  venue.clock += 2_000;
  await market.contract('ETHUSDT', s, 1_000);
  assert.equal(venue.count('/api/v2/mix/market/ticker'), 2);

  const { connector } = setup();
  assert.deepEqual(await connector.instrument('ETHUSDT', { signal: s }), eth);
  await assert.rejects(connector.instrument('XYZWUSDT', { signal: s }), kind('read-failed', /RWA/));
});

test('Bitget 合约目录容错：跳过中文等非 ASCII 合约名，仍拒绝空合约名、重复标准合约名与全无效目录', async () => {
  const s = signal();
  const mixed = new FakeBitget();
  mixed.contracts = [
    contractRow({ symbol: '龙虾USDT', baseCoin: '龙虾' }),
    contractRow({ symbol: '牛来USDT', baseCoin: '牛来' }),
    contractRow({ symbol: 'BTCUSDT', baseCoin: 'BTC' }),
    contractRow({ symbol: '哈基米USDT', baseCoin: '哈基米' }),
  ];
  const mixedMarket = createBitgetMarket({ fetchImpl: mixed.fetch, now: () => mixed.clock });
  const catalog = await mixedMarket.catalog(s);
  assert.deepEqual([...catalog.keys()], ['BTCUSDT']);
  assert.equal((await mixedMarket.spec('BTCUSDT', s)).symbol, 'BTCUSDT');

  const dup = new FakeBitget();
  dup.contracts = [contractRow({ symbol: 'BTCUSDT', baseCoin: 'BTC' }), contractRow({ symbol: 'BTCUSDT', baseCoin: 'BTC' })];
  await assert.rejects(createBitgetMarket({ fetchImpl: dup.fetch, now: () => dup.clock }).catalog(s), /合约名重复/);

  const emptyName = new FakeBitget();
  emptyName.contracts = [contractRow({ symbol: '  ', baseCoin: 'BTC' })];
  await assert.rejects(createBitgetMarket({ fetchImpl: emptyName.fetch, now: () => emptyName.clock }).catalog(s), /合约名无效/);

  const paddedName = new FakeBitget();
  paddedName.contracts = [contractRow({ symbol: ' BTCUSDT ', baseCoin: 'BTC' })];
  await assert.rejects(createBitgetMarket({ fetchImpl: paddedName.fetch, now: () => paddedName.clock }).catalog(s), /合约名无效/);

  const allNonAscii = new FakeBitget();
  allNonAscii.contracts = [contractRow({ symbol: '龙虾USDT', baseCoin: '龙虾' })];
  await assert.rejects(createBitgetMarket({ fetchImpl: allNonAscii.fetch, now: () => allNonAscii.clock }).catalog(s), /缺少可用标准合约/);
});

test('Bitget 盘口：买卖各侧有序且不交叉；数字形式的档位也按十进制读；空盘或交叉按读取失败', async () => {
  const { venue, connector } = setup();
  const quote = await connector.quote('ETHUSDT', { signal: signal() });
  assert.deepEqual([quote.venue, quote.bid, quote.ask, quote.sourceTime, quote.receivedAt, quote.complete], ['bitget', '3000.4', '3000.5', START - 200, START, true]);
  assert.equal(venue.last('/api/v2/mix/market/merge-depth').query.get('limit'), '15');
  venue.books.ETHUSDT = { bids: [[3000.4, 3]], asks: [[3000.5, 0.25]] };
  const market = createBitgetMarket({ fetchImpl: venue.fetch, now: () => venue.clock });
  const book = await market.book('ETHUSDT', signal(), '5');
  assert.deepEqual([book.bids, book.asks], [[{ price: '3000.4', quantity: '3' }], [{ price: '3000.5', quantity: '0.25' }]]);
  venue.books.ETHUSDT = { bids: [['3000.6', '1']], asks: [['3000.5', '1']] };
  await assert.rejects(connector.quote('ETHUSDT', { signal: signal() }), kind('read-failed', /交叉/));
  venue.books.ETHUSDT = { bids: [], asks: [['3000.5', '1']] };
  await assert.rejects(connector.quote('ETHUSDT', { signal: signal() }), kind('read-failed', /为空/));
  venue.books.ETHUSDT = { bids: [['3000.3', '1'], ['3000.4', '1']], asks: [['3000.5', '1']] };
  await assert.rejects(connector.quote('ETHUSDT', { signal: signal() }), kind('read-failed', /顺序/));
});

test('Bitget 下单：受理后查单确认成交，均价取逐笔加权；请求体是全仓单向、IOC、不带 tradeSide', async () => {
  const { venue, connector } = setup();
  venue.addOrder('1001', { priceAvg: '3000.46' });
  venue.addFill('1001', 't1', '0.2', '3000.4');
  venue.addFill('1001', 't2', '0.3', '3000.5');
  let guarded = 0;
  const report = await connector.place(binding(), order(), send(() => { guarded++; }));
  assert.deepEqual(report, { clientOrderId: CLIENT_ID, remoteId: '1001', symbol: 'ETHUSDT', side: 'buy', quantity: '0.5', filledQuantity: '0.5', averagePrice: '3000.46', status: 'filled', terminal: true, updatedAt: START - 900 });
  assert.equal(guarded, 1);
  const placed = venue.last('/api/v2/mix/order/place-order');
  assert.deepEqual(placed.body, { symbol: 'ETHUSDT', productType: 'USDT-FUTURES', marginMode: 'crossed', marginCoin: 'USDT', size: '0.5', side: 'buy', orderType: 'limit', price: '3000.5', force: 'ioc', clientOid: CLIENT_OID, reduceOnly: 'NO' });
  assert.equal(venue.count('/api/v2/public/time'), 1, '发单前先对时');
  assert.equal(venue.last('/api/v2/mix/order/detail').query.get('orderId'), '1001');

  // IOC 零成交：撤销、无均价。
  const zero = setup();
  zero.venue.addOrder('1001', { state: 'canceled', baseVolume: '0', priceAvg: '' });
  assert.deepEqual(await zero.connector.place(binding(), order(), send()), { clientOrderId: CLIENT_ID, remoteId: '1001', symbol: 'ETHUSDT', side: 'buy', quantity: '0.5', filledQuantity: '0', averagePrice: null, status: 'canceled', terminal: true, updatedAt: START - 900 });
  // IOC 部分成交：成交量以查单与成交明细为准。
  const partial = setup();
  partial.venue.addOrder('1001', { state: 'canceled', baseVolume: '0.2', priceAvg: '3000.4' });
  partial.venue.addFill('1001', 't1', '0.2', '3000.4');
  const partialReport = await partial.connector.place(binding(), order(), send());
  assert.deepEqual([partialReport.status, partialReport.filledQuantity, partialReport.averagePrice], ['canceled', '0.2', '3000.4']);

  // 市价只减仓：不带价格与 force，reduceOnly 为 YES。
  const market = setup();
  market.venue.addOrder('1001', { side: 'sell', orderType: 'market', reduceOnly: 'YES', price: '', force: 'gtc', priceAvg: '3000.4' });
  market.venue.addFill('1001', 't1', '0.5', '3000.4', 'ETHUSDT', 'sell');
  const closing = await market.connector.place(binding(), order({ side: 'sell', type: 'market', limitPrice: null, timeInForce: undefined, reduceOnly: true }), send());
  assert.deepEqual([closing.status, closing.filledQuantity, closing.averagePrice], ['filled', '0.5', '3000.4']);
  assert.deepEqual(market.venue.last('/api/v2/mix/order/place-order').body, { symbol: 'ETHUSDT', productType: 'USDT-FUTURES', marginMode: 'crossed', marginCoin: 'USDT', size: '0.5', side: 'sell', orderType: 'market', clientOid: CLIENT_OID, reduceOnly: 'YES' });

  // 只要回执：不查单。
  const ack = setup();
  assert.deepEqual(await ack.connector.place(binding(), order(), { ...send(), ackOnly: true }), { clientOrderId: CLIENT_ID, remoteId: '1001', symbol: 'ETHUSDT', side: 'buy', quantity: '0.5', filledQuantity: '0', averagePrice: null, status: 'acknowledged', terminal: false, updatedAt: START });
  assert.equal(ack.venue.count('/api/v2/mix/order/detail'), 0);
  // 有交易所订单号但暂时查不到：只记受理。
  assert.equal((await ack.connector.place(binding(), order(), send())).status, 'acknowledged');

  // 只减仓单的回执可能不带 orderId：按 clientOid 查单补上；查不到就结果未知。
  const noId = setup();
  noId.venue.queue('/api/v2/mix/order/place-order', () => noId.venue.ok({ clientOid: CLIENT_OID }));
  noId.venue.addOrder('1007');
  noId.venue.addFill('1007', 't1', '0.5', '3000.5');
  assert.equal((await noId.connector.place(binding(), order(), { ...send(), ackOnly: true })).remoteId, '1007');
  assert.equal(noId.venue.last('/api/v2/mix/order/detail').query.get('clientOid'), CLIENT_OID);
  const lost = setup();
  lost.venue.queue('/api/v2/mix/order/place-order', () => lost.venue.ok({ clientOid: CLIENT_OID }));
  await assert.rejects(lost.connector.place(binding(), order(), send()), kind('uncertain', /没有交易所订单号/));
});

test('Bitget 下单应答分类：凭据被拒、时间戳过期与参数错误是 rejected；限流、重复、未知码、5xx、超时与读不懂是 uncertain', async () => {
  const cases: [string, (venue: FakeBitget) => Response | Promise<Response>, string][] = [
    ['余额不足', venue => venue.fail('43012', 'Insufficient balance'), 'rejected'],
    ['低于最小金额', venue => venue.fail('45110', 'less than the minimum order quantity'), 'rejected'],
    ['限流', venue => venue.fail('429', 'Too Many Requests', 429), 'uncertain'],
    ['限流（无信封）', () => new Response('Too Many Requests', { status: 429 }), 'uncertain'],
    ['权限不足', venue => venue.fail('40014', 'Incorrect permissions'), 'rejected'],
    ['时间戳过期', venue => venue.fail('40008', 'Request timestamp expired'), 'rejected'],
    ['clientOid 重复', venue => venue.fail('45034', 'Duplicate clientOid'), 'uncertain'],
    ['请求超时码', venue => venue.fail('40010', 'Request timed out'), 'uncertain'],
    ['未知错误码', venue => venue.fail('49999', 'unknown'), 'uncertain'],
    ['5xx', venue => venue.fail('50000', 'system error', 500), 'uncertain'],
    ['网关 HTML', () => new Response('<html>bad gateway</html>', { status: 502 }), 'uncertain'],
    ['成功但回执为空', venue => venue.ok(null), 'uncertain'],
    ['回执客户订单号不符', venue => venue.ok({ orderId: '1001', clientOid: 'pa1ffffffffffffffffffffffff0' }), 'uncertain'],
    ['成功码但 HTTP 非 200', () => json({ code: '00000', msg: 'success', data: { orderId: '1001' } }, 202), 'uncertain'],
    ['断线', () => { throw new TypeError('fetch failed'); }, 'uncertain'],
  ];
  for (const [name, reply, expected] of cases) {
    const { venue, connector } = setup();
    venue.queue('/api/v2/mix/order/place-order', () => reply(venue));
    await assert.rejects(connector.place(binding(), order(), send()), kind(expected), name);
    assert.equal(venue.count('/api/v2/mix/order/place-order'), 1, `${name}：不重发`);
  }
  // 超时：结果未知，不重发。
  const slow = setup(() => key(), 100);
  slow.venue.queue('/api/v2/mix/order/place-order', () => new Promise<Response>(() => undefined));
  await assert.rejects(slow.connector.place(binding(), order(), send()), kind('uncertain', /超过 100 毫秒/));
  assert.equal(slow.venue.count('/api/v2/mix/order/place-order'), 1);
  // 时间戳被拒后下一次请求先重新对时。
  const stale = setup();
  stale.venue.queue('/api/v2/mix/order/place-order', () => stale.venue.fail('40008', 'Request timestamp expired'));
  await assert.rejects(stale.connector.place(binding(), order(), send()), kind('rejected'));
  stale.venue.addOrder('1001');
  stale.venue.addFill('1001', 't1', '0.5', '3000.5');
  assert.equal((await stale.connector.place(binding(), order(), send())).status, 'filled');
  assert.equal(stale.venue.count('/api/v2/public/time'), 2);
});

test('Bitget 下单：发送前的任何不成立都是 not-sent，且没有委托请求到达交易所', async () => {
  const aborted = new AbortController();
  aborted.abort();
  const cases: [string, (ctx: ReturnType<typeof setup>) => Promise<unknown>, RegExp?][] = [
    ['已取消', ({ connector }) => connector.place(binding(), order(), { signal: aborted.signal, beforeSend: () => undefined })],
    ['守卫拒绝', ({ connector }) => connector.place(binding(), order(), send(() => { throw new Error('任务已暂停'); })), /任务已暂停/],
    ['数量不是步长整数倍', ({ connector }) => connector.place(binding(), order({ quantity: '0.505' }), send()), /步长/],
    ['数量低于最小量', ({ connector }) => connector.place(binding(), order({ symbol: 'DOGEUSDT', quantity: '5', limitPrice: '0.12345' }), send()), /最小/],
    ['市价超过单笔上限', ({ connector }) => connector.place(binding(), order({ type: 'market', limitPrice: null, quantity: '1000.01' }), send()), /上限/],
    ['限价不是步长整数倍', ({ connector }) => connector.place(binding(), order({ limitPrice: '3000.555' }), send()), /价格步长|数量或价格/],
    ['GTC 限价', ({ connector }) => connector.place(binding(), order({ timeInForce: 'gtc' }), send()), /IOC/],
    ['市价带价格', ({ connector }) => connector.place(binding(), order({ type: 'market' }), send()), /IOC/],
    ['仓位方向不符', ({ connector }) => connector.place(binding(), order({ positionSide: 'short' }), send()), /仓位方向/],
    ['双向持仓', ({ connector }) => connector.place(binding(), order(), { ...send(), positionMode: 'hedge' }), /持仓模式/],
    ['资产类别不符', ({ connector }) => connector.place(binding(), order(), { ...send(), expectedAssetClass: 'equity' }), /类别/],
    ['未核对 RWA', ({ connector }) => connector.place(binding(), order({ symbol: 'XYZWUSDT', limitPrice: '1' }), send()), /RWA/],
    ['客户订单号格式', ({ connector }) => connector.place(binding(), order({ clientOrderId: 'manual-1' }), send()), /客户订单号/],
    ['凭据版本不符', ({ connector }) => connector.place(binding({ credentialVersion: 2 }), order(), send()), /已更换/],
    ['账户模式不符', ({ connector }) => connector.place(binding({ accountMode: 'hedge' }), order(), send()), /单向持仓账户/],
    ['对时失败', ctx => { ctx.venue.queue('/api/v2/public/time', () => json({}, 500)); return ctx.connector.place(binding(), order(), send()); }, /时钟/],
    ['本机时钟偏差过大', ctx => { ctx.venue.skew = 400_000; return ctx.connector.place(binding(), order(), send()); }, /时钟/],
  ];
  for (const [name, run, pattern] of cases) {
    const ctx = setup();
    await assert.rejects(run(ctx), kind('not-sent', pattern), name);
    assert.equal(ctx.venue.count('/api/v2/mix/order/place-order'), 0, name);
  }
  const missing = setup(() => null);
  await assert.rejects(missing.connector.place(binding(), order(), send()), kind('not-sent', /未配置/));
  // 发送前一刻凭据文件被换了：不发。
  let reads = 0;
  const swapped = setup(() => (++reads > 1 ? key({ apiSecret: OTHER_SECRET }) : key()));
  await assert.rejects(swapped.connector.place(binding(), order(), send()), kind('not-sent', /凭据已更换/));
  assert.equal(swapped.venue.count('/api/v2/mix/order/place-order'), 0);
});

test('Bitget 查单：只有明确查无码才算查无；成交量须与分页成交明细一致，超委托量、分页超限、均价矛盾都按读取失败', async () => {
  const lookup = (remoteId: string | null = '1001') => ({ signal: signal(), remoteId });
  const { venue, connector } = setup();
  assert.equal(await connector.query(binding(), order(), lookup(null)), null);
  assert.equal(venue.last('/api/v2/mix/order/detail').query.get('clientOid'), CLIENT_OID);
  venue.queue('/api/v2/mix/order/detail', () => venue.fail('40010', 'Request timed out'));
  await assert.rejects(connector.query(binding(), order(), lookup()), kind('read-failed', /40010/));
  venue.queue('/api/v2/mix/order/detail', () => venue.fail('50000', 'system error', 500));
  await assert.rejects(connector.query(binding(), order(), lookup()), kind('read-failed'));
  venue.queue('/api/v2/mix/order/detail', () => venue.ok(null));
  await assert.rejects(connector.query(binding(), order(), lookup()), kind('read-failed'), '成功但没有委托不算查无');

  venue.addOrder('1001', { state: 'partially_filled', baseVolume: '0.2', priceAvg: '3000.4' });
  venue.addFill('1001', 't1', '0.2', '3000.4');
  assert.deepEqual(await connector.query(binding(), order(), lookup()), { clientOrderId: CLIENT_ID, remoteId: '1001', symbol: 'ETHUSDT', side: 'buy', quantity: '0.5', filledQuantity: '0.2', averagePrice: '3000.4', status: 'partially-filled', terminal: false, updatedAt: START - 900 });
  venue.orders.get('1001')!.state = 'live';
  assert.equal((await connector.query(binding(), order(), lookup()))!.status, 'partially-filled');

  // 成交明细滞后：详情说 0.5、明细只有 0.2。
  venue.orders.get('1001')!.state = 'filled';
  venue.orders.get('1001')!.baseVolume = '0.5';
  await assert.rejects(connector.query(binding(), order(), lookup()), kind('read-failed', /不一致/));
  venue.addFill('1001', 't2', '0.3', '3000.5');
  venue.orders.get('1001')!.priceAvg = '3000.46';
  assert.equal((await connector.query(binding(), order(), lookup()))!.status, 'filled');
  // 均价矛盾。
  venue.orders.get('1001')!.priceAvg = '3010';
  await assert.rejects(connector.query(binding(), order(), lookup()), kind('read-failed', /均价/));
  venue.orders.get('1001')!.priceAvg = '3000.46';
  // 成交编号重复。
  venue.fills.push({ ...venue.fills[0]! });
  await assert.rejects(connector.query(binding(), order(), lookup()), kind('read-failed', /重复/));
  venue.fills.pop();
  // 恰好 100 笔与 101 笔：按 endId 读完，满页后再读一页确认结束。
  for (const count of [100, 101]) {
    const paged = setup();
    paged.venue.addOrder('1001', { baseVolume: String(count), size: String(count) });
    for (let i = 0; i < count; i++) paged.venue.addFill('1001', String(1_000_000 + i), '1', '3000.5');
    const report = await paged.connector.query(binding(), order({ quantity: String(count) }), lookup());
    assert.deepEqual([report?.filledQuantity, report?.averagePrice, report?.status], [String(count), '3000.5', 'filled']);
    assert.equal(paged.venue.count('/api/v2/mix/order/fills'), 2);
    assert.equal(paged.venue.last('/api/v2/mix/order/fills').query.get('idLessThan'), String(1_000_000 + count - 100));
  }
  // 超过分页上限：不能假装已经读全。
  const full = setup();
  full.venue.addOrder('1001', { baseVolume: '2001', size: '2001' });
  for (let i = 0; i < 2001; i++) full.venue.addFill('1001', String(2_000_000 + i), '1', '3000.5');
  await assert.rejects(full.connector.query(binding(), order({ quantity: '2001' }), lookup()), kind('read-failed', /超过 20 页/));
  assert.equal(full.venue.count('/api/v2/mix/order/fills'), 20);
  // 成交量超过委托量、委托量与请求不符、状态不认识、合约不符、方向不符。
  for (const [overrides, pattern] of [[{ baseVolume: '0.6' }, /超过委托数量/], [{ size: '0.6' }, /委托数量/], [{ state: 'new' }, /状态/], [{ symbol: 'BTCUSDT' }, /合约/],
    [{ side: 'sell' }, /方向/], [{ marginMode: 'isolated' }, /保证金/], [{ reduceOnly: 'YES' }, /只减仓/], [{ force: 'gtc' }, /IOC/], [{ posMode: 'hedge_mode' }, /单向/]] as const) {
    const ctx = setup();
    ctx.venue.addOrder('1001', overrides);
    ctx.venue.addFill('1001', 't1', '0.5', '3000.5');
    await assert.rejects(ctx.connector.query(binding(), order(), lookup()), kind('read-failed', pattern), JSON.stringify(overrides));
  }
  // 原交易所编号返回了另一客户订单号：需人工核对。
  const foreign = setup();
  foreign.venue.addOrder('1001', { clientOid: 'pa1ffffffffffffffffffffffff0' });
  await assert.rejects(foreign.connector.query(binding(), order(), lookup()), (error: unknown) => error instanceof OrderOwnerConflict);
});

test('Bitget 撤单：结局一律以查单为准；无单可撤且已终态返回终态，仍在挂才算拒绝，读不到是 uncertain', async () => {
  const { venue, connector } = setup();
  venue.addOrder('1001', { state: 'live', baseVolume: '0', priceAvg: '' });
  const canceled = await connector.cancel(binding(), order(), { ...send(), remoteId: '1001' });
  assert.deepEqual([canceled.status, canceled.terminal, canceled.filledQuantity], ['canceled', true, '0']);
  assert.deepEqual(venue.last('/api/v2/mix/order/cancel-order').body, { symbol: 'ETHUSDT', productType: 'USDT-FUTURES', marginCoin: 'USDT', orderId: '1001' });
  // 已成交的单：无单可撤，返回成交结果。
  const filled = setup();
  filled.venue.addOrder('1001');
  filled.venue.addFill('1001', 't1', '0.5', '3000.5');
  assert.equal((await filled.connector.cancel(binding(), order(), send())).status, 'filled');
  assert.deepEqual(filled.venue.last('/api/v2/mix/order/cancel-order').body, { symbol: 'ETHUSDT', productType: 'USDT-FUTURES', marginCoin: 'USDT', clientOid: CLIENT_OID });
  // 无单可撤但委托仍在挂：拒绝。
  const resting = setup();
  resting.venue.addOrder('1001', { state: 'live', baseVolume: '0', priceAvg: '' });
  resting.venue.queue('/api/v2/mix/order/cancel-order', () => resting.venue.fail('22001', 'No order to cancel'));
  await assert.rejects(resting.connector.cancel(binding(), order(), send()), kind('rejected', /拒绝撤单/));
  // 5xx 与已受理但查不到：结果未知。
  const broken = setup();
  broken.venue.queue('/api/v2/mix/order/cancel-order', () => broken.venue.fail('50000', 'system error', 500));
  await assert.rejects(broken.connector.cancel(binding(), order(), send()), kind('uncertain'));
  broken.venue.queue('/api/v2/mix/order/cancel-order', () => broken.venue.ok({ orderId: '1001', clientOid: CLIENT_OID }));
  await assert.rejects(broken.connector.cancel(binding(), order(), send()), kind('uncertain', /查不到/));
  await assert.rejects(broken.connector.cancel(binding(), order({ clientOrderId: 'manual' }), send()), kind('not-sent'));
});

test('Bitget 账户快照：先读设置与委托后读持仓，活动委托翻页读完，时效取开始取样时刻；双向持仓与逐仓明确报错', async () => {
  const { venue, connector } = setup();
  venue.step = 10;
  for (let i = 0; i < 150; i++) venue.pending.push({ symbol: 'ETHUSDT', orderId: String(5000 + i), clientOid: i === 7 ? CLIENT_OID : `manual${i}`, ...(i === 0 ? { state: 'live' } : { status: i % 2 ? 'live' : 'partially_filled' }) });
  venue.positions = [
    { symbol: 'ETHUSDT', marginCoin: 'USDT', holdSide: 'long', total: '0.5', marginMode: 'crossed', posMode: 'one_way_mode' },
    { symbol: 'BTCUSDT', marginCoin: 'USDT', holdSide: 'short', total: '0.01', marginMode: 'isolated', posMode: 'one_way_mode' },
  ];
  const snapshot = await connector.account(binding(), ['ETHUSDT', 'NVDAUSDT'], { signal: signal() });
  assert.deepEqual([snapshot.venue, snapshot.accountId, snapshot.positionModes, snapshot.positions, snapshot.receivedAt],
    ['bitget', USER_ID, { ETHUSDT: 'one-way', NVDAUSDT: 'one-way' }, [{ symbol: 'ETHUSDT', side: 'long', quantity: '0.5' }], START]);
  assert.equal(snapshot.openOrders.length, 150);
  assert.deepEqual(snapshot.openOrders.find(row => row.remoteId === '5007'), { symbol: 'ETHUSDT', clientOrderId: CLIENT_ID, remoteId: '5007' });
  assert.equal(venue.calls.filter(call => call.path === '/api/v2/mix/order/orders-pending' && call.query.get('symbol') === 'ETHUSDT').length, 2);
  const positionsAt = venue.calls.findIndex(call => call.path === '/api/v2/mix/position/all-position');
  assert.ok(venue.calls.findLastIndex(call => call.path === '/api/v2/mix/order/orders-pending') < positionsAt, '先委托后持仓');

  // 翻页不前进：按读取失败。
  const stuck = setup();
  for (let i = 0; i < 100; i++) stuck.venue.pending.push({ symbol: 'ETHUSDT', orderId: String(7000 + i), clientOid: `m${i}`, status: 'live' });
  stuck.venue.queue('/api/v2/mix/order/orders-pending', () => stuck.venue.ok({ entrustedList: stuck.venue.pending, endId: '7000' }));
  stuck.venue.queue('/api/v2/mix/order/orders-pending', () => stuck.venue.ok({ entrustedList: stuck.venue.pending, endId: '7000' }));
  await assert.rejects(stuck.connector.account(binding(), ['ETHUSDT'], { signal: signal() }), kind('read-failed', /重复|不前进/));

  for (const [settings, pattern] of [[{ posMode: 'hedge_mode' }, /双向持仓/], [{ marginMode: 'isolated' }, /逐仓/], [{ posMode: undefined }, /持仓模式/]] as const) {
    const ctx = setup();
    ctx.venue.settings = { ...ctx.venue.settings, ...settings };
    await assert.rejects(ctx.connector.account(binding(), ['ETHUSDT'], { signal: signal() }), kind('read-failed', pattern), JSON.stringify(settings));
  }
  const isolated = setup();
  isolated.venue.positions = [{ symbol: 'ETHUSDT', marginCoin: 'USDT', holdSide: 'long', total: '0.5', marginMode: 'isolated', posMode: 'one_way_mode' }];
  await assert.rejects(isolated.connector.account(binding(), ['ETHUSDT'], { signal: signal() }), kind('read-failed', /逐仓持仓/));
  await assert.rejects(connector.account(binding(), ['1000BONKUSDT'], { signal: signal() }), kind('read-failed'));
  await assert.rejects(connector.account(binding({ accountId: '999' }), ['ETHUSDT'], { signal: signal() }), kind('read-failed', /已更换/));
});

test('Bitget 原生持仓与资产：全量持仓按合约归类，已核对股票与加密可执行，未核对 RWA 与倍数合约只展示', async () => {
  const { venue, connector } = setup();
  const position = (symbol: string, holdSide: string, total: string, extra: Row = {}): Row => ({
    symbol, marginCoin: 'USDT', holdSide, total, available: total, marginMode: 'crossed', posMode: 'one_way_mode', leverage: '10', openPriceAvg: '100', markPrice: '110',
    unrealizedPL: '5', liquidationPrice: '0', uTime: String(START - 5_000), ...extra,
  });
  venue.positions = [
    position('ETHUSDT', 'long', '0.5', { openPriceAvg: '3000', markPrice: '3000.45', liquidationPrice: '1500.5' }),
    position('NVDAUSDT', 'short', '2', { marginMode: 'isolated' }),
    position('ACNSTOCKUSDT', 'long', '1'),
    position('XYZWUSDT', 'long', '3'),
    position('1000BONKUSDT', 'long', '100'),
    position('BTCUSDT', 'short', '0'),
  ];
  const all = await connector.nativePositions!(binding(), { signal: signal() });
  const brief = all.positions.map(row => [row.symbol, row.venueSymbol, row.canonicalBase, row.assetClass, row.tradableNative, row.side, row.quantity, row.marginMode]);
  assert.deepEqual(brief, [
    ['ETHUSDT', 'ETHUSDT', 'ETH', 'crypto', true, 'long', '0.5', 'cross'],
    ['NVDAUSDT', 'NVDAUSDT', 'NVDA', 'equity', true, 'short', '2', 'isolated'],
    ['ACNUSDT', 'ACNSTOCKUSDT', 'ACN', 'equity', true, 'long', '1', 'cross'],
    ['XYZWUSDT', 'XYZWUSDT', 'XYZW', 'equity', false, 'long', '3', 'cross'],
    ['1000BONKUSDT', '1000BONKUSDT', '1000BONK', 'other', false, 'long', '100', 'cross'],
  ]);
  const eth = all.positions[0]!;
  assert.deepEqual([eth.entryPrice, eth.markPrice, eth.notional, eth.unrealizedPnl, eth.leverage, eth.liquidationPrice, eth.updatedAt, eth.contractSize, eth.quoteCurrency],
    ['3000', '3000.45', '1500.225', '5', '10', '1500.5', START - 5_000, '1', 'USDT']);
  assert.equal(all.positions[1]!.liquidationPrice, null, '强平价不大于 0 表示没有');
  assert.deepEqual([all.accountId, all.receivedAt], [USER_ID, START]);
  const some = await connector.nativePositions!(binding(), { signal: signal(), symbols: ['ACNUSDT', 'XYZWUSDT', 'BTCUSDT'] });
  assert.deepEqual(some.positions.map(row => row.symbol), ['ACNUSDT']);
  // 已核对合约名仍在，但目录标的被换掉：按实际标的展示，不再标为可执行。
  const mismatched = setup();
  mismatched.venue.contracts = mismatched.venue.contracts.map(row => row.symbol === 'NVDAUSDT' ? { ...row, baseCoin: 'OTHER' } : row);
  mismatched.venue.positions = [position('NVDAUSDT', 'short', '2')];
  const mismatchRows = await mismatched.connector.nativePositions!(binding(), { signal: signal() });
  assert.deepEqual(mismatchRows.positions.map(row => [row.symbol, row.venueSymbol, row.canonicalBase, row.assetClass, row.tradableNative]), [['OTHERUSDT', 'NVDAUSDT', 'OTHER', 'equity', false]]);
  await assert.rejects(connector.nativePositions!(binding(), { signal: signal(), symbols: [] }), kind('read-failed'));
  venue.positions = [position('ETHUSDT', 'long', '1', { posMode: 'hedge_mode' })];
  await assert.rejects(connector.nativePositions!(binding(), { signal: signal() }), kind('read-failed', /双向持仓/));

  const balance = await connector.accountBalance!(binding(), { signal: signal() });
  assert.deepEqual(balance, {
    venue: 'bitget', accountId: USER_ID, currency: 'USDT', equity: '1000.5', available: '790', walletBalance: null, unrealizedPnl: '12.5', initialMargin: '120', maintMargin: null,
    usdt: { equity: '1000.5', walletBalance: null, available: '800.25', unrealizedPnl: '12.5' }, receivedAt: START,
  });
  venue.accounts = [];
  await assert.rejects(connector.accountBalance!(binding(), { signal: signal() }), kind('read-failed', /USDT/));
});

test('Bitget 凭据核对：取得用户编号；只读 Key、双向持仓、密钥错误明确拒绝；限流、5xx、断线与时间戳问题只是暂时无法核实', async () => {
  const credentials = { apiKey: API_KEY, apiSecret: SECRET, passphrase: PASSPHRASE };
  const make = () => { const venue = new FakeBitget(); return { venue, request: createBitgetSignedGet({ fetchImpl: venue.fetch, now: () => venue.clock }) }; };
  const ok = make();
  assert.deepEqual(await verifyBitgetAccount(ok.request, credentials, signal()), { userId: USER_ID, warnings: [] });
  assert.deepEqual(ok.venue.last('/api/v2/mix/account/account').query.toString(), 'symbol=BTCUSDT&productType=USDT-FUTURES&marginCoin=USDT');
  ok.venue.info = { ...ok.venue.info, userId: 9876543210, authorities: ['coow', 'cpow', 'wwow'] };
  const warned = await verifyBitgetAccount(ok.request, credentials, signal());
  assert.equal(warned.userId, '9876543210');
  assert.match(warned.warnings.join(), /提现/);
  const denied: [string, (venue: FakeBitget) => void, RegExp][] = [
    ['只读 Key', venue => { venue.info = { ...venue.info, authorities: ['coor', 'cpor'] }; }, /只读/],
    ['没有持仓权限', venue => { venue.info = { ...venue.info, authorities: ['coow'] }; }, /持仓/],
    ['密钥错误', venue => { venue.queue('/api/v2/spot/account/info', () => venue.fail('40012', 'apikey/password is incorrect')); }, /Passphrase 不正确/],
    ['IP 白名单', venue => { venue.queue('/api/v2/spot/account/info', () => venue.fail('40038', 'not in the ip white list', 403)); }, /白名单/],
    ['双向持仓', venue => { venue.settings = { ...venue.settings, posMode: 'hedge_mode' }; }, /单向持仓/],
  ];
  for (const [name, arrange, pattern] of denied) {
    const ctx = make();
    arrange(ctx.venue);
    await assert.rejects(verifyBitgetAccount(ctx.request, credentials, signal()), (error: unknown) => error instanceof BitgetAccountDenied && pattern.test(error.message), name);
  }
  const temporary: [string, (venue: FakeBitget) => void][] = [
    ['5xx', venue => { venue.queue('/api/v2/spot/account/info', () => venue.fail('50000', 'system error', 500)); }],
    ['限流', venue => { venue.queue('/api/v2/spot/account/info', () => venue.fail('429', 'Too Many Requests', 429)); }],
    ['时间戳过期', venue => { venue.queue('/api/v2/mix/account/account', () => venue.fail('40008', 'Request timestamp expired')); }],
    ['断线', venue => { venue.queue('/api/v2/spot/account/info', () => { throw new TypeError(`connect ECONNREFUSED ${SECRET}`); }); }],
    ['对时失败', venue => { venue.queue('/api/v2/public/time', () => json({}, 503)); }],
    ['用户编号缺失', venue => { venue.info = { ...venue.info, userId: '' }; }],
    ['持仓模式缺失', venue => { venue.settings = { ...venue.settings, posMode: undefined }; }],
  ];
  for (const [name, arrange] of temporary) {
    const ctx = make();
    arrange(ctx.venue);
    await assert.rejects(verifyBitgetAccount(ctx.request, credentials, signal()), (error: unknown) => error instanceof Error && !(error instanceof BitgetAccountDenied) && /^暂时无法/.test(error.message) && !error.message.includes(SECRET), name);
  }
});

const utaInfo = { userId: USER_ID, ips: '203.0.113.7', permType: 'read-and-write', permissions: ['uta_mgt', 'uta_trade'] };
const utaSettings = { uid: USER_ID, accountMode: 'unified', holdMode: 'one_way_mode', symbolConfigList: [] };
const utaContract = { category: 'USDT-FUTURES', symbol: 'ETHUSDT' };
const utaDetail = { ...utaContract, qty: '0.5', orderId: '1001', clientOid: CLIENT_OID, cumExecQty: '0.5', avgPrice: '3000.5',
  price: '3000.5', orderStatus: 'filled', side: 'buy', timeInForce: 'ioc', posSide: 'long', orderType: 'limit',
  marginMode: 'crossed', reduceOnly: 'NO', holdMode: 'one_way_mode', updatedTime: String(START) };
const utaFill = { ...utaContract, orderId: '1001', clientOid: CLIENT_OID, execId: '22', execQty: '0.5', execPrice: '3000.5', side: 'buy' };
const utaSetup = () => setup(() => key({ uta: true }));
function mockUta(venue: FakeBitget, info: Row = {}, settings: Row = {}): void {
  venue.queue('/api/v3/account/info', () => venue.ok({ ...utaInfo, ...info }));
  venue.queue('/api/v3/account/settings', () => venue.ok({ ...utaSettings, ...settings }));
}

test('Bitget 经典两处 40085 转统一账户，核对权限、IP、双 UID 和持仓模式，预检直接查 V3', async () => {
  for (const path of ['/api/v2/spot/account/info', '/api/v2/mix/account/account']) {
    const { venue, connector } = utaSetup();
    const req = createBitgetSignedGet({ fetchImpl: venue.fetch, now: () => venue.clock });
    venue.queue(path, () => venue.fail('40085', 'unified account'));
    mockUta(venue, { permType: 'read_and_write', permissions: [...utaInfo.permissions, 'withdraw'] });
    const verified = await verifyBitgetAccount(req, key(), signal());
    assert.equal(verified.userId, USER_ID);
    assert.equal(verified.uta, true);
    assert.match(verified.warnings.join(), /提现/);
    mockUta(venue);
    await connector.preflight!(binding(), send());
    assert.equal(venue.count('/api/v2/spot/account/info'), 1);
    assert.equal(connector.available!(), true);
  }
  for (const [info, settings, pattern] of [
    [{ permType: 'readonly' }, {}, /只读/], [{ permissions: ['uta_mgt'] }, {}, /uta_trade/],
    [{ permissions: ['uta_trade'] }, {}, /uta_mgt/], [{ ips: '*' }, {}, /IP/], [{}, { uid: 'other' }, /UID/],
    [{}, { accountMode: 'switching' }, /切换/], [{}, { holdMode: 'hedge_mode' }, /单向/],
    [{ userId: '123' }, { uid: '123' }, /编号不一致/], [{}, { accountLevel: 'isolated' }, /全仓/],
  ] as const) {
    const venue = new FakeBitget();
    venue.queue('/api/v2/mix/account/account', () => venue.fail('40085', 'UTA'));
    mockUta(venue, info, settings);
    await assert.rejects(verifyBitgetAccount(createBitgetSignedGet({ fetchImpl: venue.fetch, now: () => venue.clock }), key(), signal()),
      err => err instanceof BitgetAccountDenied && pattern.test(err.message));
  }
  for (const status of [429, 500]) {
    const venue = new FakeBitget();
    venue.queue('/api/v2/spot/account/info', () => venue.fail('40085', SECRET, status));
    await assert.rejects(verifyBitgetAccount(createBitgetSignedGet({ fetchImpl: venue.fetch, now: () => venue.clock }), key(), signal()), /暂时无法/);
    assert.equal(venue.count('/api/v3/account/info'), 0);
  }
  const classic = setup();
  classic.venue.queue('/api/v2/spot/account/info', () => classic.venue.fail('40085', 'upgraded'));
  await assert.rejects(classic.connector.preflight!(binding(), send()), /重新核实/);
  assert.equal(classic.venue.count('/api/v3/account/info'), 0);
  assert.equal(classic.connector.available!(), false);
});

const utaPositionPath = '/api/v3/position/current-position';
const utaAssetPath = '/api/v3/account/assets';
const utaPlansPath = '/api/v3/trade/unfilled-strategy-orders';
const flatAssets = {
  usdtEquity: '104.99', assets: [{ coin: 'USDT', equity: '104.99' }],
  positionValue: '0.00000000', imr: '0', mmr: '0', unrealisedPnl: '0', usdtUnrealisedPnl: '0',
};

test('Bitget UTA 原生全账户仅对两种空结构补读同户资产，标准空列表不补读', async () => {
  const { venue, connector } = utaSetup();
  venue.skew = 40_000;
  for (const data of [{}, { list: null }, { list: [] }]) {
    const start = venue.clock;
    venue.queue(utaPositionPath, () => venue.ok(data));
    if (!Array.isArray(data.list)) {
      venue.queue(utaAssetPath, () => { venue.clock += 50; return venue.ok({ ...flatAssets, imr: '0E-8' }); });
    }
    const snapshot = await connector.nativePositions!(binding(), send());
    assert.deepEqual(snapshot.positions, []);
    assert.equal(snapshot.receivedAt, start);
  }
  assert.deepEqual(venue.calls.filter(c => c.path.startsWith('/api/v3/')).map(c => c.path),
    [utaPositionPath, utaAssetPath, utaPositionPath, utaAssetPath, utaPositionPath]);
  assert.ok(venue.calls.every(c => c.method === 'GET'));
});

test('Bitget UTA 空仓复核拒绝缺证、微小非零、矛盾、过期和限频，不能放过未知持仓结构', async () => {
  const { venue, connector } = utaSetup();
  const positions = () => connector.nativePositions!(binding(), send());
  for (const data of [null, [], { list: {} }, { list: '' }, { list: null, cursor: 'next' }, { positions: [] }, { list: [null] }, { list: Array(2001) }]) {
    venue.queue(utaPositionPath, () => venue.ok(data));
    await assert.rejects(positions(), kind('read-failed'));
  }
  assert.equal(venue.count(utaAssetPath), 0);
  for (const changes of [
    { positionValue: undefined }, { positionValue: null }, { positionValue: '' }, { positionValue: 0 },
    { positionValue: '0.00000000000000000001' }, { positionValue: '0.0001' }, { imr: '1' }, { mmr: '0.01' },
    { imr: null }, { mmr: undefined }, { unrealisedPnl: '-1' }, { usdtUnrealisedPnl: '0.01' },
    { btcUnrealizedPnl: '1E-12' }, { positionMgnRatio: '0.01' },
  ]) {
    venue.queue(utaPositionPath, () => venue.ok({}));
    venue.queue(utaAssetPath, () => venue.ok({ ...flatAssets, ...changes }));
    await assert.rejects(positions(), kind('read-failed'));
  }
  for (const requestTime of [null, START - 1, START - 60_000, START + 60_000]) {
    venue.queue(utaPositionPath, () => venue.ok({ list: null }));
    venue.queue(utaAssetPath, () => json({ code: '00000', data: flatAssets, requestTime }));
    await assert.rejects(positions(), kind('read-failed'));
  }
  venue.queue(utaPositionPath, () => venue.ok({}));
  venue.queue(utaAssetPath, () => venue.fail('429', 'rate limit', 429));
  await assert.rejects(positions(), kind('read-failed', /429/));
  const count = venue.count(utaAssetPath);
  venue.queue(utaPositionPath, () => venue.fail('25620', 'permission denied'));
  await assert.rejects(positions(), kind('read-failed', /25620/));
  assert.equal(venue.count(utaAssetPath), count);
  assert.equal(connector.available!(), false);
});

test('Bitget UTA 空仓补读前后换绑都拒绝采信，不向已换绑账户发补查', async () => {
  for (const changeBefore of [true, false]) {
    let version = 1;
    const { venue, connector } = setup(() => key({ uta: true, credentialVersion: version }));
    venue.queue(utaPositionPath, () => { if (changeBefore) version++; return venue.ok({}); });
    venue.queue(utaAssetPath, () => { version++; return venue.ok(flatAssets); });
    await assert.rejects(connector.nativePositions!(binding(), send()), kind('read-failed', /更换/));
    assert.equal(venue.count(utaAssetPath), changeBefore ? 0 : 1);
  }
});

test('Bitget UTA 空仓复核拒绝两份同时过期的回报，也不能在校时误差内覆盖较新的实仓', async () => {
  for (const roundTrip of [0, 200]) {
    const { venue, connector } = utaSetup();
    // 模拟对称延迟，使交易所时钟位于校时区间中心。
    venue.queue('/api/v2/public/time', () => {
      venue.clock += roundTrip;
      return venue.ok({ serverTime: String(venue.clock - roundTrip / 2) });
    });
    venue.queue(utaPositionPath, () => venue.ok({ list: [{ ...utaContract, marginCoin: 'USDT', holdMode: 'one_way_mode',
      marginMode: 'crossed', posSide: 'short', total: '0.2', markPrice: '3020' }] }));
    const positions = () => connector.nativePositions!(binding(), send());
    assert.equal((await positions()).positions.length, 1);
    const seenAt = venue.clock;
    venue.clock += roundTrip ? 10 : 500;
    const at = (data: Row, requestTime: number) => json({ code: '00000', data, requestTime });
    venue.queue(utaPositionPath, () => at({}, seenAt - (roundTrip ? 20 : 1500)));
    venue.queue(utaAssetPath, () => at(flatAssets, seenAt - (roundTrip ? 10 : 500)));
    await assert.rejects(positions(), kind('read-failed', /时间|早于/));
    assert.equal(venue.count(utaAssetPath), roundTrip ? 1 : 0);
    venue.clock += 15_000;
    venue.queue(utaPositionPath, () => venue.ok({ list: null }));
    venue.replies.delete(utaAssetPath);
    venue.queue(utaAssetPath, () => venue.ok(flatAssets));
    assert.deepEqual((await positions()).positions, []);
  }
});

test('Bitget UTA 跨批超过两千个合约，折叠的旧合约仍能否决同毫秒空仓', async () => {
  const { venue, connector } = utaSetup();
  const positions = () => connector.nativePositions!(binding(), send());
  const position = { ...utaContract, marginCoin: 'USDT', holdMode: 'one_way_mode',
    marginMode: 'crossed', posSide: 'short', total: '0.2', markPrice: '3020' };
  venue.queue(utaPositionPath, () => venue.ok({ list: [position] }));
  assert.equal((await positions()).positions.length, 1);
  const list = Array.from({ length: 2000 }, (_, i) => ({ ...position, symbol: 'TEST' + i + 'USDT' }));
  venue.queue(utaPositionPath, () => venue.ok({ list }));
  await assert.rejects(positions(), kind('read-failed', /空仓回报时间/));
  venue.clock += 100;
  venue.queue(utaPositionPath, () => venue.ok({ list }));
  assert.equal((await positions()).positions.length, 2000);
  venue.clock += 100;
  venue.queue(utaPositionPath, () => venue.ok({ list: [] }));
  assert.deepEqual((await positions()).positions, []);
});

test('Bitget UTA 显式空列表须晚于同户实仓，时间不明拒绝，更新后无需补查资产', async () => {
  const { venue, connector } = utaSetup();
  const positions = () => connector.nativePositions!(binding(), send());
  venue.queue(utaPositionPath, () => venue.ok({ list: [{ ...utaContract, marginCoin: 'USDT', holdMode: 'one_way_mode',
    marginMode: 'crossed', posSide: 'short', total: '0.2', markPrice: '3020' }] }));
  assert.equal((await positions()).positions.length, 1);
  for (const requestTime of [venue.clock, null, venue.clock + 86_400_000]) {
    venue.queue(utaPositionPath, () => json({ code: '00000', requestTime, data: { list: [] } }));
    await assert.rejects(positions(), kind('read-failed', /时间/));
  }
  venue.clock += 100;
  venue.queue(utaPositionPath, () => venue.ok({ list: [] }));
  assert.deepEqual((await positions()).positions, []);
  assert.equal(venue.count(utaAssetPath), 0);
});

test('Bitget UTA 空仓复核须晚于已见实仓，异常时间重新校时后有界恢复', async () => {
  for (const ahead of [50, 86_400_000, null]) {
    const { venue, connector } = utaSetup();
    const positions = () => connector.nativePositions!(binding(), send());
    venue.queue(utaPositionPath, () => json({ code: '00000', requestTime: ahead === null ? null : START + ahead, data: { list: [
      { ...utaContract, marginCoin: 'USDT', holdMode: 'one_way_mode', marginMode: 'crossed', posSide: 'short', total: '0.2', markPrice: '3020' },
    ] } }));
    assert.equal((await positions()).positions.length, 1);
    const empty = () => {
      venue.queue(utaPositionPath, () => venue.ok({}));
      venue.queue(utaAssetPath, () => venue.ok(flatAssets));
      return positions();
    };
    venue.clock = START + 10;
    await assert.rejects(empty(), kind('read-failed', /时间/));
    assert.equal(venue.count('/api/v2/public/time'), 2);
    venue.clock = START + (ahead === 50 ? 51 : 31_000);
    assert.deepEqual((await empty()).positions, []);
  }
});

test('Bitget UTA 实仓请求中墙钟跳变，按单调经过时间隔离，等待资产不能提前解除', async () => {
  for (const jump of [-60_000, 60_000]) {
    const venue = new FakeBitget();
    let elapsed = 0;
    const connector = createBitgetConnector({ credentials: () => key({ uta: true }), fetchImpl: venue.fetch,
      now: () => venue.clock, monotonic: () => elapsed });
    const positions = () => connector.nativePositions!(binding(), send());
    const advance = (ms: number) => { elapsed += ms; venue.clock += ms; };
    venue.queue(utaPositionPath, () => {
      venue.clock += jump;
      venue.skew = -jump;
      return json({ code: '00000', requestTime: START + 50, data: { list: [
        { ...utaContract, marginCoin: 'USDT', holdMode: 'one_way_mode', marginMode: 'crossed', posSide: 'short', total: '0.2', markPrice: '3020' },
      ] } });
    });
    assert.equal((await positions()).positions.length, 1);
    const empty = (delay: number) => {
      venue.queue(utaPositionPath, () => venue.ok({}));
      venue.queue(utaAssetPath, () => { advance(delay); return venue.ok(flatAssets); });
      return positions();
    };
    advance(10);
    await assert.rejects(empty(0), kind('read-failed', /时间/));
    assert.equal(venue.count('/api/v2/public/time'), 2);
    advance(29_989);
    await assert.rejects(empty(2), kind('read-failed', /时间/));
    assert.equal(elapsed, 30_001);
    assert.deepEqual((await empty(0)).positions, []);
  }
});

function queueUtaAccount(venue: FakeBitget, positions: unknown, assets?: unknown, plans: unknown[] = []) {
  venue.queue('/api/v3/account/settings', () => venue.ok(utaSettings));
  venue.queue('/api/v3/trade/unfilled-orders', () => venue.ok({ list: [] }));
  venue.queue(utaPlansPath, () => venue.ok(plans));
  venue.queue(utaPositionPath, () => venue.ok(positions));
  if (assets !== undefined) venue.queue(utaAssetPath, () => venue.ok(assets));
}

test('Bitget UTA 执行与指定标的核仓只接受后读资产明确核零，不能跳过策略挂单或按坏包放行', async () => {
  const { venue, connector } = utaSetup();
  const read = () => connector.account(binding(), ['ETHUSDT'], send());
  const started = venue.clock;
  venue.step = 2;
  queueUtaAccount(venue, {}, flatAssets, [{ ...utaContract, orderId: '123' }]);
  const snap = await read();
  assert.deepEqual(snap.positions, []);
  assert.deepEqual(snap.openOrders, [{ symbol: 'ETHUSDT', remoteId: 'plan-123', clientOrderId: null }]);
  assert.equal(snap.receivedAt, started);
  assert.deepEqual(venue.calls.filter(c => c.path.startsWith('/api/v3/')).map(c => c.path),
    ['/api/v3/account/settings', '/api/v3/trade/unfilled-orders', utaPlansPath, utaPositionPath, utaAssetPath]);
  for (const [path, query] of [[utaPositionPath, 'category=USDT-FUTURES'], [utaAssetPath, '']] as const) {
    const call = venue.last(path), timestamp = call.headers['ACCESS-TIMESTAMP']!;
    assert.equal(call.method, 'GET');
    assert.equal(call.query.toString(), query);
    assert.equal(call.rawBody, '');
    assert.ok(Number(timestamp) >= started && Number(timestamp) <= venue.clock);
    assert.equal(call.headers['ACCESS-SIGN'], bitgetSign(SECRET, timestamp, 'GET', path, query, ''));
  }
  venue.queue(utaPositionPath, () => venue.ok({ list: null }));
  venue.queue(utaAssetPath, () => venue.ok(flatAssets));
  assert.deepEqual((await connector.nativePositions!(binding(), { ...send(), symbols: ['ETHUSDT'] })).positions, []);
  for (const changes of [{ positionValue: '1E-12' }, { mmr: '0.01' }, { imr: null }, { unrealisedPnl: '1' }]) {
    queueUtaAccount(venue, { list: null }, { ...flatAssets, ...changes });
    await assert.rejects(read(), kind('read-failed', /空仓复核|无法确认空仓/));
  }
  const calls = venue.count(utaAssetPath);
  for (const data of [{ list: null, cursor: 'next' }, { list: [], cursor: 'next' }, { list: {} }, { positions: [] }, null, []]) {
    queueUtaAccount(venue, data);
    await assert.rejects(read(), kind('read-failed'));
  }
  queueUtaAccount(venue, { list: [] });
  assert.deepEqual((await read()).positions, []);
  assert.equal(venue.count(utaAssetPath), calls);
  assert.ok(venue.calls.every(c => c.method === 'GET'));
  const classic = setup();
  classic.venue.queue('/api/v2/mix/position/all-position', () => classic.venue.ok(null));
  await assert.rejects(classic.connector.nativePositions!(binding(), send()), kind('read-failed', /持仓列表/));
});

test('Bitget UTA 分时开仓预览复核无仓，策略单或非零保证金拦截且两腿零发单', async () => {
  const { createExecutor } = await import('../src/executor.ts');
  const { createNativeRules } = await import('../src/native-spread/rules.ts');
  const { openStore } = await import('../src/store.ts');
  const { createBybitConnector } = await import('../src/live/bybit.ts');
  const by = await import('./live-fake-bybit.ts');
  const { venue, connector } = utaSetup();
  const peer = new by.FakeBybit(), symbol = 'MAGMAUSDT', now = () => venue.clock;
  peer.instruments = [by.instrumentRow({ symbol, symbolType: '', isPreListing: false, deliveryTime: '0' })];
  const bybit = createBybitConnector({ nativeSpreads: true, fetchImpl: peer.fetch, now, credentials: () => ({ apiKey: by.KEY, apiSecret: by.SECRET }) });
  venue.contracts.push(contractRow({ symbol, baseCoin: 'MAGMA', pricePlace: '2', volumePlace: '0', sizeMultiplier: '1', minTradeNum: '1' }));
  venue.books[symbol] = { bids: [['68.49', '100']], asks: [['68.50', '100']] };
  const dir = mkdtempSync(join(tmpdir(), 'bitget-native-preview-'));
  const store = openStore(join(dir, 'executor.sqlite'));
  const ex = createExecutor({ store, environment: 'mainnet', nativeRules: createNativeRules, connectors: [connector, bybit], now });
  const session = 'test-session-0001';
  const preview = () => ex.nativePreview({
    symbol, longVenue: 'bitget', shortVenue: 'bybit', action: 'open', slippageBps: 10, quantity: '0',
    automation: { timed: { totalQuantity: '4', maxQuantity: '2', intervalSec: 5, spreadPercent: '1', maxLegUsdt: '300' } },
  }, session);
  try {
    assert.equal(ex.acquire(), true);
    ex.registerAccount(binding());
    ex.registerAccount(by.binding());
    queueUtaAccount(venue, {}, flatAssets);
    const plan = await preview();
    assert.equal(plan.legs[0]!.venue, 'bitget');
    queueUtaAccount(venue, { list: null }, flatAssets, [{ ...utaContract, symbol, orderId: '42' }]);
    await assert.rejects(preview(), { code: 'external_orders' });
    queueUtaAccount(venue, {}, { ...flatAssets, imr: '0.000001' });
    await assert.rejects(preview(), { code: 'venue_read_failed', message: /imr/ });
    queueUtaAccount(venue, { list: null }, flatAssets);
    const valid = await preview();
    ex.startNative({ previewId: valid.id, requestId: crypto.randomUUID(), confirmLive: true }, session);
    queueUtaAccount(venue, {}, { ...flatAssets, mmr: '0.001' });
    await ex.tickNative();
    assert.equal(venue.count(utaAssetPath), 5);
    assert.equal(ex.nativeState().jobs.length, 0);
    assert.ok([...venue.calls, ...peer.calls].every(call => call.method === 'GET'));
  } finally {
    ex.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Bitget UTA 执行核仓不以跨入口迟到的空仓覆盖新实仓，拒绝失效绑定和取消', async () => {
  const { venue, connector } = utaSetup();
  const held = { list: [{ ...utaContract, marginCoin: 'USDT', holdMode: 'one_way_mode', marginMode: 'crossed', posSide: 'short', total: '2' }] };
  queueUtaAccount(venue, held);
  const account = () => connector.account(binding(), ['BTCUSDT'], send());
  assert.deepEqual((await account()).positions, []);
  venue.queue(utaPositionPath, () => venue.ok({}));
  venue.queue(utaAssetPath, () => venue.ok(flatAssets));
  await assert.rejects(connector.nativePositions!(binding(), send()), kind('read-failed', /未晚于/));
  venue.clock += 100;
  queueUtaAccount(venue, {});
  venue.queue(utaAssetPath, async () => {
    venue.clock += 1;
    venue.queue(utaPositionPath, () => venue.ok(held));
    await connector.nativePositions!(binding(), send());
    return venue.ok(flatAssets);
  });
  await assert.rejects(account(), kind('read-failed', /未晚于/));
  const controller = new AbortController();
  venue.clock += 100;
  queueUtaAccount(venue, {});
  venue.queue(utaAssetPath, () => { controller.abort(); return venue.ok(flatAssets); });
  await assert.rejects(connector.account(binding(), ['ETHUSDT'], { signal: controller.signal }), kind('read-failed'));
  let version = 1;
  const changed = setup(() => key({ uta: true, credentialVersion: version }));
  queueUtaAccount(changed.venue, {});
  changed.venue.queue(utaAssetPath, () => { version++; return changed.venue.ok(flatAssets); });
  await assert.rejects(changed.connector.account(binding(), ['ETHUSDT'], send()), kind('read-failed', /更换/));
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

test('Bitget UTA 等待合约目录期间收到较新实仓，先前已核零的结果不能交付', async () => {
  const { venue, connector } = utaSetup();
  const catalog = deferred<Response>(), checked = deferred<void>();
  venue.queue('/api/v2/mix/market/contracts', () => catalog.promise);
  venue.queue(utaPositionPath, () => venue.ok({}));
  venue.queue(utaAssetPath, () => { checked.resolve(); return venue.ok(flatAssets); });
  const old = connector.nativePositions!(binding(), send());
  await checked.promise;
  await new Promise(resolve => setImmediate(resolve));
  venue.clock += 10;
  queueUtaAccount(venue, { list: [{ ...utaContract, marginCoin: 'USDT', holdMode: 'one_way_mode',
    marginMode: 'crossed', posSide: 'short', total: '2' }] });
  const newer = await connector.account(binding(), ['ETHUSDT'], send());
  assert.equal(newer.positions.length, 1);
  catalog.resolve(venue.ok(venue.contracts));
  await assert.rejects(old, kind('read-failed', /未晚于/));
  venue.clock += 10;
  queueUtaAccount(venue, { list: [{ ...utaContract, marginCoin: 'USDT', holdMode: 'one_way_mode',
    marginMode: 'crossed', posSide: 'short', total: '2' }, null] });
  await assert.rejects(connector.account(binding(), ['ETHUSDT'], send()), kind('read-failed'));
  venue.queue(utaPositionPath, () => venue.ok({}));
  venue.queue(utaAssetPath, () => venue.ok(flatAssets));
  await assert.rejects(connector.nativePositions!(binding(), send()), kind('read-failed', /未晚于/));
});

test('Bitget UTA 旧绑定的迟到实仓不能替换新绑定记录，失效后不再签发持仓请求', async () => {
  let version = 1;
  const { venue, connector } = setup(() => key({ uta: true, credentialVersion: version }));
  const held = { list: [{ ...utaContract, marginCoin: 'USDT', holdMode: 'one_way_mode',
    marginMode: 'crossed', posSide: 'short', total: '2' }] };
  const waiting = deferred<void>(), response = deferred<Response>();
  venue.queue(utaPositionPath, () => { waiting.resolve(); return response.promise; });
  const old = connector.nativePositions!(binding(), send());
  await waiting.promise;
  const fresh = binding({ credentialVersion: ++version });
  queueUtaAccount(venue, held);
  await connector.account(fresh, ['ETHUSDT'], send());
  response.resolve(venue.ok(held));
  await assert.rejects(old, kind('read-failed', /已更换/));
  venue.queue(utaPositionPath, () => venue.ok({}));
  venue.queue(utaAssetPath, () => venue.ok(flatAssets));
  await assert.rejects(connector.nativePositions!(fresh, send()), kind('read-failed', /未晚于/));
  const before = venue.count(utaPositionPath);
  venue.clock += 100;
  queueUtaAccount(venue, {});
  venue.replies.set(utaPlansPath, [() => { version++; return venue.ok([]); }]);
  await assert.rejects(connector.account(fresh, ['ETHUSDT'], send()), kind('read-failed', /已更换/));
  assert.equal(venue.count(utaPositionPath), before);
});

test('Bitget UTA 原生持仓异常保留实仓与时间，复核空仓后总览清除异常并保留权益', async () => {
  const { createNativePortfolio } = await import('../src/dual-leg/native-portfolio.ts');
  const { collectGlobalRiskOverview } = await import('../src/service/global-risk.ts');
  const { venue, connector } = utaSetup();
  const now = () => venue.clock;
  const portfolio = createNativePortfolio({ connectors: [connector], accounts: () => [binding()], now });
  const overview = () => collectGlobalRiskOverview({ now, nativeState: () => ({ portfolio: portfolio.view([], ['bitget']) }) });
  try {
    venue.queue(utaAssetPath, () => venue.ok({ ...flatAssets, positionValue: '604' }));
    venue.queue(utaPositionPath, () => venue.ok({ list: [{ ...utaContract, marginCoin: 'USDT', holdMode: 'one_way_mode',
      marginMode: 'crossed', posSide: 'short', total: '0.2', markPrice: '3020' }] }));
    await portfolio.refresh();
    const original = portfolio.accountsSnapshot().accounts[0]!.positions;
    assert.equal(original.data?.[0]?.quantity, '0.2');
    assert.equal(venue.count(utaAssetPath), 1);
    venue.clock += 500;
    venue.queue(utaAssetPath, () => venue.ok(flatAssets));
    venue.queue(utaPositionPath, () => json({ code: '00000', data: {}, requestTime: venue.clock - 2000 }));
    venue.queue(utaAssetPath, () => json({ code: '00000', data: flatAssets, requestTime: venue.clock - 1000 }));
    await portfolio.refresh();
    const stale = portfolio.accountsSnapshot().accounts[0]!.positions;
    assert.match(stale.error ?? '', /时间/);
    assert.equal(stale.receivedAt, original.receivedAt);
    assert.deepEqual(stale.data, original.data);
    assert.equal(venue.count(utaAssetPath), 2, '持仓回报本身已过期，无需补读资产');
    venue.replies.delete(utaAssetPath);
    venue.clock += 15_000;
    venue.queue(utaAssetPath, () => venue.ok(flatAssets));
    venue.queue(utaPositionPath, () => venue.ok({ list: null }));
    venue.queue(utaAssetPath, () => venue.ok({ ...flatAssets, positionValue: '604' }));
    await portfolio.refresh();
    const failed = portfolio.accountsSnapshot().accounts[0]!.positions;
    assert.deepEqual(failed.data, original.data);
    assert.equal(failed.receivedAt, original.receivedAt);
    assert.ok(failed.error);
    assert.equal((await overview()).risk.dataQuality.partial, true);
    venue.clock += 15_000;
    venue.queue(utaAssetPath, () => venue.ok(flatAssets));
    venue.queue(utaPositionPath, () => venue.ok({}));
    venue.queue(utaAssetPath, () => venue.ok(flatAssets));
    await portfolio.refresh();
    assert.deepEqual(portfolio.accountsSnapshot().accounts[0]!.positions.data, []);
    const result = await overview();
    assert.equal(result.risk.dataQuality.partial, false);
    assert.equal(result.strategies.find(s => s.key === 'native-spread')?.state, 'idle');
    const margin = result.risk.venueMargins.find(m => m.venue === 'bitget')!;
    assert.deepEqual([margin.level, margin.error, margin.equityUsd, margin.marginUsagePct], ['normal', null, 104.99, null]);
  } finally { portfolio.close(); }
});

test('Bitget UTA 原生套利 MAGMAUSDT 空策略单数组仍显示实仓，异常回包不报空仓', async () => {
  const { venue, connector } = utaSetup();
  const symbol = 'MAGMAUSDT', now = () => venue.clock;
  venue.contracts.push(contractRow({ symbol, baseCoin: 'MAGMA', pricePlace: '4', volumePlace: '0', sizeMultiplier: '1', minTradeNum: '1' }));
  venue.books[symbol] = { bids: [['6.0704', '100']], asks: [['6.0769', '100']] };
  const market = createBitgetMarket({ fetchImpl: venue.fetch, now });
  const details = createNativeSpreadDetails({
    connectors: [connector], accounts: () => [binding()], now, fetchImpl: venue.fetch,
    variationalFetch: async () => { throw new Error('不应请求 Variational'); }, variationalSession: { tradingCredentials: () => null },
    venueMarkets: { bitget: { book: market.book, contract: async () => ({
      markPrice: '6.0578', indexPrice: null, fundingRate: '0.000338', fundingIntervalHours: 4, nextFundingAt: null,
    }) } },
  });
  const read = async (plans: unknown) => {
    venue.queue('/api/v3/account/settings', () => venue.ok(utaSettings));
    venue.queue('/api/v3/trade/unfilled-orders', () => venue.ok({ list: [] }));
    venue.queue(utaPlansPath, () => venue.ok(plans));
    return (await details({ symbol, longVenue: 'bitget', shortVenue: 'gate' })).long;
  };
  venue.queue(utaPositionPath, () => venue.ok({ list: [{ ...utaContract, symbol, total: '7', posSide: 'long',
    holdMode: 'one_way_mode', marginMode: 'crossed', marginCoin: 'USDT' }] }));
  const leg = await read([]);
  assert.equal(leg.positionStatus, 'ok', leg.warnings.join());
  assert.deepEqual(leg.position, { side: 'long', quantity: '7' });
  assert.deepEqual([leg.bid, leg.ask], ['6.0704', '6.0769']);
  const first = venue.last(utaPlansPath);
  assert.equal(first.query.toString(), 'category=USDT-FUTURES');
  assert.equal(first.headers['ACCESS-SIGN'], bitgetSign(SECRET, first.headers['ACCESS-TIMESTAMP']!, 'GET', first.path, first.query.toString(), ''));
  venue.clock += 6_000;
  const failed = await read(null);
  assert.equal(failed.positionStatus, 'error');
  assert.match(failed.warnings.join(), /持仓读取失败/);
  assert.equal(venue.count(utaPositionPath), 1);
  assert.ok(venue.calls.every(call => call.method === 'GET'));
});

test('Bitget UTA 仅策略首查接受数组，读取完整列表并拒绝坏行、重复单与分页混型', async () => {
  const { venue, connector } = utaSetup();
  const noOrders = { list: [] };
  const account = (orders: unknown, ...strategyReplies: unknown[]) => {
    venue.queue('/api/v3/account/settings', () => venue.ok(utaSettings));
    venue.queue('/api/v3/trade/unfilled-orders', () => venue.ok(orders));
    for (const data of strategyReplies) venue.queue(utaPlansPath, () => venue.ok(data));
    return connector.account(binding(), ['ETHUSDT'], send());
  };
  const plan = { ...utaContract, orderId: '3001', qty: '1', side: 'sell', status: 'pending' };
  const others = Array.from({ length: 100 }, (_, i) => ({ ...plan, symbol: 'BTCUSDT', orderId: String(4000 + i) }));
  venue.queue(utaPositionPath, () => venue.ok({ list: [] }));
  assert.deepEqual((await account(noOrders, [...others, plan])).openOrders, [{ symbol: 'ETHUSDT', remoteId: 'plan-3001', clientOrderId: null }]);
  assert.equal(venue.count(utaPlansPath), 1);
  for (const bad of [{}, { list: null }, [null], [{ ...plan, category: 'SPOT' }], [{ ...plan, symbol: '' }],
    [{ ...plan, orderId: '' }], [plan, plan]]) {
    await assert.rejects(account(noOrders, bad), kind('read-failed'));
  }
  await assert.rejects(account(noOrders, Array(2_001).fill(plan)), kind('read-failed', /不是有效列表/));
  await assert.rejects(account(noOrders, { list: [plan], cursor: 'next' }, []), kind('read-failed', /分页不是对象/));
  assert.equal(venue.last(utaPlansPath).query.get('cursor'), 'next');
  const planCalls = venue.count(utaPlansPath);
  await assert.rejects(account([]), kind('read-failed', /分页不是对象/));
  assert.equal(venue.count(utaPlansPath), planCalls);
  assert.equal(venue.count(utaPositionPath), 1);
});

test('Bitget UTA 全仓快照含策略挂单、分页挂单、持仓与 USDT 资产，逐仓、缺页与持仓错配不放行', async () => {
  const { venue, connector } = utaSetup();
  const pending = { ...utaDetail, orderStatus: 'new', cumExecQty: '0' };
  const position = { ...utaContract, marginCoin: 'USDT', holdMode: 'one_way_mode', marginMode: 'crossed', posSide: 'short',
    total: '0.2', markPrice: '3020', avgPrice: '3000', unrealisedPnl: '-4', updatedTime: String(START) };
  const settings = (overrides: Row = {}) => venue.queue('/api/v3/account/settings', () => venue.ok({ ...utaSettings, ...overrides }));
  const orders = (data: unknown) => venue.queue('/api/v3/trade/unfilled-orders', () => venue.ok(data));
  const other = '龙虾USDT';
  settings({ symbolConfigList: [{ category: 'USDT-FUTURES', symbol: other, marginMode: 'isolated' }] });
  orders({ list: [pending, { ...pending, symbol: other, orderId: '1002' }], cursor: 'next' });
  orders({ list: [] });
  const plans = (data: unknown) => venue.queue(utaPlansPath, () => venue.ok(data));
  plans({ list: [{ ...utaContract, orderId: '2001' }, { ...utaContract, symbol: other, orderId: '2002' }], cursor: 'p-next' });
  plans({ list: [{ ...utaContract, orderId: '2003' }] });
  const positions = (row: Row) => venue.queue('/api/v3/position/current-position', () => venue.ok({ list: [row] }));
  venue.queue('/api/v3/position/current-position', () => venue.ok({ list: [position, { ...position, symbol: other }] }));
  const snap = await connector.account(binding(), ['ETHUSDT'], send());
  const page = venue.last('/api/v3/trade/unfilled-orders');
  assert.equal(page.query.toString(), 'category=USDT-FUTURES&cursor=next&limit=100');
  assert.equal(page.headers['ACCESS-SIGN'], bitgetSign(SECRET, page.headers['ACCESS-TIMESTAMP']!, 'GET', page.path, page.query.toString(), ''));
  const planPage = venue.last(utaPlansPath);
  assert.equal(planPage.query.toString(), 'category=USDT-FUTURES&cursor=p-next&limit=100');
  assert.equal(planPage.headers['ACCESS-SIGN'], bitgetSign(SECRET, planPage.headers['ACCESS-TIMESTAMP']!, 'GET', planPage.path, planPage.query.toString(), ''));
  assert.deepEqual(snap.positions, [{ symbol: 'ETHUSDT', side: 'short', quantity: '0.2' }]);
  assert.deepEqual(snap.openOrders.map(o => [o.remoteId, o.clientOrderId]), [['1001', CLIENT_ID], ['plan-2001', null], ['plan-2003', null]]);
  // 同一毫秒少了另一合约，不能据此推断它已平仓。下一次回报晚于上次实仓才可采信。
  positions(position);
  await assert.rejects(connector.nativePositions!(binding(), send()), kind('read-failed', /空仓回报时间/));
  venue.clock += 10;
  positions(position);
  const native = await connector.nativePositions!(binding(), send());
  assert.equal(native.positions[0]!.entryPrice, '3000');
  assert.equal(native.positions[0]!.unrealizedPnl, '-4');
  positions({ ...position, holdMode: 'hedge_mode' });
  await assert.rejects(connector.nativePositions!(binding(), send()), kind('read-failed'));
  venue.queue('/api/v3/account/assets', () => venue.ok({ usdtEquity: '300', usdtUnrealisedPnl: '-4', imr: '55', mmr: '23',
    assets: [{ coin: 'USDT', balance: '98', available: '80', equity: '94' }] }));
  const balance = await connector.accountBalance!(binding(), send());
  assert.deepEqual([balance.equity, balance.usdt?.equity, balance.available, balance.usdt?.available, balance.initialMargin], ['300', '94', null, '80', null]);
  venue.queue('/api/v3/account/assets', () => venue.ok({ usdtEquity: '100', assets: [{ coin: 'BTC' }] }));
  assert.deepEqual((await connector.accountBalance!(binding(), send())).usdt, { equity: null, walletBalance: null, available: null, unrealizedPnl: null });
  settings({ symbolConfigList: [{ ...utaContract, marginMode: 'isolated' }] });
  await assert.rejects(connector.account(binding(), ['ETHUSDT'], send()), kind('read-failed', /逐仓/));
  settings();
  orders({ list: Array(100).fill(pending) });
  await assert.rejects(connector.account(binding(), ['ETHUSDT'], send()), kind('read-failed', /游标/));
  // 兼容分页对象时，满页缺游标、重复游标均报 read-failed（L093）。
  settings();
  orders({ list: [] });
  plans({ list: Array.from({ length: 100 }, (_, i) => ({ ...utaContract, orderId: String(3000 + i) })) });
  await assert.rejects(connector.account(binding(), ['ETHUSDT'], send()), kind('read-failed', /游标/));
  settings();
  orders({ list: [] });
  plans({ list: [{ ...utaContract, orderId: '3100' }], cursor: 'dup-p' });
  plans({ list: [{ ...utaContract, orderId: '3101' }], cursor: 'dup-p' });
  await assert.rejects(connector.account(binding(), ['ETHUSDT'], send()), kind('read-failed', /重复/));
});

test('Bitget 经典与 UTA 只挂单不降级，核对限价、有效期及撤余期间的追加成交', async () => {
  const maker = order({ timeInForce: 'gtx' });
  const classic = setup();
  assert.equal(classic.connector.capabilities.postOnly, true);
  classic.venue.addOrder('1001', { force: 'post_only', state: 'live', priceAvg: '0', baseVolume: '0' });
  assert.equal((await classic.connector.place(binding(), maker, send())).status, 'new');
  assert.equal(classic.venue.last('/api/v2/mix/order/place-order').body!.force, 'post_only');
  await assert.rejects(classic.connector.query(binding(), order(), send()), kind('read-failed', /IOC/));
  const { venue, connector } = utaSetup();
  const detail = '/api/v3/trade/order-info', fills = '/api/v3/trade/fills', post = '/api/v3/trade/place-order';
  const ack = { orderId: '1001', clientOid: CLIENT_OID }, lookup = { ...send(), remoteId: '1001' };
  venue.queue(post, () => venue.ok(ack));
  assert.equal((await connector.place(binding(), maker, { ...send(), ackOnly: true })).status, 'acknowledged');
  assert.deepEqual([venue.last(post).body!.orderType, venue.last(post).body!.price, venue.last(post).body!.timeInForce],
    ['limit', '3000.5', 'post_only']);
  for (const value of [utaDetail, { ...utaDetail, timeInForce: 'post_only', price: '3000.4' }]) {
    venue.queue(detail, () => venue.ok(value));
    await assert.rejects(connector.query(binding(), maker, lookup), kind('read-failed'));
  }
  const placed = { ...utaDetail, timeInForce: 'post_only' };
  venue.queue(detail, () => venue.ok({ ...placed, orderStatus: 'new', cumExecQty: '0', avgPrice: '0' }));
  venue.queue(fills, () => venue.ok({}));
  assert.equal((await connector.query(binding(), maker, lookup))?.status, 'new');
  venue.queue(detail, () => venue.ok({ ...placed, orderStatus: 'partially_filled', cumExecQty: '0.2' }));
  venue.queue(fills, () => venue.ok({ list: [{ ...utaFill, execQty: '0.2' }], cursor: '22' }));
  venue.queue(fills, () => venue.ok({ list: null }));
  assert.equal((await connector.query(binding(), maker, lookup))?.filledQuantity, '0.2');
  venue.queue('/api/v3/trade/cancel-order', () => venue.ok(ack));
  venue.queue(detail, () => venue.ok({ ...placed, orderStatus: 'cancelled', cumExecQty: '0.3' }));
  venue.queue(fills, () => venue.ok({ list: [{ ...utaFill, execQty: '0.2' }, { ...utaFill, execId: '23', execQty: '0.1' }] }));
  const canceled = await connector.cancel(binding(), maker, lookup);
  assert.deepEqual([canceled.status, canceled.filledQuantity, venue.count(post)], ['canceled', '0.3', 1]);
  await assert.rejects(connector.place(binding(), order({ type: 'market', timeInForce: 'gtx', limitPrice: null }), send()), kind('not-sent'));
});

test('Bitget UTA 单向平多平空按原号核对两种方向回显，零撤、部分撤和市价全成都只记实际成交', async () => {
  for (const side of ['sell', 'buy'] as const) {
    const positionSide = side === 'sell' ? 'long' : 'short', echo = side === 'sell' ? 'short' : 'long';
    const { venue, connector } = utaSetup();
    const maker = order({ side, positionSide, reduceOnly: true, timeInForce: 'gtx' });
    const detail = '/api/v3/trade/order-info', fills = '/api/v3/trade/fills', post = '/api/v3/trade/place-order';
    const ack = { orderId: '1001', clientOid: CLIENT_OID }, lookup = { ...send(), remoteId: ack.orderId };
    const row = { ...utaDetail, side, posSide: echo, reduceOnly: 'YES', timeInForce: 'post_only' };
    const fill = { ...utaFill, side, tradeSide: side + '_single' };
    venue.queue(post, () => venue.ok(ack));
    assert.equal((await connector.place(binding(), maker, { ...send(), ackOnly: true })).status, 'acknowledged');
    const body = venue.last(post).body!;
    assert.deepEqual([body.side, body.reduceOnly, body.timeInForce, 'posSide' in body], [side, 'yes', 'post_only', false]);
    for (const posSide of [echo, positionSide, 'net', '', undefined]) {
      venue.queue(detail, () => venue.ok({ ...row, posSide, orderStatus: 'cancelled', cumExecQty: '0', avgPrice: '0' }));
      venue.queue(fills, () => venue.ok({ list: [] }));
      const zero = await connector.query(binding(), maker, lookup);
      assert.deepEqual([zero?.status, zero?.filledQuantity, zero?.averagePrice], ['canceled', '0', null]);
    }
    venue.queue(detail, () => venue.ok({ ...row, orderStatus: 'partially_filled', cumExecQty: '0.2', tradeSide: 'close' }));
    venue.queue(fills, () => venue.ok({ list: [{ ...fill, execQty: '0.2' }] }));
    assert.equal((await connector.query(binding(), maker, lookup))?.status, 'partially-filled');
    venue.queue('/api/v3/trade/cancel-order', () => venue.ok(ack));
    venue.queue(detail, () => venue.ok({ ...row, orderStatus: 'cancelled', cumExecQty: '0.3', tradeSide: 'close_' + positionSide }));
    venue.queue(fills, () => venue.ok({ list: [{ ...fill, execQty: '0.3', tradeSide: 'close' }] }));
    const canceled = await connector.cancel(binding(), maker, lookup);
    assert.deepEqual([canceled.status, canceled.filledQuantity, canceled.remoteId], ['canceled', '0.3', '1001']);
    venue.queue(detail, () => venue.ok({ ...row, orderType: 'market', reduceOnly: 'yes', tradeSide: side + '_single' }));
    venue.queue(fills, () => venue.ok({ list: [fill] }));
    const full = await connector.query(binding(), order({ side, positionSide, reduceOnly: true, type: 'market', limitPrice: null }), send());
    assert.deepEqual([full?.status, full?.filledQuantity, venue.last(detail).query.get('clientOid')], ['filled', '0.5', CLIENT_OID]);
    assert.equal(venue.count(post), 1);
  }
});

test('Bitget UTA 兼容平仓方向回显仍拒绝异主、非只减、错误仓向、开仓反向及逐笔冲突', async () => {
  const { venue, connector } = utaSetup();
  const detail = '/api/v3/trade/order-info', fills = '/api/v3/trade/fills';
  const lookup = { ...send(), remoteId: '1001' };
  const closing = order({ positionSide: 'short', reduceOnly: true });
  const row = { ...utaDetail, reduceOnly: 'yes', tradeSide: 'buy_single' };
  const check = (data: Row, request = closing, fill: Row = utaFill) => {
    venue.queue(detail, () => venue.ok(data));
    venue.queue(fills, () => venue.ok({ list: [fill] }));
    return connector.query(binding(), request, lookup);
  };
  for (const bad of [{ posSide: 'both' }, { posSide: false }, { side: 'sell' }, { reduceOnly: 'no' },
    { tradeSide: 'open' }, { tradeSide: 'sell_single' }, { tradeSide: 'close_long' }, { holdMode: 'hedge_mode' },
    { marginMode: 'isolated' }, { qty: '1' }, { price: '3000.4' }, { timeInForce: 'post_only' }]) {
    await assert.rejects(check({ ...row, ...bad }), kind('read-failed'));
  }
  await assert.rejects(check({ ...row, clientOid: 'other' }), OrderOwnerConflict);
  await assert.rejects(check(row, { ...closing, positionSide: 'long' }), kind('read-failed'));
  await assert.rejects(check({ ...utaDetail, posSide: 'short' }, order()), kind('read-failed', /持仓方向/));
  for (const bad of [{ side: 'sell' }, { tradeSide: 'open' }, { execQty: '0.2' }]) {
    await assert.rejects(check(row, closing, { ...utaFill, ...bad }), OrderFillFloor);
  }
  assert.equal(venue.calls.filter(c => c.method === 'POST').length, 0);
});

test('Bitget 平仓详情报正量但开平冲突且逐笔暂空，保留成交下限挡住随后旧零撤', async () => {
  const { venue, connector } = utaSetup();
  const detail = '/api/v3/trade/order-info', fills = '/api/v3/trade/fills';
  const lookup = { ...send(), remoteId: '1001' }, closing = order({ positionSide: 'short', reduceOnly: true });
  const row = { ...utaDetail, reduceOnly: 'YES', posSide: 'short' };
  venue.queue(detail, () => venue.ok({ ...row, tradeSide: 'open' }));
  venue.queue(fills, () => venue.ok({ list: [] }));
  venue.queue(fills, () => venue.ok({ list: [] }));
  const conflict = await connector.query(binding(), closing, lookup).catch((error: unknown) => error);
  assert.ok(conflict instanceof OrderFillFloor);
  assert.deepEqual([conflict.remoteId, conflict.floor.filledQuantity, conflict.floor.updatedAt], ['1001', '0.5', START]);
  venue.queue(detail, () => venue.ok({ ...row, tradeSide: 'close', orderStatus: 'cancelled',
    cumExecQty: '0', avgPrice: '0', updatedTime: String(START - 1) }));
  venue.queue(fills, () => venue.ok({ list: [] }));
  const stale = await connector.query(binding(), closing, lookup);
  assert.ok(stale?.terminal);
  assert.equal(meetsCancelEvidence(conflict.floor, stale), false);
  assert.equal(meetsCancelEvidence(conflict.floor, { ...stale, updatedAt: START + 1 }), false);
  assert.equal(venue.calls.filter(c => c.method === 'POST').length, 0);
});

test('Bitget UTA 仅已知交易所编号并行首屏，查无与成交冲突、换户和异单不结清', async () => {
  let version = 1;
  const { venue, connector } = setup(() => key({ uta: true, credentialVersion: version }), 2000);
  const detail = '/api/v3/trade/order-info', fills = '/api/v3/trade/fills';
  const lookup = { ...send(), remoteId: '1001' };
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  venue.queue(detail, async () => { await gate; return venue.ok(utaDetail); });
  venue.queue(fills, () => { release(); return venue.ok({ list: [utaFill] }); });
  assert.equal((await connector.query(binding(), order(), lookup))?.status, 'filled');
  assert.deepEqual([venue.count(detail), venue.count(fills)], [1, 1]);
  venue.queue(detail, () => venue.fail('25204', 'absent'));
  venue.queue(fills, () => venue.ok({ list: [utaFill] }));
  await assert.rejects(connector.query(binding(), order(), lookup), kind('read-failed', /查无但存在成交/));
  venue.queue(detail, () => venue.ok({ ...utaDetail, clientOid: 'manual-1' }));
  venue.queue(fills, () => venue.fail('50000', 'down', 500));
  await assert.rejects(connector.query(binding(), order(), lookup), OrderOwnerConflict);
  venue.queue(detail, () => venue.fail('25204', 'absent'));
  assert.equal(await connector.query(binding(), order(), send()), null);
  assert.equal(venue.count(fills), 3);
  venue.queue(detail, () => venue.ok(utaDetail));
  venue.queue(fills, () => { version++; return venue.ok({ list: [utaFill], cursor: '22' }); });
  await assert.rejects(connector.query(binding(), order(), lookup), kind('read-failed', /账户已更换/));
  assert.equal(venue.count(fills), 4);
  assert.equal(venue.calls.filter(c => c.method === 'POST').length, 0);
});

test('Bitget UTA 同号逐笔异主优先于详情失败、查无、坏行和续页，明细正量保留待核下限', async () => {
  const { venue, connector } = utaSetup();
  const detail = '/api/v3/trade/order-info', fills = '/api/v3/trade/fills';
  const lookup = { ...send(), remoteId: '1001' };
  const other = { ...utaFill, clientOid: 'manual-1' };
  for (const mode of ['missing', 'failed', 'normal', 'retry', 'cursor']) {
    venue.queue(detail, () => mode === 'missing' ? venue.fail('25204', 'absent')
      : mode === 'failed' ? venue.fail('50000', 'down', 500) : venue.ok(utaDetail));
    if (mode === 'retry') venue.queue(fills, () => venue.ok({}));
    if (mode === 'cursor') venue.queue(fills, () => venue.ok({ list: [{ ...utaFill, execQty: '0.2' }], cursor: '22' }));
    venue.queue(fills, () => venue.ok({ list: [{}, other] }));
    await assert.rejects(connector.query(binding(), order(), lookup), OrderOwnerConflict);
  }
  venue.queue(detail, () => venue.fail('25204', 'absent'));
  venue.queue(fills, () => venue.ok({ list: [utaFill] }));
  await assert.rejects(connector.query(binding(), order(), lookup),
    e => e instanceof OrderFillFloor && e.remoteId === '1001' && e.floor.filledQuantity === '0.5');
  venue.queue(detail, () => venue.ok(utaDetail));
  venue.queue(fills, () => venue.ok({ list: [{ ...other, orderId: '1002' }] }));
  await assert.rejects(connector.query(binding(), order(), lookup), e => e instanceof VenueError && !(e instanceof OrderOwnerConflict));
  assert.equal(venue.calls.filter(c => c.method === 'POST').length, 0);
});

test('Bitget 无编号回执查到异主、无客户号的正量与拒撤后的活动量均不得丢弃', async () => {
  const { venue, connector } = utaSetup();
  const detail = '/api/v3/trade/order-info', fills = '/api/v3/trade/fills';
  const lookup = { ...send(), remoteId: '1001' };
  venue.queue('/api/v3/trade/place-order', () => venue.ok({ clientOid: CLIENT_OID }));
  venue.queue(detail, () => venue.ok(utaDetail));
  venue.queue(fills, () => venue.ok({ list: [{ ...utaFill, orderId: 1001, clientOid: 'other' }] }));
  await assert.rejects(connector.place(binding(), order(), { ...send(), ackOnly: true }), OrderOwnerConflict);
  const zero = { ...utaDetail, orderStatus: 'cancelled', cumExecQty: '0', avgPrice: '0' };
  for (const broken of [[], [{ ...utaFill, execId: '' }], [{ ...utaFill, execQty: 'bad' }]]) {
    venue.queue(detail, () => venue.ok(zero));
    venue.queue(fills, () => venue.ok({ list: [...broken, { ...utaFill, orderId: 1001, clientOid: undefined }] }));
    await assert.rejects(connector.query(binding(), order(), lookup),
      e => e instanceof OrderFillFloor && e.floor.filledQuantity === '0.5');
  }
  venue.queue('/api/v3/trade/cancel-order', () => venue.fail('25204', 'absent'));
  venue.queue(detail, () => venue.ok({ ...utaDetail, orderStatus: 'partially_filled', cumExecQty: '0.2' }));
  venue.queue(fills, () => venue.ok({ list: [{ ...utaFill, execQty: '0.2' }] }));
  const seen: string[] = [];
  await assert.rejects(connector.cancel(binding(), order(), { ...lookup, onCancelEvidence: r => seen.push(r.filledQuantity) }), kind('rejected'));
  assert.deepEqual(seen, ['0.2']);
});

test('Bitget UTA 市价单逐笔空末页仅在原单与累计成交一致时结清，缺证不重发', async () => {
  const { venue, connector } = utaSetup();
  const detail = '/api/v3/trade/order-info', fills = '/api/v3/trade/fills';
  const request = order({ type: 'market', limitPrice: null }), lookup = { ...send(), remoteId: '1001' };
  const filled = { ...utaDetail, orderType: 'market', qty: '7', cumExecQty: '7', avgPrice: '5.5015' };
  const fill = { ...utaFill, execQty: '7', execPrice: '5.5015' };
  venue.queue(detail, () => venue.ok(filled));
  venue.queue(fills, () => venue.ok({}));
  venue.queue(fills, () => venue.ok({ list: [fill], cursor: '22' }));
  venue.queue(fills, () => venue.ok({ list: null }));
  assert.equal((await connector.query(binding(), { ...request, quantity: '7' }, lookup))?.filledQuantity, '7');
  assert.deepEqual(venue.calls.filter(c => c.path === fills).map(c => c.query.toString()).slice(-2), ['orderId=1001', 'cursor=22&orderId=1001']);
  for (const last of [{}, { list: null }, { cursor: '', list: null }, { list: [] }]) {
    venue.queue(detail, () => venue.ok(filled));
    venue.queue(fills, () => venue.ok({ list: [fill], cursor: '22' }));
    venue.queue(fills, () => venue.ok(last));
    const result = await connector.query(binding(), { ...request, quantity: '7' }, lookup);
    assert.deepEqual([result?.status, result?.filledQuantity, result?.averagePrice], ['filled', '7', '5.5015']);
    assert.equal(venue.last(fills).query.get('cursor'), '22');
  }
  for (const last of [{ list: null, cursor: 'more' }, { list: null, hasMore: true }, { list: {} }, { unexpected: [] }]) {
    venue.queue(detail, () => venue.ok(filled));
    venue.queue(fills, () => venue.ok({ list: [fill], cursor: '22' }));
    venue.queue(fills, () => venue.ok(last));
    await assert.rejects(connector.query(binding(), { ...request, quantity: '7' }, lookup), kind('read-failed', /第 2 页/));
  }
  for (const first of [{}, { list: null }, { list: [{ ...fill, execQty: '6' }] }, { list: [{ ...fill, execPrice: '6' }] }]) {
    venue.queue(detail, () => venue.ok(filled));
    venue.queue(fills, () => venue.ok(first));
    if (!('list' in first) || first.list === null) venue.queue(fills, () => venue.ok({}));
    await assert.rejects(connector.query(binding(), { ...request, quantity: '7' }, lookup), kind('read-failed'));
  }
  venue.queue(detail, () => venue.ok({ ...filled, orderStatus: 'cancelled', cumExecQty: '0' }));
  venue.queue(fills, () => venue.ok({}));
  await assert.rejects(connector.query(binding(), { ...request, quantity: '7' }, lookup), kind('read-failed', /非零均价/));
  assert.equal(venue.calls.filter(c => c.method === 'POST').length, 0);
});

test('Bitget UTA 异单先于模式、品种和状态核对，逐笔续页不可信时不结算', async () => {
  const { venue, connector } = utaSetup();
  const detail = '/api/v3/trade/order-info', fills = '/api/v3/trade/fills';
  const lookup = { ...send(), remoteId: '1001' };
  for (const conflict of [{ clientOid: 'manual-1' }, { clientOid: 'other', marginMode: 'isolated' },
    { clientOid: 'other_:/.2', category: 'SPOT' }, { clientOid: 'other', orderStatus: 'bad' }]) {
    venue.queue(detail, () => venue.ok({ ...utaDetail, ...conflict }));
    await assert.rejects(connector.query(binding(), order(), lookup), OrderOwnerConflict);
  }
  venue.queue('/api/v3/trade/cancel-order', () => venue.ok({ orderId: '1001', clientOid: 'manual-1' }));
  await assert.rejects(connector.cancel(binding(), order(), lookup), OrderOwnerConflict);
  const query = () => {
    venue.queue(detail, () => venue.ok(utaDetail));
    venue.queue(fills, () => venue.ok({ list: [{ ...utaFill, execQty: '0.2' }], cursor: 'next' }));
  };
  query();
  const rest = { ...utaFill, execId: '23', execQty: '0.3' };
  venue.queue(fills, () => venue.ok({ list: [rest] }));
  assert.equal((await connector.query(binding(), order(), lookup))?.filledQuantity, '0.5');
  assert.equal(venue.last(fills).query.toString(), 'category=USDT-FUTURES&cursor=next&limit=100&orderId=1001');
  for (const response of [() => venue.ok({ list: [{ ...rest, execId: utaFill.execId }] }),
    () => venue.ok({ list: [rest], cursor: 'next' }), () => venue.fail('50000', 'down', 500)]) {
    query();
    venue.queue(fills, response);
    await assert.rejects(connector.query(binding(), order(), lookup), kind('read-failed'));
  }
  assert.equal(venue.calls.filter(c => c.method === 'POST').length, 1);
});

test('Bitget UTA 限价 IOC、只减市价、原号撤查与逐笔成交核对，冲突和重复号不重发', async () => {
  const { venue, connector } = utaSetup();
  const post = '/api/v3/trade/place-order', detail = '/api/v3/trade/order-info', fills = '/api/v3/trade/fills';
  const ack = { orderId: '1001', clientOid: CLIENT_OID };
  venue.queue(post, () => venue.ok(ack));
  venue.queue(detail, () => venue.ok(utaDetail));
  venue.queue(fills, () => venue.ok({ list: [utaFill] }));
  assert.equal((await connector.place(binding(), order(), send())).status, 'filled');
  assert.deepEqual(venue.last(post).body, { ...utaContract, clientOid: CLIENT_OID, orderType: 'limit', price: '3000.5',
    qty: '0.5', marginMode: 'crossed', side: 'buy', timeInForce: 'ioc', reduceOnly: 'no' });
  assert.equal(venue.last(detail).query.toString(), 'orderId=1001');
  assert.equal(venue.last(fills).query.get('orderId'), '1001');
  venue.queue(post, () => venue.ok(ack));
  await connector.place(binding(), order({ type: 'market', side: 'sell', limitPrice: null, reduceOnly: true }), { ...send(), ackOnly: true });
  assert.deepEqual(venue.last(post).body, { ...utaContract, clientOid: CLIENT_OID, orderType: 'market',
    qty: '0.5', marginMode: 'crossed', side: 'sell', reduceOnly: 'yes' });
  venue.queue('/api/v3/trade/cancel-order', () => venue.ok(ack));
  venue.queue(detail, () => venue.ok({ ...utaDetail, orderStatus: 'cancelled', cumExecQty: '0.2' }));
  venue.queue(fills, () => venue.ok({ list: [{ ...utaFill, execQty: '0.2' }] }));
  const canceled = await connector.cancel(binding(), order(), send());
  assert.deepEqual([canceled.status, canceled.filledQuantity], ['canceled', '0.2']);
  assert.deepEqual(venue.last('/api/v3/trade/cancel-order').body, { category: 'USDT-FUTURES', clientOid: CLIENT_OID });
  assert.equal(venue.last(detail).query.toString(), 'clientOid=' + CLIENT_OID);
  venue.queue(detail, () => venue.fail('25204', 'absent'));
  assert.equal(await connector.query(binding(), order(), send()), null);
  venue.queue(detail, () => json({ code: '25204', data: ack }, 400));
  await assert.rejects(connector.query(binding(), order(), send()), kind('read-failed'));
  for (const item of [{ ...utaFill, execQty: '0.1' }, { ...utaFill, category: 'SPOT' }, { ...utaFill, clientOid: 'other' }]) {
    venue.queue(detail, () => venue.ok(utaDetail));
    venue.queue(fills, () => venue.ok({ list: [item] }));
    await assert.rejects(connector.query(binding(), order(), send()), kind('read-failed'));
  }
  for (const code of ['25212', '429']) {
    venue.queue(post, () => venue.fail(code, 'uncertain'));
    await assert.rejects(connector.place(binding(), order(), send()), kind('uncertain'));
  }
  venue.queue(post, () => venue.fail('25203', 'margin'));
  await assert.rejects(connector.place(binding(), order(), send()), kind('rejected'));
  venue.queue(post, () => json({ code: '25203', data: ack }, 400));
  await assert.rejects(connector.place(binding(), order(), send()), kind('uncertain'));
  assert.equal(venue.count(post), 6);
  assert.equal(venue.count('/api/v2/mix/order/place-order'), 0);
});

test('Bitget 启动核对与拒权恢复：用户编号不符或权限不足拒绝启动；被拒后停止下单，晚于拒绝开始的核对通过才恢复（L209）', async () => {
  const { venue, connector } = setup();
  await connector.preflight!(binding(), { signal: signal() });
  await assert.rejects(connector.preflight!(binding({ accountId: '42' }), { signal: signal() }), kind('read-failed', /已更换/));
  venue.info = { ...venue.info, userId: '42' };
  await assert.rejects(connector.preflight!(binding(), { signal: signal() }), (error: unknown) => error instanceof PreflightError && /不一致/.test(error.message));
  venue.info = { ...venue.info, userId: USER_ID, authorities: ['coor', 'cpor'] };
  await assert.rejects(connector.preflight!(binding(), { signal: signal() }), (error: unknown) => error instanceof PreflightError && /只读/.test(error.message));
  venue.info = { ...venue.info, authorities: ['coow', 'cpow'] };
  venue.queue('/api/v2/spot/account/info', () => venue.fail('50000', 'system error', 500));
  await assert.rejects(connector.preflight!(binding(), { signal: signal() }), kind('read-failed', /暂时无法/));

  // 下单时权限被拒：之后不再下单，也不再报告可用。
  venue.queue('/api/v2/mix/order/place-order', () => venue.fail('40014', 'Incorrect permissions'));
  await assert.rejects(connector.place(binding(), order(), send()), kind('rejected', /40014/));
  assert.deepEqual([connector.available!(), connector.matchesBinding!(binding())], [false, false]);
  await assert.rejects(connector.place(binding(), order(), send()), kind('not-sent', /明确拒绝/));
  assert.equal(venue.count('/api/v2/mix/order/place-order'), 1);
  // 读取不受影响。
  assert.equal(await connector.query(binding(), order(), { signal: signal() }), null);

  // 核对开始之后才出现的拒绝，不会被这次核对解除。
  venue.queue('/api/v2/spot/account/info', async () => {
    venue.clock += 10;
    venue.queue('/api/v2/mix/order/detail', () => venue.fail('40014', 'Incorrect permissions'));
    await assert.rejects(connector.query(binding(), order(), { signal: signal() }), kind('read-failed'));
    return venue.ok(venue.info);
  });
  await connector.preflight!(binding(), { signal: signal() });
  assert.equal(connector.available!(), false);
  venue.clock += 10;
  await connector.preflight!(binding(), { signal: signal() });
  assert.deepEqual([connector.available!(), connector.matchesBinding!(binding()), connector.matchesBinding!(binding({ credentialVersion: 2 }))], [true, true, false]);
  venue.addOrder('1001');
  venue.addFill('1001', 't1', '0.5', '3000.5');
  assert.equal((await connector.place(binding(), order(), send())).status, 'filled');
  // 换了凭据版本：旧的拒绝不再适用。
  const rotated = setup(() => key({ credentialVersion: 2 }));
  assert.equal(rotated.connector.available!(), true);
});

function accountSetup(options: { storedVersion?: () => number; beforeChange?: () => void } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'bitget-account-')), file = join(dir, BITGET_ACCOUNT_FILE);
  const state = { clock: START, verified: 0, deny: null as Error | null, userId: USER_ID, warnings: [] as string[] };
  const logs: string[] = [], targets: BitgetAccountTarget[] = [];
  const create = (onChange: (target: BitgetAccountTarget) => void = target => { targets.push(target); }) => createBitgetAccount({
    dir, now: () => state.clock, log: line => { logs.push(line); }, onChange, ...options,
    verify: async () => { state.verified++; if (state.deny) throw state.deny; return { userId: state.userId, warnings: state.warnings }; },
  });
  return { dir, file, state, logs, targets, create, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}
const contract = (status: number, code: string) => (error: unknown) => error instanceof ContractError && error.status === status && error.code === code && !error.message.includes(SECRET) && !error.message.includes(PASSPHRASE);
const credentialsBody = (overrides: Row = {}): Row => ({ apiKey: API_KEY, apiSecret: SECRET, passphrase: PASSPHRASE, ...overrides });

test('Bitget 账户文件：请求体只收三项且格式受限；核对被拒与暂时失败分开，都不写文件、不回显密钥；移除只收空对象', async () => {
  const ctx = accountSetup(), account = ctx.create();
  try {
    assert.deepEqual(account.view(), { available: true, configured: false, status: 'missing', accountMode: null, apiKeyMasked: null, userIdMasked: null, savedAt: null, credentialVersion: 0, warnings: [], versionUnsaved: false, error: '' });
    assert.equal(account.credentials(), null);
    await assert.rejects(account.update({ apiKey: API_KEY, apiSecret: SECRET }), contract(400, 'missing_field'));
    await assert.rejects(account.update(credentialsBody({ uta: true })), contract(400, 'unknown_field'));
    await assert.rejects(account.update(credentialsBody({ userId: USER_ID })), contract(400, 'unknown_field'));
    await assert.rejects(account.update(credentialsBody({ apiKey: 'has space' })), contract(400, 'bitget_account'));
    await assert.rejects(account.update(credentialsBody({ apiSecret: '' })), contract(400, 'bitget_account'));
    await assert.rejects(account.update(credentialsBody({ passphrase: 'x'.repeat(200) })), contract(400, 'bitget_account'));
    await assert.rejects(account.update(credentialsBody({ passphrase: '中文口令' })), contract(400, 'bitget_account'));
    await assert.rejects(account.remove({ force: true }), (error: unknown) => error instanceof ContractError && error.status === 400);
    assert.equal(ctx.state.verified, 0, '格式不对时不去核对');
    ctx.state.deny = new BitgetAccountDenied('Bitget 拒绝了这组凭据：API Key 权限不足');
    await assert.rejects(account.update(credentialsBody()), contract(400, 'bitget_denied'));
    await assert.rejects(account.update(credentialsBody()), contract(429, 'bitget_account_rate'));
    ctx.state.clock += 5_000;
    ctx.state.deny = new Error(`connect ECONNREFUSED ${SECRET}`);
    await assert.rejects(account.update(credentialsBody()), (error: unknown) => contract(503, 'bitget_unavailable')(error) && !(error as Error).message.includes('ECONNREFUSED'));
    assert.deepEqual([existsSync(ctx.file), account.credentials(), ctx.targets], [false, null, []]);
    assert.equal(ctx.logs.join('\n').includes(SECRET), false);
  } finally { account.stop(); ctx.cleanup(); }
});

// 账户文件按 600 权限核对；Windows 没有这套权限位，只在 CI（Linux）上跑。
const posix = { skip: process.platform === 'win32' ? '需要 POSIX 文件权限' : false };

test('Bitget UTA 保存、重启、切回经典账户保持 UID 并升级版本', posix, async () => {
  const ctx = accountSetup();
  const venue = new FakeBitget();
  const req = createBitgetSignedGet({ fetchImpl: venue.fetch, now: () => venue.clock });
  const account = createBitgetAccount({ dir: ctx.dir, now: () => ctx.state.clock, log() {},
    verify: (credentials, sig) => verifyBitgetAccount(req, credentials, sig) });
  try {
    venue.queue('/api/v2/spot/account/info', () => venue.fail('40085', 'UTA'));
    mockUta(venue);
    await account.update(credentialsBody());
    assert.deepEqual(account.credentials(), key({ uta: true }));
    const reopened = ctx.create();
    try {
      assert.equal(reopened.view().accountMode, 'uta');
      assert.deepEqual(reopened.credentials(), key({ uta: true }));
      await reopened.update(credentialsBody());
      assert.equal(reopened.view().accountMode, 'classic');
      assert.deepEqual(reopened.credentials(), key({ credentialVersion: 2 }));
    } finally { reopened.stop(); }
  } finally { account.stop(); ctx.cleanup(); }
});

test('Bitget 账户文件：保存后 600 权限、视图只给打码 Key 与用户编号，Secret 与 Passphrase 不进视图与日志', posix, async () => {
  const ctx = accountSetup(), account = ctx.create();
  try {
    ctx.state.warnings = ['该 API Key 开启了提现权限，本平台不使用提现，建议在 Bitget 关闭'];
    await account.update(credentialsBody({ apiKey: ` ${API_KEY} ` }));
    assert.equal(statSync(ctx.file).mode & 0o777, 0o600);
    const view = account.view();
    assert.deepEqual(view, {
      available: true, configured: true, status: 'ready', accountMode: 'classic', apiKeyMasked: 'bg_0…cdef', userIdMasked: '1234…7890', savedAt: new Date(START).toISOString(), credentialVersion: 1,
      warnings: ctx.state.warnings, versionUnsaved: false, error: '',
    });
    assert.deepEqual(account.credentials(), key());
    assert.deepEqual(ctx.targets, [{ action: 'register', accountId: USER_ID, credentialVersion: 1 }]);
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(ctx.file, 'utf8')) as Row).sort(), ['apiKey', 'apiSecret', 'credentialVersion', 'passphrase', 'savedAt', 'userId', 'warnings']);
    for (const leak of [JSON.stringify(view), ctx.logs.join('\n')]) {
      for (const secret of [SECRET, PASSPHRASE, API_KEY, USER_ID]) assert.equal(leak.includes(secret), false, secret);
    }
    assert.deepEqual(readdirSync(ctx.dir), [BITGET_ACCOUNT_FILE], '不留临时文件');

    // 重启后从文件载入，提醒仍在。
    const reopened = ctx.create();
    assert.deepEqual([reopened.credentials(), reopened.view().warnings], [account.credentials(), ctx.state.warnings]);

    // 更换：版本加一，用户编号以核对结果为准。
    ctx.state.clock += 5_000;
    ctx.state.userId = '555666777';
    ctx.state.warnings = [];
    await account.update(credentialsBody({ apiSecret: OTHER_SECRET }));
    assert.deepEqual(account.credentials(), key({ userId: '555666777', apiSecret: OTHER_SECRET, credentialVersion: 2 }));
    assert.deepEqual([ctx.targets.at(-1), account.view().warnings], [{ action: 'register', accountId: '555666777', credentialVersion: 2 }, []]);

    // 移除：文件删掉，执行账户注销；再保存时版本继续上升。
    await account.remove({});
    assert.equal(existsSync(ctx.file), false);
    assert.deepEqual([account.credentials(), account.view().status, ctx.targets.at(-1)], [null, 'missing', { action: 'unregister' }]);
    await account.remove({});
    ctx.state.clock += 5_000;
    await account.update(credentialsBody());
    assert.equal(account.credentials()!.credentialVersion, 3);
  } finally { account.stop(); ctx.cleanup(); }
});

test('Bitget 账户文件：外部删除即吊销；权限过宽、符号链接或内容无效的文件不用；外来文件版本只升不降', posix, async () => {
  let stored = 0;
  const ctx = accountSetup({ storedVersion: () => stored }), account = ctx.create();
  const settle = () => new Promise(resolve => setTimeout(resolve, 20));
  const onDisk = () => (JSON.parse(readFileSync(ctx.file, 'utf8')) as Row).credentialVersion;
  try {
    account.syncTradingAccount();
    stored = 6;
    await account.update(credentialsBody());
    assert.equal(account.credentials()!.credentialVersion, 7, '新版本在执行器已登记的版本之上');
    const original = readFileSync(ctx.file, 'utf8');

    unlinkSync(ctx.file);
    assert.equal(account.credentials(), null, '文件删除后下一次取凭据就没有');
    assert.equal(account.view().status, 'missing');
    await settle();
    assert.deepEqual(ctx.targets.at(-1), { action: 'unregister' });

    // 放回同一份旧文件（版本 7）：算外来文件，版本须高于见过的，并写回文件。
    stored = 7;
    writeFileSync(ctx.file, original, { mode: 0o600 });
    assert.equal(account.credentials()!.credentialVersion, 8);
    await settle();
    assert.deepEqual(ctx.targets.at(-1), { action: 'register', accountId: USER_ID, credentialVersion: 8 });
    assert.deepEqual([onDisk(), statSync(ctx.file).mode & 0o777, readdirSync(ctx.dir)], [8, 0o600, [BITGET_ACCOUNT_FILE]]);
    // 同一份内容、更低的版本号：内存不降，文件同样写回，不重新登记。
    const registrations = ctx.targets.length;
    writeFileSync(ctx.file, original, { mode: 0o600 });
    assert.equal(account.credentials()!.credentialVersion, 8);
    await settle();
    assert.deepEqual([onDisk(), ctx.targets.length, account.view().error], [8, registrations, '']);

    // 权限过宽。
    chmodSync(ctx.file, 0o640);
    assert.equal(account.credentials(), null);
    assert.match(account.view().error, /权限不是 600/);
    chmodSync(ctx.file, 0o600);
    assert.notEqual(account.credentials(), null);

    // 内容无效：缺 Passphrase、不是 JSON。
    const saved = JSON.parse(original) as Row;
    writeFileSync(ctx.file, JSON.stringify({ ...saved, passphrase: undefined }), { mode: 0o600 });
    assert.equal(account.credentials(), null);
    assert.match(account.view().error, /内容无效/);
    writeFileSync(ctx.file, 'not json', { mode: 0o600 });
    assert.equal(account.credentials(), null);

    // 符号链接：不跟随。
    const elsewhere = join(ctx.dir, 'elsewhere.json');
    writeFileSync(elsewhere, original, { mode: 0o600 });
    unlinkSync(ctx.file);
    const { symlinkSync } = await import('node:fs');
    symlinkSync(elsewhere, ctx.file);
    assert.equal(account.credentials(), null);
    unlinkSync(ctx.file);
    unlinkSync(elsewhere);

    // 另一份有效文件（别的用户、更低的版本号）：接纳，但版本在见过的之上。
    writeFileSync(ctx.file, JSON.stringify({ ...saved, userId: '555', apiSecret: OTHER_SECRET, credentialVersion: 1 }), { mode: 0o600 });
    const adopted = account.credentials()!;
    assert.deepEqual([adopted.userId, adopted.apiSecret, adopted.credentialVersion >= 9], ['555', OTHER_SECRET, true]);
    assert.deepEqual([onDisk(), readdirSync(ctx.dir)], [adopted.credentialVersion, [BITGET_ACCOUNT_FILE]]);
    assert.equal(ctx.logs.join('\n').includes(OTHER_SECRET), false);

    // 重启后读到低于登记版本的文件：拿到写入租约之前不写文件，之后抬到登记版本之上并写回。
    stored = 40;
    const restarted = ctx.create();
    const beforeLease = onDisk();
    assert.deepEqual([restarted.view().credentialVersion, restarted.view().versionUnsaved, restarted.credentials()!.credentialVersion, onDisk()], [41, true, 41, beforeLease]);
    restarted.syncTradingAccount();
    assert.equal(restarted.credentials()!.credentialVersion, 41);
    await settle();
    restarted.stop();
    assert.deepEqual([onDisk(), statSync(ctx.file).mode & 0o777], [41, 0o600]);
    stored = 41;
    for (let round = 0; round < 2; round++) {
      const again = ctx.create();
      again.syncTradingAccount();
      assert.equal(again.credentials()!.credentialVersion, 41);
      again.stop();
    }
    // 写回失败（目录不可写）：页面视图提示，内存版本照常可用；恢复后自动写回。root 不受目录权限限制，跳过。
    if (process.getuid?.() === 0) return;
    stored = 50;
    chmodSync(ctx.dir, 0o500);
    const stuck = ctx.create();
    try {
      stuck.syncTradingAccount();
      assert.equal(stuck.credentials()!.credentialVersion, 51);
      assert.deepEqual([/尚未写回文件/.test(stuck.view().error), stuck.view().versionUnsaved, onDisk()], [true, true, 41]);
      chmodSync(ctx.dir, 0o700);
      ctx.state.clock += 6_000;
      assert.deepEqual([stuck.view().error, stuck.view().versionUnsaved, onDisk()], ['', false, 51]);
    } finally { chmodSync(ctx.dir, 0o700); stuck.stop(); }
  } finally { account.stop(); ctx.cleanup(); }
});

test('Bitget 账户文件：账户正忙时拒绝更换与移除；登记失败重试并在视图里提示', posix, async () => {
  let busy = false, failures = 0;
  const ctx = accountSetup({ beforeChange: () => { if (busy) throw new ContractError(409, 'account_busy', 'Bitget 账户有未结束的任务'); } });
  const calls: BitgetAccountTarget[] = [];
  const account = ctx.create(target => { calls.push(target); if (failures > 0) { failures--; throw new Error('database is locked'); } });
  try {
    await account.update(credentialsBody());
    busy = true;
    ctx.state.clock += 5_000;
    const verifiedBefore = ctx.state.verified;
    await assert.rejects(account.update(credentialsBody({ apiSecret: OTHER_SECRET })), contract(409, 'account_busy'));
    assert.equal(ctx.state.verified, verifiedBefore, '正忙时不去核对凭据');
    await assert.rejects(account.remove({}), contract(409, 'account_busy'));
    assert.equal(account.credentials()!.apiSecret, SECRET);
    assert.equal(existsSync(ctx.file), true);
    busy = false;

    failures = 1;
    ctx.state.clock += 5_000;
    await account.update(credentialsBody({ apiSecret: OTHER_SECRET }));
    assert.equal(account.view().accountSync, 'retrying');
    assert.match(account.view().error, /尚待同步/);
    await new Promise(resolve => setTimeout(resolve, 1_200));
    assert.equal(account.view().accountSync, undefined);
    assert.deepEqual(calls.at(-1), { action: 'register', accountId: USER_ID, credentialVersion: 2 });
  } finally { account.stop(); ctx.cleanup(); }
});

test('Bitget 目录读取（P1-6）：等待方按自身 signal 竞速并统一抛 VenueError(read-failed)，owner 中止后由等待方续读', async () => {
  let clock = START;
  let calls = 0;
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });
  const fetchImpl = async (url: string, init?: { signal?: AbortSignal }) => {
    assert.match(url, /\/api\/v2\/mix\/market\/contracts/);
    calls++;
    if (calls === 1) {
      await new Promise<void>((resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
        firstGate.then(resolve);
      });
    }
    return json({ code: '00000', msg: 'success', requestTime: clock, data: [contractRow({ symbol: 'BTCUSDT' })] });
  };
  const market = createBitgetMarket({ fetchImpl: fetchImpl as never, now: () => clock });

  // waiter 中止时立即抛 VenueError('read-failed')，非裸 DOMException；owner 仍完成
  const ownerAc = new AbortController();
  const waiterAc = new AbortController();
  const pOwner = market.catalog(ownerAc.signal);
  const pWaiter = market.catalog(waiterAc.signal);
  waiterAc.abort();
  await assert.rejects(pWaiter, err => err instanceof VenueError && err.kind === 'read-failed');
  releaseFirst();
  assert.ok((await pOwner).has('BTCUSDT'));
  assert.equal(calls, 1);

  // owner 过期重读时中止 -> waiter 重试成功，不抛裸异常
  clock += 120_000;
  calls = 0;
  let releaseSlow!: () => void;
  const slowGate = new Promise<void>(resolve => { releaseSlow = resolve; });
  const fetchImpl2 = async (_url: string, init?: { signal?: AbortSignal }) => {
    calls++;
    if (calls === 1) {
      await new Promise<void>((resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
        slowGate.then(resolve);
      });
    }
    return json({ code: '00000', msg: 'success', requestTime: clock, data: [contractRow({ symbol: 'BTCUSDT' })] });
  };
  const market2 = createBitgetMarket({ fetchImpl: fetchImpl2 as never, now: () => clock });
  const ownerAc2 = new AbortController();
  const waiterAc2 = new AbortController();
  const pOwner2 = market2.catalog(ownerAc2.signal);
  const pWaiter2 = market2.catalog(waiterAc2.signal);
  ownerAc2.abort();
  await assert.rejects(pOwner2, err => err instanceof VenueError && err.kind === 'read-failed');
  assert.ok((await pWaiter2).has('BTCUSDT'));
  assert.equal(calls, 2);
  releaseSlow();
});

test('P0-1/P1-6/P1-7/P2-18/P2-20 Bitget：拒单载荷冲突降级 uncertain，撤单归属冲突抛 OrderOwnerConflict，计划委托分页入 openOrders，IP 严格校验与账户文件有界读取', async () => {
  // P0-1: REJECTED_CODES / denied / timestamp 拒单若夹带 data.orderId、异单 clientOid 或额外顶层字段，一律降级 uncertain
  for (const body of [
    { code: '40762', msg: 'exceeds balance', requestTime: START, data: { orderId: '88801' } },
    { code: '40762', msg: 'exceeds balance', requestTime: START, data: { clientOid: 'foreignoid' } },
    { code: '40009', msg: 'sign signature error', requestTime: START, data: { orderId: '88802' } },
    { code: '40762', msg: 'exceeds balance', requestTime: START, data: null, extra: 'unexpected' },
  ]) {
    const { venue, connector } = setup();
    venue.queue('/api/v2/mix/order/place-order', () => json(body, 400));
    await assert.rejects(connector.place(binding(), order(), send()), kind('uncertain'), JSON.stringify(body));
  }
  // 撤单拒单 22001 若夹带 data.orderId 也必须降级 uncertain
  {
    const { venue, connector } = setup();
    venue.queue('/api/v2/mix/order/cancel-order', () => json({ code: '22001', msg: 'No order to cancel', requestTime: START, data: { orderId: '88803' } }, 400));
    await assert.rejects(connector.cancel(binding(), order(), send()), kind('uncertain'));
  }

  // P1-6: 撤单回执带异单 clientOid 时必须先抛 OrderOwnerConflict，而非降级 uncertain
  {
    const { venue, connector } = setup();
    venue.queue('/api/v2/mix/order/cancel-order', () => venue.ok({ orderId: '1001', clientOid: 'foreignoid999' }));
    await assert.rejects(
      connector.cancel(binding(), order(), { ...send(), remoteId: '1001' }),
      err => err instanceof OrderOwnerConflict && err.kind === 'uncertain',
    );
  }

  // P1-7: orders-plan-pending 分页（>100 条 + 多 planType）全部纳入 openOrders，游标卡死报错
  {
    const { venue, connector } = setup();
    for (let i = 0; i < 120; i++) venue.planPending.push({ symbol: 'ETHUSDT', orderId: String(9000 + i), planType: 'normal_plan' });
    venue.planPending.push({ symbol: 'ETHUSDT', orderId: '9999', planType: 'profit_loss' });
    venue.planPending.push({ symbol: 'ETHUSDT', orderId: '9998', planType: 'track_plan' });
    const snap = await connector.account(binding(), ['ETHUSDT'], { signal: signal() });
    assert.equal(snap.openOrders.length, 122);
    assert.ok(snap.openOrders.some(item => item.remoteId === 'plan-9999'));
    assert.ok(snap.openOrders.some(item => item.remoteId === 'plan-9998'));

    // 计划委托翻页游标卡死 -> read-failed
    const stuck = setup();
    const page100 = Array.from({ length: 100 }, (_, i) => ({ symbol: 'ETHUSDT', orderId: String(8000 + i), planType: 'normal_plan' }));
    stuck.venue.queue('/api/v2/mix/order/orders-plan-pending', () => stuck.venue.ok({ entrustedList: page100, endId: '8000' }));
    stuck.venue.queue('/api/v2/mix/order/orders-plan-pending', () => stuck.venue.ok({ entrustedList: page100, endId: '8000' }));
    await assert.rejects(stuck.connector.account(binding(), ['ETHUSDT'], { signal: signal() }), kind('read-failed', /重复|不前进/));
  }

  // P2-20: uTime 为 '0' 或 '' 时回落到 cTime
  {
    const { venue, connector } = setup();
    venue.addOrder('1005', { uTime: '0', cTime: String(START - 777) });
    venue.addFill('1005', 't5', '0.5', '3000.5');
    const report = await connector.query(binding(), order(), { signal: signal(), remoteId: '1005' });
    assert.equal(report?.updatedAt, START - 777);
  }

  // P2-18: Bitget API Key IP 白名单严格 net.isIP 校验，拒绝空值/通配符/非法 IP
  const credentials = { apiKey: API_KEY, apiSecret: SECRET, passphrase: PASSPHRASE };
  for (const badIps of ['', '*', '0.0.0.0/0', '::/0', '203.0.113.7,', '203.0.113.7,not-an-ip', '203.0.113.0/24']) {
    const venue = new FakeBitget();
    venue.info = { ...venue.info, ips: badIps };
    const req = createBitgetSignedGet({ fetchImpl: venue.fetch, now: () => venue.clock });
    await assert.rejects(
      verifyBitgetAccount(req, credentials, signal()),
      err => err instanceof BitgetAccountDenied && /IP/.test(err.message),
      `ips=${JSON.stringify(badIps)}`,
    );
  }
  // 合法 IPv4/IPv6 逗号列表放行
  {
    const venue = new FakeBitget();
    venue.info = { ...venue.info, ips: '203.0.113.7, 2001:db8::1' };
    const req = createBitgetSignedGet({ fetchImpl: venue.fetch, now: () => venue.clock });
    const res = await verifyBitgetAccount(req, credentials, signal());
    assert.equal(res.userId, USER_ID);
  }
});

test('P2-18 venue-account-store（POSIX）：超大账户文件有界拒绝，remove 前文件被并发替换返回 409 不误删新文件', posix, async () => {
  const ctx = accountSetup();
  const account = ctx.create();
  try {
    await account.update(credentialsBody());
    // 1) 超大文件（>8192 字节）在有界读取路径上被忽略
    const huge = `${' '.repeat(9000)}${readFileSync(ctx.file, 'utf8')}`;
    writeFileSync(ctx.file, huge, { mode: 0o600 });
    assert.equal(account.credentials(), null);
    assert.match(account.view().error, /过大|不是普通文件/);

    // 2) 重新写入有效文件并在 beforeChange 回调中模拟外部并发替换文件：remove() 必须返回 409 且保留新文件
    unlinkSync(ctx.file);
    ctx.state.clock += 5_000;
    await account.update(credentialsBody());
    let mutateOnBeforeChange = false;
    const ctx2 = accountSetup({
      beforeChange: () => {
        if (!mutateOnBeforeChange) return;
        const next = JSON.parse(readFileSync(ctx2.file, 'utf8')) as Row;
        writeFileSync(ctx2.file, JSON.stringify({ ...next, apiSecret: OTHER_SECRET, credentialVersion: 99 }), { mode: 0o600 });
      },
    });
    const acc2 = ctx2.create();
    try {
      await acc2.update(credentialsBody());
      mutateOnBeforeChange = true;
      await assert.rejects(acc2.remove({}), contract(409, 'bitget_account_changed'));
      assert.equal(existsSync(ctx2.file), true, '文件已被并发替换时绝不可误删新文件');
      assert.equal((JSON.parse(readFileSync(ctx2.file, 'utf8')) as Row).apiSecret, OTHER_SECRET);
    } finally { acc2.stop(); ctx2.cleanup(); }
  } finally { account.stop(); ctx.cleanup(); }
});
