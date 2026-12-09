// Real ASTER connectors against the signature-checking stand-in: signing (cross-checked with Python eth_account),
// request budget, answer classification as in the Python client, and every value passing the executor's own parsers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { AsterClient, RequestBudget, classify, parseAsterCredentials, ORDER_REJECTIONS, TRANSFER_REJECTIONS } from '../src/aster/client.ts';
import { pythonUrlencode, signAsterMessage } from '../src/aster/eip712.ts';
import { AsterTransferConnector, INCOME_PAGE_ROWS } from '../src/aster/transfer.ts';
import { AsterOrderError, AsterTradingConnector, marketRule, streamEvidence } from '../src/aster/trading.ts';
import { VenueError } from '../src/connector.ts';
import { parseSubAccountList, parseTransferBalance, parseTransferHistory, ContractError } from '../src/contracts.ts';
import { parseAdlAccount, parseAdlEvidence, parseAdlOrderReport, parseAdlRule, type AdlOrderRequest } from '../src/adl-contracts.ts';
import { parseAsterPositions } from '../src/positions.ts';
import { createExecutor } from '../src/executor.ts';
import { createHarness } from './harness.ts';
import { CREDENTIALS, FakeAster, LONG, MAIN, NOW, SHORT, json } from './aster-fake.ts';

const signal = () => new AbortController().signal;
const send = (beforeSend: () => void = () => undefined) => ({ signal: signal(), beforeSend });
const kind = (expected: string) => (error: unknown) => error instanceof VenueError && error.kind === expected;
const lookup = (accountId: string) => { const found = CREDENTIALS.get(accountId); if (!found) throw new Error('未配置'); return found; };

function setup({ limit = 600, reserve = 200 }: { limit?: number; reserve?: number } = {}) {
  const fake = new FakeAster();
  const clock = { now: NOW };
  let micros = BigInt(NOW) * 1000n;
  const budget = new RequestBudget({ limitPerMinute: limit, adlReserve: reserve, now: () => clock.now });
  const client = new AsterClient({ budget, fetchImpl: fake.fetch, microseconds: () => micros, timeoutMs: 1_000 });
  const transfers = new AsterTransferConnector({ client, credentials: lookup, knownAccounts: () => [...CREDENTIALS.keys()], now: () => clock.now });
  const trading = new AsterTradingConnector({ client, credentials: lookup, now: () => clock.now });
  return { fake, clock, budget, client, transfers, trading, tick: (ms: number) => { clock.now += ms; micros += BigInt(ms) * 1000n; } };
}

test('ASTER 签名：与 Python eth_account 及 urlencode 逐字节一致', () => {
  // Vector produced by modules/aster/.venv-aster (eth_account encode_typed_data + sign_message) and urllib.parse.urlencode.
  const privateKey = '0x' + '11'.repeat(32);
  const message = 'toAccountAddress=0xabababababababababababababababababababab&asset=USD1&amount=12.5&kindType=FUTURE_FUTURE&fromAccountAddress=0xcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd&nonce=1762900000000123&signer=0x19e7e376e7c213b7e7e7e46cc70a5dd086daff2a';
  assert.equal(signAsterMessage(message, privateKey), '0xda6c33d1930b6f49c142321a2a7e8bd9e1e058e702f77a49b5608ad67ace899c3f7f40558be125adedd175756af44491705242ca69bc4a3e7d6bcbe2022869361b');
  assert.equal(pythonUrlencode({ a: "x y+z/é~*'()!", b: '中文' }), 'a=x+y%2Bz%2F%C3%A9~%2A%27%28%29%21&b=%E4%B8%AD%E6%96%87');

  const client = new AsterClient({ budget: new RequestBudget({ limitPerMinute: 600, adlReserve: 0 }), microseconds: () => 1_762_900_000_000_123n });
  const signer = { user: '0x' + 'ef'.repeat(20), signer: '0x19e7e376e7c213b7e7e7e46cc70a5dd086daff2a', privateKey };
  const params = client.sign(signer, { params: { toAccountAddress: '0x' + 'ab'.repeat(20), asset: 'USD1', amount: '12.5', kindType: 'FUTURE_FUTURE', fromAccountAddress: '0x' + 'cd'.repeat(20) }, withUser: false });
  assert.equal(params.signature, '0xda6c33d1930b6f49c142321a2a7e8bd9e1e058e702f77a49b5608ad67ace899c3f7f40558be125adedd175756af44491705242ca69bc4a3e7d6bcbe2022869361b');
  // The nonce never repeats, even when the clock does not move.
  assert.equal(client.sign(signer, { params: {}, withUser: true }).nonce, '1762900000000124');
  assert.throws(() => client.sign(signer, { params: { nonce: '1' }, withUser: true }), kind('not-sent'));
});

test('ASTER 凭据：私钥须推出 signer，signer 不能是账户本身，字段不能多也不能少', () => {
  const ok = parseAsterCredentials({ user: LONG.user.toUpperCase().replace('0X', '0x'), signer: LONG.signer, privateKey: LONG.privateKey.slice(2) }, '多侧');
  assert.deepEqual(ok, LONG);
  assert.throws(() => parseAsterCredentials({ ...LONG, signer: SHORT.signer }, '多侧'), /私钥推导出的地址与 signer 不一致/);
  assert.throws(() => parseAsterCredentials({ ...LONG, user: LONG.signer }, '多侧'), /不能是账户地址本身/);
  assert.throws(() => parseAsterCredentials({ ...LONG, extra: 1 }, '多侧'), /只能包含/);
  assert.throws(() => parseAsterCredentials({ ...LONG, privateKey: '0x12' }, '多侧'), /privateKey 格式无效/);
});

test('ASTER 请求额度：普通请求让出 ADL 保留额，额度用完或冷却中不发送；限流应答启动冷却', async () => {
  const { fake, budget, transfers, trading, tick } = setup({ limit: 100, reserve: 40 });
  // 12 balance reads × 5 = 60 = the normal ceiling (100 − 40).
  for (let i = 0; i < 12; i++) await transfers.balance(MAIN.user, LONG.user, { signal: signal() });
  await assert.rejects(transfers.balance(MAIN.user, LONG.user, { signal: signal() }), (error: unknown) => kind('read-failed')(error) && /额度已用完/.test((error as Error).message));
  await assert.rejects(transfers.transfer(MAIN.user, { source: LONG.user, destination: SHORT.user, asset: 'USD1', amount: '5' }, send()), kind('not-sent'));
  // ADL may still use the reserve.
  fake.risk.set(LONG.user, []);
  await trading.account(LONG.user, ['BTCUSDT'], { signal: signal() });
  assert.equal(fake.count('/fapi/v3/subAccountTransfer'), 0);
  tick(60_001);
  assert.equal(budget.state().usedLastMinute, 0);

  // HTTP 429 with Retry-After 200 s: everything waits that long, sends nothing meanwhile.
  fake.script('GET /fapi/v3/accountWithJoinMargin', () => json({ code: -1003, msg: 'Too many requests' }, 429, { 'Retry-After': '200' }));
  await assert.rejects(transfers.balance(MAIN.user, LONG.user, { signal: signal() }), kind('read-failed'));
  const before = fake.calls.length;
  await assert.rejects(trading.account(LONG.user, ['BTCUSDT'], { signal: signal() }), (error: unknown) => /冷却中/.test((error as Error).message));
  assert.equal(fake.calls.length, before);
  tick(199_000);
  await assert.rejects(transfers.balance(MAIN.user, LONG.user, { signal: signal() }), /冷却中/);
  tick(1_001);
  await transfers.balance(MAIN.user, LONG.user, { signal: signal() });
  assert.throws(() => new RequestBudget({ limitPerMinute: 50, adlReserve: 0 }), /100–2400/);
});

test('ASTER 应答分类：与 Python 客户端的拒绝码、未知码与网关状态一致', () => {
  const budget = new RequestBudget({ limitPerMinute: 600, adlReserve: 0, now: () => NOW });
  const verdict = (status: number, data: unknown) => classify({ status, data }, TRANSFER_REJECTIONS, budget, 't')?.kind ?? 'ok';
  assert.equal(verdict(200, { code: 200, msg: 'success' }), 'ok');
  assert.equal(verdict(400, { code: -2019, msg: 'Margin is insufficient.' }), 'rejected');
  assert.equal(verdict(400, { code: -1007, msg: 'Timeout' }), 'unknown');
  assert.equal(verdict(400, { code: -4999, msg: 'new code' }), 'unknown');
  assert.equal(verdict(503, { code: -2019 }), 'unknown');
  assert.equal(verdict(502, '<html>'), 'unknown');
  assert.equal(verdict(400, { code: -2013, msg: 'Order does not exist.' }), 'not-found');
  assert.equal(verdict(200, { code: -1102, msg: 'bad' }), 'rejected');
  assert.equal(budget.state().coolingUntil, null);
  assert.equal(verdict(418, { code: -1003 }), 'unknown');
  assert.equal(budget.state().coolingUntil, NOW + 86_400_000);
  // Rate limits are never a rejection, so an ADL order that met one is checked, not halted on.
  const fresh = new RequestBudget({ limitPerMinute: 600, adlReserve: 0, now: () => NOW });
  assert.equal(classify({ status: 400, data: { code: -1015, msg: 'Too many new orders' } }, ORDER_REJECTIONS, fresh, 'o')?.kind, 'unknown');
  assert.equal(classify({ status: 429, data: { code: -2019 } }, TRANSFER_REJECTIONS, fresh, 'o')?.kind, 'unknown');
});

test('ASTER 请求保护：无 JSON 的网关拒绝也冷却，按交易所上报的 IP 用量让出，已取消的请求不扣额度，扫描不用 ADL 保留额', async () => {
  const { fake, budget, transfers, trading, tick } = setup({ limit: 600, reserve: 100 });
  // An HTML 429 from a gateway: the back-off starts although the body cannot be read.
  fake.script('GET /fapi/v3/accountWithJoinMargin', () => new Response('<html>Too Many Requests</html>', { status: 429, headers: { 'Retry-After': '240' } }));
  await assert.rejects(transfers.balance(MAIN.user, LONG.user, { signal: signal() }));
  assert.equal(budget.state().coolingUntil, NOW + 240_000);
  tick(240_001);

  // The exit IP is near its limit through the workbench: routine reads wait, ADL keeps the last part.
  fake.script('GET /fapi/v3/accountWithJoinMargin', call => { void call; return json({ ...fake.accounts.get(LONG.user) }, 200, { 'X-MBX-USED-WEIGHT-1M': '2098' }); });
  await transfers.balance(MAIN.user, LONG.user, { signal: signal() }).catch(() => undefined);
  await assert.rejects(transfers.balance(MAIN.user, LONG.user, { signal: signal() }), (error: unknown) => /出口 IP/.test((error as Error).message));
  fake.risk.set(LONG.user, []); fake.accounts.get(LONG.user)!.positions = [];
  await trading.account(LONG.user, ['BTCUSDT'], { signal: signal() });
  tick(60_001);

  const used = budget.state().usedLastMinute;
  const aborted = new AbortController(); aborted.abort();
  await assert.rejects(transfers.balance(MAIN.user, LONG.user, { signal: aborted.signal }), kind('read-failed'));
  assert.equal(budget.state().usedLastMinute, used);

  // 100 balance reads would pass the normal ceiling; the history scan is a routine read and is refused with them.
  const tight = setup({ limit: 100, reserve: 40 });
  for (let i = 0; i < 12; i++) await tight.transfers.balance(MAIN.user, LONG.user, { signal: signal() });
  await assert.rejects(tight.trading.adlHistory(SHORT.user, { from: NOW - 60_000, to: NOW }, 100, { signal: signal() }), (error: unknown) => /额度已用完/.test((error as Error).message));
});

test('ASTER 现场与规则：快照时间取第一次读取之前；市价数量上下限之间没有步进时规则不可用；交易所文本脱敏', async () => {
  const { fake, trading, tick } = setup();
  fake.risk.set(LONG.user, []); fake.accounts.get(LONG.user)!.positions = [];
  fake.script('GET /fapi/v3/positionRisk', () => { tick(3_000); return json([]); });
  const scene = await trading.account(LONG.user, ['BTCUSDT'], { signal: signal() }) as { receivedAt: number };
  assert.equal(scene.receivedAt, NOW);

  const lot = (filterType: string, stepSize: string, minQty: string, maxQty: string) => ({ filterType, stepSize, minQty, maxQty });
  assert.deepEqual(marketRule({ filters: [lot('LOT_SIZE', '0.2', '0.2', '100'), lot('MARKET_LOT_SIZE', '0.3', '0.3', '1.2')] }), { quantityStep: '0.6', minQuantity: '0.6', maxMarketQuantity: '1.2' });
  assert.throws(() => marketRule({ filters: [lot('LOT_SIZE', '0.2', '0.2', '100'), lot('MARKET_LOT_SIZE', '0.3', '0.3', '0.5')] }), /没有有效步进/);

  const budget = new RequestBudget({ limitPerMinute: 600, adlReserve: 0, now: () => NOW });
  const failure = classify({ status: 400, data: { code: -2019, msg: `bad\u0007 user 0x${'ab'.repeat(20)} see https://x.example/a?k=1 sig ${'A'.repeat(40)}` } }, TRANSFER_REJECTIONS, budget, 't')!;
  assert.equal(failure.kind, 'rejected');
  assert.doesNotMatch(failure.message, /abab|https|AAAA|\u0007/);
});

test('ASTER 划转：主账户 API 钱包签名、不带 user、表单正文；回执 200/success 才算已确认', async () => {
  const { fake, transfers } = setup();
  let guarded = 0;
  const ack = await transfers.transfer(MAIN.user, { source: LONG.user, destination: SHORT.user, asset: 'USD1', amount: '12.50' }, send(() => { guarded++; }));
  assert.deepEqual(ack, { confirmed: true, tranId: null });
  assert.equal(guarded, 1);
  const call = fake.calls.at(-1)!;
  assert.deepEqual(Object.keys(call.params), ['toAccountAddress', 'asset', 'amount', 'kindType', 'fromAccountAddress', 'nonce', 'signer', 'signature']);
  assert.deepEqual({ ...call.params, nonce: 0, signature: 0 }, { toAccountAddress: SHORT.user, asset: 'USD1', amount: '12.5', kindType: 'FUTURE_FUTURE', fromAccountAddress: LONG.user, nonce: 0, signer: MAIN.signer, signature: 0 });
  assert.deepEqual(fake.refused, []);

  fake.script('POST /fapi/v3/subAccountTransfer', () => json({ code: 0, msg: 'processing', tranId: 778899 }));
  assert.deepEqual(await transfers.transfer(MAIN.user, { source: LONG.user, destination: SHORT.user, asset: 'USD1', amount: '1' }, send()), { confirmed: false, tranId: '778899' });
  fake.script('POST /fapi/v3/subAccountTransfer', () => json({ code: -2019, msg: 'Margin is insufficient.' }, 400));
  await assert.rejects(transfers.transfer(MAIN.user, { source: LONG.user, destination: SHORT.user, asset: 'USD1', amount: '1' }, send()), kind('rejected'));
  fake.script('POST /fapi/v3/subAccountTransfer', () => json({ code: -1000, msg: 'unknown' }, 400));
  await assert.rejects(transfers.transfer(MAIN.user, { source: LONG.user, destination: SHORT.user, asset: 'USD1', amount: '1' }, send()), kind('uncertain'));
  fake.script('POST /fapi/v3/subAccountTransfer', () => { throw new Error('reset'); });
  await assert.rejects(transfers.transfer(MAIN.user, { source: LONG.user, destination: SHORT.user, asset: 'USD1', amount: '1' }, send()), kind('uncertain'));

  const sent = fake.count('/fapi/v3/subAccountTransfer');
  await assert.rejects(transfers.transfer(MAIN.user, { source: LONG.user, destination: SHORT.user, asset: 'USD1', amount: '1' }, send(() => { throw new Error('租约已失'); })), kind('not-sent'));
  await assert.rejects(transfers.transfer('0x' + '99'.repeat(20), { source: LONG.user, destination: SHORT.user, asset: 'USD1', amount: '1' }, send()), kind('not-sent'));
  await assert.rejects(transfers.transfer(MAIN.user, { source: LONG.user, destination: LONG.user, asset: 'USD1', amount: '1' }, send()), kind('not-sent'));
  assert.equal(fake.count('/fapi/v3/subAccountTransfer'), sent);
});

test('ASTER 子账户与余额：主账户列表核实归属与冻结，余额用子账户自己的凭据读取', async () => {
  const { fake, transfers } = setup();
  const list = parseSubAccountList(await transfers.subAccounts(MAIN.user, { signal: signal() }), MAIN.user);
  assert.deepEqual(list.subAccounts, [{ accountId: LONG.user, frozen: false }, { accountId: SHORT.user, frozen: false }]);
  assert.equal(fake.calls.at(-1)!.params.signer, MAIN.signer);

  // A row without an address is identified through the configured account's own accountId; frozen is kept.
  fake.subAccounts[2] = { parentAccount: false, accountId: '3', subAccountStatus: 'FREEZE' };
  assert.deepEqual(parseSubAccountList(await transfers.subAccounts(MAIN.user, { signal: signal() }), MAIN.user).subAccounts, [{ accountId: LONG.user, frozen: false }, { accountId: SHORT.user, frozen: true }]);
  fake.subAccounts[0] = { parentAccount: false, accountId: 1, address: MAIN.user };
  await assert.rejects(transfers.subAccounts(MAIN.user, { signal: signal() }), /未唯一标识主账户/);
  fake.subAccounts[0] = { parentAccount: true, accountId: 1, address: '0x' + '77'.repeat(20) };
  await assert.rejects(transfers.subAccounts(MAIN.user, { signal: signal() }), /主账户地址与配置不一致/);
  fake.subAccounts[0] = { parentAccount: true, accountId: 1, address: MAIN.user, walletAddress: LONG.user };
  await assert.rejects(transfers.subAccounts(MAIN.user, { signal: signal() }), /互相冲突/);

  const long = parseTransferBalance(await transfers.balance(MAIN.user, LONG.user, { signal: signal() }), LONG.user);
  assert.deepEqual([long.available, long.equity, long.maxWithdraw], ['120.5', '150', '110']);
  assert.equal(fake.calls.at(-1)!.params.signer, LONG.signer);
  assert.equal(fake.calls.at(-1)!.params.user, LONG.user);
  const short = parseTransferBalance(await transfers.balance(MAIN.user, SHORT.user, { signal: signal() }), SHORT.user);
  assert.equal(short.equity, '84.5');
  fake.accounts.set(SHORT.user, { assets: [{ asset: 'USDT', availableBalance: '1' }] });
  await assert.rejects(transfers.balance(MAIN.user, SHORT.user, { signal: signal() }), (error: unknown) => kind('read-failed')(error) && /USD1/.test((error as Error).message));
});

test('ASTER 划转流水：只留 USD1 划转、带符号金额转方向；无法分类的行使结果不完整；满页对半拆分', async () => {
  const { fake, transfers } = setup();
  fake.income.set(LONG.user, [
    { asset: 'USD1', incomeType: 'SUBUSER_ASSET_TRANSFER', income: '-12.50000000', tranId: 9_007_199_254_740_993n, time: NOW - 5_000 },
    { asset: 'USD1', incomeType: 'TRANSFER', income: '3.00000000', tranId: '42', time: NOW - 4_000 },
    { asset: 'USD1', incomeType: 'REALIZED_PNL', income: '7', tranId: 43, time: NOW - 3_000 },
    { asset: 'USDT', incomeType: 'TRANSFER', income: '7', tranId: 44, time: NOW - 2_000 },
  ]);
  const read = await transfers.history(MAIN.user, LONG.user, { from: NOW - 10_000, to: NOW }, { signal: signal() });
  const history = parseTransferHistory(read, LONG.user);
  assert.equal(history.complete, true);
  // The 64-bit tranId keeps its exact digits.
  assert.deepEqual(history.rows.map(row => [row.tranId, row.direction, row.amount, row.type]), [['9007199254740993', 'out', '12.5', 'transfer'], ['42', 'in', '3', 'transfer']]);
  assert.deepEqual(fake.calls.at(-1)!.params.limit, String(INCOME_PAGE_ROWS));

  fake.income.get(LONG.user)!.push({ asset: 'USD1', incomeType: 'TRANSFER', income: 'NaN', tranId: 45, time: NOW - 1_000 }, { incomeType: 'TRANSFER' });
  const partial = parseTransferHistory(await transfers.history(MAIN.user, LONG.user, { from: NOW - 10_000, to: NOW }, { signal: signal() }), LONG.user);
  assert.equal(partial.complete, false);
  assert.equal(partial.rows.length, 2);

  // 1500 rows over 1500 seconds: the first page is full, both halves are read and every row is found.
  fake.income.set(SHORT.user, Array.from({ length: 1500 }, (_, i) => ({ asset: 'USD1', incomeType: 'SUBUSER_ASSET_TRANSFER', income: '1', tranId: 1000 + i, time: NOW - 1_500_000 + i * 1000 })));
  const before = fake.count('/fapi/v3/income');
  const full = parseTransferHistory(await transfers.history(MAIN.user, SHORT.user, { from: NOW - 1_500_000, to: NOW }, { signal: signal() }), SHORT.user);
  assert.equal(full.complete, true);
  assert.equal(full.rows.length, 1500);
  assert.equal(fake.count('/fapi/v3/income') - before, 3);
  // Open-ended: a full page cannot be split and is reported incomplete.
  const open = parseTransferHistory(await transfers.history(MAIN.user, SHORT.user, { from: NOW - 1_500_000, to: null }, { signal: signal() }), SHORT.user);
  assert.equal(open.complete, false);
  assert.equal(fake.calls.at(-1)!.params.endTime, undefined);

  fake.script('GET /fapi/v3/income', () => json({ code: -1000, msg: 'busy' }, 500));
  await assert.rejects(transfers.history(MAIN.user, LONG.user, { from: NOW - 10_000, to: NOW }, { signal: signal() }), kind('read-failed'));
});

const order = (overrides: Partial<AdlOrderRequest> = {}): AdlOrderRequest => ({ clientOrderId: 'adl-' + 'a'.repeat(28), symbol: 'BTCUSDT', side: 'sell', positionSide: 'LONG', quantity: '0.004', reduceOnly: true, type: 'market', ...overrides });

test('ASTER 减仓单：双向持仓按 positionSide 减仓不带 reduceOnly，单向带 reduceOnly；回报过执行器校验', async () => {
  const { fake, trading } = setup();
  const report = parseAdlOrderReport(await trading.place(LONG.user, order(), send()), order(), NOW, 1_000);
  assert.deepEqual([report.status, report.orderId, report.filledQuantity, report.averagePrice], ['filled', '9000000001', '0.004', '100.5']);
  const hedge = fake.calls.at(-1)!;
  assert.equal(hedge.method, 'POST');
  assert.deepEqual({ ...hedge.params, nonce: 0, signature: 0 }, { symbol: 'BTCUSDT', side: 'SELL', positionSide: 'LONG', type: 'MARKET', quantity: '0.004', newClientOrderId: order().clientOrderId, newOrderRespType: 'RESULT', nonce: 0, user: LONG.user, signer: LONG.signer, signature: 0 });
  await trading.place(SHORT.user, order({ clientOrderId: 'adl-' + 'b'.repeat(28), side: 'buy', positionSide: 'BOTH' }), send());
  assert.equal(fake.calls.at(-1)!.params.reduceOnly, 'true');
  assert.equal(fake.calls.at(-1)!.params.positionSide, 'BOTH');

  assert.equal(await trading.query(LONG.user, 'BTCUSDT', 'adl-' + 'c'.repeat(28), { signal: signal() }), null);
  parseAdlOrderReport(await trading.query(LONG.user, 'BTCUSDT', order().clientOrderId, { signal: signal() }), order(), NOW, 1_000);
  const canceled = parseAdlOrderReport(await trading.cancel(LONG.user, 'BTCUSDT', order().clientOrderId, send()), order(), NOW, 1_000);
  assert.equal(canceled.status, 'canceled');
  assert.equal(fake.calls.at(-1)!.method, 'DELETE');
  // Unknown order on cancel is not in the Python rejection set: the outcome stays uncertain.
  await assert.rejects(trading.cancel(LONG.user, 'BTCUSDT', 'adl-' + 'd'.repeat(28), send()), kind('uncertain'));

  fake.script('POST /fapi/v3/order', () => json({ code: -2019, msg: 'Margin is insufficient.' }, 400));
  await assert.rejects(trading.place(LONG.user, order({ clientOrderId: 'adl-' + 'e'.repeat(28) }), send()), kind('rejected'));
  fake.script('POST /fapi/v3/order', () => json({ code: -1007, msg: 'Timeout waiting for response' }, 400));
  await assert.rejects(trading.place(LONG.user, order({ clientOrderId: 'adl-' + 'f'.repeat(28) }), send()), kind('uncertain'));
  fake.script('POST /fapi/v3/order', () => json({ orderId: 1, status: 'WEIRD' }));
  await assert.rejects(trading.place(LONG.user, order({ clientOrderId: 'adl-' + '0'.repeat(28) }), send()), kind('uncertain'));
  const sent = fake.count('/fapi/v3/order');
  await assert.rejects(trading.place(LONG.user, order(), send(() => { throw new Error('现场已变'); })), kind('not-sent'));
  assert.equal(fake.count('/fapi/v3/order'), sent);
  assert.deepEqual(fake.refused, []);
});

test('ASTER 减仓现场：两个持仓接口一致才给出快照，挂单按标的读取；交易规则取两个数量过滤器的交集', async () => {
  const { fake, trading } = setup();
  fake.risk.set(LONG.user, [
    { symbol: 'BTCUSDT', positionSide: 'LONG', positionAmt: '0.5', entryPrice: '98000', markPrice: '100000', unRealizedProfit: '1000', updateTime: NOW - 10 },
    { symbol: 'BTCUSDT', positionSide: 'SHORT', positionAmt: '0', entryPrice: '0.0', markPrice: '100000', unRealizedProfit: '0', updateTime: 0 },
    { symbol: 'ETHUSDT', positionSide: 'LONG', positionAmt: '3', entryPrice: '3900', markPrice: '4000', unRealizedProfit: '300', updateTime: NOW - 10 },
  ]);
  fake.accounts.get(LONG.user)!.positions = [{ symbol: 'BTCUSDT', positionSide: 'LONG', positionAmt: '0.5' }, { symbol: 'ETHUSDT', positionSide: 'LONG', positionAmt: '3' }];
  fake.openOrders.set(LONG.user, [{ symbol: 'BTCUSDT', clientOrderId: 'adl_old', orderId: 5 }]);
  const scene = parseAdlAccount(await trading.account(LONG.user, ['BTCUSDT'], { signal: signal() }), LONG.user, ['BTCUSDT'], NOW, 1_000);
  assert.equal(scene.canTrade, true);
  assert.deepEqual(scene.positions.map(row => [row.positionSide, row.quantity, row.direction]), [['LONG', '0.5', 'long'], ['SHORT', '0', null]]);
  assert.deepEqual(scene.openOrders, [{ symbol: 'BTCUSDT', clientOrderId: 'adl_old' }]);
  assert.equal(fake.calls.at(-1)!.params.symbol, 'BTCUSDT');

  fake.accounts.get(LONG.user)!.positions = [{ symbol: 'BTCUSDT', positionSide: 'LONG', positionAmt: '0.4' }];
  await assert.rejects(trading.account(LONG.user, ['BTCUSDT'], { signal: signal() }), (error: unknown) => kind('read-failed')(error) && /尚未同步/.test((error as Error).message));

  const display = parseAsterPositions(await trading.positions(LONG.user, { signal: signal() }), LONG.user, NOW, 1_000);
  assert.deepEqual(display.positions.map(row => [row.symbol, row.direction, row.quantity, row.entryPrice]), [['BTCUSDT', 'long', '0.5', '98000'], ['ETHUSDT', 'long', '3', '3900']]);

  const rule = parseAdlRule(await trading.rule('BTCUSDT', { signal: signal() }), 'BTCUSDT');
  assert.deepEqual(rule, { symbol: 'BTCUSDT', quantityStep: '0.002', minQuantity: '0.002', maxMarketQuantity: '120', tradable: true, quoteAsset: 'USDT' });
  await trading.rule('BTCUSDT', { signal: signal() });
  assert.equal(fake.count('/fapi/v3/exchangeInfo'), 1);
  fake.info = [{ ...fake.info[0], symbol: 'ETHUSDT', status: 'SETTLING' }];
  const fresh = setup();
  fresh.fake.info = fake.info;
  assert.equal(parseAdlRule(await fresh.trading.rule('ETHUSDT', { signal: signal() }), 'ETHUSDT').tradable, false);
  await assert.rejects(fresh.trading.rule('XRPUSDT', { signal: signal() }), kind('read-failed'));
});

test('ASTER ADL 证据：强平历史与推送都转成执行器的证据行', async () => {
  const { fake, trading } = setup();
  fake.forceOrders.set(SHORT.user, [
    { clientOrderId: 'adl_autoclose', symbol: 'BTCUSDT', orderId: 9_007_199_254_740_995n, positionSide: 'SHORT', side: 'BUY', origQty: '0.3', executedQty: '0.3', avgPrice: '99000', status: 'FILLED', time: NOW - 2_000, updateTime: NOW - 1_000 },
    { clientOrderId: 'adl_autoclose', symbol: 'BTCUSDT', orderId: 7, positionSide: 'SHORT', side: 'BUY', origQty: '0.1', executedQty: '0', avgPrice: '0', status: 'REJECTED', time: NOW - 3_000, updateTime: NOW - 3_000 },
  ]);
  const rows = (await trading.adlHistory(SHORT.user, { from: NOW - 60_000, to: NOW }, 100, { signal: signal() })).map(row => parseAdlEvidence(row, NOW, 1_000));
  assert.deepEqual(rows.map(row => [row.orderId, row.status, row.filledQuantity, row.averagePrice]), [['7', 'canceled', '0', null], ['9007199254740995', 'filled', '0.3', '99000']]);
  assert.deepEqual({ ...fake.calls.at(-1)!.params, nonce: 0, signature: 0 }, { autoCloseType: 'ADL', startTime: String(NOW - 60_000), endTime: String(NOW), limit: '100', nonce: 0, user: SHORT.user, signer: SHORT.signer, signature: 0 });

  const seen: unknown[] = [];
  const stop = trading.subscribe((accountId, row) => seen.push([accountId, row]));
  trading.push(LONG.user, { e: 'ORDER_TRADE_UPDATE', E: NOW, T: NOW, o: { c: 'adl_autoclose', s: 'BTCUSDT', i: 11, ps: 'LONG', S: 'SELL', q: '0.2', z: '0.1', X: 'PARTIALLY_FILLED', ap: '100100', T: NOW - 5 } });
  trading.push(LONG.user, { e: 'ORDER_TRADE_UPDATE', E: NOW, o: { c: 'my-order', s: 'BTCUSDT' } });
  trading.push(LONG.user, { e: 'ACCOUNT_UPDATE', E: NOW });
  stop();
  trading.push(LONG.user, { e: 'ORDER_TRADE_UPDATE', E: NOW, T: NOW, o: { c: 'adl_autoclose', s: 'BTCUSDT', i: 12, ps: 'LONG', S: 'SELL', q: '0.2', z: '0.2', X: 'FILLED', ap: '1', T: NOW } });
  assert.equal(seen.length, 1);
  const pushed = parseAdlEvidence((seen[0] as [string, unknown])[1], NOW, 1_000);
  assert.deepEqual([pushed.orderId, pushed.status, pushed.time, pushed.updateTime], ['11', 'partially-filled', NOW - 5, NOW]);
  // A malformed ADL push is passed on so the executor counts it as a bad row instead of losing it silently.
  assert.throws(() => parseAdlEvidence(streamEvidence({ e: 'ORDER_TRADE_UPDATE', E: NOW, o: { c: 'adl_autoclose', s: 'BTCUSDT', q: 'x' } }), NOW, 1_000), ContractError);
});

test('执行器：实盘环境接受真实 ASTER 划转、ADL 与持仓连接器，模拟环境拒绝它们', () => {
  const h = createHarness();
  try {
    const { transfers, trading } = setup();
    createExecutor({ store: h.store, connectors: [], environment: 'mainnet', transfers, adl: trading, positions: trading });
    const refused = (error: unknown) => error instanceof ContractError && error.code === 'live_transport_refused';
    assert.throws(() => createExecutor({ store: h.store, connectors: [], transfers }), refused);
    assert.throws(() => createExecutor({ store: h.store, connectors: [], adl: trading }), refused);
    assert.throws(() => createExecutor({ store: h.store, connectors: [], positions: trading }), refused);
  } finally { h.dispose(); }
});

test('ASTER 签名串行队列：同 API 钱包并发签名严格排队避免 nonce 乱序，取消排队不占额度', async () => {
  const { fake, budget, transfers, trading } = setup({ limit: 600, reserve: 0 });
  fake.risk.set(LONG.user, []);
  fake.openOrders.set(LONG.user, []);
  const trace: string[] = [];
  let releaseFirst!: () => void;
  const firstEntered = new Promise<void>(resolve => {
    fake.script('GET /fapi/v3/positionRisk', async () => {
      trace.push('pos-start');
      resolve();
      await new Promise<void>(done => { releaseFirst = done; });
      trace.push('pos-end');
      return json([]);
    });
  });

  const p1 = trading.positions(LONG.user, { signal: signal() });
  await firstEntered;
  // Same signer: p2 MUST wait until p1 settles before entering fetch!
  const p2 = trading.openOrdersFor(LONG.user, 'BTCUSDT', { signal: signal() }).then(() => { trace.push('open-end'); });
  const abortedAc = new AbortController();
  const p3 = trading.queryOrder(LONG.user, 'BTCUSDT', 'unw-missing', { signal: abortedAc.signal });
  // Different signer (MAIN) runs immediately without waiting on LONG!
  const pOther = transfers.subAccounts(MAIN.user, { signal: signal() }).then(() => { trace.push('main-end'); });
  await pOther;
  abortedAc.abort();
  await assert.rejects(p3, kind('read-failed'));
  assert.deepEqual(trace, ['pos-start', 'main-end']);
  const usedBeforeRelease = budget.state().usedLastMinute;
  // P1-1 regression: after tail p3 aborts while p1 is still in flight, p4 for the same signer MUST STILL wait behind p1!
  const p4 = trading.queryOrder(LONG.user, 'BTCUSDT', 'unw-after', { signal: signal() }).then(() => { trace.push('q4-end'); });
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(trace, ['pos-start', 'main-end']);
  releaseFirst();
  await Promise.all([p1, p2, p4]);
  assert.deepEqual(trace, ['pos-start', 'main-end', 'pos-end', 'open-end', 'q4-end']);
  assert.deepEqual(fake.refused, []);
  // Aborted p3 never charged budget weight (p2 + p4 added 1 + 1 = 2).
  assert.equal(budget.state().usedLastMinute, usedBeforeRelease + 2);
});

for (const change of ['保持启用', '停用', '停用后重新启用', '更换空侧账户后重新启用'] as const) {
  test(`ASTER 划转：主账户签名队列等待时${change}，出队时核对原开关`, async () => {
    const h = createHarness({ budgets: { callTimeoutMs: 3_000 } });
    const { fake, transfers } = setup();
    const pairId = 'queued-transfer', post = '/fapi/v3/subAccountTransfer', replacement = '0x' + 'ab'.repeat(20);
    const switchPair = (enabled: boolean) => h.ex.setTransferEnabled({ pairId, enabled, requestId: randomUUID() }, 'queue-test-session');
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    let blocker: Promise<unknown> | undefined, tick: Promise<void> | undefined;
    try {
      for (const [wallet, available] of [[LONG, '600'], [SHORT, '400']] as const) {
        h.aster.openSubAccount(MAIN.user, wallet.user, { available });
        h.asterTrading.openAccount(wallet.user);
      }
      h.ex.registerTransferPair({ id: pairId, mainAccountId: MAIN.user, long: LONG.user, short: SHORT.user });
      await switchPair(true);

      const occupied = new Promise<void>(resolve => {
        fake.script('GET /fapi/v3/getSubAccountList', async () => { resolve(); await hold; return json(fake.subAccounts); });
      });
      blocker = transfers.subAccounts(MAIN.user, { signal: signal() });
      await occupied;
      // The simulated executor plans normally, then hands the mutation to the real signing queue with a fake HTTP transport.
      const queued = new Promise<void>(resolve => {
        h.aster.transfer = (...args) => { const pending = transfers.transfer(...args); resolve(); return pending; };
      });
      tick = h.ex.tick();
      await Promise.race([queued, tick.then(() => assert.fail('划转未进入签名队列'))]);
      assert.equal(h.ex.recentTransfers(1)[0].state, 'sending');
      assert.equal(fake.count(post), 0);
      if (change === '停用' || change === '停用后重新启用') await switchPair(false);
      if (change === '更换空侧账户后重新启用') {
        h.aster.openSubAccount(MAIN.user, replacement, { available: '400' });
        h.asterTrading.openAccount(replacement);
        h.ex.registerTransferPair({ id: pairId, mainAccountId: MAIN.user, long: LONG.user, short: replacement });
      }
      if (change === '停用后重新启用' || change === '更换空侧账户后重新启用') await switchPair(true);
      release();
      await Promise.all([blocker, tick]);

      const transfer = h.ex.recentTransfers(1)[0];
      if (change === '保持启用') {
        assert.deepEqual([transfer.state, fake.count(post)], ['confirmed', 1]);
      } else {
        assert.deepEqual([transfer.state, fake.count(post)], ['not-sent', 0]);
        assert.match(transfer.note ?? '', /配对账户或开关已变更/);
        await h.ex.tick();
        assert.equal(fake.count(post), change === '停用' ? 0 : 1);
        if (change !== '停用') {
          const fresh = h.ex.recentTransfers(1)[0];
          assert.notEqual(fresh.id, transfer.id);
          assert.equal(fresh.state, 'confirmed');
          assert.equal(fake.calls.find(call => call.path === post)?.params.toAccountAddress, change === '更换空侧账户后重新启用' ? replacement : SHORT.user);
        }
      }
    } finally { release(); await Promise.allSettled([blocker, tick]); h.dispose(); }
  });
}

test('ASTER 传输并发与三车道调度：setSignerConcurrency 允许有界并发且 nonce 递增，urgent 优先于 normal 且不挪用 ADL 保留额', async () => {
  const { fake, client, budget, trading } = setup({ limit: 100, reserve: 40 });
  // 1. Bounded concurrency (3) on LONG signer while SHORT remains serialized (default 1)
  client.setSignerConcurrency(LONG.signer, 3);
  let activeLong = 0;
  let maxActiveLong = 0;
  const releases: (() => void)[] = [];
  const threeEntered = new Promise<void>(resolve => {
    const handler = async () => {
      activeLong++;
      maxActiveLong = Math.max(maxActiveLong, activeLong);
      if (activeLong === 3) resolve();
      await new Promise<void>(r => releases.push(r));
      activeLong--;
      return json({
        clientOrderId: 'wk-c-1', orderId: 101, symbol: 'BTCUSDT', side: 'BUY', positionSide: 'BOTH',
        price: '100', origQty: '1', executedQty: '0', avgPrice: '0', status: 'CANCELED', updateTime: NOW,
      });
    };
    fake.script('DELETE /fapi/v3/order', handler, handler, handler, handler);
  });
  const c1 = trading.cancelOrder(LONG.user, 'BTCUSDT', 'wk-c-1', send());
  const c2 = trading.cancelOrder(LONG.user, 'BTCUSDT', 'wk-c-2', send());
  const c3 = trading.cancelOrder(LONG.user, 'BTCUSDT', 'wk-c-3', send());
  // 4th call must wait while 3 are in flight
  let c4Started = false;
  const c4 = trading.cancelOrder(LONG.user, 'BTCUSDT', 'wk-c-4', { signal: signal(), beforeSend: () => { c4Started = true; } });
  await threeEntered;
  assert.equal(maxActiveLong, 3, 'LONG signer 并发上限设为 3 后应同时在途 3 个请求');
  assert.equal(c4Started, false, '第 4 个请求在并发槽满时必须排队等待');
  // Release all 3, then release 4th
  while (releases.length > 0) releases.shift()!();
  await Promise.all([c1, c2, c3]);
  // Wait for c4 to enter and release it
  for (let i = 0; i < 10 && releases.length === 0; i++) await new Promise(r => setTimeout(r, 5));
  while (releases.length > 0) releases.shift()!();
  await c4;
  assert.equal(c4Started, true);
  assert.deepEqual(fake.refused, [], '并发签名请求的 nonce 与 EIP-712 签名必须全部通过校验');

  // 2. Three-lane ordering (adl > urgent > normal) when concurrency = 1
  client.setSignerConcurrency(LONG.signer, 1);
  const orderTrace: string[] = [];
  let releaseHead!: () => void;
  const headEntered = new Promise<void>(resolve => {
    fake.script('GET /fapi/v3/positionRisk', async () => {
      orderTrace.push('head');
      resolve();
      await new Promise<void>(r => { releaseHead = r; });
      return json([]);
    });
  });
  fake.script('DELETE /fapi/v3/order', () => {
    orderTrace.push('urgent');
    return json({
      clientOrderId: 'u1', orderId: 201, symbol: 'BTCUSDT', side: 'BUY', positionSide: 'BOTH',
      price: '100', origQty: '1', executedQty: '0', avgPrice: '0', status: 'CANCELED', updateTime: NOW,
    });
  });
  fake.script('GET /fapi/v3/order', () => {
    orderTrace.push('normal');
    return json({ code: -2013, msg: 'Order does not exist.' }, 400);
  });
  fake.script('GET /fapi/v3/openOrders', () => {
    orderTrace.push('adl');
    return json([]);
  });

  const pHead = trading.positions(LONG.user, { signal: signal() });
  await headEntered;
  const pNorm = trading.queryOrder(LONG.user, 'BTCUSDT', 'n1', { signal: signal() });
  const pUrg = trading.cancelOrder(LONG.user, 'BTCUSDT', 'u1', { signal: signal(), beforeSend: () => undefined, urgent: true });
  const pAdl = client.signed(LONG, { method: 'GET', path: '/fapi/v3/openOrders', params: { symbol: 'BTCUSDT' }, weight: 1, priority: 'adl', withUser: true }, { signal: signal() });
  // Abort a queued urgent request to confirm zero budget leak
  const acAbort = new AbortController();
  const pAborted = trading.cancelOrder(LONG.user, 'BTCUSDT', 'aborted', { signal: acAbort.signal, beforeSend: () => undefined, urgent: true });
  acAbort.abort();
  await assert.rejects(pAborted);

  releaseHead();
  await Promise.all([pHead, pNorm, pUrg, pAdl]);
  assert.deepEqual(orderTrace, ['head', 'adl', 'urgent', 'normal'], '出队顺序必须严格满足 adl > urgent > normal');

  // 3. Urgent lane MUST NOT consume ADL reserve when normal ceiling (60) is exhausted
  while (budget.state().usedLastMinute < 60) {
    budget.take(1, 'normal');
  }
  await assert.rejects(
    trading.cancelOrder(LONG.user, 'BTCUSDT', 'u-blocked', { signal: signal(), beforeSend: () => undefined, urgent: true }),
    (err: unknown) => err instanceof VenueError && err.kind === 'not-sent' && /额度已用完/.test(err.message),
    'urgent 车道额度耗尽时不得挪用 ADL 保留额',
  );
  // ADL priority still succeeds using reserve
  fake.script('GET /fapi/v3/openOrders', () => json([]));
  await client.signed(LONG, { method: 'GET', path: '/fapi/v3/openOrders', params: { symbol: 'BTCUSDT' }, weight: 1, priority: 'adl', withUser: true }, { signal: signal() });

  // 4. resetSignerConcurrency restores configured default concurrency (not hardcoded 1)
  const { fake: fake2 } = setup();
  const customClient = new AsterClient({ budget: new RequestBudget({ limitPerMinute: 100, adlReserve: 20, now: () => NOW }), fetchImpl: fake2.fetch, microseconds: () => BigInt(NOW) * 1000n, maxConcurrentPerSigner: 2 });
  customClient.setSignerConcurrency(LONG.signer, 4);
  customClient.resetSignerConcurrency(LONG.signer);
  let customInFlight = 0;
  let customMaxInFlight = 0;
  const customGates: (() => void)[] = [];
  fake2.script(
    'GET /fapi/v3/openOrders',
    () => new Promise<Response>(r => { customInFlight++; customMaxInFlight = Math.max(customMaxInFlight, customInFlight); customGates.push(() => { customInFlight--; r(json([])); }); }),
    () => new Promise<Response>(r => { customInFlight++; customMaxInFlight = Math.max(customMaxInFlight, customInFlight); customGates.push(() => { customInFlight--; r(json([])); }); }),
    () => new Promise<Response>(r => { customInFlight++; customMaxInFlight = Math.max(customMaxInFlight, customInFlight); customGates.push(() => { customInFlight--; r(json([])); }); }),
  );
  const cp1 = customClient.signed(LONG, { method: 'GET', path: '/fapi/v3/openOrders', params: { symbol: 'BTCUSDT' }, weight: 1, priority: 'normal', withUser: true }, { signal: signal() });
  const cp2 = customClient.signed(LONG, { method: 'GET', path: '/fapi/v3/openOrders', params: { symbol: 'BTCUSDT' }, weight: 1, priority: 'normal', withUser: true }, { signal: signal() });
  const cp3 = customClient.signed(LONG, { method: 'GET', path: '/fapi/v3/openOrders', params: { symbol: 'BTCUSDT' }, weight: 1, priority: 'normal', withUser: true }, { signal: signal() });
  for (let i = 0; i < 40 && customGates.length < 2; i++) {
    await new Promise(r => setTimeout(r, 15));
  }
  await new Promise(r => setTimeout(r, 20));
  assert.equal(customMaxInFlight, 2, 'resetSignerConcurrency 应恢复为客户端默认并发上限 2，而非写死 1');
  while (customGates.length > 0) {
    customGates.shift()!();
    await new Promise(r => setTimeout(r, 5));
  }
  await Promise.all([cp1, cp2, cp3]);
});

test('ASTER v3 改单、批量下单/改单与整币全撤：按条分类、缺失与身份核验语义正确', async () => {
  const { fake, trading } = setup();
  const row = (id: string, orderId: number, price = '100.5', symbol = 'BTCUSDT') => ({
    clientOrderId: id, orderId, symbol, side: 'BUY', positionSide: 'BOTH',
    price, origQty: '0.1', executedQty: '0', avgPrice: '0', status: 'NEW', updateTime: NOW,
  });

  // 1. modifyLimit: 200 ok / -2011 missing / -2013 missing / -5022 rejected / 503 uncertain
  fake.script(
    'PUT /fapi/v3/order',
    () => json(row('wk-c-m1', 1001, '99.5')),
    () => json({ code: -2011, msg: 'Unknown order sent.' }, 400),
    () => json({ code: -2013, msg: 'Order does not exist.' }, 400),
    () => json({ code: -5022, msg: 'Due to the order could not be executed as maker, the Post Only order will be rejected.' }, 400),
    () => json({ code: -1000, msg: 'busy' }, 503),
  );
  const modOk = await trading.modifyLimit(LONG.user, { clientOrderId: 'wk-c-m1', symbol: 'BTCUSDT', side: 'buy', price: '99.5', quantity: '0.1' }, send());
  assert.ok(!('missing' in modOk) && modOk.orderId === '1001' && modOk.price === '99.5');
  assert.deepEqual(
    await trading.modifyLimit(LONG.user, { clientOrderId: 'wk-c-m2', symbol: 'BTCUSDT', side: 'buy', price: '99.5', quantity: '0.1' }, send()),
    { missing: true },
  );
  assert.deepEqual(
    await trading.modifyLimit(LONG.user, { clientOrderId: 'wk-c-m3', symbol: 'BTCUSDT', side: 'buy', price: '99.5', quantity: '0.1' }, send()),
    { missing: true },
  );
  await assert.rejects(
    trading.modifyLimit(LONG.user, { clientOrderId: 'wk-c-m4', symbol: 'BTCUSDT', side: 'buy', price: '99.5', quantity: '0.1' }, send()),
    (err: unknown) => err instanceof AsterOrderError && err.kind === 'rejected' && err.venueCode === -5022,
  );
  await assert.rejects(
    trading.modifyLimit(LONG.user, { clientOrderId: 'wk-c-m5', symbol: 'BTCUSDT', side: 'buy', price: '99.5', quantity: '0.1' }, send()),
    (err: unknown) => err instanceof AsterOrderError && err.kind === 'uncertain',
  );

  // 2. placeBatchLimit: range validation + mixed per-item outcomes + identity mismatch + length mismatch
  await assert.rejects(trading.placeBatchLimit(LONG.user, [], send()), (err: unknown) => err instanceof AsterOrderError && err.kind === 'not-sent');
  const req = (id: string) => ({
    clientOrderId: id, symbol: 'BTCUSDT', side: 'buy' as const, positionSide: 'BOTH' as const,
    price: '99.0', quantity: '0.1', timeInForce: 'GTX' as const, reduceOnly: false,
  });
  await assert.rejects(
    trading.placeBatchLimit(LONG.user, [req('1'), req('2'), req('3'), req('4'), req('5'), req('6')], send()),
    (err: unknown) => err instanceof AsterOrderError && err.kind === 'not-sent',
  );
  fake.script(
    'POST /fapi/v3/batchOrders',
    () => json([
      row('wk-b-1', 2001, '99.0'),
      { code: -5022, msg: 'Post Only rejected' },
      { code: -1007, msg: 'Timeout' },
      row('wk-wrong-id', 2004, '99.0'),
    ]),
    () => json([row('wk-b-len', 2005, '99.0')]),
  );
  const batchRes = await trading.placeBatchLimit(LONG.user, [req('wk-b-1'), req('wk-b-2'), req('wk-b-3'), req('wk-b-4')], send());
  assert.equal(batchRes.length, 4);
  assert.equal(batchRes[0]!.ok, true);
  assert.equal(batchRes[1]!.ok, false);
  assert.equal(!batchRes[1]!.ok && batchRes[1]!.error.kind, 'rejected');
  assert.equal(!batchRes[2]!.ok && batchRes[2]!.error.kind, 'uncertain');
  assert.equal(!batchRes[3]!.ok && batchRes[3]!.error.kind, 'uncertain');
  await assert.rejects(
    trading.placeBatchLimit(LONG.user, [req('wk-b-len'), req('wk-b-len2')], send()),
    (err: unknown) => err instanceof AsterOrderError && err.kind === 'uncertain',
  );

  // 3. modifyBatchLimit: mixed ok / missing (-2011) / rejected (-5022)
  fake.script('PUT /fapi/v3/batchOrders', () => json([
    row('wk-mb-1', 3001, '98.5'),
    { code: -2011, msg: 'Unknown order sent.' },
    { code: -5022, msg: 'Post Only rejected' },
  ]));
  const mbRes = await trading.modifyBatchLimit(LONG.user, [
    { clientOrderId: 'wk-mb-1', symbol: 'BTCUSDT', side: 'buy', price: '98.5', quantity: '0.1' },
    { clientOrderId: 'wk-mb-2', symbol: 'BTCUSDT', side: 'buy', price: '98.5', quantity: '0.1' },
    { clientOrderId: 'wk-mb-3', symbol: 'BTCUSDT', side: 'buy', price: '98.5', quantity: '0.1' },
  ], { ...send(), urgent: true });
  assert.equal(mbRes[0]!.ok, true);
  assert.equal(!mbRes[1]!.ok && mbRes[1]!.missing, true);
  assert.equal(!mbRes[2]!.ok && mbRes[2]!.error.kind, 'rejected');

  // 4. cancelAllOpenOrders: 200 ok + 503 uncertain
  fake.script(
    'DELETE /fapi/v3/allOpenOrders',
    () => json({ code: 200, msg: 'The operation of cancel all open order is done.' }),
    () => json({ code: -1000, msg: 'busy' }, 503),
  );
  await trading.cancelAllOpenOrders(LONG.user, 'BTCUSDT', send());
  await assert.rejects(
    trading.cancelAllOpenOrders(LONG.user, 'BTCUSDT', send()),
    (err: unknown) => err instanceof AsterOrderError && err.kind === 'uncertain',
  );
  assert.deepEqual(fake.refused, [], '全部 v3 新接口签名均须通过校验');
});
