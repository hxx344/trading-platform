import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createBookStream, parseBook } from '../src/crossex/books.ts';
import type { BookFrame } from '../src/crossex/market.ts';
import type { ModuleSse } from '../src/module-routes.ts';

const at = 1797525552423;
const gate = (id: number, t: number, rpi = false) => JSON.stringify({
  channel: rpi ? 'futures.rpi_order_book' : 'futures.order_book', event: 'all',
  result: { contract: 'KORU_USDT', t, id, l: '100', bids: [{ p: '6.713', s: 178 }],
    asks: [rpi ? { p: '6.714', s: 14894 } : { p: '6.715', s: 178 }] },
});
const binance = JSON.stringify({
  stream: 'koruusdt@depth20@100ms',
  data: { e: 'depthUpdate', T: at, E: at + 200, s: 'KORUUSDT', st: 1, u: 33, b: [['6.71', '151.8']], a: [['6.73', '52']] },
});
const okx = JSON.stringify({
  arg: { channel: 'books5', instId: 'KORU-USDT-SWAP' },
  data: [{ ts: String(at), seqId: 123, bids: [['6.7', '18', '0', '1']], asks: [['6.72', '201', '0', '2']] }],
});

test('CrossEx 只解码指定合约和全量频道，保留源时间、十进制深度和整数序列', () => {
  const raw = gate(123, at).replace('"id":123', '"id":9007199254740993').replace('"s":178', '"s":1517.999999999999999999');
  assert.deepEqual(parseBook('GATE', raw, '0.1'), {
    sequence: 9007199254740993n, book: { at, bids: [['6.713', '151.7999999999999999999']], asks: [['6.715', '17.8']] },
  });
  for (const bad of [gate(1, at, true), raw.replace('all', 'update'), raw.replace('KORU', 'BTC')]) {
    assert.equal(parseBook('GATE', bad, '0.1'), null, bad);
  }
  for (const bad of [
    raw.replace('6.715', '6.712'), raw.replace('"asks":[', '"asks":[{"p":"6.72","s":1},'),
    raw.replace('"bids":[', '"bids":[{"p":"6.71","s":1},'), raw.replace('"s":178', '"s":0'),
  ]) assert.deepEqual(parseBook('GATE', bad, '0.1')?.book, { at, bids: [], asks: [] }, bad);
  assert.equal(parseBook('RPI', raw, '0.1'), null);
  for (const bad of [binance.replace('depth20', 'depth'), binance.replace('KORU', 'BTC'), binance.replace('"st":1', '"st":2')]) {
    assert.equal(parseBook('BINANCE', bad, '1'), null);
  }
  for (const bad of [okx.replace('books5', 'books'), okx.replace('KORU', 'BTC'), okx.replace('{', '{"action":"update",')]) {
    assert.equal(parseBook('OKX', bad, '0.01'), null);
  }
});

class Socket {
  onopen?: () => void;
  onclose?: () => void;
  onmessage?: (event: { data: string }) => void;
  subscription = '';
  closed = false;
  send(raw: string) { this.subscription = raw; }
  close() { this.closed = true; }
  push(data: string) { this.onmessage!({ data }); }
}

class Page implements ModuleSse {
  controller = new AbortController();
  signal = this.controller.signal;
  closed = false;
  needsDrain = false;
  pendingBytes = 0;
  frames: BookFrame[] = [];
  last() { return this.frames.at(-1)!; }
  write(frame: string) { this.frames.push(JSON.parse(frame.slice(6))); return true; }
  end() { this.closed = true; }
  destroy() { this.closed = true; }
}

function fixture(t: TestContext) {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: at });
  const sockets: Socket[] = [], requests: string[] = [];
  const spec = { name: 'KORU_USDT', type: 'direct', status: 'trading', in_delisting: false, enable_decimal: false, quanto_multiplier: '0.1' };
  const stream = createBookStream(url => {
    const socket = new Socket();
    socket.subscription = url;
    sockets.push(socket);
    queueMicrotask(() => socket.onopen?.());
    return socket as unknown as WebSocket;
  }, async input => {
    requests.push(String(input));
    return Response.json(String(input).includes('instruments') ? { code: '0', data: [
      { instId: 'KORU-USDT-SWAP', ctType: 'linear', ctValCcy: 'KORU', ctVal: '0.01', state: 'live' },
    ] } : spec);
  });
  t.after(() => stream.stop());
  const latest = (key: string) => sockets.findLast(s => s.subscription.includes(key))!;
  return { stream, sockets, latest, requests, spec, tick: (ms = 200) => t.mock.timers.tick(ms) };
}

test('CrossEx 多页共享公开订阅，两套 Gate 各自转股，切腿与最后一页退出释放连接', async t => {
  const { stream, sockets, latest, requests, tick } = fixture(t);
  const first = new Page(), second = new Page(), other = new Page();
  assert.equal(sockets.length, 0);
  stream.start('BINANCE', first);
  stream.start('BINANCE', second);
  stream.start('OKX', other);
  tick();
  await setImmediate();
  assert.equal(sockets.length, 4);
  assert.equal(requests.length, 2);
  latest('futures.order_book').push(gate(1, at));
  latest('futures.rpi_order_book').push(gate(1, at, true));
  const bn = latest('koruusdt@depth20@100ms');
  bn.push(binance);
  latest('books5').push(okx);
  tick();
  assert.deepEqual(first.last(), second.last());
  assert.deepEqual(first.last().gate?.asks, [['6.715', '17.8']]);
  assert.deepEqual(first.last().rpi?.asks, [['6.714', '1489.4']]);
  assert.deepEqual(first.last().hedge?.bids, [['6.71', '151.8']]);
  assert.equal(first.last().hedge?.at, at);
  assert.equal(other.last().short, 'OKX');
  assert.deepEqual(other.last().hedge?.asks, [['6.72', '2.01']]);
  first.controller.abort();
  assert.equal(bn.closed, false);
  second.controller.abort();
  assert.deepEqual(sockets.filter(s => s.closed), [bn]);
  other.controller.abort();
  assert.ok(sockets.every(s => s.closed));
  tick(32000);
  assert.equal(sockets.length, 4);
  assert.equal(requests.length, 2);
});

test('CrossEx 拒收旧、未来、倒序或重放的快照，断线退避期间清空对应盘口，迟到回调不能污染重连', async t => {
  const { stream, latest, tick } = fixture(t);
  const page = new Page();
  stream.start('BINANCE', page);
  await setImmediate();
  const old = latest('futures.order_book');
  old.push(gate(11, at - 6000));
  old.push(gate(12, at + 1001));
  tick();
  assert.equal(page.last().gate, null);
  old.push(gate(1, at));
  old.push(gate(2, at - 1));
  old.push(gate(1, at + 200));
  tick();
  assert.equal(page.last().gate?.at, at);
  const late = old.onmessage!;
  old.onclose!();
  tick(800);
  assert.equal(page.last().gate, null);
  assert.equal(latest('futures.order_book'), old);
  tick();
  await setImmediate();
  const current = latest('futures.order_book');
  assert.notEqual(current, old);
  const time = Date.now();
  current.push(gate(2, time));
  late({ data: gate(3, time + 1) });
  tick();
  assert.equal(page.last().gate?.at, time);
  tick(15_000);
  tick(1000);
  await setImmediate();
  const reset = latest('futures.order_book');
  assert.notEqual(reset, current);
  reset.push(gate(1, Date.now()));
  tick();
  assert.equal(page.last().gate?.at, Date.now() - 200);
});

test('CrossEx 规格不可用时不猜张数，慢页背压不拖累正常页，停机后不再重连', async t => {
  const { stream, latest, tick, sockets, spec } = fixture(t);
  spec.quanto_multiplier = '';
  const page = new Page(), slow = new Page();
  slow.needsDrain = true;
  stream.start('BINANCE', page);
  stream.start('BINANCE', slow);
  await setImmediate();
  const normal = latest('futures.order_book');
  normal.push(gate(1, at));
  latest('futures.rpi_order_book').push(gate(1, at, true));
  tick();
  assert.equal(page.last().gate, null);
  assert.equal(page.last().rpi, null);
  spec.quanto_multiplier = '0.1';
  tick(5000);
  await setImmediate();
  normal.push(gate(2, Date.now()));
  tick();
  assert.deepEqual(page.last().gate?.bids, [['6.713', '17.8']]);
  assert.equal(slow.frames.length, 0);
  assert.ok(slow.closed);
  stream.stop();
  assert.ok(page.closed && sockets.every(s => s.closed));
  tick(20000);
  assert.equal(sockets.length, 3);
});

test('Gate 全量空侧立即撤销旧盘，倒序重放不得恢复，只有后续有效快照恢复', async t => {
  const { stream, latest, tick } = fixture(t);
  const page = new Page();
  stream.start('BINANCE', page);
  await setImmediate();
  const rpi = latest('futures.rpi_order_book');
  rpi.push(gate(10, at, true));
  tick();
  assert.equal(page.last().rpi?.asks[0][1], '1489.4');
  const empty = JSON.parse(gate(11, at + 200, true));
  empty.result.asks = [];
  rpi.push(JSON.stringify(empty));
  rpi.push(gate(10, at + 201, true));
  tick();
  assert.deepEqual(page.last().rpi, { at: at + 200, bids: [], asks: [] });
  rpi.push(gate(12, at + 400, true));
  tick();
  assert.equal(page.last().rpi?.asks[0][1], '1489.4');
  // 同一轮的空盘未单独发布，后续断线也不能允许更老的 REST 重新出现。
  const ordinary = latest('futures.order_book');
  ordinary.push(JSON.stringify({ ...empty, channel: 'futures.order_book' }));
  ordinary.push(gate(12, at + 600));
  tick();
  assert.equal(page.last().gate?.at, at + 600);
  assert.equal(page.last().withdrawn.gate, at + 200);
  ordinary.onclose!();
  tick();
  assert.equal(page.last().gate, null);
  assert.equal(page.last().withdrawn.gate, at + 200);
});

test('已连接的 Gate 两盘遇规格切换同时失效，按新乘数独立恢复，不影响币安', async t => {
  const { stream, latest, tick, spec } = fixture(t);
  const page = new Page();
  stream.start('BINANCE', page);
  await setImmediate();
  const push = (seq: number) => {
    latest('futures.order_book').push(gate(seq, Date.now()));
    latest('futures.rpi_order_book').push(gate(seq, Date.now(), true));
    latest('koruusdt').push(binance.replace(String(at), String(Date.now())).replace('"u":33', '"u":' + seq));
  };
  push(1);
  tick(14_800);
  push(2);
  spec.quanto_multiplier = '0.01';
  tick();
  assert.equal(page.last().gate?.bids[0][1], '17.8');
  await setImmediate();
  tick();
  assert.equal(page.last().gate, null);
  assert.equal(page.last().rpi, null);
  latest('futures.rpi_order_book').push(gate(3, Date.now(), true));
  tick();
  assert.equal(page.last().gate, null);
  assert.equal(page.last().rpi?.asks[0][1], '148.94');
  tick(10_000);
  push(4);
  tick(4400);
  push(5);
  spec.enable_decimal = true;
  tick();
  await setImmediate();
  tick();
  assert.equal(page.last().gate, null);
  assert.equal(page.last().rpi, null);
  assert.equal(page.last().hedge?.bids[0][1], '151.8');
});
