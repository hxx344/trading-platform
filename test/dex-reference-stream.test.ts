import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { startStream } from '../tools/varlighter/reference-stream.ts';

const NOW = 1_800_000_000_000;
const user = '0x' + 'a'.repeat(40);
const level = (px: string, sz = '20') => ({ px, sz, n: 1 });
const levels = [[level('100', '2'), level('99')], [level('101')]];

function capture(t: TestContext, stuck?: () => void) {
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: NOW });
  const original = Object.getOwnPropertyDescriptor(globalThis, 'WebSocket')!;
  const sockets: Socket[] = [], rows: Record<string, unknown>[] = [];
  class Socket {
    onopen?: () => void;
    onclose?: () => void;
    onerror?: () => void;
    onmessage?: (e: { data: string }) => void;
    sent: { method: string; subscription: { type: string; coin?: string; user?: string } }[] = [];
    static CLOSED = 3;
    readyState = 1;
    closed = false;
    constructor(url: string) { assert.equal(url, 'wss://api.hyperliquid.xyz/ws'); sockets.push(this); }
    close() { this.closed = true; this.onclose?.(); }
    send(payload: string) { this.sent.push(JSON.parse(payload)); }
    frame(channel: string, data: unknown) { this.onmessage?.({ data: JSON.stringify({ channel, data }) }); }
    book(coin: string, time = Date.now()) { this.frame('l2Book', { coin, time, levels }); }
  }
  Object.defineProperty(globalThis, 'WebSocket', { value: Socket, configurable: true });
  t.after(() => { Object.defineProperty(globalThis, 'WebSocket', original); });
  const stop = startStream(user, row => rows.push(row), stuck);
  t.after(stop);
  const first = sockets[0];
  first.onopen!();
  return { rows, sockets, first, stop, of: (kind: string) => rows.filter(row => row.kind === kind) };
}

test('单连接 14 条固定盘口与两条账户订阅，双腿保留源时刻、接收时刻和千美元穿档价', t => {
  const { first, of, sockets } = capture(t);
  assert.equal(sockets.length, 1);
  const subs = first.sent.filter(m => m.method === 'subscribe').map(m => m.subscription);
  const symbols = ['NVDA', 'DRAM', 'SNDK', 'EWY', 'MU', 'SOXL', 'NBIS'];
  assert.deepEqual(subs.filter(s => s.type === 'l2Book').map(s => s.coin).sort(),
    symbols.flatMap(s => ['xyz:' + s, 'io:' + s]).sort());
  assert.deepEqual(subs.filter(s => s.user === user).map(s => s.type).sort(), ['orderUpdates', 'userFills']);
  first.book('xyz:MU', NOW - 100);
  first.book('io:SOXL', NOW - 50);
  first.book('io:UNKNOWN');
  assert.equal(of('sample').length, 0);
  t.mock.timers.tick(20);
  first.book('io:MU', NOW - 50);
  const s = of('sample')[0];
  assert.deepEqual([s.symbol, s.ratio, s.t, s.receivedAt, s.decisionAt, s.observedAt],
    ['xyz:MU|entropy:MU', 1, NOW + 20, NOW + 20, NOW + 20, NOW + 20]);
  assert.deepEqual([s.aReceivedAt, s.bReceivedAt], [NOW, NOW + 20]);
  assert.deepEqual([s.aAt, s.aDepthAt, s.bAt, s.bDepthAt], [NOW - 100, NOW - 100, NOW - 50, NOW - 50]);
  assert.deepEqual([s.aBid0, s.bAsk0, s.aAsk1k, s.bAsk1k, s.aIndex, s.bIndex], [100, 101, 101, 101, null, null]);
  assert.ok(Math.abs(Number(s.aBid1k) - 1000 / (2 + 800 / 99)) < 1e-9);
  t.mock.timers.tick(999);
  first.book('xyz:MU'); first.book('io:MU');
  assert.equal(of('sample').length, 1);
  t.mock.timers.tick(1);
  first.book('xyz:MU'); first.book('io:MU');
  assert.equal(of('sample').length, 2);
});

test('未来、陈旧、错时、逆序、深度差一个单位、坏帧均留证据，清除半幅盘口且缺口限频', t => {
  const { first, of } = capture(t);
  first.book('xyz:MU', NOW + 100);
  first.book('xyz:MU', NOW + 200);
  first.book('io:DRAM', NOW - 2_000);
  first.book('io:EWY', NOW - 1_001); first.book('xyz:EWY');
  first.book('xyz:NVDA', NOW - 10); first.book('xyz:NVDA', NOW - 11); first.book('io:NVDA');
  first.frame('l2Book', { coin: 'io:SNDK', time: NOW, levels: [[level('100', '9.99999999')], [level('101')]] });
  first.book('xyz:SOXL');
  first.onmessage!({ data: 'not json' });
  first.book('io:SOXL');
  assert.deepEqual(of('gap').map(g => g.reason), ['future', 'stale', 'skew', 'reversed', 'depth', 'invalidFrame']);
  assert.equal(of('gap')[0].aLagMs, -100);
  assert.equal(of('gap')[2].skewMs, 1_001);
  assert.equal(of('sample').length, 0);
  first.book('xyz:MU'); first.book('io:MU');
  assert.equal(of('sample').length, 1, '未来时间戳不能污染后续有效帧');
});

test('成交只保留目标公开规范化字段，快照、首次到达与明确的 reduceOnly 可辨别', t => {
  const { first, of, rows } = capture(t);
  const f = { coin: 'xyz:MU', time: NOW - 100, oid: 11, tid: 22, px: '99.1', sz: '1.5', fee: '0.01', feeToken: 'USDC',
    startPosition: '-1.5', closedPnl: '0.1', side: 'B', hash: 'sensitive', cloid: 'private' };
  first.frame('userFills', { user: 'other', fills: [f] });
  first.frame('userFills', { user, isSnapshot: true, fills: [f, { ...f, coin: 'other:MU' }] });
  t.mock.timers.tick(15);
  first.frame('userFills', { user, isSnapshot: false, fills: [f, { ...f, coin: 'io:MU', side: 'A' }] });
  first.frame('userFills', { user, isSnapshot: 'true', fills: [{ ...f, tid: 33 }] });
  first.frame('orderUpdates', [{ user: 'other', order: { ...f, reduceOnly: true }, statusTimestamp: NOW }]);
  first.frame('orderUpdates', [{ order: f, statusTimestamp: NOW }, { order: { ...f, reduceOnly: false }, statusTimestamp: NOW }]);
  assert.deepEqual(of('fill').map(r => [r.coin, r.observedAt, r.isSnapshot, r.side, r.reduceOnly]),
    [['xyz:MU', NOW, true, 'buy', null], ['io:MU', NOW + 15, false, 'sell', null]]);
  assert.deepEqual(of('order'), [null, false].map(reduceOnly =>
    ({ kind: 'order', coin: 'xyz:MU', oid: 11, observedAt: NOW + 15, at: NOW, reduceOnly })));
  for (const forbidden of [user, 'sensitive', 'private', 'cloid', 'hash']) assert.ok(!JSON.stringify(rows).includes(forbidden));
});

test('目标成交列表损坏必须留缺口，其他市场不影响配对', t => {
  const { first, of } = capture(t);
  first.frame('userFills', { user, fills: [{ coin: 'BTC' }] });
  assert.equal(of('gap').length, 0);
  for (const fills of [null, [null], [{}], [{ coin: 'io:' }]]) {
    first.frame('userFills', { user, isSnapshot: false, fills });
    t.mock.timers.tick(1000);
    first.book('xyz:MU'); first.book('io:MU');
  }
  assert.equal(of('gap').filter(g => g.reason === 'invalidFill').length, 4);
});

test('接收两腿间发生时钟回拨，先到的未来价不能进入样本', t => {
  const { first, of } = capture(t);
  first.book('xyz:MU');
  t.mock.timers.setTime(NOW - 100);
  first.book('io:MU');
  assert.equal(of('sample').length, 0);
  assert.equal(of('gap')[0].aLagMs, -100);
});

test('断开后旧回调和单腿均失效，退避重订，停止后不再连接或发事件', t => {
  const { first, sockets, rows, of, stop } = capture(t);
  first.book('xyz:MU');
  first.onerror!();
  first.onclose!();
  t.mock.timers.tick(999);
  assert.equal(sockets.length, 1);
  t.mock.timers.tick(1);
  const second = sockets[1];
  second.onopen!();
  second.book('io:MU');
  first.book('xyz:MU');
  assert.equal(of('sample').length, 0);
  second.book('xyz:MU');
  assert.equal(of('sample').length, 1);
  second.close();
  t.mock.timers.tick(1_999);
  assert.equal(sockets.length, 2);
  t.mock.timers.tick(1);
  assert.equal(sockets.length, 3);
  sockets[2].close();
  stop(); stop();
  const count = rows.length;
  t.mock.timers.tick(60_000);
  assert.equal(sockets.length, 3);
  assert.equal(rows.length, count);
});

test('发送应用心跳，只有 pong 不能证明盘口在线，连接超时或主动停止均回收资源', t => {
  const { first, of, sockets, stop } = capture(t);
  t.mock.timers.tick(15_000);
  assert.deepEqual(first.sent.at(-1), { method: 'ping' });
  first.frame('pong', {});
  t.mock.timers.tick(5_000);
  assert.equal(of('disconnect')[0].reason, 'timeout');
  t.mock.timers.tick(1_000);
  assert.equal(sockets.length, 2);
  stop();
  assert.ok(sockets[1].closed);
  t.mock.timers.tick(60_000);
  assert.equal(sockets.length, 2);
});

test('旧连接无关闭应答时通知采集宿主退出重启', t => {
  let resets = 0;
  const { first } = capture(t, () => { resets++; });
  first.onerror!();
  t.mock.timers.tick(4999);
  assert.equal(resets, 0);
  t.mock.timers.tick(1);
  assert.equal(resets, 1);
});

test('盘口始终更新也不能掩盖用户成交订阅未确认', t => {
  const { first, of } = capture(t);
  for (let i = 0; i < 3; i++) {
    first.book('xyz:NVDA');
    t.mock.timers.tick(10_000);
  }
  assert.equal(of('disconnect')[0].reason, 'timeout');
  assert.ok(first.closed);
});
