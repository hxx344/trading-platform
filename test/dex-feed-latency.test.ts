// 延时观测（docs/dexspread.md 第 55 节）：滚动样本窗、Binance 领先行情的到达延迟与时钟差、Entropy 下单连接的 ping 往返。
import test from 'node:test';
import assert from 'node:assert/strict';
import { BINANCE_FAPI_TIME, SCALP_LEAD_CLOCK_PROBE_MS, SCALP_LEAD_LAG_WINDOW_MS, createBinanceScalpFeed } from '../src/varlighter/binance-scalp-feed.ts';
import { EntropyExecStream } from '../src/varlighter/entropy-exec.ts';
import type { SocketLike } from '../src/varlighter/feeds.ts';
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
    socket.push({ e: 'bookTicker', s: 'NVDAUSDT', b: '151.00', a: '150.00', T: clock - 999 });
    assert.deepEqual(feed.status().lag.rawMs, { n: 2, min: 40, p50: 60, p90: 60, max: 60 });
    assert.deepEqual(feed.status().lag.exchangeQueueMs, { n: 1, min: 35, p50: 35, p90: 35, max: 35 }, '仅同时有 T 和 E 时统计 E-T');
    assert.deepEqual(feed.status().lag.wireRawMs, { n: 2, min: 5, p50: 60, p90: 60, max: 60 }, 'at - E 统计');
    assert.deepEqual(feed.top('NVDAUSDT', clock), { bid: 150.13, ask: 150.15, at: clock }, '没有时刻的行情照常使用');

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
    tick();
    assert.deepEqual(socket.sent.at(-1), { method: 'ping' });
    mono += 42.46;
    socket.push({ channel: 'pong' });
    socket.push({ channel: 'pong' });
    assert.deepEqual([stream.status().pingRttMs, stream.status().lastPingRttMs], [{ n: 1, min: 42.5, p50: 42.5, p90: 42.5, max: 42.5 }, 42.5]);

    clock += 15_000;
    tick();
    mono += 80;
    socket.push({ channel: 'pong' });
    assert.deepEqual(stream.status().pingRttMs, { n: 2, min: 42.5, p50: 80, p90: 80, max: 80 });

    // 发出 ping 后断线：这次往返作废。
    clock += 15_000;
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
