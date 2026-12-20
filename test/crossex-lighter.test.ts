import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createBookStream } from '../src/crossex/books.ts';
import { lighter } from '../src/crossex/lighter.ts';
import { createMarket, type BookFrame, type BookSpec, type Quote } from '../src/crossex/market.ts';
import type { Load, Row } from '../src/crossex/public-adapter.ts';

const info = { symbol: 'LIGHTER_FUTURE_BTC_USDC', venue: 'LIGHTER', base: 'BTC', quote: 'USDC' } as const;
const rule = { lot_size: '0.00001', tick_size: '0.1', min_size: '0.00007' };
const details = {
  symbol: 'BTC', market_id: '1', market_type: 'perp', status: 'active', market_deployer: 'lighter',
  is_frozen: false, quote_asset_id: '0', multiplier: '1.000000000000000000', quote_multiplier: '1',
  supported_size_decimals: '5', supported_price_decimals: '1', min_base_amount: '0.00007', mark_price: '46335.1',
};
const at = 1797764186084;
const spec: BookSpec = { at, native: 'BTC:1', step: rule.lot_size, tick: rule.tick_size, value: '1' };
const order = (id: number, price: string, qty = '0.00123') => ({
  order_id: String(id), price, remaining_base_amount: qty, initial_base_amount: '10', transaction_time: 0,
});
function load(book: Row = {}, items: Row[] = [details], time = at): Load {
  return async url => {
    if (url.endsWith('/orderBookDetails')) return { at: time, data: { code: '200', order_book_details: items } };
    assert.equal(url, 'https://mainnet.zklighter.elliot.ai/api/v1/orderBookOrders?market_id=1&limit=100');
    return { at: time, data: {
      code: '200', total_bids: '2', total_asks: '1',
      bids: [order(1, '46335.0'), order(2, '46335', '0.00001')], asks: [order(3, '46335.2')], ...book,
    } };
  };
}
const quote = (): Quote => ({
  ...info, bids: [], asks: [], at: 0, bid: null, ask: null, mark: null, markAt: 0, funding: null, nextFunding: null,
  rule: null, ruleAt: 0, capacity: null, capacityAt: 0, capacityError: null, error: null,
});

test('CrossEx Lighter 仅接受唯一、单位和精度吻合的主网 USDC 永续，支持编号 0', async () => {
  assert.deepEqual(await lighter.spec(info, rule, load()), spec);
  assert.equal((await lighter.spec(info, rule, load({}, [{ ...details, market_id: 0 }]))).native, 'BTC:0');
  for (const changed of [
    { symbol: 'ETH' }, { market_type: 'spot' }, { is_frozen: true }, { status: 'inactive' }, { market_deployer: 'other' },
    { multiplier: '1000' }, { quote_multiplier: 10 }, { quote_asset_id: 5 }, { market_id: -1 },
    { supported_size_decimals: 4 }, { supported_price_decimals: 3 }, { min_base_amount: '0.00006' },
  ]) await assert.rejects(lighter.spec(info, rule, load({}, [{ ...details, ...changed }])));
  for (const other of [{ ...details, market_id: 2 }, { ...details, symbol: 'ETH' }]) {
    await assert.rejects(lighter.spec(info, rule, load({}, [details, other])));
  }
  await assert.rejects(lighter.spec({ ...info, quote: 'USD' }, rule, load()));
});

test('CrossEx Lighter REST 按剩余量聚合同价订单，舍弃满页末档，时间为请求上界', async t => {
  t.mock.method(Date, 'now', () => at + 100);
  const q = quote();
  const asks = Array.from({ length: 100 }, (_, i) => order(i + 5, i < 98 ? '46336' : '46337'));
  await lighter.quote(q, spec, load({ asks, total_asks: '100' }));
  assert.deepEqual(q.bids, [['46335', '0.00124']]);
  assert.deepEqual(q.asks, [['46336', '0.12054']]);
  assert.equal(q.at, at);
  assert.equal(q.bookTimeSource, 'request');
  assert.equal(q.mark, '46335.1');
  assert.equal(q.funding, null);
  assert.equal(q.nextFunding, null);
  const partial = quote();
  await lighter.quote(partial, spec, load({ asks: asks.map(o => ({ ...o, price: '46336' })), total_asks: '100' }));
  assert.equal(partial.at, 0);
  assert.equal(partial.withdrawnAt, undefined);
  const stale = quote();
  await lighter.quote(stale, spec, load({}, [details], at - 6000));
  assert.equal(stale.at, 0);
  assert.equal(stale.mark, '46335.1');
});

test('CrossEx Lighter REST 拒绝错配代码，空盘、重复订单、交叉或余量精度不符撤盘', async t => {
  t.mock.method(Date, 'now', () => at);
  await assert.rejects(lighter.quote(quote(), spec, load({ market_id: 2 })));
  await assert.rejects(lighter.quote(quote(), spec, load({}, [{ ...details, market_id: 2 }])));
  for (const book of [
    { asks: [], total_asks: 0 }, { asks: [order(1, '46337')] }, { asks: [order(3, '46335')] },
    { asks: [order(3, '46337', '0.000001')] }, { bids: [order(4, '46334'), order(5, '46335')] },
  ]) {
    const q = quote();
    await lighter.quote(q, spec, load(book));
    assert.equal(q.withdrawnAt, at);
    assert.equal(q.at, 0);
    assert.equal(q.mark, '46335.1');
  }
});

const sent: string[] = [];
const ws = { send(s: string) { sent.push(s); } } as unknown as WebSocket;
const level = (price: string, size = '0.01112') => ({ price, size });
function frame(nonce: number, begin: number, changes: Row = {}, us = at * 1000 + nonce) {
  return JSON.stringify({
    type: begin ? 'update/order_book' : 'subscribed/order_book', channel: 'order_book:1',
    last_updated_at: us, timestamp: at + 150,
    order_book: {
      code: 0, nonce, begin_nonce: begin, last_updated_at: us,
      bids: [level('46335')], asks: [level('46337')], ...changes,
    },
  });
}

test('CrossEx Lighter WS 从独立快照拼接增量、跨档补位、按源微秒撤销和恢复', () => {
  lighter.open(ws, 'BTC:1');
  assert.deepEqual(sent.map(s => JSON.parse(s).channel), ['order_book/1', 'market_stats/1']);
  const stream = lighter.stream(spec);
  const bids = Array.from({ length: 2100 }, (_, i) => level(String(46335 - i)));
  assert.equal(stream(frame(10, 0).replace('order_book:1', 'order_book:2'), at, ws), null);
  const snapshot = stream(frame(10, 0, { bids }), at + 200, ws)!;
  assert.equal(snapshot.book.at, at);
  assert.equal(snapshot.book.bids.length, 100);
  const next = stream(frame(16, 10, { bids: [level('46335', '0'), level('46334', '0.0099')], asks: [] }), at + 200, ws)!;
  assert.equal(next.sequence, 16n);
  assert.deepEqual(next.book.bids[0], ['46334', '0.0099']);
  assert.equal(next.book.bids[99][0], '46235');
  assert.equal(snapshot.book.bids[0][0], '46335');
  assert.equal(stream(frame(16, 10), at + 200, ws), null);
  const empty = stream(frame(21, 16, { asks: [level('46337', '0')], bids: [] }), at + 200, ws)!;
  assert.deepEqual(empty.book, { at, asks: [], bids: [] });
  const restored = stream(frame(24, 21, { asks: [level('46338')], bids: [] }, at * 1000 + 1050), at + 200, ws)!;
  assert.deepEqual(restored.book.bids[0], ['46334', '0.0099']);
  assert.equal(restored.book.at, at + 1);
});

test('CrossEx Lighter WS 拒绝断档、时间倒退、旧快照、错步长，重连首包必须为新快照', () => {
  for (const bad of [
    frame(12, 11), frame(13, 10, {}, at * 1000 + 5), frame(12, 10, {}, (at + 1001) * 1000),
    frame(12, 10, { asks: [level('46334')] }), frame(12, 10, { bids: [level('46335.01')] }),
    frame(12, 10, { bids: [], asks: [] }), frame(12, 10, { market_id: 2 }),
  ]) {
    const stream = lighter.stream(spec);
    stream(frame(10, 0), at, ws);
    assert.throws(() => stream(bad, at, ws));
  }
  assert.throws(() => lighter.stream(spec)(frame(10, 0), at + 6000, ws));
  assert.throws(() => lighter.stream(spec)(frame(11, 10), at, ws));
  const recovered = lighter.stream(spec);
  recovered(frame(14, 0), at, ws);
  assert.equal(recovered(frame(20, 14), at, ws)?.sequence, 20n);
});

test('CrossEx Lighter 按同一市场本小时 WS 百分比预估费率，旧推送、缺项或跨期不填上一期', async t => {
  let now = at;
  t.mock.method(Date, 'now', () => now);
  const stream = lighter.stream(spec);
  const update = (time: number, rate?: string, symbol = 'BTC', settled = Math.floor(at / 3600000) * 3600000) => stream(JSON.stringify({
    type: 'update/market_stats', channel: 'market_stats:1', timestamp: time,
    market_stats: { symbol, market_id: 1, mark_price: '46335.2', current_funding_rate: rate,
      funding_rate: '0.123', funding_timestamp: settled },
  }), now, ws);
  const read = async () => {
    const q = quote();
    await lighter.quote(q, spec, load({}, [details], now));
    return [q.mark, q.funding, q.nextFunding];
  };
  const next = (Math.floor(at / 3600000) + 1) * 3600000;
  assert.throws(() => update(at, '0.02', 'ETH'));
  update(at, '-0.0012');
  update(at - 1, '0.02');
  assert.deepEqual(await read(), ['46335.2', '-0.000012', next]);
  update(++now);
  assert.deepEqual(await read(), ['46335.2', null, null]);
  update(++now, '0.0000');
  assert.deepEqual(await read(), ['46335.2', '0', next]);
  now += 19_500;
  const beforeExpiry = quote();
  await lighter.quote(beforeExpiry, spec, load({}, [details], now));
  assert.equal(beforeExpiry.markTimeSource, 'request');
  assert.equal(beforeExpiry.fundingAt, now - 19_500);
  now += 500;
  assert.deepEqual(await read(), ['46335.1', null, null]);
  now = next - 100;
  update(now, '0.0001');
  now = next;
  assert.deepEqual(await read(), ['46335.2', null, null]);
  update(++now, '0.0001');
  assert.deepEqual(await read(), ['46335.2', null, null]);
  update(++now, '-0.003', 'BTC', next + 1);
  assert.deepEqual(await read(), ['46335.2', '-0.00003', next + 3600000]);
});

test('CrossEx Lighter 断档撤盘，重连仅用新快照，另一腿与旧连接无法回填，页面和状态共享本期费率', async t => {
  const now = at + 3_600_000;
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now });
  class Socket {
    onopen?: () => void;
    onmessage?: (event: { data: string }) => void;
    closed = false;
    send() {}
    close() { this.closed = true; }
    push(data: string) { this.onmessage!({ data }); }
  }
  const sockets: Socket[] = [], frames: BookFrame[] = [];
  const controller = new AbortController();
  const last = () => frames.at(-1)!;
  const fetchImpl: typeof fetch = async input => {
    const url = String(input);
    if (url.endsWith('orderBookDetails')) return Response.json({ code: 200, order_book_details: [details] });
    if (url.includes('orderBookOrders')) return Response.json((await load()(url, 0))!.data);
    if (url.includes('rule/symbols')) return Response.json([{
      ...rule, symbol: info.symbol, exchange_type: 'LIGHTER', business_type: 'FUTURE', state: 'live', delist_time: '0',
    }]);
    return Response.json([]);
  };
  const stream = createBookStream(url => {
    const socket = new Socket();
    if (url === lighter.url('BTC:1')) sockets.push(socket);
    queueMicrotask(() => socket.onopen?.());
    return socket as unknown as WebSocket;
  }, fetchImpl);
  t.after(() => stream.stop());
  stream.start('BINANCE', {
    signal: controller.signal, closed: false, needsDrain: false, pendingBytes: 0,
    write(s) { frames.push(JSON.parse(s.slice(6))); return true; }, end() {}, destroy() {},
  }, { legASymbol: 'BINANCE_FUTURE_BTC_USDT', legBSymbol: info.symbol });
  await setImmediate();
  const tick = (ms = 200) => t.mock.timers.tick(ms);
  tick();
  await setImmediate();
  const original = sockets[0];
  const late = original.onmessage!;
  original.push(frame(14, 0, {}, now * 1000));
  original.push(JSON.stringify({
    type: 'subscribed/market_stats', channel: 'market_stats:1', timestamp: now,
    market_stats: { symbol: 'BTC', market_id: 1, mark_price: '46335.2', index_price: '46350', current_funding_rate: '0.0012',
      funding_timestamp: Math.floor(now / 3600000) * 3600000 },
  }));
  tick();
  assert.equal(last().gate, null);
  assert.equal(last().hedge?.native, 'BTC:1');
  assert.equal(last().hedge?.at, now);
  const q = await createMarket(fetchImpl).readQuoteBySymbol!(info.symbol, 'SHORT');
  assert.equal(q.mark, '46335.2');
  assert.equal(q.funding, '0.000012');
  assert.equal(q.rule, null);
  assert.equal(q.bid, '46335');
  const failedAt = Date.now();
  original.push(frame(17, 16, {}, (failedAt + 900) * 1000));
  tick(800);
  assert.equal(sockets.length, 1);
  assert.equal(original.closed, true);
  assert.equal(last().hedge, null);
  assert.equal(last().withdrawn.hedge, failedAt + 1000);
  tick();
  await setImmediate();
  assert.equal(sockets.length, 2);
  tick();
  const recovered = Date.now();
  sockets[1].push(frame(25, 0, { bids: [level('46336')] }, recovered * 1000));
  late({ data: frame(26, 25, {}, recovered * 1000 + 9) });
  tick();
  assert.equal(last().hedge?.at, recovered);
  assert.equal(last().hedge?.bids[0][0], '46336');
  controller.abort();
  assert.equal(sockets[1].closed, true);
});
