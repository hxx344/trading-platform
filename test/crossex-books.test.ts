import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createBookStream, parseBook } from '../src/crossex/books.ts';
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
