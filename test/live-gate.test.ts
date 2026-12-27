import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { OrderOwnerConflict, VenueError, parseOrderReport, type OrderRequest } from '../src/connector.ts';
import { ContractError, parseInstrument, type AccountBinding } from '../src/contracts.ts';
import { createExecutor } from '../src/executor.ts';
import { openStore } from '../src/store.ts';
import { createNativeRules } from '../src/native-spread/rules.ts';
import { createDynamicOkxConnector } from '../src/live/okx.ts';
import { OKX_ACCOUNT_FILE, createOkxAccount } from '../src/live/okx-account.ts';
import * as okx from './live-fake-okx.ts';
import {
  GATE_ACCOUNT_FILE,
  GateAccountDenied,
  createGateAccount,
  maskGate,
  verifyGateAccount,
  type GateCredentials,
  type GateKey,
} from '../src/live/gate-account.ts';
import {
  GATE_FUTURES_PREFIX,
  GATE_HOST,
  createGateMarket,
  gateInstrument,
  gateSpecOf,
  gateSymbolOf,
} from '../src/live/gate-market.ts';
import {
  GATE_REQUEST_VALIDITY_MS,
  createGateConnector,
  decodeGateClientOrderId,
  encodeGateClientOrderId,
} from '../src/live/gate.ts';
import { PreflightError } from '../src/live/permissions.ts';
import type { FetchLike } from '../src/live/http.ts';
import { createNativeSpreadDetails, type NativeVenueMarket } from '../src/native-spread/details.ts';
import { gateAuthHeaders } from '../src/vendor/gate.mjs';

const KEY = 'gate-test-key-0123456789abcdef';
const SECRET = 'gate-test-secret-fedcba9876543210fedcba9876543210';
const UID = '987654321';
const NOW = 1_775_000_000_000;
const posix = { skip: process.platform === 'win32' };

const creds = (overrides: Partial<GateKey> = {}): GateKey => ({
  apiKey: KEY,
  apiSecret: SECRET,
  userId: UID,
  credentialVersion: 1,
  ...overrides,
});

const binding = (overrides: Partial<AccountBinding> = {}): AccountBinding => ({
  venue: 'gate',
  environment: 'mainnet',
  accountId: UID,
  accountMode: 'one-way',
  credentialVersion: 1,
  ...overrides,
});

const orderReq = (overrides: Partial<OrderRequest> = {}): OrderRequest => ({
  clientOrderId: 'pa1-0123456789abcdef01234567-0',
  symbol: 'BTCUSDT',
  side: 'buy',
  positionSide: 'long',
  quantity: '0.0025',
  type: 'limit',
  limitPrice: '65000.5',
  timeInForce: 'ioc',
  reduceOnly: false,
  ...overrides,
});

const signal = () => new AbortController().signal;

const jsonReply = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const textReply = (status: number, body: string): Response =>
  new Response(body, { status, headers: { 'content-type': 'text/plain' } });

const btcRow = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  name: 'BTC_USDT',
  type: 'direct',
  quanto_multiplier: '0.0001',
  order_price_round: '0.1',
  order_size_min: 1,
  order_size_max: 1_000_000,
  leverage_max: '100',
  funding_rate: '0.0001',
  funding_interval: 28800,
  funding_next_apply: 1_775_006_400,
  mark_price: '65000.2',
  index_price: '65000.0',
  last_price: '65000.1',
  in_delisting: false,
  is_pre_market: false,
  status: 'trading',
  ...overrides,
});

const nvdaRow = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  name: 'NVDA_USDT',
  type: 'direct',
  contract_type: 'stocks',
  quanto_multiplier: '0.1',
  order_price_round: '0.01',
  order_size_min: 1,
  order_size_max: 100_000,
  leverage_max: '20',
  funding_rate: '-0.00005',
  funding_interval: 14400,
  funding_next_apply: 1_775_003_200,
  mark_price: '125.50',
  index_price: '125.48',
  last_price: '125.51',
  in_delisting: false,
  is_pre_market: false,
  status: 'trading',
  ...overrides,
});

const kind = (expected: string, pattern?: RegExp) => (error: unknown) =>
  error instanceof VenueError && error.kind === expected && (!pattern || pattern.test(error.message));

function withTempDir<T>(fn: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'tp-gate-'));
  return Promise.resolve().then(() => fn(dir)).finally(() => rmSync(dir, { recursive: true, force: true }));
}

const pair = { symbol: 'BTCUSDT', longVenue: 'gate', shortVenue: 'okx', action: 'open', quantity: '0.001', slippageBps: 10 } as const;
const reversed = { ...pair, longVenue: 'okx', shortVenue: 'gate' } as const;
const automation = { openPercent: '1', closePercent: '0.1', maxLegUsdt: '67', rounds: 1 };
const confirm = (previewId: string) => ({ previewId, requestId: randomUUID(), confirmLive: true as const });
const session = 'gate-okx-pair';

/** Real adapters and SQLite. Only the HTTP boundary is simulated. Both venues trade 0.0001 BTC per contract. */
async function gatePair(dir: string) {
  const other = new okx.FakeOkx();
  other.instruments = [okx.instrumentRow('BTC-USDT-SWAP', { ctVal: '0.0001', instCategory: '1', ruleType: 'normal', expTime: '' })];
  other.book = { bid: '66000', ask: '66001' };
  const now = () => other.clock;
  const gate = {
    row: btcRow(), net: 0, maxFill: Infinity, loseAck: false, offline: false,
    orders: [] as Array<{ size: string; price: string; text: string; id: string; left: string; reduce_only: boolean }>,
    queries: [] as string[],
  };
  const fetchImpl: FetchLike = async (url, init) => {
    assert.equal(new Headers(init.headers).get('X-Gate-Size-Decimal'), '1');
    const { pathname, searchParams } = new URL(url);
    const path = pathname.slice(GATE_FUTURES_PREFIX.length);
    if (path === '/contracts') return jsonReply(200, [gate.row]);
    if (path === '/order_book') return jsonReply(200, { update: now() / 1_000, bids: [{ p: '64999', s: '100' }], asks: [{ p: '65000', s: '100' }] });
    if (path === '/accounts') return jsonReply(200, { in_dual_mode: false, user: UID });
    if (path === '/positions') return jsonReply(200, [{ contract: 'BTC_USDT', size: String(gate.net) }]);
    if (path === '/orders' && init.method === 'GET') return jsonReply(200, []);
    if (path === '/price_orders' && init.method === 'GET') return jsonReply(200, []);
    if (path === '/orders' && init.method === 'POST') {
      const order = JSON.parse(String(init.body)) as typeof gate.orders[number];
      assert.equal(typeof order.size, 'string');
      const sizeNum = Number(order.size);
      const filled = Math.sign(sizeNum) * Math.min(Math.abs(sizeNum), gate.maxFill);
      order.id = String(70001 + gate.orders.length);
      order.left = String(sizeNum - filled);
      gate.orders.push(order);
      gate.net += filled;
      if (gate.loseAck) throw new Error('lost Gate response');
      return jsonReply(201, order);
    }
    if (path.startsWith('/orders/')) {
      const id = path.slice('/orders/'.length);
      gate.queries.push(id);
      if (gate.offline) return jsonReply(503, {});
      const order = gate.orders.find(o => o.text === id || o.id === id)!;
      return jsonReply(200, { ...order, is_reduce_only: order.reduce_only, status: 'finished', finish_as: Number(order.left) ? 'ioc' : 'filled', finish_time_ms: now() });
    }
    if (path === '/my_trades') {
      const order = gate.orders.find(o => o.id === searchParams.get('order_id'))!;
      return jsonReply(200, [{ contract: 'BTC_USDT', order_id: order.id, id: '123', size: String(Number(order.size) - Number(order.left)), price: '65000' }]);
    }
    throw new Error('Unexpected Gate request ' + path);
  };
  const account = createOkxAccount({ dir, now, log: () => {}, verify: async () => ({ userId: okx.UID, warnings: [] }) });
  await account.update({ ...okx.CREDENTIALS, accountMode: 'cross' });
  const file = join(dir, 'pair.sqlite');
  const create = (store: ReturnType<typeof openStore>) => {
    const connectors = [
      createGateConnector({ credentials: creds, fetchImpl, now }),
      createDynamicOkxConnector(account.credentials, { fetchImpl: other.fetch, now }),
    ];
    const ex = createExecutor({ store, connectors, environment: 'mainnet', now, nativeRules: createNativeRules });
    assert.ok(ex.acquire());
    return ex;
  };
  let store = openStore(file), ex = create(store);
  ex.registerAccount(binding());
  ex.registerAccount(okx.binding());
  return {
    gate, other, get ex() { return ex; }, get db() { return store.db; },
    restart() {
      ex.close(); store.close();
      store = openStore(file); ex = create(store);
    },
    async settle(id: string) {
      for (let i = 0; i < 70 && ['accepted', 'running'].includes(ex.jobView(id).status); i++) {
        other.clock += 1_000; ex.acquire();
        await ex.tickJobs();
      }
      return ex.jobView(id);
    },
    close() { ex.close(); store.close(); account.stop(); },
  };
}

for (const ticket of [pair, reversed]) {
  test(`Gate 真实连接器与执行器：${ticket.longVenue} 首腿，0.001 BTC 开平各 10 张，额度按实际数量核算`, () => withTempDir(async dir => {
    const { ex, gate, other, settle, close } = await gatePair(dir);
    try {
      const normal = other.book;
      other.book = { bid: '60000', ask: '60001' };
      await assert.rejects(ex.nativePreview({ ...ticket, automation: { ...automation, maxLegUsdt: '64.99' } }, session), { code: 'native_budget' });
      assert.equal(gate.orders.length, 0);
      other.book = normal;
      for (const action of ['open', 'close']) {
        const plan = await ex.nativePreview({ ...ticket, action }, session);
        assert.equal(plan.legs.find(leg => leg.venue === 'gate')!.quantity, '0.001');
        assert.ok(Number(plan.notional) >= 66 && Number(plan.notional) < 67);
        const result = await settle(ex.confirm(confirm(plan.id), session).job.id);
        assert.equal(result.status, 'completed', result.reason ?? '');
        assert.deepEqual(result.legs.map(leg => leg.filledBarrels), ['0.001', '0.001']);
        const signed = ticket.longVenue === 'gate' ? 10 : -10;
        assert.deepEqual([gate.orders.at(-1)!.size, gate.orders.at(-1)!.reduce_only], [String(action === 'open' ? signed : -signed), action === 'close']);
        assert.deepEqual([gate.net, other.net.get('BTC-USDT-SWAP')], action === 'open' ? [signed, -signed] : [0, 0]);
      }
    } finally { close(); }
  }));
}

test('Gate 规则：首腿部分成交且回执丢失，重启后按原号核对 6 张，仅对冲并平掉 0.0006 BTC', () => withTempDir(async dir => {
  const h = await gatePair(dir);
  try {
    const plan = await h.ex.nativePreview({ ...pair, automation }, session);
    h.ex.startNative(confirm(plan.id), session);
    await h.ex.tickNative();
    const rule = () => h.ex.nativeState().rules[0]!;
    const id = rule().jobId!;
    h.gate.loseAck = h.gate.offline = true;
    h.gate.maxFill = 6;
    await h.ex.tickJobs();
    assert.deepEqual(h.gate.orders.map(o => o.size), ['10']);
    assert.equal(h.other.orders.size, 0);
    h.restart();
    h.gate.loseAck = h.gate.offline = false;
    assert.equal((await h.settle(id)).status, 'completed');
    assert.ok(h.gate.queries.includes(h.gate.orders[0]!.text));
    await h.ex.tickNative();
    assert.deepEqual([rule().held, rule().positionVerified, h.gate.net, h.other.net.get('BTC-USDT-SWAP')], ['0.0006', true, 6, -6]);
    h.other.book = { bid: '64980', ask: '64990' };
    h.other.clock += 5_000;
    await h.ex.tickNative();
    assert.notEqual(rule().jobId, id);
    assert.equal((await h.settle(rule().jobId!)).status, 'completed');
    await h.ex.tickNative();
    assert.deepEqual(h.gate.orders.map(o => o.size), ['10', '-6']);
    assert.deepEqual([rule().phase, rule().held, h.gate.net, h.other.net.get('BTC-USDT-SWAP')], ['ended', '0', 0, 0]);
  } finally { h.close(); }
}));

test('Gate 目录：严格按整张和最小、最大量预览，乘数变化后首腿与对冲腿都不得沿用旧委托', () => withTempDir(async dir => {
  const h = await gatePair(dir);
  try {
    h.gate.row = btcRow({ order_size_min: 2, order_size_max: 10 });
    for (const quantity of ['0.0002', '0.001']) await h.ex.nativePreview({ ...pair, quantity }, session);
    for (const quantity of ['0.0001', '0.0011']) {
      await assert.rejects(h.ex.nativePreview({ ...pair, quantity }, session), { code: 'quantity_range' });
    }
    await assert.rejects(h.ex.nativePreview({ ...pair, quantity: '0.00025' }, session), { code: 'native_step' });
    const plan = await h.ex.nativePreview(reversed, session);
    const id = h.ex.confirm(confirm(plan.id), session).job.id;
    h.gate.row = btcRow({ quanto_multiplier: '0.0002' });
    const result = await h.settle(id);
    assert.notEqual(result.status, 'completed');
    assert.equal(h.other.orders.size, 0);
    assert.equal(h.gate.orders.length, 0);
  } finally { h.close(); }
}));

test('Gate 首腿成交后在目录缓存期限内改变乘数，延迟对冲重新确认目录并保锁', () => withTempDir(async dir => {
  const h = await gatePair(dir);
  try {
    const plan = await h.ex.nativePreview(pair, session);
    const id = h.ex.confirm(confirm(plan.id), session).job.id;
    await h.ex.tickJobs();
    assert.equal(h.gate.net, 10);
    h.other.clock += 10_500;
    h.gate.row = btcRow({ quanto_multiplier: '0.00005' });
    const result = await h.settle(id);
    assert.equal(result.status, 'attention');
    assert.equal(result.locked, true);
    assert.match(result.reason ?? '', /合约目录/);
    assert.equal(h.other.orders.size, 0);
  } finally { h.close(); }
}));

test('动态 OKX 空仓账户在预览后切换持仓模式，首腿不能沿用缓存', () => withTempDir(async dir => {
  const h = await gatePair(dir);
  try {
    const plan = await h.ex.nativePreview(pair, session);
    h.other.posMode = 'long_short_mode';
    const id = h.ex.confirm(confirm(plan.id), session).job.id;
    const result = await h.settle(id);
    assert.match(result.reason ?? '', /持仓/);
    assert.equal(h.gate.orders.length, 0);
    assert.equal(h.other.orders.size, 0);
  } finally { h.close(); }
}));

for (const delay of [0, 11_000]) test(`动态 OKX 空仓在 Gate 首腿成交后切换持仓模式，等待 ${delay} ms 后保锁且不发对冲`, () => withTempDir(async dir => {
  const h = await gatePair(dir);
  try {
    const plan = await h.ex.nativePreview(pair, session);
    const id = h.ex.confirm(confirm(plan.id), session).job.id;
    await h.ex.tickJobs();
    assert.equal(h.gate.net, 10);
    h.other.posMode = 'long_short_mode';
    h.other.clock += delay;
    const result = await h.settle(id);
    assert.equal(result.status, 'attention');
    assert.equal(result.locked, true);
    assert.match(result.reason ?? '', /持仓/);
    assert.equal(h.other.orders.size, 0);
  } finally { h.close(); }
}));

test('动态 OKX 为对冲腿：账户读取结束前删文件，Gate 首腿最终复核阻断两所下单', () => withTempDir(async dir => {
  const h = await gatePair(dir);
  try {
    const plan = await h.ex.nativePreview(pair, session);
    const id = h.ex.confirm(confirm(plan.id), session).job.id;
    h.other.script('GET /api/v5/account/positions', () => {
      unlinkSync(join(dir, OKX_ACCOUNT_FILE));
      return okx.ok([]);
    });
    const result = await h.settle(id);
    assert.equal(result.status, 'failed');
    assert.match(result.reason ?? '', /OKX.*账户/);
    assert.equal(h.gate.orders.length, 0);
    assert.equal(h.other.count('POST /api/v5/trade/order'), 0);
  } finally { h.close(); }
}));

for (const retry of [false, true]) {
  test(`动态 OKX 首腿：${retry ? '时间戳拒绝后再' : '首次'}校时期间删除文件，不发送下一笔写入`, () => withTempDir(async dir => {
    const h = await gatePair(dir);
    try {
      const plan = await h.ex.nativePreview(reversed, session);
      const id = h.ex.confirm(confirm(plan.id), session).job.id;
      const synced = () => okx.ok([{ ts: String(h.other.clock) }]);
      if (retry) {
        h.other.script('GET /api/v5/public/time', synced);
        h.other.script('POST /api/v5/trade/order', () => okx.fail('50102'));
      }
      h.other.script('GET /api/v5/public/time', () => {
        unlinkSync(join(dir, OKX_ACCOUNT_FILE));
        return synced();
      });
      const result = await h.settle(id);
      assert.equal(result.status, 'failed');
      assert.equal(result.legs[0]!.operation!.state, retry ? 'rejected' : 'not-sent');
      assert.equal(h.other.count('GET /api/v5/public/time'), retry ? 2 : 1);
      assert.equal(h.other.count('POST /api/v5/trade/order'), retry ? 1 : 0);
      assert.equal(h.gate.orders.length, 0);
    } finally { h.close(); }
  }));
}

test('Gate 对冲腿在 OKX 成交后更换乘数，停止发单并保留未配平敞口', () => withTempDir(async dir => {
  const h = await gatePair(dir);
  try {
    const plan = await h.ex.nativePreview(reversed, session);
    const id = h.ex.confirm(confirm(plan.id), session).job.id;
    await h.ex.tickJobs();
    assert.equal(h.other.net.get('BTC-USDT-SWAP'), 10);
    h.gate.row = btcRow({ quanto_multiplier: '0.0002' });
    const result = await h.settle(id);
    assert.equal(result.status, 'attention');
    assert.match(result.reason ?? '', /合约目录/);
    assert.equal(h.gate.orders.length, 0);
  } finally { h.close(); }
}));

test('Gate 旧任务按原乘数和原号核对既有 100000 张，禁止补单或把 10 BTC 误当作 0.001 BTC 交给规则', () => withTempDir(async dir => {
  const h = await gatePair(dir);
  try {
    const plan = await h.ex.nativePreview({ ...pair, automation }, session);
    h.ex.startNative(confirm(plan.id), session);
    await h.ex.tickNative();
    const id = h.ex.nativeState().rules[0]!.jobId!;
    h.gate.loseAck = h.gate.offline = true;
    await h.ex.tickJobs();
    // Reproduce the persisted pre-fix quantity, not a newly approved 10 BTC trade.
    h.db.prepare(`UPDATE jobs SET json=json_set(json,'$.legs[0].quantity','10',
        '$.legs[0].instrument.contractSize','0.0001','$.legs[0].instrument.catalogVersion','gt-0123456789abcdef') WHERE id=?`).run(id);
    h.db.prepare("UPDATE operations SET json=json_set(json,'$.request.quantity','10') WHERE job_id=?").run(id);
    h.db.exec(`UPDATE native_spread_rules SET json=json_remove(json_set(json,'$.principals[0].contractSize','0.0001'),'$.principals[0].gateQuantityUnit')`);
    h.gate.net = 100_000; h.gate.orders[0]!.size = '100000';
    h.gate.row = btcRow({ quanto_multiplier: '0.0002' });
    h.gate.offline = false;
    h.restart();
    const result = await h.settle(id);
    assert.equal(result.status, 'attention', result.reason ?? '');
    assert.match(result.reason ?? '', /Gate/);
    assert.deepEqual([result.legs[0]!.filledQuantity, result.legs[0]!.filledBarrels], ['10', '10']);
    assert.ok(h.gate.queries.includes(h.gate.orders[0]!.text));
    await h.ex.tickNative();
    const rule = h.ex.nativeState().rules[0]!;
    assert.deepEqual([rule.phase, rule.positionVerified, rule.held], ['review', false, '0']);
    assert.match(rule.note, /Gate/);
    assert.equal(h.gate.orders.length, 1);
    assert.equal(h.other.orders.size, 0);
  } finally { h.close(); }
}));

test('Gate 旧规则即使面值恰好为 1 也先暂停核对，保留原有持仓记录', () => withTempDir(async dir => {
  const h = await gatePair(dir);
  try {
    const plan = await h.ex.nativePreview({ ...pair, automation }, session);
    h.ex.startNative(confirm(plan.id), session);
    h.db.exec(`UPDATE native_spread_rules SET json=json_remove(json_set(json,'$.phase','holding','$.held','0.001'),'$.principals[0].gateQuantityUnit')`);
    h.restart();
    await h.ex.tickNative();
    const rule = h.ex.nativeState().rules[0]!;
    assert.deepEqual([rule.phase, rule.positionVerified, rule.held], ['review', false, '0.001']);
    assert.equal(h.ex.nativeState().jobs.length, 0);
    assert.equal(h.ex.stopNative(rule.id).phase, 'ended');
  } finally { h.close(); }
}));

test('Gate clientOrderId：执行器订单号无损可逆压缩至 ≤25 字节，短 t- 透传，超限或非法拒绝', () => {
  const cases = [
    'pa1-0123456789abcdef01234567-0',
    'pa1-0123456789abcdef01234567-1',
    'pa1-000000000000000000000000-0r1',
    'pa1-ffffffffffffffffffffffff-1r999',
    'pa1-fbffeffbffefff0011223344-0r42',
  ];
  for (const id of cases) {
    const encoded = encodeGateClientOrderId(id);
    assert.ok(encoded.startsWith('t-a1'), encoded);
    assert.ok(Buffer.byteLength(encoded, 'utf8') >= 21 && Buffer.byteLength(encoded, 'utf8') <= 25, encoded);
    assert.equal(decodeGateClientOrderId(encoded), id);
  }
  // 已有 t- 前缀且 ≤28 字节的短 ID 原样透传
  assert.equal(encodeGateClientOrderId('t-manual-1'), 't-manual-1');
  const maxShort = `t-${'a'.repeat(26)}`;
  assert.equal(Buffer.byteLength(maxShort, 'utf8'), 28);
  assert.equal(encodeGateClientOrderId(maxShort), maxShort);
  assert.equal(decodeGateClientOrderId('t-manual-1'), null);
  assert.equal(decodeGateClientOrderId('t-a1short'), null);

  // 超限、无前缀、非法字符、大写 hex 均抛出 not-sent
  for (const bad of [
    '',
    'manual-1',
    `t-${'a'.repeat(27)}`,
    't-bad space',
    't-中文测试',
    'pa1-0123456789ABCDEF01234567-0',
    'pa1-0123456789abcdef01234567-2',
    'pa1-0123456789abcdef01234567-0r1000',
  ]) {
    assert.throws(() => encodeGateClientOrderId(bad), kind('not-sent'), bad);
  }
});

test('Gate 合约核验与规格换算：加密与已核对股票通过；EDGE、倍数、下架、盘前、逆向与错类拒绝', async () => {
  assert.deepEqual(gateSymbolOf('BTCUSDT'), { base: 'BTC', venueSymbol: 'BTC_USDT', assetClass: 'crypto' });
  assert.deepEqual(gateSymbolOf('NVDAUSDT'), { base: 'NVDA', venueSymbol: 'NVDA_USDT', assetClass: 'equity' });
  assert.equal(gateSymbolOf('EDGEUSDT'), null);
  assert.equal(gateSymbolOf('1000BONKUSDT'), null);
  assert.equal(gateSymbolOf('CLUSDT'), null);
  assert.equal(gateSymbolOf('XAUUSDT'), null);

  const catalogRows = [
    btcRow(),
    nvdaRow(),
    btcRow({ name: 'EDGE_USDT' }),
    btcRow({ name: 'DELIST_USDT', in_delisting: true }),
    btcRow({ name: 'PRE_USDT', is_pre_market: true }),
    btcRow({ name: 'OFF_USDT', status: 'delisting' }),
    btcRow({ name: 'INV_USDT', type: 'inverse' }),
    btcRow({ name: 'ETH_USDT', contract_type: 'stocks' }),
    nvdaRow({ name: 'AAPL_USDT', contract_type: 'crypto' }),
  ];

  const fetchImpl: FetchLike = async url => {
    if (url === `${GATE_HOST}${GATE_FUTURES_PREFIX}/contracts`) return jsonReply(200, catalogRows);
    if (url === `${GATE_HOST}${GATE_FUTURES_PREFIX}/contracts/BTC_USDT`) return jsonReply(200, btcRow());
    if (url === `${GATE_HOST}${GATE_FUTURES_PREFIX}/contracts/NVDA_USDT`) {
      return jsonReply(200, nvdaRow({ funding_interval: 1000 })); // 不能整除 3600 -> null，不猜
    }
    throw new Error(`unexpected ${url}`);
  };
  const market = createGateMarket({ fetchImpl, now: () => NOW });
  // 类型兼容 NativeVenueMarket
  const _asNativeMarket: NativeVenueMarket = market;
  assert.ok(_asNativeMarket);

  const btcSpec = await market.spec('BTCUSDT', signal());
  assert.equal(btcSpec.venueSymbol, 'BTC_USDT');
  assert.equal(btcSpec.assetClass, 'crypto');
  assert.equal(btcSpec.contractSize, '0.0001');
  assert.equal(btcSpec.quantityStep, '0.0001');
  assert.equal(btcSpec.minQuantity, '0.0001');
  assert.equal(btcSpec.maxQuantity, '100');
  assert.equal(btcSpec.maxMarketQuantity, '100');
  assert.equal(btcSpec.tickSize, '0.1');
  assert.equal(btcSpec.minNotional, '0');
  assert.equal(btcSpec.catalogFundingHours, 8);

  const inst = parseInstrument(market.toInstrument(btcSpec), 'gate', 'BTCUSDT');
  assert.equal(inst.contractSize, '1');
  assert.equal(inst.quantityStep, '0.0001');
  assert.match(inst.catalogVersion, /^gt-base-[a-f0-9]{16}$/);
  assert.equal(inst.settleAsset, 'USDT');
  assert.equal(inst.assetClass, 'crypto');

  const nvdaSpec = await market.spec('NVDAUSDT', signal());
  assert.equal(nvdaSpec.assetClass, 'equity');
  assert.equal(nvdaSpec.contractSize, '0.1');

  const all = await market.allSpecs(signal());
  assert.deepEqual(all.map(item => item.symbol).sort(), ['BTCUSDT', 'NVDAUSDT']);

  for (const [sym, pattern] of [
    ['EDGEUSDT', /没有已核对/],
    ['DELISTUSDT', /下架/],
    ['PREUSDT', /盘前/],
    ['OFFUSDT', /不可交易/],
    ['INVUSDT', /正向/],
    ['ETHUSDT', /股票合约/],
    ['AAPLUSDT', /股票合约/],
  ] as const) {
    await assert.rejects(market.spec(sym, signal()), (err: unknown) => err instanceof Error && pattern.test(err.message), sym);
  }

  const btcLive = await market.contract('BTCUSDT', signal());
  assert.equal(btcLive.markPrice, '65000.2');
  assert.equal(btcLive.fundingRate, '0.0001');
  assert.equal(btcLive.fundingIntervalHours, 8);
  assert.equal(btcLive.nextFundingAt, 1_775_006_400_000);
  assert.equal(btcLive.nextFundingTime, 1_775_006_400_000);

  const nvdaLive = await market.contract('NVDAUSDT', signal());
  assert.equal(nvdaLive.fundingIntervalHours, null);

  assert.throws(() => gateSpecOf('BTCUSDT', btcRow({ order_size_min: 10, order_size_max: 5 }), NOW), /上下限/);
  assert.equal(gateInstrument(btcSpec).venue, 'gate');
});

test('Gate L2 盘口：张数乘以 quanto_multiplier 换算为基础币数量，校验排序与不交叉', async () => {
  let mode: 'ok' | 'updateOnly' | 'crossed' | 'empty' | 'unordered' = 'ok';
  const fetchImpl: FetchLike = async url => {
    if (url === `${GATE_HOST}${GATE_FUTURES_PREFIX}/contracts`) return jsonReply(200, [btcRow()]);
    if (url === `${GATE_HOST}${GATE_FUTURES_PREFIX}/order_book?contract=BTC_USDT&limit=20&with_id=true`) {
      if (mode === 'updateOnly') {
        return jsonReply(200, {
          id: 12346,
          update: 1_775_000_000.25,
          bids: [{ p: '65000.1', s: 25 }],
          asks: [{ p: '65000.2', s: 15 }],
        });
      }
      if (mode === 'crossed') {
        return jsonReply(200, { id: 10, update: 1_775_000_000.5, bids: [{ p: '65001', s: 10 }], asks: [{ p: '65000', s: 10 }] });
      }
      if (mode === 'empty') {
        return jsonReply(200, { id: 10, update: 1_775_000_000.5, bids: [], asks: [{ p: '65000', s: 10 }] });
      }
      if (mode === 'unordered') {
        return jsonReply(200, {
          id: 10,
          update: 1_775_000_000.5,
          bids: [{ p: '64999', s: 10 }, { p: '65000', s: 10 }],
          asks: [{ p: '65001', s: 10 }],
        });
      }
      return jsonReply(200, {
        id: 12345,
        current: 1_775_000_000.9,
        update: 1_775_000_000.25,
        bids: [{ p: '65000.1', s: 25 }, { p: '65000.0', s: 100 }],
        asks: [{ p: '65000.2', s: 15 }, { p: '65000.5', s: 50 }],
      });
    }
    throw new Error(`unexpected ${url}`);
  };
  const market = createGateMarket({ fetchImpl, now: () => NOW });
  const book = await market.book('BTCUSDT', signal());
  assert.equal(book.sourceTime, 1_775_000_000_900);
  assert.equal(book.id, 12345);
  assert.deepEqual(book.bids, [{ price: '65000.1', quantity: '0.0025' }, { price: '65000', quantity: '0.01' }]);
  assert.deepEqual(book.asks, [{ price: '65000.2', quantity: '0.0015' }, { price: '65000.5', quantity: '0.005' }]);

  const details = createNativeSpreadDetails({
    fetchImpl, now: () => NOW, accounts: () => [], venueMarkets: { gate: market },
    connectors: [createGateConnector({ credentials: () => null, market, fetchImpl, now: () => NOW })],
    variationalFetch: async () => { throw new Error('unused'); }, variationalSession: { tradingCredentials: () => null },
  });
  const { long } = await details({ symbol: 'BTCUSDT', longVenue: 'gate', shortVenue: 'aster' }, signal());
  assert.equal(long.spec.contractSize, '0.0001');
  assert.deepEqual(long.topBids[0], { price: '65000.1', quantity: '0.0025', notionalUsd: '162.50025' });

  mode = 'updateOnly';
  const fallbackBook = await market.book('BTCUSDT', signal());
  assert.equal(fallbackBook.sourceTime, 1_775_000_000_250);

  mode = 'crossed';
  await assert.rejects(market.book('BTCUSDT', signal()), /交叉/);
  mode = 'empty';
  await assert.rejects(market.book('BTCUSDT', signal()), /为空/);
  mode = 'unordered';
  await assert.rejects(market.book('BTCUSDT', signal()), /顺序无效/);
});

test('Gate 下单：发送前检查（含非整张拒绝）、HMAC-SHA512 签名、ackOnly 与非 ackOnly 查单确认', async () => {
  const seenPosts: Array<{ body: Record<string, unknown>; headers: Headers }> = [];
  let postCount = 0;
  const fetchImpl: FetchLike = async (url, init) => {
    if (url === `${GATE_HOST}${GATE_FUTURES_PREFIX}/contracts`) return jsonReply(200, [btcRow()]);
    if (url === `${GATE_HOST}${GATE_FUTURES_PREFIX}/orders` && init?.method === 'POST') {
      postCount++;
      const rawBody = String(init.body ?? '');
      const headers = new Headers(init.headers);
      const expected = gateAuthHeaders({ apiKey: KEY, apiSecret: SECRET }, {
        method: 'POST',
        path: `${GATE_FUTURES_PREFIX}/orders`,
        query: '',
        body: rawBody,
        timestamp: headers.get('Timestamp')!,
      });
      assert.equal(headers.get('X-Gate-Size-Decimal'), '1');
      assert.equal(headers.get('KEY'), expected.KEY);
      assert.equal(headers.get('SIGN'), expected.SIGN);
      const parsed = JSON.parse(rawBody) as Record<string, unknown>;
      seenPosts.push({ body: parsed, headers });
      return jsonReply(201, {
        id: 70001 + postCount,
        contract: parsed.contract,
        size: parsed.size,
        left: 0,
        price: parsed.price,
        fill_price: '65000.3',
        tif: 'ioc',
        is_reduce_only: parsed.reduce_only,
        status: 'finished',
        finish_as: 'filled',
        text: parsed.text,
        create_time_ms: NOW,
        finish_time_ms: NOW + 10,
      });
    }
    if (url === `${GATE_HOST}${GATE_FUTURES_PREFIX}/orders/70003`) {
      return jsonReply(200, {
        id: 70003,
        contract: 'BTC_USDT',
        size: -25,
        left: 0,
        price: '0',
        fill_price: '65000.2',
        tif: 'ioc',
        is_reduce_only: true,
        status: 'finished',
        finish_as: 'filled',
        text: encodeGateClientOrderId('pa1-0123456789abcdef01234567-1'),
        create_time_ms: NOW,
        finish_time_ms: NOW + 12,
      });
    }
    if (url.startsWith(`${GATE_HOST}${GATE_FUTURES_PREFIX}/my_trades?contract=BTC_USDT&order_id=70003&limit=100&offset=0`)) {
      return jsonReply(200, [
        { id: 1, order_id: '70003', contract: 'BTC_USDT', size: -10, price: '65000.1' },
        { id: 2, order_id: '70003', contract: 'BTC_USDT', size: -15, price: '65000.3' },
      ]);
    }
    throw new Error(`unexpected ${init?.method ?? 'GET'} ${url}`);
  };

  let currentCreds: GateKey | null = creds();
  const connector = createGateConnector({ credentials: () => currentCreds, fetchImpl, now: () => NOW });
  assert.equal(connector.capabilities.requestValidityMs, GATE_REQUEST_VALIDITY_MS);
  assert.equal(connector.capabilities.maxClientOrderIdLength, 34);
  assert.equal(connector.available?.(), true);
  assert.equal(connector.matchesBinding?.(binding()), true);

  // 非整张（0.00015 / 0.0001 = 1.5 张）发送前拒绝，不发 POST
  await assert.rejects(
    connector.place(binding(), orderReq({ quantity: '0.00015' }), { signal: signal(), beforeSend: () => undefined }),
    kind('not-sent', /合约乘数的整数倍/),
  );
  // 偏离价格步长、低于最小量、非 IOC、beforeSend 拒发均不发 POST
  await assert.rejects(
    connector.place(binding(), orderReq({ limitPrice: '65000.05' }), { signal: signal(), beforeSend: () => undefined }),
    kind('not-sent', /价格步长/),
  );
  await assert.rejects(
    connector.place(binding(), orderReq({ timeInForce: 'gtc' }), { signal: signal(), beforeSend: () => undefined }),
    kind('not-sent', /IOC/),
  );
  await assert.rejects(
    connector.place(binding(), orderReq(), { signal: signal(), beforeSend: () => { throw new Error('blocked'); } }),
    kind('not-sent', /blocked/),
  );
  await assert.rejects(
    connector.place(binding(), orderReq({ symbol: 'EDGEUSDT' }), { signal: signal(), beforeSend: () => undefined }),
    kind('not-sent', /可执行合约/),
  );
  assert.equal(postCount, 0);

  // 1) ackOnly: true -> 即使 POST 回执里带了 left=0/fill_price，仍只返回 acknowledged（成交一律由查单确认）
  const ack = await connector.place(binding(), orderReq(), { signal: signal(), beforeSend: () => undefined, ackOnly: true });
  assert.equal(ack.status, 'acknowledged');
  assert.equal(ack.terminal, false);
  assert.equal(ack.filledQuantity, '0');
  assert.equal(ack.averagePrice, null);
  assert.equal(ack.remoteId, '70002');
  assert.deepEqual(seenPosts[0]!.body, {
    contract: 'BTC_USDT',
    size: '25',
    price: '65000.5',
    tif: 'ioc',
    reduce_only: false,
    text: encodeGateClientOrderId('pa1-0123456789abcdef01234567-0'),
  });

  // 2) 市价卖出只减仓（负张数、price='0'、tif='ioc'）非 ackOnly -> 自动查单并由 my_trades 计算加权均价
  const mktReq = orderReq({
    clientOrderId: 'pa1-0123456789abcdef01234567-1',
    side: 'sell',
    positionSide: 'long',
    reduceOnly: true,
    type: 'market',
    limitPrice: null,
    timeInForce: 'ioc',
  });
  const mktReport = parseOrderReport(
    await connector.place(binding(), mktReq, { signal: signal(), beforeSend: () => undefined }),
    mktReq,
    '70003',
  );
  assert.equal(mktReport.status, 'filled');
  assert.equal(mktReport.terminal, true);
  assert.equal(mktReport.filledQuantity, '0.0025');
  assert.equal(mktReport.averagePrice, '65000.22');
  assert.deepEqual(seenPosts[1]!.body, {
    contract: 'BTC_USDT',
    size: '-25',
    price: '0',
    tif: 'ioc',
    reduce_only: true,
    text: encodeGateClientOrderId('pa1-0123456789abcdef01234567-1'),
  });

  // L207：发送前凭据消失 -> not-sent
  currentCreds = null;
  await assert.rejects(
    connector.place(binding(), orderReq(), { signal: signal(), beforeSend: () => undefined }),
    kind('not-sent', /未配置或已移除/),
  );
});

test('Gate 下单应答分类：400/422 明确拒单标签为 rejected；429/5xx/超时/断线/未知标签/坏回执为 uncertain；鉴权拒绝触发 L209 停单与 preflight 恢复', async () => {
  let postAction: () => Promise<Response> = async () => jsonReply(400, { label: 'INSUFFICIENT_AVAILABLE', message: 'not enough' });
  let clock = NOW;
  const fetchImpl: FetchLike = async (url, init) => {
    if (url === `${GATE_HOST}${GATE_FUTURES_PREFIX}/contracts`) return jsonReply(200, [btcRow()]);
    if (url === `${GATE_HOST}${GATE_FUTURES_PREFIX}/orders` && init?.method === 'POST') return postAction();
    if (url === `${GATE_HOST}${GATE_FUTURES_PREFIX}/accounts`) {
      return jsonReply(200, { user: Number(UID), in_dual_mode: false, available: '1000', total: '1000' });
    }
    if (url === `${GATE_HOST}/api/v4/unified/unified_mode`) {
      return jsonReply(200, { mode: 'classic' });
    }
    throw new Error(`unexpected ${url}`);
  };
  const connector = createGateConnector({ credentials: () => creds(), fetchImpl, now: () => clock, timeoutMs: 200 });

  for (const [status, label, reasonCode] of [
    [400, 'IOC_NOT_FILL', 'price_moved'],
    [422, 'PRICE_EXCEED_LIMIT', 'price_moved'],
    [400, 'ORDER_PRICE_TOO_HIGH', 'price_moved'],
    [400, 'ORDER_PRICE_TOO_LOW', 'price_moved'],
    [400, 'INSUFFICIENT_AVAILABLE'],
    [422, 'ORDER_SIZE_TOO_SMALL'],
    [400, 'REDUCE_ONLY_CONFLICT'],
    [400, 'REQUEST_EXPIRED'],
  ] as const) {
    postAction = async () => jsonReply(status, { label, message: 'denied' });
    await assert.rejects(
      connector.place(binding(), orderReq(), { signal: signal(), beforeSend: () => undefined, ackOnly: true }),
      (error: unknown) => error instanceof VenueError && error.kind === 'rejected' && error.reasonCode === reasonCode,
      `${status}:${label}`,
    );
  }

  for (const [name, fn] of [
    ['429', async () => jsonReply(429, { label: 'TOO_MANY_REQUESTS', message: 'slow down' })],
    ['500', async () => jsonReply(500, { label: 'INTERNAL', message: 'err' })],
    ['502 价格标签', async () => jsonReply(502, { label: 'IOC_NOT_FILL' })],
    ['价格标签带委托', async () => jsonReply(400, { label: 'IOC_NOT_FILL', id: '123', left: 12 })],
    ['价格标签带另一客户单号', async () => jsonReply(422, { label: 'PRICE_EXCEED_LIMIT', text: 't-other' })],
    ['html-502', async () => textReply(502, '<html>bad gateway</html>')],
    ['unknown-400', async () => jsonReply(400, { label: 'UNCLASSIFIED_NEW_LABEL', message: 'mystery' })],
    ['duplicate', async () => jsonReply(400, { label: 'DUPLICATE_ORDER', message: 'dup' })],
    ['network', async () => { throw new Error('ECONNRESET'); }],
    ['bad-text', async () => jsonReply(201, { id: 99, text: 't-wrong', contract: 'BTC_USDT' })],
    ['timeout', () => new Promise<Response>(() => undefined)],
  ] as const) {
    postAction = fn;
    await assert.rejects(
      connector.place(binding(), orderReq(), { signal: signal(), beforeSend: () => undefined, ackOnly: true }),
      (error: unknown) => error instanceof VenueError && error.kind === 'uncertain' && error.reasonCode === undefined,
      name,
    );
  }

  // 鉴权拒绝触发 L209 停单
  postAction = async () => jsonReply(401, { label: 'INVALID_SIGNATURE', message: 'bad sign' });
  await assert.rejects(
    connector.place(binding(), orderReq(), { signal: signal(), beforeSend: () => undefined, ackOnly: true }),
    kind('rejected'),
  );
  assert.equal(connector.available?.(), false);
  await assert.rejects(
    connector.place(binding(), orderReq(), { signal: signal(), beforeSend: () => undefined, ackOnly: true }),
    kind('not-sent', /启动核对/),
  );

  // 晚于拒绝时刻开始的 preflight 通过后解除停单
  clock += 1_000;
  await connector.preflight!(binding(), { signal: signal() });
  assert.equal(connector.available?.(), true);

  // P0-3：非 GATE_DENIED_LABELS 的 401/403、WAF HTML 403、401 REQUEST_EXPIRED 不得锁死账户
  postAction = async () => jsonReply(401, { label: 'IOC_NOT_FILL', id: '123', left: 12 });
  await assert.rejects(connector.place(binding(), orderReq(), { signal: signal(), beforeSend: () => undefined, ackOnly: true }), kind('uncertain'));
  assert.equal(connector.available?.(), true);

  postAction = async () => textReply(403, '<html>Access Denied by WAF</html>');
  await assert.rejects(connector.place(binding(), orderReq(), { signal: signal(), beforeSend: () => undefined, ackOnly: true }), kind('uncertain'));
  assert.equal(connector.available?.(), true);

  postAction = async () => jsonReply(403, { label: 'UNKNOWN_WAF_LABEL', message: 'blocked' });
  await assert.rejects(connector.place(binding(), orderReq(), { signal: signal(), beforeSend: () => undefined, ackOnly: true }), kind('uncertain'));
  assert.equal(connector.available?.(), true);

  postAction = async () => jsonReply(401, { label: 'REQUEST_EXPIRED', message: 'ts expired' });
  await assert.rejects(connector.place(binding(), orderReq(), { signal: signal(), beforeSend: () => undefined, ackOnly: true }), kind('rejected'));
  assert.equal(connector.available?.(), true);
});

test('原号证据 Gate：查无回执同时含订单编号和成交均价，不能算查无', async () => {
  const fetchImpl: FetchLike = async url => {
    if (url === `${GATE_HOST}${GATE_FUTURES_PREFIX}/contracts`) return jsonReply(200, [btcRow()]);
    if (url.startsWith(`${GATE_HOST}${GATE_FUTURES_PREFIX}/orders/`)) {
      return jsonReply(404, { label: 'ORDER_NOT_FOUND', id: 7, fill_price: '65000' });
    }
    throw new Error(`unexpected ${url}`);
  };
  const connector = createGateConnector({ credentials: () => creds(), fetchImpl, now: () => NOW });
  await assert.rejects(connector.query(binding(), orderReq(), { signal: signal() }), kind('read-failed', /ORDER_NOT_FOUND/));
});

test('Gate 查单与多页成交核对：404 ORDER_NOT_FOUND 返回 null，满页多读一页确认结束，L093 张数不一致报 read-failed', async () => {
  const encoded = encodeGateClientOrderId('pa1-0123456789abcdef01234567-0');
  let zeroFillReason = 'ioc';
  let scenario: 'not-found' | 'html-404' | 'two-pages' | 'exact-100' | 'over-20-pages' | 'mismatch-l093' | 'owner-conflict' | 'expired-zero' = 'not-found';
  const tradeOffsets: number[] = [];

  const fetchImpl: FetchLike = async url => {
    if (url === `${GATE_HOST}${GATE_FUTURES_PREFIX}/contracts`) return jsonReply(200, [btcRow()]);
    if (url.startsWith(`${GATE_HOST}${GATE_FUTURES_PREFIX}/orders/`)) {
      if (scenario === 'not-found') return jsonReply(404, { label: 'ORDER_NOT_FOUND', message: 'not found' });
      if (scenario === 'html-404') return textReply(404, 'Not Found');
      if (scenario === 'owner-conflict') {
        return jsonReply(200, {
          id: 888,
          contract: 'BTC_USDT',
          size: 25,
          left: 0,
          price: '65000.5',
          tif: 'ioc',
          is_reduce_only: false,
          status: 'finished',
          finish_as: 'filled',
          text: encodeGateClientOrderId('pa1-aaaaaaaaaaaaaaaaaaaaaaaa-0'),
          create_time_ms: NOW,
        });
      }
      if (scenario === 'expired-zero') {
        return jsonReply(200, {
          id: 889,
          contract: 'BTC_USDT',
          size: 25,
          left: 25,
          price: '65000.5',
          tif: 'ioc',
          is_reduce_only: false,
          status: 'finished',
          finish_as: zeroFillReason,
          text: encoded,
          create_time_ms: NOW,
        });
      }
      const totalSize = scenario === 'two-pages' ? 120 : scenario === 'exact-100' ? 100 : scenario === 'over-20-pages' ? 2100 : 25;
      return jsonReply(200, {
        id: 888,
        contract: 'BTC_USDT',
        size: totalSize,
        left: 0,
        price: '65000.5',
        fill_price: '65000.2',
        tif: 'ioc',
        is_reduce_only: false,
        status: 'finished',
        finish_as: 'filled',
        text: encoded,
        create_time_ms: NOW,
        finish_time_ms: NOW + 50,
      });
    }
    if (url.startsWith(`${GATE_HOST}${GATE_FUTURES_PREFIX}/my_trades?`)) {
      const parsed = new URL(url);
      const offset = Number(parsed.searchParams.get('offset'));
      tradeOffsets.push(offset);
      if (scenario === 'expired-zero') return jsonReply(200, []);
      if (scenario === 'mismatch-l093') {
        return jsonReply(200, [{ id: 1, order_id: '888', contract: 'BTC_USDT', size: 20, price: '65000.2' }]);
      }
      if (scenario === 'exact-100') {
        if (offset === 0) {
          return jsonReply(200, Array.from({ length: 100 }, (_, i) => ({
            id: i + 1, order_id: '888', contract: 'BTC_USDT', size: 1, price: '65000.2',
          })));
        }
        return jsonReply(200, []);
      }
      if (scenario === 'two-pages') {
        if (offset === 0) {
          return jsonReply(200, Array.from({ length: 100 }, (_, i) => ({
            id: i + 1, order_id: '888', contract: 'BTC_USDT', size: 1, price: '65000.1',
          })));
        }
        return jsonReply(200, Array.from({ length: 20 }, (_, i) => ({
          id: 101 + i, order_id: '888', contract: 'BTC_USDT', size: 1, price: '65000.7',
        })));
      }
      if (scenario === 'over-20-pages') {
        return jsonReply(200, Array.from({ length: 100 }, (_, i) => ({
          id: offset + i + 1, order_id: '888', contract: 'BTC_USDT', size: 1, price: '65000.2',
        })));
      }
    }
    throw new Error(`unexpected ${url}`);
  };

  const connector = createGateConnector({ credentials: () => creds(), fetchImpl, now: () => NOW });

  // 1) 404 + ORDER_NOT_FOUND -> null
  assert.equal(await connector.query(binding(), orderReq(), { signal: signal() }), null);

  // 2) 非 ORDER_NOT_FOUND 的 404 -> read-failed
  scenario = 'html-404';
  await assert.rejects(connector.query(binding(), orderReq(), { signal: signal() }), kind('read-failed'));

  // 3) 恰好 100 条满页 -> 必须多读一页 offset=100 确认结束
  scenario = 'exact-100';
  tradeOffsets.length = 0;
  const req100 = orderReq({ quantity: '0.01' });
  const r100 = parseOrderReport(await connector.query(binding(), req100, { signal: signal(), remoteId: '888' }), req100, '888');
  assert.deepEqual(tradeOffsets, [0, 100]);
  assert.equal(r100.filledQuantity, '0.01');
  assert.equal(r100.averagePrice, '65000.2');

  // 4) 2 页（100 + 20 = 120 张）精确加权均价：(100 * 65000.1 + 20 * 65000.7) / 120 = 65000.2
  scenario = 'two-pages';
  tradeOffsets.length = 0;
  const req120 = orderReq({ quantity: '0.012' });
  const r120 = parseOrderReport(await connector.query(binding(), req120, { signal: signal(), remoteId: '888' }), req120, '888');
  assert.deepEqual(tradeOffsets, [0, 100]);
  assert.equal(r120.filledQuantity, '0.012');
  assert.equal(r120.averagePrice, '65000.2');

  // 5) 超过 20 页无法确认读全 -> read-failed
  scenario = 'over-20-pages';
  await assert.rejects(
    connector.query(binding(), orderReq({ quantity: '0.21' }), { signal: signal(), remoteId: '888' }),
    kind('read-failed', /超过 20 页/),
  );

  // 6) L093：订单 size - left = 25，但成交明细仅 20 -> read-failed
  scenario = 'mismatch-l093';
  await assert.rejects(
    connector.query(binding(), orderReq(), { signal: signal(), remoteId: '888' }),
    kind('read-failed', /不一致/),
  );

  // 7) 原交易所订单号归属另一客户订单号 -> OrderOwnerConflict
  scenario = 'owner-conflict';
  await assert.rejects(
    connector.query(binding(), orderReq(), { signal: signal(), remoteId: '888' }),
    error => error instanceof OrderOwnerConflict && error.kind === 'read-failed',
  );

  // 8) IOC 未成交结束 -> expired
  scenario = 'expired-zero';
  const rExp = parseOrderReport(await connector.query(binding(), orderReq(), { signal: signal(), remoteId: '889' }), orderReq(), '889');
  assert.equal(rExp.status, 'expired');
  assert.equal(rExp.terminal, true);
  assert.equal(rExp.filledQuantity, '0');
  assert.equal(rExp.averagePrice, null);
  assert.equal(rExp.reasonCode, undefined);
  for (zeroFillReason of ['stp', 'reduce_only', 'liquidated', 'auto_deleveraged', 'position_closed', 'reduce_out', 'cancelled', '']) {
    const report = parseOrderReport(await connector.query(binding(), orderReq(), { signal: signal(), remoteId: '889' }), orderReq(), '889');
    assert.deepEqual([report.status, report.reasonCode], ['canceled', zeroFillReason ? 'non_ioc' : undefined], zeroFillReason);
  }
});

test('Gate 撤单：已结束或 404 时再查单确认终态，仍在挂按 rejected，查不到按 uncertain', async () => {
  const encoded = encodeGateClientOrderId('pa1-0123456789abcdef01234567-0');
  let delStatus = 200;
  let delBody: unknown = { id: 9001, text: encoded };
  let queryState: 'canceled' | 'open' | 'missing' = 'canceled';

  const fetchImpl: FetchLike = async (url, init) => {
    if (url === `${GATE_HOST}${GATE_FUTURES_PREFIX}/contracts`) return jsonReply(200, [btcRow()]);
    if (url === `${GATE_HOST}${GATE_FUTURES_PREFIX}/orders/9001` && init?.method === 'DELETE') {
      return jsonReply(delStatus, delBody);
    }
    if (url === `${GATE_HOST}${GATE_FUTURES_PREFIX}/orders/9001` && init?.method === 'GET') {
      if (queryState === 'missing') return jsonReply(404, { label: 'ORDER_NOT_FOUND', message: 'none' });
      return jsonReply(200, {
        id: 9001,
        contract: 'BTC_USDT',
        size: 25,
        left: queryState === 'open' ? 25 : 15,
        price: '65000.5',
        fill_price: queryState === 'open' ? '0' : '65000.4',
        tif: 'ioc',
        is_reduce_only: false,
        status: queryState === 'open' ? 'open' : 'finished',
        finish_as: queryState === 'open' ? undefined : 'cancelled',
        text: encoded,
        create_time_ms: NOW,
        finish_time_ms: NOW + 20,
      });
    }
    if (url.startsWith(`${GATE_HOST}${GATE_FUTURES_PREFIX}/my_trades?`)) {
      return jsonReply(200, queryState === 'open' ? [] : [{ id: 1, order_id: '9001', contract: 'BTC_USDT', size: 10, price: '65000.4' }]);
    }
    throw new Error(`unexpected ${init?.method} ${url}`);
  };
  const connector = createGateConnector({ credentials: () => creds(), fetchImpl, now: () => NOW });

  // 正常撤单受理 -> 查单确认部分成交后撤销
  const r1 = await connector.cancel(binding(), orderReq(), { signal: signal(), beforeSend: () => undefined, remoteId: '9001' });
  assert.equal(r1.status, 'canceled');
  assert.equal(r1.terminal, true);
  assert.equal(r1.filledQuantity, '0.001');
  assert.equal(r1.averagePrice, '65000.4');

  const changed = createGateConnector({
    credentials: creds, now: () => NOW,
    fetchImpl: (url, init) => url.endsWith('/contracts') ? Promise.resolve(jsonReply(200, [btcRow({ quanto_multiplier: '0.0005' })])) : fetchImpl(url, init),
  });
  const expectedGateSpec = { quantityStep: '0.0001', tickSize: '0.1' };
  await assert.rejects(changed.place(binding(), orderReq(), { signal: signal(), beforeSend: () => {}, expectedGateSpec }), kind('not-sent', /合约乘数/));
  const canceled = await changed.cancel(binding(), orderReq(), { signal: signal(), beforeSend: () => {}, remoteId: '9001', expectedGateSpec });
  assert.deepEqual([canceled.filledQuantity, canceled.remoteId], ['0.001', '9001']);

  // 撤单答 ORDER_FINISHED，但查单确认已终态 -> 返回终态
  delStatus = 400;
  delBody = { label: 'ORDER_FINISHED', message: 'already finished' };
  const r2 = await connector.cancel(binding(), orderReq(), { signal: signal(), beforeSend: () => undefined, remoteId: '9001' });
  assert.equal(r2.terminal, true);

  // 撤单答 404 ORDER_NOT_FOUND，但查单发现仍在挂 -> rejected
  delStatus = 404;
  delBody = { label: 'ORDER_NOT_FOUND', message: 'not found' };
  queryState = 'open';
  await assert.rejects(
    connector.cancel(binding(), orderReq(), { signal: signal(), beforeSend: () => undefined, remoteId: '9001' }),
    kind('rejected', /拒绝撤单/),
  );

  // 撤单答 404 且查单也查不到 -> uncertain
  queryState = 'missing';
  await assert.rejects(
    connector.cancel(binding(), orderReq(), { signal: signal(), beforeSend: () => undefined, remoteId: '9001' }),
    kind('uncertain', /查不到/),
  );
});

test('Gate 账户快照、全量持仓与余额：核对单向模式，还原压缩单号，持仓归类并排除 CL/BZ/XAU', async () => {
  let dualMode = false;
  const openOrderClientId = 'pa1-0123456789abcdef01234567-0r2';
  const catalog = [
    btcRow(),
    nvdaRow(),
    btcRow({ name: 'EDGE_USDT', quanto_multiplier: '1' }),
    btcRow({ name: '1000PEPE_USDT', quanto_multiplier: '10' }),
    btcRow({ name: 'CL_USDT', quanto_multiplier: '0.1' }),
    btcRow({ name: 'BZ_USDT', quanto_multiplier: '0.1' }),
    btcRow({ name: 'XAU_USDT', quanto_multiplier: '0.01' }),
  ];
  const positions = [
    { contract: 'BTC_USDT', size: 50, mode: 'single', entry_price: '64000', mark_price: '65000', unrealised_pnl: '5', leverage: '0', cross_leverage_limit: '10', liq_price: '50000', update_time: 1_775_000_000 },
    { contract: 'NVDA_USDT', size: -20, mode: 'single', entry_price: '126', mark_price: '125', unrealised_pnl: '2', leverage: '5', liq_price: '150', update_time: 1_775_000_001 },
    { contract: 'EDGE_USDT', size: 10, mode: 'single', entry_price: '0.5', mark_price: '0.6', unrealised_pnl: '1', leverage: '0', cross_leverage_limit: '5' },
    { contract: '1000PEPE_USDT', size: 3, mode: 'single', entry_price: '0.01', mark_price: '0.02', unrealised_pnl: '0.3', leverage: '0', cross_leverage_limit: '5' },
    { contract: 'CL_USDT', size: 10, mode: 'single', entry_price: '70', mark_price: '71', unrealised_pnl: '1', leverage: '0' },
    { contract: 'BZ_USDT', size: 10, mode: 'single', entry_price: '75', mark_price: '76', unrealised_pnl: '1', leverage: '0' },
    { contract: 'XAU_USDT', size: 10, mode: 'single', entry_price: '2600', mark_price: '2610', unrealised_pnl: '1', leverage: '0' },
    // 目录外/交割合约仓位：不得拖垮全量与过滤持仓读取
    { contract: 'BTC_USDT_20261225', size: 5, mode: 'single', entry_price: '66000', mark_price: '66100', unrealised_pnl: '0.5', leverage: '0' },
    { contract: 'ETH_USDT', size: 0, mode: 'single', entry_price: '0', mark_price: '3000', unrealised_pnl: '0', leverage: '0' },
  ];

  const fetchImpl: FetchLike = async url => {
    if (url === `${GATE_HOST}${GATE_FUTURES_PREFIX}/contracts`) return jsonReply(200, catalog);
    if (url === `${GATE_HOST}${GATE_FUTURES_PREFIX}/accounts`) {
      return jsonReply(200, {
        user: Number(UID),
        in_dual_mode: dualMode,
        total: '1000.5',
        unrealised_pnl: '7.25',
        available: '850.25',
        cross_margin_balance: '1007.75',
        position_margin: '120',
        order_margin: '30',
        cross_maintenance_margin: '25',
      });
    }
    if (url.startsWith(`${GATE_HOST}${GATE_FUTURES_PREFIX}/orders?contract=BTC_USDT&status=open`)) {
      return jsonReply(200, [{ id: 5001, contract: 'BTC_USDT', status: 'open', text: encodeGateClientOrderId(openOrderClientId) }]);
    }
    if (url.startsWith(`${GATE_HOST}${GATE_FUTURES_PREFIX}/price_orders?contract=BTC_USDT&status=open`)) {
      return jsonReply(200, []);
    }
    if (url === `${GATE_HOST}${GATE_FUTURES_PREFIX}/positions`) return jsonReply(200, positions);
    throw new Error(`unexpected ${url}`);
  };
  const connector = createGateConnector({ credentials: () => creds(), fetchImpl, now: () => NOW });

  const snap = await connector.account(binding(), ['BTCUSDT'], { signal: signal() });
  assert.deepEqual(snap.positionModes, { BTCUSDT: 'one-way' });
  assert.deepEqual(snap.positions, [{ symbol: 'BTCUSDT', side: 'long', quantity: '0.005' }]);
  assert.deepEqual(snap.openOrders, [{ symbol: 'BTCUSDT', clientOrderId: openOrderClientId, remoteId: '5001' }]);

  const native = await connector.nativePositions!(binding(), { signal: signal() });
  assert.deepEqual(
    native.positions.map(p => ({
      symbol: p.symbol,
      assetClass: p.assetClass,
      tradableNative: p.tradableNative,
      side: p.side,
      quantity: p.quantity,
      contracts: p.contracts,
      contractSize: p.contractSize,
      marginMode: p.marginMode,
      leverage: p.leverage,
      quoteCurrency: p.quoteCurrency,
    })),
    [
      { symbol: 'BTCUSDT', assetClass: 'crypto', tradableNative: true, side: 'long', quantity: '0.005', contracts: '50', contractSize: '0.0001', marginMode: 'cross', leverage: '10', quoteCurrency: 'USDT' },
      { symbol: 'NVDAUSDT', assetClass: 'equity', tradableNative: true, side: 'short', quantity: '2', contracts: '20', contractSize: '0.1', marginMode: 'isolated', leverage: '5', quoteCurrency: 'USDT' },
      { symbol: 'EDGEUSDT', assetClass: 'other', tradableNative: false, side: 'long', quantity: '10', contracts: '10', contractSize: '1', marginMode: 'cross', leverage: '5', quoteCurrency: 'USDT' },
      { symbol: '1000PEPEUSDT', assetClass: 'other', tradableNative: false, side: 'long', quantity: '30', contracts: '3', contractSize: '10', marginMode: 'cross', leverage: '5', quoteCurrency: 'USDT' },
    ],
  );

  const bal = await connector.accountBalance!(binding(), { signal: signal() });
  assert.equal(bal.currency, 'USDT');
  assert.equal(bal.equity, '1007.75');
  assert.equal(bal.walletBalance, '1000.5');
  assert.equal(bal.available, '850.25');
  assert.equal(bal.unrealizedPnl, '7.25');
  assert.equal(bal.initialMargin, '150');
  assert.equal(bal.maintMargin, '25');
  assert.deepEqual(bal.usdt, { equity: '1007.75', walletBalance: '1000.5', available: '850.25', unrealizedPnl: '7.25' });

  // 双向持仓时 account / accountBalance 拒绝
  dualMode = true;
  await assert.rejects(connector.account(binding(), ['BTCUSDT'], { signal: signal() }), kind('read-failed', /双向持仓/));
  await assert.rejects(connector.accountBalance!(binding(), { signal: signal() }), kind('read-failed', /双向持仓/));
});

test('Gate 凭据核对（verifyGateAccount）：经典单向与 404 放行；双向持仓、统一账户与鉴权失败拒绝；瞬时异常不泄漏密钥', async () => {
  let accountReply = () => jsonReply(200, { user: Number(UID), in_dual_mode: false });
  let unifiedReply = () => jsonReply(200, { mode: 'classic' });
  const fetchImpl: FetchLike = async url => {
    if (url === `${GATE_HOST}${GATE_FUTURES_PREFIX}/accounts`) return accountReply();
    if (url === `${GATE_HOST}/api/v4/unified/unified_mode`) return unifiedReply();
    throw new Error(`unexpected ${url}`);
  };
  const baseKey: GateCredentials = { apiKey: KEY, apiSecret: SECRET };

  // classic 放行
  const ok1 = await verifyGateAccount(baseKey, signal(), { fetchImpl, now: () => NOW });
  assert.equal(ok1.userId, UID);

  // /unified/unified_mode 返回 404 -> 视为经典账户放行
  unifiedReply = () => jsonReply(404, { label: 'USER_NOT_FOUND', message: 'not opened' });
  const ok2 = await verifyGateAccount(baseKey, signal(), { fetchImpl, now: () => NOW });
  assert.equal(ok2.userId, UID);

  // 统一账户模式（multi_currency / portfolio / single_currency）-> 明确拒绝
  for (const mode of ['multi_currency', 'portfolio', 'single_currency']) {
    unifiedReply = () => jsonReply(200, { mode });
    await assert.rejects(
      verifyGateAccount(baseKey, signal(), { fetchImpl, now: () => NOW }),
      err => err instanceof GateAccountDenied && err.message.includes(mode),
      mode,
    );
  }
  unifiedReply = () => jsonReply(200, { mode: 'classic' });

  // 双向持仓 -> 明确拒绝
  accountReply = () => jsonReply(200, { user: Number(UID), in_dual_mode: true });
  await assert.rejects(
    verifyGateAccount(baseKey, signal(), { fetchImpl, now: () => NOW }),
    err => err instanceof GateAccountDenied && /双向持仓/.test(err.message),
  );

  // 鉴权失败 -> GateAccountDenied
  accountReply = () => jsonReply(401, { label: 'INVALID_SIGNATURE', message: 'bad' });
  await assert.rejects(
    verifyGateAccount(baseKey, signal(), { fetchImpl, now: () => NOW }),
    err => err instanceof GateAccountDenied && /签名/.test(err.message) && !err.message.includes(SECRET),
  );

  // 5xx / 429 -> 暂时无法核实（非 GateAccountDenied），且不回显密钥
  accountReply = () => jsonReply(503, { label: 'INTERNAL', message: `err ${SECRET}` });
  await assert.rejects(
    verifyGateAccount(baseKey, signal(), { fetchImpl, now: () => NOW }),
    err => err instanceof Error && !(err instanceof GateAccountDenied) && /^暂时无法/.test(err.message) && !err.message.includes(SECRET),
  );

  // P0-3：无 label 的 HTML 403、未知 label 403 与 401 REQUEST_EXPIRED 均为暂时失败，非 GateAccountDenied
  for (const reply of [
    () => textReply(403, '<html>WAF 403</html>'),
    () => jsonReply(403, { label: 'UNKNOWN_WAF', message: 'blocked' }),
    () => jsonReply(401, { label: 'REQUEST_EXPIRED', message: 'expired' }),
  ]) {
    accountReply = reply;
    await assert.rejects(
      verifyGateAccount(baseKey, signal(), { fetchImpl, now: () => NOW }),
      err => err instanceof Error && !(err instanceof GateAccountDenied) && /^暂时无法/.test(err.message),
    );
  }
});

test('Gate 账户存储：reserved 互斥（apiKey 预检、afterVerify 复检、运行时停用）、L207 外部删除吊销与原子写盘', async () => {
  await withTempDir(async dir => {
    let clock = NOW;
    let verifyCalls = 0;
    let reservedKey: string | null = 'wick-used-key';
    let reservedUid: string | null = '777777';
    let seenDuringVerify: Array<{ apiKey: string; userId?: string }> = [];
    const logs: string[] = [];

    const account = createGateAccount({
      dir,
      now: () => clock,
      log: line => logs.push(line),
      reserved: candidate => {
        if (reservedKey && candidate.apiKey === reservedKey) return '该 Gate API Key 已被「CEX 接针」占用';
        if (reservedUid && candidate.userId === reservedUid) return '该 Gate 账户 UID 已被「CEX 接针」占用';
        return null;
      },
      verify: async key => {
        verifyCalls++;
        seenDuringVerify = account.activeIdentities();
        if (key.apiKey === 'same-uid-other-key') return { userId: '777777', warnings: [] };
        return { userId: UID, warnings: [] };
      },
    });

    // 1) apiKey 命中 reserved：保存前直接 409 gate_account_reserved，不调 verify
    await assert.rejects(
      account.update({ apiKey: 'wick-used-key', apiSecret: SECRET }),
      err => err instanceof ContractError && err.status === 409 && err.code === 'gate_account_reserved',
    );
    assert.equal(verifyCalls, 0);

    // 2) apiKey 不同但 verify 后 userId 命中 reserved：afterVerify 复检抛 409 gate_account_reserved，不落盘
    await assert.rejects(
      account.update({ apiKey: 'same-uid-other-key', apiSecret: SECRET }),
      err => err instanceof ContractError && err.status === 409 && err.code === 'gate_account_reserved',
    );
    assert.equal(verifyCalls, 1);
    assert.deepEqual(seenDuringVerify, [{ apiKey: 'same-uid-other-key' }]);
    assert.equal(account.credentials(), null);

    // 3) 正常保存：落盘、打码、不泄漏 Secret
    clock += 5_000;
    await account.update({ apiKey: KEY, apiSecret: SECRET });
    const view = account.view();
    assert.equal(view.configured, true);
    assert.equal(view.status, 'ready');
    assert.equal(view.apiKeyMasked, maskGate(KEY));
    assert.equal(view.userIdMasked, maskGate(UID));
    assert.equal(view.credentialVersion, 1);
    assert.equal(view.error, '');
    assert.ok(!JSON.stringify(view).includes(SECRET));
    assert.ok(!logs.join('\n').includes(SECRET));
    assert.equal(account.credentials()?.userId, UID);
    assert.deepEqual(account.activeIdentities(), [{ apiKey: KEY, userId: UID }]);

    const filePath = join(dir, GATE_ACCOUNT_FILE);
    assert.ok(readFileSync(filePath, 'utf8').includes(UID));

    // 4) 运行时出现互斥冲突：credentials() 立即返回 null，view().error 提示停用
    reservedUid = UID;
    assert.equal(account.credentials(), null);
    assert.match(account.view().error, /已停用/);
    reservedUid = '777777';
    assert.equal(account.credentials()?.userId, UID);

    // 5) L207：从磁盘删除账户文件即吊销
    unlinkSync(filePath);
    assert.equal(account.credentials(), null);
    assert.equal(account.view().configured, false);

    // 6) remove 只收空对象
    await assert.rejects(
      account.remove({ extra: 1 }),
      err => err instanceof ContractError && err.status === 400,
    );
    await account.remove({});
    account.stop();
  });
});

test('Gate 账户文件权限与符号链接守卫（POSIX 600）', posix, async () => {
  await withTempDir(async dir => {
    const account = createGateAccount({
      dir,
      now: () => NOW,
      log: () => undefined,
      verify: async () => ({ userId: UID, warnings: [] }),
    });
    await account.update({ apiKey: KEY, apiSecret: SECRET });
    const filePath = join(dir, GATE_ACCOUNT_FILE);
    assert.equal(statSync(filePath).mode & 0o777, 0o600);

    // 权限放宽至 0644 -> 立即拒绝加载
    chmodSync(filePath, 0o644);
    assert.equal(account.credentials(), null);
    assert.match(account.view().error, /600/);

    // 符号链接 -> 拒绝加载
    unlinkSync(filePath);
    const other = join(dir, 'other.json');
    writeFileSync(other, '{}', { mode: 0o600 });
    symlinkSync(other, filePath);
    assert.equal(account.credentials(), null);
    assert.match(account.view().error, /普通文件/);
    account.stop();
  });
});

test('Gate preflight：UID 不符或账户被拒抛 PreflightError', async () => {
  const fetchImpl: FetchLike = async url => {
    if (url === `${GATE_HOST}${GATE_FUTURES_PREFIX}/accounts`) {
      return jsonReply(200, { user: 111111, in_dual_mode: false });
    }
    if (url === `${GATE_HOST}/api/v4/unified/unified_mode`) {
      return jsonReply(200, { mode: 'classic' });
    }
    throw new Error(`unexpected ${url}`);
  };
  const connector = createGateConnector({ credentials: () => creds(), fetchImpl, now: () => NOW });
  await assert.rejects(
    connector.preflight!(binding(), { signal: signal() }),
    err => err instanceof PreflightError && /不一致/.test(err.message),
  );
});

test('Gate 回归（P1-2/P1-4/P1-5/P1-6）：逐仓零值不遮蔽权益/保证金、有效期 >=70s、64 位整数 ID 保真、目录强刷不回落旧乘数与 signal 竞速', async () => {
  // P1-4：GATE_REQUEST_VALIDITY_MS 须覆盖 Gate ±60s 时间窗（>=70s）
  assert.ok(GATE_REQUEST_VALIDITY_MS >= 70_000);

  // §一 P1-2：经典逐仓 cross_initial_margin/cross_maintenance_margin="0" 不遮蔽 wallet+upnl 与 position_margin+order_margin
  const isolatedUid = '9007199254740995';
  const bigOrderId = '9007199254740993';
  const bigBookId = '9007199254740999';
  let maintField = '';
  const fetchImpl: FetchLike = async url => {
    if (url === `${GATE_HOST}${GATE_FUTURES_PREFIX}/contracts`) return jsonReply(200, [btcRow()]);
    if (url.startsWith(`${GATE_HOST}${GATE_FUTURES_PREFIX}/order_book?`)) {
      return textReply(200, `{"id":${bigBookId},"current":1775000000.5,"bids":[{"p":"65000","s":5}],"asks":[{"p":"65001","s":5}]}`);
    }
    if (url === `${GATE_HOST}${GATE_FUTURES_PREFIX}/accounts`) {
      return textReply(
        200,
        `{"user":${isolatedUid},"in_dual_mode":false,"total":"1000","unrealised_pnl":"50","available":"200","cross_margin_balance":"100","cross_initial_margin":"0","cross_maintenance_margin":"0"${maintField},"position_margin":"700","order_margin":"100"}`,
      );
    }
    if (url === `${GATE_HOST}${GATE_FUTURES_PREFIX}/orders` || url === `${GATE_HOST}${GATE_FUTURES_PREFIX}/orders/${bigOrderId}`) {
      const encoded = encodeGateClientOrderId('pa1-0123456789abcdef01234567-0');
      return textReply(
        200,
        `{"id":${bigOrderId},"contract":"BTC_USDT","size":25,"left":0,"price":"65000.5","tif":"ioc","is_reduce_only":false,"status":"finished","finish_as":"filled","create_time":1775000000,"finish_time":1775000001,"text":"${encoded}"}`,
      );
    }
    if (url.startsWith(`${GATE_HOST}${GATE_FUTURES_PREFIX}/my_trades?`)) {
      return textReply(
        200,
        `[{"id":9007199254741001,"order_id":${bigOrderId},"contract":"BTC_USDT","size":25,"price":"65000.2","text":"${encodeGateClientOrderId('pa1-0123456789abcdef01234567-0')}"}]`,
      );
    }
    throw new Error(`unexpected ${url}`);
  };
  const isoBinding = { ...binding(), accountId: isolatedUid };
  const isoCreds = { ...creds(), userId: isolatedUid };
  const connector = createGateConnector({ credentials: () => isoCreds, fetchImpl, now: () => NOW });

  // P1-2: 逐仓下 equity=wallet+upnl(1050), initialMargin=max(0, 700+100)=800, maintMargin=null（不被 cross 0 遮蔽）
  const bal1 = await connector.accountBalance!(isoBinding, { signal: signal() });
  assert.deepEqual([bal1.accountId, bal1.equity, bal1.initialMargin, bal1.maintMargin], [isolatedUid, '1050', '800', null]);
  maintField = ',"maintenance_margin":"45"';
  const bal2 = await connector.accountBalance!(isoBinding, { signal: signal() });
  assert.equal(bal2.maintMargin, '45');

  // P1-5: 64 位整数 order id / order_id / user / order_book.id 全程保真
  const quote = await connector.quote('BTCUSDT', { signal: signal() });
  assert.equal(quote.bid, '65000');
  const placed = await connector.place(isoBinding, orderReq(), { signal: signal(), beforeSend: () => undefined });
  assert.equal(placed.remoteId, bigOrderId);
  const queried = await connector.query(isoBinding, orderReq(), { signal: signal(), remoteId: bigOrderId });
  assert.deepEqual([queried?.remoteId, queried?.averagePrice, queried?.status], [bigOrderId, '65000.2', 'filled']);

  // P1-6: gate-market 强刷（maxAgeMs=0）失败禁止回落旧乘数，且并发调用按自身 signal 竞速
  let clock = NOW;
  let catalogCall = 0;
  let releaseSecond!: () => void;
  const secondGate = new Promise<void>(resolve => { releaseSecond = resolve; });
  const marketFetch: FetchLike = async url => {
    if (url !== `${GATE_HOST}${GATE_FUTURES_PREFIX}/contracts`) throw new Error(`unexpected ${url}`);
    catalogCall++;
    if (catalogCall === 1) return jsonReply(200, [btcRow({ quanto_multiplier: '0.0001' })]);
    if (catalogCall === 2) return textReply(503, 'down');
    await secondGate;
    return jsonReply(200, [btcRow({ quanto_multiplier: '0.0002' })]);
  };
  const market = createGateMarket({ fetchImpl: marketFetch, now: () => clock });
  assert.equal((await market.spec('BTCUSDT', signal())).contractSize, '0.0001');
  // 强刷失败：绝不回退旧乘数 0.0001
  await assert.rejects(market.spec('BTCUSDT', signal(), 0), kind('read-failed'));
  // 并发读目录：owner 未结束时，waiter 自身 signal 取消立即返回 VenueError('read-failed')（非裸 DOMException）
  const ownerAc = new AbortController();
  const waiterAc = new AbortController();
  const pOwner = market.spec('BTCUSDT', ownerAc.signal, 0);
  const pWaiter = market.spec('BTCUSDT', waiterAc.signal, 0);
  waiterAc.abort();
  await assert.rejects(pWaiter, err => err instanceof VenueError && err.kind === 'read-failed');
  releaseSecond();
  assert.equal((await pOwner).contractSize, '0.0002');
});

test('P0-1/P1-6/P1-7/P2-15 Gate：全部写/撤拒单载荷冲突降级 uncertain，撤单归属冲突抛 OrderOwnerConflict，分页拉取 price_orders，nativePositions 显式标的缺目录报错', async () => {
  const clientId = 'pa1-0123456789abcdef01234567-0';
  const expectedText = encodeGateClientOrderId(clientId);
  let placeReply: () => Response = () => jsonReply(400, { label: 'BALANCE_NOT_ENOUGH', message: 'not enough', id: 77701 });
  let cancelReply: () => Response = () => jsonReply(400, { label: 'ORDER_FINISHED', message: 'done', id: 77702 });
  const priceOrders: Record<string, unknown>[] = [];
  let positions: Record<string, unknown>[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    if (url === `${GATE_HOST}${GATE_FUTURES_PREFIX}/contracts`) return jsonReply(200, [btcRow()]);
    if (url === `${GATE_HOST}${GATE_FUTURES_PREFIX}/accounts`) {
      return jsonReply(200, { user: Number(UID), in_dual_mode: false, total: '1000', unrealised_pnl: '0', available: '900', cross_margin_balance: '1000' });
    }
    if (init.method === 'POST' && url === `${GATE_HOST}${GATE_FUTURES_PREFIX}/orders`) return placeReply();
    if (init.method === 'DELETE' && url.includes('/orders/')) return cancelReply();
    if (url.startsWith(`${GATE_HOST}${GATE_FUTURES_PREFIX}/orders?contract=BTC_USDT&status=open`)) return jsonReply(200, []);
    if (url.startsWith(`${GATE_HOST}${GATE_FUTURES_PREFIX}/price_orders?contract=BTC_USDT&status=open`)) {
      const parsed = new URL(url);
      const offset = Number(parsed.searchParams.get('offset') ?? '0');
      const limit = Number(parsed.searchParams.get('limit') ?? '100');
      return jsonReply(200, priceOrders.slice(offset, offset + limit));
    }
    if (url === `${GATE_HOST}${GATE_FUTURES_PREFIX}/positions`) return jsonReply(200, positions);
    throw new Error(`unexpected ${init.method} ${url}`);
  };
  const connector = createGateConnector({ credentials: () => creds(), fetchImpl, now: () => NOW });

  // P0-1: 非价格拒单夹带订单字段（id / left / 异单 text）一律降级 uncertain
  for (const body of [
    { label: 'BALANCE_NOT_ENOUGH', message: 'insufficient', id: 77701 },
    { label: 'BALANCE_NOT_ENOUGH', message: 'insufficient', left: 0 },
    { label: 'BALANCE_NOT_ENOUGH', message: 'insufficient', text: 't-other-order' },
  ]) {
    placeReply = () => jsonReply(400, body);
    await assert.rejects(
      connector.place(binding(), orderReq({ clientOrderId: clientId }), { signal: signal(), beforeSend: () => undefined }),
      kind('uncertain'),
      JSON.stringify(body),
    );
  }
  // 撤单拒单夹带 id / fill_price 降级 uncertain
  cancelReply = () => jsonReply(400, { label: 'ORDER_NOT_FOUND', message: 'missing', id: 77702, fill_price: '65000' });
  await assert.rejects(
    connector.cancel(binding(), orderReq({ clientOrderId: clientId }), { signal: signal(), beforeSend: () => undefined, remoteId: '77702' }),
    kind('uncertain'),
  );

  // P1-6: 撤单回执带有其他订单的 text 必须直接抛 OrderOwnerConflict，绝不能降级 uncertain
  cancelReply = () => jsonReply(200, {
    id: 5002, contract: 'BTC_USDT', size: 25, left: 25, price: '65000.5', fill_price: '0',
    status: 'finished', finish_as: 'cancelled', tif: 'ioc', is_reduce_only: false, text: 't-foreign-order',
  });
  await assert.rejects(
    connector.cancel(binding(), orderReq({ clientOrderId: clientId }), { signal: signal(), beforeSend: () => undefined, remoteId: '5002' }),
    err => err instanceof OrderOwnerConflict && err.kind === 'uncertain',
  );
  // 对比正常回执含己方 text 不抛冲突
  assert.notEqual(expectedText, 't-foreign-order');

  // P1-7: price_orders?status=open 跨页 >100 条全部纳入 openOrders
  for (let i = 0; i < 125; i++) {
    priceOrders.push({ id: 80000 + i, initial: { contract: 'BTC_USDT' }, status: 'open' });
  }
  const snap = await connector.account(binding(), ['BTCUSDT'], { signal: signal() });
  assert.equal(snap.openOrders.length, 125);
  assert.equal(snap.openOrders[0]!.remoteId, 'price-80000');
  assert.equal(snap.openOrders[124]!.remoteId, 'price-80124');
  // price_orders 重复 ID 或异合约直接拒绝
  priceOrders.push({ id: 80000, initial: { contract: 'BTC_USDT' }, status: 'open' });
  await assert.rejects(connector.account(binding(), ['BTCUSDT'], { signal: signal() }), kind('read-failed', /重复/));
  priceOrders.length = 0;
  priceOrders.push({ id: 81000, initial: { contract: 'ETH_USDT' }, status: 'open' });
  await assert.rejects(connector.account(binding(), ['BTCUSDT'], { signal: signal() }), kind('read-failed', /合约与请求不一致/));

  // P2-15: nativePositions 指定 symbols 时，若请求标的对应持仓缺合约目录条目必须报错
  priceOrders.length = 0;
  positions = [{ contract: 'ETH_USDT', size: 10, mode: 'single', entry_price: '3000', mark_price: '3010', unrealised_pnl: '1', leverage: '0' }];
  await assert.rejects(
    connector.nativePositions!(binding(), { signal: signal(), symbols: ['ETHUSDT'] }),
    kind('read-failed', /缺少合约 ETH_USDT 的规格信息/),
  );
});

test('P0-11 Gate 小数张协议（X-Gate-Size-Decimal: 1）：BTW_USDT 盘口 0.2 张=20 BTW，持仓 0.4/-1.4 张=40/140 BTW，查单与成交明细支持小数张（L208）', async () => {
  const btwRow = btcRow({
    name: 'BTW_USDT',
    enable_decimal: true,
    quanto_multiplier: '100',
    order_price_round: '0.001',
    order_size_min: '0.1',
    order_size_max: '100000',
    mark_price: '2.412',
  });
  let posSize = '0.4';
  const encoded = encodeGateClientOrderId('pa1-0123456789abcdef01234567-0');
  const seenHeaders: Array<[string, string | null]> = [];
  const fetchImpl: FetchLike = async (url, init) => {
    const decimal = new Headers(init?.headers).get('X-Gate-Size-Decimal');
    const { pathname } = new URL(url);
    seenHeaders.push([pathname, decimal]);
    // 模拟真实 Gate APIv4：未带 X-Gate-Size-Decimal: 1 时向零截断为整数
    const trunc = (v: string): string | number => (decimal === '1' ? v : Math.trunc(Number(v)));
    if (pathname === `${GATE_FUTURES_PREFIX}/contracts`) {
      return jsonReply(200, [{ ...btwRow, order_size_min: decimal === '1' ? '0.1' : 0 }]);
    }
    if (pathname === `${GATE_FUTURES_PREFIX}/order_book`) {
      return jsonReply(200, {
        id: 1,
        update: NOW / 1000,
        bids: [{ p: '2.410', s: trunc('0.2') }],
        asks: [{ p: '2.413', s: trunc('1.4') }],
      });
    }
    if (pathname === `${GATE_FUTURES_PREFIX}/accounts`) {
      return jsonReply(200, { user: Number(UID), in_dual_mode: false });
    }
    if (pathname === `${GATE_FUTURES_PREFIX}/orders` || pathname === `${GATE_FUTURES_PREFIX}/price_orders`) {
      return jsonReply(200, []);
    }
    if (pathname === `${GATE_FUTURES_PREFIX}/positions`) {
      return jsonReply(200, [{
        contract: 'BTW_USDT',
        size: trunc(posSize),
        mode: 'single',
        entry_price: '2.400',
        mark_price: '2.412',
        unrealised_pnl: '0.48',
        leverage: '0',
        cross_leverage_limit: '5',
      }]);
    }
    if (pathname === `${GATE_FUTURES_PREFIX}/orders/9901`) {
      return jsonReply(200, {
        id: 9901,
        contract: 'BTW_USDT',
        size: trunc('-1.4'),
        left: trunc('-0.4'),
        price: '2.410',
        fill_price: '2.411',
        tif: 'ioc',
        is_reduce_only: true,
        status: 'finished',
        finish_as: 'ioc',
        text: encoded,
        finish_time_ms: NOW,
      });
    }
    if (pathname === `${GATE_FUTURES_PREFIX}/my_trades`) {
      return jsonReply(200, [
        { id: 1, order_id: '9901', contract: 'BTW_USDT', size: trunc('-0.4'), price: '2.410' },
        { id: 2, order_id: '9901', contract: 'BTW_USDT', size: trunc('-0.6'), price: '2.412' },
      ]);
    }
    throw new Error(`unexpected ${pathname}`);
  };

  const market = createGateMarket({ fetchImpl, now: () => NOW });
  const connector = createGateConnector({ credentials: () => creds(), market, fetchImpl, now: () => NOW });

  const book = await market.book('BTWUSDT', signal());
  assert.deepEqual(book.bids, [{ price: '2.41', quantity: '20' }]);
  assert.deepEqual(book.asks, [{ price: '2.413', quantity: '140' }]);

  const snap04 = await connector.account(binding(), ['BTWUSDT'], { signal: signal() });
  assert.deepEqual(snap04.positions, [{ symbol: 'BTWUSDT', side: 'long', quantity: '40' }]);

  posSize = '-1.4';
  const snap14 = await connector.account(binding(), ['BTWUSDT'], { signal: signal() });
  assert.deepEqual(snap14.positions, [{ symbol: 'BTWUSDT', side: 'short', quantity: '140' }]);

  const native14 = await connector.nativePositions!(binding(), { signal: signal(), symbols: ['BTWUSDT'] });
  assert.equal(native14.positions.length, 1);
  assert.deepEqual(
    [native14.positions[0]!.side, native14.positions[0]!.contracts, native14.positions[0]!.quantity, native14.positions[0]!.tradableNative],
    ['short', '1.4', '140', true],
  );

  const decOrder = orderReq({
    symbol: 'BTWUSDT',
    side: 'sell',
    positionSide: 'long',
    reduceOnly: true,
    quantity: '140',
    limitPrice: '2.41',
  });
  const queried = await connector.query(binding(), decOrder, { signal: signal(), remoteId: '9901' });
  assert.equal(queried?.status, 'canceled');
  assert.equal(queried?.filledQuantity, '100');
  assert.equal(queried?.averagePrice, '2.4112');

  assert.ok(seenHeaders.length >= 6);
  for (const [p, h] of seenHeaders) {
    assert.equal(h, '1', `${p} 必须携带 X-Gate-Size-Decimal: 1`);
  }
});
