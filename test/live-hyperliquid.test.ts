// Hyperliquid 连接器与账户文件（docs/native-spread.md《Hyperliquid 场所》）对替身交易所的测试：下单应答分类、查单与逐笔成交核对、
// 撤单、账户与持仓、授权核对、凭据文件的保存、移除、吊销与版本只升不降。不访问网络。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { addressOf } from '../src/core/secp256k1.ts';
import { OrderOwnerConflict, VenueError, type OrderRequest } from '../src/connector.ts';
import { ContractError, type AccountBinding } from '../src/contracts.ts';
import { exchange } from '../src/live/http.ts';
import { createHlXyzConnector, createHyperliquidConnector, fromCloid, toCloid } from '../src/live/hyperliquid.ts';
import { HL_XYZ_ACCOUNT_FILE, HYPERLIQUID_ACCOUNT_FILE, HyperliquidAgentDenied, createHlXyzAccount, createHyperliquidAccount, verifyHyperliquidAgent, type HyperliquidAccountTarget, type HyperliquidKey } from '../src/live/hyperliquid-account.ts';
import { createHyperliquidMarket, createHyperliquidXyzVenueMarket, hlXyzCoinOf, hyperliquidCoinOf, hyperliquidInstrument, hyperliquidMarketPrice, hyperliquidPriceValid, hyperliquidTick } from '../src/live/hyperliquid-market.ts';
import { actionHash, signL1Action, type PackValue } from '../src/live/hyperliquid-signing.ts';
import { PreflightError } from '../src/live/permissions.ts';
import { syncHyperliquidAccount } from '../src/service/main.ts';

type Row = Record<string, unknown>;
const PRIVATE_KEY = `0x${'11'.repeat(32)}`, OTHER_KEY = `0x${'22'.repeat(32)}`;
const AGENT = addressOf(PRIVATE_KEY).toLowerCase(), OTHER_AGENT = addressOf(OTHER_KEY).toLowerCase();
const ACCOUNT = `0x${'ab'.repeat(20)}`, SUB = `0x${'cd'.repeat(20)}`;
const CLIENT_ID = 'pa1-0123456789abcdef01234567-0', CLOID = '0xa10123456789abcdef012345670fffff';
const START = 1_800_000_000_000;

const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const text = (body: string, status: number): Response => new Response(body, { status, headers: { 'content-type': 'text/plain' } });

class FakeHyperliquid {
  clock = START;
  skew = 0;
  calls: { url: string; body: Row }[] = [];
  /** 下一次 /exchange 的应答；空了就按 `orders` 自动应答。 */
  exchangeReplies: ((body: Row) => Response)[] = [];
  /** 按 info 的 type 排队的一次性应答。 */
  infoReplies = new Map<string, ((body: Row) => Response)[]>();
  orders = new Map<string, Row>();
  fills: Row[] = [];
  openOrders: Record<string, Row[]> = { '': [], io: [] };
  states: Record<string, Row> = {
    '': { marginSummary: { accountValue: '1000.5', totalMarginUsed: '120' }, crossMaintenanceMarginUsed: '30', withdrawable: '800.25', assetPositions: [] },
    io: { marginSummary: { accountValue: '200', totalMarginUsed: '20' }, crossMaintenanceMarginUsed: '5', withdrawable: '150', assetPositions: [] },
  };
  roles = new Map<string, Row>([[AGENT, { role: 'agent', data: { user: ACCOUNT } }], [ACCOUNT, { role: 'user' }], [SUB, { role: 'subAccount', data: { master: ACCOUNT } }]]);
  extraAgents: Row[] = [{ address: AGENT, name: 'platform', validUntil: START + 90 * 86_400_000 }];
  book: Record<string, { bid: string; ask: string }> = { BTC: { bid: '65000', ask: '65001' }, ETH: { bid: '3000.4', ask: '3000.5' }, 'io:NVDA': { bid: '130.1', ask: '130.2' } };
  universe: Record<string, Row[]> = {
    '': [{ name: 'BTC', szDecimals: 5, maxLeverage: 40 }, { name: 'ETH', szDecimals: 4, maxLeverage: 25 }, { name: 'OLD', szDecimals: 1, isDelisted: true }],
    io: [{ name: 'io:AAPL', szDecimals: 3, maxLeverage: 10 }, { name: 'io:NVDA', szDecimals: 3, maxLeverage: 10, onlyIsolated: true }],
  };
  marks: Record<string, string> = { BTC: '65000.5', ETH: '3000.45', OLD: '1', 'io:AAPL': '210.5', 'io:NVDA': '130.15' };

  count(url: 'info' | 'exchange', type?: string): number { return this.calls.filter(call => call.url === url && (type === undefined || (url === 'info' ? call.body.type : (call.body.action as Row).type) === type)).length; }
  last(url: 'info' | 'exchange', type?: string): Row { return this.calls.filter(call => call.url === url && (type === undefined || (url === 'info' ? call.body.type : (call.body.action as Row).type) === type)).at(-1)!.body; }
  queueInfo(type: string, reply: (body: Row) => Response): void { this.infoReplies.set(type, [...(this.infoReplies.get(type) ?? []), reply]); }
  /** 登记一笔交易所里的委托；`remaining` 是未成交数量。 */
  addOrder(oid: number, overrides: Row = {}, status = 'filled', remaining = '0'): void {
    this.orders.set(String(oid), { order: { coin: 'ETH', side: 'B', limitPx: '3000.5', sz: remaining, oid, timestamp: this.clock - 1_000, origSz: '0.5', cloid: CLOID, ...overrides }, status, statusTimestamp: this.clock - 900 });
  }
  addFill(oid: number, tid: number, sz: string, px: string, coin = 'ETH'): void { this.fills.push({ coin, oid, tid, sz, px, time: this.clock - 950 }); }

  fetch = async (url: string, init: RequestInit): Promise<Response> => {
    assert.equal(init.method, 'POST');
    assert.equal(init.redirect, 'error');
    const body = JSON.parse(init.body as string) as Row;
    if (url === 'https://api.hyperliquid.xyz/exchange') {
      this.calls.push({ url: 'exchange', body });
      const scripted = this.exchangeReplies.shift();
      if (scripted) return scripted(body);
      return json({ status: 'ok', response: { type: (body.action as Row).type === 'order' ? 'order' : 'cancel', data: { statuses: [(body.action as Row).type === 'order' ? { resting: { oid: 77 } } : 'success'] } } });
    }
    assert.equal(url, 'https://api.hyperliquid.xyz/info');
    this.calls.push({ url: 'info', body });
    const scripted = this.infoReplies.get(body.type as string)?.shift();
    if (scripted) return scripted(body);
    const dex = typeof body.dex === 'string' ? body.dex : '';
    switch (body.type) {
      case 'perpDexs': return json([null, { name: 'xyz' }, { name: 'io' }]);
      case 'metaAndAssetCtxs': return json([{ universe: this.universe[dex], collateralToken: 0 }, this.universe[dex]!.map(row => ({ markPx: this.marks[row.name as string], oraclePx: this.marks[row.name as string], midPx: this.marks[row.name as string], funding: '0.0000125', openInterest: '1000' }))]);
      case 'l2Book': {
        const book = this.book[body.coin as string];
        if (!book) return json(null);
        return json({ coin: body.coin, time: this.clock + this.skew - 250, levels: [[{ px: book.bid, sz: '3', n: 2 }], [{ px: book.ask, sz: '4', n: 1 }]] });
      }
      case 'orderStatus': {
        assert.match(body.user as string, /^0x[0-9a-f]{40}$/);
        const found = typeof body.oid === 'number' ? this.orders.get(String(body.oid)) : [...this.orders.values()].find(row => (row.order as Row).cloid === body.oid);
        return json(found ? { status: 'order', order: found } : { status: 'unknownOid' });
      }
      case 'userFillsByTime': return json(this.fills.filter(row => (row.time as number) >= (body.startTime as number) && (row.time as number) <= (body.endTime as number)));
      case 'frontendOpenOrders': return json(this.openOrders[dex]);
      case 'clearinghouseState': return json(this.states[dex]);
      case 'userRole': return json(this.roles.get(body.user as string) ?? { role: 'missing' });
      case 'extraAgents': return json(this.extraAgents);
      case 'webData2': return json({ user: body.user, agentAddress: null, agentValidUntil: null });
      default: return json(null, 500);
    }
  };
}

const key = (overrides: Partial<HyperliquidKey> = {}): HyperliquidKey => ({ address: ACCOUNT, privateKey: PRIVATE_KEY, credentialVersion: 1, validUntil: START + 90 * 86_400_000, ...overrides });
const binding = (overrides: Partial<AccountBinding> = {}): AccountBinding => ({ venue: 'hyperliquid', environment: 'mainnet', accountId: ACCOUNT, accountMode: 'one-way', credentialVersion: 1, ...overrides });
const order = (overrides: Partial<OrderRequest> = {}): OrderRequest => ({
  clientOrderId: CLIENT_ID, symbol: 'ETHUSDT', side: 'buy', positionSide: 'long', quantity: '0.5', type: 'limit', limitPrice: '3000.5', timeInForce: 'ioc', reduceOnly: false, ...overrides,
});
const signal = () => new AbortController().signal;
const send = (beforeSend: () => void = () => undefined) => ({ signal: signal(), beforeSend });
const kind = (expected: string, pattern?: RegExp) => (error: unknown) => error instanceof VenueError && error.kind === expected && (!pattern || pattern.test(error.message));
function setup(current: () => HyperliquidKey | null = () => key()) {
  const venue = new FakeHyperliquid();
  return { venue, connector: createHyperliquidConnector({ credentials: current, fetchImpl: venue.fetch, now: () => venue.clock }) };
}
const filledReply = (oid: number, totalSz: string, avgPx: string) => () => json({ status: 'ok', response: { type: 'order', data: { statuses: [{ filled: { oid, totalSz, avgPx } }] } } });

for (const body of [{ status: 'unknownOid', order: { oid: 7 } }]) {
  test(`原号证据 Hyperliquid：损坏或矛盾的查单结果不能算查无 ${JSON.stringify(body)}`, async () => {
    const { venue, connector } = setup();
    venue.queueInfo('orderStatus', () => json(body));
    await assert.rejects(connector.query(binding(), order(), { signal: signal() }), kind('read-failed'));
  });
}

test('Hyperliquid 自编号：执行器订单号可逆映射，补单序号保留，其他格式不认', () => {
  assert.equal(toCloid(CLIENT_ID), CLOID);
  assert.equal(fromCloid(CLOID), CLIENT_ID);
  for (const id of ['pa1-0123456789abcdef01234567-1', 'pa1-0123456789abcdef01234567-0r1', 'pa1-fedcba9876543210fedcba98-1r12', 'pa1-0123456789abcdef01234567-0r999']) {
    const cloid = toCloid(id);
    assert.match(cloid!, /^0x[0-9a-f]{32}$/);
    assert.equal(fromCloid(cloid!), id);
  }
  assert.notEqual(toCloid('pa1-0123456789abcdef01234567-0r1'), toCloid('pa1-0123456789abcdef01234567-0r10'));
  for (const id of ['pa1-0123456789abcdef01234567-2', 'pa1-0123456789ABCDEF01234567-0', 'pa1-0123456789abcdef01234567-0r1000', 'x', '']) assert.equal(toCloid(id), null);
  for (const cloid of [`0x${'0'.repeat(32)}`, '0xa10123456789abcdef012345672fffff', '0xa10123456789abcdef012345670ffff', 'a10123456789abcdef012345670fffff00']) assert.equal(fromCloid(cloid), null);
});

test('Hyperliquid 价格规则：5 位有效数字与 6 − szDecimals 位小数，保护限价落在 5% 带内且合规', () => {
  assert.equal(hyperliquidPriceValid('3000.5', 4), true);
  assert.equal(hyperliquidPriceValid('3000.55', 4), false);
  assert.equal(hyperliquidPriceValid('123456', 4), true, '整数恒可');
  assert.equal(hyperliquidPriceValid('0.012345', 0), true);
  assert.equal(hyperliquidPriceValid('0.0123456', 0), false);
  assert.equal(hyperliquidPriceValid('1.234', 4), false, '小数位超过 6 − szDecimals');
  for (const bad of ['0', '-1', '1.50', '01', '1e3', '', ' 1']) assert.equal(hyperliquidPriceValid(bad, 0), false, bad);
  assert.equal(hyperliquidTick('3000.45', 4), '0.1');
  assert.equal(hyperliquidTick('65000', 5), '1');
  assert.equal(hyperliquidTick('0.5', 0), '0.00001');
  assert.equal(hyperliquidTick('1.5', 4), '0.01', '有效数字允许更细时由小数位上限封顶');
  for (const [side, touch, decimals] of [['buy', '3000.5', 4], ['sell', '3000.4', 4], ['buy', '65001', 5], ['sell', '0.99991', 0], ['buy', '9.9999', 2], ['sell', '10.001', 2]] as const) {
    const price = hyperliquidMarketPrice(side, touch, decimals), ratio = Number(price) / Number(touch);
    assert.equal(hyperliquidPriceValid(price, decimals), true, `${side} ${touch} → ${price}`);
    if (side === 'buy') assert.ok(ratio > 1.04 && ratio <= 1.05 + 1e-12, `${touch} → ${price}`);
    else assert.ok(ratio < 0.96 && ratio >= 0.95 - 1e-12, `${touch} → ${price}`);
  }
  assert.throws(() => hyperliquidMarketPrice('sell', '0', 0));
});

test('Hyperliquid 合约解析：加密走主盘，股票只认已核对的 io 盘合约，不退到主盘同名合约', async () => {
  assert.deepEqual(hyperliquidCoinOf('ETHUSDT'), { base: 'ETH', coin: 'ETH', dex: '', assetClass: 'crypto' });
  assert.deepEqual(hyperliquidCoinOf('NVDAUSDT'), { base: 'NVDA', coin: 'io:NVDA', dex: 'io', assetClass: 'equity' });
  assert.equal(hyperliquidCoinOf('TSLAUSDT'), null, '已知股票但 io 盘没有核对过的合约');
  assert.equal(hyperliquidCoinOf('ETHUSDC'), null);
  const venue = new FakeHyperliquid(), market = createHyperliquidMarket({ fetchImpl: venue.fetch, now: () => venue.clock });
  const eth = await market.contract('ETHUSDT', signal()), nvda = await market.contract('NVDAUSDT', signal());
  assert.equal(eth.asset, 1);
  assert.equal(nvda.asset, 100_000 + 2 * 10_000 + 1, 'HIP-3 资产编号按 perpDexs 里的序号算');
  assert.equal(nvda.onlyIsolated, true);
  const instrument = hyperliquidInstrument(eth);
  assert.deepEqual([instrument.venue, instrument.settleAsset, instrument.contractSize, instrument.quantityStep, instrument.tickSize, instrument.minNotional], ['hyperliquid', 'USDC', '1', '0.0001', '0.1', '10']);
  assert.equal(hyperliquidInstrument(nvda).assetClass, 'equity');
  await assert.rejects(market.contract('OLDUSDT', signal()), /已下架/);
  // 保证金不是 USDC 的盘不接。
  venue.queueInfo('metaAndAssetCtxs', () => json([{ universe: venue.universe.io, collateralToken: 235 }, venue.universe.io!.map(() => ({ markPx: '1' }))]));
  const fresh = createHyperliquidMarket({ fetchImpl: venue.fetch, now: () => venue.clock });
  await assert.rejects(fresh.contract('NVDAUSDT', signal()), /保证金不是 USDC/);
  // 盘口交叉或空边不采信。
  venue.queueInfo('l2Book', body => json({ coin: body.coin, time: venue.clock, levels: [[{ px: '10', sz: '1' }], [{ px: '10', sz: '1' }]] }));
  await assert.rejects(market.book('ETH', signal()), /交叉/);
  venue.queueInfo('l2Book', body => json({ coin: body.coin, time: venue.clock, levels: [[], [{ px: '10', sz: '1' }]] }));
  await assert.rejects(market.book('ETH', signal()), /为空/);
});

test('Hyperliquid 下单：IOC 限价全部成交直接成报告，请求带 expiresAfter 且签名覆盖它', async () => {
  const { venue, connector } = setup();
  venue.exchangeReplies.push(filledReply(9001, '0.5', '3000.2'));
  let gated = 0;
  const report = await connector.place(binding(), order(), send(() => { gated++; }));
  assert.deepEqual(report, { clientOrderId: CLIENT_ID, symbol: 'ETHUSDT', side: 'buy', quantity: '0.5', remoteId: '9001', filledQuantity: '0.5', averagePrice: '3000.2', status: 'filled', terminal: true, updatedAt: venue.clock });
  assert.equal(gated, 1);
  assert.equal(venue.count('exchange'), 1);
  const sent = venue.last('exchange');
  assert.deepEqual(sent.action, { type: 'order', orders: [{ a: 1, b: true, p: '3000.5', s: '0.5', r: false, t: { limit: { tif: 'Ioc' } }, c: CLOID }], grouping: 'na' });
  assert.equal(sent.nonce, venue.clock);
  assert.equal(sent.expiresAfter, venue.clock + 30_000);
  assert.equal(sent.vaultAddress, null);
  assert.deepEqual(sent.signature, signL1Action(sent.action as PackValue, sent.nonce as number, PRIVATE_KEY, true, undefined, sent.expiresAfter as number));
  // expiresAfter 进了动作哈希：不带它的哈希不同。
  assert.notDeepEqual(actionHash(sent.action as PackValue, sent.nonce as number, undefined, sent.expiresAfter as number), actionHash(sent.action as PackValue, sent.nonce as number));
  assert.equal(JSON.stringify(venue.calls).includes(PRIVATE_KEY.slice(2)), false, '私钥不出现在任何请求里');
  // 同一毫秒里再发一笔，nonce 递增。
  venue.exchangeReplies.push(filledReply(9002, '0.5', '3000.2'));
  await connector.place(binding(), order({ clientOrderId: 'pa1-0123456789abcdef01234567-1' }), send());
  assert.equal(venue.last('exchange').nonce, venue.clock + 1);
  assert.equal(connector.capabilities.requestValidityMs, 45_000);
});

test('Hyperliquid 下单：子账户的签名与请求体都带子账户地址；HIP-3 合约用盘内资产编号', async () => {
  const { venue, connector } = setup(() => key({ address: SUB, master: ACCOUNT }));
  venue.exchangeReplies.push(filledReply(9100, '2', '130.2'));
  await connector.place(binding({ accountId: SUB }), order({ symbol: 'NVDAUSDT', quantity: '2', limitPrice: '130.2' }), { ...send(), expectedAssetClass: 'equity' });
  const sent = venue.last('exchange');
  assert.equal(sent.vaultAddress, SUB);
  assert.equal(((sent.action as Row).orders as Row[])[0]!.a, 120_001);
  assert.deepEqual(sent.signature, signL1Action(sent.action as PackValue, sent.nonce as number, PRIVATE_KEY, true, SUB, sent.expiresAfter as number));
  assert.notDeepEqual(sent.signature, signL1Action(sent.action as PackValue, sent.nonce as number, PRIVATE_KEY, true, undefined, sent.expiresAfter as number));
});

test('Hyperliquid 下单：对冲腿读盘口按 5% 保护价发 IOC；部分成交与挂单只记受理', async () => {
  const { venue, connector } = setup();
  venue.exchangeReplies.push(filledReply(9200, '0.2', '3000.5'));
  const partial = await connector.place(binding(), order({ type: 'market', limitPrice: null }), send());
  assert.deepEqual([partial.status, partial.terminal, partial.filledQuantity, partial.averagePrice, partial.remoteId], ['acknowledged', false, '0', null, '9200']);
  const buy = ((venue.last('exchange').action as Row).orders as Row[])[0]!;
  assert.equal(buy.p, hyperliquidMarketPrice('buy', '3000.5', 4));
  assert.deepEqual(buy.t, { limit: { tif: 'Ioc' } });
  const resting = await connector.place(binding(), order({ clientOrderId: 'pa1-0123456789abcdef01234567-1', type: 'market', limitPrice: null, side: 'sell', positionSide: 'long', reduceOnly: true }), send());
  assert.deepEqual([resting.status, resting.terminal, resting.remoteId], ['acknowledged', false, '77']);
  const sell = ((venue.last('exchange').action as Row).orders as Row[])[0]!;
  assert.deepEqual([sell.b, sell.r, sell.p], [false, true, hyperliquidMarketPrice('sell', '3000.4', 4)]);
});

test('Hyperliquid 下单应答分类：明确拒绝是 rejected，读不懂、超量与 5xx 是 uncertain', async () => {
  const unmatched = (asset: number) => `Order could not immediately match against any resting orders. asset=${asset}`;
  const statusReply = (status: Row) => () => json({ status: 'ok', response: { type: 'order', data: { statuses: [status] } } });
  const cases: [string, () => Response, string, RegExp?, 'price_moved'?][] = [
    ['整体 err', () => json({ status: 'err', response: 'User or API Wallet 0x1234567890abcdef1234567890abcdef12345678 does not exist.' }), 'rejected', /0x…/],
    ['本合约 IOC 未成交', statusReply({ error: unmatched(1) }), 'rejected', /immediately match/, 'price_moved'],
    ['单笔 IOC 未成交', statusReply({ error: 'Order could not immediately match against any resting orders.' }), 'rejected', /immediately match/, 'price_moved'],
    ['其他合约 IOC 未成交', statusReply({ error: unmatched(0) }), 'uncertain'],
    ['未成交说明带有额外信息', statusReply({ error: `${unmatched(1)} unknown` }), 'rejected'],
    ['同时存在挂单信息', statusReply({ error: unmatched(1), resting: { oid: 1 } }), 'uncertain'],
    ['同时存在成交信息', statusReply({ error: unmatched(1), filled: { oid: 1, totalSz: '0.5', avgPx: '3000' } }), 'uncertain'],
    ['外层混有成交', () => json({ status: 'ok', response: { type: 'order', data: { statuses: [{ error: unmatched(1) }], filled: { oid: 1, totalSz: '0.5', avgPx: '3000' } } } }), 'uncertain'],
    ['整体拒绝混有挂单', () => json({ status: 'err', response: unmatched(1), resting: { oid: 1 } }), 'uncertain'],
    ['HTTP 422 携带成交体', () => json({ status: 'ok', response: { type: 'order', data: { statuses: [{ filled: { oid: 1, totalSz: '0.5', avgPx: '3000' } }] } } }, 422), 'uncertain'],
    ['HTTP 429 纯文本', () => text('rate limited', 429), 'uncertain', /HTTP 429/],
    ['HTTP 422 纯文本', () => text('Failed to deserialize the JSON body', 422), 'uncertain'],
    ['HTTP 400 JSON', () => json({ error: 'bad' }, 400), 'rejected'],
    ['HTTP 500', () => text('upstream', 500), 'uncertain'],
    ['HTTP 502 JSON', () => json({ status: 'ok' }, 502), 'uncertain'],
    ['HTTP 502 拒单文本', () => json({ status: 'err', response: unmatched(1) }, 502), 'uncertain'],
    ['200 但结构不对', () => json({ status: 'ok', response: { type: 'cancel', data: { statuses: ['success'] } } }), 'uncertain'],
    ['200 但两条状态', () => json({ status: 'ok', response: { type: 'order', data: { statuses: [{ resting: { oid: 1 } }, { resting: { oid: 2 } }] } } }), 'uncertain'],
    ['200 纯文本', () => text('ok', 200), 'uncertain'],
    ['状态认不出', () => json({ status: 'ok', response: { type: 'order', data: { statuses: [{ waitingForFill: { oid: 3 } }] } } }), 'uncertain'],
    ['成交量超过委托量', filledReply(5, '0.6', '3000'), 'uncertain', /超过委托数量/],
    ['全成但没有均价', () => json({ status: 'ok', response: { type: 'order', data: { statuses: [{ filled: { oid: 5, totalSz: '0.5' } }] } } }), 'uncertain'],
  ];
  for (const [name, reply, expected, pattern, reasonCode] of cases) {
    const { venue, connector } = setup();
    venue.exchangeReplies.push(reply);
    await assert.rejects(connector.place(binding(), order(), send()),
      (error: unknown) => error instanceof VenueError && kind(expected, pattern)(error) && error.reasonCode === reasonCode, name);
    assert.equal(venue.count('exchange'), 1, `${name}：不重发`);
  }
  // 错误说明不带控制字符与完整地址。
  const { venue, connector } = setup();
  venue.exchangeReplies.push(() => json({ status: 'err', response: `bad\n\u0000 ${ACCOUNT}` }));
  await assert.rejects(connector.place(binding(), order(), send()), (error: unknown) => error instanceof VenueError && !error.message.includes(ACCOUNT) && !/[\x00-\x1f]/.test(error.message));
  // 网络失败：结果未知。
  const broken = setup();
  const failing = createHyperliquidConnector({ credentials: () => key(), now: () => broken.venue.clock, fetchImpl: async (url, init) => { if (url.endsWith('/exchange')) throw new TypeError('socket hang up'); return broken.venue.fetch(url, init); } });
  await assert.rejects(failing.place(binding(), order(), send()), kind('uncertain'));
});

test('Hyperliquid 下单：发送前的任何不成立都是 not-sent，且没有请求到达交易所', async () => {
  const refuse = async (name: string, run: (ctx: ReturnType<typeof setup>) => Promise<unknown>, pattern?: RegExp, current?: () => HyperliquidKey | null) => {
    const ctx = setup(current);
    await assert.rejects(run(ctx), kind('not-sent', pattern), name);
    assert.equal(ctx.venue.count('exchange'), 0, name);
  };
  await refuse('发送门控抛错', ({ connector }) => connector.place(binding(), order(), send(() => { throw new Error('租约已失效'); })));
  await refuse('没有凭据', ({ connector }) => connector.place(binding(), order(), send()), /未配置/, () => null);
  await refuse('凭据读取抛错', ({ connector }) => connector.place(binding(), order(), send()), /不可用/, () => { throw new Error('boom'); });
  await refuse('凭据版本不符', ({ connector }) => connector.place(binding({ credentialVersion: 2 }), order(), send()), /已更换/);
  await refuse('账户不符', ({ connector }) => connector.place(binding({ accountId: SUB }), order(), send()), /已更换/);
  await refuse('不是 mainnet', ({ connector }) => connector.place(binding({ environment: 'testnet' as AccountBinding['environment'] }), order(), send()));
  await refuse('GTC 限价', ({ connector }) => connector.place(binding(), order({ timeInForce: 'gtc' }), send()), /只支持 IOC/);
  await refuse('FOK 限价', ({ connector }) => connector.place(binding(), order({ timeInForce: 'fok' }), send()), /只支持 IOC/);
  await refuse('限价单没标 IOC', ({ connector }) => connector.place(binding(), order({ timeInForce: undefined }), send()), /只支持 IOC/);
  await refuse('市价单带价格', ({ connector }) => connector.place(binding(), order({ type: 'market' }), send()), /只支持 IOC/);
  await refuse('价格超过 5 位有效数字', ({ connector }) => connector.place(binding(), order({ limitPrice: '3000.55' }), send()), /价格精度/);
  await refuse('数量不是步长整数倍', ({ connector }) => connector.place(binding(), order({ quantity: '0.50001' }), send()), /数量步长/);
  await refuse('方向与只减仓不一致', ({ connector }) => connector.place(binding(), order({ positionSide: 'short' }), send()), /仓位方向/);
  await refuse('客户订单号不认', ({ connector }) => connector.place(binding(), order({ clientOrderId: 'manual-1' }), send()), /客户订单号/);
  await refuse('没有核对过的合约', ({ connector }) => connector.place(binding(), order({ symbol: 'TSLAUSDT' }), send()), /不是可执行合约/);
  await refuse('已下架', ({ connector }) => connector.place(binding(), order({ symbol: 'OLDUSDT', quantity: '1', limitPrice: '1' }), send()), /已下架/);
  await refuse('持仓模式不符', ({ connector }) => connector.place(binding(), order(), { ...send(), positionMode: 'hedge' }), /持仓模式/);
  await refuse('合约类别与预览不符', ({ connector }) => connector.place(binding(), order(), { ...send(), expectedAssetClass: 'equity' }), /合约类别/);
  await refuse('本机时钟偏差过大', ({ venue, connector }) => { venue.skew = 20_000; return connector.place(binding(), order(), send()); }, /时钟/);
  await refuse('对冲腿读不到盘口', ({ venue, connector }) => {
    venue.queueInfo('l2Book', body => json({ coin: body.coin, time: venue.clock, levels: [[{ px: '65000', sz: '1' }], [{ px: '65001', sz: '1' }]] }));
    venue.queueInfo('l2Book', () => json(null, 500));
    return connector.place(binding(), order({ type: 'market', limitPrice: null }), send());
  });
  // 凭据在签名后、发送前被换掉：不发。
  const gate = setup();
  let reads = 0;
  const flipping = createHyperliquidConnector({ fetchImpl: gate.venue.fetch, now: () => gate.venue.clock, credentials: () => (++reads >= 2 ? key({ privateKey: OTHER_KEY }) : key()) });
  await assert.rejects(flipping.place(binding(), order(), send()), kind('not-sent'));
  assert.equal(gate.venue.count('exchange'), 0);
});

test('Hyperliquid 查单：只有 unknownOid 才算查无；成交量须与逐笔成交合计一致', async () => {
  const { venue, connector } = setup();
  assert.equal(await connector.query(binding(), order(), { signal: signal() }), null);
  assert.equal(venue.last('info', 'orderStatus').oid, CLOID, '没有交易所编号时按自编号查');

  // IOC 部分成交后撤销：成交量取委托量减剩余量，均价按逐笔成交加权。
  venue.addOrder(9001, {}, 'iocCancelRejected', '0.2');
  venue.addFill(9001, 1, '0.1', '3000.1');
  venue.addFill(9001, 2, '0.2', '3000.4');
  venue.addFill(8888, 3, '5', '1');
  const partial = await connector.query(binding(), order(), { signal: signal(), remoteId: '9001' });
  assert.deepEqual(partial, { clientOrderId: CLIENT_ID, remoteId: '9001', symbol: 'ETHUSDT', side: 'buy', quantity: '0.5', filledQuantity: '0.3', averagePrice: '3000.3', status: 'canceled', terminal: true, updatedAt: venue.clock - 900 });
  assert.equal(venue.last('info', 'orderStatus').oid, 9001);
  const fillsRequest = venue.last('info', 'userFillsByTime');
  assert.deepEqual([fillsRequest.user, fillsRequest.aggregateByTime, fillsRequest.startTime, fillsRequest.endTime], [ACCOUNT, false, venue.clock - 6_000, venue.clock + 4_100]);

  // 成交索引滞后（合计对不上）：读取失败，不采信任何一边。
  venue.fills.pop(); venue.fills.pop();
  await assert.rejects(connector.query(binding(), order(), { signal: signal(), remoteId: '9001' }), kind('read-failed', /逐笔成交合计不一致/));
  venue.addFill(9001, 2, '0.2', '3000.4');

  const variants: [string, () => void, string, RegExp?][] = [
    ['成交编号重复', () => { venue.addFill(9001, 2, '0.2', '3000.4'); }, 'read-failed', /重复/],
    ['成交合约不符', () => { venue.fills.at(-1)!.coin = 'BTC'; }, 'read-failed', /合约/],
  ];
  for (const [name, mutate, expected, pattern] of variants) {
    const saved = venue.fills.map(row => ({ ...row }));
    mutate();
    await assert.rejects(connector.query(binding(), order(), { signal: signal(), remoteId: '9001' }), kind(expected, pattern), name);
    venue.fills = saved;
  }
  const shapes: [string, Row, string, string, string, RegExp?][] = [
    ['数量与请求不符', { origSz: '0.6' }, 'canceled', '0.2', 'read-failed', /数量/],
    ['方向不符', { side: 'A' }, 'canceled', '0.2', 'read-failed'],
    ['合约不符', { coin: 'BTC' }, 'canceled', '0.2', 'read-failed'],
    ['别人的自编号', { cloid: '0xa1ffffffffffffffffffffffff0fffff' }, 'canceled', '0.2', 'read-failed'],
    ['剩余量超过委托量', { }, 'canceled', '0.7', 'read-failed'],
    ['状态认不出', { }, 'pendingReview', '0.2', 'read-failed', /无法识别/],
    ['标成全成却有剩余', { }, 'filled', '0.2', 'read-failed', /仍有剩余/],
  ];
  for (const [name, overrides, status, remaining, expected, pattern] of shapes) {
    venue.addOrder(9001, overrides, status, remaining);
    await assert.rejects(connector.query(binding(), order(), { signal: signal(), remoteId: '9001' }), kind(expected, pattern), name);
  }
  // 交易所编号与请求的不一致。
  venue.addOrder(9001, { oid: 9002 }, 'canceled', '0.2');
  await assert.rejects(connector.query(binding(), order(), { signal: signal(), remoteId: '9001' }), kind('read-failed'));

  // 其余状态。
  const fresh = setup();
  fresh.venue.addOrder(1, {}, 'open', '0.5');
  assert.deepEqual(await fresh.connector.query(binding(), order(), { signal: signal() }).then(row => [row!.status, row!.terminal, row!.filledQuantity, row!.averagePrice]), ['new', false, '0', null]);
  fresh.venue.addOrder(1, {}, 'open', '0.4'); fresh.venue.addFill(1, 10, '0.1', '3000');
  assert.deepEqual(await fresh.connector.query(binding(), order(), { signal: signal() }).then(row => [row!.status, row!.terminal, row!.filledQuantity]), ['partially-filled', false, '0.1']);
  fresh.venue.addOrder(1, {}, 'filled', '0'); fresh.venue.addFill(1, 11, '0.4', '3001');
  assert.deepEqual(await fresh.connector.query(binding(), order(), { signal: signal() }).then(row => [row!.status, row!.terminal, row!.filledQuantity, row!.averagePrice]), ['filled', true, '0.5', '3000.8']);
  const rejected = setup();
  rejected.venue.addOrder(2, {}, 'perpMarginRejected', '0.5');
  assert.deepEqual(await rejected.connector.query(binding(), order(), { signal: signal() }).then(row => [row!.status, row!.terminal, row!.reasonCode]), ['rejected', true, undefined]);
  const miss = setup();
  miss.venue.addOrder(3, {}, 'iocCancelRejected', '0.5');
  assert.deepEqual(await miss.connector.query(binding(), order(), { signal: signal() }).then(row => [row!.status, row!.terminal, row!.reasonCode]), ['rejected', true, 'price_moved']);
  const risk = setup();
  risk.venue.addOrder(4, {}, 'marginCanceled', '0.5');
  assert.deepEqual(await risk.connector.query(binding(), order(), { signal: signal() }).then(row => [row!.status, row!.reasonCode]), ['canceled', 'non_ioc']);
  // 读取失败与凭据缺失都是 read-failed，不是查无。
  rejected.venue.queueInfo('orderStatus', () => json({ error: 'x' }, 500));
  await assert.rejects(rejected.connector.query(binding(), order(), { signal: signal() }), kind('read-failed'));
  rejected.venue.queueInfo('orderStatus', () => json({ status: 'weird' }));
  await assert.rejects(rejected.connector.query(binding(), order(), { signal: signal() }), kind('read-failed'));
  await assert.rejects(setup(() => null).connector.query(binding(), order(), { signal: signal() }), kind('read-failed'));
  // 成交记录满页：无法确认读全。
  const full = setup();
  full.venue.addOrder(3, {}, 'filled', '0');
  full.venue.queueInfo('userFillsByTime', () => json(Array.from({ length: 2_000 }, (_, index) => ({ coin: 'ETH', oid: 4, tid: index + 1, sz: '1', px: '1' }))));
  await assert.rejects(full.connector.query(binding(), order(), { signal: signal() }), kind('read-failed', /单页上限/));
});

test('Hyperliquid 撤单：结局一律以查单为准；被拒且仍在挂才算拒绝，读不到是 uncertain', async () => {
  const cancelError = (message: string) => () => json({ status: 'ok', response: { type: 'cancel', data: { statuses: [{ error: message }] } } });
  // 受理后委托已撤。
  const done = setup();
  done.venue.addOrder(9001, {}, 'canceled', '0.5');
  const report = await done.connector.cancel(binding(), order(), { ...send(), remoteId: '9001' });
  assert.deepEqual([report.status, report.terminal, report.filledQuantity], ['canceled', true, '0']);
  const sent = done.venue.last('exchange');
  assert.deepEqual(sent.action, { type: 'cancelByCloid', cancels: [{ asset: 1, cloid: CLOID }] });
  assert.deepEqual(sent.signature, signL1Action(sent.action as PackValue, sent.nonce as number, PRIVATE_KEY, true, undefined, sent.expiresAfter as number));

  // 撤单被拒是因为早已成交：返回成交报告。
  const filled = setup();
  filled.venue.addOrder(9001, {}, 'filled', '0'); filled.venue.addFill(9001, 1, '0.5', '3000.5');
  filled.venue.exchangeReplies.push(cancelError('Order was never placed, already canceled, or filled.'));
  assert.deepEqual(await filled.connector.cancel(binding(), order(), send()).then(row => [row.status, row.filledQuantity]), ['filled', '0.5']);

  // 被拒而委托仍在挂：明确拒绝。
  const open = setup();
  open.venue.addOrder(9001, {}, 'open', '0.5');
  open.venue.exchangeReplies.push(cancelError('Cannot cancel'));
  await assert.rejects(open.connector.cancel(binding(), order(), send()), kind('rejected', /Cannot cancel/));

  // 受理了却查不到、回报读不懂或成交对不上：uncertain。
  const missing = setup();
  await assert.rejects(missing.connector.cancel(binding(), order(), send()), kind('uncertain', /查不到/));
  const lagging = setup();
  lagging.venue.addOrder(9001, {}, 'canceled', '0.2');
  await assert.rejects(lagging.connector.cancel(binding(), order(), send()), kind('uncertain', /读取失败/));
  const unreadable = setup();
  unreadable.venue.queueInfo('orderStatus', () => json(null, 503));
  await assert.rejects(unreadable.connector.cancel(binding(), order(), send()), kind('uncertain'));
  // 撤单应答读不懂与明确没受理。
  const odd = setup();
  odd.venue.exchangeReplies.push(() => json({ status: 'ok', response: { type: 'cancel', data: { statuses: ['pending'] } } }));
  await assert.rejects(odd.connector.cancel(binding(), order(), send()), kind('uncertain', /读不懂/));
  const limited = setup();
  limited.venue.exchangeReplies.push(() => text('rate limited', 429));
  await assert.rejects(limited.connector.cancel(binding(), order(), send()), kind('uncertain'));
  // 发送前不成立。
  const gated = setup();
  await assert.rejects(gated.connector.cancel(binding(), order(), send(() => { throw new Error('stop'); })), kind('not-sent'));
  assert.equal(gated.venue.count('exchange'), 0);
  await assert.rejects(setup(() => null).connector.cancel(binding(), order(), send()), kind('not-sent'));
  await assert.rejects(setup().connector.cancel(binding(), order({ clientOrderId: 'manual' }), send()), kind('not-sent'));

  // P1-10: cancel 后查单命中他单归属冲突时原样重抛 OrderOwnerConflict，不得降级吞成 uncertain
  const foreign = setup();
  foreign.venue.addOrder(9001, { cloid: `0x${'f'.repeat(32)}` }, 'open', '0.5');
  await assert.rejects(
    foreign.connector.cancel(binding(), order(), { ...send(), remoteId: '9001' }),
    error => error instanceof OrderOwnerConflict,
  );
});

test('Hyperliquid 账户快照、持仓与资产：先读委托后读持仓，主盘与 io 盘分开读，权益相加', async () => {
  const { venue, connector } = setup();
  venue.openOrders[''] = [{ coin: 'ETH', oid: 501, cloid: CLOID }, { coin: 'ETH', oid: 502, cloid: `0x${'9'.repeat(32)}` }, { coin: 'ETH', oid: 503 }, { coin: 'BTC', oid: 504 }];
  venue.states['']!.assetPositions = [
    { position: { coin: 'ETH', szi: '-1.25', entryPx: '2990', positionValue: '3750.5', unrealizedPnl: '-12.5', liquidationPx: '4000', leverage: { type: 'cross', value: 5 } } },
    { position: { coin: 'BTC', szi: '0', entryPx: null } },
    { position: { coin: 'kPEPE', szi: '1000', entryPx: '0.01', positionValue: '10', unrealizedPnl: '1' } },
  ];
  venue.states.io!.assetPositions = [{ position: { coin: 'io:NVDA', szi: '3', entryPx: '128', positionValue: '390.45', unrealizedPnl: '6.45', liquidationPx: null, leverage: { type: 'isolated', value: 3 } } }];

  const snapshot = await connector.account(binding(), ['ETHUSDT', 'NVDAUSDT'], { signal: signal() });
  assert.deepEqual(snapshot.positions, [{ symbol: 'ETHUSDT', side: 'short', quantity: '1.25' }, { symbol: 'NVDAUSDT', side: 'long', quantity: '3' }]);
  assert.deepEqual(snapshot.openOrders, [
    { symbol: 'ETHUSDT', clientOrderId: CLIENT_ID, remoteId: '501' }, { symbol: 'ETHUSDT', clientOrderId: `0x${'9'.repeat(32)}`, remoteId: '502' }, { symbol: 'ETHUSDT', clientOrderId: null, remoteId: '503' },
  ]);
  assert.deepEqual(snapshot.positionModes, { ETHUSDT: 'one-way', NVDAUSDT: 'one-way' });
  const reads = venue.calls.filter(call => ['frontendOpenOrders', 'clearinghouseState'].includes(call.body.type as string)).map(call => `${call.body.type}:${call.body.dex ?? ''}`);
  assert.deepEqual(reads, ['frontendOpenOrders:', 'clearinghouseState:', 'frontendOpenOrders:io', 'clearinghouseState:io']);
  await assert.rejects(connector.account(binding(), [], { signal: signal() }), kind('read-failed'));
  await assert.rejects(connector.account(binding(), ['TSLAUSDT'], { signal: signal() }), kind('read-failed'));

  const native = await connector.nativePositions!(binding(), { signal: signal() });
  assert.deepEqual(native.positions.map(row => [row.symbol, row.venueSymbol, row.assetClass, row.tradableNative, row.side, row.quantity, row.markPrice, row.quoteCurrency, row.marginMode]), [
    ['ETHUSDT', 'ETH', 'crypto', true, 'short', '1.25', '3000.45', 'USDC', 'cross'],
    ['kPEPEUSDT', 'kPEPE', 'other', false, 'long', '1000', null, 'USDC', null],
    ['NVDAUSDT', 'io:NVDA', 'equity', true, 'long', '3', '130.15', 'USDC', 'isolated'],
  ]);
  assert.deepEqual([native.positions[0]!.notional, native.positions[0]!.unrealizedPnl, native.positions[0]!.leverage, native.positions[0]!.liquidationPrice], ['3750.5', '-12.5', '5', '4000']);
  const filtered = await connector.nativePositions!(binding(), { signal: signal(), symbols: ['NVDAUSDT', 'BTCUSDT'] });
  assert.deepEqual(filtered.positions.map(row => row.symbol), ['NVDAUSDT']);

  const balance = await connector.accountBalance!(binding(), { signal: signal() });
  assert.deepEqual([balance.currency, balance.equity, balance.available, balance.unrealizedPnl, balance.initialMargin, balance.maintMargin, balance.usdt, balance.accountId], ['USDC', '1200.5', '800.25', '-5.05', '140', '35', null, ACCOUNT]);

  // 持仓所在的盘与请求不符、合约重复：读取失败。
  venue.states['']!.assetPositions = [{ position: { coin: 'io:NVDA', szi: '1' } }];
  await assert.rejects(connector.accountBalance!(binding(), { signal: signal() }), kind('read-failed', /盘/));
  venue.states['']!.assetPositions = [{ position: { coin: 'ETH', szi: '1' } }, { position: { coin: 'ETH', szi: '2' } }];
  await assert.rejects(connector.nativePositions!(binding(), { signal: signal() }), kind('read-failed'));
  await assert.rejects(setup(() => null).connector.accountBalance!(binding(), { signal: signal() }), kind('read-failed'));

  const quote = await connector.quote(order().symbol, { signal: signal() });
  assert.deepEqual([quote.bid, quote.ask, quote.sourceTime], ['3000.4', '3000.5', venue.clock - 250]);
  assert.equal(connector.available!(), true);
  assert.equal(connector.matchesBinding!(binding()), true);
  assert.equal(connector.matchesBinding!(binding({ credentialVersion: 3 })), false);
  assert.equal(setup(() => null).connector.available!(), false);
});

test('Hyperliquid 授权核对：归属、子账户与有效期；明确不成立与暂时无法核实分开', async () => {
  const venue = new FakeHyperliquid(), market = createHyperliquidMarket({ fetchImpl: venue.fetch, now: () => venue.clock });
  const verify = (input: Pick<HyperliquidKey, 'address' | 'master' | 'privateKey'>) => verifyHyperliquidAgent(market.info, input, signal(), () => venue.clock);
  const denied = (pattern: RegExp) => (error: unknown) => error instanceof HyperliquidAgentDenied && pattern.test(error.message);
  const unavailable = (error: unknown) => error instanceof Error && !(error instanceof HyperliquidAgentDenied) && /^暂时无法/.test(error.message);

  assert.deepEqual(await verify({ address: ACCOUNT, privateKey: PRIVATE_KEY }), { agent: AGENT, validUntil: START + 90 * 86_400_000 });
  assert.deepEqual(await verify({ address: SUB, master: ACCOUNT, privateKey: PRIVATE_KEY }), { agent: AGENT, validUntil: START + 90 * 86_400_000 });
  await assert.rejects(verify({ address: ACCOUNT, privateKey: OTHER_KEY }), denied(/未确认该 API 钱包已获授权/));
  await assert.rejects(verify({ address: AGENT, privateKey: PRIVATE_KEY }), denied(/不要填账户本身的私钥/));
  await assert.rejects(verify({ address: ACCOUNT, privateKey: '0x00' }), denied(/私钥无效/));
  await assert.rejects(verify({ address: SUB, privateKey: PRIVATE_KEY }), denied(/子账户时请同时填所属主账户/));
  await assert.rejects(verify({ address: ACCOUNT, master: SUB, privateKey: PRIVATE_KEY }), denied(/属于所填主账户/));
  venue.roles.set(OTHER_AGENT, { role: 'agent', data: { user: ACCOUNT } });
  await assert.rejects(verify({ address: ACCOUNT, privateKey: OTHER_KEY }), denied(/授权缺失或已过期/), '不在具名授权里，也不是默认授权');
  venue.queueInfo('webData2', body => json({ user: body.user, agentAddress: OTHER_AGENT, agentValidUntil: START + 1_000 }));
  assert.deepEqual(await verify({ address: ACCOUNT, privateKey: OTHER_KEY }), { agent: OTHER_AGENT, validUntil: START + 1_000 });
  venue.roles.set(`0x${'ef'.repeat(20)}`, { role: 'subAccount', data: { master: `0x${'12'.repeat(20)}` } });
  await assert.rejects(verify({ address: `0x${'ef'.repeat(20)}`, master: ACCOUNT, privateKey: PRIVATE_KEY }), denied(/子账户属于所填主账户/));
  await assert.rejects(verify({ address: ACCOUNT, master: `0x${'12'.repeat(20)}`, privateKey: PRIVATE_KEY }), denied(/属于所填主账户/));
  venue.extraAgents = [{ address: AGENT, name: 'platform', validUntil: START - 1 }];
  await assert.rejects(verify({ address: ACCOUNT, privateKey: PRIVATE_KEY }), denied(/已过期/));
  venue.extraAgents = [{ address: AGENT, name: 'platform' }];
  await assert.rejects(verify({ address: ACCOUNT, privateKey: PRIVATE_KEY }), unavailable);
  venue.queueInfo('userRole', () => json(null, 502));
  await assert.rejects(verify({ address: ACCOUNT, privateKey: PRIVATE_KEY }), unavailable);
  venue.queueInfo('userRole', () => json({ role: 'somethingNew' }));
  await assert.rejects(verify({ address: ACCOUNT, privateKey: PRIVATE_KEY }), unavailable);

  // 连接器的启动核对：明确不成立是 PreflightError，读不到是 read-failed。
  const ctx = setup();
  await ctx.connector.preflight!(binding(), { signal: signal() });
  ctx.venue.roles.set(AGENT, { role: 'missing' });
  await assert.rejects(ctx.connector.preflight!(binding(), { signal: signal() }), (error: unknown) => error instanceof PreflightError && /未确认/.test(error.message));
  ctx.venue.queueInfo('userRole', () => json(null, 500));
  await assert.rejects(ctx.connector.preflight!(binding(), { signal: signal() }), kind('read-failed'));
});

test('http：allowUnparsed 只放过读完整但不是 JSON 的应答，超过大小上限仍失败', async () => {
  const request = { url: 'https://api.hyperliquid.xyz/exchange', method: 'POST' as const, headers: {}, body: '{}', maxBytes: 64 };
  assert.deepEqual(await exchange(async () => text('rate limited', 429), 1_000, { ...request, allowUnparsed: true }, { signal: signal() }), { status: 429, data: undefined });
  await assert.rejects(exchange(async () => text('rate limited', 429), 1_000, request, { signal: signal() }));
  await assert.rejects(exchange(async () => text('x'.repeat(500), 429), 1_000, { ...request, allowUnparsed: true }, { signal: signal() }));
});

// 账户文件按 600 权限核对；Windows 没有这套权限位，只在 CI（Linux）上跑。
const posix = { skip: process.platform === 'win32' ? '需要 POSIX 文件权限' : false };
function accountSetup(options: { storedVersion?: () => number; beforeChange?: () => void } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'hl-account-')), file = join(dir, HYPERLIQUID_ACCOUNT_FILE);
  const state = { clock: START, verified: 0, deny: null as Error | null, validUntil: START + 30 * 86_400_000 };
  const logs: string[] = [], targets: HyperliquidAccountTarget[] = [];
  const create = (onChange: (target: HyperliquidAccountTarget) => void = target => { targets.push(target); }) => createHyperliquidAccount({
    dir, now: () => state.clock, log: line => { logs.push(line); }, onChange, ...options,
    verify: async input => { state.verified++; if (state.deny) throw state.deny; return { agent: addressOf(input.privateKey).toLowerCase(), validUntil: state.validUntil }; },
  });
  return { dir, file, state, logs, targets, create, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}
const contract = (status: number, code: string) => (error: unknown) => error instanceof ContractError && error.status === status && error.code === code;

test('Hyperliquid 账户文件：保存后 600 权限、视图只给打码地址，私钥不进视图与日志', posix, async () => {
  const ctx = accountSetup(), account = ctx.create();
  try {
    assert.deepEqual([account.view().status, account.view().configured, account.credentials()], ['missing', false, null]);
    await account.update({ address: ACCOUNT.toUpperCase().replace('0X', '0x'), privateKey: PRIVATE_KEY.slice(2).toUpperCase() });
    assert.equal(statSync(ctx.file).mode & 0o777, 0o600);
    const view = account.view();
    assert.deepEqual([view.status, view.configured, view.addressMasked, view.masterMasked, view.agentMasked, view.credentialVersion, view.validUntil, view.error],
      ['ready', true, `${ACCOUNT.slice(0, 6)}…${ACCOUNT.slice(-4)}`, null, `${AGENT.slice(0, 6)}…${AGENT.slice(-4)}`, 1, new Date(ctx.state.validUntil).toISOString(), '']);
    assert.deepEqual(account.credentials(), { address: ACCOUNT, privateKey: PRIVATE_KEY, credentialVersion: 1, validUntil: ctx.state.validUntil });
    assert.deepEqual(ctx.targets, [{ action: 'register', address: ACCOUNT, credentialVersion: 1 }]);
    for (const leak of [JSON.stringify(view), ctx.logs.join('\n')]) {
      assert.equal(leak.toLowerCase().includes(PRIVATE_KEY.slice(2)), false);
      assert.equal(leak.includes(ACCOUNT), false, '完整地址不外露');
    }
    assert.deepEqual(readdirSync(ctx.dir), [HYPERLIQUID_ACCOUNT_FILE], '不留临时文件');

    // 重启后从文件载入。
    const reopened = ctx.create();
    assert.deepEqual(reopened.credentials(), account.credentials());

    // 保存过快、格式不对、多余字段：不改动现有账户。
    await assert.rejects(account.update({ address: ACCOUNT, privateKey: OTHER_KEY }), contract(429, 'hl_account_rate'));
    ctx.state.clock += 5_000;
    await assert.rejects(account.update({ address: 'nope', privateKey: PRIVATE_KEY }), contract(400, 'hl_account'));
    await assert.rejects(account.update({ address: ACCOUNT, privateKey: '1234' }), contract(400, 'hl_account'));
    await assert.rejects(account.update({ address: ACCOUNT, master: ACCOUNT, privateKey: PRIVATE_KEY }), contract(400, 'hl_account'));
    await assert.rejects(account.update({ address: ACCOUNT, privateKey: PRIVATE_KEY, extra: 1 }), (error: unknown) => error instanceof ContractError && error.status === 400 && !error.message.includes(PRIVATE_KEY));
    // 授权不成立与暂时无法核实。
    ctx.state.deny = new HyperliquidAgentDenied('Hyperliquid 未确认该 API 钱包已获授权');
    await assert.rejects(account.update({ address: ACCOUNT, privateKey: OTHER_KEY }), contract(400, 'hl_agent'));
    ctx.state.clock += 5_000;
    ctx.state.deny = new Error(`connect ECONNREFUSED ${PRIVATE_KEY}`);
    await assert.rejects(account.update({ address: ACCOUNT, privateKey: OTHER_KEY }), (error: unknown) => contract(503, 'hl_unavailable')(error) && !(error as Error).message.includes('ECONNREFUSED'));
    ctx.state.deny = null;
    assert.deepEqual(account.credentials(), { address: ACCOUNT, privateKey: PRIVATE_KEY, credentialVersion: 1, validUntil: ctx.state.validUntil });

    // 更换：版本加一；子账户带主账户。
    ctx.state.clock += 5_000;
    await account.update({ address: SUB, master: ACCOUNT, privateKey: OTHER_KEY });
    assert.deepEqual(account.credentials(), { address: SUB, master: ACCOUNT, privateKey: OTHER_KEY, credentialVersion: 2, validUntil: ctx.state.validUntil });
    assert.deepEqual(ctx.targets.at(-1), { action: 'register', address: SUB, credentialVersion: 2 });
    assert.equal(account.view().masterMasked, `${ACCOUNT.slice(0, 6)}…${ACCOUNT.slice(-4)}`);

    // 授权到期：不再给凭据，视图提示。
    ctx.state.clock = ctx.state.validUntil;
    assert.equal(account.credentials(), null);
    assert.deepEqual([account.view().status, /已过期/.test(account.view().error)], ['expired', true]);
    ctx.state.clock = START + 60_000;

    // 移除：文件删掉，执行账户注销；再保存时版本继续上升。
    await assert.rejects(account.remove({ force: true }), (error: unknown) => error instanceof ContractError && error.status === 400);
    await account.remove({});
    assert.equal(existsSync(ctx.file), false);
    assert.deepEqual([account.credentials(), account.view().status, ctx.targets.at(-1)], [null, 'missing', { action: 'unregister' }]);
    await account.remove({});
    await account.update({ address: ACCOUNT, privateKey: PRIVATE_KEY });
    assert.equal(account.credentials()!.credentialVersion, 3);
  } finally { account.stop(); ctx.cleanup(); }
});

test('Hyperliquid 账户文件：外部删除即吊销；权限过宽或内容无效的文件不用；外来文件版本只升不降', posix, async () => {
  let stored = 0;
  const ctx = accountSetup({ storedVersion: () => stored }), account = ctx.create();
  const settle = () => new Promise(resolve => setTimeout(resolve, 20));
  try {
    // 服务启动时总会先同步一次账户（此后才允许写回文件）。
    account.syncTradingAccount();
    stored = 6;
    await account.update({ address: ACCOUNT, privateKey: PRIVATE_KEY });
    assert.equal(account.credentials()!.credentialVersion, 7, '新版本在执行器已登记的版本之上');
    const original = readFileSync(ctx.file, 'utf8');

    unlinkSync(ctx.file);
    assert.equal(account.credentials(), null, '文件删除后下一次取凭据就没有');
    assert.equal(account.view().status, 'missing');
    await settle();
    assert.deepEqual(ctx.targets.at(-1), { action: 'unregister' });

    // 放回同一份旧文件（版本 7）：算外来文件，版本须高于见过的。
    stored = 7;
    writeFileSync(ctx.file, original, { mode: 0o600 });
    assert.equal(account.credentials()!.credentialVersion, 8);
    await settle();
    assert.deepEqual(ctx.targets.at(-1), { action: 'register', address: ACCOUNT, credentialVersion: 8 });
    // 抬升后的版本已写回文件：仍是 600，没有留下临时文件。
    const onDisk = () => (JSON.parse(readFileSync(ctx.file, 'utf8')) as Row).credentialVersion;
    assert.deepEqual([onDisk(), statSync(ctx.file).mode & 0o777, readdirSync(ctx.dir)], [8, 0o600, [HYPERLIQUID_ACCOUNT_FILE]]);
    // 同一份内容、更低的版本号（旧备份覆盖）：内存不降，文件同样写回，不重新登记。
    const registrations = ctx.targets.length;
    writeFileSync(ctx.file, original, { mode: 0o600 });
    assert.equal(account.credentials()!.credentialVersion, 8);
    await settle();
    assert.deepEqual([onDisk(), statSync(ctx.file).mode & 0o777, ctx.targets.length, account.view().error], [8, 0o600, registrations, '']);

    // 权限过宽。
    chmodSync(ctx.file, 0o640);
    assert.equal(account.credentials(), null);
    assert.match(account.view().error, /权限不是 600/);
    chmodSync(ctx.file, 0o600);
    assert.notEqual(account.credentials(), null);

    // 内容无效：私钥与记录的 API 钱包地址不符、不是 JSON。
    const saved = JSON.parse(original) as Row;
    writeFileSync(ctx.file, JSON.stringify({ ...saved, privateKey: OTHER_KEY }), { mode: 0o600 });
    assert.equal(account.credentials(), null);
    assert.match(account.view().error, /内容无效/);
    writeFileSync(ctx.file, 'not json', { mode: 0o600 });
    assert.equal(account.credentials(), null);
    assert.equal(ctx.logs.join('\n').includes(OTHER_KEY.slice(2)), false);

    // 另一份有效文件（别的账户、更低的版本号）：接纳，但版本在见过的之上。
    writeFileSync(ctx.file, JSON.stringify({ ...saved, address: SUB, master: ACCOUNT, privateKey: OTHER_KEY, agent: OTHER_AGENT, credentialVersion: 1 }), { mode: 0o600 });
    const adopted = account.credentials()!;
    assert.deepEqual([adopted.address, adopted.master, adopted.credentialVersion >= 9], [SUB, ACCOUNT, true]);
    assert.deepEqual([onDisk(), readdirSync(ctx.dir)], [adopted.credentialVersion, [HYPERLIQUID_ACCOUNT_FILE]]);

    // 重启后读到手工放进来的低版本文件：仍在执行器登记的版本之上。
    stored = 40;
    const restarted = ctx.create();
    // 拿到写入租约（syncTradingAccount）之前，读视图和凭据都不写文件。
    const beforeLease = onDisk();
    assert.deepEqual([restarted.view().credentialVersion, restarted.credentials()!.credentialVersion, onDisk()], [41, 41, beforeLease]);
    restarted.syncTradingAccount();
    // 文件版本低于执行器登记过的版本时抬到其上，登记才不会按「凭据版本不能回退」被拒。
    assert.equal(restarted.credentials()!.credentialVersion, 41);
    await settle();
    restarted.stop();
    // 抬升后的版本写回文件（仍是 600）：登记成功后再重启，文件、内存与登记版本一致，不再上涨。
    assert.equal((JSON.parse(readFileSync(ctx.file, 'utf8')) as Row).credentialVersion, 41);
    assert.equal(statSync(ctx.file).mode & 0o777, 0o600);
    stored = 41;
    for (let round = 0; round < 2; round++) {
      const again = ctx.create();
      again.syncTradingAccount();
      assert.equal(again.credentials()!.credentialVersion, 41);
      again.stop();
    }
    // 登记被占用拒绝（库里仍是旧版本）时再次重启：文件已是 41，不会一路抬上去。
    stored = 40;
    const busy = ctx.create(() => { throw new ContractError(409, 'account_busy', '账户有未结束的任务'); });
    busy.syncTradingAccount();
    assert.equal(busy.credentials()!.credentialVersion, 41);
    busy.stop();
    // 写回失败（目录不可写）：页面视图提示，内存版本照常可用；恢复后自动写回。root 不受目录权限限制，跳过。
    if (process.getuid?.() === 0) return;
    stored = 50;
    chmodSync(ctx.dir, 0o500);
    const stuck = ctx.create();
    try {
      stuck.syncTradingAccount();
      assert.equal(stuck.credentials()!.credentialVersion, 51);
      assert.match(stuck.view().error, /尚未写回文件/);
      assert.equal(onDisk(), 41);
      chmodSync(ctx.dir, 0o700);
      ctx.state.clock += 6_000;
      assert.equal(stuck.view().error, '');
      assert.equal(onDisk(), 51);
    } finally { chmodSync(ctx.dir, 0o700); stuck.stop(); }
  } finally { account.stop(); ctx.cleanup(); }
});

test('Hyperliquid 账户文件：账户正忙时拒绝更换与移除；登记失败重试并在视图里提示', posix, async () => {
  let busy = false, failures = 0;
  const ctx = accountSetup({ beforeChange: () => { if (busy) throw new ContractError(409, 'account_busy', 'Hyperliquid 账户有未结束的任务'); } });
  const calls: HyperliquidAccountTarget[] = [];
  const account = ctx.create(target => { calls.push(target); if (failures > 0) { failures--; throw new Error('database is locked'); } });
  try {
    await account.update({ address: ACCOUNT, privateKey: PRIVATE_KEY });
    busy = true;
    ctx.state.clock += 5_000;
    const verifiedBefore = ctx.state.verified;
    await assert.rejects(account.update({ address: SUB, master: ACCOUNT, privateKey: OTHER_KEY }), contract(409, 'account_busy'));
    assert.equal(ctx.state.verified, verifiedBefore, '正忙时不去核对授权');
    await assert.rejects(account.remove({}), contract(409, 'account_busy'));
    assert.equal(account.credentials()!.address, ACCOUNT);
    assert.equal(existsSync(ctx.file), true);
    busy = false;

    // 登记失败：视图提示待同步，稍后重试成功。
    failures = 1;
    ctx.state.clock += 5_000;
    await account.update({ address: SUB, master: ACCOUNT, privateKey: OTHER_KEY });
    assert.equal(account.view().accountSync, 'retrying');
    assert.match(account.view().error, /尚待同步/);
    await new Promise(resolve => setTimeout(resolve, 1_200));
    assert.equal(account.view().accountSync, undefined);
    assert.deepEqual(calls.at(-1), { action: 'register', address: SUB, credentialVersion: 2 });
  } finally { account.stop(); ctx.cleanup(); }
});

test('Hyperliquid 执行账户同步：登记按 mainnet one-way；移除被占用时回调', () => {
  const registered: AccountBinding[] = [];
  let removable = true, blocked = 0;
  const executor = { registerAccount: (row: AccountBinding) => { registered.push(row); }, unregisterAccount: (venue: string) => { assert.equal(venue, 'hyperliquid'); return removable; } };
  syncHyperliquidAccount(executor as never, { action: 'register', address: ACCOUNT, credentialVersion: 4 }, () => { blocked++; });
  assert.deepEqual(registered, [{ venue: 'hyperliquid', environment: 'mainnet', accountId: ACCOUNT, accountMode: 'one-way', credentialVersion: 4 }]);
  syncHyperliquidAccount(executor as never, { action: 'unregister' }, () => { blocked++; });
  assert.equal(blocked, 0);
  removable = false;
  syncHyperliquidAccount(executor as never, { action: 'unregister' }, () => { blocked++; });
  assert.equal(blocked, 1);
});

// ======================== Hyperliquid XYZ (hl-xyz) 扩展测试 ========================

function xyzVenueSetup() {
  const venue = new FakeHyperliquid();
  venue.openOrders.xyz = [];
  venue.states.xyz = {
    marginSummary: { accountValue: '500.75', totalMarginUsed: '45.5' },
    crossMaintenanceMarginUsed: '12.25',
    withdrawable: '420.5',
    assetPositions: [],
  };
  venue.universe.xyz = [
    { name: 'xyz:TSLA', szDecimals: 3, maxLeverage: 10 },
    { name: 'xyz:NVDA', szDecimals: 3, maxLeverage: 10, onlyIsolated: true },
    { name: 'xyz:INTC', szDecimals: 2, maxLeverage: 5, isDelisted: true },
    { name: 'xyz:SPACEX', szDecimals: 2, maxLeverage: 5 },
    { name: 'xyz:CL', szDecimals: 2, maxLeverage: 10 },
    { name: 'xyz:XAU', szDecimals: 3, maxLeverage: 10 },
  ];
  venue.marks['xyz:TSLA'] = '250.4';
  venue.marks['xyz:NVDA'] = '135.2';
  venue.marks['xyz:INTC'] = '21.5';
  venue.marks['xyz:SPACEX'] = '180';
  venue.marks['xyz:CL'] = '72.1';
  venue.marks['xyz:XAU'] = '2700';
  venue.book['xyz:TSLA'] = { bid: '250.3', ask: '250.5' };
  venue.book['xyz:NVDA'] = { bid: '135.1', ask: '135.3' };
  return venue;
}

const xyzBinding = (overrides: Partial<AccountBinding> = {}): AccountBinding => ({
  venue: 'hl-xyz', environment: 'mainnet', accountId: ACCOUNT, accountMode: 'one-way', credentialVersion: 1, ...overrides,
});
const xyzOrder = (overrides: Partial<OrderRequest> = {}): OrderRequest => ({
  clientOrderId: CLIENT_ID, symbol: 'TSLAUSDT', side: 'buy', positionSide: 'long', quantity: '1.5', type: 'limit', limitPrice: '250.5', timeInForce: 'ioc', reduceOnly: false, ...overrides,
});

function setupXyz(current: () => HyperliquidKey | null = () => key()) {
  const venue = xyzVenueSetup();
  const market = createHyperliquidMarket({ fetchImpl: venue.fetch, now: () => venue.clock });
  const connector = createHlXyzConnector({ credentials: current, market, fetchImpl: venue.fetch, now: () => venue.clock });
  return { venue, market, connector };
}

test('hl-xyz 合约映射与市场适配器：仅认已核对 xyz: 股票，拒绝加密/未核对/非 USDC/下架，正确计算 assetId 与双边详情', async () => {
  assert.deepEqual(hlXyzCoinOf('TSLAUSDT'), { base: 'TSLA', coin: 'xyz:TSLA', dex: 'xyz', assetClass: 'equity' });
  assert.deepEqual(hlXyzCoinOf('NVDAUSDT'), { base: 'NVDA', coin: 'xyz:NVDA', dex: 'xyz', assetClass: 'equity' });
  assert.deepEqual(hlXyzCoinOf('AAPLUSDT'), { base: 'AAPL', coin: 'xyz:AAPL', dex: 'xyz', assetClass: 'equity' });
  assert.equal(hlXyzCoinOf('BTCUSDT'), null, '不退回主盘加密');
  assert.equal(hlXyzCoinOf('ETHUSDT'), null, '不退回主盘加密');
  assert.equal(hlXyzCoinOf('CLUSDT'), null, '排除专用商品');
  assert.equal(hlXyzCoinOf('XAUUSDT'), null, '排除专用商品');
  assert.equal(hlXyzCoinOf('TSLAUSDC'), null, '仅认原生 USDT 合约名');
  assert.equal(hlXyzCoinOf('FAKEEQUSDT'), null, '未核对股票拒绝');

  const venue = xyzVenueSetup();
  const market = createHyperliquidMarket({ fetchImpl: venue.fetch, now: () => venue.clock });
  const tsla = await market.xyzContract('TSLAUSDT', signal());
  const nvda = await market.xyzContract('NVDAUSDT', signal());
  // perpDexs = [null, { name: 'xyz' }, { name: 'io' }] => xyz dexIndex = 1
  assert.equal(tsla.asset, 100_000 + 1 * 10_000 + 0);
  assert.equal(nvda.asset, 100_000 + 1 * 10_000 + 1);
  assert.equal(tsla.dex, 'xyz');
  assert.equal(tsla.coin, 'xyz:TSLA');
  assert.equal(nvda.onlyIsolated, true);
  assert.equal(await market.xyzAssetIndex('xyz:TSLA', signal()), 110_000);
  assert.equal(await market.xyzAssetIndex('xyz:NVDA', signal()), 110_001);

  const inst = hyperliquidInstrument(tsla, 'hl-xyz');
  assert.deepEqual([inst.venue, inst.settleAsset, inst.assetClass, inst.quantityStep], ['hl-xyz', 'USDC', 'equity', '0.001']);
  assert.match(inst.catalogVersion, /^hl-xyz-/);

  // 下架合约与未核对/加密合约拒绝。
  await assert.rejects(market.xyzContract('INTCUSDT', signal()), /已下架/);
  await assert.rejects(market.xyzAssetIndex('xyz:INTC', signal()), /已下架/);
  await assert.rejects(market.xyzContract('BTCUSDT', signal()), kind('read-failed', /Hyperliquid XYZ/));
  await assert.rejects(market.xyzContract('FAKEEQUSDT', signal()), kind('read-failed', /Hyperliquid XYZ/));

  // xyzUniverse 返回全部合约。
  const universe = await market.xyzUniverse(signal());
  assert.deepEqual(universe.get('xyz:TSLA'), { szDecimals: 3, delisted: false, markPrice: '250.4' });
  assert.equal(universe.get('xyz:INTC')?.delisted, true);

  // collateralToken !== 0 拒绝。
  venue.queueInfo('metaAndAssetCtxs', () => json([{ universe: venue.universe.xyz, collateralToken: 99 }, venue.universe.xyz!.map(() => ({ markPx: '100' }))]));
  const badCollateral = createHyperliquidMarket({ fetchImpl: venue.fetch, now: () => venue.clock });
  await assert.rejects(badCollateral.xyzContract('TSLAUSDT', signal()), /保证金不是 USDC/);

  // createHyperliquidXyzVenueMarket 契约验证。
  const nowMs = venue.clock + 1_000;
  const venueMarket = createHyperliquidXyzVenueMarket(market, () => nowMs);
  const details = await venueMarket.contract('TSLAUSDT', signal());
  assert.deepEqual(details, {
    markPrice: '250.4',
    indexPrice: '250.4',
    fundingRate: '0.0000125',
    fundingIntervalHours: 1,
    fundingAt: tsla.receivedAt,
    nextFundingAt: (Math.floor(tsla.receivedAt / 3_600_000) + 1) * 3_600_000,
  });
  const book = await venueMarket.book('TSLAUSDT', signal());
  assert.deepEqual([book.bids[0]!.price, book.asks[0]!.price, book.sourceTime], ['250.3', '250.5', venue.clock - 250]);
  const callsBeforeReject = venue.count('info', 'l2Book');
  await assert.rejects(venueMarket.book('BTCUSDT', signal()), kind('read-failed', /Hyperliquid XYZ/));
  assert.equal(venue.count('info', 'l2Book'), callsBeforeReject, '未核对合约不发盘口请求');
});

test('hl-xyz 连接器：下单、查单（L093 成交核对）、撤单、报价与账户快照隔离在 xyz 盘', async () => {
  const { venue, connector } = setupXyz();
  assert.equal(connector.venue, 'hl-xyz');
  assert.equal(connector.matchesBinding!(xyzBinding()), true);
  assert.equal(connector.matchesBinding!(binding()), false, '不匹配主盘 hyperliquid 绑定');

  // 规格与报价
  const inst = await connector.instrument('TSLAUSDT', { signal: signal() });
  assert.deepEqual([inst.venue, inst.settleAsset, inst.assetClass], ['hl-xyz', 'USDC', 'equity']);
  await assert.rejects(connector.instrument('BTCUSDT', { signal: signal() }), kind('read-failed'));
  const q = await connector.quote('TSLAUSDT', { signal: signal() });
  assert.deepEqual([q.venue, q.symbol, q.bid, q.ask], ['hl-xyz', 'TSLAUSDT', '250.3', '250.5']);
  await assert.rejects(connector.quote('BTCUSDT', { signal: signal() }), kind('read-failed'));

  // 限价 IOC 下单：使用 xyz 盘 assetId = 110000
  venue.exchangeReplies.push(filledReply(8101, '1.5', '250.4'));
  const placed = await connector.place(xyzBinding(), xyzOrder(), { ...send(), expectedAssetClass: 'equity' });
  assert.deepEqual([placed.status, placed.terminal, placed.filledQuantity, placed.averagePrice, placed.remoteId], ['filled', true, '1.5', '250.4', '8101']);
  const sent = venue.last('exchange');
  assert.deepEqual(sent.action, { type: 'order', orders: [{ a: 110_000, b: true, p: '250.5', s: '1.5', r: false, t: { limit: { tif: 'Ioc' } }, c: CLOID }], grouping: 'na' });
  assert.deepEqual(sent.signature, signL1Action(sent.action as PackValue, sent.nonce as number, PRIVATE_KEY, true, undefined, sent.expiresAfter as number));

  // 对冲腿市价单（5% 保护限价）
  venue.exchangeReplies.push(filledReply(8102, '1.5', '250.5'));
  await connector.place(xyzBinding(), xyzOrder({ clientOrderId: 'pa1-0123456789abcdef01234567-1', type: 'market', limitPrice: null }), send());
  const marketOrder = ((venue.last('exchange').action as Row).orders as Row[])[0]!;
  assert.equal(marketOrder.p, hyperliquidMarketPrice('buy', '250.5', 3));
  assert.deepEqual(marketOrder.t, { limit: { tif: 'Ioc' } });

  // 拒绝主盘绑定、加密合约、非 equity 预览类别
  await assert.rejects(connector.place(binding(), xyzOrder(), send()), kind('not-sent'));
  await assert.rejects(connector.place(xyzBinding(), xyzOrder({ symbol: 'BTCUSDT' }), send()), kind('not-sent', /不是可执行合约/));
  await assert.rejects(connector.place(xyzBinding(), xyzOrder(), { ...send(), expectedAssetClass: 'crypto' }), kind('not-sent', /合约类别/));

  // 查单 + L093 成交核对
  assert.equal(await connector.query(xyzBinding(), xyzOrder(), { signal: signal() }), null);
  venue.addOrder(8201, { coin: 'xyz:TSLA', origSz: '1.5', limitPx: '250.5' }, 'iocCancelRejected', '0.5');
  venue.addFill(8201, 101, '0.4', '250.2', 'xyz:TSLA');
  venue.addFill(8201, 102, '0.6', '250.7', 'xyz:TSLA');
  const queried = await connector.query(xyzBinding(), xyzOrder(), { signal: signal(), remoteId: '8201' });
  assert.deepEqual([queried!.status, queried!.terminal, queried!.filledQuantity, queried!.averagePrice], ['canceled', true, '1', '250.5']);
  // 成交索引滞后：拒绝采信
  venue.fills.pop();
  await assert.rejects(connector.query(xyzBinding(), xyzOrder(), { signal: signal(), remoteId: '8201' }), kind('read-failed', /逐笔成交合计不一致/));

  // 撤单：带 xyz 盘 assetId，结局以查单为准
  venue.fills.push({ coin: 'xyz:TSLA', oid: 8201, tid: 102, sz: '0.6', px: '250.7', time: venue.clock - 950 });
  const canceled = await connector.cancel(xyzBinding(), xyzOrder(), { ...send(), remoteId: '8201' });
  assert.deepEqual([canceled.status, canceled.terminal, canceled.filledQuantity], ['canceled', true, '1']);
  assert.deepEqual(venue.last('exchange').action, { type: 'cancelByCloid', cancels: [{ asset: 110_000, cloid: CLOID }] });

  // account() 只读 xyz 盘，不碰主盘与 io 盘
  const callsBefore = venue.calls.length;
  venue.openOrders.xyz = [{ coin: 'xyz:TSLA', oid: 8301, cloid: CLOID }];
  venue.states.xyz!.assetPositions = [{ position: { coin: 'xyz:TSLA', szi: '-2', entryPx: '255', positionValue: '500.8', unrealizedPnl: '9.2' } }];
  const snap = await connector.account(xyzBinding(), ['TSLAUSDT'], { signal: signal() });
  assert.equal(snap.venue, 'hl-xyz');
  assert.deepEqual(snap.positions, [{ symbol: 'TSLAUSDT', side: 'short', quantity: '2' }]);
  assert.deepEqual(snap.openOrders, [{ symbol: 'TSLAUSDT', clientOrderId: CLIENT_ID, remoteId: '8301' }]);
  const accountReads = venue.calls.slice(callsBefore).map(call => `${call.body.type}:${call.body.dex ?? ''}`);
  assert.deepEqual(accountReads, ['frontendOpenOrders:xyz', 'clearinghouseState:xyz']);
});

test('hl-xyz nativePositions 与 accountBalance：排除专用商品、正确分类核对/未核对股票、独立汇总 xyz 盘权益', async () => {
  const { venue, connector } = setupXyz();
  // 主盘有大额权益，验证 hl-xyz 绝不重复汇总主盘。
  venue.states['']!.marginSummary = { accountValue: '99999', totalMarginUsed: '5000' };
  venue.states.xyz!.assetPositions = [
    { position: { coin: 'xyz:TSLA', szi: '2', entryPx: '240', positionValue: '500.8', unrealizedPnl: '20.8', liquidationPx: '180', leverage: { type: 'cross', value: 5 } } },
    { position: { coin: 'xyz:NVDA', szi: '-4', entryPx: '140', positionValue: '540.8', unrealizedPnl: '19.2', liquidationPx: null, leverage: { type: 'isolated', value: 3 } } },
    { position: { coin: 'xyz:INTC', szi: '10', entryPx: '20', positionValue: '215', unrealizedPnl: '15' } },
    { position: { coin: 'xyz:SPACEX', szi: '1', entryPx: '175', positionValue: '180', unrealizedPnl: '5' } },
    // 专用商品：全部排除
    { position: { coin: 'xyz:CL', szi: '5', entryPx: '70', positionValue: '360.5', unrealizedPnl: '10.5' } },
    { position: { coin: 'xyz:BZ', szi: '1', entryPx: '75', positionValue: '75', unrealizedPnl: '0' } },
    { position: { coin: 'xyz:XAU', szi: '1', entryPx: '2650', positionValue: '2700', unrealizedPnl: '50' } },
    { position: { coin: 'xyz:BRENTOIL', szi: '2', entryPx: '74', positionValue: '148', unrealizedPnl: '0' } },
    { position: { coin: 'xyz:WTI', szi: '2', entryPx: '70', positionValue: '140', unrealizedPnl: '0' } },
    { position: { coin: 'xyz:GOLD', szi: '1', entryPx: '2600', positionValue: '2700', unrealizedPnl: '100' } },
  ];

  const native = await connector.nativePositions!(xyzBinding(), { signal: signal() });
  assert.equal(native.venue, 'hl-xyz');
  assert.deepEqual(
    native.positions.map(row => [row.symbol, row.venueSymbol, row.assetClass, row.tradableNative, row.side, row.quantity, row.quoteCurrency]),
    [
      ['TSLAUSDT', 'xyz:TSLA', 'equity', true, 'long', '2', 'USDC'],
      ['NVDAUSDT', 'xyz:NVDA', 'equity', true, 'short', '4', 'USDC'],
      ['INTCUSDT', 'xyz:INTC', 'equity', false, 'long', '10', 'USDC'],
      ['SPACEXUSDT', 'xyz:SPACEX', 'other', false, 'long', '1', 'USDC'],
    ],
  );
  const filtered = await connector.nativePositions!(xyzBinding(), { signal: signal(), symbols: ['TSLAUSDT', 'INTCUSDT', 'SPACEXUSDT'] });
  assert.deepEqual(filtered.positions.map(row => row.symbol), ['TSLAUSDT']);

  const callsBeforeBal = venue.calls.length;
  const balance = await connector.accountBalance!(xyzBinding(), { signal: signal() });
  assert.deepEqual(
    [balance.venue, balance.currency, balance.equity, balance.available, balance.initialMargin, balance.maintMargin, balance.usdt, balance.accountId],
    ['hl-xyz', 'USDC', '500.75', '420.5', '45.5', '12.25', null, ACCOUNT],
  );
  // 20.8 + 19.2 + 15 + 5 + 10.5 + 0 + 50 + 0 + 0 + 100 = 220.5
  assert.equal(balance.unrealizedPnl, '220.5');
  assert.deepEqual(venue.calls.slice(callsBeforeBal).map(c => `${c.body.type}:${c.body.dex ?? ''}`), ['clearinghouseState:xyz']);

  // 跨盘污染防护：xyz 盘若返回非 xyz: 持仓，读取失败
  venue.states.xyz!.assetPositions = [{ position: { coin: 'ETH', szi: '1' } }];
  await assert.rejects(connector.nativePositions!(xyzBinding(), { signal: signal() }), kind('read-failed', /盘/));
});

test('hl-xyz-account.json：独立文件保存、L207 删除即吊销、与主盘地址/API 钱包冲突互斥与并发预占', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hl-xyz-account-'));
  const xyzFile = join(dir, HL_XYZ_ACCOUNT_FILE);
  const THIRD_KEY = `0x${'33'.repeat(32)}`;
  const THIRD_ACCOUNT = `0x${'ef'.repeat(20)}`;
  let clock = START;
  const logs: string[] = [];
  let releaseMainVerify: (() => void) | null = null;
  let mainVerifyBlocked = false;
  let externalConflict: string | null = null;

  const mainAccount = createHyperliquidAccount({
    dir,
    now: () => clock,
    log: line => { logs.push(line); },
    reserved: candidate => {
      const taken = new Set(xyzAccount.addresses());
      if (taken.has(candidate.address) || taken.has(candidate.agent)) return '地址已被 Hyperliquid XYZ 账户占用';
      return null;
    },
    verify: async input => {
      if (mainVerifyBlocked) {
        await new Promise<void>(resolve => { releaseMainVerify = resolve; });
      }
      return { agent: addressOf(input.privateKey).toLowerCase(), validUntil: START + 30 * 86_400_000 };
    },
  });

  const xyzAccount = createHlXyzAccount({
    dir,
    now: () => clock,
    log: line => { logs.push(line); },
    reserved: candidate => {
      if (externalConflict) return externalConflict;
      const taken = new Set(mainAccount.addresses());
      if (taken.has(candidate.address) || taken.has(candidate.agent)) return '地址已被 Hyperliquid 主盘账户占用';
      return null;
    },
    verify: async input => ({ agent: addressOf(input.privateKey).toLowerCase(), validUntil: START + 30 * 86_400_000 }),
  });

  try {
    // 1. 并发保存预占：主盘进入 verify 阻塞时，hl-xyz 用同地址或同 API 钱包保存立刻被 409 拒绝
    mainVerifyBlocked = true;
    const savingMain = mainAccount.update({ address: ACCOUNT, privateKey: PRIVATE_KEY });
    // 等一个微任务，让主盘进入 wrapUpdate & verify
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.deepEqual(mainAccount.pendingAddresses().sort(), [ACCOUNT, AGENT].sort());
    await assert.rejects(
      xyzAccount.update({ address: ACCOUNT, privateKey: OTHER_KEY }),
      contract(409, 'hl_account_reserved'),
      '并发保存同交易地址须被预占拦截',
    );
    await assert.rejects(
      xyzAccount.update({ address: SUB, privateKey: PRIVATE_KEY }),
      contract(409, 'hl_account_reserved'),
      '并发保存同 API 钱包须被预占拦截',
    );
    releaseMainVerify!();
    await savingMain;
    mainVerifyBlocked = false;
    assert.deepEqual(mainAccount.pendingAddresses(), []);

    // 2. 主盘保存完成后，hl-xyz 使用相同交易地址或相同 API 钱包均拒绝
    await assert.rejects(xyzAccount.update({ address: ACCOUNT, privateKey: OTHER_KEY }), contract(409, 'hl_account_reserved'));
    await assert.rejects(xyzAccount.update({ address: SUB, privateKey: PRIVATE_KEY }), contract(409, 'hl_account_reserved'));

    // 3. hl-xyz 使用独立交易地址与独立 API 钱包保存成功，写入 hl-xyz-account.json
    await xyzAccount.update({ address: SUB, privateKey: OTHER_KEY });
    assert.equal(existsSync(xyzFile), true);
    assert.equal(xyzAccount.credentials()!.address, SUB);
    assert.match(logs.join('\n'), /Hyperliquid XYZ 账户/);
    assert.deepEqual(xyzAccount.addresses().sort(), [OTHER_AGENT, SUB].sort());

    // 4. 运行期冲突停用：若外部保留检查变为冲突，credentials() 立刻返回 null，view().error 给出提示
    externalConflict = '与除息套利账户冲突';
    assert.equal(xyzAccount.credentials(), null);
    assert.match(xyzAccount.view().error, /与除息套利账户冲突/);
    externalConflict = null;
    assert.equal(xyzAccount.credentials()!.address, SUB);

    // 5. 反向互斥：主盘尝试改用 hl-xyz 的地址被 409 拒绝
    clock += 5_000;
    await assert.rejects(mainAccount.update({ address: SUB, privateKey: THIRD_KEY }), contract(409, 'hl_account_reserved'));
    await assert.rejects(mainAccount.update({ address: THIRD_ACCOUNT, privateKey: OTHER_KEY }), contract(409, 'hl_account_reserved'));

    // 6. L207 磁盘文件删除即吊销
    unlinkSync(xyzFile);
    assert.equal(xyzAccount.credentials(), null);
    assert.equal(xyzAccount.view().status, 'missing');
  } finally {
    mainAccount.stop();
    xyzAccount.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('hl-xyz-account.json（POSIX）：600 权限与重启重读', posix, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hl-xyz-posix-'));
  const xyzFile = join(dir, HL_XYZ_ACCOUNT_FILE);
  const make = () => createHlXyzAccount({
    dir,
    now: () => START,
    log: () => undefined,
    verify: async input => ({ agent: addressOf(input.privateKey).toLowerCase(), validUntil: START + 30 * 86_400_000 }),
  });
  const acc = make();
  try {
    await acc.update({ address: SUB, privateKey: OTHER_KEY });
    assert.equal(statSync(xyzFile).mode & 0o777, 0o600);
    const reopened = make();
    try {
      assert.deepEqual(reopened.credentials(), acc.credentials());
    } finally { reopened.stop(); }
  } finally {
    acc.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-2 Hyperliquid place/cancel：HTTP 429（JSON/纯文本）与未解析反代 HTML 400/422 一律归 uncertain', async () => {
  const replies: [string, () => Response][] = [
    ['429 JSON', () => json({ error: 'rate limited' }, 429)],
    ['429 纯文本', () => text('Too Many Requests', 429)],
    ['反代 HTML 400', () => new Response('<html>400 Bad Request</html>', { status: 400, headers: { 'content-type': 'text/html' } })],
    ['反代 HTML 422', () => new Response('<html>422 Unprocessable</html>', { status: 422, headers: { 'content-type': 'text/html' } })],
  ];
  for (const [label, reply] of replies) {
    const pCtx = setup();
    pCtx.venue.exchangeReplies.push(reply);
    await assert.rejects(pCtx.connector.place(binding(), order(), send()), kind('uncertain'), `place ${label}`);

    const cCtx = setup();
    cCtx.venue.exchangeReplies.push(reply);
    await assert.rejects(cCtx.connector.cancel(binding(), order(), { ...send(), remoteId: '999' }), kind('uncertain'), `cancel ${label}`);
  }
});

test('P1-5 Hyperliquid dexSnapshot 单飞：领队 429 不惊群，waiter 中止抛 VenueError(read-failed) 非 DOMException', async () => {
  let clock = START;
  let infoCalls = 0;
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });
  const fetchImpl = async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body ?? '{}')) as { type?: string };
    if (body.type === 'metaAndAssetCtxs') {
      infoCalls++;
      if (infoCalls === 1) {
        await new Promise<void>((resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
          firstGate.then(resolve);
        });
        return text('Too Many Requests', 429);
      }
    }
    return json([], 404);
  };
  const market = createHyperliquidMarket({ fetchImpl, now: () => clock });
  const ac1 = new AbortController(), ac2 = new AbortController(), ac3 = new AbortController();
  const p1 = market.contract('ETHUSDT', ac1.signal);
  const p2 = market.contract('ETHUSDT', ac2.signal);
  const p3 = market.contract('ETHUSDT', ac3.signal);
  ac3.abort();
  await assert.rejects(p3, err => err instanceof VenueError && err.kind === 'read-failed' && !(err instanceof DOMException));
  releaseFirst();
  const [r1, r2] = await Promise.allSettled([p1, p2]);
  assert.equal(r1.status, 'rejected');
  assert.equal(r2.status, 'rejected');
  assert.equal(infoCalls, 1, '领队 429 失败时同批 waiter 不得惊群重打');
});

test('P2-17 Hyperliquid：64 位 oid/tid 文本保真，findOrder 校验 reduceOnly / limitPx / tif 冲突', async () => {
  const bigOid = '9007199254740993';
  const bigTid = '9007199254740995';
  const { venue } = setup();
  const rawFetch = async (url: string, init: RequestInit): Promise<Response> => {
    if (url.endsWith('/exchange')) {
      return new Response(
        `{"status":"ok","response":{"type":"order","data":{"statuses":[{"filled":{"oid":${bigOid},"totalSz":"0.5","avgPx":"3000.5"}}]}}}`,
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    const body = JSON.parse(String(init.body ?? '{}')) as { type?: string };
    if (body.type === 'orderStatus') {
      return new Response(
        `{"status":"order","order":{"status":"filled","statusTimestamp":${START},"order":{"coin":"ETH","side":"B","limitPx":"3000.5","sz":"0","oid":${bigOid},"timestamp":${START},"origSz":"0.5","cloid":"${CLOID}","reduceOnly":false,"tif":"Ioc"}}}`,
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (body.type === 'userFillsByTime') {
      return new Response(
        `[{"coin":"ETH","px":"3000.5","sz":"0.5","side":"B","time":${START},"oid":${bigOid},"tid":${bigTid}}]`,
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return venue.fetch(url, init);
  };
  const market = createHyperliquidMarket({ fetchImpl: rawFetch, now: () => venue.clock });
  const connector = createHyperliquidConnector({ credentials: () => key(), market, fetchImpl: rawFetch, now: () => venue.clock });
  const placed = await connector.place(binding(), order(), send());
  assert.equal(placed.remoteId, bigOid, '64 位 oid 不得因 JSON.parse 浮点舍入丢失精度');
  const queried = await connector.query(binding(), order(), { signal: signal(), remoteId: bigOid });
  assert.equal(queried?.remoteId, bigOid);
  assert.equal(queried?.filledQuantity, '0.5');

  // findOrder 校验 reduceOnly / limitPx / tif 冲突（同 cloid 字段不一致 -> read-failed）
  for (const [label, override, pattern] of [
    ['reduceOnly 不一致', { reduceOnly: true }, /只减仓/],
    ['limitPx 不一致', { limitPx: '2999.0' }, /限价|价格/],
    ['tif 不一致', { tif: 'Gtc' }, /有效类型|IOC/],
  ] as [string, Row, RegExp][]) {
    const ctx = setup();
    ctx.venue.addOrder(7001, { coin: 'ETH', origSz: '0.5', limitPx: '3000.5', reduceOnly: false, tif: 'Ioc', ...override }, 'open', '0.5');
    await assert.rejects(
      ctx.connector.query(binding(), order(), { signal: signal(), remoteId: '7001' }),
      kind('read-failed', pattern),
      label,
    );
  }
});

test('P1-8 & P2-13 Hyperliquid / hl-xyz：cancel() 在 BTC l2Book 500、合约下架且缺 markPx 时仍正常发撤单（L084）；account() receivedAt 取入口 startedAt', async () => {
  // 1) 主盘已下架 OLDUSDT（isDelisted: true，markPx 为空）且 BTC l2Book 返回 500
  const { venue, connector } = setup();
  venue.marks.OLD = '';
  venue.queueInfo('l2Book', () => json(null, 500));
  venue.addOrder(9501, { coin: 'OLD', origSz: '1', limitPx: '1', cloid: CLOID }, 'canceled', '1');
  const canceledMain = await connector.cancel(
    binding(),
    order({ symbol: 'OLDUSDT', quantity: '1', limitPrice: '1' }),
    { ...send(), remoteId: '9501' },
  );
  assert.deepEqual([canceledMain.status, canceledMain.terminal], ['canceled', true]);
  assert.equal(venue.count('info', 'l2Book'), 0, 'cancel() 不得依赖 BTC l2Book 时钟校对');
  assert.deepEqual(venue.last('exchange').action, { type: 'cancelByCloid', cancels: [{ asset: 2, cloid: CLOID }] });

  // 2) hl-xyz 盘已下架 xyz:INTC（isDelisted: true，markPx 缺失）且 BTC l2Book 返回 500
  const xyzVenue = new FakeHyperliquid();
  xyzVenue.universe.xyz = [
    { name: 'xyz:TSLA', szDecimals: 2, maxLeverage: 10 },
    { name: 'xyz:INTC', szDecimals: 2, maxLeverage: 5, isDelisted: true },
  ];
  xyzVenue.marks['xyz:TSLA'] = '250.5';
  xyzVenue.queueInfo('l2Book', () => json(null, 500));
  xyzVenue.addOrder(9502, { coin: 'xyz:INTC', origSz: '2', limitPx: '20', cloid: CLOID }, 'canceled', '2');
  const xyzMarket = createHyperliquidMarket({ fetchImpl: xyzVenue.fetch, now: () => xyzVenue.clock });
  const xyzConnector = createHlXyzConnector({ credentials: () => key(), market: xyzMarket, fetchImpl: xyzVenue.fetch, now: () => xyzVenue.clock });
  const canceledXyz = await xyzConnector.cancel(
    binding({ venue: 'hl-xyz' }),
    order({ symbol: 'INTCUSDT', quantity: '2', limitPrice: '20' }),
    { ...send(), remoteId: '9502' },
  );
  assert.deepEqual([canceledXyz.status, canceledXyz.terminal], ['canceled', true]);
  assert.equal(xyzVenue.count('info', 'l2Book'), 0);
  // perpDexs 中 xyz 为 index 1 -> hip3Asset(1, 1) = 110001
  assert.deepEqual(xyzVenue.last('exchange').action, { type: 'cancelByCloid', cancels: [{ asset: 110_001, cloid: CLOID }] });

  // 3) P2-13: account() 多盘读取推进虚拟时钟时，receivedAt 取入口 startedAt
  const slowVenue = new FakeHyperliquid();
  const slowConnector = createHyperliquidConnector({
    credentials: () => key(),
    fetchImpl: async (url, init) => {
      slowVenue.clock += 2_000;
      return slowVenue.fetch(url, init);
    },
    now: () => slowVenue.clock,
  });
  const entryAt = slowVenue.clock;
  const snap = await slowConnector.account(binding(), ['ETHUSDT', 'NVDAUSDT'], { signal: signal() });
  assert.equal(snap.receivedAt, entryAt);
  assert.ok(slowVenue.clock >= entryAt + 8_000);
});

test('主盘与子市场合计保证金，任一未披露不得视为零', async () => {
  const { venue, connector } = setup();
  delete venue.states.io!.crossMaintenanceMarginUsed;
  venue.states['']!.marginSummary = { accountValue: '400' };
  const balance = await connector.accountBalance!(binding(), { signal: signal() });
  assert.equal(balance.initialMargin, null);
  assert.equal(balance.maintMargin, null);
});
