import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { filterCatalogRows } from '../src/crossex/catalog.ts';
import { createBookStream, parseBook } from '../src/crossex/books.ts';
import { bybitUpdate } from '../src/crossex/bybit-book.ts';
import { createMarket, type BookFrame } from '../src/crossex/market.ts';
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
  headers?: Record<string, string>;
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
  const stream = createBookStream((url, headers) => {
    const socket = new Socket();
    socket.headers = headers;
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
  assert.equal(page.last().withdrawn.gate, at);
  tick(5000);
  await setImmediate();
  const recovered = Date.now();
  normal.push(gate(2, recovered - 100));
  tick();
  assert.equal(page.last().gate, null);
  assert.equal(page.last().withdrawn.gate, recovered);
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
  const changedAt = Date.now();
  latest('futures.order_book').push(gate(90, changedAt - 100));
  latest('futures.rpi_order_book').push(gate(91, changedAt - 100, true));
  tick();
  assert.equal(page.last().gate, null);
  assert.equal(page.last().rpi, null);
  assert.equal(page.last().withdrawn.gate, changedAt);
  assert.equal(page.last().withdrawn.rpi, changedAt);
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
  for (const rpi of [false, true]) {
    const socket = latest(rpi ? 'futures.rpi_order_book' : 'futures.order_book');
    assert.equal(socket.headers?.['X-Gate-Size-Decimal'], '1');
    socket.push(gate(6, Date.now(), rpi).replace('"s":178', '"s":"0.25"'));
  }
  tick();
  assert.equal(page.last().gate?.bids[0][1], '0.0025');
  assert.equal(page.last().rpi?.bids[0][1], '0.0025');
  assert.equal(latest('koruusdt').headers, undefined);
  tick(14_000);
  push(7);
  spec.quanto_multiplier = '';
  tick(600);
  await setImmediate();
  const unavailableAt = Date.now();
  tick();
  assert.equal(page.last().gate, null);
  assert.equal(page.last().rpi, null);
  assert.equal(page.last().withdrawn.gate, unavailableAt);
  assert.equal(page.last().withdrawn.rpi, unavailableAt);
  spec.quanto_multiplier = '100';
  tick(2800);
  await setImmediate();
  const recoveredAt = Date.now();
  latest('futures.order_book').push(gate(8, unavailableAt + 100));
  latest('futures.rpi_order_book').push(gate(8, recoveredAt, true));
  tick();
  assert.equal(page.last().gate, null);
  assert.equal(page.last().rpi, null);
  assert.equal(page.last().withdrawn.gate, recoveredAt);
  assert.equal(page.last().withdrawn.rpi, recoveredAt);
  latest('futures.rpi_order_book').push(gate(8, Date.now(), true));
  tick();
  assert.equal(page.last().gate, null);
  assert.equal(page.last().rpi?.bids[0][1], '17800');
  assert.equal(page.last().withdrawn.rpi, recoveredAt);
});

const bybitFrame = (type: string, u: number, ts: number, b: string[][], a: string[][], seq = u * 27) =>
  JSON.stringify({ topic: 'orderbook.50.BTWUSDT', type, ts, data: { s: 'BTWUSDT', u, seq, b, a } });

test('Bybit 50 档持续合并十进制增量，重置、断档撤销、重连与迟到回调互相隔离', async t => {
  const { stream, latest, tick, sockets } = fixture(t);
  const page = new Page();
  stream.start('BINANCE', page, { legASymbol: 'GATE_FUTURE_KORU_USDT', legBSymbol: 'BYBIT_FUTURE_BTW_USDT' });
  await setImmediate();
  const ws = latest('orderbook.50.BTWUSDT');
  assert.equal(ws.headers, undefined);
  ws.push(bybitFrame('snapshot', 50, at, [['2.40', '10'], ['2.39', '2']], [['2.42', '5']]));
  ws.push(JSON.stringify({ op: 'subscribe', success: true }));
  ws.push(bybitFrame('delta', 51, at + 20, [['2.400', '0'], ['2.399999999999999999', '3']], [['2.4200', '9']]));
  ws.push(bybitFrame('delta', 51, at + 40, [], [['2.42', '999']]));
  tick();
  assert.deepEqual(page.last().hedge, {
    at: at + 20, bids: [['2.399999999999999999', '3'], ['2.39', '2']], asks: [['2.42', '9']],
  });
  for (let u = 52; u <= 68; u++) {
    ws.push(bybitFrame('delta', u, Date.now(), [], [['2.42', String(u)]]));
    tick(1000);
    assert.equal(page.last().hedge?.asks[0][1], String(u));
  }
  assert.equal(ws.closed, false);
  assert.equal(page.last().hedge?.at, Date.now() - 1000);
  ws.push(bybitFrame('snapshot', 1, Date.now(), [['2.33', '1']], [['2.4', '10']]));
  ws.push(bybitFrame('delta', 2, Date.now(), [['2.34', '6']], []));
  tick();
  assert.deepEqual(page.last().hedge?.bids, [['2.34', '6'], ['2.33', '1']]);
  const invalidAt = Date.now(), late = ws.onmessage!;
  ws.push(bybitFrame('delta', 4, invalidAt, [], [['2.4', '11']]));
  tick();
  assert.equal(ws.closed, true);
  assert.equal(page.last().hedge, null);
  assert.equal(page.last().withdrawn.hedge, invalidAt);
  tick(800);
  await setImmediate();
  const reconnected = latest('orderbook.50.BTWUSDT');
  assert.notEqual(reconnected, ws);
  reconnected.push(bybitFrame('snapshot', 6, Date.now(), [['2.31', '5']], [['2.4', '45']]));
  late({ data: bybitFrame('delta', 7, Date.now(), [['2.32', '9']], []) });
  tick();
  assert.deepEqual(page.last().hedge?.bids, [['2.31', '5']]);
  assert.equal(page.last().withdrawn.hedge, invalidAt);
  const removedAt = Date.now() + 100;
  reconnected.push(bybitFrame('delta', 7, removedAt, [['2.31', '0']], []));
  tick();
  assert.equal(page.last().hedge, null);
  assert.equal(page.last().withdrawn.hedge, removedAt);
  page.controller.abort();
  assert.ok(sockets.every(socket => socket.closed));
});

test('Bybit 短断线同序快照只作增量基线，不续期旧盘；超前时间不能抬高撤盘界限', async t => {
  const { stream, latest, tick } = fixture(t);
  const page = new Page();
  stream.start('BINANCE', page, { legASymbol: 'BYBIT_FUTURE_BTW_USDT', legBSymbol: 'GATE_FUTURE_KORU_USDT' });
  await setImmediate();
  const old = latest('orderbook.50.BTWUSDT');
  const frame = bybitFrame('snapshot', 50, at, [['2.4', '15']], [['2.41', '10']]);
  old.push(frame);
  tick();
  assert.equal(page.last().gate?.at, at);
  old.onclose!();
  tick(1000);
  await setImmediate();
  const current = latest('orderbook.50.BTWUSDT');
  current.push(frame);
  tick();
  assert.equal(page.last().gate, null);
  current.push(bybitFrame('delta', 51, Date.now(), [['2.4', '23']], []));
  tick();
  assert.equal(page.last().gate?.bids[0][1], '23');
  assert.equal(page.last().gate?.asks[0][1], '10');
  assert.equal(page.last().withdrawn.gate, 0);
  const received = Date.now();
  current.push(bybitFrame('delta', 52, received + 1001, [], [['2.41', '0']]));
  tick();
  assert.equal(page.last().withdrawn.gate, received);
  assert.equal(page.last().gate, null);
});

test('Bybit 一次换掉 50 档，过期、无基线、乱序、错标、坏档与交叉盘不续期', () => {
  const side = (start: number) => Array.from({ length: 50 }, (_, i) => [String(start - i), '10']);
  const read = (raw: string, prev?: ReturnType<typeof bybitUpdate>) => bybitUpdate(raw, 'BTWUSDT', prev ?? undefined, at);
  const initial = bybitFrame('snapshot', 50, at, side(200), [['201', '2']]);
  const first = read(initial)!;
  const zero = side(200).map(([px]) => [px, '0']);
  const changed = read(bybitFrame('delta', 51, at, [...zero, ...side(100)], []), first);
  assert.deepEqual(changed?.book.bids, side(100));
  assert.deepEqual(first.book.bids, side(200));
  const delta = (b: string[][]) => bybitFrame('delta', 51, at, b, []);
  assert.throws(() => read(delta(zero)));
  assert.throws(() => bybitUpdate(bybitFrame('delta', 51, at + 6000, [['200', '5']], []), 'BTWUSDT', first, at + 6000));
  for (const raw of [
    'invalid', initial.replace('"s":"BTWUSDT"', '"s":"ETHUSDT"'),
    bybitFrame('snapshot', 52, at - 6000, side(100), [['201', '2']]),
    bybitFrame('delta', 51, at + 1001, [['200', '1']], []),
    bybitFrame('delta', 51, at - 1, [['200', '1']], []),
    bybitFrame('delta', 51, at, [['200', '1']], [], 1),
    delta([['200.0', '1'], ['200', '3']]), delta([['200', '-1']]), delta([['200', 'NaN']]),
    delta([['150', '1']]), delta([['150', '0']]), delta([...zero, ['201', '1']]), delta(zero), delta([]),
  ]) assert.throws(() => read(raw, first), raw);
  assert.equal(read(initial.replaceAll('BTWUSDT', 'ETHUSDT'), first), null);
});

test('P1-13: market.ts 高 Age 与慢响应按真实源时间收紧缓存 TTL，不再持续返回过期 ruleAt', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: at });
  let symbolAge = '20';
  let calls = 0;
  const gateSym = 'GATE_FUTURE_KORU_USDT', bnSym = 'BINANCE_FUTURE_KORU_USDT', okxSym = 'OKX_FUTURE_KORU_USDT';
  const tier = { tier: '1', min_risk_limit_value: '0', max_risk_limit_value: '1000000', maintenance_rate: '0.01', quick_cal_amount: '0', leverage_max: '25' };
  const feed = createMarket(async input => {
    const key = new URL(String(input)).pathname.split('/').at(-1)!;
    if (key === 'symbols') {
      calls++;
      return Response.json([gateSym, bnSym, okxSym].map(symbol => ({
        symbol, exchange_type: symbol.split('_')[0], support_cross: 'true', business_type: 'FUTURE', state: 'live', delist_time: '0',
        min_size: '0.1', min_notional: null, lot_size: '0.1', tick_size: '0.001', max_limit_size: '100000', max_market_size: '40000', default_leverage: '5',
      })), { headers: { age: symbolAge } });
    }
    return Response.json([gateSym, bnSym, okxSym].map(symbol => ({ symbol, tiers: [tier] })), { headers: { age: symbolAge } });
  });

  // 1) Age: 20s -> res.at = at - 20_000，res.at + 15_000 < now，TTL 应立即收紧至 500ms 而非 15s
  const r1 = await feed.readRule!('GATE', false);
  assert.equal(r1.ruleAt, at - 20_000);
  assert.equal(calls, 1);

  t.mock.timers.tick(400);
  const r2 = await feed.readRule!('GATE', false);
  assert.equal(calls, 1, '500ms 保护窗内合并请求避免打爆上游');
  assert.equal(r2.ruleAt, at - 20_000);

  // 600ms 后必须重新拉取（旧代码会卡 15 秒持续命中过期缓存）
  symbolAge = '10';
  t.mock.timers.tick(200);
  const r3 = await feed.readRule!('GATE', false);
  assert.equal(calls, 2);
  assert.equal(r3.ruleAt, Date.now() - 10_000);

  // 2) 中等 Age: 10s -> 剩余缓存窗为 15s - 10s = 5s（非完整 15s）
  t.mock.timers.tick(4900);
  await feed.readRule!('GATE', false);
  assert.equal(calls, 2);
  symbolAge = '0';
  t.mock.timers.tick(200);
  const r4 = await feed.readRule!('GATE', false);
  assert.equal(calls, 3);
  assert.equal(r4.ruleAt, Date.now());
});

test('P1-13: books.ts 高 Age 乘数按源时间收紧刷新，且乘数过期期间 onmessage 不吞帧推进序号', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: at });
  const sockets: Socket[] = [];
  let gateAge = '30';
  let specRequests = 0;
  const spec = { name: 'KORU_USDT', type: 'direct', status: 'trading', in_delisting: false, enable_decimal: false, quanto_multiplier: '0.1' };
  const stream = createBookStream(url => {
    const socket = new Socket();
    socket.subscription = url;
    sockets.push(socket);
    queueMicrotask(() => socket.onopen?.());
    return socket as unknown as WebSocket;
  }, async () => {
    specRequests++;
    return Response.json(spec, { headers: { age: gateAge } });
  });
  t.after(() => stream.stop());
  const latest = (key: string) => sockets.findLast(s => s.subscription.includes(key))!;

  const page = new Page();
  stream.start('BINANCE', page);
  await setImmediate();
  assert.equal(specRequests, 1);

  // 此时 multiplier.at = at - 30_000（已满 30s 过期）：推入 seq=50 不得吞帧推进 lastSequence/deadline
  const ord = latest('futures.order_book');
  ord.push(gate(50, Date.now()));
  t.mock.timers.tick(200);
  assert.equal(page.last().gate, null);

  // 1s 后（而非 15s！）应重新拉取乘数并恢复新鲜
  gateAge = '0';
  t.mock.timers.tick(1000);
  await setImmediate();
  assert.equal(specRequests, 2, '高 Age 乘数应在 1s 后刷新而非黑屏等待 15s');
  const recoveredAt = Date.now();
  ord.push(gate(50, recoveredAt - 1));
  t.mock.timers.tick(200);
  assert.equal(page.last().gate, null);
  assert.equal(page.last().withdrawn.gate, recoveredAt);

  // 关键断言：之前在过期窗口推过的同序号 seq=50 帧未被吞掉，现在带新鲜时间可直接被接受！
  const freshAt = Date.now();
  ord.push(gate(50, freshAt));
  t.mock.timers.tick(200);
  assert.equal(page.last().gate?.at, freshAt);
  assert.deepEqual(page.last().gate?.bids, [['6.713', '17.8']]);
});

test('P2-8: 安静盘口满 15s 重连后等序号首包（OKX books5）正确恢复并推进 deadline，同连接与短期重放仍拒收', async t => {
  const { stream, latest, tick } = fixture(t);
  const page = new Page();
  stream.start('OKX', page);
  await setImmediate();

  const makeOkx = (seqId: number, ts: number) => JSON.stringify({
    arg: { channel: 'books5', instId: 'KORU-USDT-SWAP' },
    data: [{ ts: String(ts), seqId, bids: [['6.7', '18', '0', '1']], asks: [['6.72', '201', '0', '2']] }],
  });

  // 1) 初始连接接收 seqId=123
  const ws1 = latest('books5');
  ws1.push(makeOkx(123, Date.now()));
  tick();
  assert.equal(page.last().hedge?.at, at);

  // 同连接内等序号（即使源时间更新）仍必须拒收
  tick(400);
  ws1.push(makeOkx(123, Date.now()));
  tick();
  assert.equal(page.last().hedge?.at, at);

  // 2) 短暂断线（<6s）重连后的等序号首包仍拒收
  ws1.onclose!();
  tick(1000);
  await setImmediate();
  const ws2 = latest('books5');
  assert.notEqual(ws2, ws1);
  ws2.push(makeOkx(123, Date.now()));
  tick();
  assert.equal(page.last().hedge, null, '重连未满 6s 时等序号不得重置基准');

  // 3) 满 6s 后再重连：源时间未前进（<= lastAt）的等序号仍拒收；源时间更新的等序号首包必须接受并推进 deadline
  tick(8000); // ws2 满 8s deadline 断开
  tick(2000); // retry 退避重连
  await setImmediate();
  const ws3 = latest('books5');
  assert.notEqual(ws3, ws2);
  ws3.push(makeOkx(123, at)); // ts <= lastAt -> 拒收
  tick();
  assert.equal(page.last().hedge, null);

  const recoveredAt = Date.now();
  ws3.push(makeOkx(123, recoveredAt)); // first=true && received - lastAt >= 6000 && ts > lastAt -> 接受！
  tick();
  assert.equal(page.last().hedge?.at, recoveredAt);

  // 首包推进 deadline 至 +15s（不会在 8s 处陷入断连循环），但同连接后续再推等序号仍拒收
  tick(8200);
  assert.equal(ws3.closed, false, '等序号首包推进 deadline 后不应在 8s 断连循环');
  ws3.push(makeOkx(123, Date.now()));
  tick();
  assert.equal(page.last().hedge?.at, recoveredAt);
});

test('空盘或单边撤盘标记后断线必须将盘口置为 null，同时持续保留 withdrawn 时刻', async t => {
  const { stream, latest, tick } = fixture(t);
  const page = new Page();
  stream.start('BINANCE', page);
  await setImmediate();

  const rpi = latest('futures.rpi_order_book');
  rpi.push(gate(10, at, true));
  tick();
  assert.equal(page.last().rpi?.asks[0]?.[1], '1489.4');

  // 推入卖盘为空的单边快照 -> parseBook 归一化为双空撤盘帧
  const askWithdrawn = JSON.parse(gate(11, at + 200, true));
  askWithdrawn.result.bids = [];
  rpi.push(JSON.stringify(askWithdrawn));
  tick();
  assert.deepEqual(page.last().rpi, { at: at + 200, bids: [], asks: [] });
  assert.equal(page.last().withdrawn.rpi, at + 200);

  // 断线后 rpi 必须置为 null（表示断源），而 withdrawn.rpi 继续保留
  rpi.onclose!();
  tick();
  assert.equal(page.last().rpi, null, '撤盘帧后断线不得残留非 null 空对象');
  assert.equal(page.last().withdrawn.rpi, at + 200);
});

test('P1-19/P1-11 回归：HL fresh 绕过 1s mark 缓存、按合约目录订阅唯一行情、books.ts 隔离 xyz/主盘并捕获 close 异常、只读所缺规格拒绝盘口', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: at });
  let metaCalls = 0;
  let bookCalls = 0;
  let markPx = '100.0';
  const fetchMock: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.includes('/crossex/rule/symbols')) {
      return Response.json([{
        symbol: 'HYPERLIQUID_FUTURE_BTC_USDC', exchange_type: 'HYPERLIQUID', business_type: 'FUTURE', tag: '',
        state: 'live', delist_time: '0', support_cross: 'true', support_rpi: 'false',
        lot_size: '0.01', tick_size: '0.1', min_size: '0.01', min_notional: '10',
        contract_size: null, max_limit_size: '100', max_market_size: '50', default_leverage: '20',
      }]);
    }
    if (url.includes('/crossex/rule/risk_limits')) {
      return Response.json([{
        symbol: 'HYPERLIQUID_FUTURE_BTC_USDC',
        tiers: [{
          tier: '1', min_risk_limit_value: '0', max_risk_limit_value: '100000',
          leverage_max: '20', maintenance_rate: '0.005', quick_cal_amount: '0',
        }],
      }]);
    }
    if (url.includes('/crossex/rule/open_capacity')) {
      return Response.json([{ symbol: 'HYPERLIQUID_FUTURE_BTC_USDC', position_side: 'LONG', available_to_open_notional: '50000' }]);
    }
    if (url.includes('api.hyperliquid.xyz/info')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as { type: string; coin?: string; dex?: string };
      if (body.type === 'l2Book') {
        bookCalls++;
        assert.equal(body.coin, 'BTC');
        return Response.json({
          coin: body.coin,
          levels: [[{ px: '99.9', sz: '5' }], [{ px: '100.1', sz: '5' }]],
          time: Date.now(),
        });
      }
      if (body.type === 'metaAndAssetCtxs') {
        metaCalls++;
        if (body.dex === 'xyz') {
          return Response.json([{ universe: [{ name: 'xyz:EWY' }] }, [{ markPx: '50', funding: '0' }]]);
        }
        return Response.json([{ universe: [{ name: 'BTC', szDecimals: 2 }] }, [{ markPx, funding: '0.0001' }]]);
      }
    }
    return new Response('not found', { status: 404 });
  };
  const mkt = createMarket(fetchMock);
  const q1 = await mkt.readQuoteBySymbol!('HYPERLIQUID_FUTURE_BTC_USDC', 'LONG', { fresh: true, capacity: false, funding: false });
  assert.equal(q1.error, null);
  assert.equal(q1.mark, '100');
  assert.equal(q1.bid, '99.9');
  assert.equal(q1.ask, '100.1');
  const prevMeta = metaCalls;
  const prevBook = bookCalls;

  // fresh: true (ttl=0) 必须在 100ms 后绕过 1s ruleTtl，重新拉取最新 markPx
  t.mock.timers.tick(100);
  markPx = '102.5';
  const q2 = await mkt.readQuoteBySymbol!('HYPERLIQUID_FUTURE_BTC_USDC', 'LONG', { fresh: true, capacity: false, funding: false });
  assert.equal(q2.mark, '102.5');
  assert.ok(metaCalls > prevMeta, 'fresh: true 必须绕过 mark 缓存');
  assert.ok(bookCalls > prevBook, 'fresh: true 必须绕过盘口缓存');

  // P1-11: 只读交易所无对应原生规格时不得错误回退到 Gate
  for (const sym of ['DERIBIT_FUTURE_EWY_USDC', 'LIGHTER_FUTURE_BTC_USDC', 'ASTER_FUTURE_ETH_USDT', 'KRAKEN_FUTURE_BTC_USD']) {
    const bad = await mkt.readQuoteBySymbol!(sym, 'LONG', { fresh: true, capacity: false, funding: false });
    assert.match(bad.error ?? '', /原生合约或数量规格不可用.*仅供查看行情/);
    assert.equal(bad.bid, null);
    assert.equal(bad.rule, null);
  }

  // P1-19: books.ts 隔离 xyz:BTC 与 BTC 帧，且 previous.close() 抛错不影响重连
  class HlSocket extends Socket {
    sent: string[] = [];
    throwOnClose = false;
    override send(raw: string) { this.sent.push(raw); this.subscription = raw; }
    override close() {
      this.closed = true;
      if (this.throwOnClose) throw new Error('close boom');
    }
  }
  const hlSockets: HlSocket[] = [];
  const bs = createBookStream(url => {
    const s = new HlSocket();
    s.subscription = url;
    hlSockets.push(s);
    queueMicrotask(() => s.onopen?.());
    return s as unknown as WebSocket;
  }, fetchMock);
  t.after(() => bs.stop());
  const page = new Page();
  bs.start('BINANCE', page, { legASymbol: 'HYPERLIQUID_FUTURE_BTC_USDC', legBSymbol: 'HYPERLIQUID_FUTURE_BTC_USDC' });
  await setImmediate();
  t.mock.timers.tick(200);
  await setImmediate();
  const hlWs = hlSockets.find(s => s.sent.some(m => m.includes('l2Book')))!;
  assert.ok(hlWs);
  // 仅允许主盘，其他 DEX 的同名合约不参与订阅或回退。
  hlWs.push(JSON.stringify({
    channel: 'l2Book',
    data: { coin: 'BTC', time: Date.now() + 10, levels: [[{ px: '100', sz: '2' }], [{ px: '100.2', sz: '2' }]] },
  }));
  hlWs.push(JSON.stringify({
    channel: 'l2Book',
    data: { coin: 'xyz:BTC', time: Date.now() + 20, levels: [[{ px: '50', sz: '9' }], [{ px: '50.2', sz: '9' }]] },
  }));
  t.mock.timers.tick(200);
  assert.equal(page.last().gate?.bids[0]?.[0], '100');
  assert.deepEqual(hlWs.sent.map(raw => JSON.parse(raw).subscription.coin), ['BTC']);
  // previous.close() 抛错时断线重连不崩溃
  hlWs.throwOnClose = true;
  assert.doesNotThrow(() => hlWs.onclose?.());
});

const liveInfo = (symbol: string, tag = '') => ({
  symbol, tag, exchange_type: symbol.split('_')[0], business_type: 'FUTURE', state: 'live', delist_time: '0',
  support_cross: true, lot_size: '0.0001', tick_size: '0.1', min_size: '0.0001', min_notional: null,
  max_limit_size: '100', max_market_size: '50', default_leverage: '5',
});
const tiers = [{ tier: '1', min_risk_limit_value: '0', max_risk_limit_value: '100000',
  leverage_max: '20', maintenance_rate: '0.005', quick_cal_amount: '0' }];

test('OKX USDC 按 X-Perps 合约族取唯一活跃合约，核对单位和日期，REST 与 WS 一致', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: at });
  const symbol = 'OKX_FUTURE_BTC_USDC', instFamily = 'BTC-USD_UM_XPERP';
  const info = { instFamily, instId: instFamily + '-310404', ruleType: 'xperp', instType: 'FUTURES', settleCcy: 'USD',
    state: 'live', ctType: 'linear', ctValCcy: 'BTC', ctMult: '1', ctVal: '0.0001', lotSz: '1', minSz: '1', tickSz: '0.1',
    expTime: String(at + 86400_000) };
  let instruments = [info], wrongBook = false;
  const calls: string[] = [];
  const mock: typeof fetch = async input => {
    const url = new URL(String(input));
    const ok = (...data: object[]) => Response.json({ code: '0', data });
    if (url.pathname.endsWith('/symbols')) return Response.json([liveInfo(symbol)]);
    if (url.pathname.endsWith('/risk_limits')) return Response.json([{ symbol, tiers }]);
    if (url.pathname.endsWith('/instruments')) {
      if (url.search !== '?instType=FUTURES&instFamily=' + instFamily) return ok();
      return ok(...instruments);
    }
    calls.push(url.search);
    const instId = url.searchParams.get('instId'), ts = Date.now();
    if (url.pathname.endsWith('/books')) return ok({ ts, instId: wrongBook ? 'BTC-USDT-SWAP' : instId,
      bids: [['100', '1234']], asks: [['101', '45']] });
    if (url.pathname.endsWith('/mark-price') && url.searchParams.get('instType') === 'FUTURES') return ok({ ts, instId, markPx: '100.1' });
    return ok({ ts, instId, fundingTime: ts + 60_000, fundingRate: '-0.0001' });
  };
  const market = createMarket(mock);
  const read = () => market.readQuoteBySymbol!(symbol, 'LONG', { fresh: true, capacity: false });
  const quote = await read();
  assert.equal(quote.error, null);
  assert.deepEqual(quote.bids, [['100', '0.1234']]);
  assert.equal(quote.mark, '100.1');
  assert.equal(quote.funding, '-0.0001');
  assert.equal(calls.length, 3);
  assert.ok(calls.every(s => s.includes(info.instId)));
  wrongBook = true;
  assert.equal((await read()).bid, null);
  calls.length = 0;
  for (const bad of [[info, info], [], ...[
    { ruleType: 'pre_market' }, { instFamily: 'BTC-USD' }, { instId: 'BTC-USD-SWAP' }, { ctVal: '1' },
    { minSz: '2' }, { tickSz: '1' }, { ctType: 'inverse' }, { expTime: String(at) }, { settleCcy: 'BTC' },
  ].map(change => [{ ...info, ...change }])]) {
    instruments = bad;
    const q = await read();
    assert.equal(q.bid, null);
    assert.equal(q.mark, null);
  }
  assert.equal(calls.length, 0);
  instruments = [info];
  const sockets: Socket[] = [];
  const stream = createBookStream(() => {
    const ws = new Socket();
    sockets.push(ws);
    queueMicrotask(() => ws.onopen?.());
    return ws as unknown as WebSocket;
  }, mock);
  t.after(() => stream.stop());
  const page = new Page();
  stream.start('BINANCE', page, { legASymbol: symbol, legBSymbol: symbol });
  const tick = async (ms = 200) => { await setImmediate(); t.mock.timers.tick(ms); await setImmediate(); };
  await tick();
  assert.equal(JSON.parse(sockets[0].subscription).args[0].instId, info.instId);
  const frame = (id: string, seqId: number) => JSON.stringify({ arg: { channel: 'books5', instId: id },
    data: [{ seqId, ts: Date.now(), bids: [['100', '1234']], asks: [['101', '45']] }] });
  sockets[0].push(frame(info.instId, 500));
  await tick();
  assert.deepEqual(page.last().gate?.bids, quote.bids);
  instruments = [{ ...info, instId: instFamily + '-310704' }];
  await tick(14_600);
  await tick();
  assert.equal(sockets[0].closed, true);
  assert.equal(page.last().gate, null);
  assert.equal(page.last().withdrawn.gate, at + 15_000);
  sockets[1].push(frame(info.instId, 501));
  await tick();
  assert.equal(page.last().gate, null);
  sockets[1].push(frame(instruments[0].instId, 1));
  await tick();
  assert.deepEqual(page.last().gate?.asks, quote.asks);
});

test('Hyperliquid 指定 DEX 精确匹配，空盘、串标、错位和跨小时缓存不能冒充有效行情', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_001_000 });
  const symbol = 'HYPERLIQUID_FUTURE_EWY_USDC';
  const contract = { ...liveInfo(symbol, 'para'), max_limit_size: null, max_market_size: null };
  let coin = 'para:EWY', bad = '', posts = 0;
  const mock: typeof fetch = async (input, init) => {
    if (String(input).includes('/symbols')) return Response.json([contract]);
    if (String(input).includes('/risk_limits')) return Response.json([{ symbol, tiers }]);
    posts++;
    const body = JSON.parse(String(init?.body));
    if (body.type === 'l2Book') return Response.json({
      coin: bad === 'coin' ? 'EWY' : body.coin, time: Date.now(),
      levels: bad === 'empty' ? [[], []] : [[{ px: '10', sz: '1' }], [{ px: '11', sz: '2' }]],
    });
    const asset = { name: body.dex + ':EWY', isDelisted: bad === 'delisted' };
    return Response.json([{ universe: [{ name: bad === 'duplicate' ? coin : 'EWY' }, asset] },
      [{ markPx: '99' }, ...bad === 'short' ? [] : [{ markPx: '10.5', funding: '0' }]]],
    { headers: { Age: bad === 'hour' ? '20' : '0' } });
  };
  const feed = createMarket(mock);
  const read = () => feed.readQuoteBySymbol!(symbol, 'LONG', { capacity: false });
  assert.equal(filterCatalogRows([contract])[0].maxLimit, null);
  for (const tag of ['para', 'xyz', 'io']) {
    contract.tag = tag;
    coin = tag + ':EWY';
    t.mock.timers.tick(15000);
    if (tag !== 'para') {
      assert.equal((await read()).bid, null, '不能用换市场时刻的旧深度');
      t.mock.timers.tick(1100);
    }
    const q = await read();
    assert.equal(q.bookSpec?.native, coin);
    assert.equal(q.bid, '10');
    assert.equal(q.mark, '10.5');
    assert.equal(q.funding, '0');
    assert.equal(q.rule, null);
    assert.match(q.error!, /缺少单笔上限/);
  }
  t.mock.timers.tick(3_600_000 - 45000);
  for (bad of ['hour', 'coin', 'empty', 'short', 'delisted', 'duplicate']) {
    t.mock.timers.tick(1100);
    const q = await read();
    assert.equal(q.withdrawnAt, bad === 'empty' ? Date.now() : undefined);
    if (bad === 'hour') {
      assert.equal(q.markAt, Date.now() - 20_000);
      assert.equal(q.nextFunding, null);
    } else if (bad === 'coin' || bad === 'empty') {
      assert.equal(q.bid, null);
      assert.equal(q.mark, '10.5');
    } else assert.equal(q.mark, null);
  }
  const before = posts;
  contract.tag = 'other';
  t.mock.timers.tick(15000);
  assert.deepEqual(filterCatalogRows([contract]), []);
  assert.equal((await read()).bid, null);
  assert.equal(posts, before);
});

test('Binance 可省略 REST 深度标识，显式标识及推送交易对不一致时拒绝', async () => {
  const symbol = 'BINANCE_FUTURE_BTC_USDC';
  let fields = {};
  const market = createMarket(async input => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith('/symbols')) return Response.json([liveInfo(symbol)]);
    if (path.endsWith('/risk_limits')) return Response.json([{ symbol, tiers }]);
    if (path.endsWith('/premiumIndex')) return Response.json({ symbol: 'BTCUSDC', time: Date.now(), markPrice: '100' });
    return Response.json({ T: Date.now(), bids: [['99', '1']], asks: [['101', '2']], ...fields });
  });
  const read = () => market.readQuoteBySymbol!(symbol, 'LONG', { fresh: true, capacity: false });
  assert.equal((await read()).bid, '99');
  for (fields of [{ s: 'BTCUSDT' }, { symbol: 'ETHUSDC' }, { ps: 'BTCUSDT' }]) assert.equal((await read()).bid, null);
  assert.equal(parseBook('BINANCE', binance.replace('"st":1', '"st":1,"ps":"BTCUSDC"'), '1'), null);
});

test('Bybit USDC 的 REST、标记价、资金费和推送仅使用 BASEPERP', async t => {
  const { stream, latest, tick } = fixture(t);
  const symbol = 'BYBIT_FUTURE_BTC_USDC';
  const page = new Page();
  stream.start('BINANCE', page, { legASymbol: symbol, legBSymbol: symbol });
  await setImmediate();
  const ws = latest('orderbook.50.BTCPERP');
  ws.push(bybitFrame('snapshot', 1, at, [['100', '2']], [['101', '3']]).replaceAll('BTWUSDT', 'BTCPERP'));
  tick();
  assert.equal(page.last().gate?.bids[0][0], '100');
  let responseSymbol = 'BTCPERP';
  const feed = createMarket(async input => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/symbols')) return Response.json([liveInfo(symbol)]);
    if (url.pathname.endsWith('/risk_limits')) return Response.json([{ symbol, tiers }]);
    if (url.searchParams.get('symbol') !== 'BTCPERP') return Response.json({ retCode: 1 });
    return Response.json({ retCode: 0, time: at, result: url.pathname.endsWith('/orderbook')
      ? { s: responseSymbol, ts: at, b: [['100', '2']], a: [['101', '3']] }
      : { category: 'linear', list: [{ symbol: responseSymbol, markPrice: '100.1', fundingRate: '0.001', nextFundingTime: at + 60_000 }] } });
  });
  const read = () => feed.readQuoteBySymbol!(symbol, 'LONG', { fresh: true, capacity: false });
  const q = await read();
  assert.equal(q.error, null);
  assert.deepEqual(q.asks, page.last().gate?.asks);
  assert.equal(q.mark, '100.1');
  assert.equal(q.funding, '0.001');
  responseSymbol = 'BTCUSDT';
  const bad = await read();
  assert.equal(bad.mark, null);
  assert.equal(bad.bid, null);
});

for (const venue of ['DERIBIT', 'ASTER'] as const) {
  const deribit = venue === 'DERIBIT';
  const base = deribit ? 'BTC' : '币安人生';
  const quote = deribit ? 'USDC' : 'USDT';
  const native = deribit ? 'BTC_USDC-PERPETUAL' : '币安人生USDT';
  const symbol = venue + '_FUTURE_' + base + '_' + quote;
  const channel = 'book.' + native + '.none.20.100ms';
  const step = deribit ? '0.0001' : '1';
  const bids = [[100, deribit ? 0.7817 : 409]], asks = [[100.1, 9]];
  function source() {
    const rule = { symbol, business_type: 'FUTURE', exchange_type: venue, delist_time: 0, state: 'live',
      lot_size: step, tick_size: '0.1', min_size: step, max_limit_size: '1000', max_market_size: '500', default_leverage: '3' };
    const contract = { instrument_name: native, base_currency: base, quote_currency: quote, settlement_currency: quote,
      kind: 'future', state: 'open', is_active: true, instrument_type: 'linear', settlement_period: 'perpetual',
      tick_size: 0.1, contract_size: step, min_trade_amount: step };
    const asset = { symbol: native, pair: native, contractType: 'PERPETUAL', status: 'TRADING', baseAsset: base,
      quoteAsset: quote, marginAsset: quote, filters: [{ filterType: 'LOT_SIZE', stepSize: step, minQty: step },
        { filterType: 'PRICE_FILTER', tickSize: '0.1' }] };
    const depth = { bids, asks, state: 'open', timestamp: at, T: at, instrument_name: native, symbol: native,
      change_id: 3, lastUpdateId: 3, current_funding: -1.41e-7, funding_8h: 0.9, mark_price: 100.01 };
    const mark = { symbol: native, time: at, markPrice: '100.01', lastFundingRate: '0.0001', nextFundingTime: at + 20_000 };
    const load: typeof fetch = async input => {
      const path = new URL(String(input));
      if (path.pathname.endsWith('/symbols')) return Response.json([rule]);
      if (path.hostname === 'www.deribit.com' && path.searchParams.get('instrument_name') === native) {
        return Response.json({ jsonrpc: '2.0', result: path.pathname.endsWith('get_instrument') ? contract : depth });
      }
      if (path.hostname === 'fapi.asterdex.com') {
        if (path.pathname.endsWith('exchangeInfo')) return Response.json({ symbols: [asset] });
        if (path.searchParams.get('symbol') === native) return Response.json(path.pathname.endsWith('depth') ? depth : mark);
      }
      return Response.json([]);
    };
    return { contract, asset, depth, mark, rule, load };
  }

  test(venue + ' 仅接收对应线性合约，保留标的数量、费率周期及撤销时间，阻断交易规则', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: at });
    const { contract, asset, depth, mark, rule, load } = source();
    assert.equal(filterCatalogRows([rule])[0].symbol, symbol);
    const feed = createMarket(load);
    const read = () => feed.readQuoteBySymbol!(symbol, 'LONG', { fresh: true });
    const q = await read();
    assert.equal(q.bookSpec?.native, native);
    assert.deepEqual(q.change, { at, id: '3', empty: false });
    assert.deepEqual(q.bids, [['100', deribit ? '0.7817' : '409']]);
    assert.equal(q.mark, '100.01');
    assert.equal(q.funding, deribit ? '-0.000000141' : '0.0001');
    assert.equal(q.nextFunding, deribit ? null : mark.nextFundingTime);
    assert.equal(q.rule, null);
    assert.equal(q.capacityAt, deribit ? 0 : at);
    assert.equal(feed.isBookCurrent!(q), false);
    assert.match(q.error!, /仅供查看行情/);
    if (deribit) {
      const exponent = createMarket(async input => {
        const res = await load(input);
        if (!String(input).includes('get_order_book')) return res;
        return new Response((await res.text()).replace('0.7817', '1.0e4'));
      });
      assert.equal((await exponent.readQuoteBySymbol!(symbol, 'LONG')).bids[0][1], '10000');
      depth.state = 'closed';
      const halted = await read();
      assert.equal(halted.withdrawnAt, at);
      assert.equal(halted.halted, true);
      assert.equal(halted.bid, null);
      depth.state = 'open';
    }
    depth.asks = [];
    const empty = await read();
    assert.equal(empty.withdrawnAt, at);
    assert.equal(empty.bid, null);
    depth.asks = asks;
    depth.timestamp = at - 12_000;
    depth.T = at - 6000;
    mark.time = at - 12_000;
    const stale = await read();
    assert.equal(stale.bid, null);
    assert.equal(stale.funding, null);
    depth.timestamp = depth.T = mark.time = at;
    depth.instrument_name = depth.symbol = mark.symbol = 'BAD';
    const crossed = await read();
    assert.equal(crossed.bid, null);
    assert.equal(crossed.mark, null);
    contract.instrument_type = 'reversed';
    asset.marginAsset = 'BTC';
    assert.equal((await read()).bookSpec, undefined);
    contract.instrument_type = 'linear';
    asset.marginAsset = quote;
    rule.lot_size = '5';
    assert.equal((await read()).bookSpec, undefined);
    rule.lot_size = step;
    depth.instrument_name = depth.symbol = mark.symbol = native;
    assert.equal((await read()).bid, null, '等待换规后的更新');
    t.mock.timers.tick(1001);
    depth.timestamp = depth.T = mark.time = Date.now();
    assert.equal((await read()).bid, '100');
  });

  test(venue + ' 双腿位置均支持原生全量流，空侧、重放、错频道与重连均不复活旧盘', async t => {
    t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: at });
    const sockets: Socket[] = [];
    const stream = createBookStream(url => {
      const s = new Socket();
      if (!url.includes('binance')) {
        s.subscription = decodeURIComponent(url);
        sockets.push(s);
      }
      queueMicrotask(() => s.onopen?.());
      return s as unknown as WebSocket;
    }, source().load);
    t.after(() => stream.stop());
    const a = new Page(), b = new Page();
    const other = 'BINANCE_FUTURE_BTC_USDT';
    stream.start('BINANCE', a, { legASymbol: symbol, legBSymbol: other });
    stream.start('BINANCE', b, { legBSymbol: symbol, legASymbol: other });
    const tick = (ms = 200) => t.mock.timers.tick(ms);
    await setImmediate();
    tick();
    await setImmediate();
    assert.equal(sockets.length, 1);
    const first = sockets[0];
    assert.ok(first.subscription.includes(deribit ? channel : native.toLowerCase() + '@depth20@100ms'));
    const frame = (id: number, time: number, empty = false) => JSON.stringify(deribit
      ? { jsonrpc: '2.0', method: 'subscription', params: { channel, data: {
        timestamp: time, instrument_name: native, change_id: id, bids, asks: empty ? [] : asks } } }
      : { stream: native.toLowerCase() + '@depth20@100ms', data: {
        s: native, e: 'depthUpdate', T: time, u: id, b: bids, a: empty ? [] : asks } });
    first.push(frame(1, at).replace(deribit ? 'none.20' : 'depth20', 'depth'));
    tick();
    assert.equal(a.last().gate, null);
    first.push(frame(2, at + 400));
    tick();
    assert.equal(a.last().gate?.native, native);
    assert.deepEqual(a.last().gate, b.last().hedge);
    first.push(frame(3, at + 600, true));
    first.push(frame(2, at + 601));
    tick();
    assert.equal(a.last().gate?.asks.length, 0);
    assert.equal(a.last().withdrawn.gate, at + 600);
    const late = first.onmessage!;
    first.onclose!();
    late({ data: frame(9, Date.now()) });
    tick(1200);
    assert.equal(a.last().gate, null);
    assert.deepEqual(a.last().changes?.gate, { id: '3', at: at + 600, empty: true });
    assert.equal(sockets.length, 2);
    sockets[1].push(frame(4, at + 600));
    tick();
    assert.equal(a.last().gate, null);
    sockets[1].push(frame(5, Date.now()));
    tick();
    assert.equal(b.last().hedge?.bids[0][0], '100');
  });
}

test('Bybit 裸数字盘口保留 18 位小数价格和超过安全整数的数量', () => {
  const at = 1_800_000_000_000;
  const raw = bybitFrame('snapshot', 50, at, [['2.399999999999999999', '9007199254740993'], ['2.39', '5']], [['2.42', '5']])
    .replace('"2.399999999999999999"', '2.399999999999999999').replace('"9007199254740993"', '9007199254740993');
  const snapshot = bybitUpdate(raw, 'BTWUSDT', undefined, at)!;
  assert.deepEqual(snapshot.book.bids[0], ['2.399999999999999999', '9007199254740993']);
  const delta = bybitFrame('delta', 51, at, [['2.39', '9007199254740995']], []).replace('"9007199254740995"', '9007199254740995');
  assert.equal(bybitUpdate(delta, 'BTWUSDT', snapshot, at)!.book.bids[1]![1], '9007199254740995');
});
