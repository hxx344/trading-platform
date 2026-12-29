import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setImmediate as immediate } from 'node:timers/promises';
import { createClient, ReadFailure } from '../src/crossex/client.ts';
import { saveCredentials } from '../src/crossex/credentials.ts';
import { createAccountFeeCache, parseAccountFees, type FeeSchedule } from '../src/crossex/fees.ts';
import { digest, flat, openLedger } from '../src/crossex/ledger.ts';
import type { Quote } from '../src/crossex/market.ts';
import { crossExModule } from '../src/crossex/module.ts';
import { legacyKoruPair } from '../src/crossex/pair.ts';
import { openCrossEx } from '../src/crossex/service.ts';
import { ACCOUNT_FEE_TTL, type Account, type LegSpec, type State } from '../src/crossex/types.ts';
import type { ModuleRequest } from '../src/module-routes.ts';
import { gateAuthHeaders } from '../src/vendor/gate.mjs';

const credentials = { key: 'fictional-fees', secret: 'fixture-only' };
const pair = legacyKoruPair('BINANCE');
const gate = pair.legA.symbol, binance = pair.legB.symbol;
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (reason: Error) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}
const rows = [
  { exchange_type: 'GATE', spot_maker_fee: '0.03', future_maker_fee: '0.00004',
    future_taker_fee: '0.000215', future_rpi_maker_fee: '', special_fee_list: [
      { symbol: gate, maker_fee_rate: '0', taker_fee_rate: '', rpi_fee_rate: '-0.00003' },
      { symbol: 'GATE_SPOT_KORU_USDT', taker_fee_rate: '0.1' },
      { symbol: binance, maker_fee_rate: '0.2' },
      { symbol: 'GATE_FUTURE_BTC_USDT', taker_fee_rate: '0.1' },
    ] },
  { exchange_type: 'BINANCE', future_maker_fee: '-0.000002', future_taker_fee: '0', future_rpi_maker_fee: '0.000005' },
];
const expected = [
  { symbol: gate, role: 'maker', bps: '0', source: 'special' },
  { symbol: gate, role: 'taker', bps: '2.15', source: 'default' },
  { symbol: gate, role: 'rpi', bps: '-0.3', source: 'special' },
  { symbol: binance, role: 'maker', bps: '-0.02', source: 'default' },
  { symbol: binance, role: 'taker', bps: '0', source: 'default' },
  { symbol: binance, role: 'rpi', bps: '0.05', source: 'default' },
];

test('账户费率仅签名 GET /crossex/fee，拒绝鉴权失败，429 不写入交易读取退避', async () => {
  let status = 200, count = 0;
  const client = createClient(credentials, async (url, init) => {
    count++;
    assert.equal(String(url), 'https://api.gateio.ws/api/v4/crossex/fee');
    assert.equal(init?.method, 'GET');
    assert.equal(init?.body, undefined);
    assert.equal(init?.redirect, 'error');
    const headers = new Headers(init?.headers);
    const signed = gateAuthHeaders({ apiKey: credentials.key, apiSecret: credentials.secret },
      { method: 'GET', path: '/api/v4/crossex/fee', timestamp: headers.get('Timestamp')! });
    assert.equal(headers.get('SIGN'), signed.SIGN);
    assert.equal(headers.get('KEY'), credentials.key);
    return Response.json(rows, { status, headers: { 'retry-after': '15' } });
  }, assert.fail, '123');
  assert.deepEqual(await client.accountFees!(), parseAccountFees(rows));
  status = 403;
  await assert.rejects(client.accountFees!(), err => err instanceof ReadFailure && err.auth);
  status = 429;
  await assert.rejects(client.accountFees!(), err => err instanceof ReadFailure && err.transient);
  assert.equal(client.readBackoff!(), 0);
  assert.equal(count, 3);
});

test('费率投影按合约与角色独立选取，不把现货、其他合约、空值或冲突行当作费率', async () => {
  const fees = createAccountFeeCache(Date.now);
  const load = async () => parseAccountFees(rows);
  assert.equal(fees.view('1', 'v1', pair, load), undefined);
  await immediate();
  assert.deepEqual(fees.view('1', 'v1', pair, load)?.entries, expected);
  const malformed = async () => parseAccountFees([
    { exchange_type: 'GATE', future_maker_fee: '0.00002', future_taker_fee: ' ', future_rpi_maker_fee: '',
      special_fee_list: [{ symbol: gate, maker_fee_rate: null, taker_fee_rate: '1.001', rpi_fee_rate: 'NaN' }] },
    rows[1], rows[1],
  ]);
  assert.equal(fees.view('2', 'v1', pair, malformed), undefined, '版本相同也不能跨 UID');
  await immediate();
  assert.deepEqual(fees.view('2', 'v1', pair, malformed)?.entries,
    [{ symbol: gate, role: 'maker', bps: '0.2', source: 'default' }]);
  const duplicate = async () => parseAccountFees([{ ...rows[0], special_fee_list: [{ symbol: gate }, { symbol: gate }] }]);
  assert.equal(fees.view('2', 'v2', pair, duplicate), undefined);
  await immediate();
  assert.equal(fees.view('2', 'v2', pair, duplicate), undefined);
});

function fixture(t: TestContext, held = false) {
  const dir = mkdtempSync(join(tmpdir(), 'cx-fees-'));
  const account: Account = { uid: '123', at: Date.now(), available: '10000', equity: '10000', initialMargin: '0',
    positions: flat(), openOrders: [], risks: {}, openBlocked: null, leverage: { GATE: '5', BINANCE: '5', OKX: '5' } };
  if (held) {
    account.positions = { GATE: '2', BINANCE: '-2', OKX: '0' };
    account.positionDetails = { GATE: { qty: '2', markPrice: '10', fundingFee: '0.07' },
      BINANCE: { qty: '-2', markPrice: '10', fundingFee: '-0.02' } };
  }
  saveCredentials(dir, credentials);
  const ledger = openLedger(dir, () => {});
  ledger.update(s => {
    s.bindingVersion = randomUUID();
    s.binding = { uid: account.uid, fingerprint: digest(JSON.stringify([credentials.key, credentials.secret])) };
    s.owned = account.positions;
    if (held) s.activePair = pair;
  });
  ledger.close();
  const quote = ({ venue, symbol }: LegSpec): Quote => ({ venue, symbol, at: account.at, bids: [], asks: [],
    bid: null, ask: null, mark: null, markAt: 0, ruleAt: 0, rule: null, capacity: null, capacityAt: 0, capacityError: null,
    error: '未订阅行情', funding: null, nextFunding: null });
  const flags = { calls: 0, backoff: 0, accounts: 0, markets: 0,
    history: async () => {}, load: async (): Promise<FeeSchedule> => parseAccountFees(rows) };
  const service = openCrossEx({
    dir, now: () => account.at, assertWriter() {}, holdLocks: async () => ({ release() {} }),
    market: { read: async short => {
      flags.markets++;
      return { gate: quote(pair.legA), short: quote(legacyKoruPair(short).legB) };
    } },
    clientFactory: () => ({
      account: async () => { flags.accounts++; return structuredClone(account); },
      accountFees: async () => { flags.calls++; return flags.load(); },
      readBackoff: () => flags.backoff,
      history: async () => { await flags.history(); return { orders: [], trades: [] }; },
      place: async () => assert.fail(), lookup: async () => assert.fail(),
      proveMissing: async () => assert.fail(), setLeverage: async () => assert.fail(),
    }),
  });
  t.after(() => { service.close(); rmSync(dir, { recursive: true, force: true }); });
  const state = () => service.state('BINANCE', 'login', { history: false });
  return { account, dir, flags, service, state };
}

test('登录 state 并发预热不等待，不按组合查费率，不泄露原始响应，MCP 零外网', async t => {
  const { flags, service, state } = fixture(t);
  const route = crossExModule(service).http!.routes.find(r => r.path === '/api/crossex/state')!;
  const request = async (access: ModuleRequest['access']) => {
    const response = await route.handle({
      ...(access === 'session' ? { access, sessionId: 'login' } : { access }),
      url: new URL('http://localhost/api/crossex/state?history=0'), method: 'GET', params: [],
      signal: new AbortController().signal, guardReply() {}, readJson: async () => ({}),
    });
    assert.ok('body' in response && response.status === 200);
    return response.body as State;
  };
  assert.equal((await request('read-token')).accountFees, undefined);
  assert.deepEqual([flags.calls, flags.accounts, flags.markets], [0, 0, 0]);
  const slow = deferred<FeeSchedule>();
  flags.load = () => slow.promise;
  const result = await Promise.all([request('session'), state(), service.state('OKX', 'second', { history: false })]);
  assert.ok(result.every(s => !s.accountFees));
  assert.equal(flags.calls, 1);
  slow.resolve(parseAccountFees(rows));
  await immediate();
  const s = await request('session');
  assert.deepEqual(s.accountFees, { bindingVersion: s.bindingVersion, at: s.now, entries: expected });
  const other = await service.state('OKX', 'login', { history: false });
  assert.deepEqual(other.accountFees?.entries, expected.slice(0, 3));
  assert.equal(flags.calls, 1);
  const { accounts, markets } = flags;
  assert.equal((await request('read-token')).accountFees, undefined);
  assert.deepEqual([flags.calls, flags.accounts, flags.markets], [1, accounts, markets]);
});

test('登录状态按请求起点失效，慢费率、读取失败和交易限频都不会放大轮询', async t => {
  const { flags, state, account } = fixture(t);
  await state();
  await immediate();
  assert.deepEqual((await state()).accountFees?.entries, expected);
  const slow = deferred<FeeSchedule>();
  flags.load = () => slow.promise;
  account.at += ACCOUNT_FEE_TTL - 1;
  assert.deepEqual((await state()).accountFees?.entries, expected);
  account.at++;
  assert.equal((await state()).accountFees, undefined);
  assert.equal(flags.calls, 2);
  slow.reject(new Error('模拟限频'));
  await immediate();
  for (let i = 0; i < 10; i++) assert.equal((await state()).accountFees, undefined);
  flags.backoff = 5000;
  account.at += 60_000;
  assert.equal((await state()).accountFees, undefined);
  assert.equal(flags.calls, 2);
  flags.backoff = 0;
  flags.load = async () => parseAccountFees(rows);
  account.at += 60_000;
  await state();
  await immediate();
  assert.deepEqual((await state()).accountFees?.entries, expected);
  assert.equal(flags.calls, 3);
});

test('同 UID 换绑不继承前一代费率或接纳旧回包，磁盘凭据移除后不展示缓存', async t => {
  const { dir, flags, state, service } = fixture(t);
  const slow = deferred<FeeSchedule>();
  flags.load = () => slow.promise;
  const before = await state();
  await service.command('setup', { requestId: randomUUID(), confirm: true, bindingVersion: before.bindingVersion,
    credentials: { ...credentials, key: 'fictional-rotated' } }, 'login');
  flags.load = async () => parseAccountFees([rows[1]]);
  const after = await state();
  assert.notEqual(after.bindingVersion, before.bindingVersion);
  assert.equal(after.accountFees, undefined);
  assert.equal(flags.calls, 2);
  slow.resolve(parseAccountFees(rows));
  await immediate();
  assert.deepEqual((await state()).accountFees?.entries, expected.slice(3));
  saveCredentials(dir, null);
  assert.equal((await state()).accountFees, undefined);
  saveCredentials(dir, { ...credentials, key: 'fictional-rotated' });
  assert.equal((await state()).accountFees, undefined, '恢复文件不复活撤销前的缓存');
  assert.equal(flags.calls, 2, '仍要遵守冷却');
});

test('同一绑定下在途费率被撤销，迟到回包不能复活，冷却从失效时刻起算且不随轮询重置', async t => {
  const { account, dir, flags, state } = fixture(t);
  const slow = deferred<FeeSchedule>();
  flags.load = () => slow.promise;
  const before = await state();
  assert.equal(flags.calls, 1);
  account.at += 1000;
  saveCredentials(dir, null);
  assert.equal((await state()).accountFees, undefined);
  saveCredentials(dir, credentials);
  account.at += 2000;
  slow.resolve(parseAccountFees(rows));
  await immediate();
  flags.load = async () => parseAccountFees([rows[1]]);
  for (const delay of [0, 2000, 55999]) {
    account.at += delay;
    const s = await state();
    assert.equal(s.bindingVersion, before.bindingVersion);
    assert.equal(s.accountFees, undefined);
    assert.equal(flags.calls, 1);
  }
  account.at++;
  assert.equal((await state()).accountFees, undefined);
  await immediate();
  assert.deepEqual((await state()).accountFees?.entries, expected.slice(3));
  assert.equal(flags.calls, 2);
});

test('同毫秒读到另一份全户实仓，选中组收益使用与当前账户相同的资金费和汇率', async t => {
  const { service, flags, account, state } = fixture(t, true);
  const slow = deferred<void>();
  flags.history = () => slow.promise;
  const first = service.state('BINANCE', 'login', { history: true });
  await immediate();
  account.positionDetails!.GATE!.fundingFee = '1.02';
  account.assetPrices = { USDT: '1.01' };
  const second = await state();
  slow.resolve();
  const s = await first;
  assert.equal(s.now, second.now);
  assert.equal(s.portfolio!.pairs[0].holding?.fundingUsd, '0.05');
  assert.equal(second.portfolio!.pairs[0].holding?.fundingUsd, '1.01');
});
