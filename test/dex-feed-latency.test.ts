// 延时观测（docs/dexspread.md 第 55 节）：滚动样本窗、Binance 领先行情的到达延迟与时钟差、Entropy 下单连接的 ping 往返。
import test from 'node:test';
import assert from 'node:assert/strict';
import { BINANCE_FAPI_TIME, SCALP_LEAD_CLOCK_PROBE_MS, SCALP_LEAD_LAG_WINDOW_MS, createBinanceScalpFeed } from '../src/varlighter/binance-scalp-feed.ts';
import { EntropyExecStream } from '../src/varlighter/entropy-exec.ts';
import {
  HyperliquidHub, HyperliquidStream, LighterStream, type SocketLike,
} from '../src/varlighter/feeds.ts';
import { BaselineTracker, regimeStats } from '../src/varlighter/stats.ts';
import { createLatencyWindow } from '../src/varlighter/latency-window.ts';
import type { MarketSpec } from '../src/varlighter/model.ts';

class FakeSocket implements SocketLike {
  readyState = 0;
  sent: Record<string, unknown>[] = [];
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  send(data: string) { this.sent.push(JSON.parse(data)); }
  close() { this.readyState = 3; }
  open() { this.readyState = 1; this.onopen?.({}); }
  push(message: unknown) { this.onmessage?.({ data: JSON.stringify(message) }); }
}

const settle = () => new Promise(resolve => setTimeout(resolve, 15));
const market: MarketSpec = { venue: 'entropy', symbol: 'NVDA', name: 'NVDA', id: 1, coin: 'io:NVDA', mark: 100, index: 100, fundingHourly: 0, sizeDecimals: 2, priceDecimals: 2, minBase: 0.01, minQuote: 10, takerFeeBps: 0.9 };

test('滚动样本窗：分位数取法、过期样本不计、写满后覆盖最旧的', () => {
  const window = createLatencyWindow(1_000, 4);
  assert.deepEqual(window.view(0), { n: 0, min: null, p50: null, p90: null, max: null });
  for (const [time, value] of [[0, 30], [100, 10], [200, 20.04]] as const) window.add(time, value);
  window.add(250, Number.NaN);
  assert.deepEqual(window.view(300), { n: 3, min: 10, p50: 20, p90: 30, max: 30 });
  assert.deepEqual(window.view(1_050), { n: 2, min: 10, p50: 20, p90: 20, max: 20 }, '超过窗口的样本不计');
  for (const value of [1, 2, 3, 4]) window.add(1_100, value);
  assert.deepEqual(window.view(1_100), { n: 4, min: 1, p50: 3, p90: 4, max: 4 }, '容量 4：只剩最新的 4 个');
  window.clear();
  assert.equal(window.view(1_100).n, 0);
});

test('Binance 领先行情：到达延迟按消息里的交易所时刻统计，时钟差取往返最短的一次探测', async () => {
  let clock = Date.parse('2026-12-04T12:00:00Z');
  let timeMode: 'ok' | 'slow' | 'bad' | 'hang' = 'ok';
  let release: (() => void) | null = null;
  const timeCalls: number[] = [];
  const sockets: FakeSocket[] = [];
  const feed = createBinanceScalpFeed({
    now: () => clock,
    monoNow: () => clock,
    stopSignal: new AbortController().signal,
    fetchImpl: (async url => {
      if (String(url) !== BINANCE_FAPI_TIME) {
        return Response.json({ symbols: [{ symbol: 'NVDAUSDT', baseAsset: 'NVDA', quoteAsset: 'USDT', marginAsset: 'USDT', contractType: 'TRADIFI_PERPETUAL', underlyingType: 'EQUITY', status: 'TRADING' }] });
      }
      timeCalls.push(clock);
      if (timeMode === 'bad') return Response.json({ code: -1 });
      if (timeMode === 'hang') {
        await new Promise<void>(resolve => { release = resolve; });
        return Response.json({ code: -1 });
      }
      // Binance 时钟比本机快 25 毫秒；请求去程与回程各占一半。
      const half = timeMode === 'slow' ? 200 : 10;
      clock += half;
      const serverTime = clock + 25;
      clock += half;
      return Response.json({ serverTime });
    }) as typeof fetch,
    connect: () => {
      const socket = new FakeSocket();
      const send = socket.send.bind(socket);
      socket.send = data => {
        send(data);
        const request = JSON.parse(data);
        if (request.method === 'LIST_SUBSCRIPTIONS') socket.push({ id: request.id, result: ['nvdausdt@bookTicker'] });
      };
      sockets.push(socket);
      return socket;
    },
  });
  try {
    feed.setEntropyMarkets([market]);
    feed.start();
    await settle();
    assert.deepEqual(timeCalls, [], '没连上行情之前不探测时钟');
    const socket = sockets[0]!;
    socket.open();
    assert.deepEqual(feed.status().lag, {
      windowMs: SCALP_LEAD_LAG_WINDOW_MS,
      rawMs: { n: 0, min: null, p50: null, p90: null, max: null },
      clock: null,
      clockError: null,
      adjustedMs: null,
      exchangeQueueMs: { n: 0, min: null, p50: null, p90: null, max: null },
      wireRawMs: { n: 0, min: null, p50: null, p90: null, max: null },
      wireAdjustedMs: null,
    });

    // 撮合时刻 T 优先于事件时刻 E；没有时刻、时刻离谱、买卖倒挂的消息不计。
    socket.push({ e: 'bookTicker', s: 'NVDAUSDT', b: '150.10', a: '150.12', T: clock - 40, E: clock - 5 });
    socket.push({ e: 'bookTicker', s: 'NVDAUSDT', b: '150.11', a: '150.13', E: String(clock - 60) });
    socket.push({ e: 'bookTicker', s: 'NVDAUSDT', b: '150.12', a: '150.14' });
    socket.push({ e: 'bookTicker', s: 'NVDAUSDT', b: '150.13', a: '150.15', T: clock - 3_600_000 });
    assert.deepEqual(feed.top('NVDAUSDT', clock), { bid: 150.13, ask: 150.15, at: clock }, '没有时刻的行情照常使用');
    socket.push({ e: 'bookTicker', s: 'NVDAUSDT', b: '151.00', a: '150.00', T: clock - 999 });
    assert.deepEqual(feed.status().lag.rawMs, { n: 2, min: 40, p50: 60, p90: 60, max: 60 });
    assert.deepEqual(feed.status().lag.exchangeQueueMs, { n: 1, min: 35, p50: 35, p90: 35, max: 35 }, '仅同时有 T 和 E 时统计 E-T');
    assert.deepEqual(feed.status().lag.wireRawMs, { n: 2, min: 5, p50: 60, p90: 60, max: 60 }, 'at - E 统计');
    assert.equal(feed.top('NVDAUSDT', clock), null, 'P2-22：倒挂 bookTicker 不计延迟且立即撤销最新盘口');

    feed.tick();
    await settle();
    assert.equal(timeCalls.length, 2, '每次探测读两次：第一次只为建好连接');
    let lag = feed.status().lag;
    assert.deepEqual([lag.clock?.offsetMs, lag.clock?.rttMs, lag.clockError], [25, 20, null], '只按第二次计时');
    assert.deepEqual(lag.adjustedMs, { p50: 85, p90: 85 }, '到达延迟 = 本机接收 − 交易所时刻 + 时钟差');
    assert.deepEqual(lag.wireAdjustedMs, { p50: 85, p90: 85 });

    feed.tick();
    await settle();
    assert.equal(timeCalls.length, 2, '一分钟内不重复探测');

    // 往返更长的探测不顶替已有的估计；探测失败只记原因，保留已有的估计。
    timeMode = 'slow';
    clock += SCALP_LEAD_CLOCK_PROBE_MS;
    socket.push({ e: 'bookTicker', s: 'NVDAUSDT', b: '150.20', a: '150.22', T: clock - 50 });
    feed.tick();
    await settle();
    lag = feed.status().lag;
    assert.deepEqual([timeCalls.length, lag.clock?.rttMs, lag.clock?.offsetMs], [4, 20, 25]);
    timeMode = 'bad';
    clock += SCALP_LEAD_CLOCK_PROBE_MS;
    socket.push({ e: 'bookTicker', s: 'NVDAUSDT', b: '150.21', a: '150.23', T: clock - 50 });
    feed.tick();
    await settle();
    lag = feed.status().lag;
    assert.match(lag.clockError ?? '', /Binance 时间探测失败/);
    assert.equal(lag.clock?.offsetMs, 25);

    // 上一次探测还没回来时不再发新的。
    timeMode = 'hang';
    clock += SCALP_LEAD_CLOCK_PROBE_MS;
    socket.push({ e: 'bookTicker', s: 'NVDAUSDT', b: '150.22', a: '150.24', T: clock - 50 });
    feed.tick();
    await settle();
    const pendingCalls = timeCalls.length;
    clock += SCALP_LEAD_CLOCK_PROBE_MS;
    socket.push({ e: 'bookTicker', s: 'NVDAUSDT', b: '150.23', a: '150.25', T: clock - 50 });
    feed.tick();
    await settle();
    assert.equal(timeCalls.length, pendingCalls, '探测在途时不并发');
    timeMode = 'bad';
    (release as (() => void) | null)?.();
    await settle();
    const settledCalls = timeCalls.length;

    // 行情断线后不探测。
    timeMode = 'ok';
    socket.onclose?.({});
    assert.equal(feed.status().connected, false);
    clock += SCALP_LEAD_CLOCK_PROBE_MS;
    feed.tick();
    await settle();
    assert.equal(timeCalls.length, settledCalls, '行情没连上时不探测');

    clock += SCALP_LEAD_LAG_WINDOW_MS + 1;
    assert.equal(feed.status().lag.rawMs.n, 0, '超过五分钟的样本不计');
    assert.equal(feed.status().lag.adjustedMs, null);
    assert.equal(feed.status().lag.exchangeQueueMs?.n, 0);
    assert.equal(feed.status().lag.wireRawMs?.n, 0);
    assert.equal(feed.status().lag.wireAdjustedMs, null);
  } finally {
    feed.close();
  }
});

test('延时拆分：多连接去重后的慢包不进三个延时窗口，无实盘标时不探测时钟', async () => {
  let clock = Date.parse('2026-12-04T12:00:00Z');
  let timeCalls = 0;
  const sockets: FakeSocket[] = [];
  const feed = createBinanceScalpFeed({
    now: () => clock,
    monoNow: () => clock,
    stopSignal: new AbortController().signal,
    connections: 2,
    fetchImpl: (async url => {
      if (String(url) === BINANCE_FAPI_TIME) {
        timeCalls++;
        clock += 5;
        const serverTime = clock + 10;
        clock += 5;
        return Response.json({ serverTime });
      }
      return Response.json({ symbols: [{ symbol: 'NVDAUSDT', baseAsset: 'NVDA', quoteAsset: 'USDT', marginAsset: 'USDT', contractType: 'TRADIFI_PERPETUAL', underlyingType: 'EQUITY', status: 'TRADING' }] });
    }) as typeof fetch,
    connect: () => { const s = new FakeSocket(); sockets.push(s); return s; },
  });
  try {
    feed.setActivePairs([]);
    feed.setEntropyMarkets([market]);
    feed.start();
    await settle();
    feed.tick();
    await settle();
    assert.equal(timeCalls, 0, '无实盘标的不建 WS 也不探测时钟');

    feed.setActivePairs(['binance:NVDAUSDT|entropy:NVDA']);
    assert.equal(sockets.length, 2);
    sockets[0]!.open();
    sockets[1]!.open();

    // 快包先到 (u=1, T=clock-12, E=clock-9)；慢包后到 (u=1, T=clock-150, E=clock-50) 须被忽略
    sockets[0]!.push({ e: 'bookTicker', u: 1, s: 'NVDAUSDT', b: '150.0', a: '150.1', T: clock - 12, E: clock - 9 });
    sockets[1]!.push({ e: 'bookTicker', u: 1, s: 'NVDAUSDT', b: '150.0', a: '150.1', T: clock - 150, E: clock - 50 });
    // 异常 E-T (< -1000) 不进 exchangeQueueMs，但 E 正常可进 wireRawMs
    sockets[0]!.push({ e: 'bookTicker', u: 2, s: 'NVDAUSDT', b: '150.1', a: '150.2', T: clock + 5000, E: clock - 5 });

    feed.tick();
    await settle();
    const lag = feed.status().lag;
    assert.equal(lag.rawMs.n, 2, '被去重的慢包不计入 rawMs');
    assert.deepEqual(lag.exchangeQueueMs, { n: 1, min: 3, p50: 3, p90: 3, max: 3 });
    assert.deepEqual(lag.wireRawMs, { n: 2, min: 5, p50: 9, p90: 9, max: 9 });
    assert.deepEqual(lag.wireAdjustedMs, { p50: 19, p90: 19 });
  } finally {
    feed.close();
  }
});

test('Entropy 下单连接：ping 到 pong 的往返进统计，没有在途 ping 的 pong 与断线后的 pong 不计', () => {
  let clock = Date.parse('2026-12-04T12:00:00Z'), mono = 5_000;
  const sockets: FakeSocket[] = [];
  const stream = new EntropyExecStream({ connect: () => { const socket = new FakeSocket(); sockets.push(socket); return socket; }, now: () => clock, monoNow: () => mono });
  const tick = () => (stream as unknown as { tick(): void }).tick();
  try {
    stream.start();
    const socket = sockets[0]!;
    socket.open();
    assert.deepEqual([stream.status().pingRttMs, stream.status().lastPingRttMs], [{ n: 0, min: null, p50: null, p90: null, max: null }, null]);
    socket.push({ channel: 'pong' });
    assert.equal(stream.status().pingRttMs?.n, 0, '没有在途 ping');

    clock += 15_000;
    mono += 15_000;
    tick();
    assert.deepEqual(socket.sent.at(-1), { method: 'ping' });
    mono += 42.46;
    socket.push({ channel: 'pong' });
    socket.push({ channel: 'pong' });
    assert.deepEqual([stream.status().pingRttMs, stream.status().lastPingRttMs], [{ n: 1, min: 42.5, p50: 42.5, p90: 42.5, max: 42.5 }, 42.5]);

    clock += 15_000;
    mono += 15_000;
    tick();
    mono += 80;
    socket.push({ channel: 'pong' });
    assert.deepEqual(stream.status().pingRttMs, { n: 2, min: 42.5, p50: 80, p90: 80, max: 80 });

    // 发出 ping 后断线：这次往返作废。
    clock += 15_000;
    mono += 15_000;
    tick();
    socket.onclose?.({});
    assert.equal(stream.status().connected, false);
    assert.equal(stream.isReady(), false);
    // 重连后没发过 ping 就来的 pong 不能配到断线前那次 ping 上。
    stream.start();
    const next = sockets[1]!;
    next.open();
    mono += 9_000;
    next.push({ channel: 'pong' });
    assert.deepEqual([stream.status().connected, stream.status().pingRttMs?.n, stream.status().lastPingRttMs], [true, 2, 80]);
  } finally {
    stream.close();
  }
});

test('R3 P1-23..P1-28 & P2-20 & P2-22：TCP 半关闭发包异常收口、Lighter 丢首包 15s 重连、同价 l2Book 保留 lag、未归属/初帧 bbo 不污染、错误帧不保活、墙钟回拨 300s 免疫与 NaN/null 防护', () => {
  // 1) P1-23 & P1-24 & P1-27 & P1-28 & P2-22：LighterStream
  {
    let wall = Date.parse('2026-12-04T12:00:00Z');
    let mono = 10_000;
    let throwOnSend = false;
    class ThrowSocket extends FakeSocket {
      override send(data: string) {
        if (throwOnSend) throw new Error('write after end (TCP FIN)');
        super.send(data);
      }
    }
    const sockets: ThrowSocket[] = [];
    const ls = new LighterStream({
      venue: 'lighter',
      connect: () => { const s = new ThrowSocket(); sockets.push(s); return s; },
      now: () => wall,
      monoNow: () => mono,
    });
    const tick = () => (ls as unknown as { tick(): void }).tick();
    try {
      ls.start();
      const s1 = sockets[0]!;
      s1.open();
      // P1-27：畸形 JSON 与 error 帧绝不刷新 lastMessageAt 或重置 attempt
      const openMsgAt = ls.status(wall).lastMessageAt;
      wall += 5_000; mono += 5_000;
      s1.onmessage?.({ data: '{bad-json' });
      s1.push({ type: 'error', error: { message: 'rate limit' } });
      assert.equal(ls.status(wall).lastMessageAt, openMsgAt, 'P1-27：畸形帧/error 帧不得刷新 lastMessageAt');

      // P1-24：持续只收 pong 但 15s 未收到 subscribed/market_stats -> 主动断开重连
      mono += 5_000; wall += 5_000;
      s1.push({ type: 'pong' });
      tick();
      assert.equal(s1.readyState, 1);
      mono += 6_000; wall += 6_000;
      tick();
      assert.equal(s1.readyState, 3, 'P1-24：Lighter 建连 15s 未收到首帧 market_stats 即使有 pong 也必须主动断开');

      // 重连后收到首帧 market_stats
      ls.start();
      const s2 = sockets[1]!;
      s2.open();
      s2.push({ type: 'subscribed/market_stats', channel: 'market_stats:all', market_stats: { 1: { market_id: 1, best_bid_price: '100', best_ask_price: '100.1' } } });
      assert.equal(ls.topAt(1, wall)?.bid, 100);

      // P2-22：mergeTop 显式收到 null/"" 清空该侧报价而非留旧价
      mono += 500; wall += 500;
      s2.push({ type: 'update/market_stats', channel: 'market_stats:all', market_stats: { 1: { market_id: 1, best_bid_price: null, best_ask_price: '100.1' } } });
      assert.equal(ls.topAt(1, wall), null, 'P2-22：best_bid_price:null 必须撤销旧一档，不可保留旧买一');

      // 恢复有效一档后测试 P1-28（墙钟回拨 300s 不误断流）和 P1-23（send() 同步抛错安全 drop）
      mono += 500; wall += 500;
      s2.push({ type: 'update/market_stats', channel: 'market_stats:all', market_stats: { 1: { market_id: 1, best_bid_price: '100', best_ask_price: '100.1' } } });
      wall -= 300_000;
      mono += 12_000;
      assert.doesNotThrow(() => tick(), 'P1-28：墙钟回拨 300s tick 不应异常');
      assert.equal(s2.readyState, 1, 'P1-28：墙钟回拨 300s 仍按单调时钟正常保活发 ping');

      // P1-23：TCP 半关闭瞬间 send() 同步抛错 -> 安全 drop() 零未捕获异常
      throwOnSend = true;
      mono += 12_000;
      assert.doesNotThrow(() => tick(), 'P1-23：send() 同步抛错必须被安全捕获并 drop，不得击溃进程');
      assert.equal(s2.readyState, 3);
    } finally {
      ls.close();
    }
  }

  // 2) P1-23 & P1-25 & P1-26 & P1-27 & P1-28：HyperliquidHub + HyperliquidStream
  {
    let wall = Date.parse('2026-12-04T12:00:00Z');
    let mono = 20_000;
    let throwOnSend = false;
    class HubThrowSocket extends FakeSocket {
      override send(data: string) {
        if (throwOnSend) throw new Error('TCP half-close write error');
        super.send(data);
      }
    }
    const sockets: HubThrowSocket[] = [];
    const hub = new HyperliquidHub({
      connect: () => { const s = new HubThrowSocket(); sockets.push(s); return s; },
      now: () => wall,
      monoNow: () => mono,
    });
    const stream = new HyperliquidStream({ venue: 'entropy', hub, connect: () => { throw new Error('use hub'); }, now: () => wall, monoNow: () => mono, fastDepth: true });
    try {
      stream.setMarkets(new Map([[1, 'io:NVDA']]));
      stream.setDepthMarkets(new Map([[1, 'io:NVDA']]));
      stream.start();
      const s1 = sockets[0]!;
      s1.open();

      // P1-27：error 帧不刷新 lastMessageAt
      const hlOpenMsgAt = stream.status(wall).lastMessageAt;
      wall += 1_000; mono += 1_000;
      s1.push({ channel: 'error', data: 'bad request' });
      assert.equal(stream.status(wall).lastMessageAt, hlOpenMsgAt, 'P1-27：HL error 帧不得刷新 lastMessageAt');

      // P1-26：未归属币种残帧与订阅首 5s 内的缓存初帧 bbo 均不污染 recentSourceLagMs
      s1.push({ channel: 'bbo', data: { coin: 'io:UNOWNED', time: wall - 50_000, bbo: [{ px: '10', sz: '1' }, { px: '10.1', sz: '1' }] } });
      assert.equal(stream.recentSourceLagMs(wall), null, 'P1-26：未归属币种残帧不得写入共享延迟样本');
      s1.push({ channel: 'bbo', data: { coin: 'io:NVDA', time: wall - 50_000, bbo: [{ px: '100', sz: '1' }, { px: '100.1', sz: '1' }] } });
      assert.equal(stream.recentSourceLagMs(wall), null, 'P1-26：订阅初帧缓存 bbo 不得污染共享延迟门禁');

      // P1-25：同价 l2Book 在 10s 内复用 top.at 时，topDeliveryLagMs(1, top.at) 仍能对齐命中
      mono += 1_000; wall += 1_000;
      s1.push({ channel: 'l2Book', data: { coin: 'io:NVDA', time: wall - 25, levels: [[{ px: '100', sz: '2' }], [{ px: '100.1', sz: '2' }]] } });
      const top1 = stream.topAt(1, wall)!;
      assert.ok(top1);
      mono += 4_000; wall += 4_000;
      s1.push({ channel: 'l2Book', data: { coin: 'io:NVDA', time: wall - 30, levels: [[{ px: '100', sz: '4' }], [{ px: '100.1', sz: '4' }]] } });
      const top2 = stream.topAt(1, wall)!;
      assert.equal(top2.at, top1.at, '同价 l2Book 10s 内保留原 top.at');
      assert.notEqual(stream.topDeliveryLagMs(1, top2.at), null, 'P1-25：同价 l2Book 后 topDeliveryLagMs(id, top.at) 不得返回 null');

      // P1-28：墙钟回拨 300s 不误断流
      wall -= 300_000;
      mono += 5_000;
      hub.tickTransport(wall);
      assert.equal(s1.readyState, 1, 'P1-28：墙钟回拨 300s 共享 Hub 保持连接健康');

      // P1-23：sendRaw() 遇 socket.send() 同步抛错安全 dropAll 不崩进程
      throwOnSend = true;
      assert.doesNotThrow(() => hub.sendRaw({ method: 'ping' }), 'P1-23：Hub sendRaw() 抛错须安全捕获并 dropAll');
      assert.equal(s1.readyState, 3);
    } finally {
      stream.close();
      hub.close();
    }
  }

  // 3) P1-28 & P2-20：BaselineTracker 墙钟回拨恢复 + computeRegimeStats 非有限 midBasis 不污染 NaN
  {
    const tracker = new BaselineTracker('equity', 24 * 3_600_000, 1, 60_000);
    const t0 = Date.parse('2026-12-04T15:00:00Z');
    const mkSample = (t: number, aMid: number, bMid: number) => ({
      symbol: 'xyz:NVDA|entropy:NVDA', t, receivedAt: t, regime: 'rth' as const, ratio: 1,
      aAt: t, aMark: aMid, aIndex: null, aFunding: 0, aBid0: aMid - 0.01, aAsk0: aMid + 0.01, aBid1k: aMid - 0.01, aAsk1k: aMid + 0.01, aBid100k: null, aAsk100k: null,
      bAt: t, bMark: bMid, bIndex: null, bFunding: 0, bBid0: bMid - 0.01, bAsk0: bMid + 0.01, bBid1k: bMid - 0.01, bAsk1k: bMid + 0.01, bBid100k: null, bAsk100k: null,
    });
    tracker.push(mkSample(t0, 100.1, 100));
    // 墙钟回拨 -300s 后新样本仍能被接纳而不被永久静默丢弃
    tracker.push(mkSample(t0 - 300_000, 100.2, 100));
    assert.ok(tracker.valueForL2(t0 - 299_000) !== null, 'P1-28：墙钟回拨后 BaselineTracker 必须继续接纳新样本');

    // P2-20：样本中混入 0/NaN 异常价差时 computeRegimeStats 不得产出 NaN halfLifeMin
    const rows = [
      mkSample(t0, 100.1, 100),
      mkSample(t0 + 60_000, Number.NaN, 100),
      mkSample(t0 + 120_000, 100.2, 100),
      mkSample(t0 + 180_000, 100.05, 100),
      mkSample(t0 + 240_000, 100.15, 100),
    ];
    const stats = regimeStats('rth', rows, 10, '1k');
    assert.ok(stats.halfLifeMin === null || Number.isFinite(stats.halfLifeMin), 'P2-20：非有限 midBasis 不得把 halfLifeMin 污染为 NaN');
  }
});

test('#89 P1-3：LighterStream.handleWallRollback 墙钟回拨后，同价 order_book 与非 book market_stats 立即恢复非空 topAt()', () => {
  let wall = 10_000;
  let mono = 10_000;
  const sockets: FakeSocket[] = [];
  const ls = new LighterStream({
    venue: 'lighter',
    connect: () => { const s = new FakeSocket(); sockets.push(s); return s; },
    now: () => wall,
    monoNow: () => mono,
  });
  try {
    ls.setDepthMarkets(new Map([[1, 'BTC']]));
    ls.start();
    const s = sockets[0]!;
    s.open();

    // t = 10_000：建立 book 市场（market 1）和非 book 市场（market 2）的一档
    s.push({
      type: 'subscribed/market_stats',
      channel: 'market_stats:all',
      market_stats: {
        1: { market_id: 1, best_bid_price: '100', best_ask_price: '100.1', mark_price: '100.05' },
        2: { market_id: 2, best_bid_price: '50', best_ask_price: '50.1', mark_price: '50.05' },
      },
    });
    s.push({
      type: 'subscribed/order_book',
      channel: 'order_book:1',
      order_book: { nonce: 1, bids: [{ price: '100', size: '5' }], asks: [{ price: '100.1', size: '5' }] },
    });
    assert.equal(ls.topAt(1, wall)?.bid, 100);
    assert.equal(ls.topAt(2, wall)?.bid, 50);

    // 推进至 10_050（此时旧段记录到 lastWallAt = 10_050，旧事件仍在 t = 10_000）
    wall = 10_050; mono = 10_050;
    s.push({ type: 'pong' });

    // 场景 A：NTP 墙钟回拨至 10_020（旧事件 10_000 < 新段起点 10_020），随后收到同价 order_book 与同价 market_stats
    wall = 10_020; mono = 10_060;
    s.push({
      type: 'update/order_book',
      channel: 'order_book:1',
      order_book: { begin_nonce: 1, nonce: 2, bids: [{ price: '100', size: '6' }], asks: [{ price: '100.1', size: '6' }] },
    });
    const bookTopAfterRollback = ls.topAt(1, wall);
    assert.ok(bookTopAfterRollback !== null, '墙钟回拨后同价 order_book 更新不得令 topAt() 持续返回 null');
    assert.equal(bookTopAfterRollback.bid, 100);
    assert.equal(bookTopAfterRollback.ask, 100.1);
    assert.equal(bookTopAfterRollback.bidSz, 6);
    assert.equal(bookTopAfterRollback.mark, 100.05);

    wall = 10_021; mono = 10_061;
    s.push({
      type: 'update/market_stats',
      channel: 'market_stats:all',
      market_stats: { 2: { market_id: 2, best_bid_price: '50', best_ask_price: '50.1' } },
    });
    const statsTopAfterRollback = ls.topAt(2, wall);
    assert.ok(statsTopAfterRollback !== null, '墙钟回拨后同价非 book market_stats 更新不得令 topAt() 持续返回 null');
    assert.equal(statsTopAfterRollback.bid, 50);
    assert.equal(statsTopAfterRollback.ask, 50.1);

    // 场景 B：大回拨把旧事件全部截断（wall = 9_900 < 10_000，points 变空）后同价更新同样立即恢复
    wall = 9_900; mono = 10_070;
    s.push({
      type: 'update/order_book',
      channel: 'order_book:1',
      order_book: { begin_nonce: 2, nonce: 3, bids: [{ price: '100', size: '7' }], asks: [{ price: '100.1', size: '7' }] },
    });
    assert.equal(ls.topAt(1, wall)?.bid, 100, '截断全部旧点后的同价 order_book 更新须立即恢复 topAt()');
    s.push({
      type: 'update/market_stats',
      channel: 'market_stats:all',
      market_stats: { 2: { market_id: 2, best_bid_price: '50', best_ask_price: '50.1' } },
    });
    assert.equal(ls.topAt(2, wall)?.bid, 50, '截断全部旧点后的同价 market_stats 更新须立即恢复 topAt()');
  } finally {
    ls.close();
  }
});
