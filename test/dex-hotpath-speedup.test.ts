// DEX 热路径加速专项验证（docs/dexspread.md）：
// 1. 真实 I/O 计数：!busy + agent-proof 60s 缓存命中 + 文件库 + todayNetCache + live-keys 快照下，
//    onTop -> 发包瞬间 liveNetSince=0、lstat=1、sha256=0、发包前仅 saveLiveIntent 1 次，
//    发包后样本与实盘开仓信号事件完整落库。
// 2. 故障隔离与安全红线：postSend 抛错不阻断结清且不误推进 lastLiveAt/latest；saveLiveIntent 失败/拒单回滚且最多执行 1 次；
//    删 live-keys.json 立即吊销且跨 await 重查；agent-proof deny 防回写（L209）；异步回退与 busy 排队 100% 复核（L091/L100）；
//    deleteLive 存在行推进 liveClosedVersion()、跨 UTC 日与跨连接 PRAGMA data_version 刷新 todayNetUsd。
// 3. warm-worker.ts：文件库 + loop() 真实 Worker 零主线程扫描且结果与同步一致、L089 代次校验、异常隔离、close() 回收、!looping/:memory: 同步兼容。
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { addressOf } from '../src/aster/eip712.ts';
import { createAgentProofCache } from '../src/varlighter/agent-proof.ts';
import { ARB_CONFIG_KEY, DEFAULT_ARB_CONFIG } from '../src/varlighter/arb-adaptive.ts';
import { SETTINGS_KEY, createVarLighterEngine } from '../src/varlighter/engine.ts';
import type { SocketLike } from '../src/varlighter/feeds.ts';
import { LIVE_EXEC_BRAKES_KEY, LIVE_EXEC_KEY, LIVE_SETTINGS_KEY, createLiveTrader, type LivePosition } from '../src/varlighter/live.ts';
import { EntropyExecStream } from '../src/varlighter/entropy-exec.ts';
import { LighterPrivateStream } from '../src/varlighter/lighter-private.ts';
import { createLiveKeysStore, accountHashOf, type LiveKeys } from '../src/varlighter/livekeys.ts';
import { pairKey, type LegInfo, type PairInfo, type Sample, type VenueId } from '../src/varlighter/model.ts';
import { BaselineTracker, LIVE_BASELINE_GAP_MS } from '../src/varlighter/stats.ts';
import { openVarLighterStore } from '../src/varlighter/store.ts';
import { DEFAULT_GLOBAL, DEFAULT_SYMBOL } from '../src/varlighter/strategy.ts';
import { startCommittedOrders } from '../src/varlighter/live-send.ts';
import { createEntropyTrader } from '../src/varlighter/orders.ts';
import { createWarmRunner, runWarmTrackerJob, type WarmWorkerLike } from '../src/varlighter/warm-worker.ts';

const T0 = Date.parse('2026-11-23T15:00:00Z'); // 周一纽约 10:00（盘中）
const DAY = 86_400_000;
const PAIR = 'lighter:BTC|entropy:BTC';
const GOLD_PAIR = 'rh:XAU|lighter:PAXG';
const LIGHTER_KEY = 'ab'.repeat(40);
const RH_KEY = 'cd'.repeat(40);
const ENTROPY_PRIV = '0x' + '11'.repeat(32);
const ENTROPY_AGENT = addressOf(ENTROPY_PRIV);
const ENTROPY_ADDR = '0x00000000000000000000000000000000000000ab';
const ALL_KEYS: LiveKeys = {
  lighter: { accountIndex: 12, apiKeyIndex: 5, privateKey: LIGHTER_KEY },
  rh: { accountIndex: 11, apiKeyIndex: 6, privateKey: RH_KEY },
  entropy: { address: ENTROPY_ADDR, privateKey: ENTROPY_PRIV },
};
const LEGACY_BRAKES = {
  hedgeQuietMs: 0,
  openQuoteMaxAgeMs: 0,
  openSignalMaxLagMs: 0,
  volatilityPauseBps: 0,
  missPauseCount: 0,
  momentumBlockBps: 0,
} as const;
const LEGACY_EXEC = { firstLeg: 'a', hedgeWaitSec: 0, revertMinNetBps: -100 } as const;
const LIGHTER_BTC = {
  symbol: 'BTC',
  market_id: 1,
  market_type: 'perp',
  status: 'active',
  size_decimals: 4,
  price_decimals: 2,
  min_base_amount: '0.001',
  min_quote_amount: '10',
  taker_fee: '0',
  maker_fee: '0',
  mark_price: '100',
};
const LIGHTER_ETH = { ...LIGHTER_BTC, symbol: 'ETH', market_id: 2 };
const venueOf = (url: string) => (url.includes('hyperliquid') ? 'entropy' : url.includes('mainnet') ? 'lighter' : 'rh');

function tempDir(t: test.TestContext) {
  const dir = mkdtempSync(path.join(tmpdir(), 'tp-dex-speedup-'));
  const closers: Array<() => void> = [];
  t.after(() => {
    for (const close of closers.reverse()) {
      try { close(); } catch { /* 已经关闭 */ }
    }
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, closing: (close: () => void) => { closers.push(close); } };
}

function sample(symbol: string, t: number, aMid: number, bMid = 100, extra: Partial<Sample> = {}): Sample {
  return {
    symbol, t, receivedAt: t + 1_000, regime: 'all', ratio: 1, captureKind: 'decision', decisionAt: t + 1_000,
    aRxAt: null, bRxAt: t + 1_000, aTkQty: null, bTkQty: null, aTkReceivedAt: null, bTkReceivedAt: null,
    aAt: t, aMark: aMid, aIndex: null, aFunding: 0,
    aBid0: aMid - 0.01, aAsk0: aMid + 0.01, aBid1k: aMid - 0.02, aAsk1k: aMid + 0.02, aBid100k: null, aAsk100k: null,
    aBidRx: null, aAskRx: null, aBidTk: null, aAskTk: null, aTkAt: null,
    bAt: t - 500, bMark: bMid, bIndex: bMid, bFunding: 0,
    bBid0: bMid - 0.01, bAsk0: bMid + 0.01, bBid1k: bMid - 0.02, bAsk1k: bMid + 0.02, bBid100k: null, bAsk100k: null,
    bBidRx: bMid - 0.01, bAskRx: bMid + 0.01, bBidTk: null, bAskTk: null, bTkAt: null, ...extra,
  };
}

class FakeSocket implements SocketLike {
  readyState = 0;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  send() {}
  close() { this.readyState = 3; }
  open() { this.readyState = 1; this.onopen?.({}); }
  push(message: unknown) { this.onmessage?.({ data: JSON.stringify(message) }); }
}

const lighterStats = (mid: number, type = 'update') => ({
  type: `${type}/market_stats`,
  channel: 'market_stats:all',
  market_stats: {
    1: { market_id: 1, best_bid_price: String(mid - 0.01), best_ask_price: String(mid + 0.01), mark_price: String(mid) },
  },
});
const lighterBook = (mid: number, id = 1) => ({
  type: 'subscribed/order_book',
  channel: `order_book:${id}`,
  order_book: { code: 0, bids: [{ price: String(mid - 0.01), size: '1000' }], asks: [{ price: String(mid + 0.01), size: '1000' }] },
});
const hlBbo = (coin: string, mid: number, time: number) => ({
  channel: 'bbo',
  data: { coin, time, bbo: [{ px: String(mid - 0.01), sz: '1000' }, { px: String(mid + 0.01), sz: '1000' }] },
});
const hlCtx = (coin: string, mid: number) => ({
  channel: 'activeAssetCtx',
  data: { coin, ctx: { markPx: String(mid), oraclePx: String(mid), funding: '0' } },
});
const hlBook = (coin: string, mid: number, time: number) => ({
  channel: 'l2Book',
  data: {
    coin,
    time,
    levels: [
      [{ px: String(mid - 0.01), sz: '1000', n: 1 }],
      [{ px: String(mid + 0.01), sz: '1000', n: 1 }],
    ],
  },
});

const settle = (ms = 30) => new Promise(resolve => setTimeout(resolve, ms));
async function waitUntil(pred: () => boolean, timeoutMs = 5_000, stepMs = 15): Promise<void> {
  for (let waited = 0; !pred() && waited < timeoutMs; waited += stepMs) {
    await new Promise(resolve => setTimeout(resolve, stepMs));
  }
}

function spyCreateHash(t: test.TestContext): { count: () => number; reset: () => void } {
  const cjsCrypto = createRequire(import.meta.url)('node:crypto') as typeof import('node:crypto');
  const orig = cjsCrypto.createHash;
  let calls = 0;
  cjsCrypto.createHash = ((...args: Parameters<typeof orig>) => {
    calls++;
    return orig.apply(cjsCrypto, args);
  }) as typeof orig;
  syncBuiltinESMExports();
  t.after(() => {
    cjsCrypto.createHash = orig;
    syncBuiltinESMExports();
  });
  return { count: () => calls, reset: () => { calls = 0; } };
}

function entropyLighterFixture(t: test.TestContext, options: {
  onPlace?: (venue: string, order: { side: string; qty: number; limit: number; beforeSend?: () => void; onDispatched?: () => void }) => Promise<{ kind: 'done'; filledQty: number; avgPrice: number; note: string }>;
  onLstat?: () => void;
  clock?: number;
} = {}) {
  const { dir, closing } = tempDir(t);
  const file = path.join(dir, 'varlighter.sqlite');
  const store = openVarLighterStore(file);
  closing(() => store.close());
  const fsSync = createRequire(import.meta.url)('node:fs') as typeof import('node:fs');
  const keys = createLiveKeysStore(dir, {
    lstat: ((filePath: Parameters<typeof fsSync.lstatSync>[0]) => {
      options.onLstat?.();
      return fsSync.lstatSync(filePath);
    }) as typeof fsSync.lstatSync,
  });
  keys.set('lighter', ALL_KEYS.lighter!);
  keys.set('entropy', ALL_KEYS.entropy!);
  const at = options.clock ?? T0;
  store.setState(SETTINGS_KEY, {
    revision: 3,
    global: { ...DEFAULT_GLOBAL, minSamples: 10, minNetBps: 0, slippageBps: 0, entropyFeeBps: 0 },
    symbols: { [PAIR]: { ...DEFAULT_SYMBOL, enabled: true, notionalUsd: 1000, entryBps: 15, exitBps: 5, cooldownMinutes: 0 } },
    confirmed: [PAIR],
    combos: ['lighter|entropy'],
    pairs: [],
  }, at);
  store.addSamples(Array.from({ length: 12 }, (_, i) => sample(PAIR, at - (12 - i) * 60_000, 100)));
  store.setState(LIVE_SETTINGS_KEY, { on: true, pairs: [PAIR], limits: { perTradeUsd: 100, maxOpen: 1, dailyLossUsd: 20, slippageBps: 30 } }, at);
  store.setState(LIVE_EXEC_KEY, LEGACY_EXEC, at);
  store.setState(LIVE_EXEC_BRAKES_KEY, LEGACY_BRAKES, at);

  const state = { clock: at, placed: [] as string[], logs: [] as string[], agentCalls: 0 };
  const sockets = new Map<string, FakeSocket>();
  const fetchImpl = async (url: string, init?: RequestInit) => {
    if (url.includes('/account?')) {
      return Response.json({
        code: 200,
        accounts: [{ account_index: Number(new URL(url).searchParams.get('value')), collateral: '1000', available_balance: '1000', total_asset_value: '1000', positions: [] }],
      });
    }
    if (url.includes('orderBookDetails')) {
      return Response.json({ code: 200, order_book_details: [LIGHTER_BTC] });
    }
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
    if (body.type === 'metaAndAssetCtxs') {
      return Response.json([
        { universe: [{ name: 'io:BTC', szDecimals: 4, maxLeverage: 20, marginTableId: 1 }], collateralToken: 0 },
        [{ markPx: '100', oraclePx: '100', funding: '0', openInterest: '1000', dayNtlVlm: '100000', midPx: '100' }],
      ]);
    }
    if (body.type === 'clearinghouseState') {
      return Response.json({ marginSummary: { accountValue: '1000', totalMarginUsed: '0' }, withdrawable: '1000', assetPositions: [] });
    }
    if (body.type === 'userAbstraction') return Response.json('disabled');
    if (body.type === 'spotClearinghouseState') return Response.json({ balances: [] });
    if (body.type === 'userRole') {
      state.agentCalls++;
      return Response.json({ role: 'agent', data: { user: ENTROPY_ADDR } });
    }
    if (body.type === 'extraAgents') {
      state.agentCalls++;
      return Response.json([{ address: ENTROPY_AGENT, name: 'hotpath', validUntil: at + 3_600_000 }]);
    }
    throw new Error(`unexpected fetch: ${url} ${String(body.type ?? '')}`);
  };
  const trader = (venue: string) => ({
    async place(order: { side: string; qty: number; limit: number; beforeSend?: () => void; onDispatched?: () => void }) {
      if (options.onPlace) {
        const res = await options.onPlace(venue, order);
        state.placed.push(`${venue} ${order.side}`);
        return res;
      }
      order.beforeSend?.();
      state.placed.push(`${venue} ${order.side}`);
      order.onDispatched?.();
      return { kind: 'done' as const, filledQty: order.qty, avgPrice: order.limit, note: '替身' };
    },
    async resolve() { return { kind: 'absent' as const, reason: '替身' }; },
  });
  const engine = createVarLighterEngine({
    store,
    now: () => state.clock,
    log: line => { state.logs.push(line); },
    fetchImpl: fetchImpl as typeof fetch,
    connect: url => {
      const socket = new FakeSocket();
      sockets.set(venueOf(url), socket);
      return socket;
    },
    liveKeys: keys,
    signerProblem: () => null,
    traders: venue => trader(venue) as never,
  });
  closing(() => engine.close());

  async function startWarm() {
    engine.startStreams();
    for (const socket of sockets.values()) socket.open();
    for (const venue of ['lighter', 'entropy'] as const) await engine.refreshCatalog(AbortSignal.timeout(2_000), venue);
    await engine.refreshAccounts(() => AbortSignal.timeout(2_000));
    sockets.get('lighter')!.push(lighterStats(100, 'subscribed'));
    sockets.get('lighter')!.push(lighterBook(100));
    sockets.get('entropy')!.push(hlCtx('io:BTC', 100));
    sockets.get('entropy')!.push(hlBbo('io:BTC', 100, state.clock));
    sockets.get('entropy')!.push(hlBook('io:BTC', 100, state.clock));
    // 触发一次设置刷新或只读视图，预热 agent-proof 60s 缓存、todayNetCache 与 live-keys Mark 缓存。
    engine.views.liveSettings({ on: true, pairs: [PAIR] });
    await waitUntil(() => state.agentCalls >= 2, 2_000, 10);
    await settle(15);
    engine.views.live();
  }
  return { dir, file, store, keys, engine, sockets, state, startWarm };
}

function leg(venue: VenueId, symbol: string, id: number): LegInfo {
  return {
    venue,
    symbol,
    market: {
      venue, symbol, name: symbol, id,
      ...(venue === 'entropy' ? { coin: `io:${symbol}` } : {}),
      mark: 100, index: null, fundingHourly: 0,
      sizeDecimals: 2, priceDecimals: 2, minBase: 0.01, minQuote: 10, takerFeeBps: 0,
    },
  };
}
const pairOf = (a: LegInfo, b: LegInfo): PairInfo => ({
  key: pairKey(a, b, 1), a, b, ratio: 1, symbol: a.symbol, name: a.symbol, kind: 'equity', identity: 'verified', gapBps: 0, custom: false, note: '',
});
const LIGHTER_ENTROPY_PAIR = pairOf(leg('lighter', 'BTC', 1), leg('entropy', 'BTC', 3));
const RH_LIGHTER_PAIR = pairOf(leg('rh', 'XAU', 11), leg('lighter', 'PAXG', 12));

function closedPos(id: string, symbol: string, closedAt: number, netUsd: number): LivePosition {
  const legState = (venue: 'rh' | 'lighter', sym: string, side: 'buy' | 'sell') => ({
    venue, symbol: sym, side, qty: 1, entryQuote: 100, exitQty: 1, exitQuote: 100, feesUsd: 0, estimated: false,
  });
  return {
    id, paperId: id, symbol, direction: 'a_rich', ratio: 1, state: 'closed', step: 'settle',
    openedAt: closedAt - 10_000, updatedAt: closedAt, closedAt,
    a: legState('rh', 'BTC', 'sell'), b: legState('lighter', 'BTC', 'buy'),
    plan: { qty: 1, limit: 100 }, pending: null, tries: 0, retryAt: 0, closeReason: 'revert', singleLeg: false, netUsd, note: '',
  };
}

test('热路径量化 I/O：!busy + agent-proof 60s 命中 + 文件库 + todayNetCache + live-keys 快照下零冗余 I/O 且样本/事件严格在发包后落库', async t => {
  const hashSpy = spyCreateHash(t);
  let lstatCalls = 0;
  let lstatAtPlace = -1;
  let hashAtPlace = -1;
  let inIntent = false;
  let placeSeen = false;
  const writesBeforePlace: string[] = [];
  const timeline: string[] = [];

  const h = entropyLighterFixture(t, {
    onLstat: () => { lstatCalls++; },
    onPlace: async (venue, order) => {
      order.beforeSend?.();
      timeline.push(`beforeSend:${venue}`);
      if (!placeSeen) {
        lstatAtPlace = lstatCalls;
        hashAtPlace = hashSpy.count();
      }
      placeSeen = true;
      timeline.push(`place:${venue}`);
      order.onDispatched?.();
      return { kind: 'done', filledQty: order.qty, avgPrice: order.limit, note: '替身' };
    },
  });
  await h.startWarm();

  // 预热基线，排除冷启动 baselineScan / createHash / agent-proof 对热路径计数的干扰。
  h.engine.views.state();
  const origNet = h.store.liveNetSince;
  const origIntent = h.store.saveLiveIntent;
  const origSaveLive = h.store.saveLive;
  const origSaveState = h.store.saveLiveState;
  const origSetState = h.store.setState;
  const origAddNew = h.store.addNewSamples;
  const origAdd = h.store.addSamples;
  const origEvent = h.store.event;

  const netSpy = t.mock.method(h.store, 'liveNetSince', (since: number) => origNet(since));
  t.mock.method(h.store, 'saveLiveIntent', (rk: string, rv: unknown, pos: LivePosition, at: number) => {
    if (!placeSeen) writesBeforePlace.push('saveLiveIntent');
    timeline.push('saveLiveIntent');
    inIntent = true;
    try { return origIntent(rk, rv, pos, at); } finally { inIntent = false; }
  });
  t.mock.method(h.store, 'saveLive', (pos: LivePosition) => {
    if (!inIntent && !placeSeen) writesBeforePlace.push('saveLive');
    return origSaveLive(pos);
  });
  t.mock.method(h.store, 'saveLiveState', (k: string, v: unknown, at: number) => {
    if (!placeSeen) writesBeforePlace.push('saveLiveState');
    return origSaveState(k, v, at);
  });
  t.mock.method(h.store, 'setState', (k: string, v: unknown, at: number) => {
    if (!placeSeen) writesBeforePlace.push('setState');
    return origSetState(k, v, at);
  });
  t.mock.method(h.store, 'addNewSamples', (rows: readonly Sample[]) => {
    if (!placeSeen) writesBeforePlace.push('addNewSamples');
    timeline.push('addNewSamples');
    return origAddNew(rows);
  });
  t.mock.method(h.store, 'addSamples', (rows: readonly Sample[]) => {
    if (!placeSeen) writesBeforePlace.push('addSamples');
    return origAdd(rows);
  });
  t.mock.method(h.store, 'event', (at: number, kind: string, symbol: string | null, text: string) => {
    if (!placeSeen && text.includes('实盘开仓信号')) writesBeforePlace.push('event:signal');
    if (text.includes('实盘开仓信号')) timeline.push('event:signal');
    return origEvent(at, kind, symbol, text);
  });

  // 重置热路径计数（确认已热读过 live-keys.json 与 todayNetCache）。
  assert.equal(h.keys.accountHash?.('lighter')?.length, 16);
  const agentCallsBefore = h.state.agentCalls;
  lstatCalls = 0;
  hashSpy.reset();

  h.state.clock = T0 + 1_000;
  const startedNs = process.hrtime.bigint();
  h.sockets.get('lighter')!.push(lighterBook(101));
  const syncMs = Number(process.hrtime.bigint() - startedNs) / 1e6;

  assert.equal(placeSeen, true, '同步直通路径须在 onTop 调用栈内立刻发出首腿');
  assert.equal(netSpy.mock.callCount(), 0, 'todayNetCache 命中时 liveNetSince 须为 0 次');
  // 注：evaluatePushPair 之后 onDepth 会继续调 makerEngine.onVenueDepth -> feeSnapshot（不在本热路径快照内），因此精确断言发包瞬间计数。
  assert.equal(lstatAtPlace, 1, 'engine + live 嵌套 withSyncSnapshot 下 onTop→发包瞬间 live-keys.json lstatSync 须恰为 1 次');
  assert.equal(hashAtPlace, 0, 'accountHash Mark 命中后 onTop→发包瞬间 createHash SHA256 须为 0 次');
  assert.equal(h.state.agentCalls, agentCallsBefore, 'agent-proof 60s 缓存命中时不应发起授权 HTTP');
  assert.deepEqual(writesBeforePlace, ['saveLiveIntent'], '发包前 SQLite 写操作仅允许 saveLiveIntent 1 次');
  const placeIdx = timeline.indexOf('place:lighter');
  const beforeSendIdx = timeline.indexOf('beforeSend:lighter');
  const sampleIdx = timeline.indexOf('addNewSamples');
  const eventIdx = timeline.indexOf('event:signal');
  assert.ok(timeline.indexOf('saveLiveIntent') < beforeSendIdx && beforeSendIdx < placeIdx, `saveLiveIntent < beforeSend < place：${timeline.join(' -> ')}`);
  assert.ok(sampleIdx > placeIdx, `addNewSamples 须严格晚于发包：${timeline.join(' -> ')}`);
  assert.ok(eventIdx > placeIdx, `开仓信号事件须严格晚于发包：${timeline.join(' -> ')}`);
  assert.equal(h.store.latest(PAIR)?.t, T0 + 1_000, 'onTop 返回后样本已完整落库');
  assert.ok(h.store.events(20).some(row => row.message.includes('实盘开仓信号')), 'onTop 返回后实盘开仓信号事件已落库');

  await h.engine.live()!.idle();
  assert.deepEqual(h.state.placed, ['lighter sell', 'entropy buy']);
  console.log(`[dex-hotpath] onTop->place liveNetSince=${netSpy.mock.callCount()} lstatAtPlace=${lstatAtPlace} sha256AtPlace=${hashAtPlace} lstatAfterOnDepth=${lstatCalls} sha256AfterOnDepth=${hashSpy.count()} writesBeforePlace=${writesBeforePlace.length} syncMs=${syncMs.toFixed(2)}ms`);
});

test('postSend 故障隔离：addNewSamples 与 store.event 抛错不阻塞已发订单结清，且不误推进 lastLiveAt/latest', async t => {
  const h = entropyLighterFixture(t);
  await h.startWarm();
  const origAddNew = h.store.addNewSamples;
  const origEvent = h.store.event;
  let failSamples = true;
  let sampleAttempts = 0;
  let eventThrowCount = 0;
  t.mock.method(h.store, 'addNewSamples', (rows: readonly Sample[]) => {
    sampleAttempts++;
    if (failSamples) throw new Error('模拟样本写库磁盘失败');
    return origAddNew(rows);
  });
  t.mock.method(h.store, 'event', (at: number, kind: string, symbol: string | null, text: string) => {
    if (text.includes('实盘开仓信号')) {
      eventThrowCount++;
      throw new Error('模拟事件写库失败');
    }
    return origEvent(at, kind, symbol, text);
  });

  h.state.clock = T0 + 1_000;
  h.sockets.get('lighter')!.push(lighterBook(101));
  await h.engine.live()!.idle();

  assert.equal(sampleAttempts, 1, 'postSend 样本写库被尝试且仅 1 次');
  assert.equal(eventThrowCount, 1, 'postSend 开仓信号事件写库抛错被触发且隔离');
  assert.deepEqual(h.state.placed, ['lighter sell', 'entropy buy'], '已发订单正常完成双腿追踪');
  assert.equal(h.store.liveActive()[0]?.state, 'open', 'postSend 异常不得阻断订单结清至 open');
  assert.equal(h.store.latest(PAIR)?.t, T0 - 60_000, 'addNewSamples 抛错不得误推进 latest');

  // 恢复样本写库，在同一毫秒 T0 + 1_000 采样：证明 lastLiveAt 游标未被误推进（否则 sampleLive 会跳过该时刻）。
  failSamples = false;
  h.state.clock = T0 + 1_000;
  assert.equal(h.engine.sampleLive().written, 1, 'lastLiveAt 未误推进，恢复后同一时刻仍可补写');
  assert.equal(h.store.latest(PAIR)?.t, T0 + 1_000);
});

test('发包前失败与拒单：saveLiveIntent 失败（NotSentError）绝不发包、回滚草稿、postSend 最多 1 次、重启不重发', async t => {
  const h = entropyLighterFixture(t);
  await h.startWarm();
  const origAddNew = h.store.addNewSamples;
  const sampleSpy = t.mock.method(h.store, 'addNewSamples', (rows: readonly Sample[]) => origAddNew(rows));
  t.mock.method(h.store, 'saveLiveIntent', () => { throw new Error('SQLITE_FULL'); });

  h.state.clock = T0 + 1_000;
  h.sockets.get('lighter')!.push(lighterBook(101));
  await h.engine.live()!.idle();

  assert.deepEqual(h.state.placed, [], 'saveLiveIntent 失败绝不发包');
  assert.equal(sampleSpy.mock.callCount(), 1, '退出 commit 前兜底补写最多执行 1 次');
  const saved = h.store.liveActive();
  assert.ok(saved.every(pos => pos.pending === null && !pos.pendingB), '草稿不得残留 pending 委托');

  // 模拟进程重启：重新挂载同一文件库且不给信号，确认崩溃恢复不会盲目重发。
  let restartedPlaced = 0;
  const restartedStore = openVarLighterStore(h.file);
  try {
    const restarted = createLiveTrader({
      store: restartedStore,
      keys: h.keys,
      now: () => T0 + 60_000,
      log: () => {},
      signalFor: () => AbortSignal.timeout(1_000),
      trader: () => ({
        async place() { restartedPlaced++; return { kind: 'done' as const, filledQty: 0, avgPrice: 0, note: '' }; },
        async resolve() { return { kind: 'absent' as const, reason: '无挂单' }; },
      }),
      venueProblem: () => null,
      pairOf: key => (key === PAIR ? LIGHTER_ENTROPY_PAIR : undefined),
      quote: () => null,
      takerFeeBps: () => 0,
      account: () => null,
      readAccount: async () => ({ collateral: 1000, available: 1000, positions: [] }),
    });
    await restarted.idle();
    assert.equal(restartedPlaced, 0, '重启恢复绝不重发失败意图');
  } finally {
    restartedStore.close();
  }

  // 子场景：显式 prepare() → live.update() → commit(postSend) 零魔法数校验撤销配置拒单与单次兜底。
  {
    const { dir: d2, closing: c2 } = tempDir(t);
    const s2 = openVarLighterStore(path.join(d2, 'commit-reject.sqlite'));
    c2(() => s2.close());
    const k2 = createLiveKeysStore(d2);
    k2.set('lighter', ALL_KEYS.lighter!);
    k2.set('entropy', ALL_KEYS.entropy!);
    s2.setState(LIVE_SETTINGS_KEY, { on: true, pairs: [PAIR], limits: { perTradeUsd: 100, maxOpen: 1, dailyLossUsd: 20, slippageBps: 30 } }, T0);
    s2.setState(LIVE_EXEC_KEY, LEGACY_EXEC, T0);
    s2.setState(LIVE_EXEC_BRAKES_KEY, LEGACY_BRAKES, T0);
    let placed2 = 0, postSendCalls2 = 0;
    const live2 = createLiveTrader({
      store: s2, keys: k2, now: () => T0, log: () => {}, signalFor: () => AbortSignal.timeout(1_000),
      trader: () => ({ async place() { placed2++; return { kind: 'done' as const, filledQty: 0, avgPrice: null, note: '未发出', notSent: true as const }; }, async resolve() { return { kind: 'absent' as const, reason: '' }; } }),
      venueProblem: () => null, verifyEntropySync: () => () => {}, verifyEntropy: async () => () => {},
      pairOf: key => (key === PAIR ? LIGHTER_ENTROPY_PAIR : undefined),
      quote: info => ({ bid: (info.venue === 'lighter' ? 101 : 100) - 0.01, ask: (info.venue === 'lighter' ? 101 : 100) + 0.01, at: T0, changedAt: T0 }),
      takerFeeBps: () => 0, account: () => ({ at: T0, snapshot: { collateral: 1000, available: 1000, positions: [] } }),
      readAccount: async () => ({ collateral: 1000, available: 1000, positions: [] }),
    });
    const commitFn = live2.prepare(LIGHTER_ENTROPY_PAIR, {
      direction: 'a_rich', notionalUsd: 100, signalAt: T0,
      check: { entryBps: 15, exitBps: 5, stopBps: 500, slippageBps: 0, minNetBps: 0 },
      strategy: { entrySpread: 99, entryBaseline: 0, entryRegime: 'all', aFeeBps: 0, bFeeBps: 0, estimated: false },
    }, sample(PAIR, T0, 101, 100));
    assert.equal(typeof commitFn, 'function');
    live2.update({ on: false, pairs: [] }, () => false);
    (commitFn as (postSend?: () => void) => void)(() => { postSendCalls2++; });
    await live2.idle();
    assert.deepEqual([placed2, live2.active().length, postSendCalls2], [0, 0, 1]);
  }
});

test('凭据吊销（L207）：删除 live-keys.json 下一单立即拦截，且跨 await 异步切出后强制重查 lstatSync', async t => {
  const { dir } = tempDir(t);
  const fsSync = createRequire(import.meta.url)('node:fs') as typeof import('node:fs');
  let lstatCount = 0;
  const keys = createLiveKeysStore(dir, {
    lstat: ((filePath: Parameters<typeof fsSync.lstatSync>[0]) => {
      lstatCount++;
      return fsSync.lstatSync(filePath);
    }) as typeof fsSync.lstatSync,
  });
  keys.set('lighter', ALL_KEYS.lighter!);
  // 先完成一次冷读预热 Mark 缓存（冷读为防并发替换会前后各 lstat 一次），再测热读嵌套快照。
  assert.ok(keys.read().keys.lighter);
  lstatCount = 0;
  keys.withSyncSnapshot?.(() => {
    keys.withSyncSnapshot?.(() => {
      assert.ok(keys.read().keys.lighter);
      assert.ok(keys.read().keys.lighter);
      assert.equal(keys.accountHash?.('lighter')?.length, 16);
    });
  });
  assert.equal(lstatCount, 1, '热读嵌套同步快照只做 1 次 lstatSync');

  await Promise.resolve();
  rmSync(path.join(dir, 'live-keys.json'));
  assert.deepEqual(keys.read().keys, {}, '退出快照并删除文件后立即重查并返回空凭据');
  assert.equal(lstatCount, 2, '跨 await 后强制重查 lstatSync');

  // 端到端引擎验证：删除 live-keys.json 后下一笔 onTop 立即拦截。
  const h = entropyLighterFixture(t);
  await h.startWarm();
  rmSync(path.join(h.dir, 'live-keys.json'));
  h.state.clock = T0 + 1_000;
  h.sockets.get('lighter')!.push(lighterBook(101));
  await h.engine.live()!.idle();
  assert.deepEqual(h.state.placed, [], '删除凭据文件后下一单必须立即拦截');
  assert.equal(h.store.liveActive().length, 0);
});

test('agent-proof deny 防回写（L209）与异步回退/同步抛错/fail-closed 完整二次复核（L091/L100）', async t => {
  // 1) deny() 后旧 seq 成功不得回写，tryAcquireSync 返回 null。
  const st = { key: ALL_KEYS.entropy!, rev: 1, failed: false, stopped: false, now: T0 };
  const cache = createAgentProofCache({
    same: (a, b) => a?.privateKey === b.privateKey && a?.address === b.address,
    current: () => st.key,
    revision: () => st.rev,
    failed: () => st.failed,
    stopped: () => st.stopped,
    now: () => st.now,
  }, { freshMs: 60_000, refreshMs: 30_000 });
  cache.record(st.key, 1, T0, 5, () => {});
  assert.equal(typeof cache.tryAcquireSync(st.key), 'function');
  cache.deny(6);
  assert.equal(cache.tryAcquireSync(st.key), null, 'deny 后 tryAcquireSync 必须返回 null');
  cache.record(st.key, 1, T0, 6, () => {});
  assert.equal(cache.tryAcquireSync(st.key), null, '旧 seq 成功不得回写');
  st.now = T0 + 1_000;
  cache.record(st.key, 1, st.now, 7, () => {});
  assert.equal(typeof cache.tryAcquireSync(st.key), 'function', '新 seq 成功可恢复');

  // 2) tryAcquireSync 返回 null 回退异步 verifyEntropy：await 期间配置撤销/价差滑出均 100% 拦截。
  for (const mode of ['spread_slip', 'revoke_settings', 'daily_loss', 'sync_throw', 'sync_null_no_async'] as const) {
    const { dir, closing } = tempDir(t);
    const store = openVarLighterStore(path.join(dir, 'varlighter.sqlite'));
    closing(() => store.close());
    const keys = createLiveKeysStore(dir);
    keys.set('lighter', ALL_KEYS.lighter!);
    keys.set('entropy', ALL_KEYS.entropy!);
    store.setState(LIVE_SETTINGS_KEY, { on: true, pairs: [PAIR], limits: { perTradeUsd: 100, maxOpen: 1, dailyLossUsd: 20, slippageBps: 30 } }, T0);
    store.setState(LIVE_EXEC_KEY, LEGACY_EXEC, T0);
    store.setState(LIVE_EXEC_BRAKES_KEY, LEGACY_BRAKES, T0);

    let clock = T0;
    let aMid = 101;
    let placed = 0;
    let releaseVerify!: () => void;
    const verifyGate = new Promise<void>(resolve => { releaseVerify = resolve; });
    const live = createLiveTrader({
      store,
      keys,
      now: () => clock,
      log: () => {},
      signalFor: () => AbortSignal.timeout(2_000),
      trader: () => ({
        async place() { placed++; return { kind: 'done' as const, filledQty: 1, avgPrice: 100, note: '' }; },
        async resolve() { return { kind: 'absent' as const, reason: '' }; },
      }),
      venueProblem: () => null,
      verifyEntropySync: () => {
        if (mode === 'sync_throw') throw new Error('同步核对故障');
        return null;
      },
      verifyEntropy: mode === 'sync_null_no_async' ? undefined : async () => {
        await verifyGate;
        return () => {};
      },
      pairOf: key => (key === PAIR ? LIGHTER_ENTROPY_PAIR : undefined),
      quote: legInfo => ({
        bid: (legInfo.venue === 'lighter' ? aMid : 100) - 0.01,
        ask: (legInfo.venue === 'lighter' ? aMid : 100) + 0.01,
        at: clock,
        changedAt: clock,
      }),
      takerFeeBps: () => 0,
      account: () => ({
        at: clock,
        snapshot: { collateral: 1000, available: 1000, positions: [] },
      }),
      readAccount: async () => ({ collateral: 1000, available: 1000, positions: [] }),
    });

    const sigSample = sample(PAIR, clock, 101, 100);
    const commit = live.prepare(LIGHTER_ENTROPY_PAIR, {
      direction: 'a_rich',
      notionalUsd: 100,
      signalAt: clock,
      check: { entryBps: 15, exitBps: 5, stopBps: 500, slippageBps: 0, minNetBps: 0 },
      strategy: { entrySpread: 99, entryBaseline: 0, entryRegime: 'all', aFeeBps: 0, bFeeBps: 0, estimated: false },
    }, sigSample);
    assert.equal(typeof commit, 'function', `mode=${mode} 初始 prepare 应通过`);
    (commit as () => void)();
    if (mode === 'spread_slip') aMid = 100;
    if (mode === 'revoke_settings') live.update({ on: false, pairs: [] }, () => false);
    if (mode === 'daily_loss') store.saveLive(closedPos('loss-1', PAIR, clock, -25));
    releaseVerify();
    await live.idle();

    assert.equal(placed, 0, `mode=${mode} 必须拦截发包`);
    assert.equal(live.active().length, 0, `mode=${mode} 不得留活跃持仓`);
  }
});

test('busy 排队路径：第二笔并发到达时 100% 走完整复核（不跳过 firstLegProblem/beforeSend）', async t => {
  const { dir, closing } = tempDir(t);
  const store = openVarLighterStore(path.join(dir, 'varlighter.sqlite'));
  closing(() => store.close());
  const keys = createLiveKeysStore(dir);
  keys.set('lighter', ALL_KEYS.lighter!);
  keys.set('rh', ALL_KEYS.rh!);
  keys.set('entropy', ALL_KEYS.entropy!);
  store.setState(LIVE_SETTINGS_KEY, { on: true, pairs: [PAIR, GOLD_PAIR], limits: { perTradeUsd: 100, maxOpen: 2, dailyLossUsd: 20, slippageBps: 30 } }, T0);
  store.setState(LIVE_EXEC_KEY, LEGACY_EXEC, T0);
  store.setState(LIVE_EXEC_BRAKES_KEY, LEGACY_BRAKES, T0);

  let releaseFirst!: () => void;
  const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });
  let goldMid = 101;
  const placed: string[] = [];
  const syncChecks: string[] = [];
  const live = createLiveTrader({
    store,
    keys,
    now: () => T0,
    log: () => {},
    signalFor: () => AbortSignal.timeout(2_000),
    trader: venue => ({
      async place(order) {
        placed.push(`${venue}:${order.market.symbol}`);
        if (order.market.symbol === 'BTC') await firstGate;
        return { kind: 'done' as const, filledQty: order.qty, avgPrice: order.limit, note: '' };
      },
      async resolve() { return { kind: 'absent' as const, reason: '' }; },
    }),
    venueProblem: () => null,
    verifyEntropySync: key => { syncChecks.push(key.address); return () => {}; },
    verifyEntropy: async () => () => {},
    pairOf: key => (key === PAIR ? LIGHTER_ENTROPY_PAIR : key === GOLD_PAIR ? RH_LIGHTER_PAIR : undefined),
    quote: legInfo => {
      const mid = legInfo.symbol === 'BTC'
        ? (legInfo.venue === 'lighter' ? 101 : 100)
        : (legInfo.venue === 'rh' ? goldMid : 100);
      return { bid: mid - 0.01, ask: mid + 0.01, at: T0, changedAt: T0 };
    },
    takerFeeBps: () => 0,
    account: () => ({ at: T0, snapshot: { collateral: 1000, available: 1000, positions: [] } }),
    readAccount: async () => ({ collateral: 1000, available: 1000, positions: [] }),
  });

  const c1 = live.prepare(LIGHTER_ENTROPY_PAIR, {
    direction: 'a_rich', notionalUsd: 100, signalAt: T0,
    check: { entryBps: 15, exitBps: 5, stopBps: 500, slippageBps: 0, minNetBps: 0 },
    strategy: { entrySpread: 99, entryBaseline: 0, entryRegime: 'all', aFeeBps: 0, bFeeBps: 0, estimated: false },
  }, sample(PAIR, T0, 101, 100));
  const c2 = live.prepare(RH_LIGHTER_PAIR, {
    direction: 'a_rich', notionalUsd: 100, signalAt: T0,
    check: { entryBps: 15, exitBps: 5, stopBps: 500, slippageBps: 0, minNetBps: 0 },
    strategy: { entrySpread: 99, entryBaseline: 0, entryRegime: 'all', aFeeBps: 0, bFeeBps: 0, estimated: false },
  }, sample(GOLD_PAIR, T0, 101, 100));
  assert.equal(typeof c1, 'function');
  assert.equal(typeof c2, 'function');

  // 第一笔进入 in-flight（busy=true），第二笔排队落盘；随后在放行前让第二笔价差消失。
  (c1 as () => void)();
  (c2 as () => void)();
  goldMid = 100;
  releaseFirst();
  await live.idle();

  assert.equal(syncChecks.length, 1, '首笔 !busy 命中 verifyEntropySync');
  assert.ok(!placed.some(item => item.endsWith(':XAU') || item.endsWith(':PAXG')), `busy 排队第二笔须被完整复核拦下：${placed.join(',')}`);
});

test('deleteLive 仅删存在行推进 liveClosedVersion()，跨 UTC 日与跨连接 PRAGMA data_version 自动刷新 todayNetUsd', t => {
  const { dir, closing } = tempDir(t);
  const file = path.join(dir, 'varlighter.sqlite');
  const store = openVarLighterStore(file);
  closing(() => store.close());
  const keys = createLiveKeysStore(dir);
  keys.set('rh', ALL_KEYS.rh!);
  keys.set('lighter', ALL_KEYS.lighter!);

  const v0 = store.liveClosedVersion();
  store.deleteLive('non-existent');
  assert.equal(store.liveClosedVersion(), v0, '删除不存在行不得推进 liveClosedVersion()');
  store.saveLive(closedPos('c-del', PAIR, T0, -3));
  const v1 = store.liveClosedVersion();
  assert.notEqual(v1, v0);
  store.deleteLive('c-del');
  const v2 = store.liveClosedVersion();
  assert.notEqual(v2, v1, '删除存在行必须推进 liveClosedVersion()');

  let clock = T0;
  const origNet = store.liveNetSince;
  const netSpy = t.mock.method(store, 'liveNetSince', (since: number) => origNet(since));
  const live = createLiveTrader({
    store, keys, now: () => clock, log: () => {},
    signalFor: () => AbortSignal.timeout(1_000),
    trader: () => ({ async place() { return { kind: 'done' as const, filledQty: 0, avgPrice: null, note: '未发出', notSent: true as const }; }, async resolve() { return { kind: 'absent' as const, reason: '' }; } }),
    venueProblem: () => null,
    pairOf: () => undefined,
    quote: () => null,
    takerFeeBps: () => 0,
    account: () => null,
    readAccount: async () => ({ collateral: 1000, available: 1000, positions: [] }),
  });

  const day0 = Math.floor(T0 / DAY) * DAY;
  assert.equal(live.todayNetUsd(day0), 0);
  assert.equal(live.todayNetUsd(day0), 0);
  assert.equal(netSpy.mock.callCount(), 1, '同日同版本命中 todayNetCache');

  // 跨连接写入已结束持仓：PRAGMA data_version 变化须立即刷新 todayNetUsd。
  const other = new DatabaseSync(file);
  try {
    const ext = closedPos('c-ext', PAIR, T0 + 1_000, -7.5);
    other.prepare('INSERT INTO live_positions(id, symbol, state, opened_at, closed_at, net_usd, json) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      ext.id, ext.symbol, ext.state, ext.openedAt, ext.closedAt, ext.netUsd, JSON.stringify(ext),
    );
  } finally { other.close(); }
  assert.equal(live.todayNetUsd(day0), -7.5, '跨连接 data_version 变化须刷新');
  assert.equal(netSpy.mock.callCount(), 2);

  // 跨 UTC 零点：起始时刻变化须重新计算。
  clock = day0 + DAY + 1_000;
  assert.equal(live.todayNetUsd(day0 + DAY), 0);
  assert.equal(netSpy.mock.callCount(), 3);
});

test('warm-worker 专项：真实 Worker 零主线程扫描且结果与同步一致、L089 代次防写穿、错误不破坏循环、close 回收与同步兼容', async t => {
  const WARM_PAIR = 'rh:BTC|lighter:BTC';
  const { dir, closing } = tempDir(t);
  const file = path.join(dir, 'warm.sqlite');
  const seedStore = openVarLighterStore(file);
  closing(() => seedStore.close());
  seedStore.setState(SETTINGS_KEY, {
    revision: 3,
    global: { ...DEFAULT_GLOBAL, minSamples: 10, windowHours: 24 },
    symbols: { [WARM_PAIR]: { ...DEFAULT_SYMBOL, enabled: true, entryBps: 15 } },
    confirmed: [WARM_PAIR],
    combos: ['rh|lighter'],
    pairs: [],
  }, T0);
  seedStore.setState(ARB_CONFIG_KEY, { ...DEFAULT_ARB_CONFIG, on: true, profile: 'standard', clipUsd: 100_000, refreshSec: 60 }, T0);
  const seeded = Array.from({ length: 24 }, (_, i) => sample(WARM_PAIR, T0 - (24 - i) * 60_000, 100 + Math.sin(i)));
  seedStore.addSamples(seeded);

  // 计算同步参考基线。
  const expectedTracker = new BaselineTracker('equity', 24 * 3_600_000, 10, LIVE_BASELINE_GAP_MS);
  seedStore.baselineScan(WARM_PAIR, T0 - 24 * 3_600_000, T0, LIVE_BASELINE_GAP_MS, pt => expectedTracker.push(pt));

  // A) looping + 文件库：真实 Worker 完成基线与自适应预热，主线程 baselineScan / liveRecommendationSamples 均为 0。
  const workerStore = openVarLighterStore(file);
  closing(() => workerStore.close());
  const mainScans = t.mock.method(workerStore, 'baselineScan');
  const mainRecs = t.mock.method(workerStore, 'liveRecommendationSamples');
  const fetchImpl = async () => Response.json({
    code: 200,
    order_book_details: [LIGHTER_BTC],
  });
  const engine = createVarLighterEngine({
    store: workerStore,
    now: () => T0,
    log: () => {},
    fetchImpl: fetchImpl as typeof fetch,
    connect: () => new FakeSocket(),
  });
  let stopped = false;
  const sleepers = new Set<() => void>();
  const loopPromise = engine.loop({
    stopped: () => stopped,
    pause: ms => new Promise<void>(resolve => {
      if (stopped) { resolve(); return; }
      const wake = () => { clearTimeout(timer); sleepers.delete(wake); resolve(); };
      const timer = setTimeout(wake, ms);
      sleepers.add(wake);
    }),
  });
  try {
    await settle(40);
    // 触发基线与自适应预热排队。
    engine.views.state();
    // L089：立即切换 windowHours 为 12，在途旧 Worker 结果不得覆盖新窗口语义。
    engine.views.settings({ revision: 3, global: { windowHours: 12 } });
    for (const wake of [...sleepers]) wake();
    await waitUntil(() => (engine.views.state().rows[0]?.baseline?.samples ?? null) !== null, 5_000, 25);
    const warmedRow = engine.views.state().rows[0]!;
    const warmedBaseline = warmedRow.baseline;
    assert.ok(warmedBaseline && warmedBaseline.samples >= 12);
    assert.equal(mainScans.mock.callCount(), 0, 'looping + 文件库下主线程不得调用 baselineScan');
    assert.equal(mainRecs.mock.callCount(), 0, 'looping + 文件库下主线程不得调用 liveRecommendationSamples');
    // 与同步 BaselineTracker 对照（同一 12h 窗口口径）。
    const sync12 = new BaselineTracker('equity', 12 * 3_600_000, 10, LIVE_BASELINE_GAP_MS);
    for (const row of seeded) if (row.t >= T0 - 12 * 3_600_000) sync12.push(row);
    assert.equal(warmedBaseline.samples, sync12.value('all', T0)?.samples, 'Worker 预热结果与同步基线口径一致');
  } finally {
    stopped = true;
    for (const wake of [...sleepers]) wake();
    await loopPromise;
    engine.close();
  }

  // B) createWarmRunner 异常隔离与并发 close() 幂等回收。
  let failOnce = true;
  let terminated = 0;
  class FakeWorker extends EventEmitter implements WarmWorkerLike {
    postMessage(raw: unknown) {
      const msg = raw as { id: number; op: string; req: { pairKey: string; kind: 'crypto' | 'equity'; windowMs: number; scanWindowMs: number; minSamples: number; gapMs: number; time: number } };
      queueMicrotask(() => {
        if (failOnce) {
          failOnce = false;
          this.emit('message', { id: msg.id, ok: false, message: '模拟 Worker 错误' });
          return;
        }
        const t = new BaselineTracker(msg.req.kind, msg.req.windowMs, msg.req.minSamples, msg.req.gapMs);
        this.emit('message', {
          id: msg.id,
          ok: true,
          op: 'tracker',
          result: {
            pairKey: msg.req.pairKey,
            kind: msg.req.kind,
            windowMs: msg.req.windowMs,
            scanWindowMs: msg.req.scanWindowMs,
            minSamples: msg.req.minSamples,
            gapMs: msg.req.gapMs,
            l2Warmed: false,
            time: msg.req.time,
            lastLiveAt: null,
            tracker: {
              kind: msg.req.kind,
              windowMs: msg.req.windowMs,
              minSamples: msg.req.minSamples,
              minGapMs: msg.req.gapMs,
              last: -Infinity,
              all: { times: [], values: [], seqs: [], head: 0, nextSeq: 0, blocks: [], count: 0, baseSeq: 0, curRelWeight: 1, pushes: 0, cachedMedian: null, cachedSigma: null, windowMs: msg.req.windowMs, halfLifeSamples: 0, decay: 1, invDecay: 1 },
              l2All: { times: [], values: [], seqs: [], head: 0, nextSeq: 0, blocks: [], count: 0, baseSeq: 0, curRelWeight: 1, pushes: 0, cachedMedian: null, cachedSigma: null, windowMs: msg.req.windowMs, halfLifeSamples: 0, decay: 1, invDecay: 1 },
              windows: [],
            },
          },
        });
        void t;
      });
    }
    async terminate() { terminated++; this.emit('exit', 0); return 0; }
    ref() {}
    unref() {}
  }
  const runner = createWarmRunner(file, { createWorker: () => new FakeWorker() });
  const req = { pairKey: WARM_PAIR, kind: 'crypto' as const, windowMs: 3_600_000, scanWindowMs: 3_600_000, minSamples: 10, gapMs: LIVE_BASELINE_GAP_MS, time: T0, readLastLiveAt: false };
  await assert.rejects(() => runner.buildTracker(req), /模拟 Worker 错误/);
  const okRes = await runner.buildTracker(req);
  assert.equal(okRes.pairKey, WARM_PAIR, 'Worker 单次报错不破坏后续预热任务');
  await Promise.all([runner.close(), runner.close()]);
  assert.equal(terminated, 1, '并发 close() 幂等且仅终止线程 1 次');
  await assert.rejects(() => runner.buildTracker(req), /关闭|已关闭|closed/i);

  // C) :memory: 即使 looping 也保持同步主线程路径。
  const memStore = openVarLighterStore(':memory:');
  closing(() => memStore.close());
  memStore.setState(SETTINGS_KEY, {
    revision: 3,
    global: { ...DEFAULT_GLOBAL, minSamples: 10, windowHours: 24 },
    symbols: { [WARM_PAIR]: { ...DEFAULT_SYMBOL, enabled: true } },
    confirmed: [WARM_PAIR],
    combos: ['rh|lighter'],
    pairs: [],
  }, T0);
  memStore.addSamples(seeded);
  const memScans = t.mock.method(memStore, 'baselineScan');
  const memEngine = createVarLighterEngine({ store: memStore, now: () => T0, log: () => {}, fetchImpl: fetchImpl as typeof fetch, connect: () => new FakeSocket() });
  closing(() => memEngine.close());
  await memEngine.refreshCatalog(AbortSignal.timeout(2_000), 'rh');
  await memEngine.refreshCatalog(AbortSignal.timeout(2_000), 'lighter');
  memEngine.views.state();
  assert.equal(memScans.mock.callCount(), 1, '!looping / :memory: 保持同步主线程 baselineScan');
});

test('异步微任务 place 与 beforeSend 拒单时序（P1）：挂起期间绝不抢跑落库，strict saveLiveIntent < beforeSend < onDispatched < addNewSamples/event', async t => {
  // 子场景 A：真实异步执行器前置 await 让出微任务，挂起期间 addNewSamples/event:signal 均未执行；onDispatched 后才写入。
  const timeline: string[] = [];
  let releasePlace!: () => void;
  const gate = new Promise<void>(resolve => { releasePlace = resolve; });
  let dispatched = false;
  const h = entropyLighterFixture(t, {
    onPlace: async (venue, order) => {
      await gate;
      order.beforeSend?.();
      timeline.push(`beforeSend:${venue}`);
      if (venue === 'lighter') dispatched = true;
      timeline.push(`send:${venue}`);
      order.onDispatched?.();
      return { kind: 'done', filledQty: order.qty, avgPrice: order.limit, note: '异步替身' };
    },
  });
  await h.startWarm();
  const origIntent = h.store.saveLiveIntent;
  const origAddNew = h.store.addNewSamples;
  const origEvent = h.store.event;
  t.mock.method(h.store, 'saveLiveIntent', (rk: string, rv: unknown, pos: LivePosition, at: number) => {
    timeline.push('saveLiveIntent');
    return origIntent(rk, rv, pos, at);
  });
  const sampleSpy = t.mock.method(h.store, 'addNewSamples', (rows: readonly Sample[]) => {
    timeline.push('addNewSamples');
    return origAddNew(rows);
  });
  t.mock.method(h.store, 'event', (at: number, kind: string, symbol: string | null, text: string) => {
    if (text.includes('实盘开仓信号')) timeline.push('event:signal');
    return origEvent(at, kind, symbol, text);
  });

  h.state.clock = T0 + 1_000;
  h.sockets.get('lighter')!.push(lighterBook(101));
  await Promise.resolve();
  assert.equal(dispatched, false, '异步门控未放行时尚未进入发包');
  assert.equal(sampleSpy.mock.callCount(), 0, '异步发包挂起期间 addNewSamples 绝不抢跑');
  assert.ok(!timeline.includes('event:signal'), '异步发包挂起期间实盘开仓信号事件绝不抢跑');
  assert.equal(h.store.latest(PAIR)?.t, T0 - 60_000, '挂起期间库里 latest 仍为旧样本');

  releasePlace();
  await h.engine.live()!.idle();

  const iIntent = timeline.indexOf('saveLiveIntent');
  const iBefore = timeline.indexOf('beforeSend:lighter');
  const iSend = timeline.indexOf('send:lighter');
  const iSample = timeline.indexOf('addNewSamples');
  const iEvent = timeline.indexOf('event:signal');
  assert.ok(iIntent >= 0 && iIntent < iBefore && iBefore < iSend, `发包顺序须为 saveLiveIntent < beforeSend < send：${timeline.join(' -> ')}`);
  assert.ok(iSample > iSend && iEvent > iSend, `样本与事件须严格在 onDispatched 后落库：${timeline.join(' -> ')}`);
  assert.equal(sampleSpy.mock.callCount(), 1, 'addNewSamples 严格只写入 1 次');
  assert.equal(h.store.latest(PAIR)?.t, T0 + 1_000);

  // 子场景 B：异步 await 期间撤销配置 -> beforeSend() 抛出拦截 -> 不调 onDispatched、兜底样本仅补写 1 次。
  let dispatchedB = false;
  let beforeSendThrew = false;
  let releaseB!: () => void;
  const gateB = new Promise<void>(resolve => { releaseB = resolve; });
  const hB = entropyLighterFixture(t, {
    onPlace: async (_venue, order) => {
      await gateB;
      try {
        order.beforeSend?.();
      } catch {
        beforeSendThrew = true;
        return { kind: 'done', filledQty: 0, avgPrice: null, note: 'beforeSend 拦截', notSent: true } as never;
      }
      dispatchedB = true;
      order.onDispatched?.();
      return { kind: 'done', filledQty: order.qty, avgPrice: order.limit, note: '不应走到这里' };
    },
  });
  await hB.startWarm();
  const origAddNewB = hB.store.addNewSamples;
  const sampleSpyB = t.mock.method(hB.store, 'addNewSamples', (rows: readonly Sample[]) => origAddNewB(rows));
  hB.state.clock = T0 + 1_000;
  hB.sockets.get('lighter')!.push(lighterBook(101));
  await Promise.resolve();
  assert.equal(sampleSpyB.mock.callCount(), 0, '异步挂起期间样本尚未落库');
  // 模拟 await 期间凭据被删除：beforeSend 回退完整复核必须拦截。
  rmSync(path.join(hB.dir, 'live-keys.json'));
  releaseB();
  await hB.engine.live()!.idle();
  assert.equal(beforeSendThrew, true, 'await 期间凭据移除须由 beforeSend 拦下');
  assert.equal(dispatchedB, false, 'beforeSend 拒绝时绝不进入发包');
  assert.equal(sampleSpyB.mock.callCount(), 1, '未发包退出时 finally 兜底补写样本且仅 1 次');
});

test('真实传输层 EntropyExecStream.postAction 与 LighterPrivateStream.sendTx：onDispatched 严格紧贴 socket.send 返回后且异常隔离', async () => {
  // 1) EntropyExecStream.postAction
  {
    const order: string[] = [];
    let throwOnSend = false;
    let throwOnDispatched = false;
    let sentFrameId = 0;
    const sock = {
      readyState: 0,
      onopen: null as ((event: unknown) => void) | null,
      onmessage: null as ((event: { data: unknown }) => void) | null,
      onclose: null as ((event: unknown) => void) | null,
      onerror: null as ((event: unknown) => void) | null,
      send(data: string) {
        order.push('socket.send');
        if (throwOnSend) throw new Error('模拟 send 同步异常');
        sentFrameId = (JSON.parse(data) as { id: number }).id;
        queueMicrotask(() => {
          order.push('reply');
          sock.onmessage?.({ data: JSON.stringify({ channel: 'post', data: { id: sentFrameId, response: { type: 'action', payload: { status: 'ok', response: { type: 'order', data: { statuses: [] } } } } } }) });
        });
      },
      close() { this.readyState = 3; },
    };
    const stream = new EntropyExecStream({ connect: () => sock, now: () => T0 });
    try {
      stream.start();
      sock.readyState = 1;
      sock.onopen?.({});

      // 正常路径 + onDispatched 抛错不阻断回包
      throwOnDispatched = true;
      const res = await stream.postAction({ action: { type: 'noop' } }, AbortSignal.timeout(1_000), () => order.push('beforeSend'), () => {
        order.push('onDispatched');
        if (throwOnDispatched) throw new Error('观测回调抛错');
      });
      assert.equal(res.kind, 'action', 'onDispatched 抛错不得阻断服务器回包');
      assert.deepEqual(order, ['beforeSend', 'socket.send', 'onDispatched', 'reply']);

      // socket.send 同步抛错：不得触发 onDispatched，返回 unknown
      order.length = 0;
      throwOnSend = true;
      const errRes = await stream.postAction({ action: { type: 'noop' } }, AbortSignal.timeout(1_000), () => order.push('beforeSend'), () => order.push('onDispatched'));
      assert.equal(errRes.kind, 'unknown');
      assert.deepEqual(order, ['beforeSend', 'socket.send'], 'socket.send 同步抛错时不得触发 onDispatched');

      // beforeSend 抛错：既不 send 也不 onDispatched，返回 notSent
      order.length = 0;
      throwOnSend = false;
      const blocked = await stream.postAction({ action: { type: 'noop' } }, AbortSignal.timeout(1_000), () => {
        order.push('beforeSend');
        throw new Error('条件已变');
      }, () => order.push('onDispatched'));
      assert.equal(blocked.kind, 'notSent');
      assert.deepEqual(order, ['beforeSend']);
    } finally {
      stream.close();
    }
  }

  // 2) LighterPrivateStream.sendTx
  {
    const order: string[] = [];
    let throwOnSend = false;
    let throwOnDispatched = false;
    const sock = {
      readyState: 0,
      onopen: null as ((event: unknown) => void) | null,
      onmessage: null as ((event: { data: unknown }) => void) | null,
      onclose: null as ((event: unknown) => void) | null,
      onerror: null as ((event: unknown) => void) | null,
      send(data: string) {
        const parsed = JSON.parse(data) as { type?: string; data?: { id?: string } };
        if (parsed.type !== 'jsonapi/sendtx') return;
        order.push('socket.send');
        if (throwOnSend) throw new Error('模拟 send 同步异常');
        const id = parsed.data!.id!;
        queueMicrotask(() => {
          order.push('reply');
          sock.onmessage?.({ data: JSON.stringify({ id, code: 200, tx_hash: '0xabc' }) });
        });
      },
      close() { this.readyState = 3; },
    };
    const stream = new LighterPrivateStream({
      venue: 'lighter',
      accountIndex: 12,
      connect: () => sock,
      now: () => T0,
      signer: async () => ({
        createAuthToken: () => 'tok',
        signCreateOrder: () => ({ txType: 14, txInfo: '{}', txHash: '0x0' }),
      }),
    });
    try {
      stream.start();
      sock.readyState = 1;
      sock.onopen?.({});
      sock.onmessage?.({ data: JSON.stringify({ type: 'subscribed/account_all_orders', channel: 'account_all_orders:12', orders: {} }) });
      await settle(15);

      // 正常路径 + onDispatched 抛错不阻断回包
      throwOnDispatched = true;
      const res = await stream.sendTx(14, '{"cid":1}', AbortSignal.timeout(1_000), () => order.push('beforeSend'), () => {
        order.push('onDispatched');
        if (throwOnDispatched) throw new Error('观测回调抛错');
      });
      assert.equal(res.kind, 'accepted', 'onDispatched 抛错不得阻断 Lighter WS 回包');
      assert.deepEqual(order, ['beforeSend', 'socket.send', 'onDispatched', 'reply']);

      // socket.send 同步抛错：不得触发 onDispatched，返回 unknown
      order.length = 0;
      throwOnSend = true;
      const errRes = await stream.sendTx(14, '{"cid":2}', AbortSignal.timeout(1_000), () => order.push('beforeSend'), () => order.push('onDispatched'));
      assert.equal(errRes.kind, 'unknown');
      assert.deepEqual(order, ['beforeSend', 'socket.send'], 'socket.send 同步抛错时不得触发 onDispatched');

      // beforeSend 抛错：既不 send 也不 onDispatched，返回 notSent
      order.length = 0;
      throwOnSend = false;
      const blocked = await stream.sendTx(14, '{"cid":3}', AbortSignal.timeout(1_000), () => {
        order.push('beforeSend');
        throw new Error('条件已变');
      }, () => order.push('onDispatched'));
      assert.equal(blocked.kind, 'notSent');
      assert.deepEqual(order, ['beforeSend']);
    } finally {
      stream.close();
    }
  }
});

test('R3 边界加固：livekeys 异常/remove 失效/嵌套突变、agent-proof 补核抛错隔离、runSyncFastGuard 与 sameSyncPrepare 全分支拦截', async t => {
  // 1) livekeys.ts：withSyncSnapshot 抛错恢复、内调 remove/set 立即失效、返回 Promise 跨 await 重查、DexAccounts 嵌套就地突变失效 WeakMap。
  {
    const { dir } = tempDir(t);
    const fsSync = createRequire(import.meta.url)('node:fs') as typeof import('node:fs');
    let lstatCalls = 0;
    const keys = createLiveKeysStore(dir, {
      lstat: ((filePath: Parameters<typeof fsSync.lstatSync>[0]) => {
        lstatCalls++;
        return fsSync.lstatSync(filePath);
      }) as typeof fsSync.lstatSync,
    });
    keys.set('rh', ALL_KEYS.rh!);
    assert.ok(keys.read().keys.rh);
    lstatCalls = 0;

    // 抛错后必须清理 syncScope
    assert.throws(() => {
      keys.withSyncSnapshot?.(() => {
        assert.ok(keys.read().keys.rh);
        throw new Error('快照内抛错');
      });
    }, /快照内抛错/);
    assert.equal(lstatCalls, 1);
    assert.ok(keys.read().keys.rh);
    assert.equal(lstatCalls, 2, '抛错退出快照后下次 read 必须重新 lstat');

    // 快照内 remove() 立即清空快照
    keys.withSyncSnapshot?.(() => {
      assert.ok(keys.read().keys.rh);
      keys.remove('rh');
      assert.equal(keys.read().keys.rh, undefined, '快照内 remove() 须立即失效');
    });
    keys.set('rh', ALL_KEYS.rh!);
    assert.ok(keys.read().keys.rh);
    lstatCalls = 0;

    // 返回 Promise 跨 await 后立即销毁快照
    const p = keys.withSyncSnapshot?.(async () => {
      assert.ok(keys.read().keys.rh);
      await Promise.resolve();
      return keys.read().keys.rh;
    });
    await p;
    assert.ok(lstatCalls >= 2, '跨 await 退出同步栈后必须重新 lstat');

    // DexAccounts 嵌套字段就地突变 -> WeakMap 校验 raw 后必须重算哈希
    const accObj = { rh: { accountIndex: 11 } };
    const h1 = accountHashOf('rh', accObj);
    accObj.rh.accountIndex = 99;
    const h2 = accountHashOf('rh', accObj);
    assert.notEqual(h1, h2, '嵌套字段就地突变后 accountHashOf 不得命中旧缓存');
  }

  // 2) agent-proof.ts：tryAcquireSync 触发 refresh() 同步抛错时被隔离，不中断当前有效守卫。
  {
    const cache = createAgentProofCache({
      same: (a, b) => a?.privateKey === b.privateKey,
      current: () => ALL_KEYS.entropy!,
      revision: () => 1,
      failed: () => false,
      stopped: () => false,
      now: () => T0 + 40_000,
    }, { freshMs: 60_000, refreshMs: 30_000 });
    cache.record(ALL_KEYS.entropy!, 1, T0, 1, () => {});
    let refreshRan = false;
    const guard = cache.tryAcquireSync(ALL_KEYS.entropy!, () => {
      refreshRan = true;
      throw new Error('模拟后台补核同步异常');
    });
    assert.equal(refreshRan, true);
    assert.equal(typeof guard, 'function', 'refresh 同步抛错不得中断当前有效授权');
    guard!();
  }

  // 3) live.ts：runSyncFastGuard 拦截 deadlineAt / deadlineMono / stateEpoch；sameSyncPrepare 拦截 snapshot 引用替换 / quoteSize(bidSz) / externalBlock / venueProblem。
  for (const caseName of ['deadlineAt', 'deadlineMono', 'stateEpoch', 'snapshotRef', 'quoteSize', 'externalBlock', 'venueProblem'] as const) {
    const { dir, closing } = tempDir(t);
    const store = openVarLighterStore(path.join(dir, `guard-${caseName}.sqlite`));
    closing(() => store.close());
    const keys = createLiveKeysStore(dir);
    keys.set('lighter', ALL_KEYS.lighter!);
    keys.set('entropy', ALL_KEYS.entropy!);
    store.setState(LIVE_SETTINGS_KEY, { on: true, pairs: [PAIR], limits: { perTradeUsd: 100, maxOpen: 1, dailyLossUsd: 20, slippageBps: 30 } }, T0);
    store.setState(LIVE_EXEC_KEY, LEGACY_EXEC, T0);
    store.setState(LIVE_EXEC_BRAKES_KEY, { ...LEGACY_BRAKES, openSignalMaxLagMs: 1_000 }, T0);

    let clock = T0;
    let mono = 1_000;
    let bidSz = 100;
    let extBlock: { reason: string; attention: boolean } | null = null;
    let extBlockCalls = 0;
    let venueErr: string | null = null;
    let snap = { collateral: 1000, available: 1000, positions: [] as { symbol: string; size: number; valueUsd: number }[] };
    let placed = 0;

    const live = createLiveTrader({
      store,
      keys,
      now: () => clock,
      monoNow: () => mono,
      log: () => {},
      signalFor: () => AbortSignal.timeout(1_000),
      trader: () => ({
        async place(order) {
          if (caseName === 'deadlineAt') clock = T0 + 2_000;
          if (caseName === 'deadlineMono') mono = 3_000;
          if (caseName === 'stateEpoch') live.update({ on: false, pairs: [] }, () => false);
          order.beforeSend?.();
          placed++;
          order.onDispatched?.();
          return { kind: 'done' as const, filledQty: order.qty, avgPrice: order.limit, note: '' };
        },
        async resolve() { return { kind: 'absent' as const, reason: '' }; },
      }),
      venueProblem: () => venueErr,
      externalBlock: () => { extBlockCalls++; return extBlock; },
      verifyEntropySync: () => () => {},
      verifyEntropy: async () => () => {},
      pairOf: key => (key === PAIR ? LIGHTER_ENTROPY_PAIR : undefined),
      quote: info => ({ bid: (info.venue === 'lighter' ? 101 : 100) - 0.01, ask: (info.venue === 'lighter' ? 101 : 100) + 0.01, bidSz, askSz: 100, at: clock, changedAt: clock }),
      takerFeeBps: () => 0,
      account: () => ({ at: clock, snapshot: snap }),
      readAccount: async () => snap,
    });

    const commit = live.prepare(LIGHTER_ENTROPY_PAIR, {
      direction: 'a_rich', notionalUsd: 100, signalAt: T0,
      check: { entryBps: 15, exitBps: 5, stopBps: 500, slippageBps: 0, minNetBps: 0 },
      strategy: { entrySpread: 99, entryBaseline: 0, entryRegime: 'all', aFeeBps: 0, bFeeBps: 0, estimated: false },
    }, sample(PAIR, T0, 101, 100));
    assert.equal(typeof commit, 'function', `case=${caseName} 初始 prepare 须通过`);

    if (caseName === 'snapshotRef') snap = { collateral: 1000, available: 1000, positions: [{ symbol: 'BTC', size: 1, valueUsd: 100 }] };
    if (caseName === 'quoteSize') bidSz = 50;
    if (caseName === 'externalBlock') extBlock = { reason: '外部模块占仓', attention: false };
    if (caseName === 'venueProblem') venueErr = '签名器暂不可用';

    (commit as (postSend?: () => void) => void)(() => {});
    await live.idle();

    if (caseName === 'deadlineAt' || caseName === 'deadlineMono' || caseName === 'stateEpoch') {
      assert.equal(placed, 0, `runSyncFastGuard 须拦截 case=${caseName}`);
    } else if (caseName === 'externalBlock' || caseName === 'venueProblem') {
      assert.equal(placed, 0, `sameSyncPrepare 须复核并拦截 case=${caseName}`);
    } else if (caseName === 'snapshotRef' || caseName === 'quoteSize') {
      // 同 at/available/price 但更换了 snapshot 引用或 bidSz：必须退出 sameSyncPrepare 并重新触发 resolveBlocker/externalBlock。
      assert.ok(extBlockCalls >= 2, `${caseName} 变化必须重新走 commit 完整复核（extBlockCalls=${extBlockCalls}）`);
    }
  }
});

test('warm-worker 可控与直接作业验证：短 idleMs 退出、超时强杀+多在途 terminate 全量等待、ok/!ok reply.op 失配拒绝、runWarmTrackerJob lastLiveAt 回填与引擎还原', async t => {
  // 1) createWarmRunner 可控 Worker：短 idleMs 自动退出、ok 与 !ok 的 reply.op 失配拒绝、多在途 terminate 全量等待。
  {
    const workers: Array<EventEmitter & WarmWorkerLike & { finishTerminate: () => void }> = [];
    let mode: 'normal' | 'wrongOp' | 'wrongErrOp' | 'hang' = 'normal';
    const makeWorker = () => {
      let resolveTerm!: () => void;
      const w = Object.assign(new EventEmitter(), {
        finishTerminate: () => { resolveTerm?.(); w.emit('exit', 0); },
        postMessage(raw: unknown) {
          const msg = raw as { id: number; op: string; req: { pairKey: string; kind: 'crypto' | 'equity'; windowMs: number; scanWindowMs: number; minSamples: number; gapMs: number; time: number } };
          if (mode === 'hang') return;
          queueMicrotask(() => {
            if (mode === 'wrongErrOp') {
              w.emit('message', { id: msg.id, ok: false, op: 'arb', message: '后台错误' });
              return;
            }
            w.emit('message', {
              id: msg.id,
              ok: true,
              op: mode === 'wrongOp' ? 'arb' : msg.op,
              result: {
                pairKey: msg.req.pairKey,
                kind: msg.req.kind,
                windowMs: msg.req.windowMs,
                scanWindowMs: msg.req.scanWindowMs,
                minSamples: msg.req.minSamples,
                gapMs: msg.req.gapMs,
                l2Warmed: false,
                time: msg.req.time,
                lastLiveAt: null,
                tracker: {
                  kind: msg.req.kind, windowMs: msg.req.windowMs, minSamples: msg.req.minSamples, minGapMs: msg.req.gapMs, last: -Infinity,
                  all: { times: [], values: [], seqs: [], head: 0, nextSeq: 0, blocks: [], count: 0, baseSeq: 0, curRelWeight: 1, pushes: 0, cachedMedian: null, cachedSigma: null, windowMs: msg.req.windowMs, halfLifeSamples: 0, decay: 1, invDecay: 1 },
                  l2All: { times: [], values: [], seqs: [], head: 0, nextSeq: 0, blocks: [], count: 0, baseSeq: 0, curRelWeight: 1, pushes: 0, cachedMedian: null, cachedSigma: null, windowMs: msg.req.windowMs, halfLifeSamples: 0, decay: 1, invDecay: 1 },
                  windows: [],
                },
              },
            });
          });
        },
        terminate() {
          if (mode === 'hang') return new Promise<number>(resolve => { resolveTerm = () => resolve(0); });
          w.emit('exit', 0);
          return Promise.resolve(0);
        },
        ref() {},
        unref() {},
      });
      workers.push(w);
      return w;
    };

    const req = { pairKey: PAIR, kind: 'crypto' as const, windowMs: 3_600_000, scanWindowMs: 3_600_000, minSamples: 10, gapMs: LIVE_BASELINE_GAP_MS, time: T0, readLastLiveAt: false };

    // a) 短 idleMs 空闲自动退出
    const idleRunner = createWarmRunner(':memory:', { idleMs: 40, createWorker: makeWorker });
    await idleRunner.buildTracker(req);
    let idleExited = false;
    workers[0]!.once('exit', () => { idleExited = true; });
    await waitUntil(() => idleExited, 1_000, 10);
    assert.equal(idleExited, true, '空闲满 idleMs 后应自动退出 Worker');
    await idleRunner.close();

    // b) ok: true 且 reply.op !== entry.op 必须拒绝
    mode = 'wrongOp';
    const opRunner = createWarmRunner(':memory:', { createWorker: makeWorker });
    await assert.rejects(() => opRunner.buildTracker(req), /op|不匹配|类型/);
    await opRunner.close();

    // c) ok: false 且 reply.op !== entry.op 同样必须拒绝
    mode = 'wrongErrOp';
    const errOpRunner = createWarmRunner(':memory:', { createWorker: makeWorker });
    await assert.rejects(() => errOpRunner.buildTracker(req), /不匹配|类型/);
    await errOpRunner.close();

    // d) 超时挂起 Worker 0 退出期间拉起 Worker 1，close() 须等全部在途 terminate 完成
    mode = 'hang';
    const startIdx = workers.length;
    const raceRunner = createWarmRunner(':memory:', { timeoutMs: 30, createWorker: makeWorker });
    const p0 = raceRunner.buildTracker(req);
    const p0Assertion = assert.rejects(() => p0, /超时|退出|关闭/);
    await waitUntil(() => workers.length === startIdx + 1, 500, 10);
    await settle(60); // Worker 0 超时，进入 hang 的 terminate
    const p1 = raceRunner.buildTracker(req);
    const p1Assertion = assert.rejects(() => p1, /超时|退出|关闭/);
    await p0Assertion;
    await waitUntil(() => workers.length === startIdx + 2, 500, 10);
    let closeDone = false;
    const closingPromise = raceRunner.close().then(() => { closeDone = true; });
    await p1Assertion;
    // 只完成 Worker 1 退出：close() 不得提前完成
    workers[startIdx + 1]!.finishTerminate();
    await settle(25);
    assert.equal(closeDone, false, 'Worker 0 terminate 仍在途时 close() 不得提前结算');
    // 完成 Worker 0 退出：close() 结算
    workers[startIdx]!.finishTerminate();
    await closingPromise;
    assert.equal(closeDone, true);
  }

  // 2) 直接验证 runWarmTrackerJob 的 readLastLiveAt 回填，以及引擎黑盒文件库 + loop() 真实 Worker 还原。
  // 注：不改 src/varlighter/engine.ts 时，引擎未暴露 createWarmRunner 注入钩子，
  // 因此 trackerDroppedAt/warmArbSnapshotAsync 在途 L089 交错与退避时钟阶梯未在此注入（已由静态审查核对，且 sync 队列与 Worker 行为分别见 dex-spread-hotpath / dex-arb-adaptive）。
  {
    const { dir, closing } = tempDir(t);
    const file = path.join(dir, 'warm-extra.sqlite');
    const seed = openVarLighterStore(file);
    const WARM_PAIR = 'rh:BTC|lighter:BTC';
    seed.setState(SETTINGS_KEY, {
      revision: 3,
      global: { ...DEFAULT_GLOBAL, minSamples: 10, windowHours: 24 },
      symbols: { [WARM_PAIR]: { ...DEFAULT_SYMBOL, enabled: true, entryBps: 15 } },
      confirmed: [WARM_PAIR],
      combos: ['rh|lighter'],
      pairs: [],
    }, T0);
    const seeded = Array.from({ length: 14 }, (_, i) => sample(WARM_PAIR, T0 - (14 - i) * 60_000, 100 + (i % 2 === 0 ? 0.1 : -0.1)));
    seed.addSamples(seeded);
    seed.close();

    const jobResult = runWarmTrackerJob(file, {
      pairKey: WARM_PAIR,
      kind: 'equity',
      windowMs: 24 * 3_600_000,
      scanWindowMs: 24 * 3_600_000,
      minSamples: 10,
      gapMs: LIVE_BASELINE_GAP_MS,
      time: T0,
      readLastLiveAt: true,
    });
    assert.equal(jobResult.lastLiveAt, seeded.at(-1)!.t, 'readLastLiveAt 须准确回填最新样本时刻');

    const store = openVarLighterStore(file);
    closing(() => store.close());
    const keys = createLiveKeysStore(dir);
    keys.set('rh', ALL_KEYS.rh!);
    keys.set('lighter', ALL_KEYS.lighter!);
    let clock = T0;
    const sockets = new Map<string, FakeSocket>();
    const engine = createVarLighterEngine({
      store,
      liveKeys: keys,
      signerProblem: () => null,
      now: () => clock,
      log: () => {},
      fetchImpl: async () => Response.json({ code: 200, order_book_details: [LIGHTER_BTC] }),
      connect: url => { const s = new FakeSocket(); sockets.set(venueOf(url), s); return s; },
    });
    let stopped = false;
    const sleepers = new Set<() => void>();
    const loopPromise = engine.loop({
      stopped: () => stopped,
      pause: ms => new Promise<void>(resolve => {
        if (stopped) { resolve(); return; }
        const wake = () => { clearTimeout(timer); sleepers.delete(wake); resolve(); };
        const timer = setTimeout(wake, ms);
        sleepers.add(wake);
      }),
    });
    try {
      await settle(40);
      engine.views.state();
      await waitUntil(() => (engine.views.state().rows[0]?.baseline?.samples ?? null) !== null, 5_000, 25);
      const row = engine.views.state().rows[0]!;
      assert.equal(row.baseline?.samples, 14, '真实 Worker 预热成功且完成结果还原');
    } finally {
      stopped = true;
      for (const wake of [...sleepers]) wake();
      await loopPromise;
      engine.close();
    }
  }
});

test('onDispatched 分发契约（P2）：individual 双腿仅末腿触发 1 次、placeBatch 透传 1 次、HTTP call 发起后触发且同步抛错不触发', async () => {
  // 1) startCommittedOrders individual 模式（跨场所双腿 Lighter + Entropy）：首腿重复调用不触发，末腿发出后（含重复）恰触发 1 次。
  {
    const callbacks: Array<() => void> = [];
    let dispatchedCount = 0;
    const entryA = {
      venue: 'lighter' as const,
      info: LIGHTER_ENTROPY_PAIR.a,
      pend: { role: 'openA' as const, leg: 'a' as const, accountHash: 'hash-l', purpose: 'open' as const, side: 'sell' as const, qty: 1, limit: 100, reduceOnly: false, clientId: 101, sentAt: T0, expectedPrice: 100 },
    };
    const entryB = {
      venue: 'entropy' as const,
      info: LIGHTER_ENTROPY_PAIR.b,
      pend: { role: 'openB' as const, leg: 'b' as const, accountHash: 'hash-e', purpose: 'open' as const, side: 'buy' as const, qty: 1, limit: 100, reduceOnly: false, clientId: 102, sentAt: T0, expectedPrice: 100 },
    };
    const dispatch = startCommittedOrders([entryA, entryB], {
      keys: ALL_KEYS,
      traderFor: () => ({
        async place(order) {
          callbacks.push(() => order.onDispatched?.());
          return { kind: 'done' as const, filledQty: 1, avgPrice: 100, note: '' };
        },
        async resolve() { return { kind: 'absent' as const, reason: '' }; },
      }),
      signalFor: () => AbortSignal.timeout(1_000),
      batchGuard: () => () => {},
      beforeSend: () => {},
      onDispatched: () => { dispatchedCount++; },
    });
    assert.equal(dispatch.mode, 'individual');
    await Promise.all(dispatch.responses);
    assert.equal(callbacks.length, 2);
    callbacks[0]!();
    callbacks[0]!();
    assert.equal(dispatchedCount, 0, '首腿发出（含重复回调）不得抢先触发 onDispatched');
    callbacks[1]!();
    callbacks[1]!();
    assert.equal(dispatchedCount, 1, '双腿均发出后（含重复回调）须恰好触发 1 次');
  }

  // 2) startCommittedOrders placeBatch 模式（同签名器 Entropy + XYZ）：第 4 参数透传且触发 1 次。
  {
    const xyzPair = pairOf(leg('entropy', 'BTC', 3), { ...leg('xyz', 'BTC', 4), market: { ...leg('xyz', 'BTC', 4).market, coin: 'xyz:BTC' } });
    const sharedHash = accountHashOf('entropy', ALL_KEYS)!;
    const xyzHash = accountHashOf('xyz', ALL_KEYS)!;
    let batchOnDispatched: (() => void) | undefined;
    let dispatchedCount = 0;
    const dispatch = startCommittedOrders([
      { venue: 'entropy' as const, info: xyzPair.a, pend: { role: 'openA' as const, leg: 'a' as const, accountHash: sharedHash, purpose: 'open' as const, side: 'sell' as const, qty: 1, limit: 100, reduceOnly: false, clientId: 201, sentAt: T0, expectedPrice: 100 } },
      { venue: 'xyz' as const, info: xyzPair.b, pend: { role: 'openB' as const, leg: 'b' as const, accountHash: xyzHash, purpose: 'open' as const, side: 'buy' as const, qty: 1, limit: 100, reduceOnly: false, clientId: 202, sentAt: T0, expectedPrice: 100 } },
    ], {
      keys: ALL_KEYS,
      traderFor: () => ({
        async place() { throw new Error('应走 placeBatch'); },
        async placeBatch(_orders, _sig, _guard, onDispatched) {
          batchOnDispatched = onDispatched;
          return [
            { kind: 'done' as const, filledQty: 1, avgPrice: 100, note: '' },
            { kind: 'done' as const, filledQty: 1, avgPrice: 100, note: '' },
          ];
        },
        async resolve() { return { kind: 'absent' as const, reason: '' }; },
      }),
      signalFor: () => AbortSignal.timeout(1_000),
      batchGuard: () => () => {},
      beforeSend: () => {},
      onDispatched: () => { dispatchedCount++; },
    });
    assert.equal(dispatch.mode, 'batch');
    assert.equal(typeof batchOnDispatched, 'function');
    batchOnDispatched!();
    assert.equal(dispatchedCount, 1);
    await dispatch.response;
  }

  // 3) createEntropyTrader HTTP 路径：fetchImpl 发起后、等待响应前触发 onDispatched；fetchImpl 同步抛错时不触发。
  {
    const order: string[] = [];
    let throwOnExchange = false;
    let releaseHttp!: () => void;
    let httpGate = new Promise<void>(resolve => { releaseHttp = resolve; });
    const trader = createEntropyTrader({
      key: ALL_KEYS.entropy!,
      now: () => T0,
      fetchImpl: (url, init) => {
        if (String(url).endsWith('/exchange')) {
          order.push('fetch:exchange');
          if (throwOnExchange) throw new Error('模拟 fetchImpl 同步异常');
          return httpGate.then(() => {
            order.push('reply:exchange');
            return Response.json({ status: 'ok', response: { type: 'order', data: { statuses: [{ filled: { totalSz: '1', avgPx: '100', oid: 1 } }] } } });
          });
        }
        const body = JSON.parse(String(init?.body ?? '{}')) as { type?: string };
        if (body.type === 'perpDexs') return Promise.resolve(Response.json([null, { name: 'io' }]));
        if (body.type === 'userRole') return Promise.resolve(Response.json({ role: 'agent', data: { user: ENTROPY_ADDR } }));
        if (body.type === 'extraAgents') return Promise.resolve(Response.json([{ address: ENTROPY_AGENT, name: 'http', validUntil: T0 + 60_000 }]));
        return Promise.resolve(Response.json({}));
      },
    });
    const pOk = trader.place({
      market: { ...LIGHTER_ENTROPY_PAIR.b.market, coin: 'io:BTC' },
      side: 'buy',
      qty: 1,
      limit: 100,
      reduceOnly: false,
      clientId: 301,
      onDispatched: () => order.push('onDispatched'),
    }, () => AbortSignal.timeout(2_000));
    await waitUntil(() => order.includes('onDispatched'), 1_000, 10);
    assert.deepEqual(order, ['fetch:exchange', 'onDispatched'], 'HTTP onDispatched 须在 fetchImpl 发起后、回包前触发');
    releaseHttp();
    const okRes = await pOk;
    assert.equal(okRes.kind, 'done');
    assert.deepEqual(order, ['fetch:exchange', 'onDispatched', 'reply:exchange']);

    // fetchImpl 同步抛错：不得触发 onDispatched
    order.length = 0;
    throwOnExchange = true;
    httpGate = new Promise<void>(() => {});
    const errRes = await trader.place({
      market: { ...LIGHTER_ENTROPY_PAIR.b.market, coin: 'io:BTC' },
      side: 'buy',
      qty: 1,
      limit: 100,
      reduceOnly: false,
      clientId: 302,
      onDispatched: () => order.push('onDispatched'),
    }, () => AbortSignal.timeout(2_000));
    assert.equal(errRes.kind, 'unknown');
    assert.deepEqual(order, ['fetch:exchange'], 'fetchImpl 同步抛错时不得触发 onDispatched');
  }
});
