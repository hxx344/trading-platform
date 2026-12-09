// Real ASTER connectors against the signature-checking stand-in: signing (cross-checked with Python eth_account),
// request budget, answer classification as in the Python client, and the Aster 接针 order calls.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AsterClient, RequestBudget, classify, parseAsterCredentials, ORDER_REJECTIONS, TRANSFER_REJECTIONS } from '../src/aster/client.ts';
import { pythonUrlencode, signAsterMessage } from '../src/aster/eip712.ts';
import { AsterOrderError, AsterTradingConnector } from '../src/aster/trading.ts';
import { VenueError } from '../src/connector.ts';
import { CREDENTIALS, FakeAster, LONG, MAIN, NOW, SHORT, json } from './aster-fake.ts';

const signal = () => new AbortController().signal;
const send = (beforeSend: () => void = () => undefined) => ({ signal: signal(), beforeSend });
const kind = (expected: string) => (error: unknown) => error instanceof VenueError && error.kind === expected;
const lookup = (accountId: string) => { const found = CREDENTIALS.get(accountId); if (!found) throw new Error('未配置'); return found; };

function setup({ limit = 600 }: { limit?: number } = {}) {
  const fake = new FakeAster();
  const clock = { now: NOW };
  let micros = BigInt(NOW) * 1000n;
  const budget = new RequestBudget({ limitPerMinute: limit, now: () => clock.now });
  const client = new AsterClient({ budget, fetchImpl: fake.fetch, microseconds: () => micros, timeoutMs: 1_000 });
  const trading = new AsterTradingConnector({ client, credentials: lookup, now: () => clock.now });
  return { fake, clock, budget, client, trading, tick: (ms: number) => { clock.now += ms; micros += BigInt(ms) * 1000n; } };
}
const limitOrder = { clientOrderId: 'wk-o-1', symbol: 'BTCUSDT', side: 'buy' as const, positionSide: 'BOTH' as const, price: '100', quantity: '0.1', reduceOnly: false };

test('ASTER 签名：与 Python eth_account 及 urlencode 逐字节一致', () => {
  // Vector produced by modules/aster/.venv-aster (eth_account encode_typed_data + sign_message) and urllib.parse.urlencode.
  const privateKey = '0x' + '11'.repeat(32);
  const message = 'toAccountAddress=0xabababababababababababababababababababab&asset=USD1&amount=12.5&kindType=FUTURE_FUTURE&fromAccountAddress=0xcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd&nonce=1762900000000123&signer=0x19e7e376e7c213b7e7e7e46cc70a5dd086daff2a';
  assert.equal(signAsterMessage(message, privateKey), '0xda6c33d1930b6f49c142321a2a7e8bd9e1e058e702f77a49b5608ad67ace899c3f7f40558be125adedd175756af44491705242ca69bc4a3e7d6bcbe2022869361b');
  assert.equal(pythonUrlencode({ a: "x y+z/é~*'()!", b: '中文' }), 'a=x+y%2Bz%2F%C3%A9~%2A%27%28%29%21&b=%E4%B8%AD%E6%96%87');

  const client = new AsterClient({ budget: new RequestBudget({ limitPerMinute: 600 }), microseconds: () => 1_762_900_000_000_123n });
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

test('ASTER 请求额度：上限就是每分钟额度，额度用完或冷却中不发送；限流应答启动冷却', async () => {
  const { fake, budget, trading, tick } = setup({ limit: 100 });
  // 20 balance reads × 5 = 100 = the whole per-minute limit: nothing is held back any more.
  for (let i = 0; i < 20; i++) await trading.accountBalance(LONG.user, { signal: signal() });
  assert.equal(budget.state().usedLastMinute, 100);
  await assert.rejects(trading.accountBalance(LONG.user, { signal: signal() }), (error: unknown) => kind('read-failed')(error) && /额度已用完（每分钟 100）/.test((error as Error).message));
  await assert.rejects(trading.positions(LONG.user, { signal: signal() }), /额度已用完/);
  await assert.rejects(trading.placeLimit(LONG.user, limitOrder, send()), kind('not-sent'));
  assert.equal(fake.count('/fapi/v3/order'), 0);
  tick(60_001);
  assert.equal(budget.state().usedLastMinute, 0);

  // HTTP 429 with Retry-After 200 s: everything waits that long, sends nothing meanwhile.
  fake.script('GET /fapi/v3/accountWithJoinMargin', () => json({ code: -1003, msg: 'Too many requests' }, 429, { 'Retry-After': '200' }));
  await assert.rejects(trading.accountBalance(LONG.user, { signal: signal() }), kind('read-failed'));
  const before = fake.calls.length;
  await assert.rejects(trading.positions(LONG.user, { signal: signal() }), (error: unknown) => /冷却中/.test((error as Error).message));
  assert.equal(fake.calls.length, before);
  tick(199_000);
  await assert.rejects(trading.accountBalance(LONG.user, { signal: signal() }), /冷却中/);
  tick(1_001);
  await trading.accountBalance(LONG.user, { signal: signal() });
  assert.throws(() => new RequestBudget({ limitPerMinute: 50 }), /100–2400/);
  assert.deepEqual(Object.keys(budget.state()).sort(), ['coolingUntil', 'ipCeiling', 'ipUsedThisMinute', 'limitPerMinute', 'reason', 'usedLastMinute']);
});

test('ASTER 应答分类：与 Python 客户端的拒绝码、未知码与网关状态一致', () => {
  const budget = new RequestBudget({ limitPerMinute: 600, now: () => NOW });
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
  // Rate limits are never a rejection, so an order that met one is checked, not taken as refused.
  const fresh = new RequestBudget({ limitPerMinute: 600, now: () => NOW });
  assert.equal(classify({ status: 400, data: { code: -1015, msg: 'Too many new orders' } }, ORDER_REJECTIONS, fresh, 'o')?.kind, 'unknown');
  assert.equal(classify({ status: 429, data: { code: -2019 } }, TRANSFER_REJECTIONS, fresh, 'o')?.kind, 'unknown');
});

test('ASTER 请求保护：无 JSON 的网关拒绝也冷却，按交易所上报的 IP 用量让出，已取消的请求不扣额度，整个每分钟额度都可用', async () => {
  const { fake, budget, trading, tick } = setup({ limit: 600 });
  // An HTML 429 from a gateway: the back-off starts although the body cannot be read.
  fake.script('GET /fapi/v3/accountWithJoinMargin', () => new Response('<html>Too Many Requests</html>', { status: 429, headers: { 'Retry-After': '240' } }));
  await assert.rejects(trading.accountBalance(LONG.user, { signal: signal() }));
  assert.equal(budget.state().coolingUntil, NOW + 240_000);
  tick(240_001);

  // The exit IP is near its limit through the workbench: every read waits, there is no reserved last part any more.
  fake.script('GET /fapi/v3/accountWithJoinMargin', () => json({ ...fake.accounts.get(LONG.user) }, 200, { 'X-MBX-USED-WEIGHT-1M': '2098' }));
  await trading.accountBalance(LONG.user, { signal: signal() });
  assert.equal(budget.state().ipUsedThisMinute, 2098);
  assert.equal(budget.state().ipCeiling, 2100);
  const sent = fake.calls.length;
  await assert.rejects(trading.accountBalance(LONG.user, { signal: signal() }), (error: unknown) => /出口 IP/.test((error as Error).message));
  await assert.rejects(trading.positions(LONG.user, { signal: signal() }), (error: unknown) => /出口 IP.*超过 2100/.test((error as Error).message));
  assert.equal(fake.calls.length, sent);
  tick(60_001);
  await trading.positions(LONG.user, { signal: signal() });

  const used = budget.state().usedLastMinute;
  const aborted = new AbortController(); aborted.abort();
  await assert.rejects(trading.accountBalance(LONG.user, { signal: aborted.signal }), kind('read-failed'));
  assert.equal(budget.state().usedLastMinute, used);

  // 12 balance reads (60) and one all-symbol open-order read (40) fill the limit of 100 exactly; the next read is refused.
  const tight = setup({ limit: 100 });
  for (let i = 0; i < 12; i++) await tight.trading.accountBalance(LONG.user, { signal: signal() });
  assert.deepEqual(await tight.trading.allOpenOrdersDetailed(LONG.user, { signal: signal() }), []);
  assert.equal(tight.budget.state().usedLastMinute, 100);
  await assert.rejects(tight.trading.positions(LONG.user, { signal: signal() }), (error: unknown) => /额度已用完/.test((error as Error).message));
});

test('ASTER 现场与应答：余额快照时间取读取之前；交易所文本脱敏', async () => {
  const { fake, trading, tick } = setup();
  fake.script('GET /fapi/v3/accountWithJoinMargin', () => { tick(3_000); return json({ ...fake.accounts.get(LONG.user) }); });
  const balance = await trading.accountBalance(LONG.user, { signal: signal() });
  assert.equal(balance.receivedAt, NOW);
  assert.equal(balance.availableBalance, '9');

  const budget = new RequestBudget({ limitPerMinute: 600, now: () => NOW });
  const failure = classify({ status: 400, data: { code: -2019, msg: `bad\u0007 user 0x${'ab'.repeat(20)} see https://x.example/a?k=1 sig ${'A'.repeat(40)}` } }, TRANSFER_REJECTIONS, budget, 't')!;
  assert.equal(failure.kind, 'rejected');
  assert.doesNotMatch(failure.message, /abab|https|AAAA|\u0007/);
});

test('ASTER 签名串行队列：同 API 钱包并发签名严格排队避免 nonce 乱序，取消排队不占额度', async () => {
  const { fake, budget, trading } = setup({ limit: 600 });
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
  const p2 = trading.allOpenOrdersDetailed(LONG.user, { signal: signal() }).then(() => { trace.push('open-end'); });
  const abortedAc = new AbortController();
  const p3 = trading.queryOrder(LONG.user, 'BTCUSDT', 'unw-missing', { signal: abortedAc.signal });
  // Different signer (MAIN) runs immediately without waiting on LONG!
  const pOther = trading.positions(MAIN.user, { signal: signal() }).then(() => { trace.push('main-end'); });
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
  // Aborted p3 never charged budget weight (p2 + p4 added 40 + 1 = 41).
  assert.equal(budget.state().usedLastMinute, usedBeforeRelease + 41);
});

test('ASTER 传输并发与两车道调度：setSignerConcurrency 允许有界并发且 nonce 递增，urgent 优先于 normal 但同样受每分钟额度约束', async () => {
  const { fake, client, budget, trading } = setup({ limit: 100 });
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

  // 2. Two-lane ordering (urgent > normal) when concurrency = 1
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

  const pHead = trading.positions(LONG.user, { signal: signal() });
  await headEntered;
  const pNorm = trading.queryOrder(LONG.user, 'BTCUSDT', 'n1', { signal: signal() });
  const pUrg = trading.cancelOrder(LONG.user, 'BTCUSDT', 'u1', { signal: signal(), beforeSend: () => undefined, urgent: true });
  // Abort a queued urgent request to confirm zero budget leak
  const acAbort = new AbortController();
  const pAborted = trading.cancelOrder(LONG.user, 'BTCUSDT', 'aborted', { signal: acAbort.signal, beforeSend: () => undefined, urgent: true });
  acAbort.abort();
  await assert.rejects(pAborted);

  releaseHead();
  await Promise.all([pHead, pNorm, pUrg]);
  assert.deepEqual(orderTrace, ['head', 'urgent', 'normal'], '出队顺序必须严格满足 urgent > normal');

  // 3. The urgent lane only jumps the local queue: once the whole per-minute limit (100) is spent it is refused too.
  while (budget.state().usedLastMinute < 100) {
    budget.take(1, 'normal');
  }
  const sentBefore = fake.calls.length;
  await assert.rejects(
    trading.cancelOrder(LONG.user, 'BTCUSDT', 'u-blocked', { signal: signal(), beforeSend: () => undefined, urgent: true }),
    (err: unknown) => err instanceof VenueError && err.kind === 'not-sent' && /额度已用完（每分钟 100）/.test(err.message),
    'urgent 车道额度耗尽时同样不发送',
  );
  assert.equal(fake.calls.length, sentBefore);

  // 4. resetSignerConcurrency restores configured default concurrency (not hardcoded 1)
  const { fake: fake2 } = setup();
  const customClient = new AsterClient({ budget: new RequestBudget({ limitPerMinute: 100, now: () => NOW }), fetchImpl: fake2.fetch, microseconds: () => BigInt(NOW) * 1000n, maxConcurrentPerSigner: 2 });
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
