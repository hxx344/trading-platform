import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { chmodSync, linkSync, mkdtempSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AccountDataError, adlTerminalSnapshot, alreadyCaptured, CancelReplyError, classify, createClient, evidenceRows, isFatalOrderRejection, makerBase, OrderEvidence, OrderRejected, POST_ONLY_REJECTION, pushedOrder, ReadFailure, readVeto, TerminalOpenOrdersError } from '../src/crossex/client.ts';
import { executionReason } from '../src/crossex/open-retry.ts';
import { readFundingHistory } from '../src/crossex/funding-history.ts';
import { readCredentials, saveCredentials, validateCredentials } from '../src/crossex/credentials.ts';
import { capturePush, FULL_FILL_TIME_SKEW_MS, privateReads, rememberEvidence, validateReport, watchEvidence } from '../src/crossex/evidence.ts';
import { emptyEvidence, ledgerStore, type Book, type PendingEvidence } from '../src/crossex/ledger.ts';
import { createMarket } from '../src/crossex/market.ts';
import { fxRateForCoin, legacyKoruPair } from '../src/crossex/pair.ts';
import type { EvidenceWatch, Intent, Observation, Plan, ReadBatch } from '../src/crossex/types.ts';

const creds = { key: 'test-key', secret: 'test-secret' };
const intent: Intent = {
  venue: 'GATE', side: 'BUY', qty: '0.1', price: '6.45', text: 'cx-test-1', reduceOnly: false,
};
const gate = 'GATE_FUTURE_KORU_USDT';
const binance = 'BINANCE_FUTURE_KORU_USDT';
const okx = 'OKX_FUTURE_KORU_USDT';
const stamp = '1797512528300';
const order = {
  user_id: '19', order_id: '19272947239792819', text: intent.text, symbol: gate,
  type: 'LIMIT', time_in_force: 'FOK', reduce_only: 'false', position_side: 'NONE', side: 'BUY',
  qty: '0.10', price: '6.4500', executed_qty: '0.1', executed_avg_price: '6.44', state: 'FILLED', update_time: stamp,
};
const open = {
  ...order, text: undefined, client_order_id: 'cx-2', executed_qty: '0', executed_avg_price: '0', state: 'OPEN',
};
const account = {
  user_id: '19', account_mode: 'CROSS_EXCHANGE', position_mode: 'SINGLE', exchange_type: 'CROSSEX',
  maintenance_margin: '16250', maintenance_margin_rate: '6.15', initial_margin: '44000',
  initial_margin_rate: '2.272727', available_margin: '56000', margin_balance: '100000',
};
const tiers = [{
  tier: '1', min_risk_limit_value: '0', max_risk_limit_value: '1000000', quick_cal_amount: '0',
  leverage_max: '12', maintenance_rate: '0.015',
}];
const position = {
  user_id: '19', symbol: gate, position_side: 'NONE', position_qty: '100.30', margin_mode: 'CROSS',
  leverage: '25', risk_limits: [{ symbol: gate, tiers }],
};
const leverage = { [gate]: '25', [binance]: '20', [okx]: '12' };
const fixtures = {
  accounts: account, positions: [position, { symbol: binance, position_side: 'SHORT', position_qty: '100.3' }],
  open_orders: [open], 'positions/leverage': leverage,
  history_orders: [order, { ...order, symbol: 'GATE_FUTURE_ETH_USDT' }],
  history_trades: [{ transaction_id: '1200', symbol: gate, side: 'BUY', qty: '0.10', price: '6.44', create_time: stamp }],
};

// Compute Gate v4 HMAC from the exact request bytes independently of the production signer.
type Request = { method: string; path: string; query: string; body: string };
function fixture(replies: Record<string, unknown> = {}, guard?: () => void, uid?: string) {
  const calls: Request[] = [];
  const client = createClient(creds, async (input, init) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    const body = String(init?.body ?? '');
    const method = init?.method!;
    const query = url.search.slice(1);
    const timestamp = headers.get('Timestamp')!;
    assert.match(timestamp, /^\d{10}$/);
    assert.equal(url.origin, 'https://api.gateio.ws');
    assert.match(url.pathname, /^\/api\/v4\/crossex\//);
    assert.equal(init?.redirect, 'error');
    assert.equal(init?.cache, 'no-store');
    const hashed = createHash('sha512').update(body).digest('hex');
    const signed = [method, url.pathname, query, hashed, timestamp].join('\n');
    assert.equal(headers.get('SIGN'), createHmac('sha512', creds.secret).update(signed).digest('hex'));
    assert.equal(headers.get('KEY'), creds.key);
    const path = url.pathname.slice('/api/v4/crossex/'.length);
    calls.push({ method, path, query, body });
    const data = { ...fixtures, ...replies }[path];
    if (data instanceof Error) throw data;
    if (data instanceof Promise) return data;
    return data instanceof Response ? data : Response.json(data);
  }, guard, uid);
  return { calls, client };
}

test('全户风险只读账户与持仓，校验绑定，不将异户列表或读取异常看作空仓', async () => {
  const { client, calls } = fixture({ positions: [{ ...position, mark_price: '10', liq_price: '9.5' }] }, undefined, '19');
  const value = await client.marginSnapshot!();
  assert.equal(value.equity, '100000');
  assert.equal(value.positions?.[gate]?.liqPrice, '9.5');
  assert.deepEqual(calls.map(c => c.method + ' ' + c.path).sort(), ['GET accounts', 'GET positions']);
  assert.equal((await fixture({ positions: [{ ...position, user_id: '18' }] }, undefined, '19').client.marginSnapshot!()).positions, null);
  await assert.rejects(fixture({}, undefined, '18').client.marginSnapshot!());
});

test('资金费独占在仓从私有持仓编号核对，当前整仓与本组不符则不归属', async () => {
  const pair = legacyKoruPair('BINANCE'), at = Number(stamp);
  const { client, calls } = fixture({
    positions: fixtures.positions.map((p, i) => ({ ...p, position_id: String(101 + i), create_time: stamp })),
    account_book: [{ id: '5', user_id: '19', coin: 'USDT', change: '0.02', exchange_type: 'GATE',
      business_id: '101_' + (at + 200), statement_type: 'FUNDING_FEE', create_time: String(at + 300) }],
  }, undefined, '19');
  const snapshot = await client.account();
  const records = [pair.legA, pair.legB].map(({ venue }, i) => ({ rowid: i + 1, jobId: 'job1',
    order: { venue, terminal: true, filled: '100.3', reduceOnly: false, side: i ? 'SELL' : 'BUY', at: at + 20 } }));
  const ledger = { bindingVersion: 'test', binding: { uid: '19' }, bindingExecFloor: 0, owned: { ...snapshot.positions } };
  const read = () => readFundingHistory({ api: client, pair, ledger, scope: 'primary', account: snapshot,
    executions: new Map([['primary', records]]), from: at, to: at + 1000, observedAt: at + 1000, check() {} } as unknown as Parameters<typeof readFundingHistory>[0]);
  assert.deepEqual((await read()).total, { USDT: '0.02' });
  ledger.owned.GATE = '50';
  assert.deepEqual((await read()).total, {});
  assert.equal(calls.some(c => c.path === 'history_positions'), false);
});

test('资金费两类查询保留数字型长编号原文，仍检查账户，历史持仓缺 UID 不作归属凭证', async () => {
  const rows = new Response('[{"id":9007199254740993,"user_id":19,"business_id":9007199254740995,"create_time":1798560000123}]');
  const closed = new Response('[{"user_id":19,"position_id":9007199254740995,"create_time":1798550000000,"update_time":1798560200000},{"position_id":"77"}]');
  const f = fixture({ account_book: rows, history_positions: closed }, undefined, '19');
  const read = (symbol?: string) => f.client.fundingPage!(1798500000000, 1798560400000, 1, symbol, 'display');
  assert.deepEqual((await read()).rows, [{ id: '9007199254740993', user_id: '19', business_id: '9007199254740995', create_time: '1798560000123' }]);
  assert.deepEqual((await read(gate)).rows, [{ user_id: '19', position_id: '9007199254740995',
    create_time: '1798550000000', update_time: '1798560200000' }, { position_id: '77' }]);
  const other = fixture({ history_positions: [{ user_id: '20' }] }, undefined, '19');
  await assert.rejects(other.client.fundingPage!(1798500000000, 1798560400000, 1, gate, 'display'));
  await assert.rejects(fixture({ account_book: [{}] }, undefined, '19').client.fundingPage!(1798500000000, 1798560400000, 1, undefined, 'display'));
  const strict = fixture({ account_book: [{ user_id: 19 }], history_positions: [{ position_id: '77' }] }, undefined, '19');
  await assert.rejects(strict.client.fundingPage!(1798500000000, 1798560400000, 1));
  await assert.rejects(strict.client.fundingPage!(1798500000000, 1798560400000, 1, gate));
  const numeric = fixture({ account_book: [{ user_id: '19', id: 101 }] }, undefined, '19');
  assert.equal((await numeric.client.fundingPage!(1798500000000, 1798560400000, 1)).rows[0]!.id, 101);
});

test('资金费账单只签固定 GET、毫秒范围及指定合约，跨 UID 或鉴权失效拒绝整页', async () => {
  const f = fixture({ account_book: [{ user_id: '19' }], history_positions: [] }, undefined, '19');
  const read = (api: typeof f.client, symbol?: string) => api.fundingPage!(1700000000000, 1700086400000, 1, symbol);
  assert.equal((await read(f.client)).rows.length, 1);
  await read(f.client, gate);
  assert.deepEqual(f.calls.map(c => [c.method, c.path, c.query]), [
    ['GET', 'account_book', 'statement_type=FUNDING_FEE&from=1700000000000&to=1700086400000&page=1&limit=1000'],
    ['GET', 'history_positions', 'symbol=' + gate + '&from=1700000000000&to=1700086400000&page=1&limit=1000'],
  ]);
  await assert.rejects(read(f.client, gate + '&page=7'));
  await assert.rejects(read(fixture({ account_book: [{ user_id: '20' }] }, undefined, '19').client));
  await assert.rejects(read(fixture({ account_book: Response.json({}, { status: 403 }) }, undefined, '19').client),
    e => e instanceof ReadFailure && e.auth);
});

test('CrossEx signs only Gate requests, preserves KORU shares, closes reduce-only and verifies leverage receipt', async () => {
  let checked = 0;
  const { client, calls } = fixture({
    orders: { order_id: order.order_id, text: intent.text },
    'positions/leverage': Response.json({ symbol: okx, leverage: '10' }, { status: 202 }),
  }, () => { checked++; });
  assert.equal(await client.place(intent), order.order_id);
  await client.place({ ...intent, venue: 'BINANCE', text: intent.text, reduceOnly: true });
  await client.setLeverage('OKX', '10');
  assert.equal(checked, 3);
  assert.deepEqual(calls.map(r => [r.path, r.method]), [['orders', 'POST'], ['orders', 'POST'], ['positions/leverage', 'POST']]);
  const expected = {
    type: 'LIMIT', time_in_force: 'FOK', side: 'BUY', text: 'cx-test-1', symbol: gate, qty: '0.1',
    price: '6.45', reduce_only: 'false', position_side: 'NONE',
  };
  assert.deepEqual(JSON.parse(calls[0].body), expected);
  assert.deepEqual(JSON.parse(calls[1].body), { ...expected, symbol: binance, reduce_only: 'true' });
  assert.deepEqual(JSON.parse(calls[2].body), { symbol: okx, leverage: '10' });
  await assert.rejects(fixture({ 'positions/leverage': { symbol: gate, leverage: '10' } }).client.setLeverage('OKX', '10'));
});

test('CrossEx rejects malformed or reversed orders and lost permission synchronously before fetch', async () => {
  const { client, calls } = fixture({}, () => { throw new Error(creds.secret); });
  for (const patch of [{ text: '../' }, { text: 'a'.repeat(64) }, { qty: '0' }, { price: '-1' },
    { qty: '1e5' }, { side: 'SELL' as const }, { venue: 'OKX' as const }, { reduceOnly: true }, {}]) {
    await assert.rejects(client.place({ ...intent, ...patch }), (e: Error) => e instanceof OrderRejected && !e.message.includes(creds.secret));
  }
  await assert.rejects(client.setLeverage('BINANCE', '5'));
  assert.equal(calls.length, 0);
});

test('CrossEx only explicitly rejects known refusals, never retries or echoes private response material', async () => {
  const deny = (status: number, label: string) => Response.json({ label, message: creds.secret }, { status });
  await assert.rejects(fixture({ orders: deny(422, 'TRADE_ORDER_TICK_SIZE_ERROR') }).client.place(intent), OrderRejected);
  await assert.rejects(fixture({ 'positions/leverage': deny(422, 'TRADE_SET_LEVERAGE_EXCEED_LIMIT_ERROR') })
    .client.setLeverage('GATE', '30'), OrderRejected);
  await assert.rejects(fixture({ 'positions/leverage': deny(500, 'TRADE_SET_LEVERAGE_EXCEED_LIMIT_ERROR') })
    .client.setLeverage('GATE', '30'), (e: Error) => !(e instanceof OrderRejected));
  for (const result of [
    deny(422, 'TRADE_ORDER_DUPLICATE_ERROR'), deny(400, 'UNRECOGNIZED'), deny(500, 'TRADE_ORDER_TICK_SIZE_ERROR'),
    new Error(creds.secret), new Response(creds.secret), { order_id: '12', text: 'unexpected' },
    { order_id: creds.secret, text: intent.text }, Response.redirect('https://example.com', 302),
  ]) {
    const { calls, client } = fixture({ orders: result });
    await assert.rejects(client.place(intent), (e: Error) => !(e instanceof OrderRejected) && !e.message.includes(creds.secret));
    assert.equal(calls.length, 1);
  }
});

test('CrossEx reads all three actual leverages, signed positions, specific tiers, open orders and recent trades', async () => {
  const { client, calls } = fixture();
  const snapshot = await client.account();
  assert.equal(snapshot.uid, '19');
  assert.equal(snapshot.equity, '100000');
  assert.equal(snapshot.initialMargin, '44000');
  assert.equal(snapshot.available, '56000');
  assert.equal(snapshot.openBlocked, null);
  assert.deepEqual(snapshot.positions, { GATE: '100.3', OKX: '0', BINANCE: '-100.3' });
  assert.deepEqual(snapshot.leverage, { GATE: '25', OKX: '12', BINANCE: '20' });
  assert.deepEqual(snapshot.risks.GATE, [{ min: '0', max: '1000000', leverage: '12', maintenance: '0.015', deduction: '0' }]);
  assert.equal(snapshot.openOrders[0].text, 'cx-2');
  assert.equal(snapshot.openOrders[0].terminal, false);
  assert.equal(calls.find(r => r.path === 'positions/leverage')!.query, `symbols=${gate},${binance},${okx}`);
  const history = await client.history();
  assert.deepEqual(history.trades, [{ id: '1200', venue: 'GATE', side: 'BUY', qty: '0.1', price: '6.44', at: Number(stamp) }]);
  const detailed = await fixture({ history_trades: [{ ...fixtures.history_trades[0], text: order.text, order_id: order.order_id }] }).client.history();
  assert.deepEqual(detailed.trades, [{ ...history.trades[0], text: order.text, orderId: order.order_id }]);
  assert.deepEqual(history.orders.map(o => [o.id, o.filled, o.average]), [[order.order_id, '0.1', '6.44']]);
  assert.equal(history.ordersTruncated, false);
  assert.equal(history.tradesTruncated, false);
});

test('近期成交只读展示允许跨所同号，单合约重复号和有歧义的未结挂单仍拦截', async () => {
  const trade = { ...fixtures.history_trades[0], order_id: order.order_id };
  const rows = {
    history_orders: [order, { ...order, symbol: binance, side: 'SELL' }],
    history_trades: [trade, { ...trade, symbol: binance, side: 'SELL' }],
  };
  const history = await fixture(rows).client.history();
  assert.deepEqual(history.orders.map(o => [o.venue, o.id]), [['GATE', order.order_id], ['BINANCE', order.order_id]]);
  assert.deepEqual(history.trades.map(o => [o.venue, o.id]), [['GATE', trade.transaction_id], ['BINANCE', trade.transaction_id]]);
  for (const sameId of [{ history_orders: rows.history_orders }, { history_trades: rows.history_trades }]) {
    const captured: boolean[] = [];
    await assert.rejects(fixture(sameId).client.history({
      uid: account.user_id, capture(_data, isTrade) { captured.push(isTrade); },
      record() {}, openOrdersDone() {},
    }));
    assert.ok(captured.includes('history_trades' in sameId));
  }
  await assert.rejects(fixture({ history_orders: [order, order] }).client.history());
  await assert.rejects(fixture({ history_trades: [trade, trade] }).client.history());
  await assert.rejects(fixture({ open_orders: [open, { ...open, symbol: binance }] }).client.account());
});

const singleAsset = {
  coin: 'USDT', user_id: account.user_id, exchange_type: 'CROSSEX', price: '1.0', equity: '100000.00',
  futures_initial_margin: account.initial_margin, futures_maintenance_margin: account.maintenance_margin,
  borrowing_initial_margin: '0.00', borrowing_maintenance_margin: '0', liability: '0',
};

test('CrossEx 单一 USDT 逐字段判定，缺项不能覆盖同轮资产反证，原因不含账户原文', async () => {
  const inspect = async (assets: unknown, extra = {}) => {
    const raw = await fixture({ accounts: { ...account, assets, ...extra } }).client.account();
    assert.doesNotMatch(JSON.stringify(raw), /assetIssue|singleUsdt|test-secret/);
    return makerBase(raw)!;
  };
  for (const user_id of [account.user_id, undefined, null]) {
    const valid = await inspect([{ ...singleAsset, user_id }]);
    assert.equal(valid.singleUsdt, true);
    assert.equal(valid.assetIssue, undefined);
  }
  for (const field of Object.keys(singleAsset).filter(k => k !== 'user_id')) {
    const missing = await inspect([{ ...singleAsset, [field]: undefined }]);
    assert.equal(missing.singleUsdt, false);
    assert.equal(missing.assetIssue?.retryable, true);
    assert.ok(missing.assetIssue?.reason.includes(field));
    const invalid = await inspect([{ ...singleAsset, [field]: '' }]);
    assert.equal(invalid.assetIssue?.retryable, false);
  }
  for (const [assets, retryable, pattern] of [
    [undefined, true, /列表缺失/], [null, true, /列表缺失/], [[], true, /缺少资产行/],
    [[null], false, /资产行格式/], [{}, false, /列表格式/], [[singleAsset, singleAsset], false, /多条/],
  ] as const) {
    const { singleUsdt, assetIssue } = await inspect(assets);
    assert.equal(singleUsdt, false);
    assert.equal(assetIssue?.retryable, retryable);
    assert.match(assetIssue!.reason, pattern);
  }
  for (const [field, value] of Object.entries({
    user_id: creds.secret, coin: creds.secret, exchange_type: creds.secret, price: '0.99', equity: '99999.99',
    futures_initial_margin: '44001', futures_maintenance_margin: '16251', borrowing_initial_margin: '1',
    borrowing_maintenance_margin: '0.01', liability: '-0.02',
  })) {
    const absent = field === 'equity' ? 'price' : 'equity';
    const { assetIssue } = await inspect([{ ...singleAsset, [absent]: null, [field]: value }]);
    assert.equal(assetIssue?.retryable, false);
    assert.ok(assetIssue.reason.includes(field) && assetIssue.reason.includes(absent));
    assert.match(assetIssue.reason, /单一 USDT.*accounts\.assets/);
    assert.doesNotMatch(assetIssue.reason, /test-secret|99999|44001|16251|0\.99/);
  }
  for (const { assetIssue } of [
    await inspect([], { error: creds.secret }),
    await inspect([{ ...singleAsset, price: null, label: creds.secret }]),
  ]) {
    assert.equal(assetIssue?.retryable, false);
    assert.doesNotMatch(assetIssue.reason, /test-secret/);
  }
});

const splitMakerPlan: Plan = { mode: 'maker', action: 'open', short: 'BINANCE', qty: '9000', slice: '200', intervalSec: 5,
  spreadBps: '0', slippageBps: '10', capital: '100000', gateLeverage: '25', shortLeverage: '20', feeBps: '0', dividend: '0' };
const auxiliary = {
  user_id: account.user_id, exchange_type: 'CROSSEX', coin: 'USDC', price: '0.9987',
  balance: '0.000', upnl: '-0.00', equity: '0', available_balance: '0', liability: '0',
  borrowing_initial_margin: '0', borrowing_maintenance_margin: '0', futures_initial_margin: '0', futures_maintenance_margin: '0',
};
async function inspectAssets(assets: unknown[], plan = splitMakerPlan) {
  const data = await fixture({ accounts: { ...account, assets }, positions: [], open_orders: [] }, undefined, '19')
    .client.account(undefined, { plan, owned: { GATE: '0', BINANCE: '0', OKX: '0' } });
  assert.doesNotMatch(JSON.stringify(data), /assetIssue|singleUsdt/);
  return { ...makerBase(data)!, data };
}

test('Lighter 折算只接受同账户、同场所唯一且跨场所一致的 USDC 价格，冲突不受行序影响', async () => {
  const lighter = { ...auxiliary, exchange_type: 'LIGHTER', price: '1.00' };
  const bybit = { ...lighter, exchange_type: 'BYBIT', price: '1' };
  const read = async (rows: unknown[]) => (await fixture({ accounts: { ...account, assets: [singleAsset, ...rows] },
    positions: [], open_orders: [] }, undefined, '19').client.account()).assetPrices;
  for (const rows of [[lighter], [lighter, bybit], [bybit, lighter]]) {
    assert.equal(fxRateForCoin('USDC', await read(rows)), '1');
  }
  for (const bad of [{ ...bybit, user_id: '20', price: '0.1' }, { ...bybit, user_id: undefined },
    { ...bybit, price: '0.98' }, { ...bybit, price: '0' }, { ...bybit, exchange_type: 'UNKNOWN' },
    { ...bybit, label: 'ERROR' }, lighter, { ...lighter, price: '0.1' }]) {
    for (const rows of [[bad, lighter], [lighter, bad]]) {
      const prices = await read(rows);
      assert.equal(fxRateForCoin('USDC', prices), null);
      assert.equal(prices?.USDT, '1');
    }
  }
  assert.equal(fxRateForCoin('USDC', await read([{ ...lighter, user_id: '20' }])), null);
});

test('CrossEx 逐币核仓快速额度只允许唯一 USDT 和逐项为零的附属行，保留原始估值及其他模式边界', async () => {
  const btc: Record<string, string> = { ...auxiliary, coin: 'BTC', price: '89123.44' };
  for (const field of ['liability', 'futures_initial_margin', 'futures_maintenance_margin']) delete btc[field];
  for (const assets of [[singleAsset, auxiliary, btc], [btc, auxiliary, singleAsset]]) {
    const { singleUsdt, assetIssue, data } = await inspectAssets(assets);
    assert.equal(singleUsdt, true, assetIssue?.reason);
    assert.deepEqual(data.assetCoins, ['BTC', 'USDC', 'USDT']);
    assert.deepEqual(data.assetPrices, { BTC: btc.price, USDC: auxiliary.price, USDT: '1' });
    assert.equal(data.available, account.available_margin);
    assert.equal(data.equity, account.margin_balance);
  }
  const limited = await inspectAssets([auxiliary, { ...singleAsset, available_balance: '15.00' }]);
  assert.equal(limited.data.available, '15');
  const uncapped = await inspectAssets([auxiliary, { ...singleAsset, available_balance: '90000' }]);
  assert.equal(uncapped.data.available, account.available_margin);
  for (const other of [{ ...splitMakerPlan, mode: 'rpi' as const }, { ...splitMakerPlan, qty: '200' },
    { ...splitMakerPlan, action: 'close' as const }, { ...splitMakerPlan, makerLeg: 'B' as const }]) {
    assert.equal((await inspectAssets([auxiliary, singleAsset], other)).singleUsdt, false);
  }
  for (const rows of [[singleAsset, auxiliary, auxiliary], [singleAsset, auxiliary, singleAsset]]) {
    const issue = (await inspectAssets(rows)).assetIssue!;
    assert.equal(issue.retryable, false);
    assert.match(issue.reason, /第3行 (USDT|USDC) 存在多条/);
  }
  assert.match((await inspectAssets([singleAsset, ...Array(128).fill(auxiliary)])).assetIssue!.reason, /上限/);
  assert.match((await inspectAssets([auxiliary])).assetIssue!.reason, /USDT 主行缺失/);
});

test('CrossEx 逐币核仓不抵消微量、欠款和保证金，先检查所有已知字段再决定缺失能否复查', async () => {
  for (const field of ['balance', 'upnl', 'equity', 'available_balance', 'liability', 'futures_initial_margin',
    'futures_maintenance_margin', 'borrowing_initial_margin', 'borrowing_maintenance_margin']) {
    for (const value of ['-0.000000000000000000000000000000000001', '1', '0e0', '', 0, undefined]) {
      const issue = (await inspectAssets([{ ...auxiliary, [field]: value }, singleAsset])).assetIssue!;
      assert.equal(issue.retryable, value === undefined, issue.reason);
      assert.ok(issue.reason.includes('USDC ' + field), issue.reason);
      assert.doesNotMatch(issue.reason, /00000|0e0/);
    }
  }
  const mixed = await inspectAssets([{ ...auxiliary, user_id: undefined }, { ...singleAsset, equity: null },
    { ...auxiliary, coin: 'BTC', balance: '0.123456789', upnl: '-0.123456789', liability: '1' },
    { ...auxiliary, coin: 'ETH', borrowing_initial_margin: '1' }]);
  assert.equal(mixed.assetIssue?.retryable, false);
  assert.match(mixed.assetIssue!.reason, /BTC balance 非零.*upnl 非零.*liability 非零.*ETH borrowing_initial_margin 非零.*USDC user_id 缺失.*USDT equity、available_balance 缺失/);
  assert.doesNotMatch(mixed.assetIssue!.reason, /0\.123456789/);
  assert.equal((await inspectAssets([singleAsset, auxiliary, { ...auxiliary, exchange_type: 'BINANCE' }])).singleUsdt, true);
  for (const override of [{ user_id: '123456789' }, { exchange_type: 'UNKNOWN' }, { coin: 'usdt' }, { coin: null },
    { coin: 'PRIVATE', liability: '1' }, { label: creds.secret }, { error: creds.secret }, { price: '-1' }, { locked: '1' },
    { price: 'test-secret' }, { [creds.secret]: '1' }]) {
    const issue = (await inspectAssets([singleAsset, { ...auxiliary, ...override }])).assetIssue!;
    assert.equal(issue.retryable, false);
    assert.match(issue.reason, /第2行 (USDC|未识别币种)/);
    assert.doesNotMatch(issue.reason, /PRIVATE|test-secret|123456789|BINANCE/);
  }
});

test('CrossEx 跨所保证金同币跨所、负债与折价采用全户上限，完整和并发失败读取一致', async () => {
  const reserve = { ...auxiliary, exchange_type: 'GATE', price: '1', balance: '30', equity: '30', available_balance: '30' };
  const debt = { ...auxiliary, exchange_type: 'HYPERLIQUID', price: '1', balance: '-10', equity: '-10', available_balance: '-10',
    liability: '10', borrowing_initial_margin: '2', borrowing_maintenance_margin: '0.5' };
  const base = { ...singleAsset, balance: '99980', upnl: '1', equity: '99981', available_balance: '99980',
    futures_initial_margin: '43998', futures_maintenance_margin: '16249.5' };
  const rows = [reserve, base, debt];
  for (const assets of [rows, [debt, reserve, base]]) {
    const full = await inspectAssets(assets);
    assert.equal(full.assetIssue, undefined);
    assert.equal(full.singleUsdt, false);
    assert.equal(full.data.available, '56000');
    const expected = { plan: splitMakerPlan, owned: { GATE: '0', BINANCE: '0', OKX: '0' } };
    const accounts = { ...account, assets, available_margin: '70000' };
    const read = (positions: unknown, open_orders: unknown[] = []) => fixture({ accounts, positions, open_orders }, undefined, '19').client.account(undefined, expected);
    assert.equal((await read([])).available, '56000');
    await assert.rejects(read(new Error('offline')), (e: unknown) =>
      e instanceof ReadFailure && e.transient && readVeto(e)?.available === '56000' && !readVeto(e)?.assetIssue);
    await assert.rejects(read([], [{ ...order, time_in_force: 'POC' }]), (e: unknown) =>
      e instanceof TerminalOpenOrdersError && e.riskSnapshot?.available === '56000' && !makerBase(e.riskSnapshot)?.assetIssue);
  }
  const restricted = await inspectAssets([base, debt, { ...reserve, price: '0.9' }]);
  assert.equal(restricted.data.available, '55998');
  assert.equal(restricted.assetIssue, undefined);
  for (const [update, why] of [
    [{ exchange_type: 'GATE' }, /同场所/], [{ exchange_type: creds.secret }, /exchange_type/], [{ user_id: '77' }, /user_id/],
    [{ liability: '9.99' }, /liability/], [{ borrowing_initial_margin: '0' }, /借款保证金/],
    [{ borrowing_maintenance_margin: '100001' }, /维持保证金不足/], [{ price: '0' }, /price/], [{ equity: '-9' }, /equity/],
  ] as const) {
    const { assetIssue } = await inspectAssets([base, reserve, { ...debt, ...update }]);
    assert.equal(assetIssue?.retryable, false);
    assert.match(assetIssue!.reason, why);
    assert.doesNotMatch(assetIssue!.reason, /test-secret|99980|100001/);
  }
  const gap = await inspectAssets([base, reserve, { ...debt, liability: undefined }]);
  assert.equal(gap.assetIssue?.retryable, true);
  assert.match(gap.assetIssue!.reason, /USDC liability 缺失/);
});

test('CrossEx 全户负余额和负权益不能借字段省略忽略负债', async () => {
  const cash = { ...auxiliary, exchange_type: 'GATE', price: '1', balance: '100000', available_balance: '100000', equity: '100000' };
  const base = { ...singleAsset, equity: '0', available_balance: '0' };
  const negativeBtc = { ...auxiliary, coin: 'BTC', exchange_type: 'GATE', balance: '-1', available_balance: '-1',
    equity: '0', price: '100000', liability: undefined };
  const negativeUsdt = { ...base, balance: '-10', equity: '-10', available_balance: '-10' };
  for (const rows of [[base, cash, negativeBtc], [negativeUsdt, cash]]) {
    const { assetIssue } = await inspectAssets(rows);
    assert.equal(assetIssue?.retryable, false);
    assert.match(assetIssue!.reason, /(USDT|BTC).*liability/);
  }
});

test('CrossEx 全户负余额有借款保证金也不得让零权益抹平负债', async () => {
  const cash = { ...auxiliary, exchange_type: 'GATE', price: '1', balance: '100000', available_balance: '100000', equity: '100000' };
  const base = { ...singleAsset, equity: '0', available_balance: '0' };
  const btc = { ...auxiliary, coin: 'BTC', exchange_type: 'GATE', balance: '-1', available_balance: '-1',
    equity: '0', price: '100000', liability: '1', borrowing_initial_margin: '0.1', borrowing_maintenance_margin: '0.05' };
  for (const update of [{}, { balance: undefined }, { available_balance: undefined }, { upnl: undefined }]) {
    const { assetIssue } = await inspectAssets([base, cash, { ...btc, ...update }]);
    assert.equal(assetIssue?.retryable, false);
    assert.match(assetIssue!.reason, /BTC.*equity/);
  }
  const positive = { ...btc, balance: '1', available_balance: '1', liability: undefined,
    borrowing_initial_margin: '0', borrowing_maintenance_margin: '0' };
  const result = await inspectAssets([base, cash, positive]);
  assert.equal(result.assetIssue, undefined);
  assert.equal(result.data.available, '56000');
});

test('CrossEx 跨所保证金缺 balance 时仍检查 available_balance 与显式权益', async () => {
  const cash = { ...auxiliary, exchange_type: 'GATE', price: '1', balance: '100000', available_balance: '100000', equity: '100000' };
  const usdt = { ...singleAsset, equity: '99981', available_balance: '99980', upnl: '1' };
  for (const equity of ['-10', '99982']) {
    const result = await inspectAssets([cash, { ...usdt, equity }]);
    assert.equal(result.assetIssue?.retryable, false);
    assert.match(result.assetIssue!.reason, /USDT.*available_balance.*upnl.*equity/);
  }
  assert.equal((await inspectAssets([cash, usdt])).assetIssue, undefined);
});

test('CrossEx 跨所保证金缺 equity 时推导值只可收紧，完整、部分和挂单读取一致', async () => {
  const cash = { ...auxiliary, exchange_type: 'GATE', price: '1', balance: '30', available_balance: '30', equity: '30' };
  const expected = { plan: splitMakerPlan, owned: { GATE: '0', BINANCE: '0', OKX: '0' } };
  for (const balance of ['99980', undefined]) for (const [upnl, cap] of [['-99979', '0'], ['-50000', '6010']]) {
    const assets = [cash, { ...singleAsset, equity: undefined, balance, available_balance: '99980', upnl }];
    const full = await inspectAssets(assets);
    assert.equal(full.data.available, cap);
    assert.equal(full.assetIssue?.retryable, cap !== '0');
    assert.match(full.assetIssue!.reason, cap === '0' ? /初始保证金不足/ : /equity 缺失/);
    const read = (positions: unknown, open_orders: unknown[] = []) =>
      fixture({ accounts: { ...account, assets }, positions, open_orders }, undefined, '19').client.account(undefined, expected);
    await assert.rejects(read(new Error('offline')), (e: unknown) => e instanceof ReadFailure &&
      readVeto(e)?.available === cap && readVeto(e)?.assetIssue?.retryable === (cap !== '0'));
    await assert.rejects(read([], [{ ...order, time_in_force: 'POC' }]), (e: unknown) => e instanceof TerminalOpenOrdersError &&
      e.riskSnapshot?.available === cap && makerBase(e.riskSnapshot)?.assetIssue?.retryable === (cap !== '0'));
  }
});

test('CrossEx 跨所保证金无合约盈亏的资产按已知余额核验，缺项不能掩盖少计负债', async () => {
  const base = { ...singleAsset, equity: '0', available_balance: '0' };
  const cash = { ...auxiliary, exchange_type: 'GATE', price: '1', balance: '100000', available_balance: '100000', equity: '100000' };
  const expected = { plan: splitMakerPlan, owned: { GATE: '0', BINANCE: '0', OKX: '0' } };
  for (const coin of ['BTC', 'USDC', 'USDT']) {
    const asset = { ...auxiliary, coin, exchange_type: 'OKX', price: '1',
      balance: '-1', available_balance: '-1', equity: '-1', upnl: undefined, liability: '1',
      borrowing_initial_margin: '0.1', borrowing_maintenance_margin: '0.05' };
    for (const change of [
      { equity: '-0.01', liability: '0.01', price: coin === 'BTC' ? '100000' : '1' },
      { equity: undefined, liability: '0.01' }, { equity: '-0.01' },
      { balance: undefined, equity: '-0.01', liability: '0.01' },
      { available_balance: undefined, equity: undefined, liability: '0.01' },
      { balance: '1', available_balance: '1', equity: '-1' },
    ]) {
      const assets = [base, cash, { ...asset, ...change }];
      const result = await inspectAssets(assets);
      assert.equal(result.assetIssue?.retryable, false, result.assetIssue?.reason);
      assert.match(result.assetIssue!.reason, /equity|liability/);
      assert.equal(result.data.available, '0');
      await assert.rejects(fixture({ accounts: { ...account, assets }, positions: new Error('offline'), open_orders: [] }, undefined, '19')
        .client.account(undefined, expected), (e: unknown) => e instanceof ReadFailure && !e.transient &&
          readVeto(e)?.available === '0' && readVeto(e)?.assetIssue?.retryable === false);
    }
    const gap = await inspectAssets([base, cash, { ...asset, equity: undefined }]);
    assert.equal(gap.assetIssue?.retryable, true, gap.assetIssue?.reason);
    assert.equal(gap.data.available, '55998.9');
    assert.equal((await inspectAssets([base, cash, { ...asset, upnl: '0' }])).assetIssue, undefined);
  }
});

test('CrossEx 跨所保证金任务零仓核对所有金额别名，不受另一项读取超时影响', async () => {
  const expected = { plan: splitMakerPlan, owned: { GATE: '0', BINANCE: '0', OKX: '0' } };
  const accounts = { ...account, assets: [singleAsset] };
  const fields = ['position_value', 'notional', 'initial_margin', 'position_initial_margin', 'im', 'maintenance_margin',
    'position_maintenance_margin', 'mm', 'upnl', 'unrealized_pnl', 'unrealised_pnl', 'pnl'];
  for (const symbol of [gate, binance] as const) {
    const flat = { ...position, symbol, risk_limits: undefined, leverage: leverage[symbol], position_qty: '0',
      ...Object.fromEntries(fields.map(field => [field, '0'])) };
    const read = (row: object, data: unknown) => fixture({ accounts: data, positions: [row], open_orders: [] }, undefined, '19')
      .client.account(undefined, expected);
    assert.equal((await read(flat, accounts)).available, '56000');
    for (const field of fields) for (const data of [accounts, new Error('offline')]) {
      await assert.rejects(read({ ...flat, [field]: '1' }, data), (e: unknown) =>
        e instanceof AccountDataError && executionReason(e, '').includes(field));
    }
  }
});

test('CrossEx 跨所保证金不得漏检未跟踪合约实仓及非任务场所保证金', async () => {
  const main = { ...singleAsset, available_balance: '100000' };
  const cash = { ...auxiliary, exchange_type: 'GATE', price: '1', balance: '10', available_balance: '10', equity: '10' };
  const expected = { plan: splitMakerPlan, owned: { GATE: '0', BINANCE: '0', OKX: '0' } };
  for (const field of ['notional', 'position_initial_margin', 'position_maintenance_margin', 'im', 'mm', 'unrealized_pnl', 'unrealised_pnl', 'pnl']) {
    const positions = [{ ...position, symbol: 'GATE_FUTURE_ETH_USDT', position_qty: '0', position_value: '0', [field]: '1' }];
    for (const accounts of [{ ...account, assets: [main, cash] }, new Error('offline')]) {
      await assert.rejects(fixture({ accounts, positions, open_orders: [] }, undefined, '19').client.account(undefined, expected),
        (e: unknown) => e instanceof AccountDataError && executionReason(e, '').includes('外部仓位'));
    }
  }
  for (const symbol of ['OKX_FUTURE_ETH_USDT', 'GATE_FUTURE_ETH_USDT', 'UNKNOWN_FUTURE_ETH_USDT']) {
    const positions = [{ ...position, symbol, position_qty: '1' }];
    for (const accounts of [{ ...account, assets: [main, cash] }, new Error('offline')]) {
      await assert.rejects(fixture({ accounts, positions, open_orders: [] }, undefined, '19').client.account(undefined, expected),
        (e: unknown) => e instanceof AccountDataError && executionReason(e, '').includes('外部仓位'));
    }
  }
  const foreign = await inspectAssets([{ ...main, exchange_type: 'OKX', upnl: '0', balance: '100000' }, cash]);
  assert.equal(foreign.assetIssue?.retryable, false);
  assert.match(foreign.assetIssue!.reason, /非本任务/);
});

test('CrossEx 逐币核仓 USDT 主行存在余额、未结盈亏或额外借款反证时不得放行', async () => {
  const normal = { ...singleAsset, balance: '100001', upnl: '-1', available_balance: '100001' };
  assert.equal((await inspectAssets([normal, auxiliary])).singleUsdt, true);
  for (const [change, expected] of [
    [{ balance: 'test-secret' }, /balance 格式/], [{ upnl: 'x' }, /upnl 格式/],
    [{ debt: '1', equity: null }, /debt 非零.*equity 缺失/], [{ borrowed: '0.1' }, /borrowed 非零/],
    [{ balance: '0', upnl: '0' }, /balance.*upnl.*equity/],
    [{ upnl: '-1.000000000000000000000000000000000001' }, /balance.*upnl.*equity/],
    [{ available_balance: '100002' }, /available_balance.*balance/],
  ] as const) {
    const issue = (await inspectAssets([auxiliary, { ...normal, ...change }])).assetIssue!;
    assert.equal(issue.retryable, false);
    assert.match(issue.reason, /第2行 USDT/);
    assert.match(issue.reason, expected);
    assert.doesNotMatch(issue.reason, /test-secret|100001|100002/);
  }
});

test('CrossEx 逐币核仓完整、部分和终态挂单读取统一收紧权益与保证金上限', async () => {
  const expected = { plan: splitMakerPlan, owned: { GATE: '0', BINANCE: '0', OKX: '0' } };
  for (const [equity, mm, cap, cause] of [
    ['1', '16250', '0', 'initial_margin'], ['44000', '16250', '0', 'initial_margin'],
    ['44001', '44001', '0', 'maintenance_margin'], ['44001', '16250', '1', ''],
    ['150000', '16250', '56000', ''],
  ]) {
    const main = { ...singleAsset, balance: '100000', upnl: String(Number(equity) - 100000), equity,
      futures_maintenance_margin: mm };
    for (const assets of [[main, auxiliary], [{ ...main, equity: undefined }, auxiliary], [], [auxiliary], undefined]) {
      const accounts = { ...account, margin_balance: equity, maintenance_margin: mm, assets };
      const read = (positions: unknown, open_orders: unknown[] = []) =>
        fixture({ accounts, open_orders, positions }, undefined, '19').client.account(undefined, expected);
      const full = await read([]);
      const issue = makerBase(full)?.assetIssue;
      assert.equal(full.available, cap);
      if (cause) {
        assert.equal(issue?.retryable, false);
        assert.match(issue!.reason, /accounts\.margin_balance/);
        assert.ok(issue!.reason.includes(cause));
      } else if (assets?.[0] === main) assert.equal(issue, undefined);
      else assert.equal(issue?.retryable, true);
      await assert.rejects(read(new Error(creds.secret)), (e: unknown) => {
        assert.ok(e instanceof ReadFailure);
        assert.equal(e.transient, !cause);
        assert.equal(readVeto(e)?.available, cap);
        assert.deepEqual(readVeto(e)?.assetIssue, issue);
        if (cause) assert.match(executionReason(e, ''), /positions 读取超时或连接异常.*accounts\.margin_balance/);
        return true;
      });
      await assert.rejects(read([], [{ ...order, time_in_force: 'POC' }]), (e: unknown) => {
        assert.ok(e instanceof TerminalOpenOrdersError && e.riskSnapshot);
        assert.equal(e.riskSnapshot.available, cap);
        assert.deepEqual(makerBase(e.riskSnapshot)?.assetIssue, issue);
        return true;
      });
    }
  }
});

test('CrossEx 逐币核仓账户风控否决仍保留并发故障和币种字段', async () => {
  for (const risk of [{ available_margin: '0' }, { initial_margin_rate: '0.1' }]) {
    const accounts = { ...account, ...risk, assets: [singleAsset, { ...auxiliary, liability: '0.0001' }] };
    const read = fixture({ accounts, open_orders: [], positions: new Error(creds.secret) }, undefined, '19')
      .client.account(undefined, { plan: splitMakerPlan, owned: { GATE: '0', BINANCE: '0', OKX: '0' } });
    await assert.rejects(read, (e: unknown) => {
      assert.ok(e instanceof ReadFailure && !e.transient);
      assert.match(executionReason(e, ''), /positions 读取超时或连接异常.*(available_margin|初始保证金率).*USDC liability 非零/);
      return true;
    });
  }
});

test('CrossEx 逐币核仓主行缺可用额时保留余额能证明的上限', async () => {
  for (const row of [{ balance: '0', upnl: '100000' }, { balance: '-1' }, { upnl: '100001' }]) {
    const issue = (await inspectAssets([{ ...singleAsset, ...row }, auxiliary])).assetIssue!;
    assert.equal(issue.retryable, false);
    assert.match(issue.reason, /USDT.*balance.*不足/);
  }
  for (const row of [{ balance: '1' }, { upnl: '99999' }, { balance: '1', upnl: '99999' }]) {
    const { data, singleUsdt } = await inspectAssets([{ ...singleAsset, ...row }, auxiliary]);
    assert.equal(singleUsdt, true);
    assert.equal(data.available, '1');
  }
  const read = fixture({ accounts: { ...account, assets: [{ ...singleAsset, balance: '1' }, auxiliary] },
    open_orders: [], positions: new Error(creds.secret) }, undefined, '19').client.account(undefined,
    { plan: splitMakerPlan, owned: { GATE: '0', BINANCE: '0', OKX: '0' } });
  await assert.rejects(read, (e: unknown) => e instanceof ReadFailure && e.transient && readVeto(e)?.available === '1');
});

test('CrossEx 逐币核仓并发单腿查询超时不掩盖附属资产风险', async () => {
  for (const debt of ['0', '0.001']) {
    const read = fixture({ accounts: { ...account, assets: [singleAsset, { ...auxiliary, liability: debt }] },
      open_orders: [], positions: new Error(creds.secret) }, undefined, '19').client.account(undefined,
      { plan: splitMakerPlan, owned: { GATE: '0', BINANCE: '0', OKX: '0' } });
    await assert.rejects(read, (e: unknown) => {
      assert.ok(e instanceof ReadFailure);
      assert.equal(e.transient, debt === '0');
      const issue = readVeto(e)?.assetIssue;
      if (debt === '0') assert.equal(issue, undefined);
      else {
        assert.match(issue!.reason, /USDC liability 非零/);
        assert.match(executionReason(e, ''), /positions 读取超时或连接异常.*USDC liability 非零/);
      }
      return true;
    });
  }
});

test('CrossEx 分批开仓在杠杆合并与补读前保留各腿反证，缺页仓位不作空仓', async () => {
  const expected = { plan: splitMakerPlan, owned: { GATE: '0', BINANCE: '0', OKX: '0' } };
  const read = (levels: (symbols: string) => unknown, positions: Response = Response.json([]), plan = splitMakerPlan) => {
    const calls: string[] = [];
    const client = createClient(creds, async input => {
      const url = new URL(String(input));
      const path = url.pathname.replace('/api/v4/crossex/', '');
      if (path === 'accounts') return Response.json({ ...account, assets: [singleAsset] });
      if (path === 'positions') return positions;
      if (path === 'open_orders') return Response.json([]);
      const symbols = url.searchParams.get('symbols') ?? '';
      calls.push(symbols);
      const result = levels(symbols);
      if (result instanceof Error) throw result;
      return result instanceof Response ? result : Response.json(result);
    }, undefined, '19', undefined, () => [gate, binance]);
    return { calls, account: client.account(undefined, { ...expected, plan }) };
  };
  const combined = [gate, binance, okx].join(',');
  const offline = new Error(creds.secret);
  const veto = (e: unknown) => e instanceof AccountDataError && /positions\/leverage GATE/.test(e.detail) &&
    !e.detail.includes(creds.secret);
  for (const value of ['5', null, creds.secret]) {
    const first = read(s => s === combined ? { [gate]: value, [okx]: '12' } : offline);
    await assert.rejects(first.account, veto);
    assert.deepEqual(first.calls, [combined]);
  }
  const retry = read(s => s === combined ? { [gate]: '25', [okx]: '12' } : offline);
  await assert.rejects(retry.account, (e: unknown) => e instanceof ReadFailure && e.transient && e.source === 'leverage');
  assert.deepEqual(retry.calls, [combined, binance]);
  const initial = { [gate]: '25', [binance]: '20' };
  for (const field of ['label', 'error', 'reason']) {
    for (const combinedFault of [true, false]) {
      const marked = read(s => (s === combined) === combinedFault ? { ...initial, [field]: creds.secret } : initial);
      await assert.rejects(marked.account, (e: unknown) => e instanceof AccountDataError &&
        e.detail.includes('positions/leverage') && !e.detail.includes(creds.secret));
      assert.deepEqual(marked.calls, combinedFault ? [combined] : [combined, okx]);
    }
  }
  const locked = read(s => s === combined ? initial : Response.json({ label: 'ACCOUNT_LOCKED' }, { status: 403 }));
  await assert.rejects(locked.account, (e: unknown) => e instanceof ReadFailure && e.auth && !e.transient && e.source === 'leverage');
  assert.deepEqual(locked.calls, [combined, okx]);
  await assert.rejects(read(s => s === combined ? offline : { ...initial, [gate]: '5' }).account, veto);
  await assert.rejects(read(s => s === combined ? { [gate]: '25' } :
    s === binance ? offline : { [okx]: '12', [gate]: '5' }).account, veto);
  await assert.rejects(read(s => s === combined ? { [gate]: '25', [okx]: '12' } : { ...initial, [gate]: '5' }).account, veto);
  const valid = await read(s => s === combined ? { [gate]: '25.0', [okx]: '12' } : initial).account;
  assert.deepEqual(valid.leverage, { GATE: '25', BINANCE: '20', OKX: '12' });
  for (const headers of [{ 'x-pagination-total': '1' }, { 'x-pagination-offset': '1' }, { 'content-range': 'items */1' }]) {
    await assert.rejects(read(() => offline, Response.json([], { headers })).account,
      (e: unknown) => e instanceof ReadFailure && e.source === 'positions' && e.reason === 'pagination' && !e.transient);
  }
  const page = (total: string) => Response.json([], { headers: { 'x-pagination-total': total } });
  await assert.rejects(read(() => leverage, page('1')).account,
    (e: unknown) => e instanceof ReadFailure && e.source === 'positions' && !e.transient);
  assert.deepEqual((await read(() => leverage, page('0')).account).positions, expected.owned);
  const rpi = await read(() => ({ ...leverage, [gate]: '5' }), page('1'), { ...splitMakerPlan, mode: 'rpi' }).account;
  assert.equal(rpi.leverage.GATE, '5');
});

test('CrossEx 分批开仓只允许无反证的临时 503 进入复查', async () => {
  const expected = { plan: splitMakerPlan, owned: { GATE: '0', BINANCE: '0', OKX: '0' } };
  const read = (key: string, data: unknown) => fixture({
    accounts: { ...account, assets: [singleAsset] }, open_orders: [], positions: [],
    [key]: data instanceof Response ? data : Response.json(data, { status: 503 }),
  }, undefined, '19').client.account(undefined, expected);
  await assert.rejects(read('accounts', { label: 'ACCOUNT_LOCKED', message: creds.secret }),
    (e: unknown) => e instanceof ReadFailure && e.auth && !e.transient && e.source === 'accounts');
  for (const [key, data] of [
    ['accounts', { error: creds.secret }], ['open_orders', [open]], ['positions', [position]],
    ['positions/leverage', { label: creds.secret }],
  ] as const) {
    await assert.rejects(read(key, data), (e: unknown) => {
      assert.ok(e instanceof AccountDataError && e.detail.includes('503'));
      assert.ok(e.detail.startsWith(key === 'positions/leverage' ? 'leverage' : key));
      assert.doesNotMatch(e.detail, /test-secret|19272947239792819|cx-test-1/);
      return true;
    });
  }
  await assert.rejects(read('open_orders', Response.json([], { status: 503, headers: { 'x-pagination-total': '1' } })),
    (e: unknown) => e instanceof ReadFailure && e.reason === 'pagination' && !e.transient);
  for (const key of ['open_orders', 'positions']) {
    for (const body of ['null', '{}', '', 'offline']) {
      const headers = body ? { 'x-pagination-total': '1' } : { 'content-range': 'items 0-0/1' };
      await assert.rejects(read(key, new Response(body, { status: 503, headers })),
        (e: unknown) => e instanceof ReadFailure && e.source === key && e.reason === 'pagination' && !e.transient);
    }
  }
  for (const data of [null, [], {}, new Response('', { status: 503 }), new Response('offline', { status: 503 })]) {
    await assert.rejects(read('accounts', data), (e: unknown) => e instanceof ReadFailure && e.transient && e.source === 'accounts');
  }
});

test('CrossEx 并发读取故障时保留资产反证、持仓身份和空页截断信号', async () => {
  const plan = splitMakerPlan;
  const expected = { plan, owned: { GATE: '100.3', BINANCE: '-100.3', OKX: '0' } };
  const read = (assets: unknown, extra = {}, override = plan) => fixture({
    accounts: { ...account, assets }, open_orders: [], positions: new Error(creds.secret), ...extra,
  }, undefined, '19').client.account(undefined, { ...expected, plan: override });
  const mixed = [{ ...singleAsset, equity: null, liability: '1' }];
  await assert.rejects(read(mixed), (e: unknown) => {
    assert.ok(e instanceof ReadFailure && !e.transient && e.source === 'accounts' && e.reason === 'asset');
    assert.match(readVeto(e)!.assetIssue!.reason, /USDT liability 非零.*equity、available_balance 缺失/);
    return true;
  });
  await assert.rejects(read([], { 'positions/leverage': new Error(creds.secret),
    positions: [{ ...position, position_id: '72', create_time: stamp, risk_limits: [] }, fixtures.positions[1]] }), (e: unknown) => {
    assert.ok(e instanceof ReadFailure && e.transient && e.source === 'leverage' && e.reason === 'network');
    assert.equal(readVeto(e)?.assetIssue?.retryable, true);
    assert.deepEqual(readVeto(e)?.positions?.GATE, ['72', stamp]);
    assert.doesNotMatch(JSON.stringify(e), /test-secret|1797512528300/);
    return true;
  });
  await assert.rejects(read([singleAsset], { open_orders: Response.json([], { headers: { 'x-pagination-total': '1' } }) }),
    (e: unknown) => e instanceof ReadFailure && !e.transient && e.source === 'open_orders' && e.reason === 'pagination');
  for (const levels of [leverage, new Error(creds.secret)]) {
    await assert.rejects(read([], { accounts: new Error(creds.secret), 'positions/leverage': levels, positions: [
      { ...position, risk_limits: [] }, fixtures.positions[1],
    ] }), (e: unknown) => {
      assert.ok(e instanceof ReadFailure && e.source === 'accounts' && e.transient);
      assert.equal(readVeto(e)?.onlyBalanceMissing, levels === leverage);
      return true;
    });
  }
  const stale = { positions: fixtures.positions, open_orders: [{ ...order, time_in_force: 'POC' }] };
  await assert.rejects(read(mixed, stale), (e: unknown) => {
    assert.ok(e instanceof TerminalOpenOrdersError && e.riskSnapshot);
    assert.equal(e.riskSnapshot.openOrders, e.openOrders);
    assert.equal(makerBase(e.riskSnapshot)?.assetIssue?.retryable, false);
    assert.match(executionReason(e, ''), /open_orders 挂单列表与委托终态不符.*USDT liability 非零/);
    assert.equal(e.riskSnapshot.positions.BINANCE, '-100.3');
    return true;
  });
  await assert.rejects(read([singleAsset], { ...stale, positions: [{ ...position, user_id: '20' }] }),
    (e: unknown) => e instanceof AccountDataError && e.detail.includes('账户与请求不一致'));
  for (const mode of ['rpi', 'fok'] as const) {
    await assert.rejects(read(mixed, {}, { ...plan, mode }), (e: unknown) => e instanceof ReadFailure && e.transient);
    await assert.rejects(read(mixed, stale, { ...plan, mode }), (e: unknown) => e instanceof TerminalOpenOrdersError && !e.riskSnapshot);
  }
});

test('CrossEx 读取异常只保留本地来源和分类，原号及响应正文不进入诊断', async () => {
  const endpoint = 'orders/' + order.order_id;
  for (const [result, reason] of [
    [new Error(creds.secret), 'network'], [new Response(creds.secret, { status: 503 }), 'http'],
    [new Response(creds.secret), 'invalid'], [Response.json({ message: creds.secret }, { status: 401 }), 'auth'],
  ] as const) {
    await assert.rejects(fixture({ [endpoint]: result }).client.lookup(intent, order.order_id), (e: unknown) => {
      assert.ok(e instanceof ReadFailure && e.source === 'orders' && e.reason === reason);
      assert.doesNotMatch(e.message + JSON.stringify(e), /test-secret|19272947239792819|cx-test-1/);
      return true;
    });
  }
  await assert.rejects(fixture({ accounts: { ...account, available_margin: creds.secret } }).client.account(),
    (e: unknown) => e instanceof AccountDataError && e.detail.includes('accounts.available_margin') && !e.detail.includes(creds.secret));
});

test('CrossEx 解析可选手续费/角色字段、保持坏展示字段不阻断实盘结清与查无归档，并按过滤前条目数判定截断', async () => {
  const filledOrder = {
    ...order, executed_amount: '0.64400', fee: '1e-6', fee_coin: 'usdt',
  };
  const rebateTrade = {
    ...fixtures.history_trades[0], order_id: order.order_id, text: order.text,
    fee: '-0.000325', fee_coin: 'gt', fee_rate: '-0.0001', match_role: 'maker',
  };
  const zeroNegTrade = {
    ...fixtures.history_trades[0], transaction_id: '1201', order_id: order.order_id,
    fee: '-0.00', fee_coin: 'USDT', fee_rate: '0.0005', match_role: 'TAKER',
  };
  const parsed = await fixture({
    history_orders: [filledOrder],
    history_trades: [rebateTrade, zeroNegTrade],
  }).client.history();
  assert.equal(parsed.orders[0].executedAmount, '0.644');
  assert.equal(parsed.orders[0].fee, '0.000001');
  assert.equal(parsed.orders[0].feeCoin, 'USDT');
  assert.equal(parsed.trades[0].fee, '-0.000325');
  assert.equal(parsed.trades[0].feeCoin, 'GT');
  assert.equal(parsed.trades[0].feeRate, '-0.0001');
  assert.equal(parsed.trades[0].role, 'MAKER');
  assert.equal(parsed.trades[1].fee, '0');
  assert.equal(parsed.trades[1].feeCoin, 'USDT');
  assert.equal(parsed.trades[1].feeRate, '0.0005');
  assert.equal(parsed.trades[1].role, 'TAKER');

  // Malformed display-only fee/coin/rate/role must never block lookup() settlement or history()
  for (const bad of [
    { fee: 'bad', fee_coin: 'USDT' },
    { fee: '1e99', fee_coin: 'USDT' },
    { fee: '1e-99', fee_coin: 'USDT' },
    { fee: 0.05, fee_coin: 'USDT' },
    { fee: '', fee_coin: 'USDT' },
    { fee: null, fee_coin: null },
  ]) {
    const settled = await missingFixture({ [detailPath]: { ...order, ...bad } }).client.lookup(intent);
    assert.equal(settled?.filled, '0.1');
    assert.equal(settled?.fee, undefined);
    assert.equal(settled?.feeCoin, undefined);
  }
  const badCoinOrder = await missingFixture({ [detailPath]: { ...order, fee: '0.05', fee_coin: 'bad coin!' } }).client.lookup(intent);
  assert.equal(badCoinOrder?.fee, '0.05');
  assert.equal(badCoinOrder?.feeCoin, undefined);

  // Zero-fill order must STILL strictly reject non-zero/scientific/malformed fee (EXECUTION_FIELDS guard)
  for (const zeroBadFee of ['1e-6', '0.01', 'bad']) {
    await assert.rejects(missingFixture({
      [detailPath]: { ...order, state: 'CANCELLED', executed_qty: '0', executed_avg_price: '', fee: zeroBadFee },
    }).client.lookup(intent), OrderEvidence);
  }

  // parseAccount open_orders with PARTIALLY_FILLED must stay fail-soft on malformed fee/fee_coin and parse valid fee
  const partialBadFee = {
    ...open, state: 'PARTIALLY_FILLED', executed_qty: '0.04', executed_avg_price: '6.44',
    fee: 'bad', fee_coin: 'bad coin!',
  };
  const accBad = await fixture({ open_orders: [partialBadFee] }).client.account();
  assert.equal(accBad.openOrders[0].filled, '0.04');
  assert.equal(accBad.openOrders[0].fee, undefined);
  assert.equal(accBad.openOrders[0].feeCoin, undefined);
  const accGood = await fixture({
    open_orders: [{ ...partialBadFee, fee: '0.002', fee_coin: 'usdt' }],
  }).client.account();
  assert.equal(accGood.openOrders[0].fee, '0.002');
  assert.equal(accGood.openOrders[0].feeCoin, 'USDT');

  // proveMissing excludeTrades must tolerate malformed optional display fields on unrelated trades
  const sent = Number(stamp);
  const messyOther = {
    ...otherTrade, create_time: String(sent),
    fee: 'bad', fee_coin: 123, fee_rate: '1e99', match_role: 'UNKNOWN',
  };
  const nowSpy = Date.now;
  Date.now = () => sent + 180_000;
  try {
    await missingFixture({ history_trades: [messyOther] }).client.proveMissing(intent, sent);
  } finally {
    Date.now = nowSpy;
  }

  // Truncation is detected BEFORE filtering non-KORU rows and also via pagination headers
  const nonKoruOrders = Array.from({ length: 99 }, (_, i) => ({
    ...order, order_id: String(5000 + i), symbol: 'GATE_FUTURE_ETH_USDT',
  }));
  const nonKoruTrades = Array.from({ length: 99 }, (_, i) => ({
    ...fixtures.history_trades[0], transaction_id: String(8000 + i), symbol: 'GATE_FUTURE_ETH_USDT',
  }));
  const fullPage = await fixture({
    history_orders: [order, ...nonKoruOrders],
    history_trades: [fixtures.history_trades[0], ...nonKoruTrades],
  }).client.history();
  assert.equal(fullPage.orders.length, 1);
  assert.equal(fullPage.trades.length, 1);
  assert.equal(fullPage.ordersTruncated, true);
  assert.equal(fullPage.tradesTruncated, true);

  const byHeader = await fixture({
    history_orders: Response.json([order], { headers: { 'X-Pagination-Total': '120' } }),
    history_trades: Response.json([fixtures.history_trades[0]], { headers: { 'X-Pagination-Limit': '1' } }),
  }).client.history();
  assert.equal(byHeader.ordersTruncated, true);
  assert.equal(byHeader.tradesTruncated, true);

  const exactHeader = await fixture({
    history_orders: Response.json([order], { headers: { 'X-Pagination-Total': '1', 'X-Pagination-Offset': '0', 'X-Pagination-Limit': '100' } }),
    history_trades: Response.json([fixtures.history_trades[0]], { headers: { 'X-Pagination-Total': '1', 'X-Pagination-Offset': '0', 'X-Pagination-Limit': '100' } }),
  }).client.history();
  assert.equal(exactHeader.ordersTruncated, false);
  assert.equal(exactHeader.tradesTruncated, false);

  // Offset, Content-Range, contradictory total (< rawCount), and malformed pagination headers all mark truncated
  for (const headers of [
    { 'X-Pagination-Offset': '100' },
    { 'Content-Range': 'items 0-0/5' },
    { 'X-Pagination-Total': '0' },
    { 'X-Pagination-Total': 'abc' },
    { 'X-Pagination-Limit': '0' },
  ]) {
    const flagged = await fixture({
      history_orders: Response.json([order], { headers }),
      history_trades: Response.json([fixtures.history_trades[0]], { headers }),
    }).client.history();
    assert.equal(flagged.ordersTruncated, true);
    assert.equal(flagged.tradesTruncated, true);
  }
});

test('CrossEx 持仓上限与身份只认非零实仓，换仓可检测，乱序和坏上限不影响只减读仓', async () => {
  const long = { ...position, position_id: 'old-id', create_time: stamp, max_leverage: '10.0' };
  const short = { ...fixtures.positions[1], position_id: 'short-id' };
  const read = (positions: unknown[]) => fixture({ positions }).client.account();
  const before = await read([long, short]);
  assert.deepEqual(before.positionMaxLeverage, { GATE: '10' });
  assert.match(before.positionVersion!, /^[a-f0-9]{64}$/);
  assert.ok(!JSON.stringify(before).includes('old-id'));
  const reordered = await read([short, { ...long, max_leverage: 'bad' }]);
  assert.equal(reordered.positionVersion, before.positionVersion);
  assert.equal(reordered.positionMaxLeverage?.GATE, null);
  assert.deepEqual(reordered.positions, before.positions);
  for (const blank of ['', null]) {
    const missing = await read([{ ...long, max_leverage: blank }, short]);
    assert.equal(missing.positionMaxLeverage, undefined);
    assert.equal(missing.positionVersion, before.positionVersion);
    const sibling = await read([{ ...long, max_leverage: blank }, { ...short, max_leverage: '15' }]);
    assert.deepEqual(sibling.positionMaxLeverage, { BINANCE: '15' });
    assert.equal(Object.hasOwn(sibling.positionMaxLeverage!, 'GATE'), false);
  }
  assert.notEqual((await read([{ ...long, position_id: 'new-id' }, short])).positionVersion, before.positionVersion);
  assert.notEqual((await read([long, { ...short, create_time: stamp }])).positionVersion, before.positionVersion);
  const empty = await read([{ ...long, position_qty: '0' }]);
  assert.equal(empty.positionVersion, undefined);
  assert.equal(empty.positionMaxLeverage, undefined);
  await assert.rejects(read([{ ...long, leverage: '5' }, short]), /持仓与实时杠杆不一致/);
});

test('CrossEx rejects incomplete or mismatched private evidence and flags low margin without hiding positions', async () => {
  for (const override of [
    { accounts: { ...account, user_id: '20' } }, { accounts: { ...account, account_mode: 'ISOLATED_EXCHANGE' } },
    { accounts: { ...account, account_mode: null, exchange_type: null } },
    { accounts: { ...account, position_mode: 'DUAL' } }, { accounts: { ...account, available_margin: null } },
    { positions: [position, position] }, { positions: [{ ...position, margin_mode: 'ISOLATED' }] },
    { positions: [{ ...position, position_qty: '0', position_value: '17' }] },
    { positions: [{ ...position, symbol: ' ' + gate }] },
    { positions: [{ ...position, position_qty: '' }] }, { positions: [{ ...position, risk_limits: [{ symbol: okx, tiers }] }] },
    { positions: [{ ...position, risk_limits: [{ symbol: gate, tiers: [] }] }] },
    { open_orders: [order] }, { open_orders: [open, open] }, { open_orders: null },
    { open_orders: Array(1000).fill({ symbol: 'BINANCE_FUTURE_ETH_USDT' }) },
    { 'positions/leverage': { [binance]: '20', [gate]: '25' } },
  ]) await assert.rejects(fixture(override).client.account());
  await assert.rejects(fixture({}, undefined, '20').client.account(), /账户/);
  const im = await fixture({ accounts: { ...account, initial_margin_rate: '0.99' } }).client.account();
  assert.match(im.openBlocked!, /初始/);
  const mm = await fixture({ accounts: { ...account, maintenance_margin_rate: '1' } }).client.account();
  assert.match(mm.openBlocked!, /维持/);
  assert.equal(mm.positions.GATE, '100.3');
});

test('CrossEx accepts an empty cross account with zero margin rates, checks missing leverage directly', async () => {
  const empty = {
    ...account, account_mode: undefined, initial_margin: '0', maintenance_margin: '0',
    initial_margin_rate: '0', maintenance_margin_rate: '0', available_margin: '123.123456789012345678901',
  };
  const { client } = fixture({ accounts: empty, positions: [], open_orders: [] });
  const snapshot = await client.account();
  assert.equal(snapshot.openBlocked, null);
  assert.equal(snapshot.available, empty.available_margin);
  assert.deepEqual(snapshot.positions, { GATE: '0', OKX: '0', BINANCE: '0' });
  const { client: sparse, calls } = fixture({ 'positions/leverage': { [binance]: '20', [gate]: '25' } });
  await assert.rejects(sparse.account(), /杠杆/);
  assert.equal(calls.at(-1)!.query, 'symbols=' + okx);
});

test('CrossEx lookup checks terminal identity and economics, falls back to exact history, absence remains unknown', async () => {
  const path = 'orders/' + intent.text;
  const report = await fixture({ [path]: order }).client.lookup(intent);
  assert.equal(report?.terminal, true);
  const accepted = fixture({ ['orders/' + order.order_id]: order });
  assert.deepEqual(await accepted.client.lookup(intent, order.order_id), report);
  assert.equal(accepted.calls[0].path, 'orders/' + order.order_id);
  await assert.rejects(fixture({ 'orders/10': order }).client.lookup(intent, '10'));
  for (const patch of [
    { text: 'other' }, { client_order_id: 'other' }, { symbol: binance }, { side: 'SELL' }, { user_id: '20' },
    { qty: '1' }, { executed_qty: '0' }, { executed_qty: '0.21' }, { reduce_only: 'true' }, { price: '6.46' },
    { type: 'MARKET' }, { position_side: 'LONG' }, { time_in_force: 'IOC' }, { executed_avg_price: '6.46' },
    { state: 'CANCELLED', executed_qty: '0', executed_avg_price: '0', executed_amount: '0.644' },
    { state: 'CANCELLED', executed_qty: '0', executed_avg_price: '0', last_executed_qty: '0.1' },
    { state: 'UNRECOGNIZED' }, { state: 'REJECT' },
  ]) await assert.rejects(fixture({ [path]: { ...order, ...patch } }, undefined, '19').client.lookup(intent));
  const missing = () => Response.json({ label: 'TRADE_ORDER_NOT_FOUND_ERROR' }, { status: 404 });
  const { client, calls } = fixture({ [path]: missing(), history_orders: [order] });
  assert.deepEqual(await client.lookup(intent), report);
  assert.deepEqual(calls.map(r => [r.method, r.path, r.query]), [['GET', path, ''], ['GET', 'history_orders', 'text=' + intent.text]]);
  assert.equal(await fixture({ [path]: missing(), history_orders: [] }).client.lookup(intent), null);
  await assert.rejects(fixture({ [path]: missing(), history_orders: [order, order] }).client.lookup(intent));
});

const detailPath = 'orders/' + intent.text;
const notFound = () => Response.json({ label: 'TRADE_ORDER_NOT_FOUND_ERROR' }, { status: 404 });
const missingFixture = (overrides: Record<string, unknown> = {}) => fixture({
  [detailPath]: notFound(), history_orders: [], history_trades: [], ...overrides,
}, undefined, '19');
const otherTrade = { ...fixtures.history_trades[0], user_id: '19', order_id: '9988', text: 'koru-other' };

function tracker(orderId: string | null = null) {
  const seen: Observation[] = [];
  const watch: EvidenceWatch = {
    uid: '19', intent, orderId, record(rows) {
      assert.ok(rows.length);
      seen.push(...rows);
    },
  };
  return { watch, seen };
}
const knownTrade = { ...otherTrade, order_id: order.order_id, text: intent.text, qty: '0.03', price: '6.4400' };

const uuid = 'e7caf318-01be-49ed-84f8-f4ef404b284e';
const maker: Intent = { ...intent, text: 'koru-r-' + uuid, tif: 'RPI' };
const ordinary: Intent = { ...intent, text: 'koru-m-' + uuid, tif: 'POC' };
const hedge: Intent = { ...intent, side: 'SELL', venue: 'OKX', text: 'koru-i-' + uuid + '-0123456789abcdef', tif: 'IOC' };
const makerRow = { ...order, text: maker.text, time_in_force: 'RPI', state: 'PARTIALLY_FILLED', executed_qty: '0.03' };
const ack = { text: maker.text, order_id: order.order_id };
const byId = 'orders/' + ack.order_id;

test('Hyperliquid 主盘新单只接受 USDC 限价 POC/IOC，原号、数量、价格和只减标记不变', async () => {
  const symbol = 'HYPERLIQUID_FUTURE_PUMP_USDC';
  const target: Intent = { ...ordinary, venue: 'HYPERLIQUID', symbol, text: 'cx-m-' + uuid, price: '0.003', qty: '10000' };
  for (const next of [target, { ...target, tif: 'IOC' as const, text: 'cx-i-' + uuid + '-0123456789abcdef', reduceOnly: true }]) {
    const { client, calls } = fixture({ orders: { ...ack, text: next.text } }, () => {}, '19');
    assert.equal(await client.place(next), ack.order_id);
    assert.deepEqual(JSON.parse(calls[0].body), { symbol, text: next.text, side: next.side, qty: next.qty,
      price: next.price, type: 'LIMIT', time_in_force: next.tif, position_side: 'NONE', reduce_only: String(next.reduceOnly) });
  }
  const { client, calls } = fixture({}, () => {}, '19');
  for (const patch of [{ symbol: 'HYPERLIQUID_FUTURE_PUMP_USDT' }, { price: '0.123456' }, { price: '0.0000001' },
    { price: '501' }, { tif: 'FOK', text: 'cx-f-' + uuid }, { tif: undefined, text: 'cx-f-' + uuid },
    { tif: 'RPI', text: 'cx-r-' + uuid }, { orderType: 'MARKET', price: '', tif: 'IOC' }] as const) {
    await assert.rejects(client.place({ ...target, ...patch }), OrderRejected);
  }
  assert.equal(calls.length, 0);
});

test('Aster 同一拒单在查单、推送和历史展示脱敏诊断，文本不授予自动触价重挂', async () => {
  const symbol = 'ASTER_FUTURE_MAGMA_USDT';
  const target: Intent = { ...ordinary, venue: 'ASTER', symbol, side: 'SELL', text: 'cx-m-' + uuid, qty: '5', price: '3.10492' };
  const raw = { ...order, symbol, text: target.text, exchange_type: 'ASTER', business_type: 'FUTURE', attribute: 'COMMON',
    time_in_force: 'POC', qty: target.qty, price: target.price, side: target.side, executed_qty: '0', executed_avg_price: '0', state: 'REJECT' };
  const watch: EvidenceWatch = { uid: raw.user_id, orderId: raw.order_id, intent: target, record() {} };
  const msg = 'Due to the order could not be executed as maker, the Post Only order will be rejected. The order will not be recorded in the order history';
  for (const [reason, expected] of [
    [msg, msg], [JSON.stringify({ code: -5022, msg, extra: creds.secret }), '-5022 · ' + msg],
    ['Post only order would have immediately matched, bbo was 3.10634', 'Post only order would have immediately matched, bbo was 3.10634'],
    ['EC_PostOnlyWillTakeLiquidity', 'EC_PostOnlyWillTakeLiquidity'],
    [{ code: -2019, msg: 'Margin is insufficient.' }, '-2019 · Margin is insufficient.'],
    ['-5022', '-5022'], [-5022, '-5022'], ['51008', '51008'], [51008, '51008'],
    ['-5022: Order rejected', '-5022 · Order rejected'],
    ['label: PRICE_TOO_DEVIATED, message: order price 3.1 while mark price 3.9', 'PRICE_TOO_DEVIATED · order price 3.1 while mark price 3.9'],
    ['可用保证金不足', '可用保证金不足'], ['', '交易所未提供拒单原因'],
  ] as const) {
    const row = { ...raw, reason };
    const { client } = fixture({ [byId]: row, history_orders: [row] }, () => {}, '19');
    for (const parsed of [pushedOrder(row, watch), await client.lookup(target, ack.order_id),
      (await client.historyPage!('orders', 'ASTER', 1, symbol)).rows[0]]) {
      assert.equal(parsed?.rejectionReason, expected);
      assert.equal(parsed?.rejection, undefined);
      assert.equal(parsed?.makerZero, undefined);
      assert.ok(!JSON.stringify(parsed).includes(creds.secret));
    }
  }
  for (const reason of ['Order rejected ' + creds.secret, 'token=abc', 'Order rejected 0xF0DEA123ABC1234',
    'order rejected user_id 123456', 'order rejected account 123456', 'order rejected https://example.org/', 'order rejected\nhello', '{bad-json',
    'API_KEY_VALUE', { code: 'API_SECRET', message: creds.secret },
    'order failed <script>', '订单'.repeat(3000), { message: 'Authorization: Bearer abc', extra: creds.secret }]) {
    const report = pushedOrder({ ...raw, reason }, watch);
    assert.ok(['交易所返回的原因无法安全显示', 'Order rejected …'].includes(report.rejectionReason!));
    assert.equal(report.rejectionCode, undefined);
    assert.ok(!JSON.stringify(report).includes(creds.secret));
  }
  for (const reason of ['Order rejected for account (12345678)', 'Order rejected, OTP: 123456',
    '订单拒绝，账户：12345678', 'Order rejected: 12345678', 'Order rejected: user number #12345678',
    { code: -2019, msg: 'Margin is insufficient, OTP: 123456' }, 'Order rejected for wallet 123456',
    'Order rejected 123456', '12345678', '账户余额不足，编号 12345678']) {
    const report = pushedOrder({ ...raw, reason }, watch);
    assert.doesNotMatch(JSON.stringify(report), /123456/);
  }
  for (const reason of ['110123 is your verification code', '110123: 验证码', '51008: account id',
    '110123 账户编号', 'code: 110123, message: OTP', '110123: order rejected for account']) {
    const report = pushedOrder({ ...raw, reason }, watch);
    assert.doesNotMatch(JSON.stringify(report), /110123|51008/);
  }
});

test('CrossEx Aster 只发本合约限价单，查撤按原号和专户，中文合约查询签名按实际请求编码', async () => {
  const symbol = 'ASTER_FUTURE_MAGMA_USDT', rollback = 'cx-br-' + uuid + '-0123456789abcdef';
  const target: Intent = { ...ordinary, venue: 'ASTER', symbol, text: 'cx-m-' + uuid, qty: '10', price: '1' };
  for (const next of [target, { ...target, side: 'SELL' as const, tif: 'IOC' as const, text: 'cx-i-' + uuid + '-0123456789abcdef' },
    { ...target, tif: 'IOC' as const, text: rollback, reduceOnly: true }]) {
    const { client, calls } = fixture({ orders: { ...ack, text: next.text } }, () => {}, '19');
    assert.equal(await client.place(next), ack.order_id);
    assert.deepEqual(JSON.parse(calls[0].body), { symbol, text: next.text, side: next.side, qty: '10', price: '1',
      type: 'LIMIT', time_in_force: next.tif, position_side: 'NONE', reduce_only: String(next.reduceOnly) });
  }
  const { client, calls } = fixture({ history_trades: [], 'positions/leverage': { symbol, leverage: '2' } }, () => {}, '19');
  for (const patch of [{ symbol: 'ASTER_FUTURE_MAGMA_USDC' }, { symbol: 'BYBIT_FUTURE_MAGMA_USDT' },
    { tif: 'FOK', text: 'cx-f-' + uuid }, { tif: undefined }, { tif: 'RPI', text: 'cx-r-' + uuid },
    { orderType: 'MARKET', tif: 'IOC', price: '' }, { tif: 'IOC', text: rollback }] as const) {
    await assert.rejects(client.place({ ...target, ...patch }), OrderRejected);
  }
  await assert.rejects(client.setLeverage('ASTER', '2', 'ASTER_FUTURE_MAGMA_USDC'), OrderRejected);
  assert.equal(calls.length, 0);
  await client.setLeverage('ASTER', '2', symbol);
  assert.deepEqual(JSON.parse(calls[0].body), { symbol, leverage: '2' });
  const han = 'ASTER_FUTURE_牛来_USDT';
  await client.historyPage!('trades', 'ASTER', 1, han);
  assert.ok(calls[1].query.startsWith('symbol=' + encodeURIComponent(han) + '&'));
  const path = 'orders/' + ack.order_id;
  const cancel = fixture({ [path]: { ...ack, text: target.text, user_id: '19' } }, () => {}, '19');
  await cancel.client.cancel!(target, ack.order_id);
  assert.equal(cancel.calls[0].method, 'DELETE');
  const fill = { ...order, symbol, text: target.text, time_in_force: 'POC', qty: '10', price: '1',
    executed_qty: '10', executed_avg_price: '1' };
  for (const user_id of ['19', '21']) {
    const read = fixture({ [path]: { ...fill, user_id } }, () => {}, '19');
    const result = read.client.lookup(target, ack.order_id);
    if (user_id === '19') assert.equal((await result)?.filled, '10');
    else await assert.rejects(result, OrderEvidence);
  }
});

test('CrossEx Lighter 只发同合约 POC 和限价 IOC，回退须只减，拒单不自动切模式', async () => {
  const symbol = 'LIGHTER_FUTURE_TRUMP_USDC';
  const target: Intent = { ...ordinary, venue: 'LIGHTER', symbol, text: 'cx-m-' + uuid, price: '0.751', qty: '100' };
  const rollback = 'cx-br-' + uuid + '-0123456789abcdef';
  for (const next of [target, { ...target, tif: 'IOC' as const, text: 'cx-i-' + uuid + '-0123456789abcdef' },
    { ...target, side: 'SELL' as const, tif: 'IOC' as const, text: rollback, reduceOnly: true }]) {
    const { client, calls } = fixture({ orders: { ...ack, text: next.text } }, () => {}, '19');
    assert.equal(await client.place(next), ack.order_id);
    assert.deepEqual(JSON.parse(calls[0].body), { symbol, text: next.text, side: next.side, qty: '100',
      price: '0.751', type: 'LIMIT', time_in_force: next.tif, position_side: 'NONE', reduce_only: String(next.reduceOnly) });
  }
  const { client, calls } = fixture({}, () => {}, '19');
  for (const patch of [{ symbol: 'LIGHTER_FUTURE_TRUMP_USDT' }, { symbol: 'BYBIT_FUTURE_TRUMP_USDC' },
    { tif: 'FOK', text: 'cx-f-' + uuid }, { tif: undefined, text: 'cx-f-' + uuid }, { tif: 'RPI', text: 'cx-r-' + uuid },
    { tif: 'IOC', text: rollback }, { tif: 'IOC', text: rollback.slice(0, -1), reduceOnly: true }] as const) {
    await assert.rejects(client.place({ ...target, ...patch }), OrderRejected);
  }
  await assert.rejects(client.setLeverage('LIGHTER', '2', 'LIGHTER_FUTURE_TRUMP_USDT'), OrderRejected);
  assert.equal(calls.length, 0);
  const hl = fixture({ orders: { ...ack, text: rollback } }, () => {}, '19');
  const reverse: Intent = { ...target, venue: 'HYPERLIQUID', symbol: 'HYPERLIQUID_FUTURE_TRUMP_USDC',
    tif: 'IOC', text: rollback, reduceOnly: true };
  await assert.rejects(hl.client.place({ ...reverse, reduceOnly: false }), OrderRejected);
  assert.equal(await hl.client.place(reverse), ack.order_id);
  assert.equal(hl.calls.length, 1);
  const limited = fixture({ orders: Response.json({ label: 'TRADE_LIGHTER_ORDER_LIMIT_ERROR' }, { status: 400 }) }, () => {}, '19');
  await assert.rejects(limited.client.place(target), (e: unknown) => e instanceof OrderRejected && e.fatal && /请求额度不足/.test(e.message));
  assert.equal(limited.calls.length, 1);
  const leverage = fixture({ 'positions/leverage': { symbol, leverage: '2' } }, () => {}, '19');
  await leverage.client.setLeverage('LIGHTER', '2', symbol);
  assert.deepEqual(JSON.parse(leverage.calls[0].body), { symbol, leverage: '2' });
});

test('CrossEx signs Gate POC/RPI and short-leg IOC only for their own directions, including both reduce-only exits', async () => {
  for (const base of [ordinary, maker, hedge, { ...hedge, venue: 'BINANCE' as const }]) {
    for (const reduceOnly of [false, true]) {
      const side = (base.venue === 'GATE') !== reduceOnly ? 'BUY' : 'SELL';
      const target: Intent = { ...base, side, reduceOnly };
      let checked = 0;
      const { client, calls } = fixture({ orders: { ...ack, text: target.text } }, () => { checked++; }, '19');
      assert.equal(await client.place(target), ack.order_id);
      assert.equal(checked, 1);
      assert.deepEqual(JSON.parse(calls[0].body), {
        symbol: base.venue + '_FUTURE_KORU_USDT', text: target.text, side, qty: '0.1', price: '6.45', type: 'LIMIT',
        time_in_force: target.tif, position_side: 'NONE', reduce_only: String(reduceOnly),
      });
      for (const tif of [null, undefined, 'GTC', 'FOK', 'POC', 'RPI', 'IOC'].filter(tif => tif !== base.tif)) {
        await assert.rejects(client.place({ ...target, tif } as Intent), OrderRejected);
      }
      await assert.rejects(client.place({ ...target, text: target.text.slice(0, -1) }), OrderRejected);
      await assert.rejects(client.place({ ...target, venue: base.venue === 'GATE' ? 'OKX' : 'GATE',
        side: side === 'SELL' ? 'BUY' : 'SELL' }), OrderRejected);
      await assert.rejects(client.place(target, { ...tracker().watch, intent: { ...target, tif: 'FOK' } }), OrderEvidence);
      await assert.rejects(client.proveMissing(target, Date.now() - 180_000), /双 FOK/);
      assert.equal(calls.length, 1);
    }
  }
});

test('普通 Maker 只按专户 POC 原单采证和撤单，RPI 或异号回报不能确认为本单', async () => {
  const row = { ...makerRow, text: ordinary.text, time_in_force: 'POC' };
  const { client, calls } = fixture({ [byId]: row, history_orders: [row] }, () => {}, '19');
  const { watch, seen } = tracker(ack.order_id);
  watch.intent = ordinary;
  const partial = await client.lookup(ordinary, ack.order_id, watch);
  assert.equal(partial?.tif, 'POC');
  assert.equal(partial?.filled, '0.03');
  assert.deepEqual((await client.history()).orders, [partial]);
  await client.cancel!(ordinary, ack.order_id);
  assert.deepEqual(calls.at(-1), { method: 'DELETE', path: byId, query: '', body: '' });
  for (const bad of [{ time_in_force: 'RPI' }, { text: maker.text }, { order_id: '999' }, { user_id: '20' }]) {
    const f = fixture({ [byId]: { ...row, ...bad } }, () => {}, '19');
    await assert.rejects(f.client.lookup(ordinary, ack.order_id, watch), OrderEvidence);
    seen.length = 0;
    await assert.rejects(f.client.cancel!(ordinary, ack.order_id, watch), OrderEvidence);
    if ('user_id' in bad) assert.deepEqual(seen, []);
    else assert.ok(seen.some(o => o.identityConflict));
  }
  const refused = fixture({ [byId]: Response.json({ label: 'ORDER_NOT_FOUND' }, { status: 404 }) }, () => {}, '19');
  await assert.rejects(refused.client.cancel!(ordinary, ack.order_id, watch), OrderEvidence);
  assert.deepEqual(seen, []);
  for (const f of [fixture({}, () => {}, undefined), fixture({}, undefined, '19')]) {
    await assert.rejects(f.client.place(ordinary), OrderRejected);
    await assert.rejects(f.client.cancel!(ordinary, ack.order_id));
    assert.equal(f.calls.length, 0);
  }
});

test('REST 撤单须绑定原号且只有干净的明确查无回执可供满成复查', async () => {
  const plain = { label: 'TRADE_ORDER_NOT_FOUND_ERROR', message: creds.secret };
  for (const [status, data, expected] of [
    [400, plain, true], [404, plain, true], [422, plain, true],
    [404, { ...plain, order_id: ack.order_id }, false], [404, { ...plain, user_id: '21' }, false],
    [404, { ...plain, detail: { executed_qty: '1' } }, false], [404, { ...plain, label: 'ORDER_NOT_FOUND' }, false],
    [403, plain, false], [429, plain, false], [500, plain, false],
  ] as const) {
    const { watch } = tracker(ack.order_id);
    watch.intent = ordinary;
    const { client } = fixture({ [byId]: Response.json(data, { status }) }, () => {}, '19');
    await assert.rejects(client.cancel!(ordinary, ack.order_id, watch), (err: Error) => {
      assert.equal(err instanceof CancelReplyError && err.reason === 'not-found', expected);
      assert.ok(!err.message.includes(creds.secret));
      return true;
    });
  }
  const { client } = fixture({ [byId]: Response.json(plain, { status: 404 }) }, () => {}, '19');
  await assert.rejects(client.cancel!(ordinary, ack.order_id), err => err instanceof OrderEvidence && !(err instanceof CancelReplyError));
});

test('CrossEx binds partial maker and IOC terminal reports to the original UID, text, ID, tif and limit', async () => {
  const { watch, seen } = tracker(ack.order_id);
  watch.intent = maker;
  const { client } = fixture({ [byId]: makerRow, open_orders: [makerRow] }, undefined, '19');
  const partial = await client.lookup(maker, ack.order_id, watch);
  assert.equal(partial?.tif, 'RPI');
  assert.equal(partial?.filled, '0.03');
  assert.equal(partial?.terminal, false);
  assert.deepEqual((await client.account()).openOrders, [partial]);
  assert.deepEqual(seen.splice(0), [{ orderId: ack.order_id, filled: '0.03', orderAvg: '6.44', positive: true, at: Number(stamp) }]);
  const ioc = { ...makerRow, state: 'CANCELLED', side: 'SELL', symbol: okx, time_in_force: 'IOC',
    text: hedge.text, executed_avg_price: '6.48' };
  const actual = await missingFixture({ [byId]: notFound(), history_orders: [ioc] }).client.lookup(hedge, ack.order_id);
  assert.equal(actual?.tif, 'IOC');
  assert.equal(actual?.terminal, true);
  assert.equal(actual?.filled, '0.03');
  for (const bad of [{ time_in_force: 'FOK' }, { time_in_force: 'IOC' }, { position_side: 'LONG' }, { attribute: 'ADL' },
    { user_id: undefined }, { reduce_only: 'true' }, { order_id: '999' }, { text: hedge.text }, { executed_avg_price: '6.46' }]) {
    await assert.rejects(missingFixture({ [byId]: { ...makerRow, ...bad } }).client.lookup(maker, ack.order_id, watch), OrderEvidence);
    assert.equal(seen.splice(0)[0].conflict, true);
  }
  await assert.rejects(missingFixture({ [byId]: { ...makerRow, user_id: '11' } }).client.lookup(maker, ack.order_id, watch),
    (e: Error) => e instanceof OrderEvidence && e.unrelated);
  assert.equal(seen.length, 0);
});

test('CrossEx RPI permission refusal never falls back or echoes raw private reasons, ambiguous outcomes stay unresolved', async () => {
  const denial = { label: 'TRADE_RPI_USER_NOT_SUPPORT', message: creds.secret };
  const { client, calls } = fixture({ orders: Response.json(denial, { status: 422 }) }, () => {}, '19');
  await assert.rejects(client.place(maker), (e: Error) =>
    e instanceof OrderRejected && e.message.includes('RPI 做市权限') && !e.message.includes(creds.secret));
  assert.equal(calls.length, 1);
  for (const response of [Response.json(denial, { status: 500 }), Response.json({ ...denial, ...ack }, { status: 422 })]) {
    await assert.rejects(fixture({ orders: response }, () => {}, '19').client.place(maker), (e: Error) => !(e instanceof OrderRejected));
  }
  const failed = { ...makerRow, state: 'FAIL', executed_qty: '0', executed_avg_price: '0', reason: JSON.stringify(denial) };
  const row = await missingFixture({ [byId]: failed }).client.lookup(maker, ack.order_id);
  assert.match(row!.rejection!, /RPI 做市权限/);
  assert.equal(JSON.stringify(row).includes(creds.secret), false);
});

test('CrossEx signs empty-body DELETE for the original maker only, with a synchronous final write guard', async () => {
  let checked = 0;
  const { client, calls } = fixture({ [byId]: ack }, () => { checked++; }, '19');
  await client.cancel!(maker, ack.order_id);
  await assert.rejects(client.cancel!(intent, ack.order_id));
  await assert.rejects(client.cancel!(hedge, ack.order_id));
  await assert.rejects(client.cancel!(maker, '../123'));
  assert.equal(checked, 1);
  assert.deepEqual(calls, [{ method: 'DELETE', path: byId, query: '', body: '' }]);
  for (const f of [fixture({}, () => {}, undefined), fixture({}, undefined, '19'),
    fixture({}, () => { throw new Error(creds.secret); }, '19'), fixture({}, async () => {}, '19')]) {
    await assert.rejects(f.client.cancel!(maker, ack.order_id), (e: Error) => !e.message.includes(creds.secret));
    assert.equal(f.calls.length, 0);
  }
  for (const data of [{ ...ack, order_id: '120' }, { ...ack, text: 'other' }, { ...ack, user_id: '10' },
    Response.json(ack, { status: 202 }), Response.json(ack, { status: 500 }), new Error(creds.secret)]) {
    const f = fixture({ [byId]: data }, () => {}, '19');
    await assert.rejects(f.client.cancel!(maker, ack.order_id), (e: Error) =>
      !(e instanceof OrderRejected) && !e.message.includes(creds.secret));
    assert.equal(f.calls.length, 1);
  }
});

test('CrossEx bounds RPI/IOC and DELETE requests without assuming a timeout means rejection', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0;
  const client = createClient(creds, () => { calls++; return new Promise<Response>(() => {}); }, () => {}, '19');
  const attempts = [client.place(maker), client.place(hedge), client.cancel!(maker, ack.order_id), client.lookup(maker)];
  const results = attempts.map((p, i) => assert.rejects(p, (e: Error) => !(e instanceof OrderRejected)
    && e.message.includes(i === 3 ? '读取超时' : '写入结果未知')));
  t.mock.timers.tick(2000);
  await Promise.all(results);
  assert.equal(calls, 4);
});

function privateSocket() {
  const sent: string[] = [], observed: Observation[] = [];
  const ws = {
    sent, observed, closed: 0, lost: 0,
    onopen: null as (() => void) | null,
    onclose: null as (() => void) | null,
    onmessage: null as ((e: { data: string }) => void) | null,
    send(data: string) { sent.push(data); },
    close() { this.closed++; },
    push(event: string, payload?: unknown, channel?: string, code = '100000') {
      this.onmessage?.({ data: JSON.stringify({ event, channel, payload, result: { code, message: creds.secret } }) });
    },
  };
  const client = createClient(creds, undefined, undefined, '19', url => {
    assert.equal(url, 'wss://api.gateio.ws/ws/crossex');
    return ws as unknown as WebSocket;
  });
  const watch = { ...tracker(ack.order_id).watch, intent: maker };
  const start = (owner = '19') => client.subscribe!(owner, (raw, trade) => {
    observed.push(...classify(watch, evidenceRows(raw, trade)).seen);
  }, () => { ws.lost++; });
  return { ws, start };
}

test('CrossEx private WS signs login, waits for both subscriptions, parses push evidence and disconnects on missing pong', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: Number(stamp) });
  const { ws, start } = privateSocket();
  const ready = start();
  ws.onopen!();
  const time = Math.floor(Number(stamp) / 1000);
  const sign = createHmac('sha512', creds.secret).update('channel=&event=login&time=' + time).digest('hex');
  assert.deepEqual(JSON.parse(ws.sent[0]), { time, event: 'login', payload: { api_key: creds.key, method: 'api_key', sign } });
  ws.push('login', { conn_id: 'test-conn' });
  const symbols = [gate, binance, okx];
  assert.deepEqual(ws.sent.slice(1).map(s => JSON.parse(s)), ['order', 'usertrades'].map(channel =>
    ({ time, event: 'subscribe', channel, payload: symbols })));
  for (const channel of ['usertrades', 'order']) ws.push('subscribe', symbols, channel);
  const stop = await ready;
  ws.push('subscribe', { ...makerRow, reduce_only: false }, 'order');
  ws.push('subscribe', { ...knownTrade, text: maker.text, position_side: '' }, 'usertrades');
  const common = { orderId: ack.order_id, filled: '0.03', positive: true, at: Number(stamp) };
  assert.deepEqual(ws.observed, [{ ...common, orderAvg: '6.44' }, { ...common, tradeId: '1200', tradePrice: '6.44' }]);
  t.mock.timers.tick(2000);
  assert.deepEqual(JSON.parse(ws.sent[3]), { time: time + 2, event: 'ping', channel: 'crossex.ping' });
  ws.push('ping', undefined, 'crossex.pong');
  t.mock.timers.tick(2000);
  assert.equal(ws.lost, 0);
  t.mock.timers.tick(2000);
  assert.equal(ws.lost, 1);
  stop();
  t.mock.timers.tick(5000);
  assert.equal(ws.closed, 1);
  assert.equal(ws.sent.length, 5);
});

test('CrossEx private WS rejects incomplete handshake, foreign UID, disabled channel, and ignores events after close', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  await assert.rejects(privateSocket().start('42'));
  const symbols = [gate, binance, okx];
  for (const failure of ['login', 'partial', 'missing', 'closed', 'disabled', 'foreign', 'stop']) {
    const { ws, start } = privateSocket();
    const ready = start();
    ws.onopen!();
    ws.push('login', { conn_id: 'conn' }, undefined, failure === 'login' ? '100006' : '100000');
    ws.push('subscribe', failure === 'partial' ? [gate] : symbols, 'order');
    if (failure === 'missing') {
      ws.push('subscribe', makerRow, 'order');
      t.mock.timers.tick(4000);
    } else if (failure === 'closed') ws.onclose!();
    else ws.push('subscribe', symbols, 'usertrades', failure === 'disabled' ? '100002' : '100000');
    if (failure === 'foreign' || failure === 'stop') {
      const stop = await ready;
      if (failure === 'foreign') ws.push('subscribe', { ...makerRow, user_id: '73' }, 'order');
      stop();
      ws.push('subscribe', makerRow, 'order');
      assert.deepEqual(ws.observed, []);
    } else await assert.rejects(ready, (e: Error) => !e.message.includes(creds.secret));
    assert.equal(ws.closed, 1);
    assert.equal(ws.lost, failure === 'foreign' ? 1 : 0);
  }
});

for (const [name, side, qty, price] of [
  ['oversized fill', 'BUY', '0.100000000000000001', '6.44'],
  ['buy above limit', 'BUY', '0.03', '6.450000000000000001'],
  ['sell below limit', 'SELL', '0.03', '6.449999999999999999'],
] as const) {
  test('CrossEx watch preserves positive conflict without adopting invalid economics: ' + name, async () => {
    const { watch, seen } = tracker(order.order_id);
    const venue = side === 'BUY' ? 'GATE' : 'BINANCE';
    const trade = { ...knownTrade, symbol: venue === 'GATE' ? gate : binance, side, qty, price };
    const { client } = missingFixture({ history_trades: [trade] });
    await assert.rejects(client.history({ ...watch, intent: { ...intent, venue, side } }), OrderEvidence);
    assert.equal(seen.length, 1);
    assert.partialDeepStrictEqual(seen[0], { conflict: true, positive: true });
    assert.equal(Object.hasOwn(seen[0], 'filled'), false);
  });
}

test('CrossEx watch matches an empty client reference by known exchange order ID', async () => {
  const { watch, seen } = tracker(order.order_id);
  await missingFixture({ history_trades: [{ ...knownTrade, text: '' }] }).client.history(watch);
  assert.deepEqual(seen.splice(0), [{
    orderId: order.order_id, tradeId: '1200', at: Number(stamp), tradePrice: '6.44', filled: '0.03', positive: true,
  }]);
  await missingFixture({ history_orders: [{ ...order, text: '' }] }).client.history(watch);
  assert.deepEqual(seen, [{ orderId: order.order_id, at: Number(stamp), filled: '0.1', orderAvg: '6.44', positive: true }]);
});

for (const accounts of [{}, null, { user_id: '' }]) {
  test('CrossEx watch on replacement credentials trusts only explicitly owned rows after HTTP 200 ' + JSON.stringify(accounts), async () => {
    const matched = { ...open, client_order_id: intent.text, state: 'PARTIALLY_FILLED', executed_qty: '0.03', executed_avg_price: '6.44' };
    for (const user_id of [undefined, '20', '19']) {
      const { watch, seen } = tracker();
      // No pre-bound UID: use the pending intent's watch while checking a candidate API key.
      const row = { ...matched, user_id };
      const { client } = fixture({ accounts, open_orders: accounts?.user_id === '' ? row : [row] });
      await assert.rejects(client.account(watch));
      assert.deepEqual(seen, user_id === watch.uid
        ? [{ orderId: order.order_id, at: Number(stamp), filled: '0.03', orderAvg: '6.44', positive: true }] : []);
    }
  });
}

test('CrossEx observes quantity, order ID and update time independently of a rejected report', async () => {
  const { watch, seen } = tracker();
  const partial = { ...order, executed_qty: '0.02', last_executed_qty: '0.05', update_time: 'broken' };
  await assert.rejects(missingFixture({ [detailPath]: partial }).client.lookup(intent, null, watch), OrderEvidence);
  const invalid = { ...order, executed_qty: 'bad', state: 'CANCELLED', last_executed_price: '6.44' };
  await assert.rejects(missingFixture({ history_orders: [invalid] }).client.lookup(intent, null, watch), OrderEvidence);
  const ack = { text: intent.text, order_id: order.order_id, executed_qty: '0.01', update_time: stamp };
  assert.equal(await missingFixture({ orders: ack }).client.place(intent, watch), order.order_id);
  const last = { ...ack, executed_qty: '0', last_executed_amount: '0.3' };
  await assert.rejects(missingFixture({ [detailPath]: { ...last, user_id: '19' } })
    .client.proveMissing(intent, Date.now() - 180_000, watch), OrderEvidence);
  assert.deepEqual(seen, [
    { orderId: order.order_id, filled: '0.05', positive: true },
    { orderId: order.order_id, positive: true, at: Number(stamp) },
    { orderId: order.order_id, filled: '0.01', positive: true, at: Number(stamp) },
    { orderId: order.order_id, filled: '0', positive: true, at: Number(stamp) },
  ]);
});

test('CrossEx rejects unrelated identities and only vetoes archival for a conflicting original reference', async () => {
  const { watch, seen } = tracker(order.order_id);
  const path = 'orders/' + order.order_id;
  for (const bad of [{ user_id: '20' }, { text: 'someone', order_id: '9000' }]) {
    await assert.rejects(missingFixture({ [path]: { ...order, ...bad } }).client.lookup(intent, order.order_id, watch),
      (error: Error) => error instanceof OrderEvidence && error.unrelated);
  }
  await assert.rejects(missingFixture({ history_trades: [{ ...knownTrade, user_id: '20' }] }).client.history(watch),
    (error: Error) => error instanceof OrderEvidence && error.unrelated);
  await assert.rejects(missingFixture({ orders: order }).client.place(intent, { ...watch, uid: '21' }),
    (error: Error) => error instanceof OrderEvidence && error.unrelated);
  assert.deepEqual(seen, []);
  for (const mismatch of [
    { symbol: okx }, { side: 'SELL' }, { price: '7' }, { qty: '0.2' }, { time_in_force: 'IOC' },
    { text: 'other' }, { client_order_id: 'other' }, { exchange_type: 'BINANCE' }, { reduce_only: 'true' },
  ]) {
    await assert.rejects(missingFixture({ [path]: { ...order, ...mismatch } }).client.lookup(intent, order.order_id, watch),
      (error: Error) => error instanceof OrderEvidence && !error.unrelated);
    assert.deepEqual(seen.splice(0), [{}]);
  }
  await assert.rejects(missingFixture({ [path]: { ...order, order_id: '88' } }).client.lookup(intent, order.order_id, watch),
    (error: Error) => error instanceof OrderEvidence && !error.unrelated);
  assert.deepEqual(seen.splice(0), [{ conflict: true, positive: true }]);
  const zeroSecond = { ...order, order_id: '88', state: 'CANCELLED', executed_qty: '0', executed_avg_price: '' };
  await assert.rejects(missingFixture({ [path]: zeroSecond }).client.lookup(intent, order.order_id, watch),
    (error: Error) => error instanceof OrderEvidence && !error.unrelated);
  assert.deepEqual(seen.splice(0), [{ conflict: true }]);
  await assert.rejects(missingFixture({ orders: { order_id: '88', text: intent.text } }).client.place(intent, watch),
    (error: Error) => error instanceof OrderEvidence && !error.unrelated);
  assert.deepEqual(seen.splice(0), [{ conflict: true }]);
  const early = tracker();
  await assert.rejects(missingFixture({ [path]: { ...order, order_id: '88' } }).client.lookup(intent, order.order_id, early.watch), OrderEvidence);
  assert.deepEqual(early.seen, [{ conflict: true, positive: true }]);
});

test('CrossEx captures all trade observations, including duplicate IDs, before sibling and list validation', async () => {
  const { watch, seen } = tracker(order.order_id);
  const later = { ...knownTrade, user_id: undefined, text: undefined, qty: '0.04', price: '6.42', create_time: String(Number(stamp) + 1) };
  await assert.rejects(missingFixture({ history_orders: [null], history_trades: [knownTrade, later] }).client.history(watch));
  const first = { orderId: order.order_id, tradeId: '1200', at: Number(stamp), tradePrice: '6.44', filled: '0.03', positive: true };
  assert.deepEqual(seen.splice(0), [first, { ...first, tradePrice: '6.42', filled: '0.04', at: Number(stamp) + 1 }]);
  await assert.rejects(missingFixture({ history_trades: [null, knownTrade] }).client.history(watch));
  assert.deepEqual(seen.splice(0), [first]);
  await assert.rejects(missingFixture({ history_trades: [knownTrade] }).client.proveMissing(intent, Date.now() - 180_000, watch), OrderEvidence);
  assert.deepEqual(seen.splice(0), [first]);
  await assert.rejects(missingFixture({ history_orders: [null, order] }).client.proveMissing(intent, Date.now() - 180_000, watch), OrderEvidence);
  assert.deepEqual(seen.splice(0), [{ orderId: order.order_id, at: Number(stamp), filled: '0.1', orderAvg: '6.44', positive: true }]);
});

test('CrossEx waits for late evidence on sibling failures and reports before the other read settles', async () => {
  const { watch, seen } = tracker();
  const later = (value: unknown) => new Promise<Response>(resolve => setImmediate(() => resolve(Response.json(value))));
  const matched = { ...open, client_order_id: intent.text, user_id: undefined };
  await assert.rejects(missingFixture({ accounts: new Error(), open_orders: later([null, matched]) }).client.account(watch));
  assert.deepEqual(seen.splice(0), [{ orderId: order.order_id, at: Number(stamp), filled: '0' }]);
  await assert.rejects(missingFixture({ history_orders: new Error(), history_trades: later([knownTrade]) }).client.history(watch));
  assert.equal(seen.splice(0)[0].tradeId, '1200');
  let finish!: (r: Response) => void;
  const waiting = new Promise<Response>(resolve => { finish = resolve; });
  const read = missingFixture({ history_orders: [order], history_trades: waiting }).client.history(watch);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(seen[0]?.filled, '0.1');
  finish(Response.json([]));
  await read;
});

test('CrossEx never swallows a ledger callback failure', async () => {
  const failure = new Error('ledger offline');
  const watch = { ...tracker().watch, record: () => { throw failure; } };
  const { client } = missingFixture({ [detailPath]: order, history_trades: [knownTrade], orders: order });
  await assert.rejects(client.lookup(intent, null, watch), e => e === failure);
  await assert.rejects(client.place(intent, watch), e => e === failure);
  await assert.rejects(client.history(watch), e => e === failure);
  await assert.rejects(missingFixture({ history_orders: new Error(), history_trades: [knownTrade] })
    .client.history(watch), e => e === failure);
});

test('CrossEx replacement credentials require matching UID before accepting anonymous open orders', async () => {
  const { watch, seen } = tracker();
  const row = { ...open, client_order_id: intent.text, user_id: undefined };
  const read = (accounts: unknown, entry: object) => fixture({
    accounts, open_orders: [entry], positions: new Error('unavailable'),
  }).client.account(watch);
  await assert.rejects(read({ ...account, user_id: '20' }, row));
  await assert.rejects(read(new Error(), row));
  assert.equal(seen.length, 0);
  await assert.rejects(read(account, row));
  assert.equal(seen.splice(0)[0].orderId, order.order_id);
  await assert.rejects(read(new Error(), { ...row, user_id: '19' }));
  assert.equal(seen.splice(0)[0].orderId, order.order_id);
});

test('CrossEx accepts empty or null optional live fields while rejecting invalid or contradictory execution amounts', async () => {
  const cancelled = {
    ...order, state: 'CANCELLED', executed_qty: '0', executed_amount: '0.000', executed_avg_price: '0',
    last_executed_qty: '0', last_executed_amount: '0', last_executed_price: '0.00', fee: '0',
  };
  assert.equal((await missingFixture({ [detailPath]: cancelled }).client.lookup(intent))?.filled, '0');
  const execFields = ['executed_amount', 'executed_avg_price', 'last_executed_qty', 'last_executed_amount', 'last_executed_price', 'fee'] as const;
  for (const blank of ['', null]) {
    const emptyExec = Object.fromEntries(execFields.map(k => [k, blank]));
    const { watch, seen } = tracker();
    const fromDetail = await missingFixture({ [detailPath]: { ...cancelled, ...emptyExec } }).client.lookup(intent, null, watch);
    assert.equal(fromDetail?.filled, '0');
    assert.equal(fromDetail?.average, null);
    assert.equal(seen.splice(0)[0]?.positive, undefined);
    const fromHistory = await missingFixture({ history_orders: [{ ...cancelled, ...emptyExec }] }).client.lookup(intent);
    assert.equal(fromHistory?.filled, '0');
  }
  for (const key of ['last_executed_amount', 'last_executed_price', 'fee']) {
    for (const value of ['0.000000000000000001', '-1', 'invalid', 0]) {
      const row = { ...cancelled, [key]: value };
      await assert.rejects(missingFixture({ [detailPath]: row }).client.lookup(intent), OrderEvidence);
      await assert.rejects(missingFixture({ history_orders: [row] }).client.lookup(intent), OrderEvidence);
    }
  }
  for (const blank of ['', null]) {
    const filledOrder = await missingFixture({
      [detailPath]: { ...order, executed_amount: blank, last_executed_qty: blank },
    }).client.lookup(intent);
    assert.equal(filledOrder?.filled, '0.1');
  }
  await assert.rejects(missingFixture({ [detailPath]: { ...order, executed_amount: '0' } }).client.lookup(intent), OrderEvidence);
  await assert.rejects(missingFixture({ [detailPath]: { ...order, last_executed_qty: '0.2' } }).client.lookup(intent), OrderEvidence);
  const acc1 = await fixture({
    accounts: { ...account, account_mode: '' },
    positions: [{ ...position, margin_mode: '', isolated_margin: '', leverage: '' }],
  }).client.account();
  assert.equal(acc1.positions.GATE, '100.3');
  const acc2 = await fixture({
    accounts: { ...account, exchange_type: '' },
    positions: [{ ...position, position_qty: '0', position_value: '' }],
  }).client.account();
  assert.equal(acc2.positions.GATE, '0');
  await assert.rejects(fixture({ accounts: { ...account, account_mode: '', exchange_type: '' } }).client.account());
});

test('CrossEx candidateAccount uses ReadBatch capture without throwing OrderEvidence and always closes openOrdersDone', async () => {
  const captured: Array<{ data: unknown; trade: boolean }> = [];
  let doneCount = 0;
  const batch: ReadBatch = {
    uid: '19',
    record() {},
    capture(data, trade) { captured.push({ data, trade }); },
    openOrdersDone() { doneCount++; },
  };
  const conflictingOpen = { ...open, client_order_id: intent.text, order_id: '88' };
  const snap = await fixture({ open_orders: [conflictingOpen] }).client.account(batch);
  assert.equal(snap.uid, '19');
  assert.equal(doneCount, 1);
  assert.equal(captured.length, 1);
  assert.equal(captured[0].trade, false);
  assert.deepEqual(captured[0].data, [JSON.parse(JSON.stringify(conflictingOpen))]);

  // Verify real privateReads ReadBatch records conflict from conflicting open order without blocking key rotation
  let evidence: PendingEvidence = { ...emptyEvidence(), pendingId: order.order_id };
  const { accountReads, historyPages } = ledgerStore();
  const book = {
    accountReads, historyPages,
    get state() { return { binding: { uid: '19', fingerprint: 'fp' }, job: { id: 'j1', plan: {}, pending: intent } }; },
    get evidence() { return evidence; },
    blocked: false,
    saveEvidence(next: PendingEvidence) { evidence = next; },
  } as unknown as Book;
  const reads = privateReads(book);
  const read = reads.begin()!;
  const rotated = await fixture({ open_orders: [conflictingOpen] }).client.account(read.watch);
  assert.equal(rotated.uid, '19');
  assert.equal(evidence.pendingConflict, true);
  assert.equal(evidence.pendingId, order.order_id);
  assert.equal(accountReads.size, 1);
  read.historyDone();
  assert.equal(accountReads.size, 0);
  assert.equal(await reads.settle(intent.text, () => 'settled'), 'settled');
  assert.equal(evidence.pendingConflict, true);
  assert.equal(evidence.pendingId, order.order_id);

  captured.length = 0;
  doneCount = 0;
  await assert.rejects(fixture({ accounts: { ...account, user_id: '20' }, open_orders: [conflictingOpen] }).client.account(batch));
  assert.equal(doneCount, 1);
  assert.equal(captured.length, 0);

  doneCount = 0;
  await assert.rejects(fixture({ accounts: new Error('down'), open_orders: new Error('down') }).client.account(batch));
  assert.equal(doneCount, 1);
});

test('CrossEx ReadBatch persists pendingConflict on second matching order_id both with initialId and mid-batch binding', () => {
  const makeBook = (initialPendingId: string | null) => {
    let evidence: PendingEvidence = { ...emptyEvidence(), pendingId: initialPendingId };
    const book = {
      accountReads: new Map(),
      get state() { return { binding: { uid: '19', fingerprint: 'fp' }, job: { id: 'j1', plan: {}, pending: intent } }; },
      get evidence() { return evidence; },
      blocked: false,
      saveEvidence(next: PendingEvidence) { evidence = next; },
    } as unknown as Book;
    return { book, getEvidence: () => evidence };
  };

  // Case 1: initialId already set before batch starts
  const b1 = makeBook(order.order_id);
  const r1 = privateReads(b1.book).begin()!;
  r1.watch.capture([{ ...order, order_id: '88' }], false);
  assert.equal(b1.getEvidence().pendingId, order.order_id);
  assert.equal(b1.getEvidence().pendingFill, '0');
  assert.equal(b1.getEvidence().pendingConflict, true);
  assert.equal(b1.getEvidence().pendingPositive, true);
  r1.watch.openOrdersDone();
  r1.historyDone();
  assert.equal(b1.getEvidence().pendingConflict, true);
  assert.equal(b1.getEvidence().pendingId, order.order_id);

  // Case 2: !initialId, pendingId committed mid-batch, then second order_id arrives in capture()
  const b2 = makeBook(null);
  const r2 = privateReads(b2.book).begin()!;
  b2.book.saveEvidence({ ...b2.getEvidence(), pendingId: order.order_id, pendingFill: '0.04', orderEvidence: true });
  r2.watch.capture([{ ...order, order_id: '88', executed_qty: '0', state: 'CANCELLED', executed_avg_price: '' }], false);
  assert.equal(b2.getEvidence().pendingConflict, true);
  assert.equal(b2.getEvidence().pendingId, order.order_id);
  assert.equal(b2.getEvidence().pendingFill, '0.04');
  r2.watch.openOrdersDone();
  r2.historyDone();
  assert.equal(b2.getEvidence().pendingConflict, true);
  assert.equal(b2.getEvidence().pendingReads, 0);
  assert.equal(b2.getEvidence().pendingId, order.order_id);
  assert.equal(b2.getEvidence().pendingFill, '0.04');
});

function rpiBook(evidence = emptyEvidence(), iocEvidence?: PendingEvidence) {
  return {
    accountReads: new Map(),
    state: { binding: { uid: '19' }, job: { id: 'j1', plan: { mode: 'rpi' }, pending: maker, ioc: iocEvidence && hedge } },
    get evidence() { return evidence; },
    get iocEvidence() { return iocEvidence; },
    saveEvidence(next: PendingEvidence, slot: 'pending' | 'ioc') {
      if (slot === 'ioc') iocEvidence = next;
      else evidence = next;
    },
  } as unknown as Book;
}

test('拒因仅在私有推送出现时，原号、状态、时间与账户核清一致才补展示，不授权重挂', async () => {
  const symbol = 'ASTER_FUTURE_MAGMA_USDT';
  const pending: Intent = { ...ordinary, venue: 'ASTER', symbol, side: 'SELL', text: 'cx-m-' + uuid, qty: '5', price: '3.10492' };
  const row = { ...order, symbol, text: pending.text, exchange_type: 'ASTER', business_type: 'FUTURE', attribute: 'COMMON',
    time_in_force: 'POC', qty: pending.qty, price: pending.price, side: pending.side, executed_qty: '0', executed_avg_price: '0', state: 'REJECT' };
  for (const kind of ['匹配', '异时', '换连接', '异状态', '原号已有', '推送矛盾', '明确标签', '迟到旧帧', '矛盾后重放']) {
    const book = rpiBook({ ...emptyEvidence(), pendingId: row.order_id });
    book.state.job!.pending = pending;
    book.state.job!.plan.mode = 'maker';
    const push = { ...row, reason: kind === '明确标签' ? 'ORDER_POC_IMMEDIATE' : 'Margin is insufficient.' };
    capturePush(book, push, false);
    if (kind === '换连接') book.state.bindingVersion = 'rotated';
    if (kind === '推送矛盾' || kind === '矛盾后重放') capturePush(book, { ...row, reason: 'Order rejected' }, false);
    if (kind === '迟到旧帧' || kind === '矛盾后重放') {
      capturePush(book, { ...row, update_time: String(Number(stamp) - 1), reason: 'Price too low' }, false);
      if (kind === '矛盾后重放') capturePush(book, push, false);
    }
    const reply = { ...row, reason: kind === '原号已有' ? 'Price too high' : '',
      state: kind === '异状态' ? 'FAIL' : 'REJECT',
      update_time: kind === '异时' ? String(Number(stamp) + 1) : stamp };
    const result = await fixture({ [byId]: reply }, () => {}, '19').client.lookup(pending, row.order_id);
    assert.ok(result);
    if (kind === '异状态') {
      assert.throws(() => validateReport(book, result), /终态不一致/);
      assert.equal(book.evidence.pendingId, row.order_id);
    } else validateReport(book, result);
    assert.equal(result.rejectionReason, kind === '匹配' || kind === '迟到旧帧' ? push.reason : kind === '原号已有' ? reply.reason :
      kind === '明确标签' ? 'ORDER_POC_IMMEDIATE · ' + POST_ONLY_REJECTION : '交易所未提供拒单原因', kind);
    assert.equal(result.rejection, undefined);
    assert.equal(result.rejectionCode, undefined);
    assert.equal(result.makerZero, undefined);
    assert.equal(book.state.job!.pending, pending);
  }
});

test('已置冲突时再次收到反证，即使成交下限未变也必须阻断自动结清', () => {
  const book = rpiBook();
  const watch = watchEvidence(book)!;
  watch.record([{ conflict: true, makerReportConflict: true }]);
  assert.equal(book.evidence.pendingConflict, true);
  assert.deepEqual(book.evidence.pendingMakerRecheck, {});
  book.state.job!.autoResume = { checkingConflict: true, attempts: 1, until: Date.now() + 10000 };
  watch.record([{ conflict: true, makerReportConflict: true }]);
  assert.equal(book.evidence.pendingMakerRecheck, undefined);
  const legacy = rpiBook({ ...emptyEvidence(), pendingConflict: true });
  watchEvidence(legacy)!.record([{ orderId: '40', filled: '0.01' }, { conflict: true, makerReportConflict: true }]);
  assert.equal(legacy.evidence.pendingMakerRecheck, undefined);
  const other = rpiBook();
  const seen = watchEvidence(other)!;
  seen.record([{ tradeId: '1', filled: '0.01', tradePrice: '10' }]);
  seen.record([{ tradeId: '1', filled: '0.01', tradePrice: '11' }]);
  assert.equal(other.evidence.pendingConflict, true);
  assert.equal(other.evidence.pendingMakerRecheck, undefined);
});

test('RPI 页面先后于 ACK 或在 ACK 前结束，同号异原号、同原号异号都阻断', () => {
  for (const timing of ['bound', 'during', 'after']) for (const conflict of [{ text: 'foreign' }, { order_id: '999' }]) {
    let book = rpiBook();
    const batch = privateReads(book).begin()!;
    const bind = () => watchEvidence(book)!.record([{ orderId: makerRow.order_id }]);
    if (timing === 'bound') bind();
    batch.watch.capture([{ ...makerRow, ...conflict }], false);
    if (timing === 'after') {
      batch.watch.openOrdersDone();
      batch.historyDone();
      book = rpiBook(JSON.parse(JSON.stringify(book.evidence)));
    }
    if (timing !== 'bound') bind();
    assert.equal(book.evidence.pendingIdentityConflict, true);
    assert.equal(book.evidence.pendingConflict, true);
    batch.finish();
    assert.equal(book.evidence.pendingIdentityConflict, true);
  }
});

test('匹配原号时区分显式无效订单号和缺号，先后于 ACK 的无效号均阻止撤单及零成交结清', () => {
  for (const early of [true, false]) for (const orderId of [999, '000999', '', undefined]) {
    const invalid = Boolean(orderId);
    const book = rpiBook();
    const batch = privateReads(book).begin()!;
    if (!early) capturePush(book, ack, false);
    batch.watch.capture([{ ...ack, order_id: orderId }], false);
    batch.finish();
    if (early) capturePush(book, ack, false);
    assert.equal(book.evidence.pendingIdentityConflict, invalid);
    const settle = () => validateReport(book, {
      ...maker, id: ack.order_id, at: Number(stamp), filled: '0', average: null, terminal: true, status: 'CANCELLED',
    });
    if (invalid) assert.throws(settle, /委托身份/);
    else assert.doesNotThrow(settle);
  }
});

test('RPI 与 IOC 独立跨读取保留仅号成交，按号绑定时不重复计入或混入其他账户', () => {
  let book = rpiBook(emptyEvidence(), emptyEvidence());
  const batch = privateReads(book).begin()!;
  const trade = { order_id: '88', transaction_id: '87', qty: '0.02', price: hedge.price, exchange_type: 'OKX' };
  batch.watch.capture([{ ...makerRow, text: undefined }, { ...makerRow, user_id: '77', text: 'foreign' }], false);
  batch.watch.capture([trade, trade], true);
  batch.finish();
  assert.equal(book.evidence.orderEvidence, false);
  assert.equal(book.iocEvidence!.orderEvidence, false);
  book = rpiBook(structuredClone(book.evidence), structuredClone(book.iocEvidence));
  capturePush(book, ack, false);
  assert.equal(book.evidence.pendingFill, '0.03');
  assert.equal(book.evidence.pendingConflict, false);
  assert.equal(book.iocEvidence!.pendingId, null);
  watchEvidence(book, 'ioc')!.record([{ orderId: '88' }]);
  assert.equal(book.iocEvidence!.pendingFill, '0.02');
  assert.equal(book.iocEvidence!.pendingConflict, false);
  assert.equal(book.evidence.pendingFill, '0.03');
});

test('无关满页去重不阻断拒单，早到推送第 65 条仍可在 ACK 时否决撤单', () => {
  const book = rpiBook();
  const rows = Array.from({ length: 1199 }, (_, i) => ({ ...makerRow, text: 'foreign', order_id: String(i + 1) }));
  function read() {
    const batch = privateReads(book).begin()!;
    batch.watch.capture(rows.slice(0, 999), false);
    batch.watch.capture(rows.slice(999, 1099), false);
    batch.watch.capture(rows.slice(1099), true);
    batch.finish();
  }
  read();
  const snapshot = book.evidence;
  read();
  assert.equal(book.evidence, snapshot);
  for (let i = 0; i < 65; i++) capturePush(book, { ...rows[0], order_id: String(2000 + i) }, false);
  assert.equal(book.evidence.orderEvidence, false);
  assert.equal(book.evidence.pendingConflict, false);
  watchEvidence(book)!.record([{ orderId: '2064' }]);
  assert.equal(book.evidence.pendingIdentityConflict, true);
  assert.equal(book.evidence.pendingConflict, true);
});

test('候选超限阻断撤单及结清，已可按原号识别的同批无关行不占限额', () => {
  const rows = Array.from({ length: 2049 }, (_, i) => ({ ...makerRow, order_id: String(i + 1), text: 'foreign' }));
  for (const bound of [true, false]) {
    let book = rpiBook();
    const batch = privateReads(book).begin()!;
    batch.watch.capture(bound ? [...rows, ack] : rows, false);
    batch.finish();
    book = rpiBook(structuredClone(book.evidence));
    assert.equal(book.evidence.orderEvidence, true);
    if (!bound) watchEvidence(book)!.record([{ orderId: ack.order_id }]);
    assert.equal(book.evidence.pendingIdentityConflict, !bound);
    assert.equal(book.evidence.pendingConflict, !bound);
  }
});

test('CrossEx narrows history timeout to 4000ms while keeping account at 6000ms', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const never = new Promise<Response>(() => {});
  const client = createClient(creds, () => never);
  let histDone = false;
  const histPromise = client.history().catch(() => { histDone = true; });
  let accDone = false;
  const accPromise = client.account().catch(() => { accDone = true; });
  t.mock.timers.tick(3999);
  await Promise.resolve();
  assert.equal(histDone, false);
  assert.equal(accDone, false);
  t.mock.timers.tick(1);
  await histPromise;
  assert.equal(histDone, true);
  assert.equal(accDone, false);
  t.mock.timers.tick(2000);
  await accPromise;
  assert.equal(accDone, true);
});

test('CrossEx absence requires an explicit detail miss, exact order history and a bounded complete trade window', async t => {
  const sent = Number(stamp);
  t.mock.method(Date, 'now', () => sent + 180_000);
  const { client, calls } = missingFixture({ history_trades: [otherTrade] });
  await client.proveMissing(intent, sent);
  assert.deepEqual(calls.map(r => [r.method, r.path]), [
    ['GET', detailPath], ['GET', 'history_orders'], ['GET', 'history_trades'],
  ]);
  const params = (i: number) => Object.fromEntries(new URLSearchParams(calls[i].query));
  const page = { page: '1', limit: '100', from: String(sent - 120_000) };
  assert.deepEqual(params(1), { ...page, to: String(sent + 180_000), text: intent.text });
  assert.deepEqual(params(2), { ...page, to: String(sent + 120_000), symbol: gate });
  await missingFixture().client.proveMissing(intent, sent);
});

test('CrossEx never treats ambiguous network, malformed lists or a full trade page as absence', async () => {
  const sent = Date.now() - 180_000;
  for (const bad of [
    { [detailPath]: Response.json({ label: 'OTHER' }, { status: 404 }) },
    { [detailPath]: Response.json({ label: 'TRADE_ORDER_NOT_FOUND_ERROR' }, { status: 500 }) },
    { [detailPath]: new Error(creds.secret) }, { history_orders: { data: [] } },
    { history_orders: Response.json([], { status: 206 }) }, { history_orders: null },
    { history_orders: Response.json([], { headers: { 'X-Pagination-Offset': '100' } }) },
    { history_trades: Response.json([], { headers: { 'X-Pagination-Total': '10' } }) },
    { history_trades: Response.json([], { headers: { 'Content-Range': 'items 0-0/10' } }) },
    { history_trades: new Error(creds.secret) }, { history_trades: null },
    { history_trades: Array.from({ length: 100 }, (_, i) => ({
      ...otherTrade, create_time: String(sent), transaction_id: String(i + 1),
    })) },
  ]) {
    await assert.rejects(missingFixture(bad).client.proveMissing(intent, sent),
      (error: Error) => !(error instanceof OrderEvidence) && !error.message.includes(creds.secret));
  }
});

test('CrossEx contradictory or malformed order evidence permanently disqualifies a missing-order decision', async () => {
  const sent = Date.now() - 180_000;
  const trade = { ...otherTrade, create_time: String(sent) };
  for (const bad of [
    { [detailPath]: order }, { [detailPath]: { state: 'OPEN' } },
    { [detailPath]: Response.json({ label: 'TRADE_ORDER_NOT_FOUND_ERROR', order_id: '123' }, { status: 404 }) },
    { history_orders: [order] }, { history_orders: [null] }, { history_orders: [{ text: 'other' }] },
    { history_orders: Response.json([], { headers: { 'X-Pagination-Total': '1' } }) },
    { history_trades: [{ ...trade, text: intent.text }] }, { history_trades: [{ ...trade, text: null }] },
    { history_trades: [{ ...trade, symbol: binance }] }, { history_trades: [{ ...trade, user_id: '23' }] },
    { history_trades: [trade, trade] }, { history_trades: [{ ...trade, create_time: String(sent - 120_001) }] },
  ]) await assert.rejects(missingFixture(bad).client.proveMissing(intent, sent), OrderEvidence);
  await assert.rejects(missingFixture({ [detailPath]: { ...order, qty: '0.2' } }).client.lookup(intent), OrderEvidence);
  await assert.rejects(missingFixture({ history_orders: [{ state: 'CANCELLED' }] }).client.lookup(intent), OrderEvidence);
  await assert.rejects(missingFixture({ orders: { text: 'other', order_id: '11' } }).client.place(intent), OrderEvidence);
  await assert.rejects(missingFixture({ orders: Response.json({ label: 'TRADE_ORDER_DUPLICATE_ERROR' }, { status: 422 }) })
    .client.place(intent), OrderEvidence);
});

test('CrossEx refuses premature, expired, future or clock-shifted evidence', async t => {
  const now = Number(stamp);
  const clock = t.mock.method(Date, 'now', () => now);
  for (const invalid of [now - 119_999, now - 86_400_001, now + 1, NaN, Infinity, now - 120_000.1]) {
    const { client, calls } = missingFixture();
    await assert.rejects(client.proveMissing(intent, invalid), /时钟/);
    assert.equal(calls.length, 0);
  }
  await missingFixture().client.proveMissing(intent, now - 120_000);
  for (const shifted of [now - 1, now + 7000, now + 5000, NaN]) {
    let reads = 0;
    clock.mock.mockImplementation(() => ++reads <= 3 ? now : shifted);
    await assert.rejects(missingFixture().client.proveMissing(intent, now - 180_000), /时钟/);
  }
});

test('CrossEx credentials are isolated, bounded, atomically replaced, revocable and never echoed on invalid input', t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-cross-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'crossex-koru-credentials.json');
  writeFileSync(join(dir, 'cex-wick-credentials.json'), JSON.stringify(creds));
  assert.equal(readCredentials(dir), null);
  for (const value of [{ ...creds, [creds.secret]: 'x' }, { ...creds, key: 'a\nb' }, { ...creds, secret: '' }]) {
    assert.throws(() => validateCredentials(value), (e: Error) => !e.message.includes(creds.secret));
  }
  saveCredentials(dir, creds);
  assert.deepEqual(readCredentials(dir), creds);
  if (process.platform !== 'win32') {
    assert.equal(statSync(file).mode & 0o777, 0o600);
    chmodSync(file, 0o640);
    assert.throws(() => readCredentials(dir));
    chmodSync(file, 0o600);
  }
  const link = join(dir, 'unexpected');
  linkSync(file, link);
  assert.throws(() => readCredentials(dir));
  unlinkSync(link);
  saveCredentials(dir, { ...creds, secret: 'new' });
  assert.equal(readCredentials(dir)!.secret, 'new');
  writeFileSync(file, creds.secret.repeat(500));
  assert.throws(() => readCredentials(dir), (e: Error) => !e.message.includes(creds.secret));
  saveCredentials(dir, null);
  assert.equal(readCredentials(dir), null);
});

test('429 等待按较晚的截止时间计，支持秒数和日期，上限 30 秒', async () => {
  const keys = { key: 'limit-key', secret: 'limit-secret' };
  const hit = async (value: string | undefined, credentials = keys) => {
    const client = createClient(credentials, async () => new Response('', { status: 429, ...(value ? { headers: { 'retry-after': value } } : {}) }));
    await assert.rejects(client.account());
    return client.readBackoff!();
  };
  const within = (ms: number, low: number, high: number) => assert.ok(ms > low && ms <= high, String(ms));
  within(await hit('10'), 9000, 10_000);
  within(await hit(undefined), 9000, 10_000);
  within(await hit(new Date(Date.now() + 21_000).toUTCString()), 19_000, 21_000);
  within(await hit('600'), 29_000, 30_000);
  within(await hit('bad', { key: 'other-limit-key', secret: 's' }), 500, 1000);
  assert.equal(createClient({ key: 'idle-limit-key', secret: 's' }).readBackoff!(), 0);
});

test('KORU 分批开仓只以明确的原号零成或无矛盾拒单识别 FOK 流动性不足', async () => {
  const label = 'TRADE_ORDER_FOK_NOT_FILLED';
  for (const reason of [undefined, label, JSON.stringify({ label, message: 'miss' }), 'UNKNOWN',
    'TRADE_INSUFFICIENT_AVAILABLE_MARGIN_ERROR', label + ': denied', { label, order_id: '123' }]) {
    const row = { ...order, state: 'CANCELLED', executed_qty: '0', executed_avg_price: '0', reason };
    const checked = await missingFixture({ [detailPath]: row }).client.lookup(intent);
    assert.equal(!!checked?.confirmedFokMiss, reason === undefined || reason === label || String(reason).startsWith('{'));
  }
  for (const status of [400, 401, 403, 422]) {
    await assert.rejects(fixture({ orders: Response.json({ label }, { status }) }, () => {}, '19').client.place(intent),
      (e: unknown) => e instanceof OrderRejected && e.marketMiss === (status === 400 || status === 422));
  }
  for (const status of [400, 401, 429, 503]) {
    await assert.rejects(fixture({ accounts: new Response('', { status }), open_orders: [] }).client.account(),
      (e: unknown) => e instanceof ReadFailure && e.transient === (status === 429 || status === 503));
  }
  await assert.rejects(fixture({ accounts: new Response('', { status: 503 }), positions: new Response('', { status: 403 }) }).client.account(),
    (e: unknown) => e instanceof ReadFailure && e.auth && !e.transient);
  for (const extra of [{ accounts: { ...account, user_id: '20' }, open_orders: [] }, { open_orders: [open] }]) {
    await assert.rejects(fixture({ ...extra, positions: new Response('', { status: 503 }) }, undefined, '19').client.account(),
      (e: unknown) => !(e instanceof ReadFailure && e.transient));
  }
  const maker: Intent = { ...intent, venue: 'BINANCE', side: 'SELL', tif: 'POC', text: 'cx-m-11111111-1111-4111-8111-111111111111' };
  for (const extra of [{ label: 'TRADE_ORDER_NOT_FOUND_ERROR' }, { error: { code: 'conflict' } }]) {
    const reply = { text: maker.text, order_id: '88', user_id: '19', ...extra };
    const { client } = fixture({ orders: reply, 'orders/88': reply }, () => {}, '19');
    await assert.rejects(client.place(maker), OrderEvidence);
    await assert.rejects(client.cancel!(maker, '88'), OrderEvidence);
  }
  for (const reason of ['ORDER_POC_IMMEDIATE', 'ORDER_POC_IMMEDIATE: denied', { label: 'ORDER_POC_IMMEDIATE', order_id: '99' }]) {
    const row = { ...order, symbol: binance, side: 'SELL', time_in_force: 'POC', text: maker.text,
      state: 'REJECT', executed_qty: '0', executed_avg_price: '0', reason };
    const checked = await missingFixture({ ['orders/' + maker.text]: row }).client.lookup(maker);
    assert.equal(checked?.makerZero === 'touch', reason === 'ORDER_POC_IMMEDIATE');
  }
});

test('CrossEx FOK refusal whitelist classifies fatal vs liquidity rejections without leaking secrets, and parseAccount reads unified margin & fail-soft positionDetails', async () => {
  const secretMsg = { label: 'TRADE_INSUFFICIENT_AVAILABLE_MARGIN_ERROR', message: creds.secret };
  await assert.rejects(
    fixture({ orders: Response.json(secretMsg, { status: 422 }) }, () => {}, '19').client.place(intent),
    (e: Error) => e instanceof OrderRejected && e.message.includes('可用保证金不足') && !e.message.includes(creds.secret),
  );
  const fokRow = {
    ...order, state: 'REJECT', executed_qty: '0', executed_avg_price: '0',
    reason: JSON.stringify({ label: 'TRADE_ORDER_FOK_NOT_FILLED', message: creds.secret }),
  };
  const parsedFok = await missingFixture({ [detailPath]: fokRow }).client.lookup(intent);
  assert.equal(parsedFok?.confirmedFokMiss, true);
  assert.equal(parsedFok?.rejection, '目标价位流动性不足，FOK/IOC 未成交');
  assert.equal(isFatalOrderRejection(parsedFok?.rejection), false);
  assert.equal(JSON.stringify(parsedFok).includes(creds.secret), false);

  const fatalRow = {
    ...order, state: 'FAIL', executed_qty: '0', executed_avg_price: '0',
    reason: JSON.stringify({ label: 'TRADE_EXCEED_MAX_NOTIONAL', message: creds.secret }),
  };
  const parsedFatal = await missingFixture({ [detailPath]: fatalRow }).client.lookup(intent);
  assert.equal(parsedFatal?.rejection, '超出合约名义额或风险档位上限，委托已拒绝');
  assert.equal(isFatalOrderRejection(parsedFatal?.rejection), true);
  assert.equal(isFatalOrderRejection(undefined), false);

  const unknownRow = {
    ...order, state: 'REJECT', executed_qty: '0', executed_avg_price: '0',
    reason: 'RAW_UNKNOWN_' + creds.secret,
  };
  const parsedUnknown = await missingFixture({ [detailPath]: unknownRow }).client.lookup(intent);
  assert.equal(parsedUnknown?.rejection, undefined);
  assert.equal(JSON.stringify(parsedUnknown).includes(creds.secret), false);

  // Unified cross-margin account fields + fail-soft positionDetails (good values parsed, bad/zero liq_price ignored)
  const enrichedPositions = [
    {
      ...position,
      entry_price: '6.237',
      mark_price: '6.245',
      position_value: '626.3735',
      upnl: '0.8024',
      upnl_rate: '0.032',
      initial_margin: '25.0549',
      maintenance_margin: '6.2637',
      liq_price: '4.12',
    },
    {
      symbol: binance, position_side: 'SHORT', position_qty: '100.3',
      entry_price: '6.240', mark_price: '6.246', position_value: '-626.4738',
      upnl: '-0.6018', liq_price: '0', initial_margin: 'not-a-number',
    },
  ];
  const acct = await fixture({ positions: enrichedPositions, open_orders: [] }, undefined, '19').client.account();
  assert.equal(acct.maintenanceMargin, '16250');
  assert.equal(acct.initialMarginRate, '2.272727');
  assert.equal(acct.maintenanceMarginRate, '6.15');
  assert.deepEqual(acct.positionDetails?.GATE, {
    qty: '100.3', entryPrice: '6.237', markPrice: '6.245', notional: '626.3735',
    unrealizedPnl: '0.8024', unrealizedPnlRate: '0.032',
    initialMargin: '25.0549', maintenanceMargin: '6.2637', liqPrice: '4.12',
  });
  assert.deepEqual(acct.positionDetails?.BINANCE, {
    qty: '-100.3', entryPrice: '6.24', markPrice: '6.246', notional: '626.4738',
    unrealizedPnl: '-0.6018',
  });
  assert.equal(acct.positionDetails?.OKX, undefined);
});

test('CrossEx Binance 市价对冲委托不传 price、按原号与 MARKET 身份采证，拒绝伪装/越界/撤单/查无归档', async () => {
  const mktBase: Intent = {
    venue: 'BINANCE', orderType: 'MARKET', tif: 'IOC',
    text: 'koru-i-' + uuid + '-0123456789abcdef', price: '', qty: '0.1', side: 'SELL', reduceOnly: false,
  };
  for (const reduceOnly of [false, true]) {
    const side = reduceOnly ? 'BUY' : 'SELL';
    const target: Intent = { ...mktBase, side, reduceOnly };
    let checked = 0;
    const { client, calls } = fixture({ orders: { ...ack, text: target.text } }, () => { checked++; }, '19');
    assert.equal(await client.place(target), ack.order_id);
    assert.equal(checked, 1);
    const body = JSON.parse(calls[0].body);
    assert.equal('price' in body, false);
    assert.deepEqual(body, {
      symbol: binance, text: target.text, side, qty: '0.1',
      type: 'MARKET', time_in_force: 'IOC', position_side: 'NONE', reduce_only: String(reduceOnly),
    });
    for (const bad of [
      { venue: 'OKX' }, { venue: 'GATE', side: reduceOnly ? 'SELL' : 'BUY' },
      { price: '0' }, { price: '6.45' }, { tif: 'FOK' }, { tif: 'GTC' }, { tif: undefined },
      { text: 'koru-m-' + uuid }, { qty: '0' }, { side: reduceOnly ? 'SELL' : 'BUY' },
    ] as Partial<Intent>[]) {
      await assert.rejects(client.place({ ...target, ...bad } as Intent), OrderRejected);
    }
    await assert.rejects(client.cancel!(target, ack.order_id));
    await assert.rejects(client.proveMissing(target, Date.now() - 180_000), /双 FOK/);
    assert.equal(calls.length, 1);
  }

  // parseOrder / lookup / classify / validateReport accept MARKET with blank/0/avg/reference price (normalized to '') and IOC/GTC/blank tif
  const marketRow = {
    ...order, symbol: binance, side: 'SELL', type: 'MARKET', time_in_force: 'GTC',
    text: mktBase.text, price: '0', executed_qty: '0.1', executed_avg_price: '6.4400', state: 'FILLED',
  };
  for (const patch of [
    { time_in_force: 'IOC', price: '' },
    { time_in_force: 'GTC', price: '0' },
    { time_in_force: undefined, price: undefined },
    { time_in_force: 'IOC', price: '6.4400' },
    // Live Gate CrossEx echo: exchange fills a positive reference/protection price (e.g. 6.241 vs avg 6.24)
    { time_in_force: 'IOC', price: '6.241', executed_avg_price: '6.24' },
    { state: 'CANCELLED', time_in_force: 'IOC', executed_qty: '0', executed_avg_price: '0', price: '6.241' },
  ]) {
    const row = { ...marketRow, ...patch };
    const { watch, seen } = tracker(ack.order_id);
    watch.intent = mktBase;
    const found = await missingFixture({ [byId]: row, history_orders: [row] }).client.lookup(mktBase, ack.order_id, watch);
    assert.equal(found?.orderType, 'MARKET');
    assert.equal(found?.tif, 'IOC');
    assert.equal(found?.average, row.executed_qty === '0' ? null : row.executed_avg_price === '6.4400' ? '6.44' : '6.24');
    assert.equal(found?.price, '');
    assert.equal(seen.some(o => o.conflict), false, JSON.stringify(patch));
    const stubBook = {
      blocked: false,
      iocEvidence: { ...emptyEvidence(), pendingId: ack.order_id, pendingFill: row.executed_qty, pendingUpdate: Number(stamp) },
      evidence: emptyEvidence(),
      state: { job: { ioc: mktBase } },
    } as unknown as Book;
    validateReport(stubBook, found!, 'ioc');
  }

  // Reject LIMIT<->MARKET spoofing, disallowed tif, invalid/negative price, positive avg on 0-fill, ADL, wrong position_side, overfill
  for (const bad of [
    { type: 'LIMIT', time_in_force: 'IOC', price: '6.44' },
    { time_in_force: 'FOK' },
    { time_in_force: 'POC' },
    { time_in_force: 'RPI' },
    { price: '-6.241' },
    { price: 'bad' },
    { price: 6.241 as unknown as string },
    { attribute: 'ADL' },
    { position_side: 'LONG' },
    { user_id: undefined },
    { executed_qty: '0.2' },
    { reduce_only: 'true' },
  ]) {
    const { watch, seen } = tracker(ack.order_id);
    watch.intent = mktBase;
    await assert.rejects(missingFixture({ [byId]: { ...marketRow, ...bad } }).client.lookup(mktBase, ack.order_id, watch), OrderEvidence);
    assert.equal(seen.some(o => o.conflict), true, JSON.stringify(bad));
  }

  // Zero executed_qty with positive executed_avg_price still throws OrderEvidence and records positive evidence
  {
    const { watch, seen } = tracker(ack.order_id);
    watch.intent = mktBase;
    await assert.rejects(
      missingFixture({ [byId]: { ...marketRow, state: 'CANCELLED', executed_qty: '0', executed_avg_price: '6.24', price: '6.241' } }).client.lookup(mktBase, ack.order_id, watch),
      OrderEvidence,
    );
    assert.equal(seen.some(o => o.positive), true);
  }

  // MARKET row must not match a LIMIT intent
  const limitIntent: Intent = { ...mktBase, orderType: undefined, price: '6.44' };
  const limitWatch = tracker(ack.order_id);
  limitWatch.watch.intent = limitIntent;
  await assert.rejects(missingFixture({ [byId]: marketRow }).client.lookup(limitIntent, ack.order_id, limitWatch.watch), OrderEvidence);
  assert.equal(limitWatch.seen.some(o => o.conflict), true);

  // validateReport accepts non-negative reference price on MARKET and rejects LIMIT<->MARKET mismatch or negative/malformed price
  const parsedMarket = await missingFixture({ [byId]: marketRow }).client.lookup(mktBase, ack.order_id);
  const mkBook = (slotIntent: Intent) => ({
    blocked: false,
    iocEvidence: { ...emptyEvidence(), pendingId: ack.order_id, pendingFill: '0.1', pendingUpdate: Number(stamp) },
    evidence: emptyEvidence(),
    state: { job: { ioc: slotIntent } },
  }) as unknown as Book;
  validateReport(mkBook(mktBase), { ...parsedMarket!, price: '6.241' }, 'ioc');
  assert.throws(() => validateReport(mkBook(mktBase), { ...parsedMarket!, orderType: undefined, price: '6.44' }, 'ioc'));
  assert.throws(() => validateReport(mkBook(limitIntent), parsedMarket!, 'ioc'));
  assert.throws(() => validateReport(mkBook(mktBase), { ...parsedMarket!, price: '-6.241' }, 'ioc'));
  assert.throws(() => validateReport(mkBook(mktBase), { ...parsedMarket!, price: 'bad' }, 'ioc'));

  // allowConflict timeOk boundary: order.at < pendingUpdate passes ONLY for full FILLED under allowConflict=true, never for CANCELLED/partial or normal reconcile
  const conflictedBook = {
    blocked: false,
    iocEvidence: { ...emptyEvidence(), pendingId: ack.order_id, pendingFill: '0.1', pendingUpdate: Number(stamp) + 50, pendingConflict: true },
    evidence: emptyEvidence(),
    state: { job: { ioc: mktBase } },
  } as unknown as Book;
  assert.throws(() => validateReport(conflictedBook, parsedMarket!, 'ioc'));
  validateReport(conflictedBook, parsedMarket!, 'ioc', { allowConflict: true });
  const partialConflictedBook = {
    blocked: false,
    iocEvidence: { ...emptyEvidence(), pendingId: ack.order_id, pendingFill: '0.05', pendingUpdate: Number(stamp) + 50, pendingConflict: true },
    evidence: emptyEvidence(),
    state: { job: { ioc: mktBase } },
  } as unknown as Book;
  assert.throws(() => validateReport(partialConflictedBook, { ...parsedMarket!, status: 'CANCELLED', filled: '0.05' }, 'ioc', { allowConflict: true }));
  assert.throws(() => validateReport(partialConflictedBook, { ...parsedMarket!, status: 'CANCELLED', filled: '0.1' }, 'ioc', { allowConflict: true }));

  // MARKET history_trades / WS usertrades: adverse execution price accepted, overfill rejected with conflict+positive and no filled credit
  const tradeWatch = tracker(ack.order_id);
  tradeWatch.watch.intent = mktBase;
  const adverseTrade = classify(tradeWatch.watch, evidenceRows([{
    user_id: '19', symbol: binance, side: 'SELL', order_id: ack.order_id, text: mktBase.text,
    transaction_id: '7001', qty: '0.1', price: '5.00', create_time: stamp,
  }], true));
  assert.equal(adverseTrade.conflict, false);
  assert.equal(adverseTrade.seen.length, 1);
  assert.equal(adverseTrade.seen[0].filled, '0.1');
  assert.equal(adverseTrade.seen[0].tradePrice, '5');
  const overfillTrade = classify(tradeWatch.watch, evidenceRows([{
    user_id: '19', symbol: binance, side: 'SELL', order_id: ack.order_id, text: mktBase.text,
    transaction_id: '7002', qty: '0.2', price: '6.44', create_time: stamp,
  }], true));
  assert.equal(overfillTrade.conflict, true);
  assert.equal(overfillTrade.seen[0].conflict, true);
  assert.equal(overfillTrade.seen[0].positive, true);
  assert.equal(overfillTrade.seen[0].filled, undefined);

  // rememberEvidence on an unverified MARKET order (missing tif -> 'UNVERIFIED') flags conflict
  const unverifiedWatch = tracker(ack.order_id);
  unverifiedWatch.watch.intent = mktBase;
  rememberEvidence(unverifiedWatch.watch, [{ ...parsedMarket!, tif: undefined }]);
  assert.equal(unverifiedWatch.seen.some(o => o.conflict), true);
});

test('CrossEx open_orders 返回终态委托时抛出 TerminalOpenOrdersError 并保留 uid、委托与已捕获标记', async () => {
  const terminalOpen = { ...order, time_in_force: 'POC', text: 'koru-m-1', order_id: '778899' };
  const { client } = fixture({ open_orders: [terminalOpen] }, undefined, '19');
  await assert.rejects(client.account(), (error: unknown) => {
    assert.ok(error instanceof TerminalOpenOrdersError);
    assert.equal(error.message, 'CrossEx 挂单与终态矛盾');
    assert.equal(error.uid, '19');
    assert.equal(error.openOrders.length, 1);
    assert.equal(error.openOrders[0].id, '778899');
    assert.equal(error.openOrders[0].terminal, true);
    assert.equal(error.openOrders[0].status, 'FILLED');
    return true;
  });

  const recorded: Observation[] = [];
  const watch: EvidenceWatch = {
    uid: '19',
    intent: { venue: 'GATE', tif: 'POC', side: 'BUY', qty: '0.1', price: '6.45', text: 'koru-m-1', reduceOnly: false },
    orderId: '778899',
    record(rows) { recorded.push(...rows); },
  };
  let caught: TerminalOpenOrdersError | undefined;
  try {
    await client.account(watch);
  } catch (error) {
    assert.ok(error instanceof TerminalOpenOrdersError);
    caught = error;
  }
  assert.ok(caught);
  assert.equal(alreadyCaptured(watch, caught.openOrders), true);
  const countBefore = recorded.length;
  assert.ok(countBefore >= 1);
  rememberEvidence(watch, caught.openOrders);
  assert.equal(recorded.length, countBefore);

  const synthetic = new TerminalOpenOrdersError('19', [{ ...caught.openOrders[0] }]);
  assert.equal(alreadyCaptured(watch, synthetic.openOrders), false);
});

test('CrossEx historyPage 按场所与页码拉取、统计异场所/非 KORU 行、解析分页头并区分 401/403 鉴权失败', async () => {
  const { client, calls } = fixture({
    history_orders: Response.json([order, { ...order, order_id: '2', symbol: binance }, { ...order, order_id: '3', symbol: 'GATE_FUTURE_ETH_USDT' }], {
      headers: { 'X-Pagination-Total': '250', 'X-Pagination-Offset': '100', 'X-Pagination-Limit': '100' },
    }),
    history_trades: Response.json([{ ...fixtures.history_trades[0], transaction_id: '9001', symbol: okx }], {
      headers: { 'X-Pagination-Total': 'abc', 'Content-Range': 'items 0-0/1' },
    }),
  }, undefined, '19');

  const ordersPage = await client.historyPage!('orders', 'GATE', 2);
  assert.equal(calls[0].path, 'history_orders');
  assert.equal(calls[0].query, 'symbol=GATE_FUTURE_KORU_USDT&page=2&limit=100');
  assert.equal(ordersPage.rows.length, 1);
  assert.equal(ordersPage.rows[0].venue, 'GATE');
  assert.equal(ordersPage.rawCount, 3);
  assert.equal(ordersPage.foreignVenueCount, 1);
  assert.equal(ordersPage.nonKoruCount, 1);
  assert.deepEqual(ordersPage.headers, { total: 250, offset: 100, limit: 100, headerInvalid: false, hasContentRange: false });

  const tradesPage = await client.historyPage!('trades', 'OKX', 1);
  assert.equal(calls[1].path, 'history_trades');
  assert.equal(calls[1].query, 'symbol=OKX_FUTURE_KORU_USDT&page=1&limit=100');
  assert.equal(tradesPage.rows.length, 1);
  assert.equal(tradesPage.rows[0].id, '9001');
  assert.deepEqual(tradesPage.headers, { total: null, offset: null, limit: null, headerInvalid: true, hasContentRange: true });

  // UID mismatch still throws immediately
  await assert.rejects(
    fixture({ history_trades: [{ ...fixtures.history_trades[0], user_id: '999' }] }, undefined, '19').client.historyPage!('trades', 'GATE', 1),
    /账户与请求不一致/,
  );

  // Invalid page parameter rejected client-side without issuing HTTP calls
  const badParams = fixture({}, undefined, '19');
  await assert.rejects(badParams.client.historyPage!('trades', 'GATE', 0), /分页参数无效/);
  assert.equal(badParams.calls.length, 0);

  // 401 and 403 throw ReadFailure with auth=true even for plain-text bodies
  for (const status of [401, 403]) {
    await assert.rejects(
      fixture({ history_trades: new Response('denied', { status }) }, undefined, '19').client.historyPage!('trades', 'GATE', 1),
      (err: unknown) => err instanceof ReadFailure && err.auth === true,
    );
  }
  // 502 plain-text on historyPage throws non-auth ReadFailure with query error message
  await assert.rejects(
    fixture({ history_trades: new Response('<html>502</html>', { status: 502 }) }, undefined, '19').client.historyPage!('trades', 'GATE', 1),
    (err: unknown) => err instanceof ReadFailure && err.auth === false && err.message === 'CrossEx 查询失败，请检查账户与权限',
  );
  // Regression (P1): detail()/lookup()/proveMissing() keep allowUnparsed=false so HTTP 200 non-JSON never turns into OrderEvidence
  const nonJsonDetail = fixture({ [`orders/${intent.text}`]: new Response('<html>gateway</html>', { status: 200 }) }, undefined, '19');
  await assert.rejects(
    nonJsonDetail.client.lookup(intent, null),
    (err: unknown) => err instanceof ReadFailure && !(err instanceof OrderEvidence),
  );
  const nowSpy = Date.now;
  Date.now = () => Number(stamp) + 180_000;
  try {
    const nonJsonProve = fixture({
      [`orders/${intent.text}`]: new Response('<html>gateway</html>', { status: 200 }),
      history_orders: [],
      history_trades: [],
    }, undefined, '19');
    await assert.rejects(
      nonJsonProve.client.proveMissing(intent, Number(stamp)),
      (err: unknown) => err instanceof ReadFailure && !(err instanceof OrderEvidence),
    );
  } finally {
    Date.now = nowSpy;
  }
});

test('Gate POC 只解析 REJECT 首部的单一触价标签，REST 与推送均不回显原文', async () => {
  const poc: Intent = { venue: 'GATE', tif: 'POC', side: 'BUY', qty: '200', price: '6.932', reduceOnly: false, text: 'koru-m-11111111-1111-4111-8111-111111111111' };
  const reason = 'label: ORDER_POC_IMMEDIATE, message: order price 6.932 while counter price 6.931 ' + creds.secret;
  const raw = { ...order, text: poc.text, qty: poc.qty, price: poc.price, time_in_force: 'POC', state: 'REJECT',
    attribute: 'COMMON', business_type: 'FUTURE', exchange_type: 'GATE', executed_qty: '0', executed_avg_price: '0', reason };
  const watch: EvidenceWatch = { uid: raw.user_id, orderId: raw.order_id, intent: poc, record() {} };
  const path = 'orders/' + poc.text;
  for (const parsed of [pushedOrder(raw, watch), await missingFixture({ [path]: raw }).client.lookup(poc)]) {
    assert.equal(parsed?.rejection, POST_ONLY_REJECTION);
    assert.equal(parsed?.rejectionCode, 'ORDER_POC_IMMEDIATE');
    assert.ok(!JSON.stringify(parsed).includes(creds.secret));
  }
  for (const invalid of [
    'error ' + reason, 'label: RISK_LIMIT_EXCEEDED, message: ' + reason, reason + ', label: MARGIN_ERROR',
    reason.replace('IMMEDIATE,', 'IMMEDIATE_OTHER,'), 'label: ORDER_POC_IMMEDIATE, message: ',
    reason + '\nlabel: OTHER_ERROR', reason + 'x'.repeat(4096), JSON.stringify({ message: reason }),
  ]) {
    const parsed = pushedOrder({ ...raw, reason: invalid }, watch);
    assert.equal(parsed.rejection, undefined);
    assert.equal(parsed.rejectionCode, undefined);
  }
  assert.equal(pushedOrder({ ...raw, state: 'FAIL' }, watch).rejection, undefined);
  assert.throws(() => pushedOrder({ ...raw, executed_qty: '1', executed_avg_price: '6.932' }, watch));
  const fok = await missingFixture({ [detailPath]: { ...order, state: 'REJECT', executed_qty: '0', executed_avg_price: '0', reason } }).client.lookup(intent);
  assert.equal(fok?.rejection, undefined);
  const rpi = await missingFixture({ [byId]: { ...makerRow, state: 'REJECT', executed_qty: '0', executed_avg_price: '0', reason } }).client.lookup(maker, ack.order_id);
  assert.equal(rpi?.rejection, undefined);
});

test('CrossEx Post-Only refusal labels, prefix matching, and safe rejectionCode avoid secret leaks and leave FOK/MARKET fail-closed', async t => {
  const poc: Intent = { venue: 'GATE', tif: 'POC', side: 'BUY', qty: '10', price: '6.547', reduceOnly: false, text: 'koru-m-11111111-1111-1111-1111-111111111111' };
  const pocBase = { ...order, text: poc.text, time_in_force: 'POC', qty: '10', price: '6.547', state: 'REJECT', executed_qty: '0', executed_avg_price: '0' };
  const rpiBase = { ...makerRow, state: 'REJECT', executed_qty: '0', executed_avg_price: '0' };
  const detailPoc = 'orders/' + poc.text;

  for (const reason of [
    JSON.stringify({ label: 'ORDER_POC_IMMEDIATE', message: creds.secret }),
    'ORDER_POC_IMMEDIATE',
    'ORDER_POC_IMMEDIATE: crossed book ' + creds.secret,
    'TRADE_ORDER_POC_FAILED ' + creds.secret,
    'POST_ONLY_REJECT',
    'ORDER_WOULD_TAKE',
    'POC_FILL',
  ]) {
    const expectedCode = reason.startsWith('{') ? 'ORDER_POC_IMMEDIATE' : reason.match(/^([A-Z_]+)/)![1];
    const parsed = await missingFixture({ [detailPoc]: { ...pocBase, reason } }).client.lookup(poc);
    assert.equal(parsed?.rejection, POST_ONLY_REJECTION);
    assert.equal(parsed?.rejectionCode, expectedCode);
    assert.equal(isFatalOrderRejection(parsed?.rejection), true);
    assert.equal(JSON.stringify(parsed).includes(creds.secret), false);
  }

  const parsedRpi = await missingFixture({ [byId]: { ...rpiBase, reason: JSON.stringify({ label: 'ORDER_WOULD_TAKE', message: creds.secret }) } })
    .client.lookup(maker, ack.order_id);
  assert.equal(parsedRpi?.rejection, POST_ONLY_REJECTION);
  assert.equal(parsedRpi?.rejectionCode, 'ORDER_WOULD_TAKE');
  assert.equal(JSON.stringify(parsedRpi).includes(creds.secret), false);

  // Non-maker TIF must not classify Post-Only labels as Post-Only bounce.
  const fokPoc = await missingFixture({ [detailPath]: { ...order, state: 'REJECT', executed_qty: '0', executed_avg_price: '0', reason: 'ORDER_POC_IMMEDIATE' } }).client.lookup(intent);
  assert.equal(fokPoc?.rejection, undefined);
  assert.equal(fokPoc?.rejectionCode, 'ORDER_POC_IMMEDIATE');

  // Unrecognized safe enum label is preserved strictly in rejectionCode on both REJECT and FAIL.
  for (const state of ['REJECT', 'FAIL'] as const) {
    const safeUnknown = await missingFixture({ [detailPoc]: { ...pocBase, state, reason: JSON.stringify({ label: 'TRADE_NEW_ERROR', message: creds.secret }) } }).client.lookup(poc);
    assert.equal(safeUnknown?.rejection, undefined);
    assert.equal(safeUnknown?.rejectionCode, 'TRADE_NEW_ERROR');
    assert.equal(JSON.stringify(safeUnknown).includes(creds.secret), false);
  }

  // Unsafe, numeric, underscore-free, oversized (>64), >8 segments, prefixed-unknown, or malformed values never leak.
  for (const reason of [
    JSON.stringify({ label: 'API_KEY_123456', message: creds.secret }),
    'SOMESECRET',
    'A_'.repeat(33) + 'B',
    'A_B_C_D_E_F_G_H_I',
    'TRADE_BAD_CODE: ' + creds.secret,
    'RAW_UNKNOWN_' + creds.secret,
    '{bad-json',
    '',
  ]) {
    const parsed = await missingFixture({ [detailPoc]: { ...pocBase, reason } }).client.lookup(poc);
    assert.equal(parsed?.rejection, undefined);
    assert.equal(parsed?.rejectionCode, undefined);
    assert.equal(JSON.stringify(parsed).includes(creds.secret), false);
  }

  // Sync HTTP 422 Post-Only refusal on POC rejects clearly without retry flag (fatal=true) or secret leak;
  // FOK and prefixed liquidity labels on sync write paths stay ambiguous (no prefix matching outside parseOrder).
  const pocDenial = { label: 'ORDER_POC_IMMEDIATE', message: creds.secret };
  await assert.rejects(
    fixture({ orders: Response.json(pocDenial, { status: 422 }) }, () => {}, '19').client.place(poc),
    (e: Error) => e instanceof OrderRejected && e.fatal && e.message === POST_ONLY_REJECTION && !e.message.includes(creds.secret),
  );
  await assert.rejects(
    fixture({ orders: Response.json(pocDenial, { status: 422 }) }, () => {}, '19').client.place(intent),
    (e: Error) => !(e instanceof OrderRejected),
  );
  await assert.rejects(
    fixture({ orders: Response.json({ label: 'TRADE_ORDER_FOK_NOT_FILLED: extra', message: creds.secret }, { status: 422 }) }, () => {}, '19').client.place(intent),
    (e: Error) => !(e instanceof OrderRejected),
  );

  // Sync WS place_order refusal with explicit error code classifies RPI Post-Only refusal without leaking secret,
  // while IOC/MARKET or ambiguous codes (100004/100007) stay OrderEvidence.
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: Number(stamp) });
  let wsCode = '100001';
  const ws = {
    readyState: 1,
    bufferedAmount: 0,
    onopen: null as (() => void) | null,
    onclose: null as (() => void) | null,
    onmessage: null as ((e: { data: string }) => void) | null,
    send(data: string) {
      const msg = JSON.parse(data) as { event: string; channel?: string; request_id?: string; payload?: unknown };
      queueMicrotask(() => {
        if (msg.event === 'login') {
          this.onmessage?.({ data: JSON.stringify({ event: 'login', payload: { conn_id: 'c1', user_id: '19' }, result: { code: '100000' } }) });
        } else if (msg.event === 'subscribe') {
          this.onmessage?.({ data: JSON.stringify({ event: 'subscribe', channel: msg.channel, payload: msg.payload, result: { code: '100000' } }) });
        } else if (msg.channel === 'place_order') {
          this.onmessage?.({ data: JSON.stringify({ event: 'api', channel: 'place_order', request_id: msg.request_id, result: { code: wsCode, label: 'ORDER_POC_IMMEDIATE', message: creds.secret }, payload: {} }) });
        }
      });
    },
    close() { this.readyState = 3; },
  };
  let sockets = 0;
  const wsClient = createClient(creds, undefined, () => {}, '19', () => {
    sockets++;
    if (sockets === 1) return ws as unknown as WebSocket;
    return { readyState: 1, bufferedAmount: 0, onopen: null, onclose: null, onerror: null, onmessage: null, send() {}, close() {} } as unknown as WebSocket;
  });
  const ready = wsClient.openMaker!(() => {}, () => {});
  queueMicrotask(() => ws.onopen?.());
  const { ws: socket } = await ready;
  try {
    const watch = { ...tracker().watch, intent: maker };
    await assert.rejects(
      wsClient.place(maker, watch, socket),
      (e: Error) => e instanceof OrderRejected && e.fatal && e.message === POST_ONLY_REJECTION && !e.message.includes(creds.secret),
    );
    const iocHedge: Intent = { ...hedge, venue: 'OKX', text: 'koru-i-11111111-1111-1111-1111-111111111111-0123456789abcdef' };
    const marketHedge: Intent = { venue: 'BINANCE', orderType: 'MARKET', tif: 'IOC', side: 'SELL', qty: '0.1', price: '', reduceOnly: false, text: 'koru-i-22222222-2222-2222-2222-222222222222-0123456789abcdef' };
    for (const nonMaker of [iocHedge, marketHedge]) {
      await assert.rejects(wsClient.place(nonMaker, { ...tracker().watch, intent: nonMaker }, socket), OrderEvidence);
    }
    for (const code of ['100004', '100007']) {
      wsCode = code;
      await assert.rejects(wsClient.place(maker, watch, socket), OrderEvidence);
    }
  } finally {
    socket.close();
  }
});

test('双 FOK 回号前已结束读取保留无 text 候选，去重、上限、隔离与新鲜足量终态校验', async () => {
  const fokBook = (evidence = emptyEvidence()) => ({
    accountReads: new Map(),
    blocked: false,
    state: { binding: { uid: '19' }, job: { id: 'j1', plan: { mode: 'fok' }, pending: intent } },
    get evidence() { return evidence; },
    saveEvidence(next: PendingEvidence) { evidence = next; },
  }) as unknown as Book;

  // 1. Completed read before bind (both undefined and empty string text), restart persistence, dedup & terminal checks
  for (const textValue of [undefined, '']) {
    let book = fokBook();
    const tradeRow = {
      user_id: '19', symbol: gate, side: 'BUY', order_id: '11',
      transaction_id: '101', qty: '0.03', price: '6.44', create_time: stamp,
      ...(textValue !== undefined ? { text: textValue } : {}),
    };
    const readOnce = () => {
      const batch = privateReads(book).begin()!;
      batch.watch.capture([], false);
      batch.watch.openOrdersDone();
      batch.watch.capture([tradeRow], true);
      batch.historyDone();
      batch.finish();
    };
    readOnce();
    const afterFirst = book.evidence;
    assert.equal(afterFirst.pendingId, null);
    assert.equal(afterFirst.pendingFill, '0');
    assert.equal(afterFirst.pendingPositive, false);
    assert.equal(afterFirst.pendingConflict, false);
    assert.equal(afterFirst.orderEvidence, false);
    assert.equal(afterFirst.pendingAliases?.length, 1);

    // Repeating identical finished read deduplicates without rewriting evidence
    readOnce();
    assert.equal(book.evidence, afterFirst);

    // Simulate restart before POST binds order_id='11'
    book = fokBook(structuredClone(book.evidence));
    watchEvidence(book)!.record([{ orderId: '11' }]);
    assert.equal(book.evidence.pendingId, '11');
    assert.equal(book.evidence.pendingFill, '0.03');
    assert.equal(book.evidence.pendingPositive, true);
    assert.equal(book.evidence.pendingConflict, false);
    assert.deepEqual(book.evidence.pendingAliases, []);

    const terminal = (filled: string, at = Number(stamp), status = 'CANCELLED') => ({
      ...intent, id: '11', status, terminal: true, filled, average: filled === '0' ? null : '6.44', at,
    });
    assert.throws(() => validateReport(book, terminal('0')), /委托身份/);
    assert.throws(() => validateReport(book, terminal('0.01')), /委托身份/);
    assert.throws(() => validateReport(book, terminal('0.03', Number(stamp) - 1)), /委托身份/);
    assert.doesNotThrow(() => validateReport(book, terminal('0.03', Number(stamp))));
    assert.doesNotThrow(() => validateReport(book, terminal('0.1', Number(stamp) + 10, 'FILLED')));
  }

  // 2. Foreign UID, other order_id, non-empty foreign text, and contradictory params are isolated and do not consume alias cap
  {
    const book = fokBook();
    const batch = privateReads(book).begin()!;
    const baseTrade = { symbol: gate, side: 'BUY', qty: '0.03', price: '6.44', create_time: stamp };
    batch.watch.capture([
      { ...baseTrade, user_id: '77', order_id: '11', transaction_id: '201', text: '' },
      { ...baseTrade, user_id: '19', order_id: '99', transaction_id: '202', text: '' },
      { ...baseTrade, user_id: '19', order_id: '11', transaction_id: '203', side: 'SELL', text: '' },
      { ...baseTrade, user_id: '19', order_id: '11', transaction_id: '204', symbol: okx, text: '' },
      { ...baseTrade, user_id: '19', order_id: '11', transaction_id: '205', reduce_only: 'true', text: '' },
      { ...baseTrade, user_id: '19', order_id: '11', transaction_id: '206', text: 'foreign' },
    ], true);
    batch.watch.openOrdersDone();
    batch.historyDone();
    assert.equal(book.evidence.orderEvidence, false);
    assert.equal(book.evidence.pendingConflict, false);
    // Only order_id='99' (matching identity, other order_id) is buffered; foreign/contradictory rows do not consume cap
    assert.equal(book.evidence.pendingAliases?.length, 1);
    assert.equal(book.evidence.pendingAliases?.[0].orderId, '99');

    watchEvidence(book)!.record([{ orderId: '11' }]);
    assert.equal(book.evidence.pendingId, '11');
    assert.equal(book.evidence.pendingFill, '0');
    assert.equal(book.evidence.pendingPositive, false);
    assert.equal(book.evidence.pendingConflict, false);
    assert.deepEqual(book.evidence.pendingAliases, []);
  }

  // 3. Candidate cap (2048): overflow fails closed across restart; same-batch text-matched trade does not overflow
  {
    const rows = Array.from({ length: 2049 }, (_, i) => ({
      user_id: '19', symbol: gate, side: 'BUY', order_id: String(i + 1),
      transaction_id: String(5000 + i), qty: '0.01', price: '6.44', create_time: stamp, text: '',
    }));
    const matchedTrade = {
      user_id: '19', symbol: gate, side: 'BUY', order_id: order.order_id, text: intent.text,
      transaction_id: '9999', qty: '0.02', price: '6.44', create_time: stamp,
    };
    for (const boundInSameBatch of [true, false]) {
      let book = fokBook();
      const batch = privateReads(book).begin()!;
      batch.watch.capture(boundInSameBatch ? [...rows, matchedTrade] : rows, true);
      batch.watch.openOrdersDone();
      batch.historyDone();
      book = fokBook(structuredClone(book.evidence));
      assert.equal(book.evidence.orderEvidence, true);
      if (!boundInSameBatch) watchEvidence(book)!.record([{ orderId: '2049' }]);
      assert.equal(book.evidence.pendingIdentityConflict, !boundInSameBatch);
      assert.equal(book.evidence.pendingConflict, !boundInSameBatch);
      if (boundInSameBatch) {
        assert.equal(book.evidence.pendingId, order.order_id);
        assert.equal(book.evidence.pendingFill, '0.02');
      }
      const settle = () => validateReport(book, {
        ...intent, id: boundInSameBatch ? order.order_id : '2049',
        status: 'CANCELLED', terminal: true, filled: boundInSameBatch ? '0.02' : '0',
        average: boundInSameBatch ? '6.44' : null, at: Number(stamp) + 10,
      });
      if (boundInSameBatch) assert.doesNotThrow(settle);
      else assert.throws(settle, /委托身份/);
    }
  }

  // 4. Direct EvidenceWatch (client.history(watch)) also persists textless FOK candidates before bind
  {
    let book = fokBook();
    const watch = watchEvidence(book)!;
    await missingFixture({
      history_orders: [],
      history_trades: [{ user_id: '19', symbol: gate, side: 'BUY', order_id: '11', transaction_id: '301', qty: '0.04', price: '6.44', create_time: stamp }],
    }).client.history(watch);
    assert.equal(book.evidence.pendingId, null);
    assert.equal(book.evidence.pendingFill, '0');
    assert.equal(book.evidence.orderEvidence, false);
    assert.equal(book.evidence.pendingAliases?.length, 1);
    book = fokBook(structuredClone(book.evidence));
    watchEvidence(book)!.record([{ orderId: '11' }]);
    assert.equal(book.evidence.pendingFill, '0.04');
    assert.equal(book.evidence.pendingPositive, true);
  }
});

test('parseOrder/pushedOrder 容忍 NEW/OPEN 空 executed_qty 与 client_order_id 回退，并严守终态与执行字段 fail-closed 红线', async () => {
  const makerIntent: Intent = {
    venue: 'GATE', side: 'BUY', qty: '10', price: '6.565', text: 'koru-m-11111111-1111-4111-8111-111111111111', reduceOnly: false, tif: 'POC',
  };
  const baseRow = {
    user_id: '19', order_id: '2245425742497536', text: makerIntent.text, symbol: gate,
    exchange_type: 'GATE', business_type: 'FUTURE', attribute: 'COMMON',
    type: 'LIMIT', time_in_force: 'POC', reduce_only: 'false', position_side: 'NONE', side: 'BUY',
    qty: '10', price: '6.565', executed_qty: '0', executed_avg_price: '0', state: 'OPEN', update_time: stamp,
  };
  const watch: EvidenceWatch = { uid: '19', intent: makerIntent, orderId: baseRow.order_id, record() {} };

  // 1) 正向：NEW/OPEN 缺省或空字符串 executed_qty 正常解析为 0；text 缺失或空字符串时按 client_order_id 匹配
  for (const state of ['NEW', 'OPEN'] as const) {
    for (const executed_qty of ['', undefined]) {
      const parsed = pushedOrder({ ...baseRow, state, executed_qty, executed_avg_price: '' }, watch);
      assert.equal(parsed.status, state);
      assert.equal(parsed.filled, '0');
      assert.equal(parsed.average, null);
      const { client } = fixture({ ['orders/' + baseRow.order_id]: { ...baseRow, state, executed_qty, executed_avg_price: '' } }, () => {}, '19');
      const looked = await client.lookup(makerIntent, baseRow.order_id);
      assert.equal(looked?.filled, '0');
      assert.equal(looked?.average, null);
    }
  }
  for (const text of ['', undefined]) {
    const viaClientId = pushedOrder({ ...baseRow, text, client_order_id: makerIntent.text, state: 'NEW', executed_qty: '' }, watch);
    assert.equal(viaClientId.text, makerIntent.text);
    assert.equal(viaClientId.filled, '0');
  }
  const mktIntent: Intent = {
    venue: 'BINANCE', side: 'SELL', qty: '10', price: '', text: 'koru-i-11111111-1111-4111-8111-111111111111-0123456789abcdef', reduceOnly: false, orderType: 'MARKET', tif: 'IOC',
  };
  const mktWatch: EvidenceWatch = { uid: '19', intent: mktIntent, orderId: '3345', record() {} };
  const mktViaClientId = pushedOrder({
    ...baseRow, order_id: '3345', symbol: binance, exchange_type: 'BINANCE', side: 'SELL',
    type: 'MARKET', time_in_force: 'IOC', price: '6.564', text: '', client_order_id: mktIntent.text,
    state: 'NEW', executed_qty: '', executed_avg_price: '',
  }, mktWatch);
  assert.equal(mktViaClientId.orderType, 'MARKET');
  assert.equal(mktViaClientId.filled, '0');

  // 2) 失败路径：NEW/OPEN 空 executed_qty 若携带非零 EXECUTION_FIELDS 或畸形 executed_qty 必抛错
  for (const patch of [
    { executed_avg_price: '6.565' },
    { executed_amount: '65.65' },
    { last_executed_qty: '1' },
    { fee: '0.01' },
    { executed_qty: 'bad' },
  ]) {
    assert.throws(() => pushedOrder({ ...baseRow, state: 'NEW', executed_qty: '', ...patch }, watch));
  }
  // 3) 失败路径（L212）：PARTIALLY_FILLED / FILLED / CANCELLED / FAIL / REJECT 空或缺省 executed_qty 必抛错
  for (const state of ['PARTIALLY_FILLED', 'FILLED', 'CANCELLED', 'FAIL', 'REJECT'] as const) {
    for (const executed_qty of ['', undefined]) {
      assert.throws(() => pushedOrder({ ...baseRow, state, executed_qty }, watch));
    }
  }
  // 4) 失败路径：text 冲突、client_order_id 冲突或两者均缺失必抛错
  assert.throws(() => pushedOrder({ ...baseRow, text: 'other-text', client_order_id: makerIntent.text }, watch));
  assert.throws(() => pushedOrder({ ...baseRow, text: makerIntent.text, client_order_id: 'other-text' }, watch));
  assert.throws(() => pushedOrder({ ...baseRow, text: '', client_order_id: '' }, watch));
  assert.throws(() => pushedOrder({ ...baseRow, text: undefined, client_order_id: undefined }, watch));
});

test('WS command 将空字符串 payload 视为无载荷并维持错误载荷/超时/重号 fail-closed 边界', async () => {
  const makerIntent: Intent = {
    venue: 'GATE', side: 'BUY', qty: '10', price: '6.565', text: 'koru-m-22222222-2222-4222-8222-222222222222', reduceOnly: false, tif: 'POC',
  };
  async function runWsCommand(action: 'place' | 'cancel', replyFrame: Record<string, unknown>) {
    const records: Observation[] = [];
    const watch: EvidenceWatch = {
      uid: '19', intent: makerIntent, orderId: action === 'cancel' ? '2245' : null,
      record(rows) { records.push(...rows); },
    };
    let privSocket!: {
      readyState: number; bufferedAmount: number;
      onmessage?: (e: { data: string }) => void; onopen?: () => void; onclose?: () => void;
      send(data: string): void; close(): void;
    };
    const socketCtor = (url: string) => {
      if (url.includes('/public')) {
        const pub = { readyState: 1, bufferedAmount: 0, onopen: undefined as (() => void) | undefined, send() {}, close() { this.readyState = 3; } };
        queueMicrotask(() => pub.onopen?.());
        return pub as unknown as WebSocket;
      }
      privSocket = {
        readyState: 1, bufferedAmount: 0,
        send(data: string) {
          const msg = JSON.parse(data);
          if (msg.event === 'login') {
            this.onmessage?.({ data: JSON.stringify({ event: 'login', result: { code: '100000' }, payload: { conn_id: 'c1', user_id: '19' } }) });
          } else if (msg.event === 'subscribe') {
            this.onmessage?.({ data: JSON.stringify({ event: 'subscribe', channel: msg.channel, result: { code: '100000' }, payload: msg.payload }) });
          } else if (msg.event === 'api') {
            this.onmessage?.({ data: JSON.stringify({ event: 'api', channel: msg.channel, request_id: msg.request_id, ...replyFrame }) });
          }
        },
        close() { this.readyState = 3; this.onclose?.(); },
      };
      queueMicrotask(() => privSocket.onopen?.());
      return privSocket as unknown as WebSocket;
    };
    const client = createClient(creds, async () => { throw new Error('unexpected REST'); }, () => {}, '19', socketCtor);
    const opened = await client.openMaker!(() => {}, () => {});
    try {
      let caught: unknown;
      try {
        if (action === 'cancel') await client.cancel!(makerIntent, '2245', watch, opened.ws);
        else await client.place(makerIntent, watch, opened.ws);
      } catch (e) { caught = e; }
      return { caught, records };
    } finally {
      opened.ws.close();
      opened.prices.close();
    }
  }

  const missing = { code: '100001', label: 'TRADE_ORDER_NOT_FOUND_ERROR', message: creds.secret };
  for (const reply of [{ result: missing, payload: '' }, { result: { ...missing, code: '100005' } }]) {
    const { caught, records } = await runWsCommand('cancel', reply);
    assert.ok(caught instanceof OrderEvidence);
    assert.ok(caught instanceof CancelReplyError && caught.reason === 'not-found');
    assert.ok(!caught.message.includes(creds.secret));
    assert.deepEqual(records, []);
  }
  for (const reply of [
    ...['100002', '100004', '100006', '100007', '777777', 100001].map(code => ({ result: { ...missing, code } })),
    { result: { ...missing, label: 'TRADE_ORDER_NOT_FOUND_ERROR: extra' } },
    { result: { ...missing, user_id: '73' } }, { result: missing, user_id: '73' },
    { result: missing, payload: { order_id: '2245' } }, { result: missing, payload: '2245' },
    { result: missing, payload: { executed_qty: '1' } }, { result: { ...missing, detail: {} } },
  ]) {
    const { caught } = await runWsCommand('cancel', reply);
    assert.ok(caught instanceof OrderEvidence);
    assert.ok(!(caught instanceof CancelReplyError) || caught.reason !== 'not-found');
    assert.ok(!caught.message.includes(creds.secret));
  }
  const place = await runWsCommand('place', { result: missing, payload: '' });
  assert.ok(place.caught instanceof OrderEvidence && !(place.caught instanceof CancelReplyError));
  // 2) 正向：cancel_order 返回 100000 + payload: '' 正常完成不记冲突
  {
    const { caught, records } = await runWsCommand('cancel', { result: { code: '100000' }, payload: '' });
    assert.equal(caught, undefined);
    assert.deepEqual(records, []);
  }
  // 3) 正向：place_order 返回 100005 ORDER_POC_IMMEDIATE + payload: '' 正常归类为 OrderRejected，不写 identityConflict
  {
    const { caught, records } = await runWsCommand('place', { result: { code: '100005', label: 'ORDER_POC_IMMEDIATE' }, payload: '' });
    assert.ok(caught instanceof OrderRejected);
    assert.equal((caught as OrderRejected).message, POST_ONLY_REJECTION);
    assert.deepEqual(records, []);
  }
  // 4) 失败路径：cancel_order 携带非空错号/空格/数字/数组/矛盾对象必记 identityConflict
  for (const badPayload of ['999999', ' ', 123, [], { order_id: '999999', text: makerIntent.text }, { user_id: '73', order_id: '2245', text: makerIntent.text }]) {
    const { caught, records } = await runWsCommand('cancel', { result: { code: '100001', label: 'TRADE_ORDER_NOT_FOUND_ERROR' }, payload: badPayload });
    assert.ok(caught instanceof OrderEvidence);
    assert.ok(!(caught instanceof CancelReplyError));
    assert.ok(records.some(r => r.conflict && r.identityConflict), `expected identityConflict for ${JSON.stringify(badPayload)}`);
  }
  // 5) 失败路径：place_order 携带任意非空字符串必记 identityConflict；100004/100007 即使 payload: '' 仍抛 OrderEvidence；重号仍记 identityConflict
  {
    const { caught, records } = await runWsCommand('place', { result: { code: '100000' }, payload: '2245' });
    assert.ok(caught instanceof OrderEvidence);
    assert.ok(records.some(r => r.conflict && r.identityConflict));
  }
  for (const code of ['100004', '100007']) {
    const { caught, records } = await runWsCommand('place', { result: { code, label: 'ORDER_POC_IMMEDIATE' }, payload: '' });
    assert.ok(caught instanceof OrderEvidence, `code ${code} must remain OrderEvidence`);
    assert.deepEqual(records, []);
  }
  {
    const { caught, records } = await runWsCommand('place', { result: { code: '100001', label: 'TRADE_ORDER_DUPLICATE_ERROR' }, payload: '' });
    assert.ok(caught instanceof OrderEvidence);
    assert.ok(records.some(r => r.conflict && r.identityConflict));
  }
});

test('validateReport 满成 10s 跨通道时间偏移边界及冲突/非满成 fail-closed 红线', () => {
  const makerIntent: Intent = {
    venue: 'GATE', side: 'BUY', qty: '10', price: '6.565', text: 'koru-m-33333333-3333-4333-8333-333333333333', reduceOnly: false, tif: 'POC',
  };
  const at = Number(stamp);
  const mkBook = (ev: Partial<PendingEvidence>) => ({
    blocked: false,
    evidence: { ...emptyEvidence(), pendingId: '2245', pendingFill: '10', pendingPositive: true, pendingUpdate: at, ...ev },
    state: { job: { pending: makerIntent } },
  } as unknown as Book);
  const fullOrder = {
    ...makerIntent, id: '2245', status: 'FILLED', terminal: true, filled: '10', average: '6.565', at,
  };

  // 只有可丢弃的旧活单可走再读。同号时仍拒绝终态倒挂和数量、价格或成交证据不符。
  const open = { ...fullOrder, status: 'OPEN', terminal: false, filled: '0', average: null };
  const before = { pendingUpdate: at + 20, pendingPositive: false, pendingFill: '0' };
  const defer = { deferOlderOpen: true };
  assert.equal(validateReport(mkBook(before), open, 'pending', defer), 'reread');
  assert.throws(() => validateReport(mkBook(before), open), /回执时间/);
  assert.throws(() => validateReport(mkBook({ ...before, pendingUpdate: at + 1001 }), open, 'pending', defer), /回执时间/);
  assert.throws(() => validateReport(mkBook(before), { ...open, status: 'CANCELLED', terminal: true }, 'pending', defer), /回执时间/);
  assert.throws(() => validateReport(mkBook(before), { ...open, qty: '9' }, 'pending', defer), /委托量/);
  assert.throws(() => validateReport(mkBook(before), { ...open, id: '2246' }, 'pending', defer), /编号/);
  assert.throws(() => validateReport(mkBook({ ...before, pendingPositive: true }), open, 'pending', defer), /成交下限/);
  assert.throws(() => validateReport(mkBook({ ...before, pendingConflict: true }), open, 'pending', defer), /证据冲突/);

  // 正向：无冲突满成（含 creditOnly 暂留 terminal: false）在 <= 10s 偏移内通过
  assert.doesNotThrow(() => validateReport(mkBook({ pendingUpdate: at + 50 }), fullOrder, 'pending'));
  assert.doesNotThrow(() => validateReport(mkBook({ pendingUpdate: at + FULL_FILL_TIME_SKEW_MS }), fullOrder, 'pending'));
  assert.doesNotThrow(() => validateReport(mkBook({ pendingUpdate: at + 50 }), { ...fullOrder, terminal: false }, 'pending'));

  // 失败路径：pendingConflict=true 无 allowConflict 仍拒；超 10s 无 allowConflict 仍拒（有 allowConflict 仍可人工解困）；CANCELLED / 部分成交严格禁止 < pendingUpdate
  assert.throws(() => validateReport(mkBook({ pendingUpdate: at + 50, pendingConflict: true }), fullOrder, 'pending'), /委托身份/);
  assert.throws(() => validateReport(mkBook({ pendingUpdate: at + FULL_FILL_TIME_SKEW_MS + 1 }), fullOrder, 'pending'), /委托身份/);
  assert.doesNotThrow(() => validateReport(mkBook({ pendingUpdate: at + FULL_FILL_TIME_SKEW_MS + 1, pendingConflict: true }), fullOrder, 'pending', { allowConflict: true }));
  assert.throws(() => validateReport(mkBook({ pendingFill: '5', pendingUpdate: at + 1 }), { ...fullOrder, status: 'PARTIALLY_FILLED', terminal: false, filled: '5' }, 'pending'), /委托身份/);
  assert.throws(() => validateReport(mkBook({ pendingFill: '5', pendingUpdate: at + 1 }), { ...fullOrder, status: 'CANCELLED', filled: '5' }, 'pending'), /委托身份/);
  assert.throws(() => validateReport(mkBook({ pendingFill: '10', pendingUpdate: at + 1 }), { ...fullOrder, status: 'CANCELLED', filled: '10' }, 'pending'), /委托身份/);
});

test('P1-12/P0-7/P2-25 回归：cancel 429/502 瞬时错与身份冲突分离、proveMissing 支持 cx-reb- IOC、非必需 legacy 合约下架不瘫痪其他组合', async () => {
  // 1. P1-12: cancel 遇 HTTP 429 / 502（无 orderSignal）抛普通瞬时错误而非 OrderEvidence，也不写 identityConflict
  const poc: Intent = {
    venue: 'GATE', symbol: 'GATE_FUTURE_KORU_USDT', tif: 'POC', side: 'BUY', qty: '10', price: '6.547',
    reduceOnly: false, text: 'cx-m-11111111-1111-4111-8111-111111111111',
  };
  for (const status of [429, 502, 503]) {
    const records: Observation[] = [];
    const watch: EvidenceWatch = {
      uid: '19', intent: poc, orderId: '2245',
      record(rows) { records.push(...rows); },
    };
    await assert.rejects(
      fixture({ 'orders/2245': new Response(JSON.stringify({ label: 'TOO_MANY_REQUESTS' }), { status }) }, () => {}, '19').client.cancel!(poc, '2245', watch),
      (err: unknown) => err instanceof Error && !(err instanceof OrderEvidence) && err.message === 'CrossEx 写入结果未知，请按原请求核对',
    );
    assert.equal(records.some(r => r.identityConflict), false);
  }
  // 真实身份冲突（HTTP 200 但 order_id/text/uid 不符）仍写 identityConflict 并抛 OrderEvidence
  {
    const records: Observation[] = [];
    const watch: EvidenceWatch = {
      uid: '19', intent: poc, orderId: '2245',
      record(rows) { records.push(...rows); },
    };
    await assert.rejects(
      fixture({ 'orders/2245': { order_id: '9999', text: poc.text, user_id: '19' } }, () => {}, '19').client.cancel!(poc, '2245', watch),
      OrderEvidence,
    );
    assert.equal(records.some(r => r.conflict && r.identityConflict), true);
  }

  // 2. P0-7: proveMissing 允许 cx-reb- IOC 查无归档，仍拒绝普通非调仓 IOC
  const rebIntent: Intent = {
    venue: 'GATE', symbol: 'GATE_FUTURE_EWY_USDT', tif: 'IOC', side: 'BUY', qty: '10', price: '50.1',
    reduceOnly: false, orderType: 'LIMIT', text: 'cx-reb-11111111-1111-4111-8111-111111111111',
  };
  const nowSpy = Date.now;
  Date.now = () => Number(stamp) + 180_000;
  try {
    await fixture({
      [`orders/${rebIntent.text}`]: Response.json({ label: 'TRADE_ORDER_NOT_FOUND_ERROR', message: 'missing' }, { status: 404 }),
      history_orders: [],
      history_trades: [],
    }, undefined, '19').client.proveMissing(rebIntent, Number(stamp));

    await assert.rejects(
      fixture({
        history_orders: [], history_trades: [],
      }, undefined, '19').client.proveMissing({ ...rebIntent, text: 'cx-i-11111111-1111-4111-8111-111111111111-0000000000000001' }, Number(stamp)),
      /仅限双 FOK/,
    );
  } finally {
    Date.now = nowSpy;
  }

  // 3. P2-25: trackedSymbols 仅要求 BN KORU + Gate EWY 时，OKX KORU 下架（杠杆查询 404）不瘫痪账户读取
  const delistedOkxClient = createClient(creds, async input => {
    const url = new URL(String(input));
    const path = url.pathname.replace('/api/v4/crossex/', '');
    if (path === 'accounts') return Response.json(fixtures.accounts);
    if (path === 'positions') return Response.json([]);
    if (path === 'open_orders') return Response.json([]);
    if (path === 'positions/leverage') {
      const syms = (url.searchParams.get('symbols') ?? '').split(',');
      if (syms.includes('OKX_FUTURE_KORU_USDT')) {
        return Response.json({ label: 'INVALID_PARAM_VALUE', message: 'delisted' }, { status: 400 });
      }
      return Response.json({
        BINANCE_FUTURE_KORU_USDT: '20',
        GATE_FUTURE_EWY_USDT: '25',
      });
    }
    return new Response('not found', { status: 404 });
  }, undefined, '19', undefined, () => ['BINANCE_FUTURE_KORU_USDT', 'GATE_FUTURE_EWY_USDT']);
  const acc = await delistedOkxClient.account();
  assert.equal(acc.leverage.BINANCE, '20');
  assert.equal(acc.leverageBySymbol?.GATE_FUTURE_EWY_USDT, '25');
  assert.equal(acc.leverage.OKX, '');
});

test('CrossEx ADL 原始排名方向、累计成交与显式零仓时间严格绑定 UID 和完整合约', async () => {
  const adl = { ...order, attribute: 'ADL', create_time: stamp, side: 'SELL' };
  const rank = { user_id: '19', symbol: gate, crossex_adl_rank: '5', exchange_adl_rank: '1' };
  const row = { ...position, position_id: '72', position_qty: '0', create_time: stamp, update_time: stamp };
  const args = { open_orders: [], positions: [row], history_orders: [adl], ['orders/' + order.order_id]: adl, adl_rank: [rank] };
  const { client, calls } = fixture(args, undefined, '19');
  assert.equal((await client.adlRank!(gate))?.highest, true);
  const all = await client.adlOrders!(Number(stamp) - 500, Number(stamp));
  assert.equal(all[0]?.filled, '0.1');
  assert.match(calls[1]!.query, /^attributes=ADL&from=\d+&to=\d+&page=1&limit=100$/);
  assert.deepEqual(await client.adlDetail!(order.order_id), all[0]);
  const read = await client.adlAccount!();
  assert.equal(read.positions[gate]?.updated, Number(stamp));
  assert.equal(read.account.positions.GATE, '0');
  assert.equal(JSON.stringify(read.account).includes('position_id'), false);
  for (const exchange_adl_rank of ['0', '4']) {
    const api = fixture({ adl_rank: [{ ...rank, symbol: binance, exchange_adl_rank }] }, undefined, '19').client;
    assert.equal((await api.adlRank!(binance))?.highest, exchange_adl_rank === '4');
  }
  for (const invalid of [{ symbol: binance }, { user_id: '20' }, { exchange_adl_rank: '0' }, { crossex_adl_rank: '6' }]) {
    await assert.rejects(fixture({ adl_rank: [{ ...rank, ...invalid }] }, undefined, '19').client.adlRank!(gate));
  }
  const ranked = (body: unknown, status = 200) => createClient({ key: 'fictional-key', secret: 'fictional-secret' },
    async () => Response.json(body, { status }), undefined, '19').adlRank!(gate);
  assert.deepEqual(await ranked(rank), { symbol: gate, internal: '5', exchange: '1', highest: true });
  assert.equal(await ranked([]), null);
  await assert.rejects(ranked([rank, rank]), AccountDataError);
  await assert.rejects(ranked({ ...rank, user_id: '20' }), /账户与专户不符/);
  await assert.rejects(ranked({ ...rank, symbol: binance }), /合约与请求不符/);
  await assert.rejects(ranked({ ...rank, crossex_adl_rank: '' }), /内部排名档位无效/);
  await assert.rejects(ranked({ ...rank, exchange_adl_rank: '0' }), /上游排名档位无效/);
  await assert.rejects(ranked({ label: 'PRIVATE_LABEL', message: 'private text' }), (error: Error) =>
    error instanceof AccountDataError && /错误标记/.test(error.message) && !/private/i.test(error.message));
  await assert.rejects(ranked({ label: 'PRIVATE_LABEL', message: 'private text' }, 400), (error: Error) =>
    error instanceof ReadFailure && /HTTP 400/.test(error.message) && !/private/i.test(error.message));
  await assert.rejects(ranked({}, 403), (error: Error) => error instanceof ReadFailure && error.auth);
  for (const invalid of [{ attribute: 'COMMON' }, { attribute: 'LIQ' }, { state: 'OPEN' }, { user_id: '20' },
    { executed_qty: '10' }, { executed_qty: '0' }, { update_time: 'bad' }, { position_side: 'LONG' }]) {
    await assert.rejects(fixture({ history_orders: [{ ...adl, ...invalid }] }, undefined, '19').client.adlOrders!(+stamp - 1, +stamp));
  }
  for (const history_orders of [Array(100).fill(adl), [adl, adl], Response.json([adl], { headers: { 'x-pagination-total': '2' } })]) {
    await assert.rejects(fixture({ history_orders }, undefined, '19').client.adlOrders!(+stamp - 1, +stamp));
  }
  for (const invalid of [{ positions: Response.json([row], { headers: { 'x-pagination-total': '2' } }) },
    { open_orders: [open] }, { open_orders: [{ ...open, symbol: 'GATE_FUTURE_ETH_USDT' }] },
    { positions: [{ ...row, position_id: undefined }] }, { positions: [{ ...row, user_id: undefined }] }]) {
    await assert.rejects(fixture({ ...args, ...invalid }, undefined, '19').client.adlAccount!());
  }
});

test('ADL 市价只减 cx-reb-adl-* 校验、回显参考价兼容、RISK_CHECK_MARKET_FORBIDDEN 与禁查无归档', async () => {
  const adlText = 'cx-reb-adl-11111111-1111-4111-8111-111111111111';
  const cases: Array<{ venue: Intent['venue']; symbol: string }> = [
    { venue: 'GATE', symbol: 'GATE_FUTURE_KORU_USDT' },
    { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_KORU_USDT' },
    { venue: 'OKX', symbol: 'OKX_FUTURE_KORU_USDT' },
    { venue: 'BYBIT', symbol: 'BYBIT_FUTURE_ETH_USDT' },
    { venue: 'HYPERLIQUID', symbol: 'HYPERLIQUID_FUTURE_ETH_USDC' },
  ];
  for (const { venue, symbol } of cases) {
    const intent: Intent = {
      venue, symbol, side: 'SELL', qty: '2', price: '', reduceOnly: true,
      orderType: 'MARKET', tif: 'IOC', text: adlText,
    };
    const { client, calls } = fixture({ orders: { order_id: '9001', text: adlText } }, () => {}, '19');
    if (venue === 'HYPERLIQUID') {
      await assert.rejects(client.place(intent), OrderRejected);
      assert.equal(calls.length, 0);
    } else {
      assert.equal(await client.place(intent), '9001');
      const body = JSON.parse(calls[0]!.body) as Record<string, unknown>;
      assert.equal(body.type, 'MARKET');
      assert.equal(body.time_in_force, 'IOC');
      assert.equal(body.reduce_only, 'true');
      assert.equal('price' in body, false);
    }

    // lookup 回显参考价仍匹配并规范化为空串
    const echoed = await fixture({
      'orders/9001': {
        user_id: '19', exchange_type: venue, business_type: 'FUTURE', symbol,
        order_id: '9001', text: adlText, side: 'SELL', qty: '2', price: '6.241',
        type: 'MARKET', time_in_force: 'GTC', position_side: 'NONE', reduce_only: 'true',
        state: 'FILLED', executed_qty: '2', executed_avg_price: '6.24', update_time: stamp,
      },
    }, undefined, '19').client.lookup(intent, '9001');
    assert.equal(echoed?.orderType, 'MARKET');
    assert.equal(echoed?.tif, 'IOC');
    assert.equal(echoed?.price, '');
    assert.equal(echoed?.average, '6.24');

    // 保护限价 IOC 只减（新默认协议）与旧版市价只减均合法，并拒绝非 IOC、非只减、缺价或畸形前缀
    const limitIntent: Intent = {
      ...intent, orderType: 'LIMIT', price: '6.2',
    };
    const limitPlaced = await fixture({
      orders: { order_id: '9002', text: adlText },
    }, () => {}, '19').client.place(limitIntent);
    assert.equal(limitPlaced, '9002');
    for (const bad of [
      { ...intent, reduceOnly: false },
      { ...intent, price: '6.2' },
      { ...limitIntent, price: '' },
      { ...limitIntent, price: '0' },
      { ...limitIntent, tif: 'FOK' as const },
      { ...limitIntent, reduceOnly: false },
      { ...intent, text: 'cx-reb-adl-invalid' },
      { ...intent, text: 'cx-reb-adl-invalid', orderType: 'LIMIT' as const, price: '6.2' },
      { ...intent, text: 'cx-reb-11111111-1111-4111-8111-111111111111' },
    ]) {
      await assert.rejects(client.place(bad), OrderRejected);
    }

    // ADL 保护单（含保护限价 LIMIT/IOC 与旧版 MARKET/IOC）均不得走查无归档
    for (const adlIntent of [intent, limitIntent]) {
      await assert.rejects(
        fixture({}, undefined, '19').client.proveMissing(adlIntent, Number(stamp) - 180_000),
        /双 FOK/,
      );
    }
  }

  // 只读场所和仅限价执行的 Lighter 均禁止 cx-reb-adl-* 市价只减
  for (const [venue, symbol] of [
    ['DERIBIT', 'DERIBIT_FUTURE_BTC_USD'],
    ['LIGHTER', 'LIGHTER_FUTURE_ETH_USDC'],
  ] as const) {
    await assert.rejects(
      fixture({}, undefined, '19').client.place({
        venue, symbol, side: 'BUY', qty: '1', price: '',
        reduceOnly: true, orderType: 'MARKET', tif: 'IOC', text: adlText,
      }),
      OrderRejected,
    );
  }

  // RISK_CHECK_MARKET_FORBIDDEN 保留 code 并返回明确市价禁用文案
  const forbidden: Intent = {
    venue: 'OKX', symbol: 'OKX_FUTURE_KORU_USDT', side: 'BUY', qty: '1', price: '',
    reduceOnly: true, orderType: 'MARKET', tif: 'IOC', text: adlText,
  };
  await assert.rejects(
    fixture({
      orders: Response.json({ label: 'RISK_CHECK_MARKET_FORBIDDEN', message: 'market disabled' }, { status: 400 }),
    }, () => {}, '19').client.place(forbidden),
    (err: unknown) => err instanceof OrderRejected && err.fatal
      && err.code === 'RISK_CHECK_MARKET_FORBIDDEN'
      && /禁止市价委托/.test(err.message),
  );
  // HTTP 400 RISK_CHECK_MARKET_FORBIDDEN 若夹带 order_id 仍须视为证据未知（OrderEvidence）
  await assert.rejects(
    fixture({
      orders: Response.json({ label: 'RISK_CHECK_MARKET_FORBIDDEN', order_id: '7777' }, { status: 400 }),
    }, () => {}, '19').client.place(forbidden),
    OrderEvidence,
  );
});

test('CrossEx ADL 极速客户端：adlOrders 按合约并发与二分分页、无关合约隔离、adlAccount 跳过杠杆与 allowStaleOpen、readAdlPair 定向裁剪', async () => {
  const from = Number(stamp) - 10_000;
  const to = Number(stamp);
  const mkAdlRow = (id: string, sym: string, at: number, side: 'BUY' | 'SELL' = 'SELL', extra: Record<string, unknown> = {}) => ({
    ...order,
    attribute: 'ADL',
    order_id: id,
    text: '',
    symbol: sym,
    exchange_type: sym.split('_')[0],
    side,
    qty: '1',
    executed_qty: '1',
    executed_avg_price: '10',
    create_time: String(at - 5),
    update_time: String(at),
    ...extra,
  });

  // 1) adlOrders(from, to, symbols): 并发按合约查询、过滤同 UID 合规无关合约残缺行，但对异 UID 或非法合约名 fail-closed
  {
    const seenSymbols: string[] = [];
    const client = createClient(creds, async input => {
      const url = new URL(String(input));
      const sym = url.searchParams.get('symbol') ?? '';
      seenSymbols.push(sym);
      if (sym === gate) {
        return Response.json([
          mkAdlRow('1001', gate, from + 100),
          // 无关合约即使缺执行字段，只要 user_id 一致且 symbol 格式合法，不得污染目标合约查询
          { user_id: '19', symbol: 'GATE_FUTURE_ETH_USDT', attribute: 'ADL', state: 'OPEN', executed_qty: 'bad' },
        ]);
      }
      if (sym === binance) return Response.json([mkAdlRow('1002', binance, from + 200, 'BUY')]);
      return Response.json([]);
    }, undefined, '19');
    const rows = await client.adlOrders!(from, to, [gate, binance]);
    assert.deepEqual(seenSymbols.sort(), [binance, gate]);
    assert.deepEqual(rows.map(r => r.id), ['1001', '1002']);

    // 无关合约异 UID 或非法合约名仍 fail-closed
    for (const badRow of [
      { user_id: '99', symbol: 'GATE_FUTURE_ETH_USDT', attribute: 'ADL' },
      { user_id: '19', symbol: 'INVALID SYMBOL!!', attribute: 'ADL' },
    ]) {
      const badClient = createClient(creds, async () => Response.json([badRow]), undefined, '19');
      await assert.rejects(badClient.adlOrders!(from, to, [gate]), AccountDataError);
    }
  }

  // 2) adlOrders 满页（100 条）二分拆窗自动补齐且去重，冲突重复 ID 或耗尽拆分预算 fail-closed
  {
    const allRows = Array.from({ length: 120 }, (_, i) => mkAdlRow(String(2001 + i), gate, from + (i + 1) * 50));
    const queries: Array<[number, number]> = [];
    const splitClient = createClient(creds, async input => {
      const url = new URL(String(input));
      const qFrom = Number(url.searchParams.get('from'));
      const qTo = Number(url.searchParams.get('to'));
      queries.push([qFrom, qTo]);
      const matched = allRows.filter(r => Number(r.update_time) >= qFrom && Number(r.update_time) <= qTo);
      return Response.json(matched.slice(0, 100));
    }, undefined, '19');
    const res = await splitClient.adlOrders!(from, to, [gate]);
    assert.equal(res.length, 120);
    assert.ok(queries.length >= 3, `expected binary split queries, got ${queries.length}`);

    // 跨子窗同 ID 成交量冲突必须 fail-closed
    let callIdx = 0;
    const conflictClient = createClient(creds, async () => {
      callIdx++;
      if (callIdx === 1) return Response.json(allRows.slice(0, 100));
      if (callIdx === 2) return Response.json([mkAdlRow('9001', gate, from + 100, 'SELL', { executed_qty: '1' })]);
      return Response.json([mkAdlRow('9001', gate, from + 100, 'SELL', { executed_qty: '2' })]);
    }, undefined, '19');
    await assert.rejects(conflictClient.adlOrders!(from, to, [gate]), AccountDataError);

    // 一直返回满 100 条耗尽拆分预算（<= 6 次拆分）必须 fail-closed
    const endlessClient = createClient(creds, async () => Response.json(
      Array.from({ length: 100 }, (_, i) => mkAdlRow(String(3000 + i), gate, from + i)),
    ), undefined, '19');
    await assert.rejects(endlessClient.adlOrders!(from, to, [gate]), AccountDataError);
  }

  // 3) adlAccount({ skipLeverage: true, allowStaleOpen: true }) 跳过 positions/leverage，活跃挂单交回 openOrders、终态挂单抛 TerminalOpenOrdersError 供上层 L234 分类
  {
    const row = { ...position, position_id: '72', position_qty: '10', create_time: stamp, update_time: stamp };
    const staleOpen = { ...order, text: 'cx-reb-adl-11111111-1111-4111-8111-111111111111', order_id: '555', state: 'OPEN', executed_qty: '0', executed_avg_price: '0', time_in_force: 'IOC', reduce_only: 'true' };
    const terminalOpen = { ...staleOpen, state: 'FILLED', executed_qty: '0.1', executed_avg_price: '6.44' };
    const { client, calls } = fixture({ open_orders: [staleOpen], positions: [row] }, undefined, '19');
    const snap = await client.adlAccount!({ skipLeverage: true, allowStaleOpen: true });
    assert.equal(calls.some(c => c.path === 'positions/leverage'), false);
    assert.equal(snap.account.openOrders.length, 1);
    assert.equal(snap.account.openOrders[0]!.id, '555');
    // 终态挂单仍抛 TerminalOpenOrdersError，携带完整 openOrders 与同轮持仓快照供上层 L234 核验
    await assert.rejects(
      fixture({ open_orders: [terminalOpen], positions: [row] }, undefined, '19')
        .client.adlAccount!({ skipLeverage: true, allowStaleOpen: true }),
      (e: unknown) => e instanceof TerminalOpenOrdersError && e.openOrders[0]?.id === '555'
        && Boolean(adlTerminalSnapshot(e)?.positions[gate]),
    );
    // 截断挂单列表（无论非终态还是终态滞留单）即使 allowStaleOpen=true 也必须 fail-closed
    await assert.rejects(
      fixture({ open_orders: Response.json([staleOpen], { headers: { 'x-pagination-total': '2' } }), positions: [row] }, undefined, '19')
        .client.adlAccount!({ skipLeverage: true, allowStaleOpen: true }),
      AccountDataError,
    );
    await assert.rejects(
      fixture({ open_orders: Response.json([terminalOpen], { headers: { 'x-pagination-total': '2' } }), positions: [row] }, undefined, '19')
        .client.adlAccount!({ skipLeverage: true, allowStaleOpen: true }),
      AccountDataError,
    );
    // 终态滞留单伴随非追踪合约外部挂单、截断持仓或外部非零仓位，必须立即 fail-closed（P0-1 / L234）
    const foreignUntracked = { ...staleOpen, symbol: 'BYBIT_FUTURE_ETH_USDT', exchange_type: 'BYBIT', order_id: '556', text: 'ext-1', client_order_id: 'ext-1' };
    await assert.rejects(
      fixture({ open_orders: [terminalOpen, foreignUntracked], positions: [row] }, undefined, '19')
        .client.adlAccount!({ skipLeverage: true, allowStaleOpen: true }),
      AccountDataError,
    );
    await assert.rejects(
      fixture({ open_orders: [terminalOpen], positions: Response.json([row], { headers: { 'x-pagination-total': '2' } }) }, undefined, '19')
        .client.adlAccount!({ skipLeverage: true, allowStaleOpen: true }),
      AccountDataError,
    );
    const foreignPos = { ...row, symbol: 'BYBIT_FUTURE_ETH_USDT', position_id: '999', position_qty: '3' };
    await assert.rejects(
      fixture({ open_orders: [terminalOpen], positions: [row, foreignPos] }, undefined, '19')
        .client.adlAccount!({ skipLeverage: true, allowStaleOpen: true }),
      AccountDataError,
    );
  }

  // 3b) adlOrders 半开区间 [from, to) 中点不漏单 & 24h 窗口末段 150 笔突发连环 ADL 数据引导拆分（P1-2 / L093）
  {
    const day = 86_400_000;
    const wFrom = 1_797_500_000_000;
    const wTo = wFrom + day;
    const mid = Math.floor((wFrom + wTo) / 2);
    // 150 条订单：1 条正好落在中点 mid，其余 149 条集中在末段 60 秒；服务端按半开区间 [from, to) 过滤
    const burst = [
      mkAdlRow('5000', gate, mid, 'SELL', { create_time: String(mid) }),
      ...Array.from({ length: 149 }, (_, i) => {
        const ts = wTo - 60_000 + i * 350;
        return mkAdlRow(String(5001 + i), gate, ts, 'SELL', { create_time: String(ts) });
      }),
    ];
    let requests = 0;
    const halfOpenClient = createClient(creds, async input => {
      const u = new URL(String(input));
      requests++;
      const f = Number(u.searchParams.get('from'));
      const t = Number(u.searchParams.get('to'));
      // 模拟半开区间 [f, t) 并按最新在前截断 100 条
      const slice = burst
        .filter(o => Number(o.create_time) >= f && Number(o.create_time) < t)
        .sort((a, b) => Number(b.create_time) - Number(a.create_time));
      return Response.json(slice.slice(0, 100));
    }, undefined, '19');
    const got = await halfOpenClient.adlOrders!(wFrom, wTo, [gate]);
    assert.equal(got.length, 150);
    assert.ok(got.some(o => o.id === '5000'), '半开区间下精确落在切点的订单不得丢失');
    assert.ok(requests <= 7, `数据引导重叠拆分应在有限预算内完成，实际请求 ${requests} 次`);
  }

  // 4) readAdlPair(pair, targetLeg, needBothMarks): 跳过 open_capacity/funding/非目标腿盘口、与 readPair 共享 15s 规则缓存且不缓存失败（P2-5）
  {
    const seenUrls: string[] = [];
    const now = Date.now();
    let failSymbolsOnce = true;
    const feed = createMarket(async input => {
      const url = String(input);
      seenUrls.push(url);
      if (url.includes('/crossex/rule/symbols')) {
        if (failSymbolsOnce) {
          failSymbolsOnce = false;
          return new Response('bad gateway', { status: 502 });
        }
        return Response.json([
          { symbol: gate, qty_step: '0.1', min_qty: '1', min_notional: '5', tick_size: '0.01', max_limit_size: '50000', max_market_size: '1000', default_leverage: '10' },
          { symbol: binance, qty_step: '0.1', min_qty: '1', min_notional: '5', tick_size: '0.01', max_limit_size: '50000', max_market_size: '1000', default_leverage: '10' },
        ]);
      }
      if (url.includes('/crossex/rule/risk_limits')) {
        return Response.json([
          { symbol: gate, tiers },
          { symbol: binance, tiers },
        ]);
      }
      if (url.includes('/depth?symbol=KORUUSDT')) {
        return Response.json({ bids: [['10', '100']], asks: [['10.01', '100']], T: now });
      }
      if (url.includes('/premiumIndex?symbol=KORUUSDT')) {
        return Response.json({ symbol: 'KORUUSDT', markPrice: '10', time: now });
      }
      if (url.includes('/contracts/KORU_USDT')) {
        return Response.json({ name: 'KORU_USDT', type: 'direct', status: 'trading', in_delisting: false, quanto_multiplier: '1', mark_price: '10' });
      }
      throw new Error('unexpected url: ' + url);
    });
    const pair = legacyKoruPair('BINANCE');
    // 首次 symbols 502 失败不被缓存 500ms，立即重读直接成功
    const failedFirst = await feed.readAdlPair!(pair, 'legB', false);
    assert.ok(failedFirst.short.error);
    seenUrls.length = 0;
    const single = await feed.readAdlPair!(pair, 'legB', false);
    assert.equal(single.short.bid, '10');
    assert.equal(single.short.ask, '10.01');
    assert.equal(single.short.mark, '10');
    assert.equal(single.gate.mark, null);
    assert.equal(seenUrls.some(u => u.includes('open_capacity') || u.includes('fundingInfo') || u.includes('order_book') || u.includes('/contracts/')), false);

    seenUrls.length = 0;
    const both = await feed.readAdlPair!(pair, 'legB', true);
    assert.equal(both.short.ask, '10.01');
    assert.equal(both.gate.mark, '10');
    assert.equal(both.gate.bids.length, 0);
    assert.equal(seenUrls.some(u => u.includes('/contracts/KORU_USDT')), true);
    // 第二次调用直接命中 15 秒规则缓存（与双腿 key 一致），不再重拉 symbols 与 risk_limits
    assert.equal(seenUrls.some(u => u.includes('/crossex/rule/symbols') || u.includes('/crossex/rule/risk_limits')), false, seenUrls.join(','));
    assert.equal(seenUrls.some(u => u.includes('open_capacity') || u.includes('fundingInfo') || u.includes('order_book')), false);
  }
});

test('CrossEx 巡检遵守同 key 限频，退避期结束才重读', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  let calls = 0, limited = true;
  const api = () => createClient({ key: 'risk-read-budget', secret: 's' }, async url => {
    calls++;
    return limited ? new Response('', { status: 429, headers: { 'retry-after': '30' } }) :
      Response.json(String(url).endsWith('/accounts') ? account : []);
  }, undefined, '19');
  await assert.rejects(api().marginSnapshot!());
  assert.equal(calls, 2);
  limited = false;
  t.mock.timers.tick(15_000);
  await assert.rejects(api().marginSnapshot!(), /限频/);
  assert.equal(calls, 2);
  t.mock.timers.tick(15_001);
  assert.equal((await api().marginSnapshot!()).equity, account.margin_balance);
  assert.equal(calls, 4);
});
