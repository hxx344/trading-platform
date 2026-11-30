import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { COMBINED_STREAM_BASE, createAsterDepthStream, DEPTH_STREAM_BASE, parseDepthStreamFrame } from '../src/aster/depth-stream.ts';
import type { SocketLike } from '../src/service/stream.ts';

class FakeDepthSocket implements SocketLike {
  listeners: Record<string, ((event: any) => void)[]> = {};
  closed = false;
  sent: string[] = [];
  readonly url: string;
  constructor(url: string) { this.url = url; }
  addEventListener(type: string, listener: (event: any) => void): void {
    (this.listeners[type] ??= []).push(listener);
  }
  emit(type: string, data?: unknown, extra: Record<string, unknown> = {}): void {
    for (const listener of this.listeners[type] ?? []) listener({ data, ...extra });
  }
  send(data: string): void { this.sent.push(data); }
  close(): void {
    if (!this.closed) {
      this.closed = true;
      this.emit('close', undefined, { code: 1000, reason: '' });
    }
  }
}

test('盘口推送帧解析：支持 ASTER b/a 与 bids/asks 格式、排序过滤零量，拒绝异常与超长帧', () => {
  const realSample = JSON.stringify({
    e: 'depthUpdate',
    E: 1796036287195,
    T: 1796036287100,
    s: 'XAGUSD1',
    U: 683061796742,
    u: 683061804466,
    pu: 683061791668,
    b: [['44.1000', '692.290'], ['44.11', '0'], ['44.1200', '3414.750']],
    a: [['44.2100', '461.530'], ['44.19', '0.000'], ['44.2000', '3416.280']],
  });
  const parsed = parseDepthStreamFrame('XAGUSD1', realSample, 1_800_000_000_000);
  assert.equal(parsed.kind, 'depth');
  if (parsed.kind === 'depth') {
    assert.equal(parsed.depth.symbol, 'XAGUSD1');
    assert.deepEqual(parsed.depth.bids, [['44.12', '3414.75'], ['44.1', '692.29']]);
    assert.deepEqual(parsed.depth.asks, [['44.2', '3416.28'], ['44.21', '461.53']]);
    assert.equal(parsed.depth.lastUpdateId, 683061804466);
    assert.equal(parsed.depth.venueTime, 1796036287100);
    assert.equal(parsed.depth.receivedAt, 1_800_000_000_000);
  }

  const fallbackShape = parseDepthStreamFrame('XAGUSD1', JSON.stringify({
    lastUpdateId: 42,
    bids: [['44.01', '100']],
    asks: [['44.09', '100']],
  }), 1_800_000_000_100);
  assert.equal(fallbackShape.kind, 'depth');

  assert.deepEqual(parseDepthStreamFrame('XAGUSD1', JSON.stringify({ id: 1, result: ['xagusd1@depth10@500ms'] }), 0), { kind: 'control', odd: false });
  assert.deepEqual(parseDepthStreamFrame('XAGUSD1', JSON.stringify({ code: -1, msg: 'weird' }), 0), { kind: 'control', odd: true });

  assert.equal(parseDepthStreamFrame('XAGUSD1', JSON.stringify({ e: 'depthUpdate', s: 'BTCUSDT', b: [], a: [] }), 0).kind, 'invalid');
  assert.equal(parseDepthStreamFrame('XAGUSD1', JSON.stringify({ e: 'aggTrade', s: 'XAGUSD1', b: [], a: [] }), 0).kind, 'invalid');
  assert.equal(parseDepthStreamFrame('XAGUSD1', '{bad json', 0).kind, 'invalid');
  assert.equal(parseDepthStreamFrame('XAGUSD1', 'x'.repeat(65 * 1024), 0).kind, 'invalid');
  assert.equal(parseDepthStreamFrame('XAGUSD1', JSON.stringify({ e: 'depthUpdate', s: 'XAGUSD1', b: [['-1', '5']], a: [] }), 0).kind, 'invalid');

  // Combined stream wrapping depthUpdate & markPriceUpdate + strict validation.
  const combinedDepth = parseDepthStreamFrame('XAGUSD1', JSON.stringify({
    stream: 'xagusd1@depth10@100ms',
    data: { e: 'depthUpdate', E: 1796036287200, T: 1796036287150, s: 'XAGUSD1', u: 700, b: [['44.12', '100']], a: [['44.20', '200']] },
  }), 1_800_000_000_200);
  assert.equal(combinedDepth.kind, 'depth');
  if (combinedDepth.kind === 'depth') {
    assert.equal(combinedDepth.depth.bids[0]![0], '44.12');
    assert.equal(combinedDepth.depth.lastUpdateId, 700);
  }
  const combinedMark = parseDepthStreamFrame('XAGUSD1', JSON.stringify({
    stream: 'xagusd1@markPrice@1s',
    data: { e: 'markPriceUpdate', E: 1796036287300, s: 'XAGUSD1', p: '44.155', P: '44.16', i: '0.0001', T: 1796040000000 },
  }), 1_800_000_000_300);
  assert.deepEqual(combinedMark, {
    kind: 'mark',
    mark: { symbol: 'XAGUSD1', markPrice: '44.155', venueTime: 1796036287300, receivedAt: 1_800_000_000_300 },
  });
  assert.equal(parseDepthStreamFrame('XAGUSD1', JSON.stringify({ stream: 'btcusdt@depth10@100ms', data: { e: 'depthUpdate', s: 'XAGUSD1', b: [], a: [] } }), 0).kind, 'invalid');
  assert.equal(parseDepthStreamFrame('XAGUSD1', JSON.stringify({ stream: 'xagusd1@markPrice@1s', data: 'bad' }), 0).kind, 'invalid');
  assert.equal(parseDepthStreamFrame('XAGUSD1', JSON.stringify({ stream: 'xagusd1@markPrice@1s', data: { e: 'markPriceUpdate', E: 100, s: 'BTCUSDT', p: '44.15' } }), 0).kind, 'invalid');
  assert.equal(parseDepthStreamFrame('XAGUSD1', JSON.stringify({ stream: 'xagusd1@markPrice@1s', data: { e: 'markPriceUpdate', E: 100, s: 'XAGUSD1', p: '0' } }), 0).kind, 'invalid');
});

test('按需盘口流：建连保活、序列防倒退、断线即清缓存回退、按需退订与彻底关闭', async () => {
  mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  try {
    let clock = 1_800_000_000_000;
    const sockets: FakeDepthSocket[] = [];
    const logs: string[] = [];
    const updates: number[] = [];
    const waiters: (() => void)[] = [];
    const opened = () => new Promise<void>(resolve => waiters.push(resolve));

    const stream = createAsterDepthStream({
      heartbeatMs: 30_000,
      silentMs: 95_000,
      retryInitialMs: 500,
      now: () => clock,
      log: line => logs.push(line),
      connect: url => {
        const socket = new FakeDepthSocket(url);
        sockets.push(socket);
        queueMicrotask(() => {
          socket.emit('open');
          waiters.shift()?.();
        });
        return socket;
      },
    });
    const unsub = stream.subscribe((_sym, entry) => { updates.push(entry.version); });
    const marks: string[] = [];
    const unsubMark = stream.subscribeMark((_sym, entry) => { marks.push(entry.mark.markPrice); });

    const firstOpen = opened();
    stream.syncSymbols(['XAGUSD1']);
    await firstOpen;
    assert.equal(sockets.length, 1);
    assert.equal(sockets[0]!.url, `${COMBINED_STREAM_BASE}xagusd1@depth10@100ms/xagusd1@markPrice@1s`);

    // 1. Fresh depth & mark frames populate caches; stale age rejects snapshot.
    sockets[0]!.emit('message', JSON.stringify({
      stream: 'xagusd1@depth10@100ms',
      data: { e: 'depthUpdate', s: 'XAGUSD1', T: clock, u: 100, b: [['44.02', '500']], a: [['44.10', '500']] },
    }));
    sockets[0]!.emit('message', JSON.stringify({
      stream: 'xagusd1@markPrice@1s',
      data: { e: 'markPriceUpdate', E: clock, s: 'XAGUSD1', p: '44.06' },
    }));
    const snap1 = stream.latest('XAGUSD1', 3_000);
    assert.ok(snap1);
    assert.equal(snap1.depth.bids[0]![0], '44.02');
    assert.equal(snap1.version, 1);
    const mark1 = stream.latestMark('XAGUSD1', 5_000);
    assert.ok(mark1);
    assert.equal(mark1.mark.markPrice, '44.06');
    assert.equal(mark1.version, 1);

    // Out-of-order smaller `u` and older mark `E` are dropped cleanly.
    sockets[0]!.emit('message', JSON.stringify({ e: 'depthUpdate', s: 'XAGUSD1', T: clock, u: 99, b: [['44.00', '10']], a: [['44.20', '10']] }));
    sockets[0]!.emit('message', JSON.stringify({ e: 'markPriceUpdate', E: clock - 1, s: 'XAGUSD1', p: '44.00' }));
    assert.equal(stream.latest('XAGUSD1', 3_000)?.version, 1);
    assert.equal(stream.latestMark('XAGUSD1', 5_000)?.version, 1);
    assert.deepEqual(updates, [1]);
    assert.deepEqual(marks, ['44.06']);

    // Advancing clock beyond 3s/5s rejects stale snapshots.
    clock += 5_500;
    assert.equal(stream.latest('XAGUSD1', 3_000), null);
    assert.equal(stream.latestMark('XAGUSD1', 5_000), null);

    // Refresh frame + advance heartbeats until 30s LIST_SUBSCRIPTIONS and 95s silence timeout.
    sockets[0]!.emit('message', JSON.stringify({ e: 'depthUpdate', s: 'XAGUSD1', T: clock, u: 101, b: [['44.03', '400']], a: [['44.09', '400']] }));
    assert.equal(stream.latest('XAGUSD1', 3_000)?.version, 2);

    const flushMicrotasks = () => new Promise<void>(resolve => setImmediate(resolve));
    const secondOpen = opened();
    for (let i = 0; i < 95; i++) {
      clock += 1_000;
      mock.timers.tick(1_000);
    }
    await flushMicrotasks();
    // Past 95s silence -> reconnect wait 500ms.
    assert.equal(stream.latest('XAGUSD1', 3_000), null);
    assert.ok(sockets[0]!.sent.some(m => JSON.parse(m).method === 'LIST_SUBSCRIPTIONS'));
    clock += 500;
    mock.timers.tick(500);
    await secondOpen;
    assert.equal(sockets.length, 2);

    // Error event clears both depth and mark caches immediately before close grace period expires.
    sockets[1]!.emit('message', JSON.stringify({ e: 'depthUpdate', s: 'XAGUSD1', T: clock, u: 10, b: [['44.05', '300']], a: [['44.11', '300']] }));
    sockets[1]!.emit('message', JSON.stringify({ e: 'markPriceUpdate', E: clock, s: 'XAGUSD1', p: '44.08' }));
    assert.equal(stream.latest('XAGUSD1', 3_000)?.version, 3);
    assert.equal(stream.latestMark('XAGUSD1', 5_000)?.version, 2);
    sockets[1]!.emit('error', undefined, { message: 'boom' });
    assert.equal(stream.latest('XAGUSD1', 3_000), null);
    assert.equal(stream.latestMark('XAGUSD1', 5_000), null);

    // Short-lived error (< 30s stableMs) doubles retry backoff from 500ms to 1000ms.
    const thirdOpen = opened();
    clock += 3_000;
    mock.timers.tick(3_000);
    await flushMicrotasks();
    clock += 1_000;
    mock.timers.tick(1_000);
    await thirdOpen;
    assert.equal(sockets.length, 3);
    sockets[2]!.emit('message', 'not json');
    assert.equal(stream.latest('XAGUSD1', 3_000), null);

    stream.syncSymbols([]);
    assert.equal(sockets[2]!.closed, true);
    unsub();
    unsubMark();
    stream.close();
    assert.ok(logs.some(line => line.includes('连接无响应')));
  } finally {
    mock.timers.reset();
  }
});

test('100ms 合并流仅推标记价导致首帧深度超时，或无深度连续失败两次时，自动回退 500ms 盘口流', async () => {
  mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  try {
    const flushMicrotasks = () => new Promise<void>(resolve => setImmediate(resolve));

    // (a) Combined stream pushes markPrice frames but never pushes depth -> firstDepthTimeoutMs triggers fallback to 500ms!
    let clockA = 1_800_000_000_000;
    const socketsA: FakeDepthSocket[] = [];
    const logsA: string[] = [];
    const waitersA: (() => void)[] = [];
    const openedA = () => new Promise<void>(resolve => waitersA.push(resolve));
    const streamA = createAsterDepthStream({
      firstDepthTimeoutMs: 2_000,
      retryInitialMs: 300,
      now: () => clockA,
      log: line => logsA.push(line),
      connect: url => {
        const socket = new FakeDepthSocket(url);
        socketsA.push(socket);
        queueMicrotask(() => {
          socket.emit('open');
          waitersA.shift()?.();
        });
        return socket;
      },
    });
    const openA1 = openedA();
    streamA.syncSymbols(['XAGUSD1']);
    await openA1;
    assert.equal(socketsA[0]!.url, `${COMBINED_STREAM_BASE}xagusd1@depth10@100ms/xagusd1@markPrice@1s`);
    // Mark frame alone MUST NOT clear firstDepthTimer.
    socketsA[0]!.emit('message', JSON.stringify({
      stream: 'xagusd1@markPrice@1s',
      data: { e: 'markPriceUpdate', E: clockA, s: 'XAGUSD1', p: '44.05' },
    }));
    const openA2 = openedA();
    clockA += 2_000;
    mock.timers.tick(2_000);
    await flushMicrotasks();
    assert.equal(streamA.latestMark('XAGUSD1', 5_000), null);
    clockA += 300;
    mock.timers.tick(300);
    await openA2;
    assert.equal(socketsA.length, 2);
    assert.equal(socketsA[1]!.url, `${DEPTH_STREAM_BASE}xagusd1@depth10@500ms`);
    assert.ok(logsA.some(line => line.includes('回退 500ms 盘口流')));
    streamA.close();

    // (b) Combined stream fails twice without any depth frame -> auto-switches to 500ms stream.
    let clockB = 1_800_000_100_000;
    const socketsB: FakeDepthSocket[] = [];
    const logsB: string[] = [];
    const waitersB: (() => void)[] = [];
    const openedB = () => new Promise<void>(resolve => waitersB.push(resolve));
    const streamB = createAsterDepthStream({
      firstDepthTimeoutMs: 5_000,
      retryInitialMs: 200,
      now: () => clockB,
      log: line => logsB.push(line),
      connect: url => {
        const socket = new FakeDepthSocket(url);
        socketsB.push(socket);
        queueMicrotask(() => {
          socket.emit('open');
          waitersB.shift()?.();
        });
        return socket;
      },
    });
    const openB1 = openedB();
    streamB.syncSymbols(['XAGUSD1']);
    await openB1;
    assert.equal(socketsB[0]!.url, `${COMBINED_STREAM_BASE}xagusd1@depth10@100ms/xagusd1@markPrice@1s`);
    const openB2 = openedB();
    socketsB[0]!.emit('close', undefined, { code: 1006, reason: 'no stream' });
    await flushMicrotasks();
    clockB += 200;
    mock.timers.tick(200);
    await openB2;
    assert.equal(socketsB[1]!.url, `${COMBINED_STREAM_BASE}xagusd1@depth10@100ms/xagusd1@markPrice@1s`);
    const openB3 = openedB();
    socketsB[1]!.emit('close', undefined, { code: 1006, reason: 'no stream' });
    await flushMicrotasks();
    clockB += 200;
    mock.timers.tick(200);
    await openB3;
    assert.equal(socketsB[2]!.url, `${DEPTH_STREAM_BASE}xagusd1@depth10@500ms`);
    assert.ok(logsB.some(line => line.includes('自动回退 500ms 盘口流')));
    streamB.close();
  } finally {
    mock.timers.reset();
  }
});
