// Monitor M-5a: the workbench's execution service (depth / exit / fx) inside the perpetual collector, and its routes. The
// service's own rules are the workbench's tests (test/perpetual/*.test.mjs); these cover what this service adds.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPerpetualMonitor, type PerpetualOptions } from '../src/monitor/perpetual.ts';
import { createRemoteMonitor } from '../src/service/remote-monitor.ts';
import { NodeWebSocket } from '../src/vendor/perpetual-depth.mjs';
import { perpetualPriceIdentity } from '../src/vendor/perpetual-stream.mjs';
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

test('后台深度校验全链路（perpetual <-> remote-monitor）：透传超时与 reset() AbortSignal 到 readFx / readBackgroundBooks，中止后立即释放 busy', async () => {
  const now = Date.now();
  const binanceMarket = { id: 'binance:BTCUSDT', exchange: 'binance', symbol: 'BTCUSDT', base: 'BTC', quoteCurrency: 'USDT', multiplier: 1, delisting: false, delistingAt: null };
  const bybitMarket = { id: 'bybit:BTCUSDT', exchange: 'bybit', symbol: 'BTCUSDT', base: 'BTC', quoteCurrency: 'USDT', multiplier: 1, delisting: false, delistingAt: null };
  const hlMarket = { id: 'hyperliquid:BTC', exchange: 'hyperliquid', symbol: 'BTC', base: 'BTC', quoteCurrency: 'USDC', multiplier: 1, delisting: false, delistingAt: null };
  const binanceId = perpetualPriceIdentity(binanceMarket);
  const bybitId = perpetualPriceIdentity(bybitMarket);
  const hlId = perpetualPriceIdentity(hlMarket);

  let feedEmit: ((value: unknown) => void) | null = null;
  const pushSnapshot = () => {
    if (!feedEmit) return;
    feedEmit({ type: 'reset' });
    feedEmit({ type: 'catalog', exchange: 'binance', first: true, last: true, markets: [binanceMarket] });
    feedEmit({ type: 'catalog', exchange: 'bybit', first: true, last: true, markets: [bybitMarket] });
    feedEmit({ type: 'catalog', exchange: 'hyperliquid', first: true, last: true, markets: [hlMarket] });
    feedEmit({
      type: 'venues',
      connections: 3,
      venues: [
        { id: 'binance', name: 'Binance', kind: 'cex', marketCount: 1, lastMessageAt: now, error: null, reconnects: 0, lastProtocolError: null, online: true },
        { id: 'bybit', name: 'Bybit', kind: 'cex', marketCount: 1, lastMessageAt: now, error: null, reconnects: 0, lastProtocolError: null, online: true },
        { id: 'hyperliquid', name: 'Hyperliquid', kind: 'dex', marketCount: 1, lastMessageAt: now, error: null, reconnects: 0, lastProtocolError: null, online: true },
      ],
    });
    feedEmit({
      type: 'quotes',
      removed: [],
      bookTimes: [[now, now], [now, now], [now, now]],
      fundingTimes: [now, now, now],
      quotes: [
        { exchange: 'binance', symbol: 'BTCUSDT', base: 'BTC', quoteCurrency: 'USDT', bid: 100, ask: 100.1, mark: 100.05, receivedAt: now, bidAskAt: now, markAt: now, fundingAt: now, fundingRate: 0.0001, fundingIntervalHours: 8, comparable: true, historyIdentity: binanceId, last: null },
        { exchange: 'bybit', symbol: 'BTCUSDT', base: 'BTC', quoteCurrency: 'USDT', bid: 100.3, ask: 100.4, mark: 100.35, receivedAt: now, bidAskAt: now, markAt: now, fundingAt: now, fundingRate: 0.0006, fundingIntervalHours: 8, comparable: true, historyIdentity: bybitId, last: null },
        { exchange: 'hyperliquid', symbol: 'BTC', base: 'BTC', quoteCurrency: 'USDC', bid: 100.5, ask: 100.6, mark: 100.55, receivedAt: now, bidAskAt: now, markAt: now, fundingAt: now, fundingRate: 0.0008, fundingIntervalHours: 1, comparable: true, historyIdentity: hlId, last: null },
      ],
    });
  };

  let hangFx = true;
  let hangBooks = false;
  const fxSignals: AbortSignal[] = [];
  const bookSignals: AbortSignal[] = [];
  const remote = createRemoteMonitor({
    epoch: () => 'epoch-depth',
    async call<T>(op: string, input: unknown, signal?: AbortSignal): Promise<T> {
      if (op === 'monitor.perpetual.capabilities') {
        return { ok: true, value: { quotePatches: 0, backgroundBooks: 1, fundingWindows: 1 } } as T;
      }
      if (op === 'monitor.perpetual.fx') {
        if (signal) fxSignals.push(signal);
        if (hangFx) return new Promise<T>(() => {});
        return {
          ok: true,
          value: { baseCurrency: 'USDT', generatedAt: now, staleAfterMs: 180_000, rates: { USDT: { bid: 1, ask: 1, at: now, source: 'test' }, USDC: { bid: 1, ask: 1, at: now, source: 'test' } } },
        } as T;
      }
      if (op === 'monitor.perpetual.backgroundBooks') {
        if (signal) bookSignals.push(signal);
        if (hangBooks) return new Promise<T>(() => {});
        const legs = (input as { legs: { exchange: string; symbol: string }[] }).legs;
        return {
          ok: true,
          value: legs.map(leg => ({
            exchange: leg.exchange,
            symbol: leg.symbol,
            base: 'BTC',
            quoteCurrency: leg.exchange === 'hyperliquid' ? 'USDC' : 'USDT',
            source: 'test',
            sourceTime: now,
            receivedAt: now,
            transport: 'rest',
            bids: [[leg.exchange === 'binance' ? 100.0 : 100.3, 500]],
            asks: [[leg.exchange === 'binance' ? 100.1 : 100.4, 500]],
          })),
        } as T;
      }
      throw new Error(`unexpected op ${op}`);
    },
    stream(_op, _input, callbacks) {
      feedEmit = value => callbacks.data(value);
      setImmediate(pushSnapshot);
      return () => { feedEmit = null; };
    },
  }, () => now).perpetual;

  const perpetual = createPerpetualMonitor({
    exchanges: [
      { id: 'binance', name: 'Binance', kind: 'cex' },
      { id: 'bybit', name: 'Bybit', kind: 'cex' },
      { id: 'hyperliquid', name: 'Hyperliquid', kind: 'dex' },
    ],
    now: () => now,
    remote,
    depthVerify: { intervalMs: 20, timeoutMs: 60 },
    log: () => {},
  });

  try {
    perpetual.start();
    await until(() => perpetual.snapshot().quotes.length === 3, '三腿报价就绪');

    const crossPair = { base: 'BTC', longKey: 'binance:BTCUSDT', shortKey: 'hyperliquid:BTC' };
    const crossKey = JSON.stringify(['BTC', 'binance:BTCUSDT', 'hyperliquid:BTC']);
    const usdtPair = { base: 'BTC', longKey: 'binance:BTCUSDT', shortKey: 'bybit:BTCUSDT' };
    const usdtKey = JSON.stringify(['BTC', 'binance:BTCUSDT', 'bybit:BTCUSDT']);

    // 1) readFx 挂起超过 timeoutMs（60ms）：底层 signal.aborted === true 且 busy 立即释放，恢复后下一拍即可完成核验
    await perpetual.depthVerify({ pairs: [crossPair], notional: 20_000 });
    await until(() => fxSignals.length >= 1 && fxSignals[0]!.aborted, 'readFx 超时中止信号透传到底层 IPC');
    assert.equal(fxSignals[0]!.aborted, true);

    hangFx = false;
    await until(async () => (await perpetual.depthVerify({ pairs: [crossPair], notional: 20_000 })).items[crossKey]?.status === 'verified', '超时释放 busy 后下一轮复核成功');

    // 2) readBackgroundBooks 在途挂起期间触发流 reset()：不等超时即刻中止底层 signal 并释放 busy
    hangBooks = true;
    const beforeBookCalls = bookSignals.length;
    // 先 reset 清空旧缓存，再对同币种对发起挂起复核
    pushSnapshot();
    await perpetual.depthVerify({ pairs: [usdtPair], notional: 20_000 });
    await until(() => bookSignals.length > beforeBookCalls, 'readBackgroundBooks 已发出并挂起');
    const activeSignal = bookSignals.at(-1)!;
    assert.equal(activeSignal.aborted, false);

    // 流重置触发 depthVerifyService.reset()，应立即中止 activeSignal（0ms，不等 60ms 超时）并释放 busy
    hangBooks = false;
    pushSnapshot();
    assert.equal(activeSignal.aborted, true, 'reset() 立即中止在途 backgroundBooks 调用信号');

    await until(async () => (await perpetual.depthVerify({ pairs: [usdtPair], notional: 20_000 })).items[usdtKey]?.status === 'verified', 'reset() 释放 busy 后新轮次正常核验完成');
  } finally {
    perpetual.stop();
    await perpetual.settled();
  }
});
