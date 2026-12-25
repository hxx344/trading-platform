// Monitor M-5a: the workbench's execution service (depth / exit / fx) inside the perpetual collector, and its routes. The
// service's own rules are the workbench's tests (test/perpetual/*.test.mjs); these cover what this service adds.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPerpetualMonitor, type PerpetualOptions } from '../src/monitor/perpetual.ts';
import { NodeWebSocket } from '../src/vendor/perpetual-depth.mjs';
import { createPerpetualOptions, expectInspectionRefused as refused, jsonResponse as json, until, withPerpetualHttpPair } from './helpers/monitor-perpetual.ts';
test('NodeWebSocket：ws 兼容（文本帧与二进制帧都交付可 String() 解码的 Buffer，超过 8 MB 断开）', () => {
  const original = globalThis.WebSocket;
  type Record = { url: string; binaryType: string; listeners: Map<string, (event: { data?: unknown; code?: number }) => void>; sent: string[]; closed: number };
  const created: Record[] = [];
  class Fake {
    record: Record = { url: '', binaryType: 'blob', listeners: new Map(), sent: [], closed: 0 };
    readyState = 0;
    constructor(url: string) { this.record.url = url; created.push(this.record); }
    set binaryType(value: string) { this.record.binaryType = value; }
    addEventListener(type: string, listener: (event: { data?: unknown; code?: number }) => void) { this.record.listeners.set(type, listener); }
    send(data: string) { this.record.sent.push(data); }
    close() { this.record.closed++; throw new Error('already closed'); }
  }
  globalThis.WebSocket = Fake as unknown as typeof WebSocket;
  try {
    const socket = new NodeWebSocket('wss://example.test/stream');
    const seen: string[] = [];
    socket.on('open', () => seen.push('open'));
    socket.on('message', data => seen.push(String(data)));
    socket.on('close', () => seen.push('close'));
    const record = created[0]!;
    record.listeners.get('open')!({});
    record.listeners.get('message')!({ data: '{"type":"ping"}' });
    record.listeners.get('message')!({ data: new TextEncoder().encode('{"feed":"book_snapshot"}').buffer });
    socket.send('{"type":"pong"}');
    socket.terminate();
    socket.terminate();
    assert.deepEqual([record.url, record.binaryType, seen, record.sent, record.closed],
      ['wss://example.test/stream', 'arraybuffer', ['open', '{"type":"ping"}', '{"feed":"book_snapshot"}', 'close'], ['{"type":"pong"}'], 1], '关闭出错不外抛，close 只一次');

    const big = new NodeWebSocket('wss://example.test/big');
    const events: string[] = [];
    big.on('error', () => events.push('error'));
    big.on('message', () => events.push('message'));
    big.on('close', () => events.push('close'));
    created[1]!.listeners.get('message')!({ data: new ArrayBuffer(8 * 1024 * 1024 + 1) });
    assert.deepEqual(events, ['error', 'close'], '超过 8 MB 的消息不交付');
  } finally { globalThis.WebSocket = original; }
});

/** Binance and Bybit with one BTCUSDT quote each, pushed once their sockets open; public REST books answered from memory. */
function venues() {
  const requests: string[] = [];
  const fetchImpl = async (url: string) => {
    requests.push(url);
    const now = Date.now();
    if (url.includes('fapi.binance.com/fapi/v1/depth')) return json({ E: now, bids: [['100', '500']], asks: [['101', '500']] });
    if (url.includes('api.bybit.com/v5/market/orderbook')) return json({ retCode: 0, result: { s: 'BTCUSDT', ts: now, b: [['102', '500']], a: [['103', '500']] } });
    if (url.includes('api.gateio.ws/api/v4/spot/order_book')) return json({ update: now, bids: [['0.9995', '1000']], asks: [['1.0005', '1000']] });
    throw new Error('offline');
  };
  return { options: createPerpetualOptions({ fetchImpl: fetchImpl as PerpetualOptions['fetchImpl'], depthVerify: { intervalMs: 25 } }), requests };
}
const legs = { long: { exchange: 'binance', symbol: 'BTCUSDT' }, short: { exchange: 'bybit', symbol: 'BTCUSDT' } };

test('采集器：运行时按需读盘口算成交价差与平仓收益；未运行 503，输入无效 400；停止后再启动换新的查询服务', async () => {
  const { options, requests } = venues();
  const perpetual = createPerpetualMonitor(options);
  try {
    assert.deepEqual(await refused(perpetual.depth({ ...legs, notional: 1000 })), [503, '合约价差采集未运行，开启后再查询盘口']);
    perpetual.start();
    await until(() => perpetual.snapshot().quotes.length === 2, '两腿报价');
    const depth = await perpetual.depth({ ...legs, notional: 1010 }) as Record<string, any>;
    assert.deepEqual([depth.complete, depth.quantity, depth.long.vwap, depth.short.vwap, depth.reasons], [true, 10, 101, 102, []]);
    assert.ok(Math.abs(depth.estimatedSpreadPct - (102 / 101 - 1) * 100) < 1e-9);
    const exit = await perpetual.exit({ ...legs, quantity: 2, entryLongPrice: 99, entryShortPrice: 104, entryFeePaid: 0, settledFunding: 0, capital: null }) as Record<string, any>;
    assert.deepEqual([exit.kind, exit.bookComplete, exit.longPnl, exit.shortPnl], ['exit', true, 2, 2], '卖出多腿于买一 100、买回空腿于卖一 103');
    assert.deepEqual((await refused(perpetual.depth({ ...legs, notional: 0 })))[0], 400);
    assert.deepEqual((await refused(perpetual.depth({ long: legs.long, short: { exchange: 'bybit', symbol: 'ETHUSDT' }, notional: 10 })))[0], 400, '不在目录中的合约');
    assert.deepEqual((await refused(perpetual.exit({ ...legs, quantity: -1, entryLongPrice: 1, entryShortPrice: 1, entryFeePaid: 0, settledFunding: 0, capital: null })))[0], 400);
    const fx = await perpetual.fx() as Record<string, any>;
    assert.deepEqual([fx.baseCurrency, fx.rates.USDC.bid, fx.rates.USDC.ask, Boolean(fx.rates.USD), typeof fx.reasons.USD], ['USDT', 0.9995, 1.0005, false, 'string'], 'USD 汇率读不到时不纳入并给原因');
    perpetual.stop();
    assert.deepEqual((await refused(perpetual.fx()))[0], 503);
    perpetual.start();
    await until(() => perpetual.snapshot().quotes.length === 2, '重启后两腿报价');
    const before = requests.length;
    assert.equal((await perpetual.depth({ ...legs, notional: 1010 }) as Record<string, any>).complete, true, '新的查询服务（旧的已停止）');
    assert.ok(requests.length > before, '缓存随旧服务清空，重新读盘口');
  } finally { perpetual.stop(); }
});

test('接口：depth / exit 用 POST、fx 用 GET；拒绝带服务的原因与状态；未配置 404，关闭后 423', () => withPerpetualHttpPair('tp-perpetual-depth-', venues().options, async ({ runtime, urls, cookies, call }) => {
  assert.equal((await fetch(`${urls[0]}/api/monitor/perpetual/fx`)).status, 401, '须登录');
  assert.deepEqual(await call(0, 'depth', { ...legs, notional: 1000 }), { status: 503, body: { code: 'unavailable', message: '合约价差采集未运行，开启后再查询盘口' } });
  runtime.perpetual!.start();
  await until(() => runtime.perpetual!.snapshot().quotes.length === 2, '两腿报价');
  const depth = await call(0, 'depth', { ...legs, notional: 1010 });
  assert.deepEqual([depth.status, depth.body.complete, depth.body.quantity], [200, true, 10]);
  const exit = await call(0, 'exit', { ...legs, quantity: 2, entryLongPrice: 99, entryShortPrice: 104, entryFeePaid: 0, settledFunding: 0, capital: null });
  assert.deepEqual([exit.status, exit.body.kind], [200, 'exit']);
  const invalid = await call(0, 'depth', { ...legs, notional: -5 });
  assert.deepEqual([invalid.status, invalid.body.code], [400, 'invalid_request']);
  const changed = await call(0, 'exit', { ...legs, identity: 'old', quantity: 2, entryLongPrice: 99, entryShortPrice: 104, entryFeePaid: 0, settledFunding: 0, capital: null });
  assert.deepEqual([changed.status, changed.body.code], [409, 'identity_changed']);
  const fx = await call(0, 'fx');
  assert.deepEqual([fx.status, fx.body.baseCurrency], [200, 'USDT']);
  assert.equal((await fetch(`${urls[0]}/api/monitor/perpetual/fx`, { method: 'POST', headers: { cookie: cookies[0], 'x-pa-executor': '1', 'content-type': 'application/json' }, body: '{}' })).status, 404, 'fx 只读');
  assert.equal((await call(0, 'depth')).status, 404, 'depth 不接受 GET');
  assert.deepEqual((await call(1, 'fx')).status, 404, '未配置合约价差');
  runtime.control.update('perpetual', { enabled: false, revision: 0 });
  assert.equal((await call(0, 'depth', { ...legs, notional: 1000 })).status, 423, '关闭后');
}));

test('接口：depth-verify 鉴权、停运 503、参数校验 400、后台 2 万 U 往返验证就绪、GET/未配置 404 与关闭 423', () => withPerpetualHttpPair('tp-perpetual-depth-verify-', venues().options, async ({ runtime, urls, call }) => {
  const pair = { base: 'BTC', longKey: 'binance:BTCUSDT', shortKey: 'bybit:BTCUSDT' };
  const pairKey = JSON.stringify(['BTC', 'binance:BTCUSDT', 'bybit:BTCUSDT']);

  // 401 without cookie
  assert.equal((await fetch(`${urls[0]}/api/monitor/perpetual/depth-verify`, { method: 'POST', headers: { 'x-pa-executor': '1', 'content-type': 'application/json' }, body: JSON.stringify({ pairs: [pair], notional: 20_000 }) })).status, 401);
  // 503 while stopped
  assert.equal((await call(0, 'depth-verify', { pairs: [pair], notional: 20_000 })).status, 503);

  runtime.perpetual!.start();
  await until(() => runtime.perpetual!.snapshot().quotes.length === 2, '两腿报价');

  // 400 on invalid notional or >12 pairs
  assert.equal((await call(0, 'depth-verify', { pairs: [pair], notional: 50 })).status, 400);
  assert.equal((await call(0, 'depth-verify', { pairs: Array.from({ length: 13 }, () => pair), notional: 20_000 })).status, 400);

  // 200 immediate response, then transitions to verified with roundTrip estimate on 25ms tick
  const first = await call(0, 'depth-verify', { pairs: [pair], notional: 20_000 });
  assert.equal(first.status, 200);
  assert.equal(first.body.notional, 20_000);
  assert.ok(['pending', 'verified'].includes(first.body.items[pairKey]?.status));

  let verifiedBody: Record<string, any> | null = null;
  await until(async () => {
    const res = await call(0, 'depth-verify', { pairs: [pair], notional: 20_000 });
    if (res.status === 200 && res.body.items[pairKey]?.status === 'verified') {
      verifiedBody = res.body;
      return true;
    }
    return false;
  }, 'depth-verify 后台 2 万 U 核验完成');
  assert.equal(verifiedBody!.items[pairKey].estimate.complete, true);
  assert.equal(verifiedBody!.items[pairKey].estimate.roundTrip.complete, true);

  // 404 on GET and on unconfigured instance
  assert.equal((await call(0, 'depth-verify')).status, 404);
  assert.equal((await call(1, 'depth-verify', { pairs: [pair], notional: 20_000 })).status, 404);

  // 423 when disabled
  runtime.control.update('perpetual', { enabled: false, revision: 0 });
  assert.equal((await call(0, 'depth-verify', { pairs: [pair], notional: 20_000 })).status, 423);
}));
