import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { crc32 } from 'node:zlib';
import { createBookStream } from '../src/crossex/books.ts';
import { kraken } from '../src/crossex/kraken.ts';
import { createMarket, type BookFrame, type Quote } from '../src/crossex/market.ts';
import { parseSymbolInfo } from '../src/crossex/pair.ts';
import type { Row } from '../src/crossex/public-adapter.ts';
import type { ModuleSse } from '../src/module-routes.ts';

const now = Date.parse('2026-12-20T10:56:54.900Z');
const iso = (ms = now) => new Date(ms).toISOString();
const symbol = 'KRAKEN_FUTURE_BTC_USD';
const native = 'PF_XBTUSD';
const rule = { symbol, state: 'live', exchange_type: 'KRAKEN', business_type: 'FUTURE', delist_time: '0',
  min_size: '0.0001', tick_size: '1', lot_size: '0.0001' };
const info = { symbol: native, base: 'BTC', quote: 'USD', pair: 'BTC:USD', type: 'flexible_futures', tradeable: true,
  isExpired: false, suspended: false, postOnly: false, contractSize: 1, contractValueTradePrecision: 4, tickSize: 1 };
const ticker = { symbol: native, tag: 'perpetual', pair: 'XBT:USD', markPrice: 46322.1, relativeFundingRate: -3.06291666667e-7,
  fundingRate: -0.000103823, relativeFundingRatePrediction: -0.000054004, suspended: false, postOnly: false };
const orderBook = { bids: [[46320, 0.01], [46322, 0.1111]], asks: [[46323, 2], [46324, 1]] };
const ok = { result: 'success', serverTime: iso() };
function api(overrides: { ticker?: Row; orderBook?: Row; markAt?: number; bookAt?: number } = {}): typeof fetch {
  return async input => {
    const url = String(input);
    if (url.includes('/rule/symbols?symbols=' + symbol)) return Response.json([rule]);
    if (url.endsWith('/instruments')) return Response.json({ ...ok, instruments: [info] });
    if (url.endsWith('/tickers/' + native)) return Response.json({
      ...ok, serverTime: iso(overrides.markAt ?? now - 400), ticker: { ...ticker, ...overrides.ticker },
    });
    if (url.endsWith('/orderbook?symbol=' + native)) return Response.json({
      ...ok, serverTime: iso(overrides.bookAt ?? now - 300), orderBook: { ...orderBook, ...overrides.orderBook },
    });
    return Response.json({}, { status: 404 });
  };
}

test('CrossEx Kraken 仅接 PF 线性 USD，核对 BTC→XBT、股票 x 后缀、数量精度和有效期', async t => {
  t.mock.timers.enable({ apis: ['Date'], now });
  const load = (...instruments: Row[]) => async () => ({ at: now, data: { ...ok, instruments } });
  const btc = parseSymbolInfo(symbol)!;
  assert.deepEqual(await kraken.spec(btc, rule, load(info)), { at: now, native, value: '1', tick: '1', step: '0.0001' });
  const stock = parseSymbolInfo('KRAKEN_FUTURE_AAPLX_USD')!;
  const apple = { ...info, symbol: 'PF_AAPLXUSD', base: 'AAPLx', pair: 'AAPLx:USD' };
  assert.equal((await kraken.spec(stock, rule, load(apple))).native, 'PF_AAPLXUSD');
  for (const bad of [{ symbol: 'PI_XBTUSD' }, { type: 'futures_inverse' }, { contractSize: 10 }, { pair: 'BTC:USDT' },
    { base: 'ETH' }, { contractValueTradePrecision: 3 }, { tickSize: 2 }, { tradeable: false }, { suspended: true },
    { isExpired: true }, { postOnly: true }, { lastTradingTime: iso() }]) {
    await assert.rejects(kraken.spec(btc, rule, load({ ...info, ...bad })));
  }
  await assert.rejects(kraken.spec(btc, rule, load(info, info)));
});

test('CrossEx Kraken REST 按实际源时刻读取升序买盘、当小时相对费率和下一整点，错标的、过期及空盘分别失效', async t => {
  t.mock.timers.enable({ apis: ['Date'], now });
  const read = (opts?: Parameters<typeof api>[0]) => createMarket(api(opts)).readQuoteBySymbol!(symbol, 'LONG');
  const quote = await read();
  assert.deepEqual(quote.bids, [['46322', '0.1111'], ['46320', '0.01']]);
  assert.equal(quote.ask, '46323');
  assert.equal(quote.at, now - 300);
  assert.equal(quote.markAt, now - 400);
  assert.equal(quote.mark, '46322.1');
  assert.equal(quote.funding, '-0.000000306291666667');
  assert.equal(quote.nextFunding, Date.parse('2026-12-20T11:00:00Z'));
  assert.equal(quote.rule, null);
  assert.equal(quote.capacity, null);
  for (const change of [{ ticker: { pair: 'BTC:USD' } }, { ticker: { symbol: 'PI_XBTUSD' } }, { markAt: now - 12_000 }]) {
    const q = await read(change);
    assert.equal(q.bid, '46322');
    assert.equal(q.mark, null);
    assert.equal(q.funding, null);
  }
  const partial = await read({ ticker: { relativeFundingRate: undefined } });
  assert.equal(partial.mark, quote.mark);
  assert.equal(partial.funding, null);
  assert.equal(partial.nextFunding, quote.nextFunding);
  for (const orderBook of [{ bids: [] }, { asks: [] }, { bids: [[46322, 0.00001]] }, { asks: [[46322, 4]] }]) {
    const bad = await read({ orderBook });
    assert.equal(bad.withdrawnAt, quote.at);
    assert.equal(bad.bid, null);
    assert.equal(bad.mark, quote.mark);
  }
  for (const change of [{ bookAt: now - 6000 }, { bookAt: now + 1001 }, { orderBook: { symbol: 'PI_XBTUSD' } }]) {
    const q = await read(change);
    assert.equal(q.ask, null);
    assert.equal(q.withdrawnAt, undefined);
  }
  for (const state of [{ suspended: true }, { postOnly: true }]) {
    const paused = await read({ ticker: state });
    assert.equal(paused.bid, null);
    assert.equal(paused.halted, true);
  }
});

const product = { symbol: native, quote: 'USD', base: 'XBT', status: 'online', qty_increment: 0.0001, qty_min: 0.0001, price_increment: 1 };
const instrument = (props: Row = {}) => JSON.stringify({ channel: 'instrument', type: 'snapshot', data: { pairs: [{ ...product, ...props }] } });
const snapshot = (at = now, changes: Row = {}) => JSON.stringify({ channel: 'book', type: 'snapshot', data: [{
  symbol: native, timestamp: iso(at), bids: [{ price: 100, qty: 0.0042 }], asks: [{ price: 101, qty: 0.05 }],
  checksum: crc32('10150010042'), ...changes,
}] }).replace('0.05}', '0.0500}');
const delta = (changes: Row = {}) => JSON.stringify({ channel: 'book', type: 'update', data: [{
  symbol: native, timestamp: iso(), bids: [{ price: 100, qty: 0 }, { price: 100, qty: 0.0123 }], asks: [],
  checksum: crc32('101500100123'), ...changes,
}] });
const socket = { send() {} } as unknown as WebSocket;

test('CrossEx Kraken Unified WS 无损校验尾零、同纳秒多次更新、删除、错序和规格冲突', () => {
  function connect() {
    const next = kraken.stream({ native, value: '1', step: '0.0001', tick: '1', at: now });
    return (data: string) => next(data, now, socket);
  }
  const push = connect();
  assert.throws(() => push(snapshot()));
  assert.throws(() => push(instrument({ qty_increment: 0.1 })));
  assert.throws(() => push(instrument({ price_increment: 0.5 })));
  push(instrument());
  assert.throws(() => push(delta()));
  const first = push(snapshot())!;
  assert.deepEqual(first.book.asks, [['101', '0.05']]);
  const next = push(delta())!;
  assert.deepEqual(next.book.bids, [['100', '0.0123']]);
  assert(next.sequence > first.sequence);
  assert.equal(push(delta({ bids: [], asks: [] })), null);
  assert.equal(push('{"channel":"heartbeat"}'), null);
  assert.deepEqual(push(delta({ bids: [{ price: 100, qty: 0 }], checksum: crc32('101500') }))?.book, { at: now, asks: [], bids: [] });
  for (const fault of [delta({ symbol: 'PI_XBTUSD' }), delta({ checksum: 7 }), delta({ timestamp: iso(now - 1) }),
    snapshot(), '{"success":false}', '{"channel":"status","data":[{"futures_exchange":"maintenance"}]}']) {
    const read = connect();
    read(instrument());
    read(snapshot());
    assert.throws(() => read(fault));
  }
});

test('CrossEx Kraken 负精度在 REST 已是币数，WS 先校验原始批数再换算为相同深度', async t => {
  t.mock.timers.enable({ apis: ['Date'], now });
  const base = 'FLOKI', symbol = 'PF_FLOKIUSD', price = 0.00001588;
  const load = async () => ({ at: now, data: { ...ok, instruments: [{
    ...info, symbol, base, pair: 'FLOKI:USD', contractValueTradePrecision: -3, tickSize: '1E-8',
  }] } });
  const spec = await kraken.spec(parseSymbolInfo('KRAKEN_FUTURE_FLOKI_USD')!,
    { min_size: '1000', lot_size: '1000', tick_size: '0.00000001' }, load);
  const push = kraken.stream(spec);
  push(instrument({ symbol, base, price_increment: 1e-8, qty_increment: 1, qty_min: 1 }), now, socket);
  const frame = snapshot(now, { symbol, bids: [{ price, qty: 53419 }], asks: [{ price: 0.00001591, qty: 90839 }],
    checksum: crc32('159190839158853419') });
  const ws = push(frame, now, socket);
  assert.deepEqual(ws?.book.bids, [['0.00001588', '53419000']]);
  const q = {} as Quote;
  await kraken.quote(q, spec, async url => url.includes('orderbook') ? { at: now, data: { ...ok,
    orderBook: { bids: [[price, 53419000]], asks: [[0.00001591, 90839000]] } } } : null);
  assert.deepEqual(q.bids, ws?.book.bids);
  assert.deepEqual(q.asks, ws?.book.asks);
});

test('CrossEx Kraken 断链或增量漏帧后撤盘，独立连接重新核对原生规格及快照', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now });
  class FakeSocket {
    sent: string[] = [];
    closed = false;
    onopen?: () => void;
    onmessage?: (event: { data: string }) => void;
    onclose?: () => void;
    send(data: string) { this.sent.push(data); }
    close() { this.closed = true; }
    push(data: string) { this.onmessage!({ data }); }
  }
  const krakenSockets: FakeSocket[] = [];
  const stream = createBookStream(url => {
    const ws = new FakeSocket();
    if (url === 'wss://uws.kraken.com/v2/public') krakenSockets.push(ws);
    queueMicrotask(() => ws.onopen?.());
    return ws as unknown as WebSocket;
  }, api());
  t.after(() => stream.stop());
  const frames: BookFrame[] = [];
  const page: ModuleSse = { signal: new AbortController().signal, needsDrain: false, pendingBytes: 0, closed: false,
    write(data: string) { frames.push(JSON.parse(data.slice(6))); return true; }, end() {}, destroy() {} };
  const tick = (ms = 200) => t.mock.timers.tick(ms);
  const last = () => frames.at(-1)!;
  stream.start('BINANCE', page, { legASymbol: 'BINANCE_FUTURE_BTC_USDT', legBSymbol: symbol });
  await setImmediate();
  tick();
  for (let i = 0; i < 3; i++) {
    await setImmediate();
    const ws = krakenSockets[i];
    assert.match(ws.sent[0], /instrument/);
    ws.push(instrument());
    assert.deepEqual(JSON.parse(ws.sent[1]).params, { channel: 'book', asset_class: 'derivatives', symbol: [native], depth: 10, snapshot: true });
    ws.push(snapshot(Date.now()));
    tick();
    assert.deepEqual(last().hedge?.bids, [['100', '0.0042']]);
    if (i === 2) break;
    const failureAt = Date.now();
    if (i === 0) ws.push(delta({ checksum: 0, timestamp: iso(failureAt + 900) }));
    else ws.onclose!();
    tick();
    assert(ws.closed);
    assert.equal(last().hedge, null);
    if (i === 0) assert(last().withdrawn.hedge >= failureAt + 900);
    tick(1000);
  }
});
