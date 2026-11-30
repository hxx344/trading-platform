import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { createAsterDepthStream, DEPTH_STREAM_BASE, parseDepthStreamFrame } from '../src/aster/depth-stream.ts';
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

    const firstOpen = opened();
    stream.syncSymbols(['XAGUSD1']);
    await firstOpen;
    assert.equal(sockets.length, 1);
    assert.equal(sockets[0]!.url, `${DEPTH_STREAM_BASE}xagusd1@depth10@500ms`);

    // 1. Fresh frame populates cache; stale age (> 3000ms) returns null.
    sockets[0]!.emit('message', JSON.stringify({ e: 'depthUpdate', s: 'XAGUSD1', T: clock, u: 100, b: [['44.02', '500']], a: [['44.10', '500']] }));
    const snap1 = stream.latest('XAGUSD1', 3_000);
    assert.ok(snap1);
    assert.equal(snap1.depth.bids[0]![0], '44.02');
    assert.equal(snap1.version, 1);

    // Out-of-order smaller `u` on same socket is dropped without advancing version.
    sockets[0]!.emit('message', JSON.stringify({ e: 'depthUpdate', s: 'XAGUSD1', T: clock, u: 99, b: [['44.00', '10']], a: [['44.20', '10']] }));
    assert.equal(stream.latest('XAGUSD1', 3_000)?.version, 1);
    assert.deepEqual(updates, [1]);

    // Advancing clock beyond 3s rejects stale snapshot.
    clock += 3_500;
    assert.equal(stream.latest('XAGUSD1', 3_000), null);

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

    // Error event clears cache immediately before close grace period expires.
    sockets[1]!.emit('message', JSON.stringify({ e: 'depthUpdate', s: 'XAGUSD1', T: clock, u: 10, b: [['44.05', '300']], a: [['44.11', '300']] }));
    assert.equal(stream.latest('XAGUSD1', 3_000)?.version, 3);
    sockets[1]!.emit('error', undefined, { message: 'boom' });
    assert.equal(stream.latest('XAGUSD1', 3_000), null);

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
    stream.close();
    assert.ok(logs.some(line => line.includes('连接无响应')));
  } finally {
    mock.timers.reset();
  }
});
