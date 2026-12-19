// 逐笔录制的 Binance 合约参考腿（docs/dexspread.md 第 36 节）：按配对代码对应合约并按标记价核对，一档变化、断线断点与重连，
// 配对对应关系的落库与清理，旧版本建的录制库，以及引擎把在录的配对交给写入端后只读视图 leg=binance 的读取。
// 行情与目录全是替身，库是临时目录里的真实 SQLite；不连任何外部服务。
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { BINANCE_CATALOG_RETRY_MS, BINANCE_CATALOG_TTL_MS, type BinanceRefPair, type BinanceTickStats } from '../src/varlighter/binance-ticks.ts';
import { SETTINGS_KEY, createVarLighterEngine } from '../src/varlighter/engine.ts';
import type { SocketLike } from '../src/varlighter/feeds.ts';
import { BINANCE_FAPI_EXCHANGE_INFO, BINANCE_FSTREAM_WS } from '../src/varlighter/lead.ts';
import { createTickRecorder, hostBinanceFeed, workerTickSink, type TickSink } from '../src/varlighter/recorder.ts';
import { openVarLighterStore } from '../src/varlighter/store.ts';
import { DEFAULT_GLOBAL, DEFAULT_SYMBOL } from '../src/varlighter/strategy.ts';
import { TICK_SEQ, createTickWriter, openTickReader, openTickStore } from '../src/varlighter/tick-store.ts';
import { VARIATIONAL_STATS } from '../src/vendor/variational-market.mjs';

const T0 = Date.parse('2026-11-23T15:00:00Z');
const NVDA = 'lighter:NVDA|entropy:NVDA', TPAIR = 'rh:T|lighter:T', LIVE_BTC = 'rh:BTC|lighter:BTC';
const k = (t: number, n = 0) => t * TICK_SEQ + n;

class FakeSocket implements SocketLike {
  readyState = 0;
  sent: Record<string, unknown>[] = [];
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  readonly url: string;
  constructor(url = '') { this.url = url; }
  send(data: string) { this.sent.push(JSON.parse(data)); }
  close() { this.readyState = 3; }
  open() { this.readyState = 1; this.onopen?.({}); }
  push(message: unknown) { this.onmessage?.({ data: JSON.stringify(message) }); }
}
const contract = (base: string, contractType = 'PERPETUAL') => ({ symbol: `${base}USDT`, status: 'TRADING', contractType, quoteAsset: 'USDT', marginAsset: 'USDT', baseAsset: base });
const ticker = (symbol: string, bid: string, ask: string, qty = '1') => ({ e: 'bookTicker', u: 1, s: symbol, b: bid, B: qty, a: ask, A: qty, T: 1, E: 1 });
const settle = () => new Promise(resolve => setTimeout(resolve, 15));
function tempDir(t: test.TestContext) {
  const dir = mkdtempSync(path.join(tmpdir(), 'tp-dex-binance-')), closers: (() => void)[] = [];
  t.after(() => { for (const close of closers.reverse()) { try { close(); } catch { /* 已经关过 */ } } rmSync(dir, { recursive: true, force: true }); });
  return { dir, closing: (close: () => void) => { closers.push(close); } };
}

test('Binance 参考腿：目录失败后重试，按代码对应合约并按标记价核对；一档变价才记，断线记断点，重连、静默与目录刷新后恢复', async t => {
  const { dir, closing } = tempDir(t), file = path.join(dir, 'ticks.sqlite');
  const store = openTickStore(file), logs: string[] = [], writer = createTickWriter(store, line => logs.push(line));
  closing(() => store.close());
  const state = { clock: T0, fail: true, fetched: [] as string[], sockets: [] as FakeSocket[] };
  const feed = hostBinanceFeed({
    now: () => state.clock, monoNow: () => state.clock, log: line => logs.push(line),
    connect: url => { const socket = new FakeSocket(url); state.sockets.push(socket); return socket; },
    fetchImpl: async url => {
      state.fetched.push(url);
      if (state.fail) return new Response('busy', { status: 503 });
      return Response.json({ symbols: [contract('NVDA', 'TRADIFI_PERPETUAL'), contract('T'), { ...contract('OLD'), status: 'SETTLING' }] });
    },
  }, batch => writer.write(batch), (rows, at) => store.saveRefs(rows, at));
  closing(() => feed.close());
  const pairs: BinanceRefPair[] = [
    { pair: NVDA, bases: [{ symbol: 'NVDA', mark: 150 }] },
    // 美股 T（AT&T）与代币 T 同代码：价格差得远，不能当成同一个标的。
    { pair: TPAIR, bases: [{ symbol: 'T', mark: 25 }] },
    { pair: 'rh:ZZZ|lighter:ZZZ', bases: [{ symbol: 'ZZZ', mark: 1 }] },
  ];
  feed.setPairs(pairs);
  await settle();
  assert.deepEqual(state.fetched, [BINANCE_FAPI_EXCHANGE_INFO]);
  assert.equal(state.sockets.length, 0, '目录没取到时不连行情');
  assert.match(feed.status().error ?? '', /合约目录：HTTP 503/);
  feed.tick();
  assert.equal(state.fetched.length, 1, '重试间隔内不再请求');
  state.fail = false; state.clock += BINANCE_CATALOG_RETRY_MS + 1;
  feed.tick(); await settle();
  assert.equal(state.fetched.length, 2);
  const first = state.sockets[0]!;
  assert.equal(first.url, BINANCE_FSTREAM_WS);
  first.open();
  assert.deepEqual(first.sent, [{ method: 'SUBSCRIBE', params: ['nvdausdt@bookTicker', 'tusdt@bookTicker'], id: 1 }]);
  assert.deepEqual([feed.status().pairs, feed.status().matched, feed.status().symbols, feed.status().connected], [3, 0, 0, true], '核价之前不算对上');

  const tA = state.clock;
  first.push(ticker('NVDAUSDT', '149.90', '150.10'));
  first.push(ticker('TUSDT', '0.0200', '0.0201'));
  assert.deepEqual(first.sent.at(-1), { method: 'UNSUBSCRIBE', params: ['tusdt@bookTicker'], id: 2 }, '价格对不上的合约退订');
  assert.ok(logs.some(line => line.includes('TUSDT') && line.includes('不录')));
  first.push(ticker('TUSDT', '25.00', '25.01'));   // 退订生效前迟到的推送不改结论
  first.push(ticker('NVDAUSDT', '149.90', '150.10', '7'));   // 只有数量变了
  first.push(ticker('OTHERUSDT', '1', '2'));
  first.push({ result: null, id: 1 });
  state.clock += 400; first.push(ticker('NVDAUSDT', '149.90', '150.20'));
  first.push(ticker('NVDAUSDT', '150.30', '150.20'));   // P2-22：倒挂的一档须写入断点而非静默沿用旧价
  state.clock += 600; feed.tick();
  const reader = openTickReader(file);
  closing(() => reader.close());
  const rows = () => reader.ticksAfter('binance:NVDAUSDT', 0, 100);
  assert.deepEqual(rows(), [
    { k: k(tA), bid: null, ask: null, bidQty: null, askQty: null },
    { k: k(tA, 1), bid: 149.9, ask: 150.1, bidQty: 1, askQty: 1 },
    { k: k(tA + 400), bid: 149.9, ask: 150.2, bidQty: 1, askQty: 1 },
    { k: k(tA + 400, 1), bid: null, ask: null, bidQty: null, askQty: null },
  ], '第一行之前先记断点，倒挂后记断点');
  assert.deepEqual(reader.ticksAfter('binance:TUSDT', 0, 10), []);
  assert.deepEqual([reader.refOf(NVDA), reader.refOf(TPAIR), reader.refOf('rh:ZZZ|lighter:ZZZ')], ['binance:NVDAUSDT', null, null]);
  assert.deepEqual([feed.status().matched, feed.status().symbols, feed.status().written, feed.status().lastTickAt], [1, 1, 4, tA + 400]);

  // 倒挂断点后恢复有效一档，后续断线才会再记一条断线断点，且重连同价也应重新记下。
  first.push(ticker('NVDAUSDT', '149.90', '150.20'));
  state.clock += 200; feed.tick();

  // 保活：45 秒发一次 LIST_SUBSCRIPTIONS。
  state.clock += 45_000; feed.tick();
  assert.equal(first.sent.at(-1)!.method, 'LIST_SUBSCRIPTIONS');
  first.push({ result: ['nvdausdt@bookTicker'], id: 3 });

  // 断线：下一次核对记断点；1 秒后重连，只订没被判为不符的合约，同价的第一档也重新记下。
  const tB = state.clock + 200;
  state.clock = tB; first.onclose?.({});
  assert.equal(feed.status().connected, false);
  state.clock = tB + 500; feed.tick();
  assert.deepEqual(rows().at(-1), { k: k(tB + 500), bid: null, ask: null, bidQty: null, askQty: null });
  assert.equal(state.sockets.length, 1, '退避时间没到不重连');
  state.clock = tB + 1_100; feed.tick();
  const second = state.sockets[1]!;
  second.open();
  assert.deepEqual(second.sent, [{ method: 'SUBSCRIBE', params: ['nvdausdt@bookTicker'], id: 4 }]);
  second.push(ticker('NVDAUSDT', '149.90', '150.20'));
  state.clock += 1_000; feed.tick();
  assert.deepEqual(rows().at(-1), { k: k(tB + 1_100), bid: 149.9, ask: 150.2, bidQty: 1, askQty: 1 });

  // 长时间没有消息：断开；目录到期重取后，上次不符的合约重新核一次。
  state.clock += BINANCE_CATALOG_TTL_MS; feed.tick(); await settle();
  assert.equal(second.readyState, 3);
  assert.match(feed.status().error ?? '', /长时间没有消息/);
  assert.equal(state.fetched.length, 3);
  state.clock += 1_100; feed.tick();
  const third = state.sockets[2]!;
  third.open();
  assert.deepEqual(third.sent[0]!.params, ['nvdausdt@bookTicker', 'tusdt@bookTicker']);
  assert.equal(feed.status().error, null, '重连后清掉断线原因');

  // 配对对应关系随保留期清理；没有配对要录时断开且不再重连。
  store.prune(state.clock + 1);
  assert.equal(reader.refOf(NVDA), null);
  feed.setPairs([]);
  assert.equal(third.readyState, 3);
  state.clock += 60_000; feed.tick();
  assert.equal(state.sockets.length, 3);
  assert.deepEqual([feed.status().pairs, feed.status().symbols, feed.status().connected], [0, 0, false]);
});

test('Binance 参考腿：标记价还没有时先不判也不录；有了标记价后的下一档再核对', async t => {
  const { dir, closing } = tempDir(t), file = path.join(dir, 'ticks.sqlite');
  const store = openTickStore(file), writer = createTickWriter(store, () => {});
  closing(() => store.close());
  const sockets: FakeSocket[] = [];
  const feed = hostBinanceFeed({ now: () => T0, monoNow: () => T0, log: () => {}, connect: url => { const socket = new FakeSocket(url); sockets.push(socket); return socket; },
    fetchImpl: async () => Response.json({ symbols: [contract('BTC')] }) }, batch => writer.write(batch), (rows, at) => store.saveRefs(rows, at));
  closing(() => feed.close());
  feed.setPairs([{ pair: LIVE_BTC, bases: [{ symbol: 'BTC', mark: null }] }]);
  await settle();
  sockets[0]!.open();
  sockets[0]!.push(ticker('BTCUSDT', '99.9', '100.1'));
  assert.equal(feed.status().matched, 0);
  feed.setPairs([{ pair: LIVE_BTC, bases: [{ symbol: 'BTC', mark: 100 }] }]);
  assert.equal(sockets[0]!.sent.length, 1, '订阅没变不重发');
  sockets[0]!.push(ticker('BTCUSDT', '99.9', '100.1'));
  assert.equal(feed.status().matched, 1);
  feed.close();
  const reader = openTickReader(file);
  closing(() => reader.close());
  assert.deepEqual(reader.ticksAfter('binance:BTCUSDT', 0, 10).map(row => [row.bid, row.ask]), [[null, null], [99.9, 100.1]], '关闭时把缓冲落库');
  assert.equal(reader.refOf(LIVE_BTC), 'binance:BTCUSDT');
});

test('Binance 参考腿：对应到同一合约的配对各自核价，不沿用别的配对的结论；1000 倍计价的合约按单位换算；任一条腿有标记价即可', async t => {
  const { dir, closing } = tempDir(t), file = path.join(dir, 'ticks.sqlite');
  const store = openTickStore(file), logs: string[] = [], writer = createTickWriter(store, line => logs.push(line));
  closing(() => store.close());
  const sockets: FakeSocket[] = [];
  const feed = hostBinanceFeed({ now: () => T0, monoNow: () => T0, log: line => logs.push(line), connect: url => { const socket = new FakeSocket(url); sockets.push(socket); return socket; },
    fetchImpl: async () => Response.json({ symbols: [contract('T'), contract('1000PEPE'), contract('BTC'), contract('WIF')] }) }, batch => writer.write(batch), (rows, at) => store.saveRefs(rows, at));
  closing(() => feed.close());
  const STOCK = 'rh:T|lighter:T', TOKEN = 'entropy:T|rh:T', STOCK2 = 'var:T|rh:T', TOKEN2 = 'var:T|entropy:T', PEPE = 'lighter:PEPE|entropy:PEPE', WIF = 'lighter:1000WIF|entropy:1000WIF';
  const both = (symbol: string, mark: number) => [{ symbol, mark }, { symbol, mark }];
  const pairs: BinanceRefPair[] = [
    { pair: STOCK, bases: both('T', 25) }, { pair: TOKEN, bases: both('T', 0.02) }, { pair: PEPE, bases: both('PEPE', 0.00001) },
    { pair: LIVE_BTC, bases: [{ symbol: 'BTC', mark: null }, { symbol: 'BTC', mark: 100 }] },
    // 反过来：腿按 1000 个计价，合约按 1 个计价。
    { pair: WIF, bases: both('1000WIF', 2_000) },
  ];
  feed.setPairs(pairs);
  await settle();
  const socket = sockets[0]!;
  socket.open();
  assert.deepEqual(socket.sent, [{ method: 'SUBSCRIBE', params: ['tusdt@bookTicker', '1000pepeusdt@bookTicker', 'btcusdt@bookTicker', 'wifusdt@bookTicker'], id: 1 }]);
  socket.push(ticker('WIFUSDT', '2.00', '2.01'));
  socket.push(ticker('TUSDT', '0.0200', '0.0201'));
  socket.push(ticker('1000PEPEUSDT', '0.0100', '0.0101'));
  socket.push(ticker('BTCUSDT', '99.9', '100.1'));
  assert.deepEqual([feed.status().pairs, feed.status().matched, feed.status().symbols], [5, 4, 4]);
  assert.equal(logs.filter(line => line.includes('不录')).length, 1);
  assert.ok(logs.some(line => line.includes(STOCK) && line.includes('TUSDT') && line.includes('不录')));

  // 新配对加入已经在录的合约：立即用当前的一档按它自己的标记价核，股票那个不能借代币配对的结论。
  feed.setPairs([...pairs, { pair: STOCK2, bases: both('T', 25) }, { pair: TOKEN2, bases: both('T', 0.0201) }]);
  assert.equal(feed.status().matched, 5);
  assert.equal(socket.sent.length, 1, '合约还有对上的配对，不退订');
  feed.tick();
  const reader = openTickReader(file);
  closing(() => reader.close());
  assert.deepEqual([STOCK, TOKEN, STOCK2, TOKEN2, PEPE, LIVE_BTC, WIF].map(pair => reader.refOf(pair)),
    [null, 'binance:TUSDT', null, 'binance:TUSDT', 'binance:1000PEPEUSDT', 'binance:BTCUSDT', 'binance:WIFUSDT']);
  assert.deepEqual(reader.ticksAfter('binance:1000PEPEUSDT', 0, 10).map(row => [row.bid, row.ask]), [[null, null], [0.01, 0.0101]], '录的是合约自己的价');

  // 对上的配对都停录后，只剩价格不符的配对：退订并停录这个合约。
  feed.setPairs([pairs[0]!, pairs[2]!, pairs[3]!, pairs[4]!, { pair: STOCK2, bases: both('T', 25) }]);
  assert.deepEqual(socket.sent.at(-1), { method: 'UNSUBSCRIBE', params: ['tusdt@bookTicker'], id: 2 });
  assert.deepEqual([feed.status().matched, feed.status().symbols], [3, 3]);
  socket.push(ticker('TUSDT', '0.0300', '0.0301'));
  feed.tick();
  assert.equal(reader.ticksAfter('binance:TUSDT', 0, 10).filter(row => row.bid === 0.03).length, 0);
});

test('工作线程：只有在录的配对、还没有两腿批次时也启动线程，回报参考腿状态；线程退出后状态清掉', async t => {
  const { dir } = tempDir(t), file = path.join(dir, 'ticks.sqlite');
  // 代理指向本机一个不通的端口：线程里的目录请求不出本机，结果如何都不影响下面的断言。
  const saved = { use: process.env.NODE_USE_ENV_PROXY, proxy: process.env.HTTPS_PROXY };
  process.env.NODE_USE_ENV_PROXY = '1'; process.env.HTTPS_PROXY = 'http://127.0.0.1:9';
  const seen: (BinanceTickStats | null)[] = [];
  const maintenance: (number | null)[] = [];
  let acks = 0;
  const sink = workerTickSink(file, { ack: () => { acks++; }, lost: () => {}, log: () => {}, binance: stats => { seen.push(stats); },
    storage: report => { maintenance.push(report?.checkedAt ?? null); } });
  try {
    sink.refs!([]);
    assert.equal(existsSync(file), false, '没有配对要录时不为此启动线程');
    sink.refs!([{ pair: NVDA, bases: [{ symbol: 'ZZZNOPE', mark: 1 }] }]);
    for (let waited = 0; !seen.some(stats => stats?.pairs === 1) && waited < 20_000; waited += 50) await new Promise(resolve => setTimeout(resolve, 50));
    assert.ok(seen.some(stats => stats?.pairs === 1 && stats.matched === 0 && Number.isFinite(stats.reportedAt)), '线程回报参考腿自己的状态时刻');
    assert.ok(maintenance.some(at => at !== null && at > 0), '没有两腿批次也收到了工作线程的维护时刻');
    assert.equal(acks, 0);
  } finally {
    await sink.close();
    for (const [key, value] of [['NODE_USE_ENV_PROXY', saved.use], ['HTTPS_PROXY', saved.proxy]] as const) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
  assert.equal(seen.at(-1), null);
  assert.equal(maintenance.at(-1), null);
  const reader = openTickReader(file);
  try { assert.equal(reader.refOf(NVDA), null); } finally { reader.close(); }
});
test('录制缓冲：在录的配对有变化才交给写入端；旧版本建的录制库没有对应表时按没有对应处理', t => {
  const sent: (readonly BinanceRefPair[])[] = [];
  const sink: TickSink = { post: () => true, refs: pairs => { sent.push(pairs); }, close: async () => {} };
  const recorder = createTickRecorder({ sink: () => sink });
  const pairs = [{ pair: NVDA, bases: [{ symbol: 'NVDA', mark: 150 }] }];
  recorder.setRefPairs(pairs); recorder.setRefPairs([{ pair: NVDA, bases: [{ symbol: 'NVDA', mark: 150 }] }]);
  recorder.setRefPairs([]);
  assert.deepEqual(sent, [pairs, []]);
  assert.equal(recorder.status().binance, undefined);
  // 不带参考腿的写入端与抛错的写入端都不影响调用方。
  createTickRecorder({ sink: () => ({ post: () => true, close: async () => {} }) }).setRefPairs(pairs);
  createTickRecorder({ sink: () => ({ post: () => true, refs: () => { throw new Error('x'); }, close: async () => {} }) }).setRefPairs(pairs);

  const { dir } = tempDir(t), file = path.join(dir, 'old.sqlite');
  const old = new DatabaseSync(file);
  old.exec(`CREATE TABLE legs (id INTEGER PRIMARY KEY, key TEXT NOT NULL UNIQUE);
    CREATE TABLE ticks (leg INTEGER NOT NULL, k INTEGER NOT NULL, bid REAL, ask REAL, PRIMARY KEY (leg, k)) WITHOUT ROWID;
    CREATE TABLE signals (id INTEGER PRIMARY KEY, t INTEGER NOT NULL, pair TEXT NOT NULL, direction TEXT NOT NULL, outcome TEXT NOT NULL, reason TEXT,
      deviation REAL, baseline REAL, entry_bps REAL, a_bid REAL, a_ask REAL, b_bid REAL, b_ask REAL);`);
  old.close();
  const reader = openTickReader(file);
  try { assert.equal(reader.refOf(NVDA), null); assert.deepEqual(reader.ticksAfter('rh:BTC', 0, 10), []); } finally { reader.close(); }
  // 新版本打开同一个库时补上这张表，原有数据不动。
  const upgraded = openTickStore(file);
  try { upgraded.saveRefs([{ pair: NVDA, leg: 'binance:NVDAUSDT' }, { pair: NVDA, leg: 'binance:NVDAUSDC' }], T0); } finally { upgraded.close(); }
  const again = openTickReader(file);
  try { assert.equal(again.refOf(NVDA), 'binance:NVDAUSDC', '同一配对只留最新的一条'); } finally { again.close(); }
});

const MARKET = { symbol: 'BTC', market_id: 1, market_type: 'perp', status: 'active', size_decimals: 4, price_decimals: 2, min_base_amount: '0.001', min_quote_amount: '10', taker_fee: '0', maker_fee: '0', mark_price: '100' };
const stats = (mid: number) => ({ type: 'subscribed/market_stats', channel: 'market_stats:all', market_stats: { 1: { market_id: 1, best_bid_price: String(mid - 0.01), best_ask_price: String(mid + 0.01), mark_price: String(mid) } } });
const bookOf = (mid: number) => ({ type: 'subscribed/order_book', channel: 'order_book:1', order_book: { code: 0, bids: [{ price: String(mid - 0.01), size: '1000' }], asks: [{ price: String(mid + 0.01), size: '1000' }] } });
const venueOf = (url: string) => url.includes('binance') ? 'binance' : url.includes('hyperliquid') ? 'entropy' : url.includes('mainnet') ? 'lighter' : 'rh';

test('引擎：启用配对对应的 Binance 合约随两腿一起录；只读视图 leg=binance 按录制库里的对应关系读，没有对应的配对报 404', async t => {
  const { dir, closing } = tempDir(t), tickFile = path.join(dir, 'ticks.sqlite');
  const store = openVarLighterStore(path.join(dir, 'varlighter.sqlite'));
  store.setState(SETTINGS_KEY, { revision: 3, global: { ...DEFAULT_GLOBAL }, symbols: { [LIVE_BTC]: { ...DEFAULT_SYMBOL, enabled: true } }, confirmed: [], combos: ['rh|lighter'], pairs: [] }, T0);
  const state = { clock: T0, logs: [] as string[] };
  const sockets = new Map<string, FakeSocket>();
  const engine = createVarLighterEngine({ store, tickStoreFile: tickFile, tickBinance: true, now: () => state.clock, log: line => { state.logs.push(line); },
    fetchImpl: async (url: string) => url === BINANCE_FAPI_EXCHANGE_INFO ? Response.json({ symbols: [contract('BTC')] }) : Response.json({ code: 200, order_book_details: [MARKET] }),
    connect: url => { const socket = new FakeSocket(url); sockets.set(venueOf(url), socket); return socket; } });
  let closed = false;
  closing(() => { if (!closed) engine.close(); });
  assert.throws(() => engine.views.ticks(LIVE_BTC, 'binance', null, null), /没有录到对应的 Binance 合约/, '还没有录制库');

  engine.startStreams();
  for (const socket of sockets.values()) socket.open();
  for (const venue of ['rh', 'lighter'] as const) await engine.refreshCatalog(new AbortController().signal, venue);
  for (const venue of ['rh', 'lighter']) { sockets.get(venue)!.push(stats(100)); sockets.get(venue)!.push(bookOf(100)); }
  await settle();
  const binance = sockets.get('binance');
  assert.ok(binance, '在录的配对交给写入端后连上 Binance');
  binance.open();
  assert.deepEqual(binance.sent, [{ method: 'SUBSCRIBE', params: ['btcusdt@bookTicker'], id: 1 }]);
  state.clock = T0 + 1_000; binance.push(ticker('BTCUSDT', '100.02', '100.03'));
  state.clock = T0 + 2_000; binance.push(ticker('BTCUSDT', '100.04', '100.05'));
  // 带撮合时间 T 的推送随行录下交易所时间（第 63 节）；上面两条的 T 是占位的 1，离本机时刻太远，不记。
  state.clock = T0 + 3_000; binance.push({ ...ticker('BTCUSDT', '100.06', '100.07'), T: T0 + 2_950, E: T0 + 2_960 });
  engine.close(); closed = true;
  await settle();
  assert.deepEqual(state.logs.filter(line => line.includes('逐笔录制') || line.includes('Binance')), []);

  const second = createVarLighterEngine({ store: openVarLighterStore(path.join(dir, 'second.sqlite')), tickStoreFile: tickFile, connect: () => new FakeSocket(), now: () => T0 + 10_000 });
  closing(() => second.close());
  const page = second.views.ticks(LIVE_BTC, 'binance', null, null);
  assert.deepEqual([page.leg, page.columns, page.rows, page.next, page.firstAt, page.lastAt], ['binance:BTCUSDT', ['t', 'bid', 'ask', 'bidQty', 'askQty', 'src'], [[T0 + 1_000, null, null, null, null, null], [T0 + 1_000, 100.02, 100.03, 1, 1, null], [T0 + 2_000, 100.04, 100.05, 1, 1, null], [T0 + 3_000, 100.06, 100.07, 1, 1, T0 + 2_950]], null, T0 + 1_000, T0 + 3_000]);
  assert.deepEqual(second.views.ticks(LIVE_BTC, 'binance', null, '3').columns, ['t', 'bid', 'ask', 'bidQty', 'askQty'], '没有来源时间的页仍是 5 列');
  assert.equal(second.views.ticks(LIVE_BTC, 'binance', String(k(T0 + 1_000, 1)), '1').rows.length, 1);
  assert.equal(second.views.ticks(LIVE_BTC, 'a', null, null).leg, 'rh:BTC', '两腿的读法不变');
  assert.throws(() => second.views.ticks('lighter:NVDA|entropy:NVDA', 'binance', null, null), (error: { status?: number; code?: string }) => error.status === 404 && error.code === 'binance_unmapped');
  assert.throws(() => second.views.ticks('binance:NVDAUSDT|entropy:NVDA', 'arcus', null, null), (error: { status?: number; code?: string }) => error.status === 404 && error.code === 'arcus_unmapped');
  assert.throws(() => second.views.ticks(LIVE_BTC, 'c', null, null), /leg 须为 a、b、binance 或 arcus/);
});

test('引擎：Var 配对也触发 Binance 参考腿录制；关闭 Binance 分场所开关后断开连接，恢复开启重连', async t => {
  const { dir, closing } = tempDir(t), tickFile = path.join(dir, 'ticks.sqlite'), VAR_BTC = 'var:BTC|rh:BTC';
  const store = openVarLighterStore(path.join(dir, 'varlighter.sqlite'));
  store.setState(SETTINGS_KEY, { revision: 3, global: { ...DEFAULT_GLOBAL }, symbols: { [VAR_BTC]: { ...DEFAULT_SYMBOL, enabled: true } }, confirmed: [], combos: ['var|rh'], pairs: [] }, T0);
  const state = { clock: T0, logs: [] as string[], binanceSockets: [] as FakeSocket[], rhSockets: [] as FakeSocket[] };
  const engine = createVarLighterEngine({
    store, tickStoreFile: tickFile, tickBinance: true, now: () => state.clock, log: line => { state.logs.push(line); },
    fetchImpl: async (url: string) => {
      if (url === BINANCE_FAPI_EXCHANGE_INFO) return Response.json({ symbols: [contract('BTC')] });
      if (url === VARIATIONAL_STATS) {
        return Response.json({ listings: [{
          ticker: 'BTC', name: 'Bitcoin', mark_price: '100', funding_rate: '0.01', funding_interval_s: 3600,
          quotes: { updated_at: new Date(state.clock - 1_000).toISOString(), base: { bid: '99.98', ask: '100.02' }, size_1k: { bid: '99.95', ask: '100.05' } },
        }] });
      }
      return Response.json({ code: 200, order_book_details: [MARKET] });
    },
    connect: url => {
      const socket = new FakeSocket(url);
      if (url.includes('binance')) state.binanceSockets.push(socket);
      else state.rhSockets.push(socket);
      return socket;
    },
  });
  let closed = false;
  closing(() => { if (!closed) engine.close(); });

  engine.startStreams();
  for (const s of state.rhSockets) s.open();
  await engine.refreshCatalog(new AbortController().signal, 'rh');
  await engine.pollVar(new AbortController().signal);
  await settle();
  assert.equal(state.binanceSockets.length, 1, 'Var 配对进入在录清单后触发 Binance 参考腿连接');
  const firstBin = state.binanceSockets[0]!;
  firstBin.open();
  await engine.views.recording({ venues: { binance: false } });
  await settle();
  assert.equal(firstBin.readyState, 3, '关闭 Binance 参考腿后立即断开参考腿连接');

  await engine.views.recording({ venues: { binance: true } });
  await settle();
  assert.equal(state.binanceSockets.length, 2, '重新打开 Binance 参考腿后重连');
  const secondBin = state.binanceSockets[1]!;
  secondBin.open();
  state.clock = T0 + 2_000;
  secondBin.push(ticker('BTCUSDT', '100.03', '100.04'));
  engine.close(); closed = true;
  await settle();
  assert.equal(state.logs.filter(line => line.includes('逐笔录制') || line.includes('Binance')).length, 0);

  const readerEngine = createVarLighterEngine({ store: openVarLighterStore(path.join(dir, 'second.sqlite')), tickStoreFile: tickFile, connect: () => new FakeSocket(), now: () => T0 + 10_000 });
  closing(() => readerEngine.close());
  const binView = readerEngine.views.ticks(VAR_BTC, 'binance', null, null);
  assert.equal(binView.leg, 'binance:BTCUSDT');
  assert.deepEqual(binView.columns, ['t', 'bid', 'ask', 'bidQty', 'askQty']);
  assert.deepEqual(binView.rows, [[T0 + 2_000, null, null, null, null], [T0 + 2_000, 100.03, 100.04, 1, 1]]);
});

test('Binance 参考腿：显式 binanceSymbol 直连指定合约且仍受 5% 价差核对保护', async t => {
  const { dir, closing } = tempDir(t), file = path.join(dir, 'ticks.sqlite');
  const store = openTickStore(file), writer = createTickWriter(store, () => {});
  closing(() => store.close());
  const state = { clock: T0, sockets: [] as FakeSocket[] };
  const feed = hostBinanceFeed({
    now: () => state.clock, monoNow: () => state.clock, log: () => {},
    connect: url => { const s = new FakeSocket(url); state.sockets.push(s); return s; },
    fetchImpl: async () => Response.json({ symbols: [contract('NVDA', 'TRADIFI_PERPETUAL'), contract('NVDA', 'PERPETUAL')] }),
  }, batch => writer.write(batch), (rows, at) => store.saveRefs(rows, at));
  closing(() => feed.close());
  feed.setPairs([{ pair: 'binance:NVDAUSDT|entropy:NVDA', binanceSymbol: 'NVDAUSDT', bases: [{ symbol: 'NVDA', mark: 180 }] }]);
  await settle();
  const ws = state.sockets[0]!;
  ws.open();
  ws.push(ticker('NVDAUSDT', '180.00', '180.20'));
  feed.tick();
  const reader = openTickReader(file);
  closing(() => reader.close());
  assert.equal(reader.refOf('binance:NVDAUSDT|entropy:NVDA'), 'binance:NVDAUSDT');
  assert.equal(reader.ticksAfter('binance:NVDAUSDT', 0, 10).length, 2);
});

test('Binance 参考腿：显式 binanceSymbol 不在当前目录时不回退按代码模糊匹配', async t => {
  const { dir, closing } = tempDir(t), file = path.join(dir, 'ticks.sqlite');
  const store = openTickStore(file), writer = createTickWriter(store, () => {});
  closing(() => store.close());
  const sockets: FakeSocket[] = [];
  const feed = hostBinanceFeed({
    now: () => T0, monoNow: () => T0, log: () => {},
    connect: url => { const s = new FakeSocket(url); sockets.push(s); return s; },
    fetchImpl: async () => Response.json({ symbols: [contract('NVDA', 'TRADIFI_PERPETUAL')] }),
  }, batch => writer.write(batch), (rows, at) => store.saveRefs(rows, at));
  closing(() => feed.close());
  feed.setPairs([{ pair: 'binance:NVDAUSDC|entropy:NVDA', binanceSymbol: 'NVDAUSDC', bases: [{ symbol: 'NVDA', mark: 180 }] }]);
  await settle();
  assert.equal(feed.status().matched, 0);
  assert.equal(sockets.length, 0);
  const reader = openTickReader(file);
  closing(() => reader.close());
  assert.equal(reader.refOf('binance:NVDAUSDC|entropy:NVDA'), null);
});

test('Binance 参考腿 B/A 挂单量录制：节流窗口内去重、20% 量变或 0.15 失衡变化入库，价变不受量节流', async t => {
  const { dir, closing } = tempDir(t), file = path.join(dir, 'ticks.sqlite');
  const store = openTickStore(file), writer = createTickWriter(store, () => {});
  closing(() => store.close());
  const state = { clock: T0, mono: T0, sockets: [] as FakeSocket[] };
  const feed = hostBinanceFeed({
    now: () => state.clock, monoNow: () => state.mono, log: () => {},
    connect: url => { const s = new FakeSocket(url); state.sockets.push(s); return s; },
    fetchImpl: async () => Response.json({ symbols: [contract('NVDA', 'TRADIFI_PERPETUAL')] }),
  }, batch => writer.write(batch), (rows, at) => store.saveRefs(rows, at));
  closing(() => feed.close());
  feed.setPairs([{ pair: 'binance:NVDAUSDT|entropy:NVDA', binanceSymbol: 'NVDAUSDT', bases: [{ symbol: 'NVDA', mark: 180 }] }]);
  await settle();
  const ws = state.sockets[0]!;
  ws.open();
  const push = (bid: string, B: string, ask: string, A: string) => ws.push({ e: 'bookTicker', u: 1, s: 'NVDAUSDT', b: bid, B, a: ask, A });
  const advance = (ms: number, wallDelta = ms) => { state.mono += ms; state.clock += wallDelta; };

  // t=0: 首笔入库 (10, 10)
  push('180.00', '10', '180.10', '10');
  // t+50ms: 不足 100ms，即便数量剧变也节流
  advance(50);
  push('180.00', '90', '180.10', '10');
  // t+120ms: 已超 100ms，但数量变化仅 +10%（<20%）且 |Δimb| < 0.15，跳过
  advance(70);
  push('180.00', '11', '180.10', '10');
  // t+250ms: 与上次落库(10, 10, imb=0)比较：11.5(+15%) 与 8.2(-18%) 均低于 20%，但失衡变为 +0.1675 >= 0.15，应落库
  advance(130);
  push('180.00', '11.5', '180.10', '8.2');
  // t+360ms: 相对上次落库(11.5, 8.2) 买量暴增 >= 20%，应落库
  advance(110);
  push('180.00', '15', '180.10', '8.2');
  // t+380ms: 仅过 20ms 但价格变化，立即落库
  advance(20);
  push('180.01', '15', '180.11', '8.2');
  // NTP 墙钟回拨 500ms，但单调时钟前进 150ms：同价显著量变仍正常落库，不因墙钟回拨冻结。
  advance(150, -500);
  push('180.01', '0', '180.11', '0'); // 合法 0/0 不除零
  // 0 -> >0 与非法负量/NaN/空串/倒挂边界（负量忽略仅丢量保留价，倒挂整体丢弃）
  advance(120);
  push('180.01', '5', '180.11', '0');
  advance(120);
  push('180.02', '-1', '180.12', 'bad');
  advance(20);
  push('180.20', '9', '180.10', '9'); // P2-22：倒挂写入断点撤销旧价
  advance(1_000);
  feed.tick();

  const reader = openTickReader(file);
  closing(() => reader.close());
  assert.deepEqual(
    reader.ticksAfter('binance:NVDAUSDT', 0, 20).map(r => [Math.floor(r.k / TICK_SEQ), r.bid, r.ask, r.bidQty, r.askQty]),
    [
      [T0, null, null, null, null],
      [T0, 180, 180.1, 10, 10],
      [T0 + 250, 180, 180.1, 11.5, 8.2],
      [T0 + 360, 180, 180.1, 15, 8.2],
      [T0 + 380, 180.01, 180.11, 15, 8.2],
      // 墙钟回拨期间单调节流放行写入，recorder 保持游标 k 沿上一条毫秒 T0+380 单调递增
      [T0 + 380, 180.01, 180.11, 0, 0],
      [T0 + 380, 180.01, 180.11, 5, 0],
      [T0 + 380, 180.02, 180.12, null, null],
      [T0 + 380, null, null, null, null],
    ],
  );
});

test('R3 P2-22/P3：Binance 参考腿空价 "0" 记断点，显式 binanceSymbol 路径按 1000X 换算核价', async t => {
  const { dir, closing } = tempDir(t), file = path.join(dir, 'ticks.sqlite');
  const store = openTickStore(file), writer = createTickWriter(store, () => {});
  closing(() => store.close());
  const sockets: FakeSocket[] = [];
  let clock = T0;
  const feed = hostBinanceFeed({
    now: () => clock, monoNow: () => clock, log: () => {},
    connect: url => { const s = new FakeSocket(url); sockets.push(s); return s; },
    fetchImpl: async () => Response.json({ symbols: [contract('1000PEPE')] }),
  }, batch => writer.write(batch), (rows, at) => store.saveRefs(rows, at));
  closing(() => feed.close());

  const PEPE = 'lighter:PEPE|entropy:PEPE';
  feed.setPairs([{ pair: PEPE, binanceSymbol: '1000PEPEUSDT', bases: [{ symbol: 'PEPE', mark: 0.00001 }] }]);
  await settle();
  const s = sockets[0]!;
  s.open();
  s.push(ticker('1000PEPEUSDT', '0.0100', '0.0101'));
  assert.equal(feed.status().matched, 1, 'P3：显式 binanceSymbol 路径须做 1000X 单位折算');
  clock += 100;
  s.push(ticker('1000PEPEUSDT', '0', '0.0101')); // P2-22：单边空价 "0" 记断点
  clock += 1_000;
  feed.tick();
  const reader = openTickReader(file);
  closing(() => reader.close());
  assert.deepEqual(
    reader.ticksAfter('binance:1000PEPEUSDT', 0, 10).map(r => [r.bid, r.ask]),
    [[null, null], [0.01, 0.0101], [null, null]],
  );
});
