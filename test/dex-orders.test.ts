// DEX 价差实盘的下单连接器（src/varlighter/orders.ts，docs/dexspread.md 第 13 节）：Entropy 与 Lighter 各自的成交、未成交、拒绝、
// 结果未知与查单。交易所应答全是替身，签名器也是替身，不连任何外部服务；私钥是固定的假值。
// 贯穿的要求（L039、L093、L212）：发出去了但没有确定应答的单只能是 unknown，绝不能当成没成交；「查不到」（absent）与「没查成」（unknown）要分开，
// 连接器自己不凭时间把「查不到」判成没成交，那要由 live.ts 结合账户持仓与订单过期时限决定。
import test from 'node:test';
import { getEventListeners } from 'node:events';
import { agentResponse } from './fixtures/dex-agent.ts';
import { addressOf } from '../src/aster/eip712.ts';
import assert from 'node:assert/strict';
import { ENTROPY_ENDPOINTS, LIGHTER_ENDPOINTS } from '../src/varlighter/feeds.ts';
import { signL1Action, type PackValue } from '../src/varlighter/hyperliquid.ts';
import type { LighterOrderInput, LighterSigner } from '../src/varlighter/lighter-signer.ts';
import type { MarketSpec } from '../src/varlighter/model.ts';
import { createHyperliquidAloTrader, EntropyExecStream } from '../src/varlighter/entropy-exec.ts';
import { ORDER_EXPIRY_MS, cloidOf, createEntropyTrader, createLighterTrader, scrub, type ResolveOutcome, type VenueOrder } from '../src/varlighter/orders.ts';
import { LighterPrivateStream } from '../src/varlighter/lighter-private.ts';
import type { SocketLike } from '../src/varlighter/feeds.ts';

const T0 = Date.parse('2026-11-27T15:00:00Z');
const ENTROPY_KEY = '0x' + '11'.repeat(32), LIGHTER_KEY = 'ab'.repeat(40);
const ADDRESS = '0x00000000000000000000000000000000000000ab', ACCOUNT = 987654;
const EXCHANGE = 'https://api.hyperliquid.xyz/exchange';
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
const text = (value: string, status: number) => new Response(value, { status });
const market = (venue: MarketSpec['venue'], id: number, extra: Partial<MarketSpec> = {}): MarketSpec => ({ venue, symbol: 'NVDA', name: '', id, mark: 100, index: null, fundingHourly: null, sizeDecimals: 2, priceDecimals: 3, minBase: 0.01, minQuote: 10, takerFeeBps: 0, ...extra });
const order = (spec: MarketSpec, clientId: number, extra: Partial<VenueOrder> = {}): VenueOrder => ({ market: spec, side: 'buy', qty: 0.5, limit: 100.5, reduceOnly: false, clientId, ...extra });
const signalFor = () => new AbortController().signal;
/** 备注与原因里不带私钥、地址、账户编号，也没有长的十六进制串。 */
function clean(outcome: ResolveOutcome, label: string): void {
  const said = outcome.kind === 'done' ? outcome.note : outcome.reason;
  assert.ok(said.length > 0 && said.length <= 200, `${label}：要有说明`);
  assert.ok(!/[0-9a-fA-F]{24,}/.test(said) && !said.includes(String(ACCOUNT)) && !said.toLowerCase().includes(ADDRESS.slice(2, 14)), `${label}：说明里带了标识：${said}`);
}
const unknownOnly = (outcome: ResolveOutcome, label: string) => { assert.equal(outcome.kind, 'unknown', `${label}：结果不明的单不能当成有了结论（${JSON.stringify(outcome)}）`); clean(outcome, label); };
const absentOnly = (outcome: ResolveOutcome, label: string) => { assert.equal(outcome.kind, 'absent', `${label}：读成功但没有最终结果，只能报查不到（${JSON.stringify(outcome)}）`); clean(outcome, label); };

test('报错文本清洗：地址、长十六进制与长数字都去掉，并限制长度', () => {
  assert.equal(scrub(`User or API Wallet ${ADDRESS} does not exist.`), 'User or API Wallet 0x… does not exist.');
  assert.equal(scrub(`key ${LIGHTER_KEY} account ${ACCOUNT} nonce 42`), 'key … account … nonce 42');
  assert.equal(scrub(`sig ${'AB'.repeat(12)} ok`), 'sig … ok');
  assert.equal(scrub(ENTROPY_KEY), '0x…');
  assert.equal(scrub('x'.repeat(500)).length, 160);
  // 截断发生在清洗之后：被截断处不会留下半截私钥。
  assert.ok(!/[0-9a-f]{16,}/.test(scrub('y'.repeat(150) + LIGHTER_KEY)));
});

// ---- Entropy ----
interface Call { url: string; body: any; raw: string }
function entropyHarness(start = T0) {
  const calls: Call[] = [];
  let clock = start;
  let dexes: (status?: number) => Response = () => json([null, { name: 'xyz' }, { name: ENTROPY_ENDPOINTS.dex }]);
  let exchange: () => Response | Promise<Response> = () => json({});
  let status: () => Response | Promise<Response> = () => json({ status: 'unknownOid' });
  const fetchImpl = async (url: string, init: RequestInit) => {
    const raw = String(init.body ?? ''), body = raw ? JSON.parse(raw) : null;
    const identity = agentResponse(body?.type, ADDRESS);
    if (identity) return identity;
    calls.push({ url, body, raw });
    assert.equal(init.method, 'POST');
    assert.ok(init.signal instanceof AbortSignal, '每个请求都带时限信号');
    if (url === EXCHANGE) return exchange();
    assert.equal(url, ENTROPY_ENDPOINTS.info);
    return body.type === 'perpDexs' ? dexes() : status();
  };
  const trader = createEntropyTrader({ key: { address: ADDRESS, privateKey: ENTROPY_KEY }, fetchImpl, now: () => clock });
  return {
    trader, calls, sent: () => calls.filter(call => call.url === EXCHANGE),
    set clock(value: number) { clock = value; }, get clock() { return clock; },
    set exchange(value: () => Response | Promise<Response>) { exchange = value; },
    set status(value: () => Response | Promise<Response>) { status = value; },
    set dexes(value: () => Response) { dexes = value; },
  };
}
const filled = (size: string, price: string) => json({ status: 'ok', response: { type: 'order', data: { statuses: [{ filled: { totalSz: size, avgPx: price, oid: 77 } }] } } });
const IO = market('entropy', 3, { coin: 'io:NVDA' });

test('交易回报按流的字节上限中止，已发送订单保留未知状态', async () => {
  const h = entropyHarness(), chunk = new TextEncoder().encode('测'.repeat(20_000));
  let blocks = 0, cancelled = false;
  h.exchange = () => new Response(new ReadableStream<Uint8Array>({
    pull(controller) { if (++blocks <= 10) controller.enqueue(chunk); else controller.close(); },
    cancel() { cancelled = true; },
  }));
  const outcome = await h.trader.place(order(IO, T0), signalFor);
  assert.equal(outcome.kind, 'unknown');
  assert.equal(h.sent().length, 1);
  assert.ok(cancelled && blocks < 10);
});

test('Entropy 发送时按签名地址验证 agent 的原账户和有效期，具名与默认钱包均可轮换，错误时 HTTP 和 WS 都零发送', async () => {
  const agent = addressOf(ENTROPY_KEY);
  const socket = makeMockSocket();
  const stream = new EntropyExecStream({ connect: () => socket, now: () => T0 });
  let role: unknown = { role: 'agent', data: { user: ADDRESS } };
  let named: unknown = [], primary: unknown = null, exchange = 0, clock = T0;
  let beforeSend: (() => void) | undefined;
  const trader = createEntropyTrader({ key: { address: ADDRESS, privateKey: ENTROPY_KEY }, now: () => clock, execStream: stream,
    fetchImpl: async (url, init) => {
      const req = JSON.parse(String(init.body));
      if (url === EXCHANGE) { exchange++; return filled('0.5', '100'); }
      if (req.type === 'perpDexs') return json([null, { name: 'io' }]);
      if (req.type === 'userRole') { assert.equal(req.user, agent); return json(role); }
      assert.equal(req.user, ADDRESS);
      return json(req.type === 'extraAgents' ? named : primary);
    },
  });
  const place = () => trader.place(order(IO, 821, { beforeSend }), signalFor);
  try {
    named = [{ address: agent, name: 'first', validUntil: T0 + 1 }];
    assert.equal((await place()).kind, 'done');
    named = []; primary = { user: ADDRESS, agentAddress: agent, agentValidUntil: T0 + 10 };
    assert.equal((await place()).kind, 'done');
    assert.equal(exchange, 2);
    stream.start(); socket.triggerOpen();
    for (const [r, agents, main] of [
      [{ role: 'user' }, [], null], [{ role: 'missing' }, [], null], [{ role: 'agent', data: { user: agent } }, [], null],
      [role, [{ address: agent, validUntil: T0 }], null], [role, [], { user: ADDRESS, agentAddress: agent, agentValidUntil: T0 - 1 }],
      [role, [], { user: ADDRESS, agentAddress: ADDRESS, agentValidUntil: T0 + 100 }], [role, {}, null],
    ]) {
      role = r; named = agents; primary = main;
      const res = await place();
      assert.ok(res.kind === 'done' && res.filledQty === 0 && res.note.startsWith('没有发出'));
    }
    role = { role: 'agent', data: { user: ADDRESS } }; named = [{ address: agent, validUntil: T0 + 100 }];
    beforeSend = () => { throw new Error('凭据已更换'); };
    const stopped = await place();
    assert.ok(stopped.kind === 'done' && stopped.note.includes('凭据'));
    beforeSend = () => { clock = T0 + 100; };
    const expired = await place();
    assert.ok(expired.kind === 'done' && expired.filledQty === 0 && expired.note.includes('已过期'));
    assert.equal(exchange, 2);
    assert.equal(socket.sent.length, 0);
  } finally { stream.close(); }
});

test('Entropy 下单：成交回报给出数量与均价；请求体带自编号与对得上的签名，不带私钥', async () => {
  const h = entropyHarness();
  h.exchange = () => filled('0.5', '100.2');
  const outcome = await h.trader.place(order(IO, 1_800_000_000_001), signalFor);
  assert.deepEqual(outcome, { kind: 'done', filledQty: 0.5, avgPrice: 100.2, note: '已成交', ackAt: T0, confirmAt: T0, confirmSource: 'sync' });
  assert.deepEqual(h.calls.map(call => call.url), [ENTROPY_ENDPOINTS.info, EXCHANGE]);
  assert.deepEqual(h.calls[0]!.body, { type: 'perpDexs' });
  const body = h.sent()[0]!.body;
  // 资产编号 = 100000 + 盘序号（io 在第 2 项）× 10000 + 盘内序号 3。
  assert.deepEqual(body.action, { type: 'order', orders: [{ a: 120003, b: true, p: '100.5', s: '0.5', r: false, t: { limit: { tif: 'Ioc' } }, c: cloidOf(1_800_000_000_001) }], grouping: 'na' });
  assert.match(body.action.orders[0].c, /^0x[0-9a-f]{32}$/);
  assert.deepEqual([body.nonce, body.vaultAddress], [T0, null]);
  assert.deepEqual(body.signature, signL1Action(body.action as PackValue, body.nonce, ENTROPY_KEY), '签的就是发出去的动作与 nonce');
  assert.match(body.signature.r, /^0x[0-9a-f]{64}$/);
  assert.ok(!h.calls.some(call => call.raw.includes(ENTROPY_KEY.slice(2))), '请求里没有私钥');

  // 第二笔：卖出只减仓；盘序号已缓存不再读，nonce 在同一毫秒内也递增。
  h.exchange = () => filled('0.25', '0');
  const second = await h.trader.place(order(IO, 1_800_000_000_002, { side: 'sell', qty: 0.25, limit: 99.5, reduceOnly: true }), signalFor);
  assert.deepEqual(second, { kind: 'done', filledQty: 0.25, avgPrice: null, note: '已成交', ackAt: T0, confirmAt: T0, confirmSource: 'sync' }, '没有有效均价时为 null，由上层按限价估');
  assert.equal(h.calls.filter(call => call.body?.type === 'perpDexs').length, 1);
  const next = h.sent()[1]!.body;
  assert.deepEqual([next.action.orders[0].b, next.action.orders[0].r, next.action.orders[0].s, next.nonce], [false, true, '0.25', T0 + 1]);
  // 时钟回拨时 nonce 仍然递增。
  h.clock = T0 - 5_000;
  await h.trader.place(order(IO, 1_800_000_000_003), signalFor);
  assert.equal(h.sent()[2]!.body.nonce, T0 + 2);
});

test('Entropy 下单：IOC 没有对手盘是确定的未成交，交易所拒绝是确定的 0；说明里不带地址与编号', async () => {
  const h = entropyHarness();
  h.exchange = () => json({ status: 'ok', response: { type: 'order', data: { statuses: [{ error: 'Order could not immediately match against any resting orders. asset=120003' }] } } });
  const missed = await h.trader.place(order(IO, 11), signalFor);
  assert.deepEqual([missed.kind, missed.kind === 'done' && missed.filledQty, missed.kind === 'done' && missed.avgPrice], ['done', 0, null]);
  assert.match((missed as { note: string }).note, /^未成交：Order could not immediately match/);
  assert.equal((missed as { iocMiss?: boolean }).iocMiss, true, 'IOC 没对上带 iocMiss');
  h.exchange = () => json({ status: 'ok', response: { type: 'order', data: { statuses: [{ error: 'Insufficient margin to place order. asset=120003' }] } } });
  const noMargin = await h.trader.place(order(IO, 14), signalFor);
  assert.deepEqual([noMargin.kind, noMargin.kind === 'done' && noMargin.filledQty, (noMargin as { iocMiss?: boolean }).iocMiss], ['done', 0, undefined], '单笔 error 里的拒单不带 iocMiss');
  assert.ok(!(missed as { note: string }).note.includes('120003'));
  clean(missed, 'IOC 未成交');

  h.exchange = () => json({ status: 'err', response: `User or API Wallet ${ADDRESS} does not exist.` });
  const rejected = await h.trader.place(order(IO, 12), signalFor);
  assert.deepEqual(rejected, { kind: 'done', filledQty: 0, avgPrice: null, rejected: true, note: '交易所拒绝：User or API Wallet 0x… does not exist.', ackAt: T0, confirmAt: T0, confirmSource: 'sync' });
  clean(rejected, '拒绝');
  h.exchange = () => json({ status: 'err', response: { code: 1 } });
  assert.deepEqual(await h.trader.place(order(IO, 13), signalFor), { kind: 'done', filledQty: 0, avgPrice: null, rejected: true, note: '交易所拒绝：未说明原因', ackAt: T0, confirmAt: T0, confirmSource: 'sync' });
  // 4xx（格式、限流）：交易所没有受理。
  h.exchange = () => text('Too Many Requests', 429);
  assert.deepEqual(await h.trader.place(order(IO, 14), signalFor), { kind: 'done', filledQty: 0, avgPrice: null, rejected: true, note: '交易所没有受理（HTTP 429）', ackAt: T0, confirmAt: T0, confirmSource: 'sync' });
  h.exchange = () => json({ error: 'bad' }, 422);
  assert.equal((await h.trader.place(order(IO, 15), signalFor)).kind, 'done');
  h.exchange = () => text('Bad Request', 400);
  assert.equal((await h.trader.place(order(IO, 151), signalFor)).kind, 'done');
  // 其余 4xx（中间层的 403、408、499 等）读不懂：不能当成没受理。
  for (const status of [401, 403, 404, 408, 499]) {
    h.exchange = () => text('nope', status);
    unknownOnly(await h.trader.place(order(IO, 152), signalFor), `HTTP ${status}`);
  }
  // 部分成交照实报。
  h.exchange = () => filled('0.2', '100.4');
  assert.deepEqual(await h.trader.place(order(IO, 16), signalFor), { kind: 'done', filledQty: 0.2, avgPrice: 100.4, note: '已成交', ackAt: T0, confirmAt: T0, confirmSource: 'sync' });
});

test('Entropy 下单：HTTP 5xx、超时、断网、读不懂的应答一律是结果未知，绝不当成没成交', async () => {
  const h = entropyHarness();
  const cases: [string, () => Response | Promise<Response>][] = [
    ['HTTP 500 非 JSON', () => text('Internal Server Error', 500)],
    ['HTTP 502 网关页', () => text('<html>Bad Gateway</html>', 502)],
    ['HTTP 503 空 JSON', () => json({}, 503)],
    ['HTTP 504', () => text('', 504)],
    ['超时', () => Promise.reject(new DOMException('The operation was aborted', 'AbortError'))],
    ['断网（报错里带地址与私钥样的串）', () => Promise.reject(new Error(`connect ECONNRESET ${ADDRESS} ${LIGHTER_KEY}`))],
    ['抛出的不是 Error', () => Promise.reject(`socket hang up ${ACCOUNT}`)],
    ['HTTP 200 但不是 JSON', () => text('ok', 200)],
    ['HTTP 200 空对象', () => json({})],
    ['HTTP 200 数组', () => json([])],
    ['应答过大', () => text('x'.repeat(300 * 1024), 200)],
    ['ok 但没有 statuses', () => json({ status: 'ok', response: { type: 'order', data: {} } })],
    ['ok 但 statuses 为空', () => json({ status: 'ok', response: { type: 'order', data: { statuses: [] } } })],
    ['ok 但 statuses 有两条', () => json({ status: 'ok', response: { type: 'order', data: { statuses: [{ filled: { totalSz: '0.5', avgPx: '1' } }, { filled: { totalSz: '0.5', avgPx: '1' } }] } } })],
    ['ok 但条目是字符串', () => json({ status: 'ok', response: { type: 'order', data: { statuses: ['waitingForFill'] } } })],
    ['IOC 单显示挂着', () => json({ status: 'ok', response: { type: 'order', data: { statuses: [{ resting: { oid: 77 } }] } } })],
    ['成交数量缺失', () => json({ status: 'ok', response: { type: 'order', data: { statuses: [{ filled: { avgPx: '100' } }] } } })],
    ['成交数量为负', () => json({ status: 'ok', response: { type: 'order', data: { statuses: [{ filled: { totalSz: '-1', avgPx: '100' } }] } } })],
    ['成交数量不是数字', () => json({ status: 'ok', response: { type: 'order', data: { statuses: [{ filled: { totalSz: 'abc', avgPx: '100' } }] } } })],
  ];
  let id = 100;
  for (const [label, answer] of cases) {
    h.exchange = answer;
    unknownOnly(await h.trader.place(order(IO, ++id), signalFor), label);
  }
  assert.equal(h.sent().length, cases.length, '每笔只发一次，连接器自己不重发');
  assert.equal(new Set(h.sent().map(call => call.body.action.orders[0].c)).size, cases.length);
});

test('Entropy 下单：发出之前就失败（读不到盘序号、数量或价格无效）是确定的没有发出，不占用交易所请求', async () => {
  const h = entropyHarness();
  for (const [label, dexes] of [['HTTP 500', () => json({}, 500)], ['没有 io 盘', () => json([null, { name: 'xyz' }])], ['io 在第 0 项', () => json([{ name: 'io' }])], ['不是数组', () => json({ name: 'io' })]] as [string, () => Response][]) {
    h.dexes = dexes;
    const outcome = await h.trader.place(order(IO, 21), signalFor);
    assert.deepEqual([outcome.kind, outcome.kind === 'done' && outcome.filledQty], ['done', 0], label);
    assert.match((outcome as { note: string }).note, /^没有发出：读不到 Entropy 所在盘的序号/, label);
  }
  assert.equal(h.sent().length, 0);
  // 失败不缓存：盘序号读到之后照常下单。
  h.dexes = () => json([null, { name: ENTROPY_ENDPOINTS.dex }]);
  h.exchange = () => filled('0.5', '100');
  assert.equal((await h.trader.place(order(IO, 22), signalFor)).kind, 'done');
  assert.equal(h.sent()[0]!.body.action.orders[0].a, 110003);
  for (const [label, bad] of [['数量为 0', { qty: 0 }], ['数量为负', { qty: -1 }], ['价格为 0', { limit: 0 }], ['价格不是数', { limit: NaN }], ['数量超过 8 位小数', { qty: 0.123456789 }], ['自编号为负', { clientId: -5 }]] as [string, Partial<VenueOrder>][]) {
    const outcome = await h.trader.place(order(IO, 23, bad), signalFor);
    assert.deepEqual([outcome.kind, outcome.kind === 'done' && outcome.filledQty, /^没有发出：/.test((outcome as { note: string }).note)], ['done', 0, true], label);
  }
  assert.equal(h.sent().length, 1, '无效的单没有发到交易所');
});

test('Entropy 查单：按自编号查，成交与撤销照实报；查不到报 absent（不论过了多久），还挂着与没查成一律未知', async () => {
  const h = entropyHarness();
  const target = order(IO, 1_800_000_000_009), sentAt = T0;
  const found = (state: string, original: string, remaining: string) => json({ status: 'order', order: { order: { coin: 'io:NVDA', side: 'B', limitPx: '100.5', sz: remaining, oid: 77, origSz: original, cloid: cloidOf(target.clientId) }, status: state, statusTimestamp: T0 } });
  h.status = () => found('filled', '0.5', '0.0');
  assert.deepEqual(await h.trader.resolve(target, sentAt, signalFor), { kind: 'done', filledQty: 0.5, avgPrice: null, note: '查单结果：filled', confirmAt: T0, confirmSource: 'rest' });
  assert.deepEqual(h.calls[0], { url: ENTROPY_ENDPOINTS.info, body: { type: 'orderStatus', user: ADDRESS, oid: cloidOf(target.clientId) }, raw: h.calls[0]!.raw });
  assert.equal(h.sent().length, 0, '查单不发任何订单');
  h.status = () => found('canceled', '0.5', '0.3');
  assert.deepEqual(await h.trader.resolve(target, sentAt, signalFor), { kind: 'done', filledQty: 0.2, avgPrice: null, note: '查单结果：canceled', confirmAt: T0, confirmSource: 'rest' });
  h.status = () => found('iocCancelRejected', '0.5', '0.5');
  assert.deepEqual(await h.trader.resolve(target, sentAt, signalFor), { kind: 'done', filledQty: 0, avgPrice: null, note: '查单结果：iocCancelRejected', confirmAt: T0, confirmSource: 'rest' });

  // 查不到：连接器只报 absent，过了订单过期时限也一样；判不判零成交由上层结合持仓决定。
  h.status = () => json({ status: 'unknownOid' });
  for (const at of [sentAt + 1, sentAt + ORDER_EXPIRY_MS.entropy, sentAt + 24 * 3_600_000]) {
    h.clock = at;
    assert.deepEqual(await h.trader.resolve(target, sentAt, signalFor), { kind: 'absent', reason: '交易所查无此单' });
  }
  // 还挂着、待触发：这笔单还活着、随时可能成交，保持不明，不能进入判零。
  h.status = () => found('open', '0.5', '0.5');
  unknownOnly(await h.trader.resolve(target, sentAt, signalFor), '还挂着');
  h.status = () => found('triggered', '0.5', '0.5');
  unknownOnly(await h.trader.resolve(target, sentAt, signalFor), '待触发');

  // 没查成：不论过了多久都不能当成没成交。
  h.clock = sentAt + 24 * 3_600_000;
  const failures: [string, () => Response | Promise<Response>][] = [
    ['HTTP 500', () => text('err', 500)], ['HTTP 429', () => text('slow down', 429)], ['HTTP 500 带 unknownOid', () => json({ status: 'unknownOid' }, 500)],
    ['超时', () => Promise.reject(new DOMException('aborted', 'AbortError'))], ['断网', () => Promise.reject(new Error(`ECONNREFUSED ${ADDRESS}`))],
    ['不是 JSON', () => text('<html>', 200)], ['数组', () => json([])], ['状态不认识', () => json({ status: 'weird' })], ['没有订单体', () => json({ status: 'order' })],
    ['剩余大于原始', () => found('filled', '0.5', '0.6')], ['剩余为负', () => found('filled', '0.5', '-0.1')], ['数量缺失', () => json({ status: 'order', order: { order: { cloid: 'x' }, status: 'filled' } })],
  ];
  for (const [label, answer] of failures) { h.status = answer; unknownOnly(await h.trader.resolve(target, sentAt, signalFor), label); }
  assert.equal(h.sent().length, 0);
});

// ---- Lighter ----
interface LighterCall { kind: 'nextNonce' | 'sendTx' | 'accountOrders'; url: string; body: string | null; auth: string | null; tag: string }
type Answer = () => Response | Promise<Response>;
const M7 = market('lighter', 7);
function lighterHarness(venue: 'lighter' | 'rh' = 'lighter', start = T0) {
  const rest = LIGHTER_ENDPOINTS[venue].rest;
  const calls: LighterCall[] = [], signed: LighterOrderInput[] = [], pauses: number[] = [], tokens: number[] = [];
  let clock = start, serverNonce = 40;
  let nonceAnswer: Answer = () => json({ code: 200, nonce: serverNonce });
  let sendAnswer: Answer = () => json({ code: 200, tx_hash: 'hash' });
  /** 每次查单取队首；队列空了就用 fallback。 */
  const lookups: Answer[] = [];
  let fallback: Answer = () => json({ code: 200, orders: [] });
  let signerFault: (() => never) | null = null, signerLoad: Error | null = null;
  const fetchImpl = async (url: string, init: RequestInit) => {
    assert.ok(url.startsWith(rest + '/'), `请求发到了别的地址：${url}`);
    assert.ok(init.signal instanceof AbortSignal);
    const kind = url.slice(rest.length + 1).split('?')[0] as LighterCall['kind'];
    const body = typeof init.body === 'string' ? init.body : null, headers = (init.headers ?? {}) as Record<string, string>;
    const tag = kind === 'sendTx' ? String(JSON.parse(new URLSearchParams(body!).get('tx_info')!).client) : kind === 'accountOrders' ? new URL(url).searchParams.get('client_order_indexes')! : '';
    calls.push({ kind, url, body, auth: headers.authorization ?? null, tag });
    await new Promise(resolve => setImmediate(resolve));
    if (kind === 'nextNonce') return nonceAnswer();
    if (kind === 'sendTx') { assert.equal(init.method, 'POST'); return sendAnswer(); }
    return (lookups.shift() ?? fallback)();
  };
  const signer: LighterSigner = {
    signCreateOrder(input) { signerFault?.(); signed.push(input); return { txType: 14, txInfo: JSON.stringify({ client: input.clientOrderIndex, nonce: input.nonce }), txHash: `hash-${input.nonce}` }; },
    signCancelOrder(input) { return { txType: 15, txInfo: JSON.stringify({ client: input.orderIndex, nonce: input.nonce }), txHash: 'cancel' }; },
    createAuthToken(deadline) { tokens.push(deadline); return `auth-token-${tokens.length}`; },
  };
  const trader = createLighterTrader({ venue, key: { accountIndex: ACCOUNT, apiKeyIndex: 5, privateKey: LIGHTER_KEY }, fetchImpl, now: () => clock,
    signer: async () => { if (signerLoad) throw signerLoad; return signer; }, pause: async ms => { pauses.push(ms); } });
  return {
    trader, calls, signed, pauses, tokens, lookups, rest,
    kinds: () => calls.map(call => call.kind), count: (kind: LighterCall['kind']) => calls.filter(call => call.kind === kind).length,
    set clock(value: number) { clock = value; }, get clock() { return clock; },
    set serverNonce(value: number) { serverNonce = value; },
    set nonceAnswer(value: Answer) { nonceAnswer = value; }, set sendAnswer(value: Answer) { sendAnswer = value; }, set fallback(value: Answer) { fallback = value; },
    set signerFault(value: (() => never) | null) { signerFault = value; }, set signerLoad(value: Error | null) { signerLoad = value; },
  };
}
const lighterOrder = (clientId: number, state: string, base: string, quote: string, extra: Record<string, unknown> = {}) => ({ order_index: 5, client_order_index: clientId, market_index: 7, status: state, filled_base_amount: base, filled_quote_amount: quote, ...extra });
const orders = (...items: unknown[]): Answer => () => json({ code: 200, orders: items });

for (const venue of ['lighter', 'rh'] as const) {
  test(`DEX Maker 待核下界：${venue} 撤单前后核单的 0.3 和截断页 0.4 都在下次请求前传递`, async () => {
    const h = lighterHarness(venue);
    const observed: number[] = [];
    const target = order(market(venue, 7), 6170, {
      verifyIdentity: true, onUnconfirmed: out => { if (out.observedFilledQty) observed.push(out.observedFilledQty); },
    });
    const spec = { initial_base_amount: '0.5', owner_account_index: ACCOUNT, is_ask: false };
    let beforeSend: number | undefined;
    h.sendAnswer = () => { beforeSend = observed[0]; return json({ code: 200, tx_hash: 'hash' }); };
    h.lookups.push(orders(lighterOrder(6170, 'open', '0.3', '30', spec)),
      () => json({ code: 200, orders: [lighterOrder(6170, 'canceled', '0.4', '40', spec)], next_cursor: 'tail' }));
    assert.equal((await h.trader.cancelByCloid!(target, signalFor)).kind, 'unknown');
    assert.deepEqual([beforeSend, observed], [0.3, [0.3, 0.4]]);
  });
  for (const source of ['query', 'place', 'resting'] as const) {
    test(`DEX Maker 待核下界：${venue} ${source} 保留同号部分成交`, async () => {
      const h = lighterHarness(venue);
      const target = order(market(venue, 7), 6169, { verifyIdentity: true });
      const row = lighterOrder(6169, 'open', '0.4', '40', { initial_base_amount: '0.5', owner_account_index: ACCOUNT, is_ask: false });
      h.fallback = () => json({ code: 200, orders: [row], ...(source === 'resting' ? {} : { next_cursor: 'tail' }) });
      const outcome = source === 'query'
        ? await h.trader.queryOrderStatus!(target, signalFor)
        : await h.trader.placeAlo!(target, signalFor);
      assert.equal(outcome.kind, source === 'resting' ? 'resting' : 'unknown');
      assert.ok(outcome.kind === 'unknown' || outcome.kind === 'resting');
      assert.equal(outcome.observedFilledQty, 0.4);
      if (outcome.kind === 'unknown') assert.equal(outcome.conflict, true);
    });
  }
  for (const issue of ['活动单截断', '已成单截断', '终态缺数量', '后续坏行'] as const) {
    test(`DEX 查单反证跨轮保护：${venue} ${issue} 后空页不能判空`, async () => {
      const h = lighterHarness(venue);
      const target = order(market(venue, 7), 6109, { verifyIdentity: true });
      const row = lighterOrder(6109, issue === '已成单截断' ? 'filled' : issue === '终态缺数量' ? 'canceled' : 'open',
        issue === '已成单截断' ? '0.5' : '0.4', '40', { initial_base_amount: '0.5', owner_account_index: ACCOUNT, is_ask: false });
      h.lookups.push(() => json({ code: 200,
        orders: issue === '后续坏行' ? [row, null] : [issue === '终态缺数量' ? { ...row, filled_base_amount: undefined } : row],
        ...(issue.endsWith('截断') ? { next_cursor: 'tail' } : {}),
      }), orders());
      const result = await h.trader.resolve(target, T0, signalFor);
      assert.equal(result.kind, 'unknown');
      assert.equal(result.conflict, true);
      if (issue !== '终态缺数量') assert.equal(result.observedFilledQty, issue === '已成单截断' ? 0.5 : 0.4);
      assert.equal(h.count('sendTx'), 0);
    });
  }

  for (const operation of ['place', 'resolve'] as const) {
    test(`DEX 累计下界：${venue} ${operation} 同轮活动单部分成交后终态数量回退`, async () => {
      const h = lighterHarness(venue);
      const observations: number[] = [];
      const target = order(market(venue, 7), 6110, { verifyIdentity: true,
        onUnconfirmed: out => { if (out.observedFilledQty) observations.push(out.observedFilledQty); },
      });
      const spec = { initial_base_amount: '0.5', is_ask: false, owner_account_index: ACCOUNT };
      let beforeSecond: number | undefined;
      h.lookups.push(orders(lighterOrder(6110, 'open', '0.4', '40', spec)), () => {
        beforeSecond = observations[0];
        return json({ code: 200, orders: [lighterOrder(6110, 'canceled', '0', '0', spec)] });
      });
      const res = operation === 'place' ? await h.trader.place(target, signalFor) : await h.trader.resolve(target, T0, signalFor);
      assert.equal(res.kind, 'unknown');
      assert.equal(beforeSecond, 0.4, '下一次请求前必须能保存原单已见下界');
      assert.equal(res.observedFilledQty, 0.4);
      assert.equal(res.conflict, true);
      h.lookups.push(orders(lighterOrder(6110, 'open', '0.4', '40', spec)), orders(lighterOrder(6110, 'canceled', '0.4', '40', spec)));
      const settled = await h.trader.resolve(target, T0, signalFor);
      assert.equal(settled.kind === 'done' && settled.filledQty, 0.4);
      assert.equal(h.count('sendTx'), operation === 'place' ? 1 : 0);
    });
  }
}

test('DEX 累计下界：Entropy 与 Maker 慢腿按原量减余量保留活动单成交', async () => {
  const target = order(IO, 6107, { verifyIdentity: true });
  const inner = { coin: 'io:NVDA', side: 'B', origSz: '0.5', sz: '0.1', oid: 77, cloid: cloidOf(target.clientId) };
  const response = () => json({ status: 'order', order: { order: inner, status: 'open' } });
  const h = entropyHarness();
  h.status = response;
  const slow = createHyperliquidAloTrader({ venue: 'entropy', key: { address: ADDRESS, privateKey: ENTROPY_KEY }, now: () => T0, fetchImpl: async () => response() });
  for (const trader of [h.trader, slow]) {
    const outcome = await trader.resolve!(target, T0, signalFor);
    assert.equal(outcome.kind, 'unknown');
    assert.equal(outcome.active, true);
    assert.equal(outcome.observedFilledQty, 0.4);
  }
});

for (const [label, status, sz] of [['查无附原单', 'unknownOid', '0'], ['已成有余量', 'filled', '0.5'], ['拒单有成交', 'rejected', '0.1']] as const) {
  test(`DEX 原号反证：Hyperliquid ${label} 在 IOC 与 Maker 均不得结清`, async () => {
    const target = order(IO, 6107, { verifyIdentity: true });
    const inner = { coin: 'io:NVDA', side: 'B', origSz: '0.5', sz, oid: 77, cloid: cloidOf(target.clientId) };
    const response = () => json({ status: status === 'unknownOid' ? status : 'order', order: { order: inner, status } });
    const h = entropyHarness();
    h.status = response;
    const slow = createHyperliquidAloTrader({ venue: 'entropy', key: { address: ADDRESS, privateKey: ENTROPY_KEY }, now: () => T0, fetchImpl: async () => response() });
    for (const trader of [h.trader, slow]) {
      const query = await trader.queryOrderStatus!(target, signalFor);
      const resolved = await trader.resolve!(target, T0, signalFor);
      assert.equal(query.kind === 'unknown' && query.conflict, true);
      assert.equal(resolved.kind === 'unknown' && resolved.conflict, true);
    }
    assert.equal(h.sent().length, 0);
  });
}

for (const [label, response] of [
  ['分页未完', { orders: [], next_cursor: 'next' }],
  ['只返回其他客户号', { orders: [lighterOrder(999, 'filled', '0.5', '50')] }],
  ['已成零量', { orders: [lighterOrder(6108, 'filled', '0', '0', { initial_base_amount: '0.5', is_ask: false })] }],
  ['拒单有成交', { orders: [lighterOrder(6108, 'rejected', '0.1', '10', { initial_base_amount: '0.5', is_ask: false })] }],
  ['撤销零量却有成交额', { orders: [lighterOrder(6108, 'canceled', '0', '10', { initial_base_amount: '0.5', is_ask: false })] }],
] as const) {
  test(`DEX 原号反证：Lighter ${label} 不得结清`, async () => {
    const h = lighterHarness();
    const target = order(M7, 6108, { verifyIdentity: true });
    h.fallback = () => json({ code: 200, ...response });
    unknownOnly(await h.trader.resolve(target, T0, signalFor), label);
    assert.equal((await h.trader.queryOrderStatus!(target, signalFor)).kind, 'unknown');
    assert.equal(h.count('sendTx'), 0);
  });
}

test('原订单确认校验场所、市场、自编号、方向、数量和受权账户', async () => {
  const hl = entropyHarness(), strict = order(IO, 421, { verifyIdentity: true });
  const row = { coin: 'io:NVDA', cloid: cloidOf(421), side: 'B', origSz: '0.5', sz: '0.5' };
  for (const change of [{ coin: 'io:OTHER' }, { cloid: cloidOf(422) }, { origSz: '0.1' }, { side: 'A' }]) {
    hl.status = () => json({ status: 'order', order: { status: 'canceled', order: { ...row, ...change } } });
    assert.equal((await hl.trader.resolve(strict, T0, signalFor)).kind, 'unknown');
  }
  hl.status = () => json({ status: 'order', order: { status: 'canceled', order: row } });
  assert.equal((await hl.trader.resolve(strict, T0, signalFor)).kind, 'done');
  const l = lighterHarness(), lo = order(M7, 421, { verifyIdentity: true });
  const correct = { owner_account_index: ACCOUNT, is_ask: false, initial_base_amount: '0.5' };
  for (const change of [{ market_index: 8 }, { owner_account_index: ACCOUNT + 1 }, { initial_base_amount: '0.1' }, { is_ask: true }]) {
    l.fallback = orders(lighterOrder(421, 'canceled', '0', '0', { ...correct, ...change }));
    assert.equal((await l.trader.resolve(lo, T0, signalFor)).kind, 'unknown');
  }
  l.fallback = orders(lighterOrder(421, 'canceled', '0', '0', correct));
  assert.equal((await l.trader.resolve(lo, T0, signalFor)).kind, 'done');
});

test('Lighter 下单：取 nonce、签名、发送、按自编号查到成交；交易被接受不等于成交', async () => {
  const h = lighterHarness();
  // 第一次还查不到，第二次查到全部成交。
  h.lookups.push(orders(), orders(lighterOrder(555, 'filled', '0.50', '50.1')));
  const outcome = await h.trader.place(order(M7, 555), signalFor);
  assert.deepEqual(outcome, { kind: 'done', filledQty: 0.5, avgPrice: 100.2, note: '已成交', ackAt: T0, confirmAt: T0, confirmSource: 'rest' });
  assert.deepEqual(h.kinds(), ['nextNonce', 'sendTx', 'accountOrders', 'accountOrders']);
  assert.deepEqual(h.pauses, [320, 200], '无私有 WS 时首轮等待 320ms 后再按 200ms 轮询');
  assert.equal(h.calls[0]!.url, `${h.rest}/nextNonce?account_index=${ACCOUNT}&api_key_index=5`);
  // 数量与价格按市场精度换成整数：0.5 → 50（两位），100.5 → 100500（三位）；IOC、不带触发价与过期时间。
  assert.deepEqual(h.signed, [{ marketIndex: 7, clientOrderIndex: 555, baseAmount: 50, price: 100500, isAsk: false, orderType: 1, timeInForce: 0, reduceOnly: false, triggerPrice: 0, orderExpiry: 0, nonce: 40 }]);
  assert.equal(h.calls[1]!.body, new URLSearchParams({ tx_type: '14', tx_info: JSON.stringify({ client: 555, nonce: 40 }) }).toString());
  assert.equal(h.calls[2]!.url, `${h.rest}/accountOrders?account_index=${ACCOUNT}&client_order_indexes=555`);
  assert.deepEqual([h.calls[2]!.auth, h.calls[3]!.auth, h.tokens], ['auth-token-1', 'auth-token-1', [Math.floor(T0 / 1000) + 3600]], '鉴权令牌复用');
  assert.ok(!h.calls.some(call => `${call.url}${call.body}`.includes(LIGHTER_KEY)), '请求里没有私钥');

  // 第二笔：卖出只减仓；nonce 本地加一，不再读 nextNonce。
  h.lookups.push(orders(lighterOrder(556, 'filled', '0.25', '25.5')));
  const second = await h.trader.place(order(M7, 556, { side: 'sell', qty: 0.25, limit: 99.123, reduceOnly: true }), signalFor);
  assert.deepEqual(second, { kind: 'done', filledQty: 0.25, avgPrice: 102, note: '已成交', ackAt: T0, confirmAt: T0, confirmSource: 'rest' });
  assert.equal(h.count('nextNonce'), 1);
  assert.deepEqual([h.signed[1]!.nonce, h.signed[1]!.isAsk, h.signed[1]!.reduceOnly, h.signed[1]!.baseAmount, h.signed[1]!.price], [41, true, true, 25, 99123]);

  // RH 走自己的接口地址。
  const rh = lighterHarness('rh');
  rh.lookups.push(orders(lighterOrder(9, 'filled', '0.5', '50')));
  assert.equal((await rh.trader.place(order(market('rh', 7), 9), signalFor)).kind, 'done');
  assert.ok(rh.calls.every(call => call.url.startsWith('https://api.rh.lighter.xyz/api/v1/')));
});

test('Lighter 下单：部分成交后被撤销照实报，全撤是确定的 0；别人的单与还没有结论的状态不算数', async () => {
  const h = lighterHarness();
  h.lookups.push(orders(lighterOrder(601, 'canceled-too-much-slippage', '0.20', '20.1')));
  assert.deepEqual(await h.trader.place(order(M7, 601), signalFor), { kind: 'done', filledQty: 0.2, avgPrice: 100.5, note: '交易所撤销：canceled-too-much-slippage', ackAt: T0, confirmAt: T0, confirmSource: 'rest' });
  h.lookups.push(orders(lighterOrder(602, 'canceled-margin-not-allowed', '0', '0')));
  assert.deepEqual(await h.trader.place(order(M7, 602), signalFor), { kind: 'done', filledQty: 0, avgPrice: null, note: '交易所撤销：canceled-margin-not-allowed', ackAt: T0, confirmAt: T0, confirmSource: 'rest' });
  h.lookups.push(orders(lighterOrder(603, 'canceled', '0.0', '0.0')));
  assert.deepEqual(await h.trader.place(order(M7, 603), signalFor), { kind: 'done', filledQty: 0, avgPrice: null, note: '交易所撤销：canceled', ackAt: T0, confirmAt: T0, confirmSource: 'rest' });
  // 成交了但没给成交额：均价为 null，由上层按限价估。
  h.lookups.push(orders(lighterOrder(604, 'filled', '0.5', '')));
  assert.deepEqual(await h.trader.place(order(M7, 604), signalFor), { kind: 'done', filledQty: 0.5, avgPrice: null, note: '已成交', ackAt: T0, confirmAt: T0, confirmSource: 'rest' });

  // 应答里只有别的自编号的单、或者这笔单还在处理中：10 次都没有结论 → 未知，不是没成交。
  h.pauses.length = 0;
  h.fallback = orders(lighterOrder(999, 'filled', '0.5', '50'), lighterOrder(605, 'in-progress', '0', '0'));
  const before = h.count('accountOrders');
  const pending = await h.trader.place(order(M7, 605), signalFor);
  unknownOnly(pending, '一直没有结论');
  assert.match((pending as { reason: string }).reason, /交易已被接受/);
  assert.deepEqual([h.count('accountOrders') - before, h.pauses], [10, [320, ...Array(9).fill(200)]]);
  for (const state of ['open', 'pending', '', null, 7]) {
    h.fallback = orders(lighterOrder(606, state as string, '0.5', '50'));
    unknownOnly(await h.trader.place(order(M7, 606), signalFor), `状态 ${JSON.stringify(state)}`);
  }
  // 查单一直失败（HTTP 500、鉴权失败、成交数量缺失）：同样是未知。
  for (const [label, answer] of [['HTTP 500', () => text('err', 500)], ['HTTP 401', () => json({ code: 20013, message: 'invalid auth' }, 401)], ['断网', () => Promise.reject(new Error('ECONNRESET'))],
    ['code 不是 200', () => json({ code: 29500, message: 'internal' })], ['成交数量缺失', orders({ client_order_index: 607, status: 'filled' })], ['成交数量为负', orders(lighterOrder(607, 'filled', '-1', '5'))]] as [string, Answer][]) {
    h.fallback = answer;
    unknownOnly(await h.trader.place(order(M7, 607), signalFor), `查单 ${label}`);
  }
  assert.equal(h.count('sendTx'), 4 + 1 + 5 + 6, '每笔只发送一次');
});

test('Lighter 下单：接口明确拒绝是确定的 0 并重新取 nonce；说明里不带账户编号', async () => {
  const h = lighterHarness();
  h.sendAnswer = () => json({ code: 21104, message: `invalid nonce 39 for account ${ACCOUNT} key ${LIGHTER_KEY}` }, 400);
  const rejected = await h.trader.place(order(M7, 701), signalFor);
  assert.deepEqual(rejected, { kind: 'done', filledQty: 0, avgPrice: null, rejected: true, note: '交易所拒绝（21104）：invalid nonce 39 for account … key …', ackAt: T0, confirmAt: T0, confirmSource: 'sync' });
  clean(rejected, '拒绝');
  assert.equal(h.count('accountOrders'), 0, '被拒的交易不用查单');
  // HTTP 200 里带错误码同样是拒绝。
  h.sendAnswer = () => json({ code: 21502, message: 'margin not enough' });
  assert.deepEqual(await h.trader.place(order(M7, 702), signalFor), { kind: 'done', filledQty: 0, avgPrice: null, rejected: true, note: '交易所拒绝（21502）：margin not enough', ackAt: T0, confirmAt: T0, confirmSource: 'sync' });
  h.sendAnswer = () => json({ code: 23000 }, 429);
  assert.deepEqual(await h.trader.place(order(M7, 703), signalFor), { kind: 'done', filledQty: 0, avgPrice: null, rejected: true, note: '交易所拒绝（23000）：', ackAt: T0, confirmAt: T0, confirmSource: 'sync' });
  // 每次被拒后 nonce 缓存作废：下一笔重新读 nextNonce，用服务器给的值。
  assert.equal(h.count('nextNonce'), 3);
  h.serverNonce = 77;
  h.sendAnswer = () => json({ code: 200 });
  h.lookups.push(orders(lighterOrder(704, 'filled', '0.5', '50')));
  assert.equal((await h.trader.place(order(M7, 704), signalFor)).kind, 'done');
  assert.deepEqual([h.count('nextNonce'), h.signed.at(-1)!.nonce], [4, 77]);
});

test('Lighter 下单：sendTx 结果不明（5xx、超时、断网、读不懂）是未知，不查单定论、不重发，nonce 缓存作废', async () => {
  const h = lighterHarness();
  const cases: [string, Answer][] = [
    ['HTTP 500 非 JSON', () => text('Internal Server Error', 500)],
    ['HTTP 502 带错误码', () => json({ code: 29500, message: 'internal server error' }, 502)],
    ['HTTP 503', () => json({}, 503)],
    ['超时', () => Promise.reject(new DOMException('aborted', 'AbortError'))],
    ['断网', () => Promise.reject(new Error(`ECONNRESET account ${ACCOUNT}`))],
    ['HTTP 200 非 JSON', () => text('ok', 200)],
    ['HTTP 200 空对象', () => json({})],
    ['HTTP 200 code 是字符串', () => json({ code: '200' })],
    ['HTTP 400 非 JSON', () => text('Bad Request', 400)],
  ];
  let id = 800;
  for (const [label, answer] of cases) {
    h.sendAnswer = answer;
    unknownOnly(await h.trader.place(order(M7, ++id), signalFor), label);
  }
  assert.equal(h.count('sendTx'), cases.length, '每笔只发送一次');
  assert.equal(h.count('nextNonce'), cases.length, '结果不明后 nonce 缓存作废，每笔都重新读');
  assert.equal(h.count('accountOrders'), 0);
  // 之后的一笔照常：重新读 nonce。
  h.serverNonce = 41;
  h.sendAnswer = () => json({ code: 200 });
  h.lookups.push(orders(lighterOrder(900, 'filled', '0.5', '50')));
  assert.equal((await h.trader.place(order(M7, 900), signalFor)).kind, 'done');
  assert.deepEqual([h.count('nextNonce'), h.signed.at(-1)!.nonce], [cases.length + 1, 41]);
});

test('Lighter 下单：发出之前就失败（读不到 nonce、签名器不可用）是确定的没有发出，报错不带私钥', async () => {
  const h = lighterHarness();
  for (const [label, answer] of [['HTTP 500', () => text('err', 500)], ['code 不是 200', () => json({ code: 21100, message: 'account not found' })], ['nonce 为负', () => json({ code: 200, nonce: -1 })],
    ['nonce 是字符串', () => json({ code: 200, nonce: '40' })], ['nonce 是小数', () => json({ code: 200, nonce: 1.5 })], ['断网', () => Promise.reject(new Error('ECONNRESET'))]] as [string, Answer][]) {
    h.nonceAnswer = answer;
    const outcome = await h.trader.place(order(M7, 1001), signalFor);
    assert.deepEqual([outcome.kind, outcome.kind === 'done' && outcome.filledQty, /^没有发出：/.test((outcome as { note: string }).note)], ['done', 0, true], label);
  }
  h.nonceAnswer = () => json({ code: 200, nonce: 40 });
  h.signerFault = () => { throw new Error(`签名失败 key=${LIGHTER_KEY} account=${ACCOUNT}`); };
  const fault = await h.trader.place(order(M7, 1002), signalFor);
  assert.deepEqual(fault, { kind: 'done', filledQty: 0, avgPrice: null, notSent: true, note: '没有发出：签名失败 key=… account=…' });
  h.signerFault = null;
  h.signerLoad = new Error('签名器文件不存在');
  assert.deepEqual(await h.trader.place(order(M7, 1003), signalFor), { kind: 'done', filledQty: 0, avgPrice: null, notSent: true, note: '没有发出：签名器文件不存在' });
  assert.deepEqual([h.count('sendTx'), h.count('accountOrders')], [0, 0], '没有发出任何交易');
  // 签名失败后 nonce 缓存也作废。
  h.signerLoad = null;
  const before = h.count('nextNonce');
  h.lookups.push(orders(lighterOrder(1004, 'filled', '0.5', '50')));
  assert.equal((await h.trader.place(order(M7, 1004), signalFor)).kind, 'done');
  assert.equal(h.count('nextNonce'), before + 1);
});

test('Lighter 查单：查到最终状态照实报；读成功但查不到报 absent（不论过了多久）', async () => {
  const h = lighterHarness();
  const target = order(M7, 1101), sentAt = T0;
  h.lookups.push(orders(lighterOrder(1101, 'filled', '0.5', '50.25')));
  assert.deepEqual(await h.trader.resolve(target, sentAt, signalFor), { kind: 'done', filledQty: 0.5, avgPrice: 100.5, note: '已成交', confirmAt: T0, confirmSource: 'rest' });
  h.lookups.push(orders(), orders(lighterOrder(1101, 'canceled-too-much-slippage', '0.1', '10')));
  assert.deepEqual(await h.trader.resolve(target, sentAt, signalFor), { kind: 'done', filledQty: 0.1, avgPrice: 100, note: '交易所撤销：canceled-too-much-slippage', confirmAt: T0, confirmSource: 'rest' });
  assert.deepEqual([h.count('sendTx'), h.count('nextNonce'), h.signed.length], [0, 0, 0], '查单不发任何交易');

  // 查不到：交易 10 分钟内都可能被打包；连接器只报 absent，过了有效期也不自己判零成交。
  h.clock = sentAt + 1_000;
  const before = h.count('accountOrders');
  absentOnly(await h.trader.resolve(target, sentAt, signalFor), '早于时限查不到');
  assert.equal(h.count('accountOrders') - before, 2, '每次查两遍');
  h.clock = sentAt + ORDER_EXPIRY_MS.lighter + 1;
  absentOnly(await h.trader.resolve(target, sentAt, signalFor), '过了有效期查不到');
  // 两遍里有一遍没读成、最后一遍读成了但查不到：按最后一次报 absent；反过来最后一遍没读成则是 unknown。
  h.lookups.push(() => text('err', 500), orders());
  absentOnly(await h.trader.resolve(target, sentAt, signalFor), '先失败后查不到');
  h.lookups.push(orders(), () => text('err', 500));
  unknownOnly(await h.trader.resolve(target, sentAt, signalFor), '先查不到后失败');

  // 查单把 nonce 缓存作废：这笔交易可能占了 nonce，也可能没占，下一笔重新读。
  const fresh = lighterHarness();
  fresh.lookups.push(orders(lighterOrder(1, 'filled', '0.5', '50')));
  await fresh.trader.place(order(M7, 1), signalFor);
  await fresh.trader.resolve(order(M7, 2), T0, signalFor);
  fresh.lookups.push(orders(lighterOrder(3, 'filled', '0.5', '50')));
  await fresh.trader.place(order(M7, 3), signalFor);
  assert.equal(fresh.count('nextNonce'), 2);
});

test('Lighter 查单：鉴权失败后换新令牌；令牌 50 分钟后续期', async () => {
  const h = lighterHarness();
  h.lookups.push(() => json({ code: 20013, message: 'invalid auth' }, 401), orders(lighterOrder(1201, 'filled', '0.5', '50')));
  assert.equal((await h.trader.resolve(order(M7, 1201), T0, signalFor)).kind, 'done');
  assert.deepEqual(h.calls.map(call => call.auth), ['auth-token-1', 'auth-token-2']);
  h.clock = T0 + 49 * 60_000;
  await h.trader.resolve(order(M7, 1202), T0, signalFor);
  assert.equal(h.tokens.length, 2, '时限内复用');
  h.clock = T0 + 51 * 60_000;
  await h.trader.resolve(order(M7, 1203), T0, signalFor);
  assert.deepEqual([h.tokens.length, h.tokens[2]], [3, Math.floor(h.clock / 1000) + 3600]);
});

test('Lighter 查单：没查成（接口报错、鉴权失败、断网）不是「查无此单」，过了时限也只能是未知（L039、L093）', async () => {
  const target = order(M7, 1301), sentAt = T0;
  const failures: [string, Answer][] = [
    ['HTTP 500', () => text('Internal Server Error', 500)],
    ['HTTP 401', () => json({ code: 20013, message: 'invalid auth' }, 401)],
    ['HTTP 429', () => json({ code: 23000, message: 'too many requests' }, 429)],
    ['断网', () => Promise.reject(new Error('ECONNRESET'))],
    ['超时', () => Promise.reject(new DOMException('aborted', 'AbortError'))],
    ['不是 JSON', () => text('<html>', 200)],
    ['code 不是 200', () => json({ code: 29500, message: 'internal' })],
    ['没有 orders 字段', () => json({ code: 200 })],
    ['成交数量缺失', orders({ client_order_index: 1301, status: 'filled' })],
  ];
  for (const [label, answer] of failures) {
    const h = lighterHarness();
    h.fallback = answer;
    h.clock = sentAt + ORDER_EXPIRY_MS.lighter + 3_600_000;
    unknownOnly(await h.trader.resolve(target, sentAt, signalFor), label);
  }
  // 签名器坏了、鉴权令牌签不出来：一次也没查成。
  const broken = lighterHarness();
  broken.signerLoad = new Error('签名器文件不存在');
  broken.clock = sentAt + ORDER_EXPIRY_MS.lighter + 3_600_000;
  unknownOnly(await broken.trader.resolve(target, sentAt, signalFor), '签名器不可用');
  assert.equal(broken.calls.length, 0);
});

test('Lighter 查单：交易所有这笔单但还没有最终状态时返回 unknown（active），不得误报 absent（P1-2）', async () => {
  for (const state of ['open', 'pending', 'in-progress']) {
    const h = lighterHarness();
    h.fallback = orders(lighterOrder(1401, state, '0.3', '30'));
    h.clock = T0 + ORDER_EXPIRY_MS.lighter + 60_000;
    const outcome = await h.trader.resolve(order(M7, 1401), T0, signalFor);
    unknownOnly(outcome, `状态 ${state}`);
    if (outcome.kind === 'unknown') {
      assert.match(outcome.reason, /这笔单还挂着/, `状态 ${state}`);
      assert.equal(outcome.active, true, `状态 ${state}`);
    }
  }
});

test('Lighter 下单串行：nonce 与 sendTx 保持串行，确认轮询移出 serial() 不再队头阻塞后序单（P1-4）', async () => {
  const h = lighterHarness();
  h.fallback = () => json({ code: 200, orders: [] });
  // 第一笔查三次才有结果，第二笔一次就有：sendTx:1502 不必等 1501 的 REST poll 结束，仍严格拿递增 nonce 41。
  h.lookups.push(
    orders(),
    orders(lighterOrder(1502, 'filled', '0.25', '25')),
    orders(),
    orders(lighterOrder(1501, 'filled', '0.5', '50')),
  );
  const [first, second] = await Promise.all([h.trader.place(order(M7, 1501), signalFor), h.trader.place(order(M7, 1502, { qty: 0.25 }), signalFor)]);
  assert.deepEqual([first.kind === 'done' && first.filledQty, second.kind === 'done' && second.filledQty], [0.5, 0.25]);
  const callTags = h.calls.map(call => `${call.kind}${call.tag ? `:${call.tag}` : ''}`);
  assert.equal(callTags.indexOf('sendTx:1502') > callTags.indexOf('sendTx:1501'), true, 'sendTx 严格按顺序发出');
  assert.equal(callTags.indexOf('sendTx:1502') < callTags.lastIndexOf('accountOrders:1501'), true, 'sendTx:1502 不应被 1501 确认轮询队头阻塞');
  assert.deepEqual(h.signed.map(item => [item.clientOrderIndex, item.nonce]), [[1501, 40], [1502, 41]], 'nonce 不重复、不跳号');

  // 三笔并发，第一笔发送时断网：后两笔照常，且重新读 nonce。
  const g = lighterHarness();
  let sends = 0;
  g.sendAnswer = () => ++sends === 1 ? Promise.reject(new Error('ECONNRESET')) : json({ code: 200 });
  g.lookups.push(orders(lighterOrder(1602, 'filled', '0.5', '50')), orders(lighterOrder(1603, 'filled', '0.5', '50')));
  const results = await Promise.all([1601, 1602, 1603].map(id => g.trader.place(order(M7, id), signalFor)));
  assert.deepEqual(results.map(item => item.kind), ['unknown', 'done', 'done']);
  const gTags = g.calls.map(call => `${call.kind}${call.tag ? `:${call.tag}` : ''}`);
  assert.equal(gTags[0], 'nextNonce');
  assert.equal(gTags[1], 'sendTx:1601');
  assert.equal(gTags[2], 'nextNonce');
  assert.equal(gTags[3], 'sendTx:1602');
  assert.ok(gTags.includes('sendTx:1603') && gTags.includes('accountOrders:1602') && gTags.includes('accountOrders:1603'));
  assert.deepEqual(g.signed.map(item => item.clientOrderIndex), [1601, 1602, 1603], '每笔只签一次、只发一次');
});

test('Lighter 私有订单 WS 流：主路径零 REST 秒确认、早到竞态安全、断线/超时无缝退回快速 REST 与彻底脱敏', async () => {
  class FakePrivateSocket implements SocketLike {
    readyState = 0;
    onopen: ((event: unknown) => void) | null = null;
    onmessage: ((event: { data: unknown }) => void) | null = null;
    onclose: ((event: unknown) => void) | null = null;
    onerror: ((event: unknown) => void) | null = null;
    sent: unknown[] = [];
    closed = false;
    open() { this.readyState = 1; this.onopen?.({}); }
    push(msg: unknown) { this.onmessage?.({ data: JSON.stringify(msg) }); }
    send(data: string) { this.sent.push(JSON.parse(data)); }
    close() { this.closed = true; this.readyState = 3; this.onclose?.({}); }
  }
  let clock = T0;
  const sockets: FakePrivateSocket[] = [];
  const signer = async (): Promise<LighterSigner> => ({
    signCreateOrder: input => ({ txType: 14, txInfo: JSON.stringify({ client: input.clientOrderIndex, nonce: input.nonce }), txHash: '0x1' }),
    createAuthToken: deadline => `secret-jwt-token-${deadline}`,
  });
  const stream = new LighterPrivateStream({
    venue: 'lighter',
    accountIndex: ACCOUNT,
    connect: () => { const s = new FakePrivateSocket(); sockets.push(s); return s; },
    signer,
    now: () => clock,
  });
  try {
    stream.start();
    const sock = sockets[0]!;
    assert.equal(sock.sent.length, 0);
    sock.open();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal((sock.sent[0] as { channel: string }).channel, `account_all_orders/${ACCOUNT}`);
    assert.equal(stream.isSubscribed(), false);
    sock.push({ type: 'subscribed/account_all_orders', channel: `account_all_orders:${ACCOUNT}`, orders: {} });
    assert.equal(stream.isSubscribed(), true);

    const calls: string[] = [];
    const pauses: number[] = [];
    let sendCount = 0;
    const trader = createLighterTrader({
      venue: 'lighter',
      key: { accountIndex: ACCOUNT, apiKeyIndex: 5, privateKey: LIGHTER_KEY },
      fetchImpl: async url => {
        calls.push(url);
        if (url.includes('/nextNonce')) return json({ code: 200, nonce: 10 });
        if (url.includes('/sendTx')) {
          sendCount++;
          if (sendCount === 2) {
            // 模拟 WS 成交推在 sendTx HTTP 应答返回之前就已到达的竞态。
            clock += 20;
            sock.push({ type: 'update/account_all_orders', channel: `account_all_orders:${ACCOUNT}`, orders: { '7': [lighterOrder(2002, 'canceled-too-much-slippage', '0.1', '10.05')] } });
          }
          return json({ code: 200 });
        }
        if (url.includes('/accountOrders')) return json({ code: 200, orders: [lighterOrder(2003, 'filled', '0.5', '50.25')] });
        throw new Error(`unexpected ${url}`);
      },
      now: () => clock,
      signer,
      privateStream: stream,
      wsWaitMs: 30,
      pause: async ms => { pauses.push(ms); },
    });

    // 1. 正常 WS 主路径：sendTx 后 WS 推终态，0 次 REST accountOrders，confirmSource === 'ws'。
    const p1 = trader.place(order(M7, 2001), signalFor);
    await new Promise(resolve => setImmediate(resolve));
    clock += 80;
    sock.push({ type: 'update/account_all_orders', channel: `account_all_orders:${ACCOUNT}`, orders: { '7': [lighterOrder(2001, 'filled', '0.5', '50.1')] } });
    const r1 = await p1;
    assert.deepEqual(r1, { kind: 'done', filledQty: 0.5, avgPrice: 100.2, note: '已成交', ackAt: T0, confirmAt: T0 + 80, confirmSource: 'ws' });
    assert.equal(calls.filter(u => u.includes('/accountOrders')).length, 0);

    // 2. 早到竞态：sendTx 应答回来前 WS 已 pushed 2002，prepareWait 直接命中。
    const r2 = await trader.place(order(M7, 2002), signalFor);
    assert.deepEqual(r2, { kind: 'done', filledQty: 0.1, avgPrice: 100.5, note: '交易所撤销：canceled-too-much-slippage', ackAt: T0 + 100, confirmAt: T0 + 100, confirmSource: 'ws' });
    assert.equal(stream.status().wsHits, 2);

    // 3. WS 超时不返回：自动无缝回退到 REST 查单并记录 restFallbacks（已等完 WS，不重复 320ms 首轮等待）。
    const r3 = await trader.place(order(M7, 2003), signalFor);
    assert.deepEqual(r3.kind, 'done');
    assert.equal((r3 as { confirmSource: string }).confirmSource, 'rest');
    assert.equal(stream.status().restFallbacks, 1);
    assert.deepEqual(pauses, []);

    // 4. resolve() 优先读取私有流近期终态缓存，免发 REST。
    const resolved = await trader.resolve(order(M7, 2001), T0, signalFor);
    assert.equal((resolved as { confirmSource: string }).confirmSource, 'ws');

    // 5. 鉴权失败错误文本彻底脱敏（不漏 accountIndex 与 auth token），并触发重连状态清空。
    sock.push({ type: 'error', message: `unauthorized account=${ACCOUNT} token=secret-jwt-token-${Math.floor(T0 / 1000) + 3600}` });
    assert.equal(stream.isSubscribed(), false);
    assert.ok(!stream.status().lastError!.includes(String(ACCOUNT)) && !stream.status().lastError!.includes('secret-jwt-token'));
    assert.equal(stream.status().reconnects, 1);

    // 6. 短 accountIndex (如 41) 不误伤 HTTP 401 状态码；3 位以上 accountIndex (如 410) 按词边界脱敏；长错误前缀不截断 auth 关键词。
    const shortStream = new LighterPrivateStream({ venue: 'rh', accountIndex: 41, connect: () => new FakePrivateSocket(), signer, now: () => clock });
    assert.equal((shortStream as unknown as { cleanText(t: string): string }).cleanText('HTTP 401 for 41'), 'HTTP 401 for 41');
    shortStream.close();
    const threeDigitStream = new LighterPrivateStream({ venue: 'rh', accountIndex: 410, connect: () => new FakePrivateSocket(), signer, now: () => clock });
    assert.equal((threeDigitStream as unknown as { cleanText(t: string): string }).cleanText('HTTP 401 for 410'), 'HTTP 401 for …');
    threeDigitStream.close();

    // 7. 50 分钟续期（AUTH_RENEW_MS）触发 tick() 退订并用新 token 重订。
    const renewSocks: FakePrivateSocket[] = [];
    let renewClock = T0;
    const renewStream = new LighterPrivateStream({
      venue: 'lighter', accountIndex: ACCOUNT,
      connect: () => { const s = new FakePrivateSocket(); renewSocks.push(s); return s; },
      signer, now: () => renewClock,
    });
    try {
      renewStream.start();
      const rs = renewSocks[0]!;
      rs.open();
      await new Promise(resolve => setImmediate(resolve));
      rs.push({ type: 'subscribed/account_all_orders', channel: `account_all_orders:${ACCOUNT}`, orders: {} });
      renewClock += 50 * 60_000 + 1;
      rs.push({ type: 'pong' });
      (renewStream as unknown as { tick(): void }).tick();
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(rs.sent.slice(1).map(m => (m as { type: string }).type), ['ping', 'unsubscribe', 'subscribe'], '到 50 分钟自动退订并带新 token 重订');
      rs.push({ type: 'subscribed/account_all_orders', channel: `account_all_orders:${ACCOUNT}`, orders: {} });

      // 8. 等待中 WS 断线与中止信号清理：均立即退出 wait，断线走 320ms 首轮 REST 退避且不漏 waiter。
      const dropPauses: number[] = [];
      const dropTrader = createLighterTrader({
        venue: 'lighter', key: { accountIndex: ACCOUNT, apiKeyIndex: 5, privateKey: LIGHTER_KEY },
        fetchImpl: async url => {
          if (url.includes('/nextNonce')) return json({ code: 200, nonce: 11 });
          if (url.includes('/sendTx')) return json({ code: 200 });
          if (url.includes('/accountOrders')) return json({ code: 200, orders: [lighterOrder(2010, 'filled', '0.5', '50')] });
          throw new Error(`unexpected ${url}`);
        },
        now: () => renewClock, signer, privateStream: renewStream, wsWaitMs: 5_000,
        pause: async (ms: number) => { dropPauses.push(ms); },
      });
      const dropPromise = dropTrader.place(order(M7, 2010), signalFor);
      await new Promise(resolve => setImmediate(resolve));
      rs.close();
      const dropped = await dropPromise;
      assert.equal((dropped as { confirmSource: string }).confirmSource, 'rest');
      assert.equal(dropPauses[0], 320, 'WS 等待中途断线仍走 320ms 首轮 REST 等待');

      const ac = new AbortController();
      const abortWaiter = renewStream.prepareWait(2011);
      rs.open();
      await new Promise(resolve => setImmediate(resolve));
      rs.push({ type: 'subscribed/account_all_orders', channel: `account_all_orders:${ACCOUNT}`, orders: {} });
      const waiting = abortWaiter.wait(5_000, () => ac.signal);
      ac.abort();
      assert.equal(await waiting, null, 'abort 立即清理并结束 waiter');
    } finally {
      renewStream.close();
    }
  } finally {
    stream.close();
  }
});

test('Entropy 下单耗时测量（monoNow）：正常零成交、前置拒绝、结果未知与发送前失败', async () => {
  let mono = 1000;
  let nextExchange: () => Response | Promise<Response> = () => json({ status: 'ok', response: { type: 'order', data: { statuses: [{ error: 'Order could not immediately match' }] } } });
  const trader = createEntropyTrader({
    key: { address: ADDRESS, privateKey: ENTROPY_KEY },
    monoNow: () => mono,
    now: () => T0,
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(String(init.body ?? '{}')) as { type?: string };
      const identity = agentResponse(body.type, ADDRESS);
      if (identity) return identity;
      if (body.type === 'perpDexs') {
        mono += 20;
        return json([null, { name: ENTROPY_ENDPOINTS.dex }]);
      }
      mono += 250;
      return nextExchange();
    },
  });

  // 首单含 perpDexs（20ms）+ 签名与请求（250ms HTTP）
  const first = await trader.place(order(IO, 3001), signalFor);
  assert.deepEqual(first, {
    kind: 'done',
    filledQty: 0,
    avgPrice: null,
    note: '未成交：Order could not immediately match',
    iocMiss: true,
    ackAt: T0,
    confirmAt: T0,
    confirmSource: 'sync',
    prepMs: 20,
    httpMs: 250,
    totalMs: 270,
    submitTransport: 'http',
  });

  // 预热后 perpDexs 已缓存：prepMs = 0, httpMs = 250
  nextExchange = () => json({ status: 'err', response: 'bad nonce' });
  const second = await trader.place(order(IO, 3002), signalFor);
  assert.equal(second.kind, 'done');
  assert.equal((second as { prepMs: number }).prepMs, 0);
  assert.equal((second as { httpMs: number }).httpMs, 250);
  assert.equal((second as { totalMs: number }).totalMs, 250);

  // HTTP 500 未知结果也记录 prepMs / totalMs
  nextExchange = () => text('err', 500);
  const unk = await trader.place(order(IO, 3003), signalFor);
  assert.equal(unk.kind, 'unknown');
  assert.equal((unk as { prepMs: number }).prepMs, 0);
  assert.equal((unk as { totalMs: number }).totalMs, 250);

  // 准备阶段即失败（如 qty=0）记录 prepMs === totalMs
  const bad = await trader.place(order(IO, 3004, { qty: 0 }), signalFor);
  assert.equal(bad.kind, 'done');
  assert.equal((bad as { prepMs: number }).prepMs, 0);
  assert.equal((bad as { totalMs: number }).totalMs, 0);
});

test('Lighter 下单耗时测量（monoNow）：WS 确认、REST 确认与同步拒单', async () => {
  let mono = 2000;
  let clock = T0;
  let sendOk = true;
  const sock = new class implements SocketLike {
    readyState = 1;
    onopen: ((e: unknown) => void) | null = null;
    onmessage: ((e: { data: unknown }) => void) | null = null;
    onclose: ((e: unknown) => void) | null = null;
    onerror: ((e: unknown) => void) | null = null;
    send() {}
    push(msg: unknown) { this.onmessage?.({ data: JSON.stringify(msg) }); }
    close() { this.readyState = 3; }
  }();
  const signer = async (): Promise<LighterSigner> => ({
    signCreateOrder: input => {
      mono += 5;
      return { txType: 14, txInfo: JSON.stringify({ client: input.clientOrderIndex, nonce: input.nonce }), txHash: '0x1' };
    },
    createAuthToken: d => `t-${d}`,
  });
  const stream = new LighterPrivateStream({
    venue: 'lighter',
    accountIndex: ACCOUNT,
    connect: () => sock,
    signer,
    now: () => clock,
  });
  try {
    stream.start();
    sock.onopen?.({});
    await new Promise(resolve => setImmediate(resolve));
    sock.push({ type: 'subscribed/account_all_orders', channel: `account_all_orders:${ACCOUNT}`, orders: {} });

    const trader = createLighterTrader({
      venue: 'lighter',
      key: { accountIndex: ACCOUNT, apiKeyIndex: 5, privateKey: LIGHTER_KEY },
      now: () => clock,
      monoNow: () => mono,
      signer,
      privateStream: stream,
      wsWaitMs: 40,
      pause: async ms => { mono += ms; },
      fetchImpl: async url => {
        if (url.includes('/nextNonce')) { mono += 15; return json({ code: 200, nonce: 100 }); }
        if (url.includes('/sendTx')) {
          mono += 40;
          return sendOk ? json({ code: 200 }) : json({ code: 21502, message: 'margin not enough' }, 400);
        }
        mono += 25;
        return json({ code: 200, orders: [{ order_index: 9, client_order_index: 4002, market_index: 7, status: 'canceled-too-much-slippage', filled_base_amount: '0', filled_quote_amount: '0' }] });
      },
    });

    // WS 确认：prep = 15 + 5 = 20, http = 40, WS wait = +120 => total = 180
    const p1 = trader.place(order(M7, 4001), signalFor);
    await new Promise(resolve => setImmediate(resolve));
    mono += 120;
    sock.push({ type: 'update/account_all_orders', channel: `account_all_orders:${ACCOUNT}`, orders: { '7': [{ order_index: 8, client_order_index: 4001, market_index: 7, status: 'canceled-too-much-slippage', filled_base_amount: '0', filled_quote_amount: '0' }] } });
    const r1 = await p1;
    assert.deepEqual([r1.kind, (r1 as { prepMs: number }).prepMs, (r1 as { httpMs: number }).httpMs, (r1 as { totalMs: number }).totalMs], ['done', 20, 40, 180]);

    // WS 超时回退 REST 查单（nonce 已缓存，prep = 5）
    const r2 = await trader.place(order(M7, 4002), signalFor);
    assert.equal((r2 as { confirmSource: string }).confirmSource, 'rest');
    assert.equal((r2 as { prepMs: number }).prepMs, 5);
    assert.equal((r2 as { httpMs: number }).httpMs, 40);
    assert.ok((r2 as { totalMs: number }).totalMs > 45);

    // 同步拒单：nonce 缓存失效后重建（prep = 5），http = 40，total = 45
    sendOk = false;
    const r3 = await trader.place(order(M7, 4003), signalFor);
    assert.equal((r3 as { confirmSource: string }).confirmSource, 'sync');
    assert.deepEqual([(r3 as { prepMs: number }).prepMs, (r3 as { httpMs: number }).httpMs, (r3 as { totalMs: number }).totalMs], [5, 40, 45]);
  } finally {
    stream.close();
  }
});

// ---- 阶段 1：WS 发单通道与 pre-warm 单测 ----

function makeMockSocket() {
  const sent: string[] = [];
  const sock: SocketLike & { sent: string[]; push: (msg: unknown) => void; triggerOpen: () => void; triggerClose: () => void } = {
    readyState: 0,
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
    sent,
    send(data: string) { sent.push(data); },
    push(msg: unknown) { sock.onmessage?.({ data: JSON.stringify(msg) }); },
    triggerOpen() { sock.readyState = 1; sock.onopen?.({}); },
    triggerClose() { sock.readyState = 3; sock.onclose?.({}); },
    close() { sock.readyState = 3; },
  };
  return sock;
}

// 两个正式 WS 连接器都在帧编码完毕后才登记应答监听。让模拟时钟在登记时越过截止点。
function signalAtWsBoundary(advance: () => void): AbortSignal {
  const signal = signalFor();
  const add = signal.addEventListener.bind(signal);
  signal.addEventListener = (...args: Parameters<AbortSignal['addEventListener']>) => {
    add(...args);
    if (args[0] === 'abort') advance();
  };
  return signal;
}

test('Entropy 在 WS 帧和 HTTP 请求均已就绪时核对订单与 agent 截止，发送尝试后抛错保留未知', async () => {
  const socket = makeMockSocket(), stream = new EntropyExecStream({ connect: () => socket });
  const agent = addressOf(ENTROPY_KEY), deadline = T0 + 10;
  let clock = T0, authorizationRead = false, orderAllowed = true, httpAttempts = 0, wsAttempts = 0, authCalls = 0;
  const trader = createEntropyTrader({
    key: { address: ADDRESS, privateKey: ENTROPY_KEY }, now: () => clock, execStream: stream,
    fetchImpl: async (url, init) => {
      if (url === EXCHANGE) { httpAttempts++; return filled('0.5', '100'); }
      const { type } = JSON.parse(String(init.body));
      if (type === 'perpDexs') return json([null, { name: 'io' }]);
      if (type === 'userRole') { authCalls++; return json({ role: 'agent', data: { user: ADDRESS } }); }
      assert.equal(type, 'extraAgents');
      authorizationRead = true;
      return json([{ address: agent, validUntil: deadline }]);
    },
  });
  const place = (id: number, sendSignal: () => AbortSignal) => {
    clock = T0; authorizationRead = false; orderAllowed = true;
    return trader.place(order(IO, id, { beforeSend() { if (!orderAllowed) throw new Error('开仓条件已变化'); } }),
      () => authorizationRead ? sendSignal() : signalFor());
  };
  try {
    stream.start(); socket.triggerOpen();
    socket.send = () => { wsAttempts++; throw new Error('写入后连接中断'); };
    const expire = signalAtWsBoundary(() => { clock = deadline; });
    const expired = await place(5101, () => expire);
    assert.ok(expired.kind === 'done' && expired.filledQty === 0 && expired.note.includes('授权缺失或已过期'));
    const changed = signalAtWsBoundary(() => { orderAllowed = false; });
    const cancelled = await place(5102, () => changed);
    assert.ok(cancelled.kind === 'done' && cancelled.filledQty === 0 && cancelled.note.includes('开仓条件已变化'));
    assert.deepEqual([getEventListeners(expire, 'abort').length, getEventListeners(changed, 'abort').length], [0, 0]);
    assert.deepEqual([wsAttempts, httpAttempts, stream.status().wsSendFallbacks], [0, 0, 0]);

    const uncertain = await place(5103, signalFor);
    assert.ok(uncertain.kind === 'unknown' && uncertain.submitTransport === 'ws');
    stream.close();
    const httpExpired = await place(5104, () => { clock = deadline; return signalFor(); });
    assert.ok(httpExpired.kind === 'done' && httpExpired.filledQty === 0 && httpExpired.note.includes('已过期'));
    const httpCancelled = await place(5105, () => AbortSignal.abort());
    assert.ok(httpCancelled.kind === 'done' && httpCancelled.filledQty === 0 && httpCancelled.note.includes('没有发出'));
    assert.deepEqual([authCalls, wsAttempts, httpAttempts, stream.status().wsSendFallbacks], [5, 1, 0, 0]);
  } finally { stream.close(); }
});

test('Lighter 在 WS 帧和 HTTP 表单准备后核对委托截止，取消释放 waiter 并重新取 nonce', async t => {
  const socket = makeMockSocket(), deadline = T0 + 10;
  let clock = T0, signed = false, wsAttempts = 0, httpAttempts = 0, nonceReads = 0, cancellations = 0;
  const signer = async (): Promise<LighterSigner> => ({
    createAuthToken: () => 'offline',
    signCreateOrder(input) { signed = true; return { txType: 14, txInfo: JSON.stringify({ cid: input.clientOrderIndex }), txHash: 'offline' }; },
  });
  const stream = new LighterPrivateStream({ venue: 'lighter', accountIndex: ACCOUNT, connect: () => socket, signer });
  const prepare = stream.prepareWait.bind(stream);
  t.mock.method(stream, 'prepareWait', (id: number) => {
    const waiter = prepare(id);
    return { ...waiter, cancel() { cancellations++; waiter.cancel(); } };
  });
  const trader = createLighterTrader({
    venue: 'lighter', key: { accountIndex: ACCOUNT, apiKeyIndex: 5, privateKey: LIGHTER_KEY }, signer,
    now: () => clock, privateStream: stream, wsSendTx: true,
    fetchImpl: async url => {
      if (url.includes('/nextNonce')) return json({ code: 200, nonce: ++nonceReads });
      assert.ok(url.endsWith('/sendTx'));
      httpAttempts++;
      return json({ code: 21502, message: 'rejected' });
    },
  });
  const place = (id: number, sendSignal: () => AbortSignal) => {
    signed = false; clock = T0;
    return trader.place(order(M7, id, { beforeSend() { if (clock >= deadline) throw new Error('对冲授权已过期'); } }),
      () => signed ? sendSignal() : signalFor());
  };
  try {
    stream.start(); socket.triggerOpen();
    await new Promise(resolve => setImmediate(resolve));
    socket.push({ type: 'subscribed/account_all_orders', channel: `account_all_orders:${ACCOUNT}`, orders: {} });
    assert.ok(stream.canSendTx());
    socket.send = () => { wsAttempts++; throw new Error('写入后连接中断'); };
    const expire = signalAtWsBoundary(() => { clock = deadline; });
    const wsExpired = await place(6101, () => expire);
    assert.ok(wsExpired.kind === 'done' && wsExpired.filledQty === 0 && wsExpired.note.includes('对冲授权已过期'));
    assert.equal(getEventListeners(expire, 'abort').length, 0);
    assert.deepEqual([wsAttempts, httpAttempts, nonceReads, cancellations, stream.status().wsSendFallbacks], [0, 0, 1, 1, 0]);

    const uncertain = await place(6102, signalFor);
    assert.ok(uncertain.kind === 'unknown' && uncertain.submitTransport === 'ws');
    stream.tripWsSendBreaker();
    const httpExpired = await place(6103, () => { clock = deadline; return signalFor(); });
    assert.ok(httpExpired.kind === 'done' && httpExpired.filledQty === 0 && httpExpired.note.includes('对冲授权已过期'));
    const encode = URLSearchParams.prototype.toString;
    const encoding = t.mock.method(URLSearchParams.prototype, 'toString', function (this: URLSearchParams) {
      const body = encode.call(this);
      if (this.has('tx_info')) clock = deadline;
      return body;
    });
    const expiredWhileEncoding = await place(6104, signalFor);
    encoding.mock.restore();
    assert.ok(expiredWhileEncoding.kind === 'done' && expiredWhileEncoding.filledQty === 0 && expiredWhileEncoding.note.includes('对冲授权已过期'));
    const httpAborted = await place(6105, () => AbortSignal.abort());
    assert.ok(httpAborted.kind === 'done' && httpAborted.filledQty === 0 && httpAborted.note.includes('没有发出'));
    assert.deepEqual([wsAttempts, httpAttempts, nonceReads, cancellations, stream.status().wsSendFallbacks], [1, 0, 5, 5, 0]);
    const sent = await place(6106, signalFor);
    assert.ok(sent.kind === 'done' && sent.submitTransport === 'http' && sent.note.includes('交易所拒绝'));
    assert.deepEqual([wsAttempts, httpAttempts, nonceReads, stream.status().wsSendFallbacks], [1, 1, 6, 1]);
  } finally { stream.close(); }
});

test('EntropyExecStream 与 createEntropyTrader：WS 发单命中、400 拒单、熔断、在途断线不重发、未就绪回退 HTTP 与 warm 预热', async t => {
  const sockets: ReturnType<typeof makeMockSocket>[] = [];
  let perpDexCalls = 0, exchangeCalls = 0;
  let clock = T0;
  const fetchImpl = async (url: string, init: RequestInit) => {
    const body = init.body ? JSON.parse(String(init.body)) as { type?: string } : null;
    const identity = agentResponse(body?.type, ADDRESS);
    if (identity) return identity;
    if (url === EXCHANGE) {
      exchangeCalls++;
      return json({ status: 'ok', response: { type: 'order', data: { statuses: [{ filled: { totalSz: '0.5', avgPx: '100.1' } }] } } });
    }
    if (body?.type === 'perpDexs') {
      perpDexCalls++;
      return json([null, { name: 'xyz' }, { name: ENTROPY_ENDPOINTS.dex }]);
    }
    return json({ status: 'unknownOid' });
  };
  const stream = new EntropyExecStream({ connect: () => { const s = makeMockSocket(); sockets.push(s); return s; }, now: () => clock });
  const trader = createEntropyTrader({ key: { address: ADDRESS, privateKey: ENTROPY_KEY }, fetchImpl, now: () => clock, monoNow: () => clock, execStream: stream });

  try {
    // 1. warm() 预热 perpDexs 缓存（之后发单不需再拉 perpDexs）。
    await trader.warm!(signalFor);
    assert.equal(perpDexCalls, 1);

    // 2. WS 未连上时安全在发送前退回 HTTP，并记录 fallback。
    const httpFirst = await trader.place(order(market('entropy', 3), 5001), signalFor);
    assert.equal(httpFirst.kind, 'done');
    assert.equal(httpFirst.submitTransport, 'http');
    assert.equal(exchangeCalls, 1);
    assert.equal(perpDexCalls, 1, '已预热 perpDexs 不再重拉');
    assert.equal(stream.status().wsSendFallbacks, 1);

    // 3. 启动并连接 WS：成功经 WS post action 成交（零 HTTP 请求）。
    stream.start();
    const s1 = sockets[0]!;
    s1.triggerOpen();
    assert.equal(stream.isReady(), true);

    const pWsFill = trader.place(order(market('entropy', 3), 5002), signalFor);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(exchangeCalls, 1, '走 WS 发单不应调 HTTP exchange');
    const req1 = JSON.parse(s1.sent[0]!) as { method: string; id: number; request: { type: string; payload: { action: unknown } } };
    assert.equal(req1.method, 'post');
    assert.equal(req1.request.type, 'action');
    s1.push({ channel: 'post', data: { id: req1.id, response: { type: 'action', payload: { status: 'ok', response: { type: 'order', data: { statuses: [{ filled: { totalSz: '0.5', avgPx: '100.2' } }] } } } } } });
    const wsFill = await pWsFill;
    assert.equal(wsFill.kind, 'done');
    assert.equal(wsFill.submitTransport, 'ws');
    assert.equal(wsFill.filledQty, 0.5);
    assert.equal(stream.status().wsSendHits, 1);

    // 4. WS 返回 error 400 明确拒单（绝不退回 HTTP 重发）。
    const pWsRej = trader.place(order(market('entropy', 3), 5003), signalFor);
    await new Promise(resolve => setImmediate(resolve));
    const req2 = JSON.parse(s1.sent[1]!) as { id: number };
    s1.push({ channel: 'post', data: { id: req2.id, response: { type: 'error', payload: `400 Order rejected user ${ADDRESS} ${ENTROPY_KEY}` } } });
    const wsRej = await pWsRej;
    assert.equal(wsRej.kind, 'done');
    assert.equal(wsRej.filledQty, 0);
    assert.equal(wsRej.submitTransport, 'ws');
    assert.equal(exchangeCalls, 1);
    clean(wsRej, 'WS 400 拒单脱敏');

    // 5. 发出后断线：按 L039/L212 返回 unknown，绝不退回 HTTP 重发。
    const pWsDrop = trader.place(order(market('entropy', 3), 5004), signalFor);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(s1.sent.length, 3);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let s2: ReturnType<typeof makeMockSocket>;
    try {
      s1.triggerClose();
      const wsDrop = await pWsDrop;
      unknownOnly(wsDrop, 'WS 发出后断线');
      assert.equal(wsDrop.submitTransport, 'ws');
      assert.equal(exchangeCalls, 1, '断线绝不补发 HTTP');
      clock += 1_500;
      t.mock.timers.tick(1_500);
      s2 = sockets.at(-1)!;
    } finally {
      t.mock.timers.reset();
    }
    assert.notEqual(s2, s1, '断线重连应打开新 WS socket');
    s2.triggerOpen();
    const pWsUnsup = trader.place(order(market('entropy', 3), 5005), signalFor);
    await new Promise(resolve => setImmediate(resolve));
    const req3 = JSON.parse(s2.sent[0]!) as { id: number };
    s2.push({ channel: 'post', data: { id: req3.id, response: { type: 'error', payload: `unsupported request ${LIGHTER_KEY} account ${ACCOUNT}` } } });
    const wsUnsup = await pWsUnsup;
    unknownOnly(wsUnsup, 'WS unsupported 触发熔断');
    assert.equal(wsUnsup.submitTransport, 'ws');
    assert.equal(exchangeCalls, 1);
    assert.equal(stream.isReady(), false);
    assert.ok((stream.status().wsSendDisabledUntil ?? 0) > clock);
    assert.ok(!stream.status().lastError!.includes(LIGHTER_KEY) && !stream.status().lastError!.includes(String(ACCOUNT)));

    // 熔断窗口内安全走 HTTP（未通过 WS 发送前直接回退）。
    const fallbackAfterBreaker = await trader.place(order(market('entropy', 3), 5006), signalFor);
    assert.equal(fallbackAfterBreaker.kind, 'done');
    assert.equal(fallbackAfterBreaker.submitTransport, 'http');
    assert.equal(exchangeCalls, 2);
    assert.equal(stream.status().wsSendFallbacks, 2);
  } finally {
    stream.close();
  }
});

test('LighterPrivateStream 与 createLighterTrader(wsSendTx)：jsonapi/sendtx 受理与拒单、在途断线、熔断及 warm 预热', async t => {
  let clock = T0;
  let sendTxHttpCalls = 0, nonceHttpCalls = 0, nextNonceValue = 200;
  const sockets: ReturnType<typeof makeMockSocket>[] = [];
  const signer = async (): Promise<LighterSigner> => ({
    signCreateOrder: input => ({ txType: 14, txInfo: JSON.stringify({ cid: input.clientOrderIndex, nonce: input.nonce }), txHash: '0x1' }),
    createAuthToken: d => `secret-tok-${d}`,
  });
  const stream = new LighterPrivateStream({
    venue: 'lighter',
    accountIndex: ACCOUNT,
    connect: () => { const s = makeMockSocket(); sockets.push(s); return s; },
    signer,
    now: () => clock,
  });
  const trader = createLighterTrader({
    venue: 'lighter',
    key: { accountIndex: ACCOUNT, apiKeyIndex: 5, privateKey: LIGHTER_KEY },
    now: () => clock,
    monoNow: () => clock,
    signer,
    privateStream: stream,
    wsWaitMs: 50,
    wsSendTx: true,
    fetchImpl: async url => {
      if (url.includes('/nextNonce')) { nonceHttpCalls++; return json({ code: 200, nonce: nextNonceValue++ }); }
      if (url.includes('/sendTx')) { sendTxHttpCalls++; return json({ code: 200 }); }
      return json({ code: 200, orders: [] });
    },
  });

  try {
    // 1. warm() 预热 signer / auth token / nextNonce。
    await trader.warm!(signalFor);
    assert.equal(nonceHttpCalls, 1);

    // 2. 私有流未订阅时安全退回 HTTP /sendTx（并在 wsWait 超时后或直接发 HTTP）。
    stream.start();
    const s1 = sockets[0]!;
    s1.triggerOpen();
    await new Promise(resolve => setImmediate(resolve));
    const preSub = await trader.place(order(market('lighter', 7), 6001), signalFor);
    assert.equal(sendTxHttpCalls, 1);
    assert.equal(preSub.submitTransport, 'http');
    assert.equal(stream.status().wsSendFallbacks, 1);

    // 3. 私有流完成订阅：jsonapi/sendtx 成功（零 /sendTx HTTP）+ WS 终态回报。
    s1.push({ type: 'subscribed/account_all_orders', channel: `account_all_orders:${ACCOUNT}`, orders: {} });
    assert.equal(stream.canSendTx(), true);

    const pWsOk = trader.place(order(market('lighter', 7), 6002), signalFor);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(sendTxHttpCalls, 1, '走 WS jsonapi/sendtx 不应发 HTTP /sendTx');
    const txFrame = s1.sent.map(raw => JSON.parse(raw)).find(m => m.type === 'jsonapi/sendtx') as { type: string; data: { id: string; tx_type: number; tx_info: unknown } };
    assert.ok(txFrame, '应发送 jsonapi/sendtx 帧');
    assert.equal(txFrame.data.tx_type, 14);
    assert.equal(typeof txFrame.data.tx_info, 'object');
    assert.ok(txFrame.data.tx_info !== null && !Array.isArray(txFrame.data.tx_info));
    assert.deepEqual(txFrame.data.tx_info, { cid: 6002, nonce: 201 });
    s1.push({ type: 'jsonapi/sendtx', id: txFrame.data.id, code: 200, tx_hash: '0xabc' });
    await new Promise(resolve => setImmediate(resolve));
    s1.push({ type: 'update/account_all_orders', channel: `account_all_orders:${ACCOUNT}`, orders: { '7': [{ order_index: 91, client_order_index: 6002, market_index: 7, status: 'filled', filled_base_amount: '0.5', filled_quote_amount: '50.1' }] } });
    const wsOk = await pWsOk;
    assert.equal(wsOk.kind, 'done');
    assert.equal(wsOk.submitTransport, 'ws');
    assert.equal(wsOk.confirmSource, 'ws');
    assert.equal(wsOk.filledQty, 0.5);
    assert.equal(stream.status().wsSendHits, 1);

    // 4. jsonapi/sendtx 明确拒单（21502）：返回 done(0) 失效 nonce，且不误触发订阅掉线！
    const prevNonceCalls = nonceHttpCalls;
    const pWsRej = trader.place(order(market('lighter', 7), 6003), signalFor);
    await new Promise(resolve => setImmediate(resolve));
    const txRej = s1.sent.map(raw => JSON.parse(raw)).filter(m => m.type === 'jsonapi/sendtx').at(-1) as { data: { id: string } };
    s1.push({ id: txRej.data.id, error: { code: 21502, message: `margin short ${ACCOUNT} ${LIGHTER_KEY}` } });
    const wsRej = await pWsRej;
    assert.equal(wsRej.kind, 'done');
    assert.equal(wsRej.filledQty, 0);
    assert.equal(wsRej.submitTransport, 'ws');
    assert.equal(stream.isSubscribed(), true, '单笔拒单不得误断私有订阅');
    clean(wsRej, 'Lighter WS 拒单脱敏');

    // 5. 确认失效 nonce 下笔重拉；且若 jsonapi/sendtx 回包前断线，按 L039/L212 返回 unknown、绝不补发 HTTP。
    const pWsDrop = trader.place(order(market('lighter', 7), 6004), signalFor);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(nonceHttpCalls, prevNonceCalls + 1, '明确拒单后应重新拉取 nextNonce');
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let s2: ReturnType<typeof makeMockSocket>;
    try {
      s1.triggerClose();
      const wsDrop = await pWsDrop;
      unknownOnly(wsDrop, 'Lighter WS 发单在途断线');
      assert.equal(wsDrop.submitTransport, 'ws');
      assert.equal(sendTxHttpCalls, 1, '断线绝不补发 HTTP /sendTx');
      clock += 1_500;
      t.mock.timers.tick(1_500);
      s2 = sockets.at(-1)!;
    } finally {
      t.mock.timers.reset();
    }
    assert.notEqual(s2, s1, '重连后应打开新私有 WS socket');
    s2.triggerOpen();
    await new Promise(resolve => setImmediate(resolve));
    s2.push({ type: 'subscribed/account_all_orders', channel: `account_all_orders:${ACCOUNT}`, orders: {} });
    const pWsUnsup = trader.place(order(market('lighter', 7), 6005), signalFor);
    await new Promise(resolve => setImmediate(resolve));
    const txUnsup = s2.sent.map(raw => JSON.parse(raw)).filter(m => m.type === 'jsonapi/sendtx').at(-1) as { data: { id: string } };
    s2.push({ id: txUnsup.data.id, error: { code: 400, message: 'unknown type jsonapi/sendtx' } });
    const wsUnsup = await pWsUnsup;
    unknownOnly(wsUnsup, 'Lighter WS unknown type 熔断');
    assert.equal(wsUnsup.submitTransport, 'ws');
    assert.equal(stream.canSendTx(), false);
    assert.ok((stream.status().wsSendDisabledUntil ?? 0) > clock);

    // 熔断后发单直接走 HTTP（不走 WS 且 wsSendFallbacks +1）。
    await trader.place(order(market('lighter', 7), 6006), signalFor);
    assert.equal(sendTxHttpCalls, 2);
    assert.equal(stream.status().wsSendFallbacks, 2);
  } finally {
    stream.close();
  }
});

test('R3 回归：Lighter 408/非对象error 保持 unknown，Entropy channel=error 协议错立即熔断，send() 抛错安全断开', async t => {
  let clock = T0;
  let sendThrow = false;
  const sockets: ReturnType<typeof makeMockSocket>[] = [];
  const throwingSocket = () => {
    const s = makeMockSocket();
    const origSend = s.send.bind(s);
    s.send = (data: string) => {
      if (sendThrow) throw new Error('socket closed mid-write');
      origSend(data);
    };
    sockets.push(s);
    return s;
  };
  const signer = async (): Promise<LighterSigner> => ({
    signCreateOrder: input => ({ txType: 14, txInfo: JSON.stringify({ cid: input.clientOrderIndex }), txHash: '0x1' }),
    createAuthToken: d => `tok-${d}`,
  });
  const priv = new LighterPrivateStream({
    venue: 'lighter',
    accountIndex: ACCOUNT,
    connect: throwingSocket,
    signer,
    now: () => clock,
  });
  const trader = createLighterTrader({
    venue: 'lighter',
    key: { accountIndex: ACCOUNT, apiKeyIndex: 5, privateKey: LIGHTER_KEY },
    now: () => clock,
    signer,
    privateStream: priv,
    wsWaitMs: 30,
    wsSendTx: true,
    fetchImpl: async url => url.includes('/nextNonce') ? json({ code: 200, nonce: 1 }) : json({ code: 200, orders: [] }),
  });

  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  try {
    priv.start();
    const s1 = sockets[0]!;
    s1.triggerOpen();
    await new Promise(resolve => setImmediate(resolve));
    s1.push({ type: 'subscribed/account_all_orders', channel: `account_all_orders:${ACCOUNT}`, orders: {} });

    // 408 超时应归入 unknown，不能当明确拒单
    const p408 = trader.place(order(market('lighter', 7), 7001), signalFor);
    await new Promise(resolve => setImmediate(resolve));
    const tx408 = s1.sent.map(raw => JSON.parse(raw)).filter(m => m.type === 'jsonapi/sendtx').at(-1) as { data: { id: string } };
    s1.push({ id: tx408.data.id, code: 408, message: 'request timeout' });
    unknownOnly(await p408, 'Lighter WS 408 保守按 unknown');

    // code === 200 但携带字符串 error 不能当成 accepted
    const pStrErr = trader.place(order(market('lighter', 7), 7002), signalFor);
    await new Promise(resolve => setImmediate(resolve));
    const txStr = s1.sent.map(raw => JSON.parse(raw)).filter(m => m.type === 'jsonapi/sendtx').at(-1) as { data: { id: string } };
    s1.push({ id: txStr.data.id, code: 200, error: 'rate limit' });
    unknownOnly(await pStrErr, 'Lighter WS code=200 带字符串 error 保持 unknown');

    // txInfo 非法 JSON / 非对象 / 非安全非负整数 txType 时，发送前直接返 unavailable 退回 HTTP，不发坏帧
    const sentBeforeBad = s1.sent.length;
    assert.deepEqual(await priv.sendTx(14, 'not-json', signalFor()), { kind: 'unavailable' });
    assert.deepEqual(await priv.sendTx(14, '[]', signalFor()), { kind: 'unavailable' });
    assert.deepEqual(await priv.sendTx(14, '{bad', signalFor()), { kind: 'unavailable' });
    assert.deepEqual(await priv.sendTx(14, '{"a":1}{}', signalFor()), { kind: 'unavailable' });
    assert.deepEqual(await priv.sendTx(1.5, '{"a":1}', signalFor()), { kind: 'unavailable' });
    assert.deepEqual(await priv.sendTx(-1, '{"a":1}', signalFor()), { kind: 'unavailable' });
    assert.equal(s1.sent.length, sentBeforeBad);

    // 首尾带空白的合法 txInfo 对象能去空白嵌入 data.tx_info 并被正常受理
    const pTrimOk = priv.sendTx(14, '  {"cid":99}  ', signalFor());
    const trimFrame = JSON.parse(s1.sent.at(-1)!) as { data: { id: string; tx_info: unknown } };
    assert.deepEqual(trimFrame.data.tx_info, { cid: 99 });
    s1.push({ type: 'jsonapi/sendtx', id: trimFrame.data.id, code: 200 });
    assert.deepEqual(await pTrimOk, { kind: 'accepted' });

    // txInfo 非法时 createLighterTrader 自动退回 HTTP /sendTx 且计入 wsSendFallbacks
    let badFallbackHttp = 0;
    const prevFallbacks = priv.status().wsSendFallbacks ?? 0;
    const badTrader = createLighterTrader({
      venue: 'lighter',
      key: { accountIndex: ACCOUNT, apiKeyIndex: 5, privateKey: LIGHTER_KEY },
      now: () => clock,
      signer: async () => ({
        signCreateOrder: () => ({ txType: 14, txInfo: 'not-object', txHash: '0x1' }),
        createAuthToken: d => `tok-${d}`,
      }),
      privateStream: priv,
      wsWaitMs: 0,
      wsSendTx: true,
      fetchImpl: async url => {
        if (url.includes('/nextNonce')) return json({ code: 200, nonce: 2 });
        if (url.includes('/sendTx')) { badFallbackHttp++; return json({ code: 21502, message: 'rejected' }); }
        return json({ code: 200, orders: [] });
      },
    });
    const sentBeforePlace = s1.sent.length;
    const fbOutcome = await badTrader.place(order(market('lighter', 7), 7003), signalFor);
    assert.equal(fbOutcome.submitTransport, 'http');
    assert.equal(badFallbackHttp, 1);
    assert.equal(s1.sent.length, sentBeforePlace);
    assert.equal(priv.status().wsSendFallbacks, prevFallbacks + 1);

    // tick 心跳 send() 抛错不产生未捕获异常且进入重连
    sendThrow = true;
    clock += 20_000;
    t.mock.timers.tick(1_000);
    assert.equal(priv.status().connected, false);
  } finally {
    priv.close();
    t.mock.timers.reset();
  }

  // EntropyExecStream：顶层 channel='error' 协议不兼容触发熔断 + send() 抛错安全 drop
  sendThrow = false;
  sockets.length = 0;
  const ex = new EntropyExecStream({ connect: throwingSocket, now: () => clock });
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  try {
    ex.start();
    const es = sockets[0]!;
    es.triggerOpen();
    assert.equal(ex.isReady(), true);
    es.push({ channel: 'error', data: `unknown method post ${ENTROPY_KEY}` });
    assert.equal(ex.isReady(), false);
    assert.ok((ex.status().wsSendDisabledUntil ?? 0) > clock);
    assert.ok(!ex.status().lastError!.includes(ENTROPY_KEY));

    sendThrow = true;
    clock += 20_000;
    t.mock.timers.tick(1_000);
    assert.equal(ex.status().connected, false);
  } finally {
    ex.close();
    t.mock.timers.reset();
  }
});

test('createEntropyTrader.placeBatch：混合 xyz/io 单次签名批量发单、部分异常保留成交与未知、整批失败安全处理', async t => {
  const sockets: ReturnType<typeof makeMockSocket>[] = [];
  let clock = T0;
  let perpDexCalls = 0;
  let httpExchangeCalls = 0;
  let nextHttpExchange: (body: Record<string, unknown>) => Response = () => json({});
  const stream = new EntropyExecStream({
    connect: () => {
      const sock = makeMockSocket();
      sockets.push(sock);
      return sock;
    },
    now: () => clock,
  });
  let roleMode: 'agent' | 'missing' = 'agent';
  const XYZ = market('xyz', 2, { coin: 'xyz:NVDA' });
  const IO_NVDA = market('entropy', 3, { coin: 'io:NVDA' });
  const trader = createEntropyTrader({
    key: { address: ADDRESS, privateKey: ENTROPY_KEY },
    dex: 'io',
    fetchImpl: async (url, init) => {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      if (url === EXCHANGE) {
        httpExchangeCalls++;
        return nextHttpExchange(body);
      }
      if (body.type === 'perpDexs') {
        perpDexCalls++;
        return json([null, { name: 'xyz' }, { name: 'io' }]);
      }
      return agentResponse(roleMode === 'agent' ? String(body.type) : 'missing', ADDRESS) ?? json({ role: 'missing' });
    },
    now: () => clock,
    monoNow: () => clock,
    execStream: stream,
  });

  t.after(() => stream.close());
  stream.start();
  const sock = sockets[0]!;
  sock.triggerOpen();

  // 1) WS 混合 xyz + io 批量发单：1 次 perpDexs 缓存两盘、1 个 nonce/签名、statuses=[filled, error]
  const p1 = trader.placeBatch!([
    { market: XYZ, dex: 'xyz', side: 'sell', qty: 0.5, limit: 100.2, reduceOnly: false, clientId: 9001 },
    { market: IO_NVDA, dex: 'io', side: 'buy', qty: 0.5, limit: 100.5, reduceOnly: false, clientId: 9002 },
  ], signalFor);
  await new Promise(r => setImmediate(r));
  assert.equal(perpDexCalls, 1);
  assert.equal(sock.sent.length, 1);
  const frame1 = JSON.parse(sock.sent[0]!) as { id: number; request: { payload: { action: { type: string; orders: { a: number; b: boolean; p: string; s: string; r: boolean; c: string }[]; grouping: string }; nonce: number; signature: { r: string; s: string; v: number } } } };
  const payload1 = frame1.request.payload;
  assert.equal(payload1.action.orders.length, 2);
  assert.deepEqual(payload1.action.orders.map(o => [o.a, o.b, o.c]), [
    [110002, false, cloidOf(9001)],
    [120003, true, cloidOf(9002)],
  ]);
  assert.deepEqual(payload1.signature, signL1Action(payload1.action as PackValue, payload1.nonce, ENTROPY_KEY));
  sock.push({
    channel: 'post',
    data: {
      id: frame1.id,
      response: {
        type: 'action',
        payload: { status: 'ok', response: { type: 'order', data: { statuses: [{ filled: { totalSz: '0.5', avgPx: '100.25' } }, { error: 'Order could not immediately match' }] } } },
      },
    },
  });
  const res1 = await p1;
  assert.equal(res1.length, 2);
  assert.deepEqual([res1[0]!.kind, res1[0]!.kind === 'done' && res1[0]!.filledQty, res1[0]!.kind === 'done' && res1[0]!.avgPrice, res1[0]!.submitTransport], ['done', 0.5, 100.25, 'ws']);
  assert.deepEqual([res1[1]!.kind, res1[1]!.kind === 'done' && res1[1]!.filledQty, res1[1]!.submitTransport], ['done', 0, 'ws']);

  // 2) WS 部分可解析 + 部分异常（filled + resting）与长度不匹配（1 条对 2 单）
  const pPartial = trader.placeBatch!([
    { market: XYZ, dex: 'xyz', side: 'sell', qty: 0.5, limit: 100.2, reduceOnly: false, clientId: 9003 },
    { market: IO_NVDA, dex: 'io', side: 'buy', qty: 0.5, limit: 100.5, reduceOnly: false, clientId: 9004 },
  ], signalFor);
  await new Promise(r => setImmediate(r));
  const frame2 = JSON.parse(sock.sent[1]!) as { id: number };
  sock.push({
    channel: 'post',
    data: { id: frame2.id, response: { type: 'action', payload: { status: 'ok', response: { type: 'order', data: { statuses: [{ filled: { totalSz: '0.5', avgPx: '100.2' } }, { resting: { oid: 88 } }] } } } } },
  });
  const resPartial = await pPartial;
  assert.equal(resPartial[0]!.kind, 'done');
  assert.equal(resPartial[1]!.kind, 'unknown');

  const pMismatch = trader.placeBatch!([
    { market: XYZ, dex: 'xyz', side: 'sell', qty: 0.5, limit: 100.2, reduceOnly: false, clientId: 9005 },
    { market: IO_NVDA, dex: 'io', side: 'buy', qty: 0.5, limit: 100.5, reduceOnly: false, clientId: 9006 },
  ], signalFor);
  await new Promise(r => setImmediate(r));
  const frame3 = JSON.parse(sock.sent[2]!) as { id: number };
  sock.push({
    channel: 'post',
    data: { id: frame3.id, response: { type: 'action', payload: { status: 'ok', response: { type: 'order', data: { statuses: [{ filled: { totalSz: '0.5', avgPx: '100.2' } }] } } } } },
  });
  const resMismatch = await pMismatch;
  assert.deepEqual(resMismatch.map(r => r.kind), ['unknown', 'unknown']);

  // 3) WS 发送后断线：整批 unknown 且不回退 HTTP
  const pDrop = trader.placeBatch!([
    { market: XYZ, dex: 'xyz', side: 'sell', qty: 0.5, limit: 100.2, reduceOnly: false, clientId: 9007 },
    { market: IO_NVDA, dex: 'io', side: 'buy', qty: 0.5, limit: 100.5, reduceOnly: false, clientId: 9008 },
  ], signalFor);
  await new Promise(r => setImmediate(r));
  sock.triggerClose();
  const resDrop = await pDrop;
  assert.deepEqual(resDrop.map(r => r.kind), ['unknown', 'unknown']);
  assert.equal(httpExchangeCalls, 0);

  // 4) WS 未连接退回 HTTP：双成、status='err'、HTTP 429 与 HTTP 502
  nextHttpExchange = () => json({ status: 'ok', response: { type: 'order', data: { statuses: [{ filled: { totalSz: '0.5', avgPx: '100.2' } }, { filled: { totalSz: '0.5', avgPx: '100.3' } }] } } });
  const resHttp = await trader.placeBatch!([
    { market: XYZ, dex: 'xyz', side: 'sell', qty: 0.5, limit: 100.2, reduceOnly: true, clientId: 9009 },
    { market: IO_NVDA, dex: 'io', side: 'buy', qty: 0.5, limit: 100.5, reduceOnly: true, clientId: 9010 },
  ], signalFor);
  assert.deepEqual(resHttp.map(r => r.kind === 'done' ? [r.filledQty, r.avgPrice, r.submitTransport] : r.kind), [
    [0.5, 100.2, 'http'],
    [0.5, 100.3, 'http'],
  ]);

  nextHttpExchange = () => json({ status: 'err', response: 'Insufficient margin' });
  const resErr = await trader.placeBatch!([
    { market: XYZ, dex: 'xyz', side: 'sell', qty: 0.5, limit: 100.2, reduceOnly: false, clientId: 9011 },
    { market: IO_NVDA, dex: 'io', side: 'buy', qty: 0.5, limit: 100.5, reduceOnly: false, clientId: 9012 },
  ], signalFor);
  assert.deepEqual(resErr.map(r => r.kind === 'done' && r.filledQty), [0, 0]);

  nextHttpExchange = () => text('rate limited', 429);
  const res429 = await trader.placeBatch!([
    { market: XYZ, dex: 'xyz', side: 'sell', qty: 0.5, limit: 100.2, reduceOnly: false, clientId: 9013 },
    { market: IO_NVDA, dex: 'io', side: 'buy', qty: 0.5, limit: 100.5, reduceOnly: false, clientId: 9014 },
  ], signalFor);
  assert.deepEqual(res429.map(r => r.kind === 'done' && r.filledQty), [0, 0]);

  nextHttpExchange = () => text('bad gateway', 502);
  const res502 = await trader.placeBatch!([
    { market: XYZ, dex: 'xyz', side: 'sell', qty: 0.5, limit: 100.2, reduceOnly: false, clientId: 9015 },
    { market: IO_NVDA, dex: 'io', side: 'buy', qty: 0.5, limit: 100.5, reduceOnly: false, clientId: 9016 },
  ], signalFor);
  assert.deepEqual(res502.map(r => r.kind), ['unknown', 'unknown']);

  // 5) 空数组与 WS 就绪态下 beforeSend / agent 失效拦截：整批 notSent，WS 与 HTTP 均 0 发送
  assert.deepEqual(await trader.placeBatch!([], signalFor), []);
  const wsSockets: ReturnType<typeof makeMockSocket>[] = [];
  const wsStream = new EntropyExecStream({ connect: () => { const s = makeMockSocket(); wsSockets.push(s); return s; }, now: () => clock });
  t.after(() => wsStream.close());
  let wsHttpCalls = 0;
  let wsRoleMode: 'agent' | 'missing' = 'agent';
  const wsTrader = createEntropyTrader({
    key: { address: ADDRESS, privateKey: ENTROPY_KEY },
    dex: 'io',
    fetchImpl: async (url, init) => {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      if (url === EXCHANGE) { wsHttpCalls++; return json({}); }
      if (body.type === 'perpDexs') return json([null, { name: 'xyz' }, { name: 'io' }]);
      return agentResponse(wsRoleMode === 'agent' ? String(body.type) : 'missing', ADDRESS) ?? json({ role: 'missing' });
    },
    now: () => clock,
    monoNow: () => clock,
    execStream: wsStream,
  });
  wsStream.start();
  const wsSock = wsSockets[0]!;
  wsSock.triggerOpen();
  const wsStopped = await wsTrader.placeBatch!([
    { market: XYZ, dex: 'xyz', side: 'sell', qty: 0.5, limit: 100.2, reduceOnly: false, clientId: 9021 },
    { market: IO_NVDA, dex: 'io', side: 'buy', qty: 0.5, limit: 100.5, reduceOnly: false, clientId: 9022 },
  ], signalFor, () => { throw new Error('服务正在停止'); });
  assert.deepEqual(wsStopped.map(r => r.kind === 'done' && r.filledQty === 0 && r.note.startsWith('没有发出')), [true, true]);
  assert.equal(wsSock.sent.length, 0);
  assert.equal(wsHttpCalls, 0);
  wsRoleMode = 'missing';
  const wsDenied = await wsTrader.placeBatch!([
    { market: XYZ, dex: 'xyz', side: 'sell', qty: 0.5, limit: 100.2, reduceOnly: false, clientId: 9023 },
    { market: IO_NVDA, dex: 'io', side: 'buy', qty: 0.5, limit: 100.5, reduceOnly: false, clientId: 9024 },
  ], signalFor);
  assert.deepEqual(wsDenied.map(r => r.kind === 'done' && r.filledQty === 0 && r.note.startsWith('没有发出')), [true, true]);
  assert.equal(wsSock.sent.length, 0);
  assert.equal(wsHttpCalls, 0);

  // WS postAction 内部边界时代理恰好过期：prepare 时通过，beforeSend 跨过 validUntil 后由 requireAgent 拦截且 WS/HTTP 0 发送
  wsRoleMode = 'agent';
  const expSock = makeMockSocket();
  const expStream = new EntropyExecStream({ connect: () => expSock, now: () => clock });
  t.after(() => expStream.close());
  const expTrader = createEntropyTrader({
    key: { address: ADDRESS, privateKey: ENTROPY_KEY },
    dex: 'io',
    fetchImpl: async (url, init) => {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      if (url === EXCHANGE) { wsHttpCalls++; return json({}); }
      if (body.type === 'perpDexs') return json([null, { name: 'xyz' }, { name: 'io' }]);
      if (body.type === 'userRole') return json({ role: 'agent', data: { user: ADDRESS } });
      return json([{ address: addressOf(ENTROPY_KEY), name: 'exp', validUntil: clock + 50 }]);
    },
    now: () => clock,
    monoNow: () => clock,
    execStream: expStream,
  });
  expStream.start();
  expSock.triggerOpen();
  const wsExpired = await expTrader.placeBatch!([
    { market: XYZ, dex: 'xyz', side: 'sell', qty: 0.5, limit: 100.2, reduceOnly: false, clientId: 9025 },
    { market: IO_NVDA, dex: 'io', side: 'buy', qty: 0.5, limit: 100.5, reduceOnly: false, clientId: 9026 },
  ], signalFor, () => { clock += 60; });
  assert.deepEqual(wsExpired.map(r => r.kind === 'done' && r.filledQty === 0 && r.note.startsWith('没有发出')), [true, true]);
  assert.equal(expSock.sent.length, 0);
  assert.equal(wsHttpCalls, 0);

  // 6) HTTP 路径 beforeSend 与 agent 失效拦截：0 发送
  const httpBeforeBlock = httpExchangeCalls;
  const resStopped = await trader.placeBatch!([
    { market: XYZ, dex: 'xyz', side: 'sell', qty: 0.5, limit: 100.2, reduceOnly: false, clientId: 9017 },
    { market: IO_NVDA, dex: 'io', side: 'buy', qty: 0.5, limit: 100.5, reduceOnly: false, clientId: 9018 },
  ], signalFor, () => { throw new Error('服务正在停止'); });
  assert.deepEqual(resStopped.map(r => r.kind === 'done' && r.filledQty === 0 && r.note.startsWith('没有发出')), [true, true]);
  roleMode = 'missing';
  const resDenied = await trader.placeBatch!([
    { market: XYZ, dex: 'xyz', side: 'sell', qty: 0.5, limit: 100.2, reduceOnly: false, clientId: 9019 },
    { market: IO_NVDA, dex: 'io', side: 'buy', qty: 0.5, limit: 100.5, reduceOnly: false, clientId: 9020 },
  ], signalFor);
  assert.deepEqual(resDenied.map(r => r.kind === 'done' && r.filledQty === 0 && r.note.startsWith('没有发出')), [true, true]);
  assert.equal(httpExchangeCalls, httpBeforeBlock);
});

test('计时口径：beforeSend 复核计入 prepMs 不混入 httpMs，Lighter 队列等待计入 prepMs/totalMs', async t => {
  let clock = T0;
  let mono = 1_000;
  const IO = market('entropy', 3, { coin: 'io:NVDA' });
  const XYZ = market('xyz', 2, { coin: 'xyz:NVDA' });

  // 1) Entropy WS + WS unavailable 回退 HTTP + placeBatch + beforeSend 拦截
  const sockets: ReturnType<typeof makeMockSocket>[] = [];
  let allowWs = true;
  const exStream = new EntropyExecStream({
    connect: () => { const s = makeMockSocket(); sockets.push(s); return s; },
    now: () => clock,
  });
  t.after(() => exStream.close());
  exStream.start();
  const es = sockets[0]!;
  es.triggerOpen();
  const origReady = exStream.isReady.bind(exStream);
  exStream.isReady = () => allowWs && origReady();

  const hlTrader = createEntropyTrader({
    key: { address: ADDRESS, privateKey: ENTROPY_KEY },
    dex: 'io',
    now: () => clock,
    monoNow: () => mono,
    execStream: exStream,
    fetchImpl: async (url, init) => {
      const body = JSON.parse(String(init.body ?? '{}')) as { type?: string };
      const id = agentResponse(body.type, ADDRESS);
      if (id) return id;
      if (body.type === 'perpDexs') {
        mono += 12;
        return json([null, { name: 'xyz' }, { name: 'io' }]);
      }
      if (url === EXCHANGE) {
        mono += 40;
        return json({ status: 'ok', response: { type: 'order', data: { statuses: [{ error: 'Order could not immediately match' }, { error: 'Order could not immediately match' }] } } });
      }
      return json({});
    },
  });

  // WS 单笔：perpDexs(12) + beforeSend(7) => prepMs = 19, WS 往返(35) => httpMs = 35, totalMs = 54
  const pWs = hlTrader.place(order(IO, 8101, { beforeSend: () => { mono += 7; } }), signalFor);
  await new Promise(resolve => setImmediate(resolve));
  const f1 = JSON.parse(es.sent.at(-1)!) as { id: number };
  mono += 35;
  es.push({ channel: 'post', data: { id: f1.id, response: { type: 'action', payload: { status: 'ok', response: { type: 'order', data: { statuses: [{ error: 'Order could not immediately match' }] } } } } } });
  const rWs = await pWs;
  assert.equal(rWs.kind, 'done');
  assert.deepEqual([rWs.prepMs, rWs.httpMs, rWs.totalMs, rWs.submitTransport], [19, 35, 54, 'ws']);

  // WS 批量：beforeSend(7) 计入 prepMs，httpMs 仅含 WS 往返(30)
  const pBatchWs = hlTrader.placeBatch!([
    { market: XYZ, dex: 'xyz', side: 'sell', qty: 0.5, limit: 100.2, reduceOnly: false, clientId: 8102 },
    { market: IO, dex: 'io', side: 'buy', qty: 0.5, limit: 100.5, reduceOnly: false, clientId: 8103 },
  ], signalFor, () => { mono += 7; });
  await new Promise(resolve => setImmediate(resolve));
  const f2 = JSON.parse(es.sent.at(-1)!) as { id: number };
  mono += 30;
  es.push({ channel: 'post', data: { id: f2.id, response: { type: 'action', payload: { status: 'ok', response: { type: 'order', data: { statuses: [{ error: 'Order could not immediately match' }, { error: 'Order could not immediately match' }] } } } } } });
  const rBatchWs = await pBatchWs;
  assert.deepEqual(rBatchWs.map(r => r.kind === 'done' && [r.prepMs, r.httpMs, r.totalMs, r.submitTransport]), [
    [7, 30, 37, 'ws'],
    [7, 30, 37, 'ws'],
  ]);

  // WS postAction 返回 unavailable 回退 HTTP：beforeSend(7) 计入 prepMs，HTTP 往返(40) 为 httpMs
  const origPost = exStream.postAction.bind(exStream);
  exStream.postAction = async () => ({ kind: 'unavailable' });
  const rFbBatch = await hlTrader.placeBatch!([
    { market: XYZ, dex: 'xyz', side: 'sell', qty: 0.5, limit: 100.2, reduceOnly: false, clientId: 8104 },
    { market: IO, dex: 'io', side: 'buy', qty: 0.5, limit: 100.5, reduceOnly: false, clientId: 8105 },
  ], signalFor, () => { mono += 7; });
  assert.deepEqual(rFbBatch.map(r => r.kind === 'done' && [r.prepMs, r.httpMs, r.totalMs, r.submitTransport]), [
    [7, 40, 47, 'http'],
    [7, 40, 47, 'http'],
  ]);
  exStream.postAction = origPost;

  // 纯 HTTP 且 beforeSend 抛错：notSent 记录 prepMs === totalMs 且含前置耗时
  allowWs = false;
  const rNotSent = await hlTrader.place(order(IO, 8106, { beforeSend: () => { mono += 9; throw new Error('盘口变化'); } }), signalFor);
  assert.equal(rNotSent.kind, 'done');
  assert.match(rNotSent.note, /^没有发出：/);
  assert.deepEqual([rNotSent.prepMs, rNotSent.totalMs], [9, 9]);

  // 2) Lighter WS + HTTP beforeSend 与 serial() 队列等待
  const lSock = makeMockSocket();
  const lSigner = async (): Promise<LighterSigner> => ({
    signCreateOrder: input => {
      mono += 4;
      return { txType: 14, txInfo: JSON.stringify({ cid: input.clientOrderIndex, nonce: input.nonce }), txHash: '0x1' };
    },
    createAuthToken: d => `t-${d}`,
  });
  const lPriv = new LighterPrivateStream({
    venue: 'lighter',
    accountIndex: ACCOUNT,
    connect: () => lSock,
    signer: lSigner,
    now: () => clock,
  });
  t.after(() => lPriv.close());
  lPriv.start();
  lSock.triggerOpen();
  await new Promise(resolve => setImmediate(resolve));
  lSock.push({ type: 'subscribed/account_all_orders', channel: `account_all_orders:${ACCOUNT}`, orders: {} });

  let sendTxAllowWs = true;
  const origCanSendTx = lPriv.canSendTx.bind(lPriv);
  lPriv.canSendTx = () => sendTxAllowWs && origCanSendTx();

  const lTrader = createLighterTrader({
    venue: 'lighter',
    key: { accountIndex: ACCOUNT, apiKeyIndex: 5, privateKey: LIGHTER_KEY },
    now: () => clock,
    monoNow: () => mono,
    signer: lSigner,
    privateStream: lPriv,
    wsWaitMs: 30,
    wsSendTx: true,
    fetchImpl: async url => {
      if (url.includes('/nextNonce')) { mono += 10; return json({ code: 200, nonce: 50 }); }
      if (url.includes('/sendTx')) { mono += 22; return json({ code: 200 }); }
      return json({ code: 200, orders: [] });
    },
  });

  const M7 = market('lighter', 7);
  // P1-4：并发发两笔时确认等待移出 serial()：
  // 第 1 笔签(4)+nextNonce(10)+beforeSend(6)=20 prep，WS sendTx(15) 完成后立刻释放 serial()；
  // 第 2 笔仅等第 1 笔 sendTx 结束（35ms），加上自身签(4)+beforeSend(6)=10 => prep=45（不再等待第 1 笔 50ms WS 确认）。
  const lp1 = lTrader.place(order(M7, 8201, { beforeSend: () => { mono += 6; } }), signalFor);
  const lp2 = lTrader.place(order(M7, 8202, { beforeSend: () => { mono += 6; } }), signalFor);
  await new Promise(resolve => setImmediate(resolve));
  const tx1 = JSON.parse(lSock.sent.at(-1)!) as { data: { id: string } };
  mono += 15;
  lSock.push({ type: 'jsonapi/sendtx', id: tx1.data.id, code: 200 });
  await new Promise(resolve => setImmediate(resolve));
  // 此时 lp2 已进入 serial() 并发出 tx2（mono 已额外推进 4+6=10，到 45）
  const tx2 = JSON.parse(lSock.sent.at(-1)!) as { data: { id: string } };
  assert.notEqual(tx2.data.id, tx1.data.id, 'P1-4：第 2 笔必须在第 1 笔确认回报前发出 sendTx');
  mono += 50;
  lSock.push({ type: 'update/account_all_orders', channel: `account_all_orders:${ACCOUNT}`, orders: { '7': [{ order_index: 11, client_order_index: 8201, market_index: 7, status: 'canceled-too-much-slippage', filled_base_amount: '0', filled_quote_amount: '0' }] } });
  const lr1 = await lp1;
  assert.equal(lr1.kind, 'done');
  assert.deepEqual([lr1.prepMs, lr1.httpMs, lr1.totalMs, lr1.submitTransport], [20, 15, 95, 'ws']);

  mono += 15;
  lSock.push({ type: 'jsonapi/sendtx', id: tx2.data.id, code: 200 });
  await new Promise(resolve => setImmediate(resolve));
  mono += 20;
  lSock.push({ type: 'update/account_all_orders', channel: `account_all_orders:${ACCOUNT}`, orders: { '7': [{ order_index: 12, client_order_index: 8202, market_index: 7, status: 'canceled-too-much-slippage', filled_base_amount: '0', filled_quote_amount: '0' }] } });
  const lr2 = await lp2;
  assert.equal(lr2.kind, 'done');
  assert.deepEqual([lr2.prepMs, lr2.httpMs, lr2.totalMs, lr2.submitTransport], [45, 65, 130, 'ws']);

  // Lighter HTTP 路径 beforeSend 推进计入 prepMs、不计入 httpMs
  sendTxAllowWs = false;
  const lp3 = lTrader.place(order(M7, 8203, { beforeSend: () => { mono += 6; } }), signalFor);
  await new Promise(resolve => setImmediate(resolve));
  mono += 18;
  lSock.push({ type: 'update/account_all_orders', channel: `account_all_orders:${ACCOUNT}`, orders: { '7': [{ order_index: 13, client_order_index: 8203, market_index: 7, status: 'canceled-too-much-slippage', filled_base_amount: '0', filled_quote_amount: '0' }] } });
  const lr3 = await lp3;
  assert.equal(lr3.kind, 'done');
  assert.deepEqual([lr3.prepMs, lr3.httpMs, lr3.totalMs, lr3.submitTransport], [10, 22, 50, 'http']);

  // Lighter WS sendTx 返回 unavailable 回退 HTTP：重置 tSendStart 后，beforeSend(6) 计入 prepMs，httpMs 仅含 HTTP 往返(22)
  sendTxAllowWs = true;
  const origSendTx = lPriv.sendTx.bind(lPriv);
  lPriv.sendTx = async () => ({ kind: 'unavailable' });
  const lpFb = lTrader.place(order(M7, 8204, { beforeSend: () => { mono += 6; } }), signalFor);
  await new Promise(resolve => setImmediate(resolve));
  mono += 18;
  lSock.push({ type: 'update/account_all_orders', channel: `account_all_orders:${ACCOUNT}`, orders: { '7': [{ order_index: 14, client_order_index: 8204, market_index: 7, status: 'canceled-too-much-slippage', filled_base_amount: '0', filled_quote_amount: '0' }] } });
  const lrFb = await lpFb;
  assert.equal(lrFb.kind, 'done');
  assert.deepEqual([lrFb.prepMs, lrFb.httpMs, lrFb.totalMs, lrFb.submitTransport], [10, 22, 50, 'http']);
  lPriv.sendTx = origSendTx;

  // 并发第 2 笔在 serial() 排队后被 beforeSend 拦截返回 notSent：prepMs === totalMs 含队列等待且重置 nonce 缓存
  let nextNonceCalls = 0;
  let sendTxHttpCalls2 = 0;
  const lTrader2 = createLighterTrader({
    venue: 'lighter',
    key: { accountIndex: ACCOUNT, apiKeyIndex: 5, privateKey: LIGHTER_KEY },
    now: () => clock,
    monoNow: () => mono,
    signer: lSigner,
    privateStream: lPriv,
    wsWaitMs: 30,
    wsSendTx: true,
    fetchImpl: async url => {
      if (url.includes('/nextNonce')) { nextNonceCalls++; mono += 10; return json({ code: 200, nonce: 60 + nextNonceCalls }); }
      if (url.includes('/sendTx')) { sendTxHttpCalls2++; mono += 22; return json({ code: 200 }); }
      return json({ code: 200, orders: [] });
    },
  });
  const lq1 = lTrader2.place(order(M7, 8205, { beforeSend: () => { mono += 6; } }), signalFor);
  const lq2 = lTrader2.place(order(M7, 8206, { beforeSend: () => { mono += 5; throw new Error('限价已过'); } }), signalFor);
  await new Promise(resolve => setImmediate(resolve));
  const txq1 = JSON.parse(lSock.sent.at(-1)!) as { data: { id: string } };
  mono += 15;
  lSock.push({ type: 'jsonapi/sendtx', id: txq1.data.id, code: 200 });
  await new Promise(resolve => setImmediate(resolve));
  mono += 45;
  lSock.push({ type: 'update/account_all_orders', channel: `account_all_orders:${ACCOUNT}`, orders: { '7': [{ order_index: 15, client_order_index: 8205, market_index: 7, status: 'canceled-too-much-slippage', filled_base_amount: '0', filled_quote_amount: '0' }] } });
  const rQ1 = await lq1;
  assert.equal(rQ1.kind, 'done');
  // P1-4：lq2 在 lq1 的 sendTx 完成后即进入 serial() 并推进 4+5=9ms（不再等待 lq1 的 45ms WS 确认），故 lq1 total=20+15+9+45=89，lq2 prep=35+4+5=44
  assert.deepEqual([rQ1.prepMs, rQ1.httpMs, rQ1.totalMs], [20, 15, 89]);
  const rQ2 = await lq2;
  assert.equal(rQ2.kind, 'done');
  assert.match(rQ2.note, /^没有发出：/);
  assert.deepEqual([rQ2.prepMs, rQ2.totalMs], [44, 44]);
  assert.equal(nextNonceCalls, 1);

  // 因 rQ2 cancelUnsent 将 nonce 置空，下一笔须重新请求 nextNonce(10)
  const lq3 = lTrader2.place(order(M7, 8207), signalFor);
  await new Promise(resolve => setImmediate(resolve));
  const txq3 = JSON.parse(lSock.sent.at(-1)!) as { data: { id: string } };
  mono += 15;
  lSock.push({ type: 'jsonapi/sendtx', id: txq3.data.id, code: 200 });
  await new Promise(resolve => setImmediate(resolve));
  mono += 10;
  lSock.push({ type: 'update/account_all_orders', channel: `account_all_orders:${ACCOUNT}`, orders: { '7': [{ order_index: 16, client_order_index: 8207, market_index: 7, status: 'canceled-too-much-slippage', filled_base_amount: '0', filled_quote_amount: '0' }] } });
  const rQ3 = await lq3;
  assert.equal(rQ3.kind, 'done');
  assert.equal(nextNonceCalls, 2);
  assert.equal(sendTxHttpCalls2, 0);
  assert.deepEqual([rQ3.prepMs, rQ3.httpMs, rQ3.totalMs], [14, 15, 39]);
});

// ---- Entropy 子账户（docs/dexspread.md 第 51 节） ----
const SUB = '0x00000000000000000000000000000000000000cd';
function subHarness(roles: { agentOwner?: string; sub?: unknown; subThrows?: boolean; execStream?: EntropyExecStream } = {}) {
  const sent: { nonce: number; vaultAddress: unknown; action: PackValue; signature: unknown }[] = [], asked: { type: string; user?: string }[] = [];
  const fetchImpl = async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body ?? '{}'));
    if (url === EXCHANGE) { sent.push(body); return filled('0.5', '100.2'); }
    asked.push({ type: body.type, user: body.user });
    if (body.type === 'perpDexs') return json([null, { name: 'xyz' }, { name: ENTROPY_ENDPOINTS.dex }]);
    if (body.type === 'userRole' && body.user === SUB && roles.subThrows) throw new Error('offline');
    if (body.type === 'userRole') return body.user === SUB
      ? json(roles.sub ?? { role: 'subAccount', data: { master: ADDRESS.toUpperCase().replace('0X', '0x') } })
      : json({ role: 'agent', data: { user: roles.agentOwner ?? ADDRESS } });
    if (body.type === 'extraAgents') return json([{ address: addressOf(ENTROPY_KEY), name: 'offline', validUntil: 4_102_444_800_000 }]);
    throw new Error(`未预期的请求 ${body.type}`);
  };
  const trader = createEntropyTrader({ key: { address: SUB, privateKey: ENTROPY_KEY, master: ADDRESS }, fetchImpl, now: () => T0, ...(roles.execStream ? { execStream: roles.execStream } : {}) });
  return { trader, sent, asked };
}

test('Entropy 子账户下单：vaultAddress 与签名里的金库标记都是子账户，授权按所属主账户核对', async () => {
  const h = subHarness();
  const outcome = await h.trader.place(order(IO, 1_800_000_000_101), signalFor);
  assert.equal(outcome.kind, 'done');
  assert.equal(h.sent.length, 1);
  const body = h.sent[0]!;
  assert.equal(body.vaultAddress, SUB);
  assert.deepEqual(body.signature, signL1Action(body.action, body.nonce, ENTROPY_KEY, true, SUB), '签名带子账户标记');
  assert.notDeepEqual(body.signature, signL1Action(body.action, body.nonce, ENTROPY_KEY), '与不带子账户的签名不同');
  const agent = addressOf(ENTROPY_KEY).toLowerCase();
  assert.deepEqual(h.asked.filter(item => item.type !== 'perpDexs'), [
    { type: 'userRole', user: agent }, { type: 'userRole', user: SUB }, { type: 'extraAgents', user: ADDRESS },
  ], 'API 钱包归属与有效期查所属主账户，另查子账户归属');
});

test('Entropy 子账户归属不符、不是子账户或读不懂时不发单', async () => {
  const cases: [string, Parameters<typeof subHarness>[0] & {}, RegExp][] = [
    ['子账户挂在别的主账户下', { sub: { role: 'subAccount', data: { master: '0x' + 'ee'.repeat(20) } } }, /未确认该子账户属于所填主账户/],
    ['所填地址是普通账户', { sub: { role: 'user' } }, /未确认所填地址是子账户/],
    ['所填地址不存在', { sub: { role: 'missing' } }, /未确认所填地址是子账户/],
    ['子账户应答缺主账户', { sub: { role: 'subAccount' } }, /暂时无法向 Entropy 核实子账户归属/],
    ['子账户应答读不懂', { sub: { role: 'other' } }, /暂时无法向 Entropy 核实子账户归属/],
    ['API 钱包属于子账户地址而不是主账户', { agentOwner: SUB }, /未确认该 API 钱包属于所填主账户/],
    ['子账户归属查询失败', { subThrows: true }, /暂时无法向 Entropy 核实子账户归属/],
  ];
  for (const [label, roles, pattern] of cases) {
    const h = subHarness(roles);
    const outcome = await h.trader.place(order(IO, 1_800_000_000_102), signalFor);
    assert.equal(outcome.kind, 'done', label);
    assert.equal(outcome.kind === 'done' ? outcome.filledQty : -1, 0, label);
    assert.match(outcome.note ?? '', pattern, label);
    assert.equal(h.sent.length, 0, `${label}：不得发单`);
  }
});

test('Entropy 子账户经 WS 下单：帧里的 vaultAddress 与签名同样带子账户', async () => {
  const socket = makeMockSocket(), stream = new EntropyExecStream({ connect: () => socket, now: () => T0 });
  const h = subHarness({ execStream: stream });
  try {
    stream.start();
    socket.triggerOpen();
    assert.equal(stream.isReady(), true);
    const pending = h.trader.place(order(IO, 1_800_000_000_103), signalFor);
    for (let i = 0; i < 20 && socket.sent.length === 0; i++) await new Promise(resolve => setImmediate(resolve));
    assert.equal(socket.sent.length, 1);
    const frame = JSON.parse(socket.sent[0]!) as { id: number; request: { type: string; payload: { action: PackValue; nonce: number; signature: unknown; vaultAddress: unknown } } };
    assert.equal(frame.request.type, 'action');
    assert.equal(frame.request.payload.vaultAddress, SUB);
    assert.deepEqual(frame.request.payload.signature, signL1Action(frame.request.payload.action, frame.request.payload.nonce, ENTROPY_KEY, true, SUB));
    socket.push({ channel: 'post', data: { id: frame.id, response: { type: 'action', payload: { status: 'ok', response: { type: 'order', data: { statuses: [{ filled: { totalSz: '0.5', avgPx: '100.2' } }] } } } } } });
    const outcome = await pending;
    assert.equal(outcome.kind, 'done');
    assert.equal(h.sent.length, 0, '没有再走 HTTP');
  } finally { stream.close(); }
});

test('阶段 2：xyz 独立账户 vs 主 entropy 账户独立鉴权、独立签名且不共用 nonce 序列', async () => {
  const XYZ_ADDR = '0x00000000000000000000000000000000000000ef';
  const XYZ_PK = '0x' + '33'.repeat(32);
  const XYZ_SPEC = market('xyz', 4, { coin: 'xyz:NVDA' });
  const sentBodies: { url: string; body: Record<string, unknown> }[] = [];
  const fetchImpl = async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>;
    sentBodies.push({ url, body });
    if (url === EXCHANGE) return filled('0.5', '100.2');
    if (body.type === 'perpDexs') return json([null, { name: 'xyz' }, { name: ENTROPY_ENDPOINTS.dex }]);
    if (body.type === 'userRole') {
      const user = String(body.user ?? '').toLowerCase();
      return json({ role: 'agent', data: { user: user === addressOf(XYZ_PK).toLowerCase() ? XYZ_ADDR : ADDRESS } });
    }
    if (body.type === 'extraAgents') {
      const user = String(body.user ?? '').toLowerCase();
      const agent = user === XYZ_ADDR ? addressOf(XYZ_PK) : addressOf(ENTROPY_KEY);
      return json([{ address: agent, name: 'offline', validUntil: 4_102_444_800_000 }]);
    }
    return json({});
  };
  let clk = T0;
  let nEnt = 0, nXyz = 0;
  const ioTrader = createEntropyTrader({ key: { address: ADDRESS, privateKey: ENTROPY_KEY }, dex: 'io', nextNonce: () => T0 + 100 + (++nEnt), fetchImpl, now: () => clk });
  const xyzTrader = createEntropyTrader({ key: { address: XYZ_ADDR, privateKey: XYZ_PK }, dex: 'xyz', nextNonce: () => T0 + 5000 + (++nXyz), fetchImpl, now: () => clk });

  const [rIo, rXyz] = await Promise.all([
    ioTrader.place(order(IO, 7001), signalFor),
    xyzTrader.place(order(XYZ_SPEC, 7002), signalFor),
  ]);
  assert.equal(rIo.kind, 'done');
  assert.equal(rXyz.kind, 'done');
  const exchanges = sentBodies.filter(x => x.url === EXCHANGE).map(x => x.body as { nonce: number; signature: unknown; action: PackValue });
  assert.equal(exchanges.length, 2);
  const ioEx = exchanges.find(b => b.nonce === T0 + 101)!;
  const xyzEx = exchanges.find(b => b.nonce === T0 + 5001)!;
  assert.deepEqual(ioEx.signature, signL1Action(ioEx.action, ioEx.nonce, ENTROPY_KEY, true));
  assert.deepEqual(xyzEx.signature, signL1Action(xyzEx.action, xyzEx.nonce, XYZ_PK, true));
  assert.notDeepEqual(ioEx.signature, xyzEx.signature);
});

test('Entropy ALO 挂单、cancelByCloid 撤单与 queryOrderStatus 链上时间戳解析', async () => {
  const h = entropyHarness();
  const target = order(IO, 8001, { verifyIdentity: true });

  // 1. ALO 成功 resting
  h.exchange = () => json({ status: 'ok', response: { type: 'order', data: { statuses: [{ resting: { oid: 901234 } }] } } });
  const rRest = await h.trader.placeAlo!(target, signalFor);
  assert.equal(rRest.kind, 'resting');
  if (rRest.kind === 'resting') {
    assert.equal(rRest.oid, 901234);
    assert.equal(typeof rRest.sendAt, 'number');
    assert.equal(typeof rRest.ackAt, 'number');
  }
  const sentOrder = h.sent().at(-1)!.body as { action: { type: string; orders: { t: { limit: { tif: string } }; c: string }[] } };
  assert.equal(sentOrder.action.type, 'order');
  assert.equal(sentOrder.action.orders[0]!.t.limit.tif, 'Alo');
  assert.equal(sentOrder.action.orders[0]!.c, cloidOf(8001));

  // 2. ALO 触价被拒（aloRejected）与 429 限流（rateLimited）
  h.exchange = () => json({ status: 'ok', response: { type: 'order', data: { statuses: [{ error: 'Post only order would have immediately matched' }] } } });
  const rAloRej = await h.trader.placeAlo!(target, signalFor);
  assert.equal(rAloRej.kind, 'rejected');
  if (rAloRej.kind === 'rejected') assert.equal(rAloRej.aloRejected, true);

  h.exchange = () => text('rate limited', 429);
  const r429 = await h.trader.placeAlo!(target, signalFor);
  assert.equal(r429.kind, 'rejected');
  if (r429.kind === 'rejected') assert.equal(r429.rateLimited, true);

  h.exchange = () => json({ status: 'err', response: 'Too many cumulative requests sent (12000 > 10000)' }, 429);
  const r429Json = await h.trader.placeAlo!(target, signalFor);
  assert.equal(r429Json.kind, 'rejected');
  if (r429Json.kind === 'rejected') assert.equal(r429Json.rateLimited, true);

  h.exchange = () => json({ status: 'err', response: 'Too many cumulative requests sent (12000 > 10000)' }, 200);
  const r200Limit = await h.trader.placeAlo!(target, signalFor);
  assert.equal(r200Limit.kind, 'rejected');
  if (r200Limit.kind === 'rejected') assert.equal(r200Limit.rateLimited, true);

  // 3. ALO 意外成交
  h.exchange = () => filled('0.5', '100.2');
  const rFill = await h.trader.placeAlo!(target, signalFor);
  assert.equal(rFill.kind, 'filled');
  if (rFill.kind === 'filled') {
    assert.equal(rFill.filledQty, 0.5);
    assert.equal(rFill.avgPrice, 100.2);
  }

  // 4. cancelByCloid 成功、错误与 429
  h.exchange = () => json({ status: 'ok', response: { type: 'cancel', data: { statuses: ['success'] } } });
  const cOk = await h.trader.cancelByCloid!({ market: IO, clientId: 8001 }, signalFor);
  assert.equal(cOk.kind, 'canceled');
  const sentCancel = h.sent().at(-1)!.body as { action: { type: string; cancels: { asset: number; cloid: string }[] } };
  assert.equal(sentCancel.action.type, 'cancelByCloid');
  assert.equal(sentCancel.action.cancels[0]!.cloid, cloidOf(8001));

  h.exchange = () => json({ status: 'ok', response: { type: 'cancel', data: { statuses: [{ error: 'Order was never placed, already canceled, or filled.' }] } } });
  const cErr = await h.trader.cancelByCloid!({ market: IO, clientId: 8001 }, signalFor);
  assert.equal(cErr.kind, 'rejected');

  h.exchange = () => text('too many requests', 429);
  const c429 = await h.trader.cancelByCloid!({ market: IO, clientId: 8001 }, signalFor);
  assert.equal(c429.kind, 'rejected');
  if (c429.kind === 'rejected') assert.equal(c429.rateLimited, true);

  h.exchange = () => json({ status: 'err', response: 'Too many cumulative requests sent' }, 429);
  const c429Json = await h.trader.cancelByCloid!({ market: IO, clientId: 8001 }, signalFor);
  assert.equal(c429Json.kind, 'rejected');
  if (c429Json.kind === 'rejected') assert.equal(c429Json.rateLimited, true);

  h.exchange = () => json({ status: 'err', response: 'Rate limit exceeded' }, 200);
  const c200Limit = await h.trader.cancelByCloid!({ market: IO, clientId: 8001 }, signalFor);
  assert.equal(c200Limit.kind, 'rejected');
  if (c200Limit.kind === 'rejected') assert.equal(c200Limit.rateLimited, true);

  // 5. queryOrderStatus：返回链上挂单/终态时间戳，识别 open 与身份篡改
  const baseRow = { oid: 901234, coin: 'io:NVDA', cloid: cloidOf(8001), side: 'B', origSz: '0.5', sz: '0.5', timestamp: T0 + 210 };
  h.status = () => json({ status: 'order', order: { status: 'canceled', statusTimestamp: T0 + 780, order: baseRow } });
  const qCanceled = await h.trader.queryOrderStatus!(target, signalFor);
  assert.equal(qCanceled.kind, 'order');
  if (qCanceled.kind === 'order') {
    assert.equal(qCanceled.terminalCanceled, true);
    assert.equal(qCanceled.working, false);
    assert.equal(qCanceled.filledQty, 0);
    assert.equal(qCanceled.placeChainAt, T0 + 210);
    assert.equal(qCanceled.statusChainAt, T0 + 780);
  }

  h.status = () => json({ status: 'order', order: { status: 'open', statusTimestamp: T0 + 210, order: baseRow } });
  const qOpen = await h.trader.queryOrderStatus!(target, signalFor);
  assert.equal(qOpen.kind, 'order');
  if (qOpen.kind === 'order') {
    assert.equal(qOpen.working, true);
    assert.equal(qOpen.terminalCanceled, false);
  }

  h.status = () => json({ status: 'order', order: { status: 'canceled', statusTimestamp: T0 + 780, order: { ...baseRow, cloid: cloidOf(9999) } } });
  const qMismatch = await h.trader.queryOrderStatus!(target, signalFor);
  assert.equal(qMismatch.kind, 'unknown');

  h.status = () => json({ status: 'unknownOid' });
  const qAbsent = await h.trader.queryOrderStatus!(target, signalFor);
  assert.equal(qAbsent.kind, 'absent');
});

test('P0-1：Lighter HTTP /sendTx 仅白名单明确客户端拒单码判拒单，5xx/408/499/未知码/带 tx_hash 均保守判 unknown', async () => {
  // 1) 必须保守判 unknown 并作废 nonce 缓存的场景
  const unknownCases: Array<[string, () => Response]> = [
    ['HTTP 200 code=500', () => json({ code: 500, message: 'internal error' }, 200)],
    ['HTTP 200 code=502', () => json({ code: 502, message: 'bad gateway' }, 200)],
    ['HTTP 200 code=503', () => json({ code: 503, message: 'service unavailable' }, 200)],
    ['HTTP 200 code=504', () => json({ code: 504, message: 'gateway timeout' }, 200)],
    ['HTTP 200 code=408', () => json({ code: 408, message: 'request timeout' }, 200)],
    ['HTTP 200 code=499', () => json({ code: 499, message: 'client closed' }, 200)],
    ['HTTP 200 code=30000', () => json({ code: 30000, message: 'unknown server code' }, 200)],
    ['HTTP 408 + client code 21104', () => json({ code: 21104, message: 'timeout' }, 408)],
    ['HTTP 499 + client code 21104', () => json({ code: 21104, message: 'closed' }, 499)],
    ['HTTP 400 + client code 21104 + tx_hash', () => json({ code: 21104, tx_hash: '0xdeadbeef', message: 'already submitted' }, 400)],
  ];
  for (const [label, answer] of unknownCases) {
    const h = lighterHarness();
    h.sendAnswer = answer;
    const res = await h.trader.place(order(M7, 9101), signalFor);
    unknownOnly(res, label);
    // 验证 nonce 缓存已作废：下一笔须重新取 nextNonce
    h.sendAnswer = () => json({ code: 200 });
    h.lookups.push(orders(lighterOrder(9102, 'filled', '0.5', '50')));
    const next = await h.trader.place(order(M7, 9102), signalFor);
    assert.equal(next.kind, 'done', `${label} 后下一笔应成功`);
    assert.equal(h.calls.filter(c => c.kind === 'nextNonce').length, 2, `${label} 后必须重取 nextNonce`);
  }

  // 2) 白名单明确客户端拒单（20000..28999 或 400/422/429，无 tx_hash，HTTP < 500 且非 408/499）判确定零成交
  for (const [status, code] of [[400, 21104], [200, 21104], [400, 400], [422, 422], [429, 429]] as const) {
    const h = lighterHarness();
    h.sendAnswer = () => json({ code, message: 'invalid nonce' }, status);
    const res = await h.trader.place(order(M7, 9110), signalFor);
    assert.equal(res.kind, 'done', `HTTP ${status} code=${code} 应判确定拒单`);
    assert.equal(res.filledQty, 0);
  }
});

test('P1-2：Lighter REST lookup 先核对身份与重号再判状态，明确区分 absent 与 unknown', async () => {
  // 1) 非终态订单但身份不符（方向错）-> 必须先触发 verifyIdentity 报 conflict=true，而非误报 absent
  const hMismatch = lighterHarness();
  hMismatch.fallback = orders({
    ...lighterOrder(9201, 'open', '0', '0'),
    is_ask: true, // 原单 buy -> 期望 is_ask=false
    initial_base_amount: '0.5',
    owner_account_index: ACCOUNT,
  });
  const resMismatch = await hMismatch.trader.resolve(order(M7, 9201, { verifyIdentity: true }), T0, signalFor);
  unknownOnly(resMismatch, '非终态订单身份不符');
  if (resMismatch.kind === 'unknown') {
    assert.equal(resMismatch.conflict, true);
    assert.match(resMismatch.reason, /与原账户、市场或委托不符/);
  }

  // 2) 同 client_order_index 出现多笔重复订单行 -> 报 conflict=true，严禁静默取首条
  const hDup = lighterHarness();
  hDup.fallback = orders(
    lighterOrder(9202, 'filled', '0.5', '50'),
    lighterOrder(9202, 'canceled', '0', '0'),
  );
  const resDup = await hDup.trader.resolve(order(M7, 9202, { verifyIdentity: true }), T0, signalFor);
  unknownOnly(resDup, '重复 client_order_index');
  if (resDup.kind === 'unknown') {
    assert.equal(resDup.conflict, true);
    assert.match(resDup.reason, /多笔同自编号/);
  }

  // 3) 未知非标准状态 -> 报 unknown（active=true），绝不误报 absent
  const hUnknownStatus = lighterHarness();
  hUnknownStatus.fallback = orders(lighterOrder(9203, 'queued-mystery', '0', '0'));
  const resUnknownStatus = await hUnknownStatus.trader.resolve(order(M7, 9203), T0, signalFor);
  unknownOnly(resUnknownStatus, '未知状态');
  if (resUnknownStatus.kind === 'unknown') assert.equal(resUnknownStatus.active, true);

  // 4) 确实无匹配行 -> 报 absent
  const hAbsent = lighterHarness();
  hAbsent.fallback = orders(lighterOrder(9999, 'filled', '0.5', '50'));
  absentOnly(await hAbsent.trader.resolve(order(M7, 9204), T0, signalFor), '无匹配行');
});

test('DEX 原号反证：Lighter WS 数量与终态矛盾不得唤醒成交或挂单缓存', async t => {
  const sock = makeMockSocket();
  const stream = new LighterPrivateStream({
    venue: 'lighter', accountIndex: ACCOUNT, connect: () => sock, now: () => T0,
    signer: async () => ({ signCreateOrder: () => assert.fail('查单无需发单签名'), createAuthToken: () => 'fake' }),
  });
  t.after(() => stream.close());
  stream.start();
  sock.triggerOpen();
  await new Promise(resolve => setImmediate(resolve));
  const spec = { owner_account_index: ACCOUNT, initial_base_amount: '0.5', is_ask: false };
  sock.push({ type: 'subscribed/account_all_orders', channel: `account_all_orders:${ACCOUNT}`, orders: {
    '7': [lighterOrder(6111, 'filled', '0', '0', spec), lighterOrder(6112, 'rejected', '0.1', '10', spec),
      lighterOrder(6113, 'canceled', '0', '10', spec), lighterOrder(6114, 'canceled', '0.1', '10', spec)],
  } });
  for (const id of [6111, 6112, 6113]) {
    assert.equal(stream.getRecent(id), null);
    assert.equal(stream.getLiveOrder(id), null);
  }
  assert.equal(stream.getLiveOrder(6114)?.filledQty, 0.1);
  assert.equal(stream.getRecent(6114)?.outcome.kind, 'done');
});

test('P1-3：Lighter WS 事件校验 ownerAccountIndex/isAsk/initialBaseAmount 且 prepareWait 禁命中发单前 recent 历史回放', async t => {
  const sock = makeMockSocket();
  let clock = T0;
  const signer = async (): Promise<LighterSigner> => ({
    signCreateOrder: input => ({ txType: 14, txInfo: JSON.stringify({ cid: input.clientOrderIndex, nonce: input.nonce }), txHash: '0x1' }),
    createAuthToken: d => `t-${d}`,
  });
  const priv = new LighterPrivateStream({
    venue: 'lighter',
    accountIndex: ACCOUNT,
    connect: () => sock,
    signer,
    now: () => clock,
  });
  t.after(() => priv.close());
  priv.start();
  sock.triggerOpen();
  await new Promise(resolve => setImmediate(resolve));

  // 1) 发单前 subscribed/account_all_orders 回放已包含同 clientId=9301 的历史终态订单：
  //    prepareWait 绝不能命中发单前 recent，应继续等待本次真实回报或回退 REST！
  sock.push({
    type: 'subscribed/account_all_orders',
    channel: `account_all_orders:${ACCOUNT}`,
    orders: {
      '7': [{
        order_index: 1, client_order_index: 9301, market_index: 7, owner_account_index: ACCOUNT,
        is_ask: false, initial_base_amount: '0.5', status: 'filled', filled_base_amount: '0.5', filled_quote_amount: '50',
      }],
    },
  });

  let restLookups = 0;
  const trader = createLighterTrader({
    venue: 'lighter',
    key: { accountIndex: ACCOUNT, apiKeyIndex: 5, privateKey: LIGHTER_KEY },
    now: () => clock,
    signer,
    privateStream: priv,
    wsWaitMs: 25,
    wsSendTx: false,
    fetchImpl: async url => {
      if (url.includes('/nextNonce')) return json({ code: 200, nonce: 70 });
      if (url.includes('/sendTx')) return json({ code: 200 });
      if (url.includes('/accountOrders')) {
        restLookups++;
        return json({
          code: 200,
          orders: [{
            ...lighterOrder(9301, 'canceled', '0', '0'),
            owner_account_index: ACCOUNT,
            is_ask: false,
            initial_base_amount: '0.5',
          }],
        });
      }
      return json({ code: 200, orders: [] });
    },
  });

  const r1 = await trader.place(order(M7, 9301, { verifyIdentity: true }), signalFor);
  assert.equal(r1.kind, 'done');
  assert.equal(r1.filledQty, 0, '严禁直接命中发单前 recent 里的旧 filled=0.5 订单');
  assert.ok(restLookups >= 1, '忽略发单前 recent 后应正常回退 REST 核对');

  // 2) verifyIdentity=true 下收到身份不符的 WS 事件（is_ask 相反 / 缺少 initial_base_amount / 错 owner）：
  //    WS 不得采信，必须回退 REST！
  const p2 = trader.place(order(M7, 9302, { verifyIdentity: true }), signalFor);
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  sock.push({
    type: 'update/account_all_orders',
    channel: `account_all_orders:${ACCOUNT}`,
    orders: {
      '7': [{
        order_index: 2, client_order_index: 9302, market_index: 7, owner_account_index: ACCOUNT,
        is_ask: true, // 方向不符！
        initial_base_amount: '0.5',
        status: 'filled', filled_base_amount: '0.5', filled_quote_amount: '50',
      }],
    },
  });
  const r2 = await p2;
  // REST 只返回 9301，9302 查不到 -> absent -> unknown（绝不能采信方向错配的 WS 成交！）
  unknownOnly(r2, 'verifyIdentity=true 收到错配 WS 事件时必须拒绝采信');

  // 3) verifyIdentity=true 下收到全字段一致的 WS 事件 -> 正常秒确认
  const p3 = trader.place(order(M7, 9303, { verifyIdentity: true }), signalFor);
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  sock.push({
    type: 'update/account_all_orders',
    channel: `account_all_orders:${ACCOUNT}`,
    orders: {
      '7': [{
        order_index: 3, client_order_index: 9303, market_index: 7, owner_account_index: ACCOUNT,
        is_ask: false,
        initial_base_amount: '0.5',
        status: 'filled', filled_base_amount: '0.5', filled_quote_amount: '50',
      }],
    },
  });
  const r3 = await p3;
  assert.equal(r3.kind, 'done');
  assert.equal(r3.filledQty, 0.5);
  assert.equal(r3.confirmSource, 'ws');
});

test('P1-5：LighterPrivateStream 已连未订阅超时 15s 与 !subscribed 收到非鉴权错误均主动 drop() 重连', async t => {
  class FakePrivateSocket implements SocketLike {
    readyState = 0;
    onopen: ((event: unknown) => void) | null = null;
    onmessage: ((event: { data: unknown }) => void) | null = null;
    onclose: ((event: unknown) => void) | null = null;
    onerror: ((event: unknown) => void) | null = null;
    sent: unknown[] = [];
    closed = false;
    open() { this.readyState = 1; this.onopen?.({}); }
    push(msg: unknown) { this.onmessage?.({ data: JSON.stringify(msg) }); }
    send(data: string) { this.sent.push(JSON.parse(data)); }
    close() { this.closed = true; this.readyState = 3; this.onclose?.({}); }
  }
  let clock = T0;
  const sockets: FakePrivateSocket[] = [];
  const priv = new LighterPrivateStream({
    venue: 'lighter',
    accountIndex: ACCOUNT,
    connect: () => {
      const s = new FakePrivateSocket();
      sockets.push(s);
      return s;
    },
    signer: async () => ({
      signCreateOrder: () => ({ txType: 14, txInfo: '{}', txHash: '0x1' }),
      createAuthToken: d => `t-${d}`,
    }),
    now: () => clock,
  });
  t.after(() => priv.close());
  const tickPriv = () => (priv as unknown as { tick(): void }).tick();

  // 1) 建连后持续收到 ping/pong 但超过 15s 未收到 subscribed -> tick() 必须 drop() 触发重连
  priv.start();
  const s1 = sockets[0]!;
  s1.open();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(priv.status().connected, true);
  assert.equal(priv.status().subscribed, false);
  // 10s 时收到 ping 刷新 lastMessageAt，不该重置 subscribeRequestedAt
  clock += 10_000;
  s1.push({ type: 'ping' });
  tickPriv();
  assert.equal(s1.closed, false, '10s 时未满 15s 订阅超时');
  // 再过 6s（累计 16s > 15s）-> 触发订阅超时 drop()
  clock += 6_000;
  tickPriv();
  assert.equal(s1.closed, true, '已连未订阅超 15s 即使有 ping 也必须主动断开重连');
  assert.match(priv.status().lastError ?? '', /订阅超时/);

  // 2) !subscribed 期间收到非鉴权类错误（如 already subscribed / 协议错误）-> 立即 drop() 断开并计重连，不死锁
  const sockets2: FakePrivateSocket[] = [];
  const priv2 = new LighterPrivateStream({
    venue: 'lighter',
    accountIndex: ACCOUNT,
    connect: () => {
      const s = new FakePrivateSocket();
      sockets2.push(s);
      return s;
    },
    signer: async () => ({
      signCreateOrder: () => ({ txType: 14, txInfo: '{}', txHash: '0x1' }),
      createAuthToken: d => `t-${d}`,
    }),
    now: () => clock,
  });
  t.after(() => priv2.close());
  priv2.start();
  const s2 = sockets2[0]!;
  s2.open();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(priv2.status().connected, true);
  assert.equal(priv2.status().subscribed, false);
  s2.push({ type: 'error', error: { code: 20011, message: 'already subscribed' } });
  assert.equal(s2.closed, true, '!subscribed 期间收到非鉴权错误必须主动断开重连，不能死锁在 connected=true/subscribed=false');
  assert.equal(priv2.status().connected, false);
  assert.equal(priv2.status().reconnects, 1);
});

test('R3 P0-6：Entropy HTTP 5xx/408/499 错误体、429 成功体与矛盾项一律判 unknown，禁止误判零成交', async () => {
  const h = entropyHarness();
  const M_IO = IO;
  let cid = T0 + 10_000;

  // 1) place() / placeBatch() / placeAlo() / cancelByCloid() 遇 HTTP 500/502/504/408/499 + { status: 'err' } 全返 unknown
  for (const code of [500, 502, 504, 408, 499]) {
    h.exchange = () => json({ status: 'err', response: `upstream ${code}` }, code);
    const p = await h.trader.place(order(M_IO, ++cid), signalFor);
    assert.equal(p.kind, 'unknown', `place HTTP ${code} + status:err 必须返回 unknown`);

    const batch = await h.trader.placeBatch!([order(M_IO, ++cid)], signalFor);
    assert.equal(batch[0]!.kind, 'unknown', `placeBatch HTTP ${code} + status:err 必须返回 unknown`);

    const alo = await h.trader.placeAlo!(order(M_IO, ++cid), signalFor);
    assert.equal(alo.kind, 'unknown', `placeAlo HTTP ${code} + status:err 必须返回 unknown`);

    const cancel = await h.trader.cancelByCloid!({ market: M_IO, clientId: ++cid }, signalFor);
    assert.equal(cancel.kind, 'unknown', `cancelByCloid HTTP ${code} + status:err 必须返回 unknown`);
  }

  // 2) HTTP 429 但 JSON 含 status:'ok' / filled / resting 活单痕迹 -> 必须返回 unknown
  h.exchange = () => json({ status: 'ok', response: { type: 'order', data: { statuses: [{ filled: { totalSz: '0.5', avgPx: '100', oid: 88 } }] } } }, 429);
  assert.equal((await h.trader.place(order(M_IO, ++cid), signalFor)).kind, 'unknown', '429 + status:ok 含成交痕迹不得误判拒绝');
  assert.equal((await h.trader.placeAlo!(order(M_IO, ++cid), signalFor)).kind, 'unknown', '429 + status:ok placeAlo 须返 unknown');

  // 3) HTTP 200 单项同时含 error 与 filled/resting 矛盾字段 -> 必须返回 unknown
  for (const contradictory of [
    { error: 'rate limit', filled: { totalSz: '0.5', avgPx: '100', oid: 91 } },
    { error: 'ambiguous', resting: { oid: 92 } },
    { filled: { totalSz: '0.5', avgPx: '100', oid: 93 }, resting: { oid: 93 } },
  ]) {
    h.exchange = () => json({ status: 'ok', response: { type: 'order', data: { statuses: [contradictory] } } }, 200);
    assert.equal((await h.trader.place(order(M_IO, ++cid), signalFor)).kind, 'unknown', `矛盾项 ${JSON.stringify(contradictory)} 须返 unknown`);
  }

  // 4) 明确客户端拒绝（400/422 无活单痕迹）仍正确识别为 done(0) / rejected
  h.exchange = () => json({ status: 'err', response: 'Order price cannot be more than 80% away from reference' }, 422);
  const rejected = await h.trader.place(order(M_IO, ++cid), signalFor);
  assert.equal(rejected.kind, 'done');
  assert.equal(rejected.kind === 'done' ? rejected.filledQty : -1, 0);
});

test('R3 P1-15 & P1-16：Lighter poll() 保留 active/conflict 反证、lookup() 拒绝坏行、WS 同帧重号回退 REST conflict', async () => {
  // 1) poll() 首轮见 active，次轮遇空页或 HTTP 500：不得被覆盖为 absent/无 active
  {
    const h = lighterHarness();
    h.lookups.push(
      orders(lighterOrder(3001, 'open', '0', '50')),
      orders(),
    );
    const res = await h.trader.resolve(order(M7, 3001), T0, signalFor);
    assert.equal(res.kind, 'unknown');
    assert.equal(res.kind === 'unknown' ? res.active : false, true, '首轮 active 后次轮空页仍须保留 active:true');
  }
  {
    const h = lighterHarness();
    h.lookups.push(
      orders(lighterOrder(3002, 'open', '0', '50')),
      () => text('Internal Error', 500),
    );
    const res = await h.trader.resolve(order(M7, 3002), T0, signalFor);
    assert.equal(res.kind, 'unknown');
    assert.equal(res.kind === 'unknown' ? res.active : false, true, '首轮 active 后次轮 HTTP 500 仍须保留 active:true');
  }

  // 2) poll() 首轮见 conflict（重复 client_order_index）：立即返回 conflict:true 不被次轮空页冲掉
  {
    const h = lighterHarness();
    h.lookups.push(
      orders(lighterOrder(3003, 'filled', '0.5', '50'), lighterOrder(3003, 'filled', '0.5', '50')),
      orders(),
    );
    const res = await h.trader.resolve(order(M7, 3003), T0, signalFor);
    assert.equal(res.kind, 'unknown');
    assert.equal(res.kind === 'unknown' ? res.conflict : false, true, '首轮 conflict 须立即返回 conflict:true');
    assert.equal(h.count('accountOrders'), 1, '见 conflict 立即停止轮询');
  }

  // 3) lookup() 遇到缺少/非法 client_order_index 的坏行：返回 unknown 绝不静默跳过误判 absent
  {
    const h = lighterHarness();
    h.fallback = () => json({ code: 200, orders: [{ market_index: 7, status: 'filled', filled_base_amount: '0.5' }] });
    const res = await h.trader.resolve(order(M7, 3004), T0, signalFor);
    assert.equal(res.kind, 'unknown', '缺少 client_order_index 的坏行须抛错转 unknown 而非 absent');
  }

  // 4) LighterPrivateStream 同帧两条记录共享同一 client_order_index：不入 recent 缓存、唤醒 waiter(null) 走 REST 查出 conflict
  {
    let clock = T0;
    let mono = 10_000;
    const sockets: FakeSocket[] = [];
    class FakeSocket implements SocketLike {
      readyState = 0;
      onopen: ((e: unknown) => void) | null = null;
      onmessage: ((e: { data: unknown }) => void) | null = null;
      onclose: ((e: unknown) => void) | null = null;
      onerror: ((e: unknown) => void) | null = null;
      send() {}
      close() { this.readyState = 3; this.onclose?.({}); }
      open() { this.readyState = 1; this.onopen?.({}); }
      push(v: unknown) { this.onmessage?.({ data: JSON.stringify(v) }); }
    }
    const priv = new LighterPrivateStream({
      venue: 'lighter',
      accountIndex: ACCOUNT,
      connect: () => { const s = new FakeSocket(); sockets.push(s); return s; },
      signer: async () => ({
        signCreateOrder: () => ({ txType: 14, txInfo: '{}', txHash: '0x1' }),
        createAuthToken: d => `t-${d}`,
      }),
      now: () => clock,
      monoNow: () => mono,
    });
    try {
      priv.start();
      const sock = sockets[0]!;
      sock.open();
      await new Promise(resolve => setImmediate(resolve));
      sock.push({ type: 'subscribed/account_all_orders', channel: `account_all_orders:${ACCOUNT}`, orders: {} });
      const waiter = priv.prepareWait(4001);
      const waitP = waiter.wait(5_000, signalFor);
      sock.push({
        type: 'update/account_all_orders',
        channel: `account_all_orders:${ACCOUNT}`,
        orders: {
          '7': [
            { client_order_index: 4001, market_index: 7, status: 'filled', filled_base_amount: '0.5', filled_quote_amount: '50', is_ask: false, reduce_only: false },
            { client_order_index: 4001, market_index: 7, status: 'open', filled_base_amount: '0', filled_quote_amount: '0', is_ask: false, reduce_only: false },
          ],
        },
      });
      const waited = await waitP;
      assert.equal(waited, null, 'WS 同帧重号须返回 null 回退 REST，禁止把首条填单当权威缓存');
      assert.equal((priv as unknown as { recent: Map<number, unknown> }).recent.has(4001), false, '同帧重号不得留在 recent 缓存中');
    } finally {
      priv.close();
    }
  }
});

test('R3 P2-13 & P2-14：queryOrderStatus fail-closed + scheduledCancel、Lighter 精度/步长校验与单调时钟防回拨', async () => {
  // 1) Entropy queryOrderStatus：未识别状态 fail-closed (working: true)；scheduledCancel 识别为终态撤单
  const h = entropyHarness();
  h.status = () => json({ status: 'order', order: { status: 'mysteryExchangeState', order: { coin: 'io:NVDA', oid: 501, sz: '0.5', origSz: '0.5', timestamp: T0 }, statusTimestamp: T0 + 10 } });
  const unkStatus = await h.trader.queryOrderStatus!(order(IO, T0 + 501), signalFor);
  assert.equal(unkStatus.kind, 'order');
  assert.equal(unkStatus.kind === 'order' ? unkStatus.working : false, true, '未识别状态必须按 working:true fail-closed 处理');

  h.status = () => json({ status: 'order', order: { status: 'scheduledCancel', order: { coin: 'io:NVDA', oid: 502, sz: '0.5', origSz: '0.5', timestamp: T0 }, statusTimestamp: T0 + 20 } });
  const schedStatus = await h.trader.queryOrderStatus!(order(IO, T0 + 502), signalFor);
  assert.equal(schedStatus.kind, 'order');
  assert.equal(schedStatus.kind === 'order' ? schedStatus.working : true, false);
  assert.equal(schedStatus.kind === 'order' ? schedStatus.terminalCanceled : false, true);
  const schedResolve = await h.trader.resolve(order(IO, T0 + 502), T0, signalFor);
  assert.equal(schedResolve.kind, 'done');
  assert.equal(schedResolve.kind === 'done' ? schedResolve.filledQty : -1, 0);

  // 2) Lighter place() 缺失 sizeDecimals/priceDecimals 或步长舍入偏离 > 1e-4 时拒发（notSent: true）
  const lh = lighterHarness();
  const noDec = market('lighter', 7, { sizeDecimals: null });
  const noDecRes = await lh.trader.place(order(noDec, 6001), signalFor);
  assert.equal(noDecRes.kind, 'done');
  assert.equal(noDecRes.kind === 'done' ? noDecRes.notSent : false, true, '缺失精度规格须返回 notSent:true');
  assert.equal(lh.count('sendTx'), 0);

  const coarse = market('lighter', 7, { sizeDecimals: 0, priceDecimals: 2 });
  const stepDriftRes = await lh.trader.place(order(coarse, 6002, { qty: 1.4 }), signalFor);
  assert.equal(stepDriftRes.kind, 'done');
  assert.equal(stepDriftRes.kind === 'done' ? stepDriftRes.notSent : false, true, '步长舍入偏离超 1e-4 须拒发返回 notSent:true');
  assert.equal(lh.count('sendTx'), 0);

  // 3) Lighter token() 在墙钟回拨 300s 后仍按单调时钟正常续期，不被拖延
  let wall = T0, mono = 50_000, tokenBuilds = 0;
  const monoTrader = createLighterTrader({
    venue: 'lighter',
    key: { accountIndex: ACCOUNT, apiKeyIndex: 5, privateKey: LIGHTER_KEY },
    now: () => wall,
    monoNow: () => mono,
    signer: async () => ({
      signCreateOrder: () => ({ txType: 14, txInfo: '{}', txHash: '0x1' }),
      createAuthToken: () => `tok-${++tokenBuilds}`,
    }),
    fetchImpl: async () => json({ code: 200, orders: [] }),
  });
  await monoTrader.resolve(order(M7, 6010), wall, signalFor);
  assert.equal(tokenBuilds, 1);
  // 墙钟大幅回拨 -300s，同时单调时钟前进 51 分钟（超 50m AUTH_RENEW_MS 续期阈值）-> 必须续期！
  wall -= 300_000;
  mono += 51 * 60_000;
  await monoTrader.resolve(order(M7, 6011), wall, signalFor);
  assert.equal(tokenBuilds, 2, '墙钟回拨后仍应按单调时钟正常续期 auth token');
});

test('#273 外层 err 不得覆盖内层成交、挂单或撤单成功证据', async t => {
  const socket = makeMockSocket();
  const stream = new EntropyExecStream({ connect: () => socket, now: () => T0 });
  t.after(() => stream.close());
  let response: unknown;
  let code: number | null = 200;
  const trader = createEntropyTrader({ key: { address: ADDRESS, privateKey: ENTROPY_KEY }, now: () => T0, execStream: stream,
    fetchImpl: async (url, init) => {
      const { type } = JSON.parse(String(init.body));
      if (type === 'perpDexs') return json([null, { name: 'io' }]);
      if (url === EXCHANGE) {
        assert.notEqual(code, null);
        return json(response, code!);
      }
      return agentResponse(type, ADDRESS) ?? assert.fail('意外读取');
    },
  });
  let id = 9000;
  async function receive<T>(promise: Promise<T>) {
    if (code === null) {
      await new Promise(resolve => setImmediate(resolve));
      const frame = JSON.parse(socket.sent.at(-1)!);
      socket.push({ channel: 'post', data: { id: frame.id, response: { type: 'action', payload: response } } });
    }
    return promise;
  }
  for (code of [200, 400, 422, 429, null]) {
    if (code === null) { stream.start(); socket.triggerOpen(); }
    for (const item of [{ filled: { totalSz: '0.5', avgPx: '100' } }, { resting: { oid: 123 } }]) {
      response = { status: 'err', response: { type: 'order', data: { statuses: [item] } } };
      assert.equal((await receive(trader.place(order(IO, ++id), signalFor))).kind, 'unknown');
      assert.equal((await receive(trader.placeAlo!(order(IO, ++id), signalFor))).kind, 'unknown');
      response = { status: 'err', response: { type: 'order', data: { statuses: [{ error: 'invalid' }, item] } } };
      const batch = await receive(trader.placeBatch!([order(IO, ++id), order(IO, ++id)], signalFor));
      assert.deepEqual(batch.map(row => row.kind), ['unknown', 'unknown']);
    }
    response = { status: 'err', response: { type: 'cancel', data: { statuses: ['success'] } } };
    assert.equal((await receive(trader.cancelByCloid!({ market: IO, clientId: ++id }, signalFor))).kind, 'unknown');
    response = { status: 'err', response: 'explicit refusal' };
    assert.equal((await receive(trader.placeAlo!(order(IO, ++id), signalFor))).kind, 'rejected');
  }
});
