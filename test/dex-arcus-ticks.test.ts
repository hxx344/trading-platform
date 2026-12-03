// 逐笔录制的 Arcus 参考腿（docs/dexspread.md 第 48 节）：市场目录解析与过滤、bbo 订阅与 subscribed/channel_data、
// 仅数量变化去重、空侧/倒挂断点、ping 保活与静默断线、K/1000 前缀单位换算、多配对独立核价、pair_ref_sources 存储与旧库兼容、
// 真实工作线程仅录 Arcus、以及引擎开关与 views.ticks(..., 'arcus') 读取和 404 arcus_unmapped。
// 行情与目录全是替身，库是临时目录里的真实 SQLite；不连任何外部服务。
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import { ARCUS_CATALOG_RETRY_MS, ARCUS_CATALOG_TTL_MS, ARCUS_MARKETS_URL, ARCUS_REFS_REFRESH_MS, parseArcusMarkets, type ArcusTickStats } from '../src/varlighter/arcus-ticks.ts';
import { BINANCE_FAPI_EXCHANGE_INFO } from '../src/varlighter/lead.ts';
import { SETTINGS_KEY, createVarLighterEngine } from '../src/varlighter/engine.ts';
import { CONNECT_TIMEOUT_MS, type SocketLike } from '../src/varlighter/feeds.ts';
import { RECORD_SETTINGS_KEY, TICK_RESPAWN_MS, createTickRecorder, hostArcusFeed, workerTickSink } from '../src/varlighter/recorder.ts';
import { openVarLighterStore } from '../src/varlighter/store.ts';
import { DEFAULT_GLOBAL, DEFAULT_SYMBOL } from '../src/varlighter/strategy.ts';
import { TICK_SEQ, createTickWriter, openTickReader, openTickStore } from '../src/varlighter/tick-store.ts';
import type { TickWorkerRequest } from '../src/varlighter/tick-worker.ts';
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

const arcusMarket = (baseAsset: string, extra: Record<string, unknown> = {}) => ({
  marketDisplayName: `${baseAsset}-USD`,
  baseAsset,
  quoteAsset: 'USD',
  type: 'PERPETUAL',
  status: 'ONLINE',
  ...extra,
});
const bbo = (type: 'subscribed' | 'channel_data', id: string, bid: { price: string; size?: string } | null, ask: { price: string; size?: string } | null) => ({
  type,
  channel: 'bbo',
  id,
  contents: {
    bestBid: bid ? { price: bid.price, size: bid.size ?? '1.0' } : null,
    bestAsk: ask ? { price: ask.price, size: ask.size ?? '1.0' } : null,
  },
});
const settle = () => new Promise(resolve => setTimeout(resolve, 15));
function tempDir(t: test.TestContext) {
  const dir = mkdtempSync(path.join(tmpdir(), 'tp-dex-arcus-')), closers: (() => void)[] = [];
  t.after(() => { for (const close of closers.reverse()) { try { close(); } catch { /* 已经关过 */ } } rmSync(dir, { recursive: true, force: true }); });
  return { dir, closing: (close: () => void) => { closers.push(close); } };
}

test('parseArcusMarkets：仅收录 ONLINE USD/USDT/USDC 永续并校验代码与根结构', () => {
  assert.throws(() => parseArcusMarkets(null), /Arcus 市场目录格式无效/);
  assert.throws(() => parseArcusMarkets({}), /Arcus 市场目录格式无效/);
  const parsed = parseArcusMarkets({
    markets: [
      arcusMarket('NVDA'),
      arcusMarket('PEPE', { status: 'OFFLINE' }),
      arcusMarket('ETH', { type: 'SPOT' }),
      arcusMarket('EUR', { quoteAsset: 'EUR' }),
      arcusMarket('BAD', { marketDisplayName: '../BAD' }),
      arcusMarket('BTC', { quoteAsset: 'USDC', marketDisplayName: 'BTC-USDC' }),
      arcusMarket('BTC', { quoteAsset: 'USD', marketDisplayName: 'BTC-USD' }),
      arcusMarket('BTC', { quoteAsset: 'USD', marketDisplayName: 'BTC-USD' }),
    ],
  });
  assert.deepEqual(parsed, [
    { symbol: 'BTC-USD', baseAsset: 'BTC', quoteAsset: 'USD' },
    { symbol: 'BTC-USDC', baseAsset: 'BTC', quoteAsset: 'USDC' },
    { symbol: 'NVDA-USD', baseAsset: 'NVDA', quoteAsset: 'USD' },
  ]);
});

test('Arcus 参考腿：目录重试、subscribed 首包核价、去重、空侧/倒挂断点、断线重连、ping 保活与静默重连', async t => {
  const { dir, closing } = tempDir(t), file = path.join(dir, 'ticks.sqlite');
  const store = openTickStore(file), logs: string[] = [], writer = createTickWriter(store, line => logs.push(line));
  closing(() => store.close());
  const state = { clock: T0, fail: true, fetched: [] as string[], sockets: [] as FakeSocket[] };
  const feed = hostArcusFeed({
    now: () => state.clock, monoNow: () => state.clock, log: line => logs.push(line),
    connect: url => { const socket = new FakeSocket(url); state.sockets.push(socket); return socket; },
    fetchImpl: async url => {
      state.fetched.push(String(url));
      if (state.fail) throw new Error('network down');
      return Response.json({ markets: [arcusMarket('NVDA'), arcusMarket('T'), arcusMarket('ZZZ', { status: 'OFFLINE' })] });
    },
  }, batch => writer.write(batch), (rows, at) => store.saveSourceRefs('arcus', rows, at));
  closing(() => feed.close());

  feed.setPairs([
    { pair: NVDA, bases: [{ symbol: 'NVDA', mark: 150 }] },
    { pair: TPAIR, bases: [{ symbol: 'T', mark: 20 }] },
    { pair: 'rh:ZZZ|lighter:ZZZ', bases: [{ symbol: 'ZZZ', mark: 1 }] },
  ]);
  await settle();
  assert.equal(state.sockets.length, 0, '目录失败时不连行情');
  assert.match(feed.status().error ?? '', /network down/);

  state.clock += ARCUS_CATALOG_RETRY_MS - 1; feed.tick();
  assert.equal(state.fetched.length, 1);
  state.fail = false; state.clock += 1; feed.tick();
  await settle();
  assert.equal(state.fetched.length, 2);
  assert.equal(state.sockets.length, 1);
  assert.equal(state.sockets[0]!.url, 'wss://api.arcus.xyz/v1/ws');

  state.sockets[0]!.open();
  assert.deepEqual(state.sockets[0]!.sent, [
    { type: 'subscribe', channel: 'bbo', id: 'NVDA-USD' },
    { type: 'subscribe', channel: 'bbo', id: 'T-USD' },
  ]);

  // 服务下发 error 帧只计状态不崩。
  state.sockets[0]!.push({ type: 'error', message: "Market 'ZZZ-USD' is not available" });
  assert.match(feed.status().error ?? '', /ZZZ-USD/);

  // 收到 connected 与 pong 忽略；subscribed 自带初始快照即刻核价并写入首条价格。
  state.sockets[0]!.push({ type: 'connected', connection_id: 'c1' });
  state.clock = T0 + ARCUS_CATALOG_RETRY_MS + 1_000;
  state.sockets[0]!.push(bbo('subscribed', 'NVDA-USD', { price: '150.00', size: '5' }, { price: '150.10', size: '5' }));
  // 只有数量变化不写；价格变化才写。
  state.clock += 500;
  state.sockets[0]!.push(bbo('channel_data', 'NVDA-USD', { price: '150.00', size: '2' }, { price: '150.10', size: '3' }));
  state.clock += 500;
  state.sockets[0]!.push(bbo('channel_data', 'NVDA-USD', { price: '150.20', size: '2' }, { price: '150.30', size: '3' }));

  // 任一侧为 null 或倒挂时立刻写断点，恢复有效价格后补写新价。
  state.clock += 500;
  state.sockets[0]!.push(bbo('channel_data', 'NVDA-USD', null, { price: '150.30' }));
  state.clock += 500;
  state.sockets[0]!.push(bbo('channel_data', 'NVDA-USD', { price: '150.40' }, { price: '150.35' }));
  state.clock += 500;
  state.sockets[0]!.push(bbo('channel_data', 'NVDA-USD', { price: '150.25' }, { price: '150.35' }));

  // T-USD 偏离超过 5% 被拒绝并自动退订，保留错误信息后按刷新重核。
  state.sockets[0]!.push(bbo('subscribed', 'T-USD', { price: '0.02' }, { price: '0.03' }));
  assert.deepEqual(state.sockets[0]!.sent.slice(-1), [{ type: 'unsubscribe', channel: 'bbo', id: 'T-USD' }]);
  assert.ok(logs.some(line => line.includes('Arcus 合约 T-USD') && line.includes('5%')));

  // 45 秒发 ping 保活；90 秒静默断开重连并带断点。
  state.clock += 45_000;
  feed.tick();
  assert.deepEqual(state.sockets[0]!.sent.slice(-1), [{ type: 'ping' }]);
  state.clock += 90_001;
  feed.tick();
  assert.equal(state.sockets[0]!.readyState, 3, '静默超时主动断开');
  state.clock += 1_000;
  feed.tick();
  assert.equal(state.sockets.length, 2, '退避期满重连');
  state.sockets[1]!.open();
  state.clock += 1_000;
  state.sockets[1]!.push(bbo('subscribed', 'NVDA-USD', { price: '150.50' }, { price: '150.60' }));
  feed.tick();

  const reader = openTickReader(file);
  closing(() => reader.close());
  assert.equal(reader.refOf(NVDA, 'arcus'), 'arcus:NVDA-USD');
  assert.equal(reader.refOf(NVDA, 'binance'), null, 'Arcus 映射绝不污染 pair_refs');
  assert.equal(reader.refOf(TPAIR, 'arcus'), null);
  assert.deepEqual(
    reader.ticksAfter('arcus:NVDA-USD', 0, 20).map(row => [row.bid, row.ask]),
    [
      [null, null],
      [150, 150.1],
      [150.2, 150.3],
      [null, null],
      [150.25, 150.35],
      [null, null],
      [150.5, 150.6],
    ],
  );
  assert.equal(feed.status().matched, 1);

  // 10 分钟目录刷新重核及 1 小时引用续期。
  state.clock += ARCUS_CATALOG_TTL_MS;
  feed.tick();
  await settle();
  state.clock += ARCUS_REFS_REFRESH_MS;
  feed.tick();
  assert.ok(state.fetched.length >= 3);
});

test('Arcus 参考腿：WS 建连超时（CONNECT_TIMEOUT_MS）后主动关闭并退避重连，旧库升级共存与清理', async t => {
  const { dir, closing } = tempDir(t), file = path.join(dir, 'connect-timeout.sqlite');
  const store = openTickStore(file), writer = createTickWriter(store, () => {});
  closing(() => store.close());
  const state = { clock: T0, sockets: [] as FakeSocket[] };
  const feed = hostArcusFeed({
    now: () => state.clock, monoNow: () => state.clock, log: () => {},
    connect: url => { const socket = new FakeSocket(url); state.sockets.push(socket); return socket; },
    fetchImpl: async () => Response.json({ markets: [arcusMarket('NVDA')] }),
  }, batch => writer.write(batch), (rows, at) => store.saveSourceRefs('arcus', rows, at));
  closing(() => feed.close());

  feed.setPairs([{ pair: NVDA, bases: [{ symbol: 'NVDA', mark: 150 }] }]);
  await settle();
  assert.equal(state.sockets.length, 1);
  // 握手一直不 open：未超 CONNECT_TIMEOUT_MS 前保持等待；超过后断开并按 1 秒退避重连。
  state.clock += CONNECT_TIMEOUT_MS;
  feed.tick();
  assert.equal(state.sockets[0]!.readyState, 0, '恰好等于 CONNECT_TIMEOUT_MS 尚未超时');
  state.clock += 1;
  feed.tick();
  assert.equal(state.sockets[0]!.readyState, 3, '超过 CONNECT_TIMEOUT_MS 主动关闭挂起连接');
  assert.match(feed.status().error ?? '', /连接超时/);
  state.clock += 1_000;
  feed.tick();
  assert.equal(state.sockets.length, 2, '退避期满拉起新连接');
  state.sockets[1]!.open();
  state.clock += 100;
  state.sockets[1]!.push(bbo('subscribed', 'NVDA-USD', { price: '150.10' }, { price: '150.20' }));
  feed.tick();
  const timeoutReader = openTickReader(file);
  closing(() => timeoutReader.close());
  assert.deepEqual(timeoutReader.ticksAfter('arcus:NVDA-USD', 0, 10).map(row => [row.bid, row.ask]), [[null, null], [150.1, 150.2]]);

  // 模拟 v0.160.2 及之前存量库（无 pair_ref_sources 但已有 pair_refs 数据）在线升级后写入并清理。
  const legacyFile = path.join(dir, 'v159-upgrade.sqlite');
  const legacyDb = new DatabaseSync(legacyFile);
  legacyDb.exec(`
    CREATE TABLE legs (id INTEGER PRIMARY KEY, key TEXT NOT NULL UNIQUE);
    CREATE TABLE ticks (leg INTEGER NOT NULL, k INTEGER NOT NULL, bid REAL, ask REAL, PRIMARY KEY (leg, k)) WITHOUT ROWID;
    CREATE TABLE signals (id INTEGER PRIMARY KEY, t INTEGER NOT NULL, pair TEXT NOT NULL, direction TEXT NOT NULL, outcome TEXT NOT NULL, reason TEXT,
      deviation REAL, baseline REAL, entry_bps REAL, a_bid REAL, a_ask REAL, b_bid REAL, b_ask REAL);
    CREATE TABLE pair_refs (pair TEXT PRIMARY KEY, leg TEXT NOT NULL, at INTEGER NOT NULL) WITHOUT ROWID;
  `);
  legacyDb.prepare('INSERT INTO legs (id, key) VALUES (1, ?)').run('binance:NVDAUSDT');
  legacyDb.prepare('INSERT INTO ticks (leg, k, bid, ask) VALUES (1, ?, 150.0, 150.1)').run(k(T0));
  legacyDb.prepare('INSERT INTO pair_refs (pair, leg, at) VALUES (?, ?, ?)').run(NVDA, 'binance:NVDAUSDT', T0);
  legacyDb.close();

  const upgraded = openTickStore(legacyFile);
  closing(() => upgraded.close());
  upgraded.saveSourceRefs('arcus', [{ pair: NVDA, leg: 'arcus:NVDA-USD' }, { pair: LIVE_BTC, leg: 'arcus:BTC-USD' }], T0 + 200);
  upgraded.appendTicks([['arcus:NVDA-USD', k(T0 + 200), 150.2, 150.3]]);

  const reader = openTickReader(legacyFile);
  closing(() => reader.close());
  assert.equal(reader.refOf(NVDA, 'binance'), 'binance:NVDAUSDT', '存量 pair_refs 原样保留');
  assert.equal(reader.refOf(NVDA, 'arcus'), 'arcus:NVDA-USD');
  assert.equal(reader.refOf(LIVE_BTC, 'arcus'), 'arcus:BTC-USD');
  assert.equal(reader.ticksAfter('binance:NVDAUSDT', 0, 10).length, 1);

  // 仅清理 T0+100 之前：Binance 旧映射与旧行被清，Arcus 新映射与新行保留。
  upgraded.prune(T0 + 100);
  assert.equal(reader.refOf(NVDA, 'binance'), null);
  assert.equal(reader.ticksAfter('binance:NVDAUSDT', 0, 10).length, 0);
  assert.equal(reader.refOf(NVDA, 'arcus'), 'arcus:NVDA-USD');
  assert.equal(reader.ticksAfter('arcus:NVDA-USD', 0, 10).length, 1);
});

test('Arcus 参考腿：K/1000 前缀换算不误伤 KO、多配对独立核价与滞后标记价、pair_ref_sources 与旧库隔离兼容', async t => {
  const { dir, closing } = tempDir(t), file = path.join(dir, 'ticks.sqlite');
  const store = openTickStore(file), writer = createTickWriter(store, () => {}), logs: string[] = [];
  closing(() => store.close());
  const state = { clock: T0, sockets: [] as FakeSocket[] };
  const feed = hostArcusFeed({
    now: () => state.clock, monoNow: () => state.clock, log: line => logs.push(line),
    connect: url => { const socket = new FakeSocket(url); state.sockets.push(socket); return socket; },
    fetchImpl: async () => Response.json({
      markets: [arcusMarket('KPEPE'), arcusMarket('KBONK'), arcusMarket('KO'), arcusMarket('T'), arcusMarket('BTC')],
    }),
  }, batch => writer.write(batch), (rows, at) => store.saveSourceRefs('arcus', rows, at));
  closing(() => feed.close());

  const PEPE_PLAIN = 'var:PEPE|rh:PEPE', PEPE_1000 = 'rh:1000PEPE|lighter:1000PEPE', BONK_HL = 'lighter:kBONK|entropy:kBONK';
  const KO_PAIR = 'var:KO|rh:KO', STOCK_T = 'var:T|rh:T', TOKEN_T = 'rh:T|lighter:T', LATE_BTC = 'rh:BTC|lighter:BTC';

  feed.setPairs([
    { pair: PEPE_PLAIN, bases: [{ symbol: 'PEPE', mark: 0.000012 }] },
    { pair: PEPE_1000, bases: [{ symbol: '1000PEPE', mark: 0.012 }] },
    { pair: BONK_HL, bases: [{ symbol: 'kBONK', mark: 0.025 }] },
    { pair: KO_PAIR, bases: [{ symbol: 'KO', mark: 62 }] },
    { pair: STOCK_T, bases: [{ symbol: 'T', mark: 22 }] },
    { pair: TOKEN_T, bases: [{ symbol: 'T', mark: 0.03 }] },
    { pair: LATE_BTC, bases: [{ symbol: 'BTC', mark: null }] },
  ]);
  await settle();
  const socket = state.sockets[0]!;
  socket.open();

  socket.push(bbo('subscribed', 'KPEPE-USD', { price: '0.0119' }, { price: '0.0121' }));
  socket.push(bbo('subscribed', 'KBONK-USD', { price: '0.0249' }, { price: '0.0251' }));
  socket.push(bbo('subscribed', 'KO-USD', { price: '61.9' }, { price: '62.1' }));
  // T-USD 先按股票价 22 核对：STOCK_T 通过，TOKEN_T 拒绝（不沿用 STOCK_T 结论）。
  socket.push(bbo('subscribed', 'T-USD', { price: '21.95' }, { price: '22.05' }));
  // BTC 标记价尚未到达时不判，保持订阅。
  socket.push(bbo('subscribed', 'BTC-USD', { price: '90000' }, { price: '90010' }));
  assert.equal(socket.sent.some(msg => msg.type === 'unsubscribe' && msg.id === 'BTC-USD'), false, '缺标记价保持订阅');
  // 补齐 BTC 标记价，并新加入一个代币 T2 对 T-USD，不借用 STOCK_T 的 ok 结论。
  feed.setPairs([
    { pair: PEPE_PLAIN, bases: [{ symbol: 'PEPE', mark: 0.000012 }] },
    { pair: PEPE_1000, bases: [{ symbol: '1000PEPE', mark: 0.012 }] },
    { pair: BONK_HL, bases: [{ symbol: 'kBONK', mark: 0.025 }] },
    { pair: KO_PAIR, bases: [{ symbol: 'KO', mark: 62 }] },
    { pair: STOCK_T, bases: [{ symbol: 'T', mark: 22 }] },
    { pair: TOKEN_T, bases: [{ symbol: 'T', mark: 0.03 }] },
    { pair: 'var:T|entropy:T', bases: [{ symbol: 'T', mark: 0.03 }] },
    { pair: LATE_BTC, bases: [{ symbol: 'BTC', mark: 90005 }] },
  ]);
  socket.push(bbo('channel_data', 'BTC-USD', { price: '90000' }, { price: '90010' }));
  feed.tick();

  // 同一配对同时写 Binance 与 Arcus 互不覆盖，prune 同时清理。
  store.saveSourceRefs('binance', [{ pair: KO_PAIR, leg: 'binance:KOUSDT' }], T0 + 100);
  const reader = openTickReader(file);
  closing(() => reader.close());
  assert.equal(reader.refOf(PEPE_PLAIN, 'arcus'), 'arcus:KPEPE-USD');
  assert.equal(reader.refOf(PEPE_1000, 'arcus'), 'arcus:KPEPE-USD');
  assert.equal(reader.refOf(BONK_HL, 'arcus'), 'arcus:KBONK-USD');
  assert.equal(reader.refOf(KO_PAIR, 'arcus'), 'arcus:KO-USD');
  assert.equal(reader.refOf(KO_PAIR, 'binance'), 'binance:KOUSDT');
  assert.equal(reader.refOf(STOCK_T, 'arcus'), 'arcus:T-USD');
  assert.equal(reader.refOf(TOKEN_T, 'arcus'), null);
  assert.equal(reader.refOf('var:T|entropy:T', 'arcus'), null);
  assert.equal(reader.refOf(LATE_BTC, 'arcus'), 'arcus:BTC-USD');

  store.prune(T0 + 50);
  assert.equal(reader.refOf(KO_PAIR, 'arcus'), null);
  assert.equal(reader.refOf(KO_PAIR, 'binance'), 'binance:KOUSDT');

  // 旧库没有 pair_ref_sources 时返回 null 不抛错。
  const oldFile = path.join(dir, 'old.sqlite');
  const old = new DatabaseSync(oldFile);
  old.exec('CREATE TABLE legs (id INTEGER PRIMARY KEY, key TEXT NOT NULL UNIQUE); CREATE TABLE ticks (leg INTEGER NOT NULL, k INTEGER NOT NULL, bid REAL, ask REAL, PRIMARY KEY (leg, k)) WITHOUT ROWID; CREATE TABLE signals (id INTEGER PRIMARY KEY, t INTEGER NOT NULL, pair TEXT NOT NULL, direction TEXT NOT NULL, outcome TEXT NOT NULL, reason TEXT, deviation REAL, baseline REAL, entry_bps REAL, a_bid REAL, a_ask REAL, b_bid REAL, b_ask REAL); CREATE TABLE pair_refs (pair TEXT PRIMARY KEY, leg TEXT NOT NULL, at INTEGER NOT NULL) WITHOUT ROWID;');
  old.close();
  const oldReader = openTickReader(oldFile);
  closing(() => oldReader.close());
  assert.equal(oldReader.refOf(NVDA, 'arcus'), null);
});

test('工作线程：仅录 Arcus 参考腿时启动真实工作线程、回报 arcus 状态并支持退避恢复', async t => {
  const { dir } = tempDir(t), file = path.join(dir, 'ticks.sqlite');
  const saved = { use: process.env.NODE_USE_ENV_PROXY, proxy: process.env.HTTPS_PROXY };
  process.env.NODE_USE_ENV_PROXY = '1'; process.env.HTTPS_PROXY = 'http://127.0.0.1:9';
  const seen: (ArcusTickStats | null)[] = [];
  const sink = workerTickSink(file, { ack: () => {}, lost: () => {}, log: () => {}, arcus: stats => { seen.push(stats); } });
  try {
    sink.arcusRefs!([]);
    assert.equal(existsSync(file), false);
    sink.arcusRefs!([{ pair: NVDA, bases: [{ symbol: 'ZZZNOPE', mark: 1 }] }]);
    for (let waited = 0; !seen.some(stats => stats?.pairs === 1) && waited < 20_000; waited += 50) await new Promise(resolve => setTimeout(resolve, 50));
    assert.ok(seen.some(stats => stats?.pairs === 1 && stats.matched === 0 && Number.isFinite(stats.reportedAt)));
  } finally {
    await sink.close();
    for (const [key, value] of [['NODE_USE_ENV_PROXY', saved.use], ['HTTPS_PROXY', saved.proxy]] as const) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
  assert.equal(seen.at(-1), null);

  let now = T0;
  const workers: EventEmitter[] = [];
  const received: TickWorkerRequest[][] = [];
  const recorder = createTickRecorder({
    sink: handlers => workerTickSink('unused', handlers, () => now, undefined, () => {
      const messages: TickWorkerRequest[] = [];
      const worker = Object.assign(new EventEmitter(), {
        postMessage(msg: TickWorkerRequest) {
          messages.push(msg);
          if (msg.type === 'close') queueMicrotask(() => worker.emit('exit', 0));
        },
      });
      workers.push(worker); received.push(messages);
      return worker as unknown as Worker;
    }),
  });
  t.after(() => recorder.close(now));
  const pairs = [{ pair: LIVE_BTC, bases: [{ symbol: 'BTC', mark: 100 }] }];
  recorder.setArcusRefPairs(pairs);
  assert.deepEqual(received, [[{ type: 'arcusRefs', pairs }]]);
  workers[0]!.emit('exit', 1);
  now += TICK_RESPAWN_MS - 1; recorder.flush(now);
  assert.equal(workers.length, 1);
  recorder.flush(++now); recorder.flush(++now);
  assert.deepEqual(received, [[{ type: 'arcusRefs', pairs }], [{ type: 'arcusRefs', pairs }]]);
  workers[1]!.emit('exit', 1);
  recorder.setArcusRefPairs([]);
  now += TICK_RESPAWN_MS; recorder.flush(now);
  assert.equal(workers.length, 2);
});

test('引擎：同时录制 Binance 与 Arcus 参考腿，leg=arcus 读取、404 arcus_unmapped 与分场所独立开关', async t => {
  const { dir, closing } = tempDir(t), tickFile = path.join(dir, 'ticks.sqlite');
  const store = openVarLighterStore(path.join(dir, 'varlighter.sqlite'));
  store.setState(SETTINGS_KEY, { revision: 3, global: { ...DEFAULT_GLOBAL }, symbols: { 'var:BTC|rh:BTC': { ...DEFAULT_SYMBOL, enabled: true } }, confirmed: [], combos: ['var|rh'], pairs: [] }, T0);
  const state = { clock: T0, arcusSockets: [] as FakeSocket[], binanceSockets: [] as FakeSocket[], rhSockets: [] as FakeSocket[] };
  const engine = createVarLighterEngine({
    store, tickStoreFile: tickFile, tickBinance: true, tickArcus: true, now: () => state.clock,
    fetchImpl: async (url: string) => {
      if (url === BINANCE_FAPI_EXCHANGE_INFO) return Response.json({ symbols: [{ symbol: 'BTCUSDT', status: 'TRADING', contractType: 'PERPETUAL', quoteAsset: 'USDT', marginAsset: 'USDT', baseAsset: 'BTC' }] });
      if (url === ARCUS_MARKETS_URL) return Response.json({ markets: [arcusMarket('BTC')] });
      if (url === VARIATIONAL_STATS) {
        return Response.json({ listings: [{ ticker: 'BTC', name: 'Bitcoin', mark_price: '100', funding_rate: '0.01', funding_interval_s: 3600,
          quotes: { updated_at: new Date(state.clock - 1_000).toISOString(), base: { bid: '99.98', ask: '100.02' } } }] });
      }
      return Response.json({ code: 200, order_book_details: [{ symbol: 'BTC', market_id: 1, market_type: 'perp', status: 'active', size_decimals: 4, price_decimals: 2, min_base_amount: '0.001', min_quote_amount: '10', taker_fee: '0', maker_fee: '0', mark_price: '100' }] });
    },
    connect: url => {
      const socket = new FakeSocket(url);
      if (url.includes('arcus')) state.arcusSockets.push(socket);
      else if (url.includes('binance')) state.binanceSockets.push(socket);
      else state.rhSockets.push(socket);
      return socket;
    },
  });
  let closed = false;
  closing(() => { if (!closed) engine.close(); });
  assert.throws(() => engine.views.ticks('var:BTC|rh:BTC', 'arcus', null, null), (error: { status?: number; code?: string }) => error.status === 404 && error.code === 'arcus_unmapped');

  engine.startStreams();
  for (const s of state.rhSockets) s.open();
  await engine.refreshCatalog(new AbortController().signal, 'rh');
  await engine.pollVar(new AbortController().signal);
  await settle();
  assert.equal(state.arcusSockets.length, 1);
  assert.equal(state.binanceSockets.length, 1);
  state.arcusSockets[0]!.open();
  state.binanceSockets[0]!.open();
  state.clock = T0 + 1_000;
  state.arcusSockets[0]!.push(bbo('subscribed', 'BTC-USD', { price: '100.01' }, { price: '100.02' }));
  state.binanceSockets[0]!.push({ e: 'bookTicker', u: 1, s: 'BTCUSDT', b: '100.03', B: '1', a: '100.04', A: '1', T: 1, E: 1 });
  state.clock = T0 + 2_000;
  state.arcusSockets[0]!.push(bbo('channel_data', 'BTC-USD', { price: '100.05' }, { price: '100.06' }));
  // 通过 flush() 的 retryRefs 驱动参考腿落库。
  await engine.views.recording({ venues: { arcus: false } });
  assert.equal(state.arcusSockets[0]!.readyState, 3, '关闭 Arcus 开关后断开 Arcus WS');
  assert.equal(state.binanceSockets[0]!.readyState, 1, 'Binance 不受影响');

  await engine.views.recording({ venues: { arcus: true } });
  await settle();
  assert.equal(state.arcusSockets.length, 2, '重开 Arcus 开关后重连');
  state.arcusSockets[1]!.open();
  state.clock = T0 + 3_000;
  state.arcusSockets[1]!.push(bbo('subscribed', 'BTC-USD', { price: '100.07' }, { price: '100.08' }));

  const recordSettings = store.state<{ enabled: boolean; venues: Record<string, boolean> }>(RECORD_SETTINGS_KEY);
  assert.equal(recordSettings?.venues.arcus, true);
  engine.close(); closed = true;
  await settle();

  const reader = openTickReader(tickFile);
  closing(() => reader.close());
  assert.equal(reader.refOf('var:BTC|rh:BTC', 'arcus'), 'arcus:BTC-USD');
  assert.equal(reader.refOf('var:BTC|rh:BTC', 'binance'), 'binance:BTCUSDT');
  assert.deepEqual(
    reader.ticksAfter('arcus:BTC-USD', 0, 10).map(row => [row.bid, row.ask]),
    [[null, null], [100.01, 100.02], [100.05, 100.06], [null, null], [100.07, 100.08]],
  );
  assert.throws(() => engine.views.ticks('var:BTC|rh:BTC', 'c', null, null), /leg 须为 a、b、binance 或 arcus/);
});
